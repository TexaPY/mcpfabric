/**
 * Reflexes that keep the body alive while a job runs: eating, resting, hitting back with the best
 * weapon and keeping away from creepers. Jobs call them between their own steps, so the model does
 * not have to interrupt a job to survive it.
 */
import { BridgeError } from "../bridge.js";
import type { InvItem, Inventory, NearbyEntity, SelfState } from "./body.js";
import { distance, fmtPos, shortId, type Pos } from "./format.js";
import { JobFailure, type JobContext } from "./jobs.js";
import type { AgentRuntime } from "./runtime.js";

/** Poll `check` every 200 ms until it returns true or `timeoutMs` passes. */
export async function waitFor(ctx: JobContext, check: () => Promise<boolean>, timeoutMs: number, everyMs = 200): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await ctx.sleep(everyMs);
  }
  return check();
}

// ----- food -------------------------------------------------------------------------------------

/** Food points of what is safe to eat. Left out: anything that poisons, teleports or is a surprise. */
const FOOD: Record<string, number> = {
  cooked_beef: 8, cooked_porkchop: 8, pumpkin_pie: 8, rabbit_stew: 10, cooked_mutton: 6, cooked_salmon: 6, golden_carrot: 6,
  beetroot_soup: 6, mushroom_stew: 6, cooked_chicken: 6, honey_bottle: 6, bread: 5, cooked_cod: 5, cooked_rabbit: 5,
  baked_potato: 5, apple: 4, beef: 3, porkchop: 3, rabbit: 3, carrot: 3, mutton: 2, cookie: 2, melon_slice: 2, sweet_berries: 2,
  glow_berries: 2, cod: 2, salmon: 2, beetroot: 1, potato: 1, dried_kelp: 1, tropical_fish: 1,
};
/** Too valuable for plain hunger: only eaten when health is low. */
const REMEDIES = ["golden_apple", "enchanted_golden_apple"];
const REMEDY_HEALTH = 8;

/** Food level at which a job stops to eat; health only comes back from 18 up. */
const HUNGRY = 14;
const REGEN_FOOD = 18;

/** Is it something the bot would eat? */
export const isFood = (id: string): boolean => shortId(id) in FOOD || REMEDIES.includes(shortId(id));

const allItems = (inv: Inventory): InvItem[] => [...inv.hotbar, ...inv.main];

/** What to eat now: the most filling food that is not wasted, else the smallest one. */
export function chooseFood(inv: Inventory, self: Pick<SelfState, "food" | "health">): InvItem | undefined {
  if (self.health <= REMEDY_HEALTH) {
    const remedy = allItems(inv).find((i) => REMEDIES.includes(shortId(i.id)));
    if (remedy) return remedy;
  }
  const missing = 20 - self.food;
  if (missing <= 0) return undefined;
  const foods = allItems(inv)
    .map((item) => ({ item, points: FOOD[shortId(item.id)] ?? 0 }))
    .filter((f) => f.points > 0)
    .sort((a, b) => b.points - a.points);
  return (foods.find((f) => f.points <= missing) ?? foods.at(-1))?.item;
}

/** Run `fn` with the item of `slot` in hand, then put the hotbar back as it was. */
async function withInHand<T>(rt: AgentRuntime, inv: Inventory, slot: number, fn: () => Promise<T>): Promise<T> {
  const before = inv.selectedSlot;
  if (slot < 9) await rt.body.selectHotbar(slot);
  else await rt.body.swapSlots(slot, before);
  try {
    return await fn();
  } finally {
    if (slot >= 9) await rt.body.swapSlots(slot, before).catch(() => undefined);
    else if (slot !== before) await rt.body.selectHotbar(before).catch(() => undefined);
  }
}

/** Eat one item. Returns what happened, or undefined when there is nothing to eat or it did not work. */
export async function eatOnce(rt: AgentRuntime, ctx: JobContext): Promise<string | undefined> {
  const [inv, self] = [await rt.body.inventory(), await rt.body.self()];
  const food = chooseFood(inv, self);
  if (!food) return undefined;
  await rt.body.navStop();
  const count = async () => (await rt.body.itemCounts())[food.id] ?? 0;
  const had = await count();
  const eaten = await withInHand(rt, inv, food.slot, async () => {
    // Look up: a use while facing a chest or a door opens that instead.
    await rt.body.look({ pitch: -75 });
    if ((await rt.body.startUsing()).ok === false) return false;
    try {
      return await waitFor(ctx, async () => (await count()) < had, 4000, 150);
    } finally {
      await rt.body.stopUsing().catch(() => undefined);
    }
  });
  if (!eaten) return undefined;
  const now = await rt.body.self();
  const line = `ate ${shortId(food.id)} (food ${self.food} → ${now.food})`;
  ctx.log(line);
  return line;
}

