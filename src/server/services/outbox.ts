/**
 * SYS-16 — offline external-service degradation, retry and acknowledgement
 * contracts.
 *
 * The counter never waits for a network call. A local document (sale, purchase
 * order, message request) commits first; the external operation is a durable
 * `outbox` row with an idempotency key and an explicit state:
 *
 *   unavailable → the capability is currently down / not configured; the local
 *                 fallback/manual workflow applies (no provider call attempted)
 *   queued      → accepted locally, waiting for its first attempt
 *   pending     → at least one provider attempt was made and the outcome is not
 *                 confirmed yet (timeout or a retryable rejection); a bounded
 *                 backoff decides when the next attempt is due
 *   confirmed   → provider acknowledgement recorded (external reference + time)
 *                 or an operator confirmed the manual fallback
 *   failed      → terminal for this run: non-retryable rejection, an invalid
 *                 acknowledgement, or the retry budget was exhausted
 *   cancelled   → operator/source cancelled before acknowledgement
 *
 * The provider is a pluggable `ExternalGateway`. By default no provider is
 * configured and every kind is `unavailable` with `provider_not_configured`:
 * the app never fabricates a payment/order/message acknowledgement. Tests (and
 * a future approved connector) inject a gateway through `createApp`.
 *
 * A provider acknowledgement never creates a new payment, order or message
 * record. For `digital_payment_verification` it only reconciles the existing
 * pending tender (status confirmed + one tender event); for the other kinds the
 * outbox row itself is the single external-operation record. Retries reuse the
 * same outbox row and idempotency key, so reconnect/retry cannot duplicate a
 * sale, payment or outgoing request.
 */
import { newId, toJson, fromJson, withImmediate, type Db } from '../db'
import type { ServiceContext } from '../context'
import { writeAudit } from '../audit'
import { badRequest, conflict, forbidden, notFound } from '../../shared/errors'
import {
  EXTERNAL_KINDS,
  OUTBOX_STATUSES,
  OUTBOX_MAX_ATTEMPTS,
  stableStringify,
  enqueueOutboxOperation,
  findPaymentReferenceConflict,
  isExternalKind,
  type ExternalKind,
  type OutboxStatus,
} from './outbox-enqueue'
import { confirmTender } from './sales'

export { EXTERNAL_KINDS, OUTBOX_STATUSES, OUTBOX_MAX_ATTEMPTS }
export type { ExternalKind, OutboxStatus }

// ───────────────────────────── gateway contract ─────────────────────────────

export type ExternalCapabilityState = 'available' | 'degraded' | 'unavailable'

export interface ExternalCapability {
  kind: ExternalKind
  state: ExternalCapabilityState
  /** Short machine-readable reason, e.g. provider_not_configured, maintenance, offline. */
  reason?: string | null
  /** Optional advice for how long to wait before the next capability probe. */
  retryAfterSeconds?: number | null
}

export interface ExternalDispatchRequest {
  outboxId: string
  idempotencyKey: string
  storeId: string
  kind: ExternalKind
  attempt: number
  payload: Record<string, unknown>
  /** Local source timestamp (ISO) so the provider can match the request. */
  requestedAt: string
}

/**
 * Result of one provider attempt. `acknowledged` must carry an external
 * reference; an acknowledgement that is malformed or does not match the
 * request (idempotency key / amount) is treated as `invalid` and never
 * confirms anything. Throwing, or not resolving within the policy timeout, is
 * treated as an unknown outcome (timeout/error) and retried with backoff.
 */
export type ExternalGatewayOutcome =
  | {
      outcome: 'acknowledged'
      externalRef: string
      providerStatus?: string | null
      acknowledgedAt?: string | null
      amountPaise?: number
      idempotencyKey?: string
      message?: string | null
    }
  | { outcome: 'rejected'; code?: string; message?: string; retryable?: boolean }
  | { outcome: 'invalid'; code?: string; message?: string }

export interface ExternalGateway {
  /** Stamped on acknowledgements and exposed by capabilities. */
  readonly name: string
  /** Deterministic capability probes. Missing kinds are treated as unavailable. */
  capabilities(now: Date): ExternalCapability[]
  /** One bounded attempt for an outbox item. Must be safe to call again with the same idempotencyKey. */
  dispatch(request: ExternalDispatchRequest): Promise<ExternalGatewayOutcome>
}

export const EXTERNAL_MANUAL_FALLBACK: Record<ExternalKind, string> = {
  digital_payment_verification:
    'Check the UPI/card receipt in the bank or PSP app, then confirm the pending tender manually in Billing or Closing (or use Confirm… here) — or mark it failed there. The sale and stock are already committed locally.',
  supplier_order:
    'Send the purchase order to the distributor by print/export or phone, then record the distributor reference with Confirm… or cancel this transmission. The purchase order is already placed locally.',
  outbound_message:
    'Contact the recipient manually (phone/SMS) and record the outcome with Confirm… and a reference, or cancel it. No message is claimed as sent until confirmed.',
  network_integration:
    'Continue with the local workflow and retry when the connection is available, or record a manual confirmation/cancellation with a note.',
}

/** Default gateway: no provider is configured. It cannot acknowledge anything. */
export const UNCONFIGURED_EXTERNAL_GATEWAY: ExternalGateway = {
  name: 'unconfigured',
  capabilities: () => EXTERNAL_KINDS.map((kind) => ({ kind, state: 'unavailable' as const, reason: 'provider_not_configured' })),
  dispatch: async () => ({ outcome: 'rejected', code: 'PROVIDER_NOT_CONFIGURED', message: 'No external provider is configured', retryable: false }),
}

// ─────────────────────────────── retry policy ───────────────────────────────

export interface OutboxPolicy {
  /** Bounded attempts per run (constant unless a future config changes it). */
  maxAttempts: number
  /** First retry delay; doubles per attempt. */
  baseDelayMs: number
  /** Cap on the exponential backoff. */
  maxDelayMs: number
  /** Provider attempt timeout. */
  timeoutMs: number
  /** Grace added to the provider timeout to form the single-flight lease while an attempt is in flight. */
  leaseGraceMs: number
  /** Maximum rows one dispatch call will attempt. */
  maxDispatchBatch: number
}

export const DEFAULT_OUTBOX_POLICY: OutboxPolicy = {
  maxAttempts: OUTBOX_MAX_ATTEMPTS,
  baseDelayMs: 30_000,
  maxDelayMs: 15 * 60_000,
  timeoutMs: 2_000,
  leaseGraceMs: 5_000,
  maxDispatchBatch: 25,
}

export function resolveOutboxPolicy(partial: Partial<OutboxPolicy> | undefined): OutboxPolicy {
  const merged = { ...DEFAULT_OUTBOX_POLICY, ...(partial ?? {}) }
  for (const key of ['maxAttempts', 'baseDelayMs', 'maxDelayMs', 'timeoutMs', 'leaseGraceMs', 'maxDispatchBatch'] as const) {
    if (!Number.isInteger(merged[key]) || merged[key] <= 0) throw new Error(`Invalid outbox policy: ${key} must be a positive integer`)
  }
  return merged
}

/**
 * Single-flight lease: while a provider attempt is in flight the row's
 * `next_attempt_at` is set to claim time + timeout + grace, so due selection
 * and concurrent claim attempts skip it. After a crash the same row becomes
 * eligible again once the lease has expired, and the stale `in_flight` attempt
 * is closed as `LEASE_EXPIRED` before a fresh attempt number is claimed.
 */
export function outboxLeaseMs(policy: Pick<OutboxPolicy, 'timeoutMs' | 'leaseGraceMs'>): number {
  return policy.timeoutMs + policy.leaseGraceMs
}

function leaseUntil(now: Date, policy: Pick<OutboxPolicy, 'timeoutMs' | 'leaseGraceMs'>): string {
  return new Date(now.getTime() + outboxLeaseMs(policy)).toISOString()
}

/** Deterministic exponential backoff: base, 2×base, 4×base … capped at maxDelayMs. */
export function retryDelayMs(attempts: number, policy: Pick<OutboxPolicy, 'baseDelayMs' | 'maxDelayMs'>): number {
  const exponent = Math.max(0, Math.min(10, attempts - 1))
  return Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** exponent)
}

export interface OutboxDeps {
  gateway: ExternalGateway
  policy: OutboxPolicy
}

// ─────────────────────────────── row / view ─────────────────────────────────

interface OutboxRow {
  id: string
  store_id: string
  kind: ExternalKind
  idempotency_key: string
  payload_json: string
  status: OutboxStatus
  attempts: number
  max_attempts: number
  next_attempt_at: string | null
  last_attempt_at: string | null
  last_error_code: string | null
  last_error: string | null
  external_ref: string | null
  provider: string | null
  provider_status: string | null
  provider_acknowledged_at: string | null
  source_type: string | null
  source_id: string | null
  source_created_at: string | null
  confirmed_by: string | null
  confirmed_at: string | null
  created_by: string | null
  created_at: string
  updated_at: string
}

