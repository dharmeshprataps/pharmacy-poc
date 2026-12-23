/**
 * SYS-16 — offline external-service degradation, retry and acknowledgement contracts.
 *
 * Deterministic synthetic exercise of the outbox contract:
 *  - default deployment has NO provider configured: every external capability is
 *    `unavailable` (provider_not_configured) and nothing fabricates an ack;
 *  - a pending UPI/card tender leaves the counter committed locally and creates a
 *    durable `digital_payment_verification` outbox row in the same transaction;
 *  - a scripted fake provider simulates offline, timeout, retryable rejection,
 *    invalid/duplicate acknowledgements and a healthy acknowledgement;
 *  - bounded exponential retry/backoff, attempt history, manual confirm/fail
 *    fallbacks, RBAC, audit and restart durability are asserted through the real
 *    HTTP API. The fake provider is clearly named "synthetic"; no real provider,
 *    network or payment is involved.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import { DEMO, authHeaders, login, makeHarness, type TestHarness } from '../helpers/app'
import { count, firstStoreId } from './sales-fixtures'
import {
  EXTERNAL_KINDS,
  type ExternalCapabilityState,
  type ExternalDispatchRequest,
  type ExternalGateway,
  type ExternalGatewayOutcome,
} from '../../src/server/services/outbox'

vi.setConfig({ testTimeout: 120000, hookTimeout: 120000 })

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

type Session = Awaited<ReturnType<typeof login>>

function harness(options: Parameters<typeof makeHarness>[0] = {}): TestHarness {
  const h = makeHarness(options)
  cleanups.push(h.close)
  return h
}

async function loginRoles(h: TestHarness, roles: Array<'owner' | 'pharmacist' | 'cashier' | 'stock' | 'accountant'>): Promise<Record<string, Session>> {
  const out: Record<string, Session> = {}
  for (const role of roles) {
    const creds = DEMO[role] as readonly [string, string]
    out[role] = await login(h.app, creds[0], creds[1])
  }
  return out
}

const get = (h: TestHarness, s: Session, path: string) => request(h.app).get(path).set(authHeaders(s))
const post = (h: TestHarness, s: Session, path: string, body: Record<string, unknown> = {}) =>
  request(h.app).post(path).set(authHeaders(s)).send(body)

function productId(h: TestHarness, sku: string): string {
  return (h.db.prepare('SELECT id FROM products WHERE store_id = ? AND sku_code = ?').get(firstStoreId(h.db), sku) as { id: string }).id
}
function supplierId(h: TestHarness, code: string): string {
  return (h.db.prepare('SELECT id FROM suppliers WHERE store_id = ? AND code = ?').get(firstStoreId(h.db), code) as { id: string }).id
}

type GatewayScript = (req: ExternalDispatchRequest) => Promise<ExternalGatewayOutcome> | ExternalGatewayOutcome

interface FakeGateway {
  gateway: ExternalGateway
  calls: ExternalDispatchRequest[]
  setState: (state: ExternalCapabilityState) => void
  setScript: (script: GatewayScript) => void
}

/**
 * Deterministic synthetic provider. It records every request (including its
 * idempotency key and attempt number) and lets each test script the outcome.
 */
function fakeGateway(input: { name?: string; state?: ExternalCapabilityState; script?: GatewayScript } = {}): FakeGateway {
  let state: ExternalCapabilityState = input.state ?? 'available'
  let script: GatewayScript =
    input.script ??
    ((req) => ({
      outcome: 'acknowledged' as const,
      externalRef: `ACK-${req.kind}-${req.outboxId.slice(0, 8)}`,
      providerStatus: 'success',
      idempotencyKey: req.idempotencyKey,
      ...(typeof req.payload.amountPaise === 'number' ? { amountPaise: req.payload.amountPaise } : {}),
    }))
  const calls: ExternalDispatchRequest[] = []
  const gateway: ExternalGateway = {
    name: input.name ?? 'fake-provider (synthetic fixture)',
    capabilities: () =>
      EXTERNAL_KINDS.map((kind) => ({
        kind,
        state,
        reason: state === 'available' ? null : state === 'degraded' ? 'simulated degraded provider' : 'simulated external outage',
      })),
    dispatch: async (req) => {
      calls.push(req)
      return script(req)
    },
  }
  return {
    gateway,
    calls,
    setState: (next) => {
      state = next
    },
    setScript: (next) => {
      script = next
    },
  }
}

const OUTBOX_POLICY = { baseDelayMs: 1000, maxDelayMs: 4000, timeoutMs: 40, maxDispatchBatch: 10 } as const

/** A sale of 2 VITC-500 strips (₹84): ₹34 cash + ₹50 pending UPI. */
async function pendingUpiSale(h: TestHarness, cashier: Session, key = 'sys16-upi-sale') {
  const sale = await post(h, cashier, '/api/sales', {
    idempotencyKey: key,
    items: [{ productId: productId(h, 'DEMO-VITC-500'), unitCode: 'pack', qtyUnits: 2 }],
    tenders: [
      { mode: 'cash', amountPaise: 3400, tenderedPaise: 3400 },
      { mode: 'upi', amountPaise: 5000, reference: 'UPI-SIM-1' },
    ],
  })
  expect(sale.status).toBe(200)
  expect(sale.body.sale.total_paise).toBe(8400)
  const tender = sale.body.tenders.find((t: { mode: string }) => t.mode === 'upi')
  expect(tender).toMatchObject({ status: 'pending', amount_paise: 5000, reference: 'UPI-SIM-1' })
  return { sale, tenderId: tender.id as string, saleId: sale.body.sale.id as string }
}

function outboxRow(h: TestHarness, id: string): Record<string, any> {
  return h.db.prepare('SELECT * FROM outbox WHERE id = ?').get(id) as Record<string, any>
}

describe('SYS-16 default degradation: no provider configured, local sale commits, manual fallback reconciles', () => {
  it('reports every capability unavailable, commits a pending-UPI sale locally, never fakes an ack, and reconciles a manual confirmation exactly once', async () => {
    const h = harness()
    const s = await loginRoles(h, ['owner', 'cashier'])

    // ---- Explicit capability/state contract: nothing is configured, nothing pretends to be online. ----
    const caps = await get(h, s.cashier, '/api/outbox/capabilities')
    expect(caps.status).toBe(200)
    expect(caps.body).toMatchObject({ provider: 'unconfigured', localFirst: true, criticalPathBlocked: false })
    expect(caps.body.policy).toMatchObject({ maxAttempts: 3, timeoutMs: 2000, baseDelayMs: 30000, maxDelayMs: 900000 })
    expect(caps.body.services).toHaveLength(4)
    expect(caps.body.services.map((service: { kind: string }) => service.kind).sort()).toEqual([...EXTERNAL_KINDS].sort())
    for (const service of caps.body.services) {
      expect(service).toMatchObject({ state: 'unavailable', reason: 'provider_not_configured' })
      expect(service.manualFallback).toBeTruthy()
      expect(service.counts).toEqual({ unavailable: 0, queued: 0, pending: 0, confirmed: 0, failed: 0, cancelled: 0 })
      expect(service.lastAttemptAt).toBeNull()
    }
    expect(caps.body.summary).toMatchObject({ available: 0, degraded: 0, unavailable: 4, openOperations: 0, failedOperations: 0 })
    expect(Object.keys(caps.body.stateDefinitions).sort()).toEqual(['cancelled', 'confirmed', 'failed', 'pending', 'queued', 'unavailable'])

    // ---- A pending UPI tender does not block the counter and does not count as cash. ----
    const { sale, tenderId, saleId } = await pendingUpiSale(h, s.cashier)
    const expectedBefore = await get(h, s.owner, '/api/shifts/current')
    expect(expectedBefore.body.expectedCashPaise).toBe(203400) // 2,000 float + 340 cash only
    const shiftId = expectedBefore.body.shift.id as string

    // The outbox row was created in the sale's own transaction: source identity + source timestamp.
    const list = await get(h, s.cashier, '/api/outbox')
    expect(list.status).toBe(200)
    expect(list.body.total).toBe(1)
    const item = list.body.items[0]
    expect(item).toMatchObject({
      kind: 'digital_payment_verification',
      status: 'queued',
      attempts: 0,
      maxAttempts: 3,
      sourceType: 'tender',
      sourceId: tenderId,
      idempotencyKey: `payment-verify:${tenderId}`,
      provider: null,
      externalRef: null,
      nextAttemptAt: null,
    })
    expect(item.payload).toMatchObject({ tenderId, saleId, invoiceNo: 'DEMO0001', mode: 'upi', amountPaise: 5000, reference: 'UPI-SIM-1' })
    expect(item.sourceCreatedAt).toBe('2026-12-22T09:00:00.000Z')
    expect(item.manualFallback).toMatch(/confirm the pending tender manually/i)

    // ---- Dispatch while the capability is unavailable: no provider attempt is made; state is explicit. ----
    const dispatch = await post(h, s.cashier, '/api/outbox/dispatch', {})
    expect(dispatch.status).toBe(200)
    expect(dispatch.body.summary).toMatchObject({ considered: 1, attempted: 0, unavailable: 1, confirmed: 0, pending: 0, failed: 0, reconciled: 0, skipped: 0 })
    expect(dispatch.body.results[0]).toMatchObject({ id: item.id, outcome: 'unavailable', status: 'unavailable', attempt: null, errorCode: 'CAPABILITY_UNAVAILABLE' })
    const afterDispatch = await get(h, s.cashier, `/api/outbox/${item.id}`)
    expect(afterDispatch.body.item).toMatchObject({ status: 'unavailable', attempts: 0, lastErrorCode: 'CAPABILITY_UNAVAILABLE', lastError: 'provider_not_configured' })
    expect(afterDispatch.body.attempts).toEqual([])
    expect(afterDispatch.body.item.nextAttemptAt).toBeTruthy()
    expect((await get(h, s.owner, '/api/outbox/capabilities')).body.services.find((service: { kind: string }) => service.kind === 'digital_payment_verification').counts.unavailable).toBe(1)

    // Still no fake settlement: the tender stays pending, no cash/ledger/payment row was invented.
    expect(count(h.db, "SELECT COUNT(*) FROM tenders WHERE id = ? AND status = 'pending'", tenderId)).toBe(1)
    expect(count(h.db, "SELECT COUNT(*) FROM cash_movements WHERE type = 'cash_sale'")).toBe(1)
    expect(count(h.db, "SELECT COALESCE(SUM(amount_paise), 0) FROM cash_movements WHERE type = 'cash_sale'")).toBe(3400)
    expect(count(h.db, 'SELECT COUNT(*) FROM ledger_entries')).toBe(0)
    expect(count(h.db, 'SELECT COUNT(*) FROM payments')).toBe(0)
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(1)

    // ---- Manual fallback: the cashier confirms the pending tender against the bank/UPI app. ----
    const confirmed = await post(h, s.cashier, `/api/tenders/${tenderId}/confirm`, { reference: 'UPI-SIM-1-MANUAL', note: 'Matched in the UPI app' })
    expect(confirmed.status).toBe(200)
    expect(confirmed.body.tender).toMatchObject({ status: 'confirmed', provider_status: 'manual_confirmed', reference: 'UPI-SIM-1-MANUAL' })
    const reconciled = await get(h, s.cashier, `/api/outbox/${item.id}`)
    expect(reconciled.body.item).toMatchObject({ status: 'confirmed', provider: 'manual', externalRef: 'UPI-SIM-1-MANUAL', lastErrorCode: null, nextAttemptAt: null })
    expect(reconciled.body.item.confirmedAt).toBe('2026-12-22T09:00:00.000Z')
    expect(reconciled.body.item.confirmedBy).toBeTruthy()
    expect(reconciled.body.attempts).toEqual([])

    // Repeating the confirmation (existing endpoint or outbox manual confirm) is a no-op: one confirmation event, no new audit.
    const outboxConfirmAgain = await post(h, s.cashier, `/api/outbox/${item.id}/confirm`, { externalRef: 'SHOULD-NOT-OVERWRITE' })
    expect(outboxConfirmAgain.status).toBe(200)
    expect(outboxConfirmAgain.body.item).toMatchObject({ status: 'confirmed', externalRef: 'UPI-SIM-1-MANUAL' })
    expect(count(h.db, 'SELECT COUNT(*) FROM tender_events WHERE tender_id = ?', tenderId)).toBe(2) // recorded + confirmed
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'outbox.confirmed' AND entity_id = ?", item.id)).toBe(1)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'tender.confirmed' AND entity_id = ?", tenderId)).toBe(1)

    // Confirmed work cannot be retried/re-dispatched/duplicated.
    expect((await post(h, s.owner, `/api/outbox/${item.id}/retry`, {})).status).toBe(409)
    const dispatchAgain = await post(h, s.owner, '/api/outbox/dispatch', {})
    expect(dispatchAgain.body.summary.considered).toBe(0)
    expect(count(h.db, 'SELECT COUNT(*) FROM outbox')).toBe(1)
    expect(count(h.db, 'SELECT COUNT(*) FROM outbox_attempts')).toBe(0)
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(1)
    expect(count(h.db, 'SELECT COUNT(*) FROM cash_movements')).toBe(1) // 3400 cash only, no movement for UPI
    expect(count(h.db, 'SELECT COUNT(*) FROM ledger_entries')).toBe(0)

    // After the manual confirmation the tender is a confirmed digital collection (not cash), pending is empty.
    const dash = await get(h, s.owner, '/api/reports/dashboard?date=2026-12-22')
    expect(dash.body.pendingDigital).toMatchObject({ count: 0, amountPaise: 0 })
    expect(dash.body.collections).toMatchObject({ confirmedTenderCollectionsPaise: 8400 })
    const shiftAfter = await get(h, s.owner, `/api/shifts/${shiftId}/summary`)
    expect(shiftAfter.body).toMatchObject({ expectedCashPaise: 203400 })
    expect(shiftAfter.body.pendingDigital).toMatchObject({ count: 0, amountPaise: 0 })
  })
})

