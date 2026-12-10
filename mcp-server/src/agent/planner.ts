/**
 * Crafting planner: expands a target item into craft / smelt steps over the recipe graph, consuming
 * what is already in the inventory, and lists the raw materials still to gather.
 *
 * Pure and synchronous: recipes are passed in, so it works for any version and any modpack the mod
 * reports recipes for. The algorithm is a depth-first expansion with a shared simulated inventory
 * (so intermediate products are reused), cycle detection (iron_block ↔ iron_ingot, nuggets) and a
 * per-slot choice among alternative ingredients (tags such as #planks).
 */
import type { Recipe } from "./body.js";
import { shortId } from "./format.js";

export type StepKind = "craft" | "smelt" | "other";

export interface PlanStep {
  kind: StepKind;
  recipe: Recipe;
  /** How many times the recipe runs. */
  times: number;
  output: { id: string; count: number };
  inputs: Record<string, number>;
  /** Needs a 3×3 crafting table (vs the 2×2 inventory grid) — only for crafting steps. */
  needsTable: boolean;
}

export interface Plan {
  target: { id: string; count: number };
  steps: PlanStep[];
  /** Raw materials with no usable recipe that still have to be obtained, id → count. */
  gather: Record<string, number>;
  /** Inventory items the plan consumes, id → count. */
  uses: Record<string, number>;
  /** Items that have recipes, but only ones the player has not unlocked yet. */
  locked: string[];
  /** Overproduced leftovers after all steps, id → count. */
  leftovers: Record<string, number>;
}

export interface PlanOptions {
  /** Only use recipes the player knows (they are the only ones the recipe book can place). */
  knownOnly?: boolean;
  /** Maximum recipe depth before an item is treated as a raw material. */
  maxDepth?: number;
}

const SMELT_TYPES = new Set(["smelting", "blasting", "smoking", "campfire_cooking"]);

export function stepKind(recipe: Recipe): StepKind {
  if (recipe.type === "crafting") return "craft";
  if (SMELT_TYPES.has(recipe.type)) return "smelt";
  return "other";
}

/** Smokers, blast furnaces and campfires make the same things as a plain furnace, which is easier to come by. */
const isSpecialFurnace = (r: Recipe) => stepKind(r) === "smelt" && r.type !== "smelting";

export function needsTable(recipe: Recipe): boolean {
  if (recipe.type !== "crafting") return false;
  if (recipe.width !== undefined && recipe.height !== undefined) return recipe.width > 2 || recipe.height > 2;
  return recipe.ingredients.length > 4;
}

/** Items obtained by gathering in vanilla are never worth crafting back from storage blocks. */
const RAW_COST = 3;
/** Mining an ore gives what is inside it; the block itself takes silk touch. */
const ORE_COST = 10;
const leafCost = (id: string) => (/_ore$/.test(id) ? ORE_COST : RAW_COST);

const PREFER_RAW = /(_log|_wood|_stem|_hyphae|cobblestone|dirt|sand|gravel|clay_ball|string|feather|leather)$/;

/**
 * Plan how to obtain `count` × `target`.
 *
 * @param recipesFor recipes producing an item (empty when it has none) — typically a cache over
 *   `recipes.query` filled before planning via {@link collectRecipes}.
 */
