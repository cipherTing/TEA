import { isPlainObject, JevError } from "./error.js";

export type JevProvider = "typesafe" | "openrouter";
export const JEV_PROVIDERS = ["typesafe", "openrouter"] as const;

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export interface NoulCriteria {
  true?: JsonValue;
  false?: JsonValue;
}

export interface NoulQuestion {
  type: "noul";
  instructions?: JsonValue;
  criteria?: NoulCriteria;
}

export interface ChoiceQuestion {
  type: "choice";
  instructions: JsonValue;
  criteria: Record<string, JsonValue>;
}

export interface ScoreQuestion {
  type: "score";
  instructions: JsonValue;
  criteria: JsonValue[];
}

export interface BoxQuestion {
  type: "box";
  instructions: JsonValue;
}

export type Question = NoulQuestion | ChoiceQuestion | ScoreQuestion | BoxQuestion;

export interface BoxEdges {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export interface NoulAnswer {
  type: "noul";
  probability: number;
}

export interface ChoiceAnswer {
  type: "choice";
  choice: string;
  probabilities: Record<string, number>;
  confidence?: number;
}

export interface ScoreAnswer {
  type: "score";
  score: number;
  legend: Record<string, string>;
  probabilities: Record<string, number>;
  confidence?: number;
}

export interface BoxAnswer {
  type: "box";
  edges: BoxEdges;
  confidence?: number;
}

export interface RefusalAnswer {
  type: "refusal";
}

export type Answer = NoulAnswer | ChoiceAnswer | ScoreAnswer | BoxAnswer | RefusalAnswer;

export interface Usage {
  inputTokens: number;
  outputTokens: number;
}

export interface ImageLike {
  readonly reference: string;
  readonly data: Uint8Array;
  readonly format: "png" | "jpeg" | "unknown";
  toBase64(): string;
  toDataUrl(): string;
  prepared(): Promise<ImageLike>;
}

export interface SystemOneRequest {
  state: JsonValue;
  questions: Record<string, Question>;
  images?: ImageLike[];
  model?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface SystemOneResponse {
  model: string;
  answers: Record<string, Answer>;
  usage: Usage;
}

export const QuestionBuilder = {
  noul(instructions: JsonValue, criteria?: NoulCriteria): NoulQuestion {
    return criteria ? { type: "noul", instructions, criteria } : { type: "noul", instructions };
  },
  noulWithCriteria(criteria: NoulCriteria): NoulQuestion {
    return { type: "noul", criteria };
  },
  choice(instructions: JsonValue, criteria: Record<string, JsonValue>): ChoiceQuestion {
    return { type: "choice", instructions, criteria };
  },
  score(instructions: JsonValue, criteria: JsonValue[]): ScoreQuestion {
    return { type: "score", instructions, criteria };
  },
  box(instructions: JsonValue): BoxQuestion {
    return { type: "box", instructions };
  },
};

export function stateHasImagePart(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some(stateHasImagePart);
  }
  if (isPlainObject(value)) {
    if (value.type === "image_url") {
      return true;
    }
    return Object.values(value).some(stateHasImagePart);
  }
  return false;
}

export function containsReference(value: unknown, reference: string): boolean {
  if (typeof value === "string") {
    return value.includes(reference);
  }
  if (Array.isArray(value)) {
    return value.some((item) => containsReference(item, reference));
  }
  if (isPlainObject(value)) {
    return Object.values(value).some((item) => containsReference(item, reference));
  }
  return false;
}

export function partitionReferencedImages(
  state: JsonValue,
  questions: Record<string, Question>,
  images: readonly ImageLike[],
): { referenced: ImageLike[]; unreferenced: ImageLike[] } {
  const referenced: ImageLike[] = [];
  const unreferenced: ImageLike[] = [];
  const questionValues = Object.values(questions);
  for (const img of images) {
    const usedInState = containsReference(state, img.reference);
    const usedInQuestions = questionValues.some((q) =>
      containsReference(q as unknown as JsonValue, img.reference),
    );
    if (usedInState || usedInQuestions) {
      referenced.push(img);
    } else {
      unreferenced.push(img);
    }
  }
  return { referenced, unreferenced };
}

export function requestHasBox(request: SystemOneRequest): boolean {
  return Object.values(request.questions).some((q) => q.type === "box");
}

export function requestHasImages(request: SystemOneRequest): boolean {
  return (request.images?.length ?? 0) > 0 || stateHasImagePart(request.state);
}

function isValidEntry(value: unknown): boolean {
  return (
    value === null ||
    typeof value === "string" ||
    Array.isArray(value) ||
    isPlainObject(value)
  );
}

function validateQuestion(id: string, q: Question): void {
  switch (q.type) {
    case "noul": {
      const hasInstr = q.instructions !== undefined && q.instructions !== null;
      const described =
        q.criteria !== undefined &&
        ((q.criteria.true !== undefined && q.criteria.true !== null) ||
          (q.criteria.false !== undefined && q.criteria.false !== null));
      if (!hasInstr && !described) {
        throw JevError.config(
          `question ${JSON.stringify(id)} is a noul with neither instructions nor true/false descriptions.`,
        );
      }
      if (q.instructions !== undefined && !isValidEntry(q.instructions)) {
        throw JevError.config(
          `question ${JSON.stringify(id)} has invalid instructions; expected text, an object, an array, or null.`,
        );
      }
      if (q.criteria?.true !== undefined && !isValidEntry(q.criteria.true)) {
        throw JevError.config(`question ${JSON.stringify(id)} has invalid criteria.true.`);
      }
      if (q.criteria?.false !== undefined && !isValidEntry(q.criteria.false)) {
        throw JevError.config(`question ${JSON.stringify(id)} has invalid criteria.false.`);
      }
      break;
    }
    case "choice": {
      if (q.instructions === undefined || !isValidEntry(q.instructions)) {
        throw JevError.config(`question ${JSON.stringify(id)} requires instructions.`);
      }
      const entries = Object.entries(q.criteria ?? {});
      if (entries.length === 0 || entries.length > 255) {
        throw JevError.config(
          `question ${JSON.stringify(id)} has ${entries.length} choice options; Jev accepts 1 to 255.`,
        );
      }
      for (const [, val] of entries) {
        if (!isValidEntry(val)) {
          throw JevError.config(`question ${JSON.stringify(id)} has invalid choice criteria.`);
        }
      }
      break;
    }
    case "score": {
      if (q.instructions === undefined || !isValidEntry(q.instructions)) {
        throw JevError.config(`question ${JSON.stringify(id)} requires instructions.`);
      }
      if (q.criteria.length < 2 || q.criteria.length > 10) {
        throw JevError.config(
          `question ${JSON.stringify(id)} has ${q.criteria.length} score levels; Jev accepts 2 to 10.`,
        );
      }
      for (const val of q.criteria) {
        if (!isValidEntry(val)) {
          throw JevError.config(`question ${JSON.stringify(id)} has invalid score level.`);
        }
      }
      break;
    }
    case "box": {
      if (q.instructions === undefined || !isValidEntry(q.instructions)) {
        throw JevError.config(`question ${JSON.stringify(id)} requires instructions.`);
      }
      break;
    }
  }
}

export function validateRequest(request: SystemOneRequest): void {
  if (
    typeof request.state !== "string" &&
    !Array.isArray(request.state) &&
    !isPlainObject(request.state)
  ) {
    throw JevError.config("state must be text, a JSON object, or an array.");
  }
  const entries = Object.entries(request.questions);
  if (entries.length === 0) {
    throw JevError.config("at least one question is required.");
  }
  for (const [id, q] of entries) {
    if (id.trim().length === 0) {
      throw JevError.config("question IDs must not be empty or whitespace.");
    }
    validateQuestion(id, q);
  }
  if (requestHasBox(request) && !requestHasImages(request)) {
    throw JevError.config("a Box question requires at least one image asset.");
  }
  const seenRefs = new Set<string>();
  for (const image of request.images ?? []) {
    const byteLen = Buffer.byteLength(image.reference, "utf8");
    if (image.reference.trim().length === 0 || byteLen > 1024) {
      throw JevError.config("image asset references must contain 1 to 1024 bytes.");
    }
    if (seenRefs.has(image.reference)) {
      throw JevError.config(
        `image reference ${JSON.stringify(image.reference)} is used by more than one asset.`,
      );
    }
    seenRefs.add(image.reference);
  }
}

function validProbability(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= 1;
}

function validateDistribution(
  probabilities: Record<string, number>,
  expectedKeys: string[],
  id: string,
): void {
  const expected = new Set(expectedKeys);
  const actual = new Set(Object.keys(probabilities));
  if (expected.size !== actual.size) {
    throw JevError.invalidResponse(
      `answer for question ${JSON.stringify(id)} has an invalid probability distribution.`,
    );
  }
  for (const key of expected) {
    if (!actual.has(key) || !validProbability(probabilities[key])) {
      throw JevError.invalidResponse(
        `answer for question ${JSON.stringify(id)} has an invalid probability distribution.`,
      );
    }
  }
  const sum = Object.values(probabilities).reduce((acc, v) => acc + v, 0);
  if (Math.abs(sum - 1.0) > 0.02) {
    throw JevError.invalidResponse(
      `answer for question ${JSON.stringify(id)} has probabilities that do not sum to 1.`,
    );
  }
}

function validateConfidence(confidence: number | undefined, id: string): void {
  if (confidence !== undefined && !validProbability(confidence)) {
    throw JevError.invalidResponse(
      `answer for question ${JSON.stringify(id)} has confidence outside 0..=1.`,
    );
  }
}

export function validateResponseFor(
  request: SystemOneRequest,
  response: SystemOneResponse,
): void {
  if (typeof response.model !== "string" || response.model.trim().length === 0) {
    throw JevError.invalidResponse("response model is empty.");
  }
  const expectedIds = new Set(Object.keys(request.questions));
  const actualIds = new Set(Object.keys(response.answers));
  if (
    expectedIds.size !== actualIds.size ||
    [...expectedIds].some((id) => !actualIds.has(id))
  ) {
    throw JevError.invalidResponse(
      "response answer IDs do not match the requested question IDs.",
    );
  }
  for (const [id, question] of Object.entries(request.questions)) {
    const answer = response.answers[id];
    const invalid = (msg: string) =>
      JevError.invalidResponse(`answer for question ${JSON.stringify(id)} ${msg}`);
    if (answer.type === "refusal") {
      continue;
    }
    if (question.type === "noul" && answer.type === "noul") {
      if (!validProbability(answer.probability)) {
        throw invalid("has a probability outside 0..=1.");
      }
    } else if (question.type === "choice" && answer.type === "choice") {
      const keys = Object.keys(question.criteria);
      if (!Object.prototype.hasOwnProperty.call(question.criteria, answer.choice)) {
        throw invalid("selected an option that was not requested.");
      }
      validateDistribution(answer.probabilities, keys, id);
      validateConfidence(answer.confidence, id);
    } else if (question.type === "score" && answer.type === "score") {
      const highest = Math.max(0, question.criteria.length - 1);
      if (!Number.isFinite(answer.score) || answer.score < 0 || answer.score > highest) {
        throw invalid("has a score outside the supplied levels.");
      }
      const keys = question.criteria.map((_, idx) => String(idx));
      validateDistribution(answer.probabilities, keys, id);
      if (keys.some((k) => !Object.prototype.hasOwnProperty.call(answer.legend, k))) {
        throw invalid("is missing one or more level descriptions.");
      }
      validateConfidence(answer.confidence, id);
    } else if (question.type === "box" && answer.type === "box") {
      const { top, bottom, left, right } = answer.edges;
      if (
        ![left, top, right, bottom].every(validProbability) ||
        left >= right ||
        top >= bottom
      ) {
        throw invalid("has invalid normalized box edges.");
      }
      validateConfidence(answer.confidence, id);
    } else {
      throw invalid("has a type different from the requested question.");
    }
  }
}

function stringifyLegendMap(raw: unknown): Record<string, string> {
  if (!isPlainObject(raw)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string") {
      out[k] = v;
    } else if (v !== undefined) {
      out[k] = JSON.stringify(v);
    }
  }
  return out;
}