describe('SYS-16 timeout → pending verification → retry after restart → one acknowledgement', () => {
  it('records an ambiguous timeout as pending with exponential backoff, survives a restart, then confirms the existing tender exactly once on the retry', async () => {
    const fake = fakeGateway({
      script: (req) => {
        if (req.attempt === 1) return new Promise<ExternalGatewayOutcome>(() => {}) // never resolves → provider timeout
        return {
          outcome: 'acknowledged',
          externalRef: 'UPI-ACK-EXACTLY-ONCE',
          providerStatus: 'success',
          acknowledgedAt: '2026-12-22T09:00:01.000Z',
          amountPaise: 5000,
          idempotencyKey: req.idempotencyKey,
          message: 'verified after reconnect',
        }
      },
    })
    let h = harness({ externalGateway: fake.gateway, outboxPolicy: OUTBOX_POLICY })
    const s = await loginRoles(h, ['owner', 'cashier', 'accountant'])

    const { tenderId, saleId } = await pendingUpiSale(h, s.cashier)
    const item = (await get(h, s.cashier, '/api/outbox')).body.items[0]
    expect(item).toMatchObject({ status: 'queued', attempts: 0 })

    // ---- Attempt 1: the provider does not answer within 40 ms → pending (outcome unknown), not failed, not confirmed. ----
    const first = await post(h, s.cashier, '/api/outbox/dispatch', {})
    expect(first.status).toBe(200)
    expect(first.body.summary).toMatchObject({ considered: 1, attempted: 1, pending: 1, confirmed: 0, failed: 0, unavailable: 0 })
    expect(first.body.results[0]).toMatchObject({ id: item.id, outcome: 'pending', status: 'pending', attempt: 1, errorCode: 'PROVIDER_TIMEOUT' })
    expect(fake.calls).toHaveLength(1)
    expect(fake.calls[0]).toMatchObject({ outboxId: item.id, idempotencyKey: item.idempotencyKey, kind: 'digital_payment_verification', attempt: 1, requestedAt: '2026-12-22T09:00:00.000Z' })
    expect(fake.calls[0].payload).toMatchObject({ tenderId, amountPaise: 5000 })

    const afterTimeout = await get(h, s.cashier, `/api/outbox/${item.id}`)
    expect(afterTimeout.body.item).toMatchObject({
      status: 'pending',
      attempts: 1,
      lastErrorCode: 'PROVIDER_TIMEOUT',
      nextAttemptAt: '2026-12-22T09:00:01.000Z', // baseDelayMs 1000 after attempt 1
      externalRef: null,
    })
    expect(afterTimeout.body.item.lastError).toMatch(/did not answer within 40 ms/i)
    expect(afterTimeout.body.attempts).toEqual([
      expect.objectContaining({ attemptNo: 1, outcome: 'timeout', errorCode: 'PROVIDER_TIMEOUT', providerRef: null, startedAt: '2026-12-22T09:00:00.000Z', finishedAt: '2026-12-22T09:00:00.000Z' }),
    ])
    // The local sale and its pending tender are untouched by the timeout; no cash/ledger/payment record exists for UPI.
    expect(count(h.db, "SELECT COUNT(*) FROM tenders WHERE id = ? AND status = 'pending'", tenderId)).toBe(1)
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(1)
    expect(count(h.db, 'SELECT COUNT(*) FROM cash_movements')).toBe(1)
    expect(count(h.db, 'SELECT COUNT(*) FROM ledger_entries')).toBe(0)
    expect(count(h.db, 'SELECT COUNT(*) FROM payments')).toBe(0)
    expect((await get(h, s.owner, '/api/reports/dashboard?date=2026-12-22')).body.pendingDigital).toMatchObject({ count: 1, amountPaise: 5000 })

    // ---- Before the backoff is due, dispatch is a no-op (no retry storm / no duplicate provider call). ----
    const tooEarly = await post(h, s.cashier, '/api/outbox/dispatch', {})
    expect(tooEarly.body.summary).toMatchObject({ considered: 0, attempted: 0 })
    expect(fake.calls).toHaveLength(1)

    // ---- Restart (close DB, reopen the same data dir one second later): pending state, attempts and due time survive. ----
    h.close({ keepData: true })
    const h2 = makeHarness({ dataDir: h.dir, seed: false, now: new Date('2026-12-22T09:00:01.000Z'), externalGateway: fake.gateway, outboxPolicy: OUTBOX_POLICY })
    cleanups.push(h2.close)
    h = h2
    const persisted = await get(h, s.cashier, `/api/outbox/${item.id}`)
    expect(persisted.status).toBe(200)
    expect(persisted.body.item).toMatchObject({ status: 'pending', attempts: 1, lastErrorCode: 'PROVIDER_TIMEOUT', nextAttemptAt: '2026-12-22T09:00:01.000Z' })
    expect(persisted.body.attempts).toHaveLength(1)

    // ---- Attempt 2 (due now): provider acknowledges → confirmation + tender reconciliation once. ----
    const second = await post(h, s.cashier, '/api/outbox/dispatch', {})
    expect(second.status).toBe(200)
    expect(second.body.summary).toMatchObject({ considered: 1, attempted: 1, confirmed: 1, pending: 0, failed: 0, unavailable: 0 })
    expect(second.body.results[0]).toMatchObject({ id: item.id, outcome: 'confirmed', status: 'confirmed', attempt: 2, externalRef: 'UPI-ACK-EXACTLY-ONCE' })
    expect(fake.calls).toHaveLength(2)
    expect(fake.calls.map((call) => [call.attempt, call.idempotencyKey])).toEqual([
      [1, item.idempotencyKey],
      [2, item.idempotencyKey],
    ])
    expect(fake.calls[1].payload).toEqual(fake.calls[0].payload)

    const confirmed = await get(h, s.cashier, `/api/outbox/${item.id}`)
    expect(confirmed.body.item).toMatchObject({
      status: 'confirmed',
      attempts: 2,
      provider: 'fake-provider (synthetic fixture)',
      providerStatus: 'success',
      externalRef: 'UPI-ACK-EXACTLY-ONCE',
      providerAcknowledgedAt: '2026-12-22T09:00:01.000Z',
      confirmedAt: '2026-12-22T09:00:01.000Z',
      lastErrorCode: null,
      lastError: null,
      nextAttemptAt: null,
      sourceCreatedAt: '2026-12-22T09:00:00.000Z',
    })
    expect(confirmed.body.attempts.map((attempt: { attemptNo: number; outcome: string }) => [attempt.attemptNo, attempt.outcome])).toEqual([
      [1, 'timeout'],
      [2, 'acknowledged'],
    ])
    expect(confirmed.body.attempts[1]).toMatchObject({ providerRef: 'UPI-ACK-EXACTLY-ONCE', startedAt: '2026-12-22T09:00:01.000Z', finishedAt: '2026-12-22T09:00:01.000Z' })

    // The acknowledgement reconciled the EXISTING tender: one confirmation event, no new sale/cash/payment/ledger row.
    const saleView = await get(h, s.owner, `/api/sales/${saleId}`)
    expect(saleView.body.sale).toMatchObject({ status: 'posted', total_paise: 8400 })
    const tender = saleView.body.tenders.find((t: { mode: string }) => t.mode === 'upi')
    expect(tender).toMatchObject({ id: tenderId, status: 'confirmed', provider_status: 'provider_confirmed', confirmed_at: '2026-12-22T09:00:01.000Z' })
    expect(tender.events.map((event: { action: string }) => event.action)).toEqual(['recorded', 'confirmed'])
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(1)
    expect(count(h.db, 'SELECT COUNT(*) FROM tenders')).toBe(2)
    expect(count(h.db, 'SELECT COUNT(*) FROM cash_movements')).toBe(1) // the 3400 cash movement only
    expect(count(h.db, 'SELECT COUNT(*) FROM ledger_entries')).toBe(0)
    expect(count(h.db, 'SELECT COUNT(*) FROM payments')).toBe(0)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'tender.confirmed' AND entity_id = ?", tenderId)).toBe(1)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'outbox.confirmed' AND entity_id = ?", item.id)).toBe(1)
    expect(count(h.db, 'SELECT COUNT(*) FROM outbox')).toBe(1)
    expect(count(h.db, 'SELECT COUNT(*) FROM outbox_attempts')).toBe(2)
    // exactly one ack was recorded for the single outbox row
    expect(count(h.db, "SELECT COUNT(*) FROM outbox_attempts WHERE outbox_id = ? AND outcome = 'acknowledged'", item.id)).toBe(1)

    // ---- Repeating dispatch / retry after the ack cannot call the provider again or duplicate anything. ----
    const afterAck = await post(h, s.owner, '/api/outbox/dispatch', {})
    expect(afterAck.body.summary.considered).toBe(0)
    expect((await post(h, s.owner, `/api/outbox/${item.id}/retry`, {})).status).toBe(409)
    expect(fake.calls).toHaveLength(2)
    expect(count(h.db, 'SELECT COUNT(*) FROM tender_events WHERE tender_id = ?', tenderId)).toBe(2)
    expect(count(h.db, 'SELECT COUNT(*) FROM outbox_attempts')).toBe(2)
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(1)
    expect(count(h.db, 'SELECT COUNT(*) FROM outbox')).toBe(1)

    // Cash drawer is unchanged by the digital settlement; the confirmed UPI is a collection, not cash.
    const dash = await get(h, s.owner, '/api/reports/dashboard?date=2026-12-22')
    expect(dash.body.pendingDigital).toMatchObject({ count: 0, amountPaise: 0 })
    expect(dash.body.collections).toMatchObject({ confirmedTenderCollectionsPaise: 8400 })
    const shift = await get(h, s.owner, `/api/shifts/${(await get(h, s.owner, '/api/shifts/current')).body.shift.id}/summary`)
    expect(shift.body.expectedCashPaise).toBe(203400)
    expect(shift.body.pendingDigital).toMatchObject({ count: 0, amountPaise: 0 })
  })
})

describe('SYS-16 bounded retries exhaust → failed → manual fallback, and retry restarts a fresh bounded run', () => {
  it('backs off 1s then 2s, fails after the 3rd attempt, confirms manually without an ack, and retries a failed card verification once the provider is healthy', async () => {
    let cardFixed = false
    const fake = fakeGateway({
      script: (req) => {
        if (req.payload.mode === 'card') {
          if (!cardFixed) return new Promise<ExternalGatewayOutcome>(() => {}) // always times out until the provider is "healthy"
          return { outcome: 'acknowledged', externalRef: 'CARD-ACK-AFTER-RETRY', providerStatus: 'success', amountPaise: 3600, idempotencyKey: req.idempotencyKey }
        }
        if (req.attempt < 3) return new Promise<ExternalGatewayOutcome>(() => {}) // attempts 1-2 time out
        throw new Error('ECONNRESET synthetic') // attempt 3 is a retryable provider error
      },
    })
    const h = harness({ externalGateway: fake.gateway, outboxPolicy: OUTBOX_POLICY })
    const s = await loginRoles(h, ['owner', 'cashier'])

    const { tenderId: upiTenderId } = await pendingUpiSale(h, s.cashier)
    const upiItem = (await get(h, s.cashier, '/api/outbox')).body.items[0]

    // ---- Attempt 1 at 09:00:00: timeout → pending, next attempt 09:00:01 (base 1000 ms). ----
    const first = await post(h, s.cashier, '/api/outbox/dispatch', {})
    expect(first.body.summary).toMatchObject({ considered: 1, attempted: 1, pending: 1 })
    let item = (await get(h, s.cashier, `/api/outbox/${upiItem.id}`)).body.item
    expect(item).toMatchObject({ status: 'pending', attempts: 1, lastErrorCode: 'PROVIDER_TIMEOUT', nextAttemptAt: '2026-12-22T09:00:01.000Z' })

    // ---- Attempt 2 at 09:00:01: timeout → pending, next attempt 09:00:03 (backoff doubles to 2000 ms). ----
    h.setNow(new Date('2026-12-22T09:00:01.000Z'))
    const second = await post(h, s.cashier, '/api/outbox/dispatch', {})
    expect(second.body.summary).toMatchObject({ considered: 1, attempted: 1, pending: 1 })
    item = (await get(h, s.cashier, `/api/outbox/${upiItem.id}`)).body.item
    expect(item).toMatchObject({ status: 'pending', attempts: 2, lastErrorCode: 'PROVIDER_TIMEOUT', nextAttemptAt: '2026-12-22T09:00:03.000Z' })
    const early = await post(h, s.cashier, '/api/outbox/dispatch', {})
    expect(early.body.summary.considered).toBe(0) // 09:00:01 is before the 09:00:03 due time

    // ---- Attempt 3 at 09:00:03: retryable provider error → budget (3) exhausted → failed. ----
    h.setNow(new Date('2026-12-22T09:00:03.000Z'))
    const third = await post(h, s.cashier, '/api/outbox/dispatch', {})
    expect(third.body.summary).toMatchObject({ considered: 1, attempted: 1, failed: 1, pending: 0, confirmed: 0 })
    expect(third.body.results[0]).toMatchObject({ id: upiItem.id, outcome: 'failed', status: 'failed', attempt: 3, errorCode: 'PROVIDER_ERROR' })
    const failedState = await get(h, s.cashier, `/api/outbox/${upiItem.id}`)
    expect(failedState.body.item).toMatchObject({ status: 'failed', attempts: 3, lastErrorCode: 'PROVIDER_ERROR', nextAttemptAt: null, externalRef: null })
    expect(failedState.body.item.lastError).toMatch(/ECONNRESET synthetic/)
    expect(failedState.body.attempts.map((attempt: { attemptNo: number; outcome: string; errorCode: string | null }) => [attempt.attemptNo, attempt.outcome, attempt.errorCode])).toEqual([
      [1, 'timeout', 'PROVIDER_TIMEOUT'],
      [2, 'timeout', 'PROVIDER_TIMEOUT'],
      [3, 'error', 'PROVIDER_ERROR'],
    ])
    expect(fake.calls.map((call) => call.attempt)).toEqual([1, 2, 3])
    expect(new Set(fake.calls.map((call) => call.idempotencyKey)).size).toBe(1) // every retry uses the same idempotency identity
    // The failed verification never confirms the tender or invents a payment/cash row.
    expect(count(h.db, "SELECT COUNT(*) FROM tenders WHERE id = ? AND status = 'pending'", upiTenderId)).toBe(1)
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(1)
    expect(count(h.db, 'SELECT COUNT(*) FROM cash_movements')).toBe(1)
    expect(count(h.db, 'SELECT COUNT(*) FROM ledger_entries')).toBe(0)
    expect(count(h.db, 'SELECT COUNT(*) FROM payments')).toBe(0)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'outbox.failed' AND entity_id = ?", upiItem.id)).toBe(1)

    // A failed (terminal) item is not picked up by another dispatch; the operator decides.
    const noMore = await post(h, s.owner, '/api/outbox/dispatch', {})
    expect(noMore.body.summary.considered).toBe(0)
    expect(fake.calls).toHaveLength(3)

    // ---- Manual fallback through the outbox: bank/UPI app matched → confirm; the existing tender is confirmed too. ----
    const manual = await post(h, s.cashier, `/api/outbox/${upiItem.id}/confirm`, { externalRef: 'UPI-MANUAL-FALLBACK-9', note: 'Matched in the bank statement' })
    expect(manual.status).toBe(200)
    expect(manual.body.item).toMatchObject({ status: 'confirmed', provider: 'manual', providerStatus: 'manual_confirmed', externalRef: 'UPI-MANUAL-FALLBACK-9', attempts: 3, nextAttemptAt: null, lastErrorCode: null })
    expect(manual.body.item.confirmedAt).toBe('2026-12-22T09:00:03.000Z')
    expect(manual.body.item.confirmedBy).toBeTruthy()
    expect(manual.body.attempts).toHaveLength(3) // no provider attempt was invented for the manual confirmation
    const upiTender = (await get(h, s.owner, '/api/sales')).body.items[0]
    const tenderRow = h.db.prepare('SELECT status, provider_status, manually_confirmed_by FROM tenders WHERE id = ?').get(upiTenderId) as Record<string, unknown>
    expect(tenderRow).toMatchObject({ status: 'confirmed', provider_status: 'manual_confirmed' })
    expect(tenderRow.manually_confirmed_by).toBeTruthy()
    expect(count(h.db, 'SELECT COUNT(*) FROM tender_events WHERE tender_id = ?', upiTenderId)).toBe(2)
    expect(count(h.db, 'SELECT COUNT(*) FROM outbox_attempts WHERE outbox_id = ?', upiItem.id)).toBe(3)
    expect(fake.calls).toHaveLength(3)

    // ---- A second pending payment (card): exhaust retries, then the operator retries once the provider is healthy. ----
    const cardSale = await post(h, s.cashier, '/api/sales', {
      idempotencyKey: 'sys16-card-sale',
      items: [{ productId: productId(h, 'DEMO-PARA-650'), unitCode: 'pack', qtyUnits: 1 }],
      tenders: [{ mode: 'card', amountPaise: 3600, reference: 'CARD-SIM-1' }],
    })
    expect(cardSale.status).toBe(200)
    const cardTenderId = cardSale.body.tenders[0].id as string
    const cardItem = (await get(h, s.cashier, '/api/outbox?kind=digital_payment_verification')).body.items.find((x: { sourceId: string }) => x.sourceId === cardTenderId)
    expect(cardItem).toMatchObject({ status: 'queued', attempts: 0 })
    // Drive the card item through its three timeouts: t0 (09:00:03) → 09:00:04 → 09:00:06.
    expect((await post(h, s.cashier, '/api/outbox/dispatch', {})).body.summary.pending).toBe(1)
    h.setNow(new Date('2026-12-22T09:00:04.000Z'))
    expect((await post(h, s.cashier, '/api/outbox/dispatch', {})).body.summary.pending).toBe(1)
    h.setNow(new Date('2026-12-22T09:00:06.000Z'))
    const cardFailed = await post(h, s.cashier, '/api/outbox/dispatch', {})
    expect(cardFailed.body.summary.failed).toBe(1)
    expect((await get(h, s.cashier, `/api/outbox/${cardItem.id}`)).body.item).toMatchObject({ status: 'failed', attempts: 3 })

    // Provider recovers. Manual retry resets the bounded budget and performs one attempt now → confirmed exactly once.
    cardFixed = true
    const callsBeforeRetry = fake.calls.length
    const retried = await post(h, s.cashier, `/api/outbox/${cardItem.id}/retry`, { note: 'Provider is back online' })
    expect(retried.status).toBe(200)
    // The retry keeps the append-only attempt numbering (4th attempt, budget extended from 3 to 6): one fresh bounded run.
    expect(retried.body.item).toMatchObject({ status: 'confirmed', attempts: 4, maxAttempts: 6, externalRef: 'CARD-ACK-AFTER-RETRY', providerStatus: 'success', lastErrorCode: null, nextAttemptAt: null })
    expect(retried.body.attempt).toMatchObject({ outcome: 'confirmed', status: 'confirmed', attempt: 4, externalRef: 'CARD-ACK-AFTER-RETRY' })
    expect(retried.body.attempts.map((attempt: { attemptNo: number; outcome: string }) => [attempt.attemptNo, attempt.outcome])).toEqual([
      [1, 'timeout'],
      [2, 'timeout'],
      [3, 'timeout'],
      [4, 'acknowledged'],
    ])
    expect(fake.calls).toHaveLength(callsBeforeRetry + 1)
    expect(fake.calls[fake.calls.length - 1]).toMatchObject({ outboxId: cardItem.id, attempt: 4, idempotencyKey: cardItem.idempotencyKey, requestedAt: '2026-12-22T09:00:03.000Z' })
    expect(count(h.db, "SELECT COUNT(*) FROM tenders WHERE id = ? AND status = 'confirmed' AND provider_status = 'provider_confirmed'", cardTenderId)).toBe(1)
    expect(count(h.db, 'SELECT COUNT(*) FROM tender_events WHERE tender_id = ?', cardTenderId)).toBe(2)
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(2)
    expect(count(h.db, 'SELECT COUNT(*) FROM cash_movements')).toBe(1) // no cash movement for the card sale or either verification
    expect(count(h.db, 'SELECT COUNT(*) FROM outbox')).toBe(2)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'outbox.retried' AND entity_id = ?", cardItem.id)).toBe(1)

    // Attempt history is append-only evidence.
    expect(() => h.db.prepare('DELETE FROM outbox_attempts').run()).toThrow(/append-only/i)
    // After both confirmations the dashboard has no pending digital tenders.
    const dash = await get(h, s.owner, '/api/reports/dashboard?date=2026-12-22')
    expect(dash.body.pendingDigital).toMatchObject({ count: 0, amountPaise: 0 })
    expect(dash.body.collections).toMatchObject({ confirmedTenderCollectionsPaise: 8400 + 3600 })
  })
})

