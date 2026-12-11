/**
 * Elytra flight: take off from the ground, cruise high enough above the land ahead, glide down to
 * a dry landing spot and put the chestplate back on. Learned the hard way: flying at a fixed height
 * runs into mountains, and landing where the map says "here" can mean the middle of an ocean.
 */
import type { InvItem, ScanResult, SelfState } from "./body.js";
import { fmtPos, type Pos } from "./format.js";
import { JobFailure, type JobContext } from "./jobs.js";
import type { AgentRuntime } from "./runtime.js";
import { travel } from "./skills.js";

/** Player-inventory index of the chest armor slot (see swap_slots). */
const CHEST_SLOT = 37;
/** Height kept above the highest ground seen around, while cruising. */
const CLEARANCE = 28;
const MIN_CRUISE = 96;
const ROCKET_EVERY_MS = 1600;
const TICK_MS = 250;

export interface FlyOptions {
  maxSeconds?: number;
  /** Stop rockets and glide down when health falls to this. */
  minHealth?: number;
}

const horizontal = (a: Pos, b: Pos) => Math.hypot(a.x - b.x, a.z - b.z);
const yawTo = (from: Pos, to: Pos) => (Math.atan2(-(to.x - from.x), to.z - from.z) * 180) / Math.PI;

/** Surface height of the chunks of a scan, by chunk key; missing where the surface is water. */
function surface(scan: ScanResult): Map<string, number | undefined> {
  const m = new Map<string, number | undefined>();
  for (const c of scan.chunks) m.set(`${c.cx},${c.cz}`, c.y);
  return m;
}

/** The highest ground seen within `ahead` blocks along the way (a missing chunk counts as high). */
export function highestAhead(heights: Map<string, number | undefined>, from: Pos, to: Pos, ahead: number): number {
  const d = horizontal(from, to);
  const steps = Math.max(1, Math.ceil(Math.min(ahead, d) / 8));
  let top = 64;
  for (let i = 0; i <= steps; i++) {
    const f = Math.min(1, (i * 8) / Math.max(d, 1));
    const x = from.x + (to.x - from.x) * f;
    const z = from.z + (to.z - from.z) * f;
    const k = `${Math.floor(x) >> 4},${Math.floor(z) >> 4}`;
    if (!heights.has(k)) top = Math.max(top, 150); // not loaded yet: assume mountains
    else top = Math.max(top, heights.get(k) ?? 63); // water: sea level
  }
  return top;
}

/**
 * A dry place to land near `target`: the target's own column if it is land, else the nearest land
 * chunk of the scan (by chunk centre). Undefined when only water is around.
 */
export function landingSpot(heights: Map<string, number | undefined>, target: Pos): Pos | undefined {
  const k = `${Math.floor(target.x) >> 4},${Math.floor(target.z) >> 4}`;
  const own = heights.get(k);
  if (own !== undefined) return { x: target.x, y: own, z: target.z };
  let best: Pos | undefined;
  for (const [key, y] of heights) {
    if (y === undefined) continue;
    const [cx, cz] = key.split(",").map(Number) as [number, number];
    const p = { x: cx * 16 + 8, y, z: cz * 16 + 8 };
    if (!best || horizontal(p, target) < horizontal(best, target)) best = p;
  }
  return best;
}

/** What blocks the sky in the 3×3 columns above the head (six blocks up), or undefined. */
async function blockedAbove(rt: AgentRuntime, at: Pos): Promise<string | undefined> {
  const cells: Pos[] = [];
  const bx = Math.floor(at.x), by = Math.floor(at.y), bz = Math.floor(at.z);
  for (let dy = 2; dy <= 7; dy++) for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) cells.push({ x: bx + dx, y: by + dy, z: bz + dz });
  const solid = (await rt.body.blocks(cells)).find((b) => b.loaded && !b.air && (b.height ?? 1) > 0.2);
  return solid ? `${(solid.id ?? "a block").replace("minecraft:", "")} @ ${fmtPos(solid)}` : undefined;
}

/** Ground to stand on with open sky above, a few blocks around; undefined when there is none. */
async function openGroundNear(rt: AgentRuntime, at: Pos): Promise<Pos | undefined> {
  const bx = Math.floor(at.x), by = Math.floor(at.y), bz = Math.floor(at.z);
  for (const r of [3, 6, 9]) {
    for (let i = 0; i < 8; i++) {
      const a = (i * Math.PI) / 4;
      const x = bx + Math.round(Math.cos(a) * r), z = bz + Math.round(Math.sin(a) * r);
      const column: Pos[] = [];
      for (let y = by - 3; y <= by + 10; y++) column.push({ x, y, z });
      const probes = await rt.body.blocks(column);
      const solid = (j: number) => !!probes[j]?.loaded && !probes[j]!.air && (probes[j]!.height ?? 1) > 0.2 && !/water|lava/.test(probes[j]!.id ?? "");
      const free = (j: number) => !!probes[j]?.loaded && (probes[j]!.air || (probes[j]!.height ?? 1) === 0) && !/water|lava/.test(probes[j]!.id ?? "");
      // The highest ground within a step or two of our feet with eight free cells above it.
      for (let j = 5; j >= 0; j--) {
        if (solid(j) && [1, 2, 3, 4, 5, 6, 7, 8].every((k) => free(j + k))) return { x, y: by - 3 + j + 1, z };
      }
    }
  }
  return undefined;
}

