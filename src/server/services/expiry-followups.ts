/**
 * EXP-05 — expiry exposure / claim follow-up tasks (staff assignment).
 *
 * A task assigns accountability for a lot (optionally a specific supplier return / claim) to an active
 * staff user. The EXP-05 report derives its "owner" dimension from the latest OPEN task for a lot or
 * claim; closed tasks remain as history and are shown in drill-downs. Status transitions are audited:
 * open -> done (completed), open -> cancelled, done/cancelled -> open (reopened), plus reassignment /
 * due-date / note updates. Tasks are workflow records, not financial documents.
 */
import type { Db } from '../db'
import { newId, withImmediate } from '../db'
import type { ServiceContext } from '../context'
import { assertPermission, businessDate } from '../context'
import { badRequest, conflict, notFound } from '../../shared/errors'
import { isIsoDate } from '../../shared/dates'
import { writeAudit } from '../audit'
import { assertAnyPermission } from './finance'
import { permissionsForRole, type Role } from '../../shared/permissions'

export const EXPIRY_FOLLOWUP_STATUSES = ['open', 'done', 'cancelled'] as const
export type ExpiryFollowupStatus = (typeof EXPIRY_FOLLOWUP_STATUSES)[number]

export interface ExpiryFollowupRow {
  id: string
  store_id: string
  lot_id: string
  supplier_return_id: string | null
  title: string
  note: string | null
  assignee_user_id: string
  status: ExpiryFollowupStatus
  due_date: string | null
  created_by: string
  created_at: string
  updated_by: string | null
  updated_at: string
  closed_by: string | null
  closed_at: string | null
}

export interface ExpiryFollowupView {
  id: string
  lotId: string
  supplierReturnId: string | null
  title: string
  note: string | null
  assigneeUserId: string
  assigneeName: string
  status: ExpiryFollowupStatus
  dueDate: string | null
  overdue: boolean
  createdBy: string
  createdByName: string
  createdAt: string
  updatedBy: string | null
  updatedByName: string | null
  updatedAt: string
  closedBy: string | null
  closedByName: string | null
  closedAt: string | null
  lot: { productId: string; skuCode: string; productName: string; batchNo: string; expiryDate: string; rack: string | null }
  returnNo: string | null
}

export interface ListExpiryFollowupsInput {
  status?: string
  lotId?: string
  supplierReturnId?: string
  assigneeUserId?: string
  limit?: number
  offset?: number
}

export interface CreateExpiryFollowupInput {
  lotId: string
  supplierReturnId?: string | null
  assigneeUserId: string
  dueDate?: string | null
  note?: string | null
  title?: string | null
}

export interface UpdateExpiryFollowupInput {
  assigneeUserId?: string
  dueDate?: string | null
  note?: string | null
  title?: string
  status?: ExpiryFollowupStatus
}

type StaffUser = { id: string; displayName: string; username: string; roles: string[] }

function userDisplayName(db: Db, userId: string | null | undefined): string {
  if (!userId) return ''
  const row = db.prepare('SELECT display_name, username FROM users WHERE id = ?').get(userId) as { display_name: string; username: string } | undefined
  return row?.display_name || row?.username || userId
}

function rolesWithExpiryManage(roles: string[]): boolean {
  return roles.some((role) => (permissionsForRole(role as Role) as readonly string[]).includes('expiry.manage'))
}

/**
 * Active staff users in the store who can actually act on an expiry follow-up (hold `expiry.manage`:
 * owner, pharmacist or stock clerk). Cashier/accountant are deliberately not assignable — an assignment
 * must go to someone who can manage the expiry/claim workflow.
 */
export function listExpiryAssignees(db: Db, storeId: string): StaffUser[] {
  const users = db
    .prepare(
      `SELECT u.id, u.username, u.display_name FROM users u JOIN user_stores us ON us.user_id = u.id AND us.store_id = ? WHERE u.active = 1 ORDER BY u.display_name COLLATE NOCASE, u.username`,
    )
    .all(storeId) as Array<{ id: string; username: string; display_name: string }>
  return users
    .map((user) => {
      const roles = db.prepare('SELECT role FROM user_roles WHERE user_id = ? AND store_id = ? ORDER BY role').all(user.id, storeId) as Array<{ role: string }>
      return { id: user.id, displayName: user.display_name || user.username, username: user.username, roles: roles.map((r) => r.role) }
    })
    .filter((user) => rolesWithExpiryManage(user.roles))
}

