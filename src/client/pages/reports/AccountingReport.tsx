import { useMemo, useState } from 'react'
import { api, errorMessage, formatDateTime } from '../../api'
import { Icon } from '../../components/Icons'
import { Alert, Field, Spinner, StatusPill } from '../../components/Ui'
import { formatCount, formatPaise } from '../../format'
import { MetricCard, ReportError, ReportLoading, ReportNote, reportUrl, useReport } from './common'

interface AccountRow {
  code: string
  name: string
  type: string
}

interface MappingRow {
  categoryKey: string
  categoryLabel: string
  accountCode: string
  accountName: string
  source: 'default' | 'store'
}

interface TrialRow {
  accountCode: string
  accountName: string
  accountType: string
  debitPaise: number
  creditPaise: number
  balancePaise: number
  balanceSide: 'debit' | 'credit' | 'zero'
}

interface ReconCheckRow {
  key: string
  label: string
  glPaise: number
  sourcePaise: number
  differencePaise: number
  reconciles: boolean
  basis: string
}

interface PeriodRow {
  period: string
  status: 'open' | 'closed'
  closedAt: string | null
  closedBy: string | null
  reopenedAt: string | null
  entryCount: number
  debitTotalPaise: number
  creditTotalPaise: number
  balanced: boolean
  unpostedSources: number
  unmappedExpenses: number
  isCurrent: boolean
  locked: boolean
  lockedByLaterClosedPeriod: boolean
}

interface JournalLine {
  lineNo: number
  accountCode: string
  accountName: string
  accountType: string
  debitPaise: number
  creditPaise: number
  partyType: string | null
  partyName: string | null
  description: string | null
}

interface JournalEntry {
  id: string
  entryNo: string
  entryDate: string
  period: string
  sourceType: string
  sourceRef: string | null
  description: string
  reversesEntryId: string | null
  debitTotalPaise: number
  creditTotalPaise: number
  lines: JournalLine[]
}

interface UnmappedCategory {
  category: string
  categoryKey: string
  count: number
  totalPaise: number
  expenseIds: string[]
}

interface Overview {
  generatedAt: string
  businessDate: string
  asOf: string
  period: string
  periodFilter: string | null
  periodStatus: 'open' | 'closed'
  /** True when the as-of period is at or before the latest closed period (new journals are blocked). */
  periodLocked: boolean
  closedThrough: string | null
  chartOfAccounts: AccountRow[]
  mappings: MappingRow[]
  mappingAccounts: Array<{ code: string; name: string }>
  journalSummary: { entryCount: number; lineCount: number; firstEntryDate: string | null; lastEntryDate: string | null }
  journals: { items: JournalEntry[]; total: number; limit: number; note: string }
  trialBalance: {
    asOf: string
    rows: TrialRow[]
    totals: { debitPaise: number; creditPaise: number; differencePaise: number; accountsWithActivity: number }
    balanced: boolean
    entryCount: number
    lineCount: number
    integrity: { ok: boolean; unbalancedEntries: Array<Record<string, unknown>> }
  }
  reconciliation: { asOf: string; checks: ReconCheckRow[]; reconciles: boolean; unreconciled: string[]; basis: Record<string, string>; definitions: Record<string, string> }
  periods: PeriodRow[]
  posting: {
    unpostedSources: { count: number; bySourceType: Record<string, number>; items: Array<{ sourceType: string; sourceRef: string | null; entryDate: string; period: string }> }
    unmappedExpenses: { count: number; totalPaise: number; categories: UnmappedCategory[] }
    closedPeriodsBlocking: string[]
    closedThrough?: string | null
  }
  definitions: Record<string, string>
  limitations: string[]
}

type Feedback = { tone: 'success' | 'error' | 'warning' | 'info'; title: string; message: string }