interface OutboxAttemptRow {
  id: string
  store_id: string
  outbox_id: string
  attempt_no: number
  outcome: string
  error_code: string | null
  message: string | null
  provider_ref: string | null
  started_at: string
  finished_at: string | null
  created_at: string
}

export interface OutboxItemView extends Record<string, unknown> {
  id: string
  kind: ExternalKind
  idempotencyKey: string
  payload: Record<string, unknown>
  status: OutboxStatus
  attempts: number
  maxAttempts: number
  nextAttemptAt: string | null
  lastAttemptAt: string | null
  lastErrorCode: string | null
  lastError: string | null
  externalRef: string | null
  provider: string | null
  providerStatus: string | null
  providerAcknowledgedAt: string | null
  sourceType: string | null
  sourceId: string | null
  sourceCreatedAt: string | null
  confirmedBy: string | null
  confirmedAt: string | null
  createdBy: string | null
  createdAt: string
  updatedAt: string
  manualFallback: string
}

function mapOutbox(row: OutboxRow): OutboxItemView {
  return {
    id: row.id,
    kind: row.kind,
    idempotencyKey: row.idempotency_key,
    payload: fromJson<Record<string, unknown>>(row.payload_json, {}),
    status: row.status,
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    nextAttemptAt: row.next_attempt_at,
    lastAttemptAt: row.last_attempt_at,
    lastErrorCode: row.last_error_code,
    lastError: row.last_error,
    externalRef: row.external_ref,
    provider: row.provider,
    providerStatus: row.provider_status,
    providerAcknowledgedAt: row.provider_acknowledged_at,
    sourceType: row.source_type,
    sourceId: row.source_id,
    sourceCreatedAt: row.source_created_at,
    confirmedBy: row.confirmed_by,
    confirmedAt: row.confirmed_at,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    manualFallback: isExternalKind(row.kind)
      ? EXTERNAL_MANUAL_FALLBACK[row.kind]
      : 'Unrecognised legacy outbox kind from an older version. It is preserved for manual review and is never dispatched automatically; cancel it if no longer needed.',
  }
}

function mapAttempt(row: OutboxAttemptRow): Record<string, unknown> {
  return {
    id: row.id,
    attemptNo: Number(row.attempt_no),
    outcome: row.outcome,
    errorCode: row.error_code,
    message: row.message,
    providerRef: row.provider_ref,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    createdAt: row.created_at,
  }
}

function readRow(db: Db, storeId: string, id: string): OutboxRow {
  const row = db.prepare('SELECT * FROM outbox WHERE id = ? AND store_id = ?').get(id, storeId) as OutboxRow | undefined
  if (!row) throw notFound('Outbox operation')
  return row
}

function readAttempts(db: Db, outboxId: string): Record<string, unknown>[] {
  const rows = db.prepare('SELECT * FROM outbox_attempts WHERE outbox_id = ? ORDER BY attempt_no ASC').all(outboxId) as unknown as OutboxAttemptRow[]
  return rows.map(mapAttempt)
}

// ─────────────────────────────── permissions ────────────────────────────────

function hasAnyPermission(ctx: Pick<ServiceContext, 'actor'>, permissions: string[]): boolean {
  return permissions.some((permission) => ctx.actor.permissions.has(permission as never))
}

/** Read capabilities and outbox state: counter/finance/report roles plus the outbox manager. */
export function assertOutboxRead(ctx: Pick<ServiceContext, 'actor'>): void {
  if (hasAnyPermission(ctx, ['outbox.manage', 'payment.manage', 'report.dashboard'])) return
  throw forbidden('Viewing external-service status requires outbox.manage, payment.manage or report.dashboard', {
    permissions: ['outbox.manage', 'payment.manage', 'report.dashboard'],
  })
}

/**
 * Digital-payment verification is counter/finance work (`payment.manage`);
 * supplier orders, outbound messages and other integrations need the owner's
 * `outbox.manage`. Everyone with `outbox.manage` may act on every kind.
 */
export function allowedOutboxKinds(ctx: Pick<ServiceContext, 'actor'>): ExternalKind[] {
  if (ctx.actor.permissions.has('outbox.manage')) return [...EXTERNAL_KINDS]
  if (ctx.actor.permissions.has('payment.manage')) return ['digital_payment_verification']
  return []
}

function assertKindAction(ctx: Pick<ServiceContext, 'actor'>, kind: ExternalKind): void {
  if (allowedOutboxKinds(ctx).includes(kind)) return
  throw forbidden(
    kind === 'digital_payment_verification'
      ? 'Managing digital-payment verification requires payment.manage or outbox.manage'
      : 'Managing this outbox kind requires outbox.manage',
    { kind, permissions: kind === 'digital_payment_verification' ? ['payment.manage', 'outbox.manage'] : ['outbox.manage'] },
  )
}

// ───────────────────────────── capabilities ─────────────────────────────────

function capabilityFor(gateway: ExternalGateway, kind: ExternalKind, now: Date): ExternalCapability {
  let caps: ExternalCapability[] = []
  try {
    caps = gateway.capabilities(now) ?? []
  } catch {
    caps = []
  }
  const found = Array.isArray(caps) ? caps.find((capability) => capability && capability.kind === kind) : undefined
  if (!found) return { kind, state: 'unavailable', reason: 'provider_not_configured' }
  const state = found.state === 'available' || found.state === 'degraded' || found.state === 'unavailable' ? found.state : 'unavailable'
  return {
    kind,
    state,
    reason: found.reason ?? (state === 'available' ? null : 'unavailable'),
    retryAfterSeconds: Number.isFinite(Number(found.retryAfterSeconds)) ? Number(found.retryAfterSeconds) : null,
  }
}

/** The explicit state/capability contract this module implements (returned by the API for UIs/docs). */
export const OUTBOX_STATE_DEFINITIONS: Record<OutboxStatus, string> = {
  unavailable: 'External capability is down or not configured; no provider call was made. The local sale/order/message is committed and the manual fallback applies.',
  queued: 'Accepted locally with an idempotency key, waiting for its first provider attempt.',
  pending: 'A provider attempt is in flight or its outcome is not confirmed yet (timeout or retryable rejection); one attempt at a time, with a bounded backoff or lease scheduling the next attempt.',
  confirmed: 'Provider acknowledgement recorded (external reference + provider acknowledgement time) or an operator confirmed the manual fallback.',
  failed: 'Terminal for this run: non-retryable rejection, invalid acknowledgement, or the bounded retry budget was exhausted. An operator may retry or confirm manually.',
  cancelled: 'Cancelled by an operator or because the local source (e.g. purchase order) was cancelled before acknowledgement.',
}

function serviceCounts(db: Db, storeId: string, kind: ExternalKind): Record<OutboxStatus, number> {
  const counts: Record<OutboxStatus, number> = { unavailable: 0, queued: 0, pending: 0, confirmed: 0, failed: 0, cancelled: 0 }
  const rows = db.prepare('SELECT status, COUNT(*) AS c FROM outbox WHERE store_id = ? AND kind = ? GROUP BY status').all(storeId, kind) as Array<{ status: OutboxStatus; c: number }>
  for (const row of rows) if (row.status in counts) counts[row.status] = Number(row.c)
  return counts
}

function lastErrorForKind(db: Db, storeId: string, kind: ExternalKind): { at: string | null; code: string | null; message: string | null } {
  const row = db
    .prepare(
      `SELECT updated_at, last_error_code, last_error FROM outbox
       WHERE store_id = ? AND kind = ? AND last_error_code IS NOT NULL
       ORDER BY updated_at DESC, rowid DESC LIMIT 1`,
    )
    .get(storeId, kind) as { updated_at: string; last_error_code: string | null; last_error: string | null } | undefined
  return { at: row?.updated_at ?? null, code: row?.last_error_code ?? null, message: row?.last_error ?? null }
}

function lastAttemptForKind(db: Db, storeId: string, kind: ExternalKind): string | null {
  const row = db.prepare('SELECT MAX(last_attempt_at) AS at FROM outbox WHERE store_id = ? AND kind = ?').get(storeId, kind) as { at: string | null } | undefined
  return row?.at ?? null
}

export function getExternalCapabilities(ctx: ServiceContext, deps: OutboxDeps): Record<string, unknown> {
  assertOutboxRead(ctx)
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const now = ctx.now()
  const services = EXTERNAL_KINDS.map((kind) => {
    const capability = capabilityFor(deps.gateway, kind, now)
    const error = lastErrorForKind(db, storeId, kind)
    return {
      kind,
      state: capability.state,
      reason: capability.reason,
      retryAfterSeconds: capability.retryAfterSeconds ?? null,
      manualFallback: EXTERNAL_MANUAL_FALLBACK[kind],
      counts: serviceCounts(db, storeId, kind),
      lastAttemptAt: lastAttemptForKind(db, storeId, kind),
      lastErrorAt: error.at,
      lastErrorCode: error.code,
      lastError: error.message,
    }
  })
  const knownKinds = EXTERNAL_KINDS.map(() => '?').join(',')
  const legacyOperations = Number(
    (db.prepare(`SELECT COUNT(*) AS c FROM outbox WHERE store_id = ? AND kind NOT IN (${knownKinds}) AND status <> 'cancelled'`).get(storeId, ...EXTERNAL_KINDS) as { c: number }).c,
  )
  return {
    checkedAt: now.toISOString(),
    provider: deps.gateway.name,
    localFirst: true,
    criticalPathBlocked: false,
    policy: deps.policy,
    stateDefinitions: OUTBOX_STATE_DEFINITIONS,
    services,
    summary: {
      available: services.filter((service) => service.state === 'available').length,
      degraded: services.filter((service) => service.state === 'degraded').length,
      unavailable: services.filter((service) => service.state === 'unavailable').length,
      openOperations: services.reduce((sum, service) => sum + service.counts.queued + service.counts.pending + service.counts.unavailable, 0),
      failedOperations: services.reduce((sum, service) => sum + service.counts.failed, 0),
      // Rows carried over from a pre-v13 outbox whose kind is not one of the four known kinds.
      // They are visible/read-only and never auto-dispatched; an owner may cancel them.
      legacyOperations,
    },
  }
}

