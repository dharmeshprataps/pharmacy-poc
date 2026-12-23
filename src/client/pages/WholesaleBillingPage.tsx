import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import type { StoreSummary, User } from '../api'
import { ApiError, api, errorCode, errorMessage } from '../api'
import { Icon } from '../components/Icons'
import { Alert, PageHeader, StatusPill } from '../components/Ui'
import { formatMoney, modeLabel, newIdempotencyKey, parseRupeesToPaise } from '../pos'

/**
 * STK-01 — keyboard-first wholesale billing on /billing?mode=wholesale.
 *
 * The explicit wholesale mode never touches the retail cart/offer flow: the operator
 * selects a saved party, adds products, and the server resolves the effective-dated
 * PTR / approved wholesale rate / party price rule (or a permissioned manual override
 * with a reason). Paid qty + free qty are driven by an explicitly selected approved
 * trade scheme — free goods are never added silently. The quote shows the rate basis /
 * rule badge, scheme multiple, paid/free/total physical units and what blocks posting
 * (unresolved rate, unconfigured synthetic scheme GST policy, credit limit, stock, Rx).
 */
interface WholesaleBillingProps {
  user: User
  store: StoreSummary
  navigate: (to: string) => void
}

interface SellUnit {
  code: string
  label: string
  factorToBase: number
  canSell: boolean
  isDefaultSale: boolean
}
interface ProductSearchItem {
  id: string
  skuCode: string
  name: string
  strength: string | null
  totalSaleable?: number
}
interface ProductDetail {
  product: { id: string; name: string; strength: string | null; packLabel: string; baseUnitLabel: string }
  units: SellUnit[]
  stockSummary: { totalSaleableBase: number; lots: Array<{ balances?: { saleable?: number } }> }
}
interface CustomerOption {
  id: string
  name: string
  phone: string | null
  customerCategory?: string | null
  creditLimitPaise?: number
}
interface EligibleScheme {
  id: string
  code: string
  name: string
  applyUnitCode: string
  paidQtyUnits: number
  freeQtyUnits: number
  computedFreeQtyUnits: number
  multiples: number
  why: string
  policyBlocked: boolean
}
interface WholesaleQuoteLine {
  lineIndex: number
  basis: string
  basisLabel: string
  rule: { id: string; code: string; name: string; basis: string; ratePaise: number; rateUnitCode: string; discountBp: number } | null
  unitPricePaise: number
  paidQtyUnits: number
  freeQtyUnits: number
  paidQtyBase: number
  freeQtyBase: number
  totalQtyBase: number
  ruleDiscountPaise: number
  scheme: { id: string; code: string; name: string; paidQtyUnits: number; freeQtyUnits: number; applyUnitCode: string } | null
  eligibleSchemes: EligibleScheme[]
  override: { reason: string; by: string } | null
  why: string
}
interface WholesaleQuoteResponse {
  totals: { grossPaise: number; discountPaise: number; offerDiscountPaise: number; taxablePaise: number; cgstPaise: number; sgstPaise: number; igstPaise: number; roundoffPaise: number; totalPaise: number }
  lines: Array<{ index: number; unitPricePaise: number; grossPaise: number; discountPaise?: number; lineTotalPaise: number }>
  warnings: Array<{ code: string; message: string }>
  discount: { requiresOverride: boolean; violations: Array<{ message: string }> }
  rx: { ok: boolean; error: { code: string; message: string } | null }
  wholesale: {
    saleMode: 'wholesale'
    policy: { configured: boolean; schemeGstPolicy: string | null; policyReference: string | null; message: string }
    lines: WholesaleQuoteLine[]
    totals: { billableQtyUnits: number; freeQtyUnits: number; totalPhysicalQtyBase: number; billableQtyBase: number; freeQtyBase: number }
  }
}
interface WholesaleSaleResult {
  sale: { id: string; invoice_no: string; total_paise: number; gross_paise: number; discount_paise: number; taxable_paise: number; cogs_paise: number; sale_mode?: string }
  lines: Array<{ id: string; product: { name?: string }; qty_units: number; free_qty_units: number; price_basis?: string; price_rule_code?: string; trade_scheme_code?: string; unit_price_paise: number; line_total_paise: number }>
  wholesale?: { saleMode: string; policy: string | null; policyReference: string | null } | null
}
interface WholesaleLine {
  key: string
  productId: string
  name: string
  skuCode: string
  units: SellUnit[]
  unitCode: string
  qty: string
  rate: string
  free: string
  discount: string
  schemeId: string
  overrideReason: string
  stockBase: number
}