describe('SYS-16 invalid provider acknowledgements never confirm or create extra records', () => {
  it('rejects missing reference, wrong amount, wrong idempotency key and bad timestamps; a later valid acknowledgement confirms once', async () => {
    const fake = fakeGateway({
      script: (req): ExternalGatewayOutcome => {
        switch (req.attempt) {
          case 1:
            return { outcome: 'acknowledged', externalRef: '', amountPaise: 5000, idempotencyKey: req.idempotencyKey }
          case 2:
            return { outcome: 'acknowledged', externalRef: 'WRONG-AMOUNT', amountPaise: 4999, idempotencyKey: req.idempotencyKey }
          case 3:
            return { outcome: 'acknowledged', externalRef: 'WRONG-KEY', amountPaise: 5000, idempotencyKey: 'not-this-key' }
          case 4:
            return { outcome: 'acknowledged', externalRef: 'BAD-TIME', acknowledgedAt: 'not-a-time', amountPaise: 5000, idempotencyKey: req.idempotencyKey }
          default:
            return { outcome: 'acknowledged', externalRef: 'UPI-VALID-ACK', amountPaise: 5000, idempotencyKey: req.idempotencyKey, providerStatus: 'success' }
        }
      },
    })
    const h = harness({ externalGateway: fake.gateway, outboxPolicy: OUTBOX_POLICY })
    const s = await loginRoles(h, ['owner', 'cashier'])

    const { tenderId } = await pendingUpiSale(h, s.cashier)
    const item = (await get(h, s.cashier, '/api/outbox')).body.items[0]

    const expectNothingConfirmed = () => {
      expect(count(h.db, "SELECT COUNT(*) FROM tenders WHERE id = ? AND status = 'pending'", tenderId)).toBe(1)
      expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(1)
      expect(count(h.db, 'SELECT COUNT(*) FROM tenders')).toBe(2)
      expect(count(h.db, 'SELECT COUNT(*) FROM cash_movements')).toBe(1)
      expect(count(h.db, 'SELECT COUNT(*) FROM ledger_entries')).toBe(0)
      expect(count(h.db, 'SELECT COUNT(*) FROM payments')).toBe(0)
      expect(count(h.db, "SELECT COUNT(*) FROM tender_events WHERE tender_id = ? AND action = 'confirmed'", tenderId)).toBe(0)
      expect(count(h.db, 'SELECT COUNT(*) FROM outbox')).toBe(1)
    }

    // Attempt 1 via dispatch; attempts 2-4 via `retry` (an invalid ack is terminal for the run; the operator retries).
    const first = await post(h, s.cashier, '/api/outbox/dispatch', {})
    expect(first.body.summary).toMatchObject({ attempted: 1, failed: 1, confirmed: 0 })
    expect(first.body.results[0]).toMatchObject({ outcome: 'failed', status: 'failed', attempt: 1, errorCode: 'INVALID_PROVIDER_RESPONSE' })
    expectNothingConfirmed()

    const expectedCodes = ['PROVIDER_AMOUNT_MISMATCH', 'PROVIDER_IDEMPOTENCY_MISMATCH', 'INVALID_PROVIDER_RESPONSE']
    for (let index = 0; index < expectedCodes.length; index++) {
      const retried = await post(h, s.cashier, `/api/outbox/${item.id}/retry`, { note: 'Retry after an invalid provider acknowledgement' })
      expect(retried.status).toBe(200)
      expect(retried.body.item).toMatchObject({ status: 'failed', attempts: index + 2, externalRef: null, confirmedAt: null })
      expect(retried.body.attempt).toMatchObject({ outcome: 'failed', errorCode: expectedCodes[index], attempt: index + 2 })
      expectNothingConfirmed()
    }

    const invalidHistory = (await get(h, s.cashier, `/api/outbox/${item.id}`)).body
    expect(invalidHistory.item).toMatchObject({ status: 'failed', attempts: 4, lastErrorCode: 'INVALID_PROVIDER_RESPONSE' })
    expect(invalidHistory.attempts.map((attempt: { attemptNo: number; outcome: string; errorCode: string | null; providerRef: string | null }) => [attempt.attemptNo, attempt.outcome, attempt.errorCode, attempt.providerRef])).toEqual([
      [1, 'invalid', 'INVALID_PROVIDER_RESPONSE', null],
      [2, 'invalid', 'PROVIDER_AMOUNT_MISMATCH', null],
      [3, 'invalid', 'PROVIDER_IDEMPOTENCY_MISMATCH', null],
      [4, 'invalid', 'INVALID_PROVIDER_RESPONSE', null],
    ])

    // ---- A corrected acknowledgement on the next retry confirms the one existing tender; nothing is duplicated. ----
    const valid = await post(h, s.cashier, `/api/outbox/${item.id}/retry`, { note: 'Provider corrected its response' })
    expect(valid.status).toBe(200)
    expect(valid.body.item).toMatchObject({
      status: 'confirmed',
      attempts: 5,
      maxAttempts: 15, // 3 + 4 manual retries × 3; attempt numbers stay append-only
      provider: 'fake-provider (synthetic fixture)',
      providerStatus: 'success',
      externalRef: 'UPI-VALID-ACK',
      lastErrorCode: null,
      lastError: null,
      nextAttemptAt: null,
    })
    expect(valid.body.attempt).toMatchObject({ outcome: 'confirmed', status: 'confirmed', attempt: 5, externalRef: 'UPI-VALID-ACK' })
    expect(valid.body.attempts.map((attempt: { attemptNo: number; outcome: string }) => [attempt.attemptNo, attempt.outcome])).toEqual([
      [1, 'invalid'],
      [2, 'invalid'],
      [3, 'invalid'],
      [4, 'invalid'],
      [5, 'acknowledged'],
    ])
    expect(count(h.db, "SELECT COUNT(*) FROM tenders WHERE id = ? AND status = 'confirmed' AND provider_status = 'provider_confirmed'", tenderId)).toBe(1)
    expect(count(h.db, "SELECT COUNT(*) FROM tender_events WHERE tender_id = ? AND action = 'confirmed'", tenderId)).toBe(1)
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(1)
    expect(count(h.db, 'SELECT COUNT(*) FROM cash_movements')).toBe(1)
    expect(count(h.db, 'SELECT COUNT(*) FROM ledger_entries')).toBe(0)
    expect(count(h.db, 'SELECT COUNT(*) FROM payments')).toBe(0)
    expect(count(h.db, 'SELECT COUNT(*) FROM outbox')).toBe(1)
    expect(count(h.db, 'SELECT COUNT(*) FROM outbox_attempts')).toBe(5)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'outbox.failed' AND entity_id = ?", item.id)).toBe(4)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'outbox.confirmed' AND entity_id = ?", item.id)).toBe(1)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'tender.confirmed' AND entity_id = ?", tenderId)).toBe(1)
    expect(fake.calls).toHaveLength(5)
    expect(fake.calls.map((call) => call.attempt)).toEqual([1, 2, 3, 4, 5])
    expect(new Set(fake.calls.map((call) => call.idempotencyKey)).size).toBe(1)

    // A duplicate/late acknowledgement cannot create a second row: confirmed items are never re-dispatched or re-retried.
    const noDuplicate = await post(h, s.owner, '/api/outbox/dispatch', {})
    expect(noDuplicate.body.summary.considered).toBe(0)
    expect(fake.calls).toHaveLength(5)
    expect((await post(h, s.owner, `/api/outbox/${item.id}/retry`, {})).status).toBe(409)
    expect(count(h.db, 'SELECT COUNT(*) FROM outbox')).toBe(1)
    expect(count(h.db, 'SELECT COUNT(*) FROM outbox_attempts')).toBe(5)
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(1)
    expect(count(h.db, 'SELECT COUNT(*) FROM tenders')).toBe(2)
    expect(count(h.db, 'SELECT COUNT(*) FROM cash_movements')).toBe(1)
  })
})

