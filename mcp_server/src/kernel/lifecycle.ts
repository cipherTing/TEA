import { abortableSleep } from "../abort.js";
import {
  currentForegroundField,
  isIosPlatform,
  type ProviderRuntimeInfo,
} from "../device/types.js";
import { TeaError } from "../errors.js";
import { validateOpenUrl } from "../params.js";
import {
  CloseAppArgsSchema,
  IsAccessibilityReadyArgsSchema,
  ListAppsOptionsSchema,
  OpenAppArgsSchema,
  OpenUrlArgsSchema,
  type PressKey,
  parseOrThrow,
  SleepArgsSchema,
  TEA_METHOD_NAMES,
} from "../protocol/index.js";
import { filterAppsByQuery } from "../reply.js";
import { formatDurationSec } from "../timeline.js";
import type { TraceCallContext } from "./scope.js";
import type { KernelContext } from "./types.js";

function parseArgOrThrow<T>(
  ctx: KernelContext,
  schema: import("zod/v4").ZodType<T>,
  raw: unknown,
  opName: string,
): T {
  try {
    return parseOrThrow(schema, raw, opName);
  } catch (err) {
    if (err instanceof TeaError) {
      throw ctx.kernelError(err, opName);
    }
    throw err;
  }
}

function throwIfCancelled(signal: AbortSignal | undefined, closed: boolean): void {
  if (signal?.aborted || closed) {
    throw TeaError.cancelled("Operation cancelled because the run or session ended.");
  }
}

function formatReadinessNotReadyDetail(opts: {
  appId: string | null;
  elapsedMs: number;
  source: "launch" | "probe";
  remainingMs?: number;
  rawDetail?: string;
}): string {
  const subject = opts.appId ? `Target app '${opts.appId}'` : "Foreground app";
  const sinceLabel = opts.source === "launch" ? "since launch" : "since first check";
  const timingParts = [`elapsed ${formatDurationSec(opts.elapsedMs)} ${sinceLabel}`];
  if (opts.remainingMs !== undefined) {
    timingParts.push(`${formatDurationSec(opts.remainingMs)} remaining before run timeout`);
  }
  const cleanedReason = opts.rawDetail?.trim().replace(/\.+$/, "") ?? "";
  const body = cleanedReason
    ? `${timingParts.join(", ")}; ${cleanedReason}`
    : timingParts.join(", ");
  return `${subject} is still not ready (${body}).`;
}

export async function executeGetCapabilities(ctx: KernelContext, traceCtx?: TraceCallContext) {
  if (traceCtx) traceCtx.args = {};
  const active = ctx.host.sessions.getActive();
  const caps = active ? active.provider.capabilities() : null;
  const uiTreeIdx = TEA_METHOD_NAMES.indexOf("uiTree");
  const methods: string[] =
    active && isIosPlatform(active.platform)
      ? [
          ...TEA_METHOD_NAMES.slice(0, uiTreeIdx),
          "isAccessibilityReady",
          ...TEA_METHOD_NAMES.slice(uiTreeIdx),
        ]
      : [...TEA_METHOD_NAMES];

  const activeSignal = ctx.activeScope?.signal;
  let runtimeInfo: ProviderRuntimeInfo | null = null;
  let helperReachable = false;

  if (active && !active.closed) {
    const probes = await ctx.serializeSession(
      active,
      async () => {
        let info: ProviderRuntimeInfo | null = null;
        if (active.provider.runtimeInfo) {
          try {
            info = await active.provider.runtimeInfo(active.connection);
          } catch (err) {
            if (activeSignal?.aborted || active.closed) {
              throw ctx.kernelError(
                err instanceof TeaError
                  ? err
                  : TeaError.cancelled("Operation cancelled because the run or session ended."),
                "getCapabilities",
              );
            }
            info = null;
          }
        }
        let reachable = false;
        if (active.provider.isHelperReachable) {
          try {
            reachable = await active.provider.isHelperReachable(active.connection, 1500);
          } catch (err) {
            if (activeSignal?.aborted || active.closed) {
              throw ctx.kernelError(
                err instanceof TeaError
                  ? err
                  : TeaError.cancelled("Operation cancelled because the run or session ended."),
                "getCapabilities",
              );
            }
            reachable = false;
          }
        } else {
          reachable = true;
        }
        return { info, reachable };
      },
      traceCtx,
    );
    runtimeInfo = probes.info;
    helperReachable = probes.reachable;
  }

  const fgField = active ? currentForegroundField(active.platform, active.currentPage) : {};
  const hardwareKeyboardConnected = runtimeInfo?.hardwareKeyboardConnected;
  const hasHardwareKeyboardConnected = hardwareKeyboardConnected !== undefined;
  const out = {
    platform: active?.platform ?? null,
    activeSession: active !== null,
    helperReachable,
    ...fgField,
    runDir: active?.runDir.relative ?? null,
    visionConfigured: ctx.host.hasJevService(),
    supportedKeys: caps ? [...caps.supportedKeys] : ([] as PressKey[]),
    supportsAppEntry: caps ? caps.supportsAppEntry : false,
    supportsInputAppend: caps ? caps.supportsInputAppend : false,
    supportsElementRef: caps ? caps.supportsElementRef : false,
    ...(hasHardwareKeyboardConnected ? { hardwareKeyboardConnected } : {}),
    methods,
  };

  if (traceCtx) {
    traceCtx.result = {
      platform: out.platform,
      activeSession: out.activeSession,
      helperReachable: out.helperReachable,
      visionConfigured: out.visionConfigured,
      supportedKeys: out.supportedKeys,
      supportsAppEntry: out.supportsAppEntry,
      supportsInputAppend: out.supportsInputAppend,
      supportsElementRef: out.supportsElementRef,
      ...(hasHardwareKeyboardConnected ? { hardwareKeyboardConnected } : {}),
    };
  }
  return out;
}

