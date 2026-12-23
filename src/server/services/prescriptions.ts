/**
 * Prescription capture, pharmacist verification, protected attachment access
 * and the Schedule H1 register (RX-01..RX-04, SYS-05).
 *
 * Contract:
 * - POST /api/prescriptions { patient:{name,age?,gender?,phone?,address?},
 *     prescriber:{name,regNo?,address?}, rxDate:'YYYY-MM-DD', reference,
 *     notes?, lines:[{productId, authorizedQtyBase, prescribedText?,
 *     refillsAllowed?, matchStatus?}], attachment?:{base64,mime,filename?} }
 *   Capture is allowed for any `sale.create` holder (counter staff). The
 *   prescription starts `captured` and cannot be dispensed until a pharmacist
 *   (or an actor holding `rx.verify`) verifies the line(s).
 *   `reference` is required so the H1 register always carries a prescription
 *   reference. Attachments are encrypted at rest by services/attachments.ts
 *   (kind `prescription`) with retention metadata (default rxDate + 36 months,
 *   configurable via store setting `rx.retentionMonths` / `rx.retentionUntil`).
 * - POST /api/prescriptions/:id/verify { lineIds?: string[] } (rx.verify)
 *   Verifies the selected lines (default: all). Every selected line must have
 *   match_status `matched` and a product that exists; lines flagged `mismatch`
 *   or `unverified` block verification with RX_LINE_MISMATCH. Verification
 *   records verified_by/verified_at per line and on the prescription.
 * - GET /api/prescriptions/:id/attachment (rx.attachment.read) returns the
 *   decrypted bytes as base64 + metadata and writes an `attachment.read` audit
 *   event. Cashiers (no rx.attachment.read) get 403 before decryption.
 * - GET /api/prescriptions, GET /api/prescriptions/:id: `rx.read` holders get
 *   the full patient/prescriber record; other `sale.create` holders (cashier)
 *   get a status-only view (no patient/prescriber/address/reference).
 * - GET /api/h1-register?from&to&format=json|csv (rx.read; CSV also requires
 *   rx.export) returns posted-sale H1 entries chronologically; read/export is
 *   audited (`h1.register.read` / `h1.register.export`). Voided sales are
 *   excluded from the current register export; their append-only rows and the
 *   void audit trail remain in the database. CSV cells are quoted, and cells
 *   starting with a spreadsheet formula trigger (= + - @) are prefixed with an
 *   apostrophe (formula-injection neutralization); JSON keeps raw values.
 *
 * Quantity model (RX-04): a line authorizes `authorized_qty_base` per fill and
 * allows `refills_allowed` additional fills, so the cumulative maximum is
 * `authorized_qty_base * (1 + refills_allowed)`. `fulfilled_qty_base` is
 * cumulative across visits; remaining = cumulative maximum - fulfilled.
 * `refills_used` counts started repeat fills. Prescription status is derived
 * in the sale service: verified → partially_fulfilled → fulfilled.
 */
import { z } from 'zod'
import type { Db } from '../db'
import { newId, withImmediate } from '../db'
import type { ServiceContext } from '../context'
import { assertPermission } from '../context'
import { writeAudit } from '../audit'
import { badRequest, conflict, forbidden, notFound } from '../../shared/errors'
import { isIsoDate } from '../../shared/dates'
import { getStoreSettings } from './platform'
import { saveAttachment } from './attachments'
import { readPrescriptionAttachment } from './attachments'
import { getProduct } from './inventory-core'
import type { Permission } from '../../shared/permissions'
import { listSubstitutionsForPrescription } from './composition-reference'

