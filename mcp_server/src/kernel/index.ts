import { isIosPlatform } from "../device/types.js";
import { TeaError } from "../errors.js";
import { errorDetail } from "../failure.js";
import { formatZodError } from "../protocol/format-error.js";
import { getMethodSpec, type RpcCall } from "../protocol/method-specs.js";
import type { Session } from "../session.js";
import { executeClick, executePressKey, executeSetClipboard, executeTypeText } from "./actions.js";
import {
  finalizeRun as finalizeRunImpl,
  flushInFlightAsAborted as flushInFlightAsAbortedImpl,
  isTreeWaitMethod,
  recordCallOutcome,
} from "./dispatch.js";
import { executeDirectionalOrExplicitGesture, executeDrag } from "./gestures.js";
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
import { KernelRunScope, type TraceCallContext } from "./scope.js";
import { executeWaitFor } from "./wait-for.js";
import {
  type ActionResult,
  DEFAULT_UI_TREE_MIN_INTERVAL_MS,
  extractLeadingBracketCode,
  type KernelActionSpec,
  type KernelContext,
  type KernelHostPort,
  sanitizeTraceValue,
} from "./types.js";

export {
  extractExpandedWindows,
  formatDelaySec,
  readUiTreeWireMeta,
  sanitizeTraceValue,
} from "./types.js";
export { KernelRunScope };

export class TeaKernel implements KernelContext {
  readonly host: KernelHostPort;
  activeScope: KernelRunScope | null = null;
  uiTreeMinIntervalMs: number;

  constructor(host: KernelHostPort, opts?: { uiTreeMinIntervalMs?: number }) {
    this.host = host;
    this.uiTreeMinIntervalMs = opts?.uiTreeMinIntervalMs ?? DEFAULT_UI_TREE_MIN_INTERVAL_MS;
  }

  beginRun(
    runCodeId: number | null = null,
    externalSignal?: AbortSignal,
    runDeadlineHostMs: number | null = null,
  ): KernelRunScope {
    const active = this.host.sessions.getActive();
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
    scope.abortWait?.("cancelled", "Run ended during a tree wait.");
    scope.ended = true;
    if (scope.inFlightCalls.size)
      scope.abort(TeaError.cancelled("Run finished with pending operations."));
    if (this.activeScope === scope) {
      this.activeScope = null;
    }
    const boundSession = scope.session;
    if (boundSession && boundSession.activeRunCodeId === scope.runCodeId) {
      boundSession.activeRunCodeId = null;
    }
  }

  requireSession(): Session {
    return this.host.sessions.requireActive();
  }

  markTouched(): void {
    if (this.activeScope) {
      this.activeScope.touchedDevice = true;
    }
  }

  kernelError(
    devErr: TeaError,
    opName: string,
    targetHint?: string,
    opts?: { includeInvisible?: boolean },
  ): Error {
    const err = new Error(
      errorDetail(devErr, opName, targetHint, {
        visionConfigured: this.host.hasJevService(),
        ...(opts?.includeInvisible !== undefined
          ? { includeInvisible: opts.includeInvisible }
          : {}),
      }),
    ) as Error & { code?: string };
    err.code = devErr.code ?? devErr.kind;
    return err;
  }

  invalidArg(opName: string, message: string): Error {
    return this.kernelError(TeaError.failure("invalid_argument", message), opName);
  }

  private assertDispatchable(session: Session | null, scope = this.activeScope): void {
    const { sessions } = this.host;
    if (
      sessions.transitioning ||
      session !== sessions.getActive() ||
      scope?.ended ||
      scope?.isCancelled()
    ) {
      throw TeaError.cancelled("Run or session is no longer active.");
    }
  }

  serializeSession<T>(
    session: Session,
    fn: () => Promise<T>,
    traceCtx?: TraceCallContext,
    signal = this.activeScope?.signal,
  ): Promise<T> {
    const enqueuedAt = Date.now();
    const scope = this.activeScope;
    return session.serialize(() => {
      // Pending RPCs may outlive the worker's reply. Check again at the device queue.
      this.assertDispatchable(session, scope);
      const execStarted = Date.now();
      if (traceCtx && traceCtx.execStartedAtMs === undefined) {
        traceCtx.execStartedAtMs = execStarted;
        const waitMs = execStarted - enqueuedAt;
        if (waitMs > 0) traceCtx.queueWaitMs = waitMs;
      }
      return fn();
    }, signal);
  }

