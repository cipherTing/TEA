import { createScopedTimeout } from "../abort.js";
import { foregroundField, type TreeCaptureResult } from "../device/types.js";
import { TeaError } from "../errors.js";
import { MAX_WAIT_TIMEOUT_MS } from "../protocol/index.js";
import type { RpcArgs } from "../protocol/method-specs.js";
import type { TreeWait } from "../session/tree-reads.js";
import { parseCompactTreeDimensions } from "../text.js";
import { formatDurationSec } from "../timeline.js";
import { recordCallOutcome } from "./dispatch.js";
import { readTree } from "./observe.js";
import type { TraceCallContext } from "./scope.js";
import { attachUiTreeWireMeta, type KernelContext } from "./types.js";

export async function executeWaitFor(
  ctx: KernelContext,
  method: TreeWait["method"],
  [step]: RpcArgs<TreeWait["method"]>,
) {
  const scope = ctx.activeScope;
  const session = ctx.requireSession();
  if (method === "waitForPage" && session.platform !== "android") {
    throw ctx.invalidArg(
      method,
      "tea.waitForPage() is only supported on Android. Use tea.waitFor(select, opts) or tea.isAccessibilityReady() on iOS.",
    );
  }
  const reads = session.treeReads;
  if (step.kind === "finish") {
    // A failed device read or a concurrent cancellation may already have settled this id.
    if (reads.active?.id === step.id && reads.active.method === method) {
      const finishErrorCode =
        step.outcome === "error"
          ? (step.errorCode ?? "command_failed")
          : step.outcome === "timedOut" && step.errorCode === "wait_timeout"
            ? "wait_timeout"
            : undefined;
      return reads.active.finish(step.outcome === "matched", finishErrorCode, step.errorMessage);
    }
    return { savedPath: null };
  }
  if (step.kind === "poll") {
    if (reads.active?.id !== step.id || reads.active.method !== method)
      throw ctx.invalidArg(method, `No matching active ${method}.`);
    return reads.active.poll();
  }
  if (reads.active) {
    throw ctx.invalidArg(
      method,
      `Another ${reads.active.method} is active. Combine conditions in one selector callback.`,
    );
  }
  ctx.markTouched();
  const hostEpochMs = Date.now();
  const effectiveTimeoutMs = Math.min(step.timeoutMs, MAX_WAIT_TIMEOUT_MS);
  const clampedFrom =
    step.requestedTimeoutMs !== undefined && step.requestedTimeoutMs > effectiveTimeoutMs
      ? step.requestedTimeoutMs
      : undefined;
  const clampWarning =
    clampedFrom !== undefined
      ? `${method} timeoutMs=${clampedFrom}ms exceeded max ${MAX_WAIT_TIMEOUT_MS}ms; clamped to ${MAX_WAIT_TIMEOUT_MS}ms.`
      : undefined;
  const effectiveDeadlineMs = Math.min(step.deadlineMs, hostEpochMs + MAX_WAIT_TIMEOUT_MS);
  const orderSeq = scope?.allocateOrderSeq() ?? 0;
  const traceCtx: TraceCallContext = {
    page: null,
    args: {
      timeoutMs: effectiveTimeoutMs,
      ...(clampedFrom !== undefined ? { requestedTimeoutMs: clampedFrom } : {}),
      ...(step.optional ? { optional: true } : {}),
    },
    ...(clampWarning !== undefined ? { actionWarning: clampWarning } : {}),
  };
  const controller = new AbortController();
  const parent = scope ? AbortSignal.any([scope.signal, controller.signal]) : controller.signal;
  let last: TreeCaptureResult | undefined;
  let polling = false;
  const wait: TreeWait = {
    method,
    id: step.id,
    deadlineMs: effectiveDeadlineMs,
    polls: 0,
    abort: (code, message) => finish(false, code, message),
    finish,
    poll,
  };
  // Reserve the entire logical wait before yielding to the device queue. Only
  // this call can release it, including when a worker exits between two polls.
  reads.active = wait;
  if (scope) scope.abortWait = wait.abort;
  return poll();

  function finish(matched: boolean, errorCode?: string, errorMessage?: string) {
    if (reads.active !== wait) return { savedPath: null };
    reads.active = null;
    if (scope) scope.abortWait = undefined;
    controller.abort();
    const durationMs = Math.max(0, Date.now() - hostEpochMs);
    const timedOut = !matched && (!errorCode || errorCode === "wait_timeout");
    const status = errorCode ? `error ${errorCode}` : matched ? "matched" : "timed out";
    let savedPath: string | null = null;
    if (last) {
      traceCtx.page = session.observePage(last.page);
      const saved = session.runDir.saveTree(last.tree, "uitree");
      traceCtx.tree = saved.runRelPath;
      savedPath = saved.relPath;
    }
    let resolvedErrorMessage = errorMessage;
    if (errorCode === "wait_timeout" && !resolvedErrorMessage) {
      const clampedPart = clampedFrom !== undefined ? ` (clamped from ${clampedFrom}ms)` : "";
      const fgKey = session.platform === "android" ? "page" : "app";
      const fgVal = last?.page || null;
      const fgPart = fgVal ? `, ${fgKey}=${fgVal}` : "";
      const pathPart = savedPath ? `, savedPath=${savedPath}` : "";
      resolvedErrorMessage = `${method} timed out after ${effectiveTimeoutMs}ms${clampedPart} (polls=${wait.polls}${fgPart}${pathPart})`;
    }
    traceCtx.result = { polls: wait.polls, matched, timedOut };
    traceCtx.callSummary = `${status} (polls=${wait.polls})${errorCode ? ` ${formatDurationSec(durationMs)}` : ""}`;
    recordCallOutcome({
      scope,
      boundSession: session,
      method,
      args: [],
      traceCtx,
      hostEpochMs,
      orderSeq,
      durationMs,
      ok: !errorCode,
      errorCode,
      errorMsg: resolvedErrorMessage,
    });
    return {
      savedPath,
      ...(resolvedErrorMessage !== undefined ? { errorMessage: resolvedErrorMessage } : {}),
    };
  }

  async function poll() {
    if (polling) throw ctx.invalidArg(method, `A ${method} read is already pending.`);
    const remaining = wait.deadlineMs - Date.now();
    if (remaining <= 0) return null;
    polling = true;
    using budget = createScopedTimeout(remaining, parent);
    try {
      return await ctx.serializeSession(
        session,
        async () => {
          const delay = await reads.beforeRead(ctx.uiTreeMinIntervalMs, budget.signal, wait);
          if (delay === null || budget.signal.aborted || Date.now() >= wait.deadlineMs) return null;
          // Android needs an independent Activity read. On iOS only use the bundled app.
          const capture = await ctx.wrapDeviceCall(method, () =>
            reads.attempt(
              () =>
                session.platform === "android"
                  ? readTree(session, false)
                  : session.provider.tree(session.connection, false),
              wait,
            ),
          );
          if (budget.signal.aborted || reads.active !== wait || Date.now() >= wait.deadlineMs)
            return null;
          const dims = parseCompactTreeDimensions(capture.tree);
          if (dims) session.recordGeometry(dims.width, dims.height);
          last = capture;
          return attachUiTreeWireMeta(
            {
              ...foregroundField(session.platform, capture.page || null),
              tree: capture.tree,
            },
            { platform: session.platform },
          );
        },
        traceCtx,
        budget.signal,
      );
    } catch (err) {
      if (parent.aborted || session.closed) {
        // The run owner supplies the cancellation/timeout reason during flush.
        throw TeaError.cancelled("Operation cancelled because the run or session ended.");
      }
      if (budget.timedOut() || Date.now() >= wait.deadlineMs) return null;
      const code =
        err && typeof err === "object" && "code" in err && typeof err.code === "string"
          ? err.code
          : "command_failed";
      finish(false, code, err instanceof Error ? err.message : String(err));
      throw err;
    } finally {
      polling = false;
    }
  }
}
