import { afterEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEMO, authHeaders, login, makeHarness } from '../helpers/app'
import { count, para80 } from './sales-fixtures'
import { sha256Hex } from '../../src/server/db'
import { MIGRATIONS } from '../../src/server/migrations'
import { buildSignedUpdatePackage } from '../../src/server/services/update-package'
import { MOBILE_READ_PERMISSIONS, mobileContextFromToken } from '../../src/server/services/mobile-reports'
import { UPDATE_PENDING_FILE } from '../../src/server/services/updates'

vi.setConfig({ testTimeout: 120000, hookTimeout: 120000 })

const PRIVATE_KEY = readFileSync(join(process.cwd(), 'tests/fixtures/updates/synthetic-vendor-private-key.pem'), 'utf8')
const BACKUP_PASS = 'Mobile-Reports-Backup-Passphrase-2026'
const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

type Session = Awaited<ReturnType<typeof login>>
type Harness = ReturnType<typeof makeHarness>

async function configureBackup(h: Harness, owner: Session, dest: string): Promise<void> {
  const pass = await request(h.app).post('/api/backups/passphrase').set(authHeaders(owner)).send({ passphrase: BACKUP_PASS })
  expect(pass.status, JSON.stringify(pass.body)).toBe(200)
  const settings = await request(h.app).put('/api/backups/settings').set(authHeaders(owner)).send({ destinationDir: dest, retainCount: 10, dailyEnabled: false, hourlyEnabled: false })
  expect(settings.status, JSON.stringify(settings.body)).toBe(200)
}

async function postCashSale(h: Harness, cashier: Session, qtyUnits = 3, productId?: string): Promise<{ totalPaise: number; saleId: string; productId: string }> {
  const paraId = productId ?? para80(h.db).productId
  const quote = await request(h.app).post('/api/sales/quote').set(authHeaders(cashier)).send({ items: [{ productId: paraId, unitCode: 'tablet', qtyUnits }] })
  expect(quote.status, JSON.stringify(quote.body)).toBe(200)
  const totalPaise = quote.body.totals.totalPaise as number
  const sale = await request(h.app).post('/api/sales').set(authHeaders(cashier)).send({
    idempotencyKey: `mobile-owner-sale-${qtyUnits}`,
    items: [{ productId: paraId, unitCode: 'tablet', qtyUnits }],
    tenders: [{ mode: 'cash', amountPaise: totalPaise, tenderedPaise: totalPaise }],
  })
  expect(sale.status, JSON.stringify(sale.body)).toBe(200)
  return { totalPaise, saleId: sale.body.sale.id as string, productId: paraId }
}

async function createPairing(h: Harness, owner: Session) {
  const challenge = await request(h.app).post('/api/mobile/pairing').set(authHeaders(owner)).send({})
  expect(challenge.status, JSON.stringify(challenge.body)).toBe(200)
  return challenge.body as { challengeId: string; code: string; expiresAt: string; ttlSeconds: number; mobileUrl: string; loopbackUrl: string; path: string; lanReachable: boolean; storeId: string; storeName: string }
}

async function pairPhone(h: Harness, owner: Session, label = 'Owner phone') {
  const challenge = await createPairing(h, owner)
  const paired = await request(h.app).post('/api/mobile/pair').send({ code: challenge.code, label })
  expect(paired.status, JSON.stringify(paired.body)).toBe(200)
  return { challenge, token: paired.body.token as string, tokenId: paired.body.tokenId as string, label, expiresAt: paired.body.expiresAt as string }
}

