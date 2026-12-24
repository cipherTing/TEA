import { type WriteStream, createWriteStream } from "node:fs";
import fsp, {
  readFile as nodeReadFile,
  readdir as nodeReadDir,
  stat as nodeStat,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { currentAbortSignal, runWithoutAbortSignal } from "../../abort.js";
import type { AppInfo } from "../../app-info.js";
import { TeaError, isTimeoutOrCancelled } from "../../errors.js";
import { abortableDeviceSleep } from "../helper-http.js";
import {
  type ExecFileFn,
  type ExecFileResult,
  type FsOps,
  type SpawnFn,
  type SpawnedProcess,
  asRecord,
  asTextOutput,
  defaultAllocatePort,
  defaultExecFile,
  defaultSpawn,
  execFailureDetail,
  nonEmptyString,
  parseJsonObject,
  terminatePid,
  terminateRunner,
} from "../process.js";
import {
  type Connection,
  DeviceError,
  type PrepareOptions,
  type PrepareResult,
  type ProviderRuntimeInfo,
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

const DEFAULT_SIMULATOR_RUNNER_EXECUTABLE = "TeaHelperUITests-Runner";

const DEFAULT_LOG_TAIL_BYTES = 1024;
const MAX_IN_MEMORY_LOG_BYTES = 8192;

export type { BootedSimulator };
export type IosSimulatorConnection = IosHostConnection;

interface IosPrepareResult extends PrepareResult {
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
  isPidAlive?: (pid: number) => boolean;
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

function buildSimulatorDyldEnv(devDir: string): {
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
    sleep: (ms, signal) => abortableDeviceSleep(ms, signal),
    nowMs: () => Date.now(),
    homeDir: () => os.homedir(),
    arch: () => process.arch,
    env: () => process.env,
    expectedVersion: getTeaPackageVersion,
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
export function parseSimctlAppsPlistJson(rawJson: string, includeSystemApps: boolean): AppInfo[] {
  const parsed = parseJsonObject(rawJson);
  if (!parsed) {
    throw DeviceError.command("xcrun simctl listapps returned invalid application inventory JSON.");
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
    let entry = Object.hasOwn(devicePrefs, trimmedUdid) ? asRecord(devicePrefs[trimmedUdid]) : null;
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

class SimulatorHostAdapter implements IosHostAdapter {
  readonly platform = "ios-simulator" as const;
  readonly platformLabel = "iOS Simulator";
  readonly ipsPlatformCode = 7 as const;
  readonly fetchImpl: typeof globalThis.fetch;
  readonly sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly fsOps: FsOps;
  readonly nowMs?: () => number;
  private readonly deps: IosSimDeps;
  private readonly logClosers = new WeakMap<Connection, () => Promise<void>>();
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
    if (extSignal?.aborted) throw TeaError.cancelled("Device command cancelled.");
    try {
      const exportOut = await this.deps.execFile(
        "defaults",
        ["export", "com.apple.iphonesimulator", "-"],
        { encoding: "buffer", timeout: 3_000, signal: extSignal },
      );
      if (extSignal?.aborted) throw TeaError.cancelled("Device command cancelled.");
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
        throw err instanceof TeaError
          ? err
          : TeaError.cancelled("Device command cancelled.", { cause: err });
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
        throw err instanceof TeaError
          ? err
          : TeaError.cancelled("iOS Simulator preparation cancelled.", { cause: err });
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
          throw err instanceof TeaError
            ? err
            : TeaError.cancelled("iOS Simulator preparation cancelled.", { cause: err });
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
        throw err instanceof TeaError
          ? err
          : TeaError.cancelled("iOS Simulator preparation cancelled.", { cause: err });
      }
      return 0;
    }
    if (!psOut.success) return 0;
    const pids = parseMatchingRunnerPids(asTextOutput(psOut.stdout), runnerExecutablePath);
    let killed = 0;
    for (const pid of pids) {
      const ok = await terminatePid(pid, {
        ...(this.deps.killPid ? { killPid: this.deps.killPid } : {}),
        ...(this.deps.isPidAlive ? { isAlive: this.deps.isPidAlive } : {}),
      });
      if (ok) killed += 1;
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
      listOut = await this.deps.execFile(
        "xcrun",
        ["simctl", "list", "devices", "booted", "--json"],
        {
          timeout: 20_000,
          signal: extSignal,
        },
      );
    } catch (err) {
      if (isTimeoutOrCancelled(err)) throw err;
      throw DeviceError.unreachable(err instanceof Error ? err.message : String(err));
    }
    if (!listOut.success) {
      throw DeviceError.unreachable(
        `xcrun simctl list failed: ${execFailureDetail(listOut, "command failed")}`,
      );
    }

    const selected = selectBootedSimulator(
      parseBootedSimulators(asTextOutput(listOut.stdout)),
      requested,
    );

    let containerOut: ExecFileResult;
    try {
      containerOut = await this.deps.execFile(
        "xcrun",
        ["simctl", "get_app_container", selected.udid, SIMULATOR_RUNNER_BUNDLE_ID, "app"],
        { timeout: 20_000, signal: extSignal },
      );
    } catch (err) {
      if (isTimeoutOrCancelled(err)) throw err;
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
      if (isTimeoutOrCancelled(err)) throw err;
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
        throw err instanceof TeaError
          ? err
          : TeaError.cancelled("iOS Simulator preparation cancelled.", { cause: err });
      }
    }
    const killedStale = await this.terminateStaleSpawnedRunners(runnerExecutablePath, extSignal);
    if (killedStale > 0) {
      await this.deps.sleep?.(150, extSignal);
    }

    const port = await this.deps.allocatePort();
    let logPath: string | undefined;
    let logStream: WriteStream | null = null;
    if (opts?.logsDir) {
      logPath = path.join(opts.logsDir, "ios-helper.log");
      try {
        await fsp.mkdir(opts.logsDir, { recursive: true });
        logStream = createWriteStream(logPath, { flags: "w" });
        logStream.on("error", () => {
          // Best-effort log persistence; stop writing to failed stream
          logStream = null;
        });
      } catch {
        logStream = null;
      }
    }

    let logClosePromise: Promise<void> | null = null;
    const closeLogStream = (): Promise<void> => {
      if (logClosePromise !== null) return logClosePromise;
      const stream = logStream;
      logStream = null;
      if (!stream || stream.destroyed) {
        logClosePromise = Promise.resolve();
        return logClosePromise;
      }
      logClosePromise = new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          stream.removeListener("finish", finish);
          stream.removeListener("close", finish);
          stream.removeListener("error", finish);
          resolve();
        };
        stream.once("finish", finish);
        stream.once("close", finish);
        stream.once("error", finish);
        stream.end();
      });
      return logClosePromise;
    };

    let logRing = "";
    const appendLogChunk = (chunk: unknown) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      if (buf.length === 0) return;
      if (logStream && !logStream.destroyed && !logStream.writableEnded) {
        logStream.write(buf);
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
      if (this.deps.readLogTail) {
        return this.deps.readLogTail(logPath ?? "", maxBytes).trim();
      }
      return "";
    };

    // Launch the installed runner binary directly via `simctl spawn` so it starts in the background
    // instead of activating foreground UI (which triggers XCTest's Home-button backgrounding and
    // deadlocks with Code=10300 whenever a SpringBoard modal alert is on screen).
    let runnerProcess: SpawnedProcess;
    try {
      runnerProcess = this.deps.spawn(
        "xcrun",
        ["simctl", "spawn", selected.udid, runnerExecutablePath],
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
      await closeLogStream();
      if (isTimeoutOrCancelled(err)) throw err;
      throw DeviceError.unreachable(
        `Failed to launch iOS Simulator helper: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    let runnerExited = false;
    let runnerExitCode: number | null = null;
    let runnerExitSignal: string | null = null;
    let runnerSpawnError: string | null = null;

    const onStdoutData = (chunk: unknown) => {
      appendLogChunk(chunk);
    };
    const onStderrData = (chunk: unknown) => {
      appendLogChunk(chunk);
    };
    const onRunnerError = (err: unknown) => {
      runnerSpawnError = err instanceof Error ? err.message : String(err);
      runnerExited = true;
    };
    const onRunnerExit = (code: unknown, signal: unknown) => {
      runnerExited = true;
      runnerExitCode = typeof code === "number" ? code : null;
      runnerExitSignal = typeof signal === "string" ? signal : null;
    };
    const ignoreLateError = (err: unknown) => {
      void err;
    };

    runnerProcess.stdout?.on("data", onStdoutData);
    runnerProcess.stderr?.on("data", onStderrData);
    runnerProcess.on?.("error", onRunnerError);
    runnerProcess.on?.("exit", onRunnerExit);

    const stopRunnerMonitor = () => {
      runnerProcess.on?.("error", ignoreLateError);
      runnerProcess.removeListener?.("error", onRunnerError);
      runnerProcess.removeListener?.("exit", onRunnerExit);
      runnerProcess.stdout?.removeListener?.("data", onStdoutData);
      runnerProcess.stderr?.removeListener?.("data", onStderrData);
      runnerProcess.stdout?.resume?.();
      runnerProcess.stderr?.resume?.();
    };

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
        supportsClickElementDuration: ping.supportsClickElementDuration === true,
        scale: ping.scale,
        widthPx: ping.widthPx,
        heightPx: ping.heightPx,
        ...(ping.nowEpochMs !== null ? { deviceEpochMs: ping.nowEpochMs } : {}),
        runnerProcess,
        ...(logPath ? { helperLogPath: logPath } : {}),
        runnerExitDetail: getRunnerExitDetail,
        helperFailureDetail: getHelperFailureDetail,
        stopRunnerMonitor,
        name: selected.name,
      };
      this.logClosers.set(connection, closeLogStream);
      this.runnerExecutables.set(connection, runnerExecutablePath);
      return { connection, warnings: [] };
    } catch (err) {
      await runWithoutAbortSignal(async () => {
        try {
          await terminateRunner(runnerProcess);
          await this.deps
            .execFile("xcrun", ["simctl", "terminate", selected.udid, SIMULATOR_RUNNER_BUNDLE_ID], {
              timeout: 5_000,
            })
            .catch((e: unknown) => {
              void e;
            });
          await this.terminateStaleSpawnedRunners(runnerExecutablePath).catch((e: unknown) => {
            void e;
          });
        } finally {
          stopRunnerMonitor();
          await closeLogStream();
        }
      });
      throw err;
    }
  }

  async disposeHost(c: IosHostConnection): Promise<void> {
    const closeLog = this.logClosers.get(c);
    this.logClosers.delete(c);
    try {
      if (c.runnerProcess) {
        await terminateRunner(c.runnerProcess);
      }
      try {
        await this.deps.execFile(
          "xcrun",
          ["simctl", "terminate", c.serial, SIMULATOR_RUNNER_BUNDLE_ID],
          { timeout: 5_000 },
        );
      } catch (err) {
        // Best-effort cleanup
        void err;
      }
      const execPath = this.runnerExecutables.get(c);
      if (execPath) {
        this.runnerExecutables.delete(c);
        await this.terminateStaleSpawnedRunners(execPath).catch((err: unknown) => {
          void err;
        });
      }
    } finally {
      c.stopRunnerMonitor?.();
      if (closeLog) {
        await closeLog();
      }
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
