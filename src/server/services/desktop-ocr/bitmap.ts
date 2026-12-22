/**
 * CPU-only, offline bitmap OCR for the desktop fallback (PUR-08).
 *
 * Pipeline: decode PNG/JPEG → grayscale → threshold → text-row bands →
 * column-projection glyph runs → 5×7 template match against the bundled glyph
 * set → positioned text blocks (text + pixel bbox + confidence). It is a
 * bounded, deterministic POC recogniser for clean synthetic invoice layouts
 * rendered from the bundled font; it does not claim real-scanner accuracy on
 * arbitrary fonts (PUR-10/hardware benchmark remains separate).
 *
 * Confidence = glyph template match quality × ink-intensity factor. Faded ink
 * (light gray, still above the threshold) lowers confidence; ink lighter than
 * the threshold is not recognised at all, so the field stays missing and the
 * parser raises a review exception instead of receiving a fabricated value.
 */
import { PNG } from 'pngjs'
import jpeg from 'jpeg-js'
import { BITMAP_FONT, GLYPH_HEIGHT, GLYPH_WIDTH, CHAR_ADVANCE_CELLS, SPACE_ADVANCE_CELLS, WORD_GAP_CELLS } from './font'
import { DesktopExtractError } from './errors'

export const BITMAP_OCR_VERSION = 'bitmap-ocr-v1'
export const BITMAP_OCR_THRESHOLD = 190
/** Bounds checked from the image header BEFORE any decode/allocation. A small
 * compressed PNG/JPEG can expand to a huge raster; the single Node process must
 * never allocate that (or block checkout) for a hostile/corrupt upload. */
export const MAX_IMAGE_PIXELS = 20_000_000
export const MAX_IMAGE_DIMENSION = 20_000
/** Below this block confidence a field is flagged for review (LOW_CONFIDENCE). */
export const BITMAP_LOW_CONFIDENCE = 0.8

export interface GrayImage {
  width: number
  height: number
  /** row-major 8-bit luminance, 0 = black, 255 = white */
  data: Uint8Array
}

export interface BitmapOcrBlock {
  text: string
  bbox: { x: number; y: number; w: number; h: number }
  confidence: number
}

export interface BitmapOcrResult {
  width: number
  height: number
  blocks: BitmapOcrBlock[]
  diagnostics: {
    engine: string
    threshold: number
    bandCount: number
    glyphs: { total: number; recognized: number; unknown: number }
    avgConfidence: number | null
    minBlockConfidence: number | null
    unknownGlyphs: string[]
  }
}

function toGrayFromRgba(width: number, height: number, rgba: Uint8Array | Buffer): GrayImage {
  const gray = new Uint8Array(width * height)
  for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
    const r = rgba[p] ?? 255
    const g = rgba[p + 1] ?? 255
    const b = rgba[p + 2] ?? 255
    const a = rgba[p + 3] ?? 255
    // Composite over white paper so transparent PNGs do not become black.
    const alpha = a / 255
    const lum = 0.299 * r + 0.587 * g + 0.114 * b
    gray[i] = Math.round(lum * alpha + 255 * (1 - alpha))
  }
  return { width, height, data: gray }
}

/** Read PNG IHDR dimensions without decoding pixels. Returns null if the
 * header is not a valid PNG signature/IHDR (decoder will report the format error). */
export function readPngDimensions(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length < 24) return null
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  for (let i = 0; i < 8; i++) if (bytes[i] !== sig[i]) return null
  if (bytes.toString('latin1', 12, 16) !== 'IHDR') return null
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
}

