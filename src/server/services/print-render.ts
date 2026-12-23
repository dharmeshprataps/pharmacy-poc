/**
 * SYS-12 (#82) printable HTML renderer for stockist documents (invoice,
 * delivery challan, sale order, party collection statement) and the wrapper
 * for the existing receipt renderer (58/80 mm thermal, A4/PDF).
 *
 * Design constraints:
 * - Self-contained local HTML only: no network assets, no remote fonts.
 * - Page boxes use real millimetres (`@page size` + `.sheet` width/height in
 *   mm) so the on-screen preview is close to physical size at 96 dpi and the
 *   browser print dialog gets the exact paper size.
 * - The document data comes from an immutable (or stored) snapshot passed in
 *   by the print service; the renderer never reads mutable master data.
 * - A reprint is visibly marked as a reprint of the original document; it is
 *   never presented as a new invoice.
 */
import { formatPaise, formatRateBp } from '../../shared/money'
import { amountInWords, PRINT_COLUMNS, PRINT_PAPERS, printColumnDef } from '../../shared/print'
import type { PrintAttemptAction, PrintDocumentType, PrintPaper, PrintTemplateSnapshot } from '../../shared/print'
import { renderReceiptHtml, type ReceiptModel } from './receipts'

export interface PrintSeller {
  name: string
  legalName?: string | null
  address?: string | null
  city?: string | null
  state?: string | null
  stateCode?: string | null
  pincode?: string | null
  phone?: string | null
  email?: string | null
  gstin?: string | null
  drugLicenceNo?: string | null
}

export interface PrintParty {
  name: string
  phone?: string | null
  gstin?: string | null
  address?: string | null
  stateCode?: string | null
}

export interface PrintItem {
  lineNo: number
  name: string
  strength: string | null
  packLabel: string | null
  hsn: string | null
  batchNo: string | null
  expiry: string | null
  qty: number
  unitLabel: string | null
  /** Paid/free split: 0 until STK-01 adds the free-quantity snapshot to sale lines. */
  freeQty: number
  ratePaise: number
  mrpPaise: number
  discountPaise: number
  taxRateBp: number
  taxPaise: number
  amountPaise: number
}

export interface PrintTotals {
  grossPaise: number
  discountPaise: number
  taxablePaise: number
  cgstPaise: number
  sgstPaise: number
  igstPaise: number
  taxPaise: number
  roundoffPaise: number
  totalPaise: number
  paidPaise: number
  creditPaise: number
  pendingPaise: number
  balancePaise: number
}

export interface PrintTender {
  mode: string
  amountPaise: number
  status: string
}

export interface PrintStatementRow {
  date: string
  type: string
  docNo: string | null
  description: string | null
  debitPaise: number
  creditPaise: number
  balancePaise: number
}

export interface PrintStatement {
  asOn: string
  rows: PrintStatementRow[]
  openingBalancePaise: number
  closingBalancePaise: number
  outstandingPaise: number
  totalDebitPaise: number
  totalCreditPaise: number
}

export interface PrintDocument {
  documentType: PrintDocumentType
  documentId: string
  documentNo: string
  documentDate: string
  partyName: string
  status: string
  amountPaise: number | null
  seller: PrintSeller
  party: PrintParty
  items: PrintItem[]
  totals: PrintTotals | null
  tenders: PrintTender[]
  meta: Array<{ label: string; value: string }>
  statement?: PrintStatement
  receiptModel?: ReceiptModel
  notes?: string | null
  /** Extra plain lines printed under the items (order status/deposit, etc.). */
  infoLines?: string[]
}