export const prescriptionCreateSchema = z.object({
  patient: z.object({
    name: z.string().trim().min(1).max(120),
    age: z.number().int().min(0).max(150).optional().nullable(),
    gender: z.string().trim().max(20).optional().nullable(),
    phone: z.string().trim().max(30).optional().nullable(),
    address: z.string().trim().max(500).optional().nullable(),
  }),
  prescriber: z.object({
    name: z.string().trim().min(1).max(120),
    regNo: z.string().trim().max(60).optional().nullable(),
    address: z.string().trim().max(500).optional().nullable(),
  }),
  rxDate: z.string().trim().length(10),
  reference: z.string().trim().min(1).max(120),
  notes: z.string().trim().max(1000).optional(),
  lines: z
    .array(
      z.object({
        productId: z.string().trim().min(1),
        authorizedQtyBase: z.number().int().positive(),
        prescribedText: z.string().trim().max(500).optional().nullable(),
        refillsAllowed: z.number().int().min(0).max(50).optional(),
        matchStatus: z.enum(['matched', 'mismatch', 'unverified']).optional(),
      }),
    )
    .min(1)
    .max(100),
  attachment: z
    .object({
      base64: z.string().min(1),
      mime: z.string().trim().min(1).max(80),
      filename: z.string().trim().max(200).optional().nullable(),
    })
    .optional(),
})

export const prescriptionVerifySchema = z.object({
  lineIds: z.array(z.string().trim().min(1)).min(1).optional(),
})

export type PrescriptionCreateRequest = z.infer<typeof prescriptionCreateSchema>
export type PrescriptionVerifyRequest = z.infer<typeof prescriptionVerifySchema>

interface PrescriptionRow {
  id: string
  store_id: string
  patient_name: string
  patient_age: number | null
  patient_gender: string | null
  patient_phone: string | null
  patient_address: string | null
  prescriber_name: string
  prescriber_reg_no: string | null
  prescriber_address: string | null
  rx_date: string
  reference: string | null
  attachment_id: string | null
  status: 'captured' | 'verified' | 'partially_fulfilled' | 'fulfilled' | 'rejected'
  verified_by: string | null
  verified_at: string | null
  notes: string | null
  created_by: string
  created_at: string
  updated_at: string
}

interface PrescriptionLineRow {
  id: string
  prescription_id: string
  product_id: string
  prescribed_text: string | null
  authorized_qty_base: number
  fulfilled_qty_base: number
  refills_allowed: number
  refills_used: number
  match_status: 'matched' | 'mismatch' | 'unverified'
  verified_by: string | null
  verified_at: string | null
  created_at: string
}

interface AttachmentMetaRow {
  id: string
  kind: string
  original_name: string | null
  mime: string
  size_bytes: number
  sha256: string
  retention_until: string | null
  created_at: string
}

/** Total base units authorized over all fills for a prescription line. */
export function rxLineTotalAuthorized(line: Pick<PrescriptionLineRow, 'authorized_qty_base' | 'refills_allowed'>): number {
  return line.authorized_qty_base * (1 + Math.max(0, line.refills_allowed))
}

/** Remaining base units that may still be dispensed against a prescription line. */
export function rxLineRemainingQty(line: Pick<PrescriptionLineRow, 'authorized_qty_base' | 'fulfilled_qty_base' | 'refills_allowed'>): number {
  return Math.max(0, rxLineTotalAuthorized(line) - line.fulfilled_qty_base)
}

function requireAnyPermission(ctx: Pick<ServiceContext, 'actor'>, permissions: Permission[]): void {
  if (!permissions.some((p) => ctx.actor.permissions.has(p))) {
    throw forbidden(`Missing permission: ${permissions.join(' or ')}`, { permission: permissions[0] })
  }
}

function getPrescriptionRow(db: Db, storeId: string, id: string): PrescriptionRow {
  const row = db.prepare('SELECT * FROM prescriptions WHERE id = ? AND store_id = ?').get(id, storeId) as PrescriptionRow | undefined
  if (!row) throw notFound('Prescription')
  return row
}

function getPrescriptionLines(db: Db, id: string): PrescriptionLineRow[] {
  return db.prepare('SELECT * FROM prescription_lines WHERE prescription_id = ? ORDER BY rowid').all(id) as unknown as PrescriptionLineRow[]
}

