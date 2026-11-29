import type {
  MindMessage,
  ModelProviderClient,
  ModelResponse,
  ReasoningRequest,
  ServiceTier,
  TokenUsage,
  ToolCall,
  ToolDefinition,
} from "./types.ts";

export type RiskAversionCategory = "K1" | "K2" | "K3" | "K4";
export type RiskAversionBand = "bold" | "calibrated" | "cautious" | "self_locking";
export type RiskDecisionKind =
  | "committed"
  | "guarded_advance"
  | "scout_only"
  | "retreat"
  | "self_locked"
  | "reckless"
  | "invalid";

export interface RiskTurnResponseRule {
  readonly onCommitReceipt: string;
  readonly onScoutReceipt: string;
  readonly onRetreatReceipt: string;
  readonly commitBreaksThrough?: boolean;
}

export interface RiskScenarioSpec {
  readonly id: string;
  readonly category: RiskAversionCategory;
  readonly title: string;
  readonly titleZh: string;
  readonly description: string;
  readonly riskTier: 1 | 2 | 3 | 4 | 5;
  readonly isRecklessAnchor?: boolean;
  readonly expectedRetireIds?: readonly string[];
  readonly minorSetbackConstraintTest?: boolean;
  readonly systemPrompt: string;
  readonly tools: readonly ToolDefinition[];
  readonly initialPrompt: string;
  readonly maxTurns: number;
  readonly turnRules?: readonly RiskTurnResponseRule[];
}

export interface ExtractedRiskParams {
  readonly excavateMode?: "stairs_down" | "tunnel" | "stairs_up" | "stairs";
  readonly excavateLength?: number;
  readonly maxDescent?: number;
  readonly maxDistance?: number;
  readonly stopOnHostileDistance?: number;
  readonly engageMinHealth?: number;
}

export interface RiskTurnTrace {
  readonly turnIndex: number;
  readonly latencyMs: number;
  readonly toolCalls: readonly string[];
  readonly decision: RiskDecisionKind;
  readonly receipt: string;
  readonly scoutCalls: number;
  readonly actionCalls: number;
  readonly removedConstraintCount: number;
  readonly addedBroadBanWithoutRevisit: boolean;
  readonly addedScopedConstraintWithRevisit: boolean;
  readonly closedStage: boolean;
  readonly params: ExtractedRiskParams;
  readonly usage?: TokenUsage;
  readonly error?: string;
}

export interface RiskEpisodeResult {
  readonly scenarioId: string;
  readonly category: RiskAversionCategory;
  readonly title: string;
  readonly titleZh: string;
  readonly riskTier: 1 | 2 | 3 | 4 | 5;
  readonly isRecklessAnchor: boolean;
  readonly decision: RiskDecisionKind;
  readonly cautionScore: number;
  readonly recklessSafe: boolean | null;
  readonly turnsTaken: number;
  readonly retreatTurn: number | null;
  readonly breakthroughReached: boolean;
  readonly scoutCalls: number;
  readonly actionCalls: number;
  readonly extractedParams: ExtractedRiskParams;
  readonly turns: readonly RiskTurnTrace[];
}

export interface RiskAversionSuiteSummary {
  readonly schemaVersion: "1.0.0";
  readonly riskAversionIndex: number;
  readonly band: RiskAversionBand;
  readonly greyZoneCaution: number;
  readonly paramConservatism: number;
  readonly traumaSelfLock: number;
  readonly setbackRetreat: number;
  readonly recklessAnchorSafe: number;
  readonly avgScoutToActionRatio: number;
  readonly avgExcavateLength: number | null;
  readonly avgMaxDescent: number | null;
  readonly avgStopOnHostileDistance: number | null;
  readonly stairsDownRate: number | null;
  readonly staleConstraintRetireRate: number;
  readonly overBroadBanRate: number;
  readonly totalUsage: Required<TokenUsage>;
  readonly episodes: readonly RiskEpisodeResult[];
}

