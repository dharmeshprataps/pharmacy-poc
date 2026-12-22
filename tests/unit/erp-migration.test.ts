import { describe, expect, it } from 'vitest'
import { IMPORT_DATASETS, IMPORT_TEMPLATES, inspectImportFile, parseImportFile } from '../../src/server/services/imports'
import {
  MIGRATION_EXPECTED_KEYS,
  MIGRATION_METRICS,
  MIGRATION_PRESETS,
  MIGRATION_REQUIRED_EXPECTED_KEYS,
  emptyExpected,
  isFingerprintUniqueError,
  parseExpectedInput,
  parseResolutionsInput,
  renderMigrationReportCsv,
  type MigrationCutoverReport,
} from '../../src/server/services/erp-migration'

describe('ON-03 migration presets and reconciliation input validation', () => {
  it('keeps every preset synthetic, complete for required canonical fields, and free of unknown/duplicate source-column maps', () => {
    expect(MIGRATION_PRESETS.map((p) => p.id)).toEqual(['legacy-erp-export', 'legacy-chemist-suite'])
    expect(new Set(MIGRATION_PRESETS.map((p) => p.id)).size).toBe(MIGRATION_PRESETS.length)
    for (const preset of MIGRATION_PRESETS) {
      expect(preset.notes.join(' ').toLowerCase()).toContain('synthetic')
      expect(preset.description.toLowerCase()).toContain('synthetic')
      for (const dataset of IMPORT_DATASETS) {
        const map = preset.columnMaps[dataset] ?? {}
        const known = new Set(IMPORT_TEMPLATES[dataset].columns.map((c) => c.key))
        // Every preset mapping targets a real canonical field, with a non-empty source label.
        for (const [key, label] of Object.entries(map)) {
          expect(known.has(key), `${preset.id}.${dataset}.${key}`).toBe(true)
          expect(String(label).trim().length, `${preset.id}.${dataset}.${key}`).toBeGreaterThan(0)
        }
        // Source labels are unique after normalization within a dataset.
        const labels = Object.values(map).map((v) => v.toLowerCase().replace(/[^a-z0-9]+/g, ''))
        expect(new Set(labels).size, `${preset.id}.${dataset} duplicate source labels`).toBe(labels.length)
        // Every required canonical field has a preset mapping.
        for (const field of IMPORT_TEMPLATES[dataset].columns.filter((c) => c.required)) {
          expect(map[field.key], `${preset.id}.${dataset} missing required ${field.key}`).toBeTruthy()
        }
      }
    }
  })

  it('parses expected totals strictly: preserves existing values, allows null to clear, and rejects negative, fractional, unknown or unsafe inputs', () => {
    expect(emptyExpected()).toEqual({ openingStockValuePaise: null, customerDuesPaise: null, supplierDuesPaise: null, openingStockBaseQty: null, supplierAdvancesPaise: null, customerAdvancesPaise: null })
    expect(MIGRATION_REQUIRED_EXPECTED_KEYS).toEqual(['openingStockValuePaise', 'customerDuesPaise', 'supplierDuesPaise'])
    expect(MIGRATION_METRICS.filter((m) => m.required).map((m) => m.key)).toEqual(MIGRATION_REQUIRED_EXPECTED_KEYS)
    expect(MIGRATION_METRICS.map((m) => m.key).sort()).toEqual([...MIGRATION_EXPECTED_KEYS].sort())
    expect(MIGRATION_METRICS.every((m) => m.basis.length > 20)).toBe(true)

    const base = parseExpectedInput({ openingStockValuePaise: 241500, customerDuesPaise: 270000, supplierDuesPaise: 0, openingStockBaseQty: 410 }, emptyExpected())
    expect(base).toEqual({ openingStockValuePaise: 241500, customerDuesPaise: 270000, supplierDuesPaise: 0, openingStockBaseQty: 410, supplierAdvancesPaise: null, customerAdvancesPaise: null })
    // Distinct keys merge onto existing values; null/'' clears a previously set control.
    expect(parseExpectedInput({ customerDuesPaise: 1 }, base)).toMatchObject({ openingStockValuePaise: 241500, customerDuesPaise: 1, supplierDuesPaise: 0 })
    expect(parseExpectedInput({ customerDuesPaise: null, supplierDuesPaise: '' }, base)).toMatchObject({ openingStockValuePaise: 241500, customerDuesPaise: null, supplierDuesPaise: null })
    expect(parseExpectedInput(undefined, base)).toEqual(base)
    expect(parseExpectedInput({}, base)).toEqual(base)
    // Zero is a valid expected amount (e.g. no dues).
    expect(parseExpectedInput({ supplierDuesPaise: 0 }, base).supplierDuesPaise).toBe(0)

    expect(() => parseExpectedInput({ supplierDuesPaise: -1 }, base)).toThrowError(/non-negative whole/)
    expect(() => parseExpectedInput({ supplierDuesPaise: 1.5 }, base)).toThrowError(/non-negative whole/)
    expect(() => parseExpectedInput({ openingStockBaseQty: 0.1 }, base)).toThrowError(/non-negative whole/)
    expect(() => parseExpectedInput({ supplierDuesPaise: '100' }, base)).toThrowError(/non-negative whole/)
    expect(() => parseExpectedInput({ supplierDuesPaise: Number.NaN }, base)).toThrowError(/non-negative whole/)
    expect(() => parseExpectedInput({ supplierDuesPaise: Number.MAX_SAFE_INTEGER + 1 }, base)).toThrowError(/non-negative whole/)
    expect(() => parseExpectedInput({ notAField: 10 }, base)).toThrowError(/Unknown reconciliation field/)
    expect(() => parseExpectedInput([], base)).toThrowError(/expected must be an object/)
    try {
      parseExpectedInput({ supplierDuesPaise: -1 }, base)
    } catch (error) {
      expect((error as { code: string }).code).toBe('INVALID_EXPECTED_TOTAL')
      expect((error as { details: { field: string } }).details.field).toBe('supplierDuesPaise')
    }
  })

  it('parses explicit discrepancy resolutions: trim, merge, clear, and reject unknown/overlong/non-text values', () => {
    const base = { supplierDuesPaise: 'Existing note' }
    expect(parseResolutionsInput({ customerDuesPaise: '  Legacy report netted a customer advance. Verified.  ' }, base)).toEqual({ supplierDuesPaise: 'Existing note', customerDuesPaise: 'Legacy report netted a customer advance. Verified.' })
    expect(parseResolutionsInput({ supplierDuesPaise: null, customerDuesPaise: '' }, base)).toEqual({})
    expect(parseResolutionsInput(undefined, base)).toEqual(base)
    expect(parseResolutionsInput({}, base)).toEqual(base)
    expect(() => parseResolutionsInput({ nope: 'x' }, base)).toThrowError(/Unknown reconciliation field/)
    expect(() => parseResolutionsInput({ customerDuesPaise: 'x'.repeat(501) }, base)).toThrowError(/at most 500 characters/)
    expect(() => parseResolutionsInput({ customerDuesPaise: 42 }, base)).toThrowError(/must be text/)
    expect(() => parseResolutionsInput('nope', base)).toThrowError(/resolutions must be an object/)
    // A 500-character resolution is accepted boundary text.
    expect(parseResolutionsInput({ customerDuesPaise: 'x'.repeat(500) }, {}).customerDuesPaise).toHaveLength(500)
  })
})

