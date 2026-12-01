/**
 * StockOps database schema (PostgreSQL), following the inventory-control blueprint.
 *
 * Multi-organization: every business row belongs to one organization. An organization is
 * created by its owner, who then creates accounts for the rest of the team.
 */
import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
  unique,
} from 'drizzle-orm/pg-core';
import type { Perms, RequestAccess } from '../lib/roles';

export const roleEnum = pgEnum('role', ['Admin', 'Warehouse', 'Production']);
export const materialKindEnum = pgEnum('material_kind', ['ingredient', 'packaging', 'utility']);
export const poStatusEnum = pgEnum('po_status', ['Open', 'Received']);
export const stockFieldEnum = pgEnum('stock_field', ['in_hand', 'pipeline']);
export const movementReasonEnum = pgEnum('movement_reason', ['count', 'adjust', 'import', 'po_created', 'po_received', 'production_run', 'batch_deleted']);

const qty = (name: string) => numeric(name, { precision: 14, scale: 3, mode: 'number' });
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const orgId = () =>
  text('organization_id')
    .notNull()
    .references(() => organizations.id, { onDelete: 'cascade' });
/** The production house a row belongs to; null while the organization runs as one plant (no houses). */
const houseId = () => text('house_id').references(() => productionHouses.id, { onDelete: 'cascade' });

// ── Organizations, people, sessions ─────────────────────────────────────────

export const organizations = pgTable('organizations', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  /** Uploaded logo as a data: URL (PNG/JPEG/WebP, resized in the browser), shown instead of the StockOps mark. */
  logo: text('logo'),
  /** Changes with every upload, so the logo URL can be cached. */
  logoUpdatedAt: timestamp('logo_updated_at', { withTimezone: true }),
  /** Highest purchase request number handed out, so a number is never reused (even after a delete). */
  lastRequestNo: integer('last_request_no').notNull().default(0),
  createdAt: createdAt(),
});

/**
 * Roles an Admin defines on top of the built-in Admin / Warehouse / Production, each with its own
 * set of permissions: what its people may see (stock, requests, production) and what they may change.
 */
