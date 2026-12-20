import type { FeatureKind, RouteKind } from "./params.js";

type YamlValue =
  { kind: "scalar"; value: string } | { kind: "list"; items: string[] } | { kind: "null" };

type FrontmatterRoute =
  | { kind: "omitted_or_empty" }
  | { kind: "explicit_page" }
  | { kind: "list" }
  | { kind: "kind"; route: RouteKind }
  | { kind: "invalid"; raw: string };

type FrontmatterFeatureKind =
  | { state: "omitted_or_empty" }
  | { state: "list"; lineNo: number }
  | { state: "empty_quoted"; lineNo: number }
  | { state: "valid"; value: FeatureKind; lineNo: number }
  | { state: "invalid"; value: string; lineNo: number };

export interface ScalarField {
  kind: "absent" | "null" | "empty" | "list" | "value";
  value: string | null;
  line: number | null;
}

const ABSENT_SCALAR: ScalarField = Object.freeze({
  kind: "absent",
  value: null,
  line: null,
});

export interface MapFrontmatter {
  present: boolean;
  name: string | null;
  appId: string | null;
  deprecatedParentLine: number | null;
  route: FrontmatterRoute;
  routeLine: number | null;
  kind: FrontmatterFeatureKind;
  kindLine: number | null;
  trigger: ScalarField;
  dismiss: ScalarField;
  backAction: ScalarField;
  status: ScalarField;
  updatedAt: ScalarField;
  sourceRun: ScalarField;
  aliases: string[];
  tags: string[];
  unexplored: string[];
  errors: string[];
}

