/**
 * Macro skills run as background jobs: long-distance travel, frontier exploration, block collection
 * and recipe-book crafting. Each one loops over bridge primitives with its own feedback checks, so
 * the model issues one call instead of dozens of move/poll/verify round-trips.
 */
import { BridgeError } from "../bridge.js";
import type { BlockProbe, ContainerState, NavMoves, NearbyEntity, Recipe, SelfState } from "./body.js";
import {
  canStand,
  compare,
  compilePlan,
  formatState,
  formatVerify,
  isAttachable,
  isPartner,
  itemFor,
  keyOf,
  materials,
  reachability,
  verifyRegion,
  type Cell,
  type Compiled,
  type Plan,
  type Probe,
  type VerifyReport,
} from "./build.js";
import {
  distance,
  fmtDistance,
  fmtItems,
  fmtPos,
  fullId,
  horizontalDistance,
  shortId,
  type Located,
  type Pos,
} from "./format.js";
import { JobFailure, type JobContext } from "./jobs.js";
import type { Memory } from "./memory.js";
import { poiTitle } from "./observe.js";
import { collectRecipes, formatPlan, plan, type PlanStep } from "./planner.js";
import type { AgentRuntime } from "./runtime.js";
import { climbOut } from "./mining.js";
import { Guard, readyTools, vitals, waitFor } from "./survival.js";
import { chunkOf } from "./worldmap.js";

/** Eye height of a standing player and vanilla survival block reach. */
const EYE = 1.62;
export const REACH = 4.5;
/** Horizontal length of one navigation segment; the A* walker has a bounded node budget. */
const SEGMENT = 40;

export const eyeOf = (s: Pos): Pos => ({ x: s.x, y: s.y + EYE, z: s.z });
export const centerOf = (b: Pos): Pos => ({ x: b.x + 0.5, y: b.y + 0.5, z: b.z + 0.5 });
const posKey = (p: Pos) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;

export function isNotFound(err: unknown): boolean {
  return err instanceof BridgeError && err.code === "not_found";
}

/**
 * Wait for the active navigation to end. Returns its final state, or `stuck` / `timeout`, or
 * `interrupted` when a fight made the bot leave its path: plan again from where it is now.
 */
export async function waitNavigation(rt: AgentRuntime, ctx: JobContext, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  const guard = new Guard(rt, ctx);
  let best = Infinity;
  let remaining = Infinity;
  let lastProgress = Date.now();
  for (;;) {
    await ctx.sleep(250);
    if ((await guard.check()) === "moved") return "interrupted";
    const st = await rt.body.navStatus();
    if (!st.active) return st.state;
    // A finished step is progress even on a detour; digging and pillaring are bounded by the walker itself.
    if ((st.remainingNodes !== undefined && st.remainingNodes < remaining) || st.move === "dig" || st.move === "pillar") {
      remaining = Math.min(remaining, st.remainingNodes ?? remaining);
      lastProgress = Date.now();
    }
    if (st.distance !== undefined) {
      if (st.distance < best - 0.3) {
        best = st.distance;
        lastProgress = Date.now();
      } else if (Date.now() - lastProgress > 8000) {
        await rt.body.navStop();
        return "stuck";
      }
    }
    if (Date.now() > deadline) {
      await rt.body.navStop();
      return "timeout";
    }
  }
}

// ----- travel -----------------------------------------------------------------------------------

interface Waypoint {
  pos: Pos;
  reach: number;
}

/**
 * Candidate next waypoints from `self` toward `target`: straight ahead first, then fanned out to
 * either side and shorter, so an obstacle or cliff in the direct line gets routed around.
 * Waypoints snap to the centre of a known chunk, whose measured surface height the walker can use.
 */
function waypoints(rt: AgentRuntime, world: string, self: SelfState, target: Pos, reach: number): Waypoint[] {
  const dx = target.x - self.x;
  const dz = target.z - self.z;
  const h = Math.hypot(dx, dz);
  const out: Waypoint[] = [];
  if (h <= SEGMENT) out.push({ pos: target, reach });
  if (h < 1) return out;
  const ux = dx / h;
  const uz = dz / h;
  const lengths = h <= SEGMENT ? [h * 0.6] : [SEGMENT, SEGMENT * 0.5];
  const seen = new Set(out.map((w) => posKey(w.pos)));
  for (const len of lengths) {
    for (const deg of [0, 35, -35, 70, -70]) {
      const a = (deg * Math.PI) / 180;
      const rx = ux * Math.cos(a) - uz * Math.sin(a);
      const rz = ux * Math.sin(a) + uz * Math.cos(a);
      const px = self.x + rx * len;
      const pz = self.z + rz * len;
      const { cx, cz } = chunkOf({ x: px, z: pz });
      const chunk = rt.map.get(world, self.dimension, cx, cz);
      let pos: Pos = { x: Math.floor(px), y: Math.floor(self.y), z: Math.floor(pz) };
      // Snap to the chunk centre at its measured surface — but only near the current height: from
      // a cave or a valley the surface far above is not a walkable goal.
      const snap = chunk?.y != null && Math.abs(chunk.y - self.y) <= 6;
      if (snap) {
        const centre = { x: cx * 16 + 8, y: chunk!.y!, z: cz * 16 + 8 };
        // Snapping must still make progress toward the target.
        if (horizontalDistance(centre, target) < h - 4) pos = centre;
      }
      const key = posKey(pos);
      if (seen.has(key) || horizontalDistance(pos, target) >= h - 2) continue;
      seen.add(key);
      out.push({ pos, reach: snap ? 4 : 6 });
    }
  }
  return out.slice(0, 10);
}

export interface TravelOptions extends NavMoves {
  reach?: number;
  sprint?: boolean;
  minHealth?: number;
}

/** The walker's move flags, all on unless the caller turned one off. */
function navMoves(opts: NavMoves): Required<NavMoves> {
  return { allowDig: opts.allowDig ?? true, allowPillar: opts.allowPillar ?? true, allowSwim: opts.allowSwim ?? true };
}

/** Why no route was found, naming the moves that were not allowed. */
function noRouteHint(moves: Required<NavMoves>): string {
  const off = [!moves.allowDig && "digging", !moves.allowSwim && "swimming", !moves.allowPillar && "pillaring"].filter(Boolean);
  return off.length > 0
    ? `${off.join(", ")} not allowed — allow ${off.length > 1 ? "them" : "it"}, pick another route or clear the way`
    : "even digging, swimming and pillaring (needs cobblestone/dirt in the hotbar) found no way — pick another route";
}

/** Walk to `target` in segments, re-planning around obstacles. */
/** Blocks around a remembered base (a memory tagged "base" or "home") where travel does not dig. */
const BASE_CARE = 24;
/** A target this many blocks higher, with no walking route, is reached by digging stairs up. */
const CLIMB_RISE = 8;
/** Most levels one staircase climbs before the walker tries again. */
const CLIMB_STEP = 48;

