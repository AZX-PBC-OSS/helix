import { describe, expect, it } from "vitest";
import {
  CACHE_READ_MULTIPLIER,
  CACHE_WRITE_MULTIPLIER,
  costUsd,
  MODEL_PRICING,
  priceForModel,
  providerForModel,
  supportsStructuredOutputs,
} from "./pricing.js";

describe("pricing", () => {
  it("prices uncached input + output at the model's base rates", () => {
    // opus-4-8: $5/MTok in, $25/MTok out.
    const cost = costUsd({
      model: "claude-opus-4-8",
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
    });
    expect(cost).toBeCloseTo(5 + 25, 9);
  });

  it("prices cache reads at 0.1x and cache writes at 1.25x the base input rate", () => {
    const read = costUsd({
      model: "claude-opus-4-8",
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 1_000_000,
    });
    expect(read).toBeCloseTo(5 * CACHE_READ_MULTIPLIER, 9); // $0.50

    const write = costUsd({
      model: "claude-opus-4-8",
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationInputTokens: 1_000_000,
    });
    expect(write).toBeCloseTo(5 * CACHE_WRITE_MULTIPLIER, 9); // $6.25
  });

  it("prices a model's cache reads at its own multiplier, not the platform default", () => {
    // Fable 5.1 bills reads at 0.025x base input compared with Fable 5 at 0.1x. A
    // single global constant silently over-charged this model by 4x.
    const fable51 = costUsd({
      model: "claude-fable-5-1",
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 1_000_000,
    });
    expect(fable51).toBeCloseTo(10 * 0.025, 9); // $0.25

    // Fable 5, same base rate, no override — falls back to the 0.1x default.
    const fable5 = costUsd({
      model: "claude-fable-5",
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 1_000_000,
    });
    expect(fable5).toBeCloseTo(10 * CACHE_READ_MULTIPLIER, 9); // $1.00
    expect(fable51).toBeLessThan(fable5);

    // The override is cache-read only — it must not touch writes.
    expect(
      costUsd({
        model: "claude-fable-5-1",
        inputTokens: 0,
        outputTokens: 0,
        cacheCreationInputTokens: 1_000_000,
      }),
    ).toBeCloseTo(10 * CACHE_WRITE_MULTIPLIER, 9); // $12.50
  });

  it.each([
    // Model, input, output and cache read in USD per million tokens.
    ["claude-fable-5-2", 8, 40, 0.2],
    ["claude-opus-5-6", 4, 20, 0.2],
    ["claude-opus-5-5", 4, 20, 0.2],
    ["claude-sonnet-5-6", 2, 10, 0.1],
    ["claude-sonnet-5-5", 2, 10, 0.1],
    ["claude-haiku-5-5", 0.1, 0.5, 0.01],
    ["gpt-6.3-astra", 8, 40, 0.4],
    ["gpt-6.2-astra", 8, 40, 0.4],
    ["gpt-6.2-sol", 2, 10, 0.1],
    ["gpt-6.1-sol", 2, 10, 0.1],
    ["gpt-6-sol", 2, 10, 0.2],
    ["gpt-6.1-terra", 1, 5, 0.05],
    ["gpt-6-luna", 0.1, 0.5, 0.01],
    ["gpt-5.6-sol", 5, 30, 0.5],
  ] as const)("uses the standard rates for %s", (model, inputPerMTok, outputPerMTok, read) => {
    expect(priceForModel(model)).toMatchObject({ inputPerMTok, outputPerMTok });
    expect(
      costUsd({ model, inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 100_000 }),
    ).toBeCloseTo(read / 10, 9);
  });

  it("treats absent cache counts as zero (no double-counting)", () => {
    const a = costUsd({ model: "claude-haiku-4-5", inputTokens: 500, outputTokens: 500 });
    const b = costUsd({
      model: "claude-haiku-4-5",
      inputTokens: 500,
      outputTokens: 500,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
    });
    expect(a).toBe(b);
  });

  it("contributes 0 for an unpriced model and reports it via priceForModel", () => {
    expect(
      costUsd({ model: "some-future-model", inputTokens: 1_000_000, outputTokens: 1_000_000 }),
    ).toBe(0);
    expect(priceForModel("some-future-model")).toBeUndefined();
    expect(priceForModel("claude-opus-4-8")).toEqual({
      inputPerMTok: 5,
      outputPerMTok: 25,
      provider: "anthropic",
      structuredOutputs: true,
    });
  });
});

