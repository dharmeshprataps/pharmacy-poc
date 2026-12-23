/**
 * Supplier return claim tracking and settlement (EXP-03 / EXP-04).
 *
 * Physical movement and financial settlement are deliberately separate:
 *  - `dispatch` (expiry.ts) is the only event that moves stock (quarantined -> returned).
 *  - acknowledged / accepted / rejected / replacement record supplier decisions only.
 *  - credit_note is the only event that recognises a supplier credit: it writes one
 *    negative supplier ledger entry for exactly the recorded amount and, when the whole
 *    credit fits the open payable, auto-allocates it against the original/oldest
 *    outstanding purchase ledger entries in the same transaction (as a confirmed
 *    adjustment payment). A larger credit stays unapplied on account, matching the
 *    finance module's ledger convention. write_off records an unrecoverable remainder
 *    without touching the supplier payable. replacement records a posted replacement
 *    purchase receipt that the purchasing module already received into stock; this
 *    service never posts stock. The original return purchase can never be cited as
 *    replacement stock, and a receipt can only back cumulative replacement units up to
 *    its accepted base quantity for the product (across all returns, not per return).
 *    disposition is physical-only and defaults to this return's remaining undisposed qty.
 *
 * Quantity reconciliation is always derived from events:
 *   acceptedQty + rejectedQty + pendingQty = qtyTotal
 *   acceptedValue = round(expectedValue * acceptedQty / qtyTotal)   [proportional, half-up]
 *   settledValue  = credited + replacementValue + writtenOff
 *   outstandingClaim = max(0, expectedValue - settledValue)
 * A credit note is capped at min(claimableValue - credited - replacementValue,
 * expectedValue - credited - replacementValue - writtenOff), where claimableValue is the
 * proportional accepted value once accepted/rejected qty has been recorded and the full
 * expected value while no quantity decision has been recorded yet.
 */
import type { Db } from '../db'
import { newId } from '../db'
import type { ServiceContext } from '../context'
import { assertPermission, businessDate } from '../context'
import { badRequest, conflict, notFound } from '../../shared/errors'
import { divRound } from '../../shared/money'
import { writeAudit } from '../audit'
import { getLot, stockStateBalance, moveStockState } from './inventory-core'
import {
  buildSupplierReturnView,
  readSupplierReturnEvents,
  readSupplierReturnRow,
  reconcileSupplierReturn,
  refreshReturnStatus,
  type SupplierReturnEventRow,
  type SupplierReturnView,
} from './expiry'

export type ClaimEventType = 'acknowledged' | 'accepted' | 'rejected' | 'credit_note' | 'replacement' | 'write_off' | 'disposition'

export interface SupplierReturnEventInput {
  type: ClaimEventType
  qtyBase?: number
  amountPaise?: number
  reference?: string | null
  note?: string | null
  purchaseId?: string | null
}

export interface SupplierReturnEventResult extends SupplierReturnView {
  /** True when an acknowledgement was already recorded and this call was a no-op. */
  duplicate?: boolean
  eventId?: string
}

const MANAGE_EVENT_TYPES: readonly ClaimEventType[] = ['acknowledged', 'accepted', 'rejected', 'replacement', 'disposition']
const SETTLE_EVENT_TYPES: readonly ClaimEventType[] = ['credit_note', 'write_off']

function assertEventPermission(ctx: ServiceContext, type: ClaimEventType): void {
  if (MANAGE_EVENT_TYPES.includes(type)) assertPermission(ctx, 'claim.manage')
  else if (SETTLE_EVENT_TYPES.includes(type)) assertPermission(ctx, 'claim.settle')
  else throw badRequest('INVALID_EVENT_TYPE', `Unknown supplier return event type: ${String(type)}`)
}

