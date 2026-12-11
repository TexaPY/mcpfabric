/**
 * A short trip to the Nether and back: use a portal nearby (or build one from obsidian and light it
 * with flint and steel), step through, gather what was asked near the portal, and come back through
 * the same portal. The trip ends early when health runs low: the Nether is no place to linger.
 */
import type { Plan } from "./build.js";
import { distance, fmtItems, fmtPos, fullId, shortId, type Pos } from "./format.js";
import { JobFailure, type JobContext } from "./jobs.js";
import type { AgentRuntime } from "./runtime.js";
import { buildStructure, centerOf, collect, holdItem, itemDelta, travel, waitNavigation } from "./skills.js";
import { waitFor } from "./survival.js";

const NETHER = "minecraft:the_nether";
const OVERWORLD = "minecraft:overworld";
const PORTAL = "minecraft:nether_portal";

export interface NetherOptions {
  /** Blocks to gather there; default nether quartz ore. */
  collect?: string[];
  count?: number;
  /** Time on the other side. */
  maxSeconds?: number;
}

/** The nearest portal block within `chunks` chunks, if any. */
async function findPortal(rt: AgentRuntime, chunks: number): Promise<Pos | undefined> {
  const scan = await rt.body.scan({ radius: chunks, find: [PORTAL], findLimit: 20 });
  const self = await rt.body.self();
  const near = (scan.found ?? []).filter((f) => f.id === PORTAL).sort((a, b) => distance(a, self) - distance(b, self))[0];
  if (!near) return undefined;
  // The bottom block of that column: that is where feet go in (the top one hangs in the air).
  let foot: Pos = { x: near.x, y: near.y, z: near.z };
  for (let i = 0; i < 3; i++) {
    const [below] = await rt.body.blocks([{ x: foot.x, y: foot.y - 1, z: foot.z }]);
    if (below?.id !== PORTAL) break;
    foot = { x: foot.x, y: foot.y - 1, z: foot.z };
  }
  return foot;
}

/** Walk into the portal block and wait until the world changes to `to`. */
async function goThrough(rt: AgentRuntime, ctx: JobContext, portal: Pos, to: string): Promise<boolean> {
  // Over there the way back may need a few blocks dug or stacked: netherrack is no house.
  const free = to === OVERWORLD;
  try {
    await travel(rt, ctx, portal, { reach: 0.6, allowDig: free, allowPillar: free });
  } catch (err) {
    if (!(err instanceof JobFailure)) throw err;
    ctx.log(`walking into the portal: ${err.message}`);
  }
  // Step into it in short nudges and stand still there: the game needs four seconds inside.
  const inside = async () => {
    const me = await rt.body.self();
    return Math.floor(me.x) === portal.x && Math.floor(me.z) === portal.z && Math.abs(Math.floor(me.y) - portal.y) <= 2;
  };
  // Just come through it, the game ignores the portal until the player has stepped out of it:
  // out sideways, across the portal's plane (walking along it stays inside).
  if (await inside()) {
    const [px, , pz] = await rt.body.blocks([
      { x: portal.x + 1, y: portal.y, z: portal.z },
      { x: portal.x, y: portal.y, z: portal.z },
      { x: portal.x, y: portal.y, z: portal.z + 1 },
    ]);
    const alongX = /nether_portal|obsidian/.test(px?.id ?? "") || !/nether_portal|obsidian/.test(pz?.id ?? "");
    const sides = alongX ? [{ x: portal.x, z: portal.z + 1 }, { x: portal.x, z: portal.z - 1 }] : [{ x: portal.x + 1, z: portal.z }, { x: portal.x - 1, z: portal.z }];
    // Walk out on solid ground only: a portal over a drop is no place to hop off.
    const cells = sides.flatMap((p) => [0, 1].map((up) => ({ x: p.x, y: portal.y + up, z: p.z })));
    const probes = await rt.body.blocks(cells.flatMap((c) => [{ ...c, y: c.y - 1 }, c, { ...c, y: c.y + 1 }]));
    const safe = cells.filter((_, i) => {
      const [below, feet, head] = probes.slice(i * 3, i * 3 + 3);
      return below && !below.air && feet?.air && head?.air;
    });
    for (const spot of safe) {
      if (!(await inside())) break;
      await rt.body.pathTo(spot, { reachRadius: 0.3, timeoutSeconds: 10, allowDig: false, allowPillar: false }).catch(() => undefined);
      await waitNavigation(rt, ctx, 12_000).catch(() => undefined);
    }
    if (await inside()) {
      ctx.log("no safe step out of the portal: it cannot be used again from here");
      return false;
    }
    // The portal stays shut for a while after it was used, and standing in it restarts the wait.
    ctx.progress("waiting next to the portal: it was just used");
    await ctx.sleep(16_000);
  }
  for (let i = 0; i < 12 && !(await inside()); i++) {
    await rt.body.lookAt(centerOf(portal));
    await rt.body.setInput({ forward: true });
    await ctx.sleep(i === 0 ? 300 : 150);
    await rt.body.stopMoving();
    await ctx.sleep(250);
  }
  return waitFor(ctx, async () => (await rt.body.self().catch(() => undefined))?.dimension === to, 20_000, 500);
}

