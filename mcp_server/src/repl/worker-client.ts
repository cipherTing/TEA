import { type ChildProcess, spawn } from "node:child_process";
import { TeaError } from "../errors.js";
import { readUiTreeWireMeta } from "../kernel.js";
import { isScreenshotHandleValue } from "../vision.js";
import {
  type HostOutbound,
  type HostRunCommand,
  normalizeWorkerPlatform,
  parseWorkerInbound,
  type WorkerImageRef,
  type WorkerOutputMessage,
  type WorkerRpcRequest,
  type WorkerRunResult,
} from "./ipc-protocol.js";
import { WORKER_ENTRY_PATH } from "./worker-source.js";

export type { WorkerImageRef, WorkerRpcRequest, WorkerRunResult };

const MAX_STDERR_CHARS = 2000;
const KILL_WAIT_TIMEOUT_MS = 500;

export interface ReplKernelPort {
  invoke(method: string, args: readonly unknown[]): Promise<unknown>;
}

export interface WorkerClientHooks {
  isActiveRun: (child: ChildProcess, runId: number) => boolean;
  onOutput: (child: ChildProcess, msg: WorkerOutputMessage) => void;
  onResult: (child: ChildProcess, msg: WorkerRunResult) => void;
  onUnexpectedExit: (child: ChildProcess, reason: string) => void;
  onError: (child: ChildProcess, err: Error) => void;
}

export class ReplWorkerClient {
  private readonly kernel: ReplKernelPort;
  private readonly hooks: WorkerClientHooks;
  private child: ChildProcess | null = null;
  private childReady: Promise<void> | null = null;
  private readonly stderrTails = new WeakMap<ChildProcess, string>();
  private readonly intentionalKills = new WeakSet<ChildProcess>();

  constructor(kernel: ReplKernelPort, hooks: WorkerClientHooks) {
    this.kernel = kernel;
    this.hooks = hooks;
  }

  hasActiveChild(): boolean {
    return this.child !== null;
  }

  async ensureWorker(): Promise<ChildProcess> {
    const existing = this.child;
    if (existing?.connected && !existing.killed) {
      const ready = this.childReady;
      if (ready !== null) await ready;
      if (this.child === existing && existing.connected && !existing.killed) {
        return existing;
      }
    }

    const child = spawn(
      process.execPath,
      ["--no-warnings=ExperimentalWarning", WORKER_ENTRY_PATH],
      {
        stdio: ["ignore", "ignore", "pipe", "ipc"],
        env: {},
        serialization: "advanced",
      },
    );

    let markReady!: () => void;
    let failReady!: (err: Error) => void;
    const readyPromise = new Promise<void>((res, rej) => {
      markReady = res;
      failReady = rej;
    });

    this.child = child;
    this.childReady = readyPromise;
    this.stderrTails.set(child, "");

    child.stderr?.on("data", (chunk: Buffer) => {
      const prev = this.stderrTails.get(child) ?? "";
      this.stderrTails.set(child, (prev + chunk.toString("utf8")).slice(-MAX_STDERR_CHARS));
    });

    child.on("message", (raw: unknown) => {
      const msg = parseWorkerInbound(raw);
      if (!msg) return;
      if (msg.type === "ready") {
        markReady();
        return;
      }
      if (msg.type === "rpc") {
        void this.handleRpc(child, msg);
        return;
      }
      if (msg.type === "output") {
        this.hooks.onOutput(child, msg);
        return;
      }
      this.hooks.onResult(child, msg);
    });

    child.on("exit", (code, signal) => {
      if (this.child === child) {
        this.child = null;
        this.childReady = null;
      }
      const detail = (this.stderrTails.get(child) ?? "").trim();
      const reason = `REPL worker exited (code=${code ?? "null"}, signal=${signal ?? "null"})${detail ? `: ${detail}` : ""}`;
      failReady(new Error(reason));
      if (!this.intentionalKills.has(child)) {
        this.hooks.onUnexpectedExit(child, reason);
      }
    });

    child.on("error", (err) => {
      if (this.child === child) {
        this.child = null;
        this.childReady = null;
      }
      failReady(err);
      this.hooks.onError(child, err);
    });

    await readyPromise;
    return child;
  }

