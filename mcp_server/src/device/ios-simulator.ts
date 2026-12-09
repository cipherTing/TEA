import { execFile as nodeExecFile, spawn as nodeSpawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFile as nodeReadFile, readdir as nodeReadDir, stat as nodeStat } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  combineAbortSignals,
  currentAbortSignal,
  isAbortLikeError,
} from "../abort.js";
import { Frame } from "../observation.js";
import type { PressKey } from "../params.js";
import { AppInfo } from "../reply.js";
import { TimelineEvent } from "../timeline.js";
import { parseTransientWaitResult, requestError, responseError } from "./helper-http.js";
import {
  Connection,
  CrashReport,
  DeviceError,
  DeviceEventBatch,
  DeviceOp,
  DeviceProvider,
  EnvBaseline,
  PlatformCapabilities,
  PrepareResult,
  TransientWaitResult,
  UiSignals,
  WatchdogReport,
  pkgMatchesTracked,
} from "./types.js";

const CRASH_STACK_MAX_LINES = 80;
const MAX_REPORTS_PER_POLL = 3;
const MAX_IPS_FILES_PER_SCAN = 50;
const MAX_IPS_PARSE_CACHE_ENTRIES = 200;
const MAX_BUFFERED_SIGNALS = 500;
const PING_POLL_ATTEMPTS = 60;
const PING_POLL_INTERVAL_MS = 500;
const RUNNER_SIGKILL_GRACE_MS = 2000;
const WATCHDOG_CODE_DECIMAL = 0x8badf00d; // 2343432205

const IOS_SUPPORTED_KEYS = new Set<PressKey>(["home", "enter", "backspace"]);

export interface IosSpawnedProcess {
  pid?: number;
  killed?: boolean;
  exitCode?: number | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  on?(event: "exit" | "error", listener: (...args: unknown[]) => void): this;
  once?(event: "exit" | "error", listener: (...args: unknown[]) => void): this;
  removeListener?(event: "exit" | "error", listener: (...args: unknown[]) => void): this;
  stdout?: NodeJS.ReadableStream | null;
  stderr?: NodeJS.ReadableStream | null;
}

export interface IosSimulatorConnection extends Connection {
  port: number;
  scale: number;
  widthPx: number;
  heightPx: number;
  runnerProcess?: IosSpawnedProcess;
  name?: string;
}

export interface IosPrepareResult extends PrepareResult {
  connection: IosSimulatorConnection;
}

export interface ExecFileOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeout?: number;
  maxBuffer?: number;
  input?: string | Buffer;
  encoding?: "utf8" | "buffer";
  signal?: AbortSignal;
}

export interface ExecFileResult {
  success: boolean;
  stdout: string | Buffer;
  stderr: string;
}

export interface IosSimDeps {
  execFile: (
    file: string,
    args: readonly string[],
    opts?: ExecFileOptions,
  ) => Promise<ExecFileResult>;
  spawn: (
    command: string,
    args: readonly string[],
    opts?: {
      cwd?: string;
      env?: NodeJS.ProcessEnv;
      stdio?: "ignore" | "pipe" | Array<"ignore" | "pipe">;
    },
  ) => IosSpawnedProcess;
  fetch: typeof globalThis.fetch;
  readDir: (dirPath: string) => Promise<string[]>;
  readFile: (filePath: string, encoding?: BufferEncoding) => Promise<string | Buffer>;
  stat: (filePath: string) => Promise<{
    isFile(): boolean;
    isDirectory(): boolean;
    mtimeMs: number;
  }>;
  allocatePort: () => Promise<number>;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  nowMs?: () => number;
  homeDir?: () => string;
  arch?: () => string;
  env?: () => NodeJS.ProcessEnv;
  helperRootDir?: () => string;
}

export interface BootedSimulator {
  udid: string;
  name: string;
  runtime: string;
  state: string;
  isAvailable: boolean;
}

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

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(DeviceError.timeout("Device operation cancelled."));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(DeviceError.timeout("Device operation cancelled."));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function defaultExecFile(
  file: string,
  args: readonly string[],
  opts: ExecFileOptions = {},
): Promise<ExecFileResult> {
  const signal = opts.signal ?? currentAbortSignal();
  if (signal?.aborted) {
    return Promise.reject(DeviceError.timeout("Device command cancelled."));
  }
  const timeoutMs = opts.timeout ?? 15_000;
  const encoding = opts.encoding ?? "utf8";
  return new Promise<ExecFileResult>((resolve, reject) => {
    const child = nodeExecFile(
      file,
      [...args],
      {
        cwd: opts.cwd,
        env: opts.env,
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        maxBuffer: opts.maxBuffer ?? 32 * 1024 * 1024,
        encoding: encoding === "buffer" ? "buffer" : "utf8",
        signal,
      },
      (error, stdout, stderr) => {
        const stderrText = Buffer.isBuffer(stderr)
          ? stderr.toString("utf8")
          : (stderr ?? "");
        if (error) {
          if (signal?.aborted || isAbortLikeError(error)) {
            reject(DeviceError.timeout("Device command cancelled."));
            return;
          }
          const errAny = error as NodeJS.ErrnoException & {
            killed?: boolean;
            signal?: string;
          };
          if (errAny.killed && errAny.signal === "SIGKILL") {
            reject(
              DeviceError.timeout(`Command ${file} timed out after ${timeoutMs} ms.`),
            );
            return;
          }
          if (typeof errAny.code === "number") {
            resolve({
              success: false,
              stdout: stdout ?? (encoding === "buffer" ? Buffer.alloc(0) : ""),
              stderr: stderrText,
            });
            return;
          }
          reject(new Error(error.message));
          return;
        }
        resolve({
          success: true,
          stdout: stdout ?? (encoding === "buffer" ? Buffer.alloc(0) : ""),
          stderr: stderrText,
        });
      },
    );
    if (opts.input !== undefined && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(opts.input);
    }
  });
}

async function defaultAllocatePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Failed to allocate loopback TCP port.")));
        return;
      }
      const { port } = addr;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function createDefaultDeps(): IosSimDeps {
  return {
    execFile: defaultExecFile,
    spawn: (command, args, opts) =>
      nodeSpawn(command, [...args], {
        cwd: opts?.cwd,
        env: opts?.env,
        stdio: opts?.stdio ?? ["ignore", "pipe", "pipe"],
      }) as IosSpawnedProcess,
    fetch: globalThis.fetch,
    readDir: (dirPath) => nodeReadDir(dirPath),
    readFile: (filePath, encoding) =>
      encoding ? nodeReadFile(filePath, encoding) : nodeReadFile(filePath),
    stat: (filePath) => nodeStat(filePath),
    allocatePort: defaultAllocatePort,
    sleep: defaultSleep,
    nowMs: () => Date.now(),
    homeDir: () => os.homedir(),
    arch: () => process.arch,
    env: () => process.env,
  };
}

