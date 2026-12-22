import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MIGRATIONS } from '../../src/server/migrations'
import { openDatabase, runMigrations, type Db } from '../../src/server/db'

/** Simulate an installed database at an earlier schema version (applies v1..version and records them). */
function applyMigrationsThrough(db: Db, version: number): void {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )`)
  for (const migration of MIGRATIONS.filter((candidate) => candidate.version <= version)) {
    db.exec('BEGIN IMMEDIATE')
    try {
      db.exec(migration.sql)
      db.prepare('INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)').run(migration.version, migration.name, '2026-12-01T00:00:00.000Z')
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
}

/**
 * Cross-PR migration hygiene (task-72, FIN-01 follow-up): the merged migration list must stay
 * contiguous and unique. This is the regression guard for two branches independently claiming the
 * same version (e.g. onboarding v5 vs FIN-01 v5) before merge.
 */
describe('schema migrations — uniqueness, contiguity and replay-safe application', () => {
  it('MIGRATIONS has unique names and contiguous versions 1..N (no duplicate or skipped version)', () => {
    const versions = MIGRATIONS.map((migration) => migration.version)
    expect(new Set(versions).size).toBe(versions.length)
    // Strictly 1, 2, ..., N in order: a duplicate/renumbered migration cannot hide in the list.
    expect(versions).toEqual(MIGRATIONS.map((_, index) => index + 1))
    const names = MIGRATIONS.map((migration) => migration.name)
    expect(new Set(names).size).toBe(names.length)
    for (const migration of MIGRATIONS) {
      expect(Number.isInteger(migration.version)).toBe(true)
      expect(migration.name.trim().length).toBeGreaterThan(0)
      expect(migration.sql.trim().length).toBeGreaterThan(0)
    }
    // FIN-01 follow-up migration is present exactly once and sits at its listed version position.
    const fin01 = MIGRATIONS.filter((migration) => migration.name === 'shift_variance_acknowledgement_and_corrections')
    expect(fin01).toHaveLength(1)
    expect(MIGRATIONS[fin01[0].version - 1]).toBe(fin01[0])
    // FIN-06 accounting journals migration is present exactly once at its listed version position.
    const fin06 = MIGRATIONS.filter((migration) => migration.name === 'accounting_journals_and_trial_balance')
    expect(fin06).toHaveLength(1)
    expect(MIGRATIONS[fin06[0].version - 1]).toBe(fin06[0])
  })

  it('applies each migration exactly once on a fresh database; reopening does not re-apply anything', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pharmacy-migrations-'))
    const dbPath = join(dir, 'migrations.sqlite')
    try {
      const db = openDatabase(dbPath)
      try {
        expect(runMigrations(db)).toBe(MIGRATIONS.length)
        const rows = db.prepare('SELECT version, name FROM schema_migrations ORDER BY version').all() as Array<{ version: number; name: string }>
        expect(rows.map((row) => row.version)).toEqual(MIGRATIONS.map((migration) => migration.version))
        expect(rows.map((row) => row.name)).toEqual(MIGRATIONS.map((migration) => migration.name))
        expect(rows).toHaveLength(MIGRATIONS.length)

        // The FIN-01 follow-up schema is really present (tables + its append-only/flow triggers).
        const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name)
        expect(tables).toEqual(expect.arrayContaining(['shift_variance_acknowledgements', 'shift_corrections', 'journal_entries', 'journal_lines', 'expense_category_mappings', 'accounting_periods']))
        // FIN-06 B1/B3 accounting-date contract: persisted business-date columns on operational documents.
        const columnNames = (table: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name)
        expect(columnNames('sale_voids')).toEqual(expect.arrayContaining(['business_date']))
        expect(columnNames('shifts')).toEqual(expect.arrayContaining(['business_date', 'closed_business_date']))
        expect(columnNames('expenses')).toEqual(expect.arrayContaining(['business_date']))
        expect(columnNames('shift_corrections')).toEqual(expect.arrayContaining(['business_date']))
        expect(columnNames('stock_counts')).toEqual(expect.arrayContaining(['approved_business_date']))
        expect(columnNames('supplier_return_events')).toEqual(expect.arrayContaining(['business_date']))
        expect(columnNames('cash_movements')).toEqual(expect.arrayContaining(['business_date']))
        const triggers = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as Array<{ name: string }>).map((row) => row.name)
        expect(triggers).toEqual(
          expect.arrayContaining([
            'shift_variance_ack_requires_variance',
            'shift_variance_ack_no_update',
            'shift_variance_ack_no_delete',
            'shift_corrections_original_closed',
            'shift_corrections_cash_effect',
            'shift_corrections_ledger_party',
            'shift_corrections_no_update',
            'shift_corrections_no_delete',
            'journal_entries_no_update',
            'journal_entries_no_delete',
            'journal_lines_no_update',
            'journal_lines_no_delete',
          ]),
        )
      } finally {
        db.close()
      }

      // Simulated restart: reopen the same database file. Migrations are already recorded, so running
      // them again must be a no-op (same row count, same latest version, no duplicated schema_migrations).
      const reopened = openDatabase(dbPath)
      try {
        expect(runMigrations(reopened)).toBe(MIGRATIONS.length)
        const rows = reopened.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as Array<{ version: number }>
        expect(rows.map((row) => row.version)).toEqual(MIGRATIONS.map((migration) => migration.version))
        expect(rows).toHaveLength(MIGRATIONS.length)
      } finally {
        reopened.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('upgrades an existing previous-version database to the FIN-01 migration without re-applying earlier migrations or losing schema', () => {
    const fin01 = MIGRATIONS.find((migration) => migration.name === 'shift_variance_acknowledgement_and_corrections')
    expect(fin01).toBeDefined()
    const previousVersion = (fin01 as { version: number }).version - 1
    expect(previousVersion).toBeGreaterThanOrEqual(4)
    const dir = mkdtempSync(join(tmpdir(), 'pharmacy-upgrade-'))
    const dbPath = join(dir, 'upgrade.sqlite')
    try {
      const db = openDatabase(dbPath)
      try {
        // Build a real database at the previous schema version (v7 at the freeze head: v1..v7 applied,
        // FIN-01 v8 absent) with the same runner bookkeeping the app writes.
        applyMigrationsThrough(db, previousVersion)
        const recordedBefore = db.prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version').all() as Array<{ version: number; name: string; applied_at: string }>
        expect(recordedBefore.map((row) => row.version)).toEqual(MIGRATIONS.filter((m) => m.version <= previousVersion).map((m) => m.version))
        expect(recordedBefore.some((row) => row.name === 'shift_variance_acknowledgement_and_corrections')).toBe(false)
        const tablesBefore = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name)
        expect(tablesBefore).not.toContain('shift_variance_acknowledgements')
        expect(tablesBefore).not.toContain('shift_corrections')

        // Startup on the existing data directory: runMigrations must apply only the not-yet-recorded FIN-01
        // migration and leave the earlier migration rows (and their timestamps) untouched.
        expect(runMigrations(db)).toBe(MIGRATIONS.length)
        const recordedAfter = db.prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version').all() as Array<{ version: number; name: string; applied_at: string }>
        expect(recordedAfter).toHaveLength(MIGRATIONS.length)
        const recordedAfterByVersion = new Map(recordedAfter.map((row) => [row.version, row]))
        for (const before of recordedBefore) {
          expect(recordedAfterByVersion.get(before.version)).toMatchObject({ name: before.name, applied_at: before.applied_at })
        }
        expect(recordedAfterByVersion.get(fin01!.version)).toMatchObject({ name: 'shift_variance_acknowledgement_and_corrections' })
        const fin06 = MIGRATIONS.find((migration) => migration.name === 'accounting_journals_and_trial_balance')
        expect(recordedAfterByVersion.get(fin06!.version)).toMatchObject({ name: 'accounting_journals_and_trial_balance' })

        // Nothing pre-existing disappeared, and the FIN-01 tables/triggers are live on the upgraded DB.
        const tablesAfter = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name)
        for (const table of tablesBefore) expect(tablesAfter).toContain(table)
        expect(tablesAfter).toEqual(expect.arrayContaining(['shift_variance_acknowledgements', 'shift_corrections', 'journal_entries', 'journal_lines', 'expense_category_mappings', 'accounting_periods']))
        const triggersAfter = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as Array<{ name: string }>).map((row) => row.name)
        expect(triggersAfter).toEqual(expect.arrayContaining(['shift_variance_ack_requires_variance', 'shift_corrections_original_closed', 'shift_corrections_cash_effect', 'shift_corrections_ledger_party']))

        // The upgraded database enforces the FIN-01 rules (the ack INSERT trigger aborts a non-qualifying row).
        expect(() =>
          db
            .prepare("INSERT INTO shift_variance_acknowledgements(id, store_id, shift_id, acknowledged_by, acknowledged_at, note, created_at) VALUES ('ack-x', 'no-store', 'no-shift', 'no-user', '2026-12-22T00:00:00.000Z', 'note', '2026-12-22T00:00:00.000Z')")
            .run(),
        ).toThrow(/VARIANCE_ACK_NOT_REQUIRED/)
        expect((db.prepare('PRAGMA integrity_check').get() as Record<string, unknown>) ?? {}).toMatchObject({ integrity_check: 'ok' })
      } finally {
        db.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