// ─────────────────────────── list / read / enqueue ──────────────────────────

export interface ListOutboxInput {
  status?: string
  kind?: string
  sourceType?: string
  sourceId?: string
  limit?: number
  offset?: number
}

export function listOutbox(ctx: ServiceContext, input: ListOutboxInput = {}): Record<string, unknown> {
  assertOutboxRead(ctx)
  const storeId = ctx.actor.storeId
  const db = ctx.db
  const where: string[] = ['store_id = ?']
  const params: unknown[] = [storeId]
  if (input.status) {
    const statuses = input.status.split(',').map((value) => value.trim()).filter(Boolean)
    for (const status of statuses) {
      if (!(OUTBOX_STATUSES as readonly string[]).includes(status)) throw badRequest('INVALID_STATUS', `status must be one of: ${OUTBOX_STATUSES.join(', ')}`, { status })
    }
    where.push(`status IN (${statuses.map(() => '?').join(',')})`)
    params.push(...statuses)
  }
  if (input.kind) {
    if (!(EXTERNAL_KINDS as readonly string[]).includes(input.kind)) throw badRequest('INVALID_OUTBOX_KIND', `kind must be one of: ${EXTERNAL_KINDS.join(', ')}`, { kind: input.kind })
    where.push('kind = ?')
    params.push(input.kind)
  }
  if (input.sourceType) {
    where.push('source_type = ?')
    params.push(input.sourceType)
  }
  if (input.sourceId) {
    where.push('source_id = ?')
    params.push(input.sourceId)
  }
  const rawLimit = Number(input.limit ?? 50)
  const rawOffset = Number(input.offset ?? 0)
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 200) : 50
  const offset = Number.isFinite(rawOffset) ? Math.max(Math.trunc(rawOffset), 0) : 0
  const whereSql = where.join(' AND ')
  const total = Number((db.prepare(`SELECT COUNT(*) AS c FROM outbox WHERE ${whereSql}`).get(...(params as never[])) as { c: number }).c)
  const rows = db.prepare(`SELECT * FROM outbox WHERE ${whereSql} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`).all(...(params as never[]), limit, offset) as unknown as OutboxRow[]
  return { items: rows.map(mapOutbox), total, limit, offset }
}

export function getOutboxItem(ctx: ServiceContext, id: string): { item: OutboxItemView; attempts: Record<string, unknown>[] } {
  assertOutboxRead(ctx)
  const row = readRow(ctx.db, ctx.actor.storeId, id)
  return { item: mapOutbox(row), attempts: readAttempts(ctx.db, row.id) }
}

export interface EnqueueExternalOperationInput {
  kind: ExternalKind
  idempotencyKey: string
  payload: Record<string, unknown>
  sourceType?: string | null
  sourceId?: string | null
}

/**
 * `POST /api/outbox` — generic authorized external action (outbound message or
 * a network-dependent integration). Digital-payment verification and supplier
 * orders are enqueued by their source workflow (pending digital tender / placed
 * purchase order) so a caller cannot create a detached payment or order
 * record here.
 */
export function enqueueExternalOperation(ctx: ServiceContext, input: EnqueueExternalOperationInput): { item: OutboxItemView; replayed: boolean } {
  if (!hasAnyPermission(ctx, ['outbox.manage'])) throw forbidden('Creating outbox operations requires outbox.manage', { permission: 'outbox.manage' })
  const kind = input.kind
  if (!(EXTERNAL_KINDS as readonly string[]).includes(kind)) throw badRequest('INVALID_OUTBOX_KIND', `kind must be one of: ${EXTERNAL_KINDS.join(', ')}`, { kind })
  if (kind === 'digital_payment_verification') {
    throw badRequest('OUTBOX_KIND_SOURCE_MANAGED', 'digital_payment_verification outbox rows are created automatically when a sale records a pending UPI/card tender', { kind })
  }
  if (kind === 'supplier_order') {
    throw badRequest('OUTBOX_KIND_SOURCE_MANAGED', 'supplier_order outbox rows are created automatically when a purchase order is placed', { kind })
  }
  const payload = input.payload && typeof input.payload === 'object' && !Array.isArray(input.payload) ? input.payload : {}
  if (kind === 'outbound_message') {
    for (const field of ['channel', 'to', 'body'] as const) {
      if (typeof payload[field] !== 'string' || !String(payload[field]).trim()) {
        throw badRequest('VALIDATION_ERROR', `An outbound_message payload requires a non-empty ${field}`, { field })
      }
    }
  }
  if (kind === 'network_integration') {
    if (typeof payload.integration !== 'string' || !payload.integration.trim()) {
      throw badRequest('VALIDATION_ERROR', 'A network_integration payload requires a non-empty integration name', { field: 'integration' })
    }
  }
  const now = ctx.now()
  const result = withImmediate(ctx.db, () =>
    enqueueOutboxOperation(ctx.db, {
      storeId: ctx.actor.storeId,
      kind,
      idempotencyKey: input.idempotencyKey,
      payload,
      sourceType: input.sourceType ?? kind,
      sourceId: input.sourceId ?? null,
      sourceCreatedAt: now.toISOString(),
      createdBy: ctx.actor.userId,
      actorUserId: ctx.actor.userId,
      now,
    }),
  )
  return { item: mapOutbox(readRow(ctx.db, ctx.actor.storeId, result.id)), replayed: !result.created }
}

// ───────────────────────── manual confirm / cancel ──────────────────────────

export interface ConfirmOutboxInput {
  externalRef?: string | null
  reference?: string | null
  note?: string | null
}

/**
 * Manual fallback: an operator has verified the external outcome out-of-band
 * (bank/UPI app, distributor confirmation, phone call) and records it.
 * For a digital payment this also confirms the pending tender through the
 * existing authoritative tender workflow (same event, audit and duplicate
 * reference checks). Idempotent for an already-confirmed item.
 */
export function confirmOutboxManually(ctx: ServiceContext, id: string, input: ConfirmOutboxInput = {}): { item: OutboxItemView; attempts: Record<string, unknown>[] } {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  return withImmediate(db, () => {
    const row = readRow(db, storeId, id)
    if (!isExternalKind(row.kind)) {
      throw conflict('OUTBOX_LEGACY_KIND', 'An unrecognised legacy outbox kind cannot be confirmed; review or cancel it manually instead', { outboxId: id, kind: row.kind })
    }
    assertKindAction(ctx, row.kind)
    if (row.status === 'confirmed') return { item: mapOutbox(row), attempts: readAttempts(db, id) }
    if (row.status === 'cancelled') throw conflict('OUTBOX_CANCELLED', 'A cancelled outbox operation cannot be confirmed; enqueue a new operation instead', { outboxId: id })
    const now = ctx.now()
    const nowIso = now.toISOString()
    const payload = fromJson<Record<string, unknown>>(row.payload_json, {})
    const externalRef = input.externalRef?.trim() || null
    const note = input.note?.trim() || 'Manually confirmed from external-service outbox'

    if (row.kind === 'digital_payment_verification') {
      const tenderId = typeof payload.tenderId === 'string' ? payload.tenderId : row.source_id
      if (!tenderId) throw badRequest('OUTBOX_PAYLOAD_INVALID', 'This verification outbox row has no linked tender')
      // SYS-16: a manual external-reference override is duplicate-checked exactly like a
      // provider ack: one reference may confirm at most one payment (another open/confirmed
      // tender's reference, or another confirmed verification's provider reference).
      const manualRef = externalRef ?? (input.reference?.trim() || null)
      if (manualRef) {
        const dup = findPaymentReferenceConflict(db, { storeId, reference: manualRef, tenderId, outboxId: id })
        if (dup) {
          throw conflict('DUPLICATE_PROVIDER_REFERENCE', 'This payment reference has already been used to confirm another payment', {
            reference: manualRef,
            ...(dup.invoiceNo ? { invoiceNo: dup.invoiceNo } : {}),
            ...(dup.tenderId ? { tenderId: dup.tenderId } : {}),
            ...(dup.outboxId ? { outboxId: dup.outboxId } : {}),
          })
        }
      }
      // Existing tender workflow: tender-level duplicate-reference checks, tender event,
      // audit and reconciliation of this outbox row. Joins this transaction. The manual
      // reference override becomes the tender reference (checked above and inside confirmTender).
      confirmTender(ctx, tenderId, { reference: manualRef ?? undefined, note })
      if (externalRef) {
        db.prepare('UPDATE outbox SET external_ref = ?, provider_acknowledged_at = COALESCE(provider_acknowledged_at, ?), updated_at = ? WHERE id = ?').run(externalRef, nowIso, nowIso, id)
      } else {
        db.prepare('UPDATE outbox SET provider_acknowledged_at = COALESCE(provider_acknowledged_at, ?), updated_at = ? WHERE id = ?').run(nowIso, nowIso, id)
      }
      return { item: mapOutbox(readRow(db, storeId, id)), attempts: readAttempts(db, id) }
    }

    db.prepare(
      `UPDATE outbox SET status = 'confirmed', provider = 'manual', provider_status = 'manual_confirmed', external_ref = COALESCE(?, external_ref),
         provider_acknowledged_at = ?, confirmed_by = ?, confirmed_at = ?, last_error_code = NULL, last_error = NULL, next_attempt_at = NULL, updated_at = ?
       WHERE id = ?`,
    ).run(externalRef, nowIso, ctx.actor.userId, nowIso, nowIso, id)
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'outbox.confirmed',
      entityType: 'outbox',
      entityId: id,
      before: { status: row.status, externalRef: row.external_ref },
      after: { status: 'confirmed', provider: 'manual', externalRef: externalRef ?? row.external_ref },
      metadata: { manual: true, note },
      now,
    })
    return { item: mapOutbox(readRow(db, storeId, id)), attempts: readAttempts(db, id) }
  })
}

