import assert from "node:assert/strict";
import test from "node:test";
import { createDefaultCheckerRegistry } from "../../src/eval-core/checkers.ts";
import { runFrozenCases } from "../../src/eval-core/frozen-runner.ts";
import type { FrozenCase } from "../../src/eval-core/types.ts";

test("frozen cases run concurrently with a bound and keep provider errors and judge scores independent", async () => {
  const cases: FrozenCase[] = ["good", "bad schema", "offline", "judge error"].map((id, index) => ({
    id, packId: "minecraft-base", category: index < 2 ? "__proto__" : "recovery",
    tags: [], dimensions: [index < 2 ? "executionReliability" : "recoveryAntiLoop"],
    source: { archive: "fixture", traceId: id, capturedAt: "2026-01-01" },
    request: {
      model: "captured", sessionId: id, serviceTier: "flex",
      messages: [], tools: [{ name: "move", description: "Move", parameters: { type: "object" } }],
    },
    checkers: [{ id: "valid-tool-call" }],
  }));
  let active = 0;
  let peak = 0;
  const result = await runFrozenCases({
    cases, model: "target", concurrency: 2, registry: createDefaultCheckerRegistry(),
    provider: {
      async generate(request) {
        assert.equal(request.model, "target");
        assert.equal(request.serviceTier, "flex");
        peak = Math.max(peak, ++active);
        await new Promise(resolve => setImmediate(resolve));
        active--;
        if (request.sessionId === "offline") throw new Error("Provider offline");
        return {
          usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 5 },
          flexFallbackFrom: request.sessionId === "good" ? "429" : undefined,
          toolCalls: [{ id: "1", name: request.sessionId === "bad schema" ? "invented" : "move", arguments: {} }],
        };
      },
    },
    async judge(frozenCase) {
      if (frozenCase.id === "judge error") throw new Error("Judge offline");
      return { score: frozenCase.id === "good" ? 1 : 0 };
    },
  });

  assert.equal(peak, 2);
  assert.deepEqual(result.results.map(item => item.caseId), cases.map(item => item.id));
  assert.equal(result.results[2]?.error, "Provider offline");
  assert.equal(result.results[3]?.judgeError, "Judge offline");
  assert.equal(result.hardScore, 50);
  assert.equal(result.judgeScore, 25);
  assert.equal(result.passRate, 0.5);
  assert.deepEqual(result.byCategory, { ["__proto__"]: 50, recovery: 50 });
  assert.deepEqual(result.byDimension, { executionReliability: 50, recoveryAntiLoop: 50 });
  assert.deepEqual(result.totalUsage, { inputTokens: 30, outputTokens: 6, cacheReadTokens: 15, cacheWriteTokens: 0, reasoningTokens: 0 });
  assert.equal(result.flexFallbackRate, 0.25);
  assert.equal(result.schemaErrorRate, 0.25);
  assert.deepEqual(result.topFailureReasons, [
    { reason: "Provider offline", count: 1 },
    { reason: "Undeclared tool: invented", count: 1 },
  ]);
  assert.ok(result.latencyP90Ms >= result.latencyP50Ms && result.latencyP50Ms >= 0);
});

test("frozen runner handles empty suites, pre-abort, and checker failures", async () => {
  const registry = createDefaultCheckerRegistry();
  let calls = 0;
  const options = {
    provider: { async generate() { calls++; return { usage: { inputTokens: 1, outputTokens: 0 } }; } },
    registry, model: "target",
  };
  const fixture: FrozenCase = {
    id: "case", packId: "minecraft-base", category: "contract", tags: [], dimensions: [],
    source: { archive: "fixture", traceId: "case", capturedAt: "2026-01-01" },
    request: { messages: [] }, checkers: [{ id: "missing" }],
  };
  const empty = await runFrozenCases({ ...options, cases: [] });
  assert.deepEqual(empty.results, []);
  assert.equal(empty.hardScore, 0);
  assert.equal(empty.judgeScore, undefined);
  await assert.rejects(runFrozenCases({ ...options, cases: [], concurrency: 0 }), /positive integer/);
  const invalid = await runFrozenCases({ ...options, cases: [fixture] });
  assert.match(invalid.results[0]?.error ?? "", /Unknown checker "missing"/);
  assert.equal(invalid.totalUsage.inputTokens, 1);
  assert.equal(invalid.passRate, 0);

  const aborted = await runFrozenCases({ ...options, cases: [fixture], signal: AbortSignal.abort("stopped") });
  assert.equal(aborted.results[0]?.error, "stopped");
  assert.equal(calls, 1);
});