/**
 * Allocate a recorded supplier credit against outstanding positive supplier ledger entries
 * (original purchase first, then oldest purchases, then any other debit balance).
 *
 * Integration contract with the finance ledger (pharmacy-finance-reorder): a credit note is
 * a negative ledger entry. Finance treats negative entries that are not referenced by a
 * payment as unapplied credits; once a credit is allocated it is represented as a confirmed
 * `adjustment` payment (payments.entry_id -> the credit entry) whose allocations fully
 * consume it. To keep that invariant (and the finance payable reconciliation) true, the
 * credit is auto-allocated only when the *entire* credit can be applied to open bills.
 * A credit larger than the open payable stays fully unapplied on account.
 */
function autoAllocateCredit(
  ctx: ServiceContext,
  input: { supplierId: string; purchaseId: string; creditEntryId: string; amountPaise: number; returnNo: string; reference?: string | null; now: Date; businessDate: string },
): { paymentId: string | null; allocationIds: string[]; allocatedPaise: number } {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const entries = db
    .prepare(
      `SELECT e.id, e.amount_paise,
              COALESCE((SELECT SUM(a.amount_paise) FROM allocations a WHERE a.entry_id = e.id), 0) AS allocated_paise
       FROM ledger_entries e
       WHERE e.store_id = ? AND e.party_type = 'supplier' AND e.party_id = ? AND e.amount_paise > 0 AND e.id <> ?
         AND e.entry_type NOT IN ('credit_note')
       ORDER BY CASE WHEN e.doc_id = ? THEN 0 WHEN e.doc_type IN ('purchase', 'purchase_posted', 'opening') THEN 1 ELSE 2 END,
                e.doc_date ASC, e.created_at ASC, e.rowid ASC`,
    )
    .all(storeId, input.supplierId, input.creditEntryId, input.purchaseId) as Array<{ id: string; amount_paise: number; allocated_paise: number }>
  const openEntries = entries
    .map((entry) => ({ id: entry.id, outstanding: Number(entry.amount_paise) - Number(entry.allocated_paise) }))
    .filter((entry) => entry.outstanding > 0)
  const totalOutstanding = openEntries.reduce((sum, entry) => sum + entry.outstanding, 0)
  // Partial allocation would leave a credit entry referenced by an adjustment payment for less
  // than its face value, breaking finance's "unapplied credits" reconciliation. Only allocate
  // when the whole credit can be applied.
  if (totalOutstanding < input.amountPaise) return { paymentId: null, allocationIds: [], allocatedPaise: 0 }
  const plan: Array<{ entryId: string; amountPaise: number }> = []
  let remaining = input.amountPaise
  for (const entry of openEntries) {
    if (remaining <= 0) break
    const amount = Math.min(entry.outstanding, remaining)
    if (amount > 0) {
      plan.push({ entryId: entry.id, amountPaise: amount })
      remaining -= amount
    }
  }
  if (plan.length === 0 || remaining !== 0) return { paymentId: null, allocationIds: [], allocatedPaise: 0 }
  const paymentId = newId()
  const allocated = input.amountPaise
  db.prepare(
    `INSERT INTO payments(id, store_id, party_type, party_id, entry_id, amount_paise, mode, reference, status, business_date, shift_id, created_by, created_at)
     VALUES (?, ?, 'supplier', ?, ?, ?, 'adjustment', ?, 'confirmed', ?, NULL, ?, ?)`,
  ).run(
    paymentId,
    storeId,
    input.supplierId,
    input.creditEntryId,
    allocated,
    input.reference?.trim() || `Credit note ${input.returnNo}`,
    input.businessDate,
    ctx.actor.userId,
    input.now.toISOString(),
  )
  const allocationIds: string[] = []
  for (const row of plan) {
    const allocationId = newId()
    db.prepare('INSERT INTO allocations(id, payment_id, entry_id, amount_paise, created_at) VALUES (?, ?, ?, ?, ?)').run(
      allocationId,
      paymentId,
      row.entryId,
      row.amountPaise,
      input.now.toISOString(),
    )
    allocationIds.push(allocationId)
  }
  return { paymentId, allocationIds, allocatedPaise: allocated }
}

