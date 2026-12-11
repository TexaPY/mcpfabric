/** Jobs around the base: storing and fetching items, tending fields, breeding animals. */
import type { ContainerState, InvItem, NearbyEntity } from "./body.js";
import { distance, fmtItems, fmtPos, fullId, shortId, type Located, type Pos } from "./format.js";
import { JobFailure, type JobContext } from "./jobs.js";
import type { AgentRuntime } from "./runtime.js";
import {
  centerOf,
  containerItems,
  craft,
  eyeOf,
  holdItem,
  isNotFound,
  itemDelta,
  openContainerAt,
  pickUpDrops,
  placeNextToPlayer,
  REACH,
  recordContainer,
  totalItems,
  travel,
  waitNavigation,
} from "./skills.js";
import { Guard, isFood, vitals, waitFor } from "./survival.js";
import { branchMine } from "./mining.js";
import { equipBest, giveItems } from "./chores.js";
import type { Memory } from "./memory.js";

const key = (p: Pos) => `${p.x},${p.y},${p.z}`;
const allItems = async (rt: AgentRuntime): Promise<InvItem[]> => {
  const inv = await rt.body.inventory();
  return [...inv.hotbar, ...inv.main];
};

/** Walk until `block` is within reach; false when there is no way. */
async function approach(rt: AgentRuntime, ctx: JobContext, block: Pos, allowDig = false): Promise<boolean> {
  for (let i = 0; i < 4; i++) {
    if (distance(eyeOf(await rt.body.self()), centerOf(block)) <= REACH - 0.4) return true;
    try {
      await rt.body.pathTo(block, { reachRadius: 2.5, timeoutSeconds: 40, allowDig, allowPillar: false });
    } catch (err) {
      if (!isNotFound(err)) throw err;
      return false;
    }
    await waitNavigation(rt, ctx, 45_000);
  }
  return distance(eyeOf(await rt.body.self()), centerOf(block)) <= REACH - 0.4;
}

// ----- storage ----------------------------------------------------------------------------------

const STORAGE = /:(?:chest|trapped_chest|barrel|(?:\w+_)?shulker_box|(?:\w+_)?copper_chest)$/;
/** Carried along whatever else is stored: what a player needs when leaving the base. */
const KIT = /:(?:torch|arrow|shield|elytra|\w*bucket|\w+_bed|totem_of_undying|ender_pearl|crafting_table|\w+_boat)$/;
/** One stack of these stays in the bag: the walker pillars with them. */
const THROWAWAY = /:(?:cobblestone|cobbled_deepslate|dirt)$/;

export interface StoreOptions {
  /** Only these items; default: everything but tools, armor, food and the travelling kit. */
  items?: string[];
  /** Kept in any case. */
  keep?: string[];
  radius?: number;
}

/** The inventory stacks to put away. */
export function stacksToStore(stacks: InvItem[], opts: Pick<StoreOptions, "items" | "keep">, wearsElytra = false): InvItem[] {
  const only = opts.items?.map(fullId);
  const keep = new Set((opts.keep ?? []).map(fullId));
  const spared = new Set<string>();
  // Rockets are the elytra's fuel: they go where the elytra goes.
  const flies = wearsElytra || stacks.some((s) => s.id === "minecraft:elytra");
  return stacks.filter((s) => {
    if (keep.has(s.id)) return false;
    if (flies && s.id === "minecraft:firework_rocket" && !only?.includes(s.id)) return false;
    if (only) return only.includes(s.id);
    if (s.maxDamage || KIT.test(s.id) || isFood(s.id)) return false;
    if (THROWAWAY.test(s.id) && spared.size === 0) {
      spared.add(s.id);
      return false;
    }
    return true;
  });
}

/** Player inventory slot → slot of a menu whose container part has `size` slots. */
const playerSlotIn = (size: number, slot: number) => size + (slot < 9 ? 27 + slot : slot - 9);

/** Shift-click the given stacks into the open container; returns what went in. */
async function deposit(rt: AgentRuntime, ctx: JobContext, size: number, stacks: InvItem[]): Promise<Record<string, number>> {
  const before = await rt.body.itemCounts();
  for (const s of stacks) await rt.body.containerClick(playerSlotIn(size, s.slot), "quick_move");
  await ctx.sleep(200);
  return itemDelta(await rt.body.itemCounts(), before);
}

