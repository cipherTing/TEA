import { createScopedTimeout } from "../abort.js";
import { foregroundField } from "../device/types.js";
import { normalizeFailureCode } from "../errors.js";
import { describeCriteria, extractSelector } from "../params.js";
import { getMethodSpec } from "../protocol/method-specs.js";
import type { MethodTraceEntry } from "../run-dir.js";
import type { Session } from "../session.js";
import { formatDurationSec, mergeAndDedupe } from "../timeline.js";
import type { KernelRunScope, TraceCallContext } from "./scope.js";
import { formatUiTreeThrottleDelay, sanitizeTraceValue } from "./types.js";

const FINALIZE_TIMEOUT_MS = 5_000;

const RAW_SELECTOR_LABELS: ReadonlyArray<readonly [string, string]> = [
  ["matchText", "text"],
  ["matchLabel", "label"],
  ["matchType", "type"],
  ["matchId", "id"],
  ["anchorText", "anchor"],
];

function describeRawSelectorFallback(rec: Record<string, unknown>): string {
  try {
    const desc = describeCriteria(extractSelector(rec));
    if (desc) return desc;
  } catch {
    // Fall back to direct formatting when one selector field has an invalid type.
  }
  const parts: string[] = [];
  for (const [key, label] of RAW_SELECTOR_LABELS) {
    const val = rec[key];
    if (val !== undefined) {
      parts.push(`${label}=${typeof val === "string" ? JSON.stringify(val) : String(val)}`);
    }
  }
  if (rec.matchIndex !== undefined) parts.push(`index=${String(rec.matchIndex)}`);
  if (rec.matchMode !== undefined && rec.matchMode !== "contains") {
    parts.push(`mode=${String(rec.matchMode)}`);
  }
  return parts.join(", ");
}

function formatFallbackOffset(rawOffset: unknown): string | null {
  if (rawOffset === undefined) return null;
  if (Array.isArray(rawOffset) && rawOffset.length === 2) {
    return `offset=[${String(rawOffset[0])},${String(rawOffset[1])}]`;
  }
  return `offset=${String(rawOffset)}`;
}

function formatTargetFallback(target: unknown): string {
  if (typeof target === "string") return JSON.stringify(target);
  if (Array.isArray(target) && target.length === 2) {
    return `${String(target[0])},${String(target[1])}`;
  }
  if (target && typeof target === "object") {
    const desc = describeRawSelectorFallback(target as Record<string, unknown>);
    if (desc) return desc;
  }
  return "?";
}

function buildFallbackActionLabel(method: string, args: readonly unknown[]): string {
  const first = args[0];
  const second = args[1];

  if (method === "click") {
    const opts =
      second && typeof second === "object" && !Array.isArray(second)
        ? (second as Record<string, unknown>)
        : null;
    const isLongPress = opts?.longPress === true;
    const actionName = isLongPress ? "longPress" : "click";
    const offsetDesc = opts ? formatFallbackOffset(opts.offset) : null;
    const offsetSuffix = offsetDesc ? `, ${offsetDesc}` : "";
    if (typeof first === "string") {
      return `${actionName}(${JSON.stringify(first)}${offsetSuffix})`;
    }
    if (Array.isArray(first) && first.length === 2) {
      return `${actionName}(${String(first[0])}, ${String(first[1])})`;
    }
    if (first && typeof first === "object") {
      const selectorDesc = describeRawSelectorFallback(first as Record<string, unknown>);
      if (selectorDesc) return `${actionName}(${selectorDesc}${offsetSuffix})`;
    }
    return `${actionName}()`;
  }
  if (method === "drag") {
    return `drag(${formatTargetFallback(first)}->${formatTargetFallback(second)})`;
  }
  if (method === "typeText" || method === "setClipboard" || method === "openUrl") {
    return typeof first === "string" ? `${method}(${JSON.stringify(first)})` : `${method}()`;
  }
  if (method === "openApp" || method === "closeApp") {
    return typeof first === "string" ? `${method}(${first})` : `${method}()`;
  }
  if (method === "pressKey") {
    const countVal =
      second && typeof second === "object" && !Array.isArray(second)
        ? (second as Record<string, unknown>).count
        : undefined;
    const count =
      typeof countVal === "number" && Number.isInteger(countVal) && countVal > 1
        ? `, count=${String(countVal)}`
        : "";
    return typeof first === "string" ? `${method}(${first}${count})` : `${method}()`;
  }
  if (method === "swipe" || method === "scroll") {
    if (first && typeof first === "object" && !Array.isArray(first)) {
      const rec = first as Record<string, unknown>;
      if (typeof rec.direction === "string") {
        if (typeof rec.within === "string") {
          return `${method}(${rec.direction}, within=${JSON.stringify(rec.within)})`;
        }
        if (rec.within && typeof rec.within === "object" && !Array.isArray(rec.within)) {
          const withinSelector = describeRawSelectorFallback(rec.within as Record<string, unknown>);
          if (withinSelector) return `${method}(${rec.direction}, within=${withinSelector})`;
        }
        return `${method}(${rec.direction})`;
      }
      if (
        Array.isArray(rec.from) &&
        rec.from.length === 2 &&
        Array.isArray(rec.to) &&
        rec.to.length === 2
      ) {
        return `${method}(${String(rec.from[0])},${String(rec.from[1])}->${String(rec.to[0])},${String(rec.to[1])})`;
      }
    }
    return `${method}()`;
  }
  return `${method}()`;
}