export const customRoles = pgTable(
  'custom_roles',
  {
    id: text('id').primaryKey(),
    organizationId: orgId(),
    name: text('name').notNull(),
    canViewStock: boolean('can_view_stock').notNull().default(true),
    canViewOrders: boolean('can_view_orders').notNull().default(true),
    canViewPlan: boolean('can_view_plan').notNull().default(true),
    canStock: boolean('can_stock').notNull().default(false),
    canReceive: boolean('can_receive').notNull().default(false),
    canRequest: boolean('can_request').notNull().default(false),
    canIssue: boolean('can_issue').notNull().default(false),
    canPlan: boolean('can_plan').notNull().default(false),
    canSetup: boolean('can_setup').notNull().default(false),
    canTeam: boolean('can_team').notNull().default(false),
    canCosts: boolean('can_costs').notNull().default(false),
    canCalc: boolean('can_calc').notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [unique('custom_roles_org_name').on(t.organizationId, t.name)],
);

export const users = pgTable(
  'users',
  {
    id: text('id').primaryKey(),
    organizationId: orgId(),
    name: text('name').notNull(),
    /** Sign-in name, unique across the whole service. */
    username: text('username').notNull().unique(),
    email: text('email').unique(),
    passwordHash: text('password_hash').notNull(),
    role: roleEnum('role').notNull(),
    /** Set when the person has a custom role; it then decides their permissions instead of `role`. */
    customRoleId: text('custom_role_id').references(() => customRoles.id, { onDelete: 'set null' }),
    /** Permissions an Admin switched on or off for this one person, on top of their role. */
    permOverrides: jsonb('perm_overrides').$type<Partial<Perms>>().notNull().default({}),
    /** The person who created the organization. Always an Admin; can't be removed or demoted. */
    isOwner: boolean('is_owner').notNull().default(false),
    active: boolean('active').notNull().default(true),
    createdBy: text('created_by'),
    createdAt: createdAt(),
  },
  (t) => [index('users_org_idx').on(t.organizationId)],
);

export const sessions = pgTable(
  'sessions',
  {
    /** SHA-256 of the cookie token; the token itself is never stored. */
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** The production house this device is working in; the first one the person may use when null or no longer allowed. */
    houseId: text('house_id').references(() => productionHouses.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [index('sessions_user_idx').on(t.userId)],
);

// ── Production houses ───────────────────────────────────────────────────────

/**
 * Independent production houses inside one organization, set up by an Admin. Each house has its own
 * materials, warehouse stock, recipes, purchase requests, plans and batches; only the people an Admin
 * adds to a house (and Admins) can see or change anything in it. An organization without houses runs
 * as one plant, with house_id null everywhere.
 */
export const productionHouses = pgTable(
  'production_houses',
  {
    id: text('id').primaryKey(),
    organizationId: orgId(),
    name: text('name').notNull(),
    createdAt: createdAt(),
  },
  (t) => [unique('production_houses_org_name').on(t.organizationId, t.name)],
);

export const productionHouseMembers = pgTable(
  'production_house_members',
  {
    houseId: text('house_id')
      .notNull()
      .references(() => productionHouses.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /**
     * Purchase requests in this house, set by an Admin for this one person: 'view' = may only look,
     * 'generate' = may also raise them. Null = whatever their role and own permissions say.
     */
    requestAccess: text('request_access').$type<RequestAccess>(),
  },
  (t) => [primaryKey({ columns: [t.houseId, t.userId] }), check('house_member_request_access', sql`${t.requestAccess} in ('view', 'generate')`)],
);

// ── Materials, products, recipes ────────────────────────────────────────────

export const ingredients = pgTable(
  'ingredients',
  {
    id: text('id').primaryKey(),
    organizationId: orgId(),
    houseId: houseId(),
    name: text('name').notNull(),
    unit: text('unit').notNull().default('kg'),
    kind: materialKindEnum('kind').notNull().default('ingredient'),
    cost: numeric('cost', { precision: 14, scale: 2, mode: 'number' }).notNull().default(0),
    /** Supplier pack size in `unit` (25 kg bag, 200 kg drum…). Orders round up to whole packs. */
    pack: qty('pack').notNull(),
    packName: text('pack_name').notNull().default('bag'),
    par: qty('par').notNull().default(0),
    inHand: qty('in_hand').notNull().default(0),
    pipeline: qty('pipeline').notNull().default(0),
    position: integer('position').notNull().default(0),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('ingredients_house_name').on(t.organizationId, t.houseId, t.name).nullsNotDistinct(),
    check('ingredients_non_negative', sql`${t.cost} >= 0 and ${t.par} >= 0 and ${t.inHand} >= 0 and ${t.pipeline} >= 0`),
    check('ingredients_pack_positive', sql`${t.pack} > 0`),
  ],
);

export const products = pgTable(
  'products',
  {
    id: text('id').primaryKey(),
    organizationId: orgId(),
    houseId: houseId(),
    name: text('name').notNull(),
    batchKg: qty('batch_kg').notNull(),
    unitsPerBatch: integer('units_per_batch').notNull(),
    unitsPerCase: integer('units_per_case').notNull(),
    /** Grams per finished unit. Entered on its own; it doesn't change units per batch or batch size. */
    unitWeightG: qty('unit_weight_g'),
    /** Projection for raw material ordering: kg of this recipe still to be produced (0 = none). */
    projectionKg: qty('projection_kg').notNull().default(0),
    position: integer('position').notNull().default(0),
  },
  (t) => [unique('products_house_name').on(t.organizationId, t.houseId, t.name).nullsNotDistinct(), check('products_projection_non_negative', sql`${t.projectionKg} >= 0`)],
);

/** Bill of materials: absolute quantity per batch. Mix % is derived as qty ÷ batch weight. */
export const recipeLines = pgTable(
  'recipe_lines',
  {
    productId: text('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    ingredientId: text('ingredient_id')
      .notNull()
      .references(() => ingredients.id),
    qtyPerBatch: qty('qty_per_batch').notNull(),
    position: integer('position').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.productId, t.ingredientId] }), check('recipe_qty_non_negative', sql`${t.qtyPerBatch} >= 0`)],
);

// ── Production ──────────────────────────────────────────────────────────────

export const forecasts = pgTable(
  'production_forecasts',
  {
    id: text('id').primaryKey(),
    organizationId: orgId(),
    productId: text('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    houseId: houseId(),
    /** Batches still to run; logging a run counts it down. */
    batches: integer('batches').notNull(),
    /** Custom batch size in units; null = a regular batch as the recipe in Setup says. */
    customUnits: integer('custom_units'),
    targetDate: date('target_date', { mode: 'string' }).notNull(),
    createdBy: text('created_by').references(() => users.id),
    createdAt: createdAt(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (t) => [check('forecast_batches_non_negative', sql`${t.batches} >= 0`), index('forecasts_org_idx').on(t.organizationId)],
);

/** Older run log (several batches per row). Kept for history; new production is recorded in production_batches. */
export const productionRuns = pgTable('production_runs', {
  id: serial('id').primaryKey(),
  organizationId: orgId(),
  forecastId: text('forecast_id').references(() => forecasts.id, { onDelete: 'set null' }),
  productId: text('product_id')
    .notNull()
    .references(() => products.id, { onDelete: 'cascade' }),
  batches: integer('batches').notNull(),
  runBy: text('run_by').references(() => users.id),
  createdAt: createdAt(),
});

/**
 * One row per batch actually made, filled in by Production: its batch number, the date it was made,
 * and what came out (kg, units, cases). The material cost is fixed at the moment the batch is logged
 * (recipe × material prices), so cost per kg after wastage = material cost ÷ actual kg.
 */
export const productionBatches = pgTable(
  'production_batches',
  {
    id: text('id').primaryKey(),
    organizationId: orgId(),
    /** Unique within the production house, e.g. B-261023-01. */
    batchNo: text('batch_no').notNull(),
    producedOn: date('produced_on', { mode: 'string' }).notNull(),
    productId: text('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    forecastId: text('forecast_id').references(() => forecasts.id, { onDelete: 'set null' }),
    houseId: houseId(),
    /** The recipe's batch weight when the batch was made. */
    plannedKg: qty('planned_kg').notNull(),
    /** The recipe's units per batch and units per case when the batch was made (null on very old records). */
    plannedUnits: integer('planned_units'),
    unitsPerCase: integer('units_per_case'),
    /** The product's unit weight (g) when the batch was made. */
    unitWeightG: qty('unit_weight_g'),
    /** Kg produced = units × (planned kg ÷ planned units); older records were typed in directly. */
    actualKg: qty('actual_kg').notNull(),
    /** Total units made: full cases × units per case + loose units. */
    units: integer('units').notNull(),
    /** Full cases packed. */
    cases: integer('cases').notNull(),
    materialCost: numeric('material_cost', { precision: 14, scale: 2, mode: 'number' }).notNull(),
    notes: text('notes'),
    createdBy: text('created_by').references(() => users.id),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('production_batches_house_no').on(t.organizationId, t.houseId, t.batchNo).nullsNotDistinct(),
    index('production_batches_org_date_idx').on(t.organizationId, t.producedOn),
    check('production_batches_amounts', sql`${t.actualKg} > 0 and ${t.units} >= 0 and ${t.cases} >= 0 and ${t.materialCost} >= 0`),
  ],
);

/** What a batch took out of in-hand stock when it was logged, so deleting the batch can put exactly that back. */
export const productionBatchMaterials = pgTable(
  'production_batch_materials',
  {
    batchId: text('batch_id')
      .notNull()
      .references(() => productionBatches.id, { onDelete: 'cascade' }),
    ingredientId: text('ingredient_id')
      .notNull()
      .references(() => ingredients.id, { onDelete: 'cascade' }),
    qty: qty('qty').notNull(),
  },
  (t) => [primaryKey({ columns: [t.batchId, t.ingredientId] })],
);

// ── Purchasing ──────────────────────────────────────────────────────────────

export const purchaseOrders = pgTable(
  'purchase_orders',
  {
    id: text('id').primaryKey(),
    organizationId: orgId(),
    houseId: houseId(),
    /**
     * Number shown to people, e.g. PR-2041. Unique within the organization. Null until someone who may
     * issue purchase request numbers (an Admin, or whoever an Admin assigned) gives it one.
     */
    code: text('code'),
    issuedBy: text('issued_by').references(() => users.id),
    issuedOn: date('issued_on', { mode: 'string' }),
    status: poStatusEnum('status').notNull().default('Open'),
    placedOn: date('placed_on', { mode: 'string' }).notNull(),
    receivedOn: date('received_on', { mode: 'string' }),
    createdBy: text('created_by').references(() => users.id),
    receivedBy: text('received_by').references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [unique('purchase_orders_org_code').on(t.organizationId, t.code)],
);

export const poLines = pgTable(
  'po_lines',
  {
    poId: text('po_id')
      .notNull()
      .references(() => purchaseOrders.id, { onDelete: 'cascade' }),
    ingredientId: text('ingredient_id')
      .notNull()
      .references(() => ingredients.id),
    packs: integer('packs').notNull(),
    qty: qty('qty').notNull(),
    position: integer('position').notNull().default(0),
    /** Total that has arrived so far over every delivery (null until the first one). Can end up more than ordered. */
    receivedQty: qty('received_qty'),
    /** Nothing more is expected: fully received, or force closed. */
    done: boolean('done').notNull().default(false),
    /** Set when the balance was written off instead of received. */
    forceClosedOn: date('force_closed_on', { mode: 'string' }),
    forceClosedBy: text('force_closed_by').references(() => users.id),
    forceCloseNote: text('force_close_note'),
    /** The latest delivery; every delivery is in po_receipts. */
    receivedOn: date('received_on', { mode: 'string' }),
    receivedBy: text('received_by').references(() => users.id),
    /** Optional note from whoever received it, e.g. "2 bags damaged". */
    receiveNote: text('receive_note'),
  },
  (t) => [primaryKey({ columns: [t.poId, t.ingredientId] })],
);

/** One row per delivery of one item: an item can arrive in any number of parts, each with its GRN number. */
export const poReceipts = pgTable(
  'po_receipts',
  {
    id: text('id').primaryKey(),
    poId: text('po_id').notNull(),
    ingredientId: text('ingredient_id').notNull(),
    qty: qty('qty').notNull(),
    /** Goods received note number. Null only on deliveries recorded before GRN numbers were asked for. */
    grnNo: text('grn_no'),
    receivedOn: date('received_on', { mode: 'string' }),
    receivedBy: text('received_by').references(() => users.id),
    note: text('note'),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({ name: 'po_receipts_line_fk', columns: [t.poId, t.ingredientId], foreignColumns: [poLines.poId, poLines.ingredientId] }).onDelete('cascade'),
    index('po_receipts_line_idx').on(t.poId, t.ingredientId),
    check('po_receipts_qty_positive', sql`${t.qty} > 0`),
  ],
);

// ── Audit trail ─────────────────────────────────────────────────────────────

/** One row per change to in-hand or pipeline stock: who, why, by how much. */
export const stockMovements = pgTable(
  'stock_movements',
  {
    id: serial('id').primaryKey(),
    organizationId: orgId(),
    houseId: houseId(),
    ingredientId: text('ingredient_id')
      .notNull()
      .references(() => ingredients.id, { onDelete: 'cascade' }),
    field: stockFieldEnum('field').notNull(),
    delta: qty('delta').notNull(),
    balanceAfter: qty('balance_after').notNull(),
    reason: movementReasonEnum('reason').notNull(),
    /** PO code, forecast id or import file name. */
    ref: text('ref'),
    userId: text('user_id').references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [index('stock_movements_ingredient_idx').on(t.ingredientId, t.createdAt)],
);
