/**
 * SYS-16 — low-level, transaction-safe helpers for the durable outbox.
 *
 * This module deliberately has no dependency on the outbox dispatcher or on
 * sales/purchasing services, so any posting transaction (sale, purchase order
 * placement, cancellation) can enqueue an external operation inside its own
 * `BEGIN IMMEDIATE` unit. The external work itself never runs here: a local
 * document is committed first and only then is the outbox attempted.
 */
import { newId, toJson, type Db } from '../db'
import { writeAudit } from '../audit'
import { badRequest, conflict } from '../../shared/errors'

export const EXTERNAL_KINDS = [
  'digital_payment_verification',
  'supplier_order',
  'outbound_message',
  'network_integration',
] as const
export type ExternalKind = (typeof EXTERNAL_KINDS)[number]

export const OUTBOX_STATUSES = ['unavailable', 'queued', 'pending', 'confirmed', 'failed', 'cancelled'] as const
export type OutboxStatus = (typeof OUTBOX_STATUSES)[number]

/** Bounded retry budget for every external operation (per attempt run). */
export const OUTBOX_MAX_ATTEMPTS = 3

export interface EnqueueOutboxInput {
  storeId: string
  kind: ExternalKind
  idempotencyKey: string
  payload: Record<string, unknown>
  sourceType?: string | null
  sourceId?: string | null
  sourceCreatedAt?: string | null
  createdBy?: string | null
  actorUserId?: string | null
  now: Date
}

export function isExternalKind(kind: unknown): kind is ExternalKind {
  return (EXTERNAL_KINDS as readonly string[]).includes(String(kind))
}

function assertKind(kind: unknown): asserts kind is ExternalKind {
  if (!isExternalKind(kind)) {
    throw badRequest('INVALID_OUTBOX_KIND', `kind must be one of: ${EXTERNAL_KINDS.join(', ')}`, { kind })
  }
}

export interface PaymentReferenceConflict {
  source: 'tender' | 'outbox'
  tenderId?: string
  invoiceNo?: string | null
  outboxId?: string
}

/**
 * SYS-16 duplicate payment reference guard. A provider/manual reference may
 * confirm at most one payment in a store: either an existing open/confirmed
 * tender on a posted sale already carries it, or an already-confirmed digital
 * payment verification outbox row recorded it as its provider reference.
 * `tenderId`/`outboxId` identify the payment being confirmed so it does not
 * conflict with itself.
 */
export function findPaymentReferenceConflict(
  db: Db,
  input: { storeId: string; reference: string; tenderId?: string | null; outboxId?: string | null },
): PaymentReferenceConflict | null {
  const reference = input.reference.trim()
  if (!reference) return null
  const tender = db
    .prepare(
      `SELECT t.id AS tender_id, s.invoice_no AS invoice_no
       FROM tenders t JOIN sales s ON s.id = t.sale_id
       WHERE s.store_id = ? AND t.reference = ? AND t.id <> ? AND t.status IN ('pending','confirmed') AND s.status = 'posted'
       LIMIT 1`,
    )
    .get(input.storeId, reference, input.tenderId ?? '') as { tender_id: string; invoice_no: string | null } | undefined
  if (tender) return { source: 'tender', tenderId: tender.tender_id, invoiceNo: tender.invoice_no }
  const outbox = db
    .prepare(
      `SELECT id FROM outbox
       WHERE store_id = ? AND kind = 'digital_payment_verification' AND status = 'confirmed' AND external_ref = ? AND id <> ?
       LIMIT 1`,
    )
    .get(input.storeId, reference, input.outboxId ?? '') as { id: string } | undefined
  if (outbox) return { source: 'outbox', outboxId: outbox.id }
  return null
}

/** Stable key-order JSON used only to compare an idempotent replay payload. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(',')}}`
}

/**
 * Insert (or replay) one durable external operation. Idempotent on
 * `(store, idempotencyKey)`: the same kind/payload returns the existing row
 * without a second insert, audit event or provider request; a different
 * payload under the same key is a conflict.
 */
