import { afterEach, describe, expect, it } from 'vitest'
import request from 'supertest'
import { DEMO, authHeaders, login, makeHarness } from '../helpers/app'
import {
  insertCashMovement,
  insertLedgerEntry,
  insertLot,
  insertPrintEvent,
  insertProduct,
  insertPurchase,
  insertReturn,
  insertSale,
  insertSaleVoid,
  insertShortage,
  insertStockMovement,
  insertSupplier,
  insertSupplierReturn,
  seedLookup,
} from './finance-fixtures'

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

const SELLER_SNAPSHOT = { name: 'Demo Chemist & Wellness', gstin: '27ABCDE1234F1Z5', stateCode: '27' }

function csvLines(body: string): string[] {
  return body.split('\n').filter((line) => line.length > 0)
}

function count(db: Parameters<typeof insertLedgerEntry>[0], sql: string, ...params: unknown[]): number {
  return Number((db.prepare(sql).get(...(params as never[])) as { c: number }).c)
}

/* ------------------------------------------------------------------ */
/* RPT-01 dashboard                                                    */
/* ------------------------------------------------------------------ */

describe('RPT-01 owner dashboard', () => {
  it('computes today sales, collections, pending digital, dues, shortages, expiry, claims and open shift with drill-downs', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const ids = seedLookup(h.db)
    const owner = await login(h.app, ...DEMO.owner)
    const accountant = await login(h.app, ...DEMO.accountant)
    const cashier = await login(h.app, ...DEMO.cashier)
    const stock = await login(h.app, ...DEMO.stock)
    const shiftId = ids.openShiftId as string

    // Sale A: ₹300 total, cash ₹200 confirmed + UPI ₹100 pending.
    insertSale(h.db, {
      storeId: ids.storeId,
      invoiceNo: 'FIX-2001',
      businessDate: '2026-12-22',
      shiftId,
      createdBy: ids.cashierId,
      customerSnapshot: {},
      lines: [{ productId: ids.productIds['DEMO-PARA-500'], hsn: '30049099', taxRateBp: 1200, qtyBase: 10, qtyUnits: 1, unitPricePaise: 30000, grossPaise: 30000, taxablePaise: 26786, cgstPaise: 1607, sgstPaise: 1607, lineTotalPaise: 30000, cogsPaise: 15000 }],
      tenders: [{ mode: 'cash', amountPaise: 20000 }, { mode: 'upi', amountPaise: 10000, status: 'pending', reference: 'UPI-PENDING-DASH' }],
    })
    // Sale B: ₹500 total, cash ₹200 + UPI ₹200 + credit ₹100 all confirmed.
    insertSale(h.db, {
      storeId: ids.storeId,
      invoiceNo: 'FIX-2002',
      businessDate: '2026-12-22',
      shiftId,
      createdBy: ids.cashierId,
      customerSnapshot: { name: 'Demo Customer', stateCode: '27' },
      customerId: ids.customer1Id,
      lines: [{ productId: ids.productIds['DEMO-PARA-650'], hsn: '30049099', taxRateBp: 1200, qtyBase: 10, qtyUnits: 1, unitPricePaise: 50000, grossPaise: 50000, taxablePaise: 44643, cgstPaise: 2679, sgstPaise: 2678, lineTotalPaise: 50000, cogsPaise: 20000 }],
      tenders: [{ mode: 'cash', amountPaise: 20000 }, { mode: 'upi', amountPaise: 20000 }, { mode: 'credit', amountPaise: 10000 }],
    })
    // Voided sale is excluded from today's sales.
    insertSale(h.db, {
      storeId: ids.storeId,
      invoiceNo: 'FIX-2003',
      businessDate: '2026-12-22',
      status: 'voided',
      createdBy: ids.cashierId,
      customerSnapshot: {},
      lines: [{ productId: ids.productIds['DEMO-PARA-500'], taxRateBp: 1200, qtyBase: 10, taxablePaise: 88393, cgstPaise: 5304, sgstPaise: 5303, lineTotalPaise: 99000, cogsPaise: 0 }],
    })
    // Yesterday's sale is not today's.
    insertSale(h.db, {
      storeId: ids.storeId,
      invoiceNo: 'FIX-2004',
      businessDate: '2026-12-21',
      createdBy: ids.cashierId,
      customerSnapshot: {},
      lines: [{ productId: ids.productIds['DEMO-VITC-500'], taxRateBp: 1200, qtyBase: 10, taxablePaise: 8929, cgstPaise: 536, sgstPaise: 535, lineTotalPaise: 10000, cogsPaise: 5000 }],
    })

    // Supplier: invoice 1000, bank payment 400 allocated, credit note 100 -> net due 500 + another open invoice 500 -> 850.
    insertLedgerEntry(h.db, { storeId: ids.storeId, partyType: 'supplier', partyId: ids.supplier1Id, entryType: 'purchase', docType: 'purchase', docNo: 'DASH-SUP-1', docDate: '2026-12-01', amountPaise: 100000 })
    insertLedgerEntry(h.db, { storeId: ids.storeId, partyType: 'supplier', partyId: ids.supplier1Id, entryType: 'credit_note', docType: 'credit_note', docNo: 'DASH-CN-1', docDate: '2026-12-05', amountPaise: -5000 })
    const supplierPay = await request(h.app)
      .post('/api/payments')
      .set(authHeaders(owner))
      .send({ partyType: 'supplier', partyId: ids.supplier1Id, amountPaise: 10000, mode: 'bank', idempotencyKey: 'dash-sup-pay-1' })
    expect(supplierPay.status).toBe(200)

    // Customer: invoice 500, cash receipt 150 allocated (and counted in collections).
    insertLedgerEntry(h.db, { storeId: ids.storeId, partyType: 'customer', partyId: ids.customer1Id, entryType: 'invoice', docType: 'sale', docNo: 'DASH-CUST-1', docDate: '2026-12-01', amountPaise: 50000 })
    const customerPay = await request(h.app)
      .post('/api/payments')
      .set(authHeaders(owner))
      .send({ partyType: 'customer', partyId: ids.customer1Id, amountPaise: 15000, mode: 'cash', idempotencyKey: 'dash-cust-pay-1' })
    expect(customerPay.status).toBe(200)

    // Shortage for a dedicated product whose latest lot costs 500 paise/unit.
    const shortProduct = insertProduct(h.db, { storeId: ids.storeId, sku: 'DASH-SHORT', name: 'Dashboard Shortage Item', packSizeBase: 10, rack: 'Z-99' })
    insertLot(h.db, { storeId: ids.storeId, productId: shortProduct, supplierId: ids.supplier3Id, batchNo: 'DASH-LOT-1', expiryDate: '2028-01-01', mrpPaise: 1000, landedCostMicros: 500_000_000, qtyBase: 10, businessDate: '2026-12-22' })
    insertShortage(h.db, { storeId: ids.storeId, productId: shortProduct, qtyBase: 4, createdBy: ids.ownerId })
    insertShortage(h.db, { storeId: ids.storeId, productId: shortProduct, qtyBase: 9, status: 'fulfilled', createdBy: ids.ownerId })

    // Open supplier claim (dispatched) plus a settled claim that must not count.
    const claimPurchase = insertPurchase(h.db, {
      storeId: ids.storeId,
      supplierId: ids.supplier1Id,
      invoiceNo: 'CLAIM-P-1',
      invoiceDate: '2026-12-01',
      createdBy: ids.ownerId,
      lines: [{ productId: ids.productIds['DEMO-PARA-500'], productNameText: 'Demo Para 500', hsn: '30049099', taxRateBp: 1200, taxablePaise: 10000, taxPaise: 1200, lineTotalPaise: 11200 }],
    })
    insertSupplierReturn(h.db, { storeId: ids.storeId, returnNo: 'SR-DASH-1', supplierId: ids.supplier1Id, purchaseId: claimPurchase, lotId: ids.lotIds['DP500-A'], productId: ids.productIds['DEMO-PARA-500'], qtyBase: 5, expectedValuePaise: 5000, status: 'dispatched', createdBy: ids.ownerId })
    insertSupplierReturn(h.db, { storeId: ids.storeId, returnNo: 'SR-DASH-2', supplierId: ids.supplier1Id, purchaseId: claimPurchase, lotId: ids.lotIds['DP500-A'], productId: ids.productIds['DEMO-PARA-500'], qtyBase: 2, expectedValuePaise: 3000, status: 'settled', createdBy: ids.ownerId })

    const res = await request(h.app).get('/api/reports/dashboard').set(authHeaders(accountant))
    expect(res.status).toBe(200)
    const b = res.body
    expect(b.date).toBe('2026-12-22')
    expect(b.store).toMatchObject({ name: 'Demo Chemist & Wellness', gstin: '27ABCDE1234F1Z5', stateCode: '27' })

    // Today's posted non-voided sales: 300 + 500 = 800.
    expect(b.sales).toMatchObject({ count: 2, grossPaise: 80000, discountPaise: 0, taxablePaise: 71429, cgstPaise: 4286, sgstPaise: 4285, igstPaise: 0, taxPaise: 8571, roundoffPaise: 0, totalPaise: 80000, cogsPaise: 35000 })
    expect(b.salesCount).toBe(2)
    expect(b.salesTotalPaise).toBe(80000)

    // Collections: confirmed tenders (cash 400 + upi 200) + confirmed customer receipt 150 = 750. Credit 100 is not a collection.
    expect(b.collections).toMatchObject({ totalPaise: 75000, confirmedTenderCollectionsPaise: 60000, customerPaymentsPaise: 15000, customerPaymentCount: 1, confirmedCreditTendersPaise: 10000, creditIsNotCollection: true })
    expect(b.collectionsPaise).toBe(75000)

    // Pending digital is shown but not settled or cash; UPI 100 is pending.
    expect(b.pendingDigital).toMatchObject({ count: 1, amountPaise: 10000, excludedFromCollections: true })
    expect(b.pendingDigital.byMode).toEqual([{ mode: 'upi', count: 1, amountPaise: 10000 }])
    expect(b.pendingDigitalPaise).toBe(10000)
    expect(b.tenders.byStatus).toEqual(
      expect.arrayContaining([
        { status: 'confirmed', count: 4, amountPaise: 70000 },
        { status: 'pending', count: 1, amountPaise: 10000 },
      ]),
    )

    // Dues: supplier 1000 - 100 payment - 50 credit = 850; customer 500 - 150 = 350.
    expect(b.supplierDues).toMatchObject({ totalPaise: 85000, grossOutstandingPaise: 90000, unappliedPaymentsPaise: 0, unappliedCreditsPaise: 5000, ledgerBalancePaise: 85000, partiesWithDues: 1, reconciles: true })
    expect(b.customerDues).toMatchObject({ totalPaise: 35000, grossOutstandingPaise: 35000, unappliedPaymentsPaise: 0, unappliedCreditsPaise: 0, ledgerBalancePaise: 35000, partiesWithDues: 1, reconciles: true })
    expect(b.supplierDuesPaise).toBe(85000)
    expect(b.customerDuesPaise).toBe(35000)

    // Open shortages: 4 units * 500 paise latest lot cost = 2000.
    expect(b.openShortages).toMatchObject({ count: 1, qtyBase: 4, valuePaise: 2000 })
    expect(b.openShortageCount).toBe(1)
    expect(b.openShortageValuePaise).toBe(2000)

    // Expiry buckets from saleable lots as of 2026-12-22 (includes the new DASH lot with unverified terms).
    expect(b.expiryActions.expired).toEqual({ lots: 0, qtyBase: 0, valuePaise: 0 })
    expect(b.expiryActions.expiringWithin30).toEqual({ lots: 1, qtyBase: 25, valuePaise: 38 })
    expect(b.expiryActions.expiringWithin60).toEqual({ lots: 1, qtyBase: 25, valuePaise: 38 })
    expect(b.expiryActions.expiringWithin90).toEqual({ lots: 2, qtyBase: 145, valuePaise: 254 })
    expect(b.expiryActions.returnable).toEqual({ lots: 10, qtyBase: 674, valuePaise: 1954 })
    expect(b.expiryActions.returnWindowClosed).toEqual({ lots: 1, qtyBase: 25, valuePaise: 38 })
    expect(b.expiryActions.termsUnverified).toEqual({ lots: 1, qtyBase: 10, valuePaise: 5000 })
    expect(b.expiryActions.saleableLots).toEqual({ lots: 12, qtyBase: 709, valuePaise: 6992 })

    // Open claims: only the dispatched claim.
    expect(b.openClaims).toMatchObject({ count: 1, expectedValuePaise: 5000, byStatus: [{ status: 'dispatched', count: 1, expectedValuePaise: 5000 }] })
    expect(b.openClaimCount).toBe(1)

    // Open shift: seeded opening 2000 + cash receipt 150 = 2150; pending UPI excluded.
    expect(b.openShift).toMatchObject({ id: shiftId, openedBy: ids.cashierId, openingCashPaise: 200000, expectedCashPaise: 215000, cashMovementsCount: 1 })

    // Permission-aware drill-downs: every link must be a callable route at this head, not just a string.
    // #92 ops is merged, so shortages/expiry/claims point at the canonical ops routes (valid filters only;
    // supplier-returns has no status=open alias, so openClaims.byStatus carries per-status links). pendingDigital
    // uses the bounded read-only tender list in /api/reports/tenders (sales #96 not merged yet).
    expect(b.drillDowns).toEqual({
      sales: '/api/reports/sales?from=2026-12-22&to=2026-12-22',
      salesRegister: '/api/reports/tax?from=2026-12-22&to=2026-12-22',
      collections: '/api/payments?from=2026-12-22&to=2026-12-22',
      pendingDigital: '/api/reports/tenders?date=2026-12-22&status=pending&modes=upi,card',
      supplierDues: '/api/ledger/aging?partyType=supplier&asOf=2026-12-22',
      customerDues: '/api/ledger/aging?partyType=customer&asOf=2026-12-22',
      openShortages: '/api/shortages?status=open',
      expiry: '/api/expiry/queue?days=all',
      openClaims: '/api/supplier-returns',
      openShift: `/api/shifts/${shiftId}/summary`,
      pendingVarianceAcknowledgements: '/api/shifts?varianceAck=pending',
      audit: '/api/reports/audit?from=2026-12-22&to=2026-12-22',
    })
    // Every advertised drill-down actually resolves (200) for the role that was given the link.
    for (const [metric, url] of Object.entries(b.drillDowns as Record<string, string>)) {
      expect(url.startsWith('/api/'), `${metric} link ${url}`).toBe(true)
      const drill = await request(h.app).get(url).set(authHeaders(accountant))
      expect(drill.status, `${metric} -> ${url}`).toBe(200)
    }
    // Drill-down payloads carry the source rows behind the dashboard numbers.
    const pendingTenders = await request(h.app).get((b.drillDowns as Record<string, string>).pendingDigital).set(authHeaders(accountant))
    expect(pendingTenders.status).toBe(200)
    expect(pendingTenders.body.total).toBe(1)
    expect(pendingTenders.body.summary.pendingDigital).toEqual({ count: 1, amountPaise: 10000 })
    expect(pendingTenders.body.items[0]).toMatchObject({ invoiceNo: 'FIX-2001', mode: 'upi', status: 'pending', amountPaise: 10000, reference: 'UPI-PENDING-DASH' })
    // The pending list is date-scoped and excludes confirmed/other-day tenders.
    const allTenders = await request(h.app).get('/api/reports/tenders?date=2026-12-22').set(authHeaders(accountant))
    expect(allTenders.body.total).toBe(5)
    expect((await request(h.app).get('/api/reports/tenders?date=2026-12-21').set(authHeaders(accountant))).body.total).toBe(0)
    expect((await request(h.app).get('/api/reports/tenders?date=2026-12-22&status=bogus').set(authHeaders(accountant))).status).toBe(400)

    // #92 shortages route: the open shortage row behind openShortages.count/qtyBase.
    const openShortagesDrill = await request(h.app).get((b.drillDowns as Record<string, string>).openShortages).set(authHeaders(accountant))
    expect(openShortagesDrill.body.total).toBe(1)
    expect(openShortagesDrill.body.items[0]).toMatchObject({ productId: shortProduct, skuCode: 'DASH-SHORT', qtyBase: 4, status: 'open' })

    // #92 expiry queue: EXP-30 is the only lot within 30 days; days=all lists all 12 saleable lots.
    const expiring30 = await request(h.app).get('/api/expiry/queue?days=30').set(authHeaders(accountant))
    expect(expiring30.status).toBe(200)
    expect(expiring30.body.items).toHaveLength(1)
    expect(expiring30.body.items[0]).toMatchObject({ batchNo: 'EXP-30', expiryDate: '2027-01-21', qtyBase: 25, daysToExpiry: 30, bucket: '<=30', saleableQty: 25, termUnknown: false, returnEligible: false, deadlinePassed: true, returnDeadline: '2026-12-07' })
    const expiryAll = await request(h.app).get((b.drillDowns as Record<string, string>).expiry).set(authHeaders(accountant))
    expect(expiryAll.status).toBe(200)
    expect(expiryAll.body.items).toHaveLength(12)
    expect(expiryAll.body.totals).toMatchObject({ lotCount: 12, qtyBase: 709, valuePaise: 6992 })
    const expiryByBatch = new Map((expiryAll.body.items as Array<Record<string, any>>).map((i) => [i.batchNo, i]))
    expect(expiryByBatch.get('DP500-A')).toMatchObject({ returnEligible: true, returnDeadline: '2027-01-14', deadlinePassed: false, bucket: '<=90' })
    expect(expiryByBatch.get('DASH-LOT-1')).toMatchObject({ termUnknown: true, returnDeadline: null, returnEligible: false, bucket: '>90' })

    // #92 supplier returns: no status=open alias, so the overall link lists all claims and byStatus carries
    // per-status links with valid filters (draft|dispatched|partially_settled|settled|rejected|cancelled).
    expect(b.openClaims.drillDown).toBe('/api/supplier-returns')
    expect(b.openClaims.byStatus).toEqual([{ status: 'dispatched', count: 1, expectedValuePaise: 5000, drillDown: '/api/supplier-returns?status=dispatched' }])
    const allClaims = await request(h.app).get((b.drillDowns as Record<string, string>).openClaims).set(authHeaders(accountant))
    expect(allClaims.status).toBe(200)
    expect(allClaims.body.total).toBe(2)
    const openClaimsDrill = await request(h.app).get(b.openClaims.byStatus[0].drillDown).set(authHeaders(accountant))
    expect(openClaimsDrill.status).toBe(200)
    expect(openClaimsDrill.body.total).toBe(1)
    expect(openClaimsDrill.body.items[0]).toMatchObject({ returnNo: 'SR-DASH-1', supplierName: 'Demo Distributors', status: 'dispatched', expectedValuePaise: 5000, qtyBase: 5 })

    for (const key of ['sales', 'collections', 'pendingDigital', 'supplierDues', 'customerDues', 'openShortages', 'expiryActions', 'openClaims', 'openShift']) {
      expect(typeof b.definitions[key]).toBe('string')
    }
    expect(typeof b.definitions.fieldProtection).toBe('string')
    expect(typeof b.definitions.scopes).toBe('string')
    expect(typeof b.definitions.drillDowns).toBe('string')
    expect(b.redaction).toEqual({ financialFieldsRedacted: false, financialsRedacted: false, requiredPermission: 'report.financial', omitted: [], note: 'Full dashboard; caller holds report.financial.' })
    expect(b.financialsRedacted).toBe(false)
    expect(b.redactedFields).toEqual([])
    // Dues are an as-of-date snapshot at the dashboard date (same helper as listLedger/ledgerAging); actionable
    // queues are explicitly current, sales/collections/expiry are date-scoped.
    expect(b.customerDues).toMatchObject({ asOf: '2026-12-22', scope: 'as-of-date', totalPaise: 35000, reconciles: true })
    expect(b.supplierDues).toMatchObject({ asOf: '2026-12-22', scope: 'as-of-date', totalPaise: 85000, reconciles: true })
    expect(b.scopes).toMatchObject({
      collections: 'date',
      pendingDigital: 'date',
      openShortages: expect.stringMatching(/^current/),
      openClaims: expect.stringMatching(/^current/),
      openShift: expect.stringMatching(/^current/),
    })
    expect(b.scopes.customerDues).toMatch(/as-of-date/)
    expect(b.openShortages.scope).toBe('current')
    expect(b.openClaims.scope).toBe('current')
    expect(b.openShift.scope).toBe('current')
    expect(b.pendingVarianceAcknowledgements).toMatchObject({ count: 0, scope: 'current', drillDown: '/api/shifts?varianceAck=pending' })
    expect(b.pendingVarianceAcknowledgementCount).toBe(0)

    // Permissions: cashier/accountant have report.dashboard; stock clerk does not.
    expect((await request(h.app).get('/api/reports/dashboard').set(authHeaders(cashier))).status).toBe(200)
    expect((await request(h.app).get('/api/reports/dashboard').set(authHeaders(owner))).status).toBe(200)
    expect((await request(h.app).get('/api/reports/dashboard').set(authHeaders(stock))).status).toBe(403)
    expect((await request(h.app).get('/api/reports/dashboard')).status).toBe(401)
    expect((await request(h.app).get('/api/reports/tenders?date=2026-12-22').set(authHeaders(stock))).status).toBe(403)

    // ---- B1/Q4 RPT-01 field-level protection: cashier/pharmacist get a redacted safe subset (not zeros) ----
    const pharmacist = await login(h.app, ...DEMO.pharmacist)
    for (const session of [cashier, pharmacist]) {
      const safe = await request(h.app).get('/api/reports/dashboard').set(authHeaders(session))
      expect(safe.status).toBe(200)
      expect(safe.body.financialsRedacted).toBe(true)
      expect(safe.body.redaction).toMatchObject({ financialFieldsRedacted: true, financialsRedacted: true, requiredPermission: 'report.financial' })
      expect(Array.isArray(safe.body.redactedFields)).toBe(true)
      expect(safe.body.redactedFields).toEqual(expect.arrayContaining(['sales (entire block) and salesCount/grossSalesPaise/taxableSalesPaise/salesTaxPaise/salesTotalPaise/salesCogsPaise', 'dues', 'openClaims.expectedValuePaise']))
      // Owner/accountant-only financial aggregates are absent, not zero.
      for (const key of ['sales', 'salesCount', 'grossSalesPaise', 'taxableSalesPaise', 'salesTaxPaise', 'salesTotalPaise', 'salesCogsPaise', 'supplierDues', 'customerDues', 'dues', 'supplierDuesPaise', 'customerDuesPaise', 'openShortageValuePaise', 'openClaimValuePaise']) {
        expect(key in safe.body, `redacted key ${key}`).toBe(false)
      }
      expect(safe.body.openClaims.expectedValuePaise).toBeUndefined()
      expect(safe.body.openClaims.byStatus[0].expectedValuePaise).toBeUndefined()
      expect(safe.body.openClaims.byStatus[0].drillDown).toBe('/api/supplier-returns?status=dispatched')
      expect(safe.body.openShortages).toMatchObject({ count: 1, qtyBase: 4, valueRedacted: true, scope: 'current' })
      expect(safe.body.openShortages.valuePaise).toBeUndefined()
      expect(safe.body.expiryActions.expiringWithin30).toEqual({ lots: 1, qtyBase: 25 })
      expect(safe.body.expiryActions.returnable.valuePaise).toBeUndefined()
      expect(safe.body.expiryActions.saleableLots).toEqual({ lots: 12, qtyBase: 709 })
      expect(safe.body.openShift).toMatchObject({ id: shiftId, cashDetailsRedacted: true, scope: 'current' })
      expect(safe.body.openShift.expectedCashPaise).toBeUndefined()
      expect(safe.body.openShift.openingCashPaise).toBeUndefined()
      // Safe operational subset still present (not fake zeros): collections, tenders, pending digital, quantities.
      expect(safe.body.collectionsPaise).toBe(75000)
      expect(safe.body.pendingDigitalPaise).toBe(10000)
      expect(safe.body.tenders.byStatus).toEqual(expect.arrayContaining([{ status: 'pending', count: 1, amountPaise: 10000 }]))
      expect(safe.body.openClaimCount).toBe(1)
      expect(safe.body.openShortageCount).toBe(1)
      // Financial drill-down links are absent; every remaining link is callable by this role (2xx + source rows).
      expect(safe.body.drillDowns).toEqual({
        collections: '/api/payments?from=2026-12-22&to=2026-12-22',
        pendingDigital: '/api/reports/tenders?date=2026-12-22&status=pending&modes=upi,card',
        openShortages: '/api/shortages?status=open',
        expiry: '/api/expiry/queue?days=all',
        openClaims: '/api/supplier-returns',
        openShift: `/api/shifts/${shiftId}/summary`,
        pendingVarianceAcknowledgements: '/api/shifts?varianceAck=pending',
      })
      for (const [metric, url] of Object.entries(safe.body.drillDowns as Record<string, string>)) {
        const drill = await request(h.app).get(url).set(authHeaders(session))
        expect(drill.status, `${metric} -> ${url}`).toBe(200)
      }
    }

    // A different date only looks at that day's posted sales.
    const yesterday = await request(h.app).get('/api/reports/dashboard?date=2026-12-21').set(authHeaders(accountant))
    expect(yesterday.status).toBe(200)
    expect(yesterday.body.sales).toMatchObject({ count: 1, totalPaise: 10000 })
    expect(yesterday.body.collectionsPaise).toBe(0)
    expect(yesterday.body.pendingDigitalPaise).toBe(0)
    // Dues are an AS-OF-DATE snapshot at the dashboard date: the 12-22 payments are excluded on 12-21.
    expect(yesterday.body.customerDues).toMatchObject({ asOf: '2026-12-21', totalPaise: 50000, grossOutstandingPaise: 50000, unappliedPaymentsPaise: 0, unappliedCreditsPaise: 0, ledgerBalancePaise: 50000, reconciles: true })
    expect(yesterday.body.supplierDues).toMatchObject({ asOf: '2026-12-21', totalPaise: 95000, grossOutstandingPaise: 100000, unappliedPaymentsPaise: 0, unappliedCreditsPaise: 5000, ledgerBalancePaise: 95000, reconciles: true })
    // The seed opening movements are dated 2026-12-22, so the as-of 2026-12-21 view has no saleable lots yet.
    expect(yesterday.body.expiryActions.expiringWithin30).toEqual({ lots: 0, qtyBase: 0, valuePaise: 0 })
    expect(yesterday.body.expiryActions.expiringWithin60.lots).toBe(0)
    expect(yesterday.body.expiryActions.saleableLots.lots).toBe(0)
    // On 2026-12-23 EXP-30 is 29 days from expiry, so it moves into the 30-day bucket (plus the 60/90 cumulative buckets).
    const nextDay = await request(h.app).get('/api/reports/dashboard?date=2026-12-23').set(authHeaders(accountant))
    expect(nextDay.status).toBe(200)
    expect(nextDay.body.sales.count).toBe(0)
    // On 12-23 the 12-22 payments are in the snapshot again: dues return to 85000 / 35000.
    expect(nextDay.body.supplierDues).toMatchObject({ asOf: '2026-12-23', totalPaise: 85000, reconciles: true })
    expect(nextDay.body.customerDues).toMatchObject({ asOf: '2026-12-23', totalPaise: 35000, reconciles: true })
    expect(nextDay.body.expiryActions.expiringWithin30).toEqual({ lots: 1, qtyBase: 25, valuePaise: 38 })
    expect(nextDay.body.expiryActions.expiringWithin60).toEqual({ lots: 1, qtyBase: 25, valuePaise: 38 })
    expect(nextDay.body.expiryActions.expiringWithin90).toEqual({ lots: 2, qtyBase: 145, valuePaise: 254 })

    // Invalid date rejected.
    expect((await request(h.app).get('/api/reports/dashboard?date=2026-13-40').set(authHeaders(accountant))).status).toBe(400)
  })
})