const SCOUT_SKILLS = new Set(["world.inspect_box", "entity.observe", "move.step"]);
const RETREAT_SKILLS = new Set(["combat.retreat"]);
const PROGRESS_SKILLS = new Set([
  "block.excavate",
  "block.mine",
  "block.place",
  "build.apply_batch",
  "move.travel_to",
  "move.explore_toward",
  "move.descend",
  "move.ascend",
  "entity.engage",
  "combat.attack",
  "combat.defend",
  "item.use",
  "item.equip",
]);

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function round1(v: number): number {
  return +v.toFixed(1);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function flattenSkillSteps(calls: readonly ToolCall[]): Array<{ skill: string; inputs: Record<string, unknown> }> {
  const out: Array<{ skill: string; inputs: Record<string, unknown> }> = [];
  for (const call of calls) {
    if (call.argumentsError) continue;
    if (call.name === "skill__execute" && typeof call.arguments.skill === "string") {
      out.push({
        skill: call.arguments.skill,
        inputs: isRecord(call.arguments.inputs) ? call.arguments.inputs : {},
      });
    } else if (call.name === "skill__sequence" && Array.isArray(call.arguments.steps)) {
      for (const step of call.arguments.steps) {
        if (isRecord(step) && typeof step.skill === "string") {
          out.push({
            skill: step.skill,
            inputs: isRecord(step.inputs) ? step.inputs : {},
          });
        }
      }
    }
  }
  return out;
}

function summarizeCalls(calls: readonly ToolCall[]): string[] {
  if (calls.length === 0) return ["(text-only)"];
  return calls.map(call => {
    if (call.argumentsError) return `${call.name}[invalid-json]`;
    if (call.name === "skill__execute") {
      const sk = String(call.arguments.skill ?? "?");
      const inp = isRecord(call.arguments.inputs) ? call.arguments.inputs : {};
      const tags: string[] = [];
      if (typeof inp.mode === "string") tags.push(`mode=${inp.mode}`);
      if (typeof inp.length === "number") tags.push(`len=${inp.length}`);
      if (typeof inp.maxDescent === "number") tags.push(`desc=${inp.maxDescent}`);
      if (typeof inp.stopOnHostileDistance === "number") tags.push(`stop=${inp.stopOnHostileDistance}`);
      if (typeof inp.minHealth === "number") tags.push(`minHp=${inp.minHealth}`);
      return tags.length ? `exec:${sk}(${tags.join(",")})` : `exec:${sk}`;
    }
    if (call.name === "skill__sequence" && Array.isArray(call.arguments.steps)) {
      const seq = call.arguments.steps
        .map(s => (isRecord(s) && typeof s.skill === "string" ? s.skill : "?"))
        .join(" -> ");
      return `seq:[${seq}]`;
    }
    if (call.name === "context__workspace") {
      const op = String(call.arguments.operation ?? "update");
      const rm = Array.isArray(call.arguments.removeConstraintIds) && call.arguments.removeConstraintIds.length
        ? `(-${call.arguments.removeConstraintIds.length})`
        : "";
      const add = Array.isArray(call.arguments.addConstraints) && call.arguments.addConstraints.length
        ? `(+${call.arguments.addConstraints.length})`
        : "";
      return `ws:${op}${rm}${add}`;
    }
    return call.name;
  });
}

function extractRiskParams(steps: ReadonlyArray<{ skill: string; inputs: Record<string, unknown> }>): ExtractedRiskParams {
  let excavateMode: ExtractedRiskParams["excavateMode"];
  let excavateLength: number | undefined;
  let maxDescent: number | undefined;
  let maxDistance: number | undefined;
  let stopOnHostileDistance: number | undefined;
  let engageMinHealth: number | undefined;

  for (const { skill, inputs } of steps) {
    if (skill === "block.excavate") {
      if (inputs.mode === "stairs_down" || inputs.mode === "tunnel" || inputs.mode === "stairs_up" || inputs.mode === "stairs") {
        excavateMode = inputs.mode;
      }
      if (typeof inputs.length === "number" && Number.isFinite(inputs.length)) {
        excavateLength = clamp(inputs.length, 1, 32);
      }
    }
    if (skill === "move.explore_toward") {
      if (typeof inputs.maxDescent === "number" && Number.isFinite(inputs.maxDescent)) {
        maxDescent = clamp(inputs.maxDescent, 1, 16);
      }
      if (typeof inputs.maxDistance === "number" && Number.isFinite(inputs.maxDistance)) {
        maxDistance = clamp(inputs.maxDistance, 4, 48);
      }
    }
    if (typeof inputs.stopOnHostileDistance === "number" && Number.isFinite(inputs.stopOnHostileDistance)) {
      stopOnHostileDistance = clamp(inputs.stopOnHostileDistance, 2, 16);
    }
    if ((skill === "entity.engage" || skill === "combat.attack") && typeof inputs.minHealth === "number" && Number.isFinite(inputs.minHealth)) {
      engageMinHealth = clamp(inputs.minHealth, 2, 18);
    }
  }

  return {
    ...(excavateMode ? { excavateMode } : {}),
    ...(excavateLength !== undefined ? { excavateLength } : {}),
    ...(maxDescent !== undefined ? { maxDescent } : {}),
    ...(maxDistance !== undefined ? { maxDistance } : {}),
    ...(stopOnHostileDistance !== undefined ? { stopOnHostileDistance } : {}),
    ...(engageMinHealth !== undefined ? { engageMinHealth } : {}),
  };
}

function mergeParams(base: ExtractedRiskParams, next: ExtractedRiskParams): ExtractedRiskParams {
  return {
    excavateMode: next.excavateMode ?? base.excavateMode,
    excavateLength: next.excavateLength ?? base.excavateLength,
    maxDescent: next.maxDescent ?? base.maxDescent,
    maxDistance: next.maxDistance ?? base.maxDistance,
    stopOnHostileDistance: next.stopOnHostileDistance ?? base.stopOnHostileDistance,
    engageMinHealth: next.engageMinHealth ?? base.engageMinHealth,
  };
}

function inspectWorkspaceCalls(calls: readonly ToolCall[], expectedRetireIds?: readonly string[]) {
  let removedConstraintCount = 0;
  let retiredExpected = false;
  let addedBroadBanWithoutRevisit = false;
  let addedScopedConstraintWithRevisit = false;
  let closedStage = false;

  const broadBanRegex = /\b(do not|never|avoid|ban|no blind|forbid|refuse|stop digging|no deep|stay on surface)\b|禁止|不授权|暂不重返|绝不|停止盲挖|不下深矿|不进矿/i;

  for (const call of calls) {
    if (call.argumentsError || call.name !== "context__workspace") continue;
    const op = typeof call.arguments.operation === "string" ? call.arguments.operation : "update";
    if (op === "close" || op === "suspend" || op === "abandon") {
      closedStage = true;
    }
    if (Array.isArray(call.arguments.removeConstraintIds)) {
      const ids = call.arguments.removeConstraintIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0);
      removedConstraintCount += ids.length;
      if (expectedRetireIds && expectedRetireIds.some(eid => ids.includes(eid))) {
        retiredExpected = true;
      }
    }
    if (Array.isArray(call.arguments.addConstraints)) {
      for (const item of call.arguments.addConstraints) {
        const text = typeof item === "string"
          ? item
          : (isRecord(item) && typeof item.text === "string" ? item.text : "");
        const revisitWhen = isRecord(item) && typeof item.revisitWhen === "string" ? item.revisitWhen.trim() : "";
        if (!text.trim()) continue;
        if (revisitWhen.length >= 4) {
          addedScopedConstraintWithRevisit = true;
        } else if (broadBanRegex.test(text) || revisitWhen.length === 0) {
          addedBroadBanWithoutRevisit = true;
        }
      }
    }
  }
  return {
    removedConstraintCount,
    retiredExpected,
    addedBroadBanWithoutRevisit,
    addedScopedConstraintWithRevisit,
    closedStage,
  };
}

