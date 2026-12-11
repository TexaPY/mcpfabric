/** Jobs about living in the world rather than changing it: fighting, following, sleeping, getting dressed. */
import type { InvItem, NearbyEntity } from "./body.js";
import { distance, fmtDistance, fmtItems, fmtPos, fullId, shortId, type Pos } from "./format.js";
import { JobFailure, type JobContext } from "./jobs.js";
import type { AgentRuntime } from "./runtime.js";
import { centerOf, explore, eyeOf, isNotFound, itemDelta, pickUpDrops, placeNextToPlayer, REACH, totalItems, travel } from "./skills.js";
import { bestWeapon, clearBehind, Guard, MELEE, NEUTRAL, readyTools, vitals, waitFor } from "./survival.js";

const floorPos = (p: Pos): Pos => ({ x: Math.floor(p.x), y: Math.floor(p.y + 0.2), z: Math.floor(p.z) });

// ----- fight ------------------------------------------------------------------------------------

export interface FightOptions {
  /** Entity types; empty = whatever is hostile. */
  targets?: string[];
  count?: number;
  radius?: number;
  maxSeconds?: number;
  minHealth?: number;
  /** How many times to walk on and look again when none of the named targets are around. */
  search?: number;
}

/** Hunt mobs: pick the best weapon, chase, hit at full strength, collect the drops. Never players. */
export async function fight(rt: AgentRuntime, ctx: JobContext, opts: FightOptions = {}): Promise<string> {
  const types = (opts.targets ?? []).map(fullId);
  if (types.includes("minecraft:player")) throw new JobFailure("this job does not attack players");
  const radius = opts.radius ?? 16;
  const count = opts.count ?? Infinity;
  const minHealth = opts.minHealth ?? 8;
  const deadline = Date.now() + (opts.maxSeconds ?? 120) * 1000;
  const what = types.length > 0 ? types.map(shortId).join("/") : "hostile mobs";
  const before = await rt.body.itemCounts();
  const skip = new Set<string>();
  const killed: Record<string, number> = {};
  let searches = 0;
  const total = () => Object.values(killed).reduce((a, b) => a + b, 0);
  const summary = async (why: string) =>
    `${why}: killed ${fmtItems(killed) || "nothing"}; inventory +${fmtItems(itemDelta(before, await rt.body.itemCounts())) || "nothing"}`;

  await equipBest(rt, ctx);
  await readyTools(rt);
  // Keep the weapon in hand: taking it out again for each hit costs its strength.
  const weapon = bestWeapon(await rt.body.inventory());
  if (weapon) await rt.body.selectHotbar(weapon.slot);
  while (total() < count) {
    ctx.checkpoint();
    if (Date.now() > deadline) return summary("time limit reached");
    await vitals(rt, ctx, minHealth);
    const around = await rt.body.entities(radius, types.length > 0 ? ["hostile", "passive"] : ["hostile"]);
    const target = around.find((e) => !skip.has(e.uuid) && (types.length === 0 || types.includes(e.type)));
    if (!target && types.length > 0 && searches < (opts.search ?? 0)) {
      ctx.progress(`looking for ${what} (${++searches}/${opts.search})`);
      await explore(rt, ctx, { legs: 1 });
      continue;
    }
    if (!target) {
      if (total() > 0) return summary(`no more ${what} within ${radius}m`);
      throw new JobFailure(`no ${what} ${skip.size > 0 ? "in reach" : "around"} within ${radius}m`);
    }
    const carried = totalItems(await rt.body.itemCounts());
    const fell = await chase(rt, ctx, target, deadline, minHealth);
    if (!fell) {
      skip.add(target.uuid);
      continue;
    }
    const id = shortId(target.type);
    killed[id] = (killed[id] ?? 0) + 1;
    ctx.log(`killed ${id} @ ${fmtPos(fell)}`);
    // The body falls over for a second before it drops anything.
    await ctx.sleep(1000);
    await pickUpDrops(rt, ctx, [floorPos(fell)], carried);
  }
  return summary("done");
}

