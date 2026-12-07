import {
  TypeSafeClient,
  image as toTsImage,
  type Asset as TsAsset,
  type ContentValue as TsContentValue,
  type EntryType as TsEntryType,
  type Fetch as TsFetch,
  type Question as TsQuestion,
  type Questions as TsQuestions,
  type SystemOneRequest as TsSystemOneRequest,
} from "@typesafe-ai/sdk";
import { normalizeTypeSafeBaseUrl, type JevAdapterConfig } from "../config.js";
import { isPlainObject, normalizeTypeSafeError } from "../error.js";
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

function attachUnreferencedImages(
  state: JsonValue,
  unreferenced: ImageLike[],
  toAsset: (img: ImageLike) => TsAsset,
): TsEntryType {
  if (unreferenced.length === 0) {
    return cloneJson(state) as TsEntryType;
  }
  const cloned = cloneJson(state);
  if (Array.isArray(cloned)) {
    return [...(cloned as TsContentValue[]), ...unreferenced.map(toAsset)];
  }
  const obj: { [key: string]: TsContentValue } = isPlainObject(cloned)
    ? ({ ...cloned } as { [key: string]: TsContentValue })
    : { context: cloned as TsContentValue };

  unreferenced.forEach((img, index) => {
    let key = index === 0 ? "__tea_jev_image" : `__tea_jev_image_${index}`;
    while (Object.prototype.hasOwnProperty.call(obj, key)) {
      key += "_";
    }
    obj[key] = toAsset(img);
  });
  return obj;
}

function mapQuestionToTypeSafe(q: Question): TsQuestion {
  switch (q.type) {
    case "noul": {
      const out: {
        type: "noul";
        instructions?: TsEntryType;
        criteria?: { true?: TsEntryType; false?: TsEntryType };
      } = { type: "noul" };
      if (q.instructions !== undefined) {
        out.instructions = cloneJson(q.instructions) as TsEntryType;
      }
      if (q.criteria !== undefined) {
        out.criteria = {};
        if (q.criteria.true !== undefined) {
          out.criteria.true = cloneJson(q.criteria.true) as TsEntryType;
        }
        if (q.criteria.false !== undefined) {
          out.criteria.false = cloneJson(q.criteria.false) as TsEntryType;
        }
      }
      return out as TsQuestion;
    }
    case "choice":
      return {
        type: "choice",
        instructions: cloneJson(q.instructions) as TsEntryType,
        criteria: cloneJson(q.criteria) as Record<string, TsEntryType>,
      };
    case "score":
      return {
        type: "score",
        instructions: cloneJson(q.instructions) as TsEntryType,
        criteria: cloneJson(q.criteria) as [TsEntryType, TsEntryType, ...TsEntryType[]],
      };
    case "box":
      return {
        type: "box",
        instructions: cloneJson(q.instructions) as TsEntryType,
      };
  }
}

export class JevOfficialProvider implements ProviderAdapter {
  readonly name = "typesafe" as const;
  private readonly config: JevAdapterConfig;
  private readonly client: TypeSafeClient;
  private readonly endpointUrl: string;

  constructor(config: JevAdapterConfig) {
    this.config = config;
    const baseURL = normalizeTypeSafeBaseUrl(config.baseUrl);
    this.endpointUrl = `${baseURL}/v1/systemone`;

    const defaultHeaders: Record<string, string> = {
      "TypeSafe-Danger-Zone-Images": "true",
      ...(config.longContext ? { "TypeSafe-Danger-Zone-Long-Context": "true" } : {}),
      ...config.headers,
    };

    this.client = new TypeSafeClient({
      apiKey: config.apiKey ?? "unauthenticated",
      baseURL,
      defaultModel: config.model,
      timeout: config.timeoutMs,
      defaultHeaders,
      logLevel: "off",
      ...(config.compression !== undefined ? { compression: config.compression } : {}),
      ...(config.retry
        ? {
            retry: {
              ...(config.retry.maxRetries !== undefined
                ? { maxRetries: config.retry.maxRetries }
                : {}),
              ...(config.retry.backoffInitialMs !== undefined
                ? { backoffInitialMs: config.retry.backoffInitialMs }
                : {}),
              ...(config.retry.backoffMaxMs !== undefined
                ? { backoffMaxMs: config.retry.backoffMaxMs }
                : {}),
              ...(config.retry.backoffJitter !== undefined
                ? { backoffJitter: config.retry.backoffJitter }
                : {}),
            },
          }
        : {}),
      ...(config.fetch ? { fetch: config.fetch as unknown as TsFetch } : {}),
    });
  }

  async systemOne(request: PreparedSystemOneRequest): Promise<SystemOneResponse> {
    const { referenced, unreferenced } = partitionReferencedImages(
      request.state,
      request.questions,
      request.images,
    );

    const toAsset = (img: ImageLike): TsAsset =>
      toTsImage(new Uint8Array(img.data));

    const tsAssets: Record<string, TsAsset> = {};
    for (const img of referenced) {
      tsAssets[img.reference] = toAsset(img);
    }

    const stateValue = attachUnreferencedImages(request.state, unreferenced, toAsset);
    const tsQuestions: TsQuestions = {};
    for (const [id, q] of Object.entries(request.questions)) {
      tsQuestions[id] = mapQuestionToTypeSafe(q);
    }

    const tsReq: TsSystemOneRequest = {
      state: stateValue as NonNullable<TsEntryType>,
      questions: tsQuestions,
      model: request.model ?? this.config.model,
      ...(Object.keys(tsAssets).length > 0 ? { assets: tsAssets } : {}),
    };

    try {
      const res = await this.client.systemOne(tsReq, {
        ...(request.timeoutMs !== undefined ? { timeout: request.timeoutMs } : {}),
        ...(request.headers ? { headers: request.headers } : {}),
        ...(request.signal ? { signal: request.signal } : {}),
      });

      const answers = normalizeRawAnswers(
        res.answers as unknown as Record<string, unknown>,
      );

      return {
        model: res.model,
        answers,
        usage: {
          inputTokens: res.usage?.input_tokens ?? 0,
          outputTokens: res.usage?.output_tokens ?? 0,
        },
      };
    } catch (err) {
      throw normalizeTypeSafeError(err, `POST ${this.endpointUrl}`);
    }
  }
}
