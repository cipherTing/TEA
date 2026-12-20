import type { ChildProcess } from "node:child_process";
import { isAbortLikeError, raceWithAbort } from "../abort.js";
import { DeviceError } from "../device/types.js";
import { KernelRunScope, TeaKernel } from "../kernel.js";
import type { ToolCallResult } from "../reply.js";
import type { TeaServer } from "../server.js";
import { formatDurationSec } from "../timeline.js";
import {
  StreamedOutputRecord,
  buildRunResponse,
  cancelledRunResult,
  formatErrorWithCode,
  formatSystemReminder,
  formatWorkerError,
} from "./response-builder.js";
import { TranspileError, transpileUserCode } from "./transpile.js";
import {
  ReplWorkerClient,
  WorkerImageRef,
  WorkerRunResult,
} from "./worker-client.js";

export { formatSystemReminder } from "./response-builder.js";

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;

export interface RunCodeRequest {
  code: string;
  description: string;
  timeoutMs?: number;
}

export class ReplManager {
  private readonly server: TeaServer;
  private readonly kernel: TeaKernel;
  private readonly worker: ReplWorkerClient;
  private nextRunId = 1;
  private nextTraceRunCodeId = 1;
  private runChain: Promise<unknown> = Promise.resolve();
  private stateClearedSinceLastRun = false;
  private resetGeneration = 0;
  private resetting: Promise<{ hadActiveWorker: boolean }> | null = null;

  private activeRun: {
    runId: number;
    child: ChildProcess;
    scope: KernelRunScope;
    outputs: StreamedOutputRecord[];
    resolve: (res: WorkerRunResult) => void;
    reject: (err: Error, cancelled?: boolean) => void;
  } | null = null;

  constructor(server: TeaServer, kernel: TeaKernel) {
    this.server = server;
    this.kernel = kernel;
    this.worker = new ReplWorkerClient(kernel, {
      onOutput: (child, msg) => {
        if (this.activeRun && this.activeRun.child === child && this.activeRun.runId === msg.runId) {
          const images = Array.isArray(msg.images)
            ? msg.images.filter(
                (item): item is WorkerImageRef =>
                  Boolean(item) &&
                  typeof item.id === "string" &&
                  typeof item.num === "number" &&
                  typeof item.relPath === "string",
              )
            : [];
          this.activeRun.outputs.push({
            hostEpochMs: msg.hostEpochMs,
            orderSeq: this.activeRun.scope.allocateOrderSeq(),
            text: msg.text,
            images,
          });
        }
      },
      onResult: (child, msg) => {
        if (this.activeRun && this.activeRun.child === child && this.activeRun.runId === msg.runId) {
          const pending = this.activeRun;
          this.activeRun = null;
          pending.resolve(msg);
        }
      },
      onUnexpectedExit: (child, reason) => {
        if (this.activeRun && this.activeRun.child === child) {
          const pending = this.activeRun;
          this.activeRun = null;
          pending.reject(new Error(reason));
        } else if (!this.resetting) {
          this.stateClearedSinceLastRun = true;
        }
      },
      onError: (child, err) => {
        if (this.activeRun && this.activeRun.child === child) {
          const pending = this.activeRun;
          this.activeRun = null;
          pending.reject(err);
        }
      },
    });
  }

