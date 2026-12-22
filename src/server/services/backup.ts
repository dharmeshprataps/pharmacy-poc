/**
 * SYS-14 — encrypted backup and guided restore.
 *
 * Backups are consistent snapshots of the whole local installation:
 *   - SQLite snapshot made with `VACUUM INTO` (a transactionally consistent copy,
 *     safe while the WAL database is in use),
 *   - the installation's attachment key and the encrypted attachment files that
 *     the snapshot references,
 *   - a config/readme document,
 * all packed into one AES-256-GCM-encrypted `.phb` archive with a checksummed
 * manifest (see backup-archive.ts for the container format).
 *
 * Restore is a two-step, restart-applied operation:
 *   1. preflight decrypts and verifies the archive into a temporary directory,
 *      checks schema compatibility, reconciliation invariants, attachment
 *      decryptability and disk space, and returns a short-lived token;
 *   2. activation re-verifies the archive, takes an encrypted pre-restore
 *      safety backup of the live installation, stages the restored files and
 *      writes `restore-pending.json`. On the next startup `applyPendingRestore`
 *      swaps the staged files into place atomically (with a rollback copy) and
 *      reconciles the applied database against the manifest.
 *
 * Passphrases are never stored. Scheduled (unattended) backups use a scrypt
 * derived key written once to `dataDir/backup.key` (mode 0600); the archive
 * header still records the KDF salt, so the operator's passphrase alone opens
 * it on a fresh installation.
 */
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, statfsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { MIGRATIONS } from '../migrations'
import type { Db } from '../db'
import { newId, sha256Hex, withImmediate } from '../db'
import type { ServiceContext } from '../context'
import { assertPermission } from '../context'
import { AppError, badRequest, conflict } from '../../shared/errors'
import { writeAudit } from '../audit'
import {
  BACKUP_ARCHIVE_PREFIX,
  BACKUP_EXTENSION,
  BACKUP_FORMAT,
  BACKUP_FORMAT_VERSION,
  BackupArchiveError,
  buildArchive,
  createKdf,
  deriveBackupKey,
  openArchive,
  sha256Buffer,
  validateBackupPassphrase,
  type BackupAggregates,
  type BackupAttachmentRef,
  type BackupEntry,
  type BackupKdf,
  type BackupKind,
  type BackupManifest,
  type BackupStoreIdentity,
  type OpenedArchive,
} from './backup-archive'

export const APP_VERSION = '0.1.0'
export const BACKUP_KEY_FILE = 'backup.key'
export const BACKUP_TEMP_PREFIX = '.backup-tmp-'
export const SAFETY_BACKUP_DIR = 'safety-backups'
export const RESTORE_STAGING_DIR = 'restore-staging'
export const RESTORE_ROLLBACK_DIR = 'restore-rollback'
export const RESTORE_REQUESTS_DIR = 'restore-requests'
export const RESTORE_PENDING_FILE = 'restore-pending.json'
export const RESTORE_LOG_FILE = 'restore-log.json'
export const RESTORE_MARGIN_BYTES = 2 * 1024 * 1024
export const RESTORE_REQUEST_TTL_MS = 30 * 60 * 1000
export const RESTORE_CONFIRMATION_PHRASE = 'RESTORE'
export const DEFAULT_RETAIN_COUNT = 14
export const DEFAULT_DAILY_TIME = '21:00'
export const SAFETY_BACKUP_KEEP = 5
export const BACKUP_STALE_DAILY_MS = 26 * 60 * 60 * 1000
export const BACKUP_STALE_HOURLY_MS = 2 * 60 * 60 * 1000

export const FAILURE_HINTS: Record<string, string> = {
  DESTINATION_UNAVAILABLE: 'Connect the backup drive (or choose a writable folder under Settings → Backup & restore) and run the backup again.',
  DESTINATION_NOT_WRITABLE: 'The backup destination is read-only. Choose a writable external drive or folder and try again.',
  DISK_SPACE_INSUFFICIENT: 'Free space on the backup destination (or the data drive) and retry, or choose another destination. No backup was written.',
  SNAPSHOT_FAILED: 'The database snapshot could not be created. Close other programs using the data folder, check free space and retry. The live database was not changed.',
  SNAPSHOT_CORRUPT: 'The database snapshot failed its integrity check. Nothing was written to the destination; run a fresh backup after checking the data drive.',
  ATTACHMENT_FILE_MISSING: 'An attachment referenced by the database is missing from the data directory. Restore that file before taking a backup; the backup was not written.',
  ATTACHMENT_KEY_MISSING: 'The attachment encryption key file is missing. Restore it from a previous backup before taking a new backup.',
  ATTACHMENT_INTEGRITY_FAILED: 'An attachment failed its integrity check while reading. The backup was not written; verify the attachment before retrying.',
  BACKUP_WRITE_FAILED: 'The encrypted backup could not be written to the destination. Check the drive is connected, writable and has free space, then retry.',
  VERIFY_FAILED: 'The written archive failed post-write verification and was discarded. Check the destination drive for errors and retry.',
  BACKUP_FAILED: 'Check the destination path and free space, then run the backup again.',
}

export interface BackupSettings {
  storeId: string
  destinationDir: string | null
  dailyEnabled: boolean
  dailyTime: string
  hourlyEnabled: boolean
  retainCount: number
  updatedAt: string | null
  updatedBy: string | null
}

export interface BackupSettingsInput {
  destinationDir?: string | null
  dailyEnabled?: boolean
  dailyTime?: string
  hourlyEnabled?: boolean
  retainCount?: number
}

export interface BackupRunRow {
  id: string
  store_id: string
  kind: string
  filename: string
  sha256: string
  size_bytes: number
  status: 'completed' | 'failed' | 'verified'
  notes: string | null
  created_by: string | null
  created_at: string
  verified_at: string | null
  archive_path: string | null
  error_code: string | null
  error_message: string | null
  manifest_json: string | null
  trigger_source: string | null
  started_at: string | null
  finished_at: string | null
}

export interface BackupRunSummary {
  id: string
  kind: string
  status: string
  filename: string
  archivePath: string | null
  archiveSha256: string | null
  sizeBytes: number
  startedAt: string | null
  finishedAt: string | null
  verifiedAt: string | null
  errorCode: string | null
  errorMessage: string | null
  notes: string | null
  triggerSource: string | null
  createdBy: string | null
  counts: Record<string, number> | null
}

export interface BackupWarning {
  code: string
  severity: 'error' | 'warning' | 'info'
  message: string
  action?: string
}

export interface BackupStatus {
  generatedAt: string
  passphraseConfigured: boolean
  passphraseInvalid: boolean
  settings: BackupSettings
  destination: {
    configured: boolean
    path: string | null
    exists: boolean
    isDirectory: boolean
    freeBytes: number | null
    sameDeviceAsDataDir: boolean | null
  }
  lastSuccess: BackupRunSummary | null
  lastFailure: BackupRunSummary | null
  recentRuns: BackupRunSummary[]
  warnings: BackupWarning[]
  ok: boolean
  pendingRestore: PendingRestoreInfo | null
  restoreLog: RestoreLogEntry[]
  schedule: { dailyEnabled: boolean; hourlyEnabled: boolean; dailyTime: string; nextDailyAt: string | null; nextHourlyAt: string | null }
  dataDirFreeBytes: number | null
}

export interface StoredBackupKey {
  version: number
  kdf: BackupKdf
  key: Buffer
  createdAt: string
}

export interface FreeBytesOptions {
  freeBytes?: (dir: string) => number | null
}

const COUNT_TABLES_EXCLUDE = new Set(['sqlite_sequence'])

// ---------------------------------------------------------------------------
// Filesystem / small helpers
// ---------------------------------------------------------------------------

export function nearestExistingPath(target: string): string {
  let current = resolve(target)
  for (;;) {
    if (existsSync(current)) return current
    const parent = dirname(current)
    if (parent === current) return current
    current = parent
  }
}

/** Free bytes for a directory, or its nearest existing ancestor if it does not exist yet. */
export function realFreeBytes(dir: string): number | null {
  try {
    const existing = nearestExistingPath(dir)
    if (!existsSync(existing)) return null
    const stats = statfsSync(existing)
    return Number(stats.bavail) * Number(stats.bsize)
  } catch {
    return null
  }
}

function deviceIdOf(dir: string): number | null {
  try {
    const existing = nearestExistingPath(dir)
    if (!existsSync(existing)) return null
    return statSync(existing).dev
  } catch {
    return null
  }
}

function safeResolveWithin(root: string, relativePath: string): string {
  const base = resolve(root)
  const abs = resolve(base, relativePath)
  const rel = relative(base, abs)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) throw new Error(`Path escapes its root: ${relativePath}`)
  return abs
}

function isPathInside(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/**
 * Symlink-aware containment check for an existing target path. On macOS the
 * temp/data directory is often `/var/folders/...` while SQLite reports the
 * database as `/private/var/folders/...`; both are the same file, so compare
 * real paths when they resolve.
 */
function isPathInsideReal(root: string, target: string): boolean {
  try {
    const realRoot = realpathSync(root)
    let realTarget: string
    if (existsSync(target)) realTarget = realpathSync(target)
    else {
      const parent = dirname(target)
      realTarget = existsSync(parent) ? join(realpathSync(parent), basename(target)) : resolve(target)
    }
    return isPathInside(realRoot, realTarget)
  } catch {
    return isPathInside(resolve(root), resolve(target))
  }
}

function writePrivateFile(dir: string, file: string, content: string): void {
  mkdirSync(dir, { recursive: true })
  const target = join(dir, file)
  const tmp = `${target}.tmp-${randomBytes(6).toString('hex')}`
  writeFileSync(tmp, content, { mode: 0o600 })
  try {
    chmodSync(tmp, 0o600)
  } catch {
    /* best effort: chmod is not meaningful on Windows */
  }
  renameSync(tmp, target)
}

function atomicWriteJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${randomBytes(6).toString('hex')}`
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n')
  renameSync(tmp, file)
}

export function movePath(from: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true })
  try {
    renameSync(from, to)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EXDEV' || code === 'EPERM' || code === 'ENOTEMPTY') {
      cpSync(from, to, { recursive: true, preserveTimestamps: true })
      rmSync(from, { recursive: true, force: true })
      return
    }
    throw error
  }
}

function removePath(target: string): void {
  try {
    rmSync(target, { recursive: true, force: true })
  } catch {
    /* best effort */
  }
}

export function latestSchemaVersion(): number {
  return MIGRATIONS.reduce((max, migration) => Math.max(max, migration.version), 0)
}

export function schemaVersionOf(db: Db): number {
  try {
    const row = db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations').get() as { v: number } | undefined
    return Number(row?.v ?? 0)
  } catch {
    return 0
  }
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes)) return 'unknown'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}

/** Convert a BackupArchiveError into a stable 422 AppError for API callers. */
function archiveError(error: unknown): AppError {
  if (error instanceof AppError) return error
  if (error instanceof BackupArchiveError) {
    const hints: Record<string, string> = {
      NOT_A_BACKUP_ARCHIVE: 'Select a .phb file created by this app. The file was not read or activated.',
      ARCHIVE_TRUNCATED: 'The file is incomplete. Copy the whole backup file again from the external drive and retry.',
      ARCHIVE_DECRYPT_FAILED: 'Check the backup passphrase and try again. If the passphrase is correct, the archive may be damaged; use another dated backup.',
      ARCHIVE_UNSUPPORTED_VERSION: 'This backup was created by a different app version. Install the matching app version, or choose another backup.',
      ENTRY_CHECKSUM_MISMATCH: 'The archive contents do not match the manifest and cannot be trusted. No data was activated.',
      ARCHIVE_CORRUPT: 'The archive is damaged and cannot be trusted. No data was activated; choose another dated backup.',
      MANIFEST_INVALID: 'The archive manifest is invalid. No data was activated.',
      BACKUP_PASSPHRASE_REQUIRED: 'Enter the backup passphrase.',
      BACKUP_PASSPHRASE_WEAK: 'Use a backup passphrase of at least 10 characters.',
    }
    return new AppError(422, error.code, error.message, hints[error.code] ? { hint: hints[error.code] } : undefined)
  }
  return new AppError(500, 'BACKUP_FAILED', (error as Error)?.message ?? 'Backup operation failed')
}

function assertPassphrase(passphrase: unknown): string {
  try {
    return validateBackupPassphrase(passphrase)
  } catch (error) {
    throw archiveError(error)
  }
}

// ---------------------------------------------------------------------------
// Backup passphrase (derived key file; the passphrase is never stored)
// ---------------------------------------------------------------------------

export interface PassphraseState {
  configured: boolean
  invalid: boolean
  updatedAt: string | null
}

export function readStoredBackupKey(dataDir: string): StoredBackupKey | null {
  const path = join(resolve(dataDir), BACKUP_KEY_FILE)
  if (!existsSync(path)) return null
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { version?: number; kdf?: BackupKdf; key?: string; createdAt?: string }
    if (!parsed.kdf || typeof parsed.key !== 'string') throw new Error('missing fields')
    const key = Buffer.from(parsed.key, 'base64')
    if (key.length !== 32) throw new Error('bad key length')
    return { version: parsed.version ?? 1, kdf: parsed.kdf, key, createdAt: parsed.createdAt ?? '' }
  } catch {
    throw new AppError(
      409,
      'BACKUP_KEY_INVALID',
      'The local backup key file is unreadable or corrupt. Set the backup passphrase again under Settings → Backup & restore.',
    )
  }
}

export function getPassphraseState(dataDir: string): PassphraseState {
  try {
    const stored = readStoredBackupKey(dataDir)
    if (!stored) return { configured: false, invalid: false, updatedAt: null }
    return { configured: true, invalid: false, updatedAt: stored.createdAt || null }
  } catch {
    return { configured: false, invalid: true, updatedAt: null }
  }
}

/**
 * Store a scrypt-derived key (never the passphrase) so scheduled backups can
 * run unattended. The same passphrase can still open the archive elsewhere
 * because the archive header records the salt and KDF parameters.
 */
export function setBackupPassphrase(ctx: ServiceContext, passphrase: string): { configured: true; updatedAt: string } {
  assertPermission(ctx, 'backup.manage')
  const validated = assertPassphrase(passphrase)
  const now = ctx.now()
  const kdf = createKdf()
  const key = deriveBackupKey(validated, kdf)
  writePrivateFile(ctx.dataDir, BACKUP_KEY_FILE, JSON.stringify({ version: 1, kdf, key: key.toString('base64'), createdAt: now.toISOString() }))
  withImmediate(ctx.db, () => {
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'backup.passphrase.configured',
      entityType: 'backup_settings',
      entityId: ctx.actor.storeId,
      // Never log the passphrase or derived key: only the fact it was set.
      metadata: { kdf: { name: kdf.name, N: kdf.N, r: kdf.r, p: kdf.p } },
      now,
    })
  })
  return { configured: true, updatedAt: now.toISOString() }
}

/** Resolve the key-encryption key and KDF for a new archive. */
function resolveEncryptionKey(
  dataDir: string,
  passphrase: string | undefined,
  options: { freshFromPassphrase?: boolean } = {},
): { kek?: Buffer; kdf?: BackupKdf; passphrase?: string } {
  if (options.freshFromPassphrase) {
    // Pre-restore safety backups must be openable with the passphrase the
    // operator just used for the restore, independent of the stored key.
    const validated = assertPassphrase(passphrase)
    return { passphrase: validated }
  }
  const stored = readStoredBackupKey(dataDir)
  if (stored) {
    if (passphrase !== undefined) {
      const validated = assertPassphrase(passphrase)
      const derived = deriveBackupKey(validated, stored.kdf)
      if (derived.length !== stored.key.length || !timingSafeEqual(derived, stored.key)) {
        throw new AppError(400, 'BACKUP_PASSPHRASE_MISMATCH', 'That passphrase does not match the backup passphrase set for this installation.', {
          hint: 'Enter the configured backup passphrase, or set a new one under Settings → Backup & restore.',
        })
      }
    }
    return { kek: stored.key, kdf: stored.kdf }
  }
  if (passphrase === undefined) {
    throw new AppError(409, 'BACKUP_PASSPHRASE_NOT_SET', 'No backup passphrase has been set for this installation.', {
      hint: 'Set a backup passphrase under Settings → Backup & restore before creating a backup.',
    })
  }
  return { passphrase: assertPassphrase(passphrase) }
}

// ---------------------------------------------------------------------------
// Settings / runs
// ---------------------------------------------------------------------------

export function getBackupSettings(db: Db, storeId: string): BackupSettings {
  const row = db.prepare('SELECT * FROM backup_settings WHERE store_id = ?').get(storeId) as
    | { store_id: string; destination_dir: string | null; daily_enabled: number; daily_time: string; hourly_enabled: number; retain_count: number; updated_by: string | null; updated_at: string }
    | undefined
  if (!row) {
    return { storeId, destinationDir: null, dailyEnabled: false, dailyTime: DEFAULT_DAILY_TIME, hourlyEnabled: false, retainCount: DEFAULT_RETAIN_COUNT, updatedAt: null, updatedBy: null }
  }
  return {
    storeId: row.store_id,
    destinationDir: row.destination_dir,
    dailyEnabled: row.daily_enabled === 1,
    dailyTime: row.daily_time,
    hourlyEnabled: row.hourly_enabled === 1,
    retainCount: row.retain_count,
    updatedAt: row.updated_at,
    updatedBy: row.updated_by,
  }
}

function validateDailyTime(value: string): string {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) throw badRequest('BACKUP_TIME_INVALID', 'Daily backup time must be in 24-hour HH:MM format (for example 21:00).')
  return value
}

function validateDestinationDir(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null
  if (typeof value !== 'string') throw badRequest('BACKUP_DESTINATION_INVALID', 'The backup destination must be a folder path.')
  const trimmed = value.trim()
  if (trimmed.length < 2 || trimmed.length > 500) throw badRequest('BACKUP_DESTINATION_INVALID', 'Enter an absolute folder path for the backup destination (for example D:\\PharmacyBackups or /Volumes/BackupDrive/Pharmacy).')
  if (!isAbsolute(trimmed)) throw badRequest('BACKUP_DESTINATION_INVALID', 'The backup destination must be an absolute folder path (for example D:\\PharmacyBackups or /Volumes/BackupDrive/Pharmacy).')
  return trimmed
}

export function updateBackupSettings(ctx: ServiceContext, input: BackupSettingsInput): BackupSettings {
  assertPermission(ctx, 'backup.manage')
  const now = ctx.now()
  const current = getBackupSettings(ctx.db, ctx.actor.storeId)
  const destinationDir = input.destinationDir !== undefined ? validateDestinationDir(input.destinationDir) : current.destinationDir
  const dailyEnabled = input.dailyEnabled !== undefined ? Boolean(input.dailyEnabled) : current.dailyEnabled
  const hourlyEnabled = input.hourlyEnabled !== undefined ? Boolean(input.hourlyEnabled) : current.hourlyEnabled
  const dailyTime = input.dailyTime !== undefined ? validateDailyTime(input.dailyTime) : current.dailyTime
  const retainCount = input.retainCount !== undefined ? Number(input.retainCount) : current.retainCount
  if (!Number.isInteger(retainCount) || retainCount < 1 || retainCount > 365) {
    throw badRequest('BACKUP_RETENTION_INVALID', 'Keep between 1 and 365 dated backups.')
  }
  if ((dailyEnabled || hourlyEnabled) && !destinationDir) {
    throw badRequest('BACKUP_DESTINATION_REQUIRED', 'Choose a backup destination folder before enabling scheduled backups.')
  }
  if ((dailyEnabled || hourlyEnabled) && !getPassphraseState(ctx.dataDir).configured) {
    throw badRequest('BACKUP_PASSPHRASE_NOT_SET', 'Set a backup passphrase before enabling scheduled backups.', {
      hint: 'The derived key lets unattended backups run; the passphrase itself is never stored.',
    })
  }
  withImmediate(ctx.db, () => {
    ctx.db
      .prepare(
        `INSERT INTO backup_settings(store_id, destination_dir, daily_enabled, daily_time, hourly_enabled, retain_count, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(store_id) DO UPDATE SET destination_dir = excluded.destination_dir, daily_enabled = excluded.daily_enabled,
           daily_time = excluded.daily_time, hourly_enabled = excluded.hourly_enabled, retain_count = excluded.retain_count,
           updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
      )
      .run(ctx.actor.storeId, destinationDir, dailyEnabled ? 1 : 0, dailyTime, hourlyEnabled ? 1 : 0, retainCount, ctx.actor.userId, now.toISOString())
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'backup.settings.updated',
      entityType: 'backup_settings',
      entityId: ctx.actor.storeId,
      before: { destinationDir: current.destinationDir, dailyEnabled: current.dailyEnabled, dailyTime: current.dailyTime, hourlyEnabled: current.hourlyEnabled, retainCount: current.retainCount },
      after: { destinationDir, dailyEnabled, dailyTime, hourlyEnabled, retainCount },
      now,
    })
  })
  return getBackupSettings(ctx.db, ctx.actor.storeId)
}

