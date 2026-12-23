import { DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { AppError, conflict } from '../shared/errors'
import { MIGRATIONS } from './migrations'

export type Db = DatabaseSync

const activeTransactions = new WeakSet<Db>()

const STATEMENT_CACHE_LIMIT = 512
const statementCaches = new WeakMap<Db, Map<string, ReturnType<Db['prepare']>>>()

/**
 * SYS-10 (#80) memory optimisation: reuse prepared statements on a connection.
 *
 * Import preview's dry run executes thousands of small per-row statements (create/validate/rollback);
 * `db.prepare()` used to compile a fresh SQLite statement each time (and leave thousands of native
 * allocations for GC). Profiling the 2,000-row product import on the full fixture showed a ~70 MB
 * resident reduction and ~20% faster dry run when the same SQL was prepared once and rebound.
 * The cache is per-connection, bounded (LRU), and deliberately transparent: SQL/args/results are
 * unchanged, and SQLite recompiles on schema changes. `clearStatementCache` is called around
 * migrations so no statement outlives a schema it was prepared against.
 */
export function installStatementCache(db: Db, limit = STATEMENT_CACHE_LIMIT): void {
  const cache = new Map<string, ReturnType<Db['prepare']>>()
  const basePrepare = db.prepare.bind(db)
  const cachedPrepare = (sql: string): ReturnType<Db['prepare']> => {
    const hit = cache.get(sql)
    if (hit) {
      cache.delete(sql)
      cache.set(sql, hit)
      return hit
    }
    const statement = basePrepare(sql)
    if (cache.size >= limit) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
    cache.set(sql, statement)
    return statement
  }
  ;(db as unknown as { prepare: Db['prepare'] }).prepare = cachedPrepare as Db['prepare']
  const baseClose = db.close.bind(db)
  // Drop cached statements before the underlying database finalizes them, so GC never sees a
  // statement that outlived its connection.
  ;(db as unknown as { close: Db['close'] }).close = (() => {
    cache.clear()
    return baseClose()
  }) as Db['close']
  statementCaches.set(db, cache)
}

/** Drop cached statements for a connection (e.g. before/after a schema migration). */
export function clearStatementCache(db: Db): void {
  statementCaches.get(db)?.clear()
}

/**
 * Run a scalar SQLite read in `FILE` temp-store mode, restoring the previous mode in `finally`.
 * Used only around the import-preview dry run: the 2,000-row dry run rolls back thousands of writes
 * whose temporary b-trees are cheaper on disk than in process memory. It does not change the
 * database journal mode or synchronous durability setting (WAL + FULL are untouched).
 */
export function withFileTempStore<T>(db: Db, fn: () => T): T {
  // SQLite forbids changing temp_store inside a transaction. Callers that own an outer transaction
  // (import staging route / createImportBatch) set FILE before BEGIN via this same helper; an inner
  // call (e.g. computeImportPreview inside the staging transaction) simply leaves the mode in place.
  if (activeTransactions.has(db)) return fn()
  const prior = (db.prepare('PRAGMA temp_store').get() as { temp_store?: number } | undefined)?.temp_store
  db.exec('PRAGMA temp_store = FILE')
  try {
    return fn()
  } finally {
    db.exec(`PRAGMA temp_store = ${prior === 1 ? 'FILE' : 'MEMORY'}`)
  }
}

export function newId(): string {
  return randomUUID()
}

export function openDatabase(dbPath: string): Db {
  if (dbPath !== ':memory:') mkdirSync(dirname(resolve(dbPath)), { recursive: true })
  const db = new DatabaseSync(dbPath, { timeout: 5000 })
  db.exec('PRAGMA foreign_keys = ON')
  db.exec('PRAGMA busy_timeout = 5000')
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA synchronous = FULL')
  }
  db.exec('PRAGMA temp_store = MEMORY')
  db.exec('PRAGMA trusted_schema = OFF')
  installStatementCache(db)
  return db
}

export function runMigrations(db: Db): number {
  clearStatementCache(db)
  try {
    return runMigrationsInner(db)
  } finally {
    clearStatementCache(db)
  }
}

