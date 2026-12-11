/**
 * Bigger errands around the world: finding a village, putting up a small house, and a pen with the
 * animals lured into it.
 */
import type { Plan } from "./build.js";
import { distance, fmtPos, shortId, type Pos } from "./format.js";
import { fenceRing, groundAt } from "./homestead.js";
import { JobFailure, type JobContext } from "./jobs.js";
import type { AgentRuntime } from "./runtime.js";
import { buildStructure, craft, explore, holdItem, travel } from "./skills.js";
import { vitals } from "./survival.js";

// ----- village ----------------------------------------------------------------------------------

/** A village bell, or failing that its beds and workstations, mark a village. */
const VILLAGE_SIGNS = ["minecraft:bell"];

/**
 * Find a village: a remembered one first, else explore leg by leg until a bell comes into view (or
 * villagers), then remember it and walk up to it.
 */
export async function findVillage(rt: AgentRuntime, ctx: JobContext, opts: { maxSeconds?: number; walk?: boolean } = {}): Promise<string> {
  const deadline = Date.now() + (opts.maxSeconds ?? 600) * 1000;
  const self = await vitals(rt, ctx, 8);
  const world = await rt.world();
  const known = rt.memory
    .recall(world, { near: { x: self.x, y: self.y, z: self.z, dim: self.dimension }, radius: 2000, limit: 100 })
    .find((s) => s.memory.pos && s.memory.tags.includes("village"))?.memory;
  if (known?.pos) return `a village is remembered @ ${fmtPos(known.pos)} (${Math.round(distance(self, known.pos))}m away): ${known.title}`;
  let legs = 0;
  for (;;) {
    ctx.checkpoint();
    const scan = await rt.body.scan({ radius: 6, find: VILLAGE_SIGNS, findLimit: 5 });
    const here = await rt.body.self();
    const bell = (scan.found ?? []).sort((a, b) => distance(a, here) - distance(b, here))[0];
    const villagers = (await rt.body.entities(64, ["passive"])).filter((e) => /:villager$/.test(e.type));
    const at: Pos | undefined = bell ?? (villagers.length >= 2 ? villagers[0] : undefined);
    if (at) {
      const spot = { dim: here.dimension, x: Math.floor(at.x), y: Math.floor(at.y), z: Math.floor(at.z) };
      rt.memory.add(world, { kind: "place", title: bell ? "village (bell)" : `village (${villagers.length} villagers)`, tags: ["village"], pos: spot, importance: 0.8 });
      if (opts.walk !== false) {
        await travel(rt, ctx, spot, { reach: 6 }).catch((err: unknown) => {
          if (!(err instanceof JobFailure)) throw err;
          ctx.log(`walking to it: ${err.message}`);
        });
      }
      return `found a village @ ${fmtPos(spot)} (${Math.round(distance(self, spot))}m from where it started, after ${legs} leg${legs === 1 ? "" : "s"}) and remembered it`;
    }
    if (Date.now() > deadline) throw new JobFailure(`no village found in ${legs} legs of exploring; try again, it goes on from the frontier`);
    ctx.progress(`looking for a village, leg ${legs + 1}`);
    const r = await explore(rt, ctx, { legs: 1, radius: 64, minHealth: 8 });
    legs++;
    if (r.startsWith("nothing left to explore")) throw new JobFailure(`no village found: ${r}`);
  }
}

// ----- house ------------------------------------------------------------------------------------

/** A 5×5 one-room house: plank floor, walls and roof, a door to the south, windows, a torch inside. */
function housePlan(origin: Pos, dim: string, planks: string): Plan {
  return {
    name: "small house",
    dim,
    origin,
    palette: { P: planks, D: `${planks.replace(/_planks$/, "_door")}[facing=south,half=lower]`, d: `${planks.replace(/_planks$/, "_door")}[facing=south,half=upper]`, T: "torch" },
    layers: [
      ["PPPPP", "PPPPP", "PPPPP", "PPPPP", "PPPPP"],
      ["PPPPP", "P...P", "P.T.P", "P...P", "PPDPP"],
      // Windows: the middle of the east and west walls stays open.
      ["PPPPP", "P...P", ".....", "P...P", "PPdPP"],
      ["PPPPP", "P...P", "P...P", "P...P", "PPPPP"],
      ["PPPPP", "PPPPP", "PPPPP", "PPPPP", "PPPPP"],
    ],
    spots: [{ name: "entrance", x: 2, y: 1, z: 5 }, { name: "inside", x: 2, y: 1, z: 2 }],
  };
}

const HOUSE_PLANKS = 94;

/**
 * Put up a small house on open ground just south of the player, from planks in the bag (made from
 * logs when short); refuses a spot where it would have to break more than a few blocks.
 */