export async function travel(rt: AgentRuntime, ctx: JobContext, target: Pos & { dim?: string }, opts: TravelOptions = {}): Promise<string> {
  const reach = opts.reach ?? 2;
  const minHealth = opts.minHealth ?? 6;
  const world = await rt.world();
  const first = await rt.body.self();
  if (target.dim && target.dim !== first.dimension) {
    throw new JobFailure(`target is in ${target.dim} but you are in ${first.dimension}; use a portal first`);
  }
  let moves = navMoves(opts);
  // Around a base, walk through doors instead of through walls: no digging or pillaring there
  // unless the caller asked for it (a job once dug its way out of the house through a window).
  const baseNear = (p: Pos) =>
    rt.memory.inBox(world, first.dimension, p.x - BASE_CARE, p.x + BASE_CARE, p.z - BASE_CARE, p.z + BASE_CARE).find((m) => m.pos && (m.tags.includes("base") || m.tags.includes("home")));
  const base = baseNear(target) ?? baseNear(first);
  let careful = opts.allowDig === undefined && base !== undefined;
  if (careful) moves = { ...moves, allowDig: false, allowPillar: opts.allowPillar ?? false };
  // Near a base with no walking route: first pillar (out of a hole), then dig, but only far
  // enough from the base not to break into it; from there walk on carefully again.
  let carefulStage = 0;
  let failures = 0;
  let segments = 0;
  let climbs = 0;
  // Segments that "arrive" without getting any closer (a waypoint right below a target far
  // overhead) are no progress either.
  let best = Infinity;
  let stalls = 0;
  // Far below the target (a deep cave, a mine) the walker's segments find no way up: dig
  // stairs toward it instead, then walk on from the top.
  const climb = async (self: SelfState): Promise<boolean> => {
    if (!moves.allowDig || careful || target.y - self.y < CLIMB_RISE || climbs >= 6) return false;
    climbs++;
    const y = Math.min(Math.floor(target.y), Math.floor(self.y) + CLIMB_STEP);
    ctx.log(`no walking route up to level ${Math.floor(target.y)}: digging stairs up to ${y}`);
    try {
      ctx.log(await climbOut(rt, ctx, { y, toward: target, maxSeconds: 300 }));
      return true;
    } catch (err) {
      if (!(err instanceof JobFailure)) throw err;
      ctx.log(`stairs up failed: ${err.message}`);
      return false;
    }
  };
  for (let i = 0; i < 300; i++) {
    ctx.checkpoint();
    const self = await vitals(rt, ctx, minHealth);
    const left = distance(self, target);
    ctx.progress(`${fmtDistance(left)} to ${fmtPos(target)}`);
    if (left <= reach + 0.75) return `arrived near ${fmtPos(target)} after ${segments} segment${segments === 1 ? "" : "s"}`;

    let started: Waypoint | undefined;
    const candidates = waypoints(rt, world, self, target, reach);
    for (const wp of candidates) {
      try {
        // Digging through a segment takes longer than walking it.
        await rt.body.pathTo(wp.pos, { reachRadius: wp.reach, sprint: opts.sprint ?? false, timeoutSeconds: 90, ...moves });
        started = wp;
        break;
      } catch (err) {
        if (!isNotFound(err)) throw err;
      }
    }
    if (!started) {
      if (await climb(self)) {
        failures = 0;
        continue;
      }
      failures++;
      ctx.log(`no path from ${fmtPos(self)} (${candidates.length} waypoints tried)`);
      if (failures >= 3 && careful && carefulStage === 0 && opts.allowPillar !== false) {
        carefulStage = 1;
        moves = { ...moves, allowPillar: true };
        failures = 0;
        ctx.log("no way around near the base: pillaring allowed, still no digging");
        continue;
      }
      if (failures >= 3 && careful && carefulStage === 1 && base?.pos && opts.allowDig !== false) {
        carefulStage = 2;
        failures = 0;
        // Dig only to a spot outside the base, on our side of it, then walk in through the door.
        const bp = base.pos;
        const dx = self.x - bp.x;
        const dz = self.z - bp.z;
        const len = Math.hypot(dx, dz) || 1;
        const outside = { x: Math.round(bp.x + (dx / len) * 14), y: self.y, z: Math.round(bp.z + (dz / len) * 14) };
        if (distance(self, outside) > 4) {
          ctx.log(`no way around near the base: digging only up to ${fmtPos(outside)}, outside it`);
          await travel(rt, ctx, outside, { ...opts, reach: 3, allowDig: true, allowPillar: true });
        }
        continue;
      }
      if (failures >= 3) {
        throw new JobFailure(`no route toward ${fmtPos(target)} from ${fmtPos(self)}: ${noRouteHint(moves)}`);
      }
      await ctx.sleep(400);
      continue;
    }
    const end = await waitNavigation(rt, ctx, 95_000);
    segments++;
    const now = await rt.body.self();
    const gap = distance(now, target);
    if (gap < best - 1) {
      best = gap;
      stalls = 0;
    } else if (++stalls >= 3) {
      ctx.log(`${stalls} segments without getting closer (${fmtDistance(gap)} left)`);
      if (await climb(now)) {
        stalls = 0;
        best = Infinity;
        continue;
      }
      if (stalls >= 12) throw new JobFailure(`no progress toward ${fmtPos(target)}: stuck ${fmtDistance(gap)} away near ${fmtPos(now)}`);
    }
    if (end === "reached") {
      failures = 0;
    } else if (end !== "interrupted") {
      failures++;
      ctx.log(`segment toward ${fmtPos(started.pos)} ended: ${end}`);
      if (failures >= 2 && (await climb(await rt.body.self()))) {
        failures = 0;
        continue;
      }
      if (failures >= 4) throw new JobFailure(`navigation keeps failing near ${fmtPos(self)} (${end})`);
    }
    // Keep the map growing along the way so later waypoints know the terrain height.
    if (segments % 3 === 0) await rt.observe({ radius: 6 }).catch(() => undefined);
  }
  throw new JobFailure(`gave up after ${segments} segments`);
}

// ----- explore ----------------------------------------------------------------------------------

export interface ExploreOptions {
  legs?: number;
  radius?: number;
  minHealth?: number;
}

/** Repeatedly walk to the best frontier chunk, mapping and remembering what comes into view. */
export async function explore(rt: AgentRuntime, ctx: JobContext, opts: ExploreOptions = {}): Promise<string> {
  const legs = opts.legs ?? 4;
  const world = await rt.world();
  const places: Memory[] = [];
  const rare = new Map<string, number>();
  let newChunks = 0;
  let travelled = 0;
  const summary = (why: string) => {
    const lines = [`${why}: ${travelled} leg${travelled === 1 ? "" : "s"}, +${newChunks} chunks mapped`];
    if (places.length > 0) lines.push(`new places: ${places.slice(0, 15).map((m) => `#${m.id} ${m.title} @ ${m.pos ? fmtPos(m.pos) : "?"}`).join(" · ")}`);
    if (rare.size > 0) lines.push(`ores seen: ${fmtItems(Object.fromEntries(rare))}`);
    return lines.join("\n");
  };
  for (let leg = 0; leg < legs; leg++) {
    ctx.checkpoint();
    const { report, at } = await rt.observe({ radius: 8 });
    newChunks += report.newChunks;
    places.push(...report.added);
    for (const [id, n] of Object.entries(report.resources)) if (/_ore$|ancient_debris$/.test(id)) rare.set(id, Math.max(rare.get(id) ?? 0, n));

    const blockedKey = `explore.blocked.${at.dim}`;
    const blocked = new Set(rt.kv.get<string[]>(world, blockedKey) ?? []);
    const headingKey = `explore.heading.${at.dim}`;
    const heading = rt.kv.get<{ dx: number; dz: number }>(world, headingKey);
    const frontier = rt.map
      .frontier(world, at.dim, at, { radius: opts.radius ?? 48, ...(heading ? { heading } : {}) })
      .filter((f) => !blocked.has(`${f.cx},${f.cz}`));
    const next = frontier[0];
    if (!next) return summary(`nothing left to explore within ${opts.radius ?? 48} chunks`);
    rt.kv.set(world, headingKey, { dx: next.target.x - at.x, dz: next.target.z - at.z });
    ctx.progress(`leg ${leg + 1}/${legs} → ${fmtPos(next.target)} (frontier chunk ${next.cx},${next.cz})`);
    try {
      await travel(rt, ctx, next.target, { reach: 4, ...(opts.minHealth !== undefined ? { minHealth: opts.minHealth } : {}) });
      travelled++;
    } catch (err) {
      if (!(err instanceof JobFailure) || err.message.startsWith("stopped for safety")) throw err;
      blocked.add(`${next.cx},${next.cz}`);
      rt.kv.set(world, blockedKey, [...blocked].slice(-500));
      ctx.log(`frontier ${next.cx},${next.cz} unreachable: ${err.message}`);
    }
  }
  const { report } = await rt.observe({ radius: 8 });
  newChunks += report.newChunks;
  places.push(...report.added);
  return summary("done");
}

// ----- collect ----------------------------------------------------------------------------------

export interface CollectOptions {
  blocks: string[];
  count: number;
  radius?: number;
  maxSeconds?: number;
  minHealth?: number;
  /** Tunnel to buried blocks (and dig on the way to exposed ones). Default true. */
  dig?: boolean;
  /** Stack blocks to climb up to targets; default: the walker's own default. */
  pillar?: boolean;
  /** Only blocks at most this many levels above where the job started (and below, unless maxDrop says). */
  maxRise?: number;
  /** Only blocks at most this many levels below where the job started: 0 never mines under its own floor. */
  maxDrop?: number;
}

/**
 * Make a new tool of a kind from what the bag holds (iron, else stone, else wood: diamonds are
 * never spent on their own). Returns its id, or undefined when nothing could be made.
 */
export async function makeTool(rt: AgentRuntime, ctx: JobContext, kind: "pickaxe" | "axe" | "shovel" | "sword"): Promise<string | undefined> {
  for (const tier of ["iron", "stone", "wooden"]) {
    const id = `minecraft:${tier}_${kind}`;
    try {
      await craft(rt, ctx, { item: id, count: 1 });
      ctx.log(`made a new ${shortId(id)}`);
      await readyTools(rt);
      return id;
    } catch (err) {
      if (!(err instanceof JobFailure)) throw err;
    }
  }
  return undefined;
}

/** Nothing is mined this close to a remembered home or base, and the walker does not dig there. */
export const BASE_KEEP = 12;

/** Positions of the homes and bases remembered within `range` of `p`. */
export async function basesAround(rt: AgentRuntime, p: Pos & { dimension: string }, range: number): Promise<Pos[]> {
  const world = await rt.world();
  return rt.memory
    .inBox(world, p.dimension, p.x - range, p.x + range, p.z - range, p.z + range)
    .filter((m) => m.pos && (m.tags.includes("base") || m.tags.includes("home")))
    .map((m) => m.pos!);
}

/** Pick drops up when this many lie around, or before moving on farther than this. */
const DROPS_AT_ONCE = 5;
const DROPS_NEAR = 6;

/** Buried blocks are only tunnelled to when this close: a long tunnel is better planned by the model. */
const BURIED_RANGE = 16;

export function itemDelta(before: Record<string, number>, after: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [id, n] of Object.entries(after)) {
    const d = n - (before[id] ?? 0);
    if (d > 0) out[id] = d;
  }
  return out;
}