describe('SYS-16 supplier-order outbox: placing a PO never waits for the distributor; ack / manual / cancel reconcile it', () => {
  it('enqueues supplier_order with the PO, acknowledges once, falls back to phone confirmation when unavailable, and cancels with the PO', async () => {
    const fake = fakeGateway({
      script: (req): ExternalGatewayOutcome => {
        if (req.kind === 'supplier_order') {
          return { outcome: 'acknowledged', externalRef: `DIST-ACK-${String(req.payload.orderNo)}`, providerStatus: 'accepted', idempotencyKey: req.idempotencyKey }
        }
        return { outcome: 'acknowledged', externalRef: 'UNEXPECTED', idempotencyKey: req.idempotencyKey }
      },
    })
    const h = harness({ externalGateway: fake.gateway, outboxPolicy: OUTBOX_POLICY })
    const s = await loginRoles(h, ['owner', 'cashier'])
    const paraId = productId(h, 'DEMO-PARA-500')
    const sup1 = supplierId(h, 'SUP-01')
    const openingStockMovements = count(h.db, 'SELECT COUNT(*) FROM stock_movements')
    const openingLedgerEntries = count(h.db, 'SELECT COUNT(*) FROM ledger_entries')

    const createPo = async (note: string) => {
      const res = await post(h, s.owner, '/api/purchase-orders', {
        supplierId: sup1,
        expectedDate: '2026-12-24',
        notes: note,
        lines: [{ productId: paraId, qtyBase: 20, unitCode: 'pack', unitCostPaise: 3000 }],
      })
      expect(res.status).toBe(200)
      expect(res.body.status).toBe('draft')
      return res.body as { id: string; orderNo: string; createdAt: string }
    }
    const placePo = async (id: string) => {
      const res = await post(h, s.owner, `/api/purchase-orders/${id}/place`, {})
      expect(res.status).toBe(200)
      expect(res.body.status).toBe('placed')
    }
    const supplierOutbox = async (poId: string) => {
      const list = await get(h, s.owner, '/api/outbox?kind=supplier_order')
      expect(list.status).toBe(200)
      const found = list.body.items.find((item: { sourceId: string }) => item.sourceId === poId)
      expect(found, `outbox item for purchase order ${poId}`).toBeTruthy()
      return found as Record<string, any>
    }

    // ---- PO 1: placing the order is local-first; the supplier transmission is a queued outbox row. ----
    const po1 = await createPo('SYS-16 supplier order ack')
    expect((await get(h, s.owner, '/api/outbox?kind=supplier_order')).body.total).toBe(0) // draft has no external op
    await placePo(po1.id)
    expect(fake.calls).toHaveLength(0) // no provider call in the local placement transaction
    const item1 = await supplierOutbox(po1.id)
    expect(item1).toMatchObject({
      kind: 'supplier_order',
      status: 'queued',
      attempts: 0,
      sourceType: 'purchase_order',
      sourceId: po1.id,
      idempotencyKey: `supplier-order:${po1.id}`,
      sourceCreatedAt: po1.createdAt,
    })
    expect(item1.payload).toMatchObject({ orderId: po1.id, orderNo: po1.orderNo, supplierId: sup1, lineCount: 1, totalQtyBase: 20 })
    expect(item1.manualFallback).toMatch(/send the purchase order to the distributor/i)
    // The PO itself is already committed locally; nothing about it waits for the external acknowledgement.
    const po1Placed = await get(h, s.owner, `/api/purchase-orders/${po1.id}`)
    expect(po1Placed.body).toMatchObject({ status: 'placed' })
    expect(po1Placed.body.placedAt).toBe('2026-12-22T09:00:00.000Z')
    expect(count(h.db, 'SELECT COUNT(*) FROM purchase_orders')).toBe(1)
    expect(count(h.db, 'SELECT COUNT(*) FROM stock_movements')).toBe(openingStockMovements)
    expect(count(h.db, 'SELECT COUNT(*) FROM ledger_entries')).toBe(openingLedgerEntries)

    // A cashier (payment.manage only) may dispatch digital-payment verification but must not transmit supplier orders.
    const cashierDispatch = await post(h, s.cashier, '/api/outbox/dispatch', {})
    expect(cashierDispatch.status).toBe(200)
    expect(cashierDispatch.body.summary).toMatchObject({ considered: 0, attempted: 0 })
    expect(fake.calls).toHaveLength(0)
    expect((await supplierOutbox(po1.id)).status).toBe('queued')
    expect((await post(h, s.cashier, `/api/outbox/${item1.id}/confirm`, { externalRef: 'NOPE' })).status).toBe(403)

    // The owner dispatches: exactly one acknowledgement, one provider call, one outbox row, no new PO or stock.
    const ownerDispatch = await post(h, s.owner, '/api/outbox/dispatch', {})
    expect(ownerDispatch.status).toBe(200)
    expect(ownerDispatch.body.summary).toMatchObject({ considered: 1, attempted: 1, confirmed: 1 })
    expect(ownerDispatch.body.results[0]).toMatchObject({ id: item1.id, kind: 'supplier_order', outcome: 'confirmed', attempt: 1, externalRef: `DIST-ACK-${po1.orderNo}` })
    expect(fake.calls).toHaveLength(1)
    expect(fake.calls[0]).toMatchObject({ outboxId: item1.id, kind: 'supplier_order', attempt: 1, idempotencyKey: `supplier-order:${po1.id}`, requestedAt: po1.createdAt })
    expect(fake.calls[0].payload).toMatchObject({ orderId: po1.id, orderNo: po1.orderNo, supplierId: sup1 })
    const acked1 = await supplierOutbox(po1.id)
    expect(acked1).toMatchObject({
      status: 'confirmed',
      attempts: 1,
      provider: 'fake-provider (synthetic fixture)',
      providerStatus: 'accepted',
      externalRef: `DIST-ACK-${po1.orderNo}`,
      providerAcknowledgedAt: '2026-12-22T09:00:00.000Z',
      confirmedAt: '2026-12-22T09:00:00.000Z',
    })
    // An acknowledgement does not re-post or change the purchase order, stock or payable.
    expect((await get(h, s.owner, `/api/purchase-orders/${po1.id}`)).body.status).toBe('placed')
    expect(count(h.db, 'SELECT COUNT(*) FROM purchase_orders')).toBe(1)
    expect(count(h.db, 'SELECT COUNT(*) FROM stock_movements')).toBe(openingStockMovements)
    expect(count(h.db, 'SELECT COUNT(*) FROM ledger_entries')).toBe(openingLedgerEntries)
    expect(count(h.db, 'SELECT COUNT(*) FROM purchase_order_lines WHERE order_id = ?', po1.id)).toBe(1)
    // A second dispatch is a no-op: no duplicate request to the distributor.
    expect((await post(h, s.owner, '/api/outbox/dispatch', {})).body.summary.considered).toBe(0)
    expect(fake.calls).toHaveLength(1)
    expect(count(h.db, 'SELECT COUNT(*) FROM outbox_attempts')).toBe(1)

    // ---- PO 2: capability unavailable → explicit unavailable state → operator confirms the phone order manually. ----
    fake.setState('unavailable')
    const po2 = await createPo('SYS-16 supplier order manual fallback')
    await placePo(po2.id)
    const item2 = await supplierOutbox(po2.id)
    const unavailable = await post(h, s.owner, '/api/outbox/dispatch', {})
    expect(unavailable.body.summary).toMatchObject({ considered: 1, attempted: 0, unavailable: 1 })
    expect((await supplierOutbox(po2.id))).toMatchObject({ status: 'unavailable', attempts: 0, lastErrorCode: 'CAPABILITY_UNAVAILABLE' })
    expect(fake.calls).toHaveLength(1)
    // Capability view exposes the degraded provider and the unavailable backlog.
    const caps = await get(h, s.owner, '/api/outbox/capabilities')
    expect(caps.body.services.find((service: { kind: string }) => service.kind === 'supplier_order')).toMatchObject({ state: 'unavailable', reason: 'simulated external outage' })
    expect(caps.body.services.find((service: { kind: string }) => service.kind === 'supplier_order').counts).toMatchObject({ unavailable: 1, confirmed: 1 })
    // Manual fallback: ordered by phone; the owner records the distributor reference. No provider call, no new PO.
    const manual = await post(h, s.owner, `/api/outbox/${item2.id}/confirm`, { externalRef: 'PHONE-ORDER-77', note: 'Ordered by phone; distributor confirmed' })
    expect(manual.status).toBe(200)
    expect(manual.body.item).toMatchObject({ status: 'confirmed', provider: 'manual', providerStatus: 'manual_confirmed', externalRef: 'PHONE-ORDER-77', attempts: 0 })
    expect(fake.calls).toHaveLength(1)
    expect(count(h.db, 'SELECT COUNT(*) FROM purchase_orders')).toBe(2)
    expect((await get(h, s.owner, `/api/purchase-orders/${po2.id}`)).body.status).toBe('placed')

    // ---- PO 3: a placed order is cancelled before any acknowledgement → its transmission is cancelled too. ----
    fake.setState('available')
    const po3 = await createPo('SYS-16 supplier order cancelled')
    await placePo(po3.id)
    const item3 = await supplierOutbox(po3.id)
    expect(item3.status).toBe('queued')
    const cancelled = await post(h, s.owner, `/api/purchase-orders/${po3.id}/cancel`, { reason: 'Supplier cannot supply; order withdrawn' })
    expect(cancelled.status).toBe(200)
    expect(cancelled.body.status).toBe('cancelled')
    const cancelledItem = await supplierOutbox(po3.id)
    expect(cancelledItem).toMatchObject({ status: 'cancelled', lastErrorCode: 'SOURCE_CANCELLED' })
    expect(cancelledItem.lastError).toMatch(/cancelled/i)
    const callsBefore = fake.calls.length
    const afterCancelDispatch = await post(h, s.owner, '/api/outbox/dispatch', {})
    expect(afterCancelDispatch.body.summary.considered).toBe(0)
    expect(fake.calls).toHaveLength(callsBefore) // a cancelled order is never transmitted
    expect(count(h.db, 'SELECT COUNT(*) FROM purchase_orders')).toBe(3)
    expect(count(h.db, 'SELECT COUNT(*) FROM stock_movements')).toBe(openingStockMovements)
    expect(count(h.db, 'SELECT COUNT(*) FROM ledger_entries')).toBe(openingLedgerEntries)
    // CANCELLED is terminal for the confirmation/retry paths.
    expect((await post(h, s.owner, `/api/outbox/${item3.id}/confirm`, { externalRef: 'LATE' })).status).toBe(409)
    expect((await post(h, s.owner, `/api/outbox/${item3.id}/retry`, {})).status).toBe(409)
  })
})

describe('SYS-16 outbound message / network integration: idempotent enqueue, degraded capability, dispatch, manual fallback, RBAC', () => {
  it('enqueues message/integration actions idempotently, shows degraded status honestly, retries a retryable rejection, and enforces outbox permissions', async () => {
    const fake = fakeGateway({
      script: (req): ExternalGatewayOutcome => {
        if (req.kind === 'outbound_message') {
          return { outcome: 'acknowledged', externalRef: 'MSG-ACK-1', providerStatus: 'delivered', idempotencyKey: req.idempotencyKey }
        }
        if (req.attempt === 1) return { outcome: 'rejected', code: 'UPSTREAM_BUSY', message: 'Upstream busy; retry later', retryable: true }
        return { outcome: 'acknowledged', externalRef: 'SYNC-ACK-2', providerStatus: 'ok', idempotencyKey: req.idempotencyKey }
      },
    })
    const h = harness({ externalGateway: fake.gateway, outboxPolicy: OUTBOX_POLICY })
    const s = await loginRoles(h, ['owner', 'cashier', 'stock'])

    // ---- RBAC: status is readable by counter/finance roles; only the owner may enqueue generic external actions. ----
    expect((await request(h.app).get('/api/outbox/capabilities')).status).toBe(401)
    expect((await get(h, s.stock, '/api/outbox/capabilities')).status).toBe(403)
    expect((await get(h, s.cashier, '/api/outbox/capabilities')).status).toBe(200)
    expect((await get(h, s.owner, '/api/outbox')).status).toBe(200)
    const messageBody = {
      kind: 'outbound_message',
      idempotencyKey: 'msg-1',
      payload: { channel: 'sms', to: '9000000101', body: 'Your order is ready for pickup.', template: 'pickup-ready' },
    }
    expect((await post(h, s.cashier, '/api/outbox', messageBody)).status).toBe(403)
    expect((await post(h, s.stock, '/api/outbox', messageBody)).status).toBe(403)

    // ---- Idempotent enqueue: the same key + payload replays the same row; a different payload under the same key conflicts. ----
    const created = await post(h, s.owner, '/api/outbox', messageBody)
    expect(created.status).toBe(200)
    expect(created.body.replayed).toBe(false)
    const msg1 = created.body.item
    expect(msg1).toMatchObject({ kind: 'outbound_message', status: 'queued', attempts: 0, sourceType: 'outbound_message', idempotencyKey: 'msg-1' })
    expect(msg1.payload).toEqual(messageBody.payload)
    const replay = await post(h, s.owner, '/api/outbox', messageBody)
    expect(replay.status).toBe(200)
    expect(replay.body.replayed).toBe(true)
    expect(replay.body.item.id).toBe(msg1.id)
    const conflict = await post(h, s.owner, '/api/outbox', { ...messageBody, payload: { ...messageBody.payload, body: 'A different message' } })
    expect(conflict.status).toBe(409)
    expect(conflict.body.error.code).toBe('OUTBOX_IDEMPOTENCY_CONFLICT')
    expect(count(h.db, 'SELECT COUNT(*) FROM outbox')).toBe(1)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'outbox.enqueued'")).toBe(1)

    // Validation: payload shape for generic kinds, and source-managed kinds cannot be created detached from their workflow.
    expect((await post(h, s.owner, '/api/outbox', { kind: 'outbound_message', idempotencyKey: 'msg-bad', payload: { channel: 'sms', to: '9000000101' } })).status).toBe(400)
    expect((await post(h, s.owner, '/api/outbox', { kind: 'network_integration', idempotencyKey: 'net-bad', payload: { scope: 'prices' } })).status).toBe(400)
    expect((await post(h, s.owner, '/api/outbox', { kind: 'digital_payment_verification', idempotencyKey: 'fake-payment', payload: { tenderId: 'x' } })).body.error.code).toBe('OUTBOX_KIND_SOURCE_MANAGED')
    expect((await post(h, s.owner, '/api/outbox', { kind: 'supplier_order', idempotencyKey: 'fake-order', payload: {} })).body.error.code).toBe('OUTBOX_KIND_SOURCE_MANAGED')
    expect((await post(h, s.owner, '/api/outbox', { kind: 'not-a-kind', idempotencyKey: 'bad-kind', payload: {} })).status).toBe(400)

    // ---- A network integration request is queued like a message; both are visible as queued backlog. ----
    const integration = await post(h, s.owner, '/api/outbox', {
      kind: 'network_integration',
      idempotencyKey: 'net-1',
      payload: { integration: 'catalogue-sync', scope: 'prices-and-master' },
      sourceType: 'catalogue-sync',
      sourceId: 'SYNTHETIC-REFRESH-1',
    })
    expect(integration.status).toBe(200)
    const net1 = integration.body.item
    expect(net1).toMatchObject({ kind: 'network_integration', status: 'queued', sourceType: 'catalogue-sync', sourceId: 'SYNTHETIC-REFRESH-1' })
    expect(net1.payload).toEqual({ integration: 'catalogue-sync', scope: 'prices-and-master' })

    // ---- Degraded capability: reported honestly (degraded, not available), but a degraded provider is still attempted. ----
    fake.setState('degraded')
    const caps = await get(h, s.owner, '/api/outbox/capabilities')
    expect(caps.body.services.every((service: { state: string; reason: string }) => service.state === 'degraded' && service.reason === 'simulated degraded provider')).toBe(true)
    expect(caps.body.summary).toMatchObject({ degraded: 4, available: 0, unavailable: 0, openOperations: 2 })
    expect(caps.body.services.find((service: { kind: string }) => service.kind === 'outbound_message').counts.queued).toBe(1)
    expect(caps.body.services.find((service: { kind: string }) => service.kind === 'network_integration').counts.queued).toBe(1)

    // ---- Dispatch: the message is delivered; the integration hits a retryable rejection → pending with backoff. ----
    const dispatch = await post(h, s.owner, '/api/outbox/dispatch', {})
    expect(dispatch.status).toBe(200)
    expect(dispatch.body.summary).toMatchObject({ considered: 2, attempted: 2, confirmed: 1, pending: 1, failed: 0, unavailable: 0 })
    expect(fake.calls).toHaveLength(2)
    const msgAfter = (await get(h, s.owner, `/api/outbox/${msg1.id}`)).body
    expect(msgAfter.item).toMatchObject({ status: 'confirmed', attempts: 1, externalRef: 'MSG-ACK-1', providerStatus: 'delivered', confirmedAt: '2026-12-22T09:00:00.000Z' })
    const netAfter = (await get(h, s.owner, `/api/outbox/${net1.id}`)).body
    expect(netAfter.item).toMatchObject({ status: 'pending', attempts: 1, lastErrorCode: 'UPSTREAM_BUSY', lastError: 'Upstream busy; retry later', nextAttemptAt: '2026-12-22T09:00:01.000Z', externalRef: null })
    expect(netAfter.attempts).toEqual([expect.objectContaining({ attemptNo: 1, outcome: 'rejected', errorCode: 'UPSTREAM_BUSY' })])
    // The message acknowledgement is a single outbox record (no extra message table/record) and no duplicate row appeared.
    expect(count(h.db, 'SELECT COUNT(*) FROM outbox')).toBe(2)
    expect(count(h.db, "SELECT COUNT(*) FROM outbox WHERE kind = 'outbound_message'")).toBe(1)
    expect(count(h.db, "SELECT COUNT(*) FROM outbox WHERE kind = 'outbound_message' AND status = 'confirmed'")).toBe(1)

    // ---- After the backoff the provider recovers and the same integration request is acknowledged once. ----
    fake.setState('available')
    h.setNow(new Date('2026-12-22T09:00:01.000Z'))
    const retryDue = await post(h, s.owner, '/api/outbox/dispatch', {})
    expect(retryDue.body.summary).toMatchObject({ considered: 1, attempted: 1, confirmed: 1, pending: 0 })
    const netFinal = (await get(h, s.owner, `/api/outbox/${net1.id}`)).body
    expect(netFinal.item).toMatchObject({ status: 'confirmed', attempts: 2, externalRef: 'SYNC-ACK-2', providerStatus: 'ok', lastErrorCode: null, nextAttemptAt: null })
    expect(netFinal.attempts.map((attempt: { attemptNo: number; outcome: string }) => [attempt.attemptNo, attempt.outcome])).toEqual([
      [1, 'rejected'],
      [2, 'acknowledged'],
    ])
    expect(fake.calls.filter((call) => call.kind === 'network_integration').map((call) => [call.attempt, call.idempotencyKey])).toEqual([
      [1, 'net-1'],
      [2, 'net-1'],
    ])
    expect((await post(h, s.owner, '/api/outbox/dispatch', {})).body.summary.considered).toBe(0)
    expect(count(h.db, 'SELECT COUNT(*) FROM outbox')).toBe(2)
    expect(count(h.db, 'SELECT COUNT(*) FROM outbox_attempts')).toBe(3)

    // ---- Manual fallback and cancellation for messages the provider cannot send. ----
    fake.setState('unavailable')
    const msg2 = (await post(h, s.owner, '/api/outbox', { kind: 'outbound_message', idempotencyKey: 'msg-2', payload: { channel: 'phone', to: '9000000102', body: 'Reminder: collect your medicine' } })).body.item
    const msg3 = (await post(h, s.owner, '/api/outbox', { kind: 'outbound_message', idempotencyKey: 'msg-3', payload: { channel: 'sms', to: '9000000103', body: 'Duplicate reminder' } })).body.item
    const outage = await post(h, s.owner, '/api/outbox/dispatch', {})
    expect(outage.body.summary).toMatchObject({ considered: 2, attempted: 0, unavailable: 2 })
    expect((await get(h, s.owner, `/api/outbox/${msg2.id}`)).body.item).toMatchObject({ status: 'unavailable', attempts: 0, lastErrorCode: 'CAPABILITY_UNAVAILABLE' })
    // Cashier cannot confirm/cancel another kind; the owner records the phone call manually.
    expect((await post(h, s.cashier, `/api/outbox/${msg2.id}/confirm`, { externalRef: 'NOPE' })).status).toBe(403)
    expect((await post(h, s.cashier, `/api/outbox/${msg3.id}/cancel`, { reason: 'NOPE' })).status).toBe(403)
    const manual = await post(h, s.owner, `/api/outbox/${msg2.id}/confirm`, { externalRef: 'CALL-LOG-9', note: 'Customer called back; message delivered by phone' })
    expect(manual.status).toBe(200)
    expect(manual.body.item).toMatchObject({ status: 'confirmed', provider: 'manual', providerStatus: 'manual_confirmed', externalRef: 'CALL-LOG-9', attempts: 0 })
    const cancelled = await post(h, s.owner, `/api/outbox/${msg3.id}/cancel`, { reason: 'Customer asked not to be messaged' })
    expect(cancelled.status).toBe(200)
    expect(cancelled.body.item).toMatchObject({ status: 'cancelled', lastErrorCode: 'CANCELLED_BY_OPERATOR', lastError: 'Customer asked not to be messaged' })
    // Neither manual confirmation nor cancellation calls the provider or creates a second record.
    const callsBefore = fake.calls.length
    expect((await post(h, s.owner, '/api/outbox/dispatch', {})).body.summary.considered).toBe(0)
    expect(fake.calls).toHaveLength(callsBefore)
    expect(count(h.db, 'SELECT COUNT(*) FROM outbox')).toBe(4)

    // Final capability view: no open/failed backlog, all provider-backed work confirmed or cancelled.
    fake.setState('available')
    const finalCaps = await get(h, s.owner, '/api/outbox/capabilities')
    expect(finalCaps.body.summary).toMatchObject({ openOperations: 0, failedOperations: 0 })
    expect(finalCaps.body.services.find((service: { kind: string }) => service.kind === 'outbound_message').counts).toMatchObject({ queued: 0, pending: 0, unavailable: 0, confirmed: 2, cancelled: 1, failed: 0 })
    expect(finalCaps.body.services.find((service: { kind: string }) => service.kind === 'network_integration').counts).toMatchObject({ confirmed: 1, failed: 0 })
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'outbox.cancelled'")).toBe(1)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'outbox.confirmed'")).toBeGreaterThanOrEqual(3)
  })
})

