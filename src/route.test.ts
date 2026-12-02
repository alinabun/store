// deno test src/
import assert from "node:assert/strict";
import { metres, nearestRoute } from "./route.ts";

Deno.test("metres: about 111 km per degree of latitude", () => {
  assert.equal(Math.round(metres({ lat: 4, lng: 73.5 }, { lat: 5, lng: 73.5 }) / 1000), 111);
  assert.equal(metres({ lat: 4.17, lng: 73.5 }, { lat: 4.17, lng: 73.5 }), 0);
});

Deno.test("nearestRoute: nearest first, then nearest to that one", () => {
  const a = { id: "a", lat: 4.1700, lng: 73.5000 }, b = { id: "b", lat: 4.1710, lng: 73.5000 };
  const c = { id: "c", lat: 4.1750, lng: 73.5000 }, far = { id: "far", lat: 4.2100, lng: 73.5400 };
  const ids = (xs: { id: string }[]) => xs.map((x) => x.id).join(",");
  assert.equal(ids(nearestRoute({ lat: 4.1745, lng: 73.5 }, [a, far, b, c])), "c,b,a,far");
  assert.equal(ids(nearestRoute(null, [a, far, c, b])), "a,b,c,far"); // no location: start at the first stop
  assert.deepEqual(nearestRoute(null, []), []);
});
