import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PNG } from 'pngjs'
import { deflateSync } from 'node:zlib'
import {
  decodeImageToGray,
  ocrBitmap,
  BITMAP_LOW_CONFIDENCE,
  readPngDimensions,
  readJpegDimensions,
  assertImageWithinBounds,
  MAX_IMAGE_PIXELS,
  MAX_IMAGE_DIMENSION,
} from '../../src/server/services/desktop-ocr/bitmap'
import { extractPdf, extractTextBlocksFromContent, MAX_INFLATED_STREAM_BYTES, MAX_STREAM_BYTES } from '../../src/server/services/desktop-ocr/pdf'
import { DesktopExtractError } from '../../src/server/services/desktop-ocr/errors'
import { renderBlocksToGray, grayToRgba, PAGE_WIDTH, PAGE_HEIGHT } from '../fixtures/desktop-ocr/render'

const FIX_DIR = fileURLToPath(new URL('../fixtures/desktop-ocr/', import.meta.url))
const fx = (name: string): Buffer => readFileSync(join(FIX_DIR, name))

function thrown(fn: () => unknown): DesktopExtractError {
  try {
    fn()
  } catch (error) {
    return error as DesktopExtractError
  }
  throw new Error('expected a DesktopExtractError')
}

describe('PUR-08 local bitmap OCR engine (synthetic 5×7 fixtures)', () => {
  it('recognises positioned text, spaces and punctuation from a rendered page', () => {
    const gray = renderBlocksToGray([
      { text: 'SUPPLIER: DEMO DISTRIBUTORS', leftX: 40, y: 20 },
      { text: 'DEMO PARA 500', centerX: 130, y: 80 },
      { text: '60.00', centerX: 750, y: 80 },
      { text: 'TAX%', centerX: 950, y: 40 },
    ])
    const result = ocrBitmap({ width: PAGE_WIDTH, height: PAGE_HEIGHT, data: gray })
    expect(result.blocks.map((b) => b.text)).toEqual(['SUPPLIER: DEMO DISTRIBUTORS', 'TAX%', 'DEMO PARA 500', '60.00'])
    // Coordinates are in page pixels (top-left origin); confidence 1 for black ink.
    const product = result.blocks.find((b) => b.text === 'DEMO PARA 500')!
    expect(product.bbox.y).toBe(80)
    expect(product.bbox.h).toBe(14)
    expect(product.bbox.w).toBeGreaterThan(100)
    expect(product.confidence).toBe(1)
    expect(result.diagnostics.engine).toBe('bitmap-ocr-v1')
    expect(result.diagnostics.glyphs.unknown).toBe(0)
    expect(result.diagnostics.glyphs.total).toBe(result.diagnostics.glyphs.recognized)
  })

  it('lowers confidence for faded ink and omits ink lighter than the recognition threshold (never fabricates a field)', () => {
    const lowInk = renderBlocksToGray([{ text: 'PTR 60.00', leftX: 40, y: 80 }, { text: 'MRP 80.00', leftX: 40, y: 120 }], { defaultInk: 150 })
    const low = ocrBitmap({ width: PAGE_WIDTH, height: PAGE_HEIGHT, data: lowInk })
    expect(low.blocks.map((b) => b.text)).toEqual(['PTR 60.00', 'MRP 80.00'])
    for (const block of low.blocks) expect(block.confidence).toBeLessThan(BITMAP_LOW_CONFIDENCE)
    expect(low.diagnostics.avgConfidence).toBeLessThan(BITMAP_LOW_CONFIDENCE)

    // Ink 232 is above the threshold (190): nothing is recognised, so the
    // caller receives no text block rather than a guessed value.
    const faded = renderBlocksToGray([{ text: 'PTR 60.00', leftX: 40, y: 80, ink: 232 }, { text: 'BATCH DSK-A', leftX: 40, y: 120 }])
    const fadedResult = ocrBitmap({ width: PAGE_WIDTH, height: PAGE_HEIGHT, data: faded })
    expect(fadedResult.blocks.map((b) => b.text)).toEqual(['BATCH DSK-A'])
    expect(fadedResult.blocks.some((b) => b.text.includes('PTR'))).toBe(false)

    // A blank page yields no blocks and empty diagnostics (OCR_NO_TEXT path).
    const blank = ocrBitmap({ width: 300, height: 200, data: new Uint8Array(300 * 200).fill(255) })
    expect(blank.blocks).toEqual([])
    expect(blank.diagnostics.glyphs.total).toBe(0)
    expect(blank.diagnostics.avgConfidence).toBeNull()
  })

  it('decodes committed PNG and JPEG fixture images to 8-bit grayscale and OCRs them identically', () => {
    for (const [file, mime] of [
      ['synthetic-a.png', 'image/png'],
      ['synthetic-a.jpg', 'image/jpeg'],
    ] as const) {
      const gray = decodeImageToGray(fx(file), mime)
      expect(gray.width).toBe(PAGE_WIDTH)
      expect(gray.height).toBe(PAGE_HEIGHT)
      const result = ocrBitmap(gray)
      expect(result.blocks).toHaveLength(33)
      expect(result.blocks.map((b) => b.text)).toEqual(
        expect.arrayContaining(['SUPPLIER: DEMO DISTRIBUTORS', 'INVOICE NO: DSK/2026/0007', 'DEMO PARA 500', 'DEMO VITAMIN C', '02/2027', '10/2027', '60.00', '672.00', '868.00']),
      )
      expect(result.diagnostics.glyphs.unknown).toBe(0)
      expect(result.diagnostics.avgConfidence).toBeGreaterThan(0.9)
    }
  })

  it('rejects hostile oversized PNG/JPEG rasters from header dimensions BEFORE allocating pixels', () => {
    const png = Buffer.alloc(33)
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0)
    png.writeUInt32BE(13, 8)
    png.write('IHDR', 12, 'latin1')
    png.writeUInt32BE(50000, 16)
    png.writeUInt32BE(50000, 20)
    expect(readPngDimensions(png)).toEqual({ width: 50000, height: 50000 })
    const pngErr = thrown(() => decodeImageToGray(png, 'image/png'))
    expect(pngErr.code).toBe('IMAGE_TOO_LARGE')
    expect(pngErr.retryable).toBe(false)
    expect(pngErr.diagnostics).toMatchObject({ width: 50000, height: 50000, maxImagePixels: MAX_IMAGE_PIXELS, maxImageDimension: MAX_IMAGE_DIMENSION })
    expect(pngErr.message).toMatch(/exceeds the local OCR limit/i)

    // A tiny JPEG header declaring a huge SOF raster is rejected before decode too.
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0xc3, 0x50, 0xc3, 0x50, 0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01])
    expect(readJpegDimensions(jpeg)).toEqual({ width: 50000, height: 50000 })
    const jpgErr = thrown(() => decodeImageToGray(jpeg, 'image/jpeg'))
    expect(jpgErr.code).toBe('IMAGE_TOO_LARGE')
    expect(jpgErr.diagnostics).toMatchObject({ mime: 'image/jpeg', width: 50000, height: 50000 })

    // Boundary policy: exactly the pixel cap is allowed by the guard; one more pixel is not.
    expect(() => assertImageWithinBounds(5000, 4000, 'image/png')).not.toThrow()
    expect(MAX_IMAGE_PIXELS).toBe(20_000_000)
    expect(() => assertImageWithinBounds(5001, 4000, 'image/png')).toThrow(/exceeds the local OCR limit/i)
    expect(() => assertImageWithinBounds(MAX_IMAGE_DIMENSION + 1, 10, 'image/png')).toThrow(/exceeds the local OCR limit/i)
  })

  it('rejects corrupt images, unsupported mime types and empty sources with stable error codes', () => {
    const errorOf = (fn: () => unknown): DesktopExtractError => {
      try {
        fn()
      } catch (error) {
        return error as DesktopExtractError
      }
      throw new Error('expected a DesktopExtractError')
    }
    expect(errorOf(() => decodeImageToGray(Buffer.from('not a png'), 'image/png')).code).toBe('IMAGE_DECODE_FAILED')
    expect(errorOf(() => decodeImageToGray(Buffer.from('not a jpeg'), 'image/jpeg')).code).toBe('IMAGE_DECODE_FAILED')
    expect(errorOf(() => decodeImageToGray(Buffer.from('x'), 'image/webp')).code).toBe('UNSUPPORTED_DESKTOP_FILE')
    expect(errorOf(() => decodeImageToGray(Buffer.alloc(0), 'image/png')).code).toBe('EMPTY_SOURCE_FILE')
  })

  it('round-trips a rendered page through the PNG encoder to prove the fixture pipeline', () => {
    const png = new PNG({ width: 600, height: 200 })
    const small = renderBlocksToGray([{ text: 'GRAND TOTAL 868.00', leftX: 20, y: 40 }], { width: 600, height: 200 })
    png.data = Buffer.from(grayToRgba(small, 600, 200))
    const decoded = decodeImageToGray(PNG.sync.write(png), 'image/png')
    const result = ocrBitmap(decoded)
    expect(result.blocks.map((b) => b.text)).toEqual(['GRAND TOTAL 868.00'])
  })
})

