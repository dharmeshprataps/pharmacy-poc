/**
 * SYS-07 (#77) — optional mobile owner reports and sync status.
 *
 * Read-only owner snapshot for a phone on the same local network as the shop
 * PC. Two small additive tables (migration v16) hold only pairing codes and
 * mobile access tokens (hashes, never plaintext):
 *
 *   owner desktop → POST /api/mobile/pairing  → 8-char single-use code (5 min)
 *   phone         → POST /api/mobile/pair     → read-only bearer token (12 h)
 *   phone         → GET  /api/mobile/reports/snapshot → this snapshot
 *
 * The snapshot reuses the authoritative dashboard + inventory reports and the
 * backup/update status services, so the mobile totals are the same numbers as
 * the desktop (never a second calculation). There is no cloud, no push and no
 * business-data write path: mobile tokens are only accepted by the GET snapshot;
 * the only columns touched are the token's last_used_at / last_synced_at sync
 * telemetry. Writes stay on the authoritative desktop.
 *
 * Security: token is stored only as sha256; bound to one store; expires after
 * MOBILE_TOKEN_TTL_MS; revocation is immediate; the pairing owner must still be
 * an active owner holding `report.mobile` (owner-only permission) for a token to
 * work. A deactivated owner, removed role, revoked token or expired token gets
 * 401/403 and no snapshot.
 */
import { randomBytes } from 'node:crypto'
import { AppError, badRequest, conflict, forbidden, notFound } from '../../shared/errors'
import { listPermissions, permissionsForRoles, type Permission, type Role } from '../../shared/permissions'
import { newId, sha256Hex, withImmediate } from '../db'
import { writeAudit } from '../audit'
import { assertPermission, businessDate, type Actor, type ServiceContext } from '../context'
import { rolesForUserStore } from '../auth'
import { getBackupStatus } from './backup'
import { getPairingInfo, type PairingInfo } from './pairing-info'
import { dashboardReport, inventoryReport } from './reports'
import { getUpdateStatusForReport } from './updates'

export const MOBILE_REPORTS_PATH = '/m'
export const MOBILE_SNAPSHOT_SCHEMA = 'pharmacy-mobile-owner-snapshot'
export const MOBILE_SNAPSHOT_SCHEMA_VERSION = 1
export const MOBILE_PAIRING_CODE_TTL_MS = 5 * 60 * 1000
export const MOBILE_TOKEN_TTL_MS = 12 * 60 * 60 * 1000
export const MOBILE_PAIRING_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
export const MOBILE_LABEL_MAX = 60
/** The narrow read-only permission set a verified mobile token may exercise. */
export const MOBILE_READ_PERMISSIONS: readonly Permission[] = [
  'report.mobile',
  'report.dashboard',
  'report.financial',
  'report.inventory',
]

/**
 * SYS-07 least privilege (permission intersection): a phone token may only carry
 * read-only permissions that its creating owner still effectively has right now.
 * If a role/permission change removes one (or a custom role never had it), the
 * token loses it on the next request; without `report.mobile` the token is
 * refused outright by `mobileAccessAllowed`. The token can never gain a
 * permission the owner lacks (e.g. `updates.apply`) nor any mutating permission
 * (the allow-list contains read-only report permissions only).
 */
export function mobilePermissionsForOwner(ownerEffective: ReadonlySet<Permission>): Set<Permission> {
  const out = new Set<Permission>()
  // Without the owner-only report.mobile permission there is no mobile token
  // access at all (mobileAccessAllowed refuses first); the intersection is empty.
  if (!ownerEffective.has('report.mobile')) return out
  for (const permission of MOBILE_READ_PERMISSIONS) {
    if (ownerEffective.has(permission)) out.add(permission)
  }
  return out
}

interface MobileTokenRow {
  id: string
  store_id: string
  token_hash: string
  label: string
  created_by: string
  created_at: string
  expires_at: string
  last_used_at: string | null
  last_synced_at: string | null
  revoked_at: string | null
  revoked_by: string | null
  pairing_challenge_id: string | null
}

