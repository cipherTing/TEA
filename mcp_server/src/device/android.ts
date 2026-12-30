import { randomUUID } from "node:crypto";
import {
  currentAbortSignal,
  isPlainObject,
  raceWithAbort,
  runWithoutAbortSignal,
} from "../abort.js";
import type { AppInfo } from "../app-info.js";
import { TeaError, isTimeoutOrCancelled } from "../errors.js";
import { validateOpenUrl } from "../params.js";
import type { PressKey } from "../protocol/index.js";
import { type TimelineEvent, simpleTimelineEvent } from "../timeline.js";
import { type ApkVersionInfo, apkVersionInfo, resolveAdb, resolveApk } from "./android-config.js";
import {
  pollAndroidCrashes,
  pollAndroidSystemEvents,
  readCrashLogcat as readCrashLogcatImpl,
  readEventLogcat as readEventLogcatImpl,
  readExitInfo as readExitInfoImpl,
  readPidPreCrashLogs as readPidPreCrashLogsImpl,
} from "./android-crashes.js";
import { AndroidUserInputMonitor, type InputProcessSpawner } from "./android-input-monitor.js";
import { HELPER_PKG, parseEpochMs } from "./android-logcat.js";
import {
  androidActionError,
  hasAppListPermission,
  hasXiaomiAppListPermission,
  installedApps,
  parseAndroidPingMetrics,
  parseFocusedActivity,
  parsePngDimensions,
  parseQueriedLaunchers,
  parseUiSignals,
  resolveExplicitEntryComponent,
  validAppId,
  xiaomiAppListAllowed,
} from "./android-signals.js";
import {
  type AndroidConnection,
  type AndroidPrepareResult,
  DEVICE_HELPER_PORT,
  type ExecResult,
  HELPER_SERVICE,
  XIAOMI_APP_LIST_OP,
  isAndroidApkVersionMismatch,
  isValidPort,
  parseAdbDevicesList,
  parseDumpsysPackageVersion,
  parseForwardedPort,
  quoteShellArg,
  selectAndroidDevice,
} from "./android-transport.js";
import {
  type HelperHttpRequestOptions,
  abortableDeviceSleep,
  buildTreeEndpoint,
  checkElementDuration,
  checkTargetedText,
  computePerformBudgetMs,
  opPath,
  parseScreenshotResponse,
  parseTransientWaitResult,
  requestHelperBinary,
  requestHelperTextWithResponse,
  sendBestEffortLanding,
} from "./helper-http.js";
import { defaultExecFile, parseJsonObject } from "./process.js";
import {
  type Connection,
  type CrashReport,
  type DeviceEventBatch,
  type DeviceOp,
  type DeviceProvider,
  type DisplayMetrics,
  type EnvBaseline,
  type Frame,
  type PlatformCapabilities,
  type TransientWaitResult,
  type TreeCaptureOptions,
  type TreeCaptureResult,
  type UiSignals,
  emptyUiSignals,
  helperSetupRequiredError,
} from "./types.js";

export { parseTransientWaitResult, responseError } from "./helper-http.js";
export {
  HELPER_PKG,
  collectPreCrashLogLines,
  parseCrashLogcat,
  parseEpochMs,
  parseEventLogcat,
  parseExitInfo,
} from "./android-logcat.js";
export {
  AndroidUserInputMonitor,
  parseGeteventLine,
  type InputProcessSpawner,
  type SpawnedInputProcess,
} from "./android-input-monitor.js";
export {
  DEVICE_HELPER_PORT,
  isAndroidApkVersionMismatch,
  parseAdbDevicesList,
  parseDumpsysPackageVersion,
  parseForwardedPort,
  selectAndroidDevice,
  type AndroidConnection,
  type AndroidPrepareResult,
} from "./android-transport.js";
export {
  hasAppListPermission,
  hasXiaomiAppListPermission,
  installedApps,
  parseAndroidPingMetrics,
  parseFocusedActivity,
  parsePngDimensions,
  parseQueriedLaunchers,
  parseUiSignals,
  resolveExplicitEntryComponent,
  validAppId,
  xiaomiAppListAllowed,
} from "./android-signals.js";

export interface AndroidProviderOptions {
  spawnInputProcess?: InputProcessSpawner;
}

export class AndroidProvider implements DeviceProvider<AndroidConnection> {
  readonly platform = "android" as const;
  readonly adb: string;
  private readonly spawnInputProcess?: InputProcessSpawner;
  private readonly disposedConnections = new WeakSet<Connection>();
  private readonly landedConnections = new WeakSet<Connection>();

  constructor(adb?: string, opts?: AndroidProviderOptions) {
    this.adb = adb ?? resolveAdb();
    this.spawnInputProcess = opts?.spawnInputProcess;
  }

