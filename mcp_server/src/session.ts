import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import {
  combineAbortSignals,
  raceWithAbort,
  runWithAbortSignal,
  runWithoutAbortSignal,
} from "./abort.js";
import {
  basePackageName,
  type Connection,
  type DeviceProvider,
  type EnvBaseline,
  emptyEnvBaseline,
  type TargetPlatform,
} from "./device/types.js";
import { TeaError } from "./errors.js";
import type { PreflightParams } from "./params.js";
import { RunDir } from "./run-dir.js";
import { type PollDeviceEventsResult, runPollDeviceEvents } from "./session/poller.js";
import { SessionTreeReads } from "./session/tree-reads.js";
import { TimelineBuffer, type TimelineEvent } from "./timeline.js";

export type { PollDeviceEventsResult };

export interface IssuedShotMeta {
  savedPath: string;
  relPath: string;
  runRelPath: string;
  mimeType: string;
  width: number;
  height: number;
  format: string;
}

export interface ReadinessWaitTracker {
  startedAtMs: number;
  source: "launch" | "probe";
}

type SessionManagerState =
  | { kind: "empty"; pendingReplacedRunDir: string | null }
  | { kind: "starting"; pendingReplacedRunDir: string | null }
  | { kind: "active"; session: Session }
  | { kind: "closing"; target: Session }
  | { kind: "disposed" };

const MAX_POLL_WARNINGS = 50;

export class Session {
  readonly id: string;
  readonly platform: TargetPlatform;
  readonly provider: DeviceProvider;
  readonly connection: Connection;
  readonly runDir: RunDir;
  readonly workspaceDir: string;
  readonly goal: string;
  readonly timeline: TimelineBuffer;
  readonly trackedPackages: Set<string>;
  readonly observedPages = new Set<string>();
  readonly warnings: string[];

  private _geometry: { width: number; height: number } | null = null;
  private _currentPage: string | null = null;
  private _eventBaselinePage: string | null = null;
  private _pageObservedEpochMs = 0;
  private _envBaseline: EnvBaseline = emptyEnvBaseline();
  private _crashWatermarkMs: number;
  private _eventWatermarkMs: number;
  private _clockOffsetMs: number;
  readonly treeReads = new SessionTreeReads();
  private _activeRunCodeId: number | null = null;
  private _closed = false;
  private readonly _pollWarnings: string[] = [];

  private readonly closeController = new AbortController();
  private readonly issuedShots = new Map<string, IssuedShotMeta>();
  private readonly readinessWaitStartedAt = new Map<string, ReadinessWaitTracker>();
  private chain: Promise<unknown> = Promise.resolve();
  private disposePromise: Promise<void> | null = null;

  constructor(opts: {
    id: string;
    platform: TargetPlatform;
    provider: DeviceProvider;
    connection: Connection;
    runDir: RunDir;
    goal: string;
    trackedPackages: Set<string>;
    epochMs: number;
    warnings: string[];
  }) {
    this.id = opts.id;
    this.platform = opts.platform;
    this.provider = opts.provider;
    this.connection = opts.connection;
    this.runDir = opts.runDir;
    this.workspaceDir = opts.runDir.workspaceRoot;
    this.goal = opts.goal;
    this.trackedPackages = opts.trackedPackages;
    this.warnings = opts.warnings;
    this.timeline = new TimelineBuffer();
    this._crashWatermarkMs = opts.epochMs;
    this._eventWatermarkMs = opts.epochMs;
    this._clockOffsetMs = opts.epochMs - Date.now();
  }

  get geometry(): { width: number; height: number } | null {
    return this._geometry;
  }

  get currentPage(): string | null {
    return this._currentPage;
  }

  set currentPage(value: string | null) {
    this._currentPage = value;
  }

  get eventBaselinePage(): string | null {
    return this._eventBaselinePage;
  }

  set eventBaselinePage(value: string | null) {
    this._eventBaselinePage = value;
  }

  get envBaseline(): EnvBaseline {
    return this._envBaseline;
  }

  get crashWatermarkMs(): number {
    return this._crashWatermarkMs;
  }

  get eventWatermarkMs(): number {
    return this._eventWatermarkMs;
  }

  get clockOffsetMs(): number {
    return this._clockOffsetMs;
  }

  get lastUiTreeFinishedAtMs(): number | null {
    return this.treeReads.lastFinishedAtMs;
  }

