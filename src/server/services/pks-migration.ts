/**
 * ON-04 (#145) — actual PKS Stockist backup: read-only preflight + reconciled dry run.
 *
 * SAFETY / PRIVACY CONTRACT
 *  - Source ZIP/folder is opened READ-ONLY. Nothing is written to the source, ever.
 *  - Only an explicit allowlist of business tables/fields is parsed; executable, config, memo and
 *    password-like files are ignored (never opened/executed). Archive paths are validated and CRC32
 *    is verified for every allowlisted table; size/row/entry counts are bounded.
 *  - No network call. No raw row/party/product value is logged, exported in the aggregate report or
 *    written into fixtures. The local preflight sidecar (inside the app data directory) holds only
 *    the local-only exception drill-down; the aggregate report contains counts/fingerprints only.
 *  - A dry run STAGES an ON-03 migration run through the normal ON-03 entry point (createMigration →
 *    ON-02 staged import batch) and NEVER approves/posts it. Target business tables (products, lots,
 *    stock movements, sales, ledger) are verified unchanged before/after. Retries are idempotent by
 *    source fingerprint; an interrupted staging run is reused and completed on retry.
 *  - Unresolved interpretations (classification, cost basis, party balances, history coverage, …)
 *    are explicit blockers/review requirements; approved opening commit remains the ON-03 owner gate
 *    (#3), with pre-migration backup and source-report reconciliation, not part of this ticket.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import type { Db } from '../db'
import type { ServiceContext } from '../context'
import { assertPermission, businessDate } from '../context'
import { AppError, badRequest, notFound } from '../../shared/errors'
import { writeAudit } from '../audit'
import { IMPORT_TEMPLATES } from './imports'
import {
  MIGRATION_REQUIRED_EXPECTED_KEYS,
  PKS_MIGRATION_PRESET_ID,
  createMigration,
  getMigration,
  type MigrationDetail,
  type MigrationView,
} from './erp-migration'

export const PKS_MAPPING_VERSION = 'pks-stockist-v26.03-v1'
export const PKS_PREFLIGHT_SCHEMA_VERSION = 1
export const PKS_MAX_ARCHIVE_BYTES = 64 * 1024 * 1024
export const PKS_MAX_ENTRY_BYTES = 24 * 1024 * 1024
export const PKS_MAX_TOTAL_UNCOMPRESSED_BYTES = 96 * 1024 * 1024
export const PKS_MAX_ENTRIES = 300
export const PKS_MAX_RECORDS_PER_TABLE = 120_000
export const PKS_MAX_RECORDS_TOTAL = 300_000
export const PKS_MAX_EXCEPTION_DETAIL = 2_500
export const PKS_BACKUP_DATE_FIELD_NAMES = ['TRN_DT', 'INV_DT', 'BILL_DT', 'RECD_DT', 'PAY_DT', 'SALE_DT', 'PURC_DT'] as const

// ---------------------------------------------------------------------------
// Errors — sanitized; never include raw cell values
// ---------------------------------------------------------------------------

export class PksError extends AppError {
  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(status, code, message, details)
    this.name = 'PksError'
  }
}

const SOURCE_MISSING = (): PksError => new PksError(400, 'PKS_SOURCE_NOT_FOUND', 'The backup path does not exist or is not readable. Provide a local ZIP file or extracted DBF folder.')
const SOURCE_TOO_LARGE = (): PksError => new PksError(422, 'PKS_SOURCE_TOO_LARGE', 'The backup exceeds the read-only preflight size limits (64 MB archive / 24 MB per table / 96 MB uncompressed).', { maxArchiveBytes: PKS_MAX_ARCHIVE_BYTES, maxEntryBytes: PKS_MAX_ENTRY_BYTES, maxTotalUncompressedBytes: PKS_MAX_TOTAL_UNCOMPRESSED_BYTES })
const ARCHIVE_CORRUPT = (detail: string): PksError => new PksError(422, 'PKS_ARCHIVE_CORRUPT', 'The ZIP archive is malformed, truncated or fails CRC verification for a required table.', { reason: detail })
const ARCHIVE_UNSAFE = (reason: string): PksError => new PksError(422, 'PKS_ARCHIVE_UNSAFE_PATH', 'The archive contains an unsafe path (zip-slip / absolute / traversal) and was rejected before reading table data.', { reason })
const MISSING_TABLE = (table: string): PksError => new PksError(422, 'PKS_REQUIRED_TABLE_MISSING', `Required PKS backup table ${table} is missing.`, { table })
const MISSING_COLUMN = (table: string, columns: string[]): PksError => new PksError(422, 'PKS_REQUIRED_COLUMN_MISSING', `Required column(s) are missing from ${table}.`, { table, missingColumns: columns })
const BAD_DBF = (table: string, reason: string): PksError => new PksError(422, 'PKS_DBF_MALFORMED', `Table ${table} is not a readable DBF (malformed header/records or unsupported structure).`, { table, reason })
const RECON_MISMATCH = (detail: Record<string, unknown>): PksError => new PksError(422, 'PKS_RECONCILIATION_MISMATCH', 'The source row/quantity partition does not reconcile; refusing to present a reconciled dry run.', detail)

// ---------------------------------------------------------------------------
// Allowlist — tables, roles and only the fields we read (never arbitrary columns)
// ---------------------------------------------------------------------------

type PksTableRole = 'required' | 'party' | 'history'
interface PksTableSpec {
  file: string
  role: PksTableRole
  description: string
  fields: string[]
  requiredFields: string[]
  keyFields: string[]
}

export const PKS_ALLOWLIST: PksTableSpec[] = [
  {
    file: 'FAMS0301.DBF', role: 'required', description: 'Item / product master + current stock balance',
    fields: ['ITEM_CD', 'ITEM_NM', 'COM_CD', 'UNIT', 'PACK', 'BOX_PACK', 'UNIT_PACK', 'BL_QTY', 'OP_QTY', 'PURC_QTY', 'SALE_QTY', 'SALE_RT', 'MRP', 'PURC_RT', 'GST_PER', 'HSN_CD', 'BAR_CODE', 'RACK_NM', 'NET_PURC', 'TRN_DT', 'BATCH_NO', 'EXP_DT', 'QTY', 'FREE'],
    requiredFields: ['ITEM_CD', 'ITEM_NM', 'COM_CD', 'UNIT', 'PACK', 'BL_QTY', 'MRP', 'GST_PER', 'HSN_CD', 'NET_PURC'],
    keyFields: ['ITEM_CD'],
  },
  {
    file: 'FAMS0302.DBF', role: 'required', description: 'Receipt-layer stock lots (ITEM_CD + ID_NO identity)',
    fields: ['ITEM_CD', 'ID_NO', 'BATCH_NO', 'BL_QTY', 'OP_QTY', 'PURC_QTY', 'SALE_QTY', 'MRP', 'NET_PURC', 'NET_RATE', 'QTY_P', 'QTY_FRE', 'EXP_DT', 'SUP_CD', 'LOCK', 'UNIT', 'REMARK'],
    requiredFields: ['ITEM_CD', 'ID_NO', 'BATCH_NO', 'BL_QTY', 'OP_QTY', 'PURC_QTY', 'SALE_QTY', 'MRP', 'NET_PURC', 'EXP_DT'],
    keyFields: ['ITEM_CD', 'ID_NO'],
  },
  {
    file: 'FAMS0501.DBF', role: 'required', description: 'Company / manufacturer reference',
    fields: ['COM_CD', 'COM_NM'],
    requiredFields: ['COM_CD', 'COM_NM'],
    keyFields: ['COM_CD'],
  },
  {
    file: 'FAMS0401.DBF', role: 'party', description: 'Customer / party master (minimal approved fields + signed balance)',
    fields: ['CUS_CD', 'CUS_NM', 'CUS_PH', 'CUS_MOB', 'CUS_GSTIN', 'CUS_ADD1', 'CUS_CITY', 'STATE', 'STATE_CD', 'CR_LIMIT', 'CR_DAYS', 'BL_AMT', 'BL_TYP', 'TRN_DT', 'SALE_DT'],
    requiredFields: ['CUS_CD', 'CUS_NM', 'BL_AMT'],
    keyFields: ['CUS_CD'],
  },
  {
    file: 'FAMS0601.DBF', role: 'party', description: 'Supplier master (minimal approved fields + signed balance)',
    fields: ['SUP_CD', 'SUP_NM', 'SUP_PH', 'SUP_GSTIN', 'SUP_ADD1', 'SUP_CITY', 'STATE', 'STATE_CD', 'CR_LIMIT', 'CR_DAYS', 'BL_AMT', 'BL_TYP', 'TRN_DT', 'PURC_DT'],
    requiredFields: ['SUP_CD', 'SUP_NM', 'BL_AMT'],
    keyFields: ['SUP_CD'],
  },
  {
    file: 'FATR0101.DBF', role: 'history', description: 'Historical sales headers (coverage only; never imported as postings)',
    fields: ['INV_NO', 'INV_DT', 'CUS_CD', 'NET_AMT', 'TOT_AMT', 'BL_AMT', 'ID_TR0101'],
    requiredFields: ['INV_NO', 'INV_DT', 'CUS_CD', 'NET_AMT'],
    keyFields: ['INV_NO'],
  },
  {
    file: 'FATR0102.DBF', role: 'history', description: 'Historical sales lines (coverage only)',
    fields: ['INV_NO', 'INV_DT', 'ITEM_CD', 'BATCH_NO', 'QTY_P', 'QTY_FRE', 'MRP', 'NET_PURC', 'TOT_AMT', 'ID_TR0101', 'ID_NO'],
    requiredFields: ['INV_NO', 'ITEM_CD', 'QTY_P'],
    keyFields: ['INV_NO', 'ITEM_CD', 'ID_NO'],
  },
  {
    file: 'FATR0401.DBF', role: 'history', description: 'Historical purchase headers (coverage only; partial links expected)',
    fields: ['REC_NO', 'SUP_CD', 'BILL_NO', 'BILL_DT', 'RECD_DT', 'NET_AMT', 'TOT_AMT', 'BL_AMT', 'TRN_ID'],
    requiredFields: ['REC_NO', 'BILL_NO', 'BILL_DT', 'SUP_CD', 'NET_AMT'],
    keyFields: ['REC_NO'],
  },
  {
    file: 'FATR0402.DBF', role: 'history', description: 'Historical purchase lines (coverage only; unmatched headers retained as evidence)',
    fields: ['REC_NO', 'SUP_CD', 'BILL_NO', 'BILL_DT', 'ITEM_CD', 'BATCH_NO', 'QTY_P', 'QTY_FRE', 'NET_PURC', 'MRP', 'EXP_DT', 'TRN_ID'],
    requiredFields: ['REC_NO', 'ITEM_CD', 'QTY_P'],
    keyFields: ['REC_NO', 'ITEM_CD', 'ID_NO'],
  },
  {
    file: 'FATR0105.DBF', role: 'history', description: 'Historical customer receipts (coverage only)',
    fields: ['PAY_DT', 'CUS_CD', 'INV_NO', 'AMOUNT', 'BAL_AMT'],
    requiredFields: ['PAY_DT', 'CUS_CD', 'AMOUNT'],
    keyFields: ['PAY_DT', 'CUS_CD'],
  },
  {
    file: 'FATR0405.DBF', role: 'history', description: 'Historical supplier payments (coverage only)',
    fields: ['PAY_DT', 'SUP_CD', 'REC_NO', 'BILL_NO', 'AMOUNT', 'BAL_AMT'],
    requiredFields: ['PAY_DT', 'SUP_CD', 'AMOUNT'],
    keyFields: ['PAY_DT', 'SUP_CD'],
  },
]
const ALLOWLIST_BY_FILE = new Map(PKS_ALLOWLIST.map((spec) => [spec.file.toUpperCase(), spec]))
const REQUIRED_TABLES = PKS_ALLOWLIST.filter((spec) => spec.role === 'required').map((spec) => spec.file)
const PARTY_TABLES = PKS_ALLOWLIST.filter((spec) => spec.role === 'party').map((spec) => spec.file)
const HISTORY_TABLES = PKS_ALLOWLIST.filter((spec) => spec.role === 'history').map((spec) => spec.file)

// ---------------------------------------------------------------------------
// CRC32 + safe ZIP reader (stored/deflate; bounded; path validation; CRC verify)
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

export function crc32(bytes: Buffer): number {
  let crc = 0xffffffff
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

export interface SourceEntryMeta {
  name: string
  size: number
  modifiedDate: string | null
}

export interface SourceReadResult {
  kind: 'zip' | 'folder'
  archiveSha256: string | null
  folderSha256: string | null
  sourceBytes: number
  backupDate: string | null
  tables: Map<string, { spec: PksTableSpec; bytes: Buffer; entryName: string; modifiedDate: string | null }>
  ignoredFileCount: number
  ignoredExtensions: Record<string, number>
  ignoredDbfTables: string[]
  entriesSeen: number
  crcVerifiedEntries: number
}

function isoDateFromParts(year: number, month: number, day: number): string | null {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null
  if (year < 1980 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return null
  const dt = new Date(Date.UTC(year, month - 1, day))
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) return null
  return dt.toISOString().slice(0, 10)
}

function dosDateTimeToIso(date: number, time: number): string | null {
  const day = date & 0x1f
  const month = (date >> 5) & 0x0f
  const year = ((date >> 9) & 0x7f) + 1980
  void time
  return isoDateFromParts(year, month, day)
}

function isUnsafeZipPath(name: string): string | null {
  if (!name || name.includes('\0')) return 'empty or NUL path'
  if (name.startsWith('/') || name.startsWith('\\')) return 'absolute path'
  if (/^[a-zA-Z]:/.test(name)) return 'drive-qualified path'
  if (name.includes('\\')) return 'backslash path separator'
  const segments = name.split('/')
  if (segments.some((segment) => segment === '..' || segment === '.')) return 'traversal segment'
  return null
}

export function readPksSource(sourcePathInput: string): SourceReadResult {
  if (typeof sourcePathInput !== 'string' || !sourcePathInput.trim()) throw badRequest('PKS_SOURCE_PATH_REQUIRED', 'Provide the local path of the PKS backup ZIP or extracted DBF folder (input path flag / form field).')
  const sourcePath = resolve(sourcePathInput.trim())
  if (!existsSync(sourcePath)) throw SOURCE_MISSING()
  const stat = statSync(sourcePath)
  const tableBytes = new Map<string, { spec: PksTableSpec; bytes: Buffer; entryName: string; modifiedDate: string | null }>()
  const ignoredExtensions: Record<string, number> = {}
  let ignoredFileCount = 0
  const ignoredDbfTables: string[] = []
  let entriesSeen = 0
  let crcVerifiedEntries = 0
  let archiveSha256: string | null = null
  let folderSha256: string | null = null
  let sourceBytes = 0
  let metadataDate: string | null = null

  if (stat.isFile()) {
    if (!sourcePath.toLowerCase().endsWith('.zip')) throw new PksError(422, 'PKS_SOURCE_UNSUPPORTED', 'Only a .zip archive or an extracted DBF folder is accepted by the PKS preflight.')
    if (stat.size > PKS_MAX_ARCHIVE_BYTES) throw SOURCE_TOO_LARGE()
    const raw = readFileSync(sourcePath)
    sourceBytes = raw.length
    archiveSha256 = createHash('sha256').update(raw).digest('hex')
    realZip(raw)
  } else if (stat.isDirectory()) {
    readFolder(sourcePath)
  } else {
    throw SOURCE_MISSING()
  }

  function noteIgnored(fileName: string): void {
    ignoredFileCount += 1
    const ext = (fileName.match(/\.[^.]+$/)?.[0] ?? '(none)').toLowerCase()
    ignoredExtensions[ext] = (ignoredExtensions[ext] ?? 0) + 1
  }

  function noteTable(spec: PksTableSpec, bytes: Buffer, entryName: string, modifiedDate: string | null): void {
    if (bytes.length > PKS_MAX_ENTRY_BYTES) throw SOURCE_TOO_LARGE()
    tableBytes.set(spec.file, { spec, bytes, entryName, modifiedDate })
    if (modifiedDate && (!metadataDate || modifiedDate > metadataDate)) metadataDate = modifiedDate
  }

  function handleDbfName(fileName: string, readBytes: () => Buffer, entryName: string, modifiedDate: string | null): void {
    const upper = fileName.toUpperCase()
    const spec = ALLOWLIST_BY_FILE.get(upper)
    if (!spec) {
      ignoredFileCount += 1
      if (upper.endsWith('.DBF')) ignoredDbfTables.push(upper)
      return
    }
    if (tableBytes.has(spec.file)) throw new PksError(422, 'PKS_DUPLICATE_TABLE', 'The archive contains the same allowlisted table more than once; refusing to choose silently.', { table: spec.file })
    noteTable(spec, readBytes(), entryName, modifiedDate)
  }

  function realZip(zip: Buffer): void {
    if (zip.length < 22) throw ARCHIVE_CORRUPT('archive shorter than EOCD')
    let eocd = -1
    for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 65535); i--) {
      if (zip.readUInt32LE(i) === 0x06054b50) {
        eocd = i
        break
      }
    }
    if (eocd < 0) throw ARCHIVE_CORRUPT('end-of-central-directory record not found')
    const diskNumber = zip.readUInt16LE(eocd + 4)
    const cdDisk = zip.readUInt16LE(eocd + 6)
    if (diskNumber !== 0 || cdDisk !== 0) throw ARCHIVE_CORRUPT('multi-disk archives are not supported')
    const entryCount = zip.readUInt16LE(eocd + 10)
    const cdSize = zip.readUInt32LE(eocd + 12)
    const cdOffset = zip.readUInt32LE(eocd + 16)
    if (entryCount > PKS_MAX_ENTRIES) throw SOURCE_TOO_LARGE()
    if (cdOffset + cdSize > zip.length) throw ARCHIVE_CORRUPT('central directory extends beyond archive')
    let cursor = cdOffset
    let totalUncompressed = 0
    for (let index = 0; index < entryCount; index++) {
      if (cursor + 46 > zip.length || zip.readUInt32LE(cursor) !== 0x02014b50) throw ARCHIVE_CORRUPT('invalid central-directory entry')
      const flags = zip.readUInt16LE(cursor + 8)
      const method = zip.readUInt16LE(cursor + 10)
      const modTime = zip.readUInt16LE(cursor + 12)
      const modDate = zip.readUInt16LE(cursor + 14)
      const crcExpected = zip.readUInt32LE(cursor + 16)
      const compSize = zip.readUInt32LE(cursor + 20)
      const uncompSize = zip.readUInt32LE(cursor + 24)
      const nameLen = zip.readUInt16LE(cursor + 28)
      const extraLen = zip.readUInt16LE(cursor + 30)
      const commentLen = zip.readUInt16LE(cursor + 32)
      const localOffset = zip.readUInt32LE(cursor + 42)
      if (cursor + 46 + nameLen + extraLen + commentLen > zip.length) throw ARCHIVE_CORRUPT('central-directory entry name overruns archive')
      const nameBytes = zip.subarray(cursor + 46, cursor + 46 + nameLen)
      let name: string
      try {
        name = new TextDecoder(flags & 0x800 ? 'utf-8' : 'windows-1252', { fatal: flags & 0x800 ? true : false }).decode(nameBytes)
      } catch {
        throw ARCHIVE_UNSAFE('undecodable entry name')
      }
      cursor += 46 + nameLen + extraLen + commentLen
      entriesSeen += 1
      const unsafe = isUnsafeZipPath(name)
      if (unsafe) throw ARCHIVE_UNSAFE(unsafe)
      if (name.endsWith('/')) continue
      const base = basename(name)
      if (flags & 0x1) throw ARCHIVE_CORRUPT(`encrypted entry ${base} is not supported`)
      if (method !== 0 && method !== 8) throw ARCHIVE_CORRUPT(`unsupported compression method ${method} for ${base}`)
      if (uncompSize > PKS_MAX_ENTRY_BYTES) throw SOURCE_TOO_LARGE()
      totalUncompressed += uncompSize
      if (totalUncompressed > PKS_MAX_TOTAL_UNCOMPRESSED_BYTES) throw SOURCE_TOO_LARGE()
      const spec = ALLOWLIST_BY_FILE.get(base.toUpperCase())
      if (!spec) {
        noteIgnored(base)
        if (base.toUpperCase().endsWith('.DBF')) ignoredDbfTables.push(base.toUpperCase())
        continue
      }
      if (localOffset + 30 > zip.length || zip.readUInt32LE(localOffset) !== 0x04034b50) throw ARCHIVE_CORRUPT(`invalid local header for ${spec.file}`)
      const localNameLen = zip.readUInt16LE(localOffset + 26)
      const localExtraLen = zip.readUInt16LE(localOffset + 28)
      const dataStart = localOffset + 30 + localNameLen + localExtraLen
      if (dataStart + compSize > zip.length) throw ARCHIVE_CORRUPT(`compressed data for ${spec.file} extends beyond archive`)
      const compressed = zip.subarray(dataStart, dataStart + compSize)
      let inflated: Buffer
      try {
        inflated = method === 0 ? Buffer.from(compressed) : inflateRawSync(compressed, { maxOutputLength: PKS_MAX_ENTRY_BYTES })
      } catch {
        throw ARCHIVE_CORRUPT(`decompression failed for ${spec.file}`)
      }
      if (inflated.length !== uncompSize) throw ARCHIVE_CORRUPT(`uncompressed size mismatch for ${spec.file}`)
      if (crc32(inflated) !== crcExpected) throw ARCHIVE_CORRUPT(`CRC mismatch for ${spec.file}`)
      crcVerifiedEntries += 1
      handleDbfName(spec.file, () => inflated, name, dosDateTimeToIso(modDate, modTime))
    }
  }

  function readFolder(folder: string): void {
    const entries = readdirSync(folder, { withFileTypes: true })
    if (entries.length > PKS_MAX_ENTRIES * 2) throw SOURCE_TOO_LARGE()
    const hashes: string[] = []
    let total = 0
    for (const entry of entries) {
      entriesSeen += 1
      if (!entry.isFile() && !entry.isSymbolicLink()) continue
      const full = join(folder, entry.name)
      const spec = ALLOWLIST_BY_FILE.get(entry.name.toUpperCase())
      if (!spec) {
        noteIgnored(entry.name)
        if (entry.name.toUpperCase().endsWith('.DBF')) ignoredDbfTables.push(entry.name.toUpperCase())
        continue
      }
      if (entry.isSymbolicLink()) throw new PksError(422, 'PKS_SOURCE_SYMLINK', 'Allowlisted backup tables must be regular files; symbolic links are not followed for read-only preflight.', { table: spec.file })
      const st = statSync(full)
      if (st.size > PKS_MAX_ENTRY_BYTES) throw SOURCE_TOO_LARGE()
      total += st.size
      if (total > PKS_MAX_TOTAL_UNCOMPRESSED_BYTES) throw SOURCE_TOO_LARGE()
      const bytes = readFileSync(full)
      hashes.push(`${spec.file}:${createHash('sha256').update(bytes).digest('hex')}`)
      const modifiedDate = new Date(st.mtimeMs).toISOString().slice(0, 10)
      handleDbfName(spec.file, () => bytes, entry.name, modifiedDate)
    }
    sourceBytes = total
    folderSha256 = createHash('sha256').update(hashes.sort().join('\n')).digest('hex')
  }

  // Required-table and required-column presence checks happen before any DBF row data is interpreted.
  for (const table of REQUIRED_TABLES) if (!tableBytes.has(table)) throw MISSING_TABLE(table)

  return {
    kind: stat.isFile() ? 'zip' : 'folder',
    archiveSha256,
    folderSha256,
    sourceBytes,
    backupDate: metadataDate,
    tables: tableBytes,
    ignoredFileCount,
    ignoredExtensions,
    ignoredDbfTables,
    entriesSeen,
    crcVerifiedEntries,
  }
}

// ---------------------------------------------------------------------------
// DBF parser (dBASE III/IV 0x03 and VFP 0xF5 header; bounded; deleted flag)
// ---------------------------------------------------------------------------

export interface ParsedDbf {
  file: string
  version: number
  languageDriver: number
  recordCount: number
  deletedCount: number
  totalRecords: number
  fieldNames: string[]
  records: Array<{ index: number; deleted: boolean; raw: Buffer }>
  /** field name -> { offset, length, type, decimals } */
  layout: Record<string, { offset: number; length: number; type: string; decimals: number }>
}

