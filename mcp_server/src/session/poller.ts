import { currentAbortSignal, isAbortLikeError } from "../abort.js";
import {
  basePackageName,
  type DeviceEventBatch,
  type EnvBaseline,
  emptyUiSignals,
  formatAnrDetail,
  formatAnrLogFile,
  formatCrashDetail,
  formatCrashLogFile,
  formatWatchdogDetail,
  formatWatchdogLogFile,
  isIosPlatform,
  type TargetPlatform,
  type UiSignals,
} from "../device/types.js";
import { isTimeoutOrCancelled } from "../errors.js";
import type { RunDir } from "../run-dir.js";
import { formatPageTransition, type TimelineEvent } from "../timeline.js";

export interface PollDeviceEventsResult {
  newEvents: TimelineEvent[];
  crashes: number;
  anrs: number;
  watchdogs: number;
  warnings: string[];
}

export interface SessionPollTarget {
  readonly platform: TargetPlatform;
  readonly closed: boolean;
  readonly runDir: RunDir;
  readonly trackedPackages: Set<string>;
  readonly observedPages: Set<string>;
  readonly currentPage: string | null;
  readonly eventBaselinePage: string | null;
  readonly envBaseline: EnvBaseline;
  readonly crashWatermarkMs: number;
  readonly eventWatermarkMs: number;
  readonly pageObservedEpochMs: number;
  readonly activeRunCodeId: number | null;
  readonly provider: {
    uiSignals: () => Promise<UiSignals>;
    pollCrashes: (sinceMs: number) => Promise<{
      reports: Parameters<typeof formatCrashLogFile>[0][];
      maxEpochMs: number | null;
    }>;
    pollSystemEvents: (
      sinceMs: number,
      tracked: ReadonlySet<string>,
      baseline: string | null,
      env: EnvBaseline,
    ) => Promise<DeviceEventBatch>;
  };
  estimateDeviceEpochMs(): number;
  updateClockOffsetFromDeviceEpoch(deviceEpochMs: number): void;
  advanceCrashWatermark(maxEpochMs: number | null): void;
  advanceEventWatermark(maxEpochMs: number | null): void;
  updateEnvBaseline(nextEnv: EnvBaseline): void;
  trackPackage(pkg: string | null | undefined): void;
  clearGeometry(): void;
  setPageState(nextCurrent: string | null, nextBaseline: string | null): void;
  resetPageObservedEpoch(): void;
  drainProviderBufferedEvents(): TimelineEvent[];
  pushTimelineEvents(events: readonly TimelineEvent[]): void;
  recordPollWarning(source: string, err: unknown): string;
}

function emptyPollResult(): PollDeviceEventsResult {
  return { newEvents: [], crashes: 0, anrs: 0, watchdogs: 0, warnings: [] };
}

function isCancellationFailure(err: unknown, closed: boolean): boolean {
  return (
    closed ||
    Boolean(currentAbortSignal()?.aborted) ||
    isAbortLikeError(err) ||
    isTimeoutOrCancelled(err)
  );
}

