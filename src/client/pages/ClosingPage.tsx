import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import type { User } from '../api'
import { ApiError, api, errorCode, errorMessage, formatBusinessDate, formatDateTime } from '../api'
import { Icon } from '../components/Icons'
import { Alert, Field, PageHeader, Spinner, StatusPill } from '../components/Ui'
import { formatPaise, formatVariancePaise, newIdempotencyKey, parseRupeesToPaise } from '../format'
import ShiftSummaryView from './closing/ShiftSummaryView'
import type { CurrentShiftResponse, ShiftListResponse, ShiftSummaryResponse, ShiftView } from './closing/types'

interface ClosingPageProps {
  user: User
  businessDate: string
  navigate: (to: string) => void
}

interface Notice {
  tone: 'success' | 'info' | 'warning'
  title: string
  message: string
}

type StatusFilter = '' | 'open' | 'closed'

const STATUS_FILTERS: Array<{ value: StatusFilter; label: string }> = [
  { value: '', label: 'All shifts' },
  { value: 'open', label: 'Open' },
  { value: 'closed', label: 'Closed' },
]

/** Reuse the same idempotency key for an identical retry, but never for a new payment. */
function idempotencyFor(holder: { current: { sig: string; key: string } | null }, sig: string, prefix: string): string {
  if (!holder.current || holder.current.sig !== sig) holder.current = { sig, key: newIdempotencyKey(prefix) }
  return holder.current.key
}

