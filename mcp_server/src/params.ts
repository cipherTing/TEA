import { z } from "zod/v4";
import { DeviceError } from "./device/types.js";
import { portablePattern } from "./text.js";

export const PlatformSchema = z.enum(["android"]);

export const MATCH_MODES = ["exact", "contains", "regex"] as const;
export type MatchMode = (typeof MATCH_MODES)[number];
const MATCH_MODE_SET = new Set<string>(MATCH_MODES);

export const SwipeDirectionSchema = z.enum(["up", "down", "left", "right"]);
export type SwipeDirection = z.infer<typeof SwipeDirectionSchema>;

export const PressKeySchema = z.enum([
  "home",
  "enter",
  "backspace",
  "back",
  "recents",
  "notifications",
]);
export type PressKey = z.infer<typeof PressKeySchema>;

export const LandingReasonSchema = z.enum(["completed", "blocked"]);

export const SELECTOR_KEYS = [
  "matchText",
  "matchLabel",
  "matchType",
  "matchId",
  "anchorText",
  "matchIndex",
  "matchMode",
] as const;

export interface MatchCriteria {
  matchText?: string;
  matchLabel?: string;
  matchType?: string;
  matchId?: string;
  anchorText?: string;
  matchIndex?: number;
  matchMode?: MatchMode;
}

/**
 * Rejects unrecognized option keys with a uniform `[invalid_argument]` error
 * listing the exact allowed keys for the called `tea.*` operation.
 */
export function assertAllowedKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  opLabel: string,
): void {
  const allowedSet = new Set(allowed);
  const unknown = Object.keys(obj).filter((k) => !allowedSet.has(k));
  if (unknown.length > 0) {
    const allowedText = allowed.length > 0 ? allowed.join(", ") : "(none)";
    throw DeviceError.failure(
      "invalid_argument",
      `Unknown option(s) for ${opLabel}: ${unknown.join(", ")}. Allowed keys: ${allowedText}.`,
    );
  }
}

export function extractSelector(raw: Record<string, unknown>): MatchCriteria {
  const out: MatchCriteria = {};
  for (const field of [
    "matchText",
    "matchLabel",
    "matchType",
    "matchId",
    "anchorText",
  ] as const) {
    const val = raw[field];
    if (val !== undefined) {
      if (typeof val !== "string") {
        throw new DeviceError("command", "invalid_selector", `${field} must be a string.`);
      }
      out[field] = val;
    }
  }
  if (raw.matchIndex !== undefined) {
    if (
      typeof raw.matchIndex !== "number" ||
      !Number.isInteger(raw.matchIndex) ||
      raw.matchIndex < 0
    ) {
      throw new DeviceError(
        "command",
        "invalid_selector",
        "matchIndex must be a non-negative integer.",
      );
    }
    out.matchIndex = raw.matchIndex;
  }
  if (raw.matchMode !== undefined) {
    if (typeof raw.matchMode !== "string" || !MATCH_MODE_SET.has(raw.matchMode)) {
      throw new DeviceError(
        "command",
        "invalid_selector",
        'matchMode must be "contains", "exact", or "regex".',
      );
    }
    out.matchMode = raw.matchMode as MatchMode;
  }
  return out;
}

export function isCriteriaEmpty(c: MatchCriteria): boolean {
  return (
    c.matchText === undefined &&
    c.matchLabel === undefined &&
    c.matchType === undefined &&
    c.matchId === undefined
  );
}

/**
 * Validates and translates platform-neutral regex patterns before dispatching
 * to the platform helper layer.
 */
export function translatePattern(
  raw: string | undefined,
  mode: MatchMode,
): string | null {
  if (raw === undefined) return null;
  if (mode === "regex") {
    return portablePattern(raw);
  }
  return raw;
}

