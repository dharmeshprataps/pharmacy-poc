import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MIGRATIONS } from '../../src/server/migrations'
import { openDatabase, runMigrations } from '../../src/server/db'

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
        expect(tables).toEqual(expect.arrayContaining(['shift_variance_acknowledgements', 'shift_corrections']))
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
})
