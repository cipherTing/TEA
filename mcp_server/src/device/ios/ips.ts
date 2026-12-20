import {
  readFile as nodeReadFile,
  readdir as nodeReadDir,
  stat as nodeStat,
} from "node:fs/promises";
import path from "node:path";
import { type FsOps, asRecord, asTextOutput, nonEmptyString, parseJsonObject } from "../process.js";
import type { Connection, CrashReport, WatchdogReport } from "../types.js";

const CRASH_STACK_MAX_LINES = 80;
const MAX_REPORTS_PER_POLL = 3;
const MAX_IPS_FILES_PER_SCAN = 50;
const MAX_IPS_PARSE_CACHE_ENTRIES = 200;
const WATCHDOG_CODE_DECIMAL = 0x8badf00d; // 2343432205

export type ParsedIpsDiagnostic =
  | {
      kind: "crash";
      simulatorUdid: string | null;
      platform: number | null;
      osVersion: string | null;
      report: CrashReport;
    }
  | {
      kind: "watchdog";
      simulatorUdid: string | null;
      platform: number | null;
      osVersion: string | null;
      report: WatchdogReport;
    };

export interface IpsDiagnosticsScannerOptions<TConn extends Connection = Connection>
  extends Partial<FsOps> {
  expectedPlatformCode: 7 | 2;
  resolveReportsDir: (c: TConn) => string | Promise<string>;
  matchesConnection?: (diag: ParsedIpsDiagnostic, c: TConn) => boolean;
  excludedApps?: (c: TConn) => ReadonlySet<string> | undefined;
  beforeScan?: (c: TConn, sinceEpochMs: number) => Promise<void>;
}

/**
 * Returns true if `app` belongs to TEA's own iOS helper / XCTest runner (or any
 * caller-supplied helper bundle IDs), so helper diagnostics and app listings never
 * expose internal helper bundles.
 */
export function isTeaHelperAppId(app: string, extraExcluded?: ReadonlySet<string>): boolean {
  const normalized = app.trim().toLowerCase();
  if (!normalized) return false;
  if (
    normalized === "dev.tea.helper" ||
    normalized.startsWith("dev.tea.helper.") ||
    normalized === "dev.tea.ioshelper" ||
    normalized.startsWith("dev.tea.ioshelper.") ||
    normalized.endsWith(".xctrunner")
  ) {
    return true;
  }
  if (extraExcluded && extraExcluded.size > 0) {
    if (extraExcluded.has(app.trim())) return true;
    for (const item of extraExcluded) {
      if (item.trim().toLowerCase() === normalized) return true;
    }
  }
  return false;
}

function parseIpsTimestampMs(raw: unknown): number | null {
  const str = nonEmptyString(raw);
  if (!str) return null;

  const appleMatch =
    /^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})(?:\.(\d+))?(?:\s*([+-]\d{2}):?(\d{2})|Z)?$/i.exec(
      str,
    );
  if (appleMatch) {
    const [, datePart, timePart, fracPart, tzHour, tzMin] = appleMatch;
    if (datePart && timePart) {
      const msPart = (fracPart ?? "").slice(0, 3).padEnd(3, "0");
      const tz = tzHour && tzMin ? `${tzHour}:${tzMin}` : "Z";
      const parsed = Date.parse(`${datePart}T${timePart}.${msPart}${tz}`);
      if (Number.isFinite(parsed)) return Math.trunc(parsed);
    }
  }

  const direct = Date.parse(str);
  return Number.isFinite(direct) ? Math.trunc(direct) : null;
}

function containsWatchdogCode(val: unknown): boolean {
  if (typeof val === "number") return val === WATCHDOG_CODE_DECIMAL;
  if (typeof val === "string") return val.toLowerCase().includes("8badf00d");
  if (Array.isArray(val)) return val.some(containsWatchdogCode);
  return false;
}

