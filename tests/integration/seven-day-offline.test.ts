/**
 * SYS-03 — seven-simulated-day offline-first store exercise.
 *
 * The main test runs a single synthetic pharmacy through seven consecutive
 * business dates (2026-12-22 → 2026-12-28) using only the real HTTP API:
 * startup, a credit receipt, Rx capture + pharmacist verification, H1 and OTC
 * POS sales, receipt print/reprint, a cash return with pharmacist disposition,
 * shortage → reorder proposal → purchase order → supplier receipt, daily
 * shifts with expenses, daily close, and repeated process restarts (close the
 * SQLite connection, open the same data dir again). Every day reconciles
 * stock, invoices, party balances, users/settings and the reports before the
 * business date advances.
 *
 * `globalThis.fetch` is replaced with a throwing stub for the whole exercise:
 * nothing may depend on an outbound network call. All HTTP goes through
 * supertest against the local Express app (no remote host, no WAN). This is a
 * local-process assertion, not a firewall-level WAN isolation test.
 *
 * A second test starts from a completely empty data directory and performs the
 * first-run setup, a first purchase receipt and a restart without using
 * seedDemo at all.
 *
 * The walkthrough, assertions and gaps are written up in
 * docs/validation/seven-day-offline.md.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { once } from 'node:events'
import request from 'supertest'
import { DEMO, authHeaders, login, makeHarness, type TestHarness } from '../helpers/app'
import { count, firstStoreId, stateQty } from './sales-fixtures'
import { assertIntegrity } from '../../src/server/db'

vi.setConfig({ testTimeout: 240000, hookTimeout: 120000 })

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
  vi.unstubAllGlobals()
})

type Session = { cookie: string; csrf?: string }
type Role = 'owner' | 'pharmacist' | 'cashier' | 'stock' | 'accountant'

const D = ['2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25', '2026-12-26', '2026-12-27', '2026-12-28'] as const

async function loginRoles(h: TestHarness, roles: Role[]): Promise<Record<Role, Session>> {
  const out = {} as Record<Role, Session>
  for (const role of roles) {
    const creds = DEMO[role] as readonly [string, string]
    out[role] = await login(h.app, creds[0], creds[1])
  }
  return out
}

const get = (h: TestHarness, s: Session, path: string) => request(h.app).get(path).set(authHeaders(s))
const post = (h: TestHarness, s: Session, path: string, body: Record<string, unknown> = {}) =>
  request(h.app).post(path).set(authHeaders(s)).send(body)
const put = (h: TestHarness, s: Session, path: string, body: Record<string, unknown> = {}) =>
  request(h.app).put(path).set(authHeaders(s)).send(body)
const patch = (h: TestHarness, s: Session, path: string, body: Record<string, unknown> = {}) =>
  request(h.app).patch(path).set(authHeaders(s)).send(body)

function productId(h: TestHarness, sku: string): string {
  return (h.db.prepare('SELECT id FROM products WHERE store_id = ? AND sku_code = ?').get(firstStoreId(h.db), sku) as { id: string }).id
}
function lotId(h: TestHarness, batchNo: string): string {
  return (h.db.prepare('SELECT id FROM lots WHERE batch_no = ?').get(batchNo) as { id: string }).id
}
function supplierId(h: TestHarness, code: string): string {
  return (h.db.prepare('SELECT id FROM suppliers WHERE store_id = ? AND code = ?').get(firstStoreId(h.db), code) as { id: string }).id
}
function customerId(h: TestHarness, name: string): string {
  return (h.db.prepare('SELECT id FROM customers WHERE store_id = ? AND name = ?').get(firstStoreId(h.db), name) as { id: string }).id
}

/**
 * Supertest's `request(app)` starts and closes a fresh ephemeral HTTP server for
 * every single request. Over the hundreds of requests in this exercise that
 * occasionally races under load (socket hang up / a request never answered), so
 * each harness gets ONE loopback-only listener up front; supertest reuses that
 * server, and closing the harness closes it with the DB.
 */
async function live(h: TestHarness): Promise<TestHarness> {
  const server = h.app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const closeBase = h.close.bind(h)
  ;(h as unknown as { app: unknown }).app = server
  h.close = (opts?: { keepData?: boolean }) => {
    try {
      server.close()
      server.closeAllConnections?.()
    } catch {}
    closeBase(opts)
  }
  return h
}

/** Close the listener + SQLite connection and reopen the same data directory ("restart"). */
async function restart(h: TestHarness, now: Date): Promise<TestHarness> {
  const dir = h.dir
  h.close({ keepData: true })
  return live(makeHarness({ dataDir: dir, seed: false, now }))
}

/** Move the store's declared business date (owner `store.manage`) after the clock has moved. */
async function beginDay(h: TestHarness, owner: Session, day: string, nowIso: string): Promise<void> {
  h.setNow(new Date(nowIso))
  const res = await put(h, owner, '/api/store', { businessDate: day })
  expect(res.status).toBe(200)
  expect(res.body.store.business_date).toBe(day)
}

