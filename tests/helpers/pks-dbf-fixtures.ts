/**
 * Synthetic PKS-shaped DBF/ZIP fixture builder for ON-04 tests and UI capture.
 * Every value is fictional (Synthetic Company One / Synthetic Walk In / BATCH-A …); no real
 * backup rows or identifiers from the owner's PKS data are used here.
 */
import { deflateRawSync } from 'node:zlib'

export interface DbfFieldDef {
  name: string
  type: 'C' | 'N' | 'F' | 'D' | 'L'
  length: number
  decimals?: number
}

export type DbfRow = { __deleted?: boolean; __raw?: Record<string, string>; [key: string]: unknown }

export function buildDbf(options: { fields: DbfFieldDef[]; rows: DbfRow[]; version?: number; languageDriver?: number }): Buffer {
  const version = options.version ?? 0x03
  const languageDriver = options.languageDriver ?? 0
  const { fields, rows } = options
  const headerLength = 32 + fields.length * 32 + 1
  const recordLength = 1 + fields.reduce((acc, field) => acc + field.length, 0)
  const out = Buffer.alloc(headerLength + rows.length * recordLength + 1)
  out[0] = version
  out[1] = 126
  out[2] = 1
  out[3] = 1
  out.writeUInt32LE(rows.length, 4)
  out.writeUInt16LE(headerLength, 8)
  out.writeUInt16LE(recordLength, 10)
  out[29] = languageDriver
  let cursor = 32
  for (const field of fields) {
    out.write(field.name.slice(0, 11), cursor, 'ascii')
    out[cursor + 11] = field.type.charCodeAt(0)
    out[cursor + 16] = field.length
    out[cursor + 17] = field.decimals ?? 0
    cursor += 32
  }
  out[cursor] = 0x0d
  let recordOffset = headerLength
  for (const row of rows) {
    out[recordOffset] = row.__deleted ? 0x2a : 0x20
    let fieldOffset = recordOffset + 1
    for (const field of fields) {
      const rawValue = row[field.name]
      const rawOverride = row.__raw && Object.prototype.hasOwnProperty.call(row.__raw, field.name) ? row.__raw[field.name] : undefined
      let text: string
      if (rawOverride !== undefined) text = String(rawOverride)
      else if (rawValue === null || rawValue === undefined) text = ''
      else if (field.type === 'D') {
        const compact = String(rawValue).replace(/-/g, '')
        text = compact.length === 8 ? compact : ''.padEnd(field.length, ' ')
      } else if (field.type === 'N' || field.type === 'F') {
        const decimals = field.decimals ?? 0
        const num = Number(rawValue)
        text = Number.isFinite(num) ? num.toFixed(decimals) : String(rawValue)
        text = text.padStart(field.length, ' ')
      } else if (field.type === 'L') {
        text = rawValue === true || rawValue === 'T' || rawValue === 'true' ? 'T' : rawValue === false || rawValue === 'F' ? 'F' : '?'
      } else {
        text = String(rawValue)
      }
      // latin1 keeps deliberate CP1252/0x80 synthetic bytes intact for the encoding-exception test.
      Buffer.from(text, 'latin1').copy(out, fieldOffset, 0, Math.min(field.length, Buffer.byteLength(text, 'latin1')))
      fieldOffset += field.length
    }
    recordOffset += recordLength
  }
  out[recordOffset] = 0x1a
  return out
}

// CRC32 (same polynomial as the production preflight reader; independent copy keeps the fixture builder self-contained).
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()
function crc32(bytes: Buffer): number {
  let crc = 0xffffffff
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}
function dosDate(year: number, month: number, day: number): { date: number; time: number } {
  return { date: ((year - 1980) << 9) | (month << 5) | day, time: 0 }
}

export interface ZipEntry {
  name: string
  data: Buffer
  /** ISO date for entry metadata (defaults to the fixture backup date). */
  modifiedDate?: string
  /** Force store (0) or deflate (8). */
  method?: 0 | 8
}