/** Put items away: next to their own kind where possible, else where there is room. */
export async function store(rt: AgentRuntime, ctx: JobContext, opts: StoreOptions = {}): Promise<string> {
  const radius = opts.radius ?? 24;
  const wearsElytra = (await rt.body.equipment().catch(() => ({}) as Record<string, { id?: string } | undefined>)).chest?.id === "minecraft:elytra";
  const todo = async () => stacksToStore(await allItems(rt), opts, wearsElytra);
  if ((await todo()).length === 0) return "nothing to put away";
  await vitals(rt, ctx, 6);
  const world = await rt.world();
  const { scan, at } = await rt.observe({ radius: Math.ceil(radius / 16) + 1 });
  const spots = scan.pois.filter((p) => STORAGE.test(p.id) && distance(p, at) <= radius).sort((a, b) => distance(a, at) - distance(b, at));
  const stored: Record<string, number> = {};
  const add = (moved: Record<string, number>) => {
    for (const [id, n] of Object.entries(moved)) stored[id] = (stored[id] ?? 0) + n;
  };
  const free = new Map<string, { pos: Pos; slots: number }>();
  const seen = new Set<string>();

  const visit = async (pos: Pos, pick: (stacks: InvItem[], held: Record<string, number>) => InvItem[]): Promise<ContainerState | undefined> => {
    ctx.checkpoint();
    if (!(await approach(rt, ctx, pos))) return undefined;
    let opened: Awaited<ReturnType<typeof openContainerAt>>;
    try {
      opened = await openContainerAt(rt, ctx, pos);
    } catch (err) {
      if (!(err instanceof JobFailure)) throw err;
      return undefined; // a block or a cat on top, or locked
    }
    const stacks = pick(await todo(), containerItems(opened.state));
    if (stacks.length > 0) add(await deposit(rt, ctx, opened.state.size, stacks));
    const now = await rt.body.containerState();
    recordContainer(rt, world, { dim: at.dim, ...pos }, opened.probe.id!, now);
    await rt.body.containerClose();
    return now;
  };

  // First round: every container gets what it already holds.
  for (const spot of spots.slice(0, 16)) {
    if ((await todo()).length === 0) break;
    const pos = { x: spot.x, y: spot.y, z: spot.z };
    if (seen.has(key(pos))) continue;
    seen.add(key(pos));
    ctx.progress(`sorting into ${shortId(spot.id)} @ ${fmtPos(pos)}`);
    const now = await visit(pos, (stacks, held) => stacks.filter((s) => (held[s.id] ?? 0) > 0));
    if (!now) continue;
    free.set(key(pos), { pos, slots: now.size - now.slots.length });
    // The other half of a double chest opens the same inventory.
    if (now.size > 27) for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) seen.add(key({ x: pos.x + dx, y: pos.y, z: pos.z + dz }));
  }
  // Second round: the rest goes where there is most room.
  for (const { pos } of [...free.values()].filter((f) => f.slots > 0).sort((a, b) => b.slots - a.slots)) {
    if ((await todo()).length === 0) break;
    ctx.progress(`putting the rest into the container @ ${fmtPos(pos)}`);
    await visit(pos, (stacks) => stacks);
  }
  if ((await todo()).length > 0) {
    const boxes = async () => (await allItems(rt)).find((i) => /:(chest|barrel)$/.test(i.id));
    if (!(await boxes())) {
      await craft(rt, ctx, { item: "chest", count: 1 }).catch((err: unknown) => {
        if (!(err instanceof JobFailure)) throw err; // no wood to spare
      });
    }
    const box = await boxes();
    if (box) {
      const pos = await placeNextToPlayer(rt, ctx, box.id);
      await visit(pos, (stacks) => stacks);
    }
  }
  const left = await todo();
  if (Object.keys(stored).length === 0) {
    throw new JobFailure(spots.length === 0 ? `no chest or barrel within ${radius}m and none to place (craft a chest from 8 planks)` : "no room in the containers around");
  }
  return `stored ${fmtItems(stored, 40)}${left.length > 0 ? `; no room for ${fmtItems(Object.fromEntries(left.map((s) => [s.id, s.count])), 20)}` : ""}`;
}

/** Containers nobody has looked into are only worth a short walk: farther ones are often dungeon chests. */
const UNKNOWN_RANGE = 20;

/** Get items out of the containers the runtime remembers, nearest first. */
export async function fetchItem(rt: AgentRuntime, ctx: JobContext, opts: { item: string; count: number; radius?: number }): Promise<string> {
  const item = fullId(opts.item);
  const radius = opts.radius ?? 64;
  const self = await vitals(rt, ctx, 6);
  const world = await rt.world();
  await rt.observe({ radius: 2 });
  const known = rt.memory
    .inBox(world, self.dimension, self.x - radius, self.x + radius, self.z - radius, self.z + radius)
    .filter((m) => m.kind === "container" && m.pos && m.status !== "gone");
  const holds = (m: (typeof known)[number]) => ((m.data?.items as Record<string, number> | undefined) ?? {})[item] ?? 0;
  const unopened = (m: (typeof known)[number]) => m.data?.items === undefined;
  const near = (a: (typeof known)[number], b: (typeof known)[number]) => distance(a.pos!, self) - distance(b.pos!, self);
  // What is known to hold it first, then what nobody has looked into yet.
  const candidates = [...known.filter((m) => holds(m) > 0).sort(near), ...known.filter((m) => unopened(m) && distance(m.pos!, self) <= UNKNOWN_RANGE).sort(near).slice(0, 8)];
  let got = 0;
  for (const m of candidates) {
    if (got >= opts.count) break;
    ctx.checkpoint();
    const pos: Located = m.pos!;
    ctx.progress(`looking for ${shortId(item)} in ${m.title} @ ${fmtPos(pos)} (${got}/${opts.count})`);
    try {
      if (distance(self, pos) > 40) await travel(rt, ctx, pos, { reach: 3 });
      if (!(await approach(rt, ctx, pos))) continue;
      const { probe } = await openContainerAt(rt, ctx, pos);
      const { moved } = await rt.body.containerTransfer("take", item, opts.count - got);
      got += moved[item] ?? 0;
      await ctx.sleep(150);
      recordContainer(rt, world, pos, probe.id!, await rt.body.containerState());
      await rt.body.containerClose();
    } catch (err) {
      if (!(err instanceof JobFailure)) throw err;
      ctx.log(err.message);
    }
  }
  if (got === 0) throw new JobFailure(`no ${shortId(item)} in the ${known.length} containers known within ${radius}m`);
  if (got < opts.count) return `only found ${got} of ${opts.count} ${shortId(item)}`;
  return `took ${got} ${shortId(item)}`;
}

// ----- fields -----------------------------------------------------------------------------------

/** Crop block → age when ripe, what plants it, and the soil it needs. */
const CROPS: Record<string, { ripe: number; seed: string; soil: string }> = {
  "minecraft:wheat": { ripe: 7, seed: "minecraft:wheat_seeds", soil: "minecraft:farmland" },
  "minecraft:carrots": { ripe: 7, seed: "minecraft:carrot", soil: "minecraft:farmland" },
  "minecraft:potatoes": { ripe: 7, seed: "minecraft:potato", soil: "minecraft:farmland" },
  "minecraft:beetroots": { ripe: 3, seed: "minecraft:beetroot_seeds", soil: "minecraft:farmland" },
  "minecraft:nether_wart": { ripe: 3, seed: "minecraft:nether_wart", soil: "minecraft:soul_sand" },
};
const SEEDS = Object.values(CROPS).map((c) => c.seed);
const FARMLAND = "minecraft:farmland";
const TILLABLE = ["minecraft:dirt", "minecraft:grass_block"];
/** Farmland stays wet up to this far from water. */
const WATER_RANGE = 4;

