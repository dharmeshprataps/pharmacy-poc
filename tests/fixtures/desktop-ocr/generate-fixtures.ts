#!/usr/bin/env tsx
/**
 * Generates the synthetic PUR-08 desktop-extraction fixtures:
 *
 *   synthetic-a-text.pdf          text-layer PDF (positioned PDF text ops)
 *   synthetic-a-scanned.pdf       scanned PDF: image XObject only (FlateDecode gray)
 *   synthetic-a.png               clean bitmap invoice page
 *   synthetic-a.jpg               same page as JPEG (quality 100)
 *   synthetic-a-low-ink.png       faded ink (gray 150) → low-confidence flags
 *   synthetic-a-faded.png         two cells too faint to read → missing-field exceptions
 *   unrecognized.png              non-invoice text page → layout review exception
 *   blank.png                     empty page → OCR_NO_TEXT exception
 *
 * All synthetic (fictional supplier "DEMO DISTRIBUTORS", products/batches from
 * the demo seed). Run: npx tsx tests/fixtures/desktop-ocr/generate-fixtures.ts
 * Generated files are committed; tests do not require Playwright or a scanner.
 */
import { createHash } from 'node:crypto'
import { writeFileSync, mkdirSync, statSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'
import { PNG } from 'pngjs'
import jpeg from 'jpeg-js'
import { BITMAP_SCALE, PAGE_HEIGHT, PAGE_WIDTH, grayToRgba, measureBlockWidth, renderBlocksToGray, type RenderBlock } from './render'

const here = dirname(fileURLToPath(import.meta.url))
mkdirSync(here, { recursive: true })

const COL = { product: 130, batch: 320, expiry: 470, qty: 580, free: 660, ptr: 750, mrp: 850, tax: 950, total: 1070 } as const
const HEADER_Y = 230
const ROW_YS = [270, 304]
const TOTAL_Y = 356

const INVOICE = {
  supplier: 'DEMO DISTRIBUTORS',
  invoiceNo: 'DSK/2026/0007',
  invoiceDate: '22/12/2026',
  rows: [
    { product: 'DEMO PARA 500', batch: 'DSK-A', expiry: '02/2027', qty: '10', free: '2', ptr: '60.00', mrp: '80.00', tax: '12', total: '672.00' },
    { product: 'DEMO VITAMIN C', batch: 'DSK-B', expiry: '10/2027', qty: '5', free: '0', ptr: '35.00', mrp: '42.00', tax: '12', total: '196.00' },
  ],
  grandTotal: '868.00',
}

type CellKey = 'product' | 'batch' | 'expiry' | 'qty' | 'free' | 'ptr' | 'mrp' | 'tax' | 'total'

function invoiceBlocks(options: { inkFor?: (row: number, key: CellKey) => number | undefined } = {}): RenderBlock[] {
  const blocks: RenderBlock[] = [
    { text: 'TAX INVOICE', leftX: 40, y: 40 },
    { text: `SUPPLIER: ${INVOICE.supplier}`, leftX: 40, y: 80 },
    { text: `INVOICE NO: ${INVOICE.invoiceNo}`, leftX: 40, y: 110 },
    { text: `INVOICE DATE: ${INVOICE.invoiceDate}`, leftX: 40, y: 140 },
    { text: 'PRODUCT', centerX: COL.product, y: HEADER_Y },
    { text: 'BATCH', centerX: COL.batch, y: HEADER_Y },
    { text: 'EXPIRY', centerX: COL.expiry, y: HEADER_Y },
    { text: 'QTY', centerX: COL.qty, y: HEADER_Y },
    { text: 'FREE', centerX: COL.free, y: HEADER_Y },
    { text: 'PTR', centerX: COL.ptr, y: HEADER_Y },
    { text: 'MRP', centerX: COL.mrp, y: HEADER_Y },
    { text: 'TAX%', centerX: COL.tax, y: HEADER_Y },
    { text: 'TOTAL', centerX: COL.total, y: HEADER_Y },
  ]
  INVOICE.rows.forEach((row, rowIndex) => {
    const keys: CellKey[] = ['product', 'batch', 'expiry', 'qty', 'free', 'ptr', 'mrp', 'tax', 'total']
    for (const key of keys) {
      const ink = options.inkFor?.(rowIndex, key)
      blocks.push({ text: String(row[key]), centerX: COL[key], y: ROW_YS[rowIndex], ...(ink !== undefined ? { ink } : {}) })
    }
  })
  blocks.push({ text: 'GRAND TOTAL', centerX: COL.product, y: TOTAL_Y })
  blocks.push({ text: INVOICE.grandTotal, centerX: COL.total, y: TOTAL_Y })
  return blocks
}

function writePng(name: string, gray: Uint8Array, width = PAGE_WIDTH, height = PAGE_HEIGHT): void {
  const png = new PNG({ width, height })
  png.data = Buffer.from(grayToRgba(gray, width, height))
  writeFileSync(join(here, name), PNG.sync.write(png))
}

function writeJpg(name: string, gray: Uint8Array, width = PAGE_WIDTH, height = PAGE_HEIGHT): void {
  const image = jpeg.encode({ data: Buffer.from(grayToRgba(gray, width, height)), width, height }, 100)
  writeFileSync(join(here, name), Buffer.from(image.data))
}

// --- minimal PDF writer ----------------------------------------------------
function pdfEscape(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')
}

interface PdfObjectSpec {
  id: number
  dict: string
  stream?: Buffer
}

function buildPdf(objects: PdfObjectSpec[]): Buffer {
  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'latin1')]
  let offset = parts[0].length
  const offsets: number[] = []
  const maxId = Math.max(...objects.map((o) => o.id))
  for (let id = 1; id <= maxId; id++) {
    const obj = objects.find((o) => o.id === id)
    if (!obj) {
      offsets[id] = offset
      const stub = Buffer.from(`${id} 0 obj\n<< >>\nendobj\n`, 'latin1')
      parts.push(stub)
      offset += stub.length
      continue
    }
    offsets[id] = offset
    if (obj.stream) {
      const head = Buffer.from(`${obj.id} 0 obj\n<< ${obj.dict} /Length ${obj.stream.length} >>\nstream\n`, 'latin1')
      const tail = Buffer.from('\nendstream\nendobj\n', 'latin1')
      parts.push(head, obj.stream, tail)
      offset += head.length + obj.stream.length + tail.length
    } else {
      const body = Buffer.from(`${obj.id} 0 obj\n${obj.dict}\nendobj\n`, 'latin1')
      parts.push(body)
      offset += body.length
    }
  }
  const xrefOffset = offset
  let xref = `xref\n0 ${maxId + 1}\n0000000000 65535 f \n`
  for (let id = 1; id <= maxId; id++) xref += `${String(offsets[id] ?? 0).padStart(10, '0')} 00000 n \n`
  xref += `trailer\n<< /Size ${maxId + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  parts.push(Buffer.from(xref, 'latin1'))
  return Buffer.concat(parts)
}

/** Text-layer PDF: one positioned `Tj` block per text run. */
function buildTextPdf(blocks: RenderBlock[]): Buffer {
  const fontSize = 11
  const ops: string[] = []
  for (const block of blocks) {
    const totalWidth = measureBlockWidth(block.text) * (fontSize / (5 * BITMAP_SCALE + 2 * BITMAP_SCALE)) // approximate PDF text width
    // The extractor estimates width as length*fontSize*0.56; place the x so the
    // estimated bbox centre matches the intended column centre.
    const width = block.text.length * fontSize * 0.56
    const x = block.centerX !== undefined ? block.centerX - width / 2 : (block.leftX ?? 40)
    const yBaseline = PAGE_HEIGHT - block.y - fontSize * 0.8
    ops.push(`BT /F1 ${fontSize} Tf 1 0 0 1 ${x.toFixed(2)} ${yBaseline.toFixed(2)} Tm (${pdfEscape(block.text)}) Tj ET`)
    void totalWidth
  }
  const content = ops.join('\n') + '\n'
  return buildPdf([
    { id: 1, dict: '<< /Type /Catalog /Pages 2 0 R >>' },
    { id: 2, dict: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { id: 3, dict: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>` },
    { id: 4, dict: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>' },
    { id: 5, dict: '', stream: Buffer.from(content, 'latin1') },
  ])
}

