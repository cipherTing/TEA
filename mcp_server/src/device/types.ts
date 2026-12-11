import type { Frame } from "../observation.js";
import type { PressKey } from "../params.js";
import type { AppInfo } from "../reply.js";
import { TimelineEvent } from "../timeline.js";

export const TARGET_PLATFORMS = ["android", "ios-simulator", "ios-device"] as const;
export type TargetPlatform = (typeof TARGET_PLATFORMS)[number];
export type OsFamily = "android" | "ios";

export function platformOsFamily(platform: TargetPlatform | OsFamily): OsFamily {
  return platform === "android" ? "android" : "ios";
}

export function isIosPlatform(
  platform: TargetPlatform | OsFamily | null | undefined,
): boolean {
  return platform === "ios" || platform === "ios-simulator" || platform === "ios-device";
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
}

export interface PrepareResult {
  connection: Connection;
  warnings: string[];
}

export type DeviceOp =
  | "find_elements"
  | "click_element"
  | "click_screen"
  | "long_press"
  | "type_text"
  | "swipe"
  | "press_key"
  | "wait_transient"
  | "landing";

export interface TransientWaitResult {
  matched: boolean;
  timedOut: boolean;
  kind?: "toast" | "notification";
  text?: string;
  elapsedMs: number;
}

export type DeviceErrorKind =
  | "command"
  | "unreachable"
  | "authentication"
  | "timeout"
  | "failure";

export class DeviceError extends Error {
  readonly kind: DeviceErrorKind;
  readonly code: string;

  constructor(kind: DeviceErrorKind, code: string, message: string) {
    super(message);
    this.name = "DeviceError";
    this.kind = kind;
    this.code = code;
  }

  static command(message: string): DeviceError {
    return new DeviceError("command", "command_failed", message);
  }

  static unreachable(message: string): DeviceError {
    return new DeviceError("unreachable", "device_unreachable", message);
  }

  static authentication(message: string): DeviceError {
    return new DeviceError("authentication", "authentication_failed", message);
  }

  static timeout(message: string): DeviceError {
    return new DeviceError("timeout", "timeout", message);
  }

  static failure(code: string, message: string): DeviceError {
    return new DeviceError("failure", code, message);
  }
}

export const HELPER_SETUP_SCRIPT_REL_PATH = "<tea_skill_dir>/scripts/setup-helper.mjs";
export const HELPER_SETUP_COMMAND_TEMPLATE =
  `node ${HELPER_SETUP_SCRIPT_REL_PATH} --platform <platform> [--device <id>]`;

export function formatHelperSetupCommand(
  platform: TargetPlatform,
  deviceId?: string | null,
): string {
  const trimmedDevice = deviceId?.trim();
  const deviceArg = trimmedDevice
    ? ` --device ${/\s/.test(trimmedDevice) ? JSON.stringify(trimmedDevice) : trimmedDevice}`
    : "";
  return `node ${HELPER_SETUP_SCRIPT_REL_PATH} --platform ${platform}${deviceArg}`;
}

export function helperSetupRequiredError(
  platform: TargetPlatform,
  reason: string,
  deviceId?: string | null,
): DeviceError {
  const cmd = formatHelperSetupCommand(platform, deviceId);
  return DeviceError.failure(
    "helper_setup_required",
    `${reason} Run \`${cmd}\` in a terminal to prepare/install the helper with live progress, then retry \`preflight\`.`,
  );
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
  token?: string;
}

export interface AccessibilityReadinessResult {
  ready: boolean;
  app: string | null;
  detail?: string;
}

export interface TreeCaptureResult {
  tree: string;
  /** Foreground page/app identifier captured atomically with `tree`, if supplied by the provider. */
  page?: string | null;
}

export type TreeResult = string | TreeCaptureResult;

export function normalizeTreeResult(result: TreeResult): TreeCaptureResult {
  if (typeof result === "string") {
    return { tree: result };
  }
  return result;
}

export interface DeviceProvider {
  readonly platform: TargetPlatform;
  capabilities(): PlatformCapabilities;
  prepare(requested?: string | null): Promise<PrepareResult>;
  dispose?(c: Connection): Promise<void>;
  drainBufferedEvents?(
    c: Connection,
    toDeviceEpochMs: (hostEpochMs: number) => number,
  ): TimelineEvent[];
  deviceEpochMs(c: Connection): Promise<number | null>;
  page(c: Connection): Promise<string | null>;
  isAccessibilityReady?(
    c: Connection,
    targetAppId?: string | null,
  ): Promise<AccessibilityReadinessResult>;
  tree(c: Connection, system?: boolean, targetAppId?: string | null): Promise<TreeResult>;
  shot(c: Connection): Promise<Frame>;
  apps(c: Connection, includeSystemApps: boolean): Promise<AppInfo[]>;
  launch(c: Connection, appId: string, entry?: string): Promise<string>;
  stop(c: Connection, appId: string): Promise<void>;
  openUrl(c: Connection, rawUrl: string): Promise<string>;
  setClipboard(c: Connection, text: string): Promise<string>;
  pressKey(c: Connection, key: PressKey, count?: number): Promise<string>;
  perform(c: Connection, op: DeviceOp, body: Record<string, unknown>): Promise<string>;
  waitTransient(
    c: Connection,
    body: { text: string; match_mode: string; timeout_ms: number },
  ): Promise<TransientWaitResult>;
  uiSignals(c: Connection): Promise<UiSignals>;
  pollCrashes(
    c: Connection,
    sinceEpochMs: number,
  ): Promise<{ reports: CrashReport[]; maxEpochMs: number | null }>;
  pollSystemEvents(
    c: Connection,
    sinceEpochMs: number,
    trackedPackages: ReadonlySet<string>,
    lastKnownPage: string | null,
    envBaseline: EnvBaseline,
  ): Promise<DeviceEventBatch>;
}

export function basePackageName(procOrPkg: string): string {
  return (procOrPkg.split("/")[0] ?? procOrPkg).split(":")[0]!.trim();
}

export function pkgMatchesTracked(
  procOrPkg: string,
  tracked: ReadonlySet<string>,
): boolean {
  if (tracked.size === 0) return true;
  const base = basePackageName(procOrPkg);
  return tracked.has(base);
}