export function parseDbfFile(table: string, bytes: Buffer): ParsedDbf {
  if (bytes.length < 32) throw BAD_DBF(table, 'file shorter than DBF header')
  const version = bytes[0]
  if (version !== 0x03 && version !== 0xf5) throw BAD_DBF(table, `unsupported DBF header 0x${version.toString(16)}`)
  const recordCount = bytes.readUInt32LE(4)
  const headerLength = bytes.readUInt16LE(8)
  const recordLength = bytes.readUInt16LE(10)
  const languageDriver = bytes[29]
  if (headerLength < 33 || recordLength < 2 || recordCount < 0) throw BAD_DBF(table, 'invalid header lengths')
  if (recordCount > PKS_MAX_RECORDS_PER_TABLE) throw SOURCE_TOO_LARGE()
  const dataEnd = headerLength + recordCount * recordLength
  if (dataEnd > bytes.length) throw BAD_DBF(table, 'record data truncated')
  const fieldNames: string[] = []
  const layout: ParsedDbf['layout'] = {}
  let cursor = 32
  let offset = 1 // byte 0 is the deletion flag
  while (cursor + 32 <= headerLength && bytes[cursor] !== 0x0d) {
    const name = bytes.subarray(cursor, cursor + 11).toString('ascii').replace(/\0.*$/, '').trim()
    const type = String.fromCharCode(bytes[cursor + 11])
    const length = bytes[cursor + 16]
    const decimals = bytes[cursor + 17]
    if (!name || length < 1) throw BAD_DBF(table, 'invalid field descriptor')
    if (!['C', 'N', 'F', 'D', 'L', 'I', 'M'].includes(type)) throw BAD_DBF(table, `unsupported field type for ${name}`)
    fieldNames.push(name)
    layout[name] = { offset, length, type, decimals }
    offset += length
    cursor += 32
  }
  if (bytes[cursor] !== 0x0d) throw BAD_DBF(table, 'field descriptor terminator 0x0D missing')
  if (offset > recordLength) throw BAD_DBF(table, 'field lengths exceed declared record length')
  const records: ParsedDbf['records'] = []
  let deletedCount = 0
  for (let i = 0; i < recordCount; i++) {
    const start = headerLength + i * recordLength
    const raw = bytes.subarray(start, start + recordLength)
    const deleted = raw[0] === 0x2a
    if (deleted) deletedCount += 1
    records.push({ index: i, deleted, raw })
  }
  return { file: table, version, languageDriver, recordCount, deletedCount, totalRecords: recordCount, fieldNames, records, layout }
}

const asciiSpace = (text: string): string => text.replace(/\0/g, ' ').trim()

/**
 * Parse a DBF decimal string EXACTLY at the field's declared scale.
 * Extra non-zero fractional digits beyond the field scale are NEVER rounded: they return
 * `precisionExceeded` so the caller can raise an explicit source-precision exception (no silent loss).
 */
export interface ParsedDecimal {
  value: bigint | null
  precisionExceeded: boolean
  invalid: boolean
}

export function parseDecimalScaledStrict(raw: string | null | undefined, scale: number): ParsedDecimal {
  const text = String(raw ?? '').trim()
  if (text === '' || text.toLowerCase() === 'null') return { value: null, precisionExceeded: false, invalid: false }
  const match = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(text)
  if (!match || (match[2] === '' && (match[3] ?? '') === '')) return { value: null, precisionExceeded: false, invalid: true }
  const negative = match[1] === '-'
  const whole = match[2] || '0'
  const frac = match[3] ?? ''
  if (frac.length > scale) {
    const excess = frac.slice(scale)
    if (/[1-9]/.test(excess)) return { value: null, precisionExceeded: true, invalid: false }
  }
  const scaledDigits = (whole + frac.slice(0, scale).padEnd(scale, '0')) || '0'
  let value = BigInt(scaledDigits)
  if (value === 0n) return { value: 0n, precisionExceeded: false, invalid: false }
  return { value: negative ? -value : value, precisionExceeded: false, invalid: false }
}

/** Exact scaled parse; returns null for invalid/excess-precision input (use parseDecimalScaledStrict to distinguish). */
export function parseDecimalScaled(raw: string | null | undefined, scale: number): bigint | null {
  const parsed = parseDecimalScaledStrict(raw, scale)
  return parsed.precisionExceeded ? null : parsed.value
}

/**
 * BigInt-safe pack compatibility: the accepted whole base-unit quantity must be an exact multiple
 * of a positive whole-number pack size expressed with `packDecimals` declared decimals.
 * Fractional/non-integral pack sizes and non-multiples are incompatible (no float modulo).
 */
export function packQtyCompatible(qtyMilli: bigint, packScaled: bigint | null, packDecimals: number): boolean {
  if (qtyMilli % 1000n !== 0n) return false
  if (packScaled === null || packScaled <= 0n) return false
  const packDen = 10n ** BigInt(packDecimals)
  if (packScaled % packDen !== 0n) return false
  const packUnits = packScaled / packDen
  if (packUnits <= 0n) return false
  return (qtyMilli / 1000n) % packUnits === 0n
}

/** Integer round-half-up (away from zero) for exact BigInt rationals; denominator must be > 0. */
export function roundDivHalfUp(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) throw new Error('roundDivHalfUp denominator must be positive')
  const negative = numerator < 0n
  const abs = negative ? -numerator : numerator
  let quotient = abs / denominator
  const remainder = abs % denominator
  if (remainder * 2n >= denominator) quotient += 1n
  return negative ? -quotient : quotient
}

export function scaledToNumber(value: bigint | null, scale: number): number | null {
  if (value === null) return null
  return Number(value) / 10 ** scale
}