describe('PUR-08 minimal PDF text/image extractor', () => {
  it('extracts positioned text blocks from the committed text-layer PDF fixture', () => {
    const pdf = extractPdf(fx('synthetic-a-text.pdf'))
    expect(pdf.pageCount).toBe(1)
    expect(pdf.hasTextLayer).toBe(true)
    expect(pdf.images).toHaveLength(0)
    expect(pdf.diagnostics).toEqual([])
    expect(pdf.pages[0]).toMatchObject({ pageNumber: 1, width: PAGE_WIDTH, height: PAGE_HEIGHT })
    const blocks = pdf.pages[0].blocks
    expect(blocks.length).toBeGreaterThanOrEqual(33)
    const texts = blocks.map((b) => b.text)
    expect(texts).toEqual(expect.arrayContaining(['TAX INVOICE', 'SUPPLIER: DEMO DISTRIBUTORS', 'INVOICE NO: DSK/2026/0007', 'INVOICE DATE: 22/12/2026', 'DEMO PARA 500', 'DSK-A', '60.00', '672.00', 'GRAND TOTAL', '868.00']))
    const ptr = blocks.find((b) => b.text === '60.00')!
    expect(ptr.bbox.y).toBe(270)
    expect(ptr.bbox.h).toBe(11)
    expect(ptr.bbox.x).toBeGreaterThan(700)
    expect(ptr.bbox.x + ptr.bbox.w / 2).toBeGreaterThan(740)
    expect(ptr.confidence).toBe(1)
    // Text-layer confidence is 1 (the PDF's own text), not an OCR guess.
    expect(blocks.every((b) => b.confidence === 1)).toBe(true)
  })

  it('extracts embedded DeviceGray scanned-page images for the OCR fallback', () => {
    const pdf = extractPdf(fx('synthetic-a-scanned.pdf'))
    expect(pdf.hasTextLayer).toBe(false)
    expect(pdf.textChars).toBe(0)
    expect(pdf.pageCount).toBe(1)
    expect(pdf.images).toHaveLength(1)
    const image = pdf.images[0]
    expect(image).toMatchObject({ width: PAGE_WIDTH, height: PAGE_HEIGHT, filter: 'FlateDecode' })
    const ocr = ocrBitmap({ width: image.width, height: image.height, data: image.gray })
    expect(ocr.blocks).toHaveLength(33)
    expect(ocr.blocks.map((b) => b.text)).toEqual(expect.arrayContaining(['DEMO PARA 500', 'DEMO VITAMIN C', 'GRAND TOTAL']))
  })

  it('handles Tj/TJ/Td/T* text operators, escapes and DCTDecode embedded JPEG images', () => {
    const content = [
      'BT /F1 10 Tf 1 0 0 1 50 700 Tm (HELLO \\(WORLD\\) \\\\) Tj ET',
      'BT /F1 12 Tf 20 600 Td (A) Tj T* (B) Tj ET',
      'BT /F1 6 Tf 20 500 Td [(X) -20 (Y) 10 (Z)] TJ ET',
    ].join('\n')
    const { blocks } = extractTextBlocksFromContent(content, 800)
    expect(blocks.map((b) => b.text)).toEqual(expect.arrayContaining(['HELLO (WORLD) \\', 'A', 'B', 'XYZ']))
    const hello = blocks.find((b) => b.text === 'HELLO (WORLD) \\')!
    expect(hello.bbox.y).toBe(800 - 700 - 8)
    expect(hello.bbox.h).toBe(10)
    expect(hello.bbox.x).toBe(50)

    // Embed the committed JPEG as a DCTDecode image XObject in a minimal PDF.
    const jpeg = fx('synthetic-a.jpg')
    const head = '%PDF-1.4\n'
    const imageObj = `4 0 obj\n<< /Type /XObject /Subtype /Image /Width ${PAGE_WIDTH} /Height ${PAGE_HEIGHT} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode >>\nstream\n`
    const pageObj = `3 0 obj\n<< /Type /Page /Parent 1 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] /Contents 5 0 R >>\nendobj\n`
    const mainObj = `1 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n`
    const contentObj = `5 0 obj\n<< >>\nstream\nq 1 0 0 1 0 0 cm /Im0 Do Q\nendstream\nendobj\n`
    const pdfBytes = Buffer.concat([
      Buffer.from(head, 'latin1'),
      Buffer.from(mainObj, 'latin1'),
      Buffer.from(pageObj, 'latin1'),
      Buffer.from(imageObj, 'latin1'),
      jpeg,
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
      Buffer.from(contentObj, 'latin1'),
      Buffer.from('%%EOF\n', 'latin1'),
    ])
    const pdf = extractPdf(pdfBytes)
    expect(pdf.images).toHaveLength(1)
    expect(pdf.images[0]).toMatchObject({ width: PAGE_WIDTH, height: PAGE_HEIGHT, filter: 'DCTDecode' })
    const ocr = ocrBitmap({ width: pdf.images[0].width, height: pdf.images[0].height, data: pdf.images[0].gray })
    expect(ocr.blocks.some((b) => b.text === 'DEMO PARA 500')).toBe(true)
  })

  it('rejects a FlateDecode decompression bomb with PDF_STREAM_TOO_LARGE (bounded inflate, before allocation)', () => {
    // 25 MB of spaces compresses to a tiny stream; the bound is 24 MB.
    expect(MAX_INFLATED_STREAM_BYTES).toBe(24 * 1024 * 1024)
    expect(MAX_STREAM_BYTES).toBe(8 * 1024 * 1024)
    const bomb = deflateSync(Buffer.alloc(MAX_INFLATED_STREAM_BYTES + 1024 * 1024, 0x20))
    const head = Buffer.from(
      `%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>\nendobj\n4 0 obj\n<< /Filter /FlateDecode /Length ${bomb.length} >>\nstream\n`,
      'latin1',
    )
    const bytes = Buffer.concat([head, bomb, Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1')])
    expect(bytes.length).toBeLessThan(200_000) // tiny input, huge potential output
    const err = thrown(() => extractPdf(bytes))
    expect(err.code).toBe('PDF_STREAM_TOO_LARGE')
    expect(err.retryable).toBe(false)
    expect(err.diagnostics).toMatchObject({ maxInflatedBytes: MAX_INFLATED_STREAM_BYTES })
    expect(err.diagnostics.hint).toMatch(/split|re-export|manual/i)
    expect(err.message).toMatch(/expands beyond/i)
  })

  it('fails safely for non-PDF, encrypted and object-stream PDFs with actionable diagnostics', () => {
    const errorOf = (bytes: Buffer): DesktopExtractError => {
      try {
        extractPdf(bytes)
      } catch (error) {
        return error as DesktopExtractError
      }
      throw new Error('expected a DesktopExtractError')
    }
    const notPdf = errorOf(Buffer.from('this is not a pdf'))
    expect(notPdf.code).toBe('PDF_PARSE_FAILED')
    expect(notPdf.retryable).toBe(false)
    expect(notPdf.diagnostics.hint).toMatch(/manual/i)

    const encrypted = errorOf(Buffer.from('%PDF-1.4\n1 0 obj << /Encrypt 9 0 R >> endobj\n%%EOF\n'))
    expect(encrypted.code).toBe('PDF_ENCRYPTED')
    expect(encrypted.retryable).toBe(false)
    expect(encrypted.diagnostics.hint).toMatch(/password|manual/i)

    // Object-stream PDFs are outside the minimal text extractor: it returns no
    // pages/text with an explicit diagnostic (the job pipeline then reports
    // PDF_NO_TEXT_OR_IMAGE and suggests re-export/manual entry).
    const objectStream = extractPdf(Buffer.from('%PDF-1.4\n1 0 obj << /Type /ObjStm /N 2 >>\nstream\nabc\nendstream\nendobj\n%%EOF\n'))
    expect(objectStream.hasTextLayer).toBe(false)
    expect(objectStream.pageCount).toBe(0)
    expect(objectStream.diagnostics.join(' ')).toMatch(/object streams/i)
  })
})
