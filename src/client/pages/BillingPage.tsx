import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { StoreSummary, User } from '../api'
import { ApiError, api, errorCode, errorMessage, formatBusinessDate, formatDateTime } from '../api'
import { Icon } from '../components/Icons'
import { Alert, PageHeader, Spinner, StatusPill } from '../components/Ui'
import {
  emptyTenderDrafts,
  fetchReceiptHtml,
  formatMoney,
  modeLabel,
  newIdempotencyKey,
  paiseToInput,
  parseRupeesToPaise,
  shortId,
  statusTone,
  summariseTenders,
  titleCase,
  TENDER_MODES,
  type SaleDetail,
  type TenderDraft,
  type TenderDrafts,
  type TenderMode,
} from '../pos'

interface BillingPageProps {
  user: User
  store: StoreSummary
  navigate: (to: string) => void
}

interface ProductSearchItem {
  id: string
  skuCode: string
  name: string
  strength: string | null
  dosageForm: string | null
  packLabel: string
  baseUnitLabel: string
  barcode: string | null
  totalSaleable: number
  nearestExpiry: string | null
  mrpPaise: number
  rack: string | null
  category: string | null
  unresolvedClassification: boolean
  classificationStatus: string
  rule: { schedule: string; prescriptionRequired: boolean } | null
}

interface ProductSearchResponse {
  items: ProductSearchItem[]
  total: number
  fuzzyFallback: boolean
  q: string | null
}

interface SellUnit {
  code: string
  label: string
  factorToBase: number
  canSell: boolean
  isDefaultSale: boolean
}

interface ProductLot {
  id: string
  batchNo: string
  expiryDate: string
  mrpPaise: number
  packSizeBase: number
  rackDisplay: string
  balances: Record<string, number>
  totalBase: number
}

interface ProductDetail {
  product: { id: string; name: string; strength: string | null; packLabel: string; baseUnitLabel: string }
  units: SellUnit[]
  currentRule: { schedule: string; prescriptionRequired: boolean; gstRateBp: number; taxInclusive: boolean } | null
  stockSummary: { totalSaleableBase: number; lots: ProductLot[] }
  unresolvedClassification: boolean
}

interface CustomerOption {
  id: string
  name: string
  phone: string | null
  gstin: string | null
  balancePaise: number
}

interface RxOption {
  id: string
  status: string
  rx_date: string
  reference?: string
  patient_name?: string
  line_count?: number
  lines: Array<{ product_id: string }>
  access: 'full' | 'status'
}

interface CartLine {
  key: string
  productId: string
  name: string
  strength: string | null
  packLabel: string
  baseUnitLabel: string
  units: SellUnit[]
  unitCode: string
  unitFactor: number
  qtyUnits: number
  lots: ProductLot[]
  totalSaleableBase: number
  manual: boolean
  lotQty: Record<string, string>
  schedule: string
  rxRequired: boolean
}

interface QuoteLine {
  index: number
  productId: string
  unitCode: string
  qtyUnits: number
  qtyBase: number
  unitMrpPaise: number
  unitPricePaise: number
  grossPaise: number
  discountPaise: number
  taxablePaise: number
  taxRateBp: number
  cgstPaise: number
  sgstPaise: number
  igstPaise: number
  lineTotalPaise: number
  requiresPrescription: boolean
  lots: Array<{ lotId: string; batchNo: string; expiryDate: string; qtyBase: number }>
}

interface QuoteTotals {
  grossPaise: number
  discountPaise: number
  taxablePaise: number
  cgstPaise: number
  sgstPaise: number
  igstPaise: number
  taxPaise: number
  roundoffPaise: number
  totalPaise: number
  lineTotalPaise: number
}

interface QuoteResponse {
  lines: QuoteLine[]
  totals: QuoteTotals
  warnings: Array<{ code: string; message: string }>
  discount: { requiresOverride: boolean; canOverride: boolean; violations: Array<{ message: string }> }
  rx: { ok: boolean; prescriptionId: string | null; error: { code: string; message: string } | null }
}

function unitMrpFor(lots: ProductLot[], factor: number): number {
  let min = Number.POSITIVE_INFINITY
  for (const lot of lots) {
    min = Math.min(min, Math.round((lot.mrpPaise * factor) / Math.max(1, lot.packSizeBase)))
  }
  return Number.isFinite(min) ? min : 0
}

function cartLineIssue(line: CartLine): string {
  if (!Number.isInteger(line.qtyUnits) || line.qtyUnits <= 0) return 'Quantity must be a whole number of at least 1.'
  const required = line.qtyUnits * line.unitFactor
  if (required > line.totalSaleableBase) return `Only ${line.totalSaleableBase} ${line.baseUnitLabel} are saleable in stock.`
  if (line.manual) {
    let sum = 0
    for (const lot of line.lots) {
      const raw = (line.lotQty[lot.id] ?? '').trim()
      if (!raw) continue
      const n = Number(raw)
      const saleable = lot.balances?.saleable ?? 0
      if (!Number.isInteger(n) || n < 0) return `Lot ${lot.batchNo}: enter a whole number of base units.`
      if (n > saleable) return `Lot ${lot.batchNo}: only ${saleable} saleable.`
      sum += n
    }
    if (sum !== required) return `Lot allocation must add up to ${required} ${line.baseUnitLabel} (currently ${sum}).`
  }
  return ''
}

function productBlockReason(item: ProductSearchItem): string {
  if (item.unresolvedClassification) return 'Classification unverified — cannot be dispensed.'
  const schedule = item.rule?.schedule
  if (schedule === 'x' || schedule === 'ndps') return 'Schedule X / NDPS products are out of scope for this POC.'
  return ''
}

function fefoFill(line: CartLine): Record<string, string> {
  let remaining = line.qtyUnits * line.unitFactor
  const out: Record<string, string> = {}
  for (const lot of line.lots) {
    if (remaining <= 0) break
    const take = Math.min(remaining, lot.balances?.saleable ?? 0)
    if (take > 0) {
      out[lot.id] = String(take)
      remaining -= take
    }
  }
  return out
}