function opPath(op: DeviceOp): string {
  switch (op) {
    case "find_elements":
      return "/find_elements";
    case "click_element":
      return "/click_element";
    case "click_screen":
      return "/click_screen";
    case "long_press":
      return "/long_press_element";
    case "input_text":
      return "/text";
    case "swipe":
      return "/swipe";
    case "press_key":
      return "/key";
    case "wait_transient":
      return "/wait_transient";
    case "landing":
      return "/landing";
    case "set_clipboard":
      throw DeviceError.failure(
        "invalid_argument",
        "set_clipboard is not a direct helper route on ios; use setClipboard().",
      );
  }
}

function asTextOutput(val: string | Buffer): string {
  return Buffer.isBuffer(val) ? val.toString("utf8") : val;
}

function asRecord(val: unknown): Record<string, unknown> | null {
  if (!val || typeof val !== "object" || Array.isArray(val)) return null;
  return val as Record<string, unknown>;
}

function nonEmptyString(val: unknown): string | null {
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    return asRecord(JSON.parse(raw));
  } catch {
    return null;
  }
}

function execFailureDetail(out: ExecFileResult, fallback: string): string {
  const err = out.stderr.trim();
  if (err) return err;
  const std = asTextOutput(out.stdout).trim();
  return std || fallback;
}

/**
 * Parses `xcrun simctl list devices booted --json` output into booted, available simulators.
 */
export function parseBootedSimulators(rawJson: string): BootedSimulator[] {
  const parsed = parseJsonObject(rawJson);
  const devicesObj = parsed ? asRecord(parsed.devices) : null;
  if (!devicesObj) {
    throw DeviceError.command("xcrun simctl returned invalid device JSON.");
  }

  const seen = new Set<string>();
  const out: BootedSimulator[] = [];
  for (const [runtime, entries] of Object.entries(devicesObj)) {
    if (!Array.isArray(entries)) continue;
    for (const item of entries) {
      const rec = asRecord(item);
      if (!rec) continue;
      const udid = nonEmptyString(rec.udid);
      const state = nonEmptyString(rec.state) ?? "";
      const isAvailable = rec.isAvailable !== false;
      if (!udid || state.toLowerCase() !== "booted" || !isAvailable) continue;
      if (seen.has(udid)) continue;
      seen.add(udid);
      out.push({
        udid,
        name: nonEmptyString(rec.name) ?? "Simulator",
        runtime,
        state,
        isAvailable,
      });
    }
  }
  return out;
}

/**
 * Parses JSON produced by `xcrun simctl listapps <udid> | plutil -convert json -o - -`
 * into platform-neutral `{ appId, name }` records (never populating `entries`).
 */
export function parseSimctlAppsPlistJson(
  rawJson: string,
  includeSystemApps: boolean,
): AppInfo[] {
  const parsed = parseJsonObject(rawJson);
  if (!parsed) {
    throw DeviceError.command(
      "xcrun simctl listapps returned invalid application inventory JSON.",
    );
  }

  const apps: AppInfo[] = [];
  const seen = new Set<string>();

  for (const [key, val] of Object.entries(parsed)) {
    const rec = asRecord(val);
    if (!rec) continue;
    const appType = nonEmptyString(rec.ApplicationType);
    if (!includeSystemApps && appType?.toLowerCase() === "system") {
      continue;
    }
    const appId = nonEmptyString(rec.CFBundleIdentifier) ?? nonEmptyString(key);
    if (!appId || /\s/.test(appId) || appId.startsWith("dev.tea.ioshelper.") || seen.has(appId)) {
      continue;
    }
    seen.add(appId);

    const name =
      nonEmptyString(rec.CFBundleDisplayName) ??
      nonEmptyString(rec.CFBundleName) ??
      null;
    apps.push({ appId, name });
  }

  apps.sort((a, b) => (a.appId < b.appId ? -1 : a.appId > b.appId ? 1 : 0));
  return apps;
}

function isJpegSofMarker(marker: number): boolean {
  // SOF0..SOF15 except DHT (0xC4), JPG (0xC8), DAC (0xCC)
  return (
    marker >= 0xc0 &&
    marker <= 0xcf &&
    marker !== 0xc4 &&
    marker !== 0xc8 &&
    marker !== 0xcc
  );
}

/**
 * Parses physical pixel dimensions from a JPEG SOF0/SOF2 (or other SOF*) segment,
 * accurately skipping APP0/APP1/EXIF segments so embedded thumbnails are ignored.
 */
export function parseJpegDimensions(
  buf: Buffer,
): { width: number; height: number } | null {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    return null;
  }

  let offset = 2;
  while (offset < buf.length) {
    if (buf[offset] !== 0xff) {
      return null;
    }
    while (offset < buf.length && buf[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= buf.length) return null;

    const marker = buf[offset]!;
    offset += 1;

    if (marker === 0x00 || marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) {
      // EOI or SOS reached without encountering an SOF frame
      return null;
    }

    if (offset + 2 > buf.length) return null;
    const segLen = buf.readUInt16BE(offset);
    if (segLen < 2 || offset + segLen > buf.length) {
      return null;
    }

    if (isJpegSofMarker(marker)) {
      if (segLen < 7 || offset + 7 > buf.length) return null;
      const height = buf.readUInt16BE(offset + 3);
      const width = buf.readUInt16BE(offset + 5);
      if (width <= 0 || height <= 0) return null;
      return { width, height };
    }

    offset += segLen;
  }

  return null;
}

function parseIpsTimestampMs(raw: unknown): number | null {
  const str = nonEmptyString(raw);
  if (!str) return null;

  const appleMatch =
    /^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})(?:\.(\d+))?(?:\s*([+-]\d{2}):?(\d{2})|Z)?$/i.exec(
      str,
    );
  if (appleMatch) {
    const datePart = appleMatch[1]!;
    const timePart = appleMatch[2]!;
    const rawFrac = appleMatch[3] ?? "";
    const msPart = rawFrac ? rawFrac.slice(0, 3).padEnd(3, "0") : "000";
    const tz =
      appleMatch[4] && appleMatch[5]
        ? `${appleMatch[4]}:${appleMatch[5]}`
        : "Z";
    const iso = `${datePart}T${timePart}.${msPart}${tz}`;
    const parsed = Date.parse(iso);
    if (Number.isFinite(parsed)) return Math.trunc(parsed);
  }

  const direct = Date.parse(str);
  return Number.isFinite(direct) ? Math.trunc(direct) : null;
}

function containsWatchdogCode(val: unknown): boolean {
  if (typeof val === "number") {
    return val === WATCHDOG_CODE_DECIMAL;
  }
  if (typeof val === "string") {
    return val.toLowerCase().includes("8badf00d");
  }
  if (Array.isArray(val)) {
    return val.some((item) => containsWatchdogCode(item));
  }
  return false;
}

