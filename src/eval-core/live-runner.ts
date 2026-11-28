import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import type { EnduranceConfig, SandboxDriver, SandboxScenarioDefinition, ScenarioRepeatResult } from "./types.ts";

export interface ControlPlaneSessionRequest {
  readonly sessionKey: string;
  readonly worldKey: string;
  readonly dataDir: string;
  readonly goal: string;
  readonly maxCalls: number;
  readonly seed?: string | number;
}

export interface ControlPlaneSessionClient {
  createSession(request: ControlPlaneSessionRequest): Promise<void>;
  getSessionStatus(sessionKey: string): Promise<{ status: string; calls: number; error?: string }>;
  stopSession(sessionKey: string): Promise<void>;
}

export interface HttpControlPlaneOptions {
  readonly session?: Readonly<{
    profileId: string;
    profileRevision: number;
    packageId: string;
    connection: unknown;
    grants: { allowedNamespaces: readonly string[]; effectLimits?: Readonly<Record<string, number>> };
    limits?: Readonly<Record<string, number>>;
    driver?: Readonly<Record<string, unknown>>;
  }>;
  readonly token?: string;
  readonly timeoutMs?: number;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Uses a dedicated benchmark Control Plane and a profile with per-world memory. */
export function createHttpControlPlaneClient(baseUrl: string, options: HttpControlPlaneOptions = {}): ControlPlaneSessionClient {
  const sessions = new URL("api/v1/sessions", baseUrl.replace(/\/+$/, "") + "/");
  const sessionPath = (key: string) => "/" + encodeURIComponent(key);
  const seenTraceIds = new Map<string, Set<string>>();
  async function request(method: string, path: string, body?: unknown, ignoreMissing = false): Promise<unknown> {
    const response = await fetch(sessions.href + path, {
      method,
      headers: {
        ...(options.token === undefined ? {} : { authorization: "Bearer " + options.token }),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
    });
    if ((!response.ok && ignoreMissing && response.status === 404) || response.status === 204) return undefined;
    if (!response.ok) throw new Error("Control Plane " + method + " " + path + " returned HTTP " + response.status);
    return response.json();
  }
  return {
    async createSession({ sessionKey, worldKey, goal }) {
      const template = options.session;
      if (!template) throw new Error("The HTTP Control Plane client requires a benchmark session template");
      const state = await request("POST", "", { session: {
        ...template, sessionKey, worldKey,
        limits: template.limits ?? {}, driver: template.driver ?? {},
        brief: { goal: { description: goal } },
        debug: { llmTrace: true },
      } });
      const memory = record(state) ? state.memoryPartition : undefined;
      if (!record(memory) || memory.kind !== "world" || memory.worldKey !== worldKey) {
        throw new Error("Control Plane benchmark profile must use isolated per-world memory");
      }
      seenTraceIds.set(sessionKey, new Set());
      await request("POST", sessionPath(sessionKey) + "/start");
    },
    async getSessionStatus(sessionKey) {
      const path = sessionPath(sessionKey);
      const view = await request("GET", path);
      const state = record(view) ? view.state : undefined;
      if (!record(state) || typeof state.phase !== "string") throw new Error("Invalid Control Plane session status");
      const traces = await request("GET", path + "/llm-traces?limit=200");
      if (!record(traces) || !Array.isArray(traces.items)) throw new Error("Invalid Control Plane LLM traces");
      const seen = seenTraceIds.get(sessionKey) ?? new Set<string>();
      const items = traces.items as unknown[];
      if (items.length >= 200 && !items.some(item => record(item) && typeof item.callId === "string" && seen.has(item.callId))) {
        throw new Error("Control Plane trace window no longer covers the previous poll");
      }
      for (const item of items) {
        if (!record(item) || typeof item.callId !== "string") throw new Error("Invalid Control Plane LLM trace ID");
        seen.add(item.callId);
      }
      seenTraceIds.set(sessionKey, seen);
      const error = state.phase === "failed" && typeof state.lastError === "string" ? state.lastError : undefined;
      return { status: state.phase, calls: seen.size, ...(error === undefined ? {} : { error }) };
    },
    async stopSession(sessionKey) {
      await request("POST", sessionPath(sessionKey) + "/stop", undefined, true);
      seenTraceIds.delete(sessionKey);
    },
  };
}

interface MilestoneSample {
  readonly score: number;
  readonly reachedIds: readonly string[];
  readonly scoreCap?: number;
}

export type LiveMilestoneEvaluator<State> = (
  scenario: SandboxScenarioDefinition, state: State, baseline: State,
) => MilestoneSample;

export interface LiveRunOptions<State extends Record<string, unknown>> {
  readonly driver: Omit<SandboxDriver, "probeState"> & {
    probeState(): Promise<State>;
    evaluate?: LiveMilestoneEvaluator<State>;
  };
  readonly controlPlane: ControlPlaneSessionClient;
  readonly evaluate?: LiveMilestoneEvaluator<State>;
  readonly dataDir: string;
  readonly pollIntervalMs?: number;
  readonly passThreshold?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface LiveScenarioRepeatResult extends ScenarioRepeatResult {
  readonly reachedAtMs?: number;
}

const terminal = new Set(["stopping", "stopped", "failed", "completed", "cancelled", "error", "terminated"]);

export async function runSandboxScenarioRepeat<State extends Record<string, unknown>>(
  scenario: SandboxScenarioDefinition,
  options: LiveRunOptions<State>,
  repeat = 1,
): Promise<LiveScenarioRepeatResult> {
  return runLiveRepeat(scenario, options, repeat);
}

async function runLiveRepeat<State extends Record<string, unknown>>(
  scenario: SandboxScenarioDefinition,
  options: LiveRunOptions<State>,
  repeat: number,
  endurance?: EnduranceConfig,
): Promise<LiveScenarioRepeatResult> {
  const { driver, controlPlane, dataDir, passThreshold = 70, pollIntervalMs = 5_000,
    now = () => performance.now(), sleep = delay, evaluate = driver.evaluate } = options;
  if (!evaluate) throw new Error("A live milestone evaluator is required");
  if (!Number.isFinite(passThreshold) || passThreshold < 0 || passThreshold > 100
    || !Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0
    || !Number.isFinite(scenario.timeLimitMs) || scenario.timeLimitMs <= 0
    || !Number.isSafeInteger(scenario.maxCalls) || scenario.maxCalls < 1
    || !Number.isSafeInteger(repeat) || repeat < 1) throw new Error("Invalid live run limits");

  const key = "benchmark-" + randomUUID();
  let startedAt: number | undefined;
  let attempted = false;
  let elapsedMs = 0;
  let bestScore = 0;
  let scoreCap = 100;
  let reachedMilestones: readonly string[] = [];
  let reachedAtMs: number | undefined;
  let calls = 0;
  let error: string | undefined;
  const message = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);
  try {
    await driver.reset(scenario.id);
    const baseline = structuredClone(await driver.probeState());
    attempted = true;
    startedAt = now();
    await controlPlane.createSession({
      sessionKey: key, worldKey: key, dataDir: join(dataDir, key), goal: scenario.goal, maxCalls: scenario.maxCalls,
      ...(endurance === undefined ? {} : { seed: endurance.seed }),
    });
    const deadline = startedAt + scenario.timeLimitMs;
    while (now() < deadline) {
      await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - now())));
      const status = await controlPlane.getSessionStatus(key);
      if (!Number.isSafeInteger(status.calls) || status.calls < calls) throw new Error("Invalid Control Plane call count");
      calls = status.calls;
      if (calls > scenario.maxCalls) break;
      const state = await driver.probeState();
      const sampledAt = now();
      if (sampledAt > deadline) break;
      const sample = evaluate(scenario, state, baseline);
      if (!Number.isFinite(sample.score) || sample.score < 0 || sample.score > 100
        || (sample.scoreCap !== undefined && (!Number.isFinite(sample.scoreCap) || sample.scoreCap < 0 || sample.scoreCap > 100))) {
        throw new Error("Invalid live milestone score");
      }
      scoreCap = Math.min(scoreCap, sample.scoreCap ?? 100);
      if (sample.score > bestScore || (sample.score === bestScore && sample.reachedIds.length > reachedMilestones.length)) {
        bestScore = sample.score;
        reachedMilestones = sample.reachedIds;
      }
      if (bestScore === 100 && scoreCap === 100 && reachedAtMs === undefined && sampledAt <= deadline) {
        reachedAtMs = sampledAt - startedAt;
      }
      if (status.error || status.status === "failed" || status.status === "error") {
        error = status.error ?? "Control Plane session " + status.status;
        break;
      }
      if ((!endurance && bestScore === 100 && scoreCap === 100) || calls >= scenario.maxCalls
        || terminal.has(status.status) || sampledAt >= deadline) break;
    }
  } catch (cause) {
    error = message(cause);
  } finally {
    elapsedMs = startedAt === undefined ? 0 : now() - startedAt;
    try {
      if (attempted) await controlPlane.stopSession(key);
    } finally {
      await driver.teardown();
    }
  }
  const milestoneScore = Math.min(bestScore, scoreCap);
  return {
    scenarioId: scenario.id, repeat, milestoneScore, reachedMilestones, elapsedMs, calls,
    reachedAtMs: milestoneScore === 100 ? reachedAtMs : undefined,
    passed: error === undefined && milestoneScore >= passThreshold, error,
  };
}

