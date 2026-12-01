import { and, asc, eq, isNull, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import type { Db } from '@/db';
import * as t from '@/db/schema';
import { applyOverrides, isAdminRole, NO_PERMS, PERMS, type Perms, type RequestAccess } from '@/lib/roles';
import type { Role } from '@/lib/types';
import { AppError } from './errors';

/** Whose data a read or write is confined to: one organization, and one production house inside it. */
export interface Scope {
  organizationId: string;
  /** The production house being worked in; null when the organization has no houses (one plant). */
  houseId: string | null;
}

/** The signed-in person a request acts for. */
export interface Actor extends Scope {
  userId: string;
  name: string;
  isOwner: boolean;
  /** Role name, for messages ("The Packer role can't …"). */
  role: string;
  /** Built-in role name or custom role id. */
  roleId: string;
  perms: Perms;
  sessionId: string;
  /** The organization has production houses but an Admin hasn't added this person to any: they see and change nothing. */
  houseless: boolean;
}

/** Rows of the scope's production house (or the unhoused rows of an organization that has no houses). */
export const inHouse = (col: AnyPgColumn, scope: Scope): SQL => (scope.houseId ? eq(col, scope.houseId) : isNull(col));

type CustomRole = Pick<
  typeof t.customRoles.$inferSelect,
  'id' | 'name' | 'canViewStock' | 'canViewOrders' | 'canViewPlan' | 'canStock' | 'canReceive' | 'canRequest' | 'canIssue' | 'canPlan' | 'canSetup' | 'canTeam' | 'canCosts' | 'canCalc'
>;

/** Resolve a user row's permissions: their custom role if they have one, otherwise the built-in role. */
export function resolveRole(
  builtIn: Role,
  custom: CustomRole | null,
  /** Permissions an Admin switched on or off for this one person; they win over the role. */
  overrides?: Partial<Perms> | null,
): Pick<Actor, 'role' | 'roleId' | 'perms'> {
  const base = custom
    ? {
        role: custom.name,
        roleId: custom.id,
        perms: {
          viewStock: custom.canViewStock,
          viewOrders: custom.canViewOrders,
          viewPlan: custom.canViewPlan,
          stock: custom.canStock,
          receive: custom.canReceive,
          request: custom.canRequest,
          issue: custom.canIssue,
          plan: custom.canPlan,
          setup: custom.canSetup,
          team: custom.canTeam,
          costs: custom.canCosts,
          calc: custom.canCalc,
        },
      }
    : { role: builtIn, roleId: builtIn as string, perms: PERMS[builtIn] ?? NO_PERMS };
  return { ...base, perms: applyOverrides(base.perms, overrides) };
}

/** Admins and the owner set up production houses, decide who works in each, and work in all of them. */
export const isAdmin = (actor: Pick<Actor, 'roleId' | 'isOwner'>) => actor.isOwner || isAdminRole(actor.roleId);

/**
 * The production houses a person may work in (every house for an Admin, otherwise the ones an Admin
 * added them to) and the one this request works in: the wanted one if they may use it, else their first.
 * `requestAccess` is what an Admin set for this person's purchase requests in that house (never for Admins).
 */
export async function resolveHouse(db: Db, who: { userId: string; organizationId: string; admin: boolean }, wanted?: string | null) {
  const all = await db
    .select({ id: t.productionHouses.id, name: t.productionHouses.name })
    .from(t.productionHouses)
    .where(eq(t.productionHouses.organizationId, who.organizationId))
    .orderBy(asc(t.productionHouses.createdAt), asc(t.productionHouses.name));
  if (!all.length) return { houses: all, houseId: null, houseless: false, requestAccess: null };
  let houses = all;
  let access: { id: string; requestAccess: RequestAccess | null }[] = [];
  if (!who.admin) {
    const mine = await db
      .select({ id: t.productionHouseMembers.houseId, requestAccess: t.productionHouseMembers.requestAccess })
      .from(t.productionHouseMembers)
      .innerJoin(t.productionHouses, eq(t.productionHouseMembers.houseId, t.productionHouses.id))
      .where(and(eq(t.productionHouseMembers.userId, who.userId), eq(t.productionHouses.organizationId, who.organizationId)));
    houses = all.filter((h) => mine.some((m) => m.id === h.id));
    access = mine;
  }
  const houseId = (houses.find((h) => h.id === wanted) ?? houses[0])?.id ?? null;
  return { houses, houseId, houseless: !houses.length, requestAccess: access.find((m) => m.id === houseId)?.requestAccess ?? null };
}

const ACTION_LABEL: Record<keyof Perms, string> = {
  viewStock: 'see the stock position',
  viewOrders: 'see purchase requests',
  viewPlan: 'see production',
  stock: 'change stock counts',
  plan: 'plan or log production',
  setup: 'change recipes, materials or users',
  receive: 'receive deliveries',
  request: 'raise purchase requests',
  issue: 'issue purchase request numbers',
  team: 'manage the team or roles',
  costs: 'see costs',
  calc: 'use the batch calculator',
};

export const can = (actor: Actor, perm: keyof Perms) => !actor.houseless && actor.perms[perm];

/** Nobody works outside a production house once the organization has them. */
export function requireHouse(actor: Actor) {
  if (actor.houseless) throw new AppError("You haven't been added to a production house yet. Ask an Admin to add you.", 'forbidden');
}

export function requirePerm(actor: Actor, perm: keyof Perms) {
  requireHouse(actor);
  if (!actor.perms[perm]) throw new AppError(`Your account (${actor.role}) can't ${ACTION_LABEL[perm]}.`, 'forbidden');
}

/** A product's recipe and specs (batch size, units per batch, units per case) are part of the formula, so only the built-in Admin role changes them. */
export function requireAdmin(actor: Actor) {
  if (!isAdminRole(actor.roleId)) throw new AppError(`Only an Admin can change recipes, batch size or units. The ${actor.role} role can't.`, 'forbidden');
}

/** Plant-local calendar date (YYYY-MM-DD). Set PLANT_TIMEZONE, e.g. Asia/Karachi, when the server runs in UTC. */
export function plantToday(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: process.env.PLANT_TIMEZONE || undefined, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}