/** Build a portal frame next to the player and light it; returns a portal block. */
async function buildPortal(rt: AgentRuntime, ctx: JobContext): Promise<Pos> {
  const have = await rt.body.itemCounts();
  const obsidian = have["minecraft:obsidian"] ?? 0;
  if (!have["minecraft:flint_and_steel"]) throw new JobFailure("no portal around and no flint_and_steel to light one");
  const corners = obsidian >= 14 ? "O" : (have["minecraft:cobblestone"] ?? 0) >= 4 ? "C" : undefined;
  if (obsidian < 10 || !corners) throw new JobFailure(`no portal around, and building one takes 10 obsidian and 4 cobblestone (or 14 obsidian); have ${obsidian} obsidian`);
  const self = await rt.body.self();
  const origin = { x: Math.floor(self.x) + 2, y: Math.floor(self.y), z: Math.floor(self.z) };
  const plan: Plan = {
    name: "nether portal",
    dim: self.dimension,
    origin,
    palette: { O: "obsidian", C: corners === "O" ? "obsidian" : "cobblestone" },
    layers: [[`${corners}OO${corners}`], ["O..O"], ["O..O"], ["O..O"], [`${corners}OO${corners}`]],
  };
  ctx.progress(`building a portal frame @ ${fmtPos(origin)}`);
  ctx.log(await buildStructure(rt, ctx, plan, { method: "place", maxSeconds: 300 }));
  // Light it: flint and steel on the top of a bottom obsidian, from inside the frame.
  const floor = { x: origin.x + 1, y: origin.y, z: origin.z };
  await travel(rt, ctx, { x: origin.x + 1, y: origin.y + 1, z: origin.z - 1 }, { reach: 1.5, allowDig: false }).catch((err: unknown) => {
    if (!(err instanceof JobFailure)) throw err;
  });
  await holdItem(rt, "minecraft:flint_and_steel");
  await rt.body.lookAt({ x: floor.x + 0.5, y: floor.y + 0.95, z: floor.z + 0.5 });
  await ctx.sleep(200);
  await rt.body.useItem();
  const lit = await waitFor(ctx, async () => (await rt.body.blocks([{ x: floor.x, y: floor.y + 1, z: floor.z }]))[0]?.id === PORTAL, 3000, 300);
  if (!lit) throw new JobFailure(`built the frame @ ${fmtPos(origin)} but it did not light`);
  ctx.log(`lit the portal @ ${fmtPos(origin)}`);
  return { x: floor.x, y: floor.y + 1, z: floor.z };
}

/** Blocks a landing floor is laid with. */
const FLOOR = /:(cobblestone|cobbled_deepslate|netherrack|dirt|stone|blackstone)$/;

/**
 * A floor around the portal on the Nether side: portals often open on a ledge or a tree top over a
 * drop into lava. Every open cell in a 5×5 under the portal's feet level gets a block.
 */
async function secureLanding(rt: AgentRuntime, ctx: JobContext, portal: Pos): Promise<string> {
  const cells: Pos[] = [];
  for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) cells.push({ x: portal.x + dx, y: portal.y - 1, z: portal.z + dz });
  const probes = await rt.body.blocks(cells);
  const open = cells.filter((_, i) => probes[i]?.air || /lava|fire/.test(probes[i]?.id ?? ""));
  if (open.length === 0) return "the portal stands on solid ground";
  const have = await rt.body.itemCounts();
  const block = Object.entries(have).filter(([id]) => FLOOR.test(id)).sort((a, b) => b[1] - a[1])[0];
  if (!block || block[1] < open.length) throw new JobFailure(`the portal over there stands over a drop (${open.length} open cells) and there are not enough blocks to lay a floor: bring cobblestone`);
  const min = { x: portal.x - 2, y: portal.y - 1, z: portal.z - 2 };
  const rows: string[] = [];
  for (let dz = 0; dz < 5; dz++) {
    let row = "";
    for (let dx = 0; dx < 5; dx++) row += open.some((c) => c.x === min.x + dx && c.z === min.z + dz) ? "F" : " ";
    rows.push(row);
  }
  const plan: Plan = { name: "landing", dim: NETHER, origin: min, palette: { F: shortId(block[0]) }, layers: [rows] };
  ctx.progress(`laying a floor of ${open.length} blocks around the portal`);
  await buildStructure(rt, ctx, plan, { method: "place", maxSeconds: 120 });
  return `laid ${open.length} ${shortId(block[0])} around the portal`;
}