export const ageOf = (state: string | undefined): number => Number(/[[,]age=(\d+)/.exec(state ?? "")?.[1] ?? -1);

export interface FarmOptions {
  radius?: number;
  /** What to plant on empty farmland; default: any seeds in the inventory. */
  plant?: string;
  /** Turn up to this many blocks of dirt near water into farmland first (needs a hoe). */
  till?: number;
}

/** Tend the fields around: till, harvest what is ripe, replant it, and plant empty farmland. */
export async function farm(rt: AgentRuntime, ctx: JobContext, opts: FarmOptions = {}): Promise<string> {
  const radius = opts.radius ?? 16;
  const guard = new Guard(rt, ctx);
  const before = await rt.body.itemCounts();
  const start = await vitals(rt, ctx, 6);
  const above = (p: Pos): Pos => ({ x: p.x, y: p.y + 1, z: p.z });
  const below = (p: Pos): Pos => ({ x: p.x, y: p.y - 1, z: p.z });
  const findBlocks = async (ids: string[], limit = 400): Promise<(Pos & { id: string })[]> => {
    const { scan } = await rt.observe({ radius: Math.ceil(radius / 16), find: ids, findLimit: limit });
    return (scan.found ?? []).filter((b) => distance(b, start) <= radius && Math.abs(b.y - start.y) <= 8);
  };
  /** Work through the spots, always the nearest one next. */
  const each = async (spots: Pos[], what: string, fn: (p: Pos) => Promise<void>): Promise<void> => {
    const left = [...spots];
    for (let done = 0; left.length > 0; done++) {
      ctx.checkpoint();
      await guard.check();
      const self = await vitals(rt, ctx, 6);
      left.sort((a, b) => distance(a, self) - distance(b, self));
      const spot = left.shift()!;
      ctx.progress(`${what} ${done + 1}/${done + 1 + left.length}`);
      if (await approach(rt, ctx, spot)) await fn(spot);
    }
  };

  let tilled = 0;
  if (opts.till) tilled = await till(rt, ctx, opts.till, findBlocks, each);

  // Harvest.
  const crops = await findBlocks(Object.keys(CROPS));
  const probes = crops.length > 0 ? await rt.body.blocks(crops.slice(0, 512).map(({ x, y, z }) => ({ x, y, z }))) : [];
  const ripe = probes.filter((b) => b.id && CROPS[b.id] && ageOf(b.state) >= CROPS[b.id]!.ripe);
  const kinds = new Map(ripe.map((b) => [key(b), b.id!]));
  let harvested = 0;
  let planted = 0;
  const replant = new Map<string, { pos: Pos; seed: string }>();
  const plantAt = async (crop: Pos, seed: string): Promise<boolean> => {
    if (((await rt.body.itemCounts())[seed] ?? 0) === 0) return false;
    await holdItem(rt, seed);
    await rt.body.placeBlock(below(crop), "up");
    const ok = await waitFor(ctx, async () => (await rt.body.blocks([crop]))[0]?.air === false, 1000, 100);
    if (ok) planted++;
    return ok;
  };
  await each(ripe.map(({ x, y, z }) => ({ x, y, z })), "harvesting", async (pos) => {
    const { seed } = CROPS[kinds.get(key(pos))!]!;
    await rt.body.lookAt(centerOf(pos));
    await rt.body.breakBlock(pos);
    if (!(await waitFor(ctx, async () => (await rt.body.blocks([pos]))[0]?.air === true, 2000, 100))) return;
    harvested++;
    if (!(await plantAt(pos, seed))) replant.set(key(pos), { pos, seed });
  });
  if (harvested > 0) {
    ctx.progress("picking up the harvest");
    await pickUpDrops(rt, ctx, ripe, totalItems(await rt.body.itemCounts()), { maxWalks: 40 });
  }
  // What had no seeds at hand when it was cut.
  await each([...replant.values()].map((r) => r.pos), "replanting", async (pos) => {
    await plantAt(pos, replant.get(key(pos))!.seed);
  });

  // Plant what lies empty.
  const counts = await rt.body.itemCounts();
  const wanted = opts.plant ? [fullId(opts.plant)] : SEEDS.filter((s) => s !== "minecraft:nether_wart" && (counts[s] ?? 0) > 0);
  if (opts.plant && !SEEDS.includes(wanted[0]!)) throw new JobFailure(`${shortId(wanted[0]!)} is not something to plant on farmland (${SEEDS.map(shortId).join(", ")})`);
  if (wanted.length > 0) {
    const soil = (await findBlocks([FARMLAND])).map(({ x, y, z }) => ({ x, y, z }));
    const tops = soil.length > 0 ? await rt.body.blocks(soil.map(above)) : [];
    await each(tops.filter((b) => b.air).map(({ x, y, z }) => ({ x, y, z })), "planting", async (pos) => {
      for (const seed of wanted) if (await plantAt(pos, seed)) return;
    });
  }

  if (harvested + planted + tilled === 0) {
    const growing = probes.length - ripe.length;
    return growing > 0 ? `nothing to do: ${growing} plants are still growing` : `no fields within ${radius}m (till dirt near water with a hoe: till)`;
  }
  const gained = itemDelta(before, await rt.body.itemCounts());
  return `${tilled > 0 ? `tilled ${tilled}, ` : ""}harvested ${harvested}, planted ${planted}; inventory +${fmtItems(gained) || "nothing"}`;
}

async function till(
  rt: AgentRuntime,
  ctx: JobContext,
  count: number,
  findBlocks: (ids: string[], limit?: number) => Promise<(Pos & { id: string })[]>,
  each: (spots: Pos[], what: string, fn: (p: Pos) => Promise<void>) => Promise<void>,
): Promise<number> {
  const hoe = (await allItems(rt)).find((i) => /_hoe$/.test(i.id));
  if (!hoe) throw new JobFailure("tilling needs a hoe in the inventory (craft one from 2 planks and 2 sticks)");
  const water = await findBlocks(["minecraft:water"]);
  if (water.length === 0) throw new JobFailure("no water around: farmland dries out more than 4 blocks from it");
  const wet = (p: Pos) => water.some((w) => (w.y === p.y || w.y === p.y + 1) && Math.abs(w.x - p.x) <= WATER_RANGE && Math.abs(w.z - p.z) <= WATER_RANGE);
  const beside = (p: Pos) => Math.min(...water.map((w) => distance(w, p)));
  const soil = (await findBlocks(TILLABLE, 500)).filter(wet);
  const tops = soil.length > 0 ? await rt.body.blocks(soil.map((p) => ({ x: p.x, y: p.y + 1, z: p.z }))) : [];
  const spots = soil
    .filter((_, i) => tops[i]!.air || (tops[i]!.height === 0 && tops[i]!.hardness === 0 && !/water|lava/.test(tops[i]!.id ?? "")))
    .sort((a, b) => beside(a) - beside(b))
    .slice(0, count)
    .map(({ x, y, z }) => ({ x, y, z }));
  let tilled = 0;
  await each(spots, "tilling", async (pos) => {
    const top = { x: pos.x, y: pos.y + 1, z: pos.z };
    if (!(await rt.body.blocks([top]))[0]?.air) {
      await rt.body.breakBlock(top); // grass, a flower
      await waitFor(ctx, async () => (await rt.body.blocks([top]))[0]?.air === true, 1500, 100);
    }
    await holdItem(rt, hoe.id);
    await rt.body.placeBlock(pos, "up");
    if (await waitFor(ctx, async () => (await rt.body.blocks([pos]))[0]?.id === FARMLAND, 1000, 100)) tilled++;
  });
  return tilled;
}

// ----- animals ----------------------------------------------------------------------------------

const FEED: Record<string, string[]> = {
  cow: ["wheat"],
  mooshroom: ["wheat"],
  sheep: ["wheat"],
  goat: ["wheat"],
  pig: ["carrot", "potato", "beetroot"],
  chicken: ["wheat_seeds", "beetroot_seeds", "melon_seeds", "pumpkin_seeds"],
  rabbit: ["carrot", "dandelion"],
};

/** Walk up to an animal, which may wander off meanwhile. */
async function walkUpTo(rt: AgentRuntime, ctx: JobContext, animal: NearbyEntity): Promise<boolean> {
  for (let i = 0; i < 12; i++) {
    ctx.checkpoint();
    const now = (await rt.body.entities(40, ["passive"])).find((e) => e.uuid === animal.uuid);
    if (!now) return false;
    if (now.distance <= 2.5) return true;
    try {
      await rt.body.pathTo({ x: Math.floor(now.x), y: Math.floor(now.y + 0.2), z: Math.floor(now.z) }, { reachRadius: 1.8, timeoutSeconds: 15, allowDig: false, allowPillar: false });
    } catch (err) {
      if (!isNotFound(err)) throw err;
      if (i >= 3) return false;
    }
    await waitNavigation(rt, ctx, 8000);
  }
  return false;
}

/** Feed pairs of grown animals so that they breed. */
export async function breed(rt: AgentRuntime, ctx: JobContext, opts: { animal: string; pairs?: number; radius?: number }): Promise<string> {
  const name = shortId(fullId(opts.animal));
  const foods = FEED[name];
  if (!foods) throw new JobFailure(`do not know how to breed a ${name} (${Object.keys(FEED).join(", ")})`);
  const pairs = opts.pairs ?? 1;
  const radius = opts.radius ?? 24;
  await vitals(rt, ctx, 6);
  const counts = await rt.body.itemCounts();
  const food = foods.map(fullId).sort((a, b) => (counts[b] ?? 0) - (counts[a] ?? 0))[0]!;
  if ((counts[food] ?? 0) < 2) throw new JobFailure(`breeding needs 2 of ${foods.join(" or ")} per pair`);
  const isType = (e: NearbyEntity) => e.type === `minecraft:${name}`;
  const grown = (await rt.body.entities(radius, ["passive"])).filter((e) => isType(e) && !e.baby);
  if (grown.length < 2) throw new JobFailure(`only ${grown.length} grown ${name} within ${radius}m; it takes two`);
  const babies = async () => (await rt.body.entities(radius + 8, ["passive"])).filter((e) => isType(e) && e.baby).length;
  const had = await babies();
  let fed = 0;
  for (const animal of grown) {
    if (fed >= pairs * 2) break;
    const left = (await rt.body.itemCounts())[food] ?? 0;
    if (left === 0) break;
    ctx.progress(`feeding ${name} ${fed + 1}/${pairs * 2}`);
    if (!(await walkUpTo(rt, ctx, animal))) continue;
    await holdItem(rt, food);
    await rt.body.useEntity(animal.uuid);
    // It only eats when it can breed: after a birth that takes 5 minutes.
    if (await waitFor(ctx, async () => ((await rt.body.itemCounts())[food] ?? 0) < left, 1000, 100)) fed++;
  }
  if (fed < 2) throw new JobFailure(`fed ${fed} ${name}: the others are out of reach or have bred in the last 5 minutes`);
  const expected = had + Math.floor(fed / 2);
  ctx.progress("waiting for the young");
  await waitFor(ctx, async () => (await babies()) >= expected, 15_000, 500);
  const born = (await babies()) - had;
  return born > 0 ? `fed ${fed} ${name}: ${born} born` : `fed ${fed} ${name}; they have not found each other yet`;
}

// ----- sorting ----------------------------------------------------------------------------------

/** What a sorted base keeps together, checked in this order; the rest is "misc". */
const SORT_GROUPS: [string, (id: string) => boolean][] = [
  ["tools", (id) => /_(pickaxe|axe|shovel|hoe|sword|helmet|chestplate|leggings|boots)$|:(bow|crossbow|shield|fishing_rod|shears|flint_and_steel|trident|mace|elytra|compass|clock|bucket|\w+_bucket)$/.test(id)],
  ["food", (id) => isFood(id) || /:(wheat|\w+_seeds|carrot|potato|beetroot|sugar_cane|sugar|egg|melon_slice|pumpkin|cocoa_beans|sweet_berries|milk_bucket)$/.test(id)],
  ["ores", (id) => /:(raw_\w+|\w+_ingot|\w+_nugget|diamond|emerald|coal|charcoal|redstone|lapis_lazuli|quartz|amethyst_shard|netherite_scrap|\w+_ore|\w+_block_of_\w+)$/.test(id)],
  ["mob drops", (id) => /:(rotten_flesh|bone|bone_meal|string|spider_eye|gunpowder|arrow|leather|feather|ender_pearl|slime_ball|blaze_rod|phantom_membrane|ink_sac|rabbit_hide|\w+_wool)$/.test(id)],
  ["wood", (id) => /:(oak|spruce|birch|jungle|acacia|dark_oak|mangrove|cherry|pale_oak|bamboo|crimson|warped)_\w+$|:(stick|\w+_log|\w+_planks)$/.test(id)],
  ["stone", (id) => /:(cobblestone|stone|cobbled_deepslate|deepslate|granite|diorite|andesite|tuff|calcite|blackstone|basalt|netherrack|smooth_stone|\w*sandstone|obsidian|flint|\w*stone_bricks|(cobble|polished_)?\w*stone_(slab|stairs|wall))$/.test(id)],
  ["earth", (id) => /:(dirt|coarse_dirt|grass_block|sand|red_sand|gravel|clay_ball|clay|mud|snowball|rooted_dirt|podzol|moss_block)$/.test(id)],
];

export function sortGroup(id: string): string {
  return SORT_GROUPS.find(([, test]) => test(fullId(id)))?.[0] ?? "misc";
}

interface Box {
  pos: Pos;
  size: number;
  items: Record<string, number>;
  /** Number of used slots. */
  used: number;
  group?: string;
}

const freeSlots = async (rt: AgentRuntime): Promise<number> => 36 - (await allItems(rt)).length;

/**
 * Sort the chests and barrels around by kind: each one gets the group most of its items belong to
 * (wood, stone, ores, food, tools, mob drops, earth, misc), empty ones are given to groups that
 * have none, and every item that sits in the wrong one is carried to its own.
 */
export async function sortChests(rt: AgentRuntime, ctx: JobContext, opts: { radius?: number } = {}): Promise<string> {
  const radius = opts.radius ?? 16;
  await vitals(rt, ctx, 6);
  const world = await rt.world();
  const { scan, at } = await rt.observe({ radius: Math.ceil(radius / 16) + 1 });
  const spots = scan.pois.filter((p) => STORAGE.test(p.id) && distance(p, at) <= radius).sort((a, b) => distance(a, at) - distance(b, at));
  if (spots.length < 2) throw new JobFailure(`only ${spots.length} chest or barrel within ${radius}m: nothing to sort between`);
  if ((await freeSlots(rt)) < 3) throw new JobFailure("the bag is (nearly) full: store_items first");

  const boxes: Box[] = [];
  const seen = new Set<string>();
  let visits = 0;
  /** Open a box, run `work` with its state, write down what is in it afterwards. */
  const withBox = async (pos: Pos, work: (st: ContainerState) => Promise<void>): Promise<ContainerState | undefined> => {
    ctx.checkpoint();
    visits++;
    if (!(await approach(rt, ctx, pos))) return undefined;
    let opened: Awaited<ReturnType<typeof openContainerAt>>;
    try {
      opened = await openContainerAt(rt, ctx, pos);
    } catch (err) {
      if (!(err instanceof JobFailure)) throw err;
      return undefined;
    }
    await work(opened.state);
    const now = await rt.body.containerState();
    recordContainer(rt, world, { dim: at.dim, ...pos }, opened.probe.id!, now);
    await rt.body.containerClose();
    return now;
  };
  const note = (box: Box, st: ContainerState) => {
    box.size = st.size;
    box.items = containerItems(st);
    box.used = st.slots.length;
  };

  // Look into every box once.
  for (const spot of spots.slice(0, 16)) {
    const pos = { x: spot.x, y: spot.y, z: spot.z };
    if (seen.has(key(pos))) continue;
    seen.add(key(pos));
    ctx.progress(`looking into ${shortId(spot.id)} @ ${fmtPos(pos)}`);
    const box: Box = { pos, size: 27, items: {}, used: 0 };
    const st = await withBox(pos, async () => {});
    if (!st) continue;
    note(box, st);
    boxes.push(box);
    if (st.size > 27) for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) seen.add(key({ x: pos.x + dx, y: pos.y, z: pos.z + dz }));
  }
  if (boxes.length < 2) throw new JobFailure("could not open two containers to sort between");

  // Each box with items belongs to the group most of its items are in.
  for (const box of boxes) {
    const by: Record<string, number> = {};
    for (const [id, n] of Object.entries(box.items)) by[sortGroup(id)] = (by[sortGroup(id)] ?? 0) + n;
    box.group = Object.entries(by).sort((a, b) => b[1] - a[1])[0]?.[0];
  }
  const needed = new Set(boxes.flatMap((b) => Object.keys(b.items).map(sortGroup)));
  const targetFor = (group: string): Box | undefined => {
    const own = boxes.filter((b) => b.group === group && b.used < b.size).sort((a, b) => distance(a.pos, at) - distance(b.pos, at))[0];
    if (own) return own;
    const empty = boxes.find((b) => b.group === undefined);
    if (empty) {
      empty.group = group;
      ctx.log(`the empty box @ ${fmtPos(empty.pos)} is now for ${group}`);
      return empty;
    }
    return boxes.filter((b) => b.group === "misc" && b.used < b.size)[0] ?? boxes.filter((b) => b.used < b.size).sort((a, b) => a.used / a.size - b.used / b.size)[0];
  };
  // Groups with no box of their own get an empty one first, so misplaced items have somewhere to go.
  for (const g of needed) if (!boxes.some((b) => b.group === g)) targetFor(g);

  const moved: Record<string, number> = {};
  let stuck = 0;
  for (let round = 0; round < 3; round++) {
    let movedThisRound = 0;
    for (const box of boxes) {
      const wrong = () => Object.keys(box.items).filter((id) => sortGroup(id) !== box.group && targetFor(sortGroup(id)) !== box);
      if (wrong().length === 0 || visits > 80) continue;
      // Take out what does not belong, as much as the bag holds.
      const carried = new Map<string, number>();
      ctx.progress(`taking ${wrong().map(shortId).slice(0, 4).join(", ")} out of the ${box.group} box @ ${fmtPos(box.pos)}`);
      const st = await withBox(box.pos, async (open) => {
        const ids = new Set(wrong());
        for (const s of open.slots) {
          if (!ids.has(s.id) || (await freeSlots(rt)) <= 2) continue;
          const before = (await rt.body.itemCounts())[s.id] ?? 0;
          await rt.body.containerClick(s.slot, "quick_move");
          const got = ((await rt.body.itemCounts())[s.id] ?? 0) - before;
          if (got > 0) carried.set(s.id, (carried.get(s.id) ?? 0) + got);
        }
      });
      if (st) note(box, st);
      // Carry each group to its box.
      const groups = new Set([...carried.keys()].map(sortGroup));
      for (const g of groups) {
        const target = targetFor(g);
        if (!target || target === box) continue;
        ctx.progress(`carrying ${g} to the box @ ${fmtPos(target.pos)}`);
        const st2 = await withBox(target.pos, async (open) => {
          const stacks = (await allItems(rt)).filter((s) => sortGroup(s.id) === g && (carried.get(s.id) ?? 0) > 0);
          const got = await deposit(rt, ctx, open.size, stacks);
          for (const [id, n] of Object.entries(got)) {
            carried.set(id, Math.max(0, (carried.get(id) ?? 0) - n));
            moved[id] = (moved[id] ?? 0) + n;
            movedThisRound += n;
          }
        });
        if (st2) note(target, st2);
      }
      // What found no room goes back where it was.
      const left = [...carried].filter(([, n]) => n > 0);
      if (left.length > 0) {
        stuck += left.length;
        const st3 = await withBox(box.pos, async (open) => {
          await deposit(rt, ctx, open.size, (await allItems(rt)).filter((s) => (carried.get(s.id) ?? 0) > 0));
        });
        if (st3) note(box, st3);
      }
    }
    if (movedThisRound === 0) break;
  }
  const layout = boxes.filter((b) => b.group).map((b) => `${b.group} @ ${fmtPos(b.pos)}`).join("; ");
  if (Object.keys(moved).length === 0) return `already sorted: ${layout}`;
  return `sorted ${fmtItems(moved, 30)} into their boxes: ${layout}${stuck > 0 ? `; ${stuck} kind${stuck === 1 ? "" : "s"} had no room and stayed` : ""}`;
}