export async function eatUntilFull(rt: AgentRuntime, ctx: JobContext): Promise<string> {
  const before = (await rt.body.self()).food;
  let bites = 0;
  while (bites < 20 && (await rt.body.self()).food < 20 && (await eatOnce(rt, ctx))) bites++;
  const { food } = await rt.body.self();
  if (bites === 0) {
    if (food >= 20) return "not hungry";
    throw new JobFailure(`nothing safe to eat in the inventory (food ${food}/20)`);
  }
  return `ate ${bites} item${bites === 1 ? "" : "s"}: food ${before} → ${food}`;
}

const mortal = (s: SelfState) => s.gameMode === "survival" || s.gameMode === "adventure";

/**
 * The player's state, fit to go on: eats when hungry (or hurt and able to heal), and rests for a
 * while when health is low and nothing hostile is near. Throws when health stays low.
 */
/** Breath below this (of 300) sends the player up for air. */
const LOW_AIR = 150;

/**
 * Under water and running out of breath: stop whatever moves the player and swim straight up until
 * the lungs are full again. True when it had to. Jobs drowned while walking on a lake bed.
 */
export async function surfaceForAir(rt: AgentRuntime, ctx: JobContext): Promise<boolean> {
  let s = await rt.body.self();
  if (!s.inWater || s.air === undefined || s.air >= LOW_AIR) return false;
  ctx.log(`out of breath under water (air ${s.air}/${s.maxAir ?? 300}): swimming up`);
  await rt.body.navStop().catch(() => {});
  await rt.body.look({ pitch: -60 });
  await rt.body.setInput({ jump: true, forward: false, back: false });
  try {
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      await ctx.sleep(200);
      s = await rt.body.self();
      if (s.health <= 0 || (s.air ?? 300) >= (s.maxAir ?? 300) - 10 || !s.inWater) break;
    }
  } finally {
    await rt.body.setInput({ jump: false });
  }
  return true;
}

export async function vitals(rt: AgentRuntime, ctx: JobContext, minHealth: number): Promise<SelfState> {
  await surfaceForAir(rt, ctx);
  let s = await rt.body.self();
  if (s.health <= 0) throw new JobFailure("you died; recover_items respawns and fetches what you dropped");
  if (!mortal(s)) return s;
  const wantsFood = () => s.food <= HUNGRY || (s.health <= s.maxHealth - 4 && s.food < REGEN_FOOD);
  for (let bites = 0; bites < 6 && wantsFood(); bites++) {
    if (!(await eatOnce(rt, ctx))) break;
    s = await rt.body.self();
  }
  if (s.health > minHealth) return s;

  // With monsters about there is no rest in the open: dig in and close the hole.
  const guard = new Guard(rt, ctx);
  let hidden = false;
  if (s.food >= REGEN_FOOD && (await threatened(rt))) {
    // Digging takes a few seconds: whoever is nearly here would fall in with us. Too hurt to fight,
    // but a sprinting player is faster than almost anything.
    // Spiders are as fast, and weak enough to be fought; arrows are faster still: then only the hole helps.
    for (let i = 0; i < 60; i++) {
      const close = await hostiles(rt, HEAD_START);
      if (!close[0] || !SPIDER.test(close[0].type)) break;
      await guard.fight(close[0]);
    }
    await outrun(rt, ctx);
    s = await rt.body.self();
    if (s.health > 0) hidden = await digIn(rt, ctx, s);
    s = await rt.body.self();
  }
  // Safe in the hole, it pays to come out strong.
  const enough = Math.min(hidden ? s.maxHealth - 2 : minHealth + 6, s.maxHealth);
  const deadline = Date.now() + (hidden ? 180_000 : 60_000);
  let rested = false;
  while (s.health > 0 && s.health < enough && s.food >= REGEN_FOOD && Date.now() < deadline) {
    if (!hidden && (await threatened(rt))) break;
    if (!rested) ctx.log(`resting: health ${s.health.toFixed(0)}/${s.maxHealth.toFixed(0)}`);
    rested = true;
    ctx.progress(`resting until health ${enough.toFixed(0)} (${s.health.toFixed(0)} now)`);
    // Something may have got in, or found us in the open.
    for (let i = 0; i < 4; i++) {
      if ((await guard.check()) === "moved") hidden = false;
      await ctx.sleep(250);
    }
    if (s.food < REGEN_FOOD + 1) await eatOnce(rt, ctx);
    s = await rt.body.self();
  }
  if (rested) ctx.log(`rested: health ${s.health.toFixed(0)}/${s.maxHealth.toFixed(0)}`);
  if (s.health <= 0) throw new JobFailure("you died; recover_items respawns and fetches what you dropped");
  if (s.health <= minHealth) {
    throw new JobFailure(
      `stopped for safety: health ${s.health.toFixed(0)}/${s.maxHealth.toFixed(0)} (limit ${minHealth}), food ${s.food}/20 — retreat, eat or heal first`,
    );
  }
  return s;
}

