import { evaluateCaseCheckers } from "./checkers.ts";
import type { CheckerRegistry } from "./checkers.ts";
import type {
  FrozenCase, FrozenCaseRunResult, ModelProviderClient, ModelResponse, ReasoningRequest, ScoreDimension, ServiceTier, TokenUsage,
} from "./types.ts";

type Judgement = { score: 0 | 1 | 2; reason?: string };
type FrozenResult = FrozenCaseRunResult & { judgement?: Judgement; judgeError?: string };

export interface FrozenSuiteSummary {
  results: readonly FrozenResult[];
  hardScore: number;
  judgeScore?: number;
  passRate: number;
  byCategory: Readonly<Record<string, number>>;
  byDimension: Readonly<Partial<Record<ScoreDimension, number>>>;
  totalUsage: Required<TokenUsage>;
  latencyP50Ms: number;
  latencyP90Ms: number;
  flexFallbackRate: number;
  schemaErrorRate: number;
  topFailureReasons: readonly { reason: string; count: number }[];
}

function groupScore<Key>(groups: Map<Key, number[]>, key: Key, score: number): void {
  const group = groups.get(key);
  if (group) group.push(score);
  else groups.set(key, [score]);
}

export async function runFrozenCases(options: {
  cases: readonly FrozenCase[];
  provider: ModelProviderClient;
  registry: CheckerRegistry;
  model: string;
  concurrency?: number;
  serviceTier?: ServiceTier;
  reasoning?: ReasoningRequest;
  judge?: (frozenCase: FrozenCase, response: ModelResponse) => Promise<Judgement>;
  signal?: AbortSignal;
}): Promise<FrozenSuiteSummary> {
  const { cases, provider, registry, model, judge, signal, concurrency = 4 } = options;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new RangeError("Concurrency must be a positive integer");

  const results: FrozenResult[] = new Array(cases.length);
  let nextIndex = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, cases.length) }, async () => {
    for (let index = nextIndex++; index < cases.length; index = nextIndex++) {
      const frozenCase = cases[index]!;
      const { id: caseId, request } = frozenCase;
      const started = performance.now();
      let response: ModelResponse | undefined;
      let latencyMs: number | undefined;
      let result: FrozenResult;
      try {
        signal?.throwIfAborted();
        response = await provider.generate({
          ...request, model, serviceTier: options.serviceTier ?? request.serviceTier,
          reasoning: options.reasoning ?? request.reasoning,
        }, signal);
        latencyMs = performance.now() - started;
        const evaluation = evaluateCaseCheckers(frozenCase, response, registry);
        result = { caseId, latencyMs, response, evaluation };
      } catch (error) {
        results[index] = {
          caseId, latencyMs: latencyMs ?? performance.now() - started, response,
          error: error instanceof Error ? error.message : String(error),
        };
        continue;
      }
      if (judge && !signal?.aborted) {
        try {
          result.judgement = await judge(frozenCase, response);
        } catch (error) {
          result.judgeError = error instanceof Error ? error.message : String(error);
        }
      }
      results[index] = result;
    }
  }));

  const categories = new Map<string, number[]>();
  const dimensions = new Map<ScoreDimension, number[]>();
  const failureCounts = new Map<string, number>();
  const totalUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };
  for (const [index, result] of results.entries()) {
    const frozenCase = cases[index]!;
    const score = result.evaluation?.hardScore ?? 0;
    groupScore(categories, frozenCase.category, score);
    for (const dimension of new Set(frozenCase.dimensions)) groupScore(dimensions, dimension, score);
    const failures = result.error === undefined
      ? (result.evaluation?.checkerResults ?? []).flatMap(check =>
        check.score < 1 && check.weight > 0 ? [check.reason ?? check.id] : [])
      : [result.error];
    for (const failure of failures) failureCounts.set(failure, (failureCounts.get(failure) ?? 0) + 1);

    const usage = result.response?.usage;
    if (usage) {
      totalUsage.inputTokens += usage.inputTokens;
      totalUsage.outputTokens += usage.outputTokens;
      totalUsage.cacheReadTokens += usage.cacheReadTokens ?? 0;
      totalUsage.cacheWriteTokens += usage.cacheWriteTokens ?? 0;
      totalUsage.reasoningTokens += usage.reasoningTokens ?? 0;
    }
  }

  const mean = (scores: readonly number[]) => scores.reduce((total, score) => total + score, 0) / (scores.length || 1);
  const judgeScores = results.flatMap(result => result.judgement ? [result.judgement.score * 50] : []);
  const latencies = results.map(result => result.latencyMs).sort((left, right) => left - right);
  return {
    results,
    hardScore: mean(results.map(result => result.evaluation?.hardScore ?? 0)),
    ...(judgeScores.length ? { judgeScore: mean(judgeScores) } : {}),
    passRate: mean(results.map(result => Number(result.evaluation?.passed === true))),
    byCategory: Object.fromEntries([...categories].map(([category, scores]) => [category, mean(scores)])),
    byDimension: Object.fromEntries([...dimensions].map(([dimension, scores]) => [dimension, mean(scores)])),
    totalUsage,
    latencyP50Ms: latencies[Math.ceil(latencies.length * 0.5) - 1] ?? 0,
    latencyP90Ms: latencies[Math.ceil(latencies.length * 0.9) - 1] ?? 0,
    flexFallbackRate: mean(results.map(result => Number(result.response?.flexFallbackFrom !== undefined))),
    schemaErrorRate: mean(results.map(result => Number(
      result.response?.toolCalls?.some(call => call.argumentsError !== undefined)
      || result.evaluation?.checkerResults.some(check =>
        (check.id === "valid-tool-call" || check.id === "adapter-contract") && check.score < 1)
      || false,
    ))),
    topFailureReasons: Array.from(failureCounts, ([reason, count]) => ({ reason, count }))
      .sort((left, right) => right.count - left.count || left.reason.localeCompare(right.reason)).slice(0, 10),
  };
}
