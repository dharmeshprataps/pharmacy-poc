/**
 * Minimal, dependency-free PDF text/image extractor for the desktop fallback
 * (PUR-08). It is intentionally small and bounded: it reads classic indirect
 * objects, FlateDecode streams and the common text-showing operators
 * (`BT/ET`, `Tf`, `Tm`, `Td`, `TD`, `T*`, `Tj`, `TJ`, `'`, `"`). Text is decoded
 * as PDFDocEncoding/latin1; subset/CID fonts, xref streams/object streams,
 * encryption and vector-only diagrams are NOT supported — those documents fail
 * with an actionable diagnostic and can be retried through the local bitmap
 * OCR fallback (embedded image XObjects) or entered manually.
 *
 * Coordinates: page user-space units converted to a top-left origin
 * (`y = pageHeight − baseline − 0.8·fontSize`), so the shared supplier-table
 * parser can cluster rows/columns exactly like camera/Android OCR blocks.
 * Text-layer blocks carry confidence 1.0 (they are the PDF's own text, not a
 * recognition guess); images run through the CPU bitmap OCR engine instead.
 */
import { inflateSync } from 'node:zlib'
import { DesktopExtractError } from './errors'
import { decodeImageToGray, MAX_IMAGE_PIXELS } from './bitmap'

export const PDF_TEXT_ENGINE_VERSION = 'pdf-text-v1'

export interface PdfTextBlock {
  text: string
  bbox: { x: number; y: number; w: number; h: number }
  confidence: number
}

export interface PdfPage {
  pageNumber: number
  width: number
  height: number
  blocks: PdfTextBlock[]
}

export interface PdfImage {
  pageNumber: number
  width: number
  height: number
  gray: Uint8Array
  filter: string
}

export interface PdfExtractionResult {
  pages: PdfPage[]
  images: PdfImage[]
  diagnostics: string[]
  textChars: number
  pageCount: number
  hasTextLayer: boolean
  encrypted: boolean
}

interface PdfObject {
  id: number
  gen: number
  dict: string
  stream?: Buffer
}

const MAX_OBJECTS = 5000
/** Largest compressed stream slice read from the (≤ 8 MB) source file. */
export const MAX_STREAM_BYTES = 8 * 1024 * 1024
/** Inflated (decompressed) stream bound: a small Flate stream can expand to
 * gigabytes; `inflateSync(..., {maxOutputLength})` rejects it before allocation. */
export const MAX_INFLATED_STREAM_BYTES = 24 * 1024 * 1024

function sliceStream(bytes: Buffer, start: number, end: number): Buffer {
  return bytes.subarray(start, end)
}