export default function BillingPage({ user, store, navigate }: BillingPageProps) {
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<ProductSearchItem[]>([])
  const [searchState, setSearchState] = useState<'idle' | 'loading' | 'done' | 'error'>('idle')
  const [searchError, setSearchError] = useState('')
  const [searchNote, setSearchNote] = useState('')
  const [addingId, setAddingId] = useState('')
  const [activeResult, setActiveResult] = useState(-1)
  const searchRef = useRef<HTMLInputElement>(null)
  const searchSeq = useRef(0)
  const postingRef = useRef(false)
  const postActionRef = useRef<() => void>(() => {})

  const [cart, setCart] = useState<CartLine[]>([])
  const [customers, setCustomers] = useState<CustomerOption[]>([])
  const [customerId, setCustomerId] = useState('')
  const [rxList, setRxList] = useState<RxOption[]>([])
  const [prescriptionId, setPrescriptionId] = useState('')
  const [billDiscount, setBillDiscount] = useState('')
  const [roundOff, setRoundOff] = useState(false)

  const [quote, setQuote] = useState<QuoteResponse | null>(null)
  const [quoteLoading, setQuoteLoading] = useState(false)
  const [quoteError, setQuoteError] = useState('')
  const [tenders, setTenders] = useState<TenderDrafts>(emptyTenderDrafts)
  const [tendersTouched, setTendersTouched] = useState(false)

  const [posting, setPosting] = useState(false)
  const [postError, setPostError] = useState<{ code: string; message: string } | null>(null)
  const [postedSale, setPostedSale] = useState<SaleDetail | null>(null)

  const quoteSeq = useRef(0)
  const idemRef = useRef<string | null>(null)

  const canOverrideDiscount = user.permissions.includes('sale.discount.override')

  const runSearch = useCallback(async (text: string) => {
    const q = text.trim()
    if (!q) {
      setResults([])
      setSearchState('idle')
      setSearchError('')
      setSearchNote('')
      return
    }
    const seq = ++searchSeq.current
    setSearchState('loading')
    setSearchError('')
    try {
      const res = await api<ProductSearchResponse>(`/products?status=active&limit=20&q=${encodeURIComponent(q)}`)
      if (seq !== searchSeq.current) return
      setResults(res.items)
      setSearchState('done')
      setSearchNote(res.fuzzyFallback ? 'No direct match — showing the closest product names.' : '')
    } catch (error) {
      if (seq !== searchSeq.current) return
      setSearchState('error')
      setSearchError(errorMessage(error))
      setResults([])
    }
  }, [])

  useEffect(() => {
    const timer = window.setTimeout(() => void runSearch(query), 250)
    return () => window.clearTimeout(timer)
  }, [query, runSearch])

  // Keyboard selection starts at the top whenever the result list changes.
  useEffect(() => {
    setActiveResult(-1)
  }, [results])

  // Primary input autofocus: on entering the counter workspace and whenever the success view is dismissed.
  useEffect(() => {
    if (postedSale) return
    const timer = window.setTimeout(() => {
      if (document.activeElement === document.body || document.activeElement === null) searchRef.current?.focus()
    }, 60)
    return () => window.clearTimeout(timer)
  }, [postedSale])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      const tag = target?.tagName ?? ''
      if (event.key === '/' && tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') {
        event.preventDefault()
        searchRef.current?.focus()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const loadPrescriptions = useCallback(async () => {
    try {
      const res = await api<{ items: RxOption[] }>('/prescriptions?limit=100')
      setRxList(res.items.filter((item) => item.status === 'verified' || item.status === 'partially_fulfilled'))
    } catch {
      setRxList([])
    }
  }, [])

  useEffect(() => {
    void (async () => {
      try {
        const res = await api<{ items: CustomerOption[] }>('/customers?limit=100')
        setCustomers(res.items)
      } catch {
        setCustomers([])
      }
    })()
    void loadPrescriptions()
  }, [loadPrescriptions])

  useEffect(() => {
    if (prescriptionId && !rxList.some((rx) => rx.id === prescriptionId)) setPrescriptionId('')
  }, [rxList, prescriptionId])

  async function addProduct(item: ProductSearchItem) {
    const existing = cart.find((line) => line.productId === item.id)
    if (existing) {
      setCart((lines) => lines.map((line) => (line.key === existing.key ? { ...line, qtyUnits: line.qtyUnits + 1 } : line)))
      return
    }
    setAddingId(item.id)
    setSearchError('')
    try {
      const detail = await api<ProductDetail>(`/products/${item.id}`)
      const lots = detail.stockSummary.lots.filter((lot) => (lot.balances?.saleable ?? 0) > 0)
      const units = detail.units.filter((unit) => unit.canSell)
      if (units.length === 0 || lots.length === 0) {
        setSearchError(`"${item.name}" has no sellable unit or saleable stock in this store.`)
        return
      }
      const unit = units.find((u) => u.isDefaultSale) ?? units[0]
      const rule = detail.currentRule
      const line: CartLine = {
        key: `${item.id}-${Date.now()}`,
        productId: item.id,
        name: item.name,
        strength: item.strength,
        packLabel: item.packLabel,
        baseUnitLabel: item.baseUnitLabel,
        units,
        unitCode: unit.code,
        unitFactor: unit.factorToBase,
        qtyUnits: 1,
        lots,
        totalSaleableBase: detail.stockSummary.totalSaleableBase,
        manual: false,
        lotQty: {},
        schedule: rule?.schedule ?? 'unverified',
        rxRequired: Boolean(rule?.prescriptionRequired),
      }
      setCart((lines) => [...lines, line])
    } catch (error) {
      setSearchError(errorMessage(error))
    } finally {
      setAddingId('')
    }
  }

  async function addFromKeyboard(item: ProductSearchItem) {
    if (productBlockReason(item) || item.totalSaleable <= 0) return
    await addProduct(item)
    setQuery('')
    setResults([])
    setActiveResult(-1)
    setSearchState('idle')
    searchRef.current?.focus()
  }

  function updateLine(key: string, patch: Partial<CartLine>) {
    setCart((lines) => lines.map((line) => (line.key === key ? { ...line, ...patch } : line)))
  }

  function changeUnit(line: CartLine, unitCode: string) {
    const unit = line.units.find((u) => u.code === unitCode)
    if (!unit) return
    updateLine(line.key, { unitCode, unitFactor: unit.factorToBase, manual: false, lotQty: {} })
  }

  function toggleManual(line: CartLine, manual: boolean) {
    if (manual) updateLine(line.key, { manual: true, lotQty: fefoFill(line) })
    else updateLine(line.key, { manual: false, lotQty: {} })
  }

  function removeLine(key: string) {
    setCart((lines) => lines.filter((line) => line.key !== key))
  }

  const discountPaise = parseRupeesToPaise(billDiscount)
  const cartIssue = cart.map(cartLineIssue).find(Boolean) ?? ''

  const quoteBody = useMemo(() => {
    const items = cart.map((line) => {
      const base = { productId: line.productId, unitCode: line.unitCode, qtyUnits: line.qtyUnits }
      if (!line.manual) return base
      const lots = line.lots
        .map((lot) => ({ lotId: lot.id, qtyBase: Number((line.lotQty[lot.id] ?? '').trim() || 0) }))
        .filter((allocation) => Number.isInteger(allocation.qtyBase) && allocation.qtyBase > 0)
      return { ...base, lots }
    })
    return {
      items,
      ...(customerId ? { customerId } : {}),
      ...(prescriptionId ? { prescriptionId } : {}),
      ...(discountPaise && discountPaise > 0 ? { billDiscountPaise: discountPaise } : {}),
      roundOff,
    }
  }, [cart, customerId, prescriptionId, discountPaise, roundOff])
  const quoteSignature = useMemo(() => JSON.stringify(quoteBody), [quoteBody])

  useEffect(() => {
    const seq = ++quoteSeq.current
    idemRef.current = null
    setPostError(null)
    if (cart.length === 0) {
      setQuote(null)
      setQuoteError('')
      setQuoteLoading(false)
      return
    }
    if (discountPaise === null) {
      setQuote(null)
      setQuoteError('Enter the bill discount in rupees, e.g. 5 or 5.50.')
      setQuoteLoading(false)
      return
    }
    if (cartIssue) {
      setQuote(null)
      setQuoteError('')
      setQuoteLoading(false)
      return
    }
    setQuote(null)
    setQuoteLoading(true)
    setQuoteError('')
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const res = await api<QuoteResponse>('/sales/quote', { method: 'POST', body: quoteBody })
          if (seq !== quoteSeq.current) return
          setQuote(res)
          setQuoteError('')
        } catch (error) {
          if (seq !== quoteSeq.current) return
          setQuote(null)
          setQuoteError(errorMessage(error))
        } finally {
          if (seq === quoteSeq.current) setQuoteLoading(false)
        }
      })()
    }, 180)
    return () => window.clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quoteSignature])

  const totalPaise = quote?.totals.totalPaise ?? null
  const tenderSummary = useMemo(() => summariseTenders(tenders, totalPaise, customerId), [tenders, totalPaise, customerId])

  useEffect(() => {
    if (totalPaise === null || tendersTouched) return
    setTenders((drafts) => ({ ...drafts, cash: { ...drafts.cash, amount: paiseToInput(totalPaise) } }))
  }, [totalPaise, tendersTouched])

  function updateTender(mode: TenderMode, patch: Partial<TenderDraft>) {
    setTendersTouched(true)
    setTenders((drafts) => ({ ...drafts, [mode]: { ...drafts[mode], ...patch } }))
  }

  function resetTendersToTotal() {
    const next = emptyTenderDrafts()
    next.cash.amount = totalPaise === null ? '' : paiseToInput(totalPaise)
    setTenders(next)
    setTendersTouched(false)
  }

  const rxBlocked = quote ? !quote.rx.ok : false
  const discountBlocked = Boolean(quote?.discount.requiresOverride)
  const canPost =
    cart.length > 0 &&
    Boolean(quote) &&
    !quoteLoading &&
    !quoteError &&
    !cartIssue &&
    !posting &&
    !rxBlocked &&
    !discountBlocked &&
    !tenderSummary.issue

  async function postSale() {
    if (!quote || posting || postingRef.current || !canPost) return
    postingRef.current = true
    setPosting(true)
    setPostError(null)
    const key = idemRef.current ?? newIdempotencyKey('sale')
    idemRef.current = key
    try {
      const res = await api<SaleDetail>('/sales', {
        method: 'POST',
        body: {
          idempotencyKey: key,
          items: quoteBody.items,
          ...(customerId ? { customerId } : {}),
          ...(prescriptionId ? { prescriptionId } : {}),
          ...(discountPaise && discountPaise > 0 ? { billDiscountPaise: discountPaise } : {}),
          roundOff,
          tenders: tenderSummary.payload,
        },
      })
      idemRef.current = null
      setPostedSale(res)
      setCart([])
      setQuote(null)
      setQuoteError('')
      setTenders(emptyTenderDrafts())
      setTendersTouched(false)
      setBillDiscount('')
      setRoundOff(false)
      setPrescriptionId('')
      setCustomerId('')
      void runSearch(query)
      void loadPrescriptions()
      window.scrollTo({ top: 0, behavior: 'auto' })
    } catch (error) {
      setPostError({ code: errorCode(error), message: errorMessage(error) })
      if (!(error instanceof ApiError) || error.status !== 0) idemRef.current = null
    } finally {
      postingRef.current = false
      setPosting(false)
    }
  }

  // Ctrl+Enter (⌘+Enter on macOS) posts the current bill; the synchronous postingRef guard
  // makes a repeated or held keystroke a no-op while the first post is in flight.
  postActionRef.current = () => {
    void postSale()
  }
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.key !== 'Enter') return
      event.preventDefault()
      postActionRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  function openInvoice(invoiceNo: string) {
    window.history.pushState(null, '', `/invoices?invoice=${encodeURIComponent(invoiceNo)}`)
    window.dispatchEvent(new PopStateEvent('popstate'))
  }

  const hasRxItem = cart.some((line) => line.rxRequired)
  const rxError = postError && postError.code.startsWith('RX_')
  const shiftError = postError?.code === 'NO_OPEN_SHIFT'

  return (
    <div className="pos-page billing-page">
      <PageHeader
        eyebrow="POS-01 – POS-10 · RX-02"
        title="Counter billing"
        description="Search the live catalogue, confirm the unit, quantity and lot, preview GST and take payment. Stock and invoice commit together in one local transaction."
        actions={
          <StatusPill tone="info">
            <Icon name="store" size={13} /> {store.businessDate}
          </StatusPill>
        }
      />

      {postedSale && (
        <SaleSuccessPanel
          sale={postedSale}
          store={store}
          onOpenInvoice={openInvoice}
          onDismiss={() => setPostedSale(null)}
        />
      )}

      <div className="pos-billing-layout">
        <div className="pos-billing-main">
          <section className="panel pos-search-panel" aria-labelledby="billing-search-heading">
            <div className="panel-heading">
              <div>
                <span className="eyebrow">Medicine lookup</span>
                <h3 id="billing-search-heading">Find a product variant</h3>
                <p className="panel-sub">Name, strength, SKU, barcode or rack. Press <kbd>/</kbd> to jump to search.</p>
              </div>
              {query.trim() && (
                <button type="button" className="text-button" onClick={() => setQuery('')}>
                  Clear search
                </button>
              )}
            </div>
            <div className="pos-search-row">
              <span className="pos-search-icon" aria-hidden="true">
                <Icon name="search" size={18} />
              </span>
              <input
                ref={searchRef}
                className="pos-search-input"
                type="search"
                aria-label="Search products"
                placeholder="Search by name, strength, SKU or barcode…"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                autoComplete="off"
                autoFocus
                aria-controls="pos-result-list"
                aria-activedescendant={activeResult >= 0 && results[activeResult] ? `pos-result-${results[activeResult].id}` : undefined}
                onKeyDown={(event) => {
                  if (event.key === 'ArrowDown') {
                    if (results.length === 0) return
                    event.preventDefault()
                    setActiveResult((index) => (index < 0 ? 0 : Math.min(results.length - 1, index + 1)))
                  } else if (event.key === 'ArrowUp') {
                    if (results.length === 0) return
                    event.preventDefault()
                    setActiveResult((index) => Math.max(0, index - 1))
                  } else if (event.key === 'Enter') {
                    const item = activeResult >= 0 ? results[activeResult] : undefined
                    if (item) {
                      event.preventDefault()
                      void addFromKeyboard(item)
                    }
                  } else if (event.key === 'Escape') {
                    if (query !== '' || results.length > 0) {
                      event.preventDefault()
                      setQuery('')
                      setResults([])
                      setActiveResult(-1)
                      setSearchError('')
                    }
                  }
                }}
              />
              {searchState === 'loading' && <Spinner size={18} />}
            </div>

            {searchError && (
              <div className="pos-search-message">
                <Alert tone="error" onDismiss={() => setSearchError('')}>
                  {searchError}
                </Alert>
              </div>
            )}

            {searchState === 'idle' && !query.trim() && (
              <p className="pos-empty-note">Start typing to search the active catalogue. Results show pack, stock, rack, expiry and schedule before you add anything.</p>
            )}
            {searchState === 'done' && results.length === 0 && (
              <p className="pos-empty-note">No active product matches “{query.trim()}”. Check the spelling or search by SKU/barcode.</p>
            )}
            {searchNote && <p className="pos-search-note">{searchNote}</p>}

            {results.length > 0 && (
              <>
                <div className="pos-result-summary">
                  <span>{results.length} of {results.length} match{results.length === 1 ? '' : 'es'} shown</span>
                  <span className="pos-result-hint">Choose the exact strength / pack before adding</span>
                </div>
                <ul className="pos-result-list" id="pos-result-list" aria-label="Product search results">
                  {results.map((item, index) => {
                    const blocked = productBlockReason(item)
                    const schedule = item.rule?.schedule ?? 'unverified'
                    const isRx = Boolean(item.rule?.prescriptionRequired)
                    return (
                      <li
                        className={`pos-result ${activeResult === index ? 'pos-result-active' : ''}`}
                        key={item.id}
                        id={`pos-result-${item.id}`}
                        data-testid="product-result"
                        data-active={activeResult === index ? 'true' : undefined}
                        onMouseEnter={() => setActiveResult(index)}
                      >
                        <div className="pos-result-main">
                          <div className="pos-result-title">
                            <strong>{item.name}</strong>
                            {item.strength && <span className="pos-result-strength">{item.strength}</span>}
                            {item.dosageForm && <span className="pos-result-form">{item.dosageForm}</span>}
                          </div>
                          <div className="pos-result-meta">
                            <span>{item.packLabel}</span>
                            <span>SKU {item.skuCode}</span>
                            {item.barcode && <span>Barcode {item.barcode}</span>}
                            {item.rack && <span>Rack {item.rack}</span>}
                          </div>
                          <div className="pos-result-meta">
                            <span className={item.totalSaleable > 0 ? '' : 'pos-text-bad'}>
                              Saleable {item.totalSaleable} {item.baseUnitLabel}
                            </span>
                            <span>MRP {formatMoney(item.mrpPaise)}</span>
                            {item.nearestExpiry && <span>Nearest expiry {formatBusinessDate(item.nearestExpiry)}</span>}
                          </div>
                          <div className="pos-badge-row">
                            {isRx ? <StatusPill tone="warn">Rx required · {schedule.toUpperCase()}</StatusPill> : <StatusPill tone="good">OTC</StatusPill>}
                            {item.classificationStatus !== 'verified' && <StatusPill tone="warn">Classification {item.classificationStatus}</StatusPill>}
                            {blocked && <span className="pos-result-blocked">{blocked}</span>}
                          </div>
                        </div>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          aria-label={`Add ${item.name}`}
                          disabled={Boolean(blocked) || addingId === item.id || item.totalSaleable <= 0}
                          onClick={() => void addProduct(item)}
                        >
                          {addingId === item.id ? <Spinner size={14} /> : <Icon name="plus" size={14} />} Add
                        </button>
                      </li>
                    )
                  })}
                </ul>
              </>
            )}
          </section>

          <section className="panel pos-cart-panel" aria-labelledby="billing-cart-heading">
            <div className="panel-heading">
              <div>
                <span className="eyebrow">This bill</span>
                <h3 id="billing-cart-heading">Counter cart</h3>
                <p className="panel-sub">Quantities are in the selected sale unit; the base-unit total is shown beside each line. Lots default to server FEFO.</p>
              </div>
              <span className="panel-count" aria-label={`${cart.length} cart lines`}>{cart.length}</span>
            </div>

            {cart.length === 0 ? (
              <p className="pos-empty-note">Cart is empty. Search for a medicine and add a variant to begin.</p>
            ) : (
              <ul className="pos-cart-list">
                {cart.map((line, index) => {
                  const issue = cartLineIssue(line)
                  const quoteLine = quote?.lines[index]
                  const unit = line.units.find((u) => u.code === line.unitCode)
                  const qtyBase = line.qtyUnits * line.unitFactor
                  return (
                    <li className="pos-cart-line" key={line.key} data-testid="cart-line">
                      <div className="pos-cart-line-head">
                        <div>
                          <strong>{line.name}</strong>
                          {line.strength && <span className="pos-cart-strength"> · {line.strength}</span>}
                          <div className="pos-cart-sub">
                            {line.packLabel}
                            {line.rxRequired && <StatusPill tone="warn">Rx required · {line.schedule.toUpperCase()}</StatusPill>}
                          </div>
                        </div>
                        <button type="button" className="btn btn-ghost btn-xs" aria-label={`Remove ${line.name}`} onClick={() => removeLine(line.key)}>
                          <Icon name="close" size={14} /> Remove
                        </button>
                      </div>

                      <div className="pos-cart-controls">
                        <div className="field">
                          <label htmlFor={`unit-${line.key}`}>Sale unit</label>
                          <select id={`unit-${line.key}`} value={line.unitCode} onChange={(event) => changeUnit(line, event.target.value)}>
                            {line.units.map((u) => (
                              <option key={u.code} value={u.code}>
                                {u.label} (×{u.factorToBase} {line.baseUnitLabel})
                              </option>
                            ))}
                          </select>
                        </div>
                        <div className="field">
                          <label htmlFor={`qty-${line.key}`}>Quantity</label>
                          <input
                            id={`qty-${line.key}`}
                            type="number"
                            min={1}
                            step={1}
                            inputMode="numeric"
                            aria-label={`Quantity for ${line.name}`}
                            value={line.qtyUnits === 0 ? '' : line.qtyUnits}
                            onChange={(event) => {
                              const raw = event.target.value
                              const next = raw === '' ? 0 : Math.trunc(Number(raw))
                              updateLine(line.key, { qtyUnits: Number.isFinite(next) ? Math.max(0, next) : 0 })
                            }}
                          />
                        </div>
                        <div className="pos-cart-derived">
                          <span className="pos-derived-label">Base quantity</span>
                          <strong>
                            {qtyBase} {line.baseUnitLabel}
                          </strong>
                          <span className="pos-derived-sub">
                            {line.qtyUnits} × {unit?.label ?? line.unitCode}
                          </span>
                        </div>
                        <div className="pos-cart-derived">
                          <span className="pos-derived-label">MRP / unit</span>
                          <strong>{formatMoney(quoteLine?.unitPricePaise ?? unitMrpFor(line.lots, line.unitFactor))}</strong>
                          <span className="pos-derived-sub">Saleable stock {line.totalSaleableBase} {line.baseUnitLabel}</span>
                        </div>
                      </div>

                      <div className="pos-lot-box">
                        <label className="checkbox-row pos-lot-toggle">
                          <input
                            type="checkbox"
                            checked={line.manual}
                            onChange={(event) => toggleManual(line, event.target.checked)}
                            aria-label={`Choose lots manually for ${line.name}`}
                          />
                          <span>
                            Choose lots manually <span className="pos-muted">(otherwise the server allocates FEFO)</span>
                          </span>
                        </label>
                        {line.manual ? (
                          <div className="pos-lot-list">
                            {line.lots.map((lot) => (
                              <div className="pos-lot-row" key={lot.id}>
                                <div className="pos-lot-info">
                                  <strong>{lot.batchNo}</strong>
                                  <span>Exp {formatBusinessDate(lot.expiryDate)}</span>
                                  <span>Rack {lot.rackDisplay}</span>
                                  <span>Saleable {lot.balances?.saleable ?? 0} {line.baseUnitLabel}</span>
                                </div>
                                <div className="field pos-lot-qty">
                                  <label htmlFor={`lot-${line.key}-${lot.id}`}>Qty ({line.baseUnitLabel})</label>
                                  <input
                                    id={`lot-${line.key}-${lot.id}`}
                                    type="number"
                                    min={0}
                                    step={1}
                                    inputMode="numeric"
                                    aria-label={`Lot ${lot.batchNo} quantity for ${line.name}`}
                                    value={line.lotQty[lot.id] ?? ''}
                                    onChange={(event) => updateLine(line.key, { lotQty: { ...line.lotQty, [lot.id]: event.target.value } })}
                                  />
                                </div>
                              </div>
                            ))}
                            <p className="pos-lot-hint">
                              Allocate exactly {qtyBase} {line.baseUnitLabel} across the lots above. The quote preview confirms the server accepts the split.
                            </p>
                          </div>
                        ) : (
                          <p className="pos-lot-hint">FEFO: earliest-expiry saleable lots are allocated automatically at quote/post time.</p>
                        )}
                      </div>

                      {issue ? (
                        <p className="pos-line-issue" role="status">
                          <Icon name="alert" size={14} /> {issue}
                        </p>
                      ) : quoteLine ? (
                        <div className="pos-line-totals">
                          <span>Taxable {formatMoney(quoteLine.taxablePaise)}</span>
                          <span>GST {formatMoney(quoteLine.cgstPaise + quoteLine.sgstPaise + quoteLine.igstPaise)}</span>
                          <span>
                            <strong>Line total {formatMoney(quoteLine.lineTotalPaise)}</strong>
                          </span>
                        </div>
                      ) : null}
                    </li>
                  )
                })}
              </ul>
            )}
          </section>
        </div>

        <aside className="pos-billing-side" aria-label="Bill summary and payment">
          <section className="panel pos-summary-panel">
            <div className="panel-heading">
              <div>
                <span className="eyebrow">Bill summary</span>
                <h3>Preview &amp; payment</h3>
              </div>
              {quoteLoading && <Spinner size={18} />}
            </div>

            <div className="pos-summary-block">
              <div className="field">
                <label htmlFor="billing-customer">Customer (optional)</label>
                <select id="billing-customer" value={customerId} onChange={(event) => setCustomerId(event.target.value)}>
                  <option value="">Walk-in customer</option>
                  {customers.map((customer) => (
                    <option key={customer.id} value={customer.id}>
                      {customer.name}
                      {customer.phone ? ` · ${customer.phone}` : ''}
                    </option>
                  ))}
                </select>
                <span className="field-hint">A saved customer is required for credit tenders and credit refunds. GSTIN/state on the customer profile drives inter-state tax.</span>
              </div>

              <div className="field">
                <div className="pos-field-label-row">
                  <label htmlFor="billing-prescription">Prescription (required for Rx items)</label>
                  <button type="button" className="text-button" onClick={() => void loadPrescriptions()}>
                    <Icon name="refresh" size={13} /> Refresh
                  </button>
                </div>
                <select id="billing-prescription" value={prescriptionId} onChange={(event) => setPrescriptionId(event.target.value)}>
                  <option value="">None selected</option>
                  {rxList.map((rx) => (
                    <option key={rx.id} value={rx.id}>
                      {rx.access === 'full'
                        ? `${rx.reference ?? 'Rx'} · ${rx.patient_name ?? 'Patient'} · ${titleCase(rx.status)} · ${rx.rx_date}`
                        : `Rx ${shortId(rx.id)} · ${titleCase(rx.status)} · ${rx.rx_date} · ${rx.line_count ?? rx.lines.length} line(s)`}
                    </option>
                  ))}
                </select>
                <span className="field-hint">
                  {hasRxItem
                    ? 'This cart contains a prescription-only item. Select a pharmacist-verified prescription or the server will block the sale.'
                    : 'Optional. Only verified or partially fulfilled prescriptions can be dispensed.'}
                </span>
              </div>
            </div>

            {quoteError && (
              <Alert tone="error" onDismiss={() => setQuoteError('')}>
                {quoteError}
              </Alert>
            )}

            {quote && (
              <div className="pos-quote" data-testid="bill-totals">
                {quote.warnings.map((warning) => (
                  <Alert key={`${warning.code}-${warning.message}`} tone="warning">
                    {warning.message}
                  </Alert>
                ))}
                <dl className="pos-totals">
                  <div>
                    <dt>Gross</dt>
                    <dd>{formatMoney(quote.totals.grossPaise)}</dd>
                  </div>
                  <div>
                    <dt>Discount</dt>
                    <dd>{formatMoney(quote.totals.discountPaise)}</dd>
                  </div>
                  <div>
                    <dt>Taxable value</dt>
                    <dd data-testid="quote-taxable">{formatMoney(quote.totals.taxablePaise)}</dd>
                  </div>
                  {quote.totals.cgstPaise > 0 && (
                    <div>
                      <dt>CGST</dt>
                      <dd data-testid="quote-cgst">{formatMoney(quote.totals.cgstPaise)}</dd>
                    </div>
                  )}
                  {quote.totals.sgstPaise > 0 && (
                    <div>
                      <dt>SGST</dt>
                      <dd data-testid="quote-sgst">{formatMoney(quote.totals.sgstPaise)}</dd>
                    </div>
                  )}
                  {quote.totals.igstPaise > 0 && (
                    <div>
                      <dt>IGST</dt>
                      <dd data-testid="quote-igst">{formatMoney(quote.totals.igstPaise)}</dd>
                    </div>
                  )}
                  <div>
                    <dt>GST</dt>
                    <dd data-testid="quote-gst">{formatMoney(quote.totals.taxPaise)}</dd>
                  </div>
                  <div>
                    <dt>Round off</dt>
                    <dd>{formatMoney(quote.totals.roundoffPaise)}</dd>
                  </div>
                  <div className="pos-totals-grand">
                    <dt>Bill total</dt>
                    <dd data-testid="bill-total">{formatMoney(quote.totals.totalPaise)}</dd>
                  </div>
                </dl>
              </div>
            )}

            {quote && !quote.rx.ok && quote.rx.error && (
              <Alert tone="warning" title="Prescription required">
                <p>{quote.rx.error.message}</p>
                <p className="pos-alert-guidance">
                  A pharmacist must capture and verify the prescription before restricted items can be billed.{' '}
                  <a
                    href="/prescriptions"
                    className="text-link"
                    onClick={(event) => {
                      event.preventDefault()
                      navigate('/prescriptions')
                    }}
                  >
                    Open prescription workspace <Icon name="arrowRight" size={13} />
                  </a>
                </p>
              </Alert>
            )}

            {quote && quote.discount.requiresOverride && (
              <Alert tone="warning" title="Discount exceeds your role limit">
                <p>
                  {quote.discount.violations.map((violation) => violation.message).join(' ')} Ask an owner (discount override) to post this bill.
                </p>
              </Alert>
            )}

            <div className="pos-discount-row">
              <div className="field">
                <label htmlFor="billing-discount">Bill discount (₹)</label>
                <input
                  id="billing-discount"
                  type="text"
                  inputMode="decimal"
                  placeholder="0.00"
                  value={billDiscount}
                  aria-invalid={discountPaise === null ? true : undefined}
                  onChange={(event) => setBillDiscount(event.target.value)}
                />
                {discountPaise === null && <span className="field-error">Enter rupees with up to 2 decimals.</span>}
              </div>
              <label className="checkbox-row pos-roundoff">
                <input type="checkbox" checked={roundOff} onChange={(event) => setRoundOff(event.target.checked)} />
                <span>Round off to nearest rupee</span>
              </label>
            </div>
            {!canOverrideDiscount && (
              <p className="pos-hint">Your role can discount up to the configured bill threshold; larger discounts are blocked by the API.</p>
            )}

            <div className="pos-tender-section">
              <div className="pos-tender-head">
                <h4>Payment tenders</h4>
                <button type="button" className="text-button" onClick={resetTendersToTotal} disabled={totalPaise === null}>
                  Reset to cash total
                </button>
              </div>
              <p className="pos-hint">Enter the amounts for one or more modes. The allocations must add up to the bill total. Digital tenders can be left pending until the payment is confirmed.</p>

              <div className="pos-tender-grid">
                <div className="pos-tender-row">
                  <span className="pos-tender-mode">Cash</span>
                  <input aria-label="Cash amount" type="text" inputMode="decimal" placeholder="0.00" value={tenders.cash.amount} onChange={(event) => updateTender('cash', { amount: event.target.value })} />
                  <input aria-label="Cash tendered" type="text" inputMode="decimal" placeholder="Tendered (optional)" value={tenders.cash.tendered} onChange={(event) => updateTender('cash', { tendered: event.target.value })} />
                </div>
                {(['upi', 'card'] as const).map((mode) => (
                  <div className="pos-tender-row" key={mode}>
                    <span className="pos-tender-mode">{modeLabel(mode)}</span>
                    <input
                      aria-label={`${modeLabel(mode)} amount`}
                      type="text"
                      inputMode="decimal"
                      placeholder="0.00"
                      value={tenders[mode].amount}
                      onChange={(event) => updateTender(mode, { amount: event.target.value })}
                    />
                    <input
                      aria-label={`${modeLabel(mode)} reference`}
                      type="text"
                      placeholder="Payment reference (optional)"
                      value={tenders[mode].reference}
                      onChange={(event) => updateTender(mode, { reference: event.target.value })}
                    />
                    <label className="checkbox-row pos-tender-confirm">
                      <input
                        type="checkbox"
                        checked={tenders[mode].confirmed}
                        aria-label={`${modeLabel(mode)} payment confirmed`}
                        onChange={(event) => updateTender(mode, { confirmed: event.target.checked })}
                      />
                      <span>Confirmed</span>
                    </label>
                  </div>
                ))}
                <div className="pos-tender-row">
                  <span className="pos-tender-mode">Credit</span>
                  <input aria-label="Credit amount" type="text" inputMode="decimal" placeholder="0.00" value={tenders.credit.amount} onChange={(event) => updateTender('credit', { amount: event.target.value })} />
                  <input aria-label="Credit reference" type="text" placeholder="Reference (optional)" value={tenders.credit.reference} onChange={(event) => updateTender('credit', { reference: event.target.value })} />
                </div>
              </div>

              <div className="pos-tender-summary" data-testid="tender-summary">
                <span>
                  Allocated <strong>{formatMoney(tenderSummary.allocatedPaise)}</strong>
                  {totalPaise !== null && (
                    <>
                      {' '}of <strong>{formatMoney(totalPaise)}</strong>
                    </>
                  )}
                </span>
                {tenderSummary.changePaise > 0 && <span>Change due <strong>{formatMoney(tenderSummary.changePaise)}</strong></span>}
              </div>
              {tenderSummary.issue && (tendersTouched || tenders.cash.amount !== '' || tenders.upi.amount !== '') && (
                <p className="pos-line-issue" role="status">
                  <Icon name="alert" size={14} /> {tenderSummary.issue}
                </p>
              )}
              {!tendersTouched && tenders.cash.amount === '' && totalPaise === null && (
                <p className="pos-hint">The cash tender fills automatically once the bill total is calculated.</p>
              )}
            </div>

            {postError && !rxError && !shiftError && (
              <Alert tone="error" title="Sale not posted" onDismiss={() => setPostError(null)}>
                {postError.message}
              </Alert>
            )}
            {rxError && postError && (
              <Alert tone="error" title="Prescription gate blocked this sale" onDismiss={() => setPostError(null)}>
                <p>{postError.message}</p>
                <p className="pos-alert-guidance">
                  <a
                    href="/prescriptions"
                    className="text-link"
                    onClick={(event) => {
                      event.preventDefault()
                      navigate('/prescriptions')
                    }}
                  >
                    Open prescription workspace <Icon name="arrowRight" size={13} />
                  </a>{' '}
                  — capture, have a pharmacist verify the line, then select the prescription above.
                </p>
              </Alert>
            )}
            {shiftError && postError && (
              <Alert tone="warning" title="Cash shift required" onDismiss={() => setPostError(null)}>
                <p>{postError.message}</p>
                <p className="pos-alert-guidance">
                  Open a cash shift for this operator in Daily close, then post the bill again. The cart and tender amounts are still here.{' '}
                  <a
                    href="/closing"
                    className="text-link"
                    onClick={(event) => {
                      event.preventDefault()
                      navigate('/closing')
                    }}
                  >
                    Go to Daily close <Icon name="arrowRight" size={13} />
                  </a>
                </p>
              </Alert>
            )}

            <button type="button" className="btn btn-primary btn-lg btn-full pos-post-btn" onClick={() => void postSale()} disabled={!canPost}>
              {posting ? <Spinner size={16} /> : <Icon name="check" size={17} />}
              {posting ? 'Posting sale…' : quote ? `Post sale · ${formatMoney(quote.totals.totalPaise)}` : 'Post sale'}
            </button>
            <p className="pos-post-hint">
              Stock, invoice number, tenders and the audit trail commit in one transaction. Press <kbd>Ctrl</kbd>+<kbd>Enter</kbd> (<kbd>⌘</kbd>+<kbd>Enter</kbd> on macOS) to post; the button
              and shortcut share one in-flight guard so a repeated press cannot post twice. If a retry is needed after a network fault the same idempotency key is reused.
            </p>
            {!quote && cart.length > 0 && !cartIssue && !quoteLoading && !quoteError && discountPaise !== null && (
              <p className="pos-hint">Waiting for the server quote before posting.</p>
            )}
          </section>
        </aside>
      </div>
    </div>
  )
}

