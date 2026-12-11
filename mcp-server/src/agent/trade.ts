/**
 * Trading with villagers: open a villager's screen, read its offers, remember them, and run a trade
 * as many times as the price allows. Without a wish it only looks at the villagers around and
 * writes their offers down, so the good ones can be found again.
 */
import type { NearbyEntity, TradeOffer } from "./body.js";
import { fmtItems, fmtPos, fullId, shortId } from "./format.js";
import { JobFailure, type JobContext } from "./jobs.js";
import type { AgentRuntime } from "./runtime.js";
import { itemDelta, travel } from "./skills.js";
import { waitFor } from "./survival.js";

const TRADERS = /:(villager|wandering_trader)$/;

export interface TradeOptions {
  /** Buy this (the result of the offer), e.g. "enchanted_book" or "emerald". */
  want?: string;
  /** Pay with this (the price of the offer), e.g. "wheat". */
  give?: string;
  /** At most this many trades in all. */
  times?: number;
  radius?: number;
}

const fmtOffer = (o: TradeOffer): string =>
  `${o.costA.count} ${shortId(o.costA.id)}${o.costB ? ` + ${o.costB.count} ${shortId(o.costB.id)}` : ""} → ${o.result.count} ${shortId(o.result.id)}${o.outOfStock ? " (sold out)" : ""}`;

/** Whether an offer is what was asked for. */
export function offerMatches(o: TradeOffer, opts: Pick<TradeOptions, "want" | "give">): boolean {
  const want = opts.want ? fullId(opts.want) : undefined;
  const give = opts.give ? fullId(opts.give) : undefined;
  if (want && o.result.id !== want) return false;
  if (give && o.costA.id !== give && o.costB?.id !== give) return false;
  return true;
}

/** Whether the bag pays for the offer once. */
const affordable = (o: TradeOffer, have: Record<string, number>): boolean =>
  (have[o.costA.id] ?? 0) >= o.costA.count && (!o.costB || (have[o.costB.id] ?? 0) >= o.costB.count);

