import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { generateLeaderboardHtml, loadScorecardsFromDir, writeLeaderboardReport } from "../../src/eval-core/report.ts";
import type { Scorecard } from "../../src/eval-core/types.ts";

const packKey = "minecraft-base@1.0.0";

function scorecard(runId: string, model: string, cost: number, score: number, includePack = true): Scorecard {
  return {
    schemaVersion: "1.0.0", runId, packsExecuted: [],
    target: { model, executedModel: model, providerId: "provider", baseUrl: "https://example.test/v1", serviceTier: "flex", ludensCommit: "head", adapterVersion: "1" },
    scores: { compositeScore: score - 10, byPack: includePack ? { [packKey]: {
      ludensMinecraftScore: score,
      dimensions: { taskCompletion: 90, executionReliability: 80, recoveryAntiLoop: 70, epistemicDiscipline: 60, responsiveness: 50 },
    } } : {} },
    economics: { estimatedHourlyUsd: cost, cacheHitRate: 0.925, latencyP50Ms: 123, latencyP90Ms: 456, stehTokensPerHour: 1000, usdPer100OkActions: 0.2, totalUsd: 1, flexFallbackRate: 0 },
    diagnostics: { schemaErrorRate: 0, sequenceSuccessRate: 0, moveStepRatio: 0, topFailureReasons: [{ reason: "<svg onload=alert(1)>", count: 2 }] },
  };
}

test("leaderboard loads nested scorecards, filters a pack, and safely renders Pareto and radar charts", async t => {
  const runsDir = await mkdtemp(join(import.meta.dirname, "runs-"));
  t.after(() => rm(runsDir, { recursive: true, force: true }));
  const cards = [
    scorecard("one", "</title><script>alert(1)</script>", 1, 80),
    scorecard("two", "top", 2, 85),
    scorecard("three", "dominated", 3, 60),
    scorecard("four", "other pack", 4, 99, false),
  ];
  for (const card of cards) {
    const directory = join(runsDir, "nested", card.runId);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "scorecard.json"), JSON.stringify(card));
  }
  await writeFile(join(runsDir, "ignore.json"), "invalid");
  assert.deepEqual((await loadScorecardsFromDir(runsDir)).map(card => card.runId).sort(), ["four", "one", "three", "two"]);

  const outPath = join(runsDir, "reports", "leaderboard.html");
  const options = { packKey, title: "<Benchmark & \"board\">" };
  assert.deepEqual(await writeLeaderboardReport(runsDir, outPath, options), { count: 3, outPath });
  const html = await readFile(outPath, "utf8");
  assert.equal(html, generateLeaderboardHtml(cards, options));
  assert.match(html, /<svg[^>]+id="pareto"/);
  assert.match(html, /<polyline[^>]+class="frontier"/);
  assert.match(html, /<svg[^>]+id="radar"/);
  assert.match(html, /Pareto optimal/);
  assert.match(html, /Dominated/);
  assert.match(html, /85\.0/);
  assert.match(html, /92\.5%/);
  assert.match(html, /&lt;Benchmark &amp; &quot;board&quot;&gt;/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /&lt;svg onload=alert\(1\)&gt;/);
  assert.doesNotMatch(html, /<script|<svg onload|other pack/);
  const composite = generateLeaderboardHtml(cards);
  assert.match(composite, /other pack/);
  assert.match(composite, /89\.0/);
});

test("leaderboard handles missing dimensions, unmatched packs, and an unsupported scorecard schema", async t => {
  const card = scorecard("other", "other", 0, 60, false);
  const noDimensions = generateLeaderboardHtml([{
    ...card,
    diagnostics: { ...card.diagnostics, topFailureReasons: [] },
  }]);
  assert.match(noDimensions, /id="pareto"/);
  assert.match(noDimensions, /No failures recorded/);
  assert.doesNotMatch(noDimensions, /id="radar"/);
  assert.match(generateLeaderboardHtml([card], { packKey: "<other>" }), /&lt;other&gt;.*No matching scorecards/s);

  const runsDir = await mkdtemp(join(import.meta.dirname, "runs-"));
  t.after(() => rm(runsDir, { recursive: true, force: true }));
  assert.deepEqual(await loadScorecardsFromDir(runsDir), []);
  await writeFile(join(runsDir, "scorecard.json"), JSON.stringify({ schemaVersion: "2.0.0" }));
  await assert.rejects(loadScorecardsFromDir(runsDir), /Unsupported scorecard schema.*scorecard\.json/);
});
