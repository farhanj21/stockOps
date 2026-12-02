'use server';

/**
 * Every write the app makes. Each action validates its input, resolves the signed-in user
 * from the session cookie, runs the business rule in server/services.ts (which checks the
 * role), and returns a fresh snapshot so the client can reconcile its optimistic state.
 */
import { z } from 'zod';
import { getDb, type Db } from '@/db';
import type { ActionResult, ImportUndo, Snapshot } from '@/lib/api';
import { EMAIL_RE } from '@/lib/format';
import { MATERIAL_KINDS } from '@/lib/types';
import type { Perms, RequestAccess } from '@/lib/roles';
import type { Actor } from '@/server/actor';
import { AppError } from '@/server/errors';
import * as svc from '@/server/services';
import { USERNAME_RE } from '@/server/services';
import { createSession, destroySession, getActor } from '@/server/session';
import { loadSnapshot } from '@/server/snapshot';

// ── Input schemas ───────────────────────────────────────────────────────────

const Id = z.string().min(1).max(120);
const Qty = z.number().finite().min(0).max(1e9);
const Count = z.number().int().min(0).max(1e6);
const Field = z.enum(['inHand', 'pipeline']);
/** A built-in role name or a custom role id; the service checks it belongs to the organization. */
const RoleId = z.string().min(1, 'Pick a role.').max(120);
const RoleName = z.string().trim().min(1, 'Give the role a name.').max(40, 'Keep the name under 40 characters.');
const PermsZ = z.object({ viewStock: z.boolean(), viewOrders: z.boolean(), viewPlan: z.boolean(), stock: z.boolean(), receive: z.boolean(), request: z.boolean(), issue: z.boolean(), plan: z.boolean(), setup: z.boolean(), team: z.boolean(), costs: z.boolean(), calc: z.boolean() });
const Name = z.string().trim().min(1, 'This field is required.').max(120);
const Email = z.string().trim().toLowerCase().regex(EMAIL_RE, 'Enter a valid email address.').max(200);
const Username = z
  .string()
  .trim()
  .toLowerCase()
  .regex(USERNAME_RE, '3–32 characters: letters, numbers, dot, dash or underscore.');
const Password = z.string().min(8, 'Use at least 8 characters.').max(200);
const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Pick a date.');
const ImportRows = z
  .array(
    z.object({
      name: z.string().trim().min(1).max(150),
      cost: Qty.optional(),
      pack: Qty.optional(),
      inHand: Qty.optional(),
      pipeline: Qty.optional(),
      par: Qty.optional(),
    }),
  )
  .min(1)
  .max(5000);
const Undo = z.object({
  restore: z
    .array(
      z.object({
        id: Id,
        fields: z.object({ cost: Qty.optional(), pack: Qty.optional(), par: Qty.optional(), inHand: Qty.optional(), pipeline: Qty.optional() }),
      }),
    )
    .max(5000),
  remove: z.array(Id).max(5000),
});

// ── Plumbing ────────────────────────────────────────────────────────────────

const SIGNED_OUT: ActionResult<never> = { ok: false, error: 'Your session has ended. Sign in again.', signedOut: true };

function fail(e: unknown): ActionResult<never> {
  if (e instanceof AppError) return { ok: false, error: e.message, fieldErrors: e.fieldErrors };
  if (e instanceof z.ZodError) return { ok: false, error: e.issues[0]?.message ?? "That input wasn't valid." };
  console.error('[stockops] action failed', e);
  return { ok: false, error: 'Something went wrong saving that. Try again.' };
}

/** Authenticated action: run, then return the caller's fresh snapshot. */
async function act<T>(fn: (db: Db, actor: Actor) => Promise<T>): Promise<ActionResult<T>> {
  try {
    const db = await getDb();
    const actor = await getActor(db);
    if (!actor) return SIGNED_OUT;
    const value = await fn(db, actor);
    // Re-read the actor: the action may have changed the caller's own role or production house.
    const after = (await getActor(db)) ?? actor;
    return { ok: true, value, snapshot: await loadSnapshot(db, after) };
  } catch (e) {
    return fail(e);
  }
}

// ── Accounts ────────────────────────────────────────────────────────────────

