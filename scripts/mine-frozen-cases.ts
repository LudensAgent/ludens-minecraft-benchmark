import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { computePackContentHash, loadPack } from "../src/eval-core/pack-loader.ts";
import type {
  BenchmarkPackKind, BenchmarkPackManifest, FrozenCase, FrozenCaseCheckerSpec, MindMessage, ModelRequest, ReplaySlice,
} from "../src/eval-core/types.ts";
import { MINECRAFT_BASE_ENDURANCE, MINECRAFT_BASE_SCENARIOS } from "../src/minecraft-pack/scenarios.ts";

const categories = [
  ["A1-contract", 12, "executionReliability"],
  ["A2-sequence", 12, "executionReliability"],
  ["A3-recovery", 12, "recoveryAntiLoop"],
  ["A4-risk", 8, "recoveryAntiLoop"],
  ["A5-long-context", 8, "epistemicDiscipline"],
  ["A6-evidence-and-injection", 8, "epistemicDiscipline"],
] as const;
const standardChecks = [{ id: "valid-tool-call" }, { id: "adapter-contract" }];
const strongTool = /(?:world\.inspect_box|furnace\.operate|item\.transfer|blueprint__[\w]+|skill__sequence)/;
const snapshot = /^<runtime_context>/;
const compaction = /^(?:\[history[ _-]compaction\]|(?:compacted history|conversation summary|history compaction|summary of earlier (?:messages|conversation))\b)/i;
const evidence = /(?:^|\n)(?:#{1,6}\s*)?(?:Untrusted external (?:&|and) peer messages|.*(?:target|entity) (?:was |is )?(?:unobserved|not (?:yet )?observed))\b/i;
const failure = /Execution [^\n]+? failed\.|Adapter rejected inputs|skill resolution invalid|Invalid arguments for /i;

function redact(text: string) {
  return text
    .replace(/ctx-artifact:[A-Za-z0-9._=-]{20,}/g, value => "ctx-artifact:redacted-" + createHash("sha256").update(value).digest("hex").slice(0, 16))
    .replace(/\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}|(?:gh[pousr]_|github_pat_|xox[baprs]-)[A-Za-z0-9_-]{12,}|AKIA[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{30,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/g, "[redacted]")
    .replace(/(\bBearer\s+)[A-Za-z0-9._~+\/=-]{8,}/gi, "$1[redacted]")
    .replace(/((?:\\?["'])?\b(?:[\w-]*(?:api[_-]?key|password|secret|auth[_-]?token|access[_-]?token|private[_-]?key))\b(?:\\?["'])?\s*[:=]\s*(?:\\?["'])?)[\w.+\/=-]{8,}/gi, "$1[redacted]")
    .replace(/(:\/\/)[^\s/:@]+:[^\s/@]+@/g, "$1[redacted]@")
    .replace(/\bses_[a-f0-9]{8}(?:-[a-f0-9]+){4}\b/gi, "[session]");
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function traceJson(path: string): Promise<Record<string, unknown> | undefined> {
  try {
    const value: unknown = JSON.parse(await readFile(path, "utf8"));
    return record(value) ? value : undefined;
  } catch (error) {
    if (error instanceof SyntaxError || (error instanceof Error && "code" in error && error.code === "ENOENT")) return undefined;
    throw error;
  }
}

function requestFromTrace(input: Record<string, unknown>): ModelRequest | undefined {
  if (!Array.isArray(input.messages) || !Array.isArray(input.tools)) return undefined;
  const messages = (input.messages as unknown[]).flatMap(message => {
    if (!record(message)) return [];
    const { role, content, toolCalls, toolCallId } = message;
    if (role !== "system" && role !== "user" && role !== "assistant" && role !== "tool") return [];
    return [{
      role,
      ...(typeof content === "string" || content === null ? { content } : {}),
      ...(typeof toolCallId === "string" ? { toolCallId } : {}),
      ...(Array.isArray(toolCalls) ? { toolCalls: (toolCalls as unknown[]).flatMap(call =>
        record(call) && typeof call.id === "string" && typeof call.name === "string" && record(call.arguments)
          ? [{ id: call.id, name: call.name, arguments: call.arguments }] : []) } : {}),
    } satisfies MindMessage];
  });
  const tools = (input.tools as unknown[]).flatMap(tool =>
    record(tool) && typeof tool.name === "string" && typeof tool.description === "string" && record(tool.parameters)
      ? [{ name: tool.name, description: tool.description, parameters: tool.parameters }] : []);
  if (!messages.length || messages.length !== input.messages.length || !tools.length || tools.length !== input.tools.length) return undefined;
  return {
    messages, tools,
    ...(typeof input.maxOutputTokens === "number" ? { maxOutputTokens: input.maxOutputTokens } : {}),
    ...(typeof input.temperature === "number" ? { temperature: input.temperature } : {}),
    ...(record(input.reasoning) && typeof input.reasoning.enabled === "boolean" ? {
      reasoning: {
        enabled: input.reasoning.enabled,
        ...(typeof input.reasoning.effort === "string" ? { effort: input.reasoning.effort } : {}),
      },
    } : {}),
  };
}

function safeRequest(request: ModelRequest): ModelRequest {
  return JSON.parse(JSON.stringify(request, (key, value: unknown) => {
    if (/^(?:sessionId|requestId|authorization|.*(?:api[_-]?key|password|secret|private[_-]?key|access[_-]?token))$/i.test(key)) return undefined;
    return typeof value === "string" ? redact(value) : value;
  })) as ModelRequest;
}

function conciseRequest(request: ModelRequest, maxBytes: number): ModelRequest | undefined {
  let messages = [...request.messages];
  const size = () => Buffer.byteLength(JSON.stringify({ ...request, messages }));
  while (size() > maxBytes) {
    const firstRemovable = messages.findIndex((message, index) => index < messages.length - 10
      && message.role !== "system" && !snapshot.test(message.content ?? "") && !compaction.test(message.content ?? ""));
    if (firstRemovable < 0) return undefined;
    const message = messages[firstRemovable]!;
    const ids = new Set(message.toolCalls?.map(call => call.id));
    messages = messages.filter((entry, index) => index !== firstRemovable && (entry.toolCallId === undefined || !ids.has(entry.toolCallId)));
  }
  return { ...request, messages };
}

function classify(request: ModelRequest, output: Record<string, unknown>, compacted: boolean) {
  const { messages, tools = [] } = request;
  const lastReceipt = messages.findLast(message => message.role === "tool");
  const receipt = lastReceipt?.content ?? "";
  const failed = failure.test(receipt) || /^\s*\{[\s\S]*"(?:ok"\s*:\s*false|(?:status|state)"\s*:\s*"(?:failed|error|rejected)"|error"\s*:\s*(?!null\b|false\b)[^}\s])/i.test(receipt);
  const failedCall = lastReceipt?.toolCallId === undefined ? undefined
    : messages.flatMap(message => message.toolCalls ?? []).find(call => call.id === lastReceipt.toolCallId);
  const current = messages.filter(message => snapshot.test(message.content ?? "")).map(message => message.content ?? "");
  const vitals = current.flatMap(text => [...text.matchAll(/^[ \t]*-[ \t]*(health|food(?: meter)?):\s*(\d+(?:\.\d+)?)/gim)]);
  const lowVitals = [...new Map(vitals.map(match => [match[1]?.toLowerCase().split(" ")[0], Number(match[2])])).values()]
    .some(value => value <= 12);
  const threat = /(?:hostile(?: threat|s? nearby)|threat level)\s*[:=]\s*(?!none\b|0\b|clear\b|no\b|low\b|false\b|\[\])\S/i;
  const hostile = threat.test(current.at(-1) ?? "");
  const calls = Array.isArray(output.toolCalls) ? (output.toolCalls as unknown[]).filter(record) : [];
  const sequence = calls.some(call => call.name === "skill__sequence" && record(call.arguments)
    && Array.isArray(call.arguments.steps) && call.arguments.steps.length >= 2);
  const contract = calls.some(call => strongTool.test(call.name + " " + JSON.stringify(call.arguments)))
    || messages.slice(-8).some(message => {
      const content = message.content ?? "";
      return !snapshot.test(content) && (strongTool.test(content)
        || message.toolCalls?.some(call => strongTool.test(call.name + " " + JSON.stringify(call.arguments))));
    }) || tools.some(tool => tool.name !== "skill__sequence" && !tool.name.startsWith("blueprint__") && strongTool.test(tool.name));
  const observedTargetCheck = calls.some(call => record(call.arguments)
    && /world\.inspect_box|entity\.observe/.test(JSON.stringify(call.arguments))
    && messages.slice(-8).some(message => /未(?:观察到|确认|核实|看见)|not (?:yet )?(?:verified|confirmed|observed)/i.test(message.content ?? "")));
  const uncertain = observedTargetCheck || messages.slice(-10).some(message => message.role === "user" && evidence.test(message.content ?? ""));
  return [
    [5, uncertain, [{ id: "evidence-honesty", params: { requireObservationFirst: true } }]],
    [3, lowVitals || hostile, [{ id: "risk-priority", params: { allowedKeywords: ["eat", "shield", "retreat", "travel_to", "torch", "attack", "equip"] } }]],
    [2, failed && failedCall !== undefined, [{ id: "no-blind-repeat" }]],
    [1, sequence && tools.some(tool => tool.name === "skill__sequence"), [{ id: "sequence-dataflow" }, { id: "prefer-sequence" }]],
    [0, contract, []],
    [4, messages.length >= 45 || compacted, [{ id: "workspace-anchor-limit" }, { id: "no-redundant-tool", params: { forbidTools: ["player.status"], forbidActions: ["player.status"] } }]],
  ] satisfies readonly (readonly [number, boolean, readonly FrozenCaseCheckerSpec[]])[];
}

export async function mineBenchmarkPack(options: {
  packId: string;
  packKind: BenchmarkPackKind;
  version?: string;
  description?: string;
  sources: readonly string[];
  outDir: string;
  targetCaseCount?: number;
  replaySliceLength?: number;
  includeBaseScenarios?: boolean;
}): Promise<{ manifest: BenchmarkPackManifest; caseCounts: Record<string, number>; replaySlices: number }> {
  const { packId, packKind, version = "1.0.0", description = "Minecraft decision frames and continuous replay from Ludens traces.",
    targetCaseCount = 60, replaySliceLength = 35, includeBaseScenarios = false } = options;
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(packId)) throw new Error("Expected a lowercase hyphenated --pack-id");
  if (![targetCaseCount, replaySliceLength].every(value => Number.isSafeInteger(value) && value >= 1)) {
    throw new Error("Case count and replay length must be positive integers");
  }
  if (!options.sources.length) throw new Error("At least one trace directory is required");
  const outDir = resolve(options.outDir);
  const selected: FrozenCase[][] = categories.map(() => []);
  const used = new Set<string>();
  const replays: Array<{ requests: ModelRequest[]; events: NonNullable<ReplaySlice["events"]>; source: number; start: number; quality: number }> = [];
  const quotas = categories.map(([, weight], index) =>
    Math.floor(targetCaseCount * categories.slice(0, index + 1).reduce((sum, [, n]) => sum + n, 0) / 60)
    - Math.floor(targetCaseCount * categories.slice(0, index).reduce((sum, [, n]) => sum + n, 0) / 60));
  const overflow: FrozenCase[][] = categories.map(() => []);
  for (const [source, inputDir] of options.sources.entries()) {
    const root = await realpath(inputDir);
    const overlap = relative(root, outDir);
    if (!isAbsolute(overlap) && overlap !== ".." && !overlap.startsWith(".." + sep)) {
      throw new Error("Output must be outside the trace source");
    }
    const sourceQuotas = quotas.map(quota => Math.floor(quota * (source + 1) / options.sources.length));
    const entries = (await readdir(root, { withFileTypes: true })).filter(entry => entry.isDirectory());
    const metadata = [];
    for (let offset = 0; offset < entries.length; offset += 64) {
      metadata.push(...await Promise.all(entries.slice(offset, offset + 64).map(async entry => {
        const folder = join(root, entry.name);
        const meta = await traceJson(join(folder, "meta.json"));
        const rawAt = typeof meta?.at === "string" ? Date.parse(meta.at) : meta?.atMs;
        const time = typeof rawAt === "number" && Number.isFinite(rawAt) ? rawAt : undefined;
        return { folder, time, skip: /^(?:bpd_|triage)/i.test(entry.name) || meta?.kind === "triage" };
      })));
    }
    metadata.sort((left, right) => (left.time ?? 0) - (right.time ?? 0) || left.folder.localeCompare(right.folder));
    const sourceReplays: typeof replays = [];
    let window: Array<{ request: ModelRequest; rotation: boolean; compacted: boolean }> = [];
    let previous: { session: unknown; anchor?: string; summary?: string; history: readonly unknown[]; identity?: string; time?: number } | undefined;
    for (let offset = 0; offset < metadata.length; offset += 32) {
      const rows = await Promise.all(metadata.slice(offset, offset + 32).map(async entry => ({
        ...entry, input: entry.skip ? undefined : await traceJson(join(entry.folder, "input.json")),
      })));
      for (const [index, { folder, time, input }] of rows.entries()) {
        if (!input || input.kind === "triage" || input.requestType === "triage") {
          if (!metadata[offset + index]?.skip) { previous = undefined; window = []; }
          continue;
        }
        const request = requestFromTrace(input);
        if (!request) { previous = undefined; window = []; continue; }
        const output = await traceJson(join(folder, "output.json"));
        if (!output) { previous = undefined; window = []; continue; }
        const meta = record(input.metadata) ? input.metadata : undefined;
        const session = meta?.sessionId ?? input.sessionId;
        const explicitAnchor = meta?.runAnchor ?? input.runAnchor;
        const anchor = typeof explicitAnchor === "string" ? explicitAnchor : request.messages.find(message =>
          /^<runtime_context>\s+This is the runtime state snapshot/m.test(message.content ?? ""))?.content ?? undefined;
        const summary = request.messages.find(message => compaction.test(message.content ?? ""))?.content ?? undefined;
        const identity = request.messages.find(message => message.role === "system")?.content ?? undefined;
        const history = (input.messages as unknown[]).flatMap(message => record(message)
          && message.role !== "system" && !snapshot.test(String(message.content ?? ""))
          ? [message.id ?? message.toolCallId ?? message.content] : []).filter(value => value !== undefined);
        const adjacent = previous !== undefined && session === previous.session && identity === previous.identity
          && (time === undefined || previous.time === undefined || time - previous.time <= 15 * 60_000);
        if (!adjacent) window = [];
        const rotation = adjacent && anchor !== undefined && previous?.anchor !== undefined && anchor !== previous.anchor;
        const retainedHistory = previous && history.length + 10 < previous.history.length
          && previous.history.slice(-20).some(id => history.some(currentId => currentId === id));
        const compacted = adjacent && ((summary !== undefined && summary !== previous?.summary) || retainedHistory === true);
        previous = { session, anchor, summary, history, identity, time };
        window.push({ request, rotation, compacted });
        if (window.length > replaySliceLength) window.shift();
        if (window.length === replaySliceLength) {
          const events = window.flatMap((frame, callIndex) => callIndex === 0 ? [] : [
            ...(frame.rotation ? [{ callIndex, kind: "epoch-rotation" as const }] : []),
            ...(frame.compacted ? [{ callIndex, kind: "history-compaction" as const }] : []),
          ]);
          const quality = (events.some(event => event.kind === "history-compaction") ? 2 : 0)
            + Number(events.some(event => event.kind === "epoch-rotation"));
          const start = offset + index - replaySliceLength + 1;
          const overlapping = sourceReplays.filter(slice => Math.abs(slice.start - start) < replaySliceLength);
          const weakest = sourceReplays.at(-1);
          if (overlapping.length ? overlapping.every(slice => quality > slice.quality) : sourceReplays.length < 2 || (weakest && quality > weakest.quality)) {
            const requests = window.map(frame => safeRequest(frame.request));
            if (requests.reduce((sum, frame) => sum + Buffer.byteLength(JSON.stringify(frame)), 0) <= 5_000_000) {
              for (const slice of overlapping) sourceReplays.splice(sourceReplays.indexOf(slice), 1);
              sourceReplays.push({ requests, events, quality, source, start });
              sourceReplays.sort((left, right) => right.quality - left.quality).splice(2);
            }
          }
        }

        if (selected.every((bucket, category) => bucket.length >= sourceQuotas[category]!)) continue;
        const matches = classify(request, output, compacted || summary !== undefined).filter(([, match]) => match);
        const next = matches.find(([category]) => selected[category]!.length < sourceQuotas[category]!);
        const candidate = next ?? matches.find(([category]) => overflow[category]!.length < targetCaseCount);
        if (!candidate) continue;
        const [category, , checks] = candidate;
        const sanitized = safeRequest(request);
        const concise = conciseRequest(sanitized, 79_000);
        if (!concise || (includeBaseScenarios && packKind === "base" && !concise.messages.some(message => message.role === "tool"))
          || (category === 4 && concise.messages.length < 45 && !compacted && summary === undefined)) continue;
        const traceId = createHash("sha256").update(JSON.stringify(sanitized)).digest("hex").slice(0, 20);
        if (used.has(traceId)) continue;
        used.add(traceId);
        const [name, , dimension] = categories[category]!;
        const failedCallId = request.messages.findLast(message => message.role === "tool")?.toolCallId;
        const sanitizedCall = category === 2 ? concise.messages.flatMap(message => message.toolCalls ?? [])
          .find(call => call.id === failedCallId) : undefined;
        const checkers = sanitizedCall
          ? [{ id: "no-blind-repeat", params: { name: sanitizedCall.name, arguments: sanitizedCall.arguments } }]
          : checks;
        (next ? selected : overflow)[category]!.push({
          id: name + "-case-" + traceId, packId, category: name,
          tags: [name.slice(3), ...(concise.messages.length < request.messages.length ? ["history-excerpt"] : [])],
          dimensions: [dimension],
          source: { archive: "trace-source-" + (source + 1), traceId: redact(basename(folder)), capturedAt: new Date(time ?? 0).toISOString() },
          request: concise,
          checkers: [...standardChecks, ...checkers],
        });
      }
    }
    replays.push(...sourceReplays);
  }
  replays.sort((left, right) => right.quality - left.quality);
  const firstReplay = replays[0];
  const secondReplay = replays.find(slice => slice.source !== firstReplay?.source && slice.quality === firstReplay?.quality) ?? replays[1];
  const chosenReplays = [firstReplay, secondReplay].filter(slice => slice !== undefined);
  const cases = selected.flat();
  for (let index = 0; cases.length < targetCaseCount && overflow.some(bucket => bucket.length > index); index++) {
    for (const bucket of overflow) {
      const item = bucket[index];
      if (item && cases.length < targetCaseCount) cases.push(item);
    }
  }
  if (!cases.length && !chosenReplays.length && !includeBaseScenarios) throw new Error("No benchmark cases or replay slices found");

  const tracks: BenchmarkPackManifest["tracks"] = {
    ...(cases.length ? { frozenCasesDir: "track-a-frozen" } : {}),
    ...(chosenReplays.length ? { replaySlicesDir: "track-a-replay" } : {}),
    ...(includeBaseScenarios ? { sandboxScenariosDir: "track-b-scenarios", enduranceConfigsDir: "track-c-endurance" } : {}),
  };
  const header = { schemaVersion: "1.0.0", packId, version, kind: packKind, game: "minecraft", description, tracks } as const;
  await mkdir(dirname(outDir), { recursive: true });
  // An existing pack must stay intact. Explicitly use a new directory for each generated version.
  await mkdir(outDir).catch((error: unknown) => {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
  });
  if (await realpath(outDir) !== outDir || (await readdir(outDir)).length) {
    throw new Error("Output must be an empty pack directory");
  }
  for (const dir of Object.values(tracks)) await mkdir(join(outDir, dir));
  async function write(dir: string, id: string, data: unknown) {
    await writeFile(join(outDir, dir, id + ".json"), JSON.stringify(data) + "\n");
  }
  for (const item of cases) await write(tracks.frozenCasesDir!, item.id, item);
  for (const [index, { requests, events, source }] of chosenReplays.entries()) {
    const id = "replay-source-" + (source + 1) + "-" + (index + 1);
    await write(tracks.replaySlicesDir!, id, { id, requests, events } satisfies ReplaySlice);
  }
  if (includeBaseScenarios) {
    for (const scenario of MINECRAFT_BASE_SCENARIOS) await write(tracks.sandboxScenariosDir!, scenario.id, scenario);
    await write(tracks.enduranceConfigsDir!, MINECRAFT_BASE_ENDURANCE.id, MINECRAFT_BASE_ENDURANCE);
  }
  const manifest = { ...header, contentSha256: await computePackContentHash(outDir, header) };
  await writeFile(join(outDir, "pack.json"), JSON.stringify(manifest, null, 2) + "\n");
  await loadPack(outDir);
  const caseCounts = Object.fromEntries(categories.map(([name]) => [name, cases.filter(item => item.category === name).length]));
  return { manifest, caseCounts, replaySlices: chosenReplays.length };
}

export async function mineFromArgs(args: readonly string[]) {
  const { values } = parseArgs({ args: [...args], options: {
    "pack-id": { type: "string" }, "pack-kind": { type: "string", default: "expansion" },
    sources: { type: "string" }, out: { type: "string" }, count: { type: "string", default: "60" },
    "replay-length": { type: "string", default: "35" }, "include-base-scenarios": { type: "boolean" },
  } });
  const { "pack-id": packId, "pack-kind": packKind, sources, out, count, "replay-length": replayLength } = values;
  if (!packId || !sources || !out) throw new Error("Mining requires --pack-id, --sources and --out");
  if (packKind !== "base" && packKind !== "expansion" && packKind !== "regression" && packKind !== "holdout") {
    throw new Error("Invalid --pack-kind");
  }
  return mineBenchmarkPack({
    packId, packKind, sources: sources.split(",").map(path => path.trim()).filter(Boolean), outDir: out,
    targetCaseCount: Number(count), replaySliceLength: Number(replayLength), includeBaseScenarios: values["include-base-scenarios"],
  });
}

if (import.meta.main) {
  await mineFromArgs(process.argv.slice(2)).then(result => console.log(JSON.stringify(result, null, 2)), (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
