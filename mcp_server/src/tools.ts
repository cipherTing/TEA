import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { raceWithAbort, runWithAbortSignal } from "./abort.js";
import {
  foregroundField,
  foregroundHeader,
  platformOsFamily,
  type TargetPlatform,
} from "./device/types.js";
import { isTimeoutOrCancelled, TeaError } from "./errors.js";
import { errorDetail } from "./failure.js";
import { buildApiReference } from "./guidance.js";
import {
  type LandingParams,
  LandingParamsSchema,
  type PreflightParams,
  PreflightParamsSchema,
  type TeaGetApiReferenceParams,
  TeaGetApiReferenceParamsSchema,
  type TeaRunCodeParams,
  TeaRunCodeParamsSchema,
  toPortableMcpSchema,
} from "./params.js";
import { formatSystemReminder } from "./repl/manager.js";
import { errorReply, okReply, type ToolCallResult } from "./reply.js";
import { formatLocalIsoTimestamp, RunDir } from "./run-dir.js";
import type { TeaServer } from "./server.js";
import type { Session } from "./session.js";

const VISION_UNAVAILABLE_REMINDER =
  "Visual localization is not configured for this session; do not call tea.fastFindByImage().";

const IOS_SIMULATOR_HARDWARE_KEYBOARD_REMINDER =
  'iOS Simulator has "Connect Hardware Keyboard" enabled (hardwareKeyboardConnected=true). STOP before operating the device and inform the user: while enabled, tapping input fields suppresses the on-screen software keyboard, so keyboard-driven floating inputs, accessory toolbars, and layout-avoidance behaviors may never appear—risking false App bug reports. Ask the user to disable it in Simulator via Shift+Cmd+K (I/O -> Keyboard -> Connect Hardware Keyboard) before proceeding, or confirm if they want to continue with it enabled.';

async function rollbackPreflightSession(server: TeaServer, session: Session): Promise<void> {
  await server.sessions.stopAsync(session).catch(() => false);
  await session.close().catch(() => undefined);
  await rm(session.runDir.absPath(), { recursive: true, force: true }).catch(() => undefined);
}

function scheduleLifecycle(
  server: TeaServer,
  name: "preflight" | "landing",
  signal: AbortSignal | undefined,
  change: () => Promise<ToolCallResult>,
): Promise<ToolCallResult> {
  const cancelled = () => TeaError.cancelled(`${name} cancelled.`);
  if (signal?.aborted) return Promise.resolve(errorReply(errorDetail(cancelled(), name)));
  const queued = server.sessions.transitioning;
  const task = server.sessions.duringSessionChange(change);
  // A cancelled waiter can return immediately. Its slot still checks the signal
  // when it reaches the front, so later calls cannot overtake the previous one.
  if (!queued || !signal) return task;
  return raceWithAbort(task, signal, cancelled).catch((err: unknown) => {
    if (signal.aborted) return errorReply(errorDetail(cancelled(), name));
    throw err;
  });
}

export async function executePreflight(
  server: TeaServer,
  params: PreflightParams,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  // Reject invalid workspaces before blocking work in a healthy session.
  try {
    RunDir.resolveRoot(params.workspace_root);
  } catch (err) {
    if (err instanceof TeaError) return errorReply(errorDetail(err, "preflight"));
    throw err;
  }
  return scheduleLifecycle(server, "preflight", signal, () =>
    performPreflight(server, params, signal),
  );
}

