import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildScorecard, calculateSteh, calculateTokenCostUsd, computeParetoFrontier, loadPricingTable, scoreFiveDimensions } from "../../src/eval-core/scorer.ts";
import type { DimensionRawMetrics } from "../../src/eval-core/types.ts";

const pricingPath = fileURLToPath(new URL("../../pricing/pricing-table.json", import.meta.url));

test("STEH discounts cache reads and counts cache writes as misses", () => {
  assert.equal(calculateSteh([{ inputTokens: 1000, cacheReadTokens: 800, cacheWriteTokens: 100, outputTokens: 100 }], 0.5), 860);
});

test("Pareto dominance requires an improvement in at least one dimension without a trade-off", () => {
  const comparisons = [
    { name: "higher cost, same score", cost: 2, score: 90, dominated: true },
    { name: "same cost, lower score", cost: 1, score: 80, dominated: true },
    { name: "higher cost, lower score", cost: 2, score: 80, dominated: true },
    { name: "same cost and score", cost: 1, score: 90, dominated: false },
    { name: "higher cost, higher score", cost: 2, score: 95, dominated: false },
  ];
  for (const { name, cost, score, dominated } of comparisons) {
    assert.deepEqual(computeParetoFrontier([{ cost: 1, score: 90 }, { cost, score }]).map(point => point.dominated),
      [false, dominated], name);
  }
});



test("token cost uses billable token classes, flex rates, and standard fallback", async () => {
  const table = await loadPricingTable(pricingPath);
  const usage = { inputTokens: 1_000_000, cacheReadTokens: 800_000, cacheWriteTokens: 100_000, outputTokens: 100_000 };
  for (const [model, tier, usd] of [
    ["gpt-6.1-terra", "default", 0.765],
    ["gpt-6.1-terra", "flex", 0.3825],
    ["gpt-6.2-sol", "flex", 1.53],
    ["gpt-6.1-terra", "priority", 0.765],
  ] as const) {
    assert.deepEqual(calculateTokenCostUsd(usage, model, tier, table), { usd, knownModel: true }, model + " " + tier);
  }
  assert.deepEqual(calculateTokenCostUsd(usage, "constructor", "auto", table), { usd: 0, knownModel: false });
  assert.deepEqual(calculateTokenCostUsd({ ...usage, inputTokens: 0 }, "gpt-6.1-terra", "auto", table), { usd: 0.665, knownModel: true });
  assert.deepEqual(calculateTokenCostUsd({ inputTokens: 1_000_000, outputTokens: 0 }, "gpt-6.1-terra", "auto", table), { usd: 1, knownModel: true });
});

test("pricing rejects invalid units and malformed rates", async t => {
  const root = await mkdtemp(fileURLToPath(new URL("../../.pricing-test-", import.meta.url)));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "pricing.json");
  const table = await loadPricingTable(pricingPath);
  await writeFile(path, JSON.stringify({ ...table, unit: "per_token" }));
  await assert.rejects(loadPricingTable(path), /Invalid pricing table/);
  await writeFile(path, JSON.stringify({ ...table, models: { fixture: { standard: { input: -1 } } } }));
  await assert.rejects(loadPricingTable(path), /Invalid rates for model "fixture"/);
});

test("STEH uses recorded usage when available and handles empty or zero active time", () => {
  const samples = [
    { callIndex: 0, latencyMs: 12, error: "timeout" },
    { callIndex: 1, latencyMs: 42, usage: { inputTokens: 10, cacheReadTokens: 20, outputTokens: 2 } },
    { callIndex: 2, latencyMs: 43, usage: { inputTokens: 3, outputTokens: 0 } },
  ];
  assert.equal(calculateSteh(samples, 2), 4);
  assert.equal(calculateSteh(samples, 0), 0);
  assert.equal(calculateSteh([], 1), 0);
});

const metrics = {
  scenarios: [
    { milestoneScore: 50, timeLimitMs: 2000, reachedAtMs: 100 },
    { milestoneScore: 100, timeLimitMs: 2000, reachedAtMs: 1000, weight: 2 },
  ],
  toolSuccessRate: 0.8,
  schemaErrorRate: 0.1,
  sequenceSuccessRate: 0.6,
  sequenceShare: 0.175,
  recoverWithinTwoStepsRate: 0.5,
  duplicateCallRate: 0.1,
  moveStepRatio: 0.20,
  avoidableDeaths: 1,
  evidenceMatchRate: 0.9,
  workspaceHygieneRate: 0.75,
  redundantQueryRate: 0.2,
  latencyP50Ms: 5000,
  okActionsPerMinute: 6,
} satisfies DimensionRawMetrics;

