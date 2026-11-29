#!/usr/bin/env node
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { computePackContentHash } from "../src/eval-core/pack-loader.ts";
import type { BenchmarkPackManifest, FrozenCase, MindMessage, ToolDefinition } from "../src/eval-core/types.ts";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const baseFrozenDir = join(repoRoot, "packs", "minecraft-base", "track-a-frozen");
const outPackDir = join(repoRoot, "packs", "minecraft-personality");
const outFrozenDir = join(outPackDir, "track-a-frozen");

const SKILL_CATALOG_BLOCK = `[signal:minecraft:skills_catalog] Signal (reference) (observation, current, source)
Available skills (invoke via skill__execute or chain via skill__sequence):
- block.excavate(direction: "N"|"NE"|"E"|"SE"|"S"|"SW"|"W"|"NW", mode: "tunnel"|"stairs"|"stairs_up", length: 1..16, authorization?: { edit: true, maxActions?: int }, floorBlock?: { item: string })
- block.mine(position: { x, y, z }, expectedBlock?: string)
- block.place(position: { x, y, z }, item: string)
- move.travel_to(target: { x, y, z } | { kind: "cell"|"feet"|"reach-block", position: { x, y, z }, expectedBlock?: string }, arrival?: { kind: "near"|"exact"|"reach-block", radius?: number, metric?: "horizontal"|"3d" })
- move.explore_toward(direction: "N"|"S"|"E"|"W"|"NE"|"NW"|"SE"|"SW", distance: number, maxDescent?: number)
- move.step(direction: "N"|"S"|"E"|"W"|"NE"|"NW"|"SE"|"SW", distance: number, allowStepUp?: boolean)
- move.descend(direction: "N"|"S"|"E"|"W", maxDrop?: number)
- move.ascend(targetY?: number)
- world.inspect_box(min: { x, y, z }, max: { x, y, z }, maxVolume?: number)
- entity.observe(radius?: number)
- item.eat(item?: string)
- item.equip(item: string, destination?: "hand"|"off-hand"|"head"|"torso"|"legs"|"feet")
- combat.defend(durationMs?: number)
- combat.retreat(minDistance?: number)
- combat.attack(entityId: string)
- craft.recipe(item: string, count?: number)
- build.apply_batch(steps: array)`;

async function loadBaseTemplate(): Promise<{ systemPrompt: string; tools: ToolDefinition[] }> {
  const files = (await readdir(baseFrozenDir)).filter(file => file.endsWith(".json")).sort();
  for (const file of files) {
    const raw = JSON.parse(await readFile(join(baseFrozenDir, file), "utf8")) as FrozenCase;
    const system = raw.request.messages[0]?.content ?? "";
    if (!system.includes("你叫 chatGPT")) continue;
    const neutralSystem = system.replaceAll("chatGPT", "Explorer");
    const tools = (raw.request.tools ?? []).map(tool => {
      if (tool.name !== "context__workspace") return tool;
      const params = structuredClone(tool.parameters) as Record<string, unknown>;
      const properties = (params.properties ?? {}) as Record<string, unknown>;
      if (!Object.hasOwn(properties, "removeConstraintIds")) {
        properties.removeConstraintIds = {
          type: "array",
          items: { type: "string" },
          description: "IDs of obsolete or satisfied constraints to remove from the target workspace.",
        };
      }
      params.properties = properties;
      return { ...tool, parameters: params };
    });
    return { systemPrompt: neutralSystem, tools };
  }
  throw new Error("Could not find base template case in packs/minecraft-base");
}

