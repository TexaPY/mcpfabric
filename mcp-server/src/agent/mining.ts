/**
 * Mining for ore the careful way: a staircase down to a level, then a straight tunnel, lit with
 * torches, taking only the ores that come into view. Nothing next to water or lava is opened.
 */
import type { BlockProbe } from "./body.js";
import { distance, fmtItems, fmtPos, shortId, type Pos } from "./format.js";
import { JobFailure, type JobContext } from "./jobs.js";
import type { AgentRuntime } from "./runtime.js";
import { centerOf, craft, eyeOf, holdItem, isNotFound, itemDelta, makeTool, pickUpDrops, REACH, totalItems, travel, waitNavigation } from "./skills.js";
import { Guard, readyTools, vitals, waitFor } from "./survival.js";

const DIRECTIONS = { north: { x: 0, z: -1 }, east: { x: 1, z: 0 }, south: { x: 0, z: 1 }, west: { x: -1, z: 0 } } as const;
export type Direction = keyof typeof DIRECTIONS;
const ORDER: Direction[] = ["north", "east", "south", "west"];

const ORE = /(_ore|ancient_debris)$/;
const FLUID = /:(water|lava|flowing_water|flowing_lava|bubble_column|kelp|kelp_plant|seagrass|tall_seagrass)$/;
const TREE = /(_leaves|_log|_wood|_stem|mushroom_block|vine)$/;
const TORCH = "minecraft:torch";
/** Monsters spawn in the dark: a torch lights its surroundings about this far. */
const TORCH_EVERY = 8;
const FILLER = /:(cobblestone|cobbled_deepslate|dirt|netherrack|stone|deepslate|tuff|andesite|diorite|granite)$/;
/** A pickaxe about to break is worth more than a few more blocks. */
const MIN_USES = 5;

const add = (p: Pos, x: number, y: number, z: number): Pos => ({ x: p.x + x, y: p.y + y, z: p.z + z });
const around = (p: Pos): Pos[] => [add(p, 1, 0, 0), add(p, -1, 0, 0), add(p, 0, 1, 0), add(p, 0, -1, 0), add(p, 0, 0, 1), add(p, 0, 0, -1)];
const keyOf = (p: Pos) => `${p.x},${p.y},${p.z}`;

/** The tunnel cannot go on this way. */
class Blocked extends Error {}

export interface MineOptions {
  /** Level of the tunnel floor; default: where the player stands. */
  y?: number;
  direction?: Direction;
  length?: number;
  /** Walk back to the start when done. */
  comeBack?: boolean;
  maxSeconds?: number;
}

