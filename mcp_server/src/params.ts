import type { StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import { z } from "zod/v4";
import { TeaError } from "./errors.js";
import { LandingReasonSchema, PlatformSchema } from "./protocol/schemas.js";

export function validateOpenUrl(raw: string): string {
  const url = raw.trim();
  // biome-ignore lint/suspicious/noControlCharactersInRegex: reject ASCII control characters in URIs
  const hasInvalidChar = /[\s\x00-\x1f\x7f]/.test(url);
  if (!url || hasInvalidChar || !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(url)) {
    throw TeaError.failure(
      "invalid_argument",
      `Invalid URL ${JSON.stringify(raw)}: expected a non-empty URI with scheme and no whitespace or control characters.`,
    );
  }
  return url;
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
    throw TeaError.failure(
      "invalid_argument",
      `Unknown option(s) for ${opLabel}: ${unknown.join(", ")}. Allowed keys: ${allowedText}.`,
    );
  }
}

const PORTABLE_JSON_SCHEMA_KEYWORDS = new Set([
  "type",
  "oneOf",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "const",
  "description",
  "title",
  "default",
  "examples",
]);

function stripToPortableJsonSchema(node: unknown): Record<string, unknown> {
  if (typeof node !== "object" || node === null || Array.isArray(node)) {
    return {};
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (!PORTABLE_JSON_SCHEMA_KEYWORDS.has(key)) continue;
    if (
      key === "properties" &&
      typeof value === "object" &&
      value !== null &&
      !Array.isArray(value)
    ) {
      const props: Record<string, unknown> = {};
      for (const [propKey, propSchema] of Object.entries(value as Record<string, unknown>)) {
        props[propKey] = stripToPortableJsonSchema(propSchema);
      }
      out.properties = props;
    } else if (
      key === "items" &&
      typeof value === "object" &&
      value !== null &&
      !Array.isArray(value)
    ) {
      out.items = stripToPortableJsonSchema(value);
    } else if (key === "oneOf" && Array.isArray(value)) {
      out.oneOf = value.map((branch) => stripToPortableJsonSchema(branch));
    } else if (
      key === "additionalProperties" &&
      typeof value === "object" &&
      value !== null &&
      !Array.isArray(value)
    ) {
      out.additionalProperties = stripToPortableJsonSchema(value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

/**
 * Wraps a Standard Schema (e.g. Zod v4) so `tools/list` advertises only the
 * portable core JSON Schema subset (omitting `$schema` and scalar bound
 * modifiers such as `minLength`/`minimum`/`maximum` that strict LLM/PTC schema
 * compilers reject), while `tools/call` still runs the full runtime validator.
 */
export function toPortableMcpSchema<Input, Output>(
  schema: StandardSchemaWithJSON<Input, Output>,
): StandardSchemaWithJSON<Input, Output> {
  const std = schema["~standard"];
  return {
    "~standard": {
      version: 1,
      vendor: std.vendor,
      validate: async (value) => {
        const result = await std.validate(value);
        if (!result.issues) return result;
        return {
          issues: result.issues.map((issue) => ({
            ...issue,
            message: `[invalid_argument] ${issue.message}`,
          })),
        };
      },
      jsonSchema: {
        input: (options) => stripToPortableJsonSchema(std.jsonSchema.input(options)),
        output: (options) => stripToPortableJsonSchema(std.jsonSchema.output(options)),
      },
    },
  };
}

export const PreflightParamsSchema = z.strictObject({
  platform: PlatformSchema.describe("Target platform for device automation."),
  device: z
    .string()
    .optional()
    .describe("Optional device serial/identifier when more than one device is online."),
  goal: z
    .string()
    .min(1)
    .describe("Non-empty brief statement of the test or inspection goal for this session."),
  workspace_root: z
    .string()
    .min(1)
    .describe("Non-empty absolute path to the caller's workspace root directory."),
});
export type PreflightParams = z.infer<typeof PreflightParamsSchema>;

export const LandingParamsSchema = z.strictObject({
  reason: LandingReasonSchema.describe(
    'Why the test session is ending: "completed" when the goal was achieved, or "blocked" when the goal could not be achieved.',
  ),
  note: z
    .string()
    .min(1)
    .describe(
      "Non-empty findings and conclusion: what was verified, whether the goal was met, and what remains open. Returned in the closing reply.",
    ),
});
export type LandingParams = z.infer<typeof LandingParamsSchema>;

export const TeaGetApiReferenceParamsSchema = z.strictObject({
  platform: PlatformSchema.optional().describe(
    "Target platform for the API reference. Ignored when an active session exists; required when no session is active.",
  ),
});
export type TeaGetApiReferenceParams = z.infer<typeof TeaGetApiReferenceParamsSchema>;

export const TeaRunCodeParamsSchema = z.strictObject({
  code: z
    .string()
    .min(1)
    .describe(
      "Non-empty TS/JS program statements to execute in the persistent tea runtime. Chain actions, checks, and wait APIs to advance the task as far as safely possible in one call. All `tea.*` methods are async (`tea.uiTree()` returns a queryable snapshot directly); `inspect(...values)` displays selected text or images. Top-level `return`, `enum`, and `namespace` are rejected.",
    ),
  description: z
    .string()
    .min(1)
    .describe(
      "Non-empty short active-voice summary (5-10 words) of the multi-step flow or verification this program executes.",
    ),
  timeout_ms: z
    .number()
    .int()
    .min(100)
    .max(600_000)
    .optional()
    .describe("Elapsed execution budget in milliseconds (integer 100..600000, default: 120000)."),
});
export type TeaRunCodeParams = z.infer<typeof TeaRunCodeParamsSchema>;
