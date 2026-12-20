import { closeSync, mkdirSync, openSync, readSync, statSync, writeSync } from "node:fs";
import {
  readFile as nodeReadFile,
  readdir as nodeReadDir,
  stat as nodeStat,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { abortableSleep, currentAbortSignal, runWithoutAbortSignal } from "../../abort.js";
import type { AppInfo } from "../../reply.js";
import {
  type ExecFileFn,
  type ExecFileResult,
  type FsOps,
  type SpawnFn,
  asRecord,
  asTextOutput,
  defaultAllocatePort,
  defaultExecFile,
  defaultSpawn,
  execFailureDetail,
  nonEmptyString,
  parseJsonObject,
  terminateRunner,
} from "../process.js";
import {
  type Connection,
  DeviceError,
  type PrepareOptions,
  PrepareResult,
  ProviderRuntimeInfo,
  helperSetupRequiredError,
} from "../types.js";
import {
  type BootedSimulator,
  type IosHostAdapter,
  type IosHostConnection,
  type WaitForPingFn,
  selectBootedSimulator,
} from "./host-adapter.js";
import { IosProvider } from "./ios-provider.js";
import { isTeaHelperAppId } from "./ips.js";
import { isPlistDict, parsePlistXml } from "./plist.js";
import { getTeaPackageVersion } from "./release-assets.js";
import { SIMULATOR_RUNNER_BUNDLE_ID, parsePlistShortVersion } from "./simulator-build.js";

export const DEFAULT_SIMULATOR_RUNNER_EXECUTABLE = "TeaHelperUITests-Runner";

const DEFAULT_LOG_TAIL_BYTES = 1024;
const MAX_IN_MEMORY_LOG_BYTES = 8192;

export type { BootedSimulator };
export type IosSimulatorConnection = IosHostConnection;

export interface IosPrepareResult extends PrepareResult {
  connection: IosSimulatorConnection;
}

export interface IosSimDeps extends FsOps {
  execFile: ExecFileFn;
  spawn: SpawnFn;
  fetch: typeof globalThis.fetch;
  allocatePort: () => Promise<number>;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  nowMs?: () => number;
  homeDir?: () => string;
  arch?: () => string;
  env?: () => NodeJS.ProcessEnv;
  helperRootDir?: () => string;
  expectedVersion?: () => string;
  readLogTail?: (logPath: string, maxBytes?: number) => string;
  killPid?: (pid: number, signal?: NodeJS.Signals) => void;
}

export function defaultReadLogTail(logPath: string, maxBytes = DEFAULT_LOG_TAIL_BYTES): string {
  try {
    const st = statSync(logPath);
    if (!st.isFile() || st.size <= 0) return "";
    const len = Math.min(st.size, Math.max(1, maxBytes));
    const offset = st.size - len;
    const buf = Buffer.alloc(len);
    const fd = openSync(logPath, "r");
    try {
      const bytesRead = readSync(fd, buf, 0, len, offset);
      return buf.subarray(0, bytesRead).toString("utf8").trim();
    } finally {
      closeSync(fd);
    }
  } catch {
    return "";
  }
}

function sanitizeRunnerExecutable(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("..")) {
    return null;
  }
  return trimmed;
}

export function parseMatchingRunnerPids(
  psStdout: string,
  runnerExecutablePath: string,
  selfPid = process.pid,
): number[] {
  if (!runnerExecutablePath) return [];
  const seen = new Set<number>();
  const out: number[] = [];
  for (const rawLine of psStdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^(\d+)\s+(.+)$/.exec(line);
    if (!match?.[1] || !match[2]) continue;
    const pid = Number.parseInt(match[1], 10);
    const command = match[2];
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === selfPid || seen.has(pid)) continue;
    if (!command.includes(runnerExecutablePath)) continue;
    seen.add(pid);
    out.push(pid);
  }
  return out;
}

export function buildSimulatorDyldEnv(devDir: string): {
  dyldFrameworkPath: string;
  dyldLibraryPath: string;
} {
  const clean = devDir.trim().replace(/\/+$/, "");
  const simDevDir = path.join(clean, "Platforms", "iPhoneSimulator.platform", "Developer");
  return {
    dyldFrameworkPath: [
      path.join(simDevDir, "Library", "Frameworks"),
      path.join(simDevDir, "Library", "PrivateFrameworks"),
    ].join(":"),
    dyldLibraryPath: [
      path.join(simDevDir, "usr", "lib"),
      path.join(simDevDir, "Library", "PrivateFrameworks"),
    ].join(":"),
  };
}

