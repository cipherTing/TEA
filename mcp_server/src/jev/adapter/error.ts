export type JevErrorKind =
  | "config"
  | "api"
  | "connection"
  | "timeout"
  | "invalid_response"
  | "io";

export interface ApiErrorMeta {
  status: number;
  body: unknown;
  message: string;
  requestId?: string;
  retryAfterMs?: number;
  endpoint: string;
}

const MAX_ERROR_BODY = 200;

export class JevError extends Error {
  readonly kind: JevErrorKind;
  readonly apiMeta?: ApiErrorMeta;

  private constructor(kind: JevErrorKind, message: string, apiMeta?: ApiErrorMeta) {
    super(message);
    this.name = "JevError";
    this.kind = kind;
    this.apiMeta = apiMeta;
  }

  static config(message: string): JevError {
    return new JevError("config", message);
  }

  static api(meta: Omit<ApiErrorMeta, "message"> & { message?: string }): JevError {
    const resolvedMessage =
      meta.message ?? extractMessage(meta.body) ?? fallbackMessage(meta.body);
    const full: ApiErrorMeta = {
      status: meta.status,
      body: meta.body,
      message: resolvedMessage,
      requestId: meta.requestId,
      retryAfterMs: meta.retryAfterMs,
      endpoint: meta.endpoint,
    };
    const suffix = full.requestId ? ` (request_id=${full.requestId})` : "";
    return new JevError("api", `${full.endpoint}: ${full.status} ${full.message}${suffix}`, full);
  }

  static connection(message: string): JevError {
    return new JevError("connection", message);
  }

  static timeout(message: string): JevError {
    return new JevError("timeout", message);
  }

  static invalidResponse(message: string): JevError {
    return new JevError("invalid_response", message);
  }

  static io(message: string): JevError {
    return new JevError("io", message);
  }

  get status(): number | undefined {
    return this.apiMeta?.status;
  }

  get requestId(): string | undefined {
    return this.apiMeta?.requestId;
  }

  get retryAfterMs(): number | undefined {
    return this.apiMeta?.retryAfterMs;
  }

  get rawMessage(): string {
    return this.apiMeta?.message ?? this.message;
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * First sensible sentence in an error body: `error`, `message`, or `detail`.
 */
export function extractMessage(body: unknown): string | undefined {
  if (typeof body === "string") {
    return body.length > 0 ? body : undefined;
  }
  if (!isPlainObject(body)) {
    return undefined;
  }
  const errField = body.error;
  if (typeof errField === "string") {
    return errField;
  }
  if (isPlainObject(errField) && typeof errField.message === "string") {
    return errField.message;
  }
  if (typeof body.message === "string") {
    return body.message;
  }
  const detail = body.detail;
  if (typeof detail === "string") {
    return detail;
  }
  if (isPlainObject(detail) && typeof detail.message === "string") {
    return detail.message;
  }
  if (Array.isArray(detail)) {
    const parts: string[] = [];
    for (const entry of detail) {
      if (!isPlainObject(entry) || typeof entry.msg !== "string") {
        continue;
      }
      const loc = Array.isArray(entry.loc)
        ? entry.loc
            .filter(
              (item): item is string | number =>
                (typeof item === "string" && item !== "body") || typeof item === "number",
            )
            .map(String)
            .join(".")
        : "";
      parts.push(loc ? `${loc}: ${entry.msg}` : entry.msg);
    }
    if (parts.length > 0) {
      return parts.join("; ");
    }
  }
  return undefined;
}

export function fallbackMessage(body: unknown): string {
  if (body === null || body === undefined) {
    return "status code (no body)";
  }
  const text = typeof body === "string" ? body : JSON.stringify(body);
  if (text.length > MAX_ERROR_BODY) {
    return `${text.slice(0, MAX_ERROR_BODY)}…`;
  }
  return text;
}

export function getHeader(
  headers: Headers | Record<string, string> | undefined,
  name: string,
): string | undefined {
  if (!headers) {
    return undefined;
  }
  if (headers instanceof Headers) {
    return headers.get(name) ?? undefined;
  }
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      return v;
    }
  }
  return undefined;
}

export function parseRetryAfterMs(
  headers: Headers | Record<string, string> | undefined,
  nowMs: number = Date.now(),
): number | undefined {
  const msRaw = getHeader(headers, "retry-after-ms");
  if (msRaw !== undefined) {
    const parsed = Number(msRaw.trim());
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.floor(parsed);
    }
  }
  const raw = getHeader(headers, "retry-after");
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const seconds = Number(trimmed);
  if (!Number.isNaN(seconds)) {
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.floor(seconds * 1000);
    }
    return undefined;
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    return Math.max(0, dateMs - nowMs);
  }
  return undefined;
}