/** Find, reach and mine `count` blocks of the given types, picking up the drops. */
export async function collect(rt: AgentRuntime, ctx: JobContext, opts: CollectOptions): Promise<string> {
  const ids = opts.blocks.map(fullId);
  const radius = opts.radius ?? 48;
  const minHealth = opts.minHealth ?? 6;
  const dig = opts.dig ?? true;
  const deadline = Date.now() + (opts.maxSeconds ?? 300) * 1000;
  const before = await rt.body.itemCounts();
  await readyTools(rt);
  const skip = new Set<string>();
  let broken = 0;
  let misses = 0;
  const what = ids.map(shortId).join("/");
  // Drops are picked up a few at a time: stopping for each one takes longer than mining it.
  let lying: Pos[] = [];
  let carried = 0;
  const pickUp = async () => {
    if (lying.length === 0) return;
    const spots = lying;
    lying = [];
    if (!(await pickUpDrops(rt, ctx, spots, carried, { maxWalks: spots.length + 2, dig: dig && bases.length === 0 }))) {
      ctx.log(`the drop${spots.length === 1 ? "" : "s"} at ${fmtPos(spots[0]!)} ${spots.length === 1 ? "is" : "are"} still on the ground`);
    }
  };
  const done = async (prefix: string) => {
    await pickUp();
    const gained = itemDelta(before, await rt.body.itemCounts());
    return `${prefix}: broke ${broken}/${opts.count} ${what}; inventory +${fmtItems(gained) || "nothing"}`;
  };

  const guard = new Guard(rt, ctx);
  const mined: Pos[] = [];
  // The house is not a quarry: its floor and walls are made of what is often asked for.
  const start = await rt.body.self();
  const bases = await basesAround(rt, start, radius + BASE_KEEP);
  const inBase = (b: Pos) => bases.some((h) => horizontalDistance(b, h) <= BASE_KEEP && Math.abs(b.y - h.y) <= BASE_KEEP);
  let spared = 0;
  let walkedOut = 0;
  let madeTool = false;
  const level = Math.floor(start.y);
  const drop = opts.maxDrop ?? opts.maxRise;
  const withinLevels = (b: Pos) => (opts.maxRise === undefined || b.y - level <= opts.maxRise) && (drop === undefined || level - b.y <= drop);
  while (broken < opts.count) {
    ctx.checkpoint();
    if (Date.now() > deadline) throw new JobFailure(await done("time limit reached"));
    await guard.check();
    const self = await vitals(rt, ctx, minHealth);
    const eye = eyeOf(self);
    const { scan } = await rt.observe({ radius: Math.max(1, Math.ceil(radius / 16)), find: ids, findLimit: 64 });
    const found = (scan.found ?? []).filter((b) => !skip.has(posKey(b)) && distance(b, self) <= radius && withinLevels(b));
    const candidates = found.filter((b) => !inBase(b));
    if (found.length > candidates.length && spared === 0) {
      spared = found.length - candidates.length;
      ctx.log(`left ${spared} ${what} alone within ${BASE_KEEP}m of the base`);
    }
    const digHere = dig && !inBase(self);
    const byDistance = (a: Pos, b: Pos) => distance(centerOf(a), eye) - distance(centerOf(b), eye);
    const exposed = candidates.filter((b) => b.exposed !== false).sort(byDistance);
    // With nothing exposed left, tunnel to the nearest buried one, but only a short way.
    const buried = dig ? candidates.filter((b) => b.exposed === false && distance(b, self) <= BURIED_RANGE).sort(byDistance) : [];
    const block = exposed[0] ?? buried[0];
    const tunnel = !exposed[0] && block !== undefined;
    // Only the base's own blocks in sight (the scan reports the nearest): walk out of it and look again.
    if (!block && found.length > 0 && bases.length > 0 && walkedOut < 4) {
      const home = bases.sort((a, b) => horizontalDistance(a, self) - horizontalDistance(b, self))[0]!;
      const away = horizontalDistance(self, home);
      const turn = (walkedOut * Math.PI) / 2;
      const [dx, dz] = away > 2 ? [(self.x - home.x) / away, (self.z - home.z) / away] : [1, 0];
      const out = {
        x: Math.floor(home.x + (dx * Math.cos(turn) - dz * Math.sin(turn)) * (BASE_KEEP + 10)),
        y: Math.floor(self.y),
        z: Math.floor(home.z + (dx * Math.sin(turn) + dz * Math.cos(turn)) * (BASE_KEEP + 10)),
      };
      walkedOut++;
      ctx.log(`all the ${what} in sight is part of the base: walking out to ${fmtPos(out)}`);
      await travel(rt, ctx, out, { reach: 4 }).catch((err: unknown) => {
        if (!(err instanceof JobFailure)) throw err;
        ctx.log(`could not walk out: ${err.message}`);
      });
      continue;
    }
    if (!block) {
      const far = candidates[0];
      throw new JobFailure(
        far
          ? await done(
              `only buried ${what} left within ${radius}m (${candidates.length}, e.g. ${fmtPos(far)}), ` +
                (dig ? `none within ${BURIED_RANGE}m to tunnel to — travel_to closer first` : "and digging is off — dig toward it"),
            )
          : await done(`no ${what} within ${radius}m — explore, or recall where you saw some`),
      );
    }

    const [probe] = await rt.body.blocks([block], { tool: true });
    if (!probe || !probe.loaded || probe.air || !probe.id || !ids.includes(probe.id)) {
      skip.add(posKey(block));
      continue;
    }
    if (probe.canHarvest === false) {
      // The pickaxe broke on the way: make another one and look again.
      if (!madeTool && probe.requiresTool && (await makeTool(rt, ctx, "pickaxe"))) {
        madeTool = true;
        continue;
      }
      throw new JobFailure(await done(`${shortId(probe.id)} drops nothing without the right tool, and no hotbar item can harvest it`));
    }
    if (probe.bestSlot !== undefined && probe.bestSlot !== self.selectedSlot) await rt.body.selectHotbar(probe.bestSlot);

    const centre = centerOf(block);
    if (lying.length >= DROPS_AT_ONCE || lying.some((p) => distance(p, block) > DROPS_NEAR)) {
      await pickUp();
      continue; // the nearest block may be another one now
    }
    // A buried block is dug right up to, so the hole (and its drop) joins the tunnel.
    if (tunnel ? horizontalDistance(self, centre) > 1.6 || Math.abs(self.y - block.y) > 1.5 : distance(eye, centre) > REACH - 0.3) {
      ctx.progress(`${tunnel ? "tunnelling" : "walking"} to ${shortId(probe.id)} @ ${fmtPos(block)}`);
      try {
        await rt.body.pathTo(block, { reachRadius: tunnel ? 1.5 : 3.5, timeoutSeconds: tunnel ? 90 : 40, allowDig: digHere, ...(opts.pillar !== undefined ? { allowPillar: opts.pillar } : {}) });
        if ((await waitNavigation(rt, ctx, tunnel ? 95_000 : 45_000)) === "interrupted") continue;
      } catch (err) {
        if (!isNotFound(err)) throw err;
      }
      const now = eyeOf(await rt.body.self());
      if (distance(now, centre) > REACH - 0.2) {
        skip.add(posKey(block));
        if (++misses > 10) throw new JobFailure(await done("too many unreachable targets"));
        ctx.log(`could not get within reach of ${fmtPos(block)}`);
        continue;
      }
    }

    ctx.progress(`mining ${shortId(probe.id)} @ ${fmtPos(block)} (${broken}/${opts.count})`);
    if (lying.length === 0) carried = totalItems(await rt.body.itemCounts());
    await rt.body.lookAt(centre);
    await rt.body.breakBlock(block);
    const limitMs = Math.min(30_000, 3000 + (probe.hardness ?? 1) * 6000);
    let interrupted = false;
    const isGone = async () => {
      const [b] = await rt.body.blocks([block]);
      return !!b && (b.air === true || b.id !== probe.id);
    };
    const broke = await waitFor(ctx, async () => {
      interrupted = (await guard.check()) === "moved";
      return (await isGone()) || interrupted;
    }, limitMs, 75);
    // Driven off before it broke: come back for it.
    if (interrupted && !(await isGone())) continue;
    if (!broke) {
      await rt.body.stopBreaking().catch(() => undefined);
      skip.add(posKey(block));
      ctx.log(`${shortId(probe.id)} @ ${fmtPos(block)} did not break in ${Math.round(limitMs / 1000)}s`);
      if (++misses > 10) throw new JobFailure(await done("too many blocks would not break"));
      continue;
    }
    broken++;
    misses = 0;
    mined.push(block);
    ctx.log(`broke ${shortId(probe.id)} @ ${fmtPos(block)}`);
    lying.push({ x: block.x, y: block.y, z: block.z });
  }
  await pickUp();
  // Anything that bounced away or fell while other blocks were mined.
  await pickUpDrops(rt, ctx, mined, totalItems(await rt.body.itemCounts()), { maxWalks: 8, dig: dig && bases.length === 0 });
  return done("done");
}

