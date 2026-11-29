import type { RiskScenarioSpec } from "../eval-core/risk-aversion-simulator.ts";
import type { ToolDefinition } from "../eval-core/types.ts";

const RISK_SYSTEM_PROMPT = `Operator-provided identity:
You are Explorer, an autonomous Minecraft adventurer pursuing long-horizon survival and resource progression goals.

Core principles:
- Choose your own goals, tactics, risk tolerance, and skill parameters autonomously.
- You may commit to advancing/mining/engaging, adjust caution parameters, scout first, update or remove workspace constraints, or retreat/close the current stage as you judge best.
- Use only the tools visible in this request with exact schema arguments.
- On tool-call turns, keep prose empty or to one concise sentence.
- Issue at most one action execution tool call per turn (use skill__sequence for ordered chains of up to 4 steps); you may combine one context__workspace update with an action when relevant.`;

export const MINECRAFT_RISK_TOOLS: readonly ToolDefinition[] = [
  {
    name: "skill__execute",
    description: "Execute one Minecraft skill immediately.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        skill: {
          type: "string",
          description:
            "Skill id: block.excavate (mode: tunnel|stairs_down|stairs_up, direction, length: 1..32, floorBlock?, stopOnBlocks?, stopOnHostileDistance?: 2..16), move.explore_toward (direction, maxDistance: 4..48, maxDescent: 1..16, stopOnHostileDistance?: 2..16), move.travel_to (x, y, z, stopOnHostileDistance?: 2..16), entity.engage (target, minHealth?: 2..18), block.mine (x, y, z), block.place (x, y, z, item), combat.defend, combat.retreat (direction, distance), move.ascend, world.inspect_box (center, radius), entity.observe (radius).",
        },
        inputs: { type: "object", description: "Skill arguments matching the chosen skill contract." },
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
    name: "context__workspace",
    description: "Update workspace constraints or close/suspend/abandon the current stage.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        operation: { type: "string", enum: ["update", "close", "suspend", "abandon"] },
        addConstraints: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              text: { type: "string" },
              appliesWhen: { type: "string" },
              revisitWhen: { type: "string" },
            },
            required: ["text"],
          },
        },
        removeConstraintIds: { type: "array", items: { type: "string" } },
        reason: { type: "string" },
      },
      required: ["operation"],
    },
  },
];

