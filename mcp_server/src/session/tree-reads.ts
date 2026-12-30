import { abortableSleep } from "../abort.js";
import { TeaError } from "../errors.js";

const FAST_INTERVAL_MS = 100;
const FAST_POLLS = 6;
const FAST_WINDOW_MS = 600;

export interface TreeWait {
  readonly method: "waitFor" | "waitForPage";
  id: number;
  deadlineMs: number;
  polls: number;
  fastUntil?: number;
  abort: (code: string, message: string) => void;
  finish: (
    matched: boolean,
    errorCode?: string,
    errorMessage?: string,
  ) => { savedPath: string | null; errorMessage?: string };
  poll: () => Promise<unknown>;
}

/** Per-session pacing survives REPL runs. */
export class SessionTreeReads {
  active: TreeWait | null = null;
  lastFinishedAtMs: number | null = null;
  private lastStartedAtMs: number | null = null;
  private fastAvailable = true;

  actionSucceeded(): void {
    this.lastFinishedAtMs = null;
    this.fastAvailable = true;
  }

  // Called inside the device queue. Recheck the deadline after every wake.
  async beforeRead(
    regularMs: number,
    signal?: AbortSignal,
    wait?: TreeWait,
  ): Promise<number | null> {
    const entered = Date.now();
    if (wait && wait.fastUntil === undefined) {
      wait.fastUntil = this.fastAvailable ? entered + FAST_WINDOW_MS : 0;
    }
    let slept = false;
    for (;;) {
      if (signal?.aborted) throw TeaError.cancelled("Tree read cancelled.");
      const now = Date.now();
      const earliest =
        this.lastStartedAtMs === null
          ? now
          : Math.max(now, this.lastStartedAtMs + FAST_INTERVAL_MS);
      const fast = wait && wait.polls < FAST_POLLS && earliest < (wait.fastUntil ?? 0);
      const regular = this.lastFinishedAtMs === null ? now : this.lastFinishedAtMs + regularMs;
      const due = fast ? earliest : Math.max(now, regular, wait ? earliest : now);
      if (wait && due >= wait.deadlineMs) return null;
      if (due <= now) {
        return slept ? Math.max(1, now - entered) : 0;
      }
      slept = true;
      await abortableSleep(due - now, signal, () => TeaError.cancelled("Tree read cancelled."));
    }
  }

  // Reserve a start only when dispatching; keep the queue occupied until even a
  // late or aborted provider attempt settles, so no completion can race a newer action.
  async attempt<T>(request: () => Promise<T>, wait?: TreeWait): Promise<T> {
    this.lastStartedAtMs = Date.now();
    if (!wait || wait.polls === 0) this.fastAvailable = false;
    if (wait) wait.polls++;
    try {
      return await request();
    } finally {
      this.lastFinishedAtMs = Date.now();
    }
  }
}
