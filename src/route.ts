// Delivery rounds: distances and the order to go round. No DOM, so `deno test` runs it.
export interface Pin { lat: number; lng: number }

/** Metres between two points (haversine). */
export function metres(a: Pin, b: Pin): number {
  const rad = Math.PI / 180, dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.sqrt(h));
}

/** The order to go round the stops: the nearest to `from` first, then the nearest to that one, and so on.
 *  Without `from` (no location yet), it starts at the first stop. */
// shortcut: nearest-next, not the shortest round; fine for the ~10 deliveries a day, upgrade if routes get long.
export function nearestRoute<T extends Pin>(from: Pin | null, stops: T[]): T[] {
  const left = [...stops], route: T[] = [];
  let at: Pin | undefined = from ?? left[0];
  while (left.length) {
    let best = 0;
    for (let i = 1; i < left.length; i++) if (metres(at!, left[i]) < metres(at!, left[best])) best = i;
    const next = left.splice(best, 1)[0];
    route.push(next);
    at = next;
  }
  return route;
}