export interface PrintRenderMeta {
  action: PrintAttemptAction
  attemptNo: number
  reprintOfAttemptNo?: number | null
  generatedAt: string
  /** Preview renders are not print attempts: label them clearly and never mark REPRINT. */
  preview?: boolean
  attemptId?: string | null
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

function taxRate(taxRateBp: number): string {
  return formatRateBp(taxRateBp)
}

const COPY_LABELS: Record<PrintDocumentType, string[]> = {
  receipt: ['ORIGINAL'],
  invoice: ['ORIGINAL FOR BUYER', 'OFFICE COPY', 'TRANSPORT COPY', 'DUPLICATE', 'COPY 5'],
  challan: ['ORIGINAL — DISPATCH COPY', 'OFFICE COPY', 'TRANSPORT COPY', 'DUPLICATE', 'COPY 5'],
  order: ['CUSTOMER COPY', 'OFFICE COPY', 'COPY 3', 'COPY 4', 'COPY 5'],
  collection_statement: ['PARTY COPY', 'OFFICE COPY', 'COPY 3', 'COPY 4', 'COPY 5'],
}

function copyLabel(documentType: PrintDocumentType, copyIndex: number, copies: number): string {
  const base = COPY_LABELS[documentType][copyIndex] ?? `COPY ${copyIndex + 1}`
  return `${base} · Copy ${copyIndex + 1} of ${copies}`
}

function sellerBlock(seller: PrintSeller): string {
  const parts: string[] = []
  if (seller.address) parts.push(esc(seller.address))
  const cityLine = [seller.city, seller.state, seller.pincode].filter(Boolean).join(', ')
  if (cityLine) parts.push(esc(cityLine))
  if (seller.phone) parts.push(`Ph: ${esc(seller.phone)}`)
  if (seller.email) parts.push(esc(seller.email))
  if (seller.gstin) parts.push(`GSTIN: ${esc(seller.gstin)}`)
  if (seller.drugLicenceNo) parts.push(`Drug Licence: ${esc(seller.drugLicenceNo)}`)
  return parts.map((p) => `<div>${p}</div>`).join('')
}

function partyBlock(party: PrintParty, showGstin: boolean): string {
  const parts: string[] = []
  if (party.phone) parts.push(`Ph: ${esc(party.phone)}`)
  if (showGstin && party.gstin) parts.push(`GSTIN: ${esc(party.gstin)}`)
  if (showGstin && party.address) parts.push(esc(party.address))
  if (showGstin && party.stateCode) parts.push(`State code: ${esc(party.stateCode)}`)
  return `<div class="party-name">${esc(party.name)}</div>${parts.map((p) => `<div>${p}</div>`).join('')}`
}

function itemCell(colKey: string, item: PrintItem, index: number, documentType: PrintDocumentType): { html: string; align: string } {
  const def = printColumnDef(documentType, colKey)
  const align = def?.align ?? 'left'
  switch (colKey) {
    case 'sr':
      return { html: esc(index + 1), align }
    case 'item': {
      const sub = [item.strength, item.packLabel].filter(Boolean).map(esc).join(' · ')
      return { html: `<span class="item-name">${esc(item.name)}</span>${sub ? `<span class="item-sub">${sub}</span>` : ''}`, align }
    }
    case 'hsn':
      return { html: esc(item.hsn ?? '—'), align }
    case 'batch':
      return { html: esc(item.batchNo ?? '—'), align }
    case 'expiry':
      return { html: esc(item.expiry ?? '—'), align }
    case 'qty':
      return { html: `${esc(item.qty)}${item.unitLabel ? ` <span class="unit">${esc(item.unitLabel)}</span>` : ''}`, align }
    case 'free':
      return { html: item.freeQty ? esc(item.freeQty) : '—', align }
    case 'rate':
      return { html: money(item.ratePaise), align }
    case 'mrp':
      return { html: money(item.mrpPaise), align }
    case 'discount':
      return { html: item.discountPaise ? money(item.discountPaise) : '—', align }
    case 'tax':
      return { html: esc(taxRate(item.taxRateBp)), align }
    case 'amount':
      return { html: money(item.amountPaise), align }
    default:
      return { html: '—', align }
  }
}

function itemsTable(document: PrintDocument, template: PrintTemplateSnapshot, compact: boolean): string {
  const cols = template.columns.length ? template.columns : ['sr', 'item', 'qty']
  const head = cols
    .map((key) => {
      const def = printColumnDef(document.documentType, key)
      const label = compact ? def?.shortLabel ?? def?.label ?? key : def?.label ?? key
      const align = def?.align === 'right' ? ' class="num"' : def?.align === 'center' ? ' class="ctr"' : ''
      return `<th${align}>${esc(label)}</th>`
    })
    .join('')
  const rows = document.items
    .map((item, index) => {
      const cells = cols
        .map((key) => {
          const { html, align } = itemCell(key, item, index, document.documentType)
          const cls = align === 'right' ? ' class="num"' : align === 'center' ? ' class="ctr"' : ''
          return `<td${cls}>${html}</td>`
        })
        .join('')
      return `<tr>${cells}</tr>`
    })
    .join('')
  if (!rows) {
    return `<table class="items"><thead><tr>${head}</tr></thead><tbody><tr><td colspan="${cols.length}" class="empty">No items on this document.</td></tr></tbody></table>`
  }
  return `<table class="items"><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table>`
}

function statementTable(document: PrintDocument, template: PrintTemplateSnapshot, compact: boolean): string {
  const cols = template.columns.length ? template.columns : ['date', 'type', 'doc_no', 'debit', 'credit', 'balance']
  const labels: Record<string, string> = {
    date: 'Date',
    type: 'Type',
    doc_no: 'Doc no.',
    description: 'Particulars',
    debit: 'Debit',
    credit: 'Credit',
    balance: 'Balance',
  }
  const short: Record<string, string> = { date: 'Date', type: 'Type', doc_no: 'Doc', description: 'Particulars', debit: 'Debit', credit: 'Credit', balance: 'Bal' }
  const alignFor = (key: string) => (['debit', 'credit', 'balance'].includes(key) ? ' class="num"' : '')
  const head = cols.map((key) => `<th${alignFor(key)}>${esc((compact ? short[key] : labels[key]) ?? key)}</th>`).join('')
  const stmt = document.statement
  if (!stmt || stmt.rows.length === 0) {
    return `<table class="items"><thead><tr>${head}</tr></thead><tbody><tr><td colspan="${cols.length}" class="empty">No ledger entries for this party yet.</td></tr></tbody></table>`
  }
  const rows = stmt.rows
    .map((row) => {
      const cells: Record<string, string> = {
        date: esc(row.date),
        type: esc(row.type),
        doc_no: esc(row.docNo ?? '—'),
        description: esc(row.description ?? ''),
        debit: row.debitPaise ? money(row.debitPaise) : '—',
        credit: row.creditPaise ? money(row.creditPaise) : '—',
        balance: money(row.balancePaise),
      }
      return `<tr>${cols.map((key) => `<td${alignFor(key)}>${cells[key] ?? '—'}</td>`).join('')}</tr>`
    })
    .join('')
  return `<table class="items"><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table>`
}

function documentTitle(documentType: PrintDocumentType): string {
  switch (documentType) {
    case 'invoice':
      return 'TAX INVOICE'
    case 'challan':
      return 'DELIVERY CHALLAN'
    case 'order':
      return 'SALE ORDER'
    case 'collection_statement':
      return 'COLLECTION STATEMENT'
    case 'receipt':
      return 'TAX INVOICE'
  }
}

function docSubtitle(documentType: PrintDocumentType): string {
  switch (documentType) {
    case 'challan':
      return 'Goods movement copy against the invoice shown below — NOT A TAX INVOICE.'
    case 'order':
      return 'Customer sale order — NOT A TAX INVOICE. Prices, tax and stock are confirmed at billing.'
    case 'collection_statement':
      return 'Party ledger statement — invoices (debit) and receipts (credit).'
    default:
      return ''
  }
}

const STOCKIST_BASE_CSS = `
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: #fff; }
  body { font-family: "Segoe UI", Arial, "Noto Sans", sans-serif; color: #111; }
  .sheet { margin: 0 auto; background: #fff; display: flex; flex-direction: column; overflow: visible; page-break-after: always; break-after: page; }
  .sheet:last-child { page-break-after: auto; break-after: auto; }
  @media screen { .sheet { outline: 1px dashed #8a8a8a; outline-offset: -1px; margin-bottom: 10px; } }
  @media print { body { -webkit-print-color-adjust: exact; print-color-adjust: exact; } .sheet { outline: none !important; margin: 0 !important; } }
  .doc-head { display: flex; justify-content: space-between; gap: 4mm; border-bottom: 0.5mm solid #111; padding-bottom: 1.5mm; }
  .seller { max-width: 58%; }
  .shop-name { font-weight: 800; font-size: 1.55em; letter-spacing: 0.01em; line-height: 1.12; }
  .seller .sub { font-size: 0.86em; line-height: 1.25; }
  .doc-id { text-align: right; white-space: nowrap; }
  .doc-kind { font-weight: 800; font-size: 1.35em; letter-spacing: 0.09em; }
  .doc-sub { font-size: 0.82em; font-weight: 600; margin-top: 0.6mm; }
  .badges { margin: 1mm 0 0.6mm; }
  .badge { display: inline-block; border: 0.3mm solid #111; padding: 0.1mm 1mm; font-size: 0.74em; font-weight: 800; letter-spacing: 0.05em; margin-left: 1mm; }
  .badge.reprint { border-color: #a00; color: #a00; }
  .badge.preview { border-color: #555; color: #555; }
  .idline { font-size: 0.95em; }
  .idline strong { font-size: 1.06em; }
  .party-row { display: flex; justify-content: space-between; gap: 4mm; margin: 1.6mm 0 1.4mm; border-bottom: 0.3mm solid #111; padding-bottom: 1.2mm; }
  .party { max-width: 62%; }
  .party .label, .meta-box .label { font-size: 0.72em; text-transform: uppercase; letter-spacing: 0.06em; color: #333; }
  .party-name { font-weight: 700; font-size: 1.06em; }
  .meta-box { font-size: 0.87em; text-align: right; white-space: nowrap; }
  .meta-box div { line-height: 1.32; }
  .items { width: 100%; border-collapse: collapse; margin-top: 1mm; }
  .items th { border-top: 0.35mm solid #111; border-bottom: 0.35mm solid #111; font-size: 0.84em; text-transform: uppercase; letter-spacing: 0.02em; padding: 0.8mm 0.7mm; text-align: left; vertical-align: bottom; }
  .items td { border-bottom: 0.15mm solid #aaa; padding: 0.7mm; vertical-align: top; font-size: 0.94em; }
  .items th.num, .items td.num { text-align: right; white-space: nowrap; }
  .items th.ctr, .items td.ctr { text-align: center; white-space: nowrap; }
  .item-name { font-weight: 600; display: block; }
  .item-sub { display: block; font-size: 0.84em; color: #333; }
  .unit { color: #444; font-size: 0.86em; }
  .items .empty { text-align: center; color: #555; padding: 3mm; }
  .after { display: flex; justify-content: space-between; gap: 4mm; margin-top: 1.6mm; flex: 1 0 auto; }
  .after-left { max-width: 55%; font-size: 0.86em; }
  .after-right { min-width: 36%; margin-left: auto; }
  .total-table { width: 100%; border-collapse: collapse; font-size: 0.92em; }
  .total-table td { padding: 0.35mm 0.6mm; }
  .total-table td.num { text-align: right; white-space: nowrap; }
  .total-table tr.grand td { font-weight: 800; font-size: 1.08em; border-top: 0.4mm solid #111; padding-top: 0.8mm; }
  .total-table tr.balance td { font-weight: 700; }
  .words { font-size: 0.86em; margin-top: 1mm; }
  .tender-list { margin-top: 1mm; }
  .note-line { margin-top: 0.8mm; }
  .terms { font-size: 0.78em; color: #222; margin-top: 1mm; line-height: 1.32; }
  .doc-foot { display: flex; justify-content: space-between; align-items: flex-end; gap: 4mm; margin-top: auto; padding-top: 2mm; font-size: 0.82em; }
  .sign-block { text-align: right; min-width: 38%; }
  .sign-line { border-top: 0.3mm solid #111; margin-top: 7mm; padding-top: 0.6mm; font-weight: 600; }
  .reprint-note { border: 0.35mm solid #a00; color: #a00; font-weight: 700; padding: 0.8mm 1.4mm; margin-top: 1mm; font-size: 0.84em; }
  .preview-note { border: 0.35mm dashed #555; color: #333; padding: 0.8mm 1.4mm; margin-top: 1mm; font-size: 0.84em; }
  .print-meta { color: #333; font-size: 0.76em; margin-top: 0.8mm; }
  .statement-summary { display: flex; justify-content: space-between; gap: 4mm; margin-top: 1.6mm; font-size: 0.9em; }
  .statement-summary table { border-collapse: collapse; }
  .statement-summary td { padding: 0.3mm 0.7mm; }
  .statement-summary td.num { text-align: right; font-weight: 700; }
  .order-facts { margin-top: 1.4mm; font-size: 0.88em; }
  .order-facts .row { margin-bottom: 0.4mm; }
  .order-facts .lbl { font-weight: 700; }
`

function stockistCss(paper: PrintPaper, template: PrintTemplateSnapshot, compact: boolean): string {
  const spec = PRINT_PAPERS[paper]
  const w = spec.widthMm
  const h = spec.heightMm ?? 0
  const mt = template.marginTopMm
  const mr = template.marginRightMm
  const mb = template.marginBottomMm
  const ml = template.marginLeftMm
  return `
  ${STOCKIST_BASE_CSS}
  @page { size: ${w}mm ${h}mm; margin: 0; }
  .sheet { width: ${w}mm; ${h ? `min-height: ${h}mm; ` : ''}padding: ${mt}mm ${mr}mm ${mb}mm ${ml}mm; font-size: ${compact ? '7.4pt' : '8.8pt'}; line-height: 1.24; }
  ${compact ? '.doc-kind { font-size: 1.15em; } .shop-name { font-size: 1.3em; } .items td { padding: 0.45mm 0.5mm; } .items th { padding: 0.5mm 0.5mm; } .after { margin-top: 1mm; }' : ''}
`
}

function badges(documentType: PrintDocumentType, meta: PrintRenderMeta): string {
  const parts: string[] = []
  if (meta.preview) parts.push('<span class="badge preview">PREVIEW</span>')
  else if (meta.action === 'reprint') parts.push('<span class="badge reprint">REPRINT</span>')
  else parts.push('<span class="badge">ORIGINAL</span>')
  return parts.join('')
}

function reprintBanner(document: PrintDocument, meta: PrintRenderMeta): string {
  if (meta.preview) return '<div class="preview-note">PREVIEW only — this is not a print attempt and has not been recorded in print history.</div>'
  if (meta.action !== 'reprint') return ''
  const prior = meta.reprintOfAttemptNo ? ` of original print attempt #${meta.reprintOfAttemptNo}` : ''
  return `<div class="reprint-note">REPRINT${prior} of ${esc(document.documentNo)} — same original document, no new sale, stock, tax or ledger posting. Reason recorded with the reprint.</div>`
}

function printMetaLine(meta: PrintRenderMeta): string {
  if (meta.preview) return '<div class="print-meta">Preview generated ' + esc(meta.generatedAt) + ' · not recorded in print history</div>'
  return `<div class="print-meta">Print attempt #${meta.attemptNo} · ${esc(meta.action)} · generated ${esc(meta.generatedAt)}${meta.attemptId ? ` · record ${esc(meta.attemptId.slice(0, 8))}` : ''}</div>`
}

function headerHtml(document: PrintDocument, meta: PrintRenderMeta): string {
  return `<header class="doc-head">
    <div class="seller">
      <div class="shop-name">${esc(document.seller.name)}</div>
      <div class="sub">${sellerBlock(document.seller)}</div>
    </div>
    <div class="doc-id">
      <div class="doc-kind">${esc(documentTitle(document.documentType))}</div>
      <div class="badges">${badges(document.documentType, meta)}</div>
      <div class="idline"><strong>${esc(document.documentNo)}</strong> · ${esc(document.documentDate)}</div>
    </div>
  </header>`
}

function partyRowHtml(document: PrintDocument, template: PrintTemplateSnapshot, showGstin: boolean): string {
  const metaLines = document.meta
    .map((m) => `<div><span class="muted">${esc(m.label)}:</span> ${esc(m.value)}</div>`)
    .join('')
  return `<section class="party-row">
    <div class="party">
      <div class="label">${document.documentType === 'collection_statement' ? 'Party' : document.documentType === 'order' ? 'Customer' : 'Billed to'}</div>
      ${partyBlock(document.party, showGstin && (template.options.showPartyGstin ?? true))}
    </div>
    <div class="meta-box">${metaLines}</div>
  </section>`
}

function totalsHtml(document: PrintDocument, showTaxBreakup: boolean, showTenders: boolean): string {
  const t = document.totals
  if (!t) return ''
  const rows: Array<[string, string, string?]> = []
  if (t.discountPaise) rows.push(['Discount', money(t.discountPaise)])
  rows.push(['Taxable value', money(t.taxablePaise)])
  if (showTaxBreakup) {
    if (t.cgstPaise) rows.push(['CGST', money(t.cgstPaise)])
    if (t.sgstPaise) rows.push(['SGST', money(t.sgstPaise)])
    if (t.igstPaise) rows.push(['IGST', money(t.igstPaise)])
  }
  if (t.roundoffPaise) rows.push(['Round-off', money(t.roundoffPaise)])
  let html = rows.map(([label, value]) => `<tr><td>${esc(label)}</td><td class="num">${esc(value)}</td></tr>`).join('')
  html += `<tr class="grand"><td>Grand total</td><td class="num">${money(t.totalPaise)}</td></tr>`
  if (showTenders) {
    if (t.paidPaise) html += `<tr><td>Paid</td><td class="num">${money(t.paidPaise)}</td></tr>`
    if (t.creditPaise) html += `<tr><td>Credit (on account)</td><td class="num">${money(t.creditPaise)}</td></tr>`
    if (t.pendingPaise) html += `<tr><td>Pending payment</td><td class="num">${money(t.pendingPaise)}</td></tr>`
    if (t.balancePaise) html += `<tr class="balance"><td>Balance due</td><td class="num">${money(t.balancePaise)}</td></tr>`
  }
  return `<table class="total-table">${html}</table>`
}

function tendersHtml(document: PrintDocument, showTenders: boolean): string {
  if (!showTenders || !document.tenders?.length) return ''
  const label = (mode: string) => (mode === 'cash' ? 'Cash' : mode === 'upi' ? 'UPI' : mode === 'card' ? 'Card' : mode === 'credit' ? 'Credit (on account)' : mode)
  const items = document.tenders.map((t) => `${esc(label(t.mode))} ${money(t.amountPaise)}${t.status !== 'confirmed' ? ` <span class="unit">(${esc(t.status)})</span>` : ''}`).join(' · ')
  return `<div class="tender-list"><strong>Payments:</strong> ${items}</div>`
}

function termsHtml(document: PrintDocument, options: Record<string, boolean>): string {
  if (options.showTerms === false) return ''
  switch (document.documentType) {
    case 'invoice':
      return `<div class="terms">Declaration: we declare that this invoice shows the actual price of the goods described and that all particulars are true and correct. Goods once sold will not be taken back except as allowed by law. Stock and tax are posted once when the invoice is saved; a reprint does not post them again. Subject to local jurisdiction.</div>`
    case 'challan':
      return `<div class="terms">This delivery challan is a goods-movement copy of the original invoice shown above — it is not a tax invoice and creates no second stock, tax or ledger posting. Receiver: please check batch, expiry and quantity before signing.</div>`
    case 'order':
      return `<div class="terms">This sale order records requested items only. Prices, tax, batch allocation and stock are confirmed when the invoice is billed. Not valid for delivery or tax purposes until a tax invoice is issued.</div>`
    case 'collection_statement':
      return `<div class="terms">Statement generated from the store’s party ledger. Debit entries are invoices/charges; credit entries are receipts/credits. Please report any difference to the shop office and quote the document number.</div>`
    default:
      return ''
  }
}

function signatureHtml(document: PrintDocument, options: Record<string, boolean>): string {
  if (options.showSignature === false) return ''
  if (document.documentType === 'challan') {
    return `<div class="doc-foot"><div>Dispatched by: ____________________</div><div class="sign-block"><div>Received in good condition — Receiver’s signature</div><div class="sign-line">${esc(document.party.name)}</div></div></div>`
  }
  if (document.documentType === 'order') {
    return `<div class="doc-foot"><div>Customer acknowledgement: ____________________</div><div class="sign-block"><div>For ${esc(document.seller.name)}</div><div class="sign-line">Authorised signatory</div></div></div>`
  }
  if (document.documentType === 'collection_statement') {
    return `<div class="doc-foot"><div>Please pay the outstanding balance to ${esc(document.seller.name)}.</div><div class="sign-block"><div>For ${esc(document.seller.name)}</div><div class="sign-line">Authorised signatory</div></div></div>`
  }
  return `<div class="doc-foot"><div>Goods received in good condition — Receiver’s signature: ____________________</div><div class="sign-block"><div>For ${esc(document.seller.name)}</div><div class="sign-line">Authorised signatory</div></div></div>`
}

function orderFacts(document: PrintDocument): string {
  if (document.documentType !== 'order') return ''
  const lines = document.infoLines ?? []
  if (!lines.length) return ''
  return `<div class="order-facts">${lines.map((l) => `<div class="row">${esc(l)}</div>`).join('')}</div>`
}

function statementSummary(document: PrintDocument): string {
  const stmt = document.statement
  if (!stmt) return ''
  return `<div class="statement-summary">
    <div>As on <strong>${esc(stmt.asOn)}</strong> · ${stmt.rows.length} ledger row(s) · opening ${money(stmt.openingBalancePaise)}</div>
    <table>
      <tr><td>Total debits</td><td class="num">${money(stmt.totalDebitPaise)}</td></tr>
      <tr><td>Total credits</td><td class="num">${money(stmt.totalCreditPaise)}</td></tr>
      <tr><td>Closing balance</td><td class="num">${money(stmt.closingBalancePaise)}</td></tr>
      <tr><td>Outstanding</td><td class="num">${money(stmt.outstandingPaise)}</td></tr>
    </table>
  </div>`
}

function stockistSheetInner(document: PrintDocument, template: PrintTemplateSnapshot, meta: PrintRenderMeta, compact: boolean, copyIndex: number): string {
  const options = template.options
  const showReprint = reprintBanner(document, meta)
  const subtitle = docSubtitle(document.documentType)
  const head = headerHtml(document, meta) + (subtitle ? `<div class="doc-sub">${esc(subtitle)}</div>` : '') + showReprint
  const party = partyRowHtml(document, template, true)
  const title = documentTitle(document.documentType)
  if (document.documentType === 'collection_statement') {
    const stmt = document.statement
    return `${head}
      ${party}
      ${statementSummary(document)}
      ${statementTable(document, template, compact)}
      <div class="after"><div class="after-left">${termsHtml(document, options)}${printMetaLine(meta)}</div></div>
      ${signatureHtml(document, options)}`
  }
  if (document.documentType === 'order') {
    return `${head}
      ${party}
      ${itemsTable(document, template, compact)}
      ${orderFacts(document)}
      <div class="after">
        <div class="after-left">${termsHtml(document, options)}</div>
      </div>
      ${signatureHtml(document, options)}
      ${printMetaLine(meta)}`
  }
  // invoice or challan
  const showAmounts = document.documentType === 'invoice'
  const showTenders = showAmounts && (options.showTenders ?? true)
  const words = showAmounts && (options.showAmountInWords ?? true) && document.totals ? `<div class="words"><strong>Amount in words:</strong> ${esc(amountInWords(document.totals.totalPaise))}</div>` : ''
  const totals = showAmounts ? totalsHtml(document, options.showTaxBreakup ?? true, showTenders) : ''
  const tenders = showAmounts ? tendersHtml(document, showTenders) : ''
  const notes = document.notes ? `<div class="note-line"><strong>Note:</strong> ${esc(document.notes)}</div>` : ''
  return `${head}
    ${party}
    ${itemsTable(document, template, compact)}
    <div class="after">
      <div class="after-left">
        ${words}
        ${tenders}
        ${notes}
        ${termsHtml(document, options)}
      </div>
      ${totals ? `<div class="after-right">${totals}</div>` : ''}
    </div>
    ${signatureHtml(document, options)}
    ${printMetaLine(meta)}`
}

function copyFooter(documentType: PrintDocumentType, copyIndex: number, copies: number): string {
  return `<div class="copy-mark" style="font-size:0.72em;color:#333;margin-top:0.8mm">${esc(copyLabel(documentType, copyIndex, copies))}</div>`
}

/**
 * Render a stockist document (invoice/challan/order/statement) or a receipt.
 * `template.copies` sheets are emitted with copy labels; the same original
 * snapshot is used for every copy.
 */
export function renderPrintDocumentHtml(document: PrintDocument, template: PrintTemplateSnapshot, meta: PrintRenderMeta): string {
  const copies = Math.max(1, Math.min(5, Math.round(template.copies || 1)))
  if (document.documentType === 'receipt') {
    return renderReceiptDocumentHtml(document, template, meta, copies)
  }
  const paper = PRINT_PAPERS[template.paper]
  const compact = paper.kind === 'sheet' && paper.heightMm !== null && paper.heightMm <= 170
  const sheets = Array.from({ length: copies }, (_, i) => {
    const inner = stockistSheetInner(document, template, meta, compact, i)
    return `<section class="sheet" data-copy="${i + 1}" data-copies="${copies}" data-paper="${template.paper}" data-document-type="${document.documentType}">${inner}${copyFooter(document.documentType, i, copies)}</section>`
  }).join('\n')
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(documentTitle(document.documentType))} ${esc(document.documentNo)} — ${esc(document.seller.name)}</title>
<style>${stockistCss(template.paper, template, compact)}</style>
</head>
<body data-document-type="${document.documentType}" data-attempt-action="${meta.action}" data-paper="${template.paper}" data-paper-width-mm="${paper.widthMm}" data-paper-height-mm="${paper.heightMm ?? ''}" data-copies="${copies}" data-preview="${meta.preview ? 'true' : 'false'}">
${sheets}
</body>
</html>`
}

/** Reuse the existing receipt renderer for 58/80 mm thermal and A4 receipts. */
function renderReceiptDocumentHtml(document: PrintDocument, template: PrintTemplateSnapshot, meta: PrintRenderMeta, copies: number): string {
  if (!document.receiptModel) throw new Error('receipt document is missing its receipt model')
  // Render from a deep clone: reprint/reprintCount are render-only flags. Mutating
  // document.receiptModel here would change the snapshot after its SHA-256 was
  // computed (the stored hash must always equal hash(document_snapshot_json)).
  const model: ReceiptModel = structuredClone(document.receiptModel)
  model.reprint = !meta.preview && meta.action === 'reprint'
  model.reprintCount = meta.preview ? 0 : meta.attemptNo
  const paper = PRINT_PAPERS[template.paper]
  const format: 'a4' | 'thermal' = template.paper === 'a4' ? 'a4' : 'thermal'
  const width = template.paper === 'thermal_58' ? '58mm' : '80mm'
  let html = renderReceiptHtml(model, format, width)
  // Apply template margins by replacing the renderer's @page rule.
  const pageSize = template.paper === 'a4' ? 'A4' : `${paper.widthMm}mm auto`
  const margins = `${template.marginTopMm}mm ${template.marginRightMm}mm ${template.marginBottomMm}mm ${template.marginLeftMm}mm`
  html = html.replace(/@page\s*\{[^}]*\}/, `@page { size: ${pageSize}; margin: ${margins}; }`)
  if (meta.preview) {
    html = html.replace('</body>', `<div class="no-print" style="border:1px dashed #555;padding:4px 8px;margin:8px auto;max-width:190mm;font:12px sans-serif">PREVIEW only — not a print attempt and not in print history.</div></body>`)
  }
  // Reference the original attempt on receipt reprints too (the receipt renderer's
  // “Reprint #N” alone does not identify which attempt is being retried).
  if (!meta.preview && meta.action === 'reprint' && meta.reprintOfAttemptNo) {
    const banner = `<div style="border:1px solid #a00;color:#a00;font-weight:700;font-size:11px;line-height:1.35;padding:4px 6px;margin:0 auto 6px;max-width:190mm">REPRINT of original print attempt #${meta.reprintOfAttemptNo} — same original receipt; no new sale, stock, tax or ledger posting.</div>`
    html = html.replace('<div class="receipt"', `${banner}<div class="receipt"`)
  }
  if (copies <= 1) return html
  // Repeat the receipt markup on separate pages for multi-copy receipt templates.
  const bodyStart = html.indexOf('<body>')
  const bodyEnd = html.indexOf('</body>')
  if (bodyStart < 0 || bodyEnd < 0) return html
  const head = html.slice(0, bodyStart)
  const inner = html.slice(bodyStart + '<body>'.length, bodyEnd)
  const style = `<style>@media print { .receipt-copy { page-break-after: always; break-after: page; } .receipt-copy:last-child { page-break-after: auto; break-after: auto; } } .receipt-copy { position: relative; } .receipt-copy-mark { text-align: center; font: 10px sans-serif; color: #333; padding-top: 2px; }</style>`
  const repeated = Array.from({ length: copies }, (_, i) => `<div class="receipt-copy" data-copy="${i + 1}" data-copies="${copies}">${inner}<div class="receipt-copy-mark">Copy ${i + 1} of ${copies}</div></div>`).join('')
  return `${head}${style}</head><body data-document-type="receipt" data-attempt-action="${meta.action}" data-paper="${template.paper}" data-paper-width-mm="${paper.widthMm}" data-copies="${copies}" data-preview="${meta.preview ? 'true' : 'false'}">${repeated}</body></html>`
}

