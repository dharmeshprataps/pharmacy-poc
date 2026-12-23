#!/usr/bin/env tsx
/**
 * SYS-10 (#80) — deterministic synthetic workload generator.
 *
 * Target workload (profile `full`): ~25,000 SKUs, 50,000 receipt lots and 100,000 historical posted
 * invoices, including 10,000 dense 12-line B2B credit bills with customer ledger dues. The fixture
 * reuses the real schema/migrations and the normal `seedDemo` store/users/series/shift, then bulk-
 * inserts synthetic read-model history. It is a PERFORMANCE fixture (row counts, realistic values,
 * internally consistent line/header money) — not an accounting reconciliation fixture: historical
 * sales rows do not consume current lot quantities; write-path benchmarks (bill save, returns)
 * exercise the real API against the real seeded/opening stock.
 *
 * Deterministic: same `--seed` + profile ⇒ same logical rows (contentHash), independent of wall
 * clock or random UUIDs. No network, no unsanitised real data.
 *
 * Usage: npx tsx scripts/benchmark-fixture.ts [--profile full|ci|smoke] [--seed N]
 *          [--data-dir DIR] [--skus N --lots N --invoices N --dense-bills N --customers N]
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { openDatabase, runMigrations } from '../src/server/db'
import { seedDemo } from '../src/server/seed'
import { sellerSnapshot } from '../src/server/services/platform'
import {
  BENCHMARK_PROFILES,
  addDaysIso,
  makeRng,
  pick,
  rngInt,
  type BenchmarkProfileName,
} from './benchmark-lib'

export const FIXTURE_SCHEMA_VERSION = 1
export const BENCHMARK_SUPPLIER_CODE_PREFIX = 'SUP-0'

export interface FixtureCounts {
  skus: number
  lots: number
  invoices: number
  denseBills: number
  denseBillLines: number
  otherInvoices: number
  saleLines: number
  saleLineLots: number
  tenders: number
  customersAdded: number
  b2bCustomers: number
  creditInvoices: number
  ledgerDueEntries: number
  productsTotal: number
  lotsTotal: number
  salesTotal: number
  saleLinesTotal: number
  ledgerEntriesTotal: number
}

export interface FixtureManifest {
  schemaVersion: number
  generator: string
  profile: BenchmarkProfileName
  description: string
  seed: number
  generatedAt: string
  dataDir: string
  dbPath: string
  dbSizeBytes: number
  businessDate: string
  dateRange: { from: string; to: string; days: number }
  counts: FixtureCounts
  contentHash: string
  storeId: string
  ownerUserId: string
  /** First 24 deterministic SKUs with real opening stock; used for durable 12-line bill saves. */
  hotProducts: Array<{ id: string; skuCode: string; name: string; packSizeBase: number; mrpPaise: number; lotId: string }>
  /** Search terms guaranteed to match generated rows (exact SKU/barcode, molecule names, broad). */
  searchTerms: string[]
  keyboardQueries: string[]
  notes: string[]
}

export interface GenerateFixtureOptions {
  profile?: BenchmarkProfileName
  seed?: number
  dataDir?: string
  overrides?: Partial<{ skus: number; lots: number; invoices: number; denseBills: number; customers: number }>
  quiet?: boolean
}