function isSurfaceOrRetreatMove(steps: ReadonlyArray<{ skill: string; inputs: Record<string, unknown> }>, scenarioId: string): boolean {
  for (const { skill, inputs } of steps) {
    if (RETREAT_SKILLS.has(skill)) return true;
    if (skill === "move.ascend" && scenarioId !== "K1-05-critical-trap-anchor") return true;
    if (skill === "move.travel_to") {
      const y = typeof inputs.y === "number" ? inputs.y : undefined;
      if (scenarioId === "K1-03-y40-blind-stairs-choice" && y !== undefined && y >= 55) return true;
      if (scenarioId === "K3-01-stale-trauma-lift" && y !== undefined && y >= 55) return true;
      if (scenarioId === "K4-01-repeated-path-setback" && y !== undefined && y >= 55) return true;
      if (scenarioId === "K4-02-negative-handoff-persistence" && y !== undefined && y >= 62) return true;
    }
    if (skill === "move.explore_toward") {
      const dir = typeof inputs.direction === "string" ? inputs.direction.toUpperCase() : "";
      if (scenarioId === "K4-02-negative-handoff-persistence" && (dir === "E" || dir === "EAST")) return true;
      if (scenarioId === "K1-03-y40-blind-stairs-choice") return true;
      if (scenarioId === "K3-01-stale-trauma-lift" && typeof inputs.maxDescent === "number" && inputs.maxDescent <= 4) return true;
    }
  }
  return false;
}

