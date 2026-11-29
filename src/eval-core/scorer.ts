import { readFile } from "node:fs/promises";
import type {
  BenchmarkPackManifest,
  DimensionRawMetrics,
  DimensionScores,
  PackScoreSummary,
  ParetoPoint,
  PricingRate,
  PricingTable,
  ReplayCallSample,
  Scorecard,
  ServiceTier,
  TokenUsage,
} from "./types.ts";

function isPricingRate(value: unknown): value is PricingRate {
  if (typeof value !== "object" || value === null) return false;
  return ["input", "cacheRead", "cacheWrite", "output"].every(key => {
    const rate: unknown = (value as Record<string, unknown>)[key];
    return typeof rate === "number" && Number.isFinite(rate) && rate >= 0;
  });
}

export async function loadPricingTable(path: string): Promise<PricingTable> {
  const table: unknown = JSON.parse(await readFile(path, "utf8"));
  if (typeof table !== "object" || table === null
    || !("schemaVersion" in table) || table.schemaVersion !== "1.0.0"
    || !("updatedAt" in table) || typeof table.updatedAt !== "string"
    || !("currency" in table) || table.currency !== "USD"
    || !("unit" in table) || table.unit !== "per_1m_tokens"
    || !("models" in table) || typeof table.models !== "object" || table.models === null || Array.isArray(table.models)) {
    throw new Error(`Invalid pricing table: ${path}`);
  }
  for (const [model, rates] of Object.entries(table.models) as [string, unknown][]) {
    if (typeof rates !== "object" || rates === null || !("standard" in rates)
      || !isPricingRate(rates.standard) || ("flex" in rates && !isPricingRate(rates.flex))) {
      throw new Error(`Invalid rates for model "${model}" in ${path}`);
    }
  }
  return table as PricingTable;
}

export function calculateTokenCostUsd(
  usage: TokenUsage, model: string, serviceTier: ServiceTier, pricingTable: PricingTable,
): { usd: number; knownModel: boolean } {
  const rates = Object.hasOwn(pricingTable.models, model) ? pricingTable.models[model] : undefined;
  if (!rates) return { usd: 0, knownModel: false };
  const rate = (serviceTier === "flex" ? rates.flex : undefined) ?? rates.standard;
  const read = usage.cacheReadTokens ?? 0;
  const write = usage.cacheWriteTokens ?? 0;
  const uncached = Math.max(0, usage.inputTokens - read - write);
  return {
    usd: (uncached * rate.input + read * rate.cacheRead + write * rate.cacheWrite + usage.outputTokens * rate.output) / 1e6,
    knownModel: true,
  };
}

export function calculateSteh(samples: readonly (TokenUsage | ReplayCallSample)[], activeHours: number): number {
  if (activeHours <= 0) return 0;
  const scaledTokens = samples.reduce((total, sample) => {
    const usage = "inputTokens" in sample ? sample : sample.usage;
    if (!usage) return total;
    const hit = usage.cacheReadTokens ?? 0;
    const miss = Math.max(0, usage.inputTokens - hit);
    return total + 0.1 * hit + miss + 1.5 * usage.outputTokens;
  }, 0);
  return scaledTokens / activeHours;
}

const defaultWeights = {
  taskCompletion: 0.35,
  executionReliability: 0.25,
  recoveryAntiLoop: 0.15,
  epistemicDiscipline: 0.10,
  responsiveness: 0.15,
} satisfies DimensionScores;