function attachmentMetaFor(db: Db, storeId: string, attachmentId: string | null): Record<string, any> | null {
  if (!attachmentId) return null
  const meta = db.prepare('SELECT * FROM attachments WHERE id = ? AND store_id = ?').get(attachmentId, storeId) as AttachmentMetaRow | undefined
  if (!meta) return null
  return {
    id: meta.id,
    mime: meta.mime,
    filename: meta.original_name,
    sizeBytes: meta.size_bytes,
    sha256: meta.sha256,
    retentionUntil: meta.retention_until,
    createdAt: meta.created_at,
  }
}

function lineView(db: Db, storeId: string, line: PrescriptionLineRow): Record<string, any> {
  const product = db.prepare('SELECT id, sku_code, name, strength, pack_label FROM products WHERE id = ? AND store_id = ?').get(line.product_id, storeId) as
    | { id: string; sku_code: string; name: string; strength: string | null; pack_label: string }
    | undefined
  return {
    ...line,
    product: product ? { id: product.id, skuCode: product.sku_code, name: product.name, strength: product.strength, packLabel: product.pack_label } : null,
    total_authorized_qty_base: rxLineTotalAuthorized(line),
    remaining_qty_base: rxLineRemainingQty(line),
  }
}

function fullPrescriptionView(db: Db, storeId: string, row: PrescriptionRow): Record<string, any> {
  const substitutions = listSubstitutionsForPrescription(db, storeId, row.id)
  const lines = getPrescriptionLines(db, row.id).map((l) => ({
    ...lineView(db, storeId, l),
    // MD-06: original request + chosen product + prescriber approval + pharmacist verification + dispense references.
    substitutions: substitutions.filter((sub) => sub.prescriptionLineId === l.id),
  }))
  return {
    ...row,
    lines,
    substitutions,
    attachment: attachmentMetaFor(db, storeId, row.attachment_id),
    access: 'full',
  }
}

/** Cashier-safe view: status and line fulfilment only; no patient/prescriber PII. */
function statusPrescriptionView(db: Db, _storeId: string, row: PrescriptionRow): Record<string, any> {
  const lines = getPrescriptionLines(db, row.id).map((l) => ({
    id: l.id,
    product_id: l.product_id,
    match_status: l.match_status,
    authorized_qty_base: l.authorized_qty_base,
    fulfilled_qty_base: l.fulfilled_qty_base,
    remaining_qty_base: rxLineRemainingQty(l),
    refills_allowed: l.refills_allowed,
    refills_used: l.refills_used,
    verified: Boolean(l.verified_at),
  }))
  return {
    id: row.id,
    status: row.status,
    rx_date: row.rx_date,
    line_count: lines.length,
    lines,
    access: 'status',
  }
}

function addMonthsIso(isoDate: string, months: number): string {
  const [y, m, d] = isoDate.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  dt.setUTCMonth(dt.getUTCMonth() + months)
  return dt.toISOString().slice(0, 10)
}

function retentionUntilFor(settings: Record<string, unknown>, rxDate: string): string {
  const fixed = settings['rx.retentionUntil']
  if (typeof fixed === 'string' && isIsoDate(fixed)) return fixed
  const rawMonths = settings['rx.retentionMonths']
  const months = typeof rawMonths === 'number' && Number.isInteger(rawMonths) && rawMonths > 0 ? rawMonths : 36
  return addMonthsIso(rxDate, months)
}

function decodeAttachment(input: { base64: string; mime: string; filename?: string | null }): { bytes: Buffer; mime: string; filename: string | null } {
  let base64 = input.base64.trim()
  let mime = input.mime.trim().toLowerCase()
  const dataUrl = /^data:([^;,]+);base64,([\s\S]*)$/.exec(base64)
  if (dataUrl) {
    mime = dataUrl[1].trim().toLowerCase()
    base64 = dataUrl[2]
  }
  const compact = base64.replace(/\s+/g, '')
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) throw badRequest('INVALID_ATTACHMENT', 'Attachment must be base64 encoded')
  const bytes = Buffer.from(compact, 'base64')
  if (bytes.length === 0) throw badRequest('EMPTY_ATTACHMENT', 'The attachment is empty')
  return { bytes, mime, filename: input.filename?.trim() || null }
}

