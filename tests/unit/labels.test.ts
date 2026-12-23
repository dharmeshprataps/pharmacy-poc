import { describe, expect, it } from 'vitest'
import {
  A4_PAGE,
  CODE39_ALPHABET,
  LABEL_TEMPLATES,
  MAX_LABEL_COPIES,
  MAX_LABEL_ITEMS,
  MAX_TOTAL_LABELS,
  computeSheetLayout,
  encodeCode39,
  escapeHtml,
  findLabelTemplate,
  formatLabelMoney,
  labelExpiryText,
  lotCanonicalLabelCode,
  parseCanonicalLabelCode,
  parseLabelCode,
  parseShortLabelCode,
  renderCode39Svg,
  skuCanonicalLabelCode,
} from '../../src/shared/labels'

describe('INV-07 label templates and internal code contract (unit)', () => {
  it('defines distinct SKU and lot templates with valid physical sizes and symbologies', () => {
    expect(LABEL_TEMPLATES).toHaveLength(4)
    const ids = LABEL_TEMPLATES.map((template) => template.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(LABEL_TEMPLATES.filter((t) => t.kind === 'sku').map((t) => t.symbology).sort()).toEqual(['code39', 'qr'])
    expect(LABEL_TEMPLATES.filter((t) => t.kind === 'lot').map((t) => t.symbology).sort()).toEqual(['code39', 'qr'])
    for (const template of LABEL_TEMPLATES) {
      expect(findLabelTemplate(template.id)?.kind).toBe(template.kind)
      expect(template.widthMm).toBeGreaterThanOrEqual(40)
      expect(template.heightMm).toBeGreaterThanOrEqual(20)
      expect(template.widthMm).toBeGreaterThan(template.heightMm)
      expect(template.name.length).toBeGreaterThan(5)
      expect(template.description.length).toBeGreaterThan(10)
    }
    expect(findLabelTemplate('missing')).toBeUndefined()
    expect(MAX_LABEL_ITEMS).toBeGreaterThanOrEqual(10)
    expect(MAX_LABEL_COPIES).toBeGreaterThanOrEqual(10)
    expect(MAX_TOTAL_LABELS).toBeGreaterThanOrEqual(MAX_LABEL_ITEMS)
  })

  it('builds and parses canonical QR label codes for the exact canonical product/lot id', () => {
    const productId = '11111111-2222-4333-8444-555555555555'
    const lotId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
    const skuCode = skuCanonicalLabelCode(productId)
    const lotCode = lotCanonicalLabelCode(lotId)
    expect(skuCode).toBe(`pharmapoc://label/v1/sku/${productId}`)
    expect(lotCode).toBe(`pharmapoc://label/v1/lot/${lotId}`)
    expect(parseCanonicalLabelCode(skuCode)).toEqual({ kind: 'sku', productId })
    expect(parseCanonicalLabelCode(lotCode)).toEqual({ kind: 'lot', lotId })
    // Surrounding whitespace is tolerated; arbitrary URLs / other namespaces / wrong kinds are not.
    expect(parseCanonicalLabelCode(`  ${lotCode}  `)).toEqual({ kind: 'lot', lotId })
    for (const bad of [
      '',
      'https://example.test/label/v1/sku/abc',
      'pharmapoc://label/v1/product/abc',
      'pharmapoc://label/v1/lot/',
      'pharmapoc://label/v1/lot/abc/extra',
      'pharmapoc://label/v2/lot/abc',
      'pharmapoc://label/v1/lot/abc?batch=LAB-A',
      '8901234567890',
    ]) {
      expect(parseCanonicalLabelCode(bad), bad).toBeNull()
    }
  })

  it('parses internal Code 39 tokens (PSKU-/PLOT- + 12 hex) and never manufacturer barcodes', () => {
    expect(parseShortLabelCode('PSKU-ABCDEF123456')).toEqual({ kind: 'sku', token: 'ABCDEF123456' })
    expect(parseShortLabelCode('PLOT-0123456789ab')).toEqual({ kind: 'lot', token: '0123456789AB' })
    expect(parseShortLabelCode('  plot-0123456789AB  ')).toEqual({ kind: 'lot', token: '0123456789AB' })
    for (const bad of ['PSKU-ABC', 'PLOT-0123456789ABCD', 'XSku-0123456789AB', 'PSKU_0123456789AB', '8901234567890', '', 'pharmapoc://label/v1/lot/abc']) {
      expect(parseShortLabelCode(bad), bad).toBeNull()
    }
    expect(parseLabelCode('PSKU-ABCDEF123456')).toEqual({ kind: 'sku', token: 'ABCDEF123456' })
    expect(parseLabelCode(lotCanonicalLabelCode('lot-1'))).toEqual({ kind: 'lot', lotId: 'lot-1' })
    // An arbitrary/manufacturer barcode is not an internal label format.
    expect(parseLabelCode('8901234567890123')).toBeNull()
  })

  it('computes sheet layout: single label per page vs non-overlapping A4 grid', () => {
    const skuQr = findLabelTemplate('sku-qr-50x25')!
    const lotBarcode = findLabelTemplate('lot-code39-100x50')!
    const single = computeSheetLayout(skuQr, 'single', 3)
    expect(single).toMatchObject({ columns: 1, rows: 1, labelsPerPage: 1, labelCount: 3, pageCount: 3, pageWidthMm: 50, pageHeightMm: 25 })
    // A4 210×297 with 6 mm margins + 2 mm gap → usable 198×285.
    const a4 = computeSheetLayout(skuQr, 'a4', 31)
    expect(a4).toMatchObject({ sheet: 'a4', columns: 3, rows: 10, labelsPerPage: 30, pageCount: 2, pageWidthMm: A4_PAGE.widthMm, pageHeightMm: A4_PAGE.heightMm })
    expect(a4.columns * skuQr.widthMm + (a4.columns - 1) * A4_PAGE.gapMm).toBeLessThanOrEqual(A4_PAGE.widthMm - A4_PAGE.marginMm * 2)
    expect(a4.rows * skuQr.heightMm + (a4.rows - 1) * A4_PAGE.gapMm).toBeLessThanOrEqual(A4_PAGE.heightMm - A4_PAGE.marginMm * 2)
    const wide = computeSheetLayout(lotBarcode, 'a4', 6)
    expect(wide).toMatchObject({ columns: 1, rows: 5, labelsPerPage: 5, pageCount: 2 })
    expect(computeSheetLayout(skuQr, 'a4', 0)).toMatchObject({ pageCount: 0, labelCount: 0 })
  })

  it('encodes Code 39 locally with start/stop guards, 3-wide patterns and inline SVG bars', () => {
    const payload = 'PLOT-0123456789AB'
    const encoded = encodeCode39(payload)
    expect(encoded.guarded).toBe(`*${payload}*`)
    // 5 bars per character (start, payload, stop) and no external dependency.
    expect(encoded.bars).toHaveLength((payload.length + 2) * 5)
    expect(encoded.totalModules).toBeGreaterThan(payload.length * 13)
    // Each pattern is 9 alternating elements with exactly 3 wide elements.
    expect(CODE39_ALPHABET.length).toBe(44)
    expect(new Set(CODE39_ALPHABET).size).toBe(44)
    const widths = encoded.bars.map((bar) => bar.width)
    expect(widths.every((width) => width === 1 || width === 3)).toBe(true)
    expect(widths.some((width) => width === 3)).toBe(true)
    // Start and stop guards render as bars too.
    const svg = renderCode39Svg('PSKU-ABCDEF123456', { heightMm: 11.5 })
    expect(svg).toContain('<svg')
    expect(svg).toContain('class="label-barcode"')
    expect(svg).toContain('aria-label="Code 39 barcode *PSKU-ABCDEF123456*"')
    expect((svg.match(/<rect /g) ?? []).length).toBe(encoded.bars.length * 0 + encodeCode39('PSKU-ABCDEF123456').bars.length)
    // Only the Code 39 character set is accepted (internal tokens are A-Z, 0-9, -).
    expect(encodeCode39('abc-123').text).toBe('ABC-123')
    expect(() => encodeCode39('PSKU_Bad')).toThrow(/Code 39 cannot encode/)
    expect(() => encodeCode39('')).toThrow(/cannot be empty/)
    expect(() => encodeCode39('*')).toThrow(/must not contain/)
  })

  it('formats label money/expiry and escapes untrusted text in HTML attributes', () => {
    expect(formatLabelMoney(8000)).toBe('₹80.00')
    expect(formatLabelMoney(12345)).toBe('₹123.45')
    expect(formatLabelMoney(0)).toBe('₹0.00')
    expect(labelExpiryText('2027-03-31', 'day')).toBe('2027-03-31')
    expect(labelExpiryText('2027-02-28', 'month')).toBe('2027-02')
    expect(labelExpiryText('')).toBe('—')
    expect(escapeHtml(`<script>"x"&'y'</script>`)).toBe('&lt;script&gt;&quot;x&quot;&amp;&#39;y&#39;&lt;/script&gt;')
  })
})
