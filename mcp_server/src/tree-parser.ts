import vm from "node:vm";
import type { OsFamily, TargetPlatform } from "./device/types.js";

export interface ParsedBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
  center: [number, number];
}

export interface UiNodeQuery {
  matchText?: string;
  matchLabel?: string;
  matchType?: string;
  matchId?: string;
  matchMode?: "contains" | "exact" | "regex";
  visible?: boolean;
}

export type UiNodeMatcher = ((node: ParsedUiNode) => unknown) | UiNodeQuery;

export interface ParsedUiWindow {
  id?: string;
  type: string;
  layer: number | null;
  bounds: ParsedBounds | null;
  focused: boolean;
  filtered: boolean;
  roots: ParsedUiNode[];
  find(matcher: UiNodeMatcher): ParsedUiNode | null;
  filter(matcher: UiNodeMatcher): ParsedUiNode[];
  some(matcher: UiNodeMatcher): boolean;
  every(matcher: UiNodeMatcher): boolean;
  byRef(ref: string): ParsedUiNode | null;
}

export interface ParsedUiNode {
  ref?: string;
  tag: string;
  depth: number;
  appId?: string;
  text?: string;
  label?: string;
  value?: string;
  id?: string;
  hint?: string;
  inputType?: number;
  checkable?: boolean;
  checked: boolean;
  clickable?: boolean;
  disabled: boolean;
  focusable?: boolean;
  focused: boolean;
  longClickable?: boolean;
  password: boolean;
  selected: boolean;
  invisible: boolean;
  offscreen: boolean;
  offscreenDirection?: string;
  clipped: boolean;
  clippedEdges: string[];
  bounds: ParsedBounds | null;
  visible: boolean;
  children: ParsedUiNode[];
  readonly parent: ParsedUiNode | null;
  readonly window: ParsedUiWindow | null;
  find(matcher: UiNodeMatcher): ParsedUiNode | null;
  filter(matcher: UiNodeMatcher): ParsedUiNode[];
  some(matcher: UiNodeMatcher): boolean;
  every(matcher: UiNodeMatcher): boolean;
  byRef(ref: string): ParsedUiNode | null;
}

export interface ParseCompactTreeOptions {
  platform?: TargetPlatform | OsFamily;
}

export interface ParsedUiTree {
  width: number | null;
  height: number | null;
  rotation?: number;
  windows: ParsedUiWindow[];
  roots: ParsedUiNode[];
  find(matcher: UiNodeMatcher): ParsedUiNode | null;
  filter(matcher: UiNodeMatcher): ParsedUiNode[];
  some(matcher: UiNodeMatcher): boolean;
  every(matcher: UiNodeMatcher): boolean;
  byRef(ref: string): ParsedUiNode | null;
  diff(base: string | { tree: string; app?: string | null; page?: string | null } | ParsedUiTree): string;
}

export const DIFF_FALLBACK_MAX_RATIO = 0.65;

export type DiffTreeInput =
  | string
  | { tree: string; app?: string | null; page?: string | null }
  | ParsedUiTree;

/**
 * Pure ES2020 self-contained source for `parseCompactTree`, shared as the single source of truth
 * between the Node host (`parseCompactTree`) and the isolated REPL worker (`tea.uiTree()`).
 */
