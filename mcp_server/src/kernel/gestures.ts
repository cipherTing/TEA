import { DeviceError } from "../device/types.js";
import { describeCriteria, wireCriteria } from "../params.js";
import {
  ActionTargetSchema,
  DragOptionsSchema,
  ScrollOptionsSchema,
  SwipeOptionsSchema,
  formatZodError,
} from "../protocol/index.js";
import type { Session } from "../session.js";
import type { CompactBounds } from "../text.js";
import { extractLocateClickTarget } from "../vision.js";
import { assertCoordRange } from "./actions.js";
import { KernelContext, TraceCallContext, sanitizeTraceValue } from "./types.js";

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

function clampCoord(value: number, min: number, max: number): number {
  return min <= max ? Math.min(max, Math.max(min, Math.round(value))) : Math.round(value);
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function throwIfCancelled(signal: AbortSignal | undefined, session: Session): void {
  if (signal?.aborted || session.closed) {
    throw DeviceError.failure("timeout", "Operation cancelled because the run or session ended.");
  }
}

async function resolveTargetBounds(
  session: Session,
  body: Record<string, unknown>,
  targetDesc: string,
): Promise<{ bounds: CompactBounds; warning?: string }> {
  const rawResolved = await session.provider.perform(session.connection, "resolve_target", body);
  let b: Record<string, unknown> | null = null;
  let warning: string | undefined;
  try {
    const payload = JSON.parse(rawResolved) as { bounds?: unknown; warning?: unknown };
    if (payload?.bounds && typeof payload.bounds === "object") {
      b = payload.bounds as Record<string, unknown>;
    }
    if (typeof payload?.warning === "string" && payload.warning.length > 0) {
      warning = payload.warning;
    }
  } catch {
    b = null;
  }
  if (
    !b ||
    !isFiniteNumber(b.left) ||
    !isFiniteNumber(b.top) ||
    !isFiniteNumber(b.right) ||
    !isFiniteNumber(b.bottom)
  ) {
    throw DeviceError.command(`Helper /resolve_target returned invalid bounds for ${targetDesc}.`);
  }
  return {
    bounds: { left: b.left, top: b.top, right: b.right, bottom: b.bottom },
    ...(warning ? { warning } : {}),
  };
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
  const schema = holdEnd ? ScrollOptionsSchema : SwipeOptionsSchema;
  const parsed = schema.safeParse(rawOpts);
  if (!parsed.success) {
    throw ctx.invalidArg(opName, formatZodError(rawOpts, parsed.error, opName));
  }
  const data = parsed.data;
  const defaultDuration = (pxDist: number) =>
    holdEnd ? adaptiveScrollDurationMs(pxDist) : DEFAULT_SWIPE_DURATION_MS;

  if ("from" in data) {
    const unit = data.unit ?? "px";
    assertCoordRange(ctx, [...data.from, ...data.to], unit, opName);
    const explicitDuration = data.durationMs !== undefined ? Math.round(data.durationMs) : undefined;
    if (traceCtx) {
      traceCtx.args = {
        from: data.from,
        to: data.to,
        unit,
        ...(explicitDuration !== undefined ? { durationMs: explicitDuration } : {}),
      };
    }
    const signal = ctx.activeScope?.signal;
    return ctx.serializeSession(session, async () => {
      const coords = await ctx.wrapDeviceCall(opName, async () => {
        throwIfCancelled(signal, session);
        let [x1, y1] = data.from;
        let [x2, y2] = data.to;
        if (unit === "percent") {
          const dims = await ctx.ensureDisplayGeometry(session);
          x1 = (x1 / 100) * dims.width;
          y1 = (y1 / 100) * dims.height;
          x2 = (x2 / 100) * dims.width;
          y2 = (y2 / 100) * dims.height;
        }
        const rx1 = Math.round(x1);
        const ry1 = Math.round(y1);
        const rx2 = Math.round(x2);
        const ry2 = Math.round(y2);
        const duration = explicitDuration ?? defaultDuration(Math.hypot(rx2 - rx1, ry2 - ry1));
        return { rx1, ry1, rx2, ry2, duration };
      });
      const out = await ctx.runAction(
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
      if (traceCtx) traceCtx.result = sanitizeTraceValue(out);
      return out;
    }, traceCtx);
  }

  const direction = data.direction;
  const distance = data.distance ?? 50;
  const explicitDuration = data.durationMs !== undefined ? Math.round(data.durationMs) : undefined;
  const includeSystemUi = data.includeSystemUi ?? false;
  const within = data.within;

  if (typeof within === "string") {
    if (!session.provider.capabilities().supportsElementRef) {
      throw ctx.invalidArg(opName, `Element ref targeting is not supported on ${session.platform}.`);
    }
    if (data.includeSystemUi !== undefined) {
      throw ctx.invalidArg(
        opName,
        `includeSystemUi is not supported when \`within\` is an element ref.`,
      );
    }
  }

  let selectorInfo: { wired: Record<string, unknown>; desc: string } | null = null;
  if (within && typeof within === "object" && !("left" in within)) {
    const desc = describeCriteria(within);
    try {
      selectorInfo = {
        wired: wireCriteria(within),
        desc,
      };
    } catch (err) {
      throw ctx.kernelError(
        new DeviceError("command", "invalid_selector", err instanceof Error ? err.message : String(err)),
        opName,
        desc,
      );
    }
  }

  if (traceCtx) {
    traceCtx.args = {
      direction,
      distance,
      ...(explicitDuration !== undefined ? { durationMs: explicitDuration } : {}),
      ...(typeof within === "string"
        ? { within }
        : selectorInfo
          ? { within: selectorInfo.desc, includeSystemUi }
          : within && "left" in within
            ? { within }
            : {}),
    };
  }

  const signal = ctx.activeScope?.signal;
  const selectorNote = typeof within === "string" ? within : selectorInfo?.desc;

  return ctx.serializeSession(session, async () => {
    const plan = await ctx.wrapDeviceCall(
      opName,
      async () => {
        throwIfCancelled(signal, session);
        let box: CompactBounds;
        let withinWarning: string | undefined;

        if (within === undefined) {
          const dims = await ctx.ensureDisplayGeometry(session);
          box = { left: 0, top: 0, right: dims.width, bottom: dims.height };
        } else if (typeof within === "string") {
          box = (await resolveTargetBounds(session, { ref: within }, within)).bounds;
        } else if ("left" in within) {
          if (within.unit === "percent") {
            const dims = await ctx.ensureDisplayGeometry(session);
            box = {
              left: (within.left / 100) * dims.width,
              top: (within.top / 100) * dims.height,
              right: (within.right / 100) * dims.width,
              bottom: (within.bottom / 100) * dims.height,
            };
          } else {
            box = { left: within.left, top: within.top, right: within.right, bottom: within.bottom };
          }
        } else {
          const resolved = await resolveTargetBounds(
            session,
            {
              selector: selectorInfo!.wired,
              ...(includeSystemUi !== undefined ? { include_system_ui: includeSystemUi } : {}),
            },
            selectorInfo!.desc,
          );
          withinWarning = resolved.warning;
          box = resolved.bounds;
        }

        const w = box.right - box.left;
        const h = box.bottom - box.top;
        if (w < 2 || h < 2) {
          throw DeviceError.failure(
            "invalid_argument",
            `${opName} container is too small (${Math.round(w)}x${Math.round(h)}px).`,
          );
        }

        const frac = distance / 100;
        const [minX, maxX, minY, maxY] = [
          Math.ceil(box.left),
          Math.floor(box.right),
          Math.ceil(box.top),
          Math.floor(box.bottom),
        ];
        let x1: number;
        let y1: number;
        let x2: number;
        let y2: number;
        if (direction === "up" || direction === "down") {
          const x = clampCoord(box.left + w * 0.6, minX, maxX);
          const cy = box.top + h * 0.5;
          const halfSpan = (h * frac) / 2;
          x1 = x;
          x2 = x;
          y1 = clampCoord(direction === "up" ? cy + halfSpan : cy - halfSpan, minY, maxY);
          y2 = clampCoord(direction === "up" ? cy - halfSpan : cy + halfSpan, minY, maxY);
        } else {
          const y = clampCoord(box.top + h * 0.5, minY, maxY);
          const cx = box.left + w * 0.5;
          const halfSpan = (w * frac) / 2;
          y1 = y;
          y2 = y;
          x1 = clampCoord(direction === "left" ? cx + halfSpan : cx - halfSpan, minX, maxX);
          x2 = clampCoord(direction === "left" ? cx - halfSpan : cx + halfSpan, minX, maxX);
        }

        const duration = explicitDuration ?? defaultDuration(Math.hypot(x2 - x1, y2 - y1));
        const label =
          typeof within === "string"
            ? `${opName}(${direction}, within=${JSON.stringify(within)})`
            : selectorInfo
              ? `${opName}(${direction}, within=${selectorInfo.desc})`
              : within
                ? `${opName}(${direction}, ${x1},${y1}->${x2},${y2})`
                : `${opName}(${direction})`;
        return { x1, y1, x2, y2, duration, label, withinWarning };
      },
      { selectorNote },
    );

    const out = await ctx.runAction(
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
      selectorInfo?.desc,
      traceCtx,
      plan.withinWarning,
    );
    if (traceCtx) traceCtx.result = sanitizeTraceValue(out);
    return out;
  }, traceCtx);
}

interface PreparedDragEndpoint {
  raw: unknown;
  wiredSelector?: Record<string, unknown>;
  selectorDesc?: string;
  located?: { x: number; y: number };
}

function prepareDragEndpoint(
  ctx: KernelContext,
  session: Session,
  target: unknown,
  role: "from" | "to",
): PreparedDragEndpoint {
  if (Array.isArray(target)) return { raw: target };
  if (typeof target === "string") {
    if (!session.provider.capabilities().supportsElementRef) {
      throw ctx.invalidArg(
        "drag",
        `drag.${role}: Element ref targets are not supported on platform '${session.platform}'.`,
      );
    }
    return { raw: target };
  }
  const obj = target as Record<string, unknown>;
  let located: ReturnType<typeof extractLocateClickTarget> = null;
  try {
    located = extractLocateClickTarget(obj, "drag");
  } catch (err) {
    const devErr =
      err instanceof DeviceError
        ? err
        : DeviceError.failure("vision_target_not_found", err instanceof Error ? err.message : String(err));
    throw ctx.kernelError(devErr, "drag");
  }
  if (located) return { raw: target, located };
  const selectorDesc = describeCriteria(obj);
  let wiredSelector: Record<string, unknown>;
  try {
    wiredSelector = wireCriteria(obj);
  } catch (err) {
    throw ctx.kernelError(
      new DeviceError("command", "invalid_selector", err instanceof Error ? err.message : String(err)),
      "drag",
      selectorDesc,
    );
  }
  return { raw: target, wiredSelector, selectorDesc };
}

async function resolveDragEndpoint(
  ctx: KernelContext,
  session: Session,
  prepared: PreparedDragEndpoint,
  unit: "px" | "percent",
  includeSystemUi: boolean,
  offset?: [number, number],
): Promise<{ x: number; y: number; label: string; warning?: string }> {
  const target = prepared.raw;
  let x: number;
  let y: number;
  let label: string;
  let warning: string | undefined;

  if (Array.isArray(target)) {
    let [px, py] = target as [number, number];
    if (unit === "percent") {
      const dims = await ctx.ensureDisplayGeometry(session);
      px = (px / 100) * dims.width;
      py = (py / 100) * dims.height;
    }
    x = Math.round(px);
    y = Math.round(py);
    label = `${x},${y}`;
  } else if (typeof target === "string") {
    const b = (await resolveTargetBounds(session, { ref: target }, target)).bounds;
    x = Math.round((b.left + b.right) / 2);
    y = Math.round((b.top + b.bottom) / 2);
    label = target;
  } else if (prepared.located) {
    x = Math.round(prepared.located.x);
    y = Math.round(prepared.located.y);
    label = `${x},${y}`;
  } else {
    const desc = prepared.selectorDesc!;
    const resolved = await resolveTargetBounds(
      session,
      {
        selector: prepared.wiredSelector!,
        ...(includeSystemUi !== undefined ? { include_system_ui: includeSystemUi } : {}),
      },
      desc,
    );
    warning = resolved.warning;
    x = Math.round((resolved.bounds.left + resolved.bounds.right) / 2);
    y = Math.round((resolved.bounds.top + resolved.bounds.bottom) / 2);
    label = desc;
  }

  if (offset) {
    x = Math.round(x + offset[0]);
    y = Math.round(y + offset[1]);
  }
  return { x, y, label, warning };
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

  const fromParsed = ActionTargetSchema.safeParse(rawFrom);
  if (!fromParsed.success) {
    throw ctx.invalidArg("drag", formatZodError(rawFrom, fromParsed.error, "drag.from"));
  }
  const toParsed = ActionTargetSchema.safeParse(rawTo);
  if (!toParsed.success) {
    throw ctx.invalidArg("drag", formatZodError(rawTo, toParsed.error, "drag.to"));
  }
  const optsParsed = DragOptionsSchema.safeParse(rawOpts ?? {});
  if (!optsParsed.success) {
    throw ctx.invalidArg("drag", formatZodError(rawOpts ?? {}, optsParsed.error, "drag"));
  }

  const opts = optsParsed.data;
  const unit = opts.unit ?? "px";
  if (Array.isArray(fromParsed.data)) assertCoordRange(ctx, fromParsed.data, unit, "drag");
  if (Array.isArray(toParsed.data)) assertCoordRange(ctx, toParsed.data, unit, "drag");

  const startPrepared = prepareDragEndpoint(ctx, session, fromParsed.data, "from");
  const endPrepared = prepareDragEndpoint(ctx, session, toParsed.data, "to");

  const holdStartMs = opts.holdStartMs ?? DEFAULT_DRAG_HOLD_START_MS;
  const durationMs = opts.durationMs ?? DEFAULT_DRAG_DURATION_MS;
  const holdEndMs = opts.holdEndMs ?? DEFAULT_DRAG_HOLD_END_MS;
  const includeSystemUi = opts.includeSystemUi ?? false;

  if (traceCtx) {
    traceCtx.args = {
      from: sanitizeTraceValue(fromParsed.data),
      to: sanitizeTraceValue(toParsed.data),
      holdStartMs,
      durationMs,
      holdEndMs,
      ...(opts.unit ? { unit: opts.unit } : {}),
      ...(opts.fromOffset ? { fromOffset: opts.fromOffset } : {}),
      ...(opts.toOffset ? { toOffset: opts.toOffset } : {}),
    };
  }

  const signal = ctx.activeScope?.signal;
  return ctx.serializeSession(session, async () => {
    const resolved = await ctx.wrapDeviceCall("drag", async () => {
      throwIfCancelled(signal, session);
      const start = await resolveDragEndpoint(
        ctx,
        session,
        startPrepared,
        unit,
        includeSystemUi,
        opts.fromOffset,
      );
      throwIfCancelled(signal, session);
      const end = await resolveDragEndpoint(
        ctx,
        session,
        endPrepared,
        unit,
        includeSystemUi,
        opts.toOffset,
      );
      const warnings = [start.warning, end.warning].filter((w): w is string => Boolean(w));
      return {
        x1: start.x,
        y1: start.y,
        x2: end.x,
        y2: end.y,
        label: `drag(${start.label}->${end.label})`,
        warning: warnings.length > 0 ? warnings.join(" | ") : undefined,
      };
    });

    const out = await ctx.runAction(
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
      resolved.warning,
    );
    if (traceCtx) traceCtx.result = sanitizeTraceValue(out);
    return out;
  }, traceCtx);
}
