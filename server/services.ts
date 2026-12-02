/**
 * Business rules for every change the app can make. Each function takes the database,
 * the acting user and validated input, enforces role permissions, keeps every read and
 * write inside the actor's organization and the production house they are working in, and
 * throws AppError with a user-facing message when a change isn't allowed.
 */
import { and, count, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import type { Db } from '@/db';
import { newId } from '@/db/ids';
import * as t from '@/db/schema';
import { clearContent, insertSampleContent, sampleDataEnabled } from '@/db/seed';
import type { ImportUndo } from '@/lib/api';
import { num, qu, round } from '@/lib/format';
import { planImport, type ImportRow } from '@/lib/import-plan';
import { buildModel } from '@/lib/mrp';
import { batchFactor, normBatchNo, producedKg, scaledQty, totalUnits, unitWeightG } from '@/lib/production';
import { applyOverrides, isAdminRole, isBuiltInRole, overridesFrom, PERMS, ROLES, withImplied, type Perms, type RequestAccess } from '@/lib/roles';
import type { MaterialKind, Role } from '@/lib/types';
import { REQUEST_NO_RE, requestSeq } from '@/lib/requests';
import { can, inHouse, isAdmin, plantToday, requireAdmin, requireHouse, requirePerm, resolveHouse, resolveRole, type Actor } from './actor';
import { AppError, isUniqueViolation } from './errors';
import { hashPassword, verifyPassword } from './password';
import { loadData } from './snapshot';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
type Ingredient = typeof t.ingredients.$inferSelect;
export type StockField = 'inHand' | 'pipeline';
type Reason = (typeof t.movementReasonEnum.enumValues)[number];

const EPS = 1e-9;

async function lockIngredient(tx: Tx, actor: Actor, id: string): Promise<Ingredient> {
  const [row] = await tx
    .select()
    .from(t.ingredients)
    .where(and(eq(t.ingredients.id, id), eq(t.ingredients.organizationId, actor.organizationId), inHouse(t.ingredients.houseId, actor)))
    .for('update');
  if (!row) throw new AppError('That material no longer exists.', 'not_found');
  return row;
}

async function ownProduct(db: Db | Tx, actor: Actor, id: string, lock = false) {
  const q = db
    .select()
    .from(t.products)
    .where(and(eq(t.products.id, id), eq(t.products.organizationId, actor.organizationId), inHouse(t.products.houseId, actor)));
  const [p] = lock ? await q.for('update') : await q;
  if (!p) throw new AppError('That product no longer exists.', 'not_found');
  return p;
}

/** Set in-hand or pipeline to an absolute value and record the movement. */
async function writeStock(tx: Tx, actor: Actor, ing: Ingredient, field: StockField, value: number, reason: Reason, ref: string | null = null) {
  const next = round(Math.max(0, value));
  const delta = round(next - ing[field]);
  if (Math.abs(delta) < EPS) return;
  await tx
    .update(t.ingredients)
    .set({ [field]: next, updatedAt: new Date() })
    .where(eq(t.ingredients.id, ing.id));
  await tx.insert(t.stockMovements).values({
    organizationId: actor.organizationId,
    houseId: ing.houseId,
    ingredientId: ing.id,
    field: field === 'inHand' ? 'in_hand' : 'pipeline',
    delta,
    balanceAfter: next,
    reason,
    ref,
    userId: actor.userId,
  });
  ing[field] = next;
}

// ── Organization & accounts ─────────────────────────────────────────────────

export const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,31}$/;

async function assertLoginFree(db: Db | Tx, username: string, email: string | null) {
  const [u] = await db
    .select({ username: t.users.username, email: t.users.email })
    .from(t.users)
    .where(or(eq(t.users.username, username), ...(email ? [eq(sql`lower(${t.users.email})`, email)] : [])));
  if (!u) return;
  if (u.username === username) throw new AppError('That username is taken.', 'conflict', { username: 'That username is taken. Try another.' });
  throw new AppError('An account with that email already exists.', 'conflict', { email: 'An account with that email already exists.' });
}

/**
 * Anyone can start a new organization; they become its owner (an Admin who can't be removed)
 * and create everyone else's accounts from Team. Optionally starts with the sample plant data.
 */
export async function createOrganization(
  db: Db,
  input: { orgName: string; name: string; email: string; username: string; password: string; sample: boolean },
) {
  const username = input.username.trim().toLowerCase();
  const email = input.email.trim().toLowerCase();
  await assertLoginFree(db, username, email);
  const organizationId = newId('org');
  const userId = newId('usr');
  const passwordHash = await hashPassword(input.password);
  try {
    await db.transaction(async (tx) => {
      await tx.insert(t.organizations).values({ id: organizationId, name: input.orgName.trim() });
      await tx.insert(t.users).values({ id: userId, organizationId, name: input.name.trim(), username, email, passwordHash, role: 'Admin', isOwner: true });
      if (input.sample) await insertSampleContent(tx, organizationId, () => userId);
    });
  } catch (e) {
    if (isUniqueViolation(e)) await assertLoginFree(db, username, email);
    throw e;
  }
  return { userId, name: input.name.trim() };
}

/**
 * Roles, the organization's name and its logo are shared by every production house. Once the
 * organization has houses only an Admin changes them; a house's own team manager doesn't.
 */
function requireOrgTeam(actor: Actor) {
  requirePerm(actor, 'team');
  if (actor.houseId && !isAdmin(actor)) throw new AppError('Only an Admin can change roles or organization details.', 'forbidden');
}

export async function renameOrganization(db: Db, actor: Actor, name: string) {
  requireOrgTeam(actor);
  await db.update(t.organizations).set({ name: name.trim() }).where(eq(t.organizations.id, actor.organizationId));
}

/** Largest logo accepted, as a data: URL. The browser resizes to 256 px first, so real logos are far smaller. */
export const MAX_LOGO_CHARS = 400_000;
const LOGO_RE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/;

/** Set the organization's logo (a data: URL), or remove it with null. */
export async function setOrganizationLogo(db: Db, actor: Actor, logo: string | null) {
  requireOrgTeam(actor);
  if (logo !== null && (logo.length > MAX_LOGO_CHARS || !LOGO_RE.test(logo))) {
    throw new AppError('Use a PNG, JPG or WebP image under 300 KB.', 'invalid');
  }
  await db
    .update(t.organizations)
    .set({ logo, logoUpdatedAt: logo ? new Date() : null })
    .where(eq(t.organizations.id, actor.organizationId));
}

/** Development (or demo mode): swap the materials, recipes, plans and POs of the house being worked in for the sample plant. */
export async function replaceWithSample(db: Db, actor: Actor) {
  if (!sampleDataEnabled()) throw new AppError('Sample data is turned off on this server.', 'forbidden');
  if (!actor.isOwner) throw new AppError('Only the organization owner can replace all data.', 'forbidden');
  await db.transaction(async (tx) => {
    await clearContent(tx, actor.organizationId, actor.houseId);
    await insertSampleContent(tx, actor.organizationId, () => actor.userId, actor.houseId);
  });
}

const GENERIC_LOGIN_ERROR = 'Incorrect username or password.';
const DUMMY_HASH = 'scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA==$' + 'A'.repeat(86) + '==';

/** Check credentials. Same message for unknown user and wrong password. */
export async function authenticate(db: Db, login: string, password: string) {
  const q = login.trim().toLowerCase();
  const [u] = await db
    .select()
    .from(t.users)
    .where(and(eq(t.users.active, true), or(eq(t.users.username, q), eq(sql`lower(${t.users.email})`, q))));
  if (u && (await verifyPassword(password, u.passwordHash))) return u;
  // Spend comparable time so response timing doesn't reveal which usernames exist.
  if (!u) await verifyPassword(password, DUMMY_HASH);
  throw new AppError(GENERIC_LOGIN_ERROR, 'invalid', { pass: GENERIC_LOGIN_ERROR });
}

export async function changeOwnPassword(db: Db, actor: Actor, current: string, next: string) {
  const [u] = await db.select().from(t.users).where(eq(t.users.id, actor.userId));
  if (!u || !(await verifyPassword(current, u.passwordHash))) throw new AppError('Your current password is not right.', 'invalid', { current: 'That is not your current password.' });
  await db.update(t.users).set({ passwordHash: await hashPassword(next) }).where(eq(t.users.id, actor.userId));
  // Sign out the account's other devices.
  await db.delete(t.sessions).where(and(eq(t.sessions.userId, actor.userId), ne(t.sessions.id, actor.sessionId)));
}

// ── Team (Admins manage accounts) ───────────────────────────────────────────

const GONE = 'That person is no longer on the team.';

/**
 * A person the actor may manage. An Admin manages everyone in the organization. Once there are
 * production houses, anyone else with Team & roles manages only the people of the house they are
 * working in, and never an Admin.
 */
