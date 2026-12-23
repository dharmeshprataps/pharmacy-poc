/**
 * Self-contained receipt renderer (POS-07 / SYS-12 print boundary). Receipts
 * are rendered from the immutable sale snapshots (sale, lines, lots, tenders,
 * seller/customer snapshots) and never re-read mutable master data, so a
 * reprint after a price/name/tax change shows the original invoice values.
 *
 * Formats:
 * - `a4`      A4 HTML (inline CSS, local system font stack, print-ready)
 * - `thermal` 58mm/80mm HTML (width chosen from the store receipt width or an
 *             explicit `width=58mm|80mm`); no remote assets or fonts.
 * - `json`    machine-readable receipt model (`ReceiptModel`).
 *
 * No network resources are referenced. The receipt is safe to print offline.
 */
import { formatPaise, formatRateBp } from '../../shared/money'

export type ReceiptFormat = 'a4' | 'thermal' | 'json'
export type ThermalWidth = '58mm' | '80mm'

export interface ReceiptLine {
  lineNo: number
  name: string
  strength: string | null
  packLabel: string | null
  hsn: string | null
  schedule: string | null
  batchNo: string | null
  expiry: string | null
  qtyUnits: number
  unitCode: string
  unitLabel: string | null
  qtyBase: number
  /** STK-01 wholesale: paid qty units (= qtyUnits), scheme free units, physical base split. */
  paidQtyUnits?: number
  freeQtyUnits?: number
  paidQtyBase?: number
  freeQtyBase?: number
  /** STK-01 wholesale snapshot: PTR/party/wholesale-basis or manual override + rule/scheme/policy. */
  priceBasis?: string | null
  priceRuleCode?: string | null
  priceRuleName?: string | null
  tradeSchemeCode?: string | null
  tradeSchemeName?: string | null
  schemeGstPolicy?: string | null
  overrideReason?: string | null
  unitPricePaise: number
  unitMrpPaise: number
  grossPaise: number
  discountPaise: number
  taxablePaise: number
  taxRateBp: number
  taxInclusive: boolean
  cgstPaise: number
  sgstPaise: number
  igstPaise: number
  totalPaise: number
}

export interface ReceiptTender {
  mode: string
  amountPaise: number
  tenderedPaise: number
  changePaise: number
  reference: string | null
  status: string
}

export interface ReceiptModel {
  format: 'json'
  generatedAt: string
  reprint: boolean
  reprintCount: number
  invoice: {
    id: string
    no: string
    number: number
    series: string
    status: string
    businessDate: string
    soldAt: string
    roundoffPaise: number
    grossPaise: number
    discountPaise: number
    taxablePaise: number
    cgstPaise: number
    sgstPaise: number
    igstPaise: number
    totalPaise: number
    notes: string | null
  }
  seller: Record<string, unknown>
  customer: Record<string, unknown>
  lines: ReceiptLine[]
  /** STK-01 wholesale invoice: policy + reference snapshot (null for retail invoices). */
  wholesale?: { saleMode: string; policy: string | null; policyReference: string | null } | null
  totals: {
    grossPaise: number
    discountPaise: number
    taxablePaise: number
    cgstPaise: number
    sgstPaise: number
    igstPaise: number
    taxPaise: number
    roundoffPaise: number
    totalPaise: number
  }
  tenders: ReceiptTender[]
  changePaise: number
  settlement: {
    cashPaise: number
    creditPaise: number
    pendingPaise: number
    confirmedDigitalPaise: number
  }
  notes: {
    prescriptionReference: string | null
    rx: string | null
    h1: string | null
    voided: boolean
  }
}

/** Structural subset of the sale-detail view that the receipt needs. */
export interface ReceiptSaleLike {
  sale: Record<string, any>
  lines: Array<Record<string, any>>
  tenders: Array<Record<string, any>>
}

function arr(value: unknown): Array<Record<string, any>> {
  return Array.isArray(value) ? (value as Array<Record<string, any>>) : []
}

function uniqueJoin(values: Array<string | null | undefined>): string | null {
  const seen: string[] = []
  for (const v of values) {
    if (v && !seen.includes(v)) seen.push(v)
  }
  return seen.length ? seen.join(', ') : null
}