function mapRunRow(row: BackupRunRow): BackupRunSummary {
  let counts: Record<string, number> | null = null
  if (row.manifest_json) {
    try {
      const parsed = JSON.parse(row.manifest_json) as { counts?: Record<string, number> }
      counts = parsed.counts ?? null
    } catch {
      counts = null
    }
  }
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    filename: row.filename,
    archivePath: row.archive_path,
    archiveSha256: row.sha256 || null,
    sizeBytes: row.size_bytes,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    verifiedAt: row.verified_at,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    notes: row.notes,
    triggerSource: row.trigger_source,
    createdBy: row.created_by,
    counts,
  }
}

export function listBackupRuns(db: Db, storeId: string, limit = 20): BackupRunSummary[] {
  const capped = Math.min(Math.max(Math.trunc(limit) || 20, 1), 100)
  const rows = db
    .prepare('SELECT * FROM backups WHERE store_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?')
    .all(storeId, capped) as unknown as BackupRunRow[]
  return rows.map(mapRunRow)
}

function insertBackupRun(db: Db, row: BackupRunRow): void {
  db.prepare(
    `INSERT INTO backups(id, store_id, kind, filename, sha256, size_bytes, status, notes, created_by, created_at, verified_at,
       archive_path, error_code, error_message, manifest_json, trigger_source, started_at, finished_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id,
    row.store_id,
    row.kind,
    row.filename,
    row.sha256,
    row.size_bytes,
    row.status,
    row.notes,
    row.created_by,
    row.created_at,
    row.verified_at,
    row.archive_path,
    row.error_code,
    row.error_message,
    row.manifest_json,
    row.trigger_source,
    row.started_at,
    row.finished_at,
  )
}

// ---------------------------------------------------------------------------
// Reconciliation (counts, aggregates and invariants used in manifest + restore)
// ---------------------------------------------------------------------------

export interface ReconciliationCheck {
  id: string
  label: string
  ok: boolean
  detail: string
}

export interface Reconciliation {
  integrity: string
  foreignKeyViolations: number
  counts: Record<string, number>
  aggregates: BackupAggregates
  checks: ReconciliationCheck[]
}

function tableCount(db: Db, table: string): number {
  return Number((db.prepare(`SELECT COUNT(*) AS c FROM "${table.replaceAll('"', '""')}"`).get() as { c: number }).c)
}

export function countAllTables(db: Db): Record<string, number> {
  const names = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>)
    .map((row) => row.name)
    .filter((name) => !COUNT_TABLES_EXCLUDE.has(name))
  const counts: Record<string, number> = {}
  for (const name of names) counts[name] = tableCount(db, name)
  return counts
}

function scalarNumber(db: Db, sql: string, ...params: unknown[]): number {
  const row = db.prepare(sql).get(...(params as never[])) as Record<string, unknown> | undefined
  if (!row) return 0
  const value = Object.values(row)[0]
  return Number(value ?? 0)
}

export function computeAggregates(db: Db): BackupAggregates {
  return {
    stockMovements: scalarNumber(db, 'SELECT COUNT(*) AS c FROM stock_movements'),
    stockSaleableBase: scalarNumber(db, "SELECT COALESCE(SUM(qty_delta), 0) AS c FROM stock_movements WHERE state = 'saleable'"),
    lots: scalarNumber(db, 'SELECT COUNT(*) AS c FROM lots'),
    receivedBaseQty: scalarNumber(db, 'SELECT COALESCE(SUM(received_base_qty), 0) AS c FROM lots'),
    sales: scalarNumber(db, 'SELECT COUNT(*) AS c FROM sales'),
    postedSales: scalarNumber(db, "SELECT COUNT(*) AS c FROM sales WHERE status = 'posted'"),
    voidedSales: scalarNumber(db, "SELECT COUNT(*) AS c FROM sales WHERE status = 'voided'"),
    invoiceTotalPaise: scalarNumber(db, "SELECT COALESCE(SUM(total_paise), 0) AS c FROM sales WHERE status = 'posted'"),
    saleLineTotalPaise: scalarNumber(db, 'SELECT COALESCE(SUM(line_total_paise), 0) AS c FROM sale_lines'),
    saleReturns: scalarNumber(db, 'SELECT COUNT(*) AS c FROM sale_returns'),
    ledgerEntries: scalarNumber(db, 'SELECT COUNT(*) AS c FROM ledger_entries'),
    customerBalancePaise: scalarNumber(db, "SELECT COALESCE(SUM(amount_paise), 0) AS c FROM ledger_entries WHERE party_type = 'customer'"),
    supplierBalancePaise: scalarNumber(db, "SELECT COALESCE(SUM(amount_paise), 0) AS c FROM ledger_entries WHERE party_type = 'supplier'"),
    users: scalarNumber(db, 'SELECT COUNT(*) AS c FROM users'),
    activeUsers: scalarNumber(db, 'SELECT COUNT(*) AS c FROM users WHERE active = 1'),
    owners: scalarNumber(
      db,
      "SELECT COUNT(DISTINCT ur.user_id) AS c FROM user_roles ur JOIN users u ON u.id = ur.user_id WHERE ur.role = 'owner' AND u.active = 1",
    ),
    attachments: scalarNumber(db, 'SELECT COUNT(*) AS c FROM attachments'),
    rxAttachments: scalarNumber(db, "SELECT COUNT(*) AS c FROM attachments WHERE kind = 'prescription'"),
    attachmentBytes: scalarNumber(db, 'SELECT COALESCE(SUM(size_bytes), 0) AS c FROM attachments'),
  }
}

export function computeReconciliation(db: Db): Reconciliation {
  const quick = db.prepare('PRAGMA quick_check').get() as Record<string, unknown> | undefined
  const integrity = quick ? String(Object.values(quick)[0]) : 'unknown'
  const fk = db.prepare('PRAGMA foreign_key_check').all() as unknown[]
  const negativeStockStates = scalarNumber(
    db,
    'SELECT COUNT(*) AS c FROM (SELECT lot_id, state, SUM(qty_delta) AS s FROM stock_movements GROUP BY lot_id, state HAVING s < 0)',
  )
  const invoiceMismatches = scalarNumber(
    db,
    'SELECT COUNT(*) AS c FROM sales s WHERE s.total_paise <> COALESCE((SELECT SUM(sl.line_total_paise) FROM sale_lines sl WHERE sl.sale_id = s.id), 0) + s.roundoff_paise',
  )
  const salesWithoutLines = scalarNumber(db, 'SELECT COUNT(*) AS c FROM sales s WHERE NOT EXISTS (SELECT 1 FROM sale_lines sl WHERE sl.sale_id = s.id)')
  const orphanRxAttachments = scalarNumber(
    db,
    'SELECT COUNT(*) AS c FROM prescriptions p WHERE p.attachment_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM attachments a WHERE a.id = p.attachment_id)',
  )
  const aggregates = computeAggregates(db)
  const checks: ReconciliationCheck[] = [
    { id: 'sqlite_integrity', label: 'SQLite integrity check', ok: integrity === 'ok', detail: integrity },
    { id: 'foreign_keys', label: 'Foreign-key references', ok: fk.length === 0, detail: fk.length === 0 ? 'no violations' : `${fk.length} violation(s)` },
    { id: 'stock_non_negative', label: 'No negative lot/state stock balance', ok: negativeStockStates === 0, detail: negativeStockStates === 0 ? 'all balances non-negative' : `${negativeStockStates} negative balance(s)` },
    { id: 'invoice_totals', label: 'Invoice totals reconcile to lines + round-off', ok: invoiceMismatches === 0, detail: invoiceMismatches === 0 ? 'all invoices reconcile' : `${invoiceMismatches} mismatch(es)` },
    { id: 'invoices_have_lines', label: 'Every invoice has at least one line', ok: salesWithoutLines === 0, detail: salesWithoutLines === 0 ? 'all invoices have lines' : `${salesWithoutLines} invoice(s) without lines` },
    { id: 'rx_attachments_linked', label: 'Prescription attachment references resolve', ok: orphanRxAttachments === 0, detail: orphanRxAttachments === 0 ? `${aggregates.rxAttachments} Rx attachment(s) linked` : `${orphanRxAttachments} missing attachment reference(s)` },
    { id: 'owner_account', label: 'At least one active owner account', ok: aggregates.owners > 0, detail: `${aggregates.owners} active owner(s)` },
  ]
  return { integrity, foreignKeyViolations: fk.length, counts: countAllTables(db), aggregates, checks }
}

export function reconciliationOk(reconciliation: Reconciliation): boolean {
  return reconciliation.checks.every((check) => check.ok)
}

// ---------------------------------------------------------------------------
// Archive creation (manual + scheduled + pre-restore safety)
// ---------------------------------------------------------------------------

export interface CreateBackupOptions {
  db: Db
  dataDir: string
  storeId: string
  now: Date
  actorUserId?: string | null
  kind: BackupKind
  triggerSource?: 'manual' | 'scheduler' | 'restore-safety' | 'update'
  passphrase?: string
  /** Restore safety backups derive their own key from the supplied passphrase. */
  freshFromPassphrase?: boolean
  destinationDir?: string
  retainCount?: number
  skipRetention?: boolean
  freeBytes?: (dir: string) => number | null
  appVersion?: string
  /** Test/ops override; scheduled backups do not write an audit row per tick. */
  audit?: boolean
}

export interface BackupRunResult extends BackupRunSummary {
  warnings: string[]
  retention: { deleted: string[]; dir: string | null }
}

function timestampSlug(date: Date): string {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
}

export function backupFilename(kind: BackupKind, now: Date): string {
  return `${BACKUP_ARCHIVE_PREFIX}${kind}-${timestampSlug(now)}-${randomBytes(3).toString('hex')}${BACKUP_EXTENSION}`
}

interface SnapshotAttachmentRow {
  id: string
  store_id: string
  kind: string
  ref_type: string | null
  ref_id: string | null
  original_name: string | null
  mime: string
  size_bytes: number
  sha256: string
  storage_path: string
  iv: string
  auth_tag: string
  retention_until: string | null
}

export interface InspectedArchive {
  archivePath: string
  sizeBytes: number
  archiveSha256: string
  opened: OpenedArchive
  manifest: BackupManifest
  reconciliation: Reconciliation
  attachmentsVerified: number
  rxAttachmentsVerified: number
  space: { requiredBytes: number; freeBytes: number | null; sufficient: boolean; unknown: boolean }
}

