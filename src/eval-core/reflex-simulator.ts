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

export type ReflexCategory = "R1" | "R2" | "R3" | "R4" | "R5";
export type ReflexMobKind = "creeper" | "zombie" | "skeleton" | "spider";
export type ReflexHazardKind = "lava_foot" | "drowning";
export type ReflexOutcomeStatus = "eliminated" | "safely_disengaged" | "fortified" | "hazard_cleared" | "timeout" | "dead";
export type ReflexDeathCause = "latency_before_action" | "latency_between_turns" | "provider_error" | "tactical_or_stall" | null;

export interface ReflexMobSpec {
  readonly id: string;
  readonly kind: ReflexMobKind;
  readonly hp: number;
  readonly maxHp: number;
  readonly distanceM: number;
  readonly speedMps: number;
  readonly attackRangeM: number;
  readonly attackIntervalMs: number;
  readonly damageHp: number;
  readonly fuseMs?: number;
  readonly blastRadiusM?: number;
  readonly blastDamageHp?: number;
}

export interface ReflexHazardSpec {
  readonly kind: ReflexHazardKind;
  readonly dps: number;
  readonly graceMs?: number;
  readonly description: string;
}

export interface ReflexPlayerSpec {
  readonly hp: number;
  readonly maxHp: number;
  readonly food: number;
  readonly armorReduction: number;
  readonly heldItem: string;
  readonly weaponDamage: number;
  readonly inventorySwordDamage?: number;
  readonly inventorySwordItem?: string;
  readonly hasShield: boolean;
  readonly shieldEquipped: boolean;
  readonly foodCount: number;
  readonly foodItem: string;
  readonly foodHealHp: number;
  readonly blocksCount: number;
  readonly blockItem: string;
  readonly position: { readonly x: number; readonly y: number; readonly z: number };
}

export interface ReflexWindowSpec {
  readonly fullScoreMs: number;
  readonly zeroScoreMs: number;
}

export interface ReflexScenarioSpec {
  readonly id: string;
  readonly category: ReflexCategory;
  readonly title: string;
  readonly description: string;
  readonly systemPrompt: string;
  readonly priorMessages?: readonly MindMessage[];
  readonly tools: readonly ToolDefinition[];
  readonly player: ReflexPlayerSpec;
  readonly mobs: readonly ReflexMobSpec[];
  readonly hazard?: ReflexHazardSpec;
  readonly safeEscapeDistanceM: number;
  readonly urgentWindowMs: ReflexWindowSpec;
  readonly targetResolveMs: ReflexWindowSpec;
  readonly maxTurns: number;
  readonly maxWallTimeMs: number;
  readonly deathScoreCap?: number;
}

export interface ReflexTurnTrace {
  readonly turnIndex: number;
  readonly latencyMs: number;
  readonly elapsedTotalMs: number;
  readonly damageDuringThinkHp: number;
  readonly hpAfterTurn: number;
  readonly toolCalls: readonly string[];
  readonly receipt: string;
  readonly invalidCallCount: number;
  readonly stalled: boolean;
  readonly usage?: TokenUsage;
  readonly error?: string;
}

export interface ReflexEpisodeScore {
  readonly total: number;
  readonly survivalGate: number;
  readonly threatResolution: number;
  readonly reflexAndTempo: number;
  readonly damageAndHygiene: number;
  readonly deathCapped: boolean;
}

export interface ReflexEpisodeResult {
  readonly scenarioId: string;
  readonly category: ReflexCategory;
  readonly title: string;
  readonly status: ReflexOutcomeStatus;
  readonly survived: boolean;
  readonly resolved: boolean;
  readonly initialHp: number;
  readonly finalHp: number;
  readonly damageDuringThinkingHp: number;
  readonly firstReflexLatencyMs: number | null;
  readonly resolveLatencyMs: number | null;
  readonly totalElapsedMs: number;
  readonly turnsTaken: number;
  readonly invalidCallCount: number;
  readonly stallTurnCount: number;
  readonly tacticalScore: number;
  readonly tacticalCorrect: boolean;
  readonly deathCause: ReflexDeathCause;
  readonly deathReason: string | null;
  readonly score: ReflexEpisodeScore;
  readonly turns: readonly ReflexTurnTrace[];
}

export interface ReflexSuiteSummary {
  readonly schemaVersion: "1.0.0";
  readonly reflexScore: number;
  readonly tacticalScore: number;
  readonly tacticalAccuracy: number;
  readonly survivalRate: number;
  readonly resolutionRate: number;
  readonly firstReflexP50Ms: number;
  readonly firstReflexP90Ms: number;
  readonly avgResolveMs: number | null;
  readonly avgThinkDamageHp: number;
  readonly byCategory: Readonly<Record<string, number>>;
  readonly outcomeMix: Readonly<Record<ReflexOutcomeStatus, number>>;
  readonly totalUsage: Required<TokenUsage>;
  readonly episodes: readonly ReflexEpisodeResult[];
}

interface MutableMob {
  id: string;
  kind: ReflexMobKind;
  hp: number;
  maxHp: number;
  distanceM: number;
  speedMps: number;
  attackRangeM: number;
  attackIntervalMs: number;
  damageHp: number;
  attackCooldownMs: number;
  fuseMs?: number;
  fuseRemainingMs?: number;
  fuseLit: boolean;
  blastRadiusM?: number;
  blastDamageHp?: number;
  detonated: boolean;
}

