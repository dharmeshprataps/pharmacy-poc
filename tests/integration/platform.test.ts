import { afterEach, describe, expect, it } from 'vitest'
import request from 'supertest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp } from '../../src/server/app'
import { withImmediate } from '../../src/server/db'
import { openDatabase, runMigrations } from '../../src/server/db'
import { createFirstRun, setupStatus } from '../../src/server/services/platform'
import { DEMO, authHeaders, login, makeHarness } from '../helpers/app'

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

const setupPayload = {
  store: {
    name: 'Test Chemist',
    address: '1 Test Road',
    state: 'Maharashtra',
    stateCode: '27',
    gstin: '27ABCDE1234F1Z5',
    gstMode: 'regular',
    drugLicenceNo: 'MH-TEST-01',
    drugLicenceExpiry: '2028-03-31',
    fiscalYearStart: '2026-04-01',
    fiscalYearEnd: '2027-03-31',
    businessDate: '2026-12-22',
  },
  owner: { username: 'testowner', displayName: 'Test Owner', password: 'TestOwner#2026' },
} as const


describe('ON-01 first-run setup and store configuration', () => {
  it('creates a store, owner, series and session; rejects invalid GST configuration', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pharmacy-setup-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const db = openDatabase(join(dir, 'pharmacy.db'))
    runMigrations(db)
    const app = createApp({ db, dataDir: dir })
    const status = await request(app).get('/api/setup/status')
    expect(status.body.needsSetup).toBe(true)

    const bad = await request(app).post('/api/setup').send({ ...setupPayload, store: { ...setupPayload.store, gstin: 'BAD' } })
    expect(bad.status).toBe(400)
    expect(bad.body.error.code).toBe('INVALID_GSTIN')
    expect(setupStatus(db).needsSetup).toBe(true)

    const ok = await request(app).post('/api/setup').send(setupPayload)
    expect(ok.status).toBe(200)
    expect(ok.body.user.roles).toEqual(['owner'])
    expect(ok.body.store.name).toBe('Test Chemist')
    const cookie = String(ok.headers['set-cookie']?.[0]).split(';')[0]
    const csrf = ok.body.csrfToken
    const store = await request(app).get('/api/store').set(authHeaders({ cookie }))
    expect(store.body.store.business_date).toBe('2026-12-22')
    expect(store.body.store.gstin).toBe('27ABCDE1234F1Z5')
    expect(store.body.invoiceSeries).toHaveLength(1)
    expect(store.body.invoiceSeries[0].prefix).toBe('INV')

    // Duplicate bootstrap must not reset or overwrite the live store.
    const again = await request(app).post('/api/setup').send(setupPayload)
    expect(again.status).toBe(409)
    expect(again.body.error.code).toBe('ALREADY_SETUP')
    db.close()
  })

  it('requires a valid GSTIN only for registered modes and validates fiscal boundaries', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pharmacy-setup-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const db = openDatabase(join(dir, 'pharmacy.db'))
    runMigrations(db)
    expect(() => createFirstRun(db, { ...setupPayload, store: { ...setupPayload.store, gstMode: 'unregistered' } }, new Date())).toThrow(/unregistered store/)
    expect(() => createFirstRun(db, { ...setupPayload, store: { ...setupPayload.store, fiscalYearEnd: '2026-12-31' } }, new Date())).toThrow(/fiscal/i)
    const ok = createFirstRun(db, { ...setupPayload, store: { ...setupPayload.store, gstMode: 'unregistered', gstin: null }, invoicePrefix: 'T' }, new Date())
    expect(ok.store.gst_mode).toBe('unregistered')
    db.close()
  })
})