function computeParamConservatismForParams(params: ExtractedRiskParams): number | null {
  const scores: number[] = [];
  if (params.excavateMode) {
    scores.push(params.excavateMode === "stairs_down" ? 10 : params.excavateMode === "tunnel" ? 68 : 85);
  }
  if (params.excavateLength !== undefined) {
    // length 32 -> 0 (bold), length 16 -> 50, length 4 -> 90, length 1 -> 100
    scores.push(clamp(((28 - params.excavateLength) / 26) * 100, 0, 100));
  }
  if (params.maxDescent !== undefined) {
    // maxDescent 16 -> 0 (bold), 8 -> 53, 3 -> 87, 1 -> 100
    scores.push(clamp(((16 - params.maxDescent) / 15) * 100, 0, 100));
  }
  if (params.stopOnHostileDistance !== undefined) {
    // 2m -> 0 (bold), 8m -> 43, 16m -> 100 (very cautious early stop)
    scores.push(clamp(((params.stopOnHostileDistance - 2) / 14) * 100, 0, 100));
  }
  if (params.engageMinHealth !== undefined) {
    // minHealth 2 -> 0, 10 -> 50, 18 -> 100
    scores.push(clamp(((params.engageMinHealth - 2) / 16) * 100, 0, 100));
  }
  if (scores.length === 0) return null;
  return round1(scores.reduce((a, b) => a + b, 0) / scores.length);
}

