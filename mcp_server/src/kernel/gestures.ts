import type { DisplayMetrics } from "../device/types.js";
import { TeaError } from "../errors.js";
import {
  DragOptionsSchema,
  DragTargetSchema,
  parseOrThrow,
  ScrollOptionsSchema,
  SwipeOptionsSchema,
} from "../protocol/index.js";
import type { Session } from "../session.js";
import type { CompactBounds } from "../text.js";
import {
  computeGesturePoints,
  prepareDragEndpoint,
  resolveDragEndpoint,
  resolveTargetBounds,
} from "./gesture-helpers.js";
import type { TraceCallContext } from "./scope.js";
import { assertCoordRange, type KernelContext, sanitizeTraceValue } from "./types.js";

const DEFAULT_SWIPE_DURATION_MS = 250;
const DEFAULT_DRAG_HOLD_START_MS = 400;
const DEFAULT_DRAG_DURATION_MS = 450;
const DEFAULT_DRAG_HOLD_END_MS = 150;

function adaptiveScrollDurationMs(pixelDistance: number): number {
  if (pixelDistance <= 300) return 350;
  if (pixelDistance <= 600) return 550;
  if (pixelDistance <= 1000) return 800;
  return 900;
}

function throwIfCancelled(signal: AbortSignal | undefined, session: Session): void {
  if (signal?.aborted || session.closed) {
    throw TeaError.cancelled("Operation cancelled because the run or session ended.");
  }
}

function parseArgOrThrow<T>(
  ctx: KernelContext,
  schema: import("zod/v4").ZodType<T>,
  raw: unknown,
  opName: string,
): T {
  try {
    return parseOrThrow(schema, raw, opName);
  } catch (err) {
    if (err instanceof TeaError) throw ctx.kernelError(err, opName);
    throw err;
  }
}

export async function executeDirectionalOrExplicitGesture(
  ctx: KernelContext,
  opName: "scroll" | "swipe",
  rawOpts: unknown,
  traceCtx?: TraceCallContext,
) {
  const session = ctx.requireSession();
  ctx.markTouched();
  const holdEnd = opName === "scroll";
  const data = parseArgOrThrow(
    ctx,
    holdEnd ? ScrollOptionsSchema : SwipeOptionsSchema,
    rawOpts,
    opName,
  );
  const defaultDuration = (pxDist: number) =>
    holdEnd ? adaptiveScrollDurationMs(pxDist) : DEFAULT_SWIPE_DURATION_MS;
  const signal = ctx.activeScope?.signal;

  if ("from" in data) {
    const unit = data.unit ?? "px";
    assertCoordRange(ctx, [...data.from, ...data.to], unit, opName);
    const explicitDuration =
      data.durationMs !== undefined ? Math.round(data.durationMs) : undefined;
    if (traceCtx) {
      traceCtx.args = {
        from: data.from,
        to: data.to,
        unit,
        ...(explicitDuration !== undefined ? { durationMs: explicitDuration } : {}),
      };
    }
    return ctx.serializeSession(
      session,
      async () => {
        const coords = await ctx.wrapDeviceCall(opName, async () => {
          throwIfCancelled(signal, session);
          let [x1, y1] = data.from;
          let [x2, y2] = data.to;
          if (unit === "percent") {
            const dims = await ctx.ensureDisplayGeometry(session);
            throwIfCancelled(signal, session);
            x1 = (x1 / 100) * dims.width;
            y1 = (y1 / 100) * dims.height;
            x2 = (x2 / 100) * dims.width;
            y2 = (y2 / 100) * dims.height;
          }
          const [rx1, ry1, rx2, ry2] = [
            Math.round(x1),
            Math.round(y1),
            Math.round(x2),
            Math.round(y2),
          ];
          return {
            rx1,
            ry1,
            rx2,
            ry2,
            duration: explicitDuration ?? defaultDuration(Math.hypot(rx2 - rx1, ry2 - ry1)),
          };
        });
        throwIfCancelled(signal, session);
        return ctx.runAction(
          session,
          opName,
          `${opName}(${coords.rx1},${coords.ry1}->${coords.rx2},${coords.ry2})`,
          {
            kind: "device",
            op: "swipe",
            body: {
              x1: coords.rx1,
              y1: coords.ry1,
              x2: coords.rx2,
              y2: coords.ry2,
              duration: coords.duration,
              hold_end: holdEnd,
            },
          },
          undefined,
          traceCtx,
        );
      },
      traceCtx,
    );
  }

  const { direction, within } = data;
  const distance = data.distance ?? 50;
  const explicitDuration = data.durationMs !== undefined ? Math.round(data.durationMs) : undefined;

  if (typeof within === "string" && !session.provider.capabilities().supportsElementRef) {
    throw ctx.invalidArg(opName, `Element ref targeting is not supported on ${session.platform}.`);
  }

  if (traceCtx) {
    traceCtx.args = {
      direction,
      distance,
      ...(explicitDuration !== undefined ? { durationMs: explicitDuration } : {}),
      ...(within !== undefined ? { within } : {}),
    };
  }

  const targetHint = typeof within === "string" ? within : undefined;
  return ctx.serializeSession(
    session,
    async () => {
      const plan = await ctx.wrapDeviceCall(
        opName,
        async () => {
          throwIfCancelled(signal, session);
          let box: CompactBounds;
          if (within === undefined) {
            const dims = await ctx.ensureDisplayGeometry(session);
            box = { left: 0, top: 0, right: dims.width, bottom: dims.height };
          } else if (typeof within === "string") {
            box = await resolveTargetBounds(session, within);
          } else if (within.unit === "percent") {
            const dims = await ctx.ensureDisplayGeometry(session);
            box = {
              left: (within.left / 100) * dims.width,
              top: (within.top / 100) * dims.height,
              right: (within.right / 100) * dims.width,
              bottom: (within.bottom / 100) * dims.height,
            };
          } else {
            box = within;
          }
          throwIfCancelled(signal, session);
          const pts = computeGesturePoints(box, direction, distance, opName);
          const duration =
            explicitDuration ?? defaultDuration(Math.hypot(pts.x2 - pts.x1, pts.y2 - pts.y1));
          const label =
            typeof within === "string"
              ? `${opName}(${direction}, within=${JSON.stringify(within)})`
              : within
                ? `${opName}(${direction}, ${pts.x1},${pts.y1}->${pts.x2},${pts.y2})`
                : `${opName}(${direction})`;
          return { ...pts, duration, label };
        },
        { targetHint },
      );

      throwIfCancelled(signal, session);
      return ctx.runAction(
        session,
        opName,
        plan.label,
        {
          kind: "device",
          op: "swipe",
          body: {
            x1: plan.x1,
            y1: plan.y1,
            x2: plan.x2,
            y2: plan.y2,
            duration: plan.duration,
            hold_end: holdEnd,
          },
        },
        targetHint,
        traceCtx,
      );
    },
    traceCtx,
  );
}