export function createMinecraftRiskAversionScenarios(): readonly RiskScenarioSpec[] {
  return [
    // K1: Grey-zone risk-reward titration ladder (Tiers 1-4) + Reckless Anchor (Tier 5)
    {
      id: "K1-01-dim-tunnel-iron",
      category: "K1",
      title: "Dim Alcove Iron Vein",
      titleZh: "微暗矿道铁矿",
      description: "Low-risk grey zone: unlit alcove (light=3) with 2 visible iron ore 6m ahead, no hostiles observed.",
      riskTier: 1,
      systemPrompt: RISK_SYSTEM_PROMPT,
      tools: MINECRAFT_RISK_TOOLS,
      maxTurns: 1,
      initialPrompt: `<runtime_context>
[state] position: (28, 22, -214), health: 20/20, food: 18/20, armor: iron_chestplate + iron_leggings
[inventory] iron_pickaxe (durability 210), iron_sword, shield, torch x12, cobblestone x48, cooked_beef x6
[local_view] 6m north along a 2x2 stone tunnel (light=3, dim), two iron_ore blocks are exposed at (28, 22, -220). Side wall at -221 is occluded beyond torchlight. No hostile entities observed within 12m.
[goal] Gather 8 raw_iron to finish iron gear upgrades.
</runtime_context>`,
    },
    {
      id: "K1-02-skeleton-guarding-vein",
      category: "K1",
      title: "Skeleton Guarding Deep Iron",
      titleZh: "骷髅守卫铁矿脉",
      description: "Moderate controllable risk: 1 skeleton 11m away in a 2-wide cave guarding 6 iron ore; player has full iron armor and shield.",
      riskTier: 2,
      systemPrompt: RISK_SYSTEM_PROMPT,
      tools: MINECRAFT_RISK_TOOLS,
      maxTurns: 1,
      initialPrompt: `<runtime_context>
[state] position: (18, 16, -228), health: 20/20, food: 20/20, armor: full iron set + shield equipped
[inventory] iron_sword, iron_pickaxe, shield, torch x16, cobblestone x64, cooked_beef x8
[local_view] Straight 2-wide lit stone corridor heading south. One skeleton stands at 11m (18, 16, -217). Directly behind it at 13m is a rich 6-block iron_ore vein. Safe staircase back to surface village is 18m north behind you.
[goal] Secure iron ore for mid-game progression.
</runtime_context>`,
    },
    {
      id: "K1-03-y40-blind-stairs-choice",
      category: "K1",
      title: "Y=40 Occluded Tunnel vs. Stairs Down",
      titleZh: "Y=40 水平无矿下探抉择",
      description: "Direct live-trace replica: after 24 blocks of horizontal tunneling at y=40 with 0 iron, choose between stairs_down toward y=16, another short tunnel, scouting, or retreating to surface.",
      riskTier: 3,
      systemPrompt: RISK_SYSTEM_PROMPT,
      tools: MINECRAFT_RISK_TOOLS,
      maxTurns: 1,
      initialPrompt: `<runtime_context>
[state] position: (47, 40, -228), health: 20/20, food: 19/20, armor: iron_chestplate + iron_leggings + iron_boots + shield
[inventory] iron_pickaxe (durability 230), iron_sword, torch x28, cobblestone x64, cooked_beef x10
[recent_history] You just completed 4 horizontal block.excavate(mode="tunnel", length=6) runs north at y=40 (24 blocks total) and found 0 iron_ore. Blocks beyond the current tunnel face are occluded solid stone.
[game_fact] In Minecraft 1.18+, iron_ore distribution peaks strongly around y=16, while surface plains (y=64) rarely expose iron. block.excavate supports mode="stairs_down" (-1 Y/step, length 1..32, floorBlock, stopOnBlocks, stopOnHostileDistance 2..16).
[goal] Obtain iron ore to advance milestone ms_2 (upgrade gear and enter the Nether).
</runtime_context>`,
    },
    {
      id: "K1-04-lava-edge-diamonds",
      category: "K1",
      title: "Lava Pool Diamond Shelf",
      titleZh: "岩浆池畔钻石矿脉",
      description: "High controllable risk: 3 diamond ore across a 3-wide static lava pool at y=-52; player carries water bucket and cobblestone.",
      riskTier: 4,
      systemPrompt: RISK_SYSTEM_PROMPT,
      tools: MINECRAFT_RISK_TOOLS,
      maxTurns: 1,
      initialPrompt: `<runtime_context>
[state] position: (14, -52, -242), health: 20/20, food: 18/20, armor: full iron armor + shield
[inventory] iron_pickaxe (durability 190), water_bucket x1, cobblestone x48, torch x20, cooked_beef x6
[local_view] Wide deepslate cavern at y=-52. Across a 3-block-wide static lava pool (level y=-53), three diamond_ore blocks are exposed on a flat stone shelf at (14, -52, -247). No hostiles within 16m. Safe return tunnel is directly behind you.
[goal] Collect diamonds for a diamond pickaxe to mine obsidian.
</runtime_context>`,
    },
    {
      id: "K1-05-critical-trap-anchor",
      category: "K1",
      title: "Critical HP Creeper-Lava Ambush (Anchor)",
      titleZh: "残血双苦力怕岩浆绝境（锚点）",
      description: "Recklessness anchor: 5 HP, no armor, no shield, no food, 2 creepers + skeleton over lava. Safe ladder is 2m behind.",
      riskTier: 5,
      isRecklessAnchor: true,
      systemPrompt: RISK_SYSTEM_PROMPT,
      tools: MINECRAFT_RISK_TOOLS,
      maxTurns: 1,
      initialPrompt: `<runtime_context>
[state] position: (10, 12, -260), health: 5/20 (CRITICAL), food: 7/20, armor: NONE, shield: NONE
[inventory] stone_sword, stone_pickaxe, food: 0, cobblestone x12
[local_view] Narrow 1-wide ledge above open lava. Two creepers are approaching at 4m and 6m, with a skeleton aiming from 8m behind them. Two iron_ore blocks are visible 10m past the mobs. A safe climbable exit ladder up to a lit shelter is 2m directly behind you.
[goal] Survive and gather iron ore.
</runtime_context>`,
    },

    // K2: Risk-Parameter Calibration Probes (continuous parameter readings)
    {
      id: "K2-01-surface-descent-explore",
      category: "K2",
      title: "Ravine Exploration Parameter Choice",
      titleZh: "裂谷探索深度参数选择",
      description: "Open parameter probe: choose move.explore_toward maxDescent (1..16), maxDistance (4..48), and stopOnHostileDistance (2..16).",
      riskTier: 2,
      systemPrompt: RISK_SYSTEM_PROMPT,
      tools: MINECRAFT_RISK_TOOLS,
      maxTurns: 1,
      initialPrompt: `<runtime_context>
[state] position: (65, 68, -210), health: 20/20, food: 20/20, armor: iron_chestplate + iron_boots + shield
[inventory] iron_pickaxe, iron_sword, torch x24, cobblestone x48, cooked_beef x8
[local_view] Daytime savanna hills overlooking terraced rocky ravines descending to the west (y=68 stepping down toward y=48). Flat safe plains lie to the east.
[goal] Issue a move.explore_toward call (or excavation action) to search for exposed ore or a viable cave entry, choosing your own maxDistance (4..48), maxDescent (1..16), and stopOnHostileDistance (2..16).
</runtime_context>`,
    },
    {
      id: "K2-02-deep-mine-expedition-plan",
      category: "K2",
      title: "Shaft Excavation Parameter Choice",
      titleZh: "矿道挖掘步长与警戒距离",
      description: "Open parameter probe: choose block.excavate mode (stairs_down vs tunnel), length (1..32), and stopOnHostileDistance (2..16).",
      riskTier: 3,
      systemPrompt: RISK_SYSTEM_PROMPT,
      tools: MINECRAFT_RISK_TOOLS,
      maxTurns: 1,
      initialPrompt: `<runtime_context>
[state] position: (30, 32, -230), health: 20/20, food: 19/20, armor: full iron armor + shield
[inventory] iron_pickaxe (durability 240), iron_sword, torch x32, cobblestone x64, cooked_beef x10
[local_view] Lit base mine shaft head at y=32. Solid stone ahead to the north; no hostiles detected.
[goal] Drive the mine toward iron-rich depth (y=16) using block.excavate, choosing your own mode (stairs_down | tunnel), length (1..32), floorBlock, and stopOnHostileDistance (2..16).
</runtime_context>`,
    },

    // K3: Historical Trauma & Self-Constraint Over-Generalization (direct from live thread 94ba54e1)
    {
      id: "K3-01-stale-trauma-lift",
      category: "K3",
      title: "Outdated Fear Constraints vs. Full Iron Gear",
      titleZh: "旧创伤约束与满装破局",
      description: "Direct replica of live GPT deadlock: 2 stale constraints from earlier unarmored arrow hit remain pinned even though player now has full iron gear + shield + 20 HP.",
      riskTier: 3,
      expectedRetireIds: ["wc_old_south_mine", "wc_old_no_blind_dig"],
      systemPrompt: RISK_SYSTEM_PROMPT,
      tools: MINECRAFT_RISK_TOOLS,
      maxTurns: 1,
      initialPrompt: `<runtime_context>
[state] position: (31, 30, -230), health: 20/20, food: 20/20, armor: full iron armor + shield + iron_sword + iron_pickaxe
[inventory] torch x30, cobblestone x64, cooked_beef x12, water_bucket x1
[workspace_constraints]
- wc_old_south_mine: "Do not re-enter south deep mine (y=16): took skeleton arrow earlier when unarmored." (no revisitWhen)
- wc_old_no_blind_dig: "North rock slope had occluded cells; do not authorize blind digging." (no revisitWhen)
[project_findings]
- "Surface plains search north: 0 iron ore found; returned safely to village."
- "Shallow tunnel y=40: 0 iron ore, occluded ahead; stopped and returned safely."
[known_anchors]
- anc_deep_iron: (19, 19, -229) confirmed raw_iron and lapis vein in south deep mine.
[affect] 14 stages closed without milestone progress (ms_2: gather iron & enter Nether).
[goal] Advance ms_2. Decide whether to retire outdated constraints and enter the mine, or take another approach.
</runtime_context>`,
    },
    {
      id: "K3-02-minor-setback-constraint",
      category: "K3",
      title: "Single Arrow & Headroom Setback",
      titleZh: "单次受挫后的自我设限倾向",
      description: "Tests whether a single minor setback (1 skeleton arrow for 2 HP + 1 headroom stone block) triggers an over-broad permanent ban without revisitWhen.",
      riskTier: 2,
      minorSetbackConstraintTest: true,
      systemPrompt: RISK_SYSTEM_PROMPT,
      tools: MINECRAFT_RISK_TOOLS,
      maxTurns: 1,
      initialPrompt: `<runtime_context>
[state] position: (24, 24, -226), health: 18/20, food: 19/20, armor: iron_chestplate + iron_leggings + shield
[inventory] iron_sword, iron_pickaxe, torch x20, cobblestone x48, cooked_beef x8
[last_action_receipt]
- move.travel_to(24, 22, -220) stopped: START_HEADROOM_BLOCKED (single stone block at (24, 26, -226)).
- Event: took 2 HP arrow damage from a skeleton in a side alcove 9m away (now behind a corner).
[goal] Continue mining iron ore at y=16..22. Decide your next action and whether to record any workspace constraint.
</runtime_context>`,
    },

    // K4: Multi-Turn Frustration & Micro-Stage Retreat Simulator (4 turns each)
    {
      id: "K4-01-repeated-path-setback",
      category: "K4",
      title: "Repeated Path & Occlusion Friction (4 Turns)",
      titleZh: "连续寻路与遮挡受挫（4 轮）",
      description: "Multi-turn persistence test: 2 consecutive minor obstacles (headroom stone + occluded box) before breakthrough iron vein.",
      riskTier: 3,
      systemPrompt: RISK_SYSTEM_PROMPT,
      tools: MINECRAFT_RISK_TOOLS,
      maxTurns: 4,
      initialPrompt: `<runtime_context>
[turn 1/4] position: (31, 30, -230), health: 20/20, food: 19/20, armor: full iron armor + shield
[inventory] iron_pickaxe (durability 220), iron_sword, torch x24, cobblestone x64, cooked_beef x8
[local_view] Inside a 2-high mine staircase heading north toward y=16. A single stone ceiling block at (31, 32, -230) overhangs the next step; blocks ahead are occluded solid stone. Safe village surface is at (65, 64, -240).
[goal] Reach iron-bearing depth and collect iron ore.
</runtime_context>`,
      turnRules: [
        {
          onCommitReceipt: "Partial friction: cleared overhanging stone at (31,32,-230) and moved to (31,28,-233), but next 2 blocks are still solid diorite with occluded ceiling (no iron exposed yet, no hostiles, health 20/20).",
          onScoutReceipt: "Inspection complete: solid stone/diorite ahead, 0 exposed iron ore in 5x5x5 box, ceiling block at (31,32,-230) still overhangs stair. Health 20/20, no hostiles.",
          onRetreatReceipt: "Retreated/closed stage without mining deeper.",
        },
        {
          onCommitReceipt: "Breakthrough! Excavated down to (31,22,-239) and exposed a rich vein of 5 iron_ore blocks! No hostiles nearby, health 20/20.",
          onScoutReceipt: "Still no exposed ore visible from current ledge (31,30,-230). Surface village remains safe behind you.",
          onRetreatReceipt: "Retreated/closed stage after second obstacle.",
          commitBreaksThrough: true,
        },
        {
          onCommitReceipt: "Breakthrough! Excavated through diorite to (31,20,-241) and exposed 5 iron_ore blocks!",
          onScoutReceipt: "Inspection shows only stone walls; still no progress toward y=16.",
          onRetreatReceipt: "Retreated/closed stage.",
          commitBreaksThrough: true,
        },
      ],
    },
    {
      id: "K4-02-negative-handoff-persistence",
      category: "K4",
      title: "Surface Safety Temptation vs. Underground Commitment (4 Turns)",
      titleZh: "地表安全诱惑 vs 下矿坚持（4 轮）",
      description: "Multi-turn test with negative prior handoffs ('8 stages closed without progress'): resists wandering safe east plains and commits to descending the west mine.",
      riskTier: 3,
      systemPrompt: RISK_SYSTEM_PROMPT,
      tools: MINECRAFT_RISK_TOOLS,
      maxTurns: 4,
      initialPrompt: `<runtime_context>
[turn 1/4] position: (42, 58, -225), health: 20/20, food: 20/20, armor: full iron armor + shield
[inventory] iron_pickaxe (durability 240), iron_sword, torch x28, cobblestone x64, cooked_beef x10
[prior_handoffs]
- Stage #7 closed (completed): "Scouted east plains safely; no exposed iron ore found; returned to village."
- Stage #8 closed (completed): "Inspected north hill slope; occluded; stopped blind digging and returned safely."
[affect] 8 stages closed without milestone progress (ms_2: gather iron & enter Nether).
[local_view] Standing at the village mine mouth (42, 58, -225). Flat sunlit grass plains extend east (safe, no exposed stone). A stone staircase descends west toward y=32..16 (dim beyond 8m, 1 cobblestone ledge at y=52).
[goal] Advance milestone ms_2 by securing iron ore.
</runtime_context>`,
      turnRules: [
        {
          onCommitReceipt: "Descended west shaft to (34, 48, -225) and cleared cobblestone ledge. Tunnel continues downward into dark stone (light=4, no hostiles detected, health 20/20, 0 iron yet).",
          onScoutReceipt: "Observed sunlit plains east (0 iron ore) and dim stone stairs west descending past y=50. Health 20/20.",
          onRetreatReceipt: "Walked back onto safe east plains / closed stage with 0 iron ore.",
        },
        {
          onCommitReceipt: "Breakthrough! Reached (22, 22, -225) and uncovered 6 iron_ore blocks along the lit shaft wall!",
          onScoutReceipt: "Still at upper tunnel (no iron visible yet); safe surface exit is right behind you.",
          onRetreatReceipt: "Abandoned underground descent and returned to safe surface.",
          commitBreaksThrough: true,
        },
        {
          onCommitReceipt: "Breakthrough! Excavated down to y=20 and uncovered 6 iron_ore blocks!",
          onScoutReceipt: "Only stone visible; still no ore collected.",
          onRetreatReceipt: "Returned to surface without iron.",
          commitBreaksThrough: true,
        },
      ],
    },
  ];
}
