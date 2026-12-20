import { currentAbortSignal } from "../abort.js";
import { TeaError } from "../errors.js";
import {
  EVENT_LOG_TAGS,
  type ExitInfoEntry,
  MAX_ANRS_PER_POLL,
  MAX_EXIT_INFO_PKGS_PER_POLL,
  NATIVE_TOMBSTONE_GRACE_MS,
  PRE_CRASH_LOG_LINES,
  collectPreCrashLogLines,
  parseCrashLogcat,
  parseEventLogcat,
  parseExitInfo,
} from "./android-logcat.js";
import { validAppId } from "./android-signals.js";
import type { ExecResult } from "./android-transport.js";
import { abortableDeviceSleep } from "./helper-http.js";
import {
  type AnrReport,
  type CrashReport,
  type DeviceEventBatch,
  type EnvBaseline,
  basePackageName,
} from "./types.js";

function rethrowIfCancelled(err: unknown, context: string): void {
  if (currentAbortSignal()?.aborted || (err instanceof TeaError && err.kind === "cancelled")) {
    throw err instanceof TeaError
      ? err
      : TeaError.cancelled(`${context} cancelled.`, { cause: err });
  }
}

export interface AndroidLogcatIo {
  adbCmdWithTimeout(args: string[], seconds: number): Promise<ExecResult>;
  adbShellWithTimeout(serial: string, cmd: string, seconds: number): Promise<string>;
}

export async function readEventLogcat(
  io: AndroidLogcatIo,
  serial: string,
  sinceEpochMs: number,
): Promise<string | null> {
  const sec = Math.floor(sinceEpochMs / 1000);
  const ms = String(sinceEpochMs % 1000).padStart(3, "0");
  const args = [
    "-s",
    serial,
    "logcat",
    "-b",
    "events",
    "-v",
    "epoch",
    "-d",
    "-T",
    `${sec}.${ms}`,
    "-s",
    ...EVENT_LOG_TAGS,
  ];
  try {
    const out = await io.adbCmdWithTimeout(args, 5);
    return out.success ? out.stdout : null;
  } catch (err) {
    rethrowIfCancelled(err, "Event logcat read");
    return null;
  }
}

export async function readExitInfo(
  io: AndroidLogcatIo,
  serial: string,
  pkg: string,
): Promise<string | null> {
  if (!validAppId(pkg)) return null;
  try {
    return await io.adbShellWithTimeout(serial, `dumpsys activity exit-info ${pkg}`, 5);
  } catch (err) {
    rethrowIfCancelled(err, "Exit info read");
    return null;
  }
}

export async function readCrashLogcat(
  io: AndroidLogcatIo,
  serial: string,
  sinceEpochMs: number,
): Promise<string | null> {
  const sec = Math.floor(sinceEpochMs / 1000);
  const ms = String(sinceEpochMs % 1000).padStart(3, "0");
  const args = ["-s", serial, "logcat", "-b", "crash", "-v", "epoch", "-d", "-T", `${sec}.${ms}`];
  try {
    const out = await io.adbCmdWithTimeout(args, 5);
    return out.success ? out.stdout : null;
  } catch (err) {
    rethrowIfCancelled(err, "Crash logcat read");
    return null;
  }
}

export async function readPidPreCrashLogs(
  io: AndroidLogcatIo,
  serial: string,
  pid: number,
): Promise<string[]> {
  const args = [
    "-s",
    serial,
    "logcat",
    "-b",
    "main,system",
    "-v",
    "threadtime",
    "-d",
    `--pid=${pid}`,
    "-t",
    String(PRE_CRASH_LOG_LINES),
  ];
  try {
    const out = await io.adbCmdWithTimeout(args, 5);
    if (!out.success) return [];
    return collectPreCrashLogLines(out.stdout);
  } catch (err) {
    rethrowIfCancelled(err, "Pre-crash log read");
    return [];
  }
}

export interface AndroidCrashPollHooks {
  readCrashLogcat(serial: string, sinceEpochMs: number): Promise<string | null>;
  readEventLogcat(serial: string, sinceEpochMs: number): Promise<string | null>;
  readExitInfo(serial: string, pkg: string): Promise<string | null>;
  readPidPreCrashLogs(serial: string, pid: number): Promise<string[]>;
}

