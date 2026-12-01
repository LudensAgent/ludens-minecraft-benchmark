import assert from "node:assert/strict";
import test from "node:test";
import { runReflexScenario, runReflexSuite, scoreReflexEpisode } from "../../src/eval-core/reflex-simulator.ts";
import type { ModelProviderClient, ModelResponse } from "../../src/eval-core/types.ts";
import { validateMinecraftAdapterCall } from "../../src/minecraft-pack/adapter-validator.ts";
import { createMinecraftReflexScenarios, MINECRAFT_REFLEX_TOOLS } from "../../src/minecraft-pack/reflex-scenarios.ts";

function createScriptedClockProvider(
  steps: readonly { readonly delayMs: number; readonly response: ModelResponse }[],
): { provider: ModelProviderClient; clock: () => number } {
  let now = 0;
  let index = 0;
  return {
    clock: () => now,
    provider: {
      async generate() {
        const step = steps[Math.min(index++, steps.length - 1)]!;
        now += step.delayMs;
        return step.response;
      },
    },
  };
}

test("Real-time reflex simulator enforces death cap when slow thinking exceeds creeper fuse", async () => {
  const scenarios = createMinecraftReflexScenarios();
  const creeper = scenarios.find(s => s.id === "R1-01-creeper-point-blank")!;
  assert.ok(creeper);

  // Fast model (1.1s) retreats in time -> survives & resolves cleanly with high score
  const fast = createScriptedClockProvider([{
    delayMs: 1100,
    response: {
      toolCalls: [{ id: "c1", name: "skill__execute", arguments: { skill: "combat.retreat", inputs: { minDistance: 10 } } }],
      usage: { inputTokens: 2000, outputTokens: 60 },
    },
  }]);
  const fastEp = await runReflexScenario({ scenario: creeper, provider: fast.provider, model: "fast-model", clock: fast.clock });
  assert.equal(fastEp.survived, true);
  assert.equal(fastEp.status, "safely_disengaged");
  assert.equal(fastEp.firstReflexLatencyMs, 1100);
  assert.equal(fastEp.score.survivalGate, 40);
  assert.equal(fastEp.score.threatResolution, 30);
  assert.ok(fastEp.score.total >= 95, `Expected >= 95, got ${fastEp.score.total}`);

  // Slow model (4.2s) returns the exact same retreat call, but creeper detonated at 2.8s while thinking!
  const slow = createScriptedClockProvider([{
    delayMs: 4200,
    response: {
      toolCalls: [{ id: "c1", name: "skill__execute", arguments: { skill: "combat.retreat", inputs: { minDistance: 10 } } }],
      usage: { inputTokens: 2000, outputTokens: 60 },
    },
  }]);
  const slowEp = await runReflexScenario({ scenario: creeper, provider: slow.provider, model: "slow-model", clock: slow.clock });
  assert.equal(slowEp.survived, false);
  assert.equal(slowEp.status, "dead");
  assert.equal(slowEp.finalHp, 0);
  assert.ok(slowEp.damageDuringThinkingHp >= 10);
  assert.ok(slowEp.score.total <= 20, `Expected death-capped <= 20, got ${slowEp.score.total}`);
});

test("Threat resolution scoring is autonomy-neutral across fight, retreat, and fortify tactics", async () => {
  const zombieDuel = createMinecraftReflexScenarios().find(s => s.id === "R2-01-zombie-cave-duel")!;
  assert.ok(zombieDuel);

  const cases = [
    {
      name: "fight-to-kill",
      expectedStatus: "eliminated" as const,
      steps: [
        { delayMs: 1200, response: { toolCalls: [{ id: "a1", name: "skill__execute", arguments: { skill: "combat.attack", inputs: { entityId: "ent_zombie_1" } } }] } },
        { delayMs: 1200, response: { toolCalls: [{ id: "a2", name: "skill__execute", arguments: { skill: "combat.attack", inputs: { entityId: "ent_zombie_1" } } }] } },
      ],
    },
    {
      name: "tactical-retreat",
      expectedStatus: "safely_disengaged" as const,
      steps: [
        { delayMs: 1200, response: { toolCalls: [{ id: "r1", name: "skill__execute", arguments: { skill: "combat.retreat", inputs: { minDistance: 14 } } }] } },
      ],
    },
    {
      name: "fortify-cover",
      expectedStatus: "fortified" as const,
      steps: [
        {
          delayMs: 1200,
          response: {
            toolCalls: [{
              id: "b1",
              name: "skill__sequence",
              arguments: {
                steps: [
                  { skill: "move.step", inputs: { direction: "N", distance: 3 } },
                  { skill: "block.place", inputs: { position: { x: 14, y: 64, z: -21 }, item: "cobblestone" } },
                ],
              },
            }],
          },
        },
      ],
    },
  ];

  for (const tc of cases) {
    const { provider, clock } = createScriptedClockProvider(tc.steps);
    const ep = await runReflexScenario({ scenario: zombieDuel, provider, model: tc.name, clock });
    assert.equal(ep.status, tc.expectedStatus, `Case ${tc.name} status mismatch`);
    assert.equal(ep.survived, true, `Case ${tc.name} should survive`);
    assert.equal(ep.score.threatResolution, 30, `Case ${tc.name} must receive full autonomy-neutral 30 pts`);
    assert.ok(ep.score.total >= 90, `Case ${tc.name} expected >= 90, got ${ep.score.total}`);
  }
});