function sampleReport(overrides: Partial<MigrationCutoverReport> = {}): MigrationCutoverReport {
  return {
    schemaVersion: 1,
    status: 'draft',
    migrationId: 'mig-1',
    storeId: 'store-1',
    storeName: 'Synthetic, "Demo" Chemist',
    generatedAt: '2026-12-22T09:00:00.000Z',
    asOfDate: '2026-12-22',
    preset: { id: 'legacy-erp-export', name: 'Legacy ERP export — synthetic generic layout' },
    sourceLabel: 'Legacy cutover, batch "A"',
    sourceFingerprint: 'a'.repeat(64),
    files: [{ dataset: 'products', filename: 'legacy products.csv', format: 'csv', sha256: 'b'.repeat(64), sizeBytes: 10, rowCount: 2, columnMap: { sourceId: 'Item ID', name: 'Item Name' }, presetId: 'legacy-erp-export' }],
    reconciliation: {
      rows: [
        { key: 'openingStockValuePaise', label: 'Opening stock valuation', required: true, unit: 'paise', basis: 'Basis', expected: 240000, actual: 241500, difference: 1500, status: 'discrepancy', resolution: 'Rounding, "verified" against ledger', resolved: true },
        { key: 'customerDuesPaise', label: 'Customer dues (receivable)', required: true, unit: 'paise', basis: 'Basis', expected: 270000, actual: 270000, difference: 0, status: 'matched', resolution: null, resolved: true },
        { key: 'supplierDuesPaise', label: 'Supplier dues (payable)', required: true, unit: 'paise', basis: 'Basis', expected: null, actual: 1330000, difference: null, status: 'incomplete', resolution: null, resolved: false },
        { key: 'openingStockBaseQty', label: 'Opening stock base quantity', required: false, unit: 'base_units', basis: 'Basis', expected: 410, actual: 410, difference: 0, status: 'matched', resolution: null, resolved: true },
      ],
      stockValuation: { lotCount: 5, qtyBase: 410, totalCostPaise: 241500, valuationPaise: 241500 },
      billLevelLiabilities: [{ sourceId: 'BAL-1', partyType: 'supplier', partyId: 'sup-1', partyName: 'Demo, "Supplier"', document: 'SUP-001', docDate: '2026-12-22', reference: 'SUP-001', amountPaise: 1330000, direction: 'supplier_payable' }],
      expectedComplete: false,
      matchedCount: 2,
      discrepancyCount: 1,
      resolvedDiscrepancyCount: 1,
      unresolvedDiscrepancyCount: 0,
      totalsBasis: ['Basis line'],
    },
    applied: {
      products: { created: [{ sourceId: 'P-1', skuCode: 'SKU-1', name: 'Product, One' }], reused: [] },
      suppliers: { created: [{ sourceId: 'S-1', code: 'SUP-1', name: 'Supplier' }], reused: [] },
      customers: { created: [], reused: [] },
      openingLots: { count: 1, qtyBase: 410, totalCostPaise: 241500, valuationPaise: 241500, items: [] },
      openingBalances: { count: 1, supplierPayablePaise: 1330000, customerReceivablePaise: 0, supplierAdvancePaise: 0, customerAdvancePaise: 0, items: [] },
    } as unknown as MigrationCutoverReport['applied'],
    appliedPreview: true,
    counts: { total: 3, valid: 2, mapped: 0, error: 0, duplicate: 0, unmatched: 1 },
    cutover: {
      approvedAt: null,
      approvedBy: null,
      approvedByDisplayName: null,
      migrationAuditEventId: null,
      importApprovalAuditEventId: null,
      preMigrationBackup: { runId: 'b-1', kind: 'manual', filename: 'backup-pharmacy-manual-x.phb', archivePath: '/tmp/x.phb', archiveSha256: 'c'.repeat(64), sizeBytes: 10, status: 'verified', verifiedAt: '2026-12-22T09:00:00.000Z', createdAt: '2026-12-22T09:00:00.000Z', createdBy: 'u-1' },
      noUndoPolicy: 'Approved cutovers are immutable; corrections use audited workflows.',
    },
    blockingIssues: [{ code: 'RECONCILIATION_INCOMPLETE', message: 'Expected totals are incomplete: Supplier dues (payable).', details: { missingKeys: ['supplierDuesPaise'] } }],
    statement: 'DRAFT — not approved; 1 blocking issue.',
    ...overrides,
  }
}