function validateAssignee(db: Db, storeId: string, userId: string): void {
  const row = db
    .prepare('SELECT u.id FROM users u JOIN user_stores us ON us.user_id = u.id AND us.store_id = ? WHERE u.id = ? AND u.active = 1')
    .get(storeId, userId)
  if (!row) throw badRequest('INVALID_ASSIGNEE', 'Assignee must be an active staff user belonging to this store', { assigneeUserId: userId })
  const roles = (db.prepare('SELECT role FROM user_roles WHERE user_id = ? AND store_id = ?').all(userId, storeId) as Array<{ role: string }>).map((r) => r.role)
  if (!rolesWithExpiryManage(roles)) {
    throw badRequest('INVALID_ASSIGNEE', 'Assignee must hold expiry.manage (owner, pharmacist or stock clerk) to act on an expiry follow-up', { assigneeUserId: userId, roles })
  }
}

function readTaskRow(db: Db, storeId: string, id: string): ExpiryFollowupRow {
  const row = db.prepare('SELECT * FROM expiry_followup_tasks WHERE id = ? AND store_id = ?').get(id, storeId) as ExpiryFollowupRow | undefined
  if (!row) throw notFound('Expiry follow-up task')
  return row
}

function taskView(db: Db, row: ExpiryFollowupRow, bd: string): ExpiryFollowupView {
  const lot = db
    .prepare(
      `SELECT l.product_id, p.sku_code, p.name AS product_name, l.batch_no, l.expiry_date, COALESCE(NULLIF(l.rack, ''), p.default_rack) AS rack
       FROM lots l JOIN products p ON p.id = l.product_id WHERE l.id = ? AND l.store_id = ?`,
    )
    .get(row.lot_id, row.store_id) as { product_id: string; sku_code: string; product_name: string; batch_no: string; expiry_date: string; rack: string | null } | undefined
  const sr = row.supplier_return_id
    ? (db.prepare('SELECT return_no FROM supplier_returns WHERE id = ? AND store_id = ?').get(row.supplier_return_id, row.store_id) as { return_no: string } | undefined)
    : undefined
  return {
    id: row.id,
    lotId: row.lot_id,
    supplierReturnId: row.supplier_return_id,
    title: row.title,
    note: row.note,
    assigneeUserId: row.assignee_user_id,
    assigneeName: userDisplayName(db, row.assignee_user_id),
    status: row.status,
    dueDate: row.due_date,
    overdue: row.status === 'open' && row.due_date !== null && row.due_date < bd,
    createdBy: row.created_by,
    createdByName: userDisplayName(db, row.created_by),
    createdAt: row.created_at,
    updatedBy: row.updated_by,
    updatedByName: row.updated_by ? userDisplayName(db, row.updated_by) : null,
    updatedAt: row.updated_at,
    closedBy: row.closed_by,
    closedByName: row.closed_by ? userDisplayName(db, row.closed_by) : null,
    closedAt: row.closed_at,
    lot: lot
      ? {
          productId: lot.product_id,
          skuCode: lot.sku_code,
          productName: lot.product_name,
          batchNo: lot.batch_no,
          expiryDate: lot.expiry_date,
          rack: lot.rack,
        }
      : { productId: '', skuCode: '', productName: '', batchNo: '', expiryDate: '', rack: null },
    returnNo: sr?.return_no ?? null,
  }
}

