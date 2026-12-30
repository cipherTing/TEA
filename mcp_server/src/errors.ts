export const FAILURE_CODES = [
  "session_missing",
  "helper_setup_required",
  "device_unreachable",
  "device_locked",
  "app_not_ready",
  "device_not_paired",
  "developer_mode_disabled",
  "signing_identity_missing",
  "signing_profile_invalid",
  "signing_profile_missing",
  "unsigned_ipa_invalid",
  "unsigned_ipa_missing",
  "authentication_failed",
  "timeout",
  "wait_timeout",
  "element_not_found",
  "stale_element",
  "target_occluded",
  "no_focus",
  "not_editable",
  "set_text_rejected",
  "clipboard_failed",
  "key_failed",
  "unsupported_key",
  "screenshot_failed",
  "screenshot_unsupported",
  "display_metrics_unavailable",
  "screen_geometry_changed",
  "set_text_failed",
  "bad_request",
  "interrupted",
  "invalid_argument",
  "invalid_selector",
  "vision_error",
  "vision_not_configured",
  "vision_target_not_found",
  "internal",
  "command_failed",
] as const;

export type FailureCode = (typeof FAILURE_CODES)[number];

const FAILURE_CODE_SET: ReadonlySet<string> = new Set(FAILURE_CODES);

export function isFailureCode(raw: string): raw is FailureCode {
  return FAILURE_CODE_SET.has(raw);
}

export function normalizeFailureCode(
  raw: string,
  fallback: FailureCode = "command_failed",
): FailureCode {
  return isFailureCode(raw) ? raw : fallback;
}

export type TeaErrorKind =
  | "failure"
  | "timeout"
  | "cancelled"
  | "command"
  | "action_rejected"
  | "unreachable"
  | "authentication";

/**
 * Unified error class for TEA operations, carrying both a semantic kind and a
 * validated wire `FailureCode` while preserving ES2022 `ErrorOptions.cause`.
 */
export class TeaError extends Error {
  readonly kind: TeaErrorKind;
  readonly code: FailureCode;

  constructor(kind: TeaErrorKind, code: FailureCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "TeaError";
    this.kind = kind;
    this.code = code;
  }

  static failure(code: FailureCode, message: string, options?: ErrorOptions): TeaError {
    return new TeaError("failure", code, message, options);
  }

  static timeout(message: string, options?: ErrorOptions): TeaError {
    return new TeaError("timeout", "timeout", message, options);
  }

  /**
   * Represents a user/session/run cancellation. Keeps wire `code = "timeout"`
   * for backward compatibility with external `[timeout]` formatting while
   * distinguishing cancellation internally via `kind === "cancelled"`.
   */
  static cancelled(message: string, options?: ErrorOptions): TeaError {
    return new TeaError("cancelled", "timeout", message, options);
  }

  static command(message: string, options?: ErrorOptions): TeaError {
    return new TeaError("command", "command_failed", message, options);
  }

  /** The device explicitly rejected an action. Keep the existing public command code. */
  static actionRejected(message: string): TeaError {
    return new TeaError("action_rejected", "command_failed", message);
  }

  static unreachable(message: string, options?: ErrorOptions): TeaError {
    return new TeaError("unreachable", "device_unreachable", message, options);
  }

  static authentication(message: string, options?: ErrorOptions): TeaError {
    return new TeaError("authentication", "authentication_failed", message, options);
  }

  /** Safely wraps an untrusted external/helper error code into a typed `TeaError`. */
  static fromCode(rawCode: string, message: string, options?: ErrorOptions): TeaError {
    const code = normalizeFailureCode(rawCode);
    switch (code) {
      case "timeout":
        return TeaError.timeout(message, options);
      case "device_unreachable":
        return TeaError.unreachable(message, options);
      case "authentication_failed":
        return TeaError.authentication(message, options);
      case "command_failed":
        return TeaError.command(message, options);
      default:
        return TeaError.failure(code, message, options);
    }
  }
}

export function isTimeoutOrCancelled(err: unknown): err is TeaError {
  return err instanceof TeaError && (err.kind === "timeout" || err.kind === "cancelled");
}
