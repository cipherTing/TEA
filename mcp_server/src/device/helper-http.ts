import { DeviceError, TransientWaitResult } from "./types.js";

function isTimeoutError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === "TimeoutError" || err.name === "AbortError";
}

export function requestError(
  err: unknown,
  endpointPath: string,
  budgetMs: number,
  externalSignal?: AbortSignal,
): DeviceError {
  if (externalSignal?.aborted) {
    return DeviceError.timeout(
      `Request ${endpointPath} cancelled; the device session is retained.`,
    );
  }
  if (isTimeoutError(err)) {
    return DeviceError.timeout(
      `Request ${endpointPath} timed out after ${budgetMs} ms; the device session is retained.`,
    );
  }
  const msg = err instanceof Error ? err.message : String(err);
  return DeviceError.unreachable(`Request ${endpointPath} failed: ${msg}`);
}

export function responseError(status: number, text: string): DeviceError | null {
  let parsed: Record<string, unknown> | null = null;
  try {
    const v = JSON.parse(text);
    if (v && typeof v === "object" && !Array.isArray(v)) {
      parsed = v as Record<string, unknown>;
    }
  } catch {
    parsed = null;
  }

  const errObj =
    parsed?.error && typeof parsed.error === "object" && !Array.isArray(parsed.error)
      ? (parsed.error as Record<string, unknown>)
      : null;

  const code =
    typeof errObj?.code === "string" && errObj.code.length > 0
      ? errObj.code
      : "command_failed";

  const fallbackMsg = (() => {
    switch (code) {
      case "screenshot_failed":
        return "The device could not capture a screenshot.";
      case "no_focus":
        return "No editable field has input focus.";
      case "not_editable":
        return "The focused field is not editable.";
      case "target_occluded":
        return "The matched element is covered by the soft keyboard or an upper overlay window.";
      default:
        return "The device reported a command failure.";
    }
  })();

  const message =
    typeof errObj?.message === "string" ? errObj.message : fallbackMsg;

  if (status === 401 || status === 403) {
    return DeviceError.authentication(message);
  }
  if (status === 404 || status === 502 || status === 503 || status === 504) {
    return DeviceError.unreachable(message);
  }
  if (status < 200 || status >= 300 || parsed?.ok === false) {
    return DeviceError.failure(code, message);
  }
  return null;
}

export function parseTransientWaitResult(raw: string): TransientWaitResult {
  let parsed: Record<string, unknown> | null = null;
  try {
    const value = JSON.parse(raw);
    if (value && typeof value === "object" && !Array.isArray(value)) {
      parsed = value as Record<string, unknown>;
    }
  } catch {
    parsed = null;
  }
  if (
    !parsed ||
    typeof parsed.matched !== "boolean" ||
    typeof parsed.timed_out !== "boolean"
  ) {
    throw DeviceError.command("Helper returned an invalid /wait_transient response.");
  }
  const elapsedMs =
    typeof parsed.elapsed_ms === "number" && Number.isFinite(parsed.elapsed_ms)
      ? Math.max(0, Math.round(parsed.elapsed_ms))
      : 0;
  if (parsed.matched) {
    const kind =
      parsed.kind === "toast" || parsed.kind === "notification"
        ? parsed.kind
        : undefined;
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
