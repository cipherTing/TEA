import {
  Answer,
  ImageAsset,
  JevClient,
  Question,
  QuestionBuilder,
  SystemOneResponse,
} from "./adapter/index.js";
import { McpJevConfig, resolveJevConfig } from "./config.js";
import { ToolError } from "./error.js";

const DEFAULT_PRESENCE_PROBABILITY = 0.75;
const MAX_TARGETS = 8;

export interface FastLocateShot {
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

export interface FastPixelBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface FastPixelPoint {
  x: number;
  y: number;
}

export interface FastLocateRefused {
  ok: false;
  kind: "locate";
  refused: true;
  error: string;
}

export interface FastLocateSuccess {
  ok: true;
  kind: "locate";
  present: boolean;
  presenceProbability: number;
  confidence?: number;
  box?: FastPixelBox;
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateProbabilityRange(value: number, fieldName: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0.01 || value > 1.0) {
    throw new ToolError("INVALID_INPUT", `${fieldName} must be a number in 0.01..=1.0.`);
  }
  return value;
}

function normalizeNormCoord(v: number, extent: number): number {
  if (!Number.isFinite(v)) return 0.5;
  if (v >= 0 && v <= 1.0001) return Math.min(1, Math.max(0, v));
  if (extent > 0) return Math.min(1, Math.max(0, v / extent));
  return 0.5;
}

function clampPixel(value: number, max: number): number {
  if (max <= 0) return 0;
  return Math.min(max, Math.max(0, Math.round(value)));
}

function compileTarget(
  userKey: string,
  spec: FastLocateTargetSpec,
  idx: number,
  shotRef: string,
  questionMap: Record<string, Question>,
): CompiledLocateTarget {
  const rawTarget = typeof spec.target === "string" ? spec.target.trim() : "";
  if (!rawTarget) {
    throw new ToolError("INVALID_INPUT", `target "${userKey}" must be a non-empty English description.`);
  }
  const threshold =
    spec.minPresenceProbability !== undefined
      ? validateProbabilityRange(spec.minPresenceProbability, `${userKey}.minPresenceProbability`)
      : DEFAULT_PRESENCE_PROBABILITY;

  const presentInternalKey = `t_${idx}_present`;
  const boxInternalKey = `t_${idx}_box`;
  questionMap[presentInternalKey] = QuestionBuilder.noul(
    `Is the UI target "${rawTarget}" clearly visible in ${shotRef}?`,
  );
  questionMap[boxInternalKey] = QuestionBuilder.box(
    `Locate the bounding box of "${rawTarget}" in ${shotRef}.`,
  );
  return {
    userKey,
    presentInternalKey,
    boxInternalKey,
    threshold,
    targetDescription: rawTarget,
  };
}

function formatLocateAnswer(
  item: CompiledLocateTarget,
  shot: FastLocateShot,
  response: SystemOneResponse,
): FastFindResult {
  const presentRaw: Answer | undefined = response.answers[item.presentInternalKey];
  if (!presentRaw) {
    return {
      ok: false,
      kind: "locate",
      refused: true,
      error: "Presence check missing from visual localization response.",
    };
  }
  if (presentRaw.type === "refusal") {
    return {
      ok: false,
      kind: "locate",
      refused: true,
      error: "Visual localization refused by model.",
    };
  }
  if (presentRaw.type !== "noul") {
    return {
      ok: false,
      kind: "locate",
      refused: true,
      error: `Unexpected presence answer type "${presentRaw.type}".`,
    };
  }

  const presenceProbability = presentRaw.probability;
  const present = presenceProbability >= item.threshold;
  if (!present) {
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

  const boxRaw: Answer | undefined = response.answers[item.boxInternalKey];
  if (!boxRaw) {
    return {
      ok: false,
      kind: "locate",
      refused: true,
      error: "Bounding box answer missing from visual localization response.",
    };
  }
  if (boxRaw.type === "refusal") {
    return {
      ok: false,
      kind: "locate",
      refused: true,
      error: "Bounding box localization refused by model.",
    };
  }
  if (boxRaw.type !== "box") {
    return {
      ok: false,
      kind: "locate",
      refused: true,
      error: `Unexpected box answer type "${boxRaw.type}".`,
    };
  }

  const leftNorm = normalizeNormCoord(boxRaw.edges.left, shot.width);
  const topNorm = normalizeNormCoord(boxRaw.edges.top, shot.height);
  const rightNorm = normalizeNormCoord(boxRaw.edges.right, shot.width);
  const bottomNorm = normalizeNormCoord(boxRaw.edges.bottom, shot.height);

  const left = clampPixel(Math.min(leftNorm, rightNorm) * shot.width, shot.width);
  const right = clampPixel(Math.max(leftNorm, rightNorm) * shot.width, shot.width);
  const top = clampPixel(Math.min(topNorm, bottomNorm) * shot.height, shot.height);
  const bottom = clampPixel(Math.max(topNorm, bottomNorm) * shot.height, shot.height);
  const centerX = clampPixel((left + right) / 2, shot.width);
  const centerY = clampPixel((top + bottom) / 2, shot.height);

  return {
    ok: true,
    kind: "locate",
    present: true,
    presenceProbability,
    ...(boxRaw.confidence !== undefined ? { confidence: boxRaw.confidence } : {}),
    box: { left, top, right, bottom },
    center: { x: centerX, y: centerY },
    expectedWidth: shot.width,
    expectedHeight: shot.height,
    description: item.targetDescription,
  };
}

export class JevService {
  readonly config: McpJevConfig;
  private readonly client: JevClient;

  constructor(config: McpJevConfig, client?: JevClient) {
    this.config = config;
    this.client = client ?? new JevClient(config);
  }

  static fromEnv(env: NodeJS.ProcessEnv = process.env): JevService {
    const config = resolveJevConfig(env);
    return new JevService(config);
  }

  async locate(
    request: FastLocateServiceRequest,
    signal?: AbortSignal,
  ): Promise<FastLocateBatchOutput> {
    if (!isPlainRecord(request)) {
      throw new ToolError("INVALID_INPUT", "fastFindByImage requires a valid request object.");
    }
    const shot = request.shot;
    if (
      !shot ||
      typeof shot.ref !== "string" ||
      !shot.ref.trim() ||
      !(shot.bytes instanceof Uint8Array) ||
      shot.bytes.byteLength === 0
    ) {
      throw new ToolError(
        "INVALID_INPUT",
        "fastFindByImage requires a valid ScreenshotHandle from tea.screenshot().",
      );
    }
    if (!Number.isFinite(shot.width) || shot.width <= 0 || !Number.isFinite(shot.height) || shot.height <= 0) {
      throw new ToolError(
        "INVALID_INPUT",
        "fastFindByImage requires positive pixel dimensions on the screenshot.",
      );
    }

    if (!isPlainRecord(request.targets)) {
      throw new ToolError(
        "INVALID_INPUT",
        "fastFindByImage requires a non-empty `target` or `targets` specification.",
      );
    }
    const entries = Object.entries(request.targets);
    if (entries.length === 0) {
      throw new ToolError(
        "INVALID_INPUT",
        "fastFindByImage requires at least 1 target description.",
      );
    }
    if (entries.length > MAX_TARGETS) {
      throw new ToolError(
        "INVALID_INPUT",
        `fastFindByImage accepts at most ${MAX_TARGETS} targets per call (received ${entries.length}).`,
      );
    }

    const cleanRef = shot.ref.trim();
    const questionMap: Record<string, Question> = {};
    const compiled: CompiledLocateTarget[] = [];
    for (let i = 0; i < entries.length; i += 1) {
      const [userKey, spec] = entries[i]!;
      if (!userKey.trim()) {
        throw new ToolError("INVALID_INPUT", "fastFindByImage target keys must be non-empty.");
      }
      compiled.push(compileTarget(userKey, spec, i, cleanRef, questionMap));
    }

    const asset = ImageAsset.fromBytes(shot.bytes).withReference(cleanRef);

    try {
      const response = await this.client.systemOne({
        state: { image: cleanRef },
        questions: questionMap,
        images: [asset],
        ...(signal ? { signal } : {}),
      });
      const output: FastLocateBatchOutput = {};
      for (const item of compiled) {
        output[item.userKey] = formatLocateAnswer(item, shot, response);
      }
      return output;
    } catch (err) {
      throw ToolError.fromJevError(err, [this.config.apiKey]);
    }
  }
}