/** Anything around that would not let the player rest; archers shoot from 16 blocks. */
const threatened = async (rt: AgentRuntime): Promise<boolean> => (await hostiles(rt, 20)).some((m) => m.distance <= 12 || ARCHER.test(m.type));

/** A monster this far away arrives after the hole is closed. */
const HEAD_START = 11;

/** Run from the nearest monster until none is that close (or 20 s have passed). */
async function outrun(rt: AgentRuntime, ctx: JobContext): Promise<void> {
  const until = Date.now() + 20_000;
  let from: NearbyEntity | undefined;
  while (Date.now() < until) {
    ctx.checkpoint();
    const [mobs, self] = await Promise.all([hostiles(rt, HEAD_START), rt.body.self()]);
    const nearest = mobs.find((m) => !ARCHER.test(m.type));
    if (!nearest || self.health <= 0) break;
    const running = (await rt.body.navStatus()).active;
    // Turn when another one is in the way now.
    if (!running || (from && nearest.uuid !== from.uuid && nearest.distance < 5)) {
      if (!from) ctx.log(`too hurt to fight: running from a ${shortId(nearest.type)} @ ${fmtPos(nearest)}`);
      from = nearest;
      if (!(await flee(rt, self, nearest))) break;
    }
    await ctx.sleep(100);
  }
  await rt.body.navStop();
}

const LID = /:(dirt|cobblestone|cobbled_deepslate|stone|deepslate|granite|diorite|andesite|tuff|netherrack|\w+_planks|\w+_log)$/;
/** Deep enough that the lid has ground on its sides to hold on to. */
const HIDEOUT_DEPTH = 3;

/** Shuffle to the middle of the block: a player is 0.6 wide, and off-centre stays hanging on the edge of a hole. */
async function centre(rt: AgentRuntime, ctx: JobContext, cell: Pos): Promise<void> {
  const middle = { x: cell.x + 0.5, z: cell.z + 0.5 };
  for (let i = 0; i < 5; i++) {
    const s = await rt.body.self();
    const off = Math.hypot(middle.x - s.x, middle.z - s.z);
    if (Math.abs(middle.x - s.x) < 0.17 && Math.abs(middle.z - s.z) < 0.17) return;
    await rt.body.lookAt({ x: middle.x, y: s.y + 1.62, z: middle.z });
    await rt.body.setInput({ forward: true, back: false, sneak: true });
    // Sneaking covers about 1.3 blocks a second; stopping takes a moment itself.
    await ctx.sleep(Math.max(30, (off / 1.3) * 1000 - 80));
    await rt.body.stopMoving();
    await ctx.sleep(80);
  }
}

/** Dig straight down and close the hole overhead. Leaving it is up to the next walk, which digs out. */
async function digIn(rt: AgentRuntime, ctx: JobContext, s: SelfState): Promise<boolean> {
  const feet = { x: Math.floor(s.x), y: Math.floor(s.y + 0.2), z: Math.floor(s.z) };
  const down = (n: number): Pos => ({ x: feet.x, y: feet.y - n, z: feet.z });
  // Solid ground all the way, nothing wet beside it, and a floor under the bottom.
  const cells: Pos[] = [];
  for (let d = 1; d <= HIDEOUT_DEPTH; d++) {
    const c = down(d);
    cells.push(c, { ...c, x: c.x + 1 }, { ...c, x: c.x - 1 }, { ...c, z: c.z + 1 }, { ...c, z: c.z - 1 });
  }
  cells.push(down(HIDEOUT_DEPTH + 1));
  const ground = await rt.body.blocks(cells);
  if (!ground.every((b) => b.loaded && !b.air && (b.height ?? 0) >= 1 && (b.hardness ?? 1) >= 0 && !/water|lava/.test(b.id ?? ""))) return false;
  ctx.log(`digging in @ ${fmtPos(feet)} to rest`);
  await rt.body.navStop();
  await centre(rt, ctx, feet);
  for (let d = 1; d <= HIDEOUT_DEPTH; d++) {
    const cell = down(d);
    const [b] = await rt.body.blocks([cell], { tool: true });
    if (b?.bestSlot !== undefined) await rt.body.selectHotbar(b.bestSlot);
    await rt.body.lookAt({ x: cell.x + 0.5, y: cell.y + 0.5, z: cell.z + 0.5 });
    await rt.body.breakBlock(cell);
    if (!(await waitFor(ctx, async () => (await rt.body.self()).y <= cell.y + 0.3, 6000, 50))) return false;
  }
  const lid = down(1);
  const inv = await rt.body.inventory();
  const block = allItems(inv).find((i) => LID.test(i.id));
  if (!block) return false;
  return withInHand(rt, inv, block.slot, async () => {
    await rt.body.placeAt(lid, block.id);
    return waitFor(ctx, async () => (await rt.body.blocks([lid]))[0]?.air === false, 1500, 100);
  });
}

