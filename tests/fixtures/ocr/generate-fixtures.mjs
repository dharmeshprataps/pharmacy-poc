#!/usr/bin/env node
/**
 * Generates the synthetic OCR scan fixtures used by tests/integration/ocr.test.ts.
 *
 * These are SYNTHETIC supplier bills (fictional suppliers/products, 1x1 PNG
 * placeholder image bytes). Block bboxes are PIXEL coordinates: origin top-left,
 * x/y in page pixels with page width=1000 and height=1700. Each table cell is a
 * separate positioned block so the host header-row / y-row clustering and
 * x-column assignment can reconstruct the supplier table.
 *
 * Run: node tests/fixtures/ocr/generate-fixtures.mjs
 * The generated JSON files are committed so tests do not need this script.
 */
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
// Valid 1x1 transparent PNG; stands in for the stored page image in synthetic fixtures.
const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const IMAGE_SHA256 = createHash('sha256').update(Buffer.from(TINY_PNG_BASE64, 'base64')).digest('hex')

const PAGE_WIDTH = 1000
const PAGE_HEIGHT = 900
const HEADER_Y = 230
const ROW_H = 18
const ROW_STEP = 30

function block(text, x, y, w, h = 18, confidence = 0.96) {
  return { text: String(text), bbox: { x: Math.round(x), y: Math.round(y), w: Math.round(w), h }, confidence }
}

function tablePayload({ scanId, supplier, title, invoiceNo, invoiceDate, totalLabel, totalValue, columns, rows, capturedAt }) {
  const blocks = []
  blocks.push(block(title, 40, 36, Math.max(220, title.length * 8), 24, 0.99))
  blocks.push(block(`Supplier: ${supplier}`, 40, 68, Math.max(180, (`Supplier: ${supplier}`).length * 7), 18))
  blocks.push(block(`Invoice No: ${invoiceNo}`, 40, 94, Math.max(160, (`Invoice No: ${invoiceNo}`).length * 7), 18))
  blocks.push(block(`Invoice Date: ${invoiceDate}`, 40, 118, Math.max(170, (`Invoice Date: ${invoiceDate}`).length * 7), 18))
  blocks.push(block('GSTIN: 27AAACD1234E1Z5', 40, 142, 180, 18))
  blocks.push(block('Place of Supply: Maharashtra (27)', 40, 166, 240, 18))

  for (const col of columns) {
    blocks.push(block(col.label, col.x, HEADER_Y, Math.max(40, col.w), ROW_H, 0.97))
  }
  rows.forEach((row, rowIndex) => {
    const y = HEADER_Y + 36 + rowIndex * ROW_STEP
    for (const col of columns) {
      const value = row[col.key]
      if (value === undefined || value === null || value === '') continue
      const text = String(value)
      if (col.align === 'left') {
        blocks.push(block(text, col.x, y, Math.max(col.w, Math.ceil(text.length * 7.2)), ROW_H))
      } else {
        const w = Math.max(40, Math.ceil(text.length * 7.2))
        const cx = col.x + col.w / 2
        blocks.push(block(text, cx - w / 2, y, w, ROW_H))
      }
    }
  })
  const totalY = HEADER_Y + 36 + rows.length * ROW_STEP + 14
  blocks.push(block(totalLabel, 40, totalY, Math.max(100, totalLabel.length * 7.2), ROW_H, 0.98))
  const totalCol = columns[columns.length - 1]
  const totalW = Math.max(54, Math.ceil(String(totalValue).length * 7.2))
  blocks.push(block(totalValue, totalCol.x + totalCol.w / 2 - totalW / 2, totalY, totalW, ROW_H, 0.98))

  return {
    schemaVersion: 1,
    scanId,
    capturedAt: capturedAt ?? '2026-12-22T08:30:00.000Z',
    sourceChannel: 'android',
    mime: 'image/png',
    imageBase64: TINY_PNG_BASE64,
    imageSha256: IMAGE_SHA256,
    supplierGuess: supplier,
    pages: [{ pageNumber: 1, width: PAGE_WIDTH, height: PAGE_HEIGHT, blocks }],
    quality: { blurScore: 0.12, glareFraction: 0.0, usable: true, warnings: [] },
    synthetic: true,
  }
}

const layoutA = tablePayload({
  scanId: 'ocr-demo-a-0001',
  supplier: 'Demo Distributors',
  title: 'TAX INVOICE',
  invoiceNo: 'DD/2026/0042',
  invoiceDate: '22/12/2026',
  totalLabel: 'Grand Total',
  totalValue: '868.00',
  columns: [
    { key: 'product', label: 'Product', x: 40, w: 160, align: 'left' },
    { key: 'batchNo', label: 'Batch', x: 215, w: 70 },
    { key: 'expiryDate', label: 'Expiry', x: 300, w: 75 },
    { key: 'qtyUnits', label: 'Qty', x: 385, w: 45 },
    { key: 'freeUnits', label: 'Free', x: 440, w: 45 },
    { key: 'ptrPaise', label: 'PTR', x: 500, w: 60 },
    { key: 'mrpPaise', label: 'MRP', x: 575, w: 60 },
    { key: 'taxRateBp', label: 'Tax%', x: 650, w: 55 },
    { key: 'lineTotalPaise', label: 'Total', x: 715, w: 85 },
  ],
  rows: [
    { product: 'Demo Para 500', batchNo: 'DP500-A', expiryDate: '02/2027', qtyUnits: '10', freeUnits: '2', ptrPaise: '60.00', mrpPaise: '80.00', taxRateBp: '12', lineTotalPaise: '672.00' },
    { product: 'Demo Vitamin C', batchNo: 'VC-A', expiryDate: '10/2027', qtyUnits: '5', freeUnits: '0', ptrPaise: '35.00', mrpPaise: '42.00', taxRateBp: '12', lineTotalPaise: '196.00' },
  ],
})

