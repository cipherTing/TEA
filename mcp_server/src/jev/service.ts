import { isPlainObject } from "../abort.js";
import { TeaError } from "../errors.js";
import { pixelCenter } from "../geometry.js";
import type { CompactBounds } from "../text.js";
import { type McpJevConfig, resolveJevConfig } from "./config.js";
import {
  createVisionRunner,
  type LocateAnswer,
  type LocateQuestion,
  prepareVisionImage,
  type VisionLocateRunner,
} from "./providers.js";

const DEFAULT_PRESENCE_PROBABILITY = 0.75;
const MAX_TARGETS = 8;

interface FastLocateShot {
  ref: string;
  bytes: Uint8Array;
  width: number;
  height: number;
}

export interface FastLocateTargetSpec {
  target: string;
  minPresenceProbability?: number;
}

export interface FastLocateServiceRequest {
  shot: FastLocateShot;
  targets: Record<string, FastLocateTargetSpec>;
}

interface FastPixelPoint {
  x: number;
  y: number;
}

interface FastLocateRefused {
  ok: false;
  kind: "locate";
  refused: true;
  error: string;
}

interface FastLocateSuccess {
  ok: true;
  kind: "locate";
  present: boolean;
  presenceProbability: number;
  confidence?: number;
  box?: CompactBounds;
  center?: FastPixelPoint;
  expectedWidth?: number;
  expectedHeight?: number;
  description?: string;
}

export type FastFindResult = FastLocateSuccess | FastLocateRefused;
export type FastLocateBatchOutput = Record<string, FastFindResult>;

interface CompiledLocateTarget {
  userKey: string;
  presentInternalKey: string;
  boxInternalKey: string;
  threshold: number;
  targetDescription: string;
}

function clampPixel(value: number, max: number): number {
  return max <= 0 ? 0 : Math.min(max, Math.max(0, Math.round(value)));
}

function refusedResult(error: string): FastLocateRefused {
  return { ok: false, kind: "locate", refused: true, error };
}

function formatLocateAnswer(
  item: CompiledLocateTarget,
  shot: FastLocateShot,
  answers: Record<string, LocateAnswer>,
): FastFindResult {
  const presentRaw = Object.hasOwn(answers, item.presentInternalKey)
    ? answers[item.presentInternalKey]
    : undefined;
  if (!presentRaw)
    return refusedResult("Presence check missing from visual localization response.");
  if (presentRaw.type === "refusal") return refusedResult("Visual localization refused by model.");
  if (presentRaw.type !== "noul") {
    return refusedResult(`Unexpected presence answer type "${presentRaw.type}".`);
  }

  const presenceProbability = presentRaw.probability;
  if (presenceProbability < item.threshold) {
    return {
      ok: true,
      kind: "locate",
      present: false,
      presenceProbability,
      expectedWidth: shot.width,
      expectedHeight: shot.height,
      description: item.targetDescription,
    };
  }

  const boxRaw = Object.hasOwn(answers, item.boxInternalKey)
    ? answers[item.boxInternalKey]
    : undefined;
  if (!boxRaw)
    return refusedResult("Bounding box answer missing from visual localization response.");
  if (boxRaw.type === "refusal")
    return refusedResult("Bounding box localization refused by model.");
  if (boxRaw.type !== "box") {
    return refusedResult(`Unexpected box answer type "${boxRaw.type}".`);
  }

  const left = clampPixel(boxRaw.edges.left * shot.width, shot.width);
  const right = clampPixel(boxRaw.edges.right * shot.width, shot.width);
  const top = clampPixel(boxRaw.edges.top * shot.height, shot.height);
  const bottom = clampPixel(boxRaw.edges.bottom * shot.height, shot.height);
  const box = { left, top, right, bottom };
  const center = pixelCenter(box);
  if (!center) return refusedResult("Visual target has no usable pixels.");

  return {
    ok: true,
    kind: "locate",
    present: true,
    presenceProbability,
    ...(boxRaw.confidence !== undefined ? { confidence: boxRaw.confidence } : {}),
    box,
    center: { x: center[0], y: center[1] },
    expectedWidth: shot.width,
    expectedHeight: shot.height,
    description: item.targetDescription,
  };
}

function throwCancelled(signal: AbortSignal): never {
  throw TeaError.cancelled("Vision localization cancelled.", { cause: signal.reason });
}