export function enqueueOutboxOperation(db: Db, input: EnqueueOutboxInput): { id: string; created: boolean } {
  assertKind(input.kind)
  const key = String(input.idempotencyKey ?? '').trim()
  if (!key) throw badRequest('VALIDATION_ERROR', 'idempotencyKey is required for an outbox operation')
  if (key.length > 200) throw badRequest('VALIDATION_ERROR', 'idempotencyKey must be at most 200 characters')
  const payload = input.payload && typeof input.payload === 'object' && !Array.isArray(input.payload) ? input.payload : {}
  const payloadJson = toJson(payload)

  const existing = db.prepare('SELECT * FROM outbox WHERE store_id = ? AND idempotency_key = ?').get(input.storeId, key) as
    | { id: string; kind: string; payload_json: string }
    | undefined
  if (existing) {
    if (existing.kind !== input.kind || stableStringify(JSON.parse(existing.payload_json)) !== stableStringify(payload)) {
      throw conflict('OUTBOX_IDEMPOTENCY_CONFLICT', 'This idempotency key is already used by a different outbox operation', {
        idempotencyKey: key,
        existingId: existing.id,
        existingKind: existing.kind,
      })
    }
    return { id: existing.id, created: false }
  }

  const id = newId()
  const nowIso = input.now.toISOString()
  db.prepare(
    `INSERT INTO outbox (id, store_id, kind, idempotency_key, payload_json, status, attempts, max_attempts,
       source_type, source_id, source_created_at, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'queued', 0, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.storeId,
    input.kind,
    key,
    payloadJson,
    OUTBOX_MAX_ATTEMPTS,
    input.sourceType ?? null,
    input.sourceId ?? null,
    input.sourceCreatedAt ?? nowIso,
    input.createdBy ?? input.actorUserId ?? null,
    nowIso,
    nowIso,
  )
  writeAudit(db, {
    storeId: input.storeId,
    actorUserId: input.actorUserId ?? input.createdBy ?? null,
    action: 'outbox.enqueued',
    entityType: 'outbox',
    entityId: id,
    after: { kind: input.kind, idempotencyKey: key, sourceType: input.sourceType ?? null, sourceId: input.sourceId ?? null, status: 'queued' },
    now: input.now,
  })
  return { id, created: true }
}

/**
 * Keep a digital-payment verification outbox row aligned with the authoritative
 * tender state when the tender is resolved through the existing manual
 * confirm/fail/void workflow. The tender remains the source of truth; this only
 * stops the outbox from claiming a verification is still outstanding.
 */
export function syncDigitalPaymentOutboxOnTenderResolution(
  db: Db,
  input: {
    storeId: string
    tenderId: string
    outcome: 'confirmed' | 'failed' | 'refunded'
    actorUserId?: string | null
    externalRef?: string | null
    note?: string | null
    now: Date
  },
): void {
  const rows = db
    .prepare("SELECT * FROM outbox WHERE store_id = ? AND kind = 'digital_payment_verification' AND source_id = ?")
    .all(input.storeId, input.tenderId) as Array<Record<string, any>>
  if (rows.length === 0) return
  const nowIso = input.now.toISOString()
  for (const row of rows) {
    if (input.outcome === 'confirmed') {
      if (row.status === 'confirmed') continue
      db.prepare(
        `UPDATE outbox SET status = 'confirmed', provider = COALESCE(provider, 'manual'), provider_status = COALESCE(provider_status, 'manual_confirmed'),
           external_ref = COALESCE(?, external_ref), provider_acknowledged_at = COALESCE(provider_acknowledged_at, ?),
           confirmed_by = ?, confirmed_at = ?, last_error_code = NULL, last_error = NULL, next_attempt_at = NULL, updated_at = ?
         WHERE id = ?`,
      ).run(input.externalRef ?? null, nowIso, input.actorUserId ?? null, nowIso, nowIso, row.id)
      writeAudit(db, {
        storeId: input.storeId,
        actorUserId: input.actorUserId ?? null,
        action: 'outbox.confirmed',
        entityType: 'outbox',
        entityId: row.id,
        before: { status: row.status },
        after: { status: 'confirmed', provider: 'manual', externalRef: input.externalRef ?? row.external_ref ?? null },
        metadata: { reconciledFromTender: input.tenderId, note: input.note ?? null },
        now: input.now,
      })
    } else if (row.status === 'queued' || row.status === 'pending' || row.status === 'unavailable') {
      const code = input.outcome === 'refunded' ? 'TENDER_REFUNDED' : 'TENDER_FAILED'
      db.prepare(
        `UPDATE outbox SET status = 'failed', last_error_code = ?, last_error = ?, next_attempt_at = NULL, updated_at = ? WHERE id = ?`,
      ).run(code, input.note ?? `Digital payment tender ${input.outcome} outside the provider`, nowIso, row.id)
      writeAudit(db, {
        storeId: input.storeId,
        actorUserId: input.actorUserId ?? null,
        action: 'outbox.failed',
        entityType: 'outbox',
        entityId: row.id,
        before: { status: row.status },
        after: { status: 'failed', lastErrorCode: code },
        metadata: { reconciledFromTender: input.tenderId, note: input.note ?? null },
        now: input.now,
      })
    }
  }
}

/**
 * Cancel any still-open outbox operation for a local source that has been
 * cancelled (e.g. a placed purchase order). An already-confirmed request is
 * immutable evidence of what was sent; it is not downgraded.
 */
export function cancelOutboxForSource(
  db: Db,
  input: { storeId: string; sourceType: string; sourceId: string; reason: string; actorUserId?: string | null; now: Date },
): void {
  const rows = db
    .prepare("SELECT * FROM outbox WHERE store_id = ? AND source_type = ? AND source_id = ? AND status IN ('queued','pending','unavailable')")
    .all(input.storeId, input.sourceType, input.sourceId) as Array<Record<string, any>>
  const nowIso = input.now.toISOString()
  for (const row of rows) {
    db.prepare("UPDATE outbox SET status = 'cancelled', last_error_code = 'SOURCE_CANCELLED', last_error = ?, next_attempt_at = NULL, updated_at = ? WHERE id = ?").run(
      input.reason,
      nowIso,
      row.id,
    )
    writeAudit(db, {
      storeId: input.storeId,
      actorUserId: input.actorUserId ?? null,
      action: 'outbox.cancelled',
      entityType: 'outbox',
      entityId: row.id,
      reason: input.reason,
      before: { status: row.status },
      after: { status: 'cancelled', lastErrorCode: 'SOURCE_CANCELLED' },
      metadata: { sourceType: input.sourceType, sourceId: input.sourceId },
      now: input.now,
    })
  }
}
