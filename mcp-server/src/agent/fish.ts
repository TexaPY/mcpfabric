/**
 * Fishing: stand at open water, cast, watch the bobber and reel in the moment it dips. A rod is
 * crafted from sticks and string when there is none.
 */
import { distance, fmtItems, fmtPos, type Pos } from "./format.js";
import { JobFailure, type JobContext } from "./jobs.js";
import type { AgentRuntime } from "./runtime.js";
import { craft, holdItem, itemDelta, travel } from "./skills.js";
import { vitals } from "./survival.js";

const ROD = "minecraft:fishing_rod";
const BOBBER = "minecraft:fishing_bobber";
/** A bite pulls the bobber under by about this much in a moment. */
const DIP = 0.2;
const CAST_MS = 40_000;

export interface FishOptions {
  /** Stop after this many catches. */
  count?: number;
  maxSeconds?: number;
  radius?: number;
}

/** Open water to cast into: a water block with water around it and air above. */
async function findWater(rt: AgentRuntime, radius: number, nearMin = 3, nearMax = Infinity, skip = new Set<string>(), inSight = false): Promise<Pos | undefined> {
  const self = await rt.body.self();
  const scan = await rt.body.scan({ radius: Math.max(1, Math.ceil(radius / 16)), find: ["minecraft:water"], findLimit: 300 });
  const key = (p: Pos) => `${p.x},${p.y},${p.z}`;
  const flat = (w: Pos) => Math.hypot(w.x + 0.5 - self.x, w.z + 0.5 - self.z);
  const water = (scan.found ?? []).filter((w) => distance(w, self) <= radius && flat(w) >= nearMin && flat(w) <= nearMax && !skip.has(key(w)));
  const all = new Set(water.map(key));
  const open = water.filter((w) => [[1, 0], [-1, 0], [0, 1], [0, -1]].every(([dx, dz]) => all.has(key({ x: w.x + dx!, y: w.y, z: w.z + dz! }))));
  const top = open.filter((w) => !all.has(key({ x: w.x, y: w.y + 1, z: w.z }))).sort((a, b) => distance(a, self) - distance(b, self));
  // Water under the ground counts in a scan too: only water open to the air and in plain sight.
  const eye = { x: self.x, y: self.y + 1.62, z: self.z };
  for (const w of top.slice(0, 40)) {
    const aim = { x: w.x + 0.5, y: w.y + 1.5, z: w.z + 0.5 };
    const steps = Math.ceil(distance(eye, aim));
    const cells: Pos[] = [{ x: w.x, y: w.y + 1, z: w.z }, { x: w.x, y: w.y + 2, z: w.z }];
    for (let i = 1; inSight && i < steps; i++) {
      const t = i / steps;
      cells.push({ x: Math.floor(eye.x + (aim.x - eye.x) * t), y: Math.floor(eye.y + (aim.y - eye.y) * t), z: Math.floor(eye.z + (aim.z - eye.z) * t) });
    }
    const probes = await rt.body.blocks(cells);
    if (probes.every((b) => b && (b.air || /water|short_grass|tall_grass/.test(b.id ?? "")))) return w;
  }
  return undefined;
}

/** A spot to stand on at the water's edge: solid ground next to open water, two free cells above. */
async function shoreBy(rt: AgentRuntime, water: Pos): Promise<Pos | undefined> {
  const ring: Pos[] = [];
  for (let r = 1; r <= 3; r++)
    for (let dx = -r; dx <= r; dx++) for (let dz = -r; dz <= r; dz++) if (Math.max(Math.abs(dx), Math.abs(dz)) === r) ring.push({ x: water.x + dx, y: water.y, z: water.z + dz });
  for (const g of ring) {
    const [ground, feet, head] = await rt.body.blocks([g, { ...g, y: g.y + 1 }, { ...g, y: g.y + 2 }]);
    if (ground && !ground.air && !/water|lava|leaves/.test(ground.id ?? "") && feet?.air && head?.air) return { x: g.x, y: g.y + 1, z: g.z };
  }
  return undefined;
}

const bobber = async (rt: AgentRuntime) => (await rt.body.entities(32, ["other"])).find((e) => e.type === BOBBER);

