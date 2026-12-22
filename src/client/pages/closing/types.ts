/** Response shapes for the finance shift/expense endpoints (FIN-01, FIN-03). */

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
  cashMovements: CashMovementView[]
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
  }
}