interface PairingChallengeRow {
  id: string
  store_id: string
  code_hash: string
  expires_at: string
  used_at: string | null
  token_id: string | null
  created_by: string
  created_at: string
}

interface UserRow {
  id: string
  username: string
  display_name: string
  active: number
}

function mobileCodeHash(code: string): string {
  return sha256Hex(`pharmacy-mobile-pair:${code}`)
}
function tokenHash(token: string): string {
  return sha256Hex(`pharmacy-mobile-token:${token}`)
}
function randomPairingCode(): string {
  let code = ''
  const bytes = randomBytes(8)
  for (let i = 0; i < 8; i++) code += MOBILE_PAIRING_CODE_ALPHABET[bytes[i]! % MOBILE_PAIRING_CODE_ALPHABET.length]
  return code
}
function isIsoDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00.000Z`)) && new Date(`${value}T00:00:00.000Z`).toISOString().slice(0, 10) === value
}
function iso(now: Date): string {
  return now.toISOString()
}

/** True when this user still has active owner-level mobile-report access in the store. */
function mobileAccessAllowed(db: ServiceContext['db'], userId: string, storeId: string): { user: UserRow; roles: Role[] } | null {
  const user = db.prepare('SELECT id, username, display_name, active FROM users WHERE id = ?').get(userId) as UserRow | undefined
  if (!user || !user.active) return null
  const membership = db.prepare('SELECT 1 AS ok FROM user_stores WHERE user_id = ? AND store_id = ?').get(userId, storeId)
  if (!membership) return null
  const roles = rolesForUserStore(db, userId, storeId)
  if (!permissionsForRoles(roles).has('report.mobile')) return null
  return { user, roles }
}

function publicToken(row: MobileTokenRow, now: Date, names: { created?: string | null; revoked?: string | null } = {}): Record<string, unknown> {
  const expired = Date.parse(row.expires_at) <= now.getTime()
  return {
    id: row.id,
    label: row.label,
    storeId: row.store_id,
    createdAt: row.created_at,
    createdBy: row.created_by,
    createdByName: names.created ?? null,
    expiresAt: row.expires_at,
    lastUsedAt: row.last_used_at,
    lastSyncedAt: row.last_synced_at,
    revokedAt: row.revoked_at,
    revokedBy: row.revoked_by,
    revokedByName: names.revoked ?? null,
    active: row.revoked_at === null && !expired,
    expired,
  }
}

export interface MobilePairingResult {
  challengeId: string
  code: string
  expiresAt: string
  ttlSeconds: number
  storeId: string
  storeName: string
  path: string
  mobileUrl: string
  loopbackUrl: string
  lanReachable: boolean
  needsRestart: boolean | null
  warning: string | null
  restartHint: string | null
}

export interface MobilePairingOptions {
  listenHost?: string
  listenPort?: number
  networkInterfaces?: () => NodeJS.Dict<import('node:os').NetworkInterfaceInfo[]>
}

/** Owner desktop: create a short-lived single-use pairing code (plaintext returned once; hash stored). */
export function createMobilePairing(ctx: ServiceContext, options: MobilePairingOptions = {}): MobilePairingResult {
  assertPermission(ctx, 'report.mobile')
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const now = ctx.now()
  const store = db.prepare('SELECT id, name FROM stores WHERE id = ?').get(storeId) as { id: string; name: string } | undefined
  if (!store) throw notFound('Store')
  const expiresAt = new Date(now.getTime() + MOBILE_PAIRING_CODE_TTL_MS).toISOString()

  let pairingInfo: PairingInfo | null = null
  try {
    pairingInfo = getPairingInfo(ctx, { listenHost: options.listenHost, listenPort: options.listenPort, interfaces: options.networkInterfaces })
  } catch {
    pairingInfo = null
  }

  const result = withImmediate(db, () => {
    let code = ''
    let challengeId = newId()
    for (let attempt = 0; attempt < 8; attempt++) {
      code = randomPairingCode()
      const hash = mobileCodeHash(code)
      const existing = db.prepare('SELECT id FROM mobile_pairing_challenges WHERE code_hash = ?').get(hash)
      if (existing) continue
      challengeId = newId()
      db.prepare('INSERT INTO mobile_pairing_challenges(id, store_id, code_hash, expires_at, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
        challengeId,
        storeId,
        hash,
        expiresAt,
        ctx.actor.userId,
        now.toISOString(),
      )
      break
    }
    if (!code) throw new AppError(500, 'MOBILE_PAIRING_CODE_GENERATION_FAILED', 'Could not allocate a unique pairing code; retry.')
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'mobile.pairing.created',
      entityType: 'mobile_pairing_challenge',
      entityId: challengeId,
      metadata: { expiresAt },
      now,
    })
    return { challengeId, code }
  })

  const mobileUrl = pairingInfo?.recommended?.url ? `${pairingInfo.recommended.url}${MOBILE_REPORTS_PATH}` : pairingInfo ? `${pairingInfo.loopback.url}${MOBILE_REPORTS_PATH}` : MOBILE_REPORTS_PATH
  return {
    challengeId: result.challengeId,
    code: result.code,
    expiresAt,
    ttlSeconds: MOBILE_PAIRING_CODE_TTL_MS / 1000,
    storeId,
    storeName: store.name,
    path: MOBILE_REPORTS_PATH,
    mobileUrl,
    loopbackUrl: pairingInfo ? `${pairingInfo.loopback.url}${MOBILE_REPORTS_PATH}` : MOBILE_REPORTS_PATH,
    lanReachable: pairingInfo?.bind.lanReachable ?? false,
    needsRestart: pairingInfo?.needsRestart ?? null,
    warning: pairingInfo?.warning ?? null,
    restartHint: pairingInfo?.restartHint ?? null,
  }
}

export interface PairMobileInput {
  code: string
  label?: string
}

export interface PairMobileResult {
  token: string
  tokenId: string
  storeId: string
  storeName: string
  label: string
  createdAt: string
  expiresAt: string
  path: string
}

/** Public pairing exchange: a valid unused unexpired code becomes a read-only bearer token (shown once). */
export function pairMobileDevice(db: ServiceContext['db'], now: Date, input: PairMobileInput): PairMobileResult {
  const code = String(input?.code ?? '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '')
  if (!/^[A-Z0-9]{6,12}$/.test(code)) throw badRequest('MOBILE_PAIRING_INVALID', 'Enter the 8-character pairing code shown on the shop PC.')
  const label = String(input?.label ?? '').trim() || 'Owner phone'
  if (label.length < 1 || label.length > MOBILE_LABEL_MAX) throw badRequest('VALIDATION_ERROR', `Device label must be 1–${MOBILE_LABEL_MAX} characters.`)

  return withImmediate(db, () => {
    const challenge = db.prepare('SELECT * FROM mobile_pairing_challenges WHERE code_hash = ?').get(mobileCodeHash(code)) as PairingChallengeRow | undefined
    if (!challenge) throw badRequest('MOBILE_PAIRING_INVALID', 'That pairing code is not valid. Generate a new code on the shop PC.')
    if (challenge.used_at) throw conflict('MOBILE_PAIRING_USED', 'That pairing code has already been used. Generate a new code on the shop PC.')
    if (Date.parse(challenge.expires_at) <= now.getTime()) {
      throw new AppError(410, 'MOBILE_PAIRING_EXPIRED', 'That pairing code has expired (codes last 5 minutes). Generate a new code on the shop PC.')
    }
    const access = mobileAccessAllowed(db, challenge.created_by, challenge.store_id)
    if (!access) {
      throw new AppError(403, 'MOBILE_PAIRING_FORBIDDEN', 'The owner account that created this code no longer has mobile report access. Ask an active owner to generate a new code.')
    }
    const store = db.prepare('SELECT id, name FROM stores WHERE id = ?').get(challenge.store_id) as { id: string; name: string } | undefined
    if (!store) throw notFound('Store')

    const token = `phmob_${randomBytes(32).toString('base64url')}`
    const tokenId = newId()
    const nowIso = iso(now)
    const expiresAt = new Date(now.getTime() + MOBILE_TOKEN_TTL_MS).toISOString()
    db.prepare(
      `INSERT INTO mobile_access_tokens(id, store_id, token_hash, label, created_by, created_at, expires_at, pairing_challenge_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(tokenId, challenge.store_id, tokenHash(token), label, challenge.created_by, nowIso, expiresAt, challenge.id)
    db.prepare('UPDATE mobile_pairing_challenges SET used_at = ?, token_id = ? WHERE id = ?').run(nowIso, tokenId, challenge.id)
    writeAudit(db, {
      storeId: challenge.store_id,
      actorUserId: challenge.created_by,
      action: 'mobile.paired',
      entityType: 'mobile_access_token',
      entityId: tokenId,
      metadata: { label, expiresAt, pairingChallengeId: challenge.id, readOnly: true },
      now,
    })
    return { token, tokenId, storeId: store.id, storeName: store.name, label, createdAt: nowIso, expiresAt, path: MOBILE_REPORTS_PATH }
  })
}