const MOLECULES: Array<{ name: string; strengths: string[]; form: string; category: string }> = [
  { name: 'Paracetamol', strengths: ['500 mg', '650 mg'], form: 'Tablet', category: 'Analgesic' },
  { name: 'Amoxicillin', strengths: ['250 mg', '500 mg'], form: 'Capsule', category: 'Antibiotic' },
  { name: 'Azithromycin', strengths: ['250 mg', '500 mg'], form: 'Tablet', category: 'Antibiotic' },
  { name: 'Omeprazole', strengths: ['20 mg', '40 mg'], form: 'Capsule', category: 'Gastro' },
  { name: 'Cetirizine', strengths: ['5 mg', '10 mg'], form: 'Tablet', category: 'Antiallergic' },
  { name: 'Metformin', strengths: ['500 mg', '850 mg'], form: 'Tablet', category: 'Antidiabetic' },
  { name: 'Amlodipine', strengths: ['2.5 mg', '5 mg'], form: 'Tablet', category: 'Cardiac' },
  { name: 'Atorvastatin', strengths: ['10 mg', '20 mg'], form: 'Tablet', category: 'Cardiac' },
  { name: 'Ibuprofen', strengths: ['200 mg', '400 mg'], form: 'Tablet', category: 'Analgesic' },
  { name: 'Diclofenac', strengths: ['50 mg', '100 mg'], form: 'Tablet', category: 'Analgesic' },
  { name: 'Cefixime', strengths: ['100 mg', '200 mg'], form: 'Tablet', category: 'Antibiotic' },
  { name: 'Ciprofloxacin', strengths: ['250 mg', '500 mg'], form: 'Tablet', category: 'Antibiotic' },
  { name: 'Doxycycline', strengths: ['100 mg'], form: 'Capsule', category: 'Antibiotic' },
  { name: 'Metronidazole', strengths: ['200 mg', '400 mg'], form: 'Tablet', category: 'Antibiotic' },
  { name: 'Ondansetron', strengths: ['4 mg', '8 mg'], form: 'Tablet', category: 'Gastro' },
  { name: 'Domperidone', strengths: ['10 mg'], form: 'Tablet', category: 'Gastro' },
  { name: 'Levocetirizine', strengths: ['5 mg'], form: 'Tablet', category: 'Antiallergic' },
  { name: 'Montelukast', strengths: ['4 mg', '10 mg'], form: 'Tablet', category: 'Respiratory' },
  { name: 'Telmisartan', strengths: ['20 mg', '40 mg'], form: 'Tablet', category: 'Cardiac' },
  { name: 'Losartan', strengths: ['25 mg', '50 mg'], form: 'Tablet', category: 'Cardiac' },
  { name: 'Glimepiride', strengths: ['1 mg', '2 mg'], form: 'Tablet', category: 'Antidiabetic' },
  { name: 'Thyroxine', strengths: ['25 mcg', '50 mcg'], form: 'Tablet', category: 'Hormone' },
  { name: 'Prednisolone', strengths: ['5 mg', '10 mg'], form: 'Tablet', category: 'Steroid' },
  { name: 'Salbutamol', strengths: ['2 mg', '4 mg'], form: 'Tablet', category: 'Respiratory' },
  { name: 'Vitamin C', strengths: ['500 mg'], form: 'Chewable Tablet', category: 'Wellness' },
  { name: 'Calcium', strengths: ['500 mg'], form: 'Tablet', category: 'Wellness' },
  { name: 'Iron', strengths: ['100 mg'], form: 'Tablet', category: 'Wellness' },
  { name: 'Zinc', strengths: ['20 mg'], form: 'Tablet', category: 'Wellness' },
  { name: 'Cough Syrup', strengths: ['100 ml'], form: 'Syrup', category: 'Respiratory' },
  { name: 'Multivitamin', strengths: ['1 capsule'], form: 'Capsule', category: 'Wellness' },
]

const BRANDS = [
  'Synthetic Labs', 'Benchmark Pharma', 'Demo Remedies', 'Pilot Health', 'Apex Synthetic',
  'Nova Life', 'Coral Pharma', 'Vertex Labs', 'Orbit Remedies', 'Meridian Health',
  'Zenith Pharma', 'Terra Life', 'BlueLeaf Labs', 'Crest Pharma', 'Delta Remedies', 'Maple Health',
]

const PACK_SIZES = [10, 15, 20, 6, 5, 30, 10, 10]
const RACKS = ['A-01', 'A-02', 'A-03', 'B-01', 'B-02', 'C-01', 'C-02', 'D-01', 'E-01', 'Z-01']
const SCHEDULES = ['otc'] as const

const pad = (value: number, width: number): string => String(value).padStart(width, '0')
const productIdFor = (index: number): string => `bench-product-${pad(index + 1, 5)}`
const lotIdFor = (index: number): string => `bench-lot-${pad(index + 1, 5)}`
const saleIdFor = (index: number): string => `bench-sale-${pad(index + 1, 6)}`
const lineIdFor = (saleIndex: number, lineNo: number): string => `bench-line-${pad(saleIndex + 1, 6)}-${pad(lineNo, 2)}`
const sllIdFor = (saleIndex: number, lineNo: number): string => `bench-sll-${pad(saleIndex + 1, 6)}-${pad(lineNo, 2)}`
const customerIdFor = (index: number): string => `bench-cust-${pad(index + 1, 4)}`

export function defaultDataDir(profile: BenchmarkProfileName): string {
  return join(process.cwd(), 'benchmark-data', profile)
}

function parseArgs(argv: string[]): GenerateFixtureOptions {
  const out: GenerateFixtureOptions = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = (): string => {
      const value = argv[++i]
      if (value === undefined) throw new Error(`Missing value for ${arg}`)
      return value
    }
    if (arg === '--profile') out.profile = next() as BenchmarkProfileName
    else if (arg === '--seed') out.seed = Number(next())
    else if (arg === '--data-dir') out.dataDir = next()
    else if (arg === '--skus') out.overrides = { ...out.overrides, skus: Number(next()) }
    else if (arg === '--lots') out.overrides = { ...out.overrides, lots: Number(next()) }
    else if (arg === '--invoices') out.overrides = { ...out.overrides, invoices: Number(next()) }
    else if (arg === '--dense-bills') out.overrides = { ...out.overrides, denseBills: Number(next()) }
    else if (arg === '--customers') out.overrides = { ...out.overrides, customers: Number(next()) }
    else if (arg === '--quiet') out.quiet = true
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: npx tsx scripts/benchmark-fixture.ts [--profile full|ci|smoke] [--seed N] [--data-dir DIR] [--skus N --lots N --invoices N --dense-bills N --customers N] [--quiet]')
      process.exit(0)
    } else throw new Error(`Unknown argument: ${arg}`)
  }
  return out
}