export async function mineTunnel(rt: AgentRuntime, ctx: JobContext, opts: MineOptions = {}): Promise<string> {
  const start = await vitals(rt, ctx, 10);
  const deadline = Date.now() + (opts.maxSeconds ?? 900) * 1000;
  const before = await rt.body.itemCounts();
  await readyTools(rt);
  const goalY = opts.y ?? Math.floor(start.y);
  const length = opts.length ?? 32;
  if (goalY > Math.floor(start.y) + 1) throw new JobFailure(`level ${goalY} is above you: this digs down or straight on`);
  const guard = new Guard(rt, ctx);
  let facing = ORDER.indexOf(opts.direction ?? nearestDirection(start.yaw));
  let at = await toGround(rt, ctx, feetOf(start));
  let dug = 0;
  let sinceTorch = TORCH_EVERY;
  let torches = 0;
  let noTorches = false;
  const ores: Record<string, number> = {};
  let why = "done";

  const free = async () => {
    const inv = await rt.body.inventory();
    return 36 - inv.hotbar.length - inv.main.length;
  };

  let turns = 0;
  while (at.y > goalY || dug < length) {
    ctx.checkpoint();
    if (Date.now() > deadline) {
      why = "time limit reached";
      break;
    }
    if ((await free()) === 0) {
      // Rubble first: throw away the common stone (keeping a stack for pillars and gaps).
      const thrown = await dropRubble(rt);
      if (thrown) ctx.log(`inventory full: threw away ${thrown}`);
      if (!thrown || (await free()) === 0) {
        why = "the inventory is full";
        break;
      }
    }
    await guard.check();
    await vitals(rt, ctx, 8);
    // A vein, a creeper or a fall may have taken us off the line: go back, else go on from here.
    at = await backOnLine(rt, ctx, at);
    const down = at.y > goalY;
    ctx.progress(down ? `going down: level ${at.y} of ${goalY}` : `tunnel ${dug}/${length} at level ${at.y}; ores ${fmtItems(ores) || "none yet"}`);
    const d = DIRECTIONS[ORDER[facing]!];
    let next = add(at, d.x, down ? -1 : 0, d.z);
    try {
      // Top first, so that sand and gravel come down before we stand there.
      const cells = [...(down ? [add(next, 0, 2, 0)] : []), add(next, 0, 1, 0), next];
      for (const cell of cells) await open(rt, ctx, cell, guard);
      // Into a cave or down a ledge: take the short drop when that is the way we are going anyway.
      const drop = down ? await dropBelow(rt, next, Math.min(2, next.y - goalY)) : 0;
      if (drop > 0) next = add(next, 0, -drop, 0);
      else await floorAt(rt, ctx, add(next, 0, -1, 0));
      await stepTo(rt, ctx, next);
    } catch (err) {
      if (!(err instanceof Blocked)) throw err;
      ctx.log(`${err.message}: turning`);
      // Right, left, then back; blocked four times in a row means there is no way on.
      if (++turns > 3) {
        why = `stopped: ${err.message}, and no other way on`;
        break;
      }
      facing = (facing + turns) % 4;
      continue;
    }
    turns = 0;
    at = next;
    if (!down) dug++;

    // Light behind us, where nothing is dug any more.
    if (++sinceTorch >= TORCH_EVERY && !noTorches) {
      if (await placeTorch(rt, ctx, at)) {
        torches++;
        sinceTorch = 0;
      } else if (((await rt.body.itemCounts())[TORCH] ?? 0) === 0) {
        noTorches = true;
        ctx.log("out of torches (coal and sticks make more): going on in the dark");
      }
    }
    await takeOres(rt, ctx, at, guard, ores);
  }

  if (opts.comeBack ?? true) {
    ctx.progress("walking back");
    await travel(rt, ctx, { x: Math.floor(start.x), y: Math.floor(start.y), z: Math.floor(start.z) }, { reach: 2 }).catch((err: unknown) => {
      if (!(err instanceof JobFailure)) throw err;
      ctx.log(`could not walk back: ${err.message}`);
    });
  }
  const gained = itemDelta(before, await rt.body.itemCounts());
  return `${why}: ${dug}m of tunnel at level ${at.y}, its end @ ${fmtPos(at)}, ${torches} torches; ores: ${fmtItems(ores) || "none"}; inventory +${fmtItems(gained, 30) || "nothing"}`;
}

/** Stone dug out of tunnels that is worth nothing: thrown away when the inventory is full. */
const RUBBLE = /:(cobbled_deepslate|cobblestone|deepslate|stone|tuff|andesite|diorite|granite|gravel|dirt|netherrack|calcite)$/;

/**
 * Throw away the rubble stacks behind the player, keeping one stack of cobblestone (or the biggest
 * rubble) for pillars and floor gaps. Returns what was thrown, or "" when there was nothing to.
 */
export async function dropRubble(rt: AgentRuntime): Promise<string> {
  const inv = await rt.body.inventory();
  const rubble = [...inv.hotbar, ...inv.main].filter((it) => RUBBLE.test(it.id));
  if (!rubble.length) return "";
  const keep = rubble.find((it) => it.id === "minecraft:cobblestone" && it.count >= 32) ?? [...rubble].sort((a, b) => b.count - a.count)[0]!;
  const thrown: Record<string, number> = {};
  const self = await rt.body.self();
  // Throw behind, not into the tunnel ahead where the drops would be picked up again.
  await rt.body.look({ yaw: self.yaw + 180, pitch: 30 });
  for (const it of rubble) {
    if (it === keep) continue;
    await rt.body.dropSlot(it.slot, true);
    thrown[it.id] = (thrown[it.id] ?? 0) + it.count;
  }
  await rt.body.look({ yaw: self.yaw, pitch: self.pitch });
  return fmtItems(thrown);
}

/** Off a tree and onto the ground, where digging makes sense. */
async function toGround(rt: AgentRuntime, ctx: JobContext, at: Pos): Promise<Pos> {
  const column = await rt.body.blocks(Array.from({ length: 32 }, (_, i) => add(at, 0, -1 - i, 0)));
  if (!TREE.test(column[0]?.id ?? "") && !column[0]?.air) return at;
  const ground = column.find((b) => b.loaded && !b.air && (b.height ?? 0) > 0 && !TREE.test(b.id ?? ""));
  if (!ground || FLUID.test(ground.id ?? "")) return at;
  ctx.progress("climbing down first");
  await travel(rt, ctx, add(ground, 0, 1, 0), { reach: 2 });
  return feetOf(await rt.body.self());
}