// ----- fighting ---------------------------------------------------------------------------------

const TIER: Record<string, number> = { wooden: 1, golden: 1, stone: 2, copper: 2, iron: 3, diamond: 4, netherite: 5 };

/** How good an item is as a weapon: swords first (they recover fast), then axes; 0 for anything else. */
export function weaponScore(id: string): number {
  const m = /^(?:minecraft:)?([a-z]+)_(sword|axe)$/.exec(id);
  if (!m) return 0;
  const tier = TIER[m[1]!] ?? 0;
  return tier === 0 ? 0 : tier * 2 + (m[2] === "sword" ? 1 : 0);
}

const TOOL = /^minecraft:([a-z]+)_(sword|pickaxe|axe|shovel)$/;
/** How good a tool is among its kind: the material, and nothing at all when it is about to break. */
function toolScore(i: InvItem): number {
  const tier = TIER[TOOL.exec(i.id)?.[1] ?? ""] ?? 0;
  return i.maxDamage && i.maxDamage - (i.damage ?? 0) <= 5 ? tier / 100 : tier;
}

/**
 * Bring the best sword, pickaxe, axe and shovel of the bag into the hotbar, the only place tools are
 * picked from. They trade places with the worse tool of their kind, else with an empty slot or
 * something that is not used from there.
 */
export async function readyTools(rt: AgentRuntime): Promise<void> {
  for (const kind of ["sword", "pickaxe", "axe", "shovel"]) {
    const inv = await rt.body.inventory();
    const ofKind = (i: InvItem) => TOOL.exec(i.id)?.[2] === kind;
    const better = inv.main.filter(ofKind).sort((a, b) => toolScore(b) - toolScore(a))[0];
    const here = inv.hotbar.filter(ofKind).sort((a, b) => toolScore(b) - toolScore(a));
    if (!better || (here[0] && toolScore(here[0]) >= toolScore(better))) continue;
    const empty = Array.from({ length: 9 }, (_, i) => i).find((i) => !inv.hotbar.some((s) => s.slot === i));
    const idle = inv.hotbar.filter((i) => !i.maxDamage && !isFood(i.id) && !/:(torch|\w+_bucket|cobblestone|dirt)$/.test(i.id))[0];
    const slot = here.at(-1)?.slot ?? empty ?? idle?.slot;
    if (slot !== undefined) await rt.body.swapSlots(better.slot, slot);
  }
}

/** Best weapon in the hotbar, or undefined with none. */
export function bestWeapon(inv: Inventory): InvItem | undefined {
  return inv.hotbar.filter((i) => weaponScore(i.id) > 0).sort((a, b) => weaponScore(b.id) - weaponScore(a.id))[0];
}

/** Time for the attack strength to come back: an early hit does a fraction of the damage. */
export function cooldownMs(held?: InvItem): number {
  if (held && /_axe$/.test(held.id)) return 1250;
  if (held && /_(pickaxe|shovel)$/.test(held.id)) return 1000;
  return held && /_sword$/.test(held.id) ? 650 : 300;
}

const inHand = (inv: Inventory) => inv.hotbar.find((i) => i.slot === inv.selectedSlot);

/** Reach of a melee hit, measured between positions (the hitbox is wider than a point). */
export const MELEE = 3.2;

/** Counted as hostile by the game, but they leave a player alone who leaves them alone. */
export const NEUTRAL = /:(enderman|zombified_piglin|piglin|spider|cave_spider)$/;
/** Shoot from a distance; answered when they hit. */
const ARCHER = /:(skeleton|stray|bogged|parched|pillager)$/;
const ARCHER_RANGE = 16;
const SPIDER = /:(cave_)?spider$/;
const isCreeper = (e: NearbyEntity) => /:creeper$/.test(e.type);
/** A creeper lights its fuse within 3 blocks; it goes out when the target is more than 7 away. */
const CREEPER_NEAR = 6.5;
/** Melee mobs are kept about this far off between blows. */
const KEEP_FROM = 3.4;
const FUSE_OUT = 7.3;
/** Start backing off here: a little outside the reach, so the hit lands on the way out. */
const KEEP_OFF = 3.6;

