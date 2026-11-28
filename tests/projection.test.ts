import { describe, expect, it } from 'vitest';
import { otherPipeline, projectionLines } from '@/lib/projection';
import { seed } from '@/lib/seed';

/** The sample plant, with PO-2040's open items marked on their materials as the server does. */
function plantData() {
  const d = seed();
  for (const i of d.ingredients) {
    i.requests = d.pos.filter((po) => po.status === 'Open').flatMap((po) => po.lines.filter((l) => l.ing === i.id && !l.received).map((l) => ({ id: po.id, qty: l.qty })));
  }
  return d;
}

describe('raw material ordering from a projection', () => {
  it('adds up each ingredient across recipes, scaled to the projected kg', () => {
    const d = plantData();
    // 10,000 kg fudge (28% sugar) + 3,000 kg coating (28.101% sugar)
    const kg: Record<string, number> = { fudge: 10000, coating: 3000 };
    const sugar = projectionLines(d, (id) => kg[id] ?? 0).find((l) => l.i.id === 'sugar')!;
    expect(sugar.need).toBeCloseTo(2800 + 843.03);
  });

  it('subtracts in-hand, open purchase requests and other pipeline once each, then rounds up to packs', () => {
    const d = plantData();
    const sugar = projectionLines(d, (id) => ({ fudge: 10000, coating: 3000 })[id] ?? 0).find((l) => l.i.id === 'sugar')!;
    // Pipeline 456 kg = 200 kg on PO-2040 + 256 kg logged by hand.
    expect(sugar).toMatchObject({ inHand: 2243, onRequest: 200, pipeline: 256 });
    expect(sugar.net).toBeCloseTo(3643.03 - 2243 - 200 - 256);
    expect(sugar).toMatchObject({ packs: 38, qty: 950 }); // 944.03 kg → 38 × 25 kg bags
    expect(sugar.cost).toBe(950 * 180);
  });

  it('requests nothing for a material that stock, requests and pipeline already cover', () => {
    const d = plantData();
    const sugar = projectionLines(d, (id) => (id === 'fudge' ? 500 : 0)).find((l) => l.i.id === 'sugar')!;
    expect(sugar).toMatchObject({ need: 140, net: 0, packs: 0, qty: 0 });
  });

  it('leaves out utilities and materials the projected recipes do not use', () => {
    const lines = projectionLines(plantData(), (id) => (id === 'fudge' ? 500 : 0));
    expect(lines.some((l) => l.i.kind === 'utility')).toBe(false);
    expect(lines.some((l) => l.i.id === 'pko')).toBe(false); // compound only
  });

  it('rounds packaging up to whole pieces for a part batch', () => {
    // 250.5 kg of a 500 kg recipe with 50 cartons per batch → 25.05 → 26 cartons
    const cartons = projectionLines(plantData(), (id) => (id === 'fudge' ? 250.5 : 0)).find((l) => l.i.id === 'cartons')!;
    expect(cartons.need).toBe(26);
  });

  it('uses the saved projection by default, and is empty without one', () => {
    const d = plantData();
    expect(projectionLines(d)).toEqual([]);
    d.products.find((p) => p.id === 'fudge')!.projKg = 500;
    expect(projectionLines(d).find((l) => l.i.id === 'sugar')!.need).toBe(140);
  });

  it('never counts pipeline below zero when requests exceed it', () => {
    const d = plantData();
    const sugar = d.ingredients.find((i) => i.id === 'sugar')!;
    sugar.pipeline = 50;
    expect(otherPipeline(sugar)).toBe(0);
  });
});