/** Read baseline/progressive JPEG SOF dimensions without decoding pixels. */
export function readJpegDimensions(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null
  let offset = 2
  while (offset + 3 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1
      continue
    }
    let marker = bytes[offset + 1]
    while (marker === 0xff && offset + 2 < bytes.length) {
      offset += 1
      marker = bytes[offset + 1]
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2
      continue
    }
    if (marker === 0xd9 || marker === 0xda) break
    if (offset + 4 > bytes.length) break
    const segmentLength = bytes.readUInt16BE(offset + 2)
    if (segmentLength < 2) break
    const isSof = (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)
    if (isSof) {
      if (offset + 9 > bytes.length) break
      const height = bytes.readUInt16BE(offset + 5)
      const width = bytes.readUInt16BE(offset + 7)
      return { width, height }
    }
    offset += 2 + segmentLength
  }
  return null
}

/** Reject absurd rasters from their header dimensions before allocation. */
export function assertImageWithinBounds(width: number, height: number, mime: string): void {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1) return
  const pixels = width * height
  if (width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION || pixels > MAX_IMAGE_PIXELS) {
    throw new DesktopExtractError(
      'IMAGE_TOO_LARGE',
      `Image ${width}×${height} (${pixels.toLocaleString('en-IN')} pixels) exceeds the local OCR limit of ${(MAX_IMAGE_PIXELS / 1_000_000).toFixed(0)} megapixels / ${MAX_IMAGE_DIMENSION} px per side.`,
      { mime, width, height, pixels, maxImagePixels: MAX_IMAGE_PIXELS, maxImageDimension: MAX_IMAGE_DIMENSION, hint: 'Downscale or crop the invoice image (e.g. to ≤ 5000×4000), or enter the bill manually.' },
      false,
    )
  }
}

/** Decode a PNG or JPEG source document to 8-bit grayscale. */
export function decodeImageToGray(bytes: Buffer, mime: string): GrayImage {
  if (bytes.length === 0) throw new DesktopExtractError('EMPTY_SOURCE_FILE', 'The selected file is empty', { mime }, false)
  const kind = mime === 'image/jpeg' || mime === 'image/jpg' ? 'image/jpeg' : mime === 'image/png' ? 'image/png' : null
  if (!kind) throw new DesktopExtractError('UNSUPPORTED_DESKTOP_FILE', 'Only PDF, PNG and JPEG invoices are supported by desktop extraction', { mime }, false)
  // Header-dimension bounds BEFORE PNG.sync.read / jpeg.decode allocate RGBA+gray buffers.
  const headerDims = kind === 'image/png' ? readPngDimensions(bytes) : readJpegDimensions(bytes)
  if (headerDims) assertImageWithinBounds(headerDims.width, headerDims.height, kind)
  try {
    if (kind === 'image/png') {
      const png = PNG.sync.read(bytes)
      if (png.width < 1 || png.height < 1) throw new Error('zero-sized PNG')
      assertImageWithinBounds(png.width, png.height, kind)
      return toGrayFromRgba(png.width, png.height, png.data)
    }
    const decoded = jpeg.decode(bytes, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 128 }) as {
      width: number
      height: number
      data: Uint8Array
    }
    assertImageWithinBounds(decoded.width, decoded.height, kind)
    return toGrayFromRgba(decoded.width, decoded.height, decoded.data)
  } catch (error) {
    if (error instanceof DesktopExtractError) throw error
    throw new DesktopExtractError(
      'IMAGE_DECODE_FAILED',
      kind === 'image/png' ? 'The PNG file could not be read. It may be corrupt or use an unsupported PNG variant.' : 'The JPEG file could not be read. It may be corrupt or an unsupported JPEG variant.',
      { mime: kind, reason: String((error as Error)?.message ?? error).slice(0, 200), hint: 'Re-export the image as a standard PNG/JPEG, or enter the bill manually.' },
      true,
    )
  }
}

function popcount(value: number): number {
  let v = value >>> 0
  let count = 0
  while (v !== 0) {
    v &= v - 1
    count += 1
  }
  return count
}

interface GlyphRun {
  start: number
  end: number
  width: number
  char: string
  confidence: number
  matchScore: number
}