export interface MobileDevicesResult {
  items: Array<Record<string, unknown>>
  pendingPairings: number
  lastSyncedAt: string | null
  generatedAt: string
  tokenTtlSeconds: number
  pairingCodeTtlSeconds: number
}

/** Owner desktop: list paired phones, last sync telemetry and pending pairing codes (hashes never exposed). */
export function listMobileDevices(ctx: ServiceContext): MobileDevicesResult {
  assertPermission(ctx, 'report.mobile')
  const now = ctx.now()
  const rows = ctx.db
    .prepare(
      `SELECT t.*, u.display_name AS created_by_name, ru.display_name AS revoked_by_name
       FROM mobile_access_tokens t
       LEFT JOIN users u ON u.id = t.created_by
       LEFT JOIN users ru ON ru.id = t.revoked_by
       WHERE t.store_id = ?
       ORDER BY t.created_at DESC, t.rowid DESC`,
    )
    .all(ctx.actor.storeId) as unknown as Array<MobileTokenRow & { created_by_name: string | null; revoked_by_name: string | null }>
  const pending = ctx.db
    .prepare('SELECT COUNT(*) AS c FROM mobile_pairing_challenges WHERE store_id = ? AND used_at IS NULL AND expires_at > ?')
    .get(ctx.actor.storeId, now.toISOString()) as { c: number }
  const lastSyncedAt = rows.reduce<string | null>((latest, row) => (row.last_synced_at && (!latest || row.last_synced_at > latest) ? row.last_synced_at : latest), null)
  return {
    items: rows.map((row) => publicToken(row, now, { created: row.created_by_name, revoked: row.revoked_by_name })),
    pendingPairings: pending.c,
    lastSyncedAt,
    generatedAt: now.toISOString(),
    tokenTtlSeconds: MOBILE_TOKEN_TTL_MS / 1000,
    pairingCodeTtlSeconds: MOBILE_PAIRING_CODE_TTL_MS / 1000,
  }
}