export async function runPollDeviceEvents(
  target: SessionPollTarget,
  observedLivePage?: string | null,
  runCodeId?: number | null,
  opts?: { skipUiSignals?: boolean },
): Promise<PollDeviceEventsResult> {
  if (target.closed || currentAbortSignal()?.aborted) {
    return emptyPollResult();
  }

  const prevBaseline = target.eventBaselinePage;
  const warnings: string[] = [];

  // Calibrate clock offset immediately when uiSignals resolves, rather than
  // waiting for the slowest parallel pollCrashes / pollSystemEvents call.
  const signalsPromise = opts?.skipUiSignals
    ? Promise.resolve(emptyUiSignals())
    : target.provider.uiSignals().then((res) => {
        if (
          !target.closed &&
          !currentAbortSignal()?.aborted &&
          res.nowEpochMs !== null &&
          Number.isFinite(res.nowEpochMs)
        ) {
          target.updateClockOffsetFromDeviceEpoch(res.nowEpochMs);
        }
        return res;
      });

  const [crashSettled, sysSettled, signalsSettled] = await Promise.allSettled([
    target.provider.pollCrashes(target.crashWatermarkMs),
    target.provider.pollSystemEvents(
      target.eventWatermarkMs,
      target.trackedPackages,
      prevBaseline,
      target.envBaseline,
    ),
    signalsPromise,
  ]);

  if (target.closed || currentAbortSignal()?.aborted) {
    return emptyPollResult();
  }

  const crashResult =
    crashSettled.status === "fulfilled"
      ? crashSettled.value
      : (() => {
          if (!isCancellationFailure(crashSettled.reason, target.closed)) {
            warnings.push(target.recordPollWarning("pollCrashes", crashSettled.reason));
          }
          return { reports: [], maxEpochMs: null };
        })();

  const sysBatch =
    sysSettled.status === "fulfilled"
      ? sysSettled.value
      : (() => {
          if (!isCancellationFailure(sysSettled.reason, target.closed)) {
            warnings.push(target.recordPollWarning("pollSystemEvents", sysSettled.reason));
          }
          return {
            events: [],
            anrs: [],
            watchdogs: [],
            maxEpochMs: null,
            updatedEnv: target.envBaseline,
            discoveredPackages: [],
          };
        })();

  const signals =
    signalsSettled.status === "fulfilled"
      ? signalsSettled.value
      : (() => {
          if (!isCancellationFailure(signalsSettled.reason, target.closed)) {
            warnings.push(target.recordPollWarning("uiSignals", signalsSettled.reason));
          }
          return emptyUiSignals();
        })();

  target.advanceCrashWatermark(crashResult.maxEpochMs);
  target.advanceEventWatermark(sysBatch.maxEpochMs);

  const prevOrientation = target.envBaseline.orientation;
  target.updateEnvBaseline(sysBatch.updatedEnv);
  if (!isIosPlatform(target.platform)) {
    for (const pkg of sysBatch.discoveredPackages) {
      target.trackPackage(pkg);
    }
  }

  const collected: TimelineEvent[] = [];
  const logByEvent = new WeakMap<TimelineEvent, string>();

  for (const crash of crashResult.reports) {
    const { relPath, runRelPath } = target.runDir.saveCrashLog(formatCrashLogFile(crash));
    const ev: TimelineEvent = {
      epochMs: crash.timestampMs,
      kind: "crash",
      pkg: basePackageName(crash.app),
      component: null,
      pid: crash.pid,
      detail: `${crash.summary} (${formatCrashDetail(crash, relPath)})`,
    };
    logByEvent.set(ev, runRelPath);
    collected.push(ev);
  }

  for (const anr of sysBatch.anrs) {
    const { relPath, runRelPath } = target.runDir.saveAnrLog(formatAnrLogFile(anr));
    const ev: TimelineEvent = {
      epochMs: anr.timestampMs,
      kind: "anr",
      pkg: basePackageName(anr.app),
      component: null,
      pid: anr.pid,
      detail: formatAnrDetail(anr, relPath),
    };
    logByEvent.set(ev, runRelPath);
    collected.push(ev);
  }

  const watchdogs = sysBatch.watchdogs ?? [];
  for (const wd of watchdogs) {
    const { relPath, runRelPath } = target.runDir.saveWatchdogLog(formatWatchdogLogFile(wd));
    const ev: TimelineEvent = {
      epochMs: wd.timestampMs,
      kind: "watchdog",
      pkg: basePackageName(wd.app),
      component: null,
      pid: wd.pid,
      detail: formatWatchdogDetail(wd, relPath),
    };
    logByEvent.set(ev, runRelPath);
    collected.push(ev);
  }

  const bufferedEvents = target.drainProviderBufferedEvents();
  collected.push(...sysBatch.events, ...signals.events, ...bufferedEvents);
  collected.sort((a, b) => a.epochMs - b.epochMs);

  if (
    (prevOrientation !== null &&
      sysBatch.updatedEnv.orientation !== null &&
      sysBatch.updatedEnv.orientation !== prevOrientation) ||
    collected.some((ev) => ev.kind === "orientation_changed")
  ) {
    target.clearGeometry();
  }

  const isIos = isIosPlatform(target.platform);
  const transitionKind = isIos ? "app_changed" : "page_changed";
  const signalApp =
    isIos && typeof signals.activeApp === "string" && signals.activeApp.trim().length > 0
      ? signals.activeApp.trim()
      : null;
  const liveTarget =
    signalApp ??
    (observedLivePage && observedLivePage.length > 0
      ? observedLivePage
      : target.currentPage && target.currentPage.length > 0
        ? target.currentPage
        : null);

  if (isIos && liveTarget) {
    target.observedPages.add(liveTarget);
  }

  let lastTarget = prevBaseline;
  let lastEventEpochMs = 0;
  for (const ev of collected) {
    if (ev.kind === transitionKind && ev.component) {
      target.observedPages.add(ev.component);
      lastTarget = ev.component;
      if (ev.epochMs > lastEventEpochMs) {
        lastEventEpochMs = ev.epochMs;
      }
    }
  }

  if (
    liveTarget &&
    prevBaseline !== null &&
    liveTarget !== lastTarget &&
    (isIos || target.pageObservedEpochMs > lastEventEpochMs)
  ) {
    const synthesizedEpochMs =
      target.pageObservedEpochMs > lastEventEpochMs
        ? target.pageObservedEpochMs
        : (signals.nowEpochMs ?? target.estimateDeviceEpochMs());
    const slashIdx = isIos ? -1 : liveTarget.indexOf("/");
    const rawPkg = slashIdx > 0 ? liveTarget.slice(0, slashIdx) : liveTarget;
    collected.push({
      epochMs: synthesizedEpochMs,
      kind: transitionKind,
      pkg: basePackageName(rawPkg),
      component: liveTarget,
      pid: null,
      detail: formatPageTransition(lastTarget, liveTarget),
    });
    target.observedPages.add(liveTarget);
    lastTarget = liveTarget;
    collected.sort((a, b) => a.epochMs - b.epochMs);
  }

  // A previous transition baseline is not evidence of a current foreground.
  // Keep an explicitly empty observation until a live signal or a new event replaces it.
  if (!liveTarget && !lastEventEpochMs && target.currentPage === null) {
    target.setPageState(null, prevBaseline);
  } else if (isIos) {
    const nextBaseline = liveTarget ?? lastTarget;
    if (nextBaseline) {
      target.setPageState(nextBaseline, nextBaseline);
    }
  } else if (lastTarget) {
    target.setPageState(lastTarget, lastTarget);
  } else if (target.eventBaselinePage === null && liveTarget) {
    target.setPageState(target.currentPage, liveTarget);
  }
  target.resetPageObservedEpoch();

  target.pushTimelineEvents(collected);
  const traceRunCodeId = runCodeId !== undefined ? runCodeId : target.activeRunCodeId;
  for (const ev of collected) {
    const log = logByEvent.get(ev);
    target.runDir.appendTrace({
      type: "event",
      ...(traceRunCodeId !== null ? { run_code_id: traceRunCodeId } : {}),
      event_epoch_ms: ev.epochMs,
      kind: ev.kind,
      pkg: ev.pkg,
      component: ev.component,
      detail: ev.detail,
      ...(log ? { log } : {}),
    });
  }

  return {
    newEvents: collected,
    crashes: crashResult.reports.length,
    anrs: sysBatch.anrs.length,
    watchdogs: watchdogs.length,
    warnings,
  };
}
