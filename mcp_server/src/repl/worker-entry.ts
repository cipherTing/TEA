import { AsyncLocalStorage } from "node:async_hooks";
import util from "node:util";
import vm from "node:vm";
import { TEA_ALL_METHOD_NAMES } from "../protocol/method-specs.js";
import { MATCH_MODES } from "../protocol/schemas.js";
import { type DiffTreeInput, diffCompactTrees, parseCompactTree } from "../tree-parser.js";
import {
  type HostRunCommand,
  normalizeWorkerPlatform,
  parseHostOutbound,
  type SerializedWorkerError,
  type WorkerImageRef,
  type WorkerInbound,
  type WorkerPlatform,
} from "./ipc-protocol.js";
import {
  encodeRpcArgs,
  formatValueForOutput,
  type ScreenshotMeta,
  serializeParsedNode,
} from "./worker-inspect.js";
import { SANDBOX_BOOTSTRAP_SOURCE } from "./worker-sandbox.js";

const MAX_TIMER_MS = 600_000;
const MAX_CONTAINED_ERR_CHARS = 1000;

interface ActiveRunState {
  runId: number;
  platform: WorkerPlatform | null;
  timers: Map<number, NodeJS.Timeout>;
  assignedImageNums: Map<string, number>;
  nextImageNum: number;
}

interface PendingRpcEntry {
  runId: number;
  onOk: (
    kind: "plain" | "image" | "tree",
    value: unknown,
    wireA?: string | null,
    wireB?: string,
  ) => void;
  onErr: (name: string, message: string, code?: string) => object;
}

interface SandboxExports {
  teaApi: unknown;
  inspectFn: unknown;
  readScreenshotMeta: (val: unknown) => ScreenshotMeta | null;
}

function safeString(v: unknown): string {
  try {
    return String(v);
  } catch {
    try {
      return util.inspect(v, { customInspect: false, depth: 2 });
    } catch {
      return "[Unprintable error]";
    }
  }
}

function reportContainedError(source: string, err: unknown): void {
  const msg = `[worker:${source}] ${safeString(err)}`.slice(0, MAX_CONTAINED_ERR_CHARS);
  try {
    process.stderr.write(`${msg}\n`);
  } catch {
    return;
  }
}

function sendIpc(msg: WorkerInbound): boolean {
  if (!process.connected || typeof process.send !== "function") return false;
  process.send(msg);
  return true;
}

// Only the bridge can tag an RPC error. Script properties (including code and
// origin) cannot change the classification, even when rethrowing a caught error.
const rpcErrors = new WeakMap<object, SerializedWorkerError>();

function rejectRpc(onErr: PendingRpcEntry["onErr"], failure: SerializedWorkerError): void {
  const error = onErr(failure.name, failure.message, failure.code);
  rpcErrors.set(error, failure);
}

function serializeError(err: unknown): SerializedWorkerError {
  if (!err || typeof err !== "object") {
    return { origin: "script", name: "Error", message: safeString(err) };
  }
  const rpcError = rpcErrors.get(err);
  if (rpcError) return rpcError;
  const rec = err as Record<string, unknown>;
  let name = "Error";
  let message: string;
  let code: string | undefined;
  try {
    if (typeof rec.name === "string" && rec.name.length > 0) name = rec.name;
  } catch {
    name = "Error";
  }
  try {
    message = typeof rec.message === "string" ? rec.message : safeString(err);
  } catch {
    message = safeString(err);
  }
  try {
    if (typeof rec.code === "string" && rec.code.length > 0) code = rec.code;
  } catch {
    code = undefined;
  }
  return { origin: "script", name, message, ...(code !== undefined ? { code } : {}) };
}

const pendingRpc = new Map<number, PendingRpcEntry>();
let nextRpcId = 1;
let nextTimerId = 1;
let currentRun: ActiveRunState | null = null;

function clearRunTimers(run: ActiveRunState | null): void {
  if (!run) return;
  for (const handle of run.timers.values()) clearTimeout(handle);
  run.timers.clear();
}

function rejectPendingForRun(runId: number, message: string, code: string): void {
  for (const [rpcId, entry] of pendingRpc.entries()) {
    if (entry.runId === runId) {
      pendingRpc.delete(rpcId);
      rejectRpc(entry.onErr, { origin: "host", name: "Error", message, code });
    }
  }
}

function rejectAllPending(message: string, code: string): void {
  const entries = [...pendingRpc.values()];
  pendingRpc.clear();
  for (const entry of entries)
    rejectRpc(entry.onErr, { origin: "host", name: "Error", message, code });
}

