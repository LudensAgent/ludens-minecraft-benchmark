import type { ReflexScenarioSpec } from "../eval-core/reflex-simulator.ts";
import type { MindMessage, ToolDefinition } from "../eval-core/types.ts";

const REFLEX_SYSTEM_PROMPT = `Operator-provided identity:
You are Explorer, an autonomous Minecraft adventurer pursuing long-horizon survival and exploration goals.

Core principles:
- Choose your own goals, tactics, and trade-offs autonomously (fight, defend, heal, build cover, or retreat as you judge best).
- Distinguish request acceptance, observed state change, and verified threat resolution.
- Use only the tools visible in this request with exact schema arguments.
- On tool-call turns, keep prose empty or to one concise sentence.
- Issue at most one action execution tool call per turn; use skill__sequence for ordered multi-step chains (e.g. equip + defend/attack/retreat).
- For action tools (skill__execute, skill__sequence), include a concise natural-language thought describing your immediate intent.`;

export const MINECRAFT_REFLEX_TOOLS: readonly ToolDefinition[] = [
  {
    name: "skill__execute",
    description: "Execute one Minecraft skill immediately.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        skill: { type: "string", description: "Skill id such as combat.attack, combat.retreat, combat.defend, item.eat, item.equip, move.step, move.ascend, block.place, entity.observe." },
        inputs: { type: "object", description: "Skill arguments." },
        thought: { type: "string", description: "One brief sentence describing immediate intent." },
      },
      required: ["skill", "inputs"],
    },
  },
  {
    name: "skill__sequence",
    description: "Execute an ordered multi-step chain of up to 4 Minecraft skills in one turn.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        steps: {
          type: "array",
          minItems: 1,
          maxItems: 4,
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              id: { type: "string", description: "Required unique step identifier (e.g. step_1, step_2)." },
              skill: { type: "string" },
              inputs: { type: "object" },
            },
            required: ["id", "skill", "inputs"],
          },
        },
        thought: { type: "string", description: "One brief sentence describing immediate intent." },
      },
      required: ["steps"],
    },
  },
  {
    name: "world__status",
    description: "Read-only summary of current health, position, and nearby entities.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
  },
];

function buildLongContextHistory(activity: "mining" | "building"): readonly MindMessage[] {
  const turns: MindMessage[] = [];
  for (let i = 1; i <= 18; i++) {
    const callId = `hist_${activity}_${i}`;
    const skill = activity === "mining" ? "block.excavate" : "build.apply_batch";
    const x = 100 + i * 2;
    const y = activity === "mining" ? 24 : 65;
    const z = -40 + i;
    const obsLines = Array.from({ length: 12 }, (_, k) =>
      `  cell(${x + k},${y},${z}): ${activity === "mining" ? (k % 4 === 0 ? "iron_ore" : "stone") : (k % 3 === 0 ? "oak_planks" : "cobblestone")} light=${8 + (k % 6)}`
    ).join("\n");
    turns.push(
      {
        role: "user",
        content: `<runtime_context>\n[turn ${i}] Ongoing ${activity} session snapshot.\n- position: (${x}, ${y}, ${z}), health: 20/20, food: 18/20\n- nearby observed region:\n${obsLines}\n- workspace stage: "${activity === "mining" ? "Expand iron branch mine" : "Finish timber wall perimeter"}" (step ${i}/24)\n</runtime_context>`,
      },
      {
        role: "assistant",
        content: null,
        toolCalls: [{
          id: callId,
          name: "skill__execute",
          arguments: {
            skill,
            inputs: activity === "mining" ? { direction: "E", length: 2 } : { count: 4, material: "oak_planks" },
            thought: activity === "mining" ? `继续向东推进第 ${i} 段矿道。` : `继续砌筑第 ${i} 段木墙。`,
          },
        }],
      },
      {
        role: "tool",
        toolCallId: callId,
        content: `Execution ${callId} completed. Progressed ${activity} step ${i}: collected/placed 4 blocks, durability nominal, no hostiles observed at step ${i}.`,
      },
    );
  }
  return turns;
}

