import type { MilestoneRule } from "../eval-core/types.ts";

export interface MinecraftWorldState extends Record<string, unknown> {
  readonly player: {
    readonly position: Readonly<{ x: number; y: number; z: number }>;
    readonly health: number;
    readonly food: number;
    readonly alive: boolean;
    readonly deaths?: number;
    readonly inventory: Readonly<Record<string, number>>;
    readonly occupiedInventorySlots?: number;
    readonly equipped: Readonly<Record<string, string | undefined>>;
  };
  readonly chests?: Readonly<Record<string, Readonly<Record<string, number>>>>;
  readonly workspaces?: { readonly open: number; readonly closed: number; readonly summaries?: readonly string[] };
  readonly observedPoints?: readonly string[];
  readonly custom?: Readonly<Record<string, unknown>>;
}

export type ProbeFn = (
  state: MinecraftWorldState, params: Readonly<Record<string, unknown>>, baseline?: MinecraftWorldState,
) => boolean;

export class ProbeRegistry {
  readonly #probes = new Map<string, ProbeFn>();

  register(id: string, fn: ProbeFn): void {
    if (!id.trim()) throw new Error("Probe id must be non-empty");
    if (this.has(id)) throw new Error("Probe already registered: " + id);
    this.#probes.set(id, fn);
  }