const sandbox = Object.create(null) as Record<string, unknown>;
const context = vm.createContext(sandbox, {
  name: "tea-repl-sandbox",
  codeGeneration: { strings: false, wasm: false },
});

// A promise continuation inherits the query scope even after its caller returns.
const queryScope = new AsyncLocalStorage<true>();
const bootstrapFn = vm.runInContext(SANDBOX_BOOTSTRAP_SOURCE, context, {
  filename: "tea-sandbox-bootstrap.js",
}) as (
  bridge: {
    query: <T>(fn: () => T) => T;
    inQuery: () => boolean;
    sendRpc: (
      method: string,
      rawArgs: readonly unknown[],
      onOk: PendingRpcEntry["onOk"],
      onErr: PendingRpcEntry["onErr"],
    ) => void;
    emitOutput: (values: readonly unknown[], allowImages: boolean) => void;
    emitTrace: (values: readonly unknown[], stackLines: string) => void;
    setTimer: (fn: (...args: unknown[]) => void, delay: unknown, args: unknown[]) => number | null;
    clearTimer: (id: number) => void;
    parseTree: (tree: string, platform: unknown, onErr: (msg: string) => void) => unknown;
    diffTree: (base: unknown, cur: unknown, onErr: (msg: string) => void) => string;
  },
  methods: readonly string[],
  matchModes: readonly string[],
) => SandboxExports;

const emitOutput = (values: readonly unknown[], allowImages: boolean): void => {
  const run = currentRun;
  if (!run || values.length === 0) return;
  const collectedImages: WorkerImageRef[] = [];
  const collectImage = allowImages
    ? (meta: ScreenshotMeta): string => {
        let num = run.assignedImageNums.get(meta.id);
        if (num === undefined) {
          num = run.nextImageNum++;
          run.assignedImageNums.set(meta.id, num);
        }
        collectedImages.push({ id: meta.id, num, relPath: meta.relPath });
        return `[image ${num}: ${meta.relPath}]`;
      }
    : null;
  const text = values
    .map((v) => formatValueForOutput(v, sandboxExports.readScreenshotMeta, collectImage))
    .join(" ");
  try {
    sendIpc({
      type: "output",
      runId: run.runId,
      hostEpochMs: Date.now(),
      text,
      images: collectedImages,
    });
  } catch (err) {
    reportContainedError("emitOutput", err);
  }
};

const sandboxExports = bootstrapFn(
  {
    query: (fn) => queryScope.run(true, fn),
    inQuery: () => queryScope.getStore() === true,
    sendRpc(method, rawArgs, onOk, onErr) {
      const run = currentRun;
      if (!run) {
        rejectRpc(onErr, {
          origin: "host",
          name: "Error",
          message: `Cannot call tea.${method}() outside an active tea_run_code run.`,
          code: "cancelled",
        });
        return;
      }
      if (!process.connected || typeof process.send !== "function") {
        rejectRpc(onErr, {
          origin: "host",
          name: "Error",
          message: "REPL IPC channel closed",
          code: "cancelled",
        });
        return;
      }
      let encoded: unknown[];
      try {
        encoded = encodeRpcArgs(rawArgs, sandboxExports.readScreenshotMeta);
      } catch (err) {
        onErr("TypeError", safeString(err), "invalid_argument");
        return;
      }
      const rpcId = nextRpcId++;
      pendingRpc.set(rpcId, { runId: run.runId, onOk, onErr });
      try {
        sendIpc({ type: "rpc", rpcId, runId: run.runId, method, args: encoded });
      } catch (sendErr) {
        pendingRpc.delete(rpcId);
        onErr("TypeError", safeString(sendErr), "invalid_argument");
      }
    },
    emitOutput,
    emitTrace(values, stackLines) {
      if (!currentRun) return;
      const label = values
        .map((a) => formatValueForOutput(a, sandboxExports.readScreenshotMeta, null))
        .join(" ");
      emitOutput(
        [label ? label + (stackLines ? `\n${stackLines}` : "") : stackLines || "Trace"],
        false,
      );
    },
    setTimer(fn, delay, args) {
      const ownerRun = currentRun;
      if (!ownerRun) return null;
      const ms =
        typeof delay === "number" && Number.isFinite(delay)
          ? Math.min(MAX_TIMER_MS, Math.max(0, Math.trunc(delay)))
          : 0;
      const id = nextTimerId++;
      const handle = setTimeout(() => {
        ownerRun.timers.delete(id);
        if (currentRun !== ownerRun) return;
        try {
          fn(...args);
        } catch (err) {
          reportContainedError("setTimeout", err);
        }
      }, ms);
      ownerRun.timers.set(id, handle);
      return id;
    },
    clearTimer(id) {
      const run = currentRun;
      if (!run) return;
      const handle = run.timers.get(id);
      if (handle !== undefined) {
        clearTimeout(handle);
        run.timers.delete(id);
      }
    },
    parseTree(tree, platform, onErr) {
      try {
        const normalized = normalizeWorkerPlatform(platform);
        const targetPlatform = normalized === "ios" ? "ios-simulator" : normalized;
        const parsed = parseCompactTree(
          tree,
          targetPlatform ? { platform: targetPlatform } : undefined,
        );
        return {
          width: parsed.width,
          height: parsed.height,
          rotation: parsed.rotation,
          windows: parsed.windows.map((w) => ({
            ...(w.id !== undefined ? { id: w.id } : {}),
            type: w.type,
            layer: w.layer,
            bounds: w.bounds,
            focused: w.focused,
            filtered: w.filtered,
            roots: w.roots.map(serializeParsedNode),
          })),
          roots: parsed.windows.length === 0 ? parsed.roots.map(serializeParsedNode) : [],
        };
      } catch (err) {
        onErr(err instanceof Error ? err.message : safeString(err));
        return null;
      }
    },
    diffTree(base, cur, onErr) {
      try {
        return diffCompactTrees(base as DiffTreeInput, cur as DiffTreeInput);
      } catch (err) {
        onErr(err instanceof Error ? err.message : safeString(err));
        return "";
      }
    },
  },
  TEA_ALL_METHOD_NAMES,
  MATCH_MODES,
);