function appendMethodTrace(
  session: Session | null,
  scope: KernelRunScope | null,
  entry: MethodTraceEntry,
): void {
  if (!session || session.closed) return;
  if (scope?.ended) return;
  const runCodeId = scope ? scope.runCodeId : session.activeRunCodeId;
  session.runDir.appendTrace({
    ...entry,
    ...(runCodeId !== null ? { run_code_id: runCodeId } : {}),
  });
}

export function recordCallOutcome(opts: {
  scope: KernelRunScope | null;
  boundSession: Session | null;
  method: string;
  args: readonly unknown[];
  traceCtx: TraceCallContext;
  hostEpochMs: number;
  orderSeq: number;
  durationMs: number;
  ok: boolean;
  errorCode?: string;
  errorMsg?: string;
}): void {
  const {
    scope,
    boundSession,
    method,
    args,
    traceCtx,
    hostEpochMs,
    orderSeq,
    durationMs,
    ok,
    errorCode,
    errorMsg,
  } = opts;
  const spec = getMethodSpec(method);
  const traceType = spec?.traceType ?? "action";

  if (boundSession && !boundSession.closed) {
    appendMethodTrace(boundSession, scope, {
      type: traceType,
      op: method,
      args:
        traceCtx.args !== undefined
          ? traceCtx.args
          : sanitizeTraceValue(args.length <= 1 ? (args[0] ?? {}) : args),
      ...foregroundField(
        boundSession.platform,
        traceCtx.page !== undefined ? traceCtx.page : boundSession.currentPage,
      ),
      ok,
      duration_ms: durationMs,
      ...(traceCtx.shot ? { shot: traceCtx.shot } : {}),
      ...(traceCtx.tree ? { tree: traceCtx.tree } : {}),
      ...(traceCtx.delayedMs && traceCtx.delayedMs > 0 ? { delayed_ms: traceCtx.delayedMs } : {}),
      ...(traceCtx.queueWaitMs && traceCtx.queueWaitMs > 0
        ? { queue_wait_ms: traceCtx.queueWaitMs }
        : {}),
      ...(ok && traceCtx.actionWarning !== undefined ? { warning: traceCtx.actionWarning } : {}),
      ...(ok && traceCtx.result !== undefined ? { result: traceCtx.result } : {}),
      ...(!ok && errorCode ? { error_code: errorCode } : {}),
      ...(!ok && errorMsg !== undefined ? { error_msg: errorMsg } : {}),
    });
  }

  if (!scope || !spec || spec.category === "excluded") return;

  if (spec.category === "action") {
    const label = traceCtx.actionLabel ?? buildFallbackActionLabel(method, args);
    if (ok) {
      scope.calls.push({
        kind: "action",
        hostEpochMs,
        orderSeq,
        label,
        ok: true,
        ...(traceCtx.actionWarning !== undefined ? { warning: traceCtx.actionWarning } : {}),
        durationMs,
      });
    } else {
      scope.calls.push({
        kind: "action",
        hostEpochMs,
        orderSeq,
        label,
        ok: false,
        errorCode: normalizeFailureCode(errorCode ?? "command_failed"),
        durationMs,
      });
    }
    return;
  }

  const delaySuffix =
    !ok && traceCtx.delayedMs && traceCtx.delayedMs > 0
      ? ` (${formatUiTreeThrottleDelay(traceCtx.delayedMs)})`
      : "";
  scope.calls.push({
    kind: "call",
    hostEpochMs,
    orderSeq,
    op: spec.name,
    detail: ok
      ? (traceCtx.callSummary ?? "ok")
      : `error ${errorCode ?? "command_failed"} ${formatDurationSec(durationMs)}${delaySuffix}`,
    durationMs,
    ...(ok && traceCtx.readinessTiming !== undefined
      ? { readinessTiming: traceCtx.readinessTiming }
      : {}),
  });
}