function SaleSuccessPanel({
  sale,
  store,
  onOpenInvoice,
  onDismiss,
}: {
  sale: SaleDetail
  store: StoreSummary
  onOpenInvoice: (invoiceNo: string) => void
  onDismiss: () => void
}) {
  const [receiptHtml, setReceiptHtml] = useState('')
  const [receiptFormat, setReceiptFormat] = useState<'a4' | 'thermal' | ''>('')
  const [receiptError, setReceiptError] = useState('')
  const [printing, setPrinting] = useState<'a4' | 'thermal' | ''>('')
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const row = sale.sale
  const customer = (row.customerSnapshot ?? {}) as { name?: string; phone?: string }
  const total = Number(row.total_paise)
  const tenders = sale.tenders ?? []

  async function printReceipt(format: 'a4' | 'thermal') {
    setPrinting(format)
    setReceiptError('')
    try {
      const width = format === 'thermal' ? `&width=${store.receiptWidth === '58mm' ? '58mm' : '80mm'}` : ''
      const html = await fetchReceiptHtml(`/sales/${row.id}/receipt?format=${format}${width}`)
      setReceiptHtml(html)
      setReceiptFormat(format)
    } catch (error) {
      setReceiptError(errorMessage(error))
    } finally {
      setPrinting('')
    }
  }

  return (
    <section className="panel pos-success" data-testid="sale-success" aria-labelledby="sale-success-heading">
      <div className="pos-success-head">
        <div>
          <span className="eyebrow">Posted to the local ledger</span>
          <h2 id="sale-success-heading">Sale posted</h2>
          <p className="panel-sub">
            Invoice <strong>{row.invoice_no}</strong> · {formatDateTime(row.sold_at)} · {customer.name || 'Walk-in customer'}
          </p>
        </div>
        <div className="pos-success-actions">
          <button type="button" className="btn btn-primary" onClick={() => onOpenInvoice(row.invoice_no)}>
            <Icon name="invoices" size={16} /> Open invoice
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={printing !== ''}
            onClick={() => void printReceipt('a4')}
          >
            {printing === 'a4' ? <Spinner size={14} /> : <Icon name="invoices" size={16} />} Print A4 receipt
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={printing !== ''}
            onClick={() => void printReceipt('thermal')}
          >
            {printing === 'thermal' ? <Spinner size={14} /> : <Icon name="invoices" size={16} />} Print thermal receipt
          </button>
          <button type="button" className="btn btn-ghost" onClick={onDismiss}>
            Dismiss
          </button>
        </div>
      </div>

      <div className="pos-success-grid">
        <div>
          <h3 className="pos-mini-heading">Items</h3>
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Item</th>
                  <th>Qty</th>
                  <th>Batch / lot</th>
                  <th className="pos-num">Total</th>
                </tr>
              </thead>
              <tbody>
                {sale.lines.map((line) => (
                  <tr key={line.id}>
                    <td>
                      <strong>{line.product?.name}</strong>
                      {line.product?.strength ? ` · ${line.product.strength}` : ''}
                    </td>
                    <td>
                      {line.qty_units} × {line.product?.unitLabel ?? line.unit_code} <span className="pos-muted">({line.qty_base} {line.product?.baseUnitLabel ?? 'base'})</span>
                    </td>
                    <td>{line.lots.map((lot) => `${lot.batch_snapshot} (${lot.qty_base})`).join(', ') || '—'}</td>
                    <td className="pos-num">{formatMoney(line.line_total_paise)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
        <div className="pos-success-totals">
          <h3 className="pos-mini-heading">Payment</h3>
          <dl className="pos-totals">
            <div>
              <dt>Taxable value</dt>
              <dd>{formatMoney(row.taxable_paise)}</dd>
            </div>
            <div>
              <dt>GST</dt>
              <dd>{formatMoney(Number(row.cgst_paise) + Number(row.sgst_paise) + Number(row.igst_paise))}</dd>
            </div>
            <div>
              <dt>Round off</dt>
              <dd>{formatMoney(row.roundoff_paise)}</dd>
            </div>
            <div className="pos-totals-grand">
              <dt>Total paid</dt>
              <dd>{formatMoney(total)}</dd>
            </div>
          </dl>
          <ul className="pos-success-tenders">
            {tenders.map((tender) => (
              <li key={tender.id}>
                <span>
                  {modeLabel(tender.mode)} {tender.reference ? `· ${tender.reference}` : ''}
                </span>
                <span>
                  {formatMoney(tender.amount_paise)} <StatusPill tone={statusTone(tender.status)}>{titleCase(tender.status)}</StatusPill>
                </span>
              </li>
            ))}
          </ul>
          {tenders.some((tender) => tender.change_paise > 0) && (
            <p className="pos-hint">Change due: {formatMoney(tenders.reduce((sum, tender) => sum + Number(tender.change_paise ?? 0), 0))}</p>
          )}
          <p className="pos-hint">Printed receipts and reprints are recorded in the invoice print log.</p>
        </div>
      </div>

      {receiptError && (
        <Alert tone="error" onDismiss={() => setReceiptError('')}>
          {receiptError}
        </Alert>
      )}
      {receiptHtml && (
        <div className="pos-receipt-preview">
          <div className="pos-receipt-preview-head">
            <div>
              <span className="eyebrow">Receipt ready</span>
              <h3 className="pos-mini-heading">Print preview · {receiptFormat === 'a4' ? 'A4' : `${store.receiptWidth === '58mm' ? '58mm' : '80mm'} thermal`}</h3>
            </div>
            <button type="button" className="btn btn-primary btn-sm" onClick={() => iframeRef.current?.contentWindow?.print()}>
              <Icon name="invoices" size={15} /> Print / Save PDF
            </button>
          </div>
          <iframe ref={iframeRef} title="Printable receipt" className="pos-receipt-frame" srcDoc={receiptHtml} />
        </div>
      )}
    </section>
  )
}