describe('SYS-03 seven simulated days: offline-first store operation with restarts', () => {
  it('runs startup → receipt → Rx verify → POS/print → return → reorder → daily close → restart over seven days and reconciles everything', async () => {
    // ---- Offline guard: any accidental outbound fetch fails the exercise. ----
    const fetchSpy = vi.fn(() => {
      throw new Error('outbound network is unavailable in the seven-day offline exercise')
    })
    vi.stubGlobal('fetch', fetchSpy)

    let h: TestHarness = await live(makeHarness())
    cleanups.push(() => {
      try {
        h.close()
      } catch {}
    })

    // ════════════════════════════════════════════════════════════════════════
    // DAY 1 — 2026-12-22: startup, opening stock, first Rx + H1 sale, credit
    // sale, reorder source, first close.
    // ════════════════════════════════════════════════════════════════════════
    let s = await loginRoles(h, ['owner', 'cashier', 'pharmacist', 'accountant'])

    const health = await request(h.app).get('/api/health')
    expect(health.status).toBe(200)
    expect(health.body).toMatchObject({ ok: true, service: 'pharmacy-poc', time: `${D[0]}T09:00:00.000Z` })
    expect((await request(h.app).get('/api/setup/status')).body).toMatchObject({ needsSetup: false, hasStore: true, hasUsers: true })
    // The catalogue index is local/offline and already populated from the seeded store.
    const catalogStatus = await get(h, s.owner, '/api/catalog/status')
    expect(catalogStatus.status).toBe(200)
    expect(catalogStatus.body.offline).toBe(true)
    expect(catalogStatus.body.productCount).toBe(10)

    // Opening inventory valuation/quantity baseline (all seeded lots, before any day-1 movement).
    const inventoryOpening = await get(h, s.owner, `/api/reports/inventory?asOf=${D[0]}`)
    expect(inventoryOpening.status).toBe(200)
    expect(inventoryOpening.body.movementSummary.reconciles).toBe(true)
    const openingCost = inventoryOpening.body.totals.costValuePaise as number
    const openingQty = inventoryOpening.body.totals.qtyBase as number

    const pPara500 = productId(h, 'DEMO-PARA-500')
    const pPara650 = productId(h, 'DEMO-PARA-650')
    const pAzith250 = productId(h, 'DEMO-AZITH-250')
    const pAzith500 = productId(h, 'DEMO-AZITH-500')
    const pColdH1 = productId(h, 'DEMO-COLD-H1')
    const pVitc = productId(h, 'DEMO-VITC-500')
    const pSyrup = productId(h, 'DEMO-SYRUP-100')
    const sup1 = supplierId(h, 'SUP-01')
    const sup2 = supplierId(h, 'SUP-02')
    const creditCustomer = customerId(h, 'Demo Customer')

    // The seeded store starts with a cashier shift open at ₹2,000; use it as the day-1 float.
    const currentShift = await get(h, s.cashier, '/api/shifts/current')
    expect(currentShift.status).toBe(200)
    expect(currentShift.body.expectedCashPaise).toBe(200000)
    expect(currentShift.body.shift.status).toBe('open')
    const shift1 = currentShift.body.shift.id as string
    let openingCash = 200000
    let expectedCash = 200000

    // A second cashier is created locally and will be used later (user persistence check).
    const newUser = await post(h, s.owner, '/api/users', {
      username: 'counter2',
      displayName: 'Counter Two (Synthetic)',
      password: 'Counter2#2026',
      roles: ['cashier'],
    })
    expect(newUser.status).toBe(200)
    expect(newUser.body).toMatchObject({ username: 'counter2', roles: ['cashier'], active: true })

    // A store setting is changed on day 1 and must survive every restart.
    // (Only receiptWidth/phone are asserted here; `receiptPrinter` is silently ignored by the
    // update endpoint at this head — recorded as a gap with a repro in the validation note.)
    const storeUpdate = await put(h, s.owner, '/api/store', { receiptWidth: '58mm', phone: '020-0000-0700' })
    expect(storeUpdate.status).toBe(200)
    expect(storeUpdate.body.store).toMatchObject({ receipt_width: '58mm', phone: '020-0000-0700', business_date: D[0] })

    /* ---- Receipt: one credit purchase adds a new batch and a supplier payable. ---- */
    const purchase1 = await post(h, s.owner, '/api/purchases', {
      supplierId: sup1,
      invoiceNo: 'SD-D1-PUR-01',
      invoiceDate: D[0],
      paymentMode: 'credit',
      lines: [
        {
          productId: pPara650,
          batchNo: 'SD650-D1',
          expiryDate: '2027-11-30',
          qtyUnits: 6,
          unitCode: 'pack',
          ptrPaise: 2500,
          mrpPaise: 3600,
          taxRateBp: 1200,
        },
      ],
    })
    expect(purchase1.status).toBe(200)
    expect(purchase1.body.validation.valid).toBe(true)
    expect(purchase1.body.purchase).toMatchObject({ taxable_paise: 15000, tax_paise: 1800, total_paise: 16800 })
    expect((await post(h, s.owner, `/api/purchases/${purchase1.body.purchase.id}/post`, { idempotencyKey: 'sd-d1-pur-post' })).status).toBe(200)
    const lot650D1 = lotId(h, 'SD650-D1')
    expect(stateQty(h.db, lot650D1, 'saleable')).toBe(60) // 6 packs × 10 tablets
    expect((await get(h, s.owner, `/api/ledger/supplier/${sup1}`)).body.totalOutstandingPaise).toBe(16800)

    /* ---- Rx 1 (Schedule H1): cashier captures, pharmacist verifies, then cash sale + print. ---- */
    const rx1 = await post(h, s.pharmacist, '/api/prescriptions', {
      patient: { name: 'Seven Day Patient One', age: 42, gender: 'M', phone: '9000000701', address: '1 Exercise Road' },
      prescriber: { name: 'Dr Seven Day', regNo: 'REG-7D-001', address: '2 Exercise Clinic' },
      rxDate: '2026-12-20',
      reference: 'SD-RX-001',
      notes: 'Synthetic seven-day exercise prescription',
      lines: [{ productId: pColdH1, authorizedQtyBase: 20, prescribedText: 'Demo ColdCare — 2 strips' }],
    })
    expect(rx1.status).toBe(200)
    expect(rx1.body.status).toBe('captured')
    const rx1Id = rx1.body.id as string
    // A cashier cannot verify a prescription; the pharmacist can.
    expect((await post(h, s.cashier, `/api/prescriptions/${rx1Id}/verify`, {})).status).toBe(403)
    const rx1Verified = await post(h, s.pharmacist, `/api/prescriptions/${rx1Id}/verify`, {})
    expect(rx1Verified.status).toBe(200)
    expect(rx1Verified.body).toMatchObject({ status: 'verified', access: 'full' })
    expect(rx1Verified.body.verified_by).toBeTruthy()

    const h1Sale = await post(h, s.cashier, '/api/sales', {
      idempotencyKey: 'sd-d1-h1-sale',
      prescriptionId: rx1Id,
      items: [{ productId: pColdH1, unitCode: 'pack', qtyUnits: 2 }],
      tenders: [{ mode: 'cash', amountPaise: 13000, tenderedPaise: 15000 }],
    })
    expect(h1Sale.status).toBe(200)
    expect(h1Sale.body.warnings).toEqual([])
    const h1SaleId = h1Sale.body.sale.id as string
    expect(h1Sale.body.sale).toMatchObject({
      invoice_no: 'DEMO0001',
      business_date: D[0],
      shift_id: shift1,
      prescription_id: rx1Id,
      total_paise: 13000,
      cogs_paise: 70,
    })
    expect(h1Sale.body.tenders[0]).toMatchObject({ mode: 'cash', amount_paise: 13000, tendered_paise: 15000, change_paise: 2000, status: 'confirmed' })
    expectedCash += 13000
    // H1 register: exactly one row, carrying the patient/prescriber and the verified reference.
    const h1 = await get(h, s.pharmacist, `/api/h1-register?from=${D[0]}&to=${D[0]}`)
    expect(h1.status).toBe(200)
    expect(h1.body.count).toBe(1)
    expect(h1.body.items[0]).toMatchObject({
      invoice_no: 'DEMO0001',
      drug_name: 'Demo ColdCare',
      quantity_base: 20,
      batch_no: 'CC-H1-A',
      prescription_ref: 'SD-RX-001',
      patient_name: 'Seven Day Patient One',
      sale_status: 'posted',
    })
    // The sale consumed 20 of the 50 H1 tablets and 10 of the 60 Azith tablets still remain untouched.
    expect(stateQty(h.db, lotId(h, 'CC-H1-A'), 'saleable')).toBe(30)

    // Print the thermal receipt (logs a print event), then reprint it. HTML is self-contained.
    const thermal = await get(h, s.cashier, `/api/sales/${h1SaleId}/receipt?format=thermal&width=80mm`)
    expect(thermal.status).toBe(200)
    expect(thermal.headers['content-type']).toContain('text/html')
    expect(thermal.text).toContain('Demo Chemist')
    expect(thermal.text).toContain('DEMO0001')
    expect(thermal.text).toContain('Schedule H1')
    expect(thermal.text).toContain('SD-RX-001')
    expect(thermal.text).not.toMatch(/<script/i)
    expect(thermal.text).not.toMatch(/https?:\/\/(?!www\.w3\.org)/i)
    const reprint = await post(h, s.cashier, `/api/sales/${h1SaleId}/reprint`, { format: 'thermal', note: 'Seven-day exercise: duplicate for the patient' })
    expect(reprint.status).toBe(200)
    expect(reprint.body).toMatchObject({ format: 'thermal', reprintCount: 1 })
    expect(reprint.body.html).toContain('Reprint')
    expect(count(h.db, "SELECT COUNT(*) FROM print_events WHERE sale_id = ? AND kind = 'receipt'", h1SaleId)).toBe(2)

    /* ---- OTC cash sale (FEFO from DP500-A) and credit sales. ---- */
    const paraSale = await post(h, s.cashier, '/api/sales', {
      idempotencyKey: 'sd-d1-para-sale',
      items: [{ productId: pPara500, unitCode: 'pack', qtyUnits: 3 }],
      tenders: [{ mode: 'cash', amountPaise: 9000, tenderedPaise: 10000 }],
    })
    expect(paraSale.status).toBe(200)
    expect(paraSale.body.sale).toMatchObject({ invoice_no: 'DEMO0002', total_paise: 9000, cogs_paise: 54 })
    expect(paraSale.body.lines[0].lots).toEqual([expect.objectContaining({ lot_id: lotId(h, 'DP500-A'), qty_base: 30 })])
    expectedCash += 9000

    const vitcCredit = await post(h, s.cashier, '/api/sales', {
      idempotencyKey: 'sd-d1-vitc-credit',
      customerId: creditCustomer,
      items: [{ productId: pVitc, unitCode: 'pack', qtyUnits: 2 }],
      tenders: [{ mode: 'credit', amountPaise: 8400 }],
    })
    expect(vitcCredit.status).toBe(200)
    expect(vitcCredit.body.sale).toMatchObject({ invoice_no: 'DEMO0003', customer_id: creditCustomer, total_paise: 8400, cogs_paise: 42 })
    expect(vitcCredit.body.tenders[0]).toMatchObject({ mode: 'credit', status: 'confirmed' })

    // Rx 2 (Schedule H): 5 strips of Azith 250 on credit; this also creates the demand signal for reorder.
    const rx2 = await post(h, s.pharmacist, '/api/prescriptions', {
      patient: { name: 'Seven Day Patient Two', age: 31, gender: 'F', phone: '9000000702', address: '3 Exercise Road' },
      prescriber: { name: 'Dr Seven Day', regNo: 'REG-7D-001', address: '2 Exercise Clinic' },
      rxDate: '2026-12-21',
      reference: 'SD-RX-002',
      lines: [{ productId: pAzith250, authorizedQtyBase: 30, prescribedText: 'Demo Azith 250 — 5 strips' }],
    })
    expect(rx2.status).toBe(200)
    const rx2Id = rx2.body.id as string
    expect((await post(h, s.pharmacist, `/api/prescriptions/${rx2Id}/verify`, {})).status).toBe(200)
    const azithCredit = await post(h, s.cashier, '/api/sales', {
      idempotencyKey: 'sd-d1-azith-credit',
      customerId: creditCustomer,
      prescriptionId: rx2Id,
      items: [{ productId: pAzith250, unitCode: 'pack', qtyUnits: 5 }],
      tenders: [{ mode: 'credit', amountPaise: 45000 }],
    })
    expect(azithCredit.status).toBe(200)
    expect(azithCredit.body.sale).toMatchObject({ invoice_no: 'DEMO0004', total_paise: 45000, cogs_paise: 165 })
    expect(azithCredit.body.lines[0].lots).toEqual([expect.objectContaining({ lot_id: lotId(h, 'AZ250-A'), qty_base: 30 })])
    expect(stateQty(h.db, lotId(h, 'AZ250-A'), 'saleable')).toBe(30)
    // 30 units sold in the 30-day window is the reorder demand signal; no credit limit is exceeded.
    const customerLedger1 = await get(h, s.accountant, `/api/ledger/customer/${creditCustomer}`)
    expect(customerLedger1.status).toBe(200)
    expect(customerLedger1.body).toMatchObject({ totalOutstandingPaise: 53400, totalBalancePaise: 53400, reconciles: true })
    // Ledger order ties are broken by random entry id when created_at is equal, so compare as a sorted set.
    expect(customerLedger1.body.entries.map((e: { entryType: string; amountPaise: number }) => [e.entryType, e.amountPaise]).sort((a: [string, number], b: [string, number]) => a[1] - b[1])).toEqual([
      ['sale', 8400],
      ['sale', 45000],
    ])

    /* ---- Reorder: Day-1 shortage → proposal → purchase order → placed. ---- */
    const shortage = await post(h, s.cashier, '/api/shortages', {
      productId: pAzith250,
      qtyBase: 12,
      source: 'low_stock',
      reason: 'Rx demand drained Azith 250 below target',
    })
    expect(shortage.status).toBe(200)
    const shortageId = shortage.body.id as string

    const proposal1 = await get(h, s.owner, `/api/reorder/proposals?productId=${pAzith250}`)
    expect(proposal1.status).toBe(200)
    const prop1 = proposal1.body.items[0]
    expect(prop1).toMatchObject({
      productId: pAzith250,
      supplierId: sup1,
      onHand: 30,
      soldBase: 30,
      avgDaily: 1,
      leadTimeDays: 2,
      safetyStock: 6,
      reorderPoint: 8,
      target: 40,
      shortageQty: 12,
      recommendedBase: 12,
      packMultiple: 6,
      action: 'order',
    })
    expect(prop1.reasons).toEqual(expect.arrayContaining(['below_target', 'open_shortage_demand']))
    // Nothing was ordered yet, so inbound is still zero.
    expect(prop1.inbound).toBe(0)

    const po = await post(h, s.owner, '/api/purchase-orders', {
      supplierId: sup1,
      expectedDate: D[2],
      notes: 'Seven-day exercise: cover Azith 250 shortage',
      lines: [{ productId: pAzith250, qtyBase: 12, unitCode: 'pack', sourceShortageIds: [shortageId], notes: 'Cover day-1 shortage' }],
    })
    expect(po.status).toBe(200)
    expect(po.body).toMatchObject({ status: 'draft' })
    expect(po.body.lines[0]).toMatchObject({ productId: pAzith250, qtyBase: 12, sourceShortageIds: [shortageId] })
    const poId = po.body.id as string
    const poLineId = po.body.lines[0].id as string
    // A draft order is not confirmed inbound and the shortage is still open.
    const draftProposal = (await get(h, s.owner, `/api/reorder/proposals?productId=${pAzith250}`)).body.items[0]
    expect(draftProposal).toMatchObject({ inbound: 0, recommendedBase: 12 })
    expect((await get(h, s.owner, `/api/shortages/${shortageId}`)).body.status).toBe('open')

    const placed = await post(h, s.owner, `/api/purchase-orders/${poId}/place`, {})
    expect(placed.status).toBe(200)
    expect(placed.body.status).toBe('placed')
    expect(placed.body.placedAt).toBeTruthy()
    expect((await get(h, s.owner, `/api/shortages/${shortageId}`)).body.status).toBe('ordered')
    const placedProposal = (await get(h, s.owner, `/api/reorder/proposals?productId=${pAzith250}`)).body.items[0]
    expect(placedProposal).toMatchObject({ onHand: 30, inbound: 12, position: 42, recommendedBase: 0, shortageQty: 0, orderedShortageQty: 12 })

    /* ---- Daily close: opening 2,000 + two cash sales (130 + 90) = 2,220. ---- */
    const summary1 = await get(h, s.owner, `/api/shifts/${shift1}/summary`)
    expect(summary1.status).toBe(200)
    expect(summary1.body).toMatchObject({
      openingCashPaise: openingCash,
      netCashMovementsPaise: 22000,
      expectedCashPaise: 222000,
      salesCount: 4,
      totalSalesPaise: 75400,
    })
    expect(summary1.body.sales).toMatchObject({ count: 4, totalPaise: 75400, cogsPaise: 331 })
    expect(summary1.body.pendingDigital).toMatchObject({ count: 0, amountPaise: 0 })

    const close1 = await post(h, s.cashier, `/api/shifts/${shift1}/close`, { countedCashPaise: expectedCash, idempotencyKey: 'sd-d1-close' })
    expect(close1.status).toBe(200)
    expect(close1.body).toMatchObject({ expectedCashPaise: expectedCash, countedCashPaise: expectedCash, variancePaise: 0 })
    expect(close1.body.shift.status).toBe('closed')
    expect(close1.body.reconciliation.postCloseChangeDetected).toBe(false)
    expect((await get(h, s.cashier, '/api/shifts/current')).body.shift).toBeNull()

    // Day-1 reports agree with the responses above and with each other.
    const salesReport1 = await get(h, s.owner, `/api/reports/sales?from=${D[0]}&to=${D[0]}`)
    expect(salesReport1.status).toBe(200)
    expect(salesReport1.body.summary).toMatchObject({ count: 4, grossPaise: 75400, totalPaise: 75400, cogsPaise: 331 })
    expect(salesReport1.body.summary.roundoffPaise).toBe(0)
    const tax1 = await get(h, s.owner, `/api/reports/tax?from=${D[0]}&to=${D[0]}`)
    expect(tax1.status).toBe(200)
    expect(tax1.body.reconciliation.reconciles).toBe(true)
    expect(tax1.body.registers.sales.rows).toHaveLength(4)
    expect(tax1.body.registers.purchases.rows).toHaveLength(1)
    expect(tax1.body.registers.purchases.totals).toMatchObject({ taxablePaise: 15000, taxPaise: 1800, totalPaise: 16800 })
    const dash1 = await get(h, s.owner, `/api/reports/dashboard?date=${D[0]}`)
    expect(dash1.status).toBe(200)
    expect(dash1.body.sales).toMatchObject({ count: 4, totalPaise: 75400, cogsPaise: 331 })
    expect(dash1.body.collections).toMatchObject({ totalPaise: 22000, confirmedTenderCollectionsPaise: 22000, customerPaymentsPaise: 0 })
    expect(dash1.body.customerDuesPaise).toBe(53400)
    expect(dash1.body.supplierDuesPaise).toBe(16800)
    expect(dash1.body.pendingDigital).toMatchObject({ count: 0, amountPaise: 0 })
    expect(dash1.body.openShift).toBeNull()
    expect((await get(h, s.accountant, `/api/ledger/aging?partyType=customer&asOf=${D[0]}`)).body).toMatchObject({ totalOutstandingPaise: 53400 })
    expect((await get(h, s.accountant, `/api/ledger/aging?partyType=supplier&asOf=${D[0]}`)).body).toMatchObject({ totalOutstandingPaise: 16800 })
    // The receipt print/reprint trail survives in the sale detail.

    // ════════════════════════════════════════════════════════════════════════
    // NIGHT 1 → DAY 2 — 2026-12-23: restart, re-login, receive the PO, settle
    // the day-1 bill, collect from the credit customer, cash sale + return +
    // disposition, expense, close.
    // ════════════════════════════════════════════════════════════════════════

    // Overnight restart: close the SQLite connection, reopen the same data dir next morning.
    h = await restart(h, new Date(`${D[1]}T09:00:00.000Z`))
    assertIntegrity(h.db)
    expect((await request(h.app).get('/api/health')).body).toMatchObject({ ok: true, time: `${D[1]}T09:00:00.000Z` })
    expect((await request(h.app).get('/api/setup/status')).body).toMatchObject({ needsSetup: false, hasStore: true, hasUsers: true })
    // The 12-hour local session from day 1 has expired by the next morning: the account must sign in again.
    const staleSession = await request(h.app).get('/api/auth/session').set('Cookie', s.owner.cookie)
    expect(staleSession.status).toBe(200)
    expect(staleSession.body.authenticated).toBe(false)
    s = await loginRoles(h, ['owner', 'cashier', 'pharmacist', 'accountant'])
    // The store still says day 1 immediately after the restart; the owner then advances the business date.
    expect((await get(h, s.owner, '/api/store')).body.store).toMatchObject({ business_date: D[0], receipt_width: '58mm', phone: '020-0000-0700' })
    await beginDay(h, s.owner, D[1], `${D[1]}T09:00:00.000Z`)

    // Everything written before the restart is still there: users, settings, invoices, print trail, ledgers, shift.
    const usersAfterRestart = await get(h, s.owner, '/api/users')
    expect(usersAfterRestart.status).toBe(200)
    expect(usersAfterRestart.body.items.map((u: { username: string }) => u.username).sort()).toEqual(['accountant', 'cashier', 'counter2', 'owner', 'pharmacist', 'stockclerk'])
    expect(usersAfterRestart.body.items.find((u: { username: string }) => u.username === 'counter2')).toMatchObject({ roles: ['cashier'], active: 1 })
    const persistedStore = await get(h, s.owner, '/api/store')
    expect(persistedStore.body.store).toMatchObject({ receipt_width: '58mm', phone: '020-0000-0700', receipt_printer: 'Demo thermal 80mm', business_date: D[1] })
    const salesAfterRestart = await get(h, s.owner, '/api/sales?limit=100')
    expect(salesAfterRestart.body.total).toBe(4)
    expect(salesAfterRestart.body.items.map((x: { invoice_no: string }) => x.invoice_no).sort()).toEqual(['DEMO0001', 'DEMO0002', 'DEMO0003', 'DEMO0004'])
    expect((await get(h, s.owner, '/api/purchases?status=posted')).body.total).toBe(1)
    expect(count(h.db, 'SELECT COUNT(*) FROM print_events')).toBe(2)
    expect((await get(h, s.owner, `/api/shifts/${shift1}/summary`)).body.shift.status).toBe('closed')
    expect((await get(h, s.accountant, `/api/ledger/customer/${creditCustomer}`)).body.totalBalancePaise).toBe(53400)
    expect((await get(h, s.accountant, `/api/ledger/supplier/${sup1}`)).body.totalBalancePaise).toBe(16800)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'shift.closed' AND entity_id = ?", shift1)).toBe(1)

    // Open the day-2 shift with a fresh float.
    const opened2 = await post(h, s.cashier, '/api/shifts/open', { openingCashPaise: 150000, notes: 'Seven-day exercise day 2', idempotencyKey: 'sd-d2-open' })
    expect(opened2.status).toBe(200)
    expect(opened2.body.expectedCashPaise).toBe(150000)
    const shift2 = opened2.body.shift.id as string
    openingCash = 150000
    expectedCash = 150000

    /* ---- Receive the PO placed on day 1: a real purchase receipt linked to the order line. ---- */
    const purchase2 = await post(h, s.owner, '/api/purchases', {
      supplierId: sup1,
      invoiceNo: 'SD-D2-PUR-01',
      invoiceDate: D[1],
      paymentMode: 'credit',
      notes: 'Receipt against seven-day PO',
      lines: [
        {
          productId: pAzith250,
          batchNo: 'SD250-D2',
          expiryDate: '2027-11-30',
          qtyUnits: 2,
          unitCode: 'pack',
          ptrPaise: 6500,
          mrpPaise: 9000,
          taxRateBp: 1200,
          purchaseOrderLineId: poLineId,
        },
      ],
    })
    expect(purchase2.status).toBe(200)
    expect(purchase2.body.validation.valid).toBe(true)
    expect(purchase2.body.purchase).toMatchObject({ taxable_paise: 13000, tax_paise: 1560, total_paise: 14560 })
    const purchase2Id = purchase2.body.purchase.id as string
    const posted2 = await post(h, s.owner, `/api/purchases/${purchase2Id}/post`, { idempotencyKey: 'sd-d2-pur-post' })
    expect(posted2.status).toBe(200)
    expect(posted2.body.lots[0]).toMatchObject({ batch_no: 'SD250-D2', received_base_qty: 12 })
    expect(stateQty(h.db, lotId(h, 'SD250-D2'), 'saleable')).toBe(12)
    // The linked PO flips to received and the shortage remains 'ordered' until a human confirms fulfilment.
    const receivedOrder = await get(h, s.owner, `/api/purchase-orders/${poId}`)
    expect(receivedOrder.status).toBe(200)
    expect(receivedOrder.body).toMatchObject({ status: 'received' })
    expect(receivedOrder.body.lines[0]).toMatchObject({ qtyBase: 12, receivedBaseQty: 12, pendingBaseQty: 0 })
    expect((await get(h, s.owner, `/api/shortages/${shortageId}`)).body.status).toBe('ordered')
    const fulfilled = await patch(h, s.owner, `/api/shortages/${shortageId}`, { status: 'fulfilled', notes: 'Goods received against the PO' })
    expect(fulfilled.status).toBe(200)
    expect(fulfilled.body.status).toBe('fulfilled')
    const proposalAfterReceipt = (await get(h, s.owner, `/api/reorder/proposals?productId=${pAzith250}`)).body.items[0]
    expect(proposalAfterReceipt).toMatchObject({ onHand: 42, inbound: 0, shortageQty: 0, recommendedBase: 0 })

    /* ---- Finance: pay the day-1 supplier bill in full, collect part of the credit balance. ---- */
    const supplierLedger2 = await get(h, s.accountant, `/api/ledger/supplier/${sup1}`)
    expect(supplierLedger2.body).toMatchObject({ totalOutstandingPaise: 31360, totalBalancePaise: 31360, reconciles: true })
    const purchase1Entry = supplierLedger2.body.entries.find((e: { docType: string; docId: string }) => e.docType === 'purchase' && e.docId === purchase1.body.purchase.id)
    expect(purchase1Entry).toMatchObject({ amountPaise: 16800, outstandingPaise: 16800 })
    const supplierPay1 = await post(h, s.accountant, '/api/payments', {
      partyType: 'supplier',
      partyId: sup1,
      amountPaise: 16800,
      mode: 'bank',
      reference: 'SD-D2-NEFT-01',
      allocations: [{ entryId: purchase1Entry.id, amountPaise: 16800 }],
      idempotencyKey: 'sd-d2-supplier-pay',
    })
    expect(supplierPay1.status).toBe(200)
    expect(supplierPay1.body).toMatchObject({ allocatedPaise: 16800, unappliedPaise: 0, ledgerBalancePaise: 14560 })
    const supplierLedgerAfterPay = await get(h, s.accountant, `/api/ledger/supplier/${sup1}`)
    expect(supplierLedgerAfterPay.body).toMatchObject({ totalOutstandingPaise: 14560, totalBalancePaise: 14560, totalUnappliedPaise: 0, reconciles: true })
    expect(supplierLedgerAfterPay.body.entries).toHaveLength(3)
    expect(supplierLedgerAfterPay.body.entries.find((e: { docType: string; docId: string }) => e.docType === 'purchase' && e.docId === purchase1.body.purchase.id)).toMatchObject({ amountPaise: 16800, outstandingPaise: 0 })
    expect(supplierLedgerAfterPay.body.entries.find((e: { docType: string; docId: string }) => e.docType === 'purchase' && e.docId === purchase2Id)).toMatchObject({ amountPaise: 14560, outstandingPaise: 14560 })
    expect(supplierLedgerAfterPay.body.entries.find((e: { docType: string }) => e.docType === 'payment')).toMatchObject({ amountPaise: -16800, outstandingPaise: 0, unappliedPaise: 0 })

    const customerLedger2 = await get(h, s.accountant, `/api/ledger/customer/${creditCustomer}`)
    const invoice3 = customerLedger2.body.entries.find((e: { docNo: string }) => e.docNo === 'DEMO0003')
    const invoice4 = customerLedger2.body.entries.find((e: { docNo: string }) => e.docNo === 'DEMO0004')
    expect(invoice3).toMatchObject({ amountPaise: 8400, outstandingPaise: 8400 })
    expect(invoice4).toMatchObject({ amountPaise: 45000, outstandingPaise: 45000 })
    const customerReceipt1 = await post(h, s.accountant, '/api/payments', {
      partyType: 'customer',
      partyId: creditCustomer,
      amountPaise: 20000,
      mode: 'bank',
      reference: 'SD-D2-UPI-01',
      allocations: [
        { entryId: invoice3.id, amountPaise: 8400 },
        { entryId: invoice4.id, amountPaise: 11600 },
      ],
      idempotencyKey: 'sd-d2-customer-receipt',
    })
    expect(customerReceipt1.status).toBe(200)
    expect(customerReceipt1.body).toMatchObject({ allocatedPaise: 20000, unappliedPaise: 0, ledgerBalancePaise: 33400 })
    const customerLedgerAfterReceipt = await get(h, s.accountant, `/api/ledger/customer/${creditCustomer}`)
    expect(customerLedgerAfterReceipt.body).toMatchObject({ totalOutstandingPaise: 33400, totalBalancePaise: 33400, totalUnappliedPaise: 0, reconciles: true })
    expect(customerLedgerAfterReceipt.body.entries.find((e: { docNo: string }) => e.docNo === 'DEMO0003')).toMatchObject({ outstandingPaise: 0, allocatedPaise: 8400 })
    expect(customerLedgerAfterReceipt.body.entries.find((e: { docNo: string }) => e.docNo === 'DEMO0004')).toMatchObject({ outstandingPaise: 33400, allocatedPaise: 11600 })

    /* ---- Day-2 cash sale (5 packs PARA-500), one cash return and a pharmacist disposition. ---- */
    const d2Sale = await post(h, s.cashier, '/api/sales', {
      idempotencyKey: 'sd-d2-para-sale',
      items: [{ productId: pPara500, unitCode: 'pack', qtyUnits: 5 }],
      tenders: [{ mode: 'cash', amountPaise: 15000, tenderedPaise: 15000 }],
    })
    expect(d2Sale.status).toBe(200)
    expect(d2Sale.body.sale).toMatchObject({ invoice_no: 'DEMO0005', total_paise: 15000, cogs_paise: 90 })
    const d2SaleId = d2Sale.body.sale.id as string
    const d2SaleLineId = d2Sale.body.lines[0].id as string
    expectedCash += 15000
    expect(stateQty(h.db, lotId(h, 'DP500-A'), 'saleable')).toBe(40)

    const d2Return = await post(h, s.cashier, `/api/sales/${d2SaleId}/returns`, {
      idempotencyKey: 'sd-d2-return',
      items: [{ saleLineId: d2SaleLineId, qtyBase: 10 }],
      reason: 'One strip returned damaged',
      refundMode: 'cash',
    })
    expect(d2Return.status).toBe(200)
    // Deterministic cumulative bucket rounding on a 1-of-5 return makes the refund ₹30.01, not ₹30.00.
    expect(d2Return.body.return).toMatchObject({ refund_mode: 'cash', refund_total_paise: 3001, roundoff_reversed_paise: 0, cogs_reversed_paise: 18 })
    expect(d2Return.body.lines[0]).toMatchObject({ qty_base: 10, total_reversed_paise: 3001 })
    const d2ReturnLotId = d2Return.body.lines[0].lots[0].id as string
    expectedCash -= 3001
    expect(stateQty(h.db, lotId(h, 'DP500-A'), 'quarantined')).toBe(10)
    const ownerDisposition = await post(h, s.owner, `/api/sales/${d2SaleId}/returns/${d2Return.body.return.id}/dispositions`, {
      returnLotId: d2ReturnLotId,
      decision: 'saleable',
      reason: 'Owner is not the pharmacist',
    })
    expect(ownerDisposition.status).toBe(403)
    const d2Disposition = await post(h, s.pharmacist, `/api/sales/${d2SaleId}/returns/${d2Return.body.return.id}/dispositions`, {
      returnLotId: d2ReturnLotId,
      decision: 'saleable',
      reason: 'Sealed strip intact; returned to saleable shelf',
    })
    expect(d2Disposition.status).toBe(200)
    expect(d2Disposition.body.lines[0].lots[0]).toMatchObject({ disposition: 'saleable' })
    expect(stateQty(h.db, lotId(h, 'DP500-A'), 'saleable')).toBe(50)
    expect(stateQty(h.db, lotId(h, 'DP500-A'), 'quarantined')).toBe(0)

    /* ---- Day-2 expense from the open drawer. ---- */
    const expense2 = await post(h, s.owner, '/api/expenses', {
      category: 'Cleaning and consumables',
      amountPaise: 12000,
      paidTo: 'Synthetic Supplies Co',
      note: 'Seven-day exercise day 2',
      idempotencyKey: 'sd-d2-expense',
    })
    expect(expense2.status).toBe(200)
    expect(expense2.body.expense).toMatchObject({ category: 'Cleaning and consumables', amountPaise: 12000 })
    expectedCash -= 12000
    expect(expense2.body.expectedCashPaise).toBe(expectedCash)
    expect(expense2.body.shiftId).toBe(shift2)

    /* ---- Daily close 2: opening 150,000 + 15,000 - 3,001 - 12,000 = 149,999. ---- */
    const summary2 = await get(h, s.owner, `/api/shifts/${shift2}/summary`)
    expect(summary2.status).toBe(200)
    expect(summary2.body).toMatchObject({
      openingCashPaise: openingCash,
      netCashMovementsPaise: -1,
      expectedCashPaise: expectedCash,
      refundsPaise: 3001,
      expensesTotalPaise: 12000,
      salesCount: 1,
      totalSalesPaise: 15000,
    })
    expect(summary2.body.sales).toMatchObject({ count: 1, totalPaise: 15000, cogsPaise: 90 })
    expect(summary2.body.reconciliation).toMatchObject({ expenseRowsMatchCashMovements: true, postCloseChangeDetected: false })
    const close2 = await post(h, s.cashier, `/api/shifts/${shift2}/close`, { countedCashPaise: expectedCash, idempotencyKey: 'sd-d2-close' })
    expect(close2.status).toBe(200)
    expect(close2.body).toMatchObject({ expectedCashPaise: expectedCash, countedCashPaise: expectedCash, variancePaise: 0 })
    expect(close2.body.shift.status).toBe('closed')

    // Day-2 reports: sales one invoice, one cash refund, one received purchase, dues after the payments.
    const salesReport2 = await get(h, s.owner, `/api/reports/sales?from=${D[1]}&to=${D[1]}`)
    expect(salesReport2.status).toBe(200)
    expect(salesReport2.body.summary).toMatchObject({ count: 1, totalPaise: 15000, cogsPaise: 90 })
    expect(salesReport2.body.returns).toMatchObject({ count: 1, refundTotalPaise: 3001, cogsReversedPaise: 18 })
    expect(salesReport2.body.net).toMatchObject({ cogsPaise: 72, netSalesValuePaise: 11999 })
    const profit2 = await get(h, s.owner, `/api/reports/profit?from=${D[1]}&to=${D[1]}`)
    expect(profit2.body).toMatchObject({ cogsPaise: 72, grossProfitPaise: salesReport2.body.net.grossProfitPaise, missingCostFlag: false })
    const tax2 = await get(h, s.owner, `/api/reports/tax?from=${D[1]}&to=${D[1]}`)
    expect(tax2.status).toBe(200)
    expect(tax2.body.reconciliation.reconciles).toBe(true)
    expect(tax2.body.registers.sales.rows).toHaveLength(1)
    expect(tax2.body.registers.returns.rows).toHaveLength(1)
    expect(tax2.body.registers.purchases.rows).toHaveLength(1)
    expect(tax2.body.registers.purchases.totals).toMatchObject({ taxablePaise: 13000, taxPaise: 1560, totalPaise: 14560 })
    const dash2 = await get(h, s.owner, `/api/reports/dashboard?date=${D[1]}`)
    expect(dash2.status).toBe(200)
    expect(dash2.body.sales).toMatchObject({ count: 1, totalPaise: 15000, cogsPaise: 90 })
    expect(dash2.body.collections).toMatchObject({
      totalPaise: 35000, // 15,000 confirmed cash tender + 20,000 bank customer receipt
      confirmedTenderCollectionsPaise: 15000,
      customerPaymentsPaise: 20000,
      customerPaymentCount: 1,
    })
    expect(dash2.body.customerDuesPaise).toBe(33400)
    expect(dash2.body.supplierDuesPaise).toBe(14560)
    expect(dash2.body.openShift).toBeNull()
    expect((await get(h, s.accountant, `/api/ledger/aging?partyType=supplier&asOf=${D[1]}`)).body.totalOutstandingPaise).toBe(14560)
    expect((await get(h, s.accountant, `/api/ledger/aging?partyType=customer&asOf=${D[1]}`)).body.totalOutstandingPaise).toBe(33400)
    const inventory2 = await get(h, s.owner, `/api/reports/inventory?asOf=${D[1]}`)
    expect(inventory2.status).toBe(200)
    expect(inventory2.body.movementSummary.reconciles).toBe(true)
    expect(inventory2.body.lots.find((l: { batchNo: string }) => l.batchNo === 'SD250-D2')).toMatchObject({ totalQtyBase: 12, costValuePaise: 13000 })
    expect(inventory2.body.lots.find((l: { batchNo: string }) => l.batchNo === 'AZ250-A').states.saleable).toBe(30)


    // ════════════════════════════════════════════════════════════════════════
    // NIGHT 2 → DAY 3 — 2026-12-24: restart, a Schedule-X safety block, a
    // second credit Rx sale, a FEFO sale spanning both PARA-500 lots, expense,
    // part payment of the new supplier bill, reorder re-check, close.
    // ════════════════════════════════════════════════════════════════════════
    h = await restart(h, new Date(`${D[2]}T09:00:00.000Z`))
    assertIntegrity(h.db)
    s = await loginRoles(h, ['owner', 'cashier', 'pharmacist', 'accountant'])
    await beginDay(h, s.owner, D[2], `${D[2]}T09:00:00.000Z`)
    const opened3 = await post(h, s.cashier, '/api/shifts/open', { openingCashPaise: 120000, notes: 'Seven-day exercise day 3', idempotencyKey: 'sd-d3-open' })
    expect(opened3.status).toBe(200)
    const shift3 = opened3.body.shift.id as string
    openingCash = 120000
    expectedCash = 120000

    /* ---- Rx 3 (Schedule H, Azith 500): a second credit sale after the restart. ---- */
    const rx3 = await post(h, s.pharmacist, '/api/prescriptions', {
      patient: { name: 'Seven Day Patient Three', age: 56, gender: 'M', phone: '9000000703', address: '4 Exercise Road' },
      prescriber: { name: 'Dr Seven Day', regNo: 'REG-7D-001', address: '2 Exercise Clinic' },
      rxDate: '2026-12-23',
      reference: 'SD-RX-003',
      lines: [{ productId: pAzith500, authorizedQtyBase: 10, prescribedText: 'Demo Azith 500 — 2 strips' }],
    })
    expect(rx3.status).toBe(200)
    const rx3Id = rx3.body.id as string
    expect((await post(h, s.pharmacist, `/api/prescriptions/${rx3Id}/verify`, {})).status).toBe(200)
    const azith500Credit = await post(h, s.cashier, '/api/sales', {
      idempotencyKey: 'sd-d3-azith500-credit',
      customerId: creditCustomer,
      prescriptionId: rx3Id,
      items: [{ productId: pAzith500, unitCode: 'pack', qtyUnits: 2 }],
      tenders: [{ mode: 'credit', amountPaise: 24000 }],
    })
    expect(azith500Credit.status).toBe(200)
    expect(azith500Credit.body.sale).toMatchObject({ invoice_no: 'DEMO0006', total_paise: 24000, cogs_paise: 72 })
    expect(stateQty(h.db, lotId(h, 'AZ500-A'), 'saleable')).toBe(30)

    /* ---- Safety: Schedule X is blocked at commit even with a verified prescription. ---- */
    const rxX = await post(h, s.pharmacist, '/api/prescriptions', {
      patient: { name: 'Seven Day Patient X', age: 40, gender: 'F', phone: '9000000704', address: '5 Exercise Road' },
      prescriber: { name: 'Dr Seven Day', regNo: 'REG-7D-001', address: '2 Exercise Clinic' },
      rxDate: '2026-12-23',
      reference: 'SD-RX-X',
      lines: [{ productId: productId(h, 'DEMO-CTRL-X'), authorizedQtyBase: 10, prescribedText: 'Demo Sedacare X — 1 strip' }],
    })
    expect(rxX.status).toBe(200)
    expect((await post(h, s.pharmacist, `/api/prescriptions/${rxX.body.id}/verify`, {})).status).toBe(200)
    const blockedX = await post(h, s.cashier, '/api/sales', {
      idempotencyKey: 'sd-d3-ctrl-x-blocked',
      customerId: creditCustomer,
      prescriptionId: rxX.body.id,
      items: [{ productId: productId(h, 'DEMO-CTRL-X'), unitCode: 'pack', qtyUnits: 1 }],
      tenders: [{ mode: 'credit', amountPaise: 5000 }],
    })
    expect(blockedX.status).toBe(409)
    expect(blockedX.body.error.code).toBe('PRODUCT_BLOCKED')
    expect(blockedX.body.error.details).toMatchObject({ schedule: 'x', reason: 'SCHEDULE_X_UNSUPPORTED' })
    expect(stateQty(h.db, lotId(h, 'SX-01'), 'saleable')).toBe(20)
    expect(count(h.db, "SELECT COUNT(*) FROM sales WHERE status = 'posted' AND idempotency_key = 'sd-d3-ctrl-x-blocked'")).toBe(0)

    /* ---- FEFO sale across both PARA-500 lots: 5 packs from DP500-A (expiry 2027-02-28) + 3 from DP500-B. ---- */
    const fefoSale = await post(h, s.cashier, '/api/sales', {
      idempotencyKey: 'sd-d3-fefo-sale',
      items: [{ productId: pPara500, unitCode: 'pack', qtyUnits: 8 }],
      tenders: [{ mode: 'cash', amountPaise: 24600, tenderedPaise: 25000 }],
    })
    expect(fefoSale.status).toBe(200)
    expect(fefoSale.body.warnings).toEqual([])
    expect(fefoSale.body.sale).toMatchObject({ invoice_no: 'DEMO0007', gross_paise: 24600, total_paise: 24600, cogs_paise: 147 })
    expect(fefoSale.body.tenders[0]).toMatchObject({ mode: 'cash', amount_paise: 24600, tendered_paise: 25000, change_paise: 400 })
    expect(fefoSale.body.lines[0].lots.map((l: { lot_id: string; qty_base: number; cogs_paise: number }) => [l.lot_id, l.qty_base, l.cogs_paise])).toEqual([
      [lotId(h, 'DP500-A'), 50, 90],
      [lotId(h, 'DP500-B'), 30, 57],
    ])
    expectedCash += 24600
    expect(stateQty(h.db, lotId(h, 'DP500-A'), 'saleable')).toBe(0)
    expect(stateQty(h.db, lotId(h, 'DP500-B'), 'saleable')).toBe(70)

    /* ---- Expense and a part payment of the day-2 supplier bill. ---- */
    const expense3 = await post(h, s.owner, '/api/expenses', {
      category: 'Electricity',
      amountPaise: 8000,
      paidTo: 'Synthetic State Electricity Board',
      note: 'Seven-day exercise day 3',
      idempotencyKey: 'sd-d3-expense',
    })
    expect(expense3.status).toBe(200)
    expectedCash -= 8000

    const supplierLedger3 = await get(h, s.accountant, `/api/ledger/supplier/${sup1}`)
    const purchase2Entry = supplierLedger3.body.entries.find((e: { docType: string; docId: string }) => e.docType === 'purchase' && e.docId === purchase2Id)
    expect(purchase2Entry).toMatchObject({ amountPaise: 14560, outstandingPaise: 14560 })
    const supplierPay2 = await post(h, s.accountant, '/api/payments', {
      partyType: 'supplier',
      partyId: sup1,
      amountPaise: 10000,
      mode: 'bank',
      reference: 'SD-D3-NEFT-01',
      allocations: [{ entryId: purchase2Entry.id, amountPaise: 10000 }],
      idempotencyKey: 'sd-d3-supplier-pay',
    })
    expect(supplierPay2.status).toBe(200)
    expect(supplierPay2.body).toMatchObject({ allocatedPaise: 10000, unappliedPaise: 0, ledgerBalancePaise: 4560 })
    expect((await get(h, s.accountant, `/api/ledger/supplier/${sup1}`)).body).toMatchObject({ totalOutstandingPaise: 4560, totalBalancePaise: 4560, reconciles: true })

    /* ---- Reorder state after the receipt: the recommendation is cleared. ---- */
    const proposalAfterReceiptD3 = (await get(h, s.owner, `/api/reorder/proposals?productId=${pAzith250}`)).body.items[0]
    expect(proposalAfterReceiptD3).toMatchObject({ onHand: 42, inbound: 0, shortageQty: 0, recommendedBase: 0 })
    expect((await get(h, s.owner, '/api/shortages?status=fulfilled')).body.items.map((x: { id: string }) => x.id)).toContain(shortageId)

    /* ---- Daily close 3: 120,000 + 24,600 - 8,000 = 136,600. ---- */
    const summary3 = await get(h, s.owner, `/api/shifts/${shift3}/summary`)
    expect(summary3.status).toBe(200)
    expect(summary3.body).toMatchObject({ openingCashPaise: 120000, netCashMovementsPaise: 16600, expectedCashPaise: 136600, salesCount: 2, totalSalesPaise: 48600 })
    expect(summary3.body.sales).toMatchObject({ count: 2, totalPaise: 48600, cogsPaise: 219 })
    const close3 = await post(h, s.cashier, `/api/shifts/${shift3}/close`, { countedCashPaise: expectedCash, idempotencyKey: 'sd-d3-close' })
    expect(close3.status).toBe(200)
    expect(close3.body).toMatchObject({ expectedCashPaise: expectedCash, countedCashPaise: expectedCash, variancePaise: 0 })

    const salesReport3 = await get(h, s.owner, `/api/reports/sales?from=${D[2]}&to=${D[2]}`)
    expect(salesReport3.body.summary).toMatchObject({ count: 2, totalPaise: 48600, cogsPaise: 219 })
    expect(salesReport3.body.returns.count).toBe(0)
    const tax3 = await get(h, s.owner, `/api/reports/tax?from=${D[2]}&to=${D[2]}`)
    expect(tax3.body.reconciliation.reconciles).toBe(true)
    expect(tax3.body.registers.sales.rows).toHaveLength(2)
    const dash3 = await get(h, s.owner, `/api/reports/dashboard?date=${D[2]}`)
    expect(dash3.body.sales).toMatchObject({ count: 2, totalPaise: 48600 })
    expect(dash3.body.collections).toMatchObject({ totalPaise: 24600, confirmedTenderCollectionsPaise: 24600, customerPaymentsPaise: 0 })
    expect(dash3.body.customerDuesPaise).toBe(57400)
    expect(dash3.body.supplierDuesPaise).toBe(4560)
    expect((await get(h, s.accountant, `/api/ledger/customer/${creditCustomer}`)).body).toMatchObject({ totalOutstandingPaise: 57400, totalBalancePaise: 57400, reconciles: true })


    // ════════════════════════════════════════════════════════════════════════
    // NIGHT 3 → DAY 4 — 2026-12-25: restart, two cash sales, an unexpected
    // mid-day restart (same session still valid, idempotent retry replay,
    // reprint after restart), expense, close with a deliberate ₹2 short and
    // a variance reason.
    // ════════════════════════════════════════════════════════════════════════
    h = await restart(h, new Date(`${D[3]}T09:00:00.000Z`))
    assertIntegrity(h.db)
    s = await loginRoles(h, ['owner', 'cashier', 'pharmacist', 'accountant'])
    await beginDay(h, s.owner, D[3], `${D[3]}T09:00:00.000Z`)
    const opened4 = await post(h, s.cashier, '/api/shifts/open', { openingCashPaise: 100000, notes: 'Seven-day exercise day 4', idempotencyKey: 'sd-d4-open' })
    expect(opened4.status).toBe(200)
    const shift4 = opened4.body.shift.id as string
    openingCash = 100000
    expectedCash = 100000

    // Two ordinary cash sales before the interruption: VITC 500 (3 packs) and PARA-650 (2 packs, FEFO from DP650-A).
    const d4VitcBody = {
      idempotencyKey: 'sd-d4-vitc-sale',
      items: [{ productId: pVitc, unitCode: 'pack', qtyUnits: 3 }],
      tenders: [{ mode: 'cash', amountPaise: 12600 }],
    }
    const d4Vitc = await post(h, s.cashier, '/api/sales', d4VitcBody)
    expect(d4Vitc.status).toBe(200)
    expect(d4Vitc.body.sale).toMatchObject({ invoice_no: 'DEMO0008', total_paise: 12600, cogs_paise: 63 })
    const d4VitcId = d4Vitc.body.sale.id as string
    expectedCash += 12600

    const d4Para650 = await post(h, s.cashier, '/api/sales', {
      idempotencyKey: 'sd-d4-para650-sale',
      items: [{ productId: pPara650, unitCode: 'pack', qtyUnits: 2 }],
      tenders: [{ mode: 'cash', amountPaise: 7200 }],
    })
    expect(d4Para650.status).toBe(200)
    expect(d4Para650.body.sale).toMatchObject({ invoice_no: 'DEMO0009', total_paise: 7200, cogs_paise: 42 })
    expect(d4Para650.body.lines[0].lots).toEqual([expect.objectContaining({ lot_id: lotId(h, 'DP650-A'), qty_base: 20 })])
    expectedCash += 7200
    expect(stateQty(h.db, lotId(h, 'DP650-A'), 'saleable')).toBe(60)

    // ---- Unexpected restart in the middle of the day: same DB dir, two hours later. ----
    const salesBeforeRestart = count(h.db, 'SELECT COUNT(*) FROM sales')
    const movementsBeforeRestart = count(h.db, 'SELECT COUNT(*) FROM stock_movements')
    const cashRowsBeforeRestart = count(h.db, 'SELECT COUNT(*) FROM cash_movements')
    h = await restart(h, new Date(`${D[3]}T11:00:00.000Z`))
    assertIntegrity(h.db)
    // The same local session is still valid (well inside its 12h TTL): no re-login needed after the interruption.
    const liveSession = await request(h.app).get('/api/auth/session').set('Cookie', s.cashier.cookie)
    expect(liveSession.status).toBe(200)
    expect(liveSession.body).toMatchObject({ authenticated: true })
    expect(liveSession.body.user).toMatchObject({ username: 'cashier' })
    expect(liveSession.body.store.businessDate).toBe(D[3])
    const shiftAfterRestart = await get(h, s.cashier, '/api/shifts/current')
    expect(shiftAfterRestart.body).toMatchObject({ expectedCashPaise: expectedCash })
    expect(shiftAfterRestart.body.shift.id).toBe(shift4)
    expect((await get(h, s.owner, `/api/sales?date=${D[3]}`)).body.total).toBe(2)

    // Idempotent retry after the restart must replay the original sale, not post a second one.
    const replay = await post(h, s.cashier, '/api/sales', d4VitcBody)
    expect(replay.status).toBe(200)
    expect(replay.body.sale.id).toBe(d4VitcId)
    expect(replay.body.sale.invoice_no).toBe('DEMO0008')
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(salesBeforeRestart)
    expect(count(h.db, 'SELECT COUNT(*) FROM stock_movements')).toBe(movementsBeforeRestart)
    expect(count(h.db, 'SELECT COUNT(*) FROM cash_movements')).toBe(cashRowsBeforeRestart)
    expect(stateQty(h.db, lotId(h, 'VC-A'), 'saleable')).toBe(100)

    // The print trail also survived: a reprint after the restart still resolves the same invoice.
    const reprintAfterRestart = await post(h, s.cashier, `/api/sales/${d4VitcId}/reprint`, { format: 'json', note: 'Reprint after the mid-day restart' })
    expect(reprintAfterRestart.status).toBe(200)
    expect(reprintAfterRestart.body.printEventId).toBeTruthy()
    expect(reprintAfterRestart.body.receipt.invoice.no).toBe('DEMO0008')
    // This is the first print event for the sale; the next reprint is flagged as a reprint (count 1).
    const reprintAgain = await post(h, s.cashier, `/api/sales/${d4VitcId}/reprint`, { format: 'json' })
    expect(reprintAgain.status).toBe(200)
    expect(reprintAgain.body.reprintCount).toBe(1)
    expect(reprintAgain.body.receipt.reprint).toBe(true)
    expect(count(h.db, "SELECT COUNT(*) FROM print_events WHERE sale_id = ? AND action = 'reprint'", d4VitcId)).toBe(2)

    /* ---- Post-restart expense and a close with a deliberate ₹2 shortfall. ---- */
    const expense4 = await post(h, s.owner, '/api/expenses', {
      category: 'Refreshments',
      amountPaise: 5000,
      paidTo: 'Synthetic Tea Stall',
      note: 'Seven-day exercise day 4',
      idempotencyKey: 'sd-d4-expense',
    })
    expect(expense4.status).toBe(200)
    expectedCash -= 5000
    const counted4 = expectedCash - 200
    const close4 = await post(h, s.cashier, `/api/shifts/${shift4}/close`, {
      countedCashPaise: counted4,
      varianceReason: 'Short by ₹2 at physical count',
      idempotencyKey: 'sd-d4-close',
    })
    expect(close4.status).toBe(200)
    expect(close4.body).toMatchObject({ expectedCashPaise: expectedCash, countedCashPaise: counted4, variancePaise: -200 })
    expect(close4.body.shift).toMatchObject({ status: 'closed', varianceReason: 'Short by ₹2 at physical count' })
    expect(close4.body.computedExpectedCashPaise).toBe(expectedCash)
    expect(close4.body.reconciliation.postCloseChangeDetected).toBe(false)
    const summary4 = await get(h, s.owner, `/api/shifts/${shift4}/summary`)
    expect(summary4.body).toMatchObject({ expectedCashPaise: expectedCash, computedExpectedCashPaise: expectedCash, countedCashPaise: counted4, variancePaise: -200, salesCount: 2, totalSalesPaise: 19800 })
    expect(summary4.body.reconciliation.postCloseChangeDetected).toBe(false)
    expect((await get(h, s.owner, '/api/shifts?status=closed')).body.items.length).toBe(4)

    const salesReport4 = await get(h, s.owner, `/api/reports/sales?from=${D[3]}&to=${D[3]}`)
    expect(salesReport4.body.summary).toMatchObject({ count: 2, totalPaise: 19800, cogsPaise: 105 })
    const tax4 = await get(h, s.owner, `/api/reports/tax?from=${D[3]}&to=${D[3]}`)
    expect(tax4.body.reconciliation.reconciles).toBe(true)
    expect(tax4.body.registers.sales.rows).toHaveLength(2)
    const dash4 = await get(h, s.owner, `/api/reports/dashboard?date=${D[3]}`)
    expect(dash4.body.sales).toMatchObject({ count: 2, totalPaise: 19800, cogsPaise: 105 })
    expect(dash4.body.collections).toMatchObject({ totalPaise: 19800, confirmedTenderCollectionsPaise: 19800 })
    expect(dash4.body.customerDuesPaise).toBe(57400)
    expect(dash4.body.supplierDuesPaise).toBe(4560)
    expect(dash4.body.openShift).toBeNull()


    // ════════════════════════════════════════════════════════════════════════
    // NIGHT 4 → DAY 5 — 2026-12-26: restart, a new cashier signs in, a split
    // cash + pending-UPI sale is confirmed, a second cash sale by that user,
    // customer and supplier payments, rent expense, close.
    // ════════════════════════════════════════════════════════════════════════
    h = await restart(h, new Date(`${D[4]}T09:00:00.000Z`))
    assertIntegrity(h.db)
    s = await loginRoles(h, ['owner', 'cashier', 'pharmacist', 'accountant'])
    await beginDay(h, s.owner, D[4], `${D[4]}T09:00:00.000Z`)
    // The cashier account created on day 1 can sign in locally after the restart.
    const counter2 = await login(h.app, 'counter2', 'Counter2#2026')
    expect(counter2.body.user).toMatchObject({ username: 'counter2' })
    expect(counter2.body.user.roles).toEqual(['cashier'])
    const opened5 = await post(h, s.cashier, '/api/shifts/open', { openingCashPaise: 180000, notes: 'Seven-day exercise day 5', idempotencyKey: 'sd-d5-open' })
    expect(opened5.status).toBe(200)
    const shift5 = opened5.body.shift.id as string
    openingCash = 180000
    expectedCash = 180000

    /* ---- Split cash + pending UPI sale: only the cash part reaches the drawer; ₹140 UPI is pending. ---- */
    const syrupSale = await post(h, s.cashier, '/api/sales', {
      idempotencyKey: 'sd-d5-syrup-sale',
      items: [{ productId: pSyrup, unitCode: 'bottle', qtyUnits: 2 }],
      tenders: [
        { mode: 'cash', amountPaise: 8000, tenderedPaise: 8000 },
        { mode: 'upi', amountPaise: 14000, reference: 'SD-D5-UPI-1' },
      ],
    })
    expect(syrupSale.status).toBe(200)
    expect(syrupSale.body.sale).toMatchObject({ invoice_no: 'DEMO0010', total_paise: 22000, cogs_paise: 13 })
    expect(syrupSale.body.tenders.map((t: { mode: string; status: string; amount_paise: number }) => [t.mode, t.status, t.amount_paise])).toEqual([
      ['cash', 'confirmed', 8000],
      ['upi', 'pending', 14000],
    ])
    expect(syrupSale.body.warnings).toEqual([expect.objectContaining({ code: 'PENDING_TENDER', mode: 'upi', amountPaise: 14000 })])
    const upiTenderId = syrupSale.body.tenders.find((t: { mode: string }) => t.mode === 'upi').id as string
    expectedCash += 8000

    // A second cash sale is rung up by the newly created counter2 user: 2 packs of PARA-500 at the DP500-B MRP (₹32).
    const counterSale = await post(h, counter2, '/api/sales', {
      idempotencyKey: 'sd-d5-counter2-sale',
      items: [{ productId: pPara500, unitCode: 'pack', qtyUnits: 2 }],
      tenders: [{ mode: 'cash', amountPaise: 6400 }],
    })
    expect(counterSale.status).toBe(200)
    expect(counterSale.body.sale).toMatchObject({ invoice_no: 'DEMO0011', total_paise: 6400, cogs_paise: 38 })
    expect(counterSale.body.lines[0].lots).toEqual([expect.objectContaining({ lot_id: lotId(h, 'DP500-B'), qty_base: 20 })])
    expect(counterSale.body.sale.created_by).toBe(counter2.body.user.id)
    expectedCash += 6400

    // Before the UPI is confirmed: the pending ₹140 is visible everywhere and excluded from cash/collections.
    const pendingSummary = await get(h, s.owner, `/api/shifts/${shift5}/summary`)
    expect(pendingSummary.body).toMatchObject({ expectedCashPaise: expectedCash, netCashMovementsPaise: 14400 })
    expect(pendingSummary.body.pendingDigital).toMatchObject({ count: 1, amountPaise: 14000, excludedFromCash: true })
    const pendingDash = await get(h, s.owner, `/api/reports/dashboard?date=${D[4]}`)
    expect(pendingDash.body.pendingDigital).toMatchObject({ count: 1, amountPaise: 14000 })
    expect(pendingDash.body.collections).toMatchObject({ totalPaise: 14400, confirmedTenderCollectionsPaise: 14400 })
    expect((await get(h, s.owner, `/api/tenders?pendingDigital=1&date=${D[4]}`)).body).toMatchObject({ total: 1 })

    // Confirm the UPI receipt: no cash movement is created, but it becomes a confirmed digital collection.
    const confirmUpi = await post(h, s.cashier, `/api/tenders/${upiTenderId}/confirm`, { reference: 'SD-D5-UPI-REF', note: 'Settled on the UPI app' })
    expect(confirmUpi.status).toBe(200)
    expect(confirmUpi.body.tender).toMatchObject({ status: 'confirmed', provider_status: 'manual_confirmed', reference: 'SD-D5-UPI-REF' })
    expect(confirmUpi.body.events.map((e: { action: string }) => e.action)).toEqual(['recorded', 'confirmed'])
    expect((await get(h, s.owner, `/api/shifts/${shift5}/summary`)).body.pendingDigital).toMatchObject({ count: 0, amountPaise: 0 })
    expect((await get(h, s.owner, `/api/shifts/${shift5}/summary`)).body.expectedCashPaise).toBe(expectedCash)
    expect((await get(h, s.owner, `/api/tenders?pendingDigital=1&date=${D[4]}`)).body.total).toBe(0)

    /* ---- Customer receipt: ₹150 off the day-3 Azith 500 invoice. ---- */
    const customerLedger5 = await get(h, s.accountant, `/api/ledger/customer/${creditCustomer}`)
    const invoice6 = customerLedger5.body.entries.find((e: { docNo: string }) => e.docNo === 'DEMO0006')
    expect(invoice6).toMatchObject({ amountPaise: 24000, outstandingPaise: 24000 })
    const customerReceipt2 = await post(h, s.accountant, '/api/payments', {
      partyType: 'customer',
      partyId: creditCustomer,
      amountPaise: 15000,
      mode: 'bank',
      reference: 'SD-D5-UPI-02',
      allocations: [{ entryId: invoice6.id, amountPaise: 15000 }],
      idempotencyKey: 'sd-d5-customer-receipt',
    })
    expect(customerReceipt2.status).toBe(200)
    expect(customerReceipt2.body).toMatchObject({ allocatedPaise: 15000, unappliedPaise: 0, ledgerBalancePaise: 42400 })
    expect((await get(h, s.accountant, `/api/ledger/customer/${creditCustomer}`)).body).toMatchObject({ totalOutstandingPaise: 42400, totalBalancePaise: 42400, reconciles: true })

    /* ---- Supplier payment: clear the remaining ₹45.60 on the day-2 bill. ---- */
    const supplierLedger5 = await get(h, s.accountant, `/api/ledger/supplier/${sup1}`)
    const remainingBill = supplierLedger5.body.entries.find((e: { docType: string; docId: string }) => e.docType === 'purchase' && e.docId === purchase2Id)
    expect(remainingBill).toMatchObject({ outstandingPaise: 4560 })
    const supplierPay3 = await post(h, s.accountant, '/api/payments', {
      partyType: 'supplier',
      partyId: sup1,
      amountPaise: 4560,
      mode: 'bank',
      reference: 'SD-D5-NEFT-01',
      allocations: [{ entryId: remainingBill.id, amountPaise: 4560 }],
      idempotencyKey: 'sd-d5-supplier-pay',
    })
    expect(supplierPay3.status).toBe(200)
    expect(supplierPay3.body).toMatchObject({ allocatedPaise: 4560, unappliedPaise: 0, ledgerBalancePaise: 0 })
    expect((await get(h, s.accountant, `/api/ledger/supplier/${sup1}`)).body).toMatchObject({ totalOutstandingPaise: 0, totalBalancePaise: 0, totalUnappliedPaise: 0, reconciles: true })
    expect((await get(h, s.accountant, `/api/ledger/aging?partyType=supplier&asOf=${D[4]}`)).body).toMatchObject({ totalOutstandingPaise: 0, parties: [] })

    /* ---- Rent expense and close 5: 180,000 + 8,000 + 6,400 - 30,000 = 164,400. ---- */
    const expense5 = await post(h, s.owner, '/api/expenses', {
      category: 'Shop rent',
      amountPaise: 30000,
      paidTo: 'Synthetic Landlord',
      note: 'Seven-day exercise day 5',
      idempotencyKey: 'sd-d5-expense',
    })
    expect(expense5.status).toBe(200)
    expectedCash -= 30000
    const summary5 = await get(h, s.owner, `/api/shifts/${shift5}/summary`)
    expect(summary5.body).toMatchObject({ openingCashPaise: 180000, netCashMovementsPaise: -15600, expectedCashPaise: expectedCash, salesCount: 2, totalSalesPaise: 28400 })
    expect(summary5.body.sales).toMatchObject({ count: 2, totalPaise: 28400, cogsPaise: 51 })
    expect(summary5.body.pendingDigital).toMatchObject({ count: 0, amountPaise: 0 })
    const close5 = await post(h, s.cashier, `/api/shifts/${shift5}/close`, { countedCashPaise: expectedCash, idempotencyKey: 'sd-d5-close' })
    expect(close5.status).toBe(200)
    expect(close5.body).toMatchObject({ expectedCashPaise: expectedCash, countedCashPaise: expectedCash, variancePaise: 0 })

    const salesReport5 = await get(h, s.owner, `/api/reports/sales?from=${D[4]}&to=${D[4]}`)
    expect(salesReport5.body.summary).toMatchObject({ count: 2, totalPaise: 28400, cogsPaise: 51 })
    expect(salesReport5.body.byMode).toEqual(expect.arrayContaining([
      expect.objectContaining({ mode: 'cash', confirmedPaise: 14400 }),
      expect.objectContaining({ mode: 'upi', confirmedPaise: 14000 }),
    ]))
    const dash5 = await get(h, s.owner, `/api/reports/dashboard?date=${D[4]}`)
    expect(dash5.body.sales).toMatchObject({ count: 2, totalPaise: 28400 })
    expect(dash5.body.collections).toMatchObject({
      totalPaise: 43400, // 8,000 cash + 14,000 confirmed UPI + 6,400 cash + 15,000 bank customer receipt
      confirmedTenderCollectionsPaise: 28400,
      customerPaymentsPaise: 15000,
      customerPaymentCount: 1,
    })
    expect(dash5.body.pendingDigital).toMatchObject({ count: 0, amountPaise: 0 })
    expect(dash5.body.customerDuesPaise).toBe(42400)
    expect(dash5.body.supplierDuesPaise).toBe(0)
    expect(dash5.body.openShift).toBeNull()
    const tax5 = await get(h, s.owner, `/api/reports/tax?from=${D[4]}&to=${D[4]}`)
    expect(tax5.body.reconciliation.reconciles).toBe(true)
    expect(tax5.body.registers.sales.rows).toHaveLength(2)


    // ════════════════════════════════════════════════════════════════════════
    // NIGHT 5 → DAY 6 — 2026-12-27: restart, a second-supplier receipt, a
    // Schedule H1 sale and full cash return with a pharmacist "disposed"
    // disposition, a second Azith 250 credit sale, a PARA-650 cash sale, expense
    // and close.
    // ════════════════════════════════════════════════════════════════════════
    h = await restart(h, new Date(`${D[5]}T09:00:00.000Z`))
    assertIntegrity(h.db)
    s = await loginRoles(h, ['owner', 'cashier', 'pharmacist', 'accountant'])
    await beginDay(h, s.owner, D[5], `${D[5]}T09:00:00.000Z`)
    const opened6 = await post(h, s.cashier, '/api/shifts/open', { openingCashPaise: 160000, notes: 'Seven-day exercise day 6', idempotencyKey: 'sd-d6-open' })
    expect(opened6.status).toBe(200)
    const shift6 = opened6.body.shift.id as string
    openingCash = 160000
    expectedCash = 160000

    /* ---- A second supplier (SUP-02) delivers VITC-500: one new lot, one new payable. ---- */
    const purchase3 = await post(h, s.owner, '/api/purchases', {
      supplierId: sup2,
      invoiceNo: 'SD-D6-PUR-01',
      invoiceDate: D[5],
      paymentMode: 'credit',
      lines: [
        {
          productId: pVitc,
          batchNo: 'SDVC-D6',
          expiryDate: '2028-01-31',
          qtyUnits: 5,
          unitCode: 'pack',
          ptrPaise: 2600,
          mrpPaise: 4200,
          taxRateBp: 1200,
        },
      ],
    })
    expect(purchase3.status).toBe(200)
    expect(purchase3.body.validation.valid).toBe(true)
    expect(purchase3.body.purchase).toMatchObject({ taxable_paise: 13000, tax_paise: 1560, total_paise: 14560 })
    const purchase3Id = purchase3.body.purchase.id as string
    const posted3 = await post(h, s.owner, `/api/purchases/${purchase3Id}/post`, { idempotencyKey: 'sd-d6-pur-post' })
    expect(posted3.status).toBe(200)
    expect(posted3.body.lots[0]).toMatchObject({ batch_no: 'SDVC-D6', received_base_qty: 50, landed_cost_micros: 260000000 })
    expect(stateQty(h.db, lotId(h, 'SDVC-D6'), 'saleable')).toBe(50)
    expect((await get(h, s.accountant, `/api/ledger/supplier/${sup2}`)).body).toMatchObject({ totalOutstandingPaise: 14560, totalBalancePaise: 14560, reconciles: true })

    /* ---- Rx 4 (Schedule H1): one strip sold for cash, then fully returned and disposed by the pharmacist. ---- */
    const rx4 = await post(h, s.pharmacist, '/api/prescriptions', {
      patient: { name: 'Seven Day Patient Four', age: 29, gender: 'F', phone: '9000000705', address: '6 Exercise Road' },
      prescriber: { name: 'Dr Seven Day', regNo: 'REG-7D-001', address: '2 Exercise Clinic' },
      rxDate: '2026-12-26',
      reference: 'SD-RX-004',
      lines: [{ productId: pColdH1, authorizedQtyBase: 10, prescribedText: 'Demo ColdCare — 1 strip' }],
    })
    expect(rx4.status).toBe(200)
    expect((await post(h, s.pharmacist, `/api/prescriptions/${rx4.body.id}/verify`, {})).status).toBe(200)
    const h1Sale2 = await post(h, s.cashier, '/api/sales', {
      idempotencyKey: 'sd-d6-h1-sale',
      prescriptionId: rx4.body.id,
      items: [{ productId: pColdH1, unitCode: 'pack', qtyUnits: 1 }],
      tenders: [{ mode: 'cash', amountPaise: 6500 }],
    })
    expect(h1Sale2.status).toBe(200)
    expect(h1Sale2.body.sale).toMatchObject({ invoice_no: 'DEMO0012', total_paise: 6500, cogs_paise: 35 })
    const h1Sale2Id = h1Sale2.body.sale.id as string
    expectedCash += 6500
    expect(stateQty(h.db, lotId(h, 'CC-H1-A'), 'saleable')).toBe(20)
    const h1D6 = await get(h, s.pharmacist, `/api/h1-register?from=${D[5]}&to=${D[5]}`)
    expect(h1D6.body.count).toBe(1)
    expect(h1D6.body.items[0]).toMatchObject({ invoice_no: 'DEMO0012', quantity_base: 10, prescription_ref: 'SD-RX-004' })

    const h1Return = await post(h, s.cashier, `/api/sales/${h1Sale2Id}/returns`, {
      idempotencyKey: 'sd-d6-h1-return',
      items: [{ saleLineId: h1Sale2.body.lines[0].id, qtyBase: 10 }],
      reason: 'Patient returned the sealed strip',
      refundMode: 'cash',
    })
    expect(h1Return.status).toBe(200)
    // A full return reverses the invoice exactly: ₹65.00 and COGS ₹0.35.
    expect(h1Return.body.return).toMatchObject({ refund_total_paise: 6500, roundoff_reversed_paise: 0, cogs_reversed_paise: 35 })
    expect(h1Return.body.lines[0]).toMatchObject({ qty_base: 10, total_reversed_paise: 6500 })
    expectedCash -= 6500
    expect(stateQty(h.db, lotId(h, 'CC-H1-A'), 'quarantined')).toBe(10)
    const disposed6 = await post(h, s.pharmacist, `/api/sales/${h1Sale2Id}/returns/${h1Return.body.return.id}/dispositions`, {
      returnLotId: h1Return.body.lines[0].lots[0].id,
      decision: 'disposed',
      reason: 'Strip was opened; destroyed as clinical waste',
    })
    expect(disposed6.status).toBe(200)
    expect(disposed6.body.lines[0].lots[0]).toMatchObject({ disposition: 'disposed' })
    expect(stateQty(h.db, lotId(h, 'CC-H1-A'), 'saleable')).toBe(20)
    expect(stateQty(h.db, lotId(h, 'CC-H1-A'), 'quarantined')).toBe(0)
    expect(stateQty(h.db, lotId(h, 'CC-H1-A'), 'disposed')).toBe(10)

    /* ---- Rx 5 (Schedule H, Azith 250): 2 strips on credit; FEFO keeps using AZ250-A. ---- */
    const rx5 = await post(h, s.pharmacist, '/api/prescriptions', {
      patient: { name: 'Seven Day Patient Five', age: 36, gender: 'M', phone: '9000000706', address: '7 Exercise Road' },
      prescriber: { name: 'Dr Seven Day', regNo: 'REG-7D-001', address: '2 Exercise Clinic' },
      rxDate: '2026-12-26',
      reference: 'SD-RX-005',
      lines: [{ productId: pAzith250, authorizedQtyBase: 12, prescribedText: 'Demo Azith 250 — 2 strips' }],
    })
    expect(rx5.status).toBe(200)
    expect((await post(h, s.pharmacist, `/api/prescriptions/${rx5.body.id}/verify`, {})).status).toBe(200)
    const azithCredit2 = await post(h, s.cashier, '/api/sales', {
      idempotencyKey: 'sd-d6-azith-credit',
      customerId: creditCustomer,
      prescriptionId: rx5.body.id,
      items: [{ productId: pAzith250, unitCode: 'pack', qtyUnits: 2 }],
      tenders: [{ mode: 'credit', amountPaise: 18000 }],
    })
    expect(azithCredit2.status).toBe(200)
    expect(azithCredit2.body.sale).toMatchObject({ invoice_no: 'DEMO0013', total_paise: 18000, cogs_paise: 66 })
    expect(azithCredit2.body.lines[0].lots).toEqual([expect.objectContaining({ lot_id: lotId(h, 'AZ250-A'), qty_base: 12 })])
    expect(stateQty(h.db, lotId(h, 'AZ250-A'), 'saleable')).toBe(18)
    expect(stateQty(h.db, lotId(h, 'SD250-D2'), 'saleable')).toBe(12)
    // Outstanding: 42,400 + 18,000 = 60,400, still well under the ₹5,000 limit.
    expect((await get(h, s.accountant, `/api/ledger/customer/${creditCustomer}`)).body).toMatchObject({ totalOutstandingPaise: 60400, totalBalancePaise: 60400, reconciles: true })

    /* ---- Cash sale of PARA-650 (FEFO from DP650-A) and a courier expense. ---- */
    const d6Para650 = await post(h, s.cashier, '/api/sales', {
      idempotencyKey: 'sd-d6-para650-sale',
      items: [{ productId: pPara650, unitCode: 'pack', qtyUnits: 2 }],
      tenders: [{ mode: 'cash', amountPaise: 7200 }],
    })
    expect(d6Para650.status).toBe(200)
    expect(d6Para650.body.sale).toMatchObject({ invoice_no: 'DEMO0014', total_paise: 7200, cogs_paise: 42 })
    expect(d6Para650.body.lines[0].lots).toEqual([expect.objectContaining({ lot_id: lotId(h, 'DP650-A'), qty_base: 20 })])
    expectedCash += 7200
    expect(stateQty(h.db, lotId(h, 'DP650-A'), 'saleable')).toBe(40)

    const expense6 = await post(h, s.owner, '/api/expenses', {
      category: 'Courier',
      amountPaise: 4500,
      paidTo: 'Synthetic Courier',
      note: 'Seven-day exercise day 6',
      idempotencyKey: 'sd-d6-expense',
    })
    expect(expense6.status).toBe(200)
    expectedCash -= 4500

    /* ---- Daily close 6: 160,000 + 6,500 - 6,500 + 7,200 - 4,500 = 162,700. ---- */
    const summary6 = await get(h, s.owner, `/api/shifts/${shift6}/summary`)
    expect(summary6.status).toBe(200)
    expect(summary6.body).toMatchObject({ openingCashPaise: 160000, netCashMovementsPaise: 2700, expectedCashPaise: expectedCash, refundsPaise: 6500, salesCount: 3, totalSalesPaise: 31700 })
    expect(summary6.body.sales).toMatchObject({ count: 3, totalPaise: 31700, cogsPaise: 143 })
    const close6 = await post(h, s.cashier, `/api/shifts/${shift6}/close`, { countedCashPaise: expectedCash, idempotencyKey: 'sd-d6-close' })
    expect(close6.status).toBe(200)
    expect(close6.body).toMatchObject({ expectedCashPaise: expectedCash, countedCashPaise: expectedCash, variancePaise: 0 })

    const salesReport6 = await get(h, s.owner, `/api/reports/sales?from=${D[5]}&to=${D[5]}`)
    expect(salesReport6.body.summary).toMatchObject({ count: 3, totalPaise: 31700, cogsPaise: 143 })
    expect(salesReport6.body.returns).toMatchObject({ count: 1, refundTotalPaise: 6500, cogsReversedPaise: 35 })
    expect(salesReport6.body.net).toMatchObject({ cogsPaise: 108, netSalesValuePaise: 25200 })
    const profit6 = await get(h, s.owner, `/api/reports/profit?from=${D[5]}&to=${D[5]}`)
    expect(profit6.body).toMatchObject({ cogsPaise: 108, grossProfitPaise: salesReport6.body.net.grossProfitPaise, missingCostFlag: false })
    const tax6 = await get(h, s.owner, `/api/reports/tax?from=${D[5]}&to=${D[5]}`)
    expect(tax6.body.reconciliation.reconciles).toBe(true)
    expect(tax6.body.registers.sales.rows).toHaveLength(3)
    expect(tax6.body.registers.returns.rows).toHaveLength(1)
    expect(tax6.body.registers.purchases.rows).toHaveLength(1)
    const dash6 = await get(h, s.owner, `/api/reports/dashboard?date=${D[5]}`)
    expect(dash6.body.sales).toMatchObject({ count: 3, totalPaise: 31700 })
    expect(dash6.body.collections).toMatchObject({ totalPaise: 13700, confirmedTenderCollectionsPaise: 13700, customerPaymentsPaise: 0 })
    expect(dash6.body.customerDuesPaise).toBe(60400)
    expect(dash6.body.supplierDuesPaise).toBe(14560)
    expect(dash6.body.openShift).toBeNull()
    const inventory6 = await get(h, s.owner, `/api/reports/inventory?asOf=${D[5]}`)
    expect(inventory6.body.movementSummary.reconciles).toBe(true)
    expect(inventory6.body.lots.find((l: { batchNo: string }) => l.batchNo === 'CC-H1-A').states).toMatchObject({ saleable: 20, quarantined: 0, disposed: 10 })
    expect(inventory6.body.lots.find((l: { batchNo: string }) => l.batchNo === 'SDVC-D6')).toMatchObject({ totalQtyBase: 50, costValuePaise: 13000 })


    // ════════════════════════════════════════════════════════════════════════
    // NIGHT 6 → DAY 7 — 2026-12-28: restart, final cash + credit sales, settle
    // the SUP-02 bill, collect ₹200 from the credit customer, expense, close.
    // Then an evening restart and the whole-week reconciliation.
    // ════════════════════════════════════════════════════════════════════════
    h = await restart(h, new Date(`${D[6]}T09:00:00.000Z`))
    assertIntegrity(h.db)
    s = await loginRoles(h, ['owner', 'cashier', 'pharmacist', 'accountant'])
    await beginDay(h, s.owner, D[6], `${D[6]}T09:00:00.000Z`)
    const opened7 = await post(h, s.cashier, '/api/shifts/open', { openingCashPaise: 190000, notes: 'Seven-day exercise day 7', idempotencyKey: 'sd-d7-open' })
    expect(opened7.status).toBe(200)
    const shift7 = opened7.body.shift.id as string
    openingCash = 190000
    expectedCash = 190000

    /* ---- Last cash sale (4 packs PARA-500 from DP500-B) and last credit sale (4 packs VITC-500). ---- */
    const d7Cash = await post(h, s.cashier, '/api/sales', {
      idempotencyKey: 'sd-d7-para-sale',
      items: [{ productId: pPara500, unitCode: 'pack', qtyUnits: 4 }],
      tenders: [{ mode: 'cash', amountPaise: 12800, tenderedPaise: 13000 }],
    })
    expect(d7Cash.status).toBe(200)
    expect(d7Cash.body.sale).toMatchObject({ invoice_no: 'DEMO0015', total_paise: 12800, cogs_paise: 76 })
    expect(d7Cash.body.tenders[0]).toMatchObject({ change_paise: 200 })
    expectedCash += 12800
    expect(stateQty(h.db, lotId(h, 'DP500-B'), 'saleable')).toBe(10)

    const d7Credit = await post(h, s.cashier, '/api/sales', {
      idempotencyKey: 'sd-d7-vitc-credit',
      customerId: creditCustomer,
      items: [{ productId: pVitc, unitCode: 'pack', qtyUnits: 4 }],
      tenders: [{ mode: 'credit', amountPaise: 16800 }],
    })
    expect(d7Credit.status).toBe(200)
    expect(d7Credit.body.sale).toMatchObject({ invoice_no: 'DEMO0016', total_paise: 16800, cogs_paise: 84 })
    expect(d7Credit.body.lines[0].lots).toEqual([expect.objectContaining({ lot_id: lotId(h, 'VC-A'), qty_base: 40 })])
    expect(stateQty(h.db, lotId(h, 'VC-A'), 'saleable')).toBe(60)
    expect((await get(h, s.accountant, `/api/ledger/customer/${creditCustomer}`)).body).toMatchObject({ totalOutstandingPaise: 77200, totalBalancePaise: 77200, reconciles: true })

    /* ---- Settle the SUP-02 bill in full and collect ₹200 from the credit customer across two bills. ---- */
    const supplierLedger7 = await get(h, s.accountant, `/api/ledger/supplier/${sup2}`)
    const sup2Bill = supplierLedger7.body.entries.find((e: { docType: string; docId: string }) => e.docType === 'purchase' && e.docId === purchase3Id)
    expect(sup2Bill).toMatchObject({ amountPaise: 14560, outstandingPaise: 14560 })
    const supplierPay4 = await post(h, s.accountant, '/api/payments', {
      partyType: 'supplier',
      partyId: sup2,
      amountPaise: 14560,
      mode: 'bank',
      reference: 'SD-D7-NEFT-01',
      allocations: [{ entryId: sup2Bill.id, amountPaise: 14560 }],
      idempotencyKey: 'sd-d7-supplier-pay',
    })
    expect(supplierPay4.status).toBe(200)
    expect(supplierPay4.body).toMatchObject({ allocatedPaise: 14560, unappliedPaise: 0, ledgerBalancePaise: 0 })
    expect((await get(h, s.accountant, `/api/ledger/supplier/${sup2}`)).body).toMatchObject({ totalOutstandingPaise: 0, totalBalancePaise: 0, reconciles: true })

    const customerLedger7 = await get(h, s.accountant, `/api/ledger/customer/${creditCustomer}`)
    const d3Bill = customerLedger7.body.entries.find((e: { docNo: string }) => e.docNo === 'DEMO0006')
    const d6Bill = customerLedger7.body.entries.find((e: { docNo: string }) => e.docNo === 'DEMO0013')
    expect(d3Bill).toMatchObject({ outstandingPaise: 9000 })
    expect(d6Bill).toMatchObject({ outstandingPaise: 18000 })
    const customerReceipt3 = await post(h, s.accountant, '/api/payments', {
      partyType: 'customer',
      partyId: creditCustomer,
      amountPaise: 20000,
      mode: 'bank',
      reference: 'SD-D7-UPI-01',
      allocations: [
        { entryId: d3Bill.id, amountPaise: 9000 },
        { entryId: d6Bill.id, amountPaise: 11000 },
      ],
      idempotencyKey: 'sd-d7-customer-receipt',
    })
    expect(customerReceipt3.status).toBe(200)
    expect(customerReceipt3.body).toMatchObject({ allocatedPaise: 20000, unappliedPaise: 0, ledgerBalancePaise: 57200 })
    const customerLedgerFinal = await get(h, s.accountant, `/api/ledger/customer/${creditCustomer}`)
    expect(customerLedgerFinal.body).toMatchObject({ totalOutstandingPaise: 57200, totalBalancePaise: 57200, totalUnappliedPaise: 0, reconciles: true })
    expect(customerLedgerFinal.body.entries.find((e: { docNo: string }) => e.docNo === 'DEMO0006')).toMatchObject({ outstandingPaise: 0 })
    expect(customerLedgerFinal.body.entries.find((e: { docNo: string }) => e.docNo === 'DEMO0013')).toMatchObject({ outstandingPaise: 7000 })
    // 33,400 (DEMO0004) + 7,000 (DEMO0013) + 16,800 (DEMO0016) = 57,200.
    expect(customerLedgerFinal.body.entries.filter((e: { amountPaise: number }) => e.amountPaise > 0).reduce((sum: number, e: { outstandingPaise: number }) => sum + e.outstandingPaise, 0)).toBe(57200)

    /* ---- Final expense and close 7: 190,000 + 12,800 - 25,000 = 177,800. ---- */
    const expense7 = await post(h, s.owner, '/api/expenses', {
      category: 'Miscellaneous',
      amountPaise: 25000,
      paidTo: 'Synthetic Misc Supplies',
      note: 'Seven-day exercise day 7',
      idempotencyKey: 'sd-d7-expense',
    })
    expect(expense7.status).toBe(200)
    expectedCash -= 25000
    const summary7 = await get(h, s.owner, `/api/shifts/${shift7}/summary`)
    expect(summary7.body).toMatchObject({ openingCashPaise: 190000, netCashMovementsPaise: -12200, expectedCashPaise: expectedCash, salesCount: 2, totalSalesPaise: 29600 })
    expect(summary7.body.sales).toMatchObject({ count: 2, totalPaise: 29600, cogsPaise: 160 })
    const close7 = await post(h, s.cashier, `/api/shifts/${shift7}/close`, { countedCashPaise: expectedCash, idempotencyKey: 'sd-d7-close' })
    expect(close7.status).toBe(200)
    expect(close7.body).toMatchObject({ expectedCashPaise: expectedCash, countedCashPaise: expectedCash, variancePaise: 0 })

    const dash7 = await get(h, s.owner, `/api/reports/dashboard?date=${D[6]}`)
    expect(dash7.body.sales).toMatchObject({ count: 2, totalPaise: 29600, cogsPaise: 160 })
    expect(dash7.body.collections).toMatchObject({
      totalPaise: 32800, // 12,800 cash tender + 20,000 bank customer receipt
      confirmedTenderCollectionsPaise: 12800,
      customerPaymentsPaise: 20000,
      customerPaymentCount: 1,
    })
    expect(dash7.body.customerDuesPaise).toBe(57200)
    expect(dash7.body.supplierDuesPaise).toBe(0)
    expect(dash7.body.openShift).toBeNull()

    // ════════════════════════════════════════════════════════════════════════
    // EVENING RESTART + WHOLE-WEEK RECONCILIATION
    // ════════════════════════════════════════════════════════════════════════
    h = await restart(h, new Date(`${D[6]}T18:00:00.000Z`))
    assertIntegrity(h.db)
    // The day-7 session is still valid this evening (12h TTL); data and login both survive.
    const eveningSession = await request(h.app).get('/api/auth/session').set('Cookie', s.owner.cookie)
    expect(eveningSession.body).toMatchObject({ authenticated: true })
    expect(eveningSession.body.user).toMatchObject({ username: 'owner' })
    expect(eveningSession.body.store.businessDate).toBe(D[6])
    expect((await request(h.app).get('/api/health')).body).toMatchObject({ ok: true, service: 'pharmacy-poc', time: `${D[6]}T18:00:00.000Z` })

    // Settings, users and shifts survived the week: 7 closed shifts, one per day, and no open shift.
    const finalStore = await get(h, s.owner, '/api/store')
    expect(finalStore.body.store).toMatchObject({ name: 'Demo Chemist & Wellness', business_date: D[6], receipt_width: '58mm', phone: '020-0000-0700' })
    const finalUsers = await get(h, s.owner, '/api/users')
    expect(finalUsers.body.items).toHaveLength(6)
    expect(finalUsers.body.items.find((u: { username: string }) => u.username === 'counter2')).toMatchObject({ roles: ['cashier'] })
    const closedShifts = await get(h, s.owner, '/api/shifts?status=closed&limit=50')
    expect(closedShifts.status).toBe(200)
    expect(closedShifts.body.items).toHaveLength(7)
    expect(closedShifts.body.items.map((x: { id: string }) => x.id).sort()).toEqual([shift1, shift2, shift3, shift4, shift5, shift6, shift7].sort())
    expect(closedShifts.body.items.find((x: { id: string }) => x.id === shift4)).toMatchObject({ variancePaise: -200, varianceReason: 'Short by ₹2 at physical count' })
    expect((await get(h, s.owner, '/api/shifts/current')).body.shift).toBeNull()
    // Every closed shift still reports a clean, post-close-drift-free summary.
    for (const shiftId of [shift1, shift2, shift3, shift4, shift5, shift6, shift7]) {
      const sum = await get(h, s.owner, `/api/shifts/${shiftId}/summary`)
      expect(sum.status, `shift ${shiftId} summary`).toBe(200)
      expect(sum.body.shift.status).toBe('closed')
      expect(sum.body.reconciliation.postCloseChangeDetected).toBe(false)
      expect(sum.body.expectedCashPaise).toBe(sum.body.computedExpectedCashPaise)
    }

    // ---- Invoices: 16 sequential invoice numbers, 7 business dates, all posted. ----
    const allSales = await get(h, s.owner, '/api/sales?limit=100')
    expect(allSales.status).toBe(200)
    expect(allSales.body.total).toBe(16)
    expect(allSales.body.items.map((x: { invoice_no: string }) => x.invoice_no).sort()).toEqual(Array.from({ length: 16 }, (_, i) => `DEMO${String(i + 1).padStart(4, '0')}`))
    expect(allSales.body.items.every((x: { status: string }) => x.status === 'posted')).toBe(true)
    const perDay = [4, 1, 2, 2, 2, 3, 2]
    for (let i = 0; i < 7; i++) {
      const daySales = await get(h, s.owner, `/api/sales?date=${D[i]}&limit=100`)
      expect(daySales.body.total, `sales on ${D[i]}`).toBe(perDay[i])
      expect(daySales.body.items.every((x: { business_date: string }) => x.business_date === D[i])).toBe(true)
    }
    // The void path was never needed; a voided counter would have shown up here.
    expect(count(h.db, "SELECT COUNT(*) FROM sales WHERE status <> 'posted'")).toBe(0)

    // ---- Week-wide sales, returns, GST, COGS, profit and stock valuation. ----
    const weekSales = await get(h, s.owner, `/api/reports/sales?from=${D[0]}&to=${D[6]}`)
    expect(weekSales.status).toBe(200)
    expect(weekSales.body.summary).toMatchObject({ count: 16, grossPaise: 248500, totalPaise: 248500, cogsPaise: 1099, roundoffPaise: 0 })
    expect(weekSales.body.returns).toMatchObject({ count: 2, refundTotalPaise: 9501, cogsReversedPaise: 53 })
    expect(weekSales.body.net).toMatchObject({ cogsPaise: 1046, netSalesValuePaise: 238999 })
    // Returns and net sales reconcile back to the sale header.
    expect(weekSales.body.summary.totalPaise - weekSales.body.returns.refundTotalPaise).toBe(weekSales.body.net.netSalesValuePaise)
    expect(weekSales.body.summary.taxablePaise - weekSales.body.returns.taxableReversedPaise).toBe(weekSales.body.net.revenueExTaxPaise)
    expect(weekSales.body.summary.taxPaise - weekSales.body.returns.taxReversedPaise).toBe(weekSales.body.net.netTaxPaise)
    expect(weekSales.body.net.grossProfitPaise).toBe(weekSales.body.net.revenueExTaxPaise - 1046)

    const weekProfit = await get(h, s.owner, `/api/reports/profit?from=${D[0]}&to=${D[6]}`)
    expect(weekProfit.status).toBe(200)
    expect(weekProfit.body).toMatchObject({
      basis: 'accrual',
      revenueExTaxPaise: weekSales.body.net.revenueExTaxPaise,
      cogsPaise: 1046,
      grossProfitPaise: weekSales.body.net.grossProfitPaise,
      missingCostFlag: false,
      cogsComplete: true,
    })
    expect(weekProfit.body.sales).toMatchObject({ lineCount: 16, cogsPaise: 1099 })
    expect(weekProfit.body.returns).toMatchObject({ count: 2, cogsReversedPaise: 53, refundTotalPaise: 9501 })

    const weekTax = await get(h, s.owner, `/api/reports/tax?from=${D[0]}&to=${D[6]}`)
    expect(weekTax.status).toBe(200)
    expect(weekTax.body.reconciliation.reconciles).toBe(true)
    expect(weekTax.body.reconciliation.sales.reconciles).toBe(true)
    expect(weekTax.body.reconciliation.purchases.reconciles).toBe(true)
    expect(weekTax.body.reconciliation.returns.reconciles).toBe(true)
    expect(weekTax.body.registers.sales.rows).toHaveLength(16)
    expect(weekTax.body.registers.returns.rows).toHaveLength(2)
    expect(weekTax.body.registers.purchases.rows).toHaveLength(3)
    expect(weekTax.body.registers.purchases.totals).toMatchObject({ taxablePaise: 41000, taxPaise: 4920, totalPaise: 45920 })
    expect(weekTax.body.registers.sales.totals.taxablePaise).toBe(weekSales.body.summary.taxablePaise)
    expect(weekTax.body.registers.sales.totals.taxPaise).toBe(weekSales.body.summary.taxPaise)
    expect(weekTax.body.registers.returns.totals.taxablePaise).toBe(weekSales.body.returns.taxableReversedPaise)

    // Stock valuation closes the loop: opening cost + purchase taxable cost - net COGS = closing cost.
    const inventoryWeek = await get(h, s.owner, `/api/reports/inventory?asOf=${D[6]}`)
    expect(inventoryWeek.status).toBe(200)
    expect(inventoryWeek.body.movementSummary.reconciles).toBe(true)
    expect(inventoryWeek.body.totals.qtyBase).toBe(openingQty + 122 - (434 - 20))
    expect(inventoryWeek.body.totals.qtyBase).toBe(407)
    expect(inventoryWeek.body.totals.costValuePaise).toBe(openingCost + 41000 - 1046)
    expect(inventoryWeek.body.totals.quarantinedQtyBase).toBe(0)
    // Residual lot balances after seven days, including the disposed H1 strip and both returned units.
    const lotQty = (batch: string) => inventoryWeek.body.lots.find((l: { batchNo: string }) => l.batchNo === batch)
    // DP500-A is sold out on day 3; the report still lists the empty lot with zero balances.
    expect(lotQty('DP500-A')).toMatchObject({ totalQtyBase: 0 })
    expect(lotQty('DP500-A').states).toMatchObject({ saleable: 0, quarantined: 0, disposed: 0 })
    expect(lotQty('DP500-B')).toMatchObject({ totalQtyBase: 10 })
    expect(lotQty('DP650-A')).toMatchObject({ totalQtyBase: 40 })
    expect(lotQty('SD650-D1')).toMatchObject({ totalQtyBase: 60 })
    expect(lotQty('AZ250-A')).toMatchObject({ totalQtyBase: 18 })
    expect(lotQty('SD250-D2')).toMatchObject({ totalQtyBase: 12 })
    expect(lotQty('AZ500-A')).toMatchObject({ totalQtyBase: 30 })
    expect(lotQty('CC-H1-A')).toMatchObject({ totalQtyBase: 30 })
    expect(lotQty('CC-H1-A').states).toMatchObject({ saleable: 20, disposed: 10, quarantined: 0 })
    expect(lotQty('VC-A')).toMatchObject({ totalQtyBase: 60 })
    expect(lotQty('SDVC-D6')).toMatchObject({ totalQtyBase: 50 })
    expect(lotQty('SY-A')).toMatchObject({ totalQtyBase: 22 })
    expect(lotQty('SX-01')).toMatchObject({ totalQtyBase: 20 })

    // ---- Party balances: customer owes ₹572; both suppliers are fully settled. ----
    const weekCustomerLedger = await get(h, s.accountant, `/api/ledger/customer/${creditCustomer}`)
    expect(weekCustomerLedger.body).toMatchObject({ totalBalancePaise: 57200, totalOutstandingPaise: 57200, totalUnappliedPaise: 0, reconciles: true })
    expect(weekCustomerLedger.body.entries.filter((e: { amountPaise: number }) => e.amountPaise > 0).reduce((s2: number, e: { amountPaise: number }) => s2 + e.amountPaise, 0)).toBe(112200) // five credit sales
    expect(weekCustomerLedger.body.entries.filter((e: { amountPaise: number }) => e.amountPaise < 0).reduce((s2: number, e: { amountPaise: number }) => s2 + e.amountPaise, 0)).toBe(-55000) // three bank receipts
    for (const supplier of [sup1, sup2]) {
      expect((await get(h, s.accountant, `/api/ledger/supplier/${supplier}`)).body).toMatchObject({ totalBalancePaise: 0, totalOutstandingPaise: 0, totalUnappliedPaise: 0, reconciles: true })
    }
    expect((await get(h, s.accountant, `/api/ledger/aging?partyType=supplier&asOf=${D[6]}`)).body).toMatchObject({ totalOutstandingPaise: 0, parties: [] })
    const customerAgingWeek = await get(h, s.accountant, `/api/ledger/aging?partyType=customer&asOf=${D[6]}`)
    expect(customerAgingWeek.body.totalOutstandingPaise).toBe(57200)
    expect(Object.values(customerAgingWeek.body.totals).reduce((s2: number, v: unknown) => s2 + Number(v), 0)).toBe(57200)
    const weekDash = await get(h, s.owner, `/api/reports/dashboard?date=${D[6]}`)
    expect(weekDash.body.customerDuesPaise).toBe(57200)
    expect(weekDash.body.supplierDuesPaise).toBe(0)
    expect(weekDash.body.openShift).toBeNull()

    // ---- Operator audit trail across the week: every workflow left evidence. ----
    const auditAction = (action: string) => count(h.db, 'SELECT COUNT(*) FROM audit_events WHERE action = ?', action)
    expect(auditAction('sale.posted')).toBe(16)
    expect(auditAction('purchase.posted')).toBe(3)
    expect(auditAction('shift.opened')).toBe(6) // day 1 uses the seeded shift
    expect(auditAction('shift.closed')).toBe(7)
    expect(auditAction('prescription.created')).toBe(6)
    expect(auditAction('prescription.verified')).toBe(6)
    expect(auditAction('sale.returned')).toBe(2)
    expect(auditAction('return.disposition')).toBe(2)
    expect(auditAction('payment.created')).toBe(7)
    expect(auditAction('expense.created')).toBe(6)
    expect(auditAction('tender.confirmed')).toBe(1)
    expect(auditAction('user.created')).toBe(1)
    expect(auditAction('store.updated')).toBe(7)
    expect(count(h.db, "SELECT COUNT(*) FROM print_events WHERE kind = 'receipt'")).toBe(4)
    const auditReport = await get(h, s.owner, `/api/reports/audit?from=${D[0]}&to=${D[6]}`)
    expect(auditReport.status).toBe(200)
    expect(auditReport.body.items.length).toBeGreaterThan(0)

    // The H1 register still carries both H1 sales (append-only; the day-6 return does not erase the entry).
    const h1Week = await get(h, s.pharmacist, `/api/h1-register?from=${D[0]}&to=${D[6]}`)
    expect(h1Week.body.count).toBe(2)
    expect(h1Week.body.items.map((r: { invoice_no: string }) => r.invoice_no).sort()).toEqual(['DEMO0001', 'DEMO0012'])

    // ---- Offline-first evidence: no outbound network attempt was made during the whole week. ----
    expect(fetchSpy).not.toHaveBeenCalled()
    expect((await get(h, s.owner, '/api/catalog/status')).body.offline).toBe(true)

  })
})