/** The compass direction a yaw looks in (0 = south, 90 = west). */
export function nearestDirection(yaw: number): Direction {
  return (["south", "west", "north", "east"] as const)[((Math.round(yaw / 90) % 4) + 4) % 4]!;
}

const feetOf = (s: Pos): Pos => ({ x: Math.floor(s.x), y: Math.floor(s.y + 0.2), z: Math.floor(s.z) });

/** Stand in `at` again, mending its floor if an ore was taken out of it. Returns where we stand now. */
async function backOnLine(rt: AgentRuntime, ctx: JobContext, at: Pos): Promise<Pos> {
  const here = feetOf(await rt.body.self());
  if (keyOf(here) === keyOf(at)) return at;
  try {
    await floorAt(rt, ctx, add(at, 0, -1, 0));
    await stepTo(rt, ctx, at, true);
    return at;
  } catch (err) {
    if (!(err instanceof Blocked)) throw err;
  }
  // Wait for a fall to end before taking the new place as the start.
  await waitFor(ctx, async () => (await rt.body.self()).onGround, 3000, 100);
  return feetOf(await rt.body.self());
}

async function stepTo(rt: AgentRuntime, ctx: JobContext, cell: Pos, allowDig = false): Promise<void> {
  const there = async () => {
    const s = await rt.body.self();
    return Math.floor(s.x) === cell.x && Math.floor(s.z) === cell.z && Math.abs(s.y - cell.y) < 0.6;
  };
  for (let i = 0; i < 3; i++) {
    if (await there()) return;
    try {
      await rt.body.pathTo(cell, { reachRadius: 0.4, timeoutSeconds: 10, allowDig, allowPillar: allowDig });
    } catch (err) {
      if (!isNotFound(err)) throw err;
      throw new Blocked(`no footing @ ${fmtPos(cell)}`);
    }
    await waitNavigation(rt, ctx, 12_000);
  }
  if (!(await there())) throw new Blocked(`cannot step to ${fmtPos(cell)}`);
}

/** Dig one cell free, unless that would let water or lava in. */
async function open(rt: AgentRuntime, ctx: JobContext, cell: Pos, guard: Guard): Promise<void> {
  // Sand and gravel refill the cell from above.
  for (let i = 0; i < 12; i++) {
    const [b, ...sides] = await rt.body.blocks([cell, ...around(cell)], { tool: true });
    if (!b?.loaded) throw new Blocked(`unloaded area @ ${fmtPos(cell)}`);
    const wet = [b, ...sides].find((s) => FLUID.test(s.id ?? "") || /waterlogged=true/.test(s.state ?? ""));
    if (wet) throw new Blocked(`${shortId(wet.id!)} @ ${fmtPos(wet)}`);
    if (b.air || (b.height ?? 1) === 0) return;
    if (!(await dig(rt, ctx, b, guard))) throw new Blocked(`${shortId(b.id!)} @ ${fmtPos(cell)} does not break`);
    await ctx.sleep(120);
  }
  throw new Blocked(`endless gravel @ ${fmtPos(cell)}`);
}