  private requireConnection(c: Connection): AndroidConnection {
    const conn = c as Partial<AndroidConnection>;
    if (typeof conn.token !== "string" || conn.token.length === 0) {
      throw TeaError.authentication("Android helper connection is missing a session token.");
    }
    if (!isValidPort(conn.port)) {
      throw TeaError.unreachable("Android helper connection is missing a valid forwarded port.");
    }
    return conn as AndroidConnection;
  }

  private startUserInputMonitor(serial: string): AndroidUserInputMonitor {
    return new AndroidUserInputMonitor({
      adb: this.adb,
      serial,
      ...(this.spawnInputProcess ? { spawn: this.spawnInputProcess } : {}),
    });
  }

  async dispose(c: AndroidConnection): Promise<void> {
    if (!c || typeof c !== "object") return;
    if (this.disposedConnections.has(c)) return;
    this.disposedConnections.add(c);
    if (c.inputMonitor) {
      c.inputMonitor.stop();
      c.inputMonitor = undefined;
    }
    await runWithoutAbortSignal(async () => {
      if (!this.landedConnections.has(c)) {
        this.landedConnections.add(c);
        if (isValidPort(c.port) && typeof c.token === "string" && c.token.length > 0) {
          await sendBestEffortLanding({
            baseUrl: `http://127.0.0.1:${c.port}`,
            headers: { "X-Tea-Token": c.token },
          });
        }
      }
      if (typeof c.serial === "string" && c.serial.trim().length > 0 && isValidPort(c.port)) {
        try {
          await this.adbCmdWithTimeout(["-s", c.serial, "forward", "--remove", `tcp:${c.port}`], 5);
        } catch (err) {
          // Best-effort port forward cleanup
          void err;
        }
      }
    });
  }

  drainBufferedEvents(
    c: AndroidConnection,
    toDeviceEpochMs: (hostEpochMs: number) => number,
  ): TimelineEvent[] {
    if (!c || typeof c !== "object" || !c.inputMonitor) return [];
    return c.inputMonitor
      .drain()
      .map((ev) =>
        simpleTimelineEvent(toDeviceEpochMs(ev.hostEpochMs), "user_interaction", ev.detail),
      );
  }

  capabilities(): PlatformCapabilities {
    return {
      platform: "android",
      supportedKeys: ["home", "enter", "backspace", "paste", "back", "recents", "notifications"],
      supportsAppEntry: true,
      supportsInputAppend: true,
      supportsElementRef: true,
    };
  }

  private helperRequestOptions(
    c: AndroidConnection,
    endpointPath: string,
    body: unknown | null,
    budgetMs: number,
  ): HelperHttpRequestOptions {
    const observedToken = c.token;
    return {
      baseUrl: `http://127.0.0.1:${c.port}`,
      endpointPath,
      body,
      budgetMs,
      getHeaders: () => ({ "X-Tea-Token": c.token }),
      onUnauthorizedRetry: async () => {
        const extSignal = currentAbortSignal();
        if (!c.refreshing) {
          // Detach shared token refresh from the initiating caller's AbortSignal
          c.refreshing = runWithoutAbortSignal(async () => {
            if (c.token === observedToken) {
              const fresh = randomUUID().replace(/-/g, "");
              try {
                await this.setToken(c.serial, fresh);
                c.token = fresh;
              } catch (err) {
                if (isTimeoutOrCancelled(err)) throw err;
                throw TeaError.unreachable(err instanceof Error ? err.message : String(err), {
                  cause: err,
                });
              }
            }
          }).finally(() => {
            c.refreshing = null;
          });
        }
        await raceWithAbort(c.refreshing, extSignal, () =>
          TeaError.cancelled(`Request ${endpointPath} cancelled; the device session is retained.`),
        );
        return true;
      },
    };
  }

  async getText(c: AndroidConnection, endpointPath: string): Promise<string> {
    return this.requestText(c, endpointPath, null, 6000);
  }

  private async requestTextWithResponse(
    c: AndroidConnection,
    endpointPath: string,
    body: unknown | null,
    budgetMs: number,
  ): Promise<{ text: string; response: Response }> {
    return requestHelperTextWithResponse(
      this.helperRequestOptions(this.requireConnection(c), endpointPath, body, budgetMs),
    );
  }

  private async requestText(
    c: AndroidConnection,
    endpointPath: string,
    body: unknown | null,
    budgetMs: number,
  ): Promise<string> {
    const { text } = await this.requestTextWithResponse(c, endpointPath, body, budgetMs);
    return text;
  }

  async displayMetrics(c: AndroidConnection): Promise<DisplayMetrics | null> {
    const raw = await this.requestText(c, "/ping", null, 2000);
    return parseAndroidPingMetrics(raw);
  }

  async isHelperReachable(c: AndroidConnection, timeoutMs = 1500): Promise<boolean> {
    try {
      const raw = await this.requestText(c, "/ping", null, timeoutMs);
      const parsed = parseJsonObject(raw);
      return parsed?.ok === true;
    } catch {
      return false;
    }
  }