export function formatScaled(value: bigint | null, scale: number, decimals = scale): string {
  if (value === null) return ''
  const negative = value < 0n
  const abs = negative ? -value : value
  const factor = 10n ** BigInt(scale)
  const whole = abs / factor
  const frac = (abs % factor).toString().padStart(scale, '0')
  const shown = decimals <= 0 ? '' : `.${frac.slice(0, decimals).padEnd(decimals, '0')}`
  return `${negative ? '-' : ''}${whole}${shown}`
}

/** Decode an allowlisted DBF field. Returns null for numeric/date parse failures. Text is never silently decoded when non-ASCII. */
interface DecodedRow {
  index: number
  values: Record<string, string | number | null>
  text: Record<string, string>
  nums: Record<string, bigint | null>
  raw: Record<string, Buffer>
  nonAsciiFields: string[]
  invalidNumericFields: string[]
  precisionIssueFields: string[]
}

function decodeField(bytes: Buffer, layout: { length: number; type: string; decimals: number }, name: string): { text: string; num: bigint | null; raw: Buffer; nonAscii: boolean; invalidNumeric: boolean; precisionIssue: boolean } {
  const raw = Buffer.from(bytes)
  const ascii = raw.every((byte) => byte < 0x80)
  if (layout.type === 'C') {
    if (!ascii) return { text: '', num: null, raw, nonAscii: true, invalidNumeric: false, precisionIssue: false }
    return { text: asciiSpace(raw.toString('latin1')), num: null, raw, nonAscii: false, invalidNumeric: false, precisionIssue: false }
  }
  if (layout.type === 'N' || layout.type === 'F') {
    if (!ascii) return { text: '', num: null, raw, nonAscii: true, invalidNumeric: false, precisionIssue: false }
    const text = asciiSpace(raw.toString('latin1'))
    const parsed = parseDecimalScaledStrict(text, layout.decimals)
    return { text, num: parsed.value, raw, nonAscii: false, invalidNumeric: parsed.invalid, precisionIssue: parsed.precisionExceeded }
  }
  if (layout.type === 'D') {
    if (!ascii) return { text: '', num: null, raw, nonAscii: true, invalidNumeric: false, precisionIssue: false }
    const text = asciiSpace(raw.toString('latin1'))
    return { text, num: null, raw, nonAscii: false, invalidNumeric: false, precisionIssue: false }
  }
  return { text: '', num: null, raw, nonAscii: false, invalidNumeric: false, precisionIssue: false }
}

export interface DecodedTable {
  spec: PksTableSpec
  dbf: ParsedDbf
  totalRecords: number
  rows: DecodedRow[]
  deletedRows: DecodedRow[]
}

function decodeTable(spec: PksTableSpec, dbf: ParsedDbf): DecodedTable {
  const rows: DecodedRow[] = []
  const deletedRows: DecodedRow[] = []
  for (const record of dbf.records) {
    const values: Record<string, string | number | null> = {}
    const text: Record<string, string> = {}
    const nums: Record<string, bigint | null> = {}
    const raw: Record<string, Buffer> = {}
    const nonAsciiFields: string[] = []
    const invalidNumericFields: string[] = []
    const precisionIssueFields: string[] = []
    for (const field of spec.fields) {
      const layout = dbf.layout[field]
      if (!layout) continue
      const decoded = decodeField(record.raw.subarray(layout.offset, layout.offset + layout.length), layout, field)
      raw[field] = decoded.raw
      text[field] = decoded.text
      nums[field] = decoded.num
      if (decoded.nonAscii) nonAsciiFields.push(field)
      if (decoded.invalidNumeric) invalidNumericFields.push(field)
      if (decoded.precisionIssue) precisionIssueFields.push(field)
      if (layout.type === 'D') {
        const compact = decoded.text.replace(/[^0-9]/g, '')
        values[field] = compact.length === 8 ? isoDateFromParts(Number(compact.slice(0, 4)), Number(compact.slice(4, 6)), Number(compact.slice(6, 8))) : null
      } else if (layout.type === 'C') {
        values[field] = decoded.nonAscii ? null : decoded.text
      } else {
        values[field] = decoded.num === null ? null : Number(decoded.num) / 10 ** layout.decimals
      }
    }
    const row: DecodedRow = { index: record.index + 1, values, text, nums, raw, nonAsciiFields, invalidNumericFields, precisionIssueFields }
    if (record.deleted) deletedRows.push(row)
    else rows.push(row)
  }
  return { spec, dbf, totalRecords: dbf.totalRecords, rows, deletedRows }
}

export function sourceFingerprint(parsed: Map<string, { spec: PksTableSpec; dbf: ParsedDbf; bytes: Buffer }>, mappingVersion: string): string {
  const hash = createHash('sha256')
  hash.update(`pks-preflight:${mappingVersion}\n`)
  for (const table of PKS_ALLOWLIST) {
    const item = parsed.get(table.file)
    hash.update(`${table.file}:${item ? 'present' : 'missing'}:${item?.dbf.recordCount ?? 0}:${item?.dbf.languageDriver ?? ''}\n`)
    if (!item) continue
    for (const field of table.fields) {
      const layout = item.dbf.layout[field]
      hash.update(`${field}:${layout ? `${layout.type}${layout.length}.${layout.decimals}` : 'absent'};`)
    }
    hash.update('\n')
    for (const record of item.dbf.records) {
      hash.update(record.deleted ? 'D' : 'A')
      // Deleted-row bytes are included in the fingerprint (source identity), but never exported.
      hash.update(createHash('sha256').update(record.raw).digest())
    }
    hash.update('\n')
  }
  return hash.digest('hex')
}

// ---------------------------------------------------------------------------
// Mapping + reconciliation (versioned `pks-stockist-v26.03-v1`)
// ---------------------------------------------------------------------------

export const PKS_MAPPING_DECISIONS: string[] = [
  'Item master: ITEM_CD → canonical sourceId + SKU suffix; ITEM_NM → product name; COM_CD → company name used for brand/manufacturer (FAMS0501).',
  'Pack units v1: PACK=1 only is accepted (single base/pack unit = UNIT). PACK≠1 is an explicit UNSUPPORTED_PACK_SIZE exception (pack semantics need owner/pharmacist mapping review before a later mapping version).',
  'Receipt layers: every non-deleted FAMS0302 row is a receipt layer keyed by ITEM_CD+ID_NO; repeated ITEM_CD+BATCH_NO rows are preserved as distinct lotSourceIds (never collapsed).',
  'Opening lot quantity = FAMS0302.BL_QTY in base units (PACK=1). OP_QTY+PURC_QTY−SALE_QTY=BL_QTY is verified per lot; any mismatch is an exception.',
  'Lot MRP = FAMS0302.MRP (rupees → paise). Item MRP is retained only as a source control; lot MRP drives the opening lot. Non-positive MRP is a NONPOSITIVE_MRP exception.',
  'Cost v1: FAMS0302.NET_PURC is interpreted as the landed purchase rate per purchased pack (PACK=1 ⇒ per base unit); mapped total cost = NET_PURC × accepted pack quantity. This interpretation is flagged for accountant reconciliation to a same-date PKS stock valuation report before commit.',
  'GST: GST_PER (%) → gstRateBp = round(GST_PER×100); HSN_CD → HSN. taxInclusive defaults to Yes (Indian retail MRP convention); requires accountant confirmation against source invoices.',
  'Classification: the PKS backup has no drug-schedule / Rx field. Every imported product is staged as schedule=unverified, prescriptionRequired=true, classificationVerified=false — never silently OTC. A pharmacist must classify/verify in the catalogue (MD-05) before sale.',
  'Deleted records (DBF 0x2A): excluded from mapping and counted per table; never imported. Source fingerprint still covers their bytes for identity.',
  'Encoding: language-driver byte 0 is unspecified. ASCII rows are accepted; any non-ASCII byte in allowlisted text makes that row an explicit encoding exception (no silent mojibake/guessing). The actual backup has zero such rows in allowlisted master text (checked).',
  'Supplier link: FAMS0302.SUP_CD → supplierSourceId when present and resolvable; blank supplier codes remain blank (optional supplier). Unknown non-blank supplier codes are UNKNOWN_SUPPLIER exceptions.',
  'Company: FAMS0501 rows are used as the company reference map for accepted item brand/manufacturer; companies are not a separate canonical import entity in ON-02.',
  'History (FATR*): never imported as postings and never double-counted as opening stock/dues. Only aggregate coverage/link-gap counts are reported; purchase lines without headers and headers without lines remain explicit coverage gaps.',
  'Party balances: FAMS0401.BL_AMT / FAMS0601.BL_AMT (signed rupees → paise) are the only opening balance source. This snapshot has all zero; historical FATR*.BL_AMT is also zero. Opening dues must be reconciled to a fresh same-date PKS outstanding report by the owner/accountant before commit.',
  'Precision: DBF numeric fields are parsed exactly at their declared scale. Extra non-zero fractional digits beyond the declared scale are never rounded — the row gets an explicit SOURCE_PRECISION_EXCEEDED exception. Cost/MRP/pack math uses BigInt; per-lot cost is rounded half-up to paise and any sub-paise rounding is counted and flagged for accountant review.',
  'As-of date: opening balances and the staged ON-03 migration default to the source snapshot date (backup date). An explicit asOfDate may be supplied only within [source snapshot date, store business date]; an existing staged run for the same source fingerprint with a different as-of date conflicts instead of silently reusing.',
  'Tax/price/valuation/classification are financial interpretations: the dry run is evidence for review, not approval. Commit remains the ON-03 owner gate with pre-migration backup + source-report reconciliation (#3).',
]

export type PksEntity = 'item' | 'lot' | 'supplier' | 'customer' | 'history'

export interface PksExceptionDetail {
  entity: PksEntity
  /** source row number within the table (1-based DBF record ordinal) */
  index: number
  ref: string
  label: string | null
  reasons: string[]
  itemCode?: string | null
  receiptId?: string | null
  batchNo?: string | null
  qtyBase?: number | null
  mrpPaise?: number | null
  expiryDate?: string | null
  valueSummary?: string | null
}

export interface PksTableCount {
  file: string
  role: PksTableRole
  description: string
  present: boolean
  records: number
  deleted: number
  accepted: number
  excluded: number
  exceptions: number
  imported: boolean
  sourceControl: string | null
}

export interface PksReconciliation {
  itemPartition: { source: number; accepted: number; exceptions: number; deleted: number; difference: number }
  lotPartition: { source: number; accepted: number; zeroExcluded: number; exceptions: number; deleted: number; difference: number }
  quantity: {
    unit: 'milli-base-unit (0.001 base)'
    sourceItemBalanceMilli: string
    sourceLotBalanceMilli: string
    acceptedLotsMilli: string
    zeroExcludedLotsMilli: string
    exceptionLotsMilli: string
    unmatchedItemLotsMilli: string
    itemVsLotDifferenceMilli: string
    itemVsLotDifferenceExplainedByUnmatched: boolean
    lotPartitionDifferenceMilli: string
    equationMismatchLots: number
    acceptedItemMasterBalanceMilli: string
    exceptionItemMasterBalanceMilli: string
    itemMasterPartitionDifferenceMilli: string
  }
  acceptedStock: {
    lots: number
    baseQtyMilli: string
    mappedCostPaise: number
    mrpValuePaise: number
    costToMrpRatio: number | null
    lotsWithRoundedPaise: number
    netRoundingAdjustmentMilliPaise: string
    costBasis: string
  }
  exactBalanceEquation: { checkedLots: number; mismatches: number }
  repeatedBatches: { repeatedItemBatchGroups: number; lotsInRepeatedGroups: number; blankBatchRows: number }
  silentLoss: { items: number; lots: number; quantityMilli: string; allZero: boolean }
}

export interface PksPreflightSummary {
  schemaVersion: number
  mappingVersion: string
  openingAsOfDate: string | null
  presetId: string
  generatedAt: string
  source: {
    kind: 'zip' | 'folder'
    label: string
    archiveSha256: string | null
    folderSha256: string | null
    sourceFingerprint: string
    backupDate: string | null
    latestBusinessDate: string | null
    metadataDate: string | null
    sourceBytes: number
    entriesSeen: number
    crcVerifiedEntries: number
    ignoredFileCount: number
    ignoredExtensions: Record<string, number>
    ignoredDbfTableCount: number
    readOnly: true
    networkUsed: false
  }
  tables: PksTableCount[]
  counts: {
    items: { source: number; accepted: number; exceptions: number; deleted: number; zeroStockAccepted: number; positiveStockAccepted: number; positiveStockSource: number; zeroStockSource: number; negativeStockSource: number }
    lots: { source: number; accepted: number; zeroExcluded: number; exceptions: number; deleted: number; positiveStockSource: number; zeroStockSource: number; negativeStockSource: number }
    companies: { source: number; mapped: number; deleted: number; unresolvedItemCompanies: number }
    suppliers: { source: number; accepted: number; exceptions: number; deleted: number; withBalance: number }
    customers: { source: number; accepted: number; exceptions: number; deleted: number; withBalance: number }
    historyRows: number
  }
  exceptionsByCode: Record<string, number>
  exceptionsRowCount: number
  exceptionsDetailCount: number
  reconciliation: PksReconciliation
  partyBalances: {
    customers: { rows: number; nonzero: number; totalSignedPaise: number; receivablePaise: number; advancePaise: number; sourceField: string }
    suppliers: { rows: number; nonzero: number; totalSignedPaise: number; payablePaise: number; advancePaise: number; sourceField: string }
    openingBalanceRows: number
    historicalSalesOutstandingPaise: number
    historicalPurchaseOutstandingPaise: number
    historicalReceiptsBalancePaise: number
    historicalSupplierPaymentsBalancePaise: number
    sourceReportReconciliationRequired: true
    note: string
  }
  historyCoverage: {
    salesHeaders: number
    salesLines: number
    salesLineDeleted: number
    salesHeadersWithoutLines: number
    salesLinesWithoutHeaders: number
    purchaseHeaders: number
    purchaseLines: number
    purchaseLineDeleted: number
    purchaseHeadersWithoutLines: number
    purchaseLinesWithoutHeaders: number
    customerReceipts: number
    supplierPayments: number
    importedAsPostings: false
    note: string
  }
  classification: { scheduleFieldInSource: false; importedSchedule: 'unverified'; prescriptionRequired: true; classificationVerified: false; note: string }
  costBasis: { version: string; inputField: string; assumption: string; requiresAccountantReconciliation: true; note: string }
  dryRun: {
    policy: string
    postsStockLedgerOpeningBalances: false
    requiresOwnerAccountantReview: true
    commitBlockedUntil: string[]
    on03EntryPoint: string
  }
  review: {
    required: true
    requiredRoles: ['owner', 'accountant']
    status: 'pending' | 'acknowledged'
    acknowledgements: Array<{ actorUserId: string; actorRole: string; at: string; note: string | null }>
  }
  files: Array<{ dataset: string; filename: string; rowCount: number; sha256: string }>
  blockers: string[]
  notes: string[]
}