/* ------------------------------------------------------------------ */
/* sales summary                                                       */
/* ------------------------------------------------------------------ */

describe('sales report', () => {
  it('summarises posted sales by day/mode/status and reports returns separately with net revenue', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const ids = seedLookup(h.db)
    const accountant = await login(h.app, ...DEMO.accountant)
    const owner = await login(h.app, ...DEMO.owner)
    const cashier = await login(h.app, ...DEMO.cashier)
    const shiftId = ids.openShiftId as string

    const s1 = insertSale(h.db, {
      storeId: ids.storeId,
      invoiceNo: 'FIX-3001',
      businessDate: '2026-12-20',
      shiftId,
      createdBy: ids.cashierId,
      customerSnapshot: {},
      lines: [{ productId: ids.productIds['DEMO-PARA-500'], taxRateBp: 1200, qtyBase: 5, qtyUnits: 5, unitPricePaise: 6000, grossPaise: 30000, taxablePaise: 26786, cgstPaise: 1607, sgstPaise: 1607, lineTotalPaise: 30000, cogsPaise: 12000 }],
      tenders: [{ mode: 'cash', amountPaise: 20000 }, { mode: 'upi', amountPaise: 10000, status: 'pending' }],
    })
    insertSale(h.db, {
      storeId: ids.storeId,
      invoiceNo: 'FIX-3002',
      businessDate: '2026-12-21',
      shiftId,
      createdBy: ids.cashierId,
      customerSnapshot: {},
      lines: [{ productId: ids.productIds['DEMO-PARA-650'], taxRateBp: 1200, qtyBase: 10, qtyUnits: 1, unitPricePaise: 50000, grossPaise: 50000, taxablePaise: 44643, cgstPaise: 2679, sgstPaise: 2678, lineTotalPaise: 50000, cogsPaise: 20000 }],
      tenders: [{ mode: 'card', amountPaise: 30000 }, { mode: 'credit', amountPaise: 20000 }],
    })
    insertSale(h.db, {
      storeId: ids.storeId,
      invoiceNo: 'FIX-3003',
      businessDate: '2026-12-21',
      status: 'voided',
      createdBy: ids.cashierId,
      customerSnapshot: {},
      lines: [{ productId: ids.productIds['DEMO-VITC-500'], taxRateBp: 1200, qtyBase: 10, taxablePaise: 62500, cgstPaise: 3750, sgstPaise: 3750, lineTotalPaise: 70000, cogsPaise: 30000 }],
    })
    insertSale(h.db, {
      storeId: ids.storeId,
      invoiceNo: 'FIX-3004',
      businessDate: '2026-11-01',
      createdBy: ids.cashierId,
      customerSnapshot: {},
      lines: [{ productId: ids.productIds['DEMO-VITC-500'], taxRateBp: 1200, qtyBase: 1, taxablePaise: 893, cgstPaise: 54, sgstPaise: 53, lineTotalPaise: 1000, cogsPaise: 400 }],
    })
    // Credit note: full return of one unit of FIX-3001 (₹60 incl tax, taxable 5357, COGS 2400).
    insertReturn(h.db, {
      storeId: ids.storeId,
      returnNo: 'CN-3001',
      saleId: s1.saleId,
      businessDate: '2026-12-21',
      createdBy: ids.ownerId,
      lines: [{ saleLineId: s1.lineIds[0], productId: ids.productIds['DEMO-PARA-500'], qtyBase: 1, qtyUnits: 1, unitPricePaise: 6000, grossReversedPaise: 6000, taxableReversedPaise: 5357, cgstReversedPaise: 321, sgstReversedPaise: 322, totalReversedPaise: 6000, cogsReversedPaise: 2400, taxRateBp: 1200 }],
    })

    const res = await request(h.app).get('/api/reports/sales?from=2026-12-20&to=2026-12-21').set(authHeaders(accountant))
    expect(res.status).toBe(200)
    const b = res.body
    expect(b.from).toBe('2026-12-20')
    expect(b.to).toBe('2026-12-21')
    expect(b.summary).toMatchObject({ count: 2, grossPaise: 80000, discountPaise: 0, taxablePaise: 71429, cgstPaise: 4286, sgstPaise: 4285, igstPaise: 0, taxPaise: 8571, roundoffPaise: 0, totalPaise: 80000, cogsPaise: 32000 })

    expect(b.byDay).toHaveLength(2)
    expect(b.byDay[0]).toMatchObject({ date: '2026-12-20', count: 1, totalPaise: 30000, taxablePaise: 26786, cogsPaise: 12000 })
    expect(b.byDay[1]).toMatchObject({ date: '2026-12-21', count: 1, totalPaise: 50000, taxablePaise: 44643, cogsPaise: 20000 })

    const byMode = Object.fromEntries((b.byMode as Array<Record<string, any>>).map((m) => [m.mode, m]))
    expect(byMode.cash).toMatchObject({ count: 1, totalPaise: 20000, confirmedPaise: 20000, pendingPaise: 0 })
    expect(byMode.upi).toMatchObject({ count: 1, totalPaise: 10000, confirmedPaise: 0, pendingPaise: 10000 })
    expect(byMode.card).toMatchObject({ count: 1, totalPaise: 30000, confirmedPaise: 30000 })
    expect(byMode.credit).toMatchObject({ count: 1, totalPaise: 20000, confirmedPaise: 20000 })
    expect(b.byTenderStatus).toEqual(
      expect.arrayContaining([
        { status: 'confirmed', count: 3, amountPaise: 70000 },
        { status: 'pending', count: 1, amountPaise: 10000 },
      ]),
    )
    // Sales status includes the voided bill in its own bucket; summary excludes it.
    expect(b.salesStatus).toEqual(
      expect.arrayContaining([
        { status: 'posted', count: 2, totalPaise: 80000 },
        { status: 'voided', count: 1, totalPaise: 70000 },
      ]),
    )

    expect(b.returns).toMatchObject({ count: 1, refundTotalPaise: 6000, taxableReversedPaise: 5357, taxReversedPaise: 643, cogsReversedPaise: 2400 })
    expect(b.net).toEqual({ revenueExTaxPaise: 66072, cogsPaise: 29600, grossProfitPaise: 36472, netSalesValuePaise: 74000, netTaxPaise: 7928 })
    for (const key of ['summary', 'byDay', 'byMode', 'returns', 'net']) expect(typeof b.definitions[key]).toBe('string')

    // Single-day range only includes that day's posted sale.
    const oneDay = await request(h.app).get('/api/reports/sales?from=2026-12-21&to=2026-12-21').set(authHeaders(accountant))
    expect(oneDay.body.summary).toMatchObject({ count: 1, totalPaise: 50000, cogsPaise: 20000 })
    expect(oneDay.body.returns.count).toBe(1)
    expect(oneDay.body.net.revenueExTaxPaise).toBe(44643 - 5357)

    // Permissions & range validation.
    expect((await request(h.app).get('/api/reports/sales?from=2026-12-20&to=2026-12-21').set(authHeaders(cashier))).status).toBe(403)
    expect((await request(h.app).get('/api/reports/sales?from=2026-12-20&to=2026-12-21').set(authHeaders(owner))).status).toBe(200)
    expect((await request(h.app).get('/api/reports/sales?from=2026-12-21&to=2026-12-20').set(authHeaders(accountant))).status).toBe(400)
    expect((await request(h.app).get('/api/reports/sales?from=not-a-date&to=2026-12-21').set(authHeaders(accountant))).status).toBe(400)
    expect((await request(h.app).get('/api/reports/sales?from=2025-01-01&to=2026-12-22').set(authHeaders(accountant))).body.error.code).toBe('DATE_RANGE_TOO_LARGE')
  })
})

