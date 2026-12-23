import type { CompactBounds } from "./text.js";

/** The closest integer pixel in [start, end), including fractional rectangle edges. */
export function nearestPixel(value: number, start: number, end: number): number | null {
  const min = Math.ceil(start);
  const max = Math.ceil(end) - 1;
  if (!(min <= max)) return null;
  const pixel = Math.min(max, Math.max(min, Math.round(value)));
  return pixel === 0 ? 0 : pixel;
}

export function pixelCenter({
  left,
  top,
  right,
  bottom,
}: CompactBounds): readonly [number, number] | null {
  const x = nearestPixel((left + right) / 2, left, right);
  const y = nearestPixel((top + bottom) / 2, top, bottom);
  return x === null || y === null ? null : [x, y];
}