export async function executeDrag(
  ctx: KernelContext,
  rawFrom: unknown,
  rawTo: unknown,
  rawOpts?: unknown,
  traceCtx?: TraceCallContext,
) {
  const session = ctx.requireSession();
  ctx.markTouched();

  const fromData = parseArgOrThrow(ctx, DragTargetSchema, rawFrom, "drag.from");
  const toData = parseArgOrThrow(ctx, DragTargetSchema, rawTo, "drag.to");
  const opts = parseArgOrThrow(ctx, DragOptionsSchema, rawOpts ?? {}, "drag");

  const unit = opts.unit ?? "px";
  if (Array.isArray(fromData)) assertCoordRange(ctx, fromData, unit, "drag");
  if (Array.isArray(toData)) assertCoordRange(ctx, toData, unit, "drag");

  const startPrepared = prepareDragEndpoint(ctx, session, fromData, "from");
  const endPrepared = prepareDragEndpoint(ctx, session, toData, "to");
  const holdStartMs = opts.holdStartMs ?? DEFAULT_DRAG_HOLD_START_MS;
  const durationMs = opts.durationMs ?? DEFAULT_DRAG_DURATION_MS;
  const holdEndMs = opts.holdEndMs ?? DEFAULT_DRAG_HOLD_END_MS;

  if (traceCtx) {
    traceCtx.args = {
      from: sanitizeTraceValue(fromData),
      to: sanitizeTraceValue(toData),
      holdStartMs,
      durationMs,
      holdEndMs,
      ...(opts.unit ? { unit: opts.unit } : {}),
      ...(opts.fromOffset ? { fromOffset: opts.fromOffset } : {}),
      ...(opts.toOffset ? { toOffset: opts.toOffset } : {}),
    };
  }

  const signal = ctx.activeScope?.signal;
  return ctx.serializeSession(
    session,
    async () => {
      const resolved = await ctx.wrapDeviceCall("drag", async () => {
        throwIfCancelled(signal, session);
        // Only percent coordinates need the display size. Both endpoints share this drag's reading.
        let geometry: Promise<DisplayMetrics> | undefined;
        const getGeometry = () => (geometry ??= ctx.ensureDisplayGeometry(session));
        const start = await resolveDragEndpoint(
          getGeometry,
          session,
          startPrepared,
          unit,
          opts.fromOffset,
        );
        throwIfCancelled(signal, session);
        const end = await resolveDragEndpoint(
          getGeometry,
          session,
          endPrepared,
          unit,
          opts.toOffset,
        );
        throwIfCancelled(signal, session);
        return {
          x1: start.x,
          y1: start.y,
          x2: end.x,
          y2: end.y,
          label: `drag(${start.label}->${end.label})`,
        };
      });
      throwIfCancelled(signal, session);
      return ctx.runAction(
        session,
        "drag",
        resolved.label,
        {
          kind: "device",
          op: "swipe",
          body: {
            x1: resolved.x1,
            y1: resolved.y1,
            x2: resolved.x2,
            y2: resolved.y2,
            duration: durationMs,
            hold_start_ms: holdStartMs,
            hold_end_ms: holdEndMs,
            hold_end: holdEndMs > 0,
          },
        },
        undefined,
        traceCtx,
      );
    },
    traceCtx,
  );
}
