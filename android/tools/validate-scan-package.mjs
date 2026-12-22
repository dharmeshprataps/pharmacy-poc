#!/usr/bin/env node
// Validator for the Android -> host OCR scan package (schemaVersion 1).
// Mirrors the contract agreed with the host /api/ocr/scans + /api/ocr/import
// implementation (task-5):
//   - bbox in pixels, top-left origin, inside the page width/height
//   - blocks[] is the positioned text the host parses (line/cell fragments)
//   - imageBase64 decodes to a JPEG/PNG whose SHA-256 equals imageSha256
//   - scanId is a stable non-empty id used for host-side dedupe
// Used by android/tools/mock-host.mjs and tests/unit/platform-delivery.test.ts.
//
// CLI: node android/tools/validate-scan-package.mjs <package.json> [...]
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const MIME_EXT = { 'image/jpeg': 'jpg', 'image/png': 'png' }
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v)
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

/**
 * @param {any} pkg parsed package JSON
 * @returns {{ ok: boolean, errors: string[], warnings: string[], meta: Record<string, any> }}
 */
export function validateScanPackage(pkg) {
  const errors = []
  const warnings = []
  const meta = {}
  const fail = (msg) => errors.push(msg)

  if (!isPlainObject(pkg)) {
    return { ok: false, errors: ['package must be a JSON object'], warnings, meta }
  }
  if (pkg.schemaVersion !== 1) fail(`schemaVersion must be 1 (got ${JSON.stringify(pkg.schemaVersion)})`)
  if (typeof pkg.scanId !== 'string' || pkg.scanId.trim().length < 8) fail('scanId must be a non-empty string of at least 8 characters')
  else if (!UUID_RE.test(pkg.scanId)) warnings.push('scanId is not a canonical UUID (host only requires a stable id)')
  if (pkg.capturedAt !== undefined && (typeof pkg.capturedAt !== 'string' || Number.isNaN(Date.parse(pkg.capturedAt)))) {
    fail('capturedAt must be an ISO-8601 timestamp when present')
  }
  if (pkg.sourceChannel !== undefined && typeof pkg.sourceChannel !== 'string') fail('sourceChannel must be a string when present')
  if (pkg.supplierGuess !== undefined && pkg.supplierGuess !== null && typeof pkg.supplierGuess !== 'string') fail('supplierGuess must be a string when present')
  if (pkg.layoutId !== undefined && pkg.layoutId !== null && typeof pkg.layoutId !== 'string') fail('layoutId must be a string when present')

  const mime = pkg.mime
  if (typeof mime !== 'string' || !MIME_EXT[mime]) fail(`mime must be one of ${Object.keys(MIME_EXT).join(', ')} (got ${JSON.stringify(mime)})`)

  let imageBytes = null
  if (typeof pkg.imageBase64 !== 'string' || pkg.imageBase64.length === 0) {
    fail('imageBase64 must be a non-empty base64 string')
  } else {
    const compact = pkg.imageBase64.replace(/\s+/g, '')
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact) || compact.length % 4 === 1) {
      fail('imageBase64 is not valid base64')
    } else {
      imageBytes = Buffer.from(compact, 'base64')
      if (imageBytes.length === 0) fail('imageBase64 decodes to zero bytes')
      else {
        meta.imageBytes = imageBytes.length
        const isJpeg = imageBytes[0] === 0xff && imageBytes[1] === 0xd8 && imageBytes[2] === 0xff
        const isPng = imageBytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
        if (mime === 'image/jpeg' && !isJpeg) fail('mime says image/jpeg but the decoded bytes are not a JPEG (missing FF D8 FF)')
        if (mime === 'image/png' && !isPng) fail('mime says image/png but the decoded bytes are not a PNG')
        if (imageBytes.length > 8 * 1024 * 1024) warnings.push(`image is ${(imageBytes.length / 1024 / 1024).toFixed(1)} MB; host JSON body limit is 12 MB`)
      }
    }
  }
  if (pkg.imageSha256 !== undefined) {
    if (typeof pkg.imageSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(pkg.imageSha256)) {
      fail('imageSha256 must be a 64-character hex SHA-256')
    } else if (imageBytes) {
      const actual = createHash('sha256').update(imageBytes).digest('hex')
      if (actual !== pkg.imageSha256.toLowerCase()) fail(`imageSha256 does not match the decoded image bytes (declared ${pkg.imageSha256.slice(0, 12)}..., actual ${actual.slice(0, 12)}...)`)
      else meta.imageSha256 = actual
    }
  } else {
    warnings.push('imageSha256 missing; host may recompute it')
  }

  if (pkg.device !== undefined) {
    if (!isPlainObject(pkg.device)) fail('device must be an object when present')
    else {
      if (pkg.device.deviceId !== undefined && typeof pkg.device.deviceId !== 'string') fail('device.deviceId must be a string')
      if (pkg.device.token !== undefined) fail('device.token must never be present in a scan package')
      if (pkg.device.name !== undefined && typeof pkg.device.name !== 'string') fail('device.name must be a string')
    }
  }
  // Defensive: a pairing token must never travel inside an exported/uploaded package.
  for (const key of ['token', 'deviceToken', 'authorization', 'authToken']) {
    if (pkg[key] !== undefined) fail(`package must not contain a "${key}" field`)
  }

  if (!Array.isArray(pkg.pages) || pkg.pages.length === 0) {
    fail('pages must be a non-empty array')
  } else {
    if (pkg.pages.length > 1) warnings.push(`package has ${pkg.pages.length} pages; this app currently produces 1 page per scan`)
    let totalBlocks = 0
    pkg.pages.forEach((page, pi) => {
      const where = `pages[${pi}]`
      if (!isPlainObject(page)) {
        fail(`${where} must be an object`)
        return
      }
      if (page.pageNumber !== undefined && (!Number.isInteger(page.pageNumber) || page.pageNumber < 1)) fail(`${where}.pageNumber must be a positive integer`)
      const width = page.width
      const height = page.height
      if (!isFiniteNumber(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
        fail(`${where} needs positive numeric width and height (got ${JSON.stringify(width)} x ${JSON.stringify(height)})`)
      }
      if (!Array.isArray(page.blocks) || page.blocks.length === 0) {
        fail(`${where}.blocks must be a non-empty array of positioned text fragments`)
      } else {
        totalBlocks += page.blocks.length
        page.blocks.forEach((b, bi) => {
          const bw = `${where}.blocks[${bi}]`
          if (!isPlainObject(b)) {
            fail(`${bw} must be an object`)
            return
          }
          if (typeof b.text !== 'string' || b.text.length === 0) fail(`${bw}.text must be a non-empty string`)
          if (!isPlainObject(b.bbox)) {
            fail(`${bw}.bbox must be {x,y,w,h}`)
            return
          }
          const { x, y, w, h } = b.bbox
          if (![x, y, w, h].every(isFiniteNumber)) {
            fail(`${bw}.bbox x/y/w/h must be finite numbers (pixels)`)
            return
          }
          if (w <= 0 || h <= 0) fail(`${bw}.bbox must have positive w and h (got w=${w}, h=${h})`)
          if (x < -1 || y < -1) fail(`${bw}.bbox origin is negative (x=${x}, y=${y}); expected pixels in the stored page image`)
          if (isFiniteNumber(width) && isFiniteNumber(height)) {
            if (x + w > width + 1 || y + h > height + 1) {
              fail(`${bw}.bbox extends outside the page (bbox ${x},${y},${w},${h} vs page ${width}x${height}); expected pixel coordinates of the page`)
            }
          }
          if (b.confidence !== undefined && (!isFiniteNumber(b.confidence) || b.confidence < 0 || b.confidence > 1.01)) {
            fail(`${bw}.confidence must be a number between 0 and 1 when present`)
          }
          if (b.angle !== undefined && !isFiniteNumber(b.angle)) fail(`${bw}.angle must be a number when present`)
        })
      }
      if (page.textBlocks !== undefined) {
        if (!Array.isArray(page.textBlocks)) fail(`${where}.textBlocks must be an array when present`)
        else {
          page.textBlocks.forEach((tb, ti) => {
            if (!isPlainObject(tb) || typeof tb.text !== 'string' || !isPlainObject(tb.bbox)) {
              fail(`${where}.textBlocks[${ti}] must have text and bbox`)
              return
            }
            if (!Array.isArray(tb.lines)) {
              fail(`${where}.textBlocks[${ti}].lines must be an array`)
              return
            }
            tb.lines.forEach((line, li) => {
              if (!isPlainObject(line) || typeof line.text !== 'string' || !isPlainObject(line.bbox)) {
                fail(`${where}.textBlocks[${ti}].lines[${li}] must have text and bbox`)
                return
              }
              if (!Array.isArray(line.elements)) fail(`${where}.textBlocks[${ti}].lines[${li}].elements must be an array`)
            })
          })
        }
      }
      if (page.rows !== undefined) {
        if (!Array.isArray(page.rows)) fail(`${where}.rows must be an array when present`)
        else {
          page.rows.forEach((row, ri) => {
            if (!isPlainObject(row) || !Array.isArray(row.cells)) {
              fail(`${where}.rows[${ri}] must be an object with a cells array`)
              return
            }
            if (typeof row.text !== 'string') fail(`${where}.rows[${ri}].text must be a string`)
            if (row.cells.length === 0) fail(`${where}.rows[${ri}].cells must not be empty`)
            if (row.cells.length > 0 && Array.isArray(page.blocks)) {
              // Row candidates must reconstruct the same line fragments the host parses.
              const cellTexts = row.cells.map((c) => c?.text).sort()
              const lineTexts = page.blocks.map((b) => b?.text).filter((t) => cellTexts.includes(t)).sort()
              if (cellTexts.length !== lineTexts.length) fail(`${where}.rows[${ri}] cells do not match blocks[] text fragments`)
            }
          })
        }
      }
    })
    meta.blocks = totalBlocks
  }

  if (pkg.quality !== undefined) {
    if (!isPlainObject(pkg.quality)) fail('quality must be an object when present')
    else {
      if (pkg.quality.usable !== undefined && typeof pkg.quality.usable !== 'boolean') fail('quality.usable must be a boolean')
      if (pkg.quality.warnings !== undefined && !Array.isArray(pkg.quality.warnings)) fail('quality.warnings must be an array')
      if (pkg.quality.blurScore !== undefined && !isFiniteNumber(pkg.quality.blurScore)) fail('quality.blurScore must be a number')
      if (pkg.quality.glareFraction !== undefined && !isFiniteNumber(pkg.quality.glareFraction)) fail('quality.glareFraction must be a number')
    }
  }

  return { ok: errors.length === 0, errors, warnings, meta }
}

