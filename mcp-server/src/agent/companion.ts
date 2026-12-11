/**
 * A companion for one friend, named by MCPFABRIC_OWNER: the player plays alongside them without a
 * model in the loop.
 *
 * - Chat: a line of theirs that starts with the prefix ("claude gel", "claude bana 16 odun getir")
 *   is parsed into a job: come, follow, stop, go home, sleep, give, collect, mine, sort the chests,
 *   store, tend the farm, trade, a Nether trip. Lines it does not understand are left to a model
 *   that listens (listen_to_player); with nobody listening it says what it understands.
 * - Bodyguard: monsters close to the friend are fought, a friend low on health is handed food, and
 *   a friend who walks off is followed.
 * - When the friend dies, it fetches what they dropped and brings it back to them.
 * - Routine: once a day at home it tends the farm, breeds the animals and puts things away.
 *
 * Only the friend's own chat counts. Another player's words are never acted on. The friend's state
 * (position, health, death spot) comes from the server, so the player has to host the world (LAN)
 * or the server must run the mod.
 */
import { stripPrefix } from "../channel.js";
import type { NearbyEntity, PlayerInfo } from "./body.js";
import { DUSK, follow, giveItems, sleepTillMorning, standGuard } from "./chores.js";
import { animalPen, buildHouse, findVillage } from "./places.js";
import { distance, fmtItems, fmtPos, fullId, shortId, type Pos } from "./format.js";
import { breed, farm, fenceHome, fetchItem, findHome, lightBase, makeArmor, mineTrips, smeltAll, sortChests, store } from "./homestead.js";
import { fish } from "./fish.js";
import { JobFailure, type Job, type JobContext } from "./jobs.js";
import type { AgentRuntime } from "./runtime.js";
import { collect, itemDelta, pickUpDrops, totalItems, travel } from "./skills.js";
import { Guard, hostiles, isFood, NEUTRAL, waitFor } from "./survival.js";
import { trade } from "./trade.js";

// ----- what the friend can say ------------------------------------------------------------------

/** An item asked for by name: what counts as it in the bag, and how to get more. */
export interface ItemWord {
  label: string;
  match: (id: string) => boolean;
  /** Taken from the chests first. */
  fetch: string;
  /** Else gathered from these blocks. */
  collect?: string[];
  /** How many when no number is said. */
  dflt: number;
}

const LOGS = ["oak_log", "birch_log", "spruce_log", "jungle_log", "acacia_log", "dark_oak_log", "mangrove_log", "cherry_log"];
const exact = (id: string) => (x: string) => x === fullId(id);

const WORDS: [RegExp, ItemWord][] = [
  [/^(odun|kütük|log|wood)/, { label: "odun", match: (x) => /_(log|stem)$/.test(x), fetch: "oak_log", collect: LOGS, dflt: 16 }],
  [/^(tahta|kalas|plank)/, { label: "tahta", match: (x) => /_planks$/.test(x), fetch: "oak_planks", dflt: 16 }],
  [/^(taş|cobble|stone)/, { label: "taş", match: exact("cobblestone"), fetch: "cobblestone", collect: ["stone", "cobblestone"], dflt: 32 }],
  [/^(kömür|coal)/, { label: "kömür", match: (x) => /:(coal|charcoal)$/.test(x), fetch: "coal", collect: ["coal_ore", "deepslate_coal_ore"], dflt: 8 }],
  [/^(demir|iron)/, { label: "demir", match: exact("iron_ingot"), fetch: "iron_ingot", dflt: 4 }],
  [/^(elmas|diamond)/, { label: "elmas", match: exact("diamond"), fetch: "diamond", dflt: 1 }],
  [/^(altın|gold)/, { label: "altın", match: exact("gold_ingot"), fetch: "gold_ingot", dflt: 4 }],
  [/^(zümrüt|emerald)/, { label: "zümrüt", match: exact("emerald"), fetch: "emerald", dflt: 4 }],
  [/^(ekmek|bread)/, { label: "ekmek", match: exact("bread"), fetch: "bread", dflt: 8 }],
  [/^(yemek|yiyecek|food)/, { label: "yemek", match: (x) => isFood(x), fetch: "bread", dflt: 8 }],
  [/^(et|biftek|steak|beef)/, { label: "et", match: (x) => /:cooked_(beef|porkchop|mutton|chicken)$/.test(x), fetch: "cooked_beef", dflt: 8 }],
  [/^(meşale|torch)/, { label: "meşale", match: exact("torch"), fetch: "torch", dflt: 16 }],
  [/^(ok|arrow)/, { label: "ok", match: exact("arrow"), fetch: "arrow", dflt: 16 }],
  [/^(havuç|carrot)/, { label: "havuç", match: exact("carrot"), fetch: "carrot", dflt: 8 }],
  [/^(patates|potato)/, { label: "patates", match: (x) => /:(baked_)?potato$/.test(x), fetch: "baked_potato", dflt: 8 }],
  [/^(buğday|wheat)/, { label: "buğday", match: exact("wheat"), fetch: "wheat", dflt: 16 }],
  [/^(kum|sand)/, { label: "kum", match: exact("sand"), fetch: "sand", collect: ["sand"], dflt: 32 }],
  [/^(toprak|dirt)/, { label: "toprak", match: exact("dirt"), fetch: "dirt", collect: ["dirt", "grass_block"], dflt: 32 }],
  [/^(cam|glass)/, { label: "cam", match: exact("glass"), fetch: "glass", dflt: 16 }],
  [/^(yün|wool)/, { label: "yün", match: (x) => /_wool$/.test(x), fetch: "white_wool", dflt: 8 }],
  [/^(kemik|bone)/, { label: "kemik", match: exact("bone"), fetch: "bone", dflt: 8 }],
  [/^(ip|string)/, { label: "ip", match: exact("string"), fetch: "string", dflt: 8 }],
  [/^(elma|apple)/, { label: "elma", match: exact("apple"), fetch: "apple", dflt: 4 }],
  [/^(obsidyen|obsidian)/, { label: "obsidyen", match: exact("obsidian"), fetch: "obsidian", dflt: 10 }],
];

