import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { abortableSleep, createScopedTimeout } from "../abort.js";
import { foregroundField, type TreeCaptureOptions } from "../device/types.js";
import { TeaError } from "../errors.js";
import {
  formatZodError,
  parseOrThrow,
  ScreenshotOptionsSchema,
  UiTreeOptionsSchema,
  WaitForReadSchema,
  WaitTransientOptionsSchema,
} from "../protocol/index.js";
import type { Session } from "../session.js";
import { parseCompactTreeDimensions, portablePattern } from "../text.js";
import {
  type ResolvedShotInput,
  executeFastFindByImage as runFastFindByImage,
  type ScreenshotHandleLike,
} from "../vision.js";
import type { TraceCallContext } from "./scope.js";
import {
  attachUiTreeWireMeta,
  formatUiTreeThrottleDelay,
  type KernelContext,
  type ScreenshotHandle,
} from "./types.js";

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return abortableSleep(ms, signal, () =>
    TeaError.cancelled("Operation cancelled because the run or session ended."),
  );
}

function throwIfCancelled(signal: AbortSignal | undefined, closed: boolean): void {
  if (signal?.aborted || closed) {
    throw TeaError.cancelled("Operation cancelled because the run or session ended.");
  }
}

function mimeForFormat(format: string): string {
  const f = format.toLowerCase();
  if (f === "jpeg" || f === "jpg") return "image/jpeg";
  if (f === "webp") return "image/webp";
  return "image/png";
}

function summarizeSingleLocateResult(res: unknown, compactCoords = false): string {
  if (!res || typeof res !== "object") return "absent";
  const r = res as Record<string, unknown>;
  if (r.ok === false || r.refused === true) return "refused";
  if (r.present === true) {
    const c = r.center as { x?: number; y?: number } | undefined;
    if (c && typeof c.x === "number" && typeof c.y === "number") {
      return compactCoords ? `(${c.x},${c.y})` : `present (${c.x},${c.y})`;
    }
    return "present";
  }
  return "absent";
}

function summarizeFastFindForTimeline(output: unknown, mode: string): string {
  if (mode === "batch" && output && typeof output === "object" && !Array.isArray(output)) {
    return Object.entries(output as Record<string, unknown>)
      .map(([k, v]) => `${k}=${summarizeSingleLocateResult(v, true)}`)
      .join(", ");
  }
  return summarizeSingleLocateResult(output);
}

async function readTree(
  session: Session,
  system: boolean,
  opts: TreeCaptureOptions | undefined,
  waiting: boolean,
) {
  const { provider, connection } = session;
  const tree = opts ? provider.tree(connection, system, opts) : provider.tree(connection, system);
  if (!waiting && session.platform === "android") {
    // Both reads must settle before releasing the device queue, even on failure.
    const [capture, foreground] = await Promise.allSettled([tree, provider.page(connection)]);
    if (capture.status === "rejected") throw capture.reason;
    if (capture.value.page !== undefined) return capture.value;
    if (foreground.status === "rejected") throw foreground.reason;
    return { tree: capture.value.tree, page: foreground.value };
  }
  const capture = await tree;
  // A bundled foreground value (including null) belongs to the same capture.
  if (waiting || capture.page !== undefined) return capture;
  return { tree: capture.tree, page: await provider.page(connection) };
}

type WaitRead = ReturnType<typeof WaitForReadSchema.parse>;

export async function executeWaitForRead(
  ctx: KernelContext,
  args: unknown,
  traceCtx?: TraceCallContext,
) {
  const wait = WaitForReadSchema.safeParse(args);
  if (!wait.success) throw ctx.invalidArg("waitFor", formatZodError(args, wait.error, "waitFor"));
  const session = ctx.requireSession();
  ctx.markTouched();
  const { deadlineMs } = wait.data;
  const parent = ctx.activeScope?.signal;
  if (traceCtx) {
    traceCtx.page = null;
    traceCtx.args = { remainingMs: Math.max(0, deadlineMs - Date.now()) };
  }
  const expired = () => {
    if (traceCtx) {
      traceCtx.callSummary = "timed out";
      traceCtx.result = { timedOut: true };
    }
    return null;
  };
  throwIfCancelled(parent, session.closed);
  const remaining = deadlineMs - Date.now();
  if (remaining <= 0) return expired();
  using budget = createScopedTimeout(remaining, parent);
  try {
    const result = await captureTree(ctx, session, {}, traceCtx, budget.signal, wait.data);
    return result ?? expired();
  } catch (err) {
    throwIfCancelled(parent, session.closed);
    if (budget.timedOut()) return expired();
    throw err;
  }
}