/**
 * Convenience CLI: validate one or more package files, print a summary, exit 1
 * on any failure. `--json` prints a single JSON object
 * `{ ok, results: [{ file, ok, errors, warnings, meta }] }` instead, which lets
 * the test suite call the validator in a child node process on every OS
 * (no Vite/Vitest ESM dynamic-import or bundler dependence — dynamic import of a
 * file: URL to .mjs fails on Windows under Vitest).
 *
 * Entry-point detection uses pathToFileURL so the CLI also runs on Windows,
 * where `import.meta.url` ('file:///C:/...') never equals `file://${argv[1]}`.
 */
const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  const args = process.argv.slice(2)
  const asJson = args.includes('--json')
  const files = args.filter((arg) => arg !== '--json')
  if (files.length === 0) {
    console.error('Usage: node android/tools/validate-scan-package.mjs [--json] <package.json> [...]')
    process.exit(2)
  }
  const results = []
  let bad = 0
  for (const file of files) {
    let pkg
    try {
      pkg = JSON.parse(readFileSync(file, 'utf8'))
    } catch (error) {
      bad++
      results.push({ file, ok: false, errors: [`cannot read/parse: ${error.message}`], warnings: [], meta: {} })
      if (!asJson) console.error(`FAIL ${file}: cannot read/parse: ${error.message}`)
      continue
    }
    const r = validateScanPackage(pkg)
    results.push({ file, ok: r.ok, errors: r.errors, warnings: r.warnings, meta: r.meta })
    if (!r.ok) bad++
    if (asJson) continue
    if (r.ok) {
      console.log(`PASS ${file}: scanId=${pkg.scanId} blocks=${r.meta.blocks} imageBytes=${r.meta.imageBytes ?? '?'} warnings=${r.warnings.length}`)
      for (const w of r.warnings) console.log(`  WARN: ${w}`)
    } else {
      console.error(`FAIL ${file}:`)
      for (const e of r.errors) console.error(`  - ${e}`)
    }
  }
  if (asJson) process.stdout.write(`${JSON.stringify({ ok: bad === 0, results })}\n`)
  process.exit(bad === 0 ? 0 : 1)
}
