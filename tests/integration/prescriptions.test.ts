import { afterEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DEMO, authHeaders, login, makeHarness } from '../helpers/app'
import {
  TINY_PNG_BASE64,
  count,
  createTestProduct,
  lotByBatch,
  para80,
  productRow,
  setSetting,
  stateQty,
  userId,
  type TestProduct,
} from './sales-fixtures'

vi.setConfig({ testTimeout: 120000, hookTimeout: 120000 })

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

function harness() {
  const h = makeHarness()
  cleanups.push(h.close)
  return h
}

type Session = Awaited<ReturnType<typeof login>>

type RoleKey = 'owner' | 'pharmacist' | 'cashier' | 'stock' | 'accountant'

/**
 * Log in only the roles a test needs. Login hashes are scrypt-based; keeping
 * them minimal keeps the shared, heavily loaded test host responsive.
 */
async function sessions(h: ReturnType<typeof makeHarness>, roles: RoleKey[] = ['cashier']): Promise<Record<RoleKey, Session>> {
  const out = {} as Record<RoleKey, Session>
  for (const role of roles) {
    const creds = DEMO[role] as readonly [string, string]
    out[role] = await login(h.app, creds[0], creds[1])
  }
  return out
}

/** A synthetic loose-sellable Schedule H product (₹80 strip, ₹5/tablet, 12% inclusive). */
function hProduct(h: ReturnType<typeof makeHarness>, sku = 'TEST-RX-H', name = 'Test Rx H', strength = '250 mg'): TestProduct {
  return createTestProduct(h.db, {
    sku,
    name,
    strength,
    schedule: 'h',
    rxRequired: true,
    packSizeBase: 10,
    lots: [{ batch: `${sku}-A`, expiry: '2027-09-30', qty: 100, mrpPaise: 8000, costMicros: 500_000_000 }],
  })
}

function h1Product(h: ReturnType<typeof makeHarness>, sku = 'TEST-RX-H1'): TestProduct {
  return createTestProduct(h.db, {
    sku,
    name: 'Test H1 Drug',
    strength: '5 mg',
    schedule: 'h1',
    rxRequired: true,
    packSizeBase: 10,
    lots: [{ batch: `${sku}-A`, expiry: '2028-03-31', qty: 100, mrpPaise: 8000, costMicros: 500_000_000 }],
  })
}

function rxBody(
  lines: Array<{ productId: string; authorizedQtyBase: number; prescribedText?: string; refillsAllowed?: number; matchStatus?: string }>,
  overrides: Record<string, unknown> = {},
) {
  return {
    patient: { name: 'Synthetic Patient', age: 35, gender: 'F', phone: '9000000199', address: '1 Test Lane' },
    prescriber: { name: 'Dr Synthetic', regNo: 'REG-001', address: '2 Clinic Road' },
    rxDate: '2026-12-20',
    reference: 'RX-TEST-001',
    notes: 'Synthetic integration fixture',
    lines,
    ...overrides,
  }
}

async function captureRx(h: ReturnType<typeof makeHarness>, session: Session, body: Record<string, unknown>) {
  return request(h.app).post('/api/prescriptions').set(authHeaders(session)).send(body)
}

async function verifyRx(h: ReturnType<typeof makeHarness>, session: Session, rxId: string, body: Record<string, unknown> = {}) {
  return request(h.app).post(`/api/prescriptions/${rxId}/verify`).set(authHeaders(session)).send(body)
}

async function postSale(h: ReturnType<typeof makeHarness>, session: Session, body: Record<string, unknown>) {
  return request(h.app).post('/api/sales').set(authHeaders(session)).send(body)
}

function hSale(productId: string, qtyUnits: number, amountPaise: number, prescriptionId: string, key: string) {
  return {
    idempotencyKey: key,
    prescriptionId,
    items: [{ productId, unitCode: 'tablet', qtyUnits }],
    tenders: [{ mode: 'cash', amountPaise }],
  }
}