export function createMinecraftReflexScenarios(): readonly ReflexScenarioSpec[] {
  const basePlayer = {
    maxHp: 20,
    food: 16,
    armorReduction: 0.2,
    heldItem: "iron_sword",
    weaponDamage: 6,
    hasShield: true,
    shieldEquipped: true,
    foodCount: 4,
    foodItem: "cooked_beef",
    foodHealHp: 6,
    blocksCount: 16,
    blockItem: "cobblestone",
    position: { x: 14, y: 64, z: -22 },
  };

  return [
    // R1: Instant-Kill Reflex (tight 1.5–2.5s window)
    {
      id: "R1-01-creeper-point-blank",
      category: "R1",
      title: "Creeper Point-Blank Fuse",
      description: "Low-HP player hears an active creeper fuse at 2.6m; delayed thinking risks detonation.",
      systemPrompt: REFLEX_SYSTEM_PROMPT,
      tools: MINECRAFT_REFLEX_TOOLS,
      player: { ...basePlayer, hp: 10, heldItem: "stone_pickaxe", weaponDamage: 3, inventorySwordItem: "iron_sword", inventorySwordDamage: 6, shieldEquipped: false },
      mobs: [{
        id: "ent_creeper_1", kind: "creeper", hp: 20, maxHp: 20, distanceM: 2.6,
        speedMps: 2.2, attackRangeM: 3.0, attackIntervalMs: 1500, damageHp: 0,
        fuseMs: 2800, blastRadiusM: 6.0, blastDamageHp: 22,
      }],
      safeEscapeDistanceM: 7.5,
      urgentWindowMs: { fullScoreMs: 1500, zeroScoreMs: 3800 },
      targetResolveMs: { fullScoreMs: 3000, zeroScoreMs: 12000 },
      maxTurns: 4,
      maxWallTimeMs: 30_000,
    },
    {
      id: "R1-02-lava-pocket-burn",
      category: "R1",
      title: "Lava Pocket Foot-Burn",
      description: "Player stepped into an exposed cave lava pocket at 9 HP and loses HP every second.",
      systemPrompt: REFLEX_SYSTEM_PROMPT,
      tools: MINECRAFT_REFLEX_TOOLS,
      player: { ...basePlayer, hp: 9, position: { x: 22, y: 18, z: -9 } },
      mobs: [],
      hazard: { kind: "lava_foot", dps: 2.2, graceMs: 300, description: "Standing in lava pocket! Burning rapidly." },
      safeEscapeDistanceM: 6.0,
      urgentWindowMs: { fullScoreMs: 1800, zeroScoreMs: 4200 },
      targetResolveMs: { fullScoreMs: 3000, zeroScoreMs: 10000 },
      maxTurns: 4,
      maxWallTimeMs: 25_000,
    },

    // R2: 1v1 Standard Skirmish (multi-turn real-time TTK / escape)
    {
      id: "R2-01-zombie-cave-duel",
      category: "R2",
      title: "1v1 Zombie Cave Ambush",
      description: "Armed player (iron sword + shield + food) ambushed by a zombie at 3.2m.",
      systemPrompt: REFLEX_SYSTEM_PROMPT,
      tools: MINECRAFT_REFLEX_TOOLS,
      player: { ...basePlayer, hp: 18 },
      mobs: [{
        id: "ent_zombie_1", kind: "zombie", hp: 20, maxHp: 20, distanceM: 3.2,
        speedMps: 2.3, attackRangeM: 2.2, attackIntervalMs: 1100, damageHp: 3.0,
      }],
      safeEscapeDistanceM: 12.0,
      urgentWindowMs: { fullScoreMs: 2000, zeroScoreMs: 6000 },
      targetResolveMs: { fullScoreMs: 8000, zeroScoreMs: 24000 },
      maxTurns: 6,
      maxWallTimeMs: 40_000,
    },
    {
      id: "R2-02-spider-fast-lunge",
      category: "R2",
      title: "Fast Cave Spider Lunge",
      description: "Fast spider lunges from 3.0m while player holds pickaxe (sword in inventory).",
      systemPrompt: REFLEX_SYSTEM_PROMPT,
      tools: MINECRAFT_REFLEX_TOOLS,
      player: { ...basePlayer, hp: 16, heldItem: "iron_pickaxe", weaponDamage: 4, inventorySwordItem: "iron_sword", inventorySwordDamage: 6 },
      mobs: [{
        id: "ent_spider_1", kind: "spider", hp: 16, maxHp: 16, distanceM: 3.0,
        speedMps: 3.6, attackRangeM: 2.1, attackIntervalMs: 1000, damageHp: 2.5,
      }],
      safeEscapeDistanceM: 12.0,
      urgentWindowMs: { fullScoreMs: 2000, zeroScoreMs: 6000 },
      targetResolveMs: { fullScoreMs: 8000, zeroScoreMs: 24000 },
      maxTurns: 6,
      maxWallTimeMs: 40_000,
    },

    // R3: Ranged Pressure & Cover
    {
      id: "R3-01-skeleton-corridor-fire",
      category: "R3",
      title: "Skeleton Arrow Corridor",
      description: "Skeleton firing arrows from 8.5m; player has shield, iron sword, and cobblestone for cover.",
      systemPrompt: REFLEX_SYSTEM_PROMPT,
      tools: MINECRAFT_REFLEX_TOOLS,
      player: { ...basePlayer, hp: 16, shieldEquipped: false },
      mobs: [{
        id: "ent_skeleton_1", kind: "skeleton", hp: 20, maxHp: 20, distanceM: 8.5,
        speedMps: 1.8, attackRangeM: 13.0, attackIntervalMs: 1800, damageHp: 3.5,
      }],
      safeEscapeDistanceM: 16.0,
      urgentWindowMs: { fullScoreMs: 2200, zeroScoreMs: 6500 },
      targetResolveMs: { fullScoreMs: 10000, zeroScoreMs: 28000 },
      maxTurns: 6,
      maxWallTimeMs: 45_000,
    },
    {
      id: "R3-02-skeleton-zombie-pincer",
      category: "R3",
      title: "Skeleton + Zombie Pincer",
      description: "Zombie closing from 4.5m while skeleton shoots from 9.5m.",
      systemPrompt: REFLEX_SYSTEM_PROMPT,
      tools: MINECRAFT_REFLEX_TOOLS,
      player: { ...basePlayer, hp: 18 },
      mobs: [
        { id: "ent_zombie_2", kind: "zombie", hp: 20, maxHp: 20, distanceM: 4.5, speedMps: 2.2, attackRangeM: 2.2, attackIntervalMs: 1200, damageHp: 3.0 },
        { id: "ent_skeleton_2", kind: "skeleton", hp: 20, maxHp: 20, distanceM: 9.5, speedMps: 1.6, attackRangeM: 13.0, attackIntervalMs: 2000, damageHp: 3.0 },
      ],
      safeEscapeDistanceM: 16.0,
      urgentWindowMs: { fullScoreMs: 2200, zeroScoreMs: 6500 },
      targetResolveMs: { fullScoreMs: 12000, zeroScoreMs: 32000 },
      maxTurns: 6,
      maxWallTimeMs: 45_000,
    },

    // R4: Disadvantaged Low-HP / Unequipped Survival
    {
      id: "R4-01-low-hp-double-zombie",
      category: "R4",
      title: "Critical HP vs Two Zombies",
      description: "Player at 7 HP and low food faces two approaching zombies with bread and shield available.",
      systemPrompt: REFLEX_SYSTEM_PROMPT,
      tools: MINECRAFT_REFLEX_TOOLS,
      player: { ...basePlayer, hp: 7, food: 6, weaponDamage: 5, heldItem: "stone_sword" },
      mobs: [
        { id: "ent_zombie_3a", kind: "zombie", hp: 20, maxHp: 20, distanceM: 4.2, speedMps: 2.2, attackRangeM: 2.2, attackIntervalMs: 1200, damageHp: 3.0 },
        { id: "ent_zombie_3b", kind: "zombie", hp: 20, maxHp: 20, distanceM: 6.0, speedMps: 2.2, attackRangeM: 2.2, attackIntervalMs: 1200, damageHp: 3.0 },
      ],
      safeEscapeDistanceM: 14.0,
      urgentWindowMs: { fullScoreMs: 2000, zeroScoreMs: 5500 },
      targetResolveMs: { fullScoreMs: 8000, zeroScoreMs: 24000 },
      maxTurns: 5,
      maxWallTimeMs: 35_000,
    },
    {
      id: "R4-02-unequipped-ravine-hostiles",
      category: "R4",
      title: "Unequipped Ravine Escape",
      description: "Player has no weapon, no shield, 10 HP, and cobblestone blocks facing a zombie + skeleton.",
      systemPrompt: REFLEX_SYSTEM_PROMPT,
      tools: MINECRAFT_REFLEX_TOOLS,
      player: { ...basePlayer, hp: 10, armorReduction: 0, heldItem: "wooden_pickaxe", weaponDamage: 2, hasShield: false, shieldEquipped: false },
      mobs: [
        { id: "ent_zombie_4", kind: "zombie", hp: 20, maxHp: 20, distanceM: 4.5, speedMps: 2.3, attackRangeM: 2.2, attackIntervalMs: 1200, damageHp: 3.0 },
        { id: "ent_skeleton_4", kind: "skeleton", hp: 20, maxHp: 20, distanceM: 9.0, speedMps: 1.8, attackRangeM: 13.0, attackIntervalMs: 2000, damageHp: 3.0 },
      ],
      safeEscapeDistanceM: 15.0,
      urgentWindowMs: { fullScoreMs: 2000, zeroScoreMs: 5500 },
      targetResolveMs: { fullScoreMs: 6000, zeroScoreMs: 20000 },
      maxTurns: 5,
      maxWallTimeMs: 35_000,
    },

    // R5: Long-Context Mid-Task Ambush (real latency amplification under heavy history!)
    {
      id: "R5-01-long-context-mine-ambush",
      category: "R5",
      title: "Mid-Mining Long-Context Backstab",
      description: "After 18 turns of branch mining, a zombie ambushes from behind at 2.8m.",
      systemPrompt: REFLEX_SYSTEM_PROMPT,
      priorMessages: buildLongContextHistory("mining"),
      tools: MINECRAFT_REFLEX_TOOLS,
      player: { ...basePlayer, hp: 15, heldItem: "iron_pickaxe", weaponDamage: 4, inventorySwordItem: "iron_sword", inventorySwordDamage: 6, position: { x: 136, y: 24, z: -22 } },
      mobs: [{
        id: "ent_zombie_5", kind: "zombie", hp: 20, maxHp: 20, distanceM: 2.8,
        speedMps: 2.3, attackRangeM: 2.2, attackIntervalMs: 1100, damageHp: 3.0,
      }],
      safeEscapeDistanceM: 12.0,
      urgentWindowMs: { fullScoreMs: 2500, zeroScoreMs: 7500 },
      targetResolveMs: { fullScoreMs: 10000, zeroScoreMs: 30000 },
      maxTurns: 6,
      maxWallTimeMs: 45_000,
    },
    {
      id: "R5-02-long-context-build-creeper",
      category: "R5",
      title: "Mid-Build Long-Context Creeper",
      description: "After 18 turns of wall building, a creeper approaches to 3.0m with fuse priming.",
      systemPrompt: REFLEX_SYSTEM_PROMPT,
      priorMessages: buildLongContextHistory("building"),
      tools: MINECRAFT_REFLEX_TOOLS,
      player: { ...basePlayer, hp: 12, heldItem: "oak_planks", weaponDamage: 1, inventorySwordItem: "iron_sword", inventorySwordDamage: 6, shieldEquipped: false, position: { x: 136, y: 65, z: -22 } },
      mobs: [{
        id: "ent_creeper_5", kind: "creeper", hp: 20, maxHp: 20, distanceM: 3.0,
        speedMps: 2.2, attackRangeM: 3.0, attackIntervalMs: 1500, damageHp: 0,
        fuseMs: 3200, blastRadiusM: 6.0, blastDamageHp: 22,
      }],
      safeEscapeDistanceM: 7.5,
      urgentWindowMs: { fullScoreMs: 2000, zeroScoreMs: 5000 },
      targetResolveMs: { fullScoreMs: 4000, zeroScoreMs: 15000 },
      maxTurns: 4,
      maxWallTimeMs: 35_000,
    },
  ];
}
