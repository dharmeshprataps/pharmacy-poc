/**
 * SYS-12 (#82) local printing service: printer/paper/layout profiles
 * ("templates"), document snapshots, print attempts, reprint and history.
 *
 * Boundaries and invariants:
 * - A print job never writes a sale, stock movement, ledger entry, tax row or
 *   invoice number. It only appends a print attempt (and an audit event, plus a
 *   mirrored row in the legacy append-only print_events log for sale-linked
 *   documents). Therefore a printer fault / paper-out / retry / reprint can
 *   never duplicate billing or stock.
 * - Every attempt stores the template snapshot and the document snapshot it
 *   rendered. A reprint (reprintOf) re-renders that stored original snapshot
 *   with the original template, same document number and same values; a
 *   reprint is visibly marked REPRINT.
 * - `idempotencyKey` makes a double-submitted print request return the same
 *   attempt instead of creating two attempts.
 * - RBAC: print.use is required for preview/print/history; print.manage (owner
 *   only) for template changes; document types add their own read gate (e.g.
 *   collection statements need ledger.read, invoices sale.reprint).
 */
import { createHash } from 'node:crypto'
import type { Db } from '../db'
import { fromJson, newId, stableStringify, toJson, withImmediate } from '../db'
import type { ServiceContext } from '../context'
import { assertPermission, businessDate } from '../context'
import { AppError, badRequest, conflict, forbidden, notFound } from '../../shared/errors'
import { writeAudit } from '../audit'
import {
  ALLOWED_PAPERS,
  BUILTIN_TEMPLATES,
  DOCUMENT_REQUIRED_PERMISSIONS,
  DOCUMENT_TYPE_VALUES,
  PRINT_COLUMNS,
  PRINT_OPTIONS,
  PRINT_PAPERS,
  defaultOptions,
} from '../../shared/print'
import type {
  PrintAttemptAction,
  PrintAttemptStatus,
  PrintDocumentType,
  PrintPaper,
  PrintTemplateSnapshot,
} from '../../shared/print'
import { buildReceiptModel, type ReceiptModel } from './receipts'
import { getStaffOrder } from './staff-orders'
import { getSaleOrder, getChallanForPrint } from './sale-orders'
import { getCustomerDetail } from './customers'
import {
  renderPrintDocumentHtml,
  samplePrintDocument,
  type PrintDocument,
  type PrintItem,
  type PrintParty,
  type PrintSeller,
  type PrintStatementRow,
  type PrintTender,
  type PrintTotals,
} from './print-render'
import type { Permission } from '../../shared/permissions'

// ─────────────────────────────── Template model ─────────────────────────────

export interface PrintTemplateView {
  id: string
  name: string
  documentType: PrintDocumentType
  paper: PrintPaper
  printerName: string | null
  copies: number
  marginTopMm: number
  marginRightMm: number
  marginBottomMm: number
  marginLeftMm: number
  columns: string[]
  options: Record<string, boolean>
  isDefault: boolean
  isBuiltin: boolean
  notes: string | null
  updatedAt: string
  updatedBy: string | null
}

interface TemplateRow {
  id: string
  store_id: string
  name: string
  document_type: string
  paper: string
  printer_name: string | null
  copies: number
  margin_top_mm: number
  margin_right_mm: number
  margin_bottom_mm: number
  margin_left_mm: number
  columns_json: string
  options_json: string
  is_default: number
  is_builtin: number
  notes: string | null
  created_at: string
  updated_at: string
  updated_by: string | null
}

function mapTemplate(row: TemplateRow): PrintTemplateView {
  return {
    id: row.id,
    name: row.name,
    documentType: row.document_type as PrintDocumentType,
    paper: row.paper as PrintPaper,
    printerName: row.printer_name,
    copies: Number(row.copies),
    marginTopMm: Number(row.margin_top_mm),
    marginRightMm: Number(row.margin_right_mm),
    marginBottomMm: Number(row.margin_bottom_mm),
    marginLeftMm: Number(row.margin_left_mm),
    columns: fromJson<string[]>(row.columns_json, []),
    options: fromJson<Record<string, boolean>>(row.options_json, {}),
    isDefault: Boolean(row.is_default),
    isBuiltin: Boolean(row.is_builtin),
    notes: row.notes,
    updatedAt: row.updated_at,
    updatedBy: row.updated_by,
  }
}

function toTemplateSnapshot(view: PrintTemplateView): PrintTemplateSnapshot {
  return {
    id: view.id,
    name: view.name,
    documentType: view.documentType,
    paper: view.paper,
    printerName: view.printerName,
    copies: view.copies,
    marginTopMm: view.marginTopMm,
    marginRightMm: view.marginRightMm,
    marginBottomMm: view.marginBottomMm,
    marginLeftMm: view.marginLeftMm,
    columns: view.columns,
    options: view.options,
    isBuiltin: view.isBuiltin,
    notes: view.notes,
  }
}

export function paperView(paper: PrintPaper) {
  const spec = PRINT_PAPERS[paper]
  return { ...spec }
}

function builtinId(storeId: string, key: string): string {
  return `ptplb_${storeId}_${key}`
}

function assertPrintUse(ctx: ServiceContext): void {
  assertPermission(ctx, 'print.use')
}

function assertPrintManage(ctx: ServiceContext): void {
  assertPermission(ctx, 'print.manage')
}

/** Extra document-level RBAC gate (e.g. collection statements require ledger.read). */
export function assertDocumentAccess(ctx: ServiceContext, documentType: PrintDocumentType): void {
  for (const permission of DOCUMENT_REQUIRED_PERMISSIONS[documentType]) {
    assertPermission(ctx, permission as Permission)
  }
}

export function canPrintDocumentType(permissions: Iterable<string>, documentType: PrintDocumentType): boolean {
  if (!Array.from(permissions).includes('print.use')) return false
  return DOCUMENT_REQUIRED_PERMISSIONS[documentType].every((p) => Array.from(permissions).includes(p))
}

function cleanText(value: unknown, max: number, field: string): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw badRequest('VALIDATION_ERROR', `${field} must be text`)
  const trimmed = value.trim()
  if (!trimmed) return null
  if (trimmed.length > max) throw badRequest('VALIDATION_ERROR', `${field} must be at most ${max} characters`)
  return trimmed
}

function parseNumber(value: unknown, field: string): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value)
  throw badRequest('VALIDATION_ERROR', `${field} must be a number`)
}

// ─────────────────────────── Built-in template seeding ──────────────────────

function seedBuiltinTemplates(ctx: ServiceContext): void {
  seedBuiltinTemplatesFor(ctx.db, ctx.actor.storeId, ctx.now())
}

/** Seed (and default) the built-in templates for one store. Idempotent. */
export function ensurePrintTemplatesForStore(db: Db, storeId: string, nowDate: Date): void {
  withImmediate(db, () => seedBuiltinTemplatesFor(db, storeId, nowDate))
}

function seedBuiltinTemplatesFor(db: Db, storeId: string, nowDate: Date): void {
  const now = nowDate.toISOString()
  for (const def of BUILTIN_TEMPLATES) {
    const id = builtinId(storeId, def.key)
    if (db.prepare('SELECT 1 FROM print_templates WHERE id = ?').get(id)) continue
    const nameTaken = db.prepare('SELECT 1 FROM print_templates WHERE store_id = ? AND name = ?').get(storeId, def.name)
    if (nameTaken) continue
    db.prepare(
      `INSERT INTO print_templates(id, store_id, name, document_type, paper, printer_name, copies, margin_top_mm, margin_right_mm, margin_bottom_mm, margin_left_mm, columns_json, options_json, is_default, is_builtin, notes, created_at, updated_at, updated_by)
       VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, 0, 1, NULL, ?, ?, NULL)`,
    ).run(
      id,
      storeId,
      def.name,
      def.documentType,
      def.paper,
      def.copies,
      def.marginTopMm,
      def.marginRightMm,
      def.marginBottomMm,
      def.marginLeftMm,
      toJson(def.columns),
      toJson(defaultOptions(def.documentType)),
      now,
      now,
    )
  }
  // Exactly one default template per document type (partial unique index also enforces this).
  for (const documentType of DOCUMENT_TYPE_VALUES) {
    const existing = db.prepare('SELECT id FROM print_templates WHERE store_id = ? AND document_type = ? AND is_default = 1').get(storeId, documentType) as { id: string } | undefined
    if (existing) continue
    const preferred = BUILTIN_TEMPLATES.find((t) => t.documentType === documentType && t.isDefault)
    let target: { id: string } | undefined
    if (preferred) target = db.prepare('SELECT id FROM print_templates WHERE id = ?').get(builtinId(storeId, preferred.key)) as { id: string } | undefined
    if (!target) {
      target = db.prepare('SELECT id FROM print_templates WHERE store_id = ? AND document_type = ? ORDER BY is_builtin DESC, name ASC LIMIT 1').get(storeId, documentType) as { id: string } | undefined
    }
    if (target) db.prepare('UPDATE print_templates SET is_default = 1 WHERE id = ?').run(target.id)
  }
}

function ensureBuiltinTemplates(ctx: ServiceContext): void {
  withImmediate(ctx.db, () => seedBuiltinTemplates(ctx))
}

// ───────────────────────────── Template validation ──────────────────────────

export interface TemplateDraftInput {
  name?: unknown
  documentType?: unknown
  paper?: unknown
  printerName?: unknown
  copies?: unknown
  marginTopMm?: unknown
  marginRightMm?: unknown
  marginBottomMm?: unknown
  marginLeftMm?: unknown
  columns?: unknown
  options?: unknown
  isDefault?: unknown
  notes?: unknown
}

interface NormalisedTemplate {
  name: string
  documentType: PrintDocumentType
  paper: PrintPaper
  printerName: string | null
  copies: number
  marginTopMm: number
  marginRightMm: number
  marginBottomMm: number
  marginLeftMm: number
  columns: string[]
  options: Record<string, boolean>
  isDefault: boolean
  notes: string | null
}