export async function hostiles(rt: AgentRuntime, radius: number): Promise<NearbyEntity[]> {
  try {
    return await rt.body.entities(radius, ["hostile"]);
  } catch {
    return []; // perception unavailable (older mod): no reflexes
  }
}

/**
 * A shield in the off hand, raised with the use key (the sword in the main hand has no use of its
 * own). Raised, it stops arrows and blows from the front, but nothing can be hit, and walking is slow.
 */
class Shield {
  private held?: boolean;
  private up = false;

  constructor(private readonly rt: AgentRuntime) {}

  private async has(): Promise<boolean> {
    this.held ??= await this.rt.body.equipment().then(
      (e) => e.offHand?.id === "minecraft:shield",
      () => false,
    );
    return this.held;
  }

  async raise(): Promise<void> {
    if (this.up || !(await this.has())) return;
    this.up = true;
    // Not awaited: the answer waits until the game says whether it took.
    void this.rt.body.startUsing().then(
      (r) => {
        if (r.ok === false) this.up = false;
      },
      () => (this.up = false),
    );
  }

  /** Raised, or would be raised: then stepping back is not needed. */
  async covers(): Promise<boolean> {
    return this.has();
  }

  async lower(): Promise<void> {
    if (!this.up) return;
    this.up = false;
    await this.rt.body.stopUsing().catch(() => undefined);
  }
}

/** "moved": the guard fought or backed off. Navigation and mining were stopped, and the bot may stand elsewhere. */
export type GuardAction = "moved" | undefined;

/**
 * Self-defence reflex for jobs: hit hostile mobs in melee range with the best weapon of the hotbar,
 * and keep creepers at a distance. Mobs otherwise push the bot around until navigation gives up.
 */
export class Guard {
  private lastLook = 0;
  private readyAt = 0;
  private health?: number;
  private archerAgainAt = 0;
  private lastBreath = 0;

  constructor(
    private readonly rt: AgentRuntime,
    private readonly ctx: JobContext,
  ) {}

  /** React to what is close. Cheap to call often: it looks around at most four times a second. */
  async check(): Promise<GuardAction> {
    const now = Date.now();
    if (now - this.lastLook < 250) return undefined;
    this.lastLook = now;
    if (now - this.lastBreath >= 1000) {
      this.lastBreath = now;
      if (await surfaceForAir(this.rt, this.ctx)) return "moved";
    }
    const mobs = await hostiles(this.rt, ARCHER_RANGE);
    if (await this.avoidCreeper(mobs)) return "moved";
    if (await this.answerArcher(mobs)) return "moved";
    if (now < this.readyAt) return undefined;
    const close = mobs.filter((m) => m.distance <= MELEE);
    if (close.length === 0) return undefined;
    let target = close.find((m) => !NEUTRAL.test(m.type));
    if (!target) {
      // Only neutral mobs: hit back, never first.
      const { health } = await this.rt.body.self();
      if (this.health !== undefined && health < this.health) target = close[0];
      this.health = health;
      if (!target) return undefined;
    }
    await this.duel(target);
    return "moved";
  }

  /** Take on a mob that is coming, before it gets the first bite. */
  async fight(foe: NearbyEntity): Promise<void> {
    await this.rt.body.lookAt({ x: foe.x, y: foe.y + 0.5, z: foe.z });
    if (foe.distance <= 5) await this.duel(foe);
    else await this.ctx.sleep(100);
  }

