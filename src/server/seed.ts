import type { Db } from './db'
import { newId, toJson } from './db'
import { hashPassword } from './auth'
import { createFirstRun } from './services/platform'
import { writeAudit } from './audit'
import { addDays, fiscalYearFor } from '../shared/dates'

export const DEMO_CREDENTIALS = {
  owner: { username: 'owner', password: 'Owner#2026' },
  pharmacist: { username: 'pharmacist', password: 'Pharmacist#2026' },
  cashier: { username: 'cashier', password: 'Cashier#2026' },
  stock_clerk: { username: 'stockclerk', password: 'Stock#2026' },
  accountant: { username: 'accountant', password: 'Accountant#2026' },
} as const

interface DemoProduct {
  sku: string
  name: string
  strength: string
  form: string
  packLabel: string
  baseUnit: string
  packSize: number
  boxes?: number
  barcode?: string
  hsn: string
  gstBp: number
  schedule: 'otc' | 'h' | 'h1' | 'x' | 'ndps' | 'unverified'
  rxRequired: boolean
  verified: boolean
  category: string
  rack: string
  lots: Array<{ batch: string; expiry: string; qty: number; mrpPaise: number; costMicros: number; rack?: string }>
}

const DEMO_PRODUCTS: DemoProduct[] = [
  {
    sku: 'DEMO-PARA-500', name: 'Demo Para 500', strength: '500 mg', form: 'Tablet', packLabel: 'Strip of 10 tablets', baseUnit: 'tablet', packSize: 10,
    barcode: '8900000000011', hsn: '30049099', gstBp: 1200, schedule: 'otc', rxRequired: false, verified: true, category: 'Analgesic', rack: 'A-01',
    lots: [
      { batch: 'DP500-A', expiry: '2027-02-28', qty: 120, mrpPaise: 3000, costMicros: 1_800_000, rack: 'A-01' },
      { batch: 'DP500-B', expiry: '2027-06-30', qty: 100, mrpPaise: 3200, costMicros: 1_900_000, rack: 'A-02' },
    ],
  },
  {
    sku: 'DEMO-PARA-650', name: 'Demo Para 650', strength: '650 mg', form: 'Tablet', packLabel: 'Strip of 10 tablets', baseUnit: 'tablet', packSize: 10,
    barcode: '8900000000028', hsn: '30049099', gstBp: 1200, schedule: 'otc', rxRequired: false, verified: true, category: 'Analgesic', rack: 'A-03',
    lots: [{ batch: 'DP650-A', expiry: '2027-05-31', qty: 80, mrpPaise: 3600, costMicros: 2_100_000, rack: 'A-03' }],
  },
  {
    sku: 'DEMO-AZITH-250', name: 'Demo Azith 250', strength: '250 mg', form: 'Tablet', packLabel: 'Strip of 6 tablets', baseUnit: 'tablet', packSize: 6,
    barcode: '8900000000035', hsn: '30042020', gstBp: 1200, schedule: 'h', rxRequired: true, verified: true, category: 'Antibiotic', rack: 'B-01',
    lots: [{ batch: 'AZ250-A', expiry: '2027-03-31', qty: 60, mrpPaise: 9000, costMicros: 5_500_000, rack: 'B-01' }],
  },
  {
    sku: 'DEMO-AZITH-500', name: 'Demo Azith 500', strength: '500 mg', form: 'Tablet', packLabel: 'Strip of 5 tablets', baseUnit: 'tablet', packSize: 5,
    barcode: '8900000000042', hsn: '30042020', gstBp: 1200, schedule: 'h', rxRequired: true, verified: true, category: 'Antibiotic', rack: 'B-02',
    lots: [{ batch: 'AZ500-A', expiry: '2027-04-30', qty: 40, mrpPaise: 12000, costMicros: 7_200_000, rack: 'B-02' }],
  },
  {
    sku: 'DEMO-COLD-H1', name: 'Demo ColdCare', strength: '5 mg / 500 mg', form: 'Tablet', packLabel: 'Strip of 10 tablets', baseUnit: 'tablet', packSize: 10,
    barcode: '8900000000059', hsn: '30049099', gstBp: 1200, schedule: 'h1', rxRequired: true, verified: true, category: 'Respiratory', rack: 'B-05',
    lots: [{ batch: 'CC-H1-A', expiry: '2027-07-31', qty: 50, mrpPaise: 6500, costMicros: 3_500_000, rack: 'B-05' }],
  },
  {
    sku: 'DEMO-CTRL-X', name: 'Demo Sedacare X', strength: '10 mg', form: 'Tablet', packLabel: 'Strip of 10 tablets', baseUnit: 'tablet', packSize: 10,
    barcode: '8900000000066', hsn: '30049099', gstBp: 1200, schedule: 'x', rxRequired: true, verified: true, category: 'Controlled (demo)', rack: 'C-LOCK',
    lots: [{ batch: 'SX-01', expiry: '2028-01-31', qty: 20, mrpPaise: 5000, costMicros: 2_500_000, rack: 'C-LOCK' }],
  },
  {
    sku: 'DEMO-UNVERIFIED', name: 'Demo Unverified Formula', strength: '250 mg', form: 'Tablet', packLabel: 'Strip of 10 tablets', baseUnit: 'tablet', packSize: 10,
    hsn: '30049099', gstBp: 1200, schedule: 'unverified', rxRequired: true, verified: false, category: 'Unclassified', rack: 'C-02',
    lots: [{ batch: 'UV-01', expiry: '2027-09-30', qty: 30, mrpPaise: 4500, costMicros: 2_200_000, rack: 'C-02' }],
  },
  {
    sku: 'DEMO-VITC-500', name: 'Demo Vitamin C', strength: '500 mg', form: 'Chewable Tablet', packLabel: 'Strip of 10 tablets', baseUnit: 'tablet', packSize: 10,
    barcode: '8900000000080', hsn: '30045090', gstBp: 1200, schedule: 'otc', rxRequired: false, verified: true, category: 'Wellness', rack: 'D-01',
    lots: [{ batch: 'VC-A', expiry: '2027-10-31', qty: 150, mrpPaise: 4200, costMicros: 2_100_000, rack: 'D-01' }],
  },
  {
    sku: 'DEMO-SYRUP-100', name: 'Demo Cough Syrup', strength: '100 ml', form: 'Syrup', packLabel: 'Bottle of 100 ml', baseUnit: 'bottle', packSize: 1,
    boxes: 12, barcode: '8900000000097', hsn: '30049099', gstBp: 1200, schedule: 'otc', rxRequired: false, verified: true, category: 'Respiratory', rack: 'D-03',
    lots: [{ batch: 'SY-A', expiry: '2027-08-31', qty: 24, mrpPaise: 11000, costMicros: 6_500_000, rack: 'D-03' }],
  },
  {
    sku: 'DEMO-EXPIRING-30', name: 'Demo Short Expiry 30', strength: '20 mg', form: 'Tablet', packLabel: 'Strip of 10 tablets', baseUnit: 'tablet', packSize: 10,
    hsn: '30049099', gstBp: 1200, schedule: 'otc', rxRequired: false, verified: true, category: 'Demo expiry', rack: 'E-01',
    lots: [{ batch: 'EXP-30', expiry: addDays('2026-12-22', 30), qty: 25, mrpPaise: 2500, costMicros: 1_500_000, rack: 'E-01' }],
  },
]