export const TREE_PARSER_JS_SOURCE: string = String.raw`
const parseCompactTree = (function () {
  function unescapeCompactString(raw) {
    let out = "";
    for (let i = 0; i < raw.length; i += 1) {
      const ch = raw[i];
      if (ch !== "\\" || i + 1 >= raw.length) {
        out += ch;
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
          out += next;
          break;
      }
    }
    return out;
  }

  function scanCompactTokens(rest) {
    let unquoted = "";
    const attrs = Object.create(null);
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
        if (keyMatch) {
          attrs[keyMatch[1]] = unescapeCompactString(rawVal);
        }
        unquoted += '""';
        i = j < rest.length ? j + 1 : rest.length;
      } else {
        unquoted += ch;
        i += 1;
      }
    }

    return { unquoted, attrs };
  }

  const ALLOWED_QUERY_KEYS = ["matchText", "matchLabel", "matchType", "matchId", "matchMode", "visible"];
  const ALLOWED_QUERY_KEY_SET = new Set(ALLOWED_QUERY_KEYS);
  const ALLOWED_MATCH_MODES = new Set(["contains", "exact", "regex"]);
  const treeRefMaps = new WeakMap();

  function compileStringCriterion(key, raw, mode) {
    if (typeof raw !== "string") {
      throw new TypeError(key + " must be a string");
    }
    const needle = raw.trim();
    if (!needle) {
      throw new TypeError(key + " must be a non-empty string");
    }
    if (mode === "regex") {
      let re;
      try {
        re = new RegExp(needle, "is");
      } catch (err) {
        throw new TypeError(key + " is not a valid regex: " + (err && err.message ? err.message : String(err)));
      }
      return (actual) => typeof actual === "string" && re.test(actual.trim());
    }
    const lowered = needle.toLowerCase();
    if (mode === "exact") {
      return (actual) => typeof actual === "string" && actual.trim().toLowerCase() === lowered;
    }
    return (actual) => typeof actual === "string" && actual.trim().toLowerCase().includes(lowered);
  }

  function compileMatcher(matcher) {
    if (typeof matcher === "function") {
      return matcher;
    }
    if (!matcher || typeof matcher !== "object" || Array.isArray(matcher)) {
      throw new TypeError("matcher must be a function or query object");
    }
    const keys = Object.keys(matcher);
    const unknown = [];
    for (let i = 0; i < keys.length; i += 1) {
      if (!ALLOWED_QUERY_KEY_SET.has(keys[i])) unknown.push(keys[i]);
    }
    if (unknown.length > 0) {
      throw new TypeError(
        "Unknown query key(s): " + unknown.join(", ") + ". Allowed keys: " + ALLOWED_QUERY_KEYS.join(", ")
      );
    }
    let mode = "contains";
    if (matcher.matchMode !== undefined) {
      if (typeof matcher.matchMode !== "string" || !ALLOWED_MATCH_MODES.has(matcher.matchMode)) {
        throw new TypeError('matchMode must be "contains", "exact", or "regex"');
      }
      mode = matcher.matchMode;
    }
    const checks = [];
    if (matcher.matchText !== undefined) {
      const fn = compileStringCriterion("matchText", matcher.matchText, mode);
      checks.push((n) => fn(n.text));
    }
    if (matcher.matchLabel !== undefined) {
      const fn = compileStringCriterion("matchLabel", matcher.matchLabel, mode);
      checks.push((n) => fn(n.label));
    }
    if (matcher.matchType !== undefined) {
      const fn = compileStringCriterion("matchType", matcher.matchType, mode);
      checks.push((n) => fn(n.tag));
    }
    if (matcher.matchId !== undefined) {
      const fn = compileStringCriterion("matchId", matcher.matchId, mode);
      checks.push((n) => fn(n.id));
    }
    if (matcher.visible !== undefined) {
      if (typeof matcher.visible !== "boolean") {
        throw new TypeError("visible must be a boolean");
      }
      const wantVisible = matcher.visible;
      checks.push((n) => n.visible === wantVisible);
    }
    if (checks.length === 0) {
      throw new TypeError("query object must include at least one of: matchText, matchLabel, matchType, matchId, visible");
    }
    return function queryPredicate(node) {
      for (let i = 0; i < checks.length; i += 1) {
        if (!checks[i](node)) return false;
      }
      return true;
    };
  }

  function walkRoots(roots, matcher, mode) {
    const predicate = compileMatcher(matcher);
    const out = mode === "filter" ? [] : null;
    for (let r = 0; r < roots.length; r += 1) {
      const stack = [roots[r]];
      while (stack.length > 0) {
        const cur = stack.pop();
        const hit = Boolean(predicate(cur));
        if (mode === "find" && hit) return cur;
        if (mode === "every" && !hit) return false;
        if (out !== null && hit) out.push(cur);
        const children = cur.children;
        for (let i = children.length - 1; i >= 0; i -= 1) {
          stack.push(children[i]);
        }
      }
    }
    if (mode === "every") return true;
    return out !== null ? out : null;
  }

  function getTreeRefMap(tree) {
    let refMap = treeRefMaps.get(tree);
    if (refMap) return refMap;
    refMap = new Map();
    const roots = tree.roots;
    for (let r = 0; r < roots.length; r += 1) {
      const stack = [roots[r]];
      while (stack.length > 0) {
        const cur = stack.pop();
        if (cur.ref !== undefined && !refMap.has(cur.ref)) {
          refMap.set(cur.ref, cur);
        }
        const children = cur.children;
        for (let i = children.length - 1; i >= 0; i -= 1) {
          stack.push(children[i]);
        }
      }
    }
    treeRefMaps.set(tree, refMap);
    return refMap;
  }

  function UiNode() {}
  UiNode.prototype.find = function find(matcher) {
    return walkRoots([this], matcher, "find");
  };
  UiNode.prototype.filter = function filter(matcher) {
    return walkRoots([this], matcher, "filter");
  };
  UiNode.prototype.some = function some(matcher) {
    return walkRoots([this], matcher, "find") !== null;
  };
  UiNode.prototype.every = function every(matcher) {
    return walkRoots([this], matcher, "every");
  };
  UiNode.prototype.byRef = function byRef(ref) {
    if (typeof ref !== "string" || !ref.startsWith("@")) return null;
    return walkRoots([this], (n) => n.ref === ref, "find");
  };

  function UiWindow() {}
  UiWindow.prototype.find = function find(matcher) {
    return walkRoots(this.roots, matcher, "find");
  };
  UiWindow.prototype.filter = function filter(matcher) {
    return walkRoots(this.roots, matcher, "filter");
  };
  UiWindow.prototype.some = function some(matcher) {
    return walkRoots(this.roots, matcher, "find") !== null;
  };
  UiWindow.prototype.every = function every(matcher) {
    return walkRoots(this.roots, matcher, "every");
  };
  UiWindow.prototype.byRef = function byRef(ref) {
    if (typeof ref !== "string" || !ref.startsWith("@")) return null;
    return walkRoots(this.roots, (n) => n.ref === ref, "find");
  };

  const parsedTreeMeta = new WeakMap();

  function utf8ByteLength(str) {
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

  function extractExpandedWindowIds(rawTree) {
    if (!rawTree) return [];
    const ids = [];
    let current = null;
    const flush = () => {
      if (current && current.id && !current.filtered && current.hasNode) {
        ids.push(current.id);
      }
    };
    const lines = rawTree.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i].trimEnd();
      const headerMatch = /^\[window\s+(.+)\]$/.exec(line);
      if (headerMatch) {
        flush();
        const body = headerMatch[1] || "";
        const idMatch = /\bid=([^\s\]]+)/.exec(body);
        current = {
          id: idMatch ? idMatch[1] : "",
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

  function splitNonEmptyLines(raw) {
    if (!raw) return [];
    return raw.split(/\r?\n/).filter((l) => l.length > 0);
  }

  function diffLineSlice(prev, next) {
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
    const ops = [];

    for (let i = 0; i < start; i += 1) {
      ops.push({ kind: "keep", line: prev[i] });
    }

    const m = midPrev.length;
    const n = midNext.length;
    if (m === 0) {
      for (let i = 0; i < n; i += 1) ops.push({ kind: "add", line: midNext[i] });
    } else if (n === 0) {
      for (let i = 0; i < m; i += 1) ops.push({ kind: "remove", line: midPrev[i] });
    } else if (m * n <= 250000) {
      const cols = n + 1;
      const dp = new Int32Array((m + 1) * cols);
      for (let i = m - 1; i >= 0; i -= 1) {
        const pi = midPrev[i];
        const row = i * cols;
        const nextRow = (i + 1) * cols;
        for (let j = n - 1; j >= 0; j -= 1) {
          if (pi === midNext[j]) {
            dp[row + j] = dp[nextRow + j + 1] + 1;
          } else {
            const down = dp[nextRow + j];
            const right = dp[row + j + 1];
            dp[row + j] = down >= right ? down : right;
          }
        }
      }
      let i = 0;
      let j = 0;
      while (i < m && j < n) {
        if (midPrev[i] === midNext[j]) {
          ops.push({ kind: "keep", line: midPrev[i] });
          i += 1;
          j += 1;
        } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
          ops.push({ kind: "remove", line: midPrev[i] });
          i += 1;
        } else {
          ops.push({ kind: "add", line: midNext[j] });
          j += 1;
        }
      }
      while (i < m) {
        ops.push({ kind: "remove", line: midPrev[i] });
        i += 1;
      }
      while (j < n) {
        ops.push({ kind: "add", line: midNext[j] });
        j += 1;
      }
    } else {
      for (let i = 0; i < m; i += 1) ops.push({ kind: "remove", line: midPrev[i] });
      for (let i = 0; i < n; i += 1) ops.push({ kind: "add", line: midNext[i] });
    }

    for (let i = endPrev; i < prev.length; i += 1) {
      ops.push({ kind: "keep", line: prev[i] });
    }
    return ops;
  }

  function renderCompactDiffBody(prevTree, nextTree) {
    const ops = diffLineSlice(splitNonEmptyLines(prevTree), splitNonEmptyLines(nextTree));
    const out = [];
    let currentWindowHeader = null;
    let emittedWindowHeader = null;
    let added = 0;
    let removed = 0;

    for (let k = 0; k < ops.length; k += 1) {
      const op = ops[k];
      const isWindowHeader = op.line.startsWith("[window ") && op.line.endsWith("]");
      if (op.kind === "keep") {
        if (isWindowHeader) {
          currentWindowHeader = op.line;
        }
        continue;
      }
      if (isWindowHeader) {
        if (op.kind === "add") {
          currentWindowHeader = op.line;
          emittedWindowHeader = op.line;
        }
        out.push((op.kind === "add" ? "+ " : "- ") + op.line);
        if (op.kind === "add") added += 1;
        else removed += 1;
        continue;
      }
      if (currentWindowHeader && emittedWindowHeader !== currentWindowHeader) {
        out.push(currentWindowHeader);
        emittedWindowHeader = currentWindowHeader;
      }
      out.push((op.kind === "add" ? "+ " : "- ") + op.line);
      if (op.kind === "add") added += 1;
      else removed += 1;
    }

    return { body: out.join("\n"), added, removed };
  }

  function unwrapDiffInput(input, label) {
    if (typeof input === "string") {
      return { tree: input, fg: null };
    }
    if (input !== null && typeof input === "object") {
      const meta = parsedTreeMeta.get(input);
      if (meta) {
        return meta;
      }
      if (typeof input.tree === "string") {
        const fg = typeof input.app === "string"
          ? input.app
          : typeof input.page === "string"
            ? input.page
            : null;
        return { tree: input.tree, fg };
      }
    }
    throw new TypeError(
      label + " expects a compact tree string, UiTreeSnapshot, or ParsedUiTree"
    );
  }

  function diffCompactTrees(baseInput, nextInput) {
    const base = unwrapDiffInput(baseInput, "diff(base)");
    const next = unwrapDiffInput(nextInput, "diff(next)");

    if (base.fg && next.fg && base.fg !== next.fg) {
      return "[diff fallback=context_changed]\n" + next.tree;
    }
    const baseWins = extractExpandedWindowIds(base.tree);
    const nextWins = extractExpandedWindowIds(next.tree);
    let winsDiffer = baseWins.length !== nextWins.length;
    if (!winsDiffer) {
      for (let i = 0; i < baseWins.length; i += 1) {
        if (baseWins[i] !== nextWins[i]) {
          winsDiffer = true;
          break;
        }
      }
    }
    if (winsDiffer) {
      return "[diff fallback=context_changed]\n" + next.tree;
    }

    const res = renderCompactDiffBody(base.tree, next.tree);
    if (res.added === 0 && res.removed === 0) {
      return "[diff unchanged]";
    }

    const fullBytes = Math.max(1, utf8ByteLength(next.tree));
    const provisionalHeader = "[diff +" + res.added + " -" + res.removed + " saved=00%]";
    const diffBytes = utf8ByteLength(provisionalHeader + "\n" + res.body);
    if (diffBytes > fullBytes * 0.65) {
      return "[diff fallback=diff_too_large]\n" + next.tree;
    }

    const savedPercent = Math.max(0, Math.round((1 - diffBytes / fullBytes) * 100));
    const header = "[diff +" + res.added + " -" + res.removed + " saved=" + savedPercent + "%]";
    return header + "\n" + res.body;
  }

  function UiTree() {}
  UiTree.prototype.find = function find(matcher) {
    return walkRoots(this.roots, matcher, "find");
  };
  UiTree.prototype.filter = function filter(matcher) {
    return walkRoots(this.roots, matcher, "filter");
  };
  UiTree.prototype.some = function some(matcher) {
    return walkRoots(this.roots, matcher, "find") !== null;
  };
  UiTree.prototype.every = function every(matcher) {
    return walkRoots(this.roots, matcher, "every");
  };
  UiTree.prototype.byRef = function byRef(ref) {
    if (typeof ref !== "string" || !ref.startsWith("@")) return null;
    return getTreeRefMap(this).get(ref) || null;
  };
  UiTree.prototype.diff = function diff(base) {
    return diffCompactTrees(base, this);
  };

  function makeBounds(left, top, right, bottom) {
    const width = right - left;
    const height = bottom - top;
    const cx = Math.round((left + right) / 2);
    const cy = Math.round((top + bottom) / 2);
    return {
      left,
      top,
      right,
      bottom,
      width,
      height,
      center: [cx === 0 ? 0 : cx, cy === 0 ? 0 : cy],
    };
  }

  function parseBounds(unquoted) {
    const boundsMatch = /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]\s*$/.exec(unquoted);
    if (!boundsMatch) {
      return { bounds: null, remaining: unquoted };
    }
    const left = Number.parseInt(boundsMatch[1], 10);
    const top = Number.parseInt(boundsMatch[2], 10);
    const right = Number.parseInt(boundsMatch[3], 10);
    const bottom = Number.parseInt(boundsMatch[4], 10);
    return {
      bounds: makeBounds(left, top, right, bottom),
      remaining: unquoted.slice(0, boundsMatch.index),
    };
  }

  function parseWindowHeader(trimmed) {
    if (!trimmed.startsWith("[window ") || !trimmed.endsWith("]")) return null;
    const inner = trimmed.slice("[window ".length, -1).trim();
    const idMatch = /(?:^|\s)id=([^\s\]]+)/.exec(inner);
    const typeMatch = /(?:^|\s)type=([A-Za-z0-9_-]+)/.exec(inner);
    const layerMatch = /(?:^|\s)layer=(-?\d+)/.exec(inner);
    const boundsMatch = /(?:^|\s)bounds=\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/.exec(inner);
    const win = new UiWindow();
    if (idMatch) win.id = idMatch[1];
    win.type = typeMatch ? typeMatch[1] : "other";
    win.layer = layerMatch ? Number.parseInt(layerMatch[1], 10) : null;
    win.bounds = boundsMatch
      ? makeBounds(
          Number.parseInt(boundsMatch[1], 10),
          Number.parseInt(boundsMatch[2], 10),
          Number.parseInt(boundsMatch[3], 10),
          Number.parseInt(boundsMatch[4], 10)
        )
      : null;
    win.focused = /(?:^|\s)focused(?:\s|$)/.test(inner);
    win.filtered = /(?:^|\s)filtered(?:\s|$)/.test(inner);
    win.roots = [];
    return win;
  }

  function parseCompactTree(input, opts) {
    let rawTree;
    let inferredPlatform;
    if (typeof input === "string") {
      rawTree = input;
    } else if (input !== null && typeof input === "object" && typeof input.tree === "string") {
      rawTree = input.tree;
      if ("app" in input && !("page" in input)) {
        inferredPlatform = "ios";
      } else if ("page" in input) {
        inferredPlatform = "android";
      }
    } else {
      throw new TypeError(
        "parseCompactTree expects a compact tree string or an object with a string 'tree' property"
      );
    }

    const normalizePlatformFamily = (raw) => {
      if (raw === "ios" || raw === "ios-simulator" || raw === "ios-device") {
        return "ios";
      }
      if (raw === "android") {
        return "android";
      }
      return null;
    };
    const explicitPlatform =
      opts && typeof opts === "object" ? normalizePlatformFamily(opts.platform) : null;
    const resolvedPlatform = explicitPlatform || inferredPlatform || "android";
    const isIos = resolvedPlatform === "ios";

    const tree = new UiTree();
    tree.width = null;
    tree.height = null;
    tree.windows = [];
    tree.roots = [];
    const fg =
      input !== null && typeof input === "object"
        ? typeof input.app === "string"
          ? input.app
          : typeof input.page === "string"
            ? input.page
            : null
        : null;
    parsedTreeMeta.set(tree, { tree: rawTree, fg });

    const stack = [];
    let currentWindow = null;
    const lines = rawTree.split(/\r?\n/);

    for (let li = 0; li < lines.length; li += 1) {
      const line = lines[li];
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
          const headerMatch = /^\[(\d+)x(\d+)(?:\s+rotation=(-?\d+))?\]$/.exec(trimmed);
          if (headerMatch) {
            tree.width = Number.parseInt(headerMatch[1], 10);
            tree.height = Number.parseInt(headerMatch[2], 10);
            if (headerMatch[3] !== undefined) {
              tree.rotation = Number.parseInt(headerMatch[3], 10);
            }
          }
        }
        continue;
      }

      // Support active depth-prefix format ('d0 ', 'd1 ', ...) and legacy 2-space indented '- ' format.
      const depthMatch = /^d(\d+)\s+(?:(@[0-9a-z]{6,8})\s+)?(\S+)(?:\s+(.*))?$/.exec(trimmed);
      let depth;
      let ref;
      let tag;
      let rest;
      if (depthMatch) {
        depth = Number.parseInt(depthMatch[1], 10);
        ref = depthMatch[2];
        tag = depthMatch[3];
        rest = depthMatch[4] || "";
      } else {
        const legacyMatch = /^( *)-\s+(?:(@[0-9a-z]{6,8})\s+)?(\S+)(?:\s+(.*))?$/.exec(line);
        if (!legacyMatch) continue;
        depth = Math.floor(legacyMatch[1].length / 2);
        ref = legacyMatch[2];
        tag = legacyMatch[3];
        rest = legacyMatch[4] || "";
      }

      const scanned = scanCompactTokens(rest);
      const attrs = scanned.attrs;
      const parsedBounds = parseBounds(scanned.unquoted);
      const bounds = parsedBounds.bounds;
      const remaining = parsedBounds.remaining.trim();

      const flags = Object.create(null);
      const clippedEdges = [];
      let offscreenDirection;
      let inputType;

      if (remaining.length > 0) {
        const tokens = remaining.split(/\s+/);
        for (let ti = 0; ti < tokens.length; ti += 1) {
          const tok = tokens[ti];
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
              const parts = val.split(",");
              for (let pi = 0; pi < parts.length; pi += 1) {
                if (parts[pi]) clippedEdges.push(parts[pi]);
              }
            } else if (key === "offscreen") {
              flags["offscreen"] = true;
              if (val) offscreenDirection = val;
            }
          }
        }
      }

      while (stack.length > 0 && stack[stack.length - 1].depth >= depth) {
        stack.pop();
      }
      const parentNode = stack.length > 0 ? stack[stack.length - 1] : null;

      const node = new UiNode();
      if (ref !== undefined) node.ref = ref;
      node.tag = tag;
      node.depth = depth;
      if (attrs["app-id"] !== undefined) node.appId = attrs["app-id"];
      if (attrs["text"] !== undefined) node.text = attrs["text"];
      if (attrs["label"] !== undefined) node.label = attrs["label"];
      if (attrs["value"] !== undefined) node.value = attrs["value"];
      if (attrs["id"] !== undefined) node.id = attrs["id"];
      if (attrs["hint"] !== undefined) node.hint = attrs["hint"];
      node.checked = Boolean(flags["checked"]);
      node.disabled = Boolean(flags["disabled"]);
      node.focused = Boolean(flags["focused"]);
      node.password = Boolean(flags["password"]);
      node.selected = Boolean(flags["selected"]);
      if (!isIos) {
        if (inputType !== undefined) node.inputType = inputType;
        node.checkable = Boolean(flags["checkable"]);
        node.clickable = Boolean(flags["clickable"]);
        node.focusable = Boolean(flags["focusable"]);
        node.longClickable = Boolean(flags["long-clickable"]);
      }
      node.invisible = Boolean(flags["invisible"]);
      node.offscreen = Boolean(flags["offscreen"]);
      if (offscreenDirection !== undefined) node.offscreenDirection = offscreenDirection;
      node.clipped = Boolean(flags["clipped"]) || clippedEdges.length > 0;
      node.clippedEdges = clippedEdges;
      node.bounds = bounds;
      node.visible =
        bounds !== null &&
        bounds.width > 0 &&
        bounds.height > 0 &&
        !node.invisible &&
        !node.offscreen;
      node.children = [];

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

  parseCompactTree.diff = diffCompactTrees;
  return parseCompactTree;
})();
`;

const compiledParseCompactTree = vm.runInThisContext(
  `(function(){\n"use strict";\n${TREE_PARSER_JS_SOURCE}\nreturn parseCompactTree;\n})()`,
  { filename: "tree-parser-runtime.js" },
) as ((
  input: string | { tree: string; page?: string | null; app?: string | null },
  opts?: ParseCompactTreeOptions,
) => ParsedUiTree) & {
  diff: (base: DiffTreeInput, next: DiffTreeInput) => string;
};

/** Parses a compact UI tree string (or `{ tree }` result) into a hierarchical `ParsedUiTree`. */
export function parseCompactTree(
  input: string | { tree: string; page?: string | null; app?: string | null },
  opts?: ParseCompactTreeOptions,
): ParsedUiTree {
  return compiledParseCompactTree(input, opts);
}

/** Computes a compact line-level diff between two snapshots/trees (`base` -> `next`). */
export function diffCompactTrees(base: DiffTreeInput, next: DiffTreeInput): string {
  return compiledParseCompactTree.diff(base, next);
}
