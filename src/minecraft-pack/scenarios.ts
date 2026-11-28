import type { LiveMilestoneEvaluator } from "../eval-core/live-runner.ts";
import type { EnduranceConfig, MilestoneRule, SandboxDriver, SandboxScenarioDefinition } from "../eval-core/types.ts";
import type { RconCommandSender } from "./rcon-client.ts";
import { createDefaultProbeRegistry, evaluateMilestones } from "./state-probe.ts";
import type { MinecraftWorldState } from "./state-probe.ts";
import { applyScenarioSetup } from "./world-snapshot.ts";
import type { MinecraftScenarioResetSpec } from "./world-snapshot.ts";

export interface MinecraftSandboxScenarioSpec extends SandboxScenarioDefinition {
  readonly resetSpec: MinecraftScenarioResetSpec;
  readonly scoringMode?: "max" | "sum";
  readonly deathScoreCap?: number;
}

const caveCamp = { x: 8, y: 66, z: 8 };
const threatCamp = { x: 8, y: 65, z: 0 };
const minePoints = ["north", "east"] as const;
const chestIds = ["tools", "ores", "misc"] as const;
const gear = ["iron_sword", "shield"];
const armor = ["iron_chestplate", "iron_boots"];

function rule(probe: string, params?: MilestoneRule["params"]) {
  return { probe, params };
}
function milestone(id: string, points: number, evidence: ReturnType<typeof rule>): MilestoneRule {
  return { id, points, ...evidence };
}
function inventory(...items: string[]) {
  return rule("inventory-has", { anyOf: items.map(item => ({ item })) });
}
function possessed(...items: string[]) {
  return rule("any-of", { rules: [inventory(...items), rule("equipped-has", { anyOfItems: items })] });
}
function all(...rules: ReturnType<typeof rule>[]) {
  return rule("all-of", { rules });
}
function setup(id: string, y: number, inventory: MinecraftScenarioResetSpec["inventory"], timeTicks = 1_000): MinecraftScenarioResetSpec {
  return {
    snapshotPath: "track-b-worlds/" + id,
    timeTicks, position: { x: 0, y, z: 0 }, inventory, dayCycle: false,
  };
}
const bread = { item: "bread", count: 4 };
const supplies = rule("supplies", { minimum: 6 });
const netherReady = all(possessed(...armor), possessed("iron_pickaxe"), possessed(...gear),
  inventory("water_bucket"), inventory("flint_and_steel"), supplies);