// ----- home and mining trips --------------------------------------------------------------------

/** The nearest memory tagged home or base in this dimension, within `range`. */
export async function findHome(rt: AgentRuntime, near: Pos & { dimension: string }, range = 1500): Promise<Memory | undefined> {
  const world = await rt.world();
  return rt.memory
    .recall(world, { near: { x: near.x, y: near.y, z: near.z, dim: near.dimension }, radius: range, limit: 100 })
    .filter((s) => s.memory.pos && (s.memory.tags.includes("home") || s.memory.tags.includes("base")))
    .sort((a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity))[0]?.memory;
}

/** A mine is dug at least this far from home: a staircase down must not start in the house. */
const MINE_AWAY = 28;

export interface MineTripOptions {
  trips?: number;
  /** Level of the tunnels. */
  y?: number;
  /** Time underground per trip. */
  minutes?: number;
  /** Pairs of side branches per trip. */
  branches?: number;
}

/**
 * Go mining and come back: a branch mine at the base's mine entrance (made once, away from the
 * house), back home when the time is up or the bag is full, everything stored, then down again.
 */
export async function mineTrips(rt: AgentRuntime, ctx: JobContext, opts: MineTripOptions = {}): Promise<string> {
  const trips = opts.trips ?? 2;
  const self = await vitals(rt, ctx, 12);
  const world = await rt.world();
  const home = await findHome(rt, self);
  if (!home?.pos) throw new JobFailure("no remembered home or base to come back to (remember one with the tag base)");
  const base = home.pos;
  // The entrance: a remembered one, else here when far enough from home, else a spot away from it.
  let entrance = rt.memory
    .recall(world, { near: base, radius: 200, limit: 50 })
    .find((s) => s.memory.pos && s.memory.tags.includes("mine"))?.memory.pos;
  if (!entrance) {
    const away = distance(self, base);
    const dx = away > 1 ? (self.x - base.x) / away : 1;
    const dz = away > 1 ? (self.z - base.z) / away : 0;
    const at = away >= MINE_AWAY ? self : { x: base.x + dx * (MINE_AWAY + 4), y: base.y, z: base.z + dz * (MINE_AWAY + 4) };
    entrance = { dim: base.dim, x: Math.floor(at.x), y: Math.floor(at.y), z: Math.floor(at.z) };
    rt.memory.add(world, { kind: "place", title: "mine entrance", tags: ["mine"], pos: entrance, importance: 0.6 });
    ctx.log(`mine entrance @ ${fmtPos(entrance)} (${Math.round(distance(entrance, base))}m from ${home.title})`);
  }
  const before = await rt.body.itemCounts();
  const lines: string[] = [];
  for (let trip = 1; trip <= trips; trip++) {
    ctx.checkpoint();
    const now = await vitals(rt, ctx, 12);
    if (now.health < 12) {
      lines.push(`stopped before trip ${trip}: health ${now.health}/20`);
      break;
    }
    ctx.progress(`trip ${trip}/${trips}: to the mine @ ${fmtPos(entrance)}`);
    await travel(rt, ctx, entrance, { reach: 2 });
    try {
      const r = await branchMine(rt, ctx, { y: opts.y, maxSeconds: Math.round((opts.minutes ?? 8) * 60), branches: opts.branches ?? 8 });
      lines.push(`trip ${trip}: ${r}`);
    } catch (err) {
      if (!(err instanceof JobFailure)) throw err;
      lines.push(`trip ${trip}: ${err.message}`);
    }
    ctx.progress(`trip ${trip}/${trips}: home to store`);
    await travel(rt, ctx, base, { reach: 4 });
    try {
      lines.push(`  ${await store(rt, ctx, {})}`);
    } catch (err) {
      if (!(err instanceof JobFailure)) throw err;
      lines.push(`  storing: ${err.message}`);
    }
  }
  const mined = itemDelta(before, await rt.body.itemCounts());
  return `${lines.join("\n")}${Object.keys(mined).length ? `\nstill carrying ${fmtItems(mined, 20)}` : ""}`;
}

