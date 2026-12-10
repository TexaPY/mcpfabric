import assert from "node:assert/strict";
import { test } from "node:test";

import type { Recipe } from "../src/agent/body.js";
import { collectRecipes, formatPlan, plan } from "../src/agent/planner.js";
import { vanillaRecipes } from "./fake-world.js";

function index(recipes: Recipe[]): (id: string) => Recipe[] {
  return (id) => recipes.filter((r) => r.result.id === id);
}

test("wooden pickaxe from logs: planks, sticks, then the pickaxe on a table", () => {
  const p = plan("minecraft:wooden_pickaxe", 1, { "minecraft:oak_log": 3 }, index(vanillaRecipes()));
  assert.deepEqual(p.gather, {});
  const planks = p.steps.filter((s) => s.output.id === "minecraft:oak_planks").reduce((n, s) => n + s.output.count, 0);
  assert.ok(planks >= 5, "3 planks for the head + 2 for sticks");
  assert.equal(p.steps.at(-1)!.output.id, "minecraft:wooden_pickaxe");
  assert.ok(p.steps.at(-1)!.needsTable);
  assert.ok(p.steps.findIndex((s) => s.output.id === "minecraft:stick") < p.steps.length - 1);
  assert.equal(p.uses["minecraft:oak_log"], 2);
  assert.match(formatPlan(p), /craftable now from inventory/);
});

test("uses stock first and chooses the alternative that is in the inventory", () => {
  const p = plan("minecraft:stick", 4, { "minecraft:birch_planks": 2 }, index(vanillaRecipes()));
  assert.equal(p.steps.length, 1);
  assert.deepEqual(p.steps[0]!.inputs, { "minecraft:birch_planks": 2 });
  assert.deepEqual(p.gather, {});
});

test("missing materials become gather entries; smelting shows up as a step", () => {
  const p = plan("minecraft:iron_pickaxe", 1, { "minecraft:stick": 2 }, index(vanillaRecipes()));
  assert.deepEqual(p.gather, { "minecraft:raw_iron": 3 }, "raw iron is gathered, not crafted back from blocks or nuggets");
  assert.ok(p.steps.some((s) => s.kind === "smelt" && s.output.id === "minecraft:iron_ingot"));
  assert.deepEqual(p.locked, ["minecraft:iron_pickaxe"]);
  const text = formatPlan(p);
  assert.match(text, /needs materials first/);
  assert.match(text, /fuel: 3 smelts/);
});

test("knownOnly treats locked recipes as unavailable", () => {
  const p = plan("minecraft:iron_pickaxe", 1, {}, index(vanillaRecipes()), { knownOnly: true });
  assert.deepEqual(p.gather, { "minecraft:iron_pickaxe": 1 });
  assert.deepEqual(p.steps, []);
});

test("cycles (ingot ↔ block ↔ nugget) terminate", () => {
  const p = plan("minecraft:iron_block", 1, {}, index(vanillaRecipes()));
  assert.ok(p.steps.length > 0);
  assert.equal(p.gather["minecraft:raw_iron"], 9);
});

test("collectRecipes walks the graph breadth-first with one fetch per level", async () => {
  const all = vanillaRecipes();
  const fetches: string[][] = [];
  const cache = await collectRecipes(
    "minecraft:wooden_pickaxe",
    async (ids) => {
      fetches.push(ids);
      return all.filter((r) => ids.includes(r.result.id));
    },
    new Map(),
  );
  assert.ok(cache.get("minecraft:stick")!.length > 0);
  assert.ok(cache.has("minecraft:oak_planks"));
  assert.ok(fetches.length <= 4, `levels fetched: ${fetches.length}`);
});

test("a graph full of loops is planned at once, and looped raw materials are gathered", () => {
  // Every colour of wool can be dyed into every other one; white wool also comes from string.
  const colours = Array.from({ length: 16 }, (_, i) => `minecraft:c${i}_wool`);
  const recipe = (result: string, count: number, ingredients: string[][]): Recipe => ({ ref: `${result}${ingredients.length}`, known: false, type: "crafting", result: { id: result, count }, ingredients });
  const recipes = [
    ...colours.map((c, i) => recipe(c, 1, [[`minecraft:c${i}_dye`], colours.filter((o) => o !== c)])),
    ...colours.map((_, i) => recipe(`minecraft:c${i}_dye`, 2, [colours.map((_c, k) => `minecraft:c${k}_dye`).filter((_c, k) => k !== i), [`minecraft:c${i}_flower`]])),
    recipe(colours[0]!, 1, [["minecraft:string"], ["minecraft:string"], ["minecraft:string"], ["minecraft:string"]]),
    recipe("minecraft:bed", 1, [[colours[0]!], [colours[0]!], [colours[0]!]]),
    recipe("minecraft:bread", 1, [["minecraft:wheat"], ["minecraft:wheat"], ["minecraft:wheat"]]),
    recipe("minecraft:wheat", 9, [["minecraft:hay_block"]]),
    recipe("minecraft:hay_block", 1, Array.from({ length: 9 }, () => ["minecraft:wheat"])),
  ];
  const recipesFor = (id: string) => recipes.filter((r) => r.result.id === id);
  const started = Date.now();
  assert.deepEqual(plan("minecraft:bed", 1, {}, recipesFor).gather, { "minecraft:string": 12 });
  assert.ok(Date.now() - started < 1000, "planned in no time");
  assert.deepEqual(plan("minecraft:bread", 2, {}, recipesFor).gather, { "minecraft:wheat": 6 }, "wheat is grown, not unpacked from hay made of wheat");
  const stocked = plan("minecraft:bread", 2, { "minecraft:hay_block": 1 }, recipesFor);
  assert.deepEqual(stocked.gather, {});
  assert.deepEqual(stocked.uses, { "minecraft:hay_block": 1 }, "unless there is hay");
});

test("slots of a recipe may take different woods", () => {
  const planks = ["minecraft:oak_planks", "minecraft:spruce_planks"];
  const recipes: Recipe[] = [
    ...["oak", "spruce"].map((w) => ({ ref: w, known: true, type: "crafting", result: { id: `minecraft:${w}_planks`, count: 4 }, ingredients: [[`minecraft:${w}_log`]] })),
    { ref: "chest", known: true, type: "crafting", result: { id: "minecraft:chest", count: 1 }, ingredients: Array.from({ length: 8 }, () => planks) },
  ];
  const p = plan("minecraft:chest", 1, { "minecraft:oak_planks": 3, "minecraft:oak_log": 1, "minecraft:spruce_log": 12 }, (id) => recipes.filter((r) => r.result.id === id));
  assert.deepEqual(p.gather, {});
  assert.equal(p.steps.at(-1)!.output.id, "minecraft:chest");
});