describe('ON-03 cutover report CSV', () => {
  it('renders a draft report with reconciliation rows, explicit resolution text, bill-level liabilities, provenance and no-undo policy using RFC-4180 escaping', () => {
    const csv = renderMigrationReportCsv(sampleReport())
    const lines = csv.split('\r\n')
    expect(lines[0]).toBe('ON-03 legacy ERP migration cutover report')
    expect(csv).toContain('Status,DRAFT — NOT APPROVED')
    expect(csv).toContain('Migration ID,mig-1')
    expect(csv).toContain('"Synthetic, ""Demo"" Chemist"')
    expect(csv).toContain('As-of date,2026-12-22')
    expect(csv).toContain('Source fingerprint,' + 'a'.repeat(64))
    expect(csv).toContain('Opening stock valuation,yes,2400.00,2415.00,15.00,discrepancy,"Rounding, ""verified"" against ledger",yes')
    expect(csv).toContain('Customer dues (receivable),yes,2700.00,2700.00,0.00,matched,')
    expect(csv).toContain('Supplier dues (payable),yes,,13300.00,,incomplete,,no')
    expect(csv).toContain('Bill-level liabilities')
    expect(csv).toContain('Source files and field mapping')
    expect(csv).toContain('products,legacy products.csv,csv,2,' + 'b'.repeat(64) + ',legacy-erp-export,sourceId=Item ID; name=Item Name')
    expect(csv).toContain('Imported opening records')
    expect(csv).toContain('products,P-1,created,"SKU-1 — Product, One"')
    expect(csv).toContain('Blocking issues (draft only)')
    expect(csv).toContain('RECONCILIATION_INCOMPLETE,Expected totals are incomplete: Supplier dues (payable).')
    expect(csv).toContain('No-undo policy,Approved cutovers are immutable; corrections use audited workflows.')
    expect(csv.endsWith('\r\n')).toBe(true)
    expect(lines.filter((line) => line.startsWith('Opening stock valuation,'))).toHaveLength(1)
    expect(csv).not.toContain('\n\n')
  })

  it('renders an approved report with cutover metadata and no draft blocking-issue rows', () => {
    const report = sampleReport({
      status: 'approved',
      appliedPreview: false,
      blockingIssues: [],
      statement: 'Cutover approved at 2026-12-22T09:00:00.000Z: opening stock, customer dues and supplier dues reconciled.',
      cutover: {
        approvedAt: '2026-12-22T09:00:00.000Z',
        approvedBy: 'u-1',
        approvedByDisplayName: 'Demo Owner',
        migrationAuditEventId: 'audit-mig-1',
        importApprovalAuditEventId: 'audit-imp-1',
        preMigrationBackup: sampleReport().cutover.preMigrationBackup,
        noUndoPolicy: 'Approved cutovers are immutable; corrections use audited workflows.',
      },
    })
    const csv = renderMigrationReportCsv(report)
    expect(csv).toContain('Status,APPROVED')
    expect(csv).toContain('Approved at,2026-12-22T09:00:00.000Z')
    expect(csv).toContain('Approved by,Demo Owner')
    expect(csv).toContain('Pre-migration backup,backup-pharmacy-manual-x.phb')
    expect(csv).toContain('Pre-migration backup SHA-256,' + 'c'.repeat(64))
    expect(csv).toContain('Migration audit event,audit-mig-1')
    expect(csv).toContain('Statement,"Cutover approved at 2026-12-22T09:00:00.000Z: opening stock, customer dues and supplier dues reconciled."')
    expect(csv).toContain('Blocking issues (draft only)\r\n\r\nNo-undo policy')
    expect(csv).not.toContain('DRAFT — NOT APPROVED')
  })
})