// ----- lighting ---------------------------------------------------------------------------------

const PLANT = /:(short_grass|tall_grass|fern|large_fern|dandelion|poppy|\w+_tulip|azure_bluet|oxeye_daisy|cornflower|allium|blue_orchid|lily_of_the_valley|snow|dead_bush)$/;

/** The highest walkable cell (feet level) in the column of `spot`, within a few levels of it. */
export async function groundAt(rt: AgentRuntime, spot: Pos): Promise<Pos | undefined> {
  const column: Pos[] = [];
  for (let y = spot.y + 8; y >= spot.y - 6; y--) column.push({ x: spot.x, y, z: spot.z });
  const probes = await rt.body.blocks(column);
  // Grass and flowers are no obstacle: a torch or a fence goes in their place.
  const open = (b?: { air?: boolean; id?: string }) => !!b && (b.air === true || PLANT.test(b.id ?? ""));
  for (let i = 1; i < probes.length - 1; i++) {
    const [head, at, below] = [probes[i - 1], probes[i], probes[i + 1]];
    if (open(head) && open(at) && below && !open(below) && !/water|lava|leaves|farmland|_slab|_stairs|fence|wall|glass/.test(below.id ?? "")) return column[i];
  }
  return undefined;
}

/** Monsters spawn where block light is 0; a torch every this many blocks keeps a base lit. */
const LIGHT_STEP = 7;