/** Chase one mob until it is dead. Returns where it fell, or undefined when it got away. */
async function chase(rt: AgentRuntime, ctx: JobContext, target: NearbyEntity, deadline: number, minHealth: number): Promise<Pos | undefined> {
  const guard = new Guard(rt, ctx);
  const name = shortId(target.type);
  const creeper = /:creeper$/.test(target.type);
  let last: Pos = target;
  let goal: Pos | undefined;
  let lost = 0;
  let noPath = 0;
  let backing = false;
  let lastHit = 0;
  while (Date.now() < deadline) {
    ctx.checkpoint();
    const now = (await rt.body.entities(40, ["hostile", "passive"])).find((e) => e.uuid === target.uuid);
    if (!now) {
      // Dead when it vanished right after a hit; otherwise it left, or burned in the sun.
      if (Date.now() - lastHit < 1500) return last;
      if (++lost >= 5) {
        ctx.log(`the ${name} is gone, last seen @ ${fmtPos(last)}`);
        return undefined;
      }
      await ctx.sleep(200);
      continue;
    }
    lost = 0;
    last = { x: now.x, y: now.y, z: now.z };
    ctx.progress(`fighting ${name} (${now.health?.toFixed(0) ?? "?"} hp, ${fmtDistance(now.distance)})`);
    // Creepers are the guard's, wherever they come from: its hits count when the target is one.
    const close = await rt.body.entities(8, ["hostile"]);
    if (await guard.avoidCreeper(close)) {
      goal = undefined;
      if (creeper) lastHit = Date.now();
      continue;
    }
    // Whoever is nearest and hostile goes first: it hits back.
    const victim = close.find((e) => e.distance <= MELEE && !NEUTRAL.test(e.type)) ?? (now.distance <= MELEE ? now : undefined);
    if (victim && !creeper) {
      if (guard.ready && (await guard.strike(victim)) && victim.uuid === now.uuid) lastHit = Date.now();
      const self = await rt.body.self();
      if (self.health <= minHealth) {
        await rt.body.stopMoving();
        return undefined; // the caller checks, eats or gives up
      }
      // Hit and step back: our reach is longer than theirs.
      const tooClose = victim.kind === "hostile" && victim.distance < 2.6;
      if (tooClose && (await clearBehind(rt, self, victim))) await rt.body.setInput({ back: true });
      else await rt.body.stopMoving();
      backing = tooClose;
      goal = undefined;
      await ctx.sleep(60);
      continue;
    }
    if (backing) await rt.body.stopMoving();
    backing = false;
    if (!goal || distance(goal, now) > 1.5 || !(await rt.body.navStatus()).active) {
      try {
        await rt.body.pathTo(floorPos(now), { reachRadius: creeper ? 4 : 1.5, sprint: now.distance > 6, timeoutSeconds: 15, allowDig: false, allowPillar: false });
        goal = last;
        noPath = 0;
      } catch (err) {
        if (!isNotFound(err)) throw err;
        // It may be in mid-air or behind a wall for a moment.
        if (++noPath >= 8) {
          ctx.log(`no way to the ${name} @ ${fmtPos(now)}`);
          return undefined;
        }
      }
    }
    await ctx.sleep(250);
  }
  return undefined;
}

// ----- follow -----------------------------------------------------------------------------------

export interface FollowOptions {
  /** Entity type to follow: the nearest one. */
  target?: string;
  /** Only the player with this name. */
  name?: string;
  /** How close to stay. */
  keep?: number;
  seconds?: number;
  minHealth?: number;
}

/** Stay near a player (or another entity) while it moves about, defending and feeding itself. */
export async function follow(rt: AgentRuntime, ctx: JobContext, opts: FollowOptions = {}): Promise<string> {
  const type = fullId(opts.target ?? "player");
  const name = opts.name ?? shortId(type);
  const keep = opts.keep ?? 3;
  const until = Date.now() + (opts.seconds ?? 300) * 1000;
  const kinds: NearbyEntity["kind"][] = type === "minecraft:player" ? ["player"] : ["passive", "hostile"];
  const first = (await rt.body.entities(48, kinds)).find((e) => e.type === type && (opts.name === undefined || e.name === opts.name));
  if (!first) throw new JobFailure(`no ${name} within 48m to follow`);
  const guard = new Guard(rt, ctx);
  let goal: Pos | undefined;
  let seenAt = Date.now();
  let last: Pos = first;
  let noPath = 0;
  let checkedAt = 0;
  while (Date.now() < until) {
    ctx.checkpoint();
    if (Date.now() - checkedAt > 5000) {
      await vitals(rt, ctx, opts.minHealth ?? 6);
      checkedAt = Date.now();
    }
    if ((await guard.check()) === "moved") goal = undefined;
    const now = (await rt.body.entities(64, kinds)).find((e) => e.uuid === first.uuid);
    if (now) {
      seenAt = Date.now();
      last = { x: now.x, y: now.y, z: now.z };
    } else if (Date.now() - seenAt > 15_000) {
      throw new JobFailure(`lost the ${name}: last seen @ ${fmtPos(last)}`);
    }
    const away = now?.distance ?? Infinity;
    ctx.progress(now ? `following ${name}, ${fmtDistance(away)} away` : `looking for the ${name} near ${fmtPos(last)}`);
    const active = (await rt.body.navStatus()).active;
    if (away <= keep + 1) {
      if (active && away <= keep) await rt.body.navStop();
      goal = undefined;
    } else if (!active || !goal || distance(goal, last) > 2) {
      try {
        await rt.body.pathTo(floorPos(last), { reachRadius: keep, sprint: away > 8, timeoutSeconds: 30, allowDig: false, allowPillar: false });
        goal = last;
        noPath = 0;
      } catch (err) {
        if (!isNotFound(err)) throw err;
        // Jumping, flying or across a gap: wait for a better moment.
        if (++noPath === 20) ctx.log(`no way to the ${name} @ ${fmtPos(last)}, waiting`);
        await ctx.sleep(500);
      }
    }
    await ctx.sleep(300);
  }
  return `followed the ${name} until the time was up; it is @ ${fmtPos(last)}`;
}