describe('SYS-16 tender fail and sale void reconcile the verification outbox without provider calls', () => {
  it('fails the queued verification when a tender is marked failed, fails it on a pending-sale void, and keeps a confirmed verification when a paid sale is voided', async () => {
    const fake = fakeGateway({
      script: (req): ExternalGatewayOutcome => ({
        outcome: 'acknowledged',
        externalRef: req.payload.reference === 'UPI-VOID-CONFIRMED-1' ? 'UPI-VOID-ACK-1' : 'UNEXPECTED-ACK',
        providerStatus: 'success',
        amountPaise: Number(req.payload.amountPaise),
        idempotencyKey: req.idempotencyKey,
      }),
    })
    const h = harness({ externalGateway: fake.gateway, outboxPolicy: OUTBOX_POLICY })
    const s = await loginRoles(h, ['owner', 'cashier'])

    const findItemBySource = async (sourceId: string) => {
      const list = await get(h, s.owner, '/api/outbox?kind=digital_payment_verification')
      return list.body.items.find((item: { sourceId: string }) => item.sourceId === sourceId) as Record<string, any>
    }

    // ---- 1. Card tender marked failed at the counter: the queued verification becomes failed and is never sent. ----
    const cardSale = await post(h, s.cashier, '/api/sales', {
      idempotencyKey: 'sys16-fail-card-sale',
      items: [{ productId: productId(h, 'DEMO-PARA-650'), unitCode: 'pack', qtyUnits: 1 }],
      tenders: [{ mode: 'card', amountPaise: 3600, reference: 'CARD-FAIL-1' }],
    })
    expect(cardSale.status).toBe(200)
    const cardTenderId = cardSale.body.tenders[0].id as string
    const cardItem = await findItemBySource(cardTenderId)
    expect(cardItem).toMatchObject({ status: 'queued', attempts: 0 })
    const failedTender = await post(h, s.cashier, `/api/tenders/${cardTenderId}/fail`, { note: 'Customer cancelled the card payment' })
    expect(failedTender.status).toBe(200)
    expect(failedTender.body.tender).toMatchObject({ status: 'failed', provider_status: 'manual_failed' })
    const failedCardItem = await get(h, s.owner, `/api/outbox/${cardItem.id}`)
    expect(failedCardItem.body.item).toMatchObject({ status: 'failed', attempts: 0, lastErrorCode: 'TENDER_FAILED', lastError: 'Customer cancelled the card payment', nextAttemptAt: null, externalRef: null })
    expect((await post(h, s.owner, '/api/outbox/dispatch', {})).body.summary.considered).toBe(0)
    expect(fake.calls).toHaveLength(0)
    // Retrying a verification whose tender is already failed cannot call the provider or resurrect the payment.
    const retried = await post(h, s.owner, `/api/outbox/${cardItem.id}/retry`, {})
    expect(retried.status).toBe(200)
    expect(retried.body.attempt).toMatchObject({ outcome: 'failed', status: 'failed', attempt: null, errorCode: 'TENDER_ALREADY_FAILED' })
    expect(retried.body.item).toMatchObject({ status: 'failed', attempts: 0, lastErrorCode: 'TENDER_ALREADY_FAILED', externalRef: null })
    expect(fake.calls).toHaveLength(0)
    expect(count(h.db, "SELECT COUNT(*) FROM tenders WHERE id = ? AND status = 'failed'", cardTenderId)).toBe(1)

    // ---- 2. A sale voided while its UPI tender is pending: the sale survives as voided evidence, the tender and verification fail. ----
    const pendingSale = await post(h, s.cashier, '/api/sales', {
      idempotencyKey: 'sys16-void-pending-sale',
      items: [{ productId: productId(h, 'DEMO-VITC-500'), unitCode: 'pack', qtyUnits: 2 }],
      tenders: [
        { mode: 'cash', amountPaise: 3400, tenderedPaise: 3400 },
        { mode: 'upi', amountPaise: 5000, reference: 'UPI-VOID-1' },
      ],
    })
    expect(pendingSale.status).toBe(200)
    const voidTender = pendingSale.body.tenders.find((t: { mode: string }) => t.mode === 'upi')
    const voidItem = await findItemBySource(voidTender.id)
    expect(voidItem).toMatchObject({ status: 'queued', attempts: 0 })
    const voided = await post(h, s.owner, `/api/sales/${pendingSale.body.sale.id}/void`, { idempotencyKey: 'sys16-void-pending', reason: 'Customer changed their mind' })
    expect(voided.status).toBe(200)
    expect(voided.body.sale.status).toBe('voided')
    const voidTenderAfter = h.db.prepare('SELECT status, provider_status FROM tenders WHERE id = ?').get(voidTender.id) as Record<string, unknown>
    expect(voidTenderAfter).toMatchObject({ status: 'failed', provider_status: 'sale_voided' })
    const voidItemAfter = await get(h, s.owner, `/api/outbox/${voidItem.id}`)
    expect(voidItemAfter.body.item).toMatchObject({ status: 'failed', attempts: 0, lastErrorCode: 'TENDER_FAILED', nextAttemptAt: null, externalRef: null })
    expect(voidItemAfter.body.item.lastError).toMatch(/Sale DEMO0002 voided: Customer changed their mind/)
    expect((await post(h, s.owner, '/api/outbox/dispatch', {})).body.summary.considered).toBe(0)
    expect(fake.calls).toHaveLength(0)

    // ---- 3. A sale voided AFTER the provider acknowledged it: the payment is refunded, the verification stays confirmed. ----
    const paidSale = await post(h, s.cashier, '/api/sales', {
      idempotencyKey: 'sys16-void-paid-sale',
      items: [{ productId: productId(h, 'DEMO-VITC-500'), unitCode: 'pack', qtyUnits: 2 }],
      tenders: [
        { mode: 'cash', amountPaise: 3400, tenderedPaise: 3400 },
        { mode: 'upi', amountPaise: 5000, reference: 'UPI-VOID-CONFIRMED-1' },
      ],
    })
    expect(paidSale.status).toBe(200)
    const paidTender = paidSale.body.tenders.find((t: { mode: string }) => t.mode === 'upi')
    const paidItem = await findItemBySource(paidTender.id)
    const acked = await post(h, s.owner, '/api/outbox/dispatch', {})
    expect(acked.body.summary).toMatchObject({ considered: 1, attempted: 1, confirmed: 1 })
    expect(fake.calls).toHaveLength(1)
    expect(fake.calls[0].payload.reference).toBe('UPI-VOID-CONFIRMED-1')
    expect((await get(h, s.owner, `/api/outbox/${paidItem.id}`)).body.item).toMatchObject({ status: 'confirmed', attempts: 1, externalRef: 'UPI-VOID-ACK-1' })

    const voidedPaid = await post(h, s.owner, `/api/sales/${paidSale.body.sale.id}/void`, { idempotencyKey: 'sys16-void-paid', reason: 'Billing error — corrected by a fresh invoice' })
    expect(voidedPaid.status).toBe(200)
    expect(voidedPaid.body.sale.status).toBe('voided')
    expect(h.db.prepare('SELECT status, provider_status FROM tenders WHERE id = ?').get(paidTender.id)).toMatchObject({ status: 'refunded', provider_status: 'sale_voided' })
    const paidItemAfterVoid = await get(h, s.owner, `/api/outbox/${paidItem.id}`)
    expect(paidItemAfterVoid.body.item).toMatchObject({ status: 'confirmed', attempts: 1, externalRef: 'UPI-VOID-ACK-1', lastErrorCode: null })
    expect(paidItemAfterVoid.body.attempts).toHaveLength(1)
    // The already-acknowledged transmission is not re-sent, retried or duplicated by the void.
    expect((await post(h, s.owner, '/api/outbox/dispatch', {})).body.summary.considered).toBe(0)
    expect(fake.calls).toHaveLength(1)
    expect(count(h.db, 'SELECT COUNT(*) FROM outbox')).toBe(3)
    expect(count(h.db, 'SELECT COUNT(*) FROM outbox_attempts')).toBe(1)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'outbox.cancelled'")).toBe(0)

    // Cash reconciliation for the three sales: two 3,400 cash sales and two 3,400 cash void refunds → opening float intact.
    expect(count(h.db, "SELECT COUNT(*) FROM cash_movements WHERE type = 'cash_sale'")).toBe(2)
    expect(count(h.db, "SELECT COUNT(*) FROM cash_movements WHERE type = 'sale_void_refund'")).toBe(2)
    const currentShift = await get(h, s.owner, '/api/shifts/current')
    expect(currentShift.body.expectedCashPaise).toBe(200000)
    expect(count(h.db, 'SELECT COUNT(*) FROM ledger_entries')).toBe(0) // all three sales were cash/UPI, no credit
  })
})

describe('SYS-16 a provider acknowledgement that arrives after a manual confirmation cannot duplicate the confirmation', () => {
  it('lets the manual confirmation win the in-flight race, records the late ack as history only, and keeps one tender event and one outbox row', async () => {
    const fake = fakeGateway()
    const h = harness({ externalGateway: fake.gateway, outboxPolicy: OUTBOX_POLICY })
    const s = await loginRoles(h, ['owner', 'cashier'])

    const sale = await post(h, s.cashier, '/api/sales', {
      idempotencyKey: 'sys16-race-card-sale',
      items: [{ productId: productId(h, 'DEMO-PARA-650'), unitCode: 'pack', qtyUnits: 1 }],
      tenders: [{ mode: 'card', amountPaise: 3600, reference: 'CARD-RACE-1' }],
    })
    expect(sale.status).toBe(200)
    const tenderId = sale.body.tenders[0].id as string
    const item = (await get(h, s.owner, '/api/outbox')).body.items[0]
    expect(item).toMatchObject({ status: 'queued', attempts: 0, sourceId: tenderId })

    // While the provider "call" is in flight, a cashier confirms the card tender manually
    // against the bank/PSP app. The provider then returns a late acknowledgement.
    fake.setScript(async (req) => {
      const manual = await request(h.app)
        .post(`/api/tenders/${tenderId}/confirm`)
        .set(authHeaders(s.cashier))
        .send({ reference: 'CARD-RACE-MANUAL', note: 'Confirmed manually while the provider call was in flight' })
      expect(manual.status).toBe(200)
      return { outcome: 'acknowledged', externalRef: 'CARD-RACE-LATE-ACK', providerStatus: 'success', amountPaise: 3600, idempotencyKey: req.idempotencyKey }
    })

    const dispatch = await post(h, s.owner, '/api/outbox/dispatch', {})
    expect(dispatch.status).toBe(200)
    // First terminal resolution wins: the manual confirmation already settled the row. The late
    // provider ack is history only (result `late`), not a second `confirmed` transition.
    expect(dispatch.body.summary).toMatchObject({ considered: 1, attempted: 1, confirmed: 0, late: 1 })
    expect(dispatch.body.results[0]).toMatchObject({ id: item.id, outcome: 'late', status: 'confirmed', attempt: 1 })
    expect(fake.calls).toHaveLength(1)

    const after = await get(h, s.owner, `/api/outbox/${item.id}`)
    // The manual confirmation won: its reference/provider/actor stay authoritative. The late ack is kept only as attempt history.
    expect(after.body.item).toMatchObject({
      status: 'confirmed',
      attempts: 1,
      provider: 'manual',
      providerStatus: 'manual_confirmed',
      externalRef: 'CARD-RACE-MANUAL',
    })
    expect(after.body.item.confirmedBy).toBeTruthy()
    expect(after.body.attempts).toEqual([
      expect.objectContaining({ attemptNo: 1, outcome: 'acknowledged', providerRef: 'CARD-RACE-LATE-ACK', errorCode: null }),
    ])

    // Exactly one tender confirmation event, one tender.confirmed audit, one outbox.confirmed audit, one attempt, one sale.
    expect(h.db.prepare('SELECT status, provider_status, manually_confirmed_by, confirmed_at FROM tenders WHERE id = ?').get(tenderId)).toMatchObject({
      status: 'confirmed',
      provider_status: 'manual_confirmed',
    })
    expect(count(h.db, "SELECT COUNT(*) FROM tender_events WHERE tender_id = ? AND action = 'confirmed'", tenderId)).toBe(1)
    expect(count(h.db, "SELECT COUNT(*) FROM tender_events WHERE tender_id = ?", tenderId)).toBe(2)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'tender.confirmed' AND entity_id = ?", tenderId)).toBe(1)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'outbox.confirmed' AND entity_id = ?", item.id)).toBe(1)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'outbox.failed' AND entity_id = ?", item.id)).toBe(0)
    const lateAudit = h.db.prepare("SELECT metadata_json FROM audit_events WHERE action = 'outbox.late_outcome' AND entity_id = ?").get(item.id) as { metadata_json: string } | undefined
    expect(lateAudit).toBeTruthy()
    expect(JSON.parse(lateAudit!.metadata_json)).toMatchObject({ late: true, attemptNo: 1, outcome: 'acknowledged', externalRef: 'CARD-RACE-LATE-ACK', requiresManualFollowUp: false })
    expect(count(h.db, 'SELECT COUNT(*) FROM outbox')).toBe(1)
    expect(count(h.db, 'SELECT COUNT(*) FROM outbox_attempts')).toBe(1)
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(1)
    expect(count(h.db, 'SELECT COUNT(*) FROM payments')).toBe(0)
    expect(count(h.db, 'SELECT COUNT(*) FROM cash_movements')).toBe(0) // card is never cash
    expect(count(h.db, 'SELECT COUNT(*) FROM ledger_entries')).toBe(0)

    // A further dispatch/retry cannot act on the confirmed item.
    expect((await post(h, s.owner, '/api/outbox/dispatch', {})).body.summary.considered).toBe(0)
    expect((await post(h, s.owner, `/api/outbox/${item.id}/retry`, {})).status).toBe(409)
    expect(fake.calls).toHaveLength(1)
    const dash = await get(h, s.owner, '/api/reports/dashboard?date=2026-12-22')
    expect(dash.body.pendingDigital).toMatchObject({ count: 0, amountPaise: 0 })
    expect(dash.body.collections).toMatchObject({ confirmedTenderCollectionsPaise: 3600 })
  })
})

