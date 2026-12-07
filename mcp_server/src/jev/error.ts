import { JevError } from "./adapter/index.js";
import { DeviceError } from "../device/types.js";

export type ErrorCode =
  | "INVALID_INPUT"
  | "AUTHENTICATION_ERROR"
  | "RATE_LIMITED"
  | "UPSTREAM_OVERLOADED"
  | "UPSTREAM_TIMEOUT"
  | "UPSTREAM_ERROR"
  | "INVALID_RESPONSE"
  | "INTERNAL_ERROR";

const MAX_DIAGNOSTIC_CHARS = 320;

export function redactSensitiveText(
  text: string,
  extraSecrets?: readonly string[],
): string {
  let cleaned = text.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  if (extraSecrets) {
    for (const secret of extraSecrets) {
      if (typeof secret !== "string") continue;
      const trimmed = secret.trim();
      if (trimmed.length >= 4) {
        cleaned = cleaned.split(trimmed).join("[REDACTED]");
      }
    }
  }
  cleaned = cleaned
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, "Bearer [REDACTED]")
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^@\s/]+)@/g, "$1[REDACTED]@")
    .replace(/\b(?:sk|ts|or)[_-][A-Za-z0-9_-]{8,}\b/g, "[REDACTED]")
    .replace(/\b(api[_-]?key|token|secret)\s*([:=])\s*[^\s,;'"&)]+/gi, "$1$2[REDACTED]");

  if (cleaned.length > MAX_DIAGNOSTIC_CHARS) {
    return `${cleaned.slice(0, MAX_DIAGNOSTIC_CHARS)}…`;
  }
  return cleaned;
}

function appendDetail(prefix: string, rawDetail?: string, secrets?: readonly string[]): string {
  if (!rawDetail) return `${prefix}。`;
  const detail = redactSensitiveText(rawDetail, secrets);
  return detail ? `${prefix}: ${detail}` : `${prefix}。`;
}

export class ToolError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = "ToolError";
    this.code = code;
  }

  static fromJevError(error: unknown, secrets?: readonly string[]): ToolError {
    if (error instanceof ToolError) return error;
    if (!(error instanceof JevError)) {
      return new ToolError(
        "INTERNAL_ERROR",
        redactSensitiveText(error instanceof Error ? error.message : String(error), secrets),
      );
    }
    switch (error.kind) {
      case "config":
      case "io":
        return new ToolError("INVALID_INPUT", redactSensitiveText(error.message, secrets));
      case "timeout":
        return new ToolError(
          "UPSTREAM_TIMEOUT",
          appendDetail("快速判断服务请求超时", error.message, secrets),
        );
      case "connection":
        return new ToolError(
          "UPSTREAM_ERROR",
          appendDetail("无法连接到快速判断服务", error.message, secrets),
        );
      case "invalid_response":
        return new ToolError(
          "INVALID_RESPONSE",
          appendDetail("快速判断服务返回了无效响应", error.message, secrets),
        );
      case "api": {
        const status = error.status ?? 500;
        const bodyDetail = redactSensitiveText(error.rawMessage, secrets);
        const metaParts = [
          `HTTP ${status}${bodyDetail ? `: ${bodyDetail}` : ""}`,
          ...(error.requestId ? [`request_id=${error.requestId}`] : []),
          ...(error.retryAfterMs !== undefined ? [`retry_after_ms=${error.retryAfterMs}`] : []),
        ];
        const metaText = metaParts.join(", ");
        if (status === 401 || status === 403) {
          return new ToolError("AUTHENTICATION_ERROR", `快速判断服务认证失败 (${metaText})`);
        }
        if (status === 400 || status === 422) {
          return new ToolError("INVALID_INPUT", `快速判断服务拒绝了请求 (${metaText})`);
        }
        if (status === 429) {
          return new ToolError("RATE_LIMITED", `快速判断服务触发限流 (${metaText})`);
        }
        if (status === 529) {
          return new ToolError("UPSTREAM_OVERLOADED", `快速判断服务暂时过载 (${metaText})`);
        }
        return new ToolError("UPSTREAM_ERROR", `快速判断服务返回错误 (${metaText})`);
      }
    }
  }

  toDeviceError(): DeviceError {
    if (this.code === "INVALID_INPUT") {
      return DeviceError.failure("invalid_argument", this.message);
    }
    if (this.code === "UPSTREAM_TIMEOUT") {
      return DeviceError.timeout(this.message);
    }
    return DeviceError.failure("vision_error", `[${this.code}] ${this.message}`);
  }
}