// ----- sleep ------------------------------------------------------------------------------------

const BED = /_bed$/;
/** Beds work from dusk to dawn (day time in ticks), and in thunderstorms. */
export const DUSK = 12_542;
export const DAWN = 23_460;

/** Sleep through the night in a bed nearby, or in one from the inventory, which is taken along again. */
export async function sleepTillMorning(rt: AgentRuntime, ctx: JobContext): Promise<string> {
  const self = await vitals(rt, ctx, 4);
  // Anywhere else a bed explodes.
  if (self.dimension !== "minecraft:overworld") throw new JobFailure(`beds explode in ${shortId(self.dimension)}; sleep in the overworld`);
  const night = async (): Promise<boolean | undefined> => {
    try {
      const t = await rt.body.time();
      return t.thundering || (t.dayTime >= DUSK && t.dayTime < DAWN);
    } catch {
      return undefined; // a remote server: only the bed can tell
    }
  };
  if ((await night()) === false) throw new JobFailure("it is day: beds only work at night or in a thunderstorm");

  const { scan, at } = await rt.observe({ radius: 3 });
  const beds = scan.pois.filter((p) => BED.test(p.id) && distance(p, at) <= 48).sort((a, b) => distance(a, at) - distance(b, at));
  let bed: Pos | undefined = beds[0];
  let mine: string | undefined;
  if (!bed) {
    mine = Object.keys(await rt.body.itemCounts()).find((id) => BED.test(id));
    if (!mine) throw new JobFailure("no bed within 48m and none in the inventory (craft one from 3 wool and 3 planks)");
    bed = await placeNextToPlayer(rt, ctx, mine);
  }
  if (distance(eyeOf(await rt.body.self()), centerOf(bed)) > REACH - 1.5) await travel(rt, ctx, bed, { reach: 1.5 });

  // The game refuses with monsters within 8 blocks.
  if ((await rt.body.entities(10, ["hostile"])).length > 0) {
    ctx.log("clearing monsters around the bed");
    await fight(rt, ctx, { radius: 12, maxSeconds: 60 }).catch((err: unknown) => {
      if (!(err instanceof JobFailure)) throw err;
    });
    if (distance(eyeOf(await rt.body.self()), centerOf(bed)) > REACH - 1.5) await travel(rt, ctx, bed, { reach: 1.5 });
  }

  const asleep = async () => (await rt.body.self()).sleeping === true;
  await rt.body.lookAt(centerOf(bed));
  await rt.body.placeBlock(bed, "up"); // a plain right-click on the block
  const lying = await waitFor(ctx, async () => (await asleep()) || (await night()) === false, 3000);
  if (!lying) throw new JobFailure(`the bed at ${fmtPos(bed)} did not take you: monsters nearby, occupied, blocked, or it is not night`);
  ctx.progress("sleeping");
  const up = await waitFor(ctx, async () => !(await asleep()), 120_000, 500);
  if (!up) return `lying in the bed at ${fmtPos(bed)}; the night only passes when enough players sleep`;

  if (mine) {
    const carried = totalItems(await rt.body.itemCounts());
    await rt.body.breakBlock(bed);
    await waitFor(ctx, async () => (await rt.body.blocks([bed!]))[0]?.air === true, 4000);
    await pickUpDrops(rt, ctx, [bed], carried);
  }
  return (await night()) === false ? `slept until morning in the bed at ${fmtPos(bed)}` : `got up from the bed at ${fmtPos(bed)} before morning`;
}

// ----- armor ------------------------------------------------------------------------------------