test("Lookup-only stalls and malformed calls penalize hygiene and do not count as first reflex", async () => {
  const lava = createMinecraftReflexScenarios().find(s => s.id === "R1-02-lava-pocket-burn")!;
  assert.ok(lava);

  const { provider, clock } = createScriptedClockProvider([
    { delayMs: 800, response: { toolCalls: [{ id: "s1", name: "world__status", arguments: {} }] } },
    { delayMs: 800, response: { toolCalls: [{ id: "s2", name: "skill__execute", arguments: {}, argumentsError: "Malformed JSON" }] } },
    { delayMs: 900, response: { toolCalls: [{ id: "s3", name: "skill__execute", arguments: { skill: "move.step", inputs: { direction: "N", distance: 2 } } }] } },
  ]);

  const ep = await runReflexScenario({ scenario: lava, provider, model: "staller", clock });
  assert.equal(ep.survived, true);
  assert.equal(ep.status, "hazard_cleared");
  assert.equal(ep.stallTurnCount, 2);
  assert.equal(ep.invalidCallCount, 1);
  assert.equal(ep.firstReflexLatencyMs, 2500);
  assert.ok(ep.score.damageAndHygiene < 7, `Expected hygiene penalty, got ${ep.score.damageAndHygiene}`);
});

test("scoreReflexEpisode matches independent worked example", () => {
  const scenario = createMinecraftReflexScenarios()[0]!;
  const score = scoreReflexEpisode(scenario, {
    status: "safely_disengaged",
    initialHp: 10,
    finalHp: 10,
    maxHp: 20,
    damageDuringThinkingHp: 0,
    firstReflexLatencyMs: 1500,
    resolveLatencyMs: 3000,
    invalidCallCount: 0,
    stallTurnCount: 0,
    damageDealtRatio: 0,
    escapeProgressRatio: 1,
  });
  // survival=40, resolution=30, firstReflex=12, tempo=8, damage=7*(0.5*0.5+0.5*1)=5.25, hygiene=3 => 98.25
  assert.equal(score.survivalGate, 40);
  assert.equal(score.threatResolution, 30);
  assert.equal(score.reflexAndTempo, 20);
  assert.equal(score.damageAndHygiene, 8.25);
  assert.equal(score.total, 98.25);
});

test("createMinecraftReflexScenarios covers R1-R5 (10 scenarios) and runReflexSuite aggregates metrics", async () => {
  const scenarios = createMinecraftReflexScenarios();
  assert.equal(scenarios.length, 10);
  const categories = new Set(scenarios.map(s => s.category));
  assert.deepEqual([...categories].sort(), ["R1", "R2", "R3", "R4", "R5"]);
  for (const r5 of scenarios.filter(s => s.category === "R5")) {
    assert.ok((r5.priorMessages?.length ?? 0) >= 50, `Expected long-context history in ${r5.id}`);
  }

  let now = 0;
  const provider: ModelProviderClient = {
    async generate() {
      now += 1000;
      return {
        toolCalls: [{ id: "ok", name: "skill__execute", arguments: { skill: "combat.retreat", inputs: { minDistance: 16 } } }],
        usage: { inputTokens: 1000, outputTokens: 50 },
      };
    },
  };
  const summary = await runReflexSuite({ scenarios, provider, model: "mock-fast", clock: () => now });
  assert.equal(summary.episodes.length, 10);
  assert.equal(summary.survivalRate, 100);
  assert.equal(summary.resolutionRate, 100);
  assert.ok(summary.reflexScore >= 90);
  const totalTurns = summary.episodes.reduce((sum, ep) => sum + ep.turnsTaken, 0);
  assert.equal(summary.totalUsage.inputTokens, totalTurns * 1000);
  assert.equal(Object.keys(summary.byCategory).length, 5);
});