/** Owner desktop: revoke a paired phone immediately (idempotent). */
export function revokeMobileDevice(ctx: ServiceContext, tokenId: string): Record<string, unknown> {
  assertPermission(ctx, 'report.mobile')
  const now = ctx.now()
  return withImmediate(ctx.db, () => {
    const row = ctx.db.prepare('SELECT * FROM mobile_access_tokens WHERE id = ? AND store_id = ?').get(tokenId, ctx.actor.storeId) as MobileTokenRow | undefined
    if (!row) throw notFound('Paired device')
    if (row.revoked_at) return publicToken(row, now)
    ctx.db.prepare('UPDATE mobile_access_tokens SET revoked_at = ?, revoked_by = ? WHERE id = ? AND store_id = ?').run(now.toISOString(), ctx.actor.userId, tokenId, ctx.actor.storeId)
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'mobile.revoked',
      entityType: 'mobile_access_token',
      entityId: tokenId,
      before: { label: row.label, lastSyncedAt: row.last_synced_at },
      metadata: { readOnly: true },
      now,
    })
    const updated = ctx.db.prepare('SELECT * FROM mobile_access_tokens WHERE id = ?').get(tokenId) as unknown as MobileTokenRow
    return publicToken(updated, now)
  })
}

export interface MobileTokenContext {
  ctx: ServiceContext
  token: MobileTokenRow
}