export function cancelOutbox(ctx: ServiceContext, id: string, input: { reason?: string | null } = {}): { item: OutboxItemView; attempts: Record<string, unknown>[] } {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  return withImmediate(db, () => {
    const row = readRow(db, storeId, id)
    if (isExternalKind(row.kind)) {
      assertKindAction(ctx, row.kind)
    } else if (!ctx.actor.permissions.has('outbox.manage')) {
      // Legacy unknown-kind rows are read-only for everyone except the owner/outbox manager,
      // who may clear them with a reason; they are never dispatched automatically.
      throw forbidden('Cancelling an unrecognised legacy outbox kind requires outbox.manage', { kind: row.kind })
    }
    if (row.status === 'cancelled') return { item: mapOutbox(row), attempts: readAttempts(db, id) }
    if (row.status === 'confirmed') throw conflict('OUTBOX_ALREADY_CONFIRMED', 'A confirmed outbox operation cannot be cancelled', { outboxId: id })
    const reason = input.reason?.trim() || 'Cancelled by operator'
    const now = ctx.now()
    const nowIso = now.toISOString()
    db.prepare("UPDATE outbox SET status = 'cancelled', last_error_code = 'CANCELLED_BY_OPERATOR', last_error = ?, next_attempt_at = NULL, updated_at = ? WHERE id = ?").run(reason, nowIso, id)
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'outbox.cancelled',
      entityType: 'outbox',
      entityId: id,
      reason,
      before: { status: row.status },
      after: { status: 'cancelled', lastErrorCode: 'CANCELLED_BY_OPERATOR' },
      now,
    })
    return { item: mapOutbox(readRow(db, storeId, id)), attempts: readAttempts(db, id) }
  })
}

// ───────────────────────────── provider attempts ────────────────────────────

interface AttemptResult {
  id: string
  kind: ExternalKind
  outcome: 'confirmed' | 'pending' | 'failed' | 'unavailable' | 'skipped' | 'reconciled' | 'late'
  status: OutboxStatus
  attempt: number | null
  errorCode?: string | null
  message?: string | null
  externalRef?: string | null
}

interface ClaimedAttempt {
  row: OutboxRow
  attemptNo: number
  startedAt: string
}

function sleepWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<{ kind: 'value'; value: T } | { kind: 'timeout' } | { kind: 'error'; error: unknown }> {
  return new Promise((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve({ kind: 'timeout' })
    }, timeoutMs)
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ kind: 'value', value })
      },
      (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ kind: 'error', error })
      },
    )
  })
}

function isValidIsoTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || value.trim() === '') return false
  return !Number.isNaN(new Date(value).getTime())
}

/** Validate a provider acknowledgement against the request it claims to answer. */
export function validateAcknowledgement(
  outcome: ExternalGatewayOutcome,
  request: { idempotencyKey: string; payload: Record<string, unknown> },
): { ok: true; externalRef: string; providerStatus: string | null; acknowledgedAt: string | null; message: string | null } | { ok: false; code: string; message: string } {
  if (!outcome || typeof outcome !== 'object' || outcome.outcome !== 'acknowledged') {
    return { ok: false, code: 'INVALID_PROVIDER_RESPONSE', message: 'Provider result was not an acknowledged outcome' }
  }
  const externalRef = typeof outcome.externalRef === 'string' ? outcome.externalRef.trim() : ''
  if (!externalRef) return { ok: false, code: 'INVALID_PROVIDER_RESPONSE', message: 'Provider acknowledgement is missing its external reference' }
  if (externalRef.length > 200) return { ok: false, code: 'INVALID_PROVIDER_RESPONSE', message: 'Provider acknowledgement external reference is too long (max 200 characters)' }
  if (outcome.idempotencyKey !== undefined && outcome.idempotencyKey !== null && outcome.idempotencyKey !== request.idempotencyKey) {
    return { ok: false, code: 'PROVIDER_IDEMPOTENCY_MISMATCH', message: 'Provider acknowledgement idempotency key does not match this request' }
  }
  if (outcome.amountPaise !== undefined && outcome.amountPaise !== null) {
    const expected = Number(request.payload.amountPaise)
    if (!Number.isFinite(expected) || Number(outcome.amountPaise) !== expected) {
      return { ok: false, code: 'PROVIDER_AMOUNT_MISMATCH', message: 'Provider acknowledgement amount does not match the local amount' }
    }
  }
  if (outcome.acknowledgedAt !== undefined && outcome.acknowledgedAt !== null && !isValidIsoTimestamp(outcome.acknowledgedAt)) {
    return { ok: false, code: 'INVALID_PROVIDER_RESPONSE', message: 'Provider acknowledgement timestamp is not a valid ISO time' }
  }
  const rawProviderStatus = typeof outcome.providerStatus === 'string' ? outcome.providerStatus.trim() : ''
  if (rawProviderStatus.length > 80) return { ok: false, code: 'INVALID_PROVIDER_RESPONSE', message: 'Provider acknowledgement status is too long (max 80 characters)' }
  return {
    ok: true,
    externalRef,
    providerStatus: rawProviderStatus || 'acknowledged',
    acknowledgedAt: outcome.acknowledgedAt ? new Date(outcome.acknowledgedAt).toISOString() : null,
    message: typeof outcome.message === 'string' && outcome.message.trim() ? outcome.message.trim().slice(0, 1000) : null,
  }
}

function boundText(value: string | null | undefined, max: number): string | null {
  if (value === null || value === undefined) return null
  return String(value).slice(0, max)
}

function readAttemptRow(db: Db, outboxId: string, attemptNo: number): OutboxAttemptRow | undefined {
  return db.prepare('SELECT * FROM outbox_attempts WHERE outbox_id = ? AND attempt_no = ?').get(outboxId, attemptNo) as OutboxAttemptRow | undefined
}

/**
 * A live single-flight lease: an `in_flight` attempt whose lease
 * (started_at + timeout + grace) has not expired yet. While this exists no
 * other dispatch/retry may claim the row. Once the lease has expired the
 * attempt is stale (crash/restart) and a fresh attempt may recover it.
 */
function liveInFlightAttempt(db: Db, outboxId: string, now: Date, policy: Pick<OutboxPolicy, 'timeoutMs' | 'leaseGraceMs'>): OutboxAttemptRow | undefined {
  const attempt = db
    .prepare("SELECT * FROM outbox_attempts WHERE outbox_id = ? AND outcome = 'in_flight' ORDER BY attempt_no DESC LIMIT 1")
    .get(outboxId) as OutboxAttemptRow | undefined
  if (!attempt) return undefined
  const started = new Date(attempt.started_at).getTime()
  if (Number.isNaN(started) || started + outboxLeaseMs(policy) > now.getTime()) return attempt
  return undefined
}

function finishAttemptRow(
  db: Db,
  outboxId: string,
  attemptNo: number,
  outcome: string,
  fields: { errorCode?: string | null; message?: string | null; providerRef?: string | null; nowIso: string },
): void {
  db.prepare(
    "UPDATE outbox_attempts SET outcome = ?, error_code = ?, message = ?, provider_ref = ?, finished_at = ? WHERE outbox_id = ? AND attempt_no = ? AND outcome = 'in_flight'",
  ).run(outcome, boundText(fields.errorCode, 120), boundText(fields.message, 1000), boundText(fields.providerRef, 200), fields.nowIso, outboxId, attemptNo)
}

