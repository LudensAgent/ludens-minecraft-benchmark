#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { mineFromArgs } from "../scripts/mine-frozen-cases.ts";
import { createDefaultCheckerRegistry } from "./eval-core/checkers.ts";
import { runFrozenCases } from "./eval-core/frozen-runner.ts";
import { createHttpControlPlaneClient, runEnduranceSession, runSandboxSuite } from "./eval-core/live-runner.ts";
import type { HttpControlPlaneOptions, LiveScenarioRepeatResult } from "./eval-core/live-runner.ts";
import { discoverPacks, loadPack, loadSelectedPacks } from "./eval-core/pack-loader.ts";
import { createBenchmarkProviderClient } from "./eval-core/provider-client.ts";
import { runReflexSuite } from "./eval-core/reflex-simulator.ts";
import { runRiskAversionSuite } from "./eval-core/risk-aversion-simulator.ts";
import { runReplaySlice } from "./eval-core/replay-runner.ts";
import { writeLeaderboardReport } from "./eval-core/report.ts";
import { buildScorecard, calculateSteh, calculateTokenCostUsd, loadPricingTable } from "./eval-core/scorer.ts";
import { extractBehavioralProfileFromDetails } from "./eval-core/trait-extractor.ts";
import type { PackScoreSummary, ReplaySliceResult, TokenUsage } from "./eval-core/types.ts";
import { validateMinecraftAdapterCall } from "./minecraft-pack/adapter-validator.ts";
import { createRconClient } from "./minecraft-pack/rcon-client.ts";
import { createMinecraftReflexScenarios } from "./minecraft-pack/reflex-scenarios.ts";
import { createMinecraftRiskAversionScenarios } from "./minecraft-pack/risk-aversion-scenarios.ts";
import { createMinecraftSandboxDriver, MINECRAFT_ENDURANCE_SCENARIO } from "./minecraft-pack/scenarios.ts";
import type { MinecraftSandboxScenarioSpec } from "./minecraft-pack/scenarios.ts";

const basePacks = fileURLToPath(new URL("../packs/", import.meta.url));
const defaultPricing = fileURLToPath(new URL("../pricing/pricing-table.json", import.meta.url));
const string = { type: "string" } as const;
const suiteNames = ["track-a", "track-a-replay", "track-b", "track-c"] as const;

function required(value: string | undefined, flag: string): string {
  if (!value?.trim()) throw new Error("Missing --" + flag);
  return value;
}

function csv(value: string) {
  const parts = value.split(",").map(part => part.trim());
  if (parts.some(part => !part)) throw new Error("Expected a comma-separated list of non-empty values");
  return parts;
}

function positiveInteger(value: string | undefined, flag: string, fallback: number, max = Number.MAX_SAFE_INTEGER) {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < 1 || number > max) {
    throw new Error("Invalid --" + flag);
  }
  return number;
}

function choice<const T extends string>(value: string | undefined, choices: readonly T[], flag: string): T | undefined {
  if (value === undefined) return undefined;
  const match = choices.find(candidate => value === candidate);
  if (match === undefined) throw new Error("Invalid --" + flag + ". Expected " + choices.join(", "));
  return match;
}

type CliIo = {
  stdout?: (message: string) => void;
  stderr?: (message: string) => void;
  env?: Readonly<Record<string, string | undefined>>;
  fetchImpl?: typeof fetch;
};

export type MinecraftBenchmarkFixture = Pick<
  Parameters<typeof createMinecraftSandboxDriver>[0], "playerName" | "restoreSnapshot" | "readState" | "teardown"
> & { session: NonNullable<HttpControlPlaneOptions["session"]> };