  /** Stop for a melee fight: hit at full strength and step back in between, until nothing hostile is close. */
  private async duel(first: NearbyEntity): Promise<void> {
    const { rt, ctx } = this;
    await rt.body.navStop();
    await rt.body.stopBreaking().catch(() => undefined);
    const inv = await rt.body.inventory();
    const weapon = bestWeapon(inv);
    if (weapon && weapon.slot !== inv.selectedSlot) {
      await rt.body.selectHotbar(weapon.slot);
      this.readyAt = Math.max(this.readyAt, Date.now() + cooldownMs(weapon));
    }
    const deadline = Date.now() + 20_000;
    let hits = 0;
    let quietSince = Date.now();
    const shield = new Shield(rt);
    let side = Math.random() < 0.5;
    let sideUntil = 0;
    try {
      while (Date.now() < deadline) {
        ctx.checkpoint();
        const [mobs, self] = await Promise.all([hostiles(rt, 8), rt.body.self()]);
        if (self.health <= 0) return;
        if (await this.avoidCreeper(mobs)) break;
        const foe = mobs.find((m) => m.distance <= 5 && (m.uuid === first.uuid || !NEUTRAL.test(m.type)));
        if (!foe) break;
        if (foe.distance <= MELEE) quietSince = Date.now();
        else if (Date.now() - quietSince > 2500) break; // it keeps its distance
        // Learned from a player who survives such fights: keep moving and keep them about 4 blocks
        // off between blows (back and to the side, changing sides), close in only for a full-strength hit.
        if (Date.now() > sideUntil) {
          side = !side;
          sideUntil = Date.now() + 1200 + Math.random() * 800;
        }
        const crowded = foe.distance < KEEP_FROM;
        const back = !this.ready && crowded && (await clearBehind(rt, self, foe));
        const forward = this.ready && foe.distance > MELEE - 0.3 && foe.distance < 5;
        // Sidestep only onto safe ground: a sidestep once walked the player into a river.
        let strafe = !this.ready && crowded;
        if (strafe) {
          const f = heading(self, foe);
          const leftDir = { x: f.z, z: -f.x };
          const rightDir = { x: -f.z, z: f.x };
          if (!(await clearSteps(rt, self, side ? leftDir : rightDir))) {
            side = !side;
            strafe = await clearSteps(rt, self, side ? leftDir : rightDir);
          }
        }
        await Promise.all([
          rt.body.lookAt({ x: foe.x, y: foe.y + 1, z: foe.z }),
          rt.body.setInput({ forward, back, left: strafe && side, right: strafe && !side, sprint: forward }),
        ]);
        if (foe.distance <= MELEE && this.ready) {
          await shield.lower();
          this.readyAt = Date.now() + cooldownMs(weapon ?? inHand(inv));
          if ((await rt.body.attack(foe.uuid).catch(() => ({ ok: false }))).ok !== false) hits++;
        } else {
          // Covered while the next blow is not ready yet.
          await shield.raise();
        }
        await ctx.sleep(50);
      }
    } finally {
      await shield.lower();
      await rt.body.stopMoving().catch(() => undefined);
      if (weapon && weapon.slot !== inv.selectedSlot) await rt.body.selectHotbar(inv.selectedSlot).catch(() => undefined);
    }
    if (hits > 0) ctx.log(`fought ${shortId(first.type)} @ ${fmtPos(first)}: ${hits} hit${hits === 1 ? "" : "s"}`);
  }

  /** Shot at from afar: run the archer down, or get away from it when hurt. Returns whether it did anything. */
  private async answerArcher(mobs: NearbyEntity[]): Promise<boolean> {
    const archer = mobs.find((m) => ARCHER.test(m.type) && m.distance > MELEE);
    if (!archer) return false;
    const { health } = await this.rt.body.self();
    const shot = this.health !== undefined && health < this.health;
    this.health = health;
    // One this close will shoot any moment: the first strike is worth an arrow or two.
    if (!(shot || (archer.distance <= 12 && health > 12)) || Date.now() < this.archerAgainAt) return false;
    const { rt, ctx } = this;
    const brave = health > 8;
    ctx.log(`${shot ? "shot at by a" : "close to a"} ${shortId(archer.type)} @ ${fmtPos(archer)}: ${brave ? "going for it" : "getting away"}`);
    await rt.body.navStop();
    await rt.body.stopBreaking().catch(() => undefined);
    const inv = await rt.body.inventory();
    const weapon = bestWeapon(inv);
    if (weapon) await rt.body.selectHotbar(weapon.slot);
    const deadline = Date.now() + 20_000;
    let goal: Pos | undefined;
    const shield = new Shield(rt);
    try {
      while (Date.now() < deadline) {
        ctx.checkpoint();
        const [around, self] = await Promise.all([hostiles(rt, 24), rt.body.self()]);
        if (self.health <= 0) return true;
        const foe = around.find((m) => m.uuid === archer.uuid);
        if (!foe) {
          ctx.log(`the ${shortId(archer.type)} is gone`);
          break;
        }
        if (await this.avoidCreeper(around)) break;
        if (!brave || self.health <= 6) {
          if (foe.distance > ARCHER_RANGE || !(await flee(rt, self, foe))) break;
          while ((await rt.body.navStatus()).active) await ctx.sleep(150);
          continue;
        }
        if (foe.distance <= MELEE) {
          await rt.body.lookAt({ x: foe.x, y: foe.y + 1, z: foe.z });
          if (this.ready) {
            await shield.lower();
            this.readyAt = Date.now() + cooldownMs(weapon ?? inHand(inv));
            await rt.body.attack(foe.uuid).catch(() => undefined);
          }
          else await shield.raise();
          // Stay on it: archers back away to shoot again.
          await rt.body.setInput({ forward: foe.distance > 1.8 });
          goal = undefined;
        } else if (!goal || distance(goal, foe) > 1.5 || !(await rt.body.navStatus()).active) {
          // Run, shield down: behind it the walk is slow, and the others shoot from the side.
          await shield.lower();
          await rt.body.stopMoving();
          try {
            await rt.body.pathTo({ x: Math.floor(foe.x), y: Math.floor(foe.y + 0.2), z: Math.floor(foe.z) }, { reachRadius: 1.5, sprint: true, timeoutSeconds: 10, allowDig: false, allowPillar: false });
            goal = { x: foe.x, y: foe.y, z: foe.z };
          } catch (err) {
            if (!(err instanceof BridgeError) || err.code !== "not_found") throw err;
            await flee(rt, self, foe); // out of its reach instead
            this.archerAgainAt = Date.now() + 5000;
            break;
          }
        }
        await ctx.sleep(80);
      }
    } finally {
      await shield.lower();
      await rt.body.stopMoving().catch(() => undefined);
      if (weapon && weapon.slot !== inv.selectedSlot) await rt.body.selectHotbar(inv.selectedSlot).catch(() => undefined);
    }
    this.health = (await rt.body.self()).health;
    return true;
  }