function formatIpsFrames(
  frames: unknown,
  usedImages: readonly (Record<string, unknown> | null)[],
  prefix?: string,
): string[] {
  if (!Array.isArray(frames)) return [];
  const lines: string[] = [];
  if (prefix && frames.length > 0) lines.push(prefix);
  for (let i = 0; i < frames.length && lines.length < CRASH_STACK_MAX_LINES; i += 1) {
    const f = asRecord(frames[i]);
    if (!f) continue;
    const imgIdx =
      typeof f.imageIndex === "number" && Number.isInteger(f.imageIndex) ? f.imageIndex : -1;
    const imgRec = imgIdx >= 0 ? usedImages[imgIdx] : undefined;
    const imgPath = nonEmptyString(imgRec?.path);
    const imgName =
      nonEmptyString(imgRec?.name) ??
      (imgPath ? path.basename(imgPath) : null) ??
      `image#${imgIdx >= 0 ? imgIdx : "?"}`;
    const sym =
      nonEmptyString(f.symbol) ??
      (typeof f.imageOffset === "number" ? `0x${f.imageOffset.toString(16)}` : "?");
    const loc = typeof f.symbolLocation === "number" ? ` + ${f.symbolLocation}` : "";
    lines.push(`${i} ${imgName} ${sym}${loc}`);
  }
  return lines;
}

function extractIpsStack(payload: Record<string, unknown>): string[] {
  const usedImages = Array.isArray(payload.usedImages) ? payload.usedImages.map(asRecord) : [];

  const out = formatIpsFrames(
    payload.lastExceptionBacktrace,
    usedImages,
    "--- Last Exception Backtrace ---",
  );

  if (Array.isArray(payload.threads) && out.length < CRASH_STACK_MAX_LINES) {
    const threads = payload.threads
      .map(asRecord)
      .filter((item): item is Record<string, unknown> => item !== null);
    const faultingIdx =
      typeof payload.faultingThread === "number" && Number.isInteger(payload.faultingThread)
        ? payload.faultingThread
        : -1;
    const targetThread =
      threads.find((t) => t.triggered === true) ??
      (faultingIdx >= 0 ? threads[faultingIdx] : undefined) ??
      threads[0];
    if (targetThread) {
      const threadHeader =
        typeof targetThread.queue === "string" && targetThread.queue
          ? `--- Triggered Thread (${targetThread.queue}) ---`
          : "--- Triggered Thread ---";
      out.push(
        ...formatIpsFrames(targetThread.frames, usedImages, threadHeader).slice(
          0,
          CRASH_STACK_MAX_LINES - out.length,
        ),
      );
    }
  }
  return out;
}

function extractIpsAsiLines(payload: Record<string, unknown>): string[] {
  const asi = asRecord(payload.asi);
  if (!asi) return [];
  const lines: string[] = [];
  for (const [lib, msgs] of Object.entries(asi)) {
    if (!Array.isArray(msgs)) continue;
    for (const msg of msgs) {
      const text = nonEmptyString(msg);
      if (text) lines.push(`[${lib}] ${text}`);
    }
  }
  return lines;
}

/**
 * Parses an Apple `.ips` diagnostic file (standard 2-part header+payload JSON, or
 * single JSON payload) into either a normal `CrashReport` or a `0x8badf00d`
 * `WatchdogReport`, preventing double-reporting.
 */