/** Internal: all task views for a store (report/drilldown use); callers must have authorised the read. */
export function loadExpiryFollowups(db: Db, storeId: string, filters: { lotId?: string; supplierReturnId?: string } = {}): ExpiryFollowupView[] {
  const bd = (db.prepare('SELECT business_date FROM stores WHERE id = ?').get(storeId) as { business_date: string } | undefined)?.business_date ?? ''
  const where = ['store_id = ?']
  const params: unknown[] = [storeId]
  if (filters.lotId) {
    where.push('lot_id = ?')
    params.push(filters.lotId)
  }
  if (filters.supplierReturnId) {
    where.push('supplier_return_id = ?')
    params.push(filters.supplierReturnId)
  }
  const rows = db.prepare(`SELECT * FROM expiry_followup_tasks WHERE ${where.join(' AND ')} ORDER BY created_at DESC, rowid DESC`).all(...(params as never[])) as unknown as ExpiryFollowupRow[]
  return rows.map((row) => taskView(db, row, bd))
}

/**
 * Open-task ownership index for the EXP-05 report.
 *  - byLot: latest OPEN task for a lot (used for stock exposure owner and as claim fallback)
 *  - byReturn: latest OPEN task linked to a claim (takes precedence for that claim's owner)
 * "Latest" = updated_at DESC, created_at DESC, rowid DESC (deterministic).
 */
export function loadOpenFollowupIndex(db: Db, storeId: string): {
  byLot: Map<string, ExpiryFollowupView>
  byReturn: Map<string, ExpiryFollowupView>
  openByLot: Map<string, ExpiryFollowupView[]>
  openByReturn: Map<string, ExpiryFollowupView[]>
} {
  const bd = (db.prepare('SELECT business_date FROM stores WHERE id = ?').get(storeId) as { business_date: string } | undefined)?.business_date ?? ''
  const rows = db
    .prepare("SELECT * FROM expiry_followup_tasks WHERE store_id = ? AND status = 'open' ORDER BY updated_at DESC, created_at DESC, rowid DESC")
    .all(storeId) as unknown as ExpiryFollowupRow[]
  const byLot = new Map<string, ExpiryFollowupView>()
  const lotLevelByLot = new Map<string, ExpiryFollowupView>()
  const byReturn = new Map<string, ExpiryFollowupView>()
  const openByLot = new Map<string, ExpiryFollowupView[]>()
  const openByReturn = new Map<string, ExpiryFollowupView[]>()
  for (const row of rows) {
    const view = taskView(db, row, bd)
    // A lot-level task (no supplier_return_id) owns the stock exposure. A claim-specific task owns
    // that claim only; it becomes the lot fallback owner only when no lot-level task exists.
    if (!row.supplier_return_id && !lotLevelByLot.has(row.lot_id)) lotLevelByLot.set(row.lot_id, view)
    openByLot.set(row.lot_id, [...(openByLot.get(row.lot_id) ?? []), view])
    if (row.supplier_return_id) {
      if (!byReturn.has(row.supplier_return_id)) byReturn.set(row.supplier_return_id, view)
      openByReturn.set(row.supplier_return_id, [...(openByReturn.get(row.supplier_return_id) ?? []), view])
    }
  }
  for (const [lotId, tasks] of openByLot) {
    const lotOwner = lotLevelByLot.get(lotId) ?? tasks[0]
    if (lotOwner) byLot.set(lotId, lotOwner)
  }
  return { byLot, byReturn, openByLot, openByReturn }
}

