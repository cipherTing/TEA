import { readFile } from "node:fs/promises";
import type { FailureCode } from "../errors.js";
import { formatDelaySec, type KernelRunScope } from "../kernel.js";
import type { ImageContent, ToolCallResult, ToolContentBlock } from "../reply.js";
import type { Session } from "../session.js";
import {
  collapseRunTimelineEntries,
  formatDurationSec,
  formatRunTimelineEntry,
  formatTimelineDelta,
  type RunTimelineEntry,
  sortRunTimelineEntries,
} from "../timeline.js";
import type { SerializedWorkerError, WorkerImageRef } from "./ipc-protocol.js";

// Report script and UI failures in the body so clients can still display
// streamed evidence. Unrecognized RPC failures remain tool errors.
const ACTION_FAILURES: ReadonlySet<string> = new Set<FailureCode>([
  "app_not_ready",
  "wait_timeout",
  "element_not_found",
  "stale_element",
  "target_occluded",
  "no_focus",
  "not_editable",
  "set_text_rejected",
  "set_text_failed",
  "clipboard_failed",
  "key_failed",
  "unsupported_key",
  "screen_geometry_changed",
  "bad_request",
  "interrupted",
  "invalid_argument",
  "invalid_selector",
  "vision_not_configured",
  "vision_target_not_found",
]);

function isRunToolError(
  failure: Pick<SerializedWorkerError, "origin" | "code"> | undefined,
): boolean {
  if (!failure || failure.origin === "script") return false;
  if (failure.origin === "action_rejected") return failure.code !== "command_failed";
  return failure.origin === "host" || !ACTION_FAILURES.has(failure.code ?? "");
}

export interface StreamedOutputRecord {
  hostEpochMs: number;
  orderSeq: number;
  text: string;
  images: WorkerImageRef[];
}

export function formatErrorWithCode(message: string, code?: string): string {
  const cleanCode = code?.trim();
  const prefix = cleanCode && !message.startsWith(`[${cleanCode}]`) ? `[${cleanCode}] ` : "";
  return `${prefix}${message}`;
}

function formatWorkerError(error: SerializedWorkerError): string {
  const cleanCode = error.code?.trim();
  if (cleanCode) {
    return formatErrorWithCode(error.message, cleanCode);
  }
  const cleanName = error.name?.trim() || "Error";
  const cleanMsg = error.message ?? "";
  if (!cleanMsg) {
    return cleanName;
  }
  if (cleanName !== "Error" && !cleanMsg.startsWith(`${cleanName}:`)) {
    return `${cleanName}: ${cleanMsg}`;
  }
  return cleanMsg;
}

export function cancelledRunResult(message: string): ToolCallResult {
  return {
    isError: isRunToolError({ origin: "host" }),
    content: [
      {
        type: "text",
        text: `status: error (0.0s)\nerror: ${formatErrorWithCode(message, "timeout")}`,
      },
    ],
  };
}