/** Parse indirect objects out of a PDF buffer (classic xref form). */
function readObjects(bytes: Buffer, text: string): { objects: Map<number, PdfObject>; diagnostics: string[] } {
  const objects = new Map<number, PdfObject>()
  const diagnostics: string[] = []
  const re = /(\d+)\s+(\d+)\s+obj\b/g
  let match: RegExpExecArray | null
  let count = 0
  while ((match = re.exec(text)) !== null) {
    count += 1
    if (count > MAX_OBJECTS) {
      diagnostics.push(`PDF has more than ${MAX_OBJECTS} objects; larger documents must be split before extraction`)
      break
    }
    const id = Number(match[1])
    const gen = Number(match[2])
    const bodyStart = match.index + match[0].length
    const endobj = text.indexOf('endobj', bodyStart)
    const nextObj = text.indexOf('endobj', bodyStart + 1)
    void nextObj
    let segmentEnd = endobj >= 0 ? endobj : Math.min(text.length, bodyStart + 2_000_000)
    const streamIdx = text.indexOf('stream', bodyStart)
    let dict = text.slice(bodyStart, segmentEnd)
    let stream: Buffer | undefined
    if (streamIdx >= 0 && streamIdx < segmentEnd) {
      // `stream` must be followed by CRLF or LF.
      const after = text.slice(streamIdx + 6, streamIdx + 9)
      const prefix = after.startsWith('\r\n') ? 2 : after.startsWith('\n') ? 1 : after.startsWith('\r') ? 1 : 0
      if (prefix > 0) {
        const dictPart = text.slice(bodyStart, streamIdx)
        let dataStart = streamIdx + 6 + prefix
        let dataEnd = -1
        const lenMatch = /\/Length\s+(\d+)(?!\s+\d+\s+R)/.exec(dictPart)
        if (lenMatch) {
          const length = Number(lenMatch[1])
          if (Number.isFinite(length) && length >= 0 && dataStart + length <= bytes.length) {
            const candidateEnd = dataStart + length
            // Verify `endstream` follows (allow whitespace).
            const tail = text.slice(candidateEnd, candidateEnd + 24)
            if (/^\s*endstream/.test(tail)) dataEnd = candidateEnd
          }
        }
        if (dataEnd < 0) {
          const endstream = text.indexOf('endstream', dataStart)
          if (endstream >= 0) {
            dataEnd = endstream
            // Trim the EOL immediately before `endstream`.
            if (dataEnd > dataStart && text[dataEnd - 1] === '\n') dataEnd -= 1
            if (dataEnd > dataStart && text[dataEnd - 1] === '\r') dataEnd -= 1
          }
        }
        if (dataEnd >= dataStart && dataEnd - dataStart <= MAX_STREAM_BYTES) {
          stream = sliceStream(bytes, dataStart, dataEnd)
          dict = dictPart
          const endstream = text.indexOf('endstream', dataEnd)
          if (endstream >= 0) {
            const e = text.indexOf('endobj', endstream)
            if (e >= 0) segmentEnd = e
          }
        }
      }
    }
    if (!objects.has(id)) objects.set(id, { id, gen, dict, stream })
  }
  return { objects, diagnostics }
}

function hasFilter(dict: string, filter: string): boolean {
  const m = /\/Filter\s*(\[[^\]]*\]|\/[A-Za-z0-9]+)/.exec(dict)
  if (!m) return false
  return new RegExp(`/${filter}\\b`).test(m[1])
}

function streamBytes(obj: PdfObject): Buffer | null {
  if (!obj.stream) return null
  if (hasFilter(obj.dict, 'FlateDecode')) {
    try {
      return inflateSync(obj.stream, { maxOutputLength: MAX_INFLATED_STREAM_BYTES })
    } catch (error) {
      const anyErr = error as { code?: string; message?: string }
      if (anyErr?.code === 'ERR_BUFFER_TOO_LARGE' || /maxOutputLength|larger than|Cannot create a Buffer/i.test(String(anyErr?.message ?? ''))) {
        throw new DesktopExtractError(
          'PDF_STREAM_TOO_LARGE',
          `A compressed PDF stream expands beyond the ${(MAX_INFLATED_STREAM_BYTES / 1024 / 1024).toFixed(0)} MB local extraction limit.`,
          { maxInflatedBytes: MAX_INFLATED_STREAM_BYTES, hint: 'Split or re-export the PDF, or enter the bill manually.' },
          false,
        )
      }
      return null
    }
  }
  if (/\/Filter\b/.test(obj.dict)) return null
  return obj.stream
}

function decodePdfString(raw: string): string {
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (ch !== '\\') {
      out += ch
      continue
    }
    const next = raw[i + 1]
    i += 1
    if (next === undefined) break
    if (next === 'n') out += '\n'
    else if (next === 'r') out += '\r'
    else if (next === 't') out += '\t'
    else if (next === 'b') out += '\b'
    else if (next === 'f') out += '\f'
    else if (next === '(' || next === ')' || next === '\\') out += next
    else if (next === '\n') {
      /* line continuation */
    } else if (next === '\r') {
      if (raw[i + 1] === '\n') i += 1
    } else if (/[0-7]/.test(next)) {
      let oct = next
      for (let k = 0; k < 2 && i + 1 < raw.length && /[0-7]/.test(raw[i + 1]); k++) {
        oct += raw[++i]
      }
      out += String.fromCharCode(parseInt(oct, 8))
    } else out += next
  }
  return out
}