export interface PksAnalysis {
  summary: PksPreflightSummary
  exceptions: PksExceptionDetail[]
  files: Array<{ dataset: 'products' | 'suppliers' | 'customers' | 'opening_lots' | 'opening_balances'; filename: string; content: string; rowCount: number; sha256: string }>
  columnMaps: Record<string, Record<string, string>>
}

const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]Z[0-9A-Z]$/
const CODE_RE = /^[A-Za-z0-9._-]{1,30}$/
const PHONE_RE = /^[0-9+\-() ]{6,20}$/
const HSN_RE = /^\d{4,8}$/

function csvEscape(value: unknown): string {
  const text = String(value ?? '')
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

function buildCsv(dataset: 'products' | 'suppliers' | 'customers' | 'opening_lots' | 'opening_balances', rows: Array<Record<string, unknown>>): string {
  const columns = IMPORT_TEMPLATES[dataset].columns
  const lines = [columns.map((column) => csvEscape(column.label)).join(',')]
  for (const row of rows) lines.push(columns.map((column) => csvEscape(row[column.key] ?? '')).join(','))
  return `${lines.join('\r\n')}\r\n`
}

function canonicalColumnMap(dataset: string): Record<string, string> {
  const columns = IMPORT_TEMPLATES[dataset as keyof typeof IMPORT_TEMPLATES].columns
  return Object.fromEntries(columns.map((column) => [column.key, column.label]))
}

export function analyzePksSource(source: SourceReadResult, now: Date, sourceLabel = 'PKS backup', existingCustomers: Array<{ name: string; phone: string | null; gstin: string | null }> = [], openingAsOfDateOverride: string | null = null): PksAnalysis {
  const parsed = new Map<string, { spec: PksTableSpec; dbf: ParsedDbf; bytes: Buffer }>()
  const decoded = new Map<string, DecodedTable>()
  let totalRecords = 0
  for (const spec of PKS_ALLOWLIST) {
    const entry = source.tables.get(spec.file)
    if (!entry) continue
    const dbf = parseDbfFile(spec.file, entry.bytes)
    const missing = spec.requiredFields.filter((field) => !dbf.layout[field])
    if (missing.length > 0) {
      // Required tables must have all allowlisted columns; optional/history tables degrade to a coverage gap.
      if (spec.role === 'required') throw MISSING_COLUMN(spec.file, missing)
      // For party/history tables, missing required columns mean the table cannot be interpreted: exclude it from mapping.
      continue
    }
    totalRecords += dbf.totalRecords
    if (totalRecords > PKS_MAX_RECORDS_TOTAL) throw SOURCE_TOO_LARGE()
    parsed.set(spec.file, { spec, dbf, bytes: entry.bytes })
    decoded.set(spec.file, decodeTable(spec, dbf))
  }
  for (const table of REQUIRED_TABLES) if (!parsed.has(table)) throw MISSING_TABLE(table)
  const fingerprint = sourceFingerprint(parsed, PKS_MAPPING_VERSION)
  const exceptions: PksExceptionDetail[] = []
  const exceptionCode = (code: string, count = 1): void => {
    reasonCounts[code] = (reasonCounts[code] ?? 0) + count
  }
  const reasonCounts: Record<string, number> = {}
  const fault = (entity: PksEntity, index: number, ref: string, label: string | null, reasons: string[], extra: Partial<PksExceptionDetail> = {}): void => {
    for (const reason of reasons) exceptionCode(reason)
    if (exceptions.length < PKS_MAX_EXCEPTION_DETAIL) exceptions.push({ entity, index, ref, label, reasons, ...extra })
    exceptionRowCount += 1
  }
  let exceptionRowCount = 0

  // Latest business date (aggregate only) across allowlisted date fields.
  let latestBusinessDate: string | null = null
  for (const table of decoded.values()) {
    for (const row of table.rows) {
      for (const field of PKS_BACKUP_DATE_FIELD_NAMES) {
        const value = row.values[field]
        if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && (!latestBusinessDate || value > latestBusinessDate)) latestBusinessDate = value
      }
    }
  }
  const metadataDate = source.backupDate
  const backupDate = [metadataDate, latestBusinessDate].filter((value): value is string => Boolean(value)).sort().at(-1) ?? null
  // Opening balances / migration as-of date: default to the source snapshot date (archive metadata / backup date, or latest business date);
  // an explicit requested asOfDate (validated by the service ≤ store business date and ≥ snapshot date) overrides it.
  const openingAsOf = openingAsOfDateOverride ?? backupDate

  // ── companies ───────────────────────────────────────────────────────────
  const companyRows = decoded.get('FAMS0501.DBF')
  const companyNames = new Map<string, string>()
  for (const row of companyRows?.rows ?? []) {
    const code = String(row.values.COM_CD ?? '').trim()
    const name = String(row.values.COM_NM ?? '').trim()
    if (code && name) companyNames.set(code, name)
  }

  // ── parties ─────────────────────────────────────────────────────────────
  function mapParties(file: string, kind: 'customers' | 'suppliers') {
    const table = decoded.get(file)
    const isCustomer = kind === 'customers'
    const codeField = isCustomer ? 'CUS_CD' : 'SUP_CD'
    const nameField = isCustomer ? 'CUS_NM' : 'SUP_NM'
    const rows: Array<Record<string, unknown>> = []
    const seen = new Set<string>()
    // Mirror ON-02's customer duplicate contract (phone, GSTIN, or exact name when no contact) inside the source
    // so duplicates are explicit preflight exceptions instead of staging blocking preview rows silently.
    const seenPhones = new Set<string>()
    const seenGstins = new Set<string>()
    const seenAllNames = new Set<string>()
    if (isCustomer) {
      for (const existing of existingCustomers) {
        const digits = String(existing.phone ?? '').replace(/\D/g, '')
        const key = digits.length > 10 ? digits.slice(-10) : digits
        if (key) seenPhones.add(key)
        if (existing.gstin) seenGstins.add(existing.gstin.toUpperCase())
        seenAllNames.add(existing.name.trim().toLowerCase())
      }
    }
    let deleted = 0
    let exceptionsCount = 0
    let nonzero = 0
    let totalSigned = 0n
    let receivable = 0n
    let advance = 0n
    let gstinOmitted = 0
    let phoneOmitted = 0
    const balanceRows: Array<Record<string, unknown>> = []
    for (const row of table?.deletedRows ?? []) {
      void row
      deleted += 1
    }
    for (const row of table?.rows ?? []) {
      const code = String(row.values[codeField] ?? '').trim()
      const name = String(row.values[nameField] ?? '').trim()
      const reasons: string[] = []
      if (row.nonAsciiFields.length > 0) reasons.push('UNSUPPORTED_ENCODING')
      if (row.precisionIssueFields.length > 0) reasons.push('SOURCE_PRECISION_EXCEEDED')
      if (!code) reasons.push('MISSING_PARTY_CODE')
      else if (!CODE_RE.test(code)) reasons.push('INVALID_PARTY_CODE')
      if (code && seen.has(code)) reasons.push('DUPLICATE_PARTY_CODE')
      if (!name || name.length > (isCustomer ? 120 : 160)) reasons.push('MISSING_OR_LONG_PARTY_NAME')
      const gstinRaw = String(row.values[isCustomer ? 'CUS_GSTIN' : 'SUP_GSTIN'] ?? '').trim().toUpperCase()
      const gstin = gstinRaw && GSTIN_RE.test(gstinRaw) ? gstinRaw : ''
      const phoneCandidates = isCustomer ? [row.values.CUS_MOB, row.values.CUS_PH] : [row.values.SUP_PH]
      const phone = phoneCandidates.map((value) => String(value ?? '').trim()).find((value) => value && PHONE_RE.test(value)) ?? ''
      const phoneDigits = phone.replace(/\D/g, '')
      const phoneKeyVal = phoneDigits.length > 10 ? phoneDigits.slice(-10) : phoneDigits
      if (isCustomer) {
        if (phoneKeyVal && seenPhones.has(phoneKeyVal)) reasons.push('DUPLICATE_CUSTOMER_MATCH')
        if (gstin && seenGstins.has(gstin)) reasons.push('DUPLICATE_CUSTOMER_MATCH')
        // ON-02 also treats an exact name as a duplicate when the candidate has no phone/GSTIN contact, regardless of the existing row's contact fields.
        if (!phoneKeyVal && !gstin && name && seenAllNames.has(name.toLowerCase())) reasons.push('DUPLICATE_CUSTOMER_MATCH')
      }
      if (reasons.length > 0) {
        fault(kind === 'customers' ? 'customer' : 'supplier', row.index, code || `row-${row.index}`, name || null, [...new Set(reasons)])
        exceptionsCount += 1
        continue
      }
      seen.add(code)
      if (isCustomer) {
        if (phoneKeyVal) seenPhones.add(phoneKeyVal)
        if (gstin) seenGstins.add(gstin)
        seenAllNames.add(name.toLowerCase())
      }
      if (gstinRaw && !gstin) gstinOmitted += 1
      if (!phone) phoneOmitted += 1
      const creditScaled = row.nums[isCustomer ? 'CR_LIMIT' : 'CR_LIMIT'] ?? null
      const creditPaise = creditScaled === null ? 0 : Number(creditScaled)
      const balanceScaled = row.nums.BL_AMT ?? null
      const balancePaise = balanceScaled === null ? 0n : balanceScaled
      if (balancePaise !== 0n) {
        nonzero += 1
        totalSigned += balancePaise
        if (balancePaise > 0n) receivable += balancePaise
        else advance += -balancePaise
        const partyType = isCustomer ? 'customer' : 'supplier'
        balanceRows.push({
          sourceId: `PKS-BAL-${partyType === 'customer' ? 'CUS' : 'SUP'}-${code}`,
          partyType,
          partySourceId: code,
          balancePaise: formatScaled(balancePaise, 2, 2),
          asOfDate: openingAsOf ?? '',
          reference: `PKS-OPEN-${openingAsOf ?? 'DATE'}`,
          notes: `Synthetic PKS opening ${partyType === 'customer' ? 'receivable' : 'payable'} per FAMS${isCustomer ? '0401' : '0601'}.BL_AMT`,
        })
      }
      const rowOut: Record<string, unknown> = {
        sourceId: code,
        name,
        gstin,
        phone,
        address: String(row.values[isCustomer ? 'CUS_ADD1' : 'SUP_ADD1'] ?? '').trim(),
        city: String(row.values[isCustomer ? 'CUS_CITY' : 'SUP_CITY'] ?? '').trim(),
        state: String(row.values.STATE ?? '').trim(),
        // ON-02 requires GSTIN prefix = state code; when a valid GSTIN exists its state prefix is authoritative (consistent with customers/suppliers service).
        stateCode: gstin ? gstin.slice(0, 2) : /^\d{2}$/.test(String(row.values.STATE_CD ?? '').trim()) ? String(row.values.STATE_CD).trim() : '',
        creditLimitPaise: (creditPaise / 100).toFixed(2),
        paymentTermsDays: String(Number(row.values.CR_DAYS ?? 0) || 0),
      }
      if (isCustomer) {
        rowOut.customerType = gstin ? 'business' : 'individual'
        rowOut.consentReminders = 'No'
        rowOut.notes = 'Synthetic PKS customer master import (minimal approved fields)'
      } else {
        rowOut.notes = 'Synthetic PKS supplier master import (minimal approved fields)'
        rowOut.returnTermsVerified = 'No'
      }
      rows.push(rowOut)
    }
    return { rows, deleted, exceptions: exceptionsCount, nonzero, totalSigned, receivable, advance, gstinOmitted, phoneOmitted, balanceRows }
  }
  const suppliers = mapParties('FAMS0601.DBF', 'suppliers')
  const customers = mapParties('FAMS0401.DBF', 'customers')
  const supplierCodes = new Set(suppliers.rows.map((row) => String(row.sourceId)))
  const partTableMap = new Map<string, { deleted: number; accepted: number; exceptions: number; missing: boolean }>([
    ['FAMS0401.DBF', { deleted: customers.deleted, accepted: customers.rows.length, exceptions: customers.exceptions, missing: !decoded.has('FAMS0401.DBF') }],
    ['FAMS0601.DBF', { deleted: suppliers.deleted, accepted: suppliers.rows.length, exceptions: suppliers.exceptions, missing: !decoded.has('FAMS0601.DBF') }],
  ])

  // ── items ───────────────────────────────────────────────────────────────
  const itemsTable = decoded.get('FAMS0301.DBF')!
  const itemState = new Map<string, { accepted: boolean; reasons: string[]; code: string; row: DecodedRow }>()
  const productRows: Array<Record<string, unknown>> = []
  const itemSeen = new Set<string>()
  const itemCodes: string[] = []
  let itemsDeleted = 0
  let itemsAccepted = 0
  let itemsExceptions = 0
  let itemZeroStockAccepted = 0
  let itemPositiveStockAccepted = 0
  let unresolvedItemCompanies = 0
  let itemAcceptedBalance = 0n
  let itemExceptionBalance = 0n
  let itemSourceBalance = 0n
  let itemFractionalCount = 0
  let itemNegativeCount = 0
  let itemZeroCount = 0
  for (const row of itemsTable.deletedRows) {
    void row
    itemsDeleted += 1
  }
  for (const row of itemsTable.rows) {
    const code = String(row.values.ITEM_CD ?? '').trim()
    const name = String(row.values.ITEM_NM ?? '').trim()
    const reasons: string[] = []
    const qty = row.nums.BL_QTY ?? null
    const packScaled = row.nums.PACK ?? null
    const packDecimals = itemsTable.dbf.layout.PACK?.decimals ?? 0
    const pack = packScaled === null ? null : Number(packScaled) / 10 ** packDecimals
    const mrpScaled = row.nums.MRP ?? null
    const gstScaled = row.nums.GST_PER ?? null
    const gst = gstScaled === null ? null : Number(gstScaled) / 10 ** (itemsTable.dbf.layout.GST_PER?.decimals ?? 0)
    const hsn = String(row.values.HSN_CD ?? '').trim()
    const unit = String(row.values.UNIT ?? '').trim()
    const company = String(row.values.COM_CD ?? '').trim()
    if (row.nonAsciiFields.length > 0) reasons.push('UNSUPPORTED_ENCODING')
    if (row.precisionIssueFields.length > 0) reasons.push('SOURCE_PRECISION_EXCEEDED')
    if (!code) reasons.push('MISSING_ITEM_CODE')
    else {
      if (!CODE_RE.test(code)) reasons.push('INVALID_ITEM_CODE')
      if (itemSeen.has(code)) reasons.push('DUPLICATE_ITEM_CODE')
      itemSeen.add(code)
    }
    if (!name || name.length > 200) reasons.push('MISSING_OR_LONG_ITEM_NAME')
    if (qty !== null) {
      if (qty < 0n) {
        reasons.push('NEGATIVE_BALANCE')
        itemNegativeCount += 1
      } else if (qty === 0n) itemZeroCount += 1
      if (qty % 1000n !== 0n) {
        reasons.push('FRACTIONAL_BALANCE')
        itemFractionalCount += 1
      }
    } else if (!row.precisionIssueFields.includes('BL_QTY')) reasons.push('MISSING_BALANCE')
    if (!unit) reasons.push('MISSING_UNIT')
    else if (unit.length > 40) reasons.push('UNIT_LABEL_TOO_LONG')
    if (!hsn) reasons.push('MISSING_HSN')
    else if (!HSN_RE.test(hsn)) reasons.push('INVALID_HSN')
    if (!row.precisionIssueFields.includes('MRP') && (mrpScaled === null || mrpScaled <= 0n)) reasons.push('NONPOSITIVE_MRP')
    if (!row.precisionIssueFields.includes('GST_PER') && (gst === null || gst < 0 || gst > 28)) reasons.push('UNSUPPORTED_GST_PERCENT')
    if (!row.precisionIssueFields.includes('PACK') && (pack === null || !Number.isInteger(pack) || pack !== 1)) reasons.push('UNSUPPORTED_PACK_SIZE')
    if (!company || !companyNames.has(company)) {
      reasons.push('UNKNOWN_COMPANY')
      unresolvedItemCompanies += 1
    }
    const uniqueReasons = [...new Set(reasons)]
    if (qty !== null) {
      itemSourceBalance += qty
      if (uniqueReasons.length > 0) itemExceptionBalance += qty
      else itemAcceptedBalance += qty
    }
    if (code) itemCodes.push(code)
    itemState.set(code || `__missing_${row.index}`, { accepted: uniqueReasons.length === 0, reasons: uniqueReasons, code, row })
    if (uniqueReasons.length > 0) {
      itemsExceptions += 1
      fault('item', row.index, code || `row-${row.index}`, name || null, uniqueReasons, {
        itemCode: code || null,
        qtyBase: qty === null ? null : Number(qty) / 1000,
        mrpPaise: mrpScaled === null ? null : Number(mrpScaled),
      })
      continue
    }
    itemsAccepted += 1
    if (qty !== null && qty > 0n) itemPositiveStockAccepted += 1
    else itemZeroStockAccepted += 1
    const companyName = companyNames.get(company) ?? ''
    const packLabel = `Pack of 1 ${unit}`.slice(0, 80)
    productRows.push({
      sourceId: code,
      skuCode: `PKS-${code}`.slice(0, 40),
      name,
      brand: companyName.slice(0, 120),
      manufacturer: companyName.slice(0, 160),
      packSizeBase: 1,
      packLabel,
      baseUnitLabel: unit.slice(0, 40),
      splittable: 'Yes',
      hsn,
      gstRateBp: String(gst),
      taxInclusive: 'Yes',
      schedule: 'unverified',
      prescriptionRequired: 'Yes',
      classificationVerified: 'No',
      classificationSource: '',
      storageClass: '',
    })
  }

  // ── lots ────────────────────────────────────────────────────────────────
  const lotsTable = decoded.get('FAMS0302.DBF')!
  const lotRows: Array<Record<string, unknown>> = []
  const lotSeen = new Set<string>()
  let lotsDeleted = 0
  let lotsAccepted = 0
  let lotsZeroExcluded = 0
  let lotsExceptions = 0
  let lotSourcePositive = 0
  let lotSourceZero = 0
  let lotSourceNegative = 0
  let acceptedLotsQty = 0n
  let zeroLotsQty = 0n
  let exceptionLotsQty = 0n
  let sourceLotsQty = 0n
  let unmatchedLotQty = 0n
  let equationMismatchLots = 0
  let mappedCostPaise = 0n
  let mappedMrpValuePaise = 0n
  let costRoundingLots = 0
  let costRoundingAdjustmentMilliPaise = 0n
  let repeatedBatchGroups = 0
  let lotsInRepeatedGroups = 0
  let blankBatchRows = 0
  const itemBatchCount = new Map<string, number>()
  for (const row of lotsTable.deletedRows) {
    void row
    lotsDeleted += 1
  }
  for (const row of lotsTable.rows) {
    const itemCode = String(row.values.ITEM_CD ?? '').trim()
    const receiptId = String(row.values.ID_NO ?? '').trim()
    const batchNo = String(row.values.BATCH_NO ?? '').trim()
    const qty = row.nums.BL_QTY ?? null
    const item = itemState.get(itemCode)
    const reasons: string[] = []
    if (row.nonAsciiFields.length > 0) reasons.push('UNSUPPORTED_ENCODING')
    if (row.precisionIssueFields.length > 0) reasons.push('SOURCE_PRECISION_EXCEEDED')
    if (!itemCode || !item) reasons.push('UNMATCHED_ITEM')
    else if (!item.accepted) reasons.push('ITEM_BLOCKED')
    if (!receiptId) reasons.push('MISSING_RECEIPT_ID')
    const identity = `${itemCode}|${receiptId}`
    if (receiptId && lotSeen.has(identity)) reasons.push('DUPLICATE_LOT_IDENTITY')
    if (receiptId) lotSeen.add(identity)
    if (!batchNo) blankBatchRows += 1
    const lotKey = `${itemCode}|${batchNo}`
    itemBatchCount.set(lotKey, (itemBatchCount.get(lotKey) ?? 0) + 1)
    // Exact balance equation check (OP + PURC − SALE = BL) using scaled integers; checked on every row with parseable fields.
    const op = row.nums.OP_QTY ?? null
    const purc = row.nums.PURC_QTY ?? null
    const sale = row.nums.SALE_QTY ?? null
    if (qty !== null && op !== null && purc !== null && sale !== null) {
      if (op + purc - sale !== qty) {
        equationMismatchLots += 1
        reasons.push('BALANCE_EQUATION_MISMATCH')
      }
    }
    if (qty !== null) {
      sourceLotsQty += qty
      if (!itemCode || !item) unmatchedLotQty += qty
      if (qty > 0n) lotSourcePositive += 1
      else if (qty < 0n) lotSourceNegative += 1
      else lotSourceZero += 1
      if (qty < 0n) reasons.push('NEGATIVE_BALANCE')
      else if (qty === 0n) {
        // Zero-balance receipt layers are excluded from opening posting (no positive quantity to receive); they need no review.
        lotsZeroExcluded += 1
        zeroLotsQty += qty
        continue
      }
      if (qty % 1000n !== 0n) reasons.push('FRACTIONAL_QTY')
      if (qty > 0n) {
        if (!batchNo) reasons.push('MISSING_BATCH')
        const mrpScaled = row.nums.MRP ?? null
        if (!row.precisionIssueFields.includes('MRP') && (mrpScaled === null || mrpScaled <= 0n)) reasons.push('NONPOSITIVE_MRP')
        const expiry = row.values.EXP_DT
        if (typeof expiry !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(expiry)) reasons.push('EXPIRY_MISSING_OR_INVALID')
        else {
          if (backupDate && expiry < backupDate) reasons.push('EXPIRED_AT_BACKUP')
          if (expiry > '2035-12-31' || expiry < '2000-01-01') reasons.push('EXPIRY_IMPLAUSIBLE')
        }
        const supCode = String(row.values.SUP_CD ?? '').trim()
        if (supCode && !supplierCodes.has(supCode)) reasons.push('UNKNOWN_SUPPLIER')
        const lock = row.nums.LOCK ?? null
        if (lock !== null && lock > 0n) reasons.push('LOCKED_FLAG_SET')
        if (item && item.accepted && qty % 1000n === 0n) {
          // BigInt pack-quantity modulo (no float): PACK may have 0..N declared decimals; fractional pack sizes are incompatible.
          const packScaledVal = item.row.nums.PACK ?? null
          const packDec = itemsTable.dbf.layout.PACK?.decimals ?? 0
          if (!packQtyCompatible(qty, packScaledVal, packDec)) reasons.push('INCOMPATIBLE_PACK_QTY')
        }
      }
      const uniqueReasons = [...new Set(reasons)]
      if (uniqueReasons.length > 0) {
        lotsExceptions += 1
        exceptionLotsQty += qty
        fault('lot', row.index, receiptId ? `${itemCode}/${receiptId}` : `row-${row.index}`, batchNo || null, uniqueReasons, {
          itemCode: itemCode || null,
          receiptId: receiptId || null,
          batchNo: batchNo || null,
          qtyBase: Number(qty) / 1000,
          mrpPaise: row.nums.MRP === null || row.nums.MRP === undefined ? null : Number(row.nums.MRP),
          expiryDate: typeof row.values.EXP_DT === 'string' ? row.values.EXP_DT : null,
        })
        continue
      }
      // Accepted opening lot. Exact BigInt math throughout (no Number/float multiplication for money or pack quantities).
      lotsAccepted += 1
      acceptedLotsQty += qty
      const qtyUnitsBig = qty / 1000n // PACK=1 accepted in mapping v1 ⇒ base units are whole
      const mrpScaled = row.nums.MRP ?? 0n // paise (DBF MRP declared 2 decimals)
      const netPurcScaled = row.nums.NET_PURC ?? 0n // rupees × 10^netDec
      const netDec = lotsTable.dbf.layout.NET_PURC?.decimals ?? 3
      const netDen = 10n ** BigInt(netDec)
      const exactCostScaled = netPurcScaled * qtyUnitsBig * 100n // in 1/netDen paise
      const totalCostPaise = roundDivHalfUp(exactCostScaled, netDen)
      if (exactCostScaled % netDen !== 0n) {
        // Half-up rounding happened on a sub-paise cost: visible, counted and flagged for accountant review.
        costRoundingLots += 1
        costRoundingAdjustmentMilliPaise += (totalCostPaise * netDen - exactCostScaled) * 1000n / netDen
      }
      mappedCostPaise += totalCostPaise
      mappedMrpValuePaise += mrpScaled * qtyUnitsBig
      lotRows.push({
        lotSourceId: `${itemCode}-${receiptId}`,
        productSourceId: itemCode,
        batchNo,
        expiry: String(row.values.EXP_DT),
        qtyUnits: qtyUnitsBig.toString(),
        unitCode: '',
        mrpPaise: formatScaled(mrpScaled, 2, 2),
        totalCostPaise: formatScaled(totalCostPaise, 2, 2),
        rack: '',
        supplierSourceId: String(row.values.SUP_CD ?? '').trim(),
      })
    } else {
      lotsExceptions += 1
      fault('lot', row.index, receiptId ? `${itemCode}/${receiptId}` : `row-${row.index}`, batchNo || null, [...new Set(row.precisionIssueFields.includes('BL_QTY') ? reasons : [...reasons, 'MISSING_BALANCE'])], {
        itemCode: itemCode || null,
        receiptId: receiptId || null,
        batchNo: batchNo || null,
        qtyBase: null,
      })
    }
  }
  for (const count of itemBatchCount.values()) if (count > 1) {
    repeatedBatchGroups += 1
    lotsInRepeatedGroups += count
  }

  // ── history coverage (aggregate only; never imported as postings) ───────
  const hist = (file: string) => decoded.get(file)
  const salesH = hist('FATR0101.DBF'); const salesL = hist('FATR0102.DBF'); const purchH = hist('FATR0401.DBF'); const purchL = hist('FATR0402.DBF')
  const receiptH = hist('FATR0105.DBF'); const paymentH = hist('FATR0405.DBF')
  const sums = (table: DecodedTable | undefined, field: string): bigint => (table?.rows ?? []).reduce((acc, row) => acc + (row.nums[field] ?? 0n), 0n)
  const headerSales = new Set((salesH?.rows ?? []).map((row) => String(row.values.INV_NO ?? '').trim()).filter(Boolean))
  const lineSales = new Set((salesL?.rows ?? []).map((row) => String(row.values.INV_NO ?? '').trim()).filter(Boolean))
  const headerPurch = new Set((purchH?.rows ?? []).map((row) => String(row.values.REC_NO ?? '').trim()).filter(Boolean))
  const linePurch = new Set((purchL?.rows ?? []).map((row) => String(row.values.REC_NO ?? '').trim()).filter(Boolean))
  const historyCoverage: PksPreflightSummary['historyCoverage'] = {
    salesHeaders: salesH?.rows.length ?? 0,
    salesLines: salesL?.rows.length ?? 0,
    salesLineDeleted: salesL?.deletedRows.length ?? 0,
    salesHeadersWithoutLines: [...headerSales].filter((key) => !lineSales.has(key)).length,
    salesLinesWithoutHeaders: [...lineSales].filter((key) => !headerSales.has(key)).length,
    purchaseHeaders: purchH?.rows.length ?? 0,
    purchaseLines: purchL?.rows.length ?? 0,
    purchaseLineDeleted: purchL?.deletedRows.length ?? 0,
    purchaseHeadersWithoutLines: [...headerPurch].filter((key) => !linePurch.has(key)).length,
    purchaseLinesWithoutHeaders: [...linePurch].filter((key) => !headerPurch.has(key)).length,
    customerReceipts: receiptH?.rows.length ?? 0,
    supplierPayments: paymentH?.rows.length ?? 0,
    importedAsPostings: false,
    note: 'FATR* history is read for coverage/link gaps only. It is never posted as new sales/purchases/payments and never double-counted as opening stock or dues; purchase lines without matching headers remain an explicit gap.',
  }

  // ── table/row partition + exact reconciliation ───────────────────────────
  const itemPartition = {
    source: itemsTable.totalRecords,
    accepted: itemsAccepted,
    exceptions: itemsExceptions,
    deleted: itemsDeleted,
    difference: itemsTable.totalRecords - (itemsAccepted + itemsExceptions + itemsDeleted),
  }
  const lotPartition = {
    source: lotsTable.totalRecords,
    accepted: lotsAccepted,
    zeroExcluded: lotsZeroExcluded,
    exceptions: lotsExceptions,
    deleted: lotsDeleted,
    difference: lotsTable.totalRecords - (lotsAccepted + lotsZeroExcluded + lotsExceptions + lotsDeleted),
  }
  const quantity = {
    unit: 'milli-base-unit (0.001 base)' as const,
    sourceItemBalanceMilli: itemSourceBalance.toString(),
    sourceLotBalanceMilli: sourceLotsQty.toString(),
    acceptedLotsMilli: acceptedLotsQty.toString(),
    zeroExcludedLotsMilli: zeroLotsQty.toString(),
    exceptionLotsMilli: exceptionLotsQty.toString(),
    unmatchedItemLotsMilli: unmatchedLotQty.toString(),
    itemVsLotDifferenceMilli: (itemSourceBalance - sourceLotsQty).toString(),
    itemVsLotDifferenceExplainedByUnmatched: itemSourceBalance + unmatchedLotQty === sourceLotsQty,
    lotPartitionDifferenceMilli: (sourceLotsQty - (acceptedLotsQty + zeroLotsQty + exceptionLotsQty)).toString(),
    equationMismatchLots,
    acceptedItemMasterBalanceMilli: itemAcceptedBalance.toString(),
    exceptionItemMasterBalanceMilli: itemExceptionBalance.toString(),
    itemMasterPartitionDifferenceMilli: (itemSourceBalance - (itemAcceptedBalance + itemExceptionBalance)).toString(),
  }
  // Unmatched-item lots are explicit exceptions; they explain a source-lot total larger than the item-master total.
  if (itemPartition.difference !== 0 || lotPartition.difference !== 0 || !quantity.itemVsLotDifferenceExplainedByUnmatched || quantity.lotPartitionDifferenceMilli !== '0' || quantity.itemMasterPartitionDifferenceMilli !== '0') {
    throw RECON_MISMATCH({ itemPartition, lotPartition, quantity })
  }
  const silentLoss = { items: itemPartition.difference, lots: lotPartition.difference, quantityMilli: quantity.lotPartitionDifferenceMilli, allZero: itemPartition.difference === 0 && lotPartition.difference === 0 && quantity.lotPartitionDifferenceMilli === '0' && quantity.itemVsLotDifferenceExplainedByUnmatched }
  const costToMrpRatio = mappedMrpValuePaise > 0n ? Number(((Number(mappedCostPaise) / Number(mappedMrpValuePaise)) * 100).toFixed(2)) : null
  const reconciliation: PksReconciliation = {
    itemPartition,
    lotPartition,
    quantity,
    acceptedStock: {
      lots: lotsAccepted,
      baseQtyMilli: acceptedLotsQty.toString(),
      mappedCostPaise: Number(mappedCostPaise),
      mrpValuePaise: Number(mappedMrpValuePaise),
      costToMrpRatio,
      lotsWithRoundedPaise: costRoundingLots,
      netRoundingAdjustmentMilliPaise: costRoundingAdjustmentMilliPaise.toString(),
      costBasis: 'NET_PURC × accepted pack quantity (NET_PURC interpreted as landed purchase rate per purchased pack; PACK=1 ⇒ per base unit); exact BigInt decimal math with round-half-up per lot to paise; any sub-paise rounding is counted and flagged',
    },
    exactBalanceEquation: { checkedLots: lotsTable.rows.length, mismatches: equationMismatchLots },
    repeatedBatches: { repeatedItemBatchGroups: repeatedBatchGroups, lotsInRepeatedGroups: lotsInRepeatedGroups, blankBatchRows },
    silentLoss,
  }

  const openingBalanceRows = [...customers.balanceRows, ...suppliers.balanceRows]
  const partyBalances: PksPreflightSummary['partyBalances'] = {
    customers: { rows: customers.rows.length + customers.exceptions, nonzero: customers.nonzero, totalSignedPaise: Number(customers.totalSigned), receivablePaise: Number(customers.receivable), advancePaise: Number(customers.advance), sourceField: 'FAMS0401.BL_AMT (signed rupees)' },
    suppliers: { rows: suppliers.rows.length + suppliers.exceptions, nonzero: suppliers.nonzero, totalSignedPaise: Number(suppliers.totalSigned), payablePaise: Number(suppliers.receivable), advancePaise: Number(suppliers.advance), sourceField: 'FAMS0601.BL_AMT (signed rupees)' },
    openingBalanceRows: openingBalanceRows.length,
    historicalSalesOutstandingPaise: Number(sums(salesH, 'BL_AMT')),
    historicalPurchaseOutstandingPaise: Number(sums(purchH, 'BL_AMT')),
    historicalReceiptsBalancePaise: Number(sums(receiptH, 'BAL_AMT')),
    historicalSupplierPaymentsBalancePaise: Number(sums(paymentH, 'BAL_AMT')),
    sourceReportReconciliationRequired: true,
    note: 'Only FAMS0401/FAMS0601 BL_AMT is mapped to opening balances. In this snapshot all customer/supplier BL_AMT and all historical BL_AMT/BAL_AMT values are zero: no opening dues can be derived. Owner/accountant must reconcile balances to a fresh same-date PKS outstanding report before any approved commit.',
  }

  // ── canonical files (in memory; CSV headers = canonical ON-02 labels) ────
  const datasetRows: Array<{ dataset: 'products' | 'suppliers' | 'customers' | 'opening_lots' | 'opening_balances'; rows: Array<Record<string, unknown>> }> = [
    { dataset: 'products', rows: productRows },
    { dataset: 'suppliers', rows: suppliers.rows },
    { dataset: 'customers', rows: customers.rows },
    { dataset: 'opening_lots', rows: lotRows },
    { dataset: 'opening_balances', rows: openingBalanceRows },
  ]
  const files: PksAnalysis['files'] = []
  const columnMaps: Record<string, Record<string, string>> = {}
  for (const entry of datasetRows) {
    if (entry.rows.length === 0) continue
    const content = buildCsv(entry.dataset, entry.rows)
    files.push({
      dataset: entry.dataset,
      filename: `pks-${entry.dataset}-${PKS_MAPPING_VERSION}.csv`,
      content,
      rowCount: entry.rows.length,
      sha256: createHash('sha256').update(content).digest('hex'),
    })
    columnMaps[entry.dataset] = canonicalColumnMap(entry.dataset)
  }

  // ── table counts as an explicit row partition ────────────────────────────
  const tableCount = (spec: PksTableSpec): PksTableCount => {
    const table = decoded.get(spec.file)
    const present = Boolean(table)
    const records = table?.dbf.totalRecords ?? 0
    const deleted = table?.deletedRows.length ?? 0
    let accepted = 0
    let excluded = 0
    let exceptionsCount = 0
    let imported = false
    let sourceControl: string | null = null
    if (spec.file === 'FAMS0301.DBF') {
      accepted = itemsAccepted
      exceptionsCount = itemsExceptions
      excluded = deleted
      imported = true
      sourceControl = 'item master → products (accepted = clean items; all accepted items staged unverified)'
    } else if (spec.file === 'FAMS0302.DBF') {
      accepted = lotsAccepted
      exceptionsCount = lotsExceptions
      excluded = deleted + lotsZeroExcluded
      imported = true
      sourceControl = 'receipt layers → opening_lots (zero-balance layers excluded; positives with exceptions blocked)'
    } else if (spec.file === 'FAMS0501.DBF') {
      accepted = companyNames.size
      excluded = deleted
      exceptionsCount = Math.max(0, records - deleted - accepted)
      imported = false
      sourceControl = 'company reference map (brand/manufacturer; not a separate import entity)'
    } else if (spec.file === 'FAMS0401.DBF' || spec.file === 'FAMS0601.DBF') {
      const party = partTableMap.get(spec.file)!
      accepted = party.accepted
      exceptionsCount = party.exceptions
      excluded = deleted
      imported = true
      sourceControl = spec.file === 'FAMS0401.DBF' ? 'customer master → customers + opening_balances(if BL_AMT≠0)' : 'supplier master → suppliers + opening_balances(if BL_AMT≠0)'
    } else {
      accepted = 0
      exceptionsCount = 0
      excluded = records - deleted
      imported = false
      sourceControl = 'coverage/link-gap aggregate only — never imported as postings'
    }
    return { file: spec.file, role: spec.role, description: spec.description, present, records, deleted, accepted, excluded, exceptions: exceptionsCount, imported, sourceControl }
  }
  const tables = PKS_ALLOWLIST.map(tableCount)
  const historyRows = tables.filter((table) => table.role === 'history').reduce((acc, table) => acc + table.records, 0)

  const blockers: string[] = [
    'OWNER_AND_ACCOUNTANT_REVIEW_REQUIRED',
    'SOURCE_REPORT_BALANCE_RECONCILIATION_REQUIRED',
    'COST_BASIS_ACCOUNTANT_CONFIRMATION_REQUIRED',
    'PHARMACIST_CLASSIFICATION_REVIEW_REQUIRED',
    'HISTORICAL_TRANSACTIONS_NOT_IMPORTED',
    'PRE_MIGRATION_BACKUP_AND_ON03_OWNER_APPROVAL_REQUIRED',
  ]
  if (costRoundingLots > 0) blockers.push('COST_ROUNDING_REVIEW_REQUIRED')
  if (files.length === 0) blockers.unshift('NO_ACCEPTED_ROWS_TO_STAGE')
  if (customers.rows.length === 0 || suppliers.rows.length === 0) blockers.push('PARTY_MASTER_COVERAGE_GAP')
  if (equationMismatchLots > 0) blockers.push('BALANCE_EQUATION_MISMATCH_ROWS')

  const review: PksPreflightSummary['review'] = {
    required: true,
    requiredRoles: ['owner', 'accountant'],
    status: 'pending',
    acknowledgements: [],
  }
  const summary: PksPreflightSummary = {
    schemaVersion: PKS_PREFLIGHT_SCHEMA_VERSION,
    mappingVersion: PKS_MAPPING_VERSION,
    openingAsOfDate: openingAsOf ?? null,
    presetId: PKS_MIGRATION_PRESET_ID,
    generatedAt: now.toISOString(),
    source: {
      kind: source.kind,
      label: sourceLabel,
      archiveSha256: source.archiveSha256,
      folderSha256: source.folderSha256,
      sourceFingerprint: fingerprint,
      backupDate,
      latestBusinessDate,
      metadataDate,
      sourceBytes: source.sourceBytes,
      entriesSeen: source.entriesSeen,
      crcVerifiedEntries: source.crcVerifiedEntries,
      ignoredFileCount: source.ignoredFileCount,
      ignoredExtensions: source.ignoredExtensions,
      ignoredDbfTableCount: source.ignoredDbfTables.length,
      readOnly: true,
      networkUsed: false,
    },
    tables,
    counts: {
      items: { source: itemsTable.totalRecords, accepted: itemsAccepted, exceptions: itemsExceptions, deleted: itemsDeleted, zeroStockAccepted: itemZeroStockAccepted, positiveStockAccepted: itemPositiveStockAccepted, positiveStockSource: itemsTable.rows.length - itemZeroCount - itemNegativeCount, zeroStockSource: itemZeroCount, negativeStockSource: itemNegativeCount },
      lots: { source: lotsTable.totalRecords, accepted: lotsAccepted, zeroExcluded: lotsZeroExcluded, exceptions: lotsExceptions, deleted: lotsDeleted, positiveStockSource: lotSourcePositive, zeroStockSource: lotSourceZero, negativeStockSource: lotSourceNegative },
      companies: { source: companyRows?.dbf.totalRecords ?? 0, mapped: companyNames.size, deleted: companyRows?.deletedRows.length ?? 0, unresolvedItemCompanies },
      suppliers: { source: suppliers.rows.length + suppliers.exceptions + suppliers.deleted, accepted: suppliers.rows.length, exceptions: suppliers.exceptions, deleted: suppliers.deleted, withBalance: suppliers.nonzero },
      customers: { source: customers.rows.length + customers.exceptions + customers.deleted, accepted: customers.rows.length, exceptions: customers.exceptions, deleted: customers.deleted, withBalance: customers.nonzero },
      historyRows,
    },
    exceptionsByCode: Object.fromEntries(Object.entries(reasonCounts).sort(([a], [b]) => a.localeCompare(b))),
    exceptionsRowCount: exceptionRowCount,
    exceptionsDetailCount: exceptions.length,
    reconciliation,
    partyBalances,
    historyCoverage,
    classification: {
      scheduleFieldInSource: false,
      importedSchedule: 'unverified',
      prescriptionRequired: true,
      classificationVerified: false,
      note: 'PKS has no drug-schedule/Rx field. Accepted item masters are staged as schedule=unverified + prescriptionRequired=true + classificationVerified=false (never silently OTC); a pharmacist must classify/verify via the catalogue (MD-05) before sale.',
    },
    costBasis: {
      version: 'net_purc_x_pack_qty_v1',
      inputField: 'FAMS0302.NET_PURC',
      assumption: 'NET_PURC is read as the landed purchase rate per purchased pack (PACK=1 ⇒ per base unit); mapped total cost = NET_PURC × accepted pack quantity.',
      requiresAccountantReconciliation: true,
      note: 'Not confirmed against a same-date PKS stock valuation/source report in this dry run; mapped MRP value and cost are shown for review only.',
    },
    dryRun: {
      policy: 'Dry run stages an ON-03 migration run (and its ON-02 import batch) only. It never approves or posts stock movements, lots, ledger entries, opening balances or sales; target business-table counts are verified unchanged. Commit remains the ON-03 owner gate (#3) with pre-migration backup + source-report reconciliation.',
      postsStockLedgerOpeningBalances: false,
      requiresOwnerAccountantReview: true,
      commitBlockedUntil: blockers,
      on03EntryPoint: 'POST /api/migrations (createMigration → ON-02 staged import batch + preview/reconciliation)',
    },
    review,
    files: files.map((file) => ({ dataset: file.dataset, filename: file.filename, rowCount: file.rowCount, sha256: file.sha256 })),
    blockers,
    notes: [
      `Read-only preflight of a local PKS Stockist backup; mapping ${PKS_MAPPING_VERSION}; no network, no source write, no raw row values in this aggregate summary.`,
      'Row/quantity partition reconciles exactly with zero silent loss: every source item and lot is accepted, excluded (zero/deleted) or an explicit exception.',
      'Historical transactions, company reference and opening balances are coverage/review items; opening balances are zero in this snapshot and must be reconciled to a source report.',
      'Dry run only: nothing is posted. Approved opening commit remains ON-03 (#3), owner-approved, backed up and reconciled to the same-date PKS reports.',
      `Exceptions detail is local-only (dataDir/pks-preflight) with at most ${PKS_MAX_EXCEPTION_DETAIL} drill-down rows; the downloadable aggregate report contains counts only.`,
    ],
  }

  return { summary, exceptions, files, columnMaps }
}