/** The item a word names: a known word, else an item id as written ("oak_sapling"). */
export function itemWord(text: string): ItemWord | undefined {
  const t = text.trim();
  if (!t) return undefined;
  for (const [re, w] of WORDS) if (re.test(t)) return w;
  const id = t.split(/\s+/)[0]!;
  if (!/^[a-z0-9_:]+$/.test(id)) return undefined;
  return { label: shortId(fullId(id)), match: exact(id), fetch: id, dflt: 1 };
}

const NUMBERS: Record<string, number> = { bir: 1, iki: 2, üç: 3, dört: 4, beş: 5, altı: 6, yedi: 7, sekiz: 8, dokuz: 9, on: 10, yirmi: 20, otuz: 30, kırk: 40, elli: 50, deste: 64, stack: 64, a: 1, one: 1, two: 2, three: 3, ten: 10 };

export type Command =
  | { kind: "help" }
  | { kind: "stop" }
  | { kind: "come" }
  | { kind: "follow" }
  | { kind: "home" }
  | { kind: "sleep" }
  | { kind: "guard"; on: boolean }
  | { kind: "routine"; on: boolean }
  | { kind: "give"; item: ItemWord; count: number }
  | { kind: "collect"; item: ItemWord; count: number }
  | { kind: "mine" }
  | { kind: "sort" }
  | { kind: "store" }
  | { kind: "farm" }
  | { kind: "trade"; want?: ItemWord }
  | { kind: "light" }
  | { kind: "village" }
  | { kind: "house" }
  | { kind: "pen" }
  | { kind: "wait" }
  | { kind: "smelt" }
  | { kind: "armor"; forMe: boolean }
  | { kind: "fish" }
  | { kind: "fence" }
  | { kind: "where" }
  | { kind: "status" }
  | { kind: "bag" };

/** "16 odun", "bir deste taş", "odun" → count and the rest. */
function countAndRest(text: string): { count?: number; rest: string } {
  const words = text.trim().split(/\s+/);
  let count: number | undefined;
  while (words.length > 1) {
    const w = words[0]!;
    if (/^\d+$/.test(w)) count = Math.min(2304, Number(w));
    else if (w in NUMBERS) count = NUMBERS[w];
    else if (!/^(tane|adet|of|some|biraz)$/.test(w)) break;
    words.shift();
  }
  return { count, rest: words.join(" ") };
}