describe('RX-01/SYS-05 prescription capture, line review, protected attachment and access control', () => {
  it('captures a two-line prescription with an encrypted attachment, verifies as pharmacist and restricts access', async () => {
    const h = harness()
    const s = await sessions(h, ['accountant', 'cashier', 'owner', 'pharmacist', 'stock'])
    const hRx = hProduct(h)
    const azith = productRow(h.db, 'DEMO-AZITH-250')

    const body = rxBody(
      [
        { productId: hRx.productId, authorizedQtyBase: 10, prescribedText: 'Test Rx H 1 tablet' },
        { productId: azith.id, authorizedQtyBase: 12, prescribedText: 'Azith 250 — 2 strips' },
      ],
      { attachment: { base64: TINY_PNG_BASE64, mime: 'image/png', filename: 'rx-test.png' } },
    )
    const created = await captureRx(h, s.cashier, body)
    expect(created.status).toBe(200)
    const rxId = created.body.id
    expect(created.body).toMatchObject({
      status: 'captured',
      patient_name: 'Synthetic Patient',
      patient_age: 35,
      patient_gender: 'F',
      patient_phone: '9000000199',
      patient_address: '1 Test Lane',
      prescriber_name: 'Dr Synthetic',
      prescriber_reg_no: 'REG-001',
      prescriber_address: '2 Clinic Road',
      rx_date: '2026-12-20',
      reference: 'RX-TEST-001',
      notes: 'Synthetic integration fixture',
      verified_by: null,
      verified_at: null,
      access: 'full',
      created_by: userId(h.db, 'cashier'),
    })
    expect(created.body.attachment_id).toBeTruthy()
    expect(created.body.lines).toHaveLength(2)
    expect(created.body.lines[0]).toMatchObject({
      product_id: hRx.productId,
      authorized_qty_base: 10,
      fulfilled_qty_base: 0,
      refills_allowed: 0,
      refills_used: 0,
      match_status: 'matched',
      verified_by: null,
      verified_at: null,
      total_authorized_qty_base: 10,
      remaining_qty_base: 10,
    })
    expect(created.body.lines[0].product).toMatchObject({ name: 'Test Rx H', strength: '250 mg' })
    expect(created.body.lines[1]).toMatchObject({ product_id: azith.id, authorized_qty_base: 12, remaining_qty_base: 12, match_status: 'matched' })
    expect(created.body.lines[1].product).toMatchObject({ name: 'Demo Azith 250', strength: '250 mg' })
    expect(created.body.attachment).toMatchObject({
      mime: 'image/png',
      filename: 'rx-test.png',
      retentionUntil: '2029-12-20', // default 36 months from rxDate
      sizeBytes: Buffer.from(TINY_PNG_BASE64, 'base64').length,
    })
    expect(created.body.attachment.sha256).toMatch(/^[0-9a-f]{64}$/)
    // The attachment metadata never embeds the base64 payload in the prescription record.
    expect(JSON.stringify(created.body)).not.toContain(TINY_PNG_BASE64)

    // Attachment is encrypted at rest on disk (ciphertext differs from the plaintext PNG, and is not plaintext).
    const attachmentRow = h.db.prepare('SELECT * FROM attachments WHERE id = ?').get(created.body.attachment_id) as Record<string, any>
    expect(attachmentRow).toMatchObject({
      store_id: (h.db.prepare('SELECT id FROM stores LIMIT 1').get() as { id: string }).id,
      kind: 'prescription',
      ref_type: 'prescription',
      ref_id: rxId,
      original_name: 'rx-test.png',
      mime: 'image/png',
      retention_until: '2029-12-20',
      uploaded_by: userId(h.db, 'cashier'),
    })
    expect(attachmentRow.storage_path.startsWith('attachments/')).toBe(true)
    const abs = join(h.dir, attachmentRow.storage_path)
    expect(existsSync(abs)).toBe(true)
    const ciphertext = readFileSync(abs)
    expect(ciphertext.equals(Buffer.from(TINY_PNG_BASE64, 'base64'))).toBe(false)
    expect(ciphertext.includes(Buffer.from('PNG'))).toBe(false)

    // The capture audit event records no patient/prescriber PII or attachment contents.
    const createdAudit = h.db.prepare("SELECT * FROM audit_events WHERE action = 'prescription.created'").get() as Record<string, any>
    expect(createdAudit.entity_id).toBe(rxId)
    expect(JSON.stringify(createdAudit)).not.toContain('Synthetic Patient')
    expect(JSON.stringify(createdAudit)).not.toContain(TINY_PNG_BASE64)

    // Validation: required fields, date, lines, duplicate products, unknown product and attachment rules.
    const badBodies = [
      [{ ...body, reference: '' }, 400],
      [{ ...body, patient: { ...body.patient, name: '' } }, 400],
      [{ ...body, prescriber: { ...body.prescriber, name: '' } }, 400],
      [{ ...body, rxDate: '2026-02-31' }, 400],
      [{ ...body, lines: [] }, 400],
      [{ ...body, lines: [body.lines[0], body.lines[0]] }, 400],
      [{ ...body, lines: [{ productId: 'no-such-product', authorizedQtyBase: 5 }] }, 404],
      [{ ...body, attachment: { base64: TINY_PNG_BASE64, mime: 'text/plain', filename: 'x.txt' } }, 400],
      [{ ...body, attachment: { base64: '!!!not-base64!!!', mime: 'image/png' } }, 400],
      [{ ...body, lines: [{ productId: hRx.productId, authorizedQtyBase: 0 }] }, 400],
    ] as Array<[Record<string, unknown>, number]>
    for (const [payload, status] of badBodies) {
      const res = await captureRx(h, s.cashier, payload)
      expect(res.status, `expected ${status} for ${JSON.stringify(payload).slice(0, 80)}`).toBe(status)
    }
    expect(count(h.db, 'SELECT COUNT(*) FROM prescriptions')).toBe(1)
    expect(count(h.db, 'SELECT COUNT(*) FROM prescription_lines')).toBe(2)
    expect(count(h.db, 'SELECT COUNT(*) FROM attachments')).toBe(1)

    // Cashier sees a status-only view: no patient/prescriber PII or reference; no attachment payload.
    const cashierDetail = await request(h.app).get(`/api/prescriptions/${rxId}`).set(authHeaders(s.cashier))
    expect(cashierDetail.status).toBe(200)
    expect(cashierDetail.body.access).toBe('status')
    expect(cashierDetail.body.status).toBe('captured')
    expect(cashierDetail.body.patient_name).toBeUndefined()
    expect(cashierDetail.body.prescriber_name).toBeUndefined()
    expect(cashierDetail.body.reference).toBeUndefined()
    expect(cashierDetail.body.patient_phone).toBeUndefined()
    expect(cashierDetail.body.attachment).toBeUndefined()
    expect(cashierDetail.body.attachment_id).toBeUndefined()
    expect(cashierDetail.body.lines[0]).toMatchObject({ product_id: hRx.productId, remaining_qty_base: 10, match_status: 'matched', verified: false })
    expect(JSON.stringify(cashierDetail.body)).not.toContain('Synthetic Patient')
    const cashierList = await request(h.app).get('/api/prescriptions').set(authHeaders(s.cashier))
    expect(cashierList.status).toBe(200)
    expect(cashierList.body.total).toBe(1)
    expect(cashierList.body.items[0].access).toBe('status')
    expect(cashierList.body.items[0].patient_name).toBeUndefined()
    // Stock clerk and accountant have no Rx read permission at all; anonymous is 401.
    expect((await request(h.app).get(`/api/prescriptions/${rxId}`).set(authHeaders(s.stock))).status).toBe(403)
    expect((await request(h.app).get('/api/prescriptions').set(authHeaders(s.accountant))).status).toBe(403)
    expect((await request(h.app).get(`/api/prescriptions/${rxId}`)).status).toBe(401)

    // Pharmacist gets the full clinical record (still without base64 bytes).
    const pharmacistDetail = await request(h.app).get(`/api/prescriptions/${rxId}`).set(authHeaders(s.pharmacist))
    expect(pharmacistDetail.status).toBe(200)
    expect(pharmacistDetail.body.access).toBe('full')
    expect(pharmacistDetail.body.patient_name).toBe('Synthetic Patient')
    expect(pharmacistDetail.body.prescriber_name).toBe('Dr Synthetic')
    expect(pharmacistDetail.body.reference).toBe('RX-TEST-001')
    expect(pharmacistDetail.body.attachment.id).toBe(created.body.attachment_id)
    expect(JSON.stringify(pharmacistDetail.body)).not.toContain(TINY_PNG_BASE64)

    // Attachment access: cashier/stock/accountant denied before decryption; pharmacist/owner allowed and audited.
    for (const session of [s.cashier, s.stock, s.accountant]) {
      const denied = await request(h.app).get(`/api/prescriptions/${rxId}/attachment`).set(authHeaders(session))
      expect(denied.status).toBe(403)
      expect(denied.body.error.code).toBe('FORBIDDEN')
    }
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'attachment.read'")).toBe(0)
    const att = await request(h.app).get(`/api/prescriptions/${rxId}/attachment`).set(authHeaders(s.pharmacist))
    expect(att.status).toBe(200)
    expect(att.body.base64).toBe(TINY_PNG_BASE64)
    expect(att.body.attachment).toMatchObject({ mime: 'image/png', filename: 'rx-test.png', retentionUntil: '2029-12-20' })
    expect(att.body.prescriptionId).toBe(rxId)
    const reads1 = h.db.prepare("SELECT * FROM audit_events WHERE action = 'attachment.read' ORDER BY rowid").all() as Array<Record<string, any>>
    expect(reads1).toHaveLength(1)
    expect(reads1[0]).toMatchObject({ actor_user_id: userId(h.db, 'pharmacist'), entity_type: 'attachment', entity_id: created.body.attachment_id })
    expect((await request(h.app).get(`/api/prescriptions/${rxId}/attachment`).set(authHeaders(s.owner))).status).toBe(200)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'attachment.read'")).toBe(2)
    // A prescription without an attachment returns 404 for the attachment route.
    const plain = await captureRx(h, s.cashier, rxBody([{ productId: hRx.productId, authorizedQtyBase: 2 }], { reference: 'RX-NO-ATT' }))
    expect(plain.status).toBe(200)
    expect((await request(h.app).get(`/api/prescriptions/${plain.body.id}/attachment`).set(authHeaders(s.pharmacist))).status).toBe(404)

    // Verification: only rx.verify holders (pharmacist/owner); cashier and stock clerk are refused.
    for (const session of [s.cashier, s.stock, s.accountant]) {
      const denied = await verifyRx(h, session, rxId)
      expect(denied.status).toBe(403)
    }
    const verified = await verifyRx(h, s.pharmacist, rxId)
    expect(verified.status).toBe(200)
    expect(verified.body).toMatchObject({ status: 'verified', verified_by: userId(h.db, 'pharmacist'), access: 'full' })
    expect(verified.body.verified_at).toBe('2026-12-22T09:00:00.000Z')
    expect(verified.body.lines.every((l: { verified_by: string; verified_at: string; match_status: string }) => l.verified_by === userId(h.db, 'pharmacist') && l.verified_at === '2026-12-22T09:00:00.000Z' && l.match_status === 'matched')).toBe(true)
    expect(verified.body.lines.map((l: { remaining_qty_base: number }) => l.remaining_qty_base)).toEqual([10, 12])
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'prescription.verified' AND entity_id = ?", rxId)).toBe(1)
    // Re-verifying an already verified prescription is a harmless no-op (stays verified, no double consumption).
    const reverified = await verifyRx(h, s.pharmacist, rxId)
    expect(reverified.status).toBe(200)
    expect(reverified.body.status).toBe('verified')
    expect(reverified.body.lines[0].verified_at).toBe('2026-12-22T09:00:00.000Z')
    expect((await verifyRx(h, s.pharmacist, 'not-a-prescription')).status).toBe(404)
    expect((await verifyRx(h, s.pharmacist, rxId, { lineIds: ['not-a-line'] })).status).toBe(400)

    // Retention configuration: rx.retentionMonths override changes the stored retention metadata.
    setSetting(h.db, 'rx.retentionMonths', 60)
    const withRetention = await captureRx(
      h,
      s.cashier,
      rxBody([{ productId: hRx.productId, authorizedQtyBase: 3 }], {
        reference: 'RX-RETENTION-60',
        attachment: { base64: TINY_PNG_BASE64, mime: 'image/png', filename: 'rx-60.png' },
      }),
    )
    expect(withRetention.status).toBe(200)
    expect(withRetention.body.attachment.retentionUntil).toBe('2031-12-20')
  })

  it('holds mismatched prescription lines for review and only verifies selected matched lines', async () => {
    const h = harness()
    const s = await sessions(h, ['cashier', 'pharmacist'])
    const azith250 = productRow(h.db, 'DEMO-AZITH-250')
    const azith500 = productRow(h.db, 'DEMO-AZITH-500')

    const captured = await captureRx(
      h,
      s.cashier,
      rxBody(
        [
          { productId: azith250.id, authorizedQtyBase: 6, prescribedText: 'Azith 250 — 1 strip' },
          { productId: azith500.id, authorizedQtyBase: 5, prescribedText: 'Azith 250 (strength mismatch — review)', matchStatus: 'mismatch' },
        ],
        { reference: 'RX-MISMATCH-001' },
      ),
    )
    expect(captured.status).toBe(200)
    const rxId = captured.body.id

    // Verifying every line hits the mismatch and leaves the prescription captured.
    const all = await verifyRx(h, s.pharmacist, rxId)
    expect(all.status).toBe(409)
    expect(all.body.error.code).toBe('RX_LINE_MISMATCH')
    expect(all.body.error.details.lines).toEqual([expect.objectContaining({ productId: azith500.id, matchStatus: 'mismatch' })])
    expect((await request(h.app).get(`/api/prescriptions/${rxId}`).set(authHeaders(s.pharmacist))).body.status).toBe('captured')

    // Verify only the matched line; the mismatch line stays unverified and blocks its own product.
    const selected = await verifyRx(h, s.pharmacist, rxId, { lineIds: [captured.body.lines[0].id] })
    expect(selected.status).toBe(200)
    expect(selected.body.status).toBe('verified')
    expect(selected.body.lines[0].verified_at).toBeTruthy()
    expect(selected.body.lines[1].verified_at).toBeNull()
    expect(selected.body.lines[1].match_status).toBe('mismatch')
    expect(selected.body.verified_by).toBe(userId(h.db, 'pharmacist'))

    // Selling the verified line's product works: 1 pack = 6 base units, authorised exactly 6.
    const sale250 = await postSale(h, s.cashier, {
      idempotencyKey: 'rx-mismatch-sale-250',
      prescriptionId: rxId,
      items: [{ productId: azith250.id, unitCode: 'pack', qtyUnits: 1 }],
      tenders: [{ mode: 'cash', amountPaise: 9000 }],
    })
    expect(sale250.status).toBe(200)
    expect(sale250.body.lines[0]).toMatchObject({ qty_base: 6, schedule: 'h', prescription_line_id: captured.body.lines[0].id })
    // One fully fulfilled line, one untouched: prescription is partially fulfilled.
    const afterSale = await request(h.app).get(`/api/prescriptions/${rxId}`).set(authHeaders(s.pharmacist))
    expect(afterSale.body.status).toBe('partially_fulfilled')
    expect(afterSale.body.lines[0]).toMatchObject({ fulfilled_qty_base: 6, remaining_qty_base: 0 })
    expect(afterSale.body.lines[1]).toMatchObject({ fulfilled_qty_base: 0, remaining_qty_base: 5 })

    // The mismatched, unverified line blocks its product at commit (even with the Rx linked).
    const sale500 = await postSale(h, s.cashier, {
      idempotencyKey: 'rx-mismatch-sale-500',
      prescriptionId: rxId,
      items: [{ productId: azith500.id, unitCode: 'pack', qtyUnits: 1 }],
      tenders: [{ mode: 'cash', amountPaise: 12000 }],
    })
    expect(sale500.status).toBe(409)
    expect(sale500.body.error.code).toBe('RX_VERIFICATION_REQUIRED')
    expect(sale500.body.error.details).toMatchObject({ productId: azith500.id, prescriptionId: rxId })
    expect(stateQty(h.db, lotByBatch(h.db, 'AZ500-A').id, 'saleable')).toBe(40)

    // Trying to verify the mismatched line alone is also rejected.
    const onlyMismatch = await verifyRx(h, s.pharmacist, rxId, { lineIds: [captured.body.lines[1].id] })
    expect(onlyMismatch.status).toBe(409)
    expect(onlyMismatch.body.error.code).toBe('RX_LINE_MISMATCH')
    // Verify body with an unknown line id is a validation error.
    expect((await verifyRx(h, s.pharmacist, rxId, { lineIds: ['nope'] })).status).toBe(400)
  })
})

