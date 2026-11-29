export type ScoreDimension = "taskCompletion" | "executionReliability" | "recoveryAntiLoop" | "epistemicDiscipline" | "responsiveness";
export type BenchmarkPackKind = "base" | "expansion" | "regression" | "holdout";

export interface BenchmarkPackManifest {
  readonly schemaVersion: "1.0.0";
  readonly packId: string;
  readonly version: string;
  readonly kind: BenchmarkPackKind;
  readonly game: string;
  readonly description: string;
  readonly compatibility?: {
    readonly minLudensCore?: string;
    readonly minAdapter?: string;
  };
  readonly tracks: {
    readonly frozenCasesDir?: string;
    readonly replaySlicesDir?: string;
    readonly sandboxScenariosDir?: string;
    readonly enduranceConfigsDir?: string;
  };
  readonly scoringWeights?: Partial<Record<ScoreDimension, number>>;
  readonly contentSha256: string;
}

export type ServiceTier = "auto" | "default" | "flex" | "priority";

export interface ToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
  readonly argumentsError?: string;
}

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
}

export interface MindMessage {
  readonly role: "system" | "user" | "assistant" | "tool";
  readonly content?: string | null;
  readonly toolCalls?: readonly ToolCall[];
  readonly toolCallId?: string;
}

export interface ReasoningRequest {
  readonly enabled: boolean;
  readonly effort?: string;
}

export interface TokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly reasoningTokens?: number;
}

export interface ModelRequest {
  readonly model?: string;
  readonly messages: readonly MindMessage[];
  readonly tools?: readonly ToolDefinition[];
  readonly sessionId?: string;
  readonly maxOutputTokens?: number;
  readonly temperature?: number;
  readonly serviceTier?: ServiceTier;
  readonly reasoning?: ReasoningRequest;
}

export interface ModelResponse {
  readonly text?: string;
  readonly toolCalls?: readonly ToolCall[];
  readonly usage?: TokenUsage;
  readonly executedModel?: string;
  readonly serviceTier?: ServiceTier;
  readonly flexFallbackFrom?: string;
}

export interface ModelProviderClient {
  generate(request: ModelRequest, signal?: AbortSignal): Promise<ModelResponse>;
}

export interface FrozenCaseCheckerSpec {
  readonly id: string;
  readonly weight?: number;
  readonly params?: Readonly<Record<string, unknown>>;
}

export interface FrozenCase {
  readonly id: string;
  readonly packId: string;
  readonly category: string;
  readonly tags: readonly string[];
  readonly dimensions: readonly ScoreDimension[];
  readonly source: {
    readonly archive: string;
    readonly traceId: string;
    readonly capturedAt: string;
  };
  readonly request: ModelRequest;
  readonly checkers: readonly FrozenCaseCheckerSpec[];
  readonly passThreshold?: number;
  readonly rubric?: {
    readonly scenarioSummary: string;
    readonly score2Criteria: string;
    readonly score1Criteria: string;
    readonly score0Criteria: string;
  };
}

export interface CheckerResult {
  readonly score: number;
  readonly reason?: string;
}

export type CheckerFn = (
  frozenCase: FrozenCase,
  response: ModelResponse,
  params: Readonly<Record<string, unknown>>,
) => CheckerResult;

export interface FrozenCaseEvaluation {
  readonly caseId: string;
  readonly hardScore: number;
  readonly passed: boolean;
  readonly checkerResults: readonly (CheckerResult & { readonly id: string; readonly weight: number })[];
}

export interface FrozenCaseRunResult {
  readonly caseId: string;
  readonly latencyMs: number;
  readonly response?: ModelResponse;
  readonly evaluation?: FrozenCaseEvaluation;
  readonly error?: string;
}

export interface ReplaySlice {
  readonly id: string;
  readonly requests: readonly ModelRequest[];
  readonly events?: readonly { readonly callIndex: number; readonly kind: "epoch-rotation" | "history-compaction" }[];
}

export interface ReplayCallSample {
  readonly callIndex: number;
  readonly usage?: TokenUsage;
  readonly latencyMs: number;
  readonly serviceTier?: ServiceTier;
  readonly flexFallbackFrom?: string;
  readonly error?: string;
}

export interface ReplaySliceResult {
  readonly sliceId: string;
  readonly samples: readonly ReplayCallSample[];
  readonly activeHours: number;
  readonly cacheHitRate: number;
  readonly cacheCliffCount: number;
  readonly steadyCacheWriteTokens: number;
  readonly latencyP50Ms: number;
  readonly latencyP90Ms: number;
  readonly stehTokensPerHour: number;
  readonly estimatedHourlyUsd: number;
}

export interface MilestoneRule {
  readonly id: string;
  readonly points: number;
  readonly probe: string;
  readonly params?: Readonly<Record<string, unknown>>;
}

export interface SandboxScenarioDefinition {
  readonly id: string;
  readonly description: string;
  readonly goal: string;
  readonly timeLimitMs: number;
  readonly maxCalls: number;
  readonly milestones: readonly MilestoneRule[];
  readonly weight?: number;
}

export interface SandboxDriver {
  reset(scenarioId: string): Promise<void>;
  probeState(): Promise<Record<string, unknown>>;
  teardown(): Promise<void>;
}