export function parseIpsDiagnosticReport(
  rawContent: string,
  opts?: number | { fallbackEpochMs?: number; fallbackSummary?: string },
): ParsedIpsDiagnostic | null {
  const fallbackEpochMs = typeof opts === "number" ? opts : opts?.fallbackEpochMs;
  const fallbackSummary =
    (typeof opts === "object" && opts !== null ? opts.fallbackSummary : undefined) ?? "iOS crash";

  const trimmed = rawContent.trim();
  if (!trimmed) return null;

  let header: Record<string, unknown> = {};
  let payload: Record<string, unknown> | null = null;

  const firstNewline = trimmed.indexOf("\n");
  if (firstNewline >= 0) {
    const parsedHeader = parseJsonObject(trimmed.slice(0, firstNewline).trim());
    const parsedPayload = parseJsonObject(trimmed.slice(firstNewline + 1).trim());
    if (parsedHeader && parsedPayload) {
      header = parsedHeader;
      payload = parsedPayload;
    }
  }
  if (!payload) {
    const single = parseJsonObject(trimmed);
    if (!single) return null;
    payload = single;
    header = single;
  }

  const timestampMs =
    parseIpsTimestampMs(payload.captureTime) ??
    parseIpsTimestampMs(header.timestamp) ??
    parseIpsTimestampMs(payload.timestamp) ??
    (typeof fallbackEpochMs === "number" && Number.isFinite(fallbackEpochMs) && fallbackEpochMs > 0
      ? Math.trunc(fallbackEpochMs)
      : null);
  if (timestampMs === null) return null;

  const bundleInfo = asRecord(payload.bundleInfo);
  const app =
    nonEmptyString(bundleInfo?.CFBundleIdentifier) ??
    nonEmptyString(header.bundleID) ??
    nonEmptyString(header.app_name) ??
    nonEmptyString(payload.procName) ??
    nonEmptyString(header.name) ??
    "unknown";

  const pid =
    typeof payload.pid === "number" && Number.isFinite(payload.pid)
      ? Math.trunc(payload.pid)
      : null;

  const procPath = nonEmptyString(payload.procPath);
  const simulatorUdid =
    (procPath ? /\/CoreSimulator\/Devices\/([A-Za-z0-9-]+)\//.exec(procPath)?.[1] : null) ?? null;

  const platform =
    typeof header.platform === "number"
      ? header.platform
      : typeof payload.platform === "number"
        ? payload.platform
        : null;
  const osVersion = nonEmptyString(header.os_version) ?? nonEmptyString(payload.os_version) ?? null;

  const termination = asRecord(payload.termination);
  const exception = asRecord(payload.exception);
  const stack = extractIpsStack(payload);
  const asiLines = extractIpsAsiLines(payload);

  const isWatchdog =
    containsWatchdogCode(termination?.code) ||
    containsWatchdogCode(termination?.codes) ||
    containsWatchdogCode(termination?.reason) ||
    containsWatchdogCode(termination?.reasons) ||
    containsWatchdogCode(exception?.codes) ||
    containsWatchdogCode(exception?.rawCodes);

  if (isWatchdog) {
    const reasonParts: string[] = [];
    if (Array.isArray(termination?.reasons)) {
      for (const r of termination.reasons) {
        const s = nonEmptyString(r);
        if (s) reasonParts.push(s);
      }
    }
    for (const extra of [
      nonEmptyString(termination?.reason),
      nonEmptyString(termination?.indicator),
    ]) {
      if (extra && !reasonParts.includes(extra)) reasonParts.push(extra);
    }
    return {
      kind: "watchdog",
      simulatorUdid,
      platform,
      osVersion,
      report: {
        timestampMs,
        app,
        pid,
        terminationCode: "0x8badf00d",
        reason:
          reasonParts.join("; ") ||
          nonEmptyString(exception?.type) ||
          "Watchdog termination (0x8badf00d)",
        stack,
      },
    };
  }

  const exType = nonEmptyString(exception?.type);
  const exSig = nonEmptyString(exception?.signal);
  const summaryParts = [
    exType && exSig ? `${exType} (${exSig})` : (exType ?? exSig ?? null),
    nonEmptyString(termination?.indicator),
    asiLines[0] ?? null,
  ].filter((part): part is string => Boolean(part));

  return {
    kind: "crash",
    simulatorUdid,
    platform,
    osVersion,
    report: {
      timestampMs,
      app,
      pid,
      summary: summaryParts.join(" — ") || fallbackSummary,
      stack,
      preCrashLogs: asiLines,
    },
  };
}

export class IpsDiagnosticsScanner<TConn extends Connection = Connection> {
  private readonly opts: IpsDiagnosticsScannerOptions<TConn>;
  private readonly fsOps: FsOps;
  private readonly fallbackCrashSummary: string;
  private readonly inFlightScans = new WeakMap<
    TConn,
    { sinceEpochMs: number; promise: Promise<ParsedIpsDiagnostic[]> }
  >();
  private readonly lastSyncedSince = new WeakMap<TConn, number>();
  private readonly lastReportsDir = new WeakMap<TConn, string>();
  private readonly parseCache = new Map<
    string,
    { mtimeMs: number; diag: ParsedIpsDiagnostic | null }
  >();

  constructor(opts: IpsDiagnosticsScannerOptions<TConn>) {
    this.opts = opts;
    this.fsOps = {
      readDir: opts.readDir ?? ((dirPath) => nodeReadDir(dirPath)),
      readFile:
        opts.readFile ??
        ((filePath, encoding) =>
          encoding ? nodeReadFile(filePath, encoding) : nodeReadFile(filePath)),
      stat: opts.stat ?? ((filePath) => nodeStat(filePath)),
    };
    this.fallbackCrashSummary =
      opts.expectedPlatformCode === 7 ? "iOS Simulator crash" : "iOS Device crash";
  }

  private matchesExpectedPlatform(diag: ParsedIpsDiagnostic, c: TConn): boolean {
    if (this.opts.matchesConnection && !this.opts.matchesConnection(diag, c)) return false;
    if (this.opts.expectedPlatformCode === 2 && diag.simulatorUdid !== null) return false;
    if (diag.platform !== null) return diag.platform === this.opts.expectedPlatformCode;
    if (diag.simulatorUdid !== null) return true;
    return !(diag.osVersion !== null && /^macOS\b/i.test(diag.osVersion));
  }

  invalidateDir(dirPath: string): void {
    const normalized = path.resolve(dirPath);
    const prefix = normalized.endsWith(path.sep) ? normalized : `${normalized}${path.sep}`;
    for (const key of this.parseCache.keys()) {
      if (key === normalized || key.startsWith(prefix)) {
        this.parseCache.delete(key);
      }
    }
  }

  clearCache(): void {
    this.parseCache.clear();
  }

  invalidateConnection(c: TConn): void {
    const dir = this.lastReportsDir.get(c);
    this.lastReportsDir.delete(c);
    this.lastSyncedSince.delete(c);
    if (dir) this.invalidateDir(dir);
  }

  getInFlight(c: TConn): Promise<void> | null {
    const existing = this.inFlightScans.get(c);
    if (!existing) return null;
    return existing.promise.then(
      () => undefined,
      (err: unknown) => {
        void err;
      },
    );
  }

  private async scan(c: TConn, sinceEpochMs: number): Promise<ParsedIpsDiagnostic[]> {
    const existing = this.inFlightScans.get(c);
    if (existing) {
      if (!this.opts.beforeScan || sinceEpochMs >= existing.sinceEpochMs) {
        return existing.promise;
      }
      await existing.promise.catch((err: unknown) => {
        void err;
      });
      return this.scan(c, sinceEpochMs);
    }
    const entry = {
      sinceEpochMs,
      promise: Promise.resolve<ParsedIpsDiagnostic[]>([]),
    };
    entry.promise = this.performScan(c, sinceEpochMs).finally(() => {
      if (this.inFlightScans.get(c) === entry) this.inFlightScans.delete(c);
    });
    this.inFlightScans.set(c, entry);
    return entry.promise;
  }

  private async performScan(c: TConn, sinceEpochMs: number): Promise<ParsedIpsDiagnostic[]> {
    if (this.opts.beforeScan) {
      await this.opts.beforeScan(c, sinceEpochMs);
      this.lastSyncedSince.set(c, Math.min(this.lastSyncedSince.get(c) ?? Infinity, sinceEpochMs));
    }
    const diagDir = await this.opts.resolveReportsDir(c);
    this.lastReportsDir.set(c, diagDir);
    let files: string[];
    try {
      files = await this.fsOps.readDir(diagDir);
    } catch {
      return [];
    }

    const statted: Array<{ fileName: string; fullPath: string; mtimeMs: number }> = [];
    for (const fileName of files) {
      if (!fileName.toLowerCase().endsWith(".ips")) continue;
      const fullPath = path.join(diagDir, fileName);
      try {
        const st = await this.fsOps.stat(fullPath);
        if (st.isFile()) statted.push({ fileName, fullPath, mtimeMs: st.mtimeMs });
      } catch (err) {
        void err;
      }
    }
    statted.sort((a, b) =>
      a.mtimeMs !== b.mtimeMs ? a.mtimeMs - b.mtimeMs : a.fileName.localeCompare(b.fileName),
    );

    const excludedApps = this.opts.excludedApps?.(c);
    const parsedList: ParsedIpsDiagnostic[] = [];
    for (const { fullPath, mtimeMs } of statted.slice(-MAX_IPS_FILES_PER_SCAN)) {
      const cached = this.parseCache.get(fullPath);
      let diag: ParsedIpsDiagnostic | null;
      if (cached && cached.mtimeMs === mtimeMs) {
        // Refresh recency for true LRU eviction
        this.parseCache.delete(fullPath);
        this.parseCache.set(fullPath, cached);
        diag = cached.diag;
      } else {
        let raw: string;
        try {
          raw = asTextOutput(await this.fsOps.readFile(fullPath, "utf8"));
        } catch {
          continue;
        }
        diag = parseIpsDiagnosticReport(raw, {
          fallbackEpochMs: mtimeMs,
          fallbackSummary: this.fallbackCrashSummary,
        });
        if (this.parseCache.has(fullPath)) {
          this.parseCache.delete(fullPath);
        } else if (this.parseCache.size >= MAX_IPS_PARSE_CACHE_ENTRIES) {
          const oldest = this.parseCache.keys().next().value;
          if (oldest !== undefined) this.parseCache.delete(oldest);
        }
        this.parseCache.set(fullPath, { mtimeMs, diag });
      }

      if (!diag) continue;
      if (!this.matchesExpectedPlatform(diag, c)) continue;
      if (isTeaHelperAppId(diag.report.app, excludedApps)) continue;
      parsedList.push(diag);
    }

    parsedList.sort((a, b) => a.report.timestampMs - b.report.timestampMs);
    return parsedList;
  }

  private async pollMatching<R extends CrashReport | WatchdogReport>(
    c: TConn,
    sinceEpochMs: number,
    pick: (diag: ParsedIpsDiagnostic) => R | null,
  ): Promise<{ reports: R[]; maxEpochMs: number | null }> {
    const diagnostics = await this.scan(c, sinceEpochMs);
    const matched: R[] = [];
    for (const d of diagnostics) {
      if (d.report.timestampMs <= sinceEpochMs) continue;
      const picked = pick(d);
      if (picked !== null) matched.push(picked);
    }

    const first = matched[0];
    if (!first) return { reports: [], maxEpochMs: null };
    const maxEpochMs = matched.reduce((max, r) => Math.max(max, r.timestampMs), first.timestampMs);
    return {
      reports:
        matched.length > MAX_REPORTS_PER_POLL ? matched.slice(-MAX_REPORTS_PER_POLL) : matched,
      maxEpochMs,
    };
  }

  pollCrashes(
    c: TConn,
    sinceEpochMs: number,
  ): Promise<{ reports: CrashReport[]; maxEpochMs: number | null }> {
    return this.pollMatching(c, sinceEpochMs, (d) => (d.kind === "crash" ? d.report : null));
  }

  pollWatchdogs(
    c: TConn,
    sinceEpochMs: number,
  ): Promise<{ reports: WatchdogReport[]; maxEpochMs: number | null }> {
    return this.pollMatching(c, sinceEpochMs, (d) => (d.kind === "watchdog" ? d.report : null));
  }
}
