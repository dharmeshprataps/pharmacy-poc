import type { Db } from './db'
import { newId, toJson } from './db'

export interface AuditInput {
  storeId: string
  actorUserId?: string | null
  action: string
  entityType: string
  entityId?: string | null
  reason?: string | null
  before?: unknown
  after?: unknown
  metadata?: unknown
  now: Date
}

/** Append an audit event inside the caller's transaction. */
export function writeAudit(db: Db, input: AuditInput): string {
  const id = newId()
  db.prepare(
    `INSERT INTO audit_events(id, store_id, actor_user_id, action, entity_type, entity_id, reason, before_json, after_json, metadata_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.storeId,
    input.actorUserId ?? null,
    input.action,
    input.entityType,
    input.entityId ?? null,
    input.reason ?? null,
    input.before === undefined ? null : toJson(input.before),
    input.after === undefined ? null : toJson(input.after),
    input.metadata === undefined ? null : toJson(input.metadata),
    input.now.toISOString(),
  )
  return id
}

export interface AuditQuery {
  from?: string
  to?: string
  actorUserId?: string
  entityType?: string
  entityId?: string
  action?: string
  limit?: number
  offset?: number
}

export function listAudit(db: Db, storeId: string, q: AuditQuery = {}): { rows: unknown[]; total: number } {
  const where: string[] = ['store_id = ?']
  const params: unknown[] = [storeId]
  if (q.from) {
    where.push('created_at >= ?')
    params.push(q.from)
  }
  if (q.to) {
    where.push('created_at <= ?')
    params.push(q.to)
  }
  if (q.actorUserId) {
    where.push('actor_user_id = ?')
    params.push(q.actorUserId)
  }
  if (q.entityType) {
    where.push('entity_type = ?')
    params.push(q.entityType)
  }
  if (q.entityId) {
    where.push('entity_id = ?')
    params.push(q.entityId)
  }
  if (q.action) {
    where.push('action = ?')
    params.push(q.action)
  }
  const whereSql = where.join(' AND ')
  const total = (db.prepare(`SELECT COUNT(*) AS c FROM audit_events WHERE ${whereSql}`).get(...(params as never[])) as { c: number }).c
  const rawLimit = Number(q.limit ?? 100)
  const rawOffset = Number(q.offset ?? 0)
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 500) : 100
  const offset = Number.isFinite(rawOffset) ? Math.max(Math.trunc(rawOffset), 0) : 0
  const rows = db
    .prepare(`SELECT * FROM audit_events WHERE ${whereSql} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`)
    .all(...(params as never[]), limit, offset)
  return { rows, total }
}