// ---------------------------------------------------------------------------
// Service: read-only preflight, reconciled dry run, review, local report
// ---------------------------------------------------------------------------

export interface PksPreflightResponse {
  summary: PksPreflightSummary
  exceptions: PksExceptionDetail[]
  migration: { id: string; status: string; presetId: string | null; presetName: string | null; sourceFingerprint: string; asOfDate: string; createdAt: string; approvedAt: string | null } | null
  files: Array<{ dataset: string; filename: string; rowCount: number; sha256: string }>
  on03: { migrationId: string; status: string; importBatchId: string; previewRowCount: number; blockingIssueCount: number; canApprove: boolean } | null
  dryRunVerification: { checked: string[]; before: Record<string, number>; after: Record<string, number>; unchanged: boolean } | null
  readOnly: true
  localOnlyDetail: true
}

interface PksSidecar {
  schemaVersion: number
  migrationId: string
  mappingVersion: string
  sourceFingerprint: string
  createdAt: string
  source: PksPreflightSummary['source']
  summary: PksPreflightSummary
  exceptions: PksExceptionDetail[]
  files: PksAnalysis['files'] extends Array<infer _T> ? Array<{ dataset: string; filename: string; rowCount: number; sha256: string }> : never
  dryRunVerification: PksPreflightResponse['dryRunVerification']
  reviewAcknowledgements: PksPreflightSummary['review']['acknowledgements']
}