  /** Deal with a creeper among `mobs` that is too close; returns whether there was one. */
  async avoidCreeper(mobs: NearbyEntity[]): Promise<boolean> {
    const creeper = mobs.find((m) => isCreeper(m) && m.distance <= CREEPER_NEAR);
    if (creeper) await this.shakeOff(creeper);
    return creeper !== undefined;
  }

  /** The last hit has recovered: the next one does full damage. */
  get ready(): boolean {
    return Date.now() >= this.readyAt;
  }

  /** Hit once with the best weapon, then take the job's tool in hand again. */
  async strike(target: NearbyEntity): Promise<boolean> {
    const inv = await this.rt.body.inventory();
    const weapon = bestWeapon(inv);
    const swap = weapon !== undefined && weapon.slot !== inv.selectedSlot;
    try {
      if (swap) {
        await this.rt.body.selectHotbar(weapon.slot);
        // Changing the item restarts the attack strength.
        await this.ctx.sleep(cooldownMs(weapon));
      }
      await this.rt.body.lookAt({ x: target.x, y: target.y + 1, z: target.z });
      if ((await this.rt.body.attack(target.uuid)).ok === false) return false; // out of reach
    } catch (err) {
      if (this.ctx.signal.aborted) throw err;
      // One hit was enough: it is gone before its health could be read back.
      return err instanceof BridgeError && err.code === "not_found";
    } finally {
      if (swap) await this.rt.body.selectHotbar(inv.selectedSlot).catch(() => undefined);
    }
    this.readyAt = Date.now() + cooldownMs(weapon ?? inHand(inv));
    return true;
  }

