import { afterEach, describe, expect, it } from 'vitest'
import { authHeaders, DEMO, login, makeHarness } from '../helpers/app'
import { appendStockMovement, createLot, listEligibleLots, lotBalances, moveStockState, planSaleAllocations, saleableBalance, stockStateBalance } from '../../src/server/services/inventory-core'

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

async function harness() {
  const h = makeHarness()
  cleanups.push(h.close)
  const owner = await login(h.app, ...DEMO.owner)
  return { h, owner, storeId: owner.body.user.storeId as string }
}

function productId(h: ReturnType<typeof makeHarness>, sku: string): string {
  return (h.db.prepare('SELECT id FROM products WHERE sku_code = ?').get(sku) as { id: string }).id
}

describe('INV-01/INV-02 append-only batch ledger', () => {
  it('keeps two batches/cost layers independent and derives balances from movements', async () => {
    const { h } = await harness()
    const p = productId(h, 'DEMO-PARA-500')
    const lots = h.db.prepare('SELECT id, batch_no, mrp_paise, expiry_date FROM lots WHERE product_id = ? ORDER BY expiry_date').all(p) as Array<{ id: string; batch_no: string; mrp_paise: number; expiry_date: string }>
    expect(lots).toHaveLength(2)
    expect(lots[0].batch_no).toBe('DP500-A')
    expect(lots[0].mrp_paise).toBe(3000)
    expect(lots[1].mrp_paise).toBe(3200)
    expect(lotBalances(h.db, lots[0].id).saleable).toBe(120)
    expect(lotBalances(h.db, lots[1].id).saleable).toBe(100)
    expect(saleableBalance(h.db, lots[0].id)).toBe(120)
    // Historical ledger rows cannot be changed or deleted.
    expect(() => h.db.prepare('UPDATE stock_movements SET qty_delta = 1 WHERE lot_id = ?').run(lots[0].id)).toThrow(/append-only/)
    expect(() => h.db.prepare('DELETE FROM stock_movements WHERE lot_id = ?').run(lots[0].id)).toThrow(/append-only/)
  })

  it('keeps the same batch code across receipts as separate cost layers', async () => {
    const { h } = await harness()
    const p = productId(h, 'DEMO-PARA-650')
    const lot = createLot(h.db, {
      storeId: (h.db.prepare('SELECT store_id FROM products WHERE id = ?').get(p) as { store_id: string }).store_id,
      productId: p, batchNo: 'DP650-A', expiryDate: '2027-08-31', mrpPaise: 3800, packSizeBase: 10,
      landedCostMicros: 2_200_000, receivedBaseQty: 20, createdBy: 'test', now: h.now(),
    })
    expect(lot.batch_no).toBe('DP650-A')
    const rows = h.db.prepare('SELECT id, landed_cost_micros FROM lots WHERE product_id = ? AND batch_no = ?').all(p, 'DP650-A') as Array<{ id: string; landed_cost_micros: number }>
    expect(rows).toHaveLength(2)
    expect(new Set(rows.map((r) => r.landed_cost_micros))).toEqual(new Set([2_100_000, 2_200_000]))
  })
})