/** POST /api/prescriptions — capture a prescription (optionally with an encrypted image). */
export function createPrescription(ctx: ServiceContext, input: PrescriptionCreateRequest): Record<string, any> {
  assertPermission(ctx, 'sale.create')
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const now = ctx.now()
    const nowStr = now.toISOString()
    if (!isIsoDate(input.rxDate)) throw badRequest('VALIDATION_ERROR', 'rxDate must be a real ISO date (YYYY-MM-DD)')
    if (!input.reference || !input.reference.trim()) throw badRequest('VALIDATION_ERROR', 'A prescription reference is required')
    if (!input.patient?.name?.trim()) throw badRequest('VALIDATION_ERROR', 'Patient name is required')
    if (!input.prescriber?.name?.trim()) throw badRequest('VALIDATION_ERROR', 'Prescriber name is required')
    if (!input.lines || input.lines.length === 0) throw badRequest('VALIDATION_ERROR', 'At least one prescription line is required')
    const seenProducts = new Set<string>()
    for (const line of input.lines) {
      if (!Number.isInteger(line.authorizedQtyBase) || line.authorizedQtyBase <= 0) {
        throw badRequest('VALIDATION_ERROR', 'Each prescription line needs a positive whole-number authorized base quantity', { productId: line.productId })
      }
      if (seenProducts.has(line.productId)) {
        throw badRequest('DUPLICATE_RX_LINE', 'A product can appear only once on a prescription', { productId: line.productId })
      }
      seenProducts.add(line.productId)
      // Product must exist in this store; archived products may still be captured for history.
      getProduct(db, storeId, line.productId)
    }
    const rxId = newId()
    db.prepare(
      `INSERT INTO prescriptions(id, store_id, patient_name, patient_age, patient_gender, patient_phone, patient_address, prescriber_name, prescriber_reg_no,
         prescriber_address, rx_date, reference, attachment_id, status, verified_by, verified_at, notes, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'captured', NULL, NULL, ?, ?, ?, ?)`,
    ).run(
      rxId,
      storeId,
      input.patient.name.trim(),
      input.patient.age ?? null,
      input.patient.gender?.trim() || null,
      input.patient.phone?.trim() || null,
      input.patient.address?.trim() || null,
      input.prescriber.name.trim(),
      input.prescriber.regNo?.trim() || null,
      input.prescriber.address?.trim() || null,
      input.rxDate,
      input.reference.trim(),
      input.notes?.trim() || null,
      ctx.actor.userId,
      nowStr,
      nowStr,
    )
    for (const line of input.lines) {
      db.prepare(
        `INSERT INTO prescription_lines(id, prescription_id, product_id, prescribed_text, authorized_qty_base, fulfilled_qty_base, refills_allowed, refills_used,
           match_status, verified_by, verified_at, created_at)
         VALUES (?, ?, ?, ?, ?, 0, ?, 0, ?, NULL, NULL, ?)`,
      ).run(
        newId(),
        rxId,
        line.productId,
        line.prescribedText?.trim() || null,
        line.authorizedQtyBase,
        line.refillsAllowed ?? 0,
        line.matchStatus ?? 'matched',
        nowStr,
      )
    }
    if (input.attachment) {
      const decoded = decodeAttachment(input.attachment)
      const settings = getStoreSettings(db, storeId)
      const saved = saveAttachment(db, {
        storeId,
        kind: 'prescription',
        refType: 'prescription',
        refId: rxId,
        originalName: decoded.filename,
        mime: decoded.mime,
        bytes: decoded.bytes,
        retentionUntil: retentionUntilFor(settings, input.rxDate),
        uploadedBy: ctx.actor.userId,
        now,
        dataDir: ctx.dataDir,
      })
      db.prepare('UPDATE prescriptions SET attachment_id = ? WHERE id = ?').run(saved.id, rxId)
    }
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'prescription.created',
      entityType: 'prescription',
      entityId: rxId,
      after: { rxDate: input.rxDate, lineCount: input.lines.length, hasAttachment: Boolean(input.attachment) },
      now,
    })
    return fullPrescriptionView(db, storeId, getPrescriptionRow(db, storeId, rxId))
  })
}