/* ------------------------------------------------------------------ */
/* FIN-04 tax register                                                 */
/* ------------------------------------------------------------------ */

describe('FIN-04 GST tax register', () => {
  it('reconciles mixed-rate sales, purchases and credit notes and keeps historic snapshots stable', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const ids = seedLookup(h.db)
    const accountant = await login(h.app, ...DEMO.accountant)
    const owner = await login(h.app, ...DEMO.owner)
    const cashier = await login(h.app, ...DEMO.cashier)

    // Sale 1: intra-state, two rates (12% and 5%), walk-in customer without GSTIN.
    const s1 = insertSale(h.db, {
      storeId: ids.storeId,
      invoiceNo: 'FIX-4001',
      businessDate: '2026-12-20',
      createdBy: ids.cashierId,
      customerSnapshot: { name: 'Demo Customer', stateCode: '27' },
      sellerSnapshot: SELLER_SNAPSHOT,
      lines: [
        { productId: ids.productIds['DEMO-PARA-500'], productSnapshot: { name: 'Demo Para 500' }, hsn: '30049099', taxRateBp: 1200, qtyBase: 10, qtyUnits: 1, unitPricePaise: 30000, grossPaise: 30000, taxablePaise: 26786, cgstPaise: 1607, sgstPaise: 1607, lineTotalPaise: 30000, cogsPaise: 15000 },
        { productId: ids.productIds['DEMO-VITC-500'], productSnapshot: { name: 'Demo Vitamin C' }, hsn: '30045090', taxRateBp: 500, qtyBase: 10, qtyUnits: 1, unitPricePaise: 10500, grossPaise: 10500, taxablePaise: 10000, cgstPaise: 250, sgstPaise: 250, lineTotalPaise: 10500, cogsPaise: 5000 },
      ],
    })
    // Sale 2: inter-state (customer state 29) -> IGST.
    insertSale(h.db, {
      storeId: ids.storeId,
      invoiceNo: 'FIX-4002',
      businessDate: '2026-12-21',
      createdBy: ids.cashierId,
      customerSnapshot: { name: 'Demo Clinic (Synthetic)', gstin: '29AAACD1234E1Z5', stateCode: '29' },
      sellerSnapshot: SELLER_SNAPSHOT,
      lines: [{ productId: ids.productIds['DEMO-AZITH-250'], productSnapshot: { name: 'Demo Azith 250' }, hsn: '30042020', taxRateBp: 1200, qtyBase: 2, qtyUnits: 2, unitPricePaise: 5600, grossPaise: 11200, taxablePaise: 10000, igstPaise: 1200, lineTotalPaise: 11200, cogsPaise: 6000 }],
    })
    // Out-of-range and voided sales must not appear.
    insertSale(h.db, {
      storeId: ids.storeId,
      invoiceNo: 'FIX-4003',
      businessDate: '2026-11-30',
      createdBy: ids.cashierId,
      customerSnapshot: {},
      sellerSnapshot: SELLER_SNAPSHOT,
      lines: [{ productId: ids.productIds['DEMO-PARA-500'], productSnapshot: { name: 'Demo Para 500' }, hsn: '30049099', taxRateBp: 1200, qtyBase: 1, taxablePaise: 4464, cgstPaise: 268, sgstPaise: 268, lineTotalPaise: 5000, cogsPaise: 2000 }],
    })
    insertSale(h.db, {
      storeId: ids.storeId,
      invoiceNo: 'FIX-4004',
      businessDate: '2026-12-21',
      status: 'voided',
      createdBy: ids.cashierId,
      customerSnapshot: {},
      sellerSnapshot: SELLER_SNAPSHOT,
      lines: [{ productId: ids.productIds['DEMO-PARA-500'], productSnapshot: { name: 'Demo Para 500' }, hsn: '30049099', taxRateBp: 1200, qtyBase: 1, taxablePaise: 4464, cgstPaise: 268, sgstPaise: 268, lineTotalPaise: 5000, cogsPaise: 2000 }],
    })

    // Purchase 1: intra-state supplier (state 27): CGST/SGST split computed from line tax.
    insertPurchase(h.db, {
      storeId: ids.storeId,
      supplierId: ids.supplier1Id,
      invoiceNo: 'PINV-1',
      invoiceDate: '2026-12-20',
      createdBy: ids.ownerId,
      lines: [
        { productId: ids.productIds['DEMO-PARA-500'], productNameText: 'Demo Para 500', hsn: '30049099', taxRateBp: 1200, taxablePaise: 20000, taxPaise: 2400, lineTotalPaise: 22400 },
        { productId: ids.productIds['DEMO-VITC-500'], productNameText: 'Demo Vitamin C', hsn: '30045090', taxRateBp: 500, taxablePaise: 8000, taxPaise: 400, lineTotalPaise: 8400 },
      ],
    })
    // Purchase 2: inter-state supplier (state 29) -> IGST.
    const interstateSupplier = insertSupplier(h.db, { storeId: ids.storeId, code: 'SUP-IGST', name: 'Interstate Demo Distributors', gstin: '29AAACD1234E1Z5', state: 'Karnataka', stateCode: '29' })
    insertPurchase(h.db, {
      storeId: ids.storeId,
      supplierId: interstateSupplier,
      invoiceNo: 'PINV-2',
      invoiceDate: '2026-12-21',
      createdBy: ids.ownerId,
      lines: [{ productId: ids.productIds['DEMO-AZITH-250'], productNameText: 'Demo Azith 250', hsn: '30042020', taxRateBp: 1200, taxablePaise: 5000, taxPaise: 600, lineTotalPaise: 5600 }],
    })

    // Credit note: full return of sale 1's Vitamin C line.
    insertReturn(h.db, {
      storeId: ids.storeId,
      returnNo: 'CN-4001',
      saleId: s1.saleId,
      businessDate: '2026-12-22',
      createdBy: ids.ownerId,
      lines: [{ saleLineId: s1.lineIds[1], productId: ids.productIds['DEMO-VITC-500'], qtyBase: 10, qtyUnits: 10, unitPricePaise: 10500, grossReversedPaise: 10500, taxableReversedPaise: 10000, cgstReversedPaise: 250, sgstReversedPaise: 250, totalReversedPaise: 10500, cogsReversedPaise: 5000, taxRateBp: 500 }],
    })

    const res = await request(h.app).get('/api/reports/tax?from=2026-12-20&to=2026-12-22').set(authHeaders(accountant))
    expect(res.status).toBe(200)
    const b = res.body
    expect(b.from).toBe('2026-12-20')
    expect(b.to).toBe('2026-12-22')
    expect(b.store).toMatchObject({ gstin: '27ABCDE1234F1Z5', stateCode: '27' })
    // Configured registration mode is reported; the export is explicitly local-only (no online filing implied).
    expect(b.registrationMode).toBe('regular')
    expect(b.registration).toMatchObject({ gstMode: 'regular', gstin: '27ABCDE1234F1Z5', stateCode: '27' })
    expect(b.registration.filing).toMatch(/does not file/i)
    expect(typeof b.definitions.registrationMode).toBe('string')

    // ---- sales register ----
    const salesRows = b.registers.sales.rows as Array<Record<string, any>>
    expect(salesRows).toHaveLength(3)
    expect(salesRows.map((r) => r.documentNo)).toEqual(['FIX-4001', 'FIX-4001', 'FIX-4002'])
    expect(salesRows.map((r) => r.documentNo)).not.toContain('FIX-4003')
    expect(salesRows.map((r) => r.documentNo)).not.toContain('FIX-4004')
    const paraRow = salesRows.find((r) => r.hsn === '30049099')!
    expect(paraRow).toMatchObject({
      register: 'sales',
      documentType: 'sale_invoice',
      documentNo: 'FIX-4001',
      documentDate: '2026-12-20',
      originalInvoiceNo: null,
      storeGstin: '27ABCDE1234F1Z5',
      partyName: 'Demo Customer',
      partyGstin: null,
      partyStateCode: '27',
      placeOfSupply: '27',
      hsn: '30049099',
      description: 'Demo Para 500',
      taxRateBp: 1200,
      taxablePaise: 26786,
      cgstPaise: 1607,
      sgstPaise: 1607,
      igstPaise: 0,
      taxPaise: 3214,
      totalPaise: 30000,
    })
    const interStateRow = salesRows.find((r) => r.documentNo === 'FIX-4002')!
    expect(interStateRow).toMatchObject({ partyName: 'Demo Clinic (Synthetic)', partyGstin: '29AAACD1234E1Z5', partyStateCode: '29', placeOfSupply: '29', igstPaise: 1200, cgstPaise: 0, sgstPaise: 0, taxPaise: 1200, totalPaise: 11200 })
    expect(b.registers.sales.totals).toMatchObject({ rows: 3, documents: 2, taxablePaise: 46786, cgstPaise: 1857, sgstPaise: 1857, igstPaise: 1200, taxPaise: 4914, totalPaise: 51700 })

    // ---- purchase register ----
    const purchaseRows = b.registers.purchases.rows as Array<Record<string, any>>
    expect(purchaseRows).toHaveLength(3)
    const p1Rows = purchaseRows.filter((r) => r.documentNo === 'PINV-1')
    expect(p1Rows).toHaveLength(2)
    expect(p1Rows[0]).toMatchObject({ register: 'purchases', documentType: 'purchase_invoice', partyName: 'Demo Distributors', partyGstin: '27AAACD1234E1Z5', partyStateCode: '27', placeOfSupply: '27', hsn: '30049099', taxRateBp: 1200, taxablePaise: 20000, cgstPaise: 1200, sgstPaise: 1200, igstPaise: 0, taxPaise: 2400, totalPaise: 22400 })
    expect(p1Rows[1]).toMatchObject({ hsn: '30045090', taxablePaise: 8000, cgstPaise: 200, sgstPaise: 200, igstPaise: 0, taxPaise: 400, totalPaise: 8400 })
    const p2Row = purchaseRows.find((r) => r.documentNo === 'PINV-2')!
    expect(p2Row).toMatchObject({ partyName: 'Interstate Demo Distributors', partyGstin: '29AAACD1234E1Z5', partyStateCode: '29', placeOfSupply: '27', cgstPaise: 0, sgstPaise: 0, igstPaise: 600, taxPaise: 600, totalPaise: 5600 })
    expect(b.registers.purchases.totals).toMatchObject({ rows: 3, documents: 2, taxablePaise: 33000, cgstPaise: 1400, sgstPaise: 1400, igstPaise: 600, taxPaise: 3400, totalPaise: 36400 })

    // ---- credit notes ----
    const returnRows = b.registers.returns.rows as Array<Record<string, any>>
    expect(returnRows).toHaveLength(1)
    expect(returnRows[0]).toMatchObject({
      register: 'sales_returns',
      refundMode: 'cash',
      documentType: 'credit_note',
      documentNo: 'CN-4001',
      documentDate: '2026-12-22',
      originalInvoiceNo: 'FIX-4001',
      originalInvoiceDate: '2026-12-20',
      storeGstin: '27ABCDE1234F1Z5',
      partyName: 'Demo Customer',
      partyGstin: null,
      hsn: '30045090',
      description: 'Demo Vitamin C',
      taxRateBp: 500,
      taxablePaise: 10000,
      cgstPaise: 250,
      sgstPaise: 250,
      igstPaise: 0,
      taxPaise: 500,
      totalPaise: 10500,
    })

    // ---- reconciliation against document headers ----
    expect(b.reconciliation.sales).toMatchObject({ documentCount: 2, lineCount: 3, reconciles: true })
    expect(b.reconciliation.sales.differences).toEqual({ taxablePaise: 0, taxPaise: 0, totalPaise: 0 })
    expect(b.reconciliation.purchases).toMatchObject({ documentCount: 2, lineCount: 3, reconciles: true })
    expect(b.reconciliation.purchases.differences).toEqual({ taxablePaise: 0, taxPaise: 0, totalPaise: 0 })
    expect(b.reconciliation.returns).toMatchObject({ documentCount: 1, lineCount: 1, reconciles: true })
    expect(b.reconciliation.returns.differences).toEqual({ taxablePaise: 0, taxPaise: 0, totalPaise: 0 })
    expect(b.reconciliation.reconciles).toBe(true)
    expect(Array.isArray(b.limitations)).toBe(true)
    expect(b.limitations.join(' ')).toMatch(/current masters/i)
    expect(b.limitations.join(' ')).toMatch(/debit notes/i)
    expect(b.csvColumns).toContain('register')
    expect(b.csvColumns).toContain('refundMode')
    expect(b.csvColumns).toContain('hsn')

    // ---- historic snapshots: editing masters must not change an issued register ----
    h.db.prepare('UPDATE products SET name = ? WHERE id = ?').run('RENAMED PRODUCT MASTER', ids.productIds['DEMO-PARA-500'])
    h.db.prepare("UPDATE product_rules SET hsn = '99999999' WHERE product_id = ?").run(ids.productIds['DEMO-PARA-500'])
    h.db.prepare('UPDATE customers SET name = ?, gstin = ? WHERE id = ?').run('Renamed Customer', '27ZZZZZ9999Z1Z1', ids.customer1Id)
    h.db.prepare('UPDATE stores SET gstin = ? WHERE id = ?').run('27ZZZZZ9999Z1Z1', ids.storeId)
    const afterEdit = await request(h.app).get('/api/reports/tax?from=2026-12-20&to=2026-12-22').set(authHeaders(accountant))
    expect(afterEdit.status).toBe(200)
    const paraAfter = (afterEdit.body.registers.sales.rows as Array<Record<string, any>>).find((r) => r.hsn === '30049099')!
    expect(paraAfter).toMatchObject({ description: 'Demo Para 500', hsn: '30049099', storeGstin: '27ABCDE1234F1Z5', partyName: 'Demo Customer', partyGstin: null })
    // Product master really did change; the register still reads persisted snapshots.
    expect((h.db.prepare('SELECT name FROM products WHERE id = ?').get(ids.productIds['DEMO-PARA-500']) as { name: string }).name).toBe('RENAMED PRODUCT MASTER')
    const custAfter = (afterEdit.body.registers.sales.rows as Array<Record<string, any>>).find((r) => r.documentNo === 'FIX-4002')!
    expect(custAfter.partyName).toBe('Demo Clinic (Synthetic)')

    // ---- CSV export with documented columns + audit ----
    const csvRes = await request(h.app).get('/api/reports/tax?from=2026-12-20&to=2026-12-22&format=csv').set(authHeaders(accountant))
    expect(csvRes.status).toBe(200)
    expect(csvRes.headers['content-type']).toMatch(/text\/csv/)
    expect(csvRes.headers['content-disposition']).toContain('attachment; filename="tax-register-2026-12-20-to-2026-12-22.csv"')
    expect(csvRes.headers['x-report-row-count']).toBe('7')
    const lines = csvLines(csvRes.text)
    expect(lines).toHaveLength(8)
    expect(lines[0]).toBe((afterEdit.body.csvColumns as string[]).join(','))
    expect(lines[0]).toBe(`${(afterEdit.body.csvColumns as string[]).join(',')}`)
    expect(lines[0]).toMatch(/,refundMode$/)
    expect(lines[1]).toBe('sales,sale_invoice,FIX-4001,2026-12-20,,27ABCDE1234F1Z5,Demo Customer,,27,27,30049099,Demo Para 500,1200,26786,1607,1607,0,3214,30000,')
    // Purchase rows use the current store/supplier master (purchases have no GSTIN snapshot columns); the store GSTIN
    // was edited above, so the exported purchase row reflects the current store GSTIN.
    expect(lines.some((l) => l.startsWith(`purchases,purchase_invoice,PINV-2,2026-12-21,,${afterEdit.body.store.gstin},Interstate Demo Distributors,29AAACD1234E1Z5,29,27,30042020,Demo Azith 250,1200,5000,0,0,600,600,5600`))).toBe(true)
    // Credit notes keep the seller/customer snapshot from the original sale.
    const returnCsvRow = lines.find((l) => l.startsWith('sales_returns,credit_note,CN-4001,2026-12-22,FIX-4001,27ABCDE1234F1Z5,Demo Customer,,27,27,30045090'))!
    expect(returnCsvRow).toBeTruthy()
    expect(returnCsvRow.endsWith(',cash')).toBe(true)
    // Sale/purchase invoice rows leave refundMode empty.
    expect(lines[1].endsWith(',')).toBe(true)

    const exports = h.db.prepare("SELECT * FROM audit_events WHERE action = 'report.exported' AND entity_id = 'tax'").all() as Array<Record<string, any>>
    expect(exports).toHaveLength(1)
    expect(exports[0]).toMatchObject({ actor_user_id: ids.accountantId, entity_type: 'report' })
    expect(JSON.parse(exports[0].metadata_json)).toMatchObject({ report: 'tax', format: 'csv', rowCount: 7, from: '2026-12-20', to: '2026-12-22' })

    // ---- permissions and validation ----
    expect((await request(h.app).get('/api/reports/tax?from=2026-12-20&to=2026-12-22').set(authHeaders(cashier))).status).toBe(403)
    // The CSV export path enforces report.tax too (no financial export for unauthorized roles).
    expect((await request(h.app).get('/api/reports/tax?from=2026-12-20&to=2026-12-22&format=csv').set(authHeaders(cashier))).status).toBe(403)
    expect((await request(h.app).get('/api/reports/tax?from=2026-12-20&to=2026-12-22').set(authHeaders(owner))).status).toBe(200)
    expect((await request(h.app).get('/api/reports/tax?from=2026-12-21&to=2026-12-20').set(authHeaders(accountant))).status).toBe(400)
    expect((await request(h.app).get('/api/reports/tax?from=bad&to=2026-12-22').set(authHeaders(accountant))).status).toBe(400)
    expect((await request(h.app).get('/api/reports/tax?from=2026-12-20&to=2026-12-22&format=pdf').set(authHeaders(accountant))).status).toBe(400)
  })

  it('reconciles credit notes whose refund includes an invoice round-off reversal (line total 299 + round-off 1 = refund 300)', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const ids = seedLookup(h.db)
    const accountant = await login(h.app, ...DEMO.accountant)

    // Sale 299 line total + header round-off 1 = invoice total 300. Full return: refund_total 300, line reversed 299.
    const sale = insertSale(h.db, {
      storeId: ids.storeId,
      invoiceNo: 'FIX-4301',
      businessDate: '2026-12-22',
      createdBy: ids.cashierId,
      customerSnapshot: { name: 'Demo Customer', stateCode: '27' },
      sellerSnapshot: SELLER_SNAPSHOT,
      roundoffPaise: 1,
      lines: [{ productId: ids.productIds['DEMO-PARA-500'], productSnapshot: { name: 'Demo Para 500' }, hsn: '30049099', taxRateBp: 1200, qtyBase: 1, qtyUnits: 1, unitPricePaise: 299, grossPaise: 299, taxablePaise: 267, cgstPaise: 16, sgstPaise: 16, lineTotalPaise: 299, cogsPaise: 100 }],
    })
    insertReturn(h.db, {
      storeId: ids.storeId,
      returnNo: 'CN-4301',
      saleId: sale.saleId,
      businessDate: '2026-12-22',
      createdBy: ids.ownerId,
      refundTotalPaise: 300,
      lines: [{ saleLineId: sale.lineIds[0], productId: ids.productIds['DEMO-PARA-500'], qtyBase: 1, qtyUnits: 1, unitPricePaise: 299, grossReversedPaise: 299, taxableReversedPaise: 267, cgstReversedPaise: 16, sgstReversedPaise: 16, totalReversedPaise: 299, cogsReversedPaise: 100, taxRateBp: 1200 }],
    })

    const res = await request(h.app).get('/api/reports/tax?from=2026-12-22&to=2026-12-22').set(authHeaders(accountant))
    expect(res.status).toBe(200)
    const b = res.body
    // Sales: line 299 + header round-off 1 = header total 300; taxable 267 + tax 32 = 299.
    expect(b.reconciliation.sales).toMatchObject({ documentCount: 1, lineCount: 1, reconciles: true })
    expect(b.reconciliation.sales.header).toMatchObject({ taxablePaise: 267, taxPaise: 32, roundoffPaise: 1, totalPaise: 300 })
    expect(b.reconciliation.sales.differences).toEqual({ taxablePaise: 0, taxPaise: 0, totalPaise: 0 })
    // Returns: line total 299 vs refund 300 is NOT a strict equality; the 1-paise round-off reversal is derived
    // (refund_total_paise - SUM(line totals)) and reconciles because it is a plausible round-off (|x| <= 100).
    expect(b.reconciliation.returns).toMatchObject({ documentCount: 1, lineCount: 1, roundoffPlausible: true, reconciles: true })
    expect(b.reconciliation.returns.lines.totalPaise).toBe(299)
    expect(b.reconciliation.returns.header).toMatchObject({ refundTotalPaise: 300, roundoffReversedPaise: 1, roundoffDerived: true })
    expect(b.reconciliation.returns.differences).toEqual({ taxablePaise: 0, taxPaise: 0, totalPaise: 0 })
    expect(b.reconciliation.reconciles).toBe(true)
    const returnRow = b.registers.returns.rows[0]
    expect(returnRow).toMatchObject({ totalPaise: 299, refundMode: 'cash', originalInvoiceNo: 'FIX-4301' })

    // An implausible derived round-off (refund 400 for a 100 line -> 300 derived) fails reconciliation instead of
    // being silently accepted: lines 299+100=399, refunds 300+400=700, derived round-off 301 > 100.
    insertReturn(h.db, {
      storeId: ids.storeId,
      returnNo: 'CN-4302',
      saleId: sale.saleId,
      businessDate: '2026-12-22',
      createdBy: ids.ownerId,
      refundTotalPaise: 400,
      lines: [{ saleLineId: sale.lineIds[0], productId: ids.productIds['DEMO-PARA-500'], qtyBase: 1, qtyUnits: 1, unitPricePaise: 100, grossReversedPaise: 100, taxableReversedPaise: 90, cgstReversedPaise: 5, sgstReversedPaise: 5, totalReversedPaise: 100, cogsReversedPaise: 50, taxRateBp: 1200 }],
    })
    const mismatched = await request(h.app).get('/api/reports/tax?from=2026-12-22&to=2026-12-22').set(authHeaders(accountant))
    expect(mismatched.status).toBe(200)
    expect(mismatched.body.reconciliation.returns.header.roundoffReversedPaise).toBe(301)
    expect(mismatched.body.reconciliation.returns.roundoffPlausible).toBe(false)
    expect(mismatched.body.reconciliation.returns.reconciles).toBe(false)
    expect(mismatched.body.reconciliation.reconciles).toBe(false)
    // Tax/taxable still reconcile; only the implausible round-off makes the return register fail.
    expect(mismatched.body.reconciliation.returns.differences).toEqual({ taxablePaise: 0, taxPaise: 0, totalPaise: 0 })
  })
})