function classifyGlyph(image: GrayImage, xStart: number, xEnd: number, yTop: number, bandHeight: number, scale: number, threshold: number): GlyphRun {
  const width = xEnd - xStart + 1
  // Sample a virtual 5×7-cell window around the run. Narrow glyphs (`:`, `.`,
  // `1`) only occupy the middle columns of their character cell, so centre the
  // run inside the 5·scale window instead of stretching it to full width.
  const cellW = GLYPH_WIDTH * scale
  const cellH = GLYPH_HEIGHT * scale
  const windowX = xStart - Math.max(0, Math.floor((cellW - width) / 2))
  const windowY = bandHeight > cellH ? yTop + Math.floor((bandHeight - cellH) / 2) : yTop
  let bits = 0
  let darkSum = 0
  let darkCount = 0
  for (let row = 0; row < GLYPH_HEIGHT; row++) {
    for (let col = 0; col < GLYPH_WIDTH; col++) {
      let dark = 0
      let total = 0
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          const x = windowX + col * scale + dx
          const y = windowY + row * scale + dy
          if (x < 0 || x >= image.width || y < 0 || y >= image.height) continue
          total += 1
          const g = image.data[y * image.width + x] ?? 255
          if (g < threshold) {
            dark += 1
            darkSum += g
            darkCount += 1
          }
        }
      }
      // A grid cell is ink when at least 35% of its pixels are dark.
      if (total > 0 && dark / total >= 0.35) bits = (bits << 1) | 1
      else bits = bits << 1
    }
  }
  bits >>>= 0
  let bestChar = '?'
  let bestHits = -1
  let bestScore = 0
  for (const glyph of BITMAP_FONT) {
    const hits = 35 - popcount(bits ^ glyph.bits)
    if (hits > bestHits) {
      bestHits = hits
      bestScore = hits / 35
      bestChar = glyph.char
    }
  }
  const matchScore = Math.max(0, bestScore)
  // Ink-intensity confidence: pure black is 1, faded gray near the threshold is low.
  const avgDark = darkCount > 0 ? darkSum / darkCount : 255
  const intensity = Math.max(0.35, Math.min(1, (threshold - avgDark) / Math.max(1, threshold - 30)))
  const recognized = matchScore >= 0.7
  const confidence = recognized ? Math.max(0.05, Math.min(1, matchScore * intensity)) : Math.max(0.05, Math.min(0.35, matchScore * intensity))
  return { start: xStart, end: xEnd, width, char: recognized ? bestChar : '?', confidence: Math.round(confidence * 100) / 100, matchScore }
}

/**
 * Recognise positioned text blocks from a grayscale page. Pure and
 * synchronous (callers schedule it in bounded chunks / yield between pages).
 */
