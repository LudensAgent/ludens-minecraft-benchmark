import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { computePackContentHash, discoverPacks, loadPack, loadSelectedPacks } from "../../src/eval-core/pack-loader.ts";
import type { BenchmarkPackManifest } from "../../src/eval-core/types.ts";

const baseManifest = {
  schemaVersion: "1.0.0",
  packId: "minecraft-test",
  version: "1.0.0",
  kind: "base",
  game: "minecraft",
  description: "Fixture pack",
  tracks: { frozenCasesDir: "frozen" },
} satisfies Omit<BenchmarkPackManifest, "contentSha256">;

const tempPrefix = fileURLToPath(new URL("../../.pack-test-", import.meta.url));

test("loads JSON in path order and detects modified non-JSON track files", async t => {
  const root = await mkdtemp(tempPrefix);
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "frozen"));
  await writeFile(join(root, "frozen", "z.json"), '{"id":"last"}');
  await writeFile(join(root, "frozen", "a.json"), '{"id":"first"}');
  const asset = join(root, "frozen", "asset.dat");
  await writeFile(asset, "original");
  const contentSha256 = await computePackContentHash(root, baseManifest);
  await writeFile(join(root, "pack.json"), JSON.stringify({ ...baseManifest, contentSha256 }));

  const pack = await loadPack(root);
  assert.deepEqual(pack.frozenCases.map(item => item.id), ["first", "last"]);
  assert.deepEqual(pack.replaySlices, []);
  await writeFile(join(root, "untracked.txt"), "ignored");
  assert.equal(await computePackContentHash(root, baseManifest), contentSha256);
  await writeFile(asset, "changed");
  await assert.rejects(loadPack(root), /contentSha256 mismatch/);
  assert.equal((await loadPack(root, { verifyHash: false })).frozenCases.length, 2);
});


test("discovers external packs and preserves explicit selection order", async t => {
  const root = await mkdtemp(tempPrefix);
  t.after(() => rm(root, { recursive: true, force: true }));
  const old = join(root, "v1");
  const newer = join(root, "v2");
  const holdout = join(root, "external");
  const emptyHash = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
  await Promise.all([old, newer, holdout, join(root, "ignored")].map(path => mkdir(path)));
  await Promise.all([
    writeFile(join(old, "pack.json"), JSON.stringify({ ...baseManifest, tracks: {}, contentSha256: emptyHash })),
    writeFile(join(newer, "pack.json"), JSON.stringify({ ...baseManifest, version: "2.0.0-preview.1+asset", tracks: {}, contentSha256: emptyHash })),
    writeFile(join(holdout, "pack.json"), JSON.stringify({ ...baseManifest, packId: "minecraft-holdout", kind: "holdout", tracks: {}, contentSha256: emptyHash })),
  ]);
  const headers = await discoverPacks([root, root, join(root, "absent")]);
  assert.equal(headers.filter(header => [old, newer, holdout].includes(header.packDir)).length, 3);
  const selectors = ["minecraft-test@2.0.0-preview.1+asset", "minecraft-holdout"];
  assert.deepEqual((await loadSelectedPacks(selectors, [root])).map(({ manifest }) => `${manifest.packId}@${manifest.version}`),
    ["minecraft-test@2.0.0-preview.1+asset", "minecraft-holdout@1.0.0"]);
  await assert.rejects(loadSelectedPacks(["minecraft-test"], [root]), /Ambiguous benchmark pack selector/);
  await assert.rejects(loadSelectedPacks(["minecraft-holdout", "minecraft-holdout@1.0.0"], [root]), /Duplicate benchmark pack selection/);
  await assert.rejects(loadSelectedPacks(["missing"], [root]), /Benchmark pack not found/);
  assert.deepEqual(await loadSelectedPacks([], [root]), []);
  await writeFile(join(newer, "pack.json"), JSON.stringify({ ...baseManifest, tracks: {}, contentSha256: emptyHash }));
  await assert.rejects(loadSelectedPacks(["minecraft-test@1.0.0"], [root]), /Ambiguous benchmark pack selector/);
  await assert.rejects(discoverPacks([join(old, "pack.json")]), { code: "ENOTDIR" });
  await writeFile(join(newer, "pack.json"), "null");
  await assert.rejects(discoverPacks([root]), /Expected a manifest object/);
});