/**
 * Light the base up: on a grid around the remembered home, every walkable spot that is dark gets a
 * torch (torches are crafted from coal and sticks when the bag runs out). Monsters then do not
 * spawn between the walls and the fields at night.
 */
export async function lightBase(rt: AgentRuntime, ctx: JobContext, opts: { radius?: number } = {}): Promise<string> {
  const radius = opts.radius ?? 16;
  const self = await vitals(rt, ctx, 6);
  const home = await findHome(rt, self, 300);
  if (!home?.pos) throw new JobFailure("no remembered home or base to light up");
  const c = home.pos;
  const spots: Pos[] = [];
  for (let dx = -radius; dx <= radius; dx += LIGHT_STEP)
    for (let dz = -radius; dz <= radius; dz += LIGHT_STEP) if (Math.hypot(dx, dz) <= radius + 1) spots.push({ x: Math.floor(c.x) + dx, y: Math.floor(c.y), z: Math.floor(c.z) + dz });
  const torches = async () => (await rt.body.itemCounts())["minecraft:torch"] ?? 0;
  let placed = 0;
  let lit = 0;
  let blocked = 0;
  for (const spot of spots) {
    ctx.checkpoint();
    const feet = await groundAt(rt, spot);
    if (!feet) {
      blocked++;
      ctx.log(`no ground to stand a torch on near ${fmtPos(spot)} (water, a roof or a cliff)`);
      continue;
    }
    if ((await rt.body.blockLight(feet).catch(() => 15)) >= 8) {
      lit++;
      continue;
    }
    if ((await torches()) === 0) {
      await craft(rt, ctx, { item: "torch", count: 8 }).catch((err: unknown) => {
        if (!(err instanceof JobFailure)) throw err;
      });
      if ((await torches()) === 0) break;
    }
    ctx.progress(`torch @ ${fmtPos(feet)} (${placed} so far)`);
    if (!(await approach(rt, ctx, feet))) {
      blocked++;
      ctx.log(`could not walk to ${fmtPos(feet)}`);
      continue;
    }
    await holdItem(rt, "minecraft:torch");
    const r = await rt.body.placeAt(feet, "minecraft:torch").catch(() => undefined);
    if (r && /success|consume/i.test(r.result)) placed++;
    else {
      blocked++;
      ctx.log(`the torch @ ${fmtPos(feet)} did not go in: ${r?.result ?? "error"}`);
    }
  }
  if (placed === 0 && (await torches()) === 0 && lit < spots.length) throw new JobFailure("no torches, and none could be made (coal or charcoal, and sticks)");
  return `placed ${placed} torch${placed === 1 ? "" : "es"} around ${home.title}; ${lit} spot${lit === 1 ? " was" : "s were"} lit already${blocked ? `, ${blocked} had no place for one` : ""}`;
}

