export function truncateChars(s: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  const chars = Array.from(s);
  if (chars.length <= maxChars) return s;
  if (maxChars === 1) return "…";
  return `${chars.slice(0, maxChars - 1).join("")}…`;
}

const PORTABLE_REGEX_ERR =
  "Unsupported regex syntax. Use literals, simple character classes, groups, alternation, quantifiers, anchors and ASCII d/w/s shorthands.";

function isAsciiPunctuation(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 0x21 && code <= 0x2f) ||
    (code >= 0x3a && code <= 0x40) ||
    (code >= 0x5b && code <= 0x60) ||
    (code >= 0x7b && code <= 0x7e)
  );
}

/**
 * Validates the platform-neutral regex subset, expands ASCII shorthands (\d/\w/\s),
 * and rejects engine-specific constructs (lookaround, backreferences, nested classes,
 * class intersection, possessive quantifiers) before handing patterns to a device helper.
 */
export function portablePattern(pattern: string): string {
  const chars = Array.from(pattern);
  let out = "";
  let inClass = false;
  let classLen = 0;
  let classNegated = false;

  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i]!;
    if (ch === "\\") {
      i += 1;
      if (i >= chars.length) {
        throw new Error(PORTABLE_REGEX_ERR);
      }
      const escaped = chars[i]!;
      let classBody: string | null = null;
      if (escaped === "d" || escaped === "D") classBody = "0-9";
      else if (escaped === "w" || escaped === "W") classBody = "a-zA-Z0-9_";
      else if (escaped === "s" || escaped === "S") classBody = " \\t\\r\\n\\f\\x0B";

      if (classBody !== null) {
        const negated = escaped === "D" || escaped === "W" || escaped === "S";
        if (inClass) {
          if (negated) throw new Error(PORTABLE_REGEX_ERR);
          out += classBody;
          classLen += 1;
        } else {
          out += negated ? `[^${classBody}]` : `[${classBody}]`;
        }
      } else if (
        escaped === "n" ||
        escaped === "r" ||
        escaped === "t" ||
        escaped === "f" ||
        isAsciiPunctuation(escaped)
      ) {
        out += `\\${escaped}`;
        if (inClass) classLen += 1;
      } else {
        throw new Error(PORTABLE_REGEX_ERR);
      }
      continue;
    }

    if (ch === "[") {
      if (inClass) throw new Error(PORTABLE_REGEX_ERR);
      inClass = true;
      classLen = 0;
      classNegated = false;
      out += ch;
      continue;
    }

    if (ch === "^" && inClass && classLen === 0 && !classNegated) {
      classNegated = true;
      out += ch;
      continue;
    }

    if (ch === "]") {
      if (inClass) {
        if (classLen === 0) throw new Error(PORTABLE_REGEX_ERR);
        inClass = false;
      }
      out += ch;
      continue;
    }

    if (ch === "&" && inClass && chars[i + 1] === "&") {
      throw new Error(PORTABLE_REGEX_ERR);
    }

    if (ch === "(" && !inClass && (chars[i + 1] === "?" || chars[i + 1] === "*")) {
      throw new Error(PORTABLE_REGEX_ERR);
    }

    if (
      (ch === "*" || ch === "+" || ch === "?" || ch === "}") &&
      !inClass &&
      chars[i + 1] === "+"
    ) {
      throw new Error(PORTABLE_REGEX_ERR);
    }

    if (inClass) classLen += 1;
    out += ch;
  }

  if (inClass) {
    throw new Error(PORTABLE_REGEX_ERR);
  }

  try {
    new RegExp(out);
  } catch (err) {
    throw new Error(
      `Invalid regular expression: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return out;
}

export interface CompactBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** Extract viewport dimensions and optional rotation from the compact tree header line. */
export function parseCompactTreeDimensions(
  tree: string,
): { width: number; height: number; rotation?: number } | null {
  const lines = tree.split(/\r?\n/, 4);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    const m = /^\[(\d+)x(\d+)(?:\s+rotation=(-?\d+))?\]$/.exec(line);
    if (!m) continue;
    const width = Number.parseInt(m[1]!, 10);
    const height = Number.parseInt(m[2]!, 10);
    if (!(width > 0 && height > 0)) return null;
    if (m[3] !== undefined) {
      return { width, height, rotation: Number.parseInt(m[3], 10) };
    }
    return { width, height };
  }
  return null;
}
