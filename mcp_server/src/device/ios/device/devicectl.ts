import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DeviceError } from "../../types.js";
import {
  type ExecFileResult,
  asRecord,
  asTextOutput,
  defaultExecFile,
  nonEmptyString,
} from "../process.js";
import { type DeviceExecFileFn } from "./resigner.js";

export interface PhysicalIosDevice {
  identifier: string;
  udid: string;
  name: string;
  osVersion: string;
  osMajorVersion: number;
  tunnelState: string;
  pairingState: string;
  developerModeStatus: string;
  ddiServicesAvailable: boolean;
  transportType: string;
}

export interface DeviceLockState {
  passcodeRequired: boolean;
  unlockedSinceBoot: boolean;
}

export interface DeviceCrashFile {
  name: string;
  relativePath: string;
  sizeBytes?: number;
  modifiedEpochMs?: number;
}

export interface DevicectlAppEntry {
  bundleIdentifier: string;
  name: string;
  version?: string;
  bundleVersion?: string;
  isRemovable: boolean;
  isHidden: boolean;
  isAppClip: boolean;
  isDeveloper: boolean;
}

export interface DevicectlProcessEntry {
  pid: number;
  executable: string;
  name: string;
}

export interface LaunchProcessOptions {
  env?: Record<string, string>;
  activate?: boolean;
  terminateExisting?: boolean;
  args?: readonly string[];
  timeoutMs?: number;
}

export interface DevicectlDeps {
  execFile: DeviceExecFileFn;
  tempDir: () => string;
  readFile: (filePath: string, encoding: BufferEncoding) => Promise<string>;
  unlink: (filePath: string) => Promise<void>;
}

function extractDevicectlError(
  json: Record<string, unknown> | null,
  res: ExecFileResult,
): string {
  const errObj = asRecord(json?.error);
  const userInfo = asRecord(errObj?.userInfo);
  const userInfoDesc = asRecord(userInfo?.NSLocalizedDescription);
  const fromJson =
    nonEmptyString(errObj?.localizedDescription) ??
    nonEmptyString(userInfo?.NSLocalizedDescription) ??
    nonEmptyString(userInfoDesc?.string) ??
    nonEmptyString(errObj?.message);
  if (fromJson) return fromJson;
  const stderr = res.stderr.trim();
  if (stderr) return stderr;
  const stdout = asTextOutput(res.stdout).trim();
  if (stdout) return stdout;
  return "xcrun devicectl exited with non-zero status";
}

function parseMajorVersion(osVersion: string): number {
  const m = /^(\d+)/.exec(osVersion.trim());
  return m ? Number.parseInt(m[1]!, 10) : 0;
}

function parseTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1e12 ? Math.trunc(raw) : Math.trunc(raw * 1000);
  }
  if (typeof raw === "string" && raw.trim().length > 0) {
    const parsed = Date.parse(raw.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function collectCrashEntries(entries: unknown[], out: DeviceCrashFile[]): void {
  for (const raw of entries) {
    const rec = asRecord(raw);
    if (!rec) continue;
    const resources = asRecord(rec.resources);
    const nestedFiles = Array.isArray(rec.files) ? rec.files : null;
    const isDir = resources?.isDirectory === true || rec.isDirectory === true;

    if (nestedFiles && nestedFiles.length > 0) {
      collectCrashEntries(nestedFiles, out);
    }
    if (isDir) continue;

    const relativePath = nonEmptyString(rec.relativePath) ?? nonEmptyString(rec.path);
    if (!relativePath) continue;
    const name = nonEmptyString(rec.name) ?? path.posix.basename(relativePath);
    const sizeRaw = resources?.fileSize ?? rec.fileSize ?? rec.size;
    const sizeBytes =
      typeof sizeRaw === "number" && Number.isFinite(sizeRaw) ? sizeRaw : undefined;
    const modifiedEpochMs = parseTimestampMs(
      resources?.lastModDate ??
        resources?.modificationDate ??
        rec.lastModDate ??
        rec.modificationDate,
    );

    const file: DeviceCrashFile = { name, relativePath };
    if (sizeBytes !== undefined) file.sizeBytes = sizeBytes;
    if (modifiedEpochMs !== undefined) file.modifiedEpochMs = modifiedEpochMs;
    out.push(file);
  }
}

function extractProcessExecutable(rec: Record<string, unknown>): string | null {
  const direct = nonEmptyString(rec.executable);
  if (direct) return direct;
  const execObj = asRecord(rec.executable);
  if (execObj) {
    return (
      nonEmptyString(execObj.path) ??
      nonEmptyString(execObj.url) ??
      nonEmptyString(execObj.relativePath) ??
      null
    );
  }
  return nonEmptyString(rec.executablePath) ?? nonEmptyString(rec.path) ?? null;
}

function executableBasename(executable: string): string {
  let cleaned = executable.trim();
  if (cleaned.toLowerCase().startsWith("file://")) {
    try {
      cleaned = new URL(cleaned).pathname;
    } catch {
      cleaned = cleaned.slice("file://".length);
    }
  }
  cleaned = cleaned.replace(/\/+$/, "");
  return path.posix.basename(cleaned);
}

export class DevicectlClient {
  private readonly deps: DevicectlDeps;

  constructor(deps?: Partial<DevicectlDeps>) {
    this.deps = {
      execFile: deps?.execFile ?? defaultExecFile,
      tempDir: deps?.tempDir ?? (() => os.tmpdir()),
      readFile: deps?.readFile ?? ((filePath, encoding) => fsp.readFile(filePath, encoding)),
      unlink: deps?.unlink ?? ((filePath) => fsp.unlink(filePath)),
    };
  }

  private async runJsonCommand(
    flagArgs: readonly string[],
    positionalArgs: readonly string[] = [],
    timeoutMs: number = 30_000,
  ): Promise<Record<string, unknown>> {
    const jsonPath = path.join(this.deps.tempDir(), `tea-devicectl-${randomUUID()}.json`);
    const fullArgs = ["devicectl", ...flagArgs, "--json-output", jsonPath, ...positionalArgs];

    try {
      const res = await this.deps.execFile("xcrun", fullArgs, { timeout: timeoutMs });
      let parsed: Record<string, unknown> | null = null;
      try {
        const raw = await this.deps.readFile(jsonPath, "utf8");
        parsed = asRecord(JSON.parse(raw));
      } catch {
        parsed = null;
      }

      const info = asRecord(parsed?.info);
      const outcomeFailed = info?.outcome === "failure" || Boolean(parsed?.error);
      if (!res.success || outcomeFailed) {
        throw DeviceError.command(
          `xcrun ${fullArgs.slice(0, 4).join(" ")} failed: ${extractDevicectlError(parsed, res)}`,
        );
      }
      if (!parsed) {
        throw DeviceError.command(
          `xcrun ${fullArgs.slice(0, 4).join(" ")} did not produce a valid JSON output file.`,
        );
      }
      return parsed;
    } finally {
      await this.deps.unlink(jsonPath).catch(() => {});
    }
  }

  async listDevices(): Promise<PhysicalIosDevice[]> {
    const json = await this.runJsonCommand(["list", "devices"]);
    const result = asRecord(json.result);
    const rawDevices = Array.isArray(result?.devices) ? result.devices : [];
    const devices: PhysicalIosDevice[] = [];

    for (const raw of rawDevices) {
      const entry = asRecord(raw);
      if (!entry) continue;
      const unifiedProps = asRecord(entry.properties);
      const hw = asRecord(entry.hardwareProperties) ?? unifiedProps;
      const dev = asRecord(entry.deviceProperties) ?? unifiedProps;
      const conn = asRecord(entry.connectionProperties) ?? unifiedProps;

      const reality = nonEmptyString(hw?.reality);
      if (reality && reality.toLowerCase() !== "physical") continue;

      const platform = nonEmptyString(hw?.platform);
      if (!platform || platform.toLowerCase() !== "ios") continue;

      const identifier = nonEmptyString(entry.identifier);
      const udid = nonEmptyString(hw?.udid);
      if (!identifier || !udid) continue;

      const osVersion = nonEmptyString(dev?.osVersionNumber) ?? "";
      devices.push({
        identifier,
        udid,
        name: nonEmptyString(dev?.name) ?? udid,
        osVersion,
        osMajorVersion: parseMajorVersion(osVersion),
        tunnelState: nonEmptyString(conn?.tunnelState) ?? "unknown",
        pairingState: nonEmptyString(conn?.pairingState) ?? "unknown",
        developerModeStatus: nonEmptyString(dev?.developerModeStatus) ?? "unknown",
        ddiServicesAvailable: dev?.ddiServicesAvailable === true,
        transportType: nonEmptyString(conn?.transportType) ?? "unknown",
      });
    }

    return devices;
  }

  async getLockState(device: string): Promise<DeviceLockState> {
    const json = await this.runJsonCommand(["device", "info", "lockState", "--device", device]);
    const result = asRecord(json.result);
    const lockObj = asRecord(result?.lockState) ?? result;
    if (!lockObj || typeof lockObj.passcodeRequired !== "boolean") {
      throw DeviceError.command(
        `Unexpected devicectl lockState JSON response for device ${device}.`,
      );
    }
    return {
      passcodeRequired: lockObj.passcodeRequired,
      unlockedSinceBoot:
        typeof lockObj.unlockedSinceBoot === "boolean" ? lockObj.unlockedSinceBoot : true,
    };
  }

  async installApp(device: string, appPath: string): Promise<void> {
    await this.runJsonCommand(
      ["device", "install", "app", "--device", device],
      [appPath],
      120_000,
    );
  }

  async listApps(device: string): Promise<DevicectlAppEntry[]> {
    const json = await this.runJsonCommand([
      "device",
      "info",
      "apps",
      "--device",
      device,
      "--include-all-apps",
    ]);
    return this.parseAppsResponse(json);
  }

  async hasInstalledApp(device: string, bundleId: string): Promise<boolean> {
    const json = await this.runJsonCommand([
      "device",
      "info",
      "apps",
      "--device",
      device,
      "--bundle-id",
      bundleId,
    ]);
    const apps = this.parseAppsResponse(json);
    return apps.some((a) => a.bundleIdentifier === bundleId);
  }

  private parseAppsResponse(json: Record<string, unknown>): DevicectlAppEntry[] {
    const result = asRecord(json.result);
    const rawApps = Array.isArray(result?.apps) ? result.apps : [];
    const apps: DevicectlAppEntry[] = [];
    for (const raw of rawApps) {
      const rec = asRecord(raw);
      if (!rec) continue;
      const bundleIdentifier = nonEmptyString(rec.bundleIdentifier);
      if (!bundleIdentifier) continue;
      const entry: DevicectlAppEntry = {
        bundleIdentifier,
        name: nonEmptyString(rec.name) ?? bundleIdentifier,
        isRemovable:
          typeof rec.isRemovable === "boolean"
            ? rec.isRemovable
            : rec.removable === true,
        isHidden:
          typeof rec.isHidden === "boolean" ? rec.isHidden : rec.hidden === true,
        isAppClip:
          typeof rec.isAppClip === "boolean" ? rec.isAppClip : rec.appClip === true,
        isDeveloper:
          typeof rec.isDeveloper === "boolean" ? rec.isDeveloper : rec.developer === true,
      };
      const version = nonEmptyString(rec.version);
      if (version) entry.version = version;
      const bundleVersion = nonEmptyString(rec.bundleVersion);
      if (bundleVersion) entry.bundleVersion = bundleVersion;
      apps.push(entry);
    }
    return apps;
  }

  async launchProcess(
    device: string,
    bundleId: string,
    opts: LaunchProcessOptions = {},
  ): Promise<{ pid: number }> {
    const flags: string[] = ["device", "process", "launch", "--device", device];
    if (opts.terminateExisting) {
      flags.push("--terminate-existing");
    }
    if (opts.activate === false) {
      flags.push("--no-activate");
    } else if (opts.activate === true) {
      flags.push("--activate");
    }
    if (opts.env && Object.keys(opts.env).length > 0) {
      flags.push("--environment-variables", JSON.stringify(opts.env));
    }

    const positional = [bundleId, ...(opts.args ?? [])];
    const json = await this.runJsonCommand(flags, positional, opts.timeoutMs ?? 30_000);
    const result = asRecord(json.result);
    const proc = asRecord(result?.process);
    const pid = proc?.processIdentifier;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
      throw DeviceError.command(
        `devicectl launch succeeded for ${bundleId} but did not return a valid processIdentifier.`,
      );
    }
    return { pid };
  }

  async terminateProcess(device: string, pid: number, timeoutMs: number = 5_000): Promise<void> {
    try {
      await this.runJsonCommand(
        [
          "device",
          "process",
          "terminate",
          "--device",
          device,
          "--pid",
          String(pid),
          "--kill",
        ],
        [],
        timeoutMs,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/unknown subcommand|unexpected argument/i.test(msg)) {
        await this.runJsonCommand(
          [
            "device",
            "process",
            "signal",
            "--device",
            device,
            "--pid",
            String(pid),
            "--signal",
            "SIGKILL",
          ],
          [],
          timeoutMs,
        );
        return;
      }
      throw err;
    }
  }

  async listProcesses(
    device: string,
    timeoutMs: number = 10_000,
  ): Promise<DevicectlProcessEntry[]> {
    const json = await this.runJsonCommand(
      ["device", "info", "processes", "--device", device],
      [],
      timeoutMs,
    );
    const result = asRecord(json.result);
    const rawProcs = Array.isArray(result?.runningProcesses)
      ? result.runningProcesses
      : Array.isArray(result?.processes)
        ? result.processes
        : [];
    const processes: DevicectlProcessEntry[] = [];
    for (const raw of rawProcs) {
      const rec = asRecord(raw);
      if (!rec) continue;
      const pidRaw = rec.processIdentifier ?? rec.pid;
      const pid =
        typeof pidRaw === "number" && Number.isInteger(pidRaw) && pidRaw > 0
          ? pidRaw
          : typeof pidRaw === "string" && /^\d+$/.test(pidRaw.trim())
            ? Number.parseInt(pidRaw.trim(), 10)
            : 0;
      if (pid <= 0) continue;
      const executable = extractProcessExecutable(rec) ?? "";
      const name = nonEmptyString(rec.name) ?? (executable ? executableBasename(executable) : "");
      if (!name && !executable) continue;
      processes.push({ pid, executable, name });
    }
    return processes;
  }

  async terminateProcessesByName(
    device: string,
    executableName: string,
    timeoutMs: number = 5_000,
  ): Promise<number> {
    const target = executableName.trim();
    if (!target) return 0;
    let processes: DevicectlProcessEntry[];
    try {
      processes = await this.listProcesses(device, timeoutMs);
    } catch {
      return 0;
    }
    const matchingPids = Array.from(
      new Set(
        processes
          .filter(
            (p) =>
              p.name === target ||
              (p.executable.length > 0 && executableBasename(p.executable) === target),
          )
          .map((p) => p.pid),
      ),
    );
    let terminated = 0;
    for (const pid of matchingPids) {
      try {
        await this.terminateProcess(device, pid, timeoutMs);
        terminated += 1;
      } catch {
        // Best-effort stale runner termination
      }
    }
    return terminated;
  }

  async listCrashFiles(device: string): Promise<DeviceCrashFile[]> {
    const json = await this.runJsonCommand([
      "device",
      "info",
      "files",
      "--device",
      device,
      "--domain-type",
      "systemCrashLogs",
    ]);
    const result = asRecord(json.result);
    const rawFiles = Array.isArray(result?.files)
      ? result.files
      : Array.isArray(result?.resources)
        ? result.resources
        : [];
    const files: DeviceCrashFile[] = [];
    collectCrashEntries(rawFiles, files);
    return files;
  }

  async copyCrashFile(
    device: string,
    relativePath: string,
    destPath: string,
  ): Promise<void> {
    await this.runJsonCommand(
      [
        "device",
        "copy",
        "from",
        "--device",
        device,
        "--domain-type",
        "systemCrashLogs",
        "--source",
        relativePath,
        "--destination",
        destPath,
      ],
      [],
      30_000,
    );
  }
}