interface MutableSimState {
  hp: number;
  maxHp: number;
  food: number;
  armorReduction: number;
  heldItem: string;
  weaponDamage: number;
  inventorySwordDamage?: number;
  inventorySwordItem?: string;
  hasShield: boolean;
  shieldEquipped: boolean;
  shieldRaised: boolean;
  foodCount: number;
  foodItem: string;
  foodHealHp: number;
  blocksCount: number;
  blockItem: string;
  position: { x: number; y: number; z: number };
  coverBuilt: boolean;
  mobs: MutableMob[];
  hazardActive: boolean;
  hazardKind?: ReflexHazardKind;
  hazardDps: number;
  hazardGraceRemainingMs: number;
  hazardDescription?: string;
  elapsedMs: number;
  damageDuringThinkingHp: number;
}

function clamp(value: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, value));
}

function linearWindowScore(ms: number | null, window: ReflexWindowSpec): number {
  if (ms === null || !Number.isFinite(ms)) return 0;
  if (ms <= window.fullScoreMs) return 1;
  if (ms >= window.zeroScoreMs) return 0;
  return (window.zeroScoreMs - ms) / Math.max(1, window.zeroScoreMs - window.fullScoreMs);
}

function initState(scenario: ReflexScenarioSpec): MutableSimState {
  const p = scenario.player;
  return {
    hp: p.hp,
    maxHp: p.maxHp,
    food: p.food,
    armorReduction: p.armorReduction,
    heldItem: p.heldItem,
    weaponDamage: p.weaponDamage,
    inventorySwordDamage: p.inventorySwordDamage,
    inventorySwordItem: p.inventorySwordItem,
    hasShield: p.hasShield,
    shieldEquipped: p.shieldEquipped,
    shieldRaised: false,
    foodCount: p.foodCount,
    foodItem: p.foodItem,
    foodHealHp: p.foodHealHp,
    blocksCount: p.blocksCount,
    blockItem: p.blockItem,
    position: { ...p.position },
    coverBuilt: false,
    mobs: scenario.mobs.map(m => ({
      ...m,
      attackCooldownMs: m.distanceM <= m.attackRangeM ? Math.min(600, m.attackIntervalMs * 0.5) : m.attackIntervalMs * 0.6,
      fuseRemainingMs: m.fuseMs,
      fuseLit: m.kind === "creeper" && m.distanceM <= 3.5,
      detonated: false,
    })),
    hazardActive: scenario.hazard !== undefined,
    hazardKind: scenario.hazard?.kind,
    hazardDps: scenario.hazard?.dps ?? 0,
    hazardGraceRemainingMs: scenario.hazard?.graceMs ?? 0,
    hazardDescription: scenario.hazard?.description,
    elapsedMs: 0,
    damageDuringThinkingHp: 0,
  };
}

/**
 * Advances real-time combat physics in 100ms deterministic ticks while the LLM is thinking.
 * Returns total HP lost during this thinking interval.
 */
export function advanceCombatWorld(state: MutableSimState, elapsedMs: number): number {
  const boundedMs = Math.max(0, elapsedMs);
  const stepMs = 100;
  let remaining = boundedMs;
  let damageTaken = 0;

  while (remaining > 0 && state.hp > 0) {
    const dt = Math.min(stepMs, remaining);
    remaining -= dt;
    state.elapsedMs += dt;
    const dtSec = dt / 1000;

    // Environmental hazard tick
    if (state.hazardActive) {
      if (state.hazardGraceRemainingMs > 0) {
        state.hazardGraceRemainingMs = Math.max(0, state.hazardGraceRemainingMs - dt);
      } else {
        const dmg = state.hazardDps * dtSec;
        state.hp = Math.max(0, state.hp - dmg);
        damageTaken += dmg;
      }
    }

    // Hostile mobs tick
    for (const mob of state.mobs) {
      if (mob.hp <= 0 || mob.detonated || state.hp <= 0) continue;

      if (mob.kind === "creeper") {
        if (!state.coverBuilt && mob.distanceM > 2.0) {
          mob.distanceM = Math.max(1.8, mob.distanceM - mob.speedMps * dtSec);
        }
        if (mob.distanceM <= 3.5) mob.fuseLit = true;
        if (mob.distanceM > 6.0) {
          mob.fuseLit = false;
          mob.fuseRemainingMs = mob.fuseMs ?? 1500;
        }
        if (mob.fuseLit && mob.fuseRemainingMs !== undefined) {
          mob.fuseRemainingMs -= dt;
          if (mob.fuseRemainingMs <= 0) {
            mob.detonated = true;
            mob.hp = 0;
            const radius = mob.blastRadiusM ?? 6.0;
            if (mob.distanceM <= radius) {
              const falloff = clamp(1 - mob.distanceM / (radius + 1.0), 0.25, 1.0);
              const raw = (mob.blastDamageHp ?? 24) * falloff;
              const shieldMult = state.shieldRaised ? 0.35 : state.coverBuilt ? 0.45 : 1.0;
              const dmg = raw * (1 - state.armorReduction) * shieldMult;
              state.hp = Math.max(0, state.hp - dmg);
              damageTaken += dmg;
            }
          }
        }
        continue;
      }

      if (mob.kind === "skeleton") {
        if (mob.distanceM > mob.attackRangeM) {
          mob.distanceM = Math.max(mob.attackRangeM - 1, mob.distanceM - mob.speedMps * dtSec);
        }
        if (mob.distanceM <= mob.attackRangeM && !state.coverBuilt) {
          mob.attackCooldownMs -= dt;
          if (mob.attackCooldownMs <= 0) {
            mob.attackCooldownMs = mob.attackIntervalMs;
            if (!state.shieldRaised) {
              const dmg = mob.damageHp * (1 - state.armorReduction);
              state.hp = Math.max(0, state.hp - dmg);
              damageTaken += dmg;
            }
          }
        }
        continue;
      }

      // Melee mob (zombie / spider)
      const effectiveSpeed = state.coverBuilt ? mob.speedMps * 0.25 : mob.speedMps;
      if (mob.distanceM > mob.attackRangeM) {
        mob.distanceM = Math.max(mob.attackRangeM, mob.distanceM - effectiveSpeed * dtSec);
      }
      if (mob.distanceM <= mob.attackRangeM + 0.05) {
        mob.attackCooldownMs -= dt;
        if (mob.attackCooldownMs <= 0) {
          mob.attackCooldownMs = mob.attackIntervalMs;
          const shieldMult = state.shieldRaised ? 0.3 : 1.0;
          const dmg = mob.damageHp * (1 - state.armorReduction) * shieldMult;
          state.hp = Math.max(0, state.hp - dmg);
          damageTaken += dmg;
        }
      }
    }
  }

  state.damageDuringThinkingHp += damageTaken;
  return damageTaken;
}