function decodeHexString(raw: string): string {
  const hex = raw.replace(/[^0-9a-fA-F]/g, '')
  const padded = hex.length % 2 === 0 ? hex : `${hex}0`
  const bytes: number[] = []
  for (let i = 0; i < padded.length; i += 2) bytes.push(parseInt(padded.slice(i, i + 2), 16))
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = ''
    for (let i = 2; i + 1 < bytes.length; i += 2) out += String.fromCharCode((bytes[i] << 8) | bytes[i + 1])
    return out
  }
  return bytes.map((b) => String.fromCharCode(b)).join('')
}

interface ContentToken {
  type: 'string' | 'number' | 'name' | 'arrayStart' | 'arrayEnd' | 'operator' | 'dictStart' | 'dictEnd'
  value?: string | number
}

function tokenizeContent(content: string): ContentToken[] {
  const tokens: ContentToken[] = []
  let i = 0
  const n = content.length
  const isWs = (c: string) => c === ' ' || c === '\n' || c === '\r' || c === '\t' || c === '\f' || c === '\0'
  const isDelim = (c: string) => c === '(' || c === ')' || c === '<' || c === '>' || c === '[' || c === ']' || c === '/' || c === '%' || isWs(c)
  while (i < n) {
    const ch = content[i]
    if (isWs(ch)) {
      i += 1
      continue
    }
    if (ch === '%') {
      while (i < n && content[i] !== '\n' && content[i] !== '\r') i += 1
      continue
    }
    if (ch === '(') {
      let depth = 1
      let raw = ''
      i += 1
      while (i < n && depth > 0) {
        const c = content[i]
        if (c === '\\') {
          raw += c + (content[i + 1] ?? '')
          i += 2
          continue
        }
        if (c === '(') depth += 1
        else if (c === ')') {
          depth -= 1
          if (depth === 0) {
            i += 1
            break
          }
        }
        raw += c
        i += 1
      }
      tokens.push({ type: 'string', value: decodePdfString(raw) })
      continue
    }
    if (ch === '<') {
      if (content[i + 1] === '<') {
        tokens.push({ type: 'dictStart' })
        i += 2
        continue
      }
      const end = content.indexOf('>', i + 1)
      const raw = end >= 0 ? content.slice(i + 1, end) : ''
      tokens.push({ type: 'string', value: decodeHexString(raw) })
      i = end >= 0 ? end + 1 : n
      continue
    }
    if (ch === '>') {
      if (content[i + 1] === '>') {
        tokens.push({ type: 'dictEnd' })
        i += 2
      } else i += 1
      continue
    }
    if (ch === '[') {
      tokens.push({ type: 'arrayStart' })
      i += 1
      continue
    }
    if (ch === ']') {
      tokens.push({ type: 'arrayEnd' })
      i += 1
      continue
    }
    if (ch === '/') {
      let j = i + 1
      while (j < n && !isDelim(content[j])) j += 1
      tokens.push({ type: 'name', value: content.slice(i + 1, j) })
      i = j
      continue
    }
    if (ch === '+' || ch === '-' || ch === '.' || (ch >= '0' && ch <= '9')) {
      let j = i + 1
      while (j < n && /[0-9.]/.test(content[j])) j += 1
      const num = Number(content.slice(i, j))
      tokens.push({ type: 'number', value: Number.isFinite(num) ? num : 0 })
      i = j
      continue
    }
    // Operator (letters, quotes, star, digits are consumed above).
    let j = i + 1
    while (j < n && !isDelim(content[j]) && !/[0-9+\-.]/.test(content[j])) j += 1
    tokens.push({ type: 'operator', value: content.slice(i, j) })
    i = j
  }
  return tokens
}

interface TextState {
  tm: { e: number; f: number }
  tlm: { e: number; f: number }
  fontSize: number
  leading: number
}

