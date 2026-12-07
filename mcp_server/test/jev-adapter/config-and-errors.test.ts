import { describe, expect, it } from "vitest";
import {
  type CreateJevConfigInput,
  extractMessage,
  JevError,
  normalizeOpenRouterError,
  normalizeOpenRouterServerUrl,
  normalizeTypeSafeBaseUrl,
  normalizeTypeSafeError,
  parseRetryAfterMs,
  resolveAdapterConfig,
} from "../../src/jev/adapter/index.js";

describe("jev_adapter config & error helpers", () => {
  it("requires explicit provider, baseUrl, and model and validates inputs", () => {
    const tsCfg = resolveAdapterConfig({
      provider: "typesafe",
      apiKey: "k",
      baseUrl: "https://api.typesafe.ai",
      model: "jev-latest",
    });
    expect(tsCfg.provider).toBe("typesafe");
    expect(tsCfg.baseUrl).toBe("https://api.typesafe.ai");
    expect(tsCfg.model).toBe("jev-latest");
    expect(tsCfg.longContext).toBe(true);

    const orCfg = resolveAdapterConfig({
      provider: "openrouter",
      apiKey: "k",
      baseUrl: "https://openrouter.ai",
      model: "typesafe/jev-latest",
    });
    expect(orCfg.provider).toBe("openrouter");
    expect(orCfg.baseUrl).toBe("https://openrouter.ai");
    expect(orCfg.model).toBe("typesafe/jev-latest");

    expect(() =>
      resolveAdapterConfig({
        baseUrl: "https://api.typesafe.ai",
        model: "jev-latest",
      } as unknown as CreateJevConfigInput),
    ).toThrow(/provider/);
    expect(() =>
      resolveAdapterConfig({
        provider: "typesafe",
        model: "jev-latest",
      } as unknown as CreateJevConfigInput),
    ).toThrow(/base_url/);
    expect(() =>
      resolveAdapterConfig({
        provider: "typesafe",
        baseUrl: "https://api.typesafe.ai",
      } as unknown as CreateJevConfigInput),
    ).toThrow(/model/);

    expect(() =>
      resolveAdapterConfig({
        provider: "typesafe",
        baseUrl: "not-a-url",
        model: "jev-latest",
      }),
    ).toThrow(/http/);
    expect(() =>
      resolveAdapterConfig({
        provider: "typesafe",
        apiKey: "bad space",
        baseUrl: "https://api.typesafe.ai",
        model: "jev-latest",
      }),
    ).toThrow(/ASCII/);
    expect(() =>
      resolveAdapterConfig({
        provider: "typesafe",
        apiKey: "",
        baseUrl: "https://api.typesafe.ai",
        model: "jev-latest",
      }),
    ).toThrow(/must not be empty/);
    expect(() =>
      resolveAdapterConfig({
        provider: "typesafe",
        baseUrl: "https://api.typesafe.ai",
        model: "   ",
      }),
    ).toThrow(/model/);
    expect(() =>
      resolveAdapterConfig({
        provider: "typesafe",
        baseUrl: "https://api.typesafe.ai",
        model: "jev-latest",
        timeoutMs: 0,
      }),
    ).toThrow(/timeout/);
  });

  it("normalizes base URLs cleanly for both providers", () => {
    expect(normalizeTypeSafeBaseUrl("https://api.typesafe.ai/v1/systemone/")).toBe(
      "https://api.typesafe.ai",
    );
    expect(normalizeOpenRouterServerUrl("https://openrouter.ai/api/v1/")).toBe(
      "https://openrouter.ai",
    );
    expect(normalizeOpenRouterServerUrl("https://openrouter.ai/api/alpha/decisions")).toBe(
      "https://openrouter.ai",
    );
  });

  it("extracts messages and flattens FastAPI validation details", () => {
    expect(extractMessage({ error: "boom" })).toBe("boom");
    expect(extractMessage({ error: { message: "nested" } })).toBe("nested");
    expect(extractMessage({ message: "hi" })).toBe("hi");
    expect(extractMessage({ detail: "plain" })).toBe("plain");
    expect(
      extractMessage({
        detail: [
          { loc: ["body", "state"], msg: "Field required" },
          { loc: ["body", "questions", "q"], msg: "invalid" },
        ],
      }),
    ).toBe("state: Field required; questions.q: invalid");

    const err = JevError.api({
      status: 422,
      body: { detail: "bad" },
      requestId: "req-1",
      endpoint: "POST https://x/v1/systemone",
    });
    expect(err.message).toBe("POST https://x/v1/systemone: 422 bad (request_id=req-1)");
  });

  it("parses retry-after headers in ms, seconds, and HTTP date", () => {
    expect(parseRetryAfterMs({ "retry-after-ms": "1500" })).toBe(1500);
    expect(parseRetryAfterMs({ "retry-after": "2" })).toBe(2000);
    expect(parseRetryAfterMs({ "retry-after": "-1" })).toBeUndefined();
    expect(parseRetryAfterMs({ "retry-after": "bogus" })).toBeUndefined();
    const future = new Date(1_700_000_010_000).toUTCString();
    expect(parseRetryAfterMs({ "Retry-After": future }, 1_700_000_000_000)).toBe(10_000);
  });

  it("extracts nested connection cause codes and normalizes abort errors as timeout", () => {
    const connErr = Object.assign(new Error("Connection error."), {
      name: "APIConnectionError",
      cause: Object.assign(new Error("fetch failed"), {
        cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), {
          code: "ECONNREFUSED",
        }),
      }),
    });
    const tsConn = normalizeTypeSafeError(connErr, "POST https://api.typesafe.ai/v1/systemone");
    expect(tsConn.kind).toBe("connection");
    expect(tsConn.message).toContain("ECONNREFUSED");

    const tsAbort = normalizeTypeSafeError(
      Object.assign(new Error("Request was aborted."), { name: "APIUserAbortError" }),
      "POST https://api.typesafe.ai/v1/systemone",
    );
    expect(tsAbort.kind).toBe("timeout");
    expect(tsAbort.message).toContain("aborted");

    const orConn = normalizeOpenRouterError(
      Object.assign(new Error("Unable to make request"), {
        name: "ConnectionError",
        cause: Object.assign(new Error("getaddrinfo ENOTFOUND openrouter.ai"), {
          code: "ENOTFOUND",
        }),
      }),
      "POST https://openrouter.ai/api/alpha/decisions",
    );
    expect(orConn.kind).toBe("connection");
    expect(orConn.message).toContain("ENOTFOUND");

    const orAbort = normalizeOpenRouterError(
      Object.assign(new Error("Request aborted"), { name: "RequestAbortedError" }),
      "POST https://openrouter.ai/api/alpha/decisions",
    );
    expect(orAbort.kind).toBe("timeout");
    expect(orAbort.message).toContain("aborted");
  });
});