export function wireCriteria(c: MatchCriteria): Record<string, unknown> {
  const mode: MatchMode = c.matchMode ?? "contains";
  if (c.anchorText !== undefined && isCriteriaEmpty(c)) {
    throw new Error("anchorText must be paired with at least one match* attribute.");
  }
  return {
    text: translatePattern(c.matchText, mode),
    label: translatePattern(c.matchLabel, mode),
    element_type: translatePattern(c.matchType, mode),
    id: translatePattern(c.matchId, mode),
    anchor_text: translatePattern(c.anchorText, mode),
    index: c.matchIndex ?? null,
    match_mode: mode,
  };
}

export function describeCriteria(c: MatchCriteria): string {
  const parts: string[] = [];
  if (c.matchText !== undefined) parts.push(`text=${JSON.stringify(c.matchText)}`);
  if (c.matchLabel !== undefined) parts.push(`label=${JSON.stringify(c.matchLabel)}`);
  if (c.matchType !== undefined) parts.push(`type=${JSON.stringify(c.matchType)}`);
  if (c.matchId !== undefined) parts.push(`id=${JSON.stringify(c.matchId)}`);
  if (c.anchorText !== undefined) parts.push(`anchor=${JSON.stringify(c.anchorText)}`);
  if (c.matchIndex !== undefined) parts.push(`index=${c.matchIndex}`);
  const mode = c.matchMode ?? "contains";
  if (mode !== "contains") parts.push(`mode=${mode}`);
  return parts.join(", ");
}

export const PreflightParamsSchema = z.object({
  platform: PlatformSchema.describe("Target platform for device automation."),
  device: z
    .string()
    .optional()
    .describe("Optional device serial/identifier when more than one device is online."),
  goal: z
    .string()
    .min(1)
    .describe("Brief statement of the test or inspection goal for this session."),
  workspace_root: z
    .string()
    .min(1)
    .describe("Absolute path to the caller's workspace root directory."),
});
export type PreflightParams = z.infer<typeof PreflightParamsSchema>;

export const LandingParamsSchema = z.object({
  reason: LandingReasonSchema.describe(
    'Why the test session is ending: "completed" when the goal was achieved, or "blocked" when the goal could not be achieved.',
  ),
  note: z
    .string()
    .min(1)
    .describe(
      "Findings and conclusion: what was verified, whether the goal was met, and what remains open. Returned in the closing reply.",
    ),
});
export type LandingParams = z.infer<typeof LandingParamsSchema>;

export const TeaGetApiReferenceParamsSchema = z.object({
  platform: PlatformSchema.optional().describe(
    "Target platform for the API reference. Ignored when an active session exists; required when no session is active.",
  ),
});
export type TeaGetApiReferenceParams = z.infer<typeof TeaGetApiReferenceParamsSchema>;

export const TeaRunCodeParamsSchema = z.object({
  code: z
    .string()
    .min(1)
    .describe(
      "TypeScript/JavaScript statements to execute in the persistent tea runtime. All `tea.*` methods are async; use `inspect(...values)` to display selected text and images and `parseTree(tree)` for structured UI tree queries. Top-level `return`, `enum`, and `namespace` are rejected.",
    ),
  description: z
    .string()
    .min(1)
    .describe(
      'Short active-voice summary (5-10 words) of what this program does (e.g. "Launch app and inspect login form").',
    ),
  timeout_ms: z
    .number()
    .int()
    .min(100)
    .max(600_000)
    .optional()
    .describe("Elapsed execution budget in milliseconds (default: 120000, max: 600000)."),
});
export type TeaRunCodeParams = z.infer<typeof TeaRunCodeParamsSchema>;

export const PasteParamsSchema = z.object({
  text: z.string().min(1),
});

export const PressKeyParamsSchema = z.object({
  key: PressKeySchema,
  count: z.number().int().min(1).max(200).optional(),
});

export const CloseAppParamsSchema = z.object({
  appId: z.string().min(1),
});

export const OpenUrlParamsSchema = z.object({
  url: z.string().min(1),
});