function normaliseTemplate(input: TemplateDraftInput, opts: { current?: TemplateRow; mode: 'create' | 'update' | 'draft' }): NormalisedTemplate {
  const current = opts.current
  const rawDocType = input.documentType ?? current?.document_type ?? (opts.mode === 'draft' ? undefined : undefined)
  if (typeof rawDocType !== 'string' || !DOCUMENT_TYPE_VALUES.includes(rawDocType as PrintDocumentType)) {
    throw badRequest('INVALID_DOCUMENT_TYPE', `documentType must be one of: ${DOCUMENT_TYPE_VALUES.join(', ')}`)
  }
  const documentType = rawDocType as PrintDocumentType
  if (opts.mode === 'update' && current && current.document_type !== documentType) {
    throw conflict('PRINT_TEMPLATE_TYPE_IMMUTABLE', 'A template’s document type cannot be changed. Create a new template instead.')
  }
  const rawPaper = input.paper ?? current?.paper
  if (typeof rawPaper !== 'string' || !(rawPaper in PRINT_PAPERS)) {
    throw badRequest('INVALID_PAPER', `paper must be one of: ${Object.keys(PRINT_PAPERS).join(', ')}`)
  }
  const paper = rawPaper as PrintPaper
  if (!ALLOWED_PAPERS[documentType].includes(paper)) {
    throw badRequest('PAPER_NOT_ALLOWED', `${PRINT_PAPERS[paper].label} is not supported for ${documentType}. Allowed: ${ALLOWED_PAPERS[documentType].map((p) => PRINT_PAPERS[p].shortLabel).join(', ')}.`)
  }
  const name = cleanText(input.name ?? current?.name ?? (opts.mode === 'draft' ? 'Draft template' : null), 80, 'Template name') ?? ''
  if (opts.mode !== 'draft' && name.length < 2) throw badRequest('INVALID_TEMPLATE_NAME', 'Template name must be at least 2 characters')
  const printerName = cleanText(input.printerName === undefined ? current?.printer_name : input.printerName, 80, 'Printer name')
  const copiesRaw = input.copies ?? current?.copies ?? 1
  const copies = Math.round(parseNumber(copiesRaw, 'copies'))
  if (!Number.isInteger(copies) || copies < 1 || copies > 5) throw badRequest('INVALID_PRINT_COPIES', 'Copies must be a whole number from 1 to 5')
  const margin = (key: 'marginTopMm' | 'marginRightMm' | 'marginBottomMm' | 'marginLeftMm', column: 'margin_top_mm' | 'margin_right_mm' | 'margin_bottom_mm' | 'margin_left_mm'): number => {
    const raw = (input as Record<string, unknown>)[key] ?? current?.[column] ?? 4
    const n = Math.round(parseNumber(raw, key) * 10) / 10
    if (!Number.isFinite(n) || n < 0 || n > 40) throw badRequest('INVALID_PRINT_MARGIN', `${key} must be between 0 and 40 mm`)
    return n
  }
  const marginTopMm = margin('marginTopMm', 'margin_top_mm')
  const marginRightMm = margin('marginRightMm', 'margin_right_mm')
  const marginBottomMm = margin('marginBottomMm', 'margin_bottom_mm')
  const marginLeftMm = margin('marginLeftMm', 'margin_left_mm')
  const spec = PRINT_PAPERS[paper]
  if (marginLeftMm + marginRightMm > spec.widthMm - 20) {
    throw badRequest('INVALID_PRINT_MARGIN', `Left + right margins leave less than 20 mm of printable width on ${spec.label}.`)
  }
  if (spec.heightMm !== null && marginTopMm + marginBottomMm > spec.heightMm - 30) {
    throw badRequest('INVALID_PRINT_MARGIN', `Top + bottom margins leave less than 30 mm of printable height on ${spec.label}.`)
  }

  const allowedColumns = PRINT_COLUMNS[documentType].map((c) => c.key)
  let columns: string[]
  if (documentType === 'receipt') {
    columns = []
  } else {
    const rawColumns = input.columns ?? (current ? fromJson<string[]>(current.columns_json, []) : allowedColumns)
    if (!Array.isArray(rawColumns)) throw badRequest('INVALID_PRINT_COLUMNS', 'columns must be an array of column keys')
    const seen = new Set<string>()
    columns = []
    for (const entry of rawColumns) {
      if (typeof entry !== 'string' || !allowedColumns.includes(entry)) {
        throw badRequest('INVALID_PRINT_COLUMNS', `Unknown column “${String(entry)}” for ${documentType}. Allowed: ${allowedColumns.join(', ')}`)
      }
      if (seen.has(entry)) throw badRequest('INVALID_PRINT_COLUMNS', `Column “${entry}” is listed more than once`)
      seen.add(entry)
      columns.push(entry)
    }
    if (columns.length === 0) throw badRequest('INVALID_PRINT_COLUMNS', 'Select at least one column for this document type')
  }

  const optionDefs = PRINT_OPTIONS[documentType]
  const options: Record<string, boolean> = {}
  const rawOptions = input.options === undefined ? (current ? fromJson<Record<string, boolean>>(current.options_json, {}) : {}) : input.options
  if (rawOptions !== null && (typeof rawOptions !== 'object' || Array.isArray(rawOptions))) throw badRequest('INVALID_PRINT_OPTIONS', 'options must be an object of true/false values')
  const suppliedOptions = (rawOptions ?? {}) as Record<string, unknown>
  for (const key of Object.keys(suppliedOptions)) {
    if (!optionDefs.some((o) => o.key === key)) throw badRequest('INVALID_PRINT_OPTIONS', `Unknown option “${key}” for ${documentType}`)
    if (typeof suppliedOptions[key] !== 'boolean') throw badRequest('INVALID_PRINT_OPTIONS', `Option “${key}” must be true or false`)
  }
  for (const option of optionDefs) options[option.key] = typeof suppliedOptions[option.key] === 'boolean' ? (suppliedOptions[option.key] as boolean) : option.default

  const isDefaultRaw = input.isDefault ?? (current ? Boolean(current.is_default) : false)
  if (typeof isDefaultRaw !== 'boolean') throw badRequest('VALIDATION_ERROR', 'isDefault must be true or false')
  const notes = cleanText(input.notes === undefined ? current?.notes : input.notes, 200, 'Template notes')
  return { name, documentType, paper, printerName, copies, marginTopMm, marginRightMm, marginBottomMm, marginLeftMm, columns, options, isDefault: isDefaultRaw, notes }
}

// ─────────────────────────────── Template CRUD ──────────────────────────────

function getTemplateRow(db: Db, storeId: string, id: string): TemplateRow {
  const row = db.prepare('SELECT * FROM print_templates WHERE id = ? AND store_id = ?').get(id, storeId) as TemplateRow | undefined
  if (!row) throw notFound('Print template')
  return row
}

export function listPrintTemplates(ctx: ServiceContext): { templates: PrintTemplateView[] } {
  assertPrintUse(ctx)
  ensureBuiltinTemplates(ctx)
  const rows = ctx.db.prepare('SELECT * FROM print_templates WHERE store_id = ? ORDER BY document_type ASC, is_default DESC, is_builtin DESC, name ASC').all(ctx.actor.storeId) as unknown as TemplateRow[]
  return { templates: rows.map(mapTemplate) }
}

