import { describe, expect, it } from "vitest";
import { ImageAsset, JevClient, JevError, QuestionBuilder } from "../../src/jev/adapter/index.js";

const PNG_SIG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

describe("JevOfficialProvider (@typesafe-ai/sdk)", () => {
  it("sends official multipart/request shape with preview headers enabled by default", async () => {
    const calls: Array<{ url: string; init: RequestInit; bodyText: string }> = [];
    const client = new JevClient({
      provider: "typesafe",
      apiKey: "ts-test-key",
      baseUrl: "https://api.typesafe.ai",
      model: "jev-latest",
      compression: false,
      retry: { maxRetries: 0 },
      fetch: async (input, init = {}) => {
        const bodyBuf =
          init.body instanceof Blob
            ? Buffer.from(await init.body.arrayBuffer()).toString("latin1")
            : init.body instanceof Uint8Array
              ? Buffer.from(init.body).toString("latin1")
              : typeof init.body === "string"
                ? init.body
                : String(init.body ?? "");
        calls.push({ url: String(input), init, bodyText: bodyBuf });
        return jsonResponse({
          model: "jev-latest",
          answers: {
            ok: { type: "noul", noul: 0.94 },
            target: {
              type: "box",
              box: { top: 0.1, bottom: 0.5, left: 0.2, right: 0.7 },
              confidence: null,
            },
          },
          usage: { input_tokens: 42, output_tokens: 7 },
        });
      },
    });

    const img = ImageAsset.fromBytes(PNG_SIG);
    const res = await client.systemOne({
      state: "Screen dump",
      images: [img],
      questions: {
        ok: QuestionBuilder.noul("Is OK shown?"),
        target: QuestionBuilder.box("the OK button"),
      },
    });

    expect(res.model).toBe("jev-latest");
    expect(res.answers.ok).toEqual({ type: "noul", probability: 0.94 });
    expect(res.answers.target).toEqual({
      type: "box",
      edges: { top: 0.1, bottom: 0.5, left: 0.2, right: 0.7 },
    });
    expect(res.usage).toEqual({ inputTokens: 42, outputTokens: 7 });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.typesafe.ai/v1/systemone");
    const hdrs = new Headers(calls[0].init.headers);
    expect(hdrs.get("authorization")).toBe("Bearer ts-test-key");
    expect(hdrs.get("typesafe-danger-zone-images")).toBe("true");
    expect(hdrs.get("typesafe-danger-zone-long-context")).toBe("true");
    expect(hdrs.get("content-type")?.startsWith("multipart/form-data; boundary=")).toBe(true);
    expect(calls[0].bodyText).toContain('name="request"');
    expect(calls[0].bodyText).toContain("image/png");
  });

  it("maps TypeSafe API errors cleanly", async () => {
    const client = new JevClient({
      provider: "typesafe",
      apiKey: "bad-key",
      baseUrl: "https://api.typesafe.ai",
      model: "jev-latest",
      compression: false,
      retry: { maxRetries: 0 },
      fetch: async () =>
        jsonResponse({ error: "invalid api key" }, 401, {
          "x-typesafe-request-id": "req-ts-401",
        }),
    });

    let caught: unknown;
    try {
      await client.systemOne({
        state: "hello",
        questions: { q: QuestionBuilder.noul("hi?") },
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(JevError);
    const je = caught as JevError;
    expect(je.kind).toBe("api");
    expect(je.status).toBe(401);
    expect(je.requestId).toBe("req-ts-401");
    expect(je.rawMessage).toBe("invalid api key");
  });

  it("forwards AbortSignal to abort in-flight TypeSafe requests", async () => {
    const ac = new AbortController();
    const client = new JevClient({
      provider: "typesafe",
      apiKey: "ts-test-key",
      baseUrl: "https://api.typesafe.ai",
      model: "jev-latest",
      compression: false,
      retry: { maxRetries: 0 },
      fetch: async (_input, init = {}) =>
        new Promise<Response>((_resolve, reject) => {
          const onAbort = () =>
            reject(Object.assign(new Error("The operation was aborted."), { name: "AbortError" }));
          if (init.signal?.aborted) {
            onAbort();
            return;
          }
          init.signal?.addEventListener("abort", onAbort, { once: true });
        }),
    });

    setTimeout(() => ac.abort(), 15);
    await expect(
      client.systemOne({
        state: "hello",
        questions: { q: QuestionBuilder.noul("hi?") },
        signal: ac.signal,
      }),
    ).rejects.toMatchObject({ kind: "timeout" });
  });
});