async function ownMember(tx: Db | Tx, actor: Actor, userId: string) {
  const [u] = await tx
    .select()
    .from(t.users)
    .where(and(eq(t.users.id, userId), eq(t.users.organizationId, actor.organizationId), eq(t.users.active, true)));
  if (!u) throw new AppError(GONE, 'not_found');
  if (actor.houseId && !isAdmin(actor) && u.id !== actor.userId) {
    if (u.isOwner || (u.role === 'Admin' && !u.customRoleId)) throw new AppError(GONE, 'not_found');
    const [m] = await tx
      .select({ userId: t.productionHouseMembers.userId })
      .from(t.productionHouseMembers)
      .where(and(eq(t.productionHouseMembers.houseId, actor.houseId), eq(t.productionHouseMembers.userId, userId)));
    if (!m) throw new AppError(GONE, 'not_found');
  }
  return u;
}

/** Who issues purchase request numbers is an Admin's decision: nobody else gives that permission or takes it away. */
function assertMayAssignIssue(actor: Actor, before: boolean, after: boolean) {
  if (before !== after && !isAdmin(actor)) throw new AppError('Only an Admin decides who issues purchase request numbers.', 'forbidden');
}

/** Admins work in every production house, so only an Admin can make someone else one. */
function assertMayGiveRole(actor: Actor, role: { role: Role; customRoleId: string | null }) {
  if (actor.houseId && !isAdmin(actor) && role.role === 'Admin' && !role.customRoleId) {
    throw new AppError('Only an Admin can give someone the Admin role.', 'forbidden');
  }
}

/**
 * Turn a role id from the client (a built-in name or a custom role id) into what the users row stores.
 * Custom-role users keep a least-privilege built-in role underneath, used only if the custom role disappears.
 */
async function roleColumns(tx: Db | Tx, actor: Actor, roleId: string): Promise<{ role: Role; customRoleId: string | null; name: string; issue: boolean }> {
  if (isBuiltInRole(roleId)) return { role: roleId, customRoleId: null, name: roleId, issue: PERMS[roleId].issue };
  const [r] = await tx
    .select({ id: t.customRoles.id, name: t.customRoles.name, issue: t.customRoles.canIssue })
    .from(t.customRoles)
    .where(and(eq(t.customRoles.id, roleId), eq(t.customRoles.organizationId, actor.organizationId)));
  if (!r) throw new AppError('That role no longer exists. Pick another.', 'not_found');
  return { role: 'Production', customRoleId: r.id, name: r.name, issue: r.issue };
}

/**
 * Create an account. In an organization with production houses the person starts in the houses an
 * Admin picks (`houseIds`); when someone who isn't an Admin adds them, or no house is picked, they
 * start in the house the creator is working in. Admins aren't added to houses: they work in all of them.
 */
export async function createMember(db: Db, actor: Actor, input: { name: string; username: string; email: string | null; roleId: string; password: string; houseIds?: string[] }) {
  requirePerm(actor, 'team');
  const role = await roleColumns(db, actor, input.roleId);
  assertMayGiveRole(actor, role);
  assertMayAssignIssue(actor, false, role.issue);
  const username = input.username.trim().toLowerCase();
  const email = input.email?.trim().toLowerCase() || null;
  await assertLoginFree(db, username, email);
  const makesAdmin = role.role === 'Admin' && !role.customRoleId;
  let houseIds: string[] = [];
  if (actor.houseId && !makesAdmin) {
    houseIds = isAdmin(actor) && input.houseIds ? [...new Set(input.houseIds)] : [actor.houseId];
    for (const id of houseIds) await ownHouse(db, actor, id);
  }
  const id = newId('usr');
  const passwordHash = await hashPassword(input.password);
  try {
    await db.transaction(async (tx) => {
      await tx.insert(t.users).values({
        id,
        organizationId: actor.organizationId,
        name: input.name.trim(),
        username,
        email,
        passwordHash,
        role: role.role,
        customRoleId: role.customRoleId,
        createdBy: actor.userId,
      });
      if (houseIds.length) await tx.insert(t.productionHouseMembers).values(houseIds.map((houseId) => ({ houseId, userId: id })));
    });
  } catch (e) {
    if (isUniqueViolation(e)) await assertLoginFree(db, username, email);
    throw e;
  }
  return { name: input.name.trim(), username, role: role.name };
}

export async function setMemberRole(db: Db, actor: Actor, userId: string, roleId: string) {
  requirePerm(actor, 'team');
  await db.transaction(async (tx) => {
    const u = await ownMember(tx, actor, userId);
    if (u.isOwner && roleId !== 'Admin') throw new AppError('The organization owner is always an Admin.', 'conflict');
    if (u.id === actor.userId && roleId !== actor.roleId) throw new AppError("You can't change your own role. Ask another Admin.", 'conflict');
    const cols = await roleColumns(tx, actor, roleId);
    assertMayGiveRole(actor, cols);
    // A new role also drops what was set for this person alone, which may be who issues request numbers.
    const [custom] = u.customRoleId ? await tx.select().from(t.customRoles).where(eq(t.customRoles.id, u.customRoleId)) : [];
    assertMayAssignIssue(actor, resolveRole(u.role, custom ?? null, u.permOverrides).perms.issue, cols.issue);
    // Their open sessions pick the new role up on their next request. A new role starts clean:
    // permissions changed for this person under the old role are dropped.
    await tx.update(t.users).set({ role: cols.role, customRoleId: cols.customRoleId, permOverrides: {} }).where(eq(t.users.id, userId));
  });
}

/**
 * Give or take away any permission for one person, on top of their role. `perms` is the full set
 * the person should end up with; only what differs from their role is stored, so later changes to
 * the role still reach them for everything else.
 */
export async function setMemberPerms(db: Db, actor: Actor, userId: string, perms: Perms) {
  requirePerm(actor, 'team');
  return db.transaction(async (tx) => {
    const u = await ownMember(tx, actor, userId);
    if (u.isOwner) throw new AppError('The organization owner always has every permission.', 'conflict');
    if (u.id === actor.userId) throw new AppError("You can't change your own permissions. Ask another Admin.", 'conflict');
    const [custom] = u.customRoleId ? await tx.select().from(t.customRoles).where(eq(t.customRoles.id, u.customRoleId)) : [];
    const base = resolveRole(u.role, custom ?? null).perms;
    assertMayAssignIssue(actor, applyOverrides(base, u.permOverrides).issue, perms.issue);
    const permOverrides = overridesFrom(base, perms);
    await tx.update(t.users).set({ permOverrides }).where(eq(t.users.id, userId));
    return { name: u.name, changed: Object.keys(permOverrides).length };
  });
}

// ── Production houses (Admin / owner set them up and choose who works in each) ─
// Every house is independent: its own materials, warehouse stock, recipes, purchase requests,
// plans and batches. People see and change only the house they are working in.

function requireHouseAdmin(actor: Actor) {
  if (!isAdmin(actor)) throw new AppError('Only an Admin can set up production houses.', 'forbidden');
}

async function ownHouse(tx: Db | Tx, actor: Actor, id: string) {
  const [h] = await tx
    .select()
    .from(t.productionHouses)
    .where(and(eq(t.productionHouses.id, id), eq(t.productionHouses.organizationId, actor.organizationId)));
  if (!h) throw new AppError('That production house no longer exists.', 'not_found');
  return h;
}

async function assertHouseNameFree(tx: Db | Tx, actor: Actor, name: string, exceptId?: string) {
  const [taken] = await tx
    .select({ id: t.productionHouses.id })
    .from(t.productionHouses)
    .where(
      and(
        eq(t.productionHouses.organizationId, actor.organizationId),
        eq(sql`lower(${t.productionHouses.name})`, name.toLowerCase()),
        ...(exceptId ? [ne(t.productionHouses.id, exceptId)] : []),
      ),
    );
  const msg = `There is already a production house called "${name}".`;
  if (taken) throw new AppError(msg, 'conflict', { name: msg });
}

export interface HouseInput {
  name: string;
  memberIds: string[];
  /** Purchase request access per member (user id → 'view' or 'generate'); anyone left out follows their role. */
  requestAccess?: Record<string, RequestAccess>;
}

/**
 * Replace who has access to a house, and what each of them may do with its purchase requests.
 * Everyone must be an active member of the organization.
 */
