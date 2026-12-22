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

async function overview(h: TestHarness, session: Session, asOf = BUSINESS_DATE) {
  return request(h.app).get(`/api/accounting/overview?asOf=${asOf}`).set(authHeaders(session))
}

async function postJournals(h: TestHarness, session: Session, asOf = BUSINESS_DATE) {
  return request(h.app).post('/api/accounting/post').set(authHeaders(session)).send({ asOf })
}

async function createPurchase(
  h: TestHarness,
  owner: Session,
  opts: { invoiceNo: string; supplierCode?: string; taxRateBp?: number; qtyUnits?: number; ptrPaise?: number; paymentMode?: 'credit' | 'cash'; batchNo?: string; productSku?: string },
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
      invoiceDate: BUSINESS_DATE,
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
})