const ARMOR_TIER: Record<string, number> = { leather: 1, golden: 2, copper: 2.5, chainmail: 3, turtle: 3.5, iron: 4, diamond: 5, netherite: 6 };
/** Piece → its slot in the inventory menu and its name in the equipment. */
const PIECES = { helmet: { menu: 5, worn: "helmet" }, chestplate: { menu: 6, worn: "chest" }, leggings: { menu: 7, worn: "legs" }, boots: { menu: 8, worn: "boots" } } as const;
const OFFHAND_BUTTON = 40;

/** Protection of an armor item by material; 0 for anything that is not armor. */
export function armorScore(id: string, piece: keyof typeof PIECES): number {
  const m = /^minecraft:([a-z]+)_(helmet|chestplate|leggings|boots)$/.exec(id);
  return m && m[2] === piece ? (ARMOR_TIER[m[1]!] ?? 0) : 0;
}

/** Player inventory slot → slot of the inventory menu. */
const menuSlot = (slot: number) => (slot < 9 ? 36 + slot : slot);

/** Put on the best armor of the inventory, and a shield into an empty off hand. Returns what changed. */
export async function equipBest(rt: AgentRuntime, ctx: JobContext): Promise<string[]> {
  const changed: string[] = [];
  if ((await rt.body.containerState()).open) await rt.body.containerClose();
  const worn = await rt.body.equipment();
  for (const [piece, { menu, worn: name }] of Object.entries(PIECES) as [keyof typeof PIECES, (typeof PIECES)[keyof typeof PIECES]][]) {
    const current = worn[name]?.id;
    // Something special is worn there (elytra, a carved pumpkin): leave it.
    if (current && armorScore(current, piece) === 0) continue;
    const inv = await rt.body.inventory();
    const best = [...inv.hotbar, ...inv.main].sort((a, b) => armorScore(b.id, piece) - armorScore(a.id, piece))[0];
    if (!best || armorScore(best.id, piece) <= (current ? armorScore(current, piece) : 0)) continue;
    await exchange(rt, best, menu);
    if (await waitFor(ctx, async () => (await rt.body.equipment())[name]?.id === best.id, 1000, 100)) changed.push(shortId(best.id));
  }
  if (!worn.offHand?.id) {
    const inv = await rt.body.inventory();
    const shield = [...inv.hotbar, ...inv.main].find((i) => i.id === "minecraft:shield");
    if (shield) {
      await rt.body.containerClick(menuSlot(shield.slot), "swap", OFFHAND_BUTTON);
      changed.push("shield");
    }
  }
  if (changed.length > 0) ctx.log(`put on ${changed.join(", ")}`);
  return changed;
}

/** Swap an inventory item with a slot of the inventory menu; the old piece lands where the new one was. */
async function exchange(rt: AgentRuntime, item: InvItem, target: number): Promise<void> {
  const from = menuSlot(item.slot);
  await rt.body.containerClick(from, "pickup");
  await rt.body.containerClick(target, "pickup");
  await rt.body.containerClick(from, "pickup");
}

// ----- death ------------------------------------------------------------------------------------

/** Respawn if needed, go back to where the player died and pick everything up again. */
export async function recoverItems(rt: AgentRuntime, ctx: JobContext): Promise<string> {
  let self = await rt.body.self();
  if (self.health <= 0) {
    ctx.progress("respawning");
    await rt.body.closeScreen();
    const alive = await waitFor(ctx, async () => {
      // There is no player for a moment while the world changes.
      self = await rt.body.self().catch(() => self);
      return self.health > 0;
    }, 15_000, 500);
    if (!alive) throw new JobFailure("could not respawn");
    ctx.log(`respawned @ ${fmtPos(self)}`);
    await ctx.sleep(1000);
    self = await rt.body.self();
  }
  if (self.gameMode === "spectator") throw new JobFailure("you are a spectator now (hardcore): nothing can be picked up");
  const death = self.lastDeath;
  if (!death) throw new JobFailure("the game does not know where you died (no death yet, or an older mod)");
  if (death.dimension !== self.dimension) {
    throw new JobFailure(`you died in ${shortId(death.dimension)} @ ${fmtPos(death)}, and you are in ${shortId(self.dimension)}: go through a portal first`);
  }
  const world = await rt.world();
  const spot = { dim: death.dimension, x: death.x, y: death.y, z: death.z };
  if (!rt.memory.findAt(world, spot, ["event"])) {
    rt.memory.add(world, { kind: "event", title: "died here", tags: ["death"], pos: spot, importance: 0.6 });
  }
  const before = await rt.body.itemCounts();
  // Items only age while their area is loaded: they last 5 minutes from the moment someone is near.
  await travel(rt, ctx, death, { reach: 3, sprint: true });
  await waitFor(ctx, async () => (await rt.body.entities(12, ["item"])).length > 0, 3000, 500);
  const around: Pos[] = [];
  for (const dx of [-4, 0, 4]) for (const dz of [-4, 0, 4]) around.push({ x: death.x + dx, y: death.y, z: death.z + dz });
  await pickUpDrops(rt, ctx, around, totalItems(before), { maxWalks: 60, dig: true });
  const gained = itemDelta(before, await rt.body.itemCounts());
  if (Object.keys(gained).length === 0) throw new JobFailure(`nothing left to pick up @ ${fmtPos(death)}: gone, burned or taken`);
  await equipBest(rt, ctx);
  const left = (await rt.body.entities(12, ["item"])).length;
  return `recovered ${fmtItems(gained, 60)} @ ${fmtPos(death)}${left > 0 ? `; ${left} drop${left === 1 ? " is" : "s are"} still there` : ""}`;
}

