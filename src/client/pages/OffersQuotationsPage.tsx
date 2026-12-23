import { useEffect, useMemo, useState } from 'react'
import { api, errorCode, errorMessage, formatBusinessDate, formatDateTime, type User } from '../api'
import { Icon } from '../components/Icons'
import { Alert, Field, PageHeader, StatusPill } from '../components/Ui'
import {
  CheckboxField,
  ErrorPanel,
  formatMoney,
  formatNumber,
  LoadingPanel,
  OpsEmpty,
  ReadOnlyNote,
  ResultMeta,
  SearchForm,
  SelectField,
  TextAreaField,
  useApi,
} from '../components/Ops'

/**
 * POS-11 — customer discounts, non-drug offers and institutional quotations.
 * Offers are owner-managed effective-dated pricing rules; quotations are frozen,
 * effective-dated institutional price offers that are accepted and then converted
 * into a normal sale (which revalidates price/lot/Rx at posting).
 */

interface OfferView {
  id: string
  code: string
  name: string
  kind: 'customer_discount' | 'non_drug_promotion'
  description: string | null
  state: 'active' | 'scheduled' | 'expired' | 'archived'
  status: 'active' | 'archived'
  customerId: string | null
  customerType: 'individual' | 'business' | null
  customerCategory: string | null
  productId: string | null
  productCategory: string | null
  unitCode: string | null
  minQtyUnits: number
  discountBp: number
  flatPerUnitPaise: number
  maxDiscountPaise: number | null
  priority: number
  stackable: boolean
  validFrom: string
  validTo: string
  why: string
  createdAt: string
  updatedAt: string
}

interface OfferListResponse {
  items: OfferView[]
  total: number
  limit: number
  offset: number
  businessDate: string
}

interface QuotationLineView {
  id: string
  lineNo: number
  productId: string
  productName: string
  skuCode: string
  strength: string | null
  unitCode: string
  qtyUnits: number
  qtyBase: number
  unitMrpPaise: number
  unitPricePaise: number
  priceOverridden: boolean
  grossPaise: number
  discountPaise: number
  taxablePaise: number
  taxRateBp: number
  cgstPaise: number
  sgstPaise: number
  igstPaise: number
  lineTotalPaise: number
  schedule: string | null
  requiresPrescription: boolean
  notes: string | null
}

interface QuotationTotals {
  grossPaise: number
  discountPaise: number
  taxablePaise: number
  cgstPaise: number
  sgstPaise: number
  igstPaise: number
  roundoffPaise: number
  totalPaise: number
}

interface QuotationView {
  id: string
  quoteNo: string
  status: 'open' | 'accepted' | 'converted' | 'cancelled'
  state: 'open' | 'accepted' | 'converted' | 'cancelled' | 'expired'
  expired: boolean
  customerId: string
  customer: { name: string; type: string | null; customerCategory: string | null; phone: string | null; gstin: string | null; address: string | null }
  validFrom: string
  validUntil: string
  notes: string | null
  terms: string | null
  prescriptionId: string | null
  lines: QuotationLineView[]
  totals: QuotationTotals
  roundOff: boolean
  rxRequired: boolean
  quotedTotalPaise: number
  quotedTaxablePaise: number
  createdAt: string
  acceptedAt: string | null
  acceptanceNote: string | null
  convertedAt: string | null
  convertedSaleId: string | null
  convertedSale: { id: string; invoiceNo: string; totalPaise: number; status: string } | null
  cancelledAt: string | null
  cancelReason: string | null
  canAccept: boolean
  canConvert: boolean
  canCancel: boolean
}

interface QuotationListResponse {
  items: QuotationView[]
  total: number
  limit: number
  offset: number
  businessDate: string
}

interface ProductOption {
  id: string
  name: string
  skuCode: string
}
interface ProductDetail {
  units: Array<{ code: string; label: string; factorToBase: number; canSell: boolean; isDefaultSale?: boolean }>
}

interface QuoteLineForm {
  key: string
  productId: string
  unitCode: string
  qtyUnits: string
  unitPrice: string
  discount: string
}

const EMPTY_OFFER = {
  code: '',
  name: '',
  kind: 'customer_discount' as OfferView['kind'],
  description: '',
  customerType: '' as '' | 'individual' | 'business',
  customerCategory: '',
  productId: '',
  productCategory: '',
  unitCode: '',
  minQtyUnits: '0',
  discountType: 'percent' as 'percent' | 'flat',
  discountValue: '',
  maxDiscount: '',
  priority: '0',
  stackable: true,
  validFrom: '',
  validTo: '',
}

const EMPTY_QUOTE = {
  customerId: '',
  validFrom: '',
  validUntil: '',
  notes: '',
  terms: '',
  prescriptionId: '',
  roundOff: false,
}

