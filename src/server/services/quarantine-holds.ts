/**
 * INV-08 quarantine holds over the lot-wide `quarantined` ledger bucket.
 *
 * `quarantined` is one shared bucket per lot (manual quarantine, one or more
 * cold-chain excursions, supplier-return drafts, sale returns). An excursion's
 * qty is a HOLD on that bucket until a pharmacist dispositions it; a
 * `supplier_return` disposition is also a hold until the supplier-return flow
 * dispatches it (links via `supplier_returns.excursion_hold_qty`).
 *
 * Hold accounting (all in base units):
 *   pendingExcursion   = Σ excursion-lot qty where disposition='pending' and the
 *                        excursion is `pending_review` (not yet dispositioned;
 *                        blocks sales/void/counts/generic releases/supplier-return ops)
 *   supplierReturnHold = Σ excursion-lot qty where disposition='supplier_return'
 *                        MINUS the qty linked to non-cancelled/non-rejected supplier
 *                        returns (`supplier_returns.excursion_hold_qty`). While a
 *                        draft is linked its full qty is counted as draftHeld below;
 *                        once dispatched the link stays and the hold is cleared
 *                        because the stock has left quarantine as `returned`.
 *   draftHeld          = Σ supplier_returns qty where status='draft' (existing
 *                        EXP-02 draft quarantine holds, including linked drafts)
 *
 *   totalHeld = pendingExcursion + supplierReturnHold + draftHeld
 *   free      = max(0, quarantined - totalHeld)
 *
 * Invariant: `quarantined >= totalHeld` must be maintained by every path that
 * moves stock out of quarantined. Generic outflows (manual quarantine release,
 * sale-return disposition, supplier-return cancel/reduce) may only consume
 * `free`; excursion review and the supplier-return flow are the only consumers
 * of their respective holds. Everything here is read-only.
 */
import type { Db } from '../db'
import { stockStateBalance } from './inventory-core'

export interface QuarantineHoldSummary {
  lotId: string
  quarantinedQtyBase: number
  /** Not-yet-dispositioned qty held for open excursions. */
  pendingExcursionQtyBase: number
  /** Total qty recorded as `supplier_return` disposition on excursion lots. */
  supplierReturnDispositionQtyBase: number
  /** Supplier-return disposition hold not yet covered by a live supplier-return document. */
  supplierReturnHoldQtyBase: number
  /** Supplier-return drafts (all statuses='draft'), including drafts linked to the disposition hold. */
  supplierReturnDraftHeldQtyBase: number
  /** pendingExcursion + supplierReturnHold. */
  excursionHeldQtyBase: number
  /** pendingExcursion + supplierReturnHold + draftHeld. */
  totalHeldQtyBase: number
  freeQtyBase: number
  hasPendingExcursion: boolean
  hasSupplierReturnDispositionHold: boolean
  hasAnyHold: boolean
}

