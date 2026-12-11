/**
 * A short trip to the Nether and back: use a portal nearby (or build one from obsidian and light it
 * with flint and steel), step through, gather what was asked near the portal, and come back through
 * the same portal. The trip ends early when health runs low: the Nether is no place to linger.
 */
import type { Plan } from "./build.js";
import { distance, fmtItems, fmtPos, fullId, shortId, type Pos } from "./format.js";
import { JobFailure, type JobContext } from "./jobs.js";
import type { AgentRuntime } from "./runtime.js";
import { buildStructure, centerOf, collect, holdItem, itemDelta, travel } from "./skills.js";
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
  return (scan.found ?? []).filter((f) => f.id === PORTAL).sort((a, b) => distance(a, self) - distance(b, self))[0];
}

/** Walk into the portal block and wait until the world changes to `to`. */
async function goThrough(rt: AgentRuntime, ctx: JobContext, portal: Pos, to: string): Promise<boolean> {
  try {
    await travel(rt, ctx, portal, { reach: 0.6, allowDig: false, allowPillar: false });
  } catch (err) {
    if (!(err instanceof JobFailure)) throw err;
    ctx.log(`walking into the portal: ${err.message}`);
  }
  // Stand still in it: the walker can stop a step short.
  await rt.body.lookAt(centerOf(portal));
  await rt.body.setInput({ forward: true });
  await ctx.sleep(400);
  await rt.body.stopMoving();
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

export async function netherTrip(rt: AgentRuntime, ctx: JobContext, opts: NetherOptions = {}): Promise<string> {
  const self = await rt.body.self();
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

  const blocks = (opts.collect ?? ["nether_quartz_ore"]).map(fullId);
  try {
    ctx.log(
      await collect(rt, ctx, {
        blocks,
        count: opts.count ?? 16,
        radius: 32,
        maxSeconds: Math.min(opts.maxSeconds ?? 240, 600),
        minHealth: 12,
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
