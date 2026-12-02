import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '@/db';
import * as t from '@/db/schema';
import { buildModel } from '@/lib/mrp';
import { num } from '@/lib/format';
import type { Actor } from '@/server/actor';
import { AppError } from '@/server/errors';
import * as svc from '@/server/services';
import { loadData, loadSnapshot } from '@/server/snapshot';
import { PERMS } from '@/lib/roles';
import { projectionLines } from '@/lib/projection';
import { actorFor, freshDb, FUDGE, material, PASSWORD, plant, product, SUGAR } from './helpers';

let db: Db;
let close: () => Promise<void>;
let orgId: string;
let admin: Actor;
let warehouse: Actor;
let production: Actor;

beforeEach(async () => {
  ({ db, close, orgId } = await freshDb());
  admin = await actorFor(db, 'areyes');
  warehouse = await actorFor(db, 'msilva');
  production = await actorFor(db, 'pnair');
});
afterEach(async () => {
  await close();
});

/** What every delivery is recorded under. */
const GRN = { grn: 'GRN-1' };

const forbidden = (p: Promise<unknown>) => expect(p).rejects.toMatchObject({ code: 'forbidden' });
const movements = (id: string) => db.select().from(t.stockMovements).where(eq(t.stockMovements.ingredientId, id));
const firstForecast = async (productName: string) => {
  const p = await product(db, orgId, productName);
  const [f] = await db.select().from(t.forecasts).where(eq(t.forecasts.productId, p.id));
  return f;
};

describe('organizations', () => {
  it('creating an organization makes its creator the owner, an Admin, with an empty plant', async () => {
    const { userId } = await svc.createOrganization(db, { orgName: 'Lahore Sweets', name: 'Sara Khan', email: 'Sara@Example.com', username: 'SKhan', password: 'pw-12345678', sample: false });
    const owner = await svc.authenticate(db, 'skhan', 'pw-12345678');
    expect(owner).toMatchObject({ id: userId, role: 'Admin', isOwner: true, email: 'sara@example.com' });
    const d = await loadData(db, plant(owner.organizationId));
    expect(d.ingredients).toHaveLength(0);
    expect(d.users.map((u) => u.username)).toEqual(['skhan']);
  });

  it('can start with the sample plant', async () => {
    await svc.createOrganization(db, { orgName: 'Trial', name: 'T', email: 't@x.co', username: 'trial', password: 'pw-12345678', sample: true });
    const u = await svc.authenticate(db, 'trial', 'pw-12345678');
    const d = await loadData(db, plant(u.organizationId));
    expect(d.ingredients).toHaveLength(20);
    expect(d.products).toHaveLength(3);
    expect(d.forecasts.every((f) => f.by === 'T')).toBe(true);
  });

  it('usernames and emails are unique across the service', async () => {
    await expect(
      svc.createOrganization(db, { orgName: 'X', name: 'X', email: 'new@x.co', username: 'areyes', password: 'pw-12345678', sample: false }),
    ).rejects.toMatchObject({ code: 'conflict', fieldErrors: { username: expect.any(String) } });
    await expect(
      svc.createOrganization(db, { orgName: 'X', name: 'X', email: 'AREYES@plant1.co', username: 'other', password: 'pw-12345678', sample: false }),
    ).rejects.toMatchObject({ fieldErrors: { email: expect.any(String) } });
  });

  it("keeps each organization's data separate", async () => {
    await svc.createOrganization(db, { orgName: 'Other', name: 'O', email: 'o@x.co', username: 'other', password: 'pw-12345678', sample: true });
    const other = await actorFor(db, 'other');
    const theirSugar = await material(db, other.organizationId, SUGAR);
    // Our admin can't touch their material, plan or order, even with the right id.
    await expect(svc.stepStock(db, admin, theirSugar.id, 'inHand', 1)).rejects.toMatchObject({ code: 'not_found' });
    await expect(svc.updateMaterial(db, admin, theirSugar.id, { par: 1 })).rejects.toMatchObject({ code: 'not_found' });
    await expect(svc.removeMember(db, admin, other.userId)).rejects.toMatchObject({ code: 'not_found' });
    // Both have their own PO-2040; receiving ours leaves theirs open.
    await svc.receivePO(db, warehouse, 'PO-2040', GRN);
    const theirs = await loadData(db, plant(other.organizationId));
    expect(theirs.pos.find((p) => p.id === 'PO-2040')?.status).toBe('Open');
    expect((await loadSnapshot(db, admin)).data.users.map((u) => u.username)).not.toContain('other');
  });

  it('admins rename the organization', async () => {
    await svc.renameOrganization(db, admin, 'Plant 2');
    expect((await loadSnapshot(db, warehouse)).me.org.name).toBe('Plant 2');
  });

  it('admins upload and remove the organization logo', async () => {
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAwS2OUAAAAABJRU5ErkJggg==';
    expect((await loadSnapshot(db, admin)).me.org.logoUrl).toBeNull();
    await svc.setOrganizationLogo(db, admin, png);
    expect((await loadSnapshot(db, warehouse)).me.org.logoUrl).toMatch(/^\/api\/org-logo\?v=\d+$/);
    await expect(svc.setOrganizationLogo(db, admin, 'data:image/svg+xml;base64,PHN2Zz4=')).rejects.toMatchObject({ code: 'invalid' });
    await forbidden(svc.setOrganizationLogo(db, warehouse, png));
    await svc.setOrganizationLogo(db, admin, null);
    expect((await loadSnapshot(db, admin)).me.org.logoUrl).toBeNull();
    await forbidden(svc.renameOrganization(db, warehouse, 'Nope'));
  });
});

describe('team accounts', () => {
  it('admins create accounts that can sign in straight away', async () => {
    const res = await svc.createMember(db, admin, { name: 'Lena Fischer', username: 'LFischer', email: null, roleId: 'Production', password: 'temp-pass-1' });
    expect(res).toEqual({ name: 'Lena Fischer', username: 'lfischer', role: 'Production' });
    const u = await svc.authenticate(db, 'lfischer', 'temp-pass-1');
    expect(u).toMatchObject({ organizationId: orgId, role: 'Production', isOwner: false, createdBy: admin.userId });
  });

  it('only admins manage the team', async () => {
    const input = { name: 'X', username: 'xxx', email: null, roleId: 'Admin', password: '12345678' };
    await forbidden(svc.createMember(db, warehouse, input));
    await forbidden(svc.createMember(db, production, input));
    await forbidden(svc.setMemberRole(db, warehouse, warehouse.userId, 'Admin'));
    await forbidden(svc.resetMemberPassword(db, production, warehouse.userId, '12345678'));
    await forbidden(svc.removeMember(db, warehouse, production.userId));
  });

  it('protects the owner and stops admins locking themselves out', async () => {
    const other = await svc.createMember(db, admin, { name: 'Second Admin', username: 'admin2', email: null, roleId: 'Admin', password: '12345678' });
    const admin2 = await actorFor(db, other.username);
    await expect(svc.setMemberRole(db, admin2, admin.userId, 'Warehouse')).rejects.toMatchObject({ code: 'conflict' });
    await expect(svc.removeMember(db, admin2, admin.userId)).rejects.toMatchObject({ code: 'conflict' });
    await forbidden(svc.resetMemberPassword(db, admin2, admin.userId, '12345678'));
    await expect(svc.setMemberRole(db, admin2, admin2.userId, 'Warehouse')).rejects.toMatchObject({ code: 'conflict' });
    await expect(svc.removeMember(db, admin2, admin2.userId)).rejects.toMatchObject({ code: 'conflict' });
  });

  it('changing roles, resetting passwords and removing people', async () => {
    await svc.setMemberRole(db, admin, warehouse.userId, 'Production');
    expect((await actorFor(db, 'msilva')).role).toBe('Production');

    await db.insert(t.sessions).values({ id: 'sess-x', userId: warehouse.userId, expiresAt: new Date(Date.now() + 1e6) });
    await svc.resetMemberPassword(db, admin, warehouse.userId, 'brand-new-1');
    expect((await svc.authenticate(db, 'msilva', 'brand-new-1')).id).toBe(warehouse.userId);
    expect(await db.select().from(t.sessions).where(eq(t.sessions.userId, warehouse.userId))).toHaveLength(0);

    await svc.removeMember(db, admin, production.userId);
    await expect(svc.authenticate(db, 'pnair', PASSWORD)).rejects.toThrow('Incorrect username or password.');
    // The username is free again and their plans keep their name.
    await svc.createMember(db, admin, { name: 'Priya N', username: 'pnair', email: null, roleId: 'Production', password: '12345678' });
    expect((await loadData(db, plant(orgId))).forecasts[0].by).toBe('Priya Nair');
  });

  it('admins edit names and emails; emails stay unique and the owner is protected', async () => {
    await svc.updateMember(db, admin, warehouse.userId, { name: 'Mateo Silva', email: 'Mateo@Plant.example' });
    const [u] = await db.select().from(t.users).where(eq(t.users.id, warehouse.userId));
    expect(u).toMatchObject({ name: 'Mateo Silva', email: 'mateo@plant.example' });
    // Signing in by the new email works.
    expect((await svc.authenticate(db, 'mateo@plant.example', PASSWORD)).id).toBe(warehouse.userId);

    await expect(svc.updateMember(db, admin, production.userId, { name: 'Priya Nair', email: 'mateo@plant.example' })).rejects.toMatchObject({
      code: 'conflict',
      fieldErrors: { email: expect.any(String) },
    });
    await svc.updateMember(db, admin, warehouse.userId, { name: 'Mateo Silva', email: null });

    await forbidden(svc.updateMember(db, warehouse, production.userId, { name: 'X', email: null }));
    const other = await svc.createMember(db, admin, { name: 'Second Admin', username: 'admin2', email: null, roleId: 'Admin', password: '12345678' });
    await forbidden(svc.updateMember(db, await actorFor(db, other.username), admin.userId, { name: 'Not the owner', email: null }));
  });

  it('people change their own password with the current one', async () => {
    await expect(svc.changeOwnPassword(db, warehouse, 'wrong', 'new-pass-99')).rejects.toBeInstanceOf(AppError);
    await svc.changeOwnPassword(db, warehouse, PASSWORD, 'new-pass-99');
    expect((await svc.authenticate(db, 'msilva', 'new-pass-99')).id).toBe(warehouse.userId);
  });

  it('signs in by username or email with the right password only', async () => {
    expect((await svc.authenticate(db, 'AReyes', PASSWORD)).id).toBe(admin.userId);
    expect((await svc.authenticate(db, 'msilva@plant1.co', PASSWORD)).id).toBe(warehouse.userId);
    await expect(svc.authenticate(db, 'areyes', 'wrong')).rejects.toThrow('Incorrect username or password.');
    await expect(svc.authenticate(db, 'nobody', PASSWORD)).rejects.toThrow('Incorrect username or password.');
  });
});