/** What a line of the friend's chat (prefix already off) asks for; undefined when it is not understood. */
export function parseCommand(line: string): Command | undefined {
  const t = line.toLocaleLowerCase("tr-TR").replace(/[.!?,]+/g, " ").replace(/\s+/g, " ").trim();
  if (!t) return undefined;
  if (/^(yardım|komutlar|help|ne yapabilirsin)/.test(t)) return { kind: "help" };
  if (/(nerede|neredesin|konumun|where are you)/.test(t)) return { kind: "where" };
  if (/(çanta|envanter|neyin var|ne var sende|inventory|what do you have)/.test(t)) return { kind: "bag" };
  if (/^(durum|nasılsın|naber|iyi misin|can\b|status|how are you)/.test(t)) return { kind: "status" };
  if (/(koruma\p{L}* (bırak|kapat|dur)|guard off|stop guarding)/u.test(t)) return { kind: "guard", on: false };
  if (/(beni koru|koru(ma)?\p{L}* (aç|başla)|^koru$|guard me|guard on|bodyguard)/u.test(t)) return { kind: "guard", on: true };
  if (/rutin\p{L}* (kapat|bırak|dur)|routine off/u.test(t)) return { kind: "routine", on: false };
  if (/rutin\p{L}* (aç|başla)|^rutin$|routine on|daily routine/u.test(t)) return { kind: "routine", on: true };
  if (/^(dur|bekle|stop|iptal|vazgeç|cancel)\b/.test(t)) return { kind: "stop" };
  if (/(takip et|peşimden gel|beni takip|arkamdan gel|follow)/.test(t)) return { kind: "follow" };
  if (/^(gel|buraya gel|yanıma gel|come( here)?)$/.test(t) || /(yanıma gel|buraya gel)/.test(t)) return { kind: "come" };
  if (/(uyu|yat |^yat$|sleep)/.test(t)) return { kind: "sleep" };
  if (/(eve (dön|git|gel)|evine dön|go home|^home$)/.test(t)) return { kind: "home" };
  if (/(sandık\p{L}* düzenle|düzenle|sort( the)? chests|^sort$)/u.test(t)) return { kind: "sort" };
  if (/(sandığa koy|eşya\p{L}* (koy|yerleştir)|^store|put (it|things) away)/u.test(t)) return { kind: "store" };
  if (/(köy bul|köy ara|find (a )?village)/.test(t)) return { kind: "village" };
  if (/(ev yap|ev kur|build (a )?house)/.test(t)) return { kind: "house" };
  if (/(ağıl|hayvan\p{L}* topla|animal pen|\bpen\b)/u.test(t)) return { kind: "pen" };
  if (/(burada bekle|nöbet tut|burayı koru|wait here|guard here)/.test(t)) return { kind: "wait" };
  if (/(\berit|madenleri pişir|^smelt)/.test(t)) return { kind: "smelt" };
  if (/(zırh\p{L}* (yap|giy|ver)|make .*armou?r|^armou?r)/u.test(t)) return { kind: "armor", forMe: !/(bana|\bme\b)/.test(t) || /(kendine|giy|yourself)/.test(t) };
  if (/(balık tut|go fishing|^fish$)/.test(t)) return { kind: "fish" };
  if (/(çit çek|çit yap|çitle|fence (it|the|in|around))/.test(t)) return { kind: "fence" };
  if (/(tarla|hasat|farm)/.test(t)) return { kind: "farm" };
  if (/(meşale\p{L}* (koy|dik)|aydınlat|light (up )?the base|place torches)/u.test(t)) return { kind: "light" };
  if (/(madene|maden|mine|go mining)/.test(t)) return { kind: "mine" };
  const tr = /^(?:köylü\p{L}*\s+)?takas\p{L}*\s*(?:yap)?\s*(.*?)(?:\s+(?:için|al))?$/u.exec(t) ?? /^trade\s*(?:for\s+)?(.*)$/.exec(t);
  if (tr) return { kind: "trade", ...(tr[1] && itemWord(tr[1]) ? { want: itemWord(tr[1])! } : {}) };
  // "bana 16 odun getir", "16 odun ver", "give me 16 bread", "bring 8 torches"
  let m = /^(?:bana\s+)?(.+?)\s+(getir|ver|at|yolla)(?:\s+bana)?$/.exec(t) ?? /^(?:give|bring)(?: me)?\s+(.+)$/.exec(t);
  if (m) {
    const { count, rest } = countAndRest(m[1]!);
    const item = itemWord(rest);
    if (item) return { kind: "give", item, count: count ?? item.dflt };
  }
  m = /^(.+?)\s+(topla|kes|kaz|çıkar)$/.exec(t) ?? /^(?:collect|gather|get)\s+(.+)$/.exec(t);
  if (m) {
    const { count, rest } = countAndRest(m[1]!);
    const item = itemWord(rest);
    if (item?.collect) return { kind: "collect", item, count: count ?? item.dflt };
  }
  return undefined;
}

// ----- what it says -----------------------------------------------------------------------------

