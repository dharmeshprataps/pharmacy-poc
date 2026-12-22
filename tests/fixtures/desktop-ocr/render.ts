/**
 * Synthetic invoice page renderer used by the PUR-08 fixture generator and
 * tests. Draws positioned text with the same bundled 5×7 glyph set the local
 * bitmap OCR recogniser knows — these are deterministic SYNTHETIC fixtures,
 * not photographs and not a claim about real invoice/scanner accuracy.
 */
import { BITMAP_FONT_BY_CHAR, GLYPH_WIDTH, GLYPH_HEIGHT, CHAR_ADVANCE_CELLS, SPACE_ADVANCE_CELLS } from '../../../src/server/services/desktop-ocr/font'

export const BITMAP_SCALE = 2
export const PAGE_WIDTH = 1400
export const PAGE_HEIGHT = 900

export interface RenderBlock {
  text: string
  /** Centre x (px); preferred for table cells. */
  centerX?: number
  /** Left x (px); used for meta lines. */
  leftX?: number
  y: number
  /** Ink luminance (0 = black, 232 = too faded for the threshold); default 0. */
  ink?: number
}

function glyphAdvancePx(ch: string): number {
  return (ch === ' ' ? SPACE_ADVANCE_CELLS : CHAR_ADVANCE_CELLS) * BITMAP_SCALE
}

export function measureBlockWidth(text: string): number {
  let cursor = 0
  let lastEnd = 0
  for (const ch of text.toUpperCase()) {
    if (ch === ' ') {
      cursor += SPACE_ADVANCE_CELLS * BITMAP_SCALE
      continue
    }
    lastEnd = cursor + GLYPH_WIDTH * BITMAP_SCALE
    cursor += glyphAdvancePx(ch)
  }
  return lastEnd
}

export function renderBlocksToGray(blocks: RenderBlock[], options: { width?: number; height?: number; defaultInk?: number } = {}): Uint8Array {
  const width = options.width ?? PAGE_WIDTH
  const height = options.height ?? PAGE_HEIGHT
  const gray = new Uint8Array(width * height).fill(255)
  const defaultInk = options.defaultInk ?? 0
  for (const block of blocks) {
    const text = block.text.toUpperCase()
    const totalWidth = measureBlockWidth(text)
    let cursor = block.centerX !== undefined ? Math.round(block.centerX - totalWidth / 2) : (block.leftX ?? 40)
    const ink = block.ink ?? defaultInk
    for (const ch of text) {
      if (ch === ' ') {
        cursor += SPACE_ADVANCE_CELLS * BITMAP_SCALE
        continue
      }
      const glyph = BITMAP_FONT_BY_CHAR.get(ch)
      if (!glyph) {
        cursor += CHAR_ADVANCE_CELLS * BITMAP_SCALE
        continue
      }
      for (let row = 0; row < GLYPH_HEIGHT; row++) {
        for (let col = 0; col < GLYPH_WIDTH; col++) {
          if (glyph.rows[row][col] !== '#') continue
          for (let dy = 0; dy < BITMAP_SCALE; dy++) {
            for (let dx = 0; dx < BITMAP_SCALE; dx++) {
              const x = cursor + col * BITMAP_SCALE + dx
              const y = block.y + row * BITMAP_SCALE + dy
              if (x >= 0 && x < width && y >= 0 && y < height) gray[y * width + x] = ink
            }
          }
        }
      }
      cursor += CHAR_ADVANCE_CELLS * BITMAP_SCALE
    }
  }
  return gray
}

export function grayToRgba(gray: Uint8Array, width: number, height: number): Uint8Array {
  const rgba = new Uint8Array(width * height * 4)
  for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
    rgba[p] = gray[i]
    rgba[p + 1] = gray[i]
    rgba[p + 2] = gray[i]
    rgba[p + 3] = 255
  }
  return rgba
}