function unitLabel(line: WholesaleLine, code: string): string {
  return line.units.find((u) => u.code === code)?.label ?? code
}

export default function WholesaleBillingPage({ user, store, navigate }: WholesaleBillingProps) {
  const canOverride = user.permissions.includes('wholesale.override')
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<ProductSearchItem[]>([])
  const [searchState, setSearchState] = useState<'idle' | 'loading' | 'done' | 'error'>('idle')
  const [searchError, setSearchError] = useState('')
  const [customers, setCustomers] = useState<CustomerOption[]>([])
  const [customerId, setCustomerId] = useState('')
  const [prescriptionId, setPrescriptionId] = useState('')
  const [roundOff, setRoundOff] = useState(false)
  const [cart, setCart] = useState<WholesaleLine[]>([])
  const [quote, setQuote] = useState<WholesaleQuoteResponse | null>(null)
  /**
   * Last successful quote kept ONLY as row context (eligible scheme list, computed free qty, basis).
   * When a later quote is blocked (e.g. scheme GST policy unconfigured) the offending line still
   * visibly shows its selected scheme and computed free quantity alongside the block error.
   */
  const [rowContext, setRowContext] = useState<WholesaleQuoteResponse | null>(null)
  const [quoteError, setQuoteError] = useState('')
  const [quoteCode, setQuoteCode] = useState('')
  const [quoteLoading, setQuoteLoading] = useState(false)
  const [tenderMode, setTenderMode] = useState('cash')
  const [tenderRef, setTenderRef] = useState('')
  const [posting, setPosting] = useState(false)
  const [postError, setPostError] = useState('')
  const [posted, setPosted] = useState<WholesaleSaleResult | null>(null)
  const [notice, setNotice] = useState('')
  const quoteSeq = useRef(0)
  const searchRef = useRef<HTMLInputElement>(null)
  const searchSeq = useRef(0)

  useEffect(() => {
    void (async () => {
      try {
        const res = await api<{ items: CustomerOption[] }>('/customers?limit=200')
        setCustomers(res.items ?? [])
      } catch {
        /* customer list is optional for store-default rules */
      }
    })()
  }, [])

  // Product search (Enter adds the first exact/prefix result — keyboard-first).
  useEffect(() => {
    const q = query.trim()
    if (!q) {
      setResults([])
      setSearchState('idle')
      setSearchError('')
      return
    }
    const seq = ++searchSeq.current
    setSearchState('loading')
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const res = await api<{ items: ProductSearchItem[] }>(`/products?q=${encodeURIComponent(q)}&status=active&limit=8`)
          if (seq !== searchSeq.current) return
          setResults(res.items ?? [])
          setSearchState('done')
          setSearchError('')
        } catch (error) {
          if (seq !== searchSeq.current) return
          setResults([])
          setSearchState('error')
          setSearchError(errorMessage(error))
        }
      })()
    }, 180)
    return () => window.clearTimeout(timer)
  }, [query])

  async function addProduct(item: ProductSearchItem) {
    setNotice('')
    setPostError('')
    if (cart.some((line) => line.productId === item.id)) {
      setNotice(`${item.name} is already on this wholesale bill — edit its quantity instead.`)
      return
    }
    try {
      const detail = await api<ProductDetail>(`/products/${item.id}`)
      const units = detail.units.filter((u) => u.canSell)
      const stockBase = detail.stockSummary.lots.reduce((sum, lot) => sum + (lot.balances?.saleable ?? 0), 0)
      if (units.length === 0) {
        setNotice(`"${item.name}" has no sellable unit.`)
        return
      }
      // Wholesale defaults to the largest sellable unit (case/box of packs) when available.
      const preferred = [...units].sort((a, b) => b.factorToBase - a.factorToBase)[0]
      const line: WholesaleLine = {
        key: `${item.id}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        productId: item.id,
        name: detail.product.name,
        skuCode: item.skuCode,
        units,
        unitCode: preferred.code,
        qty: '1',
        rate: '',
        free: '',
        discount: '',
        schemeId: '',
        overrideReason: '',
        stockBase,
      }
      setCart((prev) => [...prev, line])
      setQuery('')
      setResults([])
      setSearchState('idle')
    } catch (error) {
      setSearchError(errorMessage(error))
    }
  }

  function onSearchKeyDown(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Enter' && results.length > 0) {
      event.preventDefault()
      void addProduct(results[0])
    }
  }

  function updateLine(key: string, patch: Partial<WholesaleLine>) {
    setCart((prev) => prev.map((line) => (line.key === key ? { ...line, ...patch } : line)))
  }

  const items = useMemo(() => {
    return cart.map((line) => {
      const base: Record<string, unknown> = { productId: line.productId, unitCode: line.unitCode, qtyUnits: Number(line.qty) }
      if (line.schemeId) base.tradeSchemeId = line.schemeId
      if (line.free.trim() !== '') base.freeQtyUnits = Number(line.free)
      if (line.rate.trim() !== '') {
        base.manualRatePaise = parseRupeesToPaise(line.rate)
        if (line.overrideReason.trim()) base.overrideReason = line.overrideReason.trim()
      }
      if (line.discount.trim() !== '') base.discountPaise = parseRupeesToPaise(line.discount)
      return base
    })
  }, [cart])

  const cartValid = cart.length > 0 && cart.every((l) => Number.isInteger(Number(l.qty)) && Number(l.qty) > 0 && (l.rate.trim() === '' || parseRupeesToPaise(l.rate) !== null) && (l.discount.trim() === '' || parseRupeesToPaise(l.discount) !== null) && (l.free.trim() === '' || (Number.isInteger(Number(l.free)) && Number(l.free) >= 0)))
  const quoteSignature = useMemo(() => JSON.stringify({ items, customerId, prescriptionId, roundOff }), [items, customerId, prescriptionId, roundOff])

  useEffect(() => {
    const seq = ++quoteSeq.current
    if (!cartValid) {
      setQuote(null)
      setRowContext(null)
      setQuoteError('')
      setQuoteCode('')
      setQuoteLoading(false)
      return
    }
    setQuoteLoading(true)
    setQuoteError('')
    setQuoteCode('')
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const res = await api<WholesaleQuoteResponse>('/sales/quote', {
            method: 'POST',
            body: { saleMode: 'wholesale', ...(customerId ? { customerId } : {}), ...(prescriptionId.trim() ? { prescriptionId: prescriptionId.trim() } : {}), items, roundOff },
          })
          if (seq !== quoteSeq.current) return
          setQuote(res)
          setRowContext(res)
          setQuoteError('')
          setQuoteCode('')
        } catch (error) {
          if (seq !== quoteSeq.current) return
          setQuote(null)
          setQuoteError(errorMessage(error))
          setQuoteCode(errorCode(error))
        } finally {
          if (seq === quoteSeq.current) setQuoteLoading(false)
        }
      })()
    }, 220)
    return () => window.clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quoteSignature])

  const totals = quote?.totals
  const quoteWholesale = quote?.wholesale ?? null
  // Row presentation falls back to the last successful quote while a re-quote is blocked.
  const wholesale = quote?.wholesale ?? rowContext?.wholesale ?? null
  const totalPaise = totals?.totalPaise ?? null
  const canPost = Boolean(quote && totals && cartValid && !quoteError && quote.rx.ok && !posting && !quote.discount.requiresOverride)

  async function postWholesale() {
    if (!quote || !totals || !canPost) return
    setPosting(true)
    setPostError('')
    try {
      const res = await api<WholesaleSaleResult>('/sales', {
        method: 'POST',
        body: {
          idempotencyKey: newIdempotencyKey('ws'),
          saleMode: 'wholesale',
          ...(customerId ? { customerId } : {}),
          ...(prescriptionId.trim() ? { prescriptionId: prescriptionId.trim() } : {}),
          items,
          roundOff,
          tenders: [{ mode: tenderMode, amountPaise: totals.totalPaise, ...(tenderRef.trim() ? { reference: tenderRef.trim() } : {}) }],
        },
      })
      setPosted(res)
      setCart([])
      setQuote(null)
      setRowContext(null)
      setQuery('')
      setResults([])
      setTenderRef('')
      setCustomerId('')
      setPrescriptionId('')
      setRoundOff(false)
    } catch (error) {
      setPostError(`${errorMessage(error)}${errorCode(error) ? ` [${errorCode(error)}]` : ''}`)
    } finally {
      setPosting(false)
    }
  }

  function startNewBill() {
    setPosted(null)
    setPostError('')
    setNotice('')
    setTenderMode('cash')
    setTimeout(() => searchRef.current?.focus(), 0)
  }

  return (
    <div className="ops-page wholesale-billing-page">
      <PageHeader
        eyebrow={`STK-01 · Wholesale billing · ${store.name ?? 'Store'}`}
        title="Wholesale counter"
        description="Explicit wholesale mode: PTR / approved wholesale rate / party price from effective-dated rules, paid + free trade-scheme quantities (never auto-added), FEFO allocation of the total physical units, and the normal invoice, credit-limit, ledger and return pipeline."
        actions={
          <div className="wholesale-header-actions">
            <StatusPill tone="info">Wholesale mode</StatusPill>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => navigate('/billing')}>
              <Icon name="billing" size={15} /> Retail billing
            </button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => navigate('/wholesale')}>
              <Icon name="offers" size={15} /> Price rules &amp; schemes
            </button>
          </div>
        }
      />

      {notice && (
        <Alert tone="info" title="Note" onDismiss={() => setNotice('')}>
          {notice}
        </Alert>
      )}
      {postError && (
        <Alert tone="error" title="The wholesale invoice was not posted" onDismiss={() => setPostError('')}>
          {postError}
        </Alert>
      )}

      {posted ? (
        <section className="panel ops-panel wholesale-success" aria-label="Wholesale sale posted" data-testid="wholesale-sale-success">
          <div className="panel-heading">
            <div>
              <span className="eyebrow">Wholesale invoice posted</span>
              <h3>Wholesale sale posted — {posted.sale.invoice_no}</h3>
            </div>
            <StatusPill tone="good">Posted</StatusPill>
          </div>
          <Alert tone="success" title={`Invoice ${posted.sale.invoice_no} posted`}>
            {formatMoney(posted.sale.total_paise)} payable (paid value only; free units carry zero value under the recorded synthetic policy). Stock was consumed atomically by FEFO for paid + free base units.
          </Alert>
          <div className="order-summary-grid">
            <div>
              <span className="eyebrow">Invoice total</span>
              <div><strong>{formatMoney(posted.sale.total_paise)}</strong></div>
              <div className="cell-sub">Gross {formatMoney(posted.sale.gross_paise)} · discount {formatMoney(posted.sale.discount_paise)} · taxable {formatMoney(posted.sale.taxable_paise)}</div>
            </div>
            <div>
              <span className="eyebrow">COGS (paid + free)</span>
              <div>{formatMoney(posted.sale.cogs_paise)}</div>
              <div className="cell-sub">Includes free-unit landed cost; see invoice lines for lot/batch snapshots</div>
            </div>
            <div>
              <span className="eyebrow">Basis / scheme snapshot</span>
              <div className="cell-sub">
                {posted.lines.map((l, i) => (
                  <div key={i}>
                    {l.product?.name ?? 'Line'} — {l.qty_units} paid + {l.free_qty_units} free · {basisLabel(l.price_basis)} {l.price_rule_code ? `(${l.price_rule_code})` : ''} {l.trade_scheme_code ? `· scheme ${l.trade_scheme_code}` : ''}
                  </div>
                ))}
              </div>
            </div>
            <div>
              <span className="eyebrow">Next</span>
              <div className="order-action-strip" style={{ margin: 0 }}>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => navigate(`/invoices?invoice=${encodeURIComponent(posted.sale.invoice_no)}`)}>
                  <Icon name="invoices" size={14} /> Open invoice / receipt
                </button>
                <button type="button" className="btn btn-primary btn-sm" onClick={startNewBill}>
                  <Icon name="plus" size={14} /> New wholesale bill
                </button>
              </div>
            </div>
          </div>
        </section>
      ) : (
        <>
          <section className="panel ops-panel" aria-label="Wholesale party and product">
            <div className="panel-heading">
              <div>
                <span className="eyebrow">Wholesale bill setup</span>
                <h3>Party &amp; products</h3>
              </div>
              <span className="panel-count">Wholesale mode is explicit; retail offers never apply here</span>
            </div>
            <div className="wholesale-setup-grid">
              <div className="field">
                <label htmlFor="ws-customer">Wholesale party (saved customer)</label>
                <select id="ws-customer" aria-label="Wholesale party (saved customer)" value={customerId} onChange={(event) => setCustomerId(event.target.value)}>
                  <option value="">Walk-in / no saved party</option>
                  {customers.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}{c.customerCategory ? ` · ${c.customerCategory}` : ''}{typeof c.creditLimitPaise === 'number' ? ` · limit ${formatMoney(c.creditLimitPaise)}` : ''}
                    </option>
                  ))}
                </select>
                <span className="field-hint">Party/category price rules need a saved customer; company/product/default rules work for walk-ins too.</span>
              </div>
              <div className="field">
                <label htmlFor="ws-rx">Prescription ID (restricted lines, optional)</label>
                <input id="ws-rx" aria-label="Wholesale prescription ID (optional)" value={prescriptionId} onChange={(event) => setPrescriptionId(event.target.value)} placeholder="RX-…" />
                <span className="field-hint">Rx/classification gates still apply; capture + verify the prescription in the prescription workspace.</span>
              </div>
            </div>
            <div className="wholesale-search-row">
              <div className="field">
                <label htmlFor="ws-search">Search products</label>
                <input
                  id="ws-search"
                  ref={searchRef}
                  aria-label="Search wholesale products"
                  autoComplete="off"
                  placeholder="Type product name/SKU, press Enter to add the first match…"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={onSearchKeyDown}
                />
                <span className="field-hint">Enter adds the first result (keyboard-first). Wholesale defaults to the largest sellable unit (box/case) when available.</span>
              </div>
              <div className="wholesale-search-results" aria-label="Wholesale product results">
                {searchState === 'loading' && <span className="cell-sub">Searching…</span>}
                {searchState === 'error' && <span className="field-error">{searchError}</span>}
                {searchState === 'done' && results.length === 0 && <span className="cell-sub">No active product matches “{query}”.</span>}
                {results.map((item, index) => (
                  <button key={item.id} type="button" className="btn btn-secondary btn-sm" onClick={() => void addProduct(item)} aria-label={`Add ${item.name} to wholesale bill`}>
                    {index === 0 ? '↵ ' : ''}{item.name} <span className="cell-sub">· {item.skuCode}</span>
                  </button>
                ))}
              </div>
            </div>
          </section>

          {cart.length === 0 ? (
            <section className="panel ops-panel">
              <div className="ops-empty">
                <strong>Wholesale bill is empty.</strong>
                <p>Search for a product above and press Enter to add a line. Add the party first for party-specific pricing; then apply an approved paid/free scheme, check the basis badge and post.</p>
              </div>
            </section>
          ) : (
            <section className="panel ops-panel" aria-label="Wholesale bill lines">
              <div className="panel-heading">
                <div>
                  <span className="eyebrow">Paid qty / free qty / rate / discount</span>
                  <h3>Wholesale lines</h3>
                </div>
                <span className="panel-count">{cart.length} line{cart.length === 1 ? '' : 's'} · FEFO allocates paid + free together</span>
              </div>
              <div className="table-wrap wholesale-lines-wrap">
                <table className="data-table ops-table wholesale-lines-table">
                  <caption className="sr-only">Wholesale bill lines</caption>
                  <thead>
                    <tr>
                      <th>Product</th>
                      <th>Unit</th>
                      <th>Paid qty</th>
                      <th>Scheme</th>
                      <th>Free qty</th>
                      <th>Rate ₹ / unit</th>
                      <th className="ops-hide-narrow">Discount ₹</th>
                      <th>Resolved basis / rule</th>
                      <th>Line</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {cart.map((line, index) => {
                      const wl = wholesale?.lines[index]
                      const schemes = wl?.eligibleSchemes ?? []
                      const selectedEligible = line.schemeId ? schemes.find((s) => s.id === line.schemeId) : undefined
                      // In a blocked quote (e.g. policy unconfigured) the server refuses the scheme, so
                      // `wl.scheme` is null; fall back to the eligible-scheme entry the operator selected so
                      // the row still visibly shows the attempted scheme and its computed free quantity.
                      const appliedScheme = wl?.scheme ?? (selectedEligible ? { id: selectedEligible.id, code: selectedEligible.code, name: selectedEligible.name, paidQtyUnits: selectedEligible.paidQtyUnits, freeQtyUnits: selectedEligible.freeQtyUnits, applyUnitCode: selectedEligible.applyUnitCode } : null)
                      const expectedFree = wl?.scheme ? wl.freeQtyUnits : (selectedEligible?.computedFreeQtyUnits ?? 0)
                      const blockedSelectedScheme = Boolean(line.schemeId && selectedEligible && wl && !wl.scheme)
                      return (
                        <tr key={line.key} data-testid={`wholesale-line-${index}`}>
                          <td>
                            <strong>{line.name}</strong>
                            <span className="cell-sub">{line.skuCode} · stock {line.stockBase} base</span>
                          </td>
                          <td>
                            <select aria-label={`Unit for ${line.name}`} value={line.unitCode} onChange={(event) => updateLine(line.key, { unitCode: event.target.value })}>
                              {line.units.map((u) => (
                                <option key={u.code} value={u.code}>{u.label} (×{u.factorToBase})</option>
                              ))}
                            </select>
                          </td>
                          <td>
                            <input
                              className="wholesale-num"
                              aria-label={`Paid qty for ${line.name}`}
                              inputMode="numeric"
                              value={line.qty}
                              onChange={(event) => updateLine(line.key, { qty: event.target.value.replace(/[^\d]/g, '') })}
                            />
                          </td>
                          <td>
                            <select aria-label={`Scheme for ${line.name}`} value={line.schemeId} onChange={(event) => updateLine(line.key, { schemeId: event.target.value, free: '' })}>
                              <option value="">No scheme — paid only (no free units)</option>
                              {schemes.map((s) => (
                                <option key={s.id} value={s.id}>
                                  {s.code} · {s.paidQtyUnits}+{s.freeQtyUnits} {s.applyUnitCode} → {s.computedFreeQtyUnits} free
                                </option>
                              ))}
                            </select>
                            {appliedScheme && (
                              <span className="cell-sub">
                                {blockedSelectedScheme ? 'Selected (blocked)' : 'Applied'} {appliedScheme.code}: {appliedScheme.paidQtyUnits} paid + {appliedScheme.freeQtyUnits} free in {appliedScheme.applyUnitCode}
                              </span>
                            )}
                            {blockedSelectedScheme && <span className="field-error">Selected scheme is blocked — see the error below.</span>}
                            {line.schemeId && wl && !wl.scheme && !selectedEligible && <span className="field-error">Scheme not eligible for this qty/unit.</span>}
                          </td>
                          <td>
                            <input
                              className="wholesale-num"
                              aria-label={`Free qty override for ${line.name}`}
                              inputMode="numeric"
                              placeholder={String(expectedFree)}
                              value={line.free}
                              onChange={(event) => updateLine(line.key, { free: event.target.value.replace(/[^\d]/g, '') })}
                            />
                            {expectedFree > 0 && <span className="cell-sub">→ {expectedFree} free {line.unitCode}{blockedSelectedScheme ? ' (blocked)' : ''}</span>}
                          </td>
                          <td>
                            <input
                              className="wholesale-num"
                              aria-label={`Rate override for ${line.name}`}
                              inputMode="decimal"
                              placeholder={wl ? (wl.unitPricePaise / 100).toFixed(2) : 'Rule rate'}
                              value={line.rate}
                              disabled={!canOverride}
                              onChange={(event) => updateLine(line.key, { rate: event.target.value })}
                            />
                            {windicator(wholesale?.lines[index]?.override)}
                          </td>
                          <td className="ops-hide-narrow">
                            <input
                              className="wholesale-num"
                              aria-label={`Line discount for ${line.name}`}
                              inputMode="decimal"
                              placeholder="0.00"
                              value={line.discount}
                              onChange={(event) => updateLine(line.key, { discount: event.target.value })}
                            />
                          </td>
                          <td>
                            {wl ? (
                              <>
                                <span className={`wholesale-basis-badge basis-${wl.basis}`}>{wl.basisLabel}</span>
                                <span className="cell-sub">{wl.rule ? `Rule ${wl.rule.code}${wl.rule.discountBp ? ` · ${wl.rule.discountBp / 100}% trade disc` : ''}` : 'No rule'}</span>
                                <span className="cell-sub ops-hide-narrow">{wl.why}</span>
                              </>
                            ) : (
                              <span className="cell-sub">Resolve rate…</span>
                            )}
                          </td>
                          <td>
                            {quote?.lines[index] ? (
                              <>
                                <strong>{formatMoney(quote.lines[index].lineTotalPaise)}</strong>
                                <span className="cell-sub">gross {formatMoney(quote.lines[index].grossPaise)}</span>
                                <span className="cell-sub ops-narrow-only">disc {formatMoney(quote.lines[index].discountPaise ?? 0)}</span>
                              </>
                            ) : (
                              <span className="cell-sub">—</span>
                            )}
                          </td>
                          <td>
                            <button
                              type="button"
                              className="icon-button"
                              aria-label={`Remove ${line.name} from wholesale bill`}
                              onClick={() => setCart((prev) => prev.filter((l) => l.key !== line.key))}
                            >
                              <Icon name="close" size={16} />
                            </button>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
              {!canOverride && (
                <p className="pos-hint">Manual rate override is owner-only (wholesale.override). Your role bills at the configured rule rate; ask the owner to set a rule or override.</p>
              )}
              {canOverride && cart.some((l) => l.rate.trim() !== '') && (
                <div className="wholesale-override-reasons">
                  {cart.map((line, index) =>
                    line.rate.trim() !== '' ? (
                      <div className="field" key={`reason-${line.key}`}>
                        <label htmlFor={`ws-reason-${index}`}>Override reason for {line.name} (required)</label>
                        <input
                          id={`ws-reason-${index}`}
                          aria-label={`Override reason for ${line.name}`}
                          value={line.overrideReason}
                          onChange={(event) => updateLine(line.key, { overrideReason: event.target.value })}
                          placeholder="Why this line is being manually priced (audited)"
                        />
                      </div>
                    ) : null,
                  )}
                </div>
              )}
            </section>
          )}

          {quoteError && (
            <Alert tone="error" title={`Wholesale quote blocked${quoteCode ? ` — ${quoteCode}` : ''}`}>
              {quoteError}
            </Alert>
          )}
          {quote && !quote.rx.ok && quote.rx.error && (
            <Alert tone="warning" title="Prescription required">
              <p>{quote.rx.error.message}</p>
              <p className="pos-alert-guidance">
                Capture and verify the prescription before wholesale billing, or add the verified prescription ID above.{' '}
                <a href="/prescriptions" className="text-link" onClick={(e) => { e.preventDefault(); navigate('/prescriptions') }}>Open prescription workspace <Icon name="arrowRight" size={13} /></a>
              </p>
            </Alert>
          )}
          {quote?.discount.requiresOverride && (
            <Alert tone="warning" title="Manual discount exceeds your role limit">
              {quote.discount.violations.map((v) => v.message).join(' ')} Ask an owner (sale.discount.override) to post this bill.
            </Alert>
          )}
          {quote && quoteWholesale && quoteWholesale.policy.configured === false && (
            <Alert tone="warning" title="Scheme GST policy not configured — free units are blocked">
              <p>{quoteWholesale.policy.message}</p>
              <p className="pos-alert-guidance">
                Owner: <a href="/wholesale" className="text-link" onClick={(e) => { e.preventDefault(); navigate('/wholesale') }}>Wholesale pricing → Scheme GST policy</a> — record the synthetic policy reference. Paid-only wholesale lines can still be billed.
              </p>
            </Alert>
          )}
          {quote && quoteWholesale && quoteWholesale.policy.configured && quoteWholesale.totals.freeQtyUnits > 0 && (
            <Alert tone="info" title="Zero-value free units — synthetic policy">
              {quoteWholesale.totals.freeQtyUnits} free unit{quoteWholesale.totals.freeQtyUnits === 1 ? '' : 's'} carry zero taxable value/payable and are included in physical stock and COGS (policy {quoteWholesale.policy.schemeGstPolicy}; ref {quoteWholesale.policy.policyReference ?? '—'}). This is a configured synthetic assumption, not tax advice or a compliance determination.
            </Alert>
          )}

          {cart.length > 0 && (
            <section className="panel ops-panel wholesale-summary" aria-label="Wholesale totals">
              <div className="panel-heading">
                <div>
                  <span className="eyebrow">Sticky wholesale totals</span>
                  <h3>Bill summary</h3>
                </div>
                {quoteLoading && <span className="cell-sub">Re-pricing…</span>}
                {quote && !quoteError && <StatusPill tone="good">Ready</StatusPill>}
                {quoteError && <StatusPill tone="bad">Blocked</StatusPill>}
              </div>
              <div className="wholesale-total-grid">
                <div><span className="eyebrow">Billable qty</span><strong>{quoteWholesale?.totals.billableQtyUnits ?? '—'}</strong><span className="cell-sub">paid sale units</span></div>
                <div><span className="eyebrow">Free qty</span><strong>{quoteWholesale?.totals.freeQtyUnits ?? '—'}</strong><span className="cell-sub">scheme free units</span></div>
                <div><span className="eyebrow">Total physical units</span><strong>{quoteWholesale?.totals.totalPhysicalQtyBase ?? '—'}</strong><span className="cell-sub">base units allocated by FEFO (paid + free)</span></div>
                <div><span className="eyebrow">Taxable</span><strong>{formatMoney(totals?.taxablePaise)}</strong><span className="cell-sub">GST {formatMoney((totals?.cgstPaise ?? 0) + (totals?.sgstPaise ?? 0) + (totals?.igstPaise ?? 0))}</span></div>
                <div><span className="eyebrow">Discount</span><strong>{formatMoney(totals?.discountPaise)}</strong><span className="cell-sub">rule trade discount + manual line discount</span></div>
                <div className="wholesale-net"><span className="eyebrow">Net payable</span><strong data-testid="wholesale-total">{formatMoney(totals?.totalPaise)}</strong><span className="cell-sub">paid value only · free units ₹0</span></div>
              </div>
              <div className="wholesale-pay-row">
                <div className="field">
                  <label htmlFor="ws-mode">Payment mode</label>
                  <select id="ws-mode" aria-label="Wholesale payment mode" value={tenderMode} onChange={(e) => setTenderMode(e.target.value)}>
                    {['cash', 'credit', 'upi', 'card'].map((m) => (
                      <option key={m} value={m}>{modeLabel(m)}</option>
                    ))}
                  </select>
                </div>
                <div className="field">
                  <label htmlFor="ws-ref">Payment reference (optional)</label>
                  <input id="ws-ref" aria-label="Wholesale payment reference" value={tenderRef} onChange={(e) => setTenderRef(e.target.value)} placeholder="UPI / card reference" />
                </div>
                <label className="checkbox-row">
                  <input type="checkbox" checked={roundOff} onChange={(e) => setRoundOff(e.target.checked)} />
                  <span>Round total to nearest rupee</span>
                </label>
                <button type="button" className="btn btn-primary wholesale-post-btn" onClick={() => void postWholesale()} disabled={!canPost} aria-label="Post wholesale sale">
                  {posting ? 'Posting…' : <><Icon name="check" size={16} /> Post wholesale sale{totalPaise !== null ? ` · ${formatMoney(totalPaise)}` : ''}</>}
                </button>
              </div>
              {tenderMode === 'credit' && (
                <p className="pos-hint">Credit uses the saved party's credit limit and the normal customer ledger/receipt allocation; the credit limit is enforced by the API before posting.</p>
              )}
              {quote?.warnings?.length ? <p className="pos-hint">Warnings: {quote.warnings.map((w) => w.message).join(' · ')}</p> : null}
            </section>
          )}
        </>
      )}
    </div>
  )
}

function basisLabel(basis: string | undefined | null): string {
  if (basis === 'ptr') return 'PTR'
  if (basis === 'wholesale_rate') return 'Wholesale rate'
  if (basis === 'party_price') return 'Party price'
  if (basis === 'manual_override') return 'Manual override'
  return '—'
}

/** Small inline marker so a manual override is visible next to the rate input. */
function windicator(override: { reason: string } | null | undefined) {
  if (!override) return null
  return <span className="cell-sub">Manual override · {override.reason}</span>
}
