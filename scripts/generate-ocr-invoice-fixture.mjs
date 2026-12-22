#!/usr/bin/env node
// Build a realistic synthetic invoice photo for the OCR review workspace.
//
// The parser fixture (tests/fixtures/ocr/synthetic-a.json) has 1x1 placeholder
// image bytes so parser tests stay small. For visual review tests and
// screenshots we render the same positioned OCR blocks onto a 1000x900 invoice
// page and write `synthetic-a-photo.json` (same scanId/structure, new image +
// sha256). The page is entirely synthetic — no real supplier or patient data.
//
// Usage: node scripts/generate-ocr-invoice-fixture.mjs
import { chromium } from 'playwright'
import { readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'

const ocrDir = 'tests/fixtures/ocr'
const base = JSON.parse(readFileSync(join(ocrDir, 'synthetic-a.json'), 'utf8'))
const pageData = base.pages[0]
const blocks = pageData.blocks

const escapeHtml = (value) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const rows = blocks
  .map((block) => {
    const { x, y, w, h } = block.bbox
    const size = h >= 22 ? 21 : h >= 18 ? 14 : 12
    const weight = /^(TAX INVOICE|Supplier:|Grand Total)/.test(block.text) ? 700 : /^[A-Za-z ]+$/.test(block.text) && y === 230 ? 700 : 400
    const color = y === 230 ? '#0c413e' : '#1a2422'
    return `<div style="position:absolute;left:${x}px;top:${y}px;width:${w + 90}px;min-height:${h}px;font:${weight} ${size}px/1.25 'Helvetica Neue',Arial,sans-serif;color:${color};white-space:nowrap">${escapeHtml(block.text)}</div>`
  })
  .join('\n')

const html = `<!doctype html><html><head><meta charset="utf-8"><style>
  html,body{margin:0;padding:0;background:#f2efe7;}
  .page{position:relative;width:1000px;height:900px;box-sizing:border-box;background:#fffdf8;padding:0;overflow:hidden;}
  .rule{position:absolute;left:40px;right:40px;height:1px;background:#cfc9bb;}
  .band{position:absolute;left:0;top:0;width:1000px;height:212px;background:linear-gradient(180deg,#f4fbf8,#fffdf8);}
  .table-head{position:absolute;left:24px;right:24px;top:222px;height:34px;border-top:2px solid #0c413e;border-bottom:1px solid #0c413e;background:#eef7f3;}
  .table-end{position:absolute;left:24px;right:24px;top:326px;border-top:1px solid #0c413e;}
  .total-band{position:absolute;left:24px;right:24px;top:334px;height:32px;background:#f5f2e9;}
  .stamp{position:absolute;right:48px;top:46px;width:210px;height:112px;border:3px solid #1f7a56;border-radius:14px;transform:rotate(-3deg);display:flex;flex-direction:column;align-items:center;justify-content:center;color:#1f7a56;font:700 16px/1.3 'Helvetica Neue',Arial,sans-serif;letter-spacing:.06em;}
  .stamp small{font-size:10px;font-weight:600;letter-spacing:.05em;margin-top:4px;}
  .note{position:absolute;left:40px;bottom:34px;right:40px;font:11px/1.5 'Helvetica Neue',Arial,sans-serif;color:#6d7f7b;border-top:1px dashed #cfc9bb;padding-top:10px;}
</style></head><body><div class="page">
  <div class="band"></div>
  <div class="rule" style="top:206px"></div>
  <div class="table-head"></div><div class="table-end"></div><div class="total-band"></div>
  <div class="stamp">SYNTHETIC SAMPLE<small>not a real tax invoice</small></div>
  ${rows}
  <div class="note">Demo Chemist &amp; Wellness · synthetic fixture for the Pharmacy POC review workspace. Supplier, GSTIN, items, batch numbers, prices and totals are fictional. Source photo rendered from the same positioned OCR blocks as the parser fixture.</div>
</div></body></html>`

const browser = await chromium.launch()
const page = await browser.newPage({ viewport: { width: 1000, height: 900 }, deviceScaleFactor: 1 })
await page.setContent(html)
const pngPath = join(ocrDir, 'synthetic-a-photo.png')
await page.screenshot({ path: pngPath, type: 'png' })
await browser.close()

const png = readFileSync(pngPath)
const photo = {
  ...base,
  scanId: 'ocr-demo-a-photo-0001',
  imageBase64: png.toString('base64'),
  imageSha256: createHash('sha256').update(png).digest('hex'),
  mime: 'image/png',
  synthetic: { ...(base.synthetic ?? {}), note: 'synthetic invoice photo rendered from synthetic-a positioned OCR blocks', photo: true },
}
writeFileSync(join(ocrDir, 'synthetic-a-photo.json'), JSON.stringify(photo, null, 2) + '\n')
console.log(`wrote synthetic-a-photo.png (${png.length} bytes) and synthetic-a-photo.json (${JSON.stringify(photo).length} bytes)`)
