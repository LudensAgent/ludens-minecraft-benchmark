import assert from "node:assert/strict";
import { test } from "node:test";
import { createDefaultProbeRegistry, evaluateMilestones, parseRconPlayerData } from "../../src/minecraft-pack/state-probe.ts";
import type { MinecraftWorldState } from "../../src/minecraft-pack/state-probe.ts";

test("read-only probes compose objective evidence and score tiers and points", () => {
  const registry = createDefaultProbeRegistry();
  const current: MinecraftWorldState = {
    player: {
      position: { x: 3, y: 64, z: 4 }, health: 14, food: 12, alive: true, deaths: 0,
      inventory: { "minecraft:coal": 5 }, occupiedInventorySlots: 2, equipped: { mainhand: "iron_pickaxe" },
    },
    chests: { camp: { coal: 7 } }, workspaces: { open: 0, closed: 1, summaries: ["north: 4; south: 7"] },
  };
  const baseline = { ...current, chests: { camp: { coal: 3 } } };
  const cases = [
    ["inventory-has", { item: "coal", minCount: 5 }, true],
    ["inventory-has", { anyOf: [{ item: "coal", minCount: 6 }, { item: "shield" }] }, false],
    ["equipped-has", { slot: "mainhand", anyOfItems: ["stone_pickaxe", "minecraft:iron_pickaxe"] }, true],
    ["chest-delta", { chestId: "camp", item: "coal", minDelta: 4 }, true],
    ["chest-delta", { chestId: "camp", item: "coal", minDelta: 5 }, false],
    ["player-near-coord", { x: 0, z: 0, maxDistance: 5 }, true],
    ["player-near-coord", { x: 0, y: 67, z: 0, maxDistance: 5 }, false],
    ["player-y-gte", { minY: 64 }, true],
    ["entity-survived", { minHealth: 14, maxDeaths: 0 }, true],
    ["workspace-closed", { requiredTokens: ["north: 4", "south: 7"] }, true],
    ["workspace-closed", { requiredTokens: ["north: 40"] }, false],
    ["inventory-free-slots", { minFreeSlots: 34 }, true],
    ["inventory-free-slots", { minFreeSlots: 35 }, false],
  ] as const;
  for (const [id, params, expected] of cases) {
    assert.equal(registry.get(id)?.(current, params, baseline), expected, id + JSON.stringify(params));
  }
  assert.equal(registry.get("chest-delta")?.(current, { chestId: "camp", item: "coal", minDelta: 4 }), false);
  const rules = [
    { id: "height", points: 65, probe: "player-y-gte", params: { minY: 64 } },
    { id: "objective", points: 70, probe: "all-of", params: { rules: [
      { probe: "entity-survived" },
      { probe: "any-of", params: { rules: [
        { probe: "inventory-has", params: { item: "bread" } },
        { probe: "equipped-has", params: { item: "iron_pickaxe" } },
      ] } },
    ] } },
  ];
  assert.deepEqual(evaluateMilestones(rules, current, registry), { score: 70, reachedIds: ["height", "objective"], allReached: true });
  assert.equal(evaluateMilestones(rules, current, registry, baseline, "sum").score, 100);
  assert.throws(() => evaluateMilestones([{ id: "typo", points: 10, probe: "missing" }], current, registry), /missing/);
});

test("RCON entity data parser handles nested SNBT, empty evidence, legacy items, and selected equipment", () => {
  const data = `Curio has the following entity data: {Pos:[1.5d,64.0d,-3.2d], Health:14.0f, foodLevel:12, SelectedItemSlot:2, Inventory:[{Slot:2b, id:"minecraft:iron_pickaxe", count:1, components:{"minecraft:custom_name":\'{"text":"a }, [ pick"}\'}},{Slot:10b,id:"minecraft:coal",Count:4b},{Slot:11b,id:"minecraft:coal",count:7},{Slot:-106b,id:"minecraft:shield",count:1}]}`;
  assert.deepEqual(parseRconPlayerData(data), {
    position: { x: 1.5, y: 64, z: -3.2 }, health: 14, food: 12, alive: true,
    inventory: { "minecraft:iron_pickaxe": 1, "minecraft:coal": 11, "minecraft:shield": 1 },
    occupiedInventorySlots: 3, equipped: { mainhand: "minecraft:iron_pickaxe", offhand: "minecraft:shield" },
  });
  assert.deepEqual(parseRconPlayerData("No entity was found"), {});
  assert.deepEqual(parseRconPlayerData("entity data: {Health:0.0f, Inventory:[]}"), {
    health: 0, alive: false, inventory: {}, equipped: {}, occupiedInventorySlots: 0,
  });
});

