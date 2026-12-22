import { afterEach, describe, expect, it } from 'vitest'
import request from 'supertest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEMO, authHeaders, login, makeHarness, type TestHarness } from '../helpers/app'
import { sha256Hex } from '../../src/server/db'
import { readAttachmentBytes, type AttachmentMeta } from '../../src/server/services/attachments'

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

const OCR_DIR = fileURLToPath(new URL('../fixtures/ocr/', import.meta.url))

function fixture(name: string): Record<string, any> {
  return JSON.parse(readFileSync(join(OCR_DIR, `${name}.json`), 'utf8'))
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function setup(): TestHarness {
  const h = makeHarness()
  cleanups.push(h.close)
  return h
}

function storeIdOf(h: TestHarness): string {
  return (h.db.prepare('SELECT id FROM stores LIMIT 1').get() as { id: string }).id
}

function supplierIdOf(h: TestHarness, code: string): string {
  return (h.db.prepare('SELECT id FROM suppliers WHERE store_id = ? AND code = ?').get(storeIdOf(h), code) as { id: string }).id
}

function productIdOf(h: TestHarness, sku: string): string {
  return (h.db.prepare('SELECT id FROM products WHERE store_id = ? AND sku_code = ?').get(storeIdOf(h), sku) as { id: string }).id
}

function count(h: TestHarness, sql: string, ...params: unknown[]): number {
  return Number((h.db.prepare(sql).get(...(params as never[])) as { c: number }).c)
}

function addSupplierMapping(h: TestHarness, supplierCode: string, supplierCodeOnBill: string, supplierName: string | null, sku: string, unitCode = 'pack'): void {
  const ts = new Date().toISOString()
  h.db
    .prepare(
      `INSERT INTO supplier_products(id, store_id, supplier_id, supplier_code, supplier_name, product_id, unit_code, pack_description, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(`map-${supplierCode}-${supplierCodeOnBill}-${sku}`, storeIdOf(h), supplierIdOf(h, supplierCode), supplierCodeOnBill, supplierName, productIdOf(h, sku), unitCode, null, ts, ts)
}

async function pairScanner(h: TestHarness, owner: Awaited<ReturnType<typeof login>>, name = 'Android Scanner 1') {
  const challenge = await request(h.app).post('/api/devices/pairing').set(authHeaders(owner)).send({})
  if (challenge.status !== 200) throw new Error(`pairing challenge failed: ${challenge.status} ${JSON.stringify(challenge.body)}`)
  const paired = await request(h.app).post('/api/devices/pair').send({ code: challenge.body.code, name })
  if (paired.status !== 200) throw new Error(`pair failed: ${paired.status} ${JSON.stringify(paired.body)}`)
  return { challenge: challenge.body, deviceId: paired.body.deviceId as string, token: paired.body.token as string }
}

function scanWithDevice(h: TestHarness, token: string, payload: Record<string, unknown>) {
  return request(h.app).post('/api/ocr/scans').set('Authorization', `Bearer ${token}`).send(payload)
}

describe('PUR-11 secure offline device pairing and revocation', () => {
  it('creates a short-lived hashed pairing code, exchanges it once for a device token, lists/revokes devices and rejects wrong/expired/revoked credentials', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    const stock = await login(h.app, ...DEMO.stock)
    const cashier = await login(h.app, ...DEMO.cashier)
    const storeId = storeIdOf(h)

    // Only device.manage (owner, stock clerk) may create pairing challenges.
    expect((await request(h.app).post('/api/devices/pairing').set(authHeaders(cashier)).send({})).status).toBe(403)
    expect((await request(h.app).get('/api/devices').set(authHeaders(cashier))).status).toBe(403)

    const challengeRes = await request(h.app).post('/api/devices/pairing').set(authHeaders(owner)).send({})
    expect(challengeRes.status).toBe(200)
    const challenge = challengeRes.body
    expect(challenge.code).toMatch(/^[A-Z2-9]{8}$/)
    expect(challenge.storeId).toBe(storeId)
    expect(challenge.ttlSeconds).toBe(300)
    // 5-minute TTL from the injected clock (2026-12-22T09:00Z).
    expect(challenge.expiresAt).toBe('2026-12-22T09:05:00.000Z')
    const qr = JSON.parse(challenge.qrPayload)
    expect(qr).toMatchObject({ v: 1, type: 'pharmacy-purchase-pair', code: challenge.code, storeId, storeName: 'Demo Chemist & Wellness', expiresAt: challenge.expiresAt })

    // Only the hash is stored; the plaintext code is never persisted.
    const dbChallenge = h.db.prepare('SELECT * FROM pairing_challenges WHERE id = ?').get(challenge.challengeId) as Record<string, unknown>
    expect(dbChallenge.code_hash).not.toBe(challenge.code)
    expect(JSON.stringify(dbChallenge)).not.toContain(challenge.code)
    expect((await request(h.app).get('/api/devices').set(authHeaders(owner))).body.items).toHaveLength(0)

    // Invalid / malformed codes are rejected without creating a device.
    const invalid = await request(h.app).post('/api/devices/pair').send({ code: 'ZZZZZZZZ', name: 'Scanner' })
    expect(invalid.status).toBe(400)
    expect(invalid.body.error.code).toBe('PAIRING_CODE_INVALID')
    expect(count(h, 'SELECT COUNT(*) AS c FROM devices')).toBe(0)

    // Valid code → device token shown once; token is stored only as a hash.
    const paired = await request(h.app).post('/api/devices/pair').send({ code: challenge.code, name: 'Android Scanner 1' })
    expect(paired.status).toBe(200)
    expect(paired.body).toMatchObject({ deviceId: expect.any(String), deviceName: 'Android Scanner 1', storeId })
    expect(paired.body.token).toMatch(/^phdev_/)
    const device = h.db.prepare('SELECT * FROM devices WHERE id = ?').get(paired.body.deviceId) as Record<string, unknown>
    expect(device.token_hash).toBe(sha256Hex(paired.body.token))
    expect(JSON.stringify(device)).not.toContain(paired.body.token)
    expect(device.revoked_at).toBeNull()
    const usedChallenge = h.db.prepare('SELECT * FROM pairing_challenges WHERE id = ?').get(challenge.challengeId) as Record<string, unknown>
    expect(usedChallenge.used_at).toBeTruthy()
    expect(usedChallenge.device_id).toBe(paired.body.deviceId)

    // The same code cannot be used twice.
    const reused = await request(h.app).post('/api/devices/pair').send({ code: challenge.code, name: 'Second Scanner' })
    expect(reused.status).toBe(409)
    expect(reused.body.error.code).toBe('PAIRING_CODE_USED')
    expect(count(h, 'SELECT COUNT(*) AS c FROM devices')).toBe(1)

    // Expired challenge → 410 (clock advanced six minutes).
    const challenge2 = await request(h.app).post('/api/devices/pairing').set(authHeaders(owner)).send({})
    expect(challenge2.status).toBe(200)
    h.setNow(new Date('2026-12-22T09:06:00.000Z'))
    const expired = await request(h.app).post('/api/devices/pair').send({ code: challenge2.body.code, name: 'Late Scanner' })
    expect(expired.status).toBe(410)
    expect(expired.body.error.code).toBe('PAIRING_CODE_EXPIRED')
    expect(count(h, 'SELECT COUNT(*) AS c FROM devices')).toBe(1)
    h.setNow(new Date('2026-12-22T09:00:00.000Z'))

    // Device listing shows the device but never the token/hash; revoke is idempotent.
    const devices = await request(h.app).get('/api/devices').set(authHeaders(owner))
    expect(devices.status).toBe(200)
    expect(devices.body.items).toHaveLength(1)
    expect(devices.body.items[0]).toMatchObject({ id: paired.body.deviceId, name: 'Android Scanner 1', active: true, revokedAt: null })
    expect(JSON.stringify(devices.body)).not.toContain(paired.body.token)
    expect(JSON.stringify(devices.body)).not.toContain('token_hash')

    // A valid token can read the OCR queue only through OCR endpoints; it cannot
    // use the session API to list devices or create a purchase.
    expect((await request(h.app).get('/api/devices').set('Authorization', `Bearer ${paired.body.token}`)).status).toBe(401)

    const revoked = await request(h.app).post(`/api/devices/${paired.body.deviceId}/revoke`).set(authHeaders(owner)).send({})
    expect(revoked.status).toBe(200)
    expect(revoked.body.revokedAt).toBeTruthy()
    expect(revoked.body.active).toBe(false)
    const revokeAgain = await request(h.app).post(`/api/devices/${paired.body.deviceId}/revoke`).set(authHeaders(owner)).send({})
    expect(revokeAgain.status).toBe(200)
    expect(count(h, "SELECT COUNT(*) AS c FROM audit_events WHERE action = 'device.revoked'")).toBe(1)

    const scan = fixture('synthetic-a')
    const rejected = await scanWithDevice(h, paired.body.token, scan)
    expect(rejected.status).toBe(401)
    expect(rejected.body.error.code).toBe('DEVICE_REVOKED')
    const wrongToken = await scanWithDevice(h, 'phdev_not-a-real-token', scan)
    expect(wrongToken.status).toBe(401)
    expect(wrongToken.body.error.code).toBe('INVALID_DEVICE_TOKEN')
    // No scan was stored for rejected credentials.
    expect(count(h, 'SELECT COUNT(*) AS c FROM ocr_scans')).toBe(0)
    expect(stock).toBeTruthy()
  })
})

describe('PUR-10/PUR-12 scan intake, layout reconstruction and dedupe', () => {
  it('accepts a device-token scan, validates hash/mime/schema, stores an encrypted attachment + parsed positions and dedupes by scanId', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    const { deviceId, token } = await pairScanner(h, owner)
    const scan = fixture('synthetic-a')
    const before = {
      purchases: count(h, 'SELECT COUNT(*) AS c FROM purchases'),
      lots: count(h, 'SELECT COUNT(*) AS c FROM lots'),
      movements: count(h, 'SELECT COUNT(*) AS c FROM stock_movements'),
      ledger: count(h, 'SELECT COUNT(*) AS c FROM ledger_entries'),
    }

    // Invalid payloads are rejected before storing anything.
    const badMime = await scanWithDevice(h, token, { ...clone(scan), scanId: 'ocr-bad-mime-01', mime: 'application/pdf' })
    expect(badMime.status).toBe(400)
    expect(badMime.body.error.code).toBe('UNSUPPORTED_SCAN_MIME')
    const badHash = await scanWithDevice(h, token, { ...clone(scan), scanId: 'ocr-bad-hash-01', imageSha256: '0'.repeat(64) })
    expect(badHash.status).toBe(400)
    expect(badHash.body.error.code).toBe('IMAGE_HASH_MISMATCH')
    const noPages = await scanWithDevice(h, token, { ...clone(scan), scanId: 'ocr-no-pages-01', pages: undefined })
    expect(noPages.status).toBe(400)
    const badScanId = await scanWithDevice(h, token, { ...clone(scan), scanId: 'bad id!!' })
    expect(badScanId.status).toBe(400)
    expect(badScanId.body.error.code).toBe('INVALID_SCAN_ID')
    expect(count(h, 'SELECT COUNT(*) AS c FROM ocr_scans')).toBe(0)
    expect(count(h, 'SELECT COUNT(*) AS c FROM attachments')).toBe(0)

    // Valid synthetic layout A via the device bearer token (CSRF-exempt LAN path).
    const ack = await scanWithDevice(h, token, scan)
    expect(ack.status).toBe(200)
    expect(ack.body).toMatchObject({ scanId: 'ocr-demo-a-0001', status: 'parsed', duplicate: false, layoutId: 'synthetic-a', rowCount: 2, supplierGuess: 'Demo Distributors' })
    expect(ack.body.issues).toEqual([])
    expect(ack.body.scanRecordId).toBeTruthy()
    expect(ack.body.attachmentId).toBeTruthy()

    // Stored scan: received payload, parsed fields with source positions, encrypted attachment.
    const scanRow = h.db.prepare('SELECT * FROM ocr_scans WHERE scan_id = ?').get('ocr-demo-a-0001') as Record<string, any>
    expect(scanRow).toMatchObject({ status: 'parsed', source_channel: 'lan', layout_id: 'synthetic-a', supplier_guess: 'Demo Distributors', device_id: deviceId, source_attachment_id: ack.body.attachmentId })
    const storedPayload = JSON.parse(scanRow.payload_json)
    expect(storedPayload).toMatchObject({ scanId: 'ocr-demo-a-0001', schemaVersion: 1, sourceChannel: 'lan', mime: 'image/png' })
    expect(storedPayload.pages).toHaveLength(1)
    // Privacy: raw OCR pages/text + image metadata/hash are retained, but the
    // plaintext base64 image is redacted from payload_json; the original bytes
    // exist only in the AES-256-GCM encrypted attachment.
    expect(storedPayload.imageBase64).toBe('')
    expect(scanRow.payload_json).not.toContain(scan.imageBase64)
    expect(storedPayload.imageSha256).toBe(sha256Hex(Buffer.from(scan.imageBase64, 'base64')))
    expect(storedPayload.imageSizeBytes).toBe(Buffer.from(scan.imageBase64, 'base64').length)
    const parsed = JSON.parse(scanRow.parsed_json)
    expect(parsed).toMatchObject({ layoutId: 'synthetic-a', supplierName: 'Demo Distributors', invoiceNo: 'DD/2026/0042', invoiceDate: '2026-12-22', declaredTotalPaise: 86800 })
    expect(parsed.rows).toHaveLength(2)
    expect(parsed.rows[0]).toMatchObject({
      rowNo: 1,
      productText: 'Demo Para 500',
      batchNo: 'DP500-A',
      expiryDate: '2027-02-28',
      expiryPrecision: 'month',
      qtyUnits: 10,
      freeUnits: 2,
      ptrPaise: 6000,
      mrpPaise: 8000,
      taxRateBp: 1200,
      lineTotalPaise: 67200,
    })
    // Source positions/observed text are preserved for the review UI.
    expect(parsed.rows[0].evidence.product).toMatchObject({ text: 'Demo Para 500' })
    expect(parsed.rows[0].evidence.product.bbox).toMatchObject({ x: expect.any(Number), y: expect.any(Number), w: expect.any(Number), h: expect.any(Number) })
    expect(parsed.rows[0].source.blocks.length).toBeGreaterThanOrEqual(8)
    expect(parsed.rows[0].source.blocks.find((b: { column: string }) => b.column === 'ptrPaise').text).toBe('60.00')
    expect(parsed.rows[1]).toMatchObject({ productText: 'Demo Vitamin C', qtyUnits: 5, freeUnits: 0, ptrPaise: 3500, mrpPaise: 4200, lineTotalPaise: 19600 })

    const attachment = h.db.prepare('SELECT * FROM attachments WHERE id = ?').get(ack.body.attachmentId) as unknown as AttachmentMeta & { kind: string; ref_id: string }
    expect(attachment).toMatchObject({ kind: 'invoice_scan', ref_type: 'ocr_scan', ref_id: 'ocr-demo-a-0001', mime: 'image/png' })
    const originalBytes = Buffer.from(scan.imageBase64, 'base64')
    expect(attachment.sha256).toBe(sha256Hex(originalBytes))
    expect(attachment.size_bytes).toBe(originalBytes.length)
    // Encrypted at rest: the file on disk is not the plaintext image, but decrypts to it.
    expect(readAttachmentBytes(h.dir, attachment).equals(originalBytes)).toBe(true)
    // Device last-seen is updated on intake.
    const deviceRow = h.db.prepare('SELECT last_seen_at FROM devices WHERE id = ?').get(deviceId) as { last_seen_at: string | null }
    expect(deviceRow.last_seen_at).toBe('2026-12-22T09:00:00.000Z')

    // OCR intake never creates purchase/stock/ledger rows.
    expect(count(h, 'SELECT COUNT(*) AS c FROM purchases')).toBe(before.purchases)
    expect(count(h, 'SELECT COUNT(*) AS c FROM lots')).toBe(before.lots)
    expect(count(h, 'SELECT COUNT(*) AS c FROM stock_movements')).toBe(before.movements)
    expect(count(h, 'SELECT COUNT(*) AS c FROM ledger_entries')).toBe(before.ledger)
    expect(count(h, "SELECT COUNT(*) AS c FROM audit_events WHERE action = 'ocr.scan.received'")).toBe(1)

    // Same scanId + same payload is idempotent: same scan, no duplicate rows/attachments.
    const replay = await scanWithDevice(h, token, scan)
    expect(replay.status).toBe(200)
    expect(replay.body).toMatchObject({ scanId: 'ocr-demo-a-0001', duplicate: true, status: 'parsed', scanRecordId: ack.body.scanRecordId })
    expect(count(h, 'SELECT COUNT(*) AS c FROM ocr_scans')).toBe(1)
    expect(count(h, 'SELECT COUNT(*) AS c FROM attachments')).toBe(1)

    // Same scanId with different content → 409 SCAN_ID_CONFLICT.
    const tampered = clone(scan)
    tampered.pages[0].blocks[0].text = 'TAMPERED CONTENT'
    const conflict = await scanWithDevice(h, token, tampered)
    expect(conflict.status).toBe(409)
    expect(conflict.body.error.code).toBe('SCAN_ID_CONFLICT')
    expect(count(h, 'SELECT COUNT(*) AS c FROM ocr_scans')).toBe(1)

    // Session (cookie, CSRF-exempt path) can also submit a scan. Cashier has
    // `ocr.review` (scan queue) so may submit; accountant (no ocr.review /
    // purchase.import) may not; anonymous requests are unauthenticated.
    const sessionScan = clone(scan)
    sessionScan.scanId = 'ocr-demo-a-session-02'
    const noAuth = await request(h.app).post('/api/ocr/scans').send(sessionScan)
    expect(noAuth.status).toBe(401)
    const accountant = await login(h.app, ...DEMO.accountant)
    const accountantScan = await request(h.app).post('/api/ocr/scans').set('Cookie', accountant.cookie).send(sessionScan)
    expect(accountantScan.status).toBe(403)
    const sessionNoCsrf = await request(h.app).post('/api/ocr/scans').set('Cookie', owner.cookie).send(sessionScan)
    expect(sessionNoCsrf.status).toBe(403)
    const viaSession = await request(h.app).post('/api/ocr/scans').set(authHeaders(owner)).send(sessionScan)
    expect(viaSession.status).toBe(200)
    expect(viaSession.body).toMatchObject({ scanId: 'ocr-demo-a-session-02', status: 'parsed', duplicate: false })

    // Queue listing/detail: staff with ocr.review/purchase.read can read; payload base64 isn't returned.
    const list = await request(h.app).get('/api/ocr/scans?status=parsed').set(authHeaders(owner))
    expect(list.status).toBe(200)
    expect(list.body.total).toBe(2)
    expect(list.body.items.map((i: { scanId: string }) => i.scanId).sort()).toEqual(['ocr-demo-a-0001', 'ocr-demo-a-session-02'])
    const listedSession = list.body.items.find((i: { scanId: string }) => i.scanId === 'ocr-demo-a-session-02')
    expect(listedSession.payload_json).toBeUndefined()
    expect(listedSession.parsed.rows).toHaveLength(2)
    // Cashier has ocr.review (scan queue); unauthenticated list is 401.
    expect((await request(h.app).get('/api/ocr/scans').set('Cookie', (await login(h.app, ...DEMO.cashier)).cookie)).status).toBe(200)
    expect((await request(h.app).get('/api/ocr/scans')).status).toBe(401)
    const detail = await request(h.app).get('/api/ocr/scans/ocr-demo-a-0001').set(authHeaders(owner))
    expect(detail.status).toBe(200)
    expect(detail.body.scan).toMatchObject({ scanId: 'ocr-demo-a-0001', status: 'parsed', layoutId: 'synthetic-a' })
    expect(detail.body.scan.payloadMeta).toMatchObject({ mime: 'image/png', imageSha256: sha256Hex(originalBytes), pageCount: 1 })
    expect(detail.body.scan.payloadMeta.imageBase64).toBeUndefined()
    expect(detail.body.attachment).toMatchObject({ id: ack.body.attachmentId, mime: 'image/png' })
    expect((await request(h.app).get('/api/ocr/scans/no-such-scan').set(authHeaders(owner))).status).toBe(404)
  })
})

describe('PUR-12 reviewed purchase draft from reconstructed supplier tables', () => {
  it('reconstructs layout B rows, maps approved supplier aliases, keeps unmatched rows for review, creates one draft with source evidence and never posts stock by itself', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    addSupplierMapping(h, 'SUP-02', 'AZ250', 'Demo Azith 250', 'DEMO-AZITH-250')
    addSupplierMapping(h, 'SUP-02', 'DP650', 'Demo Para 650', 'DEMO-PARA-650')
    const scan = fixture('synthetic-b')
    const before = {
      lots: count(h, 'SELECT COUNT(*) AS c FROM lots'),
      movements: count(h, 'SELECT COUNT(*) AS c FROM stock_movements'),
      ledger: count(h, 'SELECT COUNT(*) AS c FROM ledger_entries'),
    }

    // Session upload requires the normal CSRF token; device-token uploads are exempt.
    const ack = await request(h.app).post('/api/ocr/scans').set(authHeaders(owner)).send(scan)
    expect(ack.status).toBe(200)
    expect(ack.body).toMatchObject({ scanId: 'ocr-demo-b-0001', status: 'parsed', layoutId: 'synthetic-b', supplierGuess: 'Sample Pharma Agencies', rowCount: 3 })
    expect(ack.body.issues).toEqual([])

    const parsed = (h.db.prepare('SELECT parsed_json FROM ocr_scans WHERE scan_id = ?').get('ocr-demo-b-0001') as { parsed_json: string }).parsed_json
    const parsedRows = JSON.parse(parsed).rows
    expect(parsedRows).toHaveLength(3)
    expect(parsedRows[0]).toMatchObject({ productText: 'AZ250', batchNo: 'AZ250-B', expiryDate: '2027-05-31', expiryPrecision: 'month', qtyUnits: 4, freeUnits: 1, ptrPaise: 12000, mrpPaise: 18000, taxRateBp: 1200, lineTotalPaise: 53760 })
    expect(parsedRows[1]).toMatchObject({ productText: 'Demo Para 650', batchNo: 'DP650-B', expiryDate: '2027-06-18', expiryPrecision: 'day', qtyUnits: 6, freeUnits: 0, ptrPaise: 3000, mrpPaise: 3600, lineTotalPaise: 20160 })
    expect(parsedRows[2]).toMatchObject({ productText: 'Mystery Tonic 100ml', batchNo: 'MT-01', expiryDate: '2027-12-31', qtyUnits: 2, ptrPaise: 5000, mrpPaise: 7500, lineTotalPaise: 11200 })

    // Create draft: supplier resolved from scan name; rows mapped through supplier_products.
    const created = await request(h.app).post('/api/ocr/scans/ocr-demo-b-0001/create-draft').set(authHeaders(owner)).send({})
    expect(created.status).toBe(200)
    const purchase = created.body.purchase
    expect(purchase.purchase).toMatchObject({
      status: 'draft',
      source: 'android_ocr',
      source_scan_id: 'ocr-demo-b-0001',
      source_filename: 'scan-ocr-demo-b-0001',
      supplier_id: supplierIdOf(h, 'SUP-02'),
      invoice_no: 'SP-7781',
      invoice_date: '2026-12-20',
      payment_mode: 'credit',
      declared_total_paise: 85120,
      total_paise: 85120,
      taxable_paise: 48000 + 18000 + 10000,
      tax_paise: 5760 + 2160 + 1200,
    })
    expect(purchase.purchase.source_fingerprint).toMatch(/^ocr:[0-9a-f]{64}$/)
    expect(purchase.lots).toHaveLength(0)
    expect(purchase.validation.valid).toBe(false)
    expect(purchase.validation.errors.map((e: { code: string }) => e.code)).toContain('PRODUCT_UNMATCHED')
    expect(purchase.lines).toHaveLength(3)
    expect(purchase.lines[0]).toMatchObject({
      product_id: productIdOf(h, 'DEMO-AZITH-250'),
      product_name_text: 'Demo Azith 250',
      batch_no: 'AZ250-B',
      expiry_date: '2027-05-31',
      expiry_precision: 'month',
      qty_units: 4,
      free_units: 1,
      accepted_units: 4,
      unit_code: 'pack',
      unit_factor: 6,
      qty_base: 24,
      free_base: 6,
      accepted_base: 24,
      ptr_paise: 12000,
      mrp_paise: 18000,
      taxable_paise: 48000,
      tax_paise: 5760,
      line_total_paise: 53760,
      effective_unit_cost_micros: 1600000000, // 48000e6 / (24 + 6)
    })
    expect(purchase.lines[1]).toMatchObject({ product_id: productIdOf(h, 'DEMO-PARA-650'), unit_factor: 10, qty_base: 60, ptr_paise: 3000, line_total_paise: 20160 })
    expect(purchase.lines[2]).toMatchObject({ product_id: null, product_name_text: 'Mystery Tonic 100ml', qty_units: 2, ptr_paise: 5000, mrp_paise: 7500 })
    expect(purchase.lines[2].validationErrors.map((e: { code: string }) => e.code)).toEqual(expect.arrayContaining(['PRODUCT_UNMATCHED']))
    // Positioned OCR evidence is retained on the draft line.
    const evidence = purchase.lines[0].sourceEvidence
    expect(evidence).toMatchObject({ outcome: 'matched', matchedBy: 'supplier_product' })
    expect(evidence.evidence.product.text).toBe('AZ250')
    expect(evidence.source.blocks.length).toBeGreaterThanOrEqual(8)
    expect(evidence.source.pageIndex).toBe(0)
    expect(created.body.mapping.issues.map((i: { code: string }) => i.code)).toContain('PRODUCT_UNMATCHED')
    expect(created.body.mapping.rows.map((r: { outcome: string }) => r.outcome)).toEqual(['matched', 'matched', 'unmatched'])

    // Scan is linked to exactly one draft; a second create-draft is rejected.
    const linked = h.db.prepare('SELECT status, draft_purchase_id FROM ocr_scans WHERE scan_id = ?').get('ocr-demo-b-0001') as { status: string; draft_purchase_id: string | null }
    expect(linked.status).toBe('draft_created')
    expect(linked.draft_purchase_id).toBe(purchase.purchase.id)
    const second = await request(h.app).post('/api/ocr/scans/ocr-demo-b-0001/create-draft').set(authHeaders(owner)).send({})
    expect(second.status).toBe(409)
    expect(second.body.error.code).toBe('SCAN_DRAFT_EXISTS')
    expect(second.body.error.details.purchaseId).toBe(purchase.purchase.id)
    // No stock or payable was created by the scan or by draft creation.
    expect(count(h, 'SELECT COUNT(*) AS c FROM lots')).toBe(before.lots)
    expect(count(h, 'SELECT COUNT(*) AS c FROM stock_movements')).toBe(before.movements)
    expect(count(h, 'SELECT COUNT(*) AS c FROM ledger_entries')).toBe(before.ledger)

    // Posting is blocked while the unmatched row remains.
    const blocked = await request(h.app)
      .post(`/api/purchases/${purchase.purchase.id}/post`)
      .set(authHeaders(owner))
      .send({ idempotencyKey: 'ocr-b-blocked' })
    expect(blocked.status).toBe(400)
    expect(blocked.body.error.code).toBe('PURCHASE_INVALID')
    expect(blocked.body.error.details.errors.map((e: { code: string }) => e.code)).toContain('PRODUCT_UNMATCHED')
    expect(count(h, 'SELECT COUNT(*) AS c FROM lots')).toBe(before.lots)

    // Map the unmatched row (and confirm physical receipt) through the normal
    // draft PATCH, then post — only this explicit owner action touches stock.
    const fixLines = purchase.lines.map((l: any, index: number) => {
      if (index === 2) {
        return {
          productId: productIdOf(h, 'DEMO-SYRUP-100'),
          productNameText: l.product_name_text,
          batchNo: l.batch_no,
          expiryDate: l.expiry_date,
          expiryPrecision: l.expiry_precision,
          qtyUnits: l.qty_units,
          freeUnits: l.free_units,
          acceptedUnits: l.qty_units,
          unitCode: 'bottle',
          ptrPaise: l.ptr_paise,
          mrpPaise: l.mrp_paise,
          taxRateBp: l.tax_rate_bp,
          hsn: l.hsn,
          discountPaise: l.discount_paise,
        }
      }
      return {
        productId: l.product_id,
        productNameText: l.product_name_text,
        batchNo: l.batch_no,
        expiryDate: l.expiry_date,
        expiryPrecision: l.expiry_precision,
        qtyUnits: l.qty_units,
        freeUnits: l.free_units,
        acceptedUnits: l.accepted_units,
        unitCode: l.unit_code,
        ptrPaise: l.ptr_paise,
        mrpPaise: l.mrp_paise,
        taxRateBp: l.tax_rate_bp,
        hsn: l.hsn,
        discountPaise: l.discount_paise,
      }
    })
    const patched = await request(h.app).patch(`/api/purchases/${purchase.purchase.id}`).set(authHeaders(owner)).send({ lines: fixLines, declaredTotalPaise: 85120 })
    expect(patched.status).toBe(200)
    expect(patched.body.validation.valid).toBe(true)
    expect(patched.body.purchase.source_fingerprint).toBe(purchase.purchase.source_fingerprint)
    const posted = await request(h.app).post(`/api/purchases/${purchase.purchase.id}/post`).set(authHeaders(owner)).send({ idempotencyKey: 'ocr-b-post' })
    expect(posted.status).toBe(200)
    expect(posted.body.purchase.status).toBe('posted')
    expect(posted.body.lots).toHaveLength(3)
    expect(posted.body.lots.map((l: { received_base_qty: number }) => l.received_base_qty).sort((a: number, b: number) => a - b)).toEqual([2, 30, 60])
    expect(count(h, 'SELECT COUNT(*) AS c FROM stock_movements WHERE source_id = ?', purchase.purchase.id)).toBe(3)
    expect(count(h, "SELECT COUNT(*) AS c FROM ledger_entries WHERE doc_type = 'purchase' AND doc_id = ?", purchase.purchase.id)).toBe(1)
    // No stock movement exists before the post: movement count grew by exactly the 3 posted lots.
    expect(count(h, 'SELECT COUNT(*) AS c FROM stock_movements')).toBe(before.movements + 3)

    // A re-scan of the same invoice (new scanId, same content) cannot post a
    // second time: duplicate is detected by invoice identity + OCR fingerprint.
    const rescan = clone(scan)
    rescan.scanId = 'ocr-demo-b-rescan-0002'
    const rescanAck = await request(h.app).post('/api/ocr/scans').set(authHeaders(owner)).send(rescan)
    expect(rescanAck.status).toBe(200)
    expect(rescanAck.body.scanId).toBe('ocr-demo-b-rescan-0002')
    const rescanDraft = await request(h.app).post('/api/ocr/scans/ocr-demo-b-rescan-0002/create-draft').set(authHeaders(owner)).send({})
    expect(rescanDraft.status).toBe(200)
    expect(rescanDraft.body.purchase.validation.duplicates.posted).toHaveLength(1)
    // Clear the unmatched review row first, so posting reaches the duplicate check.
    const rescanPatched = await request(h.app)
      .patch(`/api/purchases/${rescanDraft.body.purchase.purchase.id}`)
      .set(authHeaders(owner))
      .send({ lines: fixLines, declaredTotalPaise: 85120 })
    expect(rescanPatched.body.validation.valid).toBe(true)
    const dupPost = await request(h.app)
      .post(`/api/purchases/${rescanDraft.body.purchase.purchase.id}/post`)
      .set(authHeaders(owner))
      .send({ idempotencyKey: 'ocr-b-rescan-post' })
    expect(dupPost.status).toBe(409)
    expect(dupPost.body.error.code).toBe('DUPLICATE_PURCHASE')
    expect(count(h, 'SELECT COUNT(*) AS c FROM stock_movements')).toBe(before.movements + 3)
  })

  it('reconstructs layout C over the USB import path (CSRF enforced), handles month/day expiry, ambiguous mappings and unrecognised layouts', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    addSupplierMapping(h, 'SUP-03', 'SYRUP100', 'Demo Cough Syrup', 'DEMO-SYRUP-100', 'bottle')
    addSupplierMapping(h, 'SUP-03', 'EXP30', 'Demo Short Expiry 30', 'DEMO-EXPIRING-30', 'pack')
    const scan = fixture('synthetic-c')
    const before = { lots: count(h, 'SELECT COUNT(*) AS c FROM lots'), movements: count(h, 'SELECT COUNT(*) AS c FROM stock_movements') }

    // USB import: authenticated session + CSRF required; same validator; forced usb channel.
    const noCsrf = await request(h.app).post('/api/ocr/import').set('Cookie', owner.cookie).send({ package: scan })
    expect(noCsrf.status).toBe(403)
    const cashier = await login(h.app, ...DEMO.cashier)
    const cashierImport = await request(h.app).post('/api/ocr/import').set(authHeaders(cashier)).send({ package: scan })
    expect(cashierImport.status).toBe(403)
    const usb = await request(h.app).post('/api/ocr/import').set(authHeaders(owner)).send({ package: scan })
    expect(usb.status).toBe(200)
    expect(usb.body).toMatchObject({ scanId: 'ocr-demo-c-0001', status: 'parsed', layoutId: 'synthetic-c', duplicate: false, rowCount: 2 })
    const usbRow = h.db.prepare('SELECT source_channel, status FROM ocr_scans WHERE scan_id = ?').get('ocr-demo-c-0001') as { source_channel: string; status: string }
    expect(usbRow).toEqual({ source_channel: 'usb', status: 'parsed' })

    // Same scanId + same content through the LAN/session endpoint dedupes to the same scan.
    const sameViaLan = await request(h.app).post('/api/ocr/scans').set(authHeaders(owner)).send(scan)
    expect(sameViaLan.status).toBe(200)
    expect(sameViaLan.body).toMatchObject({ scanId: 'ocr-demo-c-0001', duplicate: true, status: 'parsed' })
    expect(count(h, 'SELECT COUNT(*) AS c FROM ocr_scans WHERE scan_id = ?', 'ocr-demo-c-0001')).toBe(1)

    const parsed = JSON.parse((h.db.prepare('SELECT parsed_json FROM ocr_scans WHERE scan_id = ?').get('ocr-demo-c-0001') as { parsed_json: string }).parsed_json)
    expect(parsed).toMatchObject({ invoiceNo: 'UT-2026-118', invoiceDate: '2026-12-21', declaredTotalPaise: 138432, supplierName: 'Unverified Terms Trader' })
    expect(parsed.rows[0]).toMatchObject({ productText: 'Demo Cough Syrup', expiryDate: '2028-03-31', expiryPrecision: 'month', batchNo: 'SY-C', qtyUnits: 2, ptrPaise: 60000, mrpPaise: 110000, lineTotalPaise: 134400 })
    expect(parsed.rows[1]).toMatchObject({ productText: 'Demo Short Expiry 30', expiryDate: '2027-01-15', expiryPrecision: 'day', qtyUnits: 3, ptrPaise: 1200, mrpPaise: 2500, lineTotalPaise: 4032 })

    const created = await request(h.app).post('/api/ocr/scans/ocr-demo-c-0001/create-draft').set(authHeaders(owner)).send({})
    expect(created.status).toBe(200)
    const purchase = created.body.purchase
    expect(purchase.purchase).toMatchObject({
      status: 'draft',
      source: 'usb',
      source_scan_id: 'ocr-demo-c-0001',
      supplier_id: supplierIdOf(h, 'SUP-03'),
      invoice_no: 'UT-2026-118',
      invoice_date: '2026-12-21',
      declared_total_paise: 138432,
      total_paise: 138432,
    })
    expect(purchase.validation.valid).toBe(true)
    expect(purchase.lines[0]).toMatchObject({ product_id: productIdOf(h, 'DEMO-SYRUP-100'), unit_code: 'bottle', unit_factor: 1, qty_base: 2, accepted_base: 2, effective_unit_cost_micros: 60000000000 })
    expect(purchase.lines[1]).toMatchObject({ product_id: productIdOf(h, 'DEMO-EXPIRING-30'), unit_code: 'pack', unit_factor: 10, qty_base: 30, accepted_base: 30 })
    expect(count(h, 'SELECT COUNT(*) AS c FROM lots')).toBe(before.lots)
    expect(count(h, 'SELECT COUNT(*) AS c FROM stock_movements')).toBe(before.movements)

    const posted = await request(h.app).post(`/api/purchases/${purchase.purchase.id}/post`).set(authHeaders(owner)).send({ idempotencyKey: 'ocr-c-post' })
    expect(posted.status).toBe(200)
    expect(posted.body.lots).toHaveLength(2)
    expect(posted.body.lots.find((l: { batch_no: string }) => l.batch_no === 'EXP-30')).toMatchObject({ expiry_date: '2027-01-15', expiry_precision: 'day', received_base_qty: 30 })
    expect(posted.body.lots.find((l: { batch_no: string }) => l.batch_no === 'SY-C')).toMatchObject({ expiry_date: '2028-03-31', expiry_precision: 'month', received_base_qty: 2, landed_cost_micros: 60000000000 })
    expect(count(h, "SELECT COUNT(*) AS c FROM ledger_entries WHERE doc_type = 'purchase' AND doc_id = ?", purchase.purchase.id)).toBe(1)

    // Ambiguous supplier alias: add the same alias to a second product, then a
    // fresh scan must flag PRODUCT_AMBIGUOUS and keep the row on review.
    h.db
      .prepare('INSERT INTO product_aliases(id, store_id, product_id, alias, kind, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('ambiguous-ocr-alias', storeIdOf(h), productIdOf(h, 'DEMO-VITC-500'), 'Demo Cough Syrup', 'name', new Date().toISOString())
    const ambigScan = clone(scan)
    ambigScan.scanId = 'ocr-demo-c-ambig-0003'
    const ambigAck = await request(h.app).post('/api/ocr/import').set(authHeaders(owner)).send({ package: ambigScan })
    expect(ambigAck.status).toBe(200)
    const ambigDraft = await request(h.app).post('/api/ocr/scans/ocr-demo-c-ambig-0003/create-draft').set(authHeaders(owner)).send({})
    expect(ambigDraft.status).toBe(200)
    expect(ambigDraft.body.mapping.issues.map((i: { code: string; rowNo: number }) => `${i.code}:${i.rowNo}`)).toContain('PRODUCT_AMBIGUOUS:1')
    expect(ambigDraft.body.purchase.validation.valid).toBe(false)
    expect(ambigDraft.body.purchase.lines[0].product_id).toBeNull()
    expect(ambigDraft.body.purchase.lines[0].validationErrors.map((e: { code: string }) => e.code)).toContain('PRODUCT_UNMATCHED')

    // Unrecognised layout: stored as `received` with issues; cannot create a draft.
    const unrecognized = fixture('unrecognized')
    const unrec = await request(h.app).post('/api/ocr/import').set(authHeaders(owner)).send({ package: unrecognized })
    expect(unrec.status).toBe(200)
    expect(unrec.body.status).toBe('received')
    expect(unrec.body.issues.map((i: { code: string }) => i.code)).toEqual(expect.arrayContaining(['LAYOUT_UNRECOGNIZED', 'MISSING_INVOICE_NO', 'MISSING_INVOICE_DATE']))
    const unrecDraft = await request(h.app).post('/api/ocr/scans/ocr-unrecognized-0001/create-draft').set(authHeaders(owner)).send({})
    expect(unrecDraft.status).toBe(422)
    expect(unrecDraft.body.error.code).toBe('SCAN_NOT_PARSED')
    expect(count(h, 'SELECT COUNT(*) AS c FROM lots')).toBe(before.lots + 2)
  })

  it('flags supplier ambiguity/unmatched, supports explicit supplierId override and blocks unmatched scans without creating stock', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    addSupplierMapping(h, 'SUP-01', 'DP500', 'Demo Para 500', 'DEMO-PARA-500')
    addSupplierMapping(h, 'SUP-01', 'DPVC', 'Demo Vitamin C', 'DEMO-VITC-500')
    const baseLots = count(h, 'SELECT COUNT(*) AS c FROM lots')
    const baseMovements = count(h, 'SELECT COUNT(*) AS c FROM stock_movements')
    const scan = clone(fixture('synthetic-a'))
    scan.scanId = 'ocr-ghost-0001'
    scan.supplierGuess = 'Ghost Distributors'
    // Replace the supplier text so the scan names an unknown supplier.
    for (const block of scan.pages[0].blocks) {
      if (block.text.startsWith('Supplier:')) block.text = 'Supplier: Ghost Distributors'
      if (block.text === 'Demo Distributors') block.text = 'Ghost Distributors'
    }
    const ack = await request(h.app).post('/api/ocr/scans').set(authHeaders(owner)).send(scan)
    expect(ack.status).toBe(200)
    expect(ack.body.status).toBe('parsed')
    // Column labels still identify the generic supplier table layout, but the supplier itself is unknown.
    expect(ack.body.layoutId).toBe('synthetic-a')
    expect(ack.body.supplierGuess).toBe('Ghost Distributors')

    const unmatchedSupplier = await request(h.app).post('/api/ocr/scans/ocr-ghost-0001/create-draft').set(authHeaders(owner)).send({})
    expect(unmatchedSupplier.status).toBe(422)
    expect(unmatchedSupplier.body.error.code).toBe('SUPPLIER_UNMATCHED')
    expect(unmatchedSupplier.body.error.details.supplierName).toBe('Ghost Distributors')
    expect(count(h, 'SELECT COUNT(*) AS c FROM purchases')).toBe(0)

    // Explicit supplierId override on review lets the draft be created.
    const created = await request(h.app).post('/api/ocr/scans/ocr-ghost-0001/create-draft').set(authHeaders(owner)).send({ supplierId: supplierIdOf(h, 'SUP-01') })
    expect(created.status).toBe(200)
    expect(created.body.purchase.purchase.supplier_id).toBe(supplierIdOf(h, 'SUP-01'))
    expect(created.body.purchase.validation.valid).toBe(true)
    expect(created.body.purchase.lines[0].product_id).toBe(productIdOf(h, 'DEMO-PARA-500'))
    expect(created.body.purchase.lines[1].product_id).toBe(productIdOf(h, 'DEMO-VITC-500'))
    expect(created.body.purchase.purchase.declared_total_paise).toBe(86800)
    expect(created.body.purchase.purchase.total_paise).toBe(86800)
    // Still no stock until an explicit owner post.
    expect(count(h, 'SELECT COUNT(*) AS c FROM lots')).toBe(baseLots)
    expect(count(h, 'SELECT COUNT(*) AS c FROM stock_movements')).toBe(baseMovements)

    // Unexpected/unsupported scanId on create-draft → 404.
    expect((await request(h.app).post('/api/ocr/scans/nope/create-draft').set(authHeaders(owner)).send({})).status).toBe(404)
    // Cashier cannot create drafts from scans.
    const cashier = await login(h.app, ...DEMO.cashier)
    expect((await request(h.app).post('/api/ocr/scans/ocr-ghost-0001/create-draft').set(authHeaders(cashier)).send({})).status).toBe(403)
  })
})