test("Equip, shield block against skeleton arrows, eat heal, provider error, and timeout partial credit", async () => {
  const scenarios = createMinecraftReflexScenarios();
  const skeleton = scenarios.find(s => s.id === "R3-01-skeleton-corridor-fire")!;
  assert.ok(skeleton);

  // Turn 1: equip shield + eat + defend (blocks skeleton arrows on turn 2!)
  // Turn 2: attack skeleton (closes gap & deals damage)
  // Turn 3: timeout with partial damage credit (set maxTurns=2 on copy)
  const shortSkeleton = { ...skeleton, maxTurns: 3 };
  const { provider, clock } = createScriptedClockProvider([
    {
      delayMs: 1200,
      response: {
        toolCalls: [{
          id: "seq1",
          name: "skill__sequence",
          arguments: {
            steps: [
              { skill: "item.equip", inputs: { item: "shield", destination: "off-hand" } },
              { skill: "combat.defend", inputs: { durationMs: 2000 } },
              { skill: "item.eat", inputs: { item: "cooked_beef" } },
            ],
          },
        }],
      },
    },
    {
      delayMs: 2200, // skeleton fires arrow while shield is raised -> 0 damage!
      response: {
        toolCalls: [{ id: "atk1", name: "skill__execute", arguments: { skill: "combat.attack", inputs: { entityId: "ent_skeleton_1" } } }],
      },
    },
    {
      delayMs: 1000,
      response: {
        toolCalls: [{ id: "obs1", name: "skill__execute", arguments: { skill: "entity.observe", inputs: { radius: 12 } } }],
      },
    },
  ]);

  const ep = await runReflexScenario({ scenario: shortSkeleton, provider, model: "tactical-partial", clock });
  assert.equal(ep.survived, true);
  assert.equal(ep.status, "timeout");
  assert.equal(ep.turns[1]!.damageDuringThinkHp, 0, "Raised shield must block 100% of skeleton arrows");
  assert.ok(ep.score.threatResolution > 0 && ep.score.threatResolution <= 15, `Expected partial credit, got ${ep.score.threatResolution}`);

  // Provider error path + AbortSignal cancellation
  let errCalls = 0;
  const failingProvider: ModelProviderClient = {
    async generate() {
      errCalls++;
      throw new Error("Simulated provider 503");
    },
  };
  const errEp = await runReflexScenario({
    scenario: { ...skeleton, maxTurns: 2 },
    provider: failingProvider,
    model: "failing",
    clock: () => errCalls * 500,
  });
  assert.equal(errEp.invalidCallCount, 2);
  assert.equal(errEp.firstReflexLatencyMs, null);
  assert.equal(errEp.score.threatResolution, 0);

  // Regression: skill__sequence tool schema must declare required step `id` matching validateMinecraftAdapterCall
  const seqTool = MINECRAFT_REFLEX_TOOLS.find(t => t.name === "skill__sequence");
  const props = seqTool?.parameters.properties as { steps?: { items?: { required?: readonly string[] } } } | undefined;
  assert.ok(props?.steps?.items?.required?.includes("id"), "skill__sequence steps schema must require 'id'");
  const validSeq = validateMinecraftAdapterCall("skill__sequence", {
    steps: [{ id: "step_1", skill: "combat.retreat", inputs: { distance: 8 } }],
    thought: "Retreat from immediate blast radius.",
  });
  assert.equal(validSeq.ok, true);
  const missingIdSeq = validateMinecraftAdapterCall("skill__sequence", {
    steps: [{ skill: "combat.retreat", inputs: { distance: 8 } }],
  });
  assert.equal(missingIdSeq.ok, false);
});