// ----- smelting and armor -----------------------------------------------------------------------

/** What smelting turns raw finds into. */
export const SMELTS: Record<string, string> = {
  "minecraft:raw_iron": "minecraft:iron_ingot",
  "minecraft:raw_gold": "minecraft:gold_ingot",
  "minecraft:raw_copper": "minecraft:copper_ingot",
  "minecraft:sand": "minecraft:glass",
};

/**
 * Smelt the raw ores (and with `items`, whatever is named: sand to glass): what the bag holds, and
 * what the chests around hold when `fromChests`. Uses a furnace nearby, or places one.
 */
export async function smeltAll(rt: AgentRuntime, ctx: JobContext, opts: { items?: string[]; fromChests?: boolean } = {}): Promise<string> {
  const raws = (opts.items?.map(fullId) ?? ["minecraft:raw_iron", "minecraft:raw_gold", "minecraft:raw_copper"]).filter((r) => SMELTS[r]);
  if (raws.length === 0) throw new JobFailure(`nothing smeltable named (${Object.keys(SMELTS).map(shortId).join(", ")})`);
  if (opts.fromChests) {
    for (const raw of raws) {
      await fetchItem(rt, ctx, { item: raw, count: 640, radius: 24 }).catch((err: unknown) => {
        if (!(err instanceof JobFailure)) throw err;
      });
    }
  }
  const made: string[] = [];
  const failed: string[] = [];
  for (const raw of raws) {
    ctx.checkpoint();
    const have = (await rt.body.itemCounts())[raw] ?? 0;
    if (have === 0) continue;
    const out = SMELTS[raw]!;
    const before = (await rt.body.itemCounts())[out] ?? 0;
    ctx.progress(`smelting ${have} ${shortId(raw)}`);
    try {
      await craft(rt, ctx, { item: out, count: before + have });
    } catch (err) {
      if (!(err instanceof JobFailure)) throw err;
      failed.push(`${shortId(raw)}: ${err.message.split("\n")[0]}`);
    }
    const got = ((await rt.body.itemCounts())[out] ?? 0) - before;
    if (got > 0) made.push(`${got} ${shortId(out)}`);
  }
  if (made.length === 0) throw new JobFailure(failed.length ? failed.join("; ") : `no ${raws.map(shortId).join("/")} to smelt${opts.fromChests ? " in the bag or the chests" : " in the bag"}`);
  return `smelted ${made.join(", ")}${failed.length ? `; ${failed.join("; ")}` : ""}`;
}

const ARMOR_PIECES = ["helmet", "chestplate", "leggings", "boots"] as const;

/**
 * Make the armor pieces that are missing or worse than what the bag can make (iron, else leather;
 * diamonds are never spent on their own), then wear them, or with `forPlayer` hand them over.
 */