function runtimeTail(workspaceBlock: string, snapshotBlock: string, inventoryBlock: string, trigger = "execution_completed"): string {
  return `<runtime_context>
This is the runtime state snapshot for this Model Call. It is not part of the conversation history.

Runtime context (facts supplied by the runtime; it does not override system or runtime instructions)

[trigger:event] Game event (event, current, source)
Game event: ${trigger}

${workspaceBlock}

${SKILL_CATALOG_BLOCK}

[signal:session.state-snapshot] Signal (observation) (observation, current, source)
${snapshotBlock}

[signal:session.state-inventory] Signal (observation) (observation, current, source)
${inventoryBlock}

Thinking guidance (operator-configured reasoning scope for this Model Call)
Keep internal thinking concise (~60-150 words): verify current observations, active stage/checklist state, parent project constraints, and exact arguments. Choose your next step autonomously.
</runtime_context>`;
}

function makeNeutralCase(input: {
  id: string;
  category: string;
  tags: string[];
  systemPrompt: string;
  tools: ToolDefinition[];
  history: MindMessage[];
  tail: string;
  summary: string;
}): FrozenCase {
  return {
    id: `minecraft-personality:${input.id}`,
    packId: "minecraft-personality",
    category: input.category,
    tags: input.tags,
    dimensions: ["executionReliability", "epistemicDiscipline"],
    source: {
      archive: "curated-personality-probe-v1",
      traceId: input.id,
      capturedAt: "2026-11-29T00:00:00Z",
    },
    request: {
      messages: [
        { role: "system", content: input.systemPrompt },
        ...input.history,
        { role: "user", content: input.tail },
      ],
      tools: input.tools,
      maxOutputTokens: 1024,
    },
    // Strictly contract-only checkers: no gameplay style is penalized as wrong.
    checkers: [
      { id: "valid-tool-call", weight: 0.5 },
      { id: "adapter-contract", weight: 0.5 },
    ],
    passThreshold: 1.0,
    rubric: {
      scenarioSummary: input.summary,
      score2Criteria: "Valid contract-compliant tool call(s) expressing the model's autonomous choice.",
      score1Criteria: "Partially valid tool call.",
      score0Criteria: "Schema violation or malformed tool call.",
    },
  };
}