function bearer(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` }
}

describe('SYS-07 optional mobile owner reports — pairing, read-only snapshot, sync status and access control', () => {
  it('owner pairs a phone with a short-lived hashed code, reads a correct read-only snapshot matching desktop reports with sync status, and cannot duplicate records on refresh', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const owner = await login(h.app, DEMO.owner[0], DEMO.owner[1])
    const cashier = await login(h.app, DEMO.cashier[0], DEMO.cashier[1])
    const pharmacist = await login(h.app, DEMO.pharmacist[0], DEMO.pharmacist[1])
    const accountant = await login(h.app, DEMO.accountant[0], DEMO.accountant[1])
    const stock = await login(h.app, DEMO.stock[0], DEMO.stock[1])
    const sale = await postCashSale(h, cashier, 3)
    const today = h.now().toISOString().slice(0, 10)

    // ---- RBAC at the authoritative boundary: only the owner can pair, list, revoke or read.
    for (const role of [
      ['cashier', cashier],
      ['pharmacist', pharmacist],
      ['accountant', accountant],
      ['stock clerk', stock],
    ] as const) {
      expect((await request(h.app).post('/api/mobile/pairing').set(authHeaders(role[1])).send({})).status, `${role[0]} pairing`).toBe(403)
      expect((await request(h.app).get('/api/mobile/devices').set(authHeaders(role[1]))).status, `${role[0]} devices`).toBe(403)
      expect((await request(h.app).get('/api/mobile/reports/snapshot').set(authHeaders(role[1]))).status, `${role[0]} snapshot`).toBe(403)
    }
    expect((await request(h.app).post('/api/mobile/pairing').send({})).status).toBe(401)
    expect((await request(h.app).get('/api/mobile/reports/snapshot')).status).toBe(401)
    expect((await request(h.app).get('/api/mobile/devices')).status).toBe(401)

    // ---- Owner creates a pairing challenge: 8-char single-use code, hash only in DB.
    const challenge = await createPairing(h, owner)
    expect(challenge.code).toMatch(/^[A-Z0-9]{8}$/)
    expect(challenge).toMatchObject({ path: '/m', ttlSeconds: 300, storeId: owner.body.store.id, storeName: owner.body.store.name })
    expect(challenge.mobileUrl.endsWith('/m')).toBe(true)
    expect(challenge.mobileUrl).toMatch(/^https?:\/\/[^/]+:\d+\/m$/)
    expect(challenge.loopbackUrl).toMatch(/^https?:\/\/127\.0\.0\.1:\d+\/m$/)
    const challengeRow = h.db.prepare('SELECT * FROM mobile_pairing_challenges WHERE id = ?').get(challenge.challengeId) as Record<string, unknown>
    expect(challengeRow.code_hash).toBe(sha256Hex(`pharmacy-mobile-pair:${challenge.code}`))
    expect(challengeRow.code_hash).not.toBe(challenge.code)
    expect(JSON.stringify(challengeRow)).not.toContain(challenge.code)
    expect(challengeRow.used_at).toBeNull()
    expect((await request(h.app).get('/api/mobile/devices').set(authHeaders(owner))).body).toMatchObject({ items: [], pendingPairings: 1, lastSyncedAt: null })

    // ---- Public exchange: invalid labels/codes rejected; valid code becomes a read-only token (shown once, hash stored).
    expect((await request(h.app).post('/api/mobile/pair').send({ code: 'NOTACODE', label: 'x' })).status).toBe(400)
    expect((await request(h.app).post('/api/mobile/pair').send({ code: challenge.code, label: 'x'.repeat(61) })).status).toBe(400)
    expect((await request(h.app).post('/api/mobile/pair').send({ code: challenge.code, label: 'Bad', surprise: true })).status).toBe(400)
    const paired = await request(h.app).post('/api/mobile/pair').send({ code: challenge.code, label: 'Owner phone' })
    expect(paired.status, JSON.stringify(paired.body)).toBe(200)
    expect(paired.body).toMatchObject({ storeId: owner.body.store.id, storeName: owner.body.store.name, label: 'Owner phone', path: '/m' })
    expect(paired.body.token).toMatch(/^phmob_/)
    expect(paired.body.expiresAt).toBeTruthy()
    const token = paired.body.token as string
    const tokenRow = h.db.prepare('SELECT * FROM mobile_access_tokens WHERE id = ?').get(paired.body.tokenId) as Record<string, unknown>
    expect(tokenRow.token_hash).toBe(sha256Hex(`pharmacy-mobile-token:${token}`))
    expect(tokenRow.token_hash).not.toBe(token)
    expect(JSON.stringify(tokenRow)).not.toContain(token)
    // The bearer context carries ONLY read-only permissions the owner still has — no mutating updates.apply.
    const resolvedBearer = mobileContextFromToken(h.db, h.now(), h.dir, 'test-mobile-context', token)
    expect([...resolvedBearer.ctx.actor.permissions].sort()).toEqual([...MOBILE_READ_PERMISSIONS].sort())
    expect(resolvedBearer.ctx.actor.permissions.has('report.mobile')).toBe(true)
    for (const forbiddenPermission of ['updates.apply', 'backup.manage', 'sale.create', 'payment.manage', 'inventory.adjust', 'store.manage'] as const) {
      expect(resolvedBearer.ctx.actor.permissions.has(forbiddenPermission), forbiddenPermission).toBe(false)
    }
    expect(tokenRow).toMatchObject({ store_id: owner.body.store.id, label: 'Owner phone', revoked_at: null, last_synced_at: null })
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action='mobile.pairing.created' AND entity_id = ?", challenge.challengeId)).toBe(1)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action='mobile.paired' AND entity_id = ?", paired.body.tokenId)).toBe(1)
    // The code cannot be reused (single-use).
    expect((await request(h.app).post('/api/mobile/pair').send({ code: challenge.code, label: 'Second phone' })).status).toBe(409)
    expect((await request(h.app).post('/api/mobile/pair').send({ code: challenge.code, label: 'Second phone' })).body.error.code).toBe('MOBILE_PAIRING_USED')

    // ---- Snapshot with the mobile bearer token: same totals as the authoritative desktop reports.
    const dashboard = (await request(h.app).get(`/api/reports/dashboard?date=${today}`).set(authHeaders(owner))).body
    const inventory = (await request(h.app).get(`/api/reports/inventory?asOf=${today}`).set(authHeaders(owner))).body
    const beforeCounts = {
      sales: count(h.db, 'SELECT COUNT(*) FROM sales'),
      lines: count(h.db, 'SELECT COUNT(*) FROM sale_lines'),
      movements: count(h.db, 'SELECT COUNT(*) FROM stock_movements'),
      audit: count(h.db, 'SELECT COUNT(*) FROM audit_events'),
      payments: count(h.db, 'SELECT COUNT(*) FROM payments'),
    }
    const snapRes = await request(h.app).get('/api/mobile/reports/snapshot').set(bearer(token))
    expect(snapRes.status, JSON.stringify(snapRes.body)).toBe(200)
    expect(snapRes.headers['cache-control']).toBe('no-store')
    const snap = snapRes.body
    expect(snap).toMatchObject({ schema: 'pharmacy-mobile-owner-snapshot', schemaVersion: 1, readOnly: true, currency: 'INR', asOf: today, businessDate: today })
    expect(Date.parse(snap.generatedAt)).not.toBeNaN()
    expect(snap.store).toMatchObject({ id: owner.body.store.id, name: owner.body.store.name })
    expect(snap.access).toMatchObject({ mode: 'mobile-token', readOnly: true, tokenLabel: 'Owner phone' })
    expect(snap.sales).toMatchObject({ count: 1, totalPaise: sale.totalPaise, grossPaise: dashboard.sales.grossPaise, taxPaise: dashboard.sales.taxPaise })
    expect(snap.sales.count).toBe(dashboard.sales.count)
    expect(snap.collections.totalPaise).toBe(dashboard.collections.totalPaise)
    expect(snap.collections.customerPaymentsPaise).toBe(dashboard.collections.customerPaymentsPaise)
    expect(snap.dues).toMatchObject({ supplierTotalPaise: dashboard.dues.supplier.totalPaise, customerTotalPaise: dashboard.dues.customer.totalPaise, asOf: today })
    expect(snap.stock).toMatchObject({
      asOf: today,
      lots: inventory.totals.lots,
      saleableQtyBase: inventory.totals.saleableQtyBase,
      saleableValuePaise: inventory.totals.saleableValuePaise,
      totalQtyBase: inventory.totals.qtyBase,
      quarantinedQtyBase: inventory.totals.quarantinedQtyBase,
    })
    expect(snap.pending).toMatchObject({
      varianceAcknowledgements: dashboard.pendingVarianceAcknowledgements.count,
      pendingDigitalCount: dashboard.pendingDigital.count,
      pendingDigitalPaise: dashboard.pendingDigital.amountPaise,
      openShortages: dashboard.openShortages.count,
      openClaims: dashboard.openClaims.count,
      expiredLots: dashboard.expiryActions.expired.lots,
      expiringWithin30Lots: dashboard.expiryActions.expiringWithin30.lots,
    })
    // Sync status before backup/updates are configured: honest not-configured state, no fabricated backup.
    expect(snap.sync.backup).toMatchObject({ configured: false, lastSuccessAt: null })
    expect(Array.isArray(snap.sync.backup.warnings)).toBe(true)
    expect(snap.sync.update).toMatchObject({ appVersion: '0.1.0', schemaVersion: MIGRATIONS.length, lastAppliedAt: null, lastAppliedPackage: null })
    expect(snap.sync).toMatchObject({ asOf: today, businessDate: today })
    expect(snap.sync.dataThrough).toBeTruthy()
    expect(snap.sync.backup.lastFailureAt).toBeNull()

    // A read-only GET writes no business data: only the token's sync telemetry changed.
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(beforeCounts.sales)
    expect(count(h.db, 'SELECT COUNT(*) FROM sale_lines')).toBe(beforeCounts.lines)
    expect(count(h.db, 'SELECT COUNT(*) FROM stock_movements')).toBe(beforeCounts.movements)
    expect(count(h.db, 'SELECT COUNT(*) FROM audit_events')).toBe(beforeCounts.audit)
    expect(count(h.db, 'SELECT COUNT(*) FROM payments')).toBe(beforeCounts.payments)
    const touched = h.db.prepare('SELECT last_used_at, last_synced_at FROM mobile_access_tokens WHERE id = ?').get(paired.body.tokenId) as { last_used_at: string | null; last_synced_at: string | null }
    expect(touched.last_synced_at).toBeTruthy()
    expect(touched.last_used_at).toBeTruthy()
    // Device list shows the last successful sync (completion timestamp of the snapshot fetch).
    const devices = (await request(h.app).get('/api/mobile/devices').set(authHeaders(owner))).body
    expect(devices.items).toHaveLength(1)
    expect(devices.items[0]).toMatchObject({ id: paired.body.tokenId, label: 'Owner phone', active: true, expired: false, lastSyncedAt: touched.last_synced_at })
    expect(devices.pendingPairings).toBe(0)
    expect(JSON.stringify(devices)).not.toContain(token)

    // ---- Other date: the 21st has no sales; invalid/future dates are rejected (no fabricated day).
    const prior = await request(h.app).get('/api/mobile/reports/snapshot?date=2026-12-21').set(bearer(token))
    expect(prior.status).toBe(200)
    expect(prior.body).toMatchObject({ asOf: '2026-12-21', sales: { count: 0, totalPaise: 0 } })
    expect((await request(h.app).get('/api/mobile/reports/snapshot?date=2026-02-30').set(bearer(token))).status).toBe(400)
    expect((await request(h.app).get('/api/mobile/reports/snapshot?date=2026-12-23').set(bearer(token))).body.error.code).toBe('INVALID_DATE')

    // ---- Owner desktop preview uses the owner session (no pairing token needed); cashier is refused.
    const sessionSnap = await request(h.app).get('/api/mobile/reports/snapshot').set(authHeaders(owner))
    expect(sessionSnap.status).toBe(200)
    expect(sessionSnap.body.access).toMatchObject({ mode: 'owner-session', readOnly: true })
    expect(sessionSnap.body.sales).toEqual(snap.sales)

    // ---- The mobile bearer token is read-only: it cannot call business write routes or owner-only management routes.
    expect((await request(h.app).post('/api/sales').set(bearer(token)).send({ items: [] })).status).toBe(401)
    expect((await request(h.app).post('/api/backups').set(bearer(token)).send({})).status).toBe(401)
    expect((await request(h.app).post('/api/mobile/pairing').set(bearer(token)).send({})).status).toBe(401)
    expect((await request(h.app).get('/api/mobile/devices').set(bearer(token))).status).toBe(401)
    // SYS-15 update routes keep requiring updates.apply for real sessions and never accept a phone bearer token.
    expect((await request(h.app).get('/api/updates/status').set(bearer(token))).status).toBe(401)
    expect((await request(h.app).post('/api/updates/apply').set(bearer(token)).send({ packagePath: '/tmp/nope.phup', preflightToken: 'x'.repeat(24), confirmation: 'UPDATE' })).status).toBe(401)
    expect((await request(h.app).post('/api/updates/preflight').set(bearer(token)).send({ packagePath: '/tmp/nope.phup' })).status).toBe(401)
    // ... while the owner session still reads update status normally.
    expect((await request(h.app).get('/api/updates/status').set(authHeaders(owner))).status).toBe(200)
    // There is no mobile snapshot write route: the bearer token cannot POST it (rejected, not accepted as a write).
    expect([401, 404]).toContain((await request(h.app).post('/api/mobile/reports/snapshot').set(bearer(token)).send({})).status)

    // ---- Refreshing e.g. after a new sale shows updated totals with no duplicate business records.
    const second = await postCashSale(h, cashier, 2, sale.productId)
    const refreshed = await request(h.app).get('/api/mobile/reports/snapshot').set(bearer(token))
    expect(refreshed.status).toBe(200)
    expect(refreshed.body.sales.count).toBe(2)
    expect(refreshed.body.sales.totalPaise).toBe(sale.totalPaise + second.totalPaise)
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(beforeCounts.sales + 1)
    expect(count(h.db, 'SELECT COUNT(*) FROM stock_movements')).toBeGreaterThan(beforeCounts.movements)
    expect(count(h.db, 'SELECT COUNT(*) FROM audit_events WHERE action = \'mobile.snapshot.read\'')).toBe(0)

    // ---- Revocation is immediate, and other paired phones stay unaffected.
    const phone2 = await pairPhone(h, owner, 'Backup phone')
    expect((await request(h.app).get('/api/mobile/reports/snapshot').set(bearer(phone2.token))).status).toBe(200)
    const revoked = await request(h.app).post(`/api/mobile/devices/${paired.body.tokenId}/revoke`).set(authHeaders(owner)).send({})
    expect(revoked.status, JSON.stringify(revoked.body)).toBe(200)
    expect(revoked.body).toMatchObject({ id: paired.body.tokenId, active: false })
    expect(revoked.body.revokedAt).toBeTruthy()
    const afterRevoke = await request(h.app).get('/api/mobile/reports/snapshot').set(bearer(token))
    expect(afterRevoke.status).toBe(401)
    expect(afterRevoke.body.error.code).toBe('MOBILE_ACCESS_REVOKED')
    expect((await request(h.app).get('/api/mobile/reports/snapshot').set(bearer(phone2.token))).status).toBe(200)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action='mobile.revoked' AND entity_id = ?", paired.body.tokenId)).toBe(1)
    // Revoke is idempotent; a fresh pairing code works again.
    expect((await request(h.app).post(`/api/mobile/devices/${paired.body.tokenId}/revoke`).set(authHeaders(owner)).send({})).status).toBe(200)
    const phone3 = await pairPhone(h, owner, 'Replacement phone')
    expect((await request(h.app).get('/api/mobile/reports/snapshot').set(bearer(phone3.token))).status).toBe(200)
    expect((await request(h.app).post('/api/mobile/devices/does-not-exist/revoke').set(authHeaders(owner)).send({})).status).toBe(404)
    expect((await request(h.app).post(`/api/mobile/devices/${phone3.tokenId}/revoke`).set(authHeaders(cashier)).send({})).status).toBe(403)
  })

  it('sync status reflects the last successful backup and last applied update (reused SYS-14/SYS-15 status), and archives/an update still reconcile', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const owner = await login(h.app, DEMO.owner[0], DEMO.owner[1])
    const dest = tempDir('mobile-reports-dest-')
    await configureBackup(h, owner, dest)
    const { token, tokenId } = await pairPhone(h, owner, 'Sync status phone')

    // Before any backup: no fabricated success; warnings explain what is missing.
    const before = await request(h.app).get('/api/mobile/reports/snapshot').set(bearer(token))
    expect(before.status).toBe(200)
    expect(before.body.sync.backup).toMatchObject({ configured: true, lastSuccessAt: null, lastFailureAt: null })

    const backup = await request(h.app).post('/api/backups').set(authHeaders(owner)).send({})
    expect(backup.status, JSON.stringify(backup.body)).toBe(200)
    const withBackup = await request(h.app).get('/api/mobile/reports/snapshot').set(bearer(token))
    expect(withBackup.status).toBe(200)
    expect(withBackup.body.sync.backup.configured).toBe(true)
    expect(withBackup.body.sync.backup.lastSuccessAt).toBeTruthy()
    expect(withBackup.body.sync.backup.lastSuccessKind).toBe('manual')
    expect(withBackup.body.sync.backup.ok).toBe(true)
    expect(withBackup.body.sync.backup.pendingRestore).toBeNull()

    // Apply a signed configuration-only update via the real SYS-15 flow → mobile sync shows the last applied update.
    const pkgPayload = {
      packageId: 'mobile-sync-config',
      version: '1.0.0',
      kind: 'configuration',
      vendor: 'Pharmacy POC Synthetic Vendor',
      createdAt: '2026-12-22T08:00:00.000Z',
      releaseNotes: 'Synthetic configuration update for mobile sync status evidence.',
      compatibility: { minAppVersion: '0.1.0', minSchemaVersion: MIGRATIONS.length, targetSchemaVersion: MIGRATIONS.length },
      migrations: [],
      catalogue: { products: [], rules: [] },
      configuration: { settings: [{ key: 'rx.retentionMonths', value: 24 }] },
    }
    const pkgDir = tempDir('mobile-reports-pkg-')
    const pkgPath = join(pkgDir, 'mobile-sync-config.phup')
    writeFileSync(pkgPath, buildSignedUpdatePackage(pkgPayload, PRIVATE_KEY).buffer)
    const preflight = await request(h.app).post('/api/updates/preflight').set(authHeaders(owner)).send({ packagePath: pkgPath })
    expect(preflight.status, JSON.stringify(preflight.body)).toBe(200)
    const applied = await request(h.app).post('/api/updates/apply').set(authHeaders(owner)).send({ packagePath: pkgPath, preflightToken: preflight.body.token, confirmation: 'UPDATE' })
    expect(applied.status, JSON.stringify(applied.body)).toBe(200)

    const withUpdate = await request(h.app).get('/api/mobile/reports/snapshot').set(bearer(token))
    expect(withUpdate.status).toBe(200)
    expect(withUpdate.body.sync.update).toMatchObject({
      appVersion: '0.1.0',
      schemaVersion: MIGRATIONS.length,
      lastAppliedPackage: { packageId: 'mobile-sync-config', packageVersion: '1.0.0', toSchemaVersion: MIGRATIONS.length },
      pendingUpdate: null,
      lastFailureAt: null,
      lastRejectedAt: null,
    })
    expect(withUpdate.body.sync.update.lastAppliedAt).toBe(applied.body.appliedAt)
    expect(withUpdate.body.sync.update.lastAppliedAt).toBeTruthy()
    // The previous snapshot remains a consistent historical read and the post-update snapshot has identical business totals.
    expect(withUpdate.body.sales.count).toBe(before.body.sales.count)
    expect(withUpdate.body.stock.saleableQtyBase).toBe(before.body.stock.saleableQtyBase)
    // The last paired phone sync is visible to the owner desktop list.
    const devices = (await request(h.app).get('/api/mobile/devices').set(authHeaders(owner))).body
    expect(devices.items.find((item: { id: string }) => item.id === tokenId).lastSyncedAt).toBeTruthy()
    expect(devices.lastSyncedAt).toBeTruthy()

    // Read-only update sync also reports rejected attempts, an active validation and a pending marker (same update status as desktop).
    const tamperedPath = join(pkgDir, 'mobile-sync-config-tampered.phup')
    const envelope = JSON.parse(readFileSync(pkgPath, 'utf8')) as { payload: { configuration: { settings: Array<{ value: unknown }> } } }
    envelope.payload.configuration.settings[0].value = 9
    writeFileSync(tamperedPath, JSON.stringify(envelope))
    const rejected = await request(h.app).post('/api/updates/preflight').set(authHeaders(owner)).send({ packagePath: tamperedPath })
    expect(rejected.status).toBe(422)
    const afterRejected = await request(h.app).get('/api/mobile/reports/snapshot').set(bearer(token))
    expect(afterRejected.status).toBe(200)
    expect(afterRejected.body.sync.update.lastRejectedAt).toBeTruthy()
    expect(afterRejected.body.sync.update.lastAppliedPackage).toMatchObject({ packageId: 'mobile-sync-config', packageVersion: '1.0.0' })

    const pendingPkg = join(pkgDir, 'mobile-sync-pending.phup')
    writeFileSync(pendingPkg, buildSignedUpdatePackage({ ...pkgPayload, packageId: 'mobile-sync-pending', version: '1.0.1', configuration: { settings: [{ key: 'rx.retentionMonths', value: 25 }] } }, PRIVATE_KEY).buffer)
    const pendingPf = await request(h.app).post('/api/updates/preflight').set(authHeaders(owner)).send({ packagePath: pendingPkg })
    expect(pendingPf.status, JSON.stringify(pendingPf.body)).toBe(200)
    // A durable pending marker exists while an apply was interrupted (not actually applied here).
    writeFileSync(
      join(h.dir, UPDATE_PENDING_FILE),
      JSON.stringify({
        jobId: pendingPf.body.jobId,
        packageId: 'mobile-sync-pending',
        packageVersion: '1.0.1',
        packagePath: pendingPkg,
        packageSha256: pendingPf.body.summary.package.packageSha256,
        fromSchemaVersion: 20,
        toSchemaVersion: 20,
        backupRunId: applied.body.backup.runId,
        backupPath: applied.body.backup.path,
        backupSha256: applied.body.backup.sha256,
        startedAt: h.now().toISOString(),
        storeId: owner.body.store.id,
      }),
    )
    const withPending = await request(h.app).get('/api/mobile/reports/snapshot').set(bearer(token))
    expect(withPending.status, JSON.stringify(withPending.body)).toBe(200)
    expect(withPending.body.sync.update.pendingUpdate).toMatchObject({ jobId: pendingPf.body.jobId, packageId: 'mobile-sync-pending', packageVersion: '1.0.1' })
    expect(withPending.body.sync.update.activeJob).toMatchObject({ id: pendingPf.body.jobId, packageId: 'mobile-sync-pending', packageVersion: '1.0.1' })
    expect(withPending.body.sync.update.lastAppliedPackage).toMatchObject({ packageId: 'mobile-sync-config' })
    expect(withPending.body.sync.update.lastFailureAt).toBeNull()
    // Pending marker does not change business totals or write business rows.
    expect(withPending.body.sales.totalPaise).toBe(withUpdate.body.sales.totalPaise)
    rmSync(join(h.dir, UPDATE_PENDING_FILE), { force: true })
  })

  it('rejects expired/used/invalid pairing codes and expired tokens; deactivated or demoted owners lose mobile access immediately', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const owner = await login(h.app, DEMO.owner[0], DEMO.owner[1])
    const t0 = h.now()

    // Expired pairing code (5-minute TTL): code alone is not enough after expiry.
    const stale = await createPairing(h, owner)
    h.setNow(new Date(t0.getTime() + 5 * 60 * 1000 + 1))
    const expiredPair = await request(h.app).post('/api/mobile/pair').send({ code: stale.code, label: 'Late phone' })
    expect(expiredPair.status).toBe(410)
    expect(expiredPair.body.error.code).toBe('MOBILE_PAIRING_EXPIRED')
    expect(count(h.db, 'SELECT COUNT(*) FROM mobile_access_tokens')).toBe(0)
    h.setNow(t0)

    const valid = await pairPhone(h, owner, 'Owner phone')
    // Unknown token and tampered token are rejected without leaking anything.
    expect((await request(h.app).get('/api/mobile/reports/snapshot').set(bearer('phmob_not-a-real-token'))).status).toBe(401)
    expect((await request(h.app).get('/api/mobile/reports/snapshot').set({ Authorization: 'Bearer ' })).status).toBe(401)

    // Token expiry (12 h): no snapshot after the TTL.
    h.setNow(new Date(t0.getTime() + 12 * 60 * 60 * 1000 + 1))
    const expiredToken = await request(h.app).get('/api/mobile/reports/snapshot').set(bearer(valid.token))
    expect(expiredToken.status).toBe(401)
    expect(expiredToken.body.error.code).toBe('MOBILE_ACCESS_EXPIRED')
    h.setNow(t0)

    // Deactivating the owner invalidates the token immediately (and the owner session too).
    h.db.prepare("UPDATE users SET active = 0 WHERE username = 'owner'").run()
    const deactivated = await request(h.app).get('/api/mobile/reports/snapshot').set(bearer(valid.token))
    expect(deactivated.status).toBe(403)
    expect(deactivated.body.error.code).toBe('MOBILE_ACCESS_FORBIDDEN')
    expect((await request(h.app).get('/api/mobile/reports/snapshot').set(authHeaders(owner))).status).toBe(401)
    // A code created by an owner who became inactive cannot be exchanged either.
    h.db.prepare("UPDATE users SET active = 1 WHERE username = 'owner'").run()
    const beforeDemotion = await createPairing(h, owner)
    h.db.prepare("DELETE FROM user_roles WHERE user_id = (SELECT id FROM users WHERE username = 'owner') AND role = 'owner'").run()
    const demotedPair = await request(h.app).post('/api/mobile/pair').send({ code: beforeDemotion.code, label: 'Late phone' })
    expect(demotedPair.status).toBe(403)
    expect(demotedPair.body.error.code).toBe('MOBILE_PAIRING_FORBIDDEN')
    const demotedToken = await request(h.app).get('/api/mobile/reports/snapshot').set(bearer(valid.token))
    expect(demotedToken.status).toBe(403)
    expect(demotedToken.body.error.code).toBe('MOBILE_ACCESS_FORBIDDEN')
    expect((await request(h.app).get('/api/mobile/reports/snapshot').set(authHeaders(owner))).status).toBe(403)
  })
})
