import {
  CreateJevConfigInput,
  DEFAULT_REQUEST_TIMEOUT_MS,
  JEV_PROVIDERS,
  JevProvider,
  isValidApiKey,
  isValidBaseUrl,
  resolveAdapterConfig,
} from "./adapter/index.js";
import { redactSensitiveText } from "./error.js";

export function parseProviderValue(raw: string, source: string): JevProvider {
  const normalized = raw.trim().toLowerCase();
  if ((JEV_PROVIDERS as readonly string[]).includes(normalized)) {
    return normalized as JevProvider;
  }
  throw new Error(
    `Invalid ${source} value "${raw}". Expected one of: ${JEV_PROVIDERS.join(", ")}.`,
  );
}

export interface McpJevConfig extends CreateJevConfigInput {
  provider: JevProvider;
  apiKey: string;
  baseUrl: string;
  model: string;
  timeoutMs: number;
  longContext: boolean;
}

export type JevConfigStatus =
  | { status: "configured"; config: McpJevConfig }
  | { status: "unconfigured"; missing: string[]; reason: string }
  | { status: "incomplete"; missing: string[]; invalid: string[]; reason: string };

const REQUIRED_ENV_KEYS = [
  "JEV_PROVIDER",
  "JEV_API_KEY",
  "JEV_BASE_URL",
  "JEV_MODEL",
] as const;

export function inspectJevConfig(
  env: NodeJS.ProcessEnv = process.env,
): JevConfigStatus {
  const rawProvider = env.JEV_PROVIDER?.trim();
  const rawApiKeyInput = env.JEV_API_KEY;
  const rawApiKey = rawApiKeyInput?.trim();
  const rawBaseUrl = env.JEV_BASE_URL?.trim();
  const rawModel = env.JEV_MODEL?.trim();
  const rawTimeout = env.JEV_TIMEOUT_MS?.trim();
  const rawLongCtx = env.JEV_LONG_CONTEXT?.trim();

  const missing: string[] = [];
  if (!rawProvider) missing.push("JEV_PROVIDER");
  if (!rawApiKey) missing.push("JEV_API_KEY");
  if (!rawBaseUrl) missing.push("JEV_BASE_URL");
  if (!rawModel) missing.push("JEV_MODEL");

  const anyConfigured = Boolean(
    rawProvider || rawApiKey || rawBaseUrl || rawModel || rawTimeout || rawLongCtx,
  );
  if (!anyConfigured) {
    return {
      status: "unconfigured",
      missing: [...REQUIRED_ENV_KEYS],
      reason: `缺少必填环境变量：${REQUIRED_ENV_KEYS.join(", ")}。`,
    };
  }

  const invalid: string[] = [];
  const invalidReasons: string[] = [];

  let provider: JevProvider | undefined;
  if (rawProvider) {
    try {
      provider = parseProviderValue(rawProvider, "JEV_PROVIDER");
    } catch (err) {
      invalid.push("JEV_PROVIDER");
      invalidReasons.push(err instanceof Error ? err.message : "Invalid JEV_PROVIDER.");
    }
  }

  if (rawApiKey && !isValidApiKey(rawApiKeyInput!)) {
    invalid.push("JEV_API_KEY");
    invalidReasons.push(
      "Invalid JEV_API_KEY. Expected printable ASCII characters without whitespace.",
    );
  }

  if (rawBaseUrl && !isValidBaseUrl(rawBaseUrl)) {
    invalid.push("JEV_BASE_URL");
    invalidReasons.push(
      `Invalid JEV_BASE_URL "${rawBaseUrl}". Expected valid http:// or https:// URL.`,
    );
  }

  let timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS;
  if (rawTimeout) {
    const parsed = /^\d+$/.test(rawTimeout) ? Number(rawTimeout) : Number.NaN;
    if (!Number.isSafeInteger(parsed) || parsed < 500 || parsed > 120_000) {
      invalid.push("JEV_TIMEOUT_MS");
      invalidReasons.push(
        `Invalid JEV_TIMEOUT_MS="${rawTimeout}". Expected integer milliseconds in 500..120000.`,
      );
    } else {
      timeoutMs = parsed;
    }
  }

  if (missing.length > 0 || invalid.length > 0) {
    const parts: string[] = [];
    if (missing.length > 0) {
      parts.push(`缺少必填环境变量：${missing.join(", ")}。`);
    }
    if (invalidReasons.length > 0) {
      parts.push(invalidReasons.join(" "));
    }
    return {
      status: "incomplete",
      missing,
      invalid,
      reason: parts.join(" "),
    };
  }

  const normalizedLongCtx = rawLongCtx?.toLowerCase();
  const longContext =
    normalizedLongCtx === undefined || normalizedLongCtx === ""
      ? true
      : normalizedLongCtx !== "false" && normalizedLongCtx !== "0";

  const config: McpJevConfig = {
    provider: provider!,
    apiKey: rawApiKey!,
    baseUrl: rawBaseUrl!,
    model: rawModel!,
    timeoutMs,
    longContext,
  };

  try {
    resolveAdapterConfig(config);
  } catch (err) {
    const detail = redactSensitiveText(
      err instanceof Error ? err.message : String(err),
      [config.apiKey],
    );
    return {
      status: "incomplete",
      missing: [],
      invalid: [],
      reason: detail || "Invalid JEV configuration.",
    };
  }

  return {
    status: "configured",
    config,
  };
}

export function resolveJevConfig(
  env: NodeJS.ProcessEnv = process.env,
): McpJevConfig {
  const inspected = inspectJevConfig(env);
  if (inspected.status === "configured") {
    return inspected.config;
  }
  throw new Error(inspected.reason);
}