// ───────────────────────── race / single-flight / duplicate-reference / legacy ─────────────────────────

function deferredOutcome() {
  let resolve!: (o: ExternalGatewayOutcome) => void
  let reject!: (e: Error) => void
  const promise = new Promise<ExternalGatewayOutcome>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitForCondition timed out')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

async function upiSale(h: TestHarness, cashier: Session, key: string, reference: string, sku = 'DEMO-VITC-500') {
  const sale = await post(h, cashier, '/api/sales', {
    idempotencyKey: key,
    items: [{ productId: productId(h, sku), unitCode: 'pack', qtyUnits: 2 }],
    tenders: [
      { mode: 'cash', amountPaise: 3400, tenderedPaise: 3400 },
      { mode: 'upi', amountPaise: 5000, reference },
    ],
  })
  expect(sale.status).toBe(200)
  const tender = sale.body.tenders.find((t: { mode: string }) => t.mode === 'upi')
  return { saleId: sale.body.sale.id as string, tenderId: tender.id as string }
}

describe('SYS-16 terminal-state races: the first terminal resolution wins; late provider outcomes are history only', () => {
  it('keeps a manual confirmation when the in-flight attempt later times out, errors or is rejected', async () => {
    const fake = fakeGateway()
    const h = harness({ externalGateway: fake.gateway, outboxPolicy: { ...OUTBOX_POLICY, timeoutMs: 60, leaseGraceMs: 5000 } })
    const s = await loginRoles(h, ['owner', 'cashier'])
    let pending: ReturnType<typeof deferredOutcome> | null = null
    fake.setScript(() => {
      pending = deferredOutcome()
      return pending.promise
    })

    for (const scenario of ['timeout', 'error', 'rejected'] as const) {
      pending = null
      const label = scenario.toUpperCase()
      const sale = await post(h, s.cashier, '/api/sales', {
        idempotencyKey: `sys16-race-manual-${scenario}`,
        items: [{ productId: productId(h, 'DEMO-PARA-650'), unitCode: 'pack', qtyUnits: 1 }],
        tenders: [{ mode: 'card', amountPaise: 3600, reference: `RACE-MANUAL-${label}-1` }],
      })
      expect(sale.status).toBe(200)
      const tenderId = sale.body.tenders[0].id as string
      const item = (await get(h, s.owner, '/api/outbox?limit=200')).body.items.find((row: { sourceId: string }) => row.sourceId === tenderId)
      expect(item).toMatchObject({ status: 'queued', attempts: 0 })
      const callsBefore = fake.calls.length

      const dispatchPromise = post(h, s.owner, '/api/outbox/dispatch', {}).then((r) => r)
      await waitForCondition(() => pending !== null)
      expect(fake.calls).toHaveLength(callsBefore + 1)

      // Operator confirms the card tender manually while the provider call is still awaiting.
      const manual = await post(h, s.cashier, `/api/tenders/${tenderId}/confirm`, { reference: `MANUAL-${label}-1`, note: 'Manual confirmation while the provider call was in flight' })
      expect(manual.status).toBe(200)

      if (scenario === 'error') pending!.reject(new Error('ECONNRESET synthetic'))
      else if (scenario === 'rejected') pending!.resolve({ outcome: 'rejected', code: 'UPI_DECLINED', message: 'Issuer declined', retryable: true })
      // 'timeout' leaves the provider promise unresolved: the 60 ms policy timeout fires.

      const dispatch = await dispatchPromise
      expect(dispatch.status).toBe(200)
      expect(dispatch.body.results.find((r: { id: string }) => r.id === item.id)).toMatchObject({ outcome: 'late', status: 'confirmed', attempt: 1 })
      expect(fake.calls).toHaveLength(callsBefore + 1)

      const after = (await get(h, s.owner, `/api/outbox/${item.id}`)).body
      expect(after.item).toMatchObject({ status: 'confirmed', attempts: 1, provider: 'manual', providerStatus: 'manual_confirmed', externalRef: `MANUAL-${label}-1`, lastErrorCode: null, nextAttemptAt: null })
      expect(after.attempts).toHaveLength(1)
      expect(after.attempts[0]).toMatchObject({ attemptNo: 1, outcome: scenario === 'timeout' ? 'timeout' : scenario === 'error' ? 'error' : 'rejected', providerRef: null })

      // One manual confirmation only: one tender event pair, one tender.confirmed + outbox.confirmed;
      // no outbox.failed and no second confirmation from the late outcome.
      expect(count(h.db, "SELECT COUNT(*) FROM tender_events WHERE tender_id = ? AND action = 'confirmed'", tenderId)).toBe(1)
      expect(count(h.db, "SELECT COUNT(*) FROM tender_events WHERE tender_id = ?", tenderId)).toBe(2)
      expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'tender.confirmed' AND entity_id = ?", tenderId)).toBe(1)
      expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'outbox.confirmed' AND entity_id = ?", item.id)).toBe(1)
      expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'outbox.failed' AND entity_id = ?", item.id)).toBe(0)
      const late = h.db.prepare("SELECT metadata_json FROM audit_events WHERE action = 'outbox.late_outcome' AND entity_id = ?").get(item.id) as { metadata_json: string } | undefined
      expect(late).toBeTruthy()
      expect(JSON.parse(late!.metadata_json)).toMatchObject({ late: true, attemptNo: 1, outcome: scenario === 'timeout' ? 'timeout' : scenario === 'error' ? 'error' : 'rejected', requiresManualFollowUp: false })

      // Confirmed stays terminal: no further provider call on dispatch/retry.
      expect((await post(h, s.owner, '/api/outbox/dispatch', {})).body.summary.attempted).toBe(0)
      expect((await post(h, s.owner, `/api/outbox/${item.id}/retry`, {})).status).toBe(409)
      expect(fake.calls).toHaveLength(callsBefore + 1)
    }

    expect(count(h.db, 'SELECT COUNT(*) FROM outbox')).toBe(3)
    expect(count(h.db, 'SELECT COUNT(*) FROM outbox_attempts')).toBe(3)
    expect(count(h.db, 'SELECT COUNT(*) FROM cash_movements')).toBe(0)
    expect(count(h.db, 'SELECT COUNT(*) FROM payments')).toBe(0)
    expect(count(h.db, 'SELECT COUNT(*) FROM ledger_entries')).toBe(0)
  })

  it('keeps an operator cancellation when a late acknowledgement or timeout arrives for the in-flight attempt', async () => {
    const fake = fakeGateway()
    const h = harness({ externalGateway: fake.gateway, outboxPolicy: { ...OUTBOX_POLICY, timeoutMs: 70, leaseGraceMs: 5000 } })
    const s = await loginRoles(h, ['owner', 'cashier'])
    let pending: ReturnType<typeof deferredOutcome> | null = null
    fake.setScript(() => {
      pending = deferredOutcome()
      return pending.promise
    })

    for (const scenario of ['ack', 'timeout'] as const) {
      pending = null
      const label = scenario.toUpperCase()
      const sale = await post(h, s.cashier, '/api/sales', {
        idempotencyKey: `sys16-cancel-race-${scenario}`,
        items: [{ productId: productId(h, 'DEMO-PARA-650'), unitCode: 'pack', qtyUnits: 1 }],
        tenders: [{ mode: 'card', amountPaise: 3600, reference: `CANCEL-RACE-${label}-1` }],
      })
      expect(sale.status).toBe(200)
      const tenderId = sale.body.tenders[0].id as string
      const item = (await get(h, s.owner, '/api/outbox?limit=200')).body.items.find((row: { sourceId: string }) => row.sourceId === tenderId)
      const dispatchPromise = post(h, s.owner, '/api/outbox/dispatch', {}).then((r) => r)
      await waitForCondition(() => pending !== null)

      // The operator cancels the queued verification while the provider call is in flight.
      const cancelled = await post(h, s.owner, `/api/outbox/${item.id}/cancel`, { reason: 'Customer left before verification; cancel this request' })
      expect(cancelled.status).toBe(200)
      expect(cancelled.body.item).toMatchObject({ status: 'cancelled', lastErrorCode: 'CANCELLED_BY_OPERATOR', nextAttemptAt: null })

      if (scenario === 'ack') {
        const call = fake.calls.at(-1)!
        pending!.resolve({ outcome: 'acknowledged', externalRef: 'LATE-ACK-AFTER-CANCEL-1', providerStatus: 'success', amountPaise: 3600, idempotencyKey: call.idempotencyKey })
      }

      const dispatch = await dispatchPromise
      expect(dispatch.status).toBe(200)
      expect(dispatch.body.results.find((r: { id: string }) => r.id === item.id)).toMatchObject({ outcome: 'late', status: 'cancelled', attempt: 1 })

      const after = (await get(h, s.owner, `/api/outbox/${item.id}`)).body
      // Cancelled is terminal: no confirmation, no provider/ack fields and no failed transition.
      expect(after.item).toMatchObject({ status: 'cancelled', attempts: 1, externalRef: null, provider: null, providerStatus: null, providerAcknowledgedAt: null, lastErrorCode: 'CANCELLED_BY_OPERATOR', nextAttemptAt: null })
      expect(after.attempts).toHaveLength(1)
      if (scenario === 'ack') {
        expect(after.attempts[0]).toMatchObject({ attemptNo: 1, outcome: 'acknowledged', providerRef: 'LATE-ACK-AFTER-CANCEL-1', errorCode: null })
      } else {
        expect(after.attempts[0]).toMatchObject({ attemptNo: 1, outcome: 'timeout', errorCode: 'PROVIDER_TIMEOUT' })
      }
      // Tender is still pending (never confirmed) and the only tender event is the original 'recorded'.
      expect(h.db.prepare('SELECT status, confirmed_at FROM tenders WHERE id = ?').get(tenderId)).toMatchObject({ status: 'pending', confirmed_at: null })
      expect(count(h.db, "SELECT COUNT(*) FROM tender_events WHERE tender_id = ?", tenderId)).toBe(1)
      expect(count(h.db, "SELECT COUNT(*) FROM tender_events WHERE tender_id = ? AND action = 'confirmed'", tenderId)).toBe(0)
      expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'tender.confirmed' AND entity_id = ?", tenderId)).toBe(0)
      expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'outbox.confirmed' AND entity_id = ?", item.id)).toBe(0)
      expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'outbox.failed' AND entity_id = ?", item.id)).toBe(0)
      const late = h.db.prepare("SELECT metadata_json FROM audit_events WHERE action = 'outbox.late_outcome' AND entity_id = ?").get(item.id) as { metadata_json: string } | undefined
      expect(late).toBeTruthy()
      expect(JSON.parse(late!.metadata_json)).toMatchObject({ late: true, attemptNo: 1, requiresManualFollowUp: true, outcome: scenario === 'ack' ? 'acknowledged' : 'timeout' })

      // Cancelled items cannot be retried/confirmed; further dispatch does not call the provider.
      expect((await post(h, s.owner, `/api/outbox/${item.id}/retry`, {})).body.error.code).toBe('OUTBOX_CANCELLED')
      expect((await post(h, s.owner, `/api/outbox/${item.id}/confirm`, { externalRef: 'NOPE' })).status).toBe(409)
      expect((await post(h, s.owner, '/api/outbox/dispatch', {})).body.summary.attempted).toBe(0)
      expect(fake.calls).toHaveLength(scenario === 'ack' ? 1 : 2)
    }

    expect(count(h.db, 'SELECT COUNT(*) FROM outbox')).toBe(2)
    expect(count(h.db, 'SELECT COUNT(*) FROM outbox_attempts')).toBe(2)
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(2)
    expect(count(h.db, 'SELECT COUNT(*) FROM cash_movements')).toBe(0)
    expect(count(h.db, 'SELECT COUNT(*) FROM payments')).toBe(0)
    expect(count(h.db, 'SELECT COUNT(*) FROM ledger_entries')).toBe(0)
  })

  it('never confirms a failed tender or voided sale when a late provider ack arrives; keeps the failure and flags manual follow-up', async () => {
    const fake = fakeGateway()
    const h = harness({ externalGateway: fake.gateway, outboxPolicy: { ...OUTBOX_POLICY, timeoutMs: 500, leaseGraceMs: 5000 } })
    const s = await loginRoles(h, ['owner', 'cashier'])
    let pending: ReturnType<typeof deferredOutcome> | null = null
    fake.setScript(() => {
      pending = deferredOutcome()
      return pending.promise
    })

    // ---- Scenario 1: the card tender is marked failed at the counter while the provider call is in flight. ----
    const cardSale = await post(h, s.cashier, '/api/sales', {
      idempotencyKey: 'sys16-late-ack-failed-tender',
      items: [{ productId: productId(h, 'DEMO-PARA-650'), unitCode: 'pack', qtyUnits: 1 }],
      tenders: [{ mode: 'card', amountPaise: 3600, reference: 'LATE-FAIL-CARD-1' }],
    })
    expect(cardSale.status).toBe(200)
    const cardTenderId = cardSale.body.tenders[0].id as string
    const cardItem = (await get(h, s.owner, '/api/outbox?limit=200')).body.items.find((row: { sourceId: string }) => row.sourceId === cardTenderId)
    const cardDispatch = post(h, s.owner, '/api/outbox/dispatch', {}).then((r) => r)
    await waitForCondition(() => pending !== null)
    const failedTender = await post(h, s.cashier, `/api/tenders/${cardTenderId}/fail`, { note: 'Customer cancelled the card payment' })
    expect(failedTender.status).toBe(200)
    pending!.resolve({ outcome: 'acknowledged', externalRef: 'LATE-ACK-AFTER-FAIL-1', providerStatus: 'success', amountPaise: 3600, idempotencyKey: fake.calls.at(-1)!.idempotencyKey })
    const cardResult = await cardDispatch
    expect(cardResult.status).toBe(200)
    expect(cardResult.body.results.find((r: { id: string }) => r.id === cardItem.id)).toMatchObject({ outcome: 'late', status: 'failed', attempt: 1 })

    const cardAfter = (await get(h, s.owner, `/api/outbox/${cardItem.id}`)).body
    expect(cardAfter.item).toMatchObject({ status: 'failed', attempts: 1, lastErrorCode: 'TENDER_FAILED', externalRef: null, provider: null, providerAcknowledgedAt: null, nextAttemptAt: null })
    expect(cardAfter.attempts[0]).toMatchObject({ attemptNo: 1, outcome: 'acknowledged', providerRef: 'LATE-ACK-AFTER-FAIL-1', errorCode: null })
    expect(h.db.prepare('SELECT status, provider_status FROM tenders WHERE id = ?').get(cardTenderId)).toMatchObject({ status: 'failed', provider_status: 'manual_failed' })
    expect(count(h.db, "SELECT COUNT(*) FROM tender_events WHERE tender_id = ? AND action = 'confirmed'", cardTenderId)).toBe(0)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'tender.confirmed' AND entity_id = ?", cardTenderId)).toBe(0)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'outbox.confirmed' AND entity_id = ?", cardItem.id)).toBe(0)
    const cardLate = h.db.prepare("SELECT metadata_json FROM audit_events WHERE action = 'outbox.late_outcome' AND entity_id = ?").get(cardItem.id) as { metadata_json: string } | undefined
    expect(cardLate).toBeTruthy()
    expect(JSON.parse(cardLate!.metadata_json)).toMatchObject({ late: true, attemptNo: 1, outcome: 'acknowledged', externalRef: 'LATE-ACK-AFTER-FAIL-1', requiresManualFollowUp: true })

    // ---- Scenario 2: the sale is voided while a pending-UPI verification is in flight. ----
    pending = null
    const { saleId: voidSaleId, tenderId: voidTenderId } = await upiSale(h, s.cashier, 'sys16-late-ack-void-sale', 'LATE-VOID-UPI-1')
    const voidItem = (await get(h, s.owner, '/api/outbox?limit=200')).body.items.find((row: { sourceId: string }) => row.sourceId === voidTenderId)
    const voidDispatch = post(h, s.owner, '/api/outbox/dispatch', {}).then((r) => r)
    await waitForCondition(() => pending !== null)
    const voided = await post(h, s.owner, `/api/sales/${voidSaleId}/void`, { idempotencyKey: 'sys16-late-ack-void', reason: 'Customer changed their mind' })
    expect(voided.status).toBe(200)
    expect(voided.body.sale.status).toBe('voided')
    pending!.resolve({ outcome: 'acknowledged', externalRef: 'LATE-ACK-AFTER-VOID-1', providerStatus: 'success', amountPaise: 5000, idempotencyKey: fake.calls.at(-1)!.idempotencyKey })
    const voidResult = await voidDispatch
    expect(voidResult.status).toBe(200)
    expect(voidResult.body.results.find((r: { id: string }) => r.id === voidItem.id)).toMatchObject({ outcome: 'late', status: 'failed', attempt: 1 })

    const voidAfter = (await get(h, s.owner, `/api/outbox/${voidItem.id}`)).body
    expect(voidAfter.item).toMatchObject({ status: 'failed', attempts: 1, lastErrorCode: 'TENDER_FAILED', externalRef: null, provider: null, providerAcknowledgedAt: null })
    expect(voidAfter.item.lastError).toMatch(/Sale .* voided: Customer changed their mind/)
    expect(voidAfter.attempts[0]).toMatchObject({ attemptNo: 1, outcome: 'acknowledged', providerRef: 'LATE-ACK-AFTER-VOID-1' })
    expect(h.db.prepare('SELECT status, provider_status FROM tenders WHERE id = ?').get(voidTenderId)).toMatchObject({ status: 'failed', provider_status: 'sale_voided' })
    expect(count(h.db, "SELECT COUNT(*) FROM tender_events WHERE tender_id = ? AND action = 'confirmed'", voidTenderId)).toBe(0)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'outbox.confirmed' AND entity_id = ?", voidItem.id)).toBe(0)
    const voidLate = h.db.prepare("SELECT metadata_json FROM audit_events WHERE action = 'outbox.late_outcome' AND entity_id = ?").get(voidItem.id) as { metadata_json: string } | undefined
    expect(voidLate).toBeTruthy()
    expect(JSON.parse(voidLate!.metadata_json)).toMatchObject({ late: true, attemptNo: 1, outcome: 'acknowledged', externalRef: 'LATE-ACK-AFTER-VOID-1', requiresManualFollowUp: true, tenderStatus: 'failed', saleStatus: 'voided' })

    // Neither conflict can be re-sent or turned into a confirmation by dispatch/retry.
    expect((await post(h, s.owner, '/api/outbox/dispatch', {})).body.summary.attempted).toBe(0)
    expect(fake.calls).toHaveLength(2)
    // The late ack after a failed tender is terminal for dispatch; retrying reviews the tender and
    // refuses to call the provider again (no money-moving attempt on a non-pending tender).
    const retryCard = await post(h, s.owner, `/api/outbox/${cardItem.id}/retry`, {})
    expect(retryCard.status).toBe(200)
    expect(retryCard.body.item).toMatchObject({ status: 'failed', attempts: 1, lastErrorCode: 'TENDER_ALREADY_FAILED', externalRef: null })
    expect(fake.calls).toHaveLength(2)
  })
})