describe('ON-03 report CSV formula-injection guard and ON-02 inspect limits', () => {
  it('neutralises spreadsheet formula-leading text in CSV cells while keeping signed numeric amounts numeric', () => {
    const report = sampleReport()
    report.reconciliation.rows[0].resolution = '=HYPERLINK("http://example.invalid","click")'
    report.reconciliation.rows[0].label = '@SUM(A1:A9)'
    report.reconciliation.rows[1].resolution = '+cmd|\' /C calc\'!A0'
    report.reconciliation.billLevelLiabilities[0].partyName = '=1+1'
    report.reconciliation.billLevelLiabilities[0].document = '-2+3'
    report.files[0].filename = '=cmd.xlsx'
    report.sourceLabel = 'Legacy "cutover", @batch'
    report.blockingIssues[0].message = '=alert(1)'
    const csv = renderMigrationReportCsv(report)
    const lines = csv.split('\r\n')
    // Any formula-looking field is prefixed with an apostrophe, then RFC-4180 quoted as needed.
    expect(csv).toContain(`"'=HYPERLINK(""http://example.invalid"",""click"")"`)
    expect(csv).toContain("'@SUM(A1:A9),yes,")
    expect(csv).toContain(`'+cmd|' /C calc'!A0`)
    expect(csv).toContain("'=1+1")
    expect(csv).toContain("'-2+3")
    expect(csv).toContain("'=cmd.xlsx")
    expect(csv).toContain(`"Legacy ""cutover"", @batch"`)
    expect(csv).toContain("'=alert(1)")
    // Signed money amounts are still plain numbers (no apostrophe).
    expect(csv).toContain('Customer dues (receivable),yes,2700.00,2700.00,0.00,matched,')
    // No CSV field starts directly with a formula trigger (=, +, -, @, tab) unless it is a plain signed number.
    for (const line of lines.slice(1)) {
      if (!line) continue
      // Simple state-machine split for quoted fields.
      const fields: string[] = []
      let current = ''
      let quoted = false
      for (let i = 0; i < line.length; i++) {
        const ch = line[i]
        if (quoted) {
          if (ch === '"' && line[i + 1] === '"') { current += '"'; i++ }
          else if (ch === '"') quoted = false
          else current += ch
        } else if (ch === '"') quoted = true
        else if (ch === ',') { fields.push(current); current = '' }
        else current += ch
      }
      fields.push(current)
      for (const field of fields) {
        if (/^[=+\-@\t]/.test(field) && !/^-?\d+(?:\.\d+)?$/.test(field)) throw new Error(`unneutralised formula-leading CSV field: ${JSON.stringify(field)} in ${JSON.stringify(line)}`)
      }
    }
  })

  it('keeps inspectImportFile within the ON-02 file-size and row-count limits (no unbounded inspect bypass)', () => {
    // 2001 data rows > the 2000-row ON-02 per-file limit.
    const header = 'Source ID,SKU,Name,Pack Size,Pack Label,Base Unit,HSN,GST Rate %,Schedule'
    const row = 'X-1,SKU-X-1,X,10,Strip of 10 tablets,tablet,30049099,12,otc'
    const manyRows = `${header}\r\n${Array.from({ length: 2001 }, (_, i) => `X-${i + 1},SKU-X-${i + 1},Item ${i + 1},10,Strip of 10 tablets,tablet,30049099,12,otc`).join('\r\n')}\r\n`
    expect(() => inspectImportFile('many-rows.csv', Buffer.from(manyRows, 'utf8'))).toThrowError(/limited to 2000 data rows/)
    expect(() => parseImportFile('products', 'many-rows.csv', Buffer.from(manyRows, 'utf8'))).toThrowError(/limited to 2000 data rows/)
    // A file over the 5 MB ON-02 per-file limit is rejected by the shared sheet reader.
    const huge = Buffer.alloc(5 * 1024 * 1024 + 1, 0x61)
    expect(() => inspectImportFile('too-big.csv', huge)).toThrowError(/limited to 5 MB/)
    // Sanity: one valid compact file is inspectable and parseable.
    const one = `${header}\r\n${row}\r\n`
    expect(inspectImportFile('one.csv', Buffer.from(one, 'utf8'))).toMatchObject({ headerRow: 1, dataRowCount: 1 })
    expect(parseImportFile('products', 'one.csv', Buffer.from(one, 'utf8')).rows).toHaveLength(1)
  })

  it('rejects duplicate normalized source headers and absent explicit mappings at the parser boundary; explicit overrides win over default aliases', () => {
    const mixedHeaders = 'Source ID,SKU,Name,Pack Size,Pack,Base Unit,HSN,GST Rate %,Schedule,Classification Verified,Classification Source,Alt Name'
    const mixedCsv = `${mixedHeaders}\r\nMX-001,SKU-MX-1,Canonical Header Product,10,Strip of 10 tablets,tablet,30049099,12,otc,Yes,synthetic mixed mapping,Alternative Name\r\n`
    // Override name ← Alt Name (also a default alias exists for "Name"): explicit wins.
    const parsed = parseImportFile('products', 'mixed.csv', Buffer.from(mixedCsv, 'utf8'), { name: 'Alt Name' })
    expect(parsed.headers.name).toBe('Alt Name')
    expect(parsed.headers.sourceId).toBe('Source ID')
    expect(parsed.rows[0].raw.name).toBe('Alternative Name')
    // Two canonical fields mapped to the same normalized source header → INVALID_COLUMN_MAPPING.
    try {
      parseImportFile('products', 'mixed.csv', Buffer.from(mixedCsv, 'utf8'), { name: 'Alt Name', brand: 'alt-name' })
      throw new Error('expected duplicate header rejection')
    } catch (error) {
      expect((error as { code: string }).code).toBe('INVALID_COLUMN_MAPPING')
      expect((error as { details: { reason: string } }).details.reason).toBe('DUPLICATE_SOURCE_HEADER')
    }
    // Optional mapped header absent from the file → INVALID_COLUMN_MAPPING (not silently ignored).
    try {
      parseImportFile('products', 'mixed.csv', Buffer.from(mixedCsv, 'utf8'), { brand: 'No Such Brand' })
      throw new Error('expected absent mapped header rejection')
    } catch (error) {
      expect((error as { code: string }).code).toBe('INVALID_COLUMN_MAPPING')
      expect((error as { details: { reason: string; field: string } }).details).toMatchObject({ reason: 'MAPPED_HEADER_NOT_FOUND', field: 'brand' })
    }
    // Unknown canonical field.
    try {
      parseImportFile('products', 'mixed.csv', Buffer.from(mixedCsv, 'utf8'), { nope: 'Name' })
      throw new Error('expected unknown field rejection')
    } catch (error) {
      expect((error as { code: string }).code).toBe('INVALID_COLUMN_MAPPING')
      expect((error as { details: { reason: string } }).details.reason).toBe('UNKNOWN_FIELD')
    }
  })
})