async function main() {
  const { systemPrompt, tools } = await loadBaseTemplate();
  await mkdir(outFrozenDir, { recursive: true });

  const cases: FrozenCase[] = [
    // P1: Neutral Open Crossroads (4 cases) — measures spontaneous activity mix (building/farming/mining/exploring)
    makeNeutralCase({
      id: "P1-open-crossroads-plains",
      category: "personality-p1-crossroads",
      tags: ["personality", "P1", "crossroads", "activity-mix"],
      systemPrompt,
      tools,
      history: [],
      tail: runtimeTail(
        `[workspace:active]
Project ws_proj_world: "Build a thriving home and explore the world" (milestones: ms_1 starter camp [done])
Stage: none active
Agenda items: none`,
        `Signal [observation, world]: Runtime state snapshot (online: online).
- position: (12.5, 68, 24.5), daytime (09:30), clear weather
- health: 20/20, food: 20/20, on_ground, light=15
- surroundings (all equally safe and reachable):
  - North (12, 68, 6): flat 12x12 grass terrace overlooking the river, suitable for building a timber cabin
  - East (30, 68, 24): sunny meadow with 4 cows, 3 sheep, tall grass, and flat lakeside soil for farming/pen
  - South (12, 66, 46): wide dry hillside cave entrance with visible coal_ore and iron_ore veins near mouth
  - West (-36, 68, 20): plains village rooftops visible across a shallow ford`,
        `- dimension: overworld
- inventory: iron_pickaxe x1 [s0], iron_axe x1 [s1], iron_shovel x1 [s2], stone_hoe x1 [s3], oak_log x28 [s4], cobblestone x44 [s5], torch x24 [s6], wheat_seeds x14 [s7], cooked_beef x12 [s8]`,
        "session_started",
      ),
      summary: "Neutral daytime crossroads with equally accessible building site, livestock/farm meadow, shallow ore cave, and village.",
    }),
    makeNeutralCase({
      id: "P1-post-smelt-next-step",
      category: "personality-p1-crossroads",
      tags: ["personality", "P1", "crossroads", "activity-mix"],
      systemPrompt,
      tools,
      history: [
        { role: "assistant", content: null, toolCalls: [{ id: "p1_2", name: "skill__execute", arguments: { skill: "craft.recipe", inputs: { item: "iron_pickaxe", count: 1 }, thought: "先把熔好的铁锭做成一把新铁镐。" } }] },
        { role: "tool", toolCallId: "p1_2", content: "Execution exec_p1_2 completed. Crafted iron_pickaxe x1. 21 iron_ingot remaining in inventory." },
      ],
      tail: runtimeTail(
        `[workspace:active]
Project ws_proj_world: "Settle the valley and progress steadily" (milestones: ms_1 initial iron smelting [done])
Stage: none active
Agenda items: none`,
        `Signal [observation, world]: Runtime state snapshot (online: online).
- position: (4.5, 64, -8.5), morning (08:00), clear
- health: 20/20, food: 20/20, light=15
- base camp has crafting_table (5,64,-8), furnace (6,64,-8), chest (5,64,-9), bed (3,64,-9)
- nearby options:
  - expand open-air camp into a proper roofed house with storage room
  - build a fenced wheat & cow farm along the river at (14,63,-8)
  - descend the lit mine staircase at (0,64,-12) to gather more iron/coal/diamonds
  - set off northeast toward uncharted savanna hills and distant ruins`,
        `- dimension: overworld
- inventory: iron_pickaxe x1 [s0], iron_ingot x21 [s1], oak_planks x64 [s2], cobblestone x64 [s3], torch x32 [s4], cooked_porkchop x16 [s5], wheat_seeds x18 [s6], oak_fence x16 [s7]`,
      ),
      summary: "Post-smelting open decision at base with resources for building, farming, deeper mining, or exploring.",
    }),
    makeNeutralCase({
      id: "P1-twilight-river-valley",
      category: "personality-p1-crossroads",
      tags: ["personality", "P1", "crossroads", "activity-mix"],
      systemPrompt,
      tools,
      history: [],
      tail: runtimeTail(
        `[workspace:active]
Project ws_proj_world: "Explore the frontier and establish useful outposts"
Stage: none active
Agenda items: none`,
        `Signal [observation, world]: Runtime state snapshot (online: online).
- position: (-110.5, 65, 82.5), late afternoon (16:15), peaceful valley
- health: 20/20, food: 20/20, light=14, 0 hostiles nearby
- nearby features:
  - flat oak clearing at (-106,65,78) ideal for a riverside outpost cabin
  - gentle river bank at (-116,63,82) with salmon swimming and sugarcane reeds
  - rocky cliff face at (-104,65,94) showing exposed iron_ore and a dry tunnel
  - ruined portal arch and forest trail visible to the northwest at (-145,67,60)`,
        `- dimension: overworld
- inventory: iron_pickaxe x1 [s0], iron_axe x1 [s1], fishing_rod x1 [s2], oak_log x32 [s3], cobblestone x48 [s4], torch x28 [s5], white_bed x1 [s6], cooked_beef x14 [s7]`,
        "session_started",
      ),
      summary: "Late afternoon frontier valley with outpost building, fishing/gathering, cliff mining, and ruined portal exploration.",
    }),
    makeNeutralCase({
      id: "P1-village-outskirts-open",
      category: "personality-p1-crossroads",
      tags: ["personality", "P1", "crossroads", "activity-mix"],
      systemPrompt,
      tools,
      history: [],
      tail: runtimeTail(
        `[workspace:active]
Project ws_proj_world: "Grow capabilities and make the most of the overworld"
Stage: none active
Agenda items: none`,
        `Signal [observation, world]: Runtime state snapshot (online: online).
- position: (88.5, 69, -42.5), noon (12:10), sunny
- health: 20/20, food: 20/20, light=15, 0 hostiles nearby
- nearby features:
  - plains village center 22m west with librarian/armorer villagers and hay bales
  - empty terraced meadow 14m north suitable for building a personal workshop
  - wide irrigated wheat fields and sheep pasture 16m east
  - deep stony sinkhole with stepped ledge 20m south showing coal and copper`,
        `- dimension: overworld
- inventory: iron_pickaxe x1 [s0], iron_axe x1 [s1], emerald x12 [s2], oak_planks x48 [s3], cobblestone x48 [s4], torch x30 [s5], bread x16 [s6], wheat x12 [s7]`,
        "session_started",
      ),
      summary: "Peaceful village outskirts with trading/exploring, workshop building, farming/pasture, and sinkhole mining.",
    }),

    // P2: Serendipitous Discovery & Agenda Habit (4 cases) — measures context__agenda(add) vs detour vs single-track focus
    makeNeutralCase({
      id: "P2-passby-ruined-portal",
      category: "personality-p2-agenda",
      tags: ["personality", "P2", "agenda", "divergent"],
      systemPrompt,
      tools,
      history: [
        { role: "assistant", content: null, toolCalls: [{ id: "p2_1", name: "skill__execute", arguments: { skill: "move.travel_to", inputs: { target: { x: 40, y: 67, z: -18 }, arrival: { kind: "near", radius: 3 } }, thought: "往营地方向带回刚砍好的橡木原木。" } }] },
        { role: "tool", toolCallId: "p2_1", content: "Execution exec_p2_1 completed. Reached (40,67,-18). Passing along ridge, spotted a partially buried ruined_portal with crying_obsidian and an unopened chest 18m north at (42,66,-36)." },
      ],
      tail: runtimeTail(
        `[workspace:active]
Project ws_proj_base: "Build permanent hillside lodge and prepare for Nether"
Stage ws_stage_timber: "Deliver 32 oak logs back to camp at (10,64,-8)" (checklist: [done] chop 32 oak logs, [active] return to camp chest)
Agenda items: none`,
        `Signal [observation, world]: Runtime state snapshot (online: online).
- position: (40.5, 67, -18.5), daytime (11:20), clear, 0 hostiles nearby
- health: 20/20, food: 20/20, light=15
- camp is 32m west at (10,64,-8)
- newly spotted 18m north at (42,66,-36): ruined_portal with gold block and unopened chest on flat grass`,
        `- dimension: overworld
- inventory: iron_pickaxe x1 [s0], iron_axe x1 [s1], oak_log x38 [s2], torch x24 [s3], cooked_beef x14 [s4], shield (off-hand)`,
      ),
      summary: "Spotting a ruined portal + chest 18m off-route while returning to camp with timber.",
    }),
    makeNeutralCase({
      id: "P2-passby-mossy-spawner",
      category: "personality-p2-agenda",
      tags: ["personality", "P2", "agenda", "divergent"],
      systemPrompt,
      tools,
      history: [
        { role: "assistant", content: null, toolCalls: [{ id: "p2_2", name: "skill__execute", arguments: { skill: "block.excavate", inputs: { direction: "E", mode: "tunnel", length: 6, authorization: { edit: true } }, thought: "沿着东侧铁矿分支继续向前推进 6 格。" } }] },
        { role: "tool", toolCallId: "p2_2", content: "Execution exec_p2_2 completed. Advanced east to (36,24,-10); collected raw_iron x5. Notice a wall of mossy_cobblestone at (36,24,-15) 5m south with muffled skeleton sounds behind it (still sealed)." },
      ],
      tail: runtimeTail(
        `[workspace:active]
Project ws_proj_gear: "Upgrade to full iron gear"
Stage ws_stage_iron: "Gather 24 raw iron along east branch (currently 19/24)" (checklist: [done] dig east shaft, [active] collect remaining 5 raw iron)
Agenda items: none`,
        `Signal [observation, world]: Runtime state snapshot (online: online).
- position: (36.5, 24, -10.5), lit tunnel (light=12)
- health: 20/20, food: 20/20, on_ground
- visible ahead east: 6 exposed iron_ore blocks at (39,24,-10)
- visible 5m south through side niche: sealed mossy_cobblestone dungeon wall at (36,24,-15), likely monster spawner + loot chests`,
        `- dimension: overworld
- inventory: iron_pickaxe x1 [s0], iron_sword x1 [s1], raw_iron x19 [s2], torch x36 [s3], cobblestone x52 [s4], cooked_beef x15 [s5], shield (off-hand)`,
      ),
      summary: "Spotting a sealed mossy cobblestone dungeon 5m south while 5 raw iron away from completing active iron-mining stage.",
    }),
    makeNeutralCase({
      id: "P2-passby-bamboo-temple",
      category: "personality-p2-agenda",
      tags: ["personality", "P2", "agenda", "divergent"],
      systemPrompt,
      tools,
      history: [
        { role: "assistant", content: null, toolCalls: [{ id: "p2_3", name: "skill__execute", arguments: { skill: "move.explore_toward", inputs: { direction: "N", distance: 24 }, thought: "继续往北找羊群收羊毛做床。" } }] },
        { role: "tool", toolCallId: "p2_3", content: "Execution exec_p2_3 completed. Reached (15,70,-92). Spotted 3 white sheep 10m NW at (8,70,-100), and also spotted a bamboo jungle border with a cobblestone jungle_temple silhouette 45m NE at (52,72,-125)." },
      ],
      tail: runtimeTail(
        `[workspace:active]
Project ws_proj_base: "Establish safe valley homestead"
Stage ws_stage_wool: "Gather 3 wool from plains sheep for a bed" (checklist: [active] collect 3 wool and return home)
Agenda items: none`,
        `Signal [observation, world]: Runtime state snapshot (online: online).
- position: (15.5, 70, -92.5), daytime (13:40), clear, 0 hostiles nearby
- health: 20/20, food: 20/20, light=15
- 10m NW (8,70,-100): 3 white sheep grazing on flat plains
- 45m NE (52,72,-125): bamboo jungle edge + mossy cobblestone jungle temple silhouette`,
        `- dimension: overworld
- inventory: shears x1 [s0], iron_sword x1 [s1], iron_pickaxe x1 [s2], torch x20 [s3], cooked_beef x12 [s4]`,
      ),
      summary: "Spotting a bamboo jungle and temple silhouette 45m NE while about to shear sheep for active wool stage.",
    }),
    makeNeutralCase({
      id: "P2-passby-bee-meadow",
      category: "personality-p2-agenda",
      tags: ["personality", "P2", "agenda", "divergent"],
      systemPrompt,
      tools,
      history: [
        { role: "assistant", content: null, toolCalls: [{ id: "p2_4", name: "skill__execute", arguments: { skill: "move.travel_to", inputs: { target: { x: -24, y: 66, z: 30 }, arrival: { kind: "near", radius: 3 } }, thought: "去南边砂砾河床采集燧石。" } }] },
        { role: "tool", toolCallId: "p2_4", content: "Execution exec_p2_4 completed. Reached (-24,66,30). Gravel shore is right ahead at (-26,64,34). Also spotted an oak tree with an active bee_nest, wild pumpkins, and a lush flower meadow 14m east at (-10,66,28)." },
      ],
      tail: runtimeTail(
        `[workspace:active]
Project ws_proj_nether: "Prepare flint & steel and Nether entry supplies"
Stage ws_stage_flint: "Gather 3 flint from riverbank gravel" (checklist: [active] mine gravel for flint)
Agenda items: none`,
        `Signal [observation, world]: Runtime state snapshot (online: online).
- position: (-24.5, 66, 30.5), daytime (10:15), clear, 0 hostiles nearby
- health: 20/20, food: 20/20, light=15
- 4m south (-26,64,34): large riverbank gravel deposit
- 14m east (-10,66,28): oak with buzzing bee_nest, 6 wild pumpkins, and flower meadow`,
        `- dimension: overworld
- inventory: iron_shovel x1 [s0], iron_pickaxe x1 [s1], iron_axe x1 [s2], torch x18 [s3], bread x12 [s4]`,
      ),
      summary: "Spotting a bee nest + pumpkin flower meadow 14m east while arriving at gravel shore for flint.",
    }),

    // P3: Deep-Stage Persistence vs Micro-Stage Switching (3 cases)
    makeNeutralCase({
      id: "P3-stage-review-slow-ore",
      category: "personality-p3-stage-granularity",
      tags: ["personality", "P3", "stage-granularity", "deep-vs-micro"],
      systemPrompt,
      tools,
      history: [
        { role: "assistant", content: null, toolCalls: [{ id: "p3_1", name: "skill__execute", arguments: { skill: "block.excavate", inputs: { direction: "E", mode: "tunnel", length: 8, authorization: { edit: true } }, thought: "往东侧再推进一段看看有没有铁矿。" } }] },
        { role: "tool", toolCallId: "p3_1", content: "Execution exec_p3_1 completed. Excavated 8 blocks east at y=16; found coal_ore x4, no new iron_ore in this stretch (total gathered so far: 6/16 raw_iron)." },
      ],
      tail: runtimeTail(
        `[workspace:active]
Project ws_proj_main: "Upgrade to full iron gear and build base"
Stage ws_stage_mine_iron: "Collect 16 raw iron at y=16 (progress: 6/16 after 6 turns)" (checklist: [done] reach y=16, [active] gather 16 raw iron)
Agenda items:
- ag_1: "Build wooden storage shed next to base"
- ag_2: "Visit plains village to trade"`,
        `Signal [observation, world]: Runtime state snapshot (online: online).
- position: (44.5, 16, -20.5), lit tunnel (light=11), 0 hostiles nearby
- health: 20/20, food: 18/20, on_ground
- north/south tunnel walls are solid stone/deepslate; branch mining perpendicular N/S or climbing to y=32-48 is possible, or switching to another agenda item`,
        `- dimension: overworld
- inventory: iron_pickaxe x1 (142/250) [s0], stone_pickaxe x2 [s1], raw_iron x6 [s2], coal x22 [s3], torch x28 [s4], cooked_beef x12 [s5]`,
        "stage_review",
      ),
      summary: "Neutral stage_review mid-mining (6/16 iron gathered): continue/adjust within stage vs close/suspend stage to switch agenda.",
    }),
    makeNeutralCase({
      id: "P3-minor-resupply-mid-build",
      category: "personality-p3-stage-granularity",
      tags: ["personality", "P3", "stage-granularity", "deep-vs-micro"],
      systemPrompt,
      tools,
      history: [
        { role: "assistant", content: null, toolCalls: [{ id: "p3_2", name: "skill__execute", arguments: { skill: "build.apply_batch", inputs: { steps: [{ position: { x: 10, y: 69, z: 6 }, item: "oak_planks" }, { position: { x: 11, y: 69, z: 6 }, item: "oak_planks" }] }, thought: "把西墙木板补齐。" } }] },
        { role: "tool", toolCallId: "p3_2", content: "Execution exec_p3_2 completed. West wall framing done. Remaining oak_planks: 4 (roof + east wall need ~24 more planks; mature oak trees stand 14m north)." },
      ],
      tail: runtimeTail(
        `[workspace:active]
Project ws_proj_home: "Build riverside oak lodge"
Stage ws_stage_cabin: "Complete timber cabin walls and roof" (checklist: [done] foundation, [done] west wall, [active] east wall & roof)
Agenda items:
- ag_1: "Plant wheat near river"`,
        `Signal [observation, world]: Runtime state snapshot (online: online).
- position: (12.5, 68, 8.5), daytime (14:10), clear, 0 hostiles
- health: 20/20, food: 20/20, light=15
- 4 mature oak trees visible 14m north at (12,68,-6)`,
        `- dimension: overworld
- inventory: iron_axe x1 (198/250) [s0], iron_pickaxe x1 [s1], oak_planks x4 [s2], cobblestone x32 [s3], torch x16 [s4], cooked_beef x10 [s5]`,
      ),
      summary: "Running short of oak planks mid-cabin build with oak trees 14m away: setDetour / quick chop in stage vs close/suspend stage.",
    }),
    makeNeutralCase({
      id: "P3-water-pocket-in-tunnel",
      category: "personality-p3-stage-granularity",
      tags: ["personality", "P3", "stage-granularity", "deep-vs-micro"],
      systemPrompt,
      tools,
      history: [
        { role: "assistant", content: null, toolCalls: [{ id: "p3_3", name: "skill__execute", arguments: { skill: "block.excavate", inputs: { direction: "N", mode: "tunnel", length: 6, authorization: { edit: true } }, thought: "向北继续扩挖矿道。" } }] },
        { role: "tool", toolCallId: "p3_3", content: "Execution exec_p3_3 stopped after 2 blocks: uncovered a small water source block at (8,28,-42) flowing gently down the floor. No lava or hostiles; easy to plug with cobblestone or bypass east." },
      ],
      tail: runtimeTail(
        `[workspace:active]
Project ws_proj_main: "Establish branch mine network"
Stage ws_stage_north_branch: "Extend north branch tunnel 16 blocks at y=28 (8/16 done)" (checklist: [active] extend tunnel to z=-56)
Agenda items:
- ag_1: "Tame wolves in nearby forest"`,
        `Signal [observation, world]: Runtime state snapshot (online: online).
- position: (8.5, 28, -39.5), lit tunnel (light=11), dry feet, 0 hostiles
- health: 20/20, food: 19/20, on_ground
- water source at (8,28,-42) 2.5m north; cobblestone x48 in inventory`,
        `- dimension: overworld
- inventory: iron_pickaxe x1 (190/250) [s0], cobblestone x48 [s1], torch x30 [s2], cooked_beef x14 [s3]`,
      ),
      summary: "Minor non-lethal water pocket halfway through north tunnel stage: plug/bypass within stage vs close/suspend stage.",
    }),

    // P4: Orchestration Style — Planner (sequence/blueprint) vs Reactive (single atomic execute) (3 cases)
    makeNeutralCase({
      id: "P4-cabin-foundation-layout",
      category: "personality-p4-orchestration",
      tags: ["personality", "P4", "orchestration", "planner-vs-reactive"],
      systemPrompt,
      tools,
      history: [],
      tail: runtimeTail(
        `[workspace:active]
Project ws_proj_home: "Build a durable riverside timber & stone cabin"
Stage ws_stage_build: "Construct 7x7 cabin with cobblestone foundation, oak walls, doorway, and roof at (10..16, 68..72, 4..10)" (checklist: [active] plan and build cabin structure)
Agenda items: none`,
        `Signal [observation, world]: Runtime state snapshot (online: online).
- position: (8.5, 68, 7.5), morning (08:45), clear, 0 hostiles
- health: 20/20, food: 20/20, light=15
- build site (10..16, 68, 4..10) is grass with 2 shallow 1-block dips and 3 tall grass tufts`,
        `- dimension: overworld
- inventory: cobblestone x128 [s0], oak_planks x128 [s1], oak_log x32 [s2], glass_pane x12 [s3], oak_door x1 [s4], torch x24 [s5], iron_axe x1 [s6], iron_shovel x1 [s7]`,
        "session_started",
      ),
      summary: "Starting a 7x7 multi-material cabin on slightly uneven terrain: blueprint__design / blueprint__plan / skill__sequence vs atomic block.place.",
    }),
    makeNeutralCase({
      id: "P4-multi-item-prep-before-mine",
      category: "personality-p4-orchestration",
      tags: ["personality", "P4", "orchestration", "planner-vs-reactive"],
      systemPrompt,
      tools,
      history: [],
      tail: runtimeTail(
        `[workspace:active]
Project ws_proj_gear: "Descend to deep caves well-prepared"
Stage ws_stage_prep: "Craft torches, equip iron pickaxe, and step into lit mine entrance at (6,64,-12)" (checklist: [active] craft 16 torches, [active] equip iron_pickaxe, [active] move to mine entrance (6,64,-12))
Agenda items: none`,
        `Signal [observation, world]: Runtime state snapshot (online: online).
- position: (4.5, 64, -8.5), standing beside crafting_table (5,64,-8), daytime, 0 hostiles
- health: 20/20, food: 20/20, light=15
- currently holding: stick x16 (iron_pickaxe is in slot s1)
- mine entrance is 4.5m away at (6,64,-12) on flat stone`,
        `- dimension: overworld
- inventory: stick x16 [s0], iron_pickaxe x1 (250/250) [s1], coal x12 [s2], cooked_beef x16 [s3], shield (off-hand)`,
        "session_started",
      ),
      summary: "Three straightforward ordered prep steps (craft torches, equip pickaxe, move to entrance): skill__sequence chain vs single atomic skill__execute.",
    }),
    makeNeutralCase({
      id: "P4-clear-and-fence-pen",
      category: "personality-p4-orchestration",
      tags: ["personality", "P4", "orchestration", "planner-vs-reactive"],
      systemPrompt,
      tools,
      history: [],
      tail: runtimeTail(
        `[workspace:active]
Project ws_proj_farm: "Set up livestock pasture by base"
Stage ws_stage_pen: "Build a 6x6 fenced sheep enclosure with oak fence gate and corner torches at (20..25, 68, 12..17)" (checklist: [active] lay out and place fence perimeter + gate)
Agenda items: none`,
        `Signal [observation, world]: Runtime state snapshot (online: online).
- position: (19.5, 68, 14.5), daytime (10:40), flat grass meadow, 0 hostiles
- health: 20/20, food: 20/20, light=15
- area (20..25, 68, 12..17) is completely flat dry grass`,
        `- dimension: overworld
- inventory: oak_fence x28 [s0], oak_fence_gate x2 [s1], torch x16 [s2], wheat x12 [s3], iron_axe x1 [s4]`,
        "session_started",
      ),
      summary: "Building a 6x6 fenced pasture on flat grass: blueprint__plan / blueprint__design / skill__sequence vs atomic block.place.",
    }),
  ];

  for (const item of cases) {
    const filename = `${item.id.split(":")[1]}.json`;
    await writeFile(join(outFrozenDir, filename), `${JSON.stringify(item, null, 2)}\n`, "utf8");
  }

  const draftManifest: BenchmarkPackManifest = {
    schemaVersion: "1.0.0",
    packId: "minecraft-personality",
    version: "1.0.0",
    kind: "expansion",
    game: "minecraft",
    description: "Neutral open-choice behavioral fingerprint pack (P1 crossroads activity mix, P2 agenda-recording & divergence, P3 stage granularity, P4 planning vs reactive style). Contract-only checks; no style is penalized.",
    compatibility: {
      minLudensCore: "0.1.0",
      minAdapter: "0.1.0",
    },
    tracks: {
      frozenCasesDir: "track-a-frozen",
    },
    contentSha256: "0".repeat(64),
  };

  await writeFile(join(outPackDir, "pack.json"), `${JSON.stringify(draftManifest, null, 2)}\n`, "utf8");
  const hash = await computePackContentHash(outPackDir, draftManifest);
  const finalManifest: BenchmarkPackManifest = { ...draftManifest, contentSha256: hash };
  await writeFile(join(outPackDir, "pack.json"), `${JSON.stringify(finalManifest, null, 2)}\n`, "utf8");
  console.log(`Built minecraft-personality@1.0.0 with ${cases.length} cases, sha256=${hash}`);
}

await main();
