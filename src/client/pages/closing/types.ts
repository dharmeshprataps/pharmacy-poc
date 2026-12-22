/** Response shapes for the finance shift/expense endpoints (FIN-01, FIN-03). */

export type VarianceStatus = 'not_applicable' | 'not_required' | 'pending_owner_acknowledgement' | 'acknowledged'

export interface VarianceAcknowledgementView {
  id: string
  acknowledgedBy: string
  acknowledgedByName: string | null
  acknowledgedAt: string
  note: string
}

export interface ShiftCorrectionView {
  id: string
  correctionNo: string
  originalShiftId: string
  originalShiftOpenedAt: string
  originalShiftClosedAt: string | null
  kind: 'cash' | 'ledger'
  amountPaise: number
  reason: string
  reference: string
  effectShiftId: string | null
  cashMovementId: string | null
  ledgerEntryId: string | null
  partyType: 'customer' | 'supplier' | null
  partyId: string | null
  partyName: string | null
  createdBy: string
  createdByName: string | null
  createdAt: string
}

export interface ShiftView {
  id: string
  storeId: string
  status: 'open' | 'closed'
  openedBy: string
  openedByName: string | null
  openedAt: string
  openingCashPaise: number
  closedBy: string | null
  closedByName: string | null
  closedAt: string | null
  countedCashPaise: number | null
  expectedCashPaise: number
  variancePaise: number | null
  varianceReason: string | null
  /** FIN-01 follow-up: owner-acknowledgement workflow state for a closed variance. */
  varianceStatus: VarianceStatus
  varianceAcknowledgement: VarianceAcknowledgementView | null
  notes: string | null
}

export interface CurrentShiftResponse {
  shift: ShiftView | null
  expectedCashPaise: number | null
}

export interface ShiftListResponse {
  items: ShiftView[]
  total: number
  limit: number
  offset: number
  currentShiftId: string | null
}

export interface CashMovementView {
  id: string
  shiftId: string | null
  type: string
  amountPaise: number
  referenceType: string | null
  referenceId: string | null
  note: string | null
  createdBy: string | null
  createdAt: string
}

export interface ExpenseView {
  id: string
  shiftId: string | null
  category: string
  amountPaise: number
  note: string | null
  paidTo: string | null
  createdBy: string
  createdAt: string
}

export interface TenderTotalView {
  mode: string
  count: number
  totalPaise: number
  confirmedPaise: number
  pendingPaise: number
  failedPaise: number
  refundedPaise: number
}

export interface ShiftSummaryResponse {
  shift: ShiftView
  openingCashPaise: number
  expectedCashPaise: number
  computedExpectedCashPaise: number
  countedCashPaise: number | null
  variancePaise: number | null
  computedVariancePaise: number | null
  varianceReason: string | null
  varianceStatus: VarianceStatus
  varianceAcknowledgement: VarianceAcknowledgementView | null
  cashMovements: CashMovementView[]
  /** Post-close corrections attributed to this shift (original_shift_id = this shift), oldest first. */
  corrections: ShiftCorrectionView[]
  /** Cash corrections whose cash movement posts to this shift (effect_shift_id = this shift). */
  effectCorrections: ShiftCorrectionView[]
  correctionsCount: number
  cashCorrectionNetPaise: number
  ledgerCorrectionNetPaise: number
  /** Analytical view only: expectedCashPaise + cash corrections attributed to this shift. Recorded snapshot is immutable. */
  adjustedExpectedCashPaise: number
  adjustedVariancePaise: number | null
  cashByType: Array<{ type: string; count: number; amountPaise: number }>
  cashMovementsTotalPaise: number
  openingMovementRows: number
  netCashMovementsPaise: number
  refundsPaise: number
  refundCashMovementPaise: number
  expenses: ExpenseView[]
  expensesTotalPaise: number
  cashMovementExpensesPaise: number
  sales: {
    count: number
    grossPaise: number
    discountPaise: number
    taxablePaise: number
    cgstPaise: number
    sgstPaise: number
    igstPaise: number
    roundoffPaise: number
    totalPaise: number
    cogsPaise?: number
  }
  cogsRedacted?: boolean
  totalSalesPaise: number
  salesCount: number
  tenderTotals: TenderTotalView[]
  pendingDigital: { count: number; amountPaise: number; byMode: Array<{ mode: string; count: number; amountPaise: number }>; excludedFromCash: boolean }
  pendingDigitalPaise: number
  pendingDigitalCount: number
  reconciliation: {
    expectedCashFormula: string
    openingCashPaise: number
    netCashMovementsPaise: number
    cashMovementsTotalPaise: number
    expensesTotalPaise: number
    cashMovementExpensesPaise: number
    expenseRowsMatchCashMovements: boolean
    pendingDigitalExcludedFromCash: boolean
    postCloseCashMovements: number
    postCloseExpenseRows: number
    postCloseChangeDetected: boolean
    cashCorrectionNetPaise: number
    adjustedExpectedCashPaise: number
    correctionNote: string
  }
}