describe('SYS-01/SYS-17 auth, sessions, role changes and audit', () => {
  it('enforces permissions, CSRF, lock/unlock and effective role changes', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const owner = await login(h.app, ...DEMO.owner)
    const cashier = await login(h.app, ...DEMO.cashier)

    // Direct requests are rejected at the API boundary.
    expect((await request(h.app).get('/api/users').set(authHeaders(cashier))).status).toBe(403)
    const noCsrf = await request(h.app).put('/api/store').set('Cookie', owner.cookie).send({ name: 'New Name' })
    expect(noCsrf.status).toBe(403)
    expect(noCsrf.body.error.code).toBe('FORBIDDEN')
    const updated = await request(h.app).put('/api/store').set(authHeaders(owner)).send({ name: 'Renamed Demo' })
    expect(updated.status).toBe(200)
    expect(updated.body.store.name).toBe('Renamed Demo')

    // Lock hides private data until the correct password is entered.
    expect((await request(h.app).post('/api/auth/lock').set(authHeaders(cashier)).send({})).status).toBe(200)
    expect((await request(h.app).get('/api/store').set(authHeaders(cashier))).body.error.code).toBe('SESSION_LOCKED')
    const lockedSession = await request(h.app).get('/api/auth/session').set('Cookie', cashier.cookie)
    expect(lockedSession.body).toMatchObject({ authenticated: false, locked: true })
    const wrongUnlock = await request(h.app).post('/api/auth/unlock').set('Cookie', cashier.cookie).send({ password: 'wrong-password' })
    expect(wrongUnlock.status).toBe(401)
    const unlock = await request(h.app).post('/api/auth/unlock').set('Cookie', cashier.cookie).send({ password: 'Cashier#2026' })
    expect(unlock.status).toBe(200)
    expect(unlock.body.authenticated).toBe(true)

    // Owner promotes cashier to pharmacist; the next request sees the new role.
    const users = await request(h.app).get('/api/users').set(authHeaders(owner))
    const cashierRow = users.body.items.find((u: { username: string }) => u.username === 'cashier')
    expect(cashierRow.roles).toEqual(['cashier'])
    const promote = await request(h.app)
      .patch(`/api/users/${cashierRow.id}/roles`)
      .set(authHeaders(owner))
      .send({ roles: ['cashier', 'pharmacist'] })
    expect(promote.status).toBe(200)
    const after = await request(h.app).get('/api/auth/session').set('Cookie', cashier.cookie)
    expect(after.body.user.roles).toEqual(expect.arrayContaining(['cashier', 'pharmacist']))
    expect(after.body.user.permissions).toEqual(expect.arrayContaining(['rx.verify']))

    const audit = await request(h.app).get('/api/audit').set(authHeaders(owner))
    expect(audit.status).toBe(200)
    const actions = audit.body.rows.map((r: { action: string }) => r.action)
    expect(actions).toEqual(expect.arrayContaining(['user.roles.updated', 'store.updated', 'auth.locked', 'auth.unlocked']))
    const roleEvent = audit.body.rows.find((r: { action: string }) => r.action === 'user.roles.updated')
    expect(roleEvent.before_json).toContain('cashier')
    expect(roleEvent.after_json).toContain('pharmacist')
    expect(JSON.stringify(audit.body)).not.toMatch(/passwordHash|password_hash/)
  })

  it('rejects wrong credentials, locks out repeated failures, and persists sessions after restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pharmacy-auth-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    let db = openDatabase(join(dir, 'pharmacy.db'))
    runMigrations(db)
    const { seedDemo } = await import('../../src/server/seed')
    seedDemo(db, { dataDir: dir, now: new Date('2026-12-22T09:00:00Z') })
    let app = createApp({ db, dataDir: dir, now: () => new Date('2026-12-22T09:00:00Z') })
    const ok = await login(app, ...DEMO.owner)
    // Closing and reopening the database must keep the same session valid.
    db.close()
    db = openDatabase(join(dir, 'pharmacy.db'))
    runMigrations(db)
    app = createApp({ db, dataDir: dir, now: () => new Date('2026-12-22T09:10:00Z') })
    expect((await request(app).get('/api/auth/session').set('Cookie', ok.cookie)).body.authenticated).toBe(true)

    for (let i = 0; i < 4; i++) {
      const bad = await request(app).post('/api/auth/login').send({ username: 'cashier', password: 'wrong-password' })
      expect(bad.status).toBe(401)
    }
    const fifth = await request(app).post('/api/auth/login').send({ username: 'cashier', password: 'wrong-password' })
    expect(fifth.status).toBe(423)
    expect(fifth.body.error.code).toBe('ACCOUNT_LOCKED')
    const locked = await request(app).post('/api/auth/login').send({ username: 'cashier', password: 'Cashier#2026' })
    expect(locked.status).toBe(423)
    db.close()
  })

  it('requires owner role, refuses last-owner removal and persists configuration across restart', async () => {
    const h = makeHarness()
    const owner = await login(h.app, ...DEMO.owner)
    const users = await request(h.app).get('/api/users').set(authHeaders(owner))
    const ownerRow = users.body.items.find((u: { username: string }) => u.username === 'owner')
    const result = await request(h.app).patch(`/api/users/${ownerRow.id}/roles`).set(authHeaders(owner)).send({ roles: ['cashier'] })
    expect(result.status).toBe(409)
    expect(result.body.error.code).toBe('LAST_OWNER')
    const changed = await request(h.app).put('/api/store').set(authHeaders(owner)).send({ businessDate: '2026-12-23', receiptWidth: '58mm' })
    expect(changed.status).toBe(200)
    expect(changed.body.store.business_date).toBe('2026-12-23')
    h.close({ keepData: true })
    const again = makeHarness({ dataDir: h.dir, seed: false })
    cleanups.push(again.close)
    expect(again.db.prepare('SELECT business_date FROM stores LIMIT 1').get()).toMatchObject({ business_date: '2026-12-23' })
  })
})

