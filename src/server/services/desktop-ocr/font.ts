/**
 * Bundled 5×7 bitmap glyphs for the offline desktop OCR fallback (PUR-08).
 *
 * The POC ships a tiny deterministic CPU-only recogniser for clean synthetic
 * invoice layouts rendered from this same glyph set (see
 * tests/fixtures/desktop-ocr). It is NOT a replacement for a trained printed-
 * invoice OCR model (ML Kit / Tesseract / Windows OCR): real scanned invoices
 * with arbitrary fonts remain unverified and are flagged for review/manual
 * entry. Keeping the font in one module means the fixture renderer and the
 * recogniser can never drift apart.
 *
 * Supported characters: A–Z, 0–9, space and `. / - : % &`. Lowercase input is
 * upper-cased by the renderer; unsupported characters are rendered as `?`.
 */
export const GLYPH_WIDTH = 5
export const GLYPH_HEIGHT = 7

const RAW: Record<string, string[]> = {
  A: ['.###.', '#...#', '#...#', '#####', '#...#', '#...#', '#...#'],
  B: ['####.', '#...#', '#...#', '####.', '#...#', '#...#', '####.'],
  C: ['.###.', '#...#', '#....', '#....', '#....', '#...#', '.###.'],
  D: ['####.', '#...#', '#...#', '#...#', '#...#', '#...#', '####.'],
  E: ['#####', '#....', '#....', '####.', '#....', '#....', '#####'],
  F: ['#####', '#....', '#....', '####.', '#....', '#....', '#....'],
  G: ['.###.', '#...#', '#....', '#.###', '#...#', '#...#', '.###.'],
  H: ['#...#', '#...#', '#...#', '#####', '#...#', '#...#', '#...#'],
  I: ['.###.', '..#..', '..#..', '..#..', '..#..', '..#..', '.###.'],
  J: ['..###', '...#.', '...#.', '...#.', '...#.', '#..#.', '.##..'],
  K: ['#...#', '#..#.', '#.#..', '##...', '#.#..', '#..#.', '#...#'],
  L: ['#....', '#....', '#....', '#....', '#....', '#....', '#####'],
  M: ['#...#', '##.##', '#.#.#', '#.#.#', '#...#', '#...#', '#...#'],
  N: ['#...#', '##..#', '#.#.#', '#..##', '#...#', '#...#', '#...#'],
  O: ['.###.', '#...#', '#...#', '#...#', '#...#', '#...#', '.###.'],
  P: ['####.', '#...#', '#...#', '####.', '#....', '#....', '#....'],
  Q: ['.###.', '#...#', '#...#', '#...#', '#.#.#', '#..#.', '.##.#'],
  R: ['####.', '#...#', '#...#', '####.', '#.#..', '#..#.', '#...#'],
  S: ['.####', '#....', '#....', '.###.', '....#', '....#', '####.'],
  T: ['#####', '..#..', '..#..', '..#..', '..#..', '..#..', '..#..'],
  U: ['#...#', '#...#', '#...#', '#...#', '#...#', '#...#', '.###.'],
  V: ['#...#', '#...#', '#...#', '#...#', '#...#', '.#.#.', '..#..'],
  W: ['#...#', '#...#', '#...#', '#.#.#', '#.#.#', '#.#.#', '.#.#.'],
  X: ['#...#', '#...#', '.#.#.', '..#..', '.#.#.', '#...#', '#...#'],
  Y: ['#...#', '#...#', '.#.#.', '..#..', '..#..', '..#..', '..#..'],
  Z: ['#####', '....#', '...#.', '..#..', '.#...', '#....', '#####'],
  '0': ['.###.', '#...#', '#..##', '#.#.#', '##..#', '#...#', '.###.'],
  '1': ['..#..', '.##..', '..#..', '..#..', '..#..', '..#..', '.###.'],
  '2': ['.###.', '#...#', '....#', '...#.', '..#..', '.#...', '#####'],
  '3': ['####.', '....#', '....#', '.###.', '....#', '....#', '####.'],
  '4': ['...#.', '..##.', '.#.#.', '#..#.', '#####', '...#.', '...#.'],
  '5': ['#####', '#....', '####.', '....#', '....#', '#...#', '.###.'],
  '6': ['.###.', '#....', '#....', '####.', '#...#', '#...#', '.###.'],
  '7': ['#####', '....#', '...#.', '..#..', '.#...', '.#...', '.#...'],
  '8': ['.###.', '#...#', '#...#', '.###.', '#...#', '#...#', '.###.'],
  '9': ['.###.', '#...#', '#...#', '.####', '....#', '....#', '.###.'],
  '.': ['.....', '.....', '.....', '.....', '.....', '.##..', '.##..'],
  '/': ['....#', '....#', '...#.', '..#..', '.#...', '#....', '#....'],
  '-': ['.....', '.....', '.....', '#####', '.....', '.....', '.....'],
  ':': ['.....', '.##..', '.##..', '.....', '.##..', '.##..', '.....'],
  '%': ['##..#', '##.#.', '...#.', '..#..', '.#...', '.#.##', '#..##'],
  '&': ['.##..', '#..#.', '#.#..', '.#...', '#.#.#', '#..#.', '.##.#'],
}

export interface GlyphPattern {
  char: string
  /** 7 rows × 5 columns of '#' (ink) / '.' (paper). */
  rows: string[]
  /** 35-bit row-major mask; bit 30..0 (row 0 is most significant). */
  bits: number
}

function toBits(rows: string[]): number {
  let bits = 0
  for (const row of rows) {
    for (const ch of row) bits = (bits << 1) | (ch === '#' ? 1 : 0)
  }
  return bits >>> 0
}

export const BITMAP_FONT: readonly GlyphPattern[] = Object.entries(RAW).map(([char, rows]) => {
  if (rows.length !== GLYPH_HEIGHT || rows.some((r) => r.length !== GLYPH_WIDTH)) {
    throw new Error(`Invalid bitmap glyph for "${char}"`)
  }
  return { char, rows, bits: toBits(rows) }
})

export const BITMAP_FONT_BY_CHAR: ReadonlyMap<string, GlyphPattern> = new Map(BITMAP_FONT.map((g) => [g.char, g]))

/** Character advance in font cells (5 glyph columns + 1 spacing column). */
export const CHAR_ADVANCE_CELLS = 6
export const SPACE_ADVANCE_CELLS = 3
/** Horizontal gap (in font cells) between glyphs of the same text block. */
export const WORD_GAP_CELLS = 4

export function normalizeBitmapText(text: string): string {
  return String(text ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9./:\-%&\s]/g, '?')
    .replace(/\s+/g, ' ')
    .trim()
}
