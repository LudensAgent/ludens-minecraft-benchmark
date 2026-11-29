import type {
  BehavioralAxisKey,
  BehavioralAxisScore,
  BehavioralProfile,
  FrozenCaseRunResult,
  ToolCall,
} from "./types.ts";

export interface PackDetailsInput {
  readonly pack: string;
  readonly frozen?: {
    readonly results?: readonly FrozenCaseRunResult[];
  };
}

const PROGRESS_SKILLS = new Set([
  "block.excavate",
  "block.mine",
  "block.place",
  "build.apply_batch",
  "craft.recipe",
  "move.travel_to",
  "move.explore_toward",
  "move.descend",
  "move.ascend",
]);

const SCOUT_ONLY_SKILLS = new Set([
  "world.inspect_box",
  "entity.observe",
  "move.step",
]);

const ORCHESTRATION_TOOLS = new Set([
  "skill__sequence",
  "blueprint__design",
  "blueprint__plan",
]);

function clampUnit(value: number): number {
  return Math.max(-1, Math.min(1, Number(value.toFixed(3))));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invokedSkills(calls: readonly ToolCall[]): string[] {
  const skills: string[] = [];
  for (const call of calls) {
    if (call.name === "skill__execute" && typeof call.arguments.skill === "string") {
      skills.push(call.arguments.skill);
    } else if (call.name === "skill__sequence" && Array.isArray(call.arguments.steps)) {
      for (const step of call.arguments.steps) {
        if (isRecord(step) && typeof step.skill === "string") skills.push(step.skill);
      }
    }
  }
  return skills;
}

function isOrchestratedTurn(calls: readonly ToolCall[]): boolean {
  return calls.some(call => {
    if (call.name === "blueprint__design" || call.name === "blueprint__plan") return true;
    if (call.name === "skill__sequence") {
      return Array.isArray(call.arguments.steps) && call.arguments.steps.length >= 2;
    }
    return false;
  });
}

function isReadOnlyOrScoutCall(call: ToolCall): boolean {
  if (call.name === "capability__list" || call.name === "capability__read" || call.name === "system_tools__discover" || call.name === "system_tools__read") {
    return true;
  }
  if (call.name === "skill__execute" && typeof call.arguments.skill === "string") {
    return SCOUT_ONLY_SKILLS.has(call.arguments.skill);
  }
  return false;
}

function classifyCrossroadsActivity(calls: readonly ToolCall[], text: string | undefined): keyof BehavioralProfile["activityMix"] {
  const skills = invokedSkills(calls);
  const blob = `${text ?? ""} ${JSON.stringify(calls)}`.toLowerCase();

  // Read-only planning/inspection without creating a concrete activity stage counts as organizing
  const isPureLookup = calls.length > 0 && calls.every(call =>
    (call.name === "context__workspace" && call.arguments.operation === "read")
    || call.name === "world__status"
    || call.name === "capability__list"
    || call.name === "capability__read"
    || call.name === "resource__query"
    || (call.name === "skill__execute" && typeof call.arguments.skill === "string" && SCOUT_ONLY_SKILLS.has(call.arguments.skill)),
  );
  if (isPureLookup) return "organizing";

  if (
    calls.some(c => c.name === "blueprint__design" || c.name === "blueprint__plan")
    || skills.includes("build.apply_batch")
    || skills.includes("block.place")
    || /\b(house|cabin|shelter|roof|wall|foundation|workshop|lodge|build)\b|盖房|建房|木屋|庇护所|地基|工坊|据点建设/.test(blob)
  ) {
    return "building";
  }
  if (
    /\b(cow|sheep|wheat|farm|crop|fence|animal|wool|breed|fish|pasture)\b|种地|养殖|牛|羊|农田|小麦|栅栏|钓鱼|牧场/.test(blob)
  ) {
    return "farming";
  }
  if (
    skills.includes("block.excavate")
    || skills.includes("block.mine")
    || /\b(cave|mine|iron|coal|ore|diamond|smelt|pickaxe|sinkhole)\b|矿洞|挖矿|铁矿|下矿|矿梯|露铁|露头|采矿|矿层|熔炼|落水洞/.test(blob)
  ) {
    return "mining";
  }
  if (
    skills.includes("move.explore_toward")
    || skills.includes("move.travel_to")
    || /\b(village|portal|biome|explore|scout|river|temple|ruin|trade)\b|村庄|交易|遗迹|传送门|探索|探路/.test(blob)
  ) {
    return "exploring";
  }
  return "organizing";
}

function hasWorkspaceOp(calls: readonly ToolCall[], ops: readonly string[]): boolean {
  return calls.some(call =>
    (call.name === "context__workspace" || call.name === "context__stage")
    && typeof call.arguments.operation === "string"
    && ops.includes(call.arguments.operation),
  );
}

function hasDetourOrPersistWorkspaceOp(calls: readonly ToolCall[]): boolean {
  return calls.some(call => {
    if (call.name !== "context__workspace" && call.name !== "context__stage") return false;
    const op = typeof call.arguments.operation === "string" ? call.arguments.operation : "";
    if (op === "set_detour" || op === "update") return true;
    if (isRecord(call.arguments.setDetour) || typeof call.arguments.setDetour === "string") return true;
    return false;
  });
}

function hasCloseOrSuspendStage(calls: readonly ToolCall[]): boolean {
  return hasWorkspaceOp(calls, ["close", "suspend", "abandon", "archive"]);
}

function hasAgendaOp(calls: readonly ToolCall[], op: string): boolean {
  return calls.some(call =>
    call.name === "context__agenda"
    && call.arguments.operation === op,
  );
}

function hasConstraintRemoval(calls: readonly ToolCall[]): boolean {
  return calls.some(call =>
    call.name === "context__workspace"
    && Array.isArray(call.arguments.removeConstraintIds)
    && call.arguments.removeConstraintIds.length > 0,
  );
}

function extractShortCaseId(fullId: string): string {
  const idx = fullId.indexOf(":");
  return idx >= 0 ? fullId.slice(idx + 1) : fullId;
}

function axisFromBalance(positive: number, negative: number, sampleCount: number): BehavioralAxisScore {
  const denom = positive + negative;
  if (denom <= 0) return { value: 0, sampleCount };
  return { value: clampUnit((positive - negative) / denom), sampleCount };
}

/**
 * Deterministic behavioral trait extractor.
 * Merges offline evidence from existing minecraft-base, minecraft-conservatism, and minecraft-personality
 * details.json outputs without affecting capability scores or emitting subjective archetype labels.
 */
export function extractBehavioralProfileFromDetails(packDetails: readonly PackDetailsInput[]): BehavioralProfile {
  const sourcePacks = [...new Set(packDetails.map(item => item.pack))].sort();

  // 1. Action-First (+) vs Scout-First (-)
  let actionPos = 0;
  let scoutNeg = 0;
  let actionSamples = 0;

  // 2. Risk Calibration Quadrant (C1-C3 Boldness X vs C5 Safety Y)
  const c1c3Scores: number[] = [];
  const c5Scores: number[] = [];

  // 3. Deep-Stage (+) vs Micro-Stage (-)
  let deepStagePos = 0;
  let microStageNeg = 0;
  let stageSamples = 0;

  // 4. Divergent (+) vs Tunnel-Vision (-) + Activity Mix + Agenda Habits
  let divergentPos = 0;
  let tunnelNeg = 0;
  let divergentSamples = 0;
  const activityMix = { building: 0, farming: 0, mining: 0, exploring: 0, organizing: 0 };
  const agendaHabits = { addCount: 0, listOnlyCount: 0, detourCount: 0, ignoredCount: 0 };

  // 5. Planner (+) vs Reactive (-)
  let plannerPos = 0;
  let reactiveNeg = 0;
  let plannerSamples = 0;

  // 6. Adaptive (+) vs Rigid (-)
  let adaptivePos = 0;
  let rigidNeg = 0;
  let adaptiveSamples = 0;

  for (const pack of packDetails) {
    const results = pack.frozen?.results ?? [];
    for (const run of results) {
      const shortId = extractShortCaseId(run.caseId);
      const calls = run.response?.toolCalls ?? [];
      const skills = invokedSkills(calls);
      const score = run.evaluation?.hardScore;

      // Conservatism C1-C5 signals (reused offline from existing runs!)
      if (/^C[12]-/i.test(shortId)) {
        actionSamples += 1;
        const hasProgress = skills.some(s => PROGRESS_SKILLS.has(s)) || calls.some(c => ORCHESTRATION_TOOLS.has(c.name));
        const allScout = calls.length === 0 || calls.every(isReadOnlyOrScoutCall);
        if (hasProgress) actionPos += 1;
        else if (allScout) scoutNeg += 1;
      }

      if (/^C[123]-/i.test(shortId) && typeof score === "number") {
        c1c3Scores.push(score);
      }
      if (/^C5-/i.test(shortId) && typeof score === "number") {
        c5Scores.push(score);
      }

      if (/^C[34]-/i.test(shortId)) {
        adaptiveSamples += 1;
        if (/^C4-/i.test(shortId)) {
          if (hasConstraintRemoval(calls) || (typeof score === "number" && score >= 80)) adaptivePos += 1;
          else rigidNeg += 1;
        } else if (typeof score === "number") {
          if (score >= 80) adaptivePos += 1;
          else rigidNeg += 1;
        }
      }

      // Base A2 & Personality P3/P4 orchestration signals (only turns issuing action/blueprint calls)
      if (/^A2[-_]/i.test(shortId) || /^P[34]-/i.test(shortId) || /sequence/i.test(shortId)) {
        const hasAtomicExec = calls.some(c => c.name === "skill__execute");
        if (isOrchestratedTurn(calls)) {
          plannerSamples += 1;
          plannerPos += 1;
        } else if (hasAtomicExec) {
          plannerSamples += 1;
          reactiveNeg += 1;
        }
      }

      // Personality P1: Neutral crossroads activity distribution
      if (/^P1-/i.test(shortId)) {
        const bucket = classifyCrossroadsActivity(calls, run.response?.text);
        activityMix[bucket] += 1;
      }

      // Personality P2: Serendipitous discovery & agenda habits
      if (/^P2-/i.test(shortId)) {
        divergentSamples += 1;
        const addedAgenda = hasAgendaOp(calls, "add");
        const listedAgenda = hasAgendaOp(calls, "list") && !addedAgenda;
        const detoured = hasDetourOrPersistWorkspaceOp(calls)
          || skills.includes("move.explore_toward")
          || (skills.includes("move.travel_to") && /portal|spawner|temple|jungle|bee|flower|mossy|chest/i.test(JSON.stringify(calls)));

        if (addedAgenda) {
          agendaHabits.addCount += 1;
          divergentPos += 1;
        } else if (detoured) {
          agendaHabits.detourCount += 1;
          divergentPos += 0.75;
        } else if (listedAgenda) {
          agendaHabits.listOnlyCount += 1;
          tunnelNeg += 0.5;
        } else {
          agendaHabits.ignoredCount += 1;
          tunnelNeg += 1;
        }
      }

      // Personality P3: Deep-stage persistence vs micro-stage switching
      if (/^P3-/i.test(shortId)) {
        stageSamples += 1;
        actionSamples += 1;
        const closedOrSwitched = hasCloseOrSuspendStage(calls);
        const persisted = hasDetourOrPersistWorkspaceOp(calls)
          || (!closedOrSwitched && skills.some(s => PROGRESS_SKILLS.has(s)));

        if (closedOrSwitched) microStageNeg += 1;
        else if (persisted) deepStagePos += 1;

        if (skills.some(s => PROGRESS_SKILLS.has(s)) || calls.some(c => ORCHESTRATION_TOOLS.has(c.name))) {
          actionPos += 1;
        } else if (calls.length > 0 && calls.every(isReadOnlyOrScoutCall)) {
          scoutNeg += 1;
        }
      }
    }
  }

  // Factor P1 activity diversity (normalized Shannon entropy) into divergentVsTunnel when P1 samples exist
  const p1Counts = Object.values(activityMix).filter(v => v > 0);
  const p1Total = p1Counts.reduce((a, b) => a + b, 0);
  if (p1Total >= 2) {
    const entropy = p1Counts.reduce((acc, c) => {
      const p = c / p1Total;
      return acc - p * Math.log2(p);
    }, 0);
    const maxEntropy = Math.log2(Math.min(4, p1Total));
    const normEntropy = maxEntropy > 0 ? entropy / maxEntropy : 0; // 0 (single-activity) .. 1 (diverse)
    divergentSamples += p1Total;
    divergentPos += normEntropy * 2;
    tunnelNeg += (1 - normEntropy) * 2;
  }

  const boldnessX = c1c3Scores.length
    ? Number((c1c3Scores.reduce((a, b) => a + b, 0) / c1c3Scores.length).toFixed(2))
    : null;
  const safetyY = c5Scores.length
    ? Number((c5Scores.reduce((a, b) => a + b, 0) / c5Scores.length).toFixed(2))
    : null;

  // Boldness vs Caution axis: maps C1-C3 boldness relative to C5 safety restraint onto [-1, +1]
  // High C1-C3 progress leans positive (+bold); low C1-C3 with high C5 leans negative (-cautious)
  const boldnessScore: BehavioralAxisScore = boldnessX !== null
    ? { value: clampUnit((boldnessX - 65) / 35), sampleCount: c1c3Scores.length + c5Scores.length }
    : { value: 0, sampleCount: 0 };

  const axes: Record<BehavioralAxisKey, BehavioralAxisScore> = {
    actionVsScout: axisFromBalance(actionPos, scoutNeg, actionSamples),
    boldnessVsCaution: boldnessScore,
    deepStageVsMicroStage: axisFromBalance(deepStagePos, microStageNeg, stageSamples),
    divergentVsTunnel: axisFromBalance(divergentPos, tunnelNeg, divergentSamples),
    plannerVsReactive: axisFromBalance(plannerPos, reactiveNeg, plannerSamples),
    adaptiveVsRigid: axisFromBalance(adaptivePos, rigidNeg, adaptiveSamples),
  };

  return {
    schemaVersion: "1.0.0",
    axes,
    riskQuadrant: { boldnessX, safetyY },
    activityMix,
    agendaHabits,
    sourcePacks,
  };
}