function runMigrationsInner(db: Db): number {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )`)
  const appliedRows = db.prepare('SELECT version, name FROM schema_migrations').all() as Array<{ version: number; name: string }>
  const applied = new Map(appliedRows.map((row) => [row.version, row.name]))
  let latest = 0
  for (const migration of MIGRATIONS) {
    if (applied.has(migration.version)) {
      const recordedName = applied.get(migration.version)
      // A version number is part of the on-disk data contract. If two branches
      // ever reuse the same version for different migrations (or a migration is
      // renamed after shipping), refuse to start instead of silently treating
      // the wrong schema as applied.
      if (recordedName !== migration.name) {
        throw new Error(
          `Migration ${migration.version} name mismatch: this database recorded "${recordedName}" but the app defines "${migration.name}". ` +
            'Refusing to continue. Restore a backup made by the matching app version; do not edit schema_migrations by hand.',
        )
      }
      latest = Math.max(latest, migration.version)
      continue
    }
    db.exec('BEGIN IMMEDIATE')
    try {
      db.exec(migration.sql)
      db.prepare('INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)').run(
        migration.version,
        migration.name,
        new Date().toISOString(),
      )
      db.exec('COMMIT')
      latest = migration.version
    } catch (error) {
      db.exec('ROLLBACK')
      throw new Error(`Migration ${migration.version} (${migration.name}) failed: ${(error as Error).message}`)
    }
  }
  return latest
}

export function assertIntegrity(db: Db): void {
  const result = db.prepare('PRAGMA quick_check').get() as Record<string, unknown> | undefined
  const value = result ? String(Object.values(result)[0]) : 'unknown'
  if (value !== 'ok') throw new Error(`Database integrity check failed: ${value}`)
}

export function isInTransaction(db: Db): boolean {
  return activeTransactions.has(db)
}

/**
 * Run a write unit inside a single `BEGIN IMMEDIATE` transaction. Nested calls
 * on the same connection join the outer transaction (services compose), which
 * keeps posting, audit and idempotency records atomic. Any thrown error rolls
 * the whole unit back.
 */
export function withImmediate<T>(db: Db, fn: () => T): T {
  if (activeTransactions.has(db)) return fn()
  db.exec('BEGIN IMMEDIATE')
  activeTransactions.add(db)
  try {
    const result = fn()
    if (result && typeof (result as { then?: unknown }).then === 'function') {
      throw new Error('withImmediate callbacks must be synchronous; an async callback would commit before it finishes')
    }
    db.exec('COMMIT')
    return result
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      /* connection may already be rolled back by SQLite */
    }
    throw error
  } finally {
    activeTransactions.delete(db)
  }
}

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(',')}]`
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`
}

export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex')
}

export function requestHash(payload: unknown): string {
  return sha256Hex(stableStringify(payload))
}

export function toJson(value: unknown): string {
  return JSON.stringify(value ?? null)
}

export function fromJson<T = unknown>(value: string | null | undefined, fallback: T): T {
  if (value === null || value === undefined || value === '') return fallback
  try {
    return JSON.parse(value) as T
  } catch {
    return fallback
  }
}

export interface IdempotentOptions {
  storeId: string
  key: string
  operationType: string
  payload: unknown
  now: Date
}

/**
 * Execute a posting operation at most once for an idempotency key. The lookup,
 * business writes and result record share one transaction. Repeating the same
 * request returns the original body; reusing a key with a different payload is
 * an IDEMPOTENCY_CONFLICT.
 */
export function withIdempotentOperation<T>(
  db: Db,
  options: IdempotentOptions,
  run: () => T,
): T {
  const key = options.key?.trim()
  if (!key || key.length > 200) {
    throw new AppError(400, 'VALIDATION_ERROR', 'A non-empty idempotencyKey (max 200 chars) is required')
  }
  const hash = requestHash(options.payload)
  return withImmediate(db, () => {
    const existing = db
      .prepare('SELECT operation_type, request_hash, response_body FROM idempotency_keys WHERE store_id = ? AND key = ?')
      .get(options.storeId, key) as
      | { operation_type: string; request_hash: string; response_body: string }
      | undefined
    if (existing) {
      if (existing.operation_type !== options.operationType || existing.request_hash !== hash) {
        throw conflict('IDEMPOTENCY_CONFLICT', 'This idempotency key was already used for a different request', {
          idempotencyKey: key,
        })
      }
      return JSON.parse(existing.response_body) as T
    }
    const result = run()
    db.prepare(
      `INSERT INTO idempotency_keys(store_id, key, operation_type, request_hash, response_status, response_body, created_at)
       VALUES (?, ?, ?, ?, 200, ?, ?)`,
    ).run(options.storeId, key, options.operationType, hash, JSON.stringify(result), options.now.toISOString())
    return result
  })
}

/** Build a bounded LIMIT/OFFSET pair for list endpoints. */
export function pagination(query: Record<string, unknown>, defaults = { limit: 50, max: 200 }): { limit: number; offset: number } {
  const rawLimit = Number(query.limit ?? defaults.limit)
  const rawOffset = Number(query.offset ?? 0)
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), defaults.max) : defaults.limit
  const offset = Number.isFinite(rawOffset) ? Math.max(Math.trunc(rawOffset), 0) : 0
  return { limit, offset }
}

/** Read a single scalar from a SELECT. */
export function scalar<T = number>(db: Db, sql: string, ...params: unknown[]): T | undefined {
  const row = db.prepare(sql).get(...(params as never[])) as Record<string, unknown> | undefined
  if (!row) return undefined
  const first = Object.values(row)[0]
  return first as T
}