function pendingExcursionQty(db: Db, storeId: string, lotId: string): number {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(el.qty_base), 0) AS q
       FROM temperature_excursion_lots el
       JOIN temperature_excursions e ON e.id = el.excursion_id AND e.store_id = el.store_id
       WHERE el.store_id = ? AND el.lot_id = ? AND el.disposition = 'pending' AND e.status = 'pending_review'`,
    )
    .get(storeId, lotId) as { q: number }
  return Number(row.q)
}

/** True when the lot has any not-yet-dispositioned excursion lot in a pending review. */
export function lotHasPendingExcursion(db: Db, lotId: string): boolean {
  const row = db
    .prepare(
      `SELECT 1 AS ok
       FROM temperature_excursion_lots el
       JOIN temperature_excursions e ON e.id = el.excursion_id AND e.store_id = el.store_id
       WHERE el.lot_id = ? AND el.disposition = 'pending' AND e.status = 'pending_review' LIMIT 1`,
    )
    .get(lotId)
  return Boolean(row)
}

/** Excursion ids for a lot's pending-review, not-yet-dispositioned rows (for audit/details). */
export function pendingExcursionIds(db: Db, lotId: string): string[] {
  const rows = db
    .prepare(
      `SELECT DISTINCT el.excursion_id AS id
       FROM temperature_excursion_lots el
       JOIN temperature_excursions e ON e.id = el.excursion_id AND e.store_id = el.store_id
       WHERE el.lot_id = ? AND el.disposition = 'pending' AND e.status = 'pending_review'`,
    )
    .all(lotId) as Array<{ id: string }>
  return rows.map((r) => r.id)
}

export function getQuarantineHoldSummary(db: Db, storeId: string, lotId: string): QuarantineHoldSummary {
  const quarantinedQtyBase = stockStateBalance(db, lotId, 'quarantined')
  const pendingExcursionQtyBase = pendingExcursionQty(db, storeId, lotId)
  const srTotalRow = db
    .prepare("SELECT COALESCE(SUM(qty_base), 0) AS q FROM temperature_excursion_lots WHERE store_id = ? AND lot_id = ? AND disposition = 'supplier_return'")
    .get(storeId, lotId) as { q: number }
  const supplierReturnDispositionQtyBase = Number(srTotalRow.q)
  // Links are counted for every non-cancelled, non-rejected supplier return: drafts count
  // both as a (reduced) disposition hold and as draftHeld (full draft qty); dispatched/settled
  // returns keep the link so the disposition hold is cleared as the stock leaves quarantine.
  const linkedRow = db
    .prepare(
      `SELECT COALESCE(SUM(excursion_hold_qty), 0) AS q FROM supplier_returns
       WHERE store_id = ? AND lot_id = ? AND status NOT IN ('cancelled','rejected')`,
    )
    .get(storeId, lotId) as { q: number }
  const linkedQtyBase = Number(linkedRow.q)
  const supplierReturnHoldQtyBase = Math.max(0, supplierReturnDispositionQtyBase - linkedQtyBase)
  const draftRow = db
    .prepare("SELECT COALESCE(SUM(qty_base), 0) AS q FROM supplier_returns WHERE store_id = ? AND lot_id = ? AND status = 'draft'")
    .get(storeId, lotId) as { q: number }
  const supplierReturnDraftHeldQtyBase = Number(draftRow.q)
  const excursionHeldQtyBase = pendingExcursionQtyBase + supplierReturnHoldQtyBase
  const totalHeldQtyBase = excursionHeldQtyBase + supplierReturnDraftHeldQtyBase
  return {
    lotId,
    quarantinedQtyBase,
    pendingExcursionQtyBase,
    supplierReturnDispositionQtyBase,
    supplierReturnHoldQtyBase,
    supplierReturnDraftHeldQtyBase,
    excursionHeldQtyBase,
    totalHeldQtyBase,
    freeQtyBase: Math.max(0, quarantinedQtyBase - totalHeldQtyBase),
    hasPendingExcursion: pendingExcursionQtyBase > 0,
    hasSupplierReturnDispositionHold: supplierReturnHoldQtyBase > 0,
    hasAnyHold: totalHeldQtyBase > 0,
  }
}

/** Details payload for 409 responses / audit rows. */
export function holdDetails(summary: QuarantineHoldSummary): Record<string, unknown> {
  return {
    lotId: summary.lotId,
    quarantinedQtyBase: summary.quarantinedQtyBase,
    pendingExcursionQtyBase: summary.pendingExcursionQtyBase,
    supplierReturnHoldQtyBase: summary.supplierReturnHoldQtyBase,
    supplierReturnDraftHeldQtyBase: summary.supplierReturnDraftHeldQtyBase,
    totalHeldQtyBase: summary.totalHeldQtyBase,
    freeQtyBase: summary.freeQtyBase,
  }
}

/**
 * Shared generic-quarantine outflow guard: returns the summary when the lot is
 * blocked by an open excursion / supplier-return-disposition hold, otherwise null.
 * Callers throw `409 QUARANTINE_HELD_BY_EXCURSION` without moving any stock.
 */
export function genericQuarantineBlock(summary: QuarantineHoldSummary): Record<string, unknown> | null {
  if (summary.hasPendingExcursion || summary.hasSupplierReturnDispositionHold) return holdDetails(summary)
  return null
}