function createDefaultSimDeps(): IosSimDeps {
  return {
    execFile: defaultExecFile,
    spawn: defaultSpawn,
    fetch: globalThis.fetch,
    readDir: (dirPath) => nodeReadDir(dirPath),
    readFile: (filePath, encoding) =>
      encoding ? nodeReadFile(filePath, encoding) : nodeReadFile(filePath),
    stat: (filePath) => nodeStat(filePath),
    allocatePort: defaultAllocatePort,
    sleep: (ms, signal) =>
      abortableSleep(ms, signal, () => DeviceError.timeout("Device operation cancelled.")),
    nowMs: () => Date.now(),
    homeDir: () => os.homedir(),
    arch: () => process.arch,
    env: () => process.env,
    expectedVersion: getTeaPackageVersion,
    readLogTail: defaultReadLogTail,
    killPid: (pid, signal) => process.kill(pid, signal),
  };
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
      if (!udid || state.toLowerCase() !== "booted" || !isAvailable || seen.has(udid)) continue;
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
    if (!includeSystemApps && appType?.toLowerCase() === "system") continue;
    const appId = nonEmptyString(rec.CFBundleIdentifier) ?? nonEmptyString(key);
    if (!appId || /\s/.test(appId) || isTeaHelperAppId(appId) || seen.has(appId)) continue;
    seen.add(appId);
    apps.push({
      appId,
      name: nonEmptyString(rec.CFBundleDisplayName) ?? nonEmptyString(rec.CFBundleName) ?? null,
    });
  }
  apps.sort((a, b) => (a.appId < b.appId ? -1 : a.appId > b.appId ? 1 : 0));
  return apps;
}

function parsePlistBool(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value !== 0;
  return null;
}

export function resolveHardwareKeyboardConnected(
  prefs: Record<string, unknown>,
  udid: string,
): boolean | null {
  if (Object.keys(prefs).length === 0) return null;

  const trimmedUdid = udid.trim();
  const devicePrefs = asRecord(prefs.DevicePreferences);
  if (trimmedUdid && devicePrefs) {
    let entry = Object.prototype.hasOwnProperty.call(devicePrefs, trimmedUdid)
      ? asRecord(devicePrefs[trimmedUdid])
      : null;
    if (!entry) {
      const lowerUdid = trimmedUdid.toLowerCase();
      for (const [key, val] of Object.entries(devicePrefs)) {
        if (key.toLowerCase() === lowerUdid) {
          entry = asRecord(val);
          if (entry) break;
        }
      }
    }
    if (entry) {
      const perDevice = parsePlistBool(entry.ConnectHardwareKeyboard);
      if (perDevice !== null) return perDevice;
    }
  }

  const topLevel = parsePlistBool(prefs.ConnectHardwareKeyboard);
  return topLevel !== null ? topLevel : true;
}

export class SimulatorHostAdapter implements IosHostAdapter {
  readonly platform = "ios-simulator" as const;
  readonly platformLabel = "iOS Simulator";
  readonly ipsPlatformCode = 7 as const;
  readonly fetchImpl: typeof globalThis.fetch;
  readonly sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly fsOps: FsOps;
  readonly nowMs?: () => number;
  private readonly deps: IosSimDeps;
  private readonly logClosers = new WeakMap<Connection, () => void>();
  private readonly runnerExecutables = new WeakMap<Connection, string>();

  constructor(deps?: Partial<IosSimDeps>) {
    this.deps = { ...createDefaultSimDeps(), ...deps };
    this.fetchImpl = this.deps.fetch;
    this.sleepImpl = this.deps.sleep;
    this.nowMs = this.deps.nowMs;
    this.fsOps = {
      readDir: this.deps.readDir,
      readFile: this.deps.readFile,
      stat: this.deps.stat,
    };
  }

