import { afterEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import * as XLSX from 'xlsx'
import { DEMO, authHeaders, login, makeHarness, type TestHarness } from '../helpers/app'
import { seedLookup } from './finance-fixtures'

vi.setConfig({ testTimeout: 120000, hookTimeout: 120000 })

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

function binaryParser(res: any, callback: (err: Error | null, body?: Buffer) => void) {
  const chunks: Buffer[] = []
  res.on('data', (chunk: Buffer) => chunks.push(chunk))
  res.on('end', () => callback(null, Buffer.concat(chunks)))
}

function setup(): TestHarness {
  const h = makeHarness()
  cleanups.push(h.close)
  return h
}

type Session = Awaited<ReturnType<typeof login>>

async function sessions(h: TestHarness, roles: Array<'owner' | 'accountant' | 'cashier' | 'pharmacist' | 'stock'> = ['owner']) {
  const out = {} as Record<'owner' | 'accountant' | 'cashier' | 'pharmacist' | 'stock', Session>
  for (const role of roles) out[role] = await login(h.app, ...(DEMO[role] as readonly [string, string]))
  return out
}

const BD = '2026-12-22'
let sequence = 0
const nextKey = (prefix: string) => `${prefix}-${++sequence}`

async function setBiz(h: TestHarness, owner: Session, businessDate: string) {
  const res = await request(h.app).put('/api/store').set(authHeaders(owner)).send({ businessDate })
  expect(res.status, JSON.stringify(res.body)).toBe(200)
}

async function createPurchase(
  h: TestHarness,
  owner: Session,
  opts: { invoiceNo: string; sku: string; batchNo: string; expiryDate: string; qtyUnits: number; ptrPaise: number; invoiceDate: string },
) {
  const ids = seedLookup(h.db)
  const gross = opts.qtyUnits * opts.ptrPaise
  const tax = Math.round((gross * 1200) / 10000)
  const created = await request(h.app)
    .post('/api/purchases')
    .set(authHeaders(owner))
    .send({
      supplierId: ids.supplier1Id,
      invoiceNo: opts.invoiceNo,
      invoiceDate: opts.invoiceDate,
      paymentMode: 'credit',
      declaredTotalPaise: gross + tax,
      lines: [{ productId: ids.productIds[opts.sku], batchNo: opts.batchNo, expiryDate: opts.expiryDate, qtyUnits: opts.qtyUnits, freeUnits: 0, unitCode: 'pack', ptrPaise: opts.ptrPaise, mrpPaise: 8000, taxRateBp: 1200 }],
    })
  expect(created.status, JSON.stringify(created.body)).toBe(200)
  expect(created.body.purchase, JSON.stringify(created.body)).toBeTruthy()
  const purchaseId = created.body.purchase.id as string
  const posted = await request(h.app).post(`/api/purchases/${purchaseId}/post`).set(authHeaders(owner)).send({ idempotencyKey: nextKey('exp-purchase-post') })
  expect(posted.status, JSON.stringify(posted.body)).toBe(200)
  return { purchaseId }
}

async function createDispatchedReturn(h: TestHarness, owner: Session, lotId: string, qtyBase: number) {
  const created = await request(h.app).post('/api/supplier-returns').set(authHeaders(owner)).send({ lotId, qtyBase, reason: 'expiry' })
  expect(created.status, JSON.stringify(created.body)).toBe(200)
  const id = created.body.id as string
  const dispatched = await request(h.app).post(`/api/supplier-returns/${id}/dispatch`).set(authHeaders(owner))
  expect(dispatched.status, JSON.stringify(dispatched.body)).toBe(200)
  return { id, returnNo: created.body.returnNo as string }
}

async function recordEvent(h: TestHarness, owner: Session, returnId: string, body: Record<string, unknown>) {
  const res = await request(h.app).post(`/api/supplier-returns/${returnId}/events`).set(authHeaders(owner)).send(body)
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return res.body
}

async function report(h: TestHarness, session: Session, query = '') {
  const prefix = query.includes('asOf=') ? '' : `asOf=${BD}${query ? '&' : ''}`
  return request(h.app).get(`/api/reports/expiry-exposure?${prefix}${query}`).set(authHeaders(session))
}

function checksByKey(data: any): Record<string, any> {
  return Object.fromEntries((data.reconciliation.checks as Array<Record<string, any>>).map((check) => [check.key, check]))
}

describe('EXP-05 expiry exposure, aging and realized recovery', () => {
  it('reconciles at-risk stock to INV-05 lots and supplier claims; mixed partial settlements, write-off, aging, window filters, trends and as-of reproducibility', async () => {
    const h = setup()
    const ids = seedLookup(h.db)
    const { owner, accountant, pharmacist } = await sessions(h, ['owner', 'accountant', 'pharmacist'])

    // Purchases & a return dispatched on 15 Nov (37 days before the 22 Dec business date) so the claim is overdue.
    await setBiz(h, owner, '2026-11-15')
    await createPurchase(h, owner, { invoiceNo: 'EXP05/PUR/A', sku: 'DEMO-PARA-500', batchNo: 'EXPA-01', expiryDate: '2027-01-10', qtyUnits: 10, ptrPaise: 6000, invoiceDate: '2026-11-15' })
    await createPurchase(h, owner, { invoiceNo: 'EXP05/PUR/B', sku: 'DEMO-VITC-500', batchNo: 'EXPB-01', expiryDate: '2027-02-15', qtyUnits: 2, ptrPaise: 5000, invoiceDate: '2026-11-15' })
    // Fresh lot ids (seedLookup was taken before the purchases).
    const freshA = (h.db.prepare("SELECT id FROM lots WHERE store_id = ? AND batch_no = 'EXPA-01'").get(ids.storeId) as { id: string }).id
    const freshB = (h.db.prepare("SELECT id FROM lots WHERE store_id = ? AND batch_no = 'EXPB-01'").get(ids.storeId) as { id: string }).id
    expect(freshB).toBeTruthy()
    const returned = await createDispatchedReturn(h, owner, freshA, 20)

    // Back on the 22 Dec business date. Replacement receipt (new lot, far expiry) arrives later.
    await setBiz(h, owner, BD)
    const replacementPurchase = await createPurchase(h, owner, { invoiceNo: 'EXP05/PUR/REPL', sku: 'DEMO-PARA-500', batchNo: 'REPL-01', expiryDate: '2027-06-30', qtyUnits: 1, ptrPaise: 6000, invoiceDate: BD })
    const replacementLot = (h.db.prepare("SELECT id FROM lots WHERE store_id = ? AND batch_no = 'REPL-01'").get(ids.storeId) as { id: string }).id

    // --- before any claim events: expected 12000, fully unresolved and 37 days old → overdue.
    let res = await report(h, owner, `supplierId=${ids.supplier1Id}&productId=${ids.productIds['DEMO-PARA-500']}&window=90`)
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    let data = res.body
    expect(data.asOf).toBe(BD)
    expect(data.totals.lotCount).toBe(2) // seeded DP500-A (68 days) + EXPA-01 (19 days); DP500-B/C are >90 days
    expect(data.totals.atRiskStockValuePaise).toBe(60216) // 216 seed DP500-A + 60000 EXPA-01 (48000 saleable + 12000 returned claim state)
    expect(data.totals.saleableValuePaise).toBe(48216)
    expect(data.totals.claimStateValuePaise).toBe(12000)
    expect(data.totals.quarantinedValuePaise).toBe(0)
    expect(data.totals.expiredValuePaise).toBe(0)
    expect(data.totals.returnWindowOpenValuePaise).toBe(216) // DP500-A still inside its 45-day window
    expect(data.totals.deadlinePassedValuePaise).toBe(60000)
    expect(data.totals.openTaskCount).toBe(0)
    expect(data.totals.unassignedValuePaise).toBe(60216)
    const lotRow = (data.lots as Array<Record<string, any>>).find((lot) => lot.batchNo === 'EXPA-01')!
    expect(lotRow).toMatchObject({ daysToExpiry: 19, bucket: '<=30', returnEligible: false, deadlinePassed: true, atRiskStockValuePaise: 60000, claimStateValuePaise: 12000, saleableValuePaise: 48000 })
    expect(lotRow.states).toMatchObject({ saleable: 80, returned: 20, quarantined: 0 })
    expect(lotRow.returnDeadline).toBe('2026-11-26')
    expect(data.recovery).toMatchObject({ claimCount: 1, overdueClaimCount: 1, expectedValuePaise: 12000, acceptedValuePaise: 0, rejectedValuePaise: 0, pendingValuePaise: 12000, claimableValuePaise: 12000, realizedRecoveryPaise: 0, unrealizedRecoveryPaise: 12000, overdueUnrealizedPaise: 12000, unrecoverableValuePaise: 0, recoveryRateBp: 0 })
    expect(data.claims[0]).toMatchObject({ returnId: returned.id, claimAgeDays: 37, overdue: true, agingBucket: 'overdue_1_30', expectedValuePaise: 12000 })
    expect(data.claimAging.find((row: any) => row.key === 'overdue_1_30')).toMatchObject({ claimCount: 1, expectedValuePaise: 12000, unrealizedRecoveryPaise: 12000 })
    expect(data.alerts.overdueClaims).toMatchObject({ count: 1, valuePaise: 12000 })
    expect(data.reconciliation.reconciles).toBe(true)
    let checks = checksByKey(data)
    for (const [key, check] of Object.entries(checks)) expect(check.reconciles, key).toBe(true)
    expect(checks.saleableState.reportValuePaise).toBe((data.reconciliation.inventoryReport as any).saleableValuePaise)
    expect(checks.ledgerCreditNotes.reportValuePaise).toBe(0)
    // Claim not overdue at a 40-day threshold (age 37).
    const relaxed = await report(h, owner, `supplierId=${ids.supplier1Id}&productId=${ids.productIds['DEMO-PARA-500']}&overdueAfterDays=40`)
    expect(relaxed.body.recovery).toMatchObject({ overdueClaimCount: 0, overdueUnrealizedPaise: 0 })
    expect(relaxed.body.claims[0]).toMatchObject({ claimAgeDays: 37, overdue: false, agingBucket: 'current' })

    // --- mixed partial settlement: accept 10 of 20, reject 10. Claimable 6000; rejected 6000; unrealized 6000.
    await recordEvent(h, owner, returned.id, { type: 'accepted', qtyBase: 10, note: '10 units accepted' })
    await recordEvent(h, owner, returned.id, { type: 'rejected', qtyBase: 10, note: '10 units rejected — damaged' })
    data = (await report(h, owner, `supplierId=${ids.supplier1Id}&productId=${ids.productIds['DEMO-PARA-500']}`)).body
    expect(data.recovery).toMatchObject({ acceptedValuePaise: 6000, rejectedValuePaise: 6000, pendingValuePaise: 0, claimableValuePaise: 6000, realizedRecoveryPaise: 0, unrealizedRecoveryPaise: 6000, overdueUnrealizedPaise: 6000, unrecoverableValuePaise: 6000, recoveryRateBp: 0 })
    expect(data.claims[0]).toMatchObject({ acceptedQty: 10, rejectedQty: 10, pendingQty: 0, status: 'partially_settled', overdue: true, agingBucket: 'overdue_1_30' })
    expect(data.alerts.overdueClaims).toMatchObject({ count: 1, valuePaise: 6000 })
    expect(data.recovery.identity).toMatchObject({ differencePaise: 0, reconciles: true })

    // --- partial credit note 4000: realized credit recovery, 2000 still unresolved.
    await recordEvent(h, owner, returned.id, { type: 'credit_note', amountPaise: 4000, reference: 'CN-EXP05-1', note: 'Partial credit note' })
    data = (await report(h, owner, `supplierId=${ids.supplier1Id}&productId=${ids.productIds['DEMO-PARA-500']}`)).body
    expect(data.recovery).toMatchObject({ creditedPaise: 4000, realizedRecoveryPaise: 4000, unrealizedRecoveryPaise: 2000, overdueUnrealizedPaise: 2000, unrecoverableValuePaise: 6000, recoveryRateBp: 6667, approvedRecoveryRateBp: 6667 })
    expect(data.recovery.identity).toMatchObject({ expectedValuePaise: 12000, realizedRecoveryPaise: 4000, unrealizedRecoveryPaise: 2000, unrecoverableValuePaise: 6000, overSettlementValuePaise: 0, differencePaise: 0, reconciles: true })
    expect(data.claims[0].overSettlementPaise).toBe(0)
    checks = checksByKey(data)
    expect(checks.ledgerCreditNotes).toMatchObject({ reportValuePaise: 4000, sourceValuePaise: 4000, reconciles: true })
    // Stock is unchanged by a credit note: returned units remain in claim state; no recovered inventory is double-counted.
    expect(data.totals.atRiskStockValuePaise).toBe(60216)
    expect(data.totals.claimStateValuePaise).toBe(12000)

    // --- replacement of 3 base units (value 1800): realized now 5800, unresolved 200.
    await recordEvent(h, owner, returned.id, { type: 'replacement', qtyBase: 3, purchaseId: replacementPurchase.purchaseId, reference: 'REPL-EXP05-1', note: '3 replacement strips received' })
    data = (await report(h, owner, `supplierId=${ids.supplier1Id}&productId=${ids.productIds['DEMO-PARA-500']}`)).body
    expect(data.recovery).toMatchObject({ creditedPaise: 4000, replacementQty: 3, replacementValuePaise: 1800, realizedRecoveryPaise: 5800, unrealizedRecoveryPaise: 200, overdueUnrealizedPaise: 200, unrecoverableValuePaise: 6000, recoveryRateBp: 9667, approvedRecoveryRateBp: 9667 })
    expect(data.recovery.identity).toMatchObject({ differencePaise: 0, reconciles: true })
    expect(data.claims[0]).toMatchObject({ status: 'partially_settled', replacementQty: 3, realizedRecoveryPaise: 5800, unrealizedRecoveryPaise: 200 })
    // Replacement lot has a far expiry (>90 days) → excluded from the default window; the original EXPA-01 is unchanged
    // in claim state (20 returned) and the replacement stock is a separate new lot, counted only once when in window.
    expect(data.lots.some((lot: any) => lot.lotId === replacementLot)).toBe(false)
    const withAll = (await report(h, owner, `supplierId=${ids.supplier1Id}&productId=${ids.productIds['DEMO-PARA-500']}&window=all`)).body
    const replRow = withAll.lots.find((lot: any) => lot.lotId === replacementLot)
    expect(replRow).toMatchObject({ saleableValuePaise: 6000, atRiskStockValuePaise: 6000, states: expect.objectContaining({ saleable: 10, returned: 0 }) })
    // Counted once: the 6000 replacement lot is added once to at-risk value and the 1800 realized replacement is a flow metric, not added to stock.
    expect(withAll.totals.atRiskStockValuePaise).toBe(data.totals.atRiskStockValuePaise + 6000 + 190)
    expect(withAll.recovery.realizedRecoveryPaise).toBe(5800)

    // --- write off the last 200: unresolved 0, no overdue claim; unrecoverable 6200; identity still balances.
    await recordEvent(h, owner, returned.id, { type: 'write_off', amountPaise: 200, reference: 'WO-EXP05-1', note: 'Final 200 written off' })
    data = (await report(h, owner, `supplierId=${ids.supplier1Id}&productId=${ids.productIds['DEMO-PARA-500']}`)).body
    expect(data.recovery).toMatchObject({ writtenOffPaise: 200, realizedRecoveryPaise: 5800, unrealizedRecoveryPaise: 0, overdueUnrealizedPaise: 0, unrecoverableValuePaise: 6200, recoveryRateBp: 9667 })
    expect(data.recovery.identity).toMatchObject({ differencePaise: 0, reconciles: true })
    expect(data.alerts.overdueClaims).toEqual({ count: 0, valuePaise: 0 })
    expect(data.claims[0]).toMatchObject({ status: 'partially_settled', overdue: false, claimAgeDays: 37 }) // existing supplier-return status semantics: rejected qty keeps it partially_settled

    // --- as-of reproducibility: at 10 Dec the 22 Dec events are excluded but the 15 Nov dispatch is included.
    const dec10 = (await report(h, owner, 'asOf=2026-12-10&supplierId=' + ids.supplier1Id + '&productId=' + ids.productIds['DEMO-PARA-500'])).body
    expect(dec10.asOf).toBe('2026-12-10')
    expect(dec10.recovery).toMatchObject({ expectedValuePaise: 12000, acceptedValuePaise: 0, realizedRecoveryPaise: 0, unrealizedRecoveryPaise: 12000, overdueUnrealizedPaise: 0, recoveryRateBp: 0 })
    expect(dec10.claims[0]).toMatchObject({ claimAgeDays: 25, overdue: false, agingBucket: 'current', eventCount: 0, status: 'dispatched' })
    expect(dec10.totals.atRiskStockValuePaise).toBe(60000) // seed opening stock is dated 22 Dec; only the 15 Nov purchases exist at 10 Dec
    expect(dec10.lots.map((lot: any) => lot.batchNo)).toEqual(['EXPA-01'])
    expect(dec10.lots.some((lot: any) => lot.lotId === replacementLot)).toBe(false)
    expect(dec10.reconciliation.reconciles).toBe(true)
    // Same date twice → identical figures (generatedAt aside).
    const dec10Again = (await report(h, owner, 'asOf=2026-12-10&supplierId=' + ids.supplier1Id + '&productId=' + ids.productIds['DEMO-PARA-500'])).body
    expect({ ...dec10Again, generatedAt: '' }).toEqual({ ...dec10, generatedAt: '' })

    // --- window / expiry bucket filters.
    const narrow = (await report(h, owner, `supplierId=${ids.supplier1Id}&productId=${ids.productIds['DEMO-PARA-500']}&window=30`)).body
    expect(narrow.totals.lotCount).toBe(1)
    expect(narrow.totals.atRiskStockValuePaise).toBe(60000)
    expect(narrow.lots[0].batchNo).toBe('EXPA-01')
    const bucket60 = (await report(h, owner, `supplierId=${ids.supplier1Id}&productId=${ids.productIds['DEMO-PARA-500']}&window=60`)).body
    expect(bucket60.lots.map((lot: any) => lot.batchNo)).toEqual(['EXPA-01']) // DP500-A is 68 days out
    const bucket90 = (await report(h, owner, `supplierId=${ids.supplier1Id}&productId=${ids.productIds['DEMO-PARA-500']}&window=90`)).body
    expect(bucket90.lots.map((lot: any) => lot.batchNo).sort()).toEqual(['DP500-A', 'EXPA-01'])
    const bucketFiltered = (await report(h, owner, `supplierId=${ids.supplier1Id}&productId=${ids.productIds['DEMO-PARA-500']}&window=all&expiryBucket=>90`)).body
    expect(bucketFiltered.lots.every((lot: any) => lot.bucket === '>90')).toBe(true)
    expect(bucketFiltered.lots.map((lot: any) => lot.batchNo).sort()).toEqual(['DP500-B', 'REPL-01'])

    // --- trends: 8 weekly snapshots ending at asOf; the 15 Dec point predates the 22 Dec events.
    expect(data.trends).toHaveLength(8)
    expect(data.trends.at(-1).date).toBe(BD)
    expect(data.trends.at(-1).atRiskStockValuePaise).toBe(data.totals.atRiskStockValuePaise)
    expect(data.trends.at(-1).claimUnrealizedRecoveryPaise).toBe(0)
    const dec15 = data.trends.find((point: any) => point.date === '2026-12-15')
    expect(dec15).toMatchObject({ claimExpectedValuePaise: 12000, claimRealizedRecoveryPaise: 0, claimUnrealizedRecoveryPaise: 12000, overdueUnrealizedPaise: 0 })

    // --- global (unfiltered) reconciliation to inventory, claims, ledger and identity.
    const global = (await report(h, owner, 'window=all')).body
    expect(global.reconciliation.reconciles).toBe(true)
    const globalChecks = checksByKey(global)
    for (const [key, check] of Object.entries(globalChecks)) expect(check.reconciles, key).toBe(true)
    expect(globalChecks.inventoryTotal.reportValuePaise).toBe(global.reconciliation.inventoryReport.costValuePaise)
    expect(globalChecks.atRiskPlusDisposed.reportValuePaise).toBe(global.totals.atRiskStockValuePaise + global.totals.disposedValuePaise)
    expect(global.totals.atRiskStockValuePaise + global.totals.disposedValuePaise).toBe(global.totals.totalCostValuePaise)
    expect(globalChecks.ledgerCreditNotes).toMatchObject({ reportValuePaise: 4000, sourceValuePaise: 4000, reconciles: true })

    // --- assignments & owner dimension: lot-level task, then claim-specific override.
    const taskLot = await request(h.app).post('/api/expiry/followups').set(authHeaders(owner)).send({ lotId: freshA, assigneeUserId: ids.stockClerkId, dueDate: BD, note: 'Chase supplier credit' })
    expect(taskLot.status, JSON.stringify(taskLot.body)).toBe(200)
    expect(taskLot.body).toMatchObject({ lotId: freshA, supplierReturnId: null, assigneeUserId: ids.stockClerkId, status: 'open', overdue: false })
    data = (await report(h, owner, `supplierId=${ids.supplier1Id}&productId=${ids.productIds['DEMO-PARA-500']}`)).body
    expect(data.lots.find((lot: any) => lot.lotId === freshA)).toMatchObject({ ownerUserId: ids.stockClerkId, ownerName: 'Demo Stock Clerk', openTaskCount: 1 })
    expect(data.claims[0]).toMatchObject({ ownerUserId: ids.stockClerkId, ownerName: 'Demo Stock Clerk' }) // fallback to the lot task
    expect(data.byOwner.find((row: any) => row.key === ids.stockClerkId)).toMatchObject({ lotCount: 1, atRiskStockValuePaise: 60000, claimUnrealizedRecoveryPaise: 0 })
    const ownerFiltered = (await report(h, owner, `supplierId=${ids.supplier1Id}&productId=${ids.productIds['DEMO-PARA-500']}&ownerId=${ids.stockClerkId}`)).body
    expect(ownerFiltered.totals.lotCount).toBe(1)
    expect(ownerFiltered.claims).toHaveLength(1)
    const unassignedFiltered = (await report(h, owner, `supplierId=${ids.supplier1Id}&productId=${ids.productIds['DEMO-PARA-500']}&ownerId=unassigned`)).body
    expect(unassignedFiltered.lots.map((lot: any) => lot.batchNo)).toEqual(['DP500-A'])

    const taskClaim = await request(h.app).post('/api/expiry/followups').set(authHeaders(owner)).send({ lotId: freshA, supplierReturnId: returned.id, assigneeUserId: ids.pharmacistId, dueDate: '2026-12-30', note: 'Recover final 200' })
    expect(taskClaim.status, JSON.stringify(taskClaim.body)).toBe(200)
    data = (await report(h, owner, `supplierId=${ids.supplier1Id}&productId=${ids.productIds['DEMO-PARA-500']}`)).body
    expect(data.lots.find((lot: any) => lot.lotId === freshA)).toMatchObject({ ownerUserId: ids.stockClerkId }) // lot owner unchanged
    expect(data.claims[0]).toMatchObject({ ownerUserId: ids.pharmacistId, ownerName: 'Demo Pharmacist', openTaskCount: 2 })
    expect(data.byOwner.find((row: any) => row.key === ids.pharmacistId)).toMatchObject({ claimCount: 1, claimUnrealizedRecoveryPaise: 0, overdueUnrealizedPaise: 0 })
    // Task list and lifecycle (complete → owner falls back to the lot task for the claim; reopen → claim task owner again).
    await request(h.app).patch(`/api/expiry/followups/${taskClaim.body.id}`).set(authHeaders(owner)).send({ status: 'done', note: 'Claim closed' }).expect(200)
    data = (await report(h, owner, `supplierId=${ids.supplier1Id}&productId=${ids.productIds['DEMO-PARA-500']}`)).body
    expect(data.claims[0]).toMatchObject({ ownerUserId: ids.stockClerkId })
    await request(h.app).patch(`/api/expiry/followups/${taskClaim.body.id}`).set(authHeaders(owner)).send({ status: 'open' }).expect(200)
    // Claim document drill-down: events, ledger credit entry, dispatch movement and slip URL.
    const claimDetail = await request(h.app).get(`/api/reports/expiry-exposure/claims/${returned.id}?asOf=${BD}`).set(authHeaders(owner))
    expect(claimDetail.status, JSON.stringify(claimDetail.body)).toBe(200)
    expect(claimDetail.body.claim).toMatchObject({ returnId: returned.id, expectedValuePaise: 12000, creditedPaise: 4000, realizedRecoveryPaise: 5800, unrealizedRecoveryPaise: 0 })
    expect(claimDetail.body.events.map((event: any) => event.type)).toEqual(['accepted', 'rejected', 'credit_note', 'replacement', 'write_off'])
    expect(claimDetail.body.ledgerEntries.some((entry: any) => entry.entryType === 'credit_note' && entry.amountPaise === -4000)).toBe(true)
    expect(claimDetail.body.dispatchMovement).toMatchObject({ type: 'supplier_return_dispatch', state: 'returned', qtyDelta: 20, businessDate: '2026-11-15' })
    expect(claimDetail.body.slipUrl).toBe(`/api/supplier-returns/${returned.id}/slip?format=html`)
    const historicClaim = await request(h.app).get(`/api/reports/expiry-exposure/claims/${returned.id}?asOf=2026-12-10`).set(authHeaders(owner))
    expect(historicClaim.status).toBe(200)
    expect(historicClaim.body.events).toEqual([])
    expect(historicClaim.body.claim).toMatchObject({ expectedValuePaise: 12000, realizedRecoveryPaise: 0, unrealizedRecoveryPaise: 12000, claimAgeDays: 25 })
    // Lot drill-down: movements, supplier return and follow-up tasks.
    const lotDetail = await request(h.app).get(`/api/reports/expiry-exposure/lots/${freshA}?asOf=${BD}`).set(authHeaders(owner))
    expect(lotDetail.status, JSON.stringify(lotDetail.body)).toBe(200)
    expect(lotDetail.body.lot).toMatchObject({ lotId: freshA, atRiskStockValuePaise: 60000 })
    expect(lotDetail.body.movements.length).toBeGreaterThanOrEqual(3)
    expect(lotDetail.body.supplierReturns).toEqual(expect.arrayContaining([expect.objectContaining({ id: returned.id, returnNo: returned.returnNo })]))
    expect(lotDetail.body.followups).toHaveLength(2)

    // --- RBAC: report read for report.inventory roles; cashier 403; only expiry.manage can assign.
    const cashier = (await sessions(h, ['cashier'])).cashier
    expect((await report(h, cashier)).status).toBe(403)
    expect((await request(h.app).get('/api/reports/expiry-exposure/claims/' + returned.id).set(authHeaders(cashier))).status).toBe(403)
    expect((await request(h.app).post('/api/expiry/followups').set(authHeaders(cashier)).send({ lotId: freshA, assigneeUserId: ids.ownerId })).status).toBe(403)
    expect((await request(h.app).post('/api/expiry/followups').set(authHeaders(accountant)).send({ lotId: freshA, assigneeUserId: ids.ownerId })).status).toBe(403)
    expect((await report(h, accountant)).status).toBe(200)
    expect((await report(h, pharmacist, 'window=all')).status).toBe(200)
    // Invalid inputs.
    expect((await report(h, owner, 'window=7')).status).toBe(400)
    expect((await report(h, owner, 'overdueAfterDays=-1')).status).toBe(400)
    expect((await report(h, owner, 'format=xml')).status).toBe(400)
    expect((await report(h, owner, 'view=bogus')).status).toBe(400)
    expect((await report(h, owner, 'asOf=2026-02-30')).status).toBe(400)
    expect((await request(h.app).post('/api/expiry/followups').set(authHeaders(owner)).send({ lotId: freshA, assigneeUserId: 'no-such-user' })).status).toBe(400)
    expect((await request(h.app).post('/api/expiry/followups').set(authHeaders(owner)).send({ lotId: freshA, supplierReturnId: returned.id, assigneeUserId: ids.ownerId, dueDate: 'not-a-date' })).status).toBe(400)

    // --- exports: lot CSV with TOTAL, claim CSV with TOTAL, multi-sheet XLSX, audit events.
    const csvLots = await request(h.app).get(`/api/reports/expiry-exposure?asOf=${BD}&format=csv&supplierId=${ids.supplier1Id}&productId=${ids.productIds['DEMO-PARA-500']}`).set(authHeaders(owner))
    expect(csvLots.status, JSON.stringify(csvLots.body)).toBe(200)
    expect(csvLots.headers['content-type']).toContain('text/csv')
    expect(csvLots.headers['content-disposition']).toContain(`expiry-exposure-lots-${BD}.csv`)
    expect(Number(csvLots.headers['x-report-row-count'])).toBe(2)
    const lotLines = csvLots.text.trim().split('\n')
    expect(lotLines[0]).toContain('lotId,productId,skuCode,productName,batchNo,expiryDate,daysToExpiry,bucket')
    expect(lotLines.some((line) => line.startsWith('TOTAL,'))).toBe(true)
    expect(csvLots.text).toContain('EXPA-01')
    expect(lotLines.at(-1)).toContain(',60216,') // TOTAL atRiskStockValuePaise
    const csvClaims = await request(h.app).get(`/api/reports/expiry-exposure?asOf=${BD}&format=csv&view=claims&supplierId=${ids.supplier1Id}`).set(authHeaders(accountant))
    expect(csvClaims.status).toBe(200)
    expect(csvClaims.headers['content-disposition']).toContain(`expiry-exposure-claims-${BD}.csv`)
    expect(csvClaims.text.split('\n')[0]).toContain('returnId,returnNo,supplierId,supplierName,lotId')
    expect(csvClaims.text).toContain('TOTAL')
    expect(csvClaims.text).toContain(returned.returnNo)
    const xlsxRes = await request(h.app)
      .get(`/api/reports/expiry-exposure?asOf=${BD}&format=xlsx&window=all`)
      .set(authHeaders(owner))
      .buffer(true)
      .parse(binaryParser as any)
    expect(xlsxRes.status, JSON.stringify(xlsxRes.body)).toBe(200)
    expect(xlsxRes.headers['content-type']).toContain('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    const workbook = XLSX.read(xlsxRes.body as Buffer, { type: 'buffer' })
    expect(workbook.SheetNames).toEqual(expect.arrayContaining(['About', 'Definitions', 'Summary', 'ExposureByLot', 'Claims', 'Aging', 'Groupings', 'Reconciliation', 'Trends', 'Alerts']))
    const exportedLots = XLSX.utils.sheet_to_json<any>(workbook.Sheets.ExposureByLot)
    expect(exportedLots.some((row) => row.batchNo === 'EXPA-01')).toBe(true)
    const definitionRows = XLSX.utils.sheet_to_json<any>(workbook.Sheets.Definitions)
    expect(definitionRows.some((row) => row.metric === 'atRiskStockValuePaise')).toBe(true)
    const reconciliationRows = XLSX.utils.sheet_to_json<any>(workbook.Sheets.Reconciliation)
    expect(reconciliationRows.every((row) => row.reconciles === true || row.reconciles === 'true' || row.reconciles === 1)).toBe(true)
    expect(csvLots.text).not.toContain('undefined')
    expect((await request(h.app).get('/api/reports/expiry-exposure?format=csv').set(authHeaders(cashier))).status).toBe(403)

    const auditActions = h.db.prepare("SELECT entity_type, entity_id, metadata_json FROM audit_events WHERE action = 'report.exported' AND entity_id LIKE 'expiry-exposure:%'").all() as Array<{ entity_type: string; entity_id: string; metadata_json: string }>
    expect(auditActions.length).toBeGreaterThanOrEqual(3)
    expect(auditActions.some((row) => row.entity_id.includes('xlsx'))).toBe(true)
    const followupAudit = h.db.prepare("SELECT action FROM audit_events WHERE entity_type = 'expiry_followup' ORDER BY rowid").all() as Array<{ action: string }>
    expect(followupAudit.map((row) => row.action)).toEqual(expect.arrayContaining(['expiry.followup.created', 'expiry.followup.completed', 'expiry.followup.reopened']))
    // The operator audit report exposes the new actions.
    const auditReport = await request(h.app).get(`/api/reports/audit?from=${BD}&to=${BD}&action=expiry.followup.created`).set(authHeaders(owner))
    expect(auditReport.status).toBe(200)
    expect(auditReport.body.actionValues).toEqual(expect.arrayContaining(['expiry.followup.created', 'expiry.followup.completed', 'expiry.followup.reopened', 'expiry.followup.updated', 'expiry.followup.cancelled']))
    expect(auditReport.body.total).toBeGreaterThanOrEqual(1)
    // follow-up list filters.
    const tasks = await request(h.app).get(`/api/expiry/followups?lotId=${freshA}`).set(authHeaders(owner))
    expect(tasks.status).toBe(200)
    expect(tasks.body.total).toBe(2)
    expect(tasks.body.openCount).toBe(2)
  })

  it('follow-up tasks: assignment lifecycle, owner grouping, overdue-task and unassigned alerts, RBAC, audit, and future asOf expiry alerts', async () => {
    const h = setup()
    const ids = seedLookup(h.db)
    const { owner, pharmacist, stock, cashier, accountant } = await sessions(h, ['owner', 'pharmacist', 'stock', 'cashier', 'accountant'])
    const expLot = ids.lotIds['EXP-30']

    // Assignees are active staff who can act on expiry follow-ups (expiry.manage): owner, pharmacist, stock clerk.
    // Cashier and accountant are not assignable even though they can read the report/tasks.
    let baseline = (await report(h, owner)).body
    const assigneeIds = (baseline.assignees as Array<{ id: string }>).map((user) => user.id)
    expect(assigneeIds).toEqual(expect.arrayContaining([ids.ownerId, ids.pharmacistId, ids.stockClerkId]))
    expect(assigneeIds).not.toContain(ids.cashierId)
    expect(assigneeIds).not.toContain(ids.accountantId)
    const badCashierAssignee = await request(h.app).post('/api/expiry/followups').set(authHeaders(owner)).send({ lotId: expLot, assigneeUserId: ids.cashierId })
    expect(badCashierAssignee.status).toBe(400)
    expect(badCashierAssignee.body.error.code).toBe('INVALID_ASSIGNEE')
    const badAccountantAssignee = await request(h.app).post('/api/expiry/followups').set(authHeaders(owner)).send({ lotId: expLot, assigneeUserId: ids.accountantId })
    expect(badAccountantAssignee.status).toBe(400)
    expect(badAccountantAssignee.body.error.code).toBe('INVALID_ASSIGNEE')

    // Baseline: no tasks, no expired stock at the 22 Dec business date.
    let data = (await report(h, owner)).body
    expect(data.alerts.openTasks.count).toBe(0)
    expect(data.alerts.overdueTasks.count).toBe(0)
    expect(data.alerts.overdueClaims.count).toBe(0)
    expect(data.alerts.expiredStock.count).toBe(0)
    expect(data.alerts.expiringSoon.count).toBe(1) // DEMO-EXPIRING-30 (30 days)
    expect(data.lots.find((lot: any) => lot.lotId === expLot)).toMatchObject({ bucket: '<=30', daysToExpiry: 30, deadlinePassed: true, ownerName: 'Unassigned' })
    expect((data.deadlineBuckets as Array<Record<string, any>>).find((row) => row.key === 'passed')!.atRiskStockValuePaise).toBeGreaterThan(0)
    expect((data.deadlineBuckets as Array<Record<string, any>>).find((row) => row.key === 'open')!.atRiskStockValuePaise).toBeGreaterThan(0)

    // Owner assigns the expiring lot to the stock clerk with a due date before asOf → overdue task + owner dimension.
    const created = await request(h.app).post('/api/expiry/followups').set(authHeaders(owner)).send({ lotId: expLot, assigneeUserId: ids.stockClerkId, dueDate: '2026-12-20', note: 'Resolve short-expiry batch' })
    expect(created.status, JSON.stringify(created.body)).toBe(200)
    expect(created.body).toMatchObject({ lotId: expLot, assigneeUserId: ids.stockClerkId, assigneeName: 'Demo Stock Clerk', status: 'open', dueDate: '2026-12-20', overdue: true })
    expect(created.body.title).toContain('Demo Short Expiry 30')
    // Workflow history is retained at DB level: a direct DELETE is rejected; the row remains until completed/cancelled.
    expect(() => h.db.prepare('DELETE FROM expiry_followup_tasks WHERE id = ?').run(created.body.id)).toThrow(/history is retained/i)
    expect((h.db.prepare('SELECT status FROM expiry_followup_tasks WHERE id = ?').get(created.body.id) as { status: string }).status).toBe('open')
    data = (await report(h, owner, `productId=${ids.productIds['DEMO-EXPIRING-30']}`)).body
    expect(data.lots[0]).toMatchObject({ lotId: expLot, ownerUserId: ids.stockClerkId, ownerName: 'Demo Stock Clerk', openTaskCount: 1 })
    expect(data.byOwner.find((row: any) => row.key === ids.stockClerkId)).toMatchObject({ lotCount: 1, atRiskStockValuePaise: 38, openTasks: 1, overdueTasks: 1 })
    expect(data.alerts.overdueTasks.count).toBe(1)
    expect(data.alerts.unassigned.count).toBe(0) // filtered to the assigned lot
    expect(data.alerts.items.map((item: any) => item.kind)).toEqual(expect.arrayContaining(['overdue_tasks', 'return_deadline_passed']))

    // Stock clerk can create a task on the same lot for the pharmacist (expiry.manage); it becomes the latest lot owner.
    const second = await request(h.app).post('/api/expiry/followups').set(authHeaders(stock)).send({ lotId: expLot, assigneeUserId: ids.pharmacistId, dueDate: '2026-12-30', note: 'Pharmacist review' })
    expect(second.status, JSON.stringify(second.body)).toBe(200)
    data = (await report(h, owner, `productId=${ids.productIds['DEMO-EXPIRING-30']}`)).body
    expect(data.lots[0]).toMatchObject({ ownerUserId: ids.pharmacistId, openTaskCount: 2 })
    expect(data.byOwner.find((row: any) => row.key === ids.stockClerkId)).toMatchObject({ lotCount: 0, openTasks: 1, overdueTasks: 1 })
    expect(data.byOwner.find((row: any) => row.key === ids.pharmacistId)).toMatchObject({ lotCount: 1, atRiskStockValuePaise: 38, openTasks: 1, overdueTasks: 0 })

    // Reassign and due-date update; the earlier task remains open until completed. Audit captures the update.
    const reassigned = await request(h.app).patch(`/api/expiry/followups/${second.body.id}`).set(authHeaders(owner)).send({ assigneeUserId: ids.ownerId, dueDate: null, note: 'Owner takes over' })
    expect(reassigned.status, JSON.stringify(reassigned.body)).toBe(200)
    expect(reassigned.body).toMatchObject({ assigneeUserId: ids.ownerId, dueDate: null, overdue: false, note: 'Owner takes over' })
    data = (await report(h, owner, `productId=${ids.productIds['DEMO-EXPIRING-30']}`)).body
    expect(data.lots[0]).toMatchObject({ ownerUserId: ids.ownerId, ownerName: 'Demo Owner' })

    // Complete the overdue stock-clerk task and the owner task → lot becomes unassigned, no open tasks.
    await request(h.app).patch(`/api/expiry/followups/${created.body.id}`).set(authHeaders(stock)).send({ status: 'done', note: 'Checked separately' }).expect(200)
    await request(h.app).patch(`/api/expiry/followups/${second.body.id}`).set(authHeaders(owner)).send({ status: 'done' }).expect(200)
    data = (await report(h, owner, `productId=${ids.productIds['DEMO-EXPIRING-30']}`)).body
    expect(data.lots[0]).toMatchObject({ ownerUserId: null, ownerName: 'Unassigned', openTaskCount: 0 })
    expect(data.alerts.openTasks.count).toBe(0)
    expect(data.alerts.overdueTasks.count).toBe(0)
    expect(data.alerts.unassigned).toMatchObject({ count: 1, valuePaise: 38 })

    // Invalid transition done → cancelled; reopening is allowed and restores the overdue owner state.
    const bad = await request(h.app).patch(`/api/expiry/followups/${created.body.id}`).set(authHeaders(owner)).send({ status: 'cancelled' })
    expect(bad.status).toBe(409)
    expect(bad.body.error.code).toBe('INVALID_STATUS_TRANSITION')
    const reopened = await request(h.app).patch(`/api/expiry/followups/${created.body.id}`).set(authHeaders(owner)).send({ status: 'open' })
    expect(reopened.status, JSON.stringify(reopened.body)).toBe(200)
    expect(reopened.body).toMatchObject({ status: 'open', overdue: true, closedAt: null })
    data = (await report(h, owner, `productId=${ids.productIds['DEMO-EXPIRING-30']}`)).body
    expect(data.lots[0]).toMatchObject({ ownerUserId: ids.stockClerkId })
    expect(data.alerts.overdueTasks.count).toBe(1)
    // Cancel → open lifecycle on the owner task (cancelled closes the task but history remains).
    await request(h.app).patch(`/api/expiry/followups/${second.body.id}`).set(authHeaders(owner)).send({ status: 'open' }).expect(200)
    await request(h.app).patch(`/api/expiry/followups/${second.body.id}`).set(authHeaders(owner)).send({ status: 'cancelled', note: 'Duplicate task' }).expect(200)
    const taskList = await request(h.app).get(`/api/expiry/followups?lotId=${expLot}`).set(authHeaders(owner))
    expect(taskList.status).toBe(200)
    expect(taskList.body.total).toBe(2)
    expect(taskList.body.items.map((task: any) => task.status).sort()).toEqual(['cancelled', 'open'])
    expect(taskList.body.openCount).toBe(1)
    expect(taskList.body.overdueCount).toBe(1)
    expect((await request(h.app).get(`/api/expiry/followups?status=bogus`).set(authHeaders(owner))).status).toBe(400)
    // Cashier can view tasks (expiry.read) but cannot assign; non-manage roles cannot POST; report stays 403 for cashier.
    expect((await request(h.app).get(`/api/expiry/followups?lotId=${expLot}`).set(authHeaders(cashier))).status).toBe(200)
    expect((await request(h.app).post('/api/expiry/followups').set(authHeaders(cashier)).send({ lotId: expLot, assigneeUserId: ids.ownerId })).status).toBe(403)
    expect((await request(h.app).post('/api/expiry/followups').set(authHeaders(accountant)).send({ lotId: expLot, assigneeUserId: ids.ownerId })).status).toBe(403)
    expect((await request(h.app).patch(`/api/expiry/followups/${created.body.id}`).set(authHeaders(accountant)).send({ status: 'done' })).status).toBe(403)
    expect((await report(h, cashier)).status).toBe(403)

    // Future asOf: stock and claim snapshots roll forward; expired lots and alerts appear and still reconcile to INV-05.
    const future = (await report(h, owner, 'asOf=2027-02-01')).body
    expect(future.asOf).toBe('2027-02-01')
    expect(future.totals.expiredValuePaise).toBeGreaterThan(0)
    expect(future.alerts.expiredStock.count).toBeGreaterThanOrEqual(1)
    expect(future.lots.find((lot: any) => lot.lotId === expLot)).toMatchObject({ expired: true, daysToExpiry: -11 })
    expect(future.reconciliation.reconciles).toBe(true)
    for (const [key, check] of Object.entries(checksByKey(future))) expect(check.reconciles, key).toBe(true)
    const futureCsv = await request(h.app).get('/api/reports/expiry-exposure?asOf=2027-02-01&format=csv&window=all').set(authHeaders(owner))
    expect(futureCsv.status).toBe(200)
    expect(futureCsv.text).toContain('EXP-30')

    // Audit lifecycle actions from the task operations.
    const actions = (h.db.prepare("SELECT DISTINCT action FROM audit_events WHERE entity_type = 'expiry_followup' ORDER BY action").all() as Array<{ action: string }>).map((row) => row.action)
    expect(actions).toEqual(expect.arrayContaining(['expiry.followup.created', 'expiry.followup.updated', 'expiry.followup.completed', 'expiry.followup.reopened', 'expiry.followup.cancelled']))
    // Drill-down uses current task history.
    const lotDetail = await request(h.app).get(`/api/reports/expiry-exposure/lots/${expLot}?asOf=${BD}`).set(authHeaders(owner))
    expect(lotDetail.status).toBe(200)
    expect(lotDetail.body.followups).toHaveLength(2)
  })


  it('over-settlement guard: direct/legacy credit rows never show negative unrecoverable; excess is exposed and fails the recovery identity and reconciliation', async () => {
    const h = setup()
    const ids = seedLookup(h.db)
    const { owner, accountant } = await sessions(h, ['owner', 'accountant'])
    // A posted purchase lot is required for a supplier return (opening stock cannot be returned through EXP-02).
    await createPurchase(h, owner, { invoiceNo: 'EXP05/OVS/PUR', sku: 'DEMO-PARA-500', batchNo: 'OVS-PUR', expiryDate: '2027-01-10', qtyUnits: 1, ptrPaise: 6000, invoiceDate: BD })
    const lotId = (h.db.prepare("SELECT id FROM lots WHERE store_id = ? AND batch_no = 'OVS-PUR'").get(ids.storeId) as { id: string }).id
    // A legitimate dispatched return (expected = 5 base × ₹6 = ₹30)...
    const created = await request(h.app).post('/api/supplier-returns').set(authHeaders(owner)).send({ lotId, qtyBase: 5, reason: 'expiry', overrideDeadline: true })
    expect(created.status, JSON.stringify(created.body)).toBe(200)
    const returnId = created.body.id as string
    expect((await request(h.app).post(`/api/supplier-returns/${returnId}/dispatch`).set(authHeaders(owner))).status).toBe(200)
    expect(created.body.expectedValuePaise).toBe(3000)
    const nowIso = '2026-12-22T09:00:00.000Z'
    // ...then simulate a legacy/direct row that over-settled the claim (a credit note of ₹50 against a ₹30 expected claim)
    // plus the matching supplier ledger credit entry. Service writes prevent this; the report must surface it, not hide it.
    h.db
      .prepare("INSERT INTO supplier_return_events(id, return_id, type, qty_base, amount_paise, reference, note, created_by, created_at, business_date) VALUES ('ovs-event-1', ?, 'credit_note', 0, 5000, 'OVS-CN-1', 'Legacy direct over-settlement', ?, ?, ?)")
      .run(returnId, ids.ownerId, nowIso, BD)
    h.db
      .prepare("INSERT INTO ledger_entries(id, store_id, party_type, party_id, entry_type, doc_type, doc_id, doc_no, doc_date, amount_paise, description, created_by, created_at) VALUES ('ovs-ledger-1', ?, 'supplier', ?, 'credit_note', 'supplier_return', ?, ?, ?, -5000, 'Over-settled supplier credit', ?, ?)")
      .run(ids.storeId, ids.supplier1Id, returnId, created.body.returnNo, BD, ids.ownerId, nowIso)

    const res = await report(h, owner, `supplierId=${ids.supplier1Id}&productId=${ids.productIds['DEMO-PARA-500']}`)
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    const data = res.body
    const claim = data.claims[0]
    expect(claim).toMatchObject({ returnId, expectedValuePaise: 3000, creditedPaise: 5000, realizedRecoveryPaise: 5000, unrealizedRecoveryPaise: 0, unrecoverableValuePaise: 0, overSettlementPaise: 2000 })
    expect(claim.unrecoverableValuePaise).toBeGreaterThanOrEqual(0)
    expect(data.recovery).toMatchObject({ expectedValuePaise: 3000, realizedRecoveryPaise: 5000, unrealizedRecoveryPaise: 0, unrecoverableValuePaise: 0, overSettlementValuePaise: 2000, overdueUnrealizedPaise: 0 })
    expect(data.recovery.identity).toMatchObject({ expectedValuePaise: 3000, realizedRecoveryPaise: 5000, unrealizedRecoveryPaise: 0, unrecoverableValuePaise: 0, overSettlementValuePaise: 2000, differencePaise: -2000, reconciles: false })
    expect(data.recovery.unrecoverableValuePaise).toBeGreaterThanOrEqual(0)
    const checks = checksByKey(data)
    expect(checks.recoveryIdentity).toMatchObject({ reportValuePaise: 3000, sourceValuePaise: 5000, differencePaise: -2000, reconciles: false })
    expect(checks.ledgerCreditNotes).toMatchObject({ reportValuePaise: 5000, sourceValuePaise: 5000, reconciles: true })
    expect(checks.claimExpectedFromReturns).toMatchObject({ reportValuePaise: 3000, sourceValuePaise: 3000, reconciles: true })
    expect(data.reconciliation.reconciles).toBe(false)
    expect(data.alerts.overdueClaims.count).toBe(0) // unresolved is 0; the anomaly is the over-settlement identity, not an overdue claim
    expect(data.claims[0].overdue).toBe(false)
    // The claims CSV exposes the excess in its own column so the anomaly survives export.
    const csv = await request(h.app).get(`/api/reports/expiry-exposure?asOf=${BD}&format=csv&view=claims&supplierId=${ids.supplier1Id}&productId=${ids.productIds['DEMO-PARA-500']}`).set(authHeaders(accountant))
    expect(csv.status, JSON.stringify(csv.body)).toBe(200)
    expect(csv.text.split('\n')[0]).toContain('unrecoverableValuePaise,overSettlementPaise,outstandingClaimPaise')
    expect(csv.text).toContain(',5000,0,0,0,5000,0,0,2000,')
    // A normal (non-over-settled) claim still reconciles with overSettlement 0.
    const clean = await (async () => {
      const h2 = setup()
      const s2 = await sessions(h2, ['owner'])
      const ids2 = seedLookup(h2.db)
      await createPurchase(h2, s2.owner, { invoiceNo: 'EXP05/OVS/CLEAN', sku: 'DEMO-PARA-500', batchNo: 'OVS-CLEAN', expiryDate: '2027-01-10', qtyUnits: 1, ptrPaise: 6000, invoiceDate: BD })
      const cleanLot = (h2.db.prepare("SELECT id FROM lots WHERE store_id = ? AND batch_no = 'OVS-CLEAN'").get(ids2.storeId) as { id: string }).id
      const r = await request(h2.app).post('/api/supplier-returns').set(authHeaders(s2.owner)).send({ lotId: cleanLot, qtyBase: 5, reason: 'expiry', overrideDeadline: true })
      await request(h2.app).post(`/api/supplier-returns/${r.body.id}/dispatch`).set(authHeaders(s2.owner))
      return (await request(h2.app).get(`/api/reports/expiry-exposure?asOf=${BD}`).set(authHeaders(s2.owner))).body
    })()
    expect(clean.recovery.identity).toMatchObject({ differencePaise: 0, reconciles: true, overSettlementValuePaise: 0 })
    expect(clean.recovery.unrecoverableValuePaise).toBe(0)
    expect(clean.reconciliation.reconciles).toBe(true)
  })


  it('over-settlement ruling (rejected + realized + writtenOff − expected): accepted+rejected with credit over accepted value and all-rejected with credit both flag over-settlement and fail recoveryIdentity', async () => {
    const nowIso = '2026-12-22T09:00:00.000Z'
    async function scenario(tag: string, events: Array<{ id: string; type: string; qty?: number; amount?: number }>) {
      const h = setup()
      const ids = seedLookup(h.db)
      const { owner, accountant } = await sessions(h, ['owner', 'accountant'])
      await createPurchase(h, owner, { invoiceNo: `EXP05/OVS2/${tag}`, sku: 'DEMO-PARA-500', batchNo: `OVS2-${tag}`, expiryDate: '2027-02-20', qtyUnits: 10, ptrPaise: 6000, invoiceDate: BD })
      const lotId = (h.db.prepare('SELECT id FROM lots WHERE store_id = ? AND batch_no = ?').get(ids.storeId, `OVS2-${tag}`) as { id: string }).id
      const created = await request(h.app).post('/api/supplier-returns').set(authHeaders(owner)).send({ lotId, qtyBase: 20, reason: 'expiry' })
      expect(created.status, JSON.stringify(created.body)).toBe(200)
      expect(created.body.expectedValuePaise).toBe(12000)
      const returnId = created.body.id as string
      expect((await request(h.app).post(`/api/supplier-returns/${returnId}/dispatch`).set(authHeaders(owner))).status).toBe(200)
      let creditTotal = 0
      for (const event of events) {
        h.db
          .prepare('INSERT INTO supplier_return_events(id, return_id, type, qty_base, amount_paise, reference, note, created_by, created_at, business_date) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(event.id, returnId, event.type, event.qty ?? 0, event.amount ?? 0, `LEGACY-${event.id}`, 'Direct/legacy probe', ids.ownerId, nowIso, BD)
        if (event.type === 'credit_note') creditTotal += event.amount ?? 0
      }
      if (creditTotal > 0) {
        h.db
          .prepare("INSERT INTO ledger_entries(id, store_id, party_type, party_id, entry_type, doc_type, doc_id, doc_no, doc_date, amount_paise, description, created_by, created_at) VALUES (?, ?, 'supplier', ?, 'credit_note', 'supplier_return', ?, ?, ?, ?, 'Over-settlement probe credit', ?, ?)")
          .run(`ledger-${tag}`, ids.storeId, ids.supplier1Id, returnId, created.body.returnNo, BD, -creditTotal, ids.ownerId, nowIso)
      }
      const res = await request(h.app).get(`/api/reports/expiry-exposure?asOf=${BD}&supplierId=${ids.supplier1Id}&productId=${ids.productIds['DEMO-PARA-500']}`).set(authHeaders(accountant))
      expect(res.status, JSON.stringify(res.body)).toBe(200)
      return { h, data: res.body, returnId }
    }

    // A. accepted 10 / rejected 10 of 20 (expected ₹120, accepted value ₹60) + credit note ₹70 → claimable ₹60, realized ₹70.
    //    rejected + realized + writtenOff − expected = 60 + 70 + 0 − 120 = ₹10 over-settled (realized ≤ expected, so the old
    //    realized+unrealized−expected formula wrongly returned 0 and the identity difference was 0).
    const a = await scenario('A', [
      { id: 'ovs2-a-accept', type: 'accepted', qty: 10 },
      { id: 'ovs2-a-reject', type: 'rejected', qty: 10 },
      { id: 'ovs2-a-credit', type: 'credit_note', amount: 7000 },
    ])
    expect(a.data.claims[0]).toMatchObject({ expectedValuePaise: 12000, acceptedQty: 10, rejectedQty: 10, acceptedValuePaise: 6000, rejectedValuePaise: 6000, claimableValuePaise: 6000, creditedPaise: 7000, realizedRecoveryPaise: 7000, unrealizedRecoveryPaise: 0, unrecoverableValuePaise: 5000, overSettlementPaise: 1000 })
    expect(a.data.claims[0].unrecoverableValuePaise).toBeGreaterThanOrEqual(0)
    expect(a.data.recovery).toMatchObject({ expectedValuePaise: 12000, realizedRecoveryPaise: 7000, unrealizedRecoveryPaise: 0, unrecoverableValuePaise: 5000, overSettlementValuePaise: 1000, overdueUnrealizedPaise: 0 })
    expect(a.data.recovery.identity).toMatchObject({ expectedValuePaise: 12000, realizedRecoveryPaise: 7000, unrealizedRecoveryPaise: 0, unrecoverableValuePaise: 5000, overSettlementValuePaise: 1000, differencePaise: 0, reconciles: false })
    let checks = checksByKey(a.data)
    expect(checks.recoveryIdentity).toMatchObject({ reportValuePaise: 12000, sourceValuePaise: 12000, differencePaise: 0, overSettlementValuePaise: 1000, reconciles: false })
    expect(checks.ledgerCreditNotes).toMatchObject({ reportValuePaise: 7000, sourceValuePaise: 7000, reconciles: true })
    expect(a.data.reconciliation.reconciles).toBe(false)
    expect(a.data.alerts.overdueClaims.count).toBe(0)

    // B. all rejected (expected ₹120, rejected value ₹120, accepted 0, claimable 0) + credit note ₹50 → over-settled ₹50.
    const b = await scenario('B', [
      { id: 'ovs2-b-reject', type: 'rejected', qty: 20 },
      { id: 'ovs2-b-credit', type: 'credit_note', amount: 5000 },
    ])
    expect(b.data.claims[0]).toMatchObject({ expectedValuePaise: 12000, acceptedQty: 0, rejectedQty: 20, acceptedValuePaise: 0, rejectedValuePaise: 12000, claimableValuePaise: 0, creditedPaise: 5000, realizedRecoveryPaise: 5000, unrealizedRecoveryPaise: 0, unrecoverableValuePaise: 7000, overSettlementPaise: 5000 })
    expect(b.data.claims[0].unrecoverableValuePaise).toBeGreaterThanOrEqual(0)
    expect(b.data.recovery).toMatchObject({ expectedValuePaise: 12000, acceptedValuePaise: 0, rejectedValuePaise: 12000, claimableValuePaise: 0, realizedRecoveryPaise: 5000, unrealizedRecoveryPaise: 0, unrecoverableValuePaise: 7000, overSettlementValuePaise: 5000 })
    expect(b.data.recovery.identity).toMatchObject({ differencePaise: 0, overSettlementValuePaise: 5000, reconciles: false })
    expect(b.data.recovery.recoveryRateBp).toBeNull() // no claimable/accepted value
    checks = checksByKey(b.data)
    expect(checks.recoveryIdentity).toMatchObject({ differencePaise: 0, overSettlementValuePaise: 5000, reconciles: false })
    expect(checks.ledgerCreditNotes.reconciles).toBe(true)
    expect(b.data.reconciliation.reconciles).toBe(false)
    // The claims CSV carries the ruled overSettlementPaise for the accepted/rejected+credit case.
    const csv = await request(a.h.app).get(`/api/reports/expiry-exposure?asOf=${BD}&format=csv&view=claims`).set(authHeaders((await sessions(a.h, ['owner'])).owner))
    expect(csv.status).toBe(200)
    expect(csv.text).toContain(',7000,0,5000,1000,')
  })

})
