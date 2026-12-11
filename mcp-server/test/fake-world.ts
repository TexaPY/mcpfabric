/**
 * A tiny simulated Minecraft behind the bridge RPC contract, for testing the agent runtime without
 * a game: a flat world of blocks, an inventory, instant navigation, mining with drops, containers
 * and recipe-book crafting.
 */
import { BridgeError } from "../src/bridge.js";
import type { Bridge, Recipe } from "../src/agent/body.js";

type P = { x: number; y: number; z: number };
const key = (p: P) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;

const POI = /(chest|barrel|crafting_table|furnace|_bed|spawner|nether_portal)$/;
const DROPS: Record<string, string> = {
  "minecraft:iron_ore": "minecraft:raw_iron",
  "minecraft:stone": "minecraft:cobblestone",
  "minecraft:coal_ore": "minecraft:coal",
};
const HARD_NEEDS_PICK = /(stone|_ore)$/;

export class FakeWorld implements Bridge {
  blocks = new Map<string, string>();
  player = { x: 0.5, y: 64, z: 0.5, health: 20, food: 20, dimension: "minecraft:overworld", selected: 0, sleeping: false, inWater: false, air: 300 };
  dayTime = 1000;
  /** Worn items by equipment slot name. */
  worn: Record<string, { id: string; count: number } | undefined> = {};
  /** The stack on the mouse cursor. */
  /** Events of the ring buffer; ids count up from 1. */
  events: { id: number; type: string; data?: Record<string, unknown> }[] = [];
  lastDeath: (P & { dimension: string }) | undefined;
  private cursor: { id: string; count: number } | undefined;
  /** Inventory slot → stack (0-8 hotbar, 9-35 main). */
  slots = new Map<number, { id: string; count: number }>();
  containers = new Map<string, Map<number, { id: string; count: number }>>();
  recipes: Recipe[] = [];
  unreachable = new Set<string>();
  /** The walker finds no path further than a step while the player stands below this level (a deep cave); walking keeps the level then. */
  noPathBelow?: number;
  /** Reachable only by digging. */
  walled = new Set<string>();
  /** How many blocks a fresh drop falls, one per look at the entities; no path leads to it meanwhile. */
  dropFall = 0;
  calls: string[] = [];
  /** Params of every nav.pathTo call. */
  paths: Record<string, unknown>[] = [];
  worldId = "sp:test";
  navState = "idle";
  /** Dropped items lying in the world. */
  drops: { uuid: string; id: string; count: number; x: number; y: number; z: number; fall: number }[] = [];
  /** Hostile mobs around the player. */
  mobs: { uuid: string; type: string; x: number; y: number; z: number; health: number; kind?: string; loot?: string; lit?: boolean; baby?: boolean; fed?: boolean }[] = [];
  /** Mobs come this much closer with every look at the entities; like a lit creeper, they stand still from 3 blocks until the player is 7 away. */
  mobStep = 0;
  private seq = 0;
  open: { type: string; pos?: P; grid?: { result: { id: string; count: number } | null }; trader?: string; selected?: number } | null = null;
  /** Other players: the server knows them by name; the client sees them as entities. */
  players: { name: string; x: number; y: number; z: number; health: number; food: number; dimension: string; dead?: boolean; lastDeath?: P & { dimension: string } }[] = [];
  /** Answer world.getBlock with block light (off: the method is unknown, like on a remote server). */
  lights = false;
  /** What the player said in chat. */
  said: string[] = [];
  /** Villagers' trades by uuid. */
  offers = new Map<string, { costA: { id: string; count: number }; costB?: { id: string; count: number }; result: { id: string; count: number }; uses: number; maxUses: number }[]>();

  constructor(opts: { ground?: number; radius?: number } = {}) {
    const g = opts.ground ?? 63;
    const r = opts.radius ?? 40;
    for (let x = -r; x <= r; x++) for (let z = -r; z <= r; z++) this.blocks.set(key({ x, y: g, z }), "minecraft:grass_block");
  }

  set(p: P, id: string): this {
    this.blocks.set(key(p), id);
    return this;
  }

  give(id: string, count: number, slot?: number): this {
    const s = slot ?? this.freeSlot();
    const cur = this.slots.get(s);
    this.slots.set(s, { id, count: (cur?.id === id ? cur.count : 0) + count });
    return this;
  }

