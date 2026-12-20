import {
  DeviceError,
  isIosPlatform,
} from "../device/types.js";
import { errorDetail } from "../failure.js";
import type { TeaServer } from "../server.js";
import type { Session } from "../session.js";
import {
  executeClick,
  executePressKey,
  executeSetClipboard,
  executeTypeText,
} from "./actions.js";
import {
  executeDirectionalOrExplicitGesture,
  executeDrag,
} from "./gestures.js";
import {
  finalizeRun as finalizeRunImpl,
  flushInFlightAsAborted as flushInFlightAsAbortedImpl,
  recordCallOutcome,
} from "./dispatch.js";
import {
  executeCloseApp,
  executeGetCapabilities,
  executeIsAccessibilityReady,
  executeListApps,
  executeOpenApp,
  executeOpenUrl,
  executeSleep,
} from "./lifecycle.js";
import { executeMapInspect, executeMapOverview, executeMapRoute } from "./map.js";
import {
  executeFastFindByImage,
  executeScreenshot,
  executeUiTree,
  executeWaitTransient,
} from "./observe.js";
import { KernelRunScope } from "./scope.js";
import {
  ActionResult,
  DEFAULT_UI_TREE_MIN_INTERVAL_MS,
  KernelActionSpec,
  KernelContext,
  ScreenshotHandle,
  TraceCallContext,
  extractLeadingBracketCode,
} from "./types.js";

export { KernelRunScope } from "./scope.js";
export {
  DEFAULT_UI_TREE_MIN_INTERVAL_MS,
  TEA_METHOD_NAMES,
  attachUiTreeWireMeta,
  extractExpandedWindows,
  formatDelaySec,
  formatUiTreeThrottleDelay,
  readUiTreeWireMeta,
  sanitizeTraceValue,
  type ExpandedWindowSummary,
  type InFlightCallRecord,
  type RunCallRecord,
  type ScreenshotHandle,
  type TraceCallContext,
  type UiTreeWireMeta,
} from "./types.js";

export class TeaKernel implements KernelContext {
  readonly server: TeaServer;
  activeScope: KernelRunScope | null = null;
  uiTreeMinIntervalMs: number;

  constructor(server: TeaServer, opts?: { uiTreeMinIntervalMs?: number }) {
    this.server = server;
    this.uiTreeMinIntervalMs = opts?.uiTreeMinIntervalMs ?? DEFAULT_UI_TREE_MIN_INTERVAL_MS;
  }

  beginRun(
    runCodeId: number | null = null,
    externalSignal?: AbortSignal,
    runDeadlineHostMs: number | null = null,
  ): KernelRunScope {
    const active = this.server.sessions.getActive();
    const boundSession = active && !active.closed ? active : null;
    const resolvedRunCodeId = boundSession ? runCodeId : null;
    const scope = new KernelRunScope({
      runStartHostMs: Date.now(),
      runDeadlineHostMs,
      startCursor: boundSession ? boundSession.timeline.latestSeq() : 0,
      runCodeId: resolvedRunCodeId,
      session: boundSession,
      externalSignal,
    });
    if (boundSession) {
      boundSession.activeRunCodeId = resolvedRunCodeId;
    }
    this.activeScope = scope;
    return scope;
  }

  endRun(scope: KernelRunScope): void {
    scope.ended = true;
    if (this.activeScope === scope) {
      this.activeScope = null;
    }
    const boundSession = scope.session;
    if (boundSession && boundSession.activeRunCodeId === scope.runCodeId) {
      boundSession.activeRunCodeId = null;
    }
  }

  requireSession(): Session {
    return this.server.sessions.requireActive();
  }

  markTouched(): void {
    if (this.activeScope) {
      this.activeScope.touchedDevice = true;
    }
  }

  kernelError(
    devErr: DeviceError,
    opName: string,
    selectorNote?: string,
    opts?: { includeInvisible?: boolean },
  ): Error {
    const err = new Error(
      errorDetail(devErr, opName, selectorNote, {
        visionConfigured: this.server.hasJevService(),
        ...(opts?.includeInvisible !== undefined ? { includeInvisible: opts.includeInvisible } : {}),
      }),
    ) as Error & { code?: string };
    err.code = devErr.code ?? devErr.kind;
    return err;
  }

  invalidArg(opName: string, message: string): Error {
    return this.kernelError(DeviceError.failure("invalid_argument", message), opName);
  }