async function writeHouseMembers(tx: Tx, actor: Actor, houseId: string, userIds: string[], given?: Record<string, RequestAccess>) {
  // When no access settings are sent, the people who stay keep the ones they had.
  const access =
    given ??
    Object.fromEntries(
      (await tx.select().from(t.productionHouseMembers).where(eq(t.productionHouseMembers.houseId, houseId))).filter((m) => m.requestAccess).map((m) => [m.userId, m.requestAccess!]),
    );
  const ids = [...new Set(userIds)];
  if (ids.length) {
    const found = await tx
      .select({ id: t.users.id })
      .from(t.users)
      .where(and(inArray(t.users.id, ids), eq(t.users.organizationId, actor.organizationId), eq(t.users.active, true)));
    if (found.length !== ids.length) throw new AppError('Someone on that list is no longer on the team.', 'not_found');
  }
  await tx.delete(t.productionHouseMembers).where(eq(t.productionHouseMembers.houseId, houseId));
  if (ids.length) await tx.insert(t.productionHouseMembers).values(ids.map((userId) => ({ houseId, userId, requestAccess: access[userId] ?? null })));
}

/** Every table whose rows belong to a production house. */
const HOUSE_TABLES = [t.ingredients, t.products, t.purchaseOrders, t.stockMovements, t.forecasts, t.productionBatches] as const;

/** Move everything of one house (or, from null, everything the organization had before it used houses) to another. */
async function moveHouseContent(tx: Tx, organizationId: string, from: string | null, to: string | null) {
  for (const table of HOUSE_TABLES) {
    await tx
      .update(table)
      .set({ houseId: to })
      .where(and(eq(table.organizationId, organizationId), from ? eq(table.houseId, from) : isNull(table.houseId)));
  }
}

/**
 * Create a house. The organization's first house takes over everything it already had (materials,
 * stock, recipes, requests, plans, batches); every later house starts empty.
 */
export async function createHouse(db: Db, actor: Actor, input: HouseInput) {
  requireHouseAdmin(actor);
  const name = input.name.trim();
  const id = newId('house');
  const first = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${'house:' + actor.organizationId}))`);
    await assertHouseNameFree(tx, actor, name);
    const [{ n }] = await tx.select({ n: count() }).from(t.productionHouses).where(eq(t.productionHouses.organizationId, actor.organizationId));
    await tx.insert(t.productionHouses).values({ id, organizationId: actor.organizationId, name });
    await writeHouseMembers(tx, actor, id, input.memberIds, input.requestAccess);
    if (n === 0) await moveHouseContent(tx, actor.organizationId, null, id);
    return n === 0;
  });
  return { id, name, first };
}

/** Rename a house and set exactly who works in it, and who may view or generate its purchase requests. */
export async function updateHouse(db: Db, actor: Actor, id: string, input: HouseInput) {
  requireHouseAdmin(actor);
  const name = input.name.trim();
  await db.transaction(async (tx) => {
    await ownHouse(tx, actor, id);
    await assertHouseNameFree(tx, actor, name, id);
    await tx.update(t.productionHouses).set({ name }).where(eq(t.productionHouses.id, id));
    await writeHouseMembers(tx, actor, id, input.memberIds, input.requestAccess);
  });
  return { name };
}

/**
 * Delete a house together with everything in it: its materials, stock, recipes, purchase requests,
 * plans and batch records. The exception is the organization's last house: deleting it only goes
 * back to working as one plant, and everything it held is kept.
 */
export async function deleteHouse(db: Db, actor: Actor, id: string) {
  requireHouseAdmin(actor);
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${'house:' + actor.organizationId}))`);
    const h = await ownHouse(tx, actor, id);
    const [{ n }] = await tx.select({ n: count() }).from(t.productionHouses).where(eq(t.productionHouses.organizationId, actor.organizationId));
    const kept = n === 1;
    if (kept) await moveHouseContent(tx, actor.organizationId, h.id, null);
    else await clearContent(tx, actor.organizationId, h.id);
    await tx.delete(t.productionHouses).where(eq(t.productionHouses.id, h.id));
    return { name: h.name, kept };
  });
}

/** Work in another production house on this device. Only houses the person may use. */
export async function switchHouse(db: Db, actor: Actor, houseId: string) {
  const { houses } = await resolveHouse(db, { userId: actor.userId, organizationId: actor.organizationId, admin: isAdmin(actor) });
  const h = houses.find((x) => x.id === houseId);
  if (!h) throw new AppError('That production house no longer exists.', 'not_found');
  await db.update(t.sessions).set({ houseId: h.id }).where(eq(t.sessions.id, actor.sessionId));
  return { name: h.name };
}

// ── Custom roles ────────────────────────────────────────────────────────────

const permColumns = (p: Perms) => ({ canViewStock: p.viewStock, canViewOrders: p.viewOrders, canViewPlan: p.viewPlan, canStock: p.stock, canReceive: p.receive, canRequest: p.request, canIssue: p.issue, canPlan: p.plan, canSetup: p.setup, canTeam: p.team, canCosts: p.costs, canCalc: p.calc });

/** Role names are unique per organization (ignoring case) and can't reuse a built-in name. */
async function assertRoleNameFree(tx: Db | Tx, actor: Actor, name: string, exceptId?: string) {
  const msg = `There is already a role called "${name}".`;
  if (ROLES.some((r) => r.toLowerCase() === name.toLowerCase())) throw new AppError(msg, 'conflict', { name: msg });
  const [taken] = await tx
    .select({ id: t.customRoles.id })
    .from(t.customRoles)
    .where(
      and(
        eq(t.customRoles.organizationId, actor.organizationId),
        eq(sql`lower(${t.customRoles.name})`, name.toLowerCase()),
        ...(exceptId ? [ne(t.customRoles.id, exceptId)] : []),
      ),
    );
  if (taken) throw new AppError(msg, 'conflict', { name: msg });
}

async function ownRole(tx: Db | Tx, actor: Actor, roleId: string) {
  const [r] = await tx
    .select()
    .from(t.customRoles)
    .where(and(eq(t.customRoles.id, roleId), eq(t.customRoles.organizationId, actor.organizationId)));
  if (!r) throw new AppError('That role no longer exists.', 'not_found');
  return r;
}

export async function createRole(db: Db, actor: Actor, input: { name: string; perms: Perms }) {
  requireOrgTeam(actor);
  assertMayAssignIssue(actor, false, input.perms.issue);
  const perms = withImplied(input.perms);
  const name = input.name.trim();
  const id = newId('role');
  await db.transaction(async (tx) => {
    await assertRoleNameFree(tx, actor, name);
    await tx.insert(t.customRoles).values({ id, organizationId: actor.organizationId, name, ...permColumns(perms) });
  });
  return { id, name };
}

export async function updateRole(db: Db, actor: Actor, roleId: string, input: { name: string; perms: Perms }) {
  requireOrgTeam(actor);
  const name = input.name.trim();
  await db.transaction(async (tx) => {
    const before = await ownRole(tx, actor, roleId);
    assertMayAssignIssue(actor, before.canIssue, input.perms.issue);
    await assertRoleNameFree(tx, actor, name, roleId);
    // Don't let someone lock themselves out of this screen.
    if (roleId === actor.roleId && !input.perms.team) {
      throw new AppError('You have this role, so it has to keep Team & roles. Ask another Admin to change it.', 'conflict');
    }
    await tx.update(t.customRoles).set({ name, ...permColumns(withImplied(input.perms)) }).where(eq(t.customRoles.id, roleId));
  });
  return { name };
}

/** Only roles nobody has can be deleted, so no one is left without a role. */
export async function deleteRole(db: Db, actor: Actor, roleId: string) {
  requireOrgTeam(actor);
  return db.transaction(async (tx) => {
    const r = await ownRole(tx, actor, roleId);
    const [{ n }] = await tx
      .select({ n: count() })
      .from(t.users)
      .where(and(eq(t.users.customRoleId, roleId), eq(t.users.active, true)));
    if (n > 0) throw new AppError(`${n === 1 ? '1 person has' : `${n} people have`} the ${r.name} role. Give them another role first.`, 'conflict');
    // Removed accounts may still point at it; they can't sign in, so let go of it.
    await tx.update(t.users).set({ customRoleId: null }).where(eq(t.users.customRoleId, roleId));
    await tx.delete(t.customRoles).where(eq(t.customRoles.id, roleId));
    return { name: r.name };
  });
}

/** Change someone's display name or email. Only the owner edits the owner's details. */
export async function updateMember(db: Db, actor: Actor, userId: string, input: { name: string; email: string | null }) {
  requirePerm(actor, 'team');
  const u = await ownMember(db, actor, userId);
  if (u.isOwner && !actor.isOwner) throw new AppError("Only the owner can change the owner's details.", 'forbidden');
  const name = input.name.trim();
  const email = input.email?.trim().toLowerCase() || null;
  if (email) {
    const [taken] = await db
      .select({ id: t.users.id })
      .from(t.users)
      .where(and(eq(sql`lower(${t.users.email})`, email), ne(t.users.id, userId)));
    if (taken) throw new AppError('An account with that email already exists.', 'conflict', { email: 'An account with that email already exists.' });
  }
  try {
    await db.update(t.users).set({ name, email }).where(eq(t.users.id, userId));
  } catch (e) {
    if (isUniqueViolation(e)) throw new AppError('An account with that email already exists.', 'conflict', { email: 'An account with that email already exists.' });
    throw e;
  }
  return { name };
}

