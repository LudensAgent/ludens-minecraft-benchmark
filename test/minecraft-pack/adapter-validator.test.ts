import assert from "node:assert/strict";
import { test } from "node:test";
import { createDefaultCheckerRegistry } from "../../src/eval-core/checkers.ts";
import { validateMinecraftAdapterCall } from "../../src/minecraft-pack/adapter-validator.ts";
import type { FrozenCase } from "../../src/eval-core/types.ts";

const min = { x: 0, y: 64, z: 0 };
const max = { x: 7, y: 71, z: 7 };
const steps = [
  { id: "find", skill: "world.inspect_box", inputs: { min, max } },
  { id: "go", skill: "move.travel_to", inputs: { target: "$steps.find.position" } },
];

test("adapter validation accepts supported literal and deferred inputs", () => {
  const calls = [
    ["world.inspect_box", { min, max }],
    ["world.inspect_box", { origin: min, size: { x: 1, y: 5, z: 4 } }],
    ["skill__execute", { skill: "world.inspect_box", inputs: { min, max } }],
    ["move.travel_to", { target: min, arrival: { kind: "near", radius: 2, metric: "horizontal" } }],
    ["move.step", { direction: { x: 1, z: 0 }, distance: 16 }],
    ["move.step", { direction: "north", distance: 1, allowStepUp: true }],
    ["furnace.operate", { operation: "put_fuel", item: "coal", count: 2 }],
    ["item.transfer", { direction: "deposit", container: { position: min }, item: "coal", count: 2 }],
    ["context__workspace", { operation: "close", anchors: Array(12).fill(min) }],
    ["context__workspace", { operation: "update", addUncertainties: ["chest contents unknown"], addEvidenceRefs: ["ev1"], removeConstraintIds: ["con_1"] }],
    ["context__workspace", { operation: "select", workspaceId: "ws_1" }],
    ["context__workspace", { operation: "suspend", workspaceId: "ws_1" }],
    ["context__workspace", { operation: "list", limit: 5 }],
    ["skill__sequence", { steps }],
  ] as const;
  for (const [tool, args] of calls) assert.deepEqual(validateMinecraftAdapterCall(tool, args), { ok: true }, tool);
});

test("adapter validation rejects hallucinated fields, invalid limits, and bad nested dataflow", () => {
  const calls = [
    ["world.inspect_box", { min, max: { ...max, x: 8 } }, /volume/i],
    ["world.inspect_box", { min, max, maxVolume: 513 }, /maxVolume/],
    ["world.inspect_box", { min, max, maxActions: 2 }, /maxActions/],
    ["skill__execute", { skill: "world.inspect_box", inputs: { min, max, maxActions: 2 } }, /maxActions/],
    ["move.travel_to", { target: min, arrival: { horizontalRadius: 3 } }, /horizontalRadius/],
    ["move.step", { direction: "north", distance: 16.1 }, /distance/],
    ["move.step", { direction: "north", distance: 1, allowStepUp: "yes" }, /allowStepUp/],
    ["move.step", { direction: "north", distance: 1, sprint: true }, /sprint/],
    ["furnace.operate", { operation: "boil", item: "coal" }, /operation/],
    ["item.transfer", { direction: "deposit", container: { position: min }, item: "coal", count: 0 }, /count/],
    ["context__workspace", { operation: "create", anchors: Array(13).fill(min) }, /anchors/],
    ["context__workspace", { operation: "update", removeConstraintIds: "con_1" }, /removeConstraintIds/],
    ["context__workspace", { operation: "update", removeConstraintIds: [""] }, /removeConstraintIds/],
    ["skill__sequence", { steps: [steps[1], steps[0]] }, /earlier step/],
    ["skill__sequence", { steps: [steps[0], { ...steps[1], inputs: { target: min, arrival: { horizontalRadius: 2 } } }] }, /horizontalRadius/],
  ] as const;
  for (const [tool, args, pattern] of calls) {
    const result = validateMinecraftAdapterCall(tool, args);
    assert.equal(result.ok, false, tool);
    assert.match(result.error ?? "", pattern, tool);
  }
});

test("registered adapter contract checker rejects a nested oversized box", () => {
  const checker = createDefaultCheckerRegistry({ adapterContractValidator: validateMinecraftAdapterCall }).get("adapter-contract");
  assert(checker);
  const result = checker({} as FrozenCase, { toolCalls: [{ id: "call", name: "skill__execute", arguments: {
    skill: "world.inspect_box", inputs: { min, max: { x: 20, y: 90, z: 20 } },
  } }] }, {});
  assert.equal(result.score, 0);
  assert.match(result.reason ?? "", /volume/i);
});

test("supports the current namespaced adapter skills and the structured sequence reference", () => {
  const next = { id: "go", skill: "minecraft-mineflayer/base/travel_to", inputs: {
    target: { kind: "reach-block", position: { $from: { step: "find", path: "position" } }, expectedBlock: "chest" },
  } };
  assert.deepEqual(validateMinecraftAdapterCall("skill__sequence", { steps: [steps[0], next] }), { ok: true });
  const rejected = validateMinecraftAdapterCall("skill__sequence", { steps: [next, steps[0]] });
  assert.match(rejected.error ?? "", /earlier step/);
  assert.deepEqual(validateMinecraftAdapterCall("minecraft-mineflayer/base/furnace", {
    position: min, steps: [{ kind: "wait_output" }],
  }), { ok: true });
  assert.equal(validateMinecraftAdapterCall("minecraft-mineflayer/base/inspect_box", { min, max }).ok, false);
});