export function isValidIsoDate(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

export function isValidSourceRun(s: string): boolean {
  const m = /^runs\/(\d{4}-\d{2}-\d{2})-[0-9a-f]{10}$/.exec(s);
  const datePart = m?.[1];
  return datePart !== undefined && isValidIsoDate(datePart);
}

function emptyFrontmatter(): MapFrontmatter {
  return {
    present: false,
    name: null,
    appId: null,
    deprecatedParentLine: null,
    route: { kind: "omitted_or_empty" },
    routeLine: null,
    kind: { state: "omitted_or_empty" },
    kindLine: null,
    trigger: ABSENT_SCALAR,
    dismiss: ABSENT_SCALAR,
    backAction: ABSENT_SCALAR,
    status: ABSENT_SCALAR,
    updatedAt: ABSENT_SCALAR,
    sourceRun: ABSENT_SCALAR,
    aliases: [],
    tags: [],
    unexplored: [],
    errors: [],
  };
}

function readScalarField(
  raw: Map<string, YamlValue>,
  keyLines: Map<string, number>,
  key: string,
): ScalarField {
  const val = raw.get(key);
  const line = keyLines.get(key) ?? null;
  if (!val) return ABSENT_SCALAR;
  if (val.kind === "null") return { kind: "null", value: null, line };
  if (val.kind === "list") return { kind: "list", value: null, line };
  const trimmed = val.value.trim();
  return trimmed.length === 0
    ? { kind: "empty", value: null, line }
    : { kind: "value", value: trimmed, line };
}

function trimRightChars(s: string, chars: string): string {
  let end = s.length;
  while (end > 0) {
    const ch = s[end - 1];
    if (ch === undefined || !chars.includes(ch)) break;
    end -= 1;
  }
  return s.slice(0, end);
}

function stripUnquotedComment(input: string): string {
  let quote: string | null = null;
  let escaped = false;
  let atTokenStart = true;
  const n = input.length;
  let i = 0;
  while (i < n) {
    const ch = input[i];
    if (ch === undefined) break;
    if (escaped) {
      escaped = false;
      i += 1;
      continue;
    }
    if (quote === '"' && ch === "\\") {
      escaped = true;
      i += 1;
      continue;
    }
    if (quote === "'" && ch === "'") {
      if (i + 1 < n && input[i + 1] === "'") {
        i += 2;
        continue;
      }
      quote = null;
      atTokenStart = false;
      i += 1;
      continue;
    }
    if (quote === '"' && ch === '"') {
      quote = null;
      atTokenStart = false;
      i += 1;
      continue;
    }
    if (quote === null) {
      if ((ch === '"' || ch === "'") && atTokenStart) {
        quote = ch;
        atTokenStart = false;
        i += 1;
        continue;
      }
      if (ch === "#") {
        const prev = i > 0 ? input[i - 1] : undefined;
        if (i === 0 || (prev !== undefined && /\s/.test(prev))) {
          return input.slice(0, i).trimEnd();
        }
        atTokenStart = false;
        i += 1;
        continue;
      }
      if (/\s/.test(ch)) {
        i += 1;
        continue;
      }
      const next = i + 1 < n ? input[i + 1] : undefined;
      const nextIsBoundary = next === undefined || /\s/.test(next);
      if (ch === "[" || ch === ",") {
        atTokenStart = true;
      } else if (ch === ":" && nextIsBoundary) {
        atTokenStart = true;
      } else if (ch === "-" && atTokenStart && nextIsBoundary) {
        atTokenStart = true;
      } else {
        atTokenStart = false;
      }
    }
    i += 1;
  }
  return input.trimEnd();
}

function decodeDoubleQuotedEscapes(inner: string): string {
  return inner.replace(/\\(["\\/ntr])/g, (_full, esc: string) => {
    switch (esc) {
      case "n":
        return "\n";
      case "t":
        return "\t";
      case "r":
        return "\r";
      case "/":
        return "/";
      case '"':
        return '"';
      case "\\":
        return "\\";
      default:
        return `\\${esc}`;
    }
  });
}

type ParsedScalar = { ok: true; value: string; isQuoted: boolean } | { ok: false; error: string };

function parseScalar(raw: string): ParsedScalar {
  const val = raw.trim();
  if (!val) return { ok: true, value: "", isQuoted: false };

  if (val.startsWith('"')) {
    let i = 1;
    let escaped = false;
    let closeIdx = -1;
    while (i < val.length) {
      const ch = val[i];
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        closeIdx = i;
        break;
      }
      i += 1;
    }
    if (closeIdx < 0) {
      return { ok: false, error: "malformed YAML double-quoted string: missing closing quote" };
    }
    if (closeIdx !== val.length - 1) {
      return {
        ok: false,
        error:
          "malformed YAML double-quoted string: unexpected trailing characters after closing quote",
      };
    }
    return {
      ok: true,
      value: decodeDoubleQuotedEscapes(val.slice(1, closeIdx)),
      isQuoted: true,
    };
  }

  if (val.startsWith("'")) {
    let i = 1;
    let closeIdx = -1;
    while (i < val.length) {
      if (val[i] === "'") {
        if (i + 1 < val.length && val[i + 1] === "'") {
          i += 2;
          continue;
        }
        closeIdx = i;
        break;
      }
      i += 1;
    }
    if (closeIdx < 0) {
      return { ok: false, error: "malformed YAML single-quoted string: missing closing quote" };
    }
    if (closeIdx !== val.length - 1) {
      return {
        ok: false,
        error:
          "malformed YAML single-quoted string: unexpected trailing characters after closing quote",
      };
    }
    return {
      ok: true,
      value: val.slice(1, closeIdx).replace(/''/g, "'"),
      isQuoted: true,
    };
  }

  return { ok: true, value: val, isQuoted: false };
}

function parseInlineList(
  raw: string,
): { ok: true; items: string[] } | { ok: false; error: string } {
  const inner = raw.trim();
  if (!inner.startsWith("[") || !inner.endsWith("]")) {
    return { ok: false, error: "inline array is missing closing bracket ]" };
  }
  const content = inner.slice(1, -1).trim();
  if (!content) return { ok: true, items: [] };

  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  let escaped = false;
  let atTokenStart = true;
  const n = content.length;
  let i = 0;

  while (i < n) {
    const ch = content[i];
    if (ch === undefined) break;
    if (escaped) {
      cur += ch;
      escaped = false;
      i += 1;
      continue;
    }
    if (quote === '"' && ch === "\\") {
      cur += ch;
      escaped = true;
      i += 1;
      continue;
    }
    if (quote === "'" && ch === "'") {
      if (i + 1 < n && content[i + 1] === "'") {
        cur += "''";
        i += 2;
        continue;
      }
      quote = null;
      cur += ch;
      i += 1;
      continue;
    }
    if (quote === '"' && ch === '"') {
      quote = null;
      cur += ch;
      i += 1;
      continue;
    }
    if (quote === null) {
      if ((ch === '"' || ch === "'") && atTokenStart) {
        quote = ch;
        atTokenStart = false;
        cur += ch;
        i += 1;
        continue;
      }
      if (ch === ",") {
        const parsed = parseScalar(cur);
        if (!parsed.ok) return { ok: false, error: `inline array item error: ${parsed.error}` };
        if (parsed.value) out.push(parsed.value);
        cur = "";
        atTokenStart = true;
        i += 1;
        continue;
      }
      if (!/\s/.test(ch)) {
        atTokenStart = false;
      }
      cur += ch;
      i += 1;
      continue;
    }
    cur += ch;
    i += 1;
  }

  if (quote !== null) {
    return { ok: false, error: "inline array has an unclosed quote" };
  }
  const tail = parseScalar(cur);
  if (!tail.ok) return { ok: false, error: `inline array item error: ${tail.error}` };
  if (tail.value) out.push(tail.value);
  return { ok: true, items: out };
}

function scalarOpt(raw: Map<string, YamlValue>, key: string): string | null {
  const v = raw.get(key);
  if (v?.kind !== "scalar") return null;
  const trimmed = v.value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function stringList(raw: Map<string, YamlValue>, key: string): string[] {
  const v = raw.get(key);
  if (!v) return [];
  if (v.kind === "list") {
    return v.items.map((s) => s.trim()).filter((s) => s.length > 0);
  }
  if (v.kind === "scalar") {
    const trimmed = v.value.trim();
    return trimmed ? [trimmed] : [];
  }
  return [];
}

function handleListItem(
  relPath: string,
  lineno: number,
  afterIndent: string,
  currentListKey: string | null,
  raw: Map<string, YamlValue>,
  errors: string[],
): void {
  if (!currentListKey) {
    errors.push(`${relPath}:${lineno} list item \`- ...\` has no parent key`);
    return;
  }
  const itemRaw = stripUnquotedComment(afterIndent.slice(2).trim());
  const parsedItem = parseScalar(itemRaw);
  if (!parsedItem.ok) {
    errors.push(`${relPath}:${lineno} ${parsedItem.error}`);
    return;
  }
  const item = parsedItem.value;
  const existing = raw.get(currentListKey);
  if (existing?.kind === "list") {
    if (item) existing.items.push(item);
  } else if (!existing || existing.kind === "null") {
    raw.set(currentListKey, { kind: "list", items: item ? [item] : [] });
  } else {
    errors.push(
      `${relPath}:${lineno} key \`${currentListKey}\` has both a scalar value and list items`,
    );
  }
}

function populateRouteField(
  fm: MapFrontmatter,
  raw: Map<string, YamlValue>,
  keyLines: Map<string, number>,
): void {
  fm.routeLine = keyLines.get("route") ?? null;
  const routeVal = raw.get("route");
  if (!routeVal || routeVal.kind === "null") {
    fm.route = { kind: "omitted_or_empty" };
    return;
  }
  if (routeVal.kind === "list") {
    fm.route = { kind: "list" };
    return;
  }
  const trimmed = routeVal.value.trim();
  if (trimmed === "") {
    fm.route = { kind: "omitted_or_empty" };
  } else if (trimmed === "page") {
    fm.route = { kind: "explicit_page" };
  } else if (
    trimmed === "layout" ||
    trimmed === "branch" ||
    trimmed === "modal" ||
    trimmed === "external"
  ) {
    fm.route = { kind: "kind", route: trimmed };
  } else {
    fm.route = { kind: "invalid", raw: trimmed };
  }
}

function populateFeatureKindField(
  fm: MapFrontmatter,
  raw: Map<string, YamlValue>,
  keyLines: Map<string, number>,
): void {
  const kindLine = keyLines.get("kind") ?? null;
  fm.kindLine = kindLine;
  const kindVal = raw.get("kind");
  if (!kindVal || kindVal.kind === "null") {
    fm.kind = { state: "omitted_or_empty" };
    return;
  }
  if (kindVal.kind === "list") {
    fm.kind = { state: "list", lineNo: kindLine ?? 1 };
    return;
  }
  const trimmed = kindVal.value.trim();
  if (trimmed === "") {
    fm.kind = { state: "empty_quoted", lineNo: kindLine ?? 1 };
  } else if (trimmed === "panel" || trimmed === "section" || trimmed === "overlay") {
    fm.kind = { state: "valid", value: trimmed, lineNo: kindLine ?? 1 };
  } else {
    fm.kind = { state: "invalid", value: trimmed, lineNo: kindLine ?? 1 };
  }
}

export function parseFrontmatter(
  lines: readonly string[],
  relPath: string,
): { frontmatter: MapFrontmatter; bodyStart: number } {
  const fm = emptyFrontmatter();
  const firstLine = lines[0];
  if (firstLine === undefined || trimRightChars(firstLine, " \t\r") !== "---") {
    return { frontmatter: fm, bodyStart: 0 };
  }

  let endIdx = -1;
  for (let i = 1; i < lines.length; i += 1) {
    const candidate = lines[i];
    if (candidate !== undefined && trimRightChars(candidate, " \t\r") === "---") {
      endIdx = i;
      break;
    }
  }

  if (endIdx < 0) {
    fm.present = true;
    fm.errors.push(`${relPath}:1 YAML frontmatter is missing closing delimiter ---`);
    return { frontmatter: fm, bodyStart: 0 };
  }

  fm.present = true;
  const raw = new Map<string, YamlValue>();
  const keyLines = new Map<string, number>();
  let currentListKey: string | null = null;

  for (let idx = 1; idx < endIdx; idx += 1) {
    const rawLine = lines[idx];
    if (rawLine === undefined) continue;
    const lineno = idx + 1;
    const line = rawLine.replace(/\r$/, "");
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const leadingWs = line.match(/^\s*/)?.[0] ?? "";
    if (leadingWs.includes("\t")) {
      fm.errors.push(`${relPath}:${lineno} YAML frontmatter indentation cannot use Tab`);
      continue;
    }

    const afterIndent = line.replace(/^ +/, "");
    const indent = line.length - afterIndent.length;
    if (indent > 0 || afterIndent.startsWith("- ")) {
      if (afterIndent.startsWith("- ")) {
        handleListItem(relPath, lineno, afterIndent, currentListKey, raw, fm.errors);
      } else {
        fm.errors.push(`${relPath}:${lineno} unsupported YAML indentation: ${afterIndent}`);
      }
      continue;
    }

    currentListKey = null;
    const colonIdx = line.indexOf(":");
    if (colonIdx < 0) {
      fm.errors.push(`${relPath}:${lineno} invalid YAML key-value pair: ${line}`);
      continue;
    }

    const key = line.slice(0, colonIdx).trim();
    const vRaw = line.slice(colonIdx + 1);
    if (!key || !/^[A-Za-z0-9_-]+$/.test(key)) {
      fm.errors.push(`${relPath}:${lineno} invalid YAML key: ${key}`);
      continue;
    }

    const firstLineForKey = keyLines.get(key);
    if (firstLineForKey !== undefined) {
      fm.errors.push(
        `${relPath}:${lineno} duplicate YAML key \`${key}\` (first defined at line ${firstLineForKey})`,
      );
      continue;
    }

    keyLines.set(key, lineno);
    const rest = stripUnquotedComment(vRaw.trim());
    if (!rest) {
      raw.set(key, { kind: "null" });
      currentListKey = key;
    } else if (rest.startsWith("[")) {
      const parsedList = parseInlineList(rest);
      if (parsedList.ok) {
        raw.set(key, { kind: "list", items: parsedList.items });
      } else {
        fm.errors.push(`${relPath}:${lineno} ${parsedList.error}`);
      }
    } else {
      const parsedScalar = parseScalar(rest);
      if (!parsedScalar.ok) {
        fm.errors.push(`${relPath}:${lineno} ${parsedScalar.error}`);
      } else if (
        !parsedScalar.isQuoted &&
        (parsedScalar.value === "null" || parsedScalar.value === "~")
      ) {
        raw.set(key, { kind: "null" });
      } else {
        raw.set(key, { kind: "scalar", value: parsedScalar.value });
        currentListKey = key;
      }
    }
  }

  fm.name = scalarOpt(raw, "name");
  fm.appId = scalarOpt(raw, "app_id");
  fm.deprecatedParentLine = keyLines.get("parent") ?? null;
  populateRouteField(fm, raw, keyLines);
  fm.backAction = readScalarField(raw, keyLines, "back_action");
  populateFeatureKindField(fm, raw, keyLines);
  fm.trigger = readScalarField(raw, keyLines, "trigger");
  fm.dismiss = readScalarField(raw, keyLines, "dismiss");
  fm.status = readScalarField(raw, keyLines, "status");
  fm.updatedAt = readScalarField(raw, keyLines, "updated_at");
  fm.sourceRun = readScalarField(raw, keyLines, "source_run");

  fm.aliases = stringList(raw, "aliases");
  for (const rawTag of stringList(raw, "tags")) {
    if (/\s/.test(rawTag) || rawTag.includes("#")) {
      fm.errors.push(`${relPath} tag \`${rawTag}\` must not contain whitespace or \`#\``);
      continue;
    }
    const norm = rawTag.toLowerCase();
    if (!fm.tags.includes(norm)) {
      fm.tags.push(norm);
    }
  }
  fm.unexplored = stringList(raw, "unexplored");

  return { frontmatter: fm, bodyStart: endIdx + 1 };
}