  sendRun(child: ChildProcess, command: HostRunCommand, onSendError: (err: Error) => void): void {
    if (!child.connected) {
      onSendError(new Error("REPL worker IPC channel is not connected."));
      return;
    }
    try {
      child.send(command, (sendErr) => {
        if (sendErr) {
          onSendError(sendErr);
        }
      });
    } catch (sendErr) {
      onSendError(
        sendErr instanceof Error
          ? sendErr
          : new Error(`Failed to dispatch run to REPL worker: ${String(sendErr)}`),
      );
    }
  }

  async killWorker(expectedChild?: ChildProcess): Promise<void> {
    if (expectedChild && this.child !== expectedChild) {
      return;
    }
    const child = this.child;
    this.child = null;
    this.childReady = null;
    if (!child) return;

    this.intentionalKills.add(child);
    if (child.exitCode !== null || child.signalCode !== null) {
      return;
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const done = (): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        child.removeListener("exit", done);
        resolve();
      };
      child.once("exit", done);
      timer = setTimeout(done, KILL_WAIT_TIMEOUT_MS);
      timer.unref();
      try {
        child.kill("SIGKILL");
      } catch {
        done();
      }
    });
  }

  private sendToChild(child: ChildProcess, msg: HostOutbound): void {
    if (!child.connected) return;
    const reportSendFailure = (err: unknown): void => {
      if (this.child !== child || this.intentionalKills.has(child)) return;
      const normalized =
        err instanceof Error ? err : new Error(`REPL IPC send failed: ${String(err)}`);
      this.hooks.onError(child, normalized);
    };
    try {
      child.send(msg, (sendErr) => {
        if (sendErr) {
          reportSendFailure(sendErr);
        }
      });
    } catch (sendErr) {
      reportSendFailure(sendErr);
    }
  }

  private async handleRpc(child: ChildProcess, req: WorkerRpcRequest): Promise<void> {
    if (this.child !== child || !this.hooks.isActiveRun(child, req.runId)) {
      this.sendToChild(child, {
        type: "rpc_result",
        rpcId: req.rpcId,
        runId: req.runId,
        ok: false,
        error: {
          origin: "host",
          name: "Error",
          message: "Stale RPC ignored: originating run is no longer active.",
          code: "cancelled",
        },
      });
      return;
    }

    try {
      const value = await this.kernel.invoke(req.method, req.args);
      if (this.child !== child) return;
      if (isScreenshotHandleValue(value)) {
        const { __teaImageId, __teaRelPath, ...publicFields } = value;
        this.sendToChild(child, {
          type: "rpc_result",
          rpcId: req.rpcId,
          runId: req.runId,
          ok: true,
          value: publicFields,
          imageWire: {
            id: __teaImageId,
            relPath: __teaRelPath ?? publicFields.savedPath ?? "",
          },
        });
        return;
      }
      const treeMeta = readUiTreeWireMeta(value);
      const normalizedPlatform = treeMeta ? normalizeWorkerPlatform(treeMeta.platform) : null;
      if (normalizedPlatform) {
        this.sendToChild(child, {
          type: "rpc_result",
          rpcId: req.rpcId,
          runId: req.runId,
          ok: true,
          value,
          treeWire: { platform: normalizedPlatform },
        });
        return;
      }
      this.sendToChild(child, {
        type: "rpc_result",
        rpcId: req.rpcId,
        runId: req.runId,
        ok: true,
        value,
      });
    } catch (err) {
      if (this.child !== child) return;
      const cause = err instanceof TeaError ? err : err instanceof Error ? err.cause : undefined;
      const origin =
        cause instanceof TeaError && cause.kind === "action_rejected"
          ? "action_rejected"
          : cause instanceof TeaError && cause.kind === "command"
            ? "host"
            : "rpc";
      const code =
        err && typeof err === "object" && "code" in err && typeof err.code === "string"
          ? err.code
          : undefined;
      this.sendToChild(child, {
        type: "rpc_result",
        rpcId: req.rpcId,
        runId: req.runId,
        ok: false,
        error: {
          origin,
          name: err instanceof Error ? err.name : "Error",
          message: err instanceof Error ? err.message : String(err),
          ...(code !== undefined ? { code } : {}),
        },
      });
    }
  }
}
