/**
 * SYS-12 (#82) print profile/template contract shared by the server renderer
 * and the Print & scanner UI.
 *
 * A "template" is the saved printer/paper/layout profile: paper size, copies,
 * margins, the ordered item columns and print options. Templates never change
 * the document they print — the document is always read from its immutable
 * snapshot (sale invoice, customer order, customer ledger) and the original
 * template snapshot is kept on every print attempt.
 */

export type PrintDocumentType = 'receipt' | 'invoice' | 'challan' | 'order' | 'collection_statement'
export type PrintPaper = 'thermal_58' | 'thermal_80' | 'a4' | 'stockist_10x12' | 'stockist_10x6'
export type PrintAttemptStatus = 'prepared' | 'attempted' | 'confirmed' | 'failed'
export type PrintAttemptAction = 'print' | 'reprint'

export interface PrintPaperSpec {
  key: PrintPaper
  label: string
  shortLabel: string
  /** Page width in millimetres (roll width for thermal receipts). */
  widthMm: number
  /** Page height in millimetres; null for a continuous thermal roll. */
  heightMm: number | null
  kind: 'thermal' | 'sheet'
  note: string
}

export const PRINT_PAPERS: Record<PrintPaper, PrintPaperSpec> = {
  thermal_58: {
    key: 'thermal_58',
    label: 'Thermal receipt 58 mm roll',
    shortLabel: '58 mm',
    widthMm: 58,
    heightMm: null,
    kind: 'thermal',
    note: 'Continuous 58 mm thermal roll; one receipt per page. Choose the receipt printer in the browser print dialog.',
  },
  thermal_80: {
    key: 'thermal_80',
    label: 'Thermal receipt 80 mm roll',
    shortLabel: '80 mm',
    widthMm: 80,
    heightMm: null,
    kind: 'thermal',
    note: 'Continuous 80 mm thermal roll; one receipt per page. Choose the receipt printer in the browser print dialog.',
  },
  a4: {
    key: 'a4',
    label: 'A4 sheet (210 × 297 mm) / PDF',
    shortLabel: 'A4',
    widthMm: 210,
    heightMm: 297,
    kind: 'sheet',
    note: 'A4 printer, or choose “Save as PDF” in the browser print dialog to keep a PDF copy. Local fonts only.',
  },
  stockist_10x12: {
    key: 'stockist_10x12',
    label: 'Stockist 10 × 12 in (254 × 305 mm)',
    shortLabel: '10 × 12 in',
    widthMm: 254,
    heightMm: 305,
    kind: 'sheet',
    note: 'Stockist invoice/challan/order/statement paper, 10 × 12 inch (254 × 305 mm). Match the printer driver paper size to this size.',
  },
  stockist_10x6: {
    key: 'stockist_10x6',
    label: 'Stockist 10 × 6 in (254 × 152 mm)',
    shortLabel: '10 × 6 in',
    widthMm: 254,
    heightMm: 152,
    kind: 'sheet',
    note: 'Stockist compact paper, 10 × 6 inch (254 × 152 mm). Fewer columns fit — check the physical-mm preview against the trial print.',
  },
}

export const PRINT_DOCUMENT_TYPES: Array<{
  value: PrintDocumentType
  label: string
  shortLabel: string
  description: string
  requirements: string[]
}> = [
  {
    value: 'receipt',
    label: 'Counter receipt (tax invoice)',
    shortLabel: 'Receipt',
    description: 'Original counter sale receipt from the immutable sale snapshot — thermal 58/80 mm or A4/PDF.',
    requirements: ['POS-07', 'SYS-12'],
  },
  {
    value: 'invoice',
    label: 'Stockist tax invoice',
    shortLabel: 'Tax invoice',
    description: 'Wholesale tax invoice from the immutable sale snapshot: item, batch, expiry, qty, free, PTR/rate, discount, tax, party, totals.',
    requirements: ['PUR-10', 'STK-01', 'SYS-12'],
  },
  {
    value: 'challan',
    label: 'Delivery challan (against invoice)',
    shortLabel: 'Delivery challan',
    description: 'Goods-movement copy of the original invoice: batch, expiry and quantities only (no amounts by default). Not a tax invoice and no second stock posting.',
    requirements: ['STK-02', 'SYS-12'],
  },
  {
    value: 'order',
    label: 'Sale order / customer order',
    shortLabel: 'Sale order',
    description: 'Customer order from the existing order view (items, paid/free quantities, pickup/delivery, status). Prices are confirmed at billing.',
    requirements: ['CRM-04', 'STK-02', 'SYS-12'],
  },
  {
    value: 'collection_statement',
    label: 'Party collection statement',
    shortLabel: 'Collection statement',
    description: 'Party ledger statement from the customer ledger: invoices (debit), receipts (credit), running balance and closing outstanding.',
    requirements: ['FIN-02', 'STK-02', 'SYS-12'],
  },
]