/** Height of the top solid block (or water surface) under the player, within 32 blocks. */
async function groundBelow(rt: AgentRuntime, at: Pos): Promise<number | undefined> {
  const x = Math.floor(at.x), z = Math.floor(at.z), top = Math.floor(at.y);
  const cells: Pos[] = [];
  for (let y = top; y > top - 32; y--) cells.push({ x, y, z });
  const probes = await rt.body.blocks(cells);
  const hit = probes.find((b) => b.loaded && !b.air && ((b.height ?? 1) > 0 || /water/.test(b.id ?? "")));
  return hit ? hit.y + 1 : undefined;
}

async function itemSlot(rt: AgentRuntime, id: string): Promise<InvItem | undefined> {
  const inv = await rt.body.inventory();
  return [...inv.hotbar, ...inv.main].find((it) => it.id === id);
}

/** Hold rockets in the selected hotbar slot; false when there are none. */
async function holdRockets(rt: AgentRuntime): Promise<boolean> {
  const inv = await rt.body.inventory();
  const inHotbar = inv.hotbar.find((it) => it.id === "minecraft:firework_rocket");
  if (inHotbar) {
    await rt.body.selectHotbar(inHotbar.slot);
    return true;
  }
  const inMain = inv.main.find((it) => it.id === "minecraft:firework_rocket");
  if (!inMain) return false;
  await rt.body.swapSlots(inMain.slot, inv.selectedSlot);
  return true;
}

