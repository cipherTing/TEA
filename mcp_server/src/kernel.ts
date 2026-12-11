import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod/v4";
import { abortableSleep, combineAbortSignals } from "./abort.js";
import { DeviceError, isIosPlatform, normalizeTreeResult } from "./device/types.js";
import { HOLD_MS, currentForegroundField, foregroundField } from "./execution.js";
import { errorDetail } from "./failure.js";
import { handleMapInspect, handleMapOverview, handleMapRoute } from "./map/index.js";
import {
  MapInspectOptionsSchema,
  MapInspectParams,
  MapOverviewOptionsSchema,
  MapOverviewParams,
  MapRouteOptionsSchema,
  MapRouteParams,
} from "./map/params.js";
import {
  CloseAppParamsSchema,
  MATCH_MODES,
  MatchCriteria,
  MatchMode,
  OpenUrlParamsSchema,
  PressKey,
  PressKeyParamsSchema,
  SELECTOR_KEYS,
  SetClipboardParamsSchema,
  SwipeDirection,
  SwipeDirectionSchema,
  assertAllowedKeys,
  describeCriteria,
  extractSelector,
  isCriteriaEmpty,
  translatePattern,
  wireCriteria,
} from "./params.js";
import { filterAppsByQuery, makeAppList } from "./reply.js";
import { RunTraceEntry, RunTraceEntryType } from "./run-dir.js";
import { TeaServer } from "./server.js";
import { Session } from "./session.js";
import { CompactBounds, parseCompactTreeDimensions } from "./text.js";
import {
  TimelineCallOp,
  TimelineEvent,
  formatDurationSec,
  mergeAndDedupe,
} from "./timeline.js";
import { parseCompactTree } from "./tree-parser.js";
import {
  executeFastFindByImage,
  extractLocateClickTarget,
  ResolvedShotInput,
  ScreenshotHandleLike,
} from "./vision.js";

export interface ScreenshotHandle {
  __teaImageId: string;
  __teaRelPath?: string;
  page?: string | null;
  app?: string | null;
  width: number;
  height: number;
  format: string;
  savedPath?: string;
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
    };

export class KernelRunScope {
  readonly crashes: string[] = [];
  readonly anrs: string[] = [];
  readonly watchdogs: string[] = [];
  userInteractionCount = 0;
  uiTreeThrottleCount = 0;
  uiTreeThrottleTotalMs = 0;
  uiTreeThrottleMinIntervalMs = 0;
  readonly runStartHostMs: number;
  readonly runCodeId: number | null;
  readonly session: Session | null;
  readonly externalCancelSignal: AbortSignal | undefined;
  readonly signal: AbortSignal;
  private readonly abortController = new AbortController();
  startCursor: number;
  touchedDevice = false;
  aborted = false;
  ended = false;
  readonly calls: RunCallRecord[] = [];
  readonly inFlightCalls = new Map<number, InFlightCallRecord>();
  deviceEvents: TimelineEvent[] = [];
  private nextOrderSeq = 1;

  constructor(opts?: {
    runStartHostMs?: number;
    startCursor?: number;
    runCodeId?: number | null;
    session?: Session | null;
    externalSignal?: AbortSignal;
  }) {
    this.runStartHostMs = opts?.runStartHostMs ?? Date.now();
    this.startCursor = opts?.startCursor ?? 0;
    this.runCodeId = opts?.runCodeId ?? null;
    this.session = opts?.session ?? null;
    this.externalCancelSignal = combineAbortSignals(
      this.session?.closeSignal,
      opts?.externalSignal,
    );
    this.signal =
      combineAbortSignals(this.abortController.signal, this.externalCancelSignal) ??
      this.abortController.signal;
  }

  allocateOrderSeq(): number {
    const seq = this.nextOrderSeq;
    this.nextOrderSeq += 1;
    return seq;
  }

  abort(reason?: unknown): void {
    this.aborted = true;
    if (!this.abortController.signal.aborted) {
      this.abortController.abort(reason ?? new Error("Run cancelled"));
    }
  }

  recordUiTreeThrottle(delayedMs: number, minIntervalMs: number): void {
    this.uiTreeThrottleCount += 1;
    this.uiTreeThrottleTotalMs += delayedMs;
    this.uiTreeThrottleMinIntervalMs = minIntervalMs;
  }

  collectCriticalFrom(events: readonly TimelineEvent[]): void {
    for (const ev of events) {
      if (ev.kind === "crash") {
        if (!this.crashes.includes(ev.detail)) {
          this.crashes.push(ev.detail);
        }
      } else if (ev.kind === "anr") {
        if (!this.anrs.includes(ev.detail)) {
          this.anrs.push(ev.detail);
        }
      } else if (ev.kind === "watchdog") {
        if (!this.watchdogs.includes(ev.detail)) {
          this.watchdogs.push(ev.detail);
        }
      } else if (ev.kind === "user_interaction") {
        this.userInteractionCount += 1;
      }
    }
  }
}

export const TEA_METHOD_NAMES: readonly string[] = [
  "getCapabilities",
  "listApps",
  "openApp",
  "closeApp",
  "openUrl",
  "uiTree",
  "findElements",
  "screenshot",
  "click",
  "typeText",
  "setClipboard",
  "swipe",
  "pressKey",
  "fastFindByImage",
  "waitTransient",
  "map.overview",
  "map.inspect",
  "map.route",
];

const TIMELINE_EXCLUDED_METHODS = new Set([
  "getCapabilities",
  "listApps",
  "map.overview",
  "map.inspect",
  "map.route",
]);

const ACTION_METHODS = new Set([
  "openApp",
  "closeApp",
  "openUrl",
  "click",
  "typeText",
  "setClipboard",
  "swipe",
  "pressKey",
]);

export const DEFAULT_UI_TREE_MIN_INTERVAL_MS = 500;

export function formatDelaySec(delayMs: number): string {
  const tenths = Math.max(1, Math.round(delayMs / 100));
  return `${(tenths / 10).toFixed(1)}s`;
}

export function formatUiTreeThrottleDelay(delayMs: number): string {
  return `delayed ${formatDelaySec(delayMs)} by uiTree throttle`;
}

function buildFallbackActionLabel(method: string, args: readonly unknown[]): string {
  const first = args[0];
  if (typeof first === "string") {
    return `${method}(${truncateTraceStr(first, 40)})`;
  }
  if (Array.isArray(first) && first.length === 2) {
    return `${method}(${String(first[0])},${String(first[1])})`;
  }
  if (first && typeof first === "object") {
    try {
      const crit = extractSelector(first as Record<string, unknown>);
      const desc = describeCriteria(crit);
      if (desc) return `${method}(${desc})`;
    } catch {
      // Ignore invalid selector when forming fallback label.
    }
    const rec = first as Record<string, unknown>;
    if (typeof rec.direction === "string") return `${method}(${rec.direction})`;
    if (typeof rec.appId === "string") return `${method}(${rec.appId})`;
    if (typeof rec.url === "string") return `${method}(${JSON.stringify(truncateTraceStr(rec.url, 40))})`;
    if (typeof rec.text === "string") return `${method}(${JSON.stringify(truncateTraceStr(rec.text, 40))})`;
    if (typeof rec.key === "string") return `${method}(${rec.key})`;
  }
  return `${method}()`;
}

function summarizeSingleLocateResult(res: unknown): string {
  if (!res || typeof res !== "object") return "absent";
  const r = res as Record<string, unknown>;
  if (r.ok === false || r.refused === true) return "refused";
  if (r.present === true) {
    const center = r.center as { x?: number; y?: number } | undefined;
    if (center && typeof center.x === "number" && typeof center.y === "number") {
      return `present (${center.x},${center.y})`;
    }
    return "present";
  }
  return "absent";
}

function summarizeFastFindForTimeline(output: unknown, mode: string): string {
  if (mode === "batch" && output && typeof output === "object" && !Array.isArray(output)) {
    const parts = Object.entries(output as Record<string, unknown>).map(([k, v]) => {
      if (v && typeof v === "object") {
        const r = v as Record<string, unknown>;
        if (r.ok === false || r.refused === true) return `${k}=refused`;
        if (r.present === true) {
          const c = r.center as { x?: number; y?: number } | undefined;
          if (c && typeof c.x === "number" && typeof c.y === "number") {
            return `${k}=(${c.x},${c.y})`;
          }
          return `${k}=present`;
        }
      }
      return `${k}=absent`;
    });
    return parts.join(", ");
  }
  return summarizeSingleLocateResult(output);
}

function adaptiveSwipeDurationMs(pixelDistance: number): number {
  if (pixelDistance <= 300) return 350;
  if (pixelDistance <= 600) return 550;
  if (pixelDistance <= 1000) return 800;
  return 900;
}

function clampCoord(value: number, min: number, max: number): number {
  if (min <= max) {
    return Math.min(max, Math.max(min, Math.round(value)));
  }
  return Math.round(value);
}

function asObject(val: unknown, opName: string, label = opName): Record<string, unknown> {
  if (val === undefined || val === null) return {};
  if (typeof val !== "object" || Array.isArray(val)) {
    throw makeKernelError(
      DeviceError.failure("invalid_argument", `${label} expected an options object.`),
      opName,
    );
  }
  return val as Record<string, unknown>;
}

function validateAllowedKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  opName: string,
  label = opName,
): void {
  try {
    assertAllowedKeys(obj, allowed, label);
  } catch (err) {
    const devErr =
      err instanceof DeviceError
        ? err
        : DeviceError.failure("invalid_argument", err instanceof Error ? err.message : String(err));
    throw makeKernelError(devErr, opName);
  }
}

function parseWithSchema<T extends z.ZodType>(
  schema: T,
  value: unknown,
  opName: string,
): z.infer<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join(".") || "input"}: ${i.message}`)
      .join("; ");
    throw makeKernelError(DeviceError.failure("invalid_argument", issues), opName);
  }
  return parsed.data;
}

function readOptionalBoolean(
  obj: Record<string, unknown>,
  key: string,
  opName: string,
): boolean | undefined {
  const val = obj[key];
  if (val === undefined) return undefined;
  if (typeof val !== "boolean") {
    throw makeKernelError(
      DeviceError.failure("invalid_argument", `${opName} \`${key}\` must be a boolean.`),
      opName,
    );
  }
  return val;
}

function readOptionalString(
  obj: Record<string, unknown>,
  key: string,
  opName: string,
): string | undefined {
  const val = obj[key];
  if (val === undefined) return undefined;
  if (typeof val !== "string") {
    throw makeKernelError(
      DeviceError.failure("invalid_argument", `${opName} \`${key}\` must be a string.`),
      opName,
    );
  }
  return val;
}

function readOptionalNumber(
  obj: Record<string, unknown>,
  key: string,
  opName: string,
): number | undefined {
  const val = obj[key];
  if (val === undefined) return undefined;
  if (typeof val !== "number" || !Number.isFinite(val)) {
    throw makeKernelError(
      DeviceError.failure("invalid_argument", `${opName} \`${key}\` must be a finite number.`),
      opName,
    );
  }
  return val;
}

function extractSelectorOrThrow(
  obj: Record<string, unknown>,
  opName: string,
): MatchCriteria {
  try {
    return extractSelector(obj);
  } catch (err) {
    const devErr =
      err instanceof DeviceError
        ? err
        : new DeviceError("command", "invalid_selector", err instanceof Error ? err.message : String(err));
    throw makeKernelError(devErr, opName);
  }
}