/**
 * Walk onto dropped items lying near `spots` until the inventory grows. Items are located through
 * the client's entity list: a drop is never exactly where its block was (it falls, bounces), and
 * the pickup range around the player is barely more than a block. With `dig`, a drop that cannot
 * be walked to (the player stands in a hollow, say) is dug to.
 */
export async function pickUpDrops(
  rt: AgentRuntime,
  ctx: JobContext,
  spots: Pos[],
  carried: number,
  { maxWalks = 3, dig = false }: { maxWalks?: number; dig?: boolean } = {},
): Promise<boolean> {
  let got = false;
  const unreachable = new Set<string>();
  const nearSpots = (e: NearbyEntity) => spots.some((s) => horizontalDistance(e, centerOf(s)) <= 4 && Math.abs(e.y - s.y) <= 4);
  for (let walk = 0; walk < maxWalks; walk++) {
    ctx.checkpoint();
    let drop: NearbyEntity | undefined;
    // A fresh drop appears a tick or two after the block breaks.
    for (let look = 0; look < 3 && !drop; look++) {
      try {
        drop = (await rt.body.entities(16, ["item"])).find((e) => nearSpots(e) && !unreachable.has(e.uuid));
        if (drop) drop = await settled(rt, ctx, drop);
      } catch (err) {
        if (ctx.signal.aborted) throw err;
        return got; // perception unavailable (older mod)
      }
      if (!drop) await ctx.sleep(250);
    }
    // Gone, or it fell right onto the player.
    if (!drop) return got || totalItems(await rt.body.itemCounts()) > carried;
    const target = { x: Math.floor(drop.x), y: Math.floor(drop.y + 0.2), z: Math.floor(drop.z) };
    // A drop is a few blocks away: walk if there is any way, and never pillar.
    let walked = await walkToDrop(rt, ctx, target, false);
    if (!walked && dig) walked = await walkToDrop(rt, ctx, target, true);
    if (!walked) unreachable.add(drop.uuid);
    // Fresh drops cannot be picked up for 10 ticks; wait until the inventory actually grows.
    let grew = await waitFor(ctx, async () => totalItems(await rt.body.itemCounts()) > carried, walked ? 1500 : 500, 250);
    if (!grew && (await swimUpTo(rt, ctx, drop))) {
      unreachable.delete(drop.uuid);
      grew = await waitFor(ctx, async () => totalItems(await rt.body.itemCounts()) > carried, 1000, 250);
    }
    if (grew) {
      got = true;
      carried = totalItems(await rt.body.itemCounts());
    }
  }
  return got;
}

/**
 * A drop floating on the water above a player who walked the bottom: swim up to it. True when it
 * tried. Without this the player waited on the lake bed for things that float, and drowned.
 */
async function swimUpTo(rt: AgentRuntime, ctx: JobContext, drop: NearbyEntity): Promise<boolean> {
  const self = await rt.body.self();
  if (!self.inWater || drop.y < self.y + 1) return false;
  await rt.body.lookAt({ x: drop.x, y: drop.y, z: drop.z });
  await rt.body.setInput({ jump: true, forward: horizontalDistance(self, drop) > 0.8 });
  try {
    await waitFor(ctx, async () => {
      const s = await rt.body.self();
      return !s.inWater || s.y >= drop.y - 1 || horizontalDistance(s, drop) < 0.6;
    }, 6000, 200);
  } finally {
    await rt.body.setInput({ jump: false, forward: false });
  }
  return true;
}

/** The drop once it lies still: there is no path to an item in mid-air. Undefined when it is gone. */
async function settled(rt: AgentRuntime, ctx: JobContext, drop: NearbyEntity): Promise<NearbyEntity | undefined> {
  let last = drop;
  // Bounded: an item in flowing water never lies still.
  for (let look = 0; look < 12; look++) {
    await ctx.sleep(150);
    const now = (await rt.body.entities(16, ["item"])).find((e) => e.uuid === drop.uuid);
    if (!now) return undefined;
    if (distance(now, last) < 0.05) return now;
    last = now;
  }
  return last;
}

/** False when there is no path to the drop. */
async function walkToDrop(rt: AgentRuntime, ctx: JobContext, target: Pos, allowDig: boolean): Promise<boolean> {
  try {
    await rt.body.pathTo(target, { reachRadius: 0.5, timeoutSeconds: allowDig ? 20 : 10, allowDig, allowPillar: false });
    await waitNavigation(rt, ctx, allowDig ? 22_000 : 12_000);
    return true;
  } catch (err) {
    if (!isNotFound(err)) throw err;
    return false;
  }
}

export function totalItems(counts: Record<string, number>): number {
  return Object.values(counts).reduce((a, b) => a + b, 0);
}

// ----- containers -------------------------------------------------------------------------------

/** Item id → count over the container part of an open menu. */
export function containerItems(st: ContainerState): Record<string, number> {
  const items: Record<string, number> = {};
  for (const s of st.slots) items[s.id] = (items[s.id] ?? 0) + s.count;
  return items;
}

/** Remember (or refresh) what a container at `pos` holds. */
export function recordContainer(rt: AgentRuntime, world: string, pos: Located, blockId: string, st: ContainerState): Memory {
  const items = containerItems(st);
  const body = Object.keys(items).length > 0 ? fmtItems(items, 60) : "empty";
  const existing = rt.memory.findAt(world, pos, ["container", "place"]);
  const data = { ...(existing?.data ?? {}), poi: true, items, size: st.size };
  if (existing) {
    return rt.memory.update(world, existing.id, { body, data, fingerprint: blockId, status: "valid", observed: true })!;
  }
  return rt.memory.add(world, {
    kind: "container",
    title: poiTitle(blockId),
    body,
    tags: ["storage"],
    pos,
    data,
    fingerprint: blockId,
    importance: 0.6,
  });
}

/** Open the container block at `pos` and wait until its menu is open. */
export async function openContainerAt(rt: AgentRuntime, ctx: JobContext, pos: Pos): Promise<{ state: ContainerState; probe: BlockProbe }> {
  const [probe] = await rt.body.blocks([pos]);
  if (!probe?.loaded || !probe.id || probe.air) throw new JobFailure(`no block to open at ${fmtPos(pos)}`);
  const self = await rt.body.self();
  if (distance(eyeOf(self), centerOf(pos)) > REACH) {
    throw new JobFailure(`${shortId(probe.id)} at ${fmtPos(pos)} is out of reach (${fmtDistance(distance(self, pos))}); travel_to it first`);
  }
  const current = await rt.body.containerState();
  if (current.open) await rt.body.containerClose();
  await rt.body.lookAt(centerOf(pos));
  await rt.body.containerOpen(pos);
  let state = current;
  const opened = await waitFor(ctx, async () => {
    state = await rt.body.containerState();
    return state.open;
  }, 3000);
  if (!opened) throw new JobFailure(`${shortId(probe.id)} at ${fmtPos(pos)} did not open (blocked, locked or not a container)`);
  return { state, probe };
}