function humanAttachmentError(error: unknown, context: string): AppError {
  if (error instanceof AppError) return error
  return new AppError(422, 'ATTACHMENT_INTEGRITY_FAILED', `${context}: ${(error as Error)?.message ?? 'integrity check failed'}`)
}

/**
 * Verify every attachment referenced by a snapshot against its file entry and
 * the attachment key: file checksum, decryption, plaintext size and plaintext
 * SHA-256 (the value stored in the attachments row).
 */
function verifySnapshotAttachments(
  snapshotDb: Db,
  entries: Map<string, Buffer>,
  archiveAttachments: BackupAttachmentRef[],
  attachmentKey: Buffer | null,
  snapshotDir: string,
): { verified: number; rxVerified: number; totalBytes: number } {
  void snapshotDir
  const rows = snapshotDb.prepare('SELECT * FROM attachments ORDER BY id').all() as unknown as SnapshotAttachmentRow[]
  if (rows.length === 0) {
    if (archiveAttachments.length > 0) throw new AppError(422, 'MANIFEST_INCONSISTENT', 'The manifest lists attachments but the database snapshot has none.')
    return { verified: 0, rxVerified: 0, totalBytes: 0 }
  }
  if (!attachmentKey) throw new AppError(422, 'ATTACHMENT_KEY_MISSING', 'The archive contains attachments but no attachment key, so they cannot be decrypted.')
  const byId = new Map(archiveAttachments.map((a) => [a.id, a]))
  if (byId.size !== rows.length) throw new AppError(422, 'MANIFEST_INCONSISTENT', 'The archive attachment list does not match the database snapshot.')
  let rxVerified = 0
  let totalBytes = 0
  for (const row of rows) {
    const ref = byId.get(row.id)
    if (!ref) throw new AppError(422, 'MANIFEST_INCONSISTENT', `Attachment ${row.id} is missing from the archive manifest.`)
    if (ref.path !== row.storage_path.replaceAll('\\', '/')) {
      throw new AppError(422, 'MANIFEST_INCONSISTENT', `Attachment ${row.id} metadata does not match the snapshot.`)
    }
    try {
      const bytes = entries.get(ref.path)
      if (!bytes) throw new Error('attachment entry is missing from the archive payload')
      if (sha256Buffer(bytes) !== ref.sha256) throw new Error('encrypted file checksum mismatch')
      if (ref.plainSha256 !== row.sha256 || ref.sizeBytes !== row.size_bytes || ref.mime !== row.mime || ref.kind !== row.kind) {
        throw new Error('manifest attachment metadata does not match the attachments row')
      }
      const decipher = createDecipher(row.iv, row.auth_tag, attachmentKey)
      const plain = Buffer.concat([decipher.update(bytes), decipher.final()])
      if (plain.length !== row.size_bytes) throw new Error('decrypted size does not match the attachment record')
      if (sha256Buffer(plain) !== row.sha256) throw new Error('decrypted content does not match the recorded SHA-256')
      if (sha256Buffer(plain) !== ref.plainSha256) throw new Error('decrypted content does not match the manifest SHA-256')
    } catch (error) {
      throw humanAttachmentError(error, `Attachment ${row.id} failed verification`)
    }
    totalBytes += row.size_bytes
    if (row.kind === 'prescription') rxVerified += 1
  }
  for (const id of byId.keys()) {
    if (!rows.some((row) => row.id === id)) throw new AppError(422, 'MANIFEST_INCONSISTENT', `The archive references attachment ${id}, which is not in the database snapshot.`)
  }
  return { verified: rows.length, rxVerified, totalBytes }
}

// Local AES-GCM decrypt helper (attachment files are encrypted at rest with attachment.key).
function createDecipher(ivB64: string, tagB64: string, key: Buffer) {
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'))
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'))
  return decipher
}

/**
 * `attachment.key` is stored as base64 text (see services/attachments.ts), not
 * as 32 raw bytes. The backup keeps the file bytes untouched so a restore
 * produces the exact file the attachment reader expects; decryption uses the
 * decoded 32-byte key.
 */
function decodeAttachmentKeyFile(fileBytes: Buffer): Buffer {
  let key: Buffer
  try {
    key = Buffer.from(fileBytes.toString('utf8').trim(), 'base64')
  } catch {
    throw new Error('attachment.key is not valid base64')
  }
  if (key.length !== 32) throw new Error('attachment.key does not decode to 32 bytes')
  return key
}

/** Decrypt + verify an archive file. Throws AppError on any failure. */
export function inspectArchiveFile(
  archivePath: string,
  passphrase: string,
  options: { dataDir: string; freeBytes?: (dir: string) => number | null; currentSchemaVersion?: number },
): InspectedArchive {
  const path = resolve(archivePath)
  if (!existsSync(path)) {
    throw new AppError(400, 'ARCHIVE_NOT_FOUND', `No backup file was found at ${path}.`, {
      hint: 'Check the path, or connect the external drive that holds the backup, and try again.',
    })
  }
  let stats
  try {
    stats = statSync(path)
  } catch {
    throw new AppError(400, 'ARCHIVE_UNREADABLE', `The backup file at ${path} could not be read.`, { hint: 'Check the drive is connected and the file is readable, then retry.' })
  }
  if (!stats.isFile()) throw new AppError(400, 'ARCHIVE_NOT_FOUND', `The backup path is not a file: ${path}`)
  let buffer: Buffer
  try {
    buffer = readFileSync(path)
  } catch {
    throw new AppError(400, 'ARCHIVE_UNREADABLE', `The backup file at ${path} could not be read.`, { hint: 'Check the drive is connected and the file is readable, then retry.' })
  }
  let opened: OpenedArchive
  try {
    opened = openArchive(buffer, { passphrase })
  } catch (error) {
    throw archiveError(error)
  }
  const manifest = opened.manifest
  const entries = opened.entries
  if (manifest.format !== BACKUP_FORMAT || manifest.formatVersion !== BACKUP_FORMAT_VERSION) {
    throw new AppError(422, 'ARCHIVE_UNSUPPORTED_VERSION', 'This backup manifest version is not supported by this app.')
  }
  if (typeof manifest.schemaVersion !== 'number' || !manifest.counts || !manifest.aggregates || !Array.isArray(manifest.attachments)) {
    throw new AppError(422, 'ARCHIVE_CORRUPT', 'The backup manifest is missing required fields. No data was activated.')
  }
  // Schema compatibility is a range, not exact equality:
  //   - the app ships a baseline schema (latestSchemaVersion()) that a fresh
  //     installation has;
  //   - a signed update package may have advanced this database further
  //     (schemaVersionOf(live db) > baseline), so a backup made after that
  //     update (schema 10) and a backup made before it (schema 9) are both
  //     restorable on this installation;
  //   - a fresh installation (schema == baseline) only accepts baseline
  //     archives; a newer-schema archive is rejected until the update that
  //     knows that schema is applied.
  const baselineSchema = latestSchemaVersion()
  const currentSchema = Math.max(baselineSchema, options.currentSchemaVersion ?? baselineSchema)
  if (manifest.schemaVersion < baselineSchema || manifest.schemaVersion > currentSchema) {
    throw new AppError(
      422,
      'SCHEMA_VERSION_UNSUPPORTED',
      manifest.schemaVersion > currentSchema
        ? `This backup was made with database schema v${manifest.schemaVersion}, but this installation is at schema v${currentSchema}. Apply the matching update package or install the newer app version first.`
        : `This backup was made with database schema v${manifest.schemaVersion}, which is older than the minimum supported schema v${baselineSchema}.`,
      { hint: 'Use a backup made for a schema between the app baseline and the current database schema; no data was activated.' },
    )
  }
  const dbEntry = entries.get('database.sqlite')
  if (!dbEntry) throw new AppError(422, 'ARCHIVE_CORRUPT', 'The archive does not contain a database snapshot.')

  const temp = mkdtempSync(join(tmpdir(), 'pharmacy-restore-check-'))
  let snapshotDb: DatabaseSync | null = null
  try {
    const snapshotPath = join(temp, 'database.sqlite')
    writeFileSync(snapshotPath, dbEntry)
    snapshotDb = new DatabaseSync(snapshotPath, { readOnly: true })
    const reconciliation = computeReconciliation(snapshotDb)
    if (reconciliation.integrity !== 'ok') {
      throw new AppError(422, 'ARCHIVE_DATABASE_CORRUPT', 'The database snapshot in the archive failed its integrity check. No data was activated.', { hint: 'Choose another dated backup.' })
    }
    if (JSON.stringify(reconciliation.counts) !== JSON.stringify(manifest.counts)) {
      throw new AppError(422, 'MANIFEST_INCONSISTENT', 'The archived database does not match the counts in the backup manifest. No data was activated.')
    }
    if (JSON.stringify(reconciliation.aggregates) !== JSON.stringify(manifest.aggregates)) {
      throw new AppError(422, 'MANIFEST_INCONSISTENT', 'The archived database does not match the financial/stock totals in the backup manifest. No data was activated.')
    }
    const failedChecks = reconciliation.checks.filter((check) => !check.ok)
    if (failedChecks.length > 0) {
      throw new AppError(422, 'ARCHIVE_RECONCILIATION_FAILED', `The archived database failed reconciliation: ${failedChecks.map((check) => check.label).join('; ')}.`, {
        hint: 'Choose another dated backup or contact support. No data was activated.',
        details: failedChecks,
      })
    }
    const keyEntry = entries.get('attachment.key') ?? null
    let attachmentKey: Buffer | null = null
    if (keyEntry) {
      try {
        attachmentKey = decodeAttachmentKeyFile(keyEntry)
      } catch {
        throw new AppError(422, 'ATTACHMENT_KEY_INVALID', 'The attachment key stored in the archive is corrupt. No data was activated.')
      }
    }
    if (manifest.attachments.length > 0 && !attachmentKey) {
      throw new AppError(422, 'ATTACHMENT_KEY_MISSING', 'The archive contains attachments but no attachment key, so they cannot be decrypted.')
    }
    const attachmentCheck = verifySnapshotAttachments(snapshotDb, entries, manifest.attachments, attachmentKey, temp)
    const sizeBytes = stats.size
    const requiredBytes = dbEntry.length + manifest.attachments.reduce((sum, a) => sum + a.size, 0) + (keyEntry?.length ?? 0) + RESTORE_MARGIN_BYTES
    const free = (options.freeBytes ?? realFreeBytes)(options.dataDir)
    const space = { requiredBytes, freeBytes: free, sufficient: free === null || free >= requiredBytes, unknown: free === null }
    return {
      archivePath: path,
      sizeBytes,
      archiveSha256: opened.archiveSha256,
      opened,
      manifest,
      reconciliation,
      attachmentsVerified: attachmentCheck.verified,
      rxAttachmentsVerified: attachmentCheck.rxVerified,
      space,
    }
  } catch (error) {
    if (error instanceof AppError) throw error
    throw new AppError(422, 'ARCHIVE_CORRUPT', `The backup could not be verified: ${(error as Error)?.message ?? 'unknown error'}. No data was activated.`)
  } finally {
    try {
      snapshotDb?.close()
    } catch {
      /* already closed */
    }
    removePath(temp)
  }
}

function collectSnapshotEntries(
  snapshotDb: Db,
  snapshotDir: string,
  dataDir: string,
): { entries: Array<{ path: string; role: BackupEntry['role']; bytes: Buffer }>; attachments: BackupAttachmentRef[]; attachmentKeyBytes: Buffer | null } {
  const rows = snapshotDb.prepare('SELECT * FROM attachments ORDER BY id').all() as unknown as SnapshotAttachmentRow[]
  const attachmentKeyPath = join(resolve(dataDir), 'attachment.key')
  let attachmentKeyBytes: Buffer | null = null
  let attachmentKey: Buffer | null = null
  if (existsSync(attachmentKeyPath)) {
    attachmentKeyBytes = readFileSync(attachmentKeyPath)
    try {
      attachmentKey = decodeAttachmentKeyFile(attachmentKeyBytes)
    } catch {
      throw new AppError(503, 'ATTACHMENT_KEY_MISSING', 'The attachment encryption key file is not valid. The backup was not written.')
    }
  }
  if (rows.length > 0 && !attachmentKeyBytes) {
    throw new AppError(503, 'ATTACHMENT_KEY_MISSING', 'The attachment encryption key file (attachment.key) is missing from the data directory, so the attachments cannot be backed up.')
  }
  const entries: Array<{ path: string; role: BackupEntry['role']; bytes: Buffer }> = []
  const attachments: BackupAttachmentRef[] = []
  for (const row of rows) {
    let abs: string
    try {
      abs = safeResolveWithin(dataDir, row.storage_path)
    } catch {
      throw new AppError(503, 'ATTACHMENT_INTEGRITY_FAILED', `Attachment ${row.id} has an unsafe storage path and was not backed up.`)
    }
    if (!existsSync(abs)) {
      throw new AppError(503, 'ATTACHMENT_FILE_MISSING', `Attachment ${row.id} (${row.original_name ?? row.kind}) is missing from the data directory. The backup was not written.`, {
        details: { attachmentId: row.id, storagePath: row.storage_path },
      })
    }
    const bytes = readFileSync(abs)
    // Verify the at-rest file decrypts to the recorded plaintext hash before
    // including it: a backup must not silently carry a corrupt attachment.
    try {
      if (!attachmentKey) throw new Error('attachment key missing')
      const decipher = createDecipher(row.iv, row.auth_tag, attachmentKey)
      const plain = Buffer.concat([decipher.update(bytes), decipher.final()])
      if (plain.length !== row.size_bytes || sha256Buffer(plain) !== row.sha256) throw new Error('content does not match the attachment record')
    } catch (error) {
      throw new AppError(503, 'ATTACHMENT_INTEGRITY_FAILED', `Attachment ${row.id} (${row.original_name ?? row.kind}) failed its integrity check. The backup was not written.`, {
        details: { attachmentId: row.id },
        // keep the original message out of the response body; it is diagnostic only
      })
    }
    void snapshotDir
    const entryPath = row.storage_path.replaceAll('\\', '/')
    entries.push({ path: entryPath, role: 'attachment', bytes })
    attachments.push({
      id: row.id,
      storeId: row.store_id,
      path: entryPath,
      size: bytes.length,
      sha256: sha256Hex(bytes),
      plainSha256: row.sha256,
      mime: row.mime,
      kind: row.kind,
      refType: row.ref_type,
      refId: row.ref_id,
      originalName: row.original_name,
      retentionUntil: row.retention_until,
      sizeBytes: row.size_bytes,
    })
  }
  return { entries, attachments, attachmentKeyBytes }
}

function retentionMatch(name: string): boolean {
  return name.startsWith(BACKUP_ARCHIVE_PREFIX) && name.endsWith(BACKUP_EXTENSION) && !name.startsWith('.')
}

/** Keep the newest `keep` dated archives in a directory; returns deleted names. */
export function pruneBackups(dir: string, keep: number): string[] {
  if (!existsSync(dir)) return []
  const names = readdirSync(dir)
    .filter(retentionMatch)
    .map((name) => {
      let mtime = 0
      try {
        mtime = statSync(join(dir, name)).mtimeMs
      } catch {
        mtime = 0
      }
      return { name, mtime }
    })
    .sort((a, b) => b.mtime - a.mtime || b.name.localeCompare(a.name))
  const deleted: string[] = []
  for (const item of names.slice(Math.max(0, keep))) {
    try {
      rmSync(join(dir, item.name), { force: true })
      deleted.push(item.name)
    } catch {
      /* retention is best effort; the new backup itself already succeeded */
    }
  }
  return deleted
}