describe('custom roles', () => {
  const NONE = { viewStock: false, viewOrders: false, viewPlan: false, stock: false, receive: false, request: false, issue: false, plan: false, setup: false, team: false, costs: false, calc: false };

  it('admins create a role, give it to someone, and its permissions apply', async () => {
    const { id } = await svc.createRole(db, admin, { name: 'Store keeper', perms: { ...NONE, stock: true, receive: true } });
    const res = await svc.createMember(db, admin, { name: 'Sam Store', username: 'sam', email: null, roleId: id, password: '12345678' });
    expect(res.role).toBe('Store keeper');

    const sam = await actorFor(db, 'sam');
    expect(sam).toMatchObject({ role: 'Store keeper', roleId: id, perms: { stock: true, receive: true, plan: false, setup: false, team: false } });
    const sugar = await material(db, orgId, SUGAR);
    await svc.stepStock(db, sam, sugar.id, 'inHand', 1);
    await forbidden(svc.updateMaterial(db, sam, sugar.id, { par: 1 }));
    await forbidden(svc.createRole(db, sam, { name: 'Boss', perms: { ...NONE, team: true } }));

    const snap = await loadSnapshot(db, admin);
    expect(snap.data.roles.map((r) => r.name)).toEqual(['Admin', 'Warehouse', 'Production', 'Store keeper']);
    expect(snap.data.users.find((u) => u.username === 'sam')).toMatchObject({ roleId: id, role: 'Store keeper' });
    expect((await loadSnapshot(db, sam)).me).toMatchObject({ role: 'Store keeper', perms: { stock: true, team: false } });

    // Editing the role changes what its people can do on their next request.
    await svc.updateRole(db, admin, id, { name: 'Stores', perms: { ...NONE, plan: true } });
    expect(await actorFor(db, 'sam')).toMatchObject({ role: 'Stores', perms: { stock: false, plan: true } });

    // Back to a built-in role.
    await svc.setMemberRole(db, admin, sam.userId, 'Warehouse');
    expect(await actorFor(db, 'sam')).toMatchObject({ role: 'Warehouse', roleId: 'Warehouse', perms: { stock: true } });
  });

  it('role names are unique, including the built-in ones', async () => {
    await svc.createRole(db, admin, { name: 'Supervisor', perms: NONE });
    await expect(svc.createRole(db, admin, { name: 'supervisor', perms: NONE })).rejects.toMatchObject({ code: 'conflict' });
    await expect(svc.createRole(db, admin, { name: 'admin', perms: NONE })).rejects.toMatchObject({ code: 'conflict' });
  });

  it('a role in use cannot be deleted', async () => {
    const { id } = await svc.createRole(db, admin, { name: 'Packer', perms: NONE });
    await svc.setMemberRole(db, admin, warehouse.userId, id);
    await expect(svc.deleteRole(db, admin, id)).rejects.toMatchObject({ code: 'conflict' });
    await svc.setMemberRole(db, admin, warehouse.userId, 'Warehouse');
    await svc.deleteRole(db, admin, id);
    expect((await loadSnapshot(db, admin)).data.roles.some((r) => r.id === id)).toBe(false);
  });

  it('people with Team & roles cannot lock themselves out', async () => {
    const { id } = await svc.createRole(db, admin, { name: 'Office', perms: { ...NONE, team: true } });
    await svc.setMemberRole(db, admin, warehouse.userId, id);
    const office = await actorFor(db, 'msilva');
    await expect(svc.updateRole(db, office, id, { name: 'Office', perms: NONE })).rejects.toMatchObject({ code: 'conflict' });
    await expect(svc.setMemberRole(db, office, office.userId, 'Production')).rejects.toMatchObject({ code: 'conflict' });
    // Setup is separate from Team: this role can manage people but not recipes.
    await forbidden(svc.updateMaterial(db, office, (await material(db, orgId, SUGAR)).id, { par: 1 }));
    await svc.setMemberRole(db, office, production.userId, 'Warehouse');
  });

  it("roles from another organization can't be used", async () => {
    const other = await svc.createOrganization(db, { orgName: 'Other', name: 'Olga', email: 'olga@example.com', username: 'olga', password: '12345678', sample: false });
    const olga = await actorFor(db, 'olga');
    expect(olga.userId).toBe(other.userId);
    const { id } = await svc.createRole(db, olga, { name: 'Theirs', perms: NONE });
    await expect(svc.setMemberRole(db, admin, warehouse.userId, id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(svc.deleteRole(db, admin, id)).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('permissions for one person', () => {
  const WAREHOUSE = PERMS.Warehouse;

  it('an Admin adds or removes any permission for one team member, on top of their role', async () => {
    const fudge = await product(db, orgId, FUDGE);
    const plan = { productId: fudge.id, batches: 1, date: '2026-11-01' };
    await forbidden(svc.addForecast(db, warehouse, plan));
    // Give Production, take away Raise requests.
    expect(await svc.setMemberPerms(db, admin, warehouse.userId, { ...WAREHOUSE, plan: true, request: false })).toMatchObject({ changed: 2 });
    const marco = await actorFor(db, 'msilva');
    expect(marco).toMatchObject({ role: 'Warehouse', perms: { stock: true, plan: true, request: false } });
    await svc.addForecast(db, marco, plan);
    await forbidden(svc.generatePO(db, marco, []));
    // Only he is affected; the other Warehouse person keeps the role's permissions.
    expect((await actorFor(db, 'tokafor')).perms).toEqual(WAREHOUSE);
    const snap = await loadSnapshot(db, admin);
    expect(snap.data.users.find((u) => u.username === 'msilva')?.permOverrides).toEqual({ plan: true, request: false });
    expect((await loadSnapshot(db, marco)).me.perms).toMatchObject({ plan: true, request: false });

    // Back to the role's own set.
    expect(await svc.setMemberPerms(db, admin, warehouse.userId, WAREHOUSE)).toMatchObject({ changed: 0 });
    expect((await actorFor(db, 'msilva')).perms).toEqual(WAREHOUSE);
  });

  it('a new role starts clean, and the owner and your own account are protected', async () => {
    await svc.setMemberPerms(db, admin, warehouse.userId, { ...WAREHOUSE, costs: true });
    await svc.setMemberRole(db, admin, warehouse.userId, 'Production');
    expect((await actorFor(db, 'msilva')).perms).toMatchObject({ plan: true, costs: false, stock: false });

    await forbidden(svc.setMemberPerms(db, warehouse, production.userId, WAREHOUSE));
    const other = await svc.createMember(db, admin, { name: 'Second Admin', username: 'admin2', email: null, roleId: 'Admin', password: '12345678' });
    const admin2 = await actorFor(db, other.username);
    await expect(svc.setMemberPerms(db, admin2, admin.userId, WAREHOUSE)).rejects.toMatchObject({ code: 'conflict' }); // the owner
    await expect(svc.setMemberPerms(db, admin2, admin2.userId, WAREHOUSE)).rejects.toMatchObject({ code: 'conflict' }); // yourself
  });
});

describe('production houses', () => {
  const batch = (productId: string, batchNo: string) => ({ productId, batchNo, date: '2026-10-20', cases: 50, looseUnits: 0 });
  const cocoa = { name: 'Cocoa', kind: 'ingredient' as const, unit: 'kg', packName: 'bag', pack: 25, cost: 4000, par: 50 };

  it('only an Admin sets houses up and chooses who works in each', async () => {
    await forbidden(svc.createHouse(db, production, { name: 'Unit 1', memberIds: [] }));
    const { id } = await svc.createHouse(db, admin, { name: 'Unit 1', memberIds: [production.userId] });
    await expect(svc.createHouse(db, admin, { name: 'unit 1', memberIds: [] })).rejects.toMatchObject({ code: 'conflict' });
    const priya = await actorFor(db, 'pnair');
    await forbidden(svc.updateHouse(db, priya, id, { name: 'Mine', memberIds: [priya.userId] }));
    await forbidden(svc.deleteHouse(db, priya, id));
    expect((await loadSnapshot(db, await actorFor(db, 'areyes'))).data.houses).toEqual([{ id, name: 'Unit 1', memberIds: [production.userId], requestAccess: {} }]);
    await svc.updateHouse(db, admin, id, { name: 'Sauce plant', memberIds: [] });
    expect((await loadSnapshot(db, await actorFor(db, 'areyes'))).data.houses).toEqual([{ id, name: 'Sauce plant', memberIds: [], requestAccess: {} }]);
    // People from another organization can't be added.
    await svc.createOrganization(db, { orgName: 'Other', name: 'O', email: 'o@x.co', username: 'other', password: 'pw-12345678', sample: false });
    const other = await actorFor(db, 'other');
    await expect(svc.updateHouse(db, admin, id, { name: 'Sauce plant', memberIds: [other.userId] })).rejects.toMatchObject({ code: 'not_found' });
    await expect(svc.updateHouse(db, other, id, { name: 'Theirs', memberIds: [] })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('the first house takes over what the organization had; later houses start empty', async () => {
    const before = await loadData(db, plant(orgId));
    const a = await svc.createHouse(db, admin, { name: 'Unit A', memberIds: [production.userId] });
    expect(a.first).toBe(true);
    const inA = await loadData(db, { organizationId: orgId, houseId: a.id });
    expect(inA.ingredients).toEqual(before.ingredients);
    expect(inA.recipes).toEqual(before.recipes);
    expect(inA.pos.map((p) => p.id)).toEqual(before.pos.map((p) => p.id));
    expect(inA.batches).toHaveLength(before.batches.length);
    expect(inA.forecasts.map((f) => f.id)).toEqual(before.forecasts.map((f) => f.id));
    expect(inA.lastStockUpdate).toEqual(before.lastStockUpdate);
    // Nothing is left outside a house.
    expect((await loadData(db, plant(orgId))).ingredients).toHaveLength(0);

    const b = await svc.createHouse(db, admin, { name: 'Unit B', memberIds: [warehouse.userId] });
    expect(b.first).toBe(false);
    const inB = await loadData(db, { organizationId: orgId, houseId: b.id });
    expect(inB).toMatchObject({ ingredients: [], products: [], recipes: {}, forecasts: [], pos: [], batches: [], lastStockUpdate: null });
  });

  it("a house's materials, stock, recipes, requests, plans and batches are its own", async () => {
    const a = await svc.createHouse(db, admin, { name: 'Unit A', memberIds: [production.userId] });
    const b = await svc.createHouse(db, admin, { name: 'Unit B', memberIds: [warehouse.userId] });
    const adminA = await actorFor(db, 'areyes', a.id);
    const adminB = await actorFor(db, 'areyes', b.id);
    expect([adminA.houseId, adminB.houseId]).toEqual([a.id, b.id]);
    const priya = await actorFor(db, 'pnair'); // Production, Unit A
    const marco = await actorFor(db, 'msilva'); // Warehouse, Unit B
    expect([priya.houseId, marco.houseId]).toEqual([a.id, b.id]);
    // Asking for a house you aren't in falls back to your own.
    expect((await actorFor(db, 'pnair', b.id)).houseId).toBe(a.id);

    // Unit B builds its own plant; the same names as Unit A are fine.
    const sugarA = await material(db, orgId, SUGAR);
    const fudgeA = await product(db, orgId, FUDGE);
    const { id: sugarB } = await svc.addMaterial(db, adminB, { ...cocoa, name: SUGAR });
    const { id: fudgeB } = await svc.addProduct(db, adminB, { name: FUDGE, batchKg: 100, upb: 400, upc: 20 });
    await svc.addRecipeLine(db, adminB, fudgeB, sugarB, 10);
    await svc.setStock(db, marco, sugarB, 'inHand', 500);
    const sugarANow = async () => (await db.select().from(t.ingredients).where(eq(t.ingredients.id, sugarA.id)))[0];
    expect((await sugarANow()).inHand).toBe(sugarA.inHand); // Unit A's sugar didn't move

    // Ids from the other house don't exist for you, whatever your role.
    await expect(svc.setStock(db, marco, sugarA.id, 'inHand', 1)).rejects.toMatchObject({ code: 'not_found' });
    await expect(svc.updateMaterial(db, adminB, sugarA.id, { par: 1 })).rejects.toMatchObject({ code: 'not_found' });
    await expect(svc.addRecipeLine(db, adminB, fudgeB, sugarA.id, 1)).rejects.toMatchObject({ code: 'not_found' });
    await expect(svc.addRecipeLine(db, adminA, fudgeA.id, sugarB, 1)).rejects.toMatchObject({ code: 'not_found' });
    await expect(svc.addForecast(db, adminB, { productId: fudgeA.id, batches: 1, date: '2026-11-01' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(svc.receivePO(db, marco, 'PO-2040', GRN)).rejects.toMatchObject({ code: 'not_found' });
    await expect(svc.deletePO(db, adminB, 'PO-2040')).rejects.toMatchObject({ code: 'not_found' });
    await expect(svc.createPO(db, marco, [{ ingredientId: sugarA.id, packs: 1 }])).rejects.toMatchObject({ code: 'not_found' });

    // Requests: Unit B's goes onto Unit B's pipeline only, and numbers never repeat in the organization.
    const po = await svc.createPO(db, marco, [{ ingredientId: sugarB, packs: 2 }]);
    const dataA = await loadData(db, adminA);
    expect(dataA.pos.some((p) => p.id === po.id)).toBe(false);
    expect((await loadData(db, adminB)).pos.map((p) => p.id)).toEqual([po.id]);
    expect((await sugarANow()).pipeline).toBe(sugarA.pipeline);
    const poA = await svc.createPO(db, adminA, [{ ingredientId: sugarA.id, packs: 1 }]);
    expect(poA.id).not.toBe(po.id);

    // Plans and batches: each house has its own, and the same batch number can be used in both.
    const planA = await svc.addForecast(db, priya, { productId: fudgeA.id, batches: 2, date: '2026-11-01' });
    await svc.logBatch(db, priya, { ...batch(fudgeA.id, 'H-1'), forecastId: planA.id });
    await svc.logBatch(db, adminB, batch(fudgeB, 'H-1'));
    await expect(svc.logBatch(db, adminB, batch(fudgeB, 'H-1'))).rejects.toMatchObject({ code: 'conflict' });
    await expect(svc.logBatch(db, adminB, { ...batch(fudgeB, 'H-2'), forecastId: planA.id })).rejects.toMatchObject({ code: 'conflict' });
    await expect(svc.removeForecast(db, adminB, planA.id)).rejects.toMatchObject({ code: 'conflict' });
    const [h1a] = (await loadData(db, adminA)).batches.filter((x) => x.batchNo === 'H-1');
    const bBatches = (await loadData(db, adminB)).batches;
    expect(bBatches.map((x) => x.batchNo)).toEqual(['H-1']);
    expect(h1a.id).not.toBe(bBatches[0].id);
    await expect(svc.updateBatch(db, adminB, h1a.id, { batchNo: 'H-9', date: '2026-10-20', cases: 1, looseUnits: 0 })).rejects.toMatchObject({ code: 'not_found' });
    await expect(svc.deleteBatch(db, adminB, h1a.id)).rejects.toMatchObject({ code: 'not_found' });
    expect((await db.select().from(t.ingredients).where(eq(t.ingredients.id, sugarB)))[0].inHand).toBe(490); // 500 − Unit B's own batch

    // What each person is sent: only their house, and no trace of the other.
    const snapPriya = await loadSnapshot(db, priya);
    expect(snapPriya.me).toMatchObject({ houseId: a.id, houseless: false, isAdmin: false });
    expect(snapPriya.data.houses).toEqual([{ id: a.id, name: 'Unit A', memberIds: [], requestAccess: {} }]);
    expect(JSON.stringify(snapPriya)).not.toContain(b.id);
    expect(JSON.stringify(snapPriya)).not.toContain('Unit B');
    expect(JSON.stringify(snapPriya)).not.toContain(sugarB);
    const snapMarco = await loadSnapshot(db, marco);
    expect(snapMarco.data.ingredients.map((i) => i.id)).toEqual([sugarB]);
    expect(JSON.stringify(snapMarco)).not.toContain(a.id);
    expect((await loadSnapshot(db, adminA)).data.houses.map((h) => h.name)).toEqual(['Unit A', 'Unit B']);
  });

  it("someone not added to any house sees nothing and can't change anything", async () => {
    const a = await svc.createHouse(db, admin, { name: 'Unit A', memberIds: [production.userId] });
    const marco = await actorFor(db, 'msilva');
    expect(marco).toMatchObject({ houseId: null, houseless: true });
    const snap = await loadSnapshot(db, marco);
    expect(snap.me.houseless).toBe(true);
    expect(snap.data).toMatchObject({ ingredients: [], products: [], recipes: {}, forecasts: [], pos: [], batches: [], houses: [] });
    expect(snap.data.users.map((u) => u.username)).toEqual(['msilva']);
    const sugar = await material(db, orgId, SUGAR);
    await forbidden(svc.setStock(db, marco, sugar.id, 'inHand', 1));
    await forbidden(svc.receivePO(db, marco, 'PO-2040', GRN));
    await forbidden(svc.generatePO(db, marco, []));

    // Added to the house, they work there; taken out again, they don't.
    await svc.updateHouse(db, admin, a.id, { name: 'Unit A', memberIds: [production.userId, warehouse.userId] });
    await svc.setStock(db, await actorFor(db, 'msilva'), sugar.id, 'inHand', 7);
    await svc.updateHouse(db, admin, a.id, { name: 'Unit A', memberIds: [production.userId] });
    await forbidden(svc.setStock(db, await actorFor(db, 'msilva'), sugar.id, 'inHand', 8));
  });

  it('people switch only between the houses they were added to', async () => {
    const a = await svc.createHouse(db, admin, { name: 'Unit A', memberIds: [production.userId] });
    const b = await svc.createHouse(db, admin, { name: 'Unit B', memberIds: [] });
    await db.insert(t.sessions).values({ id: 'sess-p', userId: production.userId, expiresAt: new Date(Date.now() + 1e6) });
    const priya = { ...(await actorFor(db, 'pnair')), sessionId: 'sess-p' };
    await expect(svc.switchHouse(db, priya, b.id)).rejects.toMatchObject({ code: 'not_found' });
    await svc.updateHouse(db, admin, b.id, { name: 'Unit B', memberIds: [production.userId] });
    expect(await svc.switchHouse(db, priya, b.id)).toEqual({ name: 'Unit B' });
    const [sess] = await db.select().from(t.sessions).where(eq(t.sessions.id, 'sess-p'));
    expect(sess.houseId).toBe(b.id);
    expect((await actorFor(db, 'pnair', sess.houseId!)).houseId).toBe(b.id);
    expect(a.id).not.toBe(b.id);
  });

  it('a house team manager manages only the people of that house; Admin-only things stay with Admins', async () => {
    const a = await svc.createHouse(db, admin, { name: 'Unit A', memberIds: [production.userId, warehouse.userId] });
    const b = await svc.createHouse(db, admin, { name: 'Unit B', memberIds: [] });
    const tom = await actorFor(db, 'tokafor');
    await svc.updateHouse(db, admin, b.id, { name: 'Unit B', memberIds: [tom.userId] });
    await svc.setMemberPerms(db, admin, warehouse.userId, { ...PERMS.Warehouse, team: true });
    const marco = await actorFor(db, 'msilva'); // Unit A, with Team & roles

    // He sees his own house's people only: not Unit B's, not the Admins.
    const names = (await loadSnapshot(db, marco)).data.users.map((u) => u.username).sort();
    expect(names).toEqual(['msilva', 'pnair']);
    await expect(svc.resetMemberPassword(db, marco, tom.userId, '12345678')).rejects.toMatchObject({ code: 'not_found' });
    await expect(svc.removeMember(db, marco, tom.userId)).rejects.toMatchObject({ code: 'not_found' });
    await expect(svc.setMemberRole(db, marco, admin.userId, 'Warehouse')).rejects.toMatchObject({ code: 'not_found' });
    await svc.setMemberRole(db, marco, production.userId, 'Warehouse');
    // Admins work in every house, so only an Admin makes one; roles and the organization are shared, so Admin-only too.
    await forbidden(svc.setMemberRole(db, marco, production.userId, 'Admin'));
    await forbidden(svc.createMember(db, marco, { name: 'X', username: 'xxx', email: null, roleId: 'Admin', password: '12345678' }));
    await forbidden(svc.createRole(db, marco, { name: 'Boss', perms: PERMS.Admin }));
    await forbidden(svc.renameOrganization(db, marco, 'Mine'));
    await forbidden(svc.createHouse(db, marco, { name: 'Unit C', memberIds: [] }));

    // People he adds join his house, whatever houses he asks for.
    await svc.createMember(db, marco, { name: 'Lena Fischer', username: 'lena', email: null, roleId: 'Production', password: '12345678', houseIds: [b.id] });
    expect((await actorFor(db, 'lena')).houseId).toBe(a.id);
    // An Admin chooses the houses.
    admin = await actorFor(db, 'areyes');
    await svc.createMember(db, admin, { name: 'Omar Aziz', username: 'omar', email: null, roleId: 'Production', password: '12345678', houseIds: [b.id] });
    expect((await actorFor(db, 'omar')).houseId).toBe(b.id);
    await svc.createMember(db, admin, { name: 'No House', username: 'nohouse', email: null, roleId: 'Production', password: '12345678', houseIds: [] });
    expect((await actorFor(db, 'nohouse')).houseless).toBe(true);
  });

  it('deleting a house deletes what was in it; deleting the last one goes back to one plant', async () => {
    const a = await svc.createHouse(db, admin, { name: 'Unit A', memberIds: [] });
    const b = await svc.createHouse(db, admin, { name: 'Unit B', memberIds: [] });
    const adminB = await actorFor(db, 'areyes', b.id);
    const { id: cocoaB } = await svc.addMaterial(db, adminB, cocoa);
    const { id: barB } = await svc.addProduct(db, adminB, { name: 'Bar', batchKg: 100, upb: 400, upc: 20 });
    await svc.addRecipeLine(db, adminB, barB, cocoaB, 10);
    await svc.setStock(db, adminB, cocoaB, 'inHand', 500);
    await svc.createPO(db, adminB, [{ ingredientId: cocoaB, packs: 1 }]);
    await svc.addForecast(db, adminB, { productId: barB, batches: 1, date: '2026-11-01' });
    await svc.logBatch(db, adminB, batch(barB, 'B-1'));
    const inA = await loadData(db, { organizationId: orgId, houseId: a.id });

    expect(await svc.deleteHouse(db, admin, b.id)).toEqual({ name: 'Unit B', kept: false });
    expect(await db.select().from(t.ingredients).where(eq(t.ingredients.id, cocoaB))).toHaveLength(0);
    expect(await db.select().from(t.products).where(eq(t.products.id, barB))).toHaveLength(0);
    expect(await db.select().from(t.productionBatches).where(eq(t.productionBatches.batchNo, 'B-1'))).toHaveLength(0);
    // Unit A is untouched.
    const still = await loadData(db, { organizationId: orgId, houseId: a.id });
    expect(still.ingredients).toEqual(inA.ingredients);
    expect(still.pos).toEqual(inA.pos);
    expect(still.batches).toEqual(inA.batches);

    // The last house: its data stays, and the organization is one plant again.
    expect(await svc.deleteHouse(db, admin, a.id)).toEqual({ name: 'Unit A', kept: true });
    const whole = await loadData(db, plant(orgId));
    expect(whole.ingredients).toEqual(inA.ingredients);
    expect(whole.batches.map((x) => x.id)).toEqual(inA.batches.map((x) => x.id));
    expect(whole.houses).toEqual([]);
    expect(await actorFor(db, 'msilva')).toMatchObject({ houseId: null, houseless: false });
  });
});

describe('view permissions', () => {
  const NONE = { viewStock: false, viewOrders: false, viewPlan: false, stock: false, receive: false, request: false, issue: false, plan: false, setup: false, team: false, costs: false, calc: false };

  it('a person is sent only what they may view', async () => {
    const { id } = await svc.createRole(db, admin, { name: 'Viewer', perms: { ...NONE, viewPlan: true } });
    await svc.setMemberRole(db, admin, warehouse.userId, id);
    let marco = await actorFor(db, 'msilva');
    expect(marco.perms).toMatchObject({ viewPlan: true, viewOrders: false, viewStock: false, plan: false });
    let d = (await loadSnapshot(db, marco)).data;
    expect(d.forecasts.length).toBeGreaterThan(0);
    expect(d.batches.length).toBeGreaterThan(0);
    expect(d.pos).toEqual([]);
    // Viewing isn't changing.
    const fudge = await product(db, orgId, FUDGE);
    await forbidden(svc.addForecast(db, marco, { productId: fudge.id, batches: 1, date: '2026-11-01' }));
    await forbidden(svc.receivePO(db, marco, 'PO-2040', GRN));

    // Requests only.
    await svc.setMemberPerms(db, admin, warehouse.userId, { ...NONE, viewOrders: true });
    marco = await actorFor(db, 'msilva');
    d = (await loadSnapshot(db, marco)).data;
    expect(d.pos.length).toBeGreaterThan(0);
    expect(d.forecasts).toEqual([]);
    expect(d.batches).toEqual([]);

    // Nothing at all: no plans, no requests, and stock quantities are blanked.
    await svc.setMemberPerms(db, admin, warehouse.userId, NONE);
    d = (await loadSnapshot(db, await actorFor(db, 'msilva'))).data;
    expect(d.pos).toEqual([]);
    expect(d.forecasts).toEqual([]);
    expect(d.ingredients.every((i) => i.inHand === 0 && i.pipeline === 0)).toBe(true);
    expect(d.lastStockUpdate).toBeNull();
  });

  it('being able to change something includes seeing it', async () => {
    const { id } = await svc.createRole(db, admin, { name: 'Counter', perms: { ...NONE, stock: true, receive: true } });
    await svc.setMemberRole(db, admin, warehouse.userId, id);
    expect((await actorFor(db, 'msilva')).perms).toMatchObject({ viewStock: true, viewOrders: true, viewPlan: false });
    // Switching the view off for one person doesn't stick while they can still change it.
    await svc.setMemberPerms(db, admin, warehouse.userId, { ...NONE, stock: true, receive: true, viewStock: false, viewOrders: false });
    expect((await actorFor(db, 'msilva')).perms).toMatchObject({ viewStock: true, viewOrders: true });
    // The built-in roles see everything, as before.
    expect(PERMS.Production).toMatchObject({ viewStock: true, viewOrders: true, viewPlan: true });
  });
});

describe('setting up a plant from scratch', () => {
  it('materials, products and recipe lines can be created and removed', async () => {
    await svc.createOrganization(db, { orgName: 'New', name: 'N', email: 'n@x.co', username: 'newbie', password: 'pw-12345678', sample: false });
    const owner = await actorFor(db, 'newbie');
    const { id: cocoa } = await svc.addMaterial(db, owner, { name: 'Cocoa', kind: 'ingredient', unit: 'kg', packName: 'bag', pack: 25, cost: 4000, par: 50 });
    const { id: box } = await svc.addMaterial(db, owner, { name: 'Box', kind: 'packaging', unit: 'pcs', packName: 'bundle', pack: 100, cost: 20, par: 200 });
    await expect(svc.addMaterial(db, owner, { name: 'Cocoa', kind: 'ingredient', unit: 'kg', packName: 'bag', pack: 25, cost: 1, par: 1 })).rejects.toMatchObject({ code: 'conflict' });
    const { id: bar } = await svc.addProduct(db, owner, { name: 'Bar', batchKg: 100, upb: 400, upc: 20 });
    await svc.addRecipeLine(db, owner, bar, cocoa, 30);
    await svc.addRecipeLine(db, owner, bar, box, 20);
    await expect(svc.addRecipeLine(db, owner, bar, cocoa, 1)).rejects.toMatchObject({ code: 'conflict' });

    let d = await loadData(db, plant(owner.organizationId));
    expect(d.recipes[bar]).toEqual([
      { ing: cocoa, qty: 30 },
      { ing: box, qty: 20 },
    ]);
    // Out of stock: capacity 0, and an order is suggested to reach par.
    const m = buildModel(d);
    expect(m.capacity(m.prodById[bar], m.total).batches).toBe(0);
    expect(m.suggestions.find((s) => s.i.id === cocoa)).toMatchObject({ packs: 2, qty: 50 });

    await expect(svc.deleteMaterial(db, owner, cocoa)).rejects.toMatchObject({ code: 'conflict' });
    await svc.removeRecipeLine(db, owner, bar, cocoa);
    await svc.deleteMaterial(db, owner, cocoa);
    await svc.deleteProduct(db, owner, bar);
    d = await loadData(db, plant(owner.organizationId));
    expect(d.products).toHaveLength(0);
    expect(d.ingredients.map((i) => i.name)).toEqual(['Box']);
  });

  it('recipe lines must use the same organization’s materials', async () => {
    await svc.createOrganization(db, { orgName: 'Other', name: 'O', email: 'o@x.co', username: 'other', password: 'pw-12345678', sample: false });
    const other = await actorFor(db, 'other');
    const { id: theirBar } = await svc.addProduct(db, other, { name: 'Bar', batchKg: 10, upb: 1, upc: 1 });
    const sugar = await material(db, orgId, SUGAR);
    await expect(svc.addRecipeLine(db, other, theirBar, sugar.id, 1)).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('role permissions (blueprint §3)', () => {
  it('only Admin and Warehouse log stock', async () => {
    const sugar = await material(db, orgId, SUGAR);
    await forbidden(svc.stepStock(db, production, sugar.id, 'inHand', 1));
    await forbidden(svc.setStock(db, production, sugar.id, 'inHand', 1));
    await svc.stepStock(db, warehouse, sugar.id, 'inHand', 1);
  });

  it('only Admin edits products, recipes, materials', async () => {
    const sugar = await material(db, orgId, SUGAR);
    const fudge = await product(db, orgId, FUDGE);
    for (const who of [warehouse, production]) {
      await forbidden(svc.setRecipeQty(db, who, fudge.id, sugar.id, 1));
      await forbidden(svc.updateMaterial(db, who, sugar.id, { par: 1 }));
      await forbidden(svc.setBatchKg(db, who, fudge.id, 600));
      await forbidden(svc.addProduct(db, who, { name: 'X', batchKg: 1, upb: 1, upc: 1 }));
      await forbidden(svc.deleteMaterial(db, who, sugar.id));
    }
  });

  it('a custom role with Setup edits materials but not recipes or batch specs', async () => {
    const sugar = await material(db, orgId, SUGAR);
    const fudge = await product(db, orgId, FUDGE);
    const setupRole: Actor = { ...admin, role: 'Supervisor', roleId: 'rol_custom', perms: { ...admin.perms, team: false } };
    await svc.updateMaterial(db, setupRole, sugar.id, { par: 1 });
    await forbidden(svc.setBatchKg(db, setupRole, fudge.id, 600));
    await forbidden(svc.setProductCounts(db, setupRole, fudge.id, 'upb', 10));
    await forbidden(svc.setProductCounts(db, setupRole, fudge.id, 'upc', 5));
    await forbidden(svc.setUnitWeight(db, setupRole, fudge.id, 250));
    await forbidden(svc.setRecipeQty(db, setupRole, fudge.id, sugar.id, 1));
    await forbidden(svc.removeRecipeLine(db, setupRole, fudge.id, sugar.id));
    await forbidden(svc.addProduct(db, setupRole, { name: 'X', batchKg: 1, upb: 1, upc: 1 }));
    await forbidden(svc.deleteProduct(db, setupRole, fudge.id));
  });

  it('only Admin and Production forecast and log runs', async () => {
    const fudge = await product(db, orgId, FUDGE);
    await forbidden(svc.addForecast(db, warehouse, { productId: fudge.id, batches: 1, date: '2026-11-01' }));
    await svc.addForecast(db, production, { productId: fudge.id, batches: 1, date: '2026-11-01' });
  });

  it('only Admin and Warehouse raise purchase requests; Production can neither raise nor receive one', async () => {
    await forbidden(svc.generatePO(db, production, []));
    await forbidden(svc.createPO(db, production, [{ ingredientId: (await material(db, orgId, SUGAR)).id, packs: 1 }]));
    const po = await svc.generatePO(db, warehouse, []);
    // Raised by Warehouse, so it waits for its number and can't be received before it has one.
    expect(po.pending).toBe(true);
    await expect(svc.receivePO(db, warehouse, po.id, GRN)).rejects.toMatchObject({ code: 'conflict' });
    await svc.issueRequestNo(db, admin, po.id, 'PR-2041');
    await forbidden(svc.receivePO(db, production, po.id, GRN));
    await svc.receivePO(db, warehouse, po.id, GRN);
    await svc.createPO(db, admin, [{ ingredientId: (await material(db, orgId, SUGAR)).id, packs: 1 }]);
  });
});

describe('stock, orders and production', () => {
  it('± steps by one supplier pack and records who did it', async () => {
    const sugar = await material(db, orgId, SUGAR);
    await svc.stepStock(db, warehouse, sugar.id, 'inHand', 1);
    expect((await material(db, orgId, SUGAR)).inHand).toBe(2268);
    expect((await movements(sugar.id))[0]).toMatchObject({ delta: 25, balanceAfter: 2268, reason: 'adjust', userId: warehouse.userId, organizationId: orgId });
  });

  it('the snapshot says when stock was last updated and by whom', async () => {
    const sugar = await material(db, orgId, SUGAR);
    await svc.setStock(db, warehouse, sugar.id, 'inHand', 2000);
    const last = (await loadData(db, plant(orgId))).lastStockUpdate;
    expect(last?.by).toBe(warehouse.name);
    expect(Date.now() - new Date(last!.at).getTime()).toBeLessThan(60_000);
  });

  it('requests whole packs for every suggestion and adds them to pipeline', async () => {
    const po = await svc.generatePO(db, admin, []);
    expect(po).toEqual({ id: 'PR-2041', lines: 3, pending: false });
    expect((await material(db, orgId, 'Di Sodium Phosphate')).pipeline).toBe(25);
    const m = buildModel(await loadData(db, plant(orgId)));
    expect(m.suggestions).toHaveLength(0); // what's in pipeline isn't suggested again
    await expect(svc.generatePO(db, admin, [])).rejects.toMatchObject({ code: 'conflict' });
  });

  it('receiving everything moves it from pipeline into in-hand and closes the request once', async () => {
    await svc.receivePO(db, warehouse, 'PO-2040', GRN);
    expect(await material(db, orgId, SUGAR)).toMatchObject({ inHand: 2443, pipeline: 256 });
    const po = (await loadData(db, plant(orgId))).pos.find((p) => p.id === 'PO-2040')!;
    expect(po.status).toBe('Received');
    expect(po.lines.every((l) => l.received && l.received.qty === l.qty)).toBe(true);
    await expect(svc.receivePO(db, warehouse, 'PO-2040', GRN)).rejects.toMatchObject({ code: 'conflict' });
  });

  describe('receiving in parts', () => {
    const poNow = async () => (await loadData(db, plant(orgId))).pos.find((p) => p.id === 'PO-2040')!;
    const line = async (id: string) => (await poNow()).lines.find((l) => l.ing === id)!;

    it('an item is received in as many deliveries as it takes; only what arrived leaves pipeline', async () => {
      const sugar = await material(db, orgId, SUGAR); // 200 kg on PO-2040
      await forbidden(svc.receivePOLine(db, production, 'PO-2040', sugar.id, 50, GRN));
      expect(await svc.receivePOLine(db, warehouse, 'PO-2040', sugar.id, 50, { grn: ' G-1 ', note: ' 2 bags torn ' })).toEqual({ closed: false, balance: 150 });
      expect(await material(db, orgId, SUGAR)).toMatchObject({ inHand: 2243 + 50, pipeline: 456 - 50 });
      expect(await svc.receivePOLine(db, warehouse, 'PO-2040', sugar.id, 70.5, { grn: 'G-2' })).toEqual({ closed: false, balance: 79.5 });
      expect(await line(sugar.id)).toMatchObject({ done: false, received: { qty: 120.5 } });
      // Still awaited, for the balance only.
      expect((await loadData(db, plant(orgId))).ingredients.find((i) => i.id === sugar.id)!.requests).toEqual([{ id: 'PO-2040', qty: 79.5 }]);
      expect(await svc.receivePOLine(db, admin, 'PO-2040', sugar.id, 79.5, { grn: 'G-3' })).toEqual({ closed: false, balance: 0 });
      const l = await line(sugar.id);
      expect(l).toMatchObject({ done: true, received: { qty: 200 } });
      expect(l.receipts).toMatchObject([
        { grn: 'G-1', qty: 50, note: '2 bags torn', by: warehouse.name },
        { grn: 'G-2', qty: 70.5 },
        { grn: 'G-3', qty: 79.5, by: admin.name },
      ]);
      expect(await material(db, orgId, SUGAR)).toMatchObject({ inHand: 2243 + 200, pipeline: 456 - 200 });
      await expect(svc.receivePOLine(db, warehouse, 'PO-2040', sugar.id, 1, GRN)).rejects.toMatchObject({ code: 'conflict' });
      expect((await poNow()).status).toBe('Open');
    });

    it('asks for a GRN number and a quantity on every delivery', async () => {
      const sugar = await material(db, orgId, SUGAR);
      await expect(svc.receivePOLine(db, warehouse, 'PO-2040', sugar.id, 50, { grn: '  ' })).rejects.toMatchObject({ fieldErrors: { grn: expect.any(String) } });
      await expect(svc.receivePO(db, warehouse, 'PO-2040', { grn: '' })).rejects.toMatchObject({ fieldErrors: { grn: expect.any(String) } });
      for (const qty of [0, -1, NaN, 0.0001]) await expect(svc.receivePOLine(db, warehouse, 'PO-2040', sugar.id, qty, GRN)).rejects.toBeInstanceOf(AppError);
      expect(await material(db, orgId, SUGAR)).toMatchObject({ inHand: 2243, pipeline: 456 });
    });

    it('extra in the last delivery goes into in-hand without eating into other pipeline', async () => {
      const sugar = await material(db, orgId, SUGAR);
      await svc.receivePOLine(db, warehouse, 'PO-2040', sugar.id, 150, GRN);
      await svc.receivePOLine(db, warehouse, 'PO-2040', sugar.id, 75, GRN);
      expect(await material(db, orgId, SUGAR)).toMatchObject({ inHand: 2243 + 225, pipeline: 256 });
      expect(await line(sugar.id)).toMatchObject({ done: true, received: { qty: 225 } });
    });

    it('receive all takes only the balance of what is still open', async () => {
      const sugar = await material(db, orgId, SUGAR);
      await svc.receivePOLine(db, warehouse, 'PO-2040', sugar.id, 150, { grn: 'G-1' });
      await svc.receivePO(db, warehouse, 'PO-2040', { grn: 'G-2' });
      expect(await material(db, orgId, SUGAR)).toMatchObject({ inHand: 2443, pipeline: 256 });
      expect((await poNow()).status).toBe('Received');
      expect((await line(sugar.id)).receipts).toMatchObject([{ grn: 'G-1', qty: 150 }, { grn: 'G-2', qty: 50 }]);
    });

    it('force closing writes off the balance of one item, or of the whole request', async () => {
      const sugar = await material(db, orgId, SUGAR);
      await svc.receivePOLine(db, warehouse, 'PO-2040', sugar.id, 150, GRN);
      await forbidden(svc.forceClosePO(db, production, 'PO-2040', sugar.id, null));
      expect(await svc.forceClosePO(db, warehouse, 'PO-2040', sugar.id, ' out of stock ')).toEqual({ closed: false });
      expect(await material(db, orgId, SUGAR)).toMatchObject({ inHand: 2243 + 150, pipeline: 256 });
      expect(await line(sugar.id)).toMatchObject({ done: true, received: { qty: 150 }, forceClosed: { by: warehouse.name, note: 'out of stock' } });
      await expect(svc.forceClosePO(db, warehouse, 'PO-2040', sugar.id, null)).rejects.toMatchObject({ code: 'conflict' });
      await expect(svc.receivePOLine(db, warehouse, 'PO-2040', sugar.id, 1, GRN)).rejects.toMatchObject({ code: 'conflict' });

      const lecithin = await material(db, orgId, 'Soya Lecithin');
      expect(await svc.forceClosePO(db, warehouse, 'PO-2040', null, null)).toEqual({ closed: true });
      expect(await poNow()).toMatchObject({ status: 'Received', receivedBy: warehouse.name });
      expect(await material(db, orgId, 'Soya Lecithin')).toMatchObject({ inHand: lecithin.inHand, pipeline: 0 });
      expect(await material(db, orgId, SUGAR)).toMatchObject({ pipeline: 256 }); // not taken off twice
      await expect(svc.forceClosePO(db, warehouse, 'PO-2040', null, null)).rejects.toMatchObject({ code: 'conflict' });
    });

    it('deleting a partly received request takes only its balance off pipeline', async () => {
      const sugar = await material(db, orgId, SUGAR);
      await svc.receivePOLine(db, warehouse, 'PO-2040', sugar.id, 150, GRN);
      await svc.deletePO(db, admin, 'PO-2040');
      expect(await material(db, orgId, SUGAR)).toMatchObject({ inHand: 2243 + 150, pipeline: 256 });
      expect(await db.select().from(t.poReceipts).where(eq(t.poReceipts.ingredientId, sugar.id))).toEqual([]);
    });
  });

  describe('request numbers', () => {
    const raise = async (a: Actor, number?: string) => svc.createPO(db, a, [{ ingredientId: (await material(db, orgId, SUGAR)).id, packs: 1 }], number);

    it('a request waits for its number until an Admin issues it', async () => {
      const po = await raise(warehouse);
      expect(po.pending).toBe(true);
      await forbidden(raise(warehouse, 'PR-9'));
      await forbidden(svc.issueRequestNo(db, warehouse, po.id, 'PR-2041'));
      await expect(svc.forceClosePO(db, warehouse, po.id, null, null)).rejects.toMatchObject({ code: 'conflict' });
      // A request without a number doesn't use one up.
      expect(buildModel(await loadData(db, plant(orgId))).nextPoId).toBe('PR-2041');
      expect(await svc.issueRequestNo(db, admin, po.id, ' pr-2041 ')).toEqual({ id: 'PR-2041' });
      const d = await loadData(db, plant(orgId));
      expect(d.pos.find((p) => p.key === po.id)).toMatchObject({ id: 'PR-2041', issuedBy: admin.name, by: warehouse.name });
      expect(d.pos.find((p) => p.key === po.id)!.pending).toBeUndefined();
      expect((await movements((await material(db, orgId, SUGAR)).id))[0]).toMatchObject({ reason: 'po_created', ref: 'PR-2041' });
      await expect(svc.issueRequestNo(db, admin, 'PR-2041', 'PR-7')).rejects.toMatchObject({ code: 'conflict' });
      expect(buildModel(d).nextPoId).toBe('PR-2042');
    });

    it('numbers are unique, even after a delete, and any style may be used', async () => {
      const [a, b] = [await raise(warehouse), await raise(warehouse)];
      await svc.issueRequestNo(db, admin, a.id, 'PR/2026/117');
      await expect(svc.issueRequestNo(db, admin, b.id, 'pr/2026/117')).rejects.toMatchObject({ code: 'conflict' });
      await svc.deletePO(db, admin, 'PR/2026/117');
      await expect(svc.issueRequestNo(db, admin, b.id, 'PR/2026/117')).rejects.toMatchObject({ code: 'conflict' });
      await expect(svc.issueRequestNo(db, admin, b.id, 'PR_1')).rejects.toBeInstanceOf(AppError);
      expect(buildModel(await loadData(db, plant(orgId))).nextPoId).toBe('PR-2041');
      expect(await raise(admin, 'PR-3000')).toMatchObject({ id: 'PR-3000', pending: false });
      expect((await raise(admin)).id).toBe('PR-3001');
      // A request that never got its number can be deleted too.
      await svc.deletePO(db, admin, b.id);
    });

    it('only an Admin decides who issues numbers', async () => {
      await svc.setMemberPerms(db, admin, production.userId, { ...PERMS.Production, issue: true });
      const priya = await actorFor(db, 'pnair');
      expect(priya.perms).toMatchObject({ issue: true, viewOrders: true, request: false });
      const po = await raise(warehouse);
      expect(await svc.issueRequestNo(db, priya, po.id, 'PR-2041')).toEqual({ id: 'PR-2041' });

      // Team & roles alone isn't enough, by any route.
      await svc.setMemberPerms(db, admin, warehouse.userId, { ...PERMS.Warehouse, team: true });
      const marco = await actorFor(db, 'msilva');
      await forbidden(svc.setMemberPerms(db, marco, production.userId, PERMS.Production));
      await forbidden(svc.setMemberRole(db, marco, production.userId, 'Warehouse'));
      await forbidden(svc.createRole(db, marco, { name: 'Issuer', perms: { ...PERMS.Warehouse, issue: true } }));
      await forbidden(svc.createMember(db, marco, { name: 'X', username: 'xadmin', email: null, roleId: 'Admin', password: '12345678' }));
      const { id } = await svc.createRole(db, admin, { name: 'Issuer', perms: { ...PERMS.Production, issue: true } });
      await forbidden(svc.updateRole(db, marco, id, { name: 'Issuer', perms: PERMS.Production }));
      await forbidden(svc.createMember(db, marco, { name: 'X', username: 'xissuer', email: null, roleId: id, password: '12345678' }));
      // What doesn't touch it still works.
      await svc.setMemberPerms(db, marco, production.userId, { ...PERMS.Production, issue: true, stock: true });
    });
  });

  it('deleting an open request takes what is still to arrive off pipeline; its number is never reused', async () => {
    const before = await material(db, orgId, SUGAR);
    await forbidden(svc.deletePO(db, production, 'PO-2040'));
    await forbidden(svc.deletePO(db, warehouse, 'PO-2040')); // only an Admin deletes requests
    await svc.receivePOLine(db, warehouse, 'PO-2040', (await material(db, orgId, 'Cocoa Powder (N)')).id, 100, GRN);
    await svc.deletePO(db, admin, 'PO-2040');
    expect(await material(db, orgId, SUGAR)).toMatchObject({ inHand: before.inHand, pipeline: 256 });
    expect((await material(db, orgId, 'Cocoa Powder (N)')).pipeline).toBe(24); // received item isn't taken off twice
    const data = await loadData(db, plant(orgId));
    expect(data.pos.find((p) => p.id === 'PO-2040')).toBeUndefined();
    const po = await svc.generatePO(db, admin, []);
    await svc.receivePO(db, warehouse, po.id, GRN);
    const inHand = (await material(db, orgId, 'Di Sodium Phosphate')).inHand;
    await forbidden(svc.deletePO(db, warehouse, po.id));
    await svc.deletePO(db, admin, po.id);
    expect((await material(db, orgId, 'Di Sodium Phosphate')).inHand).toBe(inHand);
    expect(buildModel(await loadData(db, plant(orgId))).nextPoId).not.toBe(po.id);
    await expect(svc.deletePO(db, admin, po.id)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('a batch gets its own number and date, deducts one batch of the recipe, and counts the plan down', async () => {
    const f = await firstForecast(FUDGE);
    const res = await svc.logBatch(db, production, { productId: f.productId, forecastId: f.id, batchNo: ' b-261021-01 ', date: '2026-10-21', cases: 48, looseUnits: 8 });
    expect(res).toEqual({ batchNo: 'B-261021-01', product: FUDGE });
    expect((await material(db, orgId, SUGAR)).inHand).toBe(2243 - 140);
    const [after] = await db.select().from(t.forecasts).where(eq(t.forecasts.id, f.id));
    expect(after.batches).toBe(3);
    const [b] = await db.select().from(t.productionBatches).where(eq(t.productionBatches.batchNo, 'B-261021-01'));
    const m = buildModel(await loadData(db, plant(orgId)));
    expect(b).toMatchObject({ producedOn: '2026-10-21', plannedKg: 500, plannedUnits: 500, unitsPerCase: 10, actualKg: 488, units: 488, cases: 48, createdBy: production.userId });
    expect(b.materialCost).toBeCloseTo(m.batchCost(m.prodById[f.productId]), 0);
  });

  it('a custom-quantity batch deducts the recipe scaled to its units, packaging rounded up', async () => {
    const fudge = await product(db, orgId, FUDGE); // recipe: 500 kg → 500 units, 10 per case
    const d0 = await loadData(db, plant(orgId));
    const pack = d0.recipes[fudge.id].map((r) => d0.ingredients.find((i) => i.id === r.ing)!).find((i) => i.kind === 'packaging');
    const packBefore = pack ? num(pack.inHand) : 0;
    const packPerBatch = pack ? num(d0.recipes[fudge.id].find((r) => r.ing === pack.id)!.qty) : 0;

    // 15 cases + 3 units = 153 units = 0.306 of the recipe.
    await svc.addForecast(db, production, { productId: fudge.id, batches: 1, date: '2026-11-01', customUnits: 153 });
    const f = (await loadData(db, plant(orgId))).forecasts.find((x) => x.customUnits === 153)!;
    expect(f).toBeTruthy();
    // Committed custom plans allocate the scaled recipe.
    const m = buildModel(await loadData(db, plant(orgId)));
    expect(m.planCases(f)).toBeCloseTo(15.3);

    await svc.logBatch(db, production, { productId: fudge.id, forecastId: f.id, customUnits: 153, batchNo: 'CU-1', date: '2026-10-21', cases: 15, looseUnits: 0 });
    expect((await material(db, orgId, SUGAR)).inHand).toBeCloseTo(2243 - 140 * 0.306, 3);
    if (pack) expect((await material(db, orgId, pack.name)).inHand).toBe(packBefore - Math.ceil(packPerBatch * 0.306 - 1e-9));
    const [b] = await db.select().from(t.productionBatches).where(eq(t.productionBatches.batchNo, 'CU-1'));
    // Measured against the custom size: 153 planned, 150 made → 3 units / 3 kg wastage.
    expect(b).toMatchObject({ plannedKg: 153, plannedUnits: 153, units: 150, actualKg: 150 });
    const [after] = await db.select().from(t.forecasts).where(eq(t.forecasts.id, f.id));
    expect(after.batches).toBe(0);
  });

  it('batches can be logged without a plan', async () => {
    const fudge = await product(db, orgId, FUDGE);
    await svc.logBatch(db, admin, { productId: fudge.id, batchNo: 'X-1', date: '2026-10-20', cases: 50, looseUnits: 0 });
    expect((await loadData(db, plant(orgId))).batches.find((b) => b.batchNo === 'X-1')).toMatchObject({ forecastId: null, by: 'Ana Reyes' });
  });

  it('every batch number is unique within the organization', async () => {
    const fudge = await product(db, orgId, FUDGE);
    const base = { productId: fudge.id, date: '2026-10-20', cases: 49, looseUnits: 0 };
    await svc.logBatch(db, production, { ...base, batchNo: 'B-1' });
    const before = (await material(db, orgId, SUGAR)).inHand;
    await expect(svc.logBatch(db, production, { ...base, batchNo: 'b-1' })).rejects.toMatchObject({ code: 'conflict', fieldErrors: { batchNo: expect.any(String) } });
    expect((await material(db, orgId, SUGAR)).inHand).toBe(before); // nothing deducted for the refused batch
    // A different organization may use the same number.
    await svc.createOrganization(db, { orgName: 'Other', name: 'O', email: 'o@x.co', username: 'other', password: 'pw-12345678', sample: true });
    const other = await actorFor(db, 'other');
    const theirFudge = await product(db, other.organizationId, FUDGE);
    await svc.logBatch(db, other, { ...base, productId: theirFudge.id, batchNo: 'B-1' });
  });

  it('refuses a batch when in-hand stock is short, a future date, or nothing produced', async () => {
    const coating = await product(db, orgId, 'Chocolate Coating');
    const base = { productId: coating.id, date: '2026-10-20', cases: 49, looseUnits: 0 };
    await svc.logBatch(db, production, { ...base, batchNo: 'C-1' }); // 3.87 of 6 kg salt + vanilla
    await expect(svc.logBatch(db, production, { ...base, batchNo: 'C-2' })).rejects.toThrow(/Salt \+ Vanilla Powder/);
    await expect(svc.logBatch(db, production, { ...base, batchNo: 'C-3', date: '2999-01-01' })).rejects.toMatchObject({ fieldErrors: { date: expect.any(String) } });
    await expect(svc.logBatch(db, production, { ...base, batchNo: 'C-4', cases: 0 })).rejects.toMatchObject({ fieldErrors: { cases: expect.any(String) } });
    // Kg produced comes from units × unit weight (1000 kg ÷ 200 units = 5 kg each).
    const [c1] = await db.select().from(t.productionBatches).where(eq(t.productionBatches.batchNo, 'C-1'));
    expect(c1).toMatchObject({ units: 196, cases: 49, actualKg: 980, plannedUnits: 200 });
  });

  it('only Admin and Production record batches', async () => {
    const fudge = await product(db, orgId, FUDGE);
    await forbidden(svc.logBatch(db, warehouse, { productId: fudge.id, batchNo: 'W-1', date: '2026-10-20', cases: 50, looseUnits: 0 }));
  });

  it('unit weight is its own input and sets kg produced', async () => {
    const fudge = await product(db, orgId, FUDGE);
    await svc.setUnitWeight(db, admin, fudge.id, 950);
    const [p] = await db.select().from(t.products).where(eq(t.products.id, fudge.id));
    expect(p).toMatchObject({ unitWeightG: 950, unitsPerBatch: 500, batchKg: 500 }); // nothing else changed
    await svc.setBatchKg(db, admin, fudge.id, 600);
    expect((await db.select().from(t.products).where(eq(t.products.id, fudge.id)))[0].unitWeightG).toBe(950);
    await svc.logBatch(db, production, { productId: fudge.id, batchNo: 'U-1', date: '2026-10-20', cases: 10, looseUnits: 0 });
    const [b] = await db.select().from(t.productionBatches).where(eq(t.productionBatches.batchNo, 'U-1'));
    expect(b).toMatchObject({ units: 100, actualKg: 95, unitWeightG: 950 });
  });

  it('only an Admin can delete a batch; the materials it used go back into in-hand stock, with a note', async () => {
    const fudge = await product(db, orgId, FUDGE);
    const before = await loadData(db, plant(orgId));
    await svc.logBatch(db, production, { productId: fudge.id, batchNo: 'D-1', date: '2026-10-20', cases: 50, looseUnits: 0 });
    expect((await material(db, orgId, SUGAR)).inHand).toBe(2243 - 140);
    const [b] = await db.select().from(t.productionBatches).where(eq(t.productionBatches.batchNo, 'D-1'));
    // Renaming the batch afterwards doesn't lose track of what it used.
    await svc.updateBatch(db, production, b.id, { batchNo: 'D-1A', date: '2026-10-20', cases: 50, looseUnits: 0 });
    await forbidden(svc.deleteBatch(db, warehouse, b.id));
    await forbidden(svc.deleteBatch(db, production, b.id)); // Production edits records but can't delete them
    const res = await svc.deleteBatch(db, admin, b.id);
    expect(res.batchNo).toBe('D-1A');
    expect(res.returned).toContainEqual({ name: SUGAR, unit: 'kg', qty: 140 });
    expect(await db.select().from(t.productionBatches).where(eq(t.productionBatches.id, b.id))).toEqual([]);
    // Every material is back exactly where it was before the batch.
    const after = await loadData(db, plant(orgId));
    for (const i of before.ingredients) expect(after.ingredients.find((x) => x.id === i.id)?.inHand).toBe(i.inHand);
    // The return is in the stock history against the batch number.
    const sugar = await material(db, orgId, SUGAR);
    expect((await movements(sugar.id)).find((x) => x.reason === 'batch_deleted')).toMatchObject({ delta: 140, ref: 'D-1A', userId: admin.userId });
    await expect(svc.deleteBatch(db, admin, b.id)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('deleting a batch that never deducted stock returns nothing', async () => {
    const [sample] = (await loadData(db, plant(orgId))).batches; // sample batches were inserted without deductions
    const stock = (await material(db, orgId, SUGAR)).inHand;
    expect(await svc.deleteBatch(db, admin, sample.id)).toEqual({ batchNo: sample.batchNo, returned: [] });
    expect((await material(db, orgId, SUGAR)).inHand).toBe(stock);
  });

  it('each item is received with its own date', async () => {
    const po = await svc.generatePO(db, admin, []);
    const d = await loadData(db, plant(orgId));
    const lines = d.pos.find((p) => p.id === po.id)!.lines;
    const placed = d.pos.find((p) => p.id === po.id)!.date;
    await expect(svc.receivePOLine(db, warehouse, po.id, lines[0].ing, 1, { ...GRN, date: '2999-01-01' })).rejects.toMatchObject({ fieldErrors: { date: expect.any(String) } });
    await expect(svc.receivePOLine(db, warehouse, po.id, lines[0].ing, 1, { ...GRN, date: '2000-01-01' })).rejects.toMatchObject({ fieldErrors: { date: expect.any(String) } });
    await svc.receivePOLine(db, warehouse, po.id, lines[0].ing, lines[0].qty, { ...GRN, date: placed });
    const got = (await loadData(db, plant(orgId))).pos.find((p) => p.id === po.id)!.lines[0].received;
    expect(got).toMatchObject({ date: placed, by: warehouse.name });
  });

  it('batch records can be corrected without touching stock', async () => {
    const fudge = await product(db, orgId, FUDGE);
    await svc.logBatch(db, production, { productId: fudge.id, batchNo: 'E-1', date: '2026-10-20', cases: 50, looseUnits: 0 });
    const stock = (await material(db, orgId, SUGAR)).inHand;
    const [b] = await db.select().from(t.productionBatches).where(eq(t.productionBatches.batchNo, 'E-1'));
    await svc.updateBatch(db, production, b.id, { batchNo: 'E-1A', date: '2026-10-19', cases: 46, looseUnits: 10, notes: 'spill at filling' });
    const [after] = await db.select().from(t.productionBatches).where(eq(t.productionBatches.id, b.id));
    expect(after).toMatchObject({ batchNo: 'E-1A', producedOn: '2026-10-19', units: 470, cases: 46, actualKg: 470, notes: 'spill at filling', materialCost: b.materialCost });
    expect((await material(db, orgId, SUGAR)).inHand).toBe(stock);
    // Can't take another batch's number.
    const [sample] = (await loadData(db, plant(orgId))).batches.filter((x) => x.batchNo !== 'E-1A');
    await expect(svc.updateBatch(db, production, b.id, { batchNo: sample.batchNo, date: '2026-10-19', cases: 47, looseUnits: 0 })).rejects.toMatchObject({ code: 'conflict' });
  });

  it('changing batch weight scales mix lines but not packaging', async () => {
    const fudge = await product(db, orgId, FUDGE);
    await svc.setBatchKg(db, admin, fudge.id, 1000);
    const sugar = await material(db, orgId, SUGAR);
    const bags = await material(db, orgId, 'Poly Bags');
    const lines = await db.select().from(t.recipeLines).where(eq(t.recipeLines.productId, fudge.id));
    expect(lines.find((l) => l.ingredientId === sugar.id)?.qtyPerBatch).toBe(280);
    expect(lines.find((l) => l.ingredientId === bags.id)?.qtyPerBatch).toBe(500);
  });
});

describe('custom purchase requests', () => {
  it('requests any materials in any whole number of packs; quantity comes from the pack size', async () => {
    const sugar = await material(db, orgId, SUGAR);
    const cartons = await material(db, orgId, 'Cartons');
    const po = await svc.createPO(db, warehouse, [
      { ingredientId: sugar.id, packs: 3 },
      { ingredientId: cartons.id, packs: 2 },
    ]);
    expect(po).toMatchObject({ lines: 2, pending: true });
    await svc.issueRequestNo(db, admin, po.id, 'PR-2041');
    const [row] = await db.select().from(t.purchaseOrders).where(and(eq(t.purchaseOrders.organizationId, orgId), eq(t.purchaseOrders.code, 'PR-2041')));
    const lines = await db.select().from(t.poLines).where(eq(t.poLines.poId, row.id));
    expect(Object.fromEntries(lines.map((l) => [l.ingredientId, [l.packs, l.qty]]))).toEqual({ [sugar.id]: [3, 75], [cartons.id]: [2, 100] });
    expect((await material(db, orgId, SUGAR)).pipeline).toBe(456 + 75);
  });

  it('merges repeated materials into one line', async () => {
    const sugar = await material(db, orgId, SUGAR);
    await svc.createPO(db, admin, [
      { ingredientId: sugar.id, packs: 1 },
      { ingredientId: sugar.id, packs: 2 },
    ]);
    const [row] = await db.select().from(t.purchaseOrders).where(and(eq(t.purchaseOrders.organizationId, orgId), eq(t.purchaseOrders.code, 'PR-2041')));
    const lines = await db.select().from(t.poLines).where(eq(t.poLines.poId, row.id));
    expect(lines.map((l) => [l.packs, l.qty])).toEqual([[3, 75]]);
  });

  it('rejects empty requests, part packs, utilities and other organizations’ materials', async () => {
    const sugar = await material(db, orgId, SUGAR);
    const water = await material(db, orgId, 'Water (process)');
    await expect(svc.createPO(db, admin, [])).rejects.toBeInstanceOf(AppError);
    await expect(svc.createPO(db, admin, [{ ingredientId: sugar.id, packs: 0 }])).rejects.toBeInstanceOf(AppError);
    await expect(svc.createPO(db, admin, [{ ingredientId: sugar.id, packs: 1.5 }])).rejects.toBeInstanceOf(AppError);
    await expect(svc.createPO(db, admin, [{ ingredientId: water.id, packs: 1 }])).rejects.toThrow(/utility/);
    await svc.createOrganization(db, { orgName: 'Other', name: 'O', email: 'o@x.co', username: 'other', password: 'pw-12345678', sample: false });
    await expect(svc.createPO(db, await actorFor(db, 'other'), [{ ingredientId: sugar.id, packs: 1 }])).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('spreadsheet import', () => {
  const rows = [
    { name: SUGAR, inHand: 3000, cost: 200 },
    { name: 'Hazelnut Paste', inHand: 40, pack: 10, par: 20, cost: 4100 },
  ];

  it('admins update everything and add new materials; undo puts it all back', async () => {
    const res = await svc.applyImport(db, admin, rows, 'october.xlsx');
    expect(res).toMatchObject({ updated: 1, added: 1 });
    expect(await material(db, orgId, SUGAR)).toMatchObject({ inHand: 3000, cost: 200 });
    expect(await material(db, orgId, 'Hazelnut Paste')).toMatchObject({ inHand: 40, pack: 10, organizationId: orgId });
    await svc.revertImport(db, admin, res.undo);
    expect(await material(db, orgId, SUGAR)).toMatchObject({ inHand: 2243, cost: 180 });
    expect(await material(db, orgId, 'Hazelnut Paste')).toBeUndefined();
  });

  it('warehouse imports change stock counts only', async () => {
    const res = await svc.applyImport(db, warehouse, rows, 'count.csv');
    expect(res).toMatchObject({ updated: 1, added: 0 });
    expect(await material(db, orgId, SUGAR)).toMatchObject({ inHand: 3000, cost: 180 });
    await forbidden(svc.applyImport(db, production, rows, 'x.xlsx'));
  });
});

describe('sample data', () => {
  it('the owner can swap everything for the sample plant; the team stays', async () => {
    await svc.generatePO(db, admin, []);
    await svc.createMember(db, admin, { name: 'Sam', username: 'sam', email: null, roleId: 'Warehouse', password: '12345678' });
    await forbidden(svc.replaceWithSample(db, warehouse));
    await svc.replaceWithSample(db, admin);
    const d = await loadData(db, plant(orgId));
    expect(d.pos.map((p) => p.id)).toEqual(['PO-2040', 'PO-2039']);
    expect(d.users.map((u) => u.username)).toContain('sam');
    const [{ value }] = await db.select({ value: t.ingredients.id }).from(t.ingredients).where(and(eq(t.ingredients.organizationId, orgId), eq(t.ingredients.name, SUGAR)));
    expect(value).toBeTruthy();
  });
});

describe('raw material ordering', () => {
  it('shows each material the open purchase requests it is awaited on, until it is received', async () => {
    const sugar = await material(db, orgId, SUGAR);
    const stockOf = async (a: Actor) => (await loadSnapshot(db, a)).data.ingredients.find((i) => i.id === sugar.id)!;
    expect((await stockOf(production)).requests).toEqual([{ id: 'PO-2040', qty: 200 }]);
    const po = await svc.createPO(db, warehouse, [{ ingredientId: sugar.id, packs: 2 }]);
    expect((await stockOf(production)).requests).toEqual([
      { id: 'PO-2040', qty: 200 },
      { id: po.id, qty: 50, pending: true },
    ]);
    await svc.receivePOLine(db, warehouse, 'PO-2040', sugar.id, 200, GRN);
    expect((await stockOf(production)).requests).toEqual([{ id: po.id, qty: 50, pending: true }]);
  });

  it('saves the projection per recipe; only people who may raise requests change it', async () => {
    const fudge = await product(db, orgId, FUDGE);
    await forbidden(svc.setProjection(db, production, fudge.id, 1000));
    await svc.setProjection(db, warehouse, fudge.id, 10000);
    // Production (view requests) sees it; the requirement nets off in-hand, requests and pipeline.
    const d = (await loadSnapshot(db, production)).data;
    expect(d.products.find((p) => p.id === fudge.id)!.projKg).toBe(10000);
    const sugar = projectionLines(d).find((l) => l.i.name === SUGAR)!;
    expect(sugar).toMatchObject({ need: 2800, inHand: 2243, onRequest: 200, pipeline: 256, packs: 5, qty: 125 });

    // Raising the request moves it under "purchase request", so nothing is left to request.
    await svc.createPO(db, warehouse, [{ ingredientId: sugar.i.id, packs: sugar.packs }]);
    const after = projectionLines((await loadSnapshot(db, production)).data).find((l) => l.i.name === SUGAR)!;
    expect(after).toMatchObject({ onRequest: 325, pipeline: 256, net: 0, packs: 0 });

    await forbidden(svc.clearProjection(db, production));
    await svc.clearProjection(db, warehouse);
    expect(projectionLines((await loadSnapshot(db, warehouse)).data)).toEqual([]);
  });

  it('each production house has its own projection', async () => {
    const a = await svc.createHouse(db, admin, { name: 'Unit A', memberIds: [warehouse.userId] });
    const b = await svc.createHouse(db, admin, { name: 'Unit B', memberIds: [] });
    const adminA = await actorFor(db, 'areyes', a.id);
    const adminB = await actorFor(db, 'areyes', b.id);
    const fudge = await product(db, orgId, FUDGE);
    await svc.setProjection(db, adminA, fudge.id, 500);
    await expect(svc.setProjection(db, adminB, fudge.id, 900)).rejects.toMatchObject({ code: 'not_found' });
    await svc.clearProjection(db, adminB);
    expect((await loadSnapshot(db, adminA)).data.products.find((p) => p.id === fudge.id)!.projKg).toBe(500);
  });

  it('an Admin sets, house by house, who only views purchase requests and who can generate them', async () => {
    const a = await svc.createHouse(db, admin, { name: 'Unit A', memberIds: [warehouse.userId, production.userId], requestAccess: { [warehouse.userId]: 'view', [production.userId]: 'generate' } });
    const b = await svc.createHouse(db, admin, { name: 'Unit B', memberIds: [warehouse.userId] });
    const sugar = await material(db, orgId, SUGAR);

    // Marco (Warehouse) may raise requests by role, but in Unit A he only views them.
    const marcoA = await actorFor(db, 'msilva', a.id);
    expect(marcoA.perms).toMatchObject({ viewOrders: true, request: false, receive: true });
    await forbidden(svc.createPO(db, marcoA, [{ ingredientId: sugar.id, packs: 1 }]));
    await forbidden(svc.setProjection(db, marcoA, (await product(db, orgId, FUDGE)).id, 100));
    expect((await loadSnapshot(db, marcoA)).data.pos.length).toBeGreaterThan(0);
    // In Unit B nothing was set, so his role decides.
    expect((await actorFor(db, 'msilva', b.id)).perms.request).toBe(true);

    // Priya (Production) can't raise requests by role, but generates them in Unit A.
    const priyaA = await actorFor(db, 'pnair', a.id);
    expect(priyaA.perms).toMatchObject({ viewOrders: true, request: true, stock: false });
    expect((await svc.createPO(db, priyaA, [{ ingredientId: sugar.id, packs: 1 }])).lines).toBe(1);

    // Admins see the settings; members don't. Renaming without settings keeps them.
    expect((await loadSnapshot(db, await actorFor(db, 'areyes', a.id))).data.houses[0].requestAccess).toEqual({ [warehouse.userId]: 'view', [production.userId]: 'generate' });
    expect((await loadSnapshot(db, marcoA)).data.houses.every((h) => Object.keys(h.requestAccess).length === 0)).toBe(true);
    await svc.updateHouse(db, admin, a.id, { name: 'Unit A1', memberIds: [warehouse.userId, production.userId] });
    expect((await actorFor(db, 'msilva', a.id)).perms.request).toBe(false);
    // Back to "as their role".
    await svc.updateHouse(db, admin, a.id, { name: 'Unit A1', memberIds: [warehouse.userId, production.userId], requestAccess: {} });
    expect((await actorFor(db, 'msilva', a.id)).perms.request).toBe(true);
    expect((await actorFor(db, 'pnair', a.id)).perms.request).toBe(false);
  });
});
