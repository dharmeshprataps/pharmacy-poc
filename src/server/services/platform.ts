import { randomUUID } from 'node:crypto'
import type { Db } from '../db'
import { newId, toJson, fromJson, withImmediate } from '../db'
import type { Actor, ServiceContext } from '../context'
import { assertPermission, businessDate } from '../context'
import { badRequest, conflict, forbidden, notFound } from '../../shared/errors'
import { isIsoDate, validateFiscalYear } from '../../shared/dates'
import { ROLES, listPermissions, permissionsForRole, type Permission, type Role } from '../../shared/permissions'
import { hashPassword, validatePassword } from '../auth'
import { writeAudit } from '../audit'

const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/
const GST_MODES = ['regular', 'composition', 'unregistered'] as const
export type GstMode = (typeof GST_MODES)[number]

export interface StoreConfigInput {
  name?: string
  legalName?: string | null
  address?: string | null
  city?: string | null
  state?: string | null
  stateCode?: string | null
  pincode?: string | null
  phone?: string | null
  email?: string | null
  gstin?: string | null
  gstMode?: GstMode
  drugLicenceNo?: string | null
  drugLicenceExpiry?: string | null
  fiscalYearStart?: string
  fiscalYearEnd?: string
  businessDate?: string
  receiptPrinter?: string | null
  receiptWidth?: '58mm' | '80mm' | 'a4'
}

export interface StoreRow {
  id: string
  code: string
  name: string
  legal_name: string | null
  address: string | null
  city: string | null
  state: string | null
  state_code: string | null
  pincode: string | null
  phone: string | null
  email: string | null
  gstin: string | null
  gst_mode: GstMode
  drug_licence_no: string | null
  drug_licence_expiry: string | null
  fiscal_year_start: string
  fiscal_year_end: string
  business_date: string
  receipt_printer: string | null
  receipt_width: string
  setup_complete: number
  created_at: string
  updated_at: string
}

export function getStoreRow(db: Db, storeId: string): StoreRow {
  const row = db.prepare('SELECT * FROM stores WHERE id = ?').get(storeId) as StoreRow | undefined
  if (!row) throw notFound('Store')
  return row
}

function normalizeGstMode(value: unknown): GstMode {
  if (!GST_MODES.includes(value as GstMode)) throw badRequest('INVALID_GST_MODE', 'GST mode must be regular, composition or unregistered')
  return value as GstMode
}

function normalizeStateCode(value: unknown): string {
  const s = String(value ?? '').trim()
  if (!/^[0-9]{2}$/.test(s)) throw badRequest('INVALID_STATE_CODE', 'State code must be two digits')
  if (s === '00' || s === '99') throw badRequest('INVALID_STATE_CODE', 'Choose a real GST state code')
  return s
}

function validateStoreFields(fields: {
  name: string
  stateCode: string
  gstMode: GstMode
  gstin: string | null
  drugLicenceNo: string | null
  drugLicenceExpiry: string | null
  fiscalYearStart: string
  fiscalYearEnd: string
  businessDate: string
}): void {
  if (!fields.name || fields.name.trim().length < 2) throw badRequest('VALIDATION_ERROR', 'Store name is required')
  normalizeStateCode(fields.stateCode)
  if (fields.gstMode === 'regular' || fields.gstMode === 'composition') {
    if (!fields.gstin || !GSTIN_RE.test(fields.gstin)) throw badRequest('INVALID_GSTIN', 'A valid 15-character GSTIN is required for a registered store')
    if (fields.gstin.slice(0, 2) !== fields.stateCode) throw badRequest('GSTIN_STATE_MISMATCH', 'The first two GSTIN digits must match the store state code')
  } else if (fields.gstin) {
    throw badRequest('INVALID_GST_CONFIGURATION', 'An unregistered store must not carry a GSTIN')
  }
  if (!fields.drugLicenceNo || fields.drugLicenceNo.trim().length < 3) throw badRequest('VALIDATION_ERROR', 'Drug licence number is required')
  if (!fields.drugLicenceExpiry || !isIsoDate(fields.drugLicenceExpiry)) throw badRequest('VALIDATION_ERROR', 'Drug licence expiry must be a real ISO date')
  try {
    validateFiscalYear(fields.fiscalYearStart, fields.fiscalYearEnd)
  } catch (e) {
    throw badRequest('INVALID_FISCAL_YEAR', (e as Error).message)
  }
  if (!isIsoDate(fields.businessDate)) throw badRequest('INVALID_BUSINESS_DATE', 'Business date must be a real ISO date')
  if (fields.businessDate < fields.fiscalYearStart || fields.businessDate > fields.fiscalYearEnd) {
    throw badRequest('BUSINESS_DATE_OUTSIDE_FISCAL_YEAR', 'Business date must fall within the fiscal year')
  }
}

