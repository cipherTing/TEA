import { ChildProcess, spawn } from "node:child_process";
import { readUiTreeWireMeta, type TeaKernel } from "../kernel.js";
import { isScreenshotHandleValue } from "../vision.js";
import { WORKER_SOURCE } from "./worker-source.js";

const MAX_STDERR_CHARS = 2000;

export interface WorkerRpcRequest {
  type: "rpc";
  rpcId: number;
  method: string;
  args: unknown[];
}

export interface WorkerImageRef {
  id: string;
  num: number;
  relPath: string;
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
  error?: {
    name: string;
    message: string;
    code?: string;
  };
}

export type WorkerInbound =
  | { type: "ready" }
  | WorkerRpcRequest
  | WorkerOutputMessage
  | WorkerRunResult;

export interface WorkerClientHooks {
  onOutput: (child: ChildProcess, msg: WorkerOutputMessage) => void;
  onResult: (child: ChildProcess, msg: WorkerRunResult) => void;
  onUnexpectedExit: (child: ChildProcess, reason: string) => void;
  onError: (child: ChildProcess, err: Error) => void;
}

export class ReplWorkerClient {
  private readonly kernel: TeaKernel;
  private readonly hooks: WorkerClientHooks;
  private child: ChildProcess | null = null;
  private childReady: Promise<void> | null = null;
  private stderrTail = "";
  private readonly intentionalKills = new WeakSet<ChildProcess>();

  constructor(kernel: TeaKernel, hooks: WorkerClientHooks) {
    this.kernel = kernel;
    this.hooks = hooks;
  }

  hasActiveChild(): boolean {
    return this.child !== null;
  }

  async ensureWorker(): Promise<ChildProcess> {
    if (this.child && this.child.connected && !this.child.killed) {
      if (this.childReady) await this.childReady;
      return this.child;
    }

    this.stderrTail = "";
    const child = spawn(
      process.execPath,
      ["--no-warnings=ExperimentalWarning", "-e", WORKER_SOURCE],
      {
        stdio: ["ignore", "ignore", "pipe", "ipc"],
        env: {},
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

    child.stderr?.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(
        -MAX_STDERR_CHARS,
      );
    });

    child.on("message", (raw: unknown) => {
      const msg = raw as WorkerInbound;
      if (!msg || typeof msg !== "object") return;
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
      if (msg.type === "result") {
        this.hooks.onResult(child, msg);
      }
    });

    child.on("exit", (code, signal) => {
      const wasCurrent = this.child === child;
      if (wasCurrent) {
        this.child = null;
        this.childReady = null;
      }
      const detail = this.stderrTail.trim();
      const reason = `REPL worker exited (code=${code ?? "null"}, signal=${signal ?? "null"})${detail ? `: ${detail}` : ""}`;
      failReady(new Error(reason));
      if (!this.intentionalKills.has(child)) {
        this.hooks.onUnexpectedExit(child, reason);
      }
    });

    child.on("error", (err) => {
      failReady(err);
      this.hooks.onError(child, err);
    });

    await readyPromise;
    return child;
  }

  async killWorker(expectedChild?: ChildProcess): Promise<void> {
    if (expectedChild && this.child !== expectedChild) {
      return;
    }
    const child = this.child;
    this.child = null;
    this.childReady = null;
    if (!child) return;

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      child.once("exit", done);
      this.intentionalKills.add(child);
      try {
        child.kill("SIGKILL");
      } catch {
        done();
      }
      setTimeout(done, 500).unref();
    });
  }

  private async handleRpc(child: ChildProcess, req: WorkerRpcRequest): Promise<void> {
    try {
      const value = await this.kernel.invoke(req.method, req.args);
      if (child.connected) {
        try {
          if (isScreenshotHandleValue(value)) {
            const { __teaImageId, __teaRelPath, ...publicFields } = value;
            child.send(
              {
                type: "rpc_result",
                rpcId: req.rpcId,
                ok: true,
                value: publicFields,
                imageWire: {
                  id: __teaImageId,
                  relPath: __teaRelPath ?? publicFields.savedPath ?? "",
                },
              },
              () => {},
            );
          } else {
            const treeMeta = readUiTreeWireMeta(value);
            if (treeMeta) {
              child.send(
                {
                  type: "rpc_result",
                  rpcId: req.rpcId,
                  ok: true,
                  value,
                  treeWire: treeMeta,
                },
                () => {},
              );
            } else {
              child.send(
                {
                  type: "rpc_result",
                  rpcId: req.rpcId,
                  ok: true,
                  value,
                },
                () => {},
              );
            }
          }
        } catch {
          // Ignore synchronous send errors if worker disconnected concurrently
        }
      }
    } catch (err) {
      const code =
        err && typeof err === "object" && "code" in err && typeof err.code === "string"
          ? err.code
          : undefined;
      if (child.connected) {
        try {
          child.send(
            {
              type: "rpc_result",
              rpcId: req.rpcId,
              ok: false,
              error: {
                name: err instanceof Error ? err.name : "Error",
                message: err instanceof Error ? err.message : String(err),
                ...(code ? { code } : {}),
              },
            },
            () => {},
          );
        } catch {
          // Ignore synchronous send errors if worker disconnected concurrently
        }
      }
    }
  }
}