export function buildReceiptModel(
  view: ReceiptSaleLike,
  options: { generatedAt: string; previousPrintCount: number },
): ReceiptModel {
  const sale = view.sale
  const seller = (sale.sellerSnapshot ?? sale.seller_snapshot ?? {}) as Record<string, unknown>
  const customer = (sale.customerSnapshot ?? sale.customer_snapshot ?? {}) as Record<string, unknown>
  const lines: ReceiptLine[] = view.lines.map((line) => {
    const product = (line.product ?? {}) as Record<string, any>
    const lots = arr(line.lots)
    const qtyUnits = Number(line.qty_units ?? 0)
    const unitCode = String(line.unit_code ?? '')
    const unitLabel = product.unitLabel ?? null
    return {
      lineNo: Number(line.line_no ?? 0),
      name: String(product.name ?? line.product_name ?? ''),
      strength: product.strength ?? null,
      packLabel: product.packLabel ?? null,
      hsn: line.hsn ?? product.hsn ?? null,
      schedule: line.schedule ?? null,
      batchNo: uniqueJoin(lots.map((l) => l.batch_snapshot ?? l.batch_no ?? null)),
      expiry: uniqueJoin(lots.map((l) => l.expiry_snapshot ?? l.expiry_date ?? null)),
      qtyUnits,
      unitCode,
      unitLabel,
      qtyBase: Number(line.qty_base ?? 0),
      // STK-01 wholesale snapshots (retail lines: paid = qtyUnits, free = 0, no basis/rule/scheme).
      paidQtyUnits: Number(line.paid_qty_units ?? line.qty_units ?? 0),
      freeQtyUnits: Number(line.free_qty_units ?? 0),
      paidQtyBase: Number(line.paid_qty_base ?? line.qty_base ?? 0),
      freeQtyBase: Number(line.free_qty_base ?? 0),
      priceBasis: (line.price_basis ?? null) as string | null,
      priceRuleCode: (line.price_rule_code ?? null) as string | null,
      priceRuleName: (line.price_rule_name ?? null) as string | null,
      tradeSchemeCode: (line.trade_scheme_code ?? null) as string | null,
      tradeSchemeName: (line.trade_scheme_name ?? null) as string | null,
      schemeGstPolicy: (line.scheme_gst_policy ?? null) as string | null,
      overrideReason: (line.override_reason ?? null) as string | null,
      unitPricePaise: Number(line.unit_price_paise ?? 0),
      unitMrpPaise: Number(line.unit_mrp_paise ?? 0),
      grossPaise: Number(line.gross_paise ?? 0),
      discountPaise: Number(line.discount_paise ?? 0),
      taxablePaise: Number(line.taxable_paise ?? 0),
      taxRateBp: Number(line.tax_rate_bp ?? 0),
      taxInclusive: Boolean(line.tax_inclusive),
      cgstPaise: Number(line.cgst_paise ?? 0),
      sgstPaise: Number(line.sgst_paise ?? 0),
      igstPaise: Number(line.igst_paise ?? 0),
      totalPaise: Number(line.line_total_paise ?? 0),
    }
  })
  const tenders: ReceiptTender[] = view.tenders.map((t) => ({
    mode: String(t.mode ?? ''),
    amountPaise: Number(t.amount_paise ?? 0),
    tenderedPaise: Number(t.tendered_paise ?? 0),
    changePaise: Number(t.change_paise ?? 0),
    reference: (t.reference ?? null) as string | null,
    status: String(t.status ?? ''),
  }))
  const sumTender = (predicate: (t: ReceiptTender) => boolean) => tenders.filter(predicate).reduce((s, t) => s + t.amountPaise, 0)
  const changePaise = tenders.reduce((s, t) => s + t.changePaise, 0)
  const schedules = new Set(lines.map((l) => l.schedule).filter(Boolean))
  const hasH1 = schedules.has('h1')
  const hasRx = schedules.has('h') || schedules.has('h1')
  const prescriptionReference = (sale.prescriptionReference ?? sale.prescription_reference ?? null) as string | null
  const rxNote = hasRx || sale.prescription_id || sale.prescriptionId
    ? 'Prescription dispensed against a verified prescription on file.' + (prescriptionReference ? ` Ref: ${prescriptionReference}.` : '')
    : null
  const h1Note = hasH1 ? 'Schedule H1 supply — entry recorded in the H1 register.' : null
  const taxPaise = Number(sale.tax_paise ?? 0) || lines.reduce((s, l) => s + l.cgstPaise + l.sgstPaise + l.igstPaise, 0)
  return {
    format: 'json',
    generatedAt: options.generatedAt,
    reprint: options.previousPrintCount > 0,
    reprintCount: options.previousPrintCount,
    invoice: {
      id: String(sale.id ?? ''),
      no: String(sale.invoice_no ?? ''),
      number: Number(sale.invoice_number ?? 0),
      series: String(sale.invoice_series ?? ''),
      status: String(sale.status ?? 'posted'),
      businessDate: String(sale.business_date ?? ''),
      soldAt: String(sale.sold_at ?? ''),
      roundoffPaise: Number(sale.roundoff_paise ?? 0),
      grossPaise: Number(sale.gross_paise ?? 0),
      discountPaise: Number(sale.discount_paise ?? 0),
      taxablePaise: Number(sale.taxable_paise ?? 0),
      cgstPaise: Number(sale.cgst_paise ?? 0),
      sgstPaise: Number(sale.sgst_paise ?? 0),
      igstPaise: Number(sale.igst_paise ?? 0),
      totalPaise: Number(sale.total_paise ?? 0),
      notes: (sale.notes ?? null) as string | null,
    },
    seller,
    customer,
    lines,
    wholesale:
      String(sale.sale_mode ?? 'retail') === 'wholesale'
        ? { saleMode: 'wholesale', policy: (sale.wholesale_policy ?? null) as string | null, policyReference: (sale.wholesale_policy_reference ?? null) as string | null }
        : null,
    totals: {
      grossPaise: Number(sale.gross_paise ?? 0),
      discountPaise: Number(sale.discount_paise ?? 0),
      taxablePaise: Number(sale.taxable_paise ?? 0),
      cgstPaise: Number(sale.cgst_paise ?? 0),
      sgstPaise: Number(sale.sgst_paise ?? 0),
      igstPaise: Number(sale.igst_paise ?? 0),
      taxPaise,
      roundoffPaise: Number(sale.roundoff_paise ?? 0),
      totalPaise: Number(sale.total_paise ?? 0),
    },
    tenders,
    changePaise,
    settlement: {
      cashPaise: sumTender((t) => t.mode === 'cash' && t.status === 'confirmed'),
      creditPaise: sumTender((t) => t.mode === 'credit' && t.status === 'confirmed'),
      pendingPaise: sumTender((t) => t.status === 'pending'),
      confirmedDigitalPaise: sumTender((t) => (t.mode === 'upi' || t.mode === 'card') && t.status === 'confirmed'),
    },
    notes: {
      prescriptionReference,
      rx: rxNote,
      h1: h1Note,
      voided: String(sale.status ?? '') === 'voided',
    },
  }
}