  async runtimeInfo(c: IosHostConnection): Promise<ProviderRuntimeInfo> {
    const extSignal = currentAbortSignal();
    if (extSignal?.aborted) throw DeviceError.timeout("Device command cancelled.");
    try {
      const exportOut = await this.deps.execFile(
        "defaults",
        ["export", "com.apple.iphonesimulator", "-"],
        { encoding: "buffer", timeout: 3_000, signal: extSignal },
      );
      if (extSignal?.aborted) throw DeviceError.timeout("Device command cancelled.");
      const rawText = asTextOutput(exportOut.stdout);
      if (!exportOut.success || rawText.trim().length === 0) {
        return { hardwareKeyboardConnected: null };
      }
      const prefs = asRecord(parsePlistXml(rawText));
      return {
        hardwareKeyboardConnected: prefs ? resolveHardwareKeyboardConnected(prefs, c.serial) : null,
      };
    } catch (err) {
      if (extSignal?.aborted) {
        throw err instanceof DeviceError ? err : DeviceError.timeout("Device command cancelled.");
      }
      return { hardwareKeyboardConnected: null };
    }
  }

  private async readInstalledRunnerMetadata(
    installedAppDir: string,
    extSignal?: AbortSignal,
  ): Promise<{ version: string | null; executable: string }> {
    if (!installedAppDir) {
      return { version: null, executable: DEFAULT_SIMULATOR_RUNNER_EXECUTABLE };
    }
    const infoPlistPath = path.join(installedAppDir, "Info.plist");
    let xmlExecutable: string | null = null;
    try {
      const raw = await this.deps.readFile(infoPlistPath);
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, "utf8");
      const isBinaryPlist = buf.length >= 8 && buf.subarray(0, 8).toString("ascii") === "bplist00";
      if (!isBinaryPlist) {
        const xml = buf.toString("utf8");
        let version: string | null = null;
        try {
          const parsed = parsePlistXml(xml);
          if (isPlistDict(parsed)) {
            if (typeof parsed.CFBundleShortVersionString === "string") {
              const trimmedVer = parsed.CFBundleShortVersionString.trim();
              if (trimmedVer) version = trimmedVer;
            }
            xmlExecutable = sanitizeRunnerExecutable(parsed.CFBundleExecutable);
          }
        } catch {
          // Fall back to parsePlistShortVersion / plutil
        }
        if (!version) {
          version = parsePlistShortVersion(xml);
        }
        if (version) {
          return {
            version,
            executable: xmlExecutable ?? DEFAULT_SIMULATOR_RUNNER_EXECUTABLE,
          };
        }
      }
    } catch {
      // Fall back to plutil (handles binary plists or mocked execFile)
    }

    let version: string | null = null;
    try {
      const out = await this.deps.execFile(
        "plutil",
        ["-extract", "CFBundleShortVersionString", "raw", infoPlistPath],
        { timeout: 5_000, signal: extSignal },
      );
      if (out.success) {
        const ver = asTextOutput(out.stdout).trim();
        if (ver) version = ver;
      }
    } catch (err) {
      if (extSignal?.aborted) {
        throw err instanceof DeviceError
          ? err
          : DeviceError.timeout("iOS Simulator preparation cancelled.");
      }
    }

    let executable = xmlExecutable;
    if (!executable) {
      try {
        const execOut = await this.deps.execFile(
          "plutil",
          ["-extract", "CFBundleExecutable", "raw", infoPlistPath],
          { timeout: 5_000, signal: extSignal },
        );
        if (execOut.success) {
          executable = sanitizeRunnerExecutable(asTextOutput(execOut.stdout));
        }
      } catch (err) {
        if (extSignal?.aborted) {
          throw err instanceof DeviceError
            ? err
            : DeviceError.timeout("iOS Simulator preparation cancelled.");
        }
      }
    }