export interface PrescriptionListQuery {
  status?: string
  from?: string
  to?: string
  q?: string
  limit?: number
  offset?: number
}

/** GET /api/prescriptions — filtered, paginated list; cashier sees status-only fields. */
export function listPrescriptions(
  ctx: ServiceContext,
  query: PrescriptionListQuery = {},
): { items: Array<Record<string, any>>; total: number; limit: number; offset: number } {
  requireAnyPermission(ctx, ['rx.read', 'sale.create'])
  const canReadRx = ctx.actor.permissions.has('rx.read')
  const where: string[] = ['store_id = ?']
  const params: unknown[] = [ctx.actor.storeId]
  if (query.status) {
    if (!['captured', 'verified', 'partially_fulfilled', 'fulfilled', 'rejected'].includes(query.status)) {
      throw badRequest('VALIDATION_ERROR', 'Unknown prescription status filter')
    }
    where.push('status = ?')
    params.push(query.status)
  }
  if (query.from) {
    if (!isIsoDate(query.from)) throw badRequest('VALIDATION_ERROR', 'from must be a real ISO date (YYYY-MM-DD)')
    where.push('rx_date >= ?')
    params.push(query.from)
  }
  if (query.to) {
    if (!isIsoDate(query.to)) throw badRequest('VALIDATION_ERROR', 'to must be a real ISO date (YYYY-MM-DD)')
    where.push('rx_date <= ?')
    params.push(query.to)
  }
  if (query.q && canReadRx) {
    where.push('(patient_name LIKE ? OR prescriber_name LIKE ? OR reference LIKE ?)')
    const like = `%${query.q}%`
    params.push(like, like, like)
  }
  const whereSql = where.join(' AND ')
  const total = (ctx.db.prepare(`SELECT COUNT(*) AS c FROM prescriptions WHERE ${whereSql}`).get(...(params as never[])) as { c: number }).c
  const rawLimit = Number(query.limit ?? 50)
  const rawOffset = Number(query.offset ?? 0)
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 200) : 50
  const offset = Number.isFinite(rawOffset) ? Math.max(Math.trunc(rawOffset), 0) : 0
  const rows = ctx.db
    .prepare(`SELECT * FROM prescriptions WHERE ${whereSql} ORDER BY rx_date DESC, created_at DESC, id DESC LIMIT ? OFFSET ?`)
    .all(...(params as never[]), limit, offset) as unknown as PrescriptionRow[]
  const items = rows.map((row) => (canReadRx ? fullPrescriptionView(ctx.db, ctx.actor.storeId, row) : statusPrescriptionView(ctx.db, ctx.actor.storeId, row)))
  return { items, total, limit, offset }
}

/** GET /api/prescriptions/:id — full detail for rx.read, status-only for cashiers. */
export function getPrescription(ctx: ServiceContext, id: string): Record<string, any> {
  requireAnyPermission(ctx, ['rx.read', 'sale.create'])
  const row = getPrescriptionRow(ctx.db, ctx.actor.storeId, id)
  return ctx.actor.permissions.has('rx.read') ? fullPrescriptionView(ctx.db, ctx.actor.storeId, row) : statusPrescriptionView(ctx.db, ctx.actor.storeId, row)
}

/**
 * POST /api/prescriptions/:id/verify — pharmacist verification of the selected
 * (or all) lines. Mismatched/unverified lines block with RX_LINE_MISMATCH.
 */
