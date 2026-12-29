import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { TeaError } from "../errors.js";
import type { SecretRef } from "../protocol/schemas.js";

const ALLOWED_EXTENSIONS = new Set([".yaml", ".yml", ".json"]);
const MAX_SECRET_FILE_BYTES = 1_048_576;

export function isSecretRef(value: string | SecretRef): value is SecretRef {
  return typeof value === "object" && value !== null && typeof value.secretRef === "string";
}

function decodePointerSegment(segment: string): string {
  return segment.replace(/~1/g, "/").replace(/~0/g, "~");
}

function parseSecretRefPointer(raw: string): { fileRel: string; segments: string[] } {
  const hashIdx = raw.indexOf("#");
  if (hashIdx <= 0 || raw.charAt(hashIdx + 1) !== "/") {
    throw TeaError.failure(
      "invalid_argument",
      `Invalid secretRef "${raw}": expected "<workspace-relative .yaml|.yml|.json>#/<key/path>".`,
    );
  }
  const fileRel = raw.slice(0, hashIdx);
  const fragment = raw.slice(hashIdx + 2);
  if (!fragment) {
    throw TeaError.failure(
      "invalid_argument",
      `Invalid secretRef "${raw}": key path after "#/" must not be empty.`,
    );
  }
  const rawSegments = fragment.split("/");
  if (rawSegments.some((seg) => seg.length === 0)) {
    throw TeaError.failure(
      "invalid_argument",
      `Invalid secretRef "${raw}": key path must not contain empty segments.`,
    );
  }
  return { fileRel, segments: rawSegments.map(decodePointerSegment) };
}

function resolveContainedFile(workspaceRoot: string, fileRel: string, rawRef: string): string {
  if (path.isAbsolute(fileRel) || fileRel.startsWith("\\") || /^[A-Za-z]:/.test(fileRel)) {
    throw TeaError.failure(
      "invalid_argument",
      `Invalid secretRef "${rawRef}": file path must be relative to workspace_root.`,
    );
  }
  const parts = fileRel.split(/[\\/]/);
  if (parts.some((p) => p.length === 0 || p === "." || p === "..")) {
    throw TeaError.failure(
      "invalid_argument",
      `Invalid secretRef "${rawRef}": file path must not contain ".", "..", or empty segments.`,
    );
  }
  if (parts[0]?.toLowerCase() === "runs") {
    throw TeaError.failure(
      "invalid_argument",
      `Invalid secretRef "${rawRef}": reading files under runs/ is not allowed.`,
    );
  }
  const ext = path.extname(fileRel).toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(ext)) {
    throw TeaError.failure(
      "invalid_argument",
      `Invalid secretRef "${rawRef}": only .yaml, .yml, and .json files are supported.`,
    );
  }

  let rootReal: string;
  try {
    rootReal = realpathSync(workspaceRoot);
  } catch {
    throw TeaError.failure("invalid_argument", `Workspace root is not accessible for secretRef.`);
  }

  const candidate = path.resolve(rootReal, ...parts);
  let fileReal: string;
  try {
    fileReal = realpathSync(candidate);
  } catch {
    throw TeaError.failure(
      "invalid_argument",
      `secretRef "${rawRef}": target file "${fileRel}" not found.`,
    );
  }

  const relFromRoot = path.relative(rootReal, fileReal);
  if (!relFromRoot || relFromRoot.startsWith("..") || path.isAbsolute(relFromRoot)) {
    throw TeaError.failure(
      "invalid_argument",
      `Invalid secretRef "${rawRef}": target file escapes workspace_root.`,
    );
  }
  if (relFromRoot.split(path.sep)[0]?.toLowerCase() === "runs") {
    throw TeaError.failure(
      "invalid_argument",
      `Invalid secretRef "${rawRef}": target file resolves inside runs/.`,
    );
  }

  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(fileReal);
  } catch {
    throw TeaError.failure(
      "invalid_argument",
      `secretRef "${rawRef}": target file "${fileRel}" could not be inspected.`,
    );
  }
  if (!st.isFile()) {
    throw TeaError.failure(
      "invalid_argument",
      `Invalid secretRef "${rawRef}": target must be a regular file.`,
    );
  }
  if (st.size > MAX_SECRET_FILE_BYTES) {
    throw TeaError.failure(
      "invalid_argument",
      `Invalid secretRef "${rawRef}": target file exceeds ${MAX_SECRET_FILE_BYTES} bytes.`,
    );
  }
  return fileReal;
}

async function parseStructuredDocument(fileReal: string, rawRef: string): Promise<unknown> {
  let content: string;
  try {
    content = readFileSync(fileReal, "utf8").replace(/^\uFEFF/, "");
  } catch {
    throw TeaError.failure(
      "invalid_argument",
      `secretRef "${rawRef}": failed to read target file.`,
    );
  }

  const ext = path.extname(fileReal).toLowerCase();
  try {
    if (ext === ".json") {
      return JSON.parse(content);
    }
    const { parse } = await import("yaml");
    return parse(content, { maxAliasCount: 50 });
  } catch {
    throw TeaError.failure(
      "invalid_argument",
      `secretRef "${rawRef}": target file is not valid ${ext === ".json" ? "JSON" : "YAML"}.`,
    );
  }
}

export async function resolveSecretRef(workspaceRoot: string, rawRef: string): Promise<string> {
  const { fileRel, segments } = parseSecretRefPointer(rawRef);
  const fileReal = resolveContainedFile(workspaceRoot, fileRel, rawRef);
  let current: unknown = await parseStructuredDocument(fileReal, rawRef);

  for (const seg of segments) {
    if (Array.isArray(current)) {
      if (!/^(0|[1-9]\d*)$/.test(seg)) {
        throw TeaError.failure(
          "invalid_argument",
          `secretRef "${rawRef}": expected array index at segment "${seg}".`,
        );
      }
      const idx = Number(seg);
      if (idx >= current.length) {
        throw TeaError.failure(
          "invalid_argument",
          `secretRef "${rawRef}": array index ${idx} out of bounds.`,
        );
      }
      current = current[idx];
      continue;
    }
    if (current !== null && typeof current === "object") {
      if (!Object.hasOwn(current, seg)) {
        throw TeaError.failure(
          "invalid_argument",
          `secretRef "${rawRef}": key "${seg}" not found.`,
        );
      }
      current = (current as Record<string, unknown>)[seg];
      continue;
    }
    throw TeaError.failure(
      "invalid_argument",
      `secretRef "${rawRef}": cannot traverse through scalar at segment "${seg}".`,
    );
  }

  if (typeof current === "string") {
    return current;
  }
  if (typeof current === "number" && Number.isFinite(current)) {
    return String(current);
  }
  throw TeaError.failure(
    "invalid_argument",
    `secretRef "${rawRef}": resolved target must be a string or finite number scalar.`,
  );
}