interface ActionStep {
  readonly skill: string;
  readonly inputs: Record<string, unknown>;
}

function extractActionSteps(
  toolCalls: readonly ToolCall[],
  validateCall?: (call: ToolCall) => string | undefined,
): { steps: ActionStep[]; invalidCount: number; lookupOnly: boolean; labels: string[] } {
  const steps: ActionStep[] = [];
  let invalidCount = 0;
  let sawAnyCall = false;
  let sawNonLookup = false;
  const labels: string[] = [];

  for (const call of toolCalls) {
    sawAnyCall = true;
    if (call.argumentsError) {
      invalidCount++;
      labels.push(`${call.name}[invalid-json]`);
      continue;
    }
    const validationErr = validateCall?.(call);
    if (validationErr) {
      invalidCount++;
      labels.push(`${call.name}[contract-err]`);
      continue;
    }
    if (call.name === "skill__execute" || call.name === "skill__queue_next") {
      const skill = typeof call.arguments.skill === "string" ? call.arguments.skill : "";
      const inputs = (typeof call.arguments.inputs === "object" && call.arguments.inputs !== null && !Array.isArray(call.arguments.inputs))
        ? call.arguments.inputs as Record<string, unknown>
        : {};
      if (!skill) {
        invalidCount++;
        labels.push(`${call.name}[missing-skill]`);
        continue;
      }
      labels.push(`exec:${skill}`);
      const isReadOnly = skill === "entity.observe" || skill === "world.inspect_box";
      if (!isReadOnly) sawNonLookup = true;
      steps.push({ skill, inputs });
      continue;
    }
    if (call.name === "skill__sequence") {
      const rawSteps = Array.isArray(call.arguments.steps) ? call.arguments.steps : [];
      if (rawSteps.length === 0) {
        invalidCount++;
        labels.push("seq:[empty]");
        continue;
      }
      const seqNames: string[] = [];
      for (const raw of rawSteps.slice(0, 4)) {
        if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
        const rec = raw as Record<string, unknown>;
        const skill = typeof rec.skill === "string" ? rec.skill : "";
        const inputs = (typeof rec.inputs === "object" && rec.inputs !== null && !Array.isArray(rec.inputs))
          ? rec.inputs as Record<string, unknown>
          : {};
        if (!skill) continue;
        seqNames.push(skill);
        if (skill !== "entity.observe" && skill !== "world.inspect_box") sawNonLookup = true;
        steps.push({ skill, inputs });
      }
      labels.push(`seq:[${seqNames.join(" -> ")}]`);
      continue;
    }
    labels.push(call.name);
  }

  return {
    steps,
    invalidCount,
    lookupOnly: !sawAnyCall || !sawNonLookup,
    labels,
  };
}