async function dig(rt: AgentRuntime, ctx: JobContext, b: BlockProbe, guard: Guard): Promise<boolean> {
  if ((b.hardness ?? 0) < 0) return false;
  if (b.requiresTool && b.canHarvest === false && ORE.test(b.id ?? "")) return false;
  const inv = await rt.body.inventory();
  if (b.requiresTool && b.canHarvest === false && !inv.hotbar.some((i) => /_pickaxe$/.test(i.id))) {
    if (!(await makeTool(rt, ctx, "pickaxe"))) throw new JobFailure("no pickaxe left in the hotbar, and none could be made (cobblestone or iron, and sticks)");
    b = (await rt.body.blocks([b], { tool: true }))[0] ?? b;
  }
  if (b.bestSlot !== undefined) {
    const tool = inv.hotbar.find((i) => i.slot === b.bestSlot);
    if (tool && /_pickaxe$/.test(tool.id) && tool.maxDamage && tool.maxDamage - (tool.damage ?? 0) <= MIN_USES) {
      // Another one, perhaps from the bag, takes over.
      await readyTools(rt);
      const { hotbar } = await rt.body.inventory();
      const spare = hotbar.find((i) => /_pickaxe$/.test(i.id) && (i.maxDamage ?? 0) - (i.damage ?? 0) > MIN_USES);
      const made = spare ? undefined : await makeTool(rt, ctx, "pickaxe");
      const fresh = spare ?? (made ? (await rt.body.inventory()).hotbar.find((i) => i.id === made && (i.damage ?? 0) === 0) : undefined);
      if (fresh) {
        await rt.body.selectHotbar(fresh.slot);
        b = { ...b, bestSlot: fresh.slot };
      } else throw new JobFailure(`the ${shortId(tool.id)} is about to break, and no other one could be made`);
    }
    await rt.body.selectHotbar(b.bestSlot!);
  }
  await rt.body.lookAt(centerOf(b));
  await rt.body.breakBlock({ x: b.x, y: b.y, z: b.z });
  const gone = await waitFor(ctx, async () => {
    if ((await guard.check()) === "moved") return true;
    const [now] = await rt.body.blocks([{ x: b.x, y: b.y, z: b.z }]);
    return !!now && (now.air === true || now.id !== b.id);
  }, Math.min(30_000, 2500 + (b.hardness ?? 1) * 6000), 60);
  if (!gone) await rt.body.stopBreaking().catch(() => undefined);
  return gone;
}

/** How far the ground is below `cell`, up to `max` blocks of open air; 0 when there is no safe landing. */
async function dropBelow(rt: AgentRuntime, cell: Pos, max: number): Promise<number> {
  for (let d = 0; d <= max; d++) {
    const [b] = await rt.body.blocks([add(cell, 0, -d - 1, 0)]);
    if (!b?.loaded || FLUID.test(b.id ?? "") || /magma|cactus|campfire|fire/.test(b.id ?? "")) return 0;
    if (!b.air && (b.height ?? 0) > 0) return d;
  }
  return 0;
}

/** One block straight up, on a block placed under the feet (the walker's pillar step). */
async function pillarUp(rt: AgentRuntime, ctx: JobContext, at: Pos, guard: Guard): Promise<boolean> {
  if (!Object.keys(await rt.body.itemCounts()).some((id) => FILLER.test(id))) return false;
  try {
    await open(rt, ctx, add(at, 0, 2, 0), guard);
    await rt.body.pathTo(add(at, 0, 1, 0), { reachRadius: 0.4, timeoutSeconds: 10, allowDig: true, allowPillar: true, allowSwim: false });
  } catch (err) {
    if (err instanceof Blocked || isNotFound(err)) return false;
    throw err;
  }
  await waitNavigation(rt, ctx, 12_000);
  return feetOf(await rt.body.self()).y > at.y;
}

/** Make sure there is something to stand on, filling a gap with stone from the inventory. */
async function floorAt(rt: AgentRuntime, ctx: JobContext, cell: Pos): Promise<void> {
  const [b] = await rt.body.blocks([cell]);
  if (b && !b.air && (b.height ?? 0) > 0 && !FLUID.test(b.id ?? "")) return;
  if (FLUID.test(b?.id ?? "")) throw new Blocked(`${shortId(b!.id!)} below @ ${fmtPos(cell)}`);
  const filler = Object.keys(await rt.body.itemCounts()).find((id) => FILLER.test(id));
  if (!filler) throw new Blocked(`a drop @ ${fmtPos(cell)} and nothing to fill it with`);
  await holdItem(rt, filler);
  await rt.body.placeAt(cell, filler);
  if (!(await waitFor(ctx, async () => (await rt.body.blocks([cell]))[0]?.air === false, 1500, 100))) throw new Blocked(`a drop @ ${fmtPos(cell)}`);
}

/** A torch on the floor where the player stands; makes some when there are none. */
async function placeTorch(rt: AgentRuntime, ctx: JobContext, at: Pos): Promise<boolean> {
  if (((await rt.body.itemCounts())[TORCH] ?? 0) === 0) {
    try {
      await craft(rt, ctx, { item: TORCH, count: 4 });
    } catch (err) {
      if (!(err instanceof JobFailure)) throw err;
      return false;
    }
  }
  await holdItem(rt, TORCH);
  await rt.body.placeBlock(add(at, 0, -1, 0), "up");
  return waitFor(ctx, async () => (await rt.body.blocks([at]))[0]?.id === TORCH, 1200, 100);
}

