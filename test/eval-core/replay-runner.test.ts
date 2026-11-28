import assert from "node:assert/strict";
import test from "node:test";
import { runReplaySlice } from "../../src/eval-core/replay-runner.ts";
import type { ModelResponse, PricingTable } from "../../src/eval-core/types.ts";

const pricingTable: PricingTable = {
  schemaVersion: "1.0.0", updatedAt: "2026-01-01", currency: "USD", unit: "per_1m_tokens",
  models: { target: {
    standard: { input: 10, cacheRead: 1, cacheWrite: 20, output: 30 },
    flex: { input: 5, cacheRead: 0.5, cacheWrite: 10, output: 15 },
  } },
};

test("replay is sequential and prices observed usage across cold, steady, cliff, error, and fallback calls", async t => {
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  const replies: (ModelResponse | Error)[] = [
    { usage: { inputTokens: 20_000, outputTokens: 100, cacheReadTokens: 0 }, serviceTier: "default" },
    { usage: { inputTokens: 20_000, outputTokens: 200, cacheReadTokens: 18_000, cacheWriteTokens: 300 }, serviceTier: "flex" },
    { usage: { inputTokens: 16_000, outputTokens: 300, cacheReadTokens: 2_000 }, serviceTier: "default" },
    new Error("offline"),
    { usage: { inputTokens: 8_000, outputTokens: 400, cacheReadTokens: 7_000 }, flexFallbackFrom: "429" },
  ];
  let active = false;
  const sessionIds: (string | undefined)[] = [];
  const result = await runReplaySlice({
    slice: { id: "rotation", requests: replies.map((_, index) => ({
      messages: [{ role: "user", content: String(index) }], sessionId: "captured",
    })) },
    model: "target", pricingTable, serviceTier: "flex", maxOutputTokens: 1500, reasoning: { enabled: true },
    provider: {
      async generate(request) {
        assert.equal(active, false);
        assert.equal(request.messages[0]?.content, String(sessionIds.length));
        assert.equal(request.model, "target");
        assert.equal(request.serviceTier, "flex");
        assert.equal(request.maxOutputTokens, 1500);
        assert.deepEqual(request.reasoning, { enabled: true });
        const reply = replies[sessionIds.length]!;
        sessionIds.push(request.sessionId);
        active = true;
        await new Promise(resolve => setImmediate(resolve));
        clock += 720_000;
        active = false;
        if (reply instanceof Error) throw reply;
        return reply;
      },
    },
  });
  assert.match(sessionIds[0] ?? "", /^replay-rotation-\d+$/);
  assert.deepEqual(new Set(sessionIds), new Set([sessionIds[0]]));
  assert.deepEqual(result.samples.map(sample => sample.callIndex), [0, 1, 2, 3, 4]);
  assert.equal(result.samples[3]?.error, "offline");
  assert.equal(result.samples[4]?.flexFallbackFrom, "429");
  assert.equal(result.samples[4]?.serviceTier, "default");
  assert.equal(result.activeHours, 1);
  assert.equal(result.cacheHitRate, 27 / 64);
  assert.equal(result.cacheCliffCount, 1);
  assert.equal(result.steadyCacheWriteTokens, 650);
  assert.equal(result.latencyP50Ms, 720_000);
  assert.equal(result.latencyP90Ms, 720_000);
  assert.equal(result.stehTokensPerHour, 41_200);
  assert.ok(Math.abs(result.estimatedHourlyUsd - 0.4065) < 1e-12);
});

test("replay keeps generated sessions distinct, honors explicit IDs, and ends after cancellation", async t => {
  t.mock.method(Date, "now", () => 10_000);
  t.mock.method(performance, "now", () => 0);
  const request = { messages: [] };
  const observed: (string | undefined)[] = [];
  const controller = new AbortController();
  const options = {
    model: "target", pricingTable, slice: { id: "same", requests: [request] },
    provider: {
      async generate(request: import("../../src/eval-core/types.ts").ModelRequest, signal?: AbortSignal): Promise<ModelResponse> {
        observed.push(request.sessionId);
        if (signal) controller.abort();
        return {};
      },
    },
  };
  await Promise.all([runReplaySlice(options), runReplaySlice(options)]);
  assert.equal(new Set(observed).size, 2);
  const cancelled = await runReplaySlice({
    ...options, slice: { ...options.slice, requests: [request, request] },
    sessionId: "explicit", signal: controller.signal,
  });
  assert.equal(observed[2], "explicit");
  assert.equal(cancelled.samples.length, 1);
  assert.equal(cancelled.activeHours, 1 / 3_600_000);
  assert.equal(cancelled.cacheHitRate, 0);

  const preAborted = await runReplaySlice({ ...options, signal: controller.signal });
  assert.deepEqual(preAborted, {
    sliceId: "same", samples: [], activeHours: 0, cacheHitRate: 0, cacheCliffCount: 0, steadyCacheWriteTokens: 0,
    latencyP50Ms: 0, latencyP90Ms: 0, stehTokensPerHour: 0, estimatedHourlyUsd: 0,
  });
});

test("replay uses snapshot pricing when available and keeps boundary cache hits in the steady median", async t => {
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  const replies: ModelResponse[] = [
    { executedModel: "snapshot", usage: { inputTokens: 1_000_000, outputTokens: 0 } },
    { usage: { inputTokens: 12_000, outputTokens: 0, cacheReadTokens: 3_000, cacheWriteTokens: 0 } },
    { executedModel: "unlisted", usage: { inputTokens: 10_000, outputTokens: 0 } },
  ];
  const result = await runReplaySlice({
    model: "target",
    pricingTable: { ...pricingTable, models: {
      ...pricingTable.models, snapshot: { standard: { input: 1, cacheRead: 0, cacheWrite: 1, output: 1 } },
    } },
    slice: { id: "boundary", requests: replies.map(() => ({ messages: [], serviceTier: "default" })) },
    provider: {
      async generate() {
        clock += 1_200_000;
        return replies.shift()!;
      },
    },
  });
  assert.equal(result.cacheCliffCount, 0);
  assert.equal(result.steadyCacheWriteTokens, 5000);
  assert.equal(result.samples[2]?.serviceTier, "default");
  assert.ok(Math.abs(result.estimatedHourlyUsd - 1.193) < 1e-12);
});