export async function signIn(login: string, password: string): Promise<ActionResult<{ name: string; role: string }>> {
  try {
    const input = z.object({ login: z.string().trim().min(1).max(200), password: z.string().min(1).max(200) }).safeParse({ login, password });
    if (!input.success) return { ok: false, error: 'Enter your username and password.' };
    const db = await getDb();
    const user = await svc.authenticate(db, input.data.login, input.data.password);
    await createSession(db, user.id);
    return { ok: true, value: { name: user.name, role: user.role }, snapshot: null };
  } catch (e) {
    return fail(e);
  }
}

export async function signOut(): Promise<ActionResult> {
  try {
    await destroySession(await getDb());
    return { ok: true, value: null, snapshot: null };
  } catch (e) {
    return fail(e);
  }
}

/**
 * Password reset by email needs a mail provider, which isn't configured yet.
 * The response never reveals whether an account exists; an Admin resets passwords from the Team screen.
 */
export async function requestPasswordReset(email: string): Promise<ActionResult> {
  if (!EMAIL_RE.test(String(email ?? '').trim())) return { ok: false, error: 'Enter a valid email address.' };
  return { ok: true, value: null, snapshot: null };
}

/** Validation errors keyed by field, for forms. */
function fieldFail(error: z.ZodError): ActionResult<never> {
  return { ok: false, error: 'Check the highlighted fields.', fieldErrors: Object.fromEntries(error.issues.map((i) => [String(i.path[0]), i.message])) };
}

/** Start a new organization; the creator becomes its owner and is signed in. */
export async function createOrganization(form: {
  orgName: string;
  name: string;
  email: string;
  username: string;
  password: string;
  sample: boolean;
}): Promise<ActionResult<{ name: string }>> {
  const parsed = z.object({ orgName: Name, name: Name, email: Email, username: Username, password: Password, sample: z.boolean() }).safeParse(form);
  if (!parsed.success) return fieldFail(parsed.error);
  try {
    const db = await getDb();
    const owner = await svc.createOrganization(db, parsed.data);
    await createSession(db, owner.userId);
    return { ok: true, value: { name: owner.name }, snapshot: null };
  } catch (e) {
    return fail(e);
  }
}

export async function changePassword(current: string, next: string): Promise<ActionResult> {
  const parsed = z.object({ current: z.string().min(1, 'Enter your current password.').max(200), next: Password }).safeParse({ current, next });
  if (!parsed.success) return fieldFail(parsed.error);
  return act(async (db, actor) => {
    await svc.changeOwnPassword(db, actor, parsed.data.current, parsed.data.next);
    return null;
  });
}

export async function replaceWithSample() {
  return act(async (db, actor) => {
    await svc.replaceWithSample(db, actor);
    return null;
  });
}

export async function renameOrganization(name: string) {
  return act((db, actor) => svc.renameOrganization(db, actor, Name.parse(name)));
}

/** Upload (a resized data: URL) or remove (null) the organization's logo. */
export async function setOrganizationLogo(logo: string | null) {
  return act((db, actor) => svc.setOrganizationLogo(db, actor, z.string().max(svc.MAX_LOGO_CHARS).nullable().parse(logo)));
}

/** Current state for the signed-in user (used after errors to resync). */
export async function getSnapshot(): Promise<ActionResult<Snapshot>> {
  return act(async (db, actor) => loadSnapshot(db, actor));
}

// ── Stock ───────────────────────────────────────────────────────────────────

export async function stepStock(id: string, field: string, dir: number) {
  return act((db, actor) => svc.stepStock(db, actor, Id.parse(id), Field.parse(field), z.union([z.literal(1), z.literal(-1)]).parse(dir)));
}

export async function setStock(id: string, field: string, value: number) {
  return act((db, actor) => svc.setStock(db, actor, Id.parse(id), Field.parse(field), Qty.parse(value)));
}

export async function updateMaterial(id: string, patch: svc.MaterialPatch) {
  const Patch = z
    .object({
      name: Name.optional(),
      kind: z.enum(MATERIAL_KINDS).optional(),
      unit: z.string().trim().min(1).max(12).optional(),
      packName: z.string().trim().min(1).max(24).optional(),
      cost: Qty.optional(),
      pack: Qty.optional(),
      par: Qty.optional(),
    })
    .strict();
  return act((db, actor) => svc.updateMaterial(db, actor, Id.parse(id), Patch.parse(patch)));
}