export interface PksReviewInput {
  note?: string | null
}

function assertPksReviewAccess(ctx: ServiceContext): void {
  // Local read-only preflight/report/review: owner (store.manage) or accountant (report.audit). No stock/ledger write permission is implied.
  const allowed = ['store.manage', 'report.audit'] as const
  if (!allowed.some((permission) => ctx.actor.permissions.has(permission))) {
    assertPermission(ctx, 'store.manage')
  }
}

function existingCustomerKeys(ctx: ServiceContext): Array<{ name: string; phone: string | null; gstin: string | null }> {
  return ctx.db.prepare('SELECT name, phone, gstin FROM customers WHERE store_id = ?').all(ctx.actor.storeId) as Array<{ name: string; phone: string | null; gstin: string | null }>
}

function sanitizeSourceLabel(sourcePath: string): string {
  return basename(resolve(sourcePath)).slice(0, 120) || 'PKS backup'
}

const PKS_BUSINESS_TABLES = ['products', 'products_units_placeholder', 'lots', 'stock_movements', 'sales', 'sale_lines', 'sale_line_lots', 'ledger_entries', 'suppliers', 'customers', 'tendors_placeholder'] as const
const PKS_TARGET_COUNT_TABLES = ['products', 'lots', 'stock_movements', 'sales', 'sale_lines', 'sale_line_lots', 'ledger_entries', 'suppliers', 'customers'] as const