export function recordSupplierReturnEvent(ctx: ServiceContext, returnId: string, input: SupplierReturnEventInput): SupplierReturnEventResult {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const bd = businessDate(ctx)
  const nowDate = ctx.now()
  const now = nowDate.toISOString()
  const type = input.type
  assertEventPermission(ctx, type)

  const row = readSupplierReturnRow(db, storeId, returnId)
  if (row.status === 'draft') throw conflict('RETURN_NOT_DISPATCHED', 'Supplier events can only be recorded after the return has been dispatched', { status: row.status })
  if (row.status === 'cancelled') throw conflict('RETURN_CANCELLED', 'Cancelled supplier returns cannot receive claim events', { status: row.status })
  // A disposition is a physical action on already-returned/rejected goods and remains available after settlement.
  if (row.status === 'settled' && type !== 'disposition') {
    throw conflict('RETURN_SETTLED', 'This supplier return is fully settled and cannot receive more events', { status: row.status })
  }

  const existingEvents: SupplierReturnEventRow[] = readSupplierReturnEvents(db, returnId)
  const before = reconcileSupplierReturn(row, existingEvents)
  const qtyTotal = Number(row.qty_base)
  const expected = Number(row.expected_value_paise)

  // Idempotent acknowledgement: repeating it does not add qty/amount, so return the existing state.
  if (type === 'acknowledged' && before.acknowledgedCount > 0) {
    return { ...buildSupplierReturnView(ctx, row), duplicate: true }
  }

  let qtyBase = 0
  let amountPaise = 0
  let eventPurchaseId: string | null = null
  let ledgerEntryId: string | null = null

  if (type === 'accepted' || type === 'rejected') {
    if (!Number.isInteger(input.qtyBase) || (input.qtyBase ?? 0) <= 0) {
      throw badRequest('INVALID_QUANTITY', 'accepted/rejected events require a positive whole qtyBase')
    }
    qtyBase = input.qtyBase as number
    const newAccepted = before.acceptedQty + (type === 'accepted' ? qtyBase : 0)
    const newRejected = before.rejectedQty + (type === 'rejected' ? qtyBase : 0)
    if (newAccepted + newRejected > qtyTotal) {
      const remaining = Math.max(0, qtyTotal - before.acceptedQty - before.rejectedQty)
      throw conflict('QTY_EXCEEDS_RETURN', `Accepted plus rejected quantity cannot exceed the dispatched quantity of ${qtyTotal}`, {
        qtyTotal,
        acceptedQty: before.acceptedQty,
        rejectedQty: before.rejectedQty,
        remainingQty: remaining,
        requested: qtyBase,
      })
    }
    const newAcceptedValue = divRound(BigInt(expected) * BigInt(newAccepted), qtyTotal)
    const newSettledAgainstAccepted = before.creditedPaise + before.replacementValuePaise
    if (newSettledAgainstAccepted > newAcceptedValue) {
      throw conflict('SETTLED_EXCEEDS_ACCEPTED_VALUE', 'Already recorded credits/replacements exceed the value of the quantity that would remain accepted', {
        acceptedQty: newAccepted,
        acceptedValuePaise: newAcceptedValue,
        creditedPaise: before.creditedPaise,
        replacementValuePaise: before.replacementValuePaise,
      })
    }
  } else if (type === 'credit_note') {
    if (!Number.isInteger(input.amountPaise) || (input.amountPaise ?? 0) <= 0) {
      throw badRequest('INVALID_AMOUNT', 'A credit_note event requires a positive integer amountPaise')
    }
    amountPaise = input.amountPaise as number
    const remainingClaimable = before.claimableValuePaise - before.creditedPaise - before.replacementValuePaise
    const outstanding = Math.max(0, expected - before.creditedPaise - before.replacementValuePaise - before.writtenOffPaise)
    const allowed = Math.min(remainingClaimable, outstanding)
    if (amountPaise > allowed) {
      throw conflict('CREDIT_EXCEEDS_CLAIM', `Credit note of ${amountPaise} paise exceeds the remaining claimable amount of ${Math.max(0, allowed)} paise`, {
        remainingClaimablePaise: Math.max(0, remainingClaimable),
        outstandingClaimPaise: outstanding,
        requestedPaise: amountPaise,
      })
    }
  } else if (type === 'replacement') {
    if (!Number.isInteger(input.qtyBase) || (input.qtyBase ?? 0) <= 0) {
      throw badRequest('INVALID_QUANTITY', 'A replacement event requires a positive whole qtyBase')
    }
    qtyBase = input.qtyBase as number
    if (!input.purchaseId) throw badRequest('PURCHASE_REQUIRED', 'A replacement event must reference the posted purchase receipt that delivered the replacement stock')
    const purchase = db.prepare('SELECT id, supplier_id, status, invoice_no FROM purchases WHERE id = ? AND store_id = ?').get(input.purchaseId, storeId) as
      | { id: string; supplier_id: string; status: string; invoice_no: string }
      | undefined
    if (!purchase) throw notFound('Replacement purchase receipt')
    if (purchase.id === row.purchase_id) {
      throw conflict('REPLACEMENT_SOURCE_PURCHASE', 'The original return purchase cannot also be cited as replacement stock; cite a separate posted receipt that actually delivered the replacement', {
        purchaseId: purchase.id,
        returnId,
      })
    }
    if (purchase.status !== 'posted') throw conflict('PURCHASE_NOT_POSTED', 'Replacement stock must come from a posted purchase receipt', { status: purchase.status })
    if (purchase.supplier_id !== row.supplier_id) throw conflict('SUPPLIER_MISMATCH', 'The replacement receipt supplier does not match the return supplier')
    const receiptRow = db
      .prepare(
        `SELECT COUNT(*) AS line_count,
                COALESCE(SUM(CASE WHEN accepted_base > 0 THEN accepted_base ELSE qty_base END), 0) AS receipt_qty_base
         FROM purchase_lines WHERE purchase_id = ? AND product_id = ?`,
      )
      .get(purchase.id, row.product_id) as { line_count: number; receipt_qty_base: number }
    if (Number(receiptRow.line_count) === 0) {
      throw conflict('REPLACEMENT_PRODUCT_MISMATCH', 'The replacement purchase receipt does not contain the returned product')
    }
    const decided = before.acceptedQty + before.rejectedQty > 0
    const qtyCapacity = decided ? before.acceptedQty : qtyTotal
    if (before.replacementQty + qtyBase > qtyCapacity) {
      throw conflict('REPLACEMENT_EXCEEDS_ACCEPTED_QTY', 'Replacement quantity cannot exceed the accepted quantity on this return', {
        acceptedQty: before.acceptedQty,
        replacementQty: before.replacementQty,
        remainingAcceptedQty: Math.max(0, qtyCapacity - before.replacementQty),
        requested: qtyBase,
      })
    }
    // The receipt must have accepted enough base units of this product to cover every replacement
    // event recorded against it (this return and any other return for the same supplier/product).
    // Accepted base qty is authoritative; qty_base is only a fallback for legacy lines with accepted_base = 0.
    const receiptQtyBase = Number(receiptRow.receipt_qty_base ?? 0)
    const alreadyReplacedRow = db
      .prepare(
        `SELECT COALESCE(SUM(e.qty_base), 0) AS qty
         FROM supplier_return_events e JOIN supplier_returns sr ON sr.id = e.return_id
         WHERE sr.store_id = ? AND e.type = 'replacement' AND e.purchase_id = ?`,
      )
      .get(storeId, purchase.id) as { qty: number }
    const alreadyReplacedQtyBase = Number(alreadyReplacedRow.qty ?? 0)
    const remainingReceiptQtyBase = receiptQtyBase - alreadyReplacedQtyBase
    if (qtyBase > remainingReceiptQtyBase) {
      throw conflict('REPLACEMENT_RECEIPT_QTY_EXCEEDED', `The cited receipt has only ${Math.max(0, remainingReceiptQtyBase)} accepted base unit(s) of this product available for replacement`, {
        purchaseId: purchase.id,
        receiptQtyBase,
        alreadyReplacedQtyBase,
        remainingReceiptQtyBase: Math.max(0, remainingReceiptQtyBase),
        requestedQtyBase: qtyBase,
      })
    }
    const newReplacementValue = divRound(BigInt(expected) * BigInt(before.replacementQty + qtyBase), qtyTotal)
    const remainingClaimable = before.claimableValuePaise - before.creditedPaise - before.replacementValuePaise
    if (newReplacementValue - before.replacementValuePaise > remainingClaimable) {
      throw conflict('REPLACEMENT_EXCEEDS_CLAIM', 'The replacement value exceeds the remaining claimable amount', {
        remainingClaimablePaise: Math.max(0, remainingClaimable),
        requestedQty: qtyBase,
      })
    }
    if (before.creditedPaise + newReplacementValue + before.writtenOffPaise > expected) {
      throw conflict('SETTLEMENT_EXCEEDS_EXPECTED', 'Replacement plus existing credits/write-offs would exceed the expected claim value')
    }
    eventPurchaseId = purchase.id
  } else if (type === 'write_off') {
    if (!Number.isInteger(input.amountPaise) || (input.amountPaise ?? 0) <= 0) {
      throw badRequest('INVALID_AMOUNT', 'A write_off event requires a positive integer amountPaise')
    }
    amountPaise = input.amountPaise as number
    const outstanding = Math.max(0, expected - before.creditedPaise - before.replacementValuePaise - before.writtenOffPaise)
    if (amountPaise > outstanding) {
      throw conflict('WRITE_OFF_EXCEEDS_OUTSTANDING', `Write-off of ${amountPaise} paise exceeds the outstanding claim of ${outstanding} paise`, {
        outstandingClaimPaise: outstanding,
        requestedPaise: amountPaise,
      })
    }
  } else if (type === 'disposition') {
    const returned = stockStateBalance(db, row.lot_id, 'returned')
    // Default is scoped to THIS return's not-yet-disposed quantity, never the whole lot's returned
    // balance (which may include units from other supplier returns on the same lot).
    const disposableQty = before.disposableQty
    const requested = input.qtyBase === undefined ? disposableQty : input.qtyBase
    if (!Number.isInteger(requested) || requested <= 0) throw badRequest('INVALID_QUANTITY', 'Disposition requires a positive whole qtyBase')
    if (requested > returned) {
      throw conflict('INSUFFICIENT_RETURNED_STOCK', `Only ${returned} base units of this lot are in the returned state`, { returned, requested })
    }
    if (requested > disposableQty) {
      throw conflict('DISPOSITION_EXCEEDS_RETURN', `This return has only ${disposableQty} base unit(s) still eligible for disposition`, {
        returnQtyBase: qtyTotal,
        disposedQty: before.disposedQty,
        disposableQty,
        requested,
      })
    }
    qtyBase = requested
    const lot = getLot(db, storeId, row.lot_id)
    moveStockState(db, {
      storeId,
      lotId: lot.id,
      productId: lot.product_id,
      type: 'supplier_return_disposition',
      from: 'returned',
      to: 'disposed',
      qtyBase,
      sourceType: 'supplier_return',
      sourceId: returnId,
      reason: `Rejected/written-off supplier return ${row.return_no} disposed`,
      actorUserId: ctx.actor.userId,
      businessDate: bd,
      now: nowDate,
    })
    // Disposition is a physical-only event; it never returns unsafe stock to saleable.
  }

  const eventId = newId()
  db.prepare(
    `INSERT INTO supplier_return_events(id, return_id, type, qty_base, amount_paise, reference, note, purchase_id, created_by, created_at, business_date)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(eventId, returnId, type, qtyBase, amountPaise, input.reference ?? null, input.note ?? null, eventPurchaseId, ctx.actor.userId, now, bd)

  let allocationResult: { paymentId: string | null; allocationIds: string[]; allocatedPaise: number } | null = null
  if (type === 'credit_note') {
    ledgerEntryId = newId()
    db.prepare(
      `INSERT INTO ledger_entries(id, store_id, party_type, party_id, entry_type, doc_type, doc_id, doc_no, doc_date, amount_paise, description, created_by, created_at)
       VALUES (?, ?, 'supplier', ?, 'credit_note', 'supplier_return', ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      ledgerEntryId,
      storeId,
      row.supplier_id,
      returnId,
      row.return_no,
      bd,
      -amountPaise,
      `Supplier credit note for return ${row.return_no}${input.reference ? ` (ref ${input.reference})` : ''}`,
      ctx.actor.userId,
      now,
    )
    allocationResult = autoAllocateCredit(ctx, {
      supplierId: row.supplier_id,
      purchaseId: row.purchase_id,
      creditEntryId: ledgerEntryId,
      amountPaise,
      returnNo: row.return_no,
      reference: input.reference,
      now: nowDate,
      businessDate: bd,
    })
  }

  const updated = refreshReturnStatus(db, storeId, returnId)
  const afterEvents = readSupplierReturnEvents(db, returnId)
  const afterRecon = reconcileSupplierReturn(updated, afterEvents)

  writeAudit(db, {
    storeId,
    actorUserId: ctx.actor.userId,
    action: `supplier_return.${type}`,
    entityType: 'supplier_return',
    entityId: returnId,
    reason: input.note ?? null,
    before: { status: row.status, reconciliation: before },
    after: {
      eventId,
      type,
      qtyBase,
      amountPaise,
      reference: input.reference ?? null,
      purchaseId: eventPurchaseId,
      ledgerEntryId,
      allocation: allocationResult,
      status: updated.status,
      reconciliation: afterRecon,
    },
    now: nowDate,
  })

  const view = buildSupplierReturnView(ctx, updated)
  return { ...view, eventId }
}