  async markActionBoundary(c: AndroidConnection): Promise<void> {
    const extSignal = currentAbortSignal();
    if (extSignal?.aborted) {
      throw TeaError.cancelled(
        "Request /action_boundary cancelled; the device session is retained.",
      );
    }
    try {
      await this.requestText(c, "/action_boundary", {}, 1500);
    } catch (err) {
      if (extSignal?.aborted || (err instanceof TeaError && err.kind === "cancelled")) {
        throw err instanceof TeaError
          ? err
          : TeaError.cancelled(
              "Request /action_boundary cancelled; the device session is retained.",
              { cause: err },
            );
      }
      // Best-effort: never block host-dispatched adb actions if helper lacks route or blips
    }
  }

  async tree(
    c: AndroidConnection,
    system = false,
    opts?: TreeCaptureOptions,
  ): Promise<TreeCaptureResult> {
    const endpoint = buildTreeEndpoint(system, opts);
    const budgetMs = opts?.includeInvisible ? 10_000 : 6000;
    return { tree: await this.requestText(c, endpoint, null, budgetMs) };
  }

  async shot(c: AndroidConnection): Promise<Frame> {
    const sdkInt = c.sdkInt;
    if (typeof sdkInt === "number" && sdkInt > 0 && sdkInt < 30) {
      return this.adbScreencap(c.serial);
    }
    return this.helperShot(c);
  }

  private async helperShot(c: AndroidConnection): Promise<Frame> {
    const { bytes, response } = await requestHelperBinary(
      this.helperRequestOptions(this.requireConnection(c), "/screenshot?quality=80", null, 6000),
      () => TeaError.failure("screenshot_failed", "Screenshot failed."),
    );
    return parseScreenshotResponse(response, bytes);
  }

