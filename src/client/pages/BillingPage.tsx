import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import type { StoreSummary, User } from '../api'
import { ApiError, api, errorCode, errorMessage, formatBusinessDate, formatDateTime } from '../api'
import { Icon } from '../components/Icons'
import { Alert, PageHeader, Spinner, StatusPill } from '../components/Ui'
import WholesaleBillingPage from './WholesaleBillingPage'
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
  /** True once the operator has confirmed the batch/lot allocation for this line. */
  lotsConfirmed: boolean
  /** The exact allocation the operator confirmed; pinned on POST and preserved in held bills. */
  confirmedLots: Array<{ lotId: string; qtyBase: number }> | null
}

interface DraftItem {
  productId: string
  unitCode: string
  qtyUnits: number
  lots?: Array<{ lotId: string; qtyBase: number }>
  unitPricePaise?: number
  discountPaise?: number
}

interface DraftTender {
  mode: TenderMode
  amountPaise: number
  tenderedPaise?: number
  reference?: string | null
  status?: 'pending' | 'confirmed'
}

interface DraftPayload {
  items?: DraftItem[]
  billDiscountPaise?: number
  roundOff?: boolean
  prescriptionId?: string
  /** POS-11 explicit offer selection (omitted = auto-apply best eligible offers; [] = none). */
  offerIds?: string[]
  tenders?: DraftTender[]
  notes?: string
}

interface HeldDraft {
  id: string
  label: string | null
  status: string
  customer_id: string | null
  customer: { name?: string; phone?: string }
  payload: DraftPayload
  created_at?: string
  updated_at: string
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
  offerDiscountPaise?: number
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
  offerDiscountPaise?: number
  taxablePaise: number
  cgstPaise: number
  sgstPaise: number
  igstPaise: number
  taxPaise: number
  roundoffPaise: number
  totalPaise: number
  lineTotalPaise: number
}

interface OfferAppliedView {
  offerId: string
  code: string
  name: string
  kind: string
  discountPaise: number
  exclusive: boolean
  why: string
  lines: Array<{ lineIndex: number; productId: string; productName: string; discountPaise: number; reason: string }>
}
interface OfferAvailableView {
  offerId: string
  code: string
  name: string
  kind: string
  priority: number
  stackable: boolean
  potentialDiscountPaise: number
  eligibleLineIndexes: number[]
  applied: boolean
  why: string
}
interface QuoteOffers {
  mode: 'auto' | 'selected'
  applied: OfferAppliedView[]
  available: OfferAvailableView[]
  totalOfferDiscountPaise: number
  lineDiscounts: number[]
}