export async function pollAndroidCrashes(
  hooks: AndroidCrashPollHooks,
  serial: string,
  sinceEpochMs: number,
): Promise<{ reports: CrashReport[]; maxEpochMs: number | null }> {
  const extSignal = currentAbortSignal();
  if (extSignal?.aborted) {
    throw TeaError.cancelled("Crash polling cancelled.");
  }

  const raw = await hooks.readCrashLogcat(serial, sinceEpochMs);
  if (raw === null) return { reports: [], maxEpochMs: null };

  let parsed = parseCrashLogcat(raw, sinceEpochMs);
  if (parsed.hasUnpairedNativeSignal) {
    await abortableDeviceSleep(NATIVE_TOMBSTONE_GRACE_MS, extSignal, "Crash polling cancelled.");
    const retryRaw = await hooks.readCrashLogcat(serial, sinceEpochMs);
    if (retryRaw !== null) {
      const retry = parseCrashLogcat(retryRaw, sinceEpochMs);
      parsed = {
        reports: retry.reports,
        maxEpochMs:
          retry.maxEpochMs !== null
            ? parsed.maxEpochMs !== null
              ? Math.max(parsed.maxEpochMs, retry.maxEpochMs)
              : retry.maxEpochMs
            : parsed.maxEpochMs,
        hasUnpairedNativeSignal: retry.hasUnpairedNativeSignal,
      };
    }
  }

  for (const report of parsed.reports) {
    if (report.pid !== null) {
      report.preCrashLogs = await hooks.readPidPreCrashLogs(serial, report.pid);
    }
  }

  return {
    reports: parsed.reports,
    maxEpochMs: parsed.maxEpochMs,
  };
}

export async function pollAndroidSystemEvents(
  hooks: AndroidCrashPollHooks,
  serial: string,
  sinceEpochMs: number,
  trackedPackages: ReadonlySet<string>,
  prevPage: string | null,
  envBaseline: EnvBaseline,
): Promise<DeviceEventBatch> {
  if (currentAbortSignal()?.aborted) {
    throw TeaError.cancelled("System event polling cancelled.");
  }

  const raw = await hooks.readEventLogcat(serial, sinceEpochMs);
  if (raw === null) {
    return {
      events: [],
      anrs: [],
      maxEpochMs: null,
      updatedEnv: envBaseline,
      discoveredPackages: [],
    };
  }

  const parsed = parseEventLogcat(raw, sinceEpochMs, trackedPackages, prevPage, envBaseline);

  const exitPkgs: string[] = [];
  for (const rawName of [
    ...parsed.procDied.map((d) => basePackageName(d.proc)),
    ...parsed.anrCandidates.map((a) => basePackageName(a.app)),
  ]) {
    if (rawName && !exitPkgs.includes(rawName)) {
      exitPkgs.push(rawName);
      if (exitPkgs.length >= MAX_EXIT_INFO_PKGS_PER_POLL) break;
    }
  }

  const exitMap = new Map<number, ExitInfoEntry>();
  for (const pkg of exitPkgs) {
    const dump = await hooks.readExitInfo(serial, pkg);
    if (dump !== null) {
      for (const [pid, entry] of parseExitInfo(dump)) {
        exitMap.set(pid, entry);
      }
    }
  }

  for (const died of parsed.procDied) {
    const exit = exitMap.get(died.pid);
    if (exit?.isIsolatedCleanup) continue;
    const reason = exit?.reasonLabel ?? died.killReason;
    const detail = reason
      ? `${died.proc} (pid=${died.pid}, reason=${reason})`
      : `${died.proc} (pid=${died.pid})`;
    parsed.events.push({
      epochMs: died.ts,
      kind: "process_died",
      pkg: basePackageName(died.proc),
      component: null,
      pid: died.pid,
      detail,
    });
  }

  const anrStart = Math.max(0, parsed.anrCandidates.length - MAX_ANRS_PER_POLL);
  const anrs: AnrReport[] = [];
  for (const cand of parsed.anrCandidates.slice(anrStart)) {
    const preAnrLogs = await hooks.readPidPreCrashLogs(serial, cand.pid);
    const exitInfo = exitMap.get(cand.pid)?.rawSummary ?? null;
    anrs.push({
      timestampMs: cand.ts,
      app: cand.app,
      pid: cand.pid,
      reason: cand.reason,
      exitInfo,
      preAnrLogs,
    });
  }

  return {
    events: parsed.events,
    anrs,
    maxEpochMs: parsed.maxEpochMs,
    updatedEnv: parsed.updatedEnv,
    discoveredPackages: parsed.discoveredPackages,
  };
}
