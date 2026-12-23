/**
 * SYS-15 — signed, versioned offline updates and safe migrations.
 *
 * Flow (owner only, `updates.apply`):
 *   1. preflight: read the `.phup` from local disk/USB, verify the Ed25519
 *      signature against the compiled-in vendor trust anchor, validate the
 *      payload/schema, check app + database compatibility, reject duplicates,
 *      then **dry-run the whole update on a `VACUUM INTO` copy of the live
 *      database** (migrations + catalogue services + configuration + the
 *      reconciliation invariants). Nothing in the live database is changed.
 *   2. apply: re-read and re-verify the package (it must be byte-identical to
 *      preflight), re-check compatibility, re-run the dry-run, create a
 *      consistent encrypted **pre-update backup** through the SYS-14 backup
 *      service, write a durable `update-pending.json` marker, then apply all
 *      changes in ONE `BEGIN IMMEDIATE` transaction: package migrations
 *      (recorded in `schema_migrations`), catalogue products/rules through the
 *      normal catalog services, allow-listed configuration settings. Before
 *      commit the transaction re-runs reconciliation and verifies historic
 *      tables are unchanged. Any error rolls the whole transaction back.
 *   3. recovery on next start (`reconcileUpdateState`): the job row + marker
 *      say whether the transaction committed. Because the job's `applied`
 *      status is written in the same transaction as the data, a non-applied
 *      job means SQLite rolled back; the job is marked `rolled_back`, a
 *      failed outcome row is recorded, and the pre-update backup path is kept.
 *      An applied job with a leftover marker is simply cleaned up.
 *
 * Rollback plan: a failed/interrupted apply is automatically rolled back by
 * SQLite. To undo a *successful* update, restore the pre-update backup through
 * Settings → Backup & restore (the backup service accepts archives from the
 * app schema baseline up to the current database schema).
 */
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Db } from '../db'
import { newId, sha256Hex, withImmediate } from '../db'
import type { ServiceContext } from '../context'
import { assertPermission } from '../context'
import { AppError, badRequest, forbidden } from '../../shared/errors'
import { writeAudit } from '../audit'
import {
  APP_VERSION,
  computeReconciliation,
  countAllTables,
  createBackup,
  getBackupSettings,
  getPassphraseState,
  getPendingRestoreInfo,
  latestSchemaVersion,
  schemaVersionOf,
  type BackupRunResult,
} from './backup'
import {
  MAX_UPDATE_PACKAGE_BYTES,
  UPDATABLE_SETTINGS,
  UPDATE_CONFIRMATION_PHRASE,
  UpdatePackageError,
  parseUpdatePackage,
  summarizeUpdatePackage,
  validateMigrationSql,
  validateUpdateCompatibility,
  type ParsedUpdatePackage,
  type UpdatePackagePayload,
  type UpdatePlan,
} from './update-package'
import { DEFAULT_UPDATE_TRUST_ANCHORS, type UpdateTrustAnchor } from './update-trust'
import { createProduct, createProductRule } from './catalog'
import { setStoreSetting } from './platform'
import { updateAnchorFingerprint } from './update-package'

export const UPDATE_PENDING_FILE = 'update-pending.json'
export const UPDATE_PREFLIGHT_TTL_MS = 30 * 60 * 1000
export const UPDATE_RECENT_JOBS = 15
export const UPDATE_ROLLBACK_GUIDANCE =
  'To undo a successful update, restore the pre-update backup through Settings → Backup & restore (owner passphrase required; the app restarts to apply the restore). The backup is a normal encrypted .phb archive.'

/** Tables whose row counts must be identical before and after an update (historic records are never rewritten by an update). */
export const UPDATE_HISTORICAL_TABLES = [
  'sales',
  'sale_lines',
  'sale_line_lots',
  'tenders',
  'sale_returns',
  'stock_movements',
  'lots',
  'ledger_entries',
  'payments',
  'allocations',
  'purchases',
  'purchase_lines',
  'shifts',
  'cash_movements',
  'expenses',
  'prescriptions',
  'prescription_lines',
  'h1_register',
  'customers',
  'suppliers',
  'users',
  'user_roles',
  'attachments',
] as const

export type UpdateJobStatus = 'validated' | 'backup_created' | 'applying' | 'applied' | 'failed' | 'rolled_back' | 'rejected'

interface UpdateJobRow {
  id: string
  store_id: string
  token_hash: string | null
  package_id: string
  package_version: string
  package_kind: string
  package_sha256: string
  package_path: string | null
  key_id: string | null
  from_schema_version: number
  to_schema_version: number
  status: UpdateJobStatus
  backup_run_id: string | null
  backup_path: string | null
  backup_sha256: string | null
  error_code: string | null
  error_message: string | null
  summary_json: string | null
  created_by: string | null
  created_at: string
  updated_at: string
  finished_at: string | null
}

export interface UpdateJobSummary {
  id: string
  packageId: string
  packageVersion: string
  packageKind: string
  packageSha256: string
  packagePath: string | null
  keyId: string | null
  fromSchemaVersion: number
  toSchemaVersion: number
  status: UpdateJobStatus
  backupRunId: string | null
  backupPath: string | null
  backupSha256: string | null
  errorCode: string | null
  errorMessage: string | null
  createdBy: string | null
  createdAt: string
  updatedAt: string
  finishedAt: string | null
}

export interface UpdateBlocker {
  code: string
  message: string
  hint?: string
}

export interface PendingUpdateInfo {
  jobId: string
  packageId: string
  packageVersion: string
  packagePath: string
  packageSha256: string
  fromSchemaVersion: number
  toSchemaVersion: number
  backupRunId: string | null
  backupPath: string | null
  backupSha256: string | null
  startedAt: string
  storeId: string | null
}

export interface UpdateBackupReadiness {
  ready: boolean
  passphraseConfigured: boolean
  passphraseInvalid: boolean
  destinationConfigured: boolean
  destinationDir: string | null
  blockers: UpdateBlocker[]
}

export interface UpdateDryRunResult {
  ok: true
  checks: Array<{ id: string; label: string; ok: boolean; detail: string }>
  historical: { preserved: boolean; tables: Array<{ table: string; before: number; after: number }> }
  changes: {
    migrationsApplied: number
    productsAdded: string[]
    rulesAdded: string[]
    settingsUpdated: Array<{ key: string; value: unknown }>
    schemaVersion: { from: number; to: number }
    auditEventsAdded: number
  }
}

export interface UpdatePreflightSummary {
  package: ReturnType<typeof summarizeUpdatePackage> & { path: string; fileName: string }
  current: { appVersion: string; schemaVersion: number; baselineSchemaVersion: number }
  plan: {
    migrations: Array<{ version: number; name: string }>
    products: string[]
    rules: Array<{ skuCode: string; effectiveFrom: string | null }>
    settings: Array<{ key: string; label: string; value: unknown }>
  }
  dryRun: UpdateDryRunResult
  backup: UpdateBackupReadiness
  readyToApply: boolean
  blockers: UpdateBlocker[]
}

export interface UpdatePreflightResult {
  jobId: string | null
  token: string | null
  expiresAt: string | null
  readyToApply: boolean
  blockers: UpdateBlocker[]
  summary: UpdatePreflightSummary
}

export interface UpdateApplyResult {
  status: 'applied'
  jobId: string
  packageId: string
  packageVersion: string
  packageKind: string
  fromSchemaVersion: number
  toSchemaVersion: number
  schemaVersion: number
  appliedAt: string
  backup: { runId: string; path: string; sha256: string }
  changes: {
    migrationsApplied: number
    productsAdded: string[]
    rulesAdded: string[]
    settingsUpdated: Array<{ key: string; value: unknown }>
  }
  checks: Array<{ id: string; label: string; ok: boolean; detail: string }>
  rollback: { instruction: string; backupPath: string }
  guidance: string[]
}

export interface UpdateStatus {
  generatedAt: string
  appVersion: string
  schemaVersion: number
  baselineSchemaVersion: number
  trustAnchors: Array<{ keyId: string; label: string; fingerprint: string }>
  backup: UpdateBackupReadiness
  recentJobs: UpdateJobSummary[]
  activeJob: UpdateJobSummary | null
  lastApplied: UpdateJobSummary | null
  lastFailed: UpdateJobSummary | null
  lastRejected: UpdateJobSummary | null
  pendingUpdate: PendingUpdateInfo | null
  blockers: UpdateBlocker[]
  canApply: boolean
  updateLog: Array<{ id: string; version: string; packageSha256: string; status: string; backupId: string | null; appliedBy: string | null; notes: string | null; createdAt: string }>
  rollbackGuidance: string
  updatableSettings: Array<{ key: string; label: string; description: string }>
  trustNote: string
}

export interface UpdateServiceOptions {
  trustAnchors?: readonly UpdateTrustAnchor[]
  freeBytes?: (dir: string) => number | null
}

export type UpdateApplyStep = 'after-backup' | 'after-migrations' | 'after-catalogue' | 'after-configuration' | 'before-commit'