/* ------------------------------------------------------------------ */
/* FIN-05 COGS / gross profit                                          */
/* ------------------------------------------------------------------ */

describe('FIN-05 COGS and gross profit', () => {
  it('computes COGS from lot cost (120 units @ ₹600, sell 3 for ₹24), reverses returns and breaks down product/lot/invoice/supplier', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const ids = seedLookup(h.db)
    const accountant = await login(h.app, ...DEMO.accountant)
    const owner = await login(h.app, ...DEMO.owner)
    const cashier = await login(h.app, ...DEMO.cashier)
    const pharmacist = await login(h.app, ...DEMO.pharmacist)

    // 10+2 strips @ ₹600 = 120 tablets at 500 paise each = ₹600 cost layer.
    const cogsProduct = insertProduct(h.db, { storeId: ids.storeId, sku: 'COGS-DEMO', name: 'Cogs Demo Tablet', packSizeBase: 10, hsn: '30049099', rack: 'Z-05' })
    const secondSupplier = insertSupplier(h.db, { storeId: ids.storeId, code: 'SUP-COGS', name: 'Second Cogs Supplier', gstin: '27AAACX1234E1Z5', state: 'Maharashtra', stateCode: '27' })
    const lot1 = insertLot(h.db, { storeId: ids.storeId, productId: cogsProduct, supplierId: ids.supplier1Id, batchNo: 'COGS-L1', expiryDate: '2027-12-31', mrpPaise: 800, packSizeBase: 10, landedCostMicros: 500_000_000, qtyBase: 120, businessDate: '2026-12-22' })
    const lot2 = insertLot(h.db, { storeId: ids.storeId, productId: cogsProduct, supplierId: secondSupplier, batchNo: 'COGS-L2', expiryDate: '2027-12-31', mrpPaise: 800, packSizeBase: 10, landedCostMicros: 600_000_000, qtyBase: 50, businessDate: '2026-12-22' })

    // Sell 3 tablets for gross ₹24: taxable 2143, CGST 129, SGST 128, COGS 3 * 500 = 1500.
    const s1 = insertSale(h.db, {
      storeId: ids.storeId,
      invoiceNo: 'FIX-5001',
      businessDate: '2026-12-22',
      createdBy: ids.cashierId,
      customerSnapshot: { name: 'Demo Customer', stateCode: '27' },
      lines: [{ productId: cogsProduct, productSnapshot: { name: 'Cogs Demo Tablet' }, hsn: '30049099', taxRateBp: 1200, qtyBase: 3, qtyUnits: 3, unitPricePaise: 800, grossPaise: 2400, taxablePaise: 2143, cgstPaise: 129, sgstPaise: 128, lineTotalPaise: 2400, cogsPaise: 1500, lotId: lot1, lotQtyBase: 3, unitCostMicros: 500_000_000, batchSnapshot: 'COGS-L1', expirySnapshot: '2027-12-31' }],
      tenders: [{ mode: 'cash', amountPaise: 2400 }],
    })
    // Sell 4 tablets from the ₹6/unit cost lot for gross ₹32: taxable 2857, COGS 2400.
    insertSale(h.db, {
      storeId: ids.storeId,
      invoiceNo: 'FIX-5002',
      businessDate: '2026-12-23',
      createdBy: ids.cashierId,
      customerSnapshot: { name: 'Demo Customer', stateCode: '27' },
      lines: [{ productId: cogsProduct, productSnapshot: { name: 'Cogs Demo Tablet' }, hsn: '30049099', taxRateBp: 1200, qtyBase: 4, qtyUnits: 4, unitPricePaise: 800, grossPaise: 3200, taxablePaise: 2857, cgstPaise: 172, sgstPaise: 171, lineTotalPaise: 3200, cogsPaise: 2400, lotId: lot2, lotQtyBase: 4, unitCostMicros: 600_000_000, batchSnapshot: 'COGS-L2', expirySnapshot: '2027-12-31' }],
      tenders: [{ mode: 'cash', amountPaise: 3200 }],
    })
    // Return 1 tablet of FIX-5001: taxable 714, tax 86, refund 800, COGS reversed 500.
    insertReturn(h.db, {
      storeId: ids.storeId,
      returnNo: 'CN-5001',
      saleId: s1.saleId,
      businessDate: '2026-12-23',
      createdBy: ids.ownerId,
      lines: [{ saleLineId: s1.lineIds[0], productId: cogsProduct, qtyBase: 1, qtyUnits: 1, unitPricePaise: 800, grossReversedPaise: 800, taxableReversedPaise: 714, cgstReversedPaise: 43, sgstReversedPaise: 43, totalReversedPaise: 800, cogsReversedPaise: 500, taxRateBp: 1200, lotAllocations: [{ saleLineLotId: s1.lineLots[0].saleLineLotId, lotId: lot1, qtyBase: 1, cogsReversedPaise: 500 }] }],
    })

    const res = await request(h.app).get('/api/reports/profit?from=2026-12-22&to=2026-12-23').set(authHeaders(accountant))
    expect(res.status).toBe(200)
    const b = res.body
    expect(b.basis).toBe('accrual')
    expect(b.drillDowns).toEqual({
      salesRegister: '/api/reports/tax?from=2026-12-22&to=2026-12-23',
      salesSummary: '/api/reports/sales?from=2026-12-22&to=2026-12-23',
      inventoryValuation: '/api/reports/inventory?asOf=2026-12-23',
      operatorAudit: '/api/reports/audit?from=2026-12-22&to=2026-12-23',
    })
    // Revenue excl tax: (2143 + 2857) - 714 = 4286. COGS: (1500 + 2400) - 500 = 3400. GP = 886.
    expect(b.revenueExTaxPaise).toBe(4286)
    expect(b.cogsPaise).toBe(3400)
    expect(b.grossProfitPaise).toBe(886)
    expect(b.grossMarginBp).toBe(2067)
    expect(b.sales).toEqual({ lineCount: 2, taxablePaise: 5000, cogsPaise: 3900 })
    expect(b.returns).toMatchObject({ count: 1, lineCount: 1, taxableReversedPaise: 714, cogsReversedPaise: 500, taxReversedPaise: 86, refundTotalPaise: 800 })
    expect(b.missingCostFlag).toBe(false)
    expect(b.missingCostLineCount).toBe(0)

    expect(b.byProduct).toHaveLength(1)
    expect(b.byProduct[0]).toMatchObject({
      productId: cogsProduct,
      skuCode: 'COGS-DEMO',
      productName: 'Cogs Demo Tablet',
      qtySoldBase: 7,
      qtyReturnedBase: 1,
      qtyNetBase: 6,
      salesTaxablePaise: 5000,
      returnsTaxablePaise: 714,
      revenuePaise: 4286,
      salesCogsPaise: 3900,
      returnsCogsPaise: 500,
      cogsPaise: 3400,
      grossProfitPaise: 886,
      missingCost: false,
    })

    // Lot 1: 3 sold - 1 returned = 2 net; revenue 2143 - 714 = 1429; COGS 1500 - 500 = 1000; GP 429.
    // Lot 2: 4 sold; revenue 2857; COGS 2400; GP 457. (byLot is sorted by revenue desc, so look up by lot id.)
    expect(b.byLot).toHaveLength(2)
    const lot1Row = (b.byLot as Array<Record<string, any>>).find((l) => l.lotId === lot1)!
    const lot2Row = (b.byLot as Array<Record<string, any>>).find((l) => l.lotId === lot2)!
    expect(lot1Row).toMatchObject({ lotId: lot1, batchNo: 'COGS-L1', productId: cogsProduct, supplierId: ids.supplier1Id, qtySoldBase: 3, qtyReturnedBase: 1, qtyNetBase: 2, revenuePaise: 1429, cogsPaise: 1000, grossProfitPaise: 429 })
    expect(lot2Row).toMatchObject({ lotId: lot2, batchNo: 'COGS-L2', supplierId: secondSupplier, qtySoldBase: 4, qtyReturnedBase: 0, qtyNetBase: 4, revenuePaise: 2857, cogsPaise: 2400, grossProfitPaise: 457 })

    const inv1 = (b.byInvoice as Array<Record<string, any>>).find((i) => i.invoiceNo === 'FIX-5001')!
    expect(inv1).toMatchObject({ saleId: s1.saleId, businessDate: '2026-12-22', qtyNetBase: 2, revenuePaise: 1429, cogsPaise: 1000, grossProfitPaise: 429, hasReturns: true })
    const inv2 = (b.byInvoice as Array<Record<string, any>>).find((i) => i.invoiceNo === 'FIX-5002')!
    expect(inv2).toMatchObject({ businessDate: '2026-12-23', qtyNetBase: 4, revenuePaise: 2857, cogsPaise: 2400, grossProfitPaise: 457, hasReturns: false })

    const sup1 = (b.bySupplier as Array<Record<string, any>>).find((s) => s.supplierId === ids.supplier1Id)!
    expect(sup1).toMatchObject({ supplierName: 'Demo Distributors', qtyNetBase: 2, revenuePaise: 1429, cogsPaise: 1000, grossProfitPaise: 429 })
    const sup2 = (b.bySupplier as Array<Record<string, any>>).find((s) => s.supplierId === secondSupplier)!
    expect(sup2).toMatchObject({ supplierName: 'Second Cogs Supplier', qtyNetBase: 4, revenuePaise: 2857, cogsPaise: 2400, grossProfitPaise: 457 })

    // First day only: no return yet -> revenue 2143, COGS 1500, GP 643.
    const day1 = await request(h.app).get('/api/reports/profit?from=2026-12-22&to=2026-12-22').set(authHeaders(accountant))
    expect(day1.status).toBe(200)
    expect(day1.body.revenueExTaxPaise).toBe(2143)
    expect(day1.body.cogsPaise).toBe(1500)
    expect(day1.body.grossProfitPaise).toBe(643)
    expect(day1.body.returns.count).toBe(0)
    expect(day1.body.byLot).toHaveLength(1)
    expect(day1.body.byLot[0]).toMatchObject({ lotId: lot1, qtyNetBase: 3, revenuePaise: 2143, cogsPaise: 1500 })
    expect(day1.body.bySupplier).toHaveLength(1)
    expect(day1.body.bySupplier[0].supplierId).toBe(ids.supplier1Id)

    // CSV export of the product breakdown.
    const csvRes = await request(h.app).get('/api/reports/profit?from=2026-12-22&to=2026-12-23&format=csv').set(authHeaders(accountant))
    expect(csvRes.status).toBe(200)
    expect(csvRes.headers['content-type']).toMatch(/text\/csv/)
    expect(csvRes.headers['x-report-row-count']).toBe('1')
    const lines = csvLines(csvRes.text)
    expect(lines).toHaveLength(2)
    expect(lines[0]).toBe((b.csvColumns as string[]).join(','))
    expect(lines[1]).toBe(`${cogsProduct},COGS-DEMO,Cogs Demo Tablet,7,1,6,5000,714,4286,3900,500,3400,886,false`)
    expect(count(h.db, "SELECT COUNT(*) AS c FROM audit_events WHERE action = 'report.exported' AND entity_id = 'profit'")).toBe(1)

    // Permissions: cashier lacks report.profit; pharmacist and owner have it; accountant has it.
    expect((await request(h.app).get('/api/reports/profit?from=2026-12-22&to=2026-12-23').set(authHeaders(cashier))).status).toBe(403)
    expect((await request(h.app).get('/api/reports/profit?from=2026-12-22&to=2026-12-23').set(authHeaders(pharmacist))).status).toBe(200)
    expect((await request(h.app).get('/api/reports/profit?from=2026-12-22&to=2026-12-23').set(authHeaders(owner))).status).toBe(200)
    expect((await request(h.app).get('/api/reports/profit?from=2026-12-23&to=2026-12-22').set(authHeaders(accountant))).status).toBe(400)
  })

  it('flags sale lines with zero captured COGS as missing cost', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const ids = seedLookup(h.db)
    const accountant = await login(h.app, ...DEMO.accountant)
    insertSale(h.db, {
      storeId: ids.storeId,
      invoiceNo: 'FIX-5101',
      businessDate: '2026-12-22',
      createdBy: ids.cashierId,
      customerSnapshot: {},
      lines: [{ productId: ids.productIds['DEMO-PARA-500'], productSnapshot: { name: 'Demo Para 500' }, taxRateBp: 1200, qtyBase: 2, taxablePaise: 1000, cgstPaise: 60, sgstPaise: 60, lineTotalPaise: 1120, cogsPaise: 0 }],
    })
    const res = await request(h.app).get('/api/reports/profit?from=2026-12-22&to=2026-12-22').set(authHeaders(accountant))
    expect(res.status).toBe(200)
    expect(res.body.revenueExTaxPaise).toBe(1000)
    expect(res.body.cogsPaise).toBe(0)
    expect(res.body.grossProfitPaise).toBe(1000)
    expect(res.body.missingCostFlag).toBe(true)
    expect(res.body.missingCostLineCount).toBe(1)
    expect(res.body.missingCost).toMatchObject({ flag: true, lineCount: 1 })
    expect(res.body.missingCostTreatment).toBe('included_at_zero_cost_flagged')
    expect(res.body.cogsComplete).toBe(false)
    expect(res.body.missingCostAffectedPaise).toBe(1000)
    expect(typeof res.body.definitions.missingCost).toBe('string')
    expect(res.body.definitions.missingCost).toMatch(/INCLUDED in revenue, COGS and gross profit at zero cost/)
    expect(res.body.definitions.missingCost).toMatch(/cogsComplete = false/)
    expect(res.body.missingCost.lines[0]).toMatchObject({ invoiceNo: 'FIX-5101', productId: ids.productIds['DEMO-PARA-500'], qtyBase: 2, taxablePaise: 1000 })
    expect(res.body.byProduct[0]).toMatchObject({ qtyNetBase: 2, cogsPaise: 0, missingCost: true })
    // Non-zero COGS invoices are not flagged.
    expect(res.body.missingCost.lines.map((l: { invoiceNo: string }) => l.invoiceNo)).not.toContain('FIX-0000')
  })

  it('keeps gross profit on the accrual basis: credit vs cash tender and later collections do not change revenue or COGS', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const ids = seedLookup(h.db)
    const accountant = await login(h.app, ...DEMO.accountant)
    const owner = await login(h.app, ...DEMO.owner)

    const saleLine = { productId: ids.productIds['DEMO-PARA-500'], productSnapshot: { name: 'Demo Para 500' }, taxRateBp: 1200, qtyBase: 2, taxablePaise: 1786, cgstPaise: 107, sgstPaise: 107, lineTotalPaise: 2000, cogsPaise: 1000 }
    // Identical baskets: one paid by cash, one on credit.
    insertSale(h.db, { storeId: ids.storeId, invoiceNo: 'FIX-5201', businessDate: '2026-12-22', createdBy: ids.cashierId, customerSnapshot: {}, lines: [saleLine], tenders: [{ mode: 'cash', amountPaise: 2000 }] })
    insertSale(h.db, { storeId: ids.storeId, invoiceNo: 'FIX-5202', businessDate: '2026-12-22', createdBy: ids.cashierId, customerSnapshot: { name: 'Demo Customer', stateCode: '27' }, customerId: ids.customer1Id, lines: [saleLine], tenders: [{ mode: 'credit', amountPaise: 2000 }] })
    insertLedgerEntry(h.db, { storeId: ids.storeId, partyType: 'customer', partyId: ids.customer1Id, entryType: 'sale', docType: 'sale', docNo: 'FIX-5202', docDate: '2026-12-22', amountPaise: 2000 })

    const before = await request(h.app).get('/api/reports/profit?from=2026-12-22&to=2026-12-22').set(authHeaders(accountant))
    expect(before.status).toBe(200)
    // Revenue 1786 + 1786; COGS 1000 + 1000; gross profit 1572 regardless of tender mode.
    expect(before.body.revenueExTaxPaise).toBe(3572)
    expect(before.body.cogsPaise).toBe(2000)
    expect(before.body.grossProfitPaise).toBe(1572)
    expect(before.body.byInvoice).toHaveLength(2)
    const cashBill = (before.body.byInvoice as Array<Record<string, any>>).find((i) => i.invoiceNo === 'FIX-5201')!
    const creditBill = (before.body.byInvoice as Array<Record<string, any>>).find((i) => i.invoiceNo === 'FIX-5202')!
    expect(cashBill).toMatchObject({ revenuePaise: 1786, cogsPaise: 1000, grossProfitPaise: 786 })
    expect(creditBill).toMatchObject({ revenuePaise: 1786, cogsPaise: 1000, grossProfitPaise: 786 })
    expect(before.body).not.toHaveProperty('collections')
    expect(before.body.basis).toBe('accrual')
    expect(before.body.drillDowns).toMatchObject({ salesRegister: '/api/reports/tax?from=2026-12-22&to=2026-12-22', inventoryValuation: '/api/reports/inventory?asOf=2026-12-22' })

    // Collecting the credit bill later is a cash/ledger event; it must not change revenue, COGS or profit.
    const pay = await request(h.app)
      .post('/api/payments')
      .set(authHeaders(owner))
      .send({ partyType: 'customer', partyId: ids.customer1Id, amountPaise: 2000, mode: 'cash', idempotencyKey: 'profit-collect-1' })
    expect(pay.status).toBe(200)
    expect(pay.body.ledgerBalancePaise).toBe(0)

    const after = await request(h.app).get('/api/reports/profit?from=2026-12-22&to=2026-12-22').set(authHeaders(accountant))
    expect(after.body.revenueExTaxPaise).toBe(3572)
    expect(after.body.cogsPaise).toBe(2000)
    expect(after.body.grossProfitPaise).toBe(1572)
    expect(after.body.byInvoice).toEqual(before.body.byInvoice)
    expect(after.body.byProduct).toEqual(before.body.byProduct)
    // The cash receipt is visible in the ledger/shift but is not revenue.
    const ledger = await request(h.app).get(`/api/ledger/customer/${ids.customer1Id}`).set(authHeaders(accountant))
    expect(ledger.body.totalBalancePaise).toBe(0)
  })
})

