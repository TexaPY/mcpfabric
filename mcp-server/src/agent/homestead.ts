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