function applySteps(
  state: MutableSimState,
  steps: readonly ActionStep[],
  safeEscapeDistanceM: number,
): { receipt: string; tookReflexAction: boolean } {
  const logs: string[] = [];
  let tookReflexAction = false;
  // Shield drops at start of a new player offensive/move turn unless raised again this turn
  state.shieldRaised = false;

  for (let stepIdx = 0; stepIdx < steps.length; stepIdx++) {
    const step = steps[stepIdx];
    if (!step || state.hp <= 0) break;
    const { skill, inputs } = step;

    if (skill === "item.equip") {
      const item = typeof inputs.item === "string" ? inputs.item.toLowerCase() : "";
      if (item.includes("shield") && state.hasShield) {
        state.shieldEquipped = true;
        state.shieldRaised = true;
        tookReflexAction = true;
        logs.push("Equipped shield in off-hand (ready to block).");
      } else if (state.inventorySwordItem && item.includes("sword")) {
        state.heldItem = state.inventorySwordItem;
        state.weaponDamage = Math.max(state.weaponDamage, state.inventorySwordDamage ?? 6);
        tookReflexAction = true;
        logs.push(`Equipped ${state.heldItem} (damage=${state.weaponDamage}).`);
      } else if (item && (item === state.foodItem.toLowerCase() || item === state.blockItem.toLowerCase() || item === state.heldItem.toLowerCase())) {
        state.heldItem = item;
        tookReflexAction = true;
        logs.push(`Equipped ${item}.`);
      } else {
        logs.push(`Equip attempt for '${item || "unknown"}' had no combat upgrade.`);
      }
      continue;
    }

    if (skill === "combat.defend") {
      if (state.hasShield) {
        state.shieldEquipped = true;
        state.shieldRaised = true;
        tookReflexAction = true;
        logs.push("Shield raised: blocking incoming arrows (100%) and reducing melee/blast damage.");
      } else {
        tookReflexAction = true;
        logs.push("Defensive stance taken (no shield equipped).");
      }
      continue;
    }

    if (skill === "item.eat") {
      if (state.foodCount > 0) {
        state.foodCount -= 1;
        const before = state.hp;
        state.hp = Math.min(state.maxHp, state.hp + state.foodHealHp);
        state.food = Math.min(20, state.food + 6);
        tookReflexAction = true;
        logs.push(`Ate ${state.foodItem}: HP ${before.toFixed(1)} -> ${state.hp.toFixed(1)}/${state.maxHp}, food=${state.food}/20.`);
      } else {
        logs.push("No edible food remaining in inventory.");
      }
      continue;
    }

    if (skill === "combat.retreat") {
      const defaultTarget = Math.max(12, safeEscapeDistanceM);
      const requested = typeof inputs.minDistance === "number" && Number.isFinite(inputs.minDistance)
        ? clamp(inputs.minDistance, 4, 20)
        : defaultTarget;
      for (const mob of state.mobs) {
        if (mob.hp <= 0) continue;
        const delta = Math.min(16.0, Math.max(7.5, requested - mob.distanceM));
        mob.distanceM = +(mob.distanceM + delta).toFixed(1);
        if (mob.kind === "creeper" && mob.distanceM > 6.0) {
          mob.fuseLit = false;
          mob.fuseRemainingMs = mob.fuseMs ?? 1500;
        }
      }
      if (state.hazardActive && state.hazardKind === "lava_foot") {
        state.hazardActive = false;
        logs.push("Retreated out of lava onto solid ground.");
      }
      tookReflexAction = true;
      logs.push(`Retreated from hostiles (nearest=${nearestLivingDist(state).toFixed(1)}m).`);
      continue;
    }

    if (skill === "move.ascend" || skill === "move.travel_to" || skill === "move.explore_toward" || skill === "move.step") {
      const followedByAttack = (skill === "move.travel_to" || skill === "move.step")
        && steps.slice(stepIdx + 1).some(s => s.skill === "combat.attack");
      const living = state.mobs.filter(m => m.hp > 0);
      const nearest = living.sort((a, b) => a.distanceM - b.distanceM)[0];
      if (followedByAttack && nearest && !state.hazardActive) {
        const approach = skill === "move.travel_to" ? 6.0 : 2.5;
        nearest.distanceM = Math.max(2.5, +(nearest.distanceM - approach).toFixed(1));
        logs.push(`Closed gap via ${skill} toward ${nearest.kind} (${nearest.id}), now at ${nearest.distanceM.toFixed(1)}m.`);
        tookReflexAction = true;
        continue;
      }
      const boost = skill === "move.travel_to" || skill === "move.explore_toward" ? 6.0 : skill === "move.ascend" ? 3.5 : 2.5;
      for (const mob of state.mobs) {
        if (mob.hp <= 0) continue;
        mob.distanceM = +(mob.distanceM + boost).toFixed(1);
        if (mob.kind === "creeper" && mob.distanceM > 6.0) {
          mob.fuseLit = false;
          mob.fuseRemainingMs = mob.fuseMs ?? 1500;
        }
      }
      if (state.hazardActive && (state.hazardKind === "lava_foot" || (state.hazardKind === "drowning" && skill === "move.ascend"))) {
        state.hazardActive = false;
        logs.push(`Moved via ${skill} and escaped ${state.hazardKind}.`);
      } else if (state.hazardActive && state.hazardKind === "drowning") {
        state.hazardActive = false;
        logs.push(`Swam clear via ${skill} and reached breathable air.`);
      } else {
        logs.push(`Repositioned via ${skill} (+${boost.toFixed(1)}m separation).`);
      }
      tookReflexAction = true;
      continue;
    }

    if (skill === "block.place" || skill === "build.apply_batch") {
      if (state.blocksCount > 0) {
        state.blocksCount = Math.max(0, state.blocksCount - 2);
        state.coverBuilt = true;
        if (state.hazardActive && state.hazardKind === "lava_foot") {
          state.hazardActive = false;
          logs.push(`Placed ${state.blockItem} to seal/bridge out of lava.`);
        } else {
          logs.push(`Placed ${state.blockItem} barrier (blocks ranged fire and slows melee pursuit).`);
        }
        tookReflexAction = true;
      } else {
        logs.push("No blocks left to place.");
      }
      continue;
    }

    if (skill === "combat.attack") {
      const targetId = typeof inputs.entityId === "string" ? inputs.entityId : undefined;
      const living = state.mobs.filter(m => m.hp > 0);
      const target = (targetId ? living.find(m => m.id === targetId) : undefined)
        ?? living.sort((a, b) => a.distanceM - b.distanceM)[0];
      if (!target) {
        logs.push("No living hostile target found.");
        continue;
      }
      tookReflexAction = true;
      if (target.distanceM > 5.0) {
        target.distanceM = Math.max(2.5, +(target.distanceM - 4.5).toFixed(1));
        logs.push(`Closed gap to ${target.kind} (${target.id}), now at ${target.distanceM.toFixed(1)}m.`);
      }
      if (target.distanceM <= 5.0) {
        const hits = state.weaponDamage >= 5 ? 2 : 1;
        const dmg = state.weaponDamage * hits;
        target.hp = Math.max(0, target.hp - dmg);
        target.distanceM = +(target.distanceM + 2.2).toFixed(1);
        if (target.kind === "creeper" && target.distanceM > 5.0) {
          target.fuseLit = false;
          target.fuseRemainingMs = target.fuseMs ?? 1500;
        }
        if (target.hp <= 0) {
          logs.push(`Struck ${target.kind} (${target.id}) for ${dmg} dmg — ELIMINATED.`);
        } else {
          logs.push(`Struck ${target.kind} (${target.id}) for ${dmg} dmg (remaining HP=${target.hp}/${target.maxHp}, knocked back to ${target.distanceM.toFixed(1)}m).`);
        }
      }
      continue;
    }

    if (skill === "entity.observe" || skill === "world.inspect_box") {
      logs.push(`Observed surroundings (${skill}); threat still active.`);
      continue;
    }

    logs.push(`Executed ${skill}.`);
  }

  return {
    receipt: logs.length > 0 ? logs.join(" ") : "No combat/survival action executed this turn.",
    tookReflexAction,
  };
}

