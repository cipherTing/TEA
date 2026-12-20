import { isPlainObject } from "./abort.js";
import { TeaError } from "./errors.js";
import type {
  FastFindResult,
  FastLocateBatchOutput,
  FastLocateTargetSpec,
  JevService,
} from "./jev/service.js";
import { formatZodError } from "./protocol/format-error.js";
import {
  FastFindByImageObjectSchema,
  FastFindByImagePositionalArgsSchema,
} from "./protocol/schemas.js";

export interface VisionServicePort {
  getJevService(): JevService | Promise<JevService>;
}

export interface ScreenshotHandleLike {
  __teaImageId: string;
  __teaRelPath?: string;
  width?: number;
  height?: number;
  format?: string;
  savedPath?: string;
}

export interface ResolvedShotInput {
  bytes: Uint8Array;
  width: number;
  height: number;
  runRelPath?: string;
}

export interface LocateClickTarget {
  x: number;
  y: number;
  expectedWidth?: number;
  expectedHeight?: number;
  description?: string;
}

export interface FastFindExecutionMetadata {
  mode: "single" | "batch";
  targetKeys: string[];
  shotRelPath?: string;
}

export function isScreenshotHandleValue(value: unknown): value is ScreenshotHandleLike {
  return (
    isPlainObject(value) &&
    typeof value.__teaImageId === "string" &&
    value.__teaImageId.trim().length > 0
  );
}

export function extractLocateClickTarget(
  raw: Record<string, unknown>,
  actionLabel = "click",
): LocateClickTarget | null {
  if (raw.kind !== "locate") return null;
  if (raw.ok === false || raw.refused === true) {
    throw TeaError.failure(
      "vision_target_not_found",
      `Cannot ${actionLabel} visual target because localization was refused.`,
    );
  }
  const center = isPlainObject(raw.center) ? raw.center : null;
  const cx =
    center && typeof center.x === "number" && Number.isFinite(center.x) ? center.x : undefined;
  const cy =
    center && typeof center.y === "number" && Number.isFinite(center.y) ? center.y : undefined;
  if (raw.present !== true || cx === undefined || cy === undefined) {
    const prob =
      typeof raw.presenceProbability === "number" && Number.isFinite(raw.presenceProbability)
        ? ` (presenceProbability=${raw.presenceProbability.toFixed(3)})`
        : "";
    throw TeaError.failure(
      "vision_target_not_found",
      `Cannot ${actionLabel} visual target because it was not confidently present${prob}.`,
    );
  }
  const expW =
    typeof raw.expectedWidth === "number" &&
    Number.isFinite(raw.expectedWidth) &&
    raw.expectedWidth > 0
      ? Math.round(raw.expectedWidth)
      : undefined;
  const expH =
    typeof raw.expectedHeight === "number" &&
    Number.isFinite(raw.expectedHeight) &&
    raw.expectedHeight > 0
      ? Math.round(raw.expectedHeight)
      : undefined;
  const desc =
    typeof raw.description === "string" && raw.description.trim()
      ? raw.description.trim()
      : undefined;

  return {
    x: cx,
    y: cy,
    ...(expW !== undefined && expH !== undefined
      ? { expectedWidth: expW, expectedHeight: expH }
      : {}),
    ...(desc ? { description: desc } : {}),
  };
}

function normalizeFastFindArgs(
  rawArg1: unknown,
  rawArg2: unknown,
  rawArg3: unknown,
): {
  shotHandle: ScreenshotHandleLike;
  mode: "single" | "batch";
  targets: Record<string, FastLocateTargetSpec>;
} {
  const args: unknown[] = [rawArg1, rawArg2, rawArg3];
  while (args.length > 0 && args[args.length - 1] === undefined) {
    args.pop();
  }

  const targets = Object.create(null) as Record<string, FastLocateTargetSpec>;

  // Positional form: (shot, target, opts?)
  if (isScreenshotHandleValue(args[0])) {
    const parsed = FastFindByImagePositionalArgsSchema.safeParse(args);
    if (!parsed.success) {
      throw TeaError.failure(
        "invalid_argument",
        formatZodError(args, parsed.error, "fastFindByImage"),
      );
    }
    const [shotHandle, target, extra] = parsed.data;
    targets.target = {
      target,
      ...(extra?.minPresenceProbability !== undefined
        ? { minPresenceProbability: extra.minPresenceProbability }
        : {}),
    };
    return { shotHandle, mode: "single", targets };
  }

  // Object form: ({ shot, target | targets, minPresenceProbability? })
  if (args.length > 1) {
    throw TeaError.failure(
      "invalid_argument",
      "fastFindByImage expects (shot, target, opts?) or ({ shot, target | targets, minPresenceProbability? }).",
    );
  }
  const parsedObj = FastFindByImageObjectSchema.safeParse(args[0]);
  if (!parsedObj.success) {
    throw TeaError.failure(
      "invalid_argument",
      formatZodError(args[0], parsedObj.error, "fastFindByImage"),
    );
  }
  const obj = parsedObj.data;
  const defaultMinProb = obj.minPresenceProbability;
  if ("target" in obj) {
    targets.target = {
      target: obj.target,
      ...(defaultMinProb !== undefined ? { minPresenceProbability: defaultMinProb } : {}),
    };
    return { shotHandle: obj.shot, mode: "single", targets };
  }

  for (const [key, entry] of Object.entries(obj.targets)) {
    if (typeof entry === "string") {
      targets[key] = {
        target: entry,
        ...(defaultMinProb !== undefined ? { minPresenceProbability: defaultMinProb } : {}),
      };
    } else {
      const minProb = entry.minPresenceProbability ?? defaultMinProb;
      targets[key] = {
        target: entry.target,
        ...(minProb !== undefined ? { minPresenceProbability: minProb } : {}),
      };
    }
  }
  return { shotHandle: obj.shot, mode: "batch", targets };
}

export async function executeFastFindByImage(
  port: VisionServicePort,
  rawArg1: unknown,
  rawArg2: unknown,
  rawArg3: unknown,
  resolveHandle: (handle: ScreenshotHandleLike) => Promise<ResolvedShotInput>,
  signal?: AbortSignal,
): Promise<{
  output: FastFindResult | FastLocateBatchOutput;
  meta: FastFindExecutionMetadata;
}> {
  const svc = await port.getJevService();
  const { shotHandle, mode, targets } = normalizeFastFindArgs(rawArg1, rawArg2, rawArg3);

  const resolved = await resolveHandle(shotHandle);
  const batchOut = await svc.locate(
    {
      shot: {
        ref: "screen",
        bytes: resolved.bytes,
        width: resolved.width,
        height: resolved.height,
      },
      targets,
    },
    signal,
  );

  let output: FastFindResult | FastLocateBatchOutput = batchOut;
  if (mode === "single") {
    const single = batchOut.target;
    if (!single) {
      throw TeaError.failure(
        "vision_error",
        "Visual localization did not return a result for target.",
      );
    }
    output = single;
  }

  return {
    output,
    meta: {
      mode,
      targetKeys: Object.keys(targets),
      ...(resolved.runRelPath ? { shotRelPath: resolved.runRelPath } : {}),
    },
  };
}