export function ocrBitmap(image: GrayImage, options: { threshold?: number } = {}): BitmapOcrResult {
  const threshold = Number.isInteger(options.threshold) ? (options.threshold as number) : BITMAP_OCR_THRESHOLD
  const width = image.width
  const height = image.height
  if (width < 1 || height < 1) throw new DesktopExtractError('IMAGE_DECODE_FAILED', 'The image has no pixels', {}, false)

  // Row occupancy → contiguous text bands (blank row gaps > 2px split bands).
  const rowDark = new Uint8Array(height)
  for (let y = 0; y < height; y++) {
    let count = 0
    const rowBase = y * width
    for (let x = 0; x < width; x++) if ((image.data[rowBase + x] ?? 255) < threshold) count += 1
    rowDark[y] = count > 0 ? 1 : 0
  }
  const bands: Array<{ top: number; bottom: number }> = []
  let bandStart = -1
  let lastDark = -1
  for (let y = 0; y < height; y++) {
    if (rowDark[y]) {
      if (bandStart < 0) bandStart = y
      else if (y - lastDark > 2) {
        bands.push({ top: bandStart, bottom: lastDark })
        bandStart = y
      }
      lastDark = y
    }
  }
  if (bandStart >= 0) bands.push({ top: bandStart, bottom: lastDark })

  const rawBlocks: Array<{ start: number; end: number; yTop: number; bandHeight: number; scale: number; glyphs: GlyphRun[] }> = []
  let glyphTotal = 0
  let glyphRecognized = 0
  let glyphUnknown = 0
  const unknownGlyphs: string[] = []
  let confidenceSum = 0
  let confidenceCount = 0

  for (const band of bands) {
    const bandHeight = band.bottom - band.top + 1
    if (bandHeight < 3) continue
    // Column projection within the band: contiguous dark-column runs = glyphs.
    const runs: Array<{ start: number; end: number }> = []
    let runStart = -1
    for (let x = 0; x < width; x++) {
      let dark = false
      for (let y = band.top; y <= band.bottom; y++) {
        if ((image.data[y * width + x] ?? 255) < threshold) {
          dark = true
          break
        }
      }
      if (dark) {
        if (runStart < 0) runStart = x
      } else if (runStart >= 0) {
        runs.push({ start: runStart, end: x - 1 })
        runStart = -1
      }
    }
    if (runStart >= 0) runs.push({ start: runStart, end: width - 1 })
    if (runs.length === 0) continue
    // Glyph scale from the median run width (5 cells wide).
    const widths = runs.map((r) => r.end - r.start + 1).sort((a, b) => a - b)
    const medianWidth = widths[Math.floor(widths.length / 2)] ?? 10
    const scale = Math.max(1, Math.round(medianWidth / GLYPH_WIDTH))
    // Gap between glyphs inside a word = ~1 cell; between words = ~4 cells;
    // between table cells (separate blocks) is much larger (≥ 12 cells here).
    const blockGap = 11 * scale
    let current: { start: number; end: number; yTop: number; bandHeight: number; scale: number; glyphs: GlyphRun[] } | null = null
    for (const run of runs) {
      const glyph = classifyGlyph(image, run.start, run.end, band.top, bandHeight, scale, threshold)
      glyphTotal += 1
      confidenceSum += glyph.confidence
      confidenceCount += 1
      if (glyph.char === '?') {
        glyphUnknown += 1
        if (unknownGlyphs.length < 12) unknownGlyphs.push(`${glyph.start},${band.top}`)
      } else glyphRecognized += 1
      if (!current || run.start - current.end - 1 > blockGap) {
        current = { start: run.start, end: run.end, yTop: band.top, bandHeight, scale, glyphs: [glyph] }
        rawBlocks.push(current)
      } else {
        current.end = run.end
        current.glyphs.push(glyph)
      }
    }
  }

  const blocks: BitmapOcrBlock[] = []
  for (const block of rawBlocks) {
    // Re-insert a space wherever the gap between glyph runs is wider than a
    // normal inter-character gap (word-space advance), while keeping the words
    // in one positioned block (table cells are separated by a much larger gap).
    const spaceGap = 3 * block.scale
    let text = ''
    let prevEnd = block.start - 1
    for (const glyph of block.glyphs) {
      if (text !== '' && glyph.start - prevEnd - 1 > spaceGap) text += ' '
      text += glyph.char
      prevEnd = glyph.end
    }
    if (text.trim() === '') continue
    const avg = block.glyphs.reduce((sum, g) => sum + g.confidence, 0) / block.glyphs.length
    blocks.push({
      text,
      bbox: { x: block.start, y: block.yTop, w: block.end - block.start + 1, h: block.bandHeight },
      confidence: Math.round(avg * 100) / 100,
    })
  }

  const confidences = blocks.map((b) => b.confidence)
  return {
    width,
    height,
    blocks,
    diagnostics: {
      engine: BITMAP_OCR_VERSION,
      threshold,
      bandCount: bands.length,
      glyphs: { total: glyphTotal, recognized: glyphRecognized, unknown: glyphUnknown },
      avgConfidence: confidences.length > 0 ? Math.round((confidences.reduce((a, b) => a + b, 0) / confidences.length) * 100) / 100 : null,
      minBlockConfidence: confidences.length > 0 ? Math.min(...confidences) : null,
      unknownGlyphs,
    },
  }
}
