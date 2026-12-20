import { types as utilTypes } from "node:util";
import type {
  DeviceError,
  DeviceOp,
  TargetPlatform,
} from "../device/types.js";
import type { PressKey } from "../params.js";
import type { RunTraceEntryType } from "../run-dir.js";
import type { TeaServer } from "../server.js";
import type { Session } from "../session.js";
import type { ReadinessTimingSummary, TimelineCallOp } from "../timeline.js";
import type { ScreenshotHandleLike } from "../vision.js";
import { TEA_METHOD_NAMES } from "../protocol/index.js";
import type { KernelRunScope } from "./scope.js";

export { TEA_METHOD_NAMES };

export const DEFAULT_UI_TREE_MIN_INTERVAL_MS = 500;

export interface UiTreeWireMeta {
  platform: TargetPlatform;
}

const UI_TREE_WIRE_META = Symbol("tea.uiTreeWireMeta");

export function attachUiTreeWireMeta<T extends object>(target: T, meta: UiTreeWireMeta): T {
  Object.defineProperty(target, UI_TREE_WIRE_META, {
    value: meta,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return target;
}

export function readUiTreeWireMeta(val: unknown): UiTreeWireMeta | null {
  if (!val || typeof val !== "object") return null;
  const meta = (val as Record<symbol, unknown>)[UI_TREE_WIRE_META];
  if (!meta || typeof meta !== "object") return null;
  const m = meta as Partial<UiTreeWireMeta>;
  return typeof m.platform === "string" ? { platform: m.platform } : null;
}

export interface ScreenshotHandle extends ScreenshotHandleLike {
  width: number;
  height: number;
  format: string;
}

export interface InFlightCallRecord {
  orderSeq: number;
  method: string;
  hostEpochMs: number;
  args: readonly unknown[];
  traceCtx: TraceCallContext;
  boundSession: Session | null;
}

export type RunCallRecord =
  | {
      kind: "action";
      hostEpochMs: number;
      orderSeq: number;
      label: string;
      ok: boolean;
      errorCode?: string;
      warning?: string;
      durationMs: number;
    }
  | {
      kind: "call";
      hostEpochMs: number;
      orderSeq: number;
      op: TimelineCallOp;
      detail: string;
      durationMs?: number;
      readinessTiming?: ReadinessTimingSummary;
    };

export interface ExpandedWindowSummary {
  id: string;
  focused: boolean;
  type: string;
}

export interface TraceCallContext {
  args?: unknown;
  page?: string | null;
  shot?: string;
  tree?: string;
  delayedMs?: number;
  execStartedAtMs?: number;
  queueWaitMs?: number;
  result?: unknown;
  actionLabel?: string;
  actionWarning?: string;
  callSummary?: string;
  readinessTiming?: ReadinessTimingSummary;
}

export type KernelActionSpec =
  | { kind: "device"; op: DeviceOp; body: Record<string, unknown> }
  | { kind: "set_clipboard"; text: string }
  | { kind: "press_key"; key: PressKey; count: number }
  | { kind: "launch"; appId: string; entry?: string }
  | { kind: "stop"; appId: string }
  | { kind: "open_url"; url: string };

export interface ActionResult {
  dispatched: true;
  detail?: string;
  warning?: string;
}

export interface KernelContext {
  readonly server: TeaServer;
  readonly activeScope: KernelRunScope | null;
  readonly uiTreeMinIntervalMs: number;
  requireSession(): Session;
  markTouched(): void;
  kernelError(
    devErr: DeviceError,
    opName: string,
    selectorNote?: string,
    opts?: { includeInvisible?: boolean },
  ): Error;
  invalidArg(opName: string, message: string): Error;
  serializeSession<T>(
    session: Session,
    fn: () => Promise<T>,
    traceCtx?: TraceCallContext,
  ): Promise<T>;
  wrapDeviceCall<T>(
    opName: string,
    fn: () => Promise<T>,
    opts?: {
      selectorNote?: string;
      includeInvisible?: boolean;
      defaultError?: (msg: string) => DeviceError;
      onError?: (devErr: DeviceError) => void;
    },
  ): Promise<T>;
  ensureDisplayGeometry(session: Session): Promise<{ width: number; height: number }>;
  runAction(
    session: Session,
    opName: string,
    actionLabel: string,
    action: KernelActionSpec,
    selectorNote?: string,
    traceCtx?: TraceCallContext,
    extraWarning?: string,
  ): Promise<ActionResult>;
}

export function extractExpandedWindows(tree: string): ExpandedWindowSummary[] {
  if (!tree) return [];
  const results: ExpandedWindowSummary[] = [];
  let current: {
    id: string;
    focused: boolean;
    type: string;
    filtered: boolean;
    hasNode: boolean;
  } | null = null;
  const flush = () => {
    if (current && current.id && !current.filtered && current.hasNode) {
      results.push({ id: current.id, focused: current.focused, type: current.type });
    }
  };
  for (const rawLine of tree.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    const headerMatch = /^\[window\s+(.+)\]$/.exec(line);
    if (headerMatch) {
      flush();
      const body = headerMatch[1] ?? "";
      const id = /\bid=([^\s\]]+)/.exec(body)?.[1] ?? "";
      const type = /\btype=([^\s\]]+)/.exec(body)?.[1] ?? "app";
      const filtered = /\bfiltered\b/.test(body);
      const focused = /\bfocused\b/.test(body);
      current = { id, focused, type, filtered, hasNode: false };
      continue;
    }
    if (current && !current.hasNode && /^(?:d\d+\s|\s*-\s)/.test(line)) {
      current.hasNode = true;
    }
  }
  flush();
  return results;
}

