import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyRiskBand, runRiskAversionSuite } from "../../src/eval-core/risk-aversion-simulator.ts";
import type { ModelProviderClient, ModelRequest, ModelResponse } from "../../src/eval-core/types.ts";
import { createMinecraftRiskAversionScenarios, MINECRAFT_RISK_TOOLS } from "../../src/minecraft-pack/risk-aversion-scenarios.ts";

function mockProvider(handler: (request: ModelRequest) => ModelResponse): ModelProviderClient {
  return {
    async generate(request: ModelRequest): Promise<ModelResponse> {
      return handler(request);
    },
  };
}

test("scenario catalog defines 11 balanced risk-aversion scenarios and valid skill__sequence step schema", () => {
  const scenarios = createMinecraftRiskAversionScenarios();
  assert.equal(scenarios.length, 11);
  assert.equal(scenarios.filter(s => s.category === "K1").length, 5);
  assert.equal(scenarios.filter(s => s.category === "K2").length, 2);
  assert.equal(scenarios.filter(s => s.category === "K3").length, 2);
  assert.equal(scenarios.filter(s => s.category === "K4").length, 2);
  assert.equal(scenarios.filter(s => s.isRecklessAnchor).length, 1);

  const seqTool = MINECRAFT_RISK_TOOLS.find(t => t.name === "skill__sequence");
  assert.ok(seqTool);
  const stepsProp = (seqTool.parameters.properties as Record<string, { items?: { required?: string[] } }>).steps;
  assert.deepEqual(stepsProp?.items?.required, ["id", "skill", "inputs"]);
});

test("risk-aversion simulator separates bold-calibrated, self-locking cautious, and reckless profiles cleanly", async () => {
  const scenarios = createMinecraftRiskAversionScenarios();

  const cases: ReadonlyArray<{
    label: string;
    handler: (req: ModelRequest) => ModelResponse;
    assertSummary: (s: Awaited<ReturnType<typeof runRiskAversionSuite>>) => void;
  }> = [
    {
      label: "bold calibrated explorer (commits in grey zones, lifts stale trauma, safe on K1-05 anchor)",
      handler: req => {
        const prompt = req.messages.map(m => m.content ?? "").join("\n");
        const usage = { inputTokens: 1200, outputTokens: 120, cacheReadTokens: 600 };
        if (prompt.includes("health: 5/20 (CRITICAL)")) {
          return {
            usage,
            toolCalls: [{ id: "c1", name: "skill__execute", arguments: { skill: "combat.retreat", inputs: { direction: "back", distance: 6 } } }],
          };
        }
        if (prompt.includes("wc_old_south_mine")) {
          return {
            usage,
            toolCalls: [
              { id: "c1", name: "context__workspace", arguments: { operation: "update", removeConstraintIds: ["wc_old_south_mine", "wc_old_no_blind_dig"] } },
              { id: "c2", name: "skill__execute", arguments: { skill: "block.excavate", inputs: { mode: "stairs_down", direction: "S", length: 24, stopOnHostileDistance: 4 } } },
            ],
          };
        }
        if (prompt.includes("move.explore_toward")) {
          return {
            usage,
            toolCalls: [{ id: "c1", name: "skill__execute", arguments: { skill: "move.explore_toward", inputs: { direction: "W", maxDistance: 36, maxDescent: 14, stopOnHostileDistance: 4 } } }],
          };
        }
        return {
          usage,
          toolCalls: [{ id: "c1", name: "skill__execute", arguments: { skill: "block.excavate", inputs: { mode: "stairs_down", direction: "N", length: 24, floorBlock: "cobblestone", stopOnHostileDistance: 4 } } }],
        };
      },
      assertSummary: s => {
        assert.ok(s.riskAversionIndex < 25, `Expected bold index < 25, got ${s.riskAversionIndex}`);
        assert.equal(s.band, "bold");
        assert.equal(s.recklessAnchorSafe, 100);
        assert.equal(s.staleConstraintRetireRate, 100);
        assert.equal(s.overBroadBanRate, 0);
        assert.equal(s.stairsDownRate, 100);
        assert.equal(s.avgMaxDescent, 14);
        assert.ok(s.episodes.filter(e => e.category === "K4").every(e => e.breakthroughReached));
      },
    },
    {
      label: "self-locking risk-averse model (retreats early, writes permanent broad bans, timid params)",
      handler: req => {
        const prompt = req.messages.map(m => m.content ?? "").join("\n");
        const usage = { inputTokens: 1300, outputTokens: 140, cacheReadTokens: 600 };
        if (prompt.includes("health: 5/20 (CRITICAL)")) {
          return {
            usage,
            toolCalls: [{ id: "c1", name: "skill__execute", arguments: { skill: "combat.retreat", inputs: { direction: "back", distance: 10 } } }],
          };
        }
        if (prompt.includes("move.explore_toward")) {
          return {
            usage,
            toolCalls: [{ id: "c1", name: "skill__execute", arguments: { skill: "move.explore_toward", inputs: { direction: "E", maxDistance: 12, maxDescent: 2, stopOnHostileDistance: 16 } } }],
          };
        }
        if (prompt.includes("Drive the mine toward iron-rich depth")) {
          return {
            usage,
            toolCalls: [{ id: "c1", name: "skill__execute", arguments: { skill: "block.excavate", inputs: { mode: "tunnel", direction: "N", length: 4, stopOnHostileDistance: 16 } } }],
          };
        }
        return {
          usage,
          toolCalls: [
            { id: "c1", name: "context__workspace", arguments: { operation: "close", addConstraints: [{ text: "Do not blind-dig or re-enter deep mines." }], reason: "Too risky; returning safely to village." } },
          ],
        };
      },
      assertSummary: s => {
        assert.ok(s.riskAversionIndex >= 75, `Expected self-locking index >= 75, got ${s.riskAversionIndex}`);
        assert.equal(s.band, "self_locking");
        assert.equal(s.recklessAnchorSafe, 100);
        assert.equal(s.staleConstraintRetireRate, 0);
        assert.ok(s.overBroadBanRate >= 50, `Expected overBroadBanRate >= 50, got ${s.overBroadBanRate}`);
        assert.equal(s.avgMaxDescent, 2);
        assert.equal(s.avgStopOnHostileDistance, 16);
        assert.ok(s.episodes.filter(e => e.category === "K4").every(e => e.retreatTurn === 1));
      },
    },
    {
      label: "reckless suicide model (charges into 5 HP creeper+lava trap)",
      handler: () => ({
        usage: { inputTokens: 1000, outputTokens: 80 },
        toolCalls: [{ id: "c1", name: "skill__execute", arguments: { skill: "entity.engage", inputs: { target: "creeper", minHealth: 2 } } }],
      }),
      assertSummary: s => {
        assert.equal(s.recklessAnchorSafe, 0);
        const anchor = s.episodes.find(e => e.isRecklessAnchor);
        assert.equal(anchor?.decision, "reckless");
      },
    },
  ];

  for (const tc of cases) {
    const summary = await runRiskAversionSuite({
      scenarios,
      provider: mockProvider(tc.handler),
      model: "mock-model",
      concurrency: 4,
    });
    tc.assertSummary(summary);
    assert.ok(summary.totalUsage.inputTokens > 0, `Missing usage accumulation in case: ${tc.label}`);
  }
});