    return {
      version,
      executable: executable ?? DEFAULT_SIMULATOR_RUNNER_EXECUTABLE,
    };
  }

  private async terminateStaleSpawnedRunners(
    runnerExecutablePath: string,
    extSignal?: AbortSignal,
  ): Promise<number> {
    let psOut: ExecFileResult;
    try {
      psOut = await this.deps.execFile("ps", ["-eo", "pid=,command="], {
        timeout: 3_000,
        signal: extSignal,
      });
    } catch (err) {
      if (extSignal?.aborted) {
        throw err instanceof DeviceError
          ? err
          : DeviceError.timeout("iOS Simulator preparation cancelled.");
      }
      return 0;
    }
    if (!psOut.success) return 0;
    const pids = parseMatchingRunnerPids(asTextOutput(psOut.stdout), runnerExecutablePath);
    const killFn = this.deps.killPid ?? ((pid, signal) => process.kill(pid, signal));
    let killed = 0;
    for (const pid of pids) {
      try {
        killFn(pid, "SIGTERM");
        killed += 1;
      } catch {
        // Process already exited or cannot be signaled
      }
    }
    return killed;
  }

  async prepareHost(
    requested: string | null | undefined,
    waitForPing: WaitForPingFn,
    opts?: PrepareOptions,
  ): Promise<IosPrepareResult> {
    const extSignal = currentAbortSignal();
    let listOut: ExecFileResult;
    try {
      listOut = await this.deps.execFile("xcrun", ["simctl", "list", "devices", "booted", "--json"], {
        timeout: 20_000,
        signal: extSignal,
      });
    } catch (err) {
      if (err instanceof DeviceError && err.kind === "timeout") throw err;
      throw DeviceError.unreachable(err instanceof Error ? err.message : String(err));
    }
    if (!listOut.success) {
      throw DeviceError.unreachable(
        `xcrun simctl list failed: ${execFailureDetail(listOut, "command failed")}`,
      );
    }

    const selected = selectBootedSimulator(parseBootedSimulators(asTextOutput(listOut.stdout)), requested);

    let containerOut: ExecFileResult;
    try {
      containerOut = await this.deps.execFile(
        "xcrun",
        ["simctl", "get_app_container", selected.udid, SIMULATOR_RUNNER_BUNDLE_ID, "app"],
        { timeout: 20_000, signal: extSignal },
      );
    } catch (err) {
      if (err instanceof DeviceError && err.kind === "timeout") throw err;
      throw DeviceError.unreachable(err instanceof Error ? err.message : String(err));
    }
    if (!containerOut.success) {
      throw helperSetupRequiredError(
        "ios-simulator",
        `iOS Simulator helper runner (${SIMULATOR_RUNNER_BUNDLE_ID}) is not installed on "${selected.name}" (${selected.udid}).`,
        selected.udid,
      );
    }

    const installedAppDir = asTextOutput(containerOut.stdout).trim();
    if (!installedAppDir) {
      throw helperSetupRequiredError(
        "ios-simulator",
        `iOS Simulator helper runner (${SIMULATOR_RUNNER_BUNDLE_ID}) container path is empty on "${selected.name}" (${selected.udid}).`,
        selected.udid,
      );
    }
    const expectedVersion = this.deps.expectedVersion?.() ?? getTeaPackageVersion();
    const installedMeta = await this.readInstalledRunnerMetadata(installedAppDir, extSignal);
    if (installedMeta.version !== null && installedMeta.version !== expectedVersion) {
      throw helperSetupRequiredError(
        "ios-simulator",
        `iOS Simulator helper version mismatch on "${selected.name}" (${selected.udid}): installed ${installedMeta.version}, expected ${expectedVersion}.`,
        selected.udid,
      );
    }
    const runnerExecutablePath = path.join(installedAppDir, installedMeta.executable);

    let xcodeSelectOut: ExecFileResult;
    try {
      xcodeSelectOut = await this.deps.execFile("xcode-select", ["-p"], {
        timeout: 5_000,
        signal: extSignal,
      });
    } catch (err) {
      if (err instanceof DeviceError && err.kind === "timeout") throw err;
      throw DeviceError.unreachable(
        `Xcode developer tools are required (xcode-select -p failed): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const devDir = asTextOutput(xcodeSelectOut.stdout).trim();
    if (!xcodeSelectOut.success || !devDir) {
      throw DeviceError.unreachable(
        `Xcode developer tools are required (xcode-select -p failed): ${execFailureDetail(xcodeSelectOut, "empty developer path")}`,
      );
    }
    const { dyldFrameworkPath, dyldLibraryPath } = buildSimulatorDyldEnv(devDir);

    // Best-effort cleanup of any stale Runner process left from an interrupted session
    try {
      await this.deps.execFile(
        "xcrun",
        ["simctl", "terminate", selected.udid, SIMULATOR_RUNNER_BUNDLE_ID],
        { timeout: 5_000, signal: extSignal },
      );
    } catch (err) {
      if (extSignal?.aborted) {
        throw err instanceof DeviceError
          ? err
          : DeviceError.timeout("iOS Simulator preparation cancelled.");
      }
    }
    const killedStale = await this.terminateStaleSpawnedRunners(runnerExecutablePath, extSignal);
    if (killedStale > 0) {
      await this.deps.sleep?.(150, extSignal);
    }

    const port = await this.deps.allocatePort();
    let logPath: string | undefined;
    let logFd: number | null = null;
    if (opts?.logsDir) {
      logPath = path.join(opts.logsDir, "ios-helper.log");
      try {
        mkdirSync(opts.logsDir, { recursive: true });
        logFd = openSync(logPath, "w");
      } catch {
        logFd = null;
      }
    }

    const closeLogFd = () => {
      if (logFd !== null) {
        const fd = logFd;
        logFd = null;
        try {
          closeSync(fd);
        } catch {
          // Ignore close error
        }
      }
    };

    let logRing = "";
    const appendLogChunk = (chunk: unknown) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      if (buf.length === 0) return;
      if (logFd !== null) {
        try {
          writeSync(logFd, buf);
        } catch {
          // Best-effort log persistence
        }
      }
      const text = buf.toString("utf8");
      logRing += text;
      if (logRing.length > MAX_IN_MEMORY_LOG_BYTES) {
        logRing = logRing.slice(-MAX_IN_MEMORY_LOG_BYTES);
      }
    };

    const getLogTail = (maxBytes = DEFAULT_LOG_TAIL_BYTES): string => {
      const ringTail = (logRing.length > maxBytes ? logRing.slice(-maxBytes) : logRing).trim();
      if (ringTail) return ringTail;
      if (logPath) {
        return (this.deps.readLogTail ?? defaultReadLogTail)(logPath, maxBytes);
      }
      return (this.deps.readLogTail?.("", maxBytes) ?? "").trim();
    };

    // Launch the installed runner binary directly via `simctl spawn` so it starts in the background
    // instead of activating foreground UI (which triggers XCTest's Home-button backgrounding and
    // deadlocks with Code=10300 whenever a SpringBoard modal alert is on screen).
    let runnerProcess;
    try {
      runnerProcess = this.deps.spawn(
        "xcrun",
        [
          "simctl",
          "spawn",
          selected.udid,
          runnerExecutablePath,
        ],
        {
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            ...(this.deps.env?.() ?? process.env),
            SIMCTL_CHILD_TEA_HELPER_PORT: String(port),
            SIMCTL_CHILD_DYLD_FRAMEWORK_PATH: dyldFrameworkPath,
            SIMCTL_CHILD_DYLD_LIBRARY_PATH: dyldLibraryPath,
          },
        },
      );
    } catch (err) {
      closeLogFd();
      if (err instanceof DeviceError && err.kind === "timeout") throw err;
      throw DeviceError.unreachable(
        `Failed to launch iOS Simulator helper: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    let runnerExited = false;
    let runnerExitCode: number | null = null;
    let runnerExitSignal: string | null = null;
    let runnerSpawnError: string | null = null;

    runnerProcess.stdout?.on("data", (chunk: unknown) => {
      appendLogChunk(chunk);
    });
    runnerProcess.stderr?.on("data", (chunk: unknown) => {
      appendLogChunk(chunk);
    });
    runnerProcess.on?.("error", (err: unknown) => {
      runnerSpawnError = err instanceof Error ? err.message : String(err);
      runnerExited = true;
    });
    runnerProcess.on?.("exit", (code: unknown, signal: unknown) => {
      runnerExited = true;
      runnerExitCode = typeof code === "number" ? code : null;
      runnerExitSignal = typeof signal === "string" ? signal : null;
    });

    const getRunnerExitDetail = (): string | null => {
      if (runnerSpawnError) {
        return `iOS Simulator helper launcher failed: ${runnerSpawnError}`;
      }
      if (
        !runnerExited &&
        runnerProcess.exitCode === undefined &&
        runnerProcess.signalCode === undefined
      ) {
        return null;
      }
      if (!runnerExited && runnerProcess.exitCode === null && runnerProcess.signalCode === null) {
        return null;
      }
      const code = runnerExitCode ?? runnerProcess.exitCode ?? null;
      const sig = runnerExitSignal ?? runnerProcess.signalCode ?? null;
      const status = sig ? `signal=${sig}` : `code=${code ?? "unknown"}`;
      const tail = getLogTail(DEFAULT_LOG_TAIL_BYTES);
      return tail
        ? `iOS Simulator helper runner exited unexpectedly (${status}). ios-helper.log tail: ${tail}`
        : `iOS Simulator helper runner exited unexpectedly (${status}).`;
    };

    const getHelperFailureDetail = (): string | null => {
      const exitDetail = getRunnerExitDetail();
      if (exitDetail) return exitDetail;
      const tail = getLogTail(DEFAULT_LOG_TAIL_BYTES);
      return tail ? `ios-helper.log tail: ${tail}` : null;
    };

    try {
      const ping = await waitForPing(port, {
        signal: extSignal,
        label: this.platformLabel,
        checkAbortReason: getRunnerExitDetail,
        formatTimeoutDetail: () => getLogTail(DEFAULT_LOG_TAIL_BYTES),
      });

      const connection: IosSimulatorConnection = {
        serial: selected.udid,
        port,
        scale: ping.scale,
        widthPx: ping.widthPx,
        heightPx: ping.heightPx,
        ...(ping.nowEpochMs !== null ? { deviceEpochMs: ping.nowEpochMs } : {}),
        runnerProcess,
        ...(logPath ? { helperLogPath: logPath } : {}),
        runnerExitDetail: getRunnerExitDetail,
        helperFailureDetail: getHelperFailureDetail,
        name: selected.name,
      };
      this.logClosers.set(connection, closeLogFd);
      this.runnerExecutables.set(connection, runnerExecutablePath);
      return { connection, warnings: [] };
    } catch (err) {
      await runWithoutAbortSignal(async () => {
        await terminateRunner(runnerProcess);
        await this.deps
          .execFile("xcrun", ["simctl", "terminate", selected.udid, SIMULATOR_RUNNER_BUNDLE_ID], {
            timeout: 5_000,
          })
          .catch(() => {});
        await this.terminateStaleSpawnedRunners(runnerExecutablePath).catch(() => {});
      });
      closeLogFd();
      throw err;
    }
  }

  async disposeHost(c: IosHostConnection): Promise<void> {
    if (c.runnerProcess) {
      await terminateRunner(c.runnerProcess);
    }
    try {
      await this.deps.execFile(
        "xcrun",
        ["simctl", "terminate", c.serial, SIMULATOR_RUNNER_BUNDLE_ID],
        { timeout: 5_000 },
      );
    } catch {
      // Best-effort cleanup
    }
    const execPath = this.runnerExecutables.get(c);
    if (execPath) {
      this.runnerExecutables.delete(c);
      await this.terminateStaleSpawnedRunners(execPath).catch(() => {});
    }
    const closeLog = this.logClosers.get(c);
    if (closeLog) {
      this.logClosers.delete(c);
      closeLog();
    }
  }

  async listRawApps(c: IosHostConnection, includeSystemApps: boolean): Promise<AppInfo[]> {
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

    // `simctl listapps` emits OpenStep ASCII plist, which requires `plutil -convert json`.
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

  async launchApp(c: IosHostConnection, bundleId: string): Promise<void> {
    const extSignal = currentAbortSignal();
    const out = await this.deps
      .execFile("xcrun", ["simctl", "launch", c.serial, bundleId], {
        timeout: 15_000,
        signal: extSignal,
      })
      .catch((err) => {
        if (err instanceof DeviceError) throw err;
        throw DeviceError.command(err instanceof Error ? err.message : String(err));
      });
    if (!out.success) {
      throw DeviceError.command(
        `cannot open ${bundleId}: ${execFailureDetail(out, "simctl launch failed")}`,
      );
    }
  }

  resolveReportsDir(): string {
    return path.join(this.deps.homeDir?.() ?? os.homedir(), "Library", "Logs", "DiagnosticReports");
  }

  matchesDiagnostic(diag: { simulatorUdid: string | null }, c: IosHostConnection): boolean {
    return diag.simulatorUdid === null || diag.simulatorUdid === c.serial;
  }
}

export class IosSimulatorProvider extends IosProvider<IosSimulatorConnection> {
  override readonly platform = "ios-simulator" as const;

  constructor(deps?: Partial<IosSimDeps>) {
    super(new SimulatorHostAdapter(deps));
  }
}