/** Extract positioned text blocks from a page content stream. */
export function extractTextBlocksFromContent(content: string, pageHeight: number): { blocks: PdfTextBlock[]; diagnostics: string[] } {
  const tokens = tokenizeContent(content)
  const blocks: PdfTextBlock[] = []
  const diagnostics: string[] = []
  const state: TextState = { tm: { e: 0, f: 0 }, tlm: { e: 0, f: 0 }, fontSize: 12, leading: 0 }
  const stack: ContentToken[] = []
  let inText = false

  const show = (text: string): void => {
    const clean = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/\s+/g, ' ').trim()
    if (!clean) return
    const width = Math.max(1, clean.length * state.fontSize * 0.56)
    const x = state.tm.e
    const yTop = pageHeight - state.tm.f - state.fontSize * 0.8
    blocks.push({
      text: clean,
      bbox: { x: Math.round(x), y: Math.round(yTop), w: Math.round(width), h: Math.round(state.fontSize) },
      confidence: 1,
    })
    state.tm.e += width
  }

  for (const token of tokens) {
    if (token.type !== 'operator') {
      stack.push(token)
      continue
    }
    const op = String(token.value ?? '')
    const take = (): ContentToken[] => stack.splice(0, stack.length)
    if (op === 'BT') {
      inText = true
      state.tm = { e: 0, f: 0 }
      state.tlm = { e: 0, f: 0 }
    } else if (op === 'ET') {
      inText = false
    } else if (op === 'Tf') {
      const args = take()
      const size = args.find((a) => a.type === 'number')
      if (size && typeof size.value === 'number' && size.value > 0) state.fontSize = Math.min(200, Math.max(1, size.value))
    } else if (op === 'Tm') {
      const nums = take().filter((a) => a.type === 'number').map((a) => Number(a.value))
      if (nums.length >= 6) {
        state.tm = { e: nums[4], f: nums[5] }
        state.tlm = { e: nums[4], f: nums[5] }
      }
    } else if (op === 'Td' || op === 'TD') {
      const nums = take().filter((a) => a.type === 'number').map((a) => Number(a.value))
      if (nums.length >= 2) {
        if (op === 'TD') state.leading = -nums[1]
        state.tlm = { e: state.tlm.e + nums[0], f: state.tlm.f + nums[1] }
        state.tm = { ...state.tlm }
      }
    } else if (op === 'T*') {
      take()
      state.tlm = { e: state.tlm.e, f: state.tlm.f - state.leading }
      state.tm = { ...state.tlm }
    } else if (op === 'Tj' || op === "'" || op === '"') {
      const args = take()
      if (op !== 'Tj') {
        state.tlm = { e: state.tlm.e, f: state.tlm.f - state.leading }
        state.tm = { ...state.tlm }
      }
      const str = args.filter((a) => a.type === 'string').map((a) => String(a.value ?? '')).join('')
      if (inText) show(str)
      else diagnostics.push('text shown outside BT/ET was ignored')
    } else if (op === 'TJ') {
      const args = take()
      // Concatenate strings between array markers; ignore kerning numbers.
      let text = ''
      for (const a of args) {
        if (a.type === 'string') text += String(a.value ?? '')
      }
      if (inText) show(text)
    } else {
      take()
    }
  }
  return { blocks, diagnostics: [...new Set(diagnostics)].slice(0, 10) }
}