export const DOCUMENT_TYPE_VALUES: PrintDocumentType[] = PRINT_DOCUMENT_TYPES.map((d) => d.value)

/** Which paper sizes each document type may use. */
export const ALLOWED_PAPERS: Record<PrintDocumentType, PrintPaper[]> = {
  receipt: ['thermal_58', 'thermal_80', 'a4'],
  invoice: ['a4', 'stockist_10x12', 'stockist_10x6'],
  challan: ['a4', 'stockist_10x12', 'stockist_10x6'],
  order: ['a4', 'stockist_10x12', 'stockist_10x6'],
  collection_statement: ['a4', 'stockist_10x12', 'stockist_10x6'],
}

/** Extra permission a role needs (beyond print.use) to print a document type. */
export const DOCUMENT_REQUIRED_PERMISSIONS: Record<PrintDocumentType, string[]> = {
  receipt: ['sale.reprint'],
  invoice: ['sale.reprint'],
  challan: [],
  order: ['customer.read'],
  collection_statement: ['ledger.read'],
}

export interface PrintColumnDef {
  key: string
  label: string
  align: 'left' | 'right' | 'center'
  /** Shorter header used on compact 10 × 6 paper. */
  shortLabel?: string
  description?: string
}

const col = (key: string, label: string, align: PrintColumnDef['align'] = 'left', shortLabel?: string, description?: string): PrintColumnDef => ({
  key,
  label,
  align,
  ...(shortLabel ? { shortLabel } : {}),
  ...(description ? { description } : {}),
})

export const PRINT_COLUMNS: Record<PrintDocumentType, PrintColumnDef[]> = {
  receipt: [],
  invoice: [
    col('sr', '#', 'center', '#'),
    col('item', 'Item / pack', 'left', 'Item'),
    col('hsn', 'HSN', 'left', 'HSN'),
    col('batch', 'Batch', 'left', 'Batch'),
    col('expiry', 'Expiry', 'left', 'Exp'),
    col('qty', 'Qty', 'right', 'Qty'),
    col('free', 'Free', 'right', 'Free'),
    col('rate', 'Rate', 'right', 'Rate'),
    col('mrp', 'MRP', 'right', 'MRP'),
    col('discount', 'Disc.', 'right', 'Disc'),
    col('tax', 'GST', 'right', 'GST'),
    col('amount', 'Amount', 'right', 'Amount'),
  ],
  challan: [
    col('sr', '#', 'center', '#'),
    col('item', 'Item / pack', 'left', 'Item'),
    col('hsn', 'HSN', 'left', 'HSN'),
    col('batch', 'Batch', 'left', 'Batch'),
    col('expiry', 'Expiry', 'left', 'Exp'),
    col('qty', 'Qty', 'right', 'Qty'),
    col('free', 'Free', 'right', 'Free'),
    col('rate', 'Rate', 'right', 'Rate'),
    col('mrp', 'MRP', 'right', 'MRP'),
    col('discount', 'Disc.', 'right', 'Disc'),
    col('tax', 'GST', 'right', 'GST'),
    col('amount', 'Value', 'right', 'Value'),
  ],
  order: [
    col('sr', '#', 'center', '#'),
    col('item', 'Item / pack', 'left', 'Item'),
    col('qty', 'Qty', 'right', 'Qty'),
    col('free', 'Free', 'right', 'Free'),
  ],
  collection_statement: [
    col('date', 'Date', 'left', 'Date'),
    col('type', 'Type', 'left', 'Type'),
    col('doc_no', 'Doc no.', 'left', 'Doc'),
    col('description', 'Particulars', 'left', 'Particulars'),
    col('debit', 'Debit', 'right', 'Debit'),
    col('credit', 'Credit', 'right', 'Credit'),
    col('balance', 'Balance', 'right', 'Bal'),
  ],
}