export function flushInFlightAsAborted(
  scope: KernelRunScope,
  errorCode = "timeout",
  errorMsg = "Run aborted while operation was in flight.",
): void {
  if (scope.ended || scope.inFlightCalls.size === 0) return;
  const now = Date.now();
  const pending = [...scope.inFlightCalls.values()];
  scope.inFlightCalls.clear();
  for (const rec of pending) {
    recordCallOutcome({
      scope,
      boundSession: rec.boundSession,
      method: rec.method,
      args: rec.args,
      traceCtx: rec.traceCtx,
      hostEpochMs: rec.hostEpochMs,
      orderSeq: rec.orderSeq,
      durationMs: Math.max(0, now - (rec.traceCtx.execStartedAtMs ?? rec.hostEpochMs)),
      ok: false,
      errorCode,
      errorMsg,
    });
  }
}

export async function finalizeRun(
  scope: KernelRunScope,
  opts?: { timedOut?: boolean; cancelled?: boolean; timeoutMs?: number },
): Promise<void> {
  const session = scope.session;
  if (!session || session.closed) return;

  const collect = (): void => {
    const { events: rawSince } = session.timeline.since(scope.startCursor);
    const { events } = mergeAndDedupe(rawSince, session.currentPage, session.observedPages);
    scope.collectCriticalFrom(events);
    scope.deviceEvents = events;
  };

  if (!scope.touchedDevice) {
    if (!opts?.cancelled && !scope.externalCancelSignal?.aborted) {
      session.drainPassiveEvents(scope.runCodeId);
    }
    collect();
    return;
  }

  if (opts?.cancelled || scope.externalCancelSignal?.aborted) {
    collect();
    return;
  }

  // Bound finalizeRun with createScopedTimeout so a wedged device op or
  // pollCrashes can NEVER deadlock ReplManager.runChain (P0-4).
  const timeoutBudget = createScopedTimeout(
    opts?.timeoutMs ?? FINALIZE_TIMEOUT_MS,
    scope.externalCancelSignal,
  );
  const skipUiSignals = Boolean(opts?.timedOut);
  try {
    await session.serialize(async () => {
      if (session.closed || timeoutBudget.signal.aborted) return;
      try {
        await session.pollDeviceEvents(session.currentPage, scope.runCodeId, { skipUiSignals });
      } catch (err) {
        if (!timeoutBudget.signal.aborted && !session.closed) {
          session.recordPollWarning("finalizeRun.pollDeviceEvents", err);
        }
      }
      collect();
    }, timeoutBudget.signal);
  } catch (err) {
    if (!timeoutBudget.signal.aborted && !session.closed) {
      session.recordPollWarning("finalizeRun", err);
    }
    collect();
  } finally {
    timeoutBudget.dispose();
  }
}