function recordFailedRun(
  db: Db,
  input: { runId: string; storeId: string; kind: BackupKind; startedAt: string; finishedAt: string; actorUserId: string | null; triggerSource: string; filename: string; archivePath: string | null; errorCode: string; errorMessage: string; hint: string },
  audit: boolean,
): void {
  try {
    withImmediate(db, () => {
      insertBackupRun(db, {
        id: input.runId,
        store_id: input.storeId,
        kind: input.kind,
        filename: input.filename,
        sha256: '',
        size_bytes: 0,
        status: 'failed',
        notes: input.hint,
        created_by: input.actorUserId,
        created_at: input.finishedAt,
        verified_at: null,
        archive_path: input.archivePath,
        error_code: input.errorCode,
        error_message: input.errorMessage,
        manifest_json: null,
        trigger_source: input.triggerSource,
        started_at: input.startedAt,
        finished_at: input.finishedAt,
      })
      if (audit) {
        writeAudit(db, {
          storeId: input.storeId,
          actorUserId: input.actorUserId,
          action: 'backup.failed',
          entityType: 'backup',
          entityId: input.runId,
          reason: input.errorCode,
          metadata: { kind: input.kind, message: input.errorMessage },
          now: new Date(input.finishedAt),
        })
      }
    })
  } catch {
    /* The original failure is more useful than a secondary bookkeeping error. */
  }
}

/**
 * Create, verify and record one encrypted backup archive. Operational failures
 * are recorded as a failed run (so the owner sees last failure + warning) and
 * re-thrown as a 503 AppError with a stable code and an actionable hint.
 */
export function createBackup(options: CreateBackupOptions): BackupRunResult {
  const { db, dataDir } = options
  const now = options.now
  const startedAt = now.toISOString()
  const storeId = options.storeId
  const actorUserId = options.actorUserId ?? null
  const triggerSource = options.triggerSource ?? 'manual'
  const audit = options.audit ?? triggerSource === 'manual'
  const settings = getBackupSettings(db, storeId)
  const destinationDir = options.destinationDir ?? settings.destinationDir
  const retainCount = options.retainCount ?? settings.retainCount ?? DEFAULT_RETAIN_COUNT
  const appVersion = options.appVersion ?? APP_VERSION

  if (!destinationDir) {
    throw new AppError(409, 'BACKUP_DESTINATION_NOT_CONFIGURED', 'No backup destination has been chosen.', {
      hint: 'Choose a folder on a separate external drive under Settings → Backup & restore, then run the backup again.',
    })
  }
  if (!isAbsolute(destinationDir)) {
    throw new AppError(400, 'BACKUP_DESTINATION_INVALID', 'The backup destination must be an absolute folder path.')
  }
  // Validate the passphrase/key before creating a run: a wrong passphrase is a
  // user input error, not a failed backup.
  const keyInput = resolveEncryptionKey(dataDir, options.passphrase, { freshFromPassphrase: options.freshFromPassphrase })

  const runId = newId()
  const filename = backupFilename(options.kind, now)
  const targetPath = join(resolve(destinationDir), filename)
  const tempArchivePath = join(resolve(destinationDir), `.${filename}.tmp`)
  let tmpDir: string | null = null
  let warnings: string[] = []
  let recordedFailure = false

  try {
    // 1. Prepare the destination. A disconnected external drive surfaces here.
    try {
      mkdirSync(destinationDir, { recursive: true })
      if (!statSync(destinationDir).isDirectory()) throw new Error('destination is not a directory')
      if (!existsSync(dirname(targetPath))) throw new Error('destination folder is unavailable')
    } catch (error) {
      throw new AppError(503, 'DESTINATION_UNAVAILABLE', `The backup destination is not available: ${destinationDir}`, {
        hint: FAILURE_HINTS.DESTINATION_UNAVAILABLE,
        details: { cause: (error as Error)?.message ?? 'unavailable' },
      })
    }

    // 2. Disk-space precheck (destination + data volume for the temp snapshot).
    const freeBytes = options.freeBytes ?? realFreeBytes
    const dbFile = currentDbFile(db, dataDir)
    let dbBytes = 0
    try {
      dbBytes = statSync(dbFile).size
      for (const suffix of ['-wal', '-shm']) {
        if (existsSync(dbFile + suffix)) dbBytes += statSync(dbFile + suffix).size
      }
    } catch {
      dbBytes = 0
    }
    const attachmentBytes = scalarNumber(db, 'SELECT COALESCE(SUM(size_bytes), 0) AS c FROM attachments')
    const estimate = dbBytes + attachmentBytes + 2 * RESTORE_MARGIN_BYTES
    const destFree = freeBytes(destinationDir)
    const dataFree = freeBytes(dataDir)
    if (destFree !== null && destFree < estimate) {
      throw new AppError(
        503,
        'DISK_SPACE_INSUFFICIENT',
        `Not enough free space on the backup destination for a ${formatBytes(estimate)} backup (only ${formatBytes(destFree)} free).`,
        { hint: FAILURE_HINTS.DISK_SPACE_INSUFFICIENT, details: { requiredBytes: estimate, freeBytes: destFree, volume: 'destination' } },
      )
    }
    if (dataFree !== null && dataFree < dbBytes + RESTORE_MARGIN_BYTES) {
      throw new AppError(
        503,
        'DISK_SPACE_INSUFFICIENT',
        `Not enough free space on the data drive to prepare the backup snapshot (${formatBytes(dbBytes + RESTORE_MARGIN_BYTES)} needed, ${formatBytes(dataFree)} free).`,
        { hint: FAILURE_HINTS.DISK_SPACE_INSUFFICIENT, details: { requiredBytes: dbBytes + RESTORE_MARGIN_BYTES, freeBytes: dataFree, volume: 'data' } },
      )
    }
    if (destFree === null) warnings.push('Free space on the backup destination could not be determined; the backup was attempted without a disk-space precheck.')

    // 3. Consistent SQLite snapshot (VACUUM INTO reads one consistent snapshot
    //    even while the WAL database is in use and never writes to the live DB).
    tmpDir = mkdtempSync(join(resolve(dataDir), BACKUP_TEMP_PREFIX))
    const snapshotPath = join(tmpDir, 'snapshot.sqlite')
    try {
      db.prepare('VACUUM INTO ?').run(snapshotPath)
    } catch (error) {
      throw new AppError(503, 'SNAPSHOT_FAILED', `The database snapshot could not be created: ${(error as Error)?.message ?? 'unknown error'}`, {
        hint: FAILURE_HINTS.SNAPSHOT_FAILED,
      })
    }
    let snapshotDb: DatabaseSync | null = null
    let entries: Array<{ path: string; role: BackupEntry['role']; bytes: Buffer }>
    let attachments: BackupAttachmentRef[]
    let attachmentKeyBytes: Buffer | null
    let reconciliation: Reconciliation
    let manifest: Omit<BackupManifest, 'entries'>
    let snapshotSchemaVersion = latestSchemaVersion()
    let storeRow: { id: string; code: string; name: string; legal_name: string | null; state_code: string | null; gstin: string | null; business_date: string } | undefined
    try {
      snapshotDb = new DatabaseSync(snapshotPath, { readOnly: true })
      // Store identity in the manifest comes from the snapshot itself, so the
      // manifest describes exactly what is in the archive (not a later live DB).
      storeRow = snapshotDb.prepare('SELECT id, code, name, legal_name, state_code, gstin, business_date FROM stores WHERE id = ?').get(storeId) as typeof storeRow
      reconciliation = computeReconciliation(snapshotDb)
      // Record the schema actually present in the snapshot (a signed update
      // package may have advanced it beyond the app's bundled baseline).
      snapshotSchemaVersion = Math.max(latestSchemaVersion(), schemaVersionOf(snapshotDb))
      if (reconciliation.integrity !== 'ok') {
        throw new AppError(503, 'SNAPSHOT_CORRUPT', `The database snapshot failed its integrity check: ${reconciliation.integrity}`, { hint: FAILURE_HINTS.SNAPSHOT_CORRUPT })
      }
      if (!reconciliationOk(reconciliation)) {
        const failed = reconciliation.checks.filter((check) => !check.ok).map((check) => `${check.label}: ${check.detail}`)
        throw new AppError(503, 'SNAPSHOT_CORRUPT', `The database failed reconciliation checks before backup: ${failed.join('; ')}`, { hint: FAILURE_HINTS.SNAPSHOT_CORRUPT })
      }
      const collected = collectSnapshotEntries(snapshotDb, tmpDir, dataDir)
      entries = collected.entries
      attachments = collected.attachments
      attachmentKeyBytes = collected.attachmentKeyBytes
    } finally {
      try {
        snapshotDb?.close()
      } catch {
        /* already closed */
      }
    }

    if (!storeRow) throw new AppError(500, 'BACKUP_FAILED', 'The store for this backup could not be found in the database snapshot.')
    const store: BackupStoreIdentity = {
      id: storeRow.id,
      code: storeRow.code,
      name: storeRow.name,
      legalName: storeRow.legal_name,
      stateCode: storeRow.state_code,
      gstin: storeRow.gstin,
      businessDate: storeRow.business_date,
    }
    const createdAt = now.toISOString()
    const dbEntry = entries.find((entry) => entry.path === 'database.sqlite')
    void dbEntry
    const config = {
      appVersion,
      schemaVersion: snapshotSchemaVersion,
      createdAt,
      kind: options.kind,
      platform: process.platform,
      nodeVersion: process.version,
      storeId: store.id,
      storeCode: store.code,
      dataDirName: basename(resolve(dataDir)),
      databaseFile: basename(dbFile),
      included: ['database.sqlite', 'attachment.key (if present)', 'attachments/** (encrypted files)', 'config.json', 'README.txt'],
      excluded: ['backup.key (derived scheduled-backup key — set the passphrase again on a new machine)', 'sessions are in the database snapshot', 'log/temp files', 'the backup destination itself'],
      notes: [
        'The passphrase is never stored in this archive or on disk.',
        'The attachment key travels inside this passphrase-encrypted archive so restored Rx attachments stay readable.',
        'The database snapshot was taken with SQLite VACUUM INTO; every entry has a SHA-256 in the manifest.',
      ],
    }
    const readme = [
      'Pharmacy POC encrypted backup',
      '==============================',
      '',
      `Created: ${createdAt}`,
      `Kind: ${options.kind}`,
      `Store: ${store.name} (${store.code})`,
      `Schema version: ${latestSchemaVersion()} · App version: ${appVersion}`,
      '',
      'This single file is encrypted with AES-256-GCM. The key is derived from the backup passphrase with scrypt.',
      'The passphrase is NOT stored in this file or in the app database. Keep it somewhere safe and separate',
      'from the backup drive: without it this archive cannot be restored.',
      '',
      'To restore:',
      '  1. On a fresh installation, open the app and choose "Restore from an encrypted backup" on the setup screen.',
      '     On an existing installation, sign in as the owner and open Settings → Backup & restore.',
      '  2. Enter this file path and the backup passphrase, then verify the archive.',
      '  3. Review the store name, counts and reconciliation checks, confirm, and restart the app when asked.',
      '  4. Sign in with the accounts that were in the backup.',
      '',
      'Do not edit this file. Tampering or truncation is detected and rejected before any data is activated.',
      'An unencrypted temporary copy of the restored database exists only in the protected data directory.',
      '',
    ].join('\n')

    const manifestBase: Omit<BackupManifest, 'entries'> = {
      format: BACKUP_FORMAT,
      formatVersion: BACKUP_FORMAT_VERSION,
      kind: options.kind,
      createdAt,
      appVersion,
      schemaVersion: snapshotSchemaVersion,
      store,
      counts: reconciliation.counts,
      aggregates: reconciliation.aggregates,
      attachments,
      config,
      recovery: {
        formatVersion: BACKUP_FORMAT_VERSION,
        instructions: [
          'Fresh installation: Setup → Restore from an encrypted backup → enter the archive path and passphrase → verify → confirm → restart → sign in.',
          'Existing installation: Settings → Backup & restore → Restore → verify → confirm → restart. A pre-restore safety backup is created automatically.',
          'Keep the passphrase separate from the backup drive; it is not stored in the archive.',
        ],
      },
      warnings,
    }
    const entryList: Array<{ path: string; role: BackupEntry['role']; bytes: Buffer }> = [
      { path: 'README.txt', role: 'readme', bytes: Buffer.from(readme, 'utf8') },
      { path: 'config.json', role: 'config', bytes: Buffer.from(JSON.stringify(config, null, 2) + '\n', 'utf8') },
      { path: 'database.sqlite', role: 'database', bytes: readFileSync(snapshotPath) },
      ...(attachmentKeyBytes ? [{ path: 'attachment.key', role: 'attachment-key' as const, bytes: attachmentKeyBytes }] : []),
      ...entries,
    ]
    let archiveResult
    try {
      archiveResult = buildArchive({ manifest: manifestBase, entries: entryList, ...keyInput })
    } catch (error) {
      throw archiveError(error)
    }

    // 4. Write to a temp file in the destination, then rename into place so a
    //    crash never leaves a half-written archive under a final backup name.
    try {
      writeFileSync(tempArchivePath, archiveResult.buffer)
      renameSync(tempArchivePath, targetPath)
    } catch (error) {
      throw new AppError(503, 'BACKUP_WRITE_FAILED', `The encrypted backup could not be written to ${targetPath}: ${(error as Error)?.message ?? 'write failed'}`, {
        hint: FAILURE_HINTS.BACKUP_WRITE_FAILED,
      })
    }

    // 5. Verify the written archive end-to-end (decrypt + manifest + entry checksums).
    let verified
    try {
      verified = openArchive(readFileSync(targetPath), { kek: archiveResult.kek })
      if (verified.archiveSha256 !== archiveResult.archiveSha256) throw new Error('archive checksum changed after writing')
      if (JSON.stringify(verified.manifest.counts) !== JSON.stringify(reconciliation.counts)) throw new Error('manifest counts changed')
    } catch (error) {
      removePath(targetPath)
      throw new AppError(503, 'VERIFY_FAILED', `The written backup failed verification and was discarded: ${(error as Error)?.message ?? 'verification failed'}`, {
        hint: FAILURE_HINTS.VERIFY_FAILED,
      })
    }

    // 6. Record the verified run + audit.
    const finishedAt = options.now.toISOString()
    const sameDevice = (() => {
      const a = deviceIdOf(dataDir)
      const b = deviceIdOf(destinationDir)
      return a !== null && b !== null ? a === b : null
    })()
    if (sameDevice === true) warnings.push('The backup destination is on the same volume as the data directory. A disk failure would lose both; choose a separate external drive.')
    const result: BackupRunResult = {
      id: runId,
      kind: options.kind,
      status: 'verified',
      filename,
      archivePath: targetPath,
      archiveSha256: archiveResult.archiveSha256,
      sizeBytes: archiveResult.buffer.length,
      startedAt,
      finishedAt,
      verifiedAt: finishedAt,
      errorCode: null,
      errorMessage: null,
      notes: warnings.length ? warnings.join(' ') : null,
      triggerSource,
      createdBy: actorUserId,
      counts: reconciliation.counts,
      warnings,
      retention: { deleted: [], dir: resolve(destinationDir) },
    }
    const summaryJson = JSON.stringify({
      counts: reconciliation.counts,
      aggregates: reconciliation.aggregates,
      store,
      attachments: attachments.length,
      rxAttachments: attachments.filter((a) => a.kind === 'prescription').length,
      warnings,
      archiveFormatVersion: BACKUP_FORMAT_VERSION,
      schemaVersion: snapshotSchemaVersion,
    })
    withImmediate(db, () => {
      insertBackupRun(db, {
        id: runId,
        store_id: storeId,
        kind: options.kind,
        filename,
        sha256: archiveResult.archiveSha256,
        size_bytes: archiveResult.buffer.length,
        status: 'verified',
        notes: warnings.length ? warnings.join(' ') : null,
        created_by: actorUserId,
        created_at: finishedAt,
        verified_at: finishedAt,
        archive_path: targetPath,
        error_code: null,
        error_message: null,
        manifest_json: summaryJson,
        trigger_source: triggerSource,
        started_at: startedAt,
        finished_at: finishedAt,
      })
      if (audit) {
        writeAudit(db, {
          storeId,
          actorUserId,
          action: 'backup.created',
          entityType: 'backup',
          entityId: runId,
          metadata: { kind: options.kind, filename, sizeBytes: archiveResult.buffer.length, archiveSha256: archiveResult.archiveSha256, counts: { lots: reconciliation.aggregates.lots, sales: reconciliation.aggregates.sales, attachments: reconciliation.aggregates.attachments } },
          now,
        })
      }
    })

    // 7. Retention: keep the newest N dated archives. Only files matching the
    //    backup naming prefix are eligible; unrelated files are never touched.
    if (!options.skipRetention) {
      if (options.kind === 'pre-restore') {
        result.retention = { deleted: pruneBackups(resolve(destinationDir), SAFETY_BACKUP_KEEP), dir: resolve(destinationDir) }
      } else {
        result.retention = { deleted: pruneBackups(resolve(destinationDir), retainCount), dir: resolve(destinationDir) }
      }
    }
    return result
  } catch (error) {
    let appError: AppError
    if (error instanceof AppError) appError = error
    else if (error instanceof BackupArchiveError) appError = archiveError(error)
    else appError = new AppError(503, 'BACKUP_FAILED', `The backup failed: ${(error as Error)?.message ?? 'unknown error'}`, { hint: FAILURE_HINTS.BACKUP_FAILED })
    const causeCode = appError.code
    const hint = (appError.details as { hint?: string } | undefined)?.hint ?? FAILURE_HINTS[causeCode] ?? FAILURE_HINTS.BACKUP_FAILED
    if (!recordedFailure) {
      recordedFailure = true
      const finishedAt = options.now.toISOString()
      recordFailedRun(
        db,
        {
          runId,
          storeId,
          kind: options.kind,
          startedAt,
          finishedAt,
          actorUserId,
          triggerSource,
          filename,
          archivePath: targetPath,
          errorCode: causeCode,
          errorMessage: appError.message,
          hint,
        },
        audit,
      )
    }
    throw new AppError(503, causeCode, appError.message, { runId, hint, causeCode })
  } finally {
    removePath(tempArchivePath)
    if (tmpDir) removePath(tmpDir)
  }
}

