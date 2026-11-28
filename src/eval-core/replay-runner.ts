import { calculateSteh, calculateTokenCostUsd } from "./scorer.ts";
import type {
  ModelProviderClient, PricingTable, ReasoningRequest, ReplayCallSample, ReplaySlice, ReplaySliceResult, ServiceTier,
} from "./types.ts";

let lastSessionTimestamp = 0;

export async function runReplaySlice(options: {
  slice: ReplaySlice;
  provider: ModelProviderClient;
  model: string;
  pricingTable: PricingTable;
  serviceTier?: ServiceTier;
  reasoning?: ReasoningRequest;
  maxOutputTokens?: number;
  sessionId?: string;
  signal?: AbortSignal;
}): Promise<ReplaySliceResult> {
  const { slice, provider, model, pricingTable, signal } = options;
  let sessionId = options.sessionId;
  if (sessionId === undefined) {
    // Keep back-to-back replays of the same slice independent even within a single millisecond.
    lastSessionTimestamp = Math.max(Date.now(), lastSessionTimestamp + 1);
    sessionId = `replay-${slice.id}-${lastSessionTimestamp}`;
  }
  const samples: ReplayCallSample[] = [];
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let cacheCliffCount = 0;
  let totalUsd = 0;
  const steadyWrites: number[] = [];

  for (const [callIndex, request] of slice.requests.entries()) {
    if (signal?.aborted) break;
    const requestedTier = options.serviceTier ?? request.serviceTier;
    const started = performance.now();
    try {
      const response = await provider.generate({
        ...request, model, sessionId, serviceTier: requestedTier,
        reasoning: options.reasoning ?? request.reasoning,
        maxOutputTokens: options.maxOutputTokens ?? request.maxOutputTokens,
      }, signal);
      const latencyMs = performance.now() - started;
      const { usage, flexFallbackFrom, executedModel } = response;
      const serviceTier = response.serviceTier ?? (flexFallbackFrom ? "default" : requestedTier);
      samples.push({ callIndex, latencyMs, usage, serviceTier, flexFallbackFrom });
      if (!usage) continue;

      const read = usage.cacheReadTokens ?? 0;
      inputTokens += usage.inputTokens;
      cacheReadTokens += read;
      const priced = calculateTokenCostUsd(usage, executedModel ?? model, serviceTier ?? "default", pricingTable);
      totalUsd += priced.knownModel ? priced.usd
        : calculateTokenCostUsd(usage, model, serviceTier ?? "default", pricingTable).usd;
      if (callIndex === 0) continue;
      if (usage.inputTokens > 10_000 && read / usage.inputTokens < 0.25) cacheCliffCount++;
      else steadyWrites.push(usage.cacheWriteTokens ?? Math.max(0, usage.inputTokens - read));
    } catch (error) {
      samples.push({
        callIndex, latencyMs: performance.now() - started,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const latencies = samples.map(sample => sample.latencyMs).sort((left, right) => left - right);
  const activeHours = samples.length ? Math.max(1, latencies.reduce((sum, latency) => sum + latency, 0)) / 3_600_000 : 0;
  steadyWrites.sort((left, right) => left - right);
  const medianLow = steadyWrites[Math.floor((steadyWrites.length - 1) / 2)] ?? 0;
  const medianHigh = steadyWrites[Math.floor(steadyWrites.length / 2)] ?? 0;
  return {
    sliceId: slice.id,
    samples,
    activeHours,
    cacheHitRate: inputTokens === 0 ? 0 : cacheReadTokens / inputTokens,
    cacheCliffCount,
    steadyCacheWriteTokens: (medianLow + medianHigh) / 2,
    latencyP50Ms: latencies[Math.ceil(latencies.length * 0.5) - 1] ?? 0,
    latencyP90Ms: latencies[Math.ceil(latencies.length * 0.9) - 1] ?? 0,
    stehTokensPerHour: calculateSteh(samples, activeHours),
    estimatedHourlyUsd: activeHours ? totalUsd / activeHours : 0,
  };
}