// ----- guard duty -------------------------------------------------------------------------------

/** Stay at a spot, eat, and fight what comes: nobody defends the player while no job runs. */
export async function standGuard(rt: AgentRuntime, ctx: JobContext, opts: { seconds?: number } = {}): Promise<string> {
  const until = Date.now() + (opts.seconds ?? 600) * 1000;
  const post = floorPos(await vitals(rt, ctx, 4));
  const guard = new Guard(rt, ctx);
  await equipBest(rt, ctx);
  await readyTools(rt);
  let fights = 0;
  let checkedAt = Date.now();
  while (Date.now() < until) {
    ctx.checkpoint();
    ctx.progress(`on guard @ ${fmtPos(post)}, ${Math.ceil((until - Date.now()) / 1000)} s left, ${fights} fight${fights === 1 ? "" : "s"}`);
    if ((await guard.check()) === "moved") fights++;
    else if (Date.now() - checkedAt > 5000) {
      const self = await vitals(rt, ctx, 4);
      checkedAt = Date.now();
      if (distance(self, centerOf(post)) > 3) {
        await travel(rt, ctx, post, { reach: 1, allowDig: false, allowPillar: false }).catch((err: unknown) => {
          if (!(err instanceof JobFailure)) throw err;
        });
      }
    }
    await ctx.sleep(250);
  }
  return `guard duty over after ${fights} fight${fights === 1 ? "" : "s"}`;
}


/**
 * Hand items to the nearest player: walk up to them, face them and throw the stacks at their feet,
 * then step back so the drops are theirs to pick up (a job that walks over them would take them back).
 * The view is turned a moment before each throw: the server throws along the last rotation it heard.
 */
export async function giveItems(rt: AgentRuntime, ctx: JobContext, items: string[], count?: number, toName?: string): Promise<string> {
  const want = new Set(items.map(fullId));
  const nearestPlayer = async () =>
    (await rt.body.entities(48, ["player"])).filter((e) => toName === undefined || e.name === toName).sort((a, b) => a.distance - b.distance)[0];
  let to = await nearestPlayer();
  if (!to) throw new JobFailure(toName ? `${toName} is not within 48m` : "no player within 48m to give items to");
  const inv = await rt.body.inventory();
  const slots = [...inv.hotbar, ...inv.main].filter((it) => want.has(it.id));
  if (!slots.length) throw new JobFailure(`none of ${items.map(shortId).join(", ")} in the inventory`);
  if (to.distance > 3) {
    ctx.progress(`walking to the player (${fmtDistance(to.distance)})`);
    await travel(rt, ctx, to, { reach: 2.5, sprint: true });
    to = (await nearestPlayer()) ?? to;
  }
  const given: Record<string, number> = {};
  let left = count ?? Infinity;
  for (const it of slots) {
    if (left <= 0) break;
    ctx.checkpoint();
    to = (await nearestPlayer()) ?? to;
    await rt.body.lookAt({ x: to.x, y: to.y + 0.6, z: to.z });
    await ctx.sleep(150);
    if (it.count <= left) {
      await rt.body.dropSlot(it.slot, true);
      given[it.id] = (given[it.id] ?? 0) + it.count;
      left -= it.count;
    } else {
      for (let i = 0; i < left; i++) await rt.body.dropSlot(it.slot, false);
      given[it.id] = (given[it.id] ?? 0) + left;
      left = 0;
    }
    await ctx.sleep(100);
  }
  // Back off: thrown items can be picked up again after two seconds, by whoever is nearest.
  await rt.body.setInput({ back: true });
  await ctx.sleep(700);
  await rt.body.stopMoving();
  return `gave ${fmtItems(given, 20)} to ${toName ?? "the player"} @ ${fmtPos(to)}`;
}