/** Fly to `target` (x, z; y is ignored) with the elytra and land on dry ground near it. */
export async function flyTo(rt: AgentRuntime, ctx: JobContext, target: Pos, opts: FlyOptions = {}): Promise<string> {
  const deadline = Date.now() + (opts.maxSeconds ?? 300) * 1000;
  const minHealth = opts.minHealth ?? 8;
  let self: SelfState = await rt.body.self();
  if (self.dimension === "minecraft:the_nether") throw new JobFailure("no flying under the nether roof; walk instead");

  // Put the elytra on, remembering what it replaced.
  const worn = (await rt.body.equipment()).chest?.id;
  let swappedSlot: number | undefined;
  if (worn !== "minecraft:elytra") {
    const elytra = await itemSlot(rt, "minecraft:elytra");
    if (!elytra) throw new JobFailure("no elytra in the inventory");
    await rt.body.swapSlots(elytra.slot, CHEST_SLOT);
    swappedSlot = elytra.slot;
    ctx.log(`put on the elytra${worn ? ` (${worn.replace("minecraft:", "")} into slot ${elytra.slot})` : ""}`);
  }
  const takeOff = async () => {
    if (!(await holdRockets(rt))) throw new JobFailure("no firework rockets to take off with");
    for (let attempt = 0; attempt < 3; attempt++) {
      // Face the way to go: a rocket fired at a hillside or a tree hurts.
      await rt.body.look({ yaw: yawTo(self, target), pitch: -80 });
      await rt.body.jump();
      // Open the wings on the way down from the jump: a second press of jump in the air.
      for (let i = 0; i < 12; i++) {
        await ctx.sleep(50);
        self = await rt.body.self();
        if (!self.onGround && (self.motion?.y ?? 0) < 0.05) break;
      }
      await rt.body.setInput({ jump: true });
      await ctx.sleep(100);
      await rt.body.setInput({ jump: false });
      await ctx.sleep(100);
      self = await rt.body.self();
      if (self.fallFlying) {
        await rt.body.useItem();
        return;
      }
      await ctx.sleep(600);
    }
    throw new JobFailure("could not open the elytra after three jumps (is there room above?)");
  };

  try {
    if (self.inWater) throw new JobFailure("in water: get onto land first");
    if (self.health <= minHealth) throw new JobFailure(`health ${Math.round(self.health)}: rest before flying`);
    if (!self.fallFlying) {
      const blocked = await blockedAbove(rt, self);
      if (blocked) {
        const open = await openGroundNear(rt, self);
        if (!open) throw new JobFailure(`no open sky to take off: ${blocked} above, and no open ground within 9 blocks`);
        ctx.log(`${blocked} above: walking to open ground @ ${fmtPos(open)}`);
        await travel(rt, ctx, open, { reach: 0.5, allowDig: false, allowPillar: false });
        self = await rt.body.self();
      }
      await takeOff();
    }
    ctx.log(`took off @ ${fmtPos(self)}`);
    let tookOffAt = Date.now();
    const healthAtStart = self.health;
    let retries = 0;
    let lastRocket = Date.now();
    let heights = surface(await rt.body.scan({ radius: 4 }));
    let lastScan = Date.now();
    let landing: Pos | undefined;
    let rockets = 1;
    while (true) {
      ctx.checkpoint();
      if (Date.now() > deadline) throw new JobFailure(`time limit reached @ ${fmtPos(self)}`);
      await ctx.sleep(TICK_MS);
      self = await rt.body.self();
      if (self.onGround && Date.now() - tookOffAt < 4000 && horizontal(self, target) > 30) {
        // Down again right after the start: it hit something. Try again once, unless that hurt.
        const hurt = self.health < healthAtStart - 2;
        if (++retries > 1 || hurt || self.health <= minHealth) throw new JobFailure(`could not get into the air @ ${fmtPos(self)} (health ${Math.round(self.health)})`);
        ctx.log(`back on the ground after the take-off (health ${Math.round(self.health)}): again`);
        await takeOff();
        tookOffAt = Date.now();
        continue;
      }
      if (self.onGround || self.inWater) break;
      if (Date.now() - lastScan > 1500) {
        heights = surface(await rt.body.scan({ radius: 4 }));
        lastScan = Date.now();
      }
      const d = horizontal(self, target);
      // Choose the landing spot once the target is within sight of the scan.
      if (!landing && d < 70) {
        landing = landingSpot(heights, target);
        if (landing && horizontal(landing, target) > 2) ctx.log(`water at the target: landing on dry ground @ ${fmtPos(landing)}`);
      }
      const goal = landing ?? target;
      const dGoal = horizontal(self, goal);
      let ground = landing?.y ?? highestAhead(heights, self, goal, 16);
      // On the way down, measure the real ground under us: a chunk's height is only its centre's.
      if (landing && dGoal < 48) ground = (await groundBelow(rt, self)) ?? ground;
      const above = self.y - ground;
      const yaw = yawTo(self, goal);
      const lowHealth = self.health <= minHealth;
      if (!self.fallFlying) {
        // Knocked out of the glide in the air: open the wings again.
        await rt.body.setInput({ jump: true });
        await ctx.sleep(100);
        await rt.body.setInput({ jump: false });
        continue;
      }
      const speed = Math.hypot(self.motion?.x ?? 0, self.motion?.z ?? 0);
      if (landing && dGoal < above * 2.4 + 12) {
        // Approach on a shallow slope (a steep dive ends in the ground at full speed), no rockets;
        // close to the ground the nose comes up to bleed speed, then it settles down gently.
        let pitch = Math.min(25, Math.max(8, (Math.atan2(above, Math.max(dGoal, 1)) * 180) / Math.PI));
        // Flare: nose up to lose speed before the ground, then settle.
        if (above < 12) pitch = speed > 0.45 ? -25 : 15;
        await rt.body.look({ yaw, pitch });
        continue;
      }
      // Cruise above the highest ground ahead. Right after the start, climb nearly straight up until
      // clear of the hills around: a shallow climb once flew into a hillside at full speed.
      const cruise = Math.max(MIN_CRUISE, highestAhead(heights, self, goal, 96) + CLEARANCE);
      const nearHills = highestAhead(heights, self, goal, 32) + 12;
      const climb = self.y < cruise - 6;
      const pitch = lowHealth ? 15 : self.y < nearHills ? -70 : climb ? -35 : self.y > cruise + 20 ? 12 : -2;
      await rt.body.look({ yaw, pitch });
      if (!lowHealth && Date.now() - lastRocket > ROCKET_EVERY_MS && (climb || speed < 1.2)) {
        if (await holdRockets(rt)) {
          await rt.body.useItem();
          rockets++;
          lastRocket = Date.now();
        }
      }
    }
    if (self.inWater) {
      // Swim up and out; the job that called us can walk to the shore.
      await rt.body.setInput({ jump: true });
      await ctx.sleep(1500);
      await rt.body.setInput({ jump: false });
      ctx.log("came down in water");
    }
    return `flew to ${fmtPos(self)} (${Math.round(horizontal(self, target))}m from the target) with ${rockets} rocket${rockets === 1 ? "" : "s"}, health ${Math.round(self.health)}`;
  } finally {
    await rt.body.stopMoving().catch(() => {});
    if (swappedSlot !== undefined) {
      // The chestplate went into the elytra's slot: swap them back.
      await rt.body.swapSlots(swappedSlot, CHEST_SLOT).catch(() => {});
    }
  }
}
