import { accessSync, constants, realpathSync, statSync } from "node:fs";
import type { AppInfo } from "../app-info.js";
import { TeaError } from "../errors.js";
import { PACKAGE_INFO } from "../package-info.js";
import {
  EXPOSED_PLATFORMS,
  type ExposedPlatform,
  type OsFamily,
  type PressKey,
  TARGET_PLATFORMS,
  type TargetPlatform,
  isIosPlatform,
} from "../protocol/index.js";
import type { TimelineEvent } from "../timeline.js";

export {
  EXPOSED_PLATFORMS,
  TARGET_PLATFORMS,
  TeaError as DeviceError,
  isIosPlatform,
  type OsFamily,
  type TargetPlatform,
};

interface FrameMeta {
  width: number;
  height: number;
  format: string;
}

export interface Frame {
  bytes: Buffer;
  meta: FrameMeta;
}

export function platformOsFamily(platform: TargetPlatform | OsFamily): OsFamily {
  return platform === "android" ? "android" : "ios";
}

export function foregroundHeader(
  platform: TargetPlatform,
  value: string | null | undefined,
): string {
  const label = isIosPlatform(platform) ? "app" : "page";
  return `${label}: ${value && value.length > 0 ? value : "null"}`;
}

export function foregroundField(
  platform: TargetPlatform,
  value: string | null,
): { app: string | null } | { page: string | null } {
  return isIosPlatform(platform) ? { app: value } : { page: value };
}

export function normalizeOsFamily(raw: string | null | undefined): OsFamily | null {
  const trimmed = raw?.trim().toLowerCase();
  if (!trimmed) return null;
  if (trimmed === "android") return "android";
  if (trimmed === "ios" || trimmed === "ios-simulator" || trimmed === "ios-device") {
    return "ios";
  }
  return null;
}

export interface PlatformCapabilities {
  readonly platform: TargetPlatform;
  readonly supportedKeys: readonly PressKey[];
  readonly supportsAppEntry: boolean;
  readonly supportsInputAppend: boolean;
  readonly supportsElementRef: boolean;
}

export interface PrepareOptions {
  /** Optional run logs directory where the provider can persist helper stdout/stderr logs. */
  logsDir?: string;
}

export interface PrepareResult<TConn extends Connection = Connection> {
  connection: TConn;
  warnings: string[];
}

export type DeviceOp =
  | "resolve_target"
  | "click_element"
  | "click_screen"
  | "type_text"
  | "swipe"
  | "press_key"
  | "wait_transient"
  | "landing";

/**
 * Replaces a leading host `homeDir` prefix with `"~"` so MCP-facing diagnostics
 * and traces never expose the local OS username.
 */
export function redactHomePath(rawPath: string, homeDir: string): string {
  const trimmedHome = homeDir.replace(/\/+$/, "");
  if (!trimmedHome) return rawPath;
  if (rawPath === trimmedHome) return "~";
  if (rawPath.startsWith(`${trimmedHome}/`)) {
    return `~${rawPath.slice(trimmedHome.length)}`;
  }
  return rawPath;
}

export interface TransientWaitResult {
  matched: boolean;
  timedOut: boolean;
  kind?: "toast" | "notification";
  text?: string;
  elapsedMs: number;
}

// Use literal arguments even when paths or device IDs contain shell metacharacters.
function quoteSetupArg(value: string): string {
  if (/^[A-Za-z0-9_./:@+-]+$/.test(value)) return value;
  const escaped =
    process.platform === "win32" ? value.replaceAll("'", "''") : value.replaceAll("'", "'\\''");
  return `'${escaped}'`;
}

function setupLauncher(): string {
  const entry = process.argv[1];
  if (entry) {
    try {
      const file = realpathSync(entry);
      if (statSync(file).isFile()) {
        accessSync(file, constants.R_OK);
        return `node ${quoteSetupArg(file)}`;
      }
    } catch {
      // A removed entry or broken link cannot be used to invoke setup.
    }
  }
  return `npx -y tea-mcp@${PACKAGE_INFO.version}`;
}