const TR = {
  help: "Şunları anlıyorum: gel, takip et, dur, eve dön, uyu, beni koru / korumayı bırak, bana 16 odun getir, 32 taş topla, madene git, sandıkları düzenle, eşyaları koy, tarla, meşale koy, erit, bana zırh yap, balık tut, çit çek, köy bul, ev yap, ağıl yap, burada bekle, takas, rutin aç / kapat, neredesin, durum, çantan.",
  unknown: "Bunu anlamadım. 'yardım' yazarsan ne yapabildiğimi söylerim.",
  busy: (what: string) => `Şu an başka bir iş yapıyorum (${what}). Önce 'dur' de.`,
  ok: "Tamam!",
  stopped: "Durdum.",
  nothingToStop: "Zaten bir şey yapmıyorum.",
  coming: "Geliyorum!",
  following: "Peşindeyim!",
  goingHome: "Eve gidiyorum.",
  noHome: "Ev neresi bilmiyorum.",
  sleeping: "Eve gidip uyuyorum.",
  guardOn: "Seni koruyorum!",
  guardOff: "Korumayı bıraktım.",
  routineOn: "Her gün tarlaya, hayvanlara ve sandıklara bakacağım.",
  routineOff: "Günlük işleri bıraktım.",
  give: (n: number, what: string) => `${n} ${what} getiriyorum.`,
  collect: (n: number, what: string) => `${n} ${what} topluyorum.`,
  mine: "Madene iniyorum, dolunca dönüp sandığa koyacağım.",
  sort: "Sandıkları düzenliyorum.",
  store: "Eşyaları sandıklara koyuyorum.",
  farm: "Tarlaya bakıyorum.",
  light: "Evin etrafına meşale koyuyorum.",
  smelt: "Madenleri eritiyorum.",
  village: "Köy aramaya çıkıyorum.",
  house: "Güneyime küçük bir ev yapıyorum.",
  pen: "Ağıl yapıp hayvanları topluyorum.",
  wait: "Burada nöbet tutuyorum (10 dakika).",
  armorMe: "Kendime zırh yapıyorum.",
  armorYou: "Sana zırh yapıyorum.",
  fish: "Balık tutmaya gidiyorum.",
  fence: "Evin etrafına çit çekiyorum.",
  trade: "Köylülere bakıyorum.",
  death: "Eşyalarını almaya gidiyorum!",
  deathOtherWorld: "Başka bir boyutta öldün, oraya gelemiyorum.",
  feed: "Canın azalmış, al yemek!",
  done: (r: string) => `Bitti: ${r}`,
  failed: (r: string) => `Olmadı: ${r}`,
  noServer: "Seni göremiyorum: dünyayı benim açmam lazım (LAN).",
  where: (at: string, away: string) => `Buradayım: ${at}${away}`,
  away: (n: number) => ` (sana ${n} blok uzakta)`,
  status: (hp: number, food: number, doing: string) => `Can ${hp}/20, tokluk ${food}/20. ${doing}`,
  idle: "Şu an boştayım.",
  doing: (what: string) => `Şu an: ${what}.`,
  bag: (items: string) => `Çantamda: ${items}`,
  emptyBag: "Çantam boş.",
};
type Lines = typeof TR;
const EN: Lines = {
  help: "I understand: come, follow, stop, go home, sleep, guard me / guard off, give me 16 oak_log, collect 32 stone, go mining, sort chests, store, farm, light the base, smelt, make me armor, fish, fence, find a village, build a house, animal pen, wait here, trade, routine on / off, where are you, status, inventory.",
  unknown: "I did not get that. Say 'help' to hear what I can do.",
  busy: (what) => `I am busy (${what}). Say 'stop' first.`,
  ok: "OK!",
  stopped: "Stopped.",
  nothingToStop: "I am not doing anything.",
  coming: "Coming!",
  following: "Right behind you!",
  goingHome: "Going home.",
  noHome: "I do not know where home is.",
  sleeping: "Going home to sleep.",
  guardOn: "I have your back!",
  guardOff: "No longer guarding you.",
  routineOn: "I will look after the farm, the animals and the chests every day.",
  routineOff: "Daily chores off.",
  give: (n, what) => `Bringing ${n} ${what}.`,
  collect: (n, what) => `Collecting ${n} ${what}.`,
  mine: "Going mining; I will store what I find.",
  sort: "Sorting the chests.",
  store: "Putting things away.",
  farm: "Tending the farm.",
  light: "Putting torches around the house.",
  smelt: "Smelting the ores.",
  village: "Off to look for a village.",
  house: "Building a small house south of me.",
  pen: "Building a pen and bringing the animals in.",
  wait: "Guarding this spot (10 minutes).",
  armorMe: "Making armor for myself.",
  armorYou: "Making armor for you.",
  fish: "Going fishing.",
  fence: "Fencing in the house.",
  trade: "Looking at the villagers' trades.",
  death: "Going to get your things!",
  deathOtherWorld: "You died in another dimension; I cannot follow there.",
  feed: "You are hurt, have some food!",
  done: (r) => `Done: ${r}`,
  failed: (r) => `That did not work: ${r}`,
  noServer: "I cannot see you: I need to host the world (LAN).",
  where: (at, away) => `I am at ${at}${away}`,
  away: (n) => ` (${n} blocks from you)`,
  status: (hp, food, doing) => `Health ${hp}/20, food ${food}/20. ${doing}`,
  idle: "Not doing anything right now.",
  doing: (what) => `Busy with: ${what}.`,
  bag: (items) => `In my bag: ${items}`,
  emptyBag: "My bag is empty.",
};

// ----- the companion ----------------------------------------------------------------------------

/** Monsters this close to the friend are fought. */
const DEFEND_RANGE = 8;
/** Farther than this, the friend is walked up to (with the guard on). */
const KEEP_NEAR = 12;
/** Farther than this, the friend is out of reach (teleported, flying off). */
const TOO_FAR = 64;
const FEED_HEALTH = 10;
const FEED_EVERY_MS = 45_000;
/** The friend is looked up this often. */
const OWNER_EVERY_MS = 2000;
/** The routine waits for this long with nothing to do. */
const ROUTINE_IDLE_MS = 60_000;
/** A model that listened this recently answers what the companion does not understand. */
const LISTENER_MS = 120_000;
const ANIMALS: [string, RegExp][] = [
  ["cow", /:cow$/],
  ["sheep", /:sheep$/],
  ["pig", /:pig$/],
  ["chicken", /:chicken$/],
];
/** Jobs the companion may cut short for something more pressing. */
const SOFT = new Set(["companion:come", "companion:follow", "companion:near", "companion:routine"]);

export interface CompanionOptions {
  owner?: string;
  prefixes?: string[];
  lang?: "tr" | "en";
  guard?: boolean;
  routine?: boolean;
}