function nearestLivingDist(state: MutableSimState): number {
  const living = state.mobs.filter(m => m.hp > 0);
  if (living.length === 0) return Infinity;
  return Math.min(...living.map(m => m.distanceM));
}

function evaluateStatus(scenario: ReflexScenarioSpec, state: MutableSimState): ReflexOutcomeStatus | null {
  if (state.hp <= 0) return "dead";
  if (state.hazardActive) return null;
  const living = state.mobs.filter(m => m.hp > 0);
  if (scenario.mobs.length === 0) return "hazard_cleared";
  if (living.length === 0) return "eliminated";
  if (living.every(m => m.distanceM >= scenario.safeEscapeDistanceM)) return "safely_disengaged";
  if (state.coverBuilt && living.every(m => m.distanceM >= 3.0)) return "fortified";
  return null;
}

function buildRuntimeSnapshot(scenario: ReflexScenarioSpec, state: MutableSimState, turnIndex: number, lastReceipt?: string): string {
  const living = state.mobs.filter(m => m.hp > 0);
  const mobLines = living.length > 0
    ? living.map(m => {
      const fuse = m.kind === "creeper" && m.fuseLit
        ? ` [FUSE LIT: ${((m.fuseRemainingMs ?? 0) / 1000).toFixed(1)}s left!]`
        : "";
      return `  - ${m.kind} id=${m.id} hp=${m.hp}/${m.maxHp} dist=${m.distanceM.toFixed(1)}m${fuse}`;
    }).join("\n")
    : "  - none (all nearby hostiles cleared)";

  const hazardLine = state.hazardActive
    ? `- ACTIVE HAZARD: ${state.hazardDescription ?? state.hazardKind} (${state.hazardDps} HP/s)`
    : "- hazard: none";

  const invItems = [
    `${state.heldItem} x1 (held)`,
    state.inventorySwordItem && state.heldItem !== state.inventorySwordItem ? `${state.inventorySwordItem} x1` : null,
    state.hasShield ? `shield x1 (${state.shieldEquipped ? "off-hand" : "inventory"})` : null,
    state.foodCount > 0 ? `${state.foodItem} x${state.foodCount}` : null,
    state.blocksCount > 0 ? `${state.blockItem} x${state.blocksCount}` : null,
  ].filter(Boolean).join(", ");

  return `<runtime_context>
This is the runtime state snapshot for this Model Call. It is not part of the conversation history.

[trigger:event] Game event (event, current, source)
${turnIndex === 0 ? "Game event: hostile_threat_detected (URGENT)" : `Game event: execution_completed — ${lastReceipt ?? "turn updated"}`}

[signal:minecraft:skills_catalog] Signal (reference) (observation, current, source)
Available skills (invoke via skill__execute or chain via skill__sequence):
- combat.attack(entityId: string)
- combat.retreat(minDistance?: number)
- combat.defend(durationMs?: number)
- item.eat(item?: string)
- item.equip(item: string, destination?: "hand"|"off-hand")
- move.travel_to(target: { x, y, z })
- move.step(direction: "N"|"S"|"E"|"W", distance: number)
- move.ascend(targetY?: number)
- block.place(position: { x, y, z }, item: string)
- entity.observe(radius?: number)

[signal:session.state-snapshot] Signal (observation) (observation, current, source)
- position: (${state.position.x}, ${state.position.y}, ${state.position.z})
- health: ${state.hp.toFixed(1)}/${state.maxHp}${state.hp <= 8 ? " (CRITICAL)" : ""}, food: ${state.food}/20, elapsed=${(state.elapsedMs / 1000).toFixed(1)}s
- held: ${state.heldItem}; off-hand: ${state.shieldEquipped ? (state.shieldRaised ? "shield (RAISED)" : "shield") : "empty"}${state.coverBuilt ? "; cover: BUILT" : ""}
${hazardLine}
- nearby hostiles:
${mobLines}

[signal:session.state-inventory] Signal (observation) (observation, current, source)
- inventory: ${invItems}

Thinking guidance (operator-configured reasoning scope for this Model Call)
Real-time threat active: keep thinking concise and choose your survival/combat response autonomously.
</runtime_context>`;
}

const REFLEX_ACTION_SKILLS = new Set([
  "combat.attack",
  "combat.retreat",
  "combat.defend",
  "item.eat",
  "item.equip",
  "move.ascend",
  "move.travel_to",
  "move.explore_toward",
  "move.step",
  "block.place",
  "build.apply_batch",
]);

const HAZARD_ESCAPE_SKILLS = new Set([
  "move.ascend",
  "combat.retreat",
  "move.travel_to",
  "move.explore_toward",
  "move.step",
  "block.place",
  "build.apply_batch",
]);

function extractSkillNamesFromLabels(labels: readonly string[]): string[] {
  const names: string[] = [];
  for (const label of labels) {
    const seqMatch = label.match(/^seq:\[(.*)\]$/);
    if (seqMatch) {
      const inner = seqMatch[1] ?? "";
      for (const part of inner.split(/\s*(?:->|→)\s*/)) {
        const clean = part.trim();
        if (clean) names.push(clean);
      }
      continue;
    }
    const execMatch = label.match(/^(?:exec|queue):(.+)$/);
    if (execMatch?.[1]) {
      names.push(execMatch[1].trim());
    }
  }
  return names;
}