function formatHelperSetupCommand(platform: ExposedPlatform, deviceId?: string | null): string {
  const device = deviceId?.trim();
  const deviceArg = device ? ` --device ${quoteSetupArg(device)}` : "";
  return `${setupLauncher()} setup --platform ${platform}${deviceArg}`;
}

export function helperSetupRequiredError(
  platform: TargetPlatform,
  reason: string,
  deviceId?: string | null,
): TeaError {
  if (platform === "ios-device") {
    const trimmedDevice = deviceId?.trim();
    const deviceSuffix = trimmedDevice ? ` for device ${trimmedDevice}` : "";
    return TeaError.failure(
      "helper_setup_required",
      `${reason} Reinstall or resign the physical iOS device helper${deviceSuffix} via the iOS device helper setup workflow and retry.`,
    );
  }
  const cmd = formatHelperSetupCommand(platform, deviceId);
  const shell = process.platform === "win32" ? " (PowerShell)" : "";
  return TeaError.failure("helper_setup_required", `${reason} Setup command${shell}: \`${cmd}\``);
}

export interface EnvBaseline {
  orientation: string | null;
  screenState: string | null;
  networkState: string | null;
}

export function emptyEnvBaseline(): EnvBaseline {
  return {
    orientation: null,
    screenState: null,
    networkState: null,
  };
}

export interface UiSignals {
  nowEpochMs: number | null;
  keyboardVisible: boolean | null;
  activeApp?: string | null;
  events: TimelineEvent[];
}

export function emptyUiSignals(): UiSignals {
  return {
    nowEpochMs: null,
    keyboardVisible: null,
    events: [],
  };
}

export interface CrashReport {
  timestampMs: number;
  app: string;
  pid: number | null;
  summary: string;
  stack: string[];
  preCrashLogs: string[];
}

export function formatCrashLogFile(report: CrashReport): string {
  const lines = [
    `timestamp_ms: ${report.timestampMs}`,
    `app: ${report.app}`,
    `pid: ${report.pid ?? "unknown"}`,
    `summary: ${report.summary}`,
    "",
    "=== stack ===",
    ...report.stack,
  ];
  if (report.preCrashLogs.length > 0) {
    lines.push("", "=== pre_crash_logs ===", ...report.preCrashLogs);
  }
  return `${lines.join("\n")}\n`;
}

export function formatCrashDetail(report: CrashReport, logPath: string): string {
  const pidPart = report.pid !== null ? ` (pid=${report.pid})` : "";
  return `${report.app}${pidPart} log_path: ${logPath}`;
}

export interface AnrReport {
  timestampMs: number;
  app: string;
  pid: number | null;
  reason: string;
  exitInfo: string | null;
  preAnrLogs: string[];
}

export function formatAnrLogFile(report: AnrReport): string {
  const lines = [
    `timestamp_ms: ${report.timestampMs}`,
    `app: ${report.app}`,
    `pid: ${report.pid ?? "unknown"}`,
    `reason: ${report.reason}`,
  ];
  if (report.exitInfo) {
    lines.push("", "=== exit_info ===", report.exitInfo);
  }
  if (report.preAnrLogs.length > 0) {
    lines.push("", "=== pre_anr_logs ===", ...report.preAnrLogs);
  }
  return `${lines.join("\n")}\n`;
}

export function formatAnrDetail(report: AnrReport, logPath: string): string {
  const pidPart = report.pid !== null ? ` (pid=${report.pid})` : "";
  return `${report.app}${pidPart} reason: ${report.reason} log_path: ${logPath}`;
}

export interface WatchdogReport {
  timestampMs: number;
  app: string;
  pid: number | null;
  terminationCode: string;
  reason: string;
  stack: string[];
}

export function formatWatchdogLogFile(report: WatchdogReport): string {
  const lines = [
    `timestamp_ms: ${report.timestampMs}`,
    `app: ${report.app}`,
    `pid: ${report.pid ?? "unknown"}`,
    `termination_code: ${report.terminationCode}`,
    `reason: ${report.reason}`,
  ];
  if (report.stack.length > 0) {
    lines.push("", "=== stack ===", ...report.stack);
  }
  return `${lines.join("\n")}\n`;
}