/**
 * Resolve an `Authorization: Bearer phmob_…` token to a narrow read-only
 * ServiceContext for the snapshot GET. Throws stable 401/403 codes (never leaks
 * whether a token existed for another store).
 */
export function mobileContextFromToken(db: ServiceContext['db'], now: Date, dataDir: string, requestId: string, rawToken: string | undefined): MobileTokenContext {
  const raw = String(rawToken ?? '').trim()
  if (!raw) throw new AppError(401, 'MOBILE_ACCESS_REQUIRED', 'Pair this phone with a code from the shop PC, or sign in as the owner.')
  const row = db.prepare('SELECT * FROM mobile_access_tokens WHERE token_hash = ?').get(tokenHash(raw)) as MobileTokenRow | undefined
  if (!row) throw new AppError(401, 'MOBILE_ACCESS_INVALID', 'This mobile pairing is not valid. Ask the owner to generate a new pairing code on the shop PC.')
  if (row.revoked_at) throw new AppError(401, 'MOBILE_ACCESS_REVOKED', 'Mobile access for this device was revoked by the owner. Ask the owner to pair it again.')
  if (Date.parse(row.expires_at) <= now.getTime()) throw new AppError(401, 'MOBILE_ACCESS_EXPIRED', 'This mobile pairing has expired. Ask the owner to generate a new pairing code on the shop PC.')
  const store = db.prepare('SELECT id FROM stores WHERE id = ?').get(row.store_id)
  if (!store) throw new AppError(401, 'MOBILE_ACCESS_INVALID', 'The store for this mobile pairing is not available.')
  const access = mobileAccessAllowed(db, row.created_by, row.store_id)
  if (!access) {
    throw new AppError(403, 'MOBILE_ACCESS_FORBIDDEN', 'The owner account for this pairing is no longer active or no longer has mobile report access. Ask an active owner to pair again.')
  }
  // Least privilege + intersection: only read-only mobile permissions the owner
  // still effectively holds (never a write/mutating permission, never more than
  // the owner's current roles grant). `report.mobile` is guaranteed by
  // mobileAccessAllowed above; every other entry is filtered by the effective set.
  const permissions = mobilePermissionsForOwner(permissionsForRoles(access.roles))
  if (!permissions.has('report.mobile')) {
    throw new AppError(403, 'MOBILE_ACCESS_FORBIDDEN', 'The owner account for this pairing no longer has mobile report access. Ask an active owner to pair again.')
  }
  const actor: Actor = {
    userId: access.user.id,
    username: access.user.username,
    displayName: access.user.display_name,
    storeId: row.store_id,
    roles: access.roles,
    permissions,
    sessionId: `mobile:${row.id}`,
  }
  return { ctx: { db, actor, now: () => now, requestId, dataDir }, token: row }
}

/** Sync telemetry only: record that this paired phone just fetched a snapshot. */
export function recordMobileSync(db: ServiceContext['db'], tokenId: string, now: Date): void {
  db.prepare('UPDATE mobile_access_tokens SET last_used_at = ?, last_synced_at = ? WHERE id = ?').run(now.toISOString(), now.toISOString(), tokenId)
}

