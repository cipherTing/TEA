import type { ChildProcess } from "node:child_process";
import { isAbortLikeError, raceWithAbort } from "../abort.js";
import { TeaError } from "../errors.js";
import type { KernelRunScope, TeaKernel } from "../kernel.js";
import type { ToolCallResult } from "../reply.js";
import type { SessionManager } from "../session.js";
import { normalizeWorkerPlatform } from "./ipc-protocol.js";
import {
  buildRunResponse,
  buildTranspileErrorResult,
  cancelledRunResult,
  formatErrorWithCode,
  normalizeRunTimeoutMs,
  raceQueuedRun,
  resolveRunErrorCode,
  type StreamedOutputRecord,
} from "./response-builder.js";
import { TranspileError, transpileUserCodeAsync } from "./transpile.js";
import { ReplWorkerClient, type WorkerImageRef, type WorkerRunResult } from "./worker-client.js";

export { formatSystemReminder } from "./response-builder.js";

export interface RunCodeRequest {
  code: string;
  description: string;
  timeoutMs?: number;
}

type ReplHostPort = { sessions: Pick<SessionManager, "getActive" | "transitioning"> };
type ReplManagerKernelPort = Pick<
  TeaKernel,
  "invoke" | "beginRun" | "endRun" | "finalizeRun" | "flushInFlightAsAborted"
>;

interface ActiveRunEntry {
  runId: number;
  child: ChildProcess;
  scope: KernelRunScope;
  outputs: StreamedOutputRecord[];
  resolve: (res: WorkerRunResult) => void;
  reject: (err: Error, cancelled?: boolean) => void;
}

type ReplManagerState =
  | { kind: "idle" }
  | ({ kind: "running" } & ActiveRunEntry)
  | { kind: "aborting"; reason: Error; cleanup: Promise<void> }
  | { kind: "resetting"; promise: Promise<{ hadActiveWorker: boolean }> }
  | { kind: "disposed" };

export class ReplManager {
  private readonly host: ReplHostPort;
  private readonly kernel: ReplManagerKernelPort;
  private readonly worker: ReplWorkerClient;
  private nextRunId = 1;
  private nextTraceRunCodeId = 1;
  private runChain: Promise<unknown> = Promise.resolve();
  private stateClearedSinceLastRun = false;
  private resetGeneration = 0;
  private state: ReplManagerState = { kind: "idle" };

  constructor(host: ReplHostPort, kernel: ReplManagerKernelPort) {
    this.host = host;
    this.kernel = kernel;
    const isActive = (child: ChildProcess, runId: number): boolean =>
      this.state.kind === "running" && this.state.child === child && this.state.runId === runId;
    this.worker = new ReplWorkerClient(kernel, {
      isActiveRun: isActive,
      onOutput: (child, msg) => {
        if (this.state.kind !== "running" || !isActive(child, msg.runId)) return;
        const images: WorkerImageRef[] = Array.isArray(msg.images) ? msg.images : [];
        this.state.outputs.push({
          hostEpochMs: msg.hostEpochMs,
          orderSeq: this.state.scope.allocateOrderSeq(),
          text: msg.text,
          images,
        });
      },
      onResult: (child, msg) => {
        if (this.state.kind !== "running" || !isActive(child, msg.runId)) return;
        const pending = this.state;
        this.state = { kind: "idle" };
        pending.resolve(msg);
      },
      onUnexpectedExit: (child, reason) => {
        if (this.state.kind === "running" && this.state.child === child) {
          const pending = this.state;
          const err = new Error(reason);
          pending.scope.abort(err);
          this.state = { kind: "idle" };
          pending.reject(err);
        } else if (this.state.kind === "idle") {
          this.stateClearedSinceLastRun = true;
        }
      },
      onError: (child, err) => {
        if (this.state.kind === "running" && this.state.child === child) {
          const pending = this.state;
          pending.scope.abort(err);
          this.state = { kind: "idle" };
          pending.reject(err);
        }
      },
    });
  }

  private isDisposed(): boolean {
    return this.state.kind === "disposed";
  }

  async interruptActiveRun(signal?: AbortSignal): Promise<void> {
    // Keep idle bindings until landing succeeds. A cancelled landing can resume them.
    if (this.state.kind === "running") await this.reset(signal);
  }

  private changingSession(): boolean {
    return !!this.host.sessions.transitioning || this.state.kind === "resetting";
  }