export function normalizeRawAnswers(
  rawAnswers: Record<string, unknown> | undefined,
): Record<string, Answer> {
  if (!isPlainObject(rawAnswers)) {
    throw JevError.invalidResponse("response has no answers.");
  }
  const answers: Record<string, Answer> = {};
  for (const [id, rawAns] of Object.entries(rawAnswers)) {
    if (!isPlainObject(rawAns)) {
      throw JevError.invalidResponse("an answer is not an object.");
    }
    switch (rawAns.type) {
      case "noul":
        if (typeof rawAns.noul !== "number") {
          throw JevError.invalidResponse("a noul answer has no value.");
        }
        answers[id] = { type: "noul", probability: rawAns.noul };
        break;
      case "choice":
        if (typeof rawAns.choice !== "string") {
          throw JevError.invalidResponse("a choice answer has no choice.");
        }
        answers[id] = {
          type: "choice",
          choice: rawAns.choice,
          probabilities: (isPlainObject(rawAns.probabilities)
            ? rawAns.probabilities
            : {}) as Record<string, number>,
          ...(typeof rawAns.confidence === "number" ? { confidence: rawAns.confidence } : {}),
        };
        break;
      case "score":
        if (typeof rawAns.score !== "number") {
          throw JevError.invalidResponse("a score answer has no score.");
        }
        answers[id] = {
          type: "score",
          score: rawAns.score,
          legend: stringifyLegendMap(rawAns.legend),
          probabilities: (isPlainObject(rawAns.probabilities)
            ? rawAns.probabilities
            : {}) as Record<string, number>,
          ...(typeof rawAns.confidence === "number" ? { confidence: rawAns.confidence } : {}),
        };
        break;
      case "box": {
        const box = rawAns.box;
        if (
          !isPlainObject(box) ||
          typeof box.top !== "number" ||
          typeof box.bottom !== "number" ||
          typeof box.left !== "number" ||
          typeof box.right !== "number"
        ) {
          throw JevError.invalidResponse("a box answer has no edges.");
        }
        answers[id] = {
          type: "box",
          edges: {
            top: box.top,
            bottom: box.bottom,
            left: box.left,
            right: box.right,
          },
          ...(typeof rawAns.confidence === "number" ? { confidence: rawAns.confidence } : {}),
        };
        break;
      }
      case "refusal":
        answers[id] = { type: "refusal" };
        break;
      default:
        throw JevError.invalidResponse(
          `unknown answer type ${JSON.stringify(rawAns.type)}.`,
        );
    }
  }
  return answers;
}
