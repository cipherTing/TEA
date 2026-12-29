import { pixelCenter } from "./geometry.js";
import {
  ELEMENT_REF_REGEX,
  MATCH_MODES,
  type MatchMode,
  type OsFamily,
  type TargetPlatform,
} from "./protocol/schemas.js";
import { type CompactBounds, parseCompactTreeHeaderLine } from "./text.js";

export interface ParsedBounds extends CompactBounds {
  readonly width: number;
  readonly height: number;
  readonly center: readonly [number, number] | null;
}

export interface UiNodeQuery {
  readonly matchText?: string;
  readonly matchLabel?: string;
  readonly matchType?: string;
  readonly matchId?: string;
  readonly matchMode?: MatchMode;
  readonly visible?: boolean;
}

export type UiNodeMatcher = ((node: ParsedUiNode) => unknown) | UiNodeQuery;

export interface QueryableTree<TNode = ParsedUiNode> {
  find(matcher: UiNodeMatcher): TNode | null;
  filter(matcher: UiNodeMatcher): TNode[];
  some(matcher: UiNodeMatcher): boolean;
  every(matcher: UiNodeMatcher): boolean;
  byRef(ref: string): TNode | null;
}

export interface ParsedUiWindow extends QueryableTree {
  readonly id?: string;
  readonly type: string;
  readonly layer: number | null;
  readonly bounds: ParsedBounds | null;
  readonly focused: boolean;
  readonly filtered: boolean;
  readonly roots: readonly ParsedUiNode[];
}

export interface ParsedUiNode extends QueryableTree {
  readonly ref?: string;
  readonly tag: string;
  readonly depth: number;
  readonly appId?: string;
  readonly text?: string;
  readonly label?: string;
  readonly value?: string;
  readonly id?: string;
  readonly hint?: string;
  readonly inputType?: number;
  readonly checkable?: boolean;
  readonly checked: boolean;
  readonly clickable?: boolean;
  readonly disabled: boolean;
  readonly focusable?: boolean;
  readonly focused: boolean;
  readonly longClickable?: boolean;
  readonly password: boolean;
  readonly selected: boolean;
  readonly invisible: boolean;
  readonly offscreen: boolean;
  readonly offscreenDirection?: string;
  readonly clipped: boolean;
  readonly clippedEdges: readonly string[];
  readonly bounds: ParsedBounds | null;
  readonly visible: boolean;
  readonly children: readonly ParsedUiNode[];
  readonly parent: ParsedUiNode | null;
  readonly window: ParsedUiWindow | null;
  closest(matcher: UiNodeMatcher): ParsedUiNode | null;
}

export interface ParseCompactTreeOptions {
  readonly platform?: TargetPlatform | OsFamily;
}

export interface ParsedUiTree extends QueryableTree {
  readonly width: number | null;
  readonly height: number | null;
  readonly rotation?: number;
  readonly windows: readonly ParsedUiWindow[];
  readonly roots: readonly ParsedUiNode[];
  diff(base: DiffTreeInput): string;
}

const DIFF_FALLBACK_MAX_RATIO = 0.65;

export type DiffTreeInput =
  | string
  | { readonly tree: string; readonly app?: string | null; readonly page?: string | null }
  | ParsedUiTree;

const REF_CAPTURE_SOURCE = ELEMENT_REF_REGEX.source.replace(/^\^/, "").replace(/\$$/, "");
const DEPTH_NODE_RE = new RegExp(
  `^d(\\d+)\\s+(?:(${REF_CAPTURE_SOURCE})\\s+)?(\\S+)(?:\\s+([\\s\\S]*))?$`,
);
const LEGACY_NODE_RE = new RegExp(
  `^( *)-\\s+(?:(${REF_CAPTURE_SOURCE})\\s+)?(\\S+)(?:\\s+([\\s\\S]*))?$`,
);

const ALLOWED_QUERY_KEYS = [
  "matchText",
  "matchLabel",
  "matchType",
  "matchId",
  "matchMode",
  "visible",
] as const;
const ALLOWED_QUERY_KEY_SET: ReadonlySet<string> = new Set(ALLOWED_QUERY_KEYS);
const ALLOWED_MATCH_MODES: ReadonlySet<string> = new Set(MATCH_MODES);