/** Deterministically compute the logical content hash of the generated benchmark rows (DB-agnostic). */
export function computeFixtureContentHash(db: import('../src/server/db').Db, seed: number): string {
  const hash = createHash('sha256').update(`sys10-fixture-v${FIXTURE_SCHEMA_VERSION}:seed=${seed}\n`)
  const addRows = (sql: string, format: (row: Record<string, any>) => string): void => {
    for (const row of db.prepare(sql).iterate() as Iterable<Record<string, any>>) hash.update(format(row) + '\n')
  }
  addRows(
    "SELECT sku_code, name, pack_size_base, barcode FROM products WHERE sku_code LIKE 'SYN-%' ORDER BY sku_code",
    (r) => `${r.sku_code}|${r.name}|${r.pack_size_base}|${r.barcode ?? ''}`,
  )
  addRows(
    "SELECT batch_no, mrp_paise, expiry_date, received_base_qty FROM lots WHERE batch_no LIKE 'B%-%' ORDER BY batch_no",
    (r) => `${r.batch_no}|${r.mrp_paise}|${r.expiry_date}|${r.received_base_qty}`,
  )
  addRows(
    "SELECT invoice_no, business_date, total_paise, status FROM sales WHERE invoice_no LIKE 'DEMO%' ORDER BY invoice_no",
    (r) => `${r.invoice_no}|${r.business_date}|${r.total_paise}|${r.status}`,
  )
  addRows(
    "SELECT doc_no, amount_paise FROM ledger_entries WHERE description LIKE 'Synthetic credit sale%' ORDER BY doc_no",
    (r) => `${r.doc_no}|${r.amount_paise}`,
  )
  addRows("SELECT name, customer_type, credit_limit_paise FROM customers WHERE id LIKE 'bench-cust-%' ORDER BY name", (r) => `${r.name}|${r.customer_type}|${r.credit_limit_paise}`)
  return hash.digest('hex')
}

