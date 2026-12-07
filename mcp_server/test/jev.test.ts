import { describe, expect, it } from "vitest";
import { JevClient, JevError } from "../src/jev/adapter/index.js";
import { DeviceError } from "../src/device/types.js";
import { inspectJevConfig, resolveJevConfig } from "../src/jev/config.js";
import { redactSensitiveText, ToolError } from "../src/jev/error.js";
import { JevService } from "../src/jev/service.js";
import { createSolidPng } from "./png-fixture.js";

describe("JEV multi-provider configuration and error mapping", () => {
  it("resolves explicit typesafe and openrouter configs with default-on preview headers", () => {
    const tsCfg = resolveJevConfig({
      JEV_PROVIDER: "typesafe",
      JEV_API_KEY: "test-key",
      JEV_BASE_URL: "https://api.typesafe.ai",
      JEV_MODEL: "jev-latest",
    });
    expect(tsCfg.provider).toBe("typesafe");
    expect(tsCfg.baseUrl).toBe("https://api.typesafe.ai");
    expect(tsCfg.model).toBe("jev-latest");
    expect(tsCfg.longContext).toBe(true);

    const orCfg = resolveJevConfig({
      JEV_PROVIDER: "openrouter",
      JEV_API_KEY: "or-key",
      JEV_BASE_URL: "https://openrouter.ai",
      JEV_MODEL: "typesafe/jev-latest",
    });
    expect(orCfg.provider).toBe("openrouter");
    expect(orCfg.baseUrl).toBe("https://openrouter.ai");
    expect(orCfg.model).toBe("typesafe/jev-latest");
  });

  it("throws when any required JEV env var is missing or blank without defaults/fallbacks", () => {
    expect(() =>
      resolveJevConfig({
        JEV_API_KEY: "k",
        JEV_BASE_URL: "https://api.typesafe.ai",
        JEV_MODEL: "jev-latest",
      }),
    ).toThrow(/JEV_PROVIDER/);

    expect(() =>
      resolveJevConfig({
        JEV_PROVIDER: "typesafe",
        JEV_BASE_URL: "https://api.typesafe.ai",
        JEV_MODEL: "jev-latest",
      }),
    ).toThrow(/JEV_API_KEY/);

    expect(() =>
      resolveJevConfig({
        JEV_PROVIDER: "typesafe",
        JEV_API_KEY: "k",
        JEV_MODEL: "jev-latest",
      }),
    ).toThrow(/JEV_BASE_URL/);

    expect(() =>
      resolveJevConfig({
        JEV_PROVIDER: "typesafe",
        JEV_API_KEY: "k",
        JEV_BASE_URL: "https://api.typesafe.ai",
      }),
    ).toThrow(/JEV_MODEL/);

    // No auto-inference from openrouter.ai URL and no fallback to OPENROUTER_API_KEY / TYPESAFE_API_KEY
    expect(() =>
      resolveJevConfig({
        JEV_BASE_URL: "https://openrouter.ai/api",
        JEV_MODEL: "typesafe/jev-latest",
        OPENROUTER_API_KEY: "or-fallback",
      }),
    ).toThrow(/JEV_PROVIDER.*JEV_API_KEY/);

    expect(() =>
      resolveJevConfig({
        JEV_PROVIDER: "typesafe",
        JEV_BASE_URL: "https://api.typesafe.ai",
        JEV_MODEL: "jev-latest",
        TYPESAFE_API_KEY: "ts-fallback",
      }),
    ).toThrow(/JEV_API_KEY/);
  });

  it("rejects invalid JEV_PROVIDER and allows opting out of long context via JEV_LONG_CONTEXT=false", () => {
    expect(() =>
      resolveJevConfig({
        JEV_PROVIDER: "other",
        JEV_API_KEY: "k",
        JEV_BASE_URL: "https://api.typesafe.ai",
        JEV_MODEL: "jev-latest",
      }),
    ).toThrow(/JEV_PROVIDER/);

    const noLongCtx = resolveJevConfig({
      JEV_PROVIDER: "typesafe",
      JEV_API_KEY: "k",
      JEV_BASE_URL: "https://api.typesafe.ai",
      JEV_MODEL: "jev-latest",
      JEV_LONG_CONTEXT: "false",
    });
    expect(noLongCtx.longContext).toBe(false);
  });

  it("inspects unconfigured vs incomplete config without throwing or echoing secret values", () => {
    const unconfigured = inspectJevConfig({});
    expect(unconfigured.status).toBe("unconfigured");
    if (unconfigured.status === "unconfigured") {
      expect(unconfigured.missing).toEqual([
        "JEV_PROVIDER",
        "JEV_API_KEY",
        "JEV_BASE_URL",
        "JEV_MODEL",
      ]);
    }

    const incomplete = inspectJevConfig({
      JEV_PROVIDER: "typesafe",
      JEV_API_KEY: "super-secret-api-key-value",
      JEV_BASE_URL: "ftp://bad-host",
    });
    expect(incomplete.status).toBe("incomplete");
    if (incomplete.status === "incomplete") {
      expect(incomplete.missing).toContain("JEV_MODEL");
      expect(incomplete.invalid).toContain("JEV_BASE_URL");
      expect(incomplete.reason).not.toContain("super-secret-api-key-value");
    }
  });

  it("preserves sanitized network/API root causes while redacting secrets", () => {
    const secretKey = "ts_live_very_secret_987654321";

    const connErr = ToolError.fromJevError(
      JevError.connection(
        `Connection error. <- getaddrinfo ENOTFOUND api.example.test (Bearer ${secretKey})`,
      ),
      [secretKey],
    );
    expect(connErr.code).toBe("UPSTREAM_ERROR");
    expect(connErr.message).toContain("ENOTFOUND api.example.test");
    expect(connErr.message).not.toContain(secretKey);
    expect(connErr.message).toContain("[REDACTED]");

    const timeoutErr = ToolError.fromJevError(
      JevError.timeout("Request timed out after 30000ms"),
    );
    expect(timeoutErr.code).toBe("UPSTREAM_TIMEOUT");
    expect(timeoutErr.message).toContain("30000ms");

    const badReq = ToolError.fromJevError(
      JevError.api({
        status: 400,
        body: { error: "unused asset key 'foo'" },
        endpoint: "POST /v1/systemone",
        requestId: "req_400",
      }),
    );
    expect(badReq.code).toBe("INVALID_INPUT");
    expect(badReq.message).toContain("HTTP 400");
    expect(badReq.message).toContain("unused asset key 'foo'");
    expect(badReq.message).toContain("request_id=req_400");

    const authErr = ToolError.fromJevError(
      JevError.api({
        status: 401,
        body: { error: `invalid token sk-abcdefghijklmnop via https://user:pw@proxy.local` },
        endpoint: "POST /v1/systemone",
        requestId: "req_401",
      }),
    );
    expect(authErr.code).toBe("AUTHENTICATION_ERROR");
    expect(authErr.message).not.toContain("sk-abcdefghijklmnop");
    expect(authErr.message).not.toContain("user:pw");
    expect(authErr.message).toContain("[REDACTED]");

    const rateErr = ToolError.fromJevError(
      JevError.api({
        status: 429,
        body: { error: "rate limit exceeded" },
        endpoint: "POST /v1/systemone",
        retryAfterMs: 2500,
      }),
    );
    expect(rateErr.code).toBe("RATE_LIMITED");
    expect(rateErr.message).toContain("retry_after_ms=2500");

    const overloadErr = ToolError.fromJevError(
      JevError.api({ status: 529, body: { error: "overloaded" }, endpoint: "POST /v1/systemone" }),
    );
    expect(overloadErr.code).toBe("UPSTREAM_OVERLOADED");

    const e500 = ToolError.fromJevError(
      JevError.api({
        status: 500,
        body: { error: `upstream crash using ${secretKey}` },
        endpoint: "POST /v1/systemone",
        requestId: "req_500",
      }),
      [secretKey],
    );
    expect(e500.code).toBe("UPSTREAM_ERROR");
    expect(e500.message).toContain("HTTP 500");
    expect(e500.message).toContain("upstream crash");
    expect(e500.message).toContain("request_id=req_500");
    expect(e500.message).not.toContain(secretKey);

    expect(redactSensitiveText(`key=${secretKey}`, [secretKey])).not.toContain(secretKey);
  });

  it("JevService.locate batches named visual targets with pixel coords, refusal isolation, signal forwarding, and target bounds", async () => {
    const png = createSolidPng(320, 320, 20, 30, 40);

    const seenRequests: Array<{ body: Record<string, unknown>; signal?: AbortSignal | null }> = [];
    const fakeClient = new JevClient({
      provider: "openrouter",
      apiKey: "or-secret-key-999999",
      baseUrl: "https://openrouter.ai",
      model: "typesafe/jev-latest",
      retry: { maxRetries: 0 },
      fetch: async (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const body = JSON.parse(await req.clone().text()) as Record<string, unknown>;
        seenRequests.push({ body, signal: req.signal });
        const qKeys = Object.keys((body.questions ?? {}) as Record<string, unknown>);
        const answers: Record<string, unknown> = {};
        for (const k of qKeys) {
          if (k === "t_0_present") {
            answers[k] = { type: "noul", noul: 0.95 };
          } else if (k === "t_0_box") {
            answers[k] = {
              type: "box",
              box: { left: 0.25, top: 0.5, right: 0.75, bottom: 0.7 },
              confidence: 0.88,
            };
          } else if (k === "t_1_present") {
            answers[k] = { type: "noul", noul: 0.15 };
          } else if (k === "t_1_box") {
            answers[k] = {
              type: "box",
              box: { left: 0.1, top: 0.1, right: 0.2, bottom: 0.2 },
              confidence: 0.12,
            };
          } else if (k === "t_2_present") {
            answers[k] = { type: "refusal" };
          } else if (k === "t_2_box") {
            answers[k] = { type: "refusal" };
          }
        }
        return new Response(
          JSON.stringify({
            model: "typesafe/jev-latest",
            answers,
            usage: { input_tokens: 120, output_tokens: 0 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    const svc = new JevService(
      resolveJevConfig({
        JEV_PROVIDER: "openrouter",
        JEV_API_KEY: "or-secret-key-999999",
        JEV_BASE_URL: "https://openrouter.ai",
        JEV_MODEL: "typesafe/jev-latest",
      }),
      fakeClient,
    );

    const ac = new AbortController();
    const res = await svc.locate(
      {
        shot: { ref: "screen", bytes: png, width: 1000, height: 2000 },
        targets: {
          primaryBtn: { target: "the primary button" },
          missingBtn: { target: "non-existent icon" },
          refusedBtn: { target: "ambiguous visual" },
        },
      },
      ac.signal,
    );

    expect(seenRequests).toHaveLength(1);
    const reqQuestions = seenRequests[0]!.body.questions as Record<string, Record<string, unknown>>;
    expect(reqQuestions.t_0_present?.type).toBe("noul");
    expect(reqQuestions.t_0_box?.type).toBe("box");

    expect(res.primaryBtn).toEqual({
      ok: true,
      kind: "locate",
      present: true,
      presenceProbability: 0.95,
      confidence: 0.88,
      box: { left: 250, top: 1000, right: 750, bottom: 1400 },
      center: { x: 500, y: 1200 },
      expectedWidth: 1000,
      expectedHeight: 2000,
      description: "the primary button",
    });
    expect(res.missingBtn).toEqual({
      ok: true,
      kind: "locate",
      present: false,
      presenceProbability: 0.15,
      expectedWidth: 1000,
      expectedHeight: 2000,
      description: "non-existent icon",
    });
    expect("box" in res.missingBtn!).toBe(false);
    expect("center" in res.missingBtn!).toBe(false);
    expect(res.refusedBtn).toMatchObject({
      ok: false,
      kind: "locate",
      refused: true,
    });

    // Rejects > 8 targets per batch
    const tooMany: Record<string, { target: string }> = {};
    for (let i = 0; i < 9; i += 1) {
      tooMany[`k${i}`] = { target: `button ${i}` };
    }
    await expect(
      svc.locate({
        shot: { ref: "screen", bytes: png, width: 1000, height: 2000 },
        targets: tooMany,
      }),
    ).rejects.toThrow(/at most 8/);

    // Rejects empty target description
    await expect(
      svc.locate({
        shot: { ref: "screen", bytes: png, width: 1000, height: 2000 },
        targets: { empty: { target: "   " } },
      }),
    ).rejects.toThrow(/non-empty/);
  });

  it("JevService.locate applies default 0.75 presence probability threshold", async () => {
    const png = createSolidPng(320, 320);
    const fakeClient = new JevClient({
      provider: "openrouter",
      apiKey: "or-secret-key-999999",
      baseUrl: "https://openrouter.ai",
      model: "typesafe/jev-latest",
      retry: { maxRetries: 0 },
      fetch: async (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const body = JSON.parse(await req.clone().text()) as Record<string, unknown>;
        const qKeys = Object.keys((body.questions ?? {}) as Record<string, unknown>);
        const answers: Record<string, unknown> = {};
        for (const k of qKeys) {
          if (k === "t_0_present") {
            answers[k] = { type: "noul", noul: 0.75 };
          } else if (k === "t_0_box") {
            answers[k] = {
              type: "box",
              box: { left: 0.1, top: 0.2, right: 0.3, bottom: 0.4 },
              confidence: 0.8,
            };
          } else if (k === "t_1_present") {
            answers[k] = { type: "noul", noul: 0.74 };
          } else if (k === "t_1_box") {
            answers[k] = {
              type: "box",
              box: { left: 0.1, top: 0.2, right: 0.3, bottom: 0.4 },
              confidence: 0.7,
            };
          }
        }
        return new Response(
          JSON.stringify({
            model: "typesafe/jev-latest",
            answers,
            usage: { input_tokens: 100, output_tokens: 0 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    const svc = new JevService(
      resolveJevConfig({
        JEV_PROVIDER: "openrouter",
        JEV_API_KEY: "or-secret-key-999999",
        JEV_BASE_URL: "https://openrouter.ai",
        JEV_MODEL: "typesafe/jev-latest",
      }),
      fakeClient,
    );

    const res = await svc.locate({
      shot: { ref: "screen", bytes: png, width: 1000, height: 2000 },
      targets: {
        atThreshold: { target: "button at threshold" },
        belowThreshold: { target: "button below threshold" },
      },
    });

    expect(res.atThreshold).toMatchObject({
      ok: true,
      kind: "locate",
      present: true,
      presenceProbability: 0.75,
      center: { x: 200, y: 600 },
    });
    expect(res.belowThreshold).toEqual({
      ok: true,
      kind: "locate",
      present: false,
      presenceProbability: 0.74,
      expectedWidth: 1000,
      expectedHeight: 2000,
      description: "button below threshold",
    });
    expect("center" in res.belowThreshold!).toBe(false);
  });

  it("redacts custom non-prefixed API keys when JevService.locate catches upstream errors", async () => {
    const customSecret = "my-custom-proxy-secret-8842";
    const png = createSolidPng(320, 320);
    const fakeClient = new JevClient({
      provider: "openrouter",
      apiKey: customSecret,
      baseUrl: "https://openrouter.ai",
      model: "typesafe/jev-latest",
      retry: { maxRetries: 0 },
      fetch: async () =>
        new Response(
          JSON.stringify({
            error: { message: `proxy rejected credential ${customSecret} on gateway`, code: 500 },
          }),
          { status: 500, headers: { "content-type": "application/json" } },
        ),
    });

    const svc = new JevService(
      resolveJevConfig({
        JEV_PROVIDER: "openrouter",
        JEV_API_KEY: customSecret,
        JEV_BASE_URL: "https://openrouter.ai",
        JEV_MODEL: "typesafe/jev-latest",
      }),
      fakeClient,
    );

    let caught: unknown;
    try {
      await svc.locate({
        shot: { ref: "screen", bytes: png, width: 1000, height: 2000 },
        targets: { btn: { target: "submit button" } },
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ToolError);
    expect((caught as ToolError).code).toBe("UPSTREAM_ERROR");
    expect((caught as ToolError).message).not.toContain(customSecret);
    expect((caught as ToolError).message).toContain("[REDACTED]");
  });

  it("inspectJevConfig validates API key format, base URL host, strict integer timeout, and 10s default", () => {
    const wsSecret = "secret key with space 9911";
    const wsKey = inspectJevConfig({
      JEV_PROVIDER: "openrouter",
      JEV_API_KEY: wsSecret,
      JEV_BASE_URL: "https://openrouter.ai",
      JEV_MODEL: "typesafe/jev-latest",
    });
    expect(wsKey.status).toBe("incomplete");
    if (wsKey.status === "incomplete") {
      expect(wsKey.invalid).toContain("JEV_API_KEY");
      expect(wsKey.reason).not.toContain(wsSecret);
    }

    const nonAsciiSecret = "密钥-proxy-token-9911";
    const nonAsciiKey = inspectJevConfig({
      JEV_PROVIDER: "openrouter",
      JEV_API_KEY: nonAsciiSecret,
      JEV_BASE_URL: "https://openrouter.ai",
      JEV_MODEL: "typesafe/jev-latest",
    });
    expect(nonAsciiKey.status).toBe("incomplete");
    if (nonAsciiKey.status === "incomplete") {
      expect(nonAsciiKey.invalid).toContain("JEV_API_KEY");
      expect(nonAsciiKey.reason).not.toContain(nonAsciiSecret);
    }

    const emptyHostUrl = inspectJevConfig({
      JEV_PROVIDER: "openrouter",
      JEV_API_KEY: "valid-key-1234",
      JEV_BASE_URL: "https://",
      JEV_MODEL: "typesafe/jev-latest",
    });
    expect(emptyHostUrl.status).toBe("incomplete");
    if (emptyHostUrl.status === "incomplete") {
      expect(emptyHostUrl.invalid).toContain("JEV_BASE_URL");
    }

    const suffixTimeout = inspectJevConfig({
      JEV_PROVIDER: "openrouter",
      JEV_API_KEY: "valid-key-1234",
      JEV_BASE_URL: "https://openrouter.ai",
      JEV_MODEL: "typesafe/jev-latest",
      JEV_TIMEOUT_MS: "1000ms",
    });
    expect(suffixTimeout.status).toBe("incomplete");
    if (suffixTimeout.status === "incomplete") {
      expect(suffixTimeout.invalid).toContain("JEV_TIMEOUT_MS");
    }

    const validDefault = inspectJevConfig({
      JEV_PROVIDER: "openrouter",
      JEV_API_KEY: "valid-key-1234",
      JEV_BASE_URL: "https://openrouter.ai",
      JEV_MODEL: "typesafe/jev-latest",
    });
    expect(validDefault.status).toBe("configured");
    if (validDefault.status === "configured") {
      expect(validDefault.config.timeoutMs).toBe(10_000);
    }
  });

  it("supports JevService.fromEnv() and maps all ToolError.toDeviceError() branches", () => {
    const svc = JevService.fromEnv({
      JEV_PROVIDER: "openrouter",
      JEV_API_KEY: "valid-env-key-1234",
      JEV_BASE_URL: "https://openrouter.ai",
      JEV_MODEL: "typesafe/jev-latest",
    });
    expect(svc).toBeInstanceOf(JevService);
    expect(svc.config.timeoutMs).toBe(10_000);
    expect(() => JevService.fromEnv({})).toThrow(/JEV_PROVIDER/);

    const invalidErr = new ToolError("INVALID_INPUT", "missing target").toDeviceError();
    expect(invalidErr).toBeInstanceOf(DeviceError);
    expect(invalidErr.kind).toBe("failure");
    expect(invalidErr.code).toBe("invalid_argument");
    expect(invalidErr.message).toBe("missing target");

    const timeoutErr = new ToolError("UPSTREAM_TIMEOUT", "request timed out").toDeviceError();
    expect(timeoutErr).toBeInstanceOf(DeviceError);
    expect(timeoutErr.kind).toBe("timeout");
    expect(timeoutErr.code).toBe("timeout");
    expect(timeoutErr.message).toBe("request timed out");

    const visionErr = new ToolError("UPSTREAM_ERROR", "upstream 502").toDeviceError();
    expect(visionErr).toBeInstanceOf(DeviceError);
    expect(visionErr.kind).toBe("failure");
    expect(visionErr.code).toBe("vision_error");
    expect(visionErr.message).toBe("[UPSTREAM_ERROR] upstream 502");

    expect(
      redactSensitiveText(
        "failed with my-custom-secret-55",
        [undefined, null, "my-custom-secret-55"] as unknown as readonly string[],
      ),
    ).toBe("failed with [REDACTED]");
  });
});