  async runCode(req: RunCodeRequest, signal?: AbortSignal): Promise<ToolCallResult> {
    if (signal?.aborted) {
      return cancelledRunResult(
        `tea_run_code cancelled before execution started (${req.description}).`,
      );
    }
    let startedExecution = false;
    const run = this.runChain.then(
      () => {
        startedExecution = true;
        return this.executeSerialized(req, signal);
      },
      () => {
        startedExecution = true;
        return this.executeSerialized(req, signal);
      },
    );
    this.runChain = run.catch(() => {});
    if (!signal) return run;

    return new Promise<ToolCallResult>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        signal.removeEventListener("abort", onQueuedAbort);
      };
      const onQueuedAbort = () => {
        if (settled || startedExecution) return;
        settled = true;
        cleanup();
        resolve(
          cancelledRunResult(
            `tea_run_code cancelled while queued (${req.description}).`,
          ),
        );
      };
      signal.addEventListener("abort", onQueuedAbort, { once: true });
      run.then(
        (res) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(res);
        },
        (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        },
      );
    });
  }

  async reset(signal?: AbortSignal): Promise<{ hadActiveWorker: boolean }> {
    if (this.resetting) {
      return raceWithAbort(this.resetting, signal, () =>
        DeviceError.timeout("REPL reset cancelled while waiting for an active reset."),
      );
    }
    this.resetGeneration += 1;
    const op = (async (): Promise<{ hadActiveWorker: boolean }> => {
      const hadWorker = this.worker.hasActiveChild();
      if (this.activeRun) {
        const abortErr = DeviceError.timeout("REPL execution was aborted by REPL reset.");
        this.activeRun.scope.abort(abortErr);
        const pending = this.activeRun;
        this.activeRun = null;
        pending.reject(abortErr, true);
      }

      const cleanupErrors: unknown[] = [];
      try {
        await this.worker.killWorker();
      } catch (err) {
        cleanupErrors.push(err);
      }

      const session = this.server.sessions.getActive();
      if (session && !session.closed) {
        try {
          await session.serialize(async () => {}, signal);
        } catch (err) {
          if (!session.closed) {
            cleanupErrors.push(err);
          }
        }
      }

      this.stateClearedSinceLastRun = false;
      if (cleanupErrors.length === 1) {
        throw cleanupErrors[0];
      }
      if (cleanupErrors.length > 1) {
        throw new AggregateError(cleanupErrors, "REPL reset encountered multiple cleanup failures.");
      }
      return { hadActiveWorker: hadWorker };
    })().finally(() => {
      if (this.resetting === op) {
        this.resetting = null;
      }
    });

    this.resetting = op;
    return op;
  }

  async dispose(): Promise<void> {
    this.resetGeneration += 1;
    if (this.activeRun) {
      const abortErr = DeviceError.timeout("REPL shut down.");
      this.activeRun.scope.abort(abortErr);
      const pending = this.activeRun;
      this.activeRun = null;
      pending.reject(abortErr, true);
    }
    await this.worker.killWorker();
  }

  private async waitForResetGate(description: string, signal?: AbortSignal): Promise<void> {
    while (this.resetting) {
      await raceWithAbort(
        this.resetting.catch(() => {}),
        signal,
        () =>
          DeviceError.timeout(
            `tea_run_code cancelled while waiting for REPL reset (${description}).`,
          ),
      );
    }
  }

  private async executeSerialized(
    req: RunCodeRequest,
    signal?: AbortSignal,
  ): Promise<ToolCallResult> {
    try {
      await this.waitForResetGate(req.description, signal);
    } catch (err) {
      return cancelledRunResult(err instanceof Error ? err.message : String(err));
    }
    if (signal?.aborted) {
      return cancelledRunResult(
        `tea_run_code cancelled before execution started (${req.description}).`,
      );
    }

    const startedAt = Date.now();
    const timeoutMs = Math.min(
      MAX_TIMEOUT_MS,
      Math.max(100, Math.round(req.timeoutMs ?? DEFAULT_TIMEOUT_MS)),
    );
    const priorStateCleared = this.stateClearedSinceLastRun;
    this.stateClearedSinceLastRun = false;

    const sessionAtStart = this.server.sessions.getActive();
    const traceSession = sessionAtStart && !sessionAtStart.closed ? sessionAtStart : null;
    const traceRunCodeId = traceSession ? this.nextTraceRunCodeId++ : null;
    if (traceSession && traceRunCodeId !== null) {
      traceSession.runDir.appendTrace({
        type: "run_code_start",
        run_code_id: traceRunCodeId,
        description: req.description,
        timeout_ms: timeoutMs,
        code: req.code,
      });
    }

    let compiledJs: string;
    try {
      compiledJs = transpileUserCode(req.code);
    } catch (err) {
      const msg = err instanceof TranspileError || err instanceof Error ? err.message : String(err);
      const durationMs = Date.now() - startedAt;
      const reminders = priorStateCleared
        ? ["Prior REPL runtime state had been cleared; previously declared bindings no longer exist."]
        : [];
      if (traceSession && traceRunCodeId !== null) {
        traceSession.runDir.appendTrace({
          type: "run_code_end",
          run_code_id: traceRunCodeId,
          ok: false,
          duration_ms: durationMs,
          repl_state: priorStateCleared ? "cleared" : "preserved",
          ...(reminders.length > 0 ? { reminders } : {}),
          error: msg,
        });
      }
      const header = `status: error (${formatDurationSec(durationMs)})\nerror: ${msg}`;
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: reminders.length > 0 ? `${header}\n\n${formatSystemReminder(reminders)}` : header,
          },
        ],
      };
    }

    const myGen = this.resetGeneration;
    const scope = this.kernel.beginRun(traceRunCodeId, signal, Date.now() + timeoutMs);
    const streamedOutputs: StreamedOutputRecord[] = [];
    let replState: "preserved" | "cleared" = "preserved";
    let cancelled = false;
    let timedOut = false;
    let startedChild: ChildProcess | undefined;

    try {
      const child = await raceWithAbort(this.worker.ensureWorker(), signal, () =>
        DeviceError.timeout(
          `tea_run_code cancelled while starting REPL worker (${req.description}).`,
        ),
      );
      startedChild = child;
      const abortPreDispatch = async (err: Error, markCleared: boolean): Promise<never> => {
        cancelled = true;
        replState = "cleared";
        if (markCleared && this.resetGeneration === myGen) {
          this.stateClearedSinceLastRun = true;
        }
        scope.abort(err);
        await this.worker.killWorker(child);
        throw err;
      };
      if (this.resetGeneration !== myGen || this.resetting !== null) {
        await abortPreDispatch(
          DeviceError.timeout(`REPL execution was aborted by REPL reset (${req.description}).`),
          false,
        );
      }
      if (signal?.aborted) {
        await abortPreDispatch(
          DeviceError.timeout(
            `tea_run_code cancelled (${req.description}); worker terminated and REPL state cleared.`,
          ),
          true,
        );
      }

      const runId = this.nextRunId++;
      const result = await new Promise<WorkerRunResult>((resolve, reject) => {
        let settled = false;
        const cleanupWaiters = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onCancel);
        };
        const settleResolve = (res: WorkerRunResult) => {
          if (settled) return;
          settled = true;
          cleanupWaiters();
          resolve(res);
        };
        const settleReject = (err: Error, wasCancelled = false) => {
          if (settled) return;
          settled = true;
          cleanupWaiters();
          if (wasCancelled) cancelled = true;
          replState = "cleared";
          reject(err);
        };
        const abortActiveWorker = (err: Error, wasCancelled: boolean) => {
          replState = "cleared";
          if (wasCancelled && this.resetGeneration === myGen) {
            this.stateClearedSinceLastRun = true;
          }
          scope.abort(err);
          if (this.activeRun && this.activeRun.runId === runId) {
            this.activeRun = null;
          }
          void this.worker.killWorker(child).finally(() => {
            settleReject(err, wasCancelled);
          });
        };
        const onCancel = () => {
          cancelled = true;
          abortActiveWorker(
            DeviceError.timeout(
              `tea_run_code cancelled (${req.description}); worker terminated and REPL state cleared.`,
            ),
            true,
          );
        };
        scope.runDeadlineHostMs = Date.now() + timeoutMs;
        const timer = setTimeout(() => {
          timedOut = true;
          abortActiveWorker(
            DeviceError.timeout(
              `tea_run_code timed out after ${timeoutMs}ms (${req.description}); worker terminated and REPL state cleared.`,
            ),
            false,
          );
        }, timeoutMs);

        if (signal?.aborted) {
          onCancel();
          return;
        }
        signal?.addEventListener("abort", onCancel, { once: true });

        this.activeRun = {
          runId,
          child,
          scope,
          outputs: streamedOutputs,
          resolve: settleResolve,
          reject: settleReject,
        };

        const handleSendFailure = (sendErr: unknown) => {
          const err =
            sendErr instanceof Error
              ? sendErr
              : new Error(`Failed to dispatch run to REPL worker: ${String(sendErr)}`);
          abortActiveWorker(err, false);
        };
        if (!child.connected) {
          handleSendFailure(new Error("REPL worker IPC channel is not connected."));
          return;
        }
        try {
          child.send(
            { type: "run", runId, compiledJs, platform: traceSession?.platform ?? null },
            (sendErr) => {
              if (sendErr) handleSendFailure(sendErr);
            },
          );
        } catch (sendErr) {
          handleSendFailure(sendErr);
        }
      });

      await this.kernel.finalizeRun(scope);
      const formattedErr =
        !result.ok && result.error ? formatWorkerError(result.error) : undefined;
      return await buildRunResponse({
        server: this.server,
        ok: result.ok,
        formattedError: formattedErr,
        scope,
        outputs: streamedOutputs,
        replState,
        priorStateCleared,
        startedAt,
        traceSession,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isCancelled = cancelled || Boolean(signal?.aborted) || isAbortLikeError(err);
      if (isCancelled) {
        replState = "cleared";
        if (this.resetGeneration === myGen) {
          this.stateClearedSinceLastRun = true;
        }
        if (startedChild) {
          await this.worker.killWorker(startedChild);
        } else if (this.resetGeneration === myGen) {
          await this.worker.killWorker();
        }
      } else if (this.stateClearedSinceLastRun) {
        replState = "cleared";
      }
      const code =
        err && typeof err === "object" && "code" in err && typeof err.code === "string"
          ? err.code
          : isCancelled || timedOut
            ? "timeout"
            : undefined;
      const formattedErr = formatErrorWithCode(msg, code);
      const isTimedOut = !isCancelled && timedOut;
      this.kernel.flushInFlightAsAborted(scope, code ?? "timeout", formattedErr);
      await this.kernel
        .finalizeRun(scope, { timedOut: isTimedOut, cancelled: isCancelled })
        .catch(() => {});
      return await buildRunResponse({
        server: this.server,
        ok: false,
        formattedError: formattedErr,
        scope,
        outputs: streamedOutputs,
        replState,
        priorStateCleared,
        startedAt,
        traceSession,
      });
    } finally {
      this.kernel.endRun(scope);
    }
  }
}
