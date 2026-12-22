import { formatDateTime } from '../../api'
import { Alert, StatusPill } from '../../components/Ui'
import { formatCount, formatPaise, formatVariancePaise, humanToken } from '../../format'
import type { ShiftSummaryResponse } from './types'

function actorName(name: string | null, fallback: string | null): string {
  return name ?? fallback ?? 'Unknown operator'
}

/**
 * Read-only reconciliation view for one shift. Every number comes from
 * `GET /api/shifts/:id/summary` or `/api/shifts/current`; nothing is derived
 * beyond the displayed formula (opening + net movements = expected).
 */
export default function ShiftSummaryView({ summary, variant }: { summary: ShiftSummaryResponse; variant: 'current' | 'detail' }) {
  const { shift, reconciliation } = summary
  const isOpen = shift.status === 'open'
  const variance = summary.variancePaise
  const cogsVisible = typeof summary.sales.cogsPaise === 'number'
  const varianceTone = variance === null ? 'neutral' : variance === 0 ? 'good' : 'warn'

  return (
    <div className="fin-summary">
      <div className="fin-summary-head">
        <div>
          <span className="eyebrow">{variant === 'current' ? 'Current shift · live drawer' : 'Shift summary · read-only'}</span>
          <h2>{variant === 'current' ? 'Shift in progress' : `Shift opened ${formatDateTime(shift.openedAt)}`}</h2>
          <p className="fin-muted">
            Opened by {actorName(shift.openedByName, shift.openedBy)} on {formatDateTime(shift.openedAt)}
            {shift.closedAt ? ` · closed ${formatDateTime(shift.closedAt)} by ${actorName(shift.closedByName, shift.closedBy)}` : ''}
            {' · '}Shift ID <code>{shift.id.slice(0, 8)}</code>
          </p>
        </div>
        <div className="fin-summary-badges">
          <StatusPill tone={isOpen ? 'good' : 'neutral'}>{isOpen ? 'Open' : 'Closed'}</StatusPill>
          {!isOpen && variance !== null && (
            <StatusPill tone={varianceTone === 'good' ? 'good' : 'warn'}>{variance === 0 ? 'Balanced drawer' : 'Variance recorded'}</StatusPill>
          )}
          {!isOpen && shift.varianceStatus === 'pending_owner_acknowledgement' && <StatusPill tone="warn">Awaiting owner acknowledgement</StatusPill>}
          {!isOpen && shift.varianceStatus === 'acknowledged' && <StatusPill tone="good">Owner acknowledged</StatusPill>}
          {!isOpen && summary.correctionsCount > 0 && (
            <StatusPill tone="info">
              {summary.correctionsCount} post-close correction{summary.correctionsCount === 1 ? '' : 's'}
            </StatusPill>
          )}
          {summary.cogsRedacted && <StatusPill tone="info">COGS hidden for your role</StatusPill>}
        </div>
      </div>

      <div className="fin-kpi-grid" aria-label="Shift cash reconciliation">
        <div className="fin-kpi">
          <span className="fin-kpi-label">Opening cash</span>
          <strong className="fin-kpi-value">{formatPaise(summary.openingCashPaise)}</strong>
          <span className="fin-kpi-detail">Counted into the drawer when the shift opened.</span>
        </div>
        <div className="fin-kpi">
          <span className="fin-kpi-label">Net cash movements</span>
          <strong className={`fin-kpi-value ${summary.netCashMovementsPaise < 0 ? 'fin-neg' : ''}`}>{formatVariancePaise(summary.netCashMovementsPaise)}</strong>
          <span className="fin-kpi-detail">Cash sales and receipts less refunds, expenses and payouts.</span>
        </div>
        <div className="fin-kpi">
          <span className="fin-kpi-label">Expenses recorded</span>
          <strong className="fin-kpi-value">{formatPaise(summary.expensesTotalPaise)}</strong>
          <span className="fin-kpi-detail">
            {summary.expenses.length} expense {summary.expenses.length === 1 ? 'row' : 'rows'} attached to this shift.
          </span>
        </div>
        <div className="fin-kpi fin-kpi-accent">
          <span className="fin-kpi-label">Expected cash in drawer</span>
          <strong className="fin-kpi-value" data-testid="expected-cash">
            {formatPaise(summary.expectedCashPaise)}
          </strong>
          <span className="fin-kpi-detail">Opening cash + net cash movements. Pending digital is excluded.</span>
        </div>
      </div>

      <div className="fin-formula" role="note">
        <span className="fin-formula-eq">
          <span>Opening {formatPaise(reconciliation.openingCashPaise)}</span>
          <span aria-hidden="true">+</span>
          <span>Net movements {formatVariancePaise(reconciliation.netCashMovementsPaise)}</span>
          <span aria-hidden="true">=</span>
          <strong>Expected {formatPaise(summary.expectedCashPaise)}</strong>
        </span>
        <span className="fin-muted">When the shift closes, counted cash is compared against this expected amount and any difference needs a reason.</span>
      </div>

      {!isOpen && (
        <div className="fin-variance" aria-label="Closed shift variance">
          <div>
            <span className="fin-kpi-label">Counted cash</span>
            <strong>{formatPaise(summary.countedCashPaise)}</strong>
          </div>
          <div>
            <span className="fin-kpi-label">Expected cash</span>
            <strong>{formatPaise(summary.expectedCashPaise)}</strong>
          </div>
          <div>
            <span className="fin-kpi-label">Variance</span>
            <strong className={variance !== null && variance !== 0 ? 'fin-neg' : ''}>{formatVariancePaise(variance)}</strong>
          </div>
          <div className="fin-variance-reason">
            <span className="fin-kpi-label">Variance reason</span>
            <strong>{summary.varianceReason ?? (variance === 0 ? 'Not needed — drawer balanced' : 'Not recorded')}</strong>
          </div>
        </div>
      )}

      {reconciliation.postCloseChangeDetected && (
        <Alert tone="warning" title="Post-close records detected">
          {reconciliation.postCloseCashMovements} cash movement row(s) and {reconciliation.postCloseExpenseRows} expense row(s) were created after this shift closed. The closed figures above are
          the persisted close snapshot; review the audit register before making any correction through a linked adjustment.
        </Alert>
      )}

      <div className="fin-two-col">
        <section className="fin-block" aria-label="Tender totals">
          <div className="fin-block-head">
            <h3>Tender totals</h3>
            <span className="fin-muted">Shift sales only · pending digital is never treated as cash</span>
          </div>
          {summary.tenderTotals.length === 0 ? (
            <p className="fin-muted">No tenders were recorded against posted sales in this shift.</p>
          ) : (
            <div className="table-wrap">
              <table className="data-table fin-table">
                <thead>
                  <tr>
                    <th>Mode</th>
                    <th className="fin-num">Count</th>
                    <th className="fin-num">Confirmed</th>
                    <th className="fin-num">Pending</th>
                    <th className="fin-num">Failed</th>
                    <th className="fin-num">Refunded</th>
                    <th className="fin-num">Total</th>
                  </tr>
                </thead>
                <tbody>
                  {summary.tenderTotals.map((tender) => (
                    <tr key={tender.mode}>
                      <td>
                        <strong>{humanToken(tender.mode)}</strong>
                      </td>
                      <td className="fin-num">{formatCount(tender.count)}</td>
                      <td className="fin-num">{formatPaise(tender.confirmedPaise)}</td>
                      <td className="fin-num">{formatPaise(tender.pendingPaise)}</td>
                      <td className="fin-num">{formatPaise(tender.failedPaise)}</td>
                      <td className="fin-num">{formatPaise(tender.refundedPaise)}</td>
                      <td className="fin-num">
                        <strong>{formatPaise(tender.totalPaise)}</strong>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div className="fin-note-row">
            {summary.pendingDigital.count > 0 ? (
              <Alert tone="warning" title="Pending digital payments are excluded from expected cash">
                {formatPaise(summary.pendingDigitalPaise)} across {summary.pendingDigital.count} pending UPI/card tender(s) ({summary.pendingDigital.byMode.map((item) => `${humanToken(item.mode)} ${formatPaise(item.amountPaise)}`).join(', ')}). Confirm or fail
                them in the counter workflow before closing the day.
              </Alert>
            ) : (
              <p className="fin-muted">
                No pending UPI/card tenders on this shift. Pending digital is always excluded from expected cash and from settled collections.
              </p>
            )}
          </div>
        </section>

        <section className="fin-block" aria-label="Shift sales">
          <div className="fin-block-head">
            <h3>Sales recorded in this shift</h3>
            <span className="fin-muted">Posted, non-voided bills</span>
          </div>
          <dl className="fin-def-list">
            <div>
              <dt>Posted bills</dt>
              <dd>{formatCount(summary.salesCount)}</dd>
            </div>
            <div>
              <dt>Sales value (incl. GST)</dt>
              <dd>{formatPaise(summary.totalSalesPaise)}</dd>
            </div>
            <div>
              <dt>Taxable value</dt>
              <dd>{formatPaise(summary.sales.taxablePaise)}</dd>
            </div>
            <div>
              <dt>GST</dt>
              <dd>{formatPaise(summary.sales.cgstPaise + summary.sales.sgstPaise + summary.sales.igstPaise)}</dd>
            </div>
            <div>
              <dt>COGS</dt>
              <dd>{cogsVisible ? formatPaise(summary.sales.cogsPaise) : 'Hidden for your role'}</dd>
            </div>
            <div>
              <dt>Expenses matched to cash movements</dt>
              <dd>
                {reconciliation.expenseRowsMatchCashMovements ? (
                  <StatusPill tone="good">Reconciled</StatusPill>
                ) : (
                  <StatusPill tone="bad">Check required</StatusPill>
                )}
              </dd>
            </div>
          </dl>
          {!cogsVisible && (
            <p className="fin-muted fin-small">
              Cost of goods and margin on the shift report require the financial or profit report permission. They are omitted for your role, not shown as zero.
            </p>
          )}
        </section>
      </div>

      <div className="fin-two-col">
        <section className="fin-block" aria-label="Cash movements">
          <div className="fin-block-head">
            <h3>Cash movements</h3>
            <span className="fin-muted">{summary.cashMovements.length} row(s) · opening cash is included</span>
          </div>
          {summary.cashMovements.length === 0 ? (
            <p className="fin-muted">No cash movements have been recorded on this shift yet.</p>
          ) : (
            <div className="table-wrap fin-scroll">
              <table className="data-table fin-table">
                <thead>
                  <tr>
                    <th>Type</th>
                    <th>Note</th>
                    <th>Recorded</th>
                    <th className="fin-num">Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {summary.cashMovements.map((movement) => (
                    <tr key={movement.id}>
                      <td>
                        <StatusPill tone={movement.type === 'opening' ? 'neutral' : movement.amountPaise < 0 ? 'warn' : 'good'}>{humanToken(movement.type)}</StatusPill>
                      </td>
                      <td>{movement.note ?? '—'}</td>
                      <td>{formatDateTime(movement.createdAt)}</td>
                      <td className={`fin-num ${movement.amountPaise < 0 ? 'fin-neg' : ''}`}>{formatVariancePaise(movement.amountPaise)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {summary.cashByType.length > 0 && (
            <div className="fin-chip-row" aria-label="Cash by movement type">
              {summary.cashByType.map((entry) => (
                <span className="fin-chip" key={entry.type}>
                  {humanToken(entry.type)} · {formatCount(entry.count)} · {formatPaise(entry.amountPaise)}
                </span>
              ))}
            </div>
          )}
        </section>

        <section className="fin-block" aria-label="Shift expenses">
          <div className="fin-block-head">
            <h3>Expenses in this shift</h3>
            <span className="fin-muted">
              {summary.expenses.length} row(s) · {formatPaise(summary.expensesTotalPaise)}
            </span>
          </div>
          {summary.expenses.length === 0 ? (
            <p className="fin-muted">No expenses have been recorded against this shift.</p>
          ) : (
            <div className="table-wrap fin-scroll">
              <table className="data-table fin-table">
                <thead>
                  <tr>
                    <th>Category</th>
                    <th>Paid to</th>
                    <th>Note</th>
                    <th className="fin-num">Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {summary.expenses.map((expense) => (
                    <tr key={expense.id}>
                      <td>
                        <strong>{expense.category}</strong>
                      </td>
                      <td>{expense.paidTo ?? '—'}</td>
                      <td>{expense.note ?? '—'}</td>
                      <td className="fin-num fin-neg">{formatVariancePaise(-expense.amountPaise)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {shift.notes && (
            <p className="fin-muted fin-small">
              <strong>Shift note:</strong> {shift.notes}
            </p>
          )}
        </section>
      </div>
    </div>
  )
}