export function printColumnDef(documentType: PrintDocumentType, key: string): PrintColumnDef | undefined {
  return PRINT_COLUMNS[documentType].find((c) => c.key === key)
}

export interface PrintOptionDef {
  key: string
  label: string
  description: string
  default: boolean
}

export const PRINT_OPTIONS: Record<PrintDocumentType, PrintOptionDef[]> = {
  receipt: [],
  invoice: [
    { key: 'showPartyGstin', label: 'Party GSTIN / address', description: 'Print the buyer GSTIN, address and state code on the invoice.', default: true },
    { key: 'showTaxBreakup', label: 'CGST / SGST / IGST breakup', description: 'Show the tax-rate breakup and the taxable/tax totals.', default: true },
    { key: 'showAmountInWords', label: 'Amount in words', description: 'Print the grand total in words (Indian numbering).', default: true },
    { key: 'showTenders', label: 'Payments / balance', description: 'Show cash/UPI/card/credit tenders, paid amount and balance due.', default: true },
    { key: 'showSignature', label: 'Signature line', description: 'Print “For <shop> — Authorised signatory” and the receiver check line.', default: true },
    { key: 'showTerms', label: 'Terms / declaration', description: 'Print the short goods-and-tax declaration and the stockist note.', default: true },
  ],
  challan: [
    { key: 'showPartyGstin', label: 'Party GSTIN / address', description: 'Print the buyer GSTIN, address and state code on the challan.', default: true },
    { key: 'showSignature', label: 'Signature line', description: 'Print dispatcher and receiver check lines.', default: true },
    { key: 'showTerms', label: 'Challan note', description: 'Print the “not a tax invoice / goods movement only” note.', default: true },
  ],
  order: [
    { key: 'showSignature', label: 'Signature line', description: 'Print the customer acknowledgement line.', default: true },
    { key: 'showTerms', label: 'Order note', description: 'Print “prices confirmed at billing / not a tax invoice”.', default: true },
  ],
  collection_statement: [
    { key: 'showPartyGstin', label: 'Party GSTIN / address', description: 'Print the party GSTIN, address and phone.', default: true },
    { key: 'showSignature', label: 'Signature line', description: 'Print the “For <shop> — Authorised signatory” line.', default: true },
    { key: 'showTerms', label: 'Statement note', description: 'Print the ledger explanation and payment request note.', default: true },
  ],
}

export function defaultOptions(documentType: PrintDocumentType): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  for (const option of PRINT_OPTIONS[documentType]) out[option.key] = option.default
  return out
}

export interface BuiltinTemplateDef {
  key: string
  name: string
  documentType: PrintDocumentType
  paper: PrintPaper
  copies: number
  marginTopMm: number
  marginRightMm: number
  marginBottomMm: number
  marginLeftMm: number
  columns: string[]
  isDefault?: boolean
}

