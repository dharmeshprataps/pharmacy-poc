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
    // PUR-08 desktop extraction migration is present exactly once at its final merged slot v14.
    const pur08 = MIGRATIONS.filter((migration) => migration.name === 'desktop_extraction_jobs')
    expect(pur08).toHaveLength(1)
    expect(pur08[0].version).toBe(14)
    expect(MIGRATIONS[pur08[0].version - 1]).toBe(pur08[0])
    // ON-03 legacy ERP migration is present exactly once at its final merged slot v15 (after v9–v14).
    const on03 = MIGRATIONS.filter((migration) => migration.name === 'on03_erp_migration')
    expect(on03).toHaveLength(1)
    expect(on03[0].version).toBe(15)
    expect(MIGRATIONS[on03[0].version - 1]).toBe(on03[0])
    // MD-06 composition reference/Rx substitution is present exactly once at branch-local v16 (after v15).
    const md06 = MIGRATIONS.filter((migration) => migration.name === 'composition_reference_and_rx_substitution')
    expect(md06).toHaveLength(1)
    expect(md06[0].version).toBe(16)
    expect(MIGRATIONS[md06[0].version - 1]).toBe(md06[0])
    // EXP-05 expiry follow-up tasks are present exactly once at final slot v17 (after MD-06 v16).
    const exp05 = MIGRATIONS.filter((migration) => migration.name === 'expiry_followup_tasks')
    expect(exp05).toHaveLength(1)
    expect(exp05[0].version).toBe(17)
    expect(MIGRATIONS[exp05[0].version - 1]).toBe(exp05[0])
    // POS-11 offers, quotations and append-only guards are present exactly once at final slot v18 (after MD-06 v16 / EXP-05 v17).
    const pos11 = MIGRATIONS.filter((migration) => migration.name === 'pos11_offers_and_quotations')
    expect(pos11).toHaveLength(1)
    expect(pos11[0].version).toBe(18)
    expect(MIGRATIONS[pos11[0].version - 1]).toBe(pos11[0])
    expect(MIGRATIONS).toHaveLength(23)
    // MD-05 catalogue provenance/versioning is present exactly once at v19 (after POS-11 v18).
    const md05 = MIGRATIONS.filter((migration) => migration.name === 'catalogue_provenance_and_versions')
    expect(md05).toHaveLength(1)
    expect(md05[0].version).toBe(19)
    expect(MIGRATIONS[md05[0].version - 1]).toBe(md05[0])
    // SYS-07 mobile owner reports access is present exactly once at v20 (after MD-05 v19; v1–v19 untouched).
    const sys07 = MIGRATIONS.filter((migration) => migration.name === 'mobile_owner_reports_access')
    expect(sys07).toHaveLength(1)
    expect(sys07[0].version).toBe(20)
    expect(MIGRATIONS[sys07[0].version - 1]).toBe(sys07[0])
    // STK-01 wholesale pricing/schemes/settings are present exactly once at v21 (after SYS-07 v20).
    const stk01 = MIGRATIONS.filter((migration) => migration.name === 'stk01_wholesale_pricing_and_trade_schemes')
    expect(stk01).toHaveLength(1)
    expect(stk01[0].version).toBe(21)
    expect(MIGRATIONS[stk01[0].version - 1]).toBe(stk01[0])
    // SYS-12 print templates/attempts are present exactly once at final slot v22 (after STK-01 v21).
    const sys12 = MIGRATIONS.filter((migration) => migration.name === 'print_templates_and_attempts')
    expect(sys12).toHaveLength(1)
    expect(sys12[0].version).toBe(22)
    expect(MIGRATIONS[sys12[0].version - 1]).toBe(sys12[0])
    expect(MIGRATIONS).toHaveLength(23)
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
        expect(tables).toEqual(expect.arrayContaining(['shift_variance_acknowledgements', 'shift_corrections', 'journal_entries', 'journal_lines', 'expense_category_mappings', 'accounting_periods', 'expiry_followup_tasks']))
        // FIN-06 B1/B3 accounting-date contract: persisted business-date columns on operational documents.
        const columnNames = (table: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name)
        expect(columnNames('sale_voids')).toEqual(expect.arrayContaining(['business_date']))
        expect(columnNames('shifts')).toEqual(expect.arrayContaining(['business_date', 'closed_business_date']))
        expect(columnNames('expenses')).toEqual(expect.arrayContaining(['business_date']))
        expect(columnNames('shift_corrections')).toEqual(expect.arrayContaining(['business_date']))
        expect(columnNames('stock_counts')).toEqual(expect.arrayContaining(['approved_business_date']))
        expect(columnNames('supplier_return_events')).toEqual(expect.arrayContaining(['business_date']))
        expect(columnNames('cash_movements')).toEqual(expect.arrayContaining(['business_date']))
        expect(columnNames('expiry_followup_tasks')).toEqual(expect.arrayContaining(['id', 'store_id', 'lot_id', 'supplier_return_id', 'assignee_user_id', 'status', 'due_date', 'created_by', 'closed_by']))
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
            'expiry_followup_tasks_no_delete',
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

  it('upgrades an existing previous-version database (v7) through FIN-01, INV-08, SYS-15 and FIN-06 without re-applying earlier migrations or losing schema', () => {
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

  it('upgrades a v8 database to v9 in place: adds the cold-chain tables/triggers and supplier-return hold link, keeping v8 rows/triggers', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pharmacy-v8-to-v9-'))
    const dbPath = join(dir, 'upgrade-v9.sqlite')
    try {
      const db = openDatabase(dbPath)
      try {
        applyMigrationsThrough(db, 8)
        const beforeRows = db.prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version').all() as Array<{ version: number; name: string; applied_at: string }>
        expect(beforeRows.map((r) => r.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
        const tablesBefore = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name)
        expect(tablesBefore).not.toContain('temperature_logs')
        expect(tablesBefore).not.toContain('storage_locations')
        // The new supplier-return link column must not exist before v9.
        expect((db.prepare('PRAGMA table_info(supplier_returns)').all() as Array<{ name: string }>).map((c) => c.name)).not.toContain('excursion_hold_qty')

        expect(runMigrations(db)).toBe(MIGRATIONS.length)
        const afterRows = db.prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version').all() as Array<{ version: number; name: string; applied_at: string }>
        expect(afterRows).toHaveLength(MIGRATIONS.length)
        // Earlier rows (v1..v8) keep their name and applied_at; only v9 is new.
        for (const before of beforeRows) {
          expect(afterRows.find((r) => r.version === before.version)).toMatchObject({ name: before.name, applied_at: before.applied_at })
        }
        expect(afterRows.find((r) => r.version === 9)).toMatchObject({ name: 'cold_storage_temperature_logs_and_excursions' })

        const tablesAfter = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name)
        expect(tablesAfter).toEqual(expect.arrayContaining(['storage_locations', 'temperature_logs', 'temperature_excursions', 'temperature_excursion_lots', 'temperature_excursion_events']))
        expect((db.prepare('PRAGMA table_info(supplier_returns)').all() as Array<{ name: string }>).map((c) => c.name)).toContain('excursion_hold_qty')
        const triggersAfter = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as Array<{ name: string }>).map((r) => r.name)
        expect(triggersAfter).toEqual(expect.arrayContaining([
          'temperature_excursion_events_no_update', 'temperature_excursion_events_no_delete',
          'temperature_logs_no_delete', 'temperature_logs_no_measured_update',
          // v8 triggers remain live after the v9 upgrade.
          'shift_variance_ack_requires_variance', 'shift_corrections_no_update',
        ]))
        // A read-only check that v8 data survives: no rows are lost by additive v9 DDL.
        expect((db.prepare('PRAGMA integrity_check').get() as Record<string, unknown>) ?? {}).toMatchObject({ integrity_check: 'ok' })
        // Running again is a no-op and keeps the v9 row/timestamp.
        expect(runMigrations(db)).toBe(MIGRATIONS.length)
        expect(db.prepare('SELECT applied_at FROM schema_migrations WHERE version = 9').get()).toMatchObject({ applied_at: afterRows.find((r) => r.version === 9)!.applied_at })
        expect((db.prepare('SELECT COUNT(*) AS c FROM schema_migrations').get() as { c: number }).c).toBe(MIGRATIONS.length)
      } finally {
        db.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('upgrades a v10 database (INV-08 + SYS-15) to FIN-06 accounting v11 in place, adding the journal tables, append-only triggers and business-date columns', () => {
    const fin06 = MIGRATIONS.find((migration) => migration.name === 'accounting_journals_and_trial_balance')
    expect(fin06).toBeDefined()
    expect(fin06!.version).toBe(11)
    expect(MIGRATIONS[10]).toBe(fin06)
    const dir = mkdtempSync(join(tmpdir(), 'pharmacy-upgrade-v10-'))
    const dbPath = join(dir, 'upgrade-v10.sqlite')
    try {
      const db = openDatabase(dbPath)
      try {
        // Real database at the previous schema version: v1..v10 applied (no FIN-06 yet).
        applyMigrationsThrough(db, 10)
        const beforeRows = db.prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version').all() as Array<{ version: number; name: string; applied_at: string }>
        expect(beforeRows.map((row) => row.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
        const tablesBefore = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name)
        expect(tablesBefore).not.toContain('journal_entries')
        expect(tablesBefore).not.toContain('expense_category_mappings')
        expect(tablesBefore).not.toContain('accounting_periods')
        expect(tablesBefore).toEqual(expect.arrayContaining(['update_jobs', 'temperature_logs'])) // v9/v10 intact
        const colsBefore = (db.prepare('PRAGMA table_info(sale_voids)').all() as Array<{ name: string }>).map((c) => c.name)
        expect(colsBefore).not.toContain('business_date')
        expect((db.prepare('PRAGMA table_info(expenses)').all() as Array<{ name: string }>).map((c) => c.name)).not.toContain('business_date')

        // Startup applies exactly v11; earlier rows/timestamps are untouched.
        expect(runMigrations(db)).toBe(MIGRATIONS.length)
        const afterRows = db.prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version').all() as Array<{ version: number; name: string; applied_at: string }>
        expect(afterRows).toHaveLength(MIGRATIONS.length)
        for (const before of beforeRows) expect(afterRows.find((row) => row.version === before.version)).toMatchObject({ name: before.name, applied_at: before.applied_at })
        expect(afterRows.find((row) => row.version === 11)).toMatchObject({ name: 'accounting_journals_and_trial_balance' })

        const tablesAfter = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name)
        expect(tablesAfter).toEqual(expect.arrayContaining(['journal_entries', 'journal_lines', 'expense_category_mappings', 'accounting_periods', 'update_jobs', 'temperature_logs']))
        const triggersAfter = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as Array<{ name: string }>).map((row) => row.name)
        expect(triggersAfter).toEqual(expect.arrayContaining(['journal_entries_no_update', 'journal_entries_no_delete', 'journal_lines_no_update', 'journal_lines_no_delete', 'shift_corrections_no_update', 'temperature_logs_no_delete']))
        const colsAfter = (table: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name)
        expect(colsAfter('sale_voids')).toContain('business_date')
        expect(colsAfter('shifts')).toEqual(expect.arrayContaining(['business_date', 'closed_business_date']))
        expect(colsAfter('expenses')).toContain('business_date')
        expect(colsAfter('shift_corrections')).toContain('business_date')
        expect(colsAfter('stock_counts')).toContain('approved_business_date')
        expect(colsAfter('supplier_return_events')).toContain('business_date')
        expect(colsAfter('cash_movements')).toContain('business_date')
        expect((db.prepare('PRAGMA integrity_check').get() as Record<string, unknown>) ?? {}).toMatchObject({ integrity_check: 'ok' })
        // Running again is a no-op; the v11 row/timestamp is stable.
        expect(runMigrations(db)).toBe(MIGRATIONS.length)
        expect(db.prepare('SELECT applied_at FROM schema_migrations WHERE version = 11').get()).toMatchObject({ applied_at: afterRows.find((row) => row.version === 11)!.applied_at })
      } finally {
        db.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('upgrades a v13 database to v14 in place: adds only PUR-08 desktop_extract_jobs + indexes, keeping v1–v13 rows, timestamps and objects', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pharmacy-v13-to-v14-'))
    const dbPath = join(dir, 'upgrade-v14.sqlite')
    try {
      const db = openDatabase(dbPath)
      try {
        applyMigrationsThrough(db, 13)
        const beforeRows = db.prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version').all() as Array<{ version: number; name: string; applied_at: string }>
        expect(beforeRows.map((row) => row.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13])
        expect(beforeRows[12]).toMatchObject({ version: 13, name: 'external_service_outbox_contracts' })
        const tablesBefore = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name)
        expect(tablesBefore).not.toContain('desktop_extract_jobs')
        // v9–v13 objects remain in place after the upgrade.
        expect(tablesBefore).toEqual(expect.arrayContaining(['temperature_logs', 'update_jobs', 'journal_entries', 'staff_orders', 'outbox_attempts', 'supplier_returns']))

        // Existing v13 data (store + queued outbox row) must survive the additive v14 migration untouched.
        db.prepare(
          "INSERT INTO stores(id, code, name, fiscal_year_start, fiscal_year_end, business_date, created_at, updated_at) VALUES ('upg-v13-store', 'V13', 'V13 Store', '2026-04-01', '2027-03-31', '2026-12-22', '2026-12-22T00:00:00.000Z', '2026-12-22T00:00:00.000Z')",
        ).run()
        db.prepare(
          "INSERT INTO outbox(id, store_id, kind, idempotency_key, payload_json, status, created_at, updated_at) VALUES ('upg-outbox', 'upg-v13-store', 'outbound_message', 'upg-key', '{}', 'queued', '2026-12-22T00:00:00.000Z', '2026-12-22T00:00:00.000Z')",
        ).run()

        expect(runMigrations(db)).toBe(MIGRATIONS.length)
        expect(MIGRATIONS.length).toBe(23)
        const afterRows = db.prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version').all() as Array<{ version: number; name: string; applied_at: string }>
        expect(afterRows).toHaveLength(MIGRATIONS.length)
        // v1–v13 rows/timestamps were not rewritten; v14–v21 are newly stamped.
        for (const before of beforeRows) expect(afterRows.find((row) => row.version === before.version)).toMatchObject({ name: before.name, applied_at: before.applied_at })
        expect(afterRows.find((row) => row.version === 14)).toMatchObject({ name: 'desktop_extraction_jobs' })
        expect(afterRows.find((row) => row.version === 15)).toMatchObject({ name: 'on03_erp_migration' })
        expect(afterRows.find((row) => row.version === 16)).toMatchObject({ name: 'composition_reference_and_rx_substitution' })
        expect(afterRows.find((row) => row.version === 17)).toMatchObject({ name: 'expiry_followup_tasks' })
        expect(afterRows.find((row) => row.version === 18)).toMatchObject({ name: 'pos11_offers_and_quotations' })
        expect(afterRows.find((row) => row.version === 19)).toMatchObject({ name: 'catalogue_provenance_and_versions' })
        expect(afterRows.find((row) => row.version === 20)).toMatchObject({ name: 'mobile_owner_reports_access' })
        expect(afterRows.find((row) => row.version === 21)).toMatchObject({ name: 'stk01_wholesale_pricing_and_trade_schemes' })
        expect(afterRows.find((row) => row.version === 22)).toMatchObject({ name: 'print_templates_and_attempts' })
        expect(afterRows.find((row) => row.version === 23)).toMatchObject({ name: 'stk02_sale_orders_and_delivery_challans' })

        const tablesAfter = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name)
        for (const table of tablesBefore) expect(tablesAfter).toContain(table)
        expect(tablesAfter).toContain('desktop_extract_jobs')
        expect(tablesAfter).toEqual(expect.arrayContaining(['outbox_attempts', 'staff_orders', 'journal_entries', 'update_jobs', 'temperature_logs', 'migration_runs', 'rx_substitutions', 'expiry_followup_tasks', 'discount_offers', 'quotations', 'quotation_lines', 'sale_offers', 'catalogue_import_batches', 'catalogue_field_provenance', 'catalogue_product_versions', 'catalogue_review_items', 'mobile_pairing_challenges', 'mobile_access_tokens', 'wholesale_price_rules', 'wholesale_trade_schemes', 'wholesale_settings']))
        expect(tablesAfter).toEqual(expect.arrayContaining(['sale_orders', 'sale_order_lines', 'sale_order_sales', 'sale_order_sale_lines', 'delivery_challans', 'delivery_challan_lines', 'delivery_challan_line_lots']))
        for (const index of ['idx_desktop_extract_jobs_store', 'idx_desktop_extract_jobs_status']) {
          expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?").get(index), index).toBeTruthy()
        }
        for (const index of ['uq_migration_runs_approved_fingerprint', 'idx_migration_runs_store_created']) {
          expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?").get(index), index).toBeTruthy()
        }
        for (const trigger of ['migration_runs_approved_no_update', 'migration_runs_approved_no_delete']) {
          expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(trigger), trigger).toBeTruthy()
        }
        expect(db.prepare('SELECT COUNT(*) AS c FROM migration_runs').get()).toMatchObject({ c: 0 })
        // MD-06 v16 adds rx_substitutions + sale-line reference columns + evidence triggers on top.
        for (const index of ['uq_rx_substitutions_active', 'idx_rx_substitutions_store_status', 'idx_rx_substitutions_prescription', 'idx_rx_substitutions_line', 'idx_rx_substitutions_replacement', 'idx_sale_lines_substitution']) {
          expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?").get(index), index).toBeTruthy()
        }
        for (const trigger of ['rx_substitutions_terminal_no_update', 'rx_substitutions_identity_no_update', 'rx_substitutions_no_delete']) {
          expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(trigger), trigger).toBeTruthy()
        }
        // EXP-05 v17 adds expiry_followup_tasks + indexes and the no-delete history trigger on top.
        for (const index of ['idx_expiry_followups_store_status', 'idx_expiry_followups_lot', 'idx_expiry_followups_return']) {
          expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?").get(index), index).toBeTruthy()
        }
        expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'expiry_followup_tasks_no_delete'").get()).toBeTruthy()
        expect(db.prepare('SELECT COUNT(*) AS c FROM expiry_followup_tasks').get()).toMatchObject({ c: 0 })
        // MD-05 v19 adds provenance/version/review tables + append-only triggers.
        for (const trigger of ['catalogue_product_versions_no_update', 'catalogue_product_versions_no_delete', 'catalogue_review_items_decided_no_update', 'catalogue_review_items_no_delete']) {
          expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(trigger), trigger).toBeTruthy()
        }
        expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'uq_catalogue_batches_package_version'").get()).toBeTruthy()
        expect(db.prepare('SELECT COUNT(*) AS c FROM catalogue_product_versions').get()).toMatchObject({ c: 0 })
        const saleLineCols = (db.prepare('PRAGMA table_info(sale_lines)').all() as Array<{ name: string }>).map((c) => c.name)
        expect(saleLineCols).toEqual(expect.arrayContaining(['substitution_id', 'substituted_for_product_id']))
        const desktopColumns = (db.prepare('PRAGMA table_info(desktop_extract_jobs)').all() as Array<{ name: string }>).map((c) => c.name)
        expect(desktopColumns).toEqual(expect.arrayContaining(['id', 'store_id', 'filename', 'mime', 'size_bytes', 'source_sha256', 'source_attachment_id', 'mode', 'status', 'stage', 'progress_pct', 'pages_total', 'pages_done', 'engine', 'evidence_version', 'scan_id', 'scan_record_id', 'review_required', 'result_json', 'error_code', 'error_message', 'diagnostics_json', 'retry_of', 'cancel_requested', 'requested_by', 'created_at', 'started_at', 'finished_at', 'updated_at', 'cancelled_by', 'cancelled_at']))
        expect(db.prepare('SELECT COUNT(*) AS c FROM desktop_extract_jobs').get()).toMatchObject({ c: 0 })
        // Pre-existing v13 data/triggers are untouched by the additive v14 migration.
        expect(db.prepare("SELECT status, idempotency_key FROM outbox WHERE id = 'upg-outbox'").get()).toMatchObject({ status: 'queued', idempotency_key: 'upg-key' })
        const triggersAfter = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as Array<{ name: string }>).map((row) => row.name)
        expect(triggersAfter).toEqual(expect.arrayContaining(['outbox_attempts_no_delete', 'temperature_logs_no_delete', 'journal_entries_no_update', 'staff_order_events_no_update', 'discount_offers_no_delete', 'sale_offers_no_update', 'sale_offers_no_delete', 'quotation_lines_no_delete', 'quotations_no_delete', 'catalogue_product_versions_no_update', 'catalogue_product_versions_no_delete', 'catalogue_review_items_decided_no_update', 'catalogue_review_items_no_delete', 'wholesale_price_rules_no_delete', 'wholesale_trade_schemes_no_delete']))
        expect(triggersAfter).toEqual(expect.arrayContaining(['sale_orders_no_delete', 'sale_order_lines_insert_guard', 'sale_order_lines_update_guard', 'sale_order_sales_no_update', 'sale_order_sales_no_delete', 'sale_order_sale_lines_no_update', 'sale_order_sale_lines_no_delete', 'delivery_challans_no_delete', 'delivery_challan_lines_no_update', 'delivery_challan_lines_no_delete', 'delivery_challan_line_lots_no_update', 'delivery_challan_line_lots_no_delete', 'delivery_challans_identity_immutable', 'delivery_challans_status_guard']))
        expect((db.prepare('PRAGMA integrity_check').get() as Record<string, unknown>) ?? {}).toMatchObject({ integrity_check: 'ok' })
        // Running again is a no-op; the v14 row/timestamp is stable.
        expect(runMigrations(db)).toBe(MIGRATIONS.length)
        expect(db.prepare('SELECT applied_at FROM schema_migrations WHERE version = 14').get()).toMatchObject({ applied_at: afterRows.find((row) => row.version === 14)!.applied_at })
        expect(db.prepare('SELECT applied_at FROM schema_migrations WHERE version = 15').get()).toMatchObject({ applied_at: afterRows.find((row) => row.version === 15)!.applied_at })
        expect(db.prepare('SELECT applied_at FROM schema_migrations WHERE version = 16').get()).toMatchObject({ applied_at: afterRows.find((row) => row.version === 16)!.applied_at })
        expect(db.prepare('SELECT applied_at FROM schema_migrations WHERE version = 17').get()).toMatchObject({ applied_at: afterRows.find((row) => row.version === 17)!.applied_at })
        expect(db.prepare('SELECT applied_at FROM schema_migrations WHERE version = 18').get()).toMatchObject({ applied_at: afterRows.find((row) => row.version === 18)!.applied_at })
        expect(db.prepare('SELECT applied_at FROM schema_migrations WHERE version = 19').get()).toMatchObject({ applied_at: afterRows.find((row) => row.version === 19)!.applied_at })
        expect(db.prepare('SELECT applied_at FROM schema_migrations WHERE version = 20').get()).toMatchObject({ applied_at: afterRows.find((row) => row.version === 20)!.applied_at })
        // SYS-07 v20 adds only the mobile pairing/token tables/indexes on top; telemetry tables start empty.
        for (const table of ['mobile_pairing_challenges', 'mobile_access_tokens']) expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table), table).toBeTruthy()
        for (const index of ['idx_mobile_pairing_challenges_store', 'idx_mobile_access_tokens_store']) expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?").get(index), index).toBeTruthy()
        expect(db.prepare('SELECT COUNT(*) AS c FROM mobile_access_tokens').get()).toMatchObject({ c: 0 })
        expect((db.prepare('SELECT COUNT(*) AS c FROM schema_migrations').get() as { c: number }).c).toBe(MIGRATIONS.length)
      } finally {
        db.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('upgrades a v16 database (MD-06) through v17/v18/v19 to latest v20 (EXP-05, POS-11, MD-05 catalogue provenance, SYS-07 mobile reports access), preserving v1–v16 rows and timestamps', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pharmacy-upgrade-v16-'))
    const dbPath = join(dir, 'upgrade-v16.sqlite')
    try {
      const db = openDatabase(dbPath)
      try {
        applyMigrationsThrough(db, 16)
        const beforeRows = db.prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version').all() as Array<{ version: number; name: string; applied_at: string }>
        expect(beforeRows.map((row) => row.version)).toEqual(Array.from({ length: 16 }, (_, index) => index + 1))
        const tablesBefore = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name)
        expect(tablesBefore).not.toContain('expiry_followup_tasks')
        expect(tablesBefore).toEqual(expect.arrayContaining(['rx_substitutions', 'migration_runs', 'journal_entries']))

        expect(runMigrations(db)).toBe(MIGRATIONS.length)
        expect(MIGRATIONS.length).toBe(23)
        const afterRows = db.prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version').all() as Array<{ version: number; name: string; applied_at: string }>
        expect(afterRows).toHaveLength(23)
        for (const before of beforeRows) expect(afterRows.find((row) => row.version === before.version)).toMatchObject({ name: before.name, applied_at: before.applied_at })
        expect(afterRows.find((row) => row.version === 17)).toMatchObject({ name: 'expiry_followup_tasks' })
        expect(afterRows.find((row) => row.version === 18)).toMatchObject({ name: 'pos11_offers_and_quotations' })
        expect(afterRows.find((row) => row.version === 19)).toMatchObject({ name: 'catalogue_provenance_and_versions' })
        expect(afterRows.find((row) => row.version === 20)).toMatchObject({ name: 'mobile_owner_reports_access' })
        expect(afterRows.find((row) => row.version === 21)).toMatchObject({ name: 'stk01_wholesale_pricing_and_trade_schemes' })
        expect(afterRows.find((row) => row.version === 22)).toMatchObject({ name: 'print_templates_and_attempts' })
        expect(afterRows.find((row) => row.version === 23)).toMatchObject({ name: 'stk02_sale_orders_and_delivery_challans' })
        const tablesAfter = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name)
        expect(tablesAfter).toEqual(expect.arrayContaining(['rx_substitutions', 'migration_runs', 'expiry_followup_tasks', 'discount_offers', 'quotations', 'quotation_lines', 'sale_offers', 'catalogue_import_batches', 'catalogue_field_provenance', 'catalogue_product_versions', 'catalogue_review_items', 'mobile_pairing_challenges', 'mobile_access_tokens', 'wholesale_price_rules', 'wholesale_trade_schemes', 'wholesale_settings']))
        expect(tablesAfter).toEqual(expect.arrayContaining(['sale_orders', 'sale_order_lines', 'sale_order_sales', 'sale_order_sale_lines', 'delivery_challans', 'delivery_challan_lines', 'delivery_challan_line_lots']))
        for (const index of ['idx_expiry_followups_store_status', 'idx_expiry_followups_lot', 'idx_expiry_followups_return']) {
          expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?").get(index), index).toBeTruthy()
        }
        const triggersAfter = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as Array<{ name: string }>).map((row) => row.name)
        expect(triggersAfter).toEqual(expect.arrayContaining(['rx_substitutions_no_delete', 'expiry_followup_tasks_no_delete', 'discount_offers_no_delete', 'sale_offers_no_update', 'sale_offers_no_delete', 'quotation_lines_no_delete', 'quotations_no_delete', 'catalogue_product_versions_no_update', 'catalogue_product_versions_no_delete', 'catalogue_review_items_decided_no_update', 'catalogue_review_items_no_delete', 'wholesale_price_rules_no_delete', 'wholesale_trade_schemes_no_delete']))
        expect(triggersAfter).toEqual(expect.arrayContaining(['sale_orders_no_delete', 'sale_order_lines_insert_guard', 'sale_order_lines_update_guard', 'sale_order_sales_no_update', 'sale_order_sales_no_delete', 'sale_order_sale_lines_no_update', 'sale_order_sale_lines_no_delete', 'delivery_challans_no_delete', 'delivery_challan_lines_no_update', 'delivery_challan_lines_no_delete', 'delivery_challan_line_lots_no_update', 'delivery_challan_line_lots_no_delete', 'delivery_challans_identity_immutable', 'delivery_challans_status_guard']))
        const cols = (table: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name)
        expect(cols('customers')).toEqual(expect.arrayContaining(['customer_category']))
        expect(cols('sales')).toEqual(expect.arrayContaining(['quotation_id']))
        expect(cols('sale_lines')).toEqual(expect.arrayContaining(['offer_discount_paise', 'paid_qty_units', 'free_qty_units', 'paid_qty_base', 'free_qty_base', 'price_basis', 'price_rule_code', 'trade_scheme_code', 'scheme_gst_policy', 'override_reason']))
        expect(cols('sales')).toEqual(expect.arrayContaining(['sale_mode', 'wholesale_policy', 'wholesale_policy_reference']))
        expect(cols('sale_return_lines')).toEqual(expect.arrayContaining(['return_kind']))
        expect(cols('expiry_followup_tasks')).toEqual(expect.arrayContaining(['store_id', 'lot_id', 'supplier_return_id', 'title', 'note', 'assignee_user_id', 'status', 'due_date', 'created_by', 'created_at', 'updated_by', 'updated_at', 'closed_by', 'closed_at']))
        expect((db.prepare('PRAGMA integrity_check').get() as Record<string, unknown>) ?? {}).toMatchObject({ integrity_check: 'ok' })
        expect(runMigrations(db)).toBe(MIGRATIONS.length)
        expect(db.prepare('SELECT applied_at FROM schema_migrations WHERE version = 17').get()).toMatchObject({ applied_at: afterRows.find((row) => row.version === 17)!.applied_at })
        expect(db.prepare('SELECT applied_at FROM schema_migrations WHERE version = 18').get()).toMatchObject({ applied_at: afterRows.find((row) => row.version === 18)!.applied_at })
        expect(db.prepare('SELECT applied_at FROM schema_migrations WHERE version = 19').get()).toMatchObject({ applied_at: afterRows.find((row) => row.version === 19)!.applied_at })
        expect(db.prepare('SELECT applied_at FROM schema_migrations WHERE version = 20').get()).toMatchObject({ applied_at: afterRows.find((row) => row.version === 20)!.applied_at })
      } finally {
        db.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('upgrades an existing v19 database (MD-05) to v20 in place (SYS-07 mobile pairing/token tables), preserving v1–v19 rows and timestamps', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pharmacy-upgrade-v19-'))
    const dbPath = join(dir, 'upgrade-v19.sqlite')
    try {
      const db = openDatabase(dbPath)
      try {
        applyMigrationsThrough(db, 19)
        const originalRows = db.prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version').all() as Array<{ version: number; name: string; applied_at: string }>
        expect(originalRows).toHaveLength(19)
        const tablesBefore = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name)
        expect(tablesBefore).not.toContain('mobile_access_tokens')
        expect(tablesBefore).not.toContain('mobile_pairing_challenges')
        expect(tablesBefore).toEqual(expect.arrayContaining(['catalogue_product_versions', 'catalogue_review_items', 'rx_substitutions', 'temperature_logs', 'update_jobs']))
        db.prepare(
          "INSERT INTO stores(id, code, name, fiscal_year_start, fiscal_year_end, business_date, created_at, updated_at) VALUES ('upg-v19-store', 'V19', 'V19 Store', '2026-04-01', '2027-03-31', '2026-12-22', '2026-12-22T00:00:00.000Z', '2026-12-22T00:00:00.000Z')",
        ).run()

        const latest = runMigrations(db)
        expect(latest).toBe(23)
        expect(latest).toBe(MIGRATIONS.length)
        expect(MIGRATIONS.length).toBe(23)
        const afterRows = db.prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version').all() as Array<{ version: number; name: string; applied_at: string }>
        expect(afterRows).toHaveLength(23)
        for (const row of originalRows) expect(afterRows.find((entry) => entry.version === row.version)).toMatchObject({ name: row.name, applied_at: row.applied_at })
        expect(afterRows[19]).toMatchObject({ version: 20, name: 'mobile_owner_reports_access' })
        expect(Number.isNaN(Date.parse(afterRows[19].applied_at))).toBe(false)
        expect(afterRows[20]).toMatchObject({ version: 21, name: 'stk01_wholesale_pricing_and_trade_schemes' })
        expect(afterRows[21]).toMatchObject({ version: 22, name: 'print_templates_and_attempts' })
        expect(afterRows[22]).toMatchObject({ version: 23, name: 'stk02_sale_orders_and_delivery_challans' })
        expect(Number.isNaN(Date.parse(afterRows[20].applied_at))).toBe(false)
        expect(db.prepare("SELECT COUNT(*) AS c FROM wholesale_price_rules").get()).toMatchObject({ c: 0 })
        // Existing v19/v20 data untouched; v20 adds only the two mobile tables/indexes; v21 adds wholesale tables.
        expect(db.prepare("SELECT COUNT(*) AS c FROM stores WHERE id = 'upg-v19-store'").get()).toMatchObject({ c: 1 })
        const tablesAfter = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name)
        for (const table of ['mobile_pairing_challenges', 'mobile_access_tokens']) expect(tablesAfter, table).toContain(table)
        for (const index of ['idx_mobile_pairing_challenges_store', 'idx_mobile_access_tokens_store']) expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?").get(index), index).toBeTruthy()
        expect(db.prepare('SELECT COUNT(*) AS c FROM mobile_access_tokens').get()).toMatchObject({ c: 0 })
        expect(db.prepare('SELECT COUNT(*) AS c FROM mobile_pairing_challenges').get()).toMatchObject({ c: 0 })
        expect((db.prepare('PRAGMA integrity_check').get() as Record<string, unknown>) ?? {}).toMatchObject({ integrity_check: 'ok' })
        // Running again is a no-op; v20 timestamp is stable.
        expect(runMigrations(db)).toBe(23)
        expect(db.prepare('SELECT applied_at FROM schema_migrations WHERE version = 20').get()).toMatchObject({ applied_at: afterRows[19].applied_at })
        expect((db.prepare('SELECT COUNT(*) AS c FROM schema_migrations').get() as { c: number }).c).toBe(23)
      } finally {
        db.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })


  it('upgrades a v21 database (STK-01) to v22 in place (SYS-12 print templates + print attempts), preserving v1–v21 rows and timestamps', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pharmacy-upgrade-v21-'))
    const dbPath = join(dir, 'upgrade-v21.sqlite')
    try {
      const db = openDatabase(dbPath)
      try {
        applyMigrationsThrough(db, 21)
        const beforeRows = db.prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version').all() as Array<{ version: number; name: string; applied_at: string }>
        expect(beforeRows.map((row) => row.version)).toEqual(Array.from({ length: 21 }, (_, index) => index + 1))
        const tablesBefore = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name)
        expect(tablesBefore).not.toContain('print_templates')
        expect(tablesBefore).not.toContain('print_attempts')
        expect(tablesBefore).toEqual(expect.arrayContaining(['wholesale_price_rules', 'wholesale_trade_schemes', 'mobile_access_tokens', 'catalogue_product_versions']))

        expect(runMigrations(db)).toBe(MIGRATIONS.length)
        expect(MIGRATIONS.length).toBe(23)
        const afterRows = db.prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version').all() as Array<{ version: number; name: string; applied_at: string }>
        expect(afterRows).toHaveLength(23)
        for (const before of beforeRows) expect(afterRows.find((row) => row.version === before.version)).toMatchObject({ name: before.name, applied_at: before.applied_at })
        expect(afterRows.find((row) => row.version === 21)).toMatchObject({ name: 'stk01_wholesale_pricing_and_trade_schemes' })
        expect(afterRows.find((row) => row.version === 22)).toMatchObject({ name: 'print_templates_and_attempts' })
        expect(afterRows.find((row) => row.version === 23)).toMatchObject({ name: 'stk02_sale_orders_and_delivery_challans' })
        const tablesAfter = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name)
        expect(tablesAfter).toEqual(expect.arrayContaining(['wholesale_price_rules', 'wholesale_trade_schemes', 'mobile_access_tokens', 'catalogue_product_versions', 'print_templates', 'print_attempts']))
        expect(tablesAfter).toEqual(expect.arrayContaining(['sale_orders', 'sale_order_lines', 'sale_order_sales', 'sale_order_sale_lines', 'delivery_challans', 'delivery_challan_lines', 'delivery_challan_line_lots']))
        for (const index of ['idx_print_templates_default', 'idx_print_templates_store', 'idx_print_attempts_doc', 'idx_print_attempts_recent']) {
          expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?").get(index), index).toBeTruthy()
        }
        for (const trigger of ['print_attempts_no_delete', 'print_attempts_final_no_update', 'print_attempts_identity_no_update']) {
          expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(trigger), trigger).toBeTruthy()
        }
        expect((db.prepare('PRAGMA table_info(print_attempts)').all() as Array<{ name: string }>).map((c) => c.name)).toContain('request_fingerprint')
        expect((db.prepare('SELECT COUNT(*) AS c FROM print_templates').get() as { c: number }).c).toBe(0)
        expect((db.prepare('SELECT COUNT(*) AS c FROM print_attempts').get() as { c: number }).c).toBe(0)
        expect(db.prepare('PRAGMA integrity_check').get()).toMatchObject({ integrity_check: 'ok' })
        expect(runMigrations(db)).toBe(MIGRATIONS.length)
        expect(db.prepare('SELECT applied_at FROM schema_migrations WHERE version = 22').get()).toMatchObject({ applied_at: afterRows.find((row) => row.version === 22)!.applied_at })
      } finally {
        db.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })


  it('upgrades a v22 database (SYS-12) to v23 in place (STK-02 sale orders, delivery challans, links and immutability), preserving v1–v22 rows and timestamps', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pharmacy-upgrade-v22-'))
    const dbPath = join(dir, 'upgrade-v22.sqlite')
    try {
      const db = openDatabase(dbPath)
      try {
        applyMigrationsThrough(db, 22)
        const beforeRows = db.prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version').all() as Array<{ version: number; name: string; applied_at: string }>
        expect(beforeRows.map((row) => row.version)).toEqual(Array.from({ length: 22 }, (_, index) => index + 1))
        const tablesBefore = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name)
        expect(tablesBefore).not.toContain('sale_orders')
        expect(tablesBefore).not.toContain('delivery_challans')
        expect(tablesBefore).toEqual(expect.arrayContaining(['print_templates', 'print_attempts', 'wholesale_price_rules', 'mobile_access_tokens']))
        expect(runMigrations(db)).toBe(MIGRATIONS.length)
        expect(MIGRATIONS.length).toBe(23)
        const afterRows = db.prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version').all() as Array<{ version: number; name: string; applied_at: string }>
        expect(afterRows).toHaveLength(23)
        for (const before of beforeRows) expect(afterRows.find((row) => row.version === before.version)).toMatchObject({ name: before.name, applied_at: before.applied_at })
        expect(afterRows.find((row) => row.version === 22)).toMatchObject({ name: 'print_templates_and_attempts' })
        expect(afterRows.find((row) => row.version === 23)).toMatchObject({ name: 'stk02_sale_orders_and_delivery_challans' })
        const tablesAfter = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name)
        for (const table of ['sale_orders', 'sale_order_lines', 'sale_order_sales', 'sale_order_sale_lines', 'delivery_challans', 'delivery_challan_lines', 'delivery_challan_line_lots']) expect(tablesAfter, table).toContain(table)
        for (const index of ['idx_sale_orders_queue', 'idx_sale_order_lines_order', 'idx_sale_order_sales_order', 'idx_sale_order_sale_lines_order_line', 'idx_delivery_challans_queue', 'idx_delivery_challan_lines_challan', 'idx_delivery_challan_line_lots_line']) {
          expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?").get(index), index).toBeTruthy()
        }
        for (const trigger of ['sale_orders_no_delete', 'sale_order_lines_no_delete', 'sale_order_lines_insert_guard', 'sale_order_lines_update_guard', 'sale_orders_identity_guard', 'sale_order_sales_no_update', 'sale_order_sales_no_delete', 'sale_order_sale_lines_no_update', 'sale_order_sale_lines_no_delete', 'delivery_challans_no_delete', 'delivery_challan_lines_no_update', 'delivery_challan_lines_no_delete', 'delivery_challan_line_lots_no_update', 'delivery_challan_line_lots_no_delete', 'delivery_challans_identity_immutable', 'delivery_challans_status_guard']) {
          expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(trigger), trigger).toBeTruthy()
        }
        expect(db.prepare('PRAGMA integrity_check').get()).toMatchObject({ integrity_check: 'ok' })
        expect(runMigrations(db)).toBe(MIGRATIONS.length)
        expect(db.prepare('SELECT applied_at FROM schema_migrations WHERE version = 23').get()).toMatchObject({ applied_at: afterRows[22].applied_at })
      } finally {
        db.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

})