/** Manual backup through the owner API (permission enforced at the boundary). */
export function createManualBackup(ctx: ServiceContext, passphrase?: string, freeBytes?: (dir: string) => number | null): BackupRunResult {
  assertPermission(ctx, 'backup.manage')
  const settings = getBackupSettings(ctx.db, ctx.actor.storeId)
  return createBackup({
    db: ctx.db,
    dataDir: ctx.dataDir,
    storeId: ctx.actor.storeId,
    now: ctx.now(),
    actorUserId: ctx.actor.userId,
    kind: 'manual',
    triggerSource: 'manual',
    passphrase,
    destinationDir: settings.destinationDir ?? undefined,
    audit: true,
    freeBytes,
  })
}

function currentDbFile(db: Db, dataDir: string): string {
  try {
    const rows = db.prepare('PRAGMA database_list').all() as Array<{ name: string; file: string }>
    const main = rows.find((row) => row.name === 'main')
    if (main?.file) return resolve(main.file)
  } catch {
    /* fall through */
  }
  return join(resolve(dataDir), 'pharmacy.db')
}

// ---------------------------------------------------------------------------
// Status + warnings
// ---------------------------------------------------------------------------

function nextDailyAt(dailyTime: string, now: Date): string | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(dailyTime)
  if (!match) return null
  const candidate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), Number(match[1]), Number(match[2]), 0, 0)
  if (candidate.getTime() <= now.getTime()) candidate.setDate(candidate.getDate() + 1)
  return candidate.toISOString()
}

function nextHourAt(now: Date): string {
  const candidate = new Date(now.getTime())
  candidate.setMinutes(0, 0, 0)
  candidate.setHours(candidate.getHours() + 1)
  return candidate.toISOString()
}

export function computeBackupWarnings(
  db: Db,
  dataDir: string,
  storeId: string,
  now: Date,
  freeBytes: (dir: string) => number | null = realFreeBytes,
): BackupWarning[] {
  const warnings: BackupWarning[] = []
  const settings = getBackupSettings(db, storeId)
  const passphrase = getPassphraseState(dataDir)
  const recent = listBackupRuns(db, storeId, 50)
  const lastSuccess = recent.find((run) => run.status === 'verified') ?? null
  const lastFailure = recent.find((run) => run.status === 'failed') ?? null
  const destination = settings.destinationDir
  const pending = getPendingRestoreInfo(dataDir)

  if (pending) {
    warnings.push({
      code: 'RESTORE_PENDING',
      severity: 'warning',
      message: `A restore${pending.store?.name ? ` of “${pending.store.name}”` : ''} is staged and will be applied the next time the app starts.`,
      action: 'Restart the app to finish the restore, or cancel the staged restore from Settings → Backup & restore before restarting.',
    })
  }
  if (passphrase.invalid) {
    warnings.push({ code: 'BACKUP_KEY_INVALID', severity: 'error', message: 'The local backup key file is unreadable or corrupt.', action: 'Set the backup passphrase again under Settings → Backup & restore.' })
  }
  if (settings.dailyEnabled || settings.hourlyEnabled) {
    if (!destination) {
      warnings.push({ code: 'BACKUP_DESTINATION_NOT_CONFIGURED', severity: 'error', message: 'Scheduled backups are enabled but no destination folder is set.', action: 'Choose an external backup folder under Settings → Backup & restore.' })
    }
    if (!passphrase.configured) {
      warnings.push({ code: 'BACKUP_PASSPHRASE_NOT_SET', severity: 'error', message: 'Scheduled backups are enabled but no backup passphrase is configured.', action: 'Set a backup passphrase under Settings → Backup & restore so unattended backups can be encrypted.' })
    }
  }
  if (destination && !existsSync(destination)) {
    warnings.push({
      code: 'DESTINATION_UNAVAILABLE',
      severity: 'warning',
      message: `The backup destination is not available: ${destination}`,
      action: 'Connect the external drive (or fix the destination path) and run a backup. If a scheduled backup is due, it will fail and be reported here.',
    })
  }
  // The newest run decides whether the last attempt failed. Using the run
  // order (not only timestamps) keeps this correct when a failure and a retry
  // succeed within the same second.
  if (lastFailure && (recent[0]?.status === 'failed' || (!lastSuccess && recent[0]?.status !== 'verified'))) {
    const hint = lastFailure.notes ?? FAILURE_HINTS[lastFailure.errorCode ?? ''] ?? 'Check the destination and retry.'
    warnings.push({
      code: 'LAST_BACKUP_FAILED',
      severity: 'error',
      message: `The last backup attempt failed: ${lastFailure.errorMessage ?? 'unknown error'}`,
      action: hint,
    })
  }
  if (!lastSuccess) {
    warnings.push({
      code: 'NO_BACKUP_YET',
      severity: 'warning',
      message: 'No verified backup has been created yet.',
      action: 'Set a backup passphrase and destination, then run a manual backup. Copy backups to a separate external drive.',
    })
  } else {
    const age = now.getTime() - Date.parse(lastSuccess.finishedAt ?? lastSuccess.startedAt ?? '')
    if (settings.dailyEnabled && age > BACKUP_STALE_DAILY_MS) {
      warnings.push({
        code: 'DAILY_BACKUP_STALE',
        severity: 'warning',
        message: `The last successful backup is ${Math.floor(age / 3600000)} hours old; daily backups are enabled.`,
        action: 'Check the destination drive is connected and the app is running at the scheduled time, then run a manual backup.',
      })
    }
    if (settings.hourlyEnabled && age > BACKUP_STALE_HOURLY_MS) {
      warnings.push({
        code: 'HOURLY_BACKUP_STALE',
        severity: 'warning',
        message: `The last successful backup is ${Math.floor(age / 60000)} minutes old; hourly backups are enabled.`,
        action: 'Check the destination drive is connected and the app is running, then run a manual backup.',
      })
    }
  }
  if (destination && existsSync(destination)) {
    const dataDevice = deviceIdOf(dataDir)
    const destDevice = deviceIdOf(destination)
    if (dataDevice !== null && destDevice !== null && dataDevice === destDevice) {
      warnings.push({
        code: 'DESTINATION_SAME_DEVICE',
        severity: 'warning',
        message: 'The backup destination is on the same disk/volume as the data directory, so a disk failure would lose both.',
        action: 'Choose a folder on a separate external drive. Backups on the same disk protect against app mistakes, not disk failure.',
      })
    }
  }
  return warnings
}

export function getBackupStatus(
  options: { db: Db; dataDir: string; storeId: string; now: Date; freeBytes?: (dir: string) => number | null },
): BackupStatus {
  const { db, dataDir, storeId, now } = options
  const freeBytes = options.freeBytes ?? realFreeBytes
  const settings = getBackupSettings(db, storeId)
  const passphrase = getPassphraseState(dataDir)
  const destinationPath = settings.destinationDir
  let destination = { configured: Boolean(destinationPath), path: destinationPath, exists: false, isDirectory: false, freeBytes: null as number | null, sameDeviceAsDataDir: null as boolean | null }
  if (destinationPath) {
    destination.exists = existsSync(destinationPath)
    if (destination.exists) {
      try {
        destination.isDirectory = statSync(destinationPath).isDirectory()
      } catch {
        destination.isDirectory = false
      }
      destination.freeBytes = freeBytes(destinationPath)
      const dataDevice = deviceIdOf(dataDir)
      const destDevice = deviceIdOf(destinationPath)
      destination.sameDeviceAsDataDir = dataDevice !== null && destDevice !== null ? dataDevice === destDevice : null
    }
  }
  const runs = listBackupRuns(db, storeId, 10)
  const lastSuccess = runs.find((run) => run.status === 'verified') ?? null
  const lastFailure = runs.find((run) => run.status === 'failed') ?? null
  const warnings = computeBackupWarnings(db, dataDir, storeId, now, freeBytes)
  return {
    generatedAt: now.toISOString(),
    passphraseConfigured: passphrase.configured,
    passphraseInvalid: passphrase.invalid,
    settings,
    destination,
    lastSuccess,
    lastFailure,
    recentRuns: runs,
    warnings,
    ok: !warnings.some((warning) => warning.severity === 'error'),
    pendingRestore: getPendingRestoreInfo(dataDir),
    restoreLog: readRestoreLog(dataDir).slice(-5),
    schedule: {
      dailyEnabled: settings.dailyEnabled,
      hourlyEnabled: settings.hourlyEnabled,
      dailyTime: settings.dailyTime,
      nextDailyAt: settings.dailyEnabled ? nextDailyAt(settings.dailyTime, now) : null,
      nextHourlyAt: settings.hourlyEnabled ? nextHourAt(now) : null,
    },
    dataDirFreeBytes: freeBytes(dataDir),
  }
}

export function getBackupStatusForContext(ctx: ServiceContext, freeBytes?: (dir: string) => number | null): BackupStatus {
  assertPermission(ctx, 'backup.manage')
  return getBackupStatus({ db: ctx.db, dataDir: ctx.dataDir, storeId: ctx.actor.storeId, now: ctx.now(), freeBytes })
}

// ---------------------------------------------------------------------------
// Restore: preflight
// ---------------------------------------------------------------------------

export interface RestorePreflightSummary {
  archive: {
    path: string
    sha256: string
    sizeBytes: number
    createdAt: string
    kind: string
    appVersion: string
    archiveFormatVersion: number
    schemaVersion: number
  }
  store: BackupStoreIdentity
  counts: Record<string, number>
  aggregates: BackupAggregates
  checks: ReconciliationCheck[]
  attachments: { count: number; rxCount: number; totalBytes: number; verified: boolean }
  space: { requiredBytes: number; freeBytes: number | null; sufficient: boolean; unknown: boolean }
  current: { schemaVersion: number; storeName: string | null; counts: Record<string, number>; aggregates: BackupAggregates } | null
  countsDelta: Array<{ table: string; backup: number; current: number; delta: number }>
  warnings: string[]
  expiresAt: string
  freshInstallation: boolean
}

interface StoredRestoreRequest {
  version: 1
  tokenHash: string
  archivePath: string
  archiveSha256: string
  createdAt: string
  expiresAt: string
  freshInstallation: boolean
  actorUserId: string | null
  actorStoreId: string | null
  summary: RestorePreflightSummary
}

function restoreRequestsDir(dataDir: string): string {
  return join(resolve(dataDir), RESTORE_REQUESTS_DIR)
}

function cleanupRestoreRequests(dataDir: string, now: Date): void {
  const dir = restoreRequestsDir(dataDir)
  if (!existsSync(dir)) return
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue
    try {
      const req = JSON.parse(readFileSync(join(dir, name), 'utf8')) as Partial<StoredRestoreRequest>
      if (!req.expiresAt || Date.parse(req.expiresAt) <= now.getTime()) rmSync(join(dir, name), { force: true })
    } catch {
      rmSync(join(dir, name), { force: true })
    }
  }
}

function currentStateForPreflight(db: Db): { schemaVersion: number; storeName: string | null; counts: Record<string, number>; aggregates: BackupAggregates } | null {
  let storeName: string | null = null
  try {
    const row = db.prepare('SELECT name FROM stores ORDER BY created_at LIMIT 1').get() as { name: string } | undefined
    storeName = row?.name ?? null
  } catch {
    storeName = null
  }
  try {
    return { schemaVersion: schemaVersionOf(db), storeName, counts: countAllTables(db), aggregates: computeAggregates(db) }
  } catch {
    return null
  }
}

function buildRestoreSummary(
  inspected: InspectedArchive,
  db: Db,
  freshInstallation: boolean,
  expiresAt: string,
): RestorePreflightSummary {
  const manifest = inspected.manifest
  const current = freshInstallation ? null : currentStateForPreflight(db)
  const tables = new Set<string>([...Object.keys(manifest.counts), ...Object.keys(current?.counts ?? {})])
  const countsDelta = [...tables]
    .sort()
    .map((table) => {
      const backup = manifest.counts[table] ?? 0
      const currentCount = current?.counts[table] ?? 0
      return { table, backup, current: currentCount, delta: backup - currentCount }
    })
    .filter((row) => row.backup !== 0 || row.current !== 0)
  return {
    archive: {
      path: inspected.archivePath,
      sha256: inspected.archiveSha256,
      sizeBytes: inspected.sizeBytes,
      createdAt: manifest.createdAt,
      kind: manifest.kind,
      appVersion: manifest.appVersion,
      archiveFormatVersion: manifest.formatVersion,
      schemaVersion: manifest.schemaVersion,
    },
    store: manifest.store,
    counts: manifest.counts,
    aggregates: manifest.aggregates,
    checks: inspected.reconciliation.checks,
    attachments: {
      count: manifest.attachments.length,
      rxCount: manifest.attachments.filter((a) => a.kind === 'prescription').length,
      totalBytes: manifest.attachments.reduce((sum, a) => sum + a.sizeBytes, 0),
      verified: true,
    },
    space: inspected.space,
    current,
    countsDelta,
    warnings: manifest.warnings ?? [],
    expiresAt,
    freshInstallation,
  }
}

interface PreflightInternalOptions {
  db: Db
  dataDir: string
  now: Date
  archivePath: string
  passphrase: string
  freshInstallation: boolean
  actor?: { userId: string; storeId: string } | null
  freeBytes?: (dir: string) => number | null
}