export async function fish(rt: AgentRuntime, ctx: JobContext, opts: FishOptions = {}): Promise<string> {
  const want = opts.count ?? 8;
  const deadline = Date.now() + (opts.maxSeconds ?? 300) * 1000;
  await vitals(rt, ctx, 6);
  if (!(await rt.body.itemCounts())[ROD]) {
    await craft(rt, ctx, { item: ROD, count: 1 }).catch((err: unknown) => {
      if (!(err instanceof JobFailure)) throw err;
      throw new JobFailure("no fishing rod, and none could be made (3 sticks and 2 string)");
    });
  }
  const water = await findWater(rt, opts.radius ?? 24);
  if (!water) throw new JobFailure(`no open water within ${opts.radius ?? 24}m`);
  // To the shore: a few blocks off the water, not into it.
  const missed = new Set<string>();
  // From where it stands now: open water a cast away (4 to 8 blocks) in plain sight; else walk to the edge first.
  let target = await findWater(rt, 12, 4, 8, missed, true);
  if (!target) {
    const shore = await shoreBy(rt, water);
    if (!shore) throw new JobFailure(`no bank to stand on next to the water @ ${fmtPos(water)}`);
    await travel(rt, ctx, shore, { reach: 0.8, allowDig: false, allowPillar: false });
    target = (await findWater(rt, 12, 3, 8, missed, true)) ?? water;
  }
  const before = await rt.body.itemCounts();
  let catches = 0;
  let casts = 0;
  while (catches < want && Date.now() < deadline) {
    ctx.checkpoint();
    await vitals(rt, ctx, 6);
    await holdItem(rt, ROD);
    // Aim a little above eye level: the bobber flies in an arc and lands a few blocks out.
    const eyeY = (await rt.body.self()).y + 1.62;
    await rt.body.lookAt({ x: target.x + 0.5, y: Math.max(eyeY + 0.8, target.y + 1.5), z: target.z + 0.5 });
    await ctx.sleep(150);
    await rt.body.useItem();
    casts++;
    ctx.progress(`cast ${casts} into the water @ ${fmtPos(target)}, ${catches}/${want} caught`);
    // Wait for it to come down: on the water it floats, on the bank it lies still.
    let landed = await bobber(rt);
    for (let i = 0; i < 10 && landed; i++) {
      await ctx.sleep(300);
      const again = await bobber(rt);
      if (!again || Math.abs(again.y - landed.y) < 0.05) {
        landed = again;
        break;
      }
      landed = again;
    }
    if (landed) {
      const [under] = await rt.body.blocks([{ x: Math.floor(landed.x), y: Math.floor(landed.y), z: Math.floor(landed.z) }]);
      const [below] = await rt.body.blocks([{ x: Math.floor(landed.x), y: Math.floor(landed.y) - 1, z: Math.floor(landed.z) }]);
      if (!/water/.test(under?.id ?? "") && !/water/.test(below?.id ?? "")) {
        await rt.body.useItem();
        await ctx.sleep(600);
        missed.add(`${target.x},${target.y},${target.z}`);
        ctx.log(`the bobber landed on ${under?.id ?? "something"} @ ${fmtPos(landed)}, not in the water: aiming elsewhere`);
        const next = await findWater(rt, 12, 4, 8, missed, true);
        if (!next || missed.size > 6) throw new JobFailure(`could not cast into the water from ${fmtPos(await rt.body.self())}: the bank is in the way`);
        target = next;
        continue;
      }
    }
    let rest: number | undefined;
    let bit = false;
    // Let the splash of the cast settle before watching for a bite.
    await ctx.sleep(2000);
    const castEnds = Date.now() + CAST_MS;
    while (Date.now() < castEnds) {
      ctx.checkpoint();
      const b = await bobber(rt);
      if (!b) break; // hooked something, or the line snapped
      // The resting level: it bobs a little; a bite drops it at once.
      if (rest === undefined) rest = b.y;
      else if (rest - b.y >= DIP) {
        bit = true;
        break;
      } else rest = rest * 0.8 + b.y * 0.2;
      await ctx.sleep(80);
    }
    const had = Object.values(await rt.body.itemCounts()).reduce((a, b) => a + b, 0);
    await rt.body.useItem(); // reel in
    await ctx.sleep(1500);
    const now = Object.values(await rt.body.itemCounts()).reduce((a, b) => a + b, 0);
    if (bit && now > had) catches++;
    if (!(await rt.body.itemCounts())[ROD]) {
      ctx.log("the rod broke");
      break;
    }
  }
  const got = itemDelta(before, await rt.body.itemCounts());
  if (catches === 0) throw new JobFailure(`nothing bit in ${casts} cast${casts === 1 ? "" : "s"} @ ${fmtPos(target)}`);
  return `caught ${catches} in ${casts} casts: ${fmtItems(got, 20)}`;
}
