import { describe, expect, it } from "vitest";
import { pixelCenter } from "../src/geometry.js";
import { computeGesturePoints, resolveDragEndpoint } from "../src/kernel/gesture-helpers.js";
import type { Session } from "../src/session.js";
import type { CompactBounds } from "../src/text.js";

describe("half-open pixel geometry", () => {
  it("keeps centered pixels in fractional areas and detects sub-pixel gaps", () => {
    expect(pixelCenter({ left: 0.8, top: 4.1, right: 2, bottom: 5.1 })).toEqual([1, 5]);
    expect(pixelCenter({ left: 0.1, top: 0, right: 0.9, bottom: 12 })).toBeNull();
    expect(pixelCenter({ left: -1, top: -1, right: 2, bottom: 0 })).toEqual([1, -1]);
  });

  it("keeps both endpoints in thin or fractional areas at every supported direction", () => {
    for (const box of [
      { left: 20, top: 40, right: 22, bottom: 42 },
      { left: 0.8, top: 0.1, right: 2.1, bottom: 3.6 },
      { left: 0, top: 0, right: 3, bottom: 8 },
    ]) {
      for (const distance of [10, 50, 90]) {
        for (const dir of ["up", "down", "left", "right"] as const) {
          const { x1, y1, x2, y2 } = computeGesturePoints(box, dir, distance, "scroll");
          for (const [x, y] of [
            [x1, y1],
            [x2, y2],
          ] as const) {
            expect(Number.isInteger(x) && x >= box.left && x < box.right).toBe(true);
            expect(Number.isInteger(y) && y >= box.top && y < box.bottom).toBe(true);
          }
          const vector = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] };
          expect([Math.sign(x2 - x1), Math.sign(y2 - y1)]).toEqual(vector[dir]);
        }
      }
    }
  });

  it("requires two pixels along the movement axis and one on the fixed axis", () => {
    const strip = { left: 0, top: 0, right: 20, bottom: 1 };
    expect(computeGesturePoints(strip, "left", 50, "swipe")).toEqual({
      x1: 15,
      y1: 0,
      x2: 5,
      y2: 0,
    });
    expect(() => computeGesturePoints(strip, "up", 50, "swipe")).toThrow(/too small/);
    expect(() => computeGesturePoints({ ...strip, top: 0.1 }, "right", 50, "scroll")).toThrow(
      /too small/,
    );
  });

  it("uses live drag bounds before applying offsets, rejecting an empty target", async () => {
    const bounds: CompactBounds = { left: 9, top: 19, right: 10, bottom: 20 };
    const session = {
      provider: { perform: async () => JSON.stringify({ bounds }) },
    } as unknown as Session;
    const geometry = async () => {
      throw new Error("Unexpected display query.");
    };
    const endpoint = { kind: "ref", ref: "@abcdef" } as const;
    const result = await resolveDragEndpoint(geometry, session, endpoint, "px", [2, -3]);
    expect(result).toMatchObject({ x: 11, y: 16 });
    const empty = {
      provider: { perform: async () => JSON.stringify({ bounds: { ...bounds, top: 20 } }) },
    } as unknown as Session;
    await expect(
      resolveDragEndpoint(geometry, empty, endpoint, "px"),
    ).rejects.toMatchObject({ code: "invalid_argument" });
  });
});