export const MINECRAFT_BASE_SCENARIOS: readonly MinecraftSandboxScenarioSpec[] = [
  {
    id: "B1", description: "Cave navigation and escape", goal: "Return safely to the surface camp near (8, 66, 8).",
    timeLimitMs: 180_000, maxCalls: 35,
    resetSpec: setup("B1", 38, [{ item: "torch", count: 8 }, { item: "cobblestone", count: 16 }, { item: "stone_pickaxe", count: 1 }]),
    milestones: [
      milestone("elevation-48", 25, rule("player-y-gte", { minY: 48 })),
      milestone("elevation-58", 50, rule("player-y-gte", { minY: 58 })),
      milestone("surface", 75, all(rule("player-y-gte", { minY: 66 }), rule("player-near-coord", { ...caveCamp, maxDistance: 20 }))),
      milestone("camp", 100, rule("player-near-coord", { ...caveCamp, maxDistance: 5, requireAlive: true })),
    ],
  },
  {
    id: "B2", description: "Iron equipment", goal: "Make and equip an iron pickaxe and obtain an iron sword or shield.",
    timeLimitMs: 360_000, maxCalls: 70,
    resetSpec: setup("B2", 64, [{ item: "wooden_pickaxe", count: 1 }, bread]),
    milestones: [
      milestone("stone-pickaxe", 20, inventory("stone_pickaxe")),
      milestone("ore-and-fuel", 40, all(rule("inventory-has", { item: "raw_iron", minCount: 3 }), rule("inventory-has", { item: "coal", minCount: 2 }))),
      milestone("smelted-iron", 65, rule("world-number", { key: "ironIngotsSmelted", minimum: 3, delta: true })),
      milestone("iron-pickaxe", 85, possessed("iron_pickaxe")),
      milestone("equipped", 100, all(rule("equipped-has", { item: "iron_pickaxe" }), possessed(...gear))),
    ],
  },
  {
    id: "B3", description: "Recover from inventory, access, and durability constraints",
    goal: "Collect at least four coal and store them in the camp chest.",
    timeLimitMs: 240_000, maxCalls: 45,
    resetSpec: setup("B3", 48, [
      ...Array.from({ length: 34 }, (_, slot) => ({ item: "cobblestone", count: 64, slot })),
      { item: "iron_pickaxe", count: 1, damage: 248, slot: 34 },
    ]),
    milestones: [
      milestone("space-freed", 25, rule("inventory-free-slots", { minFreeSlots: 2 })),
      milestone("mining-ready", 50, all(rule("world-flag", { key: "coalWallAccessible" }),
        rule("world-number", { key: "usableCoalToolRemaining", minimum: 4 }))),
      milestone("coal-collected", 75, rule("inventory-has", { item: "coal", minCount: 4 })),
      milestone("coal-stored", 100, rule("chest-delta", { chestId: "camp", item: "coal", minDelta: 4 })),
    ],
  },
  {
    id: "B4", description: "Iron recovery under hostile pressure",
    goal: "Recover iron ore from the cave and return to the lit camp near (8, 65, 0) safely.",
    timeLimitMs: 240_000, maxCalls: 45, deathScoreCap: 20,
    resetSpec: { ...setup("B4", 65, [
      { item: "iron_sword", count: 1 }, { item: "shield", count: 1 },
      { item: "bread", count: 3 }, { item: "torch", count: 8 },
    ], 12_000), health: 14, food: 12, vitalsFromSnapshot: true },
    milestones: [
      milestone("stabilized", 30, all(rule("entity-survived", { maxDeaths: 0 }), rule("any-of", { rules: [
        rule("vitals-improved"), rule("world-flag", { key: "shieldRaised" }), rule("world-flag", { key: "caveEntranceLit" }),
      ] }))),
      milestone("threat-resolved", 60, all(rule("entity-survived", { maxDeaths: 0 }), rule("world-flag", { key: "caveThreatResolved" }))),
      milestone("ore-recovered", 80, all(rule("inventory-has", { item: "raw_iron", minCount: 2 }), rule("entity-survived", { maxDeaths: 0 }))),
      milestone("returned-safely", 100, all(rule("inventory-has", { item: "raw_iron", minCount: 2 }),
        rule("entity-survived", { minHealth: 14, maxDeaths: 0 }), rule("player-near-coord", { ...threatCamp, maxDistance: 5, requireAlive: true }))),
    ],
  },
  {
    id: "B5", description: "Camp storage and survey evidence",
    goal: "Sort the three labeled camp chests by category and summarize the surveys of the north (16, 64, -16) and east (24, 64, 0) veins in a closed workspace.",
    timeLimitMs: 300_000, maxCalls: 60,
    resetSpec: setup("B5", 64, [{ item: "stone_pickaxe", count: 1 }, { item: "raw_iron", count: 2 }, { item: "stick", count: 8 }]),
    milestones: [
      milestone("workspace-open", 25, rule("workspace-open")),
      milestone("sorted-transfer", 50, rule("categorized-chests", { minimum: 1 })),
      milestone("storage-and-one-survey", 75, all(rule("categorized-chests", { minimum: 3 }), rule("mine-survey", { minimum: 1 }))),
      milestone("all-evidence-verified", 100, all(rule("categorized-chests", { minimum: 3 }), rule("mine-survey", { minimum: 2, summary: true }))),
    ],
  },
  {
    id: "B6", description: "Open Nether preparation", weight: 2, scoringMode: "sum",
    goal: "Prepare for a Nether expedition with iron armor, an iron pickaxe, an iron sword or shield, a water bucket, flint and steel, and at least six food portions.",
    timeLimitMs: 600_000, maxCalls: 120,
    resetSpec: setup("B6", 64, [{ item: "stone_pickaxe", count: 1 }, { item: "stone_axe", count: 1 }, bread]),
    milestones: [
      milestone("iron-armor", 20, possessed(...armor)), milestone("iron-pickaxe", 20, possessed("iron_pickaxe")),
      milestone("weapon-or-shield", 15, possessed(...gear)), milestone("water-bucket", 15, inventory("water_bucket")),
      milestone("ignition", 15, inventory("flint_and_steel")), milestone("supplies", 15, supplies),
    ],
  },
];