const treeRefMaps = new WeakMap<ParsedUiTree, Map<string, ParsedUiNode>>();
const parsedTreeMeta = new WeakMap<object, { readonly tree: string; readonly fg: string | null }>();

function unescapeCompactString(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch !== "\\" || i + 1 >= raw.length) {
      out += ch ?? "";
      continue;
    }
    i += 1;
    const next = raw[i];
    switch (next) {
      case "\\":
        out += "\\";
        break;
      case '"':
        out += '"';
        break;
      case "n":
        out += "\n";
        break;
      case "r":
        out += "\r";
        break;
      case "t":
        out += "\t";
        break;
      default:
        out += next ?? "";
        break;
    }
  }
  return out;
}

function scanCompactTokens(rest: string): {
  readonly unquoted: string;
  readonly attrs: Record<string, string>;
} {
  let unquoted = "";
  const attrs = Object.create(null) as Record<string, string>;
  let i = 0;

  while (i < rest.length) {
    const ch = rest[i];
    if (ch === '"') {
      const keyMatch = /([A-Za-z0-9_-]+)=$/.exec(unquoted);
      let j = i + 1;
      let escaped = false;
      while (j < rest.length) {
        const qch = rest[j];
        if (escaped) {
          escaped = false;
        } else if (qch === "\\") {
          escaped = true;
        } else if (qch === '"') {
          break;
        }
        j += 1;
      }
      const rawVal = rest.slice(i + 1, j);
      const attrKey = keyMatch?.[1];
      if (attrKey !== undefined) {
        attrs[attrKey] = unescapeCompactString(rawVal);
      }
      unquoted += '""';
      i = j < rest.length ? j + 1 : rest.length;
    } else {
      unquoted += ch ?? "";
      i += 1;
    }
  }

  return { unquoted, attrs };
}