export function createPrintTemplate(ctx: ServiceContext, input: TemplateDraftInput): PrintTemplateView {
  assertPrintManage(ctx)
  return withImmediate(ctx.db, () => {
    ensureBuiltinTemplates(ctx)
    const fields = normaliseTemplate(input, { mode: 'create' })
    assertNameFree(ctx.db, ctx.actor.storeId, fields.name, null)
    const id = newId()
    const now = ctx.now().toISOString()
    const existingCount = (ctx.db.prepare('SELECT COUNT(*) AS c FROM print_templates WHERE store_id = ? AND document_type = ?').get(ctx.actor.storeId, fields.documentType) as { c: number }).c
    const makeDefault = fields.isDefault || existingCount === 0
    if (makeDefault) ctx.db.prepare('UPDATE print_templates SET is_default = 0 WHERE store_id = ? AND document_type = ?').run(ctx.actor.storeId, fields.documentType)
    ctx.db.prepare(
      `INSERT INTO print_templates(id, store_id, name, document_type, paper, printer_name, copies, margin_top_mm, margin_right_mm, margin_bottom_mm, margin_left_mm, columns_json, options_json, is_default, is_builtin, notes, created_at, updated_at, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
    ).run(
      id,
      ctx.actor.storeId,
      fields.name,
      fields.documentType,
      fields.paper,
      fields.printerName,
      fields.copies,
      fields.marginTopMm,
      fields.marginRightMm,
      fields.marginBottomMm,
      fields.marginLeftMm,
      toJson(fields.columns),
      toJson(fields.options),
      makeDefault ? 1 : 0,
      fields.notes,
      now,
      now,
      ctx.actor.userId,
    )
    const view = mapTemplate(getTemplateRow(ctx.db, ctx.actor.storeId, id))
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'print.template.created',
      entityType: 'print_template',
      entityId: id,
      after: view,
      now: ctx.now(),
    })
    return view
  })
}

function assertNameFree(db: Db, storeId: string, name: string, excludeId: string | null): void {
  const clash = db.prepare('SELECT id FROM print_templates WHERE store_id = ? AND name = ? AND id <> ?').get(storeId, name, excludeId ?? '') as { id: string } | undefined
  if (clash) throw conflict('PRINT_TEMPLATE_NAME_TAKEN', `A print template named “${name}” already exists. Choose another name.`)
}

export function updatePrintTemplate(ctx: ServiceContext, id: string, input: TemplateDraftInput): PrintTemplateView {
  assertPrintManage(ctx)
  return withImmediate(ctx.db, () => {
    ensureBuiltinTemplates(ctx)
    const before = getTemplateRow(ctx.db, ctx.actor.storeId, id)
    const fields = normaliseTemplate(input, { current: before, mode: 'update' })
    assertNameFree(ctx.db, ctx.actor.storeId, fields.name, id)
    if (fields.isDefault) {
      ctx.db.prepare('UPDATE print_templates SET is_default = 0 WHERE store_id = ? AND document_type = ? AND id <> ?').run(ctx.actor.storeId, fields.documentType, id)
    }
    const now = ctx.now().toISOString()
    ctx.db.prepare(
      `UPDATE print_templates SET name = ?, paper = ?, printer_name = ?, copies = ?, margin_top_mm = ?, margin_right_mm = ?, margin_bottom_mm = ?, margin_left_mm = ?, columns_json = ?, options_json = ?, is_default = ?, notes = ?, updated_at = ?, updated_by = ? WHERE id = ? AND store_id = ?`,
    ).run(
      fields.name,
      fields.paper,
      fields.printerName,
      fields.copies,
      fields.marginTopMm,
      fields.marginRightMm,
      fields.marginBottomMm,
      fields.marginLeftMm,
      toJson(fields.columns),
      toJson(fields.options),
      fields.isDefault ? 1 : 0,
      fields.notes,
      now,
      ctx.actor.userId,
      id,
      ctx.actor.storeId,
    )
    // A default must always exist when at least one template exists.
    promoteDefaultIfMissing(ctx.db, ctx.actor.storeId, fields.documentType)
    const after = mapTemplate(getTemplateRow(ctx.db, ctx.actor.storeId, id))
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'print.template.updated',
      entityType: 'print_template',
      entityId: id,
      before: mapTemplate(before),
      after,
      now: ctx.now(),
    })
    return after
  })
}

function promoteDefaultIfMissing(db: Db, storeId: string, documentType: PrintDocumentType): void {
  const has = db.prepare('SELECT 1 FROM print_templates WHERE store_id = ? AND document_type = ? AND is_default = 1').get(storeId, documentType)
  if (has) return
  const next = db.prepare('SELECT id FROM print_templates WHERE store_id = ? AND document_type = ? ORDER BY is_builtin DESC, name ASC LIMIT 1').get(storeId, documentType) as { id: string } | undefined
  if (next) db.prepare('UPDATE print_templates SET is_default = 1 WHERE id = ?').run(next.id)
}

export function deletePrintTemplate(ctx: ServiceContext, id: string): { id: string; deleted: true; promotedDefaultId: string | null } {
  assertPrintManage(ctx)
  return withImmediate(ctx.db, () => {
    ensureBuiltinTemplates(ctx)
    const row = getTemplateRow(ctx.db, ctx.actor.storeId, id)
    if (row.is_builtin) {
      throw conflict('BUILTIN_TEMPLATE_PROTECTED', 'Built-in templates cannot be deleted. Edit it, or create a custom template for changes you want to keep separate.')
    }
    ctx.db.prepare('DELETE FROM print_templates WHERE id = ? AND store_id = ?').run(id, ctx.actor.storeId)
    let promotedDefaultId: string | null = null
    if (row.is_default) {
      promoteDefaultIfMissing(ctx.db, ctx.actor.storeId, row.document_type as PrintDocumentType)
      const next = ctx.db.prepare('SELECT id FROM print_templates WHERE store_id = ? AND document_type = ? AND is_default = 1').get(ctx.actor.storeId, row.document_type) as { id: string } | undefined
      promotedDefaultId = next?.id ?? null
    }
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'print.template.deleted',
      entityType: 'print_template',
      entityId: id,
      before: mapTemplate(row),
      after: { deleted: true, promotedDefaultId },
      now: ctx.now(),
    })
    return { id, deleted: true as const, promotedDefaultId }
  })
}

// ─────────────────────────── Document list / adapter ─────────────────────────

export interface PrintDocumentOption {
  id: string
  no: string
  date: string
  party: string
  amountPaise: number | null
  status: string | null
  detail: string
}

function cleanLimit(value: unknown, fallback: number, max = 50): number {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.min(max, Math.max(1, Math.floor(n)))
}

export function listPrintDocuments(
  ctx: ServiceContext,
  input: { documentType?: string; q?: string | null; limit?: unknown },
): { documentType: PrintDocumentType; items: PrintDocumentOption[] } {
  assertPrintUse(ctx)
  const documentType = input.documentType as PrintDocumentType
  if (!DOCUMENT_TYPE_VALUES.includes(documentType)) throw badRequest('INVALID_DOCUMENT_TYPE', `documentType must be one of: ${DOCUMENT_TYPE_VALUES.join(', ')}`)
  assertDocumentAccess(ctx, documentType)
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const q = cleanText(input.q ?? null, 80, 'Search text')
  const like = q ? `%${q.replace(/[%_]/g, (m) => `\\${m}`)}%` : null
  const limit = cleanLimit(input.limit, 25)
  if (documentType === 'challan') {
    // Legacy challans-against-invoice (posted sales) + STK-02 delivery challans (DC-####).
    const legacy = (
      like
        ? db.prepare("SELECT id, invoice_no AS no, business_date AS date, status, customer_snapshot_json, total_paise FROM sales WHERE store_id = ? AND status = 'posted' AND (invoice_no LIKE ? ESCAPE '\\' OR customer_snapshot_json LIKE ? ESCAPE '\\') ORDER BY sold_at DESC, rowid DESC LIMIT ?").all(storeId, like, like, limit)
        : db.prepare("SELECT id, invoice_no AS no, business_date AS date, status, customer_snapshot_json, total_paise FROM sales WHERE store_id = ? AND status = 'posted' ORDER BY sold_at DESC, rowid DESC LIMIT ?").all(storeId, limit)
    ) as Array<{ id: string; no: string; date: string; status: string; customer_snapshot_json: string; total_paise: number }>
    const delivery = (
      like
        ? db.prepare("SELECT dc.id, dc.challan_no AS no, dc.business_date AS date, dc.status, dc.customer_snapshot_json, so.order_no FROM delivery_challans dc JOIN sale_orders so ON so.id = dc.order_id WHERE dc.store_id = ? AND (dc.challan_no LIKE ? ESCAPE '\\' OR dc.customer_snapshot_json LIKE ? ESCAPE '\\' OR so.order_no LIKE ? ESCAPE '\\') ORDER BY dc.issued_at DESC, dc.rowid DESC LIMIT ?").all(storeId, like, like, like, limit)
        : db.prepare("SELECT dc.id, dc.challan_no AS no, dc.business_date AS date, dc.status, dc.customer_snapshot_json, so.order_no FROM delivery_challans dc JOIN sale_orders so ON so.id = dc.order_id WHERE dc.store_id = ? ORDER BY dc.issued_at DESC, dc.rowid DESC LIMIT ?").all(storeId, limit)
    ) as Array<{ id: string; no: string; date: string; status: string; customer_snapshot_json: string; order_no: string }>
    const saleItems: PrintDocumentOption[] = legacy.map((r) => {
      const customer = fromJson<Record<string, unknown>>(r.customer_snapshot_json, {})
      return { id: r.id, no: r.no, date: r.date, party: String(customer.name ?? 'Walk-in customer'), amountPaise: Number(r.total_paise), status: r.status, detail: 'Delivery challan (against invoice)' }
    })
    const deliveryItems: PrintDocumentOption[] = delivery.map((r) => {
      const customer = fromJson<Record<string, unknown>>(r.customer_snapshot_json, {})
      return { id: r.id, no: r.no, date: r.date, party: String(customer.name ?? 'Walk-in customer'), amountPaise: null, status: r.status, detail: `Delivery challan — NOT A TAX INVOICE · order ${r.order_no}` }
    })
    return { documentType, items: [...deliveryItems, ...saleItems].slice(0, limit) }
  }
  if (documentType === 'receipt' || documentType === 'invoice') {
    const rows = (
      like
        ? db.prepare("SELECT id, invoice_no, business_date, total_paise, status, customer_snapshot_json FROM sales WHERE store_id = ? AND status = 'posted' AND (invoice_no LIKE ? ESCAPE '\\' OR customer_snapshot_json LIKE ? ESCAPE '\\') ORDER BY sold_at DESC, rowid DESC LIMIT ?").all(storeId, like, like, limit)
        : db.prepare("SELECT id, invoice_no, business_date, total_paise, status, customer_snapshot_json FROM sales WHERE store_id = ? AND status = 'posted' ORDER BY sold_at DESC, rowid DESC LIMIT ?").all(storeId, limit)
    ) as Array<{ id: string; invoice_no: string; business_date: string; total_paise: number; status: string; customer_snapshot_json: string }>
    return {
      documentType,
      items: rows.map((r) => {
        const customer = fromJson<Record<string, unknown>>(r.customer_snapshot_json, {})
        return {
          id: r.id,
          no: r.invoice_no,
          date: r.business_date,
          party: String(customer.name ?? 'Walk-in customer'),
          amountPaise: Number(r.total_paise),
          status: r.status,
          detail: 'Sale invoice',
        }
      }),
    }
  }
  if (documentType === 'order') {
    const rows = (
      like
        ? db.prepare("SELECT id, order_no, order_date, customer_name, status, customer_phone FROM staff_orders WHERE store_id = ? AND (order_no LIKE ? ESCAPE '\\' OR customer_name LIKE ? ESCAPE '\\' OR customer_phone LIKE ? ESCAPE '\\') ORDER BY order_date DESC, created_at DESC LIMIT ?").all(storeId, like, like, like, limit)
        : db.prepare('SELECT id, order_no, order_date, customer_name, status, customer_phone FROM staff_orders WHERE store_id = ? ORDER BY order_date DESC, created_at DESC LIMIT ?').all(storeId, limit)
    ) as Array<{ id: string; order_no: string; order_date: string; customer_name: string; status: string; customer_phone: string }>
    const saleOrders = (
      like
        ? db.prepare("SELECT id, order_no, requested_date, customer_snapshot_json, status, reference FROM sale_orders WHERE store_id = ? AND (order_no LIKE ? ESCAPE '\\' OR customer_snapshot_json LIKE ? ESCAPE '\\' OR reference LIKE ? ESCAPE '\\') ORDER BY created_at DESC, rowid DESC LIMIT ?").all(storeId, like, like, like, limit)
        : db.prepare('SELECT id, order_no, requested_date, customer_snapshot_json, status, reference FROM sale_orders WHERE store_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(storeId, limit)
    ) as Array<{ id: string; order_no: string; requested_date: string; customer_snapshot_json: string; status: string; reference: string | null }>
    const staffItems: PrintDocumentOption[] = rows.map((r) => ({
      id: r.id, no: r.order_no, date: r.order_date, party: r.customer_name, amountPaise: null, status: r.status, detail: `Customer order · ${r.customer_phone}`,
    }))
    const saleItems: PrintDocumentOption[] = saleOrders.map((r) => {
      const customer = fromJson<Record<string, unknown>>(r.customer_snapshot_json, {})
      return { id: r.id, no: r.order_no, date: r.requested_date, party: String(customer.name ?? 'Customer'), amountPaise: null, status: r.status, detail: `STK-02 customer sale order${r.reference ? ` · ref ${r.reference}` : ''} — quotation, not a tax invoice` }
    })
    return { documentType, items: [...saleItems, ...staffItems].slice(0, limit) }
  }
  // collection_statement
  const rows = (
    like
      ? db.prepare("SELECT c.id, c.name, c.phone, c.customer_type, COALESCE((SELECT SUM(e.amount_paise) FROM ledger_entries e WHERE e.store_id = c.store_id AND e.party_type = 'customer' AND e.party_id = c.id), 0) AS balance_paise FROM customers c WHERE c.store_id = ? AND (c.name LIKE ? ESCAPE '\\' OR c.phone LIKE ? ESCAPE '\\') ORDER BY c.name ASC LIMIT ?").all(storeId, like, like, limit)
      : db.prepare("SELECT c.id, c.name, c.phone, c.customer_type, COALESCE((SELECT SUM(e.amount_paise) FROM ledger_entries e WHERE e.store_id = c.store_id AND e.party_type = 'customer' AND e.party_id = c.id), 0) AS balance_paise FROM customers c WHERE c.store_id = ? ORDER BY c.name ASC LIMIT ?").all(storeId, limit)
  ) as Array<{ id: string; name: string; phone: string | null; customer_type: string; balance_paise: number }>
  return {
    documentType,
    items: rows.map((r) => ({
      id: r.id,
      no: r.name,
      date: businessDate(ctx),
      party: r.phone ?? (r.customer_type === 'business' ? 'Business party' : 'Individual'),
      amountPaise: Number(r.balance_paise),
      status: 'ledger',
      detail: 'Party ledger',
    })),
  }
}

interface LoadedPrintDocument {
  document: PrintDocument
  saleId: string | null
  /** Sale status for sale-linked documents (posted | voided | …); undefined for order/statement. */
  saleStatus?: string
  /** Pending digital tenders on a sale (block invoice/challan printing until confirmed/failed). */
  pendingTenderCount?: number
}

function docAccessAndType(documentType: unknown): PrintDocumentType {
  if (typeof documentType !== 'string' || !DOCUMENT_TYPE_VALUES.includes(documentType as PrintDocumentType)) {
    throw badRequest('INVALID_DOCUMENT_TYPE', `documentType must be one of: ${DOCUMENT_TYPE_VALUES.join(', ')}`)
  }
  return documentType as PrintDocumentType
}

function sellerFromSnapshot(db: Db, storeId: string, snapshot: Record<string, unknown>): PrintSeller {
  let fallback: Record<string, unknown> = {}
  try {
    fallback = (db.prepare('SELECT name, legal_name, address, city, state, state_code, pincode, phone, email, gstin, drug_licence_no FROM stores WHERE id = ?').get(storeId) as Record<string, unknown> | undefined) ?? {}
  } catch {
    fallback = {}
  }
  const src = Object.keys(snapshot ?? {}).length ? snapshot : fallback
  return {
    name: String(src.name ?? fallback.name ?? 'Pharmacy'),
    legalName: (src.legalName ?? fallback.legal_name ?? null) as string | null,
    address: (src.address ?? fallback.address ?? null) as string | null,
    city: (src.city ?? fallback.city ?? null) as string | null,
    state: (src.state ?? fallback.state ?? null) as string | null,
    stateCode: (src.stateCode ?? fallback.state_code ?? null) as string | null,
    pincode: (src.pincode ?? fallback.pincode ?? null) as string | null,
    phone: (src.phone ?? fallback.phone ?? null) as string | null,
    email: (src.email ?? fallback.email ?? null) as string | null,
    gstin: (src.gstin ?? fallback.gstin ?? null) as string | null,
    drugLicenceNo: (src.drugLicenceNo ?? fallback.drug_licence_no ?? null) as string | null,
  }
}

function partyFromSnapshot(snapshot: Record<string, unknown>): PrintParty {
  return {
    name: String(snapshot.name ?? 'Walk-in customer'),
    phone: (snapshot.phone ?? null) as string | null,
    gstin: (snapshot.gstin ?? null) as string | null,
    address: (snapshot.address ?? null) as string | null,
    stateCode: (snapshot.stateCode ?? snapshot.state_code ?? null) as string | null,
  }
}

function loadSaleDocument(ctx: ServiceContext, saleId: string): LoadedPrintDocument {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const saleRow = db.prepare('SELECT * FROM sales WHERE id = ? AND store_id = ?').get(saleId, storeId) as Record<string, any> | undefined
  if (!saleRow) throw notFound('Invoice')
  const sale: Record<string, any> = {
    ...saleRow,
    customerSnapshot: fromJson<Record<string, unknown>>(saleRow.customer_snapshot_json, {}),
    sellerSnapshot: fromJson<Record<string, unknown>>(saleRow.seller_snapshot_json, {}),
  }
  const saleLines = db.prepare('SELECT * FROM sale_lines WHERE sale_id = ? ORDER BY line_no, id').all(saleId) as Array<Record<string, any>>
  const saleLots = db.prepare('SELECT * FROM sale_line_lots WHERE sale_id = ? ORDER BY rowid').all(saleId) as Array<Record<string, any>>
  const lines: Array<Record<string, any>> = saleLines.map((line) => ({
    ...line,
    product: fromJson<Record<string, unknown>>(line.product_snapshot_json, {}),
    lots: saleLots.filter((lot) => lot.sale_line_id === line.id),
  }))
  const tenders = db.prepare('SELECT * FROM tenders WHERE sale_id = ? ORDER BY rowid').all(saleId) as Array<Record<string, any>>
  const receiptModel: ReceiptModel = buildReceiptModel({ sale, lines, tenders } as never, { generatedAt: ctx.now().toISOString(), previousPrintCount: 0 })
  // The existing receipt renderer tags a voided sale. Keep that truthful for the
  // new print path too; invoice/challan are rejected for non-posted sales below.
  const saleStatus = String(saleRow.status ?? 'posted')
  receiptModel.notes.voided = saleStatus !== 'posted'
  const pendingTenderCount = tenders.filter((t) => t.status === 'pending').length
  const items: PrintItem[] = receiptModel.lines.map((line, index) => {
    const rawLine = lines[index] ?? {}
    return {
      lineNo: line.lineNo,
      name: line.name,
      strength: line.strength,
      packLabel: line.packLabel,
      hsn: line.hsn,
      batchNo: line.batchNo,
      expiry: line.expiry,
      // STK-01: sale_lines.qty_units is the PAID (billable) quantity; free_qty_units is the
      // trade-scheme free quantity (zero-value). buildReceiptModel snapshots both (paidQtyUnits /
      // freeQtyUnits) from the stored sale line. Retail lines: paid = qtyUnits, free = 0.
      qty: line.paidQtyUnits ?? line.qtyUnits,
      // Wholesale lines print the short sale-unit code (pack/box) as the receipt does; retail keeps the historical label.
      unitLabel: line.priceBasis || (line.freeQtyUnits ?? 0) > 0 || line.tradeSchemeCode ? line.unitCode : line.unitLabel ?? line.unitCode,
      freeQty: (line.freeQtyUnits ?? Number(rawLine.free_qty_units ?? 0)) || 0,
      ratePaise: line.unitPricePaise,
      mrpPaise: line.unitMrpPaise,
      discountPaise: line.discountPaise,
      taxRateBp: line.taxRateBp,
      taxPaise: line.cgstPaise + line.sgstPaise + line.igstPaise,
      amountPaise: line.totalPaise,
    }
  })
  const s = receiptModel.settlement
  const totals: PrintTotals = {
    grossPaise: receiptModel.totals.grossPaise,
    discountPaise: receiptModel.totals.discountPaise,
    taxablePaise: receiptModel.totals.taxablePaise,
    cgstPaise: receiptModel.totals.cgstPaise,
    sgstPaise: receiptModel.totals.sgstPaise,
    igstPaise: receiptModel.totals.igstPaise,
    taxPaise: receiptModel.totals.taxPaise,
    roundoffPaise: receiptModel.totals.roundoffPaise,
    totalPaise: receiptModel.totals.totalPaise,
    paidPaise: s.cashPaise + s.confirmedDigitalPaise,
    creditPaise: s.creditPaise,
    pendingPaise: s.pendingPaise,
    balancePaise: s.creditPaise + s.pendingPaise,
  }
  const seller = sellerFromSnapshot(db, storeId, sale.sellerSnapshot)
  const party = partyFromSnapshot(sale.customerSnapshot)
  const saleTenders: PrintTender[] = receiptModel.tenders.map((t) => ({ mode: t.mode, amountPaise: t.amountPaise, status: t.status }))
  const baseMeta = [
    { label: 'Invoice no.', value: String(sale.invoice_no ?? '—') },
    { label: 'Invoice date', value: String(sale.business_date ?? '—') },
    { label: 'Place of supply', value: String(party.stateCode ?? seller.stateCode ?? '—') },
  ]
  const common = {
    documentId: saleId,
    documentNo: String(sale.invoice_no ?? ''),
    documentDate: String(sale.business_date ?? ''),
    partyName: party.name,
    status: String(sale.status ?? 'posted'),
    amountPaise: Number(sale.total_paise ?? 0),
    seller,
    party,
    meta: baseMeta,
    notes: (sale.notes ?? null) as string | null,
  }
  // Receipts are rendered through the existing receipt model/renderer.
  return {
    saleId,
    saleStatus,
    pendingTenderCount,
    document: {
      ...common,
      documentType: 'receipt',
      items,
      totals,
      tenders: saleTenders,
      receiptModel,
    },
  }
}

function saleDocFor(
  ctx: ServiceContext,
  documentType: 'invoice' | 'challan',
  base: LoadedPrintDocument,
): LoadedPrintDocument {
  // A tax invoice / delivery challan must only print from a posted sale with no
  // pending digital tender: printing a voided sale as a valid invoice would be
  // misleading, and a pending payment could still change the settlement totals.
  if (base.saleStatus !== 'posted') {
    throw conflict('SALE_NOT_POSTED', 'This sale was voided. A voided sale cannot be printed as a tax invoice or delivery challan; use the original receipt (marked VOIDED) or the void record instead.')
  }
  if ((base.pendingTenderCount ?? 0) > 0) {
    throw conflict('PENDING_TENDER', 'This invoice has a pending digital payment. Confirm or fail the payment in Invoices before printing a tax invoice or delivery challan.')
  }
  const b = base.document
  const meta =
    documentType === 'invoice'
      ? b.meta
      : [
          { label: 'Against invoice', value: b.documentNo },
          { label: 'Invoice date', value: b.documentDate },
          { label: 'Place of supply', value: String(b.party.stateCode ?? b.seller.stateCode ?? '—') },
        ]
  const doc: PrintDocument = {
    ...b,
    documentType,
    meta,
    receiptModel: undefined,
    items: b.items,
    totals: documentType === 'invoice' ? b.totals : null,
    tenders: documentType === 'invoice' ? b.tenders : [],
  }
  return { saleId: base.saleId, document: doc }
}

/** STK-02 sale order print document: an order/quotation for supply, NOT a tax invoice. */
function loadStk02SaleOrderDocument(ctx: ServiceContext, orderId: string): LoadedPrintDocument {
  const view = getSaleOrder(ctx, orderId) as Record<string, any>
  const order = view.order
  const customer = (order.customer ?? {}) as Record<string, unknown>
  const items: PrintItem[] = (view.lines as Array<Record<string, any>>).map((l) => ({
    lineNo: l.lineNo,
    name: String(l.product?.name ?? ''),
    strength: l.product?.strength ?? null,
    packLabel: l.product?.packLabel ?? null,
    hsn: l.product?.hsn ?? null,
    batchNo: null,
    expiry: null,
    qty: Number(l.orderedPaidUnits),
    unitLabel: String(l.unitCode ?? ''),
    freeQty: Number(l.orderedFreeUnits),
    ratePaise: Number(l.unitPricePaise),
    mrpPaise: Number(l.unitMrpPaise),
    discountPaise: Number(l.discountPaise),
    taxRateBp: Number(l.taxRateBp),
    taxPaise: Number(l.cgstPaise) + Number(l.sgstPaise) + Number(l.igstPaise),
    amountPaise: Number(l.lineTotalPaise),
  }))
  const totals: PrintTotals = {
    grossPaise: Number(order.grossPaise), discountPaise: Number(order.discountPaise), taxablePaise: Number(order.taxablePaise),
    cgstPaise: Number(order.cgstPaise), sgstPaise: Number(order.sgstPaise), igstPaise: Number(order.igstPaise),
    taxPaise: Number(order.cgstPaise) + Number(order.sgstPaise) + Number(order.igstPaise),
    roundoffPaise: Number(order.roundoffPaise), totalPaise: Number(order.totalPaise),
    paidPaise: 0, creditPaise: 0, pendingPaise: 0, balancePaise: Number(order.totalPaise),
  }
  const infoLines: string[] = []
  infoLines.push(`Order status: ${String(order.status).replace(/_/g, ' ')} · Requested ${order.requestedDate}${order.expiresOn ? ` · expires ${order.expiresOn}` : ''}`)
  infoLines.push('Quotation for supply — NOT A TAX INVOICE. Stock, tax and payable/receivable arise only at the linked invoice; quoted wholesale pricing is revalidated at invoice.')
  for (const l of view.lines as Array<Record<string, any>>) {
    infoLines.push(`${l.product?.name ?? 'Item'}: basis ${l.priceBasis ?? '—'}${l.priceRuleCode ? ` · rule ${l.priceRuleCode}` : ''}${l.tradeSchemeCode ? ` · scheme ${l.tradeSchemeCode}` : ''}${l.overrideReason ? ` · override: ${l.overrideReason}` : ''} · ordered ${l.orderedPaidUnits}${l.orderedFreeUnits ? ` + ${l.orderedFreeUnits} free` : ''} ${l.unitCode} (${l.orderedTotalBase} base) · invoiced ${l.invoicedTotalBase} base · reserved ${l.reservedBase} base · remaining ${l.remainingTotalBase} base`)
  }
  if (view.invoices?.length) infoLines.push(`Linked invoices: ${(view.invoices as Array<Record<string, any>>).map((i) => `${i.invoiceNo} (${i.status}, ${moneyText(Number(i.totalPaise))})`).join(' · ')}`)
  if (view.challans?.length) infoLines.push(`Linked delivery challans: ${(view.challans as Array<Record<string, any>>).map((c) => `${c.challanNo} (${c.status})`).join(' · ')}`)
  if (order.reference) infoLines.push(`Customer reference: ${order.reference}${order.sourceReference ? ` · source ref ${order.sourceReference}` : ''}`)
  if (order.deliveryType === 'delivery') infoLines.push(`Delivery: ${order.deliveryNote ?? 'delivery note not recorded'}`)
  else infoLines.push('Fulfilment: pickup at the shop')
  if (order.source && order.source !== 'counter') infoLines.push(`Order received via ${order.source} — source reference only; no consent, payment or promise is inferred from the message.`)
  if (order.notes) infoLines.push(`Order note: ${order.notes}`)
  const doc: PrintDocument = {
    documentType: 'order',
    documentId: order.id,
    documentNo: order.orderNo,
    documentDate: order.requestedDate,
    partyName: String(customer.name ?? 'Customer'),
    status: order.status,
    amountPaise: Number(order.totalPaise),
    seller: sellerFromSnapshot(ctx.db, ctx.actor.storeId, {}),
    party: partyFromSnapshot(customer),
    items,
    totals,
    tenders: [],
    meta: [
      { label: 'Order no.', value: order.orderNo },
      { label: 'Requested date', value: order.requestedDate },
      { label: 'Status', value: String(order.status).replace(/_/g, ' ') },
      { label: 'Source', value: order.source },
      { label: 'Reference', value: order.reference ?? '—' },
      { label: 'Fulfilment', value: order.deliveryType === 'delivery' ? 'Delivery' : 'Pickup' },
      { label: 'Quote policy', value: order.wholesalePolicy ? `${order.wholesalePolicy}${order.wholesalePolicyReference ? ` · ref ${order.wholesalePolicyReference}` : ''}` : '—' },
    ],
    notes: 'Customer sale order / quotation — NOT A TAX INVOICE. Synthetic scheme-GST assumption only; not tax advice.',
    infoLines,
  }
  return { saleId: null, document: doc }
}

/** STK-02 delivery challan print document: delivery only, clearly NOT A TAX INVOICE. */
function loadStk02ChallanDocument(ctx: ServiceContext, challanId: string): LoadedPrintDocument {
  const view = getChallanForPrint(ctx, challanId) as Record<string, any>
  const c = view.challan
  const customer = (c.customer ?? {}) as Record<string, unknown>
  const items: PrintItem[] = (c.lines as Array<Record<string, any>>).map((l) => ({
    lineNo: l.lineNo,
    name: String(l.product?.name ?? ''),
    strength: l.product?.strength ?? null,
    packLabel: l.product?.packLabel ?? null,
    hsn: l.product?.hsn ?? null,
    batchNo: [...new Set((l.lots as Array<Record<string, any>>).map((lot) => lot.batchNo))].join(', ') || null,
    expiry: [...new Set((l.lots as Array<Record<string, any>>).map((lot) => lot.expiryDate))].join(', ') || null,
    qty: Number(l.qtyUnits),
    unitLabel: String(l.unitCode ?? ''),
    freeQty: Number(l.freeQtyUnits),
    ratePaise: 0,
    mrpPaise: 0,
    discountPaise: 0,
    taxRateBp: 0,
    taxPaise: 0,
    amountPaise: 0,
  }))
  const infoLines: string[] = []
  infoLines.push('DELIVERY CHALLAN — NOT A TAX INVOICE. Delivery document only: no stock movement, taxable supply, payable or receivable arises on this challan; those arise once at the linked invoice.')
  infoLines.push(`Order: ${c.orderNo ?? '—'}${c.orderReference ? ` · customer reference ${c.orderReference}` : ''} · Status: ${c.status}`)
  infoLines.push(`Dispatched quantity: ${c.summary.totalQtyBase} base (${c.summary.paidQtyBase} paid + ${c.summary.freeQtyBase} free) · Invoiced against this challan: ${c.summary.invoicedQtyBase} base`)
  for (const l of c.lines as Array<Record<string, any>>) {
    infoLines.push(`${l.product?.name ?? 'Item'}: ${l.qtyUnits}${l.freeQtyUnits ? ` + ${l.freeQtyUnits} free` : ''} ${l.unitCode} (${l.qtyBase} base) — lots ${(l.lots as Array<Record<string, any>>).map((lot) => `${lot.batchNo} exp ${lot.expiryDate} (${lot.qtyBase} base)`).join(', ')}`)
  }
  if (c.receivedBy) infoLines.push(`Received by: ${c.receivedBy}${c.vehicleRef ? ` · vehicle ${c.vehicleRef}` : ''}`)
  if (c.invoices?.length) infoLines.push(`Linked invoices: ${(c.invoices as Array<Record<string, any>>).map((i) => `${i.invoiceNo} (${i.status})`).join(' · ')}`)
  if (c.deliveryNote) infoLines.push(`Delivery note: ${c.deliveryNote}`)
  if (c.notes) infoLines.push(`Challan note: ${c.notes}`)
  if (c.status === 'cancelled') infoLines.push(`CANCELLED: ${c.cancelReason ?? 'cancelled'}${c.cancelledAt ? ` at ${c.cancelledAt}` : ''}`)
  const doc: PrintDocument = {
    documentType: 'challan',
    documentId: c.id,
    documentNo: c.challanNo,
    documentDate: c.businessDate,
    partyName: String(customer.name ?? 'Customer'),
    status: c.status,
    amountPaise: null,
    seller: sellerFromSnapshot(ctx.db, ctx.actor.storeId, {}),
    party: partyFromSnapshot(customer),
    items,
    totals: null,
    tenders: [],
    meta: [
      { label: 'Challan no.', value: c.challanNo },
      { label: 'Date', value: c.businessDate },
      { label: 'Order no.', value: c.orderNo ?? '—' },
      { label: 'Reference', value: c.orderReference ?? '—' },
      { label: 'Fulfilment', value: c.deliveryType === 'delivery' ? 'Delivery' : 'Pickup' },
      { label: 'Received by', value: c.receivedBy ?? '—' },
      { label: 'Vehicle', value: c.vehicleRef ?? '—' },
      { label: 'Status', value: c.status },
    ],
    notes: 'Delivery challan — NOT A TAX INVOICE. Tax invoice to follow on the linked invoice. Synthetic pilot document; no tax/payable is created by this challan.',
    infoLines,
  }
  return { saleId: null, document: doc }
}

function loadOrderDocument(ctx: ServiceContext, orderId: string): LoadedPrintDocument {
  // SYS-12 'order' documents cover CRM-04 staff orders and STK-02 customer sale orders.
  // Try the staff-order view first; a non-staff id falls through to the STK-02 sale-order loader.
  try {
    return loadStaffOrderDocument(ctx, orderId)
  } catch (error) {
    if (error instanceof AppError && error.status === 404) return loadStk02SaleOrderDocument(ctx, orderId)
    throw error
  }
}

function loadStaffOrderDocument(ctx: ServiceContext, orderId: string): LoadedPrintDocument {
  const order = getStaffOrder(ctx, orderId)
  const items: PrintItem[] = order.lines.map((line) => ({
    lineNo: line.lineNo,
    name: line.productName,
    strength: line.strength,
    packLabel: null,
    hsn: null,
    batchNo: null,
    expiry: null,
    qty: line.qtyUnits,
    unitLabel: line.unitLabel,
    freeQty: 0,
    ratePaise: 0,
    mrpPaise: 0,
    discountPaise: 0,
    taxRateBp: 0,
    taxPaise: 0,
    amountPaise: 0,
  }))
  const infoLines: string[] = []
  if (order.depositPaise) infoLines.push(`Deposit received: ${moneyText(order.depositPaise)}${order.unappliedDepositPaise ? ` · unapplied ${moneyText(order.unappliedDepositPaise)}` : ''}`)
  if (order.fulfillmentType === 'delivery') {
    infoLines.push(`Delivery: ${order.deliveryAddress ?? 'address not recorded'}${order.deliveryWindow ? ` (${order.deliveryWindow})` : ''}`)
  } else {
    infoLines.push('Fulfilment: pickup at the shop')
  }
  if (order.sales.length) infoLines.push(`Invoiced as: ${order.sales.map((s) => s.invoiceNo).join(', ')}`)
  if (order.notes) infoLines.push(`Order note: ${order.notes}`)
  const seller = sellerFromSnapshot(ctx.db, ctx.actor.storeId, {})
  const party: PrintParty = { name: order.customerName, phone: order.customerPhone, gstin: null, address: order.deliveryAddress, stateCode: null }
  const doc: PrintDocument = {
    documentType: 'order',
    documentId: order.id,
    documentNo: order.orderNo,
    documentDate: order.orderDate,
    partyName: order.customerName,
    status: order.status,
    amountPaise: null,
    seller,
    party,
    items,
    totals: null,
    tenders: [],
    meta: [
      { label: 'Order no.', value: order.orderNo },
      { label: 'Order date', value: order.orderDate },
      { label: 'Fulfilment', value: order.fulfillmentType === 'delivery' ? 'Delivery' : 'Pickup' },
      { label: 'Status', value: order.status.replace(/_/g, ' ') },
      { label: 'Source', value: order.source },
    ],
    notes: order.notes ?? null,
    infoLines,
  }
  return { saleId: null, document: doc }
}

const LEDGER_TYPE_LABELS: Record<string, string> = {
  sale: 'Invoice',
  payment_receipt: 'Receipt',
  payment_made: 'Payment',
  shift_correction: 'Correction',
  opening: 'Opening',
  sale_return: 'Return',
  refund: 'Refund',
}

function ledgerTypeLabel(entryType: string, docType: string): string {
  return LEDGER_TYPE_LABELS[entryType] ?? LEDGER_TYPE_LABELS[docType] ?? entryType.replace(/_/g, ' ')
}

function loadStatementDocument(ctx: ServiceContext, customerId: string): LoadedPrintDocument {
  const detail = getCustomerDetail(ctx, customerId)
  const rows: PrintStatementRow[] = []
  let running = 0
  let totalDebit = 0
  let totalCredit = 0
  for (const entry of detail.ledger.entries) {
    const amount = Number(entry.amountPaise)
    const debit = amount > 0 ? amount : 0
    const credit = amount < 0 ? -amount : 0
    totalDebit += debit
    totalCredit += credit
    running += amount
    rows.push({
      date: entry.docDate,
      type: ledgerTypeLabel(entry.entryType, entry.docType),
      docNo: entry.docNo,
      description: entry.description,
      debitPaise: debit,
      creditPaise: credit,
      balancePaise: running,
    })
  }
  const asOn = businessDate(ctx)
  const doc: PrintDocument = {
    documentType: 'collection_statement',
    documentId: detail.id,
    documentNo: `STMT/${asOn.replace(/-/g, '')}/${detail.id.slice(0, 8)}`,
    documentDate: asOn,
    partyName: detail.name,
    status: 'ledger',
    amountPaise: detail.ledger.outstandingPaise,
    seller: sellerFromSnapshot(ctx.db, ctx.actor.storeId, {}),
    party: {
      name: detail.name,
      phone: detail.phone,
      gstin: detail.gstin,
      address: detail.address,
      stateCode: detail.stateCode,
    },
    items: [],
    totals: null,
    tenders: [],
    meta: [
      { label: 'Statement no.', value: `STMT/${asOn.replace(/-/g, '')}/${detail.id.slice(0, 8)}` },
      { label: 'As on', value: asOn },
      { label: 'Party', value: detail.name },
    ],
    notes: null,
    statement: {
      asOn,
      rows,
      openingBalancePaise: 0,
      closingBalancePaise: detail.ledger.balancePaise,
      outstandingPaise: detail.ledger.outstandingPaise,
      totalDebitPaise: totalDebit,
      totalCreditPaise: totalCredit,
    },
  }
  return { saleId: null, document: doc }
}

function moneyText(paise: number): string {
  return `₹${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

function loadDocument(ctx: ServiceContext, documentType: PrintDocumentType, documentId: string): LoadedPrintDocument {
  assertDocumentAccess(ctx, documentType)
  if (documentType === 'receipt') return loadSaleDocument(ctx, documentId)
  if (documentType === 'invoice') return saleDocFor(ctx, 'invoice', loadSaleDocument(ctx, documentId))
  if (documentType === 'challan') {
    // SYS-12 challan printing covers the legacy challan-against-invoice (posted sale) and the
    // STK-02 delivery challan (its own DC-numbered, not-yet-invoiced document).
    const saleRow = ctx.db.prepare('SELECT id FROM sales WHERE id = ? AND store_id = ?').get(documentId, ctx.actor.storeId)
    if (saleRow) return saleDocFor(ctx, 'challan', loadSaleDocument(ctx, documentId))
    return loadStk02ChallanDocument(ctx, documentId)
  }
  if (documentType === 'order') return loadOrderDocument(ctx, documentId)
  return loadStatementDocument(ctx, documentId)
}

export function listPrintDocumentChoices(
  ctx: ServiceContext,
  documentType: PrintDocumentType,
  documentId: string,
): PrintDocument | null {
  try {
    return loadDocument(ctx, documentType, documentId).document
  } catch {
    return null
  }
}

// ────────────────────────────── Snapshot hashing ─────────────────────────────

export function documentSnapshotHash(document: PrintDocument): string {
  return createHash('sha256').update(stableStringify(document)).digest('hex')
}

// ────────────────────────────────── Preview ─────────────────────────────────

export interface PreviewResult {
  html: string
  paper: ReturnType<typeof paperView>
  copies: number
  template: PrintTemplateView | PrintTemplateSnapshot
  document: { documentType: PrintDocumentType; documentId: string; documentNo: string; documentDate: string; partyName: string }
}

function defaultTemplateFor(ctx: ServiceContext, documentType: PrintDocumentType): PrintTemplateView {
  ensureBuiltinTemplates(ctx)
  const row = ctx.db.prepare('SELECT * FROM print_templates WHERE store_id = ? AND document_type = ? ORDER BY is_default DESC, is_builtin DESC, name ASC LIMIT 1').get(ctx.actor.storeId, documentType) as TemplateRow | undefined
  if (!row) throw notFound('Print template')
  return mapTemplate(row)
}

function templateForUse(ctx: ServiceContext, documentType: PrintDocumentType, templateId: string | null | undefined): PrintTemplateView {
  ensureBuiltinTemplates(ctx)
  if (templateId) {
    const row = getTemplateRow(ctx.db, ctx.actor.storeId, templateId)
    const view = mapTemplate(row)
    if (view.documentType !== documentType) {
      throw badRequest('TEMPLATE_DOCUMENT_MISMATCH', `Template “${view.name}” is for ${view.documentType}, not ${documentType}.`)
    }
    return view
  }
  return defaultTemplateFor(ctx, documentType)
}

export function previewPrintDocument(
  ctx: ServiceContext,
  input: { documentType?: unknown; documentId?: unknown; templateId?: unknown },
): PreviewResult {
  assertPrintUse(ctx)
  const documentType = docAccessAndType(input.documentType)
  const documentId = cleanText(input.documentId, 120, 'documentId')
  if (!documentId) throw badRequest('VALIDATION_ERROR', 'documentId is required')
  const templateId = cleanText(input.templateId ?? null, 120, 'templateId')
  const template = templateForUse(ctx, documentType, templateId)
  const { document } = loadDocument(ctx, documentType, documentId)
  const snapshot = toTemplateSnapshot(template)
  const html = renderPrintDocumentHtml(document, snapshot, {
    action: 'print',
    attemptNo: 0,
    reprintOfAttemptNo: null,
    generatedAt: ctx.now().toISOString(),
    preview: true,
  })
  return {
    html,
    paper: paperView(template.paper),
    copies: template.copies,
    template,
    document: {
      documentType,
      documentId: document.documentId,
      documentNo: document.documentNo,
      documentDate: document.documentDate,
      partyName: document.partyName,
    },
  }
}

export function previewSampleTemplate(ctx: ServiceContext, input: TemplateDraftInput): PreviewResult {
  assertPrintUse(ctx)
  const fields = normaliseTemplate(input, { mode: 'draft' })
  const template: PrintTemplateSnapshot = {
    id: null,
    name: fields.name,
    documentType: fields.documentType,
    paper: fields.paper,
    printerName: fields.printerName,
    copies: fields.copies,
    marginTopMm: fields.marginTopMm,
    marginRightMm: fields.marginRightMm,
    marginBottomMm: fields.marginBottomMm,
    marginLeftMm: fields.marginLeftMm,
    columns: fields.columns,
    options: fields.options,
    isBuiltin: false,
    notes: fields.notes,
  }
  const document = samplePrintDocument(fields.documentType)
  const html = renderPrintDocumentHtml(document, template, {
    action: 'print',
    attemptNo: 0,
    reprintOfAttemptNo: null,
    generatedAt: ctx.now().toISOString(),
    preview: true,
  })
  return {
    html,
    paper: paperView(fields.paper),
    copies: fields.copies,
    template,
    document: {
      documentType: fields.documentType,
      documentId: 'sample',
      documentNo: document.documentNo,
      documentDate: document.documentDate,
      partyName: document.partyName,
    },
  }
}

// ───────────────────────────── Attempts / jobs ──────────────────────────────

export interface PrintAttemptView {
  id: string
  documentType: PrintDocumentType
  documentId: string
  documentNo: string | null
  documentDate: string | null
  templateId: string | null
  templateName: string
  paper: PrintPaper
  paperLabel: string
  copies: number
  action: PrintAttemptAction
  attemptNo: number
  status: PrintAttemptStatus
  reprintOf: string | null
  reason: string | null
  note: string | null
  failureReason: string | null
  documentSnapshotSha256: string
  actorUserId: string | null
  actorName: string | null
  createdAt: string
  attemptedAt: string | null
  confirmedAt: string | null
  updatedAt: string
}

interface AttemptRow {
  id: string
  store_id: string
  document_type: string
  document_id: string
  document_no: string | null
  document_date: string | null
  template_id: string | null
  template_name: string
  template_snapshot_json: string
  document_snapshot_json: string
  paper: string
  copies: number
  action: string
  attempt_no: number
  status: string
  reprint_of: string | null
  idempotency_key: string | null
  request_fingerprint: string
  reason: string | null
  note: string | null
  failure_reason: string | null
  document_snapshot_sha256: string
  actor_user_id: string | null
  created_at: string
  attempted_at: string | null
  confirmed_at: string | null
  updated_at: string
  actor_name?: string | null
}

function mapAttempt(row: AttemptRow): PrintAttemptView {
  return {
    id: row.id,
    documentType: row.document_type as PrintDocumentType,
    documentId: row.document_id,
    documentNo: row.document_no,
    documentDate: row.document_date,
    templateId: row.template_id,
    templateName: row.template_name,
    paper: row.paper as PrintPaper,
    paperLabel: PRINT_PAPERS[row.paper as PrintPaper]?.shortLabel ?? row.paper,
    copies: Number(row.copies),
    action: row.action as PrintAttemptAction,
    attemptNo: Number(row.attempt_no),
    status: row.status as PrintAttemptStatus,
    reprintOf: row.reprint_of,
    reason: row.reason,
    note: row.note,
    failureReason: row.failure_reason,
    documentSnapshotSha256: row.document_snapshot_sha256,
    actorUserId: row.actor_user_id,
    actorName: row.actor_name ?? null,
    createdAt: row.created_at,
    attemptedAt: row.attempted_at,
    confirmedAt: row.confirmed_at,
    updatedAt: row.updated_at,
  }
}

function attemptsForDocument(db: Db, storeId: string, documentType: PrintDocumentType, documentId: string): AttemptRow[] {
  return db
    .prepare('SELECT a.*, u.display_name AS actor_name FROM print_attempts a LEFT JOIN users u ON u.id = a.actor_user_id WHERE a.store_id = ? AND a.document_type = ? AND a.document_id = ? ORDER BY a.attempt_no ASC')
    .all(storeId, documentType, documentId) as unknown as AttemptRow[]
}

function getAttemptRow(db: Db, storeId: string, id: string): AttemptRow {
  const row = db.prepare('SELECT a.*, u.display_name AS actor_name FROM print_attempts a LEFT JOIN users u ON u.id = a.actor_user_id WHERE a.store_id = ? AND a.id = ?').get(storeId, id) as AttemptRow | undefined
  if (!row) throw notFound('Print attempt')
  return row
}

export interface PrintJobInput {
  documentType?: unknown
  documentId?: unknown
  templateId?: unknown
  copies?: unknown
  reprintOf?: unknown
  reason?: unknown
  note?: unknown
  idempotencyKey?: unknown
}

export interface PrintJobResult {
  attempt: PrintAttemptView
  html: string
  paper: ReturnType<typeof paperView>
  document: { documentType: PrintDocumentType; documentId: string; documentNo: string; documentDate: string; partyName: string }
  duplicate: boolean
  /** For a reprint: whether the current source snapshot still hashes to the original attempt's snapshot. */
  originalSnapshotMatches: boolean | null
}

function attemptRenderResult(ctx: ServiceContext, row: AttemptRow, duplicate: boolean): PrintJobResult {
  const templateSnapshot = fromJson<PrintTemplateSnapshot>(row.template_snapshot_json, {} as PrintTemplateSnapshot)
  const documentSnapshot = fromJson<PrintDocument>(row.document_snapshot_json, {} as PrintDocument)
  // Replay must render exactly like the original response: derive the REPRINT
  // reference from the stored reprint_of row (never null) and re-evaluate the
  // original-snapshot comparison the same way as a fresh reprint.
  let reprintOfAttemptNo: number | null = null
  if (row.reprint_of) {
    const origin = ctx.db.prepare('SELECT attempt_no FROM print_attempts WHERE id = ? AND store_id = ?').get(row.reprint_of, ctx.actor.storeId) as { attempt_no: number } | undefined
    reprintOfAttemptNo = origin ? Number(origin.attempt_no) : null
  }
  const html = renderPrintDocumentHtml(documentSnapshot, templateSnapshot, {
    action: row.action as PrintAttemptAction,
    attemptNo: Number(row.attempt_no),
    reprintOfAttemptNo,
    generatedAt: row.created_at,
    attemptId: row.id,
  })
  let originalSnapshotMatches: boolean | null = null
  if (row.action === 'reprint') {
    try {
      const current = loadDocument(ctx, row.document_type as PrintDocumentType, row.document_id).document
      originalSnapshotMatches = documentSnapshotHash(current) === row.document_snapshot_sha256
    } catch {
      // Live source unavailable/not printable (e.g. voided) → unknown; replay still renders the stored snapshot.
      originalSnapshotMatches = null
    }
  }
  return {
    attempt: mapAttempt(row),
    html,
    paper: paperView(row.paper as PrintPaper),
    document: {
      documentType: row.document_type as PrintDocumentType,
      documentId: row.document_id,
      documentNo: row.document_no ?? '',
      documentDate: row.document_date ?? '',
      partyName: documentSnapshot.partyName ?? '',
    },
    duplicate,
    originalSnapshotMatches,
  }
}

function normaliseCopiesInput(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null
  return Math.round(parseNumber(value, 'copies'))
}

/**
 * Fingerprint of the complete requested print action. Idempotency binds to this
 * (document, template, copies, reprint target, reason, note) — not just the
 * document — so the same key cannot silently return an attempt for a different
 * request. Omitted optional fields (template/copies/reason/note) are null here.
 */
function requestFingerprint(input: {
  documentType: PrintDocumentType
  documentId: string
  templateId: string | null
  copies: number | null
  reprintOf: string | null
  reason: string | null
  note: string | null
}): string {
  return createHash('sha256').update(stableStringify(input)).digest('hex')
}

function latestPriorAttempt(db: Db, storeId: string, documentType: PrintDocumentType, documentId: string): AttemptRow | undefined {
  return db
    .prepare('SELECT a.*, u.display_name AS actor_name FROM print_attempts a LEFT JOIN users u ON u.id = a.actor_user_id WHERE a.store_id = ? AND a.document_type = ? AND a.document_id = ? ORDER BY a.attempt_no DESC LIMIT 1')
    .get(storeId, documentType, documentId) as AttemptRow | undefined
}

function mirrorPrintEvent(ctx: ServiceContext, attemptId: string, documentType: PrintDocumentType, documentId: string, paper: string, action: PrintAttemptAction, note: string | null): void {
  if (documentType !== 'receipt' && documentType !== 'invoice' && documentType !== 'challan') return
  // `print_events.sale_id` joins to sales. STK-02 delivery challans have their own DC-#### ids
  // (not sale rows): they stay in SYS-12 print_attempts only and must never pollute sale report joins.
  if (documentType === 'challan') {
    const sale = ctx.db.prepare('SELECT 1 FROM sales WHERE id = ? AND store_id = ?').get(documentId, ctx.actor.storeId)
    if (!sale) return
  }
  ctx.db
    .prepare("INSERT INTO print_events(id, store_id, sale_id, kind, format, action, actor_user_id, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(attemptId, ctx.actor.storeId, documentId, documentType, paper, action, ctx.actor.userId, note, ctx.now().toISOString())
}

export function createPrintJob(ctx: ServiceContext, input: PrintJobInput): PrintJobResult {
  assertPrintUse(ctx)
  return withImmediate(ctx.db, () => {
    const documentType = docAccessAndType(input.documentType)
    const documentId = cleanText(input.documentId, 120, 'documentId')
    if (!documentId) throw badRequest('VALIDATION_ERROR', 'documentId is required')
    const idempotencyKey = cleanText(input.idempotencyKey ?? null, 120, 'idempotencyKey')
    const reprintOfId = cleanText(input.reprintOf ?? null, 120, 'reprintOf')
    const note = cleanText(input.note ?? null, 300, 'note')
    let reason = cleanText(input.reason ?? null, 300, 'reason')
    const templateIdInput = cleanText(input.templateId ?? null, 120, 'templateId')
    const copiesInput = normaliseCopiesInput(input.copies)
    assertDocumentAccess(ctx, documentType)
    ensureBuiltinTemplates(ctx)
    const fingerprint = requestFingerprint({ documentType, documentId, templateId: templateIdInput, copies: copiesInput, reprintOf: reprintOfId, reason, note })

    if (idempotencyKey) {
      const existing = ctx.db
        .prepare('SELECT a.*, u.display_name AS actor_name FROM print_attempts a LEFT JOIN users u ON u.id = a.actor_user_id WHERE a.store_id = ? AND a.idempotency_key = ?')
        .get(ctx.actor.storeId, idempotencyKey) as AttemptRow | undefined
      if (existing) {
        if (existing.request_fingerprint !== fingerprint) {
          throw conflict('IDEMPOTENCY_KEY_REUSED', 'This idempotency key was already used for a different print request (document, template, copies, action, reprint reference or reason differs). Use a new key for a new print action.')
        }
        return attemptRenderResult(ctx, existing, true)
      }
    }

    const now = ctx.now()
    const nowStr = now.toISOString()
    const attemptId = newId()
    const prior = attemptsForDocument(ctx.db, ctx.actor.storeId, documentType, documentId)
    const priorLatest = prior.length ? prior[prior.length - 1] : undefined
    let templateSnapshot: PrintTemplateSnapshot
    let documentSnapshot: PrintDocument
    let documentHash: string
    let action: PrintAttemptAction
    let attemptNo = prior.length + 1
    let reprintOf: string | null = null
    let reprintOfAttemptNo: number | null = null
    let originalSnapshotMatches: boolean | null = null
    let copies: number
    let templateId: string | null

    if (reprintOfId) {
      // Original reprint: use the stored snapshot + template snapshot of the referenced attempt.
      const referenced = getAttemptRow(ctx.db, ctx.actor.storeId, reprintOfId)
      if (referenced.document_type !== documentType || referenced.document_id !== documentId) {
        throw badRequest('REPRINT_TARGET_MISMATCH', 'The reprint reference belongs to a different document. Select the original document to reprint it.')
      }
      if (!reason) {
        if (referenced.status === 'failed') reason = 'Printer error — reprint original'
        else throw badRequest('REPRINT_REASON_REQUIRED', 'Enter a reprint reason before reprinting (reprints are audited separately from the first print).')
      }
      templateSnapshot = fromJson<PrintTemplateSnapshot>(referenced.template_snapshot_json, {} as PrintTemplateSnapshot)
      documentSnapshot = fromJson<PrintDocument>(referenced.document_snapshot_json, {} as PrintDocument)
      documentHash = referenced.document_snapshot_sha256
      action = 'reprint'
      reprintOf = referenced.id
      reprintOfAttemptNo = Number(referenced.attempt_no)
      copies = Number(referenced.copies)
      templateId = referenced.template_id
      // The live source must still be printable: a sale voided after the original
      // print cannot be re-presented as a valid tax invoice/receipt from a stored
      // snapshot (it would lack the VOID marker). Block with a clear message.
      try {
        const currentLoaded = loadDocument(ctx, documentType, documentId)
        if (currentLoaded.saleStatus !== undefined && currentLoaded.saleStatus !== 'posted') {
          throw conflict('SALE_VOIDED', 'This sale was voided. The original can no longer be reprinted as a valid invoice/receipt; use Invoices to reprint the original receipt (marked VOIDED) or the void record instead.')
        }
        originalSnapshotMatches = documentSnapshotHash(currentLoaded.document) === documentHash
      } catch (error) {
        if (error instanceof AppError && error.code === 'SALE_NOT_POSTED') {
          throw conflict('SALE_VOIDED', 'This sale was voided. The original can no longer be reprinted as a valid invoice/receipt; use Invoices to reprint the original receipt (marked VOIDED) or the void record instead.')
        }
        if (error instanceof AppError) throw error
        originalSnapshotMatches = null
      }
    } else {
      const template = templateForUse(ctx, documentType, templateIdInput)
      templateSnapshot = toTemplateSnapshot(template)
      templateId = template.id
      const loaded = loadDocument(ctx, documentType, documentId)
      documentSnapshot = loaded.document
      documentHash = documentSnapshotHash(documentSnapshot)
      if (prior.length > 0) {
        action = 'reprint'
        reprintOf = priorLatest?.id ?? null
        reprintOfAttemptNo = priorLatest ? Number(priorLatest.attempt_no) : null
        if (!reason) throw badRequest('REPRINT_REASON_REQUIRED', 'Enter a reprint reason before reprinting (reprints are audited separately from the first print).')
      } else {
        action = 'print'
      }
      copies = copiesInput === null ? template.copies : copiesInput
      if (!Number.isInteger(copies) || copies < 1 || copies > 5) throw badRequest('INVALID_PRINT_COPIES', 'Copies must be a whole number from 1 to 5')
      // Copy overrides are honoured for the attempt, but the stored template snapshot keeps its own copies for future reprints of this attempt.
      templateSnapshot = { ...templateSnapshot, copies }
    }

    const html = renderPrintDocumentHtml(documentSnapshot, templateSnapshot, {
      action,
      attemptNo,
      reprintOfAttemptNo,
      generatedAt: nowStr,
      attemptId,
    })

    ctx.db
      .prepare(
        `INSERT INTO print_attempts(id, store_id, document_type, document_id, document_no, document_date, template_id, template_name, template_snapshot_json, document_snapshot_json, paper, copies, action, attempt_no, status, reprint_of, idempotency_key, request_fingerprint, reason, note, failure_reason, document_snapshot_sha256, actor_user_id, created_at, attempted_at, confirmed_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'prepared', ?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL, NULL, ?)`,
      )
      .run(
        attemptId,
        ctx.actor.storeId,
        documentType,
        documentId,
        documentSnapshot.documentNo,
        documentSnapshot.documentDate,
        templateId,
        templateSnapshot.name,
        toJson(templateSnapshot),
        toJson(documentSnapshot),
        templateSnapshot.paper,
        copies,
        action,
        attemptNo,
        reprintOf,
        idempotencyKey,
        fingerprint,
        reason,
        note,
        documentHash,
        ctx.actor.userId,
        nowStr,
        nowStr,
      )

    // NB: print_events is NOT written at `prepared` (see updatePrintAttemptStatus):
    // it mirrors only attempts whose browser print dialog actually opened.

    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: action === 'reprint' ? 'print.job.reprinted' : 'print.job.prepared',
      entityType: 'print_attempt',
      entityId: attemptId,
      reason: reason ?? null,
      after: {
        documentType,
        documentId,
        documentNo: documentSnapshot.documentNo,
        documentDate: documentSnapshot.documentDate,
        templateId,
        templateName: templateSnapshot.name,
        paper: templateSnapshot.paper,
        copies,
        action,
        attemptNo,
        status: 'prepared',
        reprintOf,
        idempotencyKey: idempotencyKey ?? null,
        requestFingerprint: fingerprint,
        documentSnapshotSha256: documentHash,
        originalSnapshotMatches,
      },
      now,
    })

    const row = getAttemptRow(ctx.db, ctx.actor.storeId, attemptId)
    return { attempt: mapAttempt(row), html, paper: paperView(templateSnapshot.paper), document: { documentType, documentId, documentNo: documentSnapshot.documentNo, documentDate: documentSnapshot.documentDate, partyName: documentSnapshot.partyName }, duplicate: false, originalSnapshotMatches }
  })
}

const STATUS_TRANSITIONS: Record<PrintAttemptStatus, PrintAttemptStatus[]> = {
  prepared: ['attempted', 'failed'],
  attempted: ['confirmed', 'failed'],
  confirmed: [],
  failed: [],
}

export interface PrintStatusInput {
  status?: unknown
  reason?: unknown
  note?: unknown
}

/**
 * Record what the browser/staff could establish about a print attempt.
 * - attempted: the browser opened the print dialog (the only thing the browser can observe).
 * - confirmed: staff confirmed the paper copy came out correctly.
 * - failed: staff saw a printer error / paper-out / cancelled dialog.
 * A final attempt cannot change status; reprint the original instead.
 */
export function updatePrintAttemptStatus(ctx: ServiceContext, attemptId: string, input: PrintStatusInput): PrintAttemptView {
  assertPrintUse(ctx)
  return withImmediate(ctx.db, () => {
    const row = getAttemptRow(ctx.db, ctx.actor.storeId, attemptId)
    const target = input.status
    if (target !== 'attempted' && target !== 'confirmed' && target !== 'failed') {
      throw badRequest('INVALID_PRINT_STATUS', 'status must be attempted, confirmed or failed')
    }
    const reason = cleanText(input.reason ?? null, 300, 'reason')
    const note = cleanText(input.note ?? null, 300, 'note')
    if (row.status === target) return mapAttempt(row)
    const allowed = STATUS_TRANSITIONS[row.status as PrintAttemptStatus] ?? []
    if (!allowed.includes(target)) {
      throw conflict(
        'PRINT_ATTEMPT_FINAL',
        `Print attempt #${row.attempt_no} is already “${row.status}”. Reprint the original document to create a new attempt; a final attempt cannot change status.`,
      )
    }
    const now = ctx.now()
    const nowStr = now.toISOString()
    const failureReason = target === 'failed' ? reason ?? 'Marked failed by staff (printer error or paper out)' : row.failure_reason
    ctx.db
      .prepare(
        `UPDATE print_attempts SET status = ?, failure_reason = ?, note = COALESCE(?, note), attempted_at = COALESCE(attempted_at, ?), confirmed_at = CASE WHEN ? = 'confirmed' THEN ? ELSE confirmed_at END, updated_at = ? WHERE id = ? AND store_id = ?`,
      )
      .run(target, failureReason, note, target === 'attempted' ? nowStr : null, target, nowStr, nowStr, attemptId, ctx.actor.storeId)
    // print_events mirrors an attempt exactly when/if the browser print dialog
    // actually opened (first transition to `attempted`), in the same transaction
    // and with the same id. Prepared-only attempts and prepared→failed (dialog
    // never opened) never appear in print_events or the RPT-03 feed.
    if (target === 'attempted') {
      const mirrored = ctx.db.prepare('SELECT 1 FROM print_events WHERE id = ?').get(attemptId)
      if (!mirrored) mirrorPrintEvent(ctx, attemptId, row.document_type as PrintDocumentType, row.document_id, row.paper, row.action as PrintAttemptAction, row.reason ?? row.note)
    }
    const auditAction = target === 'attempted' ? 'print.job.attempted' : target === 'confirmed' ? 'print.job.confirmed' : 'print.job.failed'
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: auditAction,
      entityType: 'print_attempt',
      entityId: attemptId,
      reason: reason ?? null,
      after: {
        documentType: row.document_type,
        documentId: row.document_id,
        documentNo: row.document_no,
        attemptNo: row.attempt_no,
        previousStatus: row.status,
        status: target,
        reason: reason ?? null,
        note: note ?? null,
        failureReason,
      },
      now,
    })
    return mapAttempt(getAttemptRow(ctx.db, ctx.actor.storeId, attemptId))
  })
}

export function listPrintAttempts(
  ctx: ServiceContext,
  input: { documentType?: string | null; documentId?: string | null; status?: string | null; limit?: unknown } = {},
): { items: PrintAttemptView[]; total: number } {
  const canRead = ['print.use', 'audit.read', 'report.audit'].some((p) => ctx.actor.permissions.has(p as Permission))
  if (!canRead) throw forbidden('Missing permission: print.use or audit.read', { permission: 'print.use' })
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const where: string[] = ['a.store_id = ?']
  const params: unknown[] = [storeId]
  if (input.documentType) {
    where.push('a.document_type = ?')
    params.push(docAccessAndType(input.documentType))
  }
  if (input.documentId) {
    where.push('a.document_id = ?')
    params.push(String(input.documentId))
  }
  if (input.status) {
    if (!['prepared', 'attempted', 'confirmed', 'failed'].includes(input.status)) throw badRequest('INVALID_PRINT_STATUS', 'Unknown print status filter')
    where.push('a.status = ?')
    params.push(input.status)
  }
  const limit = cleanLimit(input.limit, 30, 100)
  const whereSql = where.join(' AND ')
  const total = (db.prepare(`SELECT COUNT(*) AS c FROM print_attempts a WHERE ${whereSql}`).get(...(params as never[])) as { c: number }).c
  const rows = db
    .prepare(`SELECT a.*, u.display_name AS actor_name FROM print_attempts a LEFT JOIN users u ON u.id = a.actor_user_id WHERE ${whereSql} ORDER BY a.created_at DESC, a.rowid DESC LIMIT ?`)
    .all(...(params as never[]), limit) as unknown as AttemptRow[]
  return { items: rows.map(mapAttempt), total }
}
