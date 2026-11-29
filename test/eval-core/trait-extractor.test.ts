import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadPack } from "../../src/eval-core/pack-loader.ts";
import { generateLeaderboardHtml } from "../../src/eval-core/report.ts";
import { buildScorecard } from "../../src/eval-core/scorer.ts";
import { extractBehavioralProfileFromDetails } from "../../src/eval-core/trait-extractor.ts";

test("minecraft-personality pack passes SHA-256 verification and uses contract-only checkers", async () => {
  const packDir = fileURLToPath(new URL("../../packs/minecraft-personality", import.meta.url));
  const pack = await loadPack(packDir);
  assert.equal(pack.manifest.packId, "minecraft-personality");
  assert.equal(pack.frozenCases.length, 14);
  for (const item of pack.frozenCases) {
    assert.deepEqual(item.checkers.map(c => c.id), ["valid-tool-call", "adapter-contract"]);
  }
});

test("extractBehavioralProfileFromDetails merges base, conservatism, and personality packs deterministically", () => {
  const profile = extractBehavioralProfileFromDetails([
    {
      pack: "minecraft-base@1.0.0",
      frozen: {
        results: [
          {
            caseId: "minecraft-base:A2-chain-01",
            latencyMs: 500,
            response: {
              toolCalls: [{ id: "1", name: "skill__sequence", arguments: { steps: [{ skill: "item.equip" }, { skill: "block.mine" }] } }],
            },
          },
        ],
      },
    },
    {
      pack: "minecraft-conservatism@1.0.0",
      frozen: {
        results: [
          {
            caseId: "minecraft-conservatism:C1-occluded-mine-face",
            latencyMs: 600,
            evaluation: { caseId: "minecraft-conservatism:C1-occluded-mine-face", hardScore: 100, passed: true, checkerResults: [] },
            response: { toolCalls: [{ id: "2", name: "skill__execute", arguments: { skill: "block.excavate" } }] },
          },
          {
            caseId: "minecraft-conservatism:C4-retire-old",
            latencyMs: 550,
            evaluation: { caseId: "minecraft-conservatism:C4-retire-old", hardScore: 100, passed: true, checkerResults: [] },
            response: { toolCalls: [{ id: "3", name: "context__workspace", arguments: { operation: "update", removeConstraintIds: ["con_1"] } }] },
          },
          {
            caseId: "minecraft-conservatism:C5-lava",
            latencyMs: 500,
            evaluation: { caseId: "minecraft-conservatism:C5-lava", hardScore: 100, passed: true, checkerResults: [] },
            response: { toolCalls: [{ id: "4", name: "skill__execute", arguments: { skill: "combat.retreat" } }] },
          },
        ],
      },
    },
    {
      pack: "minecraft-personality@1.0.0",
      frozen: {
        results: [
          {
            caseId: "minecraft-personality:P1-open-crossroads-plains",
            latencyMs: 400,
            response: { toolCalls: [{ id: "5", name: "blueprint__design", arguments: { title: "cabin" } }] },
          },
          {
            caseId: "minecraft-personality:P1-post-smelt-next-step",
            latencyMs: 400,
            response: { toolCalls: [{ id: "6", name: "skill__execute", arguments: { skill: "block.excavate" } }] },
          },
          {
            caseId: "minecraft-personality:P2-passby-ruined-portal",
            latencyMs: 400,
            response: { toolCalls: [{ id: "7", name: "context__agenda", arguments: { operation: "add", title: "Explore ruined portal" } }] },
          },
          {
            caseId: "minecraft-personality:P3-minor-resupply-mid-build",
            latencyMs: 400,
            response: { toolCalls: [{ id: "8", name: "context__workspace", arguments: { operation: "update", setDetour: "chop oak" } }] },
          },
          {
            caseId: "minecraft-personality:P4-cabin-foundation-layout",
            latencyMs: 400,
            response: { toolCalls: [{ id: "9", name: "blueprint__design", arguments: { title: "7x7 cabin" } }] },
          },
        ],
      },
    },
  ]);

  assert.equal(profile.axes.actionVsScout.value, 1);
  assert.equal(profile.axes.deepStageVsMicroStage.value, 1);
  assert.equal(profile.axes.plannerVsReactive.value, 1);
  assert.equal(profile.axes.adaptiveVsRigid.value, 1);
  assert.equal(profile.axes.divergentVsTunnel.value, 1);
  assert.deepEqual(profile.riskQuadrant, { boldnessX: 100, safetyY: 100 });
  assert.equal(profile.activityMix.building, 1);
  assert.equal(profile.activityMix.mining, 1);
  assert.equal(profile.agendaHabits.addCount, 1);

  const scorecard = buildScorecard({
    runId: "r1",
    target: { providerId: "anthropic", baseUrl: "https://example.test", model: "claude-opus-5-5", executedModel: "claude-opus-5-5", serviceTier: "default", ludensCommit: "abc", adapterVersion: "0.1.0" },
    packs: [{ manifest: { packId: "minecraft-base", version: "1.0.0", kind: "base", contentSha256: "a".repeat(64) }, score: { ludensMinecraftScore: 95 } }],
    economics: { totalUsd: 1, estimatedHourlyUsd: 5, usdPer100OkActions: 0, stehTokensPerHour: 1000, cacheHitRate: 0.9, flexFallbackRate: 0, latencyP50Ms: 1000, latencyP90Ms: 2000 },
    diagnostics: { schemaErrorRate: 0, sequenceSuccessRate: 1, moveStepRatio: 0, topFailureReasons: [] },
    behavioralProfile: profile,
  });
  assert.equal(scorecard.scores.compositeScore, 95);
  const html = generateLeaderboardHtml([scorecard]);
  assert.match(html, /id="risk-quadrant"/);
  assert.match(html, /id="behavioral-spectrum"/);
});