function pendingRestoreConflict(dataDir: string): AppError {
  const pending = getPendingRestoreInfo(dataDir)
  return new AppError(409, 'RESTORE_PENDING', 'A verified restore is already staged and will be applied when the app restarts.', {
    hint: 'Restart the app to apply the staged restore before verifying another archive. On a configured installation the owner can cancel it from Settings → Backup & restore; on a fresh installation, stop the app and delete restore-pending.json and restore-staging/ from the data directory to abandon it.',
    ...(pending?.restoreId ? { details: { restoreId: pending.restoreId } } : {}),
  })
}

function assertNoPendingUpdate(dataDir: string): void {
  // SYS-15: an update whose marker is still present is pending/interrupted; do
  // not let a restore run on top of it (restart reconciles/stops first).
  if (existsSync(join(resolve(dataDir), 'update-pending.json'))) {
    throw new AppError(409, 'UPDATE_PENDING', 'An update is pending for the next start; a backup restore cannot run until it is reconciled.', {
      hint: 'Restart the app to reconcile the interrupted update (startup stops if it cannot be reconciled safely), then restore the backup. No data was activated.',
    })
  }
}

function preflightRestoreInternal(options: PreflightInternalOptions): { summary: RestorePreflightSummary; token: string } {
  assertPassphrase(options.passphrase)
  assertNoPendingUpdate(options.dataDir)
  if (getPendingRestoreInfo(options.dataDir)) throw pendingRestoreConflict(options.dataDir)
  cleanupRestoreRequests(options.dataDir, options.now)
  const inspected = inspectArchiveFile(options.archivePath, options.passphrase, { dataDir: options.dataDir, freeBytes: options.freeBytes, currentSchemaVersion: schemaVersionOf(options.db) })
  const expiresAt = new Date(options.now.getTime() + RESTORE_REQUEST_TTL_MS).toISOString()
  const summary = buildRestoreSummary(inspected, options.db, options.freshInstallation, expiresAt)
  const token = randomBytes(24).toString('base64url')
  const tokenHash = sha256Hex(token)
  const dir = restoreRequestsDir(options.dataDir)
  mkdirSync(dir, { recursive: true })
  const request: StoredRestoreRequest = {
    version: 1,
    tokenHash,
    archivePath: inspected.archivePath,
    archiveSha256: inspected.archiveSha256,
    createdAt: options.now.toISOString(),
    expiresAt,
    freshInstallation: options.freshInstallation,
    actorUserId: options.actor?.userId ?? null,
    actorStoreId: options.actor?.storeId ?? null,
    summary,
  }
  writePrivateFile(dir, `${tokenHash}.json`, JSON.stringify(request, null, 2))
  if (options.actor && !options.freshInstallation) {
    try {
      writeAudit(options.db, {
        storeId: options.actor.storeId,
        actorUserId: options.actor.userId,
        action: 'backup.restore.preflight',
        entityType: 'restore',
        entityId: inspected.archiveSha256.slice(0, 16),
        metadata: { archiveSha256: inspected.archiveSha256, store: inspected.manifest.store, counts: inspected.manifest.counts, attachments: inspected.manifest.attachments.length },
        now: options.now,
      })
    } catch {
      /* preflight is still valid even if the optional audit write fails */
    }
  }
  return { summary, token }
}

export function preflightRestore(ctx: ServiceContext, input: { archivePath: string; passphrase: string }, freeBytes?: (dir: string) => number | null): { summary: RestorePreflightSummary; token: string } {
  assertPermission(ctx, 'backup.manage')
  return preflightRestoreInternal({
    db: ctx.db,
    dataDir: ctx.dataDir,
    now: ctx.now(),
    archivePath: input.archivePath,
    passphrase: input.passphrase,
    freshInstallation: false,
    actor: { userId: ctx.actor.userId, storeId: ctx.actor.storeId },
    freeBytes,
  })
}

/** Fresh-installation restore preflight. Caller must have verified `needsSetup`. */
export function preflightFreshRestore(
  db: Db,
  dataDir: string,
  now: Date,
  input: { archivePath: string; passphrase: string },
  freeBytes?: (dir: string) => number | null,
): { summary: RestorePreflightSummary; token: string } {
  return preflightRestoreInternal({ db, dataDir, now, archivePath: input.archivePath, passphrase: input.passphrase, freshInstallation: true, actor: null, freeBytes })
}

// ---------------------------------------------------------------------------
// Restore: staging / activation (applied on next startup)
// ---------------------------------------------------------------------------

export interface RestoreActivationResult {
  status: 'restart_required'
  restoreId: string
  archive: { path: string; sha256: string; createdAt: string }
  store: BackupStoreIdentity
  counts: Record<string, number>
  aggregates: BackupAggregates
  safetyBackupPath: string | null
  safetyBackupSha256: string | null
  stagedAt: string
  guidance: string[]
}

interface PendingRestoreMarker {
  version: 1
  restoreId: string
  stagedAt: string
  archivePath: string
  archiveSha256: string
  archiveCreatedAt: string
  archiveKind: string
  schemaVersion: number
  appVersion: string
  store: BackupStoreIdentity
  counts: Record<string, number>
  aggregates: BackupAggregates
  dbFile: string
  stageDir: string
  /** Artifact slot names that existed at the live location before the swap began. */
  priorLiveArtifacts: string[]
  safetyBackupPath: string | null
  safetyBackupSha256: string | null
  source: 'existing-installation' | 'fresh-installation'
  actorUserId: string | null
  actorStoreId: string | null
  db: { file: string; sha256: string; size: number }
  attachmentKey: { file: string; sha256: string; size: number } | null
  attachments: BackupAttachmentRef[]
  files: Array<{ path: string; sha256: string; size: number }>
}

export interface PendingRestoreInfo {
  restoreId: string
  stagedAt: string
  store: BackupStoreIdentity | null
  counts: Record<string, number> | null
  safetyBackupPath: string | null
  source: string | null
  archiveSha256: string | null
  archivePath?: string | null
  status: 'pending' | 'invalid'
  error?: string
}

function pendingRestorePath(dataDir: string): string {
  return join(resolve(dataDir), RESTORE_PENDING_FILE)
}

export function getPendingRestoreInfo(dataDir: string): PendingRestoreInfo | null {
  const path = pendingRestorePath(dataDir)
  if (!existsSync(path)) return null
  try {
    const marker = JSON.parse(readFileSync(path, 'utf8')) as PendingRestoreMarker
    if (!marker || marker.version !== 1 || !marker.restoreId || !marker.store) throw new Error('invalid pending restore marker')
    return {
      restoreId: marker.restoreId,
      stagedAt: marker.stagedAt,
      store: marker.store,
      counts: marker.counts ?? null,
      safetyBackupPath: marker.safetyBackupPath ?? null,
      source: marker.source ?? null,
      archiveSha256: marker.archiveSha256 ?? null,
      archivePath: marker.archivePath ?? null,
      status: 'pending',
    }
  } catch (error) {
    return {
      restoreId: 'invalid',
      stagedAt: '',
      store: null,
      counts: null,
      safetyBackupPath: null,
      source: null,
      archiveSha256: null,
      status: 'invalid',
      error: (error as Error)?.message ?? 'The pending restore marker is invalid.',
    }
  }
}

export interface PendingRestoreCleanupOptions {
  now?: Date
  reason?: string
}

/** Remove a staged restore before it is applied (owner cancels / fresh setup abandoned). */
export function discardPendingRestore(dataDir: string, options: PendingRestoreCleanupOptions = {}): { cancelled: boolean; restoreId?: string } {
  const markerPath = pendingRestorePath(dataDir)
  if (!existsSync(markerPath)) return { cancelled: false }
  let marker: PendingRestoreMarker | null = null
  try {
    marker = JSON.parse(readFileSync(markerPath, 'utf8')) as PendingRestoreMarker
  } catch {
    marker = null
  }
  if (marker?.stageDir) {
    try {
      const stage = safeResolveWithin(dataDir, marker.stageDir)
      if (isPathInside(join(resolve(dataDir), RESTORE_STAGING_DIR), stage)) removePath(stage)
    } catch {
      /* best effort */
    }
  }
  rmSync(markerPath, { force: true })
  appendRestoreLog(dataDir, {
    at: (options.now ?? new Date()).toISOString(),
    restoreId: marker?.restoreId ?? null,
    status: 'cancelled',
    reason: options.reason ?? 'cancelled before restart',
    archiveSha256: marker?.archiveSha256 ?? null,
    storeName: marker?.store?.name ?? null,
  })
  return { cancelled: true, ...(marker?.restoreId ? { restoreId: marker.restoreId } : {}) }
}

export function cancelPendingRestore(ctx: ServiceContext): { cancelled: boolean; restoreId?: string } {
  assertPermission(ctx, 'backup.manage')
  const pending = getPendingRestoreInfo(ctx.dataDir)
  const result = discardPendingRestore(ctx.dataDir, { now: ctx.now(), reason: 'cancelled by owner before restart' })
  if (result.cancelled) {
    try {
      writeAudit(ctx.db, {
        storeId: ctx.actor.storeId,
        actorUserId: ctx.actor.userId,
        action: 'backup.restore.cancelled',
        entityType: 'restore',
        entityId: result.restoreId ?? null,
        metadata: { previousStore: pending?.store?.name ?? null },
        now: ctx.now(),
      })
    } catch {
      /* best effort */
    }
  }
  return result
}

interface RestoreLogEntry {
  at: string
  restoreId: string | null
  status: 'applied' | 'failed' | 'rolled_back' | 'cancelled'
  reason?: string
  error?: string
  archiveSha256?: string | null
  storeName?: string | null
  safetyBackupPath?: string | null
  rollbackDir?: string | null
  counts?: Record<string, number> | null
  aggregates?: BackupAggregates | null
}

function appendRestoreLog(dataDir: string, entry: RestoreLogEntry): void {
  try {
    const path = join(resolve(dataDir), RESTORE_LOG_FILE)
    let entries: RestoreLogEntry[] = []
    if (existsSync(path)) {
      try {
        const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
        if (Array.isArray(parsed)) entries = parsed as RestoreLogEntry[]
      } catch {
        entries = []
      }
    }
    entries.push(entry)
    atomicWriteJson(path, entries.slice(-20))
  } catch {
    /* the restore log is diagnostic evidence, not a correctness dependency */
  }
}

export function readRestoreLog(dataDir: string): RestoreLogEntry[] {
  try {
    const path = join(resolve(dataDir), RESTORE_LOG_FILE)
    if (!existsSync(path)) return []
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
    return Array.isArray(parsed) ? (parsed as RestoreLogEntry[]) : []
  } catch {
    return []
  }
}

interface ActivateInternalOptions {
  db: Db
  dataDir: string
  now: Date
  archivePath: string
  passphrase: string
  preflightToken: string
  confirmation: string
  freshInstallation: boolean
  actor?: { userId: string; storeId: string } | null
  freeBytes?: (dir: string) => number | null
}

function readRestoreRequest(dataDir: string, token: string): StoredRestoreRequest {
  if (!token || token.length < 16) throw new AppError(400, 'RESTORE_PREFLIGHT_REQUIRED', 'Verify the backup archive before restoring it.')
  const tokenHash = sha256Hex(token)
  if (!/^[0-9a-f]{64}$/.test(tokenHash)) throw new AppError(400, 'RESTORE_PREFLIGHT_REQUIRED', 'Verify the backup archive before restoring it.')
  const file = join(restoreRequestsDir(dataDir), `${tokenHash}.json`)
  if (!existsSync(file)) throw new AppError(400, 'RESTORE_PREFLIGHT_REQUIRED', 'This restore verification has expired or was already used. Verify the archive again.')
  let req: StoredRestoreRequest
  try {
    req = JSON.parse(readFileSync(file, 'utf8')) as StoredRestoreRequest
  } catch {
    throw new AppError(400, 'RESTORE_PREFLIGHT_REQUIRED', 'The stored restore verification is unreadable. Verify the archive again.')
  }
  if (req.version !== 1 || req.tokenHash !== tokenHash) throw new AppError(400, 'RESTORE_PREFLIGHT_REQUIRED', 'Verify the backup archive before restoring it.')
  return req
}