async function performPreflight(
  server: TeaServer,
  params: PreflightParams,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  if (signal?.aborted) {
    return errorReply(errorDetail(TeaError.cancelled("preflight cancelled."), "preflight"));
  }

  let createdSession: Session | null = null;
  try {
    const { session, replacedRunDir } = await server.sessions.start(params, signal, {
      onStarting: async (sig) => {
        await server.repl.reset(sig);
      },
    });
    createdSession = session;

    if (signal?.aborted) {
      await rollbackPreflightSession(server, session);
      return errorReply(errorDetail(TeaError.cancelled("preflight cancelled."), "preflight"));
    }

    const runtimeInfo = session.provider.runtimeInfo
      ? await raceWithAbort(
          runWithAbortSignal(signal, () => {
            const fn = session.provider.runtimeInfo;
            return fn ? fn.call(session.provider, session.connection) : Promise.resolve(null);
          }),
          signal,
          () => TeaError.cancelled("preflight cancelled."),
        ).catch((err) => {
          if (signal?.aborted || isTimeoutOrCancelled(err)) throw err;
          session.recordPollWarning("preflight.runtimeInfo", err);
          return null;
        })
      : null;

    if (signal?.aborted) {
      await rollbackPreflightSession(server, session);
      return errorReply(errorDetail(TeaError.cancelled("preflight cancelled."), "preflight"));
    }

    const visionConfigStatus = server.getJevConfigStatus();
    const preflightWarnings = [...session.warnings];
    const preflightReminders: string[] = [];
    if (replacedRunDir !== null) {
      preflightReminders.push(
        `Replaced unclosed prior session (${replacedRunDir}), preserved its run records, and cleared persistent REPL variables.`,
      );
    }
    if (visionConfigStatus.status !== "configured") {
      preflightWarnings.push(VISION_UNAVAILABLE_REMINDER);
      preflightReminders.push(VISION_UNAVAILABLE_REMINDER);
    }
    if (runtimeInfo?.hardwareKeyboardConnected === true) {
      preflightWarnings.push(IOS_SIMULATOR_HARDWARE_KEYBOARD_REMINDER);
      preflightReminders.push(IOS_SIMULATOR_HARDWARE_KEYBOARD_REMINDER);
    }

    session.runDir.appendTrace({
      type: "session_start",
      session_id: session.id,
      goal: params.goal,
      platform: session.platform,
      device: session.connection.serial,
      ...foregroundField(session.platform, session.currentPage),
      vision_config_status: visionConfigStatus.status,
      ...(visionConfigStatus.status === "incomplete"
        ? {
            vision_config_missing: visionConfigStatus.missing,
            vision_config_invalid: visionConfigStatus.invalid,
          }
        : {}),
      ...(runtimeInfo?.hardwareKeyboardConnected !== undefined
        ? { hardware_keyboard_connected: runtimeInfo.hardwareKeyboardConnected }
        : {}),
      ...(replacedRunDir !== null ? { replaced_run_dir: replacedRunDir } : {}),
      ...(preflightWarnings.length > 0 ? { warnings: preflightWarnings } : {}),
    });
    await session.runDir.flush();

    const lines = [
      `session_id: ${session.id}`,
      `run_id: ${session.runDir.runId}`,
      `started_at: ${session.runDir.startedAt}`,
      `platform: ${session.platform}`,
      `device: ${session.connection.serial}`,
      foregroundHeader(session.platform, session.currentPage),
      session.runDir.notice(),
    ];
    if (session.warnings.length > 0) {
      lines.push(...session.warnings);
    }
    if (preflightReminders.length > 0) {
      lines.push("", formatSystemReminder(preflightReminders));
    }

    return okReply(lines.join("\n"));
  } catch (err) {
    if (createdSession) {
      await rollbackPreflightSession(server, createdSession);
    }
    const msg = err instanceof Error ? err.message : String(err);
    const teaErr =
      err instanceof TeaError
        ? err
        : signal?.aborted
          ? TeaError.cancelled("preflight cancelled.", { cause: err })
          : TeaError.command(msg, { cause: err });
    return errorReply(errorDetail(teaErr, "preflight"));
  }
}

export async function executeLanding(
  server: TeaServer,
  params: LandingParams,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  return scheduleLifecycle(server, "landing", signal, () => performLanding(server, params, signal));
}