export async function runSandboxSuite<State extends Record<string, unknown>>(
  scenarios: readonly SandboxScenarioDefinition[],
  options: LiveRunOptions<State> & { repeats?: number },
) {
  const { repeats = 3 } = options;
  if (!Number.isSafeInteger(repeats) || repeats < 1) throw new Error("repeats must be a positive integer");
  const results = [];
  for (const scenario of scenarios) {
    const runs: LiveScenarioRepeatResult[] = [];
    for (let repeat = 1; repeat <= repeats; repeat++) runs.push(await runSandboxScenarioRepeat(scenario, options, repeat));
    const mean = runs.reduce((sum, run) => sum + run.milestoneScore, 0) / repeats;
    const std = Math.sqrt(runs.reduce((sum, run) => sum + (run.milestoneScore - mean) ** 2, 0) / repeats);
    const passes = runs.filter(run => run.passed).length;
    results.push({
      scenarioId: scenario.id, mean, std, pass1: passes / repeats, passAll: passes === repeats, pass3: passes >= 3, repeats: runs,
    });
  }
  return results;
}

export function runEnduranceSession<State extends Record<string, unknown>>(
  endurance: EnduranceConfig,
  options: LiveRunOptions<State> & { goal: string; maxCalls?: number },
): Promise<LiveScenarioRepeatResult> {
  return runLiveRepeat({
    id: endurance.id, description: endurance.id, goal: options.goal,
    timeLimitMs: endurance.durationMinutes * 60_000, maxCalls: options.maxCalls ?? Number.MAX_SAFE_INTEGER,
    milestones: endurance.milestones,
  }, options, 1, endurance);
}