  async adbScreencap(serial: string): Promise<Frame> {
    const extSignal = currentAbortSignal();
    if (extSignal?.aborted) {
      throw TeaError.cancelled("Screenshot cancelled.");
    }
    let result: { success: boolean; stdout: string | Buffer; stderr: string };
    try {
      result = await defaultExecFile(this.adb, ["-s", serial, "exec-out", "screencap", "-p"], {
        encoding: "buffer",
        timeout: 10_000,
        signal: extSignal,
      });
    } catch (err) {
      if (isTimeoutOrCancelled(err)) {
        throw extSignal?.aborted || (err instanceof TeaError && err.kind === "cancelled")
          ? TeaError.cancelled("Screenshot cancelled.", { cause: err })
          : TeaError.timeout("ADB screencap timed out after 10 seconds.", { cause: err });
      }
      throw TeaError.failure(
        "screenshot_failed",
        `ADB screencap failed: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
    if (!result.success) {
      throw TeaError.failure(
        "screenshot_failed",
        `ADB screencap failed: ${result.stderr.trim() || "non-zero exit"}`,
      );
    }
    if (!Buffer.isBuffer(result.stdout)) {
      throw TeaError.failure("screenshot_failed", "ADB screencap did not return binary output.");
    }
    const bytes = result.stdout;
    const dims = parsePngDimensions(bytes);
    if (!dims) {
      throw TeaError.failure(
        "screenshot_failed",
        "ADB screencap did not return a valid PNG image.",
      );
    }
    return {
      bytes,
      meta: { width: dims.width, height: dims.height, format: "png" },
    };
  }

  async perform(
    c: AndroidConnection,
    op: DeviceOp,
    body: Record<string, unknown>,
  ): Promise<string> {
    checkElementDuration(this.platform, c, op, body);
    checkTargetedText(this.platform, c, op, body);
    const budgetMs = computePerformBudgetMs(body);
    const raw = await this.requestText(c, opPath(op), body, budgetMs);
    if (op === "landing") {
      this.landedConnections.add(c);
    }
    return raw;
  }

  async waitTransient(
    c: AndroidConnection,
    body: { text: string; match_mode: string; timeout_ms: number },
  ): Promise<TransientWaitResult> {
    const raw = await this.perform(c, "wait_transient", body);
    return parseTransientWaitResult(raw);
  }

  async uiSignals(c: AndroidConnection): Promise<UiSignals> {
    const extSignal = currentAbortSignal();
    if (extSignal?.aborted) {
      throw TeaError.cancelled("Request /state cancelled; the device session is retained.");
    }
    try {
      const raw = await this.requestText(c, "/state", null, 1500);
      return parseUiSignals(raw);
    } catch (err) {
      if (extSignal?.aborted || (err instanceof TeaError && err.kind === "cancelled")) {
        throw err instanceof TeaError
          ? err
          : TeaError.cancelled("Request /state cancelled; the device session is retained.", {
              cause: err,
            });
      }
      return emptyUiSignals();
    }
  }

  async deviceEpochMs(c: AndroidConnection): Promise<number | null> {
    if (isValidPort(c.port) && typeof c.token === "string" && c.token.length > 0) {
      try {
        const raw = await this.getText(c, "/ping");
        const parsed = parseJsonObject(raw);
        if (
          typeof parsed?.now_epoch_ms === "number" &&
          Number.isFinite(parsed.now_epoch_ms) &&
          parsed.now_epoch_ms > 0
        ) {
          return Math.trunc(parsed.now_epoch_ms);
        }
      } catch (err) {
        if (
          currentAbortSignal()?.aborted ||
          (err instanceof TeaError && err.kind === "cancelled")
        ) {
          throw err;
        }
        // Fall through to adb date
      }
    }
    try {
      const raw = await this.adbShellWithTimeout(c.serial, "date +%s.%3N", 3);
      const ms = parseEpochMs(raw);
      if (ms !== null) return ms;
    } catch (err) {
      if (currentAbortSignal()?.aborted || (err instanceof TeaError && err.kind === "cancelled")) {
        throw err;
      }
      // Fallback below
    }
    try {
      const raw = await this.adbShellWithTimeout(c.serial, "date +%s", 3);
      return parseEpochMs(raw);
    } catch (err) {
      if (currentAbortSignal()?.aborted || (err instanceof TeaError && err.kind === "cancelled")) {
        throw err;
      }
      return null;
    }
  }

  private crashPollHooks() {
    return {
      readCrashLogcat: (serial: string, sinceEpochMs: number) =>
        this.readCrashLogcat(serial, sinceEpochMs),
      readEventLogcat: (serial: string, sinceEpochMs: number) =>
        this.readEventLogcat(serial, sinceEpochMs),
      readExitInfo: (serial: string, pkg: string) => this.readExitInfo(serial, pkg),
      readPidPreCrashLogs: (serial: string, pid: number) => this.readPidPreCrashLogs(serial, pid),
    };
  }

  async pollCrashes(
    c: AndroidConnection,
    sinceEpochMs: number,
  ): Promise<{ reports: CrashReport[]; maxEpochMs: number | null }> {
    return pollAndroidCrashes(this.crashPollHooks(), c.serial, sinceEpochMs);
  }

  async pollSystemEvents(
    c: AndroidConnection,
    sinceEpochMs: number,
    trackedPackages: ReadonlySet<string>,
    prevPage: string | null,
    envBaseline: EnvBaseline,
  ): Promise<DeviceEventBatch> {
    return pollAndroidSystemEvents(
      this.crashPollHooks(),
      c.serial,
      sinceEpochMs,
      trackedPackages,
      prevPage,
      envBaseline,
    );
  }

  private readEventLogcat(serial: string, sinceEpochMs: number): Promise<string | null> {
    return readEventLogcatImpl(this, serial, sinceEpochMs);
  }

  private readExitInfo(serial: string, pkg: string): Promise<string | null> {
    return readExitInfoImpl(this, serial, pkg);
  }

  private readCrashLogcat(serial: string, sinceEpochMs: number): Promise<string | null> {
    return readCrashLogcatImpl(this, serial, sinceEpochMs);
  }

  private readPidPreCrashLogs(serial: string, pid: number): Promise<string[]> {
    return readPidPreCrashLogsImpl(this, serial, pid);
  }

  async page(c: AndroidConnection): Promise<string | null> {
    const sdkInt = c.sdkInt ?? null;
    const cmd =
      sdkInt != null && sdkInt < 29
        ? "dumpsys window windows | grep -E 'mFocusedApp|mCurrentFocus' || true"
        : "dumpsys window displays | grep -E 'mFocusedApp|mCurrentFocus' || true";
    let out: string;
    try {
      out = await this.adbShell(c.serial, cmd);
    } catch (err) {
      if (err instanceof TeaError) throw err;
      throw TeaError.command(err instanceof Error ? err.message : String(err), { cause: err });
    }
    return parseFocusedActivity(out);
  }

  async launch(c: AndroidConnection, pkg: string, entry?: string): Promise<string> {
    if (!validAppId(pkg)) {
      throw TeaError.failure(
        "invalid_argument",
        `Invalid Android application ID ${JSON.stringify(pkg)}.`,
      );
    }
    try {
      if (entry !== undefined) {
        const component = resolveExplicitEntryComponent(pkg, entry);
        await this.markActionBoundary(c);
        const out = await this.adbShell(
          c.serial,
          `am start -W -n ${quoteShellArg(component)}`,
          true,
        );
        const err = androidActionError("start", out);
        if (err) throw TeaError.actionRejected(`the device refused to start ${component}: ${err}`);
        return component;
      }

      const launcherRaw = await this.adbShell(
        c.serial,
        `cmd package query-activities --brief --user current -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -p ${pkg}`,
      ).catch((err: unknown) => {
        if (
          currentAbortSignal()?.aborted ||
          (err instanceof TeaError && err.kind === "cancelled")
        ) {
          throw err;
        }
        return "";
      });
      let component = parseQueriedLaunchers(launcherRaw, pkg).get(pkg)?.[0];

      if (!component) {
        const infoRaw = await this.adbShell(
          c.serial,
          `cmd package query-activities --brief --user current -a android.intent.action.MAIN -c android.intent.category.INFO -p ${pkg}`,
        ).catch((err: unknown) => {
          if (
            currentAbortSignal()?.aborted ||
            (err instanceof TeaError && err.kind === "cancelled")
          ) {
            throw err;
          }
          return "";
        });
        component = parseQueriedLaunchers(infoRaw, pkg).get(pkg)?.[0];
      }

      await this.markActionBoundary(c);

      if (component) {
        const out = await this.adbShell(
          c.serial,
          `am start -W -n ${quoteShellArg(component)}`,
          true,
        );
        const err = androidActionError("start", out);
        if (err) throw TeaError.actionRejected(`the device refused to start ${component}: ${err}`);
        return component;
      }

      const out = await this.adbShell(
        c.serial,
        `monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`,
        true,
      );
      const err = androidActionError("monkey", out);
      if (err) {
        throw TeaError.actionRejected(
          `cannot open ${pkg}: ${err} (check the identifier with tea.listApps())`,
        );
      }
      return pkg;
    } catch (err) {
      if (err instanceof TeaError) throw err;
      throw TeaError.command(err instanceof Error ? err.message : String(err), { cause: err });
    }
  }

  async stop(c: AndroidConnection, pkg: string): Promise<void> {
    if (!validAppId(pkg)) {
      throw TeaError.failure(
        "invalid_argument",
        `Invalid Android application ID ${JSON.stringify(pkg)}.`,
      );
    }
    try {
      await this.markActionBoundary(c);
      const out = await this.adbShell(c.serial, `am force-stop ${pkg}`, true);
      const err = androidActionError("stop", out);
      if (err) throw TeaError.actionRejected(`cannot close ${pkg}: ${err}`);
    } catch (err) {
      if (err instanceof TeaError) throw err;
      throw TeaError.command(err instanceof Error ? err.message : String(err), { cause: err });
    }
  }

  async openUrl(c: AndroidConnection, rawUrl: string): Promise<string> {
    const url = validateOpenUrl(rawUrl);
    await this.markActionBoundary(c);
    let out: string;
    try {
      out = await this.adbShell(
        c.serial,
        `am start -W -a android.intent.action.VIEW -d ${quoteShellArg(url)}`,
        true,
      );
    } catch (err) {
      if (err instanceof TeaError) throw err;
      throw TeaError.command(err instanceof Error ? err.message : String(err), { cause: err });
    }
    const err = androidActionError("start", out);
    if (err) {
      throw TeaError.actionRejected(`the device refused to open ${url}: ${err}`);
    }
    return url;
  }

  async setClipboard(c: AndroidConnection, text: string): Promise<string> {
    if (!text) {
      throw TeaError.failure("invalid_argument", "Clipboard text must not be empty.");
    }
    await this.requestText(c, "/clipboard", { text }, 6000);
    return `clipboard set (${text.length} chars)`;
  }

  async pressKey(c: AndroidConnection, key: PressKey, count = 1): Promise<string> {
    const n = Math.min(200, Math.max(1, Math.trunc(count)));
    if (key === "enter" || key === "backspace" || key === "paste") {
      const keycode = key === "enter" ? 66 : key === "backspace" ? 67 : 279;
      await this.markActionBoundary(c);
      try {
        for (let remaining = n; remaining > 0; remaining -= 25) {
          const chunk = Math.min(25, remaining);
          const keys = Array(chunk).fill(String(keycode)).join(" ");
          await this.adbShell(c.serial, `input keyevent ${keys}`);
        }
      } catch (err) {
        if (err instanceof TeaError) throw err;
        // A transport failure has no confirmed key rejection. Keep the public key code.
        throw new TeaError(
          "command",
          "key_failed",
          err instanceof Error ? err.message : String(err),
          {
            cause: err,
          },
        );
      }
      return n === 1 ? `key ${key}` : `key ${key} x${n}`;
    }

    await this.perform(c, "press_key", n > 1 ? { key, count: n } : { key });
    return n === 1 ? `key ${key}` : `key ${key} x${n}`;
  }

  private async setToken(serial: string, token: string): Promise<void> {
    try {
      const out = await this.adbShell(
        serial,
        `am broadcast -n ${HELPER_PKG}/.helper.TokenReceiver -a dev.tea.androidhelper.SET_TOKEN --es token ${token}`,
        true,
      );
      const err = androidActionError("broadcast", out);
      if (err) throw new Error(err);
    } catch (err) {
      if (isTimeoutOrCancelled(err)) throw err;
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to push helper token: ${message.replaceAll(token, "[redacted]")}`);
    }
  }

