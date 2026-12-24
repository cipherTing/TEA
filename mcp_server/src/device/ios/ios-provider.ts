import {
  createScopedTimeout,
  currentAbortSignal,
  isPlainObject,
  runWithoutAbortSignal,
} from "../../abort.js";
import type { AppInfo } from "../../app-info.js";
import { TeaError, isTimeoutOrCancelled } from "../../errors.js";
import { validateOpenUrl } from "../../params.js";
import type { PressKey } from "../../protocol/index.js";
import type { TimelineEvent } from "../../timeline.js";
import {
  abortableDeviceSleep,
  buildTreeEndpoint,
  checkElementDuration,
  computePerformBudgetMs,
  opPath,
  parseScreenshotResponse,
  parseTransientWaitResult,
  requestHelperBinary,
  requestHelperTextWithResponse,
  sendBestEffortLanding,
} from "../helper-http.js";
import { nonEmptyString, parseJsonObject } from "../process.js";
import type {
  AccessibilityReadinessResult,
  Connection,
  CrashReport,
  DeviceEventBatch,
  DeviceOp,
  DeviceProvider,
  DisplayMetrics,
  EnvBaseline,
  Frame,
  PlatformCapabilities,
  PrepareOptions,
  PrepareResult,
  ProviderRuntimeInfo,
  TransientWaitResult,
  TreeCaptureOptions,
  TreeCaptureResult,
  UiSignals,
} from "../types.js";
import type {
  IosHostAdapter,
  IosHostConnection,
  IosTargetPlatform,
  PingInfo,
  WaitForPingOptions,
} from "./host-adapter.js";
import { IpsDiagnosticsScanner, isTeaHelperAppId } from "./ips.js";

const PING_POLL_ATTEMPTS = 120;
const PING_POLL_INTERVAL_MS = 500;
const DEVICE_EPOCH_CACHE_TTL_MS = 5_000;
const STATE_REQUEST_TIMEOUT_MS = 5_000;
const READINESS_REQUEST_TIMEOUT_MS = 6_000;
const ACTION_BOUNDARY_REQUEST_TIMEOUT_MS = 2_000;
const IOS_TREE_REQUEST_TIMEOUT_MS = 30_000;
const IOS_ELEMENT_MIN_BUDGET_MS = 30_000;
const IOS_TEXT_TYPING_CHARS_PER_SEC = 30;
const IOS_TEXT_MIN_BUDGET_MS = 10_000;
const IOS_TEXT_BUDGET_OVERHEAD_MS = 8_000;
const IOS_ELEMENT_OR_GESTURE_OPS = new Set<DeviceOp>(["resolve_target", "click_element", "swipe"]);
const IOS_SUPPORTED_KEYS = new Set<PressKey>(["home", "enter", "backspace"]);

export type IosHelperConnection = IosHostConnection;
export type { IosTargetPlatform, PingInfo, WaitForPingOptions };

export function iosCapabilities(platform: IosTargetPlatform): PlatformCapabilities {
  return {
    platform,
    supportedKeys: ["home", "enter", "backspace"],
    supportsAppEntry: false,
    supportsInputAppend: false,
    supportsElementRef: true,
  };
}

export function parsePingPayload(raw: string): PingInfo | null {
  const parsed = parseJsonObject(raw);
  if (parsed?.ok !== true) return null;
  if (parsed.service !== undefined && parsed.service !== "tea-helper") return null;

  const rawScale =
    typeof parsed.scale === "number" && Number.isFinite(parsed.scale) && parsed.scale > 0
      ? parsed.scale
      : 1;
  const widthPt =
    typeof parsed.width_pt === "number" && Number.isFinite(parsed.width_pt) && parsed.width_pt > 0
      ? parsed.width_pt
      : 0;
  const heightPt =
    typeof parsed.height_pt === "number" &&
    Number.isFinite(parsed.height_pt) &&
    parsed.height_pt > 0
      ? parsed.height_pt
      : 0;
  const nowEpochMs =
    typeof parsed.now_epoch_ms === "number" &&
    Number.isFinite(parsed.now_epoch_ms) &&
    parsed.now_epoch_ms > 0
      ? Math.trunc(parsed.now_epoch_ms)
      : null;

  return {
    ...(parsed.supportsClickElementDuration === true ? { supportsClickElementDuration: true } : {}),
    scale: rawScale,
    widthPx: Math.max(0, Math.round(widthPt * rawScale)),
    heightPx: Math.max(0, Math.round(heightPt * rawScale)),
    nowEpochMs,
  };
}