/**
 * Read-only helper used by tests/integration and future finance screens: supplier payable
 * balance derived from the signed supplier ledger (purchases +, payments/credits -).
 */
export function supplierPayablePaise(db: Db, storeId: string, supplierId: string): number {
  const row = db
    .prepare("SELECT COALESCE(SUM(amount_paise), 0) AS balance FROM ledger_entries WHERE store_id = ? AND party_type = 'supplier' AND party_id = ?")
    .get(storeId, supplierId) as { balance: number }
  return Number(row.balance ?? 0)
}

/** Read-only allocation summary for a supplier payable: entry totals minus allocations. */
export function supplierLedgerSummary(
  db: Db,
  storeId: string,
  supplierId: string,
): { payablePaise: number; debitsPaise: number; creditsPaise: number; allocatedPaise: number; unallocatedCreditPaise: number } {
  const balances = db
    .prepare(
      `SELECT COALESCE(SUM(CASE WHEN amount_paise > 0 THEN amount_paise ELSE 0 END), 0) AS debits,
              COALESCE(SUM(CASE WHEN amount_paise < 0 THEN -amount_paise ELSE 0 END), 0) AS credits
       FROM ledger_entries WHERE store_id = ? AND party_type = 'supplier' AND party_id = ?`,
    )
    .get(storeId, supplierId) as { debits: number; credits: number }
  const allocated = db
    .prepare(
      `SELECT COALESCE(SUM(a.amount_paise), 0) AS allocated FROM allocations a
       JOIN payments p ON p.id = a.payment_id
       WHERE p.store_id = ? AND p.party_type = 'supplier' AND p.party_id = ? AND p.status = 'confirmed'`,
    )
    .get(storeId, supplierId) as { allocated: number }
  // Finance convention: negative ledger entries not referenced by a payment are unapplied credits.
  const unapplied = db
    .prepare(
      `SELECT COALESCE(SUM(-e.amount_paise), 0) AS v FROM ledger_entries e
       WHERE e.store_id = ? AND e.party_type = 'supplier' AND e.party_id = ? AND e.amount_paise < 0
         AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.entry_id = e.id)`,
    )
    .get(storeId, supplierId) as { v: number }
  const debits = Number(balances.debits ?? 0)
  const credits = Number(balances.credits ?? 0)
  const allocatedPaise = Number(allocated.allocated ?? 0)
  return {
    payablePaise: debits - credits,
    debitsPaise: debits,
    creditsPaise: credits,
    allocatedPaise,
    unallocatedCreditPaise: Number(unapplied.v ?? 0),
  }
}
