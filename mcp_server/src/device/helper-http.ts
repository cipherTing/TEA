import {
  type ScopedTimeout,
  abortableSleep,
  createScopedTimeout,
  currentAbortSignal,
  isAbortLikeError,
  isPlainObject,
} from "../abort.js";
import { TeaError, normalizeFailureCode } from "../errors.js";
import { failureSummary } from "../failure.js";
import { parseJsonObject } from "./process.js";
import {
  type Connection,
  type DeviceOp,
  type Frame,
  type TargetPlatform,
  type TransientWaitResult,
  type TreeCaptureOptions,
  helperSetupRequiredError,
} from "./types.js";

const BEST_EFFORT_LANDING_TIMEOUT_MS = 2_000;

export function abortableDeviceSleep(
  ms: number,
  signal?: AbortSignal,
  message = "Device operation cancelled.",
): Promise<void> {
  return abortableSleep(ms, signal, () => TeaError.cancelled(message));
}

export function buildTreeEndpoint(system: boolean, opts?: TreeCaptureOptions): string {
  const queryParts: string[] = [];
  if (system) {
    queryParts.push("system=1");
  }
  if (opts?.includeInvisible) {
    queryParts.push("invisible=1");
  }
  const windows = opts?.windows
    ? [...new Set(opts.windows.map((w) => w.trim()).filter((w) => w.length > 0))]
    : undefined;
  if (windows && windows.length > 0) {
    queryParts.push(`windows=${windows.map((id) => encodeURIComponent(id)).join(",")}`);
  }
  return queryParts.length > 0 ? `/tree?${queryParts.join("&")}` : "/tree";
}

// Older helpers accept this route but silently turn a duration into a tap.
export function checkElementDuration(
  platform: TargetPlatform,
  connection: Connection,
  op: DeviceOp,
  body: Record<string, unknown>,
): void {
  if (
    op === "click_element" &&
    body.duration_ms !== undefined &&
    connection.supportsClickElementDuration !== true
  ) {
    throw helperSetupRequiredError(
      platform,
      "The connected helper does not confirm support for timed element clicks.",
      connection.serial,
    );
  }
}

export function checkTargetedText(
  platform: TargetPlatform,
  connection: Connection,
  op: DeviceOp,
  body: Record<string, unknown>,
): void {
  if (op === "type_text" && body.ref !== undefined && connection.supportsTargetedText !== true) {
    throw helperSetupRequiredError(
      platform,
      "The connected helper does not confirm support for targeted element text entry.",
      connection.serial,
    );
  }
}

export function opPath(op: DeviceOp): string {
  switch (op) {
    case "resolve_target":
      return "/resolve_target";
    case "click_element":
      return "/click_element";
    case "click_screen":
      return "/click_screen";
    case "type_text":
      return "/text";
    case "swipe":
      return "/swipe";
    case "press_key":
      return "/key";
    case "wait_transient":
      return "/wait_transient";
    case "landing":
      return "/landing";
  }
}

export function computePerformBudgetMs(body: Record<string, unknown>, minBudgetMs = 6000): number {
  const rawWait =
    typeof body.timeout_ms === "number" && Number.isFinite(body.timeout_ms)
      ? Math.max(0, body.timeout_ms)
      : 0;
  const wait = Math.min(rawWait, 30_000);
  const rawDuration =
    typeof body.duration_ms === "number" && Number.isFinite(body.duration_ms)
      ? Math.max(0, body.duration_ms)
      : typeof body.duration === "number" && Number.isFinite(body.duration)
        ? Math.max(0, body.duration)
        : 0;
  const duration = Math.min(rawDuration, 10_000);
  const rawHoldStart =
    typeof body.hold_start_ms === "number" && Number.isFinite(body.hold_start_ms)
      ? Math.max(0, body.hold_start_ms)
      : 0;
  const rawHoldEnd =
    typeof body.hold_end_ms === "number" && Number.isFinite(body.hold_end_ms)
      ? Math.max(0, body.hold_end_ms)
      : body.hold_end === true
        ? 250
        : 0;
  const hold = Math.min(rawHoldStart, 5_000) + Math.min(rawHoldEnd, 2_000);
  return Math.max(wait + duration + hold + 3000, minBudgetMs);
}