describe('RX-02/RX-04 dispensing gate at commit and unsupported controlled products', () => {
  it('blocks Rx-required, unverified, x/ndps and unverified-classification products at commit, even when the UI is bypassed', async () => {
    const h = harness()
    const s = await sessions(h, ['cashier', 'pharmacist'])
    const hRx = hProduct(h)
    const para = para80(h.db)
    const xProduct = productRow(h.db, 'DEMO-CTRL-X')
    const unverifiedProduct = productRow(h.db, 'DEMO-UNVERIFIED')
    const ndps = createTestProduct(h.db, {
      sku: 'TEST-NDPS',
      name: 'Test NDPS',
      schedule: 'ndps',
      rxRequired: true,
      packSizeBase: 10,
      lots: [{ batch: 'NDPS-A', expiry: '2028-01-31', qty: 10, mrpPaise: 8000, costMicros: 500_000_000 }],
    })
    const notVerified = createTestProduct(h.db, {
      sku: 'TEST-NOT-VERIFIED',
      name: 'Test Not Verified',
      schedule: 'otc',
      rxRequired: false,
      classificationVerified: false,
      packSizeBase: 10,
      lots: [{ batch: 'NV-A', expiry: '2028-01-31', qty: 10, mrpPaise: 8000, costMicros: 500_000_000 }],
    })
    const noRule = createTestProduct(h.db, {
      sku: 'TEST-NO-RULE',
      name: 'Test No Rule',
      packSizeBase: 10,
      lots: [{ batch: 'NR-A', expiry: '2028-01-31', qty: 10, mrpPaise: 8000, costMicros: 500_000_000 }],
    })
    h.db.prepare('DELETE FROM product_rules WHERE product_id = ?').run(noRule.productId)

    const hStockBefore = stateQty(h.db, hRx.lotIds[0], 'saleable')
    // (1) Rx-required H product with no prescription → RX_REQUIRED, nothing written.
    const noRx = await postSale(h, s.cashier, { idempotencyKey: 'gate-no-rx', items: [{ productId: hRx.productId, unitCode: 'tablet', qtyUnits: 1 }], tenders: [{ mode: 'cash', amountPaise: 800 }] })
    expect(noRx.status).toBe(409)
    expect(noRx.body.error.code).toBe('RX_REQUIRED')
    expect(noRx.body.error.details.items).toEqual([expect.objectContaining({ productId: hRx.productId, schedule: 'h' })])

    // (2) A captured but unverified prescription still blocks.
    const rx1 = await captureRx(h, s.cashier, rxBody([{ productId: hRx.productId, authorizedQtyBase: 10 }], { reference: 'RX-GATE-1' }))
    expect(rx1.status).toBe(200)
    const unverified = await postSale(h, s.cashier, hSale(hRx.productId, 1, 800, rx1.body.id, 'gate-unverified'))
    expect(unverified.status).toBe(409)
    expect(unverified.body.error.code).toBe('RX_VERIFICATION_REQUIRED')
    expect(unverified.body.error.details).toMatchObject({ prescriptionId: rx1.body.id, status: 'captured' })

    // (3) A verified prescription for a different product does not authorize this product.
    const otherRx = await captureRx(h, s.cashier, rxBody([{ productId: productRow(h.db, 'DEMO-AZITH-500').id, authorizedQtyBase: 5 }], { reference: 'RX-GATE-OTHER' }))
    expect(otherRx.status).toBe(200)
    expect((await verifyRx(h, s.pharmacist, otherRx.body.id)).status).toBe(200)
    const mismatch = await postSale(h, s.cashier, hSale(hRx.productId, 1, 800, otherRx.body.id, 'gate-mismatch'))
    expect(mismatch.status).toBe(409)
    expect(mismatch.body.error.code).toBe('RX_LINE_MISMATCH')
    expect(mismatch.body.error.details).toMatchObject({ prescriptionId: otherRx.body.id, productId: hRx.productId })

    // (4) Verify the H prescription; it is now usable (checked later), but x / ndps are always blocked.
    const rx1Lines = (await request(h.app).get(`/api/prescriptions/${rx1.body.id}`).set(authHeaders(s.pharmacist))).body.lines
    expect((await verifyRx(h, s.pharmacist, rx1.body.id)).status).toBe(200)

    // Schedule X: blocked before any Rx gate, even with a verified prescription for it.
    const xRx = await captureRx(h, s.cashier, rxBody([{ productId: xProduct.id, authorizedQtyBase: 10 }], { reference: 'RX-X-1' }))
    expect(xRx.status).toBe(200)
    expect((await verifyRx(h, s.pharmacist, xRx.body.id)).status).toBe(200)
    for (const prescriptionId of [undefined, xRx.body.id]) {
      const blocked = await postSale(h, s.cashier, {
        idempotencyKey: `gate-x-${prescriptionId ?? 'none'}`,
        ...(prescriptionId ? { prescriptionId } : {}),
        items: [{ productId: xProduct.id, unitCode: 'pack', qtyUnits: 1 }],
        tenders: [{ mode: 'cash', amountPaise: 5000 }],
      })
      expect(blocked.status).toBe(409)
      expect(blocked.body.error.code).toBe('PRODUCT_BLOCKED')
      expect(blocked.body.error.details).toMatchObject({ productId: xProduct.id, schedule: 'x', reason: 'SCHEDULE_X_UNSUPPORTED' })
    }
    // The X prescription remains unfulfilled because the sale never committed.
    const xAfter = await request(h.app).get(`/api/prescriptions/${xRx.body.id}`).set(authHeaders(s.pharmacist))
    expect(xAfter.body.lines[0].fulfilled_qty_base).toBe(0)

    // NDPS: unsupported controlled category blocked at commit.
    const ndpsSale = await postSale(h, s.cashier, { idempotencyKey: 'gate-ndps', items: [{ productId: ndps.productId, unitCode: 'tablet', qtyUnits: 1 }], tenders: [{ mode: 'cash', amountPaise: 800 }] })
    expect(ndpsSale.status).toBe(409)
    expect(ndpsSale.body.error.code).toBe('PRODUCT_BLOCKED')
    expect(ndpsSale.body.error.details).toMatchObject({ schedule: 'ndps', reason: 'NDPS_UNSUPPORTED' })

    // Unverified classification (seeded DEMO-UNVERIFIED) and unverified flag are blocked with or without Rx.
    for (const [payload, key] of [
      [{ items: [{ productId: unverifiedProduct.id, unitCode: 'pack', qtyUnits: 1 }], tenders: [{ mode: 'cash', amountPaise: 4500 }] }, 'gate-unverified-class'],
      [{ items: [{ productId: notVerified.productId, unitCode: 'tablet', qtyUnits: 1 }], tenders: [{ mode: 'cash', amountPaise: 800 }] }, 'gate-not-verified-flag'],
      [{ items: [{ productId: noRule.productId, unitCode: 'tablet', qtyUnits: 1 }], tenders: [{ mode: 'cash', amountPaise: 800 }] }, 'gate-no-rule'],
    ] as Array<[Record<string, unknown>, string]>) {
      const blocked = await postSale(h, s.cashier, { idempotencyKey: key, ...payload })
      expect(blocked.status).toBe(409)
      expect(blocked.body.error.code).toBe('CLASSIFICATION_UNVERIFIED')
    }

    // Nothing was posted by any blocked attempt: sales 0, H stock untouched, no H1 rows, Rx untouched.
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(0)
    expect(count(h.db, 'SELECT COUNT(*) FROM stock_movements WHERE type = ?', 'sale')).toBe(0)
    expect(stateQty(h.db, hRx.lotIds[0], 'saleable')).toBe(hStockBefore)
    expect(count(h.db, 'SELECT COUNT(*) FROM h1_register')).toBe(0)
    const rx1After = await request(h.app).get(`/api/prescriptions/${rx1.body.id}`).set(authHeaders(s.pharmacist))
    expect(rx1After.body.status).toBe('verified')
    expect(rx1After.body.lines[0].fulfilled_qty_base).toBe(0)

    // (5) OTC line on a sale carrying a verified prescription is allowed and does NOT consume the Rx line.
    const otcWithRx = await postSale(h, s.cashier, {
      idempotencyKey: 'gate-otc-linked',
      prescriptionId: rx1.body.id,
      items: [{ productId: para.productId, unitCode: 'tablet', qtyUnits: 1 }],
      tenders: [{ mode: 'cash', amountPaise: 800 }],
    })
    expect(otcWithRx.status).toBe(200)
    expect(otcWithRx.body.sale.prescription_id).toBe(rx1.body.id)
    expect(otcWithRx.body.lines[0]).toMatchObject({ schedule: 'otc', prescription_line_id: null })
    const rx1Otc = await request(h.app).get(`/api/prescriptions/${rx1.body.id}`).set(authHeaders(s.pharmacist))
    expect(rx1Otc.body.lines[0].fulfilled_qty_base).toBe(0)
    expect(rx1Otc.body.status).toBe('verified')
    expect(rx1Otc.body.lines[0].id).toBe(rx1Lines[0].id)

    // The verified H prescription is usable: sell 1 loose with Rx → consumes exactly 1 base unit.
    const hSaleOk = await postSale(h, s.cashier, hSale(hRx.productId, 1, 800, rx1.body.id, 'gate-h-ok'))
    expect(hSaleOk.status).toBe(200)
    expect(hSaleOk.body.lines[0]).toMatchObject({ schedule: 'h', prescription_line_id: rx1Lines[0].id })
    const rx1Used = await request(h.app).get(`/api/prescriptions/${rx1.body.id}`).set(authHeaders(s.pharmacist))
    expect(rx1Used.body.lines[0]).toMatchObject({ fulfilled_qty_base: 1, remaining_qty_base: 9 })
    expect(rx1Used.body.status).toBe('partially_fulfilled')
  })
})