interface QuoteResponse {
  lines: QuoteLine[]
  totals: QuoteTotals
  warnings: Array<{ code: string; message: string }>
  discount: { requiresOverride: boolean; canOverride: boolean; violations: Array<{ message: string }> }
  rx: { ok: boolean; prescriptionId: string | null; error: { code: string; message: string } | null }
  /** POS-11: eligible/applied offers with per-line amounts and why. */
  offers?: QuoteOffers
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

/** True when a scanned/typed code is an exact barcode or SKU for a result row. */
function isExactCodeMatch(item: ProductSearchItem, code: string): boolean {
  const wanted = code.trim().toLowerCase()
  if (!wanted) return false
  if (item.barcode && item.barcode.trim().toLowerCase() === wanted) return true
  if (item.skuCode && item.skuCode.trim().toLowerCase() === wanted) return true
  return false
}

/** True when a result row looks like the medicine described by a numeric barcode. */
function isBarcodeLike(code: string): boolean {
  return /^[0-9]{6,18}$/.test(code.trim())
}

function manualAllocations(line: CartLine): Array<{ lotId: string; qtyBase: number }> {
  return line.lots
    .map((lot) => ({ lotId: lot.id, qtyBase: Number((line.lotQty[lot.id] ?? '').trim() || 0) }))
    .filter((allocation) => Number.isInteger(allocation.qtyBase) && allocation.qtyBase > 0)
}

function batchLabelFor(line: CartLine, lotId: string): string {
  return line.lots.find((lot) => lot.id === lotId)?.batchNo ?? shortId(lotId)
}

function heldLabelFor(lineCount: number, customerName: string): string {
  const time = new Intl.DateTimeFormat('en-IN', { hour: '2-digit', minute: '2-digit' }).format(new Date())
  return `Counter bill · ${time} · ${lineCount} line${lineCount === 1 ? '' : 's'}${customerName ? ` · ${customerName}` : ''}`.slice(0, 120)
}

function heldItemCount(draft: HeldDraft): number {
  return Array.isArray(draft.payload?.items) ? draft.payload.items.length : 0
}

function RetailBillingPage({ user, store, navigate }: BillingPageProps) {
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<ProductSearchItem[]>([])
  const [searchState, setSearchState] = useState<'idle' | 'loading' | 'done' | 'error'>('idle')
  const [searchError, setSearchError] = useState('')
  const [searchNote, setSearchNote] = useState('')
  const [addingId, setAddingId] = useState('')
  const addingIdRef = useRef('')
  addingIdRef.current = addingId
  const searchRef = useRef<HTMLInputElement>(null)
  const unknownCodeRef = useRef<HTMLDivElement>(null)
  const searchSeq = useRef(0)
  // SYS-02 scanner wedge: a scanner sends the barcode and Enter before the 250 ms
  // debounce fires. `pendingScanRef` remembers that Enter so the flushed lookup can
  // add an exact match (or show the unknown-code recovery panel) in one keystroke.
  const pendingScanRef = useRef<string | null>(null)
  const searchedQueryRef = useRef('')
  const queryRef = useRef('')
  const addProductRef = useRef<(item: ProductSearchItem) => Promise<void>>(async () => {})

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
  /** POS-11: null = auto-apply the deterministic best eligible offers; an array = explicit selection. */
  const [selectedOfferIds, setSelectedOfferIds] = useState<string[] | null>(null)
  const [tenders, setTenders] = useState<TenderDrafts>(emptyTenderDrafts)
  const [tendersTouched, setTendersTouched] = useState(false)

  const [posting, setPosting] = useState(false)
  const [postError, setPostError] = useState<{ code: string; message: string } | null>(null)
  const [postRetryable, setPostRetryable] = useState(false)
  const [postedSale, setPostedSale] = useState<SaleDetail | null>(null)
  const [postedRecovered, setPostedRecovered] = useState(false)
  const [recoveryKind, setRecoveryKind] = useState<'replay' | 'conflict' | null>(null)
  const [conflictUnresolved, setConflictUnresolved] = useState(false)
  const [conflictAck, setConflictAck] = useState(false)

  const [notice, setNotice] = useState('')
  const [activeResult, setActiveResult] = useState(0)
  const [heldOpen, setHeldOpen] = useState(false)
  const [heldDrafts, setHeldDrafts] = useState<HeldDraft[]>([])
  const [heldLoading, setHeldLoading] = useState(false)
  const [heldError, setHeldError] = useState('')
  const [heldCancelId, setHeldCancelId] = useState('')
  const [holding, setHolding] = useState(false)
  const [holdError, setHoldError] = useState('')
  const [activeDraftId, setActiveDraftId] = useState('')
  const [activeDraftLabel, setActiveDraftLabel] = useState('')
  const [draftBaseline, setDraftBaseline] = useState<{ customerId: string; prescriptionId: string } | null>(null)

  const quoteSeq = useRef(0)
  const idemRef = useRef<string | null>(null)
  const postLockRef = useRef(false)
  const networkFailureRef = useRef(false)
  const qtyRefs = useRef<Record<string, HTMLInputElement | null>>({})
  const pendingQtyFocusRef = useRef<string | null>(null)
  const customerRef = useRef<HTMLSelectElement>(null)
  const cashRef = useRef<HTMLInputElement>(null)
  const heldPanelRef = useRef<HTMLElement>(null)
  const uiFlagsRef = useRef({ heldOpen: false, query: '' })
  const postSaleRef = useRef<() => void>(() => {})
  const holdBillRef = useRef<() => void>(() => {})
  const toggleHeldRef = useRef<() => void>(() => {})

  const canOverrideDiscount = user.permissions.includes('sale.discount.override')
  const canManagePayments = user.permissions.includes('payment.manage')
  const canReadCatalogue = user.permissions.includes('catalog.read')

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
      if (seq !== searchSeq.current || queryRef.current.trim() !== q) return
      setResults(res.items)
      setSearchState('done')
      searchedQueryRef.current = q
      setSearchNote(res.fuzzyFallback && res.items.length > 0 ? 'No direct match — showing the closest product names.' : '')
      // A scanner's Enter arrived before the debounced lookup: resolve it now.
      if (pendingScanRef.current === q) {
        pendingScanRef.current = null
        const exact = res.items.filter((item) => isExactCodeMatch(item, q))
        const target = exact.length === 1 ? exact[0] : res.items.length === 1 ? res.items[0] : null
        if (target) {
          const blocked = productBlockReason(target)
          if (blocked) {
            setSearchError(`"${target.name}" cannot be added: ${blocked}`)
          } else if (addingIdRef.current !== target.id) {
            // Add through the latest render's handler (never the stale first-render cart closure).
            await addProductRef.current(target)
          }
        } else if (res.items.length > 1) {
          // Several variants match: never guess. Highlight the first row for ↑/↓ + Enter.
          setActiveResult(0)
        }
      }
    } catch (error) {
      if (seq !== searchSeq.current) return
      pendingScanRef.current = null
      setSearchState('error')
      setSearchError(errorMessage(error))
      setResults([])
    }
  }, [])

  useEffect(() => {
    const timer = window.setTimeout(() => void runSearch(query), 250)
    return () => window.clearTimeout(timer)
  }, [query, runSearch])

  // At the 125% equivalent (1093×614) the fixed bill bar can cover the lower part of
  // the lookup panel. When an unknown code shows the recovery panel, scroll just
  // enough (respecting scroll-margin-bottom) that Retry / Search by name are visible.
  useEffect(() => {
    if (searchState !== 'done' || results.length > 0 || query.trim() === '') return
    const timer = window.setTimeout(() => unknownCodeRef.current?.scrollIntoView({ block: 'nearest', behavior: 'auto' }), 60)
    return () => window.clearTimeout(timer)
  }, [searchState, results.length, query])

  const loadHeldDrafts = useCallback(async () => {
    setHeldLoading(true)
    try {
      const res = await api<{ items: HeldDraft[] }>('/sale-drafts?status=held&limit=50')
      setHeldDrafts(res.items)
    } catch (error) {
      setHeldError(errorMessage(error))
      setHeldDrafts([])
    } finally {
      setHeldLoading(false)
    }
  }, [])

  function resetSearch() {
    setQuery('')
    setResults([])
    setSearchState('idle')
    setSearchError('')
    setSearchNote('')
    setActiveResult(0)
    pendingScanRef.current = null
    searchedQueryRef.current = ''
    queryRef.current = ''
  }

  /** Retry the same unknown code from the recovery panel or with Enter. */
  function retryUnknownSearch() {
    const code = query.trim()
    if (!code) return
    pendingScanRef.current = code
    void runSearch(code)
  }

  /** Leave the unknown code behind and give the search box a clean start for a name lookup. */
  function clearForNameSearch() {
    resetSearch()
    searchRef.current?.focus()
    window.setTimeout(() => searchRef.current?.focus(), 0)
  }

  function closeHeld() {
    setHeldOpen(false)
    setHeldCancelId('')
    window.setTimeout(() => searchRef.current?.focus(), 0)
  }

  useEffect(() => {
    // Counter opens with search focused so the first keystroke starts a lookup.
    searchRef.current?.focus()
    void loadHeldDrafts()
  }, [loadHeldDrafts])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // The shell's published shortcut guide (F1 / ? / topbar) owns the dialog: counter shortcuts stay inert while it is open.
      if (document.querySelector('[data-testid="shortcut-guide"]')) return
      // Read UI flags from a ref so the listener never acts on a stale held/query closure.
      const { heldOpen: heldOpenNow, query: queryNow } = uiFlagsRef.current
      const target = event.target as HTMLElement | null
      const tag = target?.tagName ?? ''
      const editable = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(target?.isContentEditable)
      if (event.altKey && event.code === 'KeyC') {
        event.preventDefault()
        customerRef.current?.focus()
        return
      }
      if (event.altKey && event.code === 'KeyT') {
        event.preventDefault()
        cashRef.current?.focus()
        cashRef.current?.select()
        return
      }
      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
        event.preventDefault()
        if (!event.repeat) postSaleRef.current()
        return
      }
      if (event.code === 'F2') {
        event.preventDefault()
        if (!event.repeat) holdBillRef.current()
        return
      }
      if (event.code === 'F3') {
        event.preventDefault()
        if (!event.repeat) toggleHeldRef.current()
        return
      }
      if (heldOpenNow) {
        // Arrow/Enter navigation is handled inside the held-bill list; keep other shortcuts inert.
        if (event.key === 'Escape') {
          event.preventDefault()
          closeHeld()
        }
        return
      }
      if (event.key === '/' && !editable) {
        event.preventDefault()
        searchRef.current?.focus()
        searchRef.current?.select()
        return
      }
      if (event.key === 'Escape' && editable && target !== searchRef.current) {
        // Esc leaves any other field and returns focus to product search (search's own handler clears/blur it).
        event.preventDefault()
        target?.blur()
        searchRef.current?.focus()
        return
      }
      if (event.key === 'Escape' && !editable) {
        if (queryNow.trim()) {
          event.preventDefault()
          resetSearch()
          return
        }
        if (document.activeElement === searchRef.current) {
          event.preventDefault()
          searchRef.current?.blur()
        }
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
      // Adding the same variant again increments the quantity; the previous lot confirmation no longer applies.
      pendingQtyFocusRef.current = existing.key
      setCart((lines) =>
        lines.map((line) => (line.key === existing.key ? { ...line, qtyUnits: line.qtyUnits + 1, lotsConfirmed: false, confirmedLots: null } : line)),
      )
      resetSearch()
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
      const key = `${item.id}-${Date.now()}`
      const line: CartLine = {
        key,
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
        lotsConfirmed: false,
        confirmedLots: null,
      }
      pendingQtyFocusRef.current = key
      setCart((lines) => [...lines, line])
      resetSearch()
    } catch (error) {
      setSearchError(errorMessage(error))
    } finally {
      setAddingId('')
    }
  }


  function updateLine(key: string, patch: Partial<CartLine>) {
    setCart((lines) => lines.map((line) => (line.key === key ? { ...line, ...patch } : line)))
  }

  function changeUnit(line: CartLine, unitCode: string) {
    const unit = line.units.find((u) => u.code === unitCode)
    if (!unit) return
    updateLine(line.key, { unitCode, unitFactor: unit.factorToBase, manual: false, lotQty: {}, lotsConfirmed: false, confirmedLots: null })
  }

  function toggleManual(line: CartLine, manual: boolean) {
    if (manual) updateLine(line.key, { manual: true, lotQty: fefoFill(line), lotsConfirmed: false, confirmedLots: null })
    else updateLine(line.key, { manual: false, lotQty: {}, lotsConfirmed: false, confirmedLots: null })
  }

  function removeLine(key: string) {
    setCart((lines) => lines.filter((line) => line.key !== key))
  }

  /**
   * Confirm the exact lots shown by the current server quote for this line.
   * The confirmed split is pinned on POST (instead of re-running a fresh FEFO
   * plan) and is what the receipt's batch/lot column reflects.
   */
  function confirmLots(line: CartLine, index: number, focusSearch = false) {
    const quoteLine = quote?.lines[index]
    if (!quoteLine || cartLineIssue(line)) return
    updateLine(line.key, {
      lotsConfirmed: true,
      confirmedLots: quoteLine.lots.map((lot) => ({ lotId: lot.lotId, qtyBase: lot.qtyBase })),
    })
    if (focusSearch) searchRef.current?.focus()
  }

  useEffect(() => {
    // Focus the quantity input of the line that was just added / incremented, selecting its value for overtype.
    const key = pendingQtyFocusRef.current
    if (!key) return
    const input = qtyRefs.current[key]
    if (input) {
      input.focus()
      input.select()
      pendingQtyFocusRef.current = null
    }
  }, [cart])

  useEffect(() => {
    // Keep the highlighted result valid whenever a new result page arrives.
    setActiveResult(0)
  }, [results])

  useEffect(() => {
    if (!results.length) return
    document.getElementById(`pos-result-${activeResult}`)?.scrollIntoView({ block: 'nearest' })
  }, [activeResult, results.length])

  useEffect(() => {
    // If a fresh quote allocates different lots than the operator confirmed (e.g. stock moved), confirmation is reset.
    if (!quote) return
    setCart((lines) => {
      let changed = false
      const next = lines.map((line, index) => {
        if (!line.lotsConfirmed || !line.confirmedLots) return line
        const quoteLine = quote.lines[index]
        const actual = quoteLine?.lots.map((lot) => ({ lotId: lot.lotId, qtyBase: lot.qtyBase })) ?? null
        const same = actual !== null && JSON.stringify(actual) === JSON.stringify(line.confirmedLots)
        if (same) return line
        changed = true
        return { ...line, lotsConfirmed: false, confirmedLots: null }
      })
      return changed ? next : lines
    })
  }, [quote])

  const discountPaise = parseRupeesToPaise(billDiscount)
  const cartIssue = cart.map(cartLineIssue).find(Boolean) ?? ''

  // Any change to the cart/customer invalidates an explicit offer selection: fall back to
  // auto-apply so a stale offer id can never block checkout with OFFER_NOT_ELIGIBLE.
  const offerContextSignature = useMemo(
    () => JSON.stringify({ customerId, items: cart.map((line) => ({ productId: line.productId, unitCode: line.unitCode, qtyUnits: line.qtyUnits })) }),
    [cart, customerId],
  )
  useEffect(() => {
    setSelectedOfferIds(null)
  }, [offerContextSignature])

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
      ...(selectedOfferIds !== null ? { offerIds: selectedOfferIds } : {}),
      roundOff,
    }
  }, [cart, customerId, prescriptionId, discountPaise, roundOff, selectedOfferIds])
  const quoteSignature = useMemo(() => JSON.stringify(quoteBody), [quoteBody])

  useEffect(() => {
    const seq = ++quoteSeq.current
    // A failed post that may have committed keeps its idempotency key until a retry resolves it,
    // so editing the cart after an ambiguous failure cannot silently create a duplicate sale.
    if (!networkFailureRef.current) {
      idemRef.current = null
      setPostError(null)
      setPostRetryable(false)
    }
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
  const unconfirmedCount = cart.filter((line) => !line.lotsConfirmed).length
  const allLotsConfirmed = cart.length > 0 && unconfirmedCount === 0
  const canPost =
    cart.length > 0 &&
    Boolean(quote) &&
    !quoteLoading &&
    !quoteError &&
    !cartIssue &&
    allLotsConfirmed &&
    !posting &&
    !rxBlocked &&
    !discountBlocked &&
    !tenderSummary.issue &&
    !conflictUnresolved
  // An unconfirmed post keeps its idempotency key: holding/held bills are paused until it is resolved.
  const canHold = cart.length > 0 && !cartIssue && discountPaise !== null && !posting && !holding && !postRetryable

  // ── Draft (held bill) payload building ───────────────────────────────────
  function currentItemsPayload(): DraftItem[] {
    return cart.map((line) => {
      const base: DraftItem = { productId: line.productId, unitCode: line.unitCode, qtyUnits: line.qtyUnits }
      if (line.lotsConfirmed && line.confirmedLots) return { ...base, lots: line.confirmedLots.map((allocation) => ({ ...allocation })) }
      if (line.manual) {
        const manual = manualAllocations(line)
        if (manual.length > 0) return { ...base, lots: manual }
      }
      return base
    })
  }

  function currentDraftPayload(): DraftPayload {
    const payload: DraftPayload = { items: currentItemsPayload(), roundOff }
    if (discountPaise && discountPaise > 0) payload.billDiscountPaise = discountPaise
    if (selectedOfferIds !== null) payload.offerIds = selectedOfferIds
    if (prescriptionId) payload.prescriptionId = prescriptionId
    if (tenderSummary.payload.length > 0) {
      payload.tenders = tenderSummary.payload.map((tender) => ({
        mode: tender.mode,
        amountPaise: tender.amountPaise,
        ...(tender.tenderedPaise !== undefined ? { tenderedPaise: tender.tenderedPaise } : {}),
        ...(tender.reference ? { reference: tender.reference } : {}),
        ...(tender.status ? { status: tender.status } : {}),
      }))
    }
    return payload
  }

  // ── Held bills (POS-02 sale drafts) ──────────────────────────────────────
  async function holdBill() {
    if (postRetryable) {
      setHoldError(
        'Retry the unconfirmed post first — the same idempotency key is still in use, so holding and held bills are paused until it resolves.',
      )
      return
    }
    if (holding || posting || !canHold) return
    setHolding(true)
    setHoldError('')
    setPostError(null)
    setPostRetryable(false)
    try {
      const label = heldLabelFor(cart.length, customers.find((customer) => customer.id === customerId)?.name ?? '')
      await api<HeldDraft>('/sale-drafts', {
        method: 'POST',
        body: { label, ...(customerId ? { customerId } : {}), payload: currentDraftPayload() },
      })
      if (activeDraftId) {
        // Holding an edited resumed bill replaces the earlier draft; the new held bill is authoritative.
        try {
          await api(`/sale-drafts/${activeDraftId}/cancel`, { method: 'POST', body: {} })
        } catch {
          /* the earlier draft may already be gone; the newly held bill is still valid */
        }
      }
      idemRef.current = null
      networkFailureRef.current = false
      setCart([])
      setQuote(null)
      setQuoteError('')
      setTenders(emptyTenderDrafts())
      setTendersTouched(false)
      setBillDiscount('')
      setRoundOff(false)
      setPrescriptionId('')
      setCustomerId('')
      setActiveDraftId('')
      setActiveDraftLabel('')
      setDraftBaseline(null)
      setPostError(null)
      setPostRetryable(false)
      setNotice(`Bill held as “${label}”. No stock was reserved. Press F3 to resume it.`)
      resetSearch()
      void loadHeldDrafts()
      void loadPrescriptions()
      window.setTimeout(() => searchRef.current?.focus(), 0)
    } catch (error) {
      setHoldError(errorMessage(error))
    } finally {
      setHolding(false)
    }
  }

  async function toggleHeld() {
    if (postRetryable) {
      setHoldError(
        'Retry the unconfirmed post first — the same idempotency key is still in use, so held bills are paused until it resolves.',
      )
      return
    }
    if (heldOpen) {
      closeHeld()
      return
    }
    setHeldError('')
    setHeldCancelId('')
    setHeldOpen(true)
    await loadHeldDrafts()
  }

  function onHeldPanelKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    const buttons = Array.from(heldPanelRef.current?.querySelectorAll<HTMLButtonElement>('.pos-held-resume') ?? [])
    if (buttons.length === 0) return
    event.preventDefault()
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement)
    let next: number
    if (event.key === 'ArrowDown') next = current < 0 ? 0 : Math.min(buttons.length - 1, current + 1)
    else next = current <= 0 ? buttons.length - 1 : current - 1
    buttons[next]?.focus()
  }

  async function resumeDraft(draftId: string) {
    if (postRetryable) {
      setHeldError('Retry the unconfirmed post first — held bills are paused until it resolves.')
      return
    }
    setHeldError('')
    setHeldLoading(true)
    try {
      const draft = await api<HeldDraft>(`/sale-drafts/${draftId}`)
      if (draft.status !== 'held') {
        setHeldError('That bill is no longer held — it may already have been posted or cancelled.')
        await loadHeldDrafts()
        return
      }
      const payload = draft.payload ?? {}
      const items = Array.isArray(payload.items) ? payload.items : []
      if (items.length === 0) throw new Error('This held bill has no lines to resume.')
      const built: CartLine[] = []
      for (let index = 0; index < items.length; index += 1) {
        const item = items[index]
        const detail = await api<ProductDetail>(`/products/${item.productId}`)
        const units = detail.units.filter((unit) => unit.canSell)
        const lots = detail.stockSummary.lots.filter((lot) => (lot.balances?.saleable ?? 0) > 0)
        const unit = units.find((candidate) => candidate.code === item.unitCode) ?? units.find((candidate) => candidate.isDefaultSale) ?? units[0]
        if (!unit || lots.length === 0) throw new Error(`"${detail.product.name}" is no longer sellable, so this held bill cannot be resumed.`)
        const savedLots = Array.isArray(item.lots) ? item.lots : []
        const lotQty: Record<string, string> = {}
        for (const allocation of savedLots) lotQty[allocation.lotId] = String(allocation.qtyBase)
        // A held bill that was held after lot confirmation comes back with those exact lots pinned.
        const manual = savedLots.length > 0
        built.push({
          key: `${item.productId}-${Date.now()}-${index}`,
          productId: item.productId,
          name: detail.product.name,
          strength: detail.product.strength,
          packLabel: detail.product.packLabel,
          baseUnitLabel: detail.product.baseUnitLabel,
          units,
          unitCode: unit.code,
          unitFactor: unit.factorToBase,
          qtyUnits: item.qtyUnits,
          lots,
          totalSaleableBase: detail.stockSummary.totalSaleableBase,
          manual,
          lotQty,
          schedule: detail.currentRule?.schedule ?? 'unverified',
          rxRequired: Boolean(detail.currentRule?.prescriptionRequired),
          lotsConfirmed: manual,
          confirmedLots: manual ? savedLots.map((allocation) => ({ lotId: allocation.lotId, qtyBase: allocation.qtyBase })) : null,
        })
      }
      const nextTenders = emptyTenderDrafts()
      let hasTenders = false
      if (Array.isArray(payload.tenders)) {
        for (const tender of payload.tenders) {
          if (!tender || !(tender.mode in nextTenders)) continue
          nextTenders[tender.mode] = {
            amount: paiseToInput(tender.amountPaise),
            tendered: tender.tenderedPaise !== undefined && tender.tenderedPaise !== null ? paiseToInput(tender.tenderedPaise) : '',
            reference: tender.reference ?? '',
            confirmed: tender.status !== 'pending',
          }
          hasTenders = true
        }
      }
      const restoredCustomer = draft.customer_id ?? ''
      const restoredPrescription = payload.prescriptionId ?? ''
      idemRef.current = null
      networkFailureRef.current = false
      setCart(built)
      setCustomerId(restoredCustomer)
      setPrescriptionId(restoredPrescription)
      setBillDiscount(payload.billDiscountPaise ? paiseToInput(payload.billDiscountPaise) : '')
      setRoundOff(Boolean(payload.roundOff))
      setTenders(nextTenders)
      setTendersTouched(hasTenders)
      setActiveDraftId(draft.id)
      setActiveDraftLabel(draft.label ?? 'Held bill')
      setDraftBaseline({ customerId: restoredCustomer, prescriptionId: restoredPrescription })
      setHeldOpen(false)
      setHeldCancelId('')
      setHeldError('')
      setPostError(null)
      setPostRetryable(false)
      setQuote(null)
      setQuoteError('')
      setHoldError('')
      setNotice(`Resumed held bill “${draft.label ?? 'Held bill'}” — lines, lots, customer, discount, round-off and tenders were restored.`)
      resetSearch()
      void loadHeldDrafts()
      window.setTimeout(() => searchRef.current?.focus(), 80)
    } catch (error) {
      setHeldError(errorMessage(error))
    } finally {
      setHeldLoading(false)
    }
  }

  async function cancelHeldDraft(id: string) {
    setHeldError('')
    try {
      await api(`/sale-drafts/${id}/cancel`, { method: 'POST', body: {} })
      setHeldCancelId('')
      setNotice('Held bill cancelled — no stock or invoice was touched.')
      await loadHeldDrafts()
    } catch (error) {
      setHeldError(errorMessage(error))
    }
  }

  useEffect(() => {
    if (!heldOpen || heldLoading) return
    const first = heldPanelRef.current?.querySelector<HTMLButtonElement>('.pos-held-resume')
    if (first) first.focus()
    else heldPanelRef.current?.focus()
  }, [heldOpen, heldLoading, heldDrafts.length])

  useEffect(() => {
    // Removing every line detaches a resumed draft; the draft itself stays held and resumable via F3.
    if (cart.length === 0 && activeDraftId && !holding && !posting && !postRetryable) {
      setActiveDraftId('')
      setActiveDraftLabel('')
      setDraftBaseline(null)
    }
  }, [cart.length, activeDraftId, holding, posting, postRetryable])

  /**
   * An idempotency conflict proves an earlier attempt under this key was recorded (with a different
   * payload, e.g. the cart was edited after an unconfirmed post). Find that committed sale by key and
   * recover it: never claim "no sale was posted", never clear the key into a second post.
   */
  async function recoverCommittedSale(key: string): Promise<boolean> {
    try {
      const list = await api<{ items: Array<{ id: string; invoice_no: string; idempotency_key?: string | null }> }>('/sales?limit=100')
      const match = list.items.find((item) => item.idempotency_key === key)
      if (!match) return false
      const detail = await api<SaleDetail>(`/sales/${match.id}`)
      idemRef.current = null
      networkFailureRef.current = false
      setPostedRecovered(true)
      setRecoveryKind('conflict')
      setPostedSale(detail)
      setPostError(null)
      setPostRetryable(false)
      setConflictUnresolved(false)
      setConflictAck(false)
      setHeldOpen(false)
      setHeldCancelId('')
      setActiveDraftId('')
      setActiveDraftLabel('')
      setDraftBaseline(null)
      setCart([])
      setQuote(null)
      setQuoteError('')
      setTenders(emptyTenderDrafts())
      setTendersTouched(false)
      setBillDiscount('')
      setRoundOff(false)
      setPrescriptionId('')
      setCustomerId('')
      setHoldError('')
      resetSearch()
      void loadPrescriptions()
      void loadHeldDrafts()
      window.scrollTo({ top: 0, behavior: 'auto' })
      return true
    } catch {
      return false
    }
  }

  /** Explicit, acknowledged abandon of an unresolved conflict: the key is cleared only after the operator confirms they checked Invoices. */
  function discardAmbiguousBill() {
    idemRef.current = null
    networkFailureRef.current = false
    setPostError(null)
    setPostRetryable(false)
    setConflictUnresolved(false)
    setConflictAck(false)
    setHeldOpen(false)
    setActiveDraftId('')
    setActiveDraftLabel('')
    setDraftBaseline(null)
    setCart([])
    setQuote(null)
    setQuoteError('')
    setTenders(emptyTenderDrafts())
    setTendersTouched(false)
    setBillDiscount('')
    setRoundOff(false)
    setPrescriptionId('')
    setCustomerId('')
    setHoldError('')
    resetSearch()
    setNotice('Cart discarded after checking Invoices. If the earlier attempt was posted it is listed there — do not bill it again.')
    void loadPrescriptions()
    void loadHeldDrafts()
    window.setTimeout(() => searchRef.current?.focus(), 0)
  }

  async function postSale() {
    if (!quote || posting || postLockRef.current || !canPost) return
    postLockRef.current = true
    setPosting(true)
    setPostError(null)
    setPostRetryable(false)
    setConflictAck(false)
    setHoldError('')
    setNotice('')
    const key = idemRef.current ?? newIdempotencyKey(activeDraftId ? 'draft-post' : 'sale')
    idemRef.current = key
    try {
      let res: SaleDetail
      const baseline = draftBaseline
      if (activeDraftId && baseline && (customerId !== baseline.customerId || prescriptionId !== baseline.prescriptionId)) {
        // The draft-post merge cannot clear a stored customer/prescription, so a changed selection
        // is saved as a fresh draft and the old one is cancelled before posting.
        const fresh = await api<HeldDraft>('/sale-drafts', {
          method: 'POST',
          body: {
            label: heldLabelFor(cart.length, customers.find((customer) => customer.id === customerId)?.name ?? ''),
            ...(customerId ? { customerId } : {}),
            payload: currentDraftPayload(),
          },
        })
        try {
          await api(`/sale-drafts/${activeDraftId}/cancel`, { method: 'POST', body: {} })
        } catch {
          /* the old draft may already be gone; the fresh draft is authoritative for this post */
        }
        setActiveDraftId(fresh.id)
        setDraftBaseline({ customerId, prescriptionId })
        res = await api<SaleDetail>(`/sale-drafts/${fresh.id}/post`, { method: 'POST', body: { idempotencyKey: key } })
      } else if (activeDraftId && baseline) {
        res = await api<SaleDetail>(`/sale-drafts/${activeDraftId}/post`, {
          method: 'POST',
          body: { idempotencyKey: key, payload: currentDraftPayload() },
        })
      } else {
        res = await api<SaleDetail>('/sales', {
          method: 'POST',
          body: {
            idempotencyKey: key,
            items: currentItemsPayload(),
            ...(customerId ? { customerId } : {}),
            ...(prescriptionId ? { prescriptionId } : {}),
            ...(discountPaise && discountPaise > 0 ? { billDiscountPaise: discountPaise } : {}),
            ...(selectedOfferIds !== null ? { offerIds: selectedOfferIds } : {}),
            roundOff,
            tenders: tenderSummary.payload,
          },
        })
      }
      const wasAmbiguous = networkFailureRef.current
      idemRef.current = null
      setPostedRecovered(wasAmbiguous)
      setRecoveryKind(wasAmbiguous ? 'replay' : null)
      networkFailureRef.current = false
      setPostedSale(res)
      setPostError(null)
      setPostRetryable(false)
      setConflictUnresolved(false)
      setConflictAck(false)
      setHeldOpen(false)
      setHeldCancelId('')
      setActiveDraftId('')
      setActiveDraftLabel('')
      setDraftBaseline(null)
      setCart([])
      setQuote(null)
      setQuoteError('')
      setTenders(emptyTenderDrafts())
      setTendersTouched(false)
      setBillDiscount('')
      setRoundOff(false)
      setPrescriptionId('')
      setCustomerId('')
      resetSearch()
      void loadPrescriptions()
      void loadHeldDrafts()
      window.scrollTo({ top: 0, behavior: 'auto' })
    } catch (error) {
      const code = errorCode(error)
      setPostError({ code, message: errorMessage(error) })
      setHeldOpen(false)
      setHeldCancelId('')
      if (code === 'IDEMPOTENCY_CONFLICT') {
        // The server already recorded this key under a different payload (e.g. the cart was edited after an
        // unconfirmed post). That proves an earlier attempt exists: keep the key, never say "no sale was posted",
        // and recover the committed invoice by idempotency key instead of allowing a second sale.
        networkFailureRef.current = true
        setPostRetryable(true)
        const recovered = await recoverCommittedSale(key)
        if (!recovered) setConflictUnresolved(true)
        return
      }
      const retryable = !(error instanceof ApiError && error.status >= 400 && error.status < 500)
      setPostRetryable(retryable)
      if (retryable) {
        // The server may already have committed: keep the key so the next attempt replays instead of duplicating.
        networkFailureRef.current = true
      } else {
        idemRef.current = null
        networkFailureRef.current = false
        setConflictUnresolved(false)
        setConflictAck(false)
        setRecoveryKind(null)
      }
    } finally {
      postLockRef.current = false
      setPosting(false)
    }
  }

  queryRef.current = query
  addProductRef.current = addProduct
  uiFlagsRef.current = { heldOpen, query }
  postSaleRef.current = () => {
    void postSale()
  }
  holdBillRef.current = () => {
    void holdBill()
  }
  toggleHeldRef.current = () => {
    void toggleHeld()
  }

  function openInvoice(invoiceNo: string) {
    window.history.pushState(null, '', `/invoices?invoice=${encodeURIComponent(invoiceNo)}`)
    window.dispatchEvent(new PopStateEvent('popstate'))
  }

  function onSearchKeyDown(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      if (results.length > 0) setActiveResult((current) => Math.min(results.length - 1, current + 1))
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      if (results.length > 0) setActiveResult((current) => Math.max(0, current - 1))
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      const code = query.trim()
      if (!code) return
      // Scanner wedge: the barcode + Enter can arrive before the 250 ms debounce lookup.
      // Flush the lookup now; `runSearch` consumes `pendingScanRef` when it resolves.
      if (searchState !== 'done' || searchedQueryRef.current !== code) {
        pendingScanRef.current = code
        void runSearch(code)
        return
      }
      // Unknown code: Enter retries the same lookup from the recovery panel.
      if (results.length === 0) {
        pendingScanRef.current = code
        void runSearch(code)
        return
      }
      const item = results[activeResult]
      if (!item) return
      const blocked = productBlockReason(item)
      if (blocked) {
        setSearchError(`"${item.name}" cannot be added: ${blocked}`)
        return
      }
      if (addingId === item.id) return
      void addProduct(item)
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      if (query.trim()) resetSearch()
      else event.currentTarget.blur()
    }
  }

  const hasRxItem = cart.some((line) => line.rxRequired)
  const rxError = postError && postError.code.startsWith('RX_')
  const shiftError = postError?.code === 'NO_OPEN_SHIFT'

  return (
    <div className="pos-page billing-page">
      <PageHeader
        eyebrow="POS-01 – POS-10 · RX-02"
        title="Counter billing"
        description="Search the live catalogue with ↑/↓ and Enter, confirm the unit, quantity and lot, preview GST and take payment. The bill total and Post action stay pinned at the bottom."
        actions={
          <div className="pos-head-actions">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => window.dispatchEvent(new CustomEvent('pharmacy:open-shortcut-guide'))}
              aria-keyshortcuts="F1"
              aria-label="Shortcut guide"
              title="Open the published keyboard shortcut guide (F1 or ?)"
            >
              <Icon name="info" size={15} /> Shortcut guide <kbd>F1</kbd>
            </button>
            <StatusPill tone="info">
              <Icon name="store" size={13} /> {store.businessDate}
            </StatusPill>
          </div>
        }
      />

      {notice && (
        <Alert tone="success" onDismiss={() => setNotice('')}>
          {notice}
        </Alert>
      )}
      {holdError && (
        <Alert tone="error" title="Bill not held" onDismiss={() => setHoldError('')}>
          {holdError}
        </Alert>
      )}

      {postedSale && (
        <SaleSuccessPanel
          sale={postedSale}
          store={store}
          recovered={postedRecovered}
          recoveryKind={recoveryKind}
          canManagePayments={canManagePayments}
          onSaleUpdate={setPostedSale}
          onOpenInvoice={openInvoice}
          onDismiss={() => {
            setPostedSale(null)
            setPostedRecovered(false)
            setRecoveryKind(null)
            window.setTimeout(() => searchRef.current?.focus(), 0)
          }}
        />
      )}

      {heldOpen && (
        <section className="panel pos-held-panel" data-testid="held-bills" aria-labelledby="held-bills-heading" ref={heldPanelRef} tabIndex={-1} onKeyDown={onHeldPanelKeyDown}>
          <div className="panel-heading">
            <div>
              <span className="eyebrow">POS-02 · Held bills</span>
              <h3 id="held-bills-heading">Resume a held bill</h3>
              <p className="panel-sub">
                Held bills are sale drafts: no stock is reserved while held. ↑/↓ moves between bills, Enter resumes the focused bill, Esc closes this panel.
              </p>
            </div>
            <button type="button" className="btn btn-ghost btn-sm" onClick={closeHeld}>
              <Icon name="close" size={14} /> Close <kbd>Esc</kbd>
            </button>
          </div>
          {heldError && (
            <Alert tone="error" onDismiss={() => setHeldError('')}>
              {heldError}
            </Alert>
          )}
          {heldLoading && heldDrafts.length === 0 ? (
            <p className="pos-loading-note">
              <Spinner size={16} /> Loading held bills…
            </p>
          ) : heldDrafts.length === 0 ? (
            <p className="pos-empty-note">No held bills right now. Press F2 (or Hold bill in the action bar) to park the current cart.</p>
          ) : (
            <ul className="pos-held-list" aria-label="Held bills">
              {heldDrafts.map((draft) => (
                <li className="pos-held-row" key={draft.id}>
                  <button
                    type="button"
                    className="pos-held-resume"
                    onClick={() => void resumeDraft(draft.id)}
                    aria-label={`Resume held bill ${draft.label ?? 'Held bill'}`}
                  >
                    <span className="pos-held-label">
                      <strong>{draft.label ?? 'Held bill'}</strong>
                      <span className="pos-muted">
                        {draft.customer?.name || 'Walk-in customer'} · {heldItemCount(draft)} line{heldItemCount(draft) === 1 ? '' : 's'} · held {formatDateTime(draft.updated_at)}
                      </span>
                    </span>
                    <span className="pos-held-resume-cta">
                      Resume <kbd>Enter</kbd>
                    </span>
                  </button>
                  {heldCancelId === draft.id ? (
                    <span className="pos-held-cancel-confirm">
                      <button type="button" className="btn btn-danger btn-xs" onClick={() => void cancelHeldDraft(draft.id)}>
                        Confirm cancel
                      </button>
                      <button type="button" className="btn btn-ghost btn-xs" onClick={() => setHeldCancelId('')}>
                        Keep
                      </button>
                    </span>
                  ) : (
                    <button type="button" className="btn btn-ghost btn-xs" aria-label={`Cancel held bill ${draft.label ?? 'Held bill'}`} onClick={() => setHeldCancelId(draft.id)}>
                      Cancel
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
          <p className="pos-hint">
            Holding never reserves stock. Posting a resumed bill revalidates stock and prices on the server; if stock moved, the cart is kept and the server explains the conflict.
          </p>
        </section>
      )}


      <div className="pos-billing-layout">
        <div className="pos-billing-main">
          <section className="panel pos-search-panel" aria-labelledby="billing-search-heading">
            <div className="panel-heading">
              <div>
                <span className="eyebrow">Medicine lookup</span>
                <h3 id="billing-search-heading">Find a product variant</h3>
                <p className="panel-sub">
                  Name, strength, SKU, barcode or rack. Press <kbd>/</kbd> to jump to search, <kbd>↑</kbd>/<kbd>↓</kbd> to choose a variant, <kbd>Enter</kbd> to add it and <kbd>Esc</kbd> to clear.
                  A keyboard-wedge scanner can type a barcode here and press Enter — the lookup flushes immediately.
                </p>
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
                role="combobox"
                aria-label="Search products"
                aria-expanded={results.length > 0}
                aria-controls="pos-result-list"
                aria-activedescendant={results.length > 0 ? `pos-result-${activeResult}` : undefined}
                aria-keyshortcuts="/"
                aria-autocomplete="list"
                placeholder="Search by name, strength, SKU or barcode…"
                value={query}
                onChange={(event) => {
                  pendingScanRef.current = null
                  setQuery(event.target.value)
                  setActiveResult(0)
                }}
                onKeyDown={onSearchKeyDown}
                autoComplete="off"
              />
              {searchState === 'loading' && <Spinner size={18} />}
            </div>
            <p className="pos-scan-hint" data-testid="pos-scan-hint">
              <Icon name="barcode" size={14} /> Scanner ready — scan a barcode and press Enter. An unknown code stays in the box with recovery options; nothing is added or posted.
            </p>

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
            {searchState === 'done' && results.length === 0 && query.trim() !== '' && (
              <div className="pos-unknown-code" role="alert" data-testid="pos-unknown-code" aria-label={`No medicine found for ${query.trim()}`} ref={unknownCodeRef}>
                <div className="pos-unknown-head">
                  <span className="pos-unknown-icon" aria-hidden="true">
                    <Icon name="barcode" size={20} />
                  </span>
                  <div>
                    <strong>No medicine found for “{query.trim()}”</strong>
                    <p>
                      {isBarcodeLike(query)
                        ? 'If you scanned a barcode, re-scan the pack or check it for a stray character. '
                        : 'Check the spelling, or try a shorter name. '}
                      Search by name, strength, SKU or rack — the bill, stock and ledger are unchanged.
                    </p>
                  </div>
                </div>
                <div className="pos-unknown-actions">
                  <button type="button" className="btn btn-primary btn-sm" onClick={retryUnknownSearch}>
                    <Icon name="refresh" size={14} /> Retry code
                  </button>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={clearForNameSearch}>
                    <Icon name="search" size={14} /> Search by name
                  </button>
                  {canReadCatalogue && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => navigate(`/catalogue?q=${encodeURIComponent(query.trim())}`)}
                    >
                      <Icon name="catalogue" size={14} /> Open catalogue search
                    </button>
                  )}
                  <span className="pos-unknown-hint">The code stays in the search box so it can be corrected.</span>
                </div>
              </div>
            )}
            {searchNote && <p className="pos-search-note">{searchNote}</p>}

            {results.length > 0 && (
              <>
                <div className="pos-result-summary">
                  <span>
                    {results.length} of {results.length} match{results.length === 1 ? '' : 'es'} shown
                    {results[activeResult] ? ` · row ${activeResult + 1} highlighted` : ''}
                  </span>
                  <span className="pos-result-hint">↑/↓ select · Enter add · Esc clear</span>
                </div>
                <ul className="pos-result-list" id="pos-result-list" role="listbox" aria-label="Product search results">
                  {results.map((item, index) => {
                    const blocked = productBlockReason(item)
                    const schedule = item.rule?.schedule ?? 'unverified'
                    const isRx = Boolean(item.rule?.prescriptionRequired)
                    return (
                      <li
                        className={`pos-result ${index === activeResult ? 'pos-result-active' : ''}`}
                        key={item.id}
                        id={`pos-result-${index}`}
                        role="option"
                        aria-selected={index === activeResult}
                        data-testid="product-result"
                        data-active={index === activeResult ? 'true' : undefined}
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
                          tabIndex={-1}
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
                <p className="panel-sub">Quantities are in the selected sale unit; the base-unit total is shown beside each line. Confirm the batch/lot allocation on every line before payment.</p>
              </div>
              <span className="panel-count" aria-label={`${cart.length} cart lines`}>{cart.length}</span>
            </div>

            {activeDraftId && (
              <div className="pos-resumed-note" data-testid="resumed-bill" role="status">
                <StatusPill tone="info">Held bill resumed</StatusPill>
                <span>
                  <strong>{activeDraftLabel}</strong> — edits are saved when you post or hold again. No stock is reserved while held.
                </span>
              </div>
            )}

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
                            ref={(element) => {
                              qtyRefs.current[line.key] = element
                            }}
                            type="number"
                            min={1}
                            step={1}
                            inputMode="numeric"
                            aria-label={`Quantity for ${line.name}`}
                            aria-keyshortcuts="Enter"
                            value={line.qtyUnits === 0 ? '' : line.qtyUnits}
                            onFocus={(event) => event.currentTarget.select()}
                            onChange={(event) => {
                              const raw = event.target.value
                              const next = raw === '' ? 0 : Math.trunc(Number(raw))
                              updateLine(line.key, {
                                qtyUnits: Number.isFinite(next) ? Math.max(0, next) : 0,
                                lotsConfirmed: false,
                                confirmedLots: null,
                              })
                            }}
                            onKeyDown={(event) => {
                              if (event.key !== 'Enter') return
                              event.preventDefault()
                              if (!cartLineIssue(line) && quote?.lines[index] && !quoteLoading) confirmLots(line, index, true)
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
                        {line.manual && (
                          <div className="pos-lot-list">
                            {line.lots.map((lot) => (
                              <div className="pos-lot-row" key={lot.id}>
                                <div className="pos-lot-info">
                                  <strong>{lot.batchNo}</strong>
                                  <span>Exp {formatBusinessDate(lot.expiryDate)}</span>
                                  <span>Rack {lot.rackDisplay}</span>
                                  <span>
                                    Saleable {lot.balances?.saleable ?? 0} {line.baseUnitLabel}
                                  </span>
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
                                    onChange={(event) =>
                                      updateLine(line.key, {
                                        lotQty: { ...line.lotQty, [lot.id]: event.target.value },
                                        lotsConfirmed: false,
                                        confirmedLots: null,
                                      })
                                    }
                                  />
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                        {quoteLine ? (
                          <p className="pos-lot-allocation" data-testid="lot-allocation">
                            <strong>Allocated lots:</strong>{' '}
                            {quoteLine.lots
                              .map((lot) => `${lot.batchNo} (exp ${formatBusinessDate(lot.expiryDate)}) × ${lot.qtyBase} ${line.baseUnitLabel}`)
                              .join(' · ')}
                          </p>
                        ) : (
                          <p className="pos-lot-hint">{issue ? 'Fix the line details to get a lot allocation.' : 'Waiting for the server quote to allocate FEFO lots…'}</p>
                        )}
                        {line.manual && (
                          <p className="pos-lot-hint">
                            Allocate exactly {qtyBase} {line.baseUnitLabel} across the lots above. The quote preview confirms the server accepts the split.
                          </p>
                        )}
                        <div className="pos-lot-confirm-row">
                          {line.lotsConfirmed && line.confirmedLots ? (
                            <span className="pos-lot-confirmed" role="status" data-testid="lots-confirmed">
                              <Icon name="check" size={14} /> Lots confirmed:{' '}
                              {line.confirmedLots.map((allocation) => `${batchLabelFor(line, allocation.lotId)} × ${allocation.qtyBase}`).join(', ')}
                            </span>
                          ) : (
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm pos-confirm-lots"
                              aria-label={`Confirm lots for ${line.name}`}
                              disabled={!quote || quoteLoading || Boolean(issue)}
                              onClick={() => confirmLots(line, index, false)}
                            >
                              <Icon name="check" size={14} /> {line.manual ? 'Confirm selected lots' : 'Confirm FEFO lots'}
                            </button>
                          )}
                          <span className="pos-lot-hint">
                            {line.lotsConfirmed
                              ? 'Pinned on posting. Changing the quantity, unit or lot split clears this confirmation.'
                              : 'Confirm the batch/lot before payment. Enter in the quantity field confirms and returns to search.'}
                          </span>
                        </div>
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
                <select
                  id="billing-customer"
                  ref={customerRef}
                  value={customerId}
                  aria-keyshortcuts="Alt+C"
                  onChange={(event) => setCustomerId(event.target.value)}
                  onKeyDown={(event) => {
                    // Arrow keys cycle the saved customers deterministically (native selects open a popup on some platforms).
                    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
                    event.preventDefault()
                    const ids = ['', ...customers.map((customer) => customer.id)]
                    const current = Math.max(0, ids.indexOf(customerId))
                    const next = event.key === 'ArrowDown' ? Math.min(ids.length - 1, current + 1) : Math.max(0, current - 1)
                    setCustomerId(ids[next])
                  }}
                >
                  <option value="">Walk-in customer</option>
                  {customers.map((customer) => (
                    <option key={customer.id} value={customer.id}>
                      {customer.name}
                      {customer.phone ? ` · ${customer.phone}` : ''}
                    </option>
                  ))}
                </select>
                <span className="field-hint">
                  <kbd>Alt+C</kbd> focuses this selector. A saved customer is required for credit tenders and credit refunds; GSTIN/state on the customer profile drives inter-state tax.
                </span>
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
            {quote?.offers && quote.offers.available.length > 0 && (
              <div className="pos-offers" role="region" aria-label="Eligible offers">
                <div className="pos-offers-head">
                  <div>
                    <strong>Offers &amp; discounts</strong>
                    <span className="pos-offers-sub">Authorized owner rules for this customer and cart. Applied automatically; untick to exclude or tick to add an eligible offer. An exclusive offer (priority first) wins alone; stackable offers combine only when no eligible exclusive is applied.</span>
                  </div>
                  {selectedOfferIds !== null && (
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => setSelectedOfferIds(null)}>
                      Use best offers
                    </button>
                  )}
                </div>
                <div className="pos-offer-list">
                  {quote.offers.available.map((offer) => {
                    const isApplied = quote.offers!.applied.some((a) => a.offerId === offer.offerId)
                    // In explicit mode the tick reflects SELECTION (so a selected-but-suppressed eligible
                    // offer stays ticked and can be unticked); in auto mode it reflects what was applied.
                    const checked = selectedOfferIds !== null ? selectedOfferIds.includes(offer.offerId) : isApplied
                    const appliedOffer = quote.offers!.applied.find((a) => a.offerId === offer.offerId)
                    return (
                      <label key={offer.offerId} className={`pos-offer-row ${checked ? 'pos-offer-row-on' : ''}`}>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => {
                            const current = selectedOfferIds !== null ? selectedOfferIds : quote.offers!.applied.map((a) => a.offerId)
                            setSelectedOfferIds(current.includes(offer.offerId) ? current.filter((id) => id !== offer.offerId) : [...current, offer.offerId])
                          }}
                        />
                        <span className="pos-offer-main">
                          <strong>{offer.name}</strong> <code className="ops-code">{offer.code}</code> <span className="pos-offer-kind">{offer.kind === 'non_drug_promotion' ? 'Non-drug promotion' : 'Customer discount'}</span>
                          {isApplied && <span className="pos-offer-amount">−{formatMoney(appliedOffer?.discountPaise ?? 0)}</span>}
                          <span className="pos-offer-why">{offer.why}</span>
                          {!isApplied && quote.offers!.applied.some((a) => a.exclusive) && (
                            <span className="pos-offer-why">
                              Not applied — contributes ₹0 on these lines; exclusive offer “{quote.offers!.applied.find((a) => a.exclusive)?.name}” wins (priority first).
                            </span>
                          )}
                        </span>
                      </label>
                    )
                  })}
                </div>
                {quote.offers.applied.length > 0 && (
                  <div className="pos-offer-applied">
                    {quote.offers.applied.map((applied) => (
                      <div key={applied.offerId}>
                        <strong>{applied.name} ({applied.code})</strong> −{formatMoney(applied.discountPaise)}
                        <span className="pos-offer-why">
                          {applied.lines.map((l) => `${l.productName} −${formatMoney(l.discountPaise)}`).join(' · ')} — {applied.why}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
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
              <p className="pos-hint">
                <kbd>Alt+T</kbd> focuses the cash amount; Tab moves to Cash tendered and then the digital/credit rows. Enter the amounts for one or more modes — the allocations must add up to the bill total. An unconfirmed UPI/card tender is posted as <strong>pending</strong> and can be confirmed from the receipt panel.
              </p>

              <div className="pos-tender-grid">
                <div className="pos-tender-row">
                  <span className="pos-tender-mode">Cash</span>
                  <input
                    ref={cashRef}
                    aria-label="Cash amount"
                    aria-keyshortcuts="Alt+T"
                    type="text"
                    inputMode="decimal"
                    placeholder="0.00"
                    value={tenders.cash.amount}
                    onChange={(event) => updateTender('cash', { amount: event.target.value })}
                  />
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
              <div id="billing-post-error">
                {conflictUnresolved ? (
                  <Alert tone="error" title="Post already attempted — check Invoices before posting again">
                    <p>{postError.message}</p>
                    <p className="pos-alert-guidance">
                      The server rejected this retry because this idempotency key was already used for a different request. That means an earlier attempt was very likely posted. This bill is
                      locked: do not post it again. Open Invoices to find it, or check again for the committed invoice.
                    </p>
                    <div className="pos-recovery-actions">
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        data-testid="recheck-committed-sale"
                        onClick={() => void recoverCommittedSale(idemRef.current ?? '')}
                        disabled={posting}
                      >
                        {posting ? <Spinner size={14} /> : <Icon name="refresh" size={14} />} Check again for the committed invoice
                      </button>
                      <a
                        href="/invoices"
                        className="btn btn-secondary btn-sm text-link"
                        onClick={(event) => {
                          event.preventDefault()
                          navigate('/invoices')
                        }}
                      >
                        Open invoices
                      </a>
                      {!conflictAck ? (
                        <button type="button" className="btn btn-secondary btn-sm" data-testid="ack-conflict-checked" onClick={() => setConflictAck(true)}>
                          I have checked Invoices — discard this cart
                        </button>
                      ) : (
                        <button type="button" className="btn btn-danger btn-sm" data-testid="confirm-discard-ambiguous" onClick={discardAmbiguousBill}>
                          Confirm discard cart (does not undo a posted sale)
                        </button>
                      )}
                    </div>
                    <p className="pos-alert-guidance">
                      Discarding clears the cart and this retry state only. If the earlier attempt posted, the invoice remains in Invoices and must not be billed again.
                    </p>
                  </Alert>
                ) : postRetryable ? (
                  <Alert tone="error" title="Sale not confirmed — safe to retry">
                    <p>{postError.message}</p>
                    <p className="pos-alert-guidance">
                      The local server did not confirm this post. Your cart, lots and tender amounts are still here. Retrying reuses the same idempotency key, so an invoice that already
                      committed is returned instead of being posted again. Hold and held bills are paused until this is resolved — if you change the cart first, a changed retry will be
                      rejected and the committed invoice will be recovered instead of posting a second sale.
                    </p>
                    <div className="pos-recovery-actions">
                      <button type="button" className="btn btn-primary btn-sm" data-testid="retry-post" onClick={() => void postSale()} disabled={posting || !canPost}>
                        {posting ? <Spinner size={14} /> : <Icon name="refresh" size={14} />} {posting ? 'Retrying…' : 'Retry post with the same key'}
                      </button>
                    </div>
                  </Alert>
                ) : (
                  <Alert tone="error" title="Sale not posted" onDismiss={() => setPostError(null)}>
                    <p>{postError.message}</p>
                    <p className="pos-alert-guidance">No sale was posted. The cart and every entered value were kept — correct the issue and post again.</p>
                  </Alert>
                )}
              </div>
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

            <p className="pos-post-hint">
              The bill total and primary <strong>Post sale</strong> action stay pinned at the bottom of the screen, or press <kbd>Ctrl+Enter</kbd>. Stock, invoice number, tenders and the
              audit trail commit in one transaction; a retry after an unconfirmed post reuses the same idempotency key so the sale cannot post twice. If the server already posted it and the
              cart changed, the committed invoice is recovered instead of posting a second sale.
            </p>
            {!quote && cart.length > 0 && !cartIssue && !quoteLoading && !quoteError && discountPaise !== null && (
              <p className="pos-hint">Waiting for the server quote before posting.</p>
            )}
          </section>
        </aside>
      </div>

      {!postedSale && (
        <div className="pos-action-bar" data-testid="billing-action-bar" role="region" aria-label="Bill total and primary actions">
          <div className="pos-action-bar-inner">
            <div className="pos-action-total">
              <span className="pos-action-label">Bill total</span>
              <strong data-testid="action-total">{totalPaise !== null ? formatMoney(totalPaise) : '—'}</strong>
              <span className="pos-action-meta">
                {cart.length === 0 ? 'Cart empty' : `${cart.length} line${cart.length === 1 ? '' : 's'}`}
                {unconfirmedCount > 0 ? ` · ${unconfirmedCount} lot${unconfirmedCount === 1 ? '' : 's'} to confirm` : ''}
                {activeDraftId ? ' · held bill resumed' : ''}
              </span>
            </div>
            <div className="pos-action-buttons">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => void holdBill()}
                disabled={!canHold}
                aria-keyshortcuts="F2"
                aria-label="Hold bill"
                title={postRetryable ? 'Resolve the unconfirmed post first — holding is paused' : undefined}
              >
                {holding ? <Spinner size={15} /> : <Icon name="invoices" size={15} />} Hold bill <kbd>F2</kbd>
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => void toggleHeld()}
                aria-keyshortcuts="F3"
                aria-label={`Held bills (${heldDrafts.length})`}
                disabled={postRetryable}
                title={postRetryable ? 'Resolve the unconfirmed post first' : undefined}
              >
                <Icon name="clock" size={15} /> Held bills <span className="pos-held-count">{heldDrafts.length}</span> <kbd>F3</kbd>
              </button>
              <button
                type="button"
                className="btn btn-primary pos-action-post"
                onClick={() => void postSale()}
                disabled={!canPost}
                aria-keyshortcuts="Control+Enter"
                aria-label="Post sale"
              >
                {posting ? <Spinner size={16} /> : <Icon name="check" size={17} />}
                {posting
                  ? 'Posting sale…'
                  : `${postRetryable && !conflictUnresolved ? 'Retry post' : 'Post sale'}${totalPaise !== null ? ` · ${formatMoney(totalPaise)}` : ''}`}
                <kbd>Ctrl+Enter</kbd>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

function SaleSuccessPanel({
  sale,
  store,
  recovered,
  recoveryKind,
  canManagePayments,
  onSaleUpdate,
  onOpenInvoice,
  onDismiss,
}: {
  sale: SaleDetail
  store: StoreSummary
  recovered: boolean
  recoveryKind: 'replay' | 'conflict' | null
  canManagePayments: boolean
  onSaleUpdate: (sale: SaleDetail) => void
  onOpenInvoice: (invoiceNo: string) => void
  onDismiss: () => void
}) {
  const [receiptHtml, setReceiptHtml] = useState('')
  const [receiptFormat, setReceiptFormat] = useState<'a4' | 'thermal' | ''>('')
  const [receiptError, setReceiptError] = useState('')
  const [printing, setPrinting] = useState<'a4' | 'thermal' | ''>('')
  const [printAttempt, setPrintAttempt] = useState<'a4' | 'thermal'>('thermal')
  const [printRecovered, setPrintRecovered] = useState(false)
  const printFailedRef = useRef(false)
  const [confirmBusy, setConfirmBusy] = useState('')
  const [confirmError, setConfirmError] = useState<{ tenderId: string; message: string } | null>(null)
  const [confirmNotice, setConfirmNotice] = useState('')
  const tenderFailedRef = useRef(false)
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const printThermalRef = useRef<HTMLButtonElement>(null)
  const row = sale.sale
  const customer = (row.customerSnapshot ?? {}) as { name?: string; phone?: string }
  const total = Number(row.total_paise)
  const tenders = sale.tenders ?? []
  const pendingTenders = tenders.filter((tender) => tender.status === 'pending')

  useEffect(() => {
    // After posting, focus lands on Print thermal receipt so Enter completes the keyboard-only journey.
    printThermalRef.current?.focus()
  }, [])

  async function printReceipt(format: 'a4' | 'thermal') {
    setPrinting(format)
    setPrintAttempt(format)
    setReceiptError('')
    try {
      const width = format === 'thermal' ? `&width=${store.receiptWidth === '58mm' ? '58mm' : '80mm'}` : ''
      const html = await fetchReceiptHtml(`/sales/${row.id}/receipt?format=${format}${width}`)
      setReceiptHtml(html)
      setReceiptFormat(format)
      setPrintRecovered(printFailedRef.current)
      printFailedRef.current = false
    } catch (error) {
      printFailedRef.current = true
      setReceiptError(errorMessage(error))
    } finally {
      setPrinting('')
    }
  }

  async function confirmTender(tenderId: string) {
    if (confirmBusy) return
    setConfirmBusy(tenderId)
    setConfirmError(null)
    setConfirmNotice('')
    try {
      await api(`/tenders/${tenderId}/confirm`, { method: 'POST', body: {} })
      const updated = await api<SaleDetail>(`/sales/${row.id}`)
      onSaleUpdate(updated)
      setConfirmNotice(
        tenderFailedRef.current
          ? 'Payment confirmed after a retry — the invoice tender is now confirmed. The sale was not posted again.'
          : 'Payment confirmed and recorded on the invoice. The sale was already posted and was not posted again.',
      )
      tenderFailedRef.current = false
    } catch (error) {
      tenderFailedRef.current = true
      setConfirmError({ tenderId, message: errorMessage(error) })
    } finally {
      setConfirmBusy('')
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
          <button type="button" className="btn btn-secondary" data-testid="print-a4" disabled={printing !== ''} onClick={() => void printReceipt('a4')}>
            {printing === 'a4' ? <Spinner size={14} /> : <Icon name="invoices" size={16} />} Print A4 receipt
          </button>
          <button
            type="button"
            ref={printThermalRef}
            className="btn btn-secondary"
            data-testid="print-thermal"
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

      {recovered && (
        <Alert tone="success" title="Recovered after a retry">
          {recoveryKind === 'conflict' ? (
            <p>
              The earlier attempt under this idempotency key had already posted invoice {row.invoice_no}. That committed invoice was recovered — edits made after the failed attempt were not
              posted, and no second sale was created.
            </p>
          ) : (
            <p>The retry reused the same idempotency key, so invoice {row.invoice_no} was posted once. No duplicate sale was created.</p>
          )}
        </Alert>
      )}
      <p className="pos-hint">
        Focus is on <strong>Print thermal receipt</strong> after posting — press Enter to preview and print. Printing (or retrying a failed print) never posts the sale again.
      </p>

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
              <li key={tender.id} data-testid={`success-tender-${tender.id}`}>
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

      {confirmNotice && (
        <Alert tone="success" onDismiss={() => setConfirmNotice('')}>
          {confirmNotice}
        </Alert>
      )}

      {pendingTenders.length > 0 && (
        <div className="pos-pending-payments" data-testid="pending-payments">
          <Alert tone="warning" title="Payment pending">
            <p>
              {pendingTenders.map((tender) => `${modeLabel(tender.mode)} ${formatMoney(tender.amount_paise)}${tender.reference ? ` (${tender.reference})` : ''}`).join(', ')}{' '}
              {pendingTenders.length === 1 ? 'is' : 'are'} recorded as <strong>pending</strong>. The sale is posted; confirm the payment when it clears — the sale is not posted again.
            </p>
            {canManagePayments ? (
              <div className="pos-recovery-actions">
                {pendingTenders.map((tender) => (
                  <button
                    key={tender.id}
                    type="button"
                    className="btn btn-primary btn-sm"
                    data-testid={`confirm-tender-${tender.id}`}
                    aria-label={`Confirm ${modeLabel(tender.mode)} payment`}
                    disabled={confirmBusy !== ''}
                    onClick={() => void confirmTender(tender.id)}
                  >
                    {confirmBusy === tender.id ? <Spinner size={14} /> : <Icon name="check" size={14} />}{' '}
                    {confirmBusy === tender.id ? 'Confirming…' : `Confirm ${modeLabel(tender.mode)} payment`}
                  </button>
                ))}
              </div>
            ) : (
              <p className="pos-hint">A role with payment.manage (owner or cashier) must confirm this pending payment.</p>
            )}
            {confirmError && (
              <div className="pos-confirm-error" role="alert">
                <p>
                  <Icon name="alert" size={14} /> {confirmError.message}
                </p>
                <p className="pos-alert-guidance">The payment is still pending and the invoice is unchanged. Retry confirmation — the sale is not posted again.</p>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  data-testid="retry-confirm-tender"
                  onClick={() => void confirmTender(confirmError.tenderId)}
                  disabled={confirmBusy !== ''}
                >
                  {confirmBusy ? <Spinner size={14} /> : <Icon name="refresh" size={14} />} Retry confirmation
                </button>
              </div>
            )}
          </Alert>
        </div>
      )}

      {receiptError && (
        <Alert tone="error" title="Receipt not printed yet" onDismiss={() => setReceiptError('')}>
          <p>{receiptError}</p>
          <p className="pos-alert-guidance">
            Invoice <strong>{row.invoice_no}</strong> is posted and safe — the cart is not involved and nothing was posted again. Retrying only re-renders the receipt.
          </p>
          <div className="pos-recovery-actions">
            <button type="button" className="btn btn-primary btn-sm" data-testid="retry-print" onClick={() => void printReceipt(printAttempt)} disabled={printing !== ''}>
              {printing ? <Spinner size={14} /> : <Icon name="refresh" size={14} />} {printing ? 'Printing…' : 'Retry print'}
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => void printReceipt(printAttempt === 'a4' ? 'thermal' : 'a4')}
              disabled={printing !== ''}
            >
              Try {printAttempt === 'a4' ? 'thermal' : 'A4'} instead
            </button>
          </div>
        </Alert>
      )}
      {printRecovered && (
        <Alert tone="success" onDismiss={() => setPrintRecovered(false)}>
          Receipt printed after a retry — the sale was not posted again.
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

/**
 * STK-01: /billing is the retail counter by default. The explicit wholesale mode lives at
 * /billing?mode=wholesale and renders the separate keyboard-first wholesale panel, leaving
 * the retail cart/offers flow untouched.
 */
export default function BillingPage(props: BillingPageProps) {
  const wholesale = typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('mode') === 'wholesale'
  return (
    <div className="billing-mode-shell">
      <div className="billing-mode-tabs" role="tablist" aria-label="Billing mode">
        <button
          type="button"
          role="tab"
          aria-selected={!wholesale}
          className={`billing-mode-tab ${!wholesale ? 'active' : ''}`}
          onClick={() => props.navigate('/billing')}
        >
          Retail billing
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={wholesale}
          className={`billing-mode-tab ${wholesale ? 'active' : ''}`}
          onClick={() => props.navigate('/billing?mode=wholesale')}
        >
          Wholesale billing
        </button>
        <span className="billing-mode-hint">Wholesale mode is explicit: PTR/party/company price rules + paid/free trade schemes; retail POS-11 offers never apply.</span>
      </div>
      {wholesale ? <WholesaleBillingPage {...props} /> : <RetailBillingPage {...props} />}
    </div>
  )
}
