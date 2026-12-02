import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { afterAll, describe, expect, it } from 'vitest';
import type { Db } from '@/db';
import * as t from '@/db/schema';
import { loadData } from '@/server/snapshot';

/**
 * Migration 0014 splits organizations that already used production houses (when houses shared one
 * warehouse and one set of recipes) into independent houses. This builds such a database on the
 * schema as it was before, then applies the migration and checks what each house ends up with.
 */
const HOUSE_ISOLATION = 14;
const folder = path.join(process.cwd(), 'drizzle');
const dirs: string[] = [];

/** A copy of the migrations folder that stops before migration `upTo`. */
function migrationsBefore(upTo: number) {
  const dir = mkdtempSync(path.join(tmpdir(), 'stockops-mig-'));
  dirs.push(dir);
  cpSync(folder, dir, { recursive: true });
  const file = path.join(dir, 'meta', '_journal.json');
  const journal = JSON.parse(readFileSync(file, 'utf8'));
  journal.entries = journal.entries.filter((e: { idx: number }) => e.idx < upTo);
  writeFileSync(file, JSON.stringify(journal));
  return dir;
}

afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

describe('migration to part deliveries', () => {
  it('keeps what was received as a first delivery and leaves stock and closed items as they were', async () => {
    const client = new PGlite();
    const db = drizzle(client);
    await migrate(db, { migrationsFolder: migrationsBefore(16) });
    await client.exec(`
      insert into organizations (id, name) values ('org1', 'Plant');
      insert into users (id, organization_id, name, username, password_hash, role, is_owner) values ('u1', 'org1', 'Owner', 'owner1', 'x', 'Admin', true);
      insert into ingredients (id, organization_id, name, pack, pipeline) values ('a', 'org1', 'A', 25, 0), ('b', 'org1', 'B', 25, 100), ('c', 'org1', 'C', 25, 0);
      insert into purchase_orders (id, organization_id, code, status, placed_on, created_by) values ('po1', 'org1', 'PO-1', 'Open', '2026-11-10', 'u1');
      insert into po_lines (po_id, ingredient_id, packs, qty, position, received_qty, received_on, received_by, receive_note) values
        ('po1', 'a', 4, 100, 0, 60, '2026-11-12', 'u1', 'short'), ('po1', 'b', 4, 100, 1, null, null, null, null), ('po1', 'c', 1, 25, 2, 0, '2026-11-12', 'u1', null);
    `);
    await migrate(db, { migrationsFolder: folder });
    const d = await loadData(db as unknown as Db, { organizationId: 'org1', houseId: null });
    const [po] = d.pos;
    expect(po).toMatchObject({ id: 'PO-1', status: 'Open', issuedBy: 'Owner' });
    expect(po.pending).toBeUndefined();
    expect(po.lines.map((l) => [l.ing, l.done, l.receipts!.length])).toEqual([['a', true, 1], ['b', false, 0], ['c', true, 0]]);
    expect(po.lines[0].receipts).toEqual([{ qty: 60, grn: '', date: '2026-11-12', by: 'Owner', note: 'short' }]);
    expect(d.ingredients.map((i) => i.pipeline)).toEqual([0, 100, 0]);
    await client.close();
  });
});