  set lastUiTreeFinishedAtMs(value: number | null) {
    this.treeReads.lastFinishedAtMs = value;
  }

  get activeRunCodeId(): number | null {
    return this._activeRunCodeId;
  }

  set activeRunCodeId(value: number | null) {
    this._activeRunCodeId = value;
  }

  get closed(): boolean {
    return this._closed;
  }

  get pollWarnings(): readonly string[] {
    return this._pollWarnings;
  }

  recordGeometry(width: number, height: number): void {
    if (width > 0 && height > 0) {
      this._geometry = { width, height };
    }
  }

  clearGeometry(): void {
    this._geometry = null;
  }

  toDeviceEpochMs(hostEpochMs: number): number {
    return Math.max(0, Math.round(hostEpochMs + this._clockOffsetMs));
  }

  estimateDeviceEpochMs(): number {
    return this.toDeviceEpochMs(Date.now());
  }

  drainProviderBufferedEvents(): TimelineEvent[] {
    if (!this.provider.drainBufferedEvents) return [];
    try {
      return this.provider.drainBufferedEvents(this.connection, (hostMs) =>
        this.toDeviceEpochMs(hostMs),
      );
    } catch (err) {
      this.recordPollWarning("drainBufferedEvents", err);
      return [];
    }
  }

  drainPassiveEvents(runCodeId?: number | null): TimelineEvent[] {
    if (this._closed) return [];
    const events = this.drainProviderBufferedEvents();
    if (events.length === 0) return [];
    events.sort((a, b) => a.epochMs - b.epochMs);
    this.timeline.pushAll(events);
    const traceRunCodeId = runCodeId !== undefined ? runCodeId : this._activeRunCodeId;
    for (const ev of events) {
      this.runDir.appendTrace({
        type: "event",
        ...(traceRunCodeId !== null ? { run_code_id: traceRunCodeId } : {}),
        event_epoch_ms: ev.epochMs,
        kind: ev.kind,
        pkg: ev.pkg,
        component: ev.component,
        detail: ev.detail,
      });
    }
    return events;
  }

  get closeSignal(): AbortSignal {
    return this.closeController.signal;
  }

  recordIssuedShot(imageId: string, meta: IssuedShotMeta): void {
    if (this._closed) return;
    this.issuedShots.set(imageId, meta);
  }

  getIssuedShot(imageId: string): IssuedShotMeta | undefined {
    if (this._closed) return undefined;
    return this.issuedShots.get(imageId);
  }

  private readinessKey(appId: string | null | undefined): string {
    const trimmed = appId?.trim();
    return trimmed && trimmed.length > 0 ? trimmed : "__foreground__";
  }

  recordAppLaunch(appId: string, startedAtMs = Date.now()): void {
    if (this._closed) return;
    const trimmed = appId.trim();
    if (!trimmed) return;
    this.readinessWaitStartedAt.set(trimmed, { startedAtMs, source: "launch" });
    this.readinessWaitStartedAt.delete("__foreground__");
  }

  resolveReadinessWaitStart(
    appId: string | null | undefined,
    nowMs = Date.now(),
  ): ReadinessWaitTracker {
    const key = this.readinessKey(appId);
    const existing = this.readinessWaitStartedAt.get(key);
    if (existing) return existing;
    const created: ReadinessWaitTracker = { startedAtMs: nowMs, source: "probe" };
    if (!this._closed) {
      this.readinessWaitStartedAt.set(key, created);
    }
    return created;
  }

  clearReadinessWait(appId?: string | null): void {
    const trimmed = appId?.trim();
    if (trimmed) {
      this.readinessWaitStartedAt.delete(trimmed);
    }
    this.readinessWaitStartedAt.delete("__foreground__");
  }

  close(): Promise<void> {
    if (this._closed) return this.disposePromise ?? Promise.resolve();
    this.treeReads.active?.abort("cancelled", "Session closed during a tree wait.");
    this._closed = true;
    this.issuedShots.clear();
    this.readinessWaitStartedAt.clear();
    this.closeController.abort(new Error("Session closed"));
    const disposeTask = async (): Promise<void> => {
      try {
        await runWithoutAbortSignal(() =>
          Promise.resolve(this.provider.dispose?.(this.connection)),
        );
      } catch (err) {
        this.recordPollWarning("provider.dispose", err);
      }
      await this.flushRunDir();
    };
    this.disposePromise = disposeTask();
    return this.disposePromise;
  }