// ════════════════════════════════════════════════════════════════════════════
// COLD START — empty data directory, first-run setup (no seedDemo), first
// receipt, a sale/receipt, then a same-session restart.
// ════════════════════════════════════════════════════════════════════════════

describe('SYS-03 cold start without the demo seed: setup → receipt → POS → restart', () => {
  it('boots an empty local data dir, completes first-run setup, receives and sells stock, and reopens with the same session and data', async () => {
    const fetchSpy = vi.fn(() => {
      throw new Error('outbound network is unavailable in the seven-day offline exercise')
    })
    vi.stubGlobal('fetch', fetchSpy)

    let h: TestHarness = await live(makeHarness({ seed: false, now: new Date('2026-12-22T08:30:00.000Z') }))
    cleanups.push(() => {
      try {
        h.close()
      } catch {}
    })

    // ---- Empty install: health works, setup is required, and nothing business-critical is reachable unauthenticated. ----
    const health = await request(h.app).get('/api/health')
    expect(health.status).toBe(200)
    expect(health.body).toMatchObject({ ok: true, service: 'pharmacy-poc', time: '2026-12-22T08:30:00.000Z' })
    expect((await request(h.app).get('/api/setup/status')).body).toMatchObject({ needsSetup: true, hasStore: false, hasUsers: false })
    expect((await request(h.app).get('/api/auth/session')).body).toMatchObject({ authenticated: false, needsSetup: true })
    expect((await request(h.app).get('/api/products')).status).toBe(401)
    // The demo passwords do not exist on a cold start.
    expect((await request(h.app).post('/api/auth/login').send({ username: 'owner', password: 'Owner#2026' })).status).toBe(401)

    // ---- First-run setup: store + owner + invoice series, issued as one local transaction. ----
    const setup = await request(h.app).post('/api/setup').send({
      store: {
        name: 'Seven Day Cold Start Chemist (Synthetic)',
        legalName: 'Seven Day Cold Start Chemist (Synthetic)',
        address: '1 Cold Start Road',
        city: 'Pune',
        state: 'Maharashtra',
        stateCode: '27',
        pincode: '411001',
        phone: '020-0000-0800',
        email: 'coldstart@example.invalid',
        gstin: '27ABCDE1234F1Z5',
        gstMode: 'regular',
        drugLicenceNo: 'MH-COLD-2026-001',
        drugLicenceExpiry: '2028-03-31',
        fiscalYearStart: '2026-04-01',
        fiscalYearEnd: '2027-03-31',
        businessDate: '2026-12-22',
        receiptPrinter: 'Synthetic 80mm counter printer',
        receiptWidth: '80mm',
      },
      owner: { username: 'owner', displayName: 'Cold Start Owner', password: 'ColdStart#2026' },
      invoicePrefix: 'COLD',
      invoiceSeriesCode: 'MAIN',
    })
    expect(setup.status).toBe(200)
    expect(setup.body.store).toMatchObject({ name: 'Seven Day Cold Start Chemist (Synthetic)', businessDate: '2026-12-22', gstMode: 'regular' })
    expect(setup.body.user).toMatchObject({ username: 'owner' })
    const cookie = String(setup.headers['set-cookie']?.[0] ?? '').split(';')[0]
    expect(cookie).toContain('pharmacy_session=')
    const owner: Session = { cookie, csrf: setup.body.csrfToken }
    expect((await request(h.app).get('/api/setup/status')).body).toMatchObject({ needsSetup: false, hasStore: true, hasUsers: true, storeName: 'Seven Day Cold Start Chemist (Synthetic)' })
    expect((await request(h.app).get('/api/auth/session').set('Cookie', cookie)).body).toMatchObject({ authenticated: true })
    expect((await request(h.app).get('/api/auth/session').set('Cookie', cookie)).body.user).toMatchObject({ username: 'owner', roles: ['owner'] })

    // ---- Master data via the normal APIs: one supplier, one OTC product. ----
    const supplier = await post(h, owner, '/api/suppliers', {
      code: 'COLD-SUP-1',
      name: 'Cold Start Distributors (Synthetic)',
      gstin: '27AAACX1234E1Z5',
      drugLicenceNo: 'MH-SYN-2026-100',
      drugLicenceExpiry: '2028-03-31',
      state: 'Maharashtra',
      stateCode: '27',
      paymentTermsDays: 30,
      creditLimitPaise: 5_000_000,
      leadTimeDays: 3,
      returnWindowDays: 45,
      returnTermsVerified: true,
      active: true,
    })
    expect(supplier.status).toBe(200)
    const supplierRowId = supplier.body.supplier.id as string

    const product = await post(h, owner, '/api/products', {
      skuCode: 'COLD-START-500',
      name: 'Cold Start Paracetamol 500',
      brand: 'Cold Start Labs',
      genericName: 'Synthetic paracetamol',
      composition: [{ ingredient: 'Synthetic paracetamol', strength: '500 mg' }],
      strength: '500 mg',
      dosageForm: 'Tablet',
      route: 'Oral',
      releaseType: 'Immediate',
      manufacturer: 'Cold Start Labs (synthetic)',
      packSizeBase: 10,
      packLabel: 'Strip of 10 tablets',
      baseUnitLabel: 'tablet',
      boxesPerCase: 10,
      barcode: '8902222222222',
      category: 'Analgesic',
      defaultRack: 'C-01',
      splittable: true,
      rule: { hsn: '30049099', gstRateBp: 1200, schedule: 'otc', classificationVerified: true, source: 'synthetic cold-start fixture', storageClass: 'room' },
      aliases: ['Cold Start Para'],
    })
    expect(product.status, JSON.stringify(product.body)).toBe(200)
    const productRowId = product.body.product.id as string
    const inventoryBefore = await get(h, owner, '/api/reports/inventory?asOf=2026-12-22')
    expect(inventoryBefore.body.totals.qtyBase).toBe(0)
    expect(inventoryBefore.body.totals.costValuePaise).toBe(0)

    // ---- First receipt: 10 packs at ₹18 PTR, 12% GST → ₹180 taxable + ₹21.60 tax = ₹201.60 payable. ----
    const draft = await post(h, owner, '/api/purchases', {
      supplierId: supplierRowId,
      invoiceNo: 'COLD-PUR-001',
      invoiceDate: '2026-12-22',
      paymentMode: 'credit',
      lines: [
        {
          productId: productRowId,
          batchNo: 'COLD-BATCH-01',
          expiryDate: '2027-12-31',
          qtyUnits: 10,
          unitCode: 'pack',
          ptrPaise: 1800,
          mrpPaise: 3000,
          taxRateBp: 1200,
        },
      ],
    })
    expect(draft.status).toBe(200)
    expect(draft.body.validation.valid).toBe(true)
    expect(draft.body.purchase).toMatchObject({ taxable_paise: 18000, tax_paise: 2160, total_paise: 20160 })
    const posted = await post(h, owner, `/api/purchases/${draft.body.purchase.id}/post`, { idempotencyKey: 'cold-start-post' })
    expect(posted.status).toBe(200)
    expect(posted.body.lots[0]).toMatchObject({ batch_no: 'COLD-BATCH-01', received_base_qty: 100, landed_cost_micros: 180000000 })
    expect((await get(h, owner, '/api/ledger/supplier/' + supplierRowId)).body.totalOutstandingPaise).toBe(20160)

    // ---- Open a shift, sell 2 packs, print the first receipt. ----
    const opened = await post(h, owner, '/api/shifts/open', { openingCashPaise: 50000, notes: 'Cold-start float', idempotencyKey: 'cold-start-open' })
    expect(opened.status).toBe(200)
    const shiftId = opened.body.shift.id as string
    const sale = await post(h, owner, '/api/sales', {
      idempotencyKey: 'cold-start-sale',
      items: [{ productId: productRowId, unitCode: 'pack', qtyUnits: 2 }],
      tenders: [{ mode: 'cash', amountPaise: 6000, tenderedPaise: 6000 }],
    })
    expect(sale.status).toBe(200)
    expect(sale.body.sale).toMatchObject({ invoice_no: 'COLD0001', business_date: '2026-12-22', total_paise: 6000, cogs_paise: 3600 })
    expect(sale.body.sale.sellerSnapshot).toMatchObject({ name: 'Seven Day Cold Start Chemist (Synthetic)', gstin: '27ABCDE1234F1Z5' })
    const receipt = await get(h, owner, `/api/sales/${sale.body.sale.id}/receipt?format=thermal&width=80mm`)
    expect(receipt.status).toBe(200)
    expect(receipt.headers['content-type']).toContain('text/html')
    expect(receipt.text).toContain('Seven Day Cold Start Chemist')
    expect(receipt.text).toContain('COLD0001')
    expect(receipt.text).not.toMatch(/<script/i)
    expect(receipt.text).not.toMatch(/https?:\/\/(?!www\.w3\.org)/i)

    // ---- Restart 15 minutes later in the same day: same session, same data dir, same open shift. ----
    h = await restart(h, new Date('2026-12-22T08:45:00.000Z'))
    assertIntegrity(h.db)
    const sessionAfterRestart = await request(h.app).get('/api/auth/session').set('Cookie', owner.cookie)
    expect(sessionAfterRestart.status).toBe(200)
    expect(sessionAfterRestart.body).toMatchObject({ authenticated: true })
    expect(sessionAfterRestart.body.user).toMatchObject({ username: 'owner' })
    expect(sessionAfterRestart.body.csrfToken).toBe(owner.csrf)
    expect(sessionAfterRestart.body.store).toMatchObject({ name: 'Seven Day Cold Start Chemist (Synthetic)', businessDate: '2026-12-22' })

    expect((await request(h.app).get('/api/setup/status')).body).toMatchObject({ needsSetup: false, hasStore: true, hasUsers: true })
    const persistedStore = await get(h, owner, '/api/store')
    expect(persistedStore.body.store).toMatchObject({
      name: 'Seven Day Cold Start Chemist (Synthetic)',
      gstin: '27ABCDE1234F1Z5',
      receipt_printer: 'Synthetic 80mm counter printer',
      receipt_width: '80mm',
    })
    expect((await get(h, owner, '/api/products?q=COLD-START-500')).body.total).toBe(1)
    expect((await get(h, owner, '/api/suppliers')).body.items.map((x: { code: string }) => x.code)).toContain('COLD-SUP-1')
    expect((await get(h, owner, '/api/purchases?status=posted')).body.total).toBe(1)
    expect((await get(h, owner, '/api/sales')).body).toMatchObject({ total: 1 })
    const shiftAfterRestart = await get(h, owner, '/api/shifts/current')
    expect(shiftAfterRestart.body).toMatchObject({ expectedCashPaise: 56000 })
    expect(shiftAfterRestart.body.shift.id).toBe(shiftId)
    const inventoryAfter = await get(h, owner, '/api/reports/inventory?asOf=2026-12-22')
    expect(inventoryAfter.body.movementSummary.reconciles).toBe(true)
    expect(inventoryAfter.body.totals.qtyBase).toBe(80)
    expect(inventoryAfter.body.totals.costValuePaise).toBe(14400) // 80 tablets × 180 paise

    // The persisted session + CSRF token can still write after the restart: an expense and the close.
    const expense = await post(h, owner, '/api/expenses', { category: 'Refreshments', amountPaise: 1000, note: 'Cold-start restart expense', idempotencyKey: 'cold-start-expense' })
    expect(expense.status).toBe(200)
    expect(expense.body.expectedCashPaise).toBe(55000)
    const closed = await post(h, owner, `/api/shifts/${shiftId}/close`, { countedCashPaise: 55000, idempotencyKey: 'cold-start-close' })
    expect(closed.status).toBe(200)
    expect(closed.body).toMatchObject({ expectedCashPaise: 55000, countedCashPaise: 55000, variancePaise: 0 })

    // A fresh local login with the setup password also works after the restart.
    const freshLogin = await login(h.app, 'owner', 'ColdStart#2026')
    expect(freshLogin.body.user).toMatchObject({ username: 'owner' })
    expect((await get(h, freshLogin, '/api/store')).body.store.name).toBe('Seven Day Cold Start Chemist (Synthetic)')

    // Offline: no outbound network was ever attempted.
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})