  count(id: string): number {
    let n = 0;
    for (const s of this.slots.values()) if (s.id === id) n += s.count;
    return n;
  }

  private freeSlot(): number {
    for (let i = 0; i < 36; i++) if (!this.slots.has(i)) return i;
    throw new Error("inventory full");
  }

  private addItem(id: string, n: number): void {
    for (const [slot, s] of this.slots) {
      if (s.id === id) {
        this.slots.set(slot, { id, count: s.count + n });
        return;
      }
    }
    this.slots.set(this.freeSlot(), { id, count: n });
  }

  private removeItem(id: string, n: number): boolean {
    if (this.count(id) < n) return false;
    for (const [slot, s] of [...this.slots]) {
      if (s.id !== id || n <= 0) continue;
      const used = Math.min(s.count, n);
      n -= used;
      if (s.count - used <= 0) this.slots.delete(slot);
      else this.slots.set(slot, { id, count: s.count - used });
    }
    return true;
  }

  private blockAt(p: P): string | undefined {
    return this.blocks.get(key(p));
  }

  private exposed(p: P): boolean {
    return [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].some(
      ([dx, dy, dz]) => !this.blockAt({ x: p.x + dx!, y: p.y + dy!, z: p.z + dz! }),
    );
  }

  async call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    this.calls.push(method);
    return this.handle(method, params) as T;
  }

  private handle(method: string, a: Record<string, any>): unknown {
    const p = this.player;
    switch (method) {
      case "session.info":
        return { worldId: this.worldId, kind: "singleplayer", name: "test" };
      case "player.getState":
        return { x: p.x, y: p.y, z: p.z, yaw: 0, pitch: 0, health: p.health, maxHealth: 20, food: p.food, sleeping: p.sleeping, dimension: p.dimension, gameMode: "survival", onGround: !p.inWater, inWater: p.inWater, air: p.air, maxAir: 300, selectedSlot: p.selected, ...(this.lastDeath ? { lastDeath: this.lastDeath } : {}) };
      case "events.getRecent":
        return { events: this.events.filter((e) => e.id > a.sinceId && (a.types as string[]).includes(e.type)), lastId: this.events.at(-1)?.id ?? 0 };
      case "screen.close":
        if (p.health <= 0) Object.assign(p, { health: 20, x: 0.5, y: 64, z: 0.5 });
        return "ok";
      case "interact.useEntity": {
        if (this.offers.has(a.uuid)) {
          this.open = { type: "minecraft:merchant", trader: a.uuid };
          return { result: "Success" };
        }
        const mob = this.mobs.find((m) => m.uuid === a.uuid);
        const held = this.slots.get(p.selected);
        if (!mob || mob.baby || mob.fed || held?.id !== "minecraft:wheat") return { result: "Pass" };
        mob.fed = true;
        this.removeItem(held.id, 1);
        if (this.mobs.filter((m) => m.fed && m.type === mob.type).length % 2 === 0) this.mobs.push({ ...mob, uuid: `baby-${++this.seq}`, baby: true });
        return { result: "Success" };
      }
      case "player.getInventory": {
        const items = [...this.slots].map(([slot, s]) => ({ slot, ...s }));
        return { selectedSlot: p.selected, hotbar: items.filter((i) => i.slot < 9), main: items.filter((i) => i.slot >= 9) };
      }
      case "perception.scan": {
        const radius = a.radius ?? 6;
        const pcx = Math.floor(p.x / 16);
        const pcz = Math.floor(p.z / 16);
        const chunks = [];
        for (let cx = pcx - radius; cx <= pcx + radius; cx++) {
          for (let cz = pcz - radius; cz <= pcz + radius; cz++) {
            const counts: Record<string, number> = {};
            for (const [k, id] of this.blocks) {
              const [x, , z] = k.split(",").map(Number);
              if (Math.floor(x! / 16) === cx && Math.floor(z! / 16) === cz && /_ore$|_log$/.test(id)) counts[id] = (counts[id] ?? 0) + 1;
            }
            chunks.push({ cx, cz, y: 64, biome: "minecraft:plains", counts });
          }
        }
        const inArea = (x: number, z: number) => Math.abs(Math.floor(x / 16) - pcx) <= radius && Math.abs(Math.floor(z / 16) - pcz) <= radius;
        const pois = [];
        const found = [];
        const find: string[] = a.find ?? [];
        for (const [k, id] of this.blocks) {
          const [x, y, z] = k.split(",").map(Number) as [number, number, number];
          if (!inArea(x, z)) continue;
          if (POI.test(id)) pois.push({ id, x, y, z, ...(/chest|barrel/.test(id) ? { container: true } : {}) });
          if (find.includes(id.replace(/\[.*$/, ""))) found.push({ id: id.replace(/\[.*$/, ""), x, y, z, exposed: this.exposed({ x, y, z }) });
        }
        return { dimension: p.dimension, player: { x: p.x, y: p.y, z: p.z }, radius, chunks, pois, found };
      }
      case "perception.blocks": {
        const blocks = (a.positions as P[]).map((pos) => {
          const state = this.blockAt(pos);
          const id = state?.replace(/\[.*$/, "");
          const out: Record<string, unknown> = { ...pos, loaded: true, air: !id, id: id ?? "minecraft:air", state: state ?? "minecraft:air" };
          if (id) {
            out.height = /torch|flower|short_grass|_sign|rail|_button|_pressure_plate/.test(id) ? 0 : /_carpet$/.test(id) ? 0.0625 : /_fence$|_wall$/.test(id) ? 1.5 : 1;
            out.climbable = /ladder|vine|scaffolding/.test(id);
          }
          if (a.tool && id) {
            const needs = HARD_NEEDS_PICK.test(id);
            const pickSlot = [...this.slots].find(([slot, s]) => slot < 9 && s.id.endsWith("_pickaxe"))?.[0];
            out.requiresTool = needs;
            out.bestSlot = needs && pickSlot !== undefined ? pickSlot : p.selected;
            out.canHarvest = !needs || pickSlot !== undefined;
            out.hardness = needs ? 3 : 2;
          }
          return out;
        });
        return { blocks };
      }
      case "nav.pathTo": {
        this.paths.push({ ...a });
        const target = { x: a.x, y: a.y, z: a.z };
        const midAir = this.drops.some((d) => d.fall > 0 && key(d) === key(target));
        if (this.noPathBelow !== undefined && p.y < this.noPathBelow && Math.hypot(a.x - p.x, a.z - p.z) > 3) throw new BridgeError({ code: "not_found", message: "No path found" });
        if (midAir || this.unreachable.has(key(target)) || (a.allowDig === false && this.walled.has(key(target)))) throw new BridgeError({ code: "not_found", message: "No path found" });
        // Arrive on the target when asked to get closer than a block, else next to it.
        const onTop = (a.reachRadius ?? 1) < 1;
        p.x = Math.floor(a.x) + (onTop ? 0.5 : 1.5);
        p.z = Math.floor(a.z) + 0.5;
        // Stepping onto an exact cell (a stair step) changes level; otherwise stay on the flat ground.
        p.y = onTop && a.y !== undefined ? Math.floor(a.y) : this.noPathBelow !== undefined ? p.y : 64;
        this.navState = "reached";
        // Like vanilla: items are picked up only when the player is right on them.
        for (const d of [...this.drops]) {
          if (Math.hypot(d.x - p.x, d.z - p.z) <= 0.8) {
            this.addItem(d.id, d.count);
            this.drops.splice(this.drops.indexOf(d), 1);
          }
        }
        return { started: true, pathLength: 5 };
      }
      case "nav.status":
        return { active: false, state: this.navState };
      case "nav.stop":
        this.navState = "stopped";
        return "ok";
      case "perception.entities": {
        const kinds: string[] = a.kinds ?? [];
        for (const m of this.mobs) {
          const h = Math.hypot(p.x - m.x, p.z - m.z);
          m.lit = h < 3 || (m.lit === true && h <= 7);
          const step = m.lit ? 0 : this.mobStep;
          m.x += ((p.x - m.x) / (h || 1)) * step;
          m.z += ((p.z - m.z) / (h || 1)) * step;
        }
        for (const d of this.drops) {
          if (d.fall > 0) {
            d.fall--;
            d.y--;
          }
        }
        const all = [
          ...this.drops.map((d) => ({ uuid: d.uuid, type: "minecraft:item", kind: "item", x: d.x, y: d.y, z: d.z, item: { id: d.id, count: d.count } })),
          ...this.mobs.map((m) => ({ uuid: m.uuid, type: m.type, kind: m.kind ?? "hostile", x: m.x, y: m.y, z: m.z, health: m.health, ...(m.baby ? { baby: true } : {}) })),
          ...this.players.filter((o) => !o.dead && o.dimension === p.dimension).map((o) => ({ uuid: `player-${o.name}`, type: "minecraft:player", kind: "player", name: o.name, x: o.x, y: o.y, z: o.z, health: o.health })),
        ]
          .map((e) => ({ ...e, distance: Math.hypot(e.x - p.x, e.y - p.y, e.z - p.z) }))
          .filter((e) => e.distance <= (a.radius ?? 16) && (kinds.length === 0 || kinds.includes(e.kind)))
          .sort((x, y) => x.distance - y.distance);
        return { entities: all };
      }
      case "interact.attackEntity": {
        const mob = this.mobs.find((m) => m.uuid === a.uuid);
        if (mob) {
          mob.health -= 7;
          if (mob.health <= 0) {
            this.mobs.splice(this.mobs.indexOf(mob), 1);
            if (mob.loot) this.drops.push({ uuid: `drop-${++this.seq}`, id: mob.loot, count: 1, x: mob.x, y: mob.y, z: mob.z, fall: 0 });
          }
        }
        this.calls.push(`attack:${a.uuid}`);
        return "ok";
      }
      case "control.startUsing": {
        const held = this.slots.get(p.selected);
        const points = { "minecraft:bread": 5, "minecraft:apple": 4, "minecraft:rotten_flesh": 4 }[held?.id ?? ""];
        if (!held || !points) return { ok: false, result: "NOT_STARTED" };
        this.calls.push(`eat:${held.id}`);
        this.removeItem(held.id, 1);
        p.food = Math.min(20, p.food + points);
        return { ok: true };
      }
      case "control.setInput": {
        // Swimming up: the head comes out and the lungs fill.
        if (a.jump && p.inWater) {
          p.y = Math.max(p.y, 62);
          p.air = 300;
        }
        // Walking backwards from the nearest mob, or forwards to it (the bot faces its target);
        // never closer than 1.5 blocks. Strafing is not modelled.
        const mob = [...this.mobs].sort((a1, b1) => Math.hypot(a1.x - p.x, a1.z - p.z) - Math.hypot(b1.x - p.x, b1.z - p.z))[0];
        if (mob && (a.back || a.forward)) {
          const h = Math.hypot(p.x - mob.x, p.z - mob.z) || 1;
          const step = a.back ? 1 : -Math.min(1, Math.max(0, h - 1.5));
          p.x += ((p.x - mob.x) / h) * step;
          p.z += ((p.z - mob.z) / h) * step;
        }
        return "ok";
      }
      case "world.getTimeAndWeather":
        return { dayTime: this.dayTime, thundering: false };
      case "player.getEquipment":
        return Object.fromEntries(["mainHand", "offHand", "helmet", "chest", "legs", "boots"].map((s) => [s, this.worn[s] ?? { empty: true }]));
      case "control.look":
      case "control.stop":
      case "control.stopUsing":
      case "control.lookAt":
      case "interact.stopBreaking":
        return "ok";
      case "inventory.selectHotbar":
        p.selected = a.slot;
        return { selectedSlot: p.selected };
      case "inventory.dropSlot": {
        const it = this.slots.get(a.slot);
        if (it) {
          const n = a.wholeStack === false ? 1 : it.count;
          this.removeItem(it.id, n);
          this.calls.push(`drop:${it.id}x${n}`);
        }
        return "ok";
      }
      case "inventory.swapSlots": {
        const sa = this.slots.get(a.slotA);
        const sb = this.slots.get(a.slotB);
        if (sb) this.slots.set(a.slotA, sb);
        else this.slots.delete(a.slotA);
        if (sa) this.slots.set(a.slotB, sa);
        else this.slots.delete(a.slotB);
        return "ok";
      }
      case "interact.breakBlock": {
        const id = this.blockAt(a as P);
        if (id) {
          this.blocks.delete(key(a as P));
          this.drops.push({ uuid: `drop-${++this.seq}`, id: DROPS[id.replace(/\[.*$/, "")] ?? id.replace(/\[.*$/, ""), count: 1, x: Math.floor(a.x) + 0.5, y: Math.floor(a.y) + this.dropFall, z: Math.floor(a.z) + 0.5, fall: this.dropFall });
        }
        return { started: true };
      }
      case "interact.placeBlock": {
        if (/_bed$/.test(this.blockAt(a as P) ?? "")) {
          if (this.dayTime < 12542) return { result: "FAIL" };
          p.sleeping = true;
          setTimeout(() => {
            p.sleeping = false;
            this.dayTime = 0;
          }, 400);
          return { result: "SUCCESS" };
        }
        const held = this.slots.get(p.selected);
        if (!held) return { result: "PASS" };
        const target = { x: a.x, y: a.y + 1, z: a.z };
        if (/_hoe$/.test(held.id)) {
          this.blocks.set(key(a as P), "minecraft:farmland");
          return { result: "SUCCESS" };
        }
        if (held.id === "minecraft:wheat_seeds") {
          if (this.blockAt(a as P) !== "minecraft:farmland") return { result: "PASS" };
          this.blocks.set(key(target), "minecraft:wheat[age=0]");
          this.removeItem(held.id, 1);
          return { result: "SUCCESS" };
        }
        this.blocks.set(key(target), held.id);
        this.removeItem(held.id, 1);
        return { result: "SUCCESS" };
      }
      case "interact.placeAt": {
        const held = this.slots.get(p.selected);
        if (!held) throw new BridgeError({ code: "bad_request", message: "The main hand holds no block" });
        if (Math.hypot(a.x + 0.5 - p.x, a.y + 0.5 - (p.y + 1.62), a.z + 0.5 - p.z) > 5.5) return { result: "OUT_OF_REACH", placed: false };
        const there = this.blockAt(a as P);
        if (there && !/^minecraft:(water|short_grass|tall_grass)(\[|$)/.test(there)) return { result: "OCCUPIED", placed: false };
        const wanted = String(a.state).includes(":") ? String(a.state) : `minecraft:${a.state}`;
        const base = wanted.replace(/\[.*$/, "");
        if (base.replace(/wall_torch$/, "torch") !== held.id) return { result: "NO_CLICK_GIVES_THAT_STATE", placed: false, reachable: [held.id] };
        this.blocks.set(key(a as P), wanted);
        if (/_door$/.test(base)) this.blocks.set(key({ x: a.x, y: a.y + 1, z: a.z }), wanted.replace("half=lower", "half=upper"));
        this.removeItem(held.id, 1);
        this.calls.push(`placeAt:${key(a as P)}`);
        return { result: "SUCCESS", placed: true, matches: true, serverState: wanted };
      }
      case "world.setBlock": {
        const id = String(a.blockId);
        if (id === "minecraft:air") this.blocks.delete(key(a as P));
        else this.blocks.set(key(a as P), id);
        return { command: "setblock", success: true, resultValue: 1, output: [], state: id };
      }
      case "container.open": {
        const id = this.blockAt(a as P);
        if (id === "minecraft:crafting_table") this.open = { type: "minecraft:crafting", pos: a as P, grid: { result: null } };
        else if (id && /furnace|smoker/.test(id)) {
          this.open = { type: id, pos: a as P };
          // Whatever was loaded is done by the time the menu is opened again.
          const items = this.containers.get(key(a as P));
          const input = items?.get(0);
          const recipe = this.recipes.find((rc) => input && rc.type !== "crafting" && rc.ingredients[0]!.includes(input.id));
          if (items?.get(1) && input && recipe) {
            items.set(2, { id: recipe.result.id, count: input.count });
            items.delete(0);
            items.delete(1);
          }
        } else if (id && /chest|barrel/.test(id)) this.open = { type: "minecraft:generic_9x3", pos: a as P };
        return { result: "SUCCESS" };
      }
      case "world.getBlock": {
        if (!this.lights) throw new BridgeError({ code: "unknown_method", message: "world.getBlock" });
        // Light: a torch lights its surroundings, everything else is dark.
        const near = [...this.blocks].some(([k, id]) => /torch$/.test(id) && Math.hypot(...k.split(",").map(Number).map((v, i) => v - [a.x, a.y, a.z][i]!)) <= 6);
        return { x: a.x, y: a.y, z: a.z, id: this.blockAt(a as P) ?? "minecraft:air", blockLight: near ? 10 : 0 };
      }
      case "players.get": {
        const o = this.players.find((x) => x.name === a.player);
        if (!o) throw new BridgeError({ code: "not_found", message: `No online player ${a.player}` });
        return { ...o, uuid: `player-${o.name}`, maxHealth: 20, gameMode: "survival" };
      }
      case "chat.send":
        this.said.push(String(a.message));
        return "ok";
      case "container.selectTrade": {
        this.open!.selected = a.index;
        return this.handle("container.state", {});
      }
      case "container.state": {
        if (this.open?.trader) {
          const list = this.offers.get(this.open.trader)!;
          const o = this.open.selected !== undefined ? list[this.open.selected] : undefined;
          const pays = o && this.count(o.costA.id) >= o.costA.count && (!o.costB || this.count(o.costB.id) >= o.costB.count) && o.uses < o.maxUses;
          return {
            open: true, containerId: 2, type: "minecraft:merchant", size: 3,
            slots: pays ? [{ slot: 2, ...o.result }] : [],
            offers: list.map((x, index) => ({ index, ...x, ...(x.uses >= x.maxUses ? { outOfStock: true } : {}) })),
          };
        }
        if (!this.open) {
          const grid = this.inventoryGrid;
          return { open: false, containerId: 0, size: 5, slots: grid?.result ? [{ slot: 0, ...grid.result }] : [] };
        }
        if (this.open.type === "minecraft:crafting") {
          const r = this.open.grid?.result;
          return { open: true, containerId: 1, type: this.open.type, size: 10, slots: r ? [{ slot: 0, ...r }] : [] };
        }
        const items = this.containers.get(key(this.open.pos!)) ?? new Map();
        return { open: true, containerId: 1, type: this.open.type, size: /furnace|smoker/.test(this.open.type) ? 3 : 27, slots: [...items].map(([slot, s]) => ({ slot, ...s })) };
      }
      case "container.close":
        this.open = null;
        return "ok";
      case "container.transfer": {
        const moved: Record<string, number> = {};
        if (this.open?.pos && a.direction === "take") {
          const items = this.containers.get(key(this.open.pos)) ?? new Map();
          for (const [slot, s] of [...items]) {
            if (a.item && s.id !== a.item) continue;
            this.addItem(s.id, s.count);
            moved[s.id] = (moved[s.id] ?? 0) + s.count;
            items.delete(slot);
          }
        }
        return { moved };
      }
      case "recipes.query": {
        const want = new Set(a.items as string[]);
        return { source: "fake", recipes: this.recipes.filter((r) => want.has(r.result.id)) };
      }
      case "craft.place": {
        const recipe = this.recipes.find((r) => r.ref === a.ref);
        if (!recipe) throw new BridgeError({ code: "not_found", message: "unknown recipe" });
        const table = this.open?.type === "minecraft:crafting";
        const big = (recipe.width ?? 0) > 2 || (recipe.height ?? 0) > 2;
        if (big && !table) return { placed: false };
        const need: Record<string, number> = {};
        for (const alts of recipe.ingredients) {
          const pick = alts.find((id) => this.count(id) > (need[id] ?? 0)) ?? alts[0]!;
          need[pick] = (need[pick] ?? 0) + 1;
        }
        let times = 0;
        const max = a.all ? 64 : 1;
        while (times < max && Object.entries(need).every(([id, n]) => this.count(id) >= n)) {
          for (const [id, n] of Object.entries(need)) this.removeItem(id, n);
          times++;
        }
        if (times === 0) return { placed: false };
        const result = { id: recipe.result.id, count: recipe.result.count * times };
        if (table) this.open!.grid = { result };
        else this.inventoryGrid = { result };
        return { placed: true };
      }
      case "container.click": {
        const furnace = this.open && /furnace|smoker/.test(this.open.type);
        if (this.open?.trader && a.slot === 2 && a.mode === "quick_move") {
          const o = this.offers.get(this.open.trader)![this.open.selected ?? -1];
          if (!o || o.uses >= o.maxUses || !this.removeItem(o.costA.id, o.costA.count)) return "ok";
          if (o.costB) this.removeItem(o.costB.id, o.costB.count);
          this.addItem(o.result.id, o.result.count);
          o.uses++;
          return "ok";
        }
        if (this.open && /9x3/.test(this.open.type) && a.mode === "quick_move" && a.slot < 27) {
          // Shift-click from the chest into the player's inventory.
          const items = this.containers.get(key(this.open.pos!));
          const s = items?.get(a.slot);
          if (s) {
            this.addItem(s.id, s.count);
            items!.delete(a.slot);
          }
          return "ok";
        }
        if (this.open && /9x3/.test(this.open.type) && a.mode === "quick_move" && a.slot >= 27) {
          // Shift-click from the player's part into the chest: onto its own kind, else a free slot.
          const at = key(this.open.pos!);
          const items = this.containers.get(at) ?? new Map<number, { id: string; count: number }>();
          this.containers.set(at, items);
          const from = a.slot >= 54 ? a.slot - 54 : a.slot - 18;
          const s = this.slots.get(from);
          if (!s) return "ok";
          const same = [...items].find(([, i]) => i.id === s.id);
          if (same) items.set(same[0], { id: s.id, count: same[1].count + s.count });
          else items.set([...Array(27).keys()].find((i) => !items.has(i))!, s);
          this.slots.delete(from);
          return "ok";
        }
        if (furnace && a.mode === "quick_move") {
          const items = this.containers.get(key(this.open!.pos!));
          const s = items?.get(a.slot);
          if (s) this.addItem(s.id, s.count);
          items?.delete(a.slot);
          return "ok";
        }
        if (a.mode === "pickup" && (furnace || !this.open)) {
          this.clickStack(a.slot, a.button ?? 0, furnace ? this.furnaceSlot(a.slot) : this.menuSlot(a.slot));
          return "ok";
        }
        if (a.mode === "swap") {
          const s = this.menuSlot(a.slot);
          this.worn.offHand = s.get();
          s.set(undefined);
          return "ok";
        }
        if (a.slot === 0 && a.mode === "quick_move") {
          const grid = this.open?.type === "minecraft:crafting" ? this.open.grid : this.inventoryGrid;
          if (grid?.result) {
            this.addItem(grid.result.id, grid.result.count);
            grid.result = null;
          }
        }
        return "ok";
      }
      default:
        throw new BridgeError({ code: "unknown_method", message: `fake: ${method}` });
    }
  }

  private playerSlot(slot: number) {
    return { get: () => this.slots.get(slot), set: (v?: { id: string; count: number }) => void (v ? this.slots.set(slot, v) : this.slots.delete(slot)) };
  }

  /** A slot of the inventory menu: 5-8 armor, 9-35 main, 36-44 hotbar. */
  private menuSlot(slot: number) {
    const name = ["helmet", "chest", "legs", "boots"][slot - 5];
    if (name) return { get: () => this.worn[name], set: (v?: { id: string; count: number }) => void (this.worn[name] = v) };
    return this.playerSlot(slot >= 36 ? slot - 36 : slot);
  }

  /** A slot of an open furnace: 0-2 its own, 3-29 main, 30-38 hotbar. */
  private furnaceSlot(slot: number) {
    if (slot >= 3) return this.playerSlot(slot >= 30 ? slot - 30 : slot + 6);
    const at = key(this.open!.pos!);
    const items = this.containers.get(at) ?? new Map<number, { id: string; count: number }>();
    this.containers.set(at, items);
    return { get: () => items.get(slot), set: (v?: { id: string; count: number }) => void (v ? items.set(slot, v) : items.delete(slot)) };
  }

  /** Left click: pick up, put down or swap; right click: put one down. */
  private clickStack(_slot: number, button: number, s: { get: () => { id: string; count: number } | undefined; set: (v?: { id: string; count: number }) => void }): void {
    const there = s.get();
    const held = this.cursor;
    if (held && (!there || there.id === held.id)) {
      const n = button === 1 ? 1 : held.count;
      s.set({ id: held.id, count: (there?.count ?? 0) + n });
      this.cursor = held.count > n ? { id: held.id, count: held.count - n } : undefined;
    } else {
      s.set(held);
      this.cursor = there;
    }
  }

  inventoryGrid: { result: { id: string; count: number } | null } | null = null;
}

/** Vanilla-like recipes for the planner and craft tests. */
export function vanillaRecipes(): Recipe[] {
  const planks = ["minecraft:oak_planks", "minecraft:birch_planks", "minecraft:spruce_planks"];
  return [
    { ref: "d:1", known: true, type: "crafting", result: { id: "minecraft:oak_planks", count: 4 }, ingredients: [["minecraft:oak_log"]], width: 1, height: 1 },
    { ref: "d:2", known: true, type: "crafting", result: { id: "minecraft:birch_planks", count: 4 }, ingredients: [["minecraft:birch_log"]], width: 1, height: 1 },
    { ref: "d:3", known: true, type: "crafting", result: { id: "minecraft:stick", count: 4 }, ingredients: [planks, planks], width: 1, height: 2 },
    { ref: "d:4", known: true, type: "crafting", result: { id: "minecraft:crafting_table", count: 1 }, ingredients: [planks, planks, planks, planks], width: 2, height: 2 },
    { ref: "d:5", known: true, type: "crafting", result: { id: "minecraft:wooden_pickaxe", count: 1 }, ingredients: [planks, planks, planks, ["minecraft:stick"], ["minecraft:stick"]], width: 3, height: 3 },
    { ref: "d:6", known: true, type: "crafting", result: { id: "minecraft:stone_pickaxe", count: 1 }, ingredients: [["minecraft:cobblestone"], ["minecraft:cobblestone"], ["minecraft:cobblestone"], ["minecraft:stick"], ["minecraft:stick"]], width: 3, height: 3 },
    { ref: "d:7", known: false, type: "crafting", result: { id: "minecraft:iron_pickaxe", count: 1 }, ingredients: [["minecraft:iron_ingot"], ["minecraft:iron_ingot"], ["minecraft:iron_ingot"], ["minecraft:stick"], ["minecraft:stick"]], width: 3, height: 3 },
    { ref: "a:1", known: true, type: "crafting", result: { id: "minecraft:iron_helmet", count: 1 }, ingredients: Array.from({ length: 5 }, () => ["minecraft:iron_ingot"]), width: 3, height: 2 },
    { ref: "a:2", known: true, type: "crafting", result: { id: "minecraft:iron_chestplate", count: 1 }, ingredients: Array.from({ length: 8 }, () => ["minecraft:iron_ingot"]), width: 3, height: 3 },
    { ref: "a:3", known: true, type: "crafting", result: { id: "minecraft:iron_leggings", count: 1 }, ingredients: Array.from({ length: 7 }, () => ["minecraft:iron_ingot"]), width: 3, height: 3 },
    { ref: "a:4", known: true, type: "crafting", result: { id: "minecraft:iron_boots", count: 1 }, ingredients: Array.from({ length: 4 }, () => ["minecraft:iron_ingot"]), width: 3, height: 2 },
    { ref: "d:8", known: true, type: "smelting", result: { id: "minecraft:iron_ingot", count: 1 }, ingredients: [["minecraft:raw_iron"]] },
    { ref: "d:13", known: false, type: "smoking", result: { id: "minecraft:cooked_beef", count: 1 }, ingredients: [["minecraft:beef"]] },
    { ref: "d:9", known: true, type: "crafting", result: { id: "minecraft:iron_ingot", count: 9 }, ingredients: [["minecraft:iron_block"]], width: 1, height: 1 },
    { ref: "d:10", known: true, type: "crafting", result: { id: "minecraft:iron_block", count: 1 }, ingredients: Array.from({ length: 9 }, () => ["minecraft:iron_ingot"]), width: 3, height: 3 },
    { ref: "d:11", known: true, type: "crafting", result: { id: "minecraft:iron_ingot", count: 1 }, ingredients: Array.from({ length: 9 }, () => ["minecraft:iron_nugget"]), width: 3, height: 3 },
    { ref: "d:12", known: true, type: "crafting", result: { id: "minecraft:iron_nugget", count: 9 }, ingredients: [["minecraft:iron_ingot"]], width: 1, height: 1 },
  ];
}