const layoutB = tablePayload({
  scanId: 'ocr-demo-b-0001',
  supplier: 'Sample Pharma Agencies',
  title: 'TAX INVOICE',
  invoiceNo: 'SP-7781',
  invoiceDate: '20-12-2026',
  totalLabel: 'Net Total',
  totalValue: '851.20',
  columns: [
    { key: 'product', label: 'Item', x: 40, w: 150, align: 'left' },
    { key: 'batchNo', label: 'Batch No', x: 205, w: 75 },
    { key: 'expiryDate', label: 'Exp', x: 292, w: 55 },
    { key: 'qtyUnits', label: 'Billed', x: 358, w: 55 },
    { key: 'freeUnits', label: 'FOC', x: 424, w: 45 },
    { key: 'ptrPaise', label: 'Rate', x: 480, w: 60 },
    { key: 'mrpPaise', label: 'MRP', x: 550, w: 60 },
    { key: 'taxRateBp', label: 'GST%', x: 620, w: 55 },
    { key: 'lineTotalPaise', label: 'Amount', x: 690, w: 80 },
  ],
  rows: [
    { product: 'AZ250', batchNo: 'AZ250-B', expiryDate: '05/2027', qtyUnits: '4', freeUnits: '1', ptrPaise: '120.00', mrpPaise: '180.00', taxRateBp: '12', lineTotalPaise: '537.60' },
    { product: 'Demo Para 650', batchNo: 'DP650-B', expiryDate: '18/06/2027', qtyUnits: '6', freeUnits: '0', ptrPaise: '30.00', mrpPaise: '36.00', taxRateBp: '12', lineTotalPaise: '201.60' },
    { product: 'Mystery Tonic 100ml', batchNo: 'MT-01', expiryDate: '12/2027', qtyUnits: '2', freeUnits: '0', ptrPaise: '50.00', mrpPaise: '75.00', taxRateBp: '12', lineTotalPaise: '112.00' },
  ],
})

const layoutC = tablePayload({
  scanId: 'ocr-demo-c-0001',
  supplier: 'Unverified Terms Trader',
  title: 'TAX INVOICE',
  invoiceNo: 'UT-2026-118',
  invoiceDate: '2026-12-21',
  totalLabel: 'Grand Total',
  totalValue: '1384.32',
  columns: [
    { key: 'product', label: 'Medicine', x: 40, w: 160, align: 'left' },
    { key: 'expiryDate', label: 'Exp.', x: 210, w: 60 },
    { key: 'batchNo', label: 'Batch', x: 280, w: 70 },
    { key: 'qtyUnits', label: 'Billed', x: 360, w: 55 },
    { key: 'freeUnits', label: 'FOC', x: 425, w: 45 },
    { key: 'ptrPaise', label: 'P.T.R', x: 480, w: 60 },
    { key: 'mrpPaise', label: 'MRP', x: 550, w: 60 },
    { key: 'taxRateBp', label: 'GST %', x: 620, w: 55 },
    { key: 'lineTotalPaise', label: 'Amount', x: 695, w: 80 },
  ],
  rows: [
    { product: 'Demo Cough Syrup', expiryDate: '03/2028', batchNo: 'SY-C', qtyUnits: '2', freeUnits: '0', ptrPaise: '600.00', mrpPaise: '1100.00', taxRateBp: '12', lineTotalPaise: '1344.00' },
    { product: 'Demo Short Expiry 30', expiryDate: '2027-01-15', batchNo: 'EXP-30', qtyUnits: '3', freeUnits: '0', ptrPaise: '12.00', mrpPaise: '25.00', taxRateBp: '12', lineTotalPaise: '40.32' },
  ],
})

const unrecognized = {
  schemaVersion: 1,
  scanId: 'ocr-unrecognized-0001',
  capturedAt: '2026-12-22T08:31:00.000Z',
  sourceChannel: 'android',
  mime: 'image/png',
  imageBase64: TINY_PNG_BASE64,
  imageSha256: IMAGE_SHA256,
  supplierGuess: null,
  pages: [
    {
      pageNumber: 1,
      width: PAGE_WIDTH,
      height: PAGE_HEIGHT,
      blocks: [
        block('ACME STATIONERY', 40, 36, 220, 24),
        block('Delivery challan (not a supplier invoice)', 40, 80, 320, 18),
        block('Total: 100.00', 40, 120, 140, 18),
      ],
    },
  ],
  synthetic: true,
}

const files = {
  'synthetic-a.json': layoutA,
  'synthetic-b.json': layoutB,
  'synthetic-c.json': layoutC,
  'unrecognized.json': unrecognized,
}
for (const [name, data] of Object.entries(files)) {
  writeFileSync(join(here, name), JSON.stringify(data, null, 2) + '\n')
  console.log('wrote', name)
}