export function listExpiryFollowups(ctx: ServiceContext, input: ListExpiryFollowupsInput = {}): { items: ExpiryFollowupView[]; total: number; openCount: number; overdueCount: number } {
  assertAnyPermission(ctx, ['expiry.read', 'report.inventory', 'expiry.manage'], 'Viewing expiry follow-up tasks requires expiry.read or report.inventory')
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const bd = businessDate(ctx)
  if (input.status && input.status !== 'all' && !EXPIRY_FOLLOWUP_STATUSES.includes(input.status as ExpiryFollowupStatus)) {
    throw badRequest('VALIDATION_ERROR', 'status must be open, done, cancelled or all')
  }
  const where = ['store_id = ?']
  const params: unknown[] = [storeId]
  if (input.status && input.status !== 'all') {
    where.push('status = ?')
    params.push(input.status)
  }
  if (input.lotId) {
    where.push('lot_id = ?')
    params.push(input.lotId)
  }
  if (input.supplierReturnId) {
    where.push('supplier_return_id = ?')
    params.push(input.supplierReturnId)
  }
  if (input.assigneeUserId) {
    where.push('assignee_user_id = ?')
    params.push(input.assigneeUserId)
  }
  const rows = db.prepare(`SELECT * FROM expiry_followup_tasks WHERE ${where.join(' AND ')} ORDER BY status = 'open' DESC, due_date IS NULL, due_date ASC, created_at DESC, rowid DESC`).all(...(params as never[])) as unknown as ExpiryFollowupRow[]
  const items = rows.map((row) => taskView(db, row, bd))
  const allRows = db.prepare('SELECT status, due_date FROM expiry_followup_tasks WHERE store_id = ?').all(storeId) as Array<{ status: string; due_date: string | null }>
  const total = items.length
  const offset = Math.max(0, Math.trunc(Number(input.offset ?? 0) || 0))
  const rawLimit = Number(input.limit ?? 200)
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 500) : 200
  return {
    items: items.slice(offset, offset + limit),
    total,
    openCount: allRows.filter((row) => row.status === 'open').length,
    overdueCount: allRows.filter((row) => row.status === 'open' && row.due_date !== null && row.due_date < bd).length,
  }
}

export function createExpiryFollowup(ctx: ServiceContext, input: CreateExpiryFollowupInput): ExpiryFollowupView {
  assertPermission(ctx, 'expiry.manage')
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const now = ctx.now()
  const nowStr = now.toISOString()
  const bd = businessDate(ctx)
  const lot = db
    .prepare(
      `SELECT l.id, l.batch_no, l.expiry_date, p.sku_code, p.name AS product_name FROM lots l JOIN products p ON p.id = l.product_id WHERE l.id = ? AND l.store_id = ?`,
    )
    .get(input.lotId, storeId) as { id: string; batch_no: string; expiry_date: string; sku_code: string; product_name: string } | undefined
  if (!lot) throw notFound('Lot')
  if (input.supplierReturnId) {
    const sr = db.prepare('SELECT id, lot_id FROM supplier_returns WHERE id = ? AND store_id = ?').get(input.supplierReturnId, storeId) as { id: string; lot_id: string } | undefined
    if (!sr) throw notFound('Supplier return')
    if (sr.lot_id !== input.lotId) throw conflict('RETURN_LOT_MISMATCH', 'The supplier return does not belong to the selected lot', { lotId: input.lotId, supplierReturnId: input.supplierReturnId })
  }
  validateAssignee(db, storeId, input.assigneeUserId)
  if (input.dueDate) {
    if (!isIsoDate(input.dueDate)) throw badRequest('INVALID_DUE_DATE', 'dueDate must be a real ISO date (YYYY-MM-DD)')
  }
  const note = input.note?.trim() || null
  if (note && note.length > 500) throw badRequest('VALIDATION_ERROR', 'note must be at most 500 characters')
  const title = input.title?.trim() || `Expiry follow-up: ${lot.product_name} · ${lot.batch_no}`
  if (title.length > 160) throw badRequest('VALIDATION_ERROR', 'title must be at most 160 characters')
  const id = newId()
  // Task row + audit event are committed atomically in one BEGIN IMMEDIATE transaction.
  return withImmediate(db, () => {
    db.prepare(
      `INSERT INTO expiry_followup_tasks(id, store_id, lot_id, supplier_return_id, title, note, assignee_user_id, status, due_date, created_by, created_at, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?)`,
    ).run(id, storeId, input.lotId, input.supplierReturnId ?? null, title, note, input.assigneeUserId, input.dueDate ?? null, ctx.actor.userId, nowStr, ctx.actor.userId, nowStr)
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'expiry.followup.created',
      entityType: 'expiry_followup',
      entityId: id,
      after: { lotId: input.lotId, supplierReturnId: input.supplierReturnId ?? null, assigneeUserId: input.assigneeUserId, dueDate: input.dueDate ?? null, note, title },
      now,
    })
    return taskView(db, readTaskRow(db, storeId, id), bd)
  })
}