function esc(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function money(paise: number): string {
  return formatPaise(paise)
}

function modeLabel(mode: string): string {
  switch (mode) {
    case 'cash':
      return 'Cash'
    case 'upi':
      return 'UPI'
    case 'card':
      return 'Card'
    case 'credit':
      return 'Credit (on account)'
    default:
      return mode
  }
}

const BASE_CSS = `
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Noto Sans", Arial, sans-serif; color: #111; background: #fff; }
  .receipt { margin: 0 auto; }
  .center { text-align: center; }
  .muted { color: #444; }
  .small { font-size: 11px; }
  .shop-name { font-weight: 700; font-size: 1.25em; letter-spacing: 0.02em; }
  .doc-title { font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; }
  .tag { display: inline-block; border: 1px solid #111; padding: 1px 6px; font-size: 10px; font-weight: 700; letter-spacing: 0.06em; text-transform: uppercase; }
  .tag.void { border-color: #a00; color: #a00; }
  .rule { border: 0; border-top: 1px dashed #111; margin: 6px 0; }
  table { width: 100%; border-collapse: collapse; }
  th, td { text-align: left; vertical-align: top; padding: 2px 3px; }
  td.num, th.num { text-align: right; white-space: nowrap; }
  .items th { border-bottom: 1px solid #111; font-size: 0.92em; }
  .items td { border-bottom: 1px dotted #bbb; }
  .totals { margin-top: 4px; }
  .totals td { padding: 1px 3px; }
  .totals .grand td { font-weight: 700; border-top: 1px solid #111; padding-top: 4px; }
  .tenders td { padding: 1px 3px; }
  .note { font-size: 0.9em; margin-top: 6px; }
  .foot { margin-top: 8px; text-align: center; font-size: 10px; color: #333; }
  .rx-note { border: 1px solid #111; padding: 3px 5px; margin-top: 5px; font-size: 0.88em; }
  .reprint { color: #a00; font-weight: 700; }
`

const A4_CSS = `
  @page { size: A4; margin: 12mm; }
  .receipt { width: 100%; max-width: 190mm; padding: 6mm 4mm; font-size: 12px; }
  .shop-header { display: flex; justify-content: space-between; gap: 12px; border-bottom: 2px solid #111; padding-bottom: 6px; margin-bottom: 8px; }
  .shop-header .left { max-width: 62%; }
  .shop-header .right { text-align: right; }
  .doc-title { font-size: 16px; margin-top: 4px; }
  .meta { display: flex; justify-content: space-between; gap: 12px; margin-bottom: 6px; }
  .meta .box { width: 48%; }
  .meta .label { font-size: 10px; text-transform: uppercase; letter-spacing: 0.05em; color: #444; }
  .items th { padding: 4px 3px; }
  .items td { padding: 4px 3px; }
  .totals { width: 55%; margin-left: auto; }
  .totals td { padding: 2px 4px; }
  .terms { margin-top: 10px; font-size: 10px; color: #333; }
  @media print {
    body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    .no-print { display: none !important; }
  }
`

function thermalCss(width: ThermalWidth): string {
  const mm = width === '58mm' ? 58 : 80
  return `
  @page { size: ${mm}mm auto; margin: 2mm; }
  .receipt { width: ${mm === 58 ? '54mm' : '76mm'}; padding: 1mm 0.5mm; font-size: ${mm === 58 ? '9.5px' : '11px'}; line-height: 1.28; }
  .shop-name { font-size: ${mm === 58 ? '1.1em' : '1.18em'}; }
  .doc-title { font-size: 1em; margin: 2px 0; }
  .items { font-size: 0.93em; }
  .items th, .items td { padding: 1px 1px; }
  .items .name { display: block; font-weight: 600; }
  .items .sub { display: block; color: #333; font-size: 0.9em; }
  .items th.c1, .items td.c1 { display: none; }
  .items th.c2, .items td.c2 { display: none; }
  .meta { margin: 2px 0; }
  .meta .box { margin-bottom: 2px; }
  .meta .label { color: #333; }
  .totals { width: 100%; }
  .totals .grand td { font-size: 1.08em; }
  @media print {
    body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    .no-print { display: none !important; }
  }
`
}

function sellerLines(seller: Record<string, unknown>): string {
  const parts: string[] = []
  if (seller.address) parts.push(String(seller.address))
  const cityLine = [seller.city, seller.state, seller.pincode].filter(Boolean).join(', ')
  if (cityLine) parts.push(cityLine)
  if (seller.phone) parts.push(`Ph: ${seller.phone}`)
  if (seller.email) parts.push(String(seller.email))
  if (seller.gstin) parts.push(`GSTIN: ${seller.gstin}`)
  if (seller.drugLicenceNo) parts.push(`Drug Licence: ${seller.drugLicenceNo}`)
  return parts.map((p) => `<div>${esc(p)}</div>`).join('')
}

function customerBlock(customer: Record<string, unknown>): string {
  const name = String(customer.name ?? 'Walk-in Customer')
  const parts: string[] = []
  if (customer.phone) parts.push(`Ph: ${customer.phone}`)
  if (customer.gstin) parts.push(`GSTIN: ${customer.gstin}`)
  if (customer.address) parts.push(String(customer.address))
  if (customer.stateCode) parts.push(`State code: ${customer.stateCode}`)
  return `<div><strong>${esc(name)}</strong></div>${parts.map((p) => `<div>${esc(p)}</div>`).join('')}`
}

const WHOLESALE_BASIS_LABELS: Record<string, string> = {
  ptr: 'PTR',
  wholesale_rate: 'Wholesale rate',
  party_price: 'Party price',
  manual_override: 'Manual override',
}

function receiptBasisLabel(basis: string | null | undefined): string {
  return basis ? (WHOLESALE_BASIS_LABELS[basis] ?? basis) : '—'
}

/** True when this line carries STK-01 wholesale paid/free or price-basis snapshot data. */
function receiptWholesaleLine(line: ReceiptLine): boolean {
  return (line.freeQtyUnits ?? 0) > 0 || Boolean(line.priceBasis)
}

function linesRows(model: ReceiptModel, thermal: boolean): string {
  return model.lines
    .map((line) => {
      const taxParts: string[] = []
      if (line.cgstPaise) taxParts.push(`CGST ${formatRateBp(line.taxRateBp / 2)} ${money(line.cgstPaise)}`)
      if (line.sgstPaise) taxParts.push(`SGST ${formatRateBp(line.taxRateBp / 2)} ${money(line.sgstPaise)}`)
      if (line.igstPaise) taxParts.push(`IGST ${formatRateBp(line.taxRateBp)} ${money(line.igstPaise)}`)
      const taxText = taxParts.join(' · ') || `GST ${formatRateBp(line.taxRateBp)}`
      const wholesale = receiptWholesaleLine(line)
      const unitText = esc(line.unitLabel ?? line.unitCode)
      const paidUnits = line.paidQtyUnits ?? line.qtyUnits
      const freeUnits = line.freeQtyUnits ?? 0
      const paidBase = line.paidQtyBase ?? line.qtyBase
      const freeBase = line.freeQtyBase ?? 0
      // Paid + free quantities are printed explicitly on both formats; free units carry ₹0 value.
      // Wholesale prints the short sale-unit code (pack/box) alongside paid + free units; retail keeps
      // the historical unit-label text unchanged.
      const qtyText = wholesale
        ? `${paidUnits} ${esc(line.unitCode)}${freeUnits > 0 ? ` + ${freeUnits} free` : ''} @ ${money(line.unitPricePaise)}`
        : `${line.qtyUnits} ${unitText} @ ${money(line.unitPricePaise)}`
      const wholesaleMeta = wholesale
        ? `Basis ${receiptBasisLabel(line.priceBasis)}${line.priceRuleCode ? ` (${esc(line.priceRuleCode)})` : ''}${line.overrideReason ? ` · Override: ${esc(line.overrideReason)}` : ''}${line.tradeSchemeCode ? ` · Scheme ${esc(line.tradeSchemeCode)}` : ''} · ${paidBase} paid${freeBase > 0 ? ` + ${freeBase} free` : ''} = ${line.qtyBase} base${freeUnits > 0 ? ' · free units ₹0 (zero-value free supply)' : ''}`
        : ''
      // Compact A4 cell meta: base split + free-unit policy already appear on their own lines / footer.
      const wholesaleMetaA4 = wholesale
        ? `Basis ${receiptBasisLabel(line.priceBasis)}${line.priceRuleCode ? ` (${esc(line.priceRuleCode)})` : ''}${line.overrideReason ? ` · Override: ${esc(line.overrideReason)}` : ''}${line.tradeSchemeCode ? ` · Scheme ${esc(line.tradeSchemeCode)}` : ''}`
        : ''
      if (thermal) {
        return `<tr>
          <td class="c1">${line.lineNo}</td>
          <td class="c2">${esc(line.hsn ?? '')}</td>
          <td>
            <span class="name">${esc(line.name)}${line.strength ? ` ${esc(line.strength)}` : ''}</span>
            <span class="sub">Batch ${esc(line.batchNo ?? '—')} · Exp ${esc(line.expiry ?? '—')} · HSN ${esc(line.hsn ?? '—')}</span>
            <span class="sub">${qtyText} · ${esc(taxText)}${line.discountPaise ? ` · Disc ${money(line.discountPaise)}` : ''}</span>
            ${wholesaleMeta ? `<span class="sub">${wholesaleMeta}</span>` : ''}
            <span class="num" style="float:right;font-weight:600">${money(line.totalPaise)}</span>
          </td>
        </tr>`
      }
      return `<tr>
        <td>${line.lineNo}</td>
        <td><strong>${esc(line.name)}</strong>${line.strength ? `<br><span class="muted">${esc(line.strength)}</span>` : ''}${line.packLabel ? `<br><span class="muted small">${esc(line.packLabel)}</span>` : ''}</td>
        <td>${esc(line.hsn ?? '—')}</td>
        <td>${esc(line.batchNo ?? '—')}<br><span class="muted small">Exp ${esc(line.expiry ?? '—')}</span></td>
        <td class="num"${wholesale ? ' style="white-space:normal;min-width:165px"' : ''}>${wholesale ? `${paidUnits} ${esc(line.unitCode)}${freeUnits > 0 ? ` + ${freeUnits} free` : ''}<br><span class="muted small">${paidBase} paid${freeBase > 0 ? ` + ${freeBase} free` : ''} = ${line.qtyBase} base</span>${wholesaleMetaA4 ? `<br><span class="muted small">${wholesaleMetaA4}</span>` : ''}` : `${line.qtyUnits} ${unitText}<br><span class="muted small">${line.qtyBase} base</span>`}</td>
        <td class="num">${money(line.unitPricePaise)}<br><span class="muted small">MRP ${money(line.unitMrpPaise)}</span></td>
        <td class="num">${money(line.taxablePaise)}</td>
        <td class="num">${esc(taxText)}</td>
        <td class="num">${money(line.totalPaise)}</td>
      </tr>`
    })
    .join('')
}

/**
 * Render the receipt as self-contained HTML. `width` is used only for thermal
 * receipts (58mm or 80mm); A4 ignores it. No external stylesheet/font/image is
 * referenced. Print CSS hides the on-screen print button if a host injects one.
 */
export function renderReceiptHtml(model: ReceiptModel, format: 'a4' | 'thermal', width: ThermalWidth = '80mm'): string {
  const thermal = format === 'thermal'
  const title = `Tax Invoice ${model.invoice.no}`
  const shopName = esc(model.seller.name ?? 'Pharmacy')
  const tags: string[] = []
  if (thermal) tags.push('<span class="tag">Tax Invoice</span>')
  if (model.reprint) tags.push('<span class="tag">Reprint</span>')
  if (model.notes.voided) tags.push('<span class="tag void">Voided</span>')
  const tenders = model.tenders
    .map(
      (t) => `<tr>
        <td>${esc(modeLabel(t.mode))}${t.reference ? ` <span class="muted small">(${esc(t.reference)})</span>` : ''}${t.tenderedPaise > t.amountPaise ? ` <span class="muted small">· tendered ${money(t.tenderedPaise)}</span>` : ''}</td>
        <td class="num">${money(t.amountPaise)}</td>
        <td class="num">${esc(t.status)}${t.changePaise ? ` · change ${money(t.changePaise)}` : ''}</td>
      </tr>`,
    )
    .join('')
  const totalsRows: Array<[string, string]> = []
  if (model.totals.discountPaise > 0) totalsRows.push(['Discount', money(model.totals.discountPaise)])
  totalsRows.push(['Taxable value', money(model.totals.taxablePaise)])
  if (model.totals.cgstPaise > 0) totalsRows.push(['CGST', money(model.totals.cgstPaise)])
  if (model.totals.sgstPaise > 0) totalsRows.push(['SGST', money(model.totals.sgstPaise)])
  if (model.totals.igstPaise > 0) totalsRows.push(['IGST', money(model.totals.igstPaise)])
  if (model.totals.roundoffPaise !== 0) totalsRows.push(['Round-off', money(model.totals.roundoffPaise)])
  const totalsHtml = totalsRows.map(([label, value]) => `<tr><td>${esc(label)}</td><td class="num">${esc(value)}</td></tr>`).join('')
  const rxNote = model.notes.rx ? `<div class="rx-note">${esc(model.notes.rx)}</div>` : ''
  const h1Note = model.notes.h1 ? `<div class="rx-note">${esc(model.notes.h1)}</div>` : ''

  const header = thermal
    ? `<div class="center">
        <div class="shop-name">${shopName}</div>
        <div class="small">${sellerLines(model.seller)}</div>
        <hr class="rule">
        <div class="center">${tags.join(' ')}</div>
        <div class="doc-title">${esc(title)}</div>
      </div>`
    : `<div class="shop-header">
        <div class="left">
          <div class="shop-name">${shopName}</div>
          <div class="small">${sellerLines(model.seller)}</div>
        </div>
        <div class="right">
          <div>${tags.join(' ')}</div>
          <div class="doc-title">${esc(title)}</div>
          <div class="small">Original for recipient</div>
        </div>
      </div>`

  const itemsHead = thermal
    ? `<thead><tr><th>Item</th></tr></thead>`
    : `<thead><tr><th>#</th><th>Item</th><th>HSN</th><th>Batch / Expiry</th><th class="num">Qty</th><th class="num">Rate</th><th class="num">Taxable</th><th class="num">Tax</th><th class="num">Amount</th></tr></thead>`

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>${BASE_CSS}${thermal ? thermalCss(width) : A4_CSS}</style>
</head>
<body>
<div class="receipt" data-format="${thermal ? 'thermal' : 'a4'}" data-width="${esc(width)}">
  ${header}
  <div class="meta">
    <div class="box">
      <div class="label">Billed to</div>
      ${customerBlock(model.customer)}
    </div>
    <div class="box">
      <div class="label">Invoice</div>
      <div><strong>${esc(model.invoice.no)}</strong> <span class="muted small">(${esc(model.invoice.series)})</span></div>
      <div>Date: ${esc(model.invoice.businessDate)}</div>
      <div>Billed at: ${esc(model.invoice.soldAt)}</div>
    </div>
  </div>
  <hr class="rule">
  <table class="items">${itemsHead}<tbody>${linesRows(model, thermal)}</tbody></table>
  <table class="totals">
    ${totalsHtml}
    <tr class="grand"><td>Total payable</td><td class="num">${money(model.totals.totalPaise)}</td></tr>
  </table>
  <hr class="rule">
  <table class="tenders"><tbody>${tenders}</tbody></table>
  <div class="small" style="margin-top:3px">
    Paid/confirmed: ${money(model.settlement.cashPaise + model.settlement.creditPaise + model.settlement.confirmedDigitalPaise)} · Pending: ${money(model.settlement.pendingPaise)}${model.changePaise ? ` · Change returned: ${money(model.changePaise)}` : ''}
  </div>
  ${rxNote}${h1Note}
  ${model.wholesale ? `<div class="note">Wholesale invoice · Paid + free trade scheme · Scheme GST policy: ${esc(model.wholesale.policy ?? 'unconfigured')}${model.wholesale.policyReference ? ` · ref ${esc(model.wholesale.policyReference)}` : ''} · Free units carry zero taxable value/payable and are included in physical stock/COGS (synthetic policy assumption; not tax advice).</div>` : ''}
  ${model.invoice.notes ? `<div class="note">Note: ${esc(model.invoice.notes)}</div>` : ''}
  <div class="foot">
    ${model.reprint ? `<div class="reprint">Reprint #${esc(model.reprintCount)} · generated ${esc(model.generatedAt)}</div>` : `<div>Generated ${esc(model.generatedAt)}</div>`}
    <div>Computer generated tax invoice · Amounts in INR</div>
    <div>Thank you for your purchase. Get well soon.</div>
  </div>
</div>
</body>
</html>`
}