export async function executeUiTree(
  ctx: KernelContext,
  rawOpts?: unknown,
  traceCtx?: TraceCallContext,
) {
  const session = ctx.requireSession();
  ctx.markTouched();
  let opts: ReturnType<typeof UiTreeOptionsSchema.parse>;
  try {
    opts = parseOrThrow(UiTreeOptionsSchema, rawOpts ?? {}, "uiTree");
  } catch (err) {
    throw err instanceof TeaError ? ctx.kernelError(err, "uiTree") : err;
  }
  return captureTree(ctx, session, opts, traceCtx, ctx.activeScope?.signal);
}

function captureTree(
  ctx: KernelContext,
  session: Session,
  opts: ReturnType<typeof UiTreeOptionsSchema.parse>,
  traceCtx: TraceCallContext | undefined,
  signal: AbortSignal | undefined,
  wait?: WaitRead,
) {
  const includeSystemUi = opts.includeSystemUi ?? false;
  const includeInvisible = opts.includeInvisible ?? false;
  const windows = opts.windows ? [...new Set(opts.windows)] : undefined;
  const treeOpts =
    includeInvisible || windows
      ? { ...(includeInvisible ? { includeInvisible } : {}), ...(windows ? { windows } : {}) }
      : undefined;
  if (traceCtx && !wait) traceCtx.args = { includeSystemUi, ...treeOpts };

  return ctx.serializeSession(
    session,
    () =>
      ctx.wrapDeviceCall(
        wait ? "waitFor" : "uiTree",
        async () => {
          throwIfCancelled(signal, session.closed);
          const last = session.lastUiTreeFinishedAtMs;
          const next = wait?.nextReadMs ?? (last === null ? 0 : last + ctx.uiTreeMinIntervalMs);
          const start = Date.now();
          if (next > start) {
            await sleepAbortable(next - start, signal);
            const delay = Math.max(1, Date.now() - start);
            if (traceCtx) traceCtx.delayedMs = delay;
            if (!wait) ctx.activeScope?.recordUiTreeThrottle(delay, ctx.uiTreeMinIntervalMs);
          }
          throwIfCancelled(signal, session.closed);
          if (wait && Date.now() >= wait.deadlineMs) return null;
          const capture = await readTree(session, includeSystemUi, treeOpts, !!wait);
          throwIfCancelled(signal, session.closed);
          const fullTree = capture.tree;
          const page = capture.page === undefined ? null : session.observePage(capture.page);
          const dims = parseCompactTreeDimensions(fullTree);
          if (dims) session.recordGeometry(dims.width, dims.height);
          const saved = session.runDir.saveTree(fullTree, "uitree");
          session.lastUiTreeFinishedAtMs = Date.now();
          if (traceCtx) {
            const lines = fullTree ? fullTree.split(/\r?\n/).length : 0;
            traceCtx.page = page;
            traceCtx.tree = saved.runRelPath;
            traceCtx.result = { tree_lines: lines };
            const invisible = includeInvisible ? ", includeInvisible=true" : "";
            const win = windows ? `, windows=${windows.join(",")}` : "";
            const delay =
              !wait && traceCtx.delayedMs
                ? `, ${formatUiTreeThrottleDelay(traceCtx.delayedMs)}`
                : "";
            traceCtx.callSummary = `${saved.relPath} (${lines} lines${invisible}${win}${delay})`;
          }
          return attachUiTreeWireMeta(
            {
              ...foregroundField(session.platform, page),
              tree: fullTree,
              savedPath: saved.relPath,
            },
            { platform: session.platform },
          );
        },
        { includeInvisible },
      ),
    traceCtx,
    signal,
  );
}

export async function executeScreenshot(
  ctx: KernelContext,
  rawOpts?: unknown,
  traceCtx?: TraceCallContext,
): Promise<ScreenshotHandle> {
  const session = ctx.requireSession();
  ctx.markTouched();
  if (rawOpts !== undefined) {
    try {
      parseOrThrow(ScreenshotOptionsSchema, rawOpts, "screenshot");
    } catch (err) {
      throw err instanceof TeaError ? ctx.kernelError(err, "screenshot") : err;
    }
  }
  if (traceCtx) traceCtx.args = {};

  const signal = ctx.activeScope?.signal;
  return ctx.serializeSession(
    session,
    () =>
      ctx.wrapDeviceCall("screenshot", async () => {
        throwIfCancelled(signal, session.closed);
        const frame = await session.provider.shot(session.connection);
        throwIfCancelled(signal, session.closed);
        session.recordGeometry(frame.meta.width, frame.meta.height);
        const saved = session.runDir.saveShot(frame.bytes, frame.meta.format, "screenshot");
        const imageId = randomUUID();
        session.recordIssuedShot(imageId, {
          mimeType: mimeForFormat(frame.meta.format),
          width: frame.meta.width,
          height: frame.meta.height,
          format: frame.meta.format,
          savedPath: saved.absPath,
          relPath: saved.relPath,
          runRelPath: saved.runRelPath,
        });
        if (traceCtx) {
          traceCtx.shot = saved.runRelPath;
          traceCtx.result = {
            width: frame.meta.width,
            height: frame.meta.height,
            format: frame.meta.format,
          };
          traceCtx.callSummary = `${saved.relPath} (${frame.meta.width}x${frame.meta.height})`;
        }
        return {
          __teaImageId: imageId,
          __teaRelPath: saved.relPath,
          width: frame.meta.width,
          height: frame.meta.height,
          format: frame.meta.format,
          savedPath: saved.relPath,
        };
      }),
    traceCtx,
  );
}

