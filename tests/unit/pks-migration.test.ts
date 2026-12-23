import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildDbf, buildZip, syntheticPksFixture, SYNTHETIC_EXPECTED, type DbfFieldDef } from '../helpers/pks-dbf-fixtures'
import {
  PKS_MAPPING_VERSION,
  PksError,
  analyzePksSource,
  crc32,
  formatScaled,
  packQtyCompatible,
  parseDecimalScaled,
  parseDecimalScaledStrict,
  parseDbfFile,
  readPksSource,
  roundDivHalfUp,
  sourceFingerprint,
} from '../../src/server/services/pks-migration'

const NOW = new Date('2026-12-22T09:00:00.000Z')
const cleanup: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanup.push(dir)
  return dir
}
function writeFolder(dir: string, files: Record<string, Buffer>, mtimeIso = '2026-12-21T12:00:00.000Z'): void {
  mkdirSync(dir, { recursive: true })
  for (const [name, data] of Object.entries(files)) {
    const path = join(dir, name)
    writeFileSync(path, data)
    const when = new Date(mtimeIso)
    utimesSync(path, when, when)
  }
}

describe('ON-04 PKS DBF/ZIP parsing primitives', () => {
  it('computes CRC32 and exact scaled decimals without floating-point loss', () => {
    expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926)
    expect(parseDecimalScaled('2.500', 3)).toBe(2500n)
    expect(parseDecimalScaled('-5.000', 3)).toBe(-5000n)
    expect(parseDecimalScaled('12.34', 2)).toBe(1234n)
    // Extra NON-ZERO fractional digits beyond the declared DBF scale are never rounded silently.
    expect(parseDecimalScaled('1.005', 2)).toBeNull()
    expect(parseDecimalScaledStrict('1.005', 2)).toEqual({ value: null, precisionExceeded: true, invalid: false })
    // Extra trailing zeros do not lose precision and remain acceptable.
    expect(parseDecimalScaled('1.0500', 2)).toBe(105n)
    expect(parseDecimalScaledStrict('1.2345', 3)).toEqual({ value: null, precisionExceeded: true, invalid: false })
    expect(parseDecimalScaled('12.345', 3)).toBe(12345n)
    expect(parseDecimalScaled('', 2)).toBeNull()
    expect(parseDecimalScaled('abc', 2)).toBeNull()
    expect(parseDecimalScaledStrict('abc', 2)).toEqual({ value: null, precisionExceeded: false, invalid: true })
    expect(formatScaled(2500n, 3, 3)).toBe('2.500')
    expect(formatScaled(-5000n, 3, 3)).toBe('-5.000')
  })

  it('does exact BigInt half-up cost math (12.345×3 → 3704 paise), large values and pack-quantity compatibility without floats', () => {
    // 12.345 rupees × 3 units = 37.035 rupees = 3703.5 paise → half-up 3704 paise (Number float math would give 3703).
    expect(roundDivHalfUp(12345n * 3n * 100n, 1000n)).toBe(3704n)
    expect(roundDivHalfUp(12345n * 1n * 100n, 1000n)).toBe(1235n)
    expect(roundDivHalfUp(-5n, 2n)).toBe(-3n)
    // Large values beyond Number safe-integer precision stay exact: quotient*den - num ∈ [0, den) and half-up boundary holds.
    const numerator = 123456789012345678901234567890n
    const denominator = 10n ** 9n
    const rounded = roundDivHalfUp(numerator, denominator)
    const diff = rounded * denominator - numerator
    expect(diff < 0n ? -diff : diff).toBeLessThanOrEqual(denominator / 2n)
    expect(diff).toBeGreaterThan(-denominator)
    expect(rounded).toBe(123456789012345678901n) // 30-digit value stays exact (truncating/rounding at 1e9)
    expect(roundDivHalfUp(500000000n, 1000000000n)).toBe(1n) // exact tie rounds up
    expect(roundDivHalfUp(499999999n, 1000000000n)).toBe(0n)
    // Pack quantities: whole pack sizes only; fractional pack 0.5 and non-multiples are incompatible (no float modulo).
    expect(packQtyCompatible(3000n, 1n, 0)).toBe(true) // pack 1, qty 3
    expect(packQtyCompatible(20000n, 100n, 1)).toBe(true) // pack 10, qty 20
    expect(packQtyCompatible(25000n, 100n, 1)).toBe(false) // pack 10, qty 25
    expect(packQtyCompatible(3000n, 5n, 1)).toBe(false) // fractional pack 0.5
    expect(packQtyCompatible(3001n, 1n, 0)).toBe(false) // fractional qty
    expect(packQtyCompatible(90000000000000000n, 100n, 1)).toBe(true) // large qty, pack 10
  })

  it('parses dBASE 0x03 and VFP 0xF5 headers, deleted flags and field layouts', () => {
    const fields: DbfFieldDef[] = [
      { name: 'CODE', type: 'C', length: 5 },
      { name: 'QTY', type: 'N', length: 10, decimals: 3 },
      { name: 'WHEN', type: 'D', length: 8 },
    ]
    const rows = [
      { CODE: 'A1', QTY: 2.5, WHEN: '2027-01-31' },
      { CODE: 'A2', QTY: -1.25, WHEN: '2027-02-28', __deleted: true },
    ]
    for (const version of [0x03, 0xf5]) {
      const dbf = parseDbfFile('SYNTH.DBF', buildDbf({ fields, rows, version, languageDriver: version === 0x03 ? 0 : 0x57 }))
      expect(dbf.version).toBe(version)
      expect(dbf.recordCount).toBe(2)
      expect(dbf.deletedCount).toBe(1)
      expect(dbf.layout.CODE).toMatchObject({ type: 'C', length: 5 })
      expect(dbf.layout.QTY).toMatchObject({ type: 'N', decimals: 3 })
      expect(dbf.layout.WHEN).toMatchObject({ type: 'D', length: 8 })
    }
    expect(() => parseDbfFile('SYNTH.DBF', buildDbf({ fields, rows, version: 0x99 }))).toThrowError(PksError)
  })

  it('rejects unsafe ZIP paths (zip-slip/absolute/traversal), truncated archives and CRC corruption', () => {
    const fixture = syntheticPksFixture()
    const entries = Object.entries(fixture.files).map(([name, data]) => ({ name, data }))
    for (const unsafe of ['../evil.dbf', '/tmp/evil.dbf', 'C:/evil.dbf', 'nested/../../evil.dbf', 'nested\\evil.dbf']) {
      const dir = tempDir('pks-unsafe-')
      const zipPath = join(dir, 'unsafe.zip')
      writeFileSync(zipPath, buildZip([{ name: unsafe, data: Buffer.from('x') }, ...entries]))
      try {
        readPksSource(zipPath)
        throw new Error('expected unsafe archive to be rejected')
      } catch (error) {
        expect(error).toBeInstanceOf(PksError)
        expect((error as PksError).code).toBe('PKS_ARCHIVE_UNSAFE_PATH')
      }
    }
    const okDir = tempDir('pks-corrupt-')
    const okPath = join(okDir, 'ok.zip')
    writeFileSync(okPath, fixture.zip)
    expect(readPksSource(okPath).tables.size).toBeGreaterThanOrEqual(5)
    const truncated = join(okDir, 'truncated.zip')
    writeFileSync(truncated, fixture.zip.subarray(0, fixture.zip.length - 16))
    expect(() => readPksSource(truncated)).toThrowError(/PKS_ARCHIVE_CORRUPT|malformed|truncated/i)
    // Flip one byte inside the first entry's compressed data: CRC or decompression must fail safely.
    const corrupted = Buffer.from(fixture.zip)
    corrupted[Math.min(corrupted.length - 60, 200)] ^= 0xff
    const corruptPath = join(okDir, 'corrupt.zip')
    writeFileSync(corruptPath, corrupted)
    expect(() => readPksSource(corruptPath)).toThrowError(PksError)
    // Duplicate allowlisted table basenames are rejected rather than silently picking one.
    const dupDir = tempDir('pks-dup-')
    const dupPath = join(dupDir, 'dup.zip')
    writeFileSync(dupPath, buildZip([{ name: 'FAMS0301.DBF', data: fixture.files['FAMS0301.DBF'] }, { name: 'data/FAMS0301.DBF', data: fixture.files['FAMS0301.DBF'] }]))
    try {
      readPksSource(dupPath)
      throw new Error('expected duplicate allowlisted table to be rejected')
    } catch (error) {
      expect((error as PksError).code).toBe('PKS_DUPLICATE_TABLE')
    }
  })

  it('rejects missing required tables and missing required columns with sanitized errors', () => {
    const fixture = syntheticPksFixture()
    const missingTableDir = tempDir('pks-missing-table-')
    const missingTableZip = buildZip(Object.entries(fixture.files).filter(([name]) => name !== 'FAMS0302.DBF').map(([name, data]) => ({ name, data })))
    const missingTablePath = join(missingTableDir, 'missing-table.zip')
    writeFileSync(missingTablePath, missingTableZip)
    try {
      readPksSource(missingTablePath)
      throw new Error('expected missing table to be rejected')
    } catch (error) {
      expect((error as PksError).code).toBe('PKS_REQUIRED_TABLE_MISSING')
      expect((error as PksError).details).toMatchObject({ table: 'FAMS0302.DBF' })
      expect(JSON.stringify((error as PksError).message)).not.toContain('Synthetic')
    }
    // FAMS0301 without HSN_CD → required column exception when analysed.
    const itemsWithoutHsn = buildDbf({
      fields: [
        { name: 'ITEM_CD', type: 'C', length: 5 }, { name: 'ITEM_NM', type: 'C', length: 30 }, { name: 'COM_CD', type: 'C', length: 8 },
        { name: 'UNIT', type: 'C', length: 6 }, { name: 'PACK', type: 'N', length: 7, decimals: 1 }, { name: 'BL_QTY', type: 'N', length: 12, decimals: 3 },
        { name: 'MRP', type: 'N', length: 9, decimals: 2 }, { name: 'GST_PER', type: 'N', length: 5, decimals: 2 }, { name: 'NET_PURC', type: 'N', length: 10, decimals: 3 },
      ],
      rows: [{ ITEM_CD: 'I001', ITEM_NM: 'Synthetic No HSN Column', COM_CD: 'C1', UNIT: 'TAB', PACK: 1, BL_QTY: 1, MRP: 10, GST_PER: 12, NET_PURC: 6 }],
    })
    const missingColDir = tempDir('pks-missing-col-')
    const missingColPath = join(missingColDir, 'missing-col.zip')
    writeFileSync(missingColPath, buildZip(Object.entries({ ...fixture.files, 'FAMS0301.DBF': itemsWithoutHsn }).map(([name, data]) => ({ name, data }))))
    const source = readPksSource(missingColPath)
    try {
      analyzePksSource(source, NOW, 'test.zip')
      throw new Error('expected missing column to be rejected')
    } catch (error) {
      expect((error as PksError).code).toBe('PKS_REQUIRED_COLUMN_MISSING')
      expect((error as PksError).details).toMatchObject({ table: 'FAMS0301.DBF', missingColumns: ['HSN_CD'] })
    }
  })
})