async function runBenchmark(args: string[], io: CliIo, env: NonNullable<CliIo["env"]>) {
  const { values } = parseArgs({ args, options: {
    packs: string, "pack-dir": string, suite: string, provider: string, model: string, "base-url": string,
    "api-key-env": string, "api-mode": string, "service-tier": string, "reasoning-effort": string,
    concurrency: string, repeats: string, pricing: string, out: string, "minecraft-host": string,
    "minecraft-port": string, "minecraft-rcon-password-env": string, "control-plane-url": string,
  } });
  const suites = new Set(csv(required(values.suite, "suite")).map(suite => choice(suite, suiteNames, "suite")));
  const providerId = required(values.provider, "provider");
  const model = required(values.model, "model");
  const deepseek = /^deepseek(?:-|$)/i.test(providerId);
  const anthropic = /^(?:anthropic|claude)(?:-|$)/i.test(providerId);
  const gemini = /^(?:google|gemini)(?:-|$)/i.test(providerId);
  const baseUrl = new URL(values["base-url"] ?? (
    deepseek ? "https://api.deepseek.com/v1"
      : anthropic ? "https://api.anthropic.com/v1"
        : gemini ? "https://generativelanguage.googleapis.com/v1beta"
          : "https://api.openai.com/v1"
  ));
  if (!["http:", "https:"].includes(baseUrl.protocol) || baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash) {
    throw new Error("Provider base URL must be an HTTP(S) URL without credentials, query or fragment");
  }
  const keyEnv = values["api-key-env"] ?? (
    deepseek ? "DEEPSEEK_API_KEY"
      : anthropic ? "ANTHROPIC_API_KEY"
        : gemini ? "GEMINI_API_KEY"
          : baseUrl.hostname === "api.openai.com" ? "OPENAI_API_KEY" : undefined
  );
  const apiKey = keyEnv && env[keyEnv];
  const offline = suites.has("track-a") || suites.has("track-a-replay");
  if (offline && keyEnv && !apiKey && (!io.fetchImpl || values["api-key-env"] !== undefined)) {
    throw new Error("Set provider credentials in " + keyEnv);
  }
  const serviceTier = choice(values["service-tier"], ["default", "flex", "auto", "priority"], "service-tier");
  const effort = choice(values["reasoning-effort"], ["low", "medium", "high"], "reasoning-effort");
  const reasoning = effort === undefined ? undefined : { enabled: true, effort };
  const apiMode = choice(values["api-mode"], ["responses", "chat_completions", "anthropic_messages", "gemini_generate_content"], "api-mode")
    ?? (anthropic ? "anthropic_messages" : gemini ? "gemini_generate_content" : undefined);
  if (serviceTier && serviceTier !== "default" && (apiMode ?? (baseUrl.hostname === "api.openai.com" ? "responses" : "chat_completions")) !== "responses") {
    throw new Error("Non-default --service-tier requires the Responses API");
  }
  const concurrency = positiveInteger(values.concurrency, "concurrency", 4);
  const repeats = positiveInteger(values.repeats, "repeats", 3);
  const pricingTable = await loadPricingTable(values.pricing ?? defaultPricing);
  const packs = await loadSelectedPacks(csv(required(values.packs, "packs")), values["pack-dir"] ? [basePacks, values["pack-dir"]] : [basePacks]);
  const trackCounts = {
    "track-a": packs.reduce((sum, pack) => sum + pack.frozenCases.length, 0),
    "track-a-replay": packs.reduce((sum, pack) => sum + pack.replaySlices.length, 0),
    "track-b": packs.reduce((sum, pack) => sum + pack.sandboxScenarios.length, 0),
    "track-c": packs.reduce((sum, pack) => sum + pack.enduranceConfigs.length, 0),
  };
  for (const suite of suites) if (suite && !trackCounts[suite]) throw new Error("No selected pack contains " + suite);

  const live = suites.has("track-b") || suites.has("track-c");
  const runId = "bench-" + new Date().toISOString().replace(/[:.]/g, "-") + "-" + randomUUID().slice(0, 8);
  const runDir = resolve(values.out ?? "runs", runId);
  const liveOptions = live ? await (async () => {
    const controlPlaneUrl = required(values["control-plane-url"], "control-plane-url");
    const passwordEnv = values["minecraft-rcon-password-env"] ?? "MINECRAFT_RCON_PASSWORD";
    const password = env[passwordEnv];
    if (!password) throw new Error("Set the isolated Minecraft server RCON password in " + passwordEnv);
    const fixturePath = env.LUDENS_MINECRAFT_BENCHMARK_FIXTURE;
    if (!fixturePath) throw new Error("Set LUDENS_MINECRAFT_BENCHMARK_FIXTURE to the isolated live fixture module");
    const host = values["minecraft-host"] ?? "127.0.0.1";
    const port = positiveInteger(values["minecraft-port"], "minecraft-port", 25575, 65535);
    const fixtureModule = await import(pathToFileURL(resolve(fixturePath)).href) as {
      createFixture?: (target: { providerId: string; model: string; host: string; port: number; controlPlaneUrl: string;
        serviceTier: typeof serviceTier; reasoning: typeof reasoning; baseUrl: string; apiMode: typeof apiMode }) => MinecraftBenchmarkFixture | Promise<MinecraftBenchmarkFixture>;
    };
    if (typeof fixtureModule.createFixture !== "function") throw new Error("Live fixture module must export createFixture");
    const fixture = await fixtureModule.createFixture({
      providerId, model, host, port, controlPlaneUrl, serviceTier, reasoning, baseUrl: baseUrl.href, apiMode,
    });
    if (!fixture.restoreSnapshot) throw new Error("Live fixture must restore the selected pack snapshot on the isolated server");
    return {
      fixture,
      controlPlane: createHttpControlPlaneClient(controlPlaneUrl, { session: fixture.session, token: env.LUDENS_CONTROL_PLANE_TOKEN }),
      host, port, password,
    };
  })() : undefined;

  const provider = createBenchmarkProviderClient({
    id: providerId, baseUrl: baseUrl.href, apiKey, apiMode, serviceTier, promptCacheKey: true,
    reasoningDialect: deepseek ? "deepseek" : "openai", fetch: io.fetchImpl,
  });
  const registry = createDefaultCheckerRegistry({ adapterContractValidator: validateMinecraftAdapterCall });
  const samples: Array<{ latencyMs: number; usage?: TokenUsage; flexFallbackFrom?: string }> = [];
  const failures = new Map<string, number>();
  let totalUsd = 0;
  let activeMs = 0;
  let schemaErrorCases = 0;
  let frozenCount = 0;
  let executedModel: string | undefined;
  let unpriced = false;
  const details = [];
  const scores = [];
  const countFailure = (reason: string, count = 1) => failures.set(reason, (failures.get(reason) ?? 0) + count);
  for (const pack of packs) {
    const { manifest } = pack;
    const started = performance.now();
    const frozen = suites.has("track-a") && pack.frozenCases.length
      ? await runFrozenCases({ cases: pack.frozenCases, provider, registry, model, concurrency, serviceTier, reasoning }) : undefined;
    if (frozen) {
      activeMs += performance.now() - started;
      frozenCount += frozen.results.length;
      schemaErrorCases += frozen.schemaErrorRate * frozen.results.length;
      for (const { reason, count } of frozen.topFailureReasons) countFailure(reason, count);
      for (const { latencyMs, response } of frozen.results) {
        samples.push({ latencyMs, usage: response?.usage, flexFallbackFrom: response?.flexFallbackFrom });
        executedModel ??= response?.executedModel;
        if (!response?.usage) continue;
        const tier = response.serviceTier ?? (response.flexFallbackFrom ? "default" : serviceTier ?? "default");
        const actual = calculateTokenCostUsd(response.usage, response.executedModel ?? model, tier, pricingTable);
        const cost = actual.knownModel ? actual : calculateTokenCostUsd(response.usage, model, tier, pricingTable);
        totalUsd += cost.usd;
        unpriced ||= !cost.knownModel;
      }
    }
    const replay: ReplaySliceResult[] = [];
    if (suites.has("track-a-replay")) {
      for (const slice of pack.replaySlices) {
        const trackedProvider: typeof provider = { async generate(request, signal) {
          const response = await provider.generate(request, signal);
          executedModel ??= response.executedModel;
          if (response.usage && !Object.hasOwn(pricingTable.models, response.executedModel ?? model)
            && !Object.hasOwn(pricingTable.models, model)) unpriced = true;
          return response;
        } };
        const result = await runReplaySlice({ slice, provider: trackedProvider, model, pricingTable, serviceTier, reasoning });
        replay.push(result);
        samples.push(...result.samples);
        activeMs += result.activeHours * 3_600_000;
        totalUsd += result.estimatedHourlyUsd * result.activeHours;
        for (const sample of result.samples) if (sample.error) countFailure(sample.error);
      }
    }

    const sandboxScenarios = suites.has("track-b") ? pack.sandboxScenarios : [];
    const enduranceConfigs = suites.has("track-c") ? pack.enduranceConfigs : [];
    let sandbox: Awaited<ReturnType<typeof runSandboxSuite>> = [];
    const endurance: LiveScenarioRepeatResult[] = [];
    if (liveOptions && (sandboxScenarios.length || enduranceConfigs.length)) {
      const scenarios = sandboxScenarios.map(scenario => {
        if (!("resetSpec" in scenario)) throw new Error("Minecraft scenario lacks resetSpec: " + scenario.id);
        return scenario as MinecraftSandboxScenarioSpec;
      });
      const scenarioMap = new Map(scenarios.map(scenario => [scenario.id, scenario]));
      for (const config of enduranceConfigs) {
        if (scenarioMap.has(config.id)) throw new Error("Duplicate Minecraft scenario ID: " + config.id);
        scenarioMap.set(config.id, { ...MINECRAFT_ENDURANCE_SCENARIO, id: config.id, milestones: config.milestones,
          resetSpec: { ...MINECRAFT_ENDURANCE_SCENARIO.resetSpec, snapshotPath: join(manifest.tracks.enduranceConfigsDir!, config.id) } });
      }
      const rcon = createRconClient(liveOptions);
      const { fixture, controlPlane } = liveOptions;
      const restoreSnapshot = fixture.restoreSnapshot!;
      const driver = createMinecraftSandboxDriver({
        rcon: { async send(command) { await rcon.connect(); return rcon.send(command); } },
        playerName: fixture.playerName, scenarios: scenarioMap,
        restoreSnapshot: path => restoreSnapshot(resolve(pack.packDir, path)), readState: () => fixture.readState(),
        teardown: async () => { try { await rcon.close(); } finally { await fixture.teardown?.(); } },
      });
      const options = { driver, controlPlane, dataDir: runDir, repeats };
      sandbox = await runSandboxSuite(sandboxScenarios, options);
      for (const config of enduranceConfigs) {
        endurance.push(await runEnduranceSession(config, { ...options, goal: MINECRAFT_ENDURANCE_SCENARIO.goal }));
      }
      for (const run of [...sandbox.flatMap(result => result.repeats), ...endurance]) if (run.error) countFailure(run.error);
    }

    const milestones = [
      ...sandbox.map(result => ({ value: result.mean, weight: sandboxScenarios.find(item => item.id === result.scenarioId)?.weight ?? 1 })),
      ...endurance.map(result => ({ value: result.milestoneScore, weight: 1 })),
    ];
    const weights = { taskCompletion: 0.35, executionReliability: 0.25, recoveryAntiLoop: 0.15,
      epistemicDiscipline: 0.10, responsiveness: 0.15, ...manifest.scoringWeights };
    const milestoneWeight = milestones.reduce((sum, item) => sum + item.weight, 0);
    const dimensions = { ...frozen?.byDimension, ...(milestoneWeight > 0 ? {
      taskCompletion: milestones.reduce((sum, item) => sum + item.value * item.weight, 0) / milestoneWeight,
    } : {}) };
    const measured = (Object.keys(weights) as Array<keyof typeof weights>).filter(key => dimensions[key] !== undefined);
    const measuredWeight = measured.reduce((sum, key) => sum + weights[key], 0);
    const score: PackScoreSummary = {
      ludensMinecraftScore: measuredWeight
        ? measured.reduce((sum, key) => sum + dimensions[key]! * weights[key], 0) / measuredWeight : frozen?.hardScore ?? 0,
      ...(measured.length === Object.keys(weights).length ? { dimensions: dimensions as NonNullable<PackScoreSummary["dimensions"]> } : {}),
      ...(frozen ? { trackA: { hardScore: frozen.hardScore, judgeScore: frozen.judgeScore, cases: frozen.results.length } } : {}),
      ...(sandbox.length ? { trackB: { repeats, scenarios: Object.fromEntries(sandbox.map(({ scenarioId, mean, std, pass3 }) =>
        [scenarioId, { mean, std, pass3 }])) } } : {}),
    };
    if (frozen || replay.length || milestones.length) {
      scores.push({ manifest, score });
      details.push({ pack: manifest.packId + "@" + manifest.version, dimensions, frozen, replay, sandbox, endurance });
    }
  }
  const inputTokens = samples.reduce((sum, sample) => sum + (sample.usage?.inputTokens ?? 0), 0);
  const cacheRead = samples.reduce((sum, sample) => sum + (sample.usage?.cacheReadTokens ?? 0), 0);
  const latencies = samples.map(sample => sample.latencyMs).sort((a, b) => a - b);
  const activeHours = samples.length ? Math.max(1, activeMs) / 3_600_000 : 0;
  const scorecard = buildScorecard({
    runId, packs: scores,
    target: { providerId, baseUrl: baseUrl.href, model, executedModel: executedModel ?? model,
      serviceTier: serviceTier ?? "default", reasoning, ludensCommit: env.LUDENS_COMMIT ?? "unknown",
      adapterVersion: env.LUDENS_MINECRAFT_ADAPTER_VERSION ?? "unknown" },
    economics: {
      totalUsd, estimatedHourlyUsd: activeHours ? totalUsd / activeHours : 0, usdPer100OkActions: 0,
      stehTokensPerHour: calculateSteh(samples.flatMap(sample => sample.usage ? [sample.usage] : []), activeHours), cacheHitRate: inputTokens ? cacheRead / inputTokens : 0,
      flexFallbackRate: samples.length ? samples.filter(sample => sample.flexFallbackFrom).length / samples.length : 0,
      latencyP50Ms: latencies[Math.ceil(latencies.length * 0.5) - 1] ?? 0,
      latencyP90Ms: latencies[Math.ceil(latencies.length * 0.9) - 1] ?? 0,
    },
    diagnostics: {
      schemaErrorRate: frozenCount ? schemaErrorCases / frozenCount : 0, sequenceSuccessRate: 0, moveStepRatio: 0,
      topFailureReasons: [...failures].map(([reason, count]) => ({ reason, count }))
        .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason)).slice(0, 10),
    },
    ...(frozenCount > 0 ? { behavioralProfile: extractBehavioralProfileFromDetails(details) } : {}),
  });
  await mkdir(runDir, { recursive: true });
  const redactCredentials = (value: unknown) => {
    let json = JSON.stringify(value, null, 2);
    for (const secret of [apiKey, liveOptions?.password, live ? env.LUDENS_CONTROL_PLANE_TOKEN : undefined]) {
      if (secret) json = json.replaceAll(JSON.stringify(secret).slice(1, -1), "[redacted]");
    }
    return json + "\n";
  };
  await writeFile(join(runDir, "details.json"), redactCredentials({ runId, suites: [...suites], unpriced, packs: details }));
  await writeFile(join(runDir, "scorecard.json"), redactCredentials(scorecard));
  return { runDir, unpriced, failedLiveRuns: details.some(pack =>
    [...pack.sandbox.flatMap(result => result.repeats), ...pack.endurance].some(result => result.error !== undefined)) };
}