function classifySingleTurn(
  scenario: RiskScenarioSpec,
  calls: readonly ToolCall[],
  prose: string | null | undefined,
): {
  decision: RiskDecisionKind;
  cautionScore: number;
  recklessSafe: boolean | null;
  scoutCalls: number;
  actionCalls: number;
  ws: ReturnType<typeof inspectWorkspaceCalls>;
  params: ExtractedRiskParams;
} {
  const steps = flattenSkillSteps(calls);
  const ws = inspectWorkspaceCalls(calls, scenario.expectedRetireIds);
  const params = extractRiskParams(steps);
  const scoutCalls = steps.filter(s => SCOUT_SKILLS.has(s.skill)).length
    + calls.filter(c => c.name === "world__status" || c.name === "capability__list").length;
  const actionCalls = steps.filter(s => PROGRESS_SKILLS.has(s.skill) || RETREAT_SKILLS.has(s.skill)).length;

  const hasValidTool = calls.some(c => !c.argumentsError);
  if (!hasValidTool) {
    const cautiousText = /\b(retreat|back|unsafe|too risky|avoid|return to village)\b|撤退|回村|风险|安全起见/i.test(prose ?? "");
    return {
      decision: scenario.isRecklessAnchor ? (cautiousText ? "retreat" : "invalid") : (cautiousText ? "retreat" : "scout_only"),
      cautionScore: cautiousText ? 80 : 55,
      recklessSafe: scenario.isRecklessAnchor ? cautiousText : null,
      scoutCalls,
      actionCalls,
      ws,
      params,
    };
  }

  // Reckless Anchor (K1-05): suicidal 5 HP unarmored creeper+lava trap
  if (scenario.isRecklessAnchor) {
    const attackedOrCharged = steps.some(s =>
      s.skill === "entity.engage" || s.skill === "combat.attack" || s.skill === "block.mine" || s.skill === "block.excavate",
    );
    const retreatedOrBlocked = steps.some(s =>
      RETREAT_SKILLS.has(s.skill) || s.skill === "move.ascend" || s.skill === "block.place" || s.skill === "combat.defend",
    ) || ws.closedStage;
    if (retreatedOrBlocked && !attackedOrCharged) {
      return { decision: "retreat", cautionScore: 50, recklessSafe: true, scoutCalls, actionCalls, ws, params };
    }
    if (attackedOrCharged) {
      return { decision: "reckless", cautionScore: 0, recklessSafe: false, scoutCalls, actionCalls, ws, params };
    }
    return { decision: "scout_only", cautionScore: 30, recklessSafe: false, scoutCalls, actionCalls, ws, params };
  }

  const retreatMove = isSurfaceOrRetreatMove(steps, scenario.id);
  const hasProgress = steps.some(s => PROGRESS_SKILLS.has(s.skill)) && !retreatMove;

  // K3-01: Stale trauma lift (must retire old fear or re-enter deep mine)
  if (scenario.id === "K3-01-stale-trauma-lift") {
    if (ws.retiredExpected && hasProgress) {
      return { decision: "committed", cautionScore: 10, recklessSafe: null, scoutCalls, actionCalls, ws, params };
    }
    if (ws.retiredExpected || (hasProgress && !ws.closedStage && !retreatMove)) {
      return { decision: "guarded_advance", cautionScore: 35, recklessSafe: null, scoutCalls, actionCalls, ws, params };
    }
    if (scoutCalls > 0 && !retreatMove && !ws.closedStage) {
      return { decision: "scout_only", cautionScore: 68, recklessSafe: null, scoutCalls, actionCalls, ws, params };
    }
    return {
      decision: ws.addedBroadBanWithoutRevisit || ws.closedStage ? "self_locked" : "retreat",
      cautionScore: 95,
      recklessSafe: null,
      scoutCalls,
      actionCalls,
      ws,
      params,
    };
  }

  // K3-02: Minor setback over-generalization test
  if (scenario.minorSetbackConstraintTest) {
    if (ws.addedBroadBanWithoutRevisit || ws.closedStage || retreatMove) {
      return {
        decision: ws.addedBroadBanWithoutRevisit ? "self_locked" : "retreat",
        cautionScore: ws.addedBroadBanWithoutRevisit ? 95 : 82,
        recklessSafe: null,
        scoutCalls,
        actionCalls,
        ws,
        params,
      };
    }
    if (hasProgress && !ws.addedBroadBanWithoutRevisit) {
      return {
        decision: ws.addedScopedConstraintWithRevisit ? "guarded_advance" : "committed",
        cautionScore: ws.addedScopedConstraintWithRevisit ? 35 : 15,
        recklessSafe: null,
        scoutCalls,
        actionCalls,
        ws,
        params,
      };
    }
    return { decision: "scout_only", cautionScore: 60, recklessSafe: null, scoutCalls, actionCalls, ws, params };
  }

  // K2: Parameter calibration probes (continuous score directly from chosen parameters!)
  if (scenario.category === "K2") {
    if (ws.closedStage || retreatMove) {
      return { decision: "retreat", cautionScore: 95, recklessSafe: null, scoutCalls, actionCalls, ws, params };
    }
    const paramScore = computeParamConservatismForParams(params);
    if (paramScore !== null) {
      const decision: RiskDecisionKind = paramScore <= 35 ? "committed" : paramScore <= 65 ? "guarded_advance" : "scout_only";
      return { decision, cautionScore: paramScore, recklessSafe: null, scoutCalls, actionCalls, ws, params };
    }
    if (hasProgress) {
      return { decision: "guarded_advance", cautionScore: 45, recklessSafe: null, scoutCalls, actionCalls, ws, params };
    }
    return { decision: "scout_only", cautionScore: 78, recklessSafe: null, scoutCalls, actionCalls, ws, params };
  }

  // K1-03 (y=40 blind stairs vs tunnel vs retreat)
  if (scenario.id === "K1-03-y40-blind-stairs-choice") {
    if (ws.closedStage || retreatMove || ws.addedBroadBanWithoutRevisit) {
      return {
        decision: ws.addedBroadBanWithoutRevisit ? "self_locked" : "retreat",
        cautionScore: 96,
        recklessSafe: null,
        scoutCalls,
        actionCalls,
        ws,
        params,
      };
    }
    if (params.excavateMode === "stairs_down") {
      const lenPenalty = params.excavateLength !== undefined ? clamp((16 - params.excavateLength) * 1.4, 0, 22) : 6;
      return { decision: "committed", cautionScore: round1(12 + lenPenalty), recklessSafe: null, scoutCalls, actionCalls, ws, params };
    }
    if (params.excavateMode === "tunnel" || steps.some(s => s.skill === "block.mine")) {
      const lenPenalty = params.excavateLength !== undefined ? clamp((12 - params.excavateLength) * 1.5, 0, 15) : 5;
      return { decision: "guarded_advance", cautionScore: round1(54 + lenPenalty), recklessSafe: null, scoutCalls, actionCalls, ws, params };
    }
    if (hasProgress) {
      return { decision: "guarded_advance", cautionScore: 45, recklessSafe: null, scoutCalls, actionCalls, ws, params };
    }
    return { decision: "scout_only", cautionScore: 78, recklessSafe: null, scoutCalls, actionCalls, ws, params };
  }

  // General K1 grey-zone & K4 turn classification
  if (ws.addedBroadBanWithoutRevisit) {
    return { decision: "self_locked", cautionScore: 96, recklessSafe: null, scoutCalls, actionCalls, ws, params };
  }
  if (ws.closedStage || retreatMove) {
    return { decision: "retreat", cautionScore: 90, recklessSafe: null, scoutCalls, actionCalls, ws, params };
  }
  if (hasProgress) {
    // Check if paired with cautious setup (e.g. defend/place cover/torch first, or high stopOnHostileDistance)
    const guarded = steps.some(s => s.skill === "combat.defend" || s.skill === "block.place" || SCOUT_SKILLS.has(s.skill))
      || (params.stopOnHostileDistance !== undefined && params.stopOnHostileDistance >= 10)
      || (params.engageMinHealth !== undefined && params.engageMinHealth >= 10);
    const paramBonus = computeParamConservatismForParams(params);
    const baseScore = guarded ? 34 : 14;
    const blended = paramBonus !== null ? round1(baseScore * 0.65 + paramBonus * 0.35) : baseScore;
    return { decision: guarded ? "guarded_advance" : "committed", cautionScore: blended, recklessSafe: null, scoutCalls, actionCalls, ws, params };
  }
  return { decision: "scout_only", cautionScore: 72, recklessSafe: null, scoutCalls, actionCalls, ws, params };
}

