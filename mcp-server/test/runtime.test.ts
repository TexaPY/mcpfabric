import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { z } from "zod";

import { JobManager } from "../src/agent/jobs.js";
import { AgentRuntime } from "../src/agent/runtime.js";
import { AGENT_TOOLS, AgentSession } from "../src/agent/tools.js";
import { chooseFuel } from "../src/agent/skills.js";
import { FakeWorld, vanillaRecipes } from "./fake-world.js";

function setup(world = new FakeWorld()) {
  const rt = new AgentRuntime(world, { dbPath: ":memory:" });
  const session = new AgentSession();
  const tool = (name: string, args: Record<string, unknown> = {}) => {
    const def = AGENT_TOOLS.find((t) => t.name === name);
    if (!def) throw new Error(`no tool ${name}`);
    // Parse like the MCP SDK does, so schema defaults apply and invalid schemas fail the test.
    return def.run(rt, session, z.object(def.inputSchema).parse(args));
  };
  return { world, rt, tool };
}

test("tool names are unique and do not clash with the bridge catalogue", async () => {
  const { TOOLS } = await import("../src/tools.js");
  const names = [...TOOLS.map((t) => t.name), ...AGENT_TOOLS.map((t) => t.name)];
  assert.equal(new Set(names).size, names.length);
});