export class Companion {
  owner?: string;
  prefixes: string[] = ["claude"];
  lang: "tr" | "en" = "en";
  guard = false;
  routine = false;
  /** When a model last listened to the player (listen_to_player). */
  listenedAt = 0;
  lastError?: string;
  /** How often the friend is looked up; tests shorten it. */
  friendEveryMs = OWNER_EVERY_MS;
  /** How long the routine waits idle; tests shorten it. */
  routineIdleMs = ROUTINE_IDLE_MS;
  private timer?: ReturnType<typeof setInterval>;
  private busy = false;
  private since?: number;
  private friend?: PlayerInfo;
  private friendAt = 0;
  private deathKey?: string;
  private pendingDeath?: Pos & { dimension: string };
  private fedAt = 0;
  private idleSince = Date.now();
  private routineDone = false;
  private mine = new Set<number>();
  private offEnd?: () => void;

  constructor(private readonly rt: AgentRuntime, private readonly everyMs = 1000) {}

  get on(): boolean {
    return this.timer !== undefined;
  }

  private get t(): Lines {
    return this.lang === "tr" ? TR : EN;
  }

  configure(opts: CompanionOptions): void {
    if (opts.owner !== undefined) this.owner = opts.owner.trim() || undefined;
    if (opts.prefixes?.length) this.prefixes = opts.prefixes;
    if (opts.lang) this.lang = opts.lang;
    if (opts.guard !== undefined) this.guard = opts.guard;
    if (opts.routine !== undefined) this.routine = opts.routine;
  }