  private async flushRunDir(): Promise<void> {
    try {
      await this.runDir.flush();
    } catch (err) {
      this.recordPollWarning("runDir.flush", err);
    }
  }

  serialize<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this._closed) {
      return Promise.reject(TeaError.cancelled("Operation cancelled because session closed."));
    }
    if (signal?.aborted) {
      return Promise.reject(
        TeaError.cancelled("Operation cancelled before entering device queue."),
      );
    }
    const effectiveSignal = combineAbortSignals(this.closeSignal, signal);
    const runTurn = async (): Promise<T> => {
      if (this._closed) {
        throw TeaError.cancelled("Operation cancelled because session closed.");
      }
      if (signal?.aborted) {
        throw TeaError.cancelled("Operation cancelled while waiting in device queue.");
      }
      return runWithAbortSignal(effectiveSignal, fn);
    };
    const slot = this.chain.then(runTurn, runTurn);
    this.chain = slot.catch(() => undefined);
    return raceWithAbort(slot, effectiveSignal, () =>
      this._closed
        ? TeaError.cancelled("Operation cancelled because session closed.")
        : TeaError.cancelled("Operation cancelled while waiting in device queue."),
    );
  }

  trackPackage(pkg: string | null | undefined): void {
    if (!pkg) return;
    const base = basePackageName(pkg);
    if (base) {
      this.trackedPackages.add(base);
    }
  }

  /** Update live observed foreground page (Android) or app (iOS) without mutating the transition baseline. */
  observePage(page: string | null | undefined): string | null {
    const normalized = page && page.length > 0 ? page : null;
    this._currentPage = normalized;
    if (normalized !== null) {
      this.observedPages.add(normalized);
      this._pageObservedEpochMs = this.estimateDeviceEpochMs();
    }
    return normalized;
  }

  async refreshPage(): Promise<string | null> {
    const page = await this.provider.page(this.connection);
    const normalized = this.observePage(page);
    if (normalized !== null) {
      this._eventBaselinePage = normalized;
      this._pageObservedEpochMs = 0;
    }
    return normalized;
  }

  recordPollWarning(source: string, err: unknown): string {
    const msg = `[session:${source}] ${err instanceof Error ? err.message : String(err)}`;
    if (this._pollWarnings.length >= MAX_POLL_WARNINGS) {
      this._pollWarnings.shift();
    }
    this._pollWarnings.push(msg);
    try {
      process.stderr.write(`${msg}\n`);
    } catch {
      return msg;
    }
    return msg;
  }

  pollDeviceEvents(
    observedLivePage?: string | null,
    runCodeId?: number | null,
    opts?: { skipUiSignals?: boolean },
  ): Promise<PollDeviceEventsResult> {
    const session = this;
    return runPollDeviceEvents(
      {
        platform: this.platform,
        get closed() {
          return session._closed;
        },
        runDir: this.runDir,
        trackedPackages: this.trackedPackages,
        observedPages: this.observedPages,
        get currentPage() {
          return session._currentPage;
        },
        eventBaselinePage: this._eventBaselinePage,
        envBaseline: this._envBaseline,
        crashWatermarkMs: this._crashWatermarkMs,
        eventWatermarkMs: this._eventWatermarkMs,
        pageObservedEpochMs: this._pageObservedEpochMs,
        activeRunCodeId: this._activeRunCodeId,
        provider: {
          uiSignals: () => this.provider.uiSignals(this.connection),
          pollCrashes: (sinceMs) => this.provider.pollCrashes(this.connection, sinceMs),
          pollSystemEvents: (sinceMs, tracked, baseline, env) =>
            this.provider.pollSystemEvents(this.connection, sinceMs, tracked, baseline, env),
        },
        estimateDeviceEpochMs: () => this.estimateDeviceEpochMs(),
        updateClockOffsetFromDeviceEpoch: (deviceEpochMs) => {
          this._clockOffsetMs = deviceEpochMs - Date.now();
        },
        advanceCrashWatermark: (maxEpochMs) => {
          if (maxEpochMs !== null && maxEpochMs > this._crashWatermarkMs) {
            this._crashWatermarkMs = maxEpochMs;
          }
        },
        advanceEventWatermark: (maxEpochMs) => {
          if (maxEpochMs !== null && maxEpochMs > this._eventWatermarkMs) {
            this._eventWatermarkMs = maxEpochMs;
          }
        },
        updateEnvBaseline: (nextEnv) => {
          this._envBaseline = nextEnv;
        },
        trackPackage: (pkg) => this.trackPackage(pkg),
        clearGeometry: () => this.clearGeometry(),
        setPageState: (nextCurrent, nextBaseline) => {
          this._currentPage = nextCurrent;
          this._eventBaselinePage = nextBaseline;
        },
        resetPageObservedEpoch: () => {
          this._pageObservedEpochMs = 0;
        },
        drainProviderBufferedEvents: () => this.drainProviderBufferedEvents(),
        pushTimelineEvents: (events) => this.timeline.pushAll(events),
        recordPollWarning: (source, err) => this.recordPollWarning(source, err),
      },
      observedLivePage,
      runCodeId,
      opts,
    );
  }
}