function lateResult(row: OutboxRow, attemptNo: number, message: string, extra: { externalRef?: string | null; errorCode?: string | null } = {}): AttemptResult {
  return {
    id: row.id,
    kind: row.kind,
    outcome: 'late',
    status: row.status,
    attempt: attemptNo,
    errorCode: extra.errorCode ?? null,
    message,
    externalRef: extra.externalRef ?? null,
  }
}


/** Current tender/sale state for a digital-payment verification row (used only for late-outcome metadata). */
function digitalTenderContext(db: Db, storeId: string, row: OutboxRow): { tenderId: string | null; tenderStatus: string | null; saleStatus: string | null } {
  if (row.kind !== 'digital_payment_verification') return { tenderId: null, tenderStatus: null, saleStatus: null }
  const payload = fromJson<Record<string, unknown>>(row.payload_json, {})
  const tenderId = typeof payload.tenderId === 'string' ? payload.tenderId : row.source_id
  if (!tenderId) return { tenderId: null, tenderStatus: null, saleStatus: null }
  const tender = db
    .prepare('SELECT t.status AS tender_status, s.status AS sale_status FROM tenders t JOIN sales s ON s.id = t.sale_id WHERE t.id = ? AND s.store_id = ?')
    .get(tenderId, storeId) as { tender_status: string; sale_status: string } | undefined
  return { tenderId, tenderStatus: tender?.tender_status ?? null, saleStatus: tender?.sale_status ?? null }
}

/**
 * A provider outcome arrived after the first terminal resolution (manual
 * confirmation, cancellation, tender/source failure, or another attempt
 * recovering a stale lease). It is recorded on the attempt/history and as an
 * explicit `outbox.late_outcome` audit for manual reconciliation only: the
 * outbox state, tender and state-change audits are left untouched.
 */
function writeLateOutcomeAudit(
  ctx: ServiceContext,
  current: OutboxRow,
  attemptNo: number,
  details: {
    outcome: string
    provider: string
    externalRef?: string | null
    errorCode?: string | null
    message?: string | null
    tenderId?: string | null
    tenderStatus?: string | null
    saleStatus?: string | null
    requiresManualFollowUp?: boolean
  },
  now: Date,
): void {
  writeAudit(ctx.db, {
    storeId: ctx.actor.storeId,
    actorUserId: ctx.actor.userId,
    action: 'outbox.late_outcome',
    entityType: 'outbox',
    entityId: current.id,
    before: { status: current.status, attemptNo, attemptOutcome: 'in_flight' },
    after: {
      status: current.status,
      attemptOutcome: details.outcome,
      provider: details.provider,
      externalRef: details.externalRef ?? null,
      errorCode: details.errorCode ?? null,
      providerAcknowledged: details.outcome === 'acknowledged',
      requiresManualFollowUp: details.requiresManualFollowUp === true,
    },
    metadata: {
      late: true,
      attemptNo,
      outcome: details.outcome,
      provider: details.provider,
      externalRef: details.externalRef ?? null,
      errorCode: details.errorCode ?? null,
      message: boundText(details.message, 1000),
      tenderId: details.tenderId ?? null,
      tenderStatus: details.tenderStatus ?? null,
      saleStatus: details.saleStatus ?? null,
      requiresManualFollowUp: details.requiresManualFollowUp === true,
    },
    now,
  })
}

/**
 * Fail a claimed attempt (timeout / transport error / rejected / invalid ack).
 * First terminal resolution wins: if the outbox row or this attempt is no longer
 * in flight (manual confirmation won, operator cancelled, tender/source resolved,
 * or a stale lease was recovered) the late failure is history only — the outbox
 * state, tender and state-change audits are not touched.
 */
function failAttempt(
  ctx: ServiceContext,
  claimed: ClaimedAttempt,
  result: { outcome: 'rejected' | 'invalid' | 'timeout' | 'error'; code: string; message: string; retryable: boolean; providerRef?: string | null },
  deps: OutboxDeps,
): AttemptResult {
  const db = ctx.db
  const now = ctx.now()
  const nowIso = now.toISOString()
  const { row, attemptNo } = claimed
  const code = boundText(result.code, 120) ?? 'PROVIDER_ERROR'
  const message = boundText(result.message || 'Provider attempt failed', 1000) ?? 'Provider attempt failed'
  const attemptOutcome = result.outcome === 'error' ? 'error' : result.outcome
  return withImmediate(db, () => {
    const current = readRow(db, ctx.actor.storeId, row.id)
    const attempt = readAttemptRow(db, row.id, attemptNo)
    const stillInFlight = current.status === 'pending' && attempt?.outcome === 'in_flight'
    if (!stillInFlight) {
      if (attempt && attempt.outcome === 'in_flight') {
        finishAttemptRow(db, row.id, attemptNo, attemptOutcome, { errorCode: code, message, providerRef: result.providerRef ?? null, nowIso })
      }
      writeLateOutcomeAudit(ctx, current, attemptNo, { outcome: attemptOutcome, provider: deps.gateway.name, errorCode: code, message, ...digitalTenderContext(db, ctx.actor.storeId, current), requiresManualFollowUp: current.status !== 'confirmed' }, now)
      return lateResult(current, attemptNo, `Provider ${result.outcome} arrived after the operation was already ${current.status}; recorded in attempt history only`, { errorCode: code })
    }
    const terminal = !result.retryable || attemptNo >= Math.max(1, row.max_attempts || deps.policy.maxAttempts)
    const nextAttemptAt = terminal ? null : new Date(now.getTime() + retryDelayMs(attemptNo, deps.policy)).toISOString()
    db.prepare(
      `UPDATE outbox SET status = ?, next_attempt_at = ?, last_error_code = ?, last_error = ?, updated_at = ? WHERE id = ? AND status = 'pending'`,
    ).run(terminal ? 'failed' : 'pending', nextAttemptAt, code, message, nowIso, row.id)
    finishAttemptRow(db, row.id, attemptNo, attemptOutcome, { errorCode: code, message, providerRef: result.providerRef ?? null, nowIso })
    if (terminal) {
      writeAudit(db, {
        storeId: ctx.actor.storeId,
        actorUserId: ctx.actor.userId,
        action: 'outbox.failed',
        entityType: 'outbox',
        entityId: row.id,
        before: { status: 'pending', attempts: attemptNo },
        after: { status: 'failed', lastErrorCode: code, attempts: attemptNo },
        metadata: { message, retryable: result.retryable },
        now,
      })
    }
    return {
      id: row.id,
      kind: row.kind,
      outcome: terminal ? 'failed' : 'pending',
      status: terminal ? 'failed' : 'pending',
      attempt: attemptNo,
      errorCode: code,
      message,
    }
  })
}

/**
 * Apply a validated provider acknowledgement. Rules:
 *  - only a row that is still `pending` with this attempt still `in_flight` may
 *    transition; any terminal resolution (manual confirm/cancel/tender failure or
 *    a recovered stale lease) wins and the late ack is history + `outbox.late_outcome`.
 *  - for digital payment verification, `confirmed` in the outbox implies the
 *    tender is confirmed: a still-pending posted tender is confirmed here once
 *    (no cash/ledger/payment/invoice), an already-confirmed tender is reconciled
 *    without a second event, and a failed/refunded/voided/missing tender is never
 *    confirmed (outbox → failed, flagged for manual follow-up).
 *  - a provider reference already used to confirm another payment is rejected as
 *    `DUPLICATE_PROVIDER_REFERENCE` (outbox → failed, tender stays pending).
 */
