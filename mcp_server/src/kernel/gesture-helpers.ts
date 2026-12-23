import type { DisplayMetrics } from "../device/types.js";
import { TeaError } from "../errors.js";
import { nearestPixel, pixelCenter } from "../geometry.js";
import type { Session } from "../session.js";
import type { CompactBounds } from "../text.js";
import { extractVisualDragPoint } from "../vision.js";
import type { KernelContext, PreparedDragEndpoint } from "./types.js";

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

export async function resolveTargetBounds(session: Session, ref: string): Promise<CompactBounds> {
  const rawResolved = await session.provider.perform(session.connection, "resolve_target", { ref });
  let b: Record<string, unknown> | null = null;
  try {
    const payload = JSON.parse(rawResolved) as { bounds?: unknown };
    if (payload?.bounds && typeof payload.bounds === "object") {
      b = payload.bounds as Record<string, unknown>;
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
    throw TeaError.command(`Helper /resolve_target returned invalid bounds for ${ref}.`);
  }
  return { left: b.left, top: b.top, right: b.right, bottom: b.bottom };
}

export function computeGesturePoints(
  box: CompactBounds,
  direction: "up" | "down" | "left" | "right",
  distance: number,
  opName: string,
): { x1: number; y1: number; x2: number; y2: number } {
  const vertical = direction === "up" || direction === "down";
  const start = vertical ? box.top : box.left;
  const end = vertical ? box.bottom : box.right;
  const crossStart = vertical ? box.left : box.top;
  const crossEnd = vertical ? box.right : box.bottom;
  const fixed = nearestPixel(
    crossStart + (crossEnd - crossStart) * (vertical ? 0.6 : 0.5),
    crossStart,
    crossEnd,
  );
  const middle = (start + end) / 2;
  const halfSpan = ((end - start) * (distance / 100)) / 2;
  let low = nearestPixel(middle - halfSpan, start, end);
  let high = nearestPixel(middle + halfSpan, start, end);
  if (fixed === null || low === null || high === null || Math.ceil(end) - Math.ceil(start) < 2) {
    throw TeaError.failure(
      "invalid_argument",
      `${opName} container is too small for a ${direction} gesture.`,
    );
  }
  if (low === high) {
    // A sub-pixel span still needs two distinct pixels inside the requested area.
    high = Math.min(Math.ceil(end) - 1, Math.max(Math.ceil(start) + 1, Math.ceil(middle)));
    low = high - 1;
  }
  const [from, to] = direction === "up" || direction === "left" ? [high, low] : [low, high];
  return vertical
    ? { x1: fixed, y1: from, x2: fixed, y2: to }
    : { x1: from, y1: fixed, x2: to, y2: fixed };
}

export function prepareDragEndpoint(
  ctx: KernelContext,
  session: Session,
  target: unknown,
  role: "from" | "to",
): PreparedDragEndpoint {
  if (Array.isArray(target)) {
    const [x, y] = target as [number, number];
    return { kind: "coords", coords: [x, y] };
  }
  if (typeof target === "string") {
    if (!session.provider.capabilities().supportsElementRef) {
      throw ctx.invalidArg(
        "drag",
        `drag.${role}: Element ref targets are not supported on platform '${session.platform}'.`,
      );
    }
    return { kind: "ref", ref: target };
  }
  const obj = target as Record<string, unknown>;
  let located: ReturnType<typeof extractVisualDragPoint> = null;
  try {
    located = extractVisualDragPoint(obj);
  } catch (err) {
    throw ctx.kernelError(
      err instanceof TeaError
        ? err
        : TeaError.failure(
            "vision_target_not_found",
            err instanceof Error ? err.message : String(err),
          ),
      "drag",
    );
  }
  if (located) return { kind: "located", x: located.x, y: located.y };
  throw ctx.invalidArg("drag", "Expected a node, @ref, [x, y] or a vision match.");
}

export async function resolveDragEndpoint(
  getGeometry: () => Promise<DisplayMetrics>,
  session: Session,
  prepared: PreparedDragEndpoint,
  unit: "px" | "percent",
  offset?: [number, number],
): Promise<{ x: number; y: number; label: string }> {
  let x: number;
  let y: number;
  let label: string;

  switch (prepared.kind) {
    case "coords": {
      let [px, py] = prepared.coords;
      if (unit === "percent") {
        const dims = await getGeometry();
        px = (px / 100) * dims.width;
        py = (py / 100) * dims.height;
      }
      x = Math.round(px);
      y = Math.round(py);
      label = `${x},${y}`;
      break;
    }
    case "ref": {
      label = prepared.ref;
      const center = pixelCenter(await resolveTargetBounds(session, prepared.ref));
      if (!center) throw TeaError.failure("invalid_argument", "Drag target has no usable pixels.");
      [x, y] = center;
      break;
    }
    case "located":
      x = Math.round(prepared.x);
      y = Math.round(prepared.y);
      label = `${x},${y}`;
      break;
  }
  if (offset) {
    x = Math.round(x + offset[0]);
    y = Math.round(y + offset[1]);
  }
  return { x, y, label };
}
