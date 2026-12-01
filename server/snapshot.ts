import { and, asc, desc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Db } from '@/db';
import * as t from '@/db/schema';
import { demoMode, sampleDataEnabled } from '@/db/seed';
import type { Snapshot } from '@/lib/api';
import { applyOverrides, BUILT_IN_ROLES, overridesFrom } from '@/lib/roles';
import { round } from '@/lib/format';
import type { Data, Ingredient, PoReceipt, RecipeLine } from '@/lib/types';
import { can, inHouse, isAdmin, resolveRole, type Actor, type Scope } from './actor';

/**
 * Who appears in the team list: everyone in the organization, only the people of the scope's
 * production house (Admins left out, since they belong to the whole organization), or only the person asking.
 */
export type People = { show: 'all' | 'house' | 'self'; selfId?: string };

/**
 * Everything one production house's screens show (or the whole organization's, when it has no
 * houses), in the shape the client works with. Nothing of another house is read.
 */
export async function loadData(db: Db, scope: Scope, people: People = { show: 'all' }): Promise<Data> {
  const org = scope.organizationId;
  const receiver = alias(t.users, 'receiver');
  const lineReceiver = alias(t.users, 'line_receiver');
  const lineCloser = alias(t.users, 'line_closer');
  const issuer = alias(t.users, 'issuer');
  const [ingredients, products, forecasts, pos, users, batches, customRoles, [poSeq], [lastStock], [orgRow], houses, houseMembers] = await Promise.all([
    db
      .select()
      .from(t.ingredients)
      .where(and(eq(t.ingredients.organizationId, org), inHouse(t.ingredients.houseId, scope)))
      .orderBy(asc(t.ingredients.position), asc(t.ingredients.name)),
    db
      .select()
      .from(t.products)
      .where(and(eq(t.products.organizationId, org), inHouse(t.products.houseId, scope)))
      .orderBy(asc(t.products.position), asc(t.products.name)),
    db
      .select({ f: t.forecasts, by: t.users.name })
      .from(t.forecasts)
      .leftJoin(t.users, eq(t.forecasts.createdBy, t.users.id))
      .where(and(eq(t.forecasts.organizationId, org), inHouse(t.forecasts.houseId, scope), isNull(t.forecasts.deletedAt), gt(t.forecasts.batches, 0)))
      .orderBy(asc(t.forecasts.targetDate), asc(t.forecasts.createdAt)),
    db
      .select({ po: t.purchaseOrders, by: t.users.name, receivedBy: receiver.name, issuedBy: issuer.name })
      .from(t.purchaseOrders)
      .leftJoin(t.users, eq(t.purchaseOrders.createdBy, t.users.id))
      .leftJoin(receiver, eq(t.purchaseOrders.receivedBy, receiver.id))
      .leftJoin(issuer, eq(t.purchaseOrders.issuedBy, issuer.id))
      .where(and(eq(t.purchaseOrders.organizationId, org), inHouse(t.purchaseOrders.houseId, scope)))
      .orderBy(desc(t.purchaseOrders.placedOn), desc(t.purchaseOrders.createdAt)),
    db
      .select()
      .from(t.users)
      .where(and(eq(t.users.organizationId, org), eq(t.users.active, true)))
      .orderBy(desc(t.users.isOwner), asc(t.users.createdAt), asc(t.users.name)),
    db
      .select({ b: t.productionBatches, by: t.users.name })
      .from(t.productionBatches)
      .leftJoin(t.users, eq(t.productionBatches.createdBy, t.users.id))
      .where(and(eq(t.productionBatches.organizationId, org), inHouse(t.productionBatches.houseId, scope)))
      .orderBy(desc(t.productionBatches.producedOn), desc(t.productionBatches.createdAt)),
    db.select().from(t.customRoles).where(eq(t.customRoles.organizationId, org)).orderBy(asc(t.customRoles.createdAt), asc(t.customRoles.name)),
    // Highest PO number ever raised in the organization, including deleted orders, so a number is never reused.
    db
      .select({ max: sql<number | null>`max(substring(${t.stockMovements.ref} from '^P[OR]-([0-9]{1,9})$')::bigint)` })
      .from(t.stockMovements)
      .where(and(eq(t.stockMovements.organizationId, org), eq(t.stockMovements.reason, 'po_created'))),
    // Last time someone changed this house's stock: a count, adjustment, import or delivery received.
    db
      .select({ at: t.stockMovements.createdAt, by: t.users.name })
      .from(t.stockMovements)
      .leftJoin(t.users, eq(t.stockMovements.userId, t.users.id))
      .where(
        and(
          eq(t.stockMovements.organizationId, org),
          inHouse(t.stockMovements.houseId, scope),
          inArray(t.stockMovements.reason, ['count', 'adjust', 'import', 'po_received', 'batch_deleted']),
        ),
      )
      .orderBy(desc(t.stockMovements.createdAt))
      .limit(1),
    db.select({ lastRequestNo: t.organizations.lastRequestNo }).from(t.organizations).where(eq(t.organizations.id, org)),
    db.select().from(t.productionHouses).where(eq(t.productionHouses.organizationId, org)).orderBy(asc(t.productionHouses.createdAt), asc(t.productionHouses.name)),
    db
      .select({ houseId: t.productionHouseMembers.houseId, userId: t.productionHouseMembers.userId, requestAccess: t.productionHouseMembers.requestAccess })
      .from(t.productionHouseMembers)
      .innerJoin(t.productionHouses, eq(t.productionHouseMembers.houseId, t.productionHouses.id))
      .innerJoin(t.users, eq(t.productionHouseMembers.userId, t.users.id))
      .where(and(eq(t.productionHouses.organizationId, org), eq(t.users.active, true))),
  ]);
  const customById = new Map(customRoles.map((r) => [r.id, r]));

  const productIds = products.map((p) => p.id);
  const poIds = pos.map(({ po }) => po.id);
  const [lines, poLines, receipts] = await Promise.all([
    productIds.length
      ? db.select().from(t.recipeLines).where(inArray(t.recipeLines.productId, productIds)).orderBy(asc(t.recipeLines.productId), asc(t.recipeLines.position))
      : Promise.resolve([]),
    poIds.length
      ? db
          .select({ l: t.poLines, by: lineReceiver.name, closedBy: lineCloser.name })
          .from(t.poLines)
          .leftJoin(lineReceiver, eq(t.poLines.receivedBy, lineReceiver.id))
          .leftJoin(lineCloser, eq(t.poLines.forceClosedBy, lineCloser.id))
          .where(inArray(t.poLines.poId, poIds))
          .orderBy(asc(t.poLines.poId), asc(t.poLines.position))
      : Promise.resolve([]),
    poIds.length
      ? db
          .select({ r: t.poReceipts, by: t.users.name })
          .from(t.poReceipts)
          .leftJoin(t.users, eq(t.poReceipts.receivedBy, t.users.id))
          .where(inArray(t.poReceipts.poId, poIds))
          .orderBy(asc(t.poReceipts.createdAt))
      : Promise.resolve([]),
  ]);

  const recipes: Record<string, RecipeLine[]> = {};
  for (const p of products) recipes[p.id] = [];
  for (const l of lines) (recipes[l.productId] ??= []).push({ ing: l.ingredientId, qty: l.qtyPerBatch });

  // Every delivery, by the item it belongs to.
  const receiptsOf = new Map<string, PoReceipt[]>();
  for (const { r, by } of receipts) {
    const key = `${r.poId}|${r.ingredientId}`;
    if (!receiptsOf.has(key)) receiptsOf.set(key, []);
    receiptsOf.get(key)!.push({ qty: r.qty, grn: r.grnNo ?? '', date: r.receivedOn ?? '', by: by ?? '', note: r.note ?? '' });
  }

  // Per material: the open requests it is still awaited on (PR number and balance to arrive), oldest first; those without a number last.
  const openPo = new Map(pos.filter(({ po }) => po.status === 'Open').map(({ po }) => [po.id, po]));
  const awaited: Record<string, NonNullable<Ingredient['requests']>> = {};
  for (const { l } of poLines) {
    const po = openPo.get(l.poId);
    if (po && !l.done) {
      (awaited[l.ingredientId] ??= []).push({ id: po.code ?? po.id, qty: round(Math.max(0, l.qty - (l.receivedQty ?? 0))), ...(po.code ? {} : { pending: true as const }) });
    }
  }
  for (const list of Object.values(awaited)) list.sort((a, b) => Number(!!a.pending) - Number(!!b.pending) || a.id.localeCompare(b.id, undefined, { numeric: true }));

  const inThisHouse = new Set(houseMembers.filter((x) => x.houseId === scope.houseId).map((x) => x.userId));
  const shown = users.filter((u) => {
    if (people.show === 'all' || u.id === people.selfId) return true;
    if (people.show === 'self') return false;
    return inThisHouse.has(u.id) && !u.isOwner && !(u.role === 'Admin' && !u.customRoleId);
  });

  return {
    ingredients: ingredients.map((i) => ({
      id: i.id,
      name: i.name,
      unit: i.unit,
      kind: i.kind,
      cost: i.cost,
      pack: i.pack,
      packName: i.packName,
      par: i.par,
      inHand: i.inHand,
      pipeline: i.pipeline,
      requests: awaited[i.id] ?? [],
    })),
    products: products.map((p) => ({ id: p.id, name: p.name, batchKg: p.batchKg, upb: p.unitsPerBatch, upc: p.unitsPerCase, unitG: p.unitWeightG ?? '', projKg: p.projectionKg || '' })),
    recipes,
    forecasts: forecasts.map(({ f, by }) => ({ id: f.id, productId: f.productId, batches: f.batches, customUnits: f.customUnits ?? null, date: f.targetDate, by: by ?? '—', houseId: f.houseId })),
    // People see the PO code (PO-2041); it is unique within the organization, so it doubles as the id.
    // Until a number is issued the row's own id stands in for it.
    pos: pos.map(({ po, by, receivedBy, issuedBy }) => ({
      id: po.code ?? po.id,
      key: po.id,
      ...(po.code ? {} : { pending: true as const }),
      issuedBy: issuedBy ?? undefined,
      issuedOn: po.issuedOn ?? undefined,
      date: po.placedOn,
      status: po.status,
      received: po.receivedOn ?? undefined,
      receivedBy: receivedBy ?? undefined,
      by: by ?? '—',
      lines: poLines
        .filter(({ l }) => l.poId === po.id)
        .map(({ l, by: lineBy, closedBy }) => ({
          ing: l.ingredientId,
          packs: l.packs,
          qty: l.qty,
          ...(l.receivedQty != null ? { received: { qty: l.receivedQty, date: l.receivedOn ?? '', by: lineBy ?? '', note: l.receiveNote ?? '' } } : {}),
          receipts: receiptsOf.get(`${l.poId}|${l.ingredientId}`) ?? [],
          done: l.done,
          ...(l.forceClosedOn ? { forceClosed: { date: l.forceClosedOn, by: closedBy ?? '', note: l.forceCloseNote ?? '' } } : {}),
        })),
    })),
    lastPoNo: Math.max(Number(poSeq?.max) || 0, orgRow?.lastRequestNo ?? 0),
    lastStockUpdate: lastStock ? { at: new Date(lastStock.at).toISOString(), by: lastStock.by ?? '' } : null,
    batches: batches.map(({ b, by }) => ({
      id: b.id,
      batchNo: b.batchNo,
      date: b.producedOn,
      productId: b.productId,
      forecastId: b.forecastId,
      houseId: b.houseId,
      plannedKg: b.plannedKg,
      plannedUnits: b.plannedUnits ?? 0,
      upc: b.unitsPerCase ?? 0,
      unitG: b.unitWeightG ?? 0,
      actualKg: b.actualKg,
      units: b.units,
      cases: b.cases,
      materialCost: b.materialCost,
      notes: b.notes ?? '',
      by: by ?? '—',
    })),
    users: shown.map((u) => {
      const r = resolveRole(u.role, (u.customRoleId && customById.get(u.customRoleId)) || null);
      return { id: u.id, name: u.name, username: u.username, email: u.email ?? '', roleId: r.roleId, role: r.role, isOwner: u.isOwner, permOverrides: overridesFrom(r.perms, applyOverrides(r.perms, u.permOverrides)) };
    }),
    houses: houses.map((h) => {
      const mine = houseMembers.filter((x) => x.houseId === h.id);
      return { id: h.id, name: h.name, memberIds: mine.map((x) => x.userId), requestAccess: Object.fromEntries(mine.filter((x) => x.requestAccess).map((x) => [x.userId, x.requestAccess!])) };
    }),
    roles: [
      ...BUILT_IN_ROLES,
      ...customRoles.map((r) => ({ id: r.id, name: r.name, builtIn: false, perms: resolveRole('Production', r).perms })),
    ],
  };
}