function confirmAttempt(
  ctx: ServiceContext,
  claimed: ClaimedAttempt,
  ack: { externalRef: string; providerStatus: string | null; acknowledgedAt: string | null; message: string | null },
  providerName: string,
): AttemptResult {
  const db = ctx.db
  const now = ctx.now()
  const nowIso = now.toISOString()
  const { row, attemptNo } = claimed
  const providerStatus = boundText(ack.providerStatus ?? 'acknowledged', 80) ?? 'acknowledged'
  const ackMessage = boundText(ack.message, 1000)
  return withImmediate(db, () => {
    const current = readRow(db, ctx.actor.storeId, row.id)
    const attempt = readAttemptRow(db, row.id, attemptNo)
    const stillInFlight = current.status === 'pending' && attempt?.outcome === 'in_flight'
    if (!stillInFlight) {
      // First terminal resolution wins. The provider may have moved money, so keep the
      // acknowledgement on the attempt/audit for manual follow-up but never change state.
      if (attempt && attempt.outcome === 'in_flight') {
        finishAttemptRow(db, row.id, attemptNo, 'acknowledged', { message: ackMessage ?? `Provider acknowledged after the operation was ${current.status}`, providerRef: ack.externalRef, nowIso })
      }
      writeLateOutcomeAudit(ctx, current, attemptNo, { outcome: 'acknowledged', provider: providerName, externalRef: ack.externalRef, message: ackMessage, ...digitalTenderContext(db, ctx.actor.storeId, current), requiresManualFollowUp: current.status !== 'confirmed' }, now)
      return lateResult(current, attemptNo, `Provider acknowledgement arrived after the operation was already ${current.status}; recorded in attempt history only`, { externalRef: ack.externalRef })
    }

    let reconciledTenderId: string | null = null
    if (row.kind === 'digital_payment_verification') {
      const payload = fromJson<Record<string, unknown>>(row.payload_json, {})
      const tenderId = typeof payload.tenderId === 'string' ? payload.tenderId : row.source_id
      const tender = tenderId
        ? (db
            .prepare('SELECT t.*, s.status AS sale_status, s.invoice_no AS invoice_no FROM tenders t JOIN sales s ON s.id = t.sale_id WHERE t.id = ? AND s.store_id = ?')
            .get(tenderId, ctx.actor.storeId) as Record<string, any> | undefined)
        : undefined

      // Provider said acknowledged but the outbox must NOT become confirmed: terminal for
      // this run, attempt records what the provider said, and a late-outcome audit flags
      // the possible money movement for manual reconciliation.
      const failProviderAck = (
        code: string,
        message: string,
        attemptOutcome: 'acknowledged' | 'invalid',
        extra?: { tenderId?: string | null; tenderStatus?: string | null; saleStatus?: string | null },
      ): AttemptResult => {
        db.prepare("UPDATE outbox SET status = 'failed', last_error_code = ?, last_error = ?, next_attempt_at = NULL, updated_at = ? WHERE id = ? AND status = 'pending'").run(code, message, nowIso, row.id)
        finishAttemptRow(db, row.id, attemptNo, attemptOutcome, { errorCode: attemptOutcome === 'invalid' ? code : null, message, providerRef: ack.externalRef, nowIso })
        if (attemptOutcome === 'invalid') {
          writeAudit(db, {
            storeId: ctx.actor.storeId,
            actorUserId: ctx.actor.userId,
            action: 'outbox.failed',
            entityType: 'outbox',
            entityId: row.id,
            before: { status: 'pending', attempts: attemptNo },
            after: { status: 'failed', lastErrorCode: code, attempts: attemptNo, providerRef: ack.externalRef },
            metadata: { source: 'external_provider_ack', duplicateProviderReference: code === 'DUPLICATE_PROVIDER_REFERENCE', message },
            now,
          })
        } else {
          writeLateOutcomeAudit(
            ctx,
            current,
            attemptNo,
            { outcome: 'acknowledged', provider: providerName, externalRef: ack.externalRef, message, errorCode: code, tenderId: extra?.tenderId ?? tenderId ?? null, tenderStatus: extra?.tenderStatus ?? null, saleStatus: extra?.saleStatus ?? null, requiresManualFollowUp: true },
            now,
          )
        }
        return { id: row.id, kind: row.kind, outcome: 'failed', status: 'failed', attempt: attemptNo, errorCode: code, message, externalRef: ack.externalRef }
      }

      if (!tender) {
        return failProviderAck('PROVIDER_ACK_TENDER_MISSING', 'Provider acknowledged this verification but the linked pending tender no longer exists. No payment was confirmed; review manually before re-sending or refunding.', 'acknowledged', { tenderId })
      }
      if (tender.sale_status === 'voided') {
        return failProviderAck('PROVIDER_ACK_SALE_VOIDED', 'Provider acknowledged this verification after the sale was voided. The tender stays non-confirmed; review the payment manually (money may have moved).', 'acknowledged', { tenderId, tenderStatus: tender.status, saleStatus: tender.sale_status })
      }
      if (tender.status === 'failed' || tender.status === 'refunded') {
        return failProviderAck(
          tender.status === 'refunded' ? 'PROVIDER_ACK_TENDER_REFUNDED' : 'PROVIDER_ACK_TENDER_FAILED',
          `Provider acknowledged this verification but the tender is already ${tender.status}. The outbox is not confirmed; review the payment manually (money may have moved).`,
          'acknowledged',
          { tenderId, tenderStatus: tender.status, saleStatus: tender.sale_status },
        )
      }
      if (tender.status === 'confirmed') {
        // Manual/other confirmation already won: reconcile the outbox without a second tender event.
        db.prepare(
          `UPDATE outbox SET status = 'confirmed', provider = ?, provider_status = ?, external_ref = ?, provider_acknowledged_at = ?, confirmed_at = COALESCE(confirmed_at, ?),
             last_error_code = NULL, last_error = NULL, next_attempt_at = NULL, updated_at = ? WHERE id = ? AND status = 'pending'`,
        ).run(providerName, providerStatus, ack.externalRef, ack.acknowledgedAt ?? nowIso, nowIso, nowIso, row.id)
        finishAttemptRow(db, row.id, attemptNo, 'acknowledged', { message: ackMessage ?? 'Provider acknowledged an already-confirmed tender', providerRef: ack.externalRef, nowIso })
        writeAudit(db, {
          storeId: ctx.actor.storeId,
          actorUserId: ctx.actor.userId,
          action: 'outbox.confirmed',
          entityType: 'outbox',
          entityId: row.id,
          before: { status: 'pending', attempts: attemptNo },
          after: { status: 'confirmed', provider: providerName, externalRef: ack.externalRef, providerStatus, reconciledTenderId: tenderId, existingTenderConfirmed: true },
          metadata: { source: 'external_provider_ack', acknowledgedAt: ack.acknowledgedAt ?? nowIso },
          now,
        })
        return { id: row.id, kind: row.kind, outcome: 'confirmed', status: 'confirmed', attempt: attemptNo, externalRef: ack.externalRef }
      }
      if (tender.status !== 'pending') {
        return failProviderAck('PROVIDER_ACK_TENDER_NOT_PENDING', `Provider acknowledged this verification but the tender is ${tender.status}, not pending. The outbox is not confirmed; review manually.`, 'acknowledged', { tenderId, tenderStatus: tender.status, saleStatus: tender.sale_status })
      }
      // A provider reference may confirm at most one payment in the store.
      const dup = findPaymentReferenceConflict(db, { storeId: ctx.actor.storeId, reference: ack.externalRef, tenderId: tenderId ?? undefined, outboxId: row.id })
      if (dup) {
        return failProviderAck('DUPLICATE_PROVIDER_REFERENCE', 'Provider reference is already attached to another open or confirmed payment; this tender was not confirmed', 'invalid', { tenderId, tenderStatus: tender.status, saleStatus: tender.sale_status })
      }
      // Confirm the EXISTING pending tender; the tender is the source of truth. No cash,
      // ledger, payment or invoice row is created here, and there is exactly one event.
      db.prepare("UPDATE tenders SET status = 'confirmed', provider_status = 'provider_confirmed', confirmed_at = ? WHERE id = ? AND status = 'pending'").run(nowIso, tenderId)
      db.prepare("INSERT INTO tender_events(id, tender_id, action, actor_user_id, note, created_at) VALUES (?, ?, 'confirmed', ?, ?, ?)").run(
        newId(),
        tenderId,
        ctx.actor.userId,
        boundText(`Provider ${providerName} acknowledged ${ack.externalRef}${ackMessage ? ` — ${ackMessage}` : ''}`, 1000) ?? `Provider ${providerName} acknowledged ${ack.externalRef}`,
        nowIso,
      )
      writeAudit(db, {
        storeId: ctx.actor.storeId,
        actorUserId: ctx.actor.userId,
        action: 'tender.confirmed',
        entityType: 'tender',
        entityId: tenderId,
        before: { status: 'pending', reference: tender.reference },
        after: { status: 'confirmed', provider: providerName, externalRef: ack.externalRef, saleId: tender.sale_id, invoiceNo: tender.invoice_no, amountPaise: Number(tender.amount_paise) },
        metadata: { source: 'external_provider_ack', outboxId: row.id },
        now,
      })
      reconciledTenderId = tenderId
    }

    // Non-payment kinds, or a digital payment whose existing tender is now confirmed.
    db.prepare(
      `UPDATE outbox SET status = 'confirmed', provider = ?, provider_status = ?, external_ref = ?, provider_acknowledged_at = ?, confirmed_at = ?,
         last_error_code = NULL, last_error = NULL, next_attempt_at = NULL, updated_at = ? WHERE id = ? AND status = 'pending'`,
    ).run(providerName, providerStatus, ack.externalRef, ack.acknowledgedAt ?? nowIso, nowIso, nowIso, row.id)
    finishAttemptRow(db, row.id, attemptNo, 'acknowledged', { message: ackMessage ?? 'Provider acknowledged', providerRef: ack.externalRef, nowIso })
    writeAudit(db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'outbox.confirmed',
      entityType: 'outbox',
      entityId: row.id,
      before: { status: 'pending', attempts: attemptNo },
      after: { status: 'confirmed', provider: providerName, externalRef: ack.externalRef, providerStatus, reconciledTenderId },
      metadata: { source: 'external_provider_ack', acknowledgedAt: ack.acknowledgedAt ?? nowIso },
      now,
    })
    return { id: row.id, kind: row.kind, outcome: 'confirmed', status: 'confirmed', attempt: attemptNo, externalRef: ack.externalRef }
  })
}

/**
 * Perform at most one provider attempt for one outbox item, respecting the
 * capability and retry policy. The provider call happens outside any SQLite
 * transaction; the claim and the finalisation are separate short transactions,
 * so a crash between them leaves a durable `pending` row (retried after its
 * backoff) rather than a lost operation.
 */