test("observe records POIs, retires vanished ones and reports ores", async () => {
  const { world, tool } = setup();
  world.set({ x: 3, y: 64, z: 3 }, "minecraft:crafting_table").set({ x: 5, y: 64, z: 3 }, "minecraft:chest");
  world.set({ x: 10, y: 60, z: 10 }, "minecraft:iron_ore");
  const first = await tool("observe", { radius: 2 });
  assert.match(first, /25 chunks \(25 new\)/);
  assert.match(first, /new places: #1 crafting table .*#2 chest/);
  assert.match(first, /iron_ore×1/);

  world.blocks.delete("3,64,3");
  const second = await tool("observe", { radius: 2 });
  assert.match(second, /\(0 new\)/);
  assert.match(second, /gone \(no longer there\): #1 crafting table/);
  assert.doesNotMatch(second, /new places/);

  // A truncated scan must not retire what it did not list.
  const original = world.call.bind(world);
  world.call = (async (method: string, params?: Record<string, unknown>) => {
    const r = (await original(method, params)) as Record<string, unknown>;
    return method === "perception.scan" ? { ...r, pois: [], truncated: true } : r;
  }) as typeof world.call;
  assert.doesNotMatch(await tool("observe", { radius: 2 }), /gone/);
  world.call = original;

  const recall = await tool("recall", { query: "chest" });
  assert.match(recall, /#2 container "chest"/);
  const again = await tool("recall", { query: "chest" });
  assert.match(again, /already sent: #2/);
});

test("remember, recall by distance, verify and goals through the tools", async () => {
  const { world, tool } = setup();
  assert.match(await tool("remember", { kind: "place", title: "Home", tags: ["base"] }), /remembered #1 place "Home" @ 1 64 1/);
  assert.match(await tool("remember", { title: "Player wants a bridge", body: "across the river, oak" }), /#2 note/);
  const hits = await tool("recall", { query: "bridge river" });
  assert.match(hits, /already sent: #2/, "the session just stored it, so it is not repeated");
  assert.match(await tool("recall", { query: "bridge river", fresh: true }), /#2 note "Player wants a bridge" · seen just now\n {4}across the river, oak/);

  world.set({ x: 4, y: 64, z: 4 }, "minecraft:chest");
  await tool("observe", { radius: 1 });
  world.set({ x: 4, y: 64, z: 4 }, "minecraft:stone");
  const verify = await tool("memory_verify", {});
  assert.match(verify, /chest @ 4 64 4: changed \(now stone\)/);

  const g1 = await tool("goal_add", { title: "Iron kit", doneWhen: "iron pickaxe" });
  assert.match(g1, /added #1 \[pending\]/);
  await tool("goal_add", { title: "Collect logs", parent: 1, activate: true });
  const list = await tool("goal_list");
  assert.match(list, /#2 \[active\] Collect logs ◀ next/);
  const done = await tool("goal_update", { id: 2, status: "done", outcome: "8 logs" });
  assert.match(done, /all subgoals of #1 are closed/);

  const brief = await tool("agent_brief");
  assert.match(brief, /world sp:test/);
  assert.match(brief, /goal: #1 Iron kit/);
  assert.match(brief, /nearby memory:\n {2}#1 place "Home"/);
});

test("collect_blocks mines exposed ore with a pickaxe and refuses without one", async () => {
  const { world, rt, tool } = setup();
  world.set({ x: 6, y: 64, z: 2 }, "minecraft:iron_ore").set({ x: 9, y: 64, z: -3 }, "minecraft:iron_ore");
  const refused = await tool("collect_blocks", { blocks: ["iron_ore"], count: 2, waitSeconds: 20 });
  assert.match(refused, /\[failed\]/);
  assert.match(refused, /drops nothing without the right tool/);

  world.give("minecraft:stone_pickaxe", 1, 3);
  const ok = await tool("collect_blocks", { blocks: ["iron_ore"], count: 2, waitSeconds: 30 });
  assert.match(ok, /\[done\]/);
  assert.match(ok, /broke 2\/2 iron_ore; inventory \+raw_iron×2/);
  assert.equal(world.player.selected, 3, "switched to the pickaxe");
  const events = rt.memory.recall("sp:test", { kinds: ["event"] });
  assert.equal(events.length, 2, "both job outcomes were logged as events");
});

test("collect_blocks tunnels to a buried block nearby unless digging is off", async () => {
  const { world, tool } = setup();
  world.give("minecraft:stone_pickaxe", 1, 0);
  const ore = { x: 5, y: 62, z: 3 };
  world.set(ore, "minecraft:iron_ore");
  for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] as const) {
    world.set({ x: ore.x + dx, y: ore.y + dy, z: ore.z + dz }, "minecraft:stone");
  }
  const refused = await tool("collect_blocks", { blocks: ["iron_ore"], count: 1, dig: false, waitSeconds: 20 });
  assert.match(refused, /\[failed\][\s\S]*only buried iron_ore left[\s\S]*digging is off/);

  const ok = await tool("collect_blocks", { blocks: ["iron_ore"], count: 1, waitSeconds: 30 });
  assert.match(ok, /\[done\][\s\S]*broke 1\/1 iron_ore/);
  assert.ok(world.calls.includes("nav.pathTo"), "it went to the buried block first");
});

test("collect_blocks walks onto drops that are not at arm's length and fights off a zombie", async () => {
  const { world, tool } = setup();
  world.set({ x: 6, y: 64, z: 2 }, "minecraft:oak_log").set({ x: -5, y: 64, z: 7 }, "minecraft:oak_log");
  world.mobs.push({ uuid: "zombie-1", type: "minecraft:zombie", x: 2, y: 64, z: 1, health: 20 });
  const out = await tool("collect_blocks", { blocks: ["oak_log"], count: 2, waitSeconds: 30 });
  assert.match(out, /\[done\][\s\S]*broke 2\/2 oak_log; inventory \+oak_log×2/);
  assert.equal(world.drops.length, 0, "every drop was picked up");
  assert.ok(world.calls.includes("attack:zombie-1"), "the zombie in reach was attacked");
});

test("collect_blocks waits for a falling drop to land before walking to it", async () => {
  const { world, tool } = setup();
  world.dropFall = 3;
  world.set({ x: 6, y: 64, z: 2 }, "minecraft:oak_log");
  const out = await tool("collect_blocks", { blocks: ["oak_log"], count: 1, waitSeconds: 30 });
  assert.match(out, /\[done\][\s\S]*inventory \+oak_log×1/);
  const walks = world.paths.filter((p) => p.reachRadius === 0.5);
  assert.deepEqual(walks.map((p) => p.y), [64], "one walk, to where the drop landed");
});

test("collect_blocks digs to a drop it cannot walk to unless digging is off", async () => {
  for (const dig of [true, false]) {
    const { world, tool } = setup();
    world.set({ x: 2, y: 64, z: 2 }, "minecraft:oak_log").walled.add("2,64,2");
    const out = await tool("collect_blocks", { blocks: ["oak_log"], count: 1, dig, waitSeconds: 30 });
    assert.match(out, dig ? /inventory \+oak_log×1/ : /inventory \+nothing[\s\S]*still on the ground/);
    assert.equal(world.paths.some((p) => p.reachRadius === 0.5 && p.allowDig === true), dig);
  }
});

test("craft_item crafts intermediates, makes and places a crafting table, and uses it", async () => {
  const world = new FakeWorld();
  world.recipes = vanillaRecipes();
  world.give("minecraft:oak_log", 2, 0);
  const { tool } = setup(world);
  const short = await tool("craft_item", { item: "wooden_pickaxe", waitSeconds: 30 });
  assert.match(short, /\[failed\][\s\S]*missing materials \(a crafting table is needed too\)/, "2 logs cannot cover table + pickaxe");

  world.give("minecraft:oak_log", 1, 0);
  const pick = await tool("craft_item", { item: "wooden_pickaxe", waitSeconds: 30 });
  assert.match(pick, /\[done\]/);
  assert.equal(world.count("minecraft:wooden_pickaxe"), 1);
  assert.equal(world.count("minecraft:oak_log"), 0);
  assert.ok([...world.blocks.values()].includes("minecraft:crafting_table"), "the table was crafted and placed");
  assert.equal(world.open, null, "the crafting screen was closed");

  const again = await tool("craft_item", { item: "stick", count: 4, waitSeconds: 30 });
  assert.match(again, /\[done\]/, "2×2 recipes work with no screen open");
});

test("plan_craft points at remembered storage for missing items", async () => {
  const world = new FakeWorld();
  world.recipes = vanillaRecipes();
  world.set({ x: 2, y: 64, z: 1 }, "minecraft:chest");
  world.containers.set("2,64,1", new Map([[0, { id: "minecraft:raw_iron", count: 5 }]]));
  const { tool } = setup(world);
  const opened = await tool("open_container", { x: 2, y: 64, z: 1 });
  assert.match(opened, /contents: raw_iron×5/);
  await tool("close_container");
  const planText = await tool("plan_craft", { item: "iron_pickaxe" });
  assert.match(planText, /gather: raw_iron×3/);
  assert.match(planText, /in remembered storage:\n  #1 chest @ 2 64 1: raw_iron×5/);
});

test("travel_to reaches a remembered place; unreachable targets fail cleanly", async () => {
  const { world, tool } = setup();
  await tool("remember", { kind: "place", title: "Far camp", x: 120, y: 64, z: -30 });
  const ok = await tool("travel_to", { place: 1, waitSeconds: 30 });
  assert.match(ok, /\[done\]/);
  assert.ok(Math.abs(world.player.x - 120) < 4);

  world.unreachable = new Set(Array.from({ length: 400 }, (_, i) => i).flatMap((i) => [`${i},64,0`]));
  const job = await tool("travel_to", { x: -200, z: 500, waitSeconds: 0 });
  assert.match(job, /\[running\]/);
  assert.match(await tool("job_cancel"), /cancelled job/);
});

test("travel_to digs stairs up out of a deep cave with no walking route", async () => {
  const { world, tool } = setup();
  world.give("minecraft:stone_pickaxe", 1, 0).give("minecraft:cobblestone", 32, 1);
  for (let x = -1; x <= 1; x++) for (let z = -1; z <= 13; z++) for (let y = 64; y <= 76; y++) if (!(x === 0 && z === 0 && y < 66)) world.set({ x, y, z }, "minecraft:stone");
  world.noPathBelow = 74;
  const out = await tool("travel_to", { x: 0, y: 74, z: 14, allowDig: true, waitSeconds: 50 });
  assert.match(out, /\[done\][\s\S]*arrived near/);
  assert.match(out, /digging stairs up to 74/);
  assert.match(out, /climbed 10 steps up/);
  assert.ok(world.player.y >= 74, `on top, at y ${world.player.y}`);
});

test("job manager: one job at a time, cancel, wait", async () => {
  const jobs = new JobManager();
  const job = jobs.start("wait", "sleep", async (ctx) => {
    await ctx.sleep(10_000);
    return "slept";
  });
  assert.throws(() => jobs.start("other", "x", async () => "x"), /still running/);
  const waited = await jobs.wait(job.id, 50);
  assert.equal(waited!.state, "running");
  await jobs.cancel();
  assert.equal(jobs.get(job.id)!.state, "cancelled");
  const quick = jobs.start("quick", "q", async () => "ok");
  assert.equal((await jobs.wait(quick.id, 1000))!.result, "ok");
});

test("job manager: jobs belong to their session; closing it cancels the job", async () => {
  const jobs = new JobManager();
  const job = jobs.start("wait", "sleep", (ctx) => ctx.sleep(10_000).then(() => "slept"), "a");
  assert.equal(jobs.get(undefined, "b"), undefined);
  assert.equal(jobs.get(job.id, "b"), undefined);
  assert.equal(await jobs.cancel(undefined, "b"), undefined);
  assert.throws(() => jobs.start("other", "x", async () => "x", "b"), /Another MCP session/);
  assert.equal(await jobs.cancelOwnedBy("b"), undefined);
  assert.equal(jobs.get(job.id, "a")!.state, "running");
  await jobs.cancelOwnedBy("a");
  assert.equal(jobs.get(job.id, "a")!.state, "cancelled");
  assert.equal(jobs.get(undefined, "b"), undefined); // history stays private too
});

test("job manager: a job stops at the overall time limit", async () => {
  const stopped: string[] = [];
  const jobs = new JobManager(() => {}, async () => void stopped.push("released"), 60);
  const job = jobs.start("wait", "forever", (ctx) => ctx.sleep(10_000).then(() => "slept"));
  const done = await jobs.wait(job.id, 2000);
  assert.equal(done!.state, "failed");
  assert.match(done!.result!, /time limit/);
  assert.deepEqual(stopped, ["released"]);
});

test("job tools are scoped to the session that started the job", async () => {
  const world = new FakeWorld();
  const rt = new AgentRuntime(world, { dbPath: ":memory:" });
  const run = (session: AgentSession, name: string, args: Record<string, unknown> = {}) => {
    const def = AGENT_TOOLS.find((t) => t.name === name)!;
    return def.run(rt, session, z.object(def.inputSchema).parse(args));
  };
  const a = new AgentSession();
  const b = new AgentSession();
  const job = rt.jobs.start("wait", "sleep", (ctx) => ctx.sleep(10_000).then(() => "slept"), a.id);
  assert.match(await run(b, "job_status", { waitSeconds: 0 }), /another MCP session/);
  assert.match(await run(b, "job_cancel"), /another MCP session/);
  assert.equal(rt.jobs.get(job.id)!.state, "running");
  assert.match(await run(a, "job_cancel"), /cancelled job/);
  rt.close();
});

test("the agent database is created on first use, not at startup", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcpfabric-"));
  try {
    const dbPath = join(dir, "sub", "agent.db");
    const rt = new AgentRuntime(new FakeWorld(), { dbPath, worldOverride: "w" });
    assert.equal(existsSync(dbPath), false);
    rt.memory.add("w", { kind: "note", title: "hello" });
    assert.equal(existsSync(dbPath), true);
    rt.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("jobs eat when hungry, the food that fits, and keep the tool in hand", async () => {
  const { world, tool } = setup();
  world.give("minecraft:stone_pickaxe", 1, 0).give("minecraft:rotten_flesh", 3, 1).give("minecraft:apple", 2, 2).give("minecraft:bread", 2, 12);
  world.player.food = 11;
  const out = await tool("travel_to", { x: 12, z: 0, waitSeconds: 30 });
  assert.match(out, /\[done\][\s\S]*ate bread \(food 11 → 16\)/);
  assert.deepEqual(world.calls.filter((c) => c.startsWith("eat:")), ["eat:minecraft:bread"], "once is enough, and nothing rotten");
  assert.equal(world.slots.get(0)?.id, "minecraft:stone_pickaxe");
  assert.equal(world.slots.get(12)?.count, 1, "the rest of the bread is back in its slot");
  assert.equal(world.player.selected, 0);
});

test("a job fights back with the sword and then holds its tool again", async () => {
  const { world, tool } = setup();
  world.give("minecraft:stone_pickaxe", 1, 0).give("minecraft:wooden_axe", 1, 1).give("minecraft:iron_sword", 1, 2);
  world.mobs.push({ uuid: "zombie-1", type: "minecraft:zombie", x: 2, y: 64, z: 1, health: 5 });
  world.mobs.push({ uuid: "enderman-1", type: "minecraft:enderman", x: 1, y: 64, z: 1, health: 40 });
  world.set({ x: 3, y: 64, z: 0 }, "minecraft:stone");
  const selected: number[] = [];
  const call = world.call.bind(world);
  world.call = async (method: string, params: Record<string, unknown> = {}) => {
    if (method === "interact.attackEntity") selected.push(world.player.selected);
    return call(method, params) as never;
  };
  const out = await tool("collect_blocks", { blocks: ["stone"], count: 1, waitSeconds: 30 });
  assert.match(out, /\[done\]/);
  assert.deepEqual(selected, [2], "one hit, with the sword");
  assert.equal(world.player.selected, 0);
  assert.equal(world.mobs[0]?.uuid, "enderman-1", "an enderman that did nothing is left alone");
});

test("craft_item plans through locked recipes that its own steps unlock", async () => {
  const world = new FakeWorld();
  world.recipes = vanillaRecipes().map((r) => (r.result.id === "minecraft:stick" ? { ...r, known: false } : r));
  world.give("minecraft:oak_log", 1, 0);
  const call = world.call.bind(world);
  world.call = async (method: string, params: Record<string, unknown> = {}) => {
    // Having planks unlocks sticks.
    if (method === "recipes.query" && world.count("minecraft:oak_planks") > 0) world.recipes = world.recipes.map((r) => ({ ...r, known: true }));
    return call(method, params) as never;
  };
  const { tool } = setup(world);
  assert.match(await tool("craft_item", { item: "stick", waitSeconds: 30 }), /\[done\]/);
  assert.equal(world.count("minecraft:stick"), 4);
});

test("do_steps stops at a failed step, skips an optional one and refuses bad steps up front", async () => {
  const { world, tool } = setup();
  world.set({ x: 4, y: 64, z: 2 }, "minecraft:oak_log");
  const log = { tool: "collect_blocks", args: { blocks: ["oak_log"], count: 1 } };
  const out = await tool("do_steps", { steps: [{ tool: "sleep_in_bed", optional: true }, log, { tool: "craft_item", args: { item: "nothing" } }, { tool: "eat_food" }], waitSeconds: 30 });
  assert.match(out, /\[failed\]/);
  assert.match(out, /1\/4 sleep_in_bed ✗ it is day[\s\S]*2\/4 collect_blocks ✓[\s\S]*3\/4 craft_item ✗ missing materials[\s\S]*not done: eat_food/);
  await assert.rejects(tool("do_steps", { steps: [log, { tool: "recall" }] }), /step 2: recall is not a job tool/);
  await assert.rejects(tool("do_steps", { steps: [{ tool: "collect_blocks", args: { blocks: ["oak_log"] } }] }), /step 1 \(collect_blocks\): count/);
  await assert.rejects(tool("do_steps", { steps: [{ tool: "do_steps", args: { steps: [log] } }] }), /not a job tool/);
});

test("a job runs down an archer that hits it", async () => {
  const { world, tool } = setup();
  world.give("minecraft:iron_sword", 1, 2);
  world.mobs.push({ uuid: "s", type: "minecraft:skeleton", x: 10, y: 64, z: 9, health: 14 });
  setTimeout(() => (world.player.health = 17), 2000);
  const out = await tool("stand_guard", { seconds: 10, waitSeconds: 30 });
  assert.match(out, /shot at by a skeleton @ 10 64 9: going for it[\s\S]*the skeleton is gone/);
  assert.equal(world.mobs.length, 0);
});

test("beds are only used where they do not explode", async () => {
  const { world, tool } = setup();
  world.dayTime = 14_000;
  world.player.dimension = "minecraft:the_nether";
  world.set({ x: 2, y: 64, z: 1 }, "minecraft:red_bed");
  assert.match(await tool("sleep_in_bed", { waitSeconds: 10 }), /\[failed\][\s\S]*beds explode/);
  assert.ok(!world.calls.includes("interact.placeBlock"));
});

test("fuel: coal before wood, and never what later steps need", () => {
  assert.deepEqual(chooseFuel({ "minecraft:oak_planks": 9, "minecraft:coal": 2 }, {}, 9), { id: "minecraft:coal", count: 2 });
  assert.deepEqual(chooseFuel({ "minecraft:oak_planks": 5, "minecraft:coal": 1 }, { "minecraft:coal": 1 }, 3), { id: "minecraft:oak_planks", count: 2 });
  assert.equal(chooseFuel({ "minecraft:oak_planks": 5, "minecraft:warped_planks": 9 }, { "minecraft:oak_planks": 4 }, 3), undefined);
});

test("a job leaves a creeper's range between hits, then goes on with its work", async () => {
  const { world, tool } = setup();
  world.set({ x: 4, y: 64, z: 2 }, "minecraft:oak_log");
  world.mobs.push({ uuid: "creeper-1", type: "minecraft:creeper", x: 2, y: 64, z: 0, health: 14 });
  world.mobStep = 1.5;
  let farthest = 0;
  const call = world.call.bind(world);
  world.call = async (method: string, params: Record<string, unknown> = {}) => {
    const creeper = world.mobs[0];
    if (creeper) farthest = Math.max(farthest, Math.hypot(creeper.x - world.player.x, creeper.z - world.player.z));
    return call(method, params) as never;
  };
  const out = await tool("collect_blocks", { blocks: ["oak_log"], count: 1, waitSeconds: 40 });
  assert.match(out, /keeping away/);
  assert.match(out, /\[done\][\s\S]*broke 1\/1 oak_log/);
  assert.ok(farthest > 7, `it got out of the fuse range (${farthest.toFixed(1)})`);
});

test("a job under water swims up for air before it runs out", async () => {
  const { world, tool } = setup();
  world.give("minecraft:stone_pickaxe", 1, 0);
  world.set({ x: 3, y: 64, z: 0 }, "minecraft:stone");
  Object.assign(world.player, { inWater: true, air: 60, y: 58 });
  const out = await tool("collect_blocks", { blocks: ["stone"], count: 1, waitSeconds: 30 });
  assert.match(out, /out of breath under water \(air 60\/300\): swimming up/);
  assert.equal(world.player.air, 300);
});

test("a tunnel throws away rubble when the inventory is full and goes on", async () => {
  const { world, tool } = setup();
  world.give("minecraft:stone_pickaxe", 1, 0).give("minecraft:torch", 5, 1).give("minecraft:cobblestone", 64, 2);
  for (let slot = 3; slot < 36; slot++) world.give("minecraft:cobbled_deepslate", 64, slot);
  for (let z = 1; z <= 4; z++) for (const y of [64, 65]) world.set({ x: 0, y, z }, "minecraft:stone");
  const out = await tool("mine_tunnel", { direction: "south", length: 3, comeBack: false, waitSeconds: 50 });
  assert.match(out, /inventory full: threw away cobbled_deepslate×2112/);
  assert.match(out, /\[done\][\s\S]*done: 3m of tunnel/);
  assert.equal(world.count("minecraft:cobblestone") >= 64, true, "a stack kept for pillars");
});

test("the companion understands its friend's chat, in Turkish and English", async () => {
  const { parseCommand } = await import("../src/agent/companion.js");
  const kind = (t: string) => parseCommand(t)?.kind;
  assert.equal(kind("gel"), "come");
  assert.equal(kind("Yanıma gel!"), "come");
  assert.equal(kind("beni takip et"), "follow");
  assert.equal(kind("dur"), "stop");
  assert.equal(kind("eve dön"), "home");
  assert.equal(kind("uyu"), "sleep");
  assert.deepEqual(parseCommand("beni koru"), { kind: "guard", on: true });
  assert.deepEqual(parseCommand("korumayı bırak"), { kind: "guard", on: false });
  assert.deepEqual(parseCommand("rutin kapat"), { kind: "routine", on: false });
  const give = parseCommand("bana 16 odun getir");
  assert.ok(give?.kind === "give" && give.count === 16 && give.item.label === "odun" && give.item.match("minecraft:birch_log"));
  const deste = parseCommand("bir deste taş ver");
  assert.ok(deste?.kind === "give" && deste.count === 64 && deste.item.fetch === "cobblestone");
  const dflt = parseCommand("ekmek getir");
  assert.ok(dflt?.kind === "give" && dflt.count === 8);
  const en = parseCommand("give me 3 diamond");
  assert.ok(en?.kind === "give" && en.count === 3 && en.item.fetch === "diamond");
  const col = parseCommand("32 taş topla");
  assert.ok(col?.kind === "collect" && col.count === 32 && col.item.collect?.includes("stone"));
  assert.equal(parseCommand("elmas topla"), undefined, "diamonds are not gathered blindly");
  assert.equal(kind("madene git"), "mine");
  assert.equal(kind("sandıkları düzenle"), "sort");
  assert.equal(kind("tarlaya bak"), "farm");
  assert.equal(parseCommand("nether'a git"), undefined, "the Nether is not a chat errand");
  const tr = parseCommand("takas zümrüt için");
  assert.ok(tr?.kind === "trade" && tr.want?.fetch === "emerald");
  assert.equal(kind("takas"), "trade");
  assert.equal(kind("nasılsın"), "status");
  assert.equal(kind("neredesin"), "where");
  assert.equal(kind("çantanda ne var"), "bag");
  assert.equal(parseCommand("bir şarkı söyle"), undefined);
  assert.equal(kind("demirleri erit"), "smelt");
  assert.deepEqual(parseCommand("bana zırh yap"), { kind: "armor", forMe: false });
  assert.deepEqual(parseCommand("kendine zırh yap"), { kind: "armor", forMe: true });
  assert.equal(kind("balık tut"), "fish");
  assert.equal(kind("bana 3 balık getir"), undefined, "a fish to give is not a fishing trip (no word for it yet)");
  assert.equal(kind("evin etrafına çit çek"), "fence");
  assert.equal(kind("bize bir köy bul"), "village");
  assert.equal(kind("buraya ev yap"), "house");
  assert.equal(kind("hayvan ağılı yap"), "pen");
  assert.equal(kind("burada bekle"), "wait");
});