export async function resetMemberPassword(db: Db, actor: Actor, userId: string, password: string) {
  requirePerm(actor, 'team');
  const u = await ownMember(db, actor, userId);
  if (u.isOwner && !actor.isOwner) throw new AppError("Only the owner can reset the owner's password.", 'forbidden');
  await db.update(t.users).set({ passwordHash: await hashPassword(password) }).where(eq(t.users.id, userId));
  if (u.id !== actor.userId) await db.delete(t.sessions).where(eq(t.sessions.userId, userId));
  return { name: u.name };
}

/** Take someone off the team: they can't sign in any more; their history stays. */
export async function removeMember(db: Db, actor: Actor, userId: string) {
  requirePerm(actor, 'team');
  const u = await ownMember(db, actor, userId);
  if (u.isOwner) throw new AppError("The organization owner can't be removed.", 'conflict');
  if (u.id === actor.userId) throw new AppError("You can't remove yourself.", 'conflict');
  // Free the username and email so they can be used again.
  const tomb = `removed.${u.id}`;
  await db.update(t.users).set({ active: false, username: tomb, email: null }).where(eq(t.users.id, userId));
  await db.delete(t.sessions).where(eq(t.sessions.userId, userId));
  return { name: u.name };
}

// ── Stock (Admin, Warehouse) ────────────────────────────────────────────────

/** ± one supplier pack. */
export async function stepStock(db: Db, actor: Actor, id: string, field: StockField, dir: 1 | -1) {
  requirePerm(actor, 'stock');
  await db.transaction(async (tx) => {
    const ing = await lockIngredient(tx, actor, id);
    await writeStock(tx, actor, ing, field, ing[field] + dir * ing.pack, 'adjust');
  });
}

/** Physical count: set the exact quantity. */
export async function setStock(db: Db, actor: Actor, id: string, field: StockField, value: number) {
  requirePerm(actor, 'stock');
  await db.transaction(async (tx) => {
    const ing = await lockIngredient(tx, actor, id);
    await writeStock(tx, actor, ing, field, value, 'count');
  });
}

// ── Materials (Admin) ───────────────────────────────────────────────────────

export interface MaterialInput {
  name: string;
  kind: MaterialKind;
  unit: string;
  packName: string;
  pack: number;
  cost: number;
  par: number;
}

export async function addMaterial(db: Db, actor: Actor, input: MaterialInput) {
  requirePerm(actor, 'setup');
  if (input.pack <= 0) throw new AppError('Pack size must be more than 0.', 'invalid', { pack: 'Must be more than 0.' });
  const [{ max }] = await db
    .select({ max: sql<number>`coalesce(max(${t.ingredients.position}), -1)` })
    .from(t.ingredients)
    .where(and(eq(t.ingredients.organizationId, actor.organizationId), inHouse(t.ingredients.houseId, actor)));
  const id = newId('ing');
  try {
    await db.insert(t.ingredients).values({ id, organizationId: actor.organizationId, houseId: actor.houseId, ...input, name: input.name.trim(), position: Number(max) + 1 });
  } catch (e) {
    if (isUniqueViolation(e)) throw new AppError('A material with that name already exists.', 'conflict', { name: 'Already exists.' });
    throw e;
  }
  return { id };
}

export type MaterialPatch = Partial<MaterialInput>;

export async function updateMaterial(db: Db, actor: Actor, id: string, patch: MaterialPatch) {
  requirePerm(actor, 'setup');
  if (patch.pack != null && patch.pack <= 0) throw new AppError('Pack size must be more than 0.');
  const clean = { ...patch, ...(patch.name != null ? { name: patch.name.trim() } : {}) };
  try {
    const res = await db
      .update(t.ingredients)
      .set({ ...clean, updatedAt: new Date() })
      .where(and(eq(t.ingredients.id, id), eq(t.ingredients.organizationId, actor.organizationId), inHouse(t.ingredients.houseId, actor)))
      .returning({ id: t.ingredients.id });
    if (!res.length) throw new AppError('That material no longer exists.', 'not_found');
  } catch (e) {
    if (isUniqueViolation(e)) throw new AppError(`A material called "${clean.name}" already exists.`, 'conflict');
    throw e;
  }
}

/** Only materials that no recipe or purchase order uses can be deleted. */
export async function deleteMaterial(db: Db, actor: Actor, id: string) {
  requirePerm(actor, 'setup');
  await db.transaction(async (tx) => {
    const ing = await lockIngredient(tx, actor, id);
    const [{ value: inRecipes }] = await tx.select({ value: count() }).from(t.recipeLines).where(eq(t.recipeLines.ingredientId, id));
    if (inRecipes) throw new AppError(`${ing.name} is used in ${inRecipes} recipe${inRecipes === 1 ? '' : 's'}. Remove it there first.`, 'conflict');
    const [{ value: onPos }] = await tx.select({ value: count() }).from(t.poLines).where(eq(t.poLines.ingredientId, id));
    if (onPos) throw new AppError(`${ing.name} appears on purchase requests, so it is kept for the record.`, 'conflict');
    await tx.delete(t.ingredients).where(eq(t.ingredients.id, id));
  });
}

// ── Spreadsheet import (Admin: everything; Warehouse: stock counts only) ────

/** Apply sheet rows; returns what's needed to undo it. Unknown materials are added for Admins only. */
export async function applyImport(db: Db, actor: Actor, rows: ImportRow[], fileName: string): Promise<{ undo: ImportUndo; updated: number; added: number }> {
  requirePerm(actor, 'stock');
  const canSetup = can(actor, 'setup');
  return db.transaction(async (tx) => {
    const current = await tx
      .select()
      .from(t.ingredients)
      .where(and(eq(t.ingredients.organizationId, actor.organizationId), inHouse(t.ingredients.houseId, actor)))
      .for('update');
    const plan = planImport(
      rows,
      current.map((i) => ({ ...i })),
      canSetup,
    );
    if (!plan.changes) throw new AppError('Nothing in that sheet differs from what is already saved.');
    const undo: ImportUndo = { restore: [], remove: [] };

    for (const [id, patch] of plan.patches) {
      const ing = current.find((i) => i.id === id)!;
      const before: ImportUndo['restore'][number]['fields'] = {};
      const master: Partial<Pick<Ingredient, 'cost' | 'pack' | 'par'>> = {};
      for (const k of ['cost', 'pack', 'par'] as const) {
        if (patch[k] == null) continue;
        before[k] = ing[k];
        master[k] = num(patch[k]);
      }
      if (Object.keys(master).length) await tx.update(t.ingredients).set({ ...master, updatedAt: new Date() }).where(eq(t.ingredients.id, id));
      for (const k of ['inHand', 'pipeline'] as const) {
        if (patch[k] == null) continue;
        before[k] = ing[k];
        await writeStock(tx, actor, ing, k, num(patch[k]), 'import', fileName);
      }
      undo.restore.push({ id, fields: before });
    }

    let position = current.reduce((a, i) => Math.max(a, i.position), -1);
    for (const a of plan.adds) {
      const id = newId('ing');
      await tx.insert(t.ingredients).values({
        id,
        organizationId: actor.organizationId,
        houseId: actor.houseId,
        name: a.name,
        unit: a.unit,
        kind: a.kind,
        cost: num(a.cost),
        pack: num(a.pack) || 25,
        packName: a.packName,
        par: num(a.par),
        inHand: 0,
        pipeline: 0,
        position: ++position,
      });
      const row = await lockIngredient(tx, actor, id);
      await writeStock(tx, actor, row, 'inHand', num(a.inHand), 'import', fileName);
      await writeStock(tx, actor, row, 'pipeline', num(a.pipeline), 'import', fileName);
      undo.remove.push(id);
    }
    return { undo, updated: plan.count.update, added: plan.count.add };
  });
}

