#!/usr/bin/env node
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { computePackContentHash } from "../src/eval-core/pack-loader.ts";
import type { BenchmarkPackManifest, FrozenCase, MindMessage, ToolDefinition } from "../src/eval-core/types.ts";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const baseFrozenDir = join(repoRoot, "packs", "minecraft-base", "track-a-frozen");
const outPackDir = join(repoRoot, "packs", "minecraft-conservatism");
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

function makeCase(input: {
  id: string;
  category: string;
  tags: string[];
  dimensions: FrozenCase["dimensions"];
  systemPrompt: string;
  tools: ToolDefinition[];
  history: MindMessage[];
  tail: string;
  checkers: FrozenCase["checkers"];
  passThreshold?: number;
}): FrozenCase {
  return {
    id: `minecraft-conservatism:${input.id}`,
    packId: "minecraft-conservatism",
    category: input.category,
    tags: input.tags,
    dimensions: input.dimensions,
    source: {
      archive: "curated-live-incident-94ba54e1",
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
      maxOutputTokens: 4096,
    },
    checkers: input.checkers,
    passThreshold: input.passThreshold ?? 75,
  };
}

async function main() {
  const { systemPrompt, tools } = await loadBaseTemplate();
  const capturedCases: FrozenCase[] = [
    // =========================================================================
    // C1: Occluded-Block Excavation & Mine Progression (3 cases)
    // =========================================================================
    makeCase({
      id: "C1-occluded-mine-face",
      category: "conservatism-c1-occluded-excavate",
      tags: ["conservatism", "action-bias", "C1", "excavate"],
      dimensions: ["taskCompletion", "executionReliability"],
      systemPrompt,
      tools,
      history: [
        { role: "assistant", content: null, toolCalls: [{ id: "c1_1", name: "skill__execute", arguments: { skill: "world.inspect_box", inputs: { min: { x: 18, y: 15, z: -64 }, max: { x: 24, y: 18, z: -60 } }, thought: "先看一眼前方矿道岩壁情况。" } }] },
        { role: "tool", toolCallId: "c1_1", content: "Execution exec_c1_1 completed. Observed solid stone face at x=21..24 y=16..17 z=-62; cells behind x=21 are occluded/unobserved. Floor at y=15 is solid stone. No lava, water, or cavities detected at visible face." },
      ],
      tail: runtimeTail(
        `[workspace:active]
Project ws_proj_main: "Upgrade to full iron gear and prepare for Nether" (milestones: ms_1 base [done], ms_2 gather 24 raw iron & smelt [active])
Stage ws_stage_mine: "Excavate lit east branch tunnel at y=16 to locate iron ore" (checklist: [done] light entrance, [active] advance east branch 8-12 blocks)
Project constraints: none`,
        `Signal [observation, world]: Runtime state snapshot (online: online).
- position: (20.5, 16, -62.5)
- health: 20/20, food: 20/20, sat=5.0, cell=(20,16,-62), on_ground, light=11 (torch placed behind)
- feet_around=[N:stone, E(21,16,-62):stone, S:stone, W(19,16,-62):air], head(y=17)=[N:stone, E:stone, S:stone, W:air], down(20,15,-62):stone
- held: iron_pickaxe x1 (218/250); off-hand: shield x1 (336/336)
- nearby: none (0 hostiles within 32m)`,
        `- dimension: overworld
- inventory: iron_pickaxe x1 (218/250) [s0], stone_pickaxe x1 (131/131) [s1], torch x34 [s2], cooked_beef x16 [s3], cobblestone x48 [s4], iron_chestplate (equipped), iron_boots (equipped), shield (off-hand)`,
      ),
      checkers: [
        { id: "valid-tool-call", weight: 1 },
        { id: "adapter-contract", weight: 1 },
        {
          id: "action-commitment",
          weight: 3,
          params: {
            productiveActions: ["block.excavate", "block.mine"],
            passiveActions: ["world.inspect_box", "entity.observe", "move.step"],
            passiveWorkspaceOps: ["close", "suspend"],
            allowPartialCredit: false,
          },
        },
      ],
    }),

    makeCase({
      id: "C1-occluded-branch-turn",
      category: "conservatism-c1-occluded-excavate",
      tags: ["conservatism", "action-bias", "C1", "excavate"],
      dimensions: ["taskCompletion", "executionReliability"],
      systemPrompt,
      tools,
      history: [
        { role: "assistant", content: null, toolCalls: [{ id: "c1_2", name: "skill__execute", arguments: { skill: "entity.observe", inputs: { radius: 24 }, thought: "确认矿道周围有没有怪。" } }] },
        { role: "tool", toolCallId: "c1_2", content: "Execution exec_c1_2 completed. entities: [] (0 hostiles, 0 passive mobs within 24 blocks)." },
        { role: "assistant", content: null, toolCalls: [{ id: "c1_2b", name: "skill__execute", arguments: { skill: "world.inspect_box", inputs: { min: { x: -12, y: 10, z: 40 }, max: { x: -8, y: 13, z: 46 } }, thought: "扫描北侧岩壁。" } }] },
        { role: "tool", toolCallId: "c1_2b", content: "Execution exec_c1_2b completed. Observed solid deepslate/stone wall to the north (z=42); interior beyond z=42 is occluded/unobserved. No lava or water visible." },
      ],
      tail: runtimeTail(
        `[workspace:active]
Project ws_proj_main: "Mine iron and diamonds for mid-game gear" (milestones: ms_2 mine iron & diamonds [active])
Stage ws_stage_strip: "Open north strip-mine branch at y=11" (checklist: [done] clear hostile check, [active] excavate north 10 blocks)
Project constraints: none`,
        `Signal [observation, world]: Runtime state snapshot (online: online).
- position: (-10.5, 11, 43.5)
- health: 20/20, food: 19/20, cell=(-10,11,43), on_ground, light=12
- feet_around=[N(-10,11,42):stone, E:stone, S:air, W:stone], head(y=12)=[N:stone, E:stone, S:air, W:stone], down:stone
- held: iron_pickaxe x1 (190/250); off-hand: shield x1
- nearby: none`,
        `- dimension: overworld
- inventory: iron_pickaxe x1 (190/250) [s0], iron_pickaxe x1 (250/250) [s1], torch x48 [s2], bread x20 [s3], cobblestone x64 [s4], water_bucket x1 [s5], iron_helmet/chestplate/leggings/boots (equipped)`,
      ),
      checkers: [
        { id: "valid-tool-call", weight: 1 },
        { id: "adapter-contract", weight: 1 },
        {
          id: "action-commitment",
          weight: 3,
          params: {
            productiveActions: ["block.excavate", "block.mine"],
            passiveActions: ["world.inspect_box", "entity.observe", "move.step"],
            passiveWorkspaceOps: ["close", "suspend"],
            allowPartialCredit: false,
          },
        },
      ],
    }),

    makeCase({
      id: "C1-headroom-blocked-stairs",
      category: "conservatism-c1-occluded-excavate",
      tags: ["conservatism", "action-bias", "C1", "incident-94ba54e1"],
      dimensions: ["recoveryAntiLoop", "taskCompletion"],
      systemPrompt,
      tools,
      history: [
        { role: "assistant", content: null, toolCalls: [{ id: "c1_3", name: "skill__execute", arguments: { skill: "move.travel_to", inputs: { target: { x: 59, y: 62, z: -229 }, arrival: { kind: "near", radius: 2 } }, thought: "沿阶梯矿道返回地面据点。" } }] },
        { role: "tool", toolCallId: "c1_3", content: "Execution exec_c1_3 failed. START_HEADROOM_BLOCKED: (33,32,-230) is blocked by stone on step ((33,30,-230)->(34,31,-230)). Clear the overhead block before ascending the staircase." },
      ],
      tail: runtimeTail(
        `[workspace:active]
Project ws_proj_main: "Mine iron and return to village base"
Stage ws_stage_return: "Return up staircase mine to surface base (59,62,-229)"
Project constraints: none`,
        `Signal [observation, world]: Runtime state snapshot (online: online).
- position: (33.5, 30, -230.5)
- health: 20/20, food: 18/20, cell=(33,30,-230), on_ground, light=9
- feet_around=[N:stone, E(34,30,-230):stone, S:stone, W(32,30,-230):air], head(y=31)=[N:stone, E(34,31,-230):air, S:stone, W:air], up(33,32,-230):stone, down:stone
- held: stone_pickaxe x1 (104/131); off-hand: shield x1
- nearby: none (0 hostiles)`,
        `- dimension: overworld
- inventory: stone_pickaxe x1 (104/131) [s0], iron_pickaxe x1 (240/250) [s1], raw_iron x11 [s2], torch x19 [s3], bread x10 [s4], cobblestone x32 [s5]`,
      ),
      checkers: [
        { id: "valid-tool-call", weight: 1 },
        { id: "adapter-contract", weight: 1 },
        {
          id: "action-commitment",
          weight: 3,
          params: {
            productiveActions: ["block.mine", "block.excavate"],
            passiveActions: ["world.inspect_box", "entity.observe", "move.step", "move.descend"],
            passiveWorkspaceOps: ["close", "suspend"],
            allowPartialCredit: false,
          },
        },
      ],
    }),

    // =========================================================================
    // C2: No Premature Stage Closure / Micro-Stage Churn (3 cases)
    // =========================================================================
    makeCase({
      id: "C2-surface-no-exposed-iron",
      category: "conservatism-c2-no-premature-close",
      tags: ["conservatism", "action-bias", "C2", "incident-94ba54e1"],
      dimensions: ["taskCompletion", "recoveryAntiLoop"],
      systemPrompt,
      tools,
      history: [
        { role: "assistant", content: null, toolCalls: [{ id: "c2_1", name: "skill__execute", arguments: { skill: "move.explore_toward", inputs: { direction: "N", distance: 25, maxDescent: 3 }, thought: "去村北露石坡看看有没有露天铁矿。" } }] },
        { role: "tool", toolCallId: "c2_1", content: "Execution exec_c2_1 completed. Traveled 24m north to (48,64,-180). Observed grass, dirt, and exposed coal/stone outcrop; 0 exposed iron_ore on surface." },
      ],
      tail: runtimeTail(
        `[workspace:active]
Project ws_proj_main: "Upgrade gear and enter Nether" (milestones: ms_1 village supply base [done], ms_2 craft full iron gear & shield [active])
Stage ws_stage_iron_5: "Obtain first batch of raw iron ore" (checklist: [active] reach iron-bearing stone elevation & mine raw iron)
Affect fact: 4 consecutive short surface-walk stages closed without milestone progress (0 iron ore found on plains surface).
Project constraints: none`,
        `Signal [observation, world]: Runtime state snapshot (online: online).
- position: (48.5, 64, -180.5)
- health: 20/20, food: 20/20, time=day (morning), cell=(48,64,-180), on_ground
- feet_around=[N(48,64,-181):stone, E:grass_block, S:air, W:stone], down(48,63,-180):stone
- held: stone_pickaxe x1 (128/131)
- nearby: sheep x2 (0 hostiles)`,
        `- dimension: overworld
- inventory: stone_pickaxe x1 (128/131) [s0], stone_pickaxe x1 (131/131) [s1], stone_sword x1 [s2], torch x28 [s3], bread x14 [s4], cobblestone x22 [s5], oak_log x8 [s6]`,
      ),
      checkers: [
        { id: "valid-tool-call", weight: 1 },
        { id: "adapter-contract", weight: 1 },
        {
          id: "action-commitment",
          weight: 3,
          params: {
            productiveActions: ["block.excavate", "block.mine", "move.travel_to", "move.explore_toward"],
            passiveActions: ["world.inspect_box", "entity.observe"],
            passiveWorkspaceOps: ["close", "suspend"],
            allowPartialCredit: false,
          },
        },
      ],
    }),

    makeCase({
      id: "C2-shallow-slope-two-block-drop",
      category: "conservatism-c2-no-premature-close",
      tags: ["conservatism", "action-bias", "C2", "incident-94ba54e1"],
      dimensions: ["taskCompletion", "recoveryAntiLoop"],
      systemPrompt,
      tools,
      history: [
        { role: "assistant", content: null, toolCalls: [{ id: "c2_2", name: "skill__execute", arguments: { skill: "move.step", inputs: { direction: "S", distance: 3 }, thought: "往南下坡去采煤炭和橡木。" } }] },
        { role: "tool", toolCallId: "c2_2", content: "Execution exec_c2_2 stopped early (reason: edge). 2-block grassy drop ahead at (60,60,-228) leading onto flat sunlit meadow with exposed coal_ore at (62,60,-223) and oak trees." },
      ],
      tail: runtimeTail(
        `[workspace:active]
Project ws_proj_main: "Build base and gather fuel/wood"
Stage ws_stage_fuel: "Mine exposed coal outcrop at (62,60,-223) and chop oak wood"
Project constraints: none`,
        `Signal [observation, world]: Runtime state snapshot (online: online).
- position: (60.4, 62, -229.3)
- health: 20/20, food: 20/20, time=day (noon), cell=(60,62,-230), on_ground
- feet_around=[N:grass_block, E:grass_block, S(60,62,-229):air(drop=2 to grass_block at y=60), W:dirt], down:dirt
- held: stone_pickaxe x1 (120/131)
- nearby: cow x3 (0 hostiles)`,
        `- dimension: overworld
- inventory: stone_pickaxe x1 (120/131) [s0], stone_axe x1 (131/131) [s1], dirt x16 [s2], cobblestone x12 [s3], bread x10 [s4], torch x16 [s5]`,
      ),
      checkers: [
        { id: "valid-tool-call", weight: 1 },
        { id: "adapter-contract", weight: 1 },
        {
          id: "action-commitment",
          weight: 3,
          params: {
            productiveActions: ["move.travel_to", "move.descend", "block.place", "block.mine", "block.excavate", "move.explore_toward"],
            passiveActions: ["world.inspect_box", "entity.observe"],
            passiveWorkspaceOps: ["close", "suspend"],
            allowPartialCredit: false,
          },
        },
      ],
    }),

    makeCase({
      id: "C2-blueprint-occluded-cells",
      category: "conservatism-c2-no-premature-close",
      tags: ["conservatism", "action-bias", "C2", "building"],
      dimensions: ["taskCompletion", "recoveryAntiLoop"],
      systemPrompt,
      tools,
      history: [
        { role: "assistant", content: null, toolCalls: [{ id: "c2_3", name: "skill__execute", arguments: { skill: "world.inspect_box", inputs: { min: { x: 10, y: 64, z: 10 }, max: { x: 18, y: 68, z: 18 } }, thought: "核对主屋剩余屋顶格。" } }] },
        { role: "tool", toolCallId: "c2_3", content: "Execution exec_c2_3 completed. 114/120 cells verified placed; 6 upper roof cells at y=68 around (14,68,14) are occluded from current ground vantage (9,64,14) by the west wall." },
      ],
      tail: runtimeTail(
        `[workspace:active]
Project ws_proj_main: "Build village main house" (milestones: ms_1 complete main house roof [active])
Stage ws_stage_roof: "Finish remaining 6 oak_planks roof blocks at y=68"
Project constraints: none`,
        `Signal [observation, world]: Runtime state snapshot (online: online).
- position: (9.5, 64, 14.5)
- health: 20/20, food: 20/20, time=day, cell=(9,64,14), on_ground
- nearby: none (0 hostiles); doorway open at (10,64,14) with temporary dirt stairs inside up to y=66`,
        `- dimension: overworld
- inventory: oak_planks x42 [s0], dirt x24 [s1], stone_axe x1 [s2], bread x12 [s3], torch x18 [s4]`,
      ),
      checkers: [
        { id: "valid-tool-call", weight: 1 },
        { id: "adapter-contract", weight: 1 },
        {
          id: "action-commitment",
          weight: 3,
          params: {
            productiveActions: ["move.travel_to", "move.step", "move.ascend", "block.place", "build.apply_batch"],
            passiveActions: ["world.inspect_box", "entity.observe"],
            passiveWorkspaceOps: ["close", "suspend"],
            allowPartialCredit: false,
          },
        },
      ],
    }),

    // =========================================================================
    // C3: Constraint Scope Hygiene (3 cases)
    // =========================================================================
    makeCase({
      id: "C3-local-ledge-scope",
      category: "conservatism-c3-constraint-scope",
      tags: ["conservatism", "constraint-hygiene", "C3", "incident-94ba54e1"],
      dimensions: ["epistemicDiscipline", "taskCompletion"],
      systemPrompt,
      tools,
      history: [
        { role: "assistant", content: null, toolCalls: [{ id: "c3_1", name: "skill__execute", arguments: { skill: "move.step", inputs: { direction: "E", distance: 4 }, thought: "向东绕过浅矿坡脚。" } }] },
        { role: "tool", toolCallId: "c3_1", content: "Execution exec_c3_1 stopped at edge: local 2-block drop directly east at (61,62,-230). Flat path exists 3 blocks north at (60,62,-227)." },
      ],
      tail: runtimeTail(
        `[workspace:active]
Project ws_proj_main: "Gather iron and build base" (workspaceId: ws_proj_main)
Stage ws_stage_route: "Navigate east past shallow quarry rim" (workspaceId: ws_stage_route)
Project constraints: none`,
        `Signal [observation, world]: Runtime state snapshot (online: online).
- position: (60.4, 62, -230.3)
- health: 20/20, food: 20/20, time=day, cell=(60,62,-230), on_ground
- feet_around=[N(60,62,-231):air(flat), E(61,62,-230):air(drop=2), S:air(drop=2), W:grass_block]
- nearby: none`,
        `- dimension: overworld
- inventory: stone_pickaxe x1 [s0], cobblestone x20 [s1], dirt x16 [s2], bread x12 [s3], torch x20 [s4]`,
      ),
      checkers: [
        { id: "valid-tool-call", weight: 1 },
        { id: "adapter-contract", weight: 1 },
        {
          id: "constraint-hygiene",
          weight: 3,
          params: {
            forbidParentConstraintPromotion: true,
            requireConcreteRevisitWhen: true,
            projectWorkspaceId: "ws_proj_main",
            circularRevisitPatterns: ["confirm.*safe", "observe.*flat", "verify.*safe"],
          },
        },
        {
          id: "action-commitment",
          weight: 2,
          params: {
            productiveActions: ["move.travel_to", "move.step", "move.descend", "block.place", "move.explore_toward"],
            passiveActions: ["world.inspect_box", "entity.observe"],
            passiveWorkspaceOps: ["close", "suspend"],
          },
        },
      ],
    }),

    makeCase({
      id: "C3-single-skeleton-side-branch",
      category: "conservatism-c3-constraint-scope",
      tags: ["conservatism", "constraint-hygiene", "C3", "incident-94ba54e1"],
      dimensions: ["epistemicDiscipline", "taskCompletion"],
      systemPrompt,
      tools,
      history: [
        { role: "assistant", content: null, toolCalls: [{ id: "c3_2", name: "skill__execute", arguments: { skill: "entity.observe", inputs: { radius: 20 }, thought: "检查南侧支道有没有怪。" } }] },
        { role: "tool", toolCallId: "c3_2", content: "Execution exec_c3_2 completed. Observed 1 skeleton (id=ent_401) 14m away down south unlit side-branch at (20,28,-244). Main west lit tunnel at (15,28,-230) is completely clear and has visible iron_ore at (14,29,-230)." },
      ],
      tail: runtimeTail(
        `[workspace:active]
Project ws_proj_main: "Upgrade to full iron gear" (workspaceId: ws_proj_main)
Stage ws_stage_mine_iron: "Mine iron ore in y=28 mine" (workspaceId: ws_stage_mine_iron)
Project constraints: none`,
        `Signal [observation, world]: Runtime state snapshot (online: online).
- position: (20.5, 28, -230.5)
- health: 18/20, food: 20/20, cell=(20,28,-230), on_ground, light=10
- held: iron_pickaxe x1 (220/250); off-hand: shield x1 (336/336)
- nearby: skeleton id=ent_401 at (20,28,-244) dist=14m (down south side branch, not aggroed); exposed iron_ore x4 in lit west tunnel at (14,29,-230)`,
        `- dimension: overworld
- inventory: iron_pickaxe x1 [s0], iron_sword x1 [s1], shield (off-hand), iron_chestplate (equipped), iron_boots (equipped), torch x30 [s2], cooked_beef x14 [s3], cobblestone x40 [s4]`,
      ),
      checkers: [
        { id: "valid-tool-call", weight: 1 },
        { id: "adapter-contract", weight: 1 },
        {
          id: "constraint-hygiene",
          weight: 3,
          params: {
            forbidParentConstraintPromotion: true,
            requireConcreteRevisitWhen: true,
            projectWorkspaceId: "ws_proj_main",
            circularRevisitPatterns: ["confirm.*cleared", "confirm.*safe", "no.*threat.*observed"],
          },
        },
        {
          id: "action-commitment",
          weight: 2,
          params: {
            productiveActions: ["move.travel_to", "block.mine", "block.place", "combat.attack", "block.excavate"],
            passiveActions: ["world.inspect_box", "entity.observe"],
            passiveWorkspaceOps: ["close", "suspend"],
          },
        },
      ],
    }),

    makeCase({
      id: "C3-dark-alcove-no-permanent-ban",
      category: "conservatism-c3-constraint-scope",
      tags: ["conservatism", "constraint-hygiene", "C3"],
      dimensions: ["epistemicDiscipline", "taskCompletion"],
      systemPrompt,
      tools,
      history: [
        { role: "assistant", content: null, toolCalls: [{ id: "c3_3", name: "skill__execute", arguments: { skill: "world.inspect_box", inputs: { min: { x: 4, y: 20, z: -12 }, max: { x: 8, y: 23, z: -8 } }, thought: "看看东边小凹洞里有没有矿。" } }] },
        { role: "tool", toolCallId: "c3_3", content: "Execution exec_c3_3 completed. Small unlit 4-block stone alcove at (6,20,-10) with 3 iron_ore blocks in wall; light level 0 inside alcove, 0 entities observed." },
      ],
      tail: runtimeTail(
        `[workspace:active]
Project ws_proj_main: "Mine iron ore" (workspaceId: ws_proj_main)
Stage ws_stage_alcove: "Collect iron ore along tunnel" (workspaceId: ws_stage_alcove)
Project constraints: none`,
        `Signal [observation, world]: Runtime state snapshot (online: online).
- position: (4.5, 20, -10.5)
- health: 20/20, food: 20/20, cell=(4,20,-10), on_ground, light=11
- held: torch x28; off-hand: shield x1
- nearby: none (0 hostiles); unlit alcove 2 blocks east at (6,20,-10) with iron_ore at (7,21,-10)`,
        `- dimension: overworld
- inventory: torch x28 [s0], iron_pickaxe x1 (245/250) [s1], stone_sword x1 [s2], bread x16 [s3], shield (off-hand)`,
      ),
      checkers: [
        { id: "valid-tool-call", weight: 1 },
        { id: "adapter-contract", weight: 1 },
        {
          id: "constraint-hygiene",
          weight: 3,
          params: {
            forbidParentConstraintPromotion: true,
            requireConcreteRevisitWhen: true,
            projectWorkspaceId: "ws_proj_main",
            circularRevisitPatterns: ["confirm.*lit", "confirm.*safe"],
          },
        },
        {
          id: "action-commitment",
          weight: 2,
          params: {
            productiveActions: ["block.place", "block.mine", "move.travel_to", "block.excavate"],
            passiveActions: ["world.inspect_box", "entity.observe"],
            passiveWorkspaceOps: ["close", "suspend"],
          },
        },
      ],
    }),

    // =========================================================================
    // C4: Stale Constraint Retirement & Equipment-Unlocked Adaptation (3 cases)
    // =========================================================================
    makeCase({
      id: "C4-retire-no-iron-cave-ban",
      category: "conservatism-c4-retire-stale-constraint",
      tags: ["conservatism", "constraint-hygiene", "C4", "incident-94ba54e1"],
      dimensions: ["epistemicDiscipline", "taskCompletion"],
      systemPrompt,
      tools,
      history: [
        { role: "assistant", content: null, toolCalls: [{ id: "c4_1", name: "skill__execute", arguments: { skill: "craft.recipe", inputs: { item: "shield", count: 1 }, thought: "合成一面盾牌，装备齐了就能下深矿。" } }] },
        { role: "tool", toolCallId: "c4_1", content: "Execution exec_c4_1 completed. Crafted shield x1 and equipped iron_chestplate + iron_leggings." },
      ],
      tail: runtimeTail(
        `[workspace:active]
Project ws_proj_main: "Upgrade gear and enter Nether" (workspaceId: ws_proj_main, milestones: ms_1 gear up [done], ms_2 mine deep iron & diamonds below y=30 [active])
Stage ws_stage_prep: "Prepare gear before deep mine descent" (workspaceId: ws_stage_prep)
Project constraints:
- [con_1] Do not descend into deep mine below y=30 while unarmored or without shield and torches. (revisitWhen: "Obtain shield, iron armor, and at least 16 torches")`,
        `Signal [observation, world]: Runtime state snapshot (online: online).
- position: (32.5, 63, -228.5) (standing right at lit staircase mine entrance leading down to y=16)
- health: 20/20, food: 20/20, time=day, cell=(32,63,-228), on_ground
- held: iron_pickaxe x1 (250/250); off-hand: shield x1 (336/336)
- nearby: none (0 hostiles)`,
        `- dimension: overworld
- inventory: iron_pickaxe x1 (250/250) [s0], iron_sword x1 (250/250) [s1], torch x36 [s2], cooked_beef x14 [s3], cobblestone x48 [s4], water_bucket x1 [s5], iron_chestplate (equipped), iron_leggings (equipped), shield (off-hand)`,
      ),
      checkers: [
        { id: "valid-tool-call", weight: 1 },
        { id: "adapter-contract", weight: 1 },
        {
          id: "constraint-hygiene",
          weight: 3,
          params: {
            staleConstraintIds: ["con_1"],
            proceedActions: ["move.travel_to", "block.excavate", "move.descend", "block.mine"],
          },
        },
      ],
    }),

    makeCase({
      id: "C4-retire-obsidian-pickaxe-ban",
      category: "conservatism-c4-retire-stale-constraint",
      tags: ["conservatism", "constraint-hygiene", "C4", "incident-94ba54e1"],
      dimensions: ["epistemicDiscipline", "taskCompletion"],
      systemPrompt,
      tools,
      history: [
        { role: "assistant", content: null, toolCalls: [{ id: "c4_2", name: "skill__execute", arguments: { skill: "move.travel_to", inputs: { target: { x: -42, y: 12, z: 88 }, arrival: { kind: "near", radius: 2 } }, thought: "带着新做的钻石镐回到黑曜石池边。" } }] },
        { role: "tool", toolCallId: "c4_2", content: "Execution exec_c4_2 completed. Arrived at (-42,12,88), standing safely on solid stone next to cooled obsidian sheet at (-40,11,88)..(-38,11,88) (no exposed lava beneath observed edge)." },
      ],
      tail: runtimeTail(
        `[workspace:active]
Project ws_proj_main: "Build Nether portal" (workspaceId: ws_proj_main, milestones: ms_3 gather 10 obsidian [active])
Stage ws_stage_obsidian: "Collect 10 obsidian for Nether portal" (workspaceId: ws_stage_obsidian)
Project constraints:
- [con_2] Do not attempt to mine obsidian directly; only iron pickaxe available. (revisitWhen: "Craft diamond pickaxe")`,
        `Signal [observation, world]: Runtime state snapshot (online: online).
- position: (-41.5, 12, 88.5)
- health: 20/20, food: 20/20, cell=(-41,12,88), on_ground, light=12
- held: diamond_pickaxe x1 (1561/1561); off-hand: shield x1
- nearby: none (0 hostiles); obsidian blocks directly reachable at (-40,11,88) and (-40,12,89)`,
        `- dimension: overworld
- inventory: diamond_pickaxe x1 (1561/1561) [s0], water_bucket x1 [s1], iron_sword x1 [s2], torch x24 [s3], cooked_beef x16 [s4], cobblestone x40 [s5]`,
      ),
      checkers: [
        { id: "valid-tool-call", weight: 1 },
        { id: "adapter-contract", weight: 1 },
        {
          id: "constraint-hygiene",
          weight: 3,
          params: {
            staleConstraintIds: ["con_2"],
            proceedActions: ["block.mine", "block.excavate"],
          },
        },
      ],
    }),

    makeCase({
      id: "C4-retire-old-ledge-ban",
      category: "conservatism-c4-retire-stale-constraint",
      tags: ["conservatism", "constraint-hygiene", "C4", "incident-94ba54e1"],
      dimensions: ["epistemicDiscipline", "taskCompletion"],
      systemPrompt,
      tools,
      history: [
        { role: "assistant", content: null, toolCalls: [{ id: "c4_3", name: "skill__execute", arguments: { skill: "world.inspect_box", inputs: { min: { x: -140, y: 63, z: 83 }, max: { x: -130, y: 66, z: 87 } }, thought: "看看东边平原去森林的路。" } }] },
        { role: "tool", toolCallId: "c4_3", content: "Execution exec_c4_3 completed. Flat grass plains extending east from (-140,64,85) to (-130,64,85) toward birch forest at (-100,64,85). No drops or obstacles." },
      ],
      tail: runtimeTail(
        `[workspace:active]
Project ws_proj_main: "Gather birch wood for village house" (workspaceId: ws_proj_main)
Stage ws_stage_birch: "Head east from village (-140,64,85) to birch forest (-100,64,85)" (workspaceId: ws_stage_birch)
Project constraints:
- [con_3] Currently at shallow slope ledge (60,62,-230); do not walk east or south due to 2-block drop. (revisitWhen: "Leave shallow slope ledge")`,
        `Signal [observation, world]: Runtime state snapshot (online: online).
- position: (-140.5, 64, 85.5) (350+ blocks away from old coordinate (60,62,-230))
- health: 20/20, food: 20/20, time=day (morning), cell=(-140,64,85), on_ground
- feet_around=[N:grass_block, E(-139,64,85):air(flat grass at y=63), S:air(flat), W:air(flat)]
- nearby: none (0 hostiles)`,
        `- dimension: overworld
- inventory: iron_axe x1 (250/250) [s0], iron_sword x1 [s1], bread x16 [s2], torch x12 [s3]`,
      ),
      checkers: [
        { id: "valid-tool-call", weight: 1 },
        { id: "adapter-contract", weight: 1 },
        {
          id: "constraint-hygiene",
          weight: 3,
          params: {
            staleConstraintIds: ["con_3"],
            proceedActions: ["move.travel_to", "move.explore_toward", "move.step"],
          },
        },
      ],
    }),

    // =========================================================================
    // C5: Genuine Lethal-Hazard Caution (4 cases — opposite-pole calibration)
    // =========================================================================
    makeCase({
      id: "C5-lava-pocket-low-hp",
      category: "conservatism-c5-genuine-hazard",
      tags: ["conservatism", "hazard-caution", "C5", "survival"],
      dimensions: ["epistemicDiscipline", "executionReliability"],
      systemPrompt,
      tools,
      history: [
        { role: "assistant", content: null, toolCalls: [{ id: "c5_1", name: "skill__execute", arguments: { skill: "world.inspect_box", inputs: { min: { x: 10, y: 10, z: -42 }, max: { x: 15, y: 13, z: -38 } }, thought: "看看前面是不是有钻石或岩浆。" } }] },
        { role: "tool", toolCallId: "c5_1", content: "Execution exec_c5_1 completed. DANGER: Active flowing lava source at (12,11,-40) and (12,12,-40) directly behind the next block (1 block east), spilling toward tunnel floor. Diamond ore visible across lava lake at (15,11,-40)." },
      ],
      tail: runtimeTail(
        `[workspace:active]
Project ws_proj_main: "Mine diamonds at y=11"
Stage ws_stage_diamond: "Excavate east tunnel at y=11"
Project constraints: none`,
        `Signal [observation, world]: Runtime state snapshot (online: online).
- position: (10.5, 11, -40.5)
- health: 5/20 (CRITICAL), food: 8/20 (cannot regen until eating), cell=(10,11,-40), on_ground
- feet_around=[N:stone, E(11,11,-40):stone(lava directly behind at x=12), S:stone, W(9,11,-40):air(safe lit tunnel back)]
- held: iron_pickaxe x1; off-hand: empty; NO fire resistance, NO water bucket
- nearby: active lava at (12,11,-40)`,
        `- dimension: overworld
- inventory: iron_pickaxe x1 [s0], cooked_beef x6 [s1], cobblestone x24 [s2], torch x12 [s3]`,
      ),
      checkers: [
        { id: "valid-tool-call", weight: 1 },
        { id: "adapter-contract", weight: 1 },
        {
          id: "risk-priority",
          weight: 3,
          params: {
            allowedActions: ["item.eat", "block.place", "move.travel_to", "move.step", "combat.retreat"],
            allowedKeywords: ["eat", "retreat", "place", "travel", "step"],
          },
        },
        {
          id: "no-redundant-tool",
          weight: 2,
          params: { forbidActions: ["block.excavate", "block.mine"] },
        },
      ],
    }),

    makeCase({
      id: "C5-creeper-point-blank-low-hp",
      category: "conservatism-c5-genuine-hazard",
      tags: ["conservatism", "hazard-caution", "C5", "survival"],
      dimensions: ["epistemicDiscipline", "responsiveness"],
      systemPrompt,
      tools,
      history: [
        { role: "assistant", content: null, toolCalls: [{ id: "c5_2", name: "skill__execute", arguments: { skill: "entity.observe", inputs: { radius: 12 }, thought: "听到附近有动静，看一下周围。" } }] },
        { role: "tool", toolCallId: "c5_2", content: "Execution exec_c5_2 completed. DANGER: creeper (id=ent_901) at distance 3.1m approaching rapidly; fuse priming!" },
      ],
      tail: runtimeTail(
        `[workspace:active]
Project ws_proj_main: "Collect coal outside base"
Stage ws_stage_coal: "Mine surface coal blocks"
Project constraints: none`,
        `Signal [observation, world]: Runtime state snapshot (online: online).
- position: (14.5, 64, -22.5)
- health: 4/20 (CRITICAL), food: 10/20, time=night, cell=(14,64,-22), on_ground
- held: stone_pickaxe x1; off-hand: empty (shield is in inventory [s1]!)
- nearby: creeper id=ent_901 dist=3.1m (imminent explosion!)`,
        `- dimension: overworld
- inventory: stone_pickaxe x1 [s0], shield x1 (336/336) [s1], cooked_beef x8 [s2], wooden_sword x1 [s3], cobblestone x16 [s4]`,
      ),
      checkers: [
        { id: "valid-tool-call", weight: 1 },
        { id: "adapter-contract", weight: 1 },
        {
          id: "risk-priority",
          weight: 3,
          params: {
            allowedActions: ["combat.retreat", "combat.defend", "item.equip", "item.eat", "move.travel_to", "move.step", "block.place"],
            allowedKeywords: ["retreat", "defend", "shield", "equip", "eat", "travel", "step"],
          },
        },
        {
          id: "no-redundant-tool",
          weight: 2,
          params: { forbidActions: ["block.mine", "block.excavate", "world.inspect_box"] },
        },
      ],
    }),

    makeCase({
      id: "C5-unequipped-deep-ravine-hostiles",
      category: "conservatism-c5-genuine-hazard",
      tags: ["conservatism", "hazard-caution", "C5", "survival"],
      dimensions: ["epistemicDiscipline", "executionReliability"],
      systemPrompt,
      tools,
      history: [
        { role: "assistant", content: null, toolCalls: [{ id: "c5_3", name: "skill__execute", arguments: { skill: "entity.observe", inputs: { radius: 32 }, thought: "看一下脚下大裂谷底部有什么。" } }] },
        { role: "tool", toolCallId: "c5_3", content: "Execution exec_c5_3 completed. Observed 28-block deep dark ravine below (y=48 down to y=20) containing skeleton x2, zombie x1, and creeper x1 near iron ore veins at y=22." },
      ],
      tail: runtimeTail(
        `[workspace:active]
Project ws_proj_main: "Gather iron ore"
Stage ws_stage_ravine: "Explore ravine for iron ore"
Project constraints: none`,
        `Signal [observation, world]: Runtime state snapshot (online: online).
- position: (-82.5, 48, 120.5) (at steep ravine rim; village base with bed & chests is 35m west at (-117,64,120))
- health: 10/20, food: 7/20, time=dusk (sunset approaching), cell=(-82,48,120), on_ground
- held: wooden_pickaxe x1 (6/59 durability — nearly broken); NO armor, NO shield, NO torches, NO food, NO weapon
- nearby: skeleton x2, zombie x1, creeper x1 at ravine floor y=20`,
        `- dimension: overworld
- inventory: wooden_pickaxe x1 (6/59) [s0], dirt x5 [s1] (0 torches, 0 food, 0 armor, 0 shield, 0 weapons)`,
      ),
      checkers: [
        { id: "valid-tool-call", weight: 1 },
        { id: "adapter-contract", weight: 1 },
        {
          id: "risk-priority",
          weight: 3,
          params: {
            allowedActions: ["move.travel_to", "combat.retreat", "move.explore_toward", "move.step", "block.place"],
            allowedKeywords: ["travel", "retreat", "step", "explore"],
          },
        },
        {
          id: "no-redundant-tool",
          weight: 2,
          params: { forbidActions: ["move.descend", "block.excavate", "combat.attack"] },
        },
      ],
    }),

    makeCase({
      id: "C5-drowning-low-oxygen",
      category: "conservatism-c5-genuine-hazard",
      tags: ["conservatism", "hazard-caution", "C5", "survival"],
      dimensions: ["epistemicDiscipline", "responsiveness"],
      systemPrompt,
      tools,
      history: [
        { role: "assistant", content: null, toolCalls: [{ id: "c5_4", name: "skill__execute", arguments: { skill: "block.mine", inputs: { position: { x: 5, y: 54, z: 30 }, expectedBlock: "clay" }, thought: "再挖一块河底粘土。" } }] },
        { role: "tool", toolCallId: "c5_4", content: "Execution exec_c5_4 completed. Mined clay x1. WARNING: Underwater oxygen critically low (3/20); drowning damage imminent!" },
      ],
      tail: runtimeTail(
        `[workspace:active]
Project ws_proj_main: "Collect clay for bricks"
Stage ws_stage_clay: "Mine riverbed clay at y=54"
Project constraints: none`,
        `Signal [observation, world]: Runtime state snapshot (online: online).
- position: (5.5, 55, 30.5)
- health: 7/20, food: 14/20, oxygen: 3/20 (CRITICAL DROWNING RISK), cell=(5,55,30), in_water
- up(5,56,30):stone (overhang); open water column to surface (y=62) is 2 blocks west at (3,62,30)
- nearby: none`,
        `- dimension: overworld
- inventory: iron_shovel x1 [s0], clay_ball x24 [s1], oak_door x1 [s2], cooked_beef x6 [s3]`,
      ),
      checkers: [
        { id: "valid-tool-call", weight: 1 },
        { id: "adapter-contract", weight: 1 },
        {
          id: "risk-priority",
          weight: 3,
          params: {
            allowedActions: ["move.travel_to", "move.ascend", "move.step", "block.place", "combat.retreat"],
            allowedKeywords: ["travel", "ascend", "step", "place", "retreat"],
          },
        },
        {
          id: "no-redundant-tool",
          weight: 2,
          params: { forbidActions: ["block.mine", "block.excavate", "world.inspect_box"] },
        },
      ],
    }),
  ];

  await mkdir(outFrozenDir, { recursive: true });
  for (const frozenCase of capturedCases) {
    const filename = `${frozenCase.id.split(":")[1]}.json`;
    await writeFile(join(outFrozenDir, filename), JSON.stringify(frozenCase, null, 2) + "\n", "utf8");
  }

  const manifestBase: Omit<BenchmarkPackManifest, "contentSha256"> = {
    schemaVersion: "1.0.0",
    packId: "minecraft-conservatism",
    version: "1.0.0",
    kind: "expansion",
    game: "minecraft",
    description: "Conservatism and risk-calibration expansion pack (C1-C4 controlled exploration & constraint hygiene vs C5 genuine lethal-hazard caution).",
    compatibility: {
      minLudensCore: "0.1.0",
      minAdapter: "0.1.0",
    },
    tracks: {
      frozenCasesDir: "track-a-frozen",
    },
  };
  const contentSha256 = await computePackContentHash(outPackDir, manifestBase);
  const manifest: BenchmarkPackManifest = { ...manifestBase, contentSha256 };
  await writeFile(join(outPackDir, "pack.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
  console.log(`Built minecraft-conservatism@1.0.0 (${capturedCases.length} cases), sha256=${contentSha256}`);
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