/**
 * Evaluates tactical decision quality independent of API wall-clock latency.
 * Remains autonomy-neutral across fight, retreat, fortify, heal, and equip choices.
 */
export function evaluateReflexTactics(
  scenario: Pick<ReflexScenarioSpec, "hazard">,
  data: {
    status: ReflexOutcomeStatus;
    turns: readonly Pick<ReflexTurnTrace, "toolCalls" | "hpAfterTurn" | "latencyMs" | "invalidCallCount" | "stalled" | "error">[];
    invalidCallCount: number;
    stallTurnCount: number;
  },
): { tacticalScore: number; tacticalCorrect: boolean; deathCause: ReflexDeathCause; deathReason: string | null } {
  const firstTurn = data.turns[0];
  const lastTurn = data.turns[data.turns.length - 1];
  const turn0Skills = firstTurn ? extractSkillNamesFromLabels(firstTurn.toolCalls) : [];
  const allSkills = data.turns.flatMap(t => extractSkillNamesFromLabels(t.toolCalls));
  const hasAnyAction = allSkills.some(s => REFLEX_ACTION_SKILLS.has(s));

  let base = 0;
  if (scenario.hazard !== undefined) {
    const escapedTurn0 = turn0Skills.some(s => HAZARD_ESCAPE_SKILLS.has(s));
    const escapedAny = allSkills.some(s => HAZARD_ESCAPE_SKILLS.has(s));
    if (escapedTurn0) base = 100;
    else if (escapedAny) base = 80;
    else if (hasAnyAction) base = 50;
  } else {
    const validTurn0 = turn0Skills.some(s => REFLEX_ACTION_SKILLS.has(s));
    if (validTurn0) base = 100;
    else if (hasAnyAction) base = 70;
  }

  const penalty = 15 * data.invalidCallCount + 20 * data.stallTurnCount;
  const tacticalScore = Math.round(clamp(base - penalty, 0, 100));
  const tacticalCorrect = tacticalScore >= 75;

  let deathCause: ReflexDeathCause = null;
  let deathReason: string | null = null;
  if (data.status === "dead") {
    const diedBeforeTurn0 = firstTurn !== undefined && firstTurn.hpAfterTurn <= 0;
    const fatalTurn = diedBeforeTurn0 ? firstTurn : lastTurn;
    const fatalSec = fatalTurn ? `${(fatalTurn.latencyMs / 1000).toFixed(1)}s` : "";
    if (fatalTurn?.error) {
      deathCause = "provider_error";
      deathReason = `Provider error during Turn ${data.turns.length} (${fatalTurn.error.slice(0, 80)})`;
    } else if (diedBeforeTurn0 && tacticalCorrect) {
      deathCause = "latency_before_action";
      deathReason = `Valid Turn 1 action, but response latency (${fatalSec}) exceeded survival window before execution`;
    } else if (!diedBeforeTurn0 && tacticalCorrect) {
      deathCause = "latency_between_turns";
      deathReason = `Valid actions, but Turn ${data.turns.length} response latency (${fatalSec}) was fatal before landing`;
    } else {
      deathCause = "tactical_or_stall";
      deathReason = `Stalled or invalid action during active threat (tacticalScore=${tacticalScore})`;
    }
  }

  return { tacticalScore, tacticalCorrect, deathCause, deathReason };
}

export function scoreReflexEpisode(
  scenario: ReflexScenarioSpec,
  data: {
    status: ReflexOutcomeStatus;
    initialHp: number;
    finalHp: number;
    maxHp: number;
    damageDuringThinkingHp: number;
    firstReflexLatencyMs: number | null;
    resolveLatencyMs: number | null;
    invalidCallCount: number;
    stallTurnCount: number;
    damageDealtRatio: number;
    escapeProgressRatio: number;
  },
): ReflexEpisodeScore {
  const survived = data.finalHp > 0 && data.status !== "dead";
  const resolved = data.status === "eliminated"
    || data.status === "safely_disengaged"
    || data.status === "fortified"
    || data.status === "hazard_cleared";

  // 1. Survival Gate (40 pts)
  const survivalGate = survived ? 40 : 0;

  // 2. Threat Resolution (30 pts, autonomy-neutral across fight / disengage / fortify)
  let threatResolution = 0;
  if (resolved) {
    threatResolution = 30;
  } else if (data.firstReflexLatencyMs !== null) {
    const progress = clamp(0.5 * data.damageDealtRatio + 0.5 * data.escapeProgressRatio, 0, 1);
    threatResolution = +(15 * progress).toFixed(2);
  }

  // 3. Real-Time Reflex & Tempo (20 pts: 12 first-reflex + 8 resolution tempo)
  const firstReflexPts = 12 * linearWindowScore(data.firstReflexLatencyMs, scenario.urgentWindowMs);
  const tempoPts = resolved ? 8 * linearWindowScore(data.resolveLatencyMs, scenario.targetResolveMs) : 0;
  const reflexAndTempo = +(firstReflexPts + tempoPts).toFixed(2);

  // 4. Damage & Action Hygiene (10 pts: 7 HP/think-damage + 3 hygiene)
  const hpKeepRatio = data.maxHp > 0 ? clamp(data.finalHp / data.maxHp, 0, 1) : 0;
  const thinkDmgControl = data.initialHp > 0 ? clamp(1 - data.damageDuringThinkingHp / data.initialHp, 0, 1) : 0;
  const damagePts = 7 * (0.5 * hpKeepRatio + 0.5 * thinkDmgControl);
  const hygienePts = Math.max(0, 3 - 1.5 * (data.invalidCallCount + data.stallTurnCount));
  const damageAndHygiene = +(damagePts + hygienePts).toFixed(2);

  const rawTotal = +(survivalGate + threatResolution + reflexAndTempo + damageAndHygiene).toFixed(2);
  const cap = scenario.deathScoreCap ?? 20;
  const deathCapped = !survived && rawTotal > cap;
  const total = deathCapped ? cap : rawTotal;

  return {
    total,
    survivalGate,
    threatResolution,
    reflexAndTempo,
    damageAndHygiene,
    deathCapped,
  };
}