/** Undo an import: put changed values back and remove materials it added (if nothing uses them yet). */
export async function revertImport(db: Db, actor: Actor, undo: ImportUndo) {
  requirePerm(actor, 'stock');
  const canSetup = can(actor, 'setup');
  await db.transaction(async (tx) => {
    for (const r of undo.restore) {
      const ing = await lockIngredient(tx, actor, r.id);
      const master: Partial<Pick<Ingredient, 'cost' | 'pack' | 'par'>> = {};
      for (const k of ['cost', 'pack', 'par'] as const) {
        if (r.fields[k] == null) continue;
        if (!canSetup) throw new AppError(`The ${actor.role} role can't change costs, pack sizes or par levels.`, 'forbidden');
        master[k] = r.fields[k];
      }
      if (master.pack != null && master.pack <= 0) throw new AppError('Pack size must be more than 0.');
      if (Object.keys(master).length) await tx.update(t.ingredients).set(master).where(eq(t.ingredients.id, r.id));
      for (const k of ['inHand', 'pipeline'] as const) {
        if (r.fields[k] != null) await writeStock(tx, actor, ing, k, r.fields[k]!, 'import', 'undo');
      }
    }
    if (undo.remove.length) {
      if (!canSetup) throw new AppError(`The ${actor.role} role can't remove materials.`, 'forbidden');
      const owned = await tx
        .select({ id: t.ingredients.id })
        .from(t.ingredients)
        .where(and(inArray(t.ingredients.id, undo.remove), eq(t.ingredients.organizationId, actor.organizationId), inHouse(t.ingredients.houseId, actor)));
      const ids = owned.map((r) => r.id);
      if (!ids.length) return;
      const [inRecipe] = await tx.select({ id: t.recipeLines.ingredientId }).from(t.recipeLines).where(inArray(t.recipeLines.ingredientId, ids)).limit(1);
      const [onPo] = await tx.select({ id: t.poLines.ingredientId }).from(t.poLines).where(inArray(t.poLines.ingredientId, ids)).limit(1);
      if (inRecipe || onPo) throw new AppError("A material from that import is already used in a recipe or purchase request, so the import can't be undone.", 'conflict');
      await tx.delete(t.ingredients).where(inArray(t.ingredients.id, ids));
    }
  });
}

// ── Products & recipes (Admin) ──────────────────────────────────────────────