  /**
   * Fight a creeper from the edge of its fuse range: let it come, hit it as it gets in reach while
   * already walking backwards, get beyond 7 blocks (which puts the fuse out), again. The fuse burns
   * for 1.5 s, so nothing here may wait before the retreat has started. Ends when it is dead or lost
   * interest.
   */
  private async shakeOff(creeper: NearbyEntity): Promise<void> {
    const { rt, ctx } = this;
    ctx.log(`creeper @ ${fmtPos(creeper)}: keeping away`);
    await rt.body.navStop();
    await rt.body.stopBreaking().catch(() => undefined);
    const inv = await rt.body.inventory();
    const weapon = bestWeapon(inv);
    if (weapon) await rt.body.selectHotbar(weapon.slot);
    const deadline = Date.now() + 40_000;
    let retreating = creeper.distance < KEEP_OFF;
    let waitingSince = Date.now();
    /** Running along a path, because there is no open ground behind. */
    let fleeing = false;
    let hits = 0;
    try {
      while (Date.now() < deadline) {
        ctx.checkpoint();
        const [mobs, self] = await Promise.all([hostiles(rt, 20), rt.body.self()]);
        const c = mobs.find((m) => m.uuid === creeper.uuid);
        if (!c) {
          if (hits > 0) ctx.log(`the creeper is gone after ${hits} hit${hits === 1 ? "" : "s"}`);
          break;
        }
        if (c.distance < KEEP_OFF) retreating = true;
        else if (retreating && c.distance > FUSE_OUT) {
          retreating = false;
          waitingSince = Date.now();
        }

        if (retreating) {
          if (!fleeing || !(await rt.body.navStatus()).active) {
            fleeing = false;
            if (await clearBehind(rt, self, c)) {
              // Walking backwards is faster than a creeper and keeps it in view.
              await Promise.all([rt.body.lookAt({ x: c.x, y: c.y + 1.2, z: c.z }), rt.body.setInput({ forward: false, back: true })]);
            } else {
              await rt.body.stopMoving();
              fleeing = await flee(rt, self, c);
            }
          }
        } else {
          if (fleeing) await rt.body.navStop();
          fleeing = false;
          const waited = Date.now() - waitingSince;
          // It does not come after us any more.
          if (waited > 8000 && c.distance > CREEPER_NEAR) break;
          await rt.body.lookAt({ x: c.x, y: c.y + 1.2, z: c.z });
          // It has not noticed us and may stand where the work is: go and get it.
          const approach = waited > 1500 && (await clearAhead(rt, self, c));
          await rt.body.setInput({ back: false, forward: approach });
        }

        const target = c.distance <= MELEE ? c : mobs.find((m) => m.distance <= MELEE && !isCreeper(m) && !NEUTRAL.test(m.type));
        if (target && this.ready) {
          this.readyAt = Date.now() + cooldownMs(weapon ?? inHand(inv));
          // Not awaited: the answer takes a moment, and the retreat must go on meanwhile.
          void rt.body.attack(target.uuid).then(
            (r) => {
              if (r.ok !== false && target === c) hits++;
            },
            () => undefined,
          );
        }
        await ctx.sleep(40);
      }
    } finally {
      await rt.body.stopMoving().catch(() => undefined);
      await rt.body.navStop().catch(() => undefined);
      if (weapon && weapon.slot !== inv.selectedSlot) await rt.body.selectHotbar(inv.selectedSlot).catch(() => undefined);
    }
  }
}

/** Unit vector on the ground from `from` to `to`. */
function heading(from: Pos, to: Pos): { x: number; z: number } {
  const h = Math.hypot(to.x - from.x, to.z - from.z) || 1;
  return { x: (to.x - from.x) / h, z: (to.z - from.z) / h };
}

/** Is there level, open ground for the next steps straight away from `threat`? */
export const clearBehind = (rt: AgentRuntime, self: Pos, threat: Pos): Promise<boolean> => clearSteps(rt, self, heading(threat, self));

/** The same for the next steps toward `goal`. */
const clearAhead = (rt: AgentRuntime, self: Pos, goal: Pos): Promise<boolean> => clearSteps(rt, self, heading(self, goal));

async function clearSteps(rt: AgentRuntime, self: Pos, dir: { x: number; z: number }): Promise<boolean> {
  const cells: Pos[] = [];
  for (const d of [0.8, 1.6, 2.4]) {
    const x = Math.floor(self.x + dir.x * d);
    const z = Math.floor(self.z + dir.z * d);
    for (const dy of [0, 1, -1]) cells.push({ x, y: Math.floor(self.y + 0.2) + dy, z });
  }
  const probes = await rt.body.blocks(cells);
  const open = (i: number) => {
    const b = probes[i];
    return !!b?.loaded && (b.air || (b.height ?? 1) === 0) && !/lava|fire|water/.test(b.id ?? "");
  };
  const ground = (i: number) => {
    const b = probes[i];
    return !!b?.loaded && !b.air && (b.height ?? 1) > 0 && !/magma|cactus|campfire/.test(b.id ?? "");
  };
  return [0, 3, 6].every((i) => open(i) && open(i + 1) && ground(i + 2));
}

/** Start running to a spot away from `threat`; false when no way out was found. */
async function flee(rt: AgentRuntime, self: Pos, threat: Pos): Promise<boolean> {
  const away = heading(threat, self);
  for (const deg of [0, 45, -45, 90, -90]) {
    const a = (deg * Math.PI) / 180;
    const x = away.x * Math.cos(a) - away.z * Math.sin(a);
    const z = away.x * Math.sin(a) + away.z * Math.cos(a);
    const goal = { x: Math.floor(self.x + x * 10), y: Math.floor(self.y), z: Math.floor(self.z + z * 10) };
    if (distance(goal, threat) <= distance(self, threat)) continue;
    try {
      await rt.body.pathTo(goal, { reachRadius: 3, sprint: true, timeoutSeconds: 8, allowDig: false, allowPillar: false });
      return true;
    } catch (err) {
      if (!(err instanceof BridgeError) || err.code !== "not_found") throw err;
    }
  }
  return false;
}