/**
 * What the signed-in person gets: their production house's data, cut down to what their
 * permissions let them see. Other houses are never included, not even by name, unless the
 * person may work in them.
 */
export async function loadSnapshot(db: Db, actor: Actor): Promise<Snapshot> {
  const admin = isAdmin(actor);
  const show = !can(actor, 'team') ? 'self' : admin || !actor.houseId ? 'all' : 'house';
  const [full, [org]] = await Promise.all([
    loadData(db, actor, { show, selfId: actor.userId }),
    db
      .select({ id: t.organizations.id, name: t.organizations.name, logoUpdatedAt: t.organizations.logoUpdatedAt })
      .from(t.organizations)
      .where(eq(t.organizations.id, actor.organizationId)),
  ]);
  const p = actor.perms;
  const seesStock = p.viewStock || p.viewOrders || p.viewPlan;
  const data: Data = actor.houseless
    ? { ...full, ingredients: [], products: [], recipes: {}, forecasts: [], pos: [], batches: [], houses: [], lastStockUpdate: null }
    : {
        ...full,
        // Stock quantities feed the stock, requests and production screens; without any of them they stay hidden.
        ingredients: seesStock ? full.ingredients : full.ingredients.map((i) => ({ ...i, inHand: 0, pipeline: 0, requests: [] })),
        // The ordering projection belongs to the purchase requests screen.
        products: p.viewOrders ? full.products : full.products.map((x) => ({ ...x, projKg: '' as const })),
        lastStockUpdate: seesStock ? full.lastStockUpdate : null,
        pos: p.viewOrders ? full.pos : [],
        forecasts: p.viewPlan ? full.forecasts : [],
        batches: p.viewPlan ? full.batches : [],
        // Admins see every house and who is in it; everyone else only the houses they work in.
        houses: admin ? full.houses : full.houses.filter((h) => h.memberIds.includes(actor.userId)).map((h) => ({ ...h, memberIds: [], requestAccess: {} })),
      };
  // The logo itself is fetched separately (it can be tens of KB); the version keeps caches fresh.
  const logoUrl = org.logoUpdatedAt ? `/api/org-logo?v=${org.logoUpdatedAt.getTime()}` : null;
  return {
    data,
    me: {
      userId: actor.userId,
      org: { id: org.id, name: org.name, logoUrl },
      isOwner: actor.isOwner,
      isAdmin: admin,
      role: actor.role,
      roleId: actor.roleId,
      perms: actor.perms,
      houseId: actor.houseId,
      houseless: actor.houseless,
      demo: demoMode(),
      sampleData: sampleDataEnabled(),
    },
  };
}