async function performLanding(
  server: TeaServer,
  params: LandingParams,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  if (signal?.aborted) {
    return errorReply(errorDetail(TeaError.cancelled("landing cancelled."), "landing"));
  }

  let session: Session;
  try {
    session = server.sessions.requireActive();
  } catch (err) {
    const teaErr =
      err instanceof TeaError
        ? err
        : TeaError.command(err instanceof Error ? err.message : String(err), { cause: err });
    return errorReply(errorDetail(teaErr, "landing"));
  }

  let warning: string | undefined;
  try {
    await server.repl.interruptActiveRun(signal);
    await session.serialize(async () => {
      if (!signal?.aborted && !session.closed) {
        await session.pollDeviceEvents().catch((err) => {
          if (!signal?.aborted && !session.closed) {
            session.recordPollWarning("landing.pollDeviceEvents", err);
          }
        });
      }
      if (!signal?.aborted && !session.closed) {
        await session.provider
          .perform(session.connection, "landing", { reason: params.reason, note: params.note })
          .catch((err) => {
            if (!signal?.aborted && !session.closed) {
              session.recordPollWarning("landing.perform", err);
              warning = "Device did not confirm session closure.";
            }
            return "";
          });
      }
    }, signal);
  } catch (err) {
    const teaErr =
      err instanceof TeaError
        ? err
        : signal?.aborted
          ? TeaError.cancelled("landing cancelled.", { cause: err })
          : TeaError.command(err instanceof Error ? err.message : String(err), { cause: err });
    return errorReply(errorDetail(teaErr, "landing"));
  }

  if (signal?.aborted) {
    return errorReply(errorDetail(TeaError.cancelled("landing cancelled."), "landing"));
  }

  try {
    session.runDir.appendTrace({
      type: "session_end",
      reason: params.reason,
      note: params.note,
      ...(warning ? { warning } : {}),
    });
    await session.runDir.flush();
  } catch (err) {
    session.recordPollWarning("landing.trace", err);
  }

  // CAS stop: never tear down a concurrent newer session that replaced `session`.
  if (await server.sessions.stopAsync(session)) {
    await server.repl.reset().catch((err) => session.recordPollWarning("landing.replReset", err));
  }

  const endedAtMs = Date.now();
  const endedAt = formatLocalIsoTimestamp(new Date(endedAtMs));
  const durationS = session.runDir.elapsedSeconds(endedAtMs);
  const traceFile = session.runDir.traceRelPath();
  const shotsDir = session.runDir.shotsRelPath();
  const treesDir = session.runDir.treesRelPath();
  const logsDir = session.runDir.logsRelPath();
  const resultRel = `${session.runDir.relative}/result.md`;
  const hasResultMd = existsSync(path.join(session.runDir.absPath(), "result.md"));
  const closingReminders = [
    `Session closed for goal ("${session.goal}"). Follow the TEA Skill closing workflow to finalize ${resultRel} and any App Map updates, reconciling facts against ${traceFile}, ${shotsDir}, ${treesDir}, and ${logsDir}.`,
    ...(!hasResultMd
      ? [
          `${resultRel} is not present yet; write it using run_id=${session.runDir.runId}, platform=${platformOsFamily(session.platform)}, started_at=${session.runDir.startedAt}, ended_at=${endedAt}.`,
        ]
      : []),
  ];
  const lines = [
    "status: closed",
    ...(warning ? [`warning: ${warning}`] : []),
    `run_id: ${session.runDir.runId}`,
    `device: ${session.connection.serial}`,
    `started_at: ${session.runDir.startedAt}`,
    `ended_at: ${endedAt}`,
    `duration_s: ${durationS}`,
    `goal: ${session.goal}`,
    `reason: ${params.reason}`,
    `note: ${params.note}`,
    `run_dir: ${session.runDir.relative}`,
    `trace_file: ${traceFile}`,
    `shots_dir: ${shotsDir}`,
    `trees_dir: ${treesDir}`,
    `logs_dir: ${logsDir}`,
    "",
    formatSystemReminder(closingReminders),
  ];
  return okReply(lines.join("\n"));
}

export async function executeGetApiReference(
  server: TeaServer,
  params: TeaGetApiReferenceParams,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  if (signal?.aborted) {
    return errorReply(
      errorDetail(TeaError.cancelled("tea_get_api_reference cancelled."), "tea_get_api_reference"),
    );
  }

  const active = server.sessions.getActive();
  let targetPlatform: TargetPlatform;
  let requestedPlatform: TargetPlatform | undefined;

  if (active && !active.closed) {
    targetPlatform = active.platform;
    if (params.platform && params.platform !== active.platform) {
      requestedPlatform = params.platform;
    }
    active.runDir.appendTrace({
      type: "tool",
      op: "tea_get_api_reference",
      ok: true,
      platform: targetPlatform,
      ...(requestedPlatform ? { requested_platform: requestedPlatform } : {}),
    });
    await active.runDir.flush();
  } else if (params.platform) {
    targetPlatform = params.platform;
  } else {
    return errorReply(
      errorDetail(
        TeaError.failure(
          "invalid_argument",
          "tea_get_api_reference requires `platform` when no device session is active (call `preflight` first, then call `tea_get_api_reference({})`; `tea.map.*` queries do not require `tea_get_api_reference`).",
        ),
        "tea_get_api_reference",
      ),
    );
  }

  return okReply(
    buildApiReference(
      { hasJevService: () => server.hasJevService() },
      targetPlatform,
      requestedPlatform ? { requestedPlatform } : undefined,
    ),
  );
}