  async runCode(req: RunCodeRequest, signal?: AbortSignal): Promise<ToolCallResult> {
    if (this.changingSession())
      return cancelledRunResult(
        "Session transition in progress. Wait for preflight or landing to finish.",
      );
    const generation = this.resetGeneration;
    const owner = this.host.sessions.getActive();
    const current = () =>
      generation === this.resetGeneration &&
      owner === this.host.sessions.getActive() &&
      !this.changingSession();
    if (this.isDisposed()) {
      return cancelledRunResult(`REPL shut down before execution started (${req.description}).`);
    }
    if (signal?.aborted) {
      return cancelledRunResult(
        `tea_run_code cancelled before execution started (${req.description}).`,
      );
    }
    let startedExecution = false;
    const run = this.runChain.then(() => {
      if (!current()) return cancelledRunResult("Session changed while queued.");
      startedExecution = true;
      return this.executeSerialized(req, current, signal);
    });
    this.runChain = run.catch(() => undefined);
    return raceQueuedRun(run, signal, () => startedExecution, req.description);
  }

  async reset(signal?: AbortSignal): Promise<{ hadActiveWorker: boolean }> {
    if (this.state.kind === "disposed") return { hadActiveWorker: false };
    if (this.state.kind === "resetting") {
      return raceWithAbort(this.state.promise, signal, () =>
        TeaError.cancelled("REPL reset cancelled while waiting for an active reset."),
      );
    }

    this.resetGeneration += 1;
    const prevState = this.state;
    const op = (async (): Promise<{ hadActiveWorker: boolean }> => {
      const hadWorker = this.worker.hasActiveChild();
      if (prevState.kind === "running") {
        const abortErr = TeaError.cancelled("REPL execution was aborted by REPL reset.");
        prevState.scope.abort(abortErr);
        prevState.reject(abortErr, true);
      } else if (prevState.kind === "aborting") {
        await prevState.cleanup.catch(() => undefined);
      }

      const cleanupErrors: unknown[] = [];
      try {
        await this.worker.killWorker();
      } catch (err) {
        cleanupErrors.push(err);
      }

      // Isolate shared reset from Caller A's abort signal so cancelling one caller
      // never leaves session draining incomplete for subsequent runs.
      const session = this.host.sessions.getActive();
      if (session && !session.closed) {
        try {
          await session.serialize(async () => undefined);
        } catch (err) {
          if (!session.closed) cleanupErrors.push(err);
        }
      }

      this.stateClearedSinceLastRun = false;
      if (cleanupErrors.length === 1) throw cleanupErrors[0];
      if (cleanupErrors.length > 1) {
        throw new AggregateError(
          cleanupErrors,
          "REPL reset encountered multiple cleanup failures.",
        );
      }
      return { hadActiveWorker: hadWorker };
    })().finally(() => {
      if (this.state.kind === "resetting" && this.state.promise === op) {
        this.state = { kind: "idle" };
      }
    });

    this.state = { kind: "resetting", promise: op };
    return raceWithAbort(op, signal, () =>
      TeaError.cancelled("REPL reset cancelled while waiting for cleanup."),
    );
  }

  async dispose(): Promise<void> {
    if (this.state.kind === "disposed") return;
    this.resetGeneration += 1;
    const prev = this.state;
    this.state = { kind: "disposed" };
    if (prev.kind === "running") {
      const abortErr = TeaError.cancelled("REPL shut down.");
      prev.scope.abort(abortErr);
      prev.reject(abortErr, true);
    } else if (prev.kind === "aborting") {
      await prev.cleanup.catch(() => undefined);
    } else if (prev.kind === "resetting") {
      await prev.promise.catch(() => undefined);
    }
    await this.worker.killWorker();
  }

  private async executeSerialized(
    req: RunCodeRequest,
    current: () => boolean,
    signal?: AbortSignal,
  ): Promise<ToolCallResult> {
    if (this.isDisposed()) {
      return cancelledRunResult(`REPL shut down before execution started (${req.description}).`);
    }
    if (this.state.kind === "aborting") {
      try {
        await raceWithAbort(this.state.cleanup, signal, () =>
          TeaError.cancelled("Run cancelled during cleanup."),
        );
      } catch (err) {
        return cancelledRunResult(err instanceof Error ? err.message : String(err));
      }
    }
    if (signal?.aborted) {
      return cancelledRunResult(
        `tea_run_code cancelled before execution started (${req.description}).`,
      );
    }

    if (!current()) return cancelledRunResult("Session changed while queued.");
    const startedAt = Date.now();
    const timeoutMs = normalizeRunTimeoutMs(req.timeoutMs);
    const priorStateCleared = this.stateClearedSinceLastRun;
    this.stateClearedSinceLastRun = false;

    const sessionAtStart = this.host.sessions.getActive();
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
      compiledJs = await transpileUserCodeAsync(req.code);
      if (!current()) throw TeaError.cancelled("Session changed during compilation.");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const { result, reminders } = buildTranspileErrorResult(
        Date.now() - startedAt,
        msg,
        err instanceof TranspileError && current() && !signal?.aborted ? "script" : "host",
        priorStateCleared,
      );
      if (traceSession && traceRunCodeId !== null) {
        traceSession.runDir.appendTrace({
          type: "run_code_end",
          run_code_id: traceRunCodeId,
          ok: false,
          duration_ms: Date.now() - startedAt,
          repl_state: priorStateCleared ? "cleared" : "preserved",
          ...(reminders.length > 0 ? { reminders } : {}),
          error: msg,
        });
        await traceSession.runDir.flush();
      }
      return result;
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
        TeaError.cancelled(
          `tea_run_code cancelled while starting REPL worker (${req.description}).`,
        ),
      );
      startedChild = child;