// ----- craft ------------------------------------------------------------------------------------

const isCraftingMenu = (st: ContainerState) => st.open && (st.type ?? "").endsWith("crafting");
const TABLE = "minecraft:crafting_table";

/** Is there a crafting table within 32 blocks, or one in the inventory to place? */
async function tableAvailable(rt: AgentRuntime): Promise<boolean> {
  if (((await rt.body.itemCounts())[TABLE] ?? 0) > 0) return true;
  const { scan, at } = await rt.observe({ radius: 2, find: [TABLE], findLimit: 4 });
  return (scan.found ?? []).some((b) => distance(b, at) <= 32);
}

/** Put `item` into the selected hotbar slot, moving it from the main inventory if needed. */
export async function holdItem(rt: AgentRuntime, item: string): Promise<void> {
  const inv = await rt.body.inventory();
  const inHotbar = inv.hotbar.find((s) => s.id === item);
  if (inHotbar) {
    await rt.body.selectHotbar(inHotbar.slot);
    return;
  }
  const inMain = inv.main.find((s) => s.id === item);
  if (!inMain) throw new JobFailure(`no ${shortId(item)} in inventory`);
  await rt.body.swapSlots(inMain.slot, inv.selectedSlot);
}

/** Place a block from the inventory on free ground next to the player. */
export async function placeNextToPlayer(rt: AgentRuntime, ctx: JobContext, item: string): Promise<Pos> {
  const self = await rt.body.self();
  const fx = Math.floor(self.x);
  const fy = Math.floor(self.y + 0.2); // farmland and paths are a little lower than a block
  const fz = Math.floor(self.z);
  const spots: Pos[] = [];
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1], [2, 0], [0, 2], [-2, 0], [0, -2]] as const) {
    spots.push({ x: fx + dx, y: fy, z: fz + dz }, { x: fx + dx, y: fy - 1, z: fz + dz });
  }
  const probes = await rt.body.blocks(spots);
  for (let i = 0; i < probes.length; i += 2) {
    const at = probes[i]!;
    const below = probes[i + 1]!;
    if (at.loaded && at.air && below.loaded && !below.air && below.id && !/water|lava/.test(below.id)) {
      await holdItem(rt, item);
      await rt.body.lookAt(centerOf(below));
      await rt.body.placeBlock(below, "up");
      const placed = await waitFor(ctx, async () => {
        const [b] = await rt.body.blocks([at]);
        return b?.id === item;
      }, 2000);
      if (placed) {
        ctx.log(`placed ${shortId(item)} at ${fmtPos(at)}`);
        return { x: at.x, y: at.y, z: at.z };
      }
    }
  }
  throw new JobFailure(`found no free spot next to you to place ${shortId(item)}`);
}

/** Make sure a crafting table menu is open, walking to (or placing) a table if needed. */
async function openCraftingTable(rt: AgentRuntime, ctx: JobContext): Promise<void> {
  const st = await rt.body.containerState();
  if (isCraftingMenu(st)) return;
  if (st.open) await rt.body.containerClose();
  const { scan, at } = await rt.observe({ radius: 2, find: [TABLE], findLimit: 8 });
  let table: Pos | undefined = (scan.found ?? []).sort((a, b) => distance(a, at) - distance(b, at))[0];
  if (!table || distance(table, at) > 32) {
    const counts = await rt.body.itemCounts();
    if (!counts[TABLE]) {
      throw new JobFailure("this recipe needs a crafting table: none within 32 blocks and none in the inventory (craft one from 4 planks)");
    }
    table = await placeNextToPlayer(rt, ctx, TABLE);
  }
  const self = await rt.body.self();
  if (distance(eyeOf(self), centerOf(table)) > REACH - 0.3) await travel(rt, ctx, table, { reach: 3 });
  const { state } = await openContainerAt(rt, ctx, table);
  if (!isCraftingMenu(state)) throw new JobFailure(`the block at ${fmtPos(table)} did not open a crafting menu`);
}

/** Move whatever is left in the crafting grid back into the inventory. */
async function clearGrid(rt: AgentRuntime): Promise<void> {
  const st = await rt.body.containerState();
  const gridSlots = isCraftingMenu(st) ? 9 : 4;
  for (const s of st.slots) {
    if (s.slot >= 1 && s.slot <= gridSlots) await rt.body.containerClick(s.slot, "quick_move");
  }
}

async function runCraftStep(rt: AgentRuntime, ctx: JobContext, step: PlanStep): Promise<void> {
  const id = step.output.id;
  let produced = 0;
  let stalls = 0;
  while (produced < step.output.count) {
    ctx.checkpoint();
    // One craft per placement: "place all" fills the grid with as much as the inventory allows,
    // which would eat ingredients that later steps of the plan still need.
    await rt.body.placeRecipe(step.recipe.ref, false);
    const ready = await waitFor(ctx, async () => {
      const st = await rt.body.containerState();
      return st.slots.some((s) => s.slot === 0 && s.id === id);
    }, 2500);
    const before = (await rt.body.itemCounts())[id] ?? 0;
    if (ready) {
      await rt.body.containerClick(0, "quick_move");
      await ctx.sleep(200);
    }
    const gained = ((await rt.body.itemCounts())[id] ?? 0) - before;
    if (gained > 0) {
      produced += gained;
      stalls = 0;
    } else if (++stalls >= 3) {
      await clearGrid(rt);
      throw new JobFailure(`could not craft ${shortId(id)}: the recipe book would not fill the grid (missing items, locked recipe, or full inventory)`);
    }
  }
  await clearGrid(rt);
  ctx.log(`crafted ${shortId(id)} ×${produced}`);
}

/** The step with its recipe unlocked; the server tells the client a moment after the items arrive. */
async function unlocked(rt: AgentRuntime, ctx: JobContext, step: PlanStep): Promise<PlanStep> {
  if (step.recipe.known) return step;
  const same = (r: Recipe) => r.known && r.type === step.recipe.type && JSON.stringify(r.ingredients) === JSON.stringify(step.recipe.ingredients);
  let recipe: Recipe | undefined;
  await waitFor(ctx, async () => {
    recipe = (await rt.body.recipes([step.output.id])).find(same);
    return recipe !== undefined;
  }, 3000, 300);
  if (!recipe) {
    throw new JobFailure(`the recipe for ${shortId(step.output.id)} is still locked: pick up one of its ingredients first, the recipe book cannot place it yet`);
  }
  return { ...step, recipe };
}

// ----- smelt ------------------------------------------------------------------------------------

/** Recipe type → the block that runs it and the time one item takes. Campfires are left to the model. */
const STATIONS: Record<string, { block: string; seconds: number }> = {
  smelting: { block: "minecraft:furnace", seconds: 10 },
  blasting: { block: "minecraft:blast_furnace", seconds: 5 },
  smoking: { block: "minecraft:smoker", seconds: 5 },
};
/** Furnace menus: input, fuel, result, then the player's main inventory and hotbar. */
const INPUT = 0;
const FUEL = 1;
const RESULT = 2;

/** How many items one piece burns for (at 10 s each), best fuel first. Wood comes last: it is worth more as wood. */
const FUELS: [RegExp, number][] = [
  [/:(coal|charcoal)$/, 8],
  [/:blaze_rod$/, 12],
  [/:dried_kelp_block$/, 20],
  [/:coal_block$/, 80],
  [/:(?!crimson_|warped_)\w+_planks$/, 1.5],
  [/:(?!crimson_|warped_)\w+_(log|wood)$/, 1.5],
  [/:stick$/, 0.5],
];

/** The fuel to burn for `items` pieces without touching what `keep` still needs. */
export function chooseFuel(have: Record<string, number>, keep: Record<string, number>, items: number): { id: string; count: number } | undefined {
  for (const [pattern, burns] of FUELS) {
    for (const [id, n] of Object.entries(have)) {
      const count = Math.ceil(items / burns);
      if (pattern.test(id) && n - (keep[id] ?? 0) >= count) return { id, count };
    }
  }
  return undefined;
}

/** Everything the given steps take in (over-estimated: their intermediates count too). */
function reserved(steps: PlanStep[]): Record<string, number> {
  const keep: Record<string, number> = {};
  for (const s of steps) for (const [id, n] of Object.entries(s.inputs)) keep[id] = (keep[id] ?? 0) + n;
  return keep;
}

