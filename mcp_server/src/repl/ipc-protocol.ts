/**
 * Strongly typed, runtime-validated IPC message contract between the host
 * (`ReplWorkerClient`) and the isolated compiled REPL worker (`worker-entry.ts`).
 *
 * Intentionally free of heavy runtime dependencies (no Zod / SDK imports) so
 * worker cold-start stays minimal. Both processes spawn with
 * `serialization: "advanced"` (V8 structured clone), preserving `undefined`,
 * `Uint8Array`, `NaN`/`Infinity`, etc. natively across the IPC channel.
 */

export type WorkerPlatform = "android" | "ios-simulator" | "ios-device" | "ios";

export interface SerializedWorkerError {
  origin: "host" | "rpc" | "action_rejected" | "script";
  name: string;
  message: string;
  code?: string;
}

export interface WorkerImageRef {
  id: string;
  num: number;
  relPath: string;
}

interface WorkerImageWire {
  id: string;
  relPath: string;
}

interface WorkerTreeWire {
  platform: WorkerPlatform;
}

interface WorkerReadyMessage {
  type: "ready";
}

export interface WorkerRpcRequest {
  type: "rpc";
  rpcId: number;
  runId: number;
  method: string;
  args: unknown[];
}

export interface WorkerOutputMessage {
  type: "output";
  runId: number;
  hostEpochMs: number;
  text: string;
  images?: WorkerImageRef[];
}

export interface WorkerRunResult {
  type: "result";
  runId: number;
  ok: boolean;
  error?: SerializedWorkerError;
}

export type WorkerInbound =
  WorkerReadyMessage | WorkerRpcRequest | WorkerOutputMessage | WorkerRunResult;

export interface HostRunCommand {
  type: "run";
  runId: number;
  compiledJs: string;
  platform: WorkerPlatform | null;
}

interface HostRpcSuccess {
  type: "rpc_result";
  rpcId: number;
  runId: number;
  ok: true;
  value?: unknown;
  imageWire?: WorkerImageWire;
  treeWire?: WorkerTreeWire;
}

interface HostRpcFailure {
  type: "rpc_result";
  rpcId: number;
  runId: number;
  ok: false;
  error: SerializedWorkerError;
}

export type HostOutbound = HostRunCommand | HostRpcSuccess | HostRpcFailure;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function normalizeWorkerPlatform(raw: unknown): WorkerPlatform | null {
  if (raw === "android" || raw === "ios-simulator" || raw === "ios-device" || raw === "ios") {
    return raw;
  }
  return null;
}

function parseSerializedError(raw: unknown): SerializedWorkerError | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.name !== "string" || typeof raw.message !== "string") return null;
  if (raw.code !== undefined && typeof raw.code !== "string") return null;
  const origin = raw.origin;
  if (origin !== "host" && origin !== "rpc" && origin !== "action_rejected" && origin !== "script")
    return null;
  return {
    origin,
    name: raw.name,
    message: raw.message,
    ...(raw.code !== undefined ? { code: raw.code } : {}),
  };
}

function parseImageRef(raw: unknown): WorkerImageRef | null {
  if (!isRecord(raw)) return null;
  if (
    typeof raw.id !== "string" ||
    typeof raw.num !== "number" ||
    !Number.isFinite(raw.num) ||
    typeof raw.relPath !== "string"
  ) {
    return null;
  }
  return { id: raw.id, num: raw.num, relPath: raw.relPath };
}

function parseImageWire(raw: unknown): WorkerImageWire | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.id !== "string" || typeof raw.relPath !== "string") return null;
  return { id: raw.id, relPath: raw.relPath };
}

function parseTreeWire(raw: unknown): WorkerTreeWire | null {
  if (!isRecord(raw)) return null;
  const platform = normalizeWorkerPlatform(raw.platform);
  if (!platform) return null;
  return { platform };
}

export function parseWorkerInbound(raw: unknown): WorkerInbound | null {
  if (!isRecord(raw) || typeof raw.type !== "string") return null;

  switch (raw.type) {
    case "ready":
      return { type: "ready" };

    case "rpc": {
      if (
        !isNonNegativeSafeInt(raw.rpcId) ||
        !isNonNegativeSafeInt(raw.runId) ||
        typeof raw.method !== "string" ||
        raw.method.length === 0 ||
        !Array.isArray(raw.args)
      ) {
        return null;
      }
      return {
        type: "rpc",
        rpcId: raw.rpcId,
        runId: raw.runId,
        method: raw.method,
        args: raw.args,
      };
    }

    case "output": {
      if (
        !isNonNegativeSafeInt(raw.runId) ||
        typeof raw.hostEpochMs !== "number" ||
        !Number.isFinite(raw.hostEpochMs) ||
        typeof raw.text !== "string"
      ) {
        return null;
      }
      let images: WorkerImageRef[] | undefined;
      if (raw.images !== undefined) {
        if (!Array.isArray(raw.images)) return null;
        images = [];
        for (const item of raw.images) {
          const parsed = parseImageRef(item);
          if (parsed) images.push(parsed);
        }
      }
      return {
        type: "output",
        runId: raw.runId,
        hostEpochMs: raw.hostEpochMs,
        text: raw.text,
        ...(images !== undefined ? { images } : {}),
      };
    }

    case "result": {
      if (!isNonNegativeSafeInt(raw.runId) || typeof raw.ok !== "boolean") {
        return null;
      }
      let error: SerializedWorkerError | undefined;
      if (raw.error !== undefined) {
        const parsed = parseSerializedError(raw.error);
        if (!parsed) return null;
        error = parsed;
      }
      return {
        type: "result",
        runId: raw.runId,
        ok: raw.ok,
        ...(error !== undefined ? { error } : {}),
      };
    }

    default:
      return null;
  }
}

export function parseHostOutbound(raw: unknown): HostOutbound | null {
  if (!isRecord(raw) || typeof raw.type !== "string") return null;

  switch (raw.type) {
    case "run": {
      if (!isNonNegativeSafeInt(raw.runId) || typeof raw.compiledJs !== "string") {
        return null;
      }
      return {
        type: "run",
        runId: raw.runId,
        compiledJs: raw.compiledJs,
        platform: normalizeWorkerPlatform(raw.platform),
      };
    }

    case "rpc_result": {
      if (
        !isNonNegativeSafeInt(raw.rpcId) ||
        !isNonNegativeSafeInt(raw.runId) ||
        typeof raw.ok !== "boolean"
      ) {
        return null;
      }
      if (raw.ok) {
        let imageWire: WorkerImageWire | undefined;
        if (raw.imageWire !== undefined) {
          const parsed = parseImageWire(raw.imageWire);
          if (!parsed) return null;
          imageWire = parsed;
        }
        let treeWire: WorkerTreeWire | undefined;
        if (raw.treeWire !== undefined) {
          const parsed = parseTreeWire(raw.treeWire);
          if (!parsed) return null;
          treeWire = parsed;
        }
        return {
          type: "rpc_result",
          rpcId: raw.rpcId,
          runId: raw.runId,
          ok: true,
          value: raw.value,
          ...(imageWire !== undefined ? { imageWire } : {}),
          ...(treeWire !== undefined ? { treeWire } : {}),
        };
      }
      const error = parseSerializedError(raw.error);
      if (!error) return null;
      return {
        type: "rpc_result",
        rpcId: raw.rpcId,
        runId: raw.runId,
        ok: false,
        error,
      };
    }

    default:
      return null;
  }
}
