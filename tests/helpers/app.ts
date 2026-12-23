import request from 'supertest'
import type { Express } from 'express'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase, runMigrations, type Db } from '../../src/server/db'
import { createApp } from '../../src/server/app'
import type { ExternalGateway, OutboxPolicy } from '../../src/server/services/outbox'
import { seedDemo } from '../../src/server/seed'

export interface TestHarness {
  app: Express
  db: Db
  dir: string
  now: () => Date
  setNow: (d: Date) => void
  close: (opts?: { keepData?: boolean }) => void
}

export function makeHarness(
  options: {
    seed?: boolean
    now?: Date
    dataDir?: string
    listenHost?: string
    listenPort?: number
    networkInterfaces?: () => NodeJS.Dict<import('node:os').NetworkInterfaceInfo[]>
    /** Injectable free-space probe for backup/restore disk-precheck tests. */
    backupFreeBytes?: (dir: string) => number | null
    /** SYS-16 external-service gateway + outbox retry/timeout policy. */
    externalGateway?: ExternalGateway
    outboxPolicy?: Partial<OutboxPolicy>
    updateTrustAnchors?: readonly import('../../src/server/services/update-trust').UpdateTrustAnchor[]
  } = {},
): TestHarness {
  const dir = options.dataDir ?? mkdtempSync(join(tmpdir(), 'pharmacy-test-'))
  let current = options.now ?? new Date('2026-12-22T09:00:00.000Z')
  const db = openDatabase(join(dir, 'pharmacy.db'))
  runMigrations(db)
  if (options.seed !== false) seedDemo(db, { dataDir: dir, now: current })
  const app = createApp({
    db,
    dataDir: dir,
    now: () => current,
    listenHost: options.listenHost,
    listenPort: options.listenPort,
    networkInterfaces: options.networkInterfaces,
    backupFreeBytes: options.backupFreeBytes,
    externalGateway: options.externalGateway,
    outboxPolicy: options.outboxPolicy,
    updateTrustAnchors: options.updateTrustAnchors,
  })
  return {
    app,
    db,
    dir,
    now: () => current,
    setNow: (d: Date) => {
      current = d
    },
    close: (opts?: { keepData?: boolean }) => {
      try {
        db.close()
      } catch {}
      if (!opts?.keepData) rmSync(dir, { recursive: true, force: true })
    },
  }
}

export interface LoginBody {
  user: { id: string; username: string; storeId: string; roles: string[]; permissions: string[] }
  csrfToken: string
  store: { id: string; name: string; businessDate: string }
  [key: string]: unknown
}

export async function login(app: Express, username: string, password: string): Promise<{ cookie: string; csrf: string; body: LoginBody }> {
  const res = await request(app).post('/api/auth/login').send({ username, password })
  if (res.status !== 200) throw new Error(`login failed for ${username}: ${res.status} ${JSON.stringify(res.body)}`)
  const cookie = String(res.headers['set-cookie']?.[0] ?? '').split(';')[0]
  return { cookie, csrf: res.body.csrfToken, body: res.body }
}

export function authHeaders(session: { cookie: string; csrf?: string }): Record<string, string> {
  return { Cookie: session.cookie, ...(session.csrf ? { 'X-CSRF-Token': session.csrf } : {}) }
}

export const DEMO = {
  owner: ['owner', 'Owner#2026'] as const,
  pharmacist: ['pharmacist', 'Pharmacist#2026'] as const,
  cashier: ['cashier', 'Cashier#2026'] as const,
  stock: ['stockclerk', 'Stock#2026'] as const,
  accountant: ['accountant', 'Accountant#2026'] as const,
}
