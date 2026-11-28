import { and, eq } from 'drizzle-orm';
import { openPglite, type Db } from '@/db';
import * as t from '@/db/schema';
import { createDemoOrganization } from '@/db/seed';
import type { Role } from '@/lib/types';
import { PERMS, withHouseAccess } from '@/lib/roles';
import { isAdmin, resolveHouse, resolveRole, type Actor, type Scope } from '@/server/actor';

export const PASSWORD = 'test-pass-123';

/** A fresh in-memory Postgres holding the demo organization (sample data + four people). */
export async function freshDb() {
  const { db, close } = await openPglite();
  const orgId = (await createDemoOrganization(db, PASSWORD))!;
  return { db, close, orgId };
}

/** Everything of an organization that has no production houses. */
export const plant = (organizationId: string): Scope => ({ organizationId, houseId: null });

/**
 * Acting user for a demo account username (areyes = owner/Admin, msilva = Warehouse, pnair = Production),
 * working in `house` if they may use it, otherwise in their first production house (as a session does).
 */
export async function actorFor(db: Db, username: string, house?: string): Promise<Actor> {
  const [{ u, custom }] = await db
    .select({ u: t.users, custom: t.customRoles })
    .from(t.users)
    .leftJoin(t.customRoles, eq(t.users.customRoleId, t.customRoles.id))
    .where(eq(t.users.username, username));
  const role = resolveRole(u.role, custom, u.permOverrides);
  const { houseId, houseless, requestAccess } = await resolveHouse(db, { userId: u.id, organizationId: u.organizationId, admin: isAdmin({ ...role, isOwner: u.isOwner }) }, house);
  return { userId: u.id, organizationId: u.organizationId, name: u.name, isOwner: u.isOwner, ...role, perms: withHouseAccess(role.perms, requestAccess), sessionId: 'test', houseId, houseless };
}

export const as = (a: Actor, role: Role): Actor => ({ ...a, role, roleId: role, perms: PERMS[role] });

/** A material of the actor's organization, by name. */
export async function material(db: Db, orgId: string, name: string) {
  const [row] = await db
    .select()
    .from(t.ingredients)
    .where(and(eq(t.ingredients.organizationId, orgId), eq(t.ingredients.name, name)));
  return row;
}

export async function product(db: Db, orgId: string, name: string) {
  const [row] = await db
    .select()
    .from(t.products)
    .where(and(eq(t.products.organizationId, orgId), eq(t.products.name, name)));
  return row;
}

export const SUGAR = 'Sugar (Powdered)';
export const FUDGE = 'Chocolate Hot Fudge (McD)';