  async wrapDeviceCall<T>(
    opName: string,
    fn: () => Promise<T>,
    opts?: {
      targetHint?: string;
      includeInvisible?: boolean;
      defaultError?: (msg: string) => TeaError;
      onError?: (devErr: TeaError) => void;
    },
  ): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      const devErr =
        err instanceof TeaError
          ? err
          : (opts?.defaultError ?? TeaError.command)(
              err instanceof Error ? err.message : String(err),
            );
      opts?.onError?.(devErr);
      throw this.kernelError(devErr, opName, opts?.targetHint, {
        ...(opts?.includeInvisible !== undefined
          ? { includeInvisible: opts.includeInvisible }
          : {}),
      });
    }
  }

  async ensureDisplayGeometry(session: Session): Promise<{ width: number; height: number }> {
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
    throw TeaError.failure(
      "display_metrics_unavailable",
      "Display dimensions are unavailable; ensure the screen is active or call tea.uiTree() / tea.screenshot() first.",
    );
  }

  async runAction(
    session: Session,
    opName: string,
    actionLabel: string,
    action: KernelActionSpec,
    targetHint?: string,
    traceCtx?: TraceCallContext,
  ): Promise<ActionResult> {
    this.assertDispatchable(session);
    if (traceCtx) traceCtx.actionLabel = actionLabel;

    return this.wrapDeviceCall(
      opName,
      async () => {
        let rawResult: string;
        switch (action.kind) {
          case "device":
            rawResult = await session.provider.perform(session.connection, action.op, action.body);
            break;
          case "set_clipboard":
            rawResult = await session.provider.setClipboard(session.connection, action.text);
            break;
          case "press_key":
            rawResult = await session.provider.pressKey(
              session.connection,
              action.key,
              action.count,
            );
            break;
          case "launch": {
            const launchStartedAtMs = Date.now();
            if (!isIosPlatform(session.platform)) {
              session.trackPackage(action.appId);
            }
            const started = await session.provider.launch(
              session.connection,
              action.appId,
              action.entry,
            );
            if (isIosPlatform(session.platform)) {
              session.recordAppLaunch(started || action.appId, launchStartedAtMs);
            }
            rawResult = `launched: ${started}`;
            break;
          }
          case "stop":
            await session.provider.stop(session.connection, action.appId);
            if (isIosPlatform(session.platform)) {
              session.clearReadinessWait(action.appId);
            }
            rawResult = `stopped: ${action.appId}`;
            break;
          case "open_url": {
            const opened = await session.provider.openUrl(session.connection, action.url);
            rawResult = `opened: ${opened}`;
            break;
          }
        }

        if (action.kind !== "set_clipboard") {
          session.treeReads.actionSucceeded();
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
            // Non-JSON response body ignored
          }
        } else if (trimmed.length > 0) {
          detail = trimmed;
        }

        if (traceCtx && warning !== undefined) {
          traceCtx.actionWarning = warning;
        }

        return {
          dispatched: true as const,
          ...(detail !== undefined ? { detail } : {}),
          ...(warning !== undefined ? { warning } : {}),
        };
      },
      {
        targetHint,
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
    opts?: { timedOut?: boolean; cancelled?: boolean; timeoutMs?: number },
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

  invoke(method: string, args: readonly unknown[]): Promise<unknown> {
    return this.invokeWithTrace(method, args);
  }

  private invocationError(rawErr: unknown, method: string): unknown {
    return rawErr instanceof TeaError && !rawErr.message.startsWith("[")
      ? this.kernelError(rawErr, method)
      : rawErr;
  }

  private async invokeWithTrace(
    method: string,
    args: readonly unknown[],
    traceCtxOverride?: TraceCallContext,
  ): Promise<unknown> {
    const scope = this.activeScope;
    // Internal phases share the logical wait record allocated at its first read.
    if (isTreeWaitMethod(method)) {
      try {
        if (scope) this.assertDispatchable(scope.session, scope);
        return await this.dispatch(method, args, {});
      } catch (rawErr) {
        throw this.invocationError(rawErr, method);
      }
    }
    if (scope) this.assertDispatchable(scope.session, scope);
    const spec = getMethodSpec(method);
    const started = Date.now();
    const orderSeq = scope ? scope.allocateOrderSeq() : 0;
    const boundSession = scope ? scope.session : this.host.sessions.getActive();
    const traceCtx: TraceCallContext = traceCtxOverride ?? {};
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
      // Centralize default traceCtx.result recording once instead of repeating in every action handler.
      if (
        traceCtx.result === undefined &&
        result !== undefined &&
        spec?.name !== "getCapabilities"
      ) {
        traceCtx.result = sanitizeTraceValue(result);
      }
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
      const err = this.invocationError(rawErr, method);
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
  ): Promise<unknown> {
    const spec = getMethodSpec(method);
    if (!spec) {
      throw new Error(`Unknown tea method: ${method}`);
    }
    const schema =
      "iosArgsSchema" in spec && isIosPlatform(this.host.sessions.getActive()?.platform)
        ? spec.iosArgsSchema
        : spec.argsSchema;
    const parsed = schema.safeParse(args);
    if (!parsed.success) {
      const issues = parsed.error.issues;
      if (method === "pressKey" && issues.some((i) => i.path[0] === 0)) {
        const session = this.host.sessions.getActive();
        if (session) {
          const keys = session.provider.capabilities().supportedKeys;
          throw this.invalidArg(
            method,
            `Invalid key ${JSON.stringify(args[0])}. Supported keys on ${session.platform}: ${keys.join(", ") || "(none)"}.`,
          );
        }
      }
      const detail = formatZodError(args, parsed.error, method);
      if (
        method === "waitTransient" &&
        issues.every(
          (i) =>
            (i.path[1] === "matchText" || i.path[1] === "matchMode") &&
            (i.code === "custom" || i.code === "invalid_value") &&
            typeof (args[0] as Record<string, unknown>)[i.path[1]] === "string",
        )
      )
        throw TeaError.failure("invalid_selector", detail);
      throw this.invalidArg(method, detail);
    }
    // The selected registry entry determines both the discriminant and its tuple.
    const call = { name: spec.name, args: parsed.data } as RpcCall;
    switch (call.name) {
      case "getCapabilities":
        return executeGetCapabilities(this, traceCtx);
      case "listApps":
        return executeListApps(this, call.args, traceCtx);
      case "openApp":
        return executeOpenApp(this, call.args, traceCtx);
      case "closeApp":
        return executeCloseApp(this, call.args, traceCtx);
      case "openUrl":
        return executeOpenUrl(this, call.args, traceCtx);
      case "isAccessibilityReady":
        return executeIsAccessibilityReady(this, call.args, traceCtx);
      case "uiTree":
        return executeUiTree(this, call.args, traceCtx);
      case "waitFor":
      case "waitForPage":
        return executeWaitFor(this, call.name, call.args);
      case "screenshot":
        return executeScreenshot(this, traceCtx);
      case "click":
        return executeClick(this, call.args, traceCtx);
      case "typeText":
        return executeTypeText(this, call.args, traceCtx);
      case "setClipboard":
        return executeSetClipboard(this, call.args, traceCtx);
      case "scroll":
        return executeDirectionalOrExplicitGesture(this, "scroll", call.args, traceCtx);
      case "swipe":
        return executeDirectionalOrExplicitGesture(this, "swipe", call.args, traceCtx);
      case "drag":
        return executeDrag(this, call.args, traceCtx);
      case "pressKey":
        return executePressKey(this, call.args, traceCtx);
      case "fastFindByImage":
        return executeFastFindByImage(this, call.args, traceCtx);
      case "waitTransient":
        return executeWaitTransient(this, call.args, traceCtx);
      case "sleep":
        return executeSleep(this, call.args, traceCtx);
      case "map.overview":
        return executeMapOverview(this, call.args, traceCtx);
      case "map.inspect":
        return executeMapInspect(this, call.args, traceCtx);
      case "map.route":
        return executeMapRoute(this, call.args, traceCtx);
    }
  }

  // Routed through invokeWithTrace for unified scope, error, and trace handling.
  uiTree(rawOpts?: unknown, traceCtx?: TraceCallContext) {
    return this.invokeWithTrace("uiTree", [rawOpts], traceCtx);
  }
  isAccessibilityReady(args: readonly unknown[], traceCtx?: TraceCallContext) {
    return this.invokeWithTrace("isAccessibilityReady", args, traceCtx);
  }
}
