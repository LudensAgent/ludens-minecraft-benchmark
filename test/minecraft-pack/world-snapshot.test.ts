import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { join, parse } from "node:path";
import { test } from "node:test";
import { applyScenarioSetup, buildScenarioSetupCommands, restoreWorldSnapshot } from "../../src/minecraft-pack/world-snapshot.ts";

test("world reset replaces the target and rejects aliases and nested paths", async t => {
  const directory = await mkdtemp(join(process.cwd(), ".snapshot-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const snapshot = join(directory, "snapshot");
  const world = join(directory, "world");
  await mkdir(snapshot);
  await mkdir(world);
  await writeFile(join(snapshot, "level.dat"), "original");
  await writeFile(join(world, "stale.dat"), "stale");
  await assert.rejects(restoreWorldSnapshot(snapshot, snapshot), /overlap/i);
  await assert.rejects(restoreWorldSnapshot(snapshot, join(snapshot, "inside")), /overlap/i);
  await assert.rejects(restoreWorldSnapshot(join(directory, "missing"), world), /ENOENT/);
  assert.deepEqual(await readdir(world), ["stale.dat"]);
  await restoreWorldSnapshot(snapshot, world);
  assert.deepEqual(await readdir(world), ["level.dat"]);
  assert.equal(await readFile(join(world, "level.dat"), "utf8"), "original");
});

test("setup sends deterministic commands in order and stops on rejection", async () => {
  const setup = {
    timeTicks: 1000, position: { x: 1, y: 64, z: 2 }, inventory: [{ item: "minecraft:bread", count: 4 }],
  };
  const commands = [
    "/time set 1000", "/weather clear 999999", "/gamerule doWeatherCycle false",
    "/clear Curio", "/give Curio minecraft:bread 4", "/tp Curio 1 64 2 0 0", "/effect clear Curio",
  ];
  assert.deepEqual(buildScenarioSetupCommands(setup, "Curio"), commands);
  const seen: string[] = [];
  await applyScenarioSetup({ async send(command) { seen.push(command); return ""; } }, setup, "Curio");
  assert.deepEqual(seen, commands);
  await assert.rejects(applyScenarioSetup({ async send() { return "No player was found"; } }, setup, "Curio"), /No player/);
  assert.throws(() => buildScenarioSetupCommands(setup, "@a"), /player/i);
});

test("restore refuses root and symlink targets and stages before removing an old world", async t => {
  const directory = await mkdtemp(join(process.cwd(), ".snapshot-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const snapshot = join(directory, "snapshot");
  const world = join(directory, "world");
  const alias = join(directory, "alias");
  await mkdir(snapshot);
  await mkdir(world);
  await writeFile(join(world, "old"), "safely backed up");
  await symlink(snapshot, alias, "junction");
  await assert.rejects(restoreWorldSnapshot(snapshot, parse(directory).root), /non-root/);
  await assert.rejects(restoreWorldSnapshot(snapshot, alias), /regular directory/);
  await assert.rejects(restoreWorldSnapshot(snapshot, join(alias, "child")), /overlap/);
  const unsafe = join(snapshot, "alias");
  await symlink(world, unsafe, "junction");
  await assert.rejects(restoreWorldSnapshot(snapshot, world), /Unsupported world snapshot entry/);
  assert.deepEqual(await readdir(world), ["old"]);
  await rm(unsafe);
  await writeFile(join(snapshot, "level.dat"), "fresh");
  const absent = join(directory, "missing", "child", "world");
  await restoreWorldSnapshot(snapshot, absent);
  assert.deepEqual(await readdir(absent), ["level.dat"]);
});

test("slot, durability, daylight and optional vitals are part of reset", () => {
  const setup = {
    timeTicks: 12000, position: { x: 0, y: 64, z: 0, yaw: 90, pitch: 12 },
    inventory: [{ item: "iron_pickaxe", count: 1, slot: 34, damage: 248 }], health: 14, food: 12, dayCycle: false,
  };
  const commands = buildScenarioSetupCommands(setup, "Curio");
  assert(commands.includes("/gamerule doDaylightCycle false"));
  assert(commands.includes("/item replace entity Curio inventory.25 with iron_pickaxe[minecraft:damage=248] 1"));
  assert(commands.includes("/tp Curio 0 64 0 90 12"));
  assert.equal(commands.at(-1), '/function ludens_benchmark:reset_vitals {player:"Curio",health:14,food:12}');
  assert.equal(buildScenarioSetupCommands({ ...setup, vitalsFromSnapshot: true }, "Curio").at(-1), "/effect clear Curio");
  assert.throws(() => buildScenarioSetupCommands({ ...setup, timeTicks: -1 }, "Curio"), /spawn or time/);
  assert.throws(() => buildScenarioSetupCommands({ ...setup, food: 21 }, "Curio"), /health or food/);
  assert.throws(() => buildScenarioSetupCommands({ ...setup, inventory: [{ item: "bread", count: -1 }] }, "Curio"), /starting item/);
});