export async function attemptOutboxItem(ctx: ServiceContext, id: string, deps: OutboxDeps): Promise<AttemptResult> {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const now = ctx.now()
  const nowIso = now.toISOString()

  // 1. Pre-flight (short transaction): permission, terminal state, capability,
  //    tender reconciliation, then claim the attempt.
  const claim = withImmediate(db, (): { result: AttemptResult } | { claimed: ClaimedAttempt } => {
    const row = readRow(db, storeId, id)
    if (!isExternalKind(row.kind)) {
      return { result: { id: row.id, kind: row.kind, outcome: 'skipped', status: row.status, attempt: null, errorCode: 'OUTBOX_LEGACY_KIND', message: 'Unrecognised legacy outbox kinds are preserved for manual review and are never dispatched automatically' } }
    }
    if (!allowedOutboxKinds(ctx).includes(row.kind)) {
      throw forbidden('You do not have permission to act on this outbox kind', { kind: row.kind, allowedKinds: allowedOutboxKinds(ctx) })
    }
    if (row.status === 'confirmed' || row.status === 'cancelled' || row.status === 'failed') {
      return { result: { id: row.id, kind: row.kind, outcome: 'skipped', status: row.status, attempt: null, message: `Outbox item is already ${row.status}` } }
    }
    // Single-flight lease: a live in-flight attempt (or a future next_attempt_at) can
    // never be claimed by a concurrent dispatch/retry — no second provider call and no
    // attempt-number increment. Once the lease has expired the row is due again and the
    // stale in_flight attempt is closed before a fresh attempt number is claimed.
    const live = liveInFlightAttempt(db, row.id, now, deps.policy)
    if (live) {
      return {
        result: {
          id: row.id,
          kind: row.kind,
          outcome: 'skipped',
          status: row.status,
          attempt: null,
          errorCode: 'OUTBOX_IN_FLIGHT',
          message: `Attempt ${Number(live.attempt_no)} is still in flight; no second provider call was made`,
        },
      }
    }
    if (row.next_attempt_at && row.next_attempt_at > nowIso) {
      return { result: { id: row.id, kind: row.kind, outcome: 'skipped', status: row.status, attempt: null, errorCode: 'OUTBOX_NOT_DUE', message: `The next attempt is not due until ${row.next_attempt_at}` } }
    }
    const capability = capabilityFor(deps.gateway, row.kind, now)
    if (capability.state === 'unavailable') {
      const retryAt = new Date(now.getTime() + Math.min(deps.policy.baseDelayMs, 60_000)).toISOString()
      db.prepare(
        `UPDATE outbox SET status = 'unavailable', last_error_code = 'CAPABILITY_UNAVAILABLE', last_error = ?, next_attempt_at = ?, updated_at = ? WHERE id = ?`,
      ).run(capability.reason ?? 'External service unavailable', retryAt, nowIso, row.id)
      return { result: { id: row.id, kind: row.kind, outcome: 'unavailable', status: 'unavailable', attempt: null, errorCode: 'CAPABILITY_UNAVAILABLE', message: capability.reason ?? 'External service unavailable' } }
    }
    if (row.kind === 'digital_payment_verification') {
      const payload = fromJson<Record<string, unknown>>(row.payload_json, {})
      const tenderId = typeof payload.tenderId === 'string' ? payload.tenderId : row.source_id
      const tender = tenderId
        ? (db.prepare('SELECT t.*, s.status AS sale_status, s.invoice_no AS invoice_no FROM tenders t JOIN sales s ON s.id = t.sale_id WHERE t.id = ? AND s.store_id = ?').get(tenderId, storeId) as Record<string, any> | undefined)
        : undefined
      const updateStatus = (status: OutboxStatus, code: string | null, message: string | null) =>
        db.prepare('UPDATE outbox SET status = ?, last_error_code = ?, last_error = ?, next_attempt_at = NULL, updated_at = ? WHERE id = ?').run(status, code, message, nowIso, row.id)
      if (!tender) {
        updateStatus('failed', 'TENDER_NOT_FOUND', 'The pending tender linked to this verification no longer exists')
        writeAudit(db, { storeId, actorUserId: ctx.actor.userId, action: 'outbox.failed', entityType: 'outbox', entityId: row.id, before: { status: row.status }, after: { status: 'failed', lastErrorCode: 'TENDER_NOT_FOUND' }, now })
        return { result: { id: row.id, kind: row.kind, outcome: 'failed', status: 'failed', attempt: null, errorCode: 'TENDER_NOT_FOUND', message: 'Linked tender not found' } }
      }
      if (tender.status === 'confirmed') {
        // Manually confirmed through the existing tender workflow: record the
        // reconciliation without calling the provider or creating a new event.
        db.prepare(
          `UPDATE outbox SET status = 'confirmed', provider = COALESCE(provider, 'manual'), provider_status = COALESCE(provider_status, 'manual_confirmed'),
             external_ref = COALESCE(external_ref, ?), provider_acknowledged_at = COALESCE(provider_acknowledged_at, ?),
             confirmed_by = COALESCE(confirmed_by, ?), confirmed_at = COALESCE(confirmed_at, ?), last_error_code = NULL, last_error = NULL, next_attempt_at = NULL, updated_at = ? WHERE id = ?`,
        ).run(tender.reference ?? null, tender.confirmed_at ?? nowIso, tender.manually_confirmed_by ?? null, tender.confirmed_at ?? nowIso, nowIso, row.id)
        writeAudit(db, {
          storeId,
          actorUserId: ctx.actor.userId,
          action: 'outbox.confirmed',
          entityType: 'outbox',
          entityId: row.id,
          before: { status: row.status },
          after: { status: 'confirmed', provider: 'manual', reconciledTenderId: tenderId },
          metadata: { source: 'tender_already_confirmed' },
          now,
        })
        return { result: { id: row.id, kind: row.kind, outcome: 'reconciled', status: 'confirmed', attempt: null, externalRef: tender.reference ?? null } }
      }
      if (tender.status === 'failed' || tender.status === 'refunded' || tender.sale_status === 'voided') {
        const code = tender.status === 'refunded' ? 'TENDER_REFUNDED' : tender.sale_status === 'voided' ? 'SALE_VOIDED' : 'TENDER_ALREADY_FAILED'
        updateStatus('failed', code, `The linked tender is ${tender.status}${tender.sale_status === 'voided' ? ' (sale voided)' : ''}; no provider verification is attempted`)
        writeAudit(db, { storeId, actorUserId: ctx.actor.userId, action: 'outbox.failed', entityType: 'outbox', entityId: row.id, before: { status: row.status }, after: { status: 'failed', lastErrorCode: code }, now })
        return { result: { id: row.id, kind: row.kind, outcome: 'failed', status: 'failed', attempt: null, errorCode: code, message: 'Linked tender is no longer pending' } }
      }
    }
    const attemptNo = Number(row.attempts) + 1
    if (attemptNo > Math.max(1, row.max_attempts || deps.policy.maxAttempts)) {
      db.prepare("UPDATE outbox SET status = 'failed', last_error_code = COALESCE(last_error_code, 'RETRY_BUDGET_EXHAUSTED'), next_attempt_at = NULL, updated_at = ? WHERE id = ?").run(nowIso, row.id)
      return { result: { id: row.id, kind: row.kind, outcome: 'failed', status: 'failed', attempt: null, errorCode: 'RETRY_BUDGET_EXHAUSTED', message: 'The bounded retry budget is exhausted' } }
    }
    // Recover a stale in_flight attempt left by a crash/restart (live ones were excluded
    // above): close it as LEASE_EXPIRED so history explains the gap, then claim the next
    // attempt number. attempt_no is never reused.
    db.prepare("UPDATE outbox_attempts SET outcome = 'error', error_code = 'LEASE_EXPIRED', message = ?, finished_at = ? WHERE outbox_id = ? AND outcome = 'in_flight'").run(
      'The previous attempt lease expired without a recorded outcome (crash/restart recovery)',
      nowIso,
      row.id,
    )
    db.prepare("UPDATE outbox SET status = 'pending', attempts = ?, last_attempt_at = ?, next_attempt_at = ?, updated_at = ? WHERE id = ?").run(attemptNo, nowIso, leaseUntil(now, deps.policy), nowIso, row.id)
    db.prepare(
      "INSERT INTO outbox_attempts(id, store_id, outbox_id, attempt_no, outcome, started_at, created_at) VALUES (?, ?, ?, ?, 'in_flight', ?, ?)",
    ).run(newId(), storeId, row.id, attemptNo, nowIso, nowIso)
    return { claimed: { row, attemptNo, startedAt: nowIso } }
  })
  if ('result' in claim) return claim.result

  const { claimed } = claim
  const payload = fromJson<Record<string, unknown>>(claimed.row.payload_json, {})
  const request: ExternalDispatchRequest = {
    outboxId: claimed.row.id,
    idempotencyKey: claimed.row.idempotency_key,
    storeId,
    kind: claimed.row.kind,
    attempt: claimed.attemptNo,
    payload,
    requestedAt: claimed.row.source_created_at ?? claimed.row.created_at,
  }
  const timed = await sleepWithTimeout(deps.gateway.dispatch(request), deps.policy.timeoutMs)
  if (timed.kind === 'timeout') {
    return failAttempt(ctx, claimed, { outcome: 'timeout', code: 'PROVIDER_TIMEOUT', message: `Provider did not answer within ${deps.policy.timeoutMs} ms`, retryable: true }, deps)
  }
  if (timed.kind === 'error') {
    const message = timed.error instanceof Error ? timed.error.message : String(timed.error)
    return failAttempt(ctx, claimed, { outcome: 'error', code: 'PROVIDER_ERROR', message: message || 'Provider call failed', retryable: true }, deps)
  }
  const outcome = timed.value
  if (!outcome || typeof outcome !== 'object') {
    return failAttempt(ctx, claimed, { outcome: 'invalid', code: 'INVALID_PROVIDER_RESPONSE', message: 'Provider returned no usable result', retryable: false }, deps)
  }
  if (outcome.outcome === 'acknowledged') {
    const checked = validateAcknowledgement(outcome, { idempotencyKey: claimed.row.idempotency_key, payload })
    if (!checked.ok) return failAttempt(ctx, claimed, { outcome: 'invalid', code: checked.code, message: checked.message, retryable: false }, deps)
    return confirmAttempt(ctx, claimed, checked, deps.gateway.name)
  }
  if (outcome.outcome === 'rejected') {
    const code = typeof outcome.code === 'string' && outcome.code.trim() ? outcome.code.trim() : 'PROVIDER_REJECTED'
    const message = typeof outcome.message === 'string' && outcome.message.trim() ? outcome.message.trim() : 'Provider rejected the request'
    return failAttempt(ctx, claimed, { outcome: 'rejected', code, message, retryable: outcome.retryable === true }, deps)
  }
  if (outcome.outcome === 'invalid') {
    const code = typeof outcome.code === 'string' && outcome.code.trim() ? outcome.code.trim() : 'INVALID_PROVIDER_RESPONSE'
    return failAttempt(ctx, claimed, { outcome: 'invalid', code, message: typeof outcome.message === 'string' ? outcome.message : 'Provider returned an invalid response', retryable: false }, deps)
  }
  return failAttempt(ctx, claimed, { outcome: 'invalid', code: 'INVALID_PROVIDER_RESPONSE', message: 'Unknown provider outcome', retryable: false }, deps)
}