export function plan(
  target: string,
  count: number,
  inventory: Record<string, number>,
  recipesFor: (id: string) => Recipe[],
  opts: PlanOptions = {},
): Plan {
  const maxDepth = opts.maxDepth ?? 12;
  const stock = new Map(Object.entries(inventory).filter(([, n]) => n > 0));
  const steps: PlanStep[] = [];
  const gather: Record<string, number> = {};
  const uses: Record<string, number> = {};
  const locked = new Set<string>();
  const initial = new Map(stock);

  /** Recipes to consider for `id`; `record` notes items whose only recipes are still locked. */
  const usable = (id: string, record = false): Recipe[] => {
    const all = recipesFor(id).filter((r) => r.result.id === id && r.result.count > 0 && r.ingredients.length > 0);
    const byKind = all.filter((r) => stepKind(r) !== "other" || all.every((o) => stepKind(o) === "other"));
    // The recipe book only matters for crafting: a furnace takes any input.
    const known = byKind.filter((r) => r.known || stepKind(r) === "smelt").sort((a, b) => Number(isSpecialFurnace(a)) - Number(isSpecialFurnace(b)));
    if (known.length === 0 && byKind.length > 0 && record) locked.add(id);
    return opts.knownOnly || known.length > 0 ? known : byKind;
  };

  /** Items that have a usable recipe, found by walking the recipe graph from `id`. */
  const reach = (id: string, into: Map<string, Recipe[]>): void => {
    const queue = [id];
    for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
      if (into.has(next)) continue;
      const recipes = PREFER_RAW.test(next) ? [] : usable(next);
      into.set(next, recipes);
      for (const r of recipes) for (const alts of r.ingredients) for (const a of alts) if (!into.has(a)) queue.push(a);
    }
  };

  /**
   * Rough cost of making one `id` (raw leaves cost {@link RAW_COST}, what is in stock nothing), for
   * choosing recipes and alternatives. All costs of the graph are lowered together, starting from
   * infinity, until nothing changes, so graphs full of loops (dyes and wool) take no longer than
   * others. What is still infinite then only comes out of itself (wheat → hay → wheat): the part that
   * a storage block is unpacked into is a raw material after all.
   */
  const graph = new Map<string, Recipe[]>();
  let costs = new Map<string, number>();
  let costsFor = "";
  const raw = new Set<string>();
  const unpacks = (rc: Recipe) => rc.ingredients.length === 1 && rc.result.count > 1;
  const relax = (): void => {
    for (let changed = true; changed; ) {
      changed = false;
      for (const [item, recipes] of graph) {
        let best = costs.get(item)!;
        if (best === 0 || raw.has(item)) continue;
        for (const r of recipes) {
          let c = 0.1;
          for (const alts of r.ingredients) c += Math.min(...alts.map((a) => costs.get(a) ?? Infinity));
          best = Math.min(best, c / r.result.count);
        }
        if (best < costs.get(item)! - 1e-9) {
          costs.set(item, best);
          changed = true;
        }
      }
    }
  };
  const cost = (id: string): number => {
    if (!graph.has(id)) {
      reach(id, graph);
      costsFor = "";
    }
    const inStock = [...stock].filter(([, n]) => n > 0).map(([s]) => s).join();
    if (costsFor !== inStock + "|") {
      costsFor = inStock + "|";
      costs = new Map();
      // Items with recipes are made, not found: only recipe-less leaves are gathered.
      for (const [item, recipes] of graph) costs.set(item, (stock.get(item) ?? 0) > 0 ? 0 : recipes.length === 0 ? leafCost(item) : Infinity);
      raw.clear();
      relax();
      for (const [item, recipes] of graph) {
        if (costs.get(item) === Infinity && recipes.some(unpacks)) {
          raw.add(item);
          costs.set(item, RAW_COST);
        }
      }
      if (raw.size > 0) relax();
    }
    return costs.get(id)!;
  };

  /** Cost of making one more `id`, whatever is in stock of it. */
  const madeCost = (id: string): number => {
    cost(id);
    if (raw.has(id)) return RAW_COST;
    const recipes = graph.get(id) ?? [];
    if (recipes.length === 0) return leafCost(id);
    return Math.min(...recipes.map((rc) => (0.1 + rc.ingredients.reduce((sum, alts) => sum + Math.min(...alts.map((a) => costs.get(a) ?? Infinity)), 0)) / rc.result.count));
  };

  /** How many `id` one round of crafting makes from what is in stock. */
  const canMake = (id: string): number =>
    Math.max(
      0,
      ...usable(id).map((rc) => {
        const perItem: Record<string, number> = {};
        for (const alts of rc.ingredients) {
          const a = [...alts].sort((x, y) => (stock.get(y) ?? 0) - (stock.get(x) ?? 0))[0]!;
          perItem[a] = (perItem[a] ?? 0) + 1;
        }
        return Math.floor(Math.min(...Object.entries(perItem).map(([a, n]) => (stock.get(a) ?? 0) / n))) * rc.result.count;
      }),
    );

  const take = (id: string, n: number): number => {
    const have = stock.get(id) ?? 0;
    const used = Math.min(have, n);
    if (used > 0) {
      stock.set(id, have - used);
      if ((initial.get(id) ?? 0) > 0) {
        const fromInitial = Math.min(used, Math.max(0, (initial.get(id) ?? 0) - (uses[id] ?? 0)));
        if (fromInitial > 0) uses[id] = (uses[id] ?? 0) + fromInitial;
      }
    }
    return n - used;
  };

  const obtain = (id: string, n: number, depth: number, path: Set<string>): void => {
    let missing = take(id, n);
    if (missing <= 0) return;
    let recipes = depth >= maxDepth || path.has(id) || PREFER_RAW.test(id) ? [] : usable(id, true);
    cost(id);
    // A raw material is only made from storage blocks that are there.
    if (raw.has(id)) recipes = recipes.filter((rc) => rc.ingredients.every((alts) => alts.some((a) => (stock.get(a) ?? 0) > 0)));
    const next = new Set(path).add(id);
    // Something that is being made already cannot be an ingredient of itself.
    const slotCost = (a: string) => (next.has(a) && (stock.get(a) ?? 0) === 0 ? Infinity : cost(a));
    const recipe = chooseRecipe(recipes, (alts) => Math.min(...alts.map(slotCost)));
    if (!recipe) {
      gather[id] = (gather[id] ?? 0) + missing;
      return;
    }
    const times = Math.ceil(missing / recipe.result.count);
    const inputs: Record<string, number> = {};
    for (const alts of recipe.ingredients) {
      const pick = chooseAlternative(alts, times, stock, inputs, (a) => (next.has(a) ? Infinity : madeCost(a)), canMake);
      inputs[pick] = (inputs[pick] ?? 0) + times;
    }
    for (const [input, need] of Object.entries(inputs)) obtain(input, need, depth + 1, next);
    const produced = times * recipe.result.count;
    steps.push({
      kind: stepKind(recipe),
      recipe,
      times,
      output: { id, count: produced },
      inputs,
      needsTable: needsTable(recipe),
    });
    stock.set(id, (stock.get(id) ?? 0) + produced - missing);
    missing = 0;
  };

  obtain(target, count, 0, new Set());

  const leftovers: Record<string, number> = {};
  for (const [id, n] of stock) {
    const extra = n - (initial.get(id) ?? 0);
    if (extra > 0) leftovers[id] = extra;
  }
  return { target: { id: target, count }, steps, gather, uses, locked: [...locked], leftovers };
}

