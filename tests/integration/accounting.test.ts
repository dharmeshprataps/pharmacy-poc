import { afterEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import * as XLSX from 'xlsx'
import { DEMO, authHeaders, login, makeHarness, type TestHarness } from '../helpers/app'
import { seedLookup } from './finance-fixtures'
import { newId } from '../../src/server/db'

vi.setConfig({ testTimeout: 120000, hookTimeout: 120000 })

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

function setup(): TestHarness {
  const h = makeHarness()
  cleanups.push(h.close)
  return h
}

function setupAt(now: Date): TestHarness {
  const h = makeHarness({ now })
  cleanups.push(h.close)
  return h
}

type Session = Awaited<ReturnType<typeof login>>
const BUSINESS_DATE = '2026-12-22'
let sequence = 0
const nextKey = (prefix: string) => `${prefix}-${++sequence}`

function count(h: TestHarness, sql: string, ...params: unknown[]): number {
  return Number((h.db.prepare(sql).get(...(params as never[])) as { c: number }).c)
}

function idOf(h: TestHarness, sql: string, ...params: unknown[]): string {
  return (h.db.prepare(sql).get(...(params as never[])) as { id: string }).id
}

async function sessions(h: TestHarness, roles: Array<'owner' | 'accountant' | 'cashier' | 'pharmacist' | 'stock'> = ['owner']) {
  const out = {} as Record<'owner' | 'accountant' | 'cashier' | 'pharmacist' | 'stock', Session>
  for (const role of roles) {
    out[role] = await login(h.app, ...(DEMO[role] as readonly [string, string]))
  }
  return out
}

async function relogin(h: TestHarness, session: Session, role: 'owner' | 'accountant' | 'cashier' | 'pharmacist' | 'stock' = 'owner') {
  Object.assign(session, await login(h.app, ...(DEMO[role] as readonly [string, string])))
  return session
}

async function overview(h: TestHarness, session: Session, asOf = BUSINESS_DATE) {
  return request(h.app).get(`/api/accounting/overview?asOf=${asOf}`).set(authHeaders(session))
}

async function postJournals(h: TestHarness, session: Session, asOf = BUSINESS_DATE) {
  return request(h.app).post('/api/accounting/post').set(authHeaders(session)).send({ asOf })
}

async function createPurchase(
  h: TestHarness,
  owner: Session,
  opts: { invoiceNo: string; supplierCode?: string; taxRateBp?: number; qtyUnits?: number; ptrPaise?: number; paymentMode?: 'credit' | 'cash'; batchNo?: string; productSku?: string; invoiceDate?: string },
) {
  const sku = opts.productSku ?? 'DEMO-PARA-500'
  const productId = idOf(h, 'SELECT id FROM products WHERE store_id = ? AND sku_code = ?', seedLookup(h.db).storeId, sku)
  const supplierId = idOf(h, 'SELECT id FROM suppliers WHERE store_id = ? AND code = ?', seedLookup(h.db).storeId, opts.supplierCode ?? 'SUP-01')
  const qtyUnits = opts.qtyUnits ?? 10
  const ptrPaise = opts.ptrPaise ?? 6000
  const taxRateBp = opts.taxRateBp ?? 1200
  const gross = qtyUnits * ptrPaise
  const tax = Math.round((gross * taxRateBp) / 10000)
  const created = await request(h.app)
    .post('/api/purchases')
    .set(authHeaders(owner))
    .send({
      supplierId,
      invoiceNo: opts.invoiceNo,
      invoiceDate: opts.invoiceDate ?? BUSINESS_DATE,
      paymentMode: opts.paymentMode ?? 'credit',
      declaredTotalPaise: gross + tax,
      lines: [{ productId, batchNo: opts.batchNo ?? `ACC-${opts.invoiceNo}`, expiryDate: '2027-08-31', qtyUnits, freeUnits: 0, unitCode: 'pack', ptrPaise, mrpPaise: 8000, taxRateBp }],
    })
  expect(created.status, JSON.stringify(created.body)).toBe(200)
  const purchaseId = created.body.purchase.id as string
  const posted = await request(h.app).post(`/api/purchases/${purchaseId}/post`).set(authHeaders(owner)).send({ idempotencyKey: nextKey('pur-post') })
  expect(posted.status).toBe(200)
  return { purchaseId, totalPaise: posted.body.purchase.total_paise as number }
}

async function createSale(
  h: TestHarness,
  session: Session,
  opts: { productSku?: string; qtyUnits?: number; customerId?: string | null; roundOff?: boolean; tender: (totalPaise: number) => Array<Record<string, unknown>> },
) {
  const sku = opts.productSku ?? 'DEMO-PARA-500'
  const productId = idOf(h, 'SELECT id FROM products WHERE store_id = ? AND sku_code = ?', seedLookup(h.db).storeId, sku)
  const items = [{ productId, unitCode: 'pack', qtyUnits: opts.qtyUnits ?? 1 }]
  const quote = await request(h.app).post('/api/sales/quote').set(authHeaders(session)).send({ items, roundOff: opts.roundOff ?? false })
  expect(quote.status, JSON.stringify(quote.body)).toBe(200)
  const total = quote.body.totals.totalPaise as number
  const sale = await request(h.app)
    .post('/api/sales')
    .set(authHeaders(session))
    .send({ items, customerId: opts.customerId ?? undefined, roundOff: opts.roundOff ?? false, tenders: opts.tender(total), idempotencyKey: nextKey('sale') })
  expect(sale.status, JSON.stringify(sale.body)).toBe(200)
  return { saleId: sale.body.sale.id as string, saleLineId: sale.body.lines[0].id as string, totalPaise: total, sale: sale.body, tenders: sale.body.tenders as Array<Record<string, any>> }
}

async function createReturn(h: TestHarness, session: Session, sale: { saleId: string; saleLineId: string }, opts: { qtyBase: number; refundMode: 'cash' | 'credit'; reason?: string; key?: string }) {
  const res = await request(h.app)
    .post(`/api/sales/${sale.saleId}/returns`)
    .set(authHeaders(session))
    .send({ items: [{ saleLineId: sale.saleLineId, qtyBase: opts.qtyBase }], reason: opts.reason ?? 'Damaged stock returned', refundMode: opts.refundMode, idempotencyKey: opts.key ?? nextKey('return') })
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return res.body as Record<string, any>
}

async function voidSale(h: TestHarness, session: Session, saleId: string, reason = 'Entered in error') {
  const res = await request(h.app).post(`/api/sales/${saleId}/void`).set(authHeaders(session)).send({ reason, idempotencyKey: nextKey('void') })
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return res.body
}

function netOf(entry: any, accountCodes: string[]): number {
  return entry.lines.filter((line: any) => accountCodes.includes(line.accountCode)).reduce((sum: number, line: any) => sum + line.debitPaise - line.creditPaise, 0)
}

async function createPayment(h: TestHarness, session: Session, body: { partyType: 'customer' | 'supplier'; partyId: string; amountPaise: number; mode: string; reference?: string }) {
  const payment = await request(h.app)
    .post('/api/payments')
    .set(authHeaders(session))
    .send({ ...body, reference: body.reference ?? nextKey('pay-ref'), idempotencyKey: nextKey('payment') })
  expect(payment.status, JSON.stringify(payment.body)).toBe(200)
  return payment.body
}

async function createExpense(h: TestHarness, session: Session, body: { category: string; amountPaise: number; paidTo?: string; note?: string }) {
  const expense = await request(h.app)
    .post('/api/expenses')
    .set(authHeaders(session))
    .send({ ...body, idempotencyKey: nextKey('expense') })
  expect(expense.status, JSON.stringify(expense.body)).toBe(200)
  return expense.body
}

function reconOf(body: any): Record<string, any> {
  return Object.fromEntries((body.reconciliation.checks as Array<Record<string, any>>).map((check) => [check.key, check]))
}

function journalBySource(body: any, sourceType: string, sourceId?: string): any {
  return (body.journals.items as Array<Record<string, any>>).find((entry) => entry.sourceType === sourceType && (sourceId === undefined || entry.sourceId === sourceId))
}

describe('FIN-06 accounting journals — balanced double-entry, trial balance and reconciliation', () => {
  it('posts balanced journals from opening stock/cash, a credit purchase, cash + credit sales, an expense and receipts/payments; trial balance and control accounts reconcile to source reports', async () => {
    const h = setup()
    const ids = seedLookup(h.db)
    const { owner, accountant } = await sessions(h, ['owner', 'accountant'])

    // Opening journals: seed opening cash (₹2,000 shift) + opening inventory lots.
    const before = await overview(h, owner)
    expect(before.status, JSON.stringify(before.body)).toBe(200)
    expect(before.body.trialBalance.entryCount).toBe(0)
    expect(before.body.posting.unpostedSources.count).toBeGreaterThan(0)

    const openingPost = await postJournals(h, owner)
    expect(openingPost.status).toBe(200)
    expect(openingPost.body.postedEntries).toBe(2) // shift opening cash + opening inventory
    const opening = await overview(h, owner)
    expect(opening.body.trialBalance.balanced).toBe(true)
    expect(opening.body.trialBalance.totals.debitPaise).toBe(opening.body.trialBalance.totals.creditPaise)
    expect(opening.body.reconciliation.reconciles, JSON.stringify(opening.body.reconciliation.checks.filter((c: any) => !c.reconciles))).toBe(true)

    // Committed operational documents through the normal APIs.
    const purchase = await createPurchase(h, owner, { invoiceNo: 'ACC/PUR/001', taxRateBp: 1200, qtyUnits: 10, ptrPaise: 6000 })
    expect(purchase.totalPaise).toBe(67200) // taxable 60,000 + 12% GST 7,200
    const cashSale = await createSale(h, owner, { tender: (total) => [{ mode: 'cash', amountPaise: total, tenderedPaise: total }] })
    const creditSale = await createSale(h, owner, { customerId: ids.customer1Id, tender: (total) => [{ mode: 'credit', amountPaise: total }] })
    const expense = await createExpense(h, owner, { category: 'Cleaning', amountPaise: 10000, paidTo: 'Demo Vendor', note: 'Shop cleaning for the day' })
    expect(expense.expense).toBeTruthy()
    await createPayment(h, owner, { partyType: 'customer', partyId: ids.customer1Id, amountPaise: 5000, mode: 'cash' })
    await createPayment(h, owner, { partyType: 'supplier', partyId: ids.supplier1Id, amountPaise: 20000, mode: 'bank' })

    // Idempotent posting: first call journals all remaining sources; an immediate retry adds nothing.
    const post = await postJournals(h, owner)
    expect(post.status, JSON.stringify(post.body)).toBe(200)
    expect(post.body.postedEntries).toBe(6) // purchase 1 + sales 2 + expense 1 + payments 2
    expect(post.body.postedBySourceType).toMatchObject({ purchase: 1, sale: 2, expense: 1, payment: 2 })
    const retry = await postJournals(h, owner)
    expect(retry.status).toBe(200)
    expect(retry.body.postedEntries).toBe(0)
    expect((await overview(h, owner)).body.trialBalance.entryCount).toBe(8)

    const after = await overview(h, owner)
    expect(after.status, JSON.stringify(after.body)).toBe(200)
    expect(after.body.trialBalance.balanced).toBe(true)
    expect(after.body.trialBalance.integrity.ok).toBe(true)
    expect(after.body.trialBalance.totals.differencePaise).toBe(0)
    expect(after.body.posting.unpostedSources.count).toBe(0)
    expect(after.body.posting.unmappedExpenses.count).toBe(0)
    const recon = reconOf(after.body)
    for (const check of Object.values(recon)) {
      expect(check.reconciles, `${check.key}: GL ${check.glPaise} vs source ${check.sourcePaise} (diff ${check.differencePaise})`).toBe(true)
    }
    expect(after.body.reconciliation.reconciles).toBe(true)

    // Individual journal entries are balanced and preserve source references.
    const journals = (await request(h.app).get('/api/accounting/journals?limit=200').set(authHeaders(accountant))).body
    expect(journals.total).toBe(8)
    for (const entry of journals.items) {
      const debit = entry.lines.reduce((sum: number, line: any) => sum + line.debitPaise, 0)
      const credit = entry.lines.reduce((sum: number, line: any) => sum + line.creditPaise, 0)
      expect(debit, entry.entryNo).toBe(entry.debitTotalPaise)
      expect(credit, entry.entryNo).toBe(entry.creditTotalPaise)
      expect(debit).toBe(credit)
      expect(debit).toBeGreaterThan(0)
    }
    const purchaseEntry = journalBySource(after.body, 'purchase', purchase.purchaseId)
    expect(purchaseEntry.sourceRef).toBe('ACC/PUR/001')
    expect(purchaseEntry.description).toContain('Purchase ACC/PUR/001')
    const pLines = Object.fromEntries(purchaseEntry.lines.map((line: any) => [line.accountCode, line]))
    expect(pLines['1200'].debitPaise).toBe(60000) // landed cost = taxable + shipping (all accepted)
    expect(pLines['1300'].debitPaise).toBe(3600)
    expect(pLines['1310'].debitPaise).toBe(3600)
    expect(pLines['2000'].creditPaise).toBe(67200)
    expect(pLines['2000'].partyType).toBe('supplier')
    expect(pLines['2000'].partyName).toBe('Demo Distributors')

    const cashSaleEntry = journalBySource(after.body, 'sale', cashSale.saleId)
    const cashSaleLines = Object.fromEntries(cashSaleEntry.lines.map((line: any) => [line.accountCode, line]))
    expect(cashSaleLines['1000'].debitPaise).toBe(cashSale.totalPaise)
    expect(cashSaleLines['4000'].creditPaise).toBe(cashSale.sale.sale.taxable_paise)
    expect(cashSaleLines['5000'].debitPaise).toBe(cashSale.sale.sale.cogs_paise)
    expect(cashSaleLines['1200'].creditPaise).toBe(cashSale.sale.sale.cogs_paise)

    const creditSaleEntry = journalBySource(after.body, 'sale', creditSale.saleId)
    const creditSaleLines = Object.fromEntries(creditSaleEntry.lines.map((line: any) => [line.accountCode, line]))
    expect(creditSaleLines['1100'].debitPaise).toBe(creditSale.totalPaise)
    expect(creditSaleLines['1100'].partyName).toBe('Demo Customer')
    expect(creditSaleLines['2000']).toBeUndefined()

    // Control-account reconciliation against the source ledgers/reports.
    expect(recon.receivables.glPaise).toBe(recon.receivables.sourcePaise)
    expect(recon.receivables.sourcePaise).toBe(creditSale.totalPaise - 5000)
    expect(recon.payables.sourcePaise).toBe(67200 - 20000)
    expect(recon.cash.glPaise).toBe(200000 + cashSale.totalPaise + 5000 - 10000)
    expect(recon.inventory.glPaise).toBe(recon.inventory.sourcePaise)
    expect(recon.revenue.sourcePaise).toBe(cashSale.sale.sale.taxable_paise + creditSale.sale.sale.taxable_paise)
    expect(recon.cogs.sourcePaise).toBe(cashSale.sale.sale.cogs_paise + creditSale.sale.sale.cogs_paise)
    expect(recon.inputCgst.sourcePaise).toBe(3600)
    expect(recon.outputCgst.sourcePaise).toBe(cashSale.sale.sale.cgst_paise + creditSale.sale.sale.cgst_paise)
    expect(recon.outputSgst.sourcePaise).toBe(cashSale.sale.sale.sgst_paise + creditSale.sale.sale.sgst_paise)

    // Account/role boundary: accountant can read & post; cashier/pharmacist/stock are refused.
    const accountantOverview = await overview(h, accountant)
    expect(accountantOverview.status).toBe(200)
    for (const role of ['cashier', 'pharmacist', 'stock'] as const) {
      const session = (await sessions(h, [role]))[role]
      expect((await overview(h, session)).status, role).toBe(403)
      expect((await request(h.app).get('/api/accounting/journals').set(authHeaders(session))).status, role).toBe(403)
      expect((await request(h.app).post('/api/accounting/post').set(authHeaders(session)).send({})).status, role).toBe(403)
    }
  })

  it('links sales returns and sale voids to the original sale entry, reclassifies failed digital tenders, keeps history, and still reconciles', async () => {
    const h = setup()
    const ids = seedLookup(h.db)
    const { owner } = await sessions(h, ['owner'])
    expect((await postJournals(h, owner)).status).toBe(200)

    // A: cash sale with invoice round-off enabled; partial cash return.
    const saleA = await createSale(h, owner, { qtyUnits: 3, roundOff: true, tender: (total) => [{ mode: 'cash', amountPaise: total, tenderedPaise: total }] })
    const returnA = await createReturn(h, owner, saleA, { qtyBase: 10, refundMode: 'cash' })
    // B: credit sale; full credit-note return (refund_mode credit → AR).
    const saleB = await createSale(h, owner, { customerId: ids.customer1Id, qtyUnits: 1, roundOff: true, tender: (total) => [{ mode: 'credit', amountPaise: total }] })
    const returnB = await createReturn(h, owner, saleB, { qtyBase: 10, refundMode: 'credit' })
    // C: cash sale that is voided later (history kept; linked reversal entry).
    const saleC = await createSale(h, owner, { qtyUnits: 1, tender: (total) => [{ mode: 'cash', amountPaise: total, tenderedPaise: total }] })
    await voidSale(h, owner, saleC.saleId, 'Customer cancelled the order')
    // D: posted sale with a pending UPI tender that later fails → clearing reclassified to shortfall.
    const saleD = await createSale(h, owner, { qtyUnits: 1, tender: (total) => [{ mode: 'upi', amountPaise: total, status: 'pending', reference: 'UPI-ACC-FAIL' }] })
    const failedTenderId = saleD.tenders[0].id as string
    const failed = await request(h.app).post(`/api/tenders/${failedTenderId}/fail`).set(authHeaders(owner)).send({ note: 'Customer UPI timed out' })
    expect(failed.status, JSON.stringify(failed.body)).toBe(200)

    const posted = await postJournals(h, owner)
    expect(posted.status, JSON.stringify(posted.body)).toBe(200)
    expect(posted.body.postedBySourceType).toMatchObject({ sale: 4, sale_return: 2, sale_void: 1, tender_failed: 1 })
    expect((await postJournals(h, owner)).body.postedEntries).toBe(0)

    const after = await overview(h, owner)
    expect(after.status, JSON.stringify(after.body)).toBe(200)
    expect(after.body.trialBalance.balanced).toBe(true)
    expect(after.body.trialBalance.integrity.ok).toBe(true)
    const recon = reconOf(after.body)
    for (const check of Object.values(recon)) {
      expect(check.reconciles, `${check.key}: GL ${check.glPaise} vs source ${check.sourcePaise} (diff ${check.differencePaise})`).toBe(true)
    }
    expect(after.body.reconciliation.reconciles).toBe(true)

    const saleEntryA = journalBySource(after.body, 'sale', saleA.saleId)
    const saleEntryB = journalBySource(after.body, 'sale', saleB.saleId)
    const saleEntryC = journalBySource(after.body, 'sale', saleC.saleId)
    const saleEntryD = journalBySource(after.body, 'sale', saleD.saleId)
    const returnEntryA = journalBySource(after.body, 'sale_return', returnA.return.id)
    const returnEntryB = journalBySource(after.body, 'sale_return', returnB.return.id)
    const voidEntryC = (after.body.journals.items as Array<Record<string, any>>).find((entry) => entry.sourceType === 'sale_void' && entry.reversesEntryId === saleEntryC.id) as Record<string, any>
    const failedEntry = journalBySource(after.body, 'tender_failed', failedTenderId)

    // Returns and voids link to the original sale entry; the original remains (history is never deleted).
    expect(returnEntryA.reversesEntryId).toBe(saleEntryA.id)
    expect(returnEntryB.reversesEntryId).toBe(saleEntryB.id)
    expect(voidEntryC).toBeTruthy()
    expect(voidEntryC.reversesEntryId).toBe(saleEntryC.id)
    expect(saleEntryC.entryNo).toBeTruthy()
    expect(saleEntryA.entryNo).not.toBe(voidEntryC.entryNo)

    // Sale A round-off/rounding: revenue+tax+COGS/Inventory lines and plug still balance; return reverses revenue/tax/COGS.
    const rLinesA = Object.fromEntries(returnEntryA.lines.map((line: any) => [line.accountCode, line]))
    expect(rLinesA['4010'].debitPaise).toBe(returnA.return.taxable_reversed_paise)
    expect(rLinesA['5000'].creditPaise).toBe(returnA.return.cogs_reversed_paise)
    expect(rLinesA['1000'].creditPaise).toBe(returnA.return.refund_total_paise)
    expect(rLinesA['1100']).toBeUndefined()
    const rLinesB = Object.fromEntries(returnEntryB.lines.map((line: any) => [line.accountCode, line]))
    expect(rLinesB['1100'].creditPaise).toBe(returnB.return.refund_total_paise)
    expect(rLinesB['1000']).toBeUndefined()

    // Void C: linked reversal cancels the original sale's revenue/tax/COGS; tender consideration is mirrored.
    expect(netOf(saleEntryC, ['4000', '2100', '2110', '2120', '5000']) + netOf(voidEntryC, ['4000', '2100', '2110', '2120', '5000'])).toBe(0)
    expect(voidEntryC.lines.find((line: any) => line.accountCode === '1000').creditPaise).toBe(saleC.totalPaise)
    expect(netOf(saleEntryC, ['1000']) + netOf(voidEntryC, ['1000'])).toBe(0)

    // Failed digital tender: sale debited clearing; failure reclassifies to shortfall; the two net to zero in 1010.
    expect(saleEntryD.lines.find((line: any) => line.accountCode === '1010').debitPaise).toBe(saleD.totalPaise)
    expect(failedEntry.lines.find((line: any) => line.accountCode === '1060').debitPaise).toBe(saleD.totalPaise)
    expect(failedEntry.lines.find((line: any) => line.accountCode === '1010').creditPaise).toBe(saleD.totalPaise)
    expect(netOf(saleEntryD, ['1010']) + netOf(failedEntry, ['1010'])).toBe(0)
    expect(recon.digitalShortfall.glPaise).toBe(saleD.totalPaise)
    expect(recon.digitalShortfall.sourcePaise).toBe(saleD.totalPaise)

    // Revenue / COGS in GL equal the FIN-05 profit report (voided sale excluded; returns reversed).
    const expectedRevenue = saleA.sale.sale.taxable_paise + saleB.sale.sale.taxable_paise + saleD.sale.sale.taxable_paise - returnA.return.taxable_reversed_paise - returnB.return.taxable_reversed_paise
    expect(recon.revenue.glPaise).toBe(expectedRevenue)
    expect(recon.revenue.sourcePaise).toBe(expectedRevenue)
    const expectedCogs = saleA.sale.sale.cogs_paise + saleB.sale.sale.cogs_paise + saleD.sale.sale.cogs_paise - returnA.return.cogs_reversed_paise - returnB.return.cogs_reversed_paise
    expect(recon.cogs.glPaise).toBe(expectedCogs)
    expect(recon.cogs.sourcePaise).toBe(expectedCogs)

    // History: voided sale row still exists; both entries remain; append-only triggers reject edits/deletes.
    expect((h.db.prepare('SELECT status FROM sales WHERE id = ?').get(saleC.saleId) as { status: string }).status).toBe('voided')
    expect(count(h, 'SELECT COUNT(*) AS c FROM journal_entries WHERE store_id = ?', ids.storeId)).toBe(10) // 2 opening + 4 sales + 2 returns + 1 void + 1 tender_failed
    expect(() => h.db.prepare('UPDATE journal_entries SET description = ? WHERE id = ?').run('tampered', saleEntryA.id)).toThrow(/append-only/)
    expect(() => h.db.prepare('DELETE FROM journal_lines WHERE entry_id = ?').run(saleEntryA.id)).toThrow(/append-only/)
    expect(() => h.db.prepare('DELETE FROM journal_entries WHERE id = ?').run(saleEntryA.id)).toThrow(/append-only/)
    expect(() => h.db.prepare("INSERT INTO journal_entries(id, store_id, entry_no, entry_date, period, source_type, source_id, description, debit_total_paise, credit_total_paise, created_at) VALUES ('bad-jv', ?, 'JV-999999', '2026-12-22', '2026-12', 'sale', 'bad', 'unbalanced', 100, 90, '2026-12-22T09:00:00Z')").run(ids.storeId)).toThrow(/CHECK|constraint/i)
  })

  it('journals supplier credit notes, stock count shortages, a closed-shift variance and linked post-close corrections; control accounts still reconcile', async () => {
    const h = setup()
    const ids = seedLookup(h.db)
    const { owner, accountant } = await sessions(h, ['owner', 'accountant'])
    expect((await postJournals(h, owner)).status).toBe(200)

    // Credit purchase (10 packs, 12% GST) followed by a dispatched supplier return and a ₹120 credit note.
    const purchase = await createPurchase(h, owner, { invoiceNo: 'ACC/PUR/003', qtyUnits: 10, ptrPaise: 6000, taxRateBp: 1200 })
    const lot = h.db.prepare('SELECT id, product_id FROM lots WHERE purchase_id = ? ORDER BY rowid LIMIT 1').get(purchase.purchaseId) as { id: string; product_id: string }
    const createdReturn = await request(h.app).post('/api/supplier-returns').set(authHeaders(owner)).send({ lotId: lot.id, qtyBase: 20, reason: 'expiry', note: 'Short expiry — supplier credit' })
    expect(createdReturn.status, JSON.stringify(createdReturn.body)).toBe(200)
    const supplierReturnId = createdReturn.body.id as string
    expect((await request(h.app).post(`/api/supplier-returns/${supplierReturnId}/dispatch`).set(authHeaders(owner))).status).toBe(200)
    const creditNote = await request(h.app)
      .post(`/api/supplier-returns/${supplierReturnId}/events`)
      .set(authHeaders(owner))
      .send({ type: 'credit_note', amountPaise: 12000, reference: 'CN-ACC-1', note: 'Supplier credit received' })
    expect(creditNote.status, JSON.stringify(creditNote.body)).toBe(200)

    // Approved physical stock-count shortage of 3 base units on the purchased lot (the same rows an
    // approved INV-05 count writes: an approved stock_counts row + a negative count_adjustment movement).
    const countId = newId()
    const countAt = '2026-12-22T12:00:00.000Z'
    h.db
      .prepare(
        `INSERT INTO stock_counts(id, store_id, status, scope_type, lot_id, reason, created_by, created_at, approved_by, approved_at)
         VALUES (?, ?, 'approved', 'lot', ?, 'Cycle count shortage', ?, ?, ?, ?)`,
      )
      .run(countId, ids.storeId, lot.id, ids.ownerId, countAt, ids.ownerId, countAt)
    h.db
      .prepare(
        `INSERT INTO stock_movements(id, store_id, lot_id, product_id, movement_group_id, type, state, qty_delta, source_type, source_id, reason, actor_user_id, business_date, created_at)
         VALUES (?, ?, ?, ?, ?, 'count_adjustment', 'saleable', -3, 'stock_count', ?, 'Cycle count shortage', ?, '2026-12-22', ?)`,
      )
      .run(newId(), ids.storeId, lot.id, lot.product_id, newId(), countId, ids.ownerId, countAt)

    // Close the seeded shift ₹10 short, then open the next shift for cash correction effects.
    const current = await request(h.app).get('/api/shifts/current').set(authHeaders(owner))
    const seedShiftId = current.body.shift.id as string
    expect(current.body.expectedCashPaise).toBe(200000)
    const closed = await request(h.app)
      .post(`/api/shifts/${seedShiftId}/close`)
      .set(authHeaders(owner))
      .send({ countedCashPaise: 199000, varianceReason: 'Cash shortfall found at close', idempotencyKey: 'acc-close-1' })
    expect(closed.status, JSON.stringify(closed.body)).toBe(200)
    expect(closed.body.variancePaise).toBe(-1000)
    const opened = await request(h.app).post('/api/shifts/open').set(authHeaders(owner)).send({ openingCashPaise: 5000, idempotencyKey: 'acc-open-1' })
    expect(opened.status, JSON.stringify(opened.body)).toBe(200)

    // Linked post-close corrections: cash −₹5, customer +₹250 and −₹50, supplier +₹20 (all append-only corrections).
    const corrections = [
      { kind: 'cash', amountPaise: -500, reason: 'Late cleaning bill paid from the drawer after close', reference: 'ACC-BILL-1', key: 'acc-corr-1' },
      { kind: 'ledger', amountPaise: 25000, partyType: 'customer', partyId: ids.customer1Id, reason: 'Late delivery charge recovered from the customer', reference: 'ACC-ADJ-1', key: 'acc-corr-2' },
      { kind: 'ledger', amountPaise: -5000, partyType: 'customer', partyId: ids.customer1Id, reason: 'Goodwill credit for the late delivery', reference: 'ACC-CR-1', key: 'acc-corr-3' },
      { kind: 'ledger', amountPaise: 2000, partyType: 'supplier', partyId: ids.supplier1Id, reason: 'Late freight payable confirmed after close', reference: 'ACC-SUP-1', key: 'acc-corr-4' },
    ]
    for (const correction of corrections) {
      const body: Record<string, unknown> = { ...correction, idempotencyKey: correction.key }
      delete body.key
      const res = await request(h.app).post(`/api/shifts/${seedShiftId}/corrections`).set(authHeaders(accountant)).send(body)
      expect(res.status, JSON.stringify(res.body)).toBe(200)
    }

    const posted = await postJournals(h, owner)
    expect(posted.status, JSON.stringify(posted.body)).toBe(200)
    expect(posted.body.postedBySourceType, JSON.stringify(posted.body)).toMatchObject({ purchase: 1, supplier_credit_note: 1, stock_count_adjustment: 1, shift_variance: 1, shift_correction: 4, shift_opening: 1 })
    expect((await postJournals(h, owner)).body.postedEntries).toBe(0)

    const after = await overview(h, owner)
    expect(after.status, JSON.stringify(after.body)).toBe(200)
    expect(after.body.trialBalance.balanced).toBe(true)
    const recon = reconOf(after.body)
    for (const check of Object.values(recon)) {
      expect(check.reconciles, `${check.key}: GL ${check.glPaise} vs source ${check.sourcePaise} (diff ${check.differencePaise})`).toBe(true)
    }
    expect(after.body.reconciliation.reconciles).toBe(true)

    // Supplier credit note: Dr AP / Cr Purchase Returns & Allowances (inventory report value is unchanged by the state move).
    const cnEntry = journalBySource(after.body, 'supplier_credit_note')
    expect(cnEntry.sourceRef).toBe(createdReturn.body.returnNo)
    expect(Object.fromEntries(cnEntry.lines.map((line: any) => [line.accountCode, line]))).toMatchObject({
      '2000': { debitPaise: 12000, creditPaise: 0, partyName: 'Demo Distributors' },
      '4020': { debitPaise: 0, creditPaise: 12000 },
    })
    // Stock count shortage: Dr Inventory Adjustments / Cr Inventory (₹18 for 3 base at ₹6/base).
    const countEntry = journalBySource(after.body, 'stock_count_adjustment', countId)
    expect(Object.fromEntries(countEntry.lines.map((line: any) => [line.accountCode, line]))).toMatchObject({
      '5200': { debitPaise: 1800, creditPaise: 0 },
      '1200': { debitPaise: 0, creditPaise: 1800 },
    })
    // Closed-shift variance: Dr Cash Over/Short / Cr Cash (₹10 short).
    const varianceEntry = journalBySource(after.body, 'shift_variance', seedShiftId)
    expect(Object.fromEntries(varianceEntry.lines.map((line: any) => [line.accountCode, line]))).toMatchObject({
      '5910': { debitPaise: 1000, creditPaise: 0 },
      '1000': { debitPaise: 0, creditPaise: 1000 },
    })
    expect(varianceEntry.description).toContain('shortage')
    expect(varianceEntry.description).toContain('Cash shortfall found at close')

    // Corrections: cash moves 1000 against 5900; customer ledger moves AR against 4900; supplier moves AP against 5900.
    const corrEntries = (after.body.journals.items as Array<Record<string, any>>).filter((entry) => entry.sourceType === 'shift_correction')
    expect(corrEntries).toHaveLength(4)
    const cashCorr = corrEntries.find((entry) => entry.sourceRef === 'SC-0001')!
    expect(Object.fromEntries(cashCorr.lines.map((line: any) => [line.accountCode, line]))).toMatchObject({
      '5900': { debitPaise: 500, creditPaise: 0 },
      '1000': { debitPaise: 0, creditPaise: 500 },
    })
    const custCharge = corrEntries.find((entry) => entry.sourceRef === 'SC-0002')!
    expect(Object.fromEntries(custCharge.lines.map((line: any) => [line.accountCode, line]))).toMatchObject({
      '1100': { debitPaise: 25000, creditPaise: 0, partyName: 'Demo Customer' },
      '4900': { debitPaise: 0, creditPaise: 25000 },
    })
    const custCredit = corrEntries.find((entry) => entry.sourceRef === 'SC-0003')!
    expect(Object.fromEntries(custCredit.lines.map((line: any) => [line.accountCode, line]))).toMatchObject({
      '4900': { debitPaise: 5000, creditPaise: 0 },
      '1100': { debitPaise: 0, creditPaise: 5000 },
    })
    const supCharge = corrEntries.find((entry) => entry.sourceRef === 'SC-0004')!
    expect(Object.fromEntries(supCharge.lines.map((line: any) => [line.accountCode, line]))).toMatchObject({
      '5900': { debitPaise: 2000, creditPaise: 0 },
      '2000': { debitPaise: 0, creditPaise: 2000 },
    })
    // New shift opening (₹50) and the accounted cash balance: 1990 counted + 50 opening − 5 cash correction.
    const newShiftOpen = (after.body.journals.items as Array<Record<string, any>>).filter((entry) => entry.sourceType === 'shift_opening').find((entry) => entry.lines.some((line: any) => line.accountCode === '1000' && line.debitPaise === 5000))
    expect(newShiftOpen).toBeTruthy()
    expect(recon.cash.glPaise).toBe(199000 + 5000 - 500)
    expect(recon.receivables.glPaise).toBe(25000 - 5000)
    expect(recon.payables.glPaise).toBe(67200 - 12000 + 2000)
    expect(recon.inventory.glPaise).toBe(recon.inventory.sourcePaise)
    // Journals are append-only; the closed-shift snapshot was not touched (variance/expected/counted stay as closed).
    const closedRow = h.db.prepare('SELECT status, expected_cash_paise, counted_cash_paise, variance_paise FROM shifts WHERE id = ?').get(seedShiftId) as Record<string, unknown>
    expect(closedRow).toMatchObject({ status: 'closed', expected_cash_paise: 200000, counted_cash_paise: 199000, variance_paise: -1000 })
    expect(() => h.db.prepare('UPDATE shifts SET variance_paise = 0 WHERE id = ?').run(seedShiftId)).toThrow(/SHIFT_CLOSED/)
    expect(() => h.db.prepare('UPDATE journal_entries SET source_ref = ? WHERE id = ?').run('tampered', cnEntry.id)).toThrow(/append-only/)
  })

  it('never posts an incomplete journal for an unmapped expense category: flags it, blocks export/review, then maps + posts + exports CSV/XLSX/JSON with audit', async () => {
    const h = setup()
    const ids = seedLookup(h.db)
    const { owner, accountant, cashier } = await sessions(h, ['owner', 'accountant', 'cashier'])
    expect((await postJournals(h, owner)).status).toBe(200)

    // One mapped expense and one free-text category with no mapping ("Window cleaning" is not a default).
    await createExpense(h, owner, { category: 'Cleaning', amountPaise: 5000, paidTo: 'Demo Vendor' })
    const unknownExpense = await createExpense(h, owner, { category: 'Window cleaning', amountPaise: 10000, paidTo: 'Window Works' })

    // Posting journals for everything mapped leaves the unmapped expense out — no guessed/suspense line, no incomplete entry.
    const firstPost = await postJournals(h, owner)
    expect(firstPost.status, JSON.stringify(firstPost.body)).toBe(200)
    expect(firstPost.body.postedEntries).toBe(1)
    expect(firstPost.body.postedBySourceType).toEqual({ expense: 1 })
    expect(firstPost.body.unmappedExpenses).toMatchObject({ count: 1, totalPaise: 10000, categories: [expect.objectContaining({ category: 'Window cleaning', count: 1, totalPaise: 10000, expenseIds: [unknownExpense.expense.id] })] })

    let state = await overview(h, owner)
    expect(state.body.posting.unmappedExpenses.count).toBe(1)
    expect(state.body.posting.unmappedExpenses.categories[0].category).toBe('Window cleaning')
    expect(state.body.trialBalance.entryCount).toBe(3) // 2 opening + 1 mapped expense; no incomplete journal for the unmapped one
    expect(state.body.reconciliation.reconciles).toBe(false)
    expect(reconOf(state.body).cash.reconciles).toBe(false)
    expect(reconOf(state.body).cash.differencePaise).toBe(10000)

    // Export is blocked with an actionable 409; period close is refused as not ready.
    const blockedExport = await request(h.app).get('/api/accounting/export?format=xlsx&asOf=2026-12-22').set(authHeaders(accountant))
    expect(blockedExport.status).toBe(409)
    expect(blockedExport.body.error.code).toBe('ACCOUNTING_EXPORT_BLOCKED')
    expect(blockedExport.body.error.details.unmappedExpenses.categories[0]).toMatchObject({ category: 'Window cleaning', count: 1, totalPaise: 10000 })
    const blockedClose = await request(h.app).post('/api/accounting/periods/2026-12/close').set(authHeaders(accountant)).send({})
    expect(blockedClose.status).toBe(409)
    expect(blockedClose.body.error.code).toBe('PERIOD_NOT_READY')

    // Mapping RBAC/validation: cashier 403; non-expense account rejected; accountant maps to 5100.
    expect((await request(h.app).put('/api/accounting/mappings').set(authHeaders(cashier)).send({ category: 'Window cleaning', accountCode: '5100' })).status).toBe(403)
    const invalidMap = await request(h.app).put('/api/accounting/mappings').set(authHeaders(accountant)).send({ category: 'Window cleaning', accountCode: '1000' })
    expect(invalidMap.status).toBe(400)
    expect(invalidMap.body.error.code).toBe('INVALID_EXPENSE_ACCOUNT')
    const mapped = await request(h.app).put('/api/accounting/mappings').set(authHeaders(accountant)).send({ category: 'Window cleaning', accountCode: '5100' })
    expect(mapped.status, JSON.stringify(mapped.body)).toBe(200)
    expect(mapped.body.mapping).toMatchObject({ categoryKey: 'window cleaning', categoryLabel: 'Window cleaning', accountCode: '5100', accountName: 'Cleaning & Housekeeping', source: 'store' })

    // The once-unmapped expense is now journaled to 5100; receipt/payment reference contains a formula-like string for CSV-injection coverage.
    const receipt = await createPayment(h, owner, { partyType: 'customer', partyId: ids.customer1Id, amountPaise: 1000, mode: 'cash', reference: '=SUM(A1:A2)' })
    expect(receipt.payment.id).toBeTruthy()
    state = await overview(h, owner)
    expect(state.body.posting.unmappedExpenses.count).toBe(0)
    expect(state.body.posting.unpostedSources).toMatchObject({ count: 2, bySourceType: { expense: 1, payment: 1 } })
    const secondPost = await postJournals(h, owner)
    expect(secondPost.status, JSON.stringify(secondPost.body)).toBe(200)
    expect(secondPost.body.postedBySourceType).toEqual({ expense: 1, payment: 1 })
    expect((await postJournals(h, owner)).body.postedEntries).toBe(0)

    state = await overview(h, owner)
    expect(state.body.trialBalance.balanced).toBe(true)
    expect(state.body.reconciliation.reconciles).toBe(true)
    expect(reconOf(state.body).cash.reconciles).toBe(true)
    for (const check of Object.values(reconOf(state.body))) expect(check.reconciles, check.key).toBe(true)
    const expenseEntries = (state.body.journals.items as Array<Record<string, any>>).filter((entry) => entry.sourceType === 'expense')
    expect(expenseEntries).toHaveLength(2)
    const windowEntry = expenseEntries.find((entry) => entry.description.includes('Window cleaning'))!
    expect(windowEntry.lines.find((line: any) => line.accountCode === '5100').debitPaise).toBe(10000)
    expect(windowEntry.lines.find((line: any) => line.accountCode === '1000').creditPaise).toBe(10000)
    expect(windowEntry.lines.find((line: any) => line.accountCode === '5100').accountName).toBe('Cleaning & Housekeeping')
    const tb5100 = (state.body.trialBalance.rows as Array<Record<string, any>>).find((row) => row.accountCode === '5100')!
    expect(tb5100.debitPaise).toBe(15000)
    // Account/mapping read API.
    const accounts = await request(h.app).get('/api/accounting/accounts').set(authHeaders(accountant))
    expect(accounts.status).toBe(200)
    expect(accounts.body.chartOfAccounts.length).toBeGreaterThan(25)
    expect(accounts.body.mappings).toEqual(expect.arrayContaining([expect.objectContaining({ categoryKey: 'window cleaning', accountCode: '5100', source: 'store' })]))
    expect(accounts.body.mappingAccounts.map((account: any) => account.code)).toEqual(expect.arrayContaining(['5100', '5110', '5195']))

    // Journal filters: source type, account code, period, invalid values.
    const filtered = await request(h.app).get('/api/accounting/journals?sourceType=expense&limit=10').set(authHeaders(accountant))
    expect(filtered.status).toBe(200)
    expect(filtered.body.total).toBe(2)
    expect((await request(h.app).get('/api/accounting/journals?accountCode=5100').set(authHeaders(accountant))).body.total).toBe(2)
    expect((await request(h.app).get('/api/accounting/journals?sourceType=bogus').set(authHeaders(accountant))).status).toBe(400)
    expect((await request(h.app).get('/api/accounting/journals?accountCode=9999').set(authHeaders(accountant))).status).toBe(400)

    // Exports: journal CSV (formula-safe), trial-balance CSV, XLSX workbook, JSON bundle.
    const csv = await request(h.app).get('/api/accounting/export?format=csv&asOf=2026-12-22').set(authHeaders(accountant))
    expect(csv.status, JSON.stringify(csv.body)).toBe(200)
    expect(csv.headers['content-type']).toContain('text/csv')
    expect(csv.headers['content-disposition']).toContain('accountant-journal-register-to-2026-12-22.csv')
    expect(Number(csv.headers['x-accounting-row-count'])).toBeGreaterThanOrEqual(10)
    expect(csv.text.split('\n')[0]).toContain('entryNo,entryDate,period,sourceType,sourceRef')
    expect(csv.text).toContain("'=SUM(A1:A2)") // formula-like reference neutralised with an apostrophe prefix
    expect(csv.text).not.toContain(',=SUM(A1:A2)')
    expect(csv.text).toContain('Window cleaning')
    expect(csv.text).toContain('JV-000001')

    const tbCsv = await request(h.app).get('/api/accounting/export?format=csv&report=trial-balance&asOf=2026-12-22').set(authHeaders(accountant))
    expect(tbCsv.status).toBe(200)
    expect(tbCsv.headers['content-type']).toContain('text/csv')
    expect(tbCsv.text.split('\n')[0]).toBe('accountCode,accountName,accountType,debitPaise,creditPaise,balancePaise,balanceSide')
    expect(tbCsv.text).toContain('5100,Cleaning & Housekeeping,expense,15000')
    expect(tbCsv.text).toContain('TOTAL')

    function binaryParser(res: any, callback: (err: Error | null, body?: Buffer) => void) {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () => callback(null, Buffer.concat(chunks)))
    }
    const xlsx = await request(h.app)
      .get('/api/accounting/export?format=xlsx&asOf=2026-12-22')
      .set(authHeaders(accountant))
      .buffer(true)
      .parse(binaryParser as any)
    expect(xlsx.status).toBe(200)
    expect(xlsx.headers['content-type']).toContain('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    expect(xlsx.headers['content-disposition']).toContain('accountant-export-to-2026-12-22.xlsx')
    const workbook = XLSX.read(xlsx.body as Buffer, { type: 'buffer' })
    expect(workbook.SheetNames).toEqual(expect.arrayContaining(['About', 'Journal', 'JournalLines', 'TrialBalance', 'ChartOfAccounts', 'Mappings', 'Reconciliation', 'Periods']))
    const journalSheet = XLSX.utils.sheet_to_json<Record<string, unknown>>(workbook.Sheets.Journal)
    const lineSheet = XLSX.utils.sheet_to_json<Record<string, unknown>>(workbook.Sheets.JournalLines)
    expect(journalSheet.length).toBe(state.body.journalSummary.entryCount)
    expect(lineSheet.length).toBe(state.body.journalSummary.lineCount)
    expect(lineSheet.some((row) => String(row.sourceRef ?? '') === "'=SUM(A1:A2)")).toBe(true)
    expect(XLSX.utils.sheet_to_json<Record<string, unknown>>(workbook.Sheets.TrialBalance).some((row) => row.accountName === 'TOTAL')).toBe(true)

    const json = await request(h.app).get('/api/accounting/export?format=json&asOf=2026-12-22').set(authHeaders(accountant))
    expect(json.status).toBe(200)
    expect(json.body.journals.length).toBe(state.body.journalSummary.entryCount)
    expect(json.body.trialBalance.balanced).toBe(true)
    expect(json.body.reconciliation.reconciles).toBe(true)
    expect(json.body.chartOfAccounts.length).toBeGreaterThan(25)
    expect(json.body.exportCsvColumns).toContain('entryNo')

    // RBAC: cashier/pharmacist/stock cannot read, post, map or export.
    for (const role of ['cashier', 'pharmacist', 'stock'] as const) {
      const session = (await sessions(h, [role]))[role]
      expect((await request(h.app).get('/api/accounting/export?format=json').set(authHeaders(session))).status, role).toBe(403)
      expect((await request(h.app).get('/api/accounting/trial-balance').set(authHeaders(session))).status, role).toBe(403)
      expect((await request(h.app).put('/api/accounting/mappings').set(authHeaders(session)).send({ category: 'X', accountCode: '5100' })).status, role).toBe(403)
    }

    // Audit trail: posting, mapping and every export are recorded and visible in the operator audit report.
    const auditActions = h.db.prepare("SELECT action, COUNT(*) AS c FROM audit_events WHERE action LIKE 'accounting.%' GROUP BY action").all() as Array<{ action: string; c: number }>
    const auditCounts = Object.fromEntries(auditActions.map((row) => [row.action, Number(row.c)]))
    expect(auditCounts['accounting.mapping.updated']).toBeGreaterThanOrEqual(1)
    expect(auditCounts['accounting.journals.posted']).toBeGreaterThanOrEqual(2)
    expect(auditCounts['accounting.exported']).toBeGreaterThanOrEqual(4) // journal csv, tb csv, xlsx, json
    const auditReport = await request(h.app).get('/api/reports/audit?from=2026-12-22&to=2026-12-22&action=accounting.exported').set(authHeaders(owner))
    expect(auditReport.status).toBe(200)
    expect(auditReport.body.total).toBeGreaterThanOrEqual(4)
    expect(auditReport.body.actionValues).toEqual(expect.arrayContaining(['accounting.journals.posted', 'accounting.mapping.updated', 'accounting.exported']))
  })

  it('closes/reopens accounting periods with RBAC and audit, blocks journals into closed periods, and exports a closed period only when complete', async () => {
    const h = setup()
    const { owner, accountant, cashier } = await sessions(h, ['owner', 'accountant', 'cashier'])
    expect((await postJournals(h, owner)).status).toBe(200)
    await createExpense(h, owner, { category: 'Cleaning', amountPaise: 2500, paidTo: 'Demo Vendor' })
    expect((await postJournals(h, owner)).body.postedEntries).toBe(1)

    // Trial balance read + CSV endpoint (uses the same as-of core).
    const tbJson = await request(h.app).get('/api/accounting/trial-balance?asOf=2026-12-22').set(authHeaders(accountant))
    expect(tbJson.status, JSON.stringify(tbJson.body)).toBe(200)
    expect(tbJson.body.balanced).toBe(true)
    expect(tbJson.body.reconciliation.reconciles).toBe(true)
    expect(tbJson.body.asOf).toBe('2026-12-22')
    const tbCsv = await request(h.app).get('/api/accounting/trial-balance?asOf=2026-12-22&format=csv').set(authHeaders(accountant))
    expect(tbCsv.status).toBe(200)
    expect(tbCsv.headers['content-type']).toContain('text/csv')
    expect(tbCsv.text.split('\n')[0]).toBe('accountCode,accountName,accountType,debitPaise,creditPaise,balancePaise,balanceSide')
    expect(tbCsv.text).toContain('TOTAL')
    expect(tbCsv.text).toContain('1000,Cash in Drawer,asset,200000')

    // Close current period: accountant allowed (accounting.manage); idempotent repeat reports alreadyClosed.
    const closed = await request(h.app).post('/api/accounting/periods/2026-12/close').set(authHeaders(accountant)).send({})
    expect(closed.status, JSON.stringify(closed.body)).toBe(200)
    expect(closed.body).toMatchObject({ period: '2026-12', status: 'closed', alreadyClosed: false })
    const closedAgain = await request(h.app).post('/api/accounting/periods/2026-12/close').set(authHeaders(accountant)).send({})
    expect(closedAgain.status).toBe(200)
    expect(closedAgain.body.alreadyClosed).toBe(true)
    const periods = await request(h.app).get('/api/accounting/periods').set(authHeaders(owner))
    expect(periods.status).toBe(200)
    expect(periods.body.currentPeriod).toBe('2026-12')
    expect(periods.body.periods.find((period: any) => period.period === '2026-12')).toMatchObject({ status: 'closed', balanced: true, unpostedSources: 0, unmappedExpenses: 0 })
    const closedOverview = await overview(h, owner)
    expect(closedOverview.body.periodStatus).toBe('closed')

    // A new committed source dated in the closed period cannot be journaled until the period is reopened.
    await createExpense(h, owner, { category: 'Cleaning', amountPaise: 1000, paidTo: 'Demo Vendor' })
    const entriesBefore = count(h, 'SELECT COUNT(*) AS c FROM journal_entries')
    const blockedPost = await postJournals(h, owner)
    expect(blockedPost.status).toBe(409)
    expect(blockedPost.body.error.code).toBe('PERIOD_CLOSED')
    expect(blockedPost.body.error.details.periods).toEqual(['2026-12'])
    expect(blockedPost.body.error.details.blockedSources).toEqual(expect.arrayContaining([expect.objectContaining({ sourceType: 'expense', period: '2026-12' })]))
    expect(count(h, 'SELECT COUNT(*) AS c FROM journal_entries')).toBe(entriesBefore)
    const blockedExport = await request(h.app).get('/api/accounting/export?period=2026-12&format=json').set(authHeaders(accountant))
    expect(blockedExport.status).toBe(409)
    expect(blockedExport.body.error.code).toBe('ACCOUNTING_EXPORT_BLOCKED')
    expect(blockedExport.body.error.details.unpostedSources.count).toBe(1)

    // Reopen is owner-only (store.manage): accountant and cashier are refused, the owner succeeds; repeat is idempotent.
    expect((await request(h.app).post('/api/accounting/periods/2026-12/reopen').set(authHeaders(accountant)).send({})).status).toBe(403)
    expect((await request(h.app).post('/api/accounting/periods/2026-12/reopen').set(authHeaders(cashier)).send({})).status).toBe(403)
    const reopened = await request(h.app).post('/api/accounting/periods/2026-12/reopen').set(authHeaders(owner)).send({})
    expect(reopened.status, JSON.stringify(reopened.body)).toBe(200)
    expect(reopened.body).toMatchObject({ period: '2026-12', status: 'open', alreadyOpen: false })
    expect((await request(h.app).post('/api/accounting/periods/2026-12/reopen').set(authHeaders(owner)).send({})).body.alreadyOpen).toBe(true)

    // Now the late source journals normally; reconciliation is clean; the period closes again and can be exported.
    const latePost = await postJournals(h, owner)
    expect(latePost.status, JSON.stringify(latePost.body)).toBe(200)
    expect(latePost.body.postedBySourceType).toEqual({ expense: 1 })
    const state = await overview(h, owner)
    expect(state.body.reconciliation.reconciles).toBe(true)
    const reclosed = await request(h.app).post('/api/accounting/periods/2026-12/close').set(authHeaders(accountant)).send({})
    expect(reclosed.status, JSON.stringify(reclosed.body)).toBe(200)
    expect(reclosed.body.alreadyClosed).toBe(false)

    const periodExport = await request(h.app).get('/api/accounting/export?period=2026-12&format=json').set(authHeaders(accountant))
    expect(periodExport.status, JSON.stringify(periodExport.body)).toBe(200)
    expect(periodExport.body.scope).toMatchObject({ period: '2026-12', from: '2026-12-01', to: '2026-12-31', asOf: '2026-12-31', periodStatus: 'closed' })
    for (const entry of periodExport.body.journals) {
      expect(entry.entryDate >= '2026-12-01' && entry.entryDate <= '2026-12-31').toBe(true)
    }
    expect(periodExport.body.trialBalance.balanced).toBe(true)

    // Invalid / future period operations.
    expect((await request(h.app).post('/api/accounting/periods/2026-13/close').set(authHeaders(accountant)).send({})).status).toBe(400)
    const future = await request(h.app).post('/api/accounting/periods/2027-01/close').set(authHeaders(accountant)).send({})
    expect(future.status).toBe(400)
    expect(future.body.error.code).toBe('FUTURE_PERIOD')
    expect((await request(h.app).get('/api/accounting/overview?period=2026-99').set(authHeaders(owner))).status).toBe(400)

    // Audit: close (initial + reclose), reopen; action filter sees period events.
    const auditActions = h.db.prepare("SELECT action, COUNT(*) AS c FROM audit_events WHERE action LIKE 'accounting.period.%' GROUP BY action").all() as Array<{ action: string; c: number }>
    const auditCounts = Object.fromEntries(auditActions.map((row) => [row.action, Number(row.c)]))
    expect(auditCounts['accounting.period.closed']).toBe(2)
    expect(auditCounts['accounting.period.reopened']).toBe(1)
    const auditReport = await request(h.app).get('/api/reports/audit?from=2026-12-22&to=2026-12-22&action=accounting.period.closed').set(authHeaders(owner))
    expect(auditReport.status).toBe(200)
    expect(auditReport.body.total).toBe(2)

    // Database-level idempotency backstop: a second entry for the same source is rejected by the UNIQUE key even via direct SQL.
    const storeIdForBackstop = (await overview(h, owner)).body.store.id as string
    const anyEntry = h.db.prepare('SELECT entry_no, entry_date, period, source_type, source_id FROM journal_entries WHERE store_id = ? ORDER BY entry_no LIMIT 1').get(storeIdForBackstop) as Record<string, string>
    expect(() =>
      h.db
        .prepare(
          "INSERT INTO journal_entries(id, store_id, entry_no, entry_date, period, source_type, source_id, description, debit_total_paise, credit_total_paise, created_at) VALUES ('dup-jv', ?, 'JV-999998', ?, ?, ?, ?, 'duplicate source', 100, 100, '2026-12-22T09:00:00Z')",
        )
        .run(storeIdForBackstop, anyEntry.entry_date, anyEntry.period, anyEntry.source_type, anyEntry.source_id),
    ).toThrow(/UNIQUE constraint failed/i)
  })

  it('B1/B3: sale+void across the IST/UTC midnight boundary and a backdated return are dated at/after the original sale, dependency-first, with cash and GL still reconciling', async () => {
    const h = setup()
    const ids = seedLookup(h.db)
    const { owner, accountant } = await sessions(h, ['owner', 'accountant'])

    async function setBiz(date: string) {
      const res = await request(h.app).put('/api/store').set(authHeaders(owner)).send({ businessDate: date })
      expect(res.status, JSON.stringify(res.body)).toBe(200)
    }

    // Store business date 2026-12-23 while UTC is still 2026-12-22T19:00Z (00:30 IST, 23 Dec).
    await setBiz('2026-12-23')
    h.setNow(new Date('2026-12-22T19:00:00.000Z'))
    const saleA = await createSale(h, owner, { roundOff: true, tender: (total) => [{ mode: 'cash', amountPaise: total, tenderedPaise: total }] })
    const voidA = await voidSale(h, owner, saleA.saleId, 'Customer changed their mind')
    expect((h.db.prepare('SELECT business_date FROM sale_voids WHERE sale_id = ?').get(saleA.saleId) as { business_date: string }).business_date).toBe('2026-12-23')

    // Second cash sale on 23 Dec, then a backdated cash return: the store business date is moved back to
    // 22 Dec for the return while the sale keeps 23 Dec. The return journal and cash refund must be dated
    // 23 Dec (never before the sale), while sale_returns.business_date itself remains 22 Dec.
    const saleB = await createSale(h, owner, { roundOff: true, tender: (total) => [{ mode: 'cash', amountPaise: total, tenderedPaise: total }] })
    h.setNow(new Date('2026-12-23T05:00:00.000Z'))
    await relogin(h, owner) // >12h after the earlier login: refresh the test session before moving the clock
    await setBiz('2026-12-22')
    const backdatedReturn = await createReturn(h, owner, saleB, { qtyBase: 10, refundMode: 'cash', reason: 'Backdated damaged return' })
    const returnId = backdatedReturn.return.id as string
    expect((h.db.prepare('SELECT business_date FROM sale_returns WHERE id = ?').get(returnId) as { business_date: string }).business_date).toBe('2026-12-22')
    expect((h.db.prepare('SELECT business_date FROM cash_movements WHERE type = ? AND reference_id = ?').get('sale_refund', returnId) as { business_date: string }).business_date).toBe('2026-12-23')

    // Back to 23 Dec for posting; all four documents are pending at once. Without the B1 date clamp the
    // void (created 22 Dec UTC) sorts before its sale and the FK insert fails with REFERENCE_CONFLICT.
    await setBiz('2026-12-23')
    h.setNow(new Date('2026-12-23T06:00:00.000Z'))
    const posted = await postJournals(h, owner, '2026-12-23')
    expect(posted.status, JSON.stringify(posted.body)).toBe(200)
    expect(posted.body.postedBySourceType).toMatchObject({ shift_opening: 1, opening_inventory: 1, sale: 2, sale_return: 1, sale_void: 1 })
    expect(count(h, 'SELECT COUNT(*) AS c FROM journal_entries')).toBe(6)

    const entries = (await overview(h, owner, '2026-12-23')).body.journals.items as Array<Record<string, any>>
    const saleEntryA = entries.find((entry) => entry.sourceType === 'sale' && entry.sourceId === saleA.saleId)!
    const saleEntryB = entries.find((entry) => entry.sourceType === 'sale' && entry.sourceId === saleB.saleId)!
    const voidEntry = entries.find((entry) => entry.sourceType === 'sale_void')!
    const returnEntry = entries.find((entry) => entry.sourceType === 'sale_return')!
    expect(saleEntryA.entryDate).toBe('2026-12-23')
    expect(saleEntryB.entryDate).toBe('2026-12-23')
    expect(voidEntry.entryDate).toBe('2026-12-23') // not UTC 2026-12-22
    expect(returnEntry.entryDate).toBe('2026-12-23') // clamped from return business date 2026-12-22
    expect(voidEntry.reversesEntryId).toBe(saleEntryA.id)
    expect(returnEntry.reversesEntryId).toBe(saleEntryB.id)
    // Dependency-first insertion: both sales are inserted before the reversal entries that link to them.
    expect(Number(saleEntryA.entryNo.slice(-6))).toBeLessThan(Number(voidEntry.entryNo.slice(-6)))
    expect(Number(saleEntryB.entryNo.slice(-6))).toBeLessThan(Number(returnEntry.entryNo.slice(-6)))
    // Cash refunds carry the same clamped accounting dates as their GL entries.
    expect((h.db.prepare('SELECT business_date FROM cash_movements WHERE type = ? AND reference_id = ?').get('sale_void_refund', (h.db.prepare('SELECT id FROM sale_voids WHERE sale_id = ?').get(saleA.saleId) as { id: string }).id) as { business_date: string }).business_date).toBe('2026-12-23')

    let state = await overview(h, owner, '2026-12-23')
    expect(state.body.trialBalance.balanced).toBe(true)
    expect(state.body.reconciliation.reconciles).toBe(true)
    for (const check of Object.values(reconOf(state.body))) expect(check.reconciles, check.key).toBe(true)

    // Idempotent retry after the dependency fix: no new entries, no duplicates, no conflict.
    const retry = await postJournals(h, owner, '2026-12-23')
    expect(retry.status, JSON.stringify(retry.body)).toBe(200)
    expect(retry.body.postedEntries).toBe(0)
    expect(count(h, 'SELECT COUNT(*) AS c FROM journal_entries')).toBe(6)

    // Boundary check: at as-of 22 Dec the 23 Dec sales/void/return and their cash movements are all out,
    // so cash still reconciles (the old UTC-dated void/refund would have leaked into 22 Dec).
    const boundary = await overview(h, owner, '2026-12-22')
    expect(reconOf(boundary.body).cash.reconciles).toBe(true)
    expect(reconOf(boundary.body).cash.differencePaise).toBe(0)
    expect(boundary.body.trialBalance.entryCount).toBe(2) // only the 22 Dec shift opening + opening inventory

    // Both skew directions / next-period void: sale on 31 Dec 2026 (still UTC 31 Dec), then the store
    // business date rolls to 1 Jan 2027 and the sale is voided. Sale entry stays in Dec; void entry is
    // in Jan; both reconcile at each boundary (sale-only at 31 Dec, sale + reversal at 1 Jan).
    h.setNow(new Date('2026-12-31T10:00:00.000Z'))
    await relogin(h, owner)
    await setBiz('2026-12-31')
    const saleD = await createSale(h, owner, { roundOff: true, tender: (total) => [{ mode: 'cash', amountPaise: total, tenderedPaise: total }] })
    h.setNow(new Date('2027-01-01T05:00:00.000Z'))
    await relogin(h, owner)
    await setBiz('2027-01-01')
    await voidSale(h, owner, saleD.saleId, 'Voided next business day')
    const postedD = await postJournals(h, owner, '2027-01-01')
    expect(postedD.status, JSON.stringify(postedD.body)).toBe(200)
    expect(postedD.body.postedBySourceType).toEqual({ sale: 1, sale_void: 1 })
    const jan = await overview(h, owner, '2027-01-01')
    const allEntries = jan.body.journals.items as Array<Record<string, any>>
    const saleDEntry = allEntries.find((entry) => entry.sourceType === 'sale' && entry.sourceId === saleD.saleId)!
    const voidDEntry = allEntries.find((entry) => entry.sourceType === 'sale_void' && entry.sourceId === (h.db.prepare('SELECT id FROM sale_voids WHERE sale_id = ?').get(saleD.saleId) as { id: string }).id)!
    expect(saleDEntry.entryDate).toBe('2026-12-31')
    expect(saleDEntry.period).toBe('2026-12')
    expect(voidDEntry.entryDate).toBe('2027-01-01')
    expect(voidDEntry.period).toBe('2027-01')
    expect(voidDEntry.reversesEntryId).toBe(saleDEntry.id)
    expect(jan.body.trialBalance.balanced).toBe(true)
    expect(jan.body.reconciliation.reconciles).toBe(true)
    for (const check of Object.values(reconOf(jan.body))) expect(check.reconciles, check.key).toBe(true)

    // At 31 Dec only the sale (not the 1 Jan void) is in the books and the cash movement is dated 31 Dec,
    // so cash reconciles exactly. Revenue/tax at this boundary are expected to differ because the FIN-04/
    // FIN-05 source reports apply the sale's CURRENT voided status to an earlier date (documented caveat).
    const dec31 = await overview(h, owner, '2026-12-31')
    expect(reconOf(dec31.body).cash.reconciles).toBe(true)
    expect(reconOf(dec31.body).cash.differencePaise).toBe(0)
    expect(reconOf(dec31.body).revenue.reconciles).toBe(false)
  })

  it('B3: non-sale sources use persisted store business dates for BOTH GL and cash — expense, stock count, shift variance/correction and supplier credit note recorded at 00:30 IST stay on 23 Dec (not UTC 22 Dec)', async () => {
    const h = setup()
    const ids = seedLookup(h.db)
    const { owner, accountant } = await sessions(h, ['owner', 'accountant'])

    // 00:30 IST on 23 Dec 2026 = 19:00Z on 22 Dec; store business date is 23 Dec.
    h.setNow(new Date('2026-12-22T19:00:00.000Z'))
    await relogin(h, owner)
    await relogin(h, accountant)
    const setBiz = await request(h.app).put('/api/store').set(authHeaders(owner)).send({ businessDate: '2026-12-23' })
    expect(setBiz.status, JSON.stringify(setBiz.body)).toBe(200)

    // Credit purchase dated 23 Dec (invoice date + posting business date both 23 Dec) and a supplier credit note.
    const purchase = await createPurchase(h, owner, { invoiceNo: 'ACC/B3/PUR/1', qtyUnits: 10, ptrPaise: 6000, taxRateBp: 1200, invoiceDate: '2026-12-23' })
    const lot = h.db.prepare('SELECT id, product_id FROM lots WHERE purchase_id = ? ORDER BY rowid LIMIT 1').get(purchase.purchaseId) as { id: string; product_id: string }
    const createdReturn = await request(h.app).post('/api/supplier-returns').set(authHeaders(owner)).send({ lotId: lot.id, qtyBase: 20, reason: 'expiry', note: 'B3 supplier credit' })
    expect(createdReturn.status, JSON.stringify(createdReturn.body)).toBe(200)
    const supplierReturnId = createdReturn.body.id as string
    expect((await request(h.app).post(`/api/supplier-returns/${supplierReturnId}/dispatch`).set(authHeaders(owner))).status).toBe(200)
    const creditNote = await request(h.app)
      .post(`/api/supplier-returns/${supplierReturnId}/events`)
      .set(authHeaders(owner))
      .send({ type: 'credit_note', amountPaise: 12000, reference: 'CN-B3-1', note: 'Supplier credit received at 00:30 IST' })
    expect(creditNote.status, JSON.stringify(creditNote.body)).toBe(200)

    // Approved stock count shortage, approved at 19:00Z 22 Dec (UTC) but on business date 23 Dec.
    const countId = newId()
    const countAt = '2026-12-22T19:00:00.000Z'
    h.db
      .prepare(
        `INSERT INTO stock_counts(id, store_id, status, scope_type, lot_id, reason, created_by, created_at, approved_by, approved_at, approved_business_date)
         VALUES (?, ?, 'approved', 'lot', ?, 'Cycle count shortage B3', ?, ?, ?, ?, '2026-12-23')`,
      )
      .run(countId, ids.storeId, lot.id, ids.ownerId, countAt, ids.ownerId, countAt)
    h.db
      .prepare(
        `INSERT INTO stock_movements(id, store_id, lot_id, product_id, movement_group_id, type, state, qty_delta, source_type, source_id, reason, actor_user_id, business_date, created_at)
         VALUES (?, ?, ?, ?, ?, 'count_adjustment', 'saleable', -3, 'stock_count', ?, 'Cycle count shortage B3', ?, '2026-12-23', ?)`,
      )
      .run(newId(), ids.storeId, lot.id, lot.product_id, newId(), countId, ids.ownerId, countAt)

    // Mapped Cleaning expense recorded at 00:30 IST → business_date 23 Dec (not UTC 22 Dec).
    await createExpense(h, owner, { category: 'Cleaning', amountPaise: 1200, paidTo: 'Demo Vendor', note: 'B3 late-night cleaning' })

    // Pending UPI sale whose failure lands at 00:30 IST (UTC 22 Dec): the tender_failed reclassification
    // must be dated 23 Dec with the sale, never 22 Dec before it; 1060 source uses the same clamp.
    const upiSale = await createSale(h, owner, { qtyUnits: 1, tender: (total) => [{ mode: 'upi', amountPaise: total, status: 'pending', reference: 'B3-UPI-FAIL' }] })
    const failedTender = await request(h.app).post(`/api/tenders/${upiSale.tenders[0].id}/fail`).set(authHeaders(owner)).send({ note: 'B3 UPI timeout at 00:30 IST' })
    expect(failedTender.status, JSON.stringify(failedTender.body)).toBe(200)

    // Close the seeded shift ₹10 short at 00:30 IST (closed business date 23 Dec), then open a fresh shift.
    const current = await request(h.app).get('/api/shifts/current').set(authHeaders(owner))
    const seedShiftId = current.body.shift.id as string
    expect(current.body.expectedCashPaise).toBe(198800)
    const closed = await request(h.app)
      .post(`/api/shifts/${seedShiftId}/close`)
      .set(authHeaders(owner))
      .send({ countedCashPaise: 197800, varianceReason: 'B3 shortfall at 00:30 IST', idempotencyKey: 'b3-close-1' })
    expect(closed.status, JSON.stringify(closed.body)).toBe(200)
    expect(closed.body.variancePaise).toBe(-1000)
    const opened = await request(h.app).post('/api/shifts/open').set(authHeaders(owner)).send({ openingCashPaise: 5000, idempotencyKey: 'b3-open-1' })
    expect(opened.status, JSON.stringify(opened.body)).toBe(200)

    // Cash −₹5 correction (via effect shift) and a customer +₹25 ledger correction, both at 00:30 IST.
    const cashCorrection = await request(h.app)
      .post(`/api/shifts/${seedShiftId}/corrections`)
      .set(authHeaders(owner))
      .send({ kind: 'cash', amountPaise: -500, reason: 'Late bill paid from drawer', reference: 'B3-CASH-1', idempotencyKey: 'b3-corr-1' })
    expect(cashCorrection.status, JSON.stringify(cashCorrection.body)).toBe(200)
    const ledgerCorrection = await request(h.app)
      .post(`/api/shifts/${seedShiftId}/corrections`)
      .set(authHeaders(owner))
      .send({ kind: 'ledger', partyType: 'customer', partyId: ids.customer1Id, amountPaise: 2500, reason: 'Late customer adjustment', reference: 'B3-LEDGER-1', idempotencyKey: 'b3-corr-2' })
    expect(ledgerCorrection.status, JSON.stringify(ledgerCorrection.body)).toBe(200)

    // Persisted business dates: all 23 Dec despite the 22 Dec UTC timestamps.
    const persisted = {
      expense: (h.db.prepare("SELECT business_date FROM expenses WHERE note = 'B3 late-night cleaning'").get() as { business_date: string }).business_date,
      stockCount: (h.db.prepare('SELECT approved_business_date FROM stock_counts WHERE id = ?').get(countId) as { approved_business_date: string }).approved_business_date,
      creditNote: (h.db.prepare("SELECT business_date FROM supplier_return_events WHERE reference = 'CN-B3-1'").get() as { business_date: string }).business_date,
      shiftOpened: (h.db.prepare('SELECT business_date FROM shifts WHERE id = ?').get(seedShiftId) as { business_date: string }).business_date,
      shiftClosed: (h.db.prepare('SELECT closed_business_date FROM shifts WHERE id = ?').get(seedShiftId) as { closed_business_date: string }).closed_business_date,
      cashCorrection: (h.db.prepare("SELECT business_date FROM shift_corrections WHERE reference = 'B3-CASH-1'").get() as { business_date: string }).business_date,
      ledgerCorrection: (h.db.prepare("SELECT business_date FROM shift_corrections WHERE reference = 'B3-LEDGER-1'").get() as { business_date: string }).business_date,
      expenseMovement: (h.db.prepare("SELECT business_date FROM cash_movements WHERE type = 'expense' ORDER BY rowid DESC LIMIT 1").get() as { business_date: string }).business_date,
      correctionMovement: (h.db.prepare("SELECT business_date FROM cash_movements WHERE type = 'shift_correction' ORDER BY rowid DESC LIMIT 1").get() as { business_date: string }).business_date,
    }
    expect(persisted).toEqual({
      expense: '2026-12-23',
      stockCount: '2026-12-23',
      creditNote: '2026-12-23',
      shiftOpened: '2026-12-22',
      shiftClosed: '2026-12-23',
      cashCorrection: '2026-12-23',
      ledgerCorrection: '2026-12-23',
      expenseMovement: '2026-12-23',
      correctionMovement: '2026-12-23',
    })

    const posted = await postJournals(h, owner, '2026-12-23')
    expect(posted.status, JSON.stringify(posted.body)).toBe(200)
    expect(posted.body.postedBySourceType).toMatchObject({ shift_opening: 2, opening_inventory: 1, purchase: 1, supplier_credit_note: 1, stock_count_adjustment: 1, expense: 1, shift_variance: 1, shift_correction: 2, sale: 1, tender_failed: 1 })
    expect(posted.body.postedEntries).toBe(12)

    const state = await overview(h, owner, '2026-12-23')
    const entries = state.body.journals.items as Array<Record<string, any>>
    const entryFor = (type: string, ref?: (entry: Record<string, any>) => boolean) => entries.find((entry) => entry.sourceType === type && (!ref || ref(entry)))!
    expect(entryFor('supplier_credit_note').entryDate).toBe('2026-12-23')
    expect(entryFor('tender_failed').entryDate).toBe('2026-12-23') // not UTC 22 Dec, before its sale
    expect(entryFor('stock_count_adjustment').entryDate).toBe('2026-12-23')
    expect(entryFor('shift_variance').entryDate).toBe('2026-12-23')
    expect(entryFor('expense').entryDate).toBe('2026-12-23')
    expect(entries.filter((entry) => entry.sourceType === 'shift_correction').map((entry) => entry.entryDate)).toEqual(['2026-12-23', '2026-12-23'])
    const seedOpening = entries.find((entry) => entry.sourceType === 'shift_opening' && entry.sourceId === seedShiftId)!
    const newOpening = entries.find((entry) => entry.sourceType === 'shift_opening' && entry.sourceId !== seedShiftId)!
    expect(seedOpening.entryDate).toBe('2026-12-22')
    expect(newOpening.entryDate).toBe('2026-12-23')
    expect(state.body.trialBalance.balanced).toBe(true)
    expect(state.body.reconciliation.reconciles).toBe(true)
    for (const check of Object.values(reconOf(state.body))) expect(check.reconciles, check.key).toBe(true)

    // Boundary: at as-of 22 Dec NONE of the 23 Dec documents or cash movements are included; the 22 Dec
    // shift opening + opening inventory are, and every control still reconciles at that earlier cut-off.
    // (The old UTC-date cash bucket would have pulled the expense/correction/variance into 22 Dec.)
    const boundary = await overview(h, owner, '2026-12-22')
    expect(boundary.body.trialBalance.entryCount).toBe(2)
    expect(boundary.body.reconciliation.reconciles).toBe(true)
    for (const check of Object.values(reconOf(boundary.body))) expect(check.reconciles, check.key).toBe(true)
    expect(reconOf(boundary.body).cash.differencePaise).toBe(0)
  })

  it('B4: the unmapped-expense gate counts only NOT-YET-JOURNALED expenses — removing a mapping after posting does not re-flag posted expenses, while a new unmapped expense blocks again', async () => {
    const h = setup()
    const { owner, accountant } = await sessions(h, ['owner', 'accountant'])
    expect((await postJournals(h, owner)).status).toBe(200)

    // Both categories are mapped when journaled: Window cleaning → 5100, Cleaning (default) → 5100.
    const oldUnknown = await createExpense(h, owner, { category: 'Window cleaning', amountPaise: 10000, paidTo: 'Window Works', note: 'B4 first window expense' })
    await createExpense(h, owner, { category: 'Cleaning', amountPaise: 5000, paidTo: 'Demo Vendor', note: 'B4 cleaning expense' })
    expect((await request(h.app).put('/api/accounting/mappings').set(authHeaders(accountant)).send({ category: 'Window cleaning', accountCode: '5100' })).status).toBe(200)
    const firstPost = await postJournals(h, owner)
    expect(firstPost.status, JSON.stringify(firstPost.body)).toBe(200)
    expect(firstPost.body.postedEntries).toBe(2)
    expect(firstPost.body.unmappedExpenses.count).toBe(0)

    let state = await overview(h, owner)
    expect(state.body.posting.unmappedExpenses).toMatchObject({ count: 0, totalPaise: 0, categories: [] })
    expect((await request(h.app).get('/api/accounting/export?format=json&asOf=2026-12-22').set(authHeaders(accountant))).status).toBe(200)
    const entriesAfterFirstPost = count(h, 'SELECT COUNT(*) AS c FROM journal_entries')

    // Remove the store override AFTER the expenses were posted. The posted journal is append-only and
    // must not be re-flagged as unmapped, must not block export and must not block period close.
    const reset = await request(h.app).delete('/api/accounting/mappings/Window%20cleaning').set(authHeaders(accountant))
    expect(reset.status, JSON.stringify(reset.body)).toBe(200)
    state = await overview(h, owner)
    expect(state.body.posting.unmappedExpenses, JSON.stringify(state.body.posting.unmappedExpenses)).toMatchObject({ count: 0, totalPaise: 0, categories: [] })
    // The reset mapping itself is visible: effective mappings no longer contain a store override for the category.
    expect(state.body.mappings.some((mapping: any) => mapping.categoryKey === 'window cleaning' && mapping.source === 'store')).toBe(false)
    const noopPost = await postJournals(h, owner)
    expect(noopPost.status, JSON.stringify(noopPost.body)).toBe(200)
    expect(noopPost.body.postedEntries).toBe(0)
    expect(noopPost.body.unmappedExpenses.count).toBe(0)
    expect(count(h, 'SELECT COUNT(*) AS c FROM journal_entries')).toBe(entriesAfterFirstPost)
    const exportAfterReset = await request(h.app).get('/api/accounting/export?format=json&asOf=2026-12-22').set(authHeaders(accountant))
    expect(exportAfterReset.status, JSON.stringify(exportAfterReset.body)).toBe(200)
    expect(exportAfterReset.body.trialBalance.balanced).toBe(true)
    expect(exportAfterReset.body.reconciliation.reconciles).toBe(true)
    expect(exportAfterReset.body.journals.length).toBe(entriesAfterFirstPost)
    const closeAfterReset = await request(h.app).post('/api/accounting/periods/2026-12/close').set(authHeaders(accountant)).send({})
    expect(closeAfterReset.status, JSON.stringify(closeAfterReset.body)).toBe(200)
    expect((await request(h.app).post('/api/accounting/periods/2026-12/reopen').set(authHeaders(owner)).send({})).status).toBe(200)

    // A NEW expense in the now-unmapped category is not yet journaled → it IS flagged, blocks export and close,
    // and is not posted as an incomplete/suspense entry.
    const newUnknown = await createExpense(h, owner, { category: 'Window cleaning', amountPaise: 2500, paidTo: 'Window Works', note: 'B4 second window expense' })
    state = await overview(h, owner)
    expect(state.body.posting.unmappedExpenses).toMatchObject({
      count: 1,
      totalPaise: 2500,
      categories: [expect.objectContaining({ category: 'Window cleaning', count: 1, totalPaise: 2500, expenseIds: [newUnknown.expense.id] })],
    })
    expect(state.body.posting.unmappedExpenses.categories[0].expenseIds).not.toContain(oldUnknown.expense.id)
    const blockedExport = await request(h.app).get('/api/accounting/export?format=json&asOf=2026-12-22').set(authHeaders(accountant))
    expect(blockedExport.status).toBe(409)
    expect(blockedExport.body.error.code).toBe('ACCOUNTING_EXPORT_BLOCKED')
    expect(blockedExport.body.error.details.unmappedExpenses).toMatchObject({ count: 1, totalPaise: 2500 })
    const blockedClose = await request(h.app).post('/api/accounting/periods/2026-12/close').set(authHeaders(accountant)).send({})
    expect(blockedClose.status).toBe(409)
    expect(blockedClose.body.error.code).toBe('PERIOD_NOT_READY')
    const stillNoopPost = await postJournals(h, owner)
    expect(stillNoopPost.status, JSON.stringify(stillNoopPost.body)).toBe(200)
    expect(stillNoopPost.body.postedEntries).toBe(0)
    expect(stillNoopPost.body.unmappedExpenses.count).toBe(1)
    expect(count(h, 'SELECT COUNT(*) AS c FROM journal_entries')).toBe(entriesAfterFirstPost)

    // Map the category again → post the new expense → unblocked and closed cleanly.
    expect((await request(h.app).put('/api/accounting/mappings').set(authHeaders(accountant)).send({ category: 'Window cleaning', accountCode: '5100' })).status).toBe(200)
    const finalPost = await postJournals(h, owner)
    expect(finalPost.status, JSON.stringify(finalPost.body)).toBe(200)
    expect(finalPost.body.postedEntries).toBe(1)
    expect(finalPost.body.postedBySourceType).toEqual({ expense: 1 })
    expect(finalPost.body.unmappedExpenses.count).toBe(0)
    state = await overview(h, owner)
    expect(state.body.posting.unmappedExpenses.count).toBe(0)
    expect(state.body.reconciliation.reconciles).toBe(true)
    const windowEntries = (state.body.journals.items as Array<Record<string, any>>).filter((entry) => entry.sourceType === 'expense' && entry.description.includes('Window cleaning'))
    expect(windowEntries).toHaveLength(2)
    expect(windowEntries.some((entry) => entry.lines.some((line: any) => line.accountCode === '5100' && line.debitPaise === 2500))).toBe(true)
    expect((await request(h.app).get('/api/accounting/export?format=json&asOf=2026-12-22').set(authHeaders(accountant))).status).toBe(200)
    expect((await request(h.app).post('/api/accounting/periods/2026-12/close').set(authHeaders(accountant)).send({})).status).toBe(200)

    // Audit still records the mapping lifecycle (updated → reset → updated); unmapped is a view, not an audit action.
    const audit = h.db.prepare("SELECT action, COUNT(*) AS c FROM audit_events WHERE action LIKE 'accounting.mapping.%' GROUP BY action").all() as Array<{ action: string; c: number }>
    const counts = Object.fromEntries(audit.map((row) => [row.action, Number(row.c)]))
    expect(counts['accounting.mapping.updated']).toBeGreaterThanOrEqual(2)
    expect(counts['accounting.mapping.reset']).toBeGreaterThanOrEqual(1)
  })

  it('B2: a closed-period FRONTIER locks earlier months too — Dec closed blocks a Nov payment with no partial writes, TB/export unchanged, reopen Nov refused, reopen Dec then Nov works', async () => {
    const h = setup()
    const ids = seedLookup(h.db)
    const { owner, accountant, cashier } = await sessions(h, ['owner', 'accountant', 'cashier'])

    // A November receipt (created before any close) and the 22 Dec opening balances are journaled normally.
    const novReceipt = await request(h.app)
      .post('/api/payments')
      .set(authHeaders(owner))
      .send({ partyType: 'customer', partyId: ids.customer1Id, amountPaise: 5000, mode: 'cash', reference: 'B2-NOV-1', idempotencyKey: 'b2-pay-nov-1', businessDate: '2026-11-15' })
    expect(novReceipt.status, JSON.stringify(novReceipt.body)).toBe(200)
    expect(novReceipt.body.payment.businessDate ?? novReceipt.body.payment.business_date).toBe('2026-11-15')
    const initialPost = await postJournals(h, owner, '2026-12-22')
    expect(initialPost.status, JSON.stringify(initialPost.body)).toBe(200)
    let state = await overview(h, owner, '2026-12-22')
    expect(state.body.reconciliation.reconciles).toBe(true)
    const novEntry = (state.body.journals.items as Array<Record<string, any>>).find((entry) => entry.sourceType === 'payment')!
    expect(novEntry.entryDate).toBe('2026-11-15')
    expect(state.body.trialBalance.entryCount).toBe(3)

    // Close December, then close the earlier November month while December is closed (allowed: all Nov sources journaled).
    expect((await request(h.app).post('/api/accounting/periods/2026-12/close').set(authHeaders(accountant)).send({})).status).toBe(200)
    const closeNov = await request(h.app).post('/api/accounting/periods/2026-11/close').set(authHeaders(accountant)).send({})
    expect(closeNov.status, JSON.stringify(closeNov.body)).toBe(200)

    const periodsBefore = await request(h.app).get('/api/accounting/periods').set(authHeaders(owner))
    expect(periodsBefore.status).toBe(200)
    expect(periodsBefore.body.closedThrough).toBe('2026-12')
    const decRowBefore = periodsBefore.body.periods.find((period: any) => period.period === '2026-12')
    const novRowBefore = periodsBefore.body.periods.find((period: any) => period.period === '2026-11')
    expect(decRowBefore).toMatchObject({ status: 'closed', locked: true, lockedByLaterClosedPeriod: false })
    expect(novRowBefore).toMatchObject({ status: 'closed', locked: true, lockedByLaterClosedPeriod: true })

    const tbBefore = await request(h.app).get('/api/accounting/trial-balance?asOf=2026-12-22').set(authHeaders(accountant))
    expect(tbBefore.status).toBe(200)
    const exportBefore = await request(h.app).get('/api/accounting/export?format=json&asOf=2026-12-22').set(authHeaders(accountant))
    expect(exportBefore.status, JSON.stringify(exportBefore.body)).toBe(200)
    expect(exportBefore.body.journals.length).toBe(3)
    expect(exportBefore.body.scope).toMatchObject({ closedThrough: '2026-12', periodLocked: true, periodStatus: 'closed' })

    // A late November payment: creation is allowed (source document stays authoritative) but posting is refused
    // by the Dec frontier even though November is not the closed period itself. No journal is partially written.
    const lateNov = await request(h.app)
      .post('/api/payments')
      .set(authHeaders(owner))
      .send({ partyType: 'customer', partyId: ids.customer1Id, amountPaise: 7000, mode: 'cash', reference: 'B2-LATE-NOV', idempotencyKey: 'b2-pay-late-nov', businessDate: '2026-11-20' })
    expect(lateNov.status, JSON.stringify(lateNov.body)).toBe(200)
    const blockedPost = await postJournals(h, owner, '2026-12-22')
    expect(blockedPost.status).toBe(409)
    expect(blockedPost.body.error.code).toBe('PERIOD_CLOSED')
    expect(blockedPost.body.error.details).toMatchObject({ frontier: '2026-12', closedThrough: '2026-12' })
    expect(blockedPost.body.error.details.periods).toEqual(expect.arrayContaining(['2026-11', '2026-12']))
    expect(blockedPost.body.error.details.blockedSources).toEqual(expect.arrayContaining([expect.objectContaining({ sourceType: 'payment', period: '2026-11' })]))
    expect(blockedPost.body.error.details.guidance).toContain('2026-12')
    expect(count(h, 'SELECT COUNT(*) AS c FROM journal_entries')).toBe(3)

    // Trial balance is byte-for-byte the same (entry count, totals, rows) and the export gate now correctly reports
    // the unposted Nov source instead of exporting an incomplete book.
    const tbAfter = await request(h.app).get('/api/accounting/trial-balance?asOf=2026-12-22').set(authHeaders(accountant))
    expect(tbAfter.status).toBe(200)
    expect(tbAfter.body.entryCount).toBe(tbBefore.body.entryCount)
    expect(tbAfter.body.totals).toEqual(tbBefore.body.totals)
    expect(tbAfter.body.rows).toEqual(tbBefore.body.rows)
    expect(tbAfter.body.periodLocked).toBe(true)
    expect(tbAfter.body.closedThrough).toBe('2026-12')
    const exportAfter = await request(h.app).get('/api/accounting/export?format=json&asOf=2026-12-22').set(authHeaders(accountant))
    expect(exportAfter.status).toBe(409)
    expect(exportAfter.body.error.code).toBe('ACCOUNTING_EXPORT_BLOCKED')
    expect(exportAfter.body.error.details.unpostedSources.count).toBe(1)
    expect(exportAfter.body.error.details.unpostedSources.bySourceType).toMatchObject({ payment: 1 })

    // Implicit lock: October has no accounting_periods row, yet it is locked by the Dec frontier.
    const october = await overview(h, owner, '2026-10-31')
    expect(october.status).toBe(200)
    expect(october.body.periodStatus).toBe('open') // no explicit row
    expect(october.body.periodLocked).toBe(true)
    expect(october.body.closedThrough).toBe('2026-12')

    // Reopen earlier month while a later period is closed → REOPEN_LATER_CLOSED_FIRST (owner is allowed to reopen,
    // but must reopen the later period first). Cashier still gets 403 for any reopen.
    const reopenNovBlocked = await request(h.app).post('/api/accounting/periods/2026-11/reopen').set(authHeaders(owner)).send({})
    expect(reopenNovBlocked.status).toBe(409)
    expect(reopenNovBlocked.body.error.code).toBe('REOPEN_LATER_CLOSED_FIRST')
    expect(reopenNovBlocked.body.error.details).toMatchObject({ period: '2026-11', laterClosedPeriods: ['2026-12'], latestClosedPeriod: '2026-12' })
    expect((await request(h.app).post('/api/accounting/periods/2026-12/reopen').set(authHeaders(cashier)).send({})).status).toBe(403)
    expect((await request(h.app).post('/api/accounting/periods/2026-11/reopen').set(authHeaders(accountant)).send({})).status).toBe(403)

    // Reopen the later (Dec) period, then Nov: both succeed and the frontier drops to null.
    const reopenDec = await request(h.app).post('/api/accounting/periods/2026-12/reopen').set(authHeaders(owner)).send({})
    expect(reopenDec.status, JSON.stringify(reopenDec.body)).toBe(200)
    const reopenNov = await request(h.app).post('/api/accounting/periods/2026-11/reopen').set(authHeaders(owner)).send({})
    expect(reopenNov.status, JSON.stringify(reopenNov.body)).toBe(200)
    expect(reopenNov.body).toMatchObject({ period: '2026-11', status: 'open', alreadyOpen: false })
    expect((await request(h.app).get('/api/accounting/periods').set(authHeaders(owner))).body.closedThrough).toBeNull()
    expect((await overview(h, owner, '2026-10-31')).body.periodLocked).toBe(false)

    // Now the late November payment journals normally (dated 20 Nov), the books reconcile and export is complete.
    const latePost = await postJournals(h, owner, '2026-12-22')
    expect(latePost.status, JSON.stringify(latePost.body)).toBe(200)
    expect(latePost.body.postedBySourceType).toEqual({ payment: 1 })
    state = await overview(h, owner, '2026-12-22')
    const lateEntry = (state.body.journals.items as Array<Record<string, any>>).find((entry) => entry.sourceType === 'payment' && entry.sourceRef === 'B2-LATE-NOV')!
    expect(lateEntry.entryDate).toBe('2026-11-20')
    expect(lateEntry.period).toBe('2026-11')
    expect(state.body.trialBalance.entryCount).toBe(4)
    expect(state.body.trialBalance.balanced).toBe(true)
    expect(state.body.reconciliation.reconciles).toBe(true)
    const exportFinal = await request(h.app).get('/api/accounting/export?format=json&asOf=2026-12-22').set(authHeaders(accountant))
    expect(exportFinal.status, JSON.stringify(exportFinal.body)).toBe(200)
    expect(exportFinal.body.journals.length).toBe(4)
    expect(exportFinal.body.scope).toMatchObject({ closedThrough: null, periodLocked: false, periodStatus: 'open' })

    // A linked reversal (sale + void) dated inside the re-closed period is blocked by the period rule (409
    // PERIOD_CLOSED, both pending drafts reported) — never by an FK ordering failure; no partial writes.
    const reclose = await request(h.app).post('/api/accounting/periods/2026-12/close').set(authHeaders(accountant)).send({})
    expect(reclose.status, JSON.stringify(reclose.body)).toBe(200)
    const saleE = await createSale(h, owner, { roundOff: true, tender: (total) => [{ mode: 'cash', amountPaise: total, tenderedPaise: total }] })
    await voidSale(h, owner, saleE.saleId, 'Void attempted in a closed period')
    const blockedReversal = await postJournals(h, owner, '2026-12-22')
    expect(blockedReversal.status).toBe(409)
    expect(blockedReversal.body.error.code).toBe('PERIOD_CLOSED')
    expect(blockedReversal.body.error.details.frontier).toBe('2026-12')
    expect(blockedReversal.body.error.details.blockedSources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sourceType: 'sale', period: '2026-12' }),
        expect.objectContaining({ sourceType: 'sale_void', period: '2026-12' }),
      ]),
    )
    expect(count(h, 'SELECT COUNT(*) AS c FROM journal_entries')).toBe(4)
  })

  it('B3 opposite skew: UTC is already 23 Dec (00:15Z) while the store business date is still 22 Dec — cash sale, refund, receipt and void stay on 22 Dec for both GL and cash, reconcile, and period close is not blocked', async () => {
    const h = setup()
    const ids = seedLookup(h.db)
    const { owner, accountant } = await sessions(h, ['owner', 'accountant'])

    // Store business date remains 2026-12-22; UTC has just rolled to 2026-12-23T00:15Z.
    h.setNow(new Date('2026-12-23T00:15:00.000Z'))
    await relogin(h, owner)
    await relogin(h, accountant)

    const saleA = await createSale(h, owner, { roundOff: true, tender: (total) => [{ mode: 'cash', amountPaise: total, tenderedPaise: total }] })
    const returnA = await createReturn(h, owner, saleA, { qtyBase: 10, refundMode: 'cash', reason: 'Same business day cash refund' })
    const receipt = await request(h.app)
      .post('/api/payments')
      .set(authHeaders(owner))
      .send({ partyType: 'customer', partyId: ids.customer1Id, amountPaise: 5000, mode: 'cash', reference: 'B3-OPP-RCPT', idempotencyKey: 'b3-opp-rcpt' })
    expect(receipt.status, JSON.stringify(receipt.body)).toBe(200)
    const saleB = await createSale(h, owner, { roundOff: true, tender: (total) => [{ mode: 'cash', amountPaise: total, tenderedPaise: total }] })
    await voidSale(h, owner, saleB.saleId, 'Same business day void after UTC midnight')

    // Persisted event dates are the store business date 22 Dec, not UTC 23 Dec.
    expect((h.db.prepare('SELECT business_date FROM sale_voids WHERE sale_id = ?').get(saleB.saleId) as { business_date: string }).business_date).toBe('2026-12-22')
    expect((h.db.prepare('SELECT business_date FROM sale_returns WHERE id = ?').get(returnA.return.id) as { business_date: string }).business_date).toBe('2026-12-22')
    expect((h.db.prepare("SELECT business_date FROM cash_movements WHERE type = 'cash_sale' ORDER BY rowid ASC LIMIT 1").get() as { business_date: string }).business_date).toBe('2026-12-22')
    expect((h.db.prepare("SELECT business_date FROM cash_movements WHERE type = 'receipt' ORDER BY rowid DESC LIMIT 1").get() as { business_date: string }).business_date).toBe('2026-12-22')

    const posted = await postJournals(h, owner, '2026-12-22')
    expect(posted.status, JSON.stringify(posted.body)).toBe(200)
    expect(posted.body.postedBySourceType).toMatchObject({ shift_opening: 1, opening_inventory: 1, sale: 2, sale_return: 1, sale_void: 1, payment: 1 })
    const state = await overview(h, owner, '2026-12-22')
    const entries = state.body.journals.items as Array<Record<string, any>>
    for (const entry of entries) {
      if (entry.sourceType === 'shift_opening' || entry.sourceType === 'opening_inventory') continue
      expect(entry.entryDate, `${entry.sourceType} ${entry.entryNo}`).toBe('2026-12-22')
    }
    expect(state.body.trialBalance.entryCount).toBe(7)
    expect(state.body.trialBalance.balanced).toBe(true)
    expect(state.body.reconciliation.reconciles).toBe(true)
    for (const check of Object.values(reconOf(state.body))) expect(check.reconciles, check.key).toBe(true)

    // Period close for December is not falsely blocked by a UTC-23-Dec cash cut-off.
    const closed = await request(h.app).post('/api/accounting/periods/2026-12/close').set(authHeaders(accountant)).send({})
    expect(closed.status, JSON.stringify(closed.body)).toBe(200)
    const closedState = await overview(h, owner, '2026-12-22')
    expect(closedState.body.periodStatus).toBe('closed')
    expect(closedState.body.periodLocked).toBe(true)
    expect(closedState.body.closedThrough).toBe('2026-12')
  })


  it('B5: the seeded shift uses the declared store business date (2026-12-22), not the UTC seeding date, so opening cash is journaled and the period closes even when the seed runs after UTC midnight', async () => {
    // 00:15Z on 23 Dec = 05:45 IST; a naive now.toISOString().slice(0,10) would give the shift 23 Dec
    // while the store business date is fixed 2026-12-22 (store closing "today" is still 22 Dec).
    const h = setupAt(new Date('2026-12-23T00:15:00.000Z'))
    const ids = seedLookup(h.db)
    const { owner, accountant } = await sessions(h, ['owner', 'accountant'])
    const store = h.db.prepare('SELECT business_date FROM stores WHERE id = ?').get(ids.storeId) as { business_date: string }
    expect(store.business_date).toBe('2026-12-22')
    const seededShift = h.db.prepare("SELECT id, opened_at, opening_cash_paise, business_date, closed_business_date FROM shifts WHERE store_id = ? ORDER BY opened_at ASC LIMIT 1").get(ids.storeId) as { id: string; opened_at: string; opening_cash_paise: number; business_date: string; closed_business_date: string | null }
    expect(seededShift.opening_cash_paise).toBe(200000)
    expect(seededShift.opened_at.slice(0, 10)).toBe('2026-12-23') // real clock still tells the truth
    expect(seededShift.business_date).toBe('2026-12-22') // ...but the accounting business date is the declared store day

    // Posting as-of the store business date must include the ₹2,000 shift opening (not omit it as a 23 Dec entry).
    const posted = await postJournals(h, owner, '2026-12-22')
    expect(posted.status, JSON.stringify(posted.body)).toBe(200)
    expect(posted.body.postedBySourceType).toEqual({ shift_opening: 1, opening_inventory: 1 })
    expect(posted.body.postedEntries).toBe(2)
    const state = await overview(h, owner, '2026-12-22')
    const entries = state.body.journals.items as Array<Record<string, any>>
    const openingEntry = entries.find((entry) => entry.sourceType === 'shift_opening')!
    expect(openingEntry.sourceId).toBe(seededShift.id)
    expect(openingEntry.entryDate).toBe('2026-12-22')
    expect(openingEntry.lines.find((line: any) => line.accountCode === '1000').debitPaise).toBe(200000)
    expect(reconOf(state.body).cash.reconciles).toBe(true)
    expect(reconOf(state.body).cash.glPaise).toBe(200000)
    expect(reconOf(state.body).cash.sourcePaise).toBe(200000)
    expect(state.body.reconciliation.reconciles).toBe(true)
    expect(state.body.trialBalance.entryCount).toBe(2)

    // The December period can close cleanly (before the fix the shift_opening entry could never be posted
    // on 22 Dec and close returned 409 PERIOD_NOT_READY with an unposted 23 Dec source).
    const closed = await request(h.app).post('/api/accounting/periods/2026-12/close').set(authHeaders(accountant)).send({})
    expect(closed.status, JSON.stringify(closed.body)).toBe(200)
    expect(closed.body).toMatchObject({ period: '2026-12', status: 'closed' })
  })

})