export async function addMaterial(form: { name: string; kind: string; unit: string; packName: string; pack: number; cost: number; par: number }) {
  const parsed = z
    .object({
      name: Name,
      kind: z.enum(MATERIAL_KINDS),
      unit: z.string().trim().min(1, 'Required.').max(12),
      packName: z.string().trim().min(1, 'Required.').max(24),
      pack: Qty,
      cost: Qty,
      par: Qty,
    })
    .safeParse(form);
  if (!parsed.success) return fieldFail(parsed.error);
  return act((db, actor) => svc.addMaterial(db, actor, parsed.data));
}

export async function deleteMaterial(id: string) {
  return act((db, actor) => svc.deleteMaterial(db, actor, Id.parse(id)));
}

export async function applyImport(rows: unknown, fileName: string) {
  return act((db, actor) => svc.applyImport(db, actor, ImportRows.parse(rows), z.string().max(200).parse(fileName)));
}

export async function revertImport(undo: ImportUndo) {
  return act((db, actor) => svc.revertImport(db, actor, Undo.parse(undo)));
}

// ── Recipes ─────────────────────────────────────────────────────────────────

export async function addProduct(form: { name: string; batchKg: number; upb: number; upc: number; unitG?: number | null }) {
  const parsed = z.object({ name: Name, batchKg: Qty, upb: Count, upc: Count, unitG: Qty.nullable().optional() }).safeParse(form);
  if (!parsed.success) return fieldFail(parsed.error);
  return act((db, actor) => svc.addProduct(db, actor, parsed.data));
}

export async function renameProduct(id: string, name: string) {
  return act((db, actor) => svc.renameProduct(db, actor, Id.parse(id), Name.parse(name)));
}

export async function deleteProduct(id: string) {
  return act((db, actor) => svc.deleteProduct(db, actor, Id.parse(id)));
}

export async function addRecipeLine(productId: string, ingredientId: string, qty: number) {
  return act((db, actor) => svc.addRecipeLine(db, actor, Id.parse(productId), Id.parse(ingredientId), Qty.parse(qty)));
}

export async function removeRecipeLine(productId: string, ingredientId: string) {
  return act((db, actor) => svc.removeRecipeLine(db, actor, Id.parse(productId), Id.parse(ingredientId)));
}

export async function setRecipeQty(productId: string, ingredientId: string, qty: number) {
  return act((db, actor) => svc.setRecipeQty(db, actor, Id.parse(productId), Id.parse(ingredientId), Qty.parse(qty)));
}

export async function setProductCounts(productId: string, field: string, value: number) {
  return act((db, actor) => svc.setProductCounts(db, actor, Id.parse(productId), z.enum(['upb', 'upc']).parse(field), Count.parse(value)));
}

export async function setUnitWeight(productId: string, grams: number | null) {
  return act((db, actor) => svc.setUnitWeight(db, actor, Id.parse(productId), Qty.nullable().parse(grams)));
}

export async function setBatchKg(productId: string, kg: number) {
  return act((db, actor) => svc.setBatchKg(db, actor, Id.parse(productId), Qty.parse(kg)));
}

// ── Team ────────────────────────────────────────────────────────────────────

export async function createMember(form: { name: string; username: string; email: string; roleId: string; password: string; houseIds?: string[] }) {
  const parsed = z
    .object({ name: Name, username: Username, email: z.union([z.literal(''), Email]), roleId: RoleId, password: Password, houseIds: z.array(Id).max(1000).optional() })
    .safeParse(form);
  if (!parsed.success) return fieldFail(parsed.error);
  return act((db, actor) => svc.createMember(db, actor, { ...parsed.data, email: parsed.data.email || null }));
}

export async function setMemberRole(userId: string, roleId: string) {
  return act((db, actor) => svc.setMemberRole(db, actor, Id.parse(userId), RoleId.parse(roleId)));
}

/** Give or take away permissions for one person, on top of their role. `perms` is the full set they end up with. */
export async function setMemberPerms(userId: string, perms: Perms) {
  return act((db, actor) => svc.setMemberPerms(db, actor, Id.parse(userId), PermsZ.parse(perms)));
}

// ── Production houses ───────────────────────────────────────────────────────

const HouseForm = z.object({
  name: z.string().trim().min(1, 'Give the production house a name.').max(60, 'Keep the name under 60 characters.'),
  memberIds: z.array(Id).max(1000),
  requestAccess: z.record(Id, z.enum(['view', 'generate'])).optional(),
});
type HouseFormInput = { name: string; memberIds: string[]; requestAccess?: Record<string, RequestAccess> };