const COORD_OPT_KEYS = [
  "unit",
  "description",
  "longPress",
  "durationMs",
  "expectedWidth",
  "expectedHeight",
] as const;

const SWIPE_DIRECTION_KEYS = [
  "direction",
  "within",
  "distance",
  "durationMs",
  "includeSystemUi",
] as const;

const SWIPE_DRAG_KEYS = ["from", "to", "unit", "durationMs"] as const;

const ALL_SWIPE_KEYS = [
  "direction",
  "within",
  "distance",
  "durationMs",
  "includeSystemUi",
  "from",
  "to",
  "unit",
] as const;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return abortableSleep(ms, signal, () =>
    DeviceError.failure("timeout", "Operation cancelled because the run or session ended."),
  );
}

function throwIfCancelled(signal: AbortSignal | undefined, session: Session): void {
  if (signal?.aborted || session.closed) {
    throw DeviceError.failure("timeout", "Operation cancelled because the run or session ended.");
  }
}

function makeKernelError(
  devErr: DeviceError,
  opName: string,
  selectorNote?: string,
  opts?: { visionConfigured?: boolean },
): Error {
  const err = new Error(errorDetail(devErr, opName, selectorNote, opts)) as Error & { code?: string };
  err.code = devErr.code ?? devErr.kind;
  return err;
}

function mimeForFormat(format: string): string {
  const f = format.toLowerCase();
  if (f === "jpeg" || f === "jpg") return "image/jpeg";
  if (f === "webp") return "image/webp";
  return "image/png";
}

function countTopLevelMatches(matchesTree: string): number {
  return parseCompactTree(matchesTree).roots.filter((n) => n.depth === 0).length;
}

function resolveWithinMatchBounds(
  matchesTree: string,
): { bounds: CompactBounds; totalMatches: number; pickedIndex: number } | null {
  const topLevel = parseCompactTree(matchesTree).roots.filter((n) => n.depth === 0);
  const pickedIndex = topLevel.findIndex((n) => n.visible && n.bounds !== null);
  if (pickedIndex < 0) return null;
  const picked = topLevel[pickedIndex]!;
  if (!picked.bounds) return null;
  return {
    bounds: {
      left: picked.bounds.left,
      top: picked.bounds.top,
      right: picked.bounds.right,
      bottom: picked.bounds.bottom,
    },
    totalMatches: topLevel.length,
    pickedIndex,
  };
}

const MAX_TRACE_STR = 120;
const TRACE_SKIP_KEYS = new Set([
  "tree",
  "matches",
  "bytes",
]);

interface TraceCallContext {
  args?: unknown;
  page?: string | null;
  shot?: string;
  tree?: string;
  delayedMs?: number;
  result?: unknown;
  actionLabel?: string;
  actionWarning?: string;
  callSummary?: string;
}

function truncateTraceStr(val: string, maxLen = MAX_TRACE_STR): string {
  if (val.length <= maxLen) return val;
  return `${val.slice(0, maxLen)}...(truncated, total ${val.length} chars)`;
}

function compactTraceValue(val: unknown, depth = 0): unknown {
  if (val === null || val === undefined) return val;
  if (typeof val === "string") return truncateTraceStr(val);
  if (typeof val === "number" || typeof val === "boolean") return val;
  if (depth >= 3) return "[Object]";
  if (Array.isArray(val)) {
    const slice = val.slice(0, 10).map((item) => compactTraceValue(item, depth + 1));
    if (val.length > 10) slice.push(`...(+${val.length - 10} more)`);
    return slice;
  }
  if (typeof val === "object") {
    const out: Record<string, unknown> = {};
    const entries = Object.entries(val as Record<string, unknown>);
    for (let i = 0; i < entries.length && i < 20; i += 1) {
      const [k, v] = entries[i]!;
      if (v === undefined || TRACE_SKIP_KEYS.has(k)) continue;
      out[k] = compactTraceValue(v, depth + 1);
    }
    return out;
  }
  return String(val);
}