export function raceQueuedRun(
  run: Promise<ToolCallResult>,
  signal: AbortSignal | undefined,
  hasStarted: () => boolean,
  description: string,
): Promise<ToolCallResult> {
  if (!signal) return run;
  return new Promise<ToolCallResult>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => signal.removeEventListener("abort", onQueuedAbort);
    const onQueuedAbort = (): void => {
      if (settled || hasStarted()) return;
      settled = true;
      cleanup();
      resolve(cancelledRunResult(`tea_run_code cancelled while queued (${description}).`));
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

export function resolveRunErrorCode(
  err: unknown,
  isCancelled: boolean,
  timedOut: boolean,
): string | undefined {
  if (err && typeof err === "object" && "code" in err && typeof err.code === "string") {
    return err.code;
  }
  return isCancelled || timedOut ? "timeout" : undefined;
}

const DEFAULT_RUN_TIMEOUT_MS = 120_000;
const MAX_RUN_TIMEOUT_MS = 600_000;

export function normalizeRunTimeoutMs(raw?: number): number {
  return Math.min(MAX_RUN_TIMEOUT_MS, Math.max(100, Math.round(raw ?? DEFAULT_RUN_TIMEOUT_MS)));
}

export function buildTranspileErrorResult(
  durationMs: number,
  message: string,
  origin: "script" | "host",
  priorStateCleared: boolean,
): { result: ToolCallResult; reminders: string[] } {
  const reminders = priorStateCleared
    ? ["Prior REPL runtime state had been cleared; previously declared bindings no longer exist."]
    : [];
  const header = `status: error (${formatDurationSec(durationMs)})\nerror: ${message}`;
  return {
    reminders,
    result: {
      isError: isRunToolError({ origin }),
      content: [
        {
          type: "text",
          text: reminders.length > 0 ? `${header}\n\n${formatSystemReminder(reminders)}` : header,
        },
      ],
    },
  };
}

export function formatSystemReminder(lines: readonly string[]): string {
  if (lines.length === 0) return "";
  return `<system-reminder>\n${lines.map((l) => `- ${l}`).join("\n")}\n</system-reminder>`;
}

function collectReminders(
  scope: KernelRunScope,
  replState: "preserved" | "cleared",
  priorStateCleared: boolean,
): string[] {
  const reminders: string[] = [];

  for (const c of scope.crashes) {
    reminders.push(`Crash detected during run: ${c}`);
  }
  for (const a of scope.anrs) {
    reminders.push(`ANR detected during run: ${a}`);
  }
  for (const w of scope.watchdogs) {
    reminders.push(`Watchdog termination detected during run: ${w}`);
  }

  if (scope.crashes.length || scope.anrs.length || scope.watchdogs.length) {
    reminders.push("Report the failure. Never silently restart the app to hide it.");
  }

  if (scope.userInteractionCount > 0) {
    reminders.push(
      "Manual user interaction was detected on the device; the UI or app state may have changed — verify the current state before relying on earlier observations.",
    );
  }

  if (scope.uiTreeThrottleCount > 0) {
    const count = scope.uiTreeThrottleCount;
    const total = scope.uiTreeThrottleTotalMs;
    const times = count === 1 ? "" : ` ${count} times`;
    const waited = count === 1 ? `${total}ms` : `${formatDelaySec(total)} total`;
    reminders.push(
      `uiTree() was throttled${times} (minimum interval ${scope.uiTreeThrottleMinIntervalMs}ms, waited ${waited}). Reuse existing snapshots—including waitFor(..., { includeSnapshot: true }).snapshot—instead of calling uiTree() right after waitFor(); use tea.waitFor() for delayed UI targets.`,
    );
  }

  if (replState === "cleared" || priorStateCleared) {
    reminders.push(
      "REPL runtime state was cleared (timeout or worker termination); re-declare variables needed for subsequent calls.",
    );
  }

  return reminders;
}

async function resolveInspectImages(
  rawText: string,
  refs: readonly WorkerImageRef[],
  shotSession: Session | null,
  attachedImageIds: Set<string>,
  unavailableById: Map<string, string>,
  entryImages: ImageContent[],
  inspectedImagesRel: string[],
): Promise<string> {
  if (refs.length === 0) return rawText;
  let resolvedText = rawText;
  for (const ref of refs) {
    const token = `[image ${ref.num}: ${ref.relPath}]`;
    const prevUnavailable = unavailableById.get(ref.id);
    if (prevUnavailable !== undefined) {
      resolvedText = resolvedText.replaceAll(token, prevUnavailable);
      continue;
    }
    if (attachedImageIds.has(ref.id)) continue;
    const issued = shotSession?.getIssuedShot(ref.id);
    if (!shotSession || !issued) {
      const msg = `[image unavailable: unknown or expired screenshot handle (${ref.id})]`;
      unavailableById.set(ref.id, msg);
      resolvedText = resolvedText.replaceAll(token, msg);
      continue;
    }
    try {
      await shotSession.runDir.waitForWrites();
      const bytes = await readFile(issued.savedPath);
      attachedImageIds.add(ref.id);
      entryImages.push({
        type: "image",
        data: bytes.toString("base64"),
        mimeType: issued.mimeType,
      });
      inspectedImagesRel.push(issued.runRelPath);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const msg = `[image unavailable: ${issued.relPath} (${errMsg})]`;
      unavailableById.set(ref.id, msg);
      resolvedText = resolvedText.replaceAll(token, msg);
    }
  }
  return resolvedText;
}

export async function buildRunResponse(opts: {
  failure: SerializedWorkerError | undefined;
  scope: KernelRunScope;
  outputs: readonly StreamedOutputRecord[];
  replState: "preserved" | "cleared";
  priorStateCleared: boolean;
  startedAt: number;
  traceSession: Session | null;
}): Promise<ToolCallResult> {
  const { failure, scope, outputs, replState, priorStateCleared, startedAt, traceSession } = opts;
  const ok = failure === undefined;
  const formattedError = failure && formatWorkerError(failure);
  const durationMs = Date.now() - startedAt;
  const reminders = collectReminders(scope, replState, priorStateCleared);

  const toDeviceEpoch = (hostMs: number): number =>
    scope.session ? scope.session.toDeviceEpochMs(hostMs) : hostMs;

  const entries: RunTimelineEntry[] = [];
  for (const call of scope.calls) {
    if (call.kind === "action") {
      if (call.ok) {
        entries.push({
          kind: "action",
          epochMs: toDeviceEpoch(call.hostEpochMs),
          orderSeq: call.orderSeq,
          label: call.label,
          ok: true,
          ...(call.warning !== undefined ? { warning: call.warning } : {}),
          durationMs: call.durationMs,
        });
      } else {
        entries.push({
          kind: "action",
          epochMs: toDeviceEpoch(call.hostEpochMs),
          orderSeq: call.orderSeq,
          label: call.label,
          ok: false,
          errorCode: call.errorCode,
          durationMs: call.durationMs,
        });
      }
    } else {
      entries.push({
        kind: "call",
        epochMs: toDeviceEpoch(call.hostEpochMs),
        orderSeq: call.orderSeq,
        op: call.op,
        detail: call.detail,
        ...(call.warning !== undefined ? { warning: call.warning } : {}),
        ...(call.durationMs !== undefined ? { durationMs: call.durationMs } : {}),
        ...(call.readinessTiming !== undefined ? { readinessTiming: call.readinessTiming } : {}),
      });
    }
  }
  const outputImagesBySeq = new Map<number, WorkerImageRef[]>();
  for (const out of outputs) {
    outputImagesBySeq.set(out.orderSeq, out.images);
    entries.push({
      kind: "inspect",
      epochMs: toDeviceEpoch(out.hostEpochMs),
      orderSeq: out.orderSeq,
      text: out.text,
    });
  }
  scope.deviceEvents.forEach((ev, idx) => {
    entries.push({
      kind: "device",
      epochMs: ev.epochMs,
      orderSeq: 1_000_000 + idx,
      event: ev,
    });
  });

  const sorted = collapseRunTimelineEntries(sortRunTimelineEntries(entries));
  const anchorMs = toDeviceEpoch(scope.runStartHostMs);

  // Never fall back to a concurrent newer session's issued screenshots.
  const shotSession = scope.session && !scope.session.closed ? scope.session : null;
  const attachedImageIds = new Set<string>();
  const unavailableById = new Map<string, string>();
  const inspectedImagesRel: string[] = [];
  const inspectedTextLines: string[] = [];

  const content: ToolContentBlock[] = [];
  const currentLines: string[] = [
    `status: ${ok ? "ok" : "error"} (${formatDurationSec(durationMs)})`,
  ];
  if (!ok && formattedError !== undefined) {
    currentLines.push(`error: ${formattedError}`);
  }

  const flushLines = (): void => {
    if (currentLines.length === 0) return;
    content.push({ type: "text", text: currentLines.join("\n") });
    currentLines.length = 0;
  };

  if (sorted.length > 0) {
    currentLines.push("", "timeline:");
    for (const entry of sorted) {
      const ts = formatTimelineDelta(anchorMs, entry.epochMs);
      if (entry.kind === "inspect") {
        const entryImages: ImageContent[] = [];
        const refs = outputImagesBySeq.get(entry.orderSeq) ?? [];
        const resolvedText = await resolveInspectImages(
          entry.text,
          refs,
          shotSession,
          attachedImageIds,
          unavailableById,
          entryImages,
          inspectedImagesRel,
        );
        inspectedTextLines.push(resolvedText);
        currentLines.push(formatRunTimelineEntry(ts, { ...entry, text: resolvedText }));
        if (entryImages.length > 0) {
          flushLines();
          content.push(...entryImages);
        }
      } else {
        currentLines.push(formatRunTimelineEntry(ts, entry));
      }
    }
  }

  if (reminders.length > 0) {
    if (currentLines.length > 0) currentLines.push("");
    currentLines.push(formatSystemReminder(reminders));
  }

  flushLines();

  if (traceSession && !traceSession.closed && scope.runCodeId !== null) {
    traceSession.runDir.appendTrace({
      type: "run_code_end",
      run_code_id: scope.runCodeId,
      ok,
      duration_ms: durationMs,
      repl_state: replState,
      ...(inspectedTextLines.length > 0 ? { inspected_text: inspectedTextLines } : {}),
      ...(inspectedImagesRel.length > 0 ? { inspected_images: inspectedImagesRel } : {}),
      ...(reminders.length > 0 ? { reminders } : {}),
      ...(formattedError ? { error: formattedError } : {}),
    });
    try {
      await traceSession.runDir.flush();
    } catch (flushErr: unknown) {
      // Non-fatal trace/artifact write error: never fail or duplicate run_code_end for a settled run.
      void flushErr;
    }
  }

  return { isError: isRunToolError(failure), content };
}