  start(): void {
    if (this.timer || !this.owner) return;
    this.timer = setInterval(() => void this.tick(), this.everyMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** One round; exported for tests. Returns what it started, if anything. */
  async tick(): Promise<string | undefined> {
    if (this.busy || !this.owner) return undefined;
    this.busy = true;
    try {
      const said = await this.hear();
      if (said) return said;
      if (this.rt.jobs.running() || this.rt.jobs.isHeld()) {
        this.idleSince = Date.now();
        // A death outranks walking along.
        const cur = this.rt.jobs.running();
        if (!cur || !SOFT.has(cur.kind)) return undefined;
      }
      const friend = await this.lookAtFriend();
      if (!friend) return undefined;
      return (await this.afterDeath(friend)) ?? (await this.bodyguard(friend)) ?? (await this.dailyRoutine());
    } catch (err) {
      this.lastError = (err as Error).message;
      return undefined;
    } finally {
      this.busy = false;
    }
  }

  // ----- chat -----------------------------------------------------------------------------------

  /** Read the friend's new chat lines and act on the first command. */
  private async hear(): Promise<string | undefined> {
    if (this.since === undefined) {
      this.since = (await this.rt.body.events(["chat"], Number.MAX_SAFE_INTEGER, 1)).lastId;
      // The player's own name always works as the prefix: "Claude, come".
      const me = (await this.rt.body.session().catch(() => undefined))?.player;
      if (me && !this.prefixes.some((p) => p.toLowerCase() === me.toLowerCase())) this.prefixes = [...this.prefixes, me];
    }
    const { events, lastId } = await this.rt.body.events(["chat"], this.since);
    this.since = lastId;
    let did: string | undefined;
    for (const e of events) {
      const line = this.requestIn(e.data ?? {});
      if (line === undefined) continue;
      const cmd = parseCommand(line);
      if (!cmd) {
        if (Date.now() - this.listenedAt > LISTENER_MS) await this.say(this.t.unknown);
        continue;
      }
      did = (await this.obey(cmd)) ?? did;
    }
    return did;
  }

  /** The friend's line without the prefix, when it is a chat line of theirs that starts with it. */
  requestIn(d: Record<string, unknown>): string | undefined {
    if (d.kind !== "chat" || d.sender !== this.owner || typeof d.text !== "string") return undefined;
    for (const p of this.prefixes) {
      const rest = p === "" ? d.text.replace(/^<[^>]{1,40}>\s*/, "").trim() : stripPrefix(d.text, p);
      if (rest) return rest;
    }
    return undefined;
  }

  async say(text: string): Promise<void> {
    await this.rt.body.say(text.slice(0, 250)).catch(() => undefined);
  }

  /** Start what the command asks; returns a short note of it. */
  async obey(cmd: Command): Promise<string | undefined> {
    const t = this.t;
    const owner = this.owner!;
    switch (cmd.kind) {
      case "help":
        await this.say(t.help);
        return "help";
      case "where": {
        const self = await this.rt.body.self();
        const f = await this.rt.body.player(owner).catch(() => undefined);
        const away = f && f.dimension === self.dimension ? t.away(Math.round(distance(self, f))) : "";
        await this.say(t.where(`${fmtPos(self)}${self.dimension.endsWith("overworld") ? "" : ` (${shortId(self.dimension)})`}`, away));
        return "where";
      }
      case "status": {
        const self = await this.rt.body.self();
        const job = this.rt.jobs.running();
        await this.say(t.status(Math.round(self.health), self.food, job ? t.doing(job.summary) : t.idle));
        return "status";
      }
      case "bag": {
        const counts = await this.rt.body.itemCounts();
        const top = Object.fromEntries(Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 10));
        await this.say(Object.keys(top).length ? t.bag(fmtItems(top, 10)) : t.emptyBag);
        return "bag";
      }
      case "stop": {
        const job = await this.rt.jobs.cancel();
        await this.say(job ? t.stopped : t.nothingToStop);
        return "stop";
      }
      case "guard":
        this.guard = cmd.on;
        await this.say(cmd.on ? t.guardOn : t.guardOff);
        return `guard ${cmd.on ? "on" : "off"}`;
      case "routine":
        this.routine = cmd.on;
        this.routineDone = false;
        await this.say(cmd.on ? t.routineOn : t.routineOff);
        return `routine ${cmd.on ? "on" : "off"}`;
      case "come":
        return this.begin("come", `to ${owner}`, t.coming, async (ctx) => {
          const f = await this.friendNow();
          await travel(this.rt, ctx, f, { reach: 2.5, sprint: true });
          return `came to ${owner} @ ${fmtPos(f)}`;
        });
      case "follow":
        return this.begin("follow", owner, t.following, (ctx) => follow(this.rt, ctx, { name: owner, keep: 3, seconds: 1800 }));
      case "home":
      case "sleep": {
        const self = await this.rt.body.self();
        const home = await findHome(this.rt, self);
        if (!home?.pos) {
          await this.say(t.noHome);
          return undefined;
        }
        const pos = home.pos;
        return this.begin(cmd.kind, `${home.title} @ ${fmtPos(pos)}`, cmd.kind === "home" ? t.goingHome : t.sleeping, async (ctx) => {
          if (distance(await this.rt.body.self(), pos) > 4) await travel(this.rt, ctx, pos, { reach: 3 });
          return cmd.kind === "home" ? `home (${home.title})` : sleepTillMorning(this.rt, ctx);
        });
      }
      case "give":
        return this.begin("give", `${cmd.count} ${cmd.item.label} to ${owner}`, t.give(cmd.count, cmd.item.label), (ctx) => this.bring(ctx, cmd.item, cmd.count));
      case "collect":
        return this.begin("collect", `${cmd.count} ${cmd.item.label}`, t.collect(cmd.count, cmd.item.label), (ctx) =>
          collect(this.rt, ctx, { blocks: cmd.item.collect!, count: cmd.count, maxSeconds: 600 }),
        );
      case "mine":
        return this.begin("mine", "one trip", t.mine, (ctx) => mineTrips(this.rt, ctx, { trips: 1 }));
      case "sort":
        return this.begin("sort", "the chests at home", t.sort, async (ctx) => {
          await this.goHomeFirst(ctx, 12);
          return sortChests(this.rt, ctx, { radius: 16 });
        });
      case "store":
        return this.begin("store", "the bag", t.store, (ctx) => store(this.rt, ctx, {}));
      case "village":
        return this.begin("village", "find one", t.village, (ctx) => findVillage(this.rt, ctx, {}));
      case "house":
        return this.begin("house", "south of me", t.house, (ctx) => buildHouse(this.rt, ctx));
      case "pen":
        return this.begin("pen", "pen and animals", t.pen, (ctx) => animalPen(this.rt, ctx, {}));
      case "wait":
        return this.begin("wait", `guard where ${owner} stands`, t.wait, async (ctx) => {
          await this.walkToFriend(ctx);
          return standGuard(this.rt, ctx, { seconds: 600 });
        });
      case "smelt":
        return this.begin("smelt", "the raw ores", t.smelt, (ctx) => smeltAll(this.rt, ctx, { fromChests: true }));
      case "armor":
        return this.begin("armor", cmd.forMe ? "for me" : `for ${owner}`, cmd.forMe ? t.armorMe : t.armorYou, (ctx) =>
          makeArmor(this.rt, ctx, cmd.forMe ? {} : { forPlayer: owner }),
        );
      case "fish":
        return this.begin("fish", "8 catches", t.fish, (ctx) => fish(this.rt, ctx, { count: 8 }));
      case "fence":
        return this.begin("fence", "around home", t.fence, async (ctx) => {
          await this.goHomeFirst(ctx, 12);
          return fenceHome(this.rt, ctx, { radius: 12 });
        });
      case "light":
        return this.begin("light", "torches around home", t.light, (ctx) => lightBase(this.rt, ctx, { radius: 16 }));
      case "farm":
        return this.begin("farm", "the fields", t.farm, (ctx) => farm(this.rt, ctx, { radius: 24 }));
      case "trade":
        return this.begin("trade", cmd.want ? `for ${cmd.want.label}` : "look at the offers", t.trade, (ctx) =>
          trade(this.rt, ctx, cmd.want ? { want: cmd.want.fetch, times: 16 } : {}),
        );
    }
  }

  /** Start a job of the companion, unless something else runs; walking along gives way. */
  private async begin(kind: string, summary: string, hello: string, run: (ctx: JobContext) => Promise<string>, quiet = false): Promise<string | undefined> {
    const cur = this.rt.jobs.running();
    if (cur) {
      if (!SOFT.has(cur.kind)) {
        if (!quiet) await this.say(this.t.busy(cur.summary));
        return undefined;
      }
      this.mine.delete(cur.id);
      await this.rt.jobs.cancel(cur.id);
      for (let i = 0; i < 50 && this.rt.jobs.running(); i++) await new Promise((r) => setTimeout(r, 100));
    }
    if (this.rt.jobs.isHeld()) return undefined;
    let job: Job;
    try {
      job = this.rt.jobs.start(`companion:${kind}`, summary, run);
    } catch (err) {
      if (!quiet) await this.say(this.t.busy((err as Error).message));
      return undefined;
    }
    this.mine.add(job.id);
    this.offEnd ??= this.rt.jobs.onEnd((ended) => void this.jobEnded(ended));
    if (hello) await this.say(hello);
    return `${kind}: ${summary}`;
  }

  /** Tell the friend how a job they asked for ended. */
  private async jobEnded(job: Job): Promise<void> {
    if (!this.mine.delete(job.id)) return;
    this.idleSince = Date.now();
    if (job.kind === "companion:near" || job.kind === "companion:defend" || job.kind === "companion:routine") return;
    if (job.state === "cancelled") return;
    const text = (job.result ?? job.progress ?? "").split("\n")[0]!.slice(0, 180);
    await this.say(job.state === "done" ? this.t.done(text) : this.t.failed(text));
  }

  private async goHomeFirst(ctx: JobContext, within: number): Promise<void> {
    const self = await this.rt.body.self();
    const home = await findHome(this.rt, self, 300);
    if (home?.pos && distance(self, home.pos) > within) await travel(this.rt, ctx, home.pos, { reach: 3 });
  }

  /** Get the items (bag, then chests, then gathering) and hand them over. */
  private async bring(ctx: JobContext, item: ItemWord, count: number): Promise<string> {
    const have = async () => {
      const inv = await this.rt.body.inventory();
      return [...inv.hotbar, ...inv.main].filter((s) => item.match(s.id));
    };
    const total = async () => (await have()).reduce((n, s) => n + s.count, 0);
    if ((await total()) < count) {
      ctx.progress(`looking in the chests for ${item.label}`);
      await fetchItem(this.rt, ctx, { item: item.fetch, count: count - (await total()) }).catch((err: unknown) => {
        if (!(err instanceof JobFailure)) throw err;
        ctx.log(`chests: ${err.message}`);
      });
    }
    if ((await total()) < count && item.collect) {
      await collect(this.rt, ctx, { blocks: item.collect, count: count - (await total()), maxSeconds: 400 }).catch((err: unknown) => {
        if (!(err instanceof JobFailure)) throw err;
        ctx.log(`gathering: ${err.message}`);
      });
    }
    const stacks = await have();
    if (stacks.length === 0) throw new JobFailure(this.lang === "tr" ? `hiç ${item.label} bulamadım` : `found no ${item.label}`);
    await this.walkToFriend(ctx);
    return giveItems(this.rt, ctx, [...new Set(stacks.map((s) => s.id))], count, this.owner);
  }

  private async walkToFriend(ctx: JobContext): Promise<void> {
    const f = await this.friendNow();
    if (distance(await this.rt.body.self(), f) > 3) await travel(this.rt, ctx, f, { reach: 2.5, sprint: true });
  }

  // ----- the friend -----------------------------------------------------------------------------

  private async friendNow(): Promise<PlayerInfo> {
    try {
      this.friend = await this.rt.body.player(this.owner!);
      this.friendAt = Date.now();
      return this.friend;
    } catch (err) {
      throw new JobFailure(`${this.owner} is not online (${(err as Error).message})`);
    }
  }

  /** The friend's state, looked up every two seconds; undefined when they are not online. */
  private async lookAtFriend(): Promise<PlayerInfo | undefined> {
    if (this.friend && Date.now() - this.friendAt < this.friendEveryMs) return this.friend;
    try {
      this.friend = await this.rt.body.player(this.owner!);
      this.friendAt = Date.now();
    } catch {
      this.friend = undefined;
      return undefined;
    }
    const d = this.friend.lastDeath;
    const key = d ? `${d.dimension}|${d.x},${d.y},${d.z}` : "none";
    if (this.deathKey !== undefined && key !== this.deathKey && d) this.pendingDeath = d;
    this.deathKey = key;
    return this.friend;
  }

  /** The friend died: fetch what they dropped and bring it back. */
  private async afterDeath(friend: PlayerInfo): Promise<string | undefined> {
    const death = this.pendingDeath;
    if (!death || friend.dead) return undefined;
    const self = await this.rt.body.self();
    if (death.dimension !== self.dimension) {
      this.pendingDeath = undefined;
      await this.say(this.t.deathOtherWorld);
      return undefined;
    }
    const started = await this.begin("death", `${this.owner}'s things @ ${fmtPos(death)}`, this.t.death, (ctx) => this.fetchDrops(ctx, death), true);
    if (started) this.pendingDeath = undefined;
    return started;
  }

  private async fetchDrops(ctx: JobContext, death: Pos): Promise<string> {
    const before = await this.rt.body.itemCounts();
    await travel(this.rt, ctx, death, { reach: 3, sprint: true });
    await waitFor(ctx, async () => (await this.rt.body.entities(12, ["item"])).length > 0, 3000, 500);
    const around: Pos[] = [];
    for (const dx of [-4, 0, 4]) for (const dz of [-4, 0, 4]) around.push({ x: death.x + dx, y: death.y, z: death.z + dz });
    await pickUpDrops(this.rt, ctx, around, totalItems(before), { maxWalks: 60, dig: true });
    const gained = itemDelta(before, await this.rt.body.itemCounts());
    if (Object.keys(gained).length === 0) throw new JobFailure(`nothing left @ ${fmtPos(death)}: gone, burned or taken`);
    ctx.log(`picked up ${Object.keys(gained).length} kinds of items`);
    await this.walkToFriend(ctx);
    return giveItems(this.rt, ctx, Object.keys(gained), undefined, this.owner);
  }

  // ----- bodyguard ------------------------------------------------------------------------------

  private async bodyguard(friend: PlayerInfo): Promise<string | undefined> {
    if (!this.guard || friend.dead) return undefined;
    const self = await this.rt.body.self();
    if (self.health <= 0 || friend.dimension !== self.dimension) return undefined;
    const away = distance(self, friend);
    if (away > TOO_FAR) return undefined;
    const threats = (await hostiles(this.rt, Math.min(TOO_FAR, away + DEFEND_RANGE + 4))).filter(
      (m) => !NEUTRAL.test(m.type) && distance(m, friend) <= DEFEND_RANGE,
    );
    if (threats.length > 0) {
      return this.begin("defend", `${shortId(threats[0]!.type)} near ${this.owner}`, "", (ctx) => this.defend(ctx), true);
    }
    if (friend.health <= FEED_HEALTH && Date.now() - this.fedAt > FEED_EVERY_MS) {
      const inv = await this.rt.body.inventory();
      const food = [...inv.hotbar, ...inv.main].filter((s) => isFood(s.id) && !/:(rotten_flesh|spider_eye|poisonous_potato|pufferfish)$/.test(s.id));
      if (food.length > 0) {
        this.fedAt = Date.now();
        const best = food.sort((a, b) => b.count - a.count)[0]!;
        return this.begin("feed", `${shortId(best.id)} to ${this.owner}`, this.t.feed, async (ctx) => {
          await this.walkToFriend(ctx);
          return giveItems(this.rt, ctx, [best.id], 3, this.owner);
        }, true);
      }
    }
    if (away > KEEP_NEAR && !this.rt.jobs.running()) {
      return this.begin("near", `back to ${this.owner}`, "", async (ctx) => {
        await travel(this.rt, ctx, friend, { reach: 4, sprint: away > 20 });
        return `next to ${this.owner}`;
      }, true);
    }
    return undefined;
  }

  /** Fight what threatens the friend until it is quiet around them. */
  private async defend(ctx: JobContext): Promise<string> {
    const guard = new Guard(this.rt, ctx);
    const until = Date.now() + 60_000;
    let fights = 0;
    while (Date.now() < until) {
      ctx.checkpoint();
      const friend = await this.friendNow();
      const foes = (await hostiles(this.rt, 32)).filter((m) => !NEUTRAL.test(m.type) && distance(m, friend) <= DEFEND_RANGE + 2);
      if (foes.length === 0) break;
      const foe: NearbyEntity = foes.sort((a, b) => a.distance - b.distance)[0]!;
      ctx.progress(`fighting a ${shortId(foe.type)} near ${this.owner}`);
      if (foe.distance > 3) {
        await this.rt.body.pathTo({ x: Math.floor(foe.x), y: Math.floor(foe.y), z: Math.floor(foe.z) }, { reachRadius: 2, sprint: true, timeoutSeconds: 10, allowDig: false, allowPillar: false }).catch(() => undefined);
        await ctx.sleep(400);
      }
      if ((await guard.check()) === "moved") fights++;
      else await guard.fight(foe);
      await ctx.sleep(200);
    }
    return `kept ${this.owner} safe (${fights} fight${fights === 1 ? "" : "s"})`;
  }

  // ----- the daily routine ----------------------------------------------------------------------

  private async dailyRoutine(): Promise<string | undefined> {
    if (!this.routine || this.rt.jobs.running()) return undefined;
    const time = await this.rt.body.time();
    if (time.dayTime >= DUSK) {
      this.routineDone = false;
      return undefined;
    }
    if (this.routineDone || Date.now() - this.idleSince < this.routineIdleMs || time.dayTime > DUSK - 2000) return undefined;
    const self = await this.rt.body.self();
    const home = await findHome(this.rt, self, 200);
    this.routineDone = true;
    if (!home?.pos) return undefined;
    const pos = home.pos;
    return this.begin("routine", `chores at ${home.title}`, "", async (ctx) => {
      const done: string[] = [];
      const step = async (what: string, run: () => Promise<string>) => {
        try {
          done.push(`${what}: ${(await run()).split("\n")[0]}`);
        } catch (err) {
          if (!(err instanceof JobFailure)) throw err;
          done.push(`${what}: ${err.message}`);
        }
      };
      if (distance(self, pos) > 16) await travel(this.rt, ctx, pos, { reach: 3 });
      await step("farm", () => farm(this.rt, ctx, { radius: 24 }));
      const animals = await this.rt.body.entities(24, ["passive"]);
      for (const [name, re] of ANIMALS) {
        const grown = animals.filter((a) => re.test(a.type) && !a.baby).length;
        if (grown >= 2) await step(`breed ${name}`, () => breed(this.rt, ctx, { animal: name, pairs: Math.min(2, Math.floor(grown / 2)), radius: 24 }));
      }
      await step("store", () => store(this.rt, ctx, {}));
      return done.join("; ");
    }, true);
  }
}