function addDays(dateIso: string, days: number): string {
  const d = new Date(`${dateIso}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

function stateTone(state: string): 'good' | 'warn' | 'bad' | 'neutral' | 'info' {
  if (state === 'active' || state === 'open') return 'good'
  if (state === 'scheduled' || state === 'accepted') return 'info'
  if (state === 'expired') return 'warn'
  if (state === 'cancelled' || state === 'archived') return 'bad'
  return 'neutral'
}

function stateLabel(state: string): string {
  if (state === 'active') return 'Active'
  if (state === 'open') return 'Open'
  if (state === 'scheduled') return 'Not yet valid'
  if (state === 'accepted') return 'Accepted'
  if (state === 'converted') return 'Converted'
  if (state === 'cancelled') return 'Cancelled'
  if (state === 'expired') return 'Expired'
  if (state === 'archived') return 'Archived'
  return state
}

function rupeesToPaise(raw: string): number | undefined {
  const cleaned = raw.replace(/[₹,\s]/g, '')
  if (cleaned === '') return undefined
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return NaN
  return Math.round(Number(cleaned) * 100)
}

function newKey(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
}

export default function OffersQuotationsPage({ user }: { user: User }) {
  const canManageOffers = user.permissions.includes('offer.manage')
  const canManageQuotes = user.permissions.includes('quotation.manage')
  const [tab, setTab] = useState<'offers' | 'quotes'>('offers')
  const [notice, setNotice] = useState('')
  const [actionError, setActionError] = useState('')
  const [busy, setBusy] = useState(false)

  // Offers state
  const [offerQueryInput, setOfferQueryInput] = useState('')
  const [offerQuery, setOfferQuery] = useState('')
  const [showOfferForm, setShowOfferForm] = useState(false)
  const [editingOfferId, setEditingOfferId] = useState<string | null>(null)
  const [offerForm, setOfferForm] = useState({ ...EMPTY_OFFER })
  const [offerFormError, setOfferFormError] = useState('')
  const offersPath = useMemo(() => `/offers?limit=100${offerQuery.trim() ? `&q=${encodeURIComponent(offerQuery.trim())}` : ''}`, [offerQuery])
  const offers = useApi<OfferListResponse>(offersPath)
  const products = useApi<{ items: ProductOption[] }>('/products?status=active&limit=100')
  const customers = useApi<{ items: Array<{ id: string; name: string; type: string; phone: string | null; customerCategory?: string | null }> }>('/customers?limit=200')
  const bizDate = offers.data?.businessDate ?? ''

  // Quotations state
  const [quoteQueryInput, setQuoteQueryInput] = useState('')
  const [quoteQuery, setQuoteQuery] = useState('')
  const [showQuoteForm, setShowQuoteForm] = useState(false)
  const [selectedQuoteId, setSelectedQuoteId] = useState<string | null>(null)
  const [quoteForm, setQuoteForm] = useState({ ...EMPTY_QUOTE })
  const [quoteLines, setQuoteLines] = useState<QuoteLineForm[]>([{ key: 'qline-1', productId: '', unitCode: '', qtyUnits: '1', unitPrice: '', discount: '' }])
  const [quoteFormError, setQuoteFormError] = useState('')
  const [productDetails, setProductDetails] = useState<Record<string, ProductDetail>>({})
  const [acceptNote, setAcceptNote] = useState('')
  const [cancelReason, setCancelReason] = useState('')
  const [tenderMode, setTenderMode] = useState('cash')
  const [tenderAmount, setTenderAmount] = useState('')
  const [tenderRef, setTenderRef] = useState('')
  const [convertPrescriptionId, setConvertPrescriptionId] = useState('')
  const [lastInvoice, setLastInvoice] = useState<{ invoiceNo: string; totalPaise: number } | null>(null)
  const quotesPath = useMemo(() => `/quotations?limit=100${quoteQuery.trim() ? `&q=${encodeURIComponent(quoteQuery.trim())}` : ''}`, [quoteQuery])
  const quotes = useApi<QuotationListResponse>(quotesPath)
  const quoteDetail = useApi<QuotationView>(selectedQuoteId ? `/quotations/${selectedQuoteId}` : null)

  useEffect(() => {
    setActionError('')
    setLastInvoice(null)
    setAcceptNote('')
    setCancelReason('')
    setTenderRef('')
    setConvertPrescriptionId('')
    if (quoteDetail.data) {
      setTenderAmount((quoteDetail.data.quotedTotalPaise / 100).toFixed(2))
      setConvertPrescriptionId(quoteDetail.data.prescriptionId ?? '')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quoteDetail.data?.id])

  const reloadAll = () => {
    offers.reload()
    quotes.reload()
    quoteDetail.reload()
  }

  const loadProductDetail = async (productId: string) => {
    if (!productId || productDetails[productId]) return
    try {
      const d = await api<ProductDetail>(`/products/${productId}`)
      setProductDetails((prev) => ({ ...prev, [productId]: d }))
    } catch {
      /* surfaced by product select */
    }
  }

  const defaultUnitFor = (productId: string): string => {
    const d = productDetails[productId]
    if (!d) return ''
    const sellable = d.units.filter((u) => u.canSell)
    return sellable.find((u) => u.isDefaultSale)?.code ?? sellable[0]?.code ?? ''
  }

  // ── Offers handlers ──────────────────────────────────────────────────────
  const openNewOffer = () => {
    setEditingOfferId(null)
    setOfferForm({ ...EMPTY_OFFER, validFrom: bizDate, validTo: bizDate ? addDays(bizDate, 30) : '' })
    setOfferFormError('')
    setShowOfferForm(true)
  }

  const openEditOffer = (offer: OfferView) => {
    setEditingOfferId(offer.id)
    setOfferForm({
      code: offer.code,
      name: offer.name,
      kind: offer.kind,
      description: offer.description ?? '',
      customerType: offer.customerType ?? '',
      customerCategory: offer.customerCategory ?? '',
      productId: offer.productId ?? '',
      productCategory: offer.productCategory ?? '',
      unitCode: offer.unitCode ?? '',
      minQtyUnits: String(offer.minQtyUnits),
      discountType: offer.discountBp > 0 ? 'percent' : 'flat',
      discountValue: offer.discountBp > 0 ? String(offer.discountBp / 100) : String(offer.flatPerUnitPaise / 100),
      maxDiscount: offer.maxDiscountPaise ? String(offer.maxDiscountPaise / 100) : '',
      priority: String(offer.priority),
      stackable: offer.stackable,
      validFrom: offer.validFrom,
      validTo: offer.validTo,
    })
    setOfferFormError('')
    setShowOfferForm(true)
    void loadProductDetail(offer.productId ?? '')
  }

  const submitOffer = async (event: React.FormEvent) => {
    event.preventDefault()
    setOfferFormError('')
    setNotice('')
    if (!offerForm.code.trim() || !offerForm.name.trim()) return setOfferFormError('Offer code and name are required.')
    const value = rupeesToPaise(offerForm.discountValue)
    if (value === undefined || Number.isNaN(value) || value <= 0) return setOfferFormError('Enter a positive discount (percent, or rupees per sale unit for flat).')
    if (!offerForm.validFrom || !offerForm.validTo) return setOfferFormError('Valid from and valid to dates are required.')
    const body: Record<string, unknown> = {
      code: offerForm.code.trim().toUpperCase(),
      name: offerForm.name.trim(),
      kind: offerForm.kind,
      description: offerForm.description.trim() || null,
      customerType: offerForm.customerType || null,
      customerCategory: offerForm.customerCategory.trim().toLowerCase() || null,
      productId: offerForm.productId || null,
      productCategory: offerForm.productCategory.trim() || null,
      unitCode: offerForm.unitCode.trim() || null,
      minQtyUnits: Number(offerForm.minQtyUnits) || 0,
      maxDiscountPaise: offerForm.maxDiscount.trim() ? rupeesToPaise(offerForm.maxDiscount) : null,
      priority: Number(offerForm.priority) || 0,
      stackable: offerForm.stackable,
      validFrom: offerForm.validFrom,
      validTo: offerForm.validTo,
    }
    if (offerForm.discountType === 'percent') body.discountBp = value // percent input → basis points (10 → 1000)
    else body.flatPerUnitPaise = value
    if (Number.isNaN(Number(body.maxDiscountPaise))) return setOfferFormError('Max discount must be a rupee amount with up to 2 decimals.')
    setBusy(true)
    try {
      if (editingOfferId) {
        await api<OfferView>(`/offers/${editingOfferId}`, { method: 'PATCH', body })
        setNotice(`Offer ${String(body.code)} updated.`)
      } else {
        await api<OfferView>('/offers', { method: 'POST', body })
        setNotice(`Offer ${String(body.code)} created.`)
      }
      setShowOfferForm(false)
      setEditingOfferId(null)
      setOfferForm({ ...EMPTY_OFFER })
      reloadAll()
    } catch (error) {
      setOfferFormError(`${errorMessage(error)}${errorCode(error) ? ` [${errorCode(error)}]` : ''}`)
    } finally {
      setBusy(false)
    }
  }

  const archiveOffer = async (offer: OfferView) => {
    setActionError('')
    setBusy(true)
    try {
      await api(`/offers/${offer.id}/archive`, { method: 'POST', body: {} })
      setNotice(`Offer ${offer.code} archived (history kept; archived offers are never applied).`)
      reloadAll()
    } catch (error) {
      setActionError(`${errorMessage(error)}${errorCode(error) ? ` [${errorCode(error)}]` : ''}`)
    } finally {
      setBusy(false)
    }
  }

  // ── Quotation handlers ───────────────────────────────────────────────────
  const openNewQuote = () => {
    const today = quotes.data?.businessDate ?? bizDate
    setQuoteForm({ ...EMPTY_QUOTE, validFrom: today, validUntil: today ? addDays(today, 10) : '' })
    setQuoteLines([{ key: 'qline-1', productId: '', unitCode: '', qtyUnits: '1', unitPrice: '', discount: '' }])
    setQuoteFormError('')
    setShowQuoteForm(true)
  }

  const updateQuoteLine = (key: string, patch: Partial<QuoteLineForm>) => {
    setQuoteLines((prev) => prev.map((line) => (line.key === key ? { ...line, ...patch } : line)))
  }

  const selectQuoteProduct = async (key: string, productId: string) => {
    await loadProductDetail(productId)
    updateQuoteLine(key, { productId, unitCode: '' })
  }

  const submitQuote = async (event: React.FormEvent) => {
    event.preventDefault()
    setQuoteFormError('')
    setNotice('')
    if (!quoteForm.customerId) return setQuoteFormError('Choose the customer (institution/business) the quotation is for.')
    if (!quoteForm.validFrom || !quoteForm.validUntil) return setQuoteFormError('Valid from and valid until dates are required.')
    const items: Array<Record<string, unknown>> = []
    for (const line of quoteLines) {
      if (!line.productId) return setQuoteFormError('Choose a medicine for every quotation line.')
      const qty = Number(line.qtyUnits)
      if (!Number.isInteger(qty) || qty <= 0) return setQuoteFormError('Quantities must be positive whole sale units.')
      const unitCode = line.unitCode || defaultUnitFor(line.productId)
      if (!unitCode) return setQuoteFormError('Choose a sale unit for every quotation line.')
      const unitPricePaise = rupeesToPaise(line.unitPrice)
      const discountPaise = rupeesToPaise(line.discount)
      if (unitPricePaise !== undefined && (Number.isNaN(unitPricePaise) || unitPricePaise <= 0)) return setQuoteFormError('Negotiated unit price must be a positive rupee amount (or blank for catalogue MRP).')
      if (discountPaise !== undefined && (Number.isNaN(discountPaise) || discountPaise < 0)) return setQuoteFormError('Line discount must be a non-negative rupee amount (or blank).')
      items.push({
        productId: line.productId,
        unitCode,
        qtyUnits: qty,
        ...(unitPricePaise !== undefined ? { unitPricePaise } : {}),
        ...(discountPaise !== undefined && discountPaise > 0 ? { discountPaise } : {}),
      })
    }
    setBusy(true)
    try {
      const created = await api<QuotationView>('/quotations', {
        method: 'POST',
        body: {
          idempotencyKey: newKey('ui-quote'),
          customerId: quoteForm.customerId,
          validFrom: quoteForm.validFrom,
          validUntil: quoteForm.validUntil,
          notes: quoteForm.notes.trim() || undefined,
          terms: quoteForm.terms.trim() || undefined,
          prescriptionId: quoteForm.prescriptionId.trim() || undefined,
          roundOff: quoteForm.roundOff,
          items,
        },
      })
      setNotice(`Quotation ${created.quoteNo} created for ${created.customer.name} — ${formatMoney(created.quotedTotalPaise)} valid until ${formatBusinessDate(created.validUntil)}.`)
      setShowQuoteForm(false)
      setSelectedQuoteId(created.id)
      quotes.reload()
    } catch (error) {
      setQuoteFormError(`${errorMessage(error)}${errorCode(error) ? ` [${errorCode(error)}]` : ''}`)
    } finally {
      setBusy(false)
    }
  }

  const runQuoteAction = async (fn: () => Promise<unknown>, success: string) => {
    setActionError('')
    setNotice('')
    setBusy(true)
    try {
      await fn()
      setNotice(success)
      quotes.reload()
      quoteDetail.reload()
    } catch (error) {
      setActionError(`${errorMessage(error)}${errorCode(error) ? ` [${errorCode(error)}]` : ''}`)
    } finally {
      setBusy(false)
    }
  }

  const acceptQuote = () =>
    runQuoteAction(
      () => api(`/quotations/${selectedQuoteId}/accept`, { method: 'POST', body: { note: acceptNote.trim() || undefined } }),
      `Quotation ${quoteDetail.data?.quoteNo ?? ''} marked accepted by the customer.`,
    )

  const cancelQuote = () =>
    runQuoteAction(
      () => api(`/quotations/${selectedQuoteId}/cancel`, { method: 'POST', body: { reason: cancelReason.trim() || undefined } }),
      `Quotation ${quoteDetail.data?.quoteNo ?? ''} cancelled.`,
    )

  const convertQuote = async () => {
    if (!quoteDetail.data || !selectedQuoteId) return
    setActionError('')
    setNotice('')
    const q = quoteDetail.data
    const amount = rupeesToPaise(tenderAmount)
    if (amount === undefined || Number.isNaN(amount) || amount <= 0) return setActionError('Enter the cash/UPI/card amount to collect (rupees).')
    // The quote is revalidated at posting; tenders must equal the quoted total.
    if (amount !== q.quotedTotalPaise) return setActionError(`Tenders must equal the quoted total of ${formatMoney(q.quotedTotalPaise)}.`)
    setBusy(true)
    try {
      const res = await api<{ quotation: QuotationView; sale: { sale: { id: string; invoice_no: string; total_paise: number } } }>(`/quotations/${selectedQuoteId}/convert`, {
        method: 'POST',
        body: {
          idempotencyKey: newKey('ui-quote-convert'),
          tenders: [{ mode: tenderMode, amountPaise: amount, ...(tenderRef.trim() ? { reference: tenderRef.trim() } : {}) }],
          ...(convertPrescriptionId.trim() ? { prescriptionId: convertPrescriptionId.trim() } : {}),
        },
      })
      setNotice(`Invoice ${res.sale.sale.invoice_no} posted for ${formatMoney(res.sale.sale.total_paise)} from quotation ${res.quotation.quoteNo}.`)
      setLastInvoice({ invoiceNo: res.sale.sale.invoice_no, totalPaise: Number(res.sale.sale.total_paise) })
      quotes.reload()
      quoteDetail.reload()
    } catch (error) {
      setActionError(`${errorMessage(error)}${errorCode(error) ? ` [${errorCode(error)}]` : ''}`)
      quoteDetail.reload()
    } finally {
      setBusy(false)
    }
  }

  const offerItems = offers.data?.items ?? []
  const quoteItems = quotes.data?.items ?? []
  const detail = quoteDetail.data
  const quoteProductOptions = products.data?.items ?? []

  return (
    <div className="ops-page">
      <PageHeader
        eyebrow="POS-11 · Pricing rules & institutional quotations"
        title="Offers & quotations"
        description="Owner-managed customer discounts and non-drug promotions (effective-dated, category/product/qty targeted, priority + stacking, capped) and institutional quotations that are accepted and converted into normal invoices with price/lot/Rx revalidation."
        actions={
          tab === 'offers' ? (
            canManageOffers ? (
              <button type="button" className="btn btn-primary" onClick={() => (showOfferForm ? setShowOfferForm(false) : openNewOffer())}>
                <Icon name={showOfferForm ? 'close' : 'plus'} size={17} /> {showOfferForm ? 'Close offer form' : 'New offer'}
              </button>
            ) : (
              <StatusPill tone="neutral">Read-only for your role</StatusPill>
            )
          ) : canManageQuotes ? (
            <button type="button" className="btn btn-primary" onClick={() => (showQuoteForm ? setShowQuoteForm(false) : openNewQuote())}>
              <Icon name={showQuoteForm ? 'close' : 'plus'} size={17} /> {showQuoteForm ? 'Close quotation form' : 'New quotation'}
            </button>
          ) : (
            <StatusPill tone="neutral">Read-only for your role</StatusPill>
          )
        }
      />
      {notice && (
        <Alert tone="success" title="Saved" onDismiss={() => setNotice('')}>
          {notice}
        </Alert>
      )}
      {actionError && (
        <Alert tone="error" title="The action was not completed" onDismiss={() => setActionError('')}>
          {actionError}
        </Alert>
      )}
      {tab === 'offers' && !canManageOffers && (
        <ReadOnlyNote>Offers are owner-authorized pricing rules. Your role can view them; creating, editing or archiving offers needs offer.manage (owner).</ReadOnlyNote>
      )}

      <div className="ops-tabs" role="tablist" aria-label="Offers and quotations workspace">
        <button type="button" role="tab" aria-selected={tab === 'offers'} className={`ops-tab ${tab === 'offers' ? 'active' : ''}`} onClick={() => setTab('offers')}>
          <Icon name="offers" size={16} /> Discounts &amp; offers <span className="ops-tab-count">{formatNumber(offers.data?.total ?? 0)}</span>
        </button>
        <button type="button" role="tab" aria-selected={tab === 'quotes'} className={`ops-tab ${tab === 'quotes' ? 'active' : ''}`} onClick={() => setTab('quotes')}>
          <Icon name="invoices" size={16} /> Institutional quotations <span className="ops-tab-count">{formatNumber(quotes.data?.total ?? 0)}</span>
        </button>
      </div>

      {/* ───────────────────────────── OFFERS TAB ───────────────────────────── */}
      {tab === 'offers' && (
        <>
          {showOfferForm && canManageOffers && (
            <section className="panel ops-panel" aria-label="Offer form" id="offer-form">
              <div className="panel-heading">
                <div>
                  <span className="eyebrow">{editingOfferId ? 'Edit offer' : 'New offer · authorized pricing rule'}</span>
                  <h3>{editingOfferId ? 'Edit discount / promotion rule' : 'Create a discount or non-drug promotion'}</h3>
                </div>
              </div>
              <p className="panel-sub">
                Rules are deterministic: eligibility is checked against the saved customer (type/category/specific customer), the product, category, sale unit, minimum sale units and the store business date. Where rules overlap per line: an eligible exclusive rule wins (highest priority, then largest discount, then code); otherwise stackable rules combine, each capped by its own cap and the line’s remaining gross. Non-drug promotions only ever apply to OTC, non-prescription lines. An authorized offer never needs a cashier discount override; manual discounts above the threshold still do.
              </p>
              {offerFormError && (
                <Alert tone="error" title="The offer was not saved">
                  {offerFormError}
                </Alert>
              )}
              <form onSubmit={submitOffer} noValidate>
                <div className="form-grid">
                  <Field label="Offer code" name="offerCode" value={offerForm.code} onChange={(v) => setOfferForm((p) => ({ ...p, code: v }))} required placeholder="e.g. SENIOR20" hint="Uppercase letters/digits/dot/dash/underscore; unique per store." />
                  <Field label="Offer name" name="offerName" value={offerForm.name} onChange={(v) => setOfferForm((p) => ({ ...p, name: v }))} required placeholder="e.g. Senior Wellness 20%" />
                  <SelectField
                    label="Offer kind"
                    name="offerKind"
                    value={offerForm.kind}
                    onChange={(v) => setOfferForm((p) => ({ ...p, kind: v as OfferView['kind'] }))}
                    options={[
                      { value: 'customer_discount', label: 'Customer discount (customer/category targeted)' },
                      { value: 'non_drug_promotion', label: 'Non-drug promotion (OTC non-prescription lines only)' },
                    ]}
                    disabled={Boolean(editingOfferId)}
                    hint={editingOfferId ? 'Kind is immutable; create a new offer to change it.' : 'Non-drug promotions can never apply to Rx/scheduled lines.'}
                  />
                  <Field label="Description / internal note (optional)" name="offerDescription" value={offerForm.description} onChange={(v) => setOfferForm((p) => ({ ...p, description: v }))} placeholder="Why this offer exists / approval note" />
                  <SelectField
                    label="Customer type (optional)"
                    name="offerCustomerType"
                    value={offerForm.customerType}
                    onChange={(v) => setOfferForm((p) => ({ ...p, customerType: v as '' | 'individual' | 'business' }))}
                    options={[
                      { value: '', label: 'Any customer (including walk-ins)' },
                      { value: 'individual', label: 'Individual customer' },
                      { value: 'business', label: 'Business / institution customer' },
                    ]}
                  />
                  <Field label="Customer category (optional)" name="offerCustomerCategory" value={offerForm.customerCategory} onChange={(v) => setOfferForm((p) => ({ ...p, customerCategory: v }))} placeholder="e.g. senior_citizen, institution" hint="Matches the saved customer profile’s category (case-insensitive). Any customer selector needs a saved customer." />
                  <SelectField
                    label="Product (optional)"
                    name="offerProduct"
                    value={offerForm.productId}
                    onChange={(v) => {
                      setOfferForm((p) => ({ ...p, productId: v, unitCode: '' }))
                      if (v) void loadProductDetail(v)
                    }}
                    options={[{ value: '', label: 'Any product matching the other selectors' }, ...quoteProductOptions.map((p) => ({ value: p.id, label: `${p.name} — ${p.skuCode}` }))]}
                  />
                  <Field label="Product category (optional)" name="offerProductCategory" value={offerForm.productCategory} onChange={(v) => setOfferForm((p) => ({ ...p, productCategory: v }))} placeholder="e.g. Wellness" hint="Matches the catalogue product category exactly (e.g. Wellness, Analgesic)." />
                  <Field label="Sale unit (optional)" name="offerUnitCode" value={offerForm.unitCode} onChange={(v) => setOfferForm((p) => ({ ...p, unitCode: v }))} placeholder="e.g. pack" hint="Blank = any sale unit. Use pack to target whole-pack sales only." />
                  <Field label="Minimum sale units (0 = none)" name="offerMinQty" value={offerForm.minQtyUnits} onChange={(v) => setOfferForm((p) => ({ ...p, minQtyUnits: v }))} inputMode="numeric" />
                  <SelectField
                    label="Discount type"
                    name="offerDiscountType"
                    value={offerForm.discountType}
                    onChange={(v) => setOfferForm((p) => ({ ...p, discountType: v as 'percent' | 'flat' }))}
                    options={[
                      { value: 'percent', label: 'Percent off the line gross' },
                      { value: 'flat', label: 'Flat rupees off per sale unit' },
                    ]}
                  />
                  <Field label={offerForm.discountType === 'percent' ? 'Discount percent (e.g. 20)' : 'Rupees off per sale unit (e.g. 5.00)'} name="offerDiscountValue" value={offerForm.discountValue} onChange={(v) => setOfferForm((p) => ({ ...p, discountValue: v }))} inputMode="decimal" required />
                  <Field label="Max discount per line in ₹ (optional)" name="offerMaxDiscount" value={offerForm.maxDiscount} onChange={(v) => setOfferForm((p) => ({ ...p, maxDiscount: v }))} inputMode="decimal" placeholder="e.g. 50.00" />
                  <Field label="Priority (higher wins overlaps)" name="offerPriority" value={offerForm.priority} onChange={(v) => setOfferForm((p) => ({ ...p, priority: v }))} inputMode="numeric" />
                  <Field label="Valid from" name="offerValidFrom" type="date" value={offerForm.validFrom} onChange={(v) => setOfferForm((p) => ({ ...p, validFrom: v }))} required />
                  <Field label="Valid to (inclusive)" name="offerValidTo" type="date" value={offerForm.validTo} onChange={(v) => setOfferForm((p) => ({ ...p, validTo: v }))} required />
                </div>
                <CheckboxField
                  label="Stackable with other stackable offers (untick = exclusive: wins alone)"
                  name="offerStackable"
                  checked={offerForm.stackable}
                  onChange={(checked) => setOfferForm((p) => ({ ...p, stackable: checked }))}
                  hint="Exclusive rules override stackable ones; the highest-priority eligible exclusive applies alone."
                />
                <div className="form-actions">
                  <button type="button" className="btn btn-ghost" onClick={() => { setShowOfferForm(false); setEditingOfferId(null) }} disabled={busy}>
                    Cancel
                  </button>
                  <button type="submit" className="btn btn-primary" disabled={busy}>
                    {busy ? <span className="btn-spinner" aria-hidden="true" /> : <Icon name="check" size={16} />}
                    {busy ? 'Saving offer…' : editingOfferId ? 'Save offer changes' : 'Create offer'}
                  </button>
                </div>
              </form>
            </section>
          )}

          <section className="panel ops-panel" aria-label="Offers list">
            <div className="panel-heading">
              <div>
                <span className="eyebrow">Authorized pricing rules</span>
                <h3>Discounts &amp; offers</h3>
              </div>
              {offers.data && <span className="panel-count">{formatNumber(offers.data.total)} rule{offers.data.total === 1 ? '' : 's'}</span>}
            </div>
            <div className="ops-toolbar">
              <SearchForm
                label="Search offers"
                value={offerQueryInput}
                onChange={setOfferQueryInput}
                onSubmit={() => setOfferQuery(offerQueryInput)}
                onClear={() => {
                  setOfferQueryInput('')
                  setOfferQuery('')
                }}
                placeholder="Offer code or name…"
              />
            </div>
            {offers.data && (
              <ResultMeta>
                Showing {formatNumber(offerItems.length)} of {formatNumber(offers.data.total)} rule{offers.data.total === 1 ? '' : 's'}; state computed for business date {formatBusinessDate(bizDate)}. Expired/scheduled/archived rules never alter a price.
              </ResultMeta>
            )}
            {offers.error && !offers.data && <ErrorPanel message={offers.error} onRetry={offers.reload} />}
            {offers.loading && !offers.data && <LoadingPanel label="Loading offers…" />}
            {offers.data && offers.error && <Alert tone="warning" title="Offers could not be refreshed">{offers.error}</Alert>}
            {offers.data && offerItems.length === 0 && (
              <OpsEmpty icon="offers" title={offerQuery.trim() ? 'No offers match this search.' : 'No offers or promotions yet.'}>
                {canManageOffers ? 'Use “New offer” to create an effective-dated customer discount or non-drug promotion.' : 'Offers created by the owner will appear here.'}
              </OpsEmpty>
            )}
            {offers.data && offerItems.length > 0 && (
              <div className="table-wrap">
                <table className="data-table ops-table">
                  <caption className="sr-only">Discount and offer rules</caption>
                  <thead>
                    <tr>
                      <th>Offer</th>
                      <th className="ops-hide-narrow">Kind</th>
                      <th>Eligibility &amp; discount (why)</th>
                      <th>Validity</th>
                      <th className="ops-hide-narrow">Priority / stacking</th>
                      <th>State</th>
                      {canManageOffers && <th />}
                    </tr>
                  </thead>
                  <tbody>
                    {offerItems.map((offer) => (
                      <tr key={offer.id}>
                        <td>
                          <strong>{offer.name}</strong> <code className="ops-code">{offer.code}</code>
                          {offer.description && <span className="cell-sub">{offer.description}</span>}
                          <span className="cell-sub ops-narrow-only">
                            {offer.kind === 'non_drug_promotion' ? 'Non-drug promotion' : 'Customer discount'} · priority {offer.priority} · {offer.stackable ? 'stackable' : 'exclusive'}
                          </span>
                        </td>
                        <td className="ops-hide-narrow">{offer.kind === 'non_drug_promotion' ? 'Non-drug promotion' : 'Customer discount'}</td>
                        <td>{offer.why}</td>
                        <td>
                          {formatBusinessDate(offer.validFrom)} → {formatBusinessDate(offer.validTo)}
                        </td>
                        <td className="ops-hide-narrow">
                          priority {offer.priority} · {offer.stackable ? 'stackable' : 'exclusive'}
                        </td>
                        <td>
                          <StatusPill tone={stateTone(offer.state)}>{stateLabel(offer.state)}</StatusPill>
                        </td>
                        {canManageOffers && (
                          <td>
                            <div className="order-action-strip" style={{ margin: 0 }}>
                              {offer.status === 'active' && (
                                <button type="button" className="btn btn-secondary btn-sm" onClick={() => openEditOffer(offer)} disabled={busy}>
                                  Edit
                                </button>
                              )}
                              {offer.status === 'active' && (
                                <button type="button" className="btn btn-ghost btn-sm" onClick={() => archiveOffer(offer)} disabled={busy}>
                                  Archive
                                </button>
                              )}
                            </div>
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}

      {/* ──────────────────────────── QUOTATIONS TAB ────────────────────────── */}
      {tab === 'quotes' && (
        <>
          {!canManageQuotes && <ReadOnlyNote>Quotations are managed by owner, pharmacist or cashier (quotation.manage); your role can view them and their converted invoices.</ReadOnlyNote>}
          {showQuoteForm && canManageQuotes && (
            <section className="panel ops-panel" aria-label="New quotation" id="quotation-form">
              <div className="panel-heading">
                <div>
                  <span className="eyebrow">Institutional quotation · negotiated billing</span>
                  <h3>Create an institutional quotation</h3>
                </div>
              </div>
              <p className="panel-sub">
                The quotation is priced by the same engine as a sale (GST, inclusive/exclusive tax, round-off) and freezes its total for the validity window. On conversion the normal sale pipeline revalidates current lot MRP/price, tax, stock availability and the prescription gate; any change refuses conversion and asks for a re-quote. Negotiated unit prices cannot exceed MRP; leave unit price blank for catalogue MRP. Line discount is a rupee amount off the line gross.
              </p>
              {quoteFormError && (
                <Alert tone="error" title="The quotation was not created">
                  {quoteFormError}
                </Alert>
              )}
              <form onSubmit={submitQuote} noValidate>
                <div className="form-grid">
                  <SelectField
                    label="Customer (institution / business)"
                    name="quoteCustomer"
                    value={quoteForm.customerId}
                    onChange={(v) => setQuoteForm((p) => ({ ...p, customerId: v }))}
                    required
                    options={[{ value: '', label: 'Choose a saved customer…' }, ...(customers.data?.items ?? []).map((c) => ({ value: c.id, label: `${c.name} · ${c.type}${c.customerCategory ? ` · ${c.customerCategory}` : ''}` }))]}
                    hint="A saved customer is required; offers are not auto-applied to quotations."
                  />
                  <Field label="Valid from" name="quoteValidFrom" type="date" value={quoteForm.validFrom} onChange={(v) => setQuoteForm((p) => ({ ...p, validFrom: v }))} required />
                  <Field label="Valid until (inclusive)" name="quoteValidUntil" type="date" value={quoteForm.validUntil} onChange={(v) => setQuoteForm((p) => ({ ...p, validUntil: v }))} required />
                  <Field label="Prescription ID (optional)" name="quotePrescriptionId" value={quoteForm.prescriptionId} onChange={(v) => setQuoteForm((p) => ({ ...p, prescriptionId: v }))} placeholder="For restricted lines" hint="Can also be supplied at conversion; the Rx gate is revalidated when posted." />
                </div>
                <div className="panel-heading" style={{ marginTop: 14 }}>
                  <div>
                    <span className="eyebrow">Quotation lines</span>
                    <h3>Medicines &amp; negotiated prices</h3>
                  </div>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => setQuoteLines((prev) => [...prev, { key: `qline-${Date.now()}-${prev.length}`, productId: '', unitCode: '', qtyUnits: '1', unitPrice: '', discount: '' }])}>
                    <Icon name="plus" size={15} /> Add line
                  </button>
                </div>
                {quoteLines.map((line, index) => {
                  const detailFor = productDetails[line.productId]
                  const unitOptions = (detailFor?.units ?? []).filter((u) => u.canSell).map((u) => ({ value: u.code, label: u.label }))
                  return (
                    <div className="quote-line-grid" key={line.key}>
                      <SelectField
                        label={`Medicine ${index + 1}`}
                        name={`quoteProduct-${line.key}`}
                        value={line.productId}
                        onChange={(v) => void selectQuoteProduct(line.key, v)}
                        options={[{ value: '', label: 'Choose a medicine…' }, ...quoteProductOptions.map((p) => ({ value: p.id, label: `${p.name} — ${p.skuCode}` }))]}
                      />
                      <SelectField
                        label="Sale unit"
                        name={`quoteUnit-${line.key}`}
                        value={line.unitCode || (line.productId ? defaultUnitFor(line.productId) : '')}
                        onChange={(v) => updateQuoteLine(line.key, { unitCode: v })}
                        options={unitOptions.length > 0 ? unitOptions : [{ value: '', label: 'Choose a medicine first' }]}
                        disabled={!line.productId}
                      />
                      <Field label="Qty (sale units)" name={`quoteQty-${line.key}`} value={line.qtyUnits} onChange={(v) => updateQuoteLine(line.key, { qtyUnits: v })} inputMode="numeric" />
                      <Field label="Negotiated unit price ₹ (optional)" name={`quotePrice-${line.key}`} value={line.unitPrice} onChange={(v) => updateQuoteLine(line.key, { unitPrice: v })} inputMode="decimal" placeholder="MRP if blank" />
                      <Field label="Line discount ₹ (optional)" name={`quoteDiscount-${line.key}`} value={line.discount} onChange={(v) => updateQuoteLine(line.key, { discount: v })} inputMode="decimal" placeholder="0.00" />
                      <button type="button" className="btn btn-ghost btn-sm" aria-label={`Remove quotation line ${index + 1}`} disabled={quoteLines.length <= 1} onClick={() => setQuoteLines((prev) => prev.filter((l) => l.key !== line.key))}>
                        <Icon name="close" size={15} /> Remove
                      </button>
                    </div>
                  )
                })}
                <div className="form-grid" style={{ marginTop: 10 }}>
                  <TextAreaField label="Notes for the quotation (optional)" name="quoteNotes" value={quoteForm.notes} onChange={(v) => setQuoteForm((p) => ({ ...p, notes: v }))} rows={2} placeholder="What is included / customer context" />
                  <TextAreaField label="Terms (optional)" name="quoteTerms" value={quoteForm.terms} onChange={(v) => setQuoteForm((p) => ({ ...p, terms: v }))} rows={2} placeholder="e.g. Valid 10 days; subject to stock availability at billing" />
                </div>
                <CheckboxField label="Round the invoice total to the nearest rupee" name="quoteRoundOff" checked={quoteForm.roundOff} onChange={(checked) => setQuoteForm((p) => ({ ...p, roundOff: checked }))} />
                <div className="form-actions">
                  <button type="button" className="btn btn-ghost" onClick={() => setShowQuoteForm(false)} disabled={busy}>
                    Cancel
                  </button>
                  <button type="submit" className="btn btn-primary" disabled={busy}>
                    {busy ? <span className="btn-spinner" aria-hidden="true" /> : <Icon name="check" size={16} />}
                    {busy ? 'Preparing quotation…' : 'Create quotation'}
                  </button>
                </div>
              </form>
            </section>
          )}

          <section className="panel ops-panel" aria-label="Quotations list">
            <div className="panel-heading">
              <div>
                <span className="eyebrow">Institutional quotations</span>
                <h3>Quotations</h3>
              </div>
              {quotes.data && <span className="panel-count">{formatNumber(quotes.data.total)} quotation{quotes.data.total === 1 ? '' : 's'}</span>}
            </div>
            <div className="ops-toolbar">
              <SearchForm
                label="Search quotations"
                value={quoteQueryInput}
                onChange={setQuoteQueryInput}
                onSubmit={() => setQuoteQuery(quoteQueryInput)}
                onClear={() => {
                  setQuoteQueryInput('')
                  setQuoteQuery('')
                }}
                placeholder="Quote no or customer…"
              />
            </div>
            {quotes.data && (
              <ResultMeta>
                Showing {formatNumber(quoteItems.length)} of {formatNumber(quotes.data.total)} quotation{quotes.data.total === 1 ? '' : 's'} for business date {formatBusinessDate(quotes.data.businessDate)}. Expired or cancelled quotations cannot be accepted or converted.
              </ResultMeta>
            )}
            {quotes.error && !quotes.data && <ErrorPanel message={quotes.error} onRetry={quotes.reload} />}
            {quotes.loading && !quotes.data && <LoadingPanel label="Loading quotations…" />}
            {quotes.data && quotes.error && <Alert tone="warning" title="Quotations could not be refreshed">{quotes.error}</Alert>}
            {quotes.data && quoteItems.length === 0 && (
              <OpsEmpty icon="invoices" title={quoteQuery.trim() ? 'No quotations match this search.' : 'No institutional quotations yet.'}>
                {canManageQuotes ? 'Use “New quotation” to prepare a negotiated institutional quote.' : 'Quotations prepared by the counter will appear here.'}
              </OpsEmpty>
            )}
            {quotes.data && quoteItems.length > 0 && (
              <div className="table-wrap">
                <table className="data-table ops-table">
                  <caption className="sr-only">Institutional quotations</caption>
                  <thead>
                    <tr>
                      <th>Quote</th>
                      <th>Customer</th>
                      <th>Valid until</th>
                      <th>Quoted total</th>
                      <th>State</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {quoteItems.map((q) => (
                      <tr key={q.id} className={selectedQuoteId === q.id ? 'row-selected' : ''}>
                        <td>
                          <strong>{q.quoteNo}</strong>
                          <span className="cell-sub">{formatDateTime(q.createdAt)}</span>
                        </td>
                        <td>
                          {q.customer.name}
                          <span className="cell-sub">{q.customer.type ?? '—'}{q.customer.customerCategory ? ` · ${q.customer.customerCategory}` : ''}</span>
                        </td>
                        <td>{formatBusinessDate(q.validUntil)}</td>
                        <td>
                          <strong>{formatMoney(q.quotedTotalPaise)}</strong>
                          <span className="cell-sub">{q.lines.length} line{q.lines.length === 1 ? '' : 's'}{q.rxRequired ? ' · Rx required' : ''}</span>
                        </td>
                        <td>
                          <StatusPill tone={stateTone(q.state)}>{stateLabel(q.state)}</StatusPill>
                          {q.convertedSale && <span className="cell-sub">{q.convertedSale.invoiceNo}</span>}
                        </td>
                        <td>
                          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setSelectedQuoteId(q.id)} aria-label={`Open quotation ${q.quoteNo}`}>
                            Open <Icon name="chevronRight" size={14} />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {selectedQuoteId && (
            <section className="panel ops-panel" aria-label="Quotation detail" id="quotation-detail">
              {quoteDetail.error && !detail && <ErrorPanel message={quoteDetail.error} onRetry={quoteDetail.reload} />}
              {quoteDetail.loading && !detail && <LoadingPanel label="Loading quotation…" />}
              {detail && (
                <>
                  <div className="panel-heading">
                    <div>
                      <span className="eyebrow">Institutional quotation · valid {formatBusinessDate(detail.validFrom)} → {formatBusinessDate(detail.validUntil)}</span>
                      <h3>
                        {detail.quoteNo} · {detail.customer.name} <StatusPill tone={stateTone(detail.state)}>{stateLabel(detail.state)}</StatusPill>
                      </h3>
                    </div>
                    <button type="button" className="icon-button" onClick={() => setSelectedQuoteId(null)} aria-label="Close quotation detail">
                      <Icon name="close" size={18} />
                    </button>
                  </div>
                  <div className="order-summary-grid">
                    <div>
                      <span className="eyebrow">Customer</span>
                      <div><strong>{detail.customer.name}</strong> · {detail.customer.type ?? '—'}{detail.customer.customerCategory ? ` · ${detail.customer.customerCategory}` : ''}</div>
                      <div className="cell-sub">{detail.customer.phone ?? 'No phone'}{detail.customer.gstin ? ` · GSTIN ${detail.customer.gstin}` : ''}</div>
                    </div>
                    <div>
                      <span className="eyebrow">Validity</span>
                      <div>{formatBusinessDate(detail.validFrom)} → {formatBusinessDate(detail.validUntil)}</div>
                      <div className="cell-sub">{detail.expired ? 'Expired — cannot be accepted or converted; re-quote at current prices.' : 'Accepted quotes are locked; conversion revalidates price, stock and Rx at posting.'}</div>
                    </div>
                    <div>
                      <span className="eyebrow">Quoted total</span>
                      <div><strong>{formatMoney(detail.quotedTotalPaise)}</strong> incl. GST</div>
                      <div className="cell-sub">Taxable {formatMoney(detail.quotedTaxablePaise)} · discount {formatMoney(detail.totals.discountPaise)} · round-off {formatMoney(detail.totals.roundoffPaise)}</div>
                    </div>
                    <div>
                      <span className="eyebrow">Lifecycle</span>
                      <div className="cell-sub">
                        Created {formatDateTime(detail.createdAt)}
                        {detail.acceptedAt ? ` · accepted ${formatDateTime(detail.acceptedAt)}${detail.acceptanceNote ? ` (“${detail.acceptanceNote}”)` : ''}` : ''}
                        {detail.convertedAt ? ` · converted ${formatDateTime(detail.convertedAt)}` : ''}
                        {detail.cancelledAt ? ` · cancelled ${formatDateTime(detail.cancelledAt)}${detail.cancelReason ? ` (${detail.cancelReason})` : ''}` : ''}
                      </div>
                      {detail.rxRequired && <span className="cell-sub">Restricted line(s) present — a verified prescription is required at conversion.</span>}
                    </div>
                  </div>
                  {detail.notes && <p className="panel-sub">Notes: {detail.notes}</p>}
                  {detail.terms && <p className="panel-sub">Terms: {detail.terms}</p>}
                  {detail.convertedSale && (
                    <Alert tone="success" title={`Converted to invoice ${detail.convertedSale.invoiceNo}`}>
                      <a className="text-link" href={`/invoices?invoice=${encodeURIComponent(detail.convertedSale.invoiceNo)}`}>
                        Open invoice {detail.convertedSale.invoiceNo} ({formatMoney(detail.convertedSale.totalPaise)})
                      </a>
                      {lastInvoice && lastInvoice.invoiceNo === detail.convertedSale.invoiceNo ? ' — posted from this quotation with price/lot/Rx revalidation.' : ''}
                    </Alert>
                  )}
                  <div className="table-wrap">
                    <table className="data-table ops-table">
                      <caption className="sr-only">Quotation lines</caption>
                      <thead>
                        <tr>
                          <th>Medicine</th>
                          <th>Qty</th>
                          <th>Unit price</th>
                          <th>Gross</th>
                          <th>Discount</th>
                          <th>GST</th>
                          <th>Line total</th>
                        </tr>
                      </thead>
                      <tbody>
                        {detail.lines.map((line) => (
                          <tr key={line.id}>
                            <td>
                              <strong>{line.productName}</strong> {line.strength ? <span className="muted">· {line.strength}</span> : null}
                              <span className="cell-sub">{line.skuCode} · {line.qtyUnits} {line.unitCode} ({line.qtyBase} base){line.requiresPrescription ? ' · Rx required' : ''}{line.priceOverridden ? ' · negotiated price' : ''}</span>
                              {line.notes && <span className="cell-sub">{line.notes}</span>}
                            </td>
                            <td>{line.qtyUnits} {line.unitCode}</td>
                            <td>
                              {formatMoney(line.unitPricePaise)}
                              {line.priceOverridden && <span className="cell-sub">MRP {formatMoney(line.unitMrpPaise)}</span>}
                            </td>
                            <td>{formatMoney(line.grossPaise)}</td>
                            <td>{formatMoney(line.discountPaise)}</td>
                            <td>{formatMoney(line.cgstPaise + line.sgstPaise + line.igstPaise)}<span className="cell-sub">{(line.taxRateBp / 100).toFixed(2)}%</span></td>
                            <td><strong>{formatMoney(line.lineTotalPaise)}</strong></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  {canManageQuotes && (detail.canAccept || detail.canCancel || detail.canConvert) && (
                    <div className="order-subpanel">
                      {detail.canAccept && (
                        <>
                          <div className="panel-heading">
                            <div>
                              <span className="eyebrow">Customer acceptance</span>
                              <h3>Record acceptance</h3>
                            </div>
                          </div>
                          <div className="order-action-strip">
                            <input className="order-input" aria-label="Acceptance note" placeholder="Acceptance note (e.g. confirmed on call)" value={acceptNote} onChange={(e) => setAcceptNote(e.target.value)} />
                            <button type="button" className="btn btn-primary btn-sm" onClick={acceptQuote} disabled={busy}>
                              <Icon name="check" size={14} /> Mark accepted
                            </button>
                          </div>
                        </>
                      )}
                      {detail.canConvert && (
                        <>
                          <div className="panel-heading">
                            <div>
                              <span className="eyebrow">Conversion · revalidated at posting</span>
                              <h3>Convert to invoice</h3>
                            </div>
                          </div>
                          <p className="panel-sub">
                            Posts a normal sale for the accepted price with the tender below. The server revalidates current lot MRP/FEFO pricing, tax/rounding, stock availability and the Rx gate; if anything changed it refuses with the reason and the quotation stays accepted. Tenders must equal the quoted total {formatMoney(detail.quotedTotalPaise)}.
                          </p>
                          <div className="order-deposit-grid">
                            <SelectField label="Tender mode" name="quoteTenderMode" value={tenderMode} onChange={setTenderMode} options={[{ value: 'cash', label: 'Cash' }, { value: 'upi', label: 'UPI' }, { value: 'card', label: 'Card' }]} />
                            <Field label="Collect now (₹)" name="quoteTenderAmount" value={tenderAmount} onChange={setTenderAmount} inputMode="decimal" />
                            <Field label="Payment reference (optional)" name="quoteTenderRef" value={tenderRef} onChange={setTenderRef} placeholder="UPI / card reference" />
                            <Field label="Prescription ID (if restricted)" name="quoteConvertRx" value={convertPrescriptionId} onChange={setConvertPrescriptionId} placeholder="RX-…" />
                            <button type="button" className="btn btn-primary btn-sm" onClick={convertQuote} disabled={busy}>
                              <Icon name="invoices" size={14} /> Convert to invoice
                            </button>
                          </div>
                        </>
                      )}
                      {detail.canCancel && (
                        <div className="order-action-strip" style={{ marginTop: 8 }}>
                          <input className="order-input" aria-label="Cancel reason" placeholder="Cancellation reason" value={cancelReason} onChange={(e) => setCancelReason(e.target.value)} />
                          <button type="button" className="btn btn-danger btn-sm" onClick={cancelQuote} disabled={busy}>
                            <Icon name="close" size={14} /> Cancel quotation
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </>
              )}
            </section>
          )}
        </>
      )}
    </div>
  )
}