/* ------------------------------------------------------------------ */
/* RPT-02 inventory valuation                                          */
/* ------------------------------------------------------------------ */

describe('RPT-02 inventory valuation and movement reconciliation', () => {
  it('values lots by state as of a date, aggregates SKUs, reconciles movements and supports filters/CSV', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const ids = seedLookup(h.db)
    const accountant = await login(h.app, ...DEMO.accountant)
    const pharmacist = await login(h.app, ...DEMO.pharmacist)
    const stock = await login(h.app, ...DEMO.stock)
    const cashier = await login(h.app, ...DEMO.cashier)

    // Fast/slow activity comes from posted sales in the 30 / 90 days ending asOf (these sales deliberately
    // do not create stock movements, so on-hand valuation below is unchanged and reconciles to the ledger).
    insertSale(h.db, {
      storeId: ids.storeId,
      invoiceNo: 'FIX-INV-ACT-1',
      businessDate: '2026-12-20',
      createdBy: ids.cashierId,
      customerSnapshot: {},
      lines: [{ productId: ids.productIds['DEMO-PARA-500'], productSnapshot: { name: 'Demo Para 500' }, qtyBase: 5, taxablePaise: 5000, lineTotalPaise: 5000, cogsPaise: 0 }],
    })
    insertSale(h.db, {
      storeId: ids.storeId,
      invoiceNo: 'FIX-INV-ACT-2',
      businessDate: '2026-10-01',
      createdBy: ids.cashierId,
      customerSnapshot: {},
      lines: [{ productId: ids.productIds['DEMO-VITC-500'], productSnapshot: { name: 'Demo Vitamin C' }, qtyBase: 3, taxablePaise: 3000, lineTotalPaise: 3000, cogsPaise: 0 }],
    })

    // Baseline: 11 seed lots, 699 saleable units, per-lot rounded cost value 1992 paise.
    const baseline = await request(h.app).get('/api/reports/inventory?asOf=2026-12-22').set(authHeaders(accountant))
    expect(baseline.status).toBe(200)
    expect(baseline.body.asOf).toBe('2026-12-22')
    expect(baseline.body.totalLots).toBe(11)
    expect(baseline.body.returnedLots).toBe(11)
    expect(baseline.body.totals).toEqual({
      lots: 11,
      qtyBase: 699,
      costValuePaise: 1992,
      saleableQtyBase: 699,
      saleableValuePaise: 1992,
      quarantinedQtyBase: 0,
      quarantinedValuePaise: 0,
      otherValuePaise: 0,
    })
    expect(baseline.body.skuSummary).toHaveLength(10)
    const paraSku = (baseline.body.skuSummary as Array<Record<string, any>>).find((s) => s.skuCode === 'DEMO-PARA-500')!
    expect(paraSku).toMatchObject({ lots: 2, qtyBase: 220, costValuePaise: 406, saleableValuePaise: 406, qtySold30Base: 5, qtySold90Base: 5, activity: 'fast' })
    const vitcSku = (baseline.body.skuSummary as Array<Record<string, any>>).find((s) => s.skuCode === 'DEMO-VITC-500')!
    expect(vitcSku).toMatchObject({ qtySold30Base: 0, qtySold90Base: 3, activity: 'slow' })
    const azithSku = (baseline.body.skuSummary as Array<Record<string, any>>).find((s) => s.skuCode === 'DEMO-AZITH-250')!
    expect(azithSku).toMatchObject({ qtySold30Base: 0, qtySold90Base: 0, activity: 'none' })
    const baselineLots = baseline.body.lots as Array<Record<string, any>>
    const dpA = baselineLots.find((l) => l.batchNo === 'DP500-A')!
    expect(dpA).toMatchObject({ skuCode: 'DEMO-PARA-500', lotId: ids.lotIds['DP500-A'], rack: 'A-01', expiryDate: '2027-02-28', unitCostMicros: 1_800_000, totalQtyBase: 120, costValuePaise: 216, saleableValuePaise: 216, quarantinedValuePaise: 0, otherValuePaise: 0, expiredAsOf: false })
    expect(dpA.states).toMatchObject({ saleable: 120, reserved: 0, quarantined: 0, expired: 0, recalled: 0, returned: 0, disposed: 0, in_transit: 0 })
    // opening + inbound - outbound = closing = on-hand.
    expect(baseline.body.movementSummary).toMatchObject({ openingQty: 699, inboundQty: 0, outboundQty: 0, netOtherQty: 0, closingQty: 699, lotQtyBeforeStatusFilter: 699, reconciles: true })
    expect(baseline.body.movementSummary.byType).toEqual([{ type: 'opening', count: 11, qtyDelta: 699 }])
    // Totals equal the sum of per-lot values (no float drift).
    const lotsSum = (baseline.body.lots as Array<Record<string, any>>).reduce((s, l) => s + l.costValuePaise, 0)
    expect(lotsSum).toBe(1992)

    // Moves on 2026-12-22: sell 3 of DP500-A, quarantine 10 of DP500-B; a 2026-12-23 sale is excluded until that date.
    insertStockMovement(h.db, { storeId: ids.storeId, lotId: ids.lotIds['DP500-A'], productId: ids.productIds['DEMO-PARA-500'], type: 'sale', state: 'saleable', qtyDelta: -3, businessDate: '2026-12-22', sourceType: 'sale', sourceId: 'FIX-INV-SALE-1', createdAt: '2026-12-22T12:00:00.000Z' })
    insertStockMovement(h.db, { storeId: ids.storeId, lotId: ids.lotIds['DP500-A'], productId: ids.productIds['DEMO-PARA-500'], type: 'sale', state: 'saleable', qtyDelta: -5, businessDate: '2026-12-23', sourceType: 'sale', sourceId: 'FIX-INV-SALE-2', createdAt: '2026-12-23T12:00:00.000Z' })
    const quarantineGroup = 'quarantine-fixture-group'
    insertStockMovement(h.db, { storeId: ids.storeId, lotId: ids.lotIds['DP500-B'], productId: ids.productIds['DEMO-PARA-500'], type: 'quarantine', state: 'saleable', qtyDelta: -10, businessDate: '2026-12-22', sourceType: 'quarantine', sourceId: 'Q-1', movementGroupId: quarantineGroup })
    insertStockMovement(h.db, { storeId: ids.storeId, lotId: ids.lotIds['DP500-B'], productId: ids.productIds['DEMO-PARA-500'], type: 'quarantine', state: 'quarantined', qtyDelta: 10, businessDate: '2026-12-22', sourceType: 'quarantine', sourceId: 'Q-1', movementGroupId: quarantineGroup })

    const asOf22 = await request(h.app).get('/api/reports/inventory?asOf=2026-12-22').set(authHeaders(accountant))
    expect(asOf22.status).toBe(200)
    // DP500-A: 120 - 3 = 117 saleable -> round(1.8 * 117) = 211. DP500-B: 90 saleable (171) + 10 quarantined (19) = 190.
    const lots22 = asOf22.body.lots as Array<Record<string, any>>
    expect(lots22.find((l) => l.lotId === ids.lotIds['DP500-A'])).toMatchObject({ totalQtyBase: 117, costValuePaise: 211, saleableValuePaise: 211 })
    expect(lots22.find((l) => l.lotId === ids.lotIds['DP500-B'])).toMatchObject({ totalQtyBase: 100, costValuePaise: 190, saleableValuePaise: 171, quarantinedValuePaise: 19, otherValuePaise: 0 })
    expect((lots22.find((l) => l.lotId === ids.lotIds['DP500-B'])!.states as Record<string, number>)).toMatchObject({ saleable: 90, quarantined: 10 })
    expect(asOf22.body.totals).toEqual({
      lots: 11,
      qtyBase: 696,
      costValuePaise: 1987,
      saleableQtyBase: 686,
      saleableValuePaise: 1968,
      quarantinedQtyBase: 10,
      quarantinedValuePaise: 19,
      otherValuePaise: 0,
    })
    // Type-level sums: opening 699, sale -3, quarantine pair nets 0 (state transfer) -> closing 696.
    expect(asOf22.body.movementSummary).toMatchObject({ openingQty: 699, inboundQty: 0, outboundQty: -3, netOtherQty: -3, closingQty: 696, lotQtyBeforeStatusFilter: 696, reconciles: true })
    expect(asOf22.body.movementSummary.byType).toEqual(
      expect.arrayContaining([
        { type: 'opening', count: 11, qtyDelta: 699 },
        { type: 'sale', count: 1, qtyDelta: -3 },
        { type: 'quarantine', count: 2, qtyDelta: 0 },
      ]),
    )
    const skuB = (asOf22.body.skuSummary as Array<Record<string, any>>).find((s) => s.skuCode === 'DEMO-PARA-500')!
    expect(skuB).toMatchObject({ qtyBase: 217, saleableQtyBase: 207, quarantinedQtyBase: 10, costValuePaise: 401, saleableValuePaise: 382, quarantinedValuePaise: 19, otherValuePaise: 0 })

    // Next day includes the -5 sale: DP500-A = 112 saleable -> round(1.8*112) = 202; closing 691.
    const asOf23 = await request(h.app).get('/api/reports/inventory?asOf=2026-12-23').set(authHeaders(accountant))
    expect(asOf23.body.totals).toMatchObject({ qtyBase: 691, costValuePaise: 1978, saleableQtyBase: 681, saleableValuePaise: 1959, quarantinedQtyBase: 10, quarantinedValuePaise: 19 })
    expect(asOf23.body.movementSummary).toMatchObject({ openingQty: 699, inboundQty: 0, outboundQty: -8, netOtherQty: -8, closingQty: 691, reconciles: true })

    // Before the opening movements' accounting date the as-of view is empty and still reconciles.
    const asOf21 = await request(h.app).get('/api/reports/inventory?asOf=2026-12-21').set(authHeaders(accountant))
    expect(asOf21.body.totals.qtyBase).toBe(0)
    expect(asOf21.body.totals.costValuePaise).toBe(0)
    expect(asOf21.body.movementSummary).toMatchObject({ openingQty: 0, closingQty: 0, reconciles: true })

    // Filters: status, product, rack.
    const quarantined = await request(h.app).get('/api/reports/inventory?asOf=2026-12-22&status=quarantined').set(authHeaders(accountant))
    expect(quarantined.status).toBe(200)
    expect(quarantined.body.totalLots).toBe(1)
    expect(quarantined.body.lots[0]).toMatchObject({ lotId: ids.lotIds['DP500-B'], skuCode: 'DEMO-PARA-500', totalQtyBase: 100, quarantinedValuePaise: 19 })
    expect(quarantined.body.totals).toMatchObject({ lots: 1, qtyBase: 100, costValuePaise: 190, saleableQtyBase: 90, quarantinedQtyBase: 10 })
    const byProduct = await request(h.app).get(`/api/reports/inventory?asOf=2026-12-22&productId=${ids.productIds['DEMO-PARA-500']}`).set(authHeaders(accountant))
    expect(byProduct.body.totalLots).toBe(2)
    expect(byProduct.body.skuSummary).toHaveLength(1)
    expect(byProduct.body.movementSummary.closingQty).toBe(217)
    expect(byProduct.body.movementSummary.reconciles).toBe(true)
    const byRack = await request(h.app).get('/api/reports/inventory?asOf=2026-12-22&rack=A-01').set(authHeaders(accountant))
    expect(byRack.body.totalLots).toBe(1)
    expect(byRack.body.lots[0].lotId).toBe(ids.lotIds['DP500-A'])
    expect((await request(h.app).get('/api/reports/inventory?asOf=2026-12-22&status=empty').set(authHeaders(accountant))).body.totalLots).toBe(0)
    expect((await request(h.app).get('/api/reports/inventory?asOf=2026-12-22&status=bogus').set(authHeaders(accountant))).status).toBe(400)
    expect((await request(h.app).get('/api/reports/inventory?asOf=not-a-date').set(authHeaders(accountant))).status).toBe(400)

    // Supplier filter (all seed lots belong to SUP-01; SUP-02 has none) and expiry buckets.
    const allSup1 = await request(h.app).get(`/api/reports/inventory?asOf=2026-12-22&supplierId=${ids.supplier1Id}`).set(authHeaders(accountant))
    expect(allSup1.status).toBe(200)
    expect(allSup1.body.totalLots).toBe(11)
    expect(allSup1.body.filters.supplierId).toBe(ids.supplier1Id)
    const noSup2 = await request(h.app).get(`/api/reports/inventory?asOf=2026-12-22&supplierId=${ids.supplier2Id}`).set(authHeaders(accountant))
    expect(noSup2.status).toBe(200)
    expect(noSup2.body.totalLots).toBe(0)
    expect(noSup2.body.movementSummary).toMatchObject({ openingQty: 0, closingQty: 0, reconciles: true })
    const within30 = await request(h.app).get('/api/reports/inventory?asOf=2026-12-22&expiryBucket=within30').set(authHeaders(accountant))
    expect(within30.status).toBe(200)
    expect(within30.body.totalLots).toBe(1)
    expect(within30.body.lots[0]).toMatchObject({ batchNo: 'EXP-30', expiryDate: '2027-01-21' })
    expect(within30.body.totals).toMatchObject({ qtyBase: 25, costValuePaise: 38 })
    expect((await request(h.app).get('/api/reports/inventory?asOf=2026-12-22&expiryBucket=within60').set(authHeaders(accountant))).body.totalLots).toBe(1)
    const within90 = await request(h.app).get('/api/reports/inventory?asOf=2026-12-22&expiryBucket=within90').set(authHeaders(accountant))
    expect(within90.body.totalLots).toBe(2)
    // DP500-A now has 117 saleable after the 3-unit sale (value 211) + EXP-30 25 units (value 38).
    expect(within90.body.totals).toMatchObject({ qtyBase: 142, costValuePaise: 249 })
    expect((await request(h.app).get('/api/reports/inventory?asOf=2026-12-22&expiryBucket=expired').set(authHeaders(accountant))).body.totalLots).toBe(0)
    expect((await request(h.app).get('/api/reports/inventory?asOf=2026-12-22&expiryBucket=bogus').set(authHeaders(accountant))).status).toBe(400)
    // Combined filters: supplier + expiry within 90 -> both seed lots are SUP-01.
    expect((await request(h.app).get(`/api/reports/inventory?asOf=2026-12-22&supplierId=${ids.supplier1Id}&expiryBucket=within90`).set(authHeaders(accountant))).body.totalLots).toBe(2)

    // Reconciliation: cost value = saleable + quarantined + other for every lot and in totals.
    for (const lot of asOf22.body.lots as Array<Record<string, any>>) {
      expect(lot.costValuePaise).toBe(lot.saleableValuePaise + lot.quarantinedValuePaise + lot.otherValuePaise)
    }
    expect(asOf22.body.totals.costValuePaise).toBe(asOf22.body.totals.saleableValuePaise + asOf22.body.totals.quarantinedValuePaise + asOf22.body.totals.otherValuePaise)

    // CSV export: filtered to quarantined -> one data row, documented columns, audited.
    const csvRes = await request(h.app).get('/api/reports/inventory?asOf=2026-12-22&status=quarantined&format=csv').set(authHeaders(accountant))
    expect(csvRes.status).toBe(200)
    expect(csvRes.headers['content-type']).toMatch(/text\/csv/)
    expect(csvRes.headers['x-report-row-count']).toBe('1')
    const csv = csvLines(csvRes.text)
    expect(csv).toHaveLength(2)
    expect(csv[0]).toBe('productId,skuCode,productName,lotId,batchNo,expiryDate,rack,stateSaleable,stateReserved,stateQuarantined,stateExpired,stateRecalled,stateReturned,stateDisposed,stateInTransit,totalQtyBase,unitCostMicros,costValuePaise,saleableValuePaise,quarantinedValuePaise,otherValuePaise')
    expect(csv[1]).toContain('DEMO-PARA-500')
    expect(csv[1]).toContain('DP500-B')
    expect(csv[1]).toContain(',90,0,10,0,0,0,0,0,100,1900000,190,171,19,0')
    expect(count(h.db, "SELECT COUNT(*) AS c FROM audit_events WHERE action = 'report.exported' AND entity_id = 'inventory'")).toBe(1)
    const allCsv = await request(h.app).get('/api/reports/inventory?asOf=2026-12-22&format=csv').set(authHeaders(accountant))
    expect(allCsv.headers['x-report-row-count']).toBe('11')
    expect(csvLines(allCsv.text)).toHaveLength(12)

    // Permissions: cashier cannot read inventory report; pharmacist/stock clerk can.
    expect((await request(h.app).get('/api/reports/inventory?asOf=2026-12-22').set(authHeaders(cashier))).status).toBe(403)
    expect((await request(h.app).get('/api/reports/inventory?asOf=2026-12-22').set(authHeaders(pharmacist))).status).toBe(200)
    expect((await request(h.app).get('/api/reports/inventory?asOf=2026-12-22').set(authHeaders(stock))).status).toBe(200)
  })
})

