import { JevError } from "./error.js";
import type { JevProvider } from "./types.js";

export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

export function isValidBaseUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!/^https?:\/\/[^/\s]/i.test(trimmed) || /\s/.test(trimmed)) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.hostname.length > 0
    );
  } catch {
    return false;
  }
}

export function isValidApiKey(raw: string): boolean {
  return /^[\x21-\x7e]+$/.test(raw);
}

export interface RetryConfig {
  maxRetries: number;
  backoffInitialMs: number;
  backoffMaxMs: number;
  backoffJitter: number;
}

export interface JevAdapterConfig {
  provider: JevProvider;
  apiKey?: string;
  baseUrl: string;
  model: string;
  timeoutMs: number;
  longContext: boolean;
  headers?: Record<string, string>;
  compression?: "zstd" | false;
  retry?: Partial<RetryConfig>;
  fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
}

export interface CreateJevConfigInput {
  provider: JevProvider;
  apiKey?: string;
  baseUrl: string;
  model: string;
  timeoutMs?: number;
  longContext?: boolean;
  headers?: Record<string, string>;
  compression?: "zstd" | false;
  retry?: Partial<RetryConfig>;
  fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
}

export function resolveAdapterConfig(input: CreateJevConfigInput): JevAdapterConfig {
  if (!input.provider) {
    throw JevError.config('provider is required and must be "typesafe" or "openrouter".');
  }
  if (typeof input.baseUrl !== "string" || input.baseUrl.trim().length === 0) {
    throw JevError.config("base_url is required and must not be empty.");
  }
  if (typeof input.model !== "string" || input.model.trim().length === 0) {
    throw JevError.config("model is required and must not be empty.");
  }

  const provider: JevProvider = input.provider;
  const baseUrl = input.baseUrl.trim();
  const model = input.model.trim();
  const timeoutMs = input.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const config: JevAdapterConfig = {
    provider,
    apiKey: input.apiKey,
    baseUrl,
    model,
    timeoutMs,
    longContext: input.longContext ?? true,
    headers: input.headers,
    compression: input.compression,
    retry: input.retry,
    fetch: input.fetch,
  };
  validateAdapterConfig(config);
  return config;
}

export function validateAdapterConfig(config: JevAdapterConfig): void {
  if (config.provider !== "typesafe" && config.provider !== "openrouter") {
    throw JevError.config(
      `provider must be "typesafe" or "openrouter", got ${JSON.stringify(config.provider)}.`,
    );
  }
  const base = config.baseUrl.trim();
  if (base.length === 0) {
    throw JevError.config("base_url must not be empty.");
  }
  if (!isValidBaseUrl(base)) {
    throw JevError.config(
      `base_url must be a valid http:// or https:// URL, got ${JSON.stringify(base)}.`,
    );
  }
  if (config.apiKey !== undefined) {
    if (config.apiKey.length === 0) {
      throw JevError.config(
        "api_key must not be empty when provided; omit it for an unauthenticated endpoint.",
      );
    }
    if (!isValidApiKey(config.apiKey)) {
      throw JevError.config(
        "api_key must contain only printable ASCII characters without whitespace.",
      );
    }
  }
  if (config.model.trim().length === 0) {
    throw JevError.config("model must not be empty.");
  }
  if (!Number.isFinite(config.timeoutMs) || config.timeoutMs <= 0) {
    throw JevError.config("timeout must be a positive, finite duration.");
  }
}

export function normalizeTypeSafeBaseUrl(baseUrl: string): string {
  let trimmed = baseUrl.trim().replace(/\/+$/, "");
  for (const suffix of ["/v1/systemone", "/v1/models", "/v1"]) {
    if (trimmed.endsWith(suffix)) {
      trimmed = trimmed.slice(0, trimmed.length - suffix.length);
      break;
    }
  }
  return trimmed;
}

export function normalizeOpenRouterServerUrl(baseUrl: string): string {
  let trimmed = baseUrl.trim().replace(/\/+$/, "");
  for (const suffix of [
    "/api/alpha/decisions",
    "/api/v1/systemone",
    "/api/v1",
    "/api",
    "/v1",
  ]) {
    if (trimmed.endsWith(suffix)) {
      trimmed = trimmed.slice(0, trimmed.length - suffix.length);
      break;
    }
  }
  return trimmed;
}