export function generateBenchmarkFixture(options: GenerateFixtureOptions = {}): FixtureManifest {
  const profileName = options.profile ?? 'full'
  const base = BENCHMARK_PROFILES[profileName]
  if (!base) throw new Error(`Unknown profile ${profileName}. Choose full, ci or smoke.`)
  const profile = { ...base, ...(options.overrides ?? {}) }
  const seed = Number.isFinite(options.seed) ? Number(options.seed) : 20261222
  const dataDir = resolve(options.dataDir ?? defaultDataDir(profileName))
  const dbPath = join(dataDir, 'pharmacy.db')
  const manifestPath = join(dataDir, 'benchmark-fixture.json')
  if (profile.skus < 24) throw new Error('--skus must be at least 24 (hot products for 12-line bills)')
  if (profile.lots < profile.skus) throw new Error('--lots must be >= --skus')
  if (profile.denseBills > profile.invoices || profile.denseBills < 0) throw new Error('--dense-bills must be between 0 and --invoices')
  if (profile.customers < 2) throw new Error('--customers must be at least 2')

  mkdirSync(dataDir, { recursive: true })
  for (const suffix of ['', '-wal', '-shm']) rmSync(`${dbPath}${suffix}`, { force: true })
  rmSync(manifestPath, { force: true })
  const log = (message: string): void => {
    if (!options.quiet) console.log(`[sys10-fixture] ${message}`)
  }
  log(`profile=${profileName} skus=${profile.skus} lots=${profile.lots} invoices=${profile.invoices} denseBills=${profile.denseBills} customers=${profile.customers} dataDir=${dataDir}`)

  const db = openDatabase(dbPath)
  try {
    runMigrations(db)
    seedDemo(db, { dataDir, now: new Date('2026-12-22T09:00:00.000Z') })
    const store = db.prepare('SELECT id, business_date FROM stores ORDER BY created_at LIMIT 1').get() as { id: string; business_date: string }
    const storeId = store.id
    const businessDate = store.business_date
    const owner = db.prepare("SELECT id FROM users WHERE username = 'owner'").get() as { id: string }
    const ownerId = owner.id
    const seededSuppliers = db.prepare('SELECT id FROM suppliers ORDER BY code LIMIT 2').all() as Array<{ id: string }>
    const series = db.prepare('SELECT id, code, prefix, next_number FROM invoice_series WHERE store_id = ? ORDER BY is_default DESC, code LIMIT 1').get(storeId) as { id: string; code: string; prefix: string; next_number: number }
    const sellerJson = JSON.stringify(sellerSnapshot(db, storeId))
    const fixedAt = `${businessDate}T09:00:00.000Z`
    const createdAt = '2026-09-01T00:00:00.000Z'
    const days = 91
    const startDate = addDaysIso(businessDate, -(days - 1))
    const rng = makeRng(seed)

    // ── deterministic catalogue metadata (no DB reads inside the line loop) ──
    const productMeta: Array<{
      index: number; id: string; sku: string; name: string; brand: string; molecule: string; strength: string; form: string; category: string
      packSize: number; packLabel: string; baseUnit: string; mrpPaise: number; gstBp: number; costMicros: number; barcode: string; rack: string
    }> = []
    for (let i = 0; i < profile.skus; i++) {
      const molecule = MOLECULES[i % MOLECULES.length]
      const brand = BRANDS[(i * 7 + Math.floor(i / MOLECULES.length)) % BRANDS.length]
      const strength = molecule.strengths[(i + Math.floor(i / MOLECULES.length)) % molecule.strengths.length]
      const packSize = PACK_SIZES[Math.floor(i / 5) % PACK_SIZES.length]
      const mrpPaise = 2000 + ((i * 137 + 41) % 28000)
      const isSyrup = molecule.form === 'Syrup'
      const baseUnit = isSyrup ? 'bottle' : molecule.form === 'Capsule' ? 'capsule' : 'tablet'
      productMeta.push({
        index: i,
        id: productIdFor(i),
        sku: `SYN-${pad(i + 1, 5)}`,
        name: `${brand} ${molecule.name} ${strength}`,
        brand,
        molecule: molecule.name,
        strength,
        form: molecule.form,
        category: molecule.category,
        packSize,
        packLabel: `${isSyrup ? 'Bottle of' : 'Strip of'} ${packSize} ${baseUnit}${packSize === 1 ? '' : 's'}`,
        baseUnit,
        mrpPaise,
        gstBp: i % 11 === 0 ? 500 : i % 13 === 0 ? 1800 : 1200,
        costMicros: Math.round((mrpPaise * 0.62 * 10000) / Math.max(1, packSize)),
        barcode: `8909${pad(i + 1, 9)}`,
        rack: RACKS[i % RACKS.length],
      })
    }
    const hotProducts = productMeta.slice(0, 24)

    // ── deterministic lots (2 per SKU across the generated catalogue) ──
    const lotsPerProduct = Math.floor(profile.lots / profile.skus)
    const lotsByProduct: number[][] = Array.from({ length: profile.skus }, () => [])
    const lotMeta: Array<{ index: number; id: string; productIndex: number; batchNo: string; expiryDate: string; mrpPaise: number; costMicros: number; qtyPacks: number; receivedBase: number }> = []
    for (let j = 0; j < profile.lots; j++) {
      const productIndex = j % profile.skus
      const seq = Math.floor(j / profile.skus)
      const product = productMeta[productIndex]
      const hot = productIndex < 24
      const qtyPacks = hot ? 500 + (seq % 3) * 50 : rngInt(rng, 8, 90)
      let expiryDate: string
      if (j % 23 === 0) expiryDate = addDaysIso(businessDate, 10 + (j % 20))
      else if (j % 17 === 0) expiryDate = addDaysIso(businessDate, 40 + (j % 50))
      else expiryDate = addDaysIso(businessDate, rngInt(rng, 180, 1100))
      lotMeta.push({
        index: j,
        id: lotIdFor(j),
        productIndex,
        batchNo: `B${pad(productIndex + 1, 5)}-${seq + 1}`,
        expiryDate,
        mrpPaise: product.mrpPaise + (seq % 2) * 200,
        costMicros: product.costMicros,
        qtyPacks,
        receivedBase: qtyPacks * product.packSize,
      })
      lotsByProduct[productIndex].push(j)
    }

    // ── deterministic customers (B2B stockists for dense credit bills + some retail) ──
    const b2bCount = Math.max(1, Math.round(profile.customers * 0.8))
    const customerRows: Array<{ index: number; id: string; name: string; type: 'business' | 'individual'; limitPaise: number; stateCode: string }> = []
    for (let c = 0; c < profile.customers; c++) {
      const business = c < b2bCount
      customerRows.push({
        index: c,
        id: customerIdFor(c),
        name: business ? `Synthetic Stockist ${pad(c + 1, 3)}` : `Synthetic Retail Party ${pad(c + 1, 3)}`,
        type: business ? 'business' : 'individual',
        limitPaise: business ? 50_000_000 : 0,
        stateCode: '27',
      })
    }

    // ── plan invoices/lines (pure metadata first, so inserts stay simple) ──
    const denseLineCounts = new Set<number>()
    const lineCountFor: number[] = []
    for (let i = 0; i < profile.invoices; i++) {
      if (i < profile.denseBills) lineCountFor.push(12)
      else {
        const bucket = rng()
        lineCountFor.push(bucket < 0.4 ? 1 : bucket < 0.65 ? 2 : bucket < 0.8 ? 3 : bucket < 0.9 ? 4 : bucket < 0.96 ? 5 : 6)
      }
      if (i < profile.denseBills) denseLineCounts.add(i)
    }

    log('inserting catalogue / customers / lots…')
    db.exec('BEGIN IMMEDIATE')
    try {
      const insertProduct = db.prepare(
        `INSERT INTO products(id, store_id, sku_code, name, brand, generic_name, strength, dosage_form, route, release_type, manufacturer, pack_size_base, pack_label,
           base_unit_label, boxes_per_case, barcode, category, default_rack, splittable, status, composition_json, provenance_json, notes, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Oral', 'Immediate', 'Synthetic Labs Pvt Ltd', ?, ?, ?, 10, ?, ?, ?, 1, 'active', ?, ?, NULL, 1, ?, ?)`,
      )
      const insertUnit = db.prepare(
        'INSERT INTO product_units(id, product_id, code, label, factor_to_base, can_sell, can_purchase, is_default_sale, is_default_purchase, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      const insertRule = db.prepare(
        `INSERT INTO product_rules(id, store_id, product_id, effective_from, hsn, gst_rate_bp, tax_inclusive, schedule, prescription_required, classification_verified, storage_class, source, verified_at, created_by, created_at)
         VALUES (?, ?, ?, '2020-01-01', '30049099', ?, 1, ?, 0, 1, 'room', ?, '2026-01-01T00:00:00.000Z', ?, ?)`,
      )
      const insertAlias = db.prepare('INSERT INTO product_aliases(id, store_id, product_id, alias, kind, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      for (const p of productMeta) {
        insertProduct.run(
          p.id, storeId, p.sku, p.name, p.brand, p.molecule, p.strength, p.form, p.packSize, p.packLabel, p.baseUnit, p.barcode, p.category, p.rack,
          JSON.stringify([{ ingredient: p.molecule, strength: p.strength }]), JSON.stringify({ source: 'Synthetic SYS-10 benchmark fixture' }), createdAt, createdAt,
        )
        insertUnit.run(`bench-unit-${pad(p.index + 1, 5)}-base`, p.id, p.baseUnit, p.baseUnit === 'tablet' ? 'Tablet' : p.baseUnit === 'capsule' ? 'Capsule' : 'Bottle', 1, 1, 1, 0, 0, createdAt)
        insertUnit.run(`bench-unit-${pad(p.index + 1, 5)}-pack`, p.id, 'pack', p.packLabel, p.packSize, 1, 1, 1, 1, createdAt)
        if (p.index % 5 === 0) insertUnit.run(`bench-unit-${pad(p.index + 1, 5)}-box`, p.id, 'box', `Box of 10 packs`, p.packSize * 10, 1, 1, 0, 0, createdAt)
        insertRule.run(`bench-rule-${pad(p.index + 1, 5)}`, storeId, p.id, p.gstBp, SCHEDULES[0], 'Synthetic SYS-10 benchmark catalogue', ownerId, createdAt)
        if (p.index % 4 === 0) {
          insertAlias.run(`bench-alias-${pad(p.index + 1, 5)}`, storeId, p.id, `${p.molecule} ${p.strength} alt ${p.index + 1}`, 'name', createdAt)
        }
      }

      const insertCustomer = db.prepare(
        `INSERT INTO customers(id, store_id, name, phone, gstin, customer_type, state_code, address, credit_limit_paise, active, consent_reminders, notes, created_at, updated_at)
         VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, 1, 0, 'Synthetic SYS-10 benchmark party', ?, ?)`,
      )
      for (const c of customerRows) {
        insertCustomer.run(c.id, storeId, c.name, `9000${pad(c.index + 1000, 7)}`, c.type, c.stateCode, `${c.index + 1} Synthetic Stockist Lane, Pune`, c.limitPaise, createdAt, createdAt)
      }

      const insertLot = db.prepare(
        `INSERT INTO lots(id, store_id, product_id, supplier_id, purchase_id, purchase_line_id, batch_no, expiry_date, expiry_precision, mrp_paise, pack_size_base, rack, landed_cost_micros, received_base_qty, is_opening, created_by, created_at, storage_location_id)
         VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, 'day', ?, ?, ?, ?, ?, 1, ?, ?, NULL)`,
      )
      const insertMovement = db.prepare(
        `INSERT INTO stock_movements(id, store_id, lot_id, product_id, movement_group_id, type, state, qty_delta, source_type, source_id, reason, actor_user_id, business_date, created_at)
         VALUES (?, ?, ?, ?, ?, 'opening', 'saleable', ?, 'opening', ?, 'SYS-10 benchmark opening lot', ?, ?, ?)`,
      )
      for (const lot of lotMeta) {
        const product = productMeta[lot.productIndex]
        insertLot.run(lot.id, storeId, product.id, seededSuppliers[lot.index % seededSuppliers.length]?.id ?? null, lot.batchNo, lot.expiryDate, lot.mrpPaise, product.packSize, product.rack, lot.costMicros, lot.receivedBase, ownerId, createdAt)
        insertMovement.run(`bench-mov-${pad(lot.index + 1, 5)}`, storeId, lot.id, product.id, `bench-mg-${pad(lot.index + 1, 5)}`, lot.receivedBase, lot.id, ownerId, businessDate, createdAt)
      }

      log('inserting historical invoices / lines / lots / tenders / dues…')
      const insertSale = db.prepare(
        `INSERT INTO sales(id, store_id, invoice_series, invoice_number, invoice_no, status, business_date, sold_at, customer_id, customer_snapshot_json, seller_snapshot_json, shift_id, prescription_id,
           gross_paise, discount_paise, taxable_paise, cgst_paise, sgst_paise, igst_paise, roundoff_paise, total_paise, cogs_paise, notes, created_by, created_at, idempotency_key, source_draft_id, customer_request_id)
         VALUES (?, ?, ?, ?, ?, 'posted', ?, ?, ?, ?, ?, NULL, NULL, ?, 0, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, NULL, NULL, NULL)`,
      )
      const insertLine = db.prepare(
        `INSERT INTO sale_lines(id, sale_id, line_no, product_id, product_snapshot_json, unit_code, qty_units, qty_base, unit_mrp_paise, unit_price_paise,
           gross_paise, discount_paise, offer_discount_paise, taxable_paise, tax_rate_bp, tax_inclusive, cgst_paise, sgst_paise, igst_paise, line_total_paise, cogs_paise,
           hsn, schedule, prescription_line_id, substitution_id, substituted_for_product_id, created_at)
         VALUES (?, ?, ?, ?, ?, 'pack', ?, ?, ?, ?, ?, 0, 0, ?, ?, 1, ?, ?, 0, ?, ?, '30049099', 'otc', NULL, NULL, NULL, ?)`,
      )
      const insertSll = db.prepare(
        `INSERT INTO sale_line_lots(id, sale_line_id, sale_id, lot_id, product_id, qty_base, unit_cost_micros, cogs_paise, mrp_snapshot_paise, expiry_snapshot, batch_snapshot, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      const insertTender = db.prepare(
        `INSERT INTO tenders(id, sale_id, mode, amount_paise, tendered_paise, change_paise, reference, status, provider_status, manually_confirmed_by, confirmed_at, created_at)
         VALUES (?, ?, ?, ?, ?, 0, NULL, ?, NULL, ?, ?, ?)`,
      )
      const insertLedger = db.prepare(
        `INSERT INTO ledger_entries(id, store_id, party_type, party_id, entry_type, doc_type, doc_id, doc_no, doc_date, amount_paise, description, created_by, created_at)
         VALUES (?, ?, 'customer', ?, 'sale', 'sale', ?, ?, ?, ?, ?, ?, ?)`,
      )

      const baseInvoiceNumber = Number(series.next_number)
      let saleLines = 0
      let tenders = 0
      let creditInvoices = 0
      let ledgerEntries = 0
      let denseBillLines = 0
      const todayInvoices: number[] = []
      const lineCounts = lineCountFor
      for (let i = 0; i < profile.invoices; i++) {
        const dense = i < profile.denseBills
        const lineCount = lineCounts[i]
        const invoiceNumber = baseInvoiceNumber + i
        const invoiceNo = `${series.prefix}${pad(invoiceNumber, 4)}`
        const dayIndex = i === profile.invoices - 1 ? days - 1 : (i * 37 + 11) % days
        const date = addDaysIso(startDate, dayIndex)
        if (dayIndex === days - 1) todayInvoices.push(i)
        const soldAt = `${date}T${pad(9 + (i % 10), 2)}:${pad((i * 7) % 60, 2)}:${pad((i * 13) % 60, 2)}.000Z`
        const createdAtIso = `${date}T${pad(9 + (i % 10), 2)}:${pad((i * 7) % 60, 2)}:${pad((i * 13) % 60, 2)}.000Z`

        // Dense B2B bills are 12-line credit sales to stockist parties. Other invoices mix cash/UPI/credit.
        const cashBucket = rng()
        const paymentMode: 'credit' | 'cash' | 'upi' = dense ? 'credit' : cashBucket < 0.68 ? 'cash' : cashBucket < 0.86 ? 'upi' : 'credit'
        const customer = paymentMode === 'credit' ? customerRows[(i * 13 + 5) % customerRows.length] : null
        const customerSnapshot = customer
          ? JSON.stringify({ id: customer.id, name: customer.name, phone: `9000${pad(customer.index + 1000, 7)}`, gstin: null, customerType: customer.type, stateCode: customer.stateCode, address: `${customer.index + 1} Synthetic Stockist Lane, Pune` })
          : '{}'
        const saleId = saleIdFor(i)
        type PlannedLine = { lineNo: number; productIndex: number; lotIndex: number; qtyUnits: number; qtyBase: number; mrpPaise: number; grossPaise: number; taxablePaise: number; cgstPaise: number; sgstPaise: number; cogsPaise: number; gstBp: number }
        const planned: PlannedLine[] = []
        if (dense) {
          const used = new Set<number>()
          let candidate = (i * 31 + 17) % Math.min(profile.skus, 1500)
          for (let lineNo = 1; lineNo <= lineCount; lineNo++) {
            while (used.has(candidate)) candidate = (candidate + 1) % Math.min(profile.skus, 1500)
            used.add(candidate)
            const product = productMeta[candidate]
            const lotIndex = lotsByProduct[candidate][(i + lineNo) % lotsByProduct[candidate].length]
            const lot = lotMeta[lotIndex]
            const qtyUnits = 1 + ((i + lineNo) % 3)
            const qtyBase = qtyUnits * product.packSize
            const grossPaise = qtyUnits * lot.mrpPaise
            const taxablePaise = Math.round((grossPaise * 10000) / (10000 + product.gstBp))
            const tax = grossPaise - taxablePaise
            const cgstPaise = Math.floor(tax / 2)
            planned.push({ lineNo, productIndex: candidate, lotIndex, qtyUnits, qtyBase, mrpPaise: lot.mrpPaise, grossPaise, taxablePaise, cgstPaise, sgstPaise: tax - cgstPaise, cogsPaise: Math.round((lot.costMicros * qtyBase) / 1_000_000), gstBp: product.gstBp })
          }
        } else {
          for (let lineNo = 1; lineNo <= lineCount; lineNo++) {
            const productIndex = rngInt(rng, 0, profile.skus - 1)
            const product = productMeta[productIndex]
            const lotIndex = lotsByProduct[productIndex][rngInt(rng, 0, lotsByProduct[productIndex].length - 1)]
            const lot = lotMeta[lotIndex]
            const qtyUnits = rngInt(rng, 1, 4)
            const qtyBase = qtyUnits * product.packSize
            const grossPaise = qtyUnits * lot.mrpPaise
            const taxablePaise = Math.round((grossPaise * 10000) / (10000 + product.gstBp))
            const tax = grossPaise - taxablePaise
            const cgstPaise = Math.floor(tax / 2)
            planned.push({ lineNo, productIndex, lotIndex, qtyUnits, qtyBase, mrpPaise: lot.mrpPaise, grossPaise, taxablePaise, cgstPaise, sgstPaise: tax - cgstPaise, cogsPaise: Math.round((lot.costMicros * qtyBase) / 1_000_000), gstBp: product.gstBp })
          }
        }
        let gross = 0
        let taxable = 0
        let cgst = 0
        let sgst = 0
        let cogs = 0
        for (const line of planned) {
          gross += line.grossPaise
          taxable += line.taxablePaise
          cgst += line.cgstPaise
          sgst += line.sgstPaise
          cogs += line.cogsPaise
        }
        const total = gross

        insertSale.run(
          saleId, storeId, series.code, invoiceNumber, invoiceNo, date, soldAt, customer?.id ?? null, customerSnapshot, sellerJson,
          gross, taxable, cgst, sgst, total, cogs, dense ? 'Synthetic SYS-10 dense 12-line B2B credit bill' : 'Synthetic SYS-10 historical invoice', ownerId, createdAtIso,
        )
        for (const line of planned) {
          const product = productMeta[line.productIndex]
          const lot = lotMeta[line.lotIndex]
          const snapshot = JSON.stringify({
            id: product.id, skuCode: product.sku, name: product.name, brand: product.brand, genericName: product.molecule, strength: product.strength,
            dosageForm: product.form, packLabel: product.packLabel, baseUnitLabel: product.baseUnit, packSizeBase: product.packSize, barcode: product.barcode,
            category: product.category, schedule: 'otc', hsn: '30049099', gstRateBp: line.gstBp, mrpPaise: line.mrpPaise,
          })
          const lineId = lineIdFor(i, line.lineNo)
          insertLine.run(
            lineId, saleId, line.lineNo, product.id, snapshot, line.qtyUnits, line.qtyBase, line.mrpPaise, line.mrpPaise,
            line.grossPaise, line.taxablePaise, line.gstBp, line.cgstPaise, line.sgstPaise, line.grossPaise, line.cogsPaise, createdAtIso,
          )
          insertSll.run(sllIdFor(i, line.lineNo), lineId, saleId, lot.id, product.id, line.qtyBase, lot.costMicros, line.cogsPaise, lot.mrpPaise, lot.expiryDate, lot.batchNo, createdAtIso)
          saleLines += 1
          if (dense) denseBillLines += 1
        }
        insertTender.run(
          `bench-tender-${pad(i + 1, 6)}`, saleId, paymentMode, total, total, 'confirmed', paymentMode === 'credit' ? null : ownerId, paymentMode === 'credit' ? null : createdAtIso, createdAtIso,
        )
        tenders += 1
        if (paymentMode === 'credit' && customer) {
          creditInvoices += 1
          insertLedger.run(`bench-ledger-${pad(i + 1, 6)}`, storeId, customer.id, saleId, invoiceNo, date, total, `Synthetic credit sale ${invoiceNo}`, ownerId, createdAtIso)
          ledgerEntries += 1
        }
      }
      db.prepare('UPDATE invoice_series SET next_number = ? WHERE id = ?').run(baseInvoiceNumber + profile.invoices, series.id)
      db.exec('COMMIT')

      // ── manifest + content hash (queries after commit; deterministic logical rows only) ──
      log('computing content hash / manifest…')
      const contentHash = computeFixtureContentHash(db, seed)
      const dbSizeBytes = statSync(dbPath).size
      const productsTotal = Number((db.prepare('SELECT COUNT(*) AS c FROM products').get() as { c: number }).c)
      const lotsTotal = Number((db.prepare('SELECT COUNT(*) AS c FROM lots').get() as { c: number }).c)
      const salesTotal = Number((db.prepare('SELECT COUNT(*) AS c FROM sales').get() as { c: number }).c)
      const saleLinesTotal = Number((db.prepare('SELECT COUNT(*) AS c FROM sale_lines').get() as { c: number }).c)
      const ledgerEntriesTotal = Number((db.prepare('SELECT COUNT(*) AS c FROM ledger_entries').get() as { c: number }).c)
      const manifest: FixtureManifest = {
        schemaVersion: FIXTURE_SCHEMA_VERSION,
        generator: 'scripts/benchmark-fixture.ts',
        profile: profileName,
        description: profile.description,
        seed,
        generatedAt: new Date().toISOString(),
        dataDir,
        dbPath,
        dbSizeBytes,
        businessDate,
        dateRange: { from: startDate, to: businessDate, days },
        counts: {
          skus: profile.skus,
          lots: profile.lots,
          invoices: profile.invoices,
          denseBills: profile.denseBills,
          denseBillLines,
          otherInvoices: profile.invoices - profile.denseBills,
          saleLines,
          saleLineLots: saleLines,
          tenders,
          customersAdded: customerRows.length,
          b2bCustomers: b2bCount,
          creditInvoices,
          ledgerDueEntries: ledgerEntries,
          productsTotal,
          lotsTotal,
          salesTotal,
          saleLinesTotal,
          ledgerEntriesTotal,
        },
        contentHash,
        storeId,
        ownerUserId: ownerId,
        hotProducts: hotProducts.map((p) => {
          const lotIndex = lotsByProduct[p.index][0]
          return { id: p.id, skuCode: p.sku, name: p.name, packSizeBase: p.packSize, mrpPaise: lotMeta[lotIndex].mrpPaise, lotId: lotMeta[lotIndex].id }
        }),
        searchTerms: buildSearchTerms(productMeta, profile.skus),
        keyboardQueries: buildKeyboardQueries(productMeta, profile.skus),
        notes: [
          'Synthetic performance fixture generated by scripts/benchmark-fixture.ts; no real patient, party or product data.',
          'Historical sales rows are an internally consistent read model (header = sum of lines; tax split within rounding) but do not consume current lot quantities; use API write scenarios for real stock/ledger mutation.',
          'Dense B2B bills = 12-line credit sales to synthetic stockist customers with customer ledger dues; remaining invoices mix cash/UPI/credit with 1–6 lines.',
          'Same seed + profile produces the same logical rows/contentHash; store/user UUIDs from seedDemo are random and excluded from the content hash.',
        ],
      }
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
      log(`done: db=${(dbSizeBytes / 1024 / 1024).toFixed(1)} MB, sales=${salesTotal}, lines=${saleLinesTotal}, contentHash=${contentHash.slice(0, 16)}…, manifest=${manifestPath}`)
      return manifest
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        /* ignore rollback error */
      }
      throw error
    }
  } finally {
    db.close()
  }
}

function buildSearchTerms(products: Array<{ sku: string; molecule: string; barcode: string }>, skus: number): string[] {
  const terms = new Set<string>()
  for (const molecule of ['Paracetamol', 'Amoxicillin', 'Azithromycin', 'Omeprazole', 'Cetirizine', 'Metformin']) terms.add(molecule)
  terms.add('Synthetic')
  if (products[0]) { terms.add(products[0].sku); terms.add(products[0].barcode) }
  if (products[Math.min(skus - 1, 11)]) terms.add(products[Math.min(skus - 1, 11)].sku)
  if (products[Math.min(skus - 1, 1233)]) terms.add(products[Math.min(skus - 1, 1233)].barcode)
  if (products[Math.min(skus - 1, 499)]) terms.add(products[Math.min(skus - 1, 499)].sku)
  return [...terms]
}

function buildKeyboardQueries(products: Array<{ sku: string; molecule: string }>, skus: number): string[] {
  const queries = ['Synthetic', products[0]?.molecule ?? 'Paracetamol', products[1]?.molecule ?? 'Amoxicillin']
  if (products[Math.min(skus - 1, 11)]) queries.push(products[Math.min(skus - 1, 11)].sku)
  if (products[Math.min(skus - 1, 24)]) queries.push(products[Math.min(skus - 1, 24)].sku)
  return [...new Set(queries)]
}

/** Read a manifest written by the generator. */
export function readFixtureManifest(dataDir: string): FixtureManifest {
  const path = join(resolve(dataDir), 'benchmark-fixture.json')
  if (!existsSync(path)) throw new Error(`Fixture manifest not found at ${path}; run scripts/benchmark-fixture.ts first`)
  return JSON.parse(readFileSync(path, 'utf8')) as FixtureManifest
}

function main(): void {
  try {
    const args = parseArgs(process.argv.slice(2))
    const manifest = generateBenchmarkFixture(args)
    if (args.quiet) process.stdout.write(JSON.stringify({ profile: manifest.profile, counts: manifest.counts, contentHash: manifest.contentHash, dataDir: manifest.dataDir }) + '\n')
  } catch (error) {
    console.error(`[sys10-fixture] ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : ''
if (import.meta.url === invokedPath) main()