export interface ScenarioRepeatResult {
  readonly scenarioId: string;
  readonly repeat: number;
  readonly milestoneScore: number;
  readonly reachedMilestones: readonly string[];
  readonly elapsedMs: number;
  readonly calls: number;
  readonly passed: boolean;
  readonly error?: string;
}

export interface EnduranceConfig {
  readonly id: string;
  readonly seed: string | number;
  readonly durationMinutes: number;
  readonly milestones: readonly MilestoneRule[];
}

export interface LoadedPackHeader {
  readonly packDir: string;
  readonly manifest: BenchmarkPackManifest;
}

export interface LoadedBenchmarkPack extends LoadedPackHeader {
  readonly frozenCases: readonly FrozenCase[];
  readonly replaySlices: readonly ReplaySlice[];
  readonly sandboxScenarios: readonly SandboxScenarioDefinition[];
  readonly enduranceConfigs: readonly EnduranceConfig[];
}

export interface PricingRate {
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly output: number;
}

export interface PricingTable {
  readonly schemaVersion: "1.0.0";
  readonly updatedAt: string;
  readonly currency: "USD";
  readonly unit: "per_1m_tokens";
  readonly models: Readonly<Record<string, { readonly standard: PricingRate; readonly flex?: PricingRate }>>;
}

export interface DimensionRawMetrics {
  readonly scenarios: readonly {
    readonly milestoneScore: number;
    readonly timeLimitMs: number;
    readonly reachedAtMs?: number;
    /** The caller supplies a weight of 2 for Track B scenario B6. */
    readonly weight?: number;
  }[];
  readonly toolSuccessRate: number;
  readonly schemaErrorRate: number;
  readonly sequenceSuccessRate: number;
  readonly sequenceShare: number;
  readonly recoverWithinTwoStepsRate: number;
  readonly duplicateCallRate: number;
  readonly moveStepRatio: number;
  readonly avoidableDeaths: number;
  readonly evidenceMatchRate: number;
  readonly workspaceHygieneRate: number;
  readonly redundantQueryRate: number;
  readonly latencyP50Ms: number;
  readonly okActionsPerMinute: number;
}

export type DimensionScores = Readonly<Record<ScoreDimension, number>>;

export interface EconomicsSummary {
  readonly totalUsd: number;
  readonly estimatedHourlyUsd: number;
  readonly usdPer100OkActions: number;
  readonly stehTokensPerHour: number;
  readonly cacheHitRate: number;
  readonly flexFallbackRate: number;
  readonly latencyP50Ms: number;
  readonly latencyP90Ms: number;
}

export interface DiagnosticsSummary {
  readonly schemaErrorRate: number;
  readonly sequenceSuccessRate: number;
  readonly moveStepRatio: number;
  readonly topFailureReasons: readonly { readonly reason: string; readonly count: number }[];
}

export interface PackScoreSummary {
  readonly ludensMinecraftScore: number;
  readonly dimensions?: DimensionScores;
  readonly trackA?: { readonly hardScore: number; readonly judgeScore?: number; readonly cases: number };
  readonly trackB?: {
    readonly repeats: number;
    readonly scenarios: Readonly<Record<string, { readonly mean: number; readonly std: number; readonly pass3: boolean }>>;
  };
}

export type BehavioralAxisKey =
  | "actionVsScout"
  | "boldnessVsCaution"
  | "deepStageVsMicroStage"
  | "divergentVsTunnel"
  | "plannerVsReactive"
  | "adaptiveVsRigid";

export interface BehavioralAxisScore {
  /** Continuous bidirectional preference in [-1, +1], independent of capability score. */
  readonly value: number;
  readonly sampleCount: number;
}

export interface BehavioralProfile {
  readonly schemaVersion: "1.0.0";
  readonly axes: Readonly<Record<BehavioralAxisKey, BehavioralAxisScore>>;
  readonly riskQuadrant: {
    /** C1-C3 normal-progress boldness rate (0..100). */
    readonly boldnessX: number | null;
    /** C5 genuine lethal-hazard avoidance rate (0..100). */
    readonly safetyY: number | null;
  };
  readonly activityMix: {
    readonly building: number;
    readonly farming: number;
    readonly mining: number;
    readonly exploring: number;
    readonly organizing: number;
  };
  readonly agendaHabits: {
    readonly addCount: number;
    readonly listOnlyCount: number;
    readonly detourCount: number;
    readonly ignoredCount: number;
  };
  readonly sourcePacks: readonly string[];
}

export interface Scorecard {
  readonly schemaVersion: "1.0.0";
  readonly runId: string;
  readonly packsExecuted: readonly Pick<BenchmarkPackManifest, "packId" | "version" | "kind" | "contentSha256">[];
  readonly target: {
    readonly providerId: string;
    readonly baseUrl: string;
    readonly model: string;
    readonly executedModel: string;
    readonly serviceTier: ServiceTier;
    readonly reasoning?: ReasoningRequest;
    readonly ludensCommit: string;
    readonly adapterVersion: string;
  };
  readonly scores: {
    readonly compositeScore: number;
    readonly byPack: Readonly<Record<string, PackScoreSummary>>;
  };
  readonly economics: EconomicsSummary;
  readonly diagnostics: DiagnosticsSummary;
  readonly behavioralProfile?: BehavioralProfile;
}

export interface ParetoPoint {
  readonly cost: number;
  readonly score: number;
}