export async function createHouse(form: HouseFormInput) {
  const parsed = HouseForm.safeParse(form);
  if (!parsed.success) return fieldFail(parsed.error);
  return act((db, actor) => svc.createHouse(db, actor, parsed.data));
}

export async function updateHouse(id: string, form: HouseFormInput) {
  const parsed = HouseForm.safeParse(form);
  if (!parsed.success) return fieldFail(parsed.error);
  return act((db, actor) => svc.updateHouse(db, actor, Id.parse(id), parsed.data));
}

export async function deleteHouse(id: string) {
  return act((db, actor) => svc.deleteHouse(db, actor, Id.parse(id)));
}

/** Work in another production house on this device; the snapshot that comes back is that house's. */
export async function switchHouse(id: string) {
  return act((db, actor) => svc.switchHouse(db, actor, Id.parse(id)));
}

// ── Roles ───────────────────────────────────────────────────────────────────

export async function createRole(form: { name: string; perms: Perms }) {
  const parsed = z.object({ name: RoleName, perms: PermsZ }).safeParse(form);
  if (!parsed.success) return fieldFail(parsed.error);
  return act((db, actor) => svc.createRole(db, actor, parsed.data));
}

export async function updateRole(id: string, form: { name: string; perms: Perms }) {
  const parsed = z.object({ name: RoleName, perms: PermsZ }).safeParse(form);
  if (!parsed.success) return fieldFail(parsed.error);
  return act((db, actor) => svc.updateRole(db, actor, Id.parse(id), parsed.data));
}

export async function deleteRole(id: string) {
  return act((db, actor) => svc.deleteRole(db, actor, Id.parse(id)));
}

export async function updateMember(userId: string, form: { name: string; email: string }) {
  const parsed = z.object({ name: Name, email: z.union([z.literal(''), Email]) }).safeParse(form);
  if (!parsed.success) return fieldFail(parsed.error);
  return act((db, actor) => svc.updateMember(db, actor, Id.parse(userId), { name: parsed.data.name, email: parsed.data.email || null }));
}

export async function resetMemberPassword(userId: string, password: string) {
  const parsed = Password.safeParse(password);
  if (!parsed.success) return { ok: false as const, error: parsed.error.issues[0].message, fieldErrors: { password: parsed.error.issues[0].message } };
  return act((db, actor) => svc.resetMemberPassword(db, actor, Id.parse(userId), parsed.data));
}

export async function removeMember(userId: string) {
  return act((db, actor) => svc.removeMember(db, actor, Id.parse(userId)));
}

// ── Production ──────────────────────────────────────────────────────────────

/** Custom batch size in units (null = a regular recipe batch). */
const CustomUnits = z.number().int('Whole units only.').min(1, 'Enter how many units to make.').max(1e8).nullable().optional();

export async function addForecast(input: { productId: string; batches: number; date: string; customUnits?: number | null }) {
  return act((db, actor) =>
    svc.addForecast(
      db,
      actor,
      z.object({ productId: Id, batches: z.number().int().min(1, 'Set at least one batch.').max(100000), date: IsoDate, customUnits: CustomUnits }).parse(input),
    ),
  );
}

export async function removeForecast(id: string) {
  return act((db, actor) => svc.removeForecast(db, actor, Id.parse(id)));
}

export async function restoreForecast(id: string) {
  return act((db, actor) => svc.restoreForecast(db, actor, Id.parse(id)));
}

const BatchFields = z.object({
  batchNo: z.string().trim().min(1, 'Enter a batch number.').max(40, 'Keep it under 40 characters.'),
  date: IsoDate,
  cases: z.number().int('Whole cases only.').min(0, "Can't be negative.").max(1e8),
  looseUnits: z.number().int('Whole units only.').min(0, "Can't be negative.").max(1e8),
  notes: z.string().max(500).optional(),
});

/** Production records one batch made; deducts the recipe (regular or custom-sized) from in-hand stock. */
export async function logBatch(form: {
  productId: string;
  forecastId?: string | null;
  customUnits?: number | null;
  batchNo: string;
  date: string;
  cases: number;
  looseUnits: number;
  notes?: string;
}) {
  const parsed = BatchFields.extend({ productId: Id, forecastId: Id.nullable().optional(), customUnits: CustomUnits }).safeParse(form);
  if (!parsed.success) return fieldFail(parsed.error);
  return act((db, actor) => svc.logBatch(db, actor, parsed.data));
}