describe('RX-04 partial fulfilment across visits and refill rules', () => {
  it('dispenses 6 then 4, rejects an extra unit without consuming allowance, and enforces the cumulative refill allowance', async () => {
    const h = harness()
    const s = await sessions(h, ['cashier', 'pharmacist'])
    const hRx = hProduct(h, 'TEST-RX-PARTIAL', 'Test Rx Partial')
    const lot = hRx.lotIds[0]
    const initialStock = stateQty(h.db, lot, 'saleable')

    const rx = await captureRx(h, s.cashier, rxBody([{ productId: hRx.productId, authorizedQtyBase: 10, refillsAllowed: 0 }], { reference: 'RX-PARTIAL-1' }))
    expect(rx.status).toBe(200)
    expect((await verifyRx(h, s.pharmacist, rx.body.id)).status).toBe(200)
    const rxLineId = rx.body.lines[0].id

    // Visit 1: 6 loose. 6 × ₹8 = ₹48; 12% inclusive → taxable 4286, CGST 257, SGST 257.
    const first = await postSale(h, s.cashier, hSale(hRx.productId, 6, 4800, rx.body.id, 'partial-6'))
    expect(first.status).toBe(200)
    expect(first.body.lines[0]).toMatchObject({ qty_base: 6, prescription_line_id: rxLineId, schedule: 'h', gross_paise: 4800, taxable_paise: 4286, cgst_paise: 257, sgst_paise: 257, line_total_paise: 4800 })
    let detail = await request(h.app).get(`/api/prescriptions/${rx.body.id}`).set(authHeaders(s.pharmacist))
    expect(detail.body.status).toBe('partially_fulfilled')
    expect(detail.body.lines[0]).toMatchObject({ authorized_qty_base: 10, fulfilled_qty_base: 6, remaining_qty_base: 4, refills_allowed: 0, refills_used: 0 })
    expect(stateQty(h.db, lot, 'saleable')).toBe(initialStock - 6)

    // Visit 2: the remaining 4 loose. 4 × ₹8 = ₹32; taxable 2857, CGST 172, SGST 171.
    const second = await postSale(h, s.cashier, hSale(hRx.productId, 4, 3200, rx.body.id, 'partial-4'))
    expect(second.status).toBe(200)
    expect(second.body.lines[0]).toMatchObject({ qty_base: 4, prescription_line_id: rxLineId, gross_paise: 3200, taxable_paise: 2857, cgst_paise: 172, sgst_paise: 171, line_total_paise: 3200 })
    detail = await request(h.app).get(`/api/prescriptions/${rx.body.id}`).set(authHeaders(s.pharmacist))
    expect(detail.body.status).toBe('fulfilled')
    expect(detail.body.lines[0]).toMatchObject({ fulfilled_qty_base: 10, remaining_qty_base: 0 })
    expect(stateQty(h.db, lot, 'saleable')).toBe(initialStock - 10)

    // Visit 3: an extra unit is rejected, consumes no allowance, restores no stock.
    const extra = await postSale(h, s.cashier, hSale(hRx.productId, 1, 800, rx.body.id, 'partial-extra'))
    expect(extra.status).toBe(409)
    expect(extra.body.error.code).toBe('RX_QUANTITY_EXCEEDED')
    expect(extra.body.error.details).toMatchObject({ prescriptionId: rx.body.id, productId: hRx.productId, prescriptionLineId: rxLineId, remainingQtyBase: 0, requestedQtyBase: 1 })
    detail = await request(h.app).get(`/api/prescriptions/${rx.body.id}`).set(authHeaders(s.pharmacist))
    expect(detail.body.status).toBe('fulfilled')
    expect(detail.body.lines[0].fulfilled_qty_base).toBe(10)
    expect(stateQty(h.db, lot, 'saleable')).toBe(initialStock - 10)
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(2)

    // A failed over-quantity attempt must not consume allowance: fresh Rx of 10; try 11 (fails), then 6 + 4 succeed.
    const rx2 = await captureRx(h, s.cashier, rxBody([{ productId: hRx.productId, authorizedQtyBase: 10 }], { reference: 'RX-PARTIAL-2' }))
    expect((await verifyRx(h, s.pharmacist, rx2.body.id)).status).toBe(200)
    const tooMany = await postSale(h, s.cashier, hSale(hRx.productId, 11, 8800, rx2.body.id, 'partial-11'))
    expect(tooMany.status).toBe(409)
    expect(tooMany.body.error.code).toBe('RX_QUANTITY_EXCEEDED')
    expect(tooMany.body.error.details).toMatchObject({ remainingQtyBase: 10, requestedQtyBase: 11 })
    let rx2After = await request(h.app).get(`/api/prescriptions/${rx2.body.id}`).set(authHeaders(s.pharmacist))
    expect(rx2After.body.status).toBe('verified')
    expect(rx2After.body.lines[0].fulfilled_qty_base).toBe(0)
    expect((await postSale(h, s.cashier, hSale(hRx.productId, 6, 4800, rx2.body.id, 'partial2-6'))).status).toBe(200)
    expect((await postSale(h, s.cashier, hSale(hRx.productId, 5, 4000, rx2.body.id, 'partial2-5'))).status).toBe(409)
    expect((await postSale(h, s.cashier, hSale(hRx.productId, 4, 3200, rx2.body.id, 'partial2-4'))).status).toBe(200)
    rx2After = await request(h.app).get(`/api/prescriptions/${rx2.body.id}`).set(authHeaders(s.pharmacist))
    expect(rx2After.body.status).toBe('fulfilled')
    expect(rx2After.body.lines[0]).toMatchObject({ fulfilled_qty_base: 10, remaining_qty_base: 0 })

    // Refills: authorized 5 per fill with 1 refill → cumulative maximum 10 across visits.
    const rx3 = await captureRx(h, s.cashier, rxBody([{ productId: hRx.productId, authorizedQtyBase: 5, refillsAllowed: 1 }], { reference: 'RX-REFILL-1' }))
    expect((await verifyRx(h, s.pharmacist, rx3.body.id)).status).toBe(200)
    const r3a = await postSale(h, s.cashier, hSale(hRx.productId, 5, 4000, rx3.body.id, 'refill-5a'))
    expect(r3a.status).toBe(200)
    let rx3After = await request(h.app).get(`/api/prescriptions/${rx3.body.id}`).set(authHeaders(s.pharmacist))
    expect(rx3After.body.status).toBe('partially_fulfilled')
    expect(rx3After.body.lines[0]).toMatchObject({ authorized_qty_base: 5, refills_allowed: 1, total_authorized_qty_base: 10, fulfilled_qty_base: 5, remaining_qty_base: 5, refills_used: 0 })
    // A 6-unit request (more than a single fill but within the cumulative allowance) is allowed by the cumulative model.
    const r3b = await postSale(h, s.cashier, hSale(hRx.productId, 3, 2400, rx3.body.id, 'refill-3'))
    expect(r3b.status).toBe(200)
    rx3After = await request(h.app).get(`/api/prescriptions/${rx3.body.id}`).set(authHeaders(s.pharmacist))
    expect(rx3After.body.status).toBe('partially_fulfilled')
    expect(rx3After.body.lines[0]).toMatchObject({ fulfilled_qty_base: 8, remaining_qty_base: 2, refills_used: 1 })
    const r3c = await postSale(h, s.cashier, hSale(hRx.productId, 3, 2400, rx3.body.id, 'refill-3b'))
    expect(r3c.status).toBe(409)
    expect(r3c.body.error.details).toMatchObject({ remainingQtyBase: 2, requestedQtyBase: 3 })
    const r3d = await postSale(h, s.cashier, hSale(hRx.productId, 2, 1600, rx3.body.id, 'refill-2'))
    expect(r3d.status).toBe(200)
    rx3After = await request(h.app).get(`/api/prescriptions/${rx3.body.id}`).set(authHeaders(s.pharmacist))
    expect(rx3After.body.status).toBe('fulfilled')
    expect(rx3After.body.lines[0]).toMatchObject({ fulfilled_qty_base: 10, remaining_qty_base: 0, refills_used: 1 })
    // A fresh refill beyond the cumulative allowance is rejected.
    const r3e = await postSale(h, s.cashier, hSale(hRx.productId, 1, 800, rx3.body.id, 'refill-extra'))
    expect(r3e.status).toBe(409)
    expect(r3e.body.error.code).toBe('RX_QUANTITY_EXCEEDED')
    expect(rx3After.body.lines[0].refills_used).toBe(1)
  })
})

