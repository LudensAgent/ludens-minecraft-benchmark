import { cp, lstat, mkdir, mkdtemp, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import type { RconCommandSender } from "./rcon-client.ts";

export interface MinecraftScenarioResetSpec {
  readonly snapshotPath?: string;
  readonly timeTicks: number;
  readonly position: { x: number; y: number; z: number; yaw?: number; pitch?: number };
  readonly inventory: readonly { item: string; count: number; damage?: number; slot?: number }[];
  readonly health?: number;
  readonly food?: number;
  readonly vitalsFromSnapshot?: boolean;
  readonly dayCycle?: boolean;
  readonly weatherCycle?: boolean;
}

function within(parent: string, path: string): boolean {
  const difference = relative(parent, path);
  return !isAbsolute(difference) && difference !== ".." && !difference.startsWith(".." + sep);
}

/** Restore while the Minecraft server is stopped. Stage the copy before moving the current world. */
export async function restoreWorldSnapshot(snapshotDir: string, targetWorldDir: string): Promise<void> {
  if (!snapshotDir.trim() || !targetWorldDir.trim()) throw new Error("World paths must be non-empty");
  const source = await realpath(snapshotDir);
  const requested = resolve(targetWorldDir);
  const parent = dirname(requested);
  if (source === parse(source).root || requested === parse(requested).root || !(await lstat(source)).isDirectory()) {
    throw new Error("World snapshot and target must be non-root directories");
  }
  // Resolve the nearest existing ancestor before creating anything.
  let existing = parent;
  for (;;) {
    const canonical = await realpath(existing).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (canonical !== undefined) {
      const target = join(canonical, relative(existing, requested));
      if (within(source, target) || within(target, source)) throw new Error("World snapshot and target overlap");
      break;
    }
    existing = dirname(existing);
  }
  await mkdir(parent, { recursive: true });
  const target = join(await realpath(parent), basename(requested));
  const previous = await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (previous && !previous.isDirectory()) throw new Error("Target world must be a regular directory");
  const staging = await mkdtemp(join(dirname(target), ".world-restore-"));
  const replacement = join(staging, "replacement");
  const backup = join(staging, "previous");
  let preserveBackup = false;
  try {
    await cp(source, replacement, {
      recursive: true,
      async filter(path) {
        const entry = await lstat(path);
        if (!entry.isFile() && !entry.isDirectory()) throw new Error("Unsupported world snapshot entry: " + path);
        return true;
      },
    });
    if (previous) {
      await rename(target, backup);
      preserveBackup = true;
    }
    try {
      await rename(replacement, target);
      preserveBackup = false;
    } catch (error) {
      if (preserveBackup) {
        await rename(backup, target);
        preserveBackup = false;
      }
      throw error;
    }
  } finally {
    if (!preserveBackup) await rm(staging, { recursive: true, force: true });
  }
}

export function buildScenarioSetupCommands(setup: MinecraftScenarioResetSpec, playerName: string): string[] {
  if (!/^[a-zA-Z0-9_]{1,16}$/.test(playerName)) throw new Error("Invalid Minecraft player name");
  const { x, y, z, yaw = 0, pitch = 0 } = setup.position;
  if (![x, y, z, yaw, pitch].every(Number.isFinite) || !Number.isSafeInteger(setup.timeTicks) || setup.timeTicks < 0) {
    throw new Error("Invalid Minecraft spawn or time");
  }
  const commands = [
    "/time set " + setup.timeTicks,
    "/weather clear 999999",
    "/gamerule doWeatherCycle " + (setup.weatherCycle ?? false),
    ...(setup.dayCycle === undefined ? [] : ["/gamerule doDaylightCycle " + setup.dayCycle]),
    "/clear " + playerName,
    ...setup.inventory.map(({ item, count, damage, slot }) => {
      if (!/^(?:[a-z0-9_.-]+:)?[a-z0-9_./-]+$/.test(item) || !Number.isSafeInteger(count) || count < 1
        || (damage !== undefined && (!Number.isSafeInteger(damage) || damage < 0))
        || (slot !== undefined && (!Number.isInteger(slot) || slot < 0 || slot > 35))) {
        throw new Error("Invalid Minecraft starting item");
      }
      const stack = item + (damage === undefined ? "" : "[minecraft:damage=" + damage + "]");
      if (slot === undefined) return "/give " + playerName + " " + stack + " " + count;
      const target = slot < 9 ? "hotbar." + slot : "inventory." + (slot - 9);
      return "/item replace entity " + playerName + " " + target + " with " + stack + " " + count;
    }),
    ["/tp", playerName, x, y, z, yaw, pitch].join(" "),
    "/effect clear " + playerName,
  ];
  const { health, food } = setup;
  if (health !== undefined || food !== undefined) {
    if ((health !== undefined && (!Number.isFinite(health) || health <= 0 || health > 20))
      || (food !== undefined && (!Number.isInteger(food) || food < 0 || food > 20))) {
      throw new Error("Invalid Minecraft starting health or food");
    }
    // Vanilla commands cannot directly set player food NBT. Exact vitals require a server-side hook.
    if (!setup.vitalsFromSnapshot) {
      const args = ["player:" + JSON.stringify(playerName),
        ...(health === undefined ? [] : ["health:" + health]),
        ...(food === undefined ? [] : ["food:" + food])];
      commands.push("/function ludens_benchmark:reset_vitals {" + args.join(",") + "}");
    }
  }
  return commands;
}

export async function applyScenarioSetup(
  rcon: RconCommandSender, setup: MinecraftScenarioResetSpec, playerName: string,
): Promise<void> {
  for (const command of buildScenarioSetupCommands(setup, playerName)) {
    const response = await rcon.send(command);
    if (/unknown (?:or incomplete )?(?:command|function)|no (?:player|entity|entities) (?:was |were )?found|invalid (?:argument|item)|incorrect argument|<--\[HERE\]/i.test(response)) {
      throw new Error("Minecraft setup failed for " + command + ": " + response);
    }
  }
}
