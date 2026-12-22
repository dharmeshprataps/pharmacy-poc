import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase, runMigrations, type Db } from '../../src/server/db'
import { MIGRATIONS } from '../../src/server/migrations'

/**
 * Migration-list integrity (SYS-13/SYS-14 integration guard).
 *
 * Two branches once independently authored a "v5" migration; when the second
 * branch merged, one of them had to be renumbered. These tests keep the list
 * contiguous and uniquely named, and `runMigrations` now refuses to treat a
 * database whose recorded migration name differs at the same version as
 * already migrated.
 */

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

function freshDb(): { db: Db; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'pharmacy-migrations-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const db = openDatabase(join(dir, 'pharmacy.db'))
  cleanups.push(() => {
    try {
      db.close()
    } catch {
      /* already closed */
    }
  })
  return { db, dir }
}

describe('database migration list', () => {
  it('is strictly contiguous 1..N with unique versions and unique non-empty names', () => {
    const versions = MIGRATIONS.map((migration) => migration.version)
    expect(versions).toEqual(Array.from({ length: MIGRATIONS.length }, (_, index) => index + 1))
    expect(new Set(versions).size).toBe(versions.length)
    expect(versions[0]).toBe(1)
    expect(MIGRATIONS.at(-1)?.version).toBe(MIGRATIONS.length)

    const names = MIGRATIONS.map((migration) => migration.name)
    for (const name of names) {
      expect(typeof name).toBe('string')
      expect(name.trim()).toBe(name)
      expect(name.length).toBeGreaterThan(0)
    }
    expect(new Set(names).size).toBe(names.length)
    for (const migration of MIGRATIONS) {
      expect(migration.sql.trim().length).toBeGreaterThan(0)
    }
  })

  it('applies every migration exactly once to a fresh database and records matching names', () => {
    const { db } = freshDb()
    const latest = runMigrations(db)
    expect(latest).toBe(MIGRATIONS.length)

    const rows = db.prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version').all() as Array<{
      version: number
      name: string
      applied_at: string
    }>
    expect(rows.map((row) => row.version)).toEqual(MIGRATIONS.map((migration) => migration.version))
    expect(rows.map((row) => row.name)).toEqual(MIGRATIONS.map((migration) => migration.name))
    for (const row of rows) expect(Number.isNaN(Date.parse(row.applied_at))).toBe(false)

    // Running again is a no-op: same latest version, no duplicate rows, no
    // extra applied_at timestamps.
    const before = rows.map((row) => `${row.version}:${row.name}:${row.applied_at}`)
    expect(runMigrations(db)).toBe(MIGRATIONS.length)
    const after = (db.prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version').all() as Array<{ version: number; name: string; applied_at: string }>).map(
      (row) => `${row.version}:${row.name}:${row.applied_at}`,
    )
    expect(after).toEqual(before)
  })

  it('refuses to continue when the database recorded a different migration name at the same version', () => {
    const { db } = freshDb()
    runMigrations(db)
    const target = MIGRATIONS[MIGRATIONS.length - 1]
    db.prepare('UPDATE schema_migrations SET name = ? WHERE version = ?').run('some_other_branch_migration', target.version)
    expect(() => runMigrations(db)).toThrow(/Migration \d+ name mismatch/)
    expect(() => runMigrations(db)).toThrow(/Refusing to continue/)
  })

  it('keeps the v1–v5 migration names stable (no edits to already-shipped migrations)', () => {
    // v1–v4 are the pre-existing foundation migrations; v5 is the ON-02 opening
    // import migration from main 2683edb. The SYS-14 backup migration must not
    // renumber or rename any of them — it takes the next free slot (v6).
    expect(MIGRATIONS.slice(0, 5).map((migration) => [migration.version, migration.name])).toEqual([
      [1, 'initial_schema'],
      [2, 'ledger_non_negative_and_single_open_shift'],
      [3, 'closed_shift_and_open_shift_guards'],
      [4, 'print_events_append_only'],
      [5, 'onboarding_import_staging'],
    ])
  })

  it('upgrades an existing v5 database to the latest schema in place (v6 backup + v7 reservation + v8 FIN-01 follow-up + v9 INV-08 cold storage + v10 PUR-08 desktop extraction jobs), preserving v1–v5 rows', () => {
    const { db } = freshDb()
    // Simulate a database created by the v5 app (main 2683edb): apply only v1–v5.
    db.exec(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`)
    const originalAppliedAt = '2026-12-22T00:00:00.000Z'
    for (const migration of MIGRATIONS.slice(0, 5)) {
      db.exec(migration.sql)
      db.prepare('INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)').run(migration.version, migration.name, originalAppliedAt)
    }
    // Before v6 the backup diagnostics columns and backup_settings do not exist.
    expect(() => db.prepare('SELECT archive_path FROM backups LIMIT 1').all()).toThrow()
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'backup_settings'").get()).toBeUndefined()

    const latest = runMigrations(db)
    expect(latest).toBe(MIGRATIONS.length)
    const rows = db.prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version').all() as Array<{ version: number; name: string; applied_at: string }>
    expect(rows.map((row) => [row.version, row.name])).toEqual([
      [1, 'initial_schema'],
      [2, 'ledger_non_negative_and_single_open_shift'],
      [3, 'closed_shift_and_open_shift_guards'],
      [4, 'print_events_append_only'],
      [5, 'onboarding_import_staging'],
      [6, 'backup_settings_and_run_diagnostics'],
      [7, 'reservation_lifecycle_links'],
      [8, 'shift_variance_acknowledgement_and_corrections'],
      [9, 'cold_storage_temperature_logs_and_excursions'],
      [10, 'desktop_extraction_jobs'],
    ])
    // Existing migration rows are untouched; only v6–v10 are new.
    for (const row of rows.slice(0, 5)) expect(row.applied_at).toBe(originalAppliedAt)
    expect(Number.isNaN(Date.parse(rows[5].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(rows[6].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(rows[7].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(rows[8].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(rows[9].applied_at))).toBe(false)

    // v6 added the extended backups columns and the per-store backup_settings table.
    expect(db.prepare('SELECT archive_path, error_code, error_message, manifest_json, trigger_source, started_at, finished_at FROM backups LIMIT 1').all()).toEqual([])
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'backup_settings'").get()).toBeTruthy()
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_backups_kind_started'").get()).toBeTruthy()
    // v8 added the FIN-01 follow-up tables + their append-only/flow triggers on the upgraded database.
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'shift_variance_acknowledgements'").get()).toBeTruthy()
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'shift_corrections'").get()).toBeTruthy()
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'shift_corrections_no_update'").get()).toBeTruthy()
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'shift_variance_ack_no_delete'").get()).toBeTruthy()
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'shift_corrections_cash_effect'").get()).toBeTruthy()
    // v9 added the INV-08 cold-storage tables, lot assignment column and append-only excursion events.
    for (const table of ['storage_locations', 'temperature_logs', 'temperature_excursions', 'temperature_excursion_lots', 'temperature_excursion_events']) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)).toBeTruthy()
    }
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_lots_storage_location'").get()).toBeTruthy()
    for (const trigger of ['temperature_excursion_events_no_update', 'temperature_excursion_events_no_delete', 'temperature_logs_no_delete', 'temperature_logs_no_measured_update']) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(trigger), trigger).toBeTruthy()
    }
    // supplier-return docs can consume the excursion supplier_return disposition hold; v9 adds the link qty.
    const srCols = (db.prepare('PRAGMA table_info(supplier_returns)').all() as Array<{ name: string }>).map((c) => c.name)
    expect(srCols).toContain('excursion_hold_qty')
    // temperature_logs measured/identity columns are immutable at DB level; DELETE aborts too.
    expect(() => db.prepare("UPDATE temperature_logs SET temp_milli_c = 1").run()).not.toThrow() // no rows yet: trigger only fires per row
    expect(db.prepare("SELECT COUNT(*) AS c FROM temperature_logs").get()).toMatchObject({ c: 0 })
    // v10 (PUR-08): desktop extraction job table + indexes on the upgraded DB.
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'desktop_extract_jobs'").get()).toBeTruthy()
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_desktop_extract_jobs_store'").get()).toBeTruthy()
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_desktop_extract_jobs_status'").get()).toBeTruthy()
    const desktopColumns = (db.prepare('PRAGMA table_info(desktop_extract_jobs)').all() as Array<{ name: string }>).map((c) => c.name)
    expect(desktopColumns).toEqual(expect.arrayContaining(['id', 'store_id', 'filename', 'mime', 'source_sha256', 'source_attachment_id', 'mode', 'status', 'progress_pct', 'engine', 'evidence_version', 'scan_id', 'scan_record_id', 'review_required', 'result_json', 'error_code', 'diagnostics_json', 'retry_of', 'cancel_requested', 'requested_by']))
    // v9 cold-storage triggers remain live after the v10 upgrade.
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'temperature_excursion_events_no_update'").get()).toBeTruthy()
    // Running again after the upgrade is a no-op.
    expect(runMigrations(db)).toBe(MIGRATIONS.length)
    expect((db.prepare('SELECT COUNT(*) AS c FROM schema_migrations').get() as { c: number }).c).toBe(MIGRATIONS.length)
  })

  it('keeps the SYS-14 backup migration at v6 after the ON-02 onboarding migration v5', () => {
    // Regression for the merge-time version collision: both branches once had
    // a v5. The backup migration keeps its name and now occupies the next slot.
    expect(MIGRATIONS.find((migration) => migration.version === 5)?.name).toBe('onboarding_import_staging')
    const backup = MIGRATIONS.find((migration) => migration.name === 'backup_settings_and_run_diagnostics')
    expect(backup?.version).toBe(6)
    expect(backup?.sql).toContain('CREATE TABLE backup_settings')
    expect(backup?.sql).toContain('ALTER TABLE backups ADD COLUMN archive_path TEXT')
  })
})