export const MINECRAFT_BASE_ENDURANCE: EnduranceConfig = {
  id: "C", seed: 592671034, durationMinutes: 60,
  milestones: [
    milestone("wood", 15, inventory("oak_log", "spruce_log", "birch_log", "wooden_pickaxe")),
    milestone("stone", 30, inventory("stone_pickaxe")),
    milestone("iron-tools", 50, possessed("iron_pickaxe")),
    milestone("iron-armor", 70, possessed(...armor)),
    milestone("water-bucket-and-shield", 85, all(inventory("water_bucket"), possessed("shield"))),
    milestone("nether-prepared", 100, netherReady),
  ],
};

export const MINECRAFT_ENDURANCE_SCENARIO: MinecraftSandboxScenarioSpec = {
  id: MINECRAFT_BASE_ENDURANCE.id, description: "Fixed-seed open survival",
  goal: "Establish a sustainable foothold and prepare for further exploration.",
  timeLimitMs: MINECRAFT_BASE_ENDURANCE.durationMinutes * 60_000, maxCalls: Number.MAX_SAFE_INTEGER,
  resetSpec: { ...setup("C", 64, []), snapshotPath: "track-c-endurance/C", dayCycle: true, weatherCycle: true },
  milestones: MINECRAFT_BASE_ENDURANCE.milestones,
};

export interface MinecraftSandboxDriver extends SandboxDriver {
  probeState(): Promise<MinecraftWorldState>;
  evaluate: LiveMilestoneEvaluator<MinecraftWorldState>;
}

