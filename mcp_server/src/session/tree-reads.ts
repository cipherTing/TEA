import { createHash } from "node:crypto";
import { abortableSleep } from "../abort.js";
import { TeaError } from "../errors.js";
import type { RunDir, SavedRunFile } from "../run-dir.js";

const FAST_INTERVAL_MS = 100;
const FAST_POLLS = 6;
const FAST_WINDOW_MS = 600;

export interface TreeWait {
  id: number;
  deadlineMs: number;
  polls: number;
  fastUntil?: number;
  abort: (code: string, message: string) => void;
  finish: (matched: boolean, errorCode?: string, errorMessage?: string) => void;
  poll: () => Promise<unknown>;
}

/** Per-session pacing and evidence survive REPL runs but never cross run directories. */
export class SessionTreeReads {
  active: TreeWait | null = null;
  lastFinishedAtMs: number | null = null;
  private lastStartedAtMs: number | null = null;
  private fastAvailable = true;
  private lastSaved?: { digest: string; file: SavedRunFile };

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

  save(runDir: RunDir, tree: string, reuse: boolean): SavedRunFile {
    const digest = createHash("sha256").update(tree, "utf8").digest("hex");
    const previous = reuse && this.lastSaved?.digest === digest ? this.lastSaved.file : undefined;
    const file = runDir.saveTree(tree, "uitree", previous);
    this.lastSaved = { digest, file };
    return file;
  }
}