export async function buildHouse(rt: AgentRuntime, ctx: JobContext): Promise<string> {
  const self = await vitals(rt, ctx, 6);
  const counts = async () => rt.body.itemCounts();
  let planks = Object.entries(await counts()).filter(([id]) => /_planks$/.test(id)).sort((a, b) => b[1] - a[1])[0]?.[0] ?? "minecraft:oak_planks";
  if (((await counts())[planks] ?? 0) < HOUSE_PLANKS + 2) {
    await craft(rt, ctx, { item: planks, count: HOUSE_PLANKS + 2 }).catch((err: unknown) => {
      if (!(err instanceof JobFailure)) throw err;
    });
  }
  if (((await counts())[planks] ?? 0) < HOUSE_PLANKS) {
    const any = Object.entries(await counts()).filter(([id]) => /_planks$/.test(id)).sort((a, b) => b[1] - a[1])[0];
    if (!any || any[1] < HOUSE_PLANKS) throw new JobFailure(`a small house takes ${HOUSE_PLANKS} planks (about 24 logs) and a door; have ${any?.[1] ?? 0} planks`);
    planks = any[0];
  }
  const door = planks.replace(/_planks$/, "_door");
  if (!(await counts())[door]) {
    await craft(rt, ctx, { item: door, count: 1 }).catch((err: unknown) => {
      if (!(err instanceof JobFailure)) throw err;
    });
  }
  if (!(await counts())["minecraft:torch"]) {
    await craft(rt, ctx, { item: "torch", count: 4 }).catch((err: unknown) => {
      if (!(err instanceof JobFailure)) throw err;
    });
  }
  // The site: next to the player (south, north, east or west), floor at the level it stands on,
  // where hardly anything has to be broken.
  let origin: Pos | undefined;
  let fewest = Infinity;
  for (const [dx, dz] of [[-2, 3], [-2, -7], [3, -2], [-7, -2]] as const) {
    const o = { x: Math.floor(self.x) + dx, y: Math.floor(self.y) - 1, z: Math.floor(self.z) + dz };
    const volume: Pos[] = [];
    for (let dy = 1; dy <= 4; dy++) for (let x = 0; x < 5; x++) for (let z = 0; z < 5; z++) volume.push({ x: o.x + x, y: o.y + dy, z: o.z + z });
    const floor: Pos[] = [];
    // The floor layer takes the place of the ground's top: that has to be there.
    for (let x = 0; x < 5; x++) for (let z = 0; z < 5; z++) floor.push({ x: o.x + x, y: o.y, z: o.z + z });
    const probes = await rt.body.blocks(volume);
    const under = await rt.body.blocks(floor);
    const inTheWay = probes.filter((b) => b && !b.air && !/short_grass|tall_grass|fern|flower|dandelion|poppy|snow/.test(b.id ?? "")).length;
    const hollow = under.filter((b) => !b || b.air || /water|lava/.test(b.id ?? "")).length;
    fewest = Math.min(fewest, inTheWay + hollow);
    if (inTheWay <= 6 && hollow <= 4) {
      origin = o;
      break;
    }
  }
  if (!origin) throw new JobFailure(`no open, flat 5×5 spot right next to you (at best ${fewest} blocks in the way or missing under it): stand on flatter ground`);
  const plan = housePlan(origin, self.dimension, shortId(planks));
  if (!(await counts())["minecraft:torch"]) plan.layers[1] = plan.layers[1]!.map((r) => r.replace("T", "."));
  ctx.progress(`building a small house @ ${fmtPos(origin)}`);
  const built = await buildStructure(rt, ctx, plan, { method: "place", maxSeconds: 900 });
  const world = await rt.world();
  rt.memory.add(world, { kind: "place", title: "small house (built)", tags: ["house"], pos: { dim: self.dimension, x: origin.x + 2, y: origin.y + 1, z: origin.z + 2 }, importance: 0.6 });
  return `built a small house @ ${fmtPos(origin)} (door on the south side): ${built.split("\n")[0]}`;
}

// ----- pen --------------------------------------------------------------------------------------

/** What each animal follows. */
const LURES: [RegExp, string, string][] = [
  [/:cow$/, "cow", "minecraft:wheat"],
  [/:sheep$/, "sheep", "minecraft:wheat"],
  [/:pig$/, "pig", "minecraft:carrot"],
  [/:chicken$/, "chicken", "minecraft:wheat_seeds"],
];

/**
 * A fenced pen (7×7) next to the player, and the animals around lured into it: holding what they
 * eat, the player walks up to each and back into the pen through the open gate, then shuts it.
 */
