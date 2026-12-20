import { randomUUID } from "node:crypto";
import util from "node:util";
import type { ParsedUiNode } from "../tree-parser.js";

const MAX_INSPECT_CHARS = 4 * 1024 * 1024;

export interface ScreenshotMeta {
  id: string;
  relPath: string;
}

export interface SerializedUiNode {
  [key: string]: unknown;
  children: SerializedUiNode[];
}

export function serializeParsedNode(node: ParsedUiNode): SerializedUiNode {
  const out: SerializedUiNode = {
    tag: node.tag,
    depth: node.depth,
    checked: node.checked,
    disabled: node.disabled,
    focused: node.focused,
    password: node.password,
    selected: node.selected,
    invisible: node.invisible,
    offscreen: node.offscreen,
    clipped: node.clipped,
    clippedEdges: [...node.clippedEdges],
    bounds: node.bounds ? { ...node.bounds, center: [...node.bounds.center] } : null,
    visible: node.visible,
    children: node.children.map(serializeParsedNode),
  };
  if (node.ref !== undefined) out.ref = node.ref;
  if (node.appId !== undefined) out.appId = node.appId;
  if (node.text !== undefined) out.text = node.text;
  if (node.label !== undefined) out.label = node.label;
  if (node.value !== undefined) out.value = node.value;
  if (node.id !== undefined) out.id = node.id;
  if (node.hint !== undefined) out.hint = node.hint;
  if (node.inputType !== undefined) out.inputType = node.inputType;
  if (node.checkable !== undefined) out.checkable = node.checkable;
  if (node.clickable !== undefined) out.clickable = node.clickable;
  if (node.focusable !== undefined) out.focusable = node.focusable;
  if (node.longClickable !== undefined) out.longClickable = node.longClickable;
  if (node.offscreenDirection !== undefined) out.offscreenDirection = node.offscreenDirection;
  return out;
}

function encodeScreenshotForRpc(val: unknown, meta: ScreenshotMeta): Record<string, unknown> {
  const out: Record<string, unknown> = { __teaImageId: meta.id };
  if (val && typeof val === "object") {
    for (const key of ["width", "height", "format", "savedPath"]) {
      const desc = Object.getOwnPropertyDescriptor(val, key);
      if (desc && "value" in desc) out[key] = desc.value;
    }
  }
  return out;
}

export function encodeRpcArgs(
  args: readonly unknown[],
  readMeta: (val: unknown) => ScreenshotMeta | null,
): unknown[] {
  let end = args.length;
  while (end > 0 && args[end - 1] === undefined) end -= 1;
  return args.slice(0, end).map((arg) => {
    if (!arg || typeof arg !== "object") return arg;
    const directMeta = readMeta(arg);
    if (directMeta) return encodeScreenshotForRpc(arg, directMeta);
    if (!Array.isArray(arg)) {
      const shotDesc = Object.getOwnPropertyDescriptor(arg, "shot");
      if (shotDesc && "value" in shotDesc && shotDesc.value && typeof shotDesc.value === "object") {
        const shotMeta = readMeta(shotDesc.value);
        if (shotMeta) {
          return {
            ...(arg as Record<string, unknown>),
            shot: encodeScreenshotForRpc(shotDesc.value, shotMeta),
          };
        }
      }
    }
    return arg;
  });
}

function containsScreenshot(
  val: unknown,
  readMeta: (v: unknown) => ScreenshotMeta | null,
  seen: WeakSet<object>,
): boolean {
  if (!val || typeof val !== "object") return false;
  if (readMeta(val)) return true;
  if (seen.has(val)) return false;
  seen.add(val);
  if (Array.isArray(val)) return val.some((item) => containsScreenshot(item, readMeta, seen));
  if (util.types.isMap(val)) {
    for (const [k, v] of (val as Map<unknown, unknown>).entries()) {
      if (containsScreenshot(k, readMeta, seen) || containsScreenshot(v, readMeta, seen)) {
        return true;
      }
    }
    return false;
  }
  if (util.types.isSet(val)) {
    for (const v of (val as Set<unknown>).values()) {
      if (containsScreenshot(v, readMeta, seen)) return true;
    }
    return false;
  }
  if (
    util.types.isDate(val) ||
    util.types.isRegExp(val) ||
    ArrayBuffer.isView(val) ||
    util.types.isAnyArrayBuffer(val) ||
    util.types.isNativeError(val)
  ) {
    return false;
  }
  for (const key of Object.keys(val)) {
    const desc = Object.getOwnPropertyDescriptor(val, key);
    if (desc && "value" in desc && containsScreenshot(desc.value, readMeta, seen)) return true;
  }
  return false;
}