function formatIpsFrames(
  frames: unknown,
  usedImages: readonly (Record<string, unknown> | null)[],
  prefix?: string,
): string[] {
  if (!Array.isArray(frames)) return [];
  const lines: string[] = [];
  if (prefix && frames.length > 0) {
    lines.push(prefix);
  }
  for (let i = 0; i < frames.length && lines.length < CRASH_STACK_MAX_LINES; i += 1) {
    const f = asRecord(frames[i]);
    if (!f) continue;
    const imgIdx =
      typeof f.imageIndex === "number" && Number.isInteger(f.imageIndex)
        ? f.imageIndex
        : -1;
    const imgRec = imgIdx >= 0 ? (usedImages[imgIdx] ?? undefined) : undefined;
    const imgName =
      nonEmptyString(imgRec?.name) ??
      (nonEmptyString(imgRec?.path) ? path.basename(String(imgRec!.path)) : null) ??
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
  const usedImages: readonly (Record<string, unknown> | null)[] = Array.isArray(payload.usedImages)
    ? payload.usedImages.map((item) => asRecord(item))
    : [];

  const out: string[] = [];
  const lastEx = formatIpsFrames(
    payload.lastExceptionBacktrace,
    usedImages,
    "--- Last Exception Backtrace ---",
  );
  out.push(...lastEx);

  if (Array.isArray(payload.threads) && out.length < CRASH_STACK_MAX_LINES) {
    const threads = payload.threads
      .map((item) => asRecord(item))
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
      const remaining = CRASH_STACK_MAX_LINES - out.length;
      out.push(
        ...formatIpsFrames(targetThread.frames, usedImages, threadHeader).slice(0, remaining),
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
      if (text) {
        lines.push(`[${lib}] ${text}`);
      }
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
  fallbackEpochMs?: number,
): ParsedIpsDiagnostic | null {
  const trimmed = rawContent.trim();
  if (!trimmed) return null;

  let header: Record<string, unknown> = {};
  let payload: Record<string, unknown> | null = null;

  const firstNewline = trimmed.indexOf("\n");
  if (firstNewline >= 0) {
    const firstLine = trimmed.slice(0, firstNewline).trim();
    const rest = trimmed.slice(firstNewline + 1).trim();
    const parsedHeader = parseJsonObject(firstLine);
    const parsedPayload = parseJsonObject(rest);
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
  const udidMatch = procPath ? /\/CoreSimulator\/Devices\/([A-Za-z0-9-]+)\//.exec(procPath) : null;
  const simulatorUdid = udidMatch?.[1] ?? null;

  const platform =
    typeof header.platform === "number"
      ? header.platform
      : typeof payload.platform === "number"
        ? payload.platform
        : null;
  const osVersion =
    nonEmptyString(header.os_version) ?? nonEmptyString(payload.os_version) ?? null;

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
    const termReason = nonEmptyString(termination?.reason);
    if (termReason && !reasonParts.includes(termReason)) {
      reasonParts.push(termReason);
    }
    const indicator = nonEmptyString(termination?.indicator);
    if (indicator && !reasonParts.includes(indicator)) {
      reasonParts.push(indicator);
    }
    const reason =
      reasonParts.join("; ") ||
      nonEmptyString(exception?.type) ||
      "Watchdog termination (0x8badf00d)";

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
        reason,
        stack,
      },
    };
  }

  const exType = nonEmptyString(exception?.type);
  const exSig = nonEmptyString(exception?.signal);
  const termInd = nonEmptyString(termination?.indicator);
  const summaryParts = [
    exType && exSig ? `${exType} (${exSig})` : (exType ?? exSig ?? null),
    termInd,
    asiLines[0] ?? null,
  ].filter((part): part is string => Boolean(part));
  const summary = summaryParts.join(" — ") || "iOS Simulator crash";

  return {
    kind: "crash",
    simulatorUdid,
    platform,
    osVersion,
    report: {
      timestampMs,
      app,
      pid,
      summary,
      stack,
      preCrashLogs: asiLines,
    },
  };
}

function parseIosUiSignals(raw: string): UiSignals {
  const parsed = parseJsonObject(raw);
  if (!parsed || parsed.ok !== true) {
    throw DeviceError.command("iOS helper returned an invalid /state response.");
  }

  const nowEpochMs =
    typeof parsed.now_epoch_ms === "number" && parsed.now_epoch_ms > 0
      ? Math.trunc(parsed.now_epoch_ms)
      : null;
  const keyboardVisible =
    typeof parsed.keyboard_visible === "boolean" ? parsed.keyboard_visible : null;
  const activeApp = nonEmptyString(parsed.active_app);
  const events: TimelineEvent[] = [];

  if (Array.isArray(parsed.events)) {
    for (const item of parsed.events) {
      const obj = asRecord(item);
      if (!obj || typeof obj.kind !== "string") continue;
      const rawEpoch =
        typeof obj.epoch_ms === "number" && Number.isFinite(obj.epoch_ms) && obj.epoch_ms > 0
          ? Math.trunc(obj.epoch_ms)
          : null;
      if (rawEpoch === null) {
        throw DeviceError.command(
          "iOS helper /state event is missing a valid positive epoch_ms timestamp.",
        );
      }
      const pkg = nonEmptyString(obj.pkg);
      const text = nonEmptyString(obj.text) ?? "";

      switch (obj.kind) {
        case "notification":
          if (text) {
            events.push({
              epochMs: rawEpoch,
              kind: "notification",
              pkg,
              component: null,
              pid: null,
              detail: pkg ? `[${pkg}] "${text}"` : `"${text}"`,
            });
          }
          break;
        case "keyboard_shown":
          events.push({
            epochMs: rawEpoch,
            kind: "keyboard_shown",
            pkg: null,
            component: null,
            pid: null,
            detail: "",
          });
          break;
        case "keyboard_hidden":
          events.push({
            epochMs: rawEpoch,
            kind: "keyboard_hidden",
            pkg: null,
            component: null,
            pid: null,
            detail: "",
          });
          break;
        case "window_changed":
          if (text) {
            events.push({
              epochMs: rawEpoch,
              kind: "window_changed",
              pkg,
              component: null,
              pid: null,
              detail: text,
            });
          }
          break;
        case "app_changed":
          if (text) {
            events.push({
              epochMs: rawEpoch,
              kind: "app_changed",
              pkg,
              component: pkg,
              pid: null,
              detail: text,
            });
          }
          break;
        case "page_changed":
          if (text) {
            events.push({
              epochMs: rawEpoch,
              kind: "page_changed",
              pkg,
              component: pkg,
              pid: null,
              detail: text,
            });
          }
          break;
      }
    }
  }

  return { nowEpochMs, keyboardVisible, activeApp, events };
}

function parsePingPayload(raw: string): {
  scale: number;
  widthPx: number;
  heightPx: number;
} | null {
  const parsed = parseJsonObject(raw);
  if (!parsed || parsed.ok !== true || parsed.tokenSet !== true) {
    return null;
  }
  if (typeof parsed.service === "string" && parsed.service !== "tea-ios-helper") {
    return null;
  }

  const rawScale =
    typeof parsed.scale === "number" && Number.isFinite(parsed.scale) && parsed.scale > 0
      ? parsed.scale
      : 1;
  const widthPt =
    typeof parsed.width_pt === "number" && Number.isFinite(parsed.width_pt) && parsed.width_pt > 0
      ? parsed.width_pt
      : 0;
  const heightPt =
    typeof parsed.height_pt === "number" && Number.isFinite(parsed.height_pt) && parsed.height_pt > 0
      ? parsed.height_pt
      : 0;

  return {
    scale: rawScale,
    widthPx: Math.max(0, Math.round(widthPt * rawScale)),
    heightPx: Math.max(0, Math.round(heightPt * rawScale)),
  };
}

function parseXcodeVersionTag(stdout: string): string {
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const line0 = lines[0]?.split(/\s+/) ?? [];
  const line1 = lines[1]?.split(/\s+/) ?? [];
  const ver = line0[1] ?? "";
  const bld = line1[line1.length - 1] ?? "";
  const raw = ver && bld ? `${ver}-${bld}` : ver || bld;
  const sanitized = raw
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return sanitized || "unknown";
}

function parsePlistShortVersion(xml: string): string | null {
  const match =
    /<key>\s*CFBundleShortVersionString\s*<\/key>\s*<string>\s*([^<]+?)\s*<\/string>/i.exec(
      xml,
    );
  return match?.[1]?.trim() || null;
}

function terminateRunner(proc: IosSpawnedProcess | undefined): void {
  if (!proc) return;
  if (proc.exitCode !== null && proc.exitCode !== undefined) return;
  try {
    proc.kill("SIGTERM");
  } catch {
    // Best-effort cleanup
  }
  if (proc.exitCode !== null && proc.exitCode !== undefined) return;
  const timer = setTimeout(() => {
    if (proc.exitCode == null) {
      try {
        proc.kill("SIGKILL");
      } catch {
        // Best-effort forced cleanup
      }
    }
  }, RUNNER_SIGKILL_GRACE_MS);
  timer.unref?.();
  proc.once?.("exit", () => {
    clearTimeout(timer);
  });
}

interface BufferedUiState {
  nowEpochMs: number | null;
  keyboardVisible: boolean | null;
  activeApp?: string | null;
  events: TimelineEvent[];
}

export class IosSimulatorProvider implements DeviceProvider {
  readonly platform = "ios" as const;
  private readonly deps: IosSimDeps;
  private readonly bufferedSignals = new WeakMap<Connection, BufferedUiState>();
  private readonly landedConnections = new WeakSet<Connection>();
  private readonly inFlightIpsScans = new WeakMap<Connection, Promise<ParsedIpsDiagnostic[]>>();
  private readonly ipsParseCache = new Map<
    string,
    { mtimeMs: number; diag: ParsedIpsDiagnostic | null }
  >();

  constructor(deps?: Partial<IosSimDeps>) {
    const defaults = createDefaultDeps();
    this.deps = {
      ...defaults,
      ...deps,
    };
  }

  capabilities(): PlatformCapabilities {
    return {
      platform: "ios",
      supportedKeys: ["home", "enter", "backspace"],
      supportsAppEntry: false,
      supportsInputAppend: false,
    };
  }

  private getSleep(): (ms: number, signal?: AbortSignal) => Promise<void> {
    return this.deps.sleep ?? defaultSleep;
  }

  private getHomeDir(): string {
    return this.deps.homeDir?.() ?? os.homedir();
  }

  private getArch(): string {
    const raw = this.deps.arch?.() ?? process.arch;
    return raw === "x64" ? "x86_64" : raw;
  }

  private getEnv(): NodeJS.ProcessEnv {
    return this.deps.env?.() ?? process.env;
  }

  private requireIosConnection(c: Connection): IosSimulatorConnection {
    const iosConn = c as Partial<IosSimulatorConnection>;
    if (
      typeof iosConn.port !== "number" ||
      !Number.isInteger(iosConn.port) ||
      iosConn.port <= 0
    ) {
      throw DeviceError.unreachable(
        "iOS Simulator helper connection is missing a valid loopback port.",
      );
    }
    return iosConn as IosSimulatorConnection;
  }

  private bufferUiSignals(c: Connection, signals: UiSignals): void {
    const existing = this.bufferedSignals.get(c);
    if (!existing) {
      if (
        signals.events.length === 0 &&
        signals.nowEpochMs === null &&
        signals.keyboardVisible === null &&
        (signals.activeApp === undefined || signals.activeApp === null)
      ) {
        return;
      }
      this.bufferedSignals.set(c, {
        nowEpochMs: signals.nowEpochMs,
        keyboardVisible: signals.keyboardVisible,
        ...(signals.activeApp !== undefined ? { activeApp: signals.activeApp } : {}),
        events: signals.events.slice(-MAX_BUFFERED_SIGNALS),
      });
      return;
    }
    if (signals.nowEpochMs !== null) {
      existing.nowEpochMs = signals.nowEpochMs;
    }
    if (signals.keyboardVisible !== null) {
      existing.keyboardVisible = signals.keyboardVisible;
    }
    if (signals.activeApp !== undefined) {
      existing.activeApp = signals.activeApp;
    }
    if (signals.events.length > 0) {
      existing.events.push(...signals.events);
      if (existing.events.length > MAX_BUFFERED_SIGNALS) {
        existing.events.splice(0, existing.events.length - MAX_BUFFERED_SIGNALS);
      }
    }
  }

  private consumeBufferedUiSignals(c: Connection): BufferedUiState | null {
    const buffered = this.bufferedSignals.get(c) ?? null;
    if (buffered) {
      this.bufferedSignals.delete(c);
    }
    return buffered;
  }

  private async resolveHelperRootDir(): Promise<string> {
    if (this.deps.helperRootDir) {
      return this.deps.helperRootDir();
    }
    const here = path.dirname(fileURLToPath(import.meta.url));
    const candidates = [
      path.join(process.cwd(), "apps", "ios-helper"),
      path.resolve(here, "..", "..", "..", "apps", "ios-helper"),
    ];
    for (const candidate of candidates) {
      try {
        const st = await this.deps.stat(path.join(candidate, "scripts", "build-simulator.sh"));
        if (st.isFile()) return candidate;
      } catch {
        // Continue searching
      }
    }
    throw DeviceError.command(
      "Could not locate apps/ios-helper/scripts/build-simulator.sh.",
    );
  }

  private async collectTrackedHelperSourceFiles(helperRoot: string): Promise<string[]> {
    const trackedExts = [".swift", ".plist", ".pbxproj"];
    const relSet = new Set<string>();

    const walkDir = async (dirPath: string): Promise<void> => {
      let entries: string[];
      try {
        entries = await this.deps.readDir(dirPath);
      } catch {
        return;
      }
      entries = [...entries].sort();
      for (const name of entries) {
        const full = path.join(dirPath, name);
        let st;
        try {
          st = await this.deps.stat(full);
        } catch {
          continue;
        }
        if (st.isDirectory()) {
          await walkDir(full);
        } else if (st.isFile() && trackedExts.some((ext) => name.endsWith(ext))) {
          relSet.add(path.relative(helperRoot, full).split(path.sep).join("/"));
        }
      }
    };

    await walkDir(path.join(helperRoot, "Host"));
    await walkDir(path.join(helperRoot, "Runner"));
    await walkDir(path.join(helperRoot, "Packages", "TeaIosCore", "Sources"));

    const fixedFiles = [
      path.join(helperRoot, "Packages", "TeaIosCore", "Package.swift"),
      path.join(helperRoot, "TeaIosHelper.xcodeproj", "project.pbxproj"),
    ];
    for (const full of fixedFiles) {
      try {
        const st = await this.deps.stat(full);
        if (st.isFile()) {
          relSet.add(path.relative(helperRoot, full).split(path.sep).join("/"));
        }
      } catch {
        // File optional in mock harnesses
      }
    }

    return [...relSet].sort();
  }

  private async computeHelperSourceHash(helperRoot: string): Promise<string> {
    const relFiles = await this.collectTrackedHelperSourceFiles(helperRoot);
    const hash = createHash("sha256");
    for (const rel of relFiles) {
      hash.update(rel, "utf8");
      hash.update("\0");
      try {
        const content = await this.deps.readFile(path.join(helperRoot, rel));
        hash.update(Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8"));
      } catch {
        // Ignore transient unreadable file in mock harnesses
      }
      hash.update("\0");
    }
    return hash.digest("hex").slice(0, 12);
  }

  private async resolveCacheDir(helperRoot: string, signal?: AbortSignal): Promise<string> {
    const env = this.getEnv();
    const explicit = env.TEA_IOS_HELPER_CACHE_DIR?.trim();
    if (explicit) return explicit;

    let version = "0.1.0";
    try {
      const plistRaw = asTextOutput(
        await this.deps.readFile(path.join(helperRoot, "Host", "Info.plist"), "utf8"),
      );
      version = parsePlistShortVersion(plistRaw) ?? "0.1.0";
    } catch {
      // Fall back to default version 0.1.0
    }

    let xcodeTag = "unknown";
    try {
      const verOut = await this.deps.execFile("xcodebuild", ["-version"], {
        timeout: 10_000,
        signal,
      });
      if (verOut.success) {
        xcodeTag = parseXcodeVersionTag(asTextOutput(verOut.stdout));
      }
    } catch (err) {
      if (err instanceof DeviceError && err.kind === "timeout") throw err;
    }

    const sourceHash = await this.computeHelperSourceHash(helperRoot);

    return path.join(
      this.getHomeDir(),
      ".TEA",
      "ios-helper",
      `${version}-${this.getArch()}-${xcodeTag}-${sourceHash}`,
    );
  }

  private async findCachedXctestrun(productsDir: string): Promise<string | null> {
    try {
      const entries = await this.deps.readDir(productsDir);
      const match = entries.find((name) => name.endsWith(".xctestrun"));
      return match ? path.join(productsDir, match) : null;
    } catch {
      return null;
    }
  }

  private async ensureXctestrun(signal?: AbortSignal): Promise<string> {
    const explicitCacheDir = this.getEnv().TEA_IOS_HELPER_CACHE_DIR?.trim();
    if (explicitCacheDir) {
      const explicitCached = await this.findCachedXctestrun(
        path.join(explicitCacheDir, "Build", "Products"),
      );
      if (explicitCached) return explicitCached;
    }

    const helperRoot = await this.resolveHelperRootDir();
    const cacheDir = await this.resolveCacheDir(helperRoot, signal);
    const productsDir = path.join(cacheDir, "Build", "Products");

    const cached = await this.findCachedXctestrun(productsDir);
    if (cached) return cached;

    const buildScript = path.join(helperRoot, "scripts", "build-simulator.sh");
    try {
      const st = await this.deps.stat(buildScript);
      if (!st.isFile()) {
        throw new Error("build-simulator.sh is not a file");
      }
    } catch {
      throw DeviceError.command(
        `Missing iOS helper build script at ${buildScript}.`,
      );
    }

    const buildOut = await this.deps.execFile("bash", [buildScript], {
      cwd: helperRoot,
      env: { ...this.getEnv(), TEA_IOS_HELPER_CACHE_DIR: cacheDir },
      timeout: 300_000,
      signal,
    });
    if (!buildOut.success) {
      throw DeviceError.command(
        `Failed to build apps/ios-helper for iOS Simulator: ${execFailureDetail(buildOut, "build failed")}`,
      );
    }

    const built = await this.findCachedXctestrun(productsDir);
    if (!built) {
      throw DeviceError.command(
        `iOS helper build succeeded but no .xctestrun file was found under ${productsDir}.`,
      );
    }
    return built;
  }

  private async requestText(
    c: Connection,
    endpointPath: string,
    body: unknown | null,
    budgetMs: number,
  ): Promise<string> {
    const conn = this.requireIosConnection(c);
    const extSignal = currentAbortSignal();
    if (extSignal?.aborted) {
      throw DeviceError.timeout(
        `Request ${endpointPath} cancelled; the device session is retained.`,
      );
    }

    let res: Response;
    try {
      res = await this.deps.fetch(`http://127.0.0.1:${conn.port}${endpointPath}`, {
        method: body !== null ? "POST" : "GET",
        headers: {
          "X-Tea-Token": conn.token,
          ...(body !== null ? { "Content-Type": "application/json" } : {}),
        },
        body: body !== null ? JSON.stringify(body) : undefined,
        signal: combineAbortSignals(AbortSignal.timeout(budgetMs), extSignal),
      });
    } catch (err) {
      throw requestError(err, endpointPath, budgetMs, extSignal);
    }

    let text: string;
    try {
      text = await res.text();
    } catch (err) {
      throw requestError(err, endpointPath, budgetMs, extSignal);
    }

    const err = responseError(res.status, text);
    if (err) throw err;
    return text;
  }

  async prepare(requested?: string | null): Promise<IosPrepareResult> {
    const extSignal = currentAbortSignal();
    let listOut: ExecFileResult;
    try {
      listOut = await this.deps.execFile(
        "xcrun",
        ["simctl", "list", "devices", "booted", "--json"],
        { timeout: 10_000, signal: extSignal },
      );
    } catch (err) {
      if (err instanceof DeviceError && err.kind === "timeout") throw err;
      throw DeviceError.unreachable(err instanceof Error ? err.message : String(err));
    }
    if (!listOut.success) {
      throw DeviceError.unreachable(
        `xcrun simctl list failed: ${execFailureDetail(listOut, "command failed")}`,
      );
    }

    const booted = parseBootedSimulators(asTextOutput(listOut.stdout));
    if (booted.length === 0) {
      throw DeviceError.unreachable(
        "No booted iOS Simulator found. Boot a simulator first (TEA never auto-boots simulators).",
      );
    }

    const trimmedReq = requested?.trim() || null;
    let selected: BootedSimulator;
    if (trimmedReq) {
      const hit = booted.find((s) => s.udid === trimmedReq);
      if (!hit) {
        const candidates = booted.map((s) => `${s.name} (${s.udid})`).join(", ");
        throw DeviceError.failure(
          "invalid_argument",
          `Requested iOS Simulator ${JSON.stringify(trimmedReq)} is not booted. Booted simulators: ${candidates}.`,
        );
      }
      selected = hit;
    } else if (booted.length === 1) {
      selected = booted[0]!;
    } else {
      const candidates = booted.map((s) => `${s.name} (${s.udid})`).join(", ");
      throw DeviceError.failure(
        "invalid_argument",
        `Expected 1 booted iOS Simulator; found ${booted.length}. Specify \`device\` (UDID): ${candidates}.`,
      );
    }

    const xctestrunPath = await this.ensureXctestrun(extSignal);
    if (extSignal?.aborted) {
      throw DeviceError.timeout("iOS Simulator preparation cancelled.");
    }

    const port = await this.deps.allocatePort();
    const token = randomUUID().replace(/-/g, "");
    const env: NodeJS.ProcessEnv = {
      ...this.getEnv(),
      TEST_RUNNER_TEA_HELPER_PORT: String(port),
      TEST_RUNNER_TEA_HELPER_TOKEN: token,
    };

    const runnerProcess = this.deps.spawn(
      "xcodebuild",
      [
        "test-without-building",
        "-xctestrun",
        xctestrunPath,
        "-destination",
        `platform=iOS Simulator,id=${selected.udid}`,
        "-only-testing:TeaIosHelperUITests/TeaIosHelperUITests/testRunner",
      ],
      {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    let runnerExitedDetail: string | null = null;
    let outputTail = "";
    const appendTail = (chunk: unknown) => {
      const str = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk ?? "");
      outputTail = (outputTail + str).slice(-4000);
    };
    const onExit = (code: unknown, sig: unknown) => {
      runnerExitedDetail = `xcodebuild test-without-building exited early (code=${String(code)}, signal=${String(sig)})`;
    };
    const onError = (err: unknown) => {
      runnerExitedDetail = `xcodebuild test-without-building failed: ${err instanceof Error ? err.message : String(err)}`;
    };
    runnerProcess.stdout?.on("data", appendTail);
    runnerProcess.stderr?.on("data", appendTail);
    runnerProcess.once?.("exit", onExit);
    runnerProcess.once?.("error", onError);

    const sleep = this.getSleep();
    try {
      for (let attempt = 0; attempt < PING_POLL_ATTEMPTS; attempt += 1) {
        if (extSignal?.aborted) {
          throw DeviceError.timeout("iOS Simulator preparation cancelled.");
        }
        if (runnerExitedDetail) {
          const tailNote = outputTail.trim() ? `: ${outputTail.trim()}` : "";
          throw DeviceError.unreachable(`${runnerExitedDetail}${tailNote}`);
        }
        try {
          const res = await this.deps.fetch(`http://127.0.0.1:${port}/ping`, {
            method: "GET",
            signal: combineAbortSignals(AbortSignal.timeout(2000), extSignal),
          });
          if (res.ok) {
            const pingText = await res.text();
            const parsed = parsePingPayload(pingText);
            if (parsed) {
              const connection: IosSimulatorConnection = {
                serial: selected.udid,
                token,
                port,
                scale: parsed.scale,
                widthPx: parsed.widthPx,
                heightPx: parsed.heightPx,
                runnerProcess,
                name: selected.name,
              };
              return { connection, warnings: [] };
            }
          }
        } catch (err) {
          if (extSignal?.aborted) {
            throw DeviceError.timeout("iOS Simulator preparation cancelled.");
          }
          if (err instanceof DeviceError && err.kind === "timeout") {
            throw err;
          }
          // Retry until helper starts listening
        }
        await sleep(PING_POLL_INTERVAL_MS, extSignal);
      }

      const tailNote = outputTail.trim() ? ` Output: ${outputTail.trim()}` : "";
      throw DeviceError.unreachable(
        `iOS Simulator helper failed to become ready on 127.0.0.1:${port}.${tailNote}`,
      );
    } catch (err) {
      terminateRunner(runnerProcess);
      throw err;
    } finally {
      runnerProcess.on?.("error", () => {});
      runnerProcess.removeListener?.("error", onError);
      runnerProcess.removeListener?.("exit", onExit);
      runnerProcess.stdout?.removeListener?.("data", appendTail);
      runnerProcess.stderr?.removeListener?.("data", appendTail);
      runnerProcess.stdout?.resume?.();
      runnerProcess.stderr?.resume?.();
    }
  }

  async dispose(c: Connection): Promise<void> {
    if (!c || typeof c !== "object") {
      return;
    }
    this.bufferedSignals.delete(c);
    const conn = c as Partial<IosSimulatorConnection>;
    if (this.landedConnections.has(c)) {
      terminateRunner(conn.runnerProcess);
      return;
    }
    this.landedConnections.add(c);
    try {
      if (typeof conn.port === "number" && conn.port > 0 && typeof conn.token === "string") {
        await this.deps.fetch(`http://127.0.0.1:${conn.port}/landing`, {
          method: "POST",
          headers: {
            "X-Tea-Token": conn.token,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ reason: "disposed", note: "Session disposed" }),
          signal: AbortSignal.timeout(400),
        });
      }
    } catch {
      // Best-effort graceful helper exit
    } finally {
      terminateRunner(conn.runnerProcess);
    }
  }

  async deviceEpochMs(_c: Connection): Promise<number | null> {
    return this.deps.nowMs ? this.deps.nowMs() : Date.now();
  }

  async page(c: Connection): Promise<string | null> {
    const raw = await this.requestText(c, "/state", null, 4500);
    const parsed = parseJsonObject(raw);
    if (!parsed || parsed.ok !== true) {
      throw DeviceError.command("iOS helper returned an invalid /state response.");
    }
    this.bufferUiSignals(c, parseIosUiSignals(raw));
    return nonEmptyString(parsed.active_app);
  }

  async tree(c: Connection, system = false): Promise<string> {
    return this.requestText(c, system ? "/tree?system=1" : "/tree", null, 10_000);
  }

  async shot(c: Connection): Promise<Frame> {
    const extSignal = currentAbortSignal();
    let out: ExecFileResult;
    try {
      out = await this.deps.execFile(
        "xcrun",
        ["simctl", "io", c.serial, "screenshot", "--type=jpeg", "-"],
        {
          encoding: "buffer",
          maxBuffer: 32 * 1024 * 1024,
          timeout: 10_000,
          signal: extSignal,
        },
      );
    } catch (err) {
      if (err instanceof DeviceError && err.kind === "timeout") throw err;
      throw DeviceError.failure(
        "screenshot_failed",
        `xcrun simctl io screenshot failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!out.success) {
      throw DeviceError.failure(
        "screenshot_failed",
        `xcrun simctl io screenshot failed: ${execFailureDetail(out, "command failed")}`,
      );
    }
    const bytes = Buffer.isBuffer(out.stdout)
      ? out.stdout
      : Buffer.from(out.stdout, "binary");
    const dims = parseJpegDimensions(bytes);
    if (!dims) {
      throw DeviceError.failure(
        "screenshot_failed",
        "xcrun simctl io screenshot did not return a valid JPEG image.",
      );
    }
    return {
      bytes,
      meta: {
        width: dims.width,
        height: dims.height,
        format: "jpeg",
      },
    };
  }

  async apps(c: Connection, includeSystemApps: boolean): Promise<AppInfo[]> {
    const extSignal = currentAbortSignal();
    const listOut = await this.deps
      .execFile("xcrun", ["simctl", "listapps", c.serial], {
        timeout: 15_000,
        maxBuffer: 32 * 1024 * 1024,
        signal: extSignal,
      })
      .catch((err) => {
        if (err instanceof DeviceError) throw err;
        throw DeviceError.command(err instanceof Error ? err.message : String(err));
      });
    if (!listOut.success) {
      throw DeviceError.command(
        `xcrun simctl listapps failed: ${execFailureDetail(listOut, "command failed")}`,
      );
    }

    const jsonOut = await this.deps
      .execFile("plutil", ["-convert", "json", "-o", "-", "-"], {
        input: asTextOutput(listOut.stdout),
        timeout: 10_000,
        maxBuffer: 32 * 1024 * 1024,
        signal: extSignal,
      })
      .catch((err) => {
        if (err instanceof DeviceError) throw err;
        throw DeviceError.command(err instanceof Error ? err.message : String(err));
      });
    if (!jsonOut.success) {
      throw DeviceError.command(
        `Failed to parse simctl listapps plist output: ${execFailureDetail(jsonOut, "plutil failed")}`,
      );
    }

    return parseSimctlAppsPlistJson(asTextOutput(jsonOut.stdout), includeSystemApps);
  }

  async launch(c: Connection, appId: string, entry?: string): Promise<string> {
    if (entry !== undefined) {
      throw DeviceError.failure(
        "invalid_argument",
        "openApp `entry` is not supported on ios (supportsAppEntry=false).",
      );
    }
    const trimmed = appId.trim();
    if (!trimmed || /\s/.test(trimmed)) {
      throw DeviceError.failure(
        "invalid_argument",
        "openApp requires a valid non-empty iOS bundle ID.",
      );
    }
    const extSignal = currentAbortSignal();
    const out = await this.deps
      .execFile("xcrun", ["simctl", "launch", c.serial, trimmed], {
        timeout: 15_000,
        signal: extSignal,
      })
      .catch((err) => {
        if (err instanceof DeviceError) throw err;
        throw DeviceError.command(err instanceof Error ? err.message : String(err));
      });
    if (!out.success) {
      throw DeviceError.command(
        `cannot open ${trimmed}: ${execFailureDetail(out, "simctl launch failed")}`,
      );
    }
    return trimmed;
  }

  async stop(c: Connection, appId: string): Promise<void> {
    const trimmed = appId.trim();
    if (!trimmed || /\s/.test(trimmed)) {
      throw DeviceError.failure(
        "invalid_argument",
        "closeApp requires a valid non-empty iOS bundle ID.",
      );
    }
    const extSignal = currentAbortSignal();
    const out = await this.deps
      .execFile("xcrun", ["simctl", "terminate", c.serial, trimmed], {
        timeout: 15_000,
        signal: extSignal,
      })
      .catch((err) => {
        if (err instanceof DeviceError) throw err;
        throw DeviceError.command(err instanceof Error ? err.message : String(err));
      });
    if (!out.success) {
      const detail = execFailureDetail(out, "simctl terminate failed");
      if (/found nothing to terminate|no such process|\bcode=3\b/i.test(detail)) {
        return;
      }
      throw DeviceError.command(`cannot close ${trimmed}: ${detail}`);
    }
  }

  async openUrl(c: Connection, rawUrl: string): Promise<string> {
    const url = rawUrl.trim();
    if (
      !url ||
      /[\s\x00-\x1f\x7f]/.test(url) ||
      !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(url)
    ) {
      throw DeviceError.failure(
        "invalid_argument",
        `Invalid URL ${JSON.stringify(rawUrl)}: expected a non-empty URI with scheme and no whitespace or control characters.`,
      );
    }
    const extSignal = currentAbortSignal();
    const out = await this.deps
      .execFile("xcrun", ["simctl", "openurl", c.serial, url], {
        timeout: 15_000,
        signal: extSignal,
      })
      .catch((err) => {
        if (err instanceof DeviceError) throw err;
        throw DeviceError.command(err instanceof Error ? err.message : String(err));
      });
    if (!out.success) {
      throw DeviceError.command(
        `the simulator refused to open ${url}: ${execFailureDetail(out, "simctl openurl failed")}`,
      );
    }
    return url;
  }

  async setClipboard(c: Connection, text: string): Promise<string> {
    if (!text) {
      throw DeviceError.failure("invalid_argument", "Clipboard text must not be empty.");
    }
    const extSignal = currentAbortSignal();
    const pbOut = await this.deps
      .execFile("xcrun", ["simctl", "pbcopy", c.serial], {
        input: text,
        encoding: "utf8",
        timeout: 10_000,
        signal: extSignal,
      })
      .catch((err) => {
        if (err instanceof DeviceError && err.kind === "timeout") throw err;
        throw DeviceError.failure(
          "clipboard_failed",
          err instanceof Error ? err.message : String(err),
        );
      });
    if (!pbOut.success) {
      throw DeviceError.failure(
        "clipboard_failed",
        `xcrun simctl pbcopy failed: ${execFailureDetail(pbOut, "pbcopy failed")}`,
      );
    }

    return `clipboard set (${text.length} chars)`;
  }

  async pressKey(c: Connection, key: PressKey, count = 1): Promise<string> {
    if (!IOS_SUPPORTED_KEYS.has(key)) {
      throw DeviceError.failure(
        "unsupported_key",
        `Key ${JSON.stringify(key)} is not supported on ios. Supported keys: home, enter, backspace.`,
      );
    }
    const n = Math.min(200, Math.max(1, Math.trunc(count)));
    const budgetMs = Math.max(6000, n * 50 + 3000);
    await this.requestText(c, "/key", { key, count: n }, budgetMs);
    return n === 1 ? `key ${key}` : `key ${key} x${n}`;
  }

  async perform(
    c: Connection,
    op: DeviceOp,
    body: Record<string, unknown>,
  ): Promise<string> {
    const endpoint = opPath(op);
    if (op === "input_text" && body.append !== undefined) {
      throw DeviceError.failure(
        "invalid_argument",
        "inputText `append` is not supported on ios; ios inputText performs single-step append typing without an `append` option.",
      );
    }

    const wait = Math.min(
      typeof body.timeout_ms === "number" ? body.timeout_ms : 1500,
      30_000,
    );
    const rawDuration =
      typeof body.duration_ms === "number"
        ? body.duration_ms
        : typeof body.duration === "number"
          ? body.duration
          : 0;
    const duration = Math.min(rawDuration, 10_000);
    const budgetMs = Math.max(wait + duration + 3000, 6000);

    const raw = await this.requestText(c, endpoint, body, budgetMs);
    if (op === "landing") {
      this.landedConnections.add(c);
    }
    return raw;
  }

  async waitTransient(
    c: Connection,
    body: { text: string; match_mode: string; timeout_ms: number },
  ): Promise<TransientWaitResult> {
    const raw = await this.perform(c, "wait_transient", body);
    const parsed = parseTransientWaitResult(raw);
    if (parsed.matched && parsed.kind !== "notification") {
      throw DeviceError.command(
        `iOS helper /wait_transient returned unexpected kind ${JSON.stringify(parsed.kind ?? null)}; expected "notification".`,
      );
    }
    return parsed;
  }

  async uiSignals(c: Connection): Promise<UiSignals> {
    const buffered = this.consumeBufferedUiSignals(c);
    try {
      const raw = await this.requestText(c, "/state", null, 4500);
      const live = parseIosUiSignals(raw);
      if (!buffered) return live;
      return {
        nowEpochMs: live.nowEpochMs ?? buffered.nowEpochMs,
        keyboardVisible: live.keyboardVisible ?? buffered.keyboardVisible,
        activeApp: live.activeApp ?? null,
        events: [...buffered.events, ...live.events],
      };
    } catch (err) {
      if (buffered) {
        this.bufferUiSignals(c, buffered);
      }
      throw err;
    }
  }

  private scanIpsDiagnostics(c: Connection): Promise<ParsedIpsDiagnostic[]> {
    const existing = this.inFlightIpsScans.get(c);
    if (existing) {
      return existing;
    }
    const scan = this.performIpsDiagnosticsScan(c).finally(() => {
      if (this.inFlightIpsScans.get(c) === scan) {
        this.inFlightIpsScans.delete(c);
      }
    });
    this.inFlightIpsScans.set(c, scan);
    return scan;
  }

  private async performIpsDiagnosticsScan(c: Connection): Promise<ParsedIpsDiagnostic[]> {
    const diagDir = path.join(this.getHomeDir(), "Library", "Logs", "DiagnosticReports");
    let files: string[];
    try {
      files = await this.deps.readDir(diagDir);
    } catch {
      return [];
    }

    const ipsNames = files.filter((name) => name.toLowerCase().endsWith(".ips"));
    const statted: Array<{ fileName: string; fullPath: string; mtimeMs: number }> = [];
    for (const fileName of ipsNames) {
      const fullPath = path.join(diagDir, fileName);
      try {
        const st = await this.deps.stat(fullPath);
        if (!st.isFile()) continue;
        statted.push({ fileName, fullPath, mtimeMs: st.mtimeMs });
      } catch {
        continue;
      }
    }
    statted.sort((a, b) =>
      a.mtimeMs !== b.mtimeMs ? a.mtimeMs - b.mtimeMs : a.fileName.localeCompare(b.fileName),
    );
    const recent = statted.slice(-MAX_IPS_FILES_PER_SCAN);

    const parsedList: ParsedIpsDiagnostic[] = [];
    for (const { fullPath, mtimeMs } of recent) {
      let diag: ParsedIpsDiagnostic | null;
      const cached = this.ipsParseCache.get(fullPath);
      if (cached && cached.mtimeMs === mtimeMs) {
        this.ipsParseCache.delete(fullPath);
        this.ipsParseCache.set(fullPath, cached);
        diag = cached.diag;
      } else {
        let raw: string;
        try {
          raw = asTextOutput(await this.deps.readFile(fullPath, "utf8"));
        } catch {
          continue;
        }
        diag = parseIpsDiagnosticReport(raw, mtimeMs);
        this.ipsParseCache.delete(fullPath);
        this.ipsParseCache.set(fullPath, { mtimeMs, diag });
        if (this.ipsParseCache.size > MAX_IPS_PARSE_CACHE_ENTRIES) {
          const oldest = this.ipsParseCache.keys().next().value;
          if (oldest !== undefined) {
            this.ipsParseCache.delete(oldest);
          }
        }
      }

      if (!diag) continue;
      if (diag.simulatorUdid !== null && diag.simulatorUdid !== c.serial) continue;
      if (diag.simulatorUdid === null) {
        if (diag.platform !== null) {
          if (diag.platform !== 7) continue;
        } else if (diag.osVersion !== null && /^macOS\b/i.test(diag.osVersion)) {
          continue;
        }
      }
      parsedList.push(diag);
    }

    parsedList.sort((a, b) => a.report.timestampMs - b.report.timestampMs);
    return parsedList;
  }

  async pollCrashes(
    c: Connection,
    sinceEpochMs: number,
  ): Promise<{ reports: CrashReport[]; maxEpochMs: number | null }> {
    const diagnostics = await this.scanIpsDiagnostics(c);
    const crashes = diagnostics
      .filter(
        (d): d is Extract<ParsedIpsDiagnostic, { kind: "crash" }> =>
          d.kind === "crash" && d.report.timestampMs > sinceEpochMs,
      )
      .map((d) => d.report);

    if (crashes.length === 0) {
      return { reports: [], maxEpochMs: null };
    }
    const maxEpochMs = crashes.reduce(
      (max, r) => Math.max(max, r.timestampMs),
      crashes[0]!.timestampMs,
    );
    const bounded =
      crashes.length > MAX_REPORTS_PER_POLL
        ? crashes.slice(crashes.length - MAX_REPORTS_PER_POLL)
        : crashes;
    return { reports: bounded, maxEpochMs };
  }

  async pollSystemEvents(
    c: Connection,
    sinceEpochMs: number,
    trackedPackages: ReadonlySet<string>,
    _lastKnownPage: string | null,
    envBaseline: EnvBaseline,
  ): Promise<DeviceEventBatch> {
    const diagnostics = await this.scanIpsDiagnostics(c);
    const watchdogs = diagnostics
      .filter(
        (d): d is Extract<ParsedIpsDiagnostic, { kind: "watchdog" }> =>
          d.kind === "watchdog" &&
          d.report.timestampMs > sinceEpochMs &&
          pkgMatchesTracked(d.report.app, trackedPackages),
      )
      .map((d) => d.report);

    const maxEpochMs =
      watchdogs.length > 0
        ? watchdogs.reduce((max, w) => Math.max(max, w.timestampMs), watchdogs[0]!.timestampMs)
        : null;
    const bounded =
      watchdogs.length > MAX_REPORTS_PER_POLL
        ? watchdogs.slice(watchdogs.length - MAX_REPORTS_PER_POLL)
        : watchdogs;

    return {
      events: [],
      anrs: [],
      watchdogs: bounded,
      maxEpochMs,
      updatedEnv: envBaseline,
      discoveredPackages: [],
    };
  }
}