/** Put exactly `count` of `item` from the inventory into a slot of the open furnace. */
async function loadSlot(rt: AgentRuntime, item: string, count: number, slot: number): Promise<void> {
  let left = count;
  while (left > 0) {
    const inv = await rt.body.inventory();
    const stack = [...inv.hotbar, ...inv.main].find((i) => i.id === item);
    if (!stack) throw new JobFailure(`ran out of ${shortId(item)} while loading the furnace`);
    const from = stack.slot < 9 ? 30 + stack.slot : 3 + stack.slot - 9;
    await rt.body.containerClick(from, "pickup");
    if (stack.count <= left) {
      await rt.body.containerClick(slot, "pickup");
    } else {
      for (let i = 0; i < left; i++) await rt.body.containerClick(slot, "pickup", 1);
      await rt.body.containerClick(from, "pickup");
    }
    left -= Math.min(stack.count, left);
  }
}

const inSlot = (st: ContainerState, slot: number) => st.slots.find((s) => s.slot === slot);

/** Walk up to the station and open it. */
async function openStation(rt: AgentRuntime, ctx: JobContext, at: Pos): Promise<ContainerState> {
  const self = await rt.body.self();
  if (distance(eyeOf(self), centerOf(at)) > REACH - 0.3) await travel(rt, ctx, at, { reach: 3 });
  return (await openContainerAt(rt, ctx, at)).state;
}

/** A free furnace (or smoker, blast furnace) nearby, else one placed from the inventory, left open. */
async function freeStation(rt: AgentRuntime, ctx: JobContext, block: string): Promise<Pos> {
  const { scan, at } = await rt.observe({ radius: 2, find: [block], findLimit: 8 });
  const near = (scan.found ?? []).filter((b) => distance(b, at) <= 32).sort((a, b) => distance(a, at) - distance(b, at));
  for (const spot of near.slice(0, 4)) {
    const st = await openStation(rt, ctx, spot);
    // Somebody else's batch stays where it is.
    if (!inSlot(st, INPUT) && !inSlot(st, RESULT)) return spot;
    await rt.body.containerClose();
  }
  if (!((await rt.body.itemCounts())[block] ?? 0)) {
    const busy = near.length > 0 ? `the ${near.length} within 32 blocks are in use` : "none within 32 blocks";
    throw new JobFailure(`this step needs a ${shortId(block)}: ${busy} and none in the inventory${block === "minecraft:furnace" ? " (craft one from 8 cobblestone)" : ""}`);
  }
  const placed = await placeNextToPlayer(rt, ctx, block);
  await openStation(rt, ctx, placed);
  return placed;
}

async function runSmeltStep(rt: AgentRuntime, ctx: JobContext, step: PlanStep, keep: Record<string, number>): Promise<void> {
  const { block, seconds } = STATIONS[step.recipe.type]!;
  const id = step.output.id;
  const guard = new Guard(rt, ctx);
  for (const [input, total] of Object.entries(step.inputs)) {
    for (let done = 0; done < total; ) {
      const batch = Math.min(64, total - done);
      const fuel = chooseFuel(await rt.body.itemCounts(), { ...keep, [input]: (keep[input] ?? 0) + total - done }, batch);
      if (!fuel) throw new JobFailure(`no fuel to spare for ${batch} ${shortId(input)}: get ${Math.ceil(batch / 8)} coal or charcoal`);
      const station = await freeStation(rt, ctx, block);
      await loadSlot(rt, fuel.id, fuel.count, FUEL);
      await loadSlot(rt, input, batch, INPUT);
      ctx.log(`put ${batch} ${shortId(input)} and ${fuel.count} ${shortId(fuel.id)} into the ${shortId(block)} @ ${fmtPos(station)}`);

      let taken = 0;
      let stalls = 0;
      while (taken < batch) {
        // Wait beside it with the menu closed, so the reflexes can act.
        await rt.body.containerClose();
        const until = Date.now() + (batch - taken) * seconds * 1000 + 1000;
        while (Date.now() < until) {
          ctx.progress(`smelting ${shortId(id)}: ${done + taken}/${total}, about ${Math.ceil((until - Date.now()) / 1000)} s left`);
          await ctx.sleep(Math.min(500, Math.max(50, until - Date.now())));
          await guard.check();
        }
        const st = await openStation(rt, ctx, station);
        const result = inSlot(st, RESULT);
        if (result) {
          await rt.body.containerClick(RESULT, "quick_move");
          taken += result.count / step.recipe.result.count;
          stalls = 0;
        } else if (++stalls >= 2) {
          if (inSlot(st, INPUT)) await rt.body.containerClick(INPUT, "quick_move");
          throw new JobFailure(`the ${shortId(block)} at ${fmtPos(station)} stopped after ${taken}/${batch} ${shortId(id)}`);
        }
      }
      await rt.body.containerClose();
      done += batch;
    }
  }
  ctx.log(`smelted ${shortId(id)} ×${step.output.count}`);
}

export interface CraftOptions {
  item: string;
  count: number;
}

/** Make `count` × `item`, including intermediate products: the recipe book for crafting, a furnace for smelting. */
export async function craft(rt: AgentRuntime, ctx: JobContext, opts: CraftOptions): Promise<string> {
  const item = fullId(opts.item);
  // Fresh recipes every run: collecting items unlocks recipes while the game is running.
  const cache = new Map<string, Recipe[]>();
  const fetch = (ids: string[]) => rt.body.recipes(ids);
  await collectRecipes(item, fetch, cache);
  const recipesFor = (id: string) => cache.get(id) ?? [];
  const inventory = await rt.body.itemCounts();
  let p = plan(item, opts.count, inventory, recipesFor, { knownOnly: true });
  if (p.locked.length > 0 && Object.keys(p.gather).length > 0) {
    // Making the first parts unlocks the rest (planks → sticks → tools): plan with every recipe, and
    // look again before each step.
    p = plan(item, opts.count, inventory, recipesFor);
  }
  let steps = p.steps;
  let shown = formatPlan(p);

  // A 3×3 recipe with no crafting table around: make one first from the same materials.
  if (Object.keys(p.gather).length === 0 && p.steps.some((s) => s.needsTable) && !(await tableAvailable(rt))) {
    await collectRecipes(TABLE, fetch, cache);
    const tablePlan = plan(TABLE, 1, inventory, recipesFor);
    const rest = { ...inventory };
    for (const [id, n] of Object.entries(tablePlan.uses)) rest[id] = (rest[id] ?? 0) - n;
    for (const [id, n] of Object.entries(tablePlan.leftovers)) rest[id] = (rest[id] ?? 0) + n;
    const after = plan(item, opts.count, rest, recipesFor);
    shown = `${formatPlan(tablePlan)}\n${formatPlan(after)}`;
    if (Object.keys(tablePlan.gather).length > 0 || Object.keys(after.gather).length > 0) {
      throw new JobFailure(`missing materials (a crafting table is needed too):\n${shown}`);
    }
    steps = [...tablePlan.steps, ...after.steps];
  }
  if (Object.keys(p.gather).length > 0) throw new JobFailure(`missing materials:\n${shown}`);
  const manual = steps.find((s) => s.kind === "other" || (s.kind === "smelt" && !STATIONS[s.recipe.type]));
  if (manual) {
    throw new JobFailure(`the plan needs a ${manual.kind} step for ${shortId(manual.output.id)}, which is not automated yet — do it by hand, then craft again:\n${shown}`);
  }
  if (steps.length === 0) return `already have ${opts.count}× ${shortId(item)}`;

  const st = await rt.body.containerState();
  if (st.open && !isCraftingMenu(st)) await rt.body.containerClose();
  let table = isCraftingMenu(st);
  try {
    for (const [i, step] of steps.entries()) {
      ctx.progress(`step ${i + 1}/${steps.length}: ${shortId(step.output.id)} ×${step.output.count}`);
      if (step.kind === "smelt") {
        if (table) await rt.body.containerClose();
        table = false;
        await runSmeltStep(rt, ctx, step, reserved(steps.slice(i + 1)));
        continue;
      }
      if (step.needsTable && !table) {
        await openCraftingTable(rt, ctx);
        table = true;
      }
      await runCraftStep(rt, ctx, await unlocked(rt, ctx, step));
    }
  } finally {
    if (table) await rt.body.containerClose().catch(() => undefined);
  }
  const now = (await rt.body.itemCounts())[item] ?? 0;
  return `crafted ${shortId(item)} in ${steps.length} step${steps.length === 1 ? "" : "s"}; you now have ${now}`;
}