describe('INV-03 FEFO and allocation gating', () => {
  it('suggests FEFO lots, splits across lots and honours explicit picks', async () => {
    const { h } = await harness()
    const p = productId(h, 'DEMO-PARA-500')
    const eligible = listEligibleLots(h.db, (h.db.prepare('SELECT store_id FROM products WHERE id = ?').get(p) as { store_id: string }).store_id, p, '2026-12-22')
    expect(eligible.map((l) => l.batch_no)).toEqual(['DP500-A', 'DP500-B'])
    const plan = planSaleAllocations(h.db, { storeId: eligible[0].store_id, productId: p, qtyBase: 125, businessDate: '2026-12-22' })
    expect(plan.map((x) => [x.lot.batch_no, x.qtyBase])).toEqual([['DP500-A', 120], ['DP500-B', 5]])
    const explicit = planSaleAllocations(h.db, { storeId: eligible[0].store_id, productId: p, qtyBase: 7, businessDate: '2026-12-22', explicit: [{ lotId: eligible[1].id, qtyBase: 7 }] })
    expect(explicit).toHaveLength(1)
    expect(explicit[0].lot.id).toBe(eligible[1].id)
    expect(() => planSaleAllocations(h.db, { storeId: eligible[0].store_id, productId: p, qtyBase: 5, businessDate: '2026-12-22', explicit: [{ lotId: eligible[0].id, qtyBase: 3 }] })).toThrow(/add up/)
  })

  it('blocks expired lots, blocked states and overselling with a precise conflict', async () => {
    const { h } = await harness()
    const p = productId(h, 'DEMO-PARA-500')
    const storeId = (h.db.prepare('SELECT store_id FROM products WHERE id = ?').get(p) as { store_id: string }).store_id
    const lots = h.db.prepare('SELECT id FROM lots WHERE product_id = ? ORDER BY expiry_date').all(p) as Array<{ id: string }>
    // Move 10 units to quarantine: they vanish from eligible stock but total units reconcile.
    moveStockState(h.db, { storeId, lotId: lots[0].id, productId: p, qtyBase: 10, from: 'saleable', to: 'quarantined', type: 'quarantine', sourceType: 'test', businessDate: '2026-12-22', now: h.now() })
    expect(saleableBalance(h.db, lots[0].id)).toBe(110)
    expect(stockStateBalance(h.db, lots[0].id, 'quarantined')).toBe(10)
    expect(() => planSaleAllocations(h.db, { storeId, productId: p, qtyBase: 111, businessDate: '2026-12-22', explicit: [{ lotId: lots[0].id, qtyBase: 111 }] })).toThrow(/available/)
    // A future business date sees the lot as expired.
    const before = planSaleAllocations(h.db, { storeId, productId: p, qtyBase: 1, businessDate: '2027-02-28', explicit: [{ lotId: lots[0].id, qtyBase: 1 }] })
    expect(before[0].lot.id).toBe(lots[0].id)
    expect(() => planSaleAllocations(h.db, { storeId, productId: p, qtyBase: 1, businessDate: '2027-03-01', explicit: [{ lotId: lots[0].id, qtyBase: 1 }] })).toThrow(/expired/)
    // Zero/negative quantities are rejected.
    expect(() => planSaleAllocations(h.db, { storeId, productId: p, qtyBase: 0, businessDate: '2026-12-22' })).toThrow()
    expect(() => appendStockMovement(h.db, { storeId, lotId: lots[0].id, productId: p, type: 'sale', state: 'saleable', qtyDelta: 0, sourceType: 'test', businessDate: '2026-12-22', now: h.now() })).toThrow()
  })

  it('blocks a recalled batch while leaving another batch sellable', async () => {
    const { h, owner } = await harness()
    const p = productId(h, 'DEMO-PARA-500')
    const storeId = owner.body.user.storeId as string
    const lots = h.db.prepare('SELECT id, batch_no FROM lots WHERE product_id = ? ORDER BY expiry_date').all(p) as Array<{ id: string; batch_no: string }>
    h.db.prepare("INSERT INTO recalls(id, store_id, product_id, batch_no, reason, recalled_at, recalled_by, status, created_at) VALUES (?, ?, ?, ?, 'test recall', ?, ?, 'active', ?)").run('recall-test', storeId, p, lots[0].batch_no, h.now().toISOString(), owner.body.user.id, h.now().toISOString())
    expect(() => planSaleAllocations(h.db, { storeId, productId: p, qtyBase: 1, businessDate: '2026-12-22', explicit: [{ lotId: lots[0].id, qtyBase: 1 }] })).toThrow(/recalled/i)
    const plan = planSaleAllocations(h.db, { storeId, productId: p, qtyBase: 1, businessDate: '2026-12-22', explicit: [{ lotId: lots[1].id, qtyBase: 1 }] })
    expect(plan[0].lot.id).toBe(lots[1].id)
  })
})

describe('MD-03 pack integrity', () => {
  it('rejects creating a lot with a different pack size than the product', async () => {
    const { h, owner } = await harness()
    const p = productId(h, 'DEMO-PARA-500')
    expect(() => createLot(h.db, {
      storeId: owner.body.user.storeId as string, productId: p, batchNo: 'X', expiryDate: '2027-12-31', mrpPaise: 3000, packSizeBase: 12, landedCostMicros: 1_000_000, receivedBaseQty: 12, createdBy: 'test', now: h.now(),
    })).toThrow(/pack/)
  })
})
