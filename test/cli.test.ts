import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { selectDiscriminativeCases } from "../scripts/calibrate-discriminative.ts";
import { runCli } from "../src/cli.ts";
import type { ReplaySlice, Scorecard } from "../src/eval-core/types.ts";

function capture() {
  const output: string[] = [];
  const errors: string[] = [];
  return { output, errors, stdout: (line: string) => output.push(line), stderr: (line: string) => errors.push(line), env: {} };
}

async function makeSyntheticPack(t: TestContext) {
  const root = await mkdtemp(resolve(".benchmark-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "llm-traces");
  const packRoot = join(root, "packs");
  const out = join(packRoot, "minecraft-fixture");
  for (const index of [0, 1, 2]) {
    const folder = join(source, "call-" + index);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "meta.json"), JSON.stringify({ atMs: 1000 * (index + 1) }));
    await writeFile(join(folder, "input.json"), JSON.stringify({
      requestId: "fixture-request", metadata: { sessionId: "fixture-session", runAnchor: index ? "second" : "first" },
      messages: [
        { role: "system", content: "Use the available tool when asked." },
        ...(index < 2 ? [] : [{ role: "user", content: "[history compaction] The earlier inspection remains incomplete." }]),
        { role: "user", content: "Inspect the stone wall around the origin." },
      ],
      tools: [{
        name: "world.inspect_box", description: "Inspect the area", parameters: { type: "object", properties: {} },
      }],
    }));
    await writeFile(join(folder, "output.json"), "{}");
  }
  const io = capture();
  assert.equal(await runCli(["mine-cases", "--pack-id", "minecraft-fixture", "--sources", source,
    "--out", out, "--count", "1", "--replay-length", "3"], io), 0, io.errors.join("\n"));
  return { root, out, packRoot };
}

test("the bundled pack lists all four tracks and verifies its content hash", async () => {
  const io = capture();
  assert.equal(await runCli(["list-packs"], io), 0, io.errors.join("\n"));
  assert.match(io.output.join("\n"), /minecraft-base@1\.0\.0.*60 frozen.*2 replay.*6 sandbox.*1 endurance/);
  io.output.length = 0;
  assert.equal(await runCli(["verify-pack", "--packs", "minecraft-base"], io), 0, io.errors.join("\n"));
  assert.match(io.output.join("\n"), /[a-f0-9]{64}/);
});

test("mining records consecutive replay events, strips runtime IDs and detects tampering", async t => {
  const { out, packRoot } = await makeSyntheticPack(t);
  const replayPath = join(out, "track-a-replay", "replay-source-1-1.json");
  const contents = await readFile(replayPath, "utf8");
  assert.doesNotMatch(contents, /fixture-(?:request|session)/);
  const replay: ReplaySlice = JSON.parse(contents);
  assert.equal(replay.requests.length, 3);
  assert.deepEqual(replay.events, [
    { callIndex: 1, kind: "epoch-rotation" }, { callIndex: 2, kind: "history-compaction" },
  ]);
  const io = capture();
  const args = ["verify-pack", "--packs", "minecraft-fixture", "--pack-dir", packRoot];
  assert.equal(await runCli(args, io), 0, io.errors.join("\n"));
  await writeFile(replayPath, contents + "\n");
  assert.equal(await runCli(args, io), 1);
  assert.match(io.errors.join("\n"), /contentSha256 mismatch/);
});

test("calibration filters trivial and broken cases, ranks spread and balances supplied categories", () => {
  const scores = {
    modelA: { trivial: 100, broken: 0, first: 20, next: 40, other: 55, incomplete: 5 },
    modelB: { trivial: 99, broken: 1, first: 90, next: 80, other: 65 },
  };
  const stats = [
    { caseId: "first", spread: 70, mean: 55 },
    { caseId: "next", spread: 40, mean: 60 },
    { caseId: "other", spread: 10, mean: 60 },
  ];
  assert.deepEqual(selectDiscriminativeCases(scores, 2), { selectedIds: ["first", "next"], stats });
  assert.deepEqual(selectDiscriminativeCases(scores, 2, { first: "A1", next: "A1", other: "A2" }),
    { selectedIds: ["first", "other"], stats });
});

test("runs a mined pack against mocked Responses and reports the scorecard", async t => {
  const { root, packRoot } = await makeSyntheticPack(t);
  const io = capture();
  const runs = join(root, "runs");
  const cacheKeys: (string | undefined)[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    assert.equal(String(url), "http://benchmark.test/v1/responses");
    assert.equal(init?.method, "POST");
    assert.equal(typeof init?.body, "string");
    const body: { model: string; prompt_cache_key?: string } = JSON.parse(String(init?.body));
    assert.equal(body.model, "fixture-model");
    cacheKeys.push(body.prompt_cache_key);
    return Response.json({
      model: "fixture-model-revision",
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "The area needs to be inspected." }] }],
      usage: { input_tokens: 100, output_tokens: 20, input_tokens_details: { cached_tokens: 30 } },
    });
  };
  const pricing = join(root, "pricing.json");
  await writeFile(pricing, JSON.stringify({
    schemaVersion: "1.0.0", updatedAt: "2026-11-29", currency: "USD", unit: "per_1m_tokens",
    models: { "fixture-model": { standard: { input: 1, cacheRead: 0.1, cacheWrite: 1, output: 2 } } },
  }));
  assert.equal(await runCli(["run", "--packs", "minecraft-fixture", "--pack-dir", packRoot, "--suite", "track-a,track-a-replay",
    "--provider", "fixture", "--model", "fixture-model", "--base-url", "http://benchmark.test/v1", "--api-mode", "responses",
    "--pricing", pricing, "--out", runs], { ...io, fetchImpl }), 0, io.errors.join("\n"));
  assert.equal(cacheKeys.length, 4);
  assert.equal(cacheKeys[0], undefined);
  assert.ok(cacheKeys[1]);
  assert.deepEqual(cacheKeys.slice(1), Array(3).fill(cacheKeys[1]));

  assert.equal(io.output.length, 1);
  const runDir = io.output[0]!;
  const scorecard: Scorecard = JSON.parse(await readFile(join(runDir, "scorecard.json"), "utf8"));
  assert.equal(scorecard.target.executedModel, "fixture-model-revision");
  assert.equal(scorecard.scores.byPack["minecraft-fixture@1.0.0"]?.trackA?.cases, 1);
  assert.equal(scorecard.economics.cacheHitRate, 0.3);
  assert.ok(Math.abs(scorecard.economics.totalUsd - 0.000452) < 1e-10);
  assert.ok(Number.isFinite(scorecard.diagnostics.schemaErrorRate));
  assert.match(await readFile(join(runDir, "details.json"), "utf8"), /"sliceId": "replay-source-1-1"/);

  const html = join(root, "leaderboard.html");
  assert.equal(await runCli(["report", "--runs", runs, "--pack", "minecraft-fixture@1.0.0", "--title", "Fixture benchmark",
    "--out", html], io), 0, io.errors.join("\n"));
  const report = await readFile(html, "utf8");
  assert.match(report, /<!doctype html>/i);
  assert.match(report, /<title>Fixture benchmark<\/title>/);
  assert.match(report, /fixture-model/);
});