export const BUILTIN_TEMPLATES: BuiltinTemplateDef[] = [
  {
    key: 'receipt-58',
    name: 'Thermal receipt 58 mm',
    documentType: 'receipt',
    paper: 'thermal_58',
    copies: 1,
    marginTopMm: 2,
    marginRightMm: 2,
    marginBottomMm: 2,
    marginLeftMm: 2,
    columns: [],
  },
  {
    key: 'receipt-80',
    name: 'Thermal receipt 80 mm',
    documentType: 'receipt',
    paper: 'thermal_80',
    copies: 1,
    marginTopMm: 3,
    marginRightMm: 3,
    marginBottomMm: 3,
    marginLeftMm: 3,
    columns: [],
    isDefault: true,
  },
  {
    key: 'receipt-a4',
    name: 'Counter receipt A4 / PDF',
    documentType: 'receipt',
    paper: 'a4',
    copies: 1,
    marginTopMm: 10,
    marginRightMm: 10,
    marginBottomMm: 10,
    marginLeftMm: 10,
    columns: [],
  },
  {
    key: 'invoice-10x12',
    name: 'Stockist tax invoice 10 × 12 in',
    documentType: 'invoice',
    paper: 'stockist_10x12',
    copies: 2,
    marginTopMm: 6,
    marginRightMm: 6,
    marginBottomMm: 6,
    marginLeftMm: 6,
    columns: ['sr', 'item', 'batch', 'expiry', 'qty', 'free', 'rate', 'discount', 'tax', 'amount'],
    isDefault: true,
  },
  {
    key: 'invoice-10x6',
    name: 'Stockist tax invoice 10 × 6 in',
    documentType: 'invoice',
    paper: 'stockist_10x6',
    copies: 1,
    marginTopMm: 4,
    marginRightMm: 4,
    marginBottomMm: 4,
    marginLeftMm: 4,
    columns: ['sr', 'item', 'batch', 'expiry', 'qty', 'rate', 'amount'],
  },
  {
    key: 'invoice-a4',
    name: 'Tax invoice A4 / PDF',
    documentType: 'invoice',
    paper: 'a4',
    copies: 1,
    marginTopMm: 10,
    marginRightMm: 10,
    marginBottomMm: 10,
    marginLeftMm: 10,
    columns: ['sr', 'item', 'hsn', 'batch', 'expiry', 'qty', 'free', 'rate', 'mrp', 'discount', 'tax', 'amount'],
  },
  {
    key: 'challan-10x12',
    name: 'Stockist delivery challan 10 × 12 in',
    documentType: 'challan',
    paper: 'stockist_10x12',
    copies: 1,
    marginTopMm: 6,
    marginRightMm: 6,
    marginBottomMm: 6,
    marginLeftMm: 6,
    columns: ['sr', 'item', 'batch', 'expiry', 'qty', 'free'],
    isDefault: true,
  },
  {
    key: 'challan-10x6',
    name: 'Stockist delivery challan 10 × 6 in',
    documentType: 'challan',
    paper: 'stockist_10x6',
    copies: 1,
    marginTopMm: 4,
    marginRightMm: 4,
    marginBottomMm: 4,
    marginLeftMm: 4,
    columns: ['sr', 'item', 'batch', 'expiry', 'qty', 'free'],
  },
  {
    key: 'challan-a4',
    name: 'Delivery challan A4 / PDF',
    documentType: 'challan',
    paper: 'a4',
    copies: 1,
    marginTopMm: 10,
    marginRightMm: 10,
    marginBottomMm: 10,
    marginLeftMm: 10,
    columns: ['sr', 'item', 'hsn', 'batch', 'expiry', 'qty', 'free'],
  },
  {
    key: 'order-10x12',
    name: 'Sale order 10 × 12 in',
    documentType: 'order',
    paper: 'stockist_10x12',
    copies: 1,
    marginTopMm: 6,
    marginRightMm: 6,
    marginBottomMm: 6,
    marginLeftMm: 6,
    columns: ['sr', 'item', 'qty', 'free'],
    isDefault: true,
  },
  {
    key: 'order-10x6',
    name: 'Sale order 10 × 6 in',
    documentType: 'order',
    paper: 'stockist_10x6',
    copies: 1,
    marginTopMm: 4,
    marginRightMm: 4,
    marginBottomMm: 4,
    marginLeftMm: 4,
    columns: ['sr', 'item', 'qty', 'free'],
  },
  {
    key: 'order-a4',
    name: 'Sale order A4 / PDF',
    documentType: 'order',
    paper: 'a4',
    copies: 1,
    marginTopMm: 10,
    marginRightMm: 10,
    marginBottomMm: 10,
    marginLeftMm: 10,
    columns: ['sr', 'item', 'qty', 'free'],
  },
  {
    key: 'statement-10x12',
    name: 'Collection statement 10 × 12 in',
    documentType: 'collection_statement',
    paper: 'stockist_10x12',
    copies: 1,
    marginTopMm: 6,
    marginRightMm: 6,
    marginBottomMm: 6,
    marginLeftMm: 6,
    columns: ['date', 'type', 'doc_no', 'description', 'debit', 'credit', 'balance'],
    isDefault: true,
  },
  {
    key: 'statement-a4',
    name: 'Collection statement A4 / PDF',
    documentType: 'collection_statement',
    paper: 'a4',
    copies: 1,
    marginTopMm: 10,
    marginRightMm: 10,
    marginBottomMm: 10,
    marginLeftMm: 10,
    columns: ['date', 'type', 'doc_no', 'description', 'debit', 'credit', 'balance'],
  },
  {
    key: 'statement-10x6',
    name: 'Collection statement 10 × 6 in',
    documentType: 'collection_statement',
    paper: 'stockist_10x6',
    copies: 1,
    marginTopMm: 4,
    marginRightMm: 4,
    marginBottomMm: 4,
    marginLeftMm: 4,
    columns: ['date', 'type', 'doc_no', 'debit', 'credit', 'balance'],
  },
]