test("five-dimension scores match a worked example and normalize custom weights", () => {
  const score = scoreFiveDimensions(metrics);
  const expected = {
    taskCompletion: 75.83333333333333,
    executionReliability: 75,
    recoveryAntiLoop: 62.25,
    epistemicDiscipline: 83.5,
    responsiveness: 50,
  };
  for (const dimension of Object.keys(expected) as (keyof typeof expected)[]) {
    assert.ok(Math.abs(score.dimensions[dimension] - expected[dimension]) < 1e-10, dimension);
  }
  assert.ok(Math.abs(score.ludensMinecraftScore - 70.47916666666667) < 1e-10);
  const overrides = { taskCompletion: 0, executionReliability: 0, recoveryAntiLoop: 0, epistemicDiscipline: 0, responsiveness: 10 };
  assert.equal(scoreFiveDimensions(metrics, overrides).ludensMinecraftScore, 50);
  assert.equal(scoreFiveDimensions(metrics, { ...overrides, responsiveness: 0 }).ludensMinecraftScore, 0);
  assert.throws(() => scoreFiveDimensions(metrics, { taskCompletion: -1 }), /Invalid scoring weight/);
});

test("saturation thresholds, zero scenario data, and late finishes have bounded scores", () => {
  const capped = scoreFiveDimensions({
    ...metrics,
    scenarios: [{ milestoneScore: 100, timeLimitMs: 2000, reachedAtMs: 3000 }],
    toolSuccessRate: 1, schemaErrorRate: 0, sequenceSuccessRate: 1, sequenceShare: 1,
    moveStepRatio: 0.6, avoidableDeaths: 5, latencyP50Ms: 1000, okActionsPerMinute: 30,
  });
  assert.deepEqual(
    [capped.dimensions.taskCompletion, capped.dimensions.executionReliability, capped.dimensions.responsiveness],
    [85, 100, 100],
  );
  assert.ok(Math.abs(capped.dimensions.recoveryAntiLoop - 42.5) < 1e-10);
  const empty = scoreFiveDimensions({ ...metrics, scenarios: [], latencyP50Ms: 9000, okActionsPerMinute: 0 });
  assert.equal(empty.dimensions.taskCompletion, 0);
  assert.equal(empty.dimensions.responsiveness, 0);
});

test("out-of-range rates are bounded before contributing to their dimension", () => {
  for (const [rate, dimension, belowZero, aboveOne] of [
    ["toolSuccessRate", "executionReliability", 47, 82],
    ["schemaErrorRate", "executionReliability", 78, 48],
    ["sequenceSuccessRate", "executionReliability", 60, 85],
    ["recoverWithinTwoStepsRate", "recoveryAntiLoop", 42.25, 82.25],
    ["duplicateCallRate", "recoveryAntiLoop", 64.75, 39.75],
    ["evidenceMatchRate", "epistemicDiscipline", 38.5, 88.5],
    ["workspaceHygieneRate", "epistemicDiscipline", 61, 91],
    ["redundantQueryRate", "epistemicDiscipline", 87.5, 67.5],
  ] as const) {
    assert.equal(scoreFiveDimensions({ ...metrics, [rate]: -1 }).dimensions[dimension], belowZero, `${rate} below zero`);
    assert.equal(scoreFiveDimensions({ ...metrics, [rate]: 2 }).dimensions[dimension], aboveOne, `${rate} above one`);
  }
});

test("scorecard preserves each pack's independent score and reports the weighted composite", () => {
  const target = {
    providerId: "fixture", baseUrl: "https://example.test", model: "test-model", executedModel: "test-model-v1",
    serviceTier: "flex", reasoning: { enabled: true, effort: "low" }, ludensCommit: "abcdef", adapterVersion: "0.1.0",
  } as const;
  const economics = {
    totalUsd: 0.64, estimatedHourlyUsd: 1.98, usdPer100OkActions: 0.31, stehTokensPerHour: 3620000,
    cacheHitRate: 0.924, flexFallbackRate: 0, latencyP50Ms: 2650, latencyP90Ms: 4120,
  };
  const diagnostics = { schemaErrorRate: 0.004, sequenceSuccessRate: 0.731, moveStepRatio: 0.04, topFailureReasons: [] };
  const primary = { packId: "minecraft-base", version: "1.0.0", kind: "base", contentSha256: "a".repeat(64) } as const;
  const secondary = { packId: "minecraft-regression", version: "2.0.0", kind: "regression", contentSha256: "b".repeat(64) } as const;
  const baseScore = { ludensMinecraftScore: 80, trackA: { hardScore: 80, cases: 60 } };
  const regressionScore = { ludensMinecraftScore: 92 };
  const input = { runId: "fixture", target, economics, diagnostics, packs: [
    { manifest: primary, score: baseScore, weight: 2 },
    { manifest: secondary, score: regressionScore },
  ] };
  assert.deepEqual(buildScorecard(input), {
    schemaVersion: "1.0.0", runId: "fixture", target, economics, diagnostics, packsExecuted: [primary, secondary],
    scores: { compositeScore: 84, byPack: { "minecraft-base@1.0.0": baseScore, "minecraft-regression@2.0.0": regressionScore } },
  });
  assert.throws(() => buildScorecard({ ...input, packs: [...input.packs, input.packs[0]!] }), /Duplicate pack/);
});