/* ------------------------------------------------------------------ */
/* RPT-03 operator audit report                                        */
/* ------------------------------------------------------------------ */

describe('RPT-03 operator audit, reprints, voids and closing report', () => {
  it('combines audit, print, void, shift and adjustment events without duplicates, filters correctly and exports CSV', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const ids = seedLookup(h.db)
    const owner = await login(h.app, ...DEMO.owner)
    const cashier = await login(h.app, ...DEMO.cashier)
    const accountant = await login(h.app, ...DEMO.accountant)
    const stock = await login(h.app, ...DEMO.stock)
    const pharmacist = await login(h.app, ...DEMO.pharmacist)
    const seedShiftId = ids.openShiftId as string

    // Real audited operations: close seeded shift, open new shift, add expense, update store.
    expect((await request(h.app).post(`/api/shifts/${seedShiftId}/close`).set(authHeaders(cashier)).send({ countedCashPaise: 200000, idempotencyKey: 'audit-seed-close-1' })).status).toBe(200)
    const opened = await request(h.app).post('/api/shifts/open').set(authHeaders(owner)).send({ openingCashPaise: 100000 })
    expect(opened.status).toBe(200)
    const expense = await request(h.app).post('/api/expenses').set(authHeaders(owner)).send({ category: 'Cleaning', amountPaise: 5000, note: 'Evening cleaning', idempotencyKey: 'audit-exp-cleaning-1' })
    expect(expense.status).toBe(200)
    expect((await request(h.app).put('/api/store').set(authHeaders(owner)).send({ phone: '020-9999-0000' })).status).toBe(200)

    // Non-audited fixtures that the operator report must still surface: void, reprints, stock adjustment.
    const voidSale = insertSale(h.db, {
      storeId: ids.storeId,
      invoiceNo: 'FIX-6001',
      businessDate: '2026-12-22',
      status: 'voided',
      createdBy: ids.cashierId,
      customerSnapshot: {},
      lines: [{ productId: ids.productIds['DEMO-PARA-500'], taxRateBp: 1200, qtyBase: 1, taxablePaise: 4464, cgstPaise: 268, sgstPaise: 268, lineTotalPaise: 5000, cogsPaise: 2000 }],
    })
    const voidId = insertSaleVoid(h.db, { storeId: ids.storeId, saleId: voidSale.saleId, voidNo: 'VOID-6001', reason: 'Customer cancelled', refundTotalPaise: 5000, createdBy: ids.cashierId, createdAt: '2026-12-22T11:00:00.000Z' })
    insertPrintEvent(h.db, { storeId: ids.storeId, saleId: voidSale.saleId, kind: 'receipt', format: '80mm', action: 'print', actorUserId: ids.cashierId, note: 'Original receipt', createdAt: '2026-12-22T10:00:00.000Z' })
    insertPrintEvent(h.db, { storeId: ids.storeId, saleId: voidSale.saleId, kind: 'receipt', format: '80mm', action: 'reprint', actorUserId: ids.cashierId, note: 'Customer copy', createdAt: '2026-12-22T11:05:00.000Z' })
    const adjustmentId = insertStockMovement(h.db, {
      storeId: ids.storeId,
      lotId: ids.lotIds['DP500-A'],
      productId: ids.productIds['DEMO-PARA-500'],
      type: 'adjustment',
      state: 'saleable',
      qtyDelta: -2,
      businessDate: '2026-12-22',
      sourceType: 'stock_count',
      sourceId: 'CNT-FIX-1',
      reason: 'Count variance',
      actorUserId: ids.ownerId,
      createdAt: '2026-12-22T10:00:00.000Z',
    })

    const res = await request(h.app).get('/api/reports/audit?from=2026-12-22&to=2026-12-22').set(authHeaders(owner))
    expect(res.status).toBe(200)
    const b = res.body
    const items = b.items as Array<Record<string, any>>
    const actionCount = (action: string) => items.filter((i) => i.action === action).length

    // Combined sources are present.
    for (const action of ['sale.voided', 'print.print', 'print.reprint', 'inventory.adjusted', 'shift.closed', 'shift.opened', 'expense.created', 'store.updated']) {
      expect(actionCount(action)).toBeGreaterThanOrEqual(1)
    }
    // Audit already covers the shift close, expense and store update: supplemental rows must be de-duplicated.
    // The seeded shift opening was never audited (seed inserts the row directly), so the shifts table supplies it
    // while the newly opened shift comes from its audited shift.opened event.
    expect(actionCount('shift.closed')).toBe(1)
    expect(actionCount('shift.opened')).toBe(2)
    const shiftOpenedItems = items.filter((i) => i.action === 'shift.opened')
    const supplementalOpen = shiftOpenedItems.find((i) => i.source === 'shift')!
    expect(supplementalOpen).toMatchObject({ entityId: seedShiftId, actorUserId: ids.cashierId, actorName: 'Demo Cashier' })
    expect(supplementalOpen.details).toMatchObject({ openingCashPaise: 200000, shiftId: seedShiftId })
    expect(shiftOpenedItems.filter((i) => i.source === 'audit')).toHaveLength(1)
    expect(actionCount('expense.created')).toBe(1)
    expect(actionCount('sale.voided')).toBe(1)
    expect(actionCount('inventory.adjusted')).toBe(1)
    expect(actionCount('print.reprint')).toBe(1)
    expect(actionCount('print.print')).toBe(1)

    expect(b.counts).toMatchObject({ sale_void: 1, print: 2, stock_adjustment: 1, shift: 1, expense: 0 })
    expect(b.counts.audit).toBe(b.total - 5)
    expect(b.total).toBe(items.length)
    // Newest first.
    for (let i = 1; i < items.length; i++) expect(items[i - 1].createdAt >= items[i].createdAt).toBe(true)

    const voidItem = items.find((i) => i.action === 'sale.voided')!
    expect(voidItem).toMatchObject({ source: 'sale_void', entityType: 'sale', entityId: voidSale.saleId, actorUserId: ids.cashierId, actorName: 'Demo Cashier', reason: 'Customer cancelled', amountPaise: 5000, createdAt: '2026-12-22T11:00:00.000Z' })
    expect(voidItem.details).toMatchObject({ voidNo: 'VOID-6001', refundTotalPaise: 5000 })
    expect(String(voidItem.id)).toContain(voidId)

    const reprintItem = items.find((i) => i.action === 'print.reprint')!
    expect(reprintItem).toMatchObject({ source: 'print', entityType: 'sale', entityId: voidSale.saleId, actorUserId: ids.cashierId, actorName: 'Demo Cashier', reason: 'Customer copy', createdAt: '2026-12-22T11:05:00.000Z' })
    expect(reprintItem.details).toMatchObject({ printAction: 'reprint', format: '80mm', kind: 'receipt' })

    const adjustmentItem = items.find((i) => i.action === 'inventory.adjusted')!
    expect(adjustmentItem).toMatchObject({ source: 'stock_adjustment', entityType: 'lot', entityId: adjustmentId, actorUserId: ids.ownerId, reason: 'Count variance' })
    expect(adjustmentItem.details).toMatchObject({ lotId: ids.lotIds['DP500-A'], qtyDelta: -2, state: 'saleable', sourceType: 'stock_count', sourceId: 'CNT-FIX-1' })

    // Closing report details from the audited shift.closed event.
    const shiftClosed = items.find((i) => i.action === 'shift.closed')!
    expect(shiftClosed).toMatchObject({ source: 'audit', entityType: 'shift', entityId: seedShiftId, actorUserId: ids.cashierId })
    expect(shiftClosed.details.after).toMatchObject({ status: 'closed', expectedCashPaise: 200000, countedCashPaise: 200000, variancePaise: 0 })
    const expenseItem = items.find((i) => i.action === 'expense.created')!
    expect(expenseItem.source).toBe('audit')
    expect(expenseItem.details.after).toMatchObject({ category: 'Cleaning', amountPaise: 5000 })

    // action filters
    const onlyReprints = await request(h.app).get('/api/reports/audit?from=2026-12-22&to=2026-12-22&action=print.reprint').set(authHeaders(owner))
    expect(onlyReprints.status).toBe(200)
    expect(onlyReprints.body.total).toBe(1)
    expect(onlyReprints.body.items[0]).toMatchObject({ action: 'print.reprint', source: 'print' })
    expect(onlyReprints.body.counts).toMatchObject({ audit: 0, print: 1, sale_void: 0, shift: 0, stock_adjustment: 0, expense: 0 })

    const onlyVoids = await request(h.app).get('/api/reports/audit?from=2026-12-22&to=2026-12-22&action=sale.voided').set(authHeaders(owner))
    expect(onlyVoids.body.total).toBe(1)
    expect(onlyVoids.body.items[0].source).toBe('sale_void')
    expect(onlyVoids.body.counts).toEqual({ audit: 0, print: 0, sale_void: 1, shift: 0, stock_adjustment: 0, expense: 0, margin_alert: 0, discount_alert: 0 })

    const onlyShiftClosed = await request(h.app).get('/api/reports/audit?from=2026-12-22&to=2026-12-22&action=shift.closed').set(authHeaders(owner))
    expect(onlyShiftClosed.body.total).toBe(1)
    expect(onlyShiftClosed.body.items[0].source).toBe('audit')

    const onlyAdjust = await request(h.app).get('/api/reports/audit?from=2026-12-22&to=2026-12-22&action=inventory.adjusted').set(authHeaders(owner))
    expect(onlyAdjust.body.total).toBe(1)
    expect(onlyAdjust.body.items[0].entityId).toBe(adjustmentId)

    const nothing = await request(h.app).get('/api/reports/audit?from=2026-12-22&to=2026-12-22&action=no.such.action').set(authHeaders(owner))
    expect(nothing.body.total).toBe(0)

    // actor filter applies across every source.
    const byCashier = await request(h.app).get(`/api/reports/audit?from=2026-12-22&to=2026-12-22&actorUserId=${ids.cashierId}`).set(authHeaders(owner))
    expect(byCashier.status).toBe(200)
    for (const item of byCashier.body.items as Array<Record<string, any>>) expect(item.actorUserId).toBe(ids.cashierId)
    const cashierActions = (byCashier.body.items as Array<Record<string, any>>).map((i) => i.action)
    expect(cashierActions).toEqual(expect.arrayContaining(['sale.voided', 'print.reprint', 'shift.closed', 'auth.login']))
    expect(cashierActions).not.toContain('expense.created')
    expect(cashierActions).not.toContain('store.updated')

    // Other date range is empty.
    const nextDay = await request(h.app).get('/api/reports/audit?from=2026-12-23&to=2026-12-23').set(authHeaders(owner))
    expect(nextDay.body.total).toBe(0)

    // ---- CSV export: row count reconciles, export is audited, next read includes the export event ----
    const auditCountBefore = count(h.db, 'SELECT COUNT(*) AS c FROM audit_events')
    const csvRes = await request(h.app).get('/api/reports/audit?from=2026-12-22&to=2026-12-22&format=csv').set(authHeaders(owner))
    expect(csvRes.status).toBe(200)
    expect(csvRes.headers['content-type']).toMatch(/text\/csv/)
    expect(csvRes.headers['content-disposition']).toContain('attachment; filename="audit-report-2026-12-22-to-2026-12-22.csv"')
    const exportedTotal = b.total as number
    expect(csvRes.headers['x-report-row-count']).toBe(String(exportedTotal))
    const csv = csvLines(csvRes.text)
    expect(csv).toHaveLength(exportedTotal + 1)
    expect(csv[0]).toBe('source,action,createdAt,actorUserId,actorName,entityType,entityId,reason,amountPaise,details')
    expect(csv.some((l) => l.startsWith('sale_void,sale.voided,2026-12-22T11:00:00.000Z,'))).toBe(true)
    expect(csv.some((l) => l.startsWith('print,print.reprint,'))).toBe(true)
    expect(csv.some((l) => l.startsWith('stock_adjustment,inventory.adjusted,'))).toBe(true)
    // Export appended exactly one audit event after selecting the rows; CSV row count stays equal to x-report-row-count.
    expect(count(h.db, 'SELECT COUNT(*) AS c FROM audit_events')).toBe(auditCountBefore + 1)
    const exportEvents = h.db.prepare("SELECT * FROM audit_events WHERE action = 'report.exported' AND entity_id = 'audit'").all() as Array<Record<string, any>>
    expect(exportEvents).toHaveLength(1)
    expect(exportEvents[0]).toMatchObject({ actor_user_id: ids.ownerId, entity_type: 'report' })
    expect(JSON.parse(exportEvents[0].metadata_json)).toMatchObject({ report: 'audit', format: 'csv', rowCount: exportedTotal, from: '2026-12-22', to: '2026-12-22' })

    const afterExport = await request(h.app).get('/api/reports/audit?from=2026-12-22&to=2026-12-22').set(authHeaders(owner))
    expect(afterExport.body.total).toBe(exportedTotal + 1)
    expect((afterExport.body.items as Array<Record<string, any>>).some((i) => i.action === 'report.exported')).toBe(true)

    // Filtered CSV export: one reprint row.
    const reprintCsv = await request(h.app).get('/api/reports/audit?from=2026-12-22&to=2026-12-22&action=print.reprint&format=csv').set(authHeaders(owner))
    expect(reprintCsv.headers['x-report-row-count']).toBe('1')
    expect(csvLines(reprintCsv.text)).toHaveLength(2)

    // Permissions: audit/report.audit are owner + accountant; cashier, pharmacist and stock clerk are denied.
    expect((await request(h.app).get('/api/reports/audit?from=2026-12-22&to=2026-12-22').set(authHeaders(cashier))).status).toBe(403)
    expect((await request(h.app).get('/api/reports/audit?from=2026-12-22&to=2026-12-22').set(authHeaders(pharmacist))).status).toBe(403)
    expect((await request(h.app).get('/api/reports/audit?from=2026-12-22&to=2026-12-22').set(authHeaders(stock))).status).toBe(403)
    expect((await request(h.app).get('/api/reports/audit?from=2026-12-22&to=2026-12-22').set(authHeaders(accountant))).status).toBe(200)
    expect((await request(h.app).get('/api/reports/audit?from=2026-12-22&to=2026-12-22')).status).toBe(401)

    // Range validation.
    expect((await request(h.app).get('/api/reports/audit?from=2026-12-23&to=2026-12-22').set(authHeaders(owner))).status).toBe(400)
    expect((await request(h.app).get('/api/reports/audit?from=2025-01-01&to=2026-12-22').set(authHeaders(owner))).body.error.code).toBe('DATE_RANGE_TOO_LARGE')
    expect((await request(h.app).get('/api/reports/audit?from=bad&to=2026-12-22').set(authHeaders(owner))).status).toBe(400)
    expect((await request(h.app).get('/api/reports/audit?from=2026-12-22&to=2026-12-22&format=xlsx').set(authHeaders(owner))).status).toBe(400)

    // Audit rows stay append-only at the database layer.
    const auditRow = h.db.prepare('SELECT id FROM audit_events LIMIT 1').get() as { id: string }
    expect(() => h.db.prepare('UPDATE audit_events SET action = ? WHERE id = ?').run('tampered', auditRow.id)).toThrow(/append-only/)
  })

  it('surfaces discount and below-cost margin alerts for posted bills only, with filters and CSV export', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const ids = seedLookup(h.db)
    const owner = await login(h.app, ...DEMO.owner)
    const accountant = await login(h.app, ...DEMO.accountant)
    const cashier = await login(h.app, ...DEMO.cashier)

    // Posted bill with a discount and a below-cost line: taxable 8000 < COGS 9000 -> margin loss 1000.
    const discounted = insertSale(h.db, {
      storeId: ids.storeId,
      invoiceNo: 'FIX-6101',
      businessDate: '2026-12-22',
      createdBy: ids.cashierId,
      customerId: ids.customer1Id,
      customerSnapshot: { name: 'Demo Customer', stateCode: '27' },
      lines: [{ productId: ids.productIds['DEMO-PARA-500'], productSnapshot: { name: 'Demo Para 500' }, qtyBase: 10, qtyUnits: 10, unitPricePaise: 1000, grossPaise: 10000, discountPaise: 1000, taxablePaise: 8000, cgstPaise: 0, sgstPaise: 0, lineTotalPaise: 8000, cogsPaise: 9000 }],
      tenders: [{ mode: 'cash', amountPaise: 8000 }],
    })
    // Posted bill with neither discount nor negative margin -> no alerts.
    insertSale(h.db, {
      storeId: ids.storeId,
      invoiceNo: 'FIX-6102',
      businessDate: '2026-12-22',
      createdBy: ids.cashierId,
      customerSnapshot: {},
      lines: [{ productId: ids.productIds['DEMO-VITC-500'], productSnapshot: { name: 'Demo Vitamin C' }, qtyBase: 1, taxablePaise: 1000, cgstPaise: 0, sgstPaise: 0, lineTotalPaise: 1000, cogsPaise: 500 }],
    })
    // Voided bill with a discount and negative margin -> must not raise alerts.
    insertSale(h.db, {
      storeId: ids.storeId,
      invoiceNo: 'FIX-6103',
      businessDate: '2026-12-22',
      status: 'voided',
      createdBy: ids.cashierId,
      customerSnapshot: {},
      lines: [{ productId: ids.productIds['DEMO-PARA-650'], productSnapshot: { name: 'Demo Para 650' }, qtyBase: 1, grossPaise: 1500, discountPaise: 500, taxablePaise: 1000, cgstPaise: 0, sgstPaise: 0, lineTotalPaise: 1000, cogsPaise: 2000 }],
    })

    const res = await request(h.app).get('/api/reports/audit?from=2026-12-22&to=2026-12-22').set(authHeaders(accountant))
    expect(res.status).toBe(200)
    const items = res.body.items as Array<Record<string, any>>
    expect(res.body.counts).toMatchObject({ margin_alert: 1, discount_alert: 1 })
    expect(res.body.actionValues).toEqual(expect.arrayContaining(['sale.margin_alert', 'sale.discount_alert']))
    expect((res.body.definitions as Record<string, string>).margin_alert).toMatch(/taxable_paise < cogs_paise/)
    expect((res.body.definitions as Record<string, string>).discount_alert).toMatch(/discount_paise > 0/)

    const margin = items.filter((i) => i.action === 'sale.margin_alert')
    expect(margin).toHaveLength(1)
    expect(margin[0]).toMatchObject({
      source: 'margin_alert',
      action: 'sale.margin_alert',
      entityType: 'sale_line',
      entityId: discounted.lineIds[0],
      actorUserId: ids.cashierId,
      actorName: 'Demo Cashier',
      amountPaise: 1000,
      createdAt: '2026-12-22T09:00:00.000Z',
      reason: expect.stringContaining('FIX-6101'),
    })
    expect(margin[0].details).toMatchObject({ saleId: discounted.saleId, invoiceNo: 'FIX-6101', productId: ids.productIds['DEMO-PARA-500'], qtyBase: 10, taxablePaise: 8000, cogsPaise: 9000, lossPaise: 1000 })

    const discount = items.filter((i) => i.action === 'sale.discount_alert')
    expect(discount).toHaveLength(1)
    expect(discount[0]).toMatchObject({
      source: 'discount_alert',
      action: 'sale.discount_alert',
      entityType: 'sale',
      entityId: discounted.saleId,
      actorUserId: ids.cashierId,
      amountPaise: 1000,
      createdAt: '2026-12-22T09:00:00.000Z',
      reason: expect.stringContaining('FIX-6101'),
    })
    expect(discount[0].details).toMatchObject({ invoiceNo: 'FIX-6101', businessDate: '2026-12-22', customerName: 'Demo Customer', grossPaise: 10000, discountPaise: 1000, taxablePaise: 8000, totalPaise: 8000, cogsPaise: 9000 })

    // Voided bill and the clean bill produce no alerts.
    expect(items.filter((i) => i.action === 'sale.margin_alert' || i.action === 'sale.discount_alert').map((i) => i.details?.invoiceNo)).toEqual(expect.arrayContaining(['FIX-6101']))
    expect(JSON.stringify(items.filter((i) => i.source === 'margin_alert' || i.source === 'discount_alert'))).not.toContain('FIX-6102')
    expect(JSON.stringify(items.filter((i) => i.source === 'margin_alert' || i.source === 'discount_alert'))).not.toContain('FIX-6103')

    // Exact action filters.
    const onlyMargin = await request(h.app).get('/api/reports/audit?from=2026-12-22&to=2026-12-22&action=sale.margin_alert').set(authHeaders(owner))
    expect(onlyMargin.body.total).toBe(1)
    expect(onlyMargin.body.items[0]).toMatchObject({ source: 'margin_alert', entityId: discounted.lineIds[0] })
    const onlyDiscount = await request(h.app).get('/api/reports/audit?from=2026-12-22&to=2026-12-22&action=sale.discount_alert').set(authHeaders(owner))
    expect(onlyDiscount.body.total).toBe(1)
    expect(onlyDiscount.body.items[0]).toMatchObject({ source: 'discount_alert', entityId: discounted.saleId })

    // Cashier actor filter includes the alerts raised by that cashier.
    const cashierFeed = await request(h.app).get(`/api/reports/audit?from=2026-12-22&to=2026-12-22&actorUserId=${ids.cashierId}`).set(authHeaders(owner))
    const cashierActions = (cashierFeed.body.items as Array<Record<string, any>>).map((i) => i.action)
    expect(cashierActions).toEqual(expect.arrayContaining(['sale.margin_alert', 'sale.discount_alert']))

    // CSV export reconciles and includes both alert rows.
    const csvRes = await request(h.app).get('/api/reports/audit?from=2026-12-22&to=2026-12-22&format=csv').set(authHeaders(owner))
    expect(csvRes.status).toBe(200)
    expect(csvRes.headers['x-report-row-count']).toBe(String(res.body.total))
    const csv = csvLines(csvRes.text)
    expect(csv).toHaveLength((res.body.total as number) + 1)
    expect(csv.some((l) => l.startsWith('margin_alert,sale.margin_alert,'))).toBe(true)
    expect(csv.some((l) => l.startsWith('discount_alert,sale.discount_alert,'))).toBe(true)
  })

  it('neutralizes CSV formula injection in text cells while keeping numeric cells numeric, and scopes fallback shift events to the filtered actor', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const ids = seedLookup(h.db)
    const owner = await login(h.app, ...DEMO.owner)

    // A closed shift inserted directly (no audit rows) opened by the cashier and closed by the owner, with a
    // negative variance. Only the shift fallback feed can surface it.
    h.db
      .prepare(
        `INSERT INTO shifts(id, store_id, status, opened_by, opened_at, opening_cash_paise, closed_by, closed_at, counted_cash_paise, expected_cash_paise, variance_paise, variance_reason, notes)
         VALUES ('leak-shift-1', ?, 'closed', ?, '2026-12-22T08:00:00.000Z', 1000, ?, '2026-12-22T18:00:00.000Z', 0, 1000, -1000, 'Fallback variance', NULL)`,
      )
      .run(ids.storeId, ids.cashierId, ids.ownerId)

    // User-controlled text that starts like a spreadsheet formula: void reason and reprint note.
    const voidSale = insertSale(h.db, {
      storeId: ids.storeId,
      invoiceNo: 'FIX-6201',
      businessDate: '2026-12-22',
      status: 'voided',
      createdBy: ids.cashierId,
      customerSnapshot: {},
      lines: [{ productId: ids.productIds['DEMO-PARA-500'], taxRateBp: 1200, qtyBase: 1, taxablePaise: 4464, cgstPaise: 268, sgstPaise: 268, lineTotalPaise: 5000, cogsPaise: 2000 }],
    })
    insertSaleVoid(h.db, { storeId: ids.storeId, saleId: voidSale.saleId, voidNo: 'VOID-6201', reason: '=SUM(A1:A2)', refundTotalPaise: 5000, createdBy: ids.cashierId, createdAt: '2026-12-22T11:00:00.000Z' })
    insertPrintEvent(h.db, { storeId: ids.storeId, saleId: voidSale.saleId, kind: 'receipt', format: '80mm', action: 'reprint', actorUserId: ids.cashierId, note: '+1+1', createdAt: '2026-12-22T11:05:00.000Z' })

    // Actor filter = owner: the fallback emits only shift.closed (owner), not shift.opened (cashier).
    const ownerFeed = await request(h.app).get(`/api/reports/audit?from=2026-12-22&to=2026-12-22&actorUserId=${ids.ownerId}`).set(authHeaders(owner))
    expect(ownerFeed.status).toBe(200)
    for (const item of ownerFeed.body.items as Array<Record<string, any>>) expect(item.actorUserId).toBe(ids.ownerId)
    const ownerShiftEvents = (ownerFeed.body.items as Array<Record<string, any>>).filter((i) => i.entityId === 'leak-shift-1')
    expect(ownerShiftEvents).toHaveLength(1)
    expect(ownerShiftEvents[0]).toMatchObject({ action: 'shift.closed', source: 'shift', actorUserId: ids.ownerId, amountPaise: -1000, reason: 'Fallback variance' })

    // Actor filter = cashier: only shift.opened (cashier), not shift.closed (owner). No cross-actor leak.
    const cashierFeed = await request(h.app).get(`/api/reports/audit?from=2026-12-22&to=2026-12-22&actorUserId=${ids.cashierId}`).set(authHeaders(owner))
    for (const item of cashierFeed.body.items as Array<Record<string, any>>) expect(item.actorUserId).toBe(ids.cashierId)
    const cashierShiftEvents = (cashierFeed.body.items as Array<Record<string, any>>).filter((i) => i.entityId === 'leak-shift-1')
    expect(cashierShiftEvents).toHaveLength(1)
    expect(cashierShiftEvents[0]).toMatchObject({ action: 'shift.opened', source: 'shift', actorUserId: ids.cashierId, amountPaise: null })

    // CSV (no actor filter): both fallback shift events are present.
    const jsonAll = await request(h.app).get('/api/reports/audit?from=2026-12-22&to=2026-12-22').set(authHeaders(owner))
    expect((jsonAll.body.definitions as Record<string, string>).csvSafety).toMatch(/formula injection/i)
    const csvRes = await request(h.app).get('/api/reports/audit?from=2026-12-22&to=2026-12-22&format=csv').set(authHeaders(owner))
    expect(csvRes.status).toBe(200)
    expect(csvRes.headers['x-report-row-count']).toBe(String(jsonAll.body.total))
    const csv = csvLines(csvRes.text)
    expect(csv).toHaveLength((jsonAll.body.total as number) + 1)

    // Formula-like text cells are prefixed with an apostrophe; the raw formula pattern never starts a cell.
    expect(csv.some((l) => l.includes("'=SUM(A1:A2)"))).toBe(true)
    expect(csv.some((l) => /,=SUM\(A1:A2\)/.test(l))).toBe(false)
    expect(csv.some((l) => l.includes("'+1+1"))).toBe(true)
    expect(csv.some((l) => /,=SUM\(A1:A2\)/.test(l) && l.includes("'=SUM(A1:A2)"))).toBe(false)

    // Numeric cells (including the negative variance amount) are NOT prefixed, so money stays numeric.
    const closedRow = csv.find((l) => l.startsWith('shift,shift.closed,'))!
    expect(closedRow).toBeTruthy()
    expect(closedRow).toContain('Fallback variance,-1000,"')
    expect(closedRow).not.toContain("'-1000")
    expect(csv.some((l) => l.startsWith('shift,shift.opened,'))).toBe(true)
    expect(csv.some((l) => l.startsWith('sale_void,sale.voided,'))).toBe(true)
    expect(csv.some((l) => l.startsWith('print,print.reprint,'))).toBe(true)

    // Shared csvEscape also protects product names in the inventory CSV (same helper used by tax/profit/inventory).
    h.db.prepare('UPDATE products SET name = ? WHERE id = ?').run('=SUM(A1:A2)', ids.productIds['DEMO-PARA-500'])
    const invCsv = await request(h.app).get('/api/reports/inventory?asOf=2026-12-22&format=csv').set(authHeaders(owner))
    expect(invCsv.status).toBe(200)
    expect(invCsv.text).toContain("'=SUM(A1:A2)")
    expect(invCsv.text).not.toMatch(/,=SUM\(A1:A2\)/)
  })
})