export async function executeRunCode(
  server: TeaServer,
  params: TeaRunCodeParams,
  signal?: AbortSignal,
  prepare?: () => Promise<void>,
): Promise<ToolCallResult> {
  return server.repl.runCode(
    {
      code: params.code,
      description: params.description,
      timeoutMs: params.timeout_ms,
    },
    signal,
    prepare,
  );
}

/**
 * Registers all 4 TEA tools on an official MCP SDK v2 `McpServer` in canonical
 * order using Zod v4 Standard Schemas and pure `content[]` results (no
 * `outputSchema` / `structuredContent`).
 */
export function registerTeaTools(
  mcpServer: McpServer,
  server: TeaServer,
  beforeRunCode?: (ctx: ServerContext) => Promise<void>,
): void {
  mcpServer.registerTool(
    "preflight",
    {
      title: "Start Test Session",
      description:
        "Start a device testing session and workspace run directory (call after confirming the test plan with the user). Pass the caller's current workspace path as `workspace_root` (or a user-specified directory created first; never scan parent or home folders) plus a verifiable `goal`. Clears prior runtime variables and queued work, replaces any open session while preserving its run directory, binds the session until `landing`, and returns the session metadata (`run_id`, `started_at`, `platform`, `device`, current foreground), run paths, warnings, and any environment reminders. Call `tea_get_api_reference` separately whenever you need the `tea.*` runtime API reference.",
      inputSchema: toPortableMcpSchema(PreflightParamsSchema),
      annotations: {
        title: "Start Test Session",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args, ctx) => executePreflight(server, args, ctx.mcpReq.signal),
  );

  mcpServer.registerTool(
    "landing",
    {
      title: "End Test Session",
      description:
        "Close the active device testing session once testing or exploration is completed or blocked. Preserves `runs/<run_id>/` (`trace.jsonl`, `shots/`, `trees/`, `logs/`), resets REPL memory, warns if the device did not confirm closure, and returns `run_id`, `device`, timestamps (`started_at`, `ended_at`, `duration_s`), `goal`, run paths, and a closing `<system-reminder>`.",
      inputSchema: toPortableMcpSchema(LandingParamsSchema),
      annotations: {
        title: "End Test Session",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args, ctx) => executeLanding(server, args, ctx.mcpReq.signal),
  );

  mcpServer.registerTool(
    "tea_get_api_reference",
    {
      title: "Get TEA Runtime API Reference",
      description:
        "Return the runtime API reference and examples for the active or requested platform. Read after `preflight` before device interaction, on platform changes or when the reference leaves context.",
      inputSchema: toPortableMcpSchema(TeaGetApiReferenceParamsSchema),
      annotations: {
        title: "Get TEA Runtime API Reference",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args, ctx) => executeGetApiReference(server, args, ctx.mcpReq.signal),
  );

  mcpServer.registerTool(
    "tea_run_code",
    {
      title: "Run TEA Orchestration Code",
      description:
        "Execute TS/JS with the TEA API. Top-level bindings persist between calls until preflight or landing. `tea.map.*` and `tea.getCapabilities()` work before `preflight`. See `tea_get_api_reference` for the runtime contract.",
      inputSchema: toPortableMcpSchema(TeaRunCodeParamsSchema),
      annotations: {
        title: "Run TEA Orchestration Code",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args, ctx) => {
      return executeRunCode(
        server,
        args,
        ctx.mcpReq.signal,
        beforeRunCode && (() => beforeRunCode(ctx)),
      );
    },
  );
}