/** Minimal ZIP writer (store or deflate) used only to generate synthetic test archives. */
export function buildZip(entries: ZipEntry[], backupDate = '2026-12-21'): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8')
    const data = entry.data
    const method = entry.method ?? 8
    const compressed = method === 8 ? deflateRawSync(data) : data
    const crc = crc32(data)
    const [year, month, day] = (entry.modifiedDate ?? backupDate).split('-').map(Number)
    const { date, time } = dosDate(year, month, day)
    const local = Buffer.alloc(30 + name.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(time, 10)
    local.writeUInt16LE(date, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    name.copy(local, 30)
    locals.push(local, compressed)
    const central = Buffer.alloc(46 + name.length)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(0x031e, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt16LE(time, 12)
    central.writeUInt16LE(date, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(compressed.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)
    name.copy(central, 46)
    centrals.push(central)
    offset += local.length + compressed.length
  }
  const centralDir = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralDir.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...locals, centralDir, eocd])
}

const ITEM_FIELDS: DbfFieldDef[] = [
  { name: 'ITEM_CD', type: 'C', length: 5 }, { name: 'ITEM_NM', type: 'C', length: 30 }, { name: 'COM_CD', type: 'C', length: 8 },
  { name: 'UNIT', type: 'C', length: 6 }, { name: 'PACK', type: 'N', length: 7, decimals: 1 }, { name: 'BOX_PACK', type: 'N', length: 4 },
  { name: 'UNIT_PACK', type: 'N', length: 4 }, { name: 'BL_QTY', type: 'N', length: 12, decimals: 3 }, { name: 'OP_QTY', type: 'N', length: 12, decimals: 3 },
  { name: 'PURC_QTY', type: 'N', length: 11, decimals: 3 }, { name: 'SALE_QTY', type: 'N', length: 11, decimals: 3 }, { name: 'MRP', type: 'N', length: 9, decimals: 2 },
  { name: 'GST_PER', type: 'N', length: 5, decimals: 2 }, { name: 'HSN_CD', type: 'C', length: 8 }, { name: 'NET_PURC', type: 'N', length: 10, decimals: 3 },
  { name: 'TRN_DT', type: 'D', length: 8 },
]
const LOT_FIELDS: DbfFieldDef[] = [
  { name: 'ITEM_CD', type: 'C', length: 5 }, { name: 'ID_NO', type: 'C', length: 10 }, { name: 'BATCH_NO', type: 'C', length: 10 },
  { name: 'BL_QTY', type: 'N', length: 12, decimals: 3 }, { name: 'OP_QTY', type: 'N', length: 12, decimals: 3 }, { name: 'PURC_QTY', type: 'N', length: 11, decimals: 3 },
  { name: 'SALE_QTY', type: 'N', length: 11, decimals: 3 }, { name: 'MRP', type: 'N', length: 9, decimals: 2 }, { name: 'NET_PURC', type: 'N', length: 10, decimals: 3 },
  { name: 'NET_RATE', type: 'N', length: 9, decimals: 2 }, { name: 'EXP_DT', type: 'D', length: 8 }, { name: 'SUP_CD', type: 'C', length: 4 },
  { name: 'LOCK', type: 'N', length: 1 }, { name: 'QTY_P', type: 'N', length: 11, decimals: 3 }, { name: 'QTY_FRE', type: 'N', length: 8, decimals: 3 },
]
const COMPANY_FIELDS: DbfFieldDef[] = [{ name: 'COM_CD', type: 'C', length: 8 }, { name: 'COM_NM', type: 'C', length: 40 }]
const CUSTOMER_FIELDS: DbfFieldDef[] = [
  { name: 'CUS_CD', type: 'C', length: 4 }, { name: 'CUS_NM', type: 'C', length: 40 }, { name: 'CUS_PH', type: 'C', length: 30 },
  { name: 'CUS_MOB', type: 'C', length: 10 }, { name: 'CUS_GSTIN', type: 'C', length: 15 }, { name: 'CUS_ADD1', type: 'C', length: 40 },
  { name: 'CUS_CITY', type: 'C', length: 30 }, { name: 'STATE', type: 'C', length: 20 }, { name: 'STATE_CD', type: 'C', length: 2 },
  { name: 'CR_LIMIT', type: 'N', length: 10, decimals: 2 }, { name: 'CR_DAYS', type: 'N', length: 3 }, { name: 'BL_AMT', type: 'N', length: 12, decimals: 2 },
]
const SUPPLIER_FIELDS: DbfFieldDef[] = [
  { name: 'SUP_CD', type: 'C', length: 4 }, { name: 'SUP_NM', type: 'C', length: 40 }, { name: 'SUP_PH', type: 'C', length: 35 },
  { name: 'SUP_GSTIN', type: 'C', length: 15 }, { name: 'SUP_ADD1', type: 'C', length: 40 }, { name: 'SUP_CITY', type: 'C', length: 30 },
  { name: 'STATE', type: 'C', length: 20 }, { name: 'STATE_CD', type: 'C', length: 2 }, { name: 'CR_LIMIT', type: 'N', length: 10, decimals: 2 },
  { name: 'CR_DAYS', type: 'N', length: 3 }, { name: 'BL_AMT', type: 'N', length: 12, decimals: 2 },
]