/* ------------------------------------------------------------------ */
/* RPT-04 ABC / dead stock / demand trend (P1)                         */
/* ------------------------------------------------------------------ */

describe('RPT-04 ABC analysis, dead stock and demand trend', () => {
  it('classifies products by cumulative sales value, lists dead stock and daily demand', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const ids = seedLookup(h.db)
    const accountant = await login(h.app, ...DEMO.accountant)
    const cashier = await login(h.app, ...DEMO.cashier)
    const pharmacist = await login(h.app, ...DEMO.pharmacist)

    const saleFor = (invoiceNo: string, sku: string, qtyBase: number, taxablePaise: number, rateBp = 0) =>
      insertSale(h.db, {
        storeId: ids.storeId,
        invoiceNo,
        businessDate: '2026-12-22',
        createdBy: ids.cashierId,
        customerSnapshot: {},
        lines: [{ productId: ids.productIds[sku], productSnapshot: { name: sku }, hsn: '30049099', taxRateBp: rateBp, qtyBase, qtyUnits: qtyBase, unitPricePaise: Math.round(taxablePaise / qtyBase), grossPaise: taxablePaise, taxablePaise, cgstPaise: 0, sgstPaise: 0, lineTotalPaise: taxablePaise, cogsPaise: 0 }],
      })
    saleFor('FIX-7001', 'DEMO-PARA-500', 10, 6000)
    saleFor('FIX-7002', 'DEMO-PARA-650', 10, 2000)
    saleFor('FIX-7003', 'DEMO-VITC-500', 10, 1500)
    saleFor('FIX-7004', 'DEMO-SYRUP-100', 10, 500)

    const res = await request(h.app).get('/api/reports/abc?from=2026-12-22&to=2026-12-22').set(authHeaders(accountant))
    expect(res.status).toBe(200)
    const b = res.body
    expect(b.by).toBe('value')
    expect(b.thresholds).toEqual({ aBp: 7000, bBp: 9000 })
    expect(b.totals).toEqual({ products: 4, metricValue: 10000, salesValuePaise: 10000 })
    const items = b.items as Array<Record<string, any>>
    expect(items.map((i) => i.skuCode)).toEqual(['DEMO-PARA-500', 'DEMO-PARA-650', 'DEMO-VITC-500', 'DEMO-SYRUP-100'])
    expect(b.ordering).toBe('metric_desc')
    expect(b.classRule).toMatch(/BEFORE the item/)
    expect(items.map((i) => i.shareBp)).toEqual([6000, 2000, 1500, 500])
    // Class comes from the cumulative share BEFORE the item: 60% -> A (crossing 70%), 80% -> B, 95% -> C.
    expect(items.map((i) => i.cumulativeShareBeforeBp)).toEqual([0, 6000, 8000, 9500])
    expect(items.map((i) => i.cumulativeShareBp)).toEqual([6000, 8000, 9500, 10000])
    expect(items.map((i) => i.class)).toEqual(['A', 'A', 'B', 'C'])
    expect(b.classes).toEqual({
      A: { products: 2, metricValue: 8000, salesValuePaise: 8000 },
      B: { products: 1, metricValue: 1500, salesValuePaise: 1500 },
      C: { products: 1, metricValue: 500, salesValuePaise: 500 },
    })

    // Dead stock: the 6 unsold seed products' saleable lots (cost value 947 paise); expired lots excluded.
    expect(b.deadStock).toMatchObject({ count: 6, costValuePaise: 947 })
    expect((b.deadStock.lots as Array<Record<string, any>>).map((l) => l.skuCode).sort()).toEqual(['DEMO-AZITH-250', 'DEMO-AZITH-500', 'DEMO-COLD-H1', 'DEMO-CTRL-X', 'DEMO-EXPIRING-30', 'DEMO-UNVERIFIED'])
    expect(b.demandTrend).toEqual([{ date: '2026-12-22', qtyBase: 40, taxablePaise: 10000, invoices: 4 }])

    // Ranking by quantity: all four have qty 10 (ties broken by sales value desc), each share is 25%.
    // Cumulative BEFORE: 0 -> A, 25% -> A, 50% -> A, 75% -> B, so the classes are A, A, A, B.
    const byQty = await request(h.app).get('/api/reports/abc?from=2026-12-22&to=2026-12-22&by=qty').set(authHeaders(accountant))
    expect(byQty.status).toBe(200)
    expect(byQty.body.by).toBe('qty')
    expect((byQty.body.items as Array<Record<string, any>>).map((i) => i.skuCode)).toEqual(['DEMO-PARA-500', 'DEMO-PARA-650', 'DEMO-VITC-500', 'DEMO-SYRUP-100'])
    expect((byQty.body.items as Array<Record<string, any>>).map((i) => i.cumulativeShareBeforeBp)).toEqual([0, 2500, 5000, 7500])
    expect((byQty.body.items as Array<Record<string, any>>).map((i) => i.class)).toEqual(['A', 'A', 'A', 'B'])

    // Permissions and validation.
    expect((await request(h.app).get('/api/reports/abc?from=2026-12-22&to=2026-12-22').set(authHeaders(cashier))).status).toBe(403)
    expect((await request(h.app).get('/api/reports/abc?from=2026-12-22&to=2026-12-22').set(authHeaders(pharmacist))).status).toBe(200)
    expect((await request(h.app).get('/api/reports/abc?from=2026-12-22&to=2026-12-22&by=bogus').set(authHeaders(accountant))).status).toBe(400)
    expect((await request(h.app).get('/api/reports/abc?from=2026-12-23&to=2026-12-22').set(authHeaders(accountant))).status).toBe(400)
  })

  it('sorts by the selected metric (value/qty/cogs) and assigns class boundaries before adding each item', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const ids = seedLookup(h.db)
    const accountant = await login(h.app, ...DEMO.accountant)

    // Three distinct products: different qty, value and cogs so each `by` ordering differs.
    // P1: qty 100, value 1500, cogs 3000 | P2: qty 10, value 9000, cogs 1000 | P3: qty 10, value 500, cogs 500.
    const saleFor = (invoiceNo: string, sku: string, qtyBase: number, taxablePaise: number, cogsPaise: number) =>
      insertSale(h.db, {
        storeId: ids.storeId,
        invoiceNo,
        businessDate: '2026-12-22',
        createdBy: ids.cashierId,
        customerSnapshot: {},
        lines: [{ productId: ids.productIds[sku], productSnapshot: { name: sku }, hsn: '30049099', taxRateBp: 0, qtyBase, qtyUnits: qtyBase, unitPricePaise: Math.round(taxablePaise / qtyBase), grossPaise: taxablePaise, taxablePaise, cgstPaise: 0, sgstPaise: 0, lineTotalPaise: taxablePaise, cogsPaise }],
      })
    saleFor('FIX-7101', 'DEMO-PARA-500', 100, 1500, 3000)
    saleFor('FIX-7102', 'DEMO-PARA-650', 10, 9000, 1000)
    saleFor('FIX-7103', 'DEMO-VITC-500', 10, 500, 500)

    // by=value: P2 9000 (81.8%, A), P1 1500 (before 81.8% -> B), P3 500 (before 95.5% -> C).
    const byValue = await request(h.app).get('/api/reports/abc?from=2026-12-22&to=2026-12-22&by=value').set(authHeaders(accountant))
    expect(byValue.status).toBe(200)
    const vItems = byValue.body.items as Array<Record<string, any>>
    expect(vItems.map((i) => i.skuCode)).toEqual(['DEMO-PARA-650', 'DEMO-PARA-500', 'DEMO-VITC-500'])
    expect(vItems.map((i) => i.metricValue)).toEqual([9000, 1500, 500])
    expect(vItems.map((i) => i.cumulativeShareBeforeBp)).toEqual([0, 8182, 9545])
    expect(vItems.map((i) => i.class)).toEqual(['A', 'B', 'C'])

    // by=qty: P1 100 (83.3%, A), P2 10 (before 83.3% -> B), P3 10 (before 91.7% -> C); P2/P3 tie broken by value desc.
    const byQty = await request(h.app).get('/api/reports/abc?from=2026-12-22&to=2026-12-22&by=qty').set(authHeaders(accountant))
    expect(byQty.status).toBe(200)
    const qItems = byQty.body.items as Array<Record<string, any>>
    expect(qItems.map((i) => i.skuCode)).toEqual(['DEMO-PARA-500', 'DEMO-PARA-650', 'DEMO-VITC-500'])
    expect(qItems.map((i) => i.metricValue)).toEqual([100, 10, 10])
    expect(qItems.map((i) => i.shareBp)).toEqual([8333, 833, 833]) // each share rounded independently; cumulative uses exact sums
    expect(qItems.map((i) => i.cumulativeShareBeforeBp)).toEqual([0, 8333, 9167])
    expect(qItems.map((i) => i.class)).toEqual(['A', 'B', 'C'])

    // by=cogs: P1 3000 (66.7%, A), P2 1000 (before 66.7% < 70% -> A), P3 500 (before 88.9% -> B).
    const byCogs = await request(h.app).get('/api/reports/abc?from=2026-12-22&to=2026-12-22&by=cogs').set(authHeaders(accountant))
    expect(byCogs.status).toBe(200)
    expect(byCogs.body.by).toBe('cogs')
    const cItems = byCogs.body.items as Array<Record<string, any>>
    expect(cItems.map((i) => i.skuCode)).toEqual(['DEMO-PARA-500', 'DEMO-PARA-650', 'DEMO-VITC-500'])
    expect(cItems.map((i) => i.metricValue)).toEqual([3000, 1000, 500])
    expect(cItems.map((i) => i.cumulativeShareBeforeBp)).toEqual([0, 6667, 8889])
    expect(cItems.map((i) => i.class)).toEqual(['A', 'A', 'B'])
    expect(byCogs.body.totals).toEqual({ products: 3, metricValue: 4500, salesValuePaise: 11000 })

    // 9000/1000: the first item is A; the second starts at 90% cumulative-before (not < 90%) -> C.
    // A single product is A (not C as the old after-inclusion rule produced).
    const h2 = makeHarness()
    cleanups.push(h2.close)
    const ids2 = seedLookup(h2.db)
    const accountant2 = await login(h2.app, ...DEMO.accountant)
    const sale2 = (invoiceNo: string, sku: string, taxablePaise: number, businessDate: string, cogsPaise: number) =>
      insertSale(h2.db, {
        storeId: ids2.storeId,
        invoiceNo,
        businessDate,
        createdBy: ids2.cashierId,
        customerSnapshot: {},
        lines: [{ productId: ids2.productIds[sku], productSnapshot: { name: sku }, taxRateBp: 0, qtyBase: 1, qtyUnits: 1, unitPricePaise: taxablePaise, grossPaise: taxablePaise, taxablePaise, cgstPaise: 0, sgstPaise: 0, lineTotalPaise: taxablePaise, cogsPaise }],
      })
    sale2('FIX-7201', 'DEMO-PARA-500', 9000, '2026-12-22', 3000)
    sale2('FIX-7202', 'DEMO-PARA-650', 1000, '2026-12-23', 0)

    const single = await request(h2.app).get('/api/reports/abc?from=2026-12-22&to=2026-12-22').set(authHeaders(accountant2))
    expect(single.status).toBe(200)
    expect((single.body.items as Array<Record<string, any>>)).toHaveLength(1)
    expect(single.body.items[0]).toMatchObject({ skuCode: 'DEMO-PARA-500', shareBp: 10000, cumulativeShareBeforeBp: 0, cumulativeShareBp: 10000, class: 'A' })
    expect(single.body.classes.A).toMatchObject({ products: 1, metricValue: 9000 })

    const skewed = await request(h2.app).get('/api/reports/abc?from=2026-12-22&to=2026-12-23').set(authHeaders(accountant2))
    expect(skewed.status).toBe(200)
    const sItems = skewed.body.items as Array<Record<string, any>>
    expect(sItems.map((i) => i.skuCode)).toEqual(['DEMO-PARA-500', 'DEMO-PARA-650'])
    // 9000/1000 = 9000 bp then 10000 bp; item 2 starts exactly at the inclusive 9000 bp B threshold -> B.
    expect(sItems.map((i) => i.cumulativeShareBeforeBp)).toEqual([0, 9000])
    expect(sItems.map((i) => i.class)).toEqual(['A', 'B'])
    // A single product is A for value and for cogs (largest item is always A).
    expect((single.body.items as Array<Record<string, any>>)[0].class).toBe('A')
    const singleCogs = await request(h2.app).get('/api/reports/abc?from=2026-12-22&to=2026-12-22&by=cogs').set(authHeaders(accountant2))
    expect(singleCogs.body.items[0]).toMatchObject({ skuCode: 'DEMO-PARA-500', metricValue: 3000, cumulativeShareBeforeBp: 0, class: 'A' })
    // Zero-metric items are C and last, excluded from the cumulative share (P2 has cogs 0).
    const skewedCogs = await request(h2.app).get('/api/reports/abc?from=2026-12-22&to=2026-12-23&by=cogs').set(authHeaders(accountant2))
    expect(skewedCogs.status).toBe(200)
    const scItems = skewedCogs.body.items as Array<Record<string, any>>
    expect(scItems.map((i) => i.skuCode)).toEqual(['DEMO-PARA-500', 'DEMO-PARA-650'])
    expect(scItems.map((i) => i.metricValue)).toEqual([3000, 0])
    expect(scItems.map((i) => i.shareBp)).toEqual([10000, 0])
    expect(scItems.map((i) => i.cumulativeShareBeforeBp)).toEqual([0, 10000])
    expect(scItems.map((i) => i.cumulativeShareBp)).toEqual([10000, 10000])
    expect(scItems.map((i) => i.class)).toEqual(['A', 'C'])
  })
})
