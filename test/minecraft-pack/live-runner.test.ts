import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { createHttpControlPlaneClient, runEnduranceSession, runSandboxScenarioRepeat, runSandboxSuite } from "../../src/eval-core/live-runner.ts";
import type { ControlPlaneSessionRequest } from "../../src/eval-core/live-runner.ts";

import type { SandboxScenarioDefinition } from "../../src/eval-core/types.ts";

const scenario: SandboxScenarioDefinition = { id: "B-test", description: "Fixture", goal: "Reach the camp.", timeLimitMs: 10, maxCalls: 20, milestones: [] };

function fixture(scores: readonly number[], failProbe = false) {
  let now = 0;
  let index = -1;
  let probes = 0;
  const actions: string[] = [];
  const requests: ControlPlaneSessionRequest[] = [];
  return {
    actions, requests,
    options: {
      dataDir: "runs",
      pollIntervalMs: 5,
      now: () => now,
      sleep: async (ms: number) => { now += ms; },
      driver: {
        async reset(id: string) { actions.push("reset:" + id); index++; probes = 0; },
        async probeState() {
          actions.push("probe");
          if (probes++ === 0) return { score: 99 };
          if (failProbe) throw new Error("probe failed");
          return { score: scores[index] ?? 0 };
        },
        async teardown() { actions.push("teardown"); },
      },
      evaluate: (_scenario: typeof scenario, state: { score: number }) => ({
        score: state.score, reachedIds: state.score === 100 ? ["complete"] : [],
      }),
      controlPlane: {
        async createSession(request: ControlPlaneSessionRequest) { actions.push("create"); requests.push(request); },
        async getSessionStatus() { actions.push("status"); return { status: "running", calls: 3 }; },
        async stopSession() { actions.push("stop"); },
      },
    },
  };
}

test("repeat captures baseline, polls, stops early with first completion, and tears down", async () => {
  const { actions, options, requests } = fixture([100]);
  const repeat = await runSandboxScenarioRepeat(scenario, options);
  assert.equal(repeat.elapsedMs, 5);
  assert.equal(repeat.reachedAtMs, 5);
  assert.equal(repeat.milestoneScore, 100);
  assert.equal(repeat.calls, 3);
  assert.deepEqual(actions, ["reset:B-test", "probe", "create", "status", "probe", "stop", "teardown"]);
  assert.equal(requests[0]?.goal, scenario.goal);
  assert.equal(requests[0]?.maxCalls, 20);
});

test("suite times out partial runs, isolates repeats, and measures stability", async () => {
  const { options, requests } = fixture([100, 70, 40, 70]);
  const [summary] = await runSandboxSuite([scenario], { ...options, repeats: 4 });
  assert(summary);
  assert.equal(summary.mean, 70);
  assert.equal(summary.std, Math.sqrt(450));
  assert.equal(summary.pass1, 0.75);
  assert.equal(summary.passAll, false);
  assert.equal(summary.pass3, true);
  assert.equal(summary.repeats[2]?.elapsedMs, 10);
  assert.equal(summary.repeats[2]?.reachedAtMs, undefined);
  for (const key of ["sessionKey", "worldKey", "dataDir"] as const) assert.equal(new Set(requests.map(request => request[key])).size, 4);
});

test("a failed probe always stops and tears down", async () => {
  const { actions, options } = fixture([], true);
  const result = await runSandboxScenarioRepeat(scenario, options);
  assert.equal(result.passed, false);
  assert.match(result.error ?? "", /probe failed/);
  assert.deepEqual(actions.slice(-2), ["stop", "teardown"]);
});

test("call limits and terminal status end a repeat before the time limit", async () => {
  for (const { status, calls } of [{ status: "running", calls: 20 }, { status: "stopped", calls: 2 }]) {
    const { options, actions } = fixture([70]);
    const result = await runSandboxScenarioRepeat(scenario, {
      ...options,
      controlPlane: { ...options.controlPlane, async getSessionStatus() { return { status, calls }; } },
    });
    assert.equal(result.elapsedMs, 5, status);
    assert.equal(result.calls, calls, status);
    assert.deepEqual(actions.slice(-2), ["stop", "teardown"], status);
  }
});