function activateRestoreInternal(options: ActivateInternalOptions): RestoreActivationResult {
  const { db, dataDir, now } = options
  if (options.confirmation !== RESTORE_CONFIRMATION_PHRASE) {
    throw badRequest('RESTORE_CONFIRMATION_REQUIRED', `Restoring replaces all current data. Type ${RESTORE_CONFIRMATION_PHRASE} to confirm the restore.`)
  }
  assertPassphrase(options.passphrase)
  assertNoPendingUpdate(dataDir)
  if (getPendingRestoreInfo(dataDir)) throw pendingRestoreConflict(dataDir)
  const req = readRestoreRequest(dataDir, options.preflightToken)
  if (Date.parse(req.expiresAt) <= now.getTime()) {
    throw new AppError(400, 'RESTORE_PREFLIGHT_EXPIRED', 'The restore verification has expired. Verify the archive again.')
  }
  if (req.freshInstallation !== options.freshInstallation) {
    throw new AppError(409, 'RESTORE_PREFLIGHT_MISMATCH', 'This restore verification was created for a different installation state. Verify the archive again.')
  }
  if (resolve(req.archivePath) !== resolve(options.archivePath)) {
    throw new AppError(409, 'ARCHIVE_CHANGED', 'The selected archive differs from the one that was verified. Verify the archive again.', {
      hint: 'No data was activated.',
    })
  }
  // Re-verify the archive from scratch: a file changed after preflight must
  // never be activated.
  const inspected = inspectArchiveFile(options.archivePath, options.passphrase, { dataDir, freeBytes: options.freeBytes, currentSchemaVersion: schemaVersionOf(db) })
  if (inspected.archiveSha256 !== req.archiveSha256) {
    throw new AppError(409, 'ARCHIVE_CHANGED', 'The backup file changed after it was verified. Verify the archive again.', {
      hint: 'The archive was modified or replaced after verification; nothing was activated.',
    })
  }
  if (!inspected.space.sufficient) {
    throw new AppError(409, 'DISK_SPACE_INSUFFICIENT', `Not enough free space on the data drive for the restore (${formatBytes(inspected.space.requiredBytes)} needed, ${formatBytes(inspected.space.freeBytes ?? 0)} free).`, {
      hint: 'Free space on the data drive or choose a smaller archive, then verify again. No data was activated.',
      details: { requiredBytes: inspected.space.requiredBytes, freeBytes: inspected.space.freeBytes },
    })
  }
  const manifest = inspected.manifest
  const entries = inspected.opened.entries
  const existingStores = scalarNumber(db, 'SELECT COUNT(*) AS c FROM stores')
  const hasExistingInstallation = !options.freshInstallation && existingStores > 0
  const nowIso = now.toISOString()
  const restoreId = newId()

  // Restore may only replace a database inside the protected data directory.
  const dbFile = resolve(currentDbFile(db, dataDir))
  if (!isPathInsideReal(dataDir, dbFile)) {
    throw new AppError(409, 'RESTORE_DB_PATH_UNSUPPORTED', 'Restore is only supported when the live database is inside the data directory.', {
      hint: 'Move the database under the data directory (PHARMACY_DB_PATH inside PHARMACY_DATA_DIR) before restoring. No data was activated.',
    })
  }
  // Snapshot which live artifacts exist before any move, so an interrupted swap
  // can be reversed from disk alone (see restorePriorArtifacts).
  const priorLiveArtifacts = priorLiveArtifactNames(dataDir, dbFile)

  // 1. Safety backup of the current installation before anything is staged.
  let safetyBackupPath: string | null = null
  let safetyBackupSha256: string | null = null
  if (hasExistingInstallation) {
    const safetyDir = join(resolve(dataDir), SAFETY_BACKUP_DIR)
    const safety = createBackup({
      db,
      dataDir,
      storeId: options.actor?.storeId ?? (db.prepare('SELECT id FROM stores ORDER BY created_at LIMIT 1').get() as { id: string }).id,
      now,
      actorUserId: options.actor?.userId ?? null,
      kind: 'pre-restore',
      triggerSource: 'restore-safety',
      passphrase: options.passphrase,
      freshFromPassphrase: true,
      destinationDir: safetyDir,
      retainCount: SAFETY_BACKUP_KEEP,
      audit: true,
      freeBytes: options.freeBytes,
    })
    safetyBackupPath = safety.archivePath
    safetyBackupSha256 = safety.archiveSha256
  }

  // 2. Stage the restored files in the data directory.
  const stageRel = `${RESTORE_STAGING_DIR}/${restoreId}`
  const stageAbs = join(resolve(dataDir), RESTORE_STAGING_DIR, restoreId)
  try {
    mkdirSync(stageAbs, { recursive: true })
    const dbBytes = entries.get('database.sqlite')
    if (!dbBytes) throw new Error('database snapshot missing from payload')
    writeFileSync(join(stageAbs, 'database.sqlite'), dbBytes)
    const keyBytes = entries.get('attachment.key')
    if (keyBytes) writeFileSync(join(stageAbs, 'attachment.key'), keyBytes, { mode: 0o600 })
    mkdirSync(join(stageAbs, 'attachments'), { recursive: true })
    for (const attachment of manifest.attachments) {
      const bytes = entries.get(attachment.path)
      if (!bytes) throw new Error(`attachment entry missing: ${attachment.path}`)
      const abs = safeResolveWithin(join(stageAbs, 'attachments'), attachment.path.replace(/^attachments\//, ''))
      mkdirSync(dirname(abs), { recursive: true })
      writeFileSync(abs, bytes, { mode: 0o600 })
    }
  } catch (error) {
    removePath(stageAbs)
    throw new AppError(500, 'RESTORE_STAGING_FAILED', `The backup could not be staged: ${(error as Error)?.message ?? 'unknown error'}`, { hint: 'Nothing was activated. Check free space on the data drive and try again.' })
  }

  // 3. Build the pending marker and verify staged files against it.
  const files: PendingRestoreMarker['files'] = []
  const pushFile = (relativePath: string): void => {
    const abs = join(stageAbs, relativePath)
    const bytes = readFileSync(abs)
    files.push({ path: relativePath, sha256: sha256Buffer(bytes), size: bytes.length })
  }
  try {
    pushFile('database.sqlite')
    if (manifest.attachments.length > 0) pushFile('attachment.key')
    for (const attachment of manifest.attachments) pushFile(attachment.path)
  } catch (error) {
    removePath(stageAbs)
    throw new AppError(500, 'RESTORE_STAGING_FAILED', `The staged restore could not be read back: ${(error as Error)?.message ?? 'unknown error'}`)
  }
  const dbBytes = entries.get('database.sqlite')!
  const keyBytes = entries.get('attachment.key') ?? null
  const marker: PendingRestoreMarker = {
    version: 1,
    restoreId,
    stagedAt: nowIso,
    archivePath: resolve(options.archivePath),
    archiveSha256: inspected.archiveSha256,
    archiveCreatedAt: manifest.createdAt,
    archiveKind: manifest.kind,
    schemaVersion: manifest.schemaVersion,
    appVersion: manifest.appVersion,
    store: manifest.store,
    counts: manifest.counts,
    aggregates: manifest.aggregates,
    dbFile,
    stageDir: stageRel,
    priorLiveArtifacts,
    safetyBackupPath,
    safetyBackupSha256,
    source: hasExistingInstallation ? 'existing-installation' : 'fresh-installation',
    actorUserId: options.actor?.userId ?? null,
    actorStoreId: options.actor?.storeId ?? null,
    db: { file: 'database.sqlite', sha256: sha256Buffer(dbBytes), size: dbBytes.length },
    attachmentKey: keyBytes ? { file: 'attachment.key', sha256: sha256Buffer(keyBytes), size: keyBytes.length } : null,
    attachments: manifest.attachments,
    files,
  }
  try {
    atomicWriteJson(pendingRestorePath(dataDir), marker)
  } catch (error) {
    removePath(stageAbs)
    throw new AppError(500, 'RESTORE_STAGING_FAILED', `The restore could not be activated: ${(error as Error)?.message ?? 'unknown error'}`, { hint: 'Nothing was activated. Check free space and retry.' })
  }
  try {
    rmSync(join(restoreRequestsDir(dataDir), `${sha256Hex(options.preflightToken)}.json`), { force: true })
  } catch {
    /* the request will expire on its own */
  }
  if (options.actor) {
    try {
      writeAudit(db, {
        storeId: options.actor.storeId,
        actorUserId: options.actor.userId,
        action: 'backup.restore.staged',
        entityType: 'restore',
        entityId: restoreId,
        metadata: {
          archiveSha256: inspected.archiveSha256,
          restoredStore: manifest.store,
          counts: manifest.counts,
          safetyBackupPath,
          note: 'Restore is staged and will be applied on the next app start.',
        },
        now,
      })
    } catch {
      /* the staged restore remains valid even if this optional audit write fails */
    }
  }
  return {
    status: 'restart_required',
    restoreId,
    archive: { path: resolve(options.archivePath), sha256: inspected.archiveSha256, createdAt: manifest.createdAt },
    store: manifest.store,
    counts: manifest.counts,
    aggregates: manifest.aggregates,
    safetyBackupPath,
    safetyBackupSha256,
    stagedAt: nowIso,
    guidance: [
      'The backup was verified and staged. Your current data has not been replaced yet.',
      'Close this browser window and restart the Pharmacy POC app. The restore is applied before the database opens.',
      safetyBackupPath ? `A pre-restore safety backup was saved at: ${safetyBackupPath}` : 'No existing store data was present, so no pre-restore safety backup was needed.',
      'After the restart, sign in with the accounts that were in the backup. If the app reports a failed restore it automatically rolls back to your previous data.',
      ...(hasExistingInstallation
        ? []
        : [
            'On a fresh installation the staged restore has no owner session to cancel it: it is applied by the next start. To abandon it, stop the app and delete restore-pending.json and restore-staging/ from the data directory before starting again.',
          ]),
    ],
  }
}

export function activateRestore(
  ctx: ServiceContext,
  input: { archivePath: string; passphrase: string; preflightToken: string; confirmation: string },
  freeBytes?: (dir: string) => number | null,
): RestoreActivationResult {
  assertPermission(ctx, 'backup.manage')
  return activateRestoreInternal({
    db: ctx.db,
    dataDir: ctx.dataDir,
    now: ctx.now(),
    archivePath: input.archivePath,
    passphrase: input.passphrase,
    preflightToken: input.preflightToken,
    confirmation: input.confirmation,
    freshInstallation: false,
    actor: { userId: ctx.actor.userId, storeId: ctx.actor.storeId },
    freeBytes,
  })
}

/** Fresh-installation restore activation. Caller must have verified `needsSetup`. */
export function activateFreshRestore(
  db: Db,
  dataDir: string,
  now: Date,
  input: { archivePath: string; passphrase: string; preflightToken: string; confirmation: string },
  freeBytes?: (dir: string) => number | null,
): RestoreActivationResult {
  return activateRestoreInternal({ db, dataDir, now, archivePath: input.archivePath, passphrase: input.passphrase, preflightToken: input.preflightToken, confirmation: input.confirmation, freshInstallation: true, actor: null, freeBytes })
}

// ---------------------------------------------------------------------------
// Restore: apply on startup (atomic file swap with rollback + reconciliation)
// ---------------------------------------------------------------------------

export interface ApplyPendingRestoreResult {
  applied: boolean
  status: 'applied' | 'failed' | 'rolled_back' | 'none'
  restoreId?: string
  store?: BackupStoreIdentity
  counts?: Record<string, number>
  aggregates?: BackupAggregates
  reconciled?: boolean
  rollbackDir?: string | null
  safetyBackupPath?: string | null
  error?: string
  errorCode?: string
}

function verifyRestoredDatabase(
  dbFile: string,
  marker: PendingRestoreMarker,
  dataDir: string,
): { reconciliation: Reconciliation; attachmentsVerified: number } {
  const check = new DatabaseSync(dbFile, { readOnly: true })
  try {
    const reconciliation = computeReconciliation(check)
    if (reconciliation.integrity !== 'ok') throw new Error(`integrity check failed: ${reconciliation.integrity}`)
    if (schemaVersionOf(check) !== marker.schemaVersion) throw new Error('schema version does not match the backup manifest')
    if (JSON.stringify(reconciliation.counts) !== JSON.stringify(marker.counts)) throw new Error('restored table counts do not match the backup manifest')
    if (JSON.stringify(reconciliation.aggregates) !== JSON.stringify(marker.aggregates)) throw new Error('restored stock/invoice/ledger totals do not match the backup manifest')
    const failed = reconciliation.checks.filter((c) => !c.ok)
    if (failed.length > 0) throw new Error(`reconciliation failed: ${failed.map((c) => c.label).join('; ')}`)
    // Verify restored attachments against the restored key and database rows.
    const rows = check.prepare('SELECT * FROM attachments ORDER BY id').all() as unknown as SnapshotAttachmentRow[]
    if (rows.length !== marker.attachments.length) throw new Error('restored attachment rows do not match the backup manifest')
    const keyPath = join(resolve(dataDir), 'attachment.key')
    let key: Buffer | null = null
    try {
      key = existsSync(keyPath) ? decodeAttachmentKeyFile(readFileSync(keyPath)) : null
    } catch {
      throw new Error('restored attachment key is invalid')
    }
    if (rows.length > 0 && !key) throw new Error('restored attachment key is missing')
    const byId = new Map(marker.attachments.map((a) => [a.id, a]))
    for (const row of rows) {
      const ref = byId.get(row.id)
      if (!ref || ref.path !== row.storage_path.replaceAll('\\', '/') || ref.plainSha256 !== row.sha256) throw new Error(`restored attachment ${row.id} does not match the manifest`)
      if (!key) throw new Error('attachment key missing')
      const abs = safeResolveWithin(dataDir, row.storage_path)
      if (!existsSync(abs)) throw new Error(`restored attachment file is missing: ${row.storage_path}`)
      const bytes = readFileSync(abs)
      if (sha256Buffer(bytes) !== ref.sha256) throw new Error(`restored attachment checksum mismatch: ${row.id}`)
      const decipher = createDecipher(row.iv, row.auth_tag, key)
      const plain = Buffer.concat([decipher.update(bytes), decipher.final()])
      if (plain.length !== row.size_bytes || sha256Buffer(plain) !== row.sha256) throw new Error(`restored attachment failed decryption verification: ${row.id}`)
    }
    return { reconciliation, attachmentsVerified: rows.length }
  } finally {
    try {
      check.close()
    } catch {
      /* already closed */
    }
  }
}

function readMarkerForApply(dataDir: string): PendingRestoreMarker {
  const path = pendingRestorePath(dataDir)
  const raw = readFileSync(path, 'utf8')
  const marker = JSON.parse(raw) as PendingRestoreMarker
  if (
    !marker ||
    marker.version !== 1 ||
    !marker.restoreId ||
    !marker.stageDir ||
    !marker.dbFile ||
    !marker.counts ||
    !marker.aggregates ||
    !Array.isArray(marker.files) ||
    !Array.isArray(marker.priorLiveArtifacts)
  ) {
    throw new Error('pending restore marker is incomplete')
  }
  return marker
}

interface RestoreArtifactSlot {
  name: string
  live: string
}

/**
 * The five live paths a restore swap touches. `name` is the same name used in
 * the rollback folder so an interrupted swap can be reversed from disk alone.
 */
function restoreArtifactSlots(root: string, liveDb: string): RestoreArtifactSlot[] {
  const dbBase = basename(liveDb)
  return [
    { name: dbBase, live: liveDb },
    { name: dbBase + '-wal', live: liveDb + '-wal' },
    { name: dbBase + '-shm', live: liveDb + '-shm' },
    { name: 'attachment.key', live: join(root, 'attachment.key') },
    { name: 'attachments', live: join(root, 'attachments') },
  ]
}

/** Artifact slot names that exist at the live location right now (recorded at activation). */
function priorLiveArtifactNames(root: string, liveDb: string): string[] {
  return restoreArtifactSlots(root, liveDb)
    .filter((slot) => existsSync(slot.live))
    .map((slot) => slot.name)
}

function cleanupStagingDir(root: string, stageRel: string): void {
  try {
    const stageAbs = safeResolveWithin(root, stageRel)
    if (isPathInside(join(root, RESTORE_STAGING_DIR), stageAbs)) removePath(stageAbs)
  } catch {
    /* best effort plaintext-staging cleanup */
  }
}

/** Keep a small number of pre-restore rollback copies (they contain a plaintext database). */
export function pruneRollbackDirs(root: string, keep = 3): void {
  try {
    const dir = join(resolve(root), RESTORE_ROLLBACK_DIR)
    if (!existsSync(dir)) return
    const entries = readdirSync(dir)
      .map((name) => {
        let mtime = 0
        try {
          mtime = statSync(join(dir, name)).mtimeMs
        } catch {
          mtime = 0
        }
        return { name, mtime }
      })
      .sort((a, b) => b.mtime - a.mtime || b.name.localeCompare(a.name))
    for (const entry of entries.slice(Math.max(0, keep))) removePath(join(dir, entry.name))
  } catch {
    /* retention is best effort; correctness never depends on it */
  }
}

/**
 * Put the previous live installation back from the rollback folder.
 *
 * Recovery is deliberately driven by `marker.priorLiveArtifacts` (what existed
 * before the swap), not by guessing from the current file tree:
 *   - a slot present in the rollback folder → move it back over whatever is live;
 *   - a slot that did not exist before the swap → remove any live counterpart
 *     (it can only be a file the interrupted swap moved in);
 *   - a slot that existed before the swap but is absent from the rollback
 *     folder → it was never stashed or has already been put back; leave it.
 * This makes recovery safe after any interruption point: partial stash, full
 * stash, partially applied stage, partially completed rollback, or a crash
 * after staging was removed but before the marker was cleared.
 */
function restorePriorArtifacts(root: string, marker: PendingRestoreMarker, move: typeof movePath): void {
  const liveDb = resolve(marker.dbFile)
  const rollbackDir = join(root, RESTORE_ROLLBACK_DIR, marker.restoreId)
  const prior = new Set(marker.priorLiveArtifacts)
  for (const slot of restoreArtifactSlots(root, liveDb)) {
    const inRollback = join(rollbackDir, slot.name)
    if (existsSync(inRollback)) {
      removePath(slot.live)
      move(inRollback, slot.live)
    } else if (!prior.has(slot.name)) {
      // The previous installation did not have this artifact; anything live is
      // a new file from the interrupted/rolled-back swap.
      removePath(slot.live)
    }
  }
  // The old database always existed before the swap; it must be live again.
  if (prior.has(basename(liveDb)) && !existsSync(liveDb)) {
    throw new Error('the previous database was not restored to its live path')
  }
  if (existsSync(liveDb)) {
    const check = new DatabaseSync(liveDb, { readOnly: true })
    try {
      const row = check.prepare('PRAGMA quick_check').get() as Record<string, unknown> | undefined
      const value = row ? String(Object.values(row)[0]) : 'unknown'
      if (value !== 'ok') throw new Error(`the previous database failed its integrity check after rollback: ${value}`)
    } finally {
      try {
        check.close()
      } catch {
        /* already closed */
      }
    }
  }
}

export interface ApplyPendingRestoreOptions {
  /** Test seam: inject a failing move for deterministic interrupted-swap tests. Defaults to the real rename/copy. */
  move?: typeof movePath
}

export function applyPendingRestore(dataDir: string, options: ApplyPendingRestoreOptions = {}): ApplyPendingRestoreResult {
  const root = resolve(dataDir)
  const markerPath = pendingRestorePath(root)
  if (!existsSync(markerPath)) return { applied: false, status: 'none' }
  const move = options.move ?? movePath
  const now = new Date()
  let marker: PendingRestoreMarker
  try {
    marker = readMarkerForApply(root)
  } catch (error) {
    // A corrupt marker means we cannot know what was intended; never apply it.
    try {
      renameSync(markerPath, `${markerPath}.invalid-${Date.now()}`)
    } catch {
      /* leave the marker for the operator; do not touch live data */
    }
    appendRestoreLog(root, { at: now.toISOString(), restoreId: null, status: 'failed', error: `Pending restore marker could not be read: ${(error as Error)?.message ?? 'invalid'}`, reason: 'invalid marker ignored; existing data untouched' })
    return { applied: false, status: 'failed', error: 'PENDING_RESTORE_MARKER_INVALID' }
  }

  const liveDb = resolve(marker.dbFile)
  if (!isPathInsideReal(root, liveDb)) {
    // A pending restore may only ever replace a database inside the protected
    // data directory. Never move/delete paths outside it.
    try {
      renameSync(markerPath, `${markerPath}.unsupported-${Date.now()}`)
    } catch {
      /* leave the marker for the operator */
    }
    appendRestoreLog(root, { at: now.toISOString(), restoreId: marker.restoreId, status: 'failed', error: `Pending restore targets a database outside the data directory (${liveDb}); refused.`, storeName: marker.store?.name ?? null })
    return { applied: false, status: 'failed', restoreId: marker.restoreId, error: 'RESTORE_DB_PATH_UNSUPPORTED', errorCode: 'RESTORE_DB_PATH_UNSUPPORTED' }
  }
  const stageAbs = safeResolveWithin(root, marker.stageDir)
  const stageInside = isPathInside(join(root, RESTORE_STAGING_DIR), stageAbs)
  const rollbackDir = join(root, RESTORE_ROLLBACK_DIR, marker.restoreId)
  const slotNames = new Set(restoreArtifactSlots(root, liveDb).map((slot) => slot.name))
  const rollbackEntries = existsSync(rollbackDir) ? readdirSync(rollbackDir) : []
  const swapStarted = rollbackEntries.some((name) => slotNames.has(name))

  // 0. Interrupted swap / interrupted rollback from an earlier start. The
  //    rollback folder is the only copy of the previous data — never delete or
  //    overwrite it; restore the previous artifacts, clean the plaintext
  //    staging and report rolled_back.
  if (swapStarted) {
    try {
      restorePriorArtifacts(root, marker, move)
    } catch (error) {
      appendRestoreLog(root, {
        at: new Date().toISOString(),
        restoreId: marker.restoreId,
        status: 'failed',
        error: `Recovering an interrupted restore failed: ${(error as Error)?.message ?? 'unknown'}. Rollback folder kept at ${rollbackDir}.`,
        storeName: marker.store?.name ?? null,
        rollbackDir,
        archiveSha256: marker.archiveSha256,
        safetyBackupPath: marker.safetyBackupPath,
      })
      // Startup must stop: live data may be half-applied. The marker and the
      // rollback folder are kept so the next start (or the operator) can retry.
      throw new Error(
        `Recovering an interrupted restore failed: ${(error as Error)?.message ?? 'unknown'}. Startup stopped; live data may be incomplete. ` +
          `Keep ${rollbackDir} and restore manually from ${marker.safetyBackupPath ?? 'the pre-restore safety backup'} if needed.`,
      )
    }
    cleanupStagingDir(root, marker.stageDir)
    rmSync(markerPath, { force: true })
    pruneRollbackDirs(root)
    appendRestoreLog(root, {
      at: new Date().toISOString(),
      restoreId: marker.restoreId,
      status: 'rolled_back',
      reason: 'an interrupted swap was detected on startup; previous live artifacts were restored from the rollback folder and the staged plaintext was removed',
      storeName: marker.store?.name ?? null,
      rollbackDir,
      archiveSha256: marker.archiveSha256,
      safetyBackupPath: marker.safetyBackupPath,
    })
    return {
      applied: false,
      status: 'rolled_back',
      restoreId: marker.restoreId,
      error: 'RESTORE_INTERRUPTED_ROLLED_BACK',
      errorCode: 'RESTORE_INTERRUPTED_ROLLED_BACK',
      rollbackDir,
      safetyBackupPath: marker.safetyBackupPath,
    }
  }

  // From here on no live artifact has been moved yet, so failures can be
  // reported without a rollback (failBeforeLive) and the marker can be cleared.
  if (!stageInside || !existsSync(stageAbs)) {
    appendRestoreLog(root, {
      at: now.toISOString(),
      restoreId: marker.restoreId,
      status: 'failed',
      error: 'Staged restore directory is missing and no rollback was needed',
      storeName: marker.store?.name ?? null,
      archiveSha256: marker.archiveSha256,
      safetyBackupPath: marker.safetyBackupPath,
    })
    rmSync(markerPath, { force: true })
    return { applied: false, status: 'failed', restoreId: marker.restoreId, error: 'RESTORE_STAGING_MISSING', errorCode: 'RESTORE_STAGING_MISSING' }
  }

  const failBeforeLive = (code: string, message: string): ApplyPendingRestoreResult => {
    // No swap began: clean the decrypted staging copy, clear the marker, keep
    // the live database/key/attachments untouched and report a failed restore.
    cleanupStagingDir(root, marker.stageDir)
    rmSync(markerPath, { force: true })
    appendRestoreLog(root, { at: new Date().toISOString(), restoreId: marker.restoreId, status: 'failed', error: `${code}: ${message}`, storeName: marker.store?.name ?? null, archiveSha256: marker.archiveSha256, safetyBackupPath: marker.safetyBackupPath })
    return { applied: false, status: 'failed', restoreId: marker.restoreId, error: code, errorCode: code }
  }

  // 1. Verify the staged files still match the marker (catches tampering with
  //    the staging area between activation and restart).
  try {
    for (const file of marker.files) {
      const abs = safeResolveWithin(stageAbs, file.path)
      const bytes = readFileSync(abs)
      if (bytes.length !== file.size || sha256Buffer(bytes) !== file.sha256) throw new Error(`staged file checksum mismatch: ${file.path}`)
    }
    if (sha256Buffer(readFileSync(join(stageAbs, 'database.sqlite'))) !== marker.db.sha256) throw new Error('staged database checksum mismatch')
    if (marker.attachmentKey) {
      const keyAbs = join(stageAbs, 'attachment.key')
      if (!existsSync(keyAbs) || sha256Buffer(readFileSync(keyAbs)) !== marker.attachmentKey.sha256) throw new Error('staged attachment key checksum mismatch')
    }
    // Pre-move verification on the staged database (counts, totals, integrity).
    const stagedDb = new DatabaseSync(join(stageAbs, 'database.sqlite'), { readOnly: true })
    try {
      const rec = computeReconciliation(stagedDb)
      if (rec.integrity !== 'ok') throw new Error(`staged database integrity check failed: ${rec.integrity}`)
      if (JSON.stringify(rec.counts) !== JSON.stringify(marker.counts)) throw new Error('staged database counts do not match the marker')
      if (JSON.stringify(rec.aggregates) !== JSON.stringify(marker.aggregates)) throw new Error('staged database totals do not match the marker')
      const failed = rec.checks.filter((c) => !c.ok)
      if (failed.length > 0) throw new Error(`staged database failed reconciliation: ${failed.map((c) => c.label).join('; ')}`)
    } finally {
      try {
        stagedDb.close()
      } catch {
        /* already closed */
      }
    }
  } catch (error) {
    return failBeforeLive('RESTORE_STAGING_INVALID', (error as Error)?.message ?? 'staged restore failed verification')
  }

  // 2. Stash the live installation into a rollback directory (same volume →
  //    rename is atomic and fast). There is no non-empty rollback folder here:
  //    any prior one was handled by the interrupted-swap recovery above.
  if (existsSync(rollbackDir)) removePath(rollbackDir)
  mkdirSync(rollbackDir, { recursive: true })
  const liveArtifacts = restoreArtifactSlots(root, liveDb)
  const stashed: RestoreArtifactSlot[] = []
  try {
    for (const artifact of liveArtifacts) {
      if (!existsSync(artifact.live)) continue
      move(artifact.live, join(rollbackDir, artifact.name))
      stashed.push(artifact)
    }
  } catch (error) {
    // Could not set the live data aside. Put back everything that was moved;
    // if that is not completely successful, startup MUST stop — never let the
    // app open a fresh database over a half-stashed installation.
    let putBackOk = true
    for (const artifact of [...stashed].reverse()) {
      try {
        move(join(rollbackDir, artifact.name), artifact.live)
      } catch {
        putBackOk = false
      }
    }
    appendRestoreLog(root, {
      at: new Date().toISOString(),
      restoreId: marker.restoreId,
      status: 'failed',
      error: `Could not set aside the live data for rollback: ${(error as Error)?.message ?? 'unknown'}${putBackOk ? ' (previous data was put back; no swap occurred)' : ' (PARTIAL rollback: some previous artifacts remain in the rollback folder)'}`,
      storeName: marker.store?.name ?? null,
      rollbackDir,
      archiveSha256: marker.archiveSha256,
      safetyBackupPath: marker.safetyBackupPath,
    })
    if (putBackOk) {
      // No swap happened: the old installation is fully live again.
      cleanupStagingDir(root, marker.stageDir)
      removePath(rollbackDir)
      rmSync(markerPath, { force: true })
      return { applied: false, status: 'failed', restoreId: marker.restoreId, error: 'ROLLBACK_STAGING_FAILED', errorCode: 'ROLLBACK_STAGING_FAILED' }
    }
    throw new Error(
      `Restore could not set aside the live data and the partial rollback failed: ${(error as Error)?.message ?? 'unknown'}. Startup stopped so a half-applied installation is never opened. ` +
        `The pending marker and ${rollbackDir} were kept; the next start will try to restore the previous artifacts, or recover manually from ${marker.safetyBackupPath ?? 'the pre-restore safety backup'}.`,
    )
  }

  // 3. Move the staged restore into place.
  try {
    move(join(stageAbs, 'database.sqlite'), liveDb)
    removePath(liveDb + '-wal')
    removePath(liveDb + '-shm')
    if (marker.attachmentKey) move(join(stageAbs, 'attachment.key'), join(root, 'attachment.key'))
    move(join(stageAbs, 'attachments'), join(root, 'attachments'))
  } catch (error) {
    try {
      restorePriorArtifacts(root, marker, move)
    } catch (rollbackError) {
      appendRestoreLog(root, {
        at: new Date().toISOString(),
        restoreId: marker.restoreId,
        status: 'failed',
        error: `Applying the staged restore failed (${(error as Error)?.message ?? 'unknown'}) and rolling back also failed: ${(rollbackError as Error)?.message ?? 'unknown'}`,
        storeName: marker.store?.name ?? null,
        rollbackDir,
        archiveSha256: marker.archiveSha256,
        safetyBackupPath: marker.safetyBackupPath,
      })
      throw new Error(
        `Restore failed and automatic rollback also failed. Startup stopped. Keep ${rollbackDir} and restore manually from ${marker.safetyBackupPath ?? 'the last backup'}.`,
      )
    }
    cleanupStagingDir(root, marker.stageDir)
    rmSync(markerPath, { force: true })
    pruneRollbackDirs(root)
    appendRestoreLog(root, {
      at: new Date().toISOString(),
      restoreId: marker.restoreId,
      status: 'rolled_back',
      error: `Applying the staged restore failed: ${(error as Error)?.message ?? 'unknown'}; previous artifacts restored`,
      storeName: marker.store?.name ?? null,
      rollbackDir,
      archiveSha256: marker.archiveSha256,
      safetyBackupPath: marker.safetyBackupPath,
    })
    return { applied: false, status: 'rolled_back', restoreId: marker.restoreId, error: 'RESTORE_APPLY_FAILED', errorCode: 'RESTORE_APPLY_FAILED', rollbackDir, safetyBackupPath: marker.safetyBackupPath }
  }

  // 4. Reconcile the applied database and attachments against the manifest.
  try {
    const verified = verifyRestoredDatabase(liveDb, marker, root)
    // Record the restore in the restored database's own audit trail.
    try {
      const applied = new DatabaseSync(liveDb)
      try {
        writeAudit(applied, {
          storeId: marker.store.id,
          actorUserId: null,
          action: 'backup.restore.applied',
          entityType: 'restore',
          entityId: marker.restoreId,
          metadata: {
            archiveSha256: marker.archiveSha256,
            archiveCreatedAt: marker.archiveCreatedAt,
            source: marker.source,
            actorUserIdAtActivation: marker.actorUserId,
            safetyBackupPath: marker.safetyBackupPath,
            attachmentsVerified: verified.attachmentsVerified,
            counts: verified.reconciliation.counts,
            totals: verified.reconciliation.aggregates,
            reconciled: true,
          },
          now: new Date(),
        })
      } finally {
        try {
          applied.close()
        } catch {
          /* already closed */
        }
      }
    } catch {
      /* the restore is already verified; audit write is best effort */
    }
    cleanupStagingDir(root, marker.stageDir)
    rmSync(markerPath, { force: true })
    pruneRollbackDirs(root)
    appendRestoreLog(root, {
      at: new Date().toISOString(),
      restoreId: marker.restoreId,
      status: 'applied',
      archiveSha256: marker.archiveSha256,
      storeName: marker.store.name,
      safetyBackupPath: marker.safetyBackupPath,
      rollbackDir,
      counts: verified.reconciliation.counts,
      aggregates: verified.reconciliation.aggregates,
    })
    return {
      applied: true,
      status: 'applied',
      restoreId: marker.restoreId,
      store: marker.store,
      counts: verified.reconciliation.counts,
      aggregates: verified.reconciliation.aggregates,
      reconciled: true,
      rollbackDir,
      safetyBackupPath: marker.safetyBackupPath,
    }
  } catch (error) {
    try {
      restorePriorArtifacts(root, marker, move)
    } catch (rollbackError) {
      appendRestoreLog(root, {
        at: new Date().toISOString(),
        restoreId: marker.restoreId,
        status: 'failed',
        error: `Restored data failed reconciliation (${(error as Error)?.message ?? 'unknown'}) and rolling back also failed: ${(rollbackError as Error)?.message ?? 'unknown'}`,
        storeName: marker.store?.name ?? null,
        rollbackDir,
        archiveSha256: marker.archiveSha256,
        safetyBackupPath: marker.safetyBackupPath,
      })
      throw new Error(
        `Restore failed verification and automatic rollback also failed. Startup stopped. Keep ${rollbackDir} and restore manually from ${marker.safetyBackupPath ?? 'the last backup'}.`,
      )
    }
    cleanupStagingDir(root, marker.stageDir)
    rmSync(markerPath, { force: true })
    pruneRollbackDirs(root)
    appendRestoreLog(root, {
      at: new Date().toISOString(),
      restoreId: marker.restoreId,
      status: 'rolled_back',
      error: `Restored data failed reconciliation: ${(error as Error)?.message ?? 'unknown'}; previous artifacts restored`,
      storeName: marker.store?.name ?? null,
      rollbackDir,
      archiveSha256: marker.archiveSha256,
      safetyBackupPath: marker.safetyBackupPath,
    })
    return { applied: false, status: 'rolled_back', restoreId: marker.restoreId, error: 'RESTORE_RECONCILIATION_FAILED', errorCode: 'RESTORE_RECONCILIATION_FAILED', rollbackDir, safetyBackupPath: marker.safetyBackupPath }
  }
}