export interface SyntheticPksFixture {
  files: Record<string, Buffer>
  zip: Buffer
  backupDate: string
}

/**
 * Synthetic PKS-shaped backup covering: repeated batch IDs (two receipt layers), deleted rows,
 * negative/fractional stock, missing unit/HSN/batch/expiry, non-positive MRP, unsupported pack,
 * unknown encoding, unmatched item, unknown supplier, locked flag, balance-equation mismatch,
 * customer phone/name duplicates, opening balances (including a supplier payable and customer advance)
 * and partial historical links. All names/IDs are synthetic.
 */
export function syntheticPksFixture(): SyntheticPksFixture {
  const items: DbfRow[] = [
    { ITEM_CD: 'I001', ITEM_NM: 'Synthetic Paracetamol 500', COM_CD: 'C1', UNIT: 'TAB', PACK: 1, BOX_PACK: 1, UNIT_PACK: 1, BL_QTY: 38, OP_QTY: 38, PURC_QTY: 0, SALE_QTY: 0, MRP: 100, GST_PER: 12, HSN_CD: '30049099', NET_PURC: 60, TRN_DT: '2026-12-20' },
    { ITEM_CD: 'I002', ITEM_NM: 'Synthetic Zero Stock 10', COM_CD: 'C1', UNIT: 'TAB', PACK: 1, BOX_PACK: 1, UNIT_PACK: 1, BL_QTY: 0, OP_QTY: 0, PURC_QTY: 0, SALE_QTY: 0, MRP: 50, GST_PER: 5, HSN_CD: '30049099', NET_PURC: 30 },
    { ITEM_CD: 'I003', ITEM_NM: 'Synthetic Azithro 250', COM_CD: 'C2', UNIT: 'CAP', PACK: 1, BOX_PACK: 1, UNIT_PACK: 1, BL_QTY: 6, OP_QTY: 6, PURC_QTY: 0, SALE_QTY: 0, MRP: 50, GST_PER: 12, HSN_CD: '30042020', NET_PURC: 30 },
    { ITEM_CD: 'I004', ITEM_NM: 'Synthetic Negative 5', COM_CD: 'C1', UNIT: 'TAB', PACK: 1, BL_QTY: -5, OP_QTY: -5, PURC_QTY: 0, SALE_QTY: 0, MRP: 10, GST_PER: 12, HSN_CD: '30049099', NET_PURC: 6 },
    { ITEM_CD: 'I005', ITEM_NM: 'Synthetic Fractional 2.5', COM_CD: 'C1', UNIT: 'TAB', PACK: 1, BL_QTY: 2.5, OP_QTY: 2.5, PURC_QTY: 0, SALE_QTY: 0, MRP: 10, GST_PER: 12, HSN_CD: '30049099', NET_PURC: 6 },
    { ITEM_CD: 'I006', ITEM_NM: 'Synthetic No Unit', COM_CD: 'C1', UNIT: '', PACK: 1, BL_QTY: 3, OP_QTY: 3, PURC_QTY: 0, SALE_QTY: 0, MRP: 10, GST_PER: 12, HSN_CD: '30049099', NET_PURC: 6 },
    { ITEM_CD: 'I007', ITEM_NM: 'Synthetic No HSN', COM_CD: 'C1', UNIT: 'TAB', PACK: 1, BL_QTY: 2, OP_QTY: 2, PURC_QTY: 0, SALE_QTY: 0, MRP: 10, GST_PER: 12, HSN_CD: '', NET_PURC: 6 },
    { ITEM_CD: 'I008', ITEM_NM: 'Synthetic Zero MRP', COM_CD: 'C1', UNIT: 'TAB', PACK: 1, BL_QTY: 4, OP_QTY: 4, PURC_QTY: 0, SALE_QTY: 0, MRP: 0, GST_PER: 12, HSN_CD: '30049099', NET_PURC: 6 },
    { ITEM_CD: 'I009', ITEM_NM: 'Synthetic Pack Ten', COM_CD: 'C1', UNIT: 'TAB', PACK: 10, BL_QTY: 10, OP_QTY: 10, PURC_QTY: 0, SALE_QTY: 0, MRP: 100, GST_PER: 12, HSN_CD: '30049099', NET_PURC: 60 },
    { ITEM_CD: 'I010', ITEM_NM: 'Synthetic Encoding \u0080 Name', COM_CD: 'C1', UNIT: 'TAB', PACK: 1, BL_QTY: 0, OP_QTY: 0, PURC_QTY: 0, SALE_QTY: 0, MRP: 10, GST_PER: 12, HSN_CD: '30049099', NET_PURC: 6 },
    { ITEM_CD: 'I011', ITEM_NM: 'Synthetic Deleted Item', COM_CD: 'C1', UNIT: 'TAB', PACK: 1, BL_QTY: 0, OP_QTY: 0, PURC_QTY: 0, SALE_QTY: 0, MRP: 10, GST_PER: 12, HSN_CD: '30049099', NET_PURC: 6, __deleted: true },
    // Extra non-zero fractional digits beyond BL_QTY's declared 3 decimals: must be an explicit precision exception, never silently rounded.
    { ITEM_CD: 'I012', ITEM_NM: 'Synthetic Precision Item', COM_CD: 'C1', UNIT: 'TAB', PACK: 1, BL_QTY: 101, OP_QTY: 0, PURC_QTY: 0, SALE_QTY: 0, MRP: 10, GST_PER: 12, HSN_CD: '30049099', NET_PURC: 6, __raw: { BL_QTY: '1.2345' } },
  ]
  // I001 lots must sum to 38; the unmatched lot below adds 7 to the source lot total and is an explicit exception.
  const lots: DbfRow[] = [
    { ITEM_CD: 'I001', ID_NO: 'R001', BATCH_NO: 'BATCH-A', BL_QTY: 12, OP_QTY: 20, PURC_QTY: 0, SALE_QTY: 8, MRP: 100, NET_PURC: 60, EXP_DT: '2028-12-31', SUP_CD: 'S1' },
    { ITEM_CD: 'I001', ID_NO: 'R002', BATCH_NO: 'BATCH-A', BL_QTY: 8, OP_QTY: 20, PURC_QTY: 0, SALE_QTY: 12, MRP: 100, NET_PURC: 60, EXP_DT: '2028-12-31', SUP_CD: 'S1' },
    { ITEM_CD: 'I002', ID_NO: 'R003', BATCH_NO: 'BATCH-Z', BL_QTY: 0, OP_QTY: 0, PURC_QTY: 0, SALE_QTY: 0, MRP: 50, NET_PURC: 30, EXP_DT: '2028-06-30', SUP_CD: 'S1' },
    { ITEM_CD: 'I003', ID_NO: 'R004', BATCH_NO: 'BATCH-B', BL_QTY: 6, OP_QTY: 6, PURC_QTY: 0, SALE_QTY: 0, MRP: 50, NET_PURC: 30, EXP_DT: '2027-06-30', SUP_CD: 'S2' },
    { ITEM_CD: 'I004', ID_NO: 'R005', BATCH_NO: 'BATCH-NEG', BL_QTY: -5, OP_QTY: -5, PURC_QTY: 0, SALE_QTY: 0, MRP: 10, NET_PURC: 6, EXP_DT: '2028-01-31', SUP_CD: 'S1' },
    { ITEM_CD: 'I005', ID_NO: 'R006', BATCH_NO: 'BATCH-FRAC', BL_QTY: 2.5, OP_QTY: 2.5, PURC_QTY: 0, SALE_QTY: 0, MRP: 10, NET_PURC: 6, EXP_DT: '2028-02-28', SUP_CD: 'S1' },
    { ITEM_CD: 'I001', ID_NO: 'R007', BATCH_NO: '', BL_QTY: 3, OP_QTY: 3, PURC_QTY: 0, SALE_QTY: 0, MRP: 100, NET_PURC: 60, EXP_DT: '2028-03-31', SUP_CD: 'S1' },
    { ITEM_CD: 'I001', ID_NO: 'R008', BATCH_NO: 'BATCH-EXP', BL_QTY: 2, OP_QTY: 2, PURC_QTY: 0, SALE_QTY: 0, MRP: 100, NET_PURC: 60, EXP_DT: '2025-01-01', SUP_CD: 'S1' },
    { ITEM_CD: 'I001', ID_NO: 'R010', BATCH_NO: 'BATCH-MRP0', BL_QTY: 2, OP_QTY: 2, PURC_QTY: 0, SALE_QTY: 0, MRP: 0, NET_PURC: 60, EXP_DT: '2028-04-30', SUP_CD: 'S1' },
    { ITEM_CD: 'I001', ID_NO: 'R011', BATCH_NO: 'BATCH-NOEXP', BL_QTY: 1, OP_QTY: 1, PURC_QTY: 0, SALE_QTY: 0, MRP: 100, NET_PURC: 60, EXP_DT: '', SUP_CD: 'S1' },
    { ITEM_CD: 'I006', ID_NO: 'R017', BATCH_NO: 'BATCH-U', BL_QTY: 3, OP_QTY: 3, PURC_QTY: 0, SALE_QTY: 0, MRP: 10, NET_PURC: 6, EXP_DT: '2028-05-31', SUP_CD: 'S1' },
    { ITEM_CD: 'I007', ID_NO: 'R018', BATCH_NO: 'BATCH-H', BL_QTY: 2, OP_QTY: 2, PURC_QTY: 0, SALE_QTY: 0, MRP: 10, NET_PURC: 6, EXP_DT: '2028-05-31', SUP_CD: 'S1' },
    { ITEM_CD: 'I008', ID_NO: 'R019', BATCH_NO: 'BATCH-M0', BL_QTY: 4, OP_QTY: 4, PURC_QTY: 0, SALE_QTY: 0, MRP: 0, NET_PURC: 6, EXP_DT: '2028-05-31', SUP_CD: 'S1' },
    { ITEM_CD: 'I009', ID_NO: 'R020', BATCH_NO: 'BATCH-P10', BL_QTY: 10, OP_QTY: 10, PURC_QTY: 0, SALE_QTY: 0, MRP: 100, NET_PURC: 60, EXP_DT: '2028-07-31', SUP_CD: 'S1' },
    { ITEM_CD: 'I001', ID_NO: 'R013', BATCH_NO: 'BATCH-SUP', BL_QTY: 4, OP_QTY: 4, PURC_QTY: 0, SALE_QTY: 0, MRP: 100, NET_PURC: 60, EXP_DT: '2028-08-31', SUP_CD: 'NOPE' },
    { ITEM_CD: 'I001', ID_NO: 'R014', BATCH_NO: 'BATCH-LOCK', BL_QTY: 4, OP_QTY: 4, PURC_QTY: 0, SALE_QTY: 0, MRP: 100, NET_PURC: 60, EXP_DT: '2028-09-30', SUP_CD: 'S1', LOCK: 2 },
    { ITEM_CD: 'I001', ID_NO: 'R015', BATCH_NO: 'BATCH-EQ', BL_QTY: 2, OP_QTY: 1, PURC_QTY: 2, SALE_QTY: 0, MRP: 100, NET_PURC: 60, EXP_DT: '2028-10-31', SUP_CD: 'S1' },
    { ITEM_CD: 'ZZ999', ID_NO: 'R900', BATCH_NO: 'BATCH-UNMATCHED', BL_QTY: 7, OP_QTY: 7, PURC_QTY: 0, SALE_QTY: 0, MRP: 10, NET_PURC: 6, EXP_DT: '2028-11-30', SUP_CD: 'S1' },
    { ITEM_CD: 'I001', ID_NO: 'R012', BATCH_NO: 'BATCH-DEL', BL_QTY: 0, OP_QTY: 0, PURC_QTY: 0, SALE_QTY: 0, MRP: 100, NET_PURC: 60, EXP_DT: '2028-12-31', SUP_CD: 'S1', __deleted: true },
  ]
  const companies: DbfRow[] = [
    { COM_CD: 'C1', COM_NM: 'Synthetic Company One' },
    { COM_CD: 'C2', COM_NM: 'Synthetic Company Two' },
    { COM_CD: 'C3', COM_NM: 'Synthetic Company Three' },
  ]
  const customers: DbfRow[] = [
    { CUS_CD: 'K001', CUS_NM: 'Synthetic Stockist One', CUS_MOB: '9000000001', CUS_PH: '9000000001', STATE: 'Maharashtra', STATE_CD: '27', CR_LIMIT: 50000, CR_DAYS: 30, BL_AMT: 100 },
    { CUS_CD: 'K002', CUS_NM: 'Synthetic Stockist Duplicate', CUS_MOB: '9000000001', CUS_PH: '9000000001', STATE: 'Maharashtra', STATE_CD: '27', CR_LIMIT: 0, CR_DAYS: 0, BL_AMT: 0 },
    { CUS_CD: 'K003', CUS_NM: 'Synthetic Walk In', CUS_MOB: '', CUS_PH: '', STATE: 'Maharashtra', STATE_CD: '27', CR_LIMIT: 0, CR_DAYS: 0, BL_AMT: -50 },
    { CUS_CD: 'K004', CUS_NM: 'Synthetic Walk In', CUS_MOB: '', CUS_PH: '', STATE: 'Maharashtra', STATE_CD: '27', CR_LIMIT: 0, CR_DAYS: 0, BL_AMT: 0 },
    { CUS_CD: 'K005', CUS_NM: 'Synthetic GST Clinic', CUS_MOB: '', CUS_PH: '9000000005', CUS_GSTIN: '27ABCDE1234F1Z5', STATE: 'Maharashtra', STATE_CD: '27', CR_LIMIT: 25000, CR_DAYS: 45, BL_AMT: 0 },
  ]
  const suppliers: DbfRow[] = [
    { SUP_CD: 'S1', SUP_NM: 'Synthetic Distributors', SUP_PH: '9000000011', STATE: 'Maharashtra', STATE_CD: '27', CR_LIMIT: 0, CR_DAYS: 0, BL_AMT: 200 },
    { SUP_CD: 'S2', SUP_NM: 'Synthetic Agencies', SUP_PH: '9000000012', SUP_GSTIN: '27ABCDE1234F1Z6', STATE: 'Maharashtra', STATE_CD: '27', CR_LIMIT: 10000, CR_DAYS: 15, BL_AMT: 0 },
  ]
  // History coverage: 2 sales headers (one without lines), 2 sales lines (1 deleted) + a line whose header is absent,
  // 1 purchase header, 2 purchase lines (1 deleted, 1 orphan header link), 1 customer receipt and 1 supplier payment.
  const salesLines: DbfRow[] = [
    { INV_NO: 'SINV1', INV_DT: '2026-12-18', ITEM_CD: 'I001', BATCH_NO: 'BATCH-A', QTY_P: 1, QTY_FRE: 0, MRP: 100, NET_PURC: 60, TOT_AMT: 100, ID_NO: 'R001' },
    { INV_NO: 'SINV2', INV_DT: '2026-12-19', ITEM_CD: 'I001', BATCH_NO: 'BATCH-A', QTY_P: 1, QTY_FRE: 0, MRP: 100, NET_PURC: 60, TOT_AMT: 100, ID_NO: 'R002', __deleted: true },
  ]
  const purchaseLines: DbfRow[] = [
    { REC_NO: 'PREC1', SUP_CD: 'S1', BILL_NO: 'PB1', BILL_DT: '2026-12-01', ITEM_CD: 'I001', BATCH_NO: 'BATCH-A', QTY_P: 2, QTY_FRE: 0, NET_PURC: 60, MRP: 100, EXP_DT: '2028-12-31' },
    { REC_NO: 'PREC-ORPHAN', SUP_CD: 'S1', BILL_NO: 'PB2', BILL_DT: '2026-12-02', ITEM_CD: 'I001', BATCH_NO: 'BATCH-A', QTY_P: 1, QTY_FRE: 0, NET_PURC: 60, MRP: 100, EXP_DT: '2028-12-31' },
    { REC_NO: 'PREC1', SUP_CD: 'S1', BILL_NO: 'PB1', BILL_DT: '2026-12-01', ITEM_CD: 'I001', BATCH_NO: 'BATCH-A', QTY_P: 1, QTY_FRE: 0, NET_PURC: 60, MRP: 100, EXP_DT: '2028-12-31', __deleted: true },
  ]
  const files: Record<string, Buffer> = {
    'FAMS0301.DBF': buildDbf({ fields: ITEM_FIELDS, rows: items }),
    'FAMS0302.DBF': buildDbf({ fields: LOT_FIELDS, rows: lots }),
    'FAMS0501.DBF': buildDbf({ fields: COMPANY_FIELDS, rows: companies }),
    'FAMS0401.DBF': buildDbf({ fields: CUSTOMER_FIELDS, rows: customers }),
    'FAMS0601.DBF': buildDbf({ fields: SUPPLIER_FIELDS, rows: suppliers }),
    'FATR0101.DBF': buildDbf({ fields: [{ name: 'INV_NO', type: 'C', length: 10 }, { name: 'INV_DT', type: 'D', length: 8 }, { name: 'CUS_CD', type: 'C', length: 4 }, { name: 'NET_AMT', type: 'N', length: 10, decimals: 2 }, { name: 'BL_AMT', type: 'N', length: 10, decimals: 2 }], rows: [{ INV_NO: 'SINV1', INV_DT: '2026-12-18', CUS_CD: 'K001', NET_AMT: 100, BL_AMT: 50 }, { INV_NO: 'SINV-NOLINES', INV_DT: '2026-12-19', CUS_CD: 'K003', NET_AMT: 40, BL_AMT: 0 }] }),
    'FATR0102.DBF': buildDbf({ fields: [{ name: 'INV_NO', type: 'C', length: 10 }, { name: 'INV_DT', type: 'D', length: 8 }, { name: 'ITEM_CD', type: 'C', length: 5 }, { name: 'BATCH_NO', type: 'C', length: 10 }, { name: 'QTY_P', type: 'N', length: 10, decimals: 3 }, { name: 'QTY_FRE', type: 'N', length: 8, decimals: 3 }, { name: 'MRP', type: 'N', length: 9, decimals: 2 }, { name: 'NET_PURC', type: 'N', length: 10, decimals: 3 }, { name: 'TOT_AMT', type: 'N', length: 11, decimals: 3 }, { name: 'ID_NO', type: 'C', length: 10 }], rows: [...salesLines, { INV_NO: 'SINV-ORPHAN', INV_DT: '2026-12-20', ITEM_CD: 'I001', BATCH_NO: 'BATCH-A', QTY_P: 1, QTY_FRE: 0, MRP: 100, NET_PURC: 60, TOT_AMT: 100, ID_NO: 'R001' }] }),
    'FATR0401.DBF': buildDbf({ fields: [{ name: 'REC_NO', type: 'C', length: 7 }, { name: 'SUP_CD', type: 'C', length: 4 }, { name: 'BILL_NO', type: 'C', length: 16 }, { name: 'BILL_DT', type: 'D', length: 8 }, { name: 'NET_AMT', type: 'N', length: 10, decimals: 2 }, { name: 'BL_AMT', type: 'N', length: 10, decimals: 2 }], rows: [{ REC_NO: 'PREC1', SUP_CD: 'S1', BILL_NO: 'PB1', BILL_DT: '2026-12-01', NET_AMT: 120, BL_AMT: 0 }] }),
    'FATR0402.DBF': buildDbf({ fields: [{ name: 'REC_NO', type: 'C', length: 7 }, { name: 'SUP_CD', type: 'C', length: 4 }, { name: 'ITEM_CD', type: 'C', length: 5 }, { name: 'BATCH_NO', type: 'C', length: 10 }, { name: 'QTY_P', type: 'N', length: 10, decimals: 3 }, { name: 'QTY_FRE', type: 'N', length: 8, decimals: 3 }, { name: 'NET_PURC', type: 'N', length: 10, decimals: 3 }, { name: 'MRP', type: 'N', length: 9, decimals: 2 }, { name: 'EXP_DT', type: 'D', length: 8 }, { name: 'ID_NO', type: 'C', length: 10 }], rows: purchaseLines }),
    'FATR0105.DBF': buildDbf({ fields: [{ name: 'PAY_DT', type: 'D', length: 8 }, { name: 'CUS_CD', type: 'C', length: 4 }, { name: 'INV_NO', type: 'C', length: 10 }, { name: 'AMOUNT', type: 'N', length: 12, decimals: 2 }, { name: 'BAL_AMT', type: 'N', length: 12, decimals: 2 }], rows: [{ PAY_DT: '2026-12-19', CUS_CD: 'K001', INV_NO: 'SINV1', AMOUNT: 50, BAL_AMT: 0 }] }),
    'FATR0405.DBF': buildDbf({ fields: [{ name: 'PAY_DT', type: 'D', length: 8 }, { name: 'SUP_CD', type: 'C', length: 4 }, { name: 'REC_NO', type: 'C', length: 7 }, { name: 'BILL_NO', type: 'C', length: 16 }, { name: 'AMOUNT', type: 'N', length: 12, decimals: 2 }, { name: 'BAL_AMT', type: 'N', length: 12, decimals: 2 }], rows: [{ PAY_DT: '2026-12-02', SUP_CD: 'S1', REC_NO: 'PREC1', BILL_NO: 'PB1', AMOUNT: 0, BAL_AMT: 0 }] }),
  }
  const zip = buildZip(Object.entries(files).map(([name, data]) => ({ name, data })), '2026-12-21')
  return { files, zip, backupDate: '2026-12-21' }
}

/** Expected aggregate controls for syntheticPksFixture() — used by tests so a mapping change cannot drift silently. */
export const SYNTHETIC_EXPECTED = {
  items: { source: 12, accepted: 3, exceptions: 8, deleted: 1 },
  lots: { source: 19, accepted: 3, zeroExcluded: 1, exceptions: 14, deleted: 1 },
  customers: { source: 5, accepted: 3, exceptions: 2, deleted: 0 },
  suppliers: { source: 2, accepted: 2, exceptions: 0, deleted: 0 },
  openingBalances: 3,
  sourceQtyMilli: '67500',
  acceptedQtyMilli: '26000',
  zeroQtyMilli: '0',
  exceptionQtyMilli: '41500',
  unmatchedQtyMilli: '7000',
  acceptedCostPaise: 138000,
  acceptedMrpValuePaise: 230000,
} as const