/** Mine the ores that show in the walls around `at`, and the veins behind them. */
async function takeOres(rt: AgentRuntime, ctx: JobContext, at: Pos, guard: Guard, ores: Record<string, number>): Promise<void> {
  const seen = new Set<string>();
  const queue = [...around(at), ...around(add(at, 0, 1, 0))];
  const mined: Pos[] = [];
  const carried = totalItems(await rt.body.itemCounts());
  while (queue.length > 0 && mined.length < 40) {
    const batch = queue.splice(0, queue.length).filter((p) => !seen.has(keyOf(p)) && seen.add(keyOf(p)));
    if (batch.length === 0) break;
    const found = (await rt.body.blocks(batch, { tool: true })).filter((b) => ORE.test(b.id ?? ""));
    for (const b of found) {
      ctx.checkpoint();
      const cell = { x: b.x, y: b.y, z: b.z };
      if (b.canHarvest === false) {
        ctx.log(`left ${shortId(b.id!)} @ ${fmtPos(cell)}: it needs a better pickaxe`);
        continue;
      }
      if (distance(eyeOf(await rt.body.self()), centerOf(cell)) > REACH - 0.2) {
        // Follow the vein, digging what is in the way; a few blocks at most.
        try {
          await rt.body.pathTo(cell, { reachRadius: 2.5, timeoutSeconds: 30, allowDig: true, allowPillar: false });
          await waitNavigation(rt, ctx, 32_000);
        } catch (err) {
          if (!isNotFound(err)) throw err;
          continue;
        }
      }
      try {
        await open(rt, ctx, cell, guard);
      } catch (err) {
        if (!(err instanceof Blocked)) throw err;
        ctx.log(`left ${shortId(b.id!)} @ ${fmtPos(cell)}: ${err.message}`);
        continue;
      }
      ores[shortId(b.id!)] = (ores[shortId(b.id!)] ?? 0) + 1;
      mined.push(cell);
      queue.push(...around(cell));
    }
  }
  if (mined.length > 0) {
    ctx.log(`mined ${mined.length} ore${mined.length === 1 ? "" : "s"} @ ${fmtPos(mined[0]!)}`);
    await pickUpDrops(rt, ctx, mined, carried, { maxWalks: 8, dig: true });
  }
}

export interface BranchOptions {
  /** Level of the tunnels; diamonds are most common around -59. */
  y?: number;
  direction?: Direction;
  /** How many pairs of side branches. */
  branches?: number;
  /** Length of each side branch. */
  branchLength?: number;
  /** Blocks of main tunnel between two pairs: 3 leaves two solid blocks, and every ore shows in a wall. */
  spacing?: number;
  maxSeconds?: number;
}

/**
 * Branch mining: a staircase down to the level, a main tunnel, and every few blocks a branch to the
 * left and one to the right, each walked back; then back up to the start. Built from mine_tunnel, so
 * it lights the tunnels, mines the ores in their walls and stops when the inventory is full or the
 * pickaxe is about to break.
 */
export async function branchMine(rt: AgentRuntime, ctx: JobContext, opts: BranchOptions = {}): Promise<string> {
  const start = await vitals(rt, ctx, 10);
  const deadline = Date.now() + (opts.maxSeconds ?? 1500) * 1000;
  const before = await rt.body.itemCounts();
  const main = opts.direction ?? nearestDirection(start.yaw);
  const i = ORDER.indexOf(main);
  const left = ORDER[(i + 3) % 4]!;
  const right = ORDER[(i + 1) % 4]!;
  const spacing = opts.spacing ?? 3;
  const branchLength = opts.branchLength ?? 12;
  const branches = opts.branches ?? 6;
  const left_ = (s: number) => Math.max(30, Math.floor((deadline - Date.now()) / 1000) - s);
  const stopped = (result: string) => !result.startsWith("done");
  let why = "done";
  let pairs = 0;
  // Down to the level and the first stretch of the main tunnel; stay there.
  let r = await mineTunnel(rt, ctx, { y: opts.y, direction: main, length: spacing, comeBack: false, maxSeconds: left_(60) });
  ctx.log(`main: ${r.split(";")[0]}`);
  if (stopped(r)) why = r.split(":")[0]!;
  for (; pairs < branches && why === "done"; pairs++) {
    if (Date.now() > deadline - 60_000) {
      why = "time limit reached";
      break;
    }
    // Back to this very junction after each branch: a few blocks off, the main tunnel would wander.
    const junction = feetOf(await rt.body.self());
    for (const side of [left, right]) {
      r = await mineTunnel(rt, ctx, { direction: side, length: branchLength, comeBack: false, maxSeconds: left_(30) });
      ctx.log(`branch ${pairs + 1} ${side}: ${r.split(";")[0]}`);
      await travel(rt, ctx, junction, { reach: 0.5, allowDig: false, allowPillar: false });
      if (stopped(r)) {
        why = r.split(":")[0]!;
        break;
      }
    }
    if (why !== "done") break;
    r = await mineTunnel(rt, ctx, { direction: main, length: spacing, comeBack: false, maxSeconds: left_(30) });
    if (stopped(r)) why = r.split(":")[0]!;
  }
  ctx.progress("walking back to the start");
  await travel(rt, ctx, { x: Math.floor(start.x), y: Math.floor(start.y), z: Math.floor(start.z) }, { reach: 2 }).catch(async (err: unknown) => {
    if (!(err instanceof JobFailure)) throw err;
    // Far below, the way back is too long to find: dig a new staircase up instead.
    ctx.log(`could not walk back (${err.message}): digging up`);
    ctx.log(await climbOut(rt, ctx));
  });
  const gained = itemDelta(before, await rt.body.itemCounts());
  return `${why}: ${pairs} pair${pairs === 1 ? "" : "s"} of ${branchLength}m branches every ${spacing} blocks, going ${main}; inventory +${fmtItems(gained, 30) || "nothing"}`;
}