export function formatWatchdogDetail(report: WatchdogReport, logPath: string): string {
  const pidPart = report.pid !== null ? ` (pid=${report.pid})` : "";
  return `${report.app}${pidPart} code=${report.terminationCode} reason: ${report.reason} log_path: ${logPath}`;
}

export interface DeviceEventBatch {
  events: TimelineEvent[];
  anrs: AnrReport[];
  watchdogs?: WatchdogReport[];
  maxEpochMs: number | null;
  updatedEnv: EnvBaseline;
  discoveredPackages: string[];
}

export interface Connection {
  serial: string;
  supportsClickElementDuration?: boolean;
  supportsTargetedText?: boolean;
  token?: string;
}

export interface ProviderRuntimeInfo {
  hardwareKeyboardConnected?: boolean | null;
}

export interface DisplayMetrics {
  width: number;
  height: number;
}

export interface AccessibilityReadinessResult {
  ready: boolean;
  app: string | null;
  detail?: string;
}

export interface TreeCaptureOptions {
  includeInvisible?: boolean;
  windows?: readonly string[];
}

export interface TreeCaptureResult {
  tree: string;
  /** Foreground page/app identifier captured atomically with `tree`, if supplied by the provider. */
  page?: string | null;
}

export interface DeviceProvider<TConn extends Connection = Connection> {
  readonly platform: TargetPlatform;
  capabilities(): PlatformCapabilities;
  prepare(requested?: string | null, opts?: PrepareOptions): Promise<PrepareResult<TConn>>;
  dispose?(c: TConn): Promise<void>;
  isHelperReachable?(c: TConn, timeoutMs?: number): Promise<boolean>;
  runtimeInfo?(c: TConn): Promise<ProviderRuntimeInfo | null>;
  displayMetrics?(c: TConn): Promise<DisplayMetrics | null>;
  drainBufferedEvents?(c: TConn, toDeviceEpochMs: (hostEpochMs: number) => number): TimelineEvent[];
  deviceEpochMs(c: TConn): Promise<number | null>;
  page(c: TConn): Promise<string | null>;
  isAccessibilityReady?(
    c: TConn,
    targetAppId?: string | null,
  ): Promise<AccessibilityReadinessResult>;
  tree(c: TConn, system?: boolean, opts?: TreeCaptureOptions): Promise<TreeCaptureResult>;
  shot(c: TConn): Promise<Frame>;
  apps(c: TConn, includeSystemApps: boolean): Promise<AppInfo[]>;
  launch(c: TConn, appId: string, entry?: string): Promise<string>;
  stop(c: TConn, appId: string): Promise<void>;
  openUrl(c: TConn, rawUrl: string): Promise<string>;
  setClipboard(c: TConn, text: string): Promise<string>;
  pressKey(c: TConn, key: PressKey, count?: number): Promise<string>;
  perform(c: TConn, op: DeviceOp, body: Record<string, unknown>): Promise<string>;
  waitTransient(
    c: TConn,
    body: { text: string; match_mode: string; timeout_ms: number },
  ): Promise<TransientWaitResult>;
  uiSignals(c: TConn): Promise<UiSignals>;
  pollCrashes(
    c: TConn,
    sinceEpochMs: number,
  ): Promise<{ reports: CrashReport[]; maxEpochMs: number | null }>;
  pollSystemEvents(
    c: TConn,
    sinceEpochMs: number,
    trackedPackages: ReadonlySet<string>,
    lastKnownPage: string | null,
    envBaseline: EnvBaseline,
  ): Promise<DeviceEventBatch>;
}

export function basePackageName(procOrPkg: string): string {
  const pkgPart = procOrPkg.split("/")[0] ?? procOrPkg;
  return (pkgPart.split(":")[0] ?? pkgPart).trim();
}