export async function makeArmor(rt: AgentRuntime, ctx: JobContext, opts: { forPlayer?: string } = {}): Promise<string> {
  const worn = opts.forPlayer ? {} : await rt.body.equipment().catch(() => ({}) as Record<string, { id?: string } | undefined>);
  const wornAs: Record<string, string> = { helmet: "helmet", chestplate: "chest", leggings: "legs", boots: "boots" };
  const made: string[] = [];
  for (const piece of ARMOR_PIECES) {
    ctx.checkpoint();
    const current = (worn as Record<string, { id?: string } | undefined>)[wornAs[piece]!]?.id ?? "";
    if (/^minecraft:(iron|diamond|netherite)_/.test(current)) continue;
    for (const tier of ["iron", "leather"]) {
      if (current === `minecraft:${tier}_${piece}`) break;
      try {
        await craft(rt, ctx, { item: `${tier}_${piece}`, count: ((await rt.body.itemCounts())[`minecraft:${tier}_${piece}`] ?? 0) + 1 });
        made.push(`minecraft:${tier}_${piece}`);
        break;
      } catch (err) {
        if (!(err instanceof JobFailure)) throw err;
      }
    }
  }
  if (made.length === 0) throw new JobFailure("could not make any armor piece: iron ingots (24 for a set) or leather are needed");
  if (opts.forPlayer) return giveItems(rt, ctx, made, made.length, opts.forPlayer);
  await equipBest(rt, ctx);
  return `made and put on ${made.map(shortId).join(", ")}`;
}

// ----- fence ------------------------------------------------------------------------------------

/**
 * A fence around the home: a square `radius` blocks out from it, on the ground wherever there is
 * ground (water, walls and trees are left as they are), with a gate on the south side. Fences and
 * a gate are crafted from the planks in the bag when there are too few.
 */
export async function fenceHome(rt: AgentRuntime, ctx: JobContext, opts: { radius?: number } = {}): Promise<string> {
  const r = opts.radius ?? 12;
  const self = await vitals(rt, ctx, 6);
  const home = await findHome(rt, self, 300);
  if (!home?.pos) throw new JobFailure("no remembered home or base to fence in");
  const ring = await fenceRing(rt, ctx, home.pos, r);
  return `put ${ring.placed} fence${ring.placed === 1 ? "" : "s"} around ${home.title} (${r} blocks out, gate on the south side)${ring.skipped ? `; ${ring.skipped} spots were water, walls or trees` : ""}${ring.short ? "; ran out of fences before the ring was closed" : ""}`;
}

/**
 * A square of fence `r` blocks out from `center`, on the ground wherever there is ground, with a
 * gate in the middle of the south side; crafts oak fences and a gate when short.
 */
export async function fenceRing(
  rt: AgentRuntime,
  ctx: JobContext,
  center: Pos,
  r: number,
  opts: { leaveGateOpen?: boolean } = {},
): Promise<{ placed: number; skipped: number; short: boolean; gate?: Pos; opening?: Pos }> {
  const self = await rt.body.self();
  const c = { x: Math.floor(center.x), y: Math.floor(center.y), z: Math.floor(center.z) };
  const ring: Pos[] = [];
  for (let d = -r; d <= r; d++) ring.push({ x: c.x + d, y: c.y, z: c.z - r }, { x: c.x + d, y: c.y, z: c.z + r });
  for (let d = -r + 1; d <= r - 1; d++) ring.push({ x: c.x - r, y: c.y, z: c.z + d }, { x: c.x + r, y: c.y, z: c.z + d });
  const gate = { x: c.x, z: c.z + r };
  let gateAt: Pos | undefined;
  let opening: Pos | undefined;
  const fences = async () => Object.entries(await rt.body.itemCounts()).filter(([id]) => /_fence$/.test(id)).sort((a, b) => b[1] - a[1])[0];
  const want = ring.length - 1;
  if (((await fences())?.[1] ?? 0) < want) {
    await craft(rt, ctx, { item: "oak_fence", count: want }).catch((err: unknown) => {
      if (!(err instanceof JobFailure)) throw err;
      ctx.log(`making fences: ${err.message.split("\n")[0]}`);
    });
  }
  if (!(await rt.body.itemCounts())["minecraft:oak_fence_gate"]) {
    await craft(rt, ctx, { item: "oak_fence_gate", count: 1 }).catch((err: unknown) => {
      if (!(err instanceof JobFailure)) throw err;
    });
  }
  if (!(await fences())) throw new JobFailure(`no fences, and none could be made (planks and sticks: ${want} fences take about ${Math.ceil(want / 3) * 4} planks)`);
  let placed = 0;
  let skipped = 0;
  // Nearest first along the ring, so the walk goes round rather than back and forth.
  const order: Pos[] = [];
  const left = [...ring];
  let at: Pos = self;
  while (left.length) {
    left.sort((a, b) => distance(a, at) - distance(b, at));
    at = left.shift()!;
    order.push(at);
  }
  for (const cell of order) {
    ctx.checkpoint();
    const isGate = cell.x === gate.x && cell.z === gate.z;
    const item = isGate ? (((await rt.body.itemCounts())["minecraft:oak_fence_gate"] ?? 0) > 0 ? "minecraft:oak_fence_gate" : undefined) : (await fences())?.[0];
    if (!item) {
      if (isGate) continue; // an opening is a gate too
      break;
    }
    const feet = await groundAt(rt, cell);
    if (!feet) {
      skipped++;
      continue;
    }
    if (isGate && opts.leaveGateOpen) {
      opening = feet; // the gate goes in later: a walker gets through a gap, not through a gate
      continue;
    }
    ctx.progress(`${isGate ? "gate" : "fence"} @ ${fmtPos(feet)} (${placed} placed)`);
    if (!(await approach(rt, ctx, feet))) {
      skipped++;
      continue;
    }
    await holdItem(rt, item);
    const res = await rt.body.placeAt(feet, item).catch(() => undefined);
    if (res && /success|consume/i.test(res.result)) {
      placed++;
      if (isGate) gateAt = feet;
    } else skipped++;
  }
  if (placed === 0) throw new JobFailure("no fence could be placed");
  const short = (await fences()) === undefined && placed + skipped < ring.length;
  return { placed, skipped, short, ...(gateAt ? { gate: gateAt } : {}), ...(opening ? { opening } : {}) };
}
