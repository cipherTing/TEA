import { TeaError } from "../errors.js";
import type { ApkVersionInfo } from "./android-config.js";
import type { AndroidUserInputMonitor } from "./android-input-monitor.js";
import type { Connection, PrepareResult } from "./types.js";

export interface AndroidConnection extends Connection {
  token: string;
  port: number;
  sdkInt?: number | null;
  inputMonitor?: AndroidUserInputMonitor;
  refreshing?: Promise<void> | null;
}

export interface AndroidPrepareResult extends PrepareResult<AndroidConnection> {
  connection: AndroidConnection;
}

export interface ExecResult {
  success: boolean;
  exitCode?: number;
  stdout: string;
  stderr: string;
}

export const DEVICE_HELPER_PORT = 18888;
export const XIAOMI_APP_LIST_OP = "10022";
export const HELPER_SERVICE =
  "dev.tea.androidhelper/dev.tea.androidhelper.helper.HelperAccessibilityService";

/** POSIX single-quote escaping for arguments passed to `adb shell`. */
export function quoteShellArg(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function isValidPort(port: unknown): port is number {
  return typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535;
}

export function parseForwardedPort(stdout: string): number | null {
  const trimmed = stdout.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const port = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

export function parseDumpsysPackageVersion(out: string): ApkVersionInfo | null {
  let versionCode: number | null = null;
  let versionName: string | null = null;
  for (const line of out.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (versionCode === null) {
      const m = /\bversionCode=(\d+)/.exec(trimmed);
      if (m?.[1]) {
        const parsed = Number.parseInt(m[1], 10);
        if (Number.isInteger(parsed) && parsed > 0) versionCode = parsed;
      }
    }
    if (versionName === null) {
      const m = /\bversionName=(\S+)/.exec(trimmed);
      if (m?.[1]) versionName = m[1].trim();
    }
    if (versionCode !== null && versionName !== null) break;
  }
  if (versionCode !== null || versionName !== null) {
    return { versionCode, versionName };
  }
  return null;
}

export function parseAdbDevicesList(stdout: string): string[] {
  const lines = stdout.split(/\r?\n/).slice(1);
  const serials: string[] = [];
  for (const line of lines) {
    const parts = line.trim().split(/\s+/);
    if (parts.length >= 2 && parts[1] === "device" && parts[0]) {
      serials.push(parts[0]);
    }
  }
  return serials;
}

export function selectAndroidDevice(
  devices: readonly string[],
  requested?: string | null,
  flagHint = "Specify `device` (serial)",
): string {
  if (devices.length === 0) {
    throw TeaError.unreachable(
      "No online Android device found via `adb devices`. Connect a device with USB debugging enabled or start an emulator.",
    );
  }
  const trimmedReq = requested?.trim() || null;
  if (trimmedReq) {
    if (!devices.includes(trimmedReq)) {
      throw TeaError.failure(
        "invalid_argument",
        `Requested Android device ${JSON.stringify(trimmedReq)} is not online. Online devices: ${devices.join(", ")}.`,
      );
    }
    return trimmedReq;
  }
  const first = devices[0];
  if (devices.length === 1 && first) {
    return first;
  }
  throw TeaError.failure(
    "invalid_argument",
    `Expected 1 online Android device; found ${devices.length}. ${flagHint}: ${devices.join(", ")}.`,
  );
}

export function isAndroidApkVersionMismatch(
  installedVer: ApkVersionInfo | null,
  localVer: ApkVersionInfo | null,
): boolean {
  if (!installedVer || !localVer) return false;
  const codeMismatch =
    installedVer.versionCode !== null &&
    localVer.versionCode !== null &&
    installedVer.versionCode !== localVer.versionCode;
  const nameMismatch =
    installedVer.versionName !== null &&
    localVer.versionName !== null &&
    installedVer.versionName !== localVer.versionName;
  return codeMismatch || nameMismatch;
}
