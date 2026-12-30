import { expect, it, vi } from "vitest";
import { AndroidProvider } from "../src/device/android.js";
import { IosSimulatorProvider, parsePingPayload } from "../src/device/ios/index.js";

it.each(["android", "ios-simulator"])(
  "guards duration by connection before any %s element POST",
  async (platform) => {
    const request = vi.fn(
      async (_url: string | URL | Request, _opts?: RequestInit) => new Response('{"ok":true}'),
    );
    vi.stubGlobal("fetch", request);
    try {
      const provider =
        platform === "android"
          ? new AndroidProvider("adb")
          : new IosSimulatorProvider({ fetch: request });
      const conn = {
        serial: "test",
        port: 49810,
        token: "test",
        scale: 2,
        widthPx: 500,
        heightPx: 800,
      };
      const body = { ref: "@save01", duration_ms: 800, offset_x: 1, offset_y: -2 };
      for (const capability of [undefined, false, "true", 1, null]) {
        const old = Object.assign(
          {},
          conn,
          capability === undefined ? {} : { supportsClickElementDuration: capability },
        );
        await expect(
          provider.perform(old as typeof conn, "click_element", body),
        ).rejects.toMatchObject({ code: "helper_setup_required" });
      }
      expect(request).not.toHaveBeenCalled();
      const current = { ...conn, supportsClickElementDuration: true };
      await provider.perform(current, "click_element", body);
      await provider.perform(conn, "click_element", { ref: body.ref });
      const point = { x: 1, y: 2, description: "tap" };
      await provider.perform(conn, "click_screen", point);
      for (const duration_ms of [40, 10_000]) {
        await provider.perform(conn, "click_screen", { ...point, duration_ms });
        await provider.perform(current, "click_element", { ref: body.ref, duration_ms });
      }
      expect(
        request.mock.calls.map(([url, opts]) => [
          new URL(String(url)).pathname,
          JSON.parse(String(opts?.body)),
        ]),
      ).toEqual([
        ["/click_element", body],
        ["/click_element", { ref: body.ref }],
        ["/click_screen", point],
        ["/click_screen", { ...point, duration_ms: 40 }],
        ["/click_element", { ref: body.ref, duration_ms: 40 }],
        ["/click_screen", { ...point, duration_ms: 10_000 }],
        ["/click_element", { ref: body.ref, duration_ms: 10_000 }],
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

it("only accepts the boolean duration capability in a helper ping", () => {
  for (const value of [true, false, undefined, "true", 1]) {
    const ping = parsePingPayload(
      JSON.stringify({ ok: true, supportsClickElementDuration: value }),
    );
    expect(ping?.supportsClickElementDuration === true).toBe(value === true);
  }
});

it("guards targeted Android text entry by supportsTargetedText before POST /text", async () => {
  const request = vi.fn(
    async (_url: string | URL | Request, _opts?: RequestInit) => new Response('{"ok":true}'),
  );
  vi.stubGlobal("fetch", request);
  try {
    const provider = new AndroidProvider("adb");
    const conn = { serial: "test", port: 49810, token: "test" };
    const body = { ref: "@4kj1bl", text: "hello", append: false };
    for (const capability of [undefined, false, "true", 1, null]) {
      const old = Object.assign(
        {},
        conn,
        capability === undefined ? {} : { supportsTargetedText: capability },
      );
      await expect(
        provider.perform(old as typeof conn, "type_text", body),
      ).rejects.toMatchObject({ code: "helper_setup_required" });
    }
    expect(request).not.toHaveBeenCalled();
    await provider.perform({ ...conn, supportsTargetedText: true }, "type_text", body);
    expect(request).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toEqual(body);
  } finally {
    vi.unstubAllGlobals();
  }
});