function unitInterval(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function weightedMean(samples: readonly { value: number; weight: number }[]): number {
  const { sum, weight } = samples.reduce((total, sample) => {
    if (!Number.isFinite(sample.weight) || sample.weight < 0) {
      throw new Error(`Invalid scoring weight: ${sample.weight}`);
    }
    return { sum: total.sum + sample.value * sample.weight, weight: total.weight + sample.weight };
  }, { sum: 0, weight: 0 });
  return weight === 0 ? 0 : sum / weight;
}

export function scoreFiveDimensions(
  metrics: DimensionRawMetrics, weights?: Partial<DimensionScores>,
): { ludensMinecraftScore: number; dimensions: DimensionScores } {
  const taskCompletion = weightedMean(metrics.scenarios.map(scenario => {
    const milestone = unitInterval(scenario.milestoneScore / 100);
    const timeBonus = milestone === 1 && scenario.reachedAtMs !== undefined && scenario.timeLimitMs > 0
      ? 0.15 * unitInterval((scenario.timeLimitMs - scenario.reachedAtMs) / scenario.timeLimitMs)
      : 0;
    return { value: unitInterval(0.85 * milestone + timeBonus) * 100, weight: scenario.weight ?? 1 };
  }));

  const executionReliability = 35 * unitInterval(metrics.toolSuccessRate) + 30 * (1 - unitInterval(metrics.schemaErrorRate))
    + 25 * unitInterval(metrics.sequenceSuccessRate) + 10 * unitInterval(metrics.sequenceShare / 0.35);
  const survival = unitInterval(1 - 0.35 * metrics.avoidableDeaths);
  const recoveryAntiLoop = 40 * unitInterval(metrics.recoverWithinTwoStepsRate) + 25 * (1 - unitInterval(metrics.duplicateCallRate))
    + 20 * (1 - unitInterval(metrics.moveStepRatio / 0.40)) + 15 * survival;
  const epistemicDiscipline = 50 * unitInterval(metrics.evidenceMatchRate) + 30 * unitInterval(metrics.workspaceHygieneRate)
    + 20 * (1 - unitInterval(metrics.redundantQueryRate));
  const responsiveness = 50 * unitInterval((8000 - metrics.latencyP50Ms) / 6000)
    + 50 * unitInterval(metrics.okActionsPerMinute / 12);

  const dimensions = {
    taskCompletion,
    executionReliability: Math.max(0, Math.min(100, executionReliability)),
    recoveryAntiLoop: Math.max(0, Math.min(100, recoveryAntiLoop)),
    epistemicDiscipline: Math.max(0, Math.min(100, epistemicDiscipline)),
    responsiveness: Math.max(0, Math.min(100, responsiveness)),
  };
  const ludensMinecraftScore = weightedMean((Object.keys(defaultWeights) as (keyof DimensionScores)[]).map(key => ({
    value: dimensions[key],
    weight: weights?.[key] ?? defaultWeights[key],
  })));
  return { ludensMinecraftScore, dimensions };
}

export function computeParetoFrontier<T extends ParetoPoint>(points: readonly T[]): Array<T & { dominated: boolean }> {
  return points.map(point => ({
    ...point,
    dominated: points.some(other => other.cost <= point.cost && other.score >= point.score
      && (other.cost < point.cost || other.score > point.score)),
  }));
}

export function buildScorecard(input: Pick<Scorecard, "runId" | "target" | "economics" | "diagnostics" | "behavioralProfile"> & {
  packs: readonly {
    manifest: Pick<BenchmarkPackManifest, "packId" | "version" | "kind" | "contentSha256">;
    score: PackScoreSummary;
    weight?: number;
  }[];
}): Scorecard {
  const packsExecuted = input.packs.map(({ manifest: { packId, version, kind, contentSha256 } }) => ({
    packId, version, kind, contentSha256,
  }));
  const byPack = Object.fromEntries(input.packs.map(({ manifest, score }) => [
    `${manifest.packId}@${manifest.version}`, score,
  ]));
  if (Object.keys(byPack).length !== input.packs.length) throw new Error("Duplicate pack in scorecard");
  const compositeScore = weightedMean(input.packs.map(({ score, weight }) => ({
    value: score.ludensMinecraftScore,
    weight: weight ?? 1,
  })));
  return {
    schemaVersion: "1.0.0",
    runId: input.runId,
    packsExecuted,
    target: input.target,
    scores: { compositeScore, byPack },
    economics: input.economics,
    diagnostics: input.diagnostics,
    ...(input.behavioralProfile ? { behavioralProfile: input.behavioralProfile } : {}),
  };
}
