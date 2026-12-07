import { HTTPClient, OpenRouter, type Fetcher } from "@openrouter/sdk";
import type {
  DecisionsImageAsset,
  DecisionsRequest,
  Questions as OrQuestion,
} from "@openrouter/sdk/models";
import { formatApiName } from "../assets.js";
import { normalizeOpenRouterServerUrl, type JevAdapterConfig } from "../config.js";
import { extractCauseDetail, JevError, normalizeOpenRouterError } from "../error.js";
import {
  normalizeRawAnswers,
  partitionReferencedImages,
  type ImageLike,
  type JsonValue,
  type Question,
  type SystemOneResponse,
} from "../types.js";
import type { PreparedSystemOneRequest, ProviderAdapter } from "./types.js";

function cloneJson(value: JsonValue): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function attachImagesToOpenRouterState(
  state: JsonValue,
  images: ImageLike[],
): string | Record<string, unknown> | unknown[] {
  const cloned = cloneJson(state);
  if (images.length === 0) {
    return cloned as string | Record<string, unknown> | unknown[];
  }
  const imageParts = images.map((img) => ({
    type: "image_url",
    image_url: { url: img.toDataUrl() },
  }));
  if (Array.isArray(cloned)) {
    return [...cloned, ...imageParts];
  }
  return [cloned, ...imageParts];
}

function mapQuestionToOpenRouter(q: Question): OrQuestion {
  switch (q.type) {
    case "noul": {
      const criteria = q.criteria
        ? {
            ...(q.criteria.true !== undefined ? { true: cloneJson(q.criteria.true) } : {}),
            ...(q.criteria.false !== undefined ? { false: cloneJson(q.criteria.false) } : {}),
          }
        : undefined;
      return {
        type: "noul",
        ...(q.instructions !== undefined && q.instructions !== null
          ? { instructions: cloneJson(q.instructions) }
          : {}),
        ...(criteria && Object.keys(criteria).length > 0 ? { criteria } : {}),
      } as OrQuestion;
    }
    case "choice":
      return {
        type: "choice",
        ...(q.instructions !== null ? { instructions: cloneJson(q.instructions) } : {}),
        criteria: cloneJson(q.criteria) as Record<string, unknown>,
      } as OrQuestion;
    case "score":
      return {
        type: "score",
        ...(q.instructions !== null ? { instructions: cloneJson(q.instructions) } : {}),
        criteria: cloneJson(q.criteria) as unknown[],
      } as OrQuestion;
    case "box":
      return {
        type: "box",
        instructions: cloneJson(q.instructions ?? "") as string | Record<string, unknown> | unknown[],
      } as OrQuestion;
  }
}

export class OpenRouterProvider implements ProviderAdapter {
  readonly name = "openrouter" as const;
  private readonly config: JevAdapterConfig;
  private readonly client: OpenRouter;
  private readonly endpointUrl: string;

  constructor(config: JevAdapterConfig) {
    this.config = config;
    const serverURL = normalizeOpenRouterServerUrl(config.baseUrl);
    this.endpointUrl = `${serverURL}/api/alpha/decisions`;

    const httpClient = config.fetch
      ? new HTTPClient({ fetcher: config.fetch as unknown as Fetcher })
      : undefined;

    const retryConfig =
      !config.retry || config.retry.maxRetries === 0
        ? ({ strategy: "none" } as const)
        : ({
            strategy: "backoff",
            backoff: {
              initialInterval: config.retry.backoffInitialMs ?? 500,
              maxInterval: config.retry.backoffMaxMs ?? 5000,
              exponent: 2,
              maxElapsedTime: Math.min(30_000, config.timeoutMs),
            },
            retryConnectionErrors: false,
          } as const);

    this.client = new OpenRouter({
      apiKey: config.apiKey ?? "",
      serverURL,
      timeoutMs: config.timeoutMs,
      ...(httpClient ? { httpClient } : {}),
      retryConfig,
    });
  }

  async systemOne(request: PreparedSystemOneRequest): Promise<SystemOneResponse> {
    const { referenced, unreferenced } = partitionReferencedImages(
      request.state,
      request.questions,
      request.images,
    );

    const assets: Record<string, DecisionsImageAsset> = {};
    for (const img of referenced) {
      const format = formatApiName(img.format);
      if (!format) {
        throw JevError.config(
          `image asset ${JSON.stringify(img.reference)} has unsupported format; expected PNG or JPEG.`,
        );
      }
      assets[img.reference] = {
        type: "image",
        dataBase64: img.toBase64(),
        format,
      };
    }

    const state = attachImagesToOpenRouterState(request.state, unreferenced);
    const questions: Record<string, OrQuestion> = {};
    for (const [id, q] of Object.entries(request.questions)) {
      questions[id] = mapQuestionToOpenRouter(q);
    }

    const decisionsRequest: DecisionsRequest = {
      model: request.model ?? this.config.model,
      state,
      questions,
      ...(Object.keys(assets).length > 0 ? { assets } : {}),
    };

    const headers: Record<string, string> = {
      "TypeSafe-Danger-Zone-Images": "true",
      ...(this.config.longContext ? { "TypeSafe-Danger-Zone-Long-Context": "true" } : {}),
      ...this.config.headers,
      ...request.headers,
    };

    const effectiveTimeoutMs = request.timeoutMs ?? this.config.timeoutMs;
    const timeoutSignal = AbortSignal.timeout(effectiveTimeoutMs);
    const signal = request.signal
      ? AbortSignal.any([request.signal, timeoutSignal])
      : timeoutSignal;

    try {
      const res = await this.client.alpha.decisions.create(
        { decisionsRequest },
        {
          timeoutMs: effectiveTimeoutMs,
          fetchOptions: {
            headers,
            signal,
          },
        },
      );

      const answers = normalizeRawAnswers(
        res.answers as unknown as Record<string, unknown>,
      );

      return {
        model: res.model,
        answers,
        usage: {
          inputTokens: res.usage?.inputTokens ?? 0,
          outputTokens: res.usage?.outputTokens ?? 0,
        },
      };
    } catch (err) {
      if (timeoutSignal.aborted) {
        throw JevError.timeout(`Request timed out after ${effectiveTimeoutMs}ms.`);
      }
      if (request.signal?.aborted) {
        throw JevError.timeout(extractCauseDetail(request.signal.reason) ?? "Request aborted.");
      }
      throw normalizeOpenRouterError(err, `POST ${this.endpointUrl}`);
    }
  }
}
