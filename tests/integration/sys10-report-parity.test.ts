/**
 * SYS-10 (#80) memory-optimisation regression tests.
 *
 * The dashboard expiry buckets are now computed by one SQL aggregate (instead of loading ~50k lot rows into JS),
 * and tax/profit reports stream SQL rows into their output/aggregates instead of retaining full raw arrays.
 * These tests pin output parity against independent per-row / SQL computations so a future refactor cannot
 * silently change counts, exact quantities/paise or report totals.
 */
import { afterEach, describe, expect, it } from 'vitest'
import request from 'supertest'
import { DEMO, authHeaders, login, makeHarness } from '../helpers/app'
import { addDays, daysBetween } from '../../src/shared/dates'

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

function harness() {
  const h = makeHarness()
  cleanups.push(h.close)
  return h
}

const roundHalfUpMicros = (costMicros: number, qty: number): bigint => (BigInt(Math.max(0, costMicros)) * BigInt(qty) + 500000n) / 1000000n

describe('SYS-10 report memory-optimisation parity', () => {
  it('SQL dashboard expiry buckets match independent per-lot JS bucketing exactly (lots, base qty, half-up paise)', async () => {
    const h = harness()
    const owner = await login(h.app, 'owner', 'Owner#2026')
    const store = h.db.prepare('SELECT id, business_date FROM stores LIMIT 1').get() as { id: string; business_date: string }
    const date = store.business_date
    const suppliers = h.db.prepare('SELECT id FROM suppliers ORDER BY code LIMIT 2').all() as Array<{ id: string }>
    expect(suppliers.length).toBeGreaterThanOrEqual(2)
    // Verified supplier with a 10-day return window; second supplier stays unverified.
    h.db.prepare('UPDATE suppliers SET return_terms_verified = 1, return_window_days = 10 WHERE id = ?').run(suppliers[0].id)
    h.db.prepare('UPDATE suppliers SET return_terms_verified = 0, return_window_days = 0 WHERE id = ?').run(suppliers[1].id)
    const lots = h.db.prepare('SELECT id FROM lots ORDER BY id').all() as Array<{ id: string }>
    expect(lots.length).toBeGreaterThanOrEqual(6)
    const expiries = [
      addDays(date, -2), // expired
      date, // expires on the dashboard date: within 30/60/90, return window already closed
      addDays(date, 5), // within 30 + returnable (10-day window)
      addDays(date, 20), // within 30 + returnable
      addDays(date, 45), // within 60 + returnable / unverified mix
      addDays(date, 80), // within 90
      addDays(date, 120), // not expiring within 90 (only saleable/return buckets)
    ]
    for (let i = 0; i < lots.length; i++) {
      h.db.prepare('UPDATE lots SET expiry_date = ?, supplier_id = ? WHERE id = ?').run(expiries[i % expiries.length], i % 2 === 0 ? suppliers[0].id : suppliers[1].id, lots[i].id)
    }
    // Independent per-lot implementation (same rules as the pre-optimisation JS loop): raw lot rows + JS buckets.
    const raw = h.db.prepare(
      `SELECT l.id AS id, l.expiry_date AS expiry_date, l.landed_cost_micros AS cost_micros,
              COALESCE(sup.return_window_days, 0) AS rw, COALESCE(sup.return_terms_verified, 0) AS rv,
              COALESCE(SUM(CASE WHEN m.state = 'saleable' AND m.business_date <= ? THEN m.qty_delta ELSE 0 END), 0) AS saleable
       FROM lots l LEFT JOIN suppliers sup ON sup.id = l.supplier_id AND sup.store_id = l.store_id
       LEFT JOIN stock_movements m ON m.lot_id = l.id
       WHERE l.store_id = ? GROUP BY l.id HAVING saleable > 0`,
    ).all(date, store.id) as Array<{ id: string; expiry_date: string; cost_micros: number; rw: number; rv: number; saleable: number }>
    type Bucket = { lots: number; qtyBase: number; valuePaise: number }
    const empty = (): Bucket => ({ lots: 0, qtyBase: 0, valuePaise: 0 })
    const expected: Record<string, Bucket> = { expired: empty(), expiringWithin30: empty(), expiringWithin60: empty(), expiringWithin90: empty(), returnable: empty(), returnWindowClosed: empty(), termsUnverified: empty(), saleableLots: empty() }
    for (const r of raw) {
      const qty = Number(r.saleable)
      const value = roundHalfUpMicros(Number(r.cost_micros), qty)
      const add = (key: string): void => { expected[key].lots += 1; expected[key].qtyBase += qty; expected[key].valuePaise += Number(value) }
      add('saleableLots')
      if (r.expiry_date < date) { add('expired'); continue }
      const days = daysBetween(date, r.expiry_date)
      if (days <= 30) add('expiringWithin30')
      if (days <= 60) add('expiringWithin60')
      if (days <= 90) add('expiringWithin90')
      if (Number(r.rv) === 1) {
        if (addDays(r.expiry_date, -Number(r.rw)) >= date) add('returnable')
        else add('returnWindowClosed')
      } else add('termsUnverified')
    }
    expect(expected.expired.lots).toBeGreaterThan(0)
    expect(expected.returnable.lots).toBeGreaterThan(0)
    expect(expected.returnWindowClosed.lots).toBeGreaterThan(0)
    expect(expected.termsUnverified.lots).toBeGreaterThan(0)

    const res = await request(h.app).get(`/api/reports/dashboard?date=${date}`).set(authHeaders(owner))
    expect(res.status).toBe(200)
    const actual = res.body.expiryActions as Record<string, Bucket>
    for (const key of Object.keys(expected)) {
      expect({ key, ...actual[key] }, `bucket ${key}`).toEqual({ key, ...expected[key] })
    }
    // Every non-expired lot gets exactly one return-term bucket (returnable | window closed | terms unverified);
    // the expiring 30/60/90 buckets overlap by design, so the non-overlapping partition is expired + return-term bucket.
    expect(actual.returnable.lots + actual.returnWindowClosed.lots + actual.termsUnverified.lots).toBe(actual.saleableLots.lots - actual.expired.lots)
    expect(actual.saleableLots.qtyBase).toBe(actual.expired.qtyBase + actual.returnable.qtyBase + actual.returnWindowClosed.qtyBase + actual.termsUnverified.qtyBase)
    expect(actual.saleableLots.valuePaise).toBe(actual.expired.valuePaise + actual.returnable.valuePaise + actual.returnWindowClosed.valuePaise + actual.termsUnverified.valuePaise)
  })

  it('streamed tax/profit JSON preserves row counts, exact aggregate totals and per-invoice/product/lot roll-ups', async () => {
    const h = harness()
    const owner = await login(h.app, 'owner', 'Owner#2026')
    const cashier = await login(h.app, 'cashier', 'Cashier#2026')
    const store = h.db.prepare('SELECT id, business_date FROM stores LIMIT 1').get() as { id: string; business_date: string }
    const date = store.business_date
    const product = h.db.prepare("SELECT id FROM products WHERE sku_code = 'DEMO-PARA-500'").get() as { id: string }
    const customer = h.db.prepare('SELECT id FROM customers ORDER BY created_at, id LIMIT 1').get() as { id: string }
    const sell = async (key: string, customerId?: string): Promise<void> => {
      const quote = await request(h.app).post('/api/sales/quote').set(authHeaders(cashier)).send({ customerId, items: [{ productId: product.id, unitCode: 'pack', qtyUnits: 1 }] })
      expect(quote.status).toBe(200)
      const total = quote.body.totals.totalPaise
      const sale = await request(h.app).post('/api/sales').set(authHeaders(cashier)).send({
        idempotencyKey: `sys10-parity-${key}`,
        ...(customerId ? { customerId } : {}),
        items: [{ productId: product.id, unitCode: 'pack', qtyUnits: 1 }],
        tenders: [{ mode: customerId ? 'credit' : 'cash', amountPaise: total, ...(customerId ? {} : { tenderedPaise: total }) }],
      })
      expect(sale.status, JSON.stringify(sale.body)).toBe(200)
    }
    await sell('cash')
    await sell('credit', customer.id)

    const taxRes = await request(h.app).get(`/api/reports/tax?from=${date}&to=${date}&format=json`).set(authHeaders(owner))
    expect(taxRes.status).toBe(200)
    const tax = taxRes.body
    const rawSaleLine = h.db.prepare(
      `SELECT COUNT(*) AS c, COALESCE(SUM(sl.taxable_paise),0) AS taxable, COALESCE(SUM(sl.cgst_paise),0) AS cgst,
              COALESCE(SUM(sl.sgst_paise),0) AS sgst, COALESCE(SUM(sl.igst_paise),0) AS igst, COALESCE(SUM(sl.line_total_paise),0) AS total
       FROM sale_lines sl JOIN sales s ON s.id = sl.sale_id WHERE s.store_id = ? AND s.status = 'posted' AND s.business_date = ?`,
    ).get(store.id, date) as { c: number; taxable: number; cgst: number; sgst: number; igst: number; total: number }
    const taxSales = tax.registers.sales.rows as Array<Record<string, number>>
    expect(taxSales).toHaveLength(rawSaleLine.c)
    expect(taxSales.reduce((sum, r) => sum + Number(r.taxablePaise), 0)).toBe(rawSaleLine.taxable)
    expect(taxSales.reduce((sum, r) => sum + Number(r.cgstPaise) + Number(r.sgstPaise) + Number(r.igstPaise), 0)).toBe(rawSaleLine.cgst + rawSaleLine.sgst + rawSaleLine.igst)
    expect(taxSales.reduce((sum, r) => sum + Number(r.totalPaise), 0)).toBe(rawSaleLine.total)
    expect(tax.registers.sales.totals.rows).toBe(rawSaleLine.c)
    expect(tax.reconciliation.reconciles).toBe(true)
    expect(tax.registers.purchases.rows).toHaveLength(0)
    expect(tax.registers.returns.rows).toHaveLength(0)

    const profitRes = await request(h.app).get(`/api/reports/profit?from=${date}&to=${date}&format=json`).set(authHeaders(owner))
    expect(profitRes.status).toBe(200)
    const profit = profitRes.body
    const sold = h.db.prepare(
      `SELECT COUNT(*) AS c, COALESCE(SUM(sl.taxable_paise),0) AS taxable, COALESCE(SUM(sl.cogs_paise),0) AS cogs, COALESCE(SUM(sl.qty_base),0) AS qty
       FROM sale_lines sl JOIN sales s ON s.id = sl.sale_id WHERE s.store_id = ? AND s.status = 'posted' AND s.business_date = ?`,
    ).get(store.id, date) as { c: number; taxable: number; cogs: number; qty: number }
    const distinctInvoices = (h.db.prepare(
      `SELECT COUNT(DISTINCT s.id) AS c FROM sales s JOIN sale_lines sl ON sl.sale_id = s.id WHERE s.store_id = ? AND s.status = 'posted' AND s.business_date = ?`,
    ).get(store.id, date) as { c: number }).c
    const distinctProducts = (h.db.prepare(
      `SELECT COUNT(DISTINCT sl.product_id) AS c FROM sale_lines sl JOIN sales s ON s.id = sl.sale_id WHERE s.store_id = ? AND s.status = 'posted' AND s.business_date = ?`,
    ).get(store.id, date) as { c: number }).c
    const distinctLots = (h.db.prepare(
      `SELECT COUNT(DISTINCT sll.lot_id) AS c FROM sale_line_lots sll JOIN sales s ON s.id = sll.sale_id WHERE s.store_id = ? AND s.status = 'posted' AND s.business_date = ?`,
    ).get(store.id, date) as { c: number }).c
    const byProduct = profit.byProduct as Array<Record<string, number>>
    const byInvoice = profit.byInvoice as Array<Record<string, number>>
    const byLot = profit.byLot as Array<Record<string, number>>
    const bySupplier = profit.bySupplier as Array<Record<string, number>>
    expect(profit.sales.lineCount).toBe(sold.c)
    expect(profit.sales.taxablePaise).toBe(sold.taxable)
    expect(profit.revenueExTaxPaise).toBe(sold.taxable)
    expect(profit.cogsPaise).toBe(sold.cogs)
    expect(profit.grossProfitPaise).toBe(sold.taxable - sold.cogs)
    expect(byProduct).toHaveLength(distinctProducts)
    expect(byProduct.reduce((sum, r) => sum + Number(r.revenuePaise), 0)).toBe(sold.taxable)
    expect(byProduct.reduce((sum, r) => sum + Number(r.cogsPaise), 0)).toBe(sold.cogs)
    expect(byProduct.reduce((sum, r) => sum + Number(r.qtySoldBase), 0)).toBe(sold.qty)
    expect(byInvoice).toHaveLength(distinctInvoices)
    expect(byInvoice.reduce((sum, r) => sum + Number(r.revenuePaise), 0)).toBe(sold.taxable)
    expect(byInvoice.reduce((sum, r) => sum + Number(r.cogsPaise), 0)).toBe(sold.cogs)
    expect(byInvoice.reduce((sum, r) => sum + Number(r.qtyNetBase), 0)).toBe(sold.qty)
    expect(byLot).toHaveLength(distinctLots)
    expect(byLot.reduce((sum, r) => sum + Number(r.revenuePaise), 0)).toBe(sold.taxable)
    expect(byLot.reduce((sum, r) => sum + Number(r.cogsPaise), 0)).toBe(sold.cogs)
    expect(bySupplier.reduce((sum, r) => sum + Number(r.revenuePaise), 0)).toBe(sold.taxable)
    expect(bySupplier.reduce((sum, r) => sum + Number(r.cogsPaise), 0)).toBe(sold.cogs)
    expect(byInvoice.every((r) => Number(r.revenuePaise) === Number(r.cogsPaise) + Number(r.grossProfitPaise))).toBe(true)
    expect(byLot.every((r) => Number(r.revenuePaise) === Number(r.cogsPaise) + Number(r.grossProfitPaise))).toBe(true)
    expect(profit.missingCost.lineCount).toBe(0)
    expect(profit.missingCostFlag).toBe(false)
  })
})