function compileStringCriterion(
  key: string,
  raw: unknown,
  mode: MatchMode,
): (actual: string | undefined) => boolean {
  if (typeof raw !== "string") {
    throw new TypeError(`${key} must be a string`);
  }
  const needle = raw.trim();
  if (!needle) {
    throw new TypeError(`${key} must be a non-empty string`);
  }
  if (mode === "regex") {
    let re: RegExp;
    try {
      re = new RegExp(needle, "is");
    } catch (err) {
      throw new TypeError(
        `${key} is not a valid regex: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
    return (actual) => typeof actual === "string" && re.test(actual.trim());
  }
  const lowered = needle.toLowerCase();
  if (mode === "exact") {
    return (actual) => typeof actual === "string" && actual.trim().toLowerCase() === lowered;
  }
  return (actual) => typeof actual === "string" && actual.trim().toLowerCase().includes(lowered);
}

function compileMatcher(matcher: UiNodeMatcher): (node: ParsedUiNode) => unknown {
  if (typeof matcher === "function") {
    return (node) => {
      const result = matcher(node);
      if (typeof (result as { then?: unknown } | null)?.then === "function") {
        if (result instanceof Promise) void result.catch(() => undefined);
        throw new TypeError("Tree predicates must be synchronous.");
      }
      return result;
    };
  }
  if (!matcher || typeof matcher !== "object" || Array.isArray(matcher)) {
    throw new TypeError("matcher must be a function or query object");
  }
  const record = matcher as Record<string, unknown>;
  const unknown = Object.keys(record).filter((k) => !ALLOWED_QUERY_KEY_SET.has(k));
  if (unknown.length > 0) {
    throw new TypeError(
      `Unknown query key(s): ${unknown.join(", ")}. Allowed keys: ${ALLOWED_QUERY_KEYS.join(", ")}`,
    );
  }
  let mode: MatchMode = "contains";
  if (record.matchMode !== undefined) {
    if (typeof record.matchMode !== "string" || !ALLOWED_MATCH_MODES.has(record.matchMode)) {
      throw new TypeError('matchMode must be "contains", "exact", or "regex"');
    }
    mode = record.matchMode as MatchMode;
  }
  const checks: Array<(n: ParsedUiNode) => boolean> = [];
  if (record.matchText !== undefined) {
    const fn = compileStringCriterion("matchText", record.matchText, mode);
    checks.push((n) => fn(n.text));
  }
  if (record.matchLabel !== undefined) {
    const fn = compileStringCriterion("matchLabel", record.matchLabel, mode);
    checks.push((n) => fn(n.label));
  }
  if (record.matchType !== undefined) {
    const fn = compileStringCriterion("matchType", record.matchType, mode);
    checks.push((n) => fn(n.tag));
  }
  if (record.matchId !== undefined) {
    const fn = compileStringCriterion("matchId", record.matchId, mode);
    checks.push((n) => fn(n.id));
  }
  if (record.visible !== undefined) {
    if (typeof record.visible !== "boolean") {
      throw new TypeError("visible must be a boolean");
    }
    const wantVisible = record.visible;
    checks.push((n) => n.visible === wantVisible);
  }
  if (checks.length === 0) {
    throw new TypeError(
      "query object must include at least one of: matchText, matchLabel, matchType, matchId, visible",
    );
  }
  return (node) => checks.every((check) => check(node));
}

function walkRootsFind(
  roots: readonly ParsedUiNode[],
  matcher: UiNodeMatcher,
): ParsedUiNode | null {
  const predicate = compileMatcher(matcher);
  for (const root of roots) {
    const stack: ParsedUiNode[] = [root];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (!cur) continue;
      if (predicate(cur)) return cur;
      for (let i = cur.children.length - 1; i >= 0; i -= 1) {
        const child = cur.children[i];
        if (child) stack.push(child);
      }
    }
  }
  return null;
}

function walkRootsFilter(roots: readonly ParsedUiNode[], matcher: UiNodeMatcher): ParsedUiNode[] {
  const predicate = compileMatcher(matcher);
  const out: ParsedUiNode[] = [];
  for (const root of roots) {
    const stack: ParsedUiNode[] = [root];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (!cur) continue;
      if (predicate(cur)) out.push(cur);
      for (let i = cur.children.length - 1; i >= 0; i -= 1) {
        const child = cur.children[i];
        if (child) stack.push(child);
      }
    }
  }
  return out;
}

function walkRootsEvery(roots: readonly ParsedUiNode[], matcher: UiNodeMatcher): boolean {
  const predicate = compileMatcher(matcher);
  for (const root of roots) {
    const stack: ParsedUiNode[] = [root];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (!cur) continue;
      if (!predicate(cur)) return false;
      for (let i = cur.children.length - 1; i >= 0; i -= 1) {
        const child = cur.children[i];
        if (child) stack.push(child);
      }
    }
  }
  return true;
}

function getTreeRefMap(tree: ParsedUiTree): Map<string, ParsedUiNode> {
  const existing = treeRefMaps.get(tree);
  if (existing) return existing;
  const refMap = new Map<string, ParsedUiNode>();
  for (const root of tree.roots) {
    const stack: ParsedUiNode[] = [root];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (!cur) continue;
      if (cur.ref !== undefined && !refMap.has(cur.ref)) {
        refMap.set(cur.ref, cur);
      }
      for (let i = cur.children.length - 1; i >= 0; i -= 1) {
        const child = cur.children[i];
        if (child) stack.push(child);
      }
    }
  }
  treeRefMaps.set(tree, refMap);
  return refMap;
}

class UiNodeImpl implements ParsedUiNode {
  declare readonly ref?: string;
  tag: string;
  depth: number;
  declare appId?: string;
  declare text?: string;
  declare label?: string;
  declare value?: string;
  declare id?: string;
  declare hint?: string;
  declare inputType?: number;
  declare checkable?: boolean;
  checked = false;
  declare clickable?: boolean;
  disabled = false;
  declare focusable?: boolean;
  focused = false;
  declare longClickable?: boolean;
  password = false;
  selected = false;
  invisible = false;
  offscreen = false;
  declare offscreenDirection?: string;
  clipped = false;
  clippedEdges: string[] = [];
  bounds: ParsedBounds | null = null;
  visible = false;
  children: ParsedUiNode[] = [];
  declare readonly parent: ParsedUiNode | null;
  declare readonly window: ParsedUiWindow | null;

  constructor(tag: string, depth: number) {
    this.tag = tag;
    this.depth = depth;
  }

  closest(matcher: UiNodeMatcher): ParsedUiNode | null {
    const predicate = compileMatcher(matcher);
    for (let node: ParsedUiNode | null = this; node !== null; node = node.parent) {
      if (predicate(node)) return node;
    }
    return null;
  }

  find(matcher: UiNodeMatcher): ParsedUiNode | null {
    return walkRootsFind([this], matcher);
  }

  filter(matcher: UiNodeMatcher): ParsedUiNode[] {
    return walkRootsFilter([this], matcher);
  }

  some(matcher: UiNodeMatcher): boolean {
    return walkRootsFind([this], matcher) !== null;
  }

  every(matcher: UiNodeMatcher): boolean {
    return walkRootsEvery([this], matcher);
  }

  byRef(ref: string): ParsedUiNode | null {
    if (typeof ref !== "string" || !ref.startsWith("@")) return null;
    return walkRootsFind([this], (n) => n.ref === ref);
  }
}

class UiWindowImpl implements ParsedUiWindow {
  declare id?: string;
  type: string;
  layer: number | null;
  bounds: ParsedBounds | null;
  focused: boolean;
  filtered: boolean;
  roots: ParsedUiNode[] = [];

  constructor(init: {
    id?: string;
    type: string;
    layer: number | null;
    bounds: ParsedBounds | null;
    focused: boolean;
    filtered: boolean;
  }) {
    if (init.id !== undefined) this.id = init.id;
    this.type = init.type;
    this.layer = init.layer;
    this.bounds = init.bounds;
    this.focused = init.focused;
    this.filtered = init.filtered;
  }

  find(matcher: UiNodeMatcher): ParsedUiNode | null {
    return walkRootsFind(this.roots, matcher);
  }

  filter(matcher: UiNodeMatcher): ParsedUiNode[] {
    return walkRootsFilter(this.roots, matcher);
  }

  some(matcher: UiNodeMatcher): boolean {
    return walkRootsFind(this.roots, matcher) !== null;
  }

  every(matcher: UiNodeMatcher): boolean {
    return walkRootsEvery(this.roots, matcher);
  }

  byRef(ref: string): ParsedUiNode | null {
    if (typeof ref !== "string" || !ref.startsWith("@")) return null;
    return walkRootsFind(this.roots, (n) => n.ref === ref);
  }
}

class UiTreeImpl implements ParsedUiTree {
  width: number | null = null;
  height: number | null = null;
  declare rotation?: number;
  windows: UiWindowImpl[] = [];
  roots: ParsedUiNode[] = [];

  find(matcher: UiNodeMatcher): ParsedUiNode | null {
    return walkRootsFind(this.roots, matcher);
  }

  filter(matcher: UiNodeMatcher): ParsedUiNode[] {
    return walkRootsFilter(this.roots, matcher);
  }

  some(matcher: UiNodeMatcher): boolean {
    return walkRootsFind(this.roots, matcher) !== null;
  }

  every(matcher: UiNodeMatcher): boolean {
    return walkRootsEvery(this.roots, matcher);
  }

  byRef(ref: string): ParsedUiNode | null {
    if (typeof ref !== "string" || !ref.startsWith("@")) return null;
    return getTreeRefMap(this).get(ref) ?? null;
  }

  diff(base: DiffTreeInput): string {
    return diffCompactTrees(base, this);
  }
}

function utf8ByteLength(str: string): number {
  let bytes = 0;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function extractExpandedWindowIds(rawTree: string): string[] {
  if (!rawTree) return [];
  const ids: string[] = [];
  let current: { id: string; filtered: boolean; hasNode: boolean } | null = null;
  const flush = () => {
    if (current?.id && !current.filtered && current.hasNode) {
      ids.push(current.id);
    }
  };
  for (const rawLine of rawTree.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    const headerMatch = /^\[window\s+(.+)\]$/.exec(line);
    if (headerMatch) {
      flush();
      const body = headerMatch[1] ?? "";
      const idMatch = /\bid=([^\s\]]+)/.exec(body);
      current = {
        id: idMatch?.[1] ?? "",
        filtered: /\bfiltered\b/.test(body),
        hasNode: false,
      };
      continue;
    }
    if (current && !current.hasNode && /^(?:d\d+\s|\s*-\s)/.test(line)) {
      current.hasNode = true;
    }
  }
  flush();
  return ids;
}

function splitNonEmptyLines(raw: string): string[] {
  return raw ? raw.split(/\r?\n/).filter((l) => l.length > 0) : [];
}

type DiffOp = { readonly kind: "keep" | "add" | "remove"; readonly line: string };

function diffLineSlice(prev: readonly string[], next: readonly string[]): DiffOp[] {
  let start = 0;
  let endPrev = prev.length;
  let endNext = next.length;

  while (start < endPrev && start < endNext && prev[start] === next[start]) {
    start += 1;
  }
  while (endPrev > start && endNext > start && prev[endPrev - 1] === next[endNext - 1]) {
    endPrev -= 1;
    endNext -= 1;
  }

  const midPrev = prev.slice(start, endPrev);
  const midNext = next.slice(start, endNext);
  const ops: DiffOp[] = [];

  for (let i = 0; i < start; i += 1) {
    const line = prev[i];
    if (line !== undefined) ops.push({ kind: "keep", line });
  }

  const m = midPrev.length;
  const n = midNext.length;
  if (m === 0) {
    for (const line of midNext) ops.push({ kind: "add", line });
  } else if (n === 0) {
    for (const line of midPrev) ops.push({ kind: "remove", line });
  } else if (m * n <= 250_000) {
    const cols = n + 1;
    const dp = new Int32Array((m + 1) * cols);
    for (let i = m - 1; i >= 0; i -= 1) {
      const pi = midPrev[i];
      const row = i * cols;
      const nextRow = (i + 1) * cols;
      for (let j = n - 1; j >= 0; j -= 1) {
        if (pi === midNext[j]) {
          dp[row + j] = (dp[nextRow + j + 1] ?? 0) + 1;
        } else {
          const down = dp[nextRow + j] ?? 0;
          const right = dp[row + j + 1] ?? 0;
          dp[row + j] = Math.max(down, right);
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      const pLine = midPrev[i];
      const nLine = midNext[j];
      if (pLine === nLine && pLine !== undefined) {
        ops.push({ kind: "keep", line: pLine });
        i += 1;
        j += 1;
      } else if ((dp[(i + 1) * cols + j] ?? 0) >= (dp[i * cols + j + 1] ?? 0)) {
        if (pLine !== undefined) ops.push({ kind: "remove", line: pLine });
        i += 1;
      } else {
        if (nLine !== undefined) ops.push({ kind: "add", line: nLine });
        j += 1;
      }
    }
    while (i < m) {
      const line = midPrev[i];
      if (line !== undefined) ops.push({ kind: "remove", line });
      i += 1;
    }
    while (j < n) {
      const line = midNext[j];
      if (line !== undefined) ops.push({ kind: "add", line });
      j += 1;
    }
  } else {
    for (const line of midPrev) ops.push({ kind: "remove", line });
    for (const line of midNext) ops.push({ kind: "add", line });
  }

  for (let i = endPrev; i < prev.length; i += 1) {
    const line = prev[i];
    if (line !== undefined) ops.push({ kind: "keep", line });
  }
  return ops;
}

function renderCompactDiffBody(
  prevTree: string,
  nextTree: string,
): { readonly body: string; readonly added: number; readonly removed: number } {
  const ops = diffLineSlice(splitNonEmptyLines(prevTree), splitNonEmptyLines(nextTree));
  const out: string[] = [];
  let currentWindowHeader: string | null = null;
  let emittedWindowHeader: string | null = null;
  let added = 0;
  let removed = 0;

  for (const op of ops) {
    const isWindowHeader = op.line.startsWith("[window ") && op.line.endsWith("]");
    if (op.kind === "keep") {
      if (isWindowHeader) currentWindowHeader = op.line;
      continue;
    }
    if (isWindowHeader) {
      if (op.kind === "add") {
        currentWindowHeader = op.line;
        emittedWindowHeader = op.line;
      }
      out.push(`${op.kind === "add" ? "+ " : "- "}${op.line}`);
      if (op.kind === "add") added += 1;
      else removed += 1;
      continue;
    }
    if (currentWindowHeader && emittedWindowHeader !== currentWindowHeader) {
      out.push(currentWindowHeader);
      emittedWindowHeader = currentWindowHeader;
    }
    out.push(`${op.kind === "add" ? "+ " : "- "}${op.line}`);
    if (op.kind === "add") added += 1;
    else removed += 1;
  }

  return { body: out.join("\n"), added, removed };
}

function unwrapDiffInput(
  input: DiffTreeInput,
  label: string,
): { readonly tree: string; readonly fg: string | null } {
  if (typeof input === "string") {
    return { tree: input, fg: null };
  }
  if (input !== null && typeof input === "object") {
    const meta = parsedTreeMeta.get(input);
    if (meta) return meta;
    if ("tree" in input && typeof input.tree === "string") {
      const fg =
        typeof input.app === "string"
          ? input.app
          : typeof input.page === "string"
            ? input.page
            : null;
      return { tree: input.tree, fg };
    }
  }
  throw new TypeError(`${label} expects a compact tree string, UiTreeSnapshot, or ParsedUiTree`);
}

/** Computes a compact line-level diff between two snapshots/trees (`base` -> `next`). */
export function diffCompactTrees(baseInput: DiffTreeInput, nextInput: DiffTreeInput): string {
  const base = unwrapDiffInput(baseInput, "diff(base)");
  const next = unwrapDiffInput(nextInput, "diff(next)");

  if (base.fg && next.fg && base.fg !== next.fg) {
    return `[diff fallback=context_changed]\n${next.tree}`;
  }
  const baseWins = extractExpandedWindowIds(base.tree);
  const nextWins = extractExpandedWindowIds(next.tree);
  const winsDiffer =
    baseWins.length !== nextWins.length || baseWins.some((win, idx) => win !== nextWins[idx]);
  if (winsDiffer) {
    return `[diff fallback=context_changed]\n${next.tree}`;
  }

  const res = renderCompactDiffBody(base.tree, next.tree);
  if (res.added === 0 && res.removed === 0) {
    return "[diff unchanged]";
  }

  const fullBytes = Math.max(1, utf8ByteLength(next.tree));
  const provisionalHeader = `[diff +${res.added} -${res.removed} saved=00%]`;
  const diffBytes = utf8ByteLength(`${provisionalHeader}\n${res.body}`);
  if (diffBytes > fullBytes * DIFF_FALLBACK_MAX_RATIO) {
    return `[diff fallback=diff_too_large]\n${next.tree}`;
  }

  const savedPercent = Math.max(0, Math.round((1 - diffBytes / fullBytes) * 100));
  const header = `[diff +${res.added} -${res.removed} saved=${savedPercent}%]`;
  return `${header}\n${res.body}`;
}

function makeBounds(left: number, top: number, right: number, bottom: number): ParsedBounds {
  return {
    left,
    top,
    right,
    bottom,
    width: right - left,
    height: bottom - top,
    center: pixelCenter({ left, top, right, bottom }),
  };
}

function parseBounds(unquoted: string): {
  readonly bounds: ParsedBounds | null;
  readonly remaining: string;
} {
  const boundsMatch = /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]\s*$/.exec(unquoted);
  if (!boundsMatch?.[1] || !boundsMatch[2] || !boundsMatch[3] || !boundsMatch[4]) {
    return { bounds: null, remaining: unquoted };
  }
  return {
    bounds: makeBounds(
      Number.parseInt(boundsMatch[1], 10),
      Number.parseInt(boundsMatch[2], 10),
      Number.parseInt(boundsMatch[3], 10),
      Number.parseInt(boundsMatch[4], 10),
    ),
    remaining: unquoted.slice(0, boundsMatch.index),
  };
}

function parseWindowHeader(trimmed: string): UiWindowImpl | null {
  if (!trimmed.startsWith("[window ") || !trimmed.endsWith("]")) return null;
  const inner = trimmed.slice("[window ".length, -1).trim();
  const idMatch = /(?:^|\s)id=([^\s\]]+)/.exec(inner);
  const typeMatch = /(?:^|\s)type=([A-Za-z0-9_-]+)/.exec(inner);
  const layerMatch = /(?:^|\s)layer=(-?\d+)/.exec(inner);
  const boundsMatch = /(?:^|\s)bounds=\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/.exec(inner);
  const bounds =
    boundsMatch?.[1] && boundsMatch[2] && boundsMatch[3] && boundsMatch[4]
      ? makeBounds(
          Number.parseInt(boundsMatch[1], 10),
          Number.parseInt(boundsMatch[2], 10),
          Number.parseInt(boundsMatch[3], 10),
          Number.parseInt(boundsMatch[4], 10),
        )
      : null;

  return new UiWindowImpl({
    ...(idMatch?.[1] !== undefined ? { id: idMatch[1] } : {}),
    type: typeMatch?.[1] ?? "other",
    layer: layerMatch?.[1] !== undefined ? Number.parseInt(layerMatch[1], 10) : null,
    bounds,
    focused: /(?:^|\s)focused(?:\s|$)/.test(inner),
    filtered: /(?:^|\s)filtered(?:\s|$)/.test(inner),
  });
}

function normalizePlatformFamily(raw: TargetPlatform | OsFamily | undefined): OsFamily | null {
  if (raw === "ios" || raw === "ios-simulator" || raw === "ios-device") return "ios";
  if (raw === "android") return "android";
  return null;
}

function parseNodePrefix(
  line: string,
  trimmed: string,
): {
  readonly depth: number;
  readonly ref?: string;
  readonly tag: string;
  readonly rest: string;
} | null {
  const depthMatch = DEPTH_NODE_RE.exec(trimmed);
  if (depthMatch?.[1] && depthMatch[3]) {
    return {
      depth: Number.parseInt(depthMatch[1], 10),
      ...(depthMatch[2] !== undefined ? { ref: depthMatch[2] } : {}),
      tag: depthMatch[3],
      rest: depthMatch[4] ?? "",
    };
  }
  const legacyMatch = LEGACY_NODE_RE.exec(line);
  if (legacyMatch?.[1] !== undefined && legacyMatch[3]) {
    return {
      depth: Math.floor(legacyMatch[1].length / 2),
      ...(legacyMatch[2] !== undefined ? { ref: legacyMatch[2] } : {}),
      tag: legacyMatch[3],
      rest: legacyMatch[4] ?? "",
    };
  }
  return null;
}

/** Parses a compact UI tree string (or `{ tree }` result) into a hierarchical `ParsedUiTree`. */
export function parseCompactTree(
  input:
    | string
    | { readonly tree: string; readonly page?: string | null; readonly app?: string | null },
  opts?: ParseCompactTreeOptions,
): ParsedUiTree {
  let rawTree: string;
  let inferredPlatform: OsFamily | undefined;
  let fg: string | null = null;

  if (typeof input === "string") {
    rawTree = input;
  } else if (input !== null && typeof input === "object" && typeof input.tree === "string") {
    rawTree = input.tree;
    if ("app" in input && !("page" in input)) {
      inferredPlatform = "ios";
    } else if ("page" in input) {
      inferredPlatform = "android";
    }
    fg =
      typeof input.app === "string"
        ? input.app
        : typeof input.page === "string"
          ? input.page
          : null;
  } else {
    throw new TypeError(
      "parseCompactTree expects a compact tree string or an object with a string 'tree' property",
    );
  }

  const resolvedPlatform = normalizePlatformFamily(opts?.platform) ?? inferredPlatform ?? "android";
  const isIos = resolvedPlatform === "ios";

  const tree = new UiTreeImpl();
  parsedTreeMeta.set(tree, { tree: rawTree, fg });

  const stack: UiNodeImpl[] = [];
  let currentWindow: UiWindowImpl | null = null;

  for (const line of rawTree.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (trimmed.startsWith("[window ") && trimmed.endsWith("]")) {
      const win = parseWindowHeader(trimmed);
      if (win) {
        tree.windows.push(win);
        currentWindow = win;
        stack.length = 0;
      }
      continue;
    }

    if (trimmed.startsWith("[")) {
      if (tree.width === null) {
        const header = parseCompactTreeHeaderLine(trimmed);
        if (header) {
          tree.width = header.width;
          tree.height = header.height;
          if (header.rotation !== undefined) {
            tree.rotation = header.rotation;
          }
        }
      }
      continue;
    }

    const prefix = parseNodePrefix(line, trimmed);
    if (!prefix) continue;

    const { unquoted, attrs } = scanCompactTokens(prefix.rest);
    const { bounds, remaining: rawRemaining } = parseBounds(unquoted);
    const remaining = rawRemaining.trim();

    const flags = Object.create(null) as Record<string, boolean>;
    const clippedEdges: string[] = [];
    let offscreenDirection: string | undefined;
    let inputType: number | undefined;

    if (remaining.length > 0) {
      for (const tok of remaining.split(/\s+/)) {
        if (!tok) continue;
        const eqIdx = tok.indexOf("=");
        if (eqIdx === -1) {
          flags[tok] = true;
        } else {
          const key = tok.slice(0, eqIdx);
          const val = tok.slice(eqIdx + 1);
          if (key === "input-type") {
            if (/^-?\d+$/.test(val)) {
              inputType = Number.parseInt(val, 10);
            }
          } else if (key === "clipped") {
            for (const part of val.split(",")) {
              if (part) clippedEdges.push(part);
            }
          } else if (key === "offscreen") {
            flags.offscreen = true;
            if (val) offscreenDirection = val;
          }
        }
      }
    }

    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      if (!top || top.depth < prefix.depth) break;
      stack.pop();
    }
    const parentNode = stack[stack.length - 1] ?? null;

    const node = new UiNodeImpl(prefix.tag, prefix.depth);
    if (prefix.ref !== undefined) {
      Object.defineProperty(node, "ref", { value: prefix.ref, enumerable: true });
    }
    const inheritedAppId = attrs["app-id"] ?? parentNode?.appId;
    if (inheritedAppId !== undefined) node.appId = inheritedAppId;
    if (attrs.text !== undefined) node.text = attrs.text;
    if (attrs.label !== undefined) node.label = attrs.label;
    if (attrs.value !== undefined) node.value = attrs.value;
    if (attrs.id !== undefined) node.id = attrs.id;
    if (attrs.hint !== undefined) node.hint = attrs.hint;
    node.checked = Boolean(flags.checked);
    node.disabled = Boolean(flags.disabled);
    node.focused = Boolean(flags.focused);
    node.password = Boolean(flags.password);
    node.selected = Boolean(flags.selected);
    if (!isIos) {
      if (inputType !== undefined) node.inputType = inputType;
      node.checkable = Boolean(flags.checkable);
      node.clickable = Boolean(flags.clickable);
      node.focusable = Boolean(flags.focusable);
      node.longClickable = Boolean(flags["long-clickable"]);
    }
    node.invisible = Boolean(flags.invisible);
    node.offscreen = Boolean(flags.offscreen);
    if (offscreenDirection !== undefined) node.offscreenDirection = offscreenDirection;
    node.clipped = Boolean(flags.clipped) || clippedEdges.length > 0;
    node.clippedEdges = clippedEdges;
    node.bounds = bounds;
    node.visible =
      bounds !== null &&
      bounds.width > 0 &&
      bounds.height > 0 &&
      !node.invisible &&
      !node.offscreen;

    // Keep parent and window non-enumerable so JSON.stringify / inspect() never recurse circularly.
    Object.defineProperty(node, "parent", {
      value: parentNode,
      enumerable: false,
      configurable: true,
    });
    Object.defineProperty(node, "window", {
      value: currentWindow,
      enumerable: false,
      configurable: true,
    });

    if (parentNode !== null) {
      parentNode.children.push(node);
    } else {
      tree.roots.push(node);
      if (currentWindow !== null) {
        currentWindow.roots.push(node);
      }
    }
    stack.push(node);
  }

  return tree;
}