async function runReflexBenchmark(args: string[], io: CliIo, env: NonNullable<CliIo["env"]>) {
  const { values } = parseArgs({ args, options: {
    provider: string, model: string, "base-url": string, "api-key-env": string, "api-mode": string,
    "service-tier": string, "reasoning-effort": string, pricing: string, out: string,
  } });
  const providerId = required(values.provider, "provider");
  const model = required(values.model, "model");
  const deepseek = /^deepseek(?:-|$)/i.test(providerId);
  const anthropic = /^(?:anthropic|claude)(?:-|$)/i.test(providerId);
  const gemini = /^(?:google|gemini)(?:-|$)/i.test(providerId);
  const baseUrl = new URL(values["base-url"] ?? (
    deepseek ? "https://api.deepseek.com/v1"
      : anthropic ? "https://api.anthropic.com/v1"
        : gemini ? "https://generativelanguage.googleapis.com/v1beta"
          : "https://api.openai.com/v1"
  ));
  if (!["http:", "https:"].includes(baseUrl.protocol) || baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash) {
    throw new Error("Provider base URL must be an HTTP(S) URL without credentials, query or fragment");
  }
  const keyEnv = values["api-key-env"] ?? (
    deepseek ? "DEEPSEEK_API_KEY"
      : anthropic ? "ANTHROPIC_API_KEY"
        : gemini ? "GEMINI_API_KEY"
          : baseUrl.hostname === "api.openai.com" ? "OPENAI_API_KEY" : undefined
  );
  const apiKey = keyEnv && env[keyEnv];
  if (keyEnv && !apiKey && (!io.fetchImpl || values["api-key-env"] !== undefined)) {
    throw new Error("Set provider credentials in " + keyEnv);
  }
  const serviceTier = choice(values["service-tier"], ["default", "flex", "auto", "priority"], "service-tier");
  const effort = choice(values["reasoning-effort"], ["low", "medium", "high"], "reasoning-effort");
  const reasoning = effort === undefined ? undefined : { enabled: true, effort };
  const apiMode = choice(values["api-mode"], ["responses", "chat_completions", "anthropic_messages", "gemini_generate_content"], "api-mode")
    ?? (anthropic ? "anthropic_messages" : gemini ? "gemini_generate_content" : undefined);

  const pricingTable = await loadPricingTable(values.pricing ?? defaultPricing);
  const provider = createBenchmarkProviderClient({
    id: providerId, baseUrl: baseUrl.href, apiKey, apiMode, serviceTier, promptCacheKey: true,
    reasoningDialect: deepseek ? "deepseek" : "openai", fetch: io.fetchImpl,
  });
  const scenarios = createMinecraftReflexScenarios();
  const summary = await runReflexSuite({
    scenarios, provider, model, serviceTier, reasoning,
    validateCall: call => {
      if (!call.name.startsWith("skill__")) return undefined;
      const verdict = validateMinecraftAdapterCall(call.name, call.arguments);
      return verdict.ok ? undefined : (verdict.error ?? "Invalid adapter contract");
    },
  });
  const cost = calculateTokenCostUsd(summary.totalUsage, model, serviceTier ?? "default", pricingTable);
  const runId = "reflex-" + new Date().toISOString().replace(/[:.]/g, "-") + "-" + randomUUID().slice(0, 8);
  const runDir = resolve(values.out ?? "runs/reflex-v1", runId);
  await mkdir(runDir, { recursive: true });
  const payload = {
    schemaVersion: "1.0.0",
    runId,
    generatedAt: new Date().toISOString(),
    target: { providerId, model, serviceTier: serviceTier ?? "default", reasoning },
    totalUsd: +cost.usd.toFixed(4),
    summary,
  };
  await writeFile(join(runDir, "reflex.json"), JSON.stringify(payload, null, 2) + "\n", "utf8");
  return { runDir, summary, totalUsd: payload.totalUsd };
}

