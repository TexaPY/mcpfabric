/**
 * Reflexes between jobs. A job eats, fights back and comes up for air, but a player standing idle
 * between two jobs did nothing: one night it drowned twice in a river and was killed by a spider
 * while waiting for its next order. The idle guard looks around every second and, when nothing else
 * holds the body, starts a short job that defends or swims up, then lets go again.
 *
 * With night-home on, a player left idle at night also walks back to its remembered home and
 * sleeps there, unless another player is near: it does not leave a friend it plays with.
 */
import { DAWN, DUSK, sleepTillMorning } from "./chores.js";
import { distance, fmtPos } from "./format.js";
import { JobFailure } from "./jobs.js";
import { travel } from "./skills.js";
import { Guard, hostiles, NEUTRAL, surfaceForAir } from "./survival.js";
import type { AgentRuntime } from "./runtime.js";

/** How close a monster must be to be answered while idle. */
const IDLE_REACT = 6;
/** The defence ends after this long without anything hostile close. */
const CALM_MS = 5000;
/** A monster that stays near without coming close ends the defence after this long. */
const STANDOFF_MS = 15_000;
const MAX_MS = 60_000;
/** Night-home waits this long with nothing to do before it goes home. */
const NIGHT_IDLE_MS = 30_000;
/** Another player this close keeps the player where it is at night. */
const FRIEND_NEAR = 24;
/** Home is only walked to from this far at most. */
const HOME_RANGE = 1500;

export class IdleGuard {
  private timer?: ReturnType<typeof setInterval>;
  private busy = false;
  private lastHealth?: number;
  /** Why the last look around failed, for the idle_guard tool to report. */
  lastError?: string;
  /** Go home and sleep when left idle at night. */
  nightHome = false;
  /** How long night-home waits idle before it goes; tests shorten it. */
  nightIdleMs = NIGHT_IDLE_MS;
  /** Since when nothing held the body. */
  private idleSince = Date.now();
  /** Night-home already went (or gave up) this night. */
  private nightDone = false;

  constructor(private readonly rt: AgentRuntime, private readonly everyMs = 1000) {}

  get on(): boolean {
    return this.timer !== undefined;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.everyMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** One look around; exported for tests. */
  async tick(): Promise<string | undefined> {
    if (this.rt.jobs.running() || this.rt.jobs.isHeld()) this.idleSince = Date.now();
    if (this.busy || this.rt.jobs.running() || this.rt.jobs.isHeld()) return undefined;
    this.busy = true;
    try {
      const self = await this.rt.body.self();
      if (self.health <= 0 || self.gameMode === "creative" || self.gameMode === "spectator") return undefined;
      const hurt = this.lastHealth !== undefined && self.health < this.lastHealth;
      this.lastHealth = self.health;
      const drowning = self.inWater && self.air !== undefined && self.air < 150;
      // Neutral ones (a spider by day, an enderman) are left alone unless they hurt us.
      const near = drowning ? [] : (await hostiles(this.rt, IDLE_REACT)).filter((m) => hurt || !NEUTRAL.test(m.type));
      if (!drowning && !hurt && near.length === 0) return this.nightHome ? await this.goHomeAtNight(self) : undefined;
      const why = drowning ? "out of breath" : near[0] ? `${near[0].type.replace("minecraft:", "")} close` : "took damage";
      this.rt.jobs.start("reflex", `idle: ${why}`, async (ctx) => {
        if (await surfaceForAir(this.rt, ctx)) return "came up for air";
        const guard = new Guard(this.rt, ctx);
        let fights = 0;
        let calmSince = Date.now();
        let lastFight = Date.now();
        const until = Date.now() + MAX_MS;
        // Ends when it is calm, or when what is near keeps away (stuck behind water, a fence...).
        while (Date.now() - calmSince < CALM_MS && Date.now() - lastFight < STANDOFF_MS && Date.now() < until) {
          ctx.checkpoint();
          ctx.progress(`on guard while idle, ${fights} fight${fights === 1 ? "" : "s"}`);
          if ((await guard.check()) === "moved") {
            fights++;
            calmSince = lastFight = Date.now();
          } else if ((await hostiles(this.rt, IDLE_REACT)).some((m) => !NEUTRAL.test(m.type))) {
            calmSince = Date.now();
          }
          await ctx.sleep(250);
        }
        return `defended itself while idle (${fights} fight${fights === 1 ? "" : "s"})`;
      });
      return why;
    } catch (err) {
      this.lastError = (err as Error).message; // not in a world, bridge away, paused: try again next time
      return undefined;
    } finally {
      this.busy = false;
    }
  }

  /** At night, after a while with nothing to do and nobody around, walk home and sleep. */
  private async goHomeAtNight(self: Awaited<ReturnType<AgentRuntime["body"]["self"]>>): Promise<string | undefined> {
    const t = await this.rt.body.time();
    const night = t.dayTime >= DUSK && t.dayTime < DAWN;
    if (!night) {
      this.nightDone = false;
      return undefined;
    }
    if (this.nightDone || Date.now() - this.idleSince < this.nightIdleMs || self.sleeping) return undefined;
    if (self.dimension !== "minecraft:overworld") return undefined;
    if ((await this.rt.body.entities(FRIEND_NEAR, ["player"])).length > 0) return undefined;
    const world = await this.rt.world();
    const home = this.rt.memory
      .recall(world, { near: { x: self.x, y: self.y, z: self.z, dim: self.dimension }, radius: HOME_RANGE, limit: 100 })
      .filter((s) => s.memory.pos && (s.memory.tags.includes("home") || s.memory.tags.includes("base")))
      .sort((a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity))[0]?.memory;
    this.nightDone = true;
    if (!home?.pos) return undefined;
    const pos = home.pos;
    this.rt.jobs.start("reflex", `night: home to sleep @ ${fmtPos(pos)}`, async (ctx) => {
      if (distance(await this.rt.body.self(), pos) > 6) await travel(this.rt, ctx, pos, { reach: 3 });
      try {
        return `went home (${home.title}) and ${await sleepTillMorning(this.rt, ctx)}`;
      } catch (err) {
        if (!(err instanceof JobFailure)) throw err;
        return `went home (${home.title}); could not sleep: ${err.message}`;
      }
    });
    return "night: going home";
  }
}