export function seedDemo(db: Db, options: { dataDir: string; now?: Date } = { dataDir: '' }): { storeId: string } {
  const now = options.now ?? new Date()
  // The demo uses a fixed declared business date so expiry buckets are meaningful. Every seeded
  // accounting document (opening stock AND the synthetic open shift) must use this declared store
  // business date, never the UTC date of the seeding clock — seeding after UTC midnight (e.g. 00:30
  // IST, when UTC is still the previous day or has rolled over) must not put the shift opening in a
  // different accounting period from the store. FIN-06 B5.
  const businessDate = '2026-12-22'
  const fy = fiscalYearFor(businessDate)
  const setup = createFirstRun(
    db,
    {
      store: {
        name: 'Demo Chemist & Wellness',
        legalName: 'Demo Chemist & Wellness (Synthetic Fixture)',
        address: '12 Synthetic Market Road',
        city: 'Pune',
        state: 'Maharashtra',
        stateCode: '27',
        pincode: '411001',
        phone: '020-0000-0000',
        email: 'demo@example.invalid',
        gstin: '27ABCDE1234F1Z5',
        gstMode: 'regular',
        drugLicenceNo: 'MH-DEMO-2026-001',
        drugLicenceExpiry: '2028-03-31',
        fiscalYearStart: fy.start,
        fiscalYearEnd: fy.end,
        businessDate,
        receiptPrinter: 'Demo thermal 80mm',
        receiptWidth: '80mm',
      },
      owner: { ...DEMO_CREDENTIALS.owner, displayName: 'Demo Owner' },
      invoicePrefix: 'DEMO',
      invoiceSeriesCode: 'MAIN',
    },
    now,
  )
  const storeId = setup.store.id
  const ownerId = setup.owner.id

  function addUser(username: string, displayName: string, password: string, role: string): string {
    const id = newId()
    const ts = now.toISOString()
    db.prepare('INSERT INTO users(id, username, display_name, password_hash, active, must_change_password, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 0, ?, ?)').run(id, username, displayName, hashPassword(password), ts, ts)
    db.prepare('INSERT INTO user_stores(user_id, store_id, created_at) VALUES (?, ?, ?)').run(id, storeId, ts)
    db.prepare('INSERT INTO user_roles(user_id, store_id, role) VALUES (?, ?, ?)').run(id, storeId, role)
    return id
  }
  addUser(DEMO_CREDENTIALS.pharmacist.username, 'Demo Pharmacist', DEMO_CREDENTIALS.pharmacist.password, 'pharmacist')
  const cashierId = addUser(DEMO_CREDENTIALS.cashier.username, 'Demo Cashier', DEMO_CREDENTIALS.cashier.password, 'cashier')
  const stockId = addUser(DEMO_CREDENTIALS.stock_clerk.username, 'Demo Stock Clerk', DEMO_CREDENTIALS.stock_clerk.password, 'stock_clerk')
  addUser(DEMO_CREDENTIALS.accountant.username, 'Demo Accountant', DEMO_CREDENTIALS.accountant.password, 'accountant')

  // Synthetic suppliers.
  const suppliers = [
    { code: 'SUP-01', name: 'Demo Distributors', gstin: '27AAACD1234E1Z5', phone: '9000000010', lead: 2, returnDays: 45, verified: 1, terms: 30 },
    { code: 'SUP-02', name: 'Sample Pharma Agencies', gstin: '27AAACS5678F1Z2', phone: '9000000011', lead: 4, returnDays: 60, verified: 1, terms: 15 },
    { code: 'SUP-03', name: 'Unverified Terms Trader', gstin: '27AAACU9012G1Z9', phone: '9000000012', lead: 3, returnDays: 30, verified: 0, terms: 0 },
  ]
  for (const s of suppliers) {
    db.prepare(
      `INSERT INTO suppliers(id, store_id, code, name, gstin, contact_person, phone, state, state_code, payment_terms_days, credit_limit_paise, lead_time_days, return_window_days, return_terms_verified, active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'Maharashtra', '27', ?, ?, ?, ?, ?, 1, ?, ?)`,
    ).run(newId(), storeId, s.code, s.name, s.gstin, 'Demo Contact', s.phone, s.terms, 50000000, s.lead, s.returnDays, s.verified, now.toISOString(), now.toISOString())
  }
  const supplier1 = (db.prepare('SELECT id FROM suppliers WHERE store_id = ? AND code = ?').get(storeId, 'SUP-01') as { id: string }).id

  // Synthetic customer.
  db.prepare(
    `INSERT INTO customers(id, store_id, name, phone, gstin, customer_type, customer_category, state_code, address, credit_limit_paise, active, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'individual', 'retail', '27', ?, ?, 1, ?, ?)`,
  ).run(newId(), storeId, 'Demo Customer', '9000000101', null, '14 Synthetic Lane, Pune', 500000, now.toISOString(), now.toISOString())
  db.prepare(
    `INSERT INTO customers(id, store_id, name, phone, gstin, customer_type, customer_category, state_code, address, credit_limit_paise, active, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'business', 'institution', '27', ?, ?, 1, ?, ?)`,
  ).run(newId(), storeId, 'Demo Clinic (Synthetic)', '9000000102', '27AAACD1234E1Z5', 'Plot 5, Synthetic Plaza, Pune', 1000000, now.toISOString(), now.toISOString())

  const ts = now.toISOString()
  for (const p of DEMO_PRODUCTS) {
    const productId = newId()
    db.prepare(
      `INSERT INTO products(id, store_id, sku_code, name, brand, generic_name, strength, dosage_form, route, release_type, manufacturer, pack_size_base, pack_label, base_unit_label, boxes_per_case, barcode, category, default_rack, splittable, composition_json, provenance_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Oral', 'Immediate', 'Demo Labs Pvt Ltd (synthetic)', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      productId, storeId, p.sku, p.name, p.name.split(' ').slice(0, 2).join(' '), `Demo ingredient (${p.strength})`, p.strength, p.form,
      p.packSize, p.packLabel, p.baseUnit, p.boxes ?? null, p.barcode ?? null, p.category, p.rack, p.packSize > 1 ? 1 : 0,
      toJson([{ ingredient: 'Synthetic active', strength: p.strength }]),
      toJson({ name: { source: 'synthetic fixture', verifiedAt: ts } }), ts, ts,
    )
    // Units: base unit + pack; boxes optionally. Non-splittable products only sell/purchase the pack. 
    const baseId = newId()
    db.prepare('INSERT INTO product_units(id, product_id, code, label, factor_to_base, can_sell, can_purchase, is_default_sale, is_default_purchase, created_at) VALUES (?, ?, ?, ?, 1, ?, ?, 0, ?, ?)').run(
      baseId, productId, p.baseUnit, p.baseUnit, p.packSize === 1 ? 1 : 0, 1, p.packSize === 1 ? 1 : 0, ts,
    )
    if (p.packSize > 1) {
      db.prepare('INSERT INTO product_units(id, product_id, code, label, factor_to_base, can_sell, can_purchase, is_default_sale, is_default_purchase, created_at) VALUES (?, ?, ?, ?, ?, 1, 1, 1, 1, ?)').run(
        newId(), productId, 'pack', p.packLabel, p.packSize, ts,
      )
    }
    if (p.boxes) {
      db.prepare('INSERT INTO product_units(id, product_id, code, label, factor_to_base, can_sell, can_purchase, is_default_sale, is_default_purchase, created_at) VALUES (?, ?, ?, ?, ?, 1, 1, 0, 0, ?)').run(
        newId(), productId, 'box', `Box of ${p.boxes}`, p.packSize * p.boxes, ts,
      )
    }
    db.prepare(
      `INSERT INTO product_rules(id, store_id, product_id, effective_from, hsn, gst_rate_bp, tax_inclusive, schedule, prescription_required, classification_verified, storage_class, source, verified_at, created_by, created_at)
       VALUES (?, ?, ?, '2020-01-01', ?, ?, 1, ?, ?, ?, 'room', 'synthetic fixture', ?, ?, ?)`,
    ).run(newId(), storeId, productId, p.hsn, p.gstBp, p.schedule, p.rxRequired ? 1 : 0, p.verified ? 1 : 0, ts, ownerId, ts)
    db.prepare('INSERT INTO stock_policies(product_id, store_id, min_stock_base, target_stock_base, safety_stock_base, default_supplier_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      productId, storeId, Math.max(10, p.packSize * 2), Math.max(40, p.packSize * 4), Math.max(5, p.packSize), supplier1, ts,
    )
    let firstSupplier = supplier1
    for (const lot of p.lots) {
      const lotId = newId()
      db.prepare(
        `INSERT INTO lots(id, store_id, product_id, supplier_id, batch_no, expiry_date, expiry_precision, mrp_paise, pack_size_base, rack, landed_cost_micros, received_base_qty, is_opening, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'day', ?, ?, ?, ?, ?, 1, ?, ?)`,
      ).run(lotId, storeId, productId, firstSupplier, lot.batch, lot.expiry, lot.mrpPaise, p.packSize, lot.rack ?? p.rack, lot.costMicros, lot.qty, ts, ts)
      const group = newId()
      db.prepare(
        `INSERT INTO stock_movements(id, store_id, lot_id, product_id, movement_group_id, type, state, qty_delta, source_type, source_id, reason, actor_user_id, business_date, created_at)
         VALUES (?, ?, ?, ?, ?, 'opening', 'saleable', ?, 'opening', ?, 'Synthetic opening stock', ?, ?, ?)`,
      ).run(newId(), storeId, lotId, productId, group, lot.qty, setup.store.id.slice(0, 8), setup.owner.id, businessDate, ts)
      firstSupplier = firstSupplier
    }
  }

  // A synthetic open shift for the cashier so the counter works immediately.
  db.prepare(
    `INSERT INTO shifts(id, store_id, status, opened_by, opened_at, opening_cash_paise, notes, business_date) VALUES (?, ?, 'open', ?, ?, 200000, 'Synthetic opening shift', ?)`,
  ).run(newId(), storeId, cashierId, ts, businessDate)
  writeAudit(db, {
    storeId,
    actorUserId: setup.owner.id,
    action: 'demo.seeded',
    entityType: 'store',
    entityId: storeId,
    metadata: { synthetic: true, businessDate, products: DEMO_PRODUCTS.length },
    now,
  })
  return { storeId }
}