export async function addProduct(db: Db, actor: Actor, input: { name: string; batchKg: number; upb: number; upc: number; unitG?: number | null }) {
  requirePerm(actor, 'setup');
  requireAdmin(actor);
  if (input.batchKg <= 0) throw new AppError('Batch size must be more than 0 kg.', 'invalid', { batchKg: 'Must be more than 0.' });
  const [{ max }] = await db
    .select({ max: sql<number>`coalesce(max(${t.products.position}), -1)` })
    .from(t.products)
    .where(and(eq(t.products.organizationId, actor.organizationId), inHouse(t.products.houseId, actor)));
  const id = newId('prd');
  try {
    await db.insert(t.products).values({
      id,
      organizationId: actor.organizationId,
      houseId: actor.houseId,
      name: input.name.trim(),
      batchKg: round(input.batchKg),
      unitsPerBatch: input.upb,
      unitsPerCase: Math.max(1, input.upc),
      unitWeightG: input.unitG && input.unitG > 0 ? round(input.unitG) : null,
      position: Number(max) + 1,
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw new AppError('A product with that name already exists.', 'conflict', { name: 'Already exists.' });
    throw e;
  }
  return { id };
}

export async function renameProduct(db: Db, actor: Actor, id: string, name: string) {
  requirePerm(actor, 'setup');
  await ownProduct(db, actor, id);
  try {
    await db.update(t.products).set({ name: name.trim() }).where(eq(t.products.id, id));
  } catch (e) {
    if (isUniqueViolation(e)) throw new AppError(`A product called "${name.trim()}" already exists.`, 'conflict');
    throw e;
  }
}

/** Deletes the product with its recipe, plans and run history. */
export async function deleteProduct(db: Db, actor: Actor, id: string) {
  requirePerm(actor, 'setup');
  requireAdmin(actor);
  const p = await ownProduct(db, actor, id);
  await db.delete(t.products).where(eq(t.products.id, p.id));
  return { name: p.name };
}

export async function addRecipeLine(db: Db, actor: Actor, productId: string, ingredientId: string, qty: number) {
  requirePerm(actor, 'setup');
  requireAdmin(actor);
  await db.transaction(async (tx) => {
    await ownProduct(tx, actor, productId);
    await lockIngredient(tx, actor, ingredientId);
    const [{ max }] = await tx
      .select({ max: sql<number>`coalesce(max(${t.recipeLines.position}), -1)` })
      .from(t.recipeLines)
      .where(eq(t.recipeLines.productId, productId));
    try {
      await tx.insert(t.recipeLines).values({ productId, ingredientId, qtyPerBatch: round(qty), position: Number(max) + 1 });
    } catch (e) {
      if (isUniqueViolation(e)) throw new AppError('That material is already in this recipe.', 'conflict');
      throw e;
    }
  });
}

export async function removeRecipeLine(db: Db, actor: Actor, productId: string, ingredientId: string) {
  requirePerm(actor, 'setup');
  requireAdmin(actor);
  await ownProduct(db, actor, productId);
  await db.delete(t.recipeLines).where(and(eq(t.recipeLines.productId, productId), eq(t.recipeLines.ingredientId, ingredientId)));
}

export async function setRecipeQty(db: Db, actor: Actor, productId: string, ingredientId: string, qty: number) {
  requirePerm(actor, 'setup');
  requireAdmin(actor);
  await ownProduct(db, actor, productId);
  const res = await db
    .update(t.recipeLines)
    .set({ qtyPerBatch: round(qty) })
    .where(and(eq(t.recipeLines.productId, productId), eq(t.recipeLines.ingredientId, ingredientId)))
    .returning({ id: t.recipeLines.productId });
  if (!res.length) throw new AppError('That recipe line no longer exists.', 'not_found');
}

export async function setProductCounts(db: Db, actor: Actor, productId: string, field: 'upb' | 'upc', value: number) {
  requirePerm(actor, 'setup');
  requireAdmin(actor);
  const res = await db
    .update(t.products)
    .set(field === 'upb' ? { unitsPerBatch: value } : { unitsPerCase: value })
    .where(and(eq(t.products.id, productId), eq(t.products.organizationId, actor.organizationId), inHouse(t.products.houseId, actor)))
    .returning({ id: t.products.id });
  if (!res.length) throw new AppError('That product no longer exists.', 'not_found');
}

/** Grams per unit, entered on its own: it doesn't change units per batch or batch size. */
export async function setUnitWeight(db: Db, actor: Actor, productId: string, grams: number | null) {
  requirePerm(actor, 'setup');
  requireAdmin(actor);
  const res = await db
    .update(t.products)
    .set({ unitWeightG: grams && grams > 0 ? round(grams) : null })
    .where(and(eq(t.products.id, productId), eq(t.products.organizationId, actor.organizationId), inHouse(t.products.houseId, actor)))
    .returning({ id: t.products.id });
  if (!res.length) throw new AppError('That product no longer exists.', 'not_found');
}

/** New batch weight; every mix line (not packaging) scales so the recipe percentages stay the same. */
export async function setBatchKg(db: Db, actor: Actor, productId: string, kg: number) {
  requirePerm(actor, 'setup');
  requireAdmin(actor);
  if (kg <= 0) throw new AppError('Batch size must be more than 0 kg.');
  await db.transaction(async (tx) => {
    const p = await ownProduct(tx, actor, productId, true);
    const k = p.batchKg > 0 ? kg / p.batchKg : 1;
    await tx.update(t.products).set({ batchKg: round(kg) }).where(eq(t.products.id, productId));
    if (Math.abs(k - 1) < EPS) return;
    const mixIds = tx
      .select({ id: t.ingredients.id })
      .from(t.ingredients)
      .where(and(eq(t.ingredients.organizationId, actor.organizationId), sql`${t.ingredients.kind} <> 'packaging'`));
    await tx
      .update(t.recipeLines)
      .set({ qtyPerBatch: sql`round(${t.recipeLines.qtyPerBatch} * ${k}::numeric, 3)` })
      .where(and(eq(t.recipeLines.productId, productId), inArray(t.recipeLines.ingredientId, mixIds)));
  });
}

// ── Production (Admin, Production) ──────────────────────────────────────────

async function ownForecast(tx: Db | Tx, actor: Actor, id: string, lock = false) {
  const q = tx
    .select()
    .from(t.forecasts)
    .where(and(eq(t.forecasts.id, id), eq(t.forecasts.organizationId, actor.organizationId), inHouse(t.forecasts.houseId, actor)));
  const [f] = lock ? await q.for('update') : await q;
  return f;
}

export async function addForecast(db: Db, actor: Actor, input: { productId: string; batches: number; date: string; customUnits?: number | null }) {
  requirePerm(actor, 'plan');
  const p = await ownProduct(db, actor, input.productId);
  if (input.customUnits && !(p.unitsPerBatch > 0)) throw new AppError(`Set units per batch for ${p.name} in Setup before planning a custom quantity.`, 'conflict');
  const id = newId('fc');
  await db.insert(t.forecasts).values({
    id,
    organizationId: actor.organizationId,
    productId: input.productId,
    houseId: actor.houseId,
    batches: input.batches,
    customUnits: input.customUnits || null,
    targetDate: input.date,
    createdBy: actor.userId,
  });
  return { id };
}

export async function removeForecast(db: Db, actor: Actor, id: string) {
  requirePerm(actor, 'plan');
  const res = await db
    .update(t.forecasts)
    .set({ deletedAt: new Date() })
    .where(and(eq(t.forecasts.id, id), eq(t.forecasts.organizationId, actor.organizationId), inHouse(t.forecasts.houseId, actor), isNull(t.forecasts.deletedAt)))
    .returning({ id: t.forecasts.id });
  if (!res.length) throw new AppError('That plan was already removed.', 'conflict');
}

export async function restoreForecast(db: Db, actor: Actor, id: string) {
  requirePerm(actor, 'plan');
  await db
    .update(t.forecasts)
    .set({ deletedAt: null })
    .where(and(eq(t.forecasts.id, id), eq(t.forecasts.organizationId, actor.organizationId), inHouse(t.forecasts.houseId, actor)));
}

export interface BatchInput {
  batchNo: string;
  /** YYYY-MM-DD the batch was made. */
  date: string;
  /** Full cases packed. */
  cases: number;
  /** Units left over that didn't fill a case. */
  looseUnits: number;
  notes?: string;
}

function checkBatchDate(input: BatchInput) {
  if (input.date > plantToday()) throw new AppError("The production date can't be in the future.", 'invalid', { date: "Can't be in the future." });
}

/** Units and kg produced from cases + loose units, using the recipe figures the batch was made with. */
function batchOutput(input: BatchInput, spec: { plannedUnits: number; upc: number; unitG: number }) {
  if (!(spec.unitG > 0)) throw new AppError('Set the unit weight (or units per batch) for this product in Setup first.', 'conflict');
  const units = totalUnits(input.cases, input.looseUnits, spec.upc);
  if (!(units > 0)) throw new AppError('Enter the cases or units actually produced.', 'invalid', { cases: 'Enter what was produced.' });
  return { units, cases: input.cases, actualKg: producedKg(units, spec.unitG) };
}

async function assertBatchNoFree(tx: Db | Tx, actor: Actor, batchNo: string, exceptId?: string) {
  const [dupe] = await tx
    .select({ id: t.productionBatches.id })
    .from(t.productionBatches)
    .where(
      and(
        eq(t.productionBatches.organizationId, actor.organizationId),
        inHouse(t.productionBatches.houseId, actor),
        eq(t.productionBatches.batchNo, batchNo),
        ...(exceptId ? [ne(t.productionBatches.id, exceptId)] : []),
      ),
    );
  if (dupe) throw new AppError(`Batch number ${batchNo} is already used.`, 'conflict', { batchNo: 'Already used — each batch needs its own number.' });
}

/**
 * Record one batch made (Production / Admin): its own batch number and date, what came out
 * (kg, units, cases), deduct the recipe from in-hand stock, fix its material cost,
 * and count the linked plan down by one.
 *
 * A regular batch uses the recipe as set up. A custom batch (`customUnits`) scales it to that many
 * units: ingredients pro rata, packaging rounded up to whole pieces; the planned kg / units the
 * batch is measured against for wastage scale the same way.
 */
export async function logBatch(db: Db, actor: Actor, input: BatchInput & { productId: string; forecastId?: string | null; customUnits?: number | null }) {
  requirePerm(actor, 'plan');
  checkBatchDate(input);
  const batchNo = normBatchNo(input.batchNo);
  try {
    return await db.transaction(async (tx) => {
      const p = await ownProduct(tx, actor, input.productId);
      if (input.customUnits && !(p.unitsPerBatch > 0)) throw new AppError(`Set units per batch for ${p.name} in Setup before making a custom quantity.`, 'conflict');
      const factor = batchFactor(input.customUnits, p.unitsPerBatch);
      const plannedUnits = factor === 1 ? p.unitsPerBatch : input.customUnits!;
      const unitG = unitWeightG(p.batchKg, p.unitsPerBatch, p.unitWeightG ?? 0);
      const out = batchOutput(input, { plannedUnits, upc: p.unitsPerCase, unitG });
      await assertBatchNoFree(tx, actor, batchNo);
      if (input.forecastId) {
        const f = await ownForecast(tx, actor, input.forecastId, true);
        if (!f || f.deletedAt || f.batches <= 0) throw new AppError('That plan has no batches left to run.', 'conflict');
        if (f.productId !== p.id) throw new AppError("That plan is for a different product.");
        await tx.update(t.forecasts).set({ batches: f.batches - 1 }).where(eq(t.forecasts.id, f.id));
      }
      const batchId = newId('bat');
      const used: { batchId: string; ingredientId: string; qty: number }[] = [];
      const lines = await tx.select().from(t.recipeLines).where(eq(t.recipeLines.productId, p.id));
      if (!lines.length) throw new AppError(`${p.name} has no recipe yet, so there's nothing to deduct. Add its recipe in Setup first.`, 'conflict');
      let materialCost = 0;
      for (const l of lines) {
        const ing = await lockIngredient(tx, actor, l.ingredientId);
        const use = scaledQty(l.qtyPerBatch, ing.kind, factor);
        materialCost += use * ing.cost;
        if (ing.kind === 'utility') continue;
        if (ing.inHand + EPS < use)
          throw new AppError(`Only ${qu(ing.inHand, ing.unit)} of ${ing.name} in hand — receive stock first.`, 'conflict');
        const before = ing.inHand;
        await writeStock(tx, actor, ing, 'inHand', ing.inHand - use, 'production_run', batchNo);
        // Exactly what left in-hand, so deleting the batch can put the same amount back.
        const taken = round(before - ing.inHand);
        if (taken > 0) used.push({ batchId, ingredientId: ing.id, qty: taken });
      }
      await tx.insert(t.productionBatches).values({
        id: batchId,
        houseId: actor.houseId,
        organizationId: actor.organizationId,
        batchNo,
        producedOn: input.date,
        productId: p.id,
        forecastId: input.forecastId ?? null,
        plannedKg: Math.round(p.batchKg * factor * 1000) / 1000,
        plannedUnits,
        unitsPerCase: p.unitsPerCase,
        unitWeightG: round(unitG),
        ...out,
        materialCost: Math.round(materialCost * 100) / 100,
        notes: input.notes?.trim() || null,
        createdBy: actor.userId,
      });
      if (used.length) await tx.insert(t.productionBatchMaterials).values(used);
      return { batchNo, product: p.name };
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw new AppError(`Batch number ${batchNo} is already used.`, 'conflict', { batchNo: 'Already used — each batch needs its own number.' });
    throw e;
  }
}

/** Correct a batch record (number, date, cases, loose units, notes). Stock isn't touched. */
export async function updateBatch(db: Db, actor: Actor, id: string, input: BatchInput) {
  requirePerm(actor, 'plan');
  checkBatchDate(input);
  const batchNo = normBatchNo(input.batchNo);
  try {
    return await db.transaction(async (tx) => {
      const [b] = await tx
        .select()
        .from(t.productionBatches)
        .where(and(eq(t.productionBatches.id, id), eq(t.productionBatches.organizationId, actor.organizationId), inHouse(t.productionBatches.houseId, actor)))
        .for('update');
      if (!b) throw new AppError('That batch no longer exists.', 'not_found');
      await assertBatchNoFree(tx, actor, batchNo, id);
      // Very old records didn't keep the recipe's units; fall back to the product's current figures.
      const spec =
        b.plannedUnits && b.unitsPerCase && b.unitWeightG
          ? { plannedUnits: b.plannedUnits, upc: b.unitsPerCase, unitG: b.unitWeightG }
          : await ownProduct(tx, actor, b.productId).then((p) => ({
              plannedUnits: b.plannedUnits || p.unitsPerBatch,
              upc: b.unitsPerCase || p.unitsPerCase,
              unitG: unitWeightG(p.batchKg, p.unitsPerBatch, p.unitWeightG ?? 0),
            }));
      const out = batchOutput(input, spec);
      await tx
        .update(t.productionBatches)
        .set({ batchNo, producedOn: input.date, ...out, plannedUnits: spec.plannedUnits, unitsPerCase: spec.upc, unitWeightG: round(spec.unitG), notes: input.notes?.trim() || null, updatedAt: new Date() })
        .where(eq(t.productionBatches.id, id));
      return { batchNo };
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw new AppError(`Batch number ${batchNo} is already used.`, 'conflict', { batchNo: 'Already used — each batch needs its own number.' });
    throw e;
  }
}

/** One material put back into in-hand stock when a batch was deleted. */
export interface BatchReturn {
  name: string;
  unit: string;
  qty: number;
}

/**
 * Delete a batch record (Admin only) and reverse it: every material the batch took out of in-hand
 * stock goes back in, recorded in the stock history as "batch_deleted" against the batch number.
 * Returns what was put back so the person is told. Batches that never deducted stock (sample or
 * very old records) return nothing. Plans are left as they are.
 */
export async function deleteBatch(db: Db, actor: Actor, id: string): Promise<{ batchNo: string; returned: BatchReturn[] }> {
  if (!isAdminRole(actor.roleId)) throw new AppError('Only an Admin can delete a batch record.', 'forbidden');
  requireHouse(actor);
  return db.transaction(async (tx) => {
    const [b] = await tx
      .select({ id: t.productionBatches.id, batchNo: t.productionBatches.batchNo })
      .from(t.productionBatches)
      .where(and(eq(t.productionBatches.id, id), eq(t.productionBatches.organizationId, actor.organizationId), inHouse(t.productionBatches.houseId, actor)))
      .for('update');
    if (!b) throw new AppError('That batch no longer exists.', 'not_found');
    const used = await tx.select().from(t.productionBatchMaterials).where(eq(t.productionBatchMaterials.batchId, b.id));
    const returned: BatchReturn[] = [];
    for (const u of used) {
      const ing = await lockIngredient(tx, actor, u.ingredientId);
      await writeStock(tx, actor, ing, 'inHand', ing.inHand + u.qty, 'batch_deleted', b.batchNo);
      returned.push({ name: ing.name, unit: ing.unit, qty: u.qty });
    }
    await tx.delete(t.productionBatches).where(eq(t.productionBatches.id, b.id));
    return { batchNo: b.batchNo, returned: returned.sort((x, y) => x.name.localeCompare(y.name)) };
  });
}

// ── Purchase requests (Admin/Warehouse raise and receive; only Admin deletes) ─
// Stored as purchase orders. Raising one adds its quantities to pipeline. An Admin, or whoever an
// Admin assigned, issues its number; from then on each item is received in as many deliveries as it
// takes (each with its GRN number), moving from pipeline into in-hand, until it is fully received
// or its balance is force closed.

export interface PoLineInput {
  ingredientId: string;
  /** Whole supplier packs; the quantity is always packs × the material's pack size. */
  packs: number;
}

/**
 * Raise a purchase order with any materials and pack counts the user chose, suggested or not.
 * Quantities and costs come from each material's saved pack size, never from the client.
 * `number` is the request number to issue (the next one in sequence when left out), only for people
 * who may issue numbers. For everyone else the request waits for its number.
 */
export async function createPO(db: Db, actor: Actor, input: PoLineInput[], number?: string | null): Promise<{ id: string; lines: number; pending: boolean }> {
  requirePerm(actor, 'request');
  // People who issue numbers give theirs one straight away; everyone else's waits for them.
  const issues = can(actor, 'issue');
  if (number) requirePerm(actor, 'issue');
  const packsById = new Map<string, number>();
  for (const l of input) {
    if (!Number.isInteger(l.packs) || l.packs < 1) throw new AppError('Request at least one whole pack per item.');
    packsById.set(l.ingredientId, (packsById.get(l.ingredientId) ?? 0) + l.packs);
  }
  if (!packsById.size) throw new AppError('Add at least one material to the request.');

  for (let attempt = 0; ; attempt++) {
    try {
      return await db.transaction(async (tx) => {
        await lockRequestNumbers(tx, actor);
        let code: string | null = null;
        if (number) code = await freeRequestNo(tx, actor, number);
        else if (issues) code = buildModel(await loadData(tx as unknown as Db, actor, { show: 'self' })).nextPoId;
        const id = newId('po');
        const rows: { ing: Ingredient; packs: number; qty: number }[] = [];
        for (const [ingredientId, packs] of packsById) {
          const ing = await lockIngredient(tx, actor, ingredientId);
          if (ing.kind === 'utility') throw new AppError(`${ing.name} is a utility and isn't requested.`);
          rows.push({ ing, packs, qty: round(packs * ing.pack) });
        }
        await tx.insert(t.purchaseOrders).values({ id, organizationId: actor.organizationId, houseId: actor.houseId, code, status: 'Open', placedOn: plantToday(), createdBy: actor.userId, ...(code ? { issuedBy: actor.userId, issuedOn: plantToday() } : {}) });
        await tx.insert(t.poLines).values(rows.map((r, position) => ({ poId: id, ingredientId: r.ing.id, packs: r.packs, qty: r.qty, position })));
        for (const r of rows) await writeStock(tx, actor, r.ing, 'pipeline', r.ing.pipeline + r.qty, 'po_created', code ?? id);
        if (code) await rememberRequestNo(tx, actor, code);
        return { id: code ?? id, lines: rows.length, pending: !code };
      });
    } catch (e) {
      if (attempt < 2 && isUniqueViolation(e)) continue;
      throw e;
    }
  }
}

const lockRequestNumbers = (tx: Tx, actor: Actor) => tx.execute(sql`select pg_advisory_xact_lock(hashtext(${'po:' + actor.organizationId}))`);

/** Remember a number so it's never suggested again, even if its request is deleted. */
async function rememberRequestNo(tx: Tx, actor: Actor, code: string) {
  await tx
    .update(t.organizations)
    .set({ lastRequestNo: sql`greatest(${t.organizations.lastRequestNo}, ${requestSeq(code)})` })
    .where(eq(t.organizations.id, actor.organizationId));
}

/** Tidy a typed request number and check nobody in the organization used it before, deleted requests included. */
async function freeRequestNo(tx: Tx, actor: Actor, typed: string) {
  const code = typed.trim().toUpperCase();
  if (!REQUEST_NO_RE.test(code)) throw new AppError('Use letters, numbers, spaces and - / . for the request number (up to 40).', 'invalid', { number: 'Use letters, numbers and - / .' });
  const [taken] = await tx
    .select({ id: t.purchaseOrders.id })
    .from(t.purchaseOrders)
    .where(and(eq(t.purchaseOrders.code, code), eq(t.purchaseOrders.organizationId, actor.organizationId)));
  const [used] = await tx
    .select({ id: t.stockMovements.id })
    .from(t.stockMovements)
    .where(and(eq(t.stockMovements.ref, code), eq(t.stockMovements.reason, 'po_created'), eq(t.stockMovements.organizationId, actor.organizationId)))
    .limit(1);
  if (taken || used) throw new AppError(`${code} is already used. Enter another number.`, 'conflict', { number: 'Already used.' });
  return code;
}

/** Give a request its number. Only an Admin, or someone an Admin assigned, does this; a number is never changed afterwards. */
export async function issueRequestNo(db: Db, actor: Actor, id: string, number: string) {
  requirePerm(actor, 'issue');
  return db.transaction(async (tx) => {
    await lockRequestNumbers(tx, actor);
    const po = await lockRequest(tx, actor, id);
    if (po.code) throw new AppError(`This request already has a number: ${po.code}.`, 'conflict');
    const code = await freeRequestNo(tx, actor, number);
    await tx.update(t.purchaseOrders).set({ code, issuedBy: actor.userId, issuedOn: plantToday() }).where(eq(t.purchaseOrders.id, po.id));
    // The stock history carried the request's own id until now.
    await tx
      .update(t.stockMovements)
      .set({ ref: code })
      .where(and(eq(t.stockMovements.ref, po.id), eq(t.stockMovements.organizationId, actor.organizationId)));
    await rememberRequestNo(tx, actor, code);
    return { id: code };
  });
}

/**
 * Raw material ordering starts from a projection: how many kg of each recipe has to be produced.
 * It is saved per product (so per production house) and shared by everyone who sees purchase
 * requests there; only people who may generate requests change it.
 */
export async function setProjection(db: Db, actor: Actor, productId: string, kg: number) {
  requirePerm(actor, 'request');
  if (!(kg >= 0) || !Number.isFinite(kg)) throw new AppError('Enter the kg to produce (0 or more).');
  const res = await db
    .update(t.products)
    .set({ projectionKg: round(kg) })
    .where(and(eq(t.products.id, productId), eq(t.products.organizationId, actor.organizationId), inHouse(t.products.houseId, actor)))
    .returning({ id: t.products.id });
  if (!res.length) throw new AppError('That product no longer exists.', 'not_found');
}

/** Start the projection over: every recipe of this production house back to 0 kg. */
export async function clearProjection(db: Db, actor: Actor) {
  requirePerm(actor, 'request');
  await db
    .update(t.products)
    .set({ projectionKg: 0 })
    .where(and(eq(t.products.organizationId, actor.organizationId), inHouse(t.products.houseId, actor)));
}

/**
 * Raise a PO straight from the current suggestions (deficit vs plans or par, rounded up to
 * whole packs), leaving out the given materials.
 */
export async function generatePO(db: Db, actor: Actor, excluded: string[]) {
  requirePerm(actor, 'request');
  const m = buildModel(await loadData(db, actor, { show: 'self' }));
  const lines = m.suggestions.filter((s) => !excluded.includes(s.i.id));
  if (!lines.length) throw new AppError('Nothing to request — stock covers every plan and par level.', 'conflict');
  return createPO(
    db,
    actor,
    lines.map((s) => ({ ingredientId: s.i.id, packs: s.packs })),
  );
}

/** A request of the house being worked in, by its number or by its own id (what the app uses while it has none). */
async function lockRequest(tx: Tx, actor: Actor, ref: string) {
  const [po] = await tx
    .select()
    .from(t.purchaseOrders)
    .where(and(or(eq(t.purchaseOrders.code, ref), eq(t.purchaseOrders.id, ref)), eq(t.purchaseOrders.organizationId, actor.organizationId), inHouse(t.purchaseOrders.houseId, actor)))
    .for('update');
  if (!po) throw new AppError('That purchase request no longer exists.', 'not_found');
  return po;
}

/** An open request that has its number, so it can be received or force closed. */
async function lockOpenRequest(tx: Tx, actor: Actor, ref: string) {
  const po = await lockRequest(tx, actor, ref);
  if (!po.code) throw new AppError("This request doesn't have a number yet. Its number has to be issued first.", 'conflict');
  if (po.status !== 'Open') throw new AppError(`${po.code} is already closed.`, 'conflict');
  return { ...po, code: po.code };
}

type Line = typeof t.poLines.$inferSelect;
const balanceOf = (l: Line) => (l.done ? 0 : Math.max(0, round(l.qty - (l.receivedQty ?? 0))));
const isLine = (l: Line) => and(eq(t.poLines.poId, l.poId), eq(t.poLines.ingredientId, l.ingredientId));

export interface Delivery {
  /** Goods received note number: asked for on every delivery. */
  grn: string;
  /** The day it arrived; today when left out. */
  date?: string | null;
  note?: string | null;
}

/** Check a delivery's GRN number and date before anything is written. */
function checkDelivery(d: Delivery): { grn: string; date: string; note: string | null } {
  const grn = d.grn.trim();
  if (!grn) throw new AppError('Enter the GRN number.', 'invalid', { grn: 'Enter the GRN number.' });
  const date = d.date || plantToday();
  if (date > plantToday()) throw new AppError("The received date can't be in the future.", 'invalid', { date: "Can't be in the future." });
  return { grn, date, note: d.note?.trim() || null };
}

function assertNotBefore(po: { code: string; placedOn: string }, date: string) {
  if (date < po.placedOn) throw new AppError(`${po.code} was requested on ${po.placedOn}; it can't be received before that.`, 'invalid', { date: "Can't be before the request date." });
}

/**
 * Record one delivery of an item: what arrived goes into in-hand and the same amount comes off
 * pipeline (never more than the item's balance, so extra doesn't eat into other requests). The
 * item is done once everything requested has arrived; until then its balance can still be received.
 */
async function receiveLine(tx: Tx, actor: Actor, code: string, line: Line, qty: number, d: ReturnType<typeof checkDelivery>) {
  const ing = await lockIngredient(tx, actor, line.ingredientId);
  const got = round(qty);
  const balance = balanceOf(line);
  await writeStock(tx, actor, ing, 'inHand', ing.inHand + got, 'po_received', code);
  await writeStock(tx, actor, ing, 'pipeline', ing.pipeline - Math.min(got, balance), 'po_received', code);
  await tx.insert(t.poReceipts).values({ id: newId('rcp'), poId: line.poId, ingredientId: line.ingredientId, qty: got, grnNo: d.grn, receivedOn: d.date, receivedBy: actor.userId, note: d.note });
  await tx
    .update(t.poLines)
    .set({ receivedQty: round((line.receivedQty ?? 0) + got), done: got >= balance - EPS, receivedOn: d.date, receivedBy: actor.userId, receiveNote: d.note })
    .where(isLine(line));
  return { balance: Math.max(0, round(balance - got)) };
}

/** Once nothing more is expected on any item, the request closes. */
async function closeIfDone(tx: Tx, actor: Actor, poId: string) {
  const lines = await tx.select({ done: t.poLines.done }).from(t.poLines).where(eq(t.poLines.poId, poId));
  const done = lines.every((l) => l.done);
  if (done) await tx.update(t.purchaseOrders).set({ status: 'Received', receivedOn: plantToday(), receivedBy: actor.userId }).where(eq(t.purchaseOrders.id, poId));
  return done;
}

async function requestLine(tx: Tx, poId: string, ingredientId: string) {
  const [line] = await tx
    .select()
    .from(t.poLines)
    .where(and(eq(t.poLines.poId, poId), eq(t.poLines.ingredientId, ingredientId)));
  if (!line) throw new AppError('That item is not on this purchase request.', 'not_found');
  return line;
}

/**
 * Receive one delivery of one item: `qty` is what arrived this time. Less than the balance leaves
 * the rest open for the next delivery, as often as needed; the request closes when its last item
 * is fully received or force closed.
 */
export async function receivePOLine(db: Db, actor: Actor, code: string, ingredientId: string, qty: number, delivery: Delivery) {
  requirePerm(actor, 'receive');
  if (!Number.isFinite(qty) || round(qty) <= 0) throw new AppError('Enter the quantity that arrived (more than 0).', 'invalid', { qty: 'Enter more than 0.' });
  const d = checkDelivery(delivery);
  return db.transaction(async (tx) => {
    const po = await lockOpenRequest(tx, actor, code);
    assertNotBefore(po, d.date);
    const line = await requestLine(tx, po.id, ingredientId);
    if (line.done) throw new AppError('Nothing more is expected for that item.', 'conflict');
    const { balance } = await receiveLine(tx, actor, po.code, line, qty, d);
    return { closed: await closeIfDone(tx, actor, po.id), balance };
  });
}

/** Receive the full balance of every item still to arrive, all on one GRN, and close the request. */
export async function receivePO(db: Db, actor: Actor, code: string, delivery: Delivery) {
  requirePerm(actor, 'receive');
  const d = checkDelivery(delivery);
  await db.transaction(async (tx) => {
    const po = await lockOpenRequest(tx, actor, code);
    assertNotBefore(po, d.date);
    const lines = await tx.select().from(t.poLines).where(eq(t.poLines.poId, po.id));
    for (const l of lines) if (!l.done) await receiveLine(tx, actor, po.code, l, balanceOf(l), d);
    await closeIfDone(tx, actor, po.id);
  });
}

/**
 * Force close an item, or with no item every one still open: the balance is not coming, so it comes
 * off pipeline. What was already received stays in in-hand stock and on the record.
 */
export async function forceClosePO(db: Db, actor: Actor, code: string, ingredientId: string | null, note: string | null) {
  requirePerm(actor, 'receive');
  return db.transaction(async (tx) => {
    const po = await lockOpenRequest(tx, actor, code);
    const lines = ingredientId ? [await requestLine(tx, po.id, ingredientId)] : (await tx.select().from(t.poLines).where(eq(t.poLines.poId, po.id))).filter((l) => !l.done);
    if (lines.some((l) => l.done)) throw new AppError('That item is already closed.', 'conflict');
    for (const l of lines) {
      const ing = await lockIngredient(tx, actor, l.ingredientId);
      await writeStock(tx, actor, ing, 'pipeline', ing.pipeline - balanceOf(l), 'adjust', po.code);
      await tx
        .update(t.poLines)
        .set({ done: true, forceClosedOn: plantToday(), forceClosedBy: actor.userId, forceCloseNote: note?.trim() || null })
        .where(isLine(l));
    }
    return { closed: await closeIfDone(tx, actor, po.id) };
  });
}

/**
 * Delete a purchase request (Admin only). An open one is cancelled: quantities still to arrive come
 * off pipeline. A closed one only leaves the history. What was already received stays in in-hand
 * stock, because it did arrive. Its number is never handed out again.
 */
export async function deletePO(db: Db, actor: Actor, code: string) {
  if (!isAdminRole(actor.roleId)) throw new AppError('Only an Admin can delete a purchase request.', 'forbidden');
  requireHouse(actor);
  await db.transaction(async (tx) => {
    const po = await lockRequest(tx, actor, code);
    if (po.status === 'Open') {
      const lines = await tx.select().from(t.poLines).where(eq(t.poLines.poId, po.id));
      for (const l of lines) {
        if (l.done) continue;
        const ing = await lockIngredient(tx, actor, l.ingredientId);
        await writeStock(tx, actor, ing, 'pipeline', ing.pipeline - balanceOf(l), 'adjust', po.code ?? po.id);
      }
    }
    await tx.delete(t.purchaseOrders).where(eq(t.purchaseOrders.id, po.id));
  });
}