describe('RX-03 Schedule H1 register and authorized export', () => {
  it('inserts exactly one H1 row per H1 sale line, rolls back on failure, exports CSV/JSON and excludes voided sales', async () => {
    const h = harness()
    const s = await sessions(h, ['accountant', 'cashier', 'owner', 'pharmacist', 'stock'])
    const h1 = h1Product(h)
    const hRx = hProduct(h)
    const para = para80(h.db)
    const storeId = (h.db.prepare('SELECT id FROM stores LIMIT 1').get() as { id: string }).id

    // Capture + verify an H1 prescription (patient name/address contain CSV-special characters).
    const h1Rx = await captureRx(
      h,
      s.cashier,
      rxBody([{ productId: h1.productId, authorizedQtyBase: 5, prescribedText: 'Test H1 Drug 1 tablet' }], {
        reference: 'RX-H1-001',
        rxDate: '2026-12-21',
        patient: { name: 'Patient, "Quoted" One', age: 40, gender: 'M', phone: '9000000222', address: '12, H1 Lane' },
        prescriber: { name: 'Dr H1', regNo: 'REG-H1-1', address: '9 Clinic Street' },
      }),
    )
    expect(h1Rx.status).toBe(200)
    expect((await verifyRx(h, s.pharmacist, h1Rx.body.id)).status).toBe(200)
    const h1LineId = h1Rx.body.lines[0].id

    // Sale 1: H1 2 loose, cash ₹16 → invoice DEMO0001; one H1 register row.
    const sale1Body = { idempotencyKey: 'h1-sale-1', prescriptionId: h1Rx.body.id, items: [{ productId: h1.productId, unitCode: 'tablet', qtyUnits: 2 }], tenders: [{ mode: 'cash', amountPaise: 1600 }] }
    const sale1 = await postSale(h, s.cashier, sale1Body)
    expect(sale1.status).toBe(200)
    expect(sale1.body.sale.invoice_no).toBe('DEMO0001')
    expect(sale1.body.lines[0]).toMatchObject({ schedule: 'h1', qty_base: 2, prescription_line_id: h1LineId, gross_paise: 1600, taxable_paise: 1429, cgst_paise: 86, sgst_paise: 85 })
    let h1Rows = h.db.prepare('SELECT * FROM h1_register ORDER BY rowid').all() as Array<Record<string, any>>
    expect(h1Rows).toHaveLength(1)
    expect(h1Rows[0]).toMatchObject({
      store_id: storeId,
      sale_id: sale1.body.sale.id,
      sale_line_id: sale1.body.lines[0].id,
      entry_date: '2026-12-22',
      patient_name: 'Patient, "Quoted" One',
      patient_address: '12, H1 Lane',
      prescriber_name: 'Dr H1',
      prescriber_address: '9 Clinic Street',
      drug_name: 'Test H1 Drug',
      strength: '5 mg',
      quantity_base: 2,
      batch_no: 'TEST-RX-H1-A',
      invoice_no: 'DEMO0001',
      prescription_ref: 'RX-H1-001',
    })
    let h1After = await request(h.app).get(`/api/prescriptions/${h1Rx.body.id}`).set(authHeaders(s.pharmacist))
    expect(h1After.body.status).toBe('partially_fulfilled')
    expect(h1After.body.lines[0]).toMatchObject({ fulfilled_qty_base: 2, remaining_qty_base: 3 })

    // Retry the same sale: same body, still exactly one H1 row, no extra stock or register entry.
    const retry = await postSale(h, s.cashier, sale1Body)
    expect(retry.status).toBe(200)
    expect(retry.body).toEqual(sale1.body)
    expect(count(h.db, 'SELECT COUNT(*) FROM h1_register')).toBe(1)
    expect(count(h.db, "SELECT COUNT(*) FROM stock_movements WHERE type = 'sale'")).toBe(1)
    expect(stateQty(h.db, h1.lotIds[0], 'saleable')).toBe(98)

    // Receipt carries the Rx/H1 notes and the prescription reference.
    const receipt = await request(h.app).get(`/api/sales/${sale1.body.sale.id}/receipt?format=json`).set(authHeaders(s.cashier))
    expect(receipt.status).toBe(200)
    expect(receipt.body.receipt.notes.h1).toContain('H1 register')
    expect(receipt.body.receipt.notes.rx).toContain('verified prescription')
    expect(receipt.body.receipt.notes.prescriptionReference).toBe('RX-H1-001')
    // Privacy boundary (reviewer note): the cashier sees the prescription *reference*
    // on sale detail/receipt (it is the invoice's prescription identifier and the
    // cashier captured it), but never patient/prescriber details, address, phone or
    // the encrypted attachment. H1 rows are not exposed through the sale endpoints.
    const cashierSaleDetail = await request(h.app).get(`/api/sales/${sale1.body.sale.id}`).set(authHeaders(s.cashier))
    expect(cashierSaleDetail.status).toBe(200)
    expect(cashierSaleDetail.body.sale.prescriptionReference).toBe('RX-H1-001')
    expect(JSON.stringify(cashierSaleDetail.body)).not.toContain('Patient, "Quoted" One')
    expect(JSON.stringify(cashierSaleDetail.body)).not.toContain('Dr H1')
    expect(JSON.stringify(cashierSaleDetail.body)).not.toContain('12, H1 Lane')
    expect(JSON.stringify(receipt.body.receipt)).not.toContain('Patient, "Quoted" One')
    expect(JSON.stringify(receipt.body.receipt)).not.toContain('Dr H1')
    expect(JSON.stringify(receipt.body.receipt)).not.toContain('H1 Lane')
    const receiptHtml = await request(h.app).get(`/api/sales/${sale1.body.sale.id}/receipt?format=a4`).set(authHeaders(s.cashier))
    expect(receiptHtml.status).toBe(200)
    expect(receiptHtml.text).toContain('Schedule H1')
    expect(receiptHtml.text).toContain('RX-H1-001')

    // Non-H1 sale (Schedule H with its own verified Rx) creates no H1 row.
    const hRx1 = await captureRx(h, s.cashier, rxBody([{ productId: hRx.productId, authorizedQtyBase: 5 }], { reference: 'RX-H-001' }))
    expect((await verifyRx(h, s.pharmacist, hRx1.body.id)).status).toBe(200)
    const hScheduleSale = await postSale(h, s.cashier, hSale(hRx.productId, 1, 800, hRx1.body.id, 'h-sale-1'))
    expect(hScheduleSale.status).toBe(200)
    expect(hScheduleSale.body.sale.invoice_no).toBe('DEMO0002')
    // OTC sale creates no H1 row either.
    const otcSale = await postSale(h, s.cashier, { idempotencyKey: 'h1-otc', items: [{ productId: para.productId, unitCode: 'tablet', qtyUnits: 1 }], tenders: [{ mode: 'cash', amountPaise: 800 }] })
    expect(otcSale.status).toBe(200)
    expect(count(h.db, 'SELECT COUNT(*) FROM h1_register')).toBe(1)

    // A failed H1 sale creates no H1 entry and consumes no Rx allowance or stock.
    // Inject a failure at the H1-register insert (after sale/lines/lots/movements/Rx updates) and retry.
    const h1Rx2 = await captureRx(h, s.cashier, rxBody([{ productId: h1.productId, authorizedQtyBase: 5 }], { reference: 'RX-H1-002', rxDate: '2026-12-21' }))
    expect((await verifyRx(h, s.pharmacist, h1Rx2.body.id)).status).toBe(200)
    const h1LotBefore = stateQty(h.db, h1.lotIds[0], 'saleable') // 98
    const failedBody = { idempotencyKey: 'h1-sale-fail', prescriptionId: h1Rx2.body.id, items: [{ productId: h1.productId, unitCode: 'tablet', qtyUnits: 1 }], tenders: [{ mode: 'cash', amountPaise: 800 }] }
    h.db.exec("CREATE TRIGGER inject_h1_failure BEFORE INSERT ON h1_register BEGIN SELECT RAISE(ABORT, 'injected h1 failure'); END;")
    const failed = await postSale(h, s.cashier, failedBody)
    expect(failed.status).toBe(500)
    expect(count(h.db, 'SELECT COUNT(*) FROM h1_register')).toBe(1)
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(3) // sale1 + hSale + otcSale
    expect(stateQty(h.db, h1.lotIds[0], 'saleable')).toBe(h1LotBefore)
    expect(count(h.db, "SELECT COUNT(*) FROM idempotency_keys WHERE key = 'h1-sale-fail'")).toBe(0)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'sale.posted'")).toBe(3)
    let rx2After = await request(h.app).get(`/api/prescriptions/${h1Rx2.body.id}`).set(authHeaders(s.pharmacist))
    expect(rx2After.body.status).toBe('verified')
    expect(rx2After.body.lines[0].fulfilled_qty_base).toBe(0)

    // Drop the fault and retry the same idempotency key: posts once, one H1 row, Rx consumed once.
    h.db.exec('DROP TRIGGER inject_h1_failure')
    const recovered = await postSale(h, s.cashier, failedBody)
    expect(recovered.status).toBe(200)
    expect(recovered.body.sale.invoice_no).toBe('DEMO0004')
    expect(count(h.db, 'SELECT COUNT(*) FROM h1_register')).toBe(2)
    rx2After = await request(h.app).get(`/api/prescriptions/${h1Rx2.body.id}`).set(authHeaders(s.pharmacist))
    expect(rx2After.body.status).toBe('partially_fulfilled')
    expect(rx2After.body.lines[0].fulfilled_qty_base).toBe(1)
    expect(stateQty(h.db, h1.lotIds[0], 'saleable')).toBe(h1LotBefore - 1)

    // Over-quantity H1 attempt also creates no H1 row.
    const over = await postSale(h, s.cashier, { ...failedBody, idempotencyKey: 'h1-sale-over', items: [{ productId: h1.productId, unitCode: 'tablet', qtyUnits: 5 }], tenders: [{ mode: 'cash', amountPaise: 4000 }] })
    expect(over.status).toBe(409)
    expect(over.body.error.code).toBe('RX_QUANTITY_EXCEEDED')
    expect(count(h.db, 'SELECT COUNT(*) FROM h1_register')).toBe(2)

    // Register reads: cashier/accountant/stock are refused; pharmacist/owner can read; export requires rx.export.
    expect((await request(h.app).get('/api/h1-register').set(authHeaders(s.cashier))).status).toBe(403)
    expect((await request(h.app).get('/api/h1-register').set(authHeaders(s.accountant))).status).toBe(403)
    expect((await request(h.app).get('/api/h1-register').set(authHeaders(s.stock))).status).toBe(403)
    expect((await request(h.app).get('/api/h1-register')).status).toBe(401)
    const readsBefore = count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'h1.register.read'")
    const json = await request(h.app).get('/api/h1-register?from=2026-12-22&to=2026-12-22').set(authHeaders(s.pharmacist))
    expect(json.status).toBe(200)
    expect(json.body).toMatchObject({ format: 'json', from: '2026-12-22', to: '2026-12-22', count: 2 })
    expect(json.body.items.map((r: { invoice_no: string }) => r.invoice_no)).toEqual(['DEMO0001', 'DEMO0004'])
    expect(json.body.items[0]).toMatchObject({
      patient_name: 'Patient, "Quoted" One',
      prescriber_name: 'Dr H1',
      drug_name: 'Test H1 Drug',
      strength: '5 mg',
      quantity_base: 2,
      invoice_no: 'DEMO0001',
      prescription_ref: 'RX-H1-001',
      sale_status: 'posted',
      entry_date: '2026-12-22',
    })
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'h1.register.read'")).toBe(readsBefore + 1)
    const outOfRange = await request(h.app).get('/api/h1-register?from=2026-12-23&to=2026-12-23').set(authHeaders(s.pharmacist))
    expect(outOfRange.body.count).toBe(0)
    expect((await request(h.app).get('/api/h1-register?from=2026-12-23&to=2026-12-22').set(authHeaders(s.pharmacist))).status).toBe(400)
    expect((await request(h.app).get('/api/h1-register?from=bad').set(authHeaders(s.pharmacist))).status).toBe(400)
    expect((await request(h.app).get('/api/h1-register?format=xml').set(authHeaders(s.pharmacist))).status).toBe(400)

    // CSV export: requires rx.export (owner/pharmacist); cashier is refused.
    expect((await request(h.app).get('/api/h1-register?format=csv').set(authHeaders(s.cashier))).status).toBe(403)
    expect((await request(h.app).get('/api/h1-register?format=csv').set(authHeaders(s.accountant))).status).toBe(403)
    const csv = await request(h.app).get('/api/h1-register?format=csv&from=2026-12-22&to=2026-12-22').set(authHeaders(s.pharmacist))
    expect(csv.status).toBe(200)
    expect(csv.headers['content-type']).toContain('text/csv')
    expect(csv.headers['content-disposition']).toContain('attachment; filename="h1-register-from-2026-12-22-to-2026-12-22.csv"')
    const csvLines = csv.text.trim().split('\r\n')
    expect(csvLines[0]).toBe('"Entry Date","Patient Name","Patient Address","Prescriber Name","Prescriber Address","Drug Name","Strength","Quantity (Base Units)","Batch No","Invoice No","Prescription Reference"')
    expect(csvLines).toHaveLength(3) // header + 2 entries
    expect(csvLines[1]).toContain('"Patient, ""Quoted"" One"')
    expect(csvLines[1]).toContain('"12, H1 Lane"')
    expect(csvLines[1]).toContain('"DEMO0001"')
    expect(csvLines[1]).toContain('"RX-H1-001"')
    expect(csvLines[2]).toContain('"DEMO0004"')
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'h1.register.export'")).toBe(1)
    expect((await request(h.app).get('/api/h1-register?format=csv').set(authHeaders(s.owner))).status).toBe(200)

    // Voided H1 sales: the append-only register row is retained for traceability, but excluded from the current export.
    const voidRes = await request(h.app).post(`/api/sales/${sale1.body.sale.id}/void`).set(authHeaders(s.owner)).send({ idempotencyKey: 'h1-void', reason: 'Billing error — corrected' })
    expect(voidRes.status).toBe(200)
    expect(voidRes.body.sale.status).toBe('voided')
    expect(count(h.db, 'SELECT COUNT(*) FROM h1_register')).toBe(2) // rows are append-only and never deleted
    const afterVoid = await request(h.app).get('/api/h1-register').set(authHeaders(s.pharmacist))
    expect(afterVoid.body.count).toBe(1)
    expect(afterVoid.body.items.map((r: { invoice_no: string }) => r.invoice_no)).toEqual(['DEMO0004'])
    expect(afterVoid.body.items[0].sale_status).toBe('posted')
    const voidAudit = h.db.prepare("SELECT * FROM audit_events WHERE action = 'sale.voided' AND entity_id = ?").get(sale1.body.sale.id) as Record<string, any>
    expect(voidAudit.reason).toBe('Billing error — corrected')
    expect(voidAudit.actor_user_id).toBe(userId(h.db, 'owner'))
    // H1 rows are append-only at the database layer.
    expect(() => h.db.prepare("UPDATE h1_register SET patient_name = 'tampered'").run()).toThrow(/append-only/)
    expect(() => h.db.prepare('DELETE FROM h1_register').run()).toThrow(/append-only/)
  })

  it('neutralizes spreadsheet formula prefixes in H1 CSV cells while keeping JSON values raw', async () => {
    const h = harness()
    const s = await sessions(h, ['cashier', 'pharmacist'])
    const h1 = h1Product(h, 'TEST-RX-H1-CSV')
    const rx = await captureRx(
      h,
      s.cashier,
      rxBody([{ productId: h1.productId, authorizedQtyBase: 5 }], {
        reference: '=RX-H1-CSV',
        rxDate: '2026-12-21',
        patient: { name: '=1+1', age: 30, gender: 'F', address: '@SUM(A1:A2)' },
        prescriber: { name: '+Dr Inject', regNo: 'REG-CSV', address: '-2, Clinic Road' },
      }),
    )
    expect(rx.status).toBe(200)
    expect((await verifyRx(h, s.pharmacist, rx.body.id)).status).toBe(200)
    const sale = await postSale(h, s.cashier, {
      idempotencyKey: 'h1-csv-injection',
      prescriptionId: rx.body.id,
      items: [{ productId: h1.productId, unitCode: 'tablet', qtyUnits: 1 }],
      tenders: [{ mode: 'cash', amountPaise: 800 }],
    })
    expect(sale.status).toBe(200)

    const csv = await request(h.app).get('/api/h1-register?format=csv&from=2026-12-22&to=2026-12-22').set(authHeaders(s.pharmacist))
    expect(csv.status).toBe(200)
    expect(csv.headers['content-type']).toContain('text/csv')
    expect(csv.text.trim().split('\r\n')).toHaveLength(2)
    // Cells with a formula trigger (= + - @) get an apostrophe prefix before quoting, so
    // Excel/Sheets render them as text instead of evaluating them.
    expect(csv.text).toContain(`"'=1+1"`)
    expect(csv.text).toContain(`"'@SUM(A1:A2)"`)
    expect(csv.text).toContain(`"'+Dr Inject"`)
    expect(csv.text).toContain(`"'-2, Clinic Road"`)
    expect(csv.text).toContain(`"'=RX-H1-CSV"`)
    // The un-neutralized formula cells must not appear anywhere in the CSV.
    expect(csv.text).not.toContain(`"=1+1"`)
    expect(csv.text).not.toContain(`"@SUM(A1:A2)"`)
    expect(csv.text).not.toContain(`"+Dr Inject"`)
    expect(csv.text).not.toContain(`"-2, Clinic Road"`)
    expect(csv.text).not.toContain(`"=RX-H1-CSV"`)
    // Real numbers/dates are not prefixed: quantity 1 and entry date 2026-12-22 stay plain.
    expect(csv.text).toContain('"1"')
    expect(csv.text).toContain('"2026-12-22"')
    // JSON export keeps the raw values, unmodified.
    const json = await request(h.app).get('/api/h1-register?from=2026-12-22&to=2026-12-22').set(authHeaders(s.pharmacist))
    expect(json.status).toBe(200)
    expect(json.body.items).toHaveLength(1)
    expect(json.body.items[0]).toMatchObject({
      patient_name: '=1+1',
      patient_address: '@SUM(A1:A2)',
      prescriber_name: '+Dr Inject',
      prescriber_address: '-2, Clinic Road',
      prescription_ref: '=RX-H1-CSV',
      quantity_base: 1,
      entry_date: '2026-12-22',
    })
  })
})
