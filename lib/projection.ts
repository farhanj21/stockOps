/**
 * Raw material ordering from a production projection.
 *
 * 1. Projection: how many kg of each recipe has to be produced.
 * 2. Requirement: every recipe scaled to its projected kg, added up per material
 *    (ingredients keep their recipe percentages; packaging is rounded up to whole pieces).
 * 3. To request = requirement − in-hand stock − open purchase requests − other pipeline stock,
 *    rounded up to whole supplier packs.
 *
 * Raising a purchase request adds its quantity to a material's pipeline, so pipeline is split in
 * two here and each part is subtracted once: what is on open requests, and anything else
 * someone logged as on its way.
 */
import { num, round } from './format';
import { scaledQty } from './production';
import type { Data, Ingredient } from './types';

export interface ProjectionLine {
  i: Ingredient;
  /** Total requirement for the projection, in the material's unit. */
  need: number;
  inHand: number;
  /** Still awaited on open purchase requests. */
  onRequest: number;
  /** Pipeline stock that isn't on a purchase request. */
  pipeline: number;
  /** Requirement left after in-hand, purchase requests and pipeline (never below 0). */
  net: number;
  /** The final purchase request: net rounded up to whole supplier packs. */
  packs: number;
  qty: number;
  cost: number;
}

const EPS = 1e-9;

/** Quantity of a material still awaited on open purchase requests. */
export const onRequestQty = (i: Ingredient) => (i.requests ?? []).reduce((a, r) => a + r.qty, 0);

/** Pipeline stock beyond what open purchase requests account for. */
export const otherPipeline = (i: Ingredient) => Math.max(0, round(num(i.pipeline) - onRequestQty(i)));

/**
 * One line per material the projection needs. `kgOf` gives the projected kg for a product id
 * (the saved projection when left out).
 */
export function projectionLines(d: Data, kgOf: (productId: string) => number = (id) => num(d.products.find((p) => p.id === id)?.projKg)): ProjectionLine[] {
  const need: Record<string, number> = {};
  const byId = new Map(d.ingredients.map((i) => [i.id, i]));
  for (const p of d.products) {
    const kg = kgOf(p.id);
    const batchKg = num(p.batchKg);
    if (!(kg > 0) || !(batchKg > 0)) continue;
    const factor = kg / batchKg;
    for (const r of d.recipes[p.id] || []) {
      const i = byId.get(r.ing);
      if (!i || i.kind === 'utility') continue;
      need[i.id] = (need[i.id] ?? 0) + scaledQty(num(r.qty), i.kind, factor);
    }
  }
  return d.ingredients
    .filter((i) => need[i.id] > EPS)
    .map((i) => {
      const n = round(need[i.id]);
      const inHand = num(i.inHand);
      const onRequest = onRequestQty(i);
      const pipeline = otherPipeline(i);
      const net = Math.max(0, round(n - inHand - onRequest - pipeline));
      const packs = net > EPS ? Math.ceil(net / Math.max(num(i.pack), EPS) - EPS) : 0;
      const qty = round(packs * num(i.pack));
      return { i, need: n, inHand, onRequest, pipeline, net, packs, qty, cost: qty * num(i.cost) };
    });
}