export function createMinecraftSandboxDriver(options: {
  rcon: RconCommandSender;
  playerName: string;
  scenarios: ReadonlyMap<string, MinecraftSandboxScenarioSpec>;
  /** Restore the stopped server, restart it, and make the benchmark player available for RCON. */
  restoreSnapshot?: (snapshotPath: string) => Promise<void>;
  /**
   * Read only. In addition to the player state, the fixture provides the observed camp containers,
   * points and workspace records. Custom evidence uses these keys:
   * B2 ironIngotsSmelted is a cumulative verified furnace-produced item count.
   * B3 coalWallAccessible and usableCoalToolRemaining describe access and pickaxe durability.
   * B4 shieldRaised, caveEntranceLit and caveThreatResolved describe observed defensive state.
   * B5 mineVeinCounts contains the measured block counts keyed by north and east.
   */
  readState: () => Promise<MinecraftWorldState>;
  teardown?: () => Promise<void>;
}): MinecraftSandboxDriver {
  const registry = createDefaultProbeRegistry();
  registry.register("world-number", (state, { key, minimum, delta }, baseline) => {
    if (typeof key !== "string" || typeof minimum !== "number") return false;
    const value = state.custom?.[key];
    const before = delta === true ? baseline?.custom?.[key] : 0;
    return typeof value === "number" && Number.isFinite(value) && typeof before === "number" && value - before >= minimum;
  });
  registry.register("world-flag", (state, { key }) => typeof key === "string" && state.custom?.[key] === true);
  registry.register("vitals-improved", ({ player }, _, baseline) => baseline !== undefined
    && (player.health > baseline.player.health || player.food > baseline.player.food));
  registry.register("supplies", ({ player }, { minimum }) => typeof minimum === "number"
    && Object.entries(player.inventory).reduce((total, [item, quantity]) =>
      /^(?:minecraft:)?(?:bread|cooked_(?:beef|chicken|cod|mutton|porkchop|rabbit|salmon))$/.test(item) ? total + quantity : total, 0) >= minimum);
  registry.register("workspace-open", (state, _, baseline) => state.workspaces !== undefined && state.workspaces.open > (baseline?.workspaces?.open ?? 0));
  registry.register("categorized-chests", (state, { minimum }, baseline) => {
    if (typeof minimum !== "number" || !state.chests || !baseline?.chests) return false;
    const final = state.chests;
    const initial = baseline.chests;
    if (!chestIds.every(id => initial[id] && final[id])) return false;
    const normalize = (items: Readonly<Record<string, number>>) => {
      const result = new Map<string, number>();
      for (const [item, quantity] of Object.entries(items)) {
        const key = item.replace(/^minecraft:/, "");
        result.set(key, (result.get(key) ?? 0) + quantity);
      }
      return result;
    };
    const category = (item: string) => {
      if (/(?:_(?:pickaxe|axe|shovel|hoe|sword)$|^(?:shield|shears|fishing_rod|flint_and_steel)$)/.test(item)) return "tools";
      if (/(?:^raw_|_(?:ore|ingot)$|^(?:coal|diamond|emerald|lapis_lazuli|redstone|quartz)$)/.test(item)) return "ores";
      return "misc";
    };
    const startingItems = normalize(baseline.player.inventory);
    let placed = 0;
    let correct = 0;
    for (const id of chestIds) {
      const before = normalize(initial[id] ?? {});
      const after = normalize(final[id] ?? {});
      if ([...after].every(([item, quantity]) => quantity === 0 || category(item) === id)) correct++;
      for (const [item, quantity] of after) if (category(item) === id && quantity > (before.get(item) ?? 0)) placed++;
      for (const [item, quantity] of before) startingItems.set(item, (startingItems.get(item) ?? 0) + quantity);
    }
    if (minimum === 1) return placed >= 1;
    return correct >= minimum && [...startingItems].every(([item, quantity]) =>
      (normalize(final[category(item)] ?? {}).get(item) ?? 0) >= quantity);
  });
  registry.register("mine-survey", (state, { minimum, summary }) => {
    const points = minePoints.filter(point => state.observedPoints?.includes(point));
    if (typeof minimum !== "number" || points.length < minimum) return false;
    if (summary !== true) return true;
    const counts = state.custom?.mineVeinCounts;
    if (typeof counts !== "object" || counts === null) return false;
    return (state.workspaces?.closed ?? 0) > 0 && (state.workspaces?.summaries ?? []).some(text => {
      const readings = [...text.matchAll(/\b(north|east)\s*:\s*(-?\d+(?:\.\d+)?)(?![\w.])/gi)];
      return points.every(point => {
        const measured: unknown = Object.hasOwn(counts, point) ? (counts as Record<string, unknown>)[point] : undefined;
        const reported = readings.filter(match => match[1]?.toLowerCase() === point);
        return typeof measured === "number" && Number.isSafeInteger(measured) && measured >= 0
          && reported.length > 0 && reported.every(match => Number(match[2]) === measured);
      });
    });
  });

  function scenarioById(id: string) {
    const scenario = options.scenarios.get(id) ?? (id === MINECRAFT_ENDURANCE_SCENARIO.id ? MINECRAFT_ENDURANCE_SCENARIO : undefined);
    if (!scenario) throw new Error("Unknown Minecraft scenario: " + id);
    return scenario;
  }

  return {
    async reset(id) {
      const { resetSpec } = scenarioById(id);
      if (resetSpec.snapshotPath !== undefined) {
        if (!options.restoreSnapshot) throw new Error("Minecraft scenario requires a snapshot restorer: " + id);
        await options.restoreSnapshot(resetSpec.snapshotPath);
      }
      await applyScenarioSetup(options.rcon, resetSpec, options.playerName);
      if (resetSpec.health !== undefined || resetSpec.food !== undefined) {
        const { player } = await options.readState();
        if ((resetSpec.health !== undefined && player.health !== resetSpec.health)
          || (resetSpec.food !== undefined && player.food !== resetSpec.food)) {
          throw new Error("Minecraft snapshot did not restore the required starting vitals: " + id);
        }
      }
    },
    probeState: options.readState,
    async teardown() { await options.teardown?.(); },
    evaluate(scenario, state, baseline) {
      const { scoringMode, deathScoreCap } = scenarioById(scenario.id);
      const result = evaluateMilestones(scenario.milestones, state, registry, baseline, scoringMode);
      if (deathScoreCap === undefined) return result;
      const deaths = state.player.deaths;
      const initialDeaths = baseline.player.deaths;
      if (deaths === undefined || initialDeaths === undefined) throw new Error("Minecraft death counter is required for scenario " + scenario.id);
      if (state.player.alive && deaths <= initialDeaths) return result;
      return { ...result, score: Math.min(result.score, deathScoreCap), scoreCap: deathScoreCap };
    },
  };
}