export function getStoreSettings(db: Db, storeId: string): Record<string, unknown> {
  const rows = db.prepare('SELECT key, value_json FROM store_settings WHERE store_id = ?').all(storeId) as Array<{ key: string; value_json: string }>
  return Object.fromEntries(rows.map((r) => [r.key, fromJson(r.value_json, null)]))
}

export function setStoreSetting(db: Db, storeId: string, key: string, value: unknown, now: Date): void {
  db.prepare(
    `INSERT INTO store_settings(store_id, key, value_json, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(store_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(storeId, key, toJson(value), now.toISOString())
}

export function setupStatus(db: Db): { needsSetup: boolean; hasStore: boolean; hasUsers: boolean } {
  const stores = (db.prepare('SELECT COUNT(*) AS c FROM stores').get() as { c: number }).c
  const users = (db.prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number }).c
  return { needsSetup: stores === 0 || users === 0, hasStore: stores > 0, hasUsers: users > 0 }
}

export interface SetupInput {
  store: StoreConfigInput & { name: string; stateCode: string; gstMode?: GstMode; drugLicenceNo: string; drugLicenceExpiry: string; fiscalYearStart: string; fiscalYearEnd: string; businessDate: string }
  owner: { username: string; displayName: string; password: string }
  invoicePrefix?: string
  invoiceSeriesCode?: string
  receiptPrinter?: string
  receiptWidth?: '58mm' | '80mm' | 'a4'
}

export function normalizeInvoicePrefix(prefix: string): string {
  const p = prefix.trim().toUpperCase()
  if (!/^[A-Z0-9][A-Z0-9/-]{0,20}$/.test(p)) throw badRequest('INVALID_INVOICE_PREFIX', 'Invoice prefix may use letters, digits, hyphen and slash (max 21 chars)')
  return p
}

export function createFirstRun(db: Db, input: SetupInput, now: Date): { store: StoreRow; owner: { id: string; username: string }; invoiceSeriesId: string } {
  if (!setupStatus(db).needsSetup) throw conflict('ALREADY_SETUP', 'This installation has already been set up')
  const s = input.store
  if (!s) throw badRequest('VALIDATION_ERROR', 'Store details are required')
  const gstMode = normalizeGstMode(s.gstMode ?? 'regular')
  const stateCode = normalizeStateCode(s.stateCode)
  const gstin = s.gstin?.trim().toUpperCase() || null
  const fiscalStart = s.fiscalYearStart
  const fiscalEnd = s.fiscalYearEnd
  const businessDate = s.businessDate
  validateStoreFields({
    name: s.name,
    stateCode,
    gstMode,
    gstin,
    drugLicenceNo: s.drugLicenceNo ?? null,
    drugLicenceExpiry: s.drugLicenceExpiry ?? null,
    fiscalYearStart: fiscalStart,
    fiscalYearEnd: fiscalEnd,
    businessDate,
  })
  const ownerUsername = (input.owner?.username ?? '').trim().toLowerCase()
  if (!/^[a-z0-9][a-z0-9._-]{2,31}$/.test(ownerUsername)) throw badRequest('INVALID_USERNAME', 'Username must be 3–32 characters: lowercase letters, digits, dot, underscore or hyphen')
  if (!input.owner.displayName?.trim()) throw badRequest('VALIDATION_ERROR', 'Owner display name is required')
  const passwordHash = hashPassword(input.owner.password)
  const prefix = normalizeInvoicePrefix(input.invoicePrefix ?? 'INV')
  const fyLabel = validateFiscalYear(fiscalStart, fiscalEnd).label
  const seriesCode = (input.invoiceSeriesCode ?? 'MAIN').trim().toUpperCase()
  if (!/^[A-Z0-9_-]{2,20}$/.test(seriesCode)) throw badRequest('INVALID_SERIES_CODE', 'Series code must be 2–20 characters')
  const nowIso = now.toISOString()
  const storeId = newId()
  const ownerId = newId()
  const seriesId = newId()
  return withImmediate(db, () => {
    const check = setupStatus(db)
    if (!check.needsSetup) throw conflict('ALREADY_SETUP', 'This installation has already been set up')
    db.prepare(
      `INSERT INTO stores(id, code, name, legal_name, address, city, state, state_code, pincode, phone, email, gstin, gst_mode,
         drug_licence_no, drug_licence_expiry, fiscal_year_start, fiscal_year_end, business_date, receipt_printer, receipt_width, setup_complete, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    ).run(
      storeId,
      `STORE-${storeId.slice(0, 6).toUpperCase()}`,
      s.name.trim(),
      s.legalName?.trim() || null,
      s.address?.trim() || null,
      s.city?.trim() || null,
      s.state?.trim() || null,
      stateCode,
      s.pincode?.trim() || null,
      s.phone?.trim() || null,
      s.email?.trim() || null,
      gstin,
      gstMode,
      s.drugLicenceNo.trim(),
      s.drugLicenceExpiry,
      fiscalStart,
      fiscalEnd,
      businessDate,
      s.receiptPrinter?.trim() || null,
      s.receiptWidth ?? '80mm',
      nowIso,
      nowIso,
    )
    db.prepare('INSERT INTO invoice_series(id, store_id, code, prefix, next_number, fiscal_year, is_default, active, created_at) VALUES (?, ?, ?, ?, 1, ?, 1, 1, ?)').run(
      seriesId,
      storeId,
      seriesCode,
      prefix,
      fyLabel,
      nowIso,
    )
    db.prepare(
      `INSERT INTO users(id, username, display_name, password_hash, active, failed_attempts, must_change_password, created_at, updated_at)
       VALUES (?, ?, ?, ?, 1, 0, 0, ?, ?)`,
    ).run(ownerId, ownerUsername, input.owner.displayName.trim(), passwordHash, nowIso, nowIso)
    db.prepare('INSERT INTO user_stores(user_id, store_id, created_at) VALUES (?, ?, ?)').run(ownerId, storeId, nowIso)
    db.prepare('INSERT INTO user_roles(user_id, store_id, role) VALUES (?, ?, ?)').run(ownerId, storeId, 'owner')
    setStoreSetting(db, storeId, 'setup.completedAt', nowIso, now)
    setStoreSetting(db, storeId, 'currency', 'INR', now)
    setStoreSetting(db, storeId, 'gst.defaultInterState', false, now)
    writeAudit(db, {
      storeId,
      actorUserId: ownerId,
      action: 'setup.completed',
      entityType: 'store',
      entityId: storeId,
      after: { name: s.name, gstMode, invoicePrefix: prefix },
      now,
    })
    return { store: getStoreRow(db, storeId), owner: { id: ownerId, username: ownerUsername }, invoiceSeriesId: seriesId }
  })
}