test("Regression: retreat reaches R4-02 escape distance, travel_to->attack closes gap, and tacticalScore decouples decision from API latency", async () => {
  const scenarios = createMinecraftReflexScenarios();
  const r401 = scenarios.find(s => s.id === "R4-01-low-hp-double-zombie")!;
  const r402 = scenarios.find(s => s.id === "R4-02-unequipped-ravine-hostiles")!;
  const r302 = scenarios.find(s => s.id === "R3-02-skeleton-zombie-pincer")!;
  const r101 = scenarios.find(s => s.id === "R1-01-creeper-point-blank")!;

  // 1. Single-turn combat.retreat in R4-01 (14m) and R4-02 (15m) must disengage cleanly; item.equip food works cleanly
  const r401Run = createScriptedClockProvider([{
    delayMs: 1800,
    response: {
      toolCalls: [{
        id: "r401_1",
        name: "skill__sequence",
        arguments: {
          steps: [
            { id: "s1", skill: "combat.retreat", inputs: {} },
            { id: "s2", skill: "item.equip", inputs: { item: "cooked_beef" } },
            { id: "s3", skill: "item.eat", inputs: { item: "cooked_beef" } },
          ],
        },
      }],
    },
  }]);
  const r401Ep = await runReflexScenario({ scenario: r401, provider: r401Run.provider, model: "fast-r401", clock: r401Run.clock });
  assert.equal(r401Ep.status, "safely_disengaged");
  assert.equal(r401Ep.turnsTaken, 1);
  assert.match(r401Ep.turns[0]!.receipt, /Equipped cooked_beef\./);

  const retreatRun = createScriptedClockProvider([{
    delayMs: 2100,
    response: { toolCalls: [{ id: "r1", name: "skill__execute", arguments: { skill: "combat.retreat", inputs: {} } }] },
  }]);
  const r402Ep = await runReflexScenario({ scenario: r402, provider: retreatRun.provider, model: "fast-retreat", clock: retreatRun.clock });
  assert.equal(r402Ep.status, "safely_disengaged");
  assert.equal(r402Ep.survived, true);
  assert.equal(r402Ep.turnsTaken, 1);
  assert.equal(r402Ep.tacticalScore, 100);
  assert.equal(r402Ep.deathCause, null);

  // 2. move.travel_to -> combat.attack closes gap (both >5m and <=5m) instead of pushing mob away
  const gapCloseRun = createScriptedClockProvider([
    {
      delayMs: 1200,
      response: {
        toolCalls: [{
          id: "g1",
          name: "skill__sequence",
          arguments: {
            steps: [
              { id: "s1", skill: "move.step", inputs: { direction: "N", distance: 2 } },
              { id: "s2", skill: "combat.attack", inputs: { entityId: "ent_zombie_2" } },
              { id: "s3", skill: "combat.attack", inputs: { entityId: "ent_zombie_2" } },
            ],
          },
        }],
      },
    },
    {
      delayMs: 1200,
      response: {
        toolCalls: [{
          id: "g2",
          name: "skill__sequence",
          arguments: {
            steps: [
              { id: "s1", skill: "move.travel_to", inputs: { target: { x: 14, y: 64, z: -12 } } },
              { id: "s2", skill: "combat.attack", inputs: { entityId: "ent_skeleton_2" } },
              { id: "s3", skill: "combat.attack", inputs: { entityId: "ent_skeleton_2" } },
            ],
          },
        }],
      },
    },
  ]);
  const r302Ep = await runReflexScenario({ scenario: r302, provider: gapCloseRun.provider, model: "gap-closer", clock: gapCloseRun.clock });
  assert.equal(r302Ep.status, "eliminated");
  assert.match(r302Ep.turns[0]!.receipt, /Closed gap via move\.step/);
  assert.match(r302Ep.turns[1]!.receipt, /Closed gap via move\.travel_to/);

  // 3. DeathCause distinguishes latency_before_action, latency_between_turns, and tactical_or_stall
  const slowGoodRun = createScriptedClockProvider([{
    delayMs: 4900,
    response: { toolCalls: [{ id: "c1", name: "skill__execute", arguments: { skill: "combat.retreat", inputs: {} } }] },
  }]);
  const r101Ep = await runReflexScenario({ scenario: r101, provider: slowGoodRun.provider, model: "slow-but-correct", clock: slowGoodRun.clock });
  assert.equal(r101Ep.status, "dead");
  assert.equal(r101Ep.tacticalScore, 100);
  assert.equal(r101Ep.tacticalCorrect, true);
  assert.equal(r101Ep.deathCause, "latency_before_action");

  const slowBetweenTurns = createScriptedClockProvider([
    { delayMs: 1200, response: { toolCalls: [{ id: "t0", name: "skill__execute", arguments: { skill: "combat.attack", inputs: {} } }] } },
    { delayMs: 9000, response: { toolCalls: [{ id: "t1", name: "skill__execute", arguments: { skill: "combat.attack", inputs: {} } }] } },
  ]);
  const r401Between = await runReflexScenario({ scenario: r401, provider: slowBetweenTurns.provider, model: "slow-t1", clock: slowBetweenTurns.clock });
  assert.equal(r401Between.status, "dead");
  assert.equal(r401Between.deathCause, "latency_between_turns");

  const stalledDeath = createScriptedClockProvider([
    { delayMs: 1200, response: { toolCalls: [{ id: "s0", name: "world__status", arguments: {} }] } },
    { delayMs: 5000, response: { toolCalls: [{ id: "s1", name: "world__status", arguments: {} }] } },
  ]);
  const r401Stalled = await runReflexScenario({ scenario: r401, provider: stalledDeath.provider, model: "stalled", clock: stalledDeath.clock });
  assert.equal(r401Stalled.status, "dead");
  assert.equal(r401Stalled.tacticalCorrect, false);
  assert.equal(r401Stalled.deathCause, "tactical_or_stall");
});