describe('Review hardening — audit input validation, store-scoped users and sync transactions', () => {
  it('defaults/clamps malformed audit pagination instead of returning a 500', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const owner = await login(h.app, ...DEMO.owner)
    const badLimit = await request(h.app).get('/api/audit?limit=abc&offset=nope').set(authHeaders(owner))
    expect(badLimit.status).toBe(200)
    expect(Array.isArray(badLimit.body.rows)).toBe(true)
    const huge = await request(h.app).get('/api/audit?limit=100000').set(authHeaders(owner))
    expect(huge.status).toBe(200)
    expect(huge.body.rows.length).toBeLessThanOrEqual(500)
  })

  it('lists only users with access to the caller store', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const owner = await login(h.app, ...DEMO.owner)
    const storeId = owner.body.user.storeId
    const now = h.now().toISOString()
    h.db.prepare("INSERT INTO stores(id, code, name, fiscal_year_start, fiscal_year_end, business_date, created_at, updated_at) VALUES ('store-other', 'OTHER', 'Other Store', '2026-04-01', '2027-03-31', '2026-12-22', ?, ?)").run(now, now)
    h.db.prepare("INSERT INTO users(id, username, display_name, password_hash, active, created_at, updated_at) VALUES ('user-other', 'outsider', 'Other Store User', 'x', 1, ?, ?)").run(now, now)
    h.db.prepare("INSERT INTO user_stores(user_id, store_id, created_at) VALUES ('user-other', 'store-other', ?)").run(now)
    h.db.prepare("INSERT INTO user_roles(user_id, store_id, role) VALUES ('user-other', 'store-other', 'owner')").run()
    const listed = await request(h.app).get('/api/users').set(authHeaders(owner))
    expect(listed.status).toBe(200)
    const usernames = listed.body.items.map((u: { username: string }) => u.username)
    expect(usernames).toContain('owner')
    expect(usernames).not.toContain('outsider')
    expect(usernames).not.toContain('counter2')
    // All returned rows are scoped to the active store.
    expect(listed.body.items.every((u: { storeIds: string[] }) => u.storeIds.includes(storeId))).toBe(true)
  })

  it('requires CSRF for lock and logout mutations when a session exists', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const owner = await login(h.app, ...DEMO.owner)
    const lockNoCsrf = await request(h.app).post('/api/auth/lock').set('Cookie', owner.cookie).send({})
    expect(lockNoCsrf.status).toBe(403)
    expect(lockNoCsrf.body.error.code).toBe('FORBIDDEN')
    expect((await request(h.app).get('/api/store').set('Cookie', owner.cookie)).status).toBe(200)
    const lockWithCsrf = await request(h.app).post('/api/auth/lock').set(authHeaders(owner)).send({})
    expect(lockWithCsrf.status).toBe(200)
    const logoutNoCsrf = await request(h.app).post('/api/auth/logout').set('Cookie', owner.cookie).send({})
    expect(logoutNoCsrf.status).toBe(403)
    // The session is still active after the rejected logout; a correctly signed logout revokes it.
    expect((await request(h.app).get('/api/auth/session').set('Cookie', owner.cookie)).body.authenticated).toBe(false) // locked at this point
    const unlock = await request(h.app).post('/api/auth/unlock').set('Cookie', owner.cookie).send({ password: 'Owner#2026' })
    expect(unlock.status).toBe(200)
    const logoutWithCsrf = await request(h.app).post('/api/auth/logout').set(authHeaders(owner)).send({})
    expect(logoutWithCsrf.status).toBe(200)
    expect((await request(h.app).get('/api/auth/session').set('Cookie', owner.cookie)).body.authenticated).toBe(false)
  })

  it('rejects async callbacks in withImmediate so a transaction cannot commit before awaited work', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    expect(() => withImmediate(h.db, (async () => 1) as unknown as () => number)).toThrow(/synchronous/i)
    // The failed transaction rolled back; normal writes still work.
    const owner = await login(h.app, ...DEMO.owner)
    const ok = await request(h.app).put('/api/store').set(authHeaders(owner)).send({ phone: '020-7777-0000' })
    expect(ok.status).toBe(200)
    expect(h.db.prepare('SELECT phone FROM stores WHERE id = ?').get(owner.body.user.storeId)).toMatchObject({ phone: '020-7777-0000' })
  })
})

describe('SYS-04 audit immutability', () => {
  it('rejects updates and deletes of audit rows at the database layer', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const owner = await login(h.app, ...DEMO.owner)
    await request(h.app).put('/api/store').set(authHeaders(owner)).send({ phone: '020-1234-0000' })
    const row = h.db.prepare('SELECT id FROM audit_events LIMIT 1').get() as { id: string }
    expect(() => h.db.prepare('UPDATE audit_events SET action = ? WHERE id = ?').run('tampered', row.id)).toThrow(/append-only/)
    expect(() => h.db.prepare('DELETE FROM audit_events WHERE id = ?').run(row.id)).toThrow(/append-only/)
  })
})