export function updateExpiryFollowup(ctx: ServiceContext, id: string, input: UpdateExpiryFollowupInput): ExpiryFollowupView {
  assertPermission(ctx, 'expiry.manage')
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const row = readTaskRow(db, storeId, id)
  const bd = businessDate(ctx)
  const now = ctx.now()
  const nowStr = now.toISOString()
  const has = (key: keyof UpdateExpiryFollowupInput) => Object.prototype.hasOwnProperty.call(input, key)
  if (!['assigneeUserId', 'dueDate', 'note', 'title', 'status'].some((key) => has(key as keyof UpdateExpiryFollowupInput))) {
    throw badRequest('VALIDATION_ERROR', 'Provide at least one of assigneeUserId, dueDate, note, title or status')
  }
  if (has('assigneeUserId')) {
    if (!input.assigneeUserId) throw badRequest('VALIDATION_ERROR', 'assigneeUserId is required')
    validateAssignee(db, storeId, input.assigneeUserId)
  }
  if (has('dueDate') && input.dueDate) {
    if (!isIsoDate(input.dueDate)) throw badRequest('INVALID_DUE_DATE', 'dueDate must be a real ISO date (YYYY-MM-DD)')
  }
  const note = has('note') ? input.note?.trim() || null : row.note
  if (note && note.length > 500) throw badRequest('VALIDATION_ERROR', 'note must be at most 500 characters')
  const title = has('title') ? input.title?.trim() || row.title : row.title
  if (title.length > 160) throw badRequest('VALIDATION_ERROR', 'title must be at most 160 characters')
  const nextStatus = has('status') ? input.status : row.status
  if (nextStatus && !EXPIRY_FOLLOWUP_STATUSES.includes(nextStatus)) throw badRequest('VALIDATION_ERROR', 'status must be open, done or cancelled')
  const from = row.status
  const to = nextStatus ?? row.status
  if (to !== from) {
    const allowed = (from === 'open' && (to === 'done' || to === 'cancelled')) || ((from === 'done' || from === 'cancelled') && to === 'open')
    if (!allowed) throw conflict('INVALID_STATUS_TRANSITION', `Cannot move an expiry follow-up from ${from} to ${to}`, { from, to })
  }
  const assignee = has('assigneeUserId') ? (input.assigneeUserId as string) : row.assignee_user_id
  const dueDate = has('dueDate') ? (input.dueDate ?? null) : row.due_date
  const closing = to !== from && (to === 'done' || to === 'cancelled')
  const reopening = to !== from && to === 'open'
  const closedBy = closing ? ctx.actor.userId : reopening ? null : row.closed_by
  const closedAt = closing ? nowStr : reopening ? null : row.closed_at
  const action =
    to === from
      ? 'expiry.followup.updated'
      : to === 'done'
        ? 'expiry.followup.completed'
        : to === 'cancelled'
          ? 'expiry.followup.cancelled'
          : 'expiry.followup.reopened'
  // Update + audit event are committed atomically in one BEGIN IMMEDIATE transaction.
  return withImmediate(db, () => {
    db.prepare(
      `UPDATE expiry_followup_tasks SET assignee_user_id = ?, title = ?, note = ?, due_date = ?, status = ?, updated_by = ?, updated_at = ?, closed_by = ?, closed_at = ? WHERE id = ? AND store_id = ?`,
    ).run(assignee, title, note, dueDate, to, ctx.actor.userId, nowStr, closedBy, closedAt, id, storeId)
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action,
      entityType: 'expiry_followup',
      entityId: id,
      before: { status: from, assigneeUserId: row.assignee_user_id, dueDate: row.due_date, note: row.note, title: row.title },
      after: { status: to, assigneeUserId: assignee, dueDate, note, title, closedAt },
      now,
    })
    return taskView(db, readTaskRow(db, storeId, id), bd)
  })
}
