import { createHash } from "node:crypto";
import { readdir, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type {
  BenchmarkPackManifest,
  EnduranceConfig,
  FrozenCase,
  LoadedBenchmarkPack,
  LoadedPackHeader,
  ReplaySlice,
  SandboxScenarioDefinition,
} from "./types.ts";

type Track = keyof BenchmarkPackManifest["tracks"];
const tracks = ["frozenCasesDir", "replaySlicesDir", "sandboxScenariosDir", "enduranceConfigsDir"] as const;
const dimensions = ["taskCompletion", "executionReliability", "recoveryAntiLoop", "epistemicDiscipline", "responsiveness"];
const semverNumber = "(?:0|[1-9][0-9]*)";
const prereleaseId = "(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)";
const semver = new RegExp(
  `^${semverNumber}\\.${semverNumber}\\.${semverNumber}(?:-${prereleaseId}(?:\\.${prereleaseId})*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`,
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

async function readJson(path: string): Promise<unknown> {
  const source = await readFile(path, "utf8");
  try {
    return JSON.parse(source);
  } catch (cause) {
    throw new Error(`Invalid JSON in ${path}`, { cause });
  }
}

async function readManifest(packDir: string): Promise<BenchmarkPackManifest> {
  const path = join(packDir, "pack.json");
  const manifest = await readJson(path);
  if (!isRecord(manifest)) throw new Error(`Expected a manifest object in ${path}`);
  const { schemaVersion, packId, version, kind, game, description, compatibility, tracks: directories, scoringWeights, contentSha256 } = manifest;
  const fields: [string, boolean][] = [
    ["schemaVersion", schemaVersion === "1.0.0"],
    ["packId", isNonEmptyString(packId) && packId === packId.trim() && !packId.includes("@")],
    ["version", typeof version === "string" && version === version.trim() && semver.test(version)],
    ["kind", kind === "base" || kind === "expansion" || kind === "regression" || kind === "holdout"],
    ["game", isNonEmptyString(game)],
    ["description", typeof description === "string"],
    ["contentSha256", typeof contentSha256 === "string" && /^[a-f0-9]{64}$/i.test(contentSha256) && contentSha256.length === 64],
    ["tracks", isRecord(directories) && Object.entries(directories).every(([key, value]) =>
      tracks.some(track => track === key) && isNonEmptyString(value))],
    ["compatibility", compatibility === undefined || (isRecord(compatibility)
      && (compatibility.minLudensCore === undefined || isNonEmptyString(compatibility.minLudensCore))
      && (compatibility.minAdapter === undefined || isNonEmptyString(compatibility.minAdapter)))],
    ["scoringWeights", scoringWeights === undefined || (isRecord(scoringWeights)
      && Object.entries(scoringWeights).every(([key, value]) => dimensions.includes(key)
        && typeof value === "number" && Number.isFinite(value) && value >= 0))],
  ];
  const invalid = fields.find(([, valid]) => !valid);
  if (invalid) throw new Error(`Invalid manifest field "${invalid[0]}" in ${path}`);
  return manifest as unknown as BenchmarkPackManifest;
}

function insidePack(root: string, path: string): string {
  const rel = relative(root, path);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) {
    throw new Error(`Track path escapes pack directory: ${path}`);
  }
  return rel.split(sep).join("/");
}

async function listTrackFiles(packDir: string, manifestTracks: BenchmarkPackManifest["tracks"]) {
  const root = await realpath(packDir);
  const entries = await Promise.all(tracks.map(async track => {
    const directory = manifestTracks[track];
    if (directory === undefined) return [track, []] as const;
    if (isAbsolute(directory)) throw new Error(`Track path must be relative: ${directory}`);
    const path = resolve(root, directory);
    insidePack(root, path);
    insidePack(root, await realpath(path));
    const entries = await readdir(path, { recursive: true, withFileTypes: true });
    const files = entries.flatMap(entry => {
      const file = insidePack(root, join(entry.parentPath, entry.name));
      if (entry.isSymbolicLink()) throw new Error(`Symbolic link in pack track: ${file}`);
      return entry.isFile() && file !== "pack.json" ? [file] : [];
    });
    return [track, files.sort()] as const;
  }));
  return new Map<Track, readonly string[]>(entries);
}

async function hashFiles(packDir: string, files: Iterable<readonly string[]>): Promise<string> {
  const paths = [...new Set([...files].flat())].sort();
  const hash = createHash("sha256");
  for (const path of paths) {
    const content = await readFile(join(packDir, path));
    // Length framing makes each path and payload unambiguous. Raw bytes preserve world assets.
    hash.update(`${Buffer.byteLength(path)}:`).update(path).update(`${content.length}:`).update(content);
  }
  return hash.digest("hex");
}

export async function computePackContentHash(
  packDir: string, manifestWithoutHash: Omit<BenchmarkPackManifest, "contentSha256">,
): Promise<string> {
  const files = await listTrackFiles(packDir, manifestWithoutHash.tracks);
  return hashFiles(packDir, files.values());
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export async function discoverPacks(searchDirs: readonly string[] = ["packs"]): Promise<LoadedPackHeader[]> {
  const roots = [...new Set((searchDirs.length ? searchDirs : ["packs"]).map(dir => resolve(dir)))].sort();
  const found = new Map<string, LoadedPackHeader>();
  for (const root of roots) {
    const entries = await readdir(root, { withFileTypes: true }).catch((error: unknown) => {
      if (isMissing(error)) return [];
      throw error;
    });
    const directories = entries.flatMap(entry => entry.isDirectory() ? [entry.name] : []).sort();
    for (const directory of directories) {
      const packDir = await realpath(join(root, directory));
      if (found.has(packDir)) continue;
      const manifest = await readManifest(packDir).catch((error: unknown) => {
        if (isMissing(error)) return undefined;
        throw error;
      });
      if (manifest) found.set(packDir, { packDir, manifest });
    }
  }
  return [...found.values()];
}

export async function loadPack(packDir: string, options?: { verifyHash?: boolean }): Promise<LoadedBenchmarkPack> {
  packDir = resolve(packDir);
  const manifest = await readManifest(packDir);
  const files = await listTrackFiles(packDir, manifest.tracks);
  if (options?.verifyHash !== false) {
    const actual = await hashFiles(packDir, files.values());
    if (actual !== manifest.contentSha256.toLowerCase()) {
      throw new Error(`contentSha256 mismatch for ${manifest.packId}@${manifest.version}: expected ${manifest.contentSha256}, got ${actual}`);
    }
  }
  function loadItems<T extends { readonly id: string }>(track: Track): Promise<T[]> {
    const paths = files.get(track) ?? [];
    return Promise.all(paths.filter(path => path.endsWith(".json")).map(async path => {
      const item = await readJson(join(packDir, path));
      if (!isRecord(item) || !isNonEmptyString(item.id)) throw new Error(`Expected a track item with an id in ${path}`);
      return item as unknown as T;
    }));
  }

  const [frozenCases, replaySlices, sandboxScenarios, enduranceConfigs] = await Promise.all([
    loadItems<FrozenCase>("frozenCasesDir"),
    loadItems<ReplaySlice>("replaySlicesDir"),
    loadItems<SandboxScenarioDefinition>("sandboxScenariosDir"),
    loadItems<EnduranceConfig>("enduranceConfigsDir"),
  ]);
  return { packDir, manifest, frozenCases, replaySlices, sandboxScenarios, enduranceConfigs };
}

export async function loadSelectedPacks(
  packSelectors: readonly string[], searchDirs?: readonly string[], options?: { verifyHash?: boolean },
): Promise<LoadedBenchmarkPack[]> {
  if (packSelectors.length === 0) return [];
  const headers = await discoverPacks(searchDirs);
  const selected = new Set<string>();
  const directories = packSelectors.map(selector => {
    const matches = headers.filter(({ manifest }) =>
      selector === manifest.packId || selector === `${manifest.packId}@${manifest.version}`);
    const [match] = matches;
    if (!match) throw new Error(`Benchmark pack not found: ${selector}`);
    if (matches.length > 1) {
      throw new Error(`Ambiguous benchmark pack selector "${selector}": ${matches.map(({ packDir, manifest }) =>
        `${manifest.packId}@${manifest.version} (${packDir})`).join(", ")}`);
    }
    if (selected.has(match.packDir)) throw new Error(`Duplicate benchmark pack selection: ${selector}`);
    selected.add(match.packDir);
    return match.packDir;
  });
  return Promise.all(directories.map(directory => loadPack(directory, options)));
}