describe('migration to independent production houses', () => {
  it('the oldest house keeps everything; other houses get their own copies with no stock', async () => {
    const client = new PGlite();
    const db = drizzle(client);
    await migrate(db, { migrationsFolder: migrationsBefore(HOUSE_ISOLATION) });

    // An organization with two houses sharing materials, stock and recipes, and one without houses.
    await client.exec(`
      insert into organizations (id, name) values ('org1', 'Two houses'), ('org2', 'One plant');
      insert into users (id, organization_id, name, username, password_hash, role, is_owner) values ('u1', 'org1', 'Owner', 'owner1', 'x', 'Admin', true);
      insert into production_houses (id, organization_id, name, created_at) values
        ('hA', 'org1', 'Unit A', '2026-11-01'), ('hB', 'org1', 'Unit B', '2026-11-02');
      insert into ingredients (id, organization_id, name, unit, kind, cost, pack, pack_name, par, in_hand, pipeline, position) values
        ('sugar', 'org1', 'Sugar', 'kg', 'ingredient', 100, 25, 'bag', 50, 400, 25, 0),
        ('box', 'org1', 'Box', 'pcs', 'packaging', 5, 100, 'bundle', 200, 900, 0, 1),
        ('salt', 'org2', 'Salt', 'kg', 'ingredient', 10, 25, 'bag', 10, 60, 0, 0);
      insert into products (id, organization_id, name, batch_kg, units_per_batch, units_per_case, position) values
        ('fudge', 'org1', 'Fudge', 100, 400, 20, 0), ('brine', 'org2', 'Brine', 50, 100, 10, 0);
      insert into recipe_lines (product_id, ingredient_id, qty_per_batch, position) values ('fudge', 'sugar', 40, 0), ('fudge', 'box', 20, 1), ('brine', 'salt', 5, 0);
      insert into purchase_orders (id, organization_id, code, status, placed_on) values ('po1', 'org1', 'PO-1', 'Open', '2026-11-10');
      insert into po_lines (po_id, ingredient_id, packs, qty) values ('po1', 'sugar', 1, 25);
      insert into stock_movements (organization_id, ingredient_id, field, delta, balance_after, reason, ref) values ('org1', 'sugar', 'pipeline', 25, 25, 'po_created', 'PO-1');
      insert into production_forecasts (id, organization_id, product_id, house_id, batches, target_date) values
        ('fcA', 'org1', 'fudge', 'hA', 2, '2026-12-01'), ('fcB', 'org1', 'fudge', 'hB', 3, '2026-12-02'), ('fc0', 'org1', 'fudge', null, 1, '2026-12-03'),
        ('fc2', 'org2', 'brine', null, 1, '2026-12-01');
      insert into production_batches (id, organization_id, batch_no, produced_on, product_id, house_id, planned_kg, actual_kg, units, cases, material_cost) values
        ('batA', 'org1', 'B-1', '2026-11-12', 'fudge', 'hA', 100, 100, 400, 20, 4100),
        ('batB', 'org1', 'B-2', '2026-11-13', 'fudge', 'hB', 100, 95, 380, 19, 4100),
        ('bat2', 'org2', 'B-1', '2026-11-13', 'brine', null, 50, 50, 100, 10, 50);
      insert into production_batch_materials (batch_id, ingredient_id, qty) values ('batA', 'sugar', 40), ('batB', 'sugar', 40), ('batB', 'box', 20);
    `);

    await migrate(db, { migrationsFolder: folder });
    const d = db as unknown as Db;
    const inA = await loadData(d, { organizationId: 'org1', houseId: 'hA' });
    const inB = await loadData(d, { organizationId: 'org1', houseId: 'hB' });

    // Unit A (the oldest) keeps the originals with their stock, the request and the plan that had no house.
    expect(inA.ingredients.map((i) => [i.id, i.inHand, i.pipeline])).toEqual([['sugar', 400, 25], ['box', 900, 0]]);
    expect(inA.products.map((p) => p.id)).toEqual(['fudge']);
    expect(inA.pos.map((p) => p.id)).toEqual(['PO-1']);
    expect(inA.forecasts.map((f) => f.id).sort()).toEqual(['fc0', 'fcA']);
    expect(inA.batches.map((b) => b.id)).toEqual(['batA']);

    // Unit B has its own copies: same materials and recipe, no stock, and its plan and batch point at them.
    expect(inB.ingredients.map((i) => [i.name, i.par, i.inHand, i.pipeline])).toEqual([['Sugar', 50, 0, 0], ['Box', 200, 0, 0]]);
    expect(inB.ingredients.every((i) => !['sugar', 'box'].includes(i.id))).toBe(true);
    expect(inB.products.map((p) => p.name)).toEqual(['Fudge']);
    const fudgeB = inB.products[0].id;
    expect(fudgeB).not.toBe('fudge');
    const sugarB = inB.ingredients[0].id;
    expect(inB.recipes[fudgeB]).toEqual([{ ing: sugarB, qty: 40 }, { ing: inB.ingredients[1].id, qty: 20 }]);
    expect(inB.pos).toEqual([]);
    expect(inB.forecasts.map((f) => [f.id, f.productId])).toEqual([['fcB', fudgeB]]);
    expect(inB.batches.map((b) => [b.id, b.productId, b.actualKg])).toEqual([['batB', fudgeB, 95]]);
    const used = await d.select().from(t.productionBatchMaterials).where(eq(t.productionBatchMaterials.batchId, 'batB'));
    expect(used.map((u) => u.ingredientId).sort()).toEqual(inB.ingredients.map((i) => i.id).sort());

    // The organization without houses is exactly as it was.
    const plant = await loadData(d, { organizationId: 'org2', houseId: null });
    expect(plant.ingredients.map((i) => [i.id, i.inHand])).toEqual([['salt', 60]]);
    expect(plant.recipes).toEqual({ brine: [{ ing: 'salt', qty: 5 }] });
    expect(plant.batches.map((b) => b.id)).toEqual(['bat2']);
    expect(plant.forecasts.map((f) => f.id)).toEqual(['fc2']);
    await client.close();
  });
});