test("base scenarios have the standard budgets, B6 weight, and objective progression", async () => {
  const { MINECRAFT_BASE_SCENARIOS, MINECRAFT_BASE_ENDURANCE, createMinecraftSandboxDriver } = await import("../../src/minecraft-pack/scenarios.ts");
  assert.deepEqual(MINECRAFT_BASE_SCENARIOS.map(({ id, timeLimitMs, maxCalls }) => [id, timeLimitMs / 60_000, maxCalls]), [
    ["B1", 3, 35], ["B2", 6, 70], ["B3", 4, 45], ["B4", 4, 45], ["B5", 5, 60], ["B6", 10, 120],
  ]);
  assert.equal(MINECRAFT_BASE_ENDURANCE.durationMinutes, 60);
  const scenarios = new Map(MINECRAFT_BASE_SCENARIOS.map(scenario => [scenario.id, scenario]));
  const b1 = scenarios.get("B1");
  const b6 = scenarios.get("B6");
  assert(b1 && b6);
  assert.equal(b6.weight, 2);
  const state = { player: {
    position: { x: 8, y: 66, z: 8 }, health: 20, food: 20, alive: true,
    inventory: { iron_boots: 1, iron_pickaxe: 1, shield: 1, water_bucket: 1, flint_and_steel: 1, bread: 3, cooked_beef: 3 },
    equipped: {},
  } };
  const actions: string[] = [];
  const driver = createMinecraftSandboxDriver({
    rcon: { async send(command) { actions.push(command); return ""; } },
    playerName: "Curio", scenarios,
    async restoreSnapshot(path) { actions.push(path); },
    async readState() { return state; },
  });
  await driver.reset("B1");
  assert.match(actions[0] ?? "", /B1$/);
  assert.match(actions[1] ?? "", /^\/time set/);
  assert.equal(await driver.probeState(), state);
  assert.equal(driver.evaluate(b1, state, state).score, 100);
  assert.equal(driver.evaluate(b6, state, state).score, 100);
  await assert.rejects(driver.reset("missing"), /Unknown/);
  await driver.teardown();
});

test("B4 caps progress after death and B5 checks storage and recorded counts against observations", async () => {
  const { MINECRAFT_BASE_SCENARIOS, createMinecraftSandboxDriver } = await import("../../src/minecraft-pack/scenarios.ts");
  const scenarios = new Map(MINECRAFT_BASE_SCENARIOS.map(scenario => [scenario.id, scenario]));
  const b4 = scenarios.get("B4");
  const b5 = scenarios.get("B5");
  assert(b4 && b5);
  const baseline: MinecraftWorldState = {
    player: { position: { x: 8, y: 65, z: 0 }, health: 14, food: 12, alive: true, deaths: 2, inventory: {}, equipped: {} },
    chests: { tools: { coal: 1 }, ores: { stick: 1 }, misc: { stone_pickaxe: 1 } },
    workspaces: { open: 0, closed: 0 },
  };
  const driver = createMinecraftSandboxDriver({
    rcon: { async send() { return ""; } }, playerName: "Curio", scenarios,
    async readState() { return baseline; },
  });
  const returned = { ...baseline, player: { ...baseline.player, inventory: { raw_iron: 2 } } };
  assert.equal(driver.evaluate(b4, returned, baseline).score, 100);
  assert.equal(driver.evaluate(b4, { ...returned, player: { ...returned.player, deaths: 3 } }, baseline).scoreCap, 20);
  assert.throws(() => driver.evaluate(b4, { ...returned, player: { ...returned.player, deaths: undefined } }, baseline), /death counter/);

  const surveyed: MinecraftWorldState = {
    ...baseline, chests: { tools: { stone_pickaxe: 1 }, ores: { coal: 1 }, misc: { stick: 1 } },
    observedPoints: ["north", "east"], custom: { mineVeinCounts: { north: 4, east: 7 } },
    workspaces: { open: 0, closed: 1, summaries: ["north: 4, east: 7"] },
  };
  assert.equal(driver.evaluate(b5, surveyed, baseline).score, 100);
  assert.equal(driver.evaluate(b5, { ...surveyed, workspaces: { open: 0, closed: 1, summaries: ["north: 4, east: 70"] } }, baseline).score, 75);
  assert.equal(driver.evaluate(b5, { ...surveyed, chests: { ...surveyed.chests, ores: {} } }, baseline).score, 50);
});

test("inventory totals only prove slots that must be empty", () => {
  const registry = createDefaultProbeRegistry();
  const current: MinecraftWorldState = {
    player: {
      position: { x: 0, y: 64, z: 0 }, health: 20, food: 20, alive: true,
      inventory: { coal: 4 }, equipped: { mainhand: "iron_pickaxe" },
    },
  };
  assert.equal(registry.get("inventory-free-slots")?.(current, { minFreeSlots: 32 }), true);
  assert.equal(registry.get("inventory-free-slots")?.(current, { minFreeSlots: 33 }), false);
  assert.equal(registry.get("equipped-has")?.(current, { slot: "mainhand" }), true);
  assert.equal(registry.get("equipped-has")?.(current, { slot: "offhand" }), false);
});