/** The cheapest recipe, or undefined when every one of them loops back into what is being made. */
function chooseRecipe(recipes: Recipe[], slotCost: (alts: string[]) => number): Recipe | undefined {
  let best: Recipe | undefined;
  let bestCost = Infinity;
  for (const r of recipes) {
    const c = r.ingredients.reduce((sum, alts) => sum + slotCost(alts), 0) / r.result.count;
    if (c < bestCost) {
      best = r;
      bestCost = c;
    }
  }
  return best;
}

/**
 * The item for `need` more pieces of one ingredient slot, when `taken` is already spoken for by other
 * slots of the recipe: what there is enough of (most first), else what the stock makes enough of, else
 * the cheapest to make. Slots may
 * differ, so three oak planks and a pile of spruce logs still make a chest.
 */
function chooseAlternative(alts: string[], need: number, stock: Map<string, number>, taken: Record<string, number>, made: (id: string) => number, canMake: (id: string) => number): string {
  const left = (id: string) => (stock.get(id) ?? 0) - (taken[id] ?? 0);
  const enough = alts.filter((a) => left(a) >= need).sort((a, b) => left(b) - left(a));
  if (enough[0] !== undefined) return enough[0];
  const spare = (id: string) => left(id) + canMake(id);
  const makeable = alts.filter((a) => made(a) < Infinity && canMake(a) > 0 && spare(a) >= need).sort((a, b) => spare(b) - spare(a));
  if (makeable[0] !== undefined) return makeable[0];
  let best = alts[0]!;
  let bestCost = Infinity;
  for (const a of alts) {
    // A part of it may be there.
    const c = made(a) * (1 - Math.max(0, left(a)) / need);
    if (c < bestCost) {
      best = a;
      bestCost = c;
    }
  }
  return best;
}