export function verifyPrescription(ctx: ServiceContext, id: string, input: PrescriptionVerifyRequest = {}): Record<string, any> {
  assertPermission(ctx, 'rx.verify')
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const now = ctx.now()
    const nowStr = now.toISOString()
    const rx = getPrescriptionRow(db, storeId, id)
    if (rx.status === 'rejected') throw conflict('RX_REJECTED', 'A rejected prescription cannot be verified')
    if (rx.status === 'fulfilled') throw conflict('RX_ALREADY_FULFILLED', 'This prescription has been fully dispensed', { prescriptionId: id })
    const lines = getPrescriptionLines(db, id)
    if (lines.length === 0) throw badRequest('EMPTY_PRESCRIPTION', 'The prescription has no lines to verify')
    let selected: PrescriptionLineRow[]
    if (input.lineIds && input.lineIds.length > 0) {
      const wanted = new Set(input.lineIds)
      const known = new Set(lines.map((l) => l.id))
      const unknown = input.lineIds.filter((lineId) => !known.has(lineId))
      if (unknown.length > 0) throw badRequest('UNKNOWN_RX_LINE', 'One or more prescription lines do not belong to this prescription', { lineIds: unknown })
      selected = lines.filter((l) => wanted.has(l.id))
    } else {
      selected = lines
    }
    const blocked = selected.filter((l) => l.match_status !== 'matched')
    if (blocked.length > 0) {
      throw conflict('RX_LINE_MISMATCH', 'Prescription lines flagged mismatch/unverified must be corrected before verification', {
        prescriptionId: id,
        lines: blocked.map((l) => ({ lineId: l.id, productId: l.product_id, matchStatus: l.match_status })),
      })
    }
    for (const line of selected) {
      if (!line.verified_at) {
        db.prepare('UPDATE prescription_lines SET verified_by = ?, verified_at = ? WHERE id = ?').run(ctx.actor.userId, nowStr, line.id)
      }
    }
    const after = getPrescriptionLines(db, id)
    const allVerified = after.every((l) => Boolean(l.verified_at))
    const anyVerified = after.some((l) => Boolean(l.verified_at))
    let status = rx.status
    if (rx.status === 'captured' || rx.status === 'verified') {
      status = anyVerified ? 'verified' : rx.status
    }
    db.prepare('UPDATE prescriptions SET status = ?, verified_by = ?, verified_at = ?, updated_at = ? WHERE id = ?').run(
      status,
      rx.verified_by ?? (anyVerified ? ctx.actor.userId : null),
      rx.verified_at ?? (anyVerified ? nowStr : null),
      nowStr,
      id,
    )
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'prescription.verified',
      entityType: 'prescription',
      entityId: id,
      before: { status: rx.status, verifiedLineIds: lines.filter((l) => l.verified_at).map((l) => l.id) },
      after: { status, verifiedLineIds: after.filter((l) => l.verified_at).map((l) => l.id), allVerified },
      now,
    })
    return fullPrescriptionView(db, storeId, getPrescriptionRow(db, storeId, id))
  })
}

/** GET /api/prescriptions/:id/attachment — authorized, audited decryption of the Rx image. */
export function getPrescriptionAttachment(ctx: ServiceContext, id: string): Record<string, any> {
  assertPermission(ctx, 'rx.attachment.read')
  return withImmediate(ctx.db, () => {
    const rx = getPrescriptionRow(ctx.db, ctx.actor.storeId, id)
    if (!rx.attachment_id) throw notFound('Prescription attachment')
    const { meta, bytes } = readPrescriptionAttachment(ctx, rx.attachment_id)
    return {
      prescriptionId: rx.id,
      attachment: {
        id: meta.id,
        kind: meta.kind,
        mime: meta.mime,
        filename: meta.original_name,
        sizeBytes: meta.size_bytes,
        sha256: meta.sha256,
        retentionUntil: meta.retention_until,
        createdAt: meta.created_at,
      },
      base64: bytes.toString('base64'),
    }
  })
}

export interface H1Query {
  from?: string
  to?: string
  format?: string
}

export interface H1Entry extends Record<string, any> {
  entry_date: string
  patient_name: string
  prescriber_name: string
  drug_name: string
  quantity_base: number
  invoice_no: string
}

export type H1RegisterResult =
  | { format: 'json'; items: Array<Record<string, any>>; from: string | null; to: string | null; count: number }
  | { format: 'csv'; csv: string; from: string | null; to: string | null; count: number }