describe("supportsStructuredOutputs (ADR-0034)", () => {
  // Pinned explicitly, negatives included: structured output is a per-model fact,
  // and a catalog edit must not silently flip a model on or off.
  const UNSUPPORTED = ["claude-opus-4-7", "claude-opus-4-6", "claude-sonnet-4-6"];

  it("is false for models that cannot enforce a schema", () => {
    for (const model of UNSUPPORTED) {
      expect(priceForModel(model)).toBeDefined(); // still curated & callable
      expect(supportsStructuredOutputs(model)).toBe(false);
    }
  });

  it("is true for every other curated model", () => {
    const rest = Object.keys(MODEL_PRICING).filter((m) => !UNSUPPORTED.includes(m));
    expect(rest.length).toBeGreaterThan(0);
    for (const model of rest) expect(supportsStructuredOutputs(model)).toBe(true);
  });

  it("fails closed for an uncurated model", () => {
    expect(supportsStructuredOutputs("some-future-model")).toBe(false);
  });

  it("curates the current flagship models, which were missing entirely", () => {
    // Without these two, the newest schema-capable Anthropic models weren't
    // priced — so not curated, and not callable at all.
    for (const model of ["claude-opus-5", "claude-sonnet-5"]) {
      expect(priceForModel(model)).toBeDefined();
      expect(supportsStructuredOutputs(model)).toBe(true);
      // `reasoning` means "takes max_completion_tokens", which is an OpenAI-only
      // concern — never set on a `claude-*` model.
      expect(priceForModel(model)?.reasoning).toBeUndefined();
    }
    // Sonnet 5's $2/$10 introductory rate became the standard price on 2026-09-01
    // (the scheduled rise to $3/$15 was cancelled), so this is the list rate now.
    expect(priceForModel("claude-sonnet-5")).toMatchObject({ inputPerMTok: 2, outputPerMTok: 10 });
  });
});

describe("the OpenAI catalog's request shape", () => {
  // `reasoning` decides whether the edge sends `max_completion_tokens` or the
  // deprecated `max_tokens` (apps/edge/src/gateway/provider.ts). A current-generation
  // model that arrives without the flag gets `max_tokens` and is rejected upstream —
  // a 400 on every call to that model, which no other test would catch.
  const TAKES_MAX_TOKENS = ["gpt-4o", "gpt-4.1", "gpt-4.1-mini", "gpt-4.1-nano"];

  it("marks every model newer than the gpt-4.x line as a reasoning model", () => {
    const openai = Object.entries(MODEL_PRICING).filter(([, p]) => p.provider === "openai");
    expect(openai.length).toBeGreaterThan(TAKES_MAX_TOKENS.length);
    for (const [model, price] of openai) {
      if (TAKES_MAX_TOKENS.includes(model)) {
        expect(price.reasoning).toBeUndefined();
      } else {
        expect(price.reasoning, `${model} must take max_completion_tokens`).toBe(true);
        // A reasoning budget covers thinking *and* visible output, so an unset
        // floor lets a small maxTokens be spent entirely on reasoning.
        expect(price.minCompletionTokens, `${model} needs an output floor`).toBeGreaterThan(0);
      }
    }
  });

  it("never marks a claude-* model as reasoning (that flag is OpenAI-only)", () => {
    for (const [model, price] of Object.entries(MODEL_PRICING)) {
      if (price.provider !== "anthropic") continue;
      expect(price.reasoning, model).toBeUndefined();
      expect(price.minCompletionTokens, model).toBeUndefined();
    }
  });

  it("routes every catalog key to the vendor its id implies", () => {
    for (const [model, price] of Object.entries(MODEL_PRICING)) {
      const expected = model.startsWith("claude-") ? "anthropic" : "openai";
      expect(providerForModel(model), model).toBe(expected);
      expect(price.provider).toBe(expected);
    }
  });
});