  serializeSession<T>(
    session: Session,
    fn: () => Promise<T>,
    traceCtx?: TraceCallContext,
  ): Promise<T> {
    const enqueuedAt = Date.now();
    return session.serialize(() => {
      const execStarted = Date.now();
      if (traceCtx && traceCtx.execStartedAtMs === undefined) {
        traceCtx.execStartedAtMs = execStarted;
        const waitMs = execStarted - enqueuedAt;
        if (waitMs > 0) traceCtx.queueWaitMs = waitMs;
      }
      return fn();
    }, this.activeScope?.signal);
  }

  async wrapDeviceCall<T>(
    opName: string,
    fn: () => Promise<T>,
    opts?: {
      selectorNote?: string;
      includeInvisible?: boolean;
      defaultError?: (msg: string) => DeviceError;
      onError?: (devErr: DeviceError) => void;
    },
  ): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      const devErr =
        err instanceof DeviceError
          ? err
          : (opts?.defaultError ?? DeviceError.command)(
              err instanceof Error ? err.message : String(err),
            );
      opts?.onError?.(devErr);
      throw this.kernelError(devErr, opName, opts?.selectorNote, {
        ...(opts?.includeInvisible !== undefined ? { includeInvisible: opts.includeInvisible } : {}),
      });
    }
  }

  async ensureDisplayGeometry(
    session: Session,
  ): Promise<{ width: number; height: number }> {
    if (session.provider.displayMetrics) {
      const metrics = await session.provider.displayMetrics(session.connection);
      if (metrics && metrics.width > 0 && metrics.height > 0) {
        return { width: metrics.width, height: metrics.height };
      }
    }
    const cached = session.geometry;
    if (cached && cached.width > 0 && cached.height > 0) {
      return cached;
    }
    throw DeviceError.failure(
      "display_metrics_unavailable",
      "Display dimensions are unavailable; ensure the screen is active or call tea.uiTree() / tea.screenshot() first.",
    );
  }

  async runAction(
    session: Session,
    opName: string,
    actionLabel: string,
    action: KernelActionSpec,
    selectorNote?: string,
    traceCtx?: TraceCallContext,
    extraWarning?: string,
  ): Promise<ActionResult> {
    if (traceCtx) traceCtx.actionLabel = actionLabel;

    return this.wrapDeviceCall(
      opName,
      async () => {
        let rawResult: string;
        if (action.kind === "device") {
          rawResult = await session.provider.perform(session.connection, action.op, action.body);
        } else if (action.kind === "set_clipboard") {
          rawResult = await session.provider.setClipboard(session.connection, action.text);
        } else if (action.kind === "press_key") {
          rawResult = await session.provider.pressKey(session.connection, action.key, action.count);
        } else if (action.kind === "launch") {
          const launchStartedAtMs = Date.now();
          if (!isIosPlatform(session.platform)) {
            session.trackPackage(action.appId);
          }
          const started = await session.provider.launch(session.connection, action.appId, action.entry);
          if (isIosPlatform(session.platform)) {
            session.recordAppLaunch(started || action.appId, launchStartedAtMs);
          }
          rawResult = `launched: ${started}`;
        } else if (action.kind === "stop") {
          await session.provider.stop(session.connection, action.appId);
          if (isIosPlatform(session.platform)) {
            session.clearReadinessWait(action.appId);
          }
          rawResult = `stopped: ${action.appId}`;
        } else {
          const opened = await session.provider.openUrl(session.connection, action.url);
          rawResult = `opened: ${opened}`;
        }

        if (action.kind !== "set_clipboard") {
          session.lastUiTreeFinishedAtMs = null;
        }

        const trimmed = rawResult.trim();
        let detail: string | undefined;
        let warning: string | undefined;
        if (trimmed.startsWith("{")) {
          try {
            const parsed = JSON.parse(trimmed) as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              const rec = parsed as Record<string, unknown>;
              if (typeof rec.detail === "string" && rec.detail.trim().length > 0) {
                detail = rec.detail.trim();
              }
              if (typeof rec.warning === "string" && rec.warning.trim().length > 0) {
                warning = rec.warning.trim();
              }
            }
          } catch {
            // Ignore malformed JSON response body
          }
        } else if (trimmed.length > 0) {
          detail = trimmed;
        }

        const mergedWarnings = [extraWarning?.trim(), warning].filter(
          (w): w is string => typeof w === "string" && w.length > 0,
        );
        const finalWarning = mergedWarnings.length > 0 ? mergedWarnings.join(" | ") : undefined;
        if (traceCtx && finalWarning !== undefined) {
          traceCtx.actionWarning = finalWarning;
        }

        return {
          dispatched: true as const,
          ...(detail !== undefined ? { detail } : {}),
          ...(finalWarning !== undefined ? { warning: finalWarning } : {}),
        };
      },
      {
        selectorNote,
        onError: (devErr) => {
          if (devErr.code === "screen_geometry_changed") {
            session.clearGeometry();
          }
        },
      },
    );
  }

  finalizeRun(
    scope: KernelRunScope,
    opts?: { timedOut?: boolean; cancelled?: boolean },
  ): Promise<void> {
    return finalizeRunImpl(scope, opts);
  }

  flushInFlightAsAborted(
    scope: KernelRunScope,
    errorCode = "timeout",
    errorMsg = "Run aborted while operation was in flight.",
  ): void {
    flushInFlightAsAbortedImpl(scope, errorCode, errorMsg);
  }

  async invoke(method: string, args: readonly unknown[]): Promise<unknown> {
    const scope = this.activeScope;
    if (scope && (scope.ended || scope.aborted)) {
      throw DeviceError.timeout("Run already aborted.");
    }
    const started = Date.now();
    const orderSeq = scope ? scope.allocateOrderSeq() : 0;
    const boundSession = scope ? scope.session : this.server.sessions.getActive();
    const traceCtx: TraceCallContext = {};
    if (scope) {
      scope.inFlightCalls.set(orderSeq, {
        orderSeq,
        method,
        hostEpochMs: started,
        args,
        traceCtx,
        boundSession,
      });
    }
    try {
      const result = await this.dispatch(method, args, traceCtx);
      const shouldRecord = !scope || (scope.inFlightCalls.delete(orderSeq) && !scope.ended);
      if (shouldRecord) {
        const execStart = traceCtx.execStartedAtMs ?? started;
        recordCallOutcome({
          scope,
          boundSession,
          method,
          args,
          traceCtx,
          hostEpochMs: started,
          orderSeq,
          durationMs: Math.max(0, Date.now() - execStart),
          ok: true,
        });
      }
      return result;
    } catch (rawErr) {
      const err =
        rawErr instanceof DeviceError && !rawErr.message.startsWith("[")
          ? this.kernelError(rawErr, method)
          : rawErr;
      const errMsg = err instanceof Error ? err.message : String(err);
      const rawCode =
        err && typeof err === "object" && "code" in err && typeof err.code === "string"
          ? err.code
          : extractLeadingBracketCode(errMsg);
      const shouldRecord = !scope || (scope.inFlightCalls.delete(orderSeq) && !scope.ended);
      if (shouldRecord) {
        const execStart = traceCtx.execStartedAtMs ?? started;
        recordCallOutcome({
          scope,
          boundSession,
          method,
          args,
          traceCtx,
          hostEpochMs: started,
          orderSeq,
          durationMs: Math.max(0, Date.now() - execStart),
          ok: false,
          errorCode: rawCode,
          errorMsg: errMsg,
        });
      }
      throw err;
    }
  }

  private dispatch(
    method: string,
    args: readonly unknown[],
    traceCtx: TraceCallContext,
  ): Promise<unknown> | Record<string, unknown> {
    switch (method) {
      case "getCapabilities":
        return executeGetCapabilities(this, traceCtx);
      case "listApps":
        return executeListApps(this, args[0], traceCtx);
      case "openApp":
        return executeOpenApp(this, args[0], args[1], traceCtx);
      case "closeApp":
        return executeCloseApp(this, args[0], traceCtx);
      case "openUrl":
        return executeOpenUrl(this, args[0], traceCtx);
      case "isAccessibilityReady":
        return executeIsAccessibilityReady(this, args, traceCtx);
      case "uiTree":
        return executeUiTree(this, args[0], traceCtx);
      case "screenshot":
        return executeScreenshot(this, args[0], traceCtx);
      case "click":
        return executeClick(this, args[0], args[1], traceCtx);
      case "typeText":
        return executeTypeText(this, args[0], args[1], traceCtx);
      case "setClipboard":
        return executeSetClipboard(this, args[0], traceCtx);
      case "scroll":
        return executeDirectionalOrExplicitGesture(this, "scroll", args[0], traceCtx);
      case "swipe":
        return executeDirectionalOrExplicitGesture(this, "swipe", args[0], traceCtx);
      case "drag":
        return executeDrag(this, args[0], args[1], args[2], traceCtx);
      case "pressKey":
        return executePressKey(this, args[0], args[1], traceCtx);
      case "fastFindByImage":
        return executeFastFindByImage(this, args[0], args[1], args[2], traceCtx);
      case "waitTransient":
        return executeWaitTransient(this, args[0], traceCtx);
      case "sleep":
        return executeSleep(this, args[0], traceCtx);
      case "map.overview":
        return executeMapOverview(this, args[0], traceCtx);
      case "map.inspect":
        return executeMapInspect(this, args[0], traceCtx);
      case "map.route":
        return executeMapRoute(this, args[0], traceCtx);
      default:
        throw new Error(`Unknown tea method: ${method}`);
    }
  }

  // Convenience direct methods preserved for tests & internal callers.
  getCapabilities(traceCtx?: TraceCallContext) {
    return executeGetCapabilities(this, traceCtx);
  }
  listApps(rawOpts?: unknown, traceCtx?: TraceCallContext) {
    return executeListApps(this, rawOpts, traceCtx);
  }
  openApp(rawAppId: unknown, rawOpts?: unknown, traceCtx?: TraceCallContext) {
    return executeOpenApp(this, rawAppId, rawOpts, traceCtx);
  }
  closeApp(rawAppId: unknown, traceCtx?: TraceCallContext) {
    return executeCloseApp(this, rawAppId, traceCtx);
  }
  openUrl(rawUrl: unknown, traceCtx?: TraceCallContext) {
    return executeOpenUrl(this, rawUrl, traceCtx);
  }
  isAccessibilityReady(args: readonly unknown[], traceCtx?: TraceCallContext) {
    return executeIsAccessibilityReady(this, args, traceCtx);
  }
  uiTree(rawOpts?: unknown, traceCtx?: TraceCallContext) {
    return executeUiTree(this, rawOpts, traceCtx);
  }
  screenshot(rawOpts?: unknown, traceCtx?: TraceCallContext): Promise<ScreenshotHandle> {
    return executeScreenshot(this, rawOpts, traceCtx);
  }
  click(rawTarget: unknown, rawOpts?: unknown, traceCtx?: TraceCallContext) {
    return executeClick(this, rawTarget, rawOpts, traceCtx);
  }
  typeText(rawText: unknown, rawOpts?: unknown, traceCtx?: TraceCallContext) {
    return executeTypeText(this, rawText, rawOpts, traceCtx);
  }
  setClipboard(rawText: unknown, traceCtx?: TraceCallContext) {
    return executeSetClipboard(this, rawText, traceCtx);
  }
  scroll(rawOpts: unknown, traceCtx?: TraceCallContext) {
    return executeDirectionalOrExplicitGesture(this, "scroll", rawOpts, traceCtx);
  }
  swipe(rawOpts: unknown, traceCtx?: TraceCallContext) {
    return executeDirectionalOrExplicitGesture(this, "swipe", rawOpts, traceCtx);
  }
  drag(rawFrom: unknown, rawTo: unknown, rawOpts?: unknown, traceCtx?: TraceCallContext) {
    return executeDrag(this, rawFrom, rawTo, rawOpts, traceCtx);
  }
  pressKey(rawKey: unknown, rawOpts?: unknown, traceCtx?: TraceCallContext) {
    return executePressKey(this, rawKey, rawOpts, traceCtx);
  }
  fastFindByImage(
    rawArg1: unknown,
    rawArg2?: unknown,
    rawArg3?: unknown,
    traceCtx?: TraceCallContext,
  ) {
    return executeFastFindByImage(this, rawArg1, rawArg2, rawArg3, traceCtx);
  }
  waitTransient(rawOpts: unknown, traceCtx?: TraceCallContext) {
    return executeWaitTransient(this, rawOpts, traceCtx);
  }
  sleep(rawMs: unknown, traceCtx?: TraceCallContext) {
    return executeSleep(this, rawMs, traceCtx);
  }
  mapOverview(rawOpts?: unknown, traceCtx?: TraceCallContext) {
    return executeMapOverview(this, rawOpts, traceCtx);
  }
  mapInspect(rawOpts: unknown, traceCtx?: TraceCallContext) {
    return executeMapInspect(this, rawOpts, traceCtx);
  }
  mapRoute(rawOpts: unknown, traceCtx?: TraceCallContext) {
    return executeMapRoute(this, rawOpts, traceCtx);
  }
}