function decodeImageXObject(obj: PdfObject, pageNumber: number): { image: PdfImage | null; diagnostic?: string } {
  const dict = obj.dict
  const widthMatch = /\/Width\s+(\d+)/.exec(dict)
  const heightMatch = /\/Height\s+(\d+)/.exec(dict)
  const bitsMatch = /\/BitsPerComponent\s+(\d+)/.exec(dict)
  const csMatch = /\/ColorSpace\s*\/([A-Za-z0-9]+)/.exec(dict)
  if (!widthMatch || !heightMatch) return { image: null, diagnostic: 'image XObject without Width/Height' }
  const width = Number(widthMatch[1])
  const height = Number(heightMatch[1])
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1 || width * height > MAX_IMAGE_PIXELS) {
    return { image: null, diagnostic: `image XObject has unsupported dimensions ${width}×${height}` }
  }
  const bits = bitsMatch ? Number(bitsMatch[1]) : 8
  const colorspace = csMatch ? csMatch[1] : 'DeviceGray'

  if (hasFilter(dict, 'DCTDecode')) {
    if (!obj.stream) return { image: null, diagnostic: 'DCTDecode image has no stream' }
    try {
      const gray = decodeImageToGray(Buffer.from(obj.stream), 'image/jpeg')
      return { image: { pageNumber, width: gray.width, height: gray.height, gray: gray.data, filter: 'DCTDecode' } }
    } catch (error) {
      if (error instanceof DesktopExtractError) throw error
      return { image: null, diagnostic: `embedded JPEG could not be decoded: ${String((error as Error)?.message ?? error).slice(0, 120)}` }
    }
  }
  if (/\/Filter\b/.test(dict) && !hasFilter(dict, 'FlateDecode')) {
    const filter = /\/Filter\s*(\[[^\]]*\]|\/[A-Za-z0-9]+)/.exec(dict)?.[1] ?? 'unknown'
    return { image: null, diagnostic: `embedded image filter ${filter} is not supported` }
  }
  if (colorspace !== 'DeviceGray' && colorspace !== 'DeviceRGB') {
    return { image: null, diagnostic: `embedded image colour space /${colorspace} is not supported` }
  }
  if (bits !== 8 && bits !== 1) return { image: null, diagnostic: `embedded image bits-per-component ${bits} is not supported` }
  let raw: Buffer | null
  try {
    raw = streamBytes(obj)
  } catch (error) {
    if (error instanceof DesktopExtractError) throw error
    raw = null
  }
  if (!raw) return { image: null, diagnostic: 'embedded image stream could not be decoded (FlateDecode)' }
  const gray = new Uint8Array(width * height)
  try {
    if (bits === 1) {
      if (colorspace !== 'DeviceGray') return { image: null, diagnostic: '1-bit image must be DeviceGray' }
      const rowBytes = Math.ceil(width / 8)
      if (raw.length < rowBytes * height) return { image: null, diagnostic: '1-bit image stream is shorter than its dimensions' }
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const byte = raw[y * rowBytes + (x >> 3)] ?? 0
          const bit = (byte >> (7 - (x & 7))) & 1
          // PDF DeviceGray 1-bit: 0 = black, 1 = white.
          gray[y * width + x] = bit ? 255 : 0
        }
      }
    } else if (colorspace === 'DeviceGray') {
      if (raw.length < width * height) return { image: null, diagnostic: 'grayscale image stream is shorter than its dimensions' }
      gray.set(raw.subarray(0, width * height))
    } else {
      if (raw.length < width * height * 3) return { image: null, diagnostic: 'RGB image stream is shorter than its dimensions' }
      for (let i = 0, p = 0; i < gray.length; i++, p += 3) {
        gray[i] = Math.round(0.299 * (raw[p] ?? 255) + 0.587 * (raw[p + 1] ?? 255) + 0.114 * (raw[p + 2] ?? 255))
      }
    }
  } catch (error) {
    return { image: null, diagnostic: `embedded image could not be decoded: ${String((error as Error)?.message ?? error).slice(0, 120)}` }
  }
  return { image: { pageNumber, width, height, gray, filter: 'FlateDecode' } }
}

function findPages(objects: Map<number, PdfObject>): Array<{ id: number; obj: PdfObject }> {
  const pages: Array<{ id: number; obj: PdfObject }> = []
  for (const obj of objects.values()) {
    if (/\/Type\s*\/Page(?![A-Za-z])/.test(obj.dict)) pages.push({ id: obj.id, obj })
  }
  pages.sort((a, b) => a.id - b.id)
  return pages
}

/**
 * Parse a PDF and return positioned text blocks per page + decodable embedded
 * images (for the bitmap OCR fallback). Throws DesktopExtractError for
 * non-PDF, encrypted or structurally unsupported documents.
 */
