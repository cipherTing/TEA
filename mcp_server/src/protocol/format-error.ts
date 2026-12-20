import { z } from "zod/v4";
import { DeviceError } from "../device/types.js";

type AnyIssue = z.core.$ZodIssue;

function getAtPath(root: unknown, issuePath: readonly PropertyKey[]): unknown {
  let cur: unknown = root;
  for (const key of issuePath) {
    if (cur === null || cur === undefined || typeof cur !== "object") {
      return undefined;
    }
    cur = (cur as Record<PropertyKey, unknown>)[key];
  }
  return cur;
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === "object" && !Array.isArray(val);
}

function runtimeTypeMatchesExpected(value: unknown, expected: unknown): boolean {
  if (typeof expected !== "string") return false;
  switch (expected) {
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number";
    case "boolean":
      return typeof value === "boolean";
    case "object":
    case "record":
      return isPlainObject(value);
    case "null":
      return value === null;
    case "undefined":
      return value === undefined;
    default:
      return false;
  }
}

/**
 * Scores how closely a failed union branch corresponds to the runtime input type.
 * Higher score = better match for the caller's intended variant.
 */
function scoreUnionBranch(inputAtUnion: unknown, branchIssues: readonly AnyIssue[]): number {
  if (branchIssues.length === 0) return -1000;

  let score = 0;
  let rootTypeMismatch = false;
  let unrecognizedKeyCount = 0;
  let suppliedDeeperIssueCount = 0;

  for (const iss of branchIssues) {
    if (iss.path.length === 0) {
      if (iss.code === "invalid_type") {
        const expected = (iss as { expected?: unknown }).expected;
        if (!runtimeTypeMatchesExpected(inputAtUnion, expected)) {
          rootTypeMismatch = true;
          score -= 100;
        } else {
          // e.g. NaN for finite number check at root
          score += 20;
        }
      } else if (iss.code === "unrecognized_keys") {
        const keys = (iss as { keys?: readonly string[] }).keys ?? [];
        unrecognizedKeyCount += keys.length;
        score -= keys.length * 8;
      } else if (iss.code === "too_small" || iss.code === "too_big" || iss.code === "invalid_format") {
        // Outer container/primitive type matched (e.g. string regex failed or tuple length wrong).
        score += 35;
      } else if (iss.code === "custom") {
        score += 30;
      }
    } else {
      const valueAtIssue = getAtPath(inputAtUnion, iss.path);
      if (valueAtIssue !== undefined) {
        // Caller explicitly supplied this field/index (e.g. `[NaN, 100]` at `[0]` or `{ matchText: 123 }` at `matchText`).
        suppliedDeeperIssueCount += 1;
        score += 40;
      } else {
        // Missing required key from an unrelated object variant (e.g. `kind` on `{ matchText: "Save", typo: 1 }`).
        score -= 5;
      }
      if (iss.code === "unrecognized_keys") {
        unrecognizedKeyCount += 1;
        score -= 5;
      }
    }
  }

  if (!rootTypeMismatch) {
    score += 50;
  }
  if (suppliedDeeperIssueCount > 0 && unrecognizedKeyCount === 0) {
    score += 20;
  }
  // Prefer simpler, more specific failure sets among ties.
  score -= branchIssues.length;
  return score;
}

function flattenIssues(input: unknown, issues: readonly AnyIssue[], basePath: readonly PropertyKey[] = []): AnyIssue[] {
  const out: AnyIssue[] = [];
  for (const issue of issues) {
    const fullPath = [...basePath, ...issue.path];
    if (issue.code === "invalid_union") {
      const unionIssue = issue as z.core.$ZodIssueInvalidUnion;
      const inputAtUnion = getAtPath(input, fullPath);
      const branches = unionIssue.errors;
      if (Array.isArray(branches) && branches.length > 0) {
        let bestBranch = branches[0]!;
        let bestScore = -Infinity;
        for (const branch of branches) {
          const score = scoreUnionBranch(inputAtUnion, branch);
          if (score > bestScore) {
            bestScore = score;
            bestBranch = branch;
          }
        }
        // Only adopt the best branch if it actually matched the runtime type; otherwise keep a crisp summary.
        if (bestScore > -50) {
          out.push(...flattenIssues(input, bestBranch, fullPath));
          continue;
        }
      }
    }
    out.push({ ...issue, path: fullPath } as AnyIssue);
  }
  return out;
}

function formatIssuePath(path: readonly PropertyKey[]): string {
  if (path.length === 0) return "";
  let out = "";
  for (const seg of path) {
    if (typeof seg === "number") {
      out += `[${seg}]`;
    } else {
      const s = String(seg);
      out += out.length === 0 ? s : `.${s}`;
    }
  }
  return out;
}

function formatSingleIssue(issue: AnyIssue): string {
  const p = formatIssuePath(issue.path);
  let msg = issue.message;
  if (issue.code === "unrecognized_keys") {
    const keys = (issue as { keys?: readonly string[] }).keys ?? [];
    msg = `Unrecognized option(s): ${keys.join(", ")}`;
  }
  return p ? `${p}: ${msg}` : msg;
}

/**
 * Formats a Zod v4 validation error into a single compact, actionable line, using
 * runtime-type-aware branch selection for union failures (e.g. `[NaN, 100]` reports
 * `[0]: Invalid input: expected number, received NaN` instead of discarding `invalid_type`).
 */
export function formatZodError(
  input: unknown,
  error: z.ZodError,
  opLabel?: string,
): string {
  const flattened = flattenIssues(input, error.issues);
  const deduped: string[] = [];
  for (const iss of flattened) {
    const line = formatSingleIssue(iss);
    if (!deduped.includes(line)) {
      deduped.push(line);
    }
  }
  const summary = deduped.slice(0, 4).join("; ");
  return opLabel ? `${opLabel}: ${summary}` : summary;
}

/**
 * Parses `input` with a Zod v4 schema and throws a `DeviceError` with code
 * `invalid_argument` (or custom code when specified) on failure.
 */
export function parseOrThrow<T extends z.ZodType>(
  schema: T,
  input: unknown,
  opLabel: string,
  errorCode: string = "invalid_argument",
): z.infer<T> {
  const res = schema.safeParse(input);
  if (!res.success) {
    const message = formatZodError(input, res.error, opLabel);
    if (errorCode === "invalid_selector") {
      throw new DeviceError("command", "invalid_selector", message);
    }
    throw DeviceError.failure(errorCode, message);
  }
  return res.data;
}
