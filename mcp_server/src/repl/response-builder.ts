import { readFile } from "node:fs/promises";
import { KernelRunScope, formatDelaySec } from "../kernel.js";
import { ImageContent, ToolCallResult, ToolContentBlock } from "../reply.js";
import type { TeaServer } from "../server.js";
import {
  RunTimelineEntry,
  collapseRunTimelineEntries,
  formatDurationSec,
  formatRunTimelineEntry,
  formatTimelineDelta,
  sortRunTimelineEntries,
} from "../timeline.js";
import type { WorkerImageRef } from "./worker-client.js";

export interface StreamedOutputRecord {
  hostEpochMs: number;
  orderSeq: number;
  text: string;
  images: WorkerImageRef[];
}

export function formatErrorWithCode(message: string, code?: string): string {
  const cleanCode = code?.trim();
  const prefix =
    cleanCode && !message.startsWith(`[${cleanCode}]`) ? `[${cleanCode}] ` : "";
  return `${prefix}${message}`;
}

export function formatWorkerError(error: {
  name: string;
  message: string;
  code?: string;
}): string {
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
    isError: true,
    content: [
      {
        type: "text",
        text: `status: error (0.0s)\nerror: ${formatErrorWithCode(message, "timeout")}`,
      },
    ],
  };
}

export function formatSystemReminder(lines: readonly string[]): string {
  if (lines.length === 0) return "";
  return `<system-reminder>\n${lines.map((l) => `- ${l}`).join("\n")}\n</system-reminder>`;
}

export function collectReminders(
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

  if (scope.userInteractionCount > 0) {
    reminders.push(
      "Manual user interaction was detected on the device; the UI or app state may have changed — verify the current state before relying on earlier observations.",
    );
  }

  if (scope.uiTreeThrottleCount > 0) {
    const minMs = scope.uiTreeThrottleMinIntervalMs;
    if (scope.uiTreeThrottleCount === 1) {
      reminders.push(
        `uiTree() was throttled (minimum interval ${minMs}ms between consecutive uiTree() calls with no UI action in between, waited ${scope.uiTreeThrottleTotalMs}ms). Avoid rapid consecutive uiTree() calls: reuse the last snap instead of re-reading before each lookup, and pause >= ${minMs}ms between polling checks.`,
      );
    } else {
      reminders.push(
        `uiTree() was throttled ${scope.uiTreeThrottleCount} times (minimum interval ${minMs}ms between consecutive uiTree() calls with no UI action in between, waited ${formatDelaySec(scope.uiTreeThrottleTotalMs)} total). Avoid rapid consecutive uiTree() calls: reuse the last snap instead of re-reading before each lookup, and pause >= ${minMs}ms between polling checks.`,
      );
    }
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
  shotSession: ReturnType<TeaServer["sessions"]["getActive"]>,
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
    if (!issued) {
      const msg = `[image unavailable: unknown or expired screenshot handle (${ref.id})]`;
      unavailableById.set(ref.id, msg);
      resolvedText = resolvedText.replaceAll(token, msg);
      continue;
    }
    try {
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
  server: TeaServer;
  ok: boolean;
  formattedError?: string;
  scope: KernelRunScope;
  outputs: readonly StreamedOutputRecord[];
  replState: "preserved" | "cleared";
  priorStateCleared: boolean;
  startedAt: number;
  traceSession: ReturnType<TeaServer["sessions"]["getActive"]>;
}): Promise<ToolCallResult> {
  const {
    server,
    ok,
    formattedError,
    scope,
    outputs,
    replState,
    priorStateCleared,
    startedAt,
    traceSession,
  } = opts;
  const durationMs = Date.now() - startedAt;
  const reminders = collectReminders(scope, replState, priorStateCleared);

  const toDeviceEpoch = (hostMs: number): number =>
    scope.session ? scope.session.toDeviceEpochMs(hostMs) : hostMs;

  const entries: RunTimelineEntry[] = [];
  for (const call of scope.calls) {
    if (call.kind === "action") {
      entries.push({
        kind: "action",
        epochMs: toDeviceEpoch(call.hostEpochMs),
        orderSeq: call.orderSeq,
        label: call.label,
        ok: call.ok,
        ...(call.errorCode !== undefined ? { errorCode: call.errorCode } : {}),
        ...(call.warning !== undefined ? { warning: call.warning } : {}),
        durationMs: call.durationMs,
      });
    } else {
      entries.push({
        kind: "call",
        epochMs: toDeviceEpoch(call.hostEpochMs),
        orderSeq: call.orderSeq,
        op: call.op,
        detail: call.detail,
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

  const shotSession =
    scope.session && !scope.session.closed
      ? scope.session
      : server.sessions.getActive();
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

  const flushLines = () => {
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
  }

  return { isError: !ok, content };
}