function replaceScreenshotsForInspect(
  val: unknown,
  readMeta: (v: unknown) => ScreenshotMeta | null,
  collectImage: (meta: ScreenshotMeta) => string,
  replacements: Array<{ token: string; label: string }>,
  prefix: string,
  memo: WeakMap<object, unknown>,
): unknown {
  if (!val || typeof val !== "object") return val;
  const direct = readMeta(val);
  if (direct) {
    const token = `${prefix}${replacements.length}X`;
    replacements.push({ token, label: collectImage(direct) });
    return token;
  }
  if (memo.has(val)) return memo.get(val);
  const recurse = (item: unknown) =>
    replaceScreenshotsForInspect(item, readMeta, collectImage, replacements, prefix, memo);
  if (Array.isArray(val)) {
    const out: unknown[] = [];
    memo.set(val, out);
    for (const item of val) out.push(recurse(item));
    return out;
  }
  if (util.types.isMap(val)) {
    const out = new Map<unknown, unknown>();
    memo.set(val, out);
    for (const [k, v] of (val as Map<unknown, unknown>).entries()) {
      out.set(recurse(k), recurse(v));
    }
    return out;
  }
  if (util.types.isSet(val)) {
    const out = new Set<unknown>();
    memo.set(val, out);
    for (const v of (val as Set<unknown>).values()) out.add(recurse(v));
    return out;
  }
  if (
    util.types.isDate(val) ||
    util.types.isRegExp(val) ||
    ArrayBuffer.isView(val) ||
    util.types.isAnyArrayBuffer(val) ||
    util.types.isNativeError(val)
  ) {
    return val;
  }
  const out = Object.create(
    Object.getPrototypeOf(val) === null ? null : Object.prototype,
  ) as Record<string, unknown>;
  memo.set(val, out);
  for (const key of Object.keys(val)) {
    const desc = Object.getOwnPropertyDescriptor(val, key);
    if (desc?.enumerable && "value" in desc) {
      Object.defineProperty(out, key, {
        value: recurse(desc.value),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
  }
  return out;
}

function capInspectText(text: string): string {
  return text.length <= MAX_INSPECT_CHARS
    ? text
    : `${text.slice(0, MAX_INSPECT_CHARS)}\n... [truncated at 4MB]`;
}

export function formatValueForOutput(
  val: unknown,
  readMeta: (v: unknown) => ScreenshotMeta | null,
  collectImage: ((meta: ScreenshotMeta) => string) | null,
): string {
  if (typeof val === "string") return capInspectText(val);
  const inspectOpts = {
    depth: null,
    maxArrayLength: null,
    maxStringLength: null,
    colors: false,
    compact: true,
    breakLength: 100,
    customInspect: false,
  } as const;
  if (collectImage && val && typeof val === "object") {
    const directMeta = readMeta(val);
    if (directMeta) return collectImage(directMeta);
    if (containsScreenshot(val, readMeta, new WeakSet())) {
      const prefix = `TEAIMG${randomUUID().replaceAll("-", "")}`;
      const replacements: Array<{ token: string; label: string }> = [];
      const prepared = replaceScreenshotsForInspect(
        val,
        readMeta,
        collectImage,
        replacements,
        prefix,
        new WeakMap(),
      );
      let text = util.inspect(prepared, inspectOpts);
      for (const rep of replacements) text = text.replaceAll(`'${rep.token}'`, rep.label);
      return capInspectText(text);
    }
  }
  return capInspectText(util.inspect(val, inspectOpts));
}