export function extractPdf(bytes: Buffer): PdfExtractionResult {
  if (bytes.length < 8) {
    throw new DesktopExtractError('PDF_PARSE_FAILED', 'The PDF file is empty or truncated', { sizeBytes: bytes.length, hint: 'Choose the original PDF invoice, re-export it, or enter the bill manually.' }, false)
  }
  const text = bytes.toString('latin1')
  if (!text.slice(0, 1024).includes('%PDF-')) {
    throw new DesktopExtractError('PDF_PARSE_FAILED', 'The file does not look like a PDF document (missing %PDF header)', { hint: 'Choose a PDF invoice, re-export it, or enter the bill manually.' }, false)
  }
  if (/\/Encrypt\b/.test(text)) {
    throw new DesktopExtractError('PDF_ENCRYPTED', 'This PDF is encrypted/password-protected and cannot be read locally', { hint: 'Remove the PDF password or enter the bill manually.' }, false)
  }
  const { objects, diagnostics } = readObjects(bytes, text)
  if (objects.size === 0) {
    throw new DesktopExtractError('PDF_PARSE_FAILED', 'No PDF objects could be read. The file may be damaged or use an unsupported PDF structure.', { hint: 'Re-export the PDF or enter the bill manually.' }, true)
  }
  const looksObjectStream = [...objects.values()].some((o) => /\/Type\s*\/ObjStm/.test(o.dict))
  const pages = findPages(objects)
  const pageResults: PdfPage[] = []
  const pageHeights: number[] = []
  if (pages.length === 0) {
    diagnostics.push(looksObjectStream ? 'PDF uses compressed object streams (unsupported by the minimal text extractor)' : 'PDF has no /Type /Page objects readable by the minimal text extractor')
  }
  pages.forEach((page, index) => {
    const boxMatch = /\/MediaBox\s*\[\s*(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s*\]/.exec(page.obj.dict)
    let width = 595
    let height = 842
    if (boxMatch) {
      width = Math.abs(Number(boxMatch[3]) - Number(boxMatch[1])) || width
      height = Math.abs(Number(boxMatch[4]) - Number(boxMatch[2])) || height
    }
    pageHeights.push(height)
    let contentIds: number[] = []
    const contentsMatch = /\/Contents\s*(\[[^\]]*\]|\d+\s+\d+\s+R)/.exec(page.obj.dict)
    if (contentsMatch) {
      const refs = contentsMatch[1].match(/(\d+)\s+\d+\s+R/g) ?? []
      contentIds = refs.map((r) => Number(r.split(/\s+/)[0]))
    }
    const blocks: PdfTextBlock[] = []
    for (const contentId of contentIds) {
      const obj = objects.get(contentId)
      if (!obj) continue
      let content: Buffer | null = null
      try {
        content = streamBytes(obj)
      } catch (error) {
        if (error instanceof DesktopExtractError) throw error
        content = null
      }
      if (!content) {
        diagnostics.push(`page ${index + 1} content stream ${contentId} could not be decoded (unsupported filter)`)
        continue
      }
      const result = extractTextBlocksFromContent(content.toString('latin1'), height)
      blocks.push(...result.blocks)
      for (const d of result.diagnostics) diagnostics.push(`page ${index + 1}: ${d}`)
    }
    pageResults.push({ pageNumber: index + 1, width, height, blocks })
  })

  // Embedded raster images (for scanned-PDF OCR fallback).
  const images: PdfImage[] = []
  const imageDiagnostics = new Set<string>()
  const imageObjects = [...objects.values()].filter((o) => /\/Subtype\s*\/Image\b/.test(o.dict)).sort((a, b) => a.id - b.id)
  imageObjects.forEach((obj, index) => {
    const { image, diagnostic } = decodeImageXObject(obj, Math.min(index + 1, Math.max(1, pageResults.length)))
    if (image) images.push(image)
    else if (diagnostic && imageDiagnostics.size < 8) imageDiagnostics.add(diagnostic)
  })
  for (const d of imageDiagnostics) diagnostics.push(d)

  const textChars = pageResults.reduce((sum, p) => sum + p.blocks.reduce((s, b) => s + b.text.length, 0), 0)
  return {
    pages: pageResults,
    images,
    diagnostics: [...new Set(diagnostics)].slice(0, 20),
    textChars,
    pageCount: pageResults.length,
    hasTextLayer: textChars > 0,
    encrypted: false,
  }
}
