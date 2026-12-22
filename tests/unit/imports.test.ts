import { describe, expect, it } from 'vitest'
import { AppError } from '../../src/shared/errors'
import {
  IMPORT_DATASETS,
  IMPORT_TEMPLATES,
  normalizeImportHeader,
  parseImportFile,
  renderImportTemplateCsv,
  renderImportTemplateXlsx,
} from '../../src/server/services/imports'

function expectAppError(fn: () => unknown, code: string): AppError {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(AppError)
    expect((error as AppError).code).toBe(code)
    return error as AppError
  }
  throw new Error(`expected AppError ${code}`)
}

describe('ON-02 downloadable templates: known columns, units and examples', () => {
  it('defines all five datasets with unique headers, required columns and synthetic examples', () => {
    expect(IMPORT_DATASETS).toEqual(['products', 'suppliers', 'customers', 'opening_lots', 'opening_balances'])
    for (const dataset of IMPORT_DATASETS) {
      const def = IMPORT_TEMPLATES[dataset]
      expect(def.dataset).toBe(dataset)
      expect(def.columns.length).toBeGreaterThan(3)
      expect(def.examples.length).toBeGreaterThan(0)
      expect(def.notes.length).toBeGreaterThan(0)
      const normalized = new Map<string, string>()
      for (const column of def.columns) {
        for (const label of [column.label, ...(column.aliases ?? [])]) {
          const key = normalizeImportHeader(label)
          expect(key, `empty header in ${dataset}`).not.toBe('')
          if (normalized.has(key) && normalized.get(key) !== column.key) {
            throw new Error(`${dataset}: header alias collision "${label}" → ${normalized.get(key)} vs ${column.key}`)
          }
          normalized.set(key, column.key)
        }
      }
      const required = def.columns.filter((c) => c.required).map((c) => c.key)
      expect(required.length).toBeGreaterThan(0)
      for (const example of def.examples) {
        for (const key of required) {
          expect(String(example[key] ?? ''), `${dataset}.${key} missing in example`).not.toBe('')
        }
        for (const key of Object.keys(example)) {
          expect(def.columns.some((c) => c.key === key), `${dataset}: unknown example key ${key}`).toBe(true)
        }
      }
    }
  })

  it('renders a CSV template that parses back to exactly the example rows, and an XLSX with instructions', () => {
    for (const dataset of IMPORT_DATASETS) {
      const csv = renderImportTemplateCsv(dataset)
      const firstLine = csv.split(/\r?\n/)[0]
      expect(firstLine).toBe(IMPORT_TEMPLATES[dataset].columns.map((c) => c.label).join(','))
      const parsed = parseImportFile(dataset, `${dataset}.csv`, Buffer.from(csv, 'utf8'))
      expect(parsed.format).toBe('csv')
      expect(parsed.rows.length).toBe(IMPORT_TEMPLATES[dataset].examples.length)
      expect(parsed.rows[0]?.sourceId).toBe(String(IMPORT_TEMPLATES[dataset].examples[0]?.sourceId ?? IMPORT_TEMPLATES[dataset].examples[0]?.lotSourceId ?? ''))
      const xlsx = renderImportTemplateXlsx(dataset)
      const fromXlsx = parseImportFile(dataset, `${dataset}.xlsx`, xlsx)
      expect(fromXlsx.format).toBe('xlsx')
      expect(fromXlsx.rows.length).toBe(IMPORT_TEMPLATES[dataset].examples.length)
    }
  })
})

describe('ON-02 CSV/XLSX header detection and file validation', () => {
  it('matches header labels and aliases case/punctuation-insensitively', () => {
    expect(normalizeImportHeader('GST Rate %')).toBe('gstrate')
    expect(normalizeImportHeader('  Source-ID ')).toBe('sourceid')
    const csv = [
      'Lot Source ID,Product Source, Batch No. ,Exp.Date,Qty,Unit,MRP (Rs.),Total Cost (Rs),Rack,Supplier',
      'L1,DEMO-PARA-500, B-1 ,30/06/2027,2,pack,80.00,120.00,A-01,SUP-01',
    ].join('\r\n')
    const parsed = parseImportFile('opening_lots', 'lots.csv', Buffer.from(csv, 'utf8'))
    expect(parsed.rows).toHaveLength(1)
    expect(parsed.headers).toMatchObject({ lotSourceId: 'Lot Source ID', productSourceId: 'Product Source', batchNo: 'Batch No.' })
    expect(parsed.rows[0]?.raw).toMatchObject({ lotSourceId: 'L1', productSourceId: 'DEMO-PARA-500', batchNo: 'B-1', expiry: '30/06/2027', qtyUnits: '2', unitCode: 'pack', mrpPaise: '80.00', totalCostPaise: '120.00' })
  })

  it('rejects missing required columns, wrong extensions, corrupted XLSX and empty files with stable recoverable errors', () => {
    const missing = expectAppError(() => parseImportFile('opening_lots', 'lots.csv', Buffer.from('Lot Source ID,Batch\nL1,B1\n', 'utf8')), 'IMPORT_HEADERS_UNRECOGNIZED')
    expect((missing.details as { missingColumns: string[] }).missingColumns).toEqual(expect.arrayContaining(['Product Source ID', 'Expiry', 'Qty Units', 'MRP', 'Total Cost']))
    expectAppError(() => parseImportFile('products', 'products.txt', Buffer.alloc(0)), 'MALFORMED_IMPORT_FILE')
    expectAppError(() => parseImportFile('products', 'products.pdf', Buffer.from('x')), 'UNSUPPORTED_IMPORT_FORMAT')
    expectAppError(() => parseImportFile('products', 'products.xlsx', Buffer.from('this is not an xlsx file')), 'MALFORMED_IMPORT_FILE')
    const noRows = expectAppError(() => parseImportFile('suppliers', 'suppliers.csv', Buffer.from('Source ID,Name\n', 'utf8')), 'IMPORT_NO_ROWS')
    expect(noRows.code).toBe('IMPORT_NO_ROWS')
  })

  it('keeps source row numbers and ignores extra columns/blank rows', () => {
    const csv = ['Source ID,Name,Unrelated','S1,Supplier One,ignored','','S2,Supplier Two,ignored'].join('\r\n')
    const parsed = parseImportFile('suppliers', 'suppliers.csv', Buffer.from(csv, 'utf8'))
    expect(parsed.rows.map((r) => [r.sourceRow, r.sourceId])).toEqual([
      [2, 'S1'],
      [4, 'S2'],
    ])
    expect(parsed.rows[0]?.raw).toEqual({ sourceId: 'S1', name: 'Supplier One' })
  })
})