export async function trade(rt: AgentRuntime, ctx: JobContext, opts: TradeOptions = {}): Promise<string> {
  const radius = opts.radius ?? 32;
  const asked = opts.want !== undefined || opts.give !== undefined;
  const limit = opts.times ?? (asked ? 64 : 0);
  const traders = (await rt.body.entities(radius, ["passive"])).filter((e) => TRADERS.test(e.type) && !e.baby).sort((a, b) => a.distance - b.distance);
  if (traders.length === 0) throw new JobFailure(`no villager within ${radius}m`);
  const world = await rt.world();
  const dim = (await rt.body.self()).dimension;
  const before = await rt.body.itemCounts();
  const seen: string[] = [];
  let done = 0;
  for (const v of traders.slice(0, 8)) {
    if (asked && done >= limit) break;
    ctx.checkpoint();
    const offers = await openTrades(rt, ctx, v);
    if (!offers) continue;
    const line = `${shortId(v.type)} @ ${fmtPos(v)}: ${offers.map(fmtOffer).join("; ")}`;
    seen.push(line);
    const spot = { dim, x: Math.floor(v.x), y: Math.floor(v.y), z: Math.floor(v.z) };
    if (!rt.memory.findAt(world, spot, ["place"])) {
      rt.memory.add(world, { kind: "place", title: `villager trades: ${offers.map(fmtOffer).join("; ").slice(0, 300)}`, tags: ["villager", "trade"], pos: spot, importance: 0.5 });
    }
    if (asked) {
      for (const o of offers.filter((x) => offerMatches(x, opts) && !x.outOfStock)) {
        while (done < limit) {
          ctx.checkpoint();
          // The price may sit in the two input slots already: they count as paid for.
          const counts = await rt.body.itemCounts();
          for (const s of (await rt.body.containerState()).slots) if (s.slot < 2) counts[s.id] = (counts[s.id] ?? 0) + s.count;
          if (!affordable(o, counts)) break;
          const st = await rt.body.selectTrade(o.index);
          await ctx.sleep(250);
          const ready = (await rt.body.containerState()).slots.find((s) => s.slot === 2) ?? st.slots.find((s) => s.slot === 2);
          if (!ready) break;
          const had = (await rt.body.itemCounts())[o.result.id] ?? 0;
          // A shift-click trades as often as the price, the stock and the bag allow: only when that is not too many.
          const live = st.offers?.find((x) => x.index === o.index) ?? o;
          const most = Math.min(
            Math.floor((counts[o.costA.id] ?? 0) / o.costA.count),
            o.costB ? Math.floor((counts[o.costB.id] ?? 0) / o.costB.count) : Infinity,
            live.maxUses - live.uses,
          );
          if (most <= limit - done) await rt.body.containerClick(2, "quick_move");
          else if (!(await takeOne(rt))) break;
          await ctx.sleep(250);
          const gained = ((await rt.body.itemCounts())[o.result.id] ?? 0) - had;
          if (gained <= 0) break;
          done += Math.max(1, Math.round(gained / o.result.count));
          ctx.progress(`traded ${done}×: ${fmtOffer(o)}`);
          const now = (await rt.body.containerState()).offers?.find((x) => x.index === o.index);
          if (now?.outOfStock) break;
        }
      }
    }
    await rt.body.containerClose();
  }
  if (!asked) {
    if (seen.length === 0) throw new JobFailure("no villager would open its trades (a baby, asleep or busy)");
    return `looked at ${seen.length} trader${seen.length === 1 ? "" : "s"} and remembered their offers:\n${seen.join("\n")}`;
  }
  const got = itemDelta(before, await rt.body.itemCounts());
  if (done === 0) {
    const what = [opts.give && `paying with ${shortId(fullId(opts.give))}`, opts.want && `for ${shortId(fullId(opts.want))}`].filter(Boolean).join(" ");
    throw new JobFailure(`no trade ${what} that the bag can pay for${seen.length ? `; offers seen:\n${seen.join("\n")}` : ""}`);
  }
  return `traded ${done} time${done === 1 ? "" : "s"}, got ${fmtItems(got, 20)}`;
}

/** One trade: pick the result up and put it into a free bag slot (the trading menu has 3 slots of its own). */
async function takeOne(rt: AgentRuntime): Promise<boolean> {
  const inv = await rt.body.inventory();
  const used = new Set([...inv.hotbar, ...inv.main].map((s) => s.slot));
  const free = [...Array(36).keys()].find((s) => !used.has(s));
  if (free === undefined) return false;
  await rt.body.containerClick(2, "pickup");
  await rt.body.containerClick(3 + (free < 9 ? 27 + free : free - 9), "pickup");
  return true;
}

/** Walk to a trader and open its screen; undefined when it will not trade. */
async function openTrades(rt: AgentRuntime, ctx: JobContext, v: NearbyEntity): Promise<TradeOffer[] | undefined> {
  if (v.distance > 2.5) {
    try {
      await travel(rt, ctx, v, { reach: 2, sprint: true });
    } catch (err) {
      if (!(err instanceof JobFailure)) throw err;
      ctx.log(`could not reach the ${shortId(v.type)} @ ${fmtPos(v)}: ${err.message}`);
      return undefined;
    }
  }
  const now = (await rt.body.entities(8, ["passive"])).find((e) => e.uuid === v.uuid) ?? v;
  await rt.body.lookAt({ x: now.x, y: now.y + 1.4, z: now.z });
  await rt.body.useEntity(v.uuid);
  let offers: TradeOffer[] | undefined;
  await waitFor(ctx, async () => {
    const st = await rt.body.containerState();
    offers = st.open ? st.offers : undefined;
    return offers !== undefined;
  }, 3000, 250);
  if (!offers || offers.length === 0) {
    await rt.body.containerClose();
    ctx.log(`the ${shortId(v.type)} @ ${fmtPos(v)} has no trades for us (unemployed, a nitwit or asleep)`);
    return undefined;
  }
  return offers;
}
