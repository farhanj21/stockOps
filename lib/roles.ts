import type { Role, RoleDef } from './types';

export const ROLES: Role[] = ['Admin', 'Warehouse', 'Production'];

/**
 * What a role may see and change. Stock, purchase requests and production each have a view
 * permission; being able to change one always includes seeing it.
 */
export interface Perms {
  /** See the stock position: in-hand, pipeline and par for every material. */
  viewStock: boolean;
  /** See warehouse ordering: purchase requests and what to request next. */
  viewOrders: boolean;
  /** See production: plans, batch records and reports. */
  viewPlan: boolean;
  /** Log in-hand / pipeline stock and import stock sheets. */
  stock: boolean;
  /** Receive the items on purchase requests. */
  receive: boolean;
  /** Raise new purchase requests. */
  request: boolean;
  /** Issue the number of a purchase request. Only an Admin gives this to someone. */
  issue: boolean;
  /** Forecast batches and log production runs. */
  plan: boolean;
  /** Products, recipes, materials, costs and par levels. */
  setup: boolean;
  /** Team accounts, roles, organization name and logo. */
  team: boolean;
  /** See material costs (batch cost, cost per kg, cost per case). */
  costs: boolean;
  /** Batch calculator: scale a product's recipe to any batch size and export it. */
  calc: boolean;
}

export const PERM_KEYS: (keyof Perms)[] = ['viewStock', 'stock', 'viewOrders', 'request', 'issue', 'receive', 'viewPlan', 'plan', 'setup', 'team', 'costs', 'calc'];

/** The view-only permissions, and the change permissions that include each of them. */
export const VIEW_IMPLIED_BY: Partial<Record<keyof Perms, (keyof Perms)[]>> = {
  viewStock: ['stock'],
  viewOrders: ['request', 'issue', 'receive'],
  viewPlan: ['plan'],
};

/** Changing something includes seeing it: switch on the view permission behind every change permission. */
export function withImplied(p: Perms): Perms {
  const out = { ...p };
  for (const [view, by] of Object.entries(VIEW_IMPLIED_BY) as [keyof Perms, (keyof Perms)[]][]) if (by.some((k) => p[k])) out[view] = true;
  return out;
}

/** True when a view permission is on because a change permission includes it (so it can't be switched off alone). */
export const impliedOn = (p: Perms, k: keyof Perms) => !!VIEW_IMPLIED_BY[k]?.some((by) => p[by]);

/** Plain-language labels for the role editor and the "what each role can do" list. */
export const PERM_INFO: Record<keyof Perms, { label: string; desc: string }> = {
  viewStock: { label: 'View stock', desc: 'See the stock position: in-hand, pipeline and par levels' },
  viewOrders: { label: 'View requests', desc: 'See warehouse ordering: purchase requests and what needs requesting' },
  viewPlan: { label: 'View production', desc: 'See production plans, batch records and reports' },
  stock: { label: 'Count stock', desc: 'Change in-hand and pipeline quantities, import stock sheets' },
  receive: { label: 'Receive deliveries', desc: 'Receive items on purchase requests, one by one' },
  request: { label: 'Raise requests', desc: 'Raise new purchase requests for materials' },
  issue: { label: 'Issue PR numbers', desc: 'Give purchase requests their number. Only an Admin can assign this' },
  plan: { label: 'Production', desc: 'Plan batches and log batches made' },
  setup: { label: 'Setup', desc: 'Products, recipes, materials, costs and par levels' },
  team: { label: 'Team & roles', desc: 'Add or remove people, change roles, organization name and logo' },
  costs: { label: 'See costs', desc: 'View material cost of batches, cost per kg and cost per case' },
  calc: { label: 'Batch calculator', desc: "Work out each material's quantity for any batch size, and export it" },
};

export const NO_PERMS: Perms = { viewStock: false, viewOrders: false, viewPlan: false, stock: false, receive: false, request: false, issue: false, plan: false, setup: false, team: false, costs: false, calc: false };

const SEE_ALL = { viewStock: true, viewOrders: true, viewPlan: true };

export const PERMS: Record<Role, Perms> = {
  Admin: { ...SEE_ALL, stock: true, receive: true, request: true, issue: true, plan: true, setup: true, team: true, costs: true, calc: true },
  Warehouse: { ...SEE_ALL, stock: true, receive: true, request: true, issue: false, plan: false, setup: false, team: false, costs: false, calc: false },
  Production: { ...SEE_ALL, stock: false, receive: false, request: false, issue: false, plan: true, setup: false, team: false, costs: false, calc: true },
};

/**
 * What an Admin lets one person do with purchase requests in one production house:
 * 'view' = see them but never raise one, 'generate' = see and raise them.
 */
export type RequestAccess = 'view' | 'generate';

export const REQUEST_ACCESS_LABEL: Record<RequestAccess, string> = { view: 'View only', generate: 'Can generate requests' };

/** A person's permissions inside one production house: the house's purchase request setting wins over their role. */
export function withHouseAccess(p: Perms, access?: RequestAccess | null): Perms {
  if (access === 'view') return { ...p, viewOrders: true, request: false };
  if (access === 'generate') return { ...p, viewOrders: true, request: true };
  return p;
}

/** A role's permissions with one person's individual changes on top. Unknown keys and non-booleans are ignored. */
export function applyOverrides(base: Perms, overrides?: Partial<Perms> | null): Perms {
  const out = { ...base };
  if (overrides) for (const k of PERM_KEYS) if (typeof overrides[k] === 'boolean') out[k] = overrides[k];
  return withImplied(out);
}

/** Only the permissions that differ from the role: what gets stored for one person. */
export function overridesFrom(base: Perms, wanted: Perms): Partial<Perms> {
  const out: Partial<Perms> = {};
  const want = withImplied(wanted);
  for (const k of PERM_KEYS) if (want[k] !== base[k]) out[k] = want[k];
  return out;
}

/** Recipes and product specs (batch size, unit weight, units per batch/case) are Admin-only, even for custom roles with Setup. */
export const isAdminRole = (roleId: string) => roleId === 'Admin';

export const isBuiltInRole = (id: string): id is Role => (ROLES as string[]).includes(id);

/** Built-in roles in the same shape as custom ones; their id is their name. */
export const BUILT_IN_ROLES: RoleDef[] = ROLES.map((r) => ({ id: r, name: r, builtIn: true, perms: PERMS[r] }));

/** Demo user that each role switches to. */
export const ROLE_USER: Record<Role, string> = { Admin: 'u1', Warehouse: 'u2', Production: 'u3' };

export const ROLE_DESC: Record<Role, string> = {
  Admin: 'Recipes, par levels, pack sizes, users — full access.',
  Warehouse: 'Log in-hand and pipeline stock, receive deliveries, raise requests.',
  Production: 'Forecast batches, log and edit batches. Stock is view-only.',
};

/** One line describing a role: the built-in blurb, or its permissions listed. */
export function roleSummary(r: RoleDef): string {
  if (r.builtIn && isBuiltInRole(r.id)) return ROLE_DESC[r.id];
  const on = PERM_KEYS.filter((k) => r.perms[k] && !impliedOn(r.perms, k)).map((k) => PERM_INFO[k].label.toLowerCase());
  return on.length ? `${on.join(', ')}.`.replace(/^./, (c) => c.toUpperCase()) : 'No access yet.';
}