export async function createDefaultProvider(platform: TargetPlatform): Promise<DeviceProvider> {
  switch (platform) {
    case "android": {
      const { AndroidProvider } = await import("./device/android.js");
      return new AndroidProvider();
    }
    case "ios-simulator": {
      const { IosSimulatorProvider } = await import("./device/ios/index.js");
      return new IosSimulatorProvider();
    }
    case "ios-device": {
      const { IosDeviceProvider } = await import("./device/ios/index.js");
      return new IosDeviceProvider();
    }
    default:
      throw TeaError.failure(
        "invalid_argument",
        `Unsupported target platform: ${String(platform)}`,
      );
  }
}

async function rollbackRunDir(runDir: RunDir): Promise<void> {
  try {
    await rm(runDir.absPath(), { recursive: true, force: true });
  } catch {
    return;
  }
}

export class SessionManager {
  private state: SessionManagerState = { kind: "empty", pendingReplacedRunDir: null };
  private startChain: Promise<void> = Promise.resolve();
  private lifecycle: Promise<unknown> | null = null;
  private readonly providerFactory: (
    platform: TargetPlatform,
  ) => DeviceProvider | Promise<DeviceProvider>;

  constructor(
    providerFactory: (platform: TargetPlatform) => DeviceProvider | Promise<DeviceProvider> = (
      platform,
    ) => createDefaultProvider(platform),
  ) {
    this.providerFactory = providerFactory;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const slot = this.startChain.then(fn, fn);
    this.startChain = slot.then(
      () => undefined,
      () => undefined,
    );
    return slot;
  }