function parseIosUiSignals(raw: string): UiSignals {
  const parsed = parseJsonObject(raw);
  if (parsed?.ok !== true) {
    throw TeaError.command("iOS helper returned an invalid /state response.");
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
      if (!isPlainObject(item) || typeof item.kind !== "string") continue;
      const obj = item;
      const rawEpoch =
        typeof obj.epoch_ms === "number" && Number.isFinite(obj.epoch_ms) && obj.epoch_ms > 0
          ? Math.trunc(obj.epoch_ms)
          : null;
      if (rawEpoch === null) {
        throw TeaError.command(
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
        case "keyboard_hidden":
          events.push({
            epochMs: rawEpoch,
            kind: obj.kind,
            pkg: null,
            component: null,
            pid: null,
            detail: "",
          });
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
      }
    }
  }

  return { nowEpochMs, keyboardVisible, activeApp, events };
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return abortableDeviceSleep(ms, signal);
}

function isValidHostConnection(c: Connection): c is IosHostConnection {
  const candidate = c as Partial<IosHostConnection>;
  return (
    typeof candidate.port === "number" && Number.isInteger(candidate.port) && candidate.port > 0
  );
}

export class IosProvider<TConn extends IosHostConnection = IosHostConnection>
  implements DeviceProvider<TConn>
{
  readonly platform: IosTargetPlatform;
  protected readonly adapter: IosHostAdapter<TConn>;
  private readonly ipsScanner: IpsDiagnosticsScanner<TConn>;
  private readonly sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly landedConnections = new WeakSet<Connection>();
  private readonly disposedConnections = new WeakSet<Connection>();
  private readonly cachedEpochMs = new WeakMap<
    Connection,
    { value: number; capturedAtMs: number }
  >();
  private readonly consumedExternalEpoch = new WeakSet<Connection>();
  readonly runtimeInfo?: (c: TConn) => Promise<ProviderRuntimeInfo | null>;

  constructor(adapter: IosHostAdapter<TConn>) {
    this.adapter = adapter;
    this.platform = adapter.platform;
    this.sleepImpl = adapter.sleepImpl ?? defaultSleep;
    this.ipsScanner = new IpsDiagnosticsScanner<TConn>({
      expectedPlatformCode: adapter.ipsPlatformCode,
      resolveReportsDir: (c) => adapter.resolveReportsDir(this.requireConnection(c)),
      matchesConnection: adapter.matchesDiagnostic
        ? (diag, c) => adapter.matchesDiagnostic?.(diag, this.requireConnection(c)) ?? true
        : undefined,
      excludedApps: adapter.excludedDiagnosticApps
        ? (c) => adapter.excludedDiagnosticApps?.(this.requireConnection(c))
        : undefined,
      beforeScan: adapter.syncDiagnostics
        ? (c, sinceEpochMs) =>
            adapter.syncDiagnostics?.(this.requireConnection(c), sinceEpochMs) ?? Promise.resolve()
        : undefined,
      ...adapter.fsOps,
    });
    if (adapter.runtimeInfo) {
      const hook = adapter.runtimeInfo.bind(adapter);
      this.runtimeInfo = (c: TConn) => hook(this.requireConnection(c));
    }
  }

  capabilities(): PlatformCapabilities {
    return iosCapabilities(this.platform);
  }

  private nowMs(): number {
    return this.adapter.nowMs ? this.adapter.nowMs() : Date.now();
  }

  private requireConnection(c: TConn): TConn {
    if (!isValidHostConnection(c)) {
      throw TeaError.unreachable(
        `${this.adapter.platformLabel} helper connection is missing a valid loopback port.`,
      );
    }
    return c;
  }

  private baseUrl(conn: IosHostConnection): string {
    return `http://127.0.0.1:${conn.port}`;
  }

  private getConnectionFailureDetail(conn: IosHostConnection): string | null {
    return conn.helperFailureDetail?.() ?? conn.runnerExitDetail?.() ?? null;
  }

  private requestTextWithResponse(
    c: TConn,
    endpointPath: string,
    body: unknown | null,
    budgetMs: number,
  ): Promise<{ text: string; response: Response }> {
    const conn = this.requireConnection(c);
    return requestHelperTextWithResponse({
      baseUrl: this.baseUrl(conn),
      endpointPath,
      body,
      budgetMs,
      fetchImpl: this.adapter.fetchImpl,
      getFailureDetail: () => this.getConnectionFailureDetail(conn),
    });
  }

  private async requestText(
    c: TConn,
    endpointPath: string,
    body: unknown | null,
    budgetMs: number,
  ): Promise<string> {
    const { text } = await this.requestTextWithResponse(c, endpointPath, body, budgetMs);
    return text;
  }

  async waitForPing(port: number, opts?: WaitForPingOptions): Promise<PingInfo> {
    const attempts = opts?.attempts ?? PING_POLL_ATTEMPTS;
    const intervalMs = opts?.intervalMs ?? PING_POLL_INTERVAL_MS;
    const extSignal = opts?.signal ?? currentAbortSignal();
    const label = opts?.label ?? this.adapter.platformLabel;

    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (extSignal?.aborted) {
        throw TeaError.cancelled(`${label} preparation cancelled.`);
      }
      const abortReason = opts?.checkAbortReason?.();
      if (abortReason) {
        throw TeaError.unreachable(abortReason);
      }
      const scoped = createScopedTimeout(2000, extSignal);
      try {
        const res = await this.adapter.fetchImpl(`http://127.0.0.1:${port}/ping`, {
          method: "GET",
          signal: scoped.signal,
        });
        if (res.ok) {
          const parsed = parsePingPayload(await res.text());
          if (parsed) return parsed;
        } else {
          await res.body?.cancel?.().catch((cancelErr: unknown) => {
            void cancelErr;
          });
        }
      } catch (err) {
        if (extSignal?.aborted) {
          throw TeaError.cancelled(`${label} preparation cancelled.`, { cause: err });
        }
        if (isTimeoutOrCancelled(err)) throw err;
      } finally {
        scoped.dispose();
      }
      await this.sleepImpl(intervalMs, extSignal);
    }

    const tail = opts?.formatTimeoutDetail?.() ?? "";
    const tailNote = tail.trim() ? ` Output: ${tail.trim()}` : "";
    throw TeaError.unreachable(
      `${label} helper failed to become ready on 127.0.0.1:${port}.${tailNote}`,
    );
  }

  async prepare(requested?: string | null, opts?: PrepareOptions): Promise<PrepareResult<TConn>> {
    const result = await this.adapter.prepareHost(
      requested,
      (port, waitOpts) => this.waitForPing(port, waitOpts),
      opts,
    );
    if (
      typeof result.connection.deviceEpochMs === "number" &&
      Number.isFinite(result.connection.deviceEpochMs) &&
      result.connection.deviceEpochMs > 0
    ) {
      this.cachedEpochMs.set(result.connection, {
        value: Math.trunc(result.connection.deviceEpochMs),
        capturedAtMs: this.nowMs(),
      });
    }
    return result;
  }

  async isHelperReachable(c: TConn, timeoutMs = 1500): Promise<boolean> {
    let conn: TConn;
    try {
      conn = this.requireConnection(c);
    } catch {
      return false;
    }
    const extSignal = currentAbortSignal();
    const scoped = createScopedTimeout(timeoutMs, extSignal);
    try {
      const res = await this.adapter.fetchImpl(`${this.baseUrl(conn)}/ping`, {
        method: "GET",
        signal: scoped.signal,
      });
      if (!res.ok) {
        await res.body?.cancel?.().catch((cancelErr: unknown) => {
          void cancelErr;
        });
        return false;
      }
      const parsed = parsePingPayload(await res.text());
      return parsed !== null;
    } catch {
      return false;
    } finally {
      scoped.dispose();
    }
  }

  async dispose(c: TConn): Promise<void> {
    if (!c || typeof c !== "object" || this.disposedConnections.has(c)) return;
    this.disposedConnections.add(c);
    this.cachedEpochMs.delete(c);
    this.adapter.markDisposing?.(c);

    await runWithoutAbortSignal(async () => {
      try {
        if (!this.landedConnections.has(c) && isValidHostConnection(c)) {
          await sendBestEffortLanding({
            baseUrl: this.baseUrl(c),
            fetchImpl: this.adapter.fetchImpl,
          });
        }
      } finally {
        try {
          const inflight = this.ipsScanner.getInFlight(c);
          if (inflight !== null) {
            await inflight;
          }
          await this.adapter.disposeHost(c);
        } finally {
          this.ipsScanner.invalidateConnection(c);
          c.stopRunnerMonitor?.();
        }
      }
    });
  }

  async deviceEpochMs(c: TConn): Promise<number | null> {
    const conn = this.requireConnection(c);
    const cached = this.cachedEpochMs.get(conn);
    if (cached) {
      this.cachedEpochMs.delete(conn);
      conn.deviceEpochMs = undefined;
      this.consumedExternalEpoch.add(conn);
      if (this.nowMs() - cached.capturedAtMs <= DEVICE_EPOCH_CACHE_TTL_MS) {
        return cached.value;
      }
    } else if (
      !this.consumedExternalEpoch.has(conn) &&
      typeof conn.deviceEpochMs === "number" &&
      Number.isFinite(conn.deviceEpochMs) &&
      conn.deviceEpochMs > 0
    ) {
      this.consumedExternalEpoch.add(conn);
      const val = Math.trunc(conn.deviceEpochMs);
      conn.deviceEpochMs = undefined;
      return val;
    }

    try {
      const raw = await this.requestText(conn, "/ping", null, READINESS_REQUEST_TIMEOUT_MS);
      const ping = parsePingPayload(raw);
      if (ping?.nowEpochMs !== null && ping?.nowEpochMs !== undefined) {
        return ping.nowEpochMs;
      }
    } catch (err) {
      if (currentAbortSignal()?.aborted || (err instanceof TeaError && err.kind === "cancelled")) {
        throw err instanceof TeaError
          ? err
          : TeaError.cancelled("Request /ping cancelled.", { cause: err });
      }
      // Non-fatal fallback
    }
    return this.adapter.nowMs ? this.adapter.nowMs() : null;
  }

  async page(c: TConn): Promise<string | null> {
    const conn = this.requireConnection(c);
    const raw = await this.requestText(conn, "/state?peek=1", null, STATE_REQUEST_TIMEOUT_MS);
    const parsed = parseJsonObject(raw);
    if (parsed?.ok !== true) {
      throw TeaError.command("iOS helper returned an invalid /state response.");
    }
    return nonEmptyString(parsed.active_app);
  }

  async isAccessibilityReady(
    c: TConn,
    targetAppId?: string | null,
  ): Promise<AccessibilityReadinessResult> {
    const trimmed = targetAppId?.trim();
    const endpoint = trimmed
      ? `/accessibility_ready?app_id=${encodeURIComponent(trimmed)}`
      : "/accessibility_ready";
    const raw = await this.requestText(c, endpoint, null, READINESS_REQUEST_TIMEOUT_MS);
    const parsed = parseJsonObject(raw);
    if (
      parsed?.ok !== true ||
      typeof parsed.ready !== "boolean" ||
      (parsed.app !== undefined && parsed.app !== null && typeof parsed.app !== "string") ||
      (parsed.detail !== undefined && parsed.detail !== null && typeof parsed.detail !== "string")
    ) {
      throw TeaError.command("iOS helper returned an invalid /accessibility_ready response.");
    }
    const detail = nonEmptyString(parsed.detail);
    return {
      ready: parsed.ready,
      app: nonEmptyString(parsed.app),
      ...(detail !== null ? { detail } : {}),
    };
  }

  async displayMetrics(c: TConn): Promise<DisplayMetrics | null> {
    const raw = await this.requestText(c, "/ping", null, READINESS_REQUEST_TIMEOUT_MS);
    const ping = parsePingPayload(raw);
    if (!ping || ping.widthPx <= 0 || ping.heightPx <= 0) return null;
    const conn = this.requireConnection(c);
    conn.widthPx = ping.widthPx;
    conn.heightPx = ping.heightPx;
    conn.scale = ping.scale;
    return { width: ping.widthPx, height: ping.heightPx };
  }

  private async markActionBoundary(c: TConn): Promise<void> {
    const extSignal = currentAbortSignal();
    if (extSignal?.aborted) {
      throw TeaError.cancelled(
        "Request /action_boundary cancelled; the device session is retained.",
      );
    }
    try {
      await this.requestText(c, "/action_boundary", {}, ACTION_BOUNDARY_REQUEST_TIMEOUT_MS);
    } catch (err) {
      if (extSignal?.aborted || (err instanceof TeaError && err.kind === "cancelled")) {
        throw err instanceof TeaError
          ? err
          : TeaError.cancelled(
              "Request /action_boundary cancelled; the device session is retained.",
              { cause: err },
            );
      }
      // Best-effort
    }
  }

  async tree(c: TConn, system = false, opts?: TreeCaptureOptions): Promise<TreeCaptureResult> {
    const endpoint = buildTreeEndpoint(system, opts);
    const { text, response } = await this.requestTextWithResponse(
      c,
      endpoint,
      null,
      IOS_TREE_REQUEST_TIMEOUT_MS,
    );
    const rawActiveApp = response.headers.get("X-Tea-Active-App");
    return rawActiveApp !== null
      ? { tree: text, page: rawActiveApp.trim() || null }
      : { tree: text };
  }

  async shot(c: TConn, opts?: { quality?: number }): Promise<Frame> {
    const conn = this.requireConnection(c);
    const quality = Math.min(100, Math.max(1, Math.round(opts?.quality ?? 80)));
    const endpointPath = `/screenshot?quality=${quality}`;
    const budgetMs = 10_000;

    const { bytes, response } = await requestHelperBinary(
      {
        baseUrl: this.baseUrl(conn),
        endpointPath,
        body: null,
        budgetMs,
        fetchImpl: this.adapter.fetchImpl,
        getFailureDetail: () => this.getConnectionFailureDetail(conn),
      },
      () => TeaError.failure("screenshot_failed", "Screenshot failed."),
    );
    return parseScreenshotResponse(response, bytes, { requireDimensions: true });
  }

  async apps(c: TConn, includeSystemApps: boolean): Promise<AppInfo[]> {
    const conn = this.requireConnection(c);
    const raw = await this.adapter.listRawApps(conn, includeSystemApps);
    const excluded = this.adapter.excludedDiagnosticApps?.(conn);
    const seen = new Set<string>();
    const out: AppInfo[] = [];
    for (const item of raw) {
      const appId = item.appId.trim();
      if (!appId || /\s/.test(appId) || seen.has(appId) || isTeaHelperAppId(appId, excluded)) {
        continue;
      }
      seen.add(appId);
      out.push({ appId, name: item.name });
    }
    out.sort((a, b) => (a.appId < b.appId ? -1 : a.appId > b.appId ? 1 : 0));
    return out;
  }

  async launch(c: TConn, appId: string, entry?: string): Promise<string> {
    if (entry !== undefined) {
      throw TeaError.failure(
        "invalid_argument",
        `openApp \`entry\` is not supported on ${this.platform} (supportsAppEntry=false).`,
      );
    }
    const trimmed = appId.trim();
    if (!trimmed || /\s/.test(trimmed)) {
      throw TeaError.failure(
        "invalid_argument",
        "openApp requires a valid non-empty iOS bundle ID.",
      );
    }
    const conn = this.requireConnection(c);
    await this.markActionBoundary(conn);
    await this.adapter.launchApp(conn, trimmed);
    return trimmed;
  }

  async stop(c: TConn, appId: string): Promise<void> {
    const trimmed = appId.trim();
    if (!trimmed || /\s/.test(trimmed)) {
      throw TeaError.failure(
        "invalid_argument",
        "closeApp requires a valid non-empty iOS bundle ID.",
      );
    }
    await this.requestText(c, "/terminate_app", { app_id: trimmed }, 15_000);
  }

  async openUrl(c: TConn, rawUrl: string): Promise<string> {
    const url = validateOpenUrl(rawUrl);
    await this.requestText(c, "/open_url", { url }, 15_000);
    return url;
  }

  async setClipboard(c: TConn, text: string): Promise<string> {
    if (!text) {
      throw TeaError.failure("invalid_argument", "Clipboard text must not be empty.");
    }
    const raw = await this.requestText(c, "/clipboard", { text }, 6000);
    const parsed = parseJsonObject(raw);
    return nonEmptyString(parsed?.detail) ?? `clipboard dispatched (${text.length} chars)`;
  }

  async pressKey(c: TConn, key: PressKey, count = 1): Promise<string> {
    if (!IOS_SUPPORTED_KEYS.has(key)) {
      throw TeaError.failure(
        "unsupported_key",
        `Key ${JSON.stringify(key)} is not supported on ${this.platform}. Supported keys: home, enter, backspace.`,
      );
    }
    const n = Math.min(200, Math.max(1, Math.trunc(count)));
    await this.requestText(c, "/key", { key, count: n }, Math.max(6000, n * 50 + 3000));
    return n === 1 ? `key ${key}` : `key ${key} x${n}`;
  }

  async perform(c: TConn, op: DeviceOp, body: Record<string, unknown>): Promise<string> {
    checkElementDuration(this.platform, c, op, body);
    if (op === "type_text") {
      if (body.append !== undefined) {
        throw TeaError.failure(
          "invalid_argument",
          `typeText \`append\` is not supported on ${this.platform}; iOS typeText dispatches keyboard input to the focused field without an \`append\` option.`,
        );
      }
      if (typeof body.text === "string" && body.text.length === 0) {
        throw TeaError.failure(
          "invalid_argument",
          `typeText requires a non-empty \`text\` string on ${this.platform}; an empty string does not clear existing text on iOS. Tap a clear button or call \`tea.pressKey("backspace", { count })\` instead.`,
        );
      }
    }

    const budgetMs =
      op === "type_text"
        ? Math.max(
            IOS_TEXT_MIN_BUDGET_MS,
            Math.ceil(
              (typeof body.text === "string" ? body.text.length : 0) /
                IOS_TEXT_TYPING_CHARS_PER_SEC,
            ) *
              1000 +
              IOS_TEXT_BUDGET_OVERHEAD_MS,
          )
        : IOS_ELEMENT_OR_GESTURE_OPS.has(op)
          ? computePerformBudgetMs(body, IOS_ELEMENT_MIN_BUDGET_MS)
          : computePerformBudgetMs(body);

    const raw = await this.requestText(c, opPath(op), body, budgetMs);
    if (op === "landing") this.landedConnections.add(c);
    return raw;
  }

  async waitTransient(
    c: TConn,
    body: { text: string; match_mode: string; timeout_ms: number },
  ): Promise<TransientWaitResult> {
    const parsed = parseTransientWaitResult(await this.perform(c, "wait_transient", body));
    if (parsed.matched && parsed.kind !== "notification") {
      throw TeaError.command(
        `iOS helper /wait_transient returned unexpected kind ${JSON.stringify(parsed.kind ?? null)}; expected "notification".`,
      );
    }
    return parsed;
  }

  async uiSignals(c: TConn): Promise<UiSignals> {
    const extSignal = currentAbortSignal();
    if (extSignal?.aborted) {
      throw TeaError.cancelled("Request /state cancelled; the device session is retained.");
    }
    const conn = this.requireConnection(c);
    return parseIosUiSignals(
      await this.requestText(conn, "/state", null, STATE_REQUEST_TIMEOUT_MS),
    );
  }

  async pollCrashes(
    c: TConn,
    sinceEpochMs: number,
  ): Promise<{ reports: CrashReport[]; maxEpochMs: number | null }> {
    const conn = this.requireConnection(c);
    return this.ipsScanner.pollCrashes(conn, sinceEpochMs);
  }

  async pollSystemEvents(
    c: TConn,
    sinceEpochMs: number,
    _trackedPackages: ReadonlySet<string>,
    _lastKnownPage: string | null,
    envBaseline: EnvBaseline,
  ): Promise<DeviceEventBatch> {
    const conn = this.requireConnection(c);
    const { reports: watchdogs, maxEpochMs } = await this.ipsScanner.pollWatchdogs(
      conn,
      sinceEpochMs,
    );
    return {
      events: [],
      anrs: [],
      watchdogs,
      maxEpochMs,
      updatedEnv: envBaseline,
      discoveredPackages: [],
    };
  }
}
