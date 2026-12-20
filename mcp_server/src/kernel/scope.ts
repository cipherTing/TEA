import { combineAbortSignals } from "../abort.js";
import type { Session } from "../session.js";
import type { TimelineEvent } from "../timeline.js";
import type {
  InFlightCallRecord,
  RunCallRecord,
} from "./types.js";

export class KernelRunScope {
  readonly crashes: string[] = [];
  readonly anrs: string[] = [];
  readonly watchdogs: string[] = [];
  userInteractionCount = 0;
  uiTreeThrottleCount = 0;
  uiTreeThrottleTotalMs = 0;
  uiTreeThrottleMinIntervalMs = 0;
  readonly runStartHostMs: number;
  runDeadlineHostMs: number | null;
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
    runDeadlineHostMs?: number | null;
    startCursor?: number;
    runCodeId?: number | null;
    session?: Session | null;
    externalSignal?: AbortSignal;
  }) {
    this.runStartHostMs = opts?.runStartHostMs ?? Date.now();
    this.runDeadlineHostMs = opts?.runDeadlineHostMs ?? null;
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
        if (!this.crashes.includes(ev.detail)) this.crashes.push(ev.detail);
      } else if (ev.kind === "anr") {
        if (!this.anrs.includes(ev.detail)) this.anrs.push(ev.detail);
      } else if (ev.kind === "watchdog") {
        if (!this.watchdogs.includes(ev.detail)) this.watchdogs.push(ev.detail);
      } else if (ev.kind === "user_interaction") {
        this.userInteractionCount += 1;
      }
    }
  }
}