export class JevService {
  readonly config: McpJevConfig;
  private readonly runner: VisionLocateRunner;

  constructor(config: McpJevConfig, runner?: VisionLocateRunner) {
    this.config = config;
    this.runner = runner ?? createVisionRunner(config);
  }

  static fromEnv(env: NodeJS.ProcessEnv = process.env): JevService {
    return new JevService(resolveJevConfig(env));
  }

  async locate(
    request: FastLocateServiceRequest,
    signal?: AbortSignal,
  ): Promise<FastLocateBatchOutput> {
    if (!isPlainObject(request)) {
      throw TeaError.failure(
        "invalid_argument",
        "fastFindByImage requires a valid request object.",
      );
    }
    const { shot, targets } = request;
    if (
      !shot ||
      typeof shot.ref !== "string" ||
      !shot.ref.trim() ||
      !(shot.bytes instanceof Uint8Array) ||
      shot.bytes.byteLength === 0
    ) {
      throw TeaError.failure(
        "invalid_argument",
        "fastFindByImage requires a valid ScreenshotHandle from tea.screenshot().",
      );
    }
    if (
      !Number.isFinite(shot.width) ||
      shot.width <= 0 ||
      !Number.isFinite(shot.height) ||
      shot.height <= 0
    ) {
      throw TeaError.failure(
        "invalid_argument",
        "fastFindByImage requires positive pixel dimensions on the screenshot.",
      );
    }
    if (!isPlainObject(targets)) {
      throw TeaError.failure(
        "invalid_argument",
        "fastFindByImage requires a non-empty `target` or `targets` specification.",
      );
    }

    const entries = Object.entries(targets);
    if (entries.length === 0) {
      throw TeaError.failure(
        "invalid_argument",
        "fastFindByImage requires at least 1 target description.",
      );
    }
    if (entries.length > MAX_TARGETS) {
      throw TeaError.failure(
        "invalid_argument",
        `fastFindByImage accepts at most ${MAX_TARGETS} targets per call (received ${entries.length}).`,
      );
    }

    const cleanRef = shot.ref.trim();
    const questions = Object.create(null) as Record<string, LocateQuestion>;
    const compiled: CompiledLocateTarget[] = [];
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (!entry) continue;
      const [userKey, spec] = entry;
      if (!userKey.trim()) {
        throw TeaError.failure(
          "invalid_argument",
          "fastFindByImage target keys must be non-empty.",
        );
      }
      const rawTarget = typeof spec.target === "string" ? spec.target.trim() : "";
      if (!rawTarget) {
        throw TeaError.failure(
          "invalid_argument",
          `target "${userKey}" must be a non-empty English description.`,
        );
      }
      let threshold = DEFAULT_PRESENCE_PROBABILITY;
      if (spec.minPresenceProbability !== undefined) {
        const p = spec.minPresenceProbability;
        if (typeof p !== "number" || !Number.isFinite(p) || p < 0.01 || p > 1.0) {
          throw TeaError.failure(
            "invalid_argument",
            `${userKey}.minPresenceProbability must be a number in 0.01..=1.0.`,
          );
        }
        threshold = p;
      }
      const presentInternalKey = `t_${i}_present`;
      const boxInternalKey = `t_${i}_box`;
      questions[presentInternalKey] = {
        type: "noul",
        instructions: `Is the UI target "${rawTarget}" clearly visible in ${cleanRef}?`,
      };
      questions[boxInternalKey] = {
        type: "box",
        instructions: `Locate the bounding box of "${rawTarget}" in ${cleanRef}.`,
      };
      compiled.push({
        userKey,
        presentInternalKey,
        boxInternalKey,
        threshold,
        targetDescription: rawTarget,
      });
    }

    if (signal?.aborted) throwCancelled(signal);
    const image = await prepareVisionImage(shot.bytes, signal);
    if (signal?.aborted) throwCancelled(signal);

    const answers = await this.runner({
      imageRef: cleanRef,
      image,
      questions,
      ...(signal ? { signal } : {}),
    });

    const output = Object.create(null) as FastLocateBatchOutput;
    for (const item of compiled) {
      output[item.userKey] = formatLocateAnswer(item, shot, answers);
    }
    return output;
  }
}