  async prepare(requested?: string | null): Promise<AndroidPrepareResult> {
    const extSignal = currentAbortSignal();
    let devices: string[];
    try {
      devices = await this.listDevices();
    } catch (err) {
      if (isTimeoutOrCancelled(err)) throw err;
      throw TeaError.unreachable(err instanceof Error ? err.message : String(err), { cause: err });
    }

    const serial = selectAndroidDevice(devices, requested);

    let installed = false;
    try {
      const pkgOut = await this.adbShell(serial, `pm list packages ${HELPER_PKG}`);
      installed = pkgOut.includes(HELPER_PKG);
    } catch (err) {
      if (isTimeoutOrCancelled(err)) throw err;
      throw TeaError.unreachable(err instanceof Error ? err.message : String(err), { cause: err });
    }

    const apk = resolveApk();
    if (!installed) {
      throw helperSetupRequiredError(
        "android",
        `Helper ${HELPER_PKG} is not installed on Android device ${serial}.`,
        serial,
      );
    }

    if (apk) {
      let installedVer: ApkVersionInfo | null;
      try {
        installedVer = await this.installedVersion(serial);
      } catch (err) {
        if (isTimeoutOrCancelled(err)) throw err;
        throw TeaError.unreachable(
          `Failed to verify installed helper version on Android device ${serial}: ${err instanceof Error ? err.message : String(err)}`,
          { cause: err },
        );
      }
      if (extSignal?.aborted) {
        throw TeaError.cancelled("Device preparation cancelled.");
      }
      const localVer = apkVersionInfo(apk);
      if (isAndroidApkVersionMismatch(installedVer, localVer)) {
        const formatVer = (v: ApkVersionInfo | null) =>
          v
            ? `${v.versionName ?? "unknown"} (versionCode=${v.versionCode ?? "unknown"})`
            : "unknown";
        throw helperSetupRequiredError(
          "android",
          `Installed helper ${HELPER_PKG} on Android device ${serial} (${formatVer(installedVer)}) does not match local APK (${formatVer(localVer)}).`,
          serial,
        );
      }
    }

    let enabled = false;
    for (let i = 0; i < 10; i += 1) {
      if (extSignal?.aborted) {
        throw TeaError.cancelled("Device preparation cancelled.");
      }
      const currentRaw = await this.adbShell(
        serial,
        "settings get secure enabled_accessibility_services",
      ).catch((err: unknown) => {
        if (extSignal?.aborted || isTimeoutOrCancelled(err)) {
          throw err;
        }
        return "";
      });
      const current = currentRaw.trim();
      if (current.includes(HELPER_PKG)) {
        const masterRaw = await this.adbShell(
          serial,
          "settings get secure accessibility_enabled",
        ).catch((err: unknown) => {
          if (extSignal?.aborted || isTimeoutOrCancelled(err)) {
            throw err;
          }
          return "";
        });
        if (masterRaw.trim() === "1") {
          enabled = true;
          break;
        }
      }
      const value =
        !current || current === "null"
          ? HELPER_SERVICE
          : current.includes(HELPER_PKG)
            ? current
            : `${current}:${HELPER_SERVICE}`;

      try {
        await this.adbShell(
          serial,
          `settings put secure enabled_accessibility_services ${quoteShellArg(value)}`,
        );
        await this.adbShell(serial, "settings put secure accessibility_enabled 1");
      } catch (err) {
        if (isTimeoutOrCancelled(err)) throw err;
        throw TeaError.unreachable(err instanceof Error ? err.message : String(err), {
          cause: err,
        });
      }

      await abortableDeviceSleep(500, extSignal, "Device preparation cancelled.");
      const check = await this.adbShell(
        serial,
        "settings get secure enabled_accessibility_services",
      ).catch((err: unknown) => {
        if (extSignal?.aborted || isTimeoutOrCancelled(err)) {
          throw err;
        }
        return "";
      });
      if (check.includes(HELPER_PKG)) {
        enabled = true;
        break;
      }
    }

    if (!enabled) {
      throw TeaError.command("Accessibility service could not be enabled.");
    }

    let forwarded: ExecResult;
    try {
      forwarded = await this.adbCmd([
        "-s",
        serial,
        "forward",
        "tcp:0",
        `tcp:${DEVICE_HELPER_PORT}`,
      ]);
    } catch (err) {
      if (isTimeoutOrCancelled(err)) throw err;
      throw TeaError.unreachable(err instanceof Error ? err.message : String(err), { cause: err });
    }
    if (!forwarded.success) {
      throw TeaError.unreachable("Cannot forward the helper channel.");
    }
    const port = parseForwardedPort(forwarded.stdout);
    if (port === null) {
      throw TeaError.unreachable(
        `Cannot forward the helper channel: invalid host port ${JSON.stringify(forwarded.stdout.trim())}.`,
      );
    }

    const cleanupForward = async () => {
      await runWithoutAbortSignal(async () => {
        try {
          await this.adbCmdWithTimeout(["-s", serial, "forward", "--remove", `tcp:${port}`], 5);
        } catch (err) {
          // Best-effort port forward cleanup on prepare failure
          void err;
        }
      });
    };

    try {
      const token = randomUUID().replace(/-/g, "");
      try {
        await this.setToken(serial, token);
      } catch (err) {
        if (isTimeoutOrCancelled(err)) throw err;
        throw TeaError.unreachable(err instanceof Error ? err.message : String(err), {
          cause: err,
        });
      }

      const connection: AndroidConnection = { serial, token, port };
      let ready = false;
      let sdkInt: number | null = null;
      let tokenSetFalseCount = 0;
      for (let i = 0; i < 60; i += 1) {
        if (extSignal?.aborted) {
          throw TeaError.cancelled("Device preparation cancelled.");
        }
        try {
          const s = await this.getText(connection, "/ping");
          const parsed = parseJsonObject(s);
          if (parsed) {
            if (parsed.tokenSet === true) {
              connection.supportsClickElementDuration =
                parsed.supportsClickElementDuration === true;
              connection.supportsTargetedText = parsed.supportsTargetedText === true;
              ready = true;
              if (
                typeof parsed.sdk_int === "number" &&
                Number.isFinite(parsed.sdk_int) &&
                parsed.sdk_int > 0
              ) {
                sdkInt = Math.trunc(parsed.sdk_int);
              }
              break;
            }
            tokenSetFalseCount += 1;
            if (tokenSetFalseCount % 4 === 1) {
              try {
                await this.setToken(serial, connection.token);
              } catch (err) {
                if (extSignal?.aborted || (err instanceof TeaError && err.kind === "cancelled")) {
                  throw err;
                }
              }
            }
          }
        } catch (err) {
          if (extSignal?.aborted || (err instanceof TeaError && err.kind === "cancelled")) {
            throw err;
          }
          // Retry until ready
        }
        await abortableDeviceSleep(500, extSignal, "Device preparation cancelled.");
      }

      if (!ready) {
        throw TeaError.unreachable("Helper command channel is not reachable.");
      }
      if (sdkInt === null) {
        const sdkRaw = await this.adbShell(serial, "getprop ro.build.version.sdk").catch(
          (err: unknown) => {
            if (extSignal?.aborted || isTimeoutOrCancelled(err)) throw err;
            return "";
          },
        );
        const trimmed = sdkRaw.trim();
        if (/^\d+$/.test(trimmed)) {
          const parsedSdk = Number.parseInt(trimmed, 10);
          if (parsedSdk > 0) sdkInt = parsedSdk;
        }
      }
      connection.sdkInt = sdkInt;
      const warnings: string[] = [];
      await this.ensureAppListPermission(connection, warnings);
      if (extSignal?.aborted) {
        throw TeaError.cancelled("Device preparation cancelled.");
      }
      connection.inputMonitor = this.startUserInputMonitor(serial);
      return { connection, warnings };
    } catch (err) {
      await cleanupForward();
      throw err;
    }
  }