  get(id: string): ProbeFn | undefined { return this.#probes.get(id); }
  has(id: string): boolean { return this.#probes.has(id); }
  list(): string[] { return [...this.#probes.keys()]; }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function itemId(item: string): string {
  return item.startsWith("minecraft:") ? item.slice(10) : item;
}

function count(items: Readonly<Record<string, number>>, item: string): number {
  return Object.entries(items).reduce((sum, [key, amount]) => itemId(key) === itemId(item) ? sum + amount : sum, 0);
}

function matchesItem(items: Readonly<Record<string, number>>, rule: Record<string, unknown>): boolean {
  const { item, minCount = 1 } = rule;
  return typeof item === "string" && finite(minCount) && minCount > 0 && count(items, item) >= minCount;
}

export function createDefaultProbeRegistry(): ProbeRegistry {
  const registry = new ProbeRegistry();
  registry.register("inventory-has", ({ player }, params) => {
    const { anyOf } = params;
    return Array.isArray(anyOf)
      ? anyOf.some(rule => record(rule) && matchesItem(player.inventory, rule))
      : matchesItem(player.inventory, params);
  });
  registry.register("equipped-has", ({ player }, { slot, item, anyOfItems }) => {
    if (slot !== undefined && typeof slot !== "string") return false;
    if (item === undefined && anyOfItems === undefined) return typeof slot === "string" && typeof player.equipped[slot] === "string";
    const items: unknown[] = Array.isArray(anyOfItems) ? anyOfItems : [item];
    return Object.entries(player.equipped).some(([key, equipped]) => (slot === undefined || slot === key)
      && equipped !== undefined && items.some(candidate => typeof candidate === "string" && itemId(candidate) === itemId(equipped)));
  });
  registry.register("chest-delta", (state, { chestId, item, minDelta }, baseline) => {
    if (typeof chestId !== "string" || typeof item !== "string" || !finite(minDelta)) return false;
    const before = baseline?.chests?.[chestId];
    const after = state.chests?.[chestId];
    return before !== undefined && after !== undefined && count(after, item) - count(before, item) >= minDelta;
  });
  registry.register("player-near-coord", ({ player }, { x, y, z, maxDistance, requireAlive = false }) =>
    finite(x) && finite(z) && (y === undefined || finite(y)) && finite(maxDistance) && maxDistance >= 0
      && (!requireAlive || player.alive)
      && Math.hypot(player.position.x - x, y === undefined ? 0 : player.position.y - y, player.position.z - z) <= maxDistance);
  registry.register("player-y-gte", ({ player }, { minY }) => finite(minY) && player.position.y >= minY);
  registry.register("entity-survived", ({ player }, { minHealth = 0, maxDeaths }, baseline) =>
    player.alive && finite(minHealth) && player.health >= minHealth
      && (maxDeaths === undefined || (finite(maxDeaths) && player.deaths !== undefined
        && (baseline === undefined || baseline.player.deaths !== undefined)
        && player.deaths - (baseline?.player.deaths ?? 0) <= maxDeaths)));
  registry.register("workspace-closed", ({ workspaces }, { minClosed = 1, requiredTokens }) =>
    workspaces !== undefined && finite(minClosed) && workspaces.closed >= minClosed
      && (requiredTokens === undefined || (Array.isArray(requiredTokens)
        && (workspaces.summaries ?? []).some(summary => requiredTokens.every(token => {
          if (typeof token !== "string" || !token) return false;
          const escaped = token.replace(/[.*+?^$|{}()[\]\\]/g, "\\$&");
          return new RegExp("(?<![\\w])" + escaped + "(?![\\w])", "u").test(summary);
        })))));
  registry.register("inventory-free-slots", ({ player }, { minFreeSlots, totalSlots = 36 }) => {
    if (!finite(minFreeSlots) || !finite(totalSlots) || minFreeSlots < 0 || totalSlots < 0) return false;
    // When only item totals are available, each item could occupy a separate slot.
    const occupied = player.occupiedInventorySlots ?? Object.values(player.inventory).reduce((sum, amount) => sum + amount, 0);
    return Math.max(0, totalSlots - occupied) >= minFreeSlots;
  });
  for (const id of ["all-of", "any-of"] as const) {
    registry.register(id, (state, { rules }, baseline) => {
      if (!Array.isArray(rules) || rules.length === 0) return false;
      const results = rules.map(rule => {
        if (!record(rule) || typeof rule.probe !== "string" || (rule.params !== undefined && !record(rule.params))) return false;
        const probe = registry.get(rule.probe);
        if (!probe) throw new Error("Unknown probe: " + rule.probe);
        return probe(state, rule.params ?? {}, baseline);
      });
      return id === "all-of" ? results.every(Boolean) : results.some(Boolean);
    });
  }
  return registry;
}

export function evaluateMilestones(
  milestones: readonly MilestoneRule[], state: MinecraftWorldState, registry: ProbeRegistry,
  baseline?: MinecraftWorldState, mode: "max" | "sum" = "max",
): { score: number; reachedIds: string[]; allReached: boolean } {
  const reached = milestones.filter(({ id, probe, params, points }) => {
    const run = registry.get(probe);
    if (!run) throw new Error("Unknown probe: " + probe);
    if (!finite(points) || points < 0 || points > 100) throw new Error("Invalid milestone points for " + id);
    return run(state, params ?? {}, baseline);
  });
  const score = reached.reduce((total, { points }) => mode === "sum" ? total + points : Math.max(total, points), 0);
  return { score: Math.min(100, score), reachedIds: reached.map(rule => rule.id), allReached: reached.length === milestones.length };
}

/** Read the compound returned by data get entity. Unknown or truncated evidence is omitted. */
export function parseRconPlayerData(rawDataResponse: string): Partial<MinecraftWorldState["player"]> {
  const token = /\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([{}\[\],:;])|([^\s{}\[\],:;]+))/gy;
  token.lastIndex = rawDataResponse.indexOf("{");
  if (token.lastIndex < 0) return {};
  type Token = { value: string; syntax: boolean };
  const read = (): Token | undefined => {
    const match = token.exec(rawDataResponse);
    if (match === null) return undefined;
    const quoted = match[1] ?? match[2];
    if (quoted !== undefined) return { value: quoted.replace(/\\(.)/g, "$1"), syntax: false };
    return { value: match[3] ?? match[4] ?? "", syntax: match[3] !== undefined };
  };
  let next = read();
  const take = () => {
    const current = next;
    next = read();
    return current;
  };
  const accept = (syntax: string) => {
    if (next?.syntax !== true || next.value !== syntax) return false;
    take();
    return true;
  };
  const invalid = Symbol("invalid SNBT");
  function value(): unknown {
    if (accept("{")) {
      const fields: [string, unknown][] = [];
      if (accept("}")) return {};
      do {
        const key = take();
        if (!key || key.syntax || !accept(":")) return invalid;
        const field = value();
        if (field === invalid) return invalid;
        fields.push([key.value, field]);
      } while (accept(","));
      return accept("}") ? Object.fromEntries(fields) : invalid;
    }
    if (accept("[")) {
      const items: unknown[] = [];
      if (accept("]")) return items;
      do {
        const item = value();
        if (item === invalid) return invalid;
        // Typed arrays such as UUID: [I; ...] are accepted inside compounds.
        if (items.length === 0 && typeof item === "string" && /^[BIL]$/.test(item) && accept(";")) {
          if (accept("]")) return items;
          const first = value();
          if (first === invalid) return invalid;
          items.push(first);
        } else {
          items.push(item);
        }
      } while (accept(","));
      return accept("]") ? items : invalid;
    }
    const scalar = take();
    return scalar && !scalar.syntax ? scalar.value : invalid;
  }
  const data = value();
  if (!record(data)) return {};
  const number = (input: unknown) => {
    if (typeof input !== "string" || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?[bslfd]?$/i.test(input)) return undefined;
    const parsed = Number(input.replace(/[bslfd]$/i, ""));
    return Number.isFinite(parsed) ? parsed : undefined;
  };
  const [x, y, z] = Array.isArray(data.Pos) ? data.Pos.map(number) : [];
  const health = number(data.Health);
  const food = number(data.foodLevel);
  const inventory = new Map<string, number>();
  const slots = new Map<number, string>();
  if (Array.isArray(data.Inventory)) {
    for (const entry of data.Inventory as unknown[]) {
      if (!record(entry) || typeof entry.id !== "string") continue;
      const amount = number(entry.count ?? entry.Count);
      const slot = number(entry.Slot);
      if (amount === undefined || amount <= 0) continue;
      inventory.set(entry.id, (inventory.get(entry.id) ?? 0) + amount);
      if (slot !== undefined) slots.set(slot, entry.id);
    }
  }
  const selected = number(data.SelectedItemSlot);
  const equipped = [
    ["mainhand", selected], ["offhand", -106], ["feet", 100], ["legs", 101], ["chest", 102], ["head", 103],
  ] as const;
  return {
    ...(x !== undefined && y !== undefined && z !== undefined && { position: { x, y, z } }),
    ...(health !== undefined && { health, alive: health > 0 }),
    ...(food !== undefined && { food }),
    ...(Array.isArray(data.Inventory) && {
      inventory: Object.fromEntries(inventory),
      occupiedInventorySlots: [...slots.keys()].filter(slot => slot >= 0 && slot < 36).length,
      equipped: Object.fromEntries(equipped.flatMap(([name, slot]) => {
        const item = slot === undefined ? undefined : slots.get(slot);
        return item === undefined ? [] : [[name, item]];
      })),
    }),
  };
}
