import { describe, expect, it } from 'vitest'
import {
  ALLOWED_PAPERS,
  BUILTIN_TEMPLATES,
  DOCUMENT_REQUIRED_PERMISSIONS,
  DOCUMENT_TYPE_VALUES,
  PRINT_COLUMNS,
  PRINT_DOCUMENT_TYPES,
  PRINT_OPTIONS,
  PRINT_PAPERS,
  amountInWords,
  defaultOptions,
  paperSummary,
  printColumnDef,
} from '../../src/shared/print'

describe('SYS-12 print template contract', () => {
  it('defines the physical paper sizes in millimetres (58/80 mm rolls, A4, stockist 10×12 and 10×6)', () => {
    expect(PRINT_PAPERS.thermal_58).toMatchObject({ widthMm: 58, heightMm: null, kind: 'thermal' })
    expect(PRINT_PAPERS.thermal_80).toMatchObject({ widthMm: 80, heightMm: null, kind: 'thermal' })
    expect(PRINT_PAPERS.a4).toMatchObject({ widthMm: 210, heightMm: 297, kind: 'sheet' })
    // 10 × 12 in = 254 × 305 mm (1 in = 25.4 mm); 10 × 6 in = 254 × 152 mm.
    expect(PRINT_PAPERS.stockist_10x12).toMatchObject({ widthMm: 254, heightMm: 305, kind: 'sheet' })
    expect(PRINT_PAPERS.stockist_10x6).toMatchObject({ widthMm: 254, heightMm: 152, kind: 'sheet' })
    expect(paperSummary('stockist_10x12')).toBe('254 × 305 mm')
    expect(paperSummary('thermal_80')).toBe('80 mm roll')
  })

  it('documents every document type, with different RBAC for collection statements and invoices', () => {
    expect(PRINT_DOCUMENT_TYPES.map((d) => d.value)).toEqual(['receipt', 'invoice', 'challan', 'order', 'collection_statement'])
    expect(DOCUMENT_TYPE_VALUES).toHaveLength(5)
    expect(DOCUMENT_REQUIRED_PERMISSIONS.receipt).toContain('sale.reprint')
    expect(DOCUMENT_REQUIRED_PERMISSIONS.invoice).toContain('sale.reprint')
    expect(DOCUMENT_REQUIRED_PERMISSIONS.collection_statement).toContain('ledger.read')
    expect(DOCUMENT_REQUIRED_PERMISSIONS.challan).toEqual([])
    expect(DOCUMENT_REQUIRED_PERMISSIONS.order).toContain('customer.read')
  })

  it('built-in templates cover every document type and allowed paper, with valid columns/options and one default per type', () => {
    expect(BUILTIN_TEMPLATES.length).toBeGreaterThanOrEqual(12)
    for (const docType of DOCUMENT_TYPE_VALUES) {
      const papers = BUILTIN_TEMPLATES.filter((t) => t.documentType === docType).map((t) => t.paper).sort()
      expect(papers, `${docType} built-ins`).toEqual([...ALLOWED_PAPERS[docType]].sort())
      const defaults = BUILTIN_TEMPLATES.filter((t) => t.documentType === docType && t.isDefault)
      expect(defaults, `${docType} default`).toHaveLength(1)
    }
    const names = BUILTIN_TEMPLATES.map((t) => t.name)
    expect(new Set(names).size).toBe(names.length)
    expect(new Set(BUILTIN_TEMPLATES.map((t) => t.key)).size).toBe(BUILTIN_TEMPLATES.length)
    for (const t of BUILTIN_TEMPLATES) {
      const allowed = PRINT_COLUMNS[t.documentType].map((c) => c.key)
      for (const key of t.columns) expect(allowed, `${t.key}:${key}`).toContain(key)
      if (t.documentType !== 'receipt') expect(t.columns.length).toBeGreaterThan(0)
      for (const key of t.columns) expect(printColumnDef(t.documentType, key), `${t.key}:${key}`).toBeTruthy()
      expect(t.copies).toBeGreaterThanOrEqual(1)
      expect(t.copies).toBeLessThanOrEqual(5)
      expect(t.marginLeftMm + t.marginRightMm).toBeLessThanOrEqual(PRINT_PAPERS[t.paper].widthMm - 20)
      const optionKeys = PRINT_OPTIONS[t.documentType].map((o) => o.key)
      expect(optionKeys).toEqual(Object.keys(defaultOptions(t.documentType)))
    }
    // Stockist invoice 10×12 default = 2 copies (original + office copy); 10×6 invoice = 1 copy.
    expect(BUILTIN_TEMPLATES.find((t) => t.documentType === 'invoice' && t.paper === 'stockist_10x12')).toMatchObject({ copies: 2, isDefault: true })
    expect(BUILTIN_TEMPLATES.find((t) => t.documentType === 'invoice' && t.paper === 'stockist_10x6')).toMatchObject({ copies: 1 })
    // 10×6 invoice uses fewer columns than 10×12.
    expect(BUILTIN_TEMPLATES.find((t) => t.key === 'invoice-10x6')!.columns.length).toBeLessThan(BUILTIN_TEMPLATES.find((t) => t.key === 'invoice-10x12')!.columns.length)
  })

  it('configures only applicable columns and options per document type', () => {
    const invoiceCols = PRINT_COLUMNS.invoice.map((c) => c.key)
    expect(invoiceCols).toEqual(['sr', 'item', 'hsn', 'batch', 'expiry', 'qty', 'free', 'rate', 'mrp', 'discount', 'tax', 'amount'])
    expect(PRINT_COLUMNS.order.map((c) => c.key)).toEqual(['sr', 'item', 'qty', 'free'])
    expect(PRINT_COLUMNS.challan.map((c) => c.key)).toEqual(['sr', 'item', 'hsn', 'batch', 'expiry', 'qty', 'free', 'rate', 'mrp', 'discount', 'tax', 'amount'])
    expect(PRINT_COLUMNS.collection_statement.map((c) => c.key)).toEqual(['date', 'type', 'doc_no', 'description', 'debit', 'credit', 'balance'])
    expect(PRINT_COLUMNS.receipt).toEqual([])
    expect(PRINT_OPTIONS.receipt).toEqual([])
    expect(PRINT_OPTIONS.invoice.map((o) => o.key)).toEqual(['showPartyGstin', 'showTaxBreakup', 'showAmountInWords', 'showTenders', 'showSignature', 'showTerms'])
    expect(defaultOptions('invoice').showTaxBreakup).toBe(true)
    expect(defaultOptions('invoice').showTenders).toBe(true)
    expect(printColumnDef('invoice', 'amount')).toMatchObject({ align: 'right', label: 'Amount' })
    expect(printColumnDef('invoice', 'item')).toMatchObject({ align: 'left' })
    expect(printColumnDef('collection_statement', 'balance')).toMatchObject({ align: 'right' })
  })

  it('formats Indian-numbering amount in words for stockist invoices', () => {
    expect(amountInWords(0)).toBe('zero rupees only')
    expect(amountInWords(100)).toBe('one rupees only')
    expect(amountInWords(1)).toBe('zero rupees and one paise only')
    expect(amountInWords(12014)).toBe('one hundred twenty rupees and fourteen paise only')
    expect(amountInWords(100000)).toBe('one thousand rupees only')
    expect(amountInWords(12345678)).toBe('one lakh twenty-three thousand four hundred fifty-six rupees and seventy-eight paise only')
    expect(amountInWords(1000000000)).toBe('one crore rupees only')
    expect(amountInWords(99999999)).toBe('nine lakh ninety-nine thousand nine hundred ninety-nine rupees and ninety-nine paise only')
    expect(amountInWords(-150)).toBe('Minus one rupees and fifty paise only')
  })
})
