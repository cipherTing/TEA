import { describe, expect, it } from "vitest";
import {
  ImageAsset,
  QuestionBuilder,
  type SystemOneRequest,
  type SystemOneResponse,
  validateRequest,
  validateResponseFor,
} from "../../src/jev/adapter/index.js";

const PNG_SIG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

describe("jev_adapter request and response validation", () => {
  it("validates request structure and question invariants", () => {
    expect(() =>
      validateRequest({
        state: null as never,
        questions: { q: QuestionBuilder.noul("?") },
      }),
    ).toThrow(/state/);

    expect(() => validateRequest({ state: "s", questions: {} })).toThrow(/at least one question/);

    expect(() =>
      validateRequest({
        state: "s",
        questions: { q: { type: "noul" } },
      }),
    ).toThrow(/noul/);

    expect(() =>
      validateRequest({
        state: "s",
        questions: { q: QuestionBuilder.choice("Which?", {}) },
      }),
    ).toThrow(/1 to 255/);

    expect(() =>
      validateRequest({
        state: "s",
        questions: { q: QuestionBuilder.score("How?", ["one"]) },
      }),
    ).toThrow(/2 to 10/);

    expect(() =>
      validateRequest({
        state: "s",
        questions: {
          q: QuestionBuilder.score("How?", Array.from({ length: 11 }, (_, i) => String(i))),
        },
      }),
    ).toThrow(/2 to 10/);

    expect(() =>
      validateRequest({
        state: "s",
        questions: { q: QuestionBuilder.box("the mug") },
      }),
    ).toThrow(/Box question requires at least one image/);
  });

  it("rejects duplicate image references", () => {
    const img = ImageAsset.fromBytes(PNG_SIG).withReference("dup");
    expect(() =>
      validateRequest({
        state: { photo: "dup" },
        questions: { q: QuestionBuilder.noul("?") },
        images: [img, img],
      }),
    ).toThrow(/more than one asset/);
  });

  it("validates response IDs, types, distributions, and box bounds", () => {
    const req: SystemOneRequest = {
      state: "state",
      questions: {
        yes: QuestionBuilder.noul("Is it true?"),
        pick: QuestionBuilder.choice("Which?", { a: "A", b: "B" }),
        rate: QuestionBuilder.score("Rate", ["low", "high"]),
      },
    };
    const valid: SystemOneResponse = {
      model: "jev-1.14.0",
      answers: {
        yes: { type: "noul", probability: 0.7 },
        pick: {
          type: "choice",
          choice: "a",
          confidence: 0.8,
          probabilities: { a: 0.8, b: 0.2 },
        },
        rate: {
          type: "score",
          score: 0.4,
          confidence: 0.8,
          legend: { "0": "low", "1": "high" },
          probabilities: { "0": 0.6, "1": 0.4 },
        },
      },
      usage: { inputTokens: 10, outputTokens: 2 },
    };
    expect(() => validateResponseFor(req, valid)).not.toThrow();

    expect(() =>
      validateResponseFor(req, {
        ...valid,
        answers: { yes: { type: "noul", probability: 0.7 } },
      }),
    ).toThrow(/IDs/);

    expect(() =>
      validateResponseFor(req, {
        ...valid,
        answers: {
          ...valid.answers,
          pick: {
            type: "choice",
            choice: "other",
            probabilities: { a: 0.2, b: 0.8 },
          },
        },
      }),
    ).toThrow(/not requested/);

    expect(() =>
      validateResponseFor(req, {
        ...valid,
        answers: {
          ...valid.answers,
          yes: { type: "noul", probability: 1.2 },
        },
      }),
    ).toThrow(/0\.\.=1/);

    const boxReq: SystemOneRequest = {
      state: [{ type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }],
      questions: { loc: QuestionBuilder.box("target") },
    };
    expect(() =>
      validateResponseFor(boxReq, {
        model: "jev-latest",
        answers: {
          loc: { type: "box", edges: { left: 0.8, right: 0.2, top: 0.1, bottom: 0.5 } },
        },
        usage: { inputTokens: 1, outputTokens: 1 },
      }),
    ).toThrow(/box edges/);

    expect(() =>
      validateResponseFor(req, {
        ...valid,
        answers: {
          ...valid.answers,
          pick: { type: "refusal" },
        },
      }),
    ).not.toThrow();
  });
});