/** Human labels for the two paper families used by the preview ruler. */
export function paperSummary(paper: PrintPaper): string {
  const spec = PRINT_PAPERS[paper]
  return spec.heightMm === null ? `${spec.widthMm} mm roll` : `${spec.widthMm} × ${spec.heightMm} mm`
}

/**
 * Statement preview/print note for the browser boundary. The browser cannot
 * observe whether paper actually came out, whether the user cancelled, or
 * whether the printer reported paper-out: only the dialog call and the
 * staff confirmation are recorded.
 */
export const PRINT_BROWSER_LIMIT_NOTE =
  'The browser can only tell us that the print dialog was opened. It cannot see whether paper came out, whether the dialog was cancelled, or a paper-out / offline-driver error — staff confirm or mark the attempt failed in history. Printing never changes the invoice, stock or ledger; reprinting the original is always safe.'

export const PRINT_STATUS_LABELS: Record<PrintAttemptStatus, string> = {
  prepared: 'Prepared',
  attempted: 'Dialog opened — confirm',
  confirmed: 'Confirmed printed',
  failed: 'Failed / paper out',
}

/** Short template snapshot stored on each attempt (original layout survives later edits). */
export interface PrintTemplateSnapshot {
  id: string | null
  name: string
  documentType: PrintDocumentType
  paper: PrintPaper
  printerName: string | null
  copies: number
  marginTopMm: number
  marginRightMm: number
  marginBottomMm: number
  marginLeftMm: number
  columns: string[]
  options: Record<string, boolean>
  isBuiltin: boolean
  notes: string | null
}

/** Convert paise to Indian-format words (used on stockist invoices). */
export function amountInWords(paise: number): string {
  const negative = paise < 0
  const total = Math.abs(Math.round(paise))
  const rupees = Math.floor(total / 100)
  const paisePart = total % 100
  const words = indianWords(rupees)
  const suffix = paisePart > 0 ? ` and ${indianWords(paisePart)} paise` : ''
  return `${negative ? 'Minus ' : ''}${words} rupees${suffix} only`
}

const ONES = ['', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen']
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety']

function twoDigits(n: number): string {
  if (n < 20) return ONES[n] ?? ''
  const t = Math.floor(n / 10)
  const o = n % 10
  return `${TENS[t]}${o ? `-${ONES[o]}` : ''}`
}

function indianWords(n: number): string {
  if (n === 0) return 'zero'
  const parts: string[] = []
  const crore = Math.floor(n / 10000000)
  const lakh = Math.floor((n % 10000000) / 100000)
  const thousand = Math.floor((n % 100000) / 1000)
  const hundred = Math.floor((n % 1000) / 100)
  const rest = n % 100
  if (crore) parts.push(`${indianWords(crore)} crore`)
  if (lakh) parts.push(`${twoDigits(lakh)} lakh`)
  if (thousand) parts.push(`${twoDigits(thousand)} thousand`)
  if (hundred) parts.push(`${ONES[hundred]} hundred`)
  if (rest) parts.push(twoDigits(rest))
  return parts.join(' ').replace(/\s+/g, ' ').trim()
}