      const abortPreDispatch = async (err: Error, markCleared: boolean): Promise<never> => {
        cancelled = true;
        replState = "cleared";
        if (markCleared && this.resetGeneration === myGen) this.stateClearedSinceLastRun = true;
        scope.abort(err);
        await this.worker.killWorker(child);
        throw err;
      };

      if (!current() || this.state.kind !== "idle") {
        await abortPreDispatch(
          TeaError.cancelled(`REPL execution was aborted by REPL reset (${req.description}).`),
          false,
        );
      }
      if (signal?.aborted) {
        await abortPreDispatch(
          TeaError.cancelled(
            `tea_run_code cancelled (${req.description}); worker terminated and REPL state cleared.`,
          ),
          true,
        );
      }

      const runId = this.nextRunId++;
      const result = await new Promise<WorkerRunResult>((resolve, reject) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const cleanupWaiters = (): void => {
          if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
          }
          signal?.removeEventListener("abort", onCancel);
        };
        const settleResolve = (res: WorkerRunResult): void => {
          if (settled) return;
          settled = true;
          cleanupWaiters();
          resolve(res);
        };
        const settleReject = (err: Error, wasCancelled = false): void => {
          if (settled) return;
          settled = true;
          cleanupWaiters();
          if (wasCancelled) cancelled = true;
          replState = "cleared";
          reject(err);
        };
        const abortActiveWorker = (err: Error, wasCancelled: boolean): void => {
          // Immediately disarm timer & cancel listener so timeout and cancel never double-fire.
          cleanupWaiters();
          replState = "cleared";
          if (wasCancelled && this.resetGeneration === myGen) this.stateClearedSinceLastRun = true;
          scope.abort(err);
          const cleanup = this.worker.killWorker(child).finally(() => {
            if (this.state.kind === "aborting" && this.state.cleanup === cleanup) {
              this.state = { kind: "idle" };
            }
            settleReject(err, wasCancelled);
          });
          if (this.state.kind === "running" && this.state.runId === runId) {
            this.state = { kind: "aborting", reason: err, cleanup };
          }
        };
        const onCancel = (): void => {
          cancelled = true;
          abortActiveWorker(
            TeaError.cancelled(
              `tea_run_code cancelled (${req.description}); worker terminated and REPL state cleared.`,
            ),
            true,
          );
        };
        scope.runDeadlineHostMs = Date.now() + timeoutMs;
        timer = setTimeout(() => {
          timedOut = true;
          abortActiveWorker(
            TeaError.timeout(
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

        this.state = {
          kind: "running",
          runId,
          child,
          scope,
          outputs: streamedOutputs,
          resolve: settleResolve,
          reject: settleReject,
        };

        this.worker.sendRun(
          child,
          {
            type: "run",
            runId,
            compiledJs,
            platform: normalizeWorkerPlatform(traceSession?.platform ?? null),
          },
          (sendErr) => abortActiveWorker(sendErr, false),
        );
      });

      await this.kernel.finalizeRun(scope, {
        cancelled: Boolean(signal?.aborted) || scope.isCancelled(),
      });
      // A session can end while an RPC is draining. Keep the original diagnostic
      // even when the interruption takes precedence for the tool error flag.
      const wasCancelled = signal?.aborted || scope.isCancelled();
      let failure = result.ok ? undefined : result.error;
      if (!current() || wasCancelled) {
        failure = failure
          ? { ...failure, origin: "host" }
          : {
              origin: "host",
              name: "Error",
              message: wasCancelled
                ? "Run cancelled while finishing device operations."
                : "Session changed while finishing device operations.",
            };
      } else if (!result.ok && !failure) {
        failure = { origin: "host", name: "Error", message: "Missing worker error." };
      }
      return await buildRunResponse({
        failure,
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
        if (this.resetGeneration === myGen) this.stateClearedSinceLastRun = true;
        if (startedChild) await this.worker.killWorker(startedChild);
        else if (this.resetGeneration === myGen) await this.worker.killWorker();
      } else if (this.stateClearedSinceLastRun) {
        replState = "cleared";
      }
      const code = resolveRunErrorCode(err, isCancelled, timedOut);
      const formattedError = formatErrorWithCode(msg, code);
      this.kernel.flushInFlightAsAborted(scope, code ?? "timeout", formattedError);
      await this.kernel
        .finalizeRun(scope, { timedOut: !isCancelled && timedOut, cancelled: isCancelled })
        .catch(() => undefined);
      return await buildRunResponse({
        failure: { origin: "host", name: "Error", message: msg, code },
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