async function resolveShotHandle(
  ctx: KernelContext,
  handle: ScreenshotHandleLike,
): Promise<ResolvedShotInput> {
  const id = handle.__teaImageId.trim();
  const active = ctx.activeScope
    ? ctx.activeScope.session && !ctx.activeScope.session.closed
      ? ctx.activeScope.session
      : null
    : ctx.host.sessions.getActive();
  const issued = active?.getIssuedShot(id);
  if (!active || !issued) {
    throw TeaError.failure(
      "invalid_argument",
      "Unknown or expired ScreenshotHandle; capture a fresh screenshot via tea.screenshot() in the active session.",
    );
  }
  try {
    await active.runDir.waitForWrites();
    const bytes = await readFile(issued.savedPath);
    return {
      bytes,
      width: issued.width,
      height: issued.height,
      runRelPath: issued.runRelPath,
    };
  } catch (err) {
    throw TeaError.failure(
      "invalid_argument",
      `Failed to reload issued screenshot: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
}

export async function executeFastFindByImage(
  ctx: KernelContext,
  rawArg1: unknown,
  rawArg2?: unknown,
  rawArg3?: unknown,
  traceCtx?: TraceCallContext,
) {
  const signal = ctx.activeScope?.signal;
  return ctx.wrapDeviceCall(
    "fastFindByImage",
    async () => {
      const { output, meta } = await runFastFindByImage(
        { getJevService: () => ctx.host.getJevService() },
        rawArg1,
        rawArg2,
        rawArg3,
        (handle) => resolveShotHandle(ctx, handle),
        signal,
      );
      if (signal?.aborted) {
        throw TeaError.cancelled("Operation cancelled because the run or session ended.");
      }
      if (traceCtx) {
        traceCtx.args = {
          mode: meta.mode,
          targetKeys: meta.targetKeys,
          ...(meta.shotRelPath ? { shot: meta.shotRelPath } : {}),
        };
        if (meta.shotRelPath) traceCtx.shot = meta.shotRelPath;
        traceCtx.callSummary = summarizeFastFindForTimeline(output, meta.mode);
      }
      return output;
    },
    { defaultError: (msg) => TeaError.failure("vision_error", msg) },
  );
}

export async function executeWaitTransient(
  ctx: KernelContext,
  rawOpts: unknown,
  traceCtx?: TraceCallContext,
) {
  const session = ctx.requireSession();
  ctx.markTouched();

  const parsed = WaitTransientOptionsSchema.safeParse(rawOpts);
  if (!parsed.success) {
    const msg = formatZodError(rawOpts, parsed.error, "waitTransient");
    const isPatternError = parsed.error.issues.every(
      (i) => i.path[0] === "matchText" || i.path[0] === "matchMode",
    );
    if (isPatternError) {
      throw ctx.kernelError(TeaError.failure("invalid_selector", msg), "waitTransient");
    }
    throw ctx.invalidArg("waitTransient", msg);
  }

  const { matchText } = parsed.data;
  const matchMode = parsed.data.matchMode ?? "contains";
  const timeoutMs = parsed.data.timeoutMs ?? 3000;

  let wiredPattern: string;
  try {
    wiredPattern = matchMode === "regex" ? portablePattern(matchText) : matchText;
  } catch (err) {
    throw ctx.kernelError(
      TeaError.failure("invalid_selector", err instanceof Error ? err.message : String(err)),
      "waitTransient",
    );
  }

  if (traceCtx) traceCtx.args = { matchText, matchMode, timeoutMs };

  const signal = ctx.activeScope?.signal;
  return ctx.serializeSession(
    session,
    () =>
      ctx.wrapDeviceCall("waitTransient", async () => {
        throwIfCancelled(signal, session.closed);
        const res = await session.provider.waitTransient(session.connection, {
          text: wiredPattern,
          match_mode: matchMode,
          timeout_ms: timeoutMs,
        });
        throwIfCancelled(signal, session.closed);
        if (traceCtx) {
          traceCtx.page = session.currentPage;
          traceCtx.result = {
            matched: res.matched,
            timedOut: res.timedOut,
            ...(res.kind ? { kind: res.kind } : {}),
            ...(res.text !== undefined ? { text: res.text } : {}),
            elapsedMs: res.elapsedMs,
          };
          traceCtx.callSummary = res.matched
            ? `matched ${res.kind ?? "transient"} ${JSON.stringify(res.text ?? "")}`
            : "timed out";
        }
        return res;
      }),
    traceCtx,
  );
}