/**
 * Breadth-first fetch of every recipe reachable from `target`, batching lookups per depth level.
 * Returns a map item id → recipes producing it (empty array when it has none). Use a fresh cache
 * per planning run: unlocking recipes during play changes the answers.
 */
export async function collectRecipes(
  target: string,
  fetch: (ids: string[]) => Promise<Recipe[]>,
  cache: Map<string, Recipe[]>,
  maxItems = 200,
): Promise<Map<string, Recipe[]>> {
  let frontier = [target];
  const seen = new Set<string>();
  while (frontier.length > 0 && seen.size < maxItems) {
    const want = frontier.filter((id) => !seen.has(id));
    want.forEach((id) => seen.add(id));
    const missing = want.filter((id) => !cache.has(id));
    if (missing.length > 0) {
      const recipes = await fetch(missing);
      for (const id of missing) cache.set(id, []);
      for (const r of recipes) {
        const list = cache.get(r.result.id) ?? [];
        list.push(r);
        cache.set(r.result.id, list);
      }
    }
    const next = new Set<string>();
    for (const id of want) {
      if (PREFER_RAW.test(id)) continue;
      for (const r of cache.get(id) ?? []) {
        // Follow every alternative (the mod caps a slot at 16): holding only cherry logs must
        // still find cherry_planks for a #planks slot. One batched lookup per level keeps it cheap.
        for (const alts of r.ingredients) for (const a of alts) if (!seen.has(a)) next.add(a);
      }
    }
    frontier = [...next];
  }
  return cache;
}

/** Human-readable plan. */
export function formatPlan(p: Plan): string {
  const lines: string[] = [];
  const gatherIds = Object.keys(p.gather);
  const verdict = p.steps.length === 0 && gatherIds.length === 0
    ? "already in inventory"
    : gatherIds.length === 0
      ? "craftable now from inventory"
      : "needs materials first";
  lines.push(`# plan ${shortId(p.target.id)} ×${p.target.count} — ${verdict}`);
  if (Object.keys(p.uses).length > 0) lines.push(`uses from inventory: ${fmtCounts(p.uses)}`);
  if (gatherIds.length > 0) lines.push(`gather: ${fmtCounts(p.gather)}`);
  if (p.locked.length > 0) {
    lines.push(`locked recipes (not unlocked yet, recipe book cannot place them): ${p.locked.map(shortId).join(", ")}`);
  }
  if (p.steps.length > 0) {
    lines.push("steps:");
    p.steps.forEach((s, i) => {
      const where = s.kind === "craft" ? (s.needsTable ? "crafting table" : "inventory 2×2") : s.kind === "smelt" ? s.recipe.type : s.recipe.station ? shortId(s.recipe.station) : s.recipe.type;
      lines.push(`${i + 1}. ${s.kind} ${shortId(s.output.id)} ×${s.output.count} ← ${fmtCounts(s.inputs)} [${where}]${s.times > 1 ? ` (${s.times} crafts)` : ""}`);
    });
  }
  const smelts = p.steps.filter((s) => s.kind === "smelt").reduce((n, s) => n + s.times, 0);
  if (smelts > 0) lines.push(`fuel: ${smelts} smelt${smelts === 1 ? "" : "s"} (1 coal or charcoal smelts 8, 1 plank 1.5)`);
  if (Object.keys(p.leftovers).length > 0) lines.push(`leftovers: ${fmtCounts(p.leftovers)}`);
  return lines.join("\n");
}

function fmtCounts(c: Record<string, number>): string {
  return Object.entries(c)
    .map(([id, n]) => `${shortId(id)}×${n}`)
    .join(" ");
}