  async start(
    params: Omit<PreflightParams, "platform"> & { platform: TargetPlatform },
    signal?: AbortSignal,
    hooks?: {
      onStarting?: (signal?: AbortSignal) => Promise<void> | void;
    },
  ): Promise<{
    session: Session;
    replacedRunDir: string | null;
  }> {
    if (this.state.kind === "disposed") {
      throw TeaError.cancelled("SessionManager has been disposed.");
    }
    if (signal?.aborted) {
      throw TeaError.cancelled("Preflight cancelled before starting session.");
    }

    const slot = this.enqueue(async () => {
      if (this.state.kind === "disposed") {
        throw TeaError.cancelled("SessionManager has been disposed.");
      }
      if (signal?.aborted) {
        throw TeaError.cancelled("Preflight cancelled before starting session.");
      }

      const platform: TargetPlatform = params.platform;
      RunDir.resolveRoot(params.workspace_root);
      const provider = await this.providerFactory(platform);
      if (signal?.aborted)
        throw TeaError.cancelled("Preflight cancelled before replacing session.");

      let replacedRunDir: string | null =
        this.state.kind === "empty" || this.state.kind === "starting"
          ? this.state.pendingReplacedRunDir
          : null;

      const prev = this.getActive();
      if (prev) replacedRunDir = prev.runDir.relative;
      this.state = { kind: "starting", pendingReplacedRunDir: replacedRunDir };

      try {
        try {
          await hooks?.onStarting?.(signal);
        } finally {
          if (prev) {
            prev.runDir.appendTrace({ type: "session_end", reason: "replaced" });
            await prev.close();
          }
        }

        if (signal?.aborted) {
          throw TeaError.cancelled("Preflight cancelled before starting session.");
        }

        return await runWithAbortSignal(signal, async () => {
          const runDir = RunDir.create(params.workspace_root);
          let prepareResult: Awaited<ReturnType<DeviceProvider["prepare"]>>;
          try {
            prepareResult = await provider.prepare(params.device ?? null, {
              logsDir: runDir.logsPath(),
            });
          } catch (err) {
            await rollbackRunDir(runDir);
            throw err;
          }

          const connection = prepareResult.connection;
          const disposePrepared = async (): Promise<void> => {
            try {
              await runWithoutAbortSignal(() => Promise.resolve(provider.dispose?.(connection)));
            } catch {
              // Best-effort cleanup of prepared provider connection
            }
            await rollbackRunDir(runDir);
          };

          if (signal?.aborted) {
            await disposePrepared();
            throw TeaError.cancelled("Preflight cancelled.");
          }

          let epochMs: number;
          try {
            epochMs = (await provider.deviceEpochMs(connection)) ?? Date.now();
          } catch (err) {
            await disposePrepared();
            throw err;
          }

          if (signal?.aborted) {
            await disposePrepared();
            throw TeaError.cancelled("Preflight cancelled.");
          }

          let session: Session;
          try {
            session = new Session({
              id: randomUUID(),
              platform,
              provider,
              connection,
              runDir,
              goal: params.goal,
              trackedPackages: new Set<string>(),
              epochMs,
              warnings: [...prepareResult.warnings],
            });
          } catch (err) {
            await disposePrepared();
            throw err;
          }

          try {
            await session.refreshPage();
          } catch {
            if (signal?.aborted) {
              await session.close();
              await rollbackRunDir(runDir);
              throw TeaError.cancelled("Preflight cancelled.");
            }
            // Non-fatal at startup
          }

          if (signal?.aborted) {
            await session.close();
            await rollbackRunDir(runDir);
            throw TeaError.cancelled("Preflight cancelled.");
          }

          this.state = { kind: "active", session };
          return { session, replacedRunDir };
        });
      } finally {
        // Even a failure before provider.prepare (e.g. creating runs/) ends the transition.
        if (this.state.kind === "starting") {
          this.state = { kind: "empty", pendingReplacedRunDir: replacedRunDir };
        }
      }
    });

    return raceWithAbort(slot, signal, () => TeaError.cancelled("Preflight cancelled."));
  }

  // Order complete tool calls, including metadata, rollback and the final receipt.
  // start/stop keep their own lock because rollback also calls stopAsync.
  async duringSessionChange<T>(change: () => Promise<T>): Promise<T> {
    const slot = (this.lifecycle ?? Promise.resolve()).then(change, change);
    this.lifecycle = slot;
    try {
      return await slot;
    } finally {
      if (this.lifecycle === slot) this.lifecycle = null;
    }
  }

  get transitioning(): boolean {
    return (
      this.lifecycle !== null || this.state.kind === "starting" || this.state.kind === "closing"
    );
  }

  getActive(): Session | null {
    if (this.state.kind !== "active" || this.state.session.closed) {
      return null;
    }
    return this.state.session;
  }

  requireActive(): Session {
    const s = this.getActive();
    if (!s) {
      throw TeaError.failure("session_missing", "No active device session. Call preflight first.");
    }
    return s;
  }

  async stopAsync(expectedSession?: Session): Promise<boolean> {
    return this.enqueue(async () => {
      if (this.state.kind === "disposed") return false;
      if (this.state.kind !== "active") {
        if (expectedSession === undefined && this.state.kind === "empty") {
          this.state = { kind: "empty", pendingReplacedRunDir: null };
        }
        return false;
      }
      const target = this.state.session;
      if (expectedSession !== undefined && target !== expectedSession) {
        return false;
      }
      if (target.closed) {
        this.state = { kind: "empty", pendingReplacedRunDir: null };
        return false;
      }
      this.state = { kind: "closing", target };
      try {
        await target.close();
      } finally {
        if (this.state.kind === "closing" && this.state.target === target) {
          this.state = { kind: "empty", pendingReplacedRunDir: null };
        }
      }
      return true;
    });
  }

  async dispose(): Promise<void> {
    await this.enqueue(async () => {
      const prev = this.state;
      this.state = { kind: "disposed" };
      if (prev.kind === "active") {
        await prev.session.close();
      } else if (prev.kind === "closing") {
        await prev.target.close();
      }
    });
  }
}