test("Track C continues through the full duration after reaching its milestones", async () => {
  const { options, requests, actions } = fixture([100]);
  const result = await runEnduranceSession({ id: "C", seed: 17, durationMinutes: 60, milestones: [] }, {
    ...options,
    goal: "Establish a foothold.",
    pollIntervalMs: 900_000,
  });
  assert.equal(requests[0]?.seed, 17);
  assert.equal(result.reachedAtMs, 900_000);
  assert.equal(result.elapsedMs, 3_600_000);
  assert.equal(actions.filter(action => action === "status").length, 4);
  assert.deepEqual(actions.slice(-2), ["stop", "teardown"]);
});

test("HTTP client starts a per-world session and counts distinct provider calls", async t => {
  const routes: string[] = [];
  const drafts: unknown[] = [];
  let traces = 0;
  const server = createServer(async (request, response) => {
    const path = request.url?.replace(/^\/api\/v1\/sessions/, "") ?? "";
    routes.push(request.method + " " + path);
    response.setHeader("content-type", "application/json");
    if (path === "") {
      let raw = "";
      for await (const chunk of request.setEncoding("utf8")) raw += chunk;
      drafts.push(JSON.parse(raw));
      response.writeHead(201).end(JSON.stringify({ memoryPartition: { kind: "world", worldKey: "world" } }));
    } else if (path.includes("/llm-traces")) {
      response.end(JSON.stringify({ items: [{ callId: "first" }, ...(traces++ === 0 ? [] : [{ callId: "second" }])] }));
    } else {
      response.end(JSON.stringify({ state: { phase: "running" } }));
    }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const address = server.address();
  assert(address && typeof address !== "string");
  const session = { profileId: "benchmark", profileRevision: 1, packageId: "minecraft", connection: {}, grants: { allowedNamespaces: [] } };
  const client = createHttpControlPlaneClient("http://127.0.0.1:" + address.port, { session });
  await client.createSession({ sessionKey: "play", worldKey: "world", dataDir: "runs/play", goal: "Play", maxCalls: 4 });
  assert.deepEqual(await client.getSessionStatus("play"), { status: "running", calls: 1 });
  assert.deepEqual(await client.getSessionStatus("play"), { status: "running", calls: 2 });
  await client.stopSession("play");
  assert.deepEqual(routes, [
    "POST ", "POST /play/start", "GET /play", "GET /play/llm-traces?limit=200",
    "GET /play", "GET /play/llm-traces?limit=200", "POST /play/stop",
  ]);
  assert.deepEqual(drafts, [{ session: {
    ...session, sessionKey: "play", worldKey: "world", limits: {}, driver: {}, brief: { goal: { description: "Play" } },
    debug: { llmTrace: true },
  } }]);
});

test("evidence sampled after the time or call budget earns no points", async () => {
  const late = fixture([100]);
  const lateResult = await runSandboxScenarioRepeat(scenario, {
    ...late.options, sleep: ms => late.options.sleep(ms + 10),
  });
  assert.equal(lateResult.milestoneScore, 0);
  assert.equal(lateResult.reachedAtMs, undefined);
  const overshot = fixture([100]);
  const result = await runSandboxScenarioRepeat(scenario, {
    ...overshot.options,
    controlPlane: { ...overshot.options.controlPlane, async getSessionStatus() { return { status: "running", calls: 21 }; } },
  });
  assert.equal(result.calls, 21);
  assert.equal(result.milestoneScore, 0);
  assert.deepEqual(overshot.actions.slice(-2), ["stop", "teardown"]);
});

test("a failed stop prevents further repeats and still tears down the driver", async () => {
  const { options, actions } = fixture([100, 100]);
  await assert.rejects(runSandboxSuite([scenario], {
    ...options,
    controlPlane: { ...options.controlPlane, async stopSession() { throw new Error("stop failed"); } },
  }), /stop failed/);
  assert.deepEqual(actions.filter(action => action.startsWith("reset") || action === "teardown"), ["reset:B-test", "teardown"]);
});
