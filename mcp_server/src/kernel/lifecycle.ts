import { abortableSleep, raceWithAbort, runWithAbortSignal } from "../abort.js";
import {
  DeviceError,
  ProviderRuntimeInfo,
  currentForegroundField,
  isIosPlatform,
} from "../device/types.js";
import { PressKey, validateOpenUrl } from "../params.js";
import {
  CloseAppArgsSchema,
  IsAccessibilityReadyArgsSchema,
  ListAppsOptionsSchema,
  OpenAppArgsSchema,
  OpenUrlArgsSchema,
  SleepArgsSchema,
  TEA_METHOD_NAMES,
  formatZodError,
} from "../protocol/index.js";
import { filterAppsByQuery } from "../reply.js";
import { formatDurationSec } from "../timeline.js";
import { KernelContext, TraceCallContext, sanitizeTraceValue } from "./types.js";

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

export async function executeGetCapabilities(
  ctx: KernelContext,
  traceCtx?: TraceCallContext,
) {
  const active = ctx.server.sessions.getActive();
  const caps = active ? active.provider.capabilities() : null;
  const fgField = active
    ? currentForegroundField(active.platform, active.currentPage)
    : {};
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
  if (active && !active.closed && active.provider.runtimeInfo) {
    try {
      runtimeInfo = await raceWithAbort(
        runWithAbortSignal(activeSignal, () => active.provider.runtimeInfo!(active.connection)),
        activeSignal,
        () => DeviceError.timeout("Operation cancelled because the run or session ended."),
      );
    } catch (err) {
      if (activeSignal?.aborted || active.closed) {
        throw ctx.kernelError(
          err instanceof DeviceError
            ? err
            : DeviceError.timeout("Operation cancelled because the run or session ended."),
          "getCapabilities",
        );
      }
      runtimeInfo = null;
    }
  }

  let helperReachable = false;
  if (active && !active.closed) {
    if (active.provider.isHelperReachable) {
      try {
        helperReachable = await raceWithAbort(
          runWithAbortSignal(activeSignal, () =>
            active.provider.isHelperReachable!(active.connection, 1500),
          ),
          activeSignal,
          () => DeviceError.timeout("Operation cancelled because the run or session ended."),
        );
      } catch (err) {
        if (activeSignal?.aborted || active.closed) {
          throw ctx.kernelError(
            err instanceof DeviceError
              ? err
              : DeviceError.timeout("Operation cancelled because the run or session ended."),
            "getCapabilities",
          );
        }
        helperReachable = false;
      }
    } else {
      helperReachable = true;
    }
  }

  const hasHardwareKeyboardConnected = runtimeInfo?.hardwareKeyboardConnected !== undefined;
  const out = {
    platform: active?.platform ?? null,
    activeSession: active !== null,
    helperReachable,
    ...fgField,
    runDir: active?.runDir.relative ?? null,
    visionConfigured: ctx.server.hasJevService(),
    supportedKeys: caps ? [...caps.supportedKeys] : ([] as PressKey[]),
    supportsAppEntry: caps ? caps.supportsAppEntry : false,
    supportsInputAppend: caps ? caps.supportsInputAppend : false,
    supportsElementRef: caps ? caps.supportsElementRef : false,
    ...(hasHardwareKeyboardConnected
      ? { hardwareKeyboardConnected: runtimeInfo!.hardwareKeyboardConnected }
      : {}),
    methods,
  };

  if (traceCtx) {
    traceCtx.args = {};
    traceCtx.result = {
      platform: out.platform,
      activeSession: out.activeSession,
      helperReachable: out.helperReachable,
      visionConfigured: out.visionConfigured,
      supportedKeys: out.supportedKeys,
      supportsAppEntry: out.supportsAppEntry,
      supportsInputAppend: out.supportsInputAppend,
      supportsElementRef: out.supportsElementRef,
      ...(hasHardwareKeyboardConnected
        ? { hardwareKeyboardConnected: runtimeInfo!.hardwareKeyboardConnected }
        : {}),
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

  const parsed = ListAppsOptionsSchema.safeParse(rawOpts ?? {});
  if (!parsed.success) {
    throw ctx.invalidArg("listApps", formatZodError(rawOpts ?? {}, parsed.error, "listApps"));
  }
  const includeSystem = parsed.data.includeSystemApps ?? false;
  const query = parsed.data.query;
  if (traceCtx) {
    traceCtx.args = { includeSystem, ...(query ? { query } : {}) };
  }

  return ctx.serializeSession(session, () =>
    ctx.wrapDeviceCall("listApps", async () => {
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

  const parsed = OpenAppArgsSchema.safeParse([rawAppId, rawOpts]);
  if (!parsed.success) {
    throw ctx.invalidArg("openApp", formatZodError([rawAppId, rawOpts], parsed.error, "openApp"));
  }
  const [appId, opts] = parsed.data;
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

  return ctx.serializeSession(session, async () => {
    const out = await ctx.runAction(
      session,
      "openApp",
      `openApp(${appId})`,
      { kind: "launch", appId, ...(entry ? { entry } : {}) },
      undefined,
      traceCtx,
    );
    if (traceCtx) traceCtx.result = sanitizeTraceValue(out);
    return out;
  }, traceCtx);
}

export async function executeCloseApp(
  ctx: KernelContext,
  rawAppId: unknown,
  traceCtx?: TraceCallContext,
) {
  const session = ctx.requireSession();
  ctx.markTouched();

  const parsed = CloseAppArgsSchema.safeParse([rawAppId]);
  if (!parsed.success) {
    throw ctx.invalidArg("closeApp", formatZodError([rawAppId], parsed.error, "closeApp"));
  }
  const [appId] = parsed.data;
  if (traceCtx) traceCtx.args = { appId };

  return ctx.serializeSession(session, async () => {
    const out = await ctx.runAction(
      session,
      "closeApp",
      `closeApp(${appId})`,
      { kind: "stop", appId },
      undefined,
      traceCtx,
    );
    if (traceCtx) traceCtx.result = sanitizeTraceValue(out);
    return out;
  }, traceCtx);
}

export async function executeOpenUrl(
  ctx: KernelContext,
  rawUrl: unknown,
  traceCtx?: TraceCallContext,
) {
  const session = ctx.requireSession();
  ctx.markTouched();

  const parsed = OpenUrlArgsSchema.safeParse([rawUrl]);
  if (!parsed.success) {
    throw ctx.invalidArg("openUrl", formatZodError([rawUrl], parsed.error, "openUrl"));
  }
  let validatedUrl: string;
  try {
    validatedUrl = validateOpenUrl(parsed.data[0]);
  } catch (err) {
    throw ctx.kernelError(
      err instanceof DeviceError
        ? err
        : DeviceError.failure("invalid_argument", err instanceof Error ? err.message : String(err)),
      "openUrl",
    );
  }
  if (traceCtx) traceCtx.args = { url: validatedUrl };

  return ctx.serializeSession(session, async () => {
    const out = await ctx.runAction(
      session,
      "openUrl",
      `openUrl(${JSON.stringify(validatedUrl)})`,
      { kind: "open_url", url: validatedUrl },
      undefined,
      traceCtx,
    );
    if (traceCtx) traceCtx.result = sanitizeTraceValue(out);
    return out;
  }, traceCtx);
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
  const parsed = IsAccessibilityReadyArgsSchema.safeParse([args[0]]);
  if (!parsed.success) {
    throw ctx.invalidArg(
      "isAccessibilityReady",
      formatZodError([args[0]], parsed.error, "isAccessibilityReady"),
    );
  }
  const targetApp = parsed.data[0] ?? null;

  const providerFn = session.provider.isAccessibilityReady;
  if (!providerFn) {
    throw ctx.kernelError(
      DeviceError.command("isAccessibilityReady() is not supported by the active device provider."),
      "isAccessibilityReady",
    );
  }
  ctx.markTouched();

  return ctx.serializeSession(session, () => {
    if (traceCtx) traceCtx.args = targetApp !== null ? { appId: targetApp } : {};
    return ctx.wrapDeviceCall("isAccessibilityReady", async () => {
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
    });
  }, traceCtx);
}

export async function executeSleep(
  ctx: KernelContext,
  rawMs: unknown,
  traceCtx?: TraceCallContext,
) {
  const parsed = SleepArgsSchema.safeParse([rawMs]);
  if (!parsed.success) {
    throw ctx.invalidArg("sleep", formatZodError([rawMs], parsed.error, "sleep"));
  }
  const [ms] = parsed.data;
  if (traceCtx) traceCtx.args = { ms };

  await abortableSleep(ms, ctx.activeScope?.signal, () =>
    ctx.kernelError(
      DeviceError.timeout("sleep cancelled because the run or session ended."),
      "sleep",
    ),
  );
  const out = { sleptMs: ms };
  if (traceCtx) traceCtx.result = out;
  return out;
}