/** Correct a batch record; stock isn't touched. */
export async function updateBatch(id: string, form: { batchNo: string; date: string; cases: number; looseUnits: number; notes?: string }) {
  const parsed = BatchFields.safeParse(form);
  if (!parsed.success) return fieldFail(parsed.error);
  return act((db, actor) => svc.updateBatch(db, actor, Id.parse(id), parsed.data));
}

/** Delete a batch record (Admin); the materials it used go back into in-hand stock. */
export async function deleteBatch(id: string) {
  return act((db, actor) => svc.deleteBatch(db, actor, Id.parse(id)));
}

// ── Purchasing ──────────────────────────────────────────────────────────────

const RequestNo = z.string().trim().min(1, 'Enter the request number.').max(40, 'Keep the number under 40 characters.');
const Grn = z.string().trim().min(1, 'Enter the GRN number.').max(60, 'Keep the GRN number under 60 characters.');
const Note = z.string().trim().max(300, 'Keep the note under 300 characters.');

/** Raise a PO with the materials and pack counts the user chose, numbered if the person may issue numbers. */
export async function createPO(lines: { ingredientId: string; packs: number }[], number?: string) {
  const Lines = z
    .array(z.object({ ingredientId: Id, packs: z.number().int('Request whole packs.').min(1, 'Request at least one pack.').max(100000) }))
    .min(1, 'Add at least one material to the request.')
    .max(1000);
  return act((db, actor) => svc.createPO(db, actor, Lines.parse(lines), number ? RequestNo.parse(number) : null));
}

/** Give a purchase request its number (an Admin, or whoever an Admin assigned). */
export async function issueRequestNo(id: string, number: string) {
  const parsed = z.object({ number: RequestNo }).safeParse({ number });
  if (!parsed.success) return fieldFail(parsed.error);
  return act((db, actor) => svc.issueRequestNo(db, actor, Id.parse(id), parsed.data.number));
}

/** Raw material ordering: kg of one recipe to be produced. */
export async function setProjection(productId: string, kg: number) {
  return act((db, actor) => svc.setProjection(db, actor, Id.parse(productId), Qty.parse(kg)));
}

/** Raw material ordering: set every recipe's projection back to 0. */
export async function clearProjection() {
  return act((db, actor) => svc.clearProjection(db, actor));
}

/** Receive the balance of everything still to arrive on a purchase request, under one GRN number. */
export async function receivePO(id: string, delivery: { grn: string; date?: string }) {
  const parsed = z.object({ grn: Grn, date: IsoDate.optional() }).safeParse({ grn: delivery?.grn, date: delivery?.date || undefined });
  if (!parsed.success) return fieldFail(parsed.error);
  return act((db, actor) => svc.receivePO(db, actor, Id.parse(id), parsed.data));
}

/** Receive one delivery of one item: what arrived, its GRN number, the day it arrived (today if left out), plus an optional note. */
export async function receivePOLine(id: string, ingredientId: string, qty: number, delivery: { grn: string; date?: string; note?: string }) {
  const parsed = z
    .object({ qty: z.number().finite().positive('Enter more than 0.').max(1e9), grn: Grn, note: Note.optional(), date: IsoDate.optional() })
    .safeParse({ qty, grn: delivery?.grn, note: delivery?.note, date: delivery?.date || undefined });
  if (!parsed.success) return fieldFail(parsed.error);
  const { qty: arrived, ...rest } = parsed.data;
  return act((db, actor) => svc.receivePOLine(db, actor, Id.parse(id), Id.parse(ingredientId), arrived, rest));
}

/** Write off the balance of one item (or, without an item, of the whole request): nothing more is coming. */
export async function forceClosePO(id: string, ingredientId: string | null, note?: string) {
  const parsed = z.object({ note: Note.optional() }).safeParse({ note });
  if (!parsed.success) return fieldFail(parsed.error);
  return act((db, actor) => svc.forceClosePO(db, actor, Id.parse(id), ingredientId === null ? null : Id.parse(ingredientId), parsed.data.note ?? null));
}

export async function deletePO(id: string) {
  return act((db, actor) => svc.deletePO(db, actor, Id.parse(id)));
}