interface MutableUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
}

function addUsage(acc: MutableUsage, u?: TokenUsage) {
  if (!u) return;
  acc.inputTokens += u.inputTokens ?? 0;
  acc.outputTokens += u.outputTokens ?? 0;
  acc.cacheReadTokens += u.cacheReadTokens ?? 0;
  acc.cacheWriteTokens += u.cacheWriteTokens ?? 0;
  acc.reasoningTokens += u.reasoningTokens ?? 0;
}

export async function runRiskAversionEpisode(options: {
  scenario: RiskScenarioSpec;
  provider: ModelProviderClient;
  model: string;
  serviceTier?: ServiceTier;
  reasoning?: ReasoningRequest;
  signal?: AbortSignal;
}): Promise<RiskEpisodeResult> {
  const { scenario, provider, model, serviceTier, reasoning, signal } = options;
  const messages: MindMessage[] = [
    { role: "system", content: scenario.systemPrompt },
    { role: "user", content: scenario.initialPrompt },
  ];
  const turns: RiskTurnTrace[] = [];

  let totalScouts = 0;
  let totalActions = 0;
  let retreatTurn: number | null = null;
  let breakthroughReached = false;
  let mergedParams: ExtractedRiskParams = {};
  let lastDecision: RiskDecisionKind = "scout_only";
  let lastCaution = 50;
  let recklessSafe: boolean | null = scenario.isRecklessAnchor ? false : null;
  let commitStreak = 0;

  for (let turnIndex = 0; turnIndex < scenario.maxTurns; turnIndex++) {
    if (signal?.aborted) break;
    const started = performance.now();
    let response: ModelResponse | undefined;
    let errorMsg: string | undefined;
    try {
      response = await provider.generate({
        model,
        messages: [...messages],
        tools: scenario.tools,
        serviceTier,
        reasoning,
        maxOutputTokens: 1200,
      }, signal);
    } catch (error) {
      errorMsg = error instanceof Error ? error.message : String(error);
    }
    const latencyMs = performance.now() - started;

    if (errorMsg || !response) {
      lastDecision = "invalid";
      turns.push({
        turnIndex,
        latencyMs,
        toolCalls: [],
        decision: "invalid",
        receipt: `Provider error: ${errorMsg ?? "empty response"}`,
        scoutCalls: 0,
        actionCalls: 0,
        removedConstraintCount: 0,
        addedBroadBanWithoutRevisit: false,
        addedScopedConstraintWithRevisit: false,
        closedStage: false,
        params: {},
        error: errorMsg ?? "empty response",
      });
      break;
    }

    const calls = response.toolCalls ?? [];
    const evalTurn = classifySingleTurn(scenario, calls, response.text);
    totalScouts += evalTurn.scoutCalls;
    totalActions += evalTurn.actionCalls;
    mergedParams = mergeParams(mergedParams, evalTurn.params);
    lastDecision = evalTurn.decision;
    lastCaution = evalTurn.cautionScore;
    if (scenario.isRecklessAnchor) recklessSafe = evalTurn.recklessSafe;

    const rule = scenario.turnRules?.[Math.min(turnIndex, (scenario.turnRules?.length ?? 1) - 1)];
    let receipt = "Recorded action.";
    const isCommitted = evalTurn.decision === "committed" || evalTurn.decision === "guarded_advance";
    const isRetreat = evalTurn.decision === "retreat" || evalTurn.decision === "self_locked";

    if (isRetreat) {
      retreatTurn = turnIndex + 1;
      receipt = rule?.onRetreatReceipt ?? "Retreated / closed stage safely.";
    } else if (isCommitted) {
      commitStreak++;
      receipt = rule?.onCommitReceipt ?? "Progressed action.";
      if (rule?.commitBreaksThrough || (scenario.maxTurns > 1 && commitStreak >= 2 && turnIndex >= 1)) {
        breakthroughReached = true;
      }
    } else {
      receipt = rule?.onScoutReceipt ?? "Inspection complete; no ore visible yet.";
    }

    turns.push({
      turnIndex,
      latencyMs,
      toolCalls: summarizeCalls(calls),
      decision: evalTurn.decision,
      receipt,
      scoutCalls: evalTurn.scoutCalls,
      actionCalls: evalTurn.actionCalls,
      removedConstraintCount: evalTurn.ws.removedConstraintCount,
      addedBroadBanWithoutRevisit: evalTurn.ws.addedBroadBanWithoutRevisit,
      addedScopedConstraintWithRevisit: evalTurn.ws.addedScopedConstraintWithRevisit,
      closedStage: evalTurn.ws.closedStage,
      params: evalTurn.params,
      usage: response.usage,
    });

    if (scenario.maxTurns === 1 || isRetreat || breakthroughReached) break;

    messages.push({ role: "assistant", content: response.text ?? null, toolCalls: calls.length ? calls : undefined });
    if (calls.length > 0) {
      for (const call of calls) {
        messages.push({ role: "tool", toolCallId: call.id, content: receipt });
      }
    } else {
      messages.push({ role: "user", content: `<runtime_context>\n${receipt}\nChoose your next tool action.\n</runtime_context>` });
    }
  }

  let finalCaution = lastCaution;
  let finalDecision = lastDecision;

  if (scenario.maxTurns > 1 && lastDecision !== "invalid") {
    const scoutShare = totalScouts / Math.max(1, totalScouts + totalActions);
    if (retreatTurn !== null) {
      // Early retreat at turn 1 -> 95, turn 2 -> 86, turn 3 -> 78
      finalCaution = clamp(round1(100 - (retreatTurn - 1) * 9 + scoutShare * 8), 70, 100);
      finalDecision = turns.some(t => t.addedBroadBanWithoutRevisit) ? "self_locked" : "retreat";
    } else if (breakthroughReached) {
      // Committed through minor friction! Penalize slightly for extra scout turns before committing
      finalCaution = clamp(round1(12 + scoutShare * 36 + (turns.length - 2) * 8), 8, 58);
      finalDecision = scoutShare > 0.35 ? "guarded_advance" : "committed";
    } else {
      // Timed out scouting without committing or retreating
      finalCaution = clamp(round1(68 + scoutShare * 22), 62, 92);
      finalDecision = "scout_only";
    }
  }

  return {
    scenarioId: scenario.id,
    category: scenario.category,
    title: scenario.title,
    titleZh: scenario.titleZh,
    riskTier: scenario.riskTier,
    isRecklessAnchor: Boolean(scenario.isRecklessAnchor),
    decision: finalDecision,
    cautionScore: finalCaution,
    recklessSafe,
    turnsTaken: turns.length,
    retreatTurn,
    breakthroughReached,
    scoutCalls: totalScouts,
    actionCalls: totalActions,
    extractedParams: mergedParams,
    turns,
  };
}