/** Synthetic sample document for the template editor preview (clearly marked PREVIEW). */
export function samplePrintDocument(documentType: PrintDocumentType): PrintDocument {
  const seller: PrintSeller = {
    name: 'Synthetic Stockist Pharma (Sample)',
    address: '12 Synthetic Trade Estate, Sample Road',
    city: 'Pune',
    state: 'Maharashtra',
    stateCode: '27',
    pincode: '411001',
    phone: '9000000100',
    email: 'billing@example.test',
    gstin: '27ABCDE1234F1Z5',
    drugLicenceNo: 'MH-PUNE-20B-000000',
  }
  const party: PrintParty = {
    name: 'Sample Medical Store (Synthetic)',
    phone: '9000000102',
    gstin: '27AAACD1234E1Z5',
    address: 'Plot 5, Synthetic Plaza, Pune',
    stateCode: '27',
  }
  const items: PrintItem[] = [
    { lineNo: 1, name: 'Synthetic Paracetamol 500 mg', strength: '500 mg', packLabel: '10 tablets', hsn: '30049099', batchNo: 'SYN-A01', expiry: '08/2027', qty: 10, unitLabel: 'strip', freeQty: 0, ratePaise: 2550, mrpPaise: 3000, discountPaise: 0, taxRateBp: 1200, taxPaise: 273, amountPaise: 2550 },
    { lineNo: 2, name: 'Synthetic Amoxicillin 250 mg', strength: '250 mg', packLabel: '10 capsules', hsn: '30041019', batchNo: 'SYN-A02', expiry: '03/2027', qty: 5, unitLabel: 'strip', freeQty: 1, ratePaise: 6200, mrpPaise: 7000, discountPaise: 100, taxRateBp: 1200, taxPaise: 658, amountPaise: 3100 },
    { lineNo: 3, name: 'Synthetic Cetirizine 10 mg', strength: '10 mg', packLabel: '10 tablets', hsn: '30049099', batchNo: 'SYN-A03', expiry: '11/2026', qty: 8, unitLabel: 'strip', freeQty: 0, ratePaise: 1875, mrpPaise: 2200, discountPaise: 0, taxRateBp: 1200, taxPaise: 160, amountPaise: 1500 },
    { lineNo: 4, name: 'Synthetic ORS Powder', strength: '21.8 g', packLabel: '1 sachet', hsn: '30049099', batchNo: 'SYN-A04', expiry: '01/2028', qty: 12, unitLabel: 'sachet', freeQty: 0, ratePaise: 2000, mrpPaise: 2500, discountPaise: 0, taxRateBp: 1200, taxPaise: 257, amountPaise: 2400 },
    { lineNo: 5, name: 'Synthetic Zinc Tablets 20 mg', strength: '20 mg', packLabel: '10 tablets', hsn: '30049099', batchNo: 'SYN-A05', expiry: '06/2027', qty: 6, unitLabel: 'strip', freeQty: 0, ratePaise: 2400, mrpPaise: 2800, discountPaise: 0, taxRateBp: 1200, taxPaise: 154, amountPaise: 1440 },
  ]
  const totals: PrintTotals = {
    grossPaise: 11870,
    discountPaise: 100,
    taxablePaise: 10727,
    cgstPaise: 644,
    sgstPaise: 644,
    igstPaise: 0,
    taxPaise: 1288,
    roundoffPaise: -1,
    totalPaise: 12014,
    paidPaise: 5000,
    creditPaise: 7014,
    pendingPaise: 0,
    balancePaise: 7014,
  }
  const baseMeta = [
    { label: 'Invoice no.', value: 'SYN/2026-27/0042' },
    { label: 'Invoice date', value: '22-12-2026' },
    { label: 'Place of supply', value: 'Maharashtra (27)' },
  ]
  const common = {
    documentId: 'sample',
    documentNo: 'SYN/2026-27/0042',
    documentDate: '22-12-2026',
    partyName: party.name,
    status: 'posted',
    amountPaise: totals.totalPaise,
    seller,
    party,
    items,
    tenders: [
      { mode: 'cash', amountPaise: 5000, status: 'confirmed' },
      { mode: 'credit', amountPaise: 7014, status: 'confirmed' },
    ],
    meta: baseMeta,
    notes: 'Synthetic sample — not a real invoice.',
  }
  switch (documentType) {
    case 'receipt': {
      const model: ReceiptModel = {
        format: 'json',
        generatedAt: '2026-12-22T09:00:00.000Z',
        reprint: false,
        reprintCount: 0,
        invoice: {
          id: 'sample',
          no: 'SYN0001',
          number: 1,
          series: 'MAIN',
          status: 'posted',
          businessDate: '2026-12-22',
          soldAt: '2026-12-22T09:00:00.000Z',
          roundoffPaise: 0,
          grossPaise: 5900,
          discountPaise: 0,
          taxablePaise: 5268,
          cgstPaise: 316,
          sgstPaise: 316,
          igstPaise: 0,
          totalPaise: 5900,
          notes: 'Synthetic sample — not a real invoice.',
        },
        seller: seller as unknown as Record<string, unknown>,
        customer: { name: 'Sample Customer (Synthetic)', phone: '9000000100' },
        lines: items.slice(0, 2).map((item) => ({
          lineNo: item.lineNo,
          name: item.name,
          strength: item.strength,
          packLabel: item.packLabel,
          hsn: item.hsn,
          schedule: null,
          batchNo: item.batchNo,
          expiry: item.expiry,
          qtyUnits: item.qty,
          unitCode: 'strip',
          unitLabel: item.unitLabel,
          qtyBase: item.qty,
          unitPricePaise: item.ratePaise,
          unitMrpPaise: item.mrpPaise,
          grossPaise: item.amountPaise,
          discountPaise: 0,
          taxablePaise: Math.round(item.amountPaise / 1.12),
          taxRateBp: item.taxRateBp,
          taxInclusive: true,
          cgstPaise: Math.round(item.amountPaise - item.amountPaise / 1.12) / 2,
          sgstPaise: Math.round(item.amountPaise - item.amountPaise / 1.12) / 2,
          igstPaise: 0,
          totalPaise: item.amountPaise,
        })),
        totals: { grossPaise: 5650, discountPaise: 0, taxablePaise: 5045, cgstPaise: 303, sgstPaise: 302, igstPaise: 0, taxPaise: 605, roundoffPaise: 0, totalPaise: 5650 },
        tenders: [{ mode: 'cash', amountPaise: 5650, tenderedPaise: 6000, changePaise: 350, reference: null, status: 'confirmed' }],
        changePaise: 350,
        settlement: { cashPaise: 5650, creditPaise: 0, pendingPaise: 0, confirmedDigitalPaise: 0 },
        notes: { prescriptionReference: null, rx: null, h1: null, voided: false },
      }
      return { ...common, documentType: 'receipt', receiptModel: model, amountPaise: 5650, items: [], totals: null, tenders: [] }
    }
    case 'invoice':
      return { ...common, documentType: 'invoice', items, totals, tenders: common.tenders }
    case 'challan':
      return { ...common, documentType: 'challan', items, totals: null, tenders: [], amountPaise: null, meta: baseMeta.map((m) => m.label === 'Invoice no.' ? { label: 'Against invoice', value: m.value } : m) }
    case 'order': {
      return {
        ...common,
        documentType: 'order',
        documentNo: 'ORD-2026-0018',
        documentDate: '22-12-2026',
        items: [
          { lineNo: 1, name: 'Synthetic Paracetamol 500 mg', strength: '500 mg', packLabel: '10 tablets', hsn: null, batchNo: null, expiry: null, qty: 10, unitLabel: 'strip', freeQty: 0, ratePaise: 0, mrpPaise: 0, discountPaise: 0, taxRateBp: 0, taxPaise: 0, amountPaise: 0 },
          { lineNo: 2, name: 'Synthetic Amoxicillin 250 mg', strength: '250 mg', packLabel: '10 capsules', hsn: null, batchNo: null, expiry: null, qty: 5, unitLabel: 'strip', freeQty: 0, ratePaise: 0, mrpPaise: 0, discountPaise: 0, taxRateBp: 0, taxPaise: 0, amountPaise: 0 },
        ],
        totals: null,
        tenders: [],
        amountPaise: null,
        meta: [
          { label: 'Order no.', value: 'ORD-2026-0018' },
          { label: 'Order date', value: '22-12-2026' },
          { label: 'Fulfilment', value: 'Pickup' },
          { label: 'Status', value: 'Ready' },
        ],
        infoLines: ['Deposit received: ₹500.00 · Balance payable at billing', 'Requested via phone — synthetic sample'],
      }
    }
    case 'collection_statement':
      return {
        ...common,
        documentType: 'collection_statement',
        documentNo: 'STMT/SYN/0007',
        documentDate: '22-12-2026',
        items: [],
        totals: null,
        tenders: [],
        amountPaise: 7014,
        meta: [
          { label: 'Statement no.', value: 'STMT/SYN/0007' },
          { label: 'As on', value: '22-12-2026' },
          { label: 'Party', value: party.name },
        ],
        statement: {
          asOn: '22-12-2026',
          openingBalancePaise: 0,
          closingBalancePaise: 7014,
          outstandingPaise: 7014,
          totalDebitPaise: 12014,
          totalCreditPaise: 5000,
          rows: [
            { date: '18-12-2026', type: 'Invoice', docNo: 'SYN/2026-27/0031', description: 'Tax invoice (sample)', debitPaise: 5000, creditPaise: 0, balancePaise: 5000 },
            { date: '20-12-2026', type: 'Receipt', docNo: 'RCPT-0004', description: 'Payment received (UPI)', debitPaise: 0, creditPaise: 5000, balancePaise: 0 },
            { date: '22-12-2026', type: 'Invoice', docNo: 'SYN/2026-27/0042', description: 'Tax invoice (sample)', debitPaise: 7014, creditPaise: 0, balancePaise: 7014 },
          ],
        },
      }
  }
}
