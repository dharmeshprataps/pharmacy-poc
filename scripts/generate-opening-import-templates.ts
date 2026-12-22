#!/usr/bin/env tsx
/**
 * Regenerate the static ON-02 opening-import CSV templates committed under
 * docs/import-templates/. The source of truth is IMPORT_TEMPLATES in
 * src/server/services/imports.ts; the API also generates CSV/XLSX live:
 *   GET /api/imports/templates/:dataset?format=csv|xlsx
 *
 * Usage: npm run templates:opening
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { IMPORT_DATASETS, renderImportTemplateCsv } from '../src/server/services/imports'

const outDir = join(process.cwd(), 'docs', 'import-templates')
mkdirSync(outDir, { recursive: true })
for (const dataset of IMPORT_DATASETS) {
  const filename = dataset === 'opening_lots' ? 'opening-import-lots.csv' : dataset === 'opening_balances' ? 'opening-import-balances.csv' : `opening-import-${dataset}.csv`
  const path = join(outDir, filename)
  writeFileSync(path, renderImportTemplateCsv(dataset), 'utf8')
  console.log(`wrote ${path}`)
}