export interface MobileSnapshotInput {
  date?: string
}

/**
 * Read-only owner snapshot: daily sales/collections/dues, stock summary, pending
 * acknowledgements and sync status (last backup, last update, as-of). Reuses
 * dashboardReport + inventoryReport + getBackupStatus + getUpdateStatusForReport so the
 * mobile totals are the authoritative desktop numbers.
 */
export function getMobileSnapshot(ctx: ServiceContext, input: MobileSnapshotInput = {}): Record<string, unknown> {
  assertPermission(ctx, 'report.mobile')
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const now = ctx.now()
  const business = businessDate(ctx)
  const date = input.date ?? business
  if (!isIsoDate(date)) throw badRequest('INVALID_DATE', 'date must be a real ISO date (YYYY-MM-DD)')
  if (date > business) throw badRequest('INVALID_DATE', `date cannot be after the current business date (${business})`)

  const dashboard = dashboardReport(ctx, { date }) as Record<string, any>
  const inventory = inventoryReport(ctx, { asOf: date }) as Record<string, any>
  const backup = getBackupStatus({ db, dataDir: ctx.dataDir, storeId, now })
  const update = getUpdateStatusForReport(ctx)
  const store = dashboard.store as Record<string, any>

  const aggregate = db
    .prepare(
      `SELECT MAX(ts) AS v FROM (
         SELECT MAX(created_at) AS ts FROM sales WHERE store_id = ?
         UNION ALL SELECT MAX(created_at) AS ts FROM stock_movements WHERE store_id = ?
         UNION ALL SELECT MAX(created_at) AS ts FROM payments WHERE store_id = ?
       )`,
    )
    .get(storeId, storeId, storeId) as { v: string | null } | undefined

  const expiry = dashboard.expiryActions as { expired: { lots: number; qtyBase: number }; expiringWithin30: { lots: number; qtyBase: number } }
  const dues = dashboard.dues as { supplier: Record<string, any>; customer: Record<string, any> }
  const sales = dashboard.sales as Record<string, number>
  const collections = dashboard.collections as Record<string, any>

  return {
    schema: MOBILE_SNAPSHOT_SCHEMA,
    schemaVersion: MOBILE_SNAPSHOT_SCHEMA_VERSION,
    readOnly: true,
    generatedAt: now.toISOString(),
    asOf: date,
    businessDate: business,
    currency: 'INR',
    store: {
      id: storeId,
      code: store?.code ?? null,
      name: store?.name ?? null,
      stateCode: store?.stateCode ?? store?.state_code ?? null,
      gstin: store?.gstin ?? null,
      businessDate: business,
    },
    sales: {
      count: sales.count,
      grossPaise: sales.grossPaise,
      discountPaise: sales.discountPaise,
      taxablePaise: sales.taxablePaise,
      taxPaise: sales.taxPaise,
      totalPaise: sales.totalPaise,
      cogsPaise: sales.cogsPaise,
    },
    collections: {
      totalPaise: collections.totalPaise,
      confirmedTenderCollectionsPaise: collections.confirmedTenderCollectionsPaise,
      customerPaymentsPaise: collections.customerPaymentsPaise,
      customerPaymentCount: collections.customerPaymentCount,
      creditIsNotCollection: true,
    },
    dues: {
      supplierTotalPaise: dues.supplier.totalPaise,
      customerTotalPaise: dues.customer.totalPaise,
      supplier: { totalPaise: dues.supplier.totalPaise, partiesWithDues: dues.supplier.partiesWithDues, reconciles: dues.supplier.reconciles },
      customer: { totalPaise: dues.customer.totalPaise, partiesWithDues: dues.customer.partiesWithDues, reconciles: dues.customer.reconciles },
      asOf: date,
    },
    stock: {
      asOf: date,
      lots: inventory.totals?.lots ?? 0,
      totalQtyBase: inventory.totals?.qtyBase ?? 0,
      totalCostValuePaise: inventory.totals?.costValuePaise ?? 0,
      saleableQtyBase: inventory.totals?.saleableQtyBase ?? 0,
      saleableValuePaise: inventory.totals?.saleableValuePaise ?? 0,
      quarantinedQtyBase: inventory.totals?.quarantinedQtyBase ?? 0,
      quarantinedValuePaise: inventory.totals?.quarantinedValuePaise ?? 0,
      skuCount: Array.isArray(inventory.skuSummary) ? inventory.skuSummary.length : 0,
    },
    pending: {
      varianceAcknowledgements: dashboard.pendingVarianceAcknowledgements?.count ?? 0,
      pendingDigitalCount: dashboard.pendingDigital?.count ?? 0,
      pendingDigitalPaise: dashboard.pendingDigital?.amountPaise ?? 0,
      openShortages: dashboard.openShortages?.count ?? 0,
      openClaims: dashboard.openClaims?.count ?? 0,
      expiredLots: expiry?.expired?.lots ?? 0,
      expiringWithin30Lots: expiry?.expiringWithin30?.lots ?? 0,
      openShift: dashboard.openShift ? { open: true, openedAt: dashboard.openShift.openedAt ?? null } : { open: false, openedAt: null },
    },
    sync: {
      generatedAt: now.toISOString(),
      dataThrough: aggregate?.v ?? null,
      asOf: date,
      businessDate: business,
      backup: {
        configured: backup.passphraseConfigured && backup.destination.configured,
        ok: backup.ok,
        lastSuccessAt: backup.lastSuccess ? backup.lastSuccess.finishedAt ?? backup.lastSuccess.startedAt ?? null : null,
        lastSuccessKind: backup.lastSuccess ? backup.lastSuccess.kind : null,
        lastFailureAt: backup.lastFailure ? backup.lastFailure.finishedAt ?? backup.lastFailure.startedAt ?? null : null,
        lastFailureCode: backup.lastFailure ? backup.lastFailure.errorCode : null,
        pendingRestore: backup.pendingRestore ? { requestedAt: (backup.pendingRestore as { requestedAt?: string }).requestedAt ?? null } : null,
        schedule: backup.schedule,
        warnings: backup.warnings.map((warning) => ({ code: warning.code, severity: warning.severity, message: warning.message })),
      },
      update: {
        appVersion: update.appVersion,
        schemaVersion: update.schemaVersion,
        lastAppliedAt: update.lastApplied ? update.lastApplied.finishedAt ?? update.lastApplied.createdAt : null,
        lastAppliedPackage: update.lastApplied ? { packageId: update.lastApplied.packageId, packageVersion: update.lastApplied.packageVersion, toSchemaVersion: update.lastApplied.toSchemaVersion } : null,
        lastFailureAt: update.lastFailed ? update.lastFailed.finishedAt ?? update.lastFailed.createdAt : null,
        lastRejectedAt: update.lastRejected ? update.lastRejected.finishedAt ?? update.lastRejected.createdAt : null,
        pendingUpdate: update.pendingUpdate ? { jobId: update.pendingUpdate.jobId, packageId: update.pendingUpdate.packageId, packageVersion: update.pendingUpdate.packageVersion, startedAt: update.pendingUpdate.startedAt } : null,
        activeJob: update.activeJob ? { id: update.activeJob.id, status: update.activeJob.status, packageId: update.activeJob.packageId, packageVersion: update.activeJob.packageVersion } : null,
      },
    },
    access: {
      mode: ctx.actor.sessionId.startsWith('mobile:') ? 'mobile-token' : 'owner-session',
      displayName: ctx.actor.displayName,
      readOnly: true,
    },
    readOnlyNotice: 'Read-only owner snapshot. Sales, stock, payments and settings are changed only on the shop PC. Pull to refresh; no business data is written by this view.',
  }
}