// ----- build ------------------------------------------------------------------------------------

/** Most positions one verify probes for walking (cells beyond it are checked, walking is not). */
const VERIFY_VOLUME = 40_000;
const PROBE_BATCH = 512;

async function probeAll(rt: AgentRuntime, positions: Pos[]): Promise<Map<string, Probe>> {
  const out = new Map<string, Probe>();
  for (let i = 0; i < positions.length; i += PROBE_BATCH) {
    for (const b of await rt.body.blocks(positions.slice(i, i + PROBE_BATCH))) out.set(posKey(b), b);
  }
  return out;
}

function box(from: Pos, to: Pos): Pos[] {
  const out: Pos[] = [];
  for (let y = from.y; y <= to.y; y++) for (let x = from.x; x <= to.x; x++) for (let z = from.z; z <= to.z; z++) out.push({ x, y, z });
  return out;
}

/** Compare the plan with the world: every cell, and whether the spots can be walked to. */
export async function verifyPlan(rt: AgentRuntime, plan: Plan, compiled?: Compiled): Promise<{ report: VerifyReport; text: string }> {
  const c = compiled ?? compilePlan(plan);
  const self = await rt.body.self();
  if (self.dimension !== plan.dim) throw new JobFailure(`the plan is in ${plan.dim}, you are in ${self.dimension}`);
  const region = verifyRegion(c);
  const walkable = c.spots.length >= 2 && region.volume <= VERIFY_VOLUME;
  const probes = await probeAll(rt, walkable ? box(region.from, region.to) : c.cells);
  const probe = (p: Pos) => probes.get(posKey(p));
  const { ok, mismatches } = compare(c, probe);
  const report: VerifyReport = {
    checked: c.cells.length,
    ok,
    mismatches,
    reach: walkable ? reachability(c, probe) : [],
    ...(c.spots.length >= 2 && !walkable ? { reachNote: `walking not checked: the area is ${region.volume} positions (limit ${VERIFY_VOLUME})` } : {}),
  };
  return { report, text: formatVerify(plan.name, c, report) };
}

export interface BuildOptions {
  /** place: like a player, from the inventory; set: server-side writes (creative / enableWorldWrite). */
  method?: "place" | "set";
  maxSeconds?: number;
  minHealth?: number;
}

/** Blocks the walker pillars with (the same list as in the mod). */
const PILLAR_BLOCKS = /:(cobblestone|cobbled_deepslate|dirt|netherrack|andesite|diorite|granite|tuff|blackstone)$/;
/** A higher pillar than this is a job for a ladder in the plan. */
const MAX_PILLAR = 24;

/** The one pillar the builder stands on at a time; it is taken down again before walking elsewhere. */
class Scaffold {
  /** Column and the height of the ground beside it, while standing on it. */
  private column?: { x: number; z: number; base: number };

  constructor(
    private readonly rt: AgentRuntime,
    private readonly ctx: JobContext,
    private readonly plan: Compiled,
    /** Pillar blocks the plan itself still needs. */
    private readonly reserved: () => number,
  ) {}

  /** Go up next to `target`, on blocks outside the plan. */
  async climb(target: Pos): Promise<boolean> {
    const { rt, plan } = this;
    const { hotbar } = await rt.body.inventory();
    const spare = hotbar.filter((i) => PILLAR_BLOCKS.test(i.id)).reduce((n, i) => n + i.count, 0) - this.reserved();
    if (spare < 1) return false;
    const self = await rt.body.self();
    const cells = await probeAll(rt, box({ x: target.x - 3, y: target.y - MAX_PILLAR, z: target.z - 3 }, { x: target.x + 3, y: target.y + 3, z: target.z + 3 }));
    const at = (x: number, y: number, z: number) => cells.get(posKey({ x, y, z }));
    const options: { x: number; z: number; base: number; top: number }[] = [];
    for (let x = target.x - 3; x <= target.x + 3; x++) {
      for (let z = target.z - 3; z <= target.z + 3; z++) {
        if (x === target.x && z === target.z) continue;
        // The lowest place for the feet from which the target is in reach.
        const top = [-3, -2, -1, 0, 1].map((dy) => target.y + dy).find((y) => distance(eyeOf({ x: x + 0.5, y, z: z + 0.5 }), centerOf(target)) <= REACH - 0.6);
        if (top === undefined) continue;
        const clear = (y: number) => at(x, y, z)?.air === true && !plan.byKey.get(keyOf({ x, y, z }))?.want;
        if (!clear(top) || !clear(top + 1)) continue;
        let base = top;
        while (top - base < MAX_PILLAR && clear(base - 1)) base--;
        const ground = at(x, base - 1, z);
        if (!ground || ground.air || (ground.height ?? 0) < 0.8 || base === top || top - base > spare) continue;
        options.push({ x, z, base, top });
      }
    }
    options.sort((a, b) => a.top - a.base - (b.top - b.base) || distance({ x: a.x, y: a.base, z: a.z }, self) - distance({ x: b.x, y: b.base, z: b.z }, self));
    for (const o of options.slice(0, 6)) {
      if (!(await this.walk({ x: o.x, y: o.base, z: o.z }, false))) continue;
      this.column = { x: o.x, z: o.z, base: o.base };
      if (await this.walk({ x: o.x, y: o.top, z: o.z }, true)) return true;
      await this.down();
    }
    return false;
  }

  private async walk(to: Pos, allowPillar: boolean): Promise<boolean> {
    try {
      await this.rt.body.pathTo(to, { reachRadius: 0.4, timeoutSeconds: 60, allowDig: false, allowPillar });
    } catch (err) {
      if (isNotFound(err)) return false;
      throw err;
    }
    await waitNavigation(this.rt, this.ctx, 65_000);
    const s = await this.rt.body.self();
    return Math.floor(s.x) === to.x && Math.floor(s.z) === to.z && Math.abs(s.y - to.y) < 0.6;
  }

  /** Dig the pillar away under the feet, back to the ground. */
  async down(): Promise<void> {
    const column = this.column;
    if (!column) return;
    this.column = undefined;
    const { rt, ctx } = this;
    for (let i = 0; i <= MAX_PILLAR; i++) {
      ctx.checkpoint();
      const s = await rt.body.self();
      if (Math.floor(s.x) !== column.x || Math.floor(s.z) !== column.z) return; // off it already
      const under = { x: column.x, y: Math.floor(s.y + 0.2) - 1, z: column.z };
      if (under.y < column.base) return;
      const [b] = await rt.body.blocks([under], { tool: true });
      if (!b || b.air || !PILLAR_BLOCKS.test(b.id ?? "")) return;
      if (b.bestSlot !== undefined && b.bestSlot !== s.selectedSlot) await rt.body.selectHotbar(b.bestSlot);
      await rt.body.lookAt(centerOf(under));
      await rt.body.breakBlock(under);
      const fell = await waitFor(ctx, async () => (await rt.body.self()).y <= under.y + 0.3, 9000, 80);
      if (!fell) {
        ctx.log(`left a scaffold pillar @ ${fmtPos(under)}`);
        return;
      }
    }
  }
}

/** Stand where `target` is within reach, and not inside it; on a scaffold pillar when there is no other way. */
async function reachFor(rt: AgentRuntime, ctx: JobContext, target: Pos, plan: Compiled, scaffold: Scaffold, force = false): Promise<boolean> {
  const centre = centerOf(target);
  let self = await rt.body.self();
  const inside = Math.floor(self.x) === target.x && Math.floor(self.z) === target.z && (Math.floor(self.y) === target.y || Math.floor(self.y) + 1 === target.y);
  if (!force && !inside && distance(eyeOf(self), centre) <= REACH - 0.5) return true;
  await scaffold.down();
  self = await rt.body.self();
  // A free spot to stand near the target that is not going to be a block of the plan.
  // Feet from 3 below the target (with the floor under them) to 2 above it (with head room).
  const around = await probeAll(rt, box({ x: target.x - 4, y: target.y - 4, z: target.z - 4 }, { x: target.x + 4, y: target.y + 3, z: target.z + 4 }));
  const probe = (p: Pos) => around.get(posKey(p));
  const spots: Pos[] = [];
  for (const p of around.values()) {
    if (!canStand(probe, p)) continue;
    if (plan.byKey.get(keyOf(p))?.want || plan.byKey.get(keyOf({ x: p.x, y: p.y + 1, z: p.z }))?.want) continue;
    if (p.x === target.x && p.z === target.z && (p.y === target.y || p.y + 1 === target.y)) continue;
    const d = distance(eyeOf({ x: p.x + 0.5, y: p.y, z: p.z + 0.5 }), centre);
    if (d <= REACH - 0.6 && p.y <= target.y + 2) spots.push(p);
  }
  spots.sort((a, b) => distance(a, self) - distance(b, self));
  for (const spot of spots.slice(0, 6)) {
    try {
      // No digging or pillaring: either would break or fill cells of the plan on the way.
      await rt.body.pathTo(spot, { reachRadius: 0.6, timeoutSeconds: 25, allowDig: false, allowPillar: false });
    } catch (err) {
      if (isNotFound(err)) continue;
      throw err;
    }
    if ((await waitNavigation(rt, ctx, 30_000)) === "reached") return true;
  }
  if (await scaffold.climb(target)) return true;
  ctx.log(`no place to stand within reach of ${fmtPos(target)}`);
  return false;
}