export async function animalPen(rt: AgentRuntime, ctx: JobContext, opts: { animals?: number } = {}): Promise<string> {
  const self = await vitals(rt, ctx, 6);
  // A spot where the whole ring finds ground and nothing stands inside: east, west, south or north of the player.
  let center: Pos | undefined;
  for (const [dx, dz] of [[5, 0], [-5, 0], [0, 5], [0, -5], [9, 0], [-9, 0]] as const) {
    const c = { x: Math.floor(self.x) + dx, y: Math.floor(self.y), z: Math.floor(self.z) + dz };
    const cells: Pos[] = [];
    for (let x = -3; x <= 3; x++) for (let z = -3; z <= 3; z++) cells.push({ x: c.x + x, y: c.y, z: c.z + z });
    let ok = 0;
    for (const cell of cells) if (await groundAt(rt, cell)) ok++;
    if (ok >= cells.length - 3 && (await groundAt(rt, { x: c.x, y: c.y, z: c.z + 3 }))) {
      center = c;
      break;
    }
  }
  if (!center) throw new JobFailure("no open ground for a 7×7 pen next to you (fences, water or a slope in the way): stand somewhere flatter");
  const ring = await fenceRing(rt, ctx, center, 3, { leaveGateOpen: true });
  if (!ring.opening) throw new JobFailure(`fenced ${ring.placed} cells but found no ground for the gate: no way in for the animals`);
  const gate = ring.opening;
  const placeGate = async (item: string): Promise<boolean> => {
    for (let attempt = 0; attempt < 2; attempt++) {
      await holdItem(rt, item);
      const r = await rt.body.placeAt(gate, item).catch((err: unknown) => ({ result: (err as Error).message }));
      if (/success|consume/i.test(r.result)) return true;
      ctx.log(`the gate did not go in (${r.result.slice(0, 60)}): stepping back`);
      await travel(rt, ctx, { x: gate.x, y: gate.y, z: gate.z + 3 }, { reach: 1, allowDig: false, allowPillar: false }).catch(() => undefined);
    }
    return false;
  };
  const shut = async (): Promise<boolean> => {
    if (!(await rt.body.itemCounts())["minecraft:oak_fence_gate"]) {
      const fence = Object.keys(await rt.body.itemCounts()).find((id) => /_fence$/.test(id));
      if (!fence) return false;
      return placeGate(fence);
    }
    return placeGate("minecraft:oak_fence_gate");
  };
  /** Wait until the animal comes within `near` of the player (it follows what is held). */
  const keepUp = async (uuid: string, near: number, ms: number): Promise<boolean> => {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      ctx.checkpoint();
      if ((await rt.body.entities(near, ["passive"])).some((x) => x.uuid === uuid)) return true;
      await ctx.sleep(300);
    }
    return false;
  };
  const inside = (p: Pos) => Math.abs(p.x - (center.x + 0.5)) < 3 && Math.abs(p.z - (center.z + 0.5)) < 3;
  const have = await rt.body.itemCounts();
  const animals = (await rt.body.entities(32, ["passive"]))
    .map((e) => ({ e, lure: LURES.find(([re]) => re.test(e.type)) }))
    .filter((a) => a.lure && have[a.lure[2]] && !inside(a.e))
    .slice(0, opts.animals ?? 6);
  if (animals.length === 0) {
    await travel(rt, ctx, { x: gate.x, y: gate.y, z: gate.z + 2 }, { reach: 1.5, allowDig: false, allowPillar: false }).catch(() => undefined);
    await shut();
    return `built a pen @ ${fmtPos(center)} (${ring.placed} fences, gate on the south side); no animal around to bring in (or nothing they eat: wheat for cows and sheep, carrots for pigs, seeds for chickens)`;
  }
  let brought = 0;
  for (const { e, lure } of animals) {
    ctx.checkpoint();
    const [, name, food] = lure!;
    await holdItem(rt, food);
    ctx.progress(`luring a ${name} with ${shortId(food)}`);
    try {
      await travel(rt, ctx, e, { reach: 2.5, sprint: false, allowDig: false, allowPillar: false });
      await holdItem(rt, food);
      if (!(await keepUp(e.uuid, 4, 4000))) ctx.log(`the ${name} does not come closer`);
      // Walking, in short legs, waiting for it each time: to the gap, then into the middle.
      await travel(rt, ctx, { x: gate.x, y: gate.y, z: gate.z + 2 }, { reach: 1, sprint: false, allowDig: false, allowPillar: false });
      await keepUp(e.uuid, 4, 6000);
      await travel(rt, ctx, { x: gate.x, y: gate.y, z: gate.z - 1 }, { reach: 0.8, sprint: false, allowDig: false, allowPillar: false });
      await keepUp(e.uuid, 3, 6000);
      await travel(rt, ctx, { x: center.x, y: center.y, z: center.z - 1 }, { reach: 1, sprint: false, allowDig: false, allowPillar: false });
      await keepUp(e.uuid, 3, 6000);
      await ctx.sleep(1500);
    } catch (err) {
      if (!(err instanceof JobFailure)) throw err;
      ctx.log(`the ${name} @ ${fmtPos(e)}: ${err.message}`);
    }
    const now = (await rt.body.entities(40, ["passive"])).find((x) => x.uuid === e.uuid);
    if (now && inside(now)) brought++;
  }
  // Out, and shut the gap behind with the gate.
  await travel(rt, ctx, { x: gate.x, y: gate.y, z: gate.z + 2 }, { reach: 1, allowDig: false, allowPillar: false }).catch(() => undefined);
  const closed = await shut();
  return `built a pen @ ${fmtPos(center)} (${ring.placed} fences) and brought ${brought} of ${animals.length} animal${animals.length === 1 ? "" : "s"} in; ${closed ? "the gate is shut" : "the gap on the south side is still open: put a gate in"}`;
}