describe('SYS-16 manual tender confirmation is authoritative and reconciles a failed/cancelled verification exactly once', () => {
  it('reconciles a failed verification (invalid ack) and a cancelled verification to confirmed through the tender workflow', async () => {
    const fake = fakeGateway({
      script: (req): ExternalGatewayOutcome => ({ outcome: 'acknowledged', externalRef: '', providerStatus: 'success', idempotencyKey: req.idempotencyKey }),
    })
    const h = harness({ externalGateway: fake.gateway, outboxPolicy: OUTBOX_POLICY })
    const s = await loginRoles(h, ['owner', 'cashier'])

    // ---- A: invalid provider answer failed the outbox row; the tender stays pending and is then confirmed manually. ----
    const a = await post(h, s.cashier, '/api/sales', {
      idempotencyKey: 'sys16-reconcile-failed-a',
      items: [{ productId: productId(h, 'DEMO-PARA-650'), unitCode: 'pack', qtyUnits: 1 }],
      tenders: [{ mode: 'card', amountPaise: 3600, reference: 'RECONCILE-A-1' }],
    })
    const aTender = a.body.tenders[0].id as string
    const aItem = (await get(h, s.owner, '/api/outbox?limit=200')).body.items.find((row: { sourceId: string }) => row.sourceId === aTender)
    const dispatched = await post(h, s.owner, '/api/outbox/dispatch', {})
    expect(dispatched.body.summary).toMatchObject({ considered: 1, attempted: 1, confirmed: 0, failed: 1 })
    expect((await get(h, s.owner, `/api/outbox/${aItem.id}`)).body.item).toMatchObject({ status: 'failed', lastErrorCode: 'INVALID_PROVIDER_RESPONSE', attempts: 1 })
    expect(h.db.prepare('SELECT status FROM tenders WHERE id = ?').get(aTender)).toMatchObject({ status: 'pending' })
    expect(fake.calls).toHaveLength(1)

    const aConfirm = await post(h, s.cashier, `/api/tenders/${aTender}/confirm`, { reference: 'MANUAL-AFTER-FAILED-1', note: 'Verified in the bank app after the provider error' })
    expect(aConfirm.status).toBe(200)
    expect(aConfirm.body.tender).toMatchObject({ status: 'confirmed', provider_status: 'manual_confirmed', reference: 'MANUAL-AFTER-FAILED-1' })
    const aAfter = (await get(h, s.owner, `/api/outbox/${aItem.id}`)).body
    expect(aAfter.item).toMatchObject({ status: 'confirmed', attempts: 1, provider: 'manual', providerStatus: 'manual_confirmed', externalRef: 'MANUAL-AFTER-FAILED-1', lastErrorCode: null })
    expect(aAfter.attempts.map((attempt: { outcome: string }) => attempt.outcome)).toEqual(['invalid'])
    expect(count(h.db, "SELECT COUNT(*) FROM tender_events WHERE tender_id = ? AND action = 'confirmed'", aTender)).toBe(1)
    expect(count(h.db, "SELECT COUNT(*) FROM tender_events WHERE tender_id = ?", aTender)).toBe(2)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'outbox.confirmed' AND entity_id = ?", aItem.id)).toBe(1)
    expect(fake.calls).toHaveLength(1) // no provider call from the manual reconciliation

    // ---- B: a cancelled verification is reconciled by an authoritative manual tender confirmation. ----
    const b = await post(h, s.cashier, '/api/sales', {
      idempotencyKey: 'sys16-reconcile-cancelled-b',
      items: [{ productId: productId(h, 'DEMO-PARA-650'), unitCode: 'pack', qtyUnits: 1 }],
      tenders: [{ mode: 'card', amountPaise: 3600, reference: 'RECONCILE-B-1' }],
    })
    const bTender = b.body.tenders[0].id as string
    const bItem = (await get(h, s.owner, '/api/outbox?limit=200')).body.items.find((row: { sourceId: string }) => row.sourceId === bTender)
    expect((await post(h, s.owner, `/api/outbox/${bItem.id}/cancel`, { reason: 'Verification cancelled at the counter' })).status).toBe(200)
    expect((await get(h, s.owner, `/api/outbox/${bItem.id}`)).body.item.status).toBe('cancelled')
    const bConfirm = await post(h, s.cashier, `/api/tenders/${bTender}/confirm`, { reference: 'MANUAL-AFTER-CANCEL-1', note: 'Customer paid at the counter; verified manually' })
    expect(bConfirm.status).toBe(200)
    const bAfter = (await get(h, s.owner, `/api/outbox/${bItem.id}`)).body
    expect(bAfter.item).toMatchObject({ status: 'confirmed', attempts: 0, provider: 'manual', providerStatus: 'manual_confirmed', externalRef: 'MANUAL-AFTER-CANCEL-1' })
    expect(bAfter.attempts).toHaveLength(0)
    expect(count(h.db, "SELECT COUNT(*) FROM tender_events WHERE tender_id = ? AND action = 'confirmed'", bTender)).toBe(1)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'outbox.confirmed' AND entity_id = ?", bItem.id)).toBe(1)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'outbox.cancelled' AND entity_id = ?", bItem.id)).toBe(1)

    // Exactly one confirmation per tender; the reconciled items are terminal for dispatch/retry.
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'tender.confirmed'")).toBe(2)
    expect((await post(h, s.owner, '/api/outbox/dispatch', {})).body.summary.considered).toBe(0)
    expect((await post(h, s.owner, `/api/outbox/${aItem.id}/retry`, {})).status).toBe(409)
    expect((await post(h, s.owner, `/api/outbox/${bItem.id}/retry`, {})).status).toBe(409)
    expect(fake.calls).toHaveLength(1)
    expect(count(h.db, 'SELECT COUNT(*) FROM cash_movements')).toBe(0)
    expect(count(h.db, 'SELECT COUNT(*) FROM payments')).toBe(0)
    expect(count(h.db, 'SELECT COUNT(*) FROM ledger_entries')).toBe(0)
  })
})

describe('SYS-16 duplicate provider references cannot confirm a second payment', () => {
  it('rejects a provider reference already used for another payment for provider acks and manual outbox/tender confirmation', async () => {
    const fake = fakeGateway({
      script: (req): ExternalGatewayOutcome => ({ outcome: 'acknowledged', externalRef: 'DUP-PROVIDER-REF-1', providerStatus: 'success', amountPaise: 5000, idempotencyKey: req.idempotencyKey }),
    })
    const h = harness({ externalGateway: fake.gateway, outboxPolicy: OUTBOX_POLICY })
    const s = await loginRoles(h, ['owner', 'cashier'])

    const a = await upiSale(h, s.cashier, 'sys16-dup-pay-a', 'UPI-DUP-A')
    const b = await upiSale(h, s.cashier, 'sys16-dup-pay-b', 'UPI-DUP-B')
    const items = (await get(h, s.owner, '/api/outbox?limit=200')).body.items as Array<Record<string, any>>
    const aItem = items.find((row) => row.sourceId === a.tenderId)!
    const bItem = items.find((row) => row.sourceId === b.tenderId)!

    // Both providers answer acknowledged with the same external reference. Only the first tender may be confirmed.
    const dispatch = await post(h, s.owner, '/api/outbox/dispatch', {})
    expect(dispatch.status).toBe(200)
    expect(dispatch.body.summary).toMatchObject({ considered: 2, attempted: 2, confirmed: 1, failed: 1 })
    expect(fake.calls).toHaveLength(2)

    const aAfter = (await get(h, s.owner, `/api/outbox/${aItem.id}`)).body
    expect(aAfter.item).toMatchObject({ status: 'confirmed', attempts: 1, externalRef: 'DUP-PROVIDER-REF-1' })
    const bAfter = (await get(h, s.owner, `/api/outbox/${bItem.id}`)).body
    expect(bAfter.item).toMatchObject({ status: 'failed', attempts: 1, lastErrorCode: 'DUPLICATE_PROVIDER_REFERENCE', externalRef: null, provider: null })
    expect(bAfter.attempts[0]).toMatchObject({ attemptNo: 1, outcome: 'invalid', errorCode: 'DUPLICATE_PROVIDER_REFERENCE', providerRef: 'DUP-PROVIDER-REF-1' })

    // Only tender A is confirmed; tender B stays pending with no confirmation event/audit.
    expect(h.db.prepare('SELECT status FROM tenders WHERE id = ?').get(a.tenderId)).toMatchObject({ status: 'confirmed' })
    expect(h.db.prepare('SELECT status, confirmed_at FROM tenders WHERE id = ?').get(b.tenderId)).toMatchObject({ status: 'pending', confirmed_at: null })
    expect(count(h.db, "SELECT COUNT(*) FROM tender_events WHERE tender_id = ? AND action = 'confirmed'", a.tenderId)).toBe(1)
    expect(count(h.db, "SELECT COUNT(*) FROM tender_events WHERE tender_id = ? AND action = 'confirmed'", b.tenderId)).toBe(0)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'tender.confirmed'")).toBe(1)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'outbox.confirmed'")).toBe(1)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'outbox.failed' AND entity_id = ?", bItem.id)).toBe(1)
    expect((await post(h, s.owner, '/api/outbox/dispatch', {})).body.summary.considered).toBe(0)
    expect(fake.calls).toHaveLength(2)

    // Manual outbox confirmation with the duplicate reference is refused and changes nothing.
    const dupOutbox = await post(h, s.owner, `/api/outbox/${bItem.id}/confirm`, { externalRef: 'DUP-PROVIDER-REF-1', note: 'Attempt with a duplicate reference' })
    expect(dupOutbox.status).toBe(409)
    expect(dupOutbox.body.error.code).toBe('DUPLICATE_PROVIDER_REFERENCE')
    expect((await get(h, s.owner, `/api/outbox/${bItem.id}`)).body.item).toMatchObject({ status: 'failed', externalRef: null })
    expect(h.db.prepare('SELECT status FROM tenders WHERE id = ?').get(b.tenderId)).toMatchObject({ status: 'pending' })
    expect(count(h.db, "SELECT COUNT(*) FROM tender_events WHERE tender_id = ? AND action = 'confirmed'", b.tenderId)).toBe(0)

    // Manual tender confirmation with the duplicate reference is refused too (ref already recorded on outbox A).
    const dupTender = await post(h, s.cashier, `/api/tenders/${b.tenderId}/confirm`, { reference: 'DUP-PROVIDER-REF-1', note: 'Attempt with a duplicate reference' })
    expect(dupTender.status).toBe(409)
    expect(dupTender.body.error.code).toBe('DUPLICATE_TENDER_REFERENCE')
    expect(h.db.prepare('SELECT status FROM tenders WHERE id = ?').get(b.tenderId)).toMatchObject({ status: 'pending' })
    expect(count(h.db, "SELECT COUNT(*) FROM tender_events WHERE tender_id = ? AND action = 'confirmed'", b.tenderId)).toBe(0)

    // A fresh reference still confirms tender B exactly once and reconciles its failed outbox row.
    const manualB = await post(h, s.cashier, `/api/tenders/${b.tenderId}/confirm`, { reference: 'MANUAL-B-UNIQUE-1', note: 'Verified in the bank app with the unique manual reference' })
    expect(manualB.status).toBe(200)
    const bFinal = (await get(h, s.owner, `/api/outbox/${bItem.id}`)).body
    expect(bFinal.item).toMatchObject({ status: 'confirmed', attempts: 1, provider: 'manual', providerStatus: 'manual_confirmed', externalRef: 'MANUAL-B-UNIQUE-1', lastErrorCode: null })
    expect(count(h.db, "SELECT COUNT(*) FROM tender_events WHERE tender_id = ? AND action = 'confirmed'", b.tenderId)).toBe(1)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'tender.confirmed'")).toBe(2)

    // A fresh pending payment (C): the manual outbox-confirm override is duplicate-checked before any tender change.
    const c = await upiSale(h, s.cashier, 'sys16-dup-pay-c', 'UPI-DUP-C')
    const cItem = (await get(h, s.owner, '/api/outbox?limit=200')).body.items.find((row: { sourceId: string }) => row.sourceId === c.tenderId)
    const dupManual = await post(h, s.owner, `/api/outbox/${cItem.id}/confirm`, { externalRef: 'DUP-PROVIDER-REF-1', note: 'Duplicate manual reference' })
    expect(dupManual.status).toBe(409)
    expect(dupManual.body.error.code).toBe('DUPLICATE_PROVIDER_REFERENCE')
    expect((await get(h, s.owner, `/api/outbox/${cItem.id}`)).body.item).toMatchObject({ status: 'queued', attempts: 0, externalRef: null })
    expect(h.db.prepare('SELECT status FROM tenders WHERE id = ?').get(c.tenderId)).toMatchObject({ status: 'pending' })
    expect(count(h.db, "SELECT COUNT(*) FROM tender_events WHERE tender_id = ? AND action = 'confirmed'", c.tenderId)).toBe(0)
    const manualC = await post(h, s.owner, `/api/outbox/${cItem.id}/confirm`, { externalRef: 'MANUAL-C-UNIQUE-1', note: 'Verified in the bank app' })
    expect(manualC.status).toBe(200)
    expect(manualC.body.item).toMatchObject({ status: 'confirmed', provider: 'manual', externalRef: 'MANUAL-C-UNIQUE-1' })
    expect(h.db.prepare('SELECT status, reference, provider_status FROM tenders WHERE id = ?').get(c.tenderId)).toMatchObject({ status: 'confirmed', reference: 'MANUAL-C-UNIQUE-1', provider_status: 'manual_confirmed' })

    // D: the tender-confirm API also refuses an outbox-recorded provider reference; a unique reference then works.
    const d = await upiSale(h, s.cashier, 'sys16-dup-pay-d', 'UPI-DUP-D')
    const dupTenderD = await post(h, s.cashier, `/api/tenders/${d.tenderId}/confirm`, { reference: 'DUP-PROVIDER-REF-1', note: 'Duplicate reference via tender API' })
    expect(dupTenderD.status).toBe(409)
    expect(dupTenderD.body.error.code).toBe('DUPLICATE_TENDER_REFERENCE')
    expect(h.db.prepare('SELECT status FROM tenders WHERE id = ?').get(d.tenderId)).toMatchObject({ status: 'pending' })
    const manualD = await post(h, s.cashier, `/api/tenders/${d.tenderId}/confirm`, { reference: 'MANUAL-D-UNIQUE-1', note: 'Verified in the bank app' })
    expect(manualD.status).toBe(200)
    const dItem = (await get(h, s.owner, '/api/outbox?limit=200')).body.items.find((row: { sourceId: string }) => row.sourceId === d.tenderId)
    expect((await get(h, s.owner, `/api/outbox/${dItem.id}`)).body.item).toMatchObject({ status: 'confirmed', provider: 'manual', externalRef: 'MANUAL-D-UNIQUE-1' })

    // Four payments, four confirmations, no duplicate tender events or money rows; only the original provider calls happened.
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'tender.confirmed'")).toBe(4)
    expect(count(h.db, "SELECT COUNT(*) FROM tender_events WHERE action = 'confirmed'")).toBe(4)
    expect(count(h.db, 'SELECT COUNT(*) FROM outbox')).toBe(4)
    expect(count(h.db, 'SELECT COUNT(*) FROM outbox_attempts')).toBe(2)
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(4)
    expect(count(h.db, 'SELECT COUNT(*) FROM cash_movements')).toBe(4)
    expect(count(h.db, 'SELECT COUNT(*) FROM payments')).toBe(0)
    expect(count(h.db, 'SELECT COUNT(*) FROM ledger_entries')).toBe(0)
    expect(fake.calls).toHaveLength(2)
    const shift = await get(h, s.owner, '/api/shifts/current')
    expect(shift.body.expectedCashPaise).toBe(200000 + 4 * 3400)
  })
})

