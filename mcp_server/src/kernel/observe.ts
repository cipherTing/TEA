import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { abortableSleep } from "../abort.js";
import { foregroundField } from "../device/types.js";
import { TeaError } from "../errors.js";
import { translatePattern } from "../params.js";
import {
  formatZodError,
  parseOrThrow,
  ScreenshotOptionsSchema,
  UiTreeOptionsSchema,
  WaitTransientOptionsSchema,
} from "../protocol/index.js";
import { parseCompactTreeDimensions } from "../text.js";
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

export async function executeUiTree(
  ctx: KernelContext,
  rawOpts?: unknown,
  traceCtx?: TraceCallContext,
) {
  const session = ctx.requireSession();
  ctx.markTouched();

  let parsedOpts: ReturnType<typeof UiTreeOptionsSchema.parse>;
  try {
    parsedOpts = parseOrThrow(UiTreeOptionsSchema, rawOpts ?? {}, "uiTree");
  } catch (err) {
    throw err instanceof TeaError ? ctx.kernelError(err, "uiTree") : err;
  }
  const includeSystemUi = parsedOpts.includeSystemUi ?? false;
  const includeInvisible = parsedOpts.includeInvisible ?? false;
  const windows = parsedOpts.windows ? [...new Set(parsedOpts.windows)] : undefined;

  if (traceCtx) {
    traceCtx.args = {
      includeSystemUi,
      ...(includeInvisible ? { includeInvisible } : {}),
      ...(windows !== undefined ? { windows } : {}),
    };
  }

  const signal = ctx.activeScope?.signal;
  return ctx.serializeSession(
    session,
    () =>
      ctx.wrapDeviceCall(
        "uiTree",
        async () => {
          throwIfCancelled(signal, session.closed);
          let delayedMs = 0;
          if (ctx.uiTreeMinIntervalMs > 0 && session.lastUiTreeFinishedAtMs !== null) {
            const remaining =
              ctx.uiTreeMinIntervalMs - (Date.now() - session.lastUiTreeFinishedAtMs);
            if (remaining > 0) {
              const waitStart = Date.now();
              await sleepAbortable(remaining, signal);
              delayedMs = Math.max(1, Date.now() - waitStart);
              if (traceCtx) traceCtx.delayedMs = delayedMs;
              ctx.activeScope?.recordUiTreeThrottle(delayedMs, ctx.uiTreeMinIntervalMs);
            }
          }
          throwIfCancelled(signal, session.closed);
          const treeOpts =
            includeInvisible || windows !== undefined
              ? {
                  ...(includeInvisible ? { includeInvisible: true } : {}),
                  ...(windows !== undefined ? { windows } : {}),
                }
              : undefined;
          const treeCapture =
            treeOpts !== undefined
              ? await session.provider.tree(session.connection, includeSystemUi, treeOpts)
              : await session.provider.tree(session.connection, includeSystemUi);
          throwIfCancelled(signal, session.closed);

          const fullTree = treeCapture.tree;
          const rawPage =
            treeCapture.page !== undefined
              ? treeCapture.page
              : await session.provider.page(session.connection);
          throwIfCancelled(signal, session.closed);

          const page = session.observePage(rawPage);
          const dims = parseCompactTreeDimensions(fullTree);
          if (dims) session.recordGeometry(dims.width, dims.height);

          const saved = session.runDir.saveTree(fullTree, "uitree");
          session.lastUiTreeFinishedAtMs = Date.now();

          const treeLines = fullTree ? fullTree.split(/\r?\n/).length : 0;

          if (traceCtx) {
            traceCtx.page = page;
            traceCtx.tree = saved.runRelPath;
            traceCtx.result = { tree_lines: treeLines };
            const invisibleSuffix = includeInvisible ? ", includeInvisible=true" : "";
            const windowsSuffix = windows !== undefined ? `, windows=${windows.join(",")}` : "";
            const delaySuffix = delayedMs > 0 ? `, ${formatUiTreeThrottleDelay(delayedMs)}` : "";
            traceCtx.callSummary = `${saved.relPath} (${treeLines} lines${invisibleSuffix}${windowsSuffix}${delaySuffix})`;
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
    const isSelectorErr = parsed.error.issues.every(
      (i) => i.path[0] === "matchText" || i.path[0] === "matchMode",
    );
    if (isSelectorErr) {
      throw ctx.kernelError(TeaError.failure("invalid_selector", msg), "waitTransient");
    }
    throw ctx.invalidArg("waitTransient", msg);
  }

  const { matchText } = parsed.data;
  const matchMode = parsed.data.matchMode ?? "contains";
  const timeoutMs = parsed.data.timeoutMs ?? 3000;

  let wiredPattern: string;
  try {
    const translated = translatePattern(matchText, matchMode);
    if (translated === null) {
      throw new Error("waitTransient requires a non-empty matchText string.");
    }
    wiredPattern = translated;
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