export async function netherTrip(rt: AgentRuntime, ctx: JobContext, opts: NetherOptions = {}): Promise<string> {
  const self = await rt.body.self();
  if (self.dimension === NETHER) {
    // Already over there: only the way home is left.
    const portal = await findPortal(rt, 4);
    if (!portal) throw new JobFailure(`in the Nether @ ${fmtPos(self)} with no portal within 64 blocks`);
    if (!(await goThrough(rt, ctx, portal, OVERWORLD))) throw new JobFailure(`stood in the portal @ ${fmtPos(portal)} but did not get back`);
    return `came back from the Nether through the portal @ ${fmtPos(portal)}`;
  }
  if (self.dimension !== OVERWORLD) throw new JobFailure("start the trip from the overworld");
  if (self.health < 16) throw new JobFailure(`health ${self.health}/20 is too low for the Nether: eat and heal first`);
  const before = await rt.body.itemCounts();
  const world = await rt.world();
  let portal = await findPortal(rt, 4);
  if (portal) ctx.log(`portal @ ${fmtPos(portal)}`);
  else portal = await buildPortal(rt, ctx);
  rt.memory.add(world, { kind: "place", title: "nether portal (overworld side)", tags: ["portal", "nether"], pos: { dim: OVERWORLD, ...portal }, importance: 0.7 });

  ctx.progress("going through the portal");
  if (!(await goThrough(rt, ctx, portal, NETHER))) throw new JobFailure(`stood in the portal @ ${fmtPos(portal)} but did not reach the Nether`);
  await ctx.sleep(1500);
  const arrived = await rt.body.self();
  const back = (await findPortal(rt, 1)) ?? { x: Math.floor(arrived.x), y: Math.floor(arrived.y), z: Math.floor(arrived.z) };
  rt.memory.add(world, { kind: "place", title: "nether portal (nether side)", tags: ["portal", "nether"], pos: { dim: NETHER, ...back }, importance: 0.7 });
  ctx.log(`in the Nether @ ${fmtPos(arrived)}; the way back is @ ${fmtPos(back)}`);
  try {
    ctx.log(await secureLanding(rt, ctx, back));
  } catch (err) {
    if (!(err instanceof JobFailure)) throw err;
    // No safe floor: straight back rather than a walk along a drop.
    ctx.log(err.message);
    const home = await goThrough(rt, ctx, back, OVERWORLD);
    if (!home) throw new JobFailure(`${err.message}; and the portal back did not take us home yet`);
    throw new JobFailure(`turned back at the portal: ${err.message}`);
  }

  const blocks = (opts.collect ?? ["nether_quartz_ore"]).map(fullId);
  try {
    ctx.log(
      await collect(rt, ctx, {
        blocks,
        count: opts.count ?? 16,
        radius: 24,
        maxSeconds: Math.min(opts.maxSeconds ?? 240, 600),
        minHealth: 12,
        // Up a pillar or down a drop there is often no way back to the portal: stay about its level,
        // never mine under the own floor, and do not tunnel.
        pillar: false,
        maxRise: 3,
        maxDrop: 0,
        dig: false,
      }),
    );
  } catch (err) {
    if (!(err instanceof JobFailure)) throw err;
    ctx.log(`gathering stopped: ${err.message}`);
  }

  ctx.progress("going back through the portal");
  let home = await goThrough(rt, ctx, back, OVERWORLD);
  if (!home) {
    const other = await findPortal(rt, 2);
    if (other) home = await goThrough(rt, ctx, other, OVERWORLD);
  }
  const got = itemDelta(before, await rt.body.itemCounts());
  const loot = Object.keys(got).length ? fmtItems(got, 20) : "nothing";
  if (!home) throw new JobFailure(`still in the Nether @ ${fmtPos(await rt.body.self())}: the portal back is @ ${fmtPos(back)}; got ${loot}`);
  return `went to the Nether and back through the portal @ ${fmtPos(portal)}; got ${loot} (${blocks.map(shortId).join(", ")} wanted)`;
}