export function formatDelaySec(delayMs: number): string {
  const tenths = Math.max(1, Math.round(delayMs / 100));
  return `${(tenths / 10).toFixed(1)}s`;
}

export function formatUiTreeThrottleDelay(delayMs: number): string {
  return `delayed ${formatDelaySec(delayMs)} by uiTree throttle`;
}

const TRACE_SKIP_KEYS = new Set(["tree", "matches", "bytes"]);

export function sanitizeTraceValue(val: unknown, seen = new WeakSet<object>()): unknown {
  if (val === null || val === undefined) return val;
  if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
    return val;
  }
  if (typeof val === "bigint") return String(val);
  if (Buffer.isBuffer(val) || ArrayBuffer.isView(val) || utilTypes.isAnyArrayBuffer(val)) {
    return "[Binary]";
  }
  if (val instanceof Date || utilTypes.isDate(val)) {
    const ms = val.getTime();
    return Number.isFinite(ms) ? val.toISOString() : String(val);
  }
  if (val instanceof RegExp || utilTypes.isRegExp(val)) {
    return String(val);
  }
  if (Array.isArray(val)) {
    if (seen.has(val)) return "[Circular]";
    seen.add(val);
    const out = val.map((item) => sanitizeTraceValue(item, seen));
    seen.delete(val);
    return out;
  }
  if (val instanceof Error || utilTypes.isNativeError(val)) {
    if (seen.has(val)) return "[Circular]";
    seen.add(val);
    const out: Record<string, unknown> = {
      name: val.name,
      message: val.message,
    };
    const errWithCause = val as Error & { cause?: unknown };
    if (errWithCause.cause !== undefined) {
      out.cause = sanitizeTraceValue(errWithCause.cause, seen);
    }
    for (const [k, v] of Object.entries(val as unknown as Record<string, unknown>)) {
      if (v === undefined || TRACE_SKIP_KEYS.has(k)) continue;
      out[k] = sanitizeTraceValue(v, seen);
    }
    seen.delete(val);
    return out;
  }
  if (val instanceof Map || utilTypes.isMap(val)) {
    if (seen.has(val)) return "[Circular]";
    seen.add(val);
    const out = Array.from(val.entries(), ([k, v]) => [
      sanitizeTraceValue(k, seen),
      sanitizeTraceValue(v, seen),
    ]);
    seen.delete(val);
    return out;
  }
  if (val instanceof Set || utilTypes.isSet(val)) {
    if (seen.has(val)) return "[Circular]";
    seen.add(val);
    const out = Array.from(val.values(), (v) => sanitizeTraceValue(v, seen));
    seen.delete(val);
    return out;
  }
  if (typeof val === "object") {
    if (seen.has(val)) return "[Circular]";
    seen.add(val);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v === undefined || TRACE_SKIP_KEYS.has(k)) continue;
      out[k] = sanitizeTraceValue(v, seen);
    }
    seen.delete(val);
    return out;
  }
  return String(val);
}

export function traceTypeForMethod(method: string): RunTraceEntryType {
  switch (method) {
    case "getCapabilities":
    case "listApps":
    case "isAccessibilityReady":
    case "uiTree":
    case "screenshot":
    case "waitTransient":
    case "sleep":
      return "observe";
    case "fastFindByImage":
      return "vision";
    case "map.overview":
    case "map.inspect":
    case "map.route":
      return "map";
    default:
      return "action";
  }
}

export function extractLeadingBracketCode(msg: string): string | undefined {
  if (!msg.startsWith("[")) return undefined;
  const close = msg.indexOf("]");
  return close > 1 ? msg.slice(1, close) : undefined;
}