function tryParseJson(raw: unknown): unknown {
  if (typeof raw !== "string") {
    return raw;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return raw;
  }
}

function formatErrorWithCause(err: unknown, fallback: string): string {
  const detail = extractCauseDetail(err);
  return detail ?? fallback;
}

/**
 * Recursively collects safe diagnostic details (code + message) across nested `err.cause` chains.
 */
export function extractCauseDetail(err: unknown, maxDepth = 4): string | undefined {
  if (typeof err === "string") {
    const trimmed = err.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (!err || typeof err !== "object") {
    return undefined;
  }
  const seen = new WeakSet<object>();
  const parts: string[] = [];
  let cursor: unknown = err;
  for (let depth = 0; depth < maxDepth && cursor && typeof cursor === "object"; depth += 1) {
    if (seen.has(cursor)) {
      break;
    }
    seen.add(cursor);
    const rec = cursor as Record<string, unknown>;
    const code = typeof rec.code === "string" && rec.code.trim().length > 0 ? rec.code.trim() : undefined;
    const msg = typeof rec.message === "string" && rec.message.trim().length > 0 ? rec.message.trim() : undefined;
    let entry: string | undefined;
    if (code && msg) {
      entry = msg.includes(code) ? msg : `${code}: ${msg}`;
    } else {
      entry = msg ?? code;
    }
    if (entry && !parts.some((existing) => existing === entry || existing.includes(entry))) {
      parts.push(entry);
    }
    cursor = rec.cause;
  }
  if (parts.length === 0) {
    return undefined;
  }
  return parts.join(" <- ");
}

export function normalizeTypeSafeError(err: unknown, endpoint: string): JevError {
  if (err instanceof JevError) {
    return err;
  }
  if (err && typeof err === "object") {
    const rec = err as Record<string, unknown>;
    const name = typeof rec.name === "string" ? rec.name : "";
    if (
      name === "APITimeoutError" ||
      name === "APIUserAbortError" ||
      name === "AbortError" ||
      name === "TimeoutError"
    ) {
      return JevError.timeout(formatErrorWithCause(err, "请求超时。"));
    }
    if (name === "APIConnectionError") {
      return JevError.connection(formatErrorWithCause(err, "无法连接快速意图识别服务。"));
    }
    if (typeof rec.status === "number") {
      const headers = rec.headers instanceof Headers ? rec.headers : undefined;
      const body = rec.body === undefined ? null : rec.body;
      return JevError.api({
        status: rec.status,
        body,
        requestId:
          typeof rec.requestId === "string"
            ? rec.requestId
            : getHeader(headers, "x-typesafe-request-id"),
        retryAfterMs:
          typeof rec.retryAfterMs === "number"
            ? rec.retryAfterMs
            : parseRetryAfterMs(headers),
        endpoint,
      });
    }
    if (name === "TypeSafeError") {
      return JevError.config(formatErrorWithCause(err, String(err)));
    }
  }
  return JevError.connection(formatErrorWithCause(err, String(err)));
}

export function normalizeOpenRouterError(err: unknown, endpoint: string): JevError {
  if (err instanceof JevError) {
    return err;
  }
  if (err && typeof err === "object") {
    const rec = err as Record<string, unknown>;
    const name = typeof rec.name === "string" ? rec.name : "";
    if (
      name === "RequestTimeoutError" ||
      name === "RequestAbortedError" ||
      name === "AbortError" ||
      name === "TimeoutError"
    ) {
      return JevError.timeout(formatErrorWithCause(err, "请求超时。"));
    }
    if (name === "ConnectionError" || name === "UnexpectedClientError") {
      return JevError.connection(formatErrorWithCause(err, "无法连接快速意图识别服务。"));
    }
    if (name === "InvalidRequestError" || name === "SDKValidationError") {
      return JevError.config(formatErrorWithCause(err, String(err)));
    }
    if (name === "ResponseValidationError") {
      return JevError.invalidResponse(formatErrorWithCause(err, "响应格式异常。"));
    }
    if (typeof rec.statusCode === "number") {
      const headers = rec.headers instanceof Headers ? rec.headers : undefined;
      const parsedBody =
        rec.body !== undefined
          ? tryParseJson(rec.body)
          : rec.error !== undefined
            ? { error: rec.error }
            : null;
      return JevError.api({
        status: rec.statusCode,
        body: parsedBody,
        requestId: getHeader(headers, "x-request-id") ?? getHeader(headers, "x-typesafe-request-id"),
        retryAfterMs: parseRetryAfterMs(headers),
        endpoint,
      });
    }
  }
  return JevError.connection(formatErrorWithCause(err, String(err)));
}