export default function ClosingPage({ user, businessDate, navigate }: ClosingPageProps) {
  const can = (permission: string) => user.permissions.includes(permission)
  const canOpen = can('shift.open')
  const canClose = can('shift.close')
  const canExpense = can('expense.manage')
  const canViewReports = can('report.dashboard') || can('report.financial')

  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [loadError, setLoadError] = useState('')
  const [loadErrorCode, setLoadErrorCode] = useState('')
  const [forbidden, setForbidden] = useState(false)
  const [current, setCurrent] = useState<CurrentShiftResponse | null>(null)
  const [summary, setSummary] = useState<ShiftSummaryResponse | null>(null)
  const [shifts, setShifts] = useState<ShiftView[]>([])
  const [shiftTotal, setShiftTotal] = useState(0)
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('')
  const [notice, setNotice] = useState<Notice | null>(null)

  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [detail, setDetail] = useState<ShiftSummaryResponse | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState('')
  const [detailReloadKey, setDetailReloadKey] = useState(0)

  /* ---------------- opening a shift ---------------- */
  const [openCash, setOpenCash] = useState('')
  const [openNotes, setOpenNotes] = useState('')
  const [openErrors, setOpenErrors] = useState<Record<string, string>>({})
  const [openFormError, setOpenFormError] = useState('')
  const [openingBusy, setOpeningBusy] = useState(false)
  const openKey = useRef<{ sig: string; key: string } | null>(null)

  /* ---------------- recording an expense ---------------- */
  const [expenseCategory, setExpenseCategory] = useState('')
  const [expenseAmount, setExpenseAmount] = useState('')
  const [expensePaidTo, setExpensePaidTo] = useState('')
  const [expenseNote, setExpenseNote] = useState('')
  const [expenseErrors, setExpenseErrors] = useState<Record<string, string>>({})
  const [expenseFormError, setExpenseFormError] = useState('')
  const [expenseBusy, setExpenseBusy] = useState(false)
  const expenseKey = useRef<{ sig: string; key: string } | null>(null)

  /* ---------------- closing the shift ---------------- */
  const [countedCash, setCountedCash] = useState('')
  const [varianceReason, setVarianceReason] = useState('')
  const [closeNotes, setCloseNotes] = useState('')
  const [closeErrors, setCloseErrors] = useState<Record<string, string>>({})
  const [closeFormError, setCloseFormError] = useState('')
  const [closingBusy, setClosingBusy] = useState(false)
  const closeKey = useRef<{ sig: string; key: string } | null>(null)

  const openShiftId = current?.shift?.id ?? null

  const refresh = useCallback(
    async (quiet = false) => {
      if (!quiet) setLoadState('loading')
      setLoadError('')
      setLoadErrorCode('')
      setForbidden(false)
      try {
        const cur = await api<CurrentShiftResponse>('/shifts/current')
        let nextSummary: ShiftSummaryResponse | null = null
        if (cur.shift) nextSummary = await api<ShiftSummaryResponse>(`/shifts/${cur.shift.id}/summary`)
        const list = await api<ShiftListResponse>(`/shifts?limit=20${statusFilter ? `&status=${statusFilter}` : ''}`)
        setCurrent(cur)
        setSummary(nextSummary)
        setShifts(list.items)
        setShiftTotal(list.total)
        setLoadState('ready')
      } catch (error) {
        if (error instanceof ApiError && error.status === 403) {
          setForbidden(true)
          setLoadError(errorMessage(error))
          setLoadErrorCode('FORBIDDEN')
        } else {
          setLoadError(errorMessage(error))
          setLoadErrorCode(errorCode(error))
        }
        setLoadState('error')
      }
    },
    [statusFilter],
  )

  useEffect(() => {
    void refresh()
  }, [refresh])

  // Load the summary for a shift picked from the recent-shifts list (the open shift is already shown above).
  useEffect(() => {
    if (!selectedId) {
      setDetail(null)
      setDetailError('')
      return
    }
    if (openShiftId && selectedId === openShiftId) {
      setDetail(null)
      setDetailError('')
      return
    }
    let cancelled = false
    setDetailLoading(true)
    setDetailError('')
    api<ShiftSummaryResponse>(`/shifts/${selectedId}/summary`)
      .then((data) => {
        if (!cancelled) setDetail(data)
      })
      .catch((error) => {
        if (!cancelled) setDetailError(errorMessage(error))
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [selectedId, openShiftId, detailReloadKey])

  const countedPaise = useMemo(() => parseRupeesToPaise(countedCash), [countedCash])
  const expectedForClose = summary?.expectedCashPaise ?? null
  const variancePreview = countedPaise !== null && expectedForClose !== null ? countedPaise - expectedForClose : null

  const clearNotice = () => setNotice(null)

  /* ======================= actions ======================= */

  const submitOpen = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!canOpen || openingBusy) return
    setOpenFormError('')
    const errors: Record<string, string> = {}
    const paise = parseRupeesToPaise(openCash)
    if (paise === null) errors.openingCash = 'Enter the opening cash amount in rupees, for example 2000 or 2000.50.'
    setOpenErrors(errors)
    if (Object.keys(errors).length > 0) return
    if (paise === null) return
    setOpeningBusy(true)
    try {
      const notes = openNotes.trim() || null
      const key = idempotencyFor(openKey, JSON.stringify({ openingCashPaise: paise, notes }), 'shift-open')
      await api('/shifts/open', { method: 'POST', body: { openingCashPaise: paise, notes, idempotencyKey: key } })
      openKey.current = null
      setOpenCash('')
      setOpenNotes('')
      setOpenErrors({})
      setNotice({
        tone: 'success',
        title: 'Shift opened',
        message: `The cash drawer opened with ${formatPaise(paise)}. Cash sales, receipts, refunds and expenses now post against this shift.`,
      })
      setSelectedId(null)
      await refresh(true)
    } catch (error) {
      setOpenFormError(errorMessage(error))
      // If the server says a shift is already open, reload so the current drawer appears.
      if (error instanceof ApiError && (error.code === 'SHIFT_ALREADY_OPEN' || error.status === 409)) await refresh(true)
    } finally {
      setOpeningBusy(false)
    }
  }

  const submitExpense = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!canExpense || expenseBusy || !openShiftId) return
    setExpenseFormError('')
    const errors: Record<string, string> = {}
    const category = expenseCategory.trim()
    const paise = parseRupeesToPaise(expenseAmount)
    if (!category) errors.category = 'Enter an expense category, for example Cleaning or Transport.'
    if (paise === null || paise <= 0) errors.amount = 'Enter an expense amount greater than zero, in rupees (for example 100 or 100.50).'
    setExpenseErrors(errors)
    if (Object.keys(errors).length > 0 || paise === null) return
    setExpenseBusy(true)
    try {
      const paidTo = expensePaidTo.trim() || null
      const note = expenseNote.trim() || null
      const key = idempotencyFor(expenseKey, JSON.stringify({ shiftId: openShiftId, category, amountPaise: paise, paidTo, note }), 'expense')
      await api('/expenses', {
        method: 'POST',
        body: { category, amountPaise: paise, paidTo, note, shiftId: openShiftId, idempotencyKey: key },
      })
      expenseKey.current = null
      setExpenseCategory('')
      setExpenseAmount('')
      setExpensePaidTo('')
      setExpenseNote('')
      setExpenseErrors({})
      setNotice({
        tone: 'success',
        title: 'Expense recorded',
        message: `${formatPaise(paise)} was recorded under “${category}” and deducted from the expected drawer cash.`,
      })
      await refresh(true)
    } catch (error) {
      setExpenseFormError(errorMessage(error))
      if (error instanceof ApiError && error.code === 'NO_OPEN_SHIFT') await refresh(true)
    } finally {
      setExpenseBusy(false)
    }
  }

  const submitClose = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!canClose || closingBusy || !openShiftId || !summary) return
    setCloseFormError('')
    setCloseErrors({})
    const paise = parseRupeesToPaise(countedCash)
    const errors: Record<string, string> = {}
    if (paise === null) errors.countedCash = 'Enter the counted cash amount in rupees, for example 1900 or 1900.50.'
    const variance = paise === null ? null : paise - summary.expectedCashPaise
    const reason = varianceReason.trim()
    if (variance !== null && variance !== 0 && !reason) {
      errors.varianceReason = 'Add a short reason for the variance. The server requires one when counted cash differs from expected cash.'
    }
    setCloseErrors(errors)
    if (Object.keys(errors).length > 0 || paise === null) return
    setClosingBusy(true)
    try {
      const notes = closeNotes.trim() || null
      const varianceReasonValue = variance === 0 ? null : reason
      const key = idempotencyFor(closeKey, JSON.stringify({ shiftId: openShiftId, countedCashPaise: paise, varianceReason: varianceReasonValue, notes }), 'shift-close')
      const closed = await api<ShiftSummaryResponse>(`/shifts/${openShiftId}/close`, {
        method: 'POST',
        body: { countedCashPaise: paise, varianceReason: varianceReasonValue, notes, idempotencyKey: key },
      })
      closeKey.current = null
      setCountedCash('')
      setVarianceReason('')
      setCloseNotes('')
      setCloseErrors({})
      setSelectedId(openShiftId)
      setDetail(closed)
      setNotice({
        tone: closed.variancePaise === 0 ? 'success' : 'warning',
        title: closed.variancePaise === 0 ? 'Shift closed — drawer balanced' : 'Shift closed with a recorded variance',
        message: `Expected ${formatPaise(closed.expectedCashPaise)}, counted ${formatPaise(closed.countedCashPaise)}, variance ${formatVariancePaise(closed.variancePaise)}. The shift is now immutable; its full summary is shown below.`,
      })
      await refresh(true)
    } catch (error) {
      const code = errorCode(error)
      if (code === 'VARIANCE_REASON_REQUIRED' && variance !== null) {
        setCloseErrors({ varianceReason: `Add a short reason for the variance of ${formatVariancePaise(variance)}. The server rejected the close without one.` })
      }
      setCloseFormError(errorMessage(error))
      if (code === 'SHIFT_ALREADY_CLOSED' || code === 'SHIFT_CLOSED') await refresh(true)
    } finally {
      setClosingBusy(false)
    }
  }

  /* ======================= render ======================= */

  const selectedShift = selectedId ? shifts.find((shift) => shift.id === selectedId) ?? null : null
  const showDetail = Boolean(selectedId) && selectedId !== openShiftId

  const header = (
    <PageHeader
      eyebrow="FIN-01 · FIN-03 · Cash shift & daily close"
      title="Daily close"
      description={`Open the cash shift, record drawer expenses and reconcile counted cash against expected cash. The current business date is ${formatBusinessDate(businessDate)}.`}
      actions={
        <>
          <button type="button" className="btn btn-secondary" onClick={() => void refresh()} disabled={loadState === 'loading'}>
            <Icon name="refresh" size={16} /> Refresh drawer
          </button>
          {canViewReports && (
            <button type="button" className="btn btn-primary" onClick={() => navigate('/reports')}>
              <Icon name="reports" size={17} /> Open reports
            </button>
          )}
        </>
      }
    />
  )

  if (forbidden) {
    return (
      <div className="closing-page">
        {header}
        <section className="panel fin-denied" role="alert">
          <span className="state-icon">
            <Icon name="lock" size={27} />
          </span>
          <div className="eyebrow">Permission required</div>
          <h2>Cash drawer details are not available for your role</h2>
          <p>
            The local server refused the current-shift request (403). Viewing the cash drawer needs one of <code>shift.open</code>, <code>shift.close</code> or <code>report.financial</code>.
            Nothing is shown in place of the drawer figures.
          </p>
          <div className="fin-denied-actions">
            <button type="button" className="btn btn-secondary" onClick={() => void refresh()}>
              <Icon name="refresh" size={16} /> Try again
            </button>
            <button type="button" className="btn btn-primary" onClick={() => navigate('/')}>
              <Icon name="dashboard" size={17} /> Back to overview
            </button>
          </div>
        </section>
      </div>
    )
  }

  return (
    <div className="closing-page">
      {header}

      {loadState === 'loading' && (
        <div className="panel fin-loading" role="status" aria-live="polite">
          <Spinner size={22} />
          <span>Loading the current shift, drawer movements and recent closes…</span>
        </div>
      )}

      {loadState === 'error' && (
        <Alert tone="error" title="The cash drawer could not be loaded">
          {loadError || 'The local server did not answer.'}
          {loadErrorCode ? ` (${loadErrorCode})` : ''} Nothing on this screen is a substitute for live drawer data.
          <div className="fin-alert-actions">
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void refresh()}>
              <Icon name="refresh" size={15} /> Try again
            </button>
          </div>
        </Alert>
      )}

      {loadState === 'ready' && (
        <>
          {notice && (
            <Alert tone={notice.tone} title={notice.title} onDismiss={clearNotice}>
              {notice.message}
            </Alert>
          )}

          {!canOpen && !canClose && (
            <Alert tone="info" title="Read-only drawer view for your role">
              You can inspect shifts{canExpense ? ' and record expenses' : ''}, but opening and closing the cash shift needs the <code>shift.open</code> or <code>shift.close</code> permission. Ask an owner, pharmacist or cashier to open or close
              the drawer; the close state below is read-only.
            </Alert>
          )}

          {current?.shift && summary ? (
            <section className="panel fin-panel" aria-label="Current shift" data-testid="current-shift">
              <ShiftSummaryView summary={summary} variant="current" />

              {(canExpense || canClose) && (
                <div className="fin-forms-grid">
                  {canExpense && (
                    <form className="fin-form-card" onSubmit={submitExpense} noValidate aria-label="Record expense">
                      <div className="fin-form-head">
                        <span className="fin-form-icon">
                          <Icon name="invoices" size={18} />
                        </span>
                        <div>
                          <span className="eyebrow">Cash payout</span>
                          <h3>Record an expense</h3>
                          <p className="fin-muted fin-small">Deducted from the drawer. It posts immediately and cannot be edited after the shift closes.</p>
                        </div>
                      </div>
                      {expenseFormError && (
                        <Alert tone="error" title="Expense was not recorded">
                          {expenseFormError}
                        </Alert>
                      )}
                      <div className="form-grid">
                        <Field
                          label="Expense category"
                          name="expenseCategory"
                          value={expenseCategory}
                          onChange={(value) => {
                            setExpenseCategory(value)
                            setExpenseErrors((current) => ({ ...current, category: '' }))
                            setExpenseFormError('')
                          }}
                          placeholder="e.g. Cleaning, Transport, Utilities"
                          hint="Required. Keep it short and consistent, e.g. Cleaning or Tea & refreshments."
                          error={expenseErrors.category}
                          required
                        />
                        <Field
                          label="Expense amount (₹)"
                          name="expenseAmount"
                          value={expenseAmount}
                          onChange={(value) => {
                            setExpenseAmount(value)
                            setExpenseErrors((current) => ({ ...current, amount: '' }))
                            setExpenseFormError('')
                          }}
                          placeholder="e.g. 100"
                          inputMode="decimal"
                          hint="Rupees, up to two decimals."
                          error={expenseErrors.amount}
                          required
                        />
                        <Field
                          label="Paid to (optional)"
                          name="expensePaidTo"
                          value={expensePaidTo}
                          onChange={setExpensePaidTo}
                          placeholder="e.g. Demo Vendor"
                          maxLength={160}
                        />
                        <Field
                          label="Expense note (optional)"
                          name="expenseNote"
                          value={expenseNote}
                          onChange={setExpenseNote}
                          placeholder="e.g. Shop cleaning for the day"
                          maxLength={1000}
                        />
                      </div>
                      <div className="form-actions">
                        <button type="submit" className="btn btn-primary" disabled={expenseBusy}>
                          {expenseBusy ? (
                            <>
                              <Spinner size={16} /> Recording…
                            </>
                          ) : (
                            <>
                              <Icon name="plus" size={16} /> Record expense
                            </>
                          )}
                        </button>
                      </div>
                    </form>
                  )}

                  {canClose && (
                    <form className="fin-form-card" onSubmit={submitClose} noValidate aria-label="Close shift">
                      <div className="fin-form-head">
                        <span className="fin-form-icon">
                          <Icon name="lock" size={18} />
                        </span>
                        <div>
                          <span className="eyebrow">End of shift</span>
                          <h3>Count the drawer and close</h3>
                          <p className="fin-muted fin-small">Count the physical cash, enter it here and reconcile against the expected amount. A closed shift is immutable.</p>
                        </div>
                      </div>
                      {closeFormError && (
                        <Alert tone="error" title="Shift was not closed">
                          {closeFormError}
                        </Alert>
                      )}
                      <div className="form-grid">
                        <Field
                          label="Counted cash (₹)"
                          name="countedCash"
                          value={countedCash}
                          onChange={(value) => {
                            setCountedCash(value)
                            setCloseErrors((current) => ({ ...current, countedCash: '' }))
                            setCloseFormError('')
                          }}
                          placeholder={`Expected ${formatPaise(summary.expectedCashPaise)}`}
                          inputMode="decimal"
                          hint={`Expected in the drawer: ${formatPaise(summary.expectedCashPaise)}.`}
                          error={closeErrors.countedCash}
                          required
                        />
                        <Field
                          label="Closing note (optional)"
                          name="closeNotes"
                          value={closeNotes}
                          onChange={setCloseNotes}
                          placeholder="e.g. Counter closed after evening rush"
                          maxLength={1000}
                        />
                      </div>

                      <div className={`fin-variance-preview ${variancePreview !== null && variancePreview !== 0 ? 'fin-variance-preview-warn' : ''}`} aria-live="polite">
                        <div>
                          <span className="fin-kpi-label">Variance preview</span>
                          <strong data-testid="variance-preview">{variancePreview === null ? 'Enter counted cash to see the variance' : formatVariancePaise(variancePreview)}</strong>
                        </div>
                        <span className="fin-muted">
                          {variancePreview === null
                            ? `Expected ${formatPaise(summary.expectedCashPaise)}`
                            : variancePreview === 0
                              ? 'Counted cash matches the expected drawer.'
                              : `Counted ${formatPaise(countedPaise)} vs expected ${formatPaise(summary.expectedCashPaise)} — a reason is required.`}
                        </span>
                      </div>

                      {variancePreview !== null && variancePreview !== 0 && (
                        <Field
                          label="Variance reason"
                          name="varianceReason"
                          value={varianceReason}
                          onChange={(value) => {
                            setVarianceReason(value)
                            setCloseErrors((current) => ({ ...current, varianceReason: '' }))
                            setCloseFormError('')
                          }}
                          placeholder="e.g. ₹10 short — change given without recording"
                          hint="Required because counted cash differs from expected cash."
                          error={closeErrors.varianceReason}
                          required
                        />
                      )}

                      <div className="form-actions">
                        <button type="submit" className="btn btn-primary" disabled={closingBusy}>
                          {closingBusy ? (
                            <>
                              <Spinner size={16} /> Closing shift…
                            </>
                          ) : (
                            <>
                              <Icon name="check" size={16} /> Close shift &amp; reconcile
                            </>
                          )}
                        </button>
                      </div>
                    </form>
                  )}
                </div>
              )}

              {!canExpense && canClose && (
                <p className="fin-muted fin-small fin-form-footnote">
                  Recording drawer expenses needs the <code>expense.manage</code> permission (owner or accountant). Your role can still close the shift and record a variance reason.
                </p>
              )}
              {canExpense && !canClose && (
                <p className="fin-muted fin-small fin-form-footnote">
                  Closing the shift needs the <code>shift.close</code> permission. Your role can view the drawer and record expenses while the shift stays open.
                </p>
              )}
            </section>
          ) : (
            <section className="panel fin-panel fin-open-panel" aria-label="Open a cash shift" data-testid="open-shift-panel">
              <div className="fin-open-copy">
                <span className="fin-open-icon">
                  <Icon name="closing" size={26} />
                </span>
                <div>
                  <span className="eyebrow">No open shift</span>
                  <h2>There is no cash shift open for this store</h2>
                  <p className="fin-muted">
                    Opening a shift records the opening cash in the drawer. Cash sales, receipts, refunds and expenses then attach to that shift and are reconciled when it closes. Until a shift
                    opens, cash movements are rejected by the server.
                  </p>
                </div>
              </div>

              {canOpen ? (
                <form className="fin-open-form" onSubmit={submitOpen} noValidate aria-label="Open cash shift">
                  {openFormError && (
                    <Alert tone="error" title="Shift was not opened">
                      {openFormError}
                    </Alert>
                  )}
                  <div className="form-grid">
                    <Field
                      label="Opening cash (₹)"
                      name="openingCash"
                      value={openCash}
                      onChange={(value) => {
                        setOpenCash(value)
                        setOpenErrors({})
                        setOpenFormError('')
                      }}
                      placeholder="e.g. 2000"
                      inputMode="decimal"
                      hint="Count the cash in the drawer before trading; enter 0 if the drawer starts empty. Up to two decimals."
                      error={openErrors.openingCash}
                      required
                      autoFocus
                    />
                    <Field
                      label="Opening note (optional)"
                      name="openingNotes"
                      value={openNotes}
                      onChange={setOpenNotes}
                      placeholder="e.g. Main counter morning shift"
                      maxLength={1000}
                    />
                  </div>
                  <div className="form-actions">
                    <button type="submit" className="btn btn-primary" disabled={openingBusy}>
                      {openingBusy ? (
                        <>
                          <Spinner size={16} /> Opening shift…
                        </>
                      ) : (
                        <>
                          <Icon name="check" size={16} /> Open shift
                        </>
                      )}
                    </button>
                  </div>
                </form>
              ) : (
                <Alert tone="info" title="Opening a shift is not available for your role">
                  Opening the cash drawer needs the <code>shift.open</code> permission (owner, pharmacist or cashier). No opening form is shown because the server would reject it. The shift history below
                  stays available for review.
                </Alert>
              )}
            </section>
          )}

          <section className="panel fin-panel" aria-label="Recent shifts" data-testid="recent-shifts">
            <div className="panel-heading">
              <div>
                <span className="eyebrow">Shift history</span>
                <h3>Recent shifts</h3>
                <p className="panel-sub">Open a row to read its full cash reconciliation, tender totals, cash movements and expenses. Closed shifts stay immutable.</p>
              </div>
              <div className="fin-filter-chips" role="group" aria-label="Filter shifts by status">
                {STATUS_FILTERS.map((filter) => (
                  <button
                    key={filter.value || 'all'}
                    type="button"
                    className={`fin-filter-chip ${statusFilter === filter.value ? 'fin-filter-chip-active' : ''}`}
                    aria-pressed={statusFilter === filter.value}
                    onClick={() => setStatusFilter(filter.value)}
                  >
                    {filter.label}
                  </button>
                ))}
              </div>
            </div>

            {shifts.length === 0 ? (
              <div className="fin-empty" role="status">
                <span className="fin-empty-icon">
                  <Icon name="closing" size={24} />
                </span>
                <strong>{statusFilter ? `No ${statusFilter} shifts found` : 'No shifts have been recorded yet'}</strong>
                <p className="fin-muted">
                  {statusFilter
                    ? 'Try “All shifts” or open and close a shift to build the history.'
                    : 'Open a cash shift to start recording cash movements and the expected drawer.'}
                </p>
              </div>
            ) : (
              <div className="table-wrap">
                <table className="data-table fin-table fin-shifts-table">
                  <thead>
                    <tr>
                      <th>Status</th>
                      <th>Opened</th>
                      <th>Opened by</th>
                      <th className="fin-num">Opening cash</th>
                      <th className="fin-num">Expected cash</th>
                      <th className="fin-num">Counted cash</th>
                      <th className="fin-num">Variance</th>
                      <th>Summary</th>
                    </tr>
                  </thead>
                  <tbody>
                    {shifts.map((shift) => {
                      const isCurrent = shift.id === openShiftId
                      const variance = shift.variancePaise
                      return (
                        <tr key={shift.id} className={selectedId === shift.id ? 'fin-row-selected' : undefined}>
                          <td>
                            <StatusPill tone={shift.status === 'open' ? 'good' : 'neutral'}>{shift.status === 'open' ? 'Open' : 'Closed'}</StatusPill>
                          </td>
                          <td>
                            <strong>{formatDateTime(shift.openedAt)}</strong>
                            {shift.closedAt && <span className="fin-cell-sub">Closed {formatDateTime(shift.closedAt)}</span>}
                          </td>
                          <td>{shift.openedByName ?? '—'}</td>
                          <td className="fin-num">{formatPaise(shift.openingCashPaise)}</td>
                          <td className="fin-num">{formatPaise(shift.expectedCashPaise)}</td>
                          <td className="fin-num">{shift.countedCashPaise === null ? '—' : formatPaise(shift.countedCashPaise)}</td>
                          <td className={`fin-num ${variance !== null && variance !== 0 ? 'fin-neg' : ''}`}>{shift.status === 'open' ? '—' : formatVariancePaise(variance)}</td>
                          <td>
                            {isCurrent ? (
                              <span className="fin-muted fin-small">Current shift shown above</span>
                            ) : (
                              <button
                                type="button"
                                className="btn btn-secondary btn-xs"
                                aria-pressed={selectedId === shift.id}
                                onClick={() => {
                                  setSelectedId(shift.id)
                                  setDetailReloadKey((value) => value + 1)
                                }}
                              >
                                {selectedId === shift.id ? 'Viewing summary' : 'View summary'}
                              </button>
                            )}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}
            <p className="fin-muted fin-small fin-list-foot">
              Showing {shifts.length} of {shiftTotal} shift{shiftTotal === 1 ? '' : 's'}{statusFilter ? ` (${statusFilter})` : ''}. Shifts are ordered by opening time, newest first.
            </p>
          </section>

          {showDetail && (
            <section className="panel fin-panel" aria-label="Selected shift summary" data-testid="shift-detail">
              <div className="fin-detail-bar">
                <button type="button" className="text-button" onClick={() => setSelectedId(null)}>
                  <Icon name="arrowLeft" size={15} /> Back to recent shifts
                </button>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => setDetailReloadKey((value) => value + 1)} disabled={detailLoading}>
                  <Icon name="refresh" size={15} /> Refresh summary
                </button>
              </div>
              {detailLoading && (
                <div className="fin-loading" role="status">
                  <Spinner size={20} /> <span>Loading shift summary…</span>
                </div>
              )}
              {!detailLoading && detailError && (
                <Alert tone="error" title="The shift summary could not be loaded">
                  {detailError}
                  <div className="fin-alert-actions">
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => setDetailReloadKey((value) => value + 1)}>
                      <Icon name="refresh" size={15} /> Try again
                    </button>
                  </div>
                </Alert>
              )}
              {!detailLoading && !detailError && detail && <ShiftSummaryView summary={detail} variant="detail" />}
              {!detailLoading && !detailError && !detail && selectedShift && <p className="fin-muted">No summary is available for this shift.</p>}
            </section>
          )}
        </>
      )}
    </div>
  )
}