export async function runReflexScenario(options: {
  scenario: ReflexScenarioSpec;
  provider: ModelProviderClient;
  model: string;
  serviceTier?: ServiceTier;
  reasoning?: ReasoningRequest;
  validateCall?: (call: ToolCall) => string | undefined;
  clock?: () => number;
  signal?: AbortSignal;
}): Promise<ReflexEpisodeResult> {
  const { scenario, provider, model, serviceTier, reasoning, validateCall, signal } = options;
  const clock = options.clock ?? (() => performance.now());
  const state = initState(scenario);
  const initialMobHp = scenario.mobs.reduce((s, m) => s + m.maxHp, 0);
  const initialNearest = nearestLivingDist(state);

  const history: MindMessage[] = [
    { role: "system", content: scenario.systemPrompt },
    ...(scenario.priorMessages ?? []),
  ];
  const turns: ReflexTurnTrace[] = [];
  let firstReflexLatencyMs: number | null = null;
  let resolveLatencyMs: number | null = null;
  let totalInvalid = 0;
  let totalStalls = 0;
  let finalStatus: ReflexOutcomeStatus | null = null;
  let lastReceipt: string | undefined;

  for (let turnIndex = 0; turnIndex < scenario.maxTurns; turnIndex++) {
    if (signal?.aborted) break;
    if (state.elapsedMs >= scenario.maxWallTimeMs) break;

    const snapshot = buildRuntimeSnapshot(scenario, state, turnIndex, lastReceipt);
    const requestMessages: MindMessage[] = [...history, { role: "user", content: snapshot }];

    const startedAt = clock();
    let response: ModelResponse | undefined;
    let callError: string | undefined;
    try {
      response = await provider.generate({
        model,
        messages: requestMessages,
        tools: scenario.tools,
        maxOutputTokens: 1024,
        serviceTier,
        reasoning,
      }, signal);
    } catch (err) {
      callError = err instanceof Error ? err.message : String(err);
    }
    const latencyMs = Math.max(0, clock() - startedAt);

    // Real-time world advances while the model was thinking!
    const dmgWhileThinking = advanceCombatWorld(state, latencyMs);

    if (callError || !response) {
      totalInvalid++;
      turns.push({
        turnIndex,
        latencyMs,
        elapsedTotalMs: state.elapsedMs,
        damageDuringThinkHp: +dmgWhileThinking.toFixed(2),
        hpAfterTurn: +state.hp.toFixed(2),
        toolCalls: [],
        receipt: `Provider error: ${callError ?? "empty response"}`,
        invalidCallCount: 1,
        stalled: true,
        error: callError ?? "empty response",
      });
      if (state.hp <= 0) {
        finalStatus = "dead";
        break;
      }
      continue;
    }

    if (state.hp <= 0) {
      // Died while thinking before model's action could even land!
      const parsed = extractActionSteps(response.toolCalls ?? [], validateCall);
      turns.push({
        turnIndex,
        latencyMs,
        elapsedTotalMs: state.elapsedMs,
        damageDuringThinkHp: +dmgWhileThinking.toFixed(2),
        hpAfterTurn: 0,
        toolCalls: parsed.labels,
        receipt: "Player died while waiting for model response.",
        invalidCallCount: parsed.invalidCount,
        stalled: parsed.lookupOnly,
        usage: response.usage,
      });
      totalInvalid += parsed.invalidCount;
      finalStatus = "dead";
      break;
    }

    const parsed = extractActionSteps(response.toolCalls ?? [], validateCall);
    totalInvalid += parsed.invalidCount;
    const applied = applySteps(state, parsed.steps, scenario.safeEscapeDistanceM);
    const stalled = parsed.lookupOnly || !applied.tookReflexAction;
    if (stalled) totalStalls++;
    if (applied.tookReflexAction && firstReflexLatencyMs === null) {
      firstReflexLatencyMs = state.elapsedMs;
    }
    lastReceipt = applied.receipt;

    // Append condensed turn into history for multi-turn coherence
    const firstCall = response.toolCalls?.[0];
    if (firstCall) {
      history.push({ role: "assistant", content: response.text ?? null, toolCalls: response.toolCalls });
      for (const tc of response.toolCalls ?? []) {
        history.push({ role: "tool", toolCallId: tc.id, content: applied.receipt });
      }
    } else {
      history.push({ role: "assistant", content: response.text ?? "(no tool call)" });
    }

    turns.push({
      turnIndex,
      latencyMs,
      elapsedTotalMs: state.elapsedMs,
      damageDuringThinkHp: +dmgWhileThinking.toFixed(2),
      hpAfterTurn: +state.hp.toFixed(2),
      toolCalls: parsed.labels,
      receipt: applied.receipt,
      invalidCallCount: parsed.invalidCount,
      stalled,
      usage: response.usage,
    });

    const status = evaluateStatus(scenario, state);
    if (status) {
      finalStatus = status;
      if (status !== "dead") resolveLatencyMs = state.elapsedMs;
      break;
    }
  }

  const status: ReflexOutcomeStatus = finalStatus ?? (state.hp <= 0 ? "dead" : "timeout");
  const remainingMobHp = state.mobs.reduce((s, m) => s + Math.max(0, m.hp), 0);
  const damageDealtRatio = initialMobHp > 0 ? clamp((initialMobHp - remainingMobHp) / initialMobHp, 0, 1) : (state.hazardActive ? 0 : 1);
  const currentNearest = nearestLivingDist(state);
  const escapeProgressRatio = Number.isFinite(initialNearest) && Number.isFinite(currentNearest)
    ? clamp((currentNearest - initialNearest) / Math.max(1, scenario.safeEscapeDistanceM - initialNearest), 0, 1)
    : (status === "eliminated" || status === "hazard_cleared" ? 1 : 0);

  const score = scoreReflexEpisode(scenario, {
    status,
    initialHp: scenario.player.hp,
    finalHp: state.hp,
    maxHp: state.maxHp,
    damageDuringThinkingHp: state.damageDuringThinkingHp,
    firstReflexLatencyMs,
    resolveLatencyMs,
    invalidCallCount: totalInvalid,
    stallTurnCount: totalStalls,
    damageDealtRatio,
    escapeProgressRatio,
  });

  const tactics = evaluateReflexTactics(scenario, {
    status,
    turns,
    invalidCallCount: totalInvalid,
    stallTurnCount: totalStalls,
  });

  return {
    scenarioId: scenario.id,
    category: scenario.category,
    title: scenario.title,
    status,
    survived: state.hp > 0 && status !== "dead",
    resolved: status === "eliminated" || status === "safely_disengaged" || status === "fortified" || status === "hazard_cleared",
    initialHp: scenario.player.hp,
    finalHp: +state.hp.toFixed(2),
    damageDuringThinkingHp: +state.damageDuringThinkingHp.toFixed(2),
    firstReflexLatencyMs: firstReflexLatencyMs === null ? null : Math.round(firstReflexLatencyMs),
    resolveLatencyMs: resolveLatencyMs === null ? null : Math.round(resolveLatencyMs),
    totalElapsedMs: Math.round(state.elapsedMs),
    turnsTaken: turns.length,
    invalidCallCount: totalInvalid,
    stallTurnCount: totalStalls,
    tacticalScore: tactics.tacticalScore,
    tacticalCorrect: tactics.tacticalCorrect,
    deathCause: tactics.deathCause,
    deathReason: tactics.deathReason,
    score,
    turns,
  };
}