// ─────────────────────────────── dispatch ───────────────────────────────────

export interface DispatchOutboxInput {
  limit?: number
  kind?: ExternalKind
}

export interface DispatchOutboxResult {
  processedAt: string
  provider: string
  policy: OutboxPolicy
  summary: { considered: number; attempted: number; confirmed: number; pending: number; failed: number; unavailable: number; reconciled: number; skipped: number; late: number }
  results: AttemptResult[]
}

/**
 * Attempt every due, not-yet-terminal outbox item for the kinds this actor may
 * manage (owner/outbox.manage: all; counter/finance payment.manage: digital
 * payment verification only). Safe to call repeatedly: due selection, the
 * per-item claim and provider idempotency keys prevent duplicate effects.
 */
export async function dispatchOutbox(ctx: ServiceContext, input: DispatchOutboxInput = {}, deps: OutboxDeps): Promise<DispatchOutboxResult> {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const allowed = allowedOutboxKinds(ctx)
  if (allowed.length === 0) throw forbidden('Dispatching external operations requires outbox.manage or payment.manage', { permissions: ['outbox.manage', 'payment.manage'] })
  const kinds = input.kind ? allowed.filter((kind) => kind === input.kind) : allowed
  if (input.kind && kinds.length === 0) throw forbidden('You do not have permission to dispatch this outbox kind', { kind: input.kind, allowedKinds: allowed })
  const limit = Math.min(Math.max(Math.trunc(Number(input.limit ?? deps.policy.maxDispatchBatch)) || deps.policy.maxDispatchBatch, 1), deps.policy.maxDispatchBatch)
  const now = ctx.now()
  const nowIso = now.toISOString()
  const kindPlaceholders = kinds.map(() => '?').join(',')
  const rows = db
    .prepare(
      `SELECT id, kind FROM outbox
       WHERE store_id = ? AND kind IN (${kindPlaceholders}) AND status IN ('queued','pending','unavailable')
         AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
       ORDER BY created_at ASC, rowid ASC LIMIT ?`,
    )
    .all(storeId, ...kinds, nowIso, limit) as Array<{ id: string; kind: ExternalKind }>
  const results: AttemptResult[] = []
  for (const row of rows) {
    try {
      results.push(await attemptOutboxItem(ctx, row.id, deps))
    } catch (error) {
      // A single item failure must not abort the batch; the row stays in
      // whatever state the claim left it (usually pending), for the next attempt.
      const message = error instanceof Error ? error.message : String(error)
      const current = db.prepare('SELECT status FROM outbox WHERE id = ?').get(row.id) as { status: OutboxStatus } | undefined
      results.push({ id: row.id, kind: row.kind, outcome: 'failed', status: current?.status ?? 'pending', attempt: null, errorCode: 'ATTEMPT_ERROR', message })
    }
  }
  const count = (outcome: AttemptResult['outcome']) => results.filter((result) => result.outcome === outcome).length
  return {
    processedAt: nowIso,
    provider: deps.gateway.name,
    policy: deps.policy,
    summary: {
      considered: rows.length,
      attempted: results.filter((result) => result.attempt !== null).length,
      confirmed: count('confirmed'),
      pending: count('pending'),
      failed: count('failed'),
      unavailable: count('unavailable'),
      reconciled: count('reconciled'),
      skipped: count('skipped'),
      late: count('late'),
    },
    results,
  }
}

/**
 * Manual retry of one outbox item: put it back in the queue immediately (a
 * failed item starts a fresh bounded attempt budget) and perform one attempt
 * now. Confirmed/cancelled items are not retryable.
 */
export async function retryOutbox(ctx: ServiceContext, id: string, input: { note?: string | null } = {}, deps: OutboxDeps): Promise<{ item: OutboxItemView; attempt: AttemptResult | null; attempts: Record<string, unknown>[] }> {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const now = ctx.now()
  const nowIso = now.toISOString()
  const prepared = withImmediate(db, () => {
    const row = readRow(db, storeId, id)
    if (!isExternalKind(row.kind)) {
      throw conflict('OUTBOX_LEGACY_KIND', 'An unrecognised legacy outbox kind cannot be retried; review or cancel it manually instead', { outboxId: id, kind: row.kind })
    }
    assertKindAction(ctx, row.kind)
    if (row.status === 'confirmed') throw conflict('OUTBOX_ALREADY_CONFIRMED', 'A confirmed outbox operation does not need a retry', { outboxId: id })
    if (row.status === 'cancelled') throw conflict('OUTBOX_CANCELLED', 'A cancelled outbox operation cannot be retried; enqueue a new operation instead', { outboxId: id })
    // Single-flight: never reset/re-claim a row while a provider attempt is still in flight.
    const live = liveInFlightAttempt(db, id, now, deps.policy)
    if (live) {
      throw conflict('OUTBOX_IN_FLIGHT', 'An attempt for this outbox operation is still in flight; wait for it to finish or for its lease to expire', {
        outboxId: id,
        attemptNo: Number(live.attempt_no),
        leaseUntil: new Date(new Date(live.started_at).getTime() + outboxLeaseMs(deps.policy)).toISOString(),
      })
    }
    // A manual retry of a failed item grants one fresh bounded run: the attempt
    // counter and append-only attempt history keep their original numbers (so a
    // retry can never collide with or overwrite an earlier attempt) and the
    // budget is extended by OUTBOX_MAX_ATTEMPTS. Retrying a merely pending /
    // unavailable item only makes it due now and does not extend the budget.
    const extendBudget = row.status === 'failed'
    const nextMaxAttempts = extendBudget ? Number(row.max_attempts) + OUTBOX_MAX_ATTEMPTS : Number(row.max_attempts)
    db.prepare(
      `UPDATE outbox SET status = 'queued', max_attempts = ?, next_attempt_at = ?, last_error_code = NULL, last_error = NULL, updated_at = ? WHERE id = ?`,
    ).run(nextMaxAttempts, nowIso, nowIso, id)
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'outbox.retried',
      entityType: 'outbox',
      entityId: id,
      before: { status: row.status, attempts: Number(row.attempts), maxAttempts: Number(row.max_attempts) },
      after: { status: 'queued', attempts: Number(row.attempts), maxAttempts: nextMaxAttempts, budgetExtended: extendBudget },
      metadata: { note: input.note?.trim() || null },
      now,
    })
    return row
  })
  void prepared
  const attempt = await attemptOutboxItem(ctx, id, deps)
  return { item: mapOutbox(readRow(db, storeId, id)), attempt, attempts: readAttempts(db, id) }
}

/** Re-export for routes/tests that build a payload through the same canonical compare. */
export { stableStringify, enqueueOutboxOperation }