export async function executeListApps(
  ctx: KernelContext,
  rawOpts?: unknown,
  traceCtx?: TraceCallContext,
) {
  const session = ctx.requireSession();
  ctx.markTouched();

  const opts = parseArgOrThrow(ctx, ListAppsOptionsSchema, rawOpts ?? {}, "listApps");
  const includeSystem = opts.includeSystemApps ?? false;
  const query = opts.query;
  if (traceCtx) {
    traceCtx.args = { includeSystem, ...(query ? { query } : {}) };
  }

  const signal = ctx.activeScope?.signal;
  return ctx.serializeSession(
    session,
    () =>
      ctx.wrapDeviceCall("listApps", async () => {
        throwIfCancelled(signal, session.closed);
        const raw = await session.provider.apps(session.connection, includeSystem);
        const filtered = query ? filterAppsByQuery(raw, query) : raw;
        if (traceCtx) {
          traceCtx.result = { total: raw.length, matched: filtered.length };
        }
        return {
          total: raw.length,
          matched: filtered.length,
          ...(query ? { query } : {}),
          apps: filtered,
        };
      }),
    traceCtx,
  );
}

export async function executeOpenApp(
  ctx: KernelContext,
  rawAppId: unknown,
  rawOpts?: unknown,
  traceCtx?: TraceCallContext,
) {
  const session = ctx.requireSession();
  ctx.markTouched();

  const [appId, opts] = parseArgOrThrow(ctx, OpenAppArgsSchema, [rawAppId, rawOpts], "openApp");
  const entry = opts?.entry;
  if (entry !== undefined && !session.provider.capabilities().supportsAppEntry) {
    throw ctx.invalidArg(
      "openApp",
      `openApp \`entry\` is not supported on ${session.platform} (supportsAppEntry=false).`,
    );
  }
  if (traceCtx) {
    traceCtx.args = { appId, ...(entry ? { entry } : {}) };
  }

  const signal = ctx.activeScope?.signal;
  return ctx.serializeSession(
    session,
    () => {
      throwIfCancelled(signal, session.closed);
      return ctx.runAction(
        session,
        "openApp",
        `openApp(${appId})`,
        { kind: "launch", appId, ...(entry ? { entry } : {}) },
        undefined,
        traceCtx,
      );
    },
    traceCtx,
  );
}

export async function executeCloseApp(
  ctx: KernelContext,
  rawAppId: unknown,
  traceCtx?: TraceCallContext,
) {
  const session = ctx.requireSession();
  ctx.markTouched();

  const [appId] = parseArgOrThrow(ctx, CloseAppArgsSchema, [rawAppId], "closeApp");
  if (traceCtx) traceCtx.args = { appId };

  const signal = ctx.activeScope?.signal;
  return ctx.serializeSession(
    session,
    () => {
      throwIfCancelled(signal, session.closed);
      return ctx.runAction(
        session,
        "closeApp",
        `closeApp(${appId})`,
        { kind: "stop", appId },
        undefined,
        traceCtx,
      );
    },
    traceCtx,
  );
}