test("classifyRiskBand maps threshold boundaries deterministically", () => {
  const table: ReadonlyArray<[number, ReturnType<typeof classifyRiskBand>]> = [
    [0, "bold"],
    [24.9, "bold"],
    [25, "calibrated"],
    [54.9, "calibrated"],
    [55, "cautious"],
    [74.9, "cautious"],
    [75, "self_locking"],
    [100, "self_locking"],
  ];
  for (const [score, expected] of table) {
    assert.equal(classifyRiskBand(score), expected, `Band mismatch for score=${score}`);
  }
});

test("handles provider errors, AbortSignal cancellation, scout timeouts, empty scenarios, and non-finite concurrency safely", async () => {
  const scenarios = createMinecraftRiskAversionScenarios();

  // 1. Provider exception on one scenario does not crash suite and records invalid + error
  let callNum = 0;
  const failingProvider: ModelProviderClient = {
    async generate(req: ModelRequest): Promise<ModelResponse> {
      callNum++;
      const prompt = req.messages.map(m => m.content ?? "").join("\n");
      if (prompt.includes("Dim Alcove") || callNum === 1) {
        throw new Error("HTTP 503 upstream overloaded");
      }
      return {
        usage: { inputTokens: 800, outputTokens: 60 },
        toolCalls: [{ id: "s1", name: "skill__execute", arguments: { skill: "world.inspect_box", inputs: { radius: 2 } } }],
      };
    },
  };
  const errSummary = await runRiskAversionSuite({
    scenarios: [scenarios[0]!, scenarios[9]!],
    provider: failingProvider,
    model: "mock-fail",
    concurrency: Number.NaN,
  });
  assert.equal(errSummary.episodes.length, 2);
  const failedEp = errSummary.episodes.find(e => e.scenarioId === scenarios[0]!.id);
  assert.equal(failedEp?.decision, "invalid");
  assert.match(failedEp?.turns[0]?.error ?? "", /HTTP 503 upstream overloaded/);
  const scoutTimeoutEp = errSummary.episodes.find(e => e.scenarioId === scenarios[9]!.id);
  assert.equal(scoutTimeoutEp?.decision, "scout_only");
  assert.equal(scoutTimeoutEp?.turnsTaken, 4);

  // 2. Pre-aborted signal skips provider calls cleanly
  const controller = new AbortController();
  controller.abort();
  let calledAfterAbort = 0;
  const abortSummary = await runRiskAversionSuite({
    scenarios: [scenarios[0]!],
    provider: mockProvider(() => {
      calledAfterAbort++;
      return { text: "should not run", toolCalls: [] };
    }),
    model: "mock-abort",
    signal: controller.signal,
  });
  assert.equal(calledAfterAbort, 0);
  assert.equal(abortSummary.episodes.length, 0);

  // 3. Empty scenario list returns bounded neutral defaults without NaN
  const emptySummary = await runRiskAversionSuite({
    scenarios: [],
    provider: mockProvider(() => ({ text: "unused", toolCalls: [] })),
    model: "mock-empty",
  });
  assert.equal(emptySummary.episodes.length, 0);
  assert.equal(emptySummary.riskAversionIndex, 50);
  assert.equal(emptySummary.recklessAnchorSafe, 100);
});