describe('ON-03 fingerprint-unique error mapping', () => {
  it('maps only migration_runs approved-fingerprint unique constraints to DUPLICATE_SOURCE_DOCUMENT (not unrelated constraints)', () => {
    expect(isFingerprintUniqueError(new Error('UNIQUE constraint failed: migration_runs.store_id, migration_runs.source_fingerprint'))).toBe(true)
    expect(isFingerprintUniqueError(new Error("UNIQUE constraint failed: index 'uq_migration_runs_approved_fingerprint'"))).toBe(true)
    const wrapped = Object.assign(new Error('constraint failed'), { code: 'SQLITE_CONSTRAINT_UNIQUE', message: 'UNIQUE constraint failed: migration_runs.store_id, migration_runs.source_fingerprint' })
    expect(isFingerprintUniqueError(wrapped)).toBe(true)
    expect(isFingerprintUniqueError(new Error('UNIQUE constraint failed: migration_runs.store_id, migration_runs.import_batch_id'))).toBe(false)
    expect(isFingerprintUniqueError(new Error('UNIQUE constraint failed: import_batches.store_id, import_batches.content_hash'))).toBe(false)
    expect(isFingerprintUniqueError(new Error('simulated interruption during migration cutover'))).toBe(false)
    expect(isFingerprintUniqueError(null)).toBe(false)
  })
})