/**
 * CSV cell escaping with spreadsheet formula-injection neutralization.
 * Every cell is quoted and embedded quotes are doubled. A cell whose text
 * starts (after optional whitespace) with a formula trigger — `=`, `+`, `-` or
 * `@` — is prefixed with an apostrophe so Excel/Sheets treat it as text rather
 * than evaluating it (patient/prescriber names, addresses and the Rx reference
 * are free text). Numeric H1 columns never start with those characters, and
 * the JSON export keeps the raw, unmodified values.
 */
const FORMULA_PREFIX = /^\s*[=+\-@]/

function csvEscape(value: unknown): string {
  const s = value === null || value === undefined ? '' : String(value)
  const safe = FORMULA_PREFIX.test(s) ? `'${s}` : s
  return `"${safe.replace(/"/g, '""')}"`
}

const H1_CSV_HEADER = [
  'Entry Date',
  'Patient Name',
  'Patient Address',
  'Prescriber Name',
  'Prescriber Address',
  'Drug Name',
  'Strength',
  'Quantity (Base Units)',
  'Batch No',
  'Invoice No',
  'Prescription Reference',
] as const

/**
 * GET /api/h1-register?from&to&format=json|csv — chronological, date-filtered
 * Schedule H1 register. JSON requires `rx.read`; CSV additionally requires
 * `rx.export`. Every read/export writes an audit event.
 */
export function getH1Register(ctx: ServiceContext, query: H1Query = {}): H1RegisterResult {
  assertPermission(ctx, 'rx.read')
  const format = query.format ?? 'json'
  if (format !== 'json' && format !== 'csv') throw badRequest('VALIDATION_ERROR', 'format must be json or csv')
  if (format === 'csv') assertPermission(ctx, 'rx.export')
  if (query.from && !isIsoDate(query.from)) throw badRequest('VALIDATION_ERROR', 'from must be a real ISO date (YYYY-MM-DD)')
  if (query.to && !isIsoDate(query.to)) throw badRequest('VALIDATION_ERROR', 'to must be a real ISO date (YYYY-MM-DD)')
  if (query.from && query.to && query.from > query.to) throw badRequest('VALIDATION_ERROR', 'from must not be after to')
  return withImmediate(ctx.db, () => {
    const where: string[] = ['h.store_id = ?', "s.status = 'posted'"]
    const params: unknown[] = [ctx.actor.storeId]
    if (query.from) {
      where.push('h.entry_date >= ?')
      params.push(query.from)
    }
    if (query.to) {
      where.push('h.entry_date <= ?')
      params.push(query.to)
    }
    const rows = ctx.db
      .prepare(
        `SELECT h.*, s.status AS sale_status, s.sold_at AS sold_at
         FROM h1_register h JOIN sales s ON s.id = h.sale_id AND s.store_id = h.store_id
         WHERE ${where.join(' AND ')}
         ORDER BY h.entry_date ASC, h.created_at ASC, h.rowid ASC`,
      )
      .all(...(params as never[])) as Array<Record<string, any>>
    const from = query.from ?? null
    const to = query.to ?? null
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: format === 'csv' ? 'h1.register.export' : 'h1.register.read',
      entityType: 'h1_register',
      entityId: null,
      metadata: { from, to, format, count: rows.length },
      now: ctx.now(),
    })
    if (format === 'json') {
      return { format: 'json' as const, items: rows, from, to, count: rows.length }
    }
    const header = H1_CSV_HEADER.map(csvEscape).join(',')
    const body = rows
      .map((r) =>
        [
          r.entry_date,
          r.patient_name,
          r.patient_address,
          r.prescriber_name,
          r.prescriber_address,
          r.drug_name,
          r.strength,
          r.quantity_base,
          r.batch_no,
          r.invoice_no,
          r.prescription_ref,
        ]
          .map(csvEscape)
          .join(','),
      )
      .join('\r\n')
    const csv = `${header}\r\n${body}${body ? '\r\n' : ''}`
    return { format: 'csv' as const, csv, from, to, count: rows.length }
  })
}