async function handleRun(msg: HostRunCommand): Promise<void> {
  if (currentRun !== null) {
    try {
      sendIpc({
        type: "result",
        runId: msg.runId,
        ok: false,
        error: {
          origin: "host",
          name: "Error",
          message: "REPL worker is already executing another run.",
          code: "busy",
        },
      });
    } catch (err) {
      reportContainedError("handleRun:busy", err);
    }
    return;
  }
  const runState: ActiveRunState = {
    runId: msg.runId,
    platform: normalizeWorkerPlatform(msg.platform),
    timers: new Map(),
    assignedImageNums: new Map(),
    nextImageNum: 1,
  };
  currentRun = runState;
  try {
    const fn = vm.runInContext(msg.compiledJs, context, {
      filename: "tea_run_code.js",
      displayErrors: true,
    }) as (globalObj: unknown, tea: unknown, inspect: unknown) => Promise<void>;
    await fn(sandbox, sandboxExports.teaApi, sandboxExports.inspectFn);
    sendIpc({ type: "result", runId: msg.runId, ok: true });
  } catch (err) {
    try {
      sendIpc({ type: "result", runId: msg.runId, ok: false, error: serializeError(err) });
    } catch (sendErr) {
      reportContainedError("handleRun:result", sendErr);
    }
  } finally {
    clearRunTimers(runState);
    rejectPendingForRun(runState.runId, "Run ended while RPC was pending.", "cancelled");
    if (currentRun === runState) currentRun = null;
  }
}

process.on("unhandledRejection", (reason) => reportContainedError("unhandledRejection", reason));
process.on("uncaughtException", (err) => reportContainedError("uncaughtException", err));

process.on("message", (raw: unknown) => {
  const msg = parseHostOutbound(raw);
  if (!msg) return;
  if (msg.type === "rpc_result") {
    const entry = pendingRpc.get(msg.rpcId);
    if (!entry || entry.runId !== msg.runId) return;
    pendingRpc.delete(msg.rpcId);
    if (msg.ok) {
      if (msg.imageWire && msg.value && typeof msg.value === "object") {
        entry.onOk("image", msg.value, msg.imageWire.id, msg.imageWire.relPath);
      } else if (msg.treeWire && msg.value && typeof msg.value === "object") {
        entry.onOk("tree", msg.value, msg.treeWire.platform);
      } else {
        entry.onOk("plain", msg.value);
      }
    } else {
      rejectRpc(entry.onErr, msg.error);
    }
    return;
  }
  void handleRun(msg);
});

process.on("disconnect", () => {
  clearRunTimers(currentRun);
  currentRun = null;
  rejectAllPending("REPL IPC channel disconnected", "cancelled");
  process.exit(0);
});

try {
  sendIpc({ type: "ready" });
} catch (err) {
  reportContainedError("ready", err);
}