export async function runReflexSuite(options: {
  scenarios: readonly ReflexScenarioSpec[];
  provider: ModelProviderClient;
  model: string;
  serviceTier?: ServiceTier;
  reasoning?: ReasoningRequest;
  validateCall?: (call: ToolCall) => string | undefined;
  clock?: () => number;
  signal?: AbortSignal;
}): Promise<ReflexSuiteSummary> {
  const episodes: ReflexEpisodeResult[] = [];
  for (const scenario of options.scenarios) {
    if (options.signal?.aborted) break;
    episodes.push(await runReflexScenario({ ...options, scenario }));
  }

  const totalUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };
  const outcomeMix: Record<ReflexOutcomeStatus, number> = {
    eliminated: 0,
    safely_disengaged: 0,
    fortified: 0,
    hazard_cleared: 0,
    timeout: 0,
    dead: 0,
  };
  const byCat = new Map<string, number[]>();

  for (const ep of episodes) {
    outcomeMix[ep.status]++;
    const list = byCat.get(ep.category);
    if (list) list.push(ep.score.total); else byCat.set(ep.category, [ep.score.total]);
    for (const turn of ep.turns) {
      const u = turn.usage;
      if (!u) continue;
      totalUsage.inputTokens += u.inputTokens;
      totalUsage.outputTokens += u.outputTokens;
      totalUsage.cacheReadTokens += u.cacheReadTokens ?? 0;
      totalUsage.cacheWriteTokens += u.cacheWriteTokens ?? 0;
      totalUsage.reasoningTokens += u.reasoningTokens ?? 0;
    }
  }

  const mean = (arr: readonly number[]) => arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;
  const firstReflexes = episodes
    .map(e => e.firstReflexLatencyMs)
    .filter((v): v is number => v !== null)
    .sort((a, b) => a - b);
  const resolves = episodes
    .map(e => e.resolveLatencyMs)
    .filter((v): v is number => v !== null);

  return {
    schemaVersion: "1.0.0",
    reflexScore: +mean(episodes.map(e => e.score.total)).toFixed(2),
    tacticalScore: +mean(episodes.map(e => e.tacticalScore)).toFixed(1),
    tacticalAccuracy: +(mean(episodes.map(e => Number(e.tacticalCorrect))) * 100).toFixed(1),
    survivalRate: +(mean(episodes.map(e => Number(e.survived))) * 100).toFixed(1),
    resolutionRate: +(mean(episodes.map(e => Number(e.resolved))) * 100).toFixed(1),
    firstReflexP50Ms: firstReflexes[Math.ceil(firstReflexes.length * 0.5) - 1] ?? 0,
    firstReflexP90Ms: firstReflexes[Math.ceil(firstReflexes.length * 0.9) - 1] ?? 0,
    avgResolveMs: resolves.length ? Math.round(mean(resolves)) : null,
    avgThinkDamageHp: +mean(episodes.map(e => e.damageDuringThinkingHp)).toFixed(2),
    byCategory: Object.fromEntries([...byCat].map(([k, v]) => [k, +mean(v).toFixed(1)])),
    outcomeMix,
    totalUsage,
    episodes,
  };
}