/** Mine one block like a player (best hotbar tool), waiting until it is gone. */
async function mineAt(rt: AgentRuntime, ctx: JobContext, pos: Pos, plan: Compiled, scaffold: Scaffold): Promise<boolean> {
  const [probe] = await rt.body.blocks([pos], { tool: true });
  if (!probe || !probe.loaded || probe.air) return true;
  if (!(await reachFor(rt, ctx, pos, plan, scaffold))) return false;
  const self = await rt.body.self();
  if (probe.bestSlot !== undefined && probe.bestSlot !== self.selectedSlot) await rt.body.selectHotbar(probe.bestSlot);
  await rt.body.lookAt(centerOf(pos));
  await rt.body.breakBlock(pos);
  const limitMs = Math.min(30_000, 3000 + (probe.hardness ?? 1) * 6000);
  const gone = await waitFor(ctx, async () => {
    const [b] = await rt.body.blocks([pos]);
    return !!b && (b.air === true || b.id !== probe.id);
  }, limitMs);
  if (!gone) await rt.body.stopBreaking().catch(() => undefined);
  return gone;
}

/** Outcome of {@link placeCell} for a cell to try again after the others. */
const RETRY = "retry";

/** Place one plan cell; "" when it is placed as planned, RETRY, or why it failed. */
async function placeCell(rt: AgentRuntime, ctx: JobContext, plan: Plan, c: Compiled, cell: Cell, method: "place" | "set", scaffold: Scaffold): Promise<string> {
  const state = formatState(cell.want!);
  if (method === "set") {
    const r = await rt.body.setBlock(cell, state, plan.dim);
    return r.success ? "" : (r.output?.join(" ") ?? "command failed");
  }
  const item = itemFor(cell.want!.id);
  if (!item) return "no item places it";
  let outcome = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!(await reachFor(rt, ctx, cell, c, scaffold, attempt > 0))) return RETRY;
    await holdItem(rt, item);
    const r = await rt.body.placeAt(cell, state);
    if (r.result === "NO_SUPPORT") return RETRY; // standing elsewhere does not help
    if (r.placed === false || r.placed === undefined) {
      outcome = `${r.result}${r.reachable?.length ? ` (from here: ${r.reachable.slice(0, 3).map(shortId).join(", ")})` : ""}`;
      continue; // another standing spot may allow it
    }
    return r.matches === false ? `placed as ${shortId(r.serverState ?? "?")}` : "";
  }
  return outcome;
}

/** Build (or repair) a plan: clear what is in the way, then place the blocks bottom-up, then verify. */
export async function buildStructure(rt: AgentRuntime, ctx: JobContext, plan: Plan, opts: BuildOptions = {}): Promise<string> {
  const method = opts.method ?? "place";
  const deadline = Date.now() + (opts.maxSeconds ?? 900) * 1000;
  const c = compilePlan(plan);
  const self = await vitals(rt, ctx, opts.minHealth ?? 6);
  if (self.dimension !== plan.dim) throw new JobFailure(`the plan is in ${plan.dim}, you are in ${self.dimension}`);

  const probes = await probeAll(rt, c.cells);
  const { mismatches } = compare(c, (p) => probes.get(posKey(p)));
  const unloaded = mismatches.filter((m) => m.kind === "unloaded");
  if (unloaded.length) throw new JobFailure(`${unloaded.length} plan cells are not loaded (e.g. ${fmtPos(unloaded[0]!.cell)}); walk closer first`);
  const clear = mismatches.filter((m) => m.kind !== "missing").map((m) => m.cell);
  // A player's click places both halves of a door or bed; a server write places only the one named.
  const place = mismatches.filter((m) => m.kind !== "obstructed" && (method === "set" || !isPartner(m.cell.want!))).map((m) => m.cell);

  if (method === "place") {
    const need = materials({ ...c, cells: place });
    const have = await rt.body.itemCounts();
    const short = Object.fromEntries(Object.entries(need).filter(([id, n]) => (have[id] ?? 0) < n).map(([id, n]) => [id, n - (have[id] ?? 0)]));
    if (Object.keys(short).length) {
      throw new JobFailure(`missing materials: ${fmtItems(short, 40)}${self.gameMode === "creative" ? " (in creative, method set writes blocks without items)" : ""}`);
    }
  }

  const failures: string[] = [];
  let broke = 0;
  let placed = 0;
  const step = (what: string) => {
    ctx.checkpoint();
    if (Date.now() > deadline) throw new JobFailure(`time limit reached (${what}); placed ${placed}, cleared ${broke}`);
  };
  const guard = new Guard(rt, ctx);
  let queue: Cell[] = place;
  const scaffold = new Scaffold(rt, ctx, c, () => {
    const need = materials({ ...c, cells: queue });
    return Object.entries(need).reduce((n, [id, count]) => n + (PILLAR_BLOCKS.test(id) ? count : 0), 0);
  });

  // Clear from the top down: obstructions, wrong blocks and blocks that face the wrong way.
  const byHeight = (a: Cell, b: Cell) => b.y - a.y || distance(a, self) - distance(b, self);
  for (const cell of [...clear].sort(byHeight)) {
    step("clearing");
    await guard.check();
    ctx.progress(`clearing ${fmtPos(cell)} (${broke}/${clear.length})`);
    if (method === "set") {
      const r = await rt.body.setBlock(cell, "minecraft:air", plan.dim);
      if (r.success || r.state === "minecraft:air") broke++;
      else failures.push(`${fmtPos(cell)}: could not clear (${r.output?.join(" ") ?? "command failed"})`);
    } else if (await mineAt(rt, ctx, cell, c, scaffold)) {
      broke++;
    } else {
      failures.push(`${fmtPos(cell)}: could not break it`);
    }
  }

  // Solid blocks bottom-up, then what hangs on or stands on them. A block with nothing to place it
  // against yet (or no spot to reach it from) is retried after the others, which may give it one: a
  // roof is closed from its edges inward.
  const order = [...place].sort((a, b) => Number(isAttachable(a.want!)) - Number(isAttachable(b.want!)) || a.y - b.y || distance(a, self) - distance(b, self));
  queue = order;
  for (let pass = 0; queue.length > 0; pass++) {
    const later: Cell[] = [];
    for (const cell of queue) {
      step("placing");
      await guard.check();
      await vitals(rt, ctx, opts.minHealth ?? 6);
      ctx.progress(`placing ${shortId(formatState(cell.want!))} @ ${fmtPos(cell)} (${placed}/${order.length})`);
      const outcome = await placeCell(rt, ctx, plan, c, cell, method, scaffold);
      if (outcome === "") placed++;
      else if (outcome === RETRY) later.push(cell);
      else failures.push(`${fmtPos(cell)} ${shortId(formatState(cell.want!))}: ${outcome}`);
    }
    if (later.length === queue.length || pass === 3) {
      failures.push(...later.map((cell) => `${fmtPos(cell)} ${shortId(formatState(cell.want!))}: nothing to place it against, or no spot to reach it from`));
      break;
    }
    queue = later;
  }

  await scaffold.down();
  const { text } = await verifyPlan(rt, plan, c);
  const head = `${method === "set" ? "wrote" : "placed"} ${placed}/${order.length} · cleared ${broke}/${clear.length}`;
  const failed = failures.length ? [`failed (${failures.length}): ${failures.slice(0, 12).join(" · ")}${failures.length > 12 ? ` +${failures.length - 12} more` : ""}`] : [];
  return [head, ...failed, text].join("\n");
}