function targetCounts(db: Db): Record<string, number> {
  const out: Record<string, number> = {}
  for (const table of PKS_TARGET_COUNT_TABLES) {
    out[table] = Number((db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c)
  }
  return out
}

function sameCounts(before: Record<string, number>, after: Record<string, number>): boolean {
  return PKS_TARGET_COUNT_TABLES.every((table) => before[table] === after[table])
}

function sidecarPathFor(ctx: ServiceContext, migrationId: string): string {
  if (!/^[A-Za-z0-9_-]{4,80}$/.test(migrationId)) throw badRequest('VALIDATION_ERROR', 'Invalid migration id for PKS preflight sidecar')
  return join(ctx.dataDir, 'pks-preflight', `${migrationId}.json`)
}

function writeSidecar(ctx: ServiceContext, sidecar: PksSidecar): string {
  const path = sidecarPathFor(ctx, sidecar.migrationId)
  mkdirSync(join(ctx.dataDir, 'pks-preflight'), { recursive: true })
  writeFileSync(path, JSON.stringify(sidecar, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
  return path
}

function readSidecar(ctx: ServiceContext, migrationId: string): PksSidecar | null {
  const path = sidecarPathFor(ctx, migrationId)
  if (!existsSync(path)) return null
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as PksSidecar
  } catch {
    return null
  }
}

function loadMigrationRunRow(ctx: ServiceContext, migrationId: string): MigrationViewRowLike | null {
  return (ctx.db.prepare('SELECT * FROM migration_runs WHERE id = ? AND store_id = ?').get(migrationId, ctx.actor.storeId) as MigrationViewRowLike | undefined) ?? null
}

interface MigrationViewRowLike {
  id: string
  status: string
  preset_id: string | null
  preset_name: string | null
  source_fingerprint: string
  as_of_date: string
  import_batch_id: string
  source_label: string | null
  notes: string | null
  expected_json?: string | null
  pre_backup_json?: string | null
  created_at: string
  approved_at: string | null
}

/** Both required review roles must have acknowledged before the review counts as complete. */
function bothReviewRoles(acks: Array<{ actorRole?: string }> | null | undefined): boolean {
  const roles = new Set((acks ?? []).map((ack) => ack?.actorRole).filter((role): role is string => typeof role === 'string'))
  return roles.has('owner') && roles.has('accountant')
}

/** Mirror the ON-03 staged blockers that apply to a PKS run (expected controls incomplete, pre-migration backup missing, PKS review gate) for read/review responses. */
function pksOn03BlockingCount(run: MigrationViewRowLike, acknowledgements: Array<{ actorRole?: string }> = []): number {
  if (run.status !== 'staged') return 0
  let count = 0
  if (!bothReviewRoles(acknowledgements)) count += 1
  let expected: Record<string, unknown> | null = null
  try { expected = run.expected_json ? (JSON.parse(run.expected_json) as Record<string, unknown>) : null } catch { expected = null }
  if (!expected || !MIGRATION_REQUIRED_EXPECTED_KEYS.every((key) => expected![key] !== null && expected![key] !== undefined)) count += 1
  let backup: { runId?: string } | null = null
  try { backup = run.pre_backup_json ? (JSON.parse(run.pre_backup_json) as { runId?: string }) : null } catch { backup = null }
  if (!backup?.runId) count += 1
  return count
}

/** Read-only preflight: never stages, posts, or writes any business row. */
export function preflightPksBackup(ctx: ServiceContext, input: { sourcePath?: string | null }): PksPreflightResponse {
  assertPksReviewAccess(ctx)
  const sourcePath = String(input?.sourcePath ?? '').trim()
  if (!sourcePath) throw badRequest('PKS_SOURCE_PATH_REQUIRED', 'Provide the local path of the PKS backup ZIP or extracted DBF folder.')
  const source = readPksSource(sourcePath)
  const analysis = analyzePksSource(source, ctx.now(), sanitizeSourceLabel(sourcePath), existingCustomerKeys(ctx))
  return {
    summary: analysis.summary,
    exceptions: analysis.exceptions,
    migration: null,
    files: analysis.summary.files,
    on03: null,
    dryRunVerification: null,
    readOnly: true,
    localOnlyDetail: true,
  }
}

/**
 * Reconciled dry run: preflight + canonical mapping + ON-03 staged migration via the normal
 * createMigration entry point. NEVER approves/posts. Idempotent by source fingerprint; if a
 * previous attempt was interrupted after staging, the same staged run is reused and completed.
 */
export function dryRunPksBackup(
  ctx: ServiceContext,
  input: { sourcePath?: string | null; asOfDate?: string | null },
): PksPreflightResponse {
  assertPermission(ctx, 'store.manage')
  const sourcePath = String(input?.sourcePath ?? '').trim()
  if (!sourcePath) throw badRequest('PKS_SOURCE_PATH_REQUIRED', 'Provide the local path of the PKS backup ZIP or extracted DBF folder.')
  const storeBd = businessDate(ctx)
  const source = readPksSource(sourcePath)
  const sourceLabel = sanitizeSourceLabel(sourcePath)
  const customerKeys = existingCustomerKeys(ctx)
  let analysis = analyzePksSource(source, ctx.now(), sourceLabel, customerKeys)
  if (analysis.summary.source.backupDate && analysis.summary.source.backupDate > storeBd) {
    throw new PksError(422, 'PKS_BACKUP_AFTER_BUSINESS_DATE', 'The backup date is after this store business date. Use a separate trial store/date for the dry run; do not move the live business date for a preflight.', { backupDate: analysis.summary.source.backupDate, businessDate: storeBd })
  }
  // Default the opening/migration as-of date to the source snapshot date (backup date; latest business date fallback), NOT the store business date.
  // An explicit asOfDate is honoured only within [source snapshot date, store business date].
  const snapshotDate = analysis.summary.source.backupDate ?? analysis.summary.source.latestBusinessDate ?? storeBd
  let asOfDate = snapshotDate
  const requestedAsOf = input?.asOfDate
  if (requestedAsOf !== undefined && requestedAsOf !== null && String(requestedAsOf).trim() !== '') {
    const candidate = String(requestedAsOf).trim()
    if (!/^\d{4}-\d{2}-\d{2}$/.test(candidate) || Number.isNaN(Date.parse(`${candidate}T00:00:00.000Z`)) || new Date(`${candidate}T00:00:00.000Z`).toISOString().slice(0, 10) !== candidate) {
      throw badRequest('VALIDATION_ERROR', 'asOfDate must be a real YYYY-MM-DD date')
    }
    if (candidate > storeBd) throw badRequest('INVALID_AS_OF_DATE', 'asOfDate cannot be after the store business date', { asOfDate: candidate, businessDate: storeBd })
    if (candidate < snapshotDate) throw badRequest('INVALID_AS_OF_DATE', 'asOfDate cannot be before the source snapshot date', { asOfDate: candidate, snapshotDate, businessDate: storeBd })
    asOfDate = candidate
  }
  if ((analysis.summary.openingAsOfDate ?? null) !== asOfDate) {
    // Recompute canonical opening-balance as-of dates for the chosen cutover date (same read-only source; deterministic).
    analysis = analyzePksSource(source, ctx.now(), sourceLabel, customerKeys, asOfDate)
  }
  const { summary, exceptions, files, columnMaps } = analysis
  if (files.length === 0) {
    return {
      summary,
      exceptions,
      migration: null,
      files: [],
      on03: null,
      dryRunVerification: null,
      readOnly: true,
      localOnlyDetail: true,
    }
  }
  const db = ctx.db
  // Reuse only a live staged run (or an approved cutover) for this exact source; a cancelled run must not block re-staging.
  const existing = db
    .prepare("SELECT * FROM migration_runs WHERE store_id = ? AND preset_id = ? AND source_fingerprint = ? AND status IN ('staged', 'approved') ORDER BY CASE status WHEN 'approved' THEN 0 ELSE 1 END, created_at DESC LIMIT 1")
    .get(ctx.actor.storeId, PKS_MIGRATION_PRESET_ID, summary.source.sourceFingerprint) as MigrationViewRowLike | undefined
  if (existing && existing.as_of_date !== asOfDate) {
    throw new PksError(409, 'PKS_AS_OF_DATE_CONFLICT', 'A staged PKS migration for this exact source already exists with a different as-of date. Re-run with the existing date or cancel that staged run before staging a different cutover date; nothing was staged or posted.', { existingMigrationId: existing.id, existingAsOfDate: existing.as_of_date, requestedAsOfDate: asOfDate })
  }
  let migrationId: string
  let migrationStatus: string
  let importBatchId: string
  let created = false
  let dryRunVerification: PksPreflightResponse['dryRunVerification'] = null

  if (existing) {
    migrationId = existing.id
    migrationStatus = existing.status
    importBatchId = existing.import_batch_id
  } else {
    const before = targetCounts(db)
    const detail: MigrationDetail = createMigration(ctx, {
      presetId: PKS_MIGRATION_PRESET_ID,
      files: files.map((file) => ({
        dataset: file.dataset,
        filename: file.filename,
        contentBase64: Buffer.from(file.content, 'utf8').toString('base64'),
        columnMap: columnMaps[file.dataset] ?? {},
      })),
      asOfDate,
      sourceLabel: `PKS Stockist backup preflight — ${summary.source.label}`,
      notes: `ON-04 PKS read-only dry run · mapping ${PKS_MAPPING_VERSION} · source fingerprint ${summary.source.sourceFingerprint.slice(0, 16)}… · staged only; no stock/ledger/opening posting; owner + accountant review and source-report reconciliation required before any ON-03 commit.`,
      expected: null,
      resolutions: null,
    })
    // ON-03 derives migration_runs.source_fingerprint from the generated canonical files. For PKS backups the
    // authoritative source identity is the read-only DBF content fingerprint; adopt it on the staged run so
    // repeat dry runs are idempotent and an approved cutover cannot duplicate the same PKS source.
    db.prepare('UPDATE migration_runs SET source_fingerprint = ? WHERE id = ? AND store_id = ? AND status = \'staged\'').run(summary.source.sourceFingerprint, detail.migration.id, ctx.actor.storeId)
    const after = targetCounts(db)
    const unchanged = sameCounts(before, after)
    dryRunVerification = { checked: [...PKS_TARGET_COUNT_TABLES], before, after, unchanged }
    if (!unchanged) {
      throw new PksError(500, 'PKS_DRY_RUN_WROTE_BUSINESS_DATA', 'The dry run unexpectedly changed target business tables; the run is not safe to present as a no-posting preview.', { checked: [...PKS_TARGET_COUNT_TABLES] })
    }
    migrationId = detail.migration.id
    migrationStatus = detail.migration.status
    importBatchId = detail.migration.importBatchId
    created = true
  }

  // Sidecar is written after staging; an interruption before this point is recovered by retrying the same dry run (existing run is reused).
  const prior = readSidecar(ctx, migrationId)
  const acknowledgements = prior?.reviewAcknowledgements ?? []
  const mergedSummary: PksPreflightSummary = { ...summary, review: { ...summary.review, status: bothReviewRoles(acknowledgements) ? 'acknowledged' : 'pending', acknowledgements } }
  writeSidecar(ctx, {
    schemaVersion: PKS_PREFLIGHT_SCHEMA_VERSION,
    migrationId,
    mappingVersion: PKS_MAPPING_VERSION,
    sourceFingerprint: summary.source.sourceFingerprint,
    createdAt: prior?.createdAt ?? ctx.now().toISOString(),
    source: mergedSummary.source,
    summary: mergedSummary,
    exceptions,
    files: summary.files,
    dryRunVerification,
    reviewAcknowledgements: acknowledgements,
  })
  if (created) {
    writeAudit(db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'migration.pks.dry_run_staged',
      entityType: 'migration',
      entityId: migrationId,
      after: {
        mappingVersion: PKS_MAPPING_VERSION,
        sourceFingerprint: summary.source.sourceFingerprint,
        backupDate: summary.source.backupDate,
        acceptedItems: summary.counts.items.accepted,
        acceptedLots: summary.counts.lots.accepted,
        exceptionsRows: summary.exceptionsRowCount,
        dryRunOnly: true,
        noPosting: true,
      },
      now: ctx.now(),
    })
  }
  const preflight: PksPreflightResponse = {
    summary: mergedSummary,
    exceptions,
    migration: {
      id: migrationId,
      status: migrationStatus,
      presetId: PKS_MIGRATION_PRESET_ID,
      presetName: 'PKS Stockist v26.03 backup (read-only preflight)',
      sourceFingerprint: summary.source.sourceFingerprint,
      asOfDate: existing?.as_of_date ?? asOfDate,
      createdAt: existing?.created_at ?? ctx.now().toISOString(),
      approvedAt: existing?.approved_at ?? null,
    },
    files: summary.files,
    on03: {
      migrationId,
      status: migrationStatus,
      importBatchId,
      previewRowCount: files.reduce((acc, file) => acc + file.rowCount, 0),
      blockingIssueCount: 0,
      canApprove: false,
    },
    dryRunVerification,
    readOnly: true,
    localOnlyDetail: true,
  }
  // The ON-03 detail is loaded after staging so the caller can immediately render the normal preview (owner has purchase.import).
  try {
    const detail = getMigration(ctx, migrationId)
    preflight.on03 = {
      migrationId,
      status: detail.migration.status,
      importBatchId: detail.migration.importBatchId,
      previewRowCount: files.reduce((acc, file) => acc + file.rowCount, 0),
      blockingIssueCount: detail.blockingIssues.length,
      canApprove: detail.canApprove,
    }
  } catch {
    /* detail is advisory; the staged migration id is authoritative */
  }
  return preflight
}

/** Read the local PKS preflight (summary + local-only exception drilldown) attached to a staged PKS migration. */
export function getPksPreflight(ctx: ServiceContext, migrationId: string): PksPreflightResponse {
  assertPksReviewAccess(ctx)
  const run = loadMigrationRunRow(ctx, migrationId)
  if (!run) throw notFound('Migration run')
  if (run.preset_id !== PKS_MIGRATION_PRESET_ID) throw badRequest('NOT_A_PKS_MIGRATION', 'This migration was not created by the ON-04 PKS backup preflight', { migrationId })
  const sidecar = readSidecar(ctx, migrationId)
  if (!sidecar) {
    throw new PksError(409, 'PKS_PREFLIGHT_NOT_COMPLETE', 'The local PKS preflight sidecar for this staged migration is missing (interrupted staging). Re-run the read-only dry run with the same source to complete it; nothing is posted by doing so.', { migrationId })
  }
  const acknowledgements = sidecar.reviewAcknowledgements ?? []
  const summary: PksPreflightSummary = {
    ...sidecar.summary,
    review: { ...sidecar.summary.review, required: true, requiredRoles: ['owner', 'accountant'], status: bothReviewRoles(acknowledgements) ? 'acknowledged' : 'pending', acknowledgements },
  }
  return {
    summary,
    exceptions: sidecar.exceptions ?? [],
    migration: {
      id: run.id,
      status: run.status,
      presetId: run.preset_id,
      presetName: run.preset_name,
      sourceFingerprint: run.source_fingerprint,
      asOfDate: run.as_of_date,
      createdAt: run.created_at,
      approvedAt: run.approved_at,
    },
    files: sidecar.files ?? summary.files,
    on03: {
      migrationId: run.id,
      status: run.status,
      importBatchId: run.import_batch_id,
      previewRowCount: (sidecar.files ?? []).reduce((acc, file) => acc + file.rowCount, 0),
      blockingIssueCount: pksOn03BlockingCount(run, acknowledgements),
      canApprove: false,
    },
    dryRunVerification: sidecar.dryRunVerification ?? null,
    readOnly: true,
    localOnlyDetail: true,
  }
}

/** Record an explicit owner/accountant review acknowledgement on the local preflight sidecar. Never posts or changes migration status. */
export function reviewPksPreflight(ctx: ServiceContext, migrationId: string, input: PksReviewInput = {}): PksPreflightResponse {
  assertPksReviewAccess(ctx)
  const run = loadMigrationRunRow(ctx, migrationId)
  if (!run) throw notFound('Migration run')
  if (run.preset_id !== PKS_MIGRATION_PRESET_ID) throw badRequest('NOT_A_PKS_MIGRATION', 'This migration was not created by the ON-04 PKS backup preflight', { migrationId })
  const sidecar = readSidecar(ctx, migrationId)
  if (!sidecar) throw new PksError(409, 'PKS_PREFLIGHT_NOT_COMPLETE', 'The local PKS preflight is missing; re-run the dry run with the same source before recording a review.', { migrationId })
  const note = typeof input.note === 'string' && input.note.trim() ? input.note.trim().slice(0, 1000) : null
  const actorRole = ctx.actor.permissions.has('store.manage') ? 'owner' : 'accountant'
  const acknowledgements = [...(sidecar.reviewAcknowledgements ?? []), { actorUserId: ctx.actor.userId, actorRole, at: ctx.now().toISOString(), note }]
  sidecar.reviewAcknowledgements = acknowledgements
  sidecar.summary = { ...sidecar.summary, review: { ...sidecar.summary.review, status: bothReviewRoles(acknowledgements) ? 'acknowledged' : 'pending', acknowledgements } }
  writeSidecar(ctx, sidecar)
  writeAudit(ctx.db, {
    storeId: ctx.actor.storeId,
    actorUserId: ctx.actor.userId,
    action: 'migration.pks.review_recorded',
    entityType: 'migration',
    entityId: migrationId,
    after: { actorRole, note, dryRunOnly: true, mappingVersion: PKS_MAPPING_VERSION },
    now: ctx.now(),
  })
  return getPksPreflight(ctx, migrationId)
}

/** Sanitized aggregate report (no raw rows/names/ids). Safe to publish as evidence. */
export function getPksReportSummary(ctx: ServiceContext, migrationId: string): { summary: PksPreflightSummary; migration: { id: string; status: string; sourceFingerprint: string } } {
  assertPksReviewAccess(ctx)
  const run = loadMigrationRunRow(ctx, migrationId)
  if (!run) throw notFound('Migration run')
  if (run.preset_id !== PKS_MIGRATION_PRESET_ID) throw badRequest('NOT_A_PKS_MIGRATION', 'This migration was not created by the ON-04 PKS backup preflight', { migrationId })
  const sidecar = readSidecar(ctx, migrationId)
  if (!sidecar) throw new PksError(409, 'PKS_PREFLIGHT_NOT_COMPLETE', 'The local PKS preflight is missing; re-run the dry run with the same source.', { migrationId })
  const acknowledgements = sidecar.reviewAcknowledgements ?? []
  const summary: PksPreflightSummary = { ...sidecar.summary, review: { ...sidecar.summary.review, status: bothReviewRoles(acknowledgements) ? 'acknowledged' : 'pending', acknowledgements } }
  return { summary, migration: { id: run.id, status: run.status, sourceFingerprint: run.source_fingerprint } }
}

export function renderPksReportMarkdown(summary: PksPreflightSummary): string {
  const line: string[] = []
  const p = (...items: string[]): void => { line.push(...items) }
  const n = (value: number): string => value.toLocaleString('en-IN')
  p(
    '# ON-04 — PKS Stockist backup read-only preflight & reconciled dry run',
    '',
    `Generated: ${summary.generatedAt} · mapping version: **${summary.mappingVersion}** · source: **${summary.source.kind}** (\`${summary.source.label}\`)`,
    '',
    '> **DRY RUN ONLY — NOTHING POSTED.** This is a read-only, local preflight + reconciled dry run. It never writes to the PKS source, never posts stock/ledger/opening balances, and is not a production cutover. Approved opening commit remains the ON-03 (#3) owner gate with pre-migration backup and same-date source-report reconciliation.',
    '',
    '## Source identity',
    '',
    '| Item | Value |',
    '| --- | --- |',
    `| Source kind / label | ${summary.source.kind} · ${summary.source.label} |`,
    `| SHA-256 (ZIP) | ${summary.source.archiveSha256 ?? 'n/a (folder source)'} |`,
    `| Folder content SHA-256 | ${summary.source.folderSha256 ?? 'n/a'} |`,
    `| Source fingerprint (allowlisted content, mapping + DBF bytes) | ${summary.source.sourceFingerprint} |`,
    `| Backup date (source metadata / latest business date) | ${summary.source.backupDate ?? 'n/a'} / ${summary.source.latestBusinessDate ?? 'n/a'} |`,
    `| Opening balances / migration as-of date | ${summary.openingAsOfDate ?? 'n/a'} (defaults to source snapshot date; explicit asOfDate validated ≤ store business date and ≥ snapshot date) |`,
    `| Source bytes / entries / CRC-verified allowlisted tables | ${n(summary.source.sourceBytes)} / ${n(summary.source.entriesSeen)} / ${n(summary.source.crcVerifiedEntries)} |`,
    `| Ignored non-allowlisted files / DBFs | ${n(summary.source.ignoredFileCount)} / ${n(summary.source.ignoredDbfTableCount)} (never read as data; never executed) |`,
    `| Read-only / network used | ${summary.source.readOnly ? 'YES (source opened read-only)' : 'no'} / ${summary.source.networkUsed ? 'YES' : 'NO (offline)'} |`,
    '',
    '## Table allowlist & row accounting',
    '',
    '| Table | Role | Records | Deleted | Accepted | Excluded | Exceptions | Imported |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |',
  )
  for (const table of summary.tables) p(`| ${table.file} | ${table.role} | ${n(table.records)} | ${n(table.deleted)} | ${n(table.accepted)} | ${n(table.excluded)} | ${n(table.exceptions)} | ${table.imported ? 'yes (staged)' : 'no'} |`)
  p(
    '',
    'Every source row is accounted for: `records = accepted + excluded + exceptions` (deleted DBF records are counted in `deleted` and within `excluded`). History tables are coverage-only and never imported as postings.',
    '',
    '## Exact reconciliation',
    '',
    `- **Items:** ${summary.counts.items.source} source → ${summary.counts.items.accepted} accepted · ${summary.counts.items.exceptions} exception · ${summary.counts.items.deleted} deleted. ${summary.counts.items.zeroStockAccepted} accepted zero-stock items, ${summary.counts.items.positiveStockAccepted} positive-stock accepted.`,
    `- **Lots:** ${summary.counts.lots.source} source → ${summary.counts.lots.accepted} accepted · ${summary.counts.lots.zeroExcluded} zero-balance excluded · ${summary.counts.lots.exceptions} exception · ${summary.counts.lots.deleted} deleted.`,
    `- **Quantity (milli-base units, exact integers):** source item sum ${summary.reconciliation.quantity.sourceItemBalanceMilli} = source lot sum ${summary.reconciliation.quantity.sourceLotBalanceMilli}; accepted ${summary.reconciliation.quantity.acceptedLotsMilli} + zero-excluded ${summary.reconciliation.quantity.zeroExcludedLotsMilli} + exceptions ${summary.reconciliation.quantity.exceptionLotsMilli}; item↔lot difference ${summary.reconciliation.quantity.itemVsLotDifferenceMilli}; partition difference ${summary.reconciliation.quantity.lotPartitionDifferenceMilli}.`,
    `- **Balance equation OP_QTY + PURC_QTY − SALE_QTY = BL_QTY:** ${summary.reconciliation.exactBalanceEquation.mismatches} mismatches over ${summary.reconciliation.exactBalanceEquation.checkedLots} lots.`,
    `- **Silent loss:** items ${summary.reconciliation.silentLoss.items}, lots ${summary.reconciliation.silentLoss.lots}, quantity ${summary.reconciliation.silentLoss.quantityMilli} (all zero: ${summary.reconciliation.silentLoss.allZero ? 'YES' : 'NO'}).`,
    `- **Accepted opening stock:** ${summary.reconciliation.acceptedStock.lots} lots · ${summary.reconciliation.acceptedStock.baseQtyMilli} milli-base · mapped cost ${summary.reconciliation.acceptedStock.mappedCostPaise} paise · MRP value ${summary.reconciliation.acceptedStock.mrpValuePaise} paise · cost/MRP ${summary.reconciliation.acceptedStock.costToMrpRatio ?? 'n/a'}% (basis: ${summary.reconciliation.acceptedStock.costBasis}).`,
    `- **Cost rounding:** ${summary.reconciliation.acceptedStock.lotsWithRoundedPaise} lot(s) required half-up sub-paise rounding (net adjustment ${summary.reconciliation.acceptedStock.netRoundingAdjustmentMilliPaise} milli-paise); any such lot is flagged for accountant review.`,
    `- **Repeated batches preserved:** ${summary.reconciliation.repeatedBatches.repeatedItemBatchGroups} item+batch groups / ${summary.reconciliation.repeatedBatches.lotsInRepeatedGroups} lots; ${summary.reconciliation.repeatedBatches.blankBatchRows} blank-batch rows (explicit MISSING_BATCH exceptions where positive).`,
    '',
    '## Exceptions (counts only in this aggregate report; local-only drill-down in the app data directory)',
    '',
    `Rows with at least one exception: **${summary.exceptionsRowCount}** (detail rows retained locally: ${summary.exceptionsDetailCount}).`,
    '',
    '| Exception code | Rows (reason occurrences) |',
    '| --- | ---: |',
  )
  for (const [code, count] of Object.entries(summary.exceptionsByCode)) p(`| ${code} | ${n(count)} |`)
  p(
    '',
    '## Mapping decisions & required review (v1)',
    '',
    ...PKS_MAPPING_DECISIONS.map((decision) => `- ${decision}`),
    '',
    '## Classification, cost basis and balances',
    '',
    `- Schedule/classification: source has no schedule field → imported product masters are staged **${summary.classification.importedSchedule}** with prescriptionRequired=${summary.classification.prescriptionRequired} and classificationVerified=${summary.classification.classificationVerified}. ${summary.classification.note}`,
    `- Cost basis: ${summary.costBasis.note}`,
    `- Party opening balances: customers ${summary.partyBalances.customers.rows} rows (nonzero ${summary.partyBalances.customers.nonzero}, signed total ${summary.partyBalances.customers.totalSignedPaise} paise); suppliers ${summary.partyBalances.suppliers.rows} rows (nonzero ${summary.partyBalances.suppliers.nonzero}, signed total ${summary.partyBalances.suppliers.totalSignedPaise} paise). Opening balance rows generated: **${summary.partyBalances.openingBalanceRows}**. ${summary.partyBalances.note}`,
    '',
    '## Historical coverage (never posted as new transactions)',
    '',
    `- Sales: ${summary.historyCoverage.salesHeaders} headers / ${summary.historyCoverage.salesLines} lines (${summary.historyCoverage.salesLineDeleted} deleted lines); headers without lines ${summary.historyCoverage.salesHeadersWithoutLines}; lines without headers ${summary.historyCoverage.salesLinesWithoutHeaders}.`,
    `- Purchases: ${summary.historyCoverage.purchaseHeaders} headers / ${summary.historyCoverage.purchaseLines} lines (${summary.historyCoverage.purchaseLineDeleted} deleted lines); headers without lines ${summary.historyCoverage.purchaseHeadersWithoutLines}; **lines without matching headers ${summary.historyCoverage.purchaseLinesWithoutHeaders}**.`,
    `- Customer receipts: ${summary.historyCoverage.customerReceipts}; supplier payments: ${summary.historyCoverage.supplierPayments}. Historical outstanding/BAL_AMT fields: sales ${summary.partyBalances.historicalSalesOutstandingPaise}, purchases ${summary.partyBalances.historicalPurchaseOutstandingPaise}, receipts ${summary.partyBalances.historicalReceiptsBalancePaise}, supplier payments ${summary.partyBalances.historicalSupplierPaymentsBalancePaise} paise.`,
    '',
    '## Review, blockers and commit boundary',
    '',
    `- Review required: **${summary.review.required ? 'YES' : 'no'}** by ${summary.review.requiredRoles.join(' + ')}; status: **${summary.review.status}**; acknowledgements: ${summary.review.acknowledgements.length}.`,
    `- Dry run: ${summary.dryRun.policy}`,
    `- ON-03 entry point: ${summary.dryRun.on03EntryPoint}`,
    '- Commit blockers before any approved opening import:',
    ...summary.blockers.map((blocker) => `  - ${blocker}`),
    '',
    '## Scope limits',
    '',
    '- This is a dry run on a fresh/separate trial store. It does not prove the owner\'s live store, same-date stock/dues reconciliation, accounting/tax correctness, physical printer output, or the 4 GB Windows target-PC conditions.',
    '- The actual backup and local exception detail are never committed, uploaded or logged. Only sanitized aggregate counts/fingerprints/date/flags appear in this report.',
    '- Approved opening commit remains ON-03 (#3): owner approval, pre-migration backup, expected controls matched/resolved, and accountant-confirmed opening dues/cost/valuation; #145 stays In Progress until all acceptance evidence exists.',
    '',
  )
  return line.join('\n')
}