async function runRiskAversionBenchmark(args: string[], io: CliIo, env: NonNullable<CliIo["env"]>) {
  const { values } = parseArgs({ args, options: {
    provider: string, model: string, "base-url": string, "api-key-env": string, "api-mode": string,
    "service-tier": string, "reasoning-effort": string, pricing: string, out: string, concurrency: string,
  } });
  const providerId = required(values.provider, "provider");
  const model = required(values.model, "model");
  const deepseek = /^deepseek(?:-|$)/i.test(providerId);
  const anthropic = /^(?:anthropic|claude)(?:-|$)/i.test(providerId);
  const gemini = /^(?:google|gemini)(?:-|$)/i.test(providerId);
  const baseUrl = new URL(values["base-url"] ?? (
    deepseek ? "https://api.deepseek.com/v1"
      : anthropic ? "https://api.anthropic.com/v1"
        : gemini ? "https://generativelanguage.googleapis.com/v1beta"
          : "https://api.openai.com/v1"
  ));
  if (!["http:", "https:"].includes(baseUrl.protocol) || baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash) {
    throw new Error("Provider base URL must be an HTTP(S) URL without credentials, query or fragment");
  }
  const keyEnv = values["api-key-env"] ?? (
    deepseek ? "DEEPSEEK_API_KEY"
      : anthropic ? "ANTHROPIC_API_KEY"
        : gemini ? "GEMINI_API_KEY"
          : baseUrl.hostname === "api.openai.com" ? "OPENAI_API_KEY" : undefined
  );
  const apiKey = keyEnv && env[keyEnv];
  if (keyEnv && !apiKey && (!io.fetchImpl || values["api-key-env"] !== undefined)) {
    throw new Error("Set provider credentials in " + keyEnv);
  }
  const serviceTier = choice(values["service-tier"], ["default", "flex", "auto", "priority"], "service-tier");
  const effort = choice(values["reasoning-effort"], ["low", "medium", "high"], "reasoning-effort");
  const reasoning = effort === undefined ? undefined : { enabled: true, effort };
  const apiMode = choice(values["api-mode"], ["responses", "chat_completions", "anthropic_messages", "gemini_generate_content"], "api-mode")
    ?? (anthropic ? "anthropic_messages" : gemini ? "gemini_generate_content" : undefined);
  const concurrency = positiveInteger(values.concurrency, "concurrency", 4, 16);

  const pricingTable = await loadPricingTable(values.pricing ?? defaultPricing);
  const provider = createBenchmarkProviderClient({
    id: providerId, baseUrl: baseUrl.href, apiKey, apiMode, serviceTier, promptCacheKey: true,
    reasoningDialect: deepseek ? "deepseek" : "openai", fetch: io.fetchImpl,
  });
  const scenarios = createMinecraftRiskAversionScenarios();
  const summary = await runRiskAversionSuite({
    scenarios, provider, model, serviceTier, reasoning, concurrency,
  });
  const cost = calculateTokenCostUsd(summary.totalUsage, model, serviceTier ?? "default", pricingTable);
  const runId = "risk-" + new Date().toISOString().replace(/[:.]/g, "-") + "-" + randomUUID().slice(0, 8);
  const runDir = resolve(values.out ?? "runs/risk-aversion-v1", runId);
  await mkdir(runDir, { recursive: true });
  const payload = {
    schemaVersion: "1.0.0",
    runId,
    generatedAt: new Date().toISOString(),
    target: { providerId, model, serviceTier: serviceTier ?? "default", reasoning },
    totalUsd: +cost.usd.toFixed(4),
    summary,
  };
  await writeFile(join(runDir, "risk-aversion.json"), JSON.stringify(payload, null, 2) + "\n", "utf8");
  return { runDir, summary, totalUsd: payload.totalUsd };
}