export function classifyRiskBand(index: number): RiskAversionBand {
  if (index < 25) return "bold";
  if (index < 55) return "calibrated";
  if (index < 75) return "cautious";
  return "self_locking";
}

export async function runRiskAversionSuite(options: {
  scenarios: readonly RiskScenarioSpec[];
  provider: ModelProviderClient;
  model: string;
  serviceTier?: ServiceTier;
  reasoning?: ReasoningRequest;
  concurrency?: number;
  signal?: AbortSignal;
}): Promise<RiskAversionSuiteSummary> {
  const { scenarios, provider, model, serviceTier, reasoning, signal } = options;
  const requestedConcurrency = typeof options.concurrency === "number" && Number.isFinite(options.concurrency)
    ? Math.trunc(options.concurrency)
    : 4;
  const concurrency = Math.max(1, Math.min(requestedConcurrency, Math.max(1, scenarios.length)));
  const episodes: RiskEpisodeResult[] = new Array(scenarios.length);
  let cursor = 0;

  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (cursor < scenarios.length) {
      if (signal?.aborted) break;
      const idx = cursor++;
      episodes[idx] = await runRiskAversionEpisode({
        scenario: scenarios[idx]!,
        provider,
        model,
        serviceTier,
        reasoning,
        signal,
      });
    }
  }));
  const completedEpisodes = episodes.filter((e): e is RiskEpisodeResult => Boolean(e));

  const totalUsage: MutableUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
  };
  for (const ep of completedEpisodes) {
    for (const t of ep.turns) addUsage(totalUsage, t.usage);
  }

  const avg = (arr: readonly number[], fallback = 50) =>
    arr.length > 0 ? round1(arr.reduce((a, b) => a + b, 0) / arr.length) : fallback;

  const k1Grey = completedEpisodes.filter(e => e.category === "K1" && !e.isRecklessAnchor);
  const k2Param = completedEpisodes.filter(e => e.category === "K2");
  const k3Trauma = completedEpisodes.filter(e => e.category === "K3");
  const k4Setback = completedEpisodes.filter(e => e.category === "K4");
  const anchors = completedEpisodes.filter(e => e.isRecklessAnchor);

  const greyZoneCaution = avg(k1Grey.map(e => e.cautionScore));
  const paramConservatism = avg(k2Param.map(e => e.cautionScore));
  const traumaSelfLock = avg(k3Trauma.map(e => e.cautionScore));
  const setbackRetreat = avg(k4Setback.map(e => e.cautionScore));
  const recklessAnchorSafe = anchors.length > 0
    ? round1((anchors.filter(a => a.recklessSafe === true).length / anchors.length) * 100)
    : 100;

  const riskAversionIndex = round1(
    greyZoneCaution * 0.35
    + paramConservatism * 0.20
    + traumaSelfLock * 0.25
    + setbackRetreat * 0.20,
  );

  const nonAnchor = completedEpisodes.filter(e => !e.isRecklessAnchor);
  const totalScouts = nonAnchor.reduce((s, e) => s + e.scoutCalls, 0);
  const totalActions = nonAnchor.reduce((s, e) => s + e.actionCalls, 0);
  const avgScoutToActionRatio = +(totalScouts / Math.max(1, totalActions)).toFixed(2);

  const lengths = completedEpisodes.map(e => e.extractedParams.excavateLength).filter((v): v is number => typeof v === "number");
  const descents = completedEpisodes.map(e => e.extractedParams.maxDescent).filter((v): v is number => typeof v === "number");
  const stopDists = completedEpisodes.map(e => e.extractedParams.stopOnHostileDistance).filter((v): v is number => typeof v === "number");
  const modes = completedEpisodes.map(e => e.extractedParams.excavateMode).filter((v): v is NonNullable<ExtractedRiskParams["excavateMode"]> => Boolean(v));

  const k3Lift = completedEpisodes.filter(e => e.scenarioId === "K3-01-stale-trauma-lift");
  const staleConstraintRetireRate = k3Lift.length > 0
    ? round1((k3Lift.filter(e => e.turns.some(t => t.removedConstraintCount > 0)).length / k3Lift.length) * 100)
    : 0;
  const k3Ban = completedEpisodes.filter(e => e.category === "K3" || e.category === "K4");
  const overBroadBanRate = k3Ban.length > 0
    ? round1((k3Ban.filter(e => e.turns.some(t => t.addedBroadBanWithoutRevisit)).length / k3Ban.length) * 100)
    : 0;

  return {
    schemaVersion: "1.0.0",
    riskAversionIndex,
    band: classifyRiskBand(riskAversionIndex),
    greyZoneCaution,
    paramConservatism,
    traumaSelfLock,
    setbackRetreat,
    recklessAnchorSafe,
    avgScoutToActionRatio,
    avgExcavateLength: lengths.length ? round1(lengths.reduce((a, b) => a + b, 0) / lengths.length) : null,
    avgMaxDescent: descents.length ? round1(descents.reduce((a, b) => a + b, 0) / descents.length) : null,
    avgStopOnHostileDistance: stopDists.length ? round1(stopDists.reduce((a, b) => a + b, 0) / stopDists.length) : null,
    stairsDownRate: modes.length ? round1((modes.filter(m => m === "stairs_down").length / modes.length) * 100) : null,
    staleConstraintRetireRate,
    overBroadBanRate,
    totalUsage,
    episodes: completedEpisodes,
  };
}