export function getStore(ctx: ServiceContext): { store: StoreRow; settings: Record<string, unknown>; invoiceSeries: unknown[] } {
  assertPermission(ctx, 'store.read')
  const store = getStoreRow(ctx.db, ctx.actor.storeId)
  const invoiceSeries = ctx.db.prepare('SELECT * FROM invoice_series WHERE store_id = ? ORDER BY fiscal_year, code').all(ctx.actor.storeId)
  return { store, settings: getStoreSettings(ctx.db, ctx.actor.storeId), invoiceSeries }
}

export function updateStore(ctx: ServiceContext, input: StoreConfigInput): { store: StoreRow; settings: Record<string, unknown> } {
  assertPermission(ctx, 'store.manage')
  const before = getStoreRow(ctx.db, ctx.actor.storeId)
  const merged = {
    ...before,
    ...input,
    gstin: input.gstin === undefined ? before.gstin : input.gstin?.trim().toUpperCase() || null,
    gst_mode: input.gstMode ?? before.gst_mode,
    state_code: input.stateCode ?? before.state_code ?? '',
    drug_licence_no: input.drugLicenceNo === undefined ? before.drug_licence_no : input.drugLicenceNo,
    drug_licence_expiry: input.drugLicenceExpiry === undefined ? before.drug_licence_expiry : input.drugLicenceExpiry,
    fiscal_year_start: input.fiscalYearStart ?? before.fiscal_year_start,
    fiscal_year_end: input.fiscalYearEnd ?? before.fiscal_year_end,
    business_date: input.businessDate ?? before.business_date,
    receipt_width: input.receiptWidth ?? before.receipt_width,
  }
  validateStoreFields({
    name: merged.name,
    stateCode: merged.state_code,
    gstMode: merged.gst_mode,
    gstin: merged.gstin,
    drugLicenceNo: merged.drug_licence_no,
    drugLicenceExpiry: merged.drug_licence_expiry,
    fiscalYearStart: merged.fiscal_year_start,
    fiscalYearEnd: merged.fiscal_year_end,
    businessDate: merged.business_date,
  })
  const nowIso = ctx.now().toISOString()
  ctx.db
    .prepare(
      `UPDATE stores SET name = ?, legal_name = ?, address = ?, city = ?, state = ?, state_code = ?, pincode = ?, phone = ?, email = ?, gstin = ?, gst_mode = ?,
       drug_licence_no = ?, drug_licence_expiry = ?, fiscal_year_start = ?, fiscal_year_end = ?, business_date = ?, receipt_printer = ?, receipt_width = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(
      merged.name.trim(),
      merged.legal_name ?? null,
      merged.address ?? null,
      merged.city ?? null,
      merged.state ?? null,
      merged.state_code,
      merged.pincode ?? null,
      merged.phone ?? null,
      merged.email ?? null,
      merged.gstin ?? null,
      merged.gst_mode,
      merged.drug_licence_no ?? null,
      merged.drug_licence_expiry ?? null,
      merged.fiscal_year_start,
      merged.fiscal_year_end,
      merged.business_date,
      merged.receipt_printer ?? null,
      merged.receipt_width,
      nowIso,
      ctx.actor.storeId,
    )
  writeAudit(ctx.db, {
    storeId: ctx.actor.storeId,
    actorUserId: ctx.actor.userId,
    action: 'store.updated',
    entityType: 'store',
    entityId: ctx.actor.storeId,
    before: {
      name: before.name,
      legal_name: before.legal_name,
      address: before.address,
      city: before.city,
      state: before.state,
      state_code: before.state_code,
      pincode: before.pincode,
      phone: before.phone,
      email: before.email,
      gstin: before.gstin,
      gst_mode: before.gst_mode,
      drug_licence_no: before.drug_licence_no,
      drug_licence_expiry: before.drug_licence_expiry,
      business_date: before.business_date,
      fiscal_year_start: before.fiscal_year_start,
      fiscal_year_end: before.fiscal_year_end,
      receipt_printer: before.receipt_printer,
      receipt_width: before.receipt_width,
    },
    after: {
      name: merged.name,
      legal_name: merged.legal_name ?? null,
      address: merged.address ?? null,
      city: merged.city ?? null,
      state: merged.state ?? null,
      state_code: merged.state_code,
      pincode: merged.pincode ?? null,
      phone: merged.phone ?? null,
      email: merged.email ?? null,
      gstin: merged.gstin ?? null,
      gst_mode: merged.gst_mode,
      drug_licence_no: merged.drug_licence_no ?? null,
      drug_licence_expiry: merged.drug_licence_expiry ?? null,
      business_date: merged.business_date,
      fiscal_year_start: merged.fiscal_year_start,
      fiscal_year_end: merged.fiscal_year_end,
      receipt_printer: merged.receipt_printer ?? null,
      receipt_width: merged.receipt_width,
    },
    now: ctx.now(),
  })
  return { store: getStoreRow(ctx.db, ctx.actor.storeId), settings: getStoreSettings(ctx.db, ctx.actor.storeId) }
}

export function listInvoiceSeries(ctx: ServiceContext): unknown[] {
  assertPermission(ctx, 'store.read')
  return ctx.db.prepare('SELECT * FROM invoice_series WHERE store_id = ? ORDER BY fiscal_year, code').all(ctx.actor.storeId)
}

export interface InvoiceSeriesInput {
  code: string
  prefix: string
  fiscalYear: string
  isDefault?: boolean
  active?: boolean
}

export function createInvoiceSeries(ctx: ServiceContext, input: InvoiceSeriesInput): Record<string, unknown> {
  assertPermission(ctx, 'invoice_series.manage')
  const code = input.code.trim().toUpperCase()
  if (!/^[A-Z0-9_-]{2,20}$/.test(code)) throw badRequest('INVALID_SERIES_CODE', 'Series code must be 2–20 characters')
  const prefix = normalizeInvoicePrefix(input.prefix)
  if (!/^\d{4}-\d{2}$/.test(input.fiscalYear)) throw badRequest('INVALID_FISCAL_YEAR', 'Fiscal year must look like 2026-27')
  const startYear = Number(input.fiscalYear.slice(0, 4))
  if (input.fiscalYear !== `${startYear}-${String(startYear + 1).slice(-2)}`) throw badRequest('INVALID_FISCAL_YEAR', 'Fiscal year label is not a valid Indian fiscal year')
  const existing = ctx.db.prepare('SELECT id FROM invoice_series WHERE store_id = ? AND code = ? AND fiscal_year = ?').get(ctx.actor.storeId, code, input.fiscalYear)
  if (existing) throw conflict('DUPLICATE_SERIES', 'An invoice series with that code already exists for the fiscal year')
  const id = newId()
  const nowIso = ctx.now().toISOString()
  const isDefault = input.isDefault ? 1 : 0
  if (isDefault) ctx.db.prepare('UPDATE invoice_series SET is_default = 0 WHERE store_id = ? AND fiscal_year = ?').run(ctx.actor.storeId, input.fiscalYear)
  ctx.db
    .prepare('INSERT INTO invoice_series(id, store_id, code, prefix, next_number, fiscal_year, is_default, active, created_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)')
    .run(id, ctx.actor.storeId, code, prefix, input.fiscalYear, isDefault, input.active === false ? 0 : 1, nowIso)
  writeAudit(ctx.db, {
    storeId: ctx.actor.storeId,
    actorUserId: ctx.actor.userId,
    action: 'invoice_series.created',
    entityType: 'invoice_series',
    entityId: id,
    after: { code, prefix, fiscalYear: input.fiscalYear, isDefault },
    now: ctx.now(),
  })
  return ctx.db.prepare('SELECT * FROM invoice_series WHERE id = ?').get(id) as Record<string, unknown>
}

export function listUsers(ctx: ServiceContext): unknown[] {
  assertPermission(ctx, 'users.manage')
  const users = ctx.db
    .prepare(
      `SELECT u.id, u.username, u.display_name, u.active, u.must_change_password, u.created_at, u.updated_at
       FROM users u JOIN user_stores us ON us.user_id = u.id AND us.store_id = ?
       ORDER BY u.display_name, u.username`,
    )
    .all(ctx.actor.storeId) as Array<{ id: string }>
  return users.map((u) => {
    const roles = ctx.db.prepare('SELECT role FROM user_roles WHERE user_id = ? AND store_id = ?').all(u.id, ctx.actor.storeId) as Array<{ role: string }>
    const stores = ctx.db.prepare('SELECT store_id FROM user_stores WHERE user_id = ?').all(u.id) as Array<{ store_id: string }>
    return { ...u, roles: roles.map((r) => r.role), storeIds: stores.map((s) => s.store_id) }
  })
}

export interface CreateUserInput {
  username: string
  displayName: string
  password: string
  roles: string[]
}

export function createUser(ctx: ServiceContext, input: CreateUserInput): Record<string, unknown> {
  assertPermission(ctx, 'users.manage')
  const username = (input.username ?? '').trim().toLowerCase()
  if (!/^[a-z0-9][a-z0-9._-]{2,31}$/.test(username)) throw badRequest('INVALID_USERNAME', 'Username must be 3–32 characters: lowercase letters, digits, dot, underscore or hyphen')
  if (!input.displayName?.trim()) throw badRequest('VALIDATION_ERROR', 'Display name is required')
  const roles = [...new Set(input.roles ?? [])]
  if (roles.length === 0) throw badRequest('VALIDATION_ERROR', 'At least one role is required')
  for (const r of roles) if (!(ROLES as readonly string[]).includes(r)) throw badRequest('INVALID_ROLE', `Unknown role: ${r}`)
  if (ctx.db.prepare('SELECT id FROM users WHERE username = ?').get(username)) throw conflict('DUPLICATE_USERNAME', 'That username is already in use')
  const passwordHash = hashPassword(input.password)
  const id = newId()
  const nowIso = ctx.now().toISOString()
  ctx.db.prepare('INSERT INTO users(id, username, display_name, password_hash, active, must_change_password, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1, ?, ?)').run(id, username, input.displayName.trim(), passwordHash, nowIso, nowIso)
  ctx.db.prepare('INSERT INTO user_stores(user_id, store_id, created_at) VALUES (?, ?, ?)').run(id, ctx.actor.storeId, nowIso)
  for (const role of roles) ctx.db.prepare('INSERT INTO user_roles(user_id, store_id, role) VALUES (?, ?, ?)').run(id, ctx.actor.storeId, role)
  writeAudit(ctx.db, {
    storeId: ctx.actor.storeId,
    actorUserId: ctx.actor.userId,
    action: 'user.created',
    entityType: 'user',
    entityId: id,
    after: { username, roles },
    now: ctx.now(),
  })
  return { id, username, displayName: input.displayName.trim(), roles, storeIds: [ctx.actor.storeId], active: true }
}

export function updateUserRoles(ctx: ServiceContext, userId: string, rolesInput: string[]): Record<string, unknown> {
  assertPermission(ctx, 'users.manage')
  const user = ctx.db.prepare('SELECT id, username FROM users WHERE id = ?').get(userId) as { id: string; username: string } | undefined
  if (!user) throw notFound('User')
  const access = ctx.db.prepare('SELECT 1 AS ok FROM user_stores WHERE user_id = ? AND store_id = ?').get(userId, ctx.actor.storeId)
  if (!access) throw notFound('User in this store')
  const roles = [...new Set(rolesInput ?? [])]
  if (roles.length === 0) throw badRequest('VALIDATION_ERROR', 'At least one role is required')
  for (const r of roles) if (!(ROLES as readonly string[]).includes(r)) throw badRequest('INVALID_ROLE', `Unknown role: ${r}`)
  const beforeRows = ctx.db.prepare('SELECT role FROM user_roles WHERE user_id = ? AND store_id = ?').all(userId, ctx.actor.storeId) as Array<{ role: string }>
  const before = beforeRows.map((r) => r.role).sort()
  if (before.includes('owner') && !roles.includes('owner')) {
    const owners = ctx.db
      .prepare("SELECT COUNT(*) AS c FROM user_roles ur JOIN users u ON u.id = ur.user_id WHERE ur.store_id = ? AND ur.role = 'owner' AND u.active = 1")
      .get(ctx.actor.storeId) as { c: number }
    if (owners.c <= 1) throw conflict('LAST_OWNER', 'At least one active owner must remain')
  }
  ctx.db.prepare('DELETE FROM user_roles WHERE user_id = ? AND store_id = ?').run(userId, ctx.actor.storeId)
  for (const role of roles) ctx.db.prepare('INSERT INTO user_roles(user_id, store_id, role) VALUES (?, ?, ?)').run(userId, ctx.actor.storeId, role)
  writeAudit(ctx.db, {
    storeId: ctx.actor.storeId,
    actorUserId: ctx.actor.userId,
    action: 'user.roles.updated',
    entityType: 'user',
    entityId: userId,
    before: { roles: before },
    after: { roles: [...roles].sort() },
    now: ctx.now(),
  })
  return { id: userId, username: user.username, roles }
}

export function resetUserPassword(ctx: ServiceContext, userId: string, newPassword: string): void {
  assertPermission(ctx, 'users.manage')
  const user = ctx.db.prepare('SELECT id FROM users WHERE id = ?').get(userId) as { id: string } | undefined
  if (!user) throw notFound('User')
  const access = ctx.db.prepare('SELECT 1 AS ok FROM user_stores WHERE user_id = ? AND store_id = ?').get(userId, ctx.actor.storeId)
  if (!access) throw notFound('User in this store')
  validatePassword(newPassword)
  ctx.db.prepare('UPDATE users SET password_hash = ?, must_change_password = 1, failed_attempts = 0, locked_until = NULL, updated_at = ? WHERE id = ?').run(hashPassword(newPassword), ctx.now().toISOString(), userId)
  ctx.db.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(ctx.now().toISOString(), userId)
  writeAudit(ctx.db, {
    storeId: ctx.actor.storeId,
    actorUserId: ctx.actor.userId,
    action: 'user.password.reset',
    entityType: 'user',
    entityId: userId,
    now: ctx.now(),
  })
}

export function getRoleMatrix(): Record<string, Permission[]> {
  return Object.fromEntries(ROLES.map((r) => [r, [...permissionsForRole(r)]]))
}

export function getBusinessDateFor(db: Db, storeId: string): string {
  return getStoreRow(db, storeId).business_date
}

/** Allocate the next invoice number inside the caller's transaction. */
export function allocateInvoiceNumber(
  db: Db,
  storeId: string,
  businessDateIso: string,
): { seriesCode: string; seriesId: string; invoiceNumber: number; invoiceNo: string; prefix: string } {
  const d = new Date(`${businessDateIso}T00:00:00Z`)
  const y = d.getUTCFullYear()
  const m = d.getUTCMonth() + 1
  const startYear = m >= 4 ? y : y - 1
  const fyLabel = `${startYear}-${String(startYear + 1).slice(-2)}`
  const series = db
    .prepare('SELECT * FROM invoice_series WHERE store_id = ? AND fiscal_year = ? AND active = 1 ORDER BY is_default DESC, code LIMIT 1')
    .get(storeId, fyLabel) as { id: string; code: string; prefix: string; next_number: number; fiscal_year: string } | undefined
  if (!series) throw badRequest('NO_INVOICE_SERIES', `No active invoice series exists for fiscal year ${fyLabel}. Configure one in Settings.`)
  const number = series.next_number
  const invoiceNo = `${series.prefix}${String(number).padStart(4, '0')}`
  const result = db.prepare('UPDATE invoice_series SET next_number = next_number + 1 WHERE id = ? AND next_number = ?').run(series.id, number)
  if (result.changes !== 1) throw conflict('INVOICE_SEQUENCE_CONFLICT', 'Invoice sequence changed concurrently; retry the operation')
  return { seriesCode: series.code, seriesId: series.id, invoiceNumber: number, invoiceNo, prefix: series.prefix }
}

export function sellerSnapshot(db: Db, storeId: string): Record<string, unknown> {
  const s = getStoreRow(db, storeId)
  return {
    name: s.name,
    legalName: s.legal_name,
    address: s.address,
    city: s.city,
    state: s.state,
    stateCode: s.state_code,
    pincode: s.pincode,
    phone: s.phone,
    email: s.email,
    gstin: s.gstin,
    gstMode: s.gst_mode,
    drugLicenceNo: s.drug_licence_no,
  }
}

export { businessDate }
