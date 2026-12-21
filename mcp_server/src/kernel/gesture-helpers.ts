import type { DisplayMetrics } from "../device/types.js";
import { TeaError } from "../errors.js";
import { describeCriteria, wireCriteria } from "../params.js";
import type { Session } from "../session.js";
import type { CompactBounds } from "../text.js";
import { extractLocateClickTarget } from "../vision.js";
import type { KernelContext, PreparedDragEndpoint } from "./types.js";

function clampCoord(value: number, min: number, max: number): number {
  return min <= max ? Math.min(max, Math.max(min, Math.round(value))) : Math.round(value);
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

export async function resolveTargetBounds(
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
    throw TeaError.command(`Helper /resolve_target returned invalid bounds for ${targetDesc}.`);
  }
  return {
    bounds: { left: b.left, top: b.top, right: b.right, bottom: b.bottom },
    ...(warning ? { warning } : {}),
  };
}

export function computeGesturePoints(
  box: CompactBounds,
  direction: "up" | "down" | "left" | "right",
  distance: number,
  opName: string,
): { x1: number; y1: number; x2: number; y2: number } {
  const w = box.right - box.left;
  const h = box.bottom - box.top;
  if (w < 2 || h < 2) {
    throw TeaError.failure(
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
  if (direction === "up" || direction === "down") {
    const x = clampCoord(box.left + w * 0.6, minX, maxX);
    const cy = box.top + h * 0.5;
    const halfSpan = (h * frac) / 2;
    return {
      x1: x,
      x2: x,
      y1: clampCoord(direction === "up" ? cy + halfSpan : cy - halfSpan, minY, maxY),
      y2: clampCoord(direction === "up" ? cy - halfSpan : cy + halfSpan, minY, maxY),
    };
  }
  const y = clampCoord(box.top + h * 0.5, minY, maxY);
  const cx = box.left + w * 0.5;
  const halfSpan = (w * frac) / 2;
  return {
    y1: y,
    y2: y,
    x1: clampCoord(direction === "left" ? cx + halfSpan : cx - halfSpan, minX, maxX),
    x2: clampCoord(direction === "left" ? cx - halfSpan : cx + halfSpan, minX, maxX),
  };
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
  let located: ReturnType<typeof extractLocateClickTarget> = null;
  try {
    located = extractLocateClickTarget(obj, "drag");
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
  const selectorDesc = describeCriteria(obj);
  try {
    return { kind: "selector", wiredSelector: wireCriteria(obj), selectorDesc };
  } catch (err) {
    throw ctx.kernelError(
      TeaError.failure("invalid_selector", err instanceof Error ? err.message : String(err)),
      "drag",
      selectorDesc,
    );
  }
}

export async function resolveDragEndpoint(
  getGeometry: () => Promise<DisplayMetrics>,
  session: Session,
  prepared: PreparedDragEndpoint,
  unit: "px" | "percent",
  includeSystemUi: boolean,
  offset?: [number, number],
): Promise<{ x: number; y: number; label: string; warning?: string }> {
  let x: number;
  let y: number;
  let label: string;
  let warning: string | undefined;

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
      const b = (await resolveTargetBounds(session, { ref: prepared.ref }, prepared.ref)).bounds;
      x = Math.round((b.left + b.right) / 2);
      y = Math.round((b.top + b.bottom) / 2);
      label = prepared.ref;
      break;
    }
    case "located":
      x = Math.round(prepared.x);
      y = Math.round(prepared.y);
      label = `${x},${y}`;
      break;
    case "selector": {
      const resolved = await resolveTargetBounds(
        session,
        { selector: prepared.wiredSelector, include_system_ui: includeSystemUi },
        prepared.selectorDesc,
      );
      warning = resolved.warning;
      x = Math.round((resolved.bounds.left + resolved.bounds.right) / 2);
      y = Math.round((resolved.bounds.top + resolved.bounds.bottom) / 2);
      label = prepared.selectorDesc;
      break;
    }
  }
  if (offset) {
    x = Math.round(x + offset[0]);
    y = Math.round(y + offset[1]);
  }
  return { x, y, label, warning };
}