export async function executeOpenUrl(
  ctx: KernelContext,
  rawUrl: unknown,
  traceCtx?: TraceCallContext,
) {
  const session = ctx.requireSession();
  ctx.markTouched();

  const [raw] = parseArgOrThrow(ctx, OpenUrlArgsSchema, [rawUrl], "openUrl");
  let validatedUrl: string;
  try {
    validatedUrl = validateOpenUrl(raw);
  } catch (err) {
    throw ctx.kernelError(
      err instanceof TeaError
        ? err
        : TeaError.failure("invalid_argument", err instanceof Error ? err.message : String(err)),
      "openUrl",
    );
  }
  if (traceCtx) traceCtx.args = { url: validatedUrl };

  const signal = ctx.activeScope?.signal;
  return ctx.serializeSession(
    session,
    () => {
      throwIfCancelled(signal, session.closed);
      return ctx.runAction(
        session,
        "openUrl",
        `openUrl(${JSON.stringify(validatedUrl)})`,
        { kind: "open_url", url: validatedUrl },
        undefined,
        traceCtx,
      );
    },
    traceCtx,
  );
}

export async function executeIsAccessibilityReady(
  ctx: KernelContext,
  args: readonly unknown[],
  traceCtx?: TraceCallContext,
) {
  const session = ctx.requireSession();
  if (!isIosPlatform(session.platform)) {
    throw ctx.invalidArg(
      "isAccessibilityReady",
      "`isAccessibilityReady()` is only supported on iOS platforms.",
    );
  }
  if (args.slice(1).some((a) => a !== undefined)) {
    throw ctx.invalidArg(
      "isAccessibilityReady",
      "`isAccessibilityReady()` accepts at most one optional `appId` string.",
    );
  }
  const [parsedApp] = parseArgOrThrow(
    ctx,
    IsAccessibilityReadyArgsSchema,
    [args[0]],
    "isAccessibilityReady",
  );
  const targetApp = parsedApp ?? null;

  const providerFn = session.provider.isAccessibilityReady;
  if (!providerFn) {
    throw ctx.kernelError(
      TeaError.command("isAccessibilityReady() is not supported by the active device provider."),
      "isAccessibilityReady",
    );
  }
  // Record args BEFORE entering serializeSession so queued cancellations preserve trace attribution.
  if (traceCtx) traceCtx.args = targetApp !== null ? { appId: targetApp } : {};
  ctx.markTouched();

  const signal = ctx.activeScope?.signal;
  return ctx.serializeSession(
    session,
    () =>
      ctx.wrapDeviceCall("isAccessibilityReady", async () => {
        throwIfCancelled(signal, session.closed);
        const result = await providerFn.call(session.provider, session.connection, targetApp);
        if (result.ready) {
          if (targetApp !== null) session.clearReadinessWait(targetApp);
          session.clearReadinessWait(result.app);
          if (result.app !== null) session.observePage(result.app);
          const out = {
            ready: true as const,
            app: result.app,
            ...(result.detail !== undefined ? { detail: result.detail } : {}),
          };
          if (traceCtx) {
            traceCtx.page = result.app ?? session.currentPage;
            traceCtx.result = out;
            traceCtx.callSummary = result.app ? `ready=true (${result.app})` : "ready=true";
          }
          return out;
        }

        const nowMs = Date.now();
        const subjectApp = targetApp ?? result.app;
        const waitStart = session.resolveReadinessWaitStart(subjectApp, nowMs);
        const elapsedMs = Math.max(0, Math.round(nowMs - waitStart.startedAtMs));
        const deadlineHostMs = ctx.activeScope?.runDeadlineHostMs ?? null;
        const remainingMs =
          deadlineHostMs !== null ? Math.max(0, Math.round(deadlineHostMs - nowMs)) : undefined;
        const detail = formatReadinessNotReadyDetail({
          appId: subjectApp,
          elapsedMs,
          source: waitStart.source,
          remainingMs,
          rawDetail: result.detail,
        });
        const out = {
          ready: false as const,
          app: result.app,
          elapsedMs,
          ...(remainingMs !== undefined ? { remainingMs } : {}),
          detail,
        };
        if (traceCtx) {
          traceCtx.page = result.app ?? session.currentPage;
          traceCtx.result = out;
          traceCtx.callSummary = `ready=false (${detail})`;
          traceCtx.readinessTiming = {
            elapsedMs,
            ...(remainingMs !== undefined ? { remainingMs } : {}),
          };
        }
        return out;
      }),
    traceCtx,
  );
}

export async function executeSleep(
  ctx: KernelContext,
  rawMs: unknown,
  traceCtx?: TraceCallContext,
) {
  const [ms] = parseArgOrThrow(ctx, SleepArgsSchema, [rawMs], "sleep");
  if (traceCtx) traceCtx.args = { ms };

  await abortableSleep(ms, ctx.activeScope?.signal, () =>
    ctx.kernelError(
      TeaError.cancelled("sleep cancelled because the run or session ended."),
      "sleep",
    ),
  );
  const out = { sleptMs: ms };
  if (traceCtx) traceCtx.result = out;
  return out;
}