/**
 * Dig a staircase up to open sky (or to level `y`): the way out of a mine when no path leads back.
 * Turns away from water, lava and gravel it cannot clear, like the tunnel does on the way down.
 */
export async function climbOut(rt: AgentRuntime, ctx: JobContext, opts: { y?: number; maxSeconds?: number; toward?: Pos } = {}): Promise<string> {
  const start = await vitals(rt, ctx, 6);
  const deadline = Date.now() + (opts.maxSeconds ?? 600) * 1000;
  await readyTools(rt);
  const guard = new Guard(rt, ctx);
  // Stairs toward a place climb in its direction; otherwise the way the player looks.
  const yaw = opts.toward ? (Math.atan2(-(opts.toward.x - start.x), opts.toward.z - start.z) * 180) / Math.PI : start.yaw;
  let facing = ORDER.indexOf(nearestDirection(yaw));
  let at = feetOf(start);
  let turns = 0;
  let steps = 0;
  let pillars = 0;
  const openSky = async (p: Pos) =>
    (await rt.body.blocks(Array.from({ length: 24 }, (_, i) => add(p, 0, 2 + i, 0)))).every((b) => b.loaded && (b.air || (b.height ?? 1) === 0) && !FLUID.test(b.id ?? ""));
  while (opts.y !== undefined ? at.y < opts.y : !(await openSky(at))) {
    ctx.checkpoint();
    if (Date.now() > deadline) throw new JobFailure(`time limit reached at level ${at.y}`);
    await guard.check();
    await vitals(rt, ctx, 6);
    at = await backOnLine(rt, ctx, at);
    ctx.progress(`climbing: level ${at.y}${opts.y !== undefined ? ` of ${opts.y}` : ""}`);
    const d = DIRECTIONS[ORDER[facing]!];
    const next = add(at, d.x, 1, d.z);
    try {
      // Head room for the jump first, then the step, top down so that gravel falls before we go.
      for (const cell of [add(at, 0, 2, 0), add(next, 0, 1, 0), next]) await open(rt, ctx, cell, guard);
      await floorAt(rt, ctx, add(next, 0, -1, 0));
      await stepTo(rt, ctx, next);
    } catch (err) {
      if (!(err instanceof Blocked)) throw err;
      ctx.log(`${err.message}: turning`);
      if (err.message.startsWith("a drop") && turns >= 3) {
        // Open cave all around: no step has a floor to stand on. Pillar straight up instead.
        if (await pillarUp(rt, ctx, at, guard)) {
          turns = 0;
          at = add(at, 0, 1, 0);
          pillars++;
          continue;
        }
      }
      if (++turns > 3) throw new JobFailure(`stuck at level ${at.y}: ${err.message}, and no other way up`);
      facing = (facing + turns) % 4;
      continue;
    }
    turns = 0;
    at = next;
    steps++;
  }
  return `climbed ${steps} steps${pillars ? ` and pillared ${pillars} blocks` : ""} up to ${fmtPos(at)}`;
}