export interface UpdateApplyOptions extends UpdateServiceOptions {
  /** Test seam: observe/throw at deterministic points inside an apply (fault injection for rollback tests). */
  hook?: (step: UpdateApplyStep) => void
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function mapJob(row: UpdateJobRow): UpdateJobSummary {
  return {
    id: row.id,
    packageId: row.package_id,
    packageVersion: row.package_version,
    packageKind: row.package_kind,
    packageSha256: row.package_sha256,
    packagePath: row.package_path,
    keyId: row.key_id,
    fromSchemaVersion: row.from_schema_version,
    toSchemaVersion: row.to_schema_version,
    status: row.status,
    backupRunId: row.backup_run_id,
    backupPath: row.backup_path,
    backupSha256: row.backup_sha256,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at,
  }
}

function getJobRow(db: Db, id: string): UpdateJobRow | undefined {
  return db.prepare('SELECT * FROM update_jobs WHERE id = ?').get(id) as UpdateJobRow | undefined
}

function listJobRows(db: Db, storeId: string, limit = UPDATE_RECENT_JOBS): UpdateJobRow[] {
  return db.prepare('SELECT * FROM update_jobs WHERE store_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(storeId, limit) as unknown as UpdateJobRow[]
}

function pendingUpdatePath(dataDir: string): string {
  return join(resolve(dataDir), UPDATE_PENDING_FILE)
}

export type PendingUpdateMarkerRead =
  | { state: 'none' }
  | { state: 'valid'; info: PendingUpdateInfo }
  | { state: 'invalid'; error: string }

/**
 * Read + validate the durable update marker. A file that exists but cannot be
 * parsed/validated is `invalid` — startup must stop rather than treat it as
 * "no pending update" (which would let stale in-progress jobs be marked
 * rolled_back blindly).
 */
export function readPendingUpdateMarker(dataDir: string): PendingUpdateMarkerRead {
  const path = pendingUpdatePath(dataDir)
  if (!existsSync(path)) return { state: 'none' }
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    return { state: 'invalid', error: `The pending-update marker is not valid JSON: ${(error as Error)?.message ?? 'parse error'}` }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { state: 'invalid', error: 'The pending-update marker is not an object.' }
  const value = raw as Partial<PendingUpdateInfo>
  const valid =
    typeof value.jobId === 'string' &&
    value.jobId.length > 0 &&
    typeof value.packagePath === 'string' &&
    value.packagePath.length > 0 &&
    typeof value.packageSha256 === 'string' &&
    value.packageSha256.length > 0 &&
    typeof value.packageId === 'string' &&
    typeof value.packageVersion === 'string' &&
    Number.isInteger(value.fromSchemaVersion) &&
    Number.isInteger(value.toSchemaVersion) &&
    typeof value.startedAt === 'string'
  if (!valid) return { state: 'invalid', error: 'The pending-update marker is missing required fields (jobId, packagePath, packageSha256, from/to schema, startedAt).' }
  return {
    state: 'valid',
    info: {
      jobId: value.jobId as string,
      packageId: value.packageId as string,
      packageVersion: value.packageVersion as string,
      packagePath: value.packagePath as string,
      packageSha256: value.packageSha256 as string,
      fromSchemaVersion: Number(value.fromSchemaVersion),
      toSchemaVersion: Number(value.toSchemaVersion),
      backupRunId: value.backupRunId ?? null,
      backupPath: value.backupPath ?? null,
      backupSha256: value.backupSha256 ?? null,
      startedAt: value.startedAt as string,
      storeId: value.storeId ?? null,
    },
  }
}

/** UI/status helper: returns the marker only when it is valid; callers that must act on invalid markers use readPendingUpdateMarker. */
export function getPendingUpdateInfo(dataDir: string): PendingUpdateInfo | null {
  const read = readPendingUpdateMarker(dataDir)
  return read.state === 'valid' ? read.info : null
}

function writePendingMarker(dataDir: string, info: PendingUpdateInfo): void {
  const target = pendingUpdatePath(dataDir)
  const tmp = `${target}.tmp-${randomBytes(6).toString('hex')}`
  writeFileSync(tmp, JSON.stringify(info, null, 2) + '\n')
  renameSync(tmp, target)
}

function removePendingMarker(dataDir: string): void {
  try {
    rmSync(pendingUpdatePath(dataDir), { force: true })
  } catch {
    /* best effort */
  }
}

function toAppError(error: unknown): AppError {
  if (error instanceof AppError) return error
  if (error instanceof UpdatePackageError) {
    return new AppError(422, error.code, error.message, {
      ...(error.hint ? { hint: error.hint } : {}),
      ...(error.details !== undefined ? { details: error.details } : {}),
    })
  }
  return new AppError(500, 'UPDATE_FAILED', (error as Error)?.message ?? 'The update could not be processed.')
}

function packageKindOf(payload: UpdatePackagePayload | undefined): string {
  return payload?.kind ?? 'unknown'
}

interface PackageFile {
  path: string
  fileName: string
  bytes: Buffer
  sha256: string
}

function readPackageFile(packagePath: string): PackageFile {
  if (typeof packagePath !== 'string' || packagePath.trim().length === 0) {
    throw badRequest('UPDATE_PACKAGE_PATH_REQUIRED', 'Enter the full path of the update package (.phup).')
  }
  const trimmed = packagePath.trim()
  if (!isAbsolute(trimmed)) {
    throw badRequest('UPDATE_PACKAGE_PATH_INVALID', 'The update package path must be an absolute file path (for example E:\\Updates\\pharmacy-update-1.0.0.phup).')
  }
  const path = resolve(trimmed)
  if (!existsSync(path)) {
    throw new AppError(400, 'UPDATE_PACKAGE_NOT_FOUND', `No update package was found at ${path}.`, {
      hint: 'Check the path, or connect the USB drive that holds the vendor package, and try again.',
    })
  }
  let stats
  try {
    stats = statSync(path)
  } catch {
    throw new AppError(400, 'UPDATE_PACKAGE_NOT_FOUND', `The update package at ${path} could not be read.`, { hint: 'Check the drive is connected and the file is readable.' })
  }
  if (!stats.isFile()) throw new AppError(400, 'UPDATE_PACKAGE_NOT_FOUND', `The update package path is not a file: ${path}`)
  if (stats.size > MAX_UPDATE_PACKAGE_BYTES) {
    throw new AppError(422, 'PACKAGE_TOO_LARGE', `The update package is larger than ${Math.round(MAX_UPDATE_PACKAGE_BYTES / 1024 / 1024)} MB and was not read.`)
  }
  let bytes: Buffer
  try {
    bytes = readFileSync(path)
  } catch {
    throw new AppError(400, 'UPDATE_PACKAGE_NOT_FOUND', `The update package at ${path} could not be read.`, { hint: 'Check the drive is connected and the file is readable.' })
  }
  return { path, fileName: basename(path), bytes, sha256: sha256Hex(bytes) }
}

// ---------------------------------------------------------------------------
// Rejected-attempt audit trail (untrusted/corrupt/incompatible packages)
// ---------------------------------------------------------------------------

function recordRejectedAttempt(
  db: Db,
  input: {
    storeId: string
    actorUserId: string
    now: Date
    packagePath: string
    packageSha256: string
    packageId?: string
    packageVersion?: string
    packageKind?: string
    keyId?: string | null
    targetSchemaVersion?: number | null
    errorCode: string
    errorMessage: string
    causeCode?: string | null
  },
): string {
  const id = newId()
  const nowIso = input.now.toISOString()
  const fromSchema = schemaVersionOf(db)
  try {
    withImmediate(db, () => {
      db.prepare(
        `INSERT INTO update_jobs(id, store_id, token_hash, package_id, package_version, package_kind, package_sha256, package_path, key_id,
           from_schema_version, to_schema_version, status, error_code, error_message, created_by, created_at, updated_at, finished_at)
         VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, 'rejected', ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        input.storeId,
        input.packageId ?? 'untrusted-package',
        input.packageVersion ?? 'unknown',
        packageKindOf(input.packageKind ? ({ kind: input.packageKind } as UpdatePackagePayload) : undefined),
        input.packageSha256 || 'unavailable',
        input.packagePath,
        input.keyId ?? null,
        fromSchema,
        input.targetSchemaVersion ?? fromSchema,
        input.errorCode,
        input.errorMessage,
        input.actorUserId,
        nowIso,
        nowIso,
        nowIso,
      )
      db.prepare(
        `INSERT INTO update_log(id, store_id, version, package_sha256, status, backup_id, applied_by, notes, created_at)
         VALUES (?, ?, ?, ?, 'rejected', NULL, ?, ?, ?)`,
      ).run(id, input.storeId, input.packageVersion ?? 'unknown', input.packageSha256 || 'unavailable', input.actorUserId, JSON.stringify({ errorCode: input.errorCode, causeCode: input.causeCode ?? null, message: input.errorMessage, packagePath: input.packagePath }), nowIso)
      writeAudit(db, {
        storeId: input.storeId,
        actorUserId: input.actorUserId,
        action: 'update.rejected',
        entityType: 'update',
        entityId: id,
        reason: input.errorCode,
        metadata: { packageId: input.packageId ?? null, packageVersion: input.packageVersion ?? null, packagePath: input.packagePath, packageSha256: input.packageSha256, keyId: input.keyId ?? null },
        now: input.now,
      })
    })
  } catch {
    /* recording a rejection must never mask the rejection itself */
  }
  return id
}

function insertUpdateLog(
  db: Db,
  input: { id?: string; storeId: string; version: string; packageSha256: string; status: 'applied' | 'failed' | 'rejected'; backupId?: string | null; appliedBy: string; notes: unknown; now: Date },
): void {
  db.prepare(
    `INSERT INTO update_log(id, store_id, version, package_sha256, status, backup_id, applied_by, notes, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.id ?? newId(),
    input.storeId,
    input.version || 'unknown',
    input.packageSha256 || 'unavailable',
    input.status,
    input.backupId ?? null,
    input.appliedBy,
    typeof input.notes === 'string' ? input.notes : JSON.stringify(input.notes ?? null),
    input.now.toISOString(),
  )
}

// ---------------------------------------------------------------------------
// Backup readiness + compatibility helpers
// ---------------------------------------------------------------------------

export function getUpdateBackupReadiness(db: Db, dataDir: string, storeId: string): UpdateBackupReadiness {
  const passphrase = getPassphraseState(dataDir)
  const settings = getBackupSettings(db, storeId)
  const blockers: UpdateBlocker[] = []
  if (!passphrase.configured) {
    blockers.push({
      code: 'UPDATE_BACKUP_NOT_CONFIGURED',
      message: passphrase.invalid
        ? 'The local backup key file is unreadable, so a pre-update backup cannot be created.'
        : 'No backup passphrase is configured, so a pre-update backup cannot be created.',
      hint: 'Set a backup passphrase under Settings → Backup & restore, then validate the update package again. A pre-update backup is mandatory before any update.',
    })
  }
  if (!settings.destinationDir) {
    blockers.push({
      code: 'UPDATE_BACKUP_NOT_CONFIGURED',
      message: 'No backup destination is configured, so a pre-update backup cannot be written.',
      hint: 'Choose a backup destination folder under Settings → Backup & restore, then validate the update package again.',
    })
  }
  return {
    ready: blockers.length === 0,
    passphraseConfigured: passphrase.configured,
    passphraseInvalid: passphrase.invalid,
    destinationConfigured: Boolean(settings.destinationDir),
    destinationDir: settings.destinationDir,
    blockers,
  }
}

function assertNoAppliedDuplicate(db: Db, storeId: string, parsed: ParsedUpdatePackage): void {
  const bySha = db.prepare("SELECT id, finished_at FROM update_jobs WHERE store_id = ? AND package_sha256 = ? AND status = 'applied' ORDER BY finished_at DESC LIMIT 1").get(storeId, parsed.packageSha256) as
    | { id: string; finished_at: string | null }
    | undefined
  if (bySha) {
    throw new AppError(409, 'PACKAGE_ALREADY_APPLIED', `This exact update package was already applied (job ${bySha.id}${bySha.finished_at ? ` at ${bySha.finished_at}` : ''}).`, {
      hint: 'Re-applying the same package is not allowed. Ask the vendor for a newer package if further changes are needed.',
      details: { jobId: bySha.id, packageSha256: parsed.packageSha256 },
    })
  }
  const byId = db
    .prepare("SELECT id FROM update_jobs WHERE store_id = ? AND package_id = ? AND package_version = ? AND status = 'applied' ORDER BY finished_at DESC LIMIT 1")
    .get(storeId, parsed.payload.packageId, parsed.payload.version) as { id: string } | undefined
  if (byId) {
    throw new AppError(409, 'PACKAGE_ALREADY_APPLIED', `Version ${parsed.payload.version} of package “${parsed.payload.packageId}” was already applied (job ${byId.id}).`, {
      hint: 'Re-applying the same package version is not allowed. Ask the vendor for a newer version.',
      details: { jobId: byId.id },
    })
  }
}

function assertMigrationNamesFree(db: Db, plan: UpdatePlan): void {
  const existing = db.prepare('SELECT version, name FROM schema_migrations').all() as Array<{ version: number; name: string }>
  const names = new Set(existing.map((row) => row.name))
  const versions = new Set(existing.map((row) => row.version))
  for (const migration of plan.migrations) {
    if (names.has(migration.name)) {
      throw new AppError(422, 'MIGRATION_NAME_CONFLICT', `The package migration name “${migration.name}” is already recorded in this database.`, {
        hint: 'This looks like a package for a different database state. No data was changed.',
      })
    }
    if (versions.has(migration.version)) {
      throw new AppError(422, 'MIGRATION_VERSION_CONFLICT', `The package migration version v${migration.version} is already recorded in this database.`, {
        hint: 'This package targets a database state that differs from this installation. No data was changed.',
      })
    }
  }
}

// ---------------------------------------------------------------------------
// Dry-run on a consistent snapshot copy
// ---------------------------------------------------------------------------

function runDryRun(db: Db, ctx: ServiceContext, storeId: string, plan: UpdatePlan, now: Date): UpdateDryRunResult {
  const temp = mkdtempSync(join(tmpdir(), 'pharmacy-update-check-'))
  let snap: DatabaseSync | null = null
  try {
    const snapshotPath = join(temp, 'database.sqlite')
    db.prepare('VACUUM INTO ?').run(snapshotPath)
    const snapDb = new DatabaseSync(snapshotPath)
    snap = snapDb
    snapDb.exec('PRAGMA foreign_keys = ON')
    snapDb.exec('PRAGMA busy_timeout = 5000')
    const snapCtx: ServiceContext = { db: snapDb, actor: ctx.actor, now: () => now, requestId: `${ctx.requestId}-update-dry-run`, dataDir: ctx.dataDir }
    const before = computeReconciliation(snapDb)
    if (before.integrity !== 'ok') {
      throw new AppError(422, 'UPDATE_DRY_RUN_FAILED', `The current database snapshot failed its integrity check (${before.integrity}); the update was not validated.`, {
        hint: 'Take a backup and check the database before attempting an update.',
      })
    }
    try {
      withImmediate(snapDb, () => {
        for (const migration of plan.migrations) {
          const sqlProblem = validateMigrationSql(migration.sql)
          if (sqlProblem) {
            throw new AppError(422, 'MIGRATION_SQL_NOT_ALLOWED', `Migration v${migration.version} (${migration.name}) contains SQL that is not allowed in a signed migration: ${sqlProblem}.`, {
              details: { version: migration.version, name: migration.name },
            })
          }
          try {
            snapDb.exec(migration.sql)
          } catch (error) {
            throw new AppError(422, 'MIGRATION_FAILED', `Migration v${migration.version} (${migration.name}) failed on a copy of the current data: ${(error as Error)?.message ?? 'SQL error'}`, {
              details: { version: migration.version, name: migration.name },
            })
          }
          assertMigrationInsideTransaction(snapDb, migration, 'dry-run')
          snapDb.prepare('INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)').run(migration.version, migration.name, now.toISOString())
        }
        for (const product of plan.products) {
          try {
            createProduct(snapCtx, product)
          } catch (error) {
            throw new AppError(422, 'CATALOGUE_UPDATE_FAILED', `Catalogue product ${String(product.skuCode ?? '').toUpperCase()} could not be added: ${(error as Error)?.message ?? 'validation failed'}`, {
              details: { skuCode: product.skuCode },
            })
          }
        }
        for (const item of plan.rules) {
          const product = snapDb.prepare('SELECT id FROM products WHERE store_id = ? AND sku_code = ?').get(storeId, item.skuCode.trim().toUpperCase()) as { id: string } | undefined
          if (!product) {
            throw new AppError(422, 'CATALOGUE_UPDATE_FAILED', `The package has a classification rule for SKU ${item.skuCode}, but no such product exists in this store.`, {
              details: { skuCode: item.skuCode },
            })
          }
          try {
            createProductRule(snapCtx, product.id, item.rule)
          } catch (error) {
            throw new AppError(422, 'CATALOGUE_UPDATE_FAILED', `The classification rule for SKU ${item.skuCode} could not be applied: ${(error as Error)?.message ?? 'validation failed'}`, {
              details: { skuCode: item.skuCode },
            })
          }
        }
        for (const setting of plan.settings) {
          try {
            setStoreSetting(snapDb, storeId, setting.key, setting.value, now)
          } catch (error) {
            throw new AppError(422, 'CONFIGURATION_UPDATE_FAILED', `Configuration setting ${setting.key} could not be applied: ${(error as Error)?.message ?? 'validation failed'}`)
          }
        }
      })
    } catch (error) {
      if (error instanceof AppError && error.code !== 'UPDATE_APPLY_FAILED') throw error
      throw new AppError(422, 'UPDATE_DRY_RUN_FAILED', `The update could not be validated against a copy of the current data: ${(error as Error)?.message ?? 'unknown error'}`, {
        hint: 'Nothing was applied. Ask the vendor for a corrected package or check the current data it targets.',
      })
    }
    const after = computeReconciliation(snapDb)
    const beforeCounts = before.counts
    const afterCounts = after.counts
    const historicalTables = UPDATE_HISTORICAL_TABLES.map((table) => ({ table, before: beforeCounts[table] ?? 0, after: afterCounts[table] ?? 0 }))
    const historicalPreserved = historicalTables.every((row) => row.before === row.after)
    const expectedProducts = beforeCounts.products + plan.products.length
    const expectedRules = (beforeCounts.product_rules ?? 0) + plan.products.length + plan.rules.length
    const expectedMigrations = (beforeCounts.schema_migrations ?? 0) + plan.migrations.length
    const aggregatesPreserved = JSON.stringify(before.aggregates) === JSON.stringify(after.aggregates)
    const checks: Array<{ id: string; label: string; ok: boolean; detail: string }> = [
      ...after.checks.map((check) => ({ ...check })),
      {
        id: 'historical_records_preserved',
        label: 'Historic sales, stock, ledger, users and attachments unchanged',
        ok: historicalPreserved && aggregatesPreserved,
        detail: historicalPreserved ? 'all historic table counts unchanged' : `changed: ${historicalTables.filter((row) => row.before !== row.after).map((row) => `${row.table} ${row.before}→${row.after}`).join(', ')}`,
      },
      {
        id: 'expected_changes_applied',
        label: 'Only the declared products, rules, settings and migrations changed',
        ok: afterCounts.products === expectedProducts && (afterCounts.product_rules ?? 0) === expectedRules && (afterCounts.schema_migrations ?? 0) === expectedMigrations,
        detail: `products ${beforeCounts.products}→${afterCounts.products}, rules ${beforeCounts.product_rules ?? 0}→${afterCounts.product_rules ?? 0}, schema_migrations ${beforeCounts.schema_migrations ?? 0}→${afterCounts.schema_migrations ?? 0}`,
      },
    ]
    const failed = checks.filter((check) => !check.ok)
    if (failed.length > 0) {
      throw new AppError(422, 'UPDATE_DRY_RUN_FAILED', `The update failed validation against a copy of the current data: ${failed.map((check) => `${check.label} (${check.detail})`).join('; ')}.`, {
        hint: 'Nothing was applied. The live database was not touched.',
        details: { failed },
      })
    }
    return {
      ok: true,
      checks,
      historical: { preserved: historicalPreserved, tables: historicalTables },
      changes: {
        migrationsApplied: plan.migrations.length,
        productsAdded: plan.products.map((product) => String(product.skuCode).trim().toUpperCase()),
        rulesAdded: plan.rules.map((item) => item.skuCode.trim().toUpperCase()),
        settingsUpdated: plan.settings.map((setting) => ({ key: setting.key, value: setting.value })),
        schemaVersion: { from: plan.fromSchemaVersion, to: plan.targetSchemaVersion },
        auditEventsAdded: (afterCounts.audit_events ?? 0) - (beforeCounts.audit_events ?? 0),
      },
    }
  } finally {
    try {
      snap?.close()
    } catch {
      /* already closed */
    }
    rmSync(temp, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// Cross-feature pending guards (non-blocking reviewer recommendation)
// ---------------------------------------------------------------------------

function assertNoPendingRestoreOrUpdate(ctx: ServiceContext): void {
  const restore = getPendingRestoreInfo(ctx.dataDir)
  if (restore) {
    throw new AppError(409, 'RESTORE_PENDING', 'A restore is staged and will be applied when the app restarts.', {
      hint: 'Restart the app to apply the staged restore (or cancel it from Settings → Backup & restore on a configured installation) before validating or applying an update. No update was applied.',
    })
  }
  if (existsSync(pendingUpdatePath(ctx.dataDir))) {
    throw new AppError(409, 'UPDATE_PENDING', 'An update is already pending or was interrupted; restart the app to reconcile it before starting another update.', {
      hint: 'Restart the app to reconcile the pending update marker. Do not delete the marker or the pre-update backup by hand.',
    })
  }
}

/** Returns true when the update transaction is no longer active (only when node:sqlite exposes isTransaction). */
function migrationLeftTransaction(db: Db): boolean {
  const value = (db as unknown as { isTransaction?: boolean }).isTransaction
  return value === false
}

function assertMigrationInsideTransaction(db: Db, migration: { version: number; name: string }, phase: 'dry-run' | 'apply'): void {
  if (migrationLeftTransaction(db)) {
    throw new AppError(422, 'MIGRATION_SQL_NOT_ALLOWED', `Migration v${migration.version} (${migration.name}) ended or committed the update transaction during ${phase}; only data/schema statements are allowed.`, {
      hint: 'The update was rejected/rolled back; the live data is unchanged. Ask the vendor for a corrected package.',
      details: { version: migration.version, name: migration.name },
    })
  }
}

// ---------------------------------------------------------------------------
// Preflight
// ---------------------------------------------------------------------------

export interface PreflightUpdateInput {
  packagePath: string
}

export function preflightUpdate(ctx: ServiceContext, input: PreflightUpdateInput, options: UpdateServiceOptions = {}): UpdatePreflightResult {
  assertPermission(ctx, 'updates.apply')
  assertNoPendingRestoreOrUpdate(ctx)
  const now = ctx.now()
  const storeId = ctx.actor.storeId
  const trustAnchors = options.trustAnchors ?? DEFAULT_UPDATE_TRUST_ANCHORS
  let file: PackageFile
  try {
    file = readPackageFile(input.packagePath)
  } catch (error) {
    throw toAppError(error)
  }
  let parsed: ParsedUpdatePackage | null = null
  try {
    parsed = parseUpdatePackage(file.bytes, { trustAnchors, now })
  } catch (error) {
    const pkgError = error instanceof UpdatePackageError ? error : null
    // Best-effort metadata for the rejection record (never trusted for logic).
    let untrustedMeta: Partial<UpdatePackagePayload> | undefined
    try {
      const raw = JSON.parse(file.bytes.toString('utf8')) as { payload?: Partial<UpdatePackagePayload> }
      untrustedMeta = raw?.payload
    } catch {
      untrustedMeta = undefined
    }
    const appError = toAppError(error)
    recordRejectedAttempt(ctx.db, {
      storeId,
      actorUserId: ctx.actor.userId,
      now,
      packagePath: file.path,
      packageSha256: file.sha256,
      packageId: typeof untrustedMeta?.packageId === 'string' ? untrustedMeta.packageId : undefined,
      packageVersion: typeof untrustedMeta?.version === 'string' ? untrustedMeta.version : undefined,
      packageKind: typeof untrustedMeta?.kind === 'string' && ['software', 'catalogue', 'configuration', 'combined'].includes(untrustedMeta.kind) ? untrustedMeta.kind : undefined,
      keyId: typeof (untrustedMeta as { keyId?: unknown } | undefined)?.keyId === 'string' ? String((untrustedMeta as { keyId?: unknown }).keyId) : null,
      targetSchemaVersion: null,
      errorCode: appError.code,
      errorMessage: appError.message,
      causeCode: pkgError?.code ?? appError.code,
    })
    throw appError
  }

  const payload = parsed.payload
  let plan: UpdatePlan
  try {
    // Duplicate detection first: an already-applied package naturally no longer
    // matches the current schema, and must report PACKAGE_ALREADY_APPLIED (409)
    // rather than a confusing migration-plan incompatibility.
    assertNoAppliedDuplicate(ctx.db, storeId, parsed)
    plan = validateUpdateCompatibility(payload, { appVersion: APP_VERSION, currentSchemaVersion: schemaVersionOf(ctx.db) })
    assertMigrationNamesFree(ctx.db, plan)
  } catch (error) {
    const appError = toAppError(error)
    if (!(appError.code === 'PACKAGE_ALREADY_APPLIED')) {
      recordRejectedAttempt(ctx.db, {
        storeId,
        actorUserId: ctx.actor.userId,
        now,
        packagePath: file.path,
        packageSha256: file.sha256,
        packageId: payload.packageId,
        packageVersion: payload.version,
        packageKind: payload.kind,
        keyId: parsed.keyId,
        targetSchemaVersion: payload.compatibility.targetSchemaVersion,
        errorCode: appError.code,
        errorMessage: appError.message,
      })
    }
    throw appError
  }

  let dryRun: UpdateDryRunResult
  try {
    dryRun = runDryRun(ctx.db, ctx, storeId, plan, now)
  } catch (error) {
    const appError = toAppError(error)
    recordRejectedAttempt(ctx.db, {
      storeId,
      actorUserId: ctx.actor.userId,
      now,
      packagePath: file.path,
      packageSha256: file.sha256,
      packageId: payload.packageId,
      packageVersion: payload.version,
      packageKind: payload.kind,
      keyId: parsed.keyId,
      targetSchemaVersion: plan.targetSchemaVersion,
      errorCode: appError.code,
      errorMessage: appError.message,
    })
    throw appError
  }

  const backup = getUpdateBackupReadiness(ctx.db, ctx.dataDir, storeId)
  const blockers: UpdateBlocker[] = [...backup.blockers]
  const readyToApply = blockers.length === 0
  const summary: UpdatePreflightSummary = {
    package: { ...summarizeUpdatePackage(parsed), path: file.path, fileName: file.fileName },
    current: { appVersion: APP_VERSION, schemaVersion: schemaVersionOf(ctx.db), baselineSchemaVersion: latestSchemaVersion() },
    plan: {
      migrations: plan.migrations.map((migration) => ({ version: migration.version, name: migration.name })),
      products: plan.products.map((product) => String(product.skuCode).trim().toUpperCase()),
      rules: plan.rules.map((item) => ({ skuCode: item.skuCode.trim().toUpperCase(), effectiveFrom: item.rule.effectiveFrom ?? null })),
      settings: plan.settings.map((setting) => ({ key: setting.key, label: UPDATABLE_SETTINGS[setting.key]?.label ?? setting.key, value: setting.value })),
    },
    dryRun,
    backup,
    readyToApply,
    blockers,
  }

  if (!readyToApply) {
    // Package is valid, but a mandatory pre-update backup cannot be created.
    // No token is issued; the owner configures backups and validates again.
    return { jobId: null, token: null, expiresAt: null, readyToApply: false, blockers, summary }
  }

  const jobId = newId()
  const token = randomBytes(24).toString('base64url')
  const tokenHash = sha256Hex(token)
  const createdAt = now.toISOString()
  const expiresAt = new Date(now.getTime() + UPDATE_PREFLIGHT_TTL_MS).toISOString()
  withImmediate(ctx.db, () => {
    ctx.db
      .prepare(
        `INSERT INTO update_jobs(id, store_id, token_hash, package_id, package_version, package_kind, package_sha256, package_path, key_id,
           from_schema_version, to_schema_version, status, summary_json, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'validated', ?, ?, ?, ?)`,
      )
      .run(
        jobId,
        storeId,
        tokenHash,
        payload.packageId,
        payload.version,
        payload.kind,
        file.sha256,
        file.path,
        parsed.keyId,
        plan.fromSchemaVersion,
        plan.targetSchemaVersion,
        JSON.stringify({ package: summary.package, plan: summary.plan, dryRun: { checks: dryRun.checks, changes: dryRun.changes } }),
        ctx.actor.userId,
        createdAt,
        createdAt,
      )
    writeAudit(ctx.db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'update.validated',
      entityType: 'update',
      entityId: jobId,
      metadata: {
        packageId: payload.packageId,
        packageVersion: payload.version,
        packageSha256: file.sha256,
        kind: payload.kind,
        fromSchemaVersion: plan.fromSchemaVersion,
        targetSchemaVersion: plan.targetSchemaVersion,
        migrations: plan.migrations.map((migration) => migration.name),
        products: plan.products.map((product) => String(product.skuCode).trim().toUpperCase()),
        settings: plan.settings.map((setting) => setting.key),
      },
      now,
    })
  })
  return { jobId, token, expiresAt, readyToApply: true, blockers: [], summary }
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

export interface ApplyUpdateInput {
  packagePath: string
  preflightToken: string
  confirmation: string
}

function markJobTerminal(db: Db, jobId: string, patch: { status: 'failed' | 'rolled_back' | 'applied'; errorCode?: string | null; errorMessage?: string | null; now: Date; finishedAt?: string | null }): void {
  db.prepare('UPDATE update_jobs SET status = ?, error_code = ?, error_message = ?, updated_at = ?, finished_at = ? WHERE id = ?').run(
    patch.status,
    patch.errorCode ?? null,
    patch.errorMessage ?? null,
    patch.now.toISOString(),
    patch.finishedAt ?? patch.now.toISOString(),
    jobId,
  )
}

function failValidatedJob(ctx: ServiceContext, jobId: string, storeId: string, code: string, message: string, now: Date, extra: { packageVersion?: string; packageSha256?: string; backupRunId?: string | null; backupPath?: string | null; backupSha256?: string | null } = {}): void {
  try {
    withImmediate(ctx.db, () => {
      markJobTerminal(ctx.db, jobId, { status: 'failed', errorCode: code, errorMessage: message, now })
      insertUpdateLog(ctx.db, {
        storeId,
        version: extra.packageVersion ?? 'unknown',
        packageSha256: extra.packageSha256 ?? 'unavailable',
        status: 'failed',
        backupId: extra.backupRunId ?? null,
        appliedBy: ctx.actor.userId,
        notes: { errorCode: code, message, backupPath: extra.backupPath ?? null },
        now,
      })
      writeAudit(ctx.db, {
        storeId,
        actorUserId: ctx.actor.userId,
        action: 'update.failed',
        entityType: 'update',
        entityId: jobId,
        reason: code,
        metadata: { message, backupRunId: extra.backupRunId ?? null, backupPath: extra.backupPath ?? null },
        now,
      })
    })
  } catch {
    /* job bookkeeping must not mask the apply error */
  }
}

export function applyUpdate(ctx: ServiceContext, input: ApplyUpdateInput, options: UpdateApplyOptions = {}): UpdateApplyResult {
  assertPermission(ctx, 'updates.apply')
  assertNoPendingRestoreOrUpdate(ctx)
  const now = ctx.now()
  const storeId = ctx.actor.storeId
  const trustAnchors = options.trustAnchors ?? DEFAULT_UPDATE_TRUST_ANCHORS
  if (input.confirmation !== UPDATE_CONFIRMATION_PHRASE) {
    throw badRequest('UPDATE_CONFIRMATION_REQUIRED', `Applying an update changes this installation’s data. Type ${UPDATE_CONFIRMATION_PHRASE} to confirm.`)
  }
  const token = typeof input.preflightToken === 'string' ? input.preflightToken.trim() : ''
  if (token.length < 16) throw badRequest('UPDATE_PREFLIGHT_REQUIRED', 'Validate the update package before applying it.')
  const tokenHash = sha256Hex(token)
  const job = ctx.db.prepare('SELECT * FROM update_jobs WHERE token_hash = ?').get(tokenHash) as UpdateJobRow | undefined
  if (!job || job.store_id !== storeId) {
    throw badRequest('UPDATE_PREFLIGHT_REQUIRED', 'This update validation has expired or was already used. Validate the package again.')
  }
  if (job.status === 'applied') {
    throw new AppError(409, 'PACKAGE_ALREADY_APPLIED', 'This update package was already applied.', { hint: 'No changes were made.' })
  }
  if (job.status !== 'validated') {
    throw new AppError(409, 'UPDATE_JOB_NOT_VALIDATED', `This update attempt is no longer in a validated state (${job.status}). Validate the package again.`, {
      hint: 'Start a new validation for the package; the previous attempt was already processed.',
    })
  }
  const expiresAt = Date.parse(job.updated_at) + UPDATE_PREFLIGHT_TTL_MS
  if (Number.isFinite(expiresAt) && now.getTime() > expiresAt) {
    failValidatedJob(ctx, job.id, storeId, 'UPDATE_PREFLIGHT_EXPIRED', 'The update validation expired before it was applied.', now, {
      packageVersion: job.package_version,
      packageSha256: job.package_sha256,
    })
    throw new AppError(400, 'UPDATE_PREFLIGHT_EXPIRED', 'The update validation has expired. Validate the package again.')
  }

  const failBeforeBackup = (code: string, message: string, appError?: AppError): never => {
    failValidatedJob(ctx, job.id, storeId, code, message, now, { packageVersion: job.package_version, packageSha256: job.package_sha256 })
    const conflictCodes = new Set(['PACKAGE_CHANGED', 'PACKAGE_ALREADY_APPLIED', 'UPDATE_JOB_NOT_VALIDATED'])
    throw (
      appError ??
      new AppError(conflictCodes.has(code) ? 409 : 422, code, message, {
        hint: 'Nothing was changed. No pre-update backup was needed because the update was rejected before apply.',
        details: { jobId: job.id },
      })
    )
  }

  // Re-read the package: it must be the exact byte-for-byte file that was validated.
  let file: PackageFile
  try {
    file = readPackageFile(input.packagePath)
  } catch (error) {
    const appError = toAppError(error)
    return failBeforeBackup(appError.code, appError.message, appError)
  }
  if (resolve(file.path) !== resolve(job.package_path ?? '')) {
    return failBeforeBackup('PACKAGE_CHANGED', 'The selected package path differs from the one that was validated. Validate the package again.')
  }
  if (file.sha256 !== job.package_sha256) {
    return failBeforeBackup('PACKAGE_CHANGED', 'The update package file changed after it was validated. Validate the package again before applying it.')
  }

  let parsed: ParsedUpdatePackage
  try {
    parsed = parseUpdatePackage(file.bytes, { trustAnchors, now })
  } catch (error) {
    const appError = toAppError(error)
    return failBeforeBackup(appError.code, appError.message, appError)
  }
  if (parsed.packageSha256 !== job.package_sha256 || parsed.payload.packageId !== job.package_id || parsed.payload.version !== job.package_version) {
    return failBeforeBackup('PACKAGE_CHANGED', 'The update package identity no longer matches the validated package. Validate the package again.')
  }

  let plan: UpdatePlan
  try {
    assertNoAppliedDuplicate(ctx.db, storeId, parsed)
    plan = validateUpdateCompatibility(parsed.payload, { appVersion: APP_VERSION, currentSchemaVersion: schemaVersionOf(ctx.db) })
    assertMigrationNamesFree(ctx.db, plan)
  } catch (error) {
    const appError = toAppError(error)
    return failBeforeBackup(appError.code, appError.message, appError)
  }

  // Re-run the dry run against the current state: the data may have changed since validation.
  let dryRun: UpdateDryRunResult
  try {
    dryRun = runDryRun(ctx.db, ctx, storeId, plan, now)
  } catch (error) {
    const appError = toAppError(error)
    return failBeforeBackup(appError.code, appError.message, appError)
  }

  const readiness = getUpdateBackupReadiness(ctx.db, ctx.dataDir, storeId)
  if (!readiness.ready) {
    const first = readiness.blockers[0]
    failValidatedJob(ctx, job.id, storeId, 'UPDATE_BACKUP_NOT_CONFIGURED', first?.message ?? 'A pre-update backup cannot be created.', now, {
      packageVersion: parsed.payload.version,
      packageSha256: file.sha256,
    })
    throw new AppError(409, 'UPDATE_BACKUP_NOT_CONFIGURED', first?.message ?? 'A pre-update backup is required before applying an update.', {
      hint: readiness.blockers.map((blocker) => blocker.hint).filter(Boolean).join(' ') || 'Configure backups under Settings → Backup & restore, then validate the package again.',
      details: { jobId: job.id, blockers: readiness.blockers },
    })
  }

  // 1. Mandatory consistent, encrypted pre-update backup (SYS-14).
  const settings = getBackupSettings(ctx.db, storeId)
  let backupRun: BackupRunResult
  try {
    backupRun = createBackup({
      db: ctx.db,
      dataDir: ctx.dataDir,
      storeId,
      now,
      actorUserId: ctx.actor.userId,
      kind: 'pre-update',
      triggerSource: 'update',
      destinationDir: settings.destinationDir ?? undefined,
      retainCount: settings.retainCount,
      audit: true,
      freeBytes: options.freeBytes,
    })
  } catch (error) {
    const appError = toAppError(error)
    failValidatedJob(ctx, job.id, storeId, 'UPDATE_BACKUP_FAILED', `The pre-update backup could not be created, so the update was not applied: ${appError.message}`, now, {
      packageVersion: parsed.payload.version,
      packageSha256: file.sha256,
    })
    throw new AppError(appError.status || 503, 'UPDATE_BACKUP_FAILED', `The pre-update backup could not be created, so the update was not applied: ${appError.message}`, {
      ...(typeof appError.details === 'object' && appError.details ? (appError.details as Record<string, unknown>) : {}),
      jobId: job.id,
      hint: appError.details && typeof appError.details === 'object' && 'hint' in appError.details ? (appError.details as { hint?: string }).hint : 'Fix the backup destination (connect the drive / free space) and validate the package again. Nothing was changed.',
      causeCode: appError.code,
    })
  }
  const backupInfo = { runId: backupRun.id, path: backupRun.archivePath ?? '', sha256: backupRun.archiveSha256 ?? '' }

  const startedAt = now.toISOString()
  const marker: PendingUpdateInfo = {
    jobId: job.id,
    packageId: parsed.payload.packageId,
    packageVersion: parsed.payload.version,
    packagePath: file.path,
    packageSha256: file.sha256,
    fromSchemaVersion: plan.fromSchemaVersion,
    toSchemaVersion: plan.targetSchemaVersion,
    backupRunId: backupInfo.runId,
    backupPath: backupInfo.path,
    backupSha256: backupInfo.sha256,
    startedAt,
    storeId,
  }
  try {
    withImmediate(ctx.db, () => {
      ctx.db
        .prepare("UPDATE update_jobs SET status = 'backup_created', backup_run_id = ?, backup_path = ?, backup_sha256 = ?, updated_at = ? WHERE id = ?")
        .run(backupInfo.runId, backupInfo.path, backupInfo.sha256, now.toISOString(), job.id)
    })
    writePendingMarker(ctx.dataDir, marker)
    withImmediate(ctx.db, () => {
      ctx.db.prepare("UPDATE update_jobs SET status = 'applying', updated_at = ? WHERE id = ?").run(now.toISOString(), job.id)
    })
  } catch (error) {
    // Could not record the pending marker: the update has not started. Clean up.
    failValidatedJob(ctx, job.id, storeId, 'UPDATE_STATE_FAILED', `The update could not be prepared: ${(error as Error)?.message ?? 'state write failed'}`, now, {
      packageVersion: parsed.payload.version,
      packageSha256: file.sha256,
      backupRunId: backupInfo.runId,
      backupPath: backupInfo.path,
      backupSha256: backupInfo.sha256,
    })
    removePendingMarker(ctx.dataDir)
    throw new AppError(500, 'UPDATE_STATE_FAILED', `The update could not be prepared: ${(error as Error)?.message ?? 'state write failed'}. No data was changed; the pre-update backup is at ${backupInfo.path}.`)
  }

  options.hook?.('after-backup')

  // The historical baseline is re-checked inside the transaction (before commit).
  const beforeCounts = countAllTables(ctx.db)

  let appliedChanges: UpdateApplyResult['changes'] = { migrationsApplied: 0, productsAdded: [], rulesAdded: [], settingsUpdated: [] }
  let postChecks: UpdateDryRunResult['checks'] = dryRun.checks
  try {
    withImmediate(ctx.db, () => {
      // 2. Package migrations, recorded in schema_migrations inside the same transaction.
      for (const migration of plan.migrations) {
        const sqlProblem = validateMigrationSql(migration.sql)
        if (sqlProblem) {
          throw new AppError(422, 'MIGRATION_SQL_NOT_ALLOWED', `Migration v${migration.version} (${migration.name}) contains SQL that is not allowed in a signed migration: ${sqlProblem}. The whole update was rolled back.`, {
            details: { version: migration.version, name: migration.name },
          })
        }
        try {
          ctx.db.exec(migration.sql)
        } catch (error) {
          throw new AppError(422, 'MIGRATION_FAILED', `Migration v${migration.version} (${migration.name}) failed: ${(error as Error)?.message ?? 'SQL error'}. The whole update was rolled back.`, {
            details: { version: migration.version, name: migration.name },
          })
        }
        assertMigrationInsideTransaction(ctx.db, migration, 'apply')
        ctx.db.prepare('INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)').run(migration.version, migration.name, now.toISOString())
      }
      options.hook?.('after-migrations')

      // 3. Catalogue additions and effective-dated classification/tax rule updates via the normal catalog services.
      for (const product of plan.products) {
        try {
          createProduct(ctx, product)
        } catch (error) {
          throw new AppError(422, 'CATALOGUE_UPDATE_FAILED', `Catalogue product ${String(product.skuCode ?? '').toUpperCase()} could not be added: ${(error as Error)?.message ?? 'validation failed'}. The whole update was rolled back.`, {
            details: { skuCode: product.skuCode },
          })
        }
      }
      for (const item of plan.rules) {
        const product = ctx.db.prepare('SELECT id FROM products WHERE store_id = ? AND sku_code = ?').get(storeId, item.skuCode.trim().toUpperCase()) as { id: string } | undefined
        if (!product) {
          throw new AppError(422, 'CATALOGUE_UPDATE_FAILED', `The package has a classification rule for SKU ${item.skuCode}, but no such product exists in this store. The whole update was rolled back.`, {
            details: { skuCode: item.skuCode },
          })
        }
        try {
          createProductRule(ctx, product.id, item.rule)
        } catch (error) {
          throw new AppError(422, 'CATALOGUE_UPDATE_FAILED', `The classification rule for SKU ${item.skuCode} could not be applied: ${(error as Error)?.message ?? 'validation failed'}. The whole update was rolled back.`, {
            details: { skuCode: item.skuCode },
          })
        }
      }
      options.hook?.('after-catalogue')

      // 4. Allow-listed configuration settings.
      for (const setting of plan.settings) {
        setStoreSetting(ctx.db, storeId, setting.key, setting.value, now)
      }
      options.hook?.('after-configuration')

      // 5. Postconditions inside the transaction — any mismatch rolls everything back.
      const after = computeReconciliation(ctx.db)
      const failedChecks = after.checks.filter((check) => !check.ok)
      if (failedChecks.length > 0) {
        throw new AppError(422, 'UPDATE_VERIFICATION_FAILED', `The updated database failed reconciliation: ${failedChecks.map((check) => `${check.label} (${check.detail})`).join('; ')}. The whole update was rolled back.`)
      }
      const changedHistorical = UPDATE_HISTORICAL_TABLES.filter((table) => beforeCounts[table] !== after.counts[table])
      if (changedHistorical.length > 0) {
        throw new AppError(422, 'UPDATE_VERIFICATION_FAILED', `Historic records changed during the update (${changedHistorical.join(', ')}); the update was rolled back.`, { details: { changed: changedHistorical } })
      }
      const expectedProducts = beforeCounts.products + plan.products.length
      const expectedRules = (beforeCounts.product_rules ?? 0) + plan.products.length + plan.rules.length
      const expectedMigrations = (beforeCounts.schema_migrations ?? 0) + plan.migrations.length
      if (after.counts.products !== expectedProducts || (after.counts.product_rules ?? 0) !== expectedRules || (after.counts.schema_migrations ?? 0) !== expectedMigrations) {
        throw new AppError(422, 'UPDATE_VERIFICATION_FAILED', `The update produced unexpected row counts (products ${beforeCounts.products}→${after.counts.products}, rules ${beforeCounts.product_rules ?? 0}→${after.counts.product_rules ?? 0}, migrations ${beforeCounts.schema_migrations ?? 0}→${after.counts.schema_migrations ?? 0}); the update was rolled back.`)
      }
      postChecks = [
        ...after.checks.map((check) => ({ ...check })),
        { id: 'historical_records_preserved', label: 'Historic sales, stock, ledger, users and attachments unchanged', ok: true, detail: 'all historic table counts unchanged' },
        { id: 'expected_changes_applied', label: 'Only the declared products, rules, settings and migrations changed', ok: true, detail: `products ${beforeCounts.products}→${after.counts.products}, rules ${beforeCounts.product_rules ?? 0}→${after.counts.product_rules ?? 0}, schema_migrations ${beforeCounts.schema_migrations ?? 0}→${after.counts.schema_migrations ?? 0}` },
      ]
      options.hook?.('before-commit')

      // 6. Mark the job + outcome + audit in the same transaction as the data.
      ctx.db
        .prepare("UPDATE update_jobs SET status = 'applied', backup_run_id = ?, backup_path = ?, backup_sha256 = ?, error_code = NULL, error_message = NULL, updated_at = ?, finished_at = ? WHERE id = ?")
        .run(backupInfo.runId, backupInfo.path, backupInfo.sha256, now.toISOString(), now.toISOString(), job.id)
      insertUpdateLog(ctx.db, {
        storeId,
        version: parsed.payload.version,
        packageSha256: file.sha256,
        status: 'applied',
        backupId: backupInfo.runId,
        appliedBy: ctx.actor.userId,
        notes: {
          jobId: job.id,
          packageId: parsed.payload.packageId,
          kind: parsed.payload.kind,
          fromSchemaVersion: plan.fromSchemaVersion,
          toSchemaVersion: plan.targetSchemaVersion,
          products: plan.products.map((product) => String(product.skuCode).trim().toUpperCase()),
          rules: plan.rules.map((item) => item.skuCode.trim().toUpperCase()),
          settings: plan.settings.map((setting) => setting.key),
          migrations: plan.migrations.map((migration) => migration.name),
          backupPath: backupInfo.path,
        },
        now,
      })
      writeAudit(ctx.db, {
        storeId,
        actorUserId: ctx.actor.userId,
        action: 'update.applied',
        entityType: 'update',
        entityId: job.id,
        metadata: {
          packageId: parsed.payload.packageId,
          packageVersion: parsed.payload.version,
          packageSha256: file.sha256,
          kind: parsed.payload.kind,
          fromSchemaVersion: plan.fromSchemaVersion,
          toSchemaVersion: plan.targetSchemaVersion,
          migrations: plan.migrations.map((migration) => migration.name),
          products: plan.products.map((product) => String(product.skuCode).trim().toUpperCase()),
          rules: plan.rules.map((item) => item.skuCode.trim().toUpperCase()),
          settings: plan.settings.map((setting) => ({ key: setting.key, value: setting.value })),
          backupRunId: backupInfo.runId,
          backupPath: backupInfo.path,
        },
        now,
      })
      appliedChanges = {
        migrationsApplied: plan.migrations.length,
        productsAdded: plan.products.map((product) => String(product.skuCode).trim().toUpperCase()),
        rulesAdded: plan.rules.map((item) => item.skuCode.trim().toUpperCase()),
        settingsUpdated: plan.settings.map((setting) => ({ key: setting.key, value: setting.value })),
      }
    })
  } catch (error) {
    // The transaction was rolled back by withImmediate. Record the failure
    // outside the transaction; the pre-update backup remains available.
    const appError = toAppError(error)
    failValidatedJob(ctx, job.id, storeId, appError.code, appError.message, now, {
      packageVersion: parsed.payload.version,
      packageSha256: file.sha256,
      backupRunId: backupInfo.runId,
      backupPath: backupInfo.path,
      backupSha256: backupInfo.sha256,
    })
    removePendingMarker(ctx.dataDir)
    throw new AppError(appError.status >= 400 && appError.status < 500 ? 422 : 500, appError.code, appError.message, {
      ...(appError.details && typeof appError.details === 'object' ? (appError.details as Record<string, unknown>) : {}),
      jobId: job.id,
      causeCode: appError.code,
      backupRunId: backupInfo.runId,
      backupPath: backupInfo.path,
      hint: 'The update was rolled back as one transaction; the live database is at its previous state. The pre-update backup is listed in update history and Settings → Backup & restore.',
    })
  }

  removePendingMarker(ctx.dataDir)
  const schemaNow = schemaVersionOf(ctx.db)
  return {
    status: 'applied',
    jobId: job.id,
    packageId: parsed.payload.packageId,
    packageVersion: parsed.payload.version,
    packageKind: parsed.payload.kind,
    fromSchemaVersion: plan.fromSchemaVersion,
    toSchemaVersion: plan.targetSchemaVersion,
    schemaVersion: schemaNow,
    appliedAt: now.toISOString(),
    backup: backupInfo,
    changes: appliedChanges,
    checks: postChecks,
    rollback: { instruction: UPDATE_ROLLBACK_GUIDANCE, backupPath: backupInfo.path },
    guidance: [
      'The update was applied as one transaction and verified against the pre-update baseline.',
      `A pre-update backup was saved at: ${backupInfo.path}`,
      UPDATE_ROLLBACK_GUIDANCE,
      'Restart the app when convenient if the package announced a new app build; existing counter workflows remain available offline.',
    ],
  }
}

// ---------------------------------------------------------------------------
// Startup recovery / reconciliation
// ---------------------------------------------------------------------------

export interface UpdateRecoveryResult {
  status: 'none' | 'applied_cleanup' | 'rolled_back' | 'inconsistent' | 'failed' | 'marker_invalid'
  jobId?: string
  error?: string
  markerError?: string
  markerRemoved?: boolean
}

/**
 * Startup must refuse to serve when an update marker is unreadable or an
 * interrupted update cannot be reconciled safely: continuing could let stale
 * jobs be marked rolled_back blindly or run on a half-reconciled state.
 * Returns the non-zero exit code index.ts should use, or null when safe.
 */
export function updateRecoveryFatalExit(result: UpdateRecoveryResult): number | null {
  return result.status === 'inconsistent' || result.status === 'failed' || result.status === 'marker_invalid' ? 3 : null
}

/**
 * Reconcile an interrupted update on startup.
 *
 * The job's `applied` status is written in the same SQLite transaction as the
 * migrated data, so it is authoritative: a non-applied job means the
 * transaction did not commit and SQLite rolled the schema/data back. Never
 * re-applies a package automatically.
 */
export function recoverInterruptedUpdate(db: Db, dataDir: string, now: Date): UpdateRecoveryResult {
  const markerRead = readPendingUpdateMarker(dataDir)
  if (markerRead.state === 'none') return { status: 'none' }
  if (markerRead.state === 'invalid') {
    // Keep the unreadable marker for inspection; do not guess which job (if
    // any) it belongs to, and do not let stale-job cleanup run blind.
    return { status: 'marker_invalid', error: 'UPDATE_PENDING_MARKER_INVALID', markerError: markerRead.error, markerRemoved: false }
  }
  const marker = markerRead.info
  const job = getJobRow(db, marker.jobId)
  const currentSchema = schemaVersionOf(db)
  try {
    if (job?.status === 'applied') {
      // The transaction committed and the job was marked applied; only the
      // marker file cleanup was interrupted.
      removePendingMarker(dataDir)
      return { status: 'applied_cleanup', jobId: job.id, markerRemoved: true }
    }
    if (currentSchema !== marker.fromSchemaVersion) {
      // Unexpected: the schema changed although the job did not commit. Do not
      // guess — keep the marker so the operator can inspect, and report it.
      if (job) {
        withImmediate(db, () => {
          markJobTerminal(db, job.id, { status: 'failed', errorCode: 'UPDATE_INTERRUPTED_SCHEMA_MISMATCH', errorMessage: `Interrupted update left schema v${currentSchema} (expected v${marker.fromSchemaVersion}); manual inspection required.`, now })
        })
      }
      return { status: 'inconsistent', jobId: marker.jobId, error: 'UPDATE_INTERRUPTED_SCHEMA_MISMATCH', markerRemoved: false }
    }
    // Transaction did not commit → SQLite rolled back; the old data is live.
    withImmediate(db, () => {
      if (job) {
        markJobTerminal(db, job.id, {
          status: 'rolled_back',
          errorCode: 'UPDATE_INTERRUPTED_ROLLED_BACK',
          errorMessage: 'The app stopped before the update transaction committed; SQLite rolled the update back. The previous data is intact.',
          now,
        })
      }
      insertUpdateLog(db, {
        storeId: job?.store_id ?? marker.storeId ?? (db.prepare('SELECT id FROM stores ORDER BY created_at LIMIT 1').get() as { id: string } | undefined)?.id ?? '',
        version: marker.packageVersion || 'unknown',
        packageSha256: marker.packageSha256 || 'unavailable',
        status: 'failed',
        backupId: marker.backupRunId,
        appliedBy: job?.created_by ?? 'system',
        notes: { errorCode: 'UPDATE_INTERRUPTED_ROLLED_BACK', message: 'Interrupted update rolled back by SQLite', jobId: marker.jobId, packageId: marker.packageId, backupPath: marker.backupPath, schemaVersion: currentSchema },
        now,
      })
      const storeId = job?.store_id ?? marker.storeId
      if (storeId) {
        writeAudit(db, {
          storeId,
          actorUserId: null,
          action: 'update.rolled_back',
          entityType: 'update',
          entityId: marker.jobId,
          reason: 'UPDATE_INTERRUPTED_ROLLED_BACK',
          metadata: { packageId: marker.packageId, packageVersion: marker.packageVersion, backupPath: marker.backupPath, schemaVersion: currentSchema },
          now,
        })
      }
    })
    removePendingMarker(dataDir)
    return { status: 'rolled_back', jobId: marker.jobId, error: 'UPDATE_INTERRUPTED_ROLLED_BACK', markerRemoved: true }
  } catch (error) {
    return { status: 'failed', jobId: marker.jobId, error: (error as Error)?.message ?? 'recovery failed', markerRemoved: false }
  }
}

/**
 * Startup reconciliation: handle an interrupted apply marker, then expire
 * stale preflight tokens and fail/rollback jobs left in an in-progress state
 * by a previous run (there can be no live apply at startup).
 */
export function reconcileUpdateState(db: Db, dataDir: string, now: Date): { recovery: UpdateRecoveryResult; expiredValidations: number; staleJobs: number } {
  const recovery = recoverInterruptedUpdate(db, dataDir, now)
  let expiredValidations = 0
  let staleJobs = 0
  // Fatal recovery states must stop startup; do not touch stale/in-progress
  // jobs in that case (index.ts exits non-zero, keeping marker + backup).
  if (updateRecoveryFatalExit(recovery) !== null) return { recovery, expiredValidations: 0, staleJobs: 0 }
  try {
    const rows = db.prepare("SELECT * FROM update_jobs WHERE status IN ('validated','backup_created','applying')").all() as unknown as UpdateJobRow[]
    for (const job of rows) {
      if (recovery.jobId === job.id && recovery.status === 'rolled_back') continue
      if (job.status === 'validated') {
        withImmediate(db, () => {
          markJobTerminal(db, job.id, { status: 'failed', errorCode: 'UPDATE_VALIDATION_EXPIRED', errorMessage: 'The update validation was not applied before the app restarted. Validate the package again.', now })
        })
        expiredValidations += 1
      } else if (job.status === 'backup_created' || job.status === 'applying') {
        // A backup/applying job with no pending marker and no applied status:
        // the apply never committed. Mark rolled_back so it cannot be resumed.
        withImmediate(db, () => {
          markJobTerminal(db, job.id, { status: 'rolled_back', errorCode: 'UPDATE_INTERRUPTED_ROLLED_BACK', errorMessage: 'The app restarted while an update was in progress; the previous data is live and the update was not applied.', now })
          insertUpdateLog(db, {
            storeId: job.store_id,
            version: job.package_version,
            packageSha256: job.package_sha256,
            status: 'failed',
            backupId: job.backup_run_id,
            appliedBy: job.created_by ?? 'system',
            notes: { errorCode: 'UPDATE_INTERRUPTED_ROLLED_BACK', message: 'Stale in-progress update job at startup', jobId: job.id, backupPath: job.backup_path },
            now,
          })
          writeAudit(db, {
            storeId: job.store_id,
            actorUserId: null,
            action: 'update.rolled_back',
            entityType: 'update',
            entityId: job.id,
            reason: 'UPDATE_INTERRUPTED_ROLLED_BACK',
            metadata: { packageId: job.package_id, packageVersion: job.package_version, backupPath: job.backup_path },
            now,
          })
        })
        staleJobs += 1
      }
    }
  } catch {
    /* startup reconciliation is best effort; the marker recovery already ran */
  }
  return { recovery, expiredValidations, staleJobs }
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

function buildUpdateStatus(ctx: ServiceContext, options: UpdateServiceOptions = {}): UpdateStatus {
  const now = ctx.now()
  const storeId = ctx.actor.storeId
  const jobs = listJobRows(ctx.db, storeId, UPDATE_RECENT_JOBS).map(mapJob)
  const trustAnchors = (options.trustAnchors ?? DEFAULT_UPDATE_TRUST_ANCHORS).map((anchor) => ({ keyId: anchor.keyId, label: anchor.label, fingerprint: updateAnchorFingerprint(anchor) }))
  const backup = getUpdateBackupReadiness(ctx.db, ctx.dataDir, storeId)
  const pendingUpdate = getPendingUpdateInfo(ctx.dataDir)
  const activeJob = jobs.find((job) => job.status === 'validated' || job.status === 'backup_created' || job.status === 'applying') ?? null
  const lastApplied = jobs.find((job) => job.status === 'applied') ?? null
  const lastFailed = jobs.find((job) => job.status === 'failed' || job.status === 'rolled_back') ?? null
  const lastRejected = jobs.find((job) => job.status === 'rejected') ?? null
  const blockers: UpdateBlocker[] = [...backup.blockers]
  if (pendingUpdate) {
    blockers.push({
      code: 'UPDATE_PENDING',
      message: `An update was interrupted and its marker is still present (job ${pendingUpdate.jobId}).`,
      hint: 'Restart the app to reconcile the interrupted update, or inspect update history. Do not delete the pre-update backup.',
    })
  }
  const updateLog = (
    ctx.db.prepare('SELECT id, version, package_sha256, status, backup_id, applied_by, notes, created_at FROM update_log WHERE store_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 10').all(storeId) as Array<{
      id: string
      version: string
      package_sha256: string
      status: string
      backup_id: string | null
      applied_by: string | null
      notes: string | null
      created_at: string
    }>
  ).map((row) => ({ id: row.id, version: row.version, packageSha256: row.package_sha256, status: row.status, backupId: row.backup_id, appliedBy: row.applied_by, notes: row.notes, createdAt: row.created_at }))
  return {
    generatedAt: now.toISOString(),
    appVersion: APP_VERSION,
    schemaVersion: schemaVersionOf(ctx.db),
    baselineSchemaVersion: latestSchemaVersion(),
    trustAnchors,
    backup,
    recentJobs: jobs,
    activeJob,
    lastApplied,
    lastFailed,
    lastRejected,
    pendingUpdate,
    blockers,
    canApply: blockers.length === 0,
    updateLog,
    rollbackGuidance: UPDATE_ROLLBACK_GUIDANCE,
    updatableSettings: Object.values(UPDATABLE_SETTINGS).map((definition) => ({ key: definition.key, label: definition.label, description: definition.description })),
    trustNote:
      'Packages must be signed with an Ed25519 key trusted by this installation. The default POC anchor is a synthetic demo key (not a production secret); replace it with the vendor public key before real deployment.',
  }
}

/**
 * Owner-only update status (the Settings → Offline updates / `/api/updates/*`
 * read path). Keeps requiring the mutating `updates.apply` permission — a
 * mobile bearer token never has it and existing routes are unchanged.
 */
export function getUpdateStatus(ctx: ServiceContext, options: UpdateServiceOptions = {}): UpdateStatus {
  assertPermission(ctx, 'updates.apply')
  return buildUpdateStatus(ctx, options)
}

/**
 * SYS-07 read-only update sync status for the mobile owner snapshot.
 *
 * Guarded by read-only report permissions (`report.mobile`, owner-only, or
 * `report.dashboard`) instead of the mutating `updates.apply`, so a read-only
 * report reader never needs an update-apply permission. This helper exposes
 * status only; it cannot preflight/apply/recover an update. The snapshot GET is
 * its only caller and the mobile token is never accepted by `/api/updates/*`.
 */
export function getUpdateStatusForReport(ctx: ServiceContext, options: UpdateServiceOptions = {}): UpdateStatus {
  if (!ctx.actor.permissions.has('report.mobile') && !ctx.actor.permissions.has('report.dashboard')) {
    throw forbidden('Missing permission: report.mobile or report.dashboard', { permission: 'report.mobile' })
  }
  return buildUpdateStatus(ctx, options)
}

// Exported for tests: verify that an update package validates against the live state without any writes.
export function validatePackageOnly(ctx: ServiceContext, packagePath: string, options: UpdateServiceOptions = {}): { parsed: ParsedUpdatePackage; plan: UpdatePlan } {
  const file = readPackageFile(packagePath)
  const parsed = parseUpdatePackage(file.bytes, { trustAnchors: options.trustAnchors ?? DEFAULT_UPDATE_TRUST_ANCHORS, now: ctx.now() })
  const plan = validateUpdateCompatibility(parsed.payload, { appVersion: APP_VERSION, currentSchemaVersion: schemaVersionOf(ctx.db) })
  return { parsed, plan }
}