  private async ensureAppListPermission(c: AndroidConnection, warnings: string[]): Promise<void> {
    const extSignal = currentAbortSignal();
    try {
      const permissions = await this.adbShell(c.serial, "pm list permissions -f -d");
      if (hasXiaomiAppListPermission(permissions)) {
        const getCmd = `cmd appops get --user current ${HELPER_PKG} ${XIAOMI_APP_LIST_OP}`;
        if (xiaomiAppListAllowed(await this.adbShell(c.serial, getCmd))) return;

        const result = await this.adbShell(
          c.serial,
          `cmd appops set --user current ${HELPER_PKG} ${XIAOMI_APP_LIST_OP} allow`,
          true,
        );
        const error = androidActionError("permission", result);
        if (error) throw new Error(error);
        if (!xiaomiAppListAllowed(await this.adbShell(c.serial, getCmd))) {
          throw new Error(
            "The device did not apply the application-list permission to TEA Helper.",
          );
        }
        return;
      }

      if (!hasAppListPermission(permissions)) {
        return;
      }

      const genericCmds = [
        `pm grant --user current ${HELPER_PKG} com.android.permission.GET_INSTALLED_APPS`,
        `cmd appops set --user current ${HELPER_PKG} GET_INSTALLED_APPS allow`,
        `cmd appops set --user current ${HELPER_PKG} android:get_installed_apps allow`,
      ];
      let anyGranted = false;
      let lastErr: string | null = null;
      for (const cmd of genericCmds) {
        try {
          const out = await this.adbShell(c.serial, cmd, true);
          const cmdErr = androidActionError("permission", out);
          if (cmdErr) {
            lastErr = cmdErr;
          } else {
            anyGranted = true;
          }
        } catch (err) {
          if (extSignal?.aborted || (err instanceof TeaError && err.kind === "cancelled")) {
            throw err;
          }
          lastErr = err instanceof Error ? err.message : String(err);
        }
      }
      if (!anyGranted) {
        warnings.push(
          `Application names may be unavailable in listApps: ${lastErr ?? "could not grant com.android.permission.GET_INSTALLED_APPS"}`,
        );
      }
    } catch (err) {
      if (extSignal?.aborted || (err instanceof TeaError && err.kind === "cancelled")) {
        throw err;
      }
      warnings.push(
        `Application names may be unavailable in listApps: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async apps(c: AndroidConnection, includeSystemApps: boolean): Promise<AppInfo[]> {
    const extSignal = currentAbortSignal();
    if (extSignal?.aborted) {
      throw TeaError.cancelled("Listing apps cancelled.");
    }
    const pkgCmd = includeSystemApps
      ? "pm list packages --user current"
      : "pm list packages -3 --user current";
    const launcherCmd =
      "cmd package query-activities --brief --user current -a android.intent.action.MAIN -c android.intent.category.LAUNCHER";
    const [raw, labels, launcherRaw] = await Promise.all([
      this.adbShell(c.serial, pkgCmd).catch((err: unknown) => {
        if (extSignal?.aborted) {
          throw TeaError.cancelled("Listing apps cancelled.", { cause: err });
        }
        if (isTimeoutOrCancelled(err)) throw err;
        throw TeaError.command(err instanceof Error ? err.message : String(err), { cause: err });
      }),
      this.appLabels(c),
      this.adbShell(c.serial, launcherCmd).catch((err: unknown) => {
        if (extSignal?.aborted) {
          throw TeaError.cancelled("Listing apps cancelled.", { cause: err });
        }
        if (err instanceof TeaError && err.kind === "cancelled") throw err;
        return "";
      }),
    ]);
    const entriesByPkg = parseQueriedLaunchers(launcherRaw);
    return installedApps(raw, labels, entriesByPkg);
  }

  private async adbCmd(args: string[]): Promise<ExecResult> {
    return this.adbCmdWithTimeout(args, 10);
  }

  async adbCmdWithTimeout(args: string[], seconds: number): Promise<ExecResult> {
    const extSignal = currentAbortSignal();
    const res = await defaultExecFile(this.adb, args, {
      timeout: seconds * 1000,
      encoding: "utf8",
      signal: extSignal,
    });
    return {
      success: res.success,
      ...(res.exitCode !== undefined ? { exitCode: res.exitCode } : {}),
      stdout: typeof res.stdout === "string" ? res.stdout : res.stdout.toString("utf8"),
      stderr: res.stderr,
    };
  }

  private async adbShell(serial: string, cmd: string, diagnostics = false): Promise<string> {
    return this.adbShellWithTimeout(serial, cmd, 10, diagnostics);
  }

  async adbShellWithTimeout(
    serial: string,
    cmd: string,
    seconds: number,
    diagnostics = false,
  ): Promise<string> {
    const out = await this.adbCmdWithTimeout(["-s", serial, "shell", cmd], seconds);
    if (!out.success || diagnostics) {
      const detail = [out.stderr.trim(), out.stdout.trim()].filter(Boolean).join("\n");
      if (!out.success) {
        const status = out.exitCode === undefined ? "" : ` (exit ${out.exitCode})`;
        throw new Error(`Device command failed${status}: ${detail || "no diagnostic output"}`);
      }
      return detail;
    }
    return out.stdout;
  }

  private async installedVersion(serial: string): Promise<ApkVersionInfo | null> {
    const out = await this.adbShell(serial, `dumpsys package ${HELPER_PKG}`);
    return parseDumpsysPackageVersion(out);
  }

  private async listDevices(): Promise<string[]> {
    const out = await this.adbCmd(["devices"]);
    if (!out.success) {
      throw new Error(out.stderr.trim() || "adb devices failed");
    }
    return parseAdbDevicesList(out.stdout);
  }

  private async appLabels(c: AndroidConnection): Promise<Map<string, string>> {
    const labels = new Map<string, string>();
    try {
      const body = await this.getText(c, "/apps");
      const parsed = parseJsonObject(body);
      if (!parsed || !Array.isArray(parsed.apps)) return labels;
      for (const entry of parsed.apps) {
        if (!isPlainObject(entry)) continue;
        if (typeof entry.package === "string" && typeof entry.label === "string") {
          if (entry.label.trim().length > 0) {
            labels.set(entry.package, entry.label);
          }
        }
      }
    } catch (err) {
      if (currentAbortSignal()?.aborted || (err instanceof TeaError && err.kind === "cancelled")) {
        throw err;
      }
      // Best-effort
    }
    return labels;
  }
}