export default function AccountingReport({
  date,
  refreshKey,
  canExport,
  canManage,
  canReopen,
}: {
  date: string
  refreshKey: number
  canExport: boolean
  canManage: boolean
  canReopen: boolean
}) {
  const url = useMemo(() => (date ? reportUrl('/accounting/overview', { asOf: date }) : null), [date])
  const { state, reload } = useReport<Overview>(url, refreshKey)
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [categoryChoice, setCategoryChoice] = useState<Record<string, string>>({})
  const [newCategory, setNewCategory] = useState('')
  const [newCategoryAccount, setNewCategoryAccount] = useState('5100')

  if ((state.status === 'loading' || state.status === 'idle') && !state.data) return <ReportLoading label="Loading accounting journals, trial balance and reconciliation…" />
  if (state.status === 'error' && !state.data) return <ReportError title="Accounting journals and trial balance could not be loaded" state={state} onRetry={reload} />
  if (!state.data) return null
  const data = state.data
  const balanced = data.trialBalance.balanced
  const reconciled = data.reconciliation.reconciles
  const unposted = data.posting.unpostedSources
  const unmapped = data.posting.unmappedExpenses
  const exportBlocked = unposted.count > 0 || unmapped.count > 0
  const unreconciled = data.reconciliation.checks.filter((check) => !check.reconciles)

  const act = async (work: () => Promise<Feedback>) => {
    if (busy) return
    setBusy(true)
    setFeedback(null)
    try {
      const next = await work()
      setFeedback(next)
      reload()
    } catch (error) {
      setFeedback({ tone: 'error', title: 'Accounting action failed', message: errorMessage(error) })
    } finally {
      setBusy(false)
    }
  }

  const postMissing = () =>
    act(async () => {
      const res = await api<{ postedEntries: number; postedBySourceType: Record<string, number>; unmappedExpenses: { count: number; totalPaise: number } }>('/accounting/post', { method: 'POST', body: { asOf: date } })
      if (res.postedEntries === 0) {
        return { tone: 'info', title: 'No missing journals', message: res.unmappedExpenses.count > 0 ? 'Every mapped source is journaled. Unmapped expense categories still need a mapping before they can be posted.' : 'Every committed source up to this date is already journaled.' }
      }
      const breakdown = Object.entries(res.postedBySourceType).map(([type, count]) => `${count} ${type.replace(/_/g, ' ')}`).join(', ')
      return {
        tone: res.unmappedExpenses.count > 0 ? 'warning' : 'success',
        title: `Posted ${res.postedEntries} journal ${res.postedEntries === 1 ? 'entry' : 'entries'}`,
        message: `${breakdown}.${res.unmappedExpenses.count > 0 ? ` ${res.unmappedExpenses.count} unmapped expense categor${res.unmappedExpenses.count === 1 ? 'y is' : 'ies are'} still waiting for a mapping (${formatPaise(res.unmappedExpenses.totalPaise)}).` : ''}`,
      }
    })

  const mapCategory = (category: UnmappedCategory, accountCode: string) =>
    act(async () => {
      await api('/accounting/mappings', { method: 'PUT', body: { category: category.category, accountCode } })
      return { tone: 'success', title: 'Expense category mapped', message: `“${category.category}” now posts to ${accountCode}. Post missing journals to include its ${formatPaise(category.totalPaise)}; already-posted journals are not rewritten.` }
    })

  const addMapping = () =>
    act(async () => {
      if (!newCategory.trim()) return { tone: 'warning', title: 'Category required', message: 'Enter the expense category text you want to map.' }
      await api('/accounting/mappings', { method: 'PUT', body: { category: newCategory.trim(), accountCode: newCategoryAccount } })
      const label = newCategory.trim()
      setNewCategory('')
      return { tone: 'success', title: 'Expense category mapped', message: `“${label}” now posts to ${newCategoryAccount}.` }
    })

  const closePeriod = (period: string) =>
    act(async () => {
      const res = await api<{ period: string; alreadyClosed?: boolean }>(`/accounting/periods/${period}/close`, { method: 'POST', body: {} })
      return { tone: 'success', title: `Period ${res.period} closed`, message: res.alreadyClosed ? 'The period was already closed.' : 'New journals dated in this period are now blocked until a period reopen (owner only).' }
    })

  const reopenPeriod = (period: string) =>
    act(async () => {
      const res = await api<{ period: string; alreadyOpen?: boolean }>(`/accounting/periods/${period}/reopen`, { method: 'POST', body: {} })
      return { tone: 'info', title: `Period ${res.period} reopened`, message: res.alreadyOpen ? 'The period was already open.' : 'Late sources dated in this period can now be journaled again. Re-close the period after posting.' }
    })

  const xlsxHref = reportUrl('/accounting/export', { format: 'xlsx', asOf: date })
  const journalCsvHref = reportUrl('/accounting/export', { format: 'csv', report: 'journals', asOf: date })
  const tbCsvHref = reportUrl('/accounting/export', { format: 'csv', report: 'trial-balance', asOf: date })
  const newestFirst = [...data.journals.items].sort((a, b) => b.entryDate.localeCompare(a.entryDate) || b.entryNo.localeCompare(a.entryNo))

  return (
    <div className="rpt-report acct-report" data-testid="report-accounting">
      <div className="rpt-report-head">
        <div>
          <span className="eyebrow">FIN-06 · Accounting journals, trial balance &amp; accountant export</span>
          <h2>Accounting journals — as of {formatDateTime(`${date}T00:00:00.000Z`).replace(/,.*$/, '')}</h2>
          <p className="rpt-lede">
            Balanced double-entry journals generated idempotently from committed sales, purchases, returns, voids, receipts, payments, expenses, stock counts, shift variances and corrections. The
            trial balance and every control account are reconciled to the source ledgers and reports; the accountant workbook is blocked while any source is unposted or any expense category is
            unmapped.
          </p>
        </div>
        <div className="rpt-head-actions">
          <StatusPill tone={balanced ? 'good' : 'bad'}>{balanced ? 'Trial balance balanced' : 'Trial balance unbalanced'}</StatusPill>
          <StatusPill tone={reconciled ? 'good' : 'warn'}>{reconciled ? 'Controls reconcile' : `${formatCount(unreconciled.length)} control difference(s)`}</StatusPill>
          <StatusPill tone={data.periodStatus === 'closed' || data.periodLocked ? 'info' : 'neutral'}>
            {data.periodStatus === 'closed'
              ? `Period ${data.period} closed`
              : data.periodLocked
                ? `Period ${data.period} locked (closed through ${data.closedThrough})`
                : `Period ${data.period} open`}
          </StatusPill>
          {canExport && !exportBlocked && (
            <>
              <a className="btn btn-primary btn-sm rpt-csv" href={xlsxHref} download data-testid="accounting-export-xlsx">
                <Icon name="download" size={15} /> Accountant workbook (XLSX)
              </a>
              <a className="btn btn-secondary btn-sm rpt-csv" href={journalCsvHref} download data-testid="accounting-export-csv">
                <Icon name="download" size={15} /> Journal register CSV
              </a>
              <a className="btn btn-secondary btn-sm rpt-csv" href={tbCsvHref} download data-testid="accounting-export-tb-csv">
                <Icon name="download" size={15} /> Trial balance CSV
              </a>
            </>
          )}
          {canExport && exportBlocked && <span className="acct-export-locked" data-testid="accounting-export-locked"><Icon name="lock" size={14} /> Export unlocks after missing journals are posted and categories mapped</span>}
          {!canExport && <span className="acct-export-locked" data-testid="accounting-export-forbidden"><Icon name="lock" size={14} /> Export needs report.export</span>}
        </div>
      </div>

      {feedback && (
        <Alert tone={feedback.tone} title={feedback.title} onDismiss={() => setFeedback(null)}>
          {feedback.message}
        </Alert>
      )}
      {state.status === 'error' && state.data && <Alert tone="error" title="Refresh failed">Showing the last loaded accounting view; {state.error}</Alert>}

      {unposted.count > 0 && (
        <Alert tone="warning" title={`${unposted.count} committed source${unposted.count === 1 ? '' : 's'} not journaled yet`}>
          {Object.entries(unposted.bySourceType).map(([type, count]) => `${count} ${type.replace(/_/g, ' ')}`).join(' · ')}. Until they are journaled the trial balance and control accounts are incomplete, so the
          accountant export is blocked.
          {canManage ? (
            <div className="rpt-alert-actions">
              <button type="button" className="btn btn-primary btn-sm" onClick={() => void postMissing()} disabled={busy} data-testid="accounting-post-button">
                {busy ? <Spinner size={14} /> : <Icon name="check" size={15} />} Post missing journals
              </button>
            </div>
          ) : (
            <span> Posting requires <code>accounting.manage</code> (owner or accountant).</span>
          )}
        </Alert>
      )}
      {unmapped.count > 0 && (
        <Alert tone="warning" title={`${unmapped.count} expense row${unmapped.count === 1 ? '' : 's'} need an account mapping (${formatPaise(unmapped.totalPaise)})`}>
          No journal has been guessed or posted with a suspense account for these rows. Map each category to an operating expense account below, then post missing journals. The export stays blocked until both are
          done.
        </Alert>
      )}
      {!reconciled && unposted.count === 0 && unmapped.count === 0 && (
        <Alert tone="error" title="Control accounts do not reconcile">
          {unreconciled.map((check) => `${check.label}: GL ${formatPaise(check.glPaise)} vs source ${formatPaise(check.sourcePaise)} (difference ${formatPaise(check.differencePaise)})`).join(' · ')}. Review the reconciliation section and
          posted source documents before exporting.
        </Alert>
      )}
      {balanced && reconciled && unposted.count === 0 && unmapped.count === 0 && (
        <Alert tone="success" title="Books are in balance and reconcile">
          Debits equal credits at {formatPaise(data.trialBalance.totals.debitPaise)}; all {data.reconciliation.checks.length} control checks agree with the source ledgers/reports and no committed source is left unjournaled.
        </Alert>
      )}

      <div className="stat-grid rpt-metrics" aria-label="Accounting summary">
        <MetricCard label="Journal entries" value={formatCount(data.journalSummary.entryCount)} detail={`${formatCount(data.journalSummary.lineCount)} lines · periods ${data.periods[0]?.period ?? '—'} to ${data.periods[data.periods.length - 1]?.period ?? '—'}`} icon="reports" tone="neutral" />
        <MetricCard label="Total debits" value={formatPaise(data.trialBalance.totals.debitPaise)} detail={`${data.trialBalance.totals.accountsWithActivity} accounts with activity · as of ${data.trialBalance.asOf}`} icon="invoices" tone={balanced ? 'good' : 'warn'} />
        <MetricCard label="Total credits" value={formatPaise(data.trialBalance.totals.creditPaise)} detail={`Difference ${formatPaise(data.trialBalance.totals.differencePaise)} · each entry debit = credit`} icon="reports" tone={balanced ? 'good' : 'warn'} />
        <MetricCard label="Control accounts" value={`${data.reconciliation.checks.filter((check) => check.reconciles).length} / ${data.reconciliation.checks.length}`} detail={reconciled ? 'Cash, parties, inventory, GST, revenue, COGS & digital shortfall agree with source' : `${unreconciled.length} check(s) differ — see below`} icon="shield" tone={reconciled ? 'good' : 'warn'} />
      </div>

      <section className="panel rpt-panel" aria-label="Trial balance" data-testid="accounting-trial-balance">
        <div className="rpt-panel-head">
          <div>
            <span className="eyebrow">Double-entry · cumulative as of {data.trialBalance.asOf}</span>
            <h3>Trial balance</h3>
            <p className="panel-sub">
              Every posted journal entry up to the as-of date. Debit and credit columns include all activity; balance = debit − credit. A positive balance is a debit balance, a negative balance a credit balance.
            </p>
          </div>
          <StatusPill tone={balanced ? 'good' : 'bad'}>{balanced ? `Balanced · ${formatCount(data.trialBalance.entryCount)} entries` : 'Unbalanced'}</StatusPill>
        </div>
        {data.trialBalance.rows.length === 0 ? (
          <div className="rpt-empty" role="status">
            <span className="rpt-empty-icon"><Icon name="reports" size={24} /></span>
            <strong>No journals have been posted yet</strong>
            <p>{canManage ? 'Use “Post missing journals” above to generate journals from committed sources.' : 'Ask the owner or accountant to post journals from committed sources.'}</p>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="data-table fin-table acct-tb-table">
              <thead>
                <tr>
                  <th>Code</th>
                  <th>Account</th>
                  <th>Type</th>
                  <th className="fin-num">Debit</th>
                  <th className="fin-num">Credit</th>
                  <th className="fin-num">Balance</th>
                </tr>
              </thead>
              <tbody>
                {data.trialBalance.rows.map((row) => (
                  <tr key={row.accountCode}>
                    <td><code>{row.accountCode}</code></td>
                    <td><strong>{row.accountName}</strong></td>
                    <td><span className="acct-type">{row.accountType}</span></td>
                    <td className="fin-num">{row.debitPaise === 0 ? '—' : formatPaise(row.debitPaise)}</td>
                    <td className="fin-num">{row.creditPaise === 0 ? '—' : formatPaise(row.creditPaise)}</td>
                    <td className={`fin-num ${row.balancePaise < 0 ? 'acct-credit' : ''}`}>
                      {row.balancePaise === 0 ? formatPaise(0) : `${row.balancePaise > 0 ? 'Dr ' : 'Cr '}${formatPaise(Math.abs(row.balancePaise))}`}
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <td colSpan={3}><strong>TOTAL</strong></td>
                  <td className="fin-num"><strong>{formatPaise(data.trialBalance.totals.debitPaise)}</strong></td>
                  <td className="fin-num"><strong>{formatPaise(data.trialBalance.totals.creditPaise)}</strong></td>
                  <td className="fin-num"><strong>{formatPaise(data.trialBalance.totals.differencePaise)}</strong></td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}
        <ReportNote>
          {data.trialBalance.integrity.ok
            ? 'Integrity check passed: every journal entry header equals the sum of its lines and debit_total = credit_total.'
            : `${data.trialBalance.integrity.unbalancedEntries.length} journal entr${data.trialBalance.integrity.unbalancedEntries.length === 1 ? 'y is' : 'ies are'} out of balance — do not export until corrected.`}{' '}
          Opening stock/cash/party balances are journaled against 3000 Opening Balance Equity; purchases with rejected/short goods or shipping differences use 5250; sale/purchase round-off and paise rounding use 5900.
        </ReportNote>
      </section>

      <section className="panel rpt-panel" aria-label="Reconciliation to source reports" data-testid="accounting-reconciliation">
        <div className="rpt-panel-head">
          <div>
            <span className="eyebrow">Control account ↔ source ledger/report · as of {data.reconciliation.asOf}</span>
            <h3>Reconciliation to source transactions</h3>
            <p className="panel-sub">Each control account is compared with the authoritative source report/ledger at the same date. A difference means journals and sources disagree — post missing journals or review the source before export.</p>
          </div>
          <StatusPill tone={reconciled ? 'good' : 'warn'}>{reconciled ? 'All controls agree' : `${unreconciled.length} difference(s)`}</StatusPill>
        </div>
        <div className="table-wrap">
          <table className="data-table fin-table acct-recon-table">
            <thead>
              <tr>
                <th>Control account</th>
                <th className="fin-num">GL balance</th>
                <th className="fin-num">Source / report</th>
                <th className="fin-num">Difference</th>
                <th>Result</th>
                <th>Source basis</th>
              </tr>
            </thead>
            <tbody>
              {data.reconciliation.checks.map((check) => (
                <tr key={check.key} className={check.reconciles ? undefined : 'acct-recon-bad'} data-testid={`accounting-recon-${check.key}`}>
                  <td><strong>{check.label}</strong></td>
                  <td className="fin-num">{formatPaise(check.glPaise)}</td>
                  <td className="fin-num">{formatPaise(check.sourcePaise)}</td>
                  <td className={`fin-num ${check.differencePaise === 0 ? '' : 'fin-neg'}`}>{formatPaise(check.differencePaise)}</td>
                  <td>{check.reconciles ? <StatusPill tone="good">Reconciles</StatusPill> : <StatusPill tone="bad">Difference</StatusPill>}</td>
                  <td className="acct-basis">{check.basis}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <ReportNote>
          {data.reconciliation.basis.period} {data.reconciliation.basis.tax} {data.reconciliation.basis.inventory} {data.reconciliation.basis.unposted}
        </ReportNote>
        <ReportNote>{data.reconciliation.definitions.adjustments}</ReportNote>
      </section>

      {(unmapped.count > 0 || canManage) && (
        <section className="panel rpt-panel" aria-label="Expense category mapping" data-testid="accounting-mappings">
          <div className="rpt-panel-head">
            <div>
              <span className="eyebrow">Chart of accounts · category mapping</span>
              <h3>Expense category mapping</h3>
              <p className="panel-sub">
                Free-text expense categories resolve to operating expense accounts 5100–5195. Built-in defaults cover common categories; add or override a mapping here. A mapping change affects only
                expenses not yet journaled — posted journals are append-only and are never reclassified.
              </p>
            </div>
            <StatusPill tone={unmapped.count > 0 ? 'warn' : 'good'}>{unmapped.count > 0 ? `${unmapped.count} unmapped` : 'All expense categories mapped'}</StatusPill>
          </div>
          {unmapped.categories.length > 0 && (
            <div className="acct-unmapped" data-testid="accounting-unmapped">
              <h4>Needs mapping before export</h4>
              {unmapped.categories.map((category) => {
                const choice = categoryChoice[category.categoryKey] ?? '5100'
                return (
                  <div key={category.categoryKey} className="acct-map-row" data-testid={`accounting-unmapped-${category.categoryKey}`}>
                    <div className="acct-map-label">
                      <strong>{category.category}</strong>
                      <span className="fin-muted fin-small">{category.count} row{category.count === 1 ? '' : 's'} · {formatPaise(category.totalPaise)} · no account mapping</span>
                    </div>
                    {canManage ? (
                      <>
                        <div className="field acct-map-select">
                          <label htmlFor={`map-${category.categoryKey}`}>Account for {category.category}</label>
                          <select id={`map-${category.categoryKey}`} value={choice} onChange={(event) => setCategoryChoice((current) => ({ ...current, [category.categoryKey]: event.target.value }))}>
                            {data.mappingAccounts.map((account) => (
                              <option key={account.code} value={account.code}>{account.code} · {account.name}</option>
                            ))}
                          </select>
                        </div>
                        <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void mapCategory(category, choice)}>
                          Map category
                        </button>
                      </>
                    ) : (
                      <span className="fin-muted fin-small">Mapping requires <code>accounting.manage</code> (owner or accountant).</span>
                    )}
                  </div>
                )
              })}
            </div>
          )}
          {canManage && (
            <div className="acct-map-new">
              <Field label="Map another expense category" name="newExpenseCategory" value={newCategory} onChange={setNewCategory} placeholder="e.g. Window cleaning" maxLength={80} />
              <div className="field">
                <label htmlFor="new-expense-account">Expense account</label>
                <select id="new-expense-account" value={newCategoryAccount} onChange={(event) => setNewCategoryAccount(event.target.value)}>
                  {data.mappingAccounts.map((account) => (
                    <option key={account.code} value={account.code}>{account.code} · {account.name}</option>
                  ))}
                </select>
              </div>
              <button type="button" className="btn btn-secondary btn-sm" disabled={busy || !newCategory.trim()} onClick={() => void addMapping()} data-testid="accounting-add-mapping">
                Add mapping
              </button>
            </div>
          )}
          <details className="acct-map-list">
            <summary>Effective category mappings ({data.mappings.length}) — {data.mappings.filter((mapping) => mapping.source === 'store').length} store override(s)</summary>
            <div className="table-wrap">
              <table className="data-table fin-table">
                <thead>
                  <tr><th>Category</th><th>Account</th><th>Source</th></tr>
                </thead>
                <tbody>
                  {data.mappings.map((mapping) => (
                    <tr key={`${mapping.categoryKey}-${mapping.source}`}>
                      <td>{mapping.categoryLabel}</td>
                      <td><code>{mapping.accountCode}</code> · {mapping.accountName}</td>
                      <td>{mapping.source === 'store' ? <StatusPill tone="info">Store override</StatusPill> : <span className="fin-muted">Default</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
          <ReportNote>Unmapped expenses are never posted as incomplete journals or to a suspense account. The trial balance and reconciliation expose the gap; posting, period close and export stay blocked until the category is mapped.</ReportNote>
        </section>
      )}

      {data.periods.length > 0 && (
        <section className="panel rpt-panel" aria-label="Accounting periods" data-testid="accounting-periods">
          <div className="rpt-panel-head">
            <div>
              <span className="eyebrow">Accounting period handling</span>
              <h3>Accounting periods</h3>
              <p className="panel-sub">
                Periods are calendar months of entry date. Closing requires every source up to period end journaled and mapped, a balanced trial balance and reconciled controls. Closing sets a frontier: new journals dated
                in the closed period or any earlier month are refused until the owner reopens; an earlier month cannot be reopened while a later period is closed. Reopen requires <code>store.manage</code> (owner only).
              </p>
            </div>
            <StatusPill tone={data.periodStatus === 'closed' || data.periodLocked ? 'info' : 'neutral'}>
              {data.periodStatus === 'closed'
                ? 'Current period closed'
                : data.periodLocked
                  ? `Current period locked (closed through ${data.closedThrough})`
                  : 'Current period open'}
            </StatusPill>
          </div>
          <div className="table-wrap">
            <table className="data-table fin-table acct-periods-table">
              <thead>
                <tr>
                  <th>Period</th>
                  <th>Status</th>
                  <th className="fin-num">Entries</th>
                  <th className="fin-num">Debit</th>
                  <th className="fin-num">Credit</th>
                  <th className="fin-num">Unposted</th>
                  <th className="fin-num">Unmapped</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {[...data.periods].reverse().map((period) => (
                  <tr key={period.period} data-testid={`accounting-period-${period.period}`}>
                    <td><strong>{period.period}</strong>{period.isCurrent ? <span className="fin-cell-sub">Current business month</span> : null}</td>
                    <td>
                      {period.status === 'closed' ? (
                        <StatusPill tone="info">Closed</StatusPill>
                      ) : period.locked ? (
                        <StatusPill tone="warn">Locked</StatusPill>
                      ) : (
                        <StatusPill tone="good">Open</StatusPill>
                      )}
                      {period.lockedByLaterClosedPeriod && <span className="fin-cell-sub">Locked by later closed period {data.closedThrough}</span>}
                    </td>
                    <td className="fin-num">{formatCount(period.entryCount)}</td>
                    <td className="fin-num">{formatPaise(period.debitTotalPaise)}</td>
                    <td className="fin-num">{formatPaise(period.creditTotalPaise)}</td>
                    <td className={`fin-num ${period.unpostedSources > 0 ? 'fin-neg' : ''}`}>{period.unpostedSources}</td>
                    <td className={`fin-num ${period.unmappedExpenses > 0 ? 'fin-neg' : ''}`}>{period.unmappedExpenses}</td>
                    <td>
                      <div className="acct-period-actions">
                        {period.status === 'open' && !period.locked && canManage && (
                          <button type="button" className="btn btn-secondary btn-xs" disabled={busy} onClick={() => void closePeriod(period.period)} data-testid={`accounting-close-${period.period}`}>
                            Close period {period.period}
                          </button>
                        )}
                        {period.status === 'open' && period.locked && (
                          <span className="fin-muted fin-small">
                            Locked by closed period {data.closedThrough} — {canReopen ? 'reopen the later closed period first' : 'owner must reopen the later closed period first'}
                          </span>
                        )}
                        {period.status === 'closed' && canReopen && !period.lockedByLaterClosedPeriod && (
                          <button type="button" className="btn btn-secondary btn-xs" disabled={busy} onClick={() => void reopenPeriod(period.period)} data-testid={`accounting-reopen-${period.period}`}>
                            Reopen period {period.period}
                          </button>
                        )}
                        {period.status === 'closed' && period.lockedByLaterClosedPeriod && (
                          <span className="fin-muted fin-small">Reopen later closed period {data.closedThrough} first</span>
                        )}
                        {period.status === 'closed' && !canReopen && !period.lockedByLaterClosedPeriod && <span className="fin-muted fin-small">Reopen: owner only</span>}
                        {period.status === 'open' && !canManage && !period.locked && <span className="fin-muted fin-small">Close: owner/accountant</span>}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {data.closedThrough && (
            <ReportNote>
              <strong>Closed-period frontier: {data.closedThrough}.</strong> New journals dated in {data.closedThrough} or any earlier month are refused with PERIOD_CLOSED (no partial writes), even when an earlier month has no row here. Reopening an earlier month is refused while a later closed period exists (REOPEN_LATER_CLOSED_FIRST): the owner reopens the latest closed period first, then earlier months. Closing an older month while a later closed period exists is allowed once all its sources are journaled.
            </ReportNote>
          )}
          {data.periodLocked && data.periodStatus !== 'closed' && (
            <ReportNote>Books as of {data.asOf} are locked because a later period ({data.closedThrough}) is closed. Read views, trial balance and exports remain available; posting new journals into {data.period} requires reopening the later closed period first.</ReportNote>
          )}
        </section>
      )}

      <section className="panel rpt-panel" aria-label="Journal register" data-testid="accounting-journals">
        <div className="rpt-panel-head">
          <div>
            <span className="eyebrow">Journal register · newest first</span>
            <h3>Journals</h3>
            <p className="panel-sub">
              {formatCount(data.journals.total)} journal entr{data.journals.total === 1 ? 'y' : 'ies'} up to {data.asOf}; showing the {Math.min(newestFirst.length, data.journals.limit)} newest. Source documents remain
              authoritative; entries are append-only and linked (a sale void references the original sale entry; a return references its sale).
            </p>
          </div>
          <StatusPill tone="neutral">{formatCount(data.journals.total)} entries</StatusPill>
        </div>
        {newestFirst.length === 0 ? (
          <div className="rpt-empty" role="status">
            <span className="rpt-empty-icon"><Icon name="invoices" size={24} /></span>
            <strong>No journals yet</strong>
            <p>{canManage ? 'Post missing journals to generate balanced entries from committed sources.' : 'Ask the owner or accountant to post journals.'}</p>
          </div>
        ) : (
          <div className="acct-journal-list">
            {newestFirst.map((entry, index) => (
              <details key={entry.id} className="acct-journal" open={index < 3} data-testid="accounting-journal-entry">
                <summary>
                  <span className="acct-journal-no">{entry.entryNo}</span>
                  <span className="acct-journal-date">{formatDateTime(`${entry.entryDate}T00:00:00.000Z`).replace(/,.*$/, '')}</span>
                  <span className="acct-journal-src">{entry.sourceType.replace(/_/g, ' ')}{entry.sourceRef ? ` · ${entry.sourceRef}` : ''}</span>
                  <span className="acct-journal-desc">{entry.description}</span>
                  <span className="acct-journal-total">{formatPaise(entry.debitTotalPaise)}</span>
                </summary>
                <div className="table-wrap">
                  <table className="data-table fin-table acct-lines-table">
                    <thead>
                      <tr><th>#</th><th>Account</th><th>Party</th><th>Description</th><th className="fin-num">Debit</th><th className="fin-num">Credit</th></tr>
                    </thead>
                    <tbody>
                      {entry.lines.map((line) => (
                        <tr key={line.lineNo}>
                          <td>{line.lineNo}</td>
                          <td><code>{line.accountCode}</code> {line.accountName}</td>
                          <td>{line.partyName ?? (line.partyType ? '—' : '')}</td>
                          <td>{line.description ?? ''}</td>
                          <td className="fin-num">{line.debitPaise === 0 ? '—' : formatPaise(line.debitPaise)}</td>
                          <td className="fin-num">{line.creditPaise === 0 ? '—' : formatPaise(line.creditPaise)}</td>
                        </tr>
                      ))}
                    </tbody>
                    <tfoot>
                      <tr>
                        <td colSpan={4}><strong>Entry total</strong>{entry.reversesEntryId ? ' · linked reversal entry' : ''}</td>
                        <td className="fin-num"><strong>{formatPaise(entry.debitTotalPaise)}</strong></td>
                        <td className="fin-num"><strong>{formatPaise(entry.creditTotalPaise)}</strong></td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
              </details>
            ))}
          </div>
        )}
        <ReportNote>{data.journals.note}</ReportNote>
      </section>

      <details className="panel rpt-panel acct-about">
        <summary><Icon name="info" size={15} /> Accounting policies, definitions &amp; limitations (FIN-06 POC)</summary>
        <div className="acct-about-body">
          {Object.entries(data.definitions).map(([key, value]) => (
            <p key={key}><strong>{key}:</strong> {value}</p>
          ))}
          <h4>Limitations</h4>
          <ul>
            {data.limitations.map((limitation) => <li key={limitation}>{limitation}</li>)}
          </ul>
          <p className="fin-muted fin-small">Generated {formatDateTime(data.generatedAt)} · as of {data.asOf} · all amounts in Indian rupees (integer paise in the data). This is a local accounting record for an accountant's review, not a statutory filing.</p>
        </div>
      </details>
    </div>
  )
}
