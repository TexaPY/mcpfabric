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
export async function vitals(rt: AgentRuntime, ctx: JobContext, minHealth: number): Promise<SelfState> {
  let s = await rt.body.self();
  if (!mortal(s)) return s;
  const wantsFood = () => s.food <= HUNGRY || (s.health <= s.maxHealth - 4 && s.food < REGEN_FOOD);
  for (let bites = 0; bites < 6 && wantsFood(); bites++) {
    if (!(await eatOnce(rt, ctx))) break;
    s = await rt.body.self();
  }
  if (s.health > minHealth) return s;

  const enough = Math.min(minHealth + 6, s.maxHealth);
  const deadline = Date.now() + 60_000;
  let rested = false;
  while (s.health < enough && s.food >= REGEN_FOOD && Date.now() < deadline) {
    if ((await hostiles(rt, 12)).length > 0) break;
    if (!rested) ctx.log(`resting: health ${s.health.toFixed(0)}/${s.maxHealth.toFixed(0)}`);
    rested = true;
    ctx.progress(`resting until health ${enough.toFixed(0)} (${s.health.toFixed(0)} now)`);
    await ctx.sleep(1000);
    if (s.food < REGEN_FOOD + 1) await eatOnce(rt, ctx);
    s = await rt.body.self();
  }
  if (s.health <= minHealth) {
    throw new JobFailure(
      `stopped for safety: health ${s.health.toFixed(0)}/${s.maxHealth.toFixed(0)} (limit ${minHealth}), food ${s.food}/20 — retreat, eat or heal first`,
    );
  }
  return s;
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
const isCreeper = (e: NearbyEntity) => /:creeper$/.test(e.type);
/** A creeper lights its fuse within 3 blocks; it goes out when the target is more than 7 away. */
const CREEPER_NEAR = 6.5;
const FUSE_OUT = 7.3;
/** Start backing off here: a little outside the reach, so the hit lands on the way out. */
const KEEP_OFF = 3.6;

async function hostiles(rt: AgentRuntime, radius: number): Promise<NearbyEntity[]> {
  try {
    return await rt.body.entities(radius, ["hostile"]);
  } catch {
    return []; // perception unavailable (older mod): no reflexes
  }
}

/** What the guard did: hit a mob, or left its spot because of a creeper (navigation and mining were stopped). */
export type GuardAction = "hit" | "moved" | undefined;

/**
 * Self-defence reflex for jobs: hit hostile mobs in melee range with the best weapon of the hotbar,
 * and keep creepers at a distance. Mobs otherwise push the bot around until navigation gives up.
 */
export class Guard {
  private lastLook = 0;
  private readyAt = 0;
  private health?: number;

  constructor(
    private readonly rt: AgentRuntime,
    private readonly ctx: JobContext,
  ) {}

  /** React to what is close. Cheap to call often: it looks around at most four times a second. */
  async check(): Promise<GuardAction> {
    const now = Date.now();
    if (now - this.lastLook < 250) return undefined;
    this.lastLook = now;
    const mobs = await hostiles(this.rt, 8);
    if (await this.avoidCreeper(mobs)) return "moved";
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
    if (!(await this.strike(target))) return undefined;
    this.ctx.log(`hit ${shortId(target.type)} @ ${fmtPos(target)}`);
    return "hit";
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
      return false;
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
    for (const dy of [0, 1, -1]) cells.push({ x, y: Math.floor(self.y + 0.01) + dy, z });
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