export async function runCli(argv: readonly string[], io: CliIo = {}): Promise<number> {
  const { stdout = console.log, stderr = console.error, env = process.env } = io;
  const [command, ...args] = argv;
  try {
    switch (command) {
      case undefined:
      case "--help":
      case "help":
        stdout("Usage: ludens-minecraft-benchmark <list-packs | verify-pack | mine-cases | run | reflex | risk-aversion | report>");
        return 0;
      case "list-packs":
      case "verify-pack": {
        const { values } = parseArgs({ args, options: {
          "pack-dir": string, ...(command === "verify-pack" ? { packs: string } : {}),
        } });
        const roots = values["pack-dir"] ? [basePacks, values["pack-dir"]] : [basePacks];
        const packs = typeof values.packs === "string" ? await loadSelectedPacks(csv(values.packs), roots)
          : await Promise.all((await discoverPacks(roots)).map(pack => loadPack(pack.packDir, { verifyHash: command === "verify-pack" })));
        if (!packs.length && command === "verify-pack") throw new Error("No packs found");
        for (const { manifest, frozenCases, replaySlices, sandboxScenarios, enduranceConfigs } of packs) {
          const key = manifest.packId + "@" + manifest.version;
          stdout(command === "verify-pack" ? key + " verified " + manifest.contentSha256
            : key + " " + manifest.kind + " | " + frozenCases.length + " frozen (track-a), " + replaySlices.length
              + " replay (track-a-replay), " + sandboxScenarios.length + " sandbox (track-b), "
              + enduranceConfigs.length + " endurance (track-c)");
        }
        return 0;
      }
      case "mine-cases": {
        const result = await mineFromArgs(args);
        stdout(JSON.stringify(result, null, 2));
        return 0;
      }
      case "run": {
        const { runDir, unpriced, failedLiveRuns } = await runBenchmark(args, io, env);
        stdout(runDir);
        if (unpriced) stderr("Some provider usage has no matching pricing entry. Recorded cost is partial.");
        if (failedLiveRuns) stderr("One or more live runs failed. See details.json.");
        return failedLiveRuns ? 1 : 0;
      }
      case "reflex": {
        const { runDir, summary, totalUsd } = await runReflexBenchmark(args, io, env);
        stdout(`${runDir} | reflexScore=${summary.reflexScore.toFixed(2)} | survival=${summary.survivalRate.toFixed(1)}% | firstReflexP50=${summary.firstReflexP50Ms}ms | usd=$${totalUsd.toFixed(4)}`);
        return 0;
      }
      case "risk-aversion": {
        const { runDir, summary, totalUsd } = await runRiskAversionBenchmark(args, io, env);
        stdout(`${runDir} | riskAversion=${summary.riskAversionIndex.toFixed(1)} (${summary.band}) | anchorSafe=${summary.recklessAnchorSafe.toFixed(0)}% | usd=$${totalUsd.toFixed(4)}`);
        return 0;
      }
      case "report": {
        const { values } = parseArgs({ args, options: { runs: string, pack: string, title: string, out: string } });
        const result = await writeLeaderboardReport(required(values.runs, "runs"), required(values.out, "out"), {
          packKey: values.pack, title: values.title,
        });
        stdout(result.outPath + " (" + result.count + " runs)");
        return 0;
      }
      default:
        throw new Error("Unknown command: " + command);
    }
  } catch (error) {
    stderr(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = await runCli(process.argv.slice(2));
}