function traceTypeForMethod(method: string): RunTraceEntryType {
  switch (method) {
    case "getCapabilities":
    case "listApps":
    case "isAccessibilityReady":
    case "uiTree":
    case "findElements":
    case "screenshot":
    case "waitTransient":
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

function extractLeadingBracketCode(msg: string): string | undefined {
  if (!msg.startsWith("[")) return undefined;
  const close = msg.indexOf("]");
  if (close <= 1) return undefined;
  return msg.slice(1, close);
}

function summarizeMapResult(
  op: "map.overview" | "map.inspect" | "map.route",
  sc: Record<string, unknown> | undefined,
  textReportLen: number,
): Record<string, unknown> {
  if (!sc) return { report_chars: textReportLen };
  if (op === "map.overview") {
    return {
      ...(sc.initialized !== undefined ? { initialized: sc.initialized } : {}),
      ...(sc.multiple !== undefined ? { multiple: sc.multiple } : {}),
      ...(Array.isArray(sc.projects) ? { project_count: sc.projects.length } : {}),
      ...(sc.project !== undefined ? { project: sc.project } : {}),
      ...(sc.page_count !== undefined ? { page_count: sc.page_count } : {}),
      ...(sc.feature_count !== undefined ? { feature_count: sc.feature_count } : {}),
      ...(sc.note_count !== undefined ? { note_count: sc.note_count } : {}),
      ...(sc.audit_errors !== undefined ? { audit_errors: sc.audit_errors } : {}),
      ...(sc.audit_warnings !== undefined ? { audit_warnings: sc.audit_warnings } : {}),
    };
  }
  if (op === "map.inspect") {
    return {
      ...(sc.project !== undefined ? { project: sc.project } : {}),
      report_chars: typeof sc.report === "string" ? sc.report.length : textReportLen,
    };
  }
  const routes = Array.isArray(sc.routes) ? (sc.routes as Array<Record<string, unknown>>) : [];
  const first = routes[0];
  return {
    ...(sc.project !== undefined ? { project: sc.project } : {}),
    ...(sc.found !== undefined ? { found: sc.found } : {}),
    ...(sc.already_at !== undefined ? { already_at: sc.already_at } : {}),
    ...(first && first.hops !== undefined ? { hops: first.hops } : {}),
    ...(first && Array.isArray(first.nodes) ? { nodes: first.nodes } : {}),
  };
}

export class TeaKernel {
  private readonly server: TeaServer;
  private activeScope: KernelRunScope | null = null;
  uiTreeMinIntervalMs: number;

  constructor(
    server: TeaServer,
    opts?: { uiTreeMinIntervalMs?: number },
  ) {
    this.server = server;
    this.uiTreeMinIntervalMs = opts?.uiTreeMinIntervalMs ?? DEFAULT_UI_TREE_MIN_INTERVAL_MS;
  }

  beginRun(
    runCodeId: number | null = null,
    externalSignal?: AbortSignal,
  ): KernelRunScope {
    const active = this.server.sessions.getActive();
    const boundSession = active && !active.closed ? active : null;
    const resolvedRunCodeId = boundSession ? runCodeId : null;
    const nowHostMs = Date.now();
    const scope = new KernelRunScope({
      runStartHostMs: nowHostMs,
      startCursor: boundSession ? boundSession.timeline.latestSeq() : 0,
      runCodeId: resolvedRunCodeId,
      session: boundSession,
      externalSignal,
    });
    if (boundSession) {
      boundSession.activeRunCodeId = resolvedRunCodeId;
    }
    this.activeScope = scope;
    return scope;
  }

  private kernelError(
    devErr: DeviceError,
    opName: string,
    selectorNote?: string,
  ): Error {
    return makeKernelError(devErr, opName, selectorNote, {
      visionConfigured: this.server.hasJevService(),
    });
  }

  private serializeSession<T>(
    session: Session,
    fn: () => Promise<T>,
  ): Promise<T> {
    return session.serialize(fn, this.activeScope?.signal);
  }

  endRun(scope: KernelRunScope): void {
    scope.ended = true;
    if (this.activeScope === scope) {
      this.activeScope = null;
    }
    const boundSession = scope.session;
    if (boundSession && boundSession.activeRunCodeId === scope.runCodeId) {
      boundSession.activeRunCodeId = null;
    }
  }

  private markTouched(): void {
    if (this.activeScope) {
      this.activeScope.touchedDevice = true;
    }
  }

  private appendMethodTrace(
    session: Session | null,
    scope: KernelRunScope | null,
    entry: RunTraceEntry,
  ): void {
    if (!session || session.closed) return;
    if (scope && scope.ended) return;
    const runCodeId = scope ? scope.runCodeId : session.activeRunCodeId;
    session.runDir.appendTrace({
      ...entry,
      ...(runCodeId !== null ? { run_code_id: runCodeId } : {}),
    });
  }

  async finalizeRun(
    scope: KernelRunScope,
    opts?: { timedOut?: boolean; cancelled?: boolean },
  ): Promise<void> {
    const session = scope.session;
    if (!session || session.closed) return;

    const collect = () => {
      const { events: rawSince } = session.timeline.since(scope.startCursor);
      const { events } = mergeAndDedupe(rawSince, session.currentPage, session.observedPages);
      scope.collectCriticalFrom(events);
      scope.deviceEvents = events;
    };

    if (!scope.touchedDevice) {
      if (!opts?.cancelled && !scope.externalCancelSignal?.aborted) {
        session.drainPassiveEvents(scope.runCodeId);
      }
      collect();
      return;
    }

    if (opts?.cancelled || scope.externalCancelSignal?.aborted) {
      collect();
      return;
    }

    if (opts?.timedOut) {
      const raceController = new AbortController();
      const pollSignal = combineAbortSignals(
        scope.externalCancelSignal,
        raceController.signal,
      );
      try {
        await Promise.race([
          session
            .serialize(async () => {
              if (session.closed || pollSignal?.aborted) return;
              await session
                .pollDeviceEvents(session.currentPage, scope.runCodeId)
                .catch(() => {});
            }, pollSignal)
            .catch(() => {}),
          sleep(1500, pollSignal).catch(() => {}),
        ]);
      } finally {
        raceController.abort();
      }
      collect();
      return;
    }

    await session.serialize(async () => {
      if (session.closed || scope.externalCancelSignal?.aborted) return;
      await session.pollDeviceEvents(session.currentPage, scope.runCodeId).catch(() => {});
      collect();
    }, scope.externalCancelSignal);
  }

  flushInFlightAsAborted(
    scope: KernelRunScope,
    errorCode = "timeout",
    errorMsg = "Run aborted while operation was in flight.",
  ): void {
    if (scope.ended || scope.inFlightCalls.size === 0) return;
    const now = Date.now();
    const pending = [...scope.inFlightCalls.values()];
    scope.inFlightCalls.clear();
    for (const rec of pending) {
      const durationMs = Math.max(0, now - rec.hostEpochMs);
      if (rec.boundSession && !rec.boundSession.closed) {
        this.appendMethodTrace(rec.boundSession, scope, {
          type: traceTypeForMethod(rec.method),
          op: rec.method,
          args:
            rec.traceCtx.args !== undefined
              ? rec.traceCtx.args
              : compactTraceValue(rec.args.length <= 1 ? (rec.args[0] ?? {}) : rec.args),
          ...foregroundField(
            rec.boundSession.platform,
            rec.traceCtx.page !== undefined ? rec.traceCtx.page : rec.boundSession.currentPage,
          ),
          ok: false,
          duration_ms: durationMs,
          ...(rec.traceCtx.shot ? { shot: rec.traceCtx.shot } : {}),
          ...(rec.traceCtx.tree ? { tree: rec.traceCtx.tree } : {}),
          ...(rec.traceCtx.delayedMs && rec.traceCtx.delayedMs > 0
            ? { delayed_ms: rec.traceCtx.delayedMs }
            : {}),
          error_code: errorCode,
          error_msg: truncateTraceStr(errorMsg, 300),
        });
      }
      if (!TIMELINE_EXCLUDED_METHODS.has(rec.method)) {
        if (ACTION_METHODS.has(rec.method)) {
          scope.calls.push({
            kind: "action",
            hostEpochMs: rec.hostEpochMs,
            orderSeq: rec.orderSeq,
            label: rec.traceCtx.actionLabel ?? buildFallbackActionLabel(rec.method, rec.args),
            ok: false,
            errorCode,
            durationMs,
          });
        } else {
          const delaySuffix =
            rec.traceCtx.delayedMs && rec.traceCtx.delayedMs > 0
              ? ` (${formatUiTreeThrottleDelay(rec.traceCtx.delayedMs)})`
              : "";
          scope.calls.push({
            kind: "call",
            hostEpochMs: rec.hostEpochMs,
            orderSeq: rec.orderSeq,
            op: rec.method as TimelineCallOp,
            detail: `error ${errorCode} ${formatDurationSec(durationMs)}${delaySuffix}`,
            durationMs,
          });
        }
      }
    }
  }

  async invoke(method: string, args: readonly unknown[]): Promise<unknown> {
    const scope = this.activeScope;
    if (scope && (scope.ended || scope.aborted)) {
      throw DeviceError.timeout("Run already aborted.");
    }
    const started = Date.now();
    const orderSeq = scope ? scope.allocateOrderSeq() : 0;
    const boundSession = scope ? scope.session : this.server.sessions.getActive();
    const traceCtx: TraceCallContext = {};
    if (scope) {
      scope.inFlightCalls.set(orderSeq, {
        orderSeq,
        method,
        hostEpochMs: started,
        args,
        traceCtx,
        boundSession,
      });
    }
    try {
      const result = await this.dispatch(method, args, traceCtx);
      const durationMs = Date.now() - started;
      const shouldRecord = !scope || (scope.inFlightCalls.delete(orderSeq) && !scope.ended);
      if (shouldRecord && boundSession && !boundSession.closed) {
        this.appendMethodTrace(boundSession, scope, {
          type: traceTypeForMethod(method),
          op: method,
          args:
            traceCtx.args !== undefined
              ? traceCtx.args
              : compactTraceValue(args.length <= 1 ? (args[0] ?? {}) : args),
          ...foregroundField(
            boundSession.platform,
            traceCtx.page !== undefined ? traceCtx.page : boundSession.currentPage,
          ),
          ok: true,
          duration_ms: durationMs,
          ...(traceCtx.shot ? { shot: traceCtx.shot } : {}),
          ...(traceCtx.tree ? { tree: traceCtx.tree } : {}),
          ...(traceCtx.delayedMs && traceCtx.delayedMs > 0 ? { delayed_ms: traceCtx.delayedMs } : {}),
          ...(traceCtx.actionWarning !== undefined
            ? { warning: truncateTraceStr(traceCtx.actionWarning, 300) }
            : {}),
          ...(traceCtx.result !== undefined ? { result: traceCtx.result } : {}),
        });
      }
      if (scope && shouldRecord && !TIMELINE_EXCLUDED_METHODS.has(method)) {
        if (ACTION_METHODS.has(method)) {
          scope.calls.push({
            kind: "action",
            hostEpochMs: started,
            orderSeq,
            label: traceCtx.actionLabel ?? buildFallbackActionLabel(method, args),
            ok: true,
            ...(traceCtx.actionWarning !== undefined ? { warning: traceCtx.actionWarning } : {}),
            durationMs,
          });
        } else {
          scope.calls.push({
            kind: "call",
            hostEpochMs: started,
            orderSeq,
            op: method as TimelineCallOp,
            detail: traceCtx.callSummary ?? "ok",
            durationMs,
          });
        }
      }
      return result;
    } catch (err) {
      const durationMs = Date.now() - started;
      const errMsg = err instanceof Error ? err.message : String(err);
      const rawCode =
        err && typeof err === "object" && "code" in err && typeof err.code === "string"
          ? err.code
          : extractLeadingBracketCode(errMsg);
      const shouldRecord = !scope || (scope.inFlightCalls.delete(orderSeq) && !scope.ended);
      if (shouldRecord && boundSession && !boundSession.closed) {
        this.appendMethodTrace(boundSession, scope, {
          type: traceTypeForMethod(method),
          op: method,
          args:
            traceCtx.args !== undefined
              ? traceCtx.args
              : compactTraceValue(args.length <= 1 ? (args[0] ?? {}) : args),
          ...foregroundField(
            boundSession.platform,
            traceCtx.page !== undefined ? traceCtx.page : boundSession.currentPage,
          ),
          ok: false,
          duration_ms: durationMs,
          ...(traceCtx.shot ? { shot: traceCtx.shot } : {}),
          ...(traceCtx.tree ? { tree: traceCtx.tree } : {}),
          ...(traceCtx.delayedMs && traceCtx.delayedMs > 0 ? { delayed_ms: traceCtx.delayedMs } : {}),
          ...(rawCode ? { error_code: rawCode } : {}),
          error_msg: truncateTraceStr(errMsg, 300),
        });
      }
      if (scope && shouldRecord && !TIMELINE_EXCLUDED_METHODS.has(method)) {
        if (ACTION_METHODS.has(method)) {
          scope.calls.push({
            kind: "action",
            hostEpochMs: started,
            orderSeq,
            label: traceCtx.actionLabel ?? buildFallbackActionLabel(method, args),
            ok: false,
            errorCode: rawCode ?? "error",
            durationMs,
          });
        } else {
          const delaySuffix =
            traceCtx.delayedMs && traceCtx.delayedMs > 0
              ? ` (${formatUiTreeThrottleDelay(traceCtx.delayedMs)})`
              : "";
          scope.calls.push({
            kind: "call",
            hostEpochMs: started,
            orderSeq,
            op: method as TimelineCallOp,
            detail: `error ${rawCode ?? "error"} ${formatDurationSec(durationMs)}${delaySuffix}`,
            durationMs,
          });
        }
      }
      throw err;
    }
  }

  private requireSession(): Session {
    return this.server.sessions.requireActive();
  }

  private async dispatch(
    method: string,
    args: readonly unknown[],
    traceCtx: TraceCallContext,
  ): Promise<unknown> {
    switch (method) {
      case "getCapabilities":
        return this.getCapabilities(traceCtx);
      case "listApps":
        return this.listApps(args[0], traceCtx);
      case "openApp":
        return this.openApp(args[0], args[1], traceCtx);
      case "closeApp":
        return this.closeApp(args[0], traceCtx);
      case "openUrl":
        return this.openUrl(args[0], traceCtx);
      case "isAccessibilityReady":
        return this.isAccessibilityReady(args, traceCtx);
      case "uiTree":
        return this.uiTree(args[0], traceCtx);
      case "findElements":
        return this.findElements(args[0], traceCtx);
      case "screenshot":
        return this.screenshot(args[0], traceCtx);
      case "click":
        return this.click(args[0], args[1], traceCtx);
      case "typeText":
        return this.typeText(args[0], args[1], traceCtx);
      case "setClipboard":
        return this.setClipboard(args[0], traceCtx);
      case "swipe":
        return this.swipe(args[0], traceCtx);
      case "pressKey":
        return this.pressKey(args[0], args[1], traceCtx);
      case "fastFindByImage":
        return this.fastFindByImage(args[0], args[1], args[2], traceCtx);
      case "waitTransient":
        return this.waitTransient(args[0], traceCtx);
      case "map.overview":
        return this.mapOverview(args[0], traceCtx);
      case "map.inspect":
        return this.mapInspect(args[0], traceCtx);
      case "map.route":
        return this.mapRoute(args[0], traceCtx);
      default:
        throw new Error(`Unknown tea method: ${method}`);
    }
  }

  getCapabilities(traceCtx?: TraceCallContext) {
    const active = this.server.sessions.getActive();
    const caps = active ? active.provider.capabilities() : null;
    const fgField = active
      ? currentForegroundField(active.platform, active.currentPage)
      : { currentPage: null };
    const methods =
      active && isIosPlatform(active.platform)
        ? [
            ...TEA_METHOD_NAMES.slice(0, 5),
            "isAccessibilityReady",
            ...TEA_METHOD_NAMES.slice(5),
          ]
        : [...TEA_METHOD_NAMES];
    const out = {
      platform: active?.platform ?? null,
      activeSession: active !== null,
      ...fgField,
      runDir: active?.runDir.relative ?? null,
      visionConfigured: this.server.hasJevService(),
      supportedKeys: caps ? [...caps.supportedKeys] : ([] as PressKey[]),
      supportsAppEntry: caps ? caps.supportsAppEntry : false,
      supportsInputAppend: caps ? caps.supportsInputAppend : false,
      methods,
    };
    if (traceCtx) {
      traceCtx.args = {};
      traceCtx.result = {
        platform: out.platform,
        activeSession: out.activeSession,
        visionConfigured: out.visionConfigured,
        supportedKeys: out.supportedKeys,
        supportsAppEntry: out.supportsAppEntry,
        supportsInputAppend: out.supportsInputAppend,
      };
    }
    return out;
  }

  async listApps(rawOpts?: unknown, traceCtx?: TraceCallContext) {
    const session = this.requireSession();
    this.markTouched();
    const opts = asObject(rawOpts, "listApps");
    validateAllowedKeys(opts, ["includeSystemApps", "query"], "listApps");
    const includeSystem = readOptionalBoolean(opts, "includeSystemApps", "listApps") ?? false;
    const query = readOptionalString(opts, "query", "listApps");
    if (traceCtx) {
      traceCtx.args = { includeSystem, ...(query ? { query: truncateTraceStr(query) } : {}) };
    }

    return this.serializeSession(session, async () => {
      try {
        const raw = await session.provider.apps(session.connection, includeSystem);
        const filtered = query ? filterAppsByQuery(raw, query) : raw;
        const list = makeAppList(filtered);
        if (traceCtx) {
          traceCtx.result = { total: raw.length, matched: list.total };
        }
        return {
          total: raw.length,
          matched: list.total,
          ...(query ? { query } : {}),
          apps: list.apps,
        };
      } catch (err) {
        const devErr =
          err instanceof DeviceError
            ? err
            : DeviceError.command(err instanceof Error ? err.message : String(err));
        throw this.kernelError(devErr, "listApps");
      }
    });
  }

  async openApp(rawAppIdOrOpts: unknown, rawOpts?: unknown, traceCtx?: TraceCallContext) {
    const session = this.requireSession();
    this.markTouched();
    let appId: string | undefined;
    let entry: string | undefined;
    if (typeof rawAppIdOrOpts === "string") {
      appId = rawAppIdOrOpts;
      const opts = asObject(rawOpts, "openApp");
      validateAllowedKeys(opts, ["entry"], "openApp");
      entry = readOptionalString(opts, "entry", "openApp");
    } else {
      if (rawOpts !== undefined) {
        throw this.kernelError(
          DeviceError.failure(
            "invalid_argument",
            session.provider.capabilities().supportsAppEntry
              ? "openApp accepts a second options argument only with the string shorthand `tea.openApp(appId, { entry })`."
              : `openApp does not accept a second options argument on ${session.platform}; call \`tea.openApp(appId)\` or \`tea.openApp({ appId })\`.`,
          ),
          "openApp",
        );
      }
      const opts = asObject(rawAppIdOrOpts, "openApp");
      validateAllowedKeys(opts, ["appId", "entry"], "openApp");
      appId = readOptionalString(opts, "appId", "openApp");
      entry = readOptionalString(opts, "entry", "openApp");
    }
    if (!appId || !appId.trim()) {
      throw this.kernelError(
        DeviceError.failure("invalid_argument", "openApp requires a non-empty `appId` identifier."),
        "openApp",
      );
    }
    if (entry !== undefined && !session.provider.capabilities().supportsAppEntry) {
      throw this.kernelError(
        DeviceError.failure(
          "invalid_argument",
          `openApp \`entry\` is not supported on ${session.platform} (supportsAppEntry=false).`,
        ),
        "openApp",
      );
    }
    const trimmedAppId = appId.trim();
    if (traceCtx) {
      traceCtx.args = { appId: trimmedAppId, ...(entry ? { entry: truncateTraceStr(entry) } : {}) };
    }

    return this.serializeSession(session, async () => {
      const out = await this.runAction(
        session,
        "openApp",
        `openApp(${trimmedAppId})`,
        {
          kind: "launch",
          appId: trimmedAppId,
          ...(entry ? { entry } : {}),
        },
        undefined,
        traceCtx,
      );
      if (traceCtx) traceCtx.result = compactTraceValue(out);
      return out;
    });
  }

  async closeApp(rawAppIdOrOpts: unknown, traceCtx?: TraceCallContext) {
    const session = this.requireSession();
    this.markTouched();
    let rawAppId: unknown;
    if (typeof rawAppIdOrOpts === "string") {
      rawAppId = rawAppIdOrOpts;
    } else {
      const opts = asObject(rawAppIdOrOpts, "closeApp");
      validateAllowedKeys(opts, ["appId"], "closeApp");
      rawAppId = opts.appId;
    }
    const normalizedAppId = typeof rawAppId === "string" ? rawAppId.trim() : rawAppId;
    const parsed = parseWithSchema(CloseAppParamsSchema, { appId: normalizedAppId }, "closeApp");
    if (traceCtx) {
      traceCtx.args = { appId: parsed.appId };
    }

    return this.serializeSession(session, async () => {
      const out = await this.runAction(
        session,
        "closeApp",
        `closeApp(${parsed.appId})`,
        {
          kind: "stop",
          appId: parsed.appId,
        },
        undefined,
        traceCtx,
      );
      if (traceCtx) traceCtx.result = compactTraceValue(out);
      return out;
    });
  }

  async openUrl(rawOpts: unknown, traceCtx?: TraceCallContext) {
    const session = this.requireSession();
    this.markTouched();
    let urlInput: unknown;
    if (typeof rawOpts === "string") {
      urlInput = rawOpts;
    } else {
      const opts = asObject(rawOpts, "openUrl");
      validateAllowedKeys(opts, ["url"], "openUrl");
      urlInput = opts.url;
    }
    const parsed = parseWithSchema(OpenUrlParamsSchema, { url: urlInput }, "openUrl");
    if (traceCtx) {
      traceCtx.args = { url: truncateTraceStr(parsed.url) };
    }

    return this.serializeSession(session, async () => {
      const out = await this.runAction(
        session,
        "openUrl",
        `openUrl(${JSON.stringify(parsed.url)})`,
        {
          kind: "open_url",
          url: parsed.url,
        },
        undefined,
        traceCtx,
      );
      if (traceCtx) traceCtx.result = compactTraceValue(out);
      return out;
    });
  }

  private pendingTargetApp(session: Session): string | null {
    return isIosPlatform(session.platform) ? session.pendingLaunchAppId : null;
  }

  async isAccessibilityReady(args: readonly unknown[], traceCtx?: TraceCallContext) {
    const session = this.requireSession();
    if (!isIosPlatform(session.platform)) {
      throw this.kernelError(
        DeviceError.failure(
          "invalid_argument",
          "`isAccessibilityReady()` is only supported on iOS platforms.",
        ),
        "isAccessibilityReady",
      );
    }
    if (args.some((arg) => arg !== undefined)) {
      throw this.kernelError(
        DeviceError.failure(
          "invalid_argument",
          "`isAccessibilityReady()` takes no arguments; it automatically checks the app opened by `openApp` or the current foreground app.",
        ),
        "isAccessibilityReady",
      );
    }
    const providerFn = session.provider.isAccessibilityReady;
    if (!providerFn) {
      throw this.kernelError(
        DeviceError.command("isAccessibilityReady() is not supported by the active device provider."),
        "isAccessibilityReady",
      );
    }
    this.markTouched();

    return this.serializeSession(session, async () => {
      const targetApp = session.pendingLaunchAppId;
      if (traceCtx) {
        traceCtx.args = targetApp !== null ? { target_app: targetApp } : {};
      }
      try {
        const result = await providerFn.call(session.provider, session.connection, targetApp);
        if (result.ready) {
          session.clearPendingLaunch();
          if (result.app !== null) {
            session.observePage(result.app);
          }
        }
        const out = {
          ready: result.ready,
          app: result.app,
          ...(result.detail !== undefined ? { detail: result.detail } : {}),
        };
        if (traceCtx) {
          traceCtx.page = result.app ?? session.currentPage;
          traceCtx.result = out;
          traceCtx.callSummary = result.ready
            ? result.app
              ? `ready=true (${result.app})`
              : "ready=true"
            : result.detail
              ? `ready=false (${truncateTraceStr(result.detail, 100)})`
              : result.app
                ? `ready=false (${result.app})`
                : "ready=false";
        }
        return out;
      } catch (err) {
        const devErr =
          err instanceof DeviceError
            ? err
            : DeviceError.command(err instanceof Error ? err.message : String(err));
        throw this.kernelError(devErr, "isAccessibilityReady");
      }
    });
  }

  async uiTree(rawOpts?: unknown, traceCtx?: TraceCallContext) {
    const session = this.requireSession();
    this.markTouched();
    const opts = asObject(rawOpts, "uiTree");
    validateAllowedKeys(opts, ["includeSystemUi"], "uiTree");
    const includeSystemUi = readOptionalBoolean(opts, "includeSystemUi", "uiTree") ?? false;
    if (traceCtx) {
      traceCtx.args = { includeSystemUi };
    }

    return this.serializeSession(session, async () => {
      try {
        let delayedMs = 0;
        if (this.uiTreeMinIntervalMs > 0 && session.lastUiTreeFinishedAtMs !== null) {
          const elapsed = Date.now() - session.lastUiTreeFinishedAtMs;
          const remaining = this.uiTreeMinIntervalMs - elapsed;
          if (remaining > 0) {
            const waitStart = Date.now();
            await sleep(remaining, this.activeScope?.signal);
            delayedMs = Math.max(1, Date.now() - waitStart);
            if (traceCtx) {
              traceCtx.delayedMs = delayedMs;
            }
            this.activeScope?.recordUiTreeThrottle(delayedMs, this.uiTreeMinIntervalMs);
          }
        }
        const targetApp = this.pendingTargetApp(session);
        const treeCapture = normalizeTreeResult(
          targetApp !== null
            ? await session.provider.tree(session.connection, includeSystemUi, targetApp)
            : await session.provider.tree(session.connection, includeSystemUi),
        );
        if (targetApp !== null) {
          session.clearPendingLaunch();
        }
        const tree = treeCapture.tree;
        const page = session.observePage(
          treeCapture.page !== undefined
            ? treeCapture.page
            : await session.provider.page(session.connection),
        );
        const dims = parseCompactTreeDimensions(tree);
        if (dims) {
          session.observation.recordGeometry(dims.width, dims.height);
        }
        const saved = session.runDir.saveTree(tree, "uitree");
        session.lastUiTreeFinishedAtMs = Date.now();
        const treeLines = tree ? tree.split(/\r?\n/).length : 0;
        if (traceCtx) {
          traceCtx.page = page;
          traceCtx.tree = saved.runRelPath;
          traceCtx.result = {
            tree_lines: treeLines,
          };
          const delaySuffix = delayedMs > 0 ? `, ${formatUiTreeThrottleDelay(delayedMs)}` : "";
          traceCtx.callSummary = `${saved.relPath} (${treeLines} lines${delaySuffix})`;
        }
        return {
          ...foregroundField(session.platform, page),
          tree,
          savedPath: saved.absPath,
        };
      } catch (err) {
        const devErr =
          err instanceof DeviceError
            ? err
            : DeviceError.command(err instanceof Error ? err.message : String(err));
        throw this.kernelError(devErr, "uiTree");
      }
    });
  }

  async findElements(rawSelector: unknown, traceCtx?: TraceCallContext) {
    const session = this.requireSession();
    this.markTouched();
    const obj = asObject(rawSelector, "findElements");
    validateAllowedKeys(obj, [...SELECTOR_KEYS, "includeSystemUi", "limit"], "findElements");
    const criteria = extractSelectorOrThrow(obj, "findElements");
    if (isCriteriaEmpty(criteria)) {
      throw this.kernelError(
        new DeviceError(
          "command",
          "invalid_selector",
          "Provide at least one matchText, matchLabel, matchType, or matchId field.",
        ),
        "findElements",
      );
    }
    let wired: Record<string, unknown>;
    try {
      wired = wireCriteria(criteria);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const devErr = new DeviceError("command", "invalid_selector", msg);
      throw this.kernelError(devErr, "findElements", describeCriteria(criteria));
    }

    const includeSystemUi = readOptionalBoolean(obj, "includeSystemUi", "findElements") ?? false;
    const rawLimit = readOptionalNumber(obj, "limit", "findElements") ?? 20;
    const limit = Math.min(100, Math.max(1, Math.round(rawLimit)));
    if (traceCtx) {
      traceCtx.args = {
        selector: compactTraceValue(criteria),
        includeSystemUi,
        limit,
      };
    }

    return this.serializeSession(session, async () => {
      try {
        const targetApp = this.pendingTargetApp(session);
        const rawMatches = await session.provider.perform(session.connection, "find_elements", {
          selector: wired,
          include_system_ui: includeSystemUi,
          limit,
          ...(targetApp !== null ? { target_app: targetApp } : {}),
        });
        if (targetApp !== null) {
          session.clearPendingLaunch();
        }
        const count = countTopLevelMatches(rawMatches);
        const matches = count === 0 ? "" : rawMatches;
        if (traceCtx) {
          traceCtx.page = session.currentPage;
          traceCtx.result = { count };
          traceCtx.callSummary = `${describeCriteria(criteria)} -> ${count} matched`;
        }
        return {
          ...foregroundField(session.platform, session.currentPage),
          matches,
          count,
        };
      } catch (err) {
        const devErr =
          err instanceof DeviceError
            ? err
            : DeviceError.command(err instanceof Error ? err.message : String(err));
        throw this.kernelError(devErr, "findElements", describeCriteria(criteria));
      }
    });
  }

  async screenshot(rawOpts?: unknown, traceCtx?: TraceCallContext): Promise<ScreenshotHandle> {
    const session = this.requireSession();
    this.markTouched();
    if (rawOpts !== undefined) {
      const opts = asObject(rawOpts, "screenshot");
      validateAllowedKeys(opts, [], "screenshot");
    }
    if (traceCtx) {
      traceCtx.args = {};
    }

    return this.serializeSession(session, async () => {
      try {
        const frame = await session.provider.shot(session.connection);
        const page = await session.provider.page(session.connection);
        session.observePage(page);
        session.observation.recordGeometry(frame.meta.width, frame.meta.height);

        const saved = session.runDir.saveShot(frame.bytes, frame.meta.format, "screenshot");
        const imageId = randomUUID();
        const shotMeta = {
          mimeType: mimeForFormat(frame.meta.format),
          page,
          width: frame.meta.width,
          height: frame.meta.height,
          format: frame.meta.format,
          savedPath: saved.absPath,
          relPath: saved.relPath,
          runRelPath: saved.runRelPath,
        };
        session.recordIssuedShot(imageId, shotMeta);

        if (traceCtx) {
          traceCtx.page = page;
          traceCtx.shot = saved.runRelPath;
          traceCtx.result = {
            width: frame.meta.width,
            height: frame.meta.height,
            format: frame.meta.format,
          };
          traceCtx.callSummary = `${saved.relPath} (${frame.meta.width}x${frame.meta.height})`;
        }

        return {
          __teaImageId: imageId,
          __teaRelPath: saved.relPath,
          ...foregroundField(session.platform, page),
          width: frame.meta.width,
          height: frame.meta.height,
          format: frame.meta.format,
          savedPath: saved.absPath,
        };
      } catch (err) {
        const devErr =
          err instanceof DeviceError
            ? err
            : DeviceError.command(err instanceof Error ? err.message : String(err));
        throw this.kernelError(devErr, "screenshot");
      }
    });
  }

  async click(rawTarget: unknown, rawOpts?: unknown, traceCtx?: TraceCallContext) {
    const session = this.requireSession();
    this.markTouched();

    if (Array.isArray(rawTarget)) {
      if (rawTarget.length !== 2) {
        throw makeKernelError(
          DeviceError.failure("invalid_argument", "Coordinate tuple must be [x, y]."),
          "click",
        );
      }
      const [x, y] = rawTarget as [unknown, unknown];
      if (
        typeof x !== "number" ||
        !Number.isFinite(x) ||
        typeof y !== "number" ||
        !Number.isFinite(y)
      ) {
        throw makeKernelError(
          DeviceError.failure("invalid_argument", "Coordinate tuple [x, y] requires finite numbers."),
          "click",
        );
      }
      const opts = asObject(rawOpts, "click");
      validateAllowedKeys(opts, COORD_OPT_KEYS, "click");
      return this.dispatchCoordinateClick(session, x, y, opts, traceCtx);
    }

    const obj = asObject(rawTarget, "click");
    let locatedTarget: ReturnType<typeof extractLocateClickTarget> = null;
    try {
      locatedTarget = extractLocateClickTarget(obj);
    } catch (err) {
      const devErr =
        err instanceof DeviceError
          ? err
          : DeviceError.failure("vision_target_not_found", err instanceof Error ? err.message : String(err));
      throw makeKernelError(devErr, "click");
    }
    if (locatedTarget) {
      const extraOpts = asObject(rawOpts, "click");
      validateAllowedKeys(extraOpts, COORD_OPT_KEYS, "click");
      return this.dispatchCoordinateClick(
        session,
        locatedTarget.x,
        locatedTarget.y,
        {
          ...(locatedTarget.description ? { description: locatedTarget.description } : {}),
          ...(locatedTarget.expectedWidth !== undefined && locatedTarget.expectedHeight !== undefined
            ? {
                expectedWidth: locatedTarget.expectedWidth,
                expectedHeight: locatedTarget.expectedHeight,
              }
            : {}),
          ...extraOpts,
        },
        traceCtx,
      );
    }

    const rawX = obj.x;
    const rawY = obj.y;

    if (rawX !== undefined || rawY !== undefined) {
      const hasSelectorKeys = SELECTOR_KEYS.some((k) => obj[k] !== undefined);
      if (hasSelectorKeys) {
        throw makeKernelError(
          DeviceError.failure(
            "invalid_argument",
            "Provide either coordinates (x, y) or a selector (matchText/...), not both.",
          ),
          "click",
        );
      }
      validateAllowedKeys(obj, ["x", "y", ...COORD_OPT_KEYS], "click");
      if (
        typeof rawX !== "number" ||
        !Number.isFinite(rawX) ||
        typeof rawY !== "number" ||
        !Number.isFinite(rawY)
      ) {
        throw makeKernelError(
          DeviceError.failure("invalid_argument", "Coordinate click requires finite numeric x and y."),
          "click",
        );
      }
      const extraOpts = asObject(rawOpts, "click");
      validateAllowedKeys(extraOpts, COORD_OPT_KEYS, "click");
      return this.dispatchCoordinateClick(session, rawX, rawY, { ...extraOpts, ...obj }, traceCtx);
    }

    if (rawOpts !== undefined) {
      throw makeKernelError(
        DeviceError.failure(
          "invalid_argument",
          "Selector click options (includeSystemUi, longPress, timeoutMs) belong on the selector object; the second argument is only for coordinate/located clicks.",
        ),
        "click",
      );
    }
    validateAllowedKeys(
      obj,
      [...SELECTOR_KEYS, "includeSystemUi", "longPress", "timeoutMs"],
      "click",
    );
    const criteria = extractSelectorOrThrow(obj, "click");

    if (isCriteriaEmpty(criteria)) {
      throw makeKernelError(
        new DeviceError(
          "command",
          "invalid_selector",
          "click requires coordinates ([x, y] / { x, y }) or at least one matchText, matchLabel, matchType, or matchId field.",
        ),
        "click",
      );
    }

    let wired: Record<string, unknown>;
    try {
      wired = wireCriteria(criteria);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw makeKernelError(new DeviceError("command", "invalid_selector", msg), "click");
    }

    const includeSystemUi = readOptionalBoolean(obj, "includeSystemUi", "click") ?? false;
    const longPress = readOptionalBoolean(obj, "longPress", "click") ?? false;
    const rawTimeout = readOptionalNumber(obj, "timeoutMs", "click");
    const timeoutMs = Math.min(
      500,
      Math.max(0, Math.round(rawTimeout ?? 0)),
    );

    const op = longPress ? "long_press" : "click_element";
    const desc = describeCriteria(criteria);
    const label = `${longPress ? "longPress" : "click"}(${desc})`;
    const selector = {
      ...wired,
      include_system_ui: includeSystemUi,
    };
    if (traceCtx) {
      traceCtx.args = {
        selector: compactTraceValue(criteria),
        includeSystemUi,
        longPress,
      };
    }

    return this.serializeSession(session, async () => {
      const targetApp = this.pendingTargetApp(session);
      const out = await this.runAction(
        session,
        "click",
        label,
        {
          kind: "device",
          op,
          body: {
            selector,
            timeout_ms: timeoutMs,
            ...(longPress ? { duration_ms: HOLD_MS } : {}),
            ...(targetApp !== null ? { target_app: targetApp } : {}),
          },
        },
        desc,
        traceCtx,
      );
      if (targetApp !== null) {
        session.clearPendingLaunch();
      }
      if (traceCtx) traceCtx.result = compactTraceValue(out);
      return out;
    });
  }

  private dispatchCoordinateClick(
    session: Session,
    x: number,
    y: number,
    opts: Record<string, unknown>,
    traceCtx?: TraceCallContext,
  ) {
    const rawUnit = readOptionalString(opts, "unit", "click");
    let unit: "px" | "percent" | undefined;
    if (rawUnit !== undefined) {
      const normalized = rawUnit.trim().toLowerCase();
      if (normalized !== "px" && normalized !== "percent") {
        throw makeKernelError(
          DeviceError.failure("invalid_argument", 'unit must be "px" or "percent".'),
          "click",
        );
      }
      unit = normalized;
    }

    if (unit === "percent") {
      if (x < 0 || x > 100 || y < 0 || y > 100) {
        throw makeKernelError(
          DeviceError.failure("invalid_argument", "Percent coordinates x and y must be within 0..100."),
          "click",
        );
      }
    } else if (x < 0 || y < 0) {
      throw makeKernelError(
        DeviceError.failure("invalid_argument", "Pixel coordinates x and y must be non-negative."),
        "click",
      );
    }

    const longPress = readOptionalBoolean(opts, "longPress", "click") ?? false;
    const rawDuration = readOptionalNumber(opts, "durationMs", "click");
    let resolvedDurationMs: number | undefined;
    if (rawDuration !== undefined) {
      if (rawDuration < 40 || rawDuration > 10_000) {
        throw makeKernelError(
          DeviceError.failure("invalid_argument", "durationMs must be between 40 and 10000 ms."),
          "click",
        );
      }
      resolvedDurationMs = Math.round(rawDuration);
    } else if (longPress) {
      resolvedDurationMs = HOLD_MS;
    }

    const expW = readOptionalNumber(opts, "expectedWidth", "click");
    const expH = readOptionalNumber(opts, "expectedHeight", "click");
    if ((expW !== undefined) !== (expH !== undefined)) {
      throw makeKernelError(
        DeviceError.failure("invalid_argument", "Provide both expectedWidth and expectedHeight together."),
        "click",
      );
    }
    let expectedWidth = expW !== undefined ? Math.round(expW) : session.observation.geometry?.width;
    let expectedHeight = expH !== undefined ? Math.round(expH) : session.observation.geometry?.height;
    if (expectedWidth !== undefined && expectedHeight !== undefined) {
      if (
        !Number.isFinite(expectedWidth) ||
        !Number.isFinite(expectedHeight) ||
        expectedWidth <= 0 ||
        expectedHeight <= 0
      ) {
        throw makeKernelError(
          DeviceError.failure("invalid_argument", "expectedWidth and expectedHeight must be positive integers."),
          "click",
        );
      }
    } else {
      expectedWidth = undefined;
      expectedHeight = undefined;
    }

    const coordText = `${Math.round(x * 100) / 100},${Math.round(y * 100) / 100}${unit === "percent" ? "%" : ""}`;
    const rawDesc = readOptionalString(opts, "description", "click");
    const description =
      rawDesc && rawDesc.trim().length > 0
        ? rawDesc.trim()
        : `point (${coordText})`;
    const label = `${longPress ? "longPress" : "click"}(${coordText})`;
    if (traceCtx) {
      traceCtx.args = {
        coords: [x, y],
        ...(unit ? { unit } : {}),
        ...(resolvedDurationMs !== undefined ? { durationMs: resolvedDurationMs } : {}),
        description: truncateTraceStr(description),
      };
    }

    return this.serializeSession(session, async () => {
      const out = await this.runAction(
        session,
        "click",
        label,
        {
          kind: "device",
          op: "click_screen",
          body: {
            x,
            y,
            ...(unit ? { unit } : {}),
            description,
            ...(resolvedDurationMs !== undefined ? { duration_ms: resolvedDurationMs } : {}),
            ...(expectedWidth !== undefined && expectedHeight !== undefined
              ? { expected_width: expectedWidth, expected_height: expectedHeight }
              : {}),
          },
        },
        description,
        traceCtx,
      );
      if (traceCtx) traceCtx.result = compactTraceValue(out);
      return out;
    });
  }

  async typeText(
    rawTextOrOpts: unknown,
    rawOpts?: unknown,
    traceCtx?: TraceCallContext,
  ) {
    const session = this.requireSession();
    this.markTouched();
    const caps = session.provider.capabilities();

    let textInput: unknown;
    let rawAppend: boolean | undefined;

    if (typeof rawTextOrOpts === "string") {
      textInput = rawTextOrOpts;
      if (rawOpts !== undefined) {
        const opts = asObject(rawOpts, "typeText");
        if (!caps.supportsInputAppend && opts.append !== undefined) {
          throw makeKernelError(
            DeviceError.failure(
              "invalid_argument",
              `typeText \`append\` is not supported on ${session.platform}; ${session.platform} typeText dispatches keyboard input to the focused field without an \`append\` option.`,
            ),
            "typeText",
          );
        }
        validateAllowedKeys(opts, caps.supportsInputAppend ? ["append"] : [], "typeText");
        rawAppend = readOptionalBoolean(opts, "append", "typeText");
      }
    } else {
      if (rawOpts !== undefined) {
        throw makeKernelError(
          DeviceError.failure(
            "invalid_argument",
            caps.supportsInputAppend
              ? "typeText accepts a second options argument only with the string shorthand `tea.typeText(text, { append })`."
              : `typeText does not accept a second options argument on ${session.platform}; call \`tea.typeText(text)\` or \`tea.typeText({ text })\`.`,
          ),
          "typeText",
        );
      }
      const obj = asObject(rawTextOrOpts, "typeText");
      if (!caps.supportsInputAppend && obj.append !== undefined) {
        throw makeKernelError(
          DeviceError.failure(
            "invalid_argument",
            `typeText \`append\` is not supported on ${session.platform}; ${session.platform} typeText dispatches keyboard input to the focused field without an \`append\` option.`,
          ),
          "typeText",
        );
      }
      validateAllowedKeys(
        obj,
        caps.supportsInputAppend ? ["text", "append"] : ["text"],
        "typeText",
      );
      textInput = obj.text;
      rawAppend = readOptionalBoolean(obj, "append", "typeText");
    }

    if (typeof textInput !== "string") {
      throw makeKernelError(
        DeviceError.failure("invalid_argument", "typeText requires a string `text`."),
        "typeText",
      );
    }
    const text = textInput;
    if (text.length === 0 && isIosPlatform(session.platform)) {
      throw makeKernelError(
        DeviceError.failure(
          "invalid_argument",
          `typeText requires a non-empty \`text\` string on ${session.platform}; an empty string does not clear existing text on iOS. Tap a clear button or call \`tea.pressKey("backspace", { count })\` instead.`,
        ),
        "typeText",
      );
    }

    const append = rawAppend ?? false;
    if (traceCtx) {
      traceCtx.args = {
        text: truncateTraceStr(text),
        ...(caps.supportsInputAppend ? { append } : {}),
      };
    }

    return this.serializeSession(session, async () => {
      const body: Record<string, unknown> = {
        text,
        ...(caps.supportsInputAppend ? { append } : {}),
      };
      const out = await this.runAction(
        session,
        "typeText",
        `typeText(${JSON.stringify(text)})`,
        { kind: "device", op: "type_text", body },
        undefined,
        traceCtx,
      );
      if (traceCtx) traceCtx.result = compactTraceValue(out);
      return out;
    });
  }

  async setClipboard(rawOpts: unknown, traceCtx?: TraceCallContext) {
    const session = this.requireSession();
    this.markTouched();
    let rawText: unknown;
    if (typeof rawOpts === "string") {
      rawText = rawOpts;
    } else {
      const obj = asObject(rawOpts, "setClipboard");
      validateAllowedKeys(obj, ["text"], "setClipboard");
      rawText = obj.text;
    }
    const parsed = parseWithSchema(SetClipboardParamsSchema, { text: rawText }, "setClipboard");
    if (traceCtx) {
      traceCtx.args = { text: truncateTraceStr(parsed.text) };
    }

    return this.serializeSession(session, async () => {
      const out = await this.runAction(
        session,
        "setClipboard",
        `setClipboard(${JSON.stringify(parsed.text)})`,
        {
          kind: "set_clipboard",
          text: parsed.text,
        },
        undefined,
        traceCtx,
      );
      if (traceCtx) traceCtx.result = compactTraceValue(out);
      return out;
    });
  }

  private async ensureDisplayGeometry(
    session: Session,
  ): Promise<{ width: number; height: number }> {
    const cached = session.observation.geometry;
    if (cached && cached.width > 0 && cached.height > 0) {
      return cached;
    }
    const targetApp = this.pendingTargetApp(session);
    const { tree } = normalizeTreeResult(
      targetApp !== null
        ? await session.provider.tree(session.connection, false, targetApp)
        : await session.provider.tree(session.connection, false),
    );
    if (targetApp !== null) {
      session.clearPendingLaunch();
    }
    const dims = parseCompactTreeDimensions(tree);
    if (dims && dims.width > 0 && dims.height > 0) {
      session.observation.recordGeometry(dims.width, dims.height);
      return { width: dims.width, height: dims.height };
    }
    throw DeviceError.failure(
      "display_metrics_unavailable",
      "Display dimensions are unavailable; ensure the screen is active or call tea.uiTree() / tea.screenshot() first.",
    );
  }

  async swipe(rawOpts: unknown, traceCtx?: TraceCallContext) {
    const session = this.requireSession();
    this.markTouched();
    const obj = asObject(rawOpts, "swipe");
    validateAllowedKeys(obj, ALL_SWIPE_KEYS, "swipe");

    const rawDuration = readOptionalNumber(obj, "durationMs", "swipe");
    let explicitDurationMs: number | undefined;
    if (rawDuration !== undefined) {
      if (rawDuration < 50 || rawDuration > 5000) {
        throw makeKernelError(
          DeviceError.failure("invalid_argument", "swipe durationMs must be between 50 and 5000."),
          "swipe",
        );
      }
      explicitDurationMs = Math.round(rawDuration);
    }

    const hasDirection = obj.direction !== undefined;
    const hasFrom = obj.from !== undefined;
    const hasTo = obj.to !== undefined;

    if (hasDirection && (hasFrom || hasTo)) {
      throw makeKernelError(
        DeviceError.failure(
          "invalid_argument",
          "Provide either `direction` (directional swipe) OR `from` and `to` (explicit drag), not both.",
        ),
        "swipe",
      );
    }

    if (!hasDirection && !hasFrom && !hasTo) {
      throw makeKernelError(
        DeviceError.failure(
          "invalid_argument",
          "swipe requires either `direction` (\"up\" | \"down\" | \"left\" | \"right\") or `from: [x1, y1]` and `to: [x2, y2]`.",
        ),
        "swipe",
      );
    }

    // Mode 2: explicit drag ({ from: [x1, y1], to: [x2, y2], unit?, durationMs? })
    if (hasFrom || hasTo) {
      if (obj.within !== undefined || obj.distance !== undefined) {
        throw makeKernelError(
          DeviceError.failure(
            "invalid_argument",
            "`within` and `distance` only apply to directional `swipe({ direction, ... })`.",
          ),
          "swipe",
        );
      }
      validateAllowedKeys(obj, SWIPE_DRAG_KEYS, "swipe", "swipe (explicit drag)");
      if (!Array.isArray(obj.from) || obj.from.length !== 2 || !Array.isArray(obj.to) || obj.to.length !== 2) {
        throw makeKernelError(
          DeviceError.failure("invalid_argument", "swipe `from` and `to` must both be [x, y] coordinate tuples."),
          "swipe",
        );
      }
      const [fx, fy] = obj.from as [unknown, unknown];
      const [tx, ty] = obj.to as [unknown, unknown];
      if (
        typeof fx !== "number" ||
        !Number.isFinite(fx) ||
        typeof fy !== "number" ||
        !Number.isFinite(fy) ||
        typeof tx !== "number" ||
        !Number.isFinite(tx) ||
        typeof ty !== "number" ||
        !Number.isFinite(ty)
      ) {
        throw makeKernelError(
          DeviceError.failure("invalid_argument", "swipe `from` and `to` coordinates must be finite numbers."),
          "swipe",
        );
      }

      const rawUnit = readOptionalString(obj, "unit", "swipe");
      let unit: "px" | "percent" = "px";
      if (rawUnit !== undefined) {
        const normalized = rawUnit.trim().toLowerCase();
        if (normalized !== "px" && normalized !== "percent") {
          throw makeKernelError(
            DeviceError.failure("invalid_argument", 'swipe `unit` must be "px" or "percent".'),
            "swipe",
          );
        }
        unit = normalized;
      }

      if (unit === "percent") {
        if (fx < 0 || fx > 100 || fy < 0 || fy > 100 || tx < 0 || tx > 100 || ty < 0 || ty > 100) {
          throw makeKernelError(
            DeviceError.failure("invalid_argument", "Percent swipe coordinates must be within 0..100."),
            "swipe",
          );
        }
      } else if (fx < 0 || fy < 0 || tx < 0 || ty < 0) {
        throw makeKernelError(
          DeviceError.failure("invalid_argument", "Pixel swipe coordinates must be non-negative."),
          "swipe",
        );
      }

      if (traceCtx) {
        traceCtx.args = {
          from: [fx, fy],
          to: [tx, ty],
          unit,
          ...(explicitDurationMs !== undefined ? { durationMs: explicitDurationMs } : {}),
        };
      }

      const signal = this.activeScope?.signal;
      return this.serializeSession(session, async () => {
        let rx1: number;
        let ry1: number;
        let rx2: number;
        let ry2: number;
        let duration: number;
        try {
          throwIfCancelled(signal, session);
          let x1 = fx;
          let y1 = fy;
          let x2 = tx;
          let y2 = ty;
          if (unit === "percent") {
            const dims = await this.ensureDisplayGeometry(session);
            x1 = (fx / 100) * dims.width;
            y1 = (fy / 100) * dims.height;
            x2 = (tx / 100) * dims.width;
            y2 = (ty / 100) * dims.height;
          }
          rx1 = Math.round(x1);
          ry1 = Math.round(y1);
          rx2 = Math.round(x2);
          ry2 = Math.round(y2);
          duration = explicitDurationMs ?? adaptiveSwipeDurationMs(Math.hypot(rx2 - rx1, ry2 - ry1));
          throwIfCancelled(signal, session);
        } catch (err) {
          const devErr =
            err instanceof DeviceError
              ? err
              : DeviceError.command(err instanceof Error ? err.message : String(err));
          throw this.kernelError(devErr, "swipe");
        }
        const out = await this.runAction(
          session,
          "swipe",
          `swipe(${rx1},${ry1}->${rx2},${ry2})`,
          {
            kind: "device",
            op: "swipe",
            body: {
              x1: rx1,
              y1: ry1,
              x2: rx2,
              y2: ry2,
              duration,
            },
          },
          undefined,
          traceCtx,
        );
        if (traceCtx) traceCtx.result = compactTraceValue(out);
        return out;
      });
    }

    // Mode 1: directional swipe ({ direction, within?, distance?, durationMs?, includeSystemUi? })
    validateAllowedKeys(obj, SWIPE_DIRECTION_KEYS, "swipe", "swipe (directional)");
    let direction: SwipeDirection;
    try {
      direction = SwipeDirectionSchema.parse(obj.direction);
    } catch {
      throw makeKernelError(
        DeviceError.failure("invalid_argument", 'swipe `direction` must be "up", "down", "left", or "right".'),
        "swipe",
      );
    }

    const rawDistance = readOptionalNumber(obj, "distance", "swipe");
    let distance = 50;
    if (rawDistance !== undefined) {
      if (rawDistance < 10 || rawDistance > 90) {
        throw makeKernelError(
          DeviceError.failure("invalid_argument", "swipe `distance` must be a percentage between 10 and 90."),
          "swipe",
        );
      }
      distance = rawDistance;
    }

    const includeSystemUi = readOptionalBoolean(obj, "includeSystemUi", "swipe") ?? false;

    type ParsedWithin =
      | { kind: "fullscreen" }
      | { kind: "rect"; rect: CompactBounds; unit: "px" | "percent" }
      | { kind: "selector"; wired: Record<string, unknown>; desc: string; hasExplicitIndex: boolean };

    let parsedWithin: ParsedWithin = { kind: "fullscreen" };
    if (obj.within !== undefined) {
      const withinObj = asObject(obj.within, "swipe", "swipe.within");
      const hasRectKeys =
        withinObj.left !== undefined ||
        withinObj.top !== undefined ||
        withinObj.right !== undefined ||
        withinObj.bottom !== undefined;
      const hasSelectorKeys = SELECTOR_KEYS.some((k) => withinObj[k] !== undefined);

      if (hasRectKeys && hasSelectorKeys) {
        throw makeKernelError(
          DeviceError.failure(
            "invalid_argument",
            "swipe `within` must be either a container Selector or a { left, top, right, bottom, unit? } rect, not both.",
          ),
          "swipe",
        );
      }

      if (hasRectKeys) {
        validateAllowedKeys(
          withinObj,
          ["left", "top", "right", "bottom", "unit"],
          "swipe",
          "swipe.within (rect)",
        );
        const { left, top, right, bottom } = withinObj;
        if (
          typeof left !== "number" ||
          !Number.isFinite(left) ||
          typeof top !== "number" ||
          !Number.isFinite(top) ||
          typeof right !== "number" ||
          !Number.isFinite(right) ||
          typeof bottom !== "number" ||
          !Number.isFinite(bottom)
        ) {
          throw makeKernelError(
            DeviceError.failure(
              "invalid_argument",
              "swipe `within` rect requires finite numeric left, top, right, and bottom.",
            ),
            "swipe",
          );
        }
        const rawUnit = readOptionalString(withinObj, "unit", "swipe");
        let unit: "px" | "percent" = "px";
        if (rawUnit !== undefined) {
          const normalized = rawUnit.trim().toLowerCase();
          if (normalized !== "px" && normalized !== "percent") {
            throw makeKernelError(
              DeviceError.failure("invalid_argument", 'swipe `within.unit` must be "px" or "percent".'),
              "swipe",
            );
          }
          unit = normalized;
        }
        if (left >= right || top >= bottom) {
          throw makeKernelError(
            DeviceError.failure("invalid_argument", "swipe `within` rect must satisfy left < right and top < bottom."),
            "swipe",
          );
        }
        if (unit === "percent") {
          if (left < 0 || right > 100 || top < 0 || bottom > 100) {
            throw makeKernelError(
              DeviceError.failure("invalid_argument", "swipe `within` percent rect must be within 0..100."),
              "swipe",
            );
          }
        } else if (left < 0 || top < 0) {
          throw makeKernelError(
            DeviceError.failure("invalid_argument", "swipe `within` pixel rect must be non-negative."),
            "swipe",
          );
        }
        parsedWithin = { kind: "rect", rect: { left, top, right, bottom }, unit };
      } else {
        validateAllowedKeys(withinObj, SELECTOR_KEYS, "swipe", "swipe.within (selector)");
        const withinCriteria = extractSelectorOrThrow(withinObj, "swipe");
        if (isCriteriaEmpty(withinCriteria)) {
          throw makeKernelError(
            new DeviceError(
              "command",
              "invalid_selector",
              "swipe `within` selector requires at least one matchText, matchLabel, matchType, or matchId field.",
            ),
            "swipe",
          );
        }
        let wired: Record<string, unknown>;
        try {
          wired = wireCriteria(withinCriteria);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          throw makeKernelError(new DeviceError("command", "invalid_selector", msg), "swipe");
        }
        parsedWithin = {
          kind: "selector",
          wired,
          desc: describeCriteria(withinCriteria),
          hasExplicitIndex: withinCriteria.matchIndex !== undefined,
        };
      }
    }

    if (traceCtx) {
      traceCtx.args = {
        direction,
        distance,
        ...(explicitDurationMs !== undefined ? { durationMs: explicitDurationMs } : {}),
        ...(parsedWithin.kind === "rect"
          ? { within: { ...parsedWithin.rect, unit: parsedWithin.unit } }
          : parsedWithin.kind === "selector"
            ? { within: parsedWithin.desc, includeSystemUi }
            : {}),
      };
    }

    const signal = this.activeScope?.signal;
    return this.serializeSession(session, async () => {
      let x1: number;
      let y1: number;
      let x2: number;
      let y2: number;
      let duration: number;
      let label: string;
      let withinWarning: string | undefined;
      try {
        throwIfCancelled(signal, session);
        let box: CompactBounds;
        if (parsedWithin.kind === "fullscreen") {
          const dims = await this.ensureDisplayGeometry(session);
          box = { left: 0, top: 0, right: dims.width, bottom: dims.height };
        } else if (parsedWithin.kind === "rect") {
          if (parsedWithin.unit === "percent") {
            const dims = await this.ensureDisplayGeometry(session);
            box = {
              left: (parsedWithin.rect.left / 100) * dims.width,
              top: (parsedWithin.rect.top / 100) * dims.height,
              right: (parsedWithin.rect.right / 100) * dims.width,
              bottom: (parsedWithin.rect.bottom / 100) * dims.height,
            };
          } else {
            box = parsedWithin.rect;
          }
        } else {
          const targetApp = this.pendingTargetApp(session);
          const matches = await session.provider.perform(session.connection, "find_elements", {
            selector: parsedWithin.wired,
            include_system_ui: includeSystemUi,
            limit: parsedWithin.hasExplicitIndex ? 1 : 100,
            ...(targetApp !== null ? { target_app: targetApp } : {}),
          });
          if (targetApp !== null) {
            session.clearPendingLaunch();
          }
          const resolved = resolveWithinMatchBounds(matches);
          if (!resolved) {
            throw DeviceError.failure(
              "element_not_found",
              `swipe within selector (${parsedWithin.desc}) matched no visible container bounds.`,
            );
          }
          if (!parsedWithin.hasExplicitIndex && resolved.totalMatches > 1) {
            withinWarning =
              `ambiguous: matched ${resolved.totalMatches} elements (${parsedWithin.desc}); ` +
              `acted on matchIndex=${resolved.pickedIndex} by default. ` +
              `Narrow selector or specify matchIndex if another target was intended.`;
          }
          box = resolved.bounds;
        }

        const w = box.right - box.left;
        const h = box.bottom - box.top;
        if (w < 2 || h < 2) {
          throw DeviceError.failure(
            "invalid_argument",
            `swipe container is too small to swipe (${Math.round(w)}x${Math.round(h)}px).`,
          );
        }

        const frac = distance / 100;
        const minX = Math.ceil(box.left);
        const maxX = Math.floor(box.right);
        const minY = Math.ceil(box.top);
        const maxY = Math.floor(box.bottom);

        if (direction === "up" || direction === "down") {
          const x = clampCoord(box.left + w * 0.6, minX, maxX);
          const cy = box.top + h * 0.5;
          const halfSpan = (h * frac) / 2;
          x1 = x;
          x2 = x;
          if (direction === "up") {
            y1 = clampCoord(cy + halfSpan, minY, maxY);
            y2 = clampCoord(cy - halfSpan, minY, maxY);
          } else {
            y1 = clampCoord(cy - halfSpan, minY, maxY);
            y2 = clampCoord(cy + halfSpan, minY, maxY);
          }
        } else {
          const y = clampCoord(box.top + h * 0.5, minY, maxY);
          const cx = box.left + w * 0.5;
          const halfSpan = (w * frac) / 2;
          y1 = y;
          y2 = y;
          if (direction === "left") {
            x1 = clampCoord(cx + halfSpan, minX, maxX);
            x2 = clampCoord(cx - halfSpan, minX, maxX);
          } else {
            x1 = clampCoord(cx - halfSpan, minX, maxX);
            x2 = clampCoord(cx + halfSpan, minX, maxX);
          }
        }

        duration = explicitDurationMs ?? adaptiveSwipeDurationMs(Math.hypot(x2 - x1, y2 - y1));
        throwIfCancelled(signal, session);
        label =
          parsedWithin.kind === "selector"
            ? `swipe(${direction}, within=${parsedWithin.desc})`
            : parsedWithin.kind === "rect"
              ? `swipe(${direction}, ${x1},${y1}->${x2},${y2})`
              : `swipe(${direction})`;
      } catch (err) {
        const devErr =
          err instanceof DeviceError
            ? err
            : DeviceError.command(err instanceof Error ? err.message : String(err));
        throw this.kernelError(
          devErr,
          "swipe",
          parsedWithin.kind === "selector" ? parsedWithin.desc : undefined,
        );
      }
      const out = await this.runAction(
        session,
        "swipe",
        label,
        {
          kind: "device",
          op: "swipe",
          body: {
            x1,
            y1,
            x2,
            y2,
            duration,
          },
        },
        parsedWithin.kind === "selector" ? parsedWithin.desc : undefined,
        traceCtx,
        withinWarning,
      );
      if (traceCtx) traceCtx.result = compactTraceValue(out);
      return out;
    });
  }

  async pressKey(rawKey: unknown, rawOpts?: unknown, traceCtx?: TraceCallContext) {
    const session = this.requireSession();
    this.markTouched();
    let keyInput: unknown;
    let countInput: unknown;
    if (typeof rawKey === "string") {
      keyInput = rawKey;
      const opts = asObject(rawOpts, "pressKey");
      validateAllowedKeys(opts, ["count"], "pressKey");
      countInput = opts.count;
    } else {
      if (rawOpts !== undefined) {
        throw this.kernelError(
          DeviceError.failure(
            "invalid_argument",
            "pressKey accepts a second options argument only with the string shorthand `tea.pressKey(key, { count })`.",
          ),
          "pressKey",
        );
      }
      const obj = asObject(rawKey, "pressKey");
      validateAllowedKeys(obj, ["key", "count"], "pressKey");
      keyInput = obj.key;
      countInput = obj.count;
    }
    const parsed = parseWithSchema(
      PressKeyParamsSchema,
      {
        key: keyInput,
        ...(countInput !== undefined ? { count: countInput } : {}),
      },
      "pressKey",
    );
    const key: PressKey = parsed.key;
    const count = parsed.count ?? 1;
    const label = count > 1 ? `pressKey(${key}, count=${count})` : `pressKey(${key})`;
    if (traceCtx) {
      traceCtx.args = { key, count };
    }
    const supportedKeys = session.provider.capabilities().supportedKeys;
    if (!supportedKeys.includes(key)) {
      throw this.kernelError(
        DeviceError.failure(
          "unsupported_key",
          `Key ${JSON.stringify(key)} is not supported on ${session.platform}. Supported keys: ${supportedKeys.join(", ") || "(none)"}.`,
        ),
        "pressKey",
      );
    }

    return this.serializeSession(session, async () => {
      const out = await this.runAction(
        session,
        "pressKey",
        label,
        {
          kind: "press_key",
          key,
          count,
        },
        undefined,
        traceCtx,
      );
      if (traceCtx) traceCtx.result = compactTraceValue(out);
      return out;
    });
  }

  private async resolveShotHandle(handle: ScreenshotHandleLike): Promise<ResolvedShotInput> {
    const id = handle.__teaImageId.trim();
    const active =
      this.activeScope?.session && !this.activeScope.session.closed
        ? this.activeScope.session
        : this.server.sessions.getActive();
    const issued = active?.getIssuedShot(id);
    if (!issued) {
      throw DeviceError.failure(
        "invalid_argument",
        "Unknown or expired ScreenshotHandle; capture a fresh screenshot via tea.screenshot() in the active session.",
      );
    }

    try {
      const bytes = await readFile(issued.savedPath);
      return {
        bytes,
        width: issued.width,
        height: issued.height,
        runRelPath: issued.runRelPath,
      };
    } catch (err) {
      throw DeviceError.failure(
        "invalid_argument",
        `Failed to reload issued screenshot: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async fastFindByImage(
    rawArg1: unknown,
    rawArg2?: unknown,
    rawArg3?: unknown,
    traceCtx?: TraceCallContext,
  ) {
    try {
      const { output, meta } = await executeFastFindByImage(
        this.server,
        rawArg1,
        rawArg2,
        rawArg3,
        (handle) => this.resolveShotHandle(handle),
        this.activeScope?.signal,
      );
      if (traceCtx) {
        traceCtx.args = {
          mode: meta.mode,
          targetKeys: meta.targetKeys,
          ...(meta.shotRelPath ? { shot: meta.shotRelPath } : {}),
        };
        if (meta.shotRelPath) {
          traceCtx.shot = meta.shotRelPath;
        }
        traceCtx.result = compactTraceValue(output);
        traceCtx.callSummary = summarizeFastFindForTimeline(output, meta.mode);
      }
      return output;
    } catch (err) {
      const devErr =
        err instanceof DeviceError
          ? err
          : DeviceError.failure("vision_error", err instanceof Error ? err.message : String(err));
      throw this.kernelError(devErr, "fastFindByImage");
    }
  }

  async waitTransient(rawOpts: unknown, traceCtx?: TraceCallContext) {
    const session = this.requireSession();
    this.markTouched();

    if (!rawOpts || typeof rawOpts !== "object" || Array.isArray(rawOpts)) {
      throw makeKernelError(
        DeviceError.failure(
          "invalid_argument",
          "waitTransient expected an options object with `matchText`.",
        ),
        "waitTransient",
      );
    }
    const obj = rawOpts as Record<string, unknown>;
    validateAllowedKeys(obj, ["matchText", "matchMode", "timeoutMs"], "waitTransient");

    if (typeof obj.matchText !== "string" || obj.matchText.trim().length === 0) {
      throw makeKernelError(
        new DeviceError(
          "command",
          "invalid_selector",
          "waitTransient requires a non-empty matchText string.",
        ),
        "waitTransient",
      );
    }
    const matchText = obj.matchText;

    let matchMode: MatchMode = "contains";
    if (obj.matchMode !== undefined) {
      if (
        typeof obj.matchMode !== "string" ||
        !(MATCH_MODES as readonly string[]).includes(obj.matchMode)
      ) {
        throw makeKernelError(
          new DeviceError(
            "command",
            "invalid_selector",
            'waitTransient matchMode must be "contains", "exact", or "regex".',
          ),
          "waitTransient",
        );
      }
      matchMode = obj.matchMode as MatchMode;
    }

    const rawTimeout = readOptionalNumber(obj, "timeoutMs", "waitTransient");
    const timeoutMs = rawTimeout ?? 3000;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 5000) {
      throw makeKernelError(
        DeviceError.failure(
          "invalid_argument",
          "waitTransient timeoutMs must be an integer between 100 and 5000.",
        ),
        "waitTransient",
      );
    }

    let wiredPattern: string;
    try {
      const translated = translatePattern(matchText, matchMode);
      if (translated === null) {
        throw new Error("waitTransient requires a non-empty matchText string.");
      }
      wiredPattern = translated;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw makeKernelError(
        new DeviceError("command", "invalid_selector", msg),
        "waitTransient",
      );
    }

    if (traceCtx) {
      traceCtx.args = { matchText, matchMode, timeoutMs };
    }

    return this.serializeSession(session, async () => {
      try {
        const res = await session.provider.waitTransient(session.connection, {
          text: wiredPattern,
          match_mode: matchMode,
          timeout_ms: timeoutMs,
        });
        if (traceCtx) {
          traceCtx.page = session.currentPage;
          traceCtx.result = {
            matched: res.matched,
            timedOut: res.timedOut,
            ...(res.kind ? { kind: res.kind } : {}),
            ...(res.text !== undefined ? { text: res.text } : {}),
            elapsedMs: res.elapsedMs,
          };
          traceCtx.callSummary = res.matched
            ? `matched ${res.kind ?? "transient"} ${JSON.stringify(res.text ?? "")} (${formatDurationSec(res.elapsedMs)})`
            : `timed out (${formatDurationSec(res.elapsedMs)})`;
        }
        return res;
      } catch (err) {
        const devErr =
          err instanceof DeviceError
            ? err
            : DeviceError.command(err instanceof Error ? err.message : String(err));
        throw this.kernelError(devErr, "waitTransient");
      }
    });
  }

  mapOverview(rawOpts?: unknown, traceCtx?: TraceCallContext) {
    const obj = asObject(rawOpts, "map.overview");
    validateAllowedKeys(
      obj,
      ["workspaceRoot", "project", "root", "maxDepth", "includeAudit"],
      "map.overview",
    );
    const parsed = parseWithSchema(MapOverviewOptionsSchema, obj, "map.overview");
    const params: MapOverviewParams = {
      workspace_root: parsed.workspaceRoot,
      project: parsed.project,
      root: parsed.root,
      max_depth: parsed.maxDepth,
      include_audit: parsed.includeAudit,
    };
    if (traceCtx) traceCtx.args = compactTraceValue(params);
    const res = handleMapOverview(this.server.maps, params, this.server.mapContext());
    if (!res.ok) {
      throw makeKernelError(DeviceError.failure("invalid_argument", res.error), "map.overview");
    }
    if (traceCtx) {
      traceCtx.result = summarizeMapResult("map.overview", res.data, res.report.length);
    }
    return res.data;
  }

  mapInspect(rawOpts: unknown, traceCtx?: TraceCallContext) {
    const obj = asObject(rawOpts, "map.inspect");
    validateAllowedKeys(
      obj,
      [
        "workspaceRoot",
        "project",
        "node",
        "query",
        "route",
        "kind",
        "depth",
        "direction",
        "edgeTypes",
        "limit",
      ],
      "map.inspect",
    );
    const parsed = parseWithSchema(MapInspectOptionsSchema, obj, "map.inspect");
    const params: MapInspectParams = {
      workspace_root: parsed.workspaceRoot,
      project: parsed.project,
      node: parsed.node,
      query: parsed.query,
      route: parsed.route,
      kind: parsed.kind,
      depth: parsed.depth,
      direction: parsed.direction,
      edge_types: parsed.edgeTypes,
      limit: parsed.limit,
    };
    if (traceCtx) traceCtx.args = compactTraceValue(params);
    const res = handleMapInspect(this.server.maps, params, this.server.mapContext());
    if (!res.ok) {
      throw makeKernelError(DeviceError.failure("invalid_argument", res.error), "map.inspect");
    }
    if (traceCtx) {
      traceCtx.result = summarizeMapResult("map.inspect", res.data, res.report.length);
    }
    return res.data;
  }

  mapRoute(rawOpts: unknown, traceCtx?: TraceCallContext) {
    const obj = asObject(rawOpts, "map.route");
    validateAllowedKeys(
      obj,
      ["workspaceRoot", "project", "from", "to", "maxHops", "alternatives", "exclude"],
      "map.route",
    );
    const parsed = parseWithSchema(MapRouteOptionsSchema, obj, "map.route");
    const params: MapRouteParams = {
      workspace_root: parsed.workspaceRoot,
      project: parsed.project,
      from: parsed.from,
      to: parsed.to,
      max_hops: parsed.maxHops,
      alternatives: parsed.alternatives,
      exclude: parsed.exclude,
    };
    if (traceCtx) traceCtx.args = compactTraceValue(params);
    const res = handleMapRoute(this.server.maps, params, this.server.mapContext());
    if (!res.ok) {
      throw makeKernelError(DeviceError.failure("invalid_argument", res.error), "map.route");
    }
    if (traceCtx) {
      traceCtx.result = summarizeMapResult("map.route", res.data, res.report.length);
    }
    return res.data;
  }

  private async runAction(
    session: Session,
    opName: string,
    actionLabel: string,
    action:
      | { kind: "device"; op: Parameters<Session["provider"]["perform"]>[1]; body: Record<string, unknown> }
      | { kind: "set_clipboard"; text: string }
      | { kind: "press_key"; key: PressKey; count: number }
      | { kind: "launch"; appId: string; entry?: string }
      | { kind: "stop"; appId: string }
      | { kind: "open_url"; url: string },
    selectorNote?: string,
    traceCtx?: TraceCallContext,
    extraWarning?: string,
  ) {
    if (traceCtx) {
      traceCtx.actionLabel = actionLabel;
    }

    try {
      let rawResult: string;
      if (action.kind === "device") {
        rawResult = await session.provider.perform(
          session.connection,
          action.op,
          action.body,
        );
      } else if (action.kind === "set_clipboard") {
        rawResult = await session.provider.setClipboard(session.connection, action.text);
      } else if (action.kind === "press_key") {
        rawResult = await session.provider.pressKey(
          session.connection,
          action.key,
          action.count,
        );
        if (action.key === "home") {
          session.clearPendingLaunch();
        }
      } else if (action.kind === "launch") {
        session.trackPackage(action.appId);
        const started = await session.provider.launch(
          session.connection,
          action.appId,
          action.entry,
        );
        session.markPendingLaunch(action.appId);
        rawResult = `launched: ${started}`;
      } else if (action.kind === "stop") {
        await session.provider.stop(session.connection, action.appId);
        session.clearPendingLaunch();
        rawResult = `stopped: ${action.appId}`;
      } else {
        const opened = await session.provider.openUrl(session.connection, action.url);
        session.clearPendingLaunch();
        rawResult = `opened: ${opened}`;
      }

      const trimmed = rawResult.trim();
      let detail: string | undefined;
      let warning: string | undefined;
      if (trimmed.startsWith("{")) {
        try {
          const parsed = JSON.parse(trimmed) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            const rec = parsed as Record<string, unknown>;
            if (typeof rec.detail === "string" && rec.detail.trim().length > 0) {
              detail = rec.detail.trim();
            }
            if (typeof rec.warning === "string" && rec.warning.trim().length > 0) {
              warning = rec.warning.trim();
            }
          }
        } catch {
          // Ignore malformed JSON response body
        }
      } else if (trimmed.length > 0) {
        detail = trimmed;
      }

      const mergedWarnings = [extraWarning?.trim(), warning]
        .filter((w): w is string => typeof w === "string" && w.length > 0);
      const finalWarning = mergedWarnings.length > 0 ? mergedWarnings.join(" | ") : undefined;

      if (traceCtx && finalWarning !== undefined) {
        traceCtx.actionWarning = finalWarning;
      }

      return {
        dispatched: true as const,
        ...(detail !== undefined ? { detail } : {}),
        ...(finalWarning !== undefined ? { warning: finalWarning } : {}),
      };
    } catch (err) {
      const devErr =
        err instanceof DeviceError
          ? err
          : DeviceError.command(err instanceof Error ? err.message : String(err));
      throw this.kernelError(devErr, opName, selectorNote);
    }
  }
}