describe('ON-04 synthetic PKS mapping & exact reconciliation', () => {
  it('maps the synthetic backup with exact row/quantity partitions, explicit exceptions, preserved repeated batches and zero silent loss', () => {
    const fixture = syntheticPksFixture()
    const dir = tempDir('pks-map-')
    const zipPath = join(dir, 'synthetic.zip')
    writeFileSync(zipPath, fixture.zip)
    const source = readPksSource(zipPath)
    const analysis = analyzePksSource(source, NOW, 'synthetic.zip')
    const { summary } = analysis
    expect(summary.mappingVersion).toBe(PKS_MAPPING_VERSION)
    expect(summary.source.kind).toBe('zip')
    expect(summary.source.backupDate).toBe('2026-12-21')
    expect(summary.source.latestBusinessDate).toBe('2026-12-20')
    expect(summary.source.crcVerifiedEntries).toBe(11)
    expect(summary.counts.items).toMatchObject(SYNTHETIC_EXPECTED.items)
    expect(summary.counts.lots).toMatchObject(SYNTHETIC_EXPECTED.lots)
    expect(summary.counts.customers).toMatchObject(SYNTHETIC_EXPECTED.customers)
    expect(summary.counts.suppliers).toMatchObject(SYNTHETIC_EXPECTED.suppliers)
    expect(summary.reconciliation.quantity).toMatchObject({
      sourceItemBalanceMilli: '60500',
      sourceLotBalanceMilli: SYNTHETIC_EXPECTED.sourceQtyMilli,
      acceptedLotsMilli: SYNTHETIC_EXPECTED.acceptedQtyMilli,
      zeroExcludedLotsMilli: SYNTHETIC_EXPECTED.zeroQtyMilli,
      exceptionLotsMilli: SYNTHETIC_EXPECTED.exceptionQtyMilli,
      unmatchedItemLotsMilli: SYNTHETIC_EXPECTED.unmatchedQtyMilli,
      itemVsLotDifferenceExplainedByUnmatched: true,
      lotPartitionDifferenceMilli: '0',
      itemMasterPartitionDifferenceMilli: '0',
      equationMismatchLots: 1,
    })
    expect(summary.reconciliation.acceptedStock).toMatchObject({ lots: 3, baseQtyMilli: '26000', mappedCostPaise: SYNTHETIC_EXPECTED.acceptedCostPaise, mrpValuePaise: SYNTHETIC_EXPECTED.acceptedMrpValuePaise, lotsWithRoundedPaise: 0, netRoundingAdjustmentMilliPaise: '0' })
    expect(summary.openingAsOfDate).toBe('2026-12-21')
    // Repeated batch codes stay two distinct receipt layers (new mapping version still preserves them).
    expect(summary.reconciliation.repeatedBatches.repeatedItemBatchGroups).toBe(1)
    expect(summary.reconciliation.repeatedBatches.lotsInRepeatedGroups).toBe(2)
    expect(summary.reconciliation.silentLoss).toMatchObject({ items: 0, lots: 0, quantityMilli: '0', allZero: true })
    expect(summary.reconciliation.exactBalanceEquation).toMatchObject({ mismatches: 1 })
    // Every source row is accepted / excluded / exception: no silent loss.
    expect(summary.reconciliation.itemPartition.difference).toBe(0)
    expect(summary.reconciliation.lotPartition.difference).toBe(0)
    expect(analysis.exceptions.length).toBe(summary.exceptionsRowCount)
    expect(summary.exceptionsByCode).toMatchObject({
      UNSUPPORTED_ENCODING: 1,
      MISSING_BATCH: 1,
      EXPIRED_AT_BACKUP: 1,
      MISSING_UNIT: 1,
      MISSING_HSN: 1,
      UNSUPPORTED_PACK_SIZE: 1,
      FRACTIONAL_BALANCE: 1,
      FRACTIONAL_QTY: 1,
      UNKNOWN_SUPPLIER: 1,
      LOCKED_FLAG_SET: 1,
      BALANCE_EQUATION_MISMATCH: 1,
      UNMATCHED_ITEM: 1,
      DUPLICATE_CUSTOMER_MATCH: 2,
      ITEM_BLOCKED: 6,
      SOURCE_PRECISION_EXCEEDED: 1,
    })
    // Files staged for ON-02/ON-03: accepted rows only; opening balances include signed customer advance and supplier payable.
    expect(analysis.files.map((file) => [file.dataset, file.rowCount])).toEqual([
      ['products', 3], ['suppliers', 2], ['customers', 3], ['opening_lots', 3], ['opening_balances', 3],
    ])
    expect(summary.partyBalances).toMatchObject({ openingBalanceRows: 3, sourceReportReconciliationRequired: true })
    expect(summary.partyBalances.customers).toMatchObject({ nonzero: 2, totalSignedPaise: 5000, receivablePaise: 10000, advancePaise: 5000 })
    expect(summary.partyBalances.suppliers).toMatchObject({ nonzero: 1, totalSignedPaise: 20000, payablePaise: 20000 })
    expect(summary.historyCoverage).toMatchObject({ salesHeaders: 2, salesLines: 2, salesLineDeleted: 1, salesHeadersWithoutLines: 1, salesLinesWithoutHeaders: 1, purchaseHeaders: 1, purchaseLines: 2, purchaseLineDeleted: 1, purchaseLinesWithoutHeaders: 1, customerReceipts: 1, supplierPayments: 1, importedAsPostings: false })
    // Classification safety: nothing is silently OTC.
    expect(summary.classification).toMatchObject({ importedSchedule: 'unverified', prescriptionRequired: true, classificationVerified: false })
    // Aggregate summary never includes raw row names/IDs/keys.
    const aggregate = JSON.stringify(summary)
    for (const raw of ['Synthetic Company One', 'Synthetic Walk In', 'BATCH-A', 'BATCH-EQ', 'K001', 'I001', '9000000001', 'Synthetic Paracetamol 500']) {
      expect(aggregate).not.toContain(raw)
    }
    // Local drilldown can be reviewed without exposing values in the aggregate report.
    expect(analysis.exceptions.some((row) => row.reasons.includes('BALANCE_EQUATION_MISMATCH') && row.ref.includes('R015'))).toBe(true)
  })

  it('treats ZIP and extracted folder as the same read-only source identity, leaves sources untouched, and handles folder roots', () => {
    const fixture = syntheticPksFixture()
    const dir = tempDir('pks-folders-')
    const zipPath = join(dir, 'PK_SYNTHETIC.ZIP')
    writeFileSync(zipPath, fixture.zip)
    const folder = join(dir, 'PK_SYNTHETIC')
    writeFolder(folder, fixture.files)
    const zipBefore = createHash('sha256').update(readFileSync(zipPath)).digest('hex')
    const zipMtimeBefore = statSync(zipPath).mtimeMs
    const folderHashesBefore = Object.fromEntries(Object.keys(fixture.files).map((name) => [name, createHash('sha256').update(readFileSync(join(folder, name))).digest('hex')]))
    const zipSource = readPksSource(zipPath)
    const folderSource = readPksSource(folder)
    const zipAnalysis = analyzePksSource(zipSource, NOW, 'PK_SYNTHETIC.ZIP')
    const folderAnalysis = analyzePksSource(folderSource, NOW, 'PK_SYNTHETIC')
    expect(folderAnalysis.summary.source.sourceFingerprint).toBe(zipAnalysis.summary.source.sourceFingerprint)
    expect(folderAnalysis.summary.source.kind).toBe('folder')
    expect(folderAnalysis.summary.source.backupDate).toBe('2026-12-21')
    expect(folderAnalysis.summary.counts.items).toEqual(zipAnalysis.summary.counts.items)
    expect(folderAnalysis.summary.reconciliation.quantity).toEqual(zipAnalysis.summary.reconciliation.quantity)
    // Read-only: source bytes and mtimes unchanged.
    expect(createHash('sha256').update(readFileSync(zipPath)).digest('hex')).toBe(zipBefore)
    expect(statSync(zipPath).mtimeMs).toBe(zipMtimeBefore)
    expect(Object.fromEntries(Object.keys(fixture.files).map((name) => [name, createHash('sha256').update(readFileSync(join(folder, name))).digest('hex')]))).toEqual(folderHashesBefore)
    // Source path flag errors are sanitized (no raw path echoed in error details).
    expect(() => readPksSource(join(dir, 'does-not-exist.zip'))).toThrowError(/does not exist|not readable/i)
  })

  it('classifies unknown-encoding rows explicitly and does not silently decode non-ASCII bytes', () => {
    const fixture = syntheticPksFixture()
    const dir = tempDir('pks-encoding-')
    const zipPath = join(dir, 'synthetic.zip')
    writeFileSync(zipPath, fixture.zip)
    const analysis = analyzePksSource(readPksSource(zipPath), NOW, 'synthetic.zip')
    expect(analysis.summary.exceptionsByCode.UNSUPPORTED_ENCODING).toBe(1)
    const encodingRow = analysis.exceptions.find((row) => row.reasons.includes('UNSUPPORTED_ENCODING'))
    expect(encodingRow).toMatchObject({ entity: 'item', ref: 'I010' })
    expect(analysis.files.find((file) => file.dataset === 'products')?.content).not.toContain('I010')
    // Extra fractional digits beyond BL_QTY's declared scale are an explicit precision exception (I012), never silently rounded.
    expect(analysis.summary.exceptionsByCode.SOURCE_PRECISION_EXCEEDED).toBe(1)
    const precisionRow = analysis.exceptions.find((row) => row.reasons.includes('SOURCE_PRECISION_EXCEEDED'))
    expect(precisionRow).toMatchObject({ entity: 'item', ref: 'I012' })
    expect(precisionRow?.reasons).not.toContain('MISSING_BALANCE')
    expect(analysis.files.find((file) => file.dataset === 'products')?.content).not.toContain('I012')
  })

  it('preserves PACK semantics: v1 supports PACK=1 only and blocks PACK≠1 as an explicit exception', () => {
    const fixture = syntheticPksFixture()
    const dir = tempDir('pks-pack-')
    const zipPath = join(dir, 'synthetic.zip')
    writeFileSync(zipPath, fixture.zip)
    const analysis = analyzePksSource(readPksSource(zipPath), NOW, 'synthetic.zip')
    expect(analysis.summary.exceptionsByCode.UNSUPPORTED_PACK_SIZE).toBe(1)
    expect(analysis.exceptions.filter((row) => row.reasons.includes('UNSUPPORTED_PACK_SIZE')).map((row) => row.ref)).toEqual(['I009'])
    expect(analysis.summary.reconciliation.quantity.equationMismatchLots).toBe(1)
  })
})