export function parseScreenshotResponse(
  res: Response,
  bytes: Buffer,
  opts?: { requireDimensions?: boolean },
): Frame {
  if (bytes.length === 0) {
    throw TeaError.failure("screenshot_failed", "Helper returned an empty screenshot response.");
  }
  const numHeader = (name: string): number => {
    const raw = res.headers.get(name);
    if (!raw) return 0;
    const n = Number.parseInt(raw.trim(), 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  };
  const width = numHeader("X-Tea-Width");
  const height = numHeader("X-Tea-Height");
  if (opts?.requireDimensions && (width <= 0 || height <= 0)) {
    throw TeaError.failure(
      "screenshot_failed",
      "Helper /screenshot response is missing valid image dimensions.",
    );
  }
  const format = res.headers.get("X-Tea-Format")?.trim() || "jpeg";
  return {
    bytes,
    meta: { width, height, format },
  };
}

export function formatFetchErrorDetail(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const baseMsg = err.message || err.name || "fetch failed";
  const parts: string[] = [];
  const visited = new Set<object>([err]);
  let cur: unknown = (err as Error & { cause?: unknown }).cause;
  let depth = 0;
  while (cur !== undefined && cur !== null && depth < 6) {
    depth += 1;
    if (typeof cur === "object") {
      if (visited.has(cur)) break;
      visited.add(cur);
    }
    if (
      cur instanceof AggregateError &&
      Array.isArray(cur.errors) &&
      cur.errors.length > 0 &&
      !cur.message
    ) {
      cur = cur.errors[0];
      continue;
    }
    if (cur instanceof Error) {
      const rawCode = (cur as NodeJS.ErrnoException).code;
      const code = typeof rawCode === "string" ? rawCode.trim() : "";
      const cmsg = cur.message?.trim() ?? "";
      const entry = code && cmsg ? (cmsg.includes(code) ? cmsg : `${code}: ${cmsg}`) : code || cmsg;
      if (entry && entry !== baseMsg && !parts.includes(entry)) {
        parts.push(entry);
      }
      cur = (cur as Error & { cause?: unknown }).cause;
    } else if (isPlainObject(cur)) {
      const code = typeof cur.code === "string" ? cur.code.trim() : "";
      const cmsg = typeof cur.message === "string" ? cur.message.trim() : "";
      const entry = code && cmsg ? (cmsg.includes(code) ? cmsg : `${code}: ${cmsg}`) : code || cmsg;
      if (entry && entry !== baseMsg && !parts.includes(entry)) {
        parts.push(entry);
      }
      cur = cur.cause;
    } else {
      const s = String(cur).trim();
      if (s && s !== baseMsg && !parts.includes(s)) parts.push(s);
      break;
    }
  }
  return parts.length > 0 ? `${baseMsg} [${parts.join(" -> ")}]` : baseMsg;
}

export function requestError(
  err: unknown,
  endpointPath: string,
  budgetMs: number,
  externalSignal?: AbortSignal,
  extraDetail?: string | null,
): TeaError {
  if (externalSignal?.aborted) {
    return TeaError.cancelled(
      `Request ${endpointPath} cancelled; the device session is retained.`,
      { cause: err },
    );
  }
  if (isAbortLikeError(err)) {
    return TeaError.timeout(
      `Request ${endpointPath} timed out after ${budgetMs} ms; the device session is retained.`,
      { cause: err },
    );
  }
  const msg = formatFetchErrorDetail(err);
  const suffix = extraDetail?.trim() ? ` (${extraDetail.trim()})` : "";
  return TeaError.unreachable(`Request ${endpointPath} failed: ${msg}${suffix}`, { cause: err });
}

export function responseError(status: number, text: string): TeaError | null {
  const parsed = parseJsonObject(text);
  const errObj = isPlainObject(parsed?.error) ? parsed.error : null;

  const code =
    typeof errObj?.code === "string" && errObj.code.length > 0 ? errObj.code : "command_failed";

  const message =
    typeof errObj?.message === "string"
      ? errObj.message
      : failureSummary(code, "The device reported a command failure.");

  if (status === 401 || status === 403) {
    return TeaError.authentication(message);
  }
  if (status === 408 || status === 504 || code === "timeout") {
    const timeoutMsg =
      typeof errObj?.message === "string"
        ? errObj.message
        : failureSummary("timeout", "The device operation timed out.");
    return TeaError.timeout(timeoutMsg);
  }
  if (status === 404 || status === 502 || status === 503) {
    return TeaError.unreachable(message);
  }
  if (status < 200 || status >= 300 || parsed?.ok === false) {
    return TeaError.failure(normalizeFailureCode(code), message);
  }
  return null;
}

export function parseTransientWaitResult(raw: string): TransientWaitResult {
  const parsed = parseJsonObject(raw);
  if (!parsed || typeof parsed.matched !== "boolean" || typeof parsed.timed_out !== "boolean") {
    throw TeaError.command("Helper returned an invalid /wait_transient response.");
  }
  const elapsedMs =
    typeof parsed.elapsed_ms === "number" && Number.isFinite(parsed.elapsed_ms)
      ? Math.max(0, Math.round(parsed.elapsed_ms))
      : 0;
  if (parsed.matched) {
    const kind =
      parsed.kind === "toast" || parsed.kind === "notification" ? parsed.kind : undefined;
    const text = typeof parsed.text === "string" ? parsed.text : undefined;
    return {
      matched: true,
      timedOut: false,
      ...(kind ? { kind } : {}),
      ...(text !== undefined ? { text } : {}),
      elapsedMs,
    };
  }
  return {
    matched: false,
    timedOut: parsed.timed_out,
    elapsedMs,
  };
}

export interface HelperHttpRequestOptions {
  baseUrl: string;
  endpointPath: string;
  body: unknown | null;
  budgetMs: number;
  fetchImpl?: typeof globalThis.fetch;
  getHeaders?: () => Record<string, string>;
  onUnauthorizedRetry?: () => Promise<boolean>;
  getFailureDetail?: () => string | null;
}

async function requestHelperResponse(
  opts: HelperHttpRequestOptions,
): Promise<{ response: Response; scoped: ScopedTimeout }> {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const extSignal = currentAbortSignal();
  if (extSignal?.aborted) {
    throw TeaError.cancelled(
      `Request ${opts.endpointPath} cancelled; the device session is retained.`,
    );
  }

  const deadlineMs = Date.now() + Math.max(0, opts.budgetMs);
  const executeOnce = async (): Promise<{ response: Response; scoped: ScopedTimeout }> => {
    const remainingMs = Math.max(1, deadlineMs - Date.now());
    const headers: Record<string, string> = { ...(opts.getHeaders?.() ?? {}) };
    if (opts.body !== null) {
      headers["Content-Type"] = "application/json";
    }
    const scoped = createScopedTimeout(remainingMs, extSignal);
    try {
      const response = await fetchFn(`${opts.baseUrl}${opts.endpointPath}`, {
        method: opts.body !== null ? "POST" : "GET",
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
        body: opts.body !== null ? JSON.stringify(opts.body) : undefined,
        signal: scoped.signal,
      });
      return { response, scoped };
    } catch (err) {
      scoped.dispose();
      throw requestError(
        err,
        opts.endpointPath,
        opts.budgetMs,
        extSignal,
        opts.getFailureDetail?.(),
      );
    }
  };

  let attempt = await executeOnce();
  if (
    (attempt.response.status === 401 || attempt.response.status === 403) &&
    opts.onUnauthorizedRetry
  ) {
    let shouldRetry = false;
    try {
      shouldRetry = await opts.onUnauthorizedRetry();
    } catch (err) {
      await attempt.response.body?.cancel?.().catch((cancelErr: unknown) => {
        void cancelErr;
      });
      attempt.scoped.dispose();
      throw err;
    }
    if (shouldRetry) {
      await attempt.response.body?.cancel?.().catch((cancelErr: unknown) => {
        void cancelErr;
      });
      attempt.scoped.dispose();
      if (extSignal?.aborted) {
        throw TeaError.cancelled(
          `Request ${opts.endpointPath} cancelled; the device session is retained.`,
        );
      }
      if (Date.now() >= deadlineMs) {
        throw TeaError.timeout(
          `Request ${opts.endpointPath} timed out after ${opts.budgetMs} ms; the device session is retained.`,
        );
      }
      attempt = await executeOnce();
    }
  }
  return attempt;
}

export async function requestHelperTextWithResponse(
  opts: HelperHttpRequestOptions,
): Promise<{ text: string; response: Response }> {
  const extSignal = currentAbortSignal();
  const { response, scoped } = await requestHelperResponse(opts);

  let text: string;
  try {
    text = await response.text();
  } catch (err) {
    throw requestError(err, opts.endpointPath, opts.budgetMs, extSignal, opts.getFailureDetail?.());
  } finally {
    scoped.dispose();
  }

  const err = responseError(response.status, text);
  if (err) throw err;
  return { text, response };
}

export async function requestHelperBinary(
  opts: HelperHttpRequestOptions,
  fallbackError?: () => TeaError,
): Promise<{ bytes: Buffer; response: Response }> {
  const extSignal = currentAbortSignal();
  const { response, scoped } = await requestHelperResponse(opts);
  if (!response.ok) {
    let text = "";
    try {
      text = await response.text();
    } catch (err) {
      throw requestError(
        err,
        opts.endpointPath,
        opts.budgetMs,
        extSignal,
        opts.getFailureDetail?.(),
      );
    } finally {
      scoped.dispose();
    }
    throw (
      responseError(response.status, text) ??
      (fallbackError ? fallbackError() : TeaError.command(`Request ${opts.endpointPath} failed.`))
    );
  }

  let bytes: Buffer;
  try {
    bytes = Buffer.from(await response.arrayBuffer());
  } catch (err) {
    throw requestError(err, opts.endpointPath, opts.budgetMs, extSignal, opts.getFailureDetail?.());
  } finally {
    scoped.dispose();
  }
  return { bytes, response };
}

export async function sendBestEffortLanding(opts: {
  baseUrl: string;
  fetchImpl?: typeof globalThis.fetch;
  headers?: Record<string, string>;
}): Promise<void> {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const scoped = createScopedTimeout(BEST_EFFORT_LANDING_TIMEOUT_MS);
  try {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...(opts.headers ?? {}),
    };
    const res = await fetchFn(`${opts.baseUrl}/landing`, {
      method: "POST",
      headers,
      body: "{}",
      signal: scoped.signal,
    });
    await res.body?.cancel?.().catch((cancelErr: unknown) => {
      void cancelErr;
    });
  } catch (err) {
    // Best-effort cleanup
    void err;
  } finally {
    scoped.dispose();
  }
}
