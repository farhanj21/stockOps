/** A numeric field that may be blank while the user is mid-edit. */
export type Num = number | '';

import type { Perms, RequestAccess } from './roles';

/** The built-in roles. Organizations can add their own (see RoleDef). */
export type Role = 'Admin' | 'Warehouse' | 'Production';

/** A role people can be given: built-in (id = its name) or custom (id like `role_x1y2`). */
export interface RoleDef {
  id: string;
  name: string;
  builtIn: boolean;
  perms: Perms;
}
export const MATERIAL_KINDS = ['ingredient', 'packaging', 'utility'] as const;
export type MaterialKind = (typeof MATERIAL_KINDS)[number];

export interface Ingredient {
  id: string;
  name: string;
  unit: string;
  kind: MaterialKind;
  cost: Num;
  pack: Num;
  packName: string;
  par: Num;
  inHand: Num;
  pipeline: Num;
  /** Open purchase requests this material is still awaited on: the request and the quantity still to arrive (pending = it has no number yet). */
  requests?: { id: string; qty: number; pending?: true }[];
}

export interface Product {
  id: string;
  name: string;
  batchKg: Num;
  upb: Num;
  upc: Num;
  /** Grams per unit, entered in Setup ('' when not set). */
  unitG: Num;
  /** Projection for raw material ordering: kg of this recipe to be produced ('' or 0 = none). */
  projKg?: Num;
}

export interface RecipeLine {
  ing: string;
  qty: Num;
}

export interface Forecast {
  id: string;
  productId: string;
  batches: number;
  /** Units per batch for a custom-size plan; null = regular recipe batches. */
  customUnits: number | null;
  date: string;
  by: string;
  /** Production house the plan belongs to (null / missing when the organization has none). */
  houseId?: string | null;
}

/** One batch actually produced, recorded by Production. */
export interface Batch {
  id: string;
  batchNo: string;
  /** YYYY-MM-DD */
  date: string;
  productId: string;
  forecastId: string | null;
  /** Production house that made it (null / missing when the organization has none). */
  houseId?: string | null;
  /** Recipe batch weight when it was made. */
  plannedKg: number;
  /** Recipe units per batch and units per case when it was made (0 on very old records). */
  plannedUnits: number;
  upc: number;
  /** Unit weight (g) used to work out kg produced (0 on very old records). */
  unitG: number;
  /** Units × unit weight (planned kg ÷ planned units). */
  actualKg: number;
  /** Total units made: full cases × units per case + loose units. */
  units: number;
  /** Full cases packed. */
  cases: number;
  /** Recipe × material prices at the time it was logged. */
  materialCost: number;
  notes: string;
  by: string;
}

/** One delivery of one item. */
export interface PoReceipt {
  qty: number;
  /** Goods received note number ('' on deliveries recorded before it was asked for). */
  grn: string;
  date: string;
  by: string;
  note: string;
}

export interface PoLine {
  ing: string;
  packs: number;
  /** Quantity requested (packs × pack size). */
  qty: number;
  /** Every delivery of this item, oldest first. */
  receipts?: PoReceipt[];
  /** Nothing more is expected: fully received, or force closed. */
  done?: boolean;
  /** The balance was written off instead of received. */
  forceClosed?: { date: string; by: string; note: string };
  /** Set once anything has arrived: the total so far, and when, by whom and the note of the latest delivery. */
  received?: { qty: number; date: string; by: string; note: string };
}

/** A purchase request (stored as a purchase order). It closes ("Received") once every item is fully received or force closed. */
export interface PurchaseOrder {
  /** Its number, or an internal id while no number has been issued (see pending). */
  id: string;
  /** Stays the same when the number is issued. */
  key?: string;
  /** Waiting for an Admin, or the person an Admin assigned, to issue its number. Can't be received yet. */
  pending?: true;
  issuedBy?: string;
  issuedOn?: string;
  date: string;
  status: 'Open' | 'Received';
  received?: string;
  /** Who marked it received. */
  receivedBy?: string;
  by: string;
  lines: PoLine[];
}

export interface User {
  id: string;
  name: string;
  username: string;
  email: string;
  /** Built-in role name or custom role id. */
  roleId: string;
  /** Role name to show. */
  role: string;
  isOwner: boolean;
  /** Permissions an Admin switched on or off for this person, on top of their role. */
  permOverrides?: Partial<Perms>;
}

/**
 * An independent production house with its own materials, stock, recipes, requests, plans and
 * batches. Only its members (and Admins) see or change anything in it.
 */
export interface ProductionHouse {
  id: string;
  name: string;
  /** User ids of the people an Admin gave access to. Only filled in for Admins. */
  memberIds: string[];
  /** Purchase request access an Admin set per member of this house (user id → setting). Only filled in for Admins. */
  requestAccess: Record<string, RequestAccess>;
}

export interface Data {
  ingredients: Ingredient[];
  products: Product[];
  recipes: Record<string, RecipeLine[]>;
  forecasts: Forecast[];
  pos: PurchaseOrder[];
  /** Highest PO number ever used, deleted orders included (0 if unknown). */
  lastPoNo?: number;
  users: User[];
  batches: Batch[];
  /** Built-in roles first, then the organization's custom roles. */
  roles: RoleDef[];
  /** The production houses this person may work in, oldest first (empty when the organization doesn't use them). */
  houses: ProductionHouse[];
  /** Latest stock count, adjustment, import or delivery received (ISO time), or null if never. */
  lastStockUpdate?: { at: string; by: string } | null;
}

export interface Organization {
  id: string;
  name: string;
  /** Where the uploaded logo is served from, or null to show the StockOps mark. */
  logoUrl: string | null;
}