/** Scanned PDF: one embedded DeviceGray image XObject (no text layer). */
function buildScannedPdf(gray: Uint8Array): Buffer {
  const content = `q\n${PAGE_WIDTH} 0 0 ${PAGE_HEIGHT} 0 0 cm\n/Im0 Do\nQ\n`
  return buildPdf([
    { id: 1, dict: '<< /Type /Catalog /Pages 2 0 R >>' },
    { id: 2, dict: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { id: 3, dict: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>` },
    { id: 4, dict: `/Type /XObject /Subtype /Image /Width ${PAGE_WIDTH} /Height ${PAGE_HEIGHT} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode`, stream: deflateSync(Buffer.from(gray)) },
    { id: 5, dict: '', stream: Buffer.from(content, 'latin1') },
  ])
}

// --- write fixtures --------------------------------------------------------
const cleanGray = renderBlocksToGray(invoiceBlocks())
writeFileSync(join(here, 'synthetic-a-text.pdf'), buildTextPdf(invoiceBlocks()))
writeFileSync(join(here, 'synthetic-a-scanned.pdf'), buildScannedPdf(cleanGray))
writePng('synthetic-a.png', cleanGray)
writeJpg('synthetic-a.jpg', cleanGray)

// Low ink: all glyphs are gray 150 → recognised but low confidence.
const lowInkGray = renderBlocksToGray(invoiceBlocks(), { defaultInk: 150 })
writePng('synthetic-a-low-ink.png', lowInkGray)

// Faded: row 1 expiry + PTR cells are too faint (ink 232 > OCR threshold 190)
// so they are absent from the bitmap → missing-field review exceptions.
const fadedGray = renderBlocksToGray(
  invoiceBlocks({
    inkFor: (row, key) => (row === 0 && (key === 'expiry' || key === 'ptr') ? 232 : undefined),
  }),
)
writePng('synthetic-a-faded.png', fadedGray)

// Unrecognised layout (text, but not a supplier table header).
const unrecognizedGray = renderBlocksToGray([
  { text: 'ACME STATIONERY', leftX: 60, y: 80 },
  { text: 'DELIVERY CHALLAN', leftX: 60, y: 140 },
  { text: 'TOTAL: 100.00', leftX: 60, y: 200 },
])
writePng('unrecognized.png', unrecognizedGray)

// Blank page: nothing recognisable.
writePng('blank.png', new Uint8Array(PAGE_WIDTH * PAGE_HEIGHT).fill(255))

const manifest = {
  generatedBy: 'tests/fixtures/desktop-ocr/generate-fixtures.ts',
  synthetic: true,
  note: 'Fictional supplier/products; rendered with the bundled 5×7 bitmap glyph set. Not real scanner output.',
  page: { width: PAGE_WIDTH, height: PAGE_HEIGHT },
  invoice: INVOICE,
  files: ['synthetic-a-text.pdf', 'synthetic-a-scanned.pdf', 'synthetic-a.png', 'synthetic-a.jpg', 'synthetic-a-low-ink.png', 'synthetic-a-faded.png', 'unrecognized.png', 'blank.png'].map((file) => ({
    file,
    bytes: statSync(join(here, file)).size,
    sha256: createHash('sha256').update(readFileSync(join(here, file))).digest('hex'),
  })),
}
writeFileSync(join(here, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
console.log('Wrote desktop-ocr fixtures:')
for (const f of manifest.files) console.log(`  ${f.file} (${f.bytes} bytes)`)
