import assert from "node:assert/strict";
import { test } from "node:test";
import { highestAhead, landingSpot } from "../src/agent/elytra.js";

const heights = (entries: [number, number, number | undefined][]) => new Map(entries.map(([cx, cz, y]) => [`${cx},${cz}`, y] as const));

test("cruise height follows the highest ground along the way", () => {
  const h = heights([[0, 0, 70], [1, 0, 90], [2, 0, 130], [3, 0, 64]]);
  assert.equal(highestAhead(h, { x: 2, y: 100, z: 8 }, { x: 60, y: 0, z: 8 }, 96), 130);
  assert.equal(highestAhead(h, { x: 2, y: 100, z: 8 }, { x: 60, y: 0, z: 8 }, 16), 90, "only as far ahead as asked");
  assert.equal(highestAhead(h, { x: 2, y: 100, z: 8 }, { x: 200, y: 0, z: 8 }, 96), 150, "chunks not seen yet count as mountains");
  assert.equal(highestAhead(heights([[0, 0, undefined]]), { x: 2, y: 100, z: 8 }, { x: 8, y: 0, z: 8 }, 8), 64, "water is sea level");
});

test("landing goes to dry ground when the target is water", () => {
  const h = heights([[0, 0, undefined], [1, 0, undefined], [3, 0, 72], [0, 5, 80]]);
  assert.deepEqual(landingSpot(heights([[0, 0, 70]]), { x: 5, y: 0, z: 5 }), { x: 5, y: 70, z: 5 });
  assert.deepEqual(landingSpot(h, { x: 8, y: 0, z: 8 }), { x: 56, y: 72, z: 8 }, "the nearest land chunk");
  assert.equal(landingSpot(heights([[0, 0, undefined]]), { x: 8, y: 0, z: 8 }), undefined);
});