test("explicit pack search directories are isolated from the default packs directory", async t => {
  const root = await mkdtemp(tempPrefix);
  const originalCwd = process.cwd();
  t.after(async () => {
    process.chdir(originalCwd);
    await rm(root, { recursive: true, force: true });
  });
  const packDir = join(root, "packs", baseManifest.packId);
  const externalRoot = join(root, "external");
  await mkdir(packDir, { recursive: true });
  await mkdir(externalRoot);
  const contentSha256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
  await writeFile(join(packDir, "pack.json"), JSON.stringify({ ...baseManifest, tracks: {}, contentSha256 }));
  process.chdir(root);

  assert.deepEqual(await discoverPacks([externalRoot]), []);
  await assert.rejects(loadSelectedPacks([baseManifest.packId], [externalRoot]), /Benchmark pack not found/);
  assert.deepEqual((await discoverPacks()).map(({ manifest }) => manifest.packId), [baseManifest.packId]);
  assert.deepEqual(await discoverPacks([]), await discoverPacks());
  assert.deepEqual((await loadSelectedPacks([baseManifest.packId])).map(({ manifest }) => manifest.packId), [baseManifest.packId]);
  assert.deepEqual(await loadSelectedPacks([baseManifest.packId], []), await loadSelectedPacks([baseManifest.packId]));
});

test("loads all declared tracks and includes nested files in the pack hash", async t => {
  const root = await mkdtemp(tempPrefix);
  t.after(() => rm(root, { recursive: true, force: true }));
  const manifest = { ...baseManifest, tracks: {
    frozenCasesDir: "frozen", replaySlicesDir: "replay", sandboxScenariosDir: "scenario", enduranceConfigsDir: "endurance",
  } };
  for (const [dir, data] of [
    ["frozen", { id: "frozen-case" }], ["replay", { id: "replay-slice", requests: [] }],
    ["scenario", { id: "scenario", milestones: [] }], ["endurance", { id: "endurance", seed: "1", durationMinutes: 60 }],
  ] as const) {
    await mkdir(join(root, dir, "nested"), { recursive: true });
    await writeFile(join(root, dir, "nested", "item.json"), JSON.stringify(data));
  }
  const contentSha256 = await computePackContentHash(root, manifest);
  await writeFile(join(root, "pack.json"), JSON.stringify({ ...manifest, contentSha256 }));
  const pack = await loadPack(root);
  assert.deepEqual([pack.frozenCases[0]?.id, pack.replaySlices[0]?.id, pack.sandboxScenarios[0]?.id, pack.enduranceConfigs[0]?.id],
    ["frozen-case", "replay-slice", "scenario", "endurance"]);
  assert.equal(await computePackContentHash(root, { ...manifest, description: "updated" }), contentSha256);
  await writeFile(join(root, "replay", "nested", "item.json"), "{invalid");
  await assert.rejects(loadPack(root, { verifyHash: false }), /Invalid JSON in .*item.json/);
  await writeFile(join(root, "replay", "nested", "item.json"), "null");
  await assert.rejects(loadPack(root, { verifyHash: false }), /Expected a track item with an id/);
});

test("rejects invalid manifests even when hash verification is disabled", async t => {
  const root = await mkdtemp(tempPrefix);
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [key, value] of [
    ["schemaVersion", "2.0.0"], ["packId", " "], ["kind", "unexpected"], ["version", "01.0.0"],
    ["version", "1.0.0-01"], ["version", "1.0.0\n"], ["game", null], ["tracks", []],
    ["tracks", { unknownDir: "stuff" }], ["contentSha256", "bad"], ["compatibility", { minAdapter: 5 }],
    ["scoringWeights", { responsiveness: -1 }],
  ] as const) {
    await writeFile(join(root, "pack.json"), JSON.stringify({ ...baseManifest, contentSha256: "0".repeat(64), [key]: value }));
    await assert.rejects(loadPack(root, { verifyHash: false }), new RegExp(`Invalid manifest field "${key}"`));
  }
  await assert.rejects(computePackContentHash(root, { ...baseManifest, tracks: { frozenCasesDir: ".." } }), /escapes pack directory/);
  await assert.rejects(computePackContentHash(root, { ...baseManifest, tracks: { frozenCasesDir: root } }), /must be relative/);
});