describe('SYS-16 unknown legacy outbox kinds are preserved for manual review, never auto-dispatched', () => {
  it('reports the legacy row, skips it on dispatch, refuses retry/confirm and lets only the owner cancel it', async () => {
    const fake = fakeGateway()
    const h = harness({ externalGateway: fake.gateway, outboxPolicy: OUTBOX_POLICY })
    const s = await loginRoles(h, ['owner', 'cashier'])
    const storeId = firstStoreId(h.db)
    h.db
      .prepare(
        `INSERT INTO outbox (id, store_id, kind, idempotency_key, payload_json, status, attempts, max_attempts, provider, source_created_at, created_at, updated_at)
         VALUES ('legacy-unknown-1', ?, 'legacy_sync_export', 'legacy-key-1', '{"export":"old"}', 'queued', 0, 3, 'legacy', '2026-12-22T08:00:00.000Z', '2026-12-22T08:00:00.000Z', '2026-12-22T08:00:00.000Z')`,
      )
      .run(storeId)

    const caps = await get(h, s.owner, '/api/outbox/capabilities')
    expect(caps.body.summary).toMatchObject({ legacyOperations: 1, openOperations: 0 })
    const list = await get(h, s.owner, '/api/outbox')
    expect(list.body.total).toBe(1)
    const legacy = list.body.items[0]
    expect(legacy).toMatchObject({ id: 'legacy-unknown-1', kind: 'legacy_sync_export', status: 'queued', attempts: 0 })
    expect(legacy.manualFallback).toMatch(/legacy/i)
    // The known-kind filter does not accept arbitrary legacy strings.
    expect((await get(h, s.owner, '/api/outbox?kind=legacy_sync_export')).status).toBe(400)

    // Dispatch selects only the four known kinds: the legacy row is never sent to a provider.
    const dispatch = await post(h, s.owner, '/api/outbox/dispatch', {})
    expect(dispatch.status).toBe(200)
    expect(dispatch.body.summary).toMatchObject({ considered: 0, attempted: 0 })
    expect(fake.calls).toHaveLength(0)

    // Retry/confirm give a clear conflict (not a permission error); only outbox.manage may cancel it.
    expect((await post(h, s.owner, '/api/outbox/legacy-unknown-1/retry', {})).body.error.code).toBe('OUTBOX_LEGACY_KIND')
    expect((await post(h, s.owner, '/api/outbox/legacy-unknown-1/confirm', { externalRef: 'X' })).body.error.code).toBe('OUTBOX_LEGACY_KIND')
    expect((await post(h, s.cashier, '/api/outbox/legacy-unknown-1/cancel', { reason: 'x' })).status).toBe(403)
    const cancelled = await post(h, s.owner, '/api/outbox/legacy-unknown-1/cancel', { reason: 'Legacy export reviewed and cleared manually' })
    expect(cancelled.status).toBe(200)
    expect(cancelled.body.item).toMatchObject({ status: 'cancelled', lastErrorCode: 'CANCELLED_BY_OPERATOR' })
    expect((await get(h, s.owner, '/api/outbox/capabilities')).body.summary.legacyOperations).toBe(0)
    expect(count(h.db, 'SELECT COUNT(*) FROM outbox_attempts')).toBe(0)
    expect((await post(h, s.owner, '/api/outbox/dispatch', {})).body.summary.considered).toBe(0)
    expect(fake.calls).toHaveLength(0)
  })
})

describe('SYS-16 single-flight attempts: one live lease per outbox row and stale-lease recovery', () => {
  it('lets concurrent dispatch/retry make at most one provider call and recovers a stale in-flight attempt after its lease expires', async () => {
    const fake = fakeGateway()
    const h = harness({ externalGateway: fake.gateway, outboxPolicy: { baseDelayMs: 1000, maxDelayMs: 4000, timeoutMs: 500, leaseGraceMs: 5000, maxDispatchBatch: 10 } })
    const s = await loginRoles(h, ['owner', 'cashier'])
    let release: ((o: ExternalGatewayOutcome) => void) | null = null
    fake.setScript(() => new Promise<ExternalGatewayOutcome>((resolve) => { release = resolve }))

    // ---- Part 1: concurrent dispatch + retry while the first call is awaiting. ----
    const first = await upiSale(h, s.cashier, 'sys16-single-flight-1', 'UPI-SINGLE-1')
    const item = (await get(h, s.owner, '/api/outbox?limit=200')).body.items.find((row: { sourceId: string }) => row.sourceId === first.tenderId)
    expect(item).toMatchObject({ status: 'queued', attempts: 0 })

    const firstDispatch = post(h, s.owner, '/api/outbox/dispatch', {}).then((r) => r)
    await waitForCondition(() => release !== null)
    expect(fake.calls).toHaveLength(1)

    // A second dispatch while the provider call is in flight selects nothing (the row is leased).
    const secondDispatch = await post(h, s.owner, '/api/outbox/dispatch', {})
    expect(secondDispatch.status).toBe(200)
    expect(secondDispatch.body.summary).toMatchObject({ considered: 0, attempted: 0 })
    expect(fake.calls).toHaveLength(1)

    // Manual retry while in flight is refused with OUTBOX_IN_FLIGHT: no reset to queued, no second call.
    const retryInFlight = await post(h, s.owner, `/api/outbox/${item.id}/retry`, {})
    expect(retryInFlight.status).toBe(409)
    expect(retryInFlight.body.error.code).toBe('OUTBOX_IN_FLIGHT')
    const during = (await get(h, s.owner, `/api/outbox/${item.id}`)).body
    expect(during.item).toMatchObject({ status: 'pending', attempts: 1, nextAttemptAt: '2026-12-22T09:00:05.500Z' }) // claim + timeout 500 + grace 5000
    expect(during.attempts).toEqual([expect.objectContaining({ attemptNo: 1, outcome: 'in_flight', providerRef: null, finishedAt: null })])
    expect(fake.calls).toHaveLength(1)

    // Release the slow provider: exactly one attempt row and one provider call, then confirmed once.
    release!({ outcome: 'acknowledged', externalRef: 'SINGLE-FLIGHT-ACK-1', providerStatus: 'success', amountPaise: 5000, idempotencyKey: fake.calls[0].idempotencyKey })
    const firstResult = await firstDispatch
    expect(firstResult.status).toBe(200)
    expect(firstResult.body.summary).toMatchObject({ considered: 1, attempted: 1, confirmed: 1, failed: 0, late: 0 })
    expect(fake.calls).toHaveLength(1)
    const afterFirst = (await get(h, s.owner, `/api/outbox/${item.id}`)).body
    expect(afterFirst.item).toMatchObject({ status: 'confirmed', attempts: 1, externalRef: 'SINGLE-FLIGHT-ACK-1', nextAttemptAt: null })
    expect(afterFirst.attempts).toEqual([expect.objectContaining({ attemptNo: 1, outcome: 'acknowledged', providerRef: 'SINGLE-FLIGHT-ACK-1' })])
    expect(h.db.prepare('SELECT status FROM tenders WHERE id = ?').get(first.tenderId)).toMatchObject({ status: 'confirmed' })
    expect(count(h.db, "SELECT COUNT(*) FROM tender_events WHERE tender_id = ? AND action = 'confirmed'", first.tenderId)).toBe(1)
    expect(count(h.db, 'SELECT COUNT(*) FROM outbox_attempts')).toBe(1)
    expect((await post(h, s.owner, '/api/outbox/dispatch', {})).body.summary.attempted).toBe(0)
    expect(fake.calls).toHaveLength(1)

    // ---- Part 2: a crash after claim leaves an in-flight attempt whose lease later expires. ----
    release = null
    const second = await upiSale(h, s.cashier, 'sys16-stale-lease-2', 'UPI-STALE-1')
    const staleItem = (await get(h, s.owner, '/api/outbox?limit=200')).body.items.find((row: { sourceId: string }) => row.sourceId === second.tenderId)
    const crashAt = '2026-12-22T09:00:00.000Z'
    const leaseUntil = '2026-12-22T09:00:05.500Z'
    // Simulate a process crash right after the claim: pending row, attempts=1, lease set, an in_flight
    // attempt row with no final outcome (no provider call was recorded by this simulated attempt).
    h.db.prepare("UPDATE outbox SET status = 'pending', attempts = 1, last_attempt_at = ?, next_attempt_at = ?, updated_at = ? WHERE id = ?").run(crashAt, leaseUntil, crashAt, staleItem.id)
    h.db.prepare("INSERT INTO outbox_attempts (id, store_id, outbox_id, attempt_no, outcome, started_at, created_at) VALUES ('stale-attempt-1', ?, ?, 1, 'in_flight', ?, ?)").run(firstStoreId(h.db), staleItem.id, crashAt, crashAt)

    // Before the lease expires the row is not due: dispatch skips it and retry is refused, no provider call.
    const beforeDue = await post(h, s.owner, '/api/outbox/dispatch', {})
    expect(beforeDue.body.summary).toMatchObject({ considered: 0, attempted: 0 })
    expect((await post(h, s.owner, `/api/outbox/${staleItem.id}/retry`, {})).body.error.code).toBe('OUTBOX_IN_FLIGHT')
    expect(fake.calls).toHaveLength(1)

    // After the lease (timeout 500 + grace 5000) expires, dispatch recovers: the stale attempt is closed
    // as LEASE_EXPIRED, a fresh attempt number 2 is claimed and acknowledged once.
    h.setNow(new Date('2026-12-22T09:00:06.000Z'))
    fake.setScript((req): ExternalGatewayOutcome => ({ outcome: 'acknowledged', externalRef: 'STALE-LEASE-RECOVERED-1', providerStatus: 'success', amountPaise: 5000, idempotencyKey: req.idempotencyKey }))
    const recovered = await post(h, s.owner, '/api/outbox/dispatch', {})
    expect(recovered.status).toBe(200)
    expect(recovered.body.summary).toMatchObject({ considered: 1, attempted: 1, confirmed: 1, failed: 0, late: 0 })
    expect(fake.calls).toHaveLength(2)
    expect(fake.calls[1]).toMatchObject({ attempt: 2, idempotencyKey: 'payment-verify:' + second.tenderId })
    const recoveredItem = (await get(h, s.owner, `/api/outbox/${staleItem.id}`)).body
    expect(recoveredItem.item).toMatchObject({ status: 'confirmed', attempts: 2, externalRef: 'STALE-LEASE-RECOVERED-1', nextAttemptAt: null })
    expect(recoveredItem.attempts.map((attempt: { attemptNo: number; outcome: string; errorCode?: string | null }) => [attempt.attemptNo, attempt.outcome, attempt.errorCode ?? null])).toEqual([
      [1, 'error', 'LEASE_EXPIRED'],
      [2, 'acknowledged', null],
    ])
    expect(h.db.prepare('SELECT status FROM tenders WHERE id = ?').get(second.tenderId)).toMatchObject({ status: 'confirmed' })
    expect(count(h.db, "SELECT COUNT(*) FROM tender_events WHERE tender_id = ? AND action = 'confirmed'", second.tenderId)).toBe(1)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'tender.confirmed'")).toBe(2)

    // Attempt numbers were never reused, no further call happens, and the budget still matches two claims.
    expect(count(h.db, 'SELECT COUNT(*) FROM outbox_attempts')).toBe(3)
    expect((await post(h, s.owner, '/api/outbox/dispatch', {})).body.summary.attempted).toBe(0)
    expect((await post(h, s.owner, `/api/outbox/${staleItem.id}/retry`, {})).status).toBe(409)
    expect(fake.calls).toHaveLength(2)
    expect(count(h.db, 'SELECT COUNT(*) FROM outbox')).toBe(2)
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(2)
    expect(count(h.db, 'SELECT COUNT(*) FROM payments')).toBe(0)
    expect(count(h.db, 'SELECT COUNT(*) FROM ledger_entries')).toBe(0)
  })
})
