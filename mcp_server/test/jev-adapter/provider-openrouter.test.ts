import { describe, expect, it } from "vitest";
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  ImageAsset,
  JevClient,
  JevError,
  QuestionBuilder,
} from "../../src/jev/adapter/index.js";

const PNG_SIG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("OpenRouterProvider (@openrouter/sdk)", () => {
  it("normalizes /api/v1 baseUrl, embeds state image_url parts, and forwards preview headers", async () => {
    const calls: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
    const client = new JevClient({
      provider: "openrouter",
      apiKey: "or-test-key",
      baseUrl: "https://openrouter.ai/api/v1/",
      model: "typesafe/jev-latest",
      retry: { maxRetries: 0 },
      fetch: async (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const text = await req.clone().text();
        calls.push({
          url: req.url,
          headers: req.headers,
          body: JSON.parse(text) as Record<string, unknown>,
        });
        return jsonResponse({
          model: "typesafe/jev-latest",
          answers: {
            present: { type: "noul", noul: 0.95 },
            loc: {
              type: "box",
              box: { top: 0.2, bottom: 0.4, left: 0.1, right: 0.6 },
              confidence: 0.82,
            },
          },
          usage: { input_tokens: 100, output_tokens: 15 },
        });
      },
    });

    const res = await client.systemOne({
      state: "A screenshot of the device interface.",
      images: [ImageAsset.fromBytes(PNG_SIG)],
      questions: {
        present: QuestionBuilder.noul("Is button visible?"),
        loc: QuestionBuilder.box("the blue button"),
      },
    });

    expect(res.model).toBe("typesafe/jev-latest");
    expect(res.answers.present).toEqual({ type: "noul", probability: 0.95 });
    expect(res.answers.loc).toEqual({
      type: "box",
      edges: { top: 0.2, bottom: 0.4, left: 0.1, right: 0.6 },
      confidence: 0.82,
    });
    expect(res.usage).toEqual({ inputTokens: 100, outputTokens: 15 });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://openrouter.ai/api/alpha/decisions");
    expect(calls[0].headers.get("authorization")).toBe("Bearer or-test-key");
    expect(calls[0].headers.get("typesafe-danger-zone-images")).toBe("true");
    expect(calls[0].headers.get("typesafe-danger-zone-long-context")).toBe("true");
    const state = calls[0].body.state as unknown[];
    expect(Array.isArray(state)).toBe(true);
    expect(state[0]).toBe("A screenshot of the device interface.");
    expect((state[1] as { type: string; image_url: { url: string } }).type).toBe("image_url");
    expect(
      (state[1] as { image_url: { url: string } }).image_url.url.startsWith(
        "data:image/png;base64,",
      ),
    ).toBe(true);
  });

  it("sends named assets for multi-image references and forwards AbortSignal", async () => {
    const calls: Array<{ body: Record<string, unknown> }> = [];
    const client = new JevClient({
      provider: "openrouter",
      apiKey: "or-key",
      baseUrl: "https://openrouter.ai",
      model: "typesafe/jev-latest",
      retry: { maxRetries: 0 },
      fetch: async (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        calls.push({ body: JSON.parse(await req.clone().text()) as Record<string, unknown> });
        return jsonResponse({
          model: "typesafe/jev-latest",
          answers: {
            changed: { type: "noul", noul: 0.91 },
          },
          usage: { input_tokens: 80, output_tokens: 0 },
        });
      },
    });

    const before = ImageAsset.fromBytes(PNG_SIG).withReference("before");
    const after = ImageAsset.fromBytes(PNG_SIG).withReference("after");
    const res = await client.systemOne({
      state: { before: "before", after: "after" },
      images: [before, after],
      questions: {
        changed: QuestionBuilder.noul("Did after change compared to before?"),
      },
    });

    expect(res.answers.changed).toEqual({ type: "noul", probability: 0.91 });
    expect(calls).toHaveLength(1);
    expect(calls[0].body.state).toEqual({ before: "before", after: "after" });
    const assets = calls[0].body.assets as Record<string, Record<string, unknown>>;
    expect(assets.before).toMatchObject({ type: "image", format: "png" });
    expect(typeof assets.before.data_base64).toBe("string");
    expect(String(assets.before.data_base64).startsWith("data:")).toBe(false);
    expect(assets.after).toMatchObject({ type: "image", format: "png" });

    const ac = new AbortController();
    const abortClient = new JevClient({
      provider: "openrouter",
      apiKey: "or-key",
      baseUrl: "https://openrouter.ai",
      model: "typesafe/jev-latest",
      retry: { maxRetries: 0 },
      fetch: async (input, init) =>
        new Promise<Response>((_resolve, reject) => {
          const sig = input instanceof Request ? input.signal : init?.signal;
          const onAbort = () =>
            reject(Object.assign(new Error("The operation was aborted."), { name: "AbortError" }));
          if (sig?.aborted) {
            onAbort();
            return;
          }
          sig?.addEventListener("abort", onAbort, { once: true });
        }),
    });
    setTimeout(() => ac.abort(), 15);
    await expect(
      abortClient.systemOne({
        state: "x",
        questions: { q: QuestionBuilder.noul("?") },
        signal: ac.signal,
      }),
    ).rejects.toMatchObject({ kind: "timeout" });
  });

  it("isolates per-question refusal answers and maps HTTP errors cleanly", async () => {
    const refusalClient = new JevClient({
      provider: "openrouter",
      apiKey: "or-key",
      baseUrl: "https://openrouter.ai",
      model: "typesafe/jev-latest",
      retry: { maxRetries: 0 },
      fetch: async () =>
        jsonResponse({
          model: "typesafe/jev-latest",
          answers: {
            ok_q: { type: "noul", noul: 0.88 },
            blocked_q: { type: "refusal" },
          },
          usage: { input_tokens: 1, output_tokens: 0 },
        }),
    });

    const partial = await refusalClient.systemOne({
      state: "x",
      questions: {
        ok_q: QuestionBuilder.noul("ok?"),
        blocked_q: QuestionBuilder.noul("blocked?"),
      },
    });
    expect(partial.answers.ok_q).toEqual({ type: "noul", probability: 0.88 });
    expect(partial.answers.blocked_q).toEqual({ type: "refusal" });

    const errorClient = new JevClient({
      provider: "openrouter",
      apiKey: "bad",
      baseUrl: "https://openrouter.ai",
      model: "typesafe/jev-latest",
      retry: { maxRetries: 0 },
      fetch: async () =>
        jsonResponse({ error: { message: "No auth credentials found", code: 401 } }, 401),
    });

    let caught: unknown;
    try {
      await errorClient.systemOne({
        state: "x",
        questions: { q: QuestionBuilder.noul("?") },
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(JevError);
    expect((caught as JevError).kind).toBe("api");
    expect((caught as JevError).status).toBe(401);
  });

  it("defaults timeoutMs to 10_000ms", () => {
    expect(DEFAULT_REQUEST_TIMEOUT_MS).toBe(10_000);
    const client = new JevClient({
      provider: "openrouter",
      apiKey: "or-key",
      baseUrl: "https://openrouter.ai",
      model: "typesafe/jev-latest",
    });
    expect(client.config.timeoutMs).toBe(10_000);
  });

  it("enforces timeoutMs even when request.signal is also provided", async () => {
    const callerAc = new AbortController();
    const client = new JevClient({
      provider: "openrouter",
      apiKey: "or-key",
      baseUrl: "https://openrouter.ai",
      model: "typesafe/jev-latest",
      timeoutMs: 40,
      fetch: async (input, init) =>
        new Promise<Response>((_resolve, reject) => {
          const sig = input instanceof Request ? input.signal : init?.signal;
          const onAbort = () => reject(sig?.reason ?? new Error("aborted"));
          if (sig?.aborted) {
            onAbort();
            return;
          }
          sig?.addEventListener("abort", onAbort, { once: true });
        }),
    });

    let caught: unknown;
    try {
      await client.systemOne({
        state: "x",
        questions: { q: QuestionBuilder.noul("?") },
        signal: callerAc.signal,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(JevError);
    expect((caught as JevError).kind).toBe("timeout");
    expect((caught as JevError).message).toContain("40ms");
    expect(callerAc.signal.aborted).toBe(false);
  });

  it("maps custom request.signal abort reason to JevError timeout instead of connection", async () => {
    const ac = new AbortController();
    const client = new JevClient({
      provider: "openrouter",
      apiKey: "or-key",
      baseUrl: "https://openrouter.ai",
      model: "typesafe/jev-latest",
      fetch: async (input, init) =>
        new Promise<Response>((_resolve, reject) => {
          const sig = input instanceof Request ? input.signal : init?.signal;
          const onAbort = () => reject(sig?.reason ?? new Error("aborted"));
          if (sig?.aborted) {
            onAbort();
            return;
          }
          sig?.addEventListener("abort", onAbort, { once: true });
        }),
    });

    setTimeout(() => ac.abort(new Error("Session closed")), 15);
    let caught: unknown;
    try {
      await client.systemOne({
        state: "x",
        questions: { q: QuestionBuilder.noul("?") },
        signal: ac.signal,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(JevError);
    expect((caught as JevError).kind).toBe("timeout");
    expect((caught as JevError).message).toContain("Session closed");
  });

  it("disables retries by default when retry is omitted and does not retry HTTP 500", async () => {
    let attempts = 0;
    const client = new JevClient({
      provider: "openrouter",
      apiKey: "or-key",
      baseUrl: "https://openrouter.ai",
      model: "typesafe/jev-latest",
      fetch: async () => {
        attempts += 1;
        return jsonResponse({ error: { message: "upstream boom", code: 500 } }, 500);
      },
    });

    let caught: unknown;
    try {
      await client.systemOne({
        state: "x",
        questions: { q: QuestionBuilder.noul("?") },
      });
    } catch (err) {
      caught = err;
    }

    expect(attempts).toBe(1);
    expect(caught).toBeInstanceOf(JevError);
    expect((caught as JevError).kind).toBe("api");
    expect((caught as JevError).status).toBe(500);
  });
});
