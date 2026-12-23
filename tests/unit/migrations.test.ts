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

  it('upgrades an existing v5 database to the latest schema in place (v6 backup + v7 reservation + v8 FIN-01 follow-up + v9 INV-08 cold storage + v10 SYS-15 offline updates + v11 FIN-06 accounting + v12 CRM-04 orders + v13 SYS-16 outbox + v14 PUR-08 desktop extraction jobs + v15 ON-03 legacy ERP migration + v16 MD-06 composition reference/Rx substitution + v17 EXP-05 expiry follow-up tasks + v18 POS-11 offers & quotations + v19 MD-05 catalogue provenance + v20 SYS-07 mobile reports access), preserving v1–v5 rows', () => {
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
      [10, 'offline_update_jobs'],
      [11, 'accounting_journals_and_trial_balance'],
      [12, 'staff_orders_pickup_delivery'],
      [13, 'external_service_outbox_contracts'],
      [14, 'desktop_extraction_jobs'],
      [15, 'on03_erp_migration'],
      [16, 'composition_reference_and_rx_substitution'],
      [17, 'expiry_followup_tasks'],
      [18, 'pos11_offers_and_quotations'],
      [19, 'catalogue_provenance_and_versions'],
      [20, 'mobile_owner_reports_access'],
      [21, 'stk01_wholesale_pricing_and_trade_schemes'],
      [22, 'print_templates_and_attempts'],
      [23, 'stk02_sale_orders_and_delivery_challans'],
    ])
    // Existing migration rows are untouched; only v6–v20 are new.
    for (const row of rows.slice(0, 5)) expect(row.applied_at).toBe(originalAppliedAt)
    expect(Number.isNaN(Date.parse(rows[5].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(rows[6].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(rows[7].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(rows[8].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(rows[9].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(rows[10].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(rows[11].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(rows[12].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(rows[13].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(rows[14].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(rows[14].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(rows[15].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(rows[16].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(rows[17].applied_at))).toBe(false)
    expect(rows[18]).toMatchObject({ version: 19, name: 'catalogue_provenance_and_versions' })
    expect(rows[19]).toMatchObject({ version: 20, name: 'mobile_owner_reports_access' })
    expect(rows[20]).toMatchObject({ version: 21, name: 'stk01_wholesale_pricing_and_trade_schemes' })
    expect(rows[21]).toMatchObject({ version: 22, name: 'print_templates_and_attempts' })
    expect(rows[22]).toMatchObject({ version: 23, name: 'stk02_sale_orders_and_delivery_challans' })
    expect(Number.isNaN(Date.parse(rows[19].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(rows[20].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(rows[18].applied_at))).toBe(false)

    // v6 added the extended backups columns and the per-store backup_settings table.
    expect(db.prepare('SELECT archive_path, error_code, error_message, manifest_json, trigger_source, started_at, finished_at FROM backups LIMIT 1').all()).toEqual([])
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'backup_settings'").get()).toBeTruthy()
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_backups_kind_started'").get()).toBeTruthy()
    // v15 (ON-03, renumbered from branch-local v9) adds migration_runs, its approved-fingerprint unique index and approved-row immutability triggers.
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'migration_runs'").get()).toBeTruthy()
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'uq_migration_runs_approved_fingerprint'").get()).toBeTruthy()
    for (const trigger of ['migration_runs_approved_no_update', 'migration_runs_approved_no_delete']) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(trigger), trigger).toBeTruthy()
    }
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
    // v10 added the SYS-15 offline update job table on the upgraded database (after INV-08's v9).
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'update_jobs'").get()).toBeTruthy()
    expect(db.prepare('SELECT id, status, package_id, package_sha256, from_schema_version, to_schema_version FROM update_jobs LIMIT 1').all()).toEqual([])
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'uq_update_jobs_token_hash'").get()).toBeTruthy()
    // v11 added the FIN-06 accounting journal tables + append-only triggers on the upgraded database.
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'journal_entries'").get()).toBeTruthy()
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'journal_lines'").get()).toBeTruthy()
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'expense_category_mappings'").get()).toBeTruthy()
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'accounting_periods'").get()).toBeTruthy()
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'journal_entries_no_update'").get()).toBeTruthy()
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'journal_lines_no_delete'").get()).toBeTruthy()
    // FIN-06 B1/B3: the accounting business-date columns were added to the pre-existing v1–v10 tables.
    const upgradedColumns = (table: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name)
    expect(upgradedColumns('sale_voids')).toEqual(expect.arrayContaining(['business_date']))
    expect(upgradedColumns('shifts')).toEqual(expect.arrayContaining(['business_date', 'closed_business_date']))
    expect(upgradedColumns('expenses')).toEqual(expect.arrayContaining(['business_date']))
    expect(upgradedColumns('shift_corrections')).toEqual(expect.arrayContaining(['business_date']))
    expect(upgradedColumns('stock_counts')).toEqual(expect.arrayContaining(['approved_business_date']))
    expect(upgradedColumns('supplier_return_events')).toEqual(expect.arrayContaining(['business_date']))
    expect(upgradedColumns('cash_movements')).toEqual(expect.arrayContaining(['business_date']))
    // v12 CRM-04: staff orders, lines, events, deposits and sale links (plus their indexes).
    for (const table of ['staff_orders', 'staff_order_lines', 'staff_order_events', 'staff_order_deposits', 'staff_order_sales']) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table), table).toBeTruthy()
    }
    for (const index of ['idx_staff_orders_store_status', 'idx_staff_order_lines_order', 'idx_staff_order_deposits_order', 'idx_staff_order_sales_order', 'uq_staff_order_sales_store_sale']) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?").get(index), index).toBeTruthy()
    }
    for (const trigger of ['staff_order_events_no_update', 'staff_order_events_no_delete', 'staff_order_sales_no_delete', 'staff_order_deposits_no_delete']) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(trigger), trigger).toBeTruthy()
    }
    // CRM-04 v12 is additive-only: it does not touch the v1–v11 tables beyond its own references.
    expect(db.prepare("SELECT COUNT(*) AS c FROM staff_orders").get()).toMatchObject({ c: 0 })
    // v13/SYS-16 rebuilt outbox with explicit external-service states + retry/ack/source columns and
    // added append-only-by-delete outbox_attempts history; an empty pre-v13 outbox upgrades without loss.
    expect(db.prepare('SELECT status, attempts, max_attempts, next_attempt_at, provider, external_ref FROM outbox LIMIT 1').all()).toEqual([])
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'outbox_attempts'").get()).toBeTruthy()
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_outbox_attempts_outbox'").get()).toBeTruthy()
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'outbox_attempts_no_delete'").get()).toBeTruthy()
    // The rebuilt outbox accepts the SYS-16 states/kinds and rejects the pre-v13-only vocabulary ('sent').
    expect(() => db.prepare("INSERT INTO outbox(id, store_id, kind, idempotency_key, payload_json, status, created_at, updated_at) VALUES ('o1', 'missing-store', 'outbound_message', 'k1', '{}', 'sent', '2026-12-22T00:00:00.000Z', '2026-12-22T00:00:00.000Z')").run()).toThrow()
    // v14 (PUR-08): additive desktop_extract_jobs table + its two indexes; no existing v1–v13 object is edited.
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'desktop_extract_jobs'").get()).toBeTruthy()
    for (const index of ['idx_desktop_extract_jobs_store', 'idx_desktop_extract_jobs_status']) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?").get(index), index).toBeTruthy()
    }
    const desktopColumns = (db.prepare('PRAGMA table_info(desktop_extract_jobs)').all() as Array<{ name: string }>).map((c) => c.name)
    expect(desktopColumns).toEqual(expect.arrayContaining(['id', 'store_id', 'filename', 'mime', 'source_sha256', 'source_attachment_id', 'mode', 'status', 'progress_pct', 'engine', 'evidence_version', 'scan_id', 'scan_record_id', 'review_required', 'result_json', 'error_code', 'diagnostics_json', 'retry_of', 'cancel_requested', 'requested_by']))
    expect(db.prepare('SELECT COUNT(*) AS c FROM desktop_extract_jobs').get()).toMatchObject({ c: 0 })
    // The upgraded DB still enforces the pre-existing v13 outbox rules (trigger remains live).
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'outbox_attempts_no_delete'").get()).toBeTruthy()
    // v16 (MD-06) adds rx_substitutions, sale-line substitution references and immutability triggers on top; earlier rows untouched.
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'rx_substitutions'").get()).toBeTruthy()
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'uq_rx_substitutions_active'").get()).toBeTruthy()
    for (const index of ['idx_rx_substitutions_store_status', 'idx_rx_substitutions_prescription', 'idx_rx_substitutions_line', 'idx_rx_substitutions_replacement', 'idx_sale_lines_substitution']) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?").get(index), index).toBeTruthy()
    }
    for (const trigger of ['rx_substitutions_terminal_no_update', 'rx_substitutions_identity_no_update', 'rx_substitutions_no_delete']) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(trigger), trigger).toBeTruthy()
    }
    const saleLineColsV16 = (db.prepare('PRAGMA table_info(sale_lines)').all() as Array<{ name: string }>).map((c) => c.name)
    expect(saleLineColsV16).toEqual(expect.arrayContaining(['substitution_id', 'substituted_for_product_id']))
    expect(db.prepare('SELECT COUNT(*) AS c FROM rx_substitutions').get()).toMatchObject({ c: 0 })
    // v17 (EXP-05) adds expiry_followup_tasks + indexes and a no-delete history trigger; earlier rows untouched.
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'expiry_followup_tasks'").get()).toBeTruthy()
    for (const index of ['idx_expiry_followups_store_status', 'idx_expiry_followups_lot', 'idx_expiry_followups_return']) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?").get(index), index).toBeTruthy()
    }
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'expiry_followup_tasks_no_delete'").get()).toBeTruthy()
    // Running again after the upgrade is a no-op.
    expect(runMigrations(db)).toBe(MIGRATIONS.length)
    expect((db.prepare('SELECT COUNT(*) AS c FROM schema_migrations').get() as { c: number }).c).toBe(MIGRATIONS.length)
  })

  it('upgrades an existing v11 database to the latest schema in place (v12 CRM-04 staff orders + v13 SYS-16 outbox + v14 PUR-08 desktop extraction jobs + v15 ON-03 legacy ERP migration + v16 MD-06 composition reference/Rx substitution + v17 EXP-05 expiry follow-up tasks + v18 POS-11 offers & quotations + v19 MD-05 catalogue provenance + v20 SYS-07 mobile reports access), preserving every v1–v11 row and adding only v12–v20 objects', () => {
    const { db } = freshDb()
    db.exec(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`)
    const originalAppliedAt = '2026-12-22T00:00:00.000Z'
    for (const migration of MIGRATIONS.slice(0, 11)) {
      db.exec(migration.sql)
      db.prepare('INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)').run(migration.version, migration.name, originalAppliedAt)
    }
    // A v11 database has no staff-order objects yet and is at version 11.
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'staff_orders'").get()).toBeUndefined()
    expect(db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: 11 })
    // Simulate existing v11 business rows that the upgrade must preserve (foreign keys are off in freshDb, like the v5 test).
    db.prepare(
      "INSERT INTO stores(id, code, name, fiscal_year_start, fiscal_year_end, business_date, created_at, updated_at) VALUES ('upg-store', 'UPG', 'Upgrade Store', '2026-04-01', '2027-03-31', '2026-12-22', ?, ?)",
    ).run(originalAppliedAt, originalAppliedAt)
    db.prepare("INSERT INTO customers(id, store_id, name, phone, created_at, updated_at) VALUES ('upg-cust', 'upg-store', 'Upgrade Customer', '9000000999', ?, ?)").run(originalAppliedAt, originalAppliedAt)

    const latest = runMigrations(db)
    expect(latest).toBe(23)
    expect(latest).toBe(MIGRATIONS.length)
    const rows = db.prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version').all() as Array<{ version: number; name: string; applied_at: string }>
    expect(rows.map((r) => [r.version, r.name])).toEqual([
      [1, 'initial_schema'],
      [2, 'ledger_non_negative_and_single_open_shift'],
      [3, 'closed_shift_and_open_shift_guards'],
      [4, 'print_events_append_only'],
      [5, 'onboarding_import_staging'],
      [6, 'backup_settings_and_run_diagnostics'],
      [7, 'reservation_lifecycle_links'],
      [8, 'shift_variance_acknowledgement_and_corrections'],
      [9, 'cold_storage_temperature_logs_and_excursions'],
      [10, 'offline_update_jobs'],
      [11, 'accounting_journals_and_trial_balance'],
      [12, 'staff_orders_pickup_delivery'],
      [13, 'external_service_outbox_contracts'],
      [14, 'desktop_extraction_jobs'],
      [15, 'on03_erp_migration'],
      [16, 'composition_reference_and_rx_substitution'],
      [17, 'expiry_followup_tasks'],
      [18, 'pos11_offers_and_quotations'],
      [19, 'catalogue_provenance_and_versions'],
      [20, 'mobile_owner_reports_access'],
      [21, 'stk01_wholesale_pricing_and_trade_schemes'],
      [22, 'print_templates_and_attempts'],
      [23, 'stk02_sale_orders_and_delivery_challans'],
    ])
    // v1–v11 rows were not rewritten; only v12–v20 are newly stamped.
    for (const row of rows.slice(0, 11)) expect(row.applied_at).toBe(originalAppliedAt)
    expect(Number.isNaN(Date.parse(rows[11].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(rows[12].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(rows[13].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(rows[14].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(rows[14].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(rows[15].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(rows[16].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(rows[17].applied_at))).toBe(false)
    expect(rows[18]).toMatchObject({ version: 19, name: 'catalogue_provenance_and_versions' })
    expect(rows[19]).toMatchObject({ version: 20, name: 'mobile_owner_reports_access' })
    expect(rows[20]).toMatchObject({ version: 21, name: 'stk01_wholesale_pricing_and_trade_schemes' })
    expect(rows[21]).toMatchObject({ version: 22, name: 'print_templates_and_attempts' })
    expect(rows[22]).toMatchObject({ version: 23, name: 'stk02_sale_orders_and_delivery_challans' })
    expect(Number.isNaN(Date.parse(rows[19].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(rows[20].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(rows[18].applied_at))).toBe(false)
    expect(db.prepare("SELECT COUNT(*) AS c FROM customers WHERE id = 'upg-cust'").get()).toMatchObject({ c: 1 })
    // v12 objects exist after the upgrade.
    for (const table of ['staff_orders', 'staff_order_lines', 'staff_order_events', 'staff_order_deposits', 'staff_order_sales']) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table), table).toBeTruthy()
    }
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'uq_staff_order_sales_store_sale'").get()).toBeTruthy()
    for (const trigger of ['staff_order_events_no_update', 'staff_order_events_no_delete', 'staff_order_sales_no_delete', 'staff_order_deposits_no_delete']) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(trigger), trigger).toBeTruthy()
    }
    // No v9/v10/v11 objects were re-created or altered by v12/v13 (e.g. the v11 journal count stays 0).
    expect(db.prepare('SELECT COUNT(*) AS c FROM journal_entries').get()).toMatchObject({ c: 0 })
    // v13 added the rebuilt outbox + attempts history on the upgraded database.
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'outbox_attempts'").get()).toBeTruthy()
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'outbox_attempts_no_delete'").get()).toBeTruthy()
    // v14 adds only PUR-08's desktop extraction job table/indexes on top of v13.
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'desktop_extract_jobs'").get()).toBeTruthy()
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_desktop_extract_jobs_store'").get()).toBeTruthy()
    // v15 adds only ON-03's migration_runs table, approved-fingerprint unique index and immutability triggers.
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'migration_runs'").get()).toBeTruthy()
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'uq_migration_runs_approved_fingerprint'").get()).toBeTruthy()
    for (const trigger of ['migration_runs_approved_no_update', 'migration_runs_approved_no_delete']) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(trigger), trigger).toBeTruthy()
    }
    expect(db.prepare('SELECT COUNT(*) AS c FROM migration_runs').get()).toMatchObject({ c: 0 })
    // v16 (MD-06) adds rx_substitutions, sale-line substitution references and immutability triggers on top; earlier rows untouched.
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'rx_substitutions'").get()).toBeTruthy()
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'uq_rx_substitutions_active'").get()).toBeTruthy()
    for (const index of ['idx_rx_substitutions_store_status', 'idx_rx_substitutions_prescription', 'idx_rx_substitutions_line', 'idx_rx_substitutions_replacement', 'idx_sale_lines_substitution']) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?").get(index), index).toBeTruthy()
    }
    for (const trigger of ['rx_substitutions_terminal_no_update', 'rx_substitutions_identity_no_update', 'rx_substitutions_no_delete']) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(trigger), trigger).toBeTruthy()
    }
    const saleLineColsV16 = (db.prepare('PRAGMA table_info(sale_lines)').all() as Array<{ name: string }>).map((c) => c.name)
    expect(saleLineColsV16).toEqual(expect.arrayContaining(['substitution_id', 'substituted_for_product_id']))
    expect(db.prepare('SELECT COUNT(*) AS c FROM rx_substitutions').get()).toMatchObject({ c: 0 })
    // v17 (EXP-05) adds expiry_followup_tasks + indexes and a no-delete history trigger; earlier rows untouched.
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'expiry_followup_tasks'").get()).toBeTruthy()
    for (const index of ['idx_expiry_followups_store_status', 'idx_expiry_followups_lot', 'idx_expiry_followups_return']) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?").get(index), index).toBeTruthy()
    }
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'expiry_followup_tasks_no_delete'").get()).toBeTruthy()
    // v20 (SYS-07 mobile owner reports) adds only the mobile pairing/token tables/indexes on top of v19; no business row changes.
    for (const table of ['mobile_pairing_challenges', 'mobile_access_tokens']) expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table), table).toBeTruthy()
    for (const index of ['idx_mobile_pairing_challenges_store', 'idx_mobile_access_tokens_store']) expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?").get(index), index).toBeTruthy()
    expect(db.prepare('SELECT COUNT(*) AS c FROM mobile_access_tokens').get()).toMatchObject({ c: 0 })
    // Running again is a no-op.
    expect(runMigrations(db)).toBe(MIGRATIONS.length)
    expect((db.prepare('SELECT COUNT(*) AS c FROM schema_migrations').get() as { c: number }).c).toBe(MIGRATIONS.length)
  })

  it('CRM-04 v12 keeps its slot after v11 and creates the staff-order tables with unique/constraint guards; v13 follows', () => {
    const v12 = MIGRATIONS.find((migration) => migration.version === 12)
    expect(v12?.name).toBe('staff_orders_pickup_delivery')
    expect(v12?.sql).toContain('CREATE TABLE staff_orders')
    expect(v12?.sql).toContain('CREATE TABLE staff_order_lines')
    expect(v12?.sql).toContain('CREATE TABLE staff_order_deposits')
    expect(v12?.sql).toContain('CREATE TABLE staff_order_sales')
    expect(v12?.sql).toContain('UNIQUE (store_id, order_no)')
    // One posted invoice can be linked to at most one staff order (partial invoices = many sales per order).
    expect(v12?.sql).toContain('CREATE UNIQUE INDEX uq_staff_order_sales_store_sale ON staff_order_sales(store_id, sale_id)')
    // Append-only history: events cannot be updated/deleted; invoice links and deposit links cannot be deleted.
    for (const trigger of ['staff_order_events_no_update', 'staff_order_events_no_delete', 'staff_order_sales_no_delete', 'staff_order_deposits_no_delete']) {
      expect(v12?.sql).toContain(`CREATE TRIGGER ${trigger}`)
    }
    expect(v12?.sql).toContain("RAISE(ABORT, 'staff_order_events is append-only')")
    expect(v12?.sql).toContain("RAISE(ABORT, 'staff_order_sales is append-only; retain invoice link history')")
    expect(v12?.sql).toContain("RAISE(ABORT, 'staff_order_deposits is append-only; retain deposit receipt links')")
    expect(v12?.sql).toContain('CHECK (status IN (\'waiting\',\'partially_ready\',\'ready\',\'dispatched\',\'completed\',\'cancelled\'))')
    // v12 keeps its slot: no other migration may claim it, v9–v11 keep their merged names, SYS-16 takes v13 and PUR-08 takes v14.
    expect(MIGRATIONS.filter((migration) => migration.version === 12)).toHaveLength(1)
    expect(MIGRATIONS.at(-1)?.version).toBe(23)
    expect(MIGRATIONS.find((migration) => migration.version === 17)?.name).toBe('expiry_followup_tasks')
    expect(MIGRATIONS.find((migration) => migration.version === 18)?.name).toBe('pos11_offers_and_quotations')
    expect(MIGRATIONS.find((migration) => migration.version === 13)?.name).toBe('external_service_outbox_contracts')
    expect(MIGRATIONS.find((migration) => migration.version === 14)?.name).toBe('desktop_extraction_jobs')
    expect(MIGRATIONS.find((migration) => migration.version === 15)?.name).toBe('on03_erp_migration')
    expect(MIGRATIONS.find((migration) => migration.version === 16)?.name).toBe('composition_reference_and_rx_substitution')
    expect(MIGRATIONS).toHaveLength(23)
    expect(MIGRATIONS.find((migration) => migration.version === 9)?.name).toBe('cold_storage_temperature_logs_and_excursions')
    expect(MIGRATIONS.find((migration) => migration.version === 10)?.name).toBe('offline_update_jobs')
    expect(MIGRATIONS.find((migration) => migration.version === 11)?.name).toBe('accounting_journals_and_trial_balance')
    // CRM-04 renumbered from its branch-local v9 placeholder onto v12 without editing v5–v11.
    expect(v12?.sql).not.toContain('cold_storage_locations')
    expect(v12?.sql).not.toContain('CREATE TABLE update_jobs')
    expect(v12?.sql).not.toContain('CREATE TABLE journal_entries')
  })

  it('keeps the SYS-14 backup migration at v6 after the ON-02 onboarding migration v5', () => {
    // Regression for the merge-time version collision: both branches once had
    // a v5. The backup migration keeps its name and now occupies the next slot.
    expect(MIGRATIONS.find((migration) => migration.version === 5)?.name).toBe('onboarding_import_staging')
    const backup = MIGRATIONS.find((migration) => migration.name === 'backup_settings_and_run_diagnostics')
    expect(backup?.version).toBe(6)
    expect(backup?.sql).toContain('CREATE TABLE backup_settings')
    expect(backup?.sql).toContain('ALTER TABLE backups ADD COLUMN archive_path TEXT')
    // INV-08 cold storage took v9 (merged first, PR #122); SYS-15 offline update state is v10 and does not edit v1–v9.
    expect(MIGRATIONS.find((migration) => migration.version === 9)?.name).toBe('cold_storage_temperature_logs_and_excursions')
    expect(MIGRATIONS.find((migration) => migration.version === 10)?.name).toBe('offline_update_jobs')
    expect(MIGRATIONS.find((migration) => migration.version === 10)?.sql).toContain('CREATE TABLE update_jobs')
    // FIN-06 accounting kept v11; CRM-04 (renumbered from its branch-local v9 placeholder) takes v12.
    expect(MIGRATIONS.find((migration) => migration.version === 11)?.name).toBe('accounting_journals_and_trial_balance')
    expect(MIGRATIONS.find((migration) => migration.version === 12)?.name).toBe('staff_orders_pickup_delivery')
    expect(MIGRATIONS.find((migration) => migration.version === 12)?.sql).toContain('CREATE TABLE staff_orders')
    // SYS-16 outbox rebuild renumbered from its branch-local v9 placeholder to v13 after #126 took v12.
    expect(MIGRATIONS.find((migration) => migration.version === 13)?.name).toBe('external_service_outbox_contracts')
    expect(MIGRATIONS.find((migration) => migration.version === 13)?.sql).toContain('CREATE TABLE outbox_attempts')
    // PUR-08 desktop extraction joins after the merged chain as v14 (renumbered from its branch-local v9 placeholder).
    expect(MIGRATIONS.find((migration) => migration.version === 14)?.name).toBe('desktop_extraction_jobs')
    expect(MIGRATIONS.find((migration) => migration.version === 14)?.sql).toContain('CREATE TABLE desktop_extract_jobs')
    // ON-03 legacy ERP migration takes the final v15 slot (renumbered from its branch-local v9 placeholder); no v9–v14 slot is edited.
    expect(MIGRATIONS.find((migration) => migration.version === 15)?.name).toBe('on03_erp_migration')
    expect(MIGRATIONS.find((migration) => migration.version === 15)?.sql).toContain('CREATE TABLE migration_runs')
    expect(MIGRATIONS.find((migration) => migration.version === 15)?.sql).toContain('CREATE TRIGGER migration_runs_approved_no_update')
    expect(MIGRATIONS.find((migration) => migration.version === 15)?.sql).toContain('CREATE TRIGGER migration_runs_approved_no_delete')
    // MD-06 composition reference/Rx substitution takes the next branch-local slot v16 (no v9–v15 slot edited).
    expect(MIGRATIONS.find((migration) => migration.version === 16)?.name).toBe('composition_reference_and_rx_substitution')
    expect(MIGRATIONS.find((migration) => migration.version === 16)?.sql).toContain('CREATE TABLE rx_substitutions')
    expect(MIGRATIONS.find((migration) => migration.version === 16)?.sql).toContain('ALTER TABLE sale_lines ADD COLUMN substitution_id')
    expect(MIGRATIONS.find((migration) => migration.version === 16)?.sql).toContain('CREATE TRIGGER rx_substitutions_terminal_no_update')
    // EXP-05 expiry follow-up tasks take the next slot v17 after MD-06 v16.
    expect(MIGRATIONS.find((migration) => migration.version === 17)?.name).toBe('expiry_followup_tasks')
    expect(MIGRATIONS.find((migration) => migration.version === 17)?.sql).toContain('CREATE TABLE expiry_followup_tasks')
    expect(MIGRATIONS.find((migration) => migration.version === 17)?.sql).toContain('CREATE TRIGGER expiry_followup_tasks_no_delete')
    // POS-11 takes the final slot v18 after EXP-05 v17 (wave order: MD-06 v16 → EXP-05 v17 → POS-11 v18); no v5–v17 slot is edited.
    expect(MIGRATIONS.find((migration) => migration.version === 18)?.name).toBe('pos11_offers_and_quotations')
    expect(MIGRATIONS.find((migration) => migration.version === 18)?.sql).toContain('CREATE TABLE discount_offers')
    expect(MIGRATIONS.find((migration) => migration.version === 18)?.sql).toContain('CREATE TABLE quotations')
    expect(MIGRATIONS.find((migration) => migration.version === 18)?.sql).toContain('CREATE TABLE sale_offers')
    expect(MIGRATIONS.find((migration) => migration.version === 18)?.sql).toContain('CREATE TRIGGER sale_offers_no_update')
    expect(MIGRATIONS.find((migration) => migration.version === 18)?.sql).toContain('ALTER TABLE customers ADD COLUMN customer_category TEXT')
    // MD-05 catalogue provenance/versioning takes the next branch-local slot v19 after POS-11 v18 (no v9–v18 slot edited).
    expect(MIGRATIONS.find((migration) => migration.version === 19)?.name).toBe('catalogue_provenance_and_versions')
    expect(MIGRATIONS.find((migration) => migration.version === 19)?.sql).toContain('CREATE TABLE catalogue_product_versions')
    expect(MIGRATIONS.find((migration) => migration.version === 19)?.sql).toContain('CREATE TABLE catalogue_review_items')
    expect(MIGRATIONS.find((migration) => migration.version === 19)?.sql).toContain('CREATE TRIGGER catalogue_product_versions_no_update')
    // SYS-07 mobile owner reports takes the next free v20 slot after MD-05 v19; v1–v19 untouched.
    expect(MIGRATIONS.find((migration) => migration.version === 20)?.name).toBe('mobile_owner_reports_access')
    expect(MIGRATIONS.find((migration) => migration.version === 20)?.sql).toContain('CREATE TABLE mobile_pairing_challenges')
    expect(MIGRATIONS.find((migration) => migration.version === 20)?.sql).toContain('CREATE TABLE mobile_access_tokens')
    // STK-01 wholesale pricing/schemes/settings take final v21 after MD-05 v19 + SYS-07 v20.
    expect(MIGRATIONS.find((migration) => migration.version === 21)?.name).toBe('stk01_wholesale_pricing_and_trade_schemes')
    expect(MIGRATIONS.find((migration) => migration.version === 21)?.sql).toContain('CREATE TABLE wholesale_price_rules')
    expect(MIGRATIONS.find((migration) => migration.version === 21)?.sql).toContain('CREATE TABLE wholesale_trade_schemes')
    expect(MIGRATIONS.find((migration) => migration.version === 21)?.sql).toContain('CREATE TRIGGER wholesale_price_rules_no_delete')
    // SYS-12 print templates/attempts take the final slot v22 after MD-05 v19, SYS-07 v20 and STK-01 v21.
    expect(MIGRATIONS.find((migration) => migration.version === 22)?.name).toBe('print_templates_and_attempts')
    expect(MIGRATIONS.find((migration) => migration.version === 22)?.sql).toContain('CREATE TABLE print_templates')
    expect(MIGRATIONS.find((migration) => migration.version === 22)?.sql).toContain('CREATE TABLE print_attempts')
    expect(MIGRATIONS.find((migration) => migration.version === 22)?.sql).toContain('CREATE UNIQUE INDEX idx_print_templates_default')
    expect(MIGRATIONS.find((migration) => migration.version === 22)?.sql).toContain('request_fingerprint TEXT NOT NULL')
    for (const trigger of ['print_attempts_no_delete', 'print_attempts_final_no_update', 'print_attempts_identity_no_update']) {
      expect(MIGRATIONS.find((migration) => migration.version === 22)?.sql).toContain(`CREATE TRIGGER ${trigger}`)
    }
    expect(MIGRATIONS).toHaveLength(23)
  })

  it('upgrades a v12 database to v13 in place, carrying legacy outbox rows (pending→queued, sent→confirmed, failed/cancelled and unknown legacy kinds preserved)', () => {
    const { db } = freshDb()
    db.exec(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`)
    const originalAppliedAt = '2026-12-22T00:00:00.000Z'
    // Simulate a database created by the v12 app: apply only v1–v12 and stamp them.
    for (const migration of MIGRATIONS.slice(0, 12)) {
      db.exec(migration.sql)
      db.prepare('INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)').run(migration.version, migration.name, originalAppliedAt)
    }
    expect(db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: 12 })
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'outbox_attempts'").get()).toBeUndefined()
    // The outbox references the store (foreign keys are on for this connection in freshDb).
    db.prepare(
      "INSERT INTO stores(id, code, name, fiscal_year_start, fiscal_year_end, business_date, created_at, updated_at) VALUES ('upg-store', 'UPG', 'Upgrade Store', '2026-04-01', '2027-03-31', '2026-12-22', ?, ?)",
    ).run(originalAppliedAt, originalAppliedAt)
    // Pre-v13 outbox: baseline kind had no CHECK (any string), states pending/sent/failed/cancelled only.
    const insertLegacy = db.prepare(
      `INSERT INTO outbox(id, store_id, kind, idempotency_key, payload_json, status, attempts, next_attempt_at, last_error, external_ref, created_at, updated_at)
       VALUES (?, 'upg-store', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    insertLegacy.run('leg-pending', 'digital_payment_verification', 'k-pending', '{"tenderId":"t-1","amountPaise":5000}', 'pending', 2, '2026-12-22T09:00:00.000Z', 'timeout waiting for bank', null, '2026-12-22T08:55:00.000Z', '2026-12-22T08:58:00.000Z')
    insertLegacy.run('leg-sent', 'supplier_order', 'k-sent', '{"orderId":"po-1"}', 'sent', 1, null, null, 'DIST-OLD-7', '2026-12-22T08:50:00.000Z', '2026-12-22T08:51:00.000Z')
    insertLegacy.run('leg-failed', 'outbound_message', 'k-failed', '{"channel":"sms","to":"9000000101","body":"old"}', 'failed', 3, null, 'provider down', null, '2026-12-22T08:40:00.000Z', '2026-12-22T08:42:00.000Z')
    insertLegacy.run('leg-cancelled', 'network_integration', 'k-cancelled', '{"integration":"old-sync"}', 'cancelled', 0, null, 'cancelled by owner', null, '2026-12-22T08:30:00.000Z', '2026-12-22T08:31:00.000Z')
    // Baseline kind had no CHECK, so an unknown legacy kind must not make the upgrade fail or vanish.
    insertLegacy.run('leg-unknown', 'legacy_sync_export', 'k-unknown', '{"export":"old"}', 'pending', 1, null, null, 'OLD-X', '2026-12-22T08:20:00.000Z', '2026-12-22T08:21:00.000Z')

    const latest = runMigrations(db)
    expect(latest).toBe(MIGRATIONS.length)
    expect(latest).toBe(23)
    const rows = db.prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version').all() as Array<{ version: number; name: string; applied_at: string }>
    expect(rows.map((r) => [r.version, r.name])).toEqual([
      [1, 'initial_schema'],
      [2, 'ledger_non_negative_and_single_open_shift'],
      [3, 'closed_shift_and_open_shift_guards'],
      [4, 'print_events_append_only'],
      [5, 'onboarding_import_staging'],
      [6, 'backup_settings_and_run_diagnostics'],
      [7, 'reservation_lifecycle_links'],
      [8, 'shift_variance_acknowledgement_and_corrections'],
      [9, 'cold_storage_temperature_logs_and_excursions'],
      [10, 'offline_update_jobs'],
      [11, 'accounting_journals_and_trial_balance'],
      [12, 'staff_orders_pickup_delivery'],
      [13, 'external_service_outbox_contracts'],
      [14, 'desktop_extraction_jobs'],
      [15, 'on03_erp_migration'],
      [16, 'composition_reference_and_rx_substitution'],
      [17, 'expiry_followup_tasks'],
      [18, 'pos11_offers_and_quotations'],
      [19, 'catalogue_provenance_and_versions'],
      [20, 'mobile_owner_reports_access'],
      [21, 'stk01_wholesale_pricing_and_trade_schemes'],
      [22, 'print_templates_and_attempts'],
      [23, 'stk02_sale_orders_and_delivery_challans'],
    ])
    for (const row of rows.slice(0, 12)) expect(row.applied_at).toBe(originalAppliedAt)
    expect(Number.isNaN(Date.parse(rows[12].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(rows[13].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(rows[14].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(rows[14].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(rows[15].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(rows[16].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(rows[17].applied_at))).toBe(false)
    expect(rows[18]).toMatchObject({ version: 19, name: 'catalogue_provenance_and_versions' })
    expect(rows[19]).toMatchObject({ version: 20, name: 'mobile_owner_reports_access' })
    expect(rows[20]).toMatchObject({ version: 21, name: 'stk01_wholesale_pricing_and_trade_schemes' })
    expect(rows[21]).toMatchObject({ version: 22, name: 'print_templates_and_attempts' })
    expect(rows[22]).toMatchObject({ version: 23, name: 'stk02_sale_orders_and_delivery_challans' })
    expect(Number.isNaN(Date.parse(rows[19].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(rows[20].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(rows[18].applied_at))).toBe(false)

    type LegacyOutbox = { id: string; kind: string; idempotency_key: string; payload_json: string; status: string; attempts: number; max_attempts: number; next_attempt_at: string | null; last_error: string | null; external_ref: string | null; provider: string | null; provider_status: string | null; source_type: string | null; source_id: string | null; source_created_at: string | null; created_at: string; updated_at: string }
    const carried = new Map((db.prepare('SELECT * FROM outbox').all() as LegacyOutbox[]).map((r) => [r.id, r]))
    expect(carried.size).toBe(5) // no silent loss, including the unknown kind

    // pending → queued, retry fields and payload/external state carried; the queued row keeps its due time.
    expect(carried.get('leg-pending')).toMatchObject({ kind: 'digital_payment_verification', idempotency_key: 'k-pending', status: 'queued', attempts: 2, max_attempts: 3, next_attempt_at: '2026-12-22T09:00:00.000Z', last_error: 'timeout waiting for bank', external_ref: null, provider: 'legacy', created_at: '2026-12-22T08:55:00.000Z', updated_at: '2026-12-22T08:58:00.000Z', source_created_at: '2026-12-22T08:55:00.000Z' })
    expect(JSON.parse(carried.get('leg-pending')!.payload_json)).toEqual({ tenderId: 't-1', amountPaise: 5000 })
    // sent → confirmed with the external reference and attempt count kept as evidence.
    expect(carried.get('leg-sent')).toMatchObject({ kind: 'supplier_order', idempotency_key: 'k-sent', status: 'confirmed', attempts: 1, external_ref: 'DIST-OLD-7', last_error: null, provider: 'legacy' })
    expect(JSON.parse(carried.get('leg-sent')!.payload_json)).toEqual({ orderId: 'po-1' })
    // failed and cancelled are terminal states and survive verbatim.
    expect(carried.get('leg-failed')).toMatchObject({ kind: 'outbound_message', status: 'failed', attempts: 3, last_error: 'provider down' })
    expect(carried.get('leg-cancelled')).toMatchObject({ kind: 'network_integration', status: 'cancelled', attempts: 0, last_error: 'cancelled by owner' })
    // Unknown legacy kind is preserved verbatim (not mapped, not dropped) and never auto-dispatched by the app.
    expect(carried.get('leg-unknown')).toMatchObject({ kind: 'legacy_sync_export', idempotency_key: 'k-unknown', status: 'queued', attempts: 1, external_ref: 'OLD-X', provider: 'legacy' })
    expect(JSON.parse(carried.get('leg-unknown')!.payload_json)).toEqual({ export: 'old' })
    // No attempt history is fabricated by the migration.
    expect(db.prepare('SELECT COUNT(*) AS c FROM outbox_attempts').get()).toMatchObject({ c: 0 })
    // The new table/trigger, unique idempotency identity and the v1–v12 tables all remain in place.
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'outbox_attempts'").get()).toBeTruthy()
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'outbox_attempts_no_delete'").get()).toBeTruthy()
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'staff_order_events_no_update'").get()).toBeTruthy()
    expect(db.prepare("SELECT COUNT(*) AS c FROM staff_orders").get()).toMatchObject({ c: 0 })
    expect(() => insertLegacy.run('dup-idem', 'outbound_message', 'k-sent', '{}', 'pending', 0, null, null, null, '2026-12-22T09:00:00.000Z', '2026-12-22T09:00:00.000Z')).toThrow()
    // PUR-08 v14 adds its own additive table on top; outbox rows/attempts were untouched.
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'desktop_extract_jobs'").get()).toBeTruthy()
    expect(db.prepare('SELECT COUNT(*) AS c FROM desktop_extract_jobs').get()).toMatchObject({ c: 0 })
    // ON-03 v15 adds migration_runs + approved-fingerprint index + approved-row immutability triggers on top; outbox rows/attempts were untouched.
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'migration_runs'").get()).toBeTruthy()
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'uq_migration_runs_approved_fingerprint'").get()).toBeTruthy()
    for (const trigger of ['migration_runs_approved_no_update', 'migration_runs_approved_no_delete']) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(trigger), trigger).toBeTruthy()
    }
    expect(db.prepare('SELECT COUNT(*) AS c FROM migration_runs').get()).toMatchObject({ c: 0 })
    // v16 (MD-06) adds rx_substitutions, sale-line substitution references and immutability triggers on top; earlier rows untouched.
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'rx_substitutions'").get()).toBeTruthy()
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'uq_rx_substitutions_active'").get()).toBeTruthy()
    for (const index of ['idx_rx_substitutions_store_status', 'idx_rx_substitutions_prescription', 'idx_rx_substitutions_line', 'idx_rx_substitutions_replacement', 'idx_sale_lines_substitution']) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?").get(index), index).toBeTruthy()
    }
    for (const trigger of ['rx_substitutions_terminal_no_update', 'rx_substitutions_identity_no_update', 'rx_substitutions_no_delete']) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(trigger), trigger).toBeTruthy()
    }
    const saleLineColsV16 = (db.prepare('PRAGMA table_info(sale_lines)').all() as Array<{ name: string }>).map((c) => c.name)
    expect(saleLineColsV16).toEqual(expect.arrayContaining(['substitution_id', 'substituted_for_product_id']))
    expect(db.prepare('SELECT COUNT(*) AS c FROM rx_substitutions').get()).toMatchObject({ c: 0 })
    // v17 (EXP-05) adds expiry_followup_tasks + indexes and a no-delete history trigger; earlier rows untouched.
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'expiry_followup_tasks'").get()).toBeTruthy()
    for (const index of ['idx_expiry_followups_store_status', 'idx_expiry_followups_lot', 'idx_expiry_followups_return']) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?").get(index), index).toBeTruthy()
    }
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'expiry_followup_tasks_no_delete'").get()).toBeTruthy()
    // Running again is a no-op.
    expect(runMigrations(db)).toBe(MIGRATIONS.length)
    expect((db.prepare('SELECT COUNT(*) AS c FROM schema_migrations').get() as { c: number }).c).toBe(MIGRATIONS.length)
  })

  it('upgrades an existing v14 database through v15 to latest v21 (ON-03 migration_runs + MD-06 composition substitution evidence + EXP-05 expiry follow-up tasks + POS-11 offers & quotations + MD-05 catalogue provenance + SYS-07 mobile reports access), preserving v1–v14 rows and timestamps', () => {
    const { db } = freshDb()
    db.exec(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`)
    const originalAppliedAt = '2026-12-22T00:00:00.000Z'
    for (const migration of MIGRATIONS.slice(0, 14)) {
      db.exec(migration.sql)
      db.prepare('INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)').run(migration.version, migration.name, originalAppliedAt)
    }
    expect(db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: 14 })
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'migration_runs'").get()).toBeUndefined()
    // Existing v14 data (store + customer + import batch) must survive the additive v15 migration untouched.
    db.prepare("INSERT INTO stores(id, code, name, fiscal_year_start, fiscal_year_end, business_date, created_at, updated_at) VALUES ('upg-v14-store', 'V14', 'V14 Store', '2026-04-01', '2027-03-31', '2026-12-22', ?, ?)").run(originalAppliedAt, originalAppliedAt)
    db.prepare("INSERT INTO customers(id, store_id, name, phone, created_at, updated_at) VALUES ('upg-v14-cust', 'upg-v14-store', 'V14 Customer', '9000000998', ?, ?)").run(originalAppliedAt, originalAppliedAt)
    db.prepare("INSERT INTO import_batches(id, store_id, status, content_hash, files_json, mapping_json, row_count, created_by, created_at, updated_at) VALUES ('upg-v14-batch', 'upg-v14-store', 'staged', 'v14-upgrade-hash', '[]', '{}', 0, 'upg-test', ?, ?)").run(originalAppliedAt, originalAppliedAt)

    const latest = runMigrations(db)
    expect(latest).toBe(23)
    expect(latest).toBe(MIGRATIONS.length)
    const afterRows = db.prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version').all() as Array<{ version: number; name: string; applied_at: string }>
    expect(afterRows).toHaveLength(23)
    // v1–v14 rows and timestamps are not rewritten; only v15 is newly stamped.
    for (const row of afterRows.slice(0, 14)) {
      expect(row).toMatchObject({ name: MIGRATIONS[row.version - 1].name, applied_at: originalAppliedAt })
    }
    expect(afterRows[14]).toMatchObject({ version: 15, name: 'on03_erp_migration' })
    expect(afterRows[15]).toMatchObject({ version: 16, name: 'composition_reference_and_rx_substitution' })
    expect(afterRows[16]).toMatchObject({ version: 17, name: 'expiry_followup_tasks' })
    expect(afterRows[17]).toMatchObject({ version: 18, name: 'pos11_offers_and_quotations' })
    expect(Number.isNaN(Date.parse(afterRows[16].applied_at))).toBe(false)
    expect(afterRows[18]).toMatchObject({ version: 19, name: 'catalogue_provenance_and_versions' })
    expect(Number.isNaN(Date.parse(afterRows[18].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(afterRows[14].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(afterRows[15].applied_at))).toBe(false)
    // Existing v14 rows are preserved.
    expect(db.prepare("SELECT COUNT(*) AS c FROM customers WHERE id = 'upg-v14-cust'").get()).toMatchObject({ c: 1 })
    expect(db.prepare("SELECT COUNT(*) AS c FROM import_batches WHERE id = 'upg-v14-batch'").get()).toMatchObject({ c: 1 })
    // v15 objects: migration_runs, approved-fingerprint partial unique index and both immutability triggers.
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'migration_runs'").get()).toBeTruthy()
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'uq_migration_runs_approved_fingerprint'").get()).toBeTruthy()
    for (const trigger of ['migration_runs_approved_no_update', 'migration_runs_approved_no_delete']) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(trigger), trigger).toBeTruthy()
    }
    // The triggers are live after the upgrade: staged rows stay editable, approved rows reject UPDATE/DELETE.
    db.prepare(
      `INSERT INTO migration_runs(id, store_id, import_batch_id, status, preset_id, preset_name, source_label, as_of_date, source_fingerprint, files_json, expected_json, notes, created_by, created_at, updated_at)
       VALUES ('upg-v15-run', 'upg-v14-store', 'upg-v14-batch', 'staged', NULL, 'Custom field mapping', NULL, '2026-12-22', 'upg-v14-fp', '[]', '{}', NULL, 'upg-test', ?, ?)`,
    ).run(originalAppliedAt, originalAppliedAt)
    expect(() => db.prepare("UPDATE migration_runs SET expected_json = '{\"openingStockValuePaise\":1}' WHERE id = 'upg-v15-run'").run()).not.toThrow()
    expect(() => db.prepare("UPDATE migration_runs SET status = 'approved', report_json = '{}' WHERE id = 'upg-v15-run'").run()).not.toThrow()
    expect(() => db.prepare("UPDATE migration_runs SET report_json = '{\"tampered\":true}' WHERE id = 'upg-v15-run'").run()).toThrowError(/MIGRATION_RUN_IMMUTABLE/)
    expect(() => db.prepare("UPDATE migration_runs SET status = 'staged' WHERE id = 'upg-v15-run'").run()).toThrowError(/MIGRATION_RUN_IMMUTABLE/)
    expect(() => db.prepare("DELETE FROM migration_runs WHERE id = 'upg-v15-run'").run()).toThrowError(/MIGRATION_RUN_IMMUTABLE/)
    expect(db.prepare("SELECT status, report_json FROM migration_runs WHERE id = 'upg-v15-run'").get()).toMatchObject({ status: 'approved', report_json: '{}' })
    // v16 objects: rx_substitutions + indexes + immutability triggers + sale-line reference columns.
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'rx_substitutions'").get()).toBeTruthy()
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'uq_rx_substitutions_active'").get()).toBeTruthy()
    for (const trigger of ['rx_substitutions_terminal_no_update', 'rx_substitutions_identity_no_update', 'rx_substitutions_no_delete']) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(trigger), trigger).toBeTruthy()
    }
    const saleLineColsV16 = (db.prepare('PRAGMA table_info(sale_lines)').all() as Array<{ name: string }>).map((c) => c.name)
    expect(saleLineColsV16).toEqual(expect.arrayContaining(['substitution_id', 'substituted_for_product_id']))
    expect(db.prepare('SELECT COUNT(*) AS c FROM rx_substitutions').get()).toMatchObject({ c: 0 })
    // v17 (EXP-05) adds expiry_followup_tasks + indexes and a no-delete history trigger; earlier rows untouched.
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'expiry_followup_tasks'").get()).toBeTruthy()
    for (const index of ['idx_expiry_followups_store_status', 'idx_expiry_followups_lot', 'idx_expiry_followups_return']) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?").get(index), index).toBeTruthy()
    }
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'expiry_followup_tasks_no_delete'").get()).toBeTruthy()
    // v18 (POS-11) adds offers, quotations, sale-offer snapshots, the customer category and sale link columns; earlier rows untouched.
    for (const table of ['discount_offers', 'quotations', 'quotation_lines', 'sale_offers']) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table), table).toBeTruthy()
    }
    for (const trigger of ['discount_offers_no_delete', 'sale_offers_no_update', 'sale_offers_no_delete', 'quotation_lines_no_delete', 'quotations_no_delete']) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(trigger), trigger).toBeTruthy()
    }
    // MD-05 v19 adds catalogue provenance/version batches, append-only product version snapshots and the review queue on top.
    for (const table of ['catalogue_import_batches', 'catalogue_field_provenance', 'catalogue_product_versions', 'catalogue_review_items']) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table), table).toBeTruthy()
    }
    for (const trigger of ['catalogue_product_versions_no_update', 'catalogue_product_versions_no_delete', 'catalogue_review_items_decided_no_update', 'catalogue_review_items_no_delete']) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(trigger), trigger).toBeTruthy()
    }
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'uq_catalogue_batches_package_version'").get()).toBeTruthy()
    expect(db.prepare('SELECT COUNT(*) AS c FROM catalogue_product_versions').get()).toMatchObject({ c: 0 })
    const saleLineColsV18 = (db.prepare('PRAGMA table_info(sale_lines)').all() as Array<{ name: string }>).map((c) => c.name)
    expect(saleLineColsV18).toEqual(expect.arrayContaining(['offer_discount_paise', 'substitution_id', 'substituted_for_product_id']))
    expect((db.prepare('PRAGMA table_info(customers)').all() as Array<{ name: string }>).map((c) => c.name)).toContain('customer_category')
    expect((db.prepare('PRAGMA table_info(sales)').all() as Array<{ name: string }>).map((c) => c.name)).toContain('quotation_id')
    expect((db.prepare('PRAGMA integrity_check').get() as Record<string, unknown>) ?? {}).toMatchObject({ integrity_check: 'ok' })
    // Running again is a no-op; v15–v19 timestamps are stable.
    expect(runMigrations(db)).toBe(MIGRATIONS.length)
    expect(db.prepare('SELECT applied_at FROM schema_migrations WHERE version = 15').get()).toMatchObject({ applied_at: afterRows[14].applied_at })
    expect(db.prepare('SELECT applied_at FROM schema_migrations WHERE version = 16').get()).toMatchObject({ applied_at: afterRows[15].applied_at })
    expect(db.prepare('SELECT applied_at FROM schema_migrations WHERE version = 17').get()).toMatchObject({ applied_at: afterRows[16].applied_at })
    expect(db.prepare('SELECT applied_at FROM schema_migrations WHERE version = 18').get()).toMatchObject({ applied_at: afterRows[17].applied_at })
    expect(db.prepare('SELECT applied_at FROM schema_migrations WHERE version = 19').get()).toMatchObject({ applied_at: afterRows[18].applied_at })
  })

  it('upgrades an existing v15 database to latest v21 in place (MD-06 rx_substitutions + sale-line references + evidence triggers + EXP-05 expiry follow-up tasks + POS-11 offers & quotations + MD-05 catalogue provenance + SYS-07 mobile reports access), preserving v1–v15 rows and timestamps', () => {
    const { db } = freshDb()
    db.exec(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`)
    const originalAppliedAt = '2026-12-22T00:00:00.000Z'
    for (const migration of MIGRATIONS.slice(0, 15)) {
      db.exec(migration.sql)
      db.prepare('INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)').run(migration.version, migration.name, originalAppliedAt)
    }
    expect(db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: 15 })
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'rx_substitutions'").get()).toBeUndefined()
    const saleColsBefore = (db.prepare('PRAGMA table_info(sale_lines)').all() as Array<{ name: string }>).map((c) => c.name)
    expect(saleColsBefore).not.toContain('substitution_id')
    // Existing v15 data must survive the additive v16 migration untouched.
    db.prepare("INSERT INTO stores(id, code, name, fiscal_year_start, fiscal_year_end, business_date, created_at, updated_at) VALUES ('upg-v15-store', 'V15', 'V15 Store', '2026-04-01', '2027-03-31', '2026-12-22', ?, ?)").run(originalAppliedAt, originalAppliedAt)
    db.prepare("INSERT INTO products(id, store_id, sku_code, name, pack_size_base, pack_label, base_unit_label, created_at, updated_at) VALUES ('upg-v15-prod', 'upg-v15-store', 'UPG-V15', 'V15 Product', 10, 'Strip of 10 tablets', 'tablet', ?, ?)").run(originalAppliedAt, originalAppliedAt)
    db.prepare("INSERT INTO prescriptions(id, store_id, patient_name, prescriber_name, rx_date, reference, created_by, created_at, updated_at) VALUES ('upg-v15-rx', 'upg-v15-store', 'V15 Patient', 'Dr V15', '2026-12-20', 'RX-V15', 'upg-test', ?, ?)").run(originalAppliedAt, originalAppliedAt)
    db.prepare("INSERT INTO prescription_lines(id, prescription_id, product_id, authorized_qty_base, created_at) VALUES ('upg-v15-line', 'upg-v15-rx', 'upg-v15-prod', 10, ?)").run(originalAppliedAt)

    const latest = runMigrations(db)
    expect(latest).toBe(23)
    expect(latest).toBe(MIGRATIONS.length)
    const afterRows = db.prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version').all() as Array<{ version: number; name: string; applied_at: string }>
    expect(afterRows).toHaveLength(23)
    for (const row of afterRows.slice(0, 15)) expect(row).toMatchObject({ name: MIGRATIONS[row.version - 1].name, applied_at: originalAppliedAt })
    expect(afterRows[15]).toMatchObject({ version: 16, name: 'composition_reference_and_rx_substitution' })
    expect(afterRows[16]).toMatchObject({ version: 17, name: 'expiry_followup_tasks' })
    expect(afterRows[17]).toMatchObject({ version: 18, name: 'pos11_offers_and_quotations' })
    expect(Number.isNaN(Date.parse(afterRows[16].applied_at))).toBe(false)
    expect(afterRows[18]).toMatchObject({ version: 19, name: 'catalogue_provenance_and_versions' })
    expect(Number.isNaN(Date.parse(afterRows[18].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(afterRows[15].applied_at))).toBe(false)
    // Existing v15 rows are preserved.
    expect(db.prepare("SELECT COUNT(*) AS c FROM prescriptions WHERE id = 'upg-v15-rx'").get()).toMatchObject({ c: 1 })
    expect(db.prepare("SELECT COUNT(*) AS c FROM prescription_lines WHERE id = 'upg-v15-line'").get()).toMatchObject({ c: 1 })
    // v16 objects: table, active-substitution unique index, indexes, immutability triggers and sale-line reference columns.
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'rx_substitutions'").get()).toBeTruthy()
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'uq_rx_substitutions_active'").get()).toBeTruthy()
    for (const index of ['idx_rx_substitutions_store_status', 'idx_rx_substitutions_prescription', 'idx_rx_substitutions_line', 'idx_rx_substitutions_replacement', 'idx_sale_lines_substitution']) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?").get(index), index).toBeTruthy()
    }
    for (const trigger of ['rx_substitutions_terminal_no_update', 'rx_substitutions_identity_no_update', 'rx_substitutions_no_delete']) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(trigger), trigger).toBeTruthy()
    }
    const saleColsAfter = (db.prepare('PRAGMA table_info(sale_lines)').all() as Array<{ name: string }>).map((c) => c.name)
    expect(saleColsAfter).toEqual(expect.arrayContaining(['substitution_id', 'substituted_for_product_id']))
    // Live workflow: a requested row can move to prescriber_approved then verified; terminal rows reject UPDATE/DELETE; identity fields are immutable.
    const insertSql = `INSERT INTO rx_substitutions(id, store_id, prescription_id, prescription_line_id, original_product_id, replacement_product_id, status, match_key, match_basis_json, original_product_snapshot_json, replacement_product_snapshot_json, requested_by, requested_at, created_at, updated_at)
      VALUES ('upg-v16-sub', 'upg-v15-store', 'upg-v15-rx', 'upg-v15-line', 'upg-v15-prod', 'upg-v15-prod', 'requested', 'k', '[]', '{}', '{}', 'upg-test', ?, ?, ?)`
    db.prepare(insertSql).run(originalAppliedAt, originalAppliedAt, originalAppliedAt)
    expect(() => db.prepare("UPDATE rx_substitutions SET reason = 'first reason' WHERE id = 'upg-v16-sub'").run()).not.toThrow()
    expect(() => db.prepare("UPDATE rx_substitutions SET replacement_product_id = 'tampered' WHERE id = 'upg-v16-sub'").run()).toThrowError(/RX_SUBSTITUTION_IDENTITY_IMMUTABLE/)
    expect(() => db.prepare("UPDATE rx_substitutions SET status = 'prescriber_approved', prescriber_approval_method = 'phone', prescriber_approval_reference = 'CALL-1', prescriber_approval_at = ?, prescriber_approval_recorded_by = 'upg-test', prescriber_approval_recorded_at = ? WHERE id = 'upg-v16-sub'").run(originalAppliedAt, originalAppliedAt)).not.toThrow()
    expect(() => db.prepare("UPDATE rx_substitutions SET status = 'verified', verified_by = 'upg-test', verified_at = ? WHERE id = 'upg-v16-sub'").run(originalAppliedAt)).not.toThrow()
    expect(() => db.prepare("UPDATE rx_substitutions SET verification_note = 'tamper' WHERE id = 'upg-v16-sub'").run()).toThrowError(/RX_SUBSTITUTION_IMMUTABLE/)
    expect(() => db.prepare("DELETE FROM rx_substitutions WHERE id = 'upg-v16-sub'").run()).toThrowError(/RX_SUBSTITUTION_IMMUTABLE/)
    // v17 objects exist alongside the untouched v16 MD-06 objects.
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'expiry_followup_tasks'").get()).toBeTruthy()
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'expiry_followup_tasks_no_delete'").get()).toBeTruthy()
    // v18 (POS-11) objects exist alongside the untouched v16 MD-06 and v17 EXP-05 objects; earlier rows untouched.
    for (const table of ['discount_offers', 'quotations', 'quotation_lines', 'sale_offers']) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table), table).toBeTruthy()
    }
    for (const trigger of ['discount_offers_no_delete', 'sale_offers_no_update', 'sale_offers_no_delete', 'quotation_lines_no_delete', 'quotations_no_delete']) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(trigger), trigger).toBeTruthy()
    }
    // MD-05 v19 adds catalogue provenance/version batches, append-only product version snapshots and the review queue on top.
    for (const table of ['catalogue_import_batches', 'catalogue_field_provenance', 'catalogue_product_versions', 'catalogue_review_items']) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table), table).toBeTruthy()
    }
    for (const trigger of ['catalogue_product_versions_no_update', 'catalogue_product_versions_no_delete', 'catalogue_review_items_decided_no_update', 'catalogue_review_items_no_delete']) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(trigger), trigger).toBeTruthy()
    }
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'uq_catalogue_batches_package_version'").get()).toBeTruthy()
    expect(db.prepare('SELECT COUNT(*) AS c FROM catalogue_product_versions').get()).toMatchObject({ c: 0 })
    const saleColsAfterV18 = (db.prepare('PRAGMA table_info(sale_lines)').all() as Array<{ name: string }>).map((c) => c.name)
    expect(saleColsAfterV18).toEqual(expect.arrayContaining(['offer_discount_paise', 'substitution_id', 'substituted_for_product_id']))
    expect((db.prepare('PRAGMA table_info(customers)').all() as Array<{ name: string }>).map((c) => c.name)).toContain('customer_category')
    expect((db.prepare('PRAGMA integrity_check').get() as Record<string, unknown>) ?? {}).toMatchObject({ integrity_check: 'ok' })
    // Running again is a no-op; v16–v19 timestamps are stable.
    expect(runMigrations(db)).toBe(MIGRATIONS.length)
    expect(db.prepare('SELECT applied_at FROM schema_migrations WHERE version = 16').get()).toMatchObject({ applied_at: afterRows[15].applied_at })
    expect(db.prepare('SELECT applied_at FROM schema_migrations WHERE version = 17').get()).toMatchObject({ applied_at: afterRows[16].applied_at })
    expect(db.prepare('SELECT applied_at FROM schema_migrations WHERE version = 18').get()).toMatchObject({ applied_at: afterRows[17].applied_at })
    expect(db.prepare('SELECT applied_at FROM schema_migrations WHERE version = 19').get()).toMatchObject({ applied_at: afterRows[18].applied_at })
  })

  it('upgrades a v16 database through v17 to latest v21 (EXP-05 expiry follow-up tasks + POS-11 offers & quotations + MD-05 catalogue provenance + SYS-07 mobile reports access), preserving v1–v16 rows and timestamps', () => {
    const { db } = freshDb()
    db.exec(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`)
    const originalAppliedAt = '2026-12-22T00:00:00.000Z'
    for (const migration of MIGRATIONS.slice(0, 16)) {
      db.exec(migration.sql)
      db.prepare('INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)').run(migration.version, migration.name, originalAppliedAt)
    }
    expect(db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: 16 })
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'expiry_followup_tasks'").get()).toBeUndefined()
    db.prepare("INSERT INTO stores(id, code, name, fiscal_year_start, fiscal_year_end, business_date, created_at, updated_at) VALUES ('upg-v16-store', 'V16', 'V16 Store', '2026-04-01', '2027-03-31', '2026-12-22', ?, ?)").run(originalAppliedAt, originalAppliedAt)
    db.prepare("INSERT INTO customers(id, store_id, name, phone, created_at, updated_at) VALUES ('upg-v16-cust', 'upg-v16-store', 'V16 Customer', '9000000997', ?, ?)").run(originalAppliedAt, originalAppliedAt)

    const latest = runMigrations(db)
    expect(latest).toBe(23)
    expect(latest).toBe(MIGRATIONS.length)
    const afterRows = db.prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version').all() as Array<{ version: number; name: string; applied_at: string }>
    expect(afterRows).toHaveLength(23)
    for (const row of afterRows.slice(0, 16)) expect(row).toMatchObject({ name: MIGRATIONS[row.version - 1].name, applied_at: originalAppliedAt })
    expect(afterRows[16]).toMatchObject({ version: 17, name: 'expiry_followup_tasks' })
    expect(afterRows[17]).toMatchObject({ version: 18, name: 'pos11_offers_and_quotations' })
    expect(Number.isNaN(Date.parse(afterRows[16].applied_at))).toBe(false)
    expect(afterRows[18]).toMatchObject({ version: 19, name: 'catalogue_provenance_and_versions' })
    expect(Number.isNaN(Date.parse(afterRows[18].applied_at))).toBe(false)
    // v16 MD-06 objects survive; v17 adds only the follow-up task table/indexes and the no-delete trigger.
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'rx_substitutions'").get()).toBeTruthy()
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'expiry_followup_tasks'").get()).toBeTruthy()
    for (const index of ['idx_expiry_followups_store_status', 'idx_expiry_followups_lot', 'idx_expiry_followups_return']) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?").get(index), index).toBeTruthy()
    }
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'expiry_followup_tasks_no_delete'").get()).toBeTruthy()
    expect(db.prepare("SELECT COUNT(*) AS c FROM customers WHERE id = 'upg-v16-cust'").get()).toMatchObject({ c: 1 })
    expect(db.prepare('SELECT COUNT(*) AS c FROM expiry_followup_tasks').get()).toMatchObject({ c: 0 })
    // Retained-history trigger is live (direct DELETE/behavior is covered in tests/integration/expiry-exposure.test.ts);
    // status transitions remain mutable workflow updates.
    expect(db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'expiry_followup_tasks_no_delete'").get()).toMatchObject({ sql: expect.stringContaining('BEFORE DELETE') })
    // v17→v18 adds the POS-11 offer/quotation objects and columns on top; earlier rows untouched.
    for (const table of ['discount_offers', 'quotations', 'quotation_lines', 'sale_offers']) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table), table).toBeTruthy()
    }
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'sale_offers_no_update'").get()).toBeTruthy()
    // MD-05 v19 adds catalogue provenance/version batches, append-only product version snapshots and the review queue on top.
    for (const table of ['catalogue_import_batches', 'catalogue_field_provenance', 'catalogue_product_versions', 'catalogue_review_items']) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table), table).toBeTruthy()
    }
    for (const trigger of ['catalogue_product_versions_no_update', 'catalogue_product_versions_no_delete', 'catalogue_review_items_decided_no_update', 'catalogue_review_items_no_delete']) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(trigger), trigger).toBeTruthy()
    }
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'uq_catalogue_batches_package_version'").get()).toBeTruthy()
    expect(db.prepare('SELECT COUNT(*) AS c FROM catalogue_product_versions').get()).toMatchObject({ c: 0 })
    expect((db.prepare('PRAGMA table_info(sales)').all() as Array<{ name: string }>).map((c) => c.name)).toContain('quotation_id')
    expect((db.prepare('PRAGMA integrity_check').get() as Record<string, unknown>) ?? {}).toMatchObject({ integrity_check: 'ok' })
    expect(runMigrations(db)).toBe(MIGRATIONS.length)
    expect(db.prepare('SELECT applied_at FROM schema_migrations WHERE version = 17').get()).toMatchObject({ applied_at: afterRows[16].applied_at })
    expect(db.prepare('SELECT applied_at FROM schema_migrations WHERE version = 18').get()).toMatchObject({ applied_at: afterRows[17].applied_at })
    expect(db.prepare('SELECT applied_at FROM schema_migrations WHERE version = 19').get()).toMatchObject({ applied_at: afterRows[18].applied_at })
  })

  it('POS-11 v18 keeps its slot after v17; MD-05 v19 and SYS-07 v20 follow: offer/quotation/sale-offer tables + customer category + append-only guards + mobile pairing/token tables; v17→latest preserves rows', () => {
    const v18 = MIGRATIONS.find((migration) => migration.version === 18)
    expect(v18?.name).toBe('pos11_offers_and_quotations')
    expect(MIGRATIONS).toHaveLength(23)
    expect(MIGRATIONS.filter((migration) => migration.version === 18)).toHaveLength(1)
    expect(MIGRATIONS.at(-1)?.version).toBe(23)
    expect(v18?.sql).toContain('ALTER TABLE customers ADD COLUMN customer_category TEXT')
    expect(v18?.sql).toContain('ALTER TABLE sales ADD COLUMN quotation_id')
    expect(v18?.sql).toContain('ALTER TABLE sale_lines ADD COLUMN offer_discount_paise')
    for (const table of ['discount_offers', 'quotations', 'quotation_lines', 'sale_offers']) expect(v18?.sql).toContain(`CREATE TABLE ${table}`)
    for (const trigger of ['discount_offers_no_delete', 'sale_offers_no_update', 'sale_offers_no_delete', 'quotation_lines_no_delete', 'quotations_no_delete']) {
      expect(v18?.sql).toContain(`CREATE TRIGGER ${trigger}`)
    }
    // v16 (MD-06) and v17 (EXP-05) keep their merged slots; POS-11 v18 is additive only.
    expect(MIGRATIONS.find((migration) => migration.version === 16)?.name).toBe('composition_reference_and_rx_substitution')
    expect(MIGRATIONS.find((migration) => migration.version === 17)?.name).toBe('expiry_followup_tasks')

    // Upgrade an existing v17 database in place: rows and timestamps survive; only v18 is stamped.
    const { db } = freshDb()
    db.exec(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`)
    const originalAppliedAt = '2026-12-22T00:00:00.000Z'
    for (const migration of MIGRATIONS.slice(0, 17)) {
      db.exec(migration.sql)
      db.prepare('INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)').run(migration.version, migration.name, originalAppliedAt)
    }
    expect(db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: 17 })
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'discount_offers'").get()).toBeUndefined()
    expect((db.prepare('PRAGMA table_info(customers)').all() as Array<{ name: string }>).map((c) => c.name)).not.toContain('customer_category')
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'expiry_followup_tasks'").get()).toBeTruthy()
    db.prepare(
      "INSERT INTO stores(id, code, name, fiscal_year_start, fiscal_year_end, business_date, created_at, updated_at) VALUES ('upg-store', 'UPG', 'Upgrade Store', '2026-04-01', '2027-03-31', '2026-12-22', ?, ?)",
    ).run(originalAppliedAt, originalAppliedAt)
    db.prepare("INSERT INTO customers(id, store_id, name, phone, created_at, updated_at) VALUES ('upg-cust', 'upg-store', 'Upgrade Customer', '9000000999', ?, ?)").run(originalAppliedAt, originalAppliedAt)
    db.prepare("INSERT INTO products(id, store_id, sku_code, name, pack_size_base, pack_label, base_unit_label, created_at, updated_at) VALUES ('upg-prod', 'upg-store', 'UPG-P', 'Upgrade Product', 10, 'Strip of 10 tablets', 'tablet', ?, ?)").run(originalAppliedAt, originalAppliedAt)

    const latest = runMigrations(db)
    expect(latest).toBe(23)
    expect(latest).toBe(MIGRATIONS.length)
    const rows = db.prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version').all() as Array<{ version: number; name: string; applied_at: string }>
    expect(rows).toHaveLength(23)
    for (const row of rows.slice(0, 17)) expect(row.applied_at).toBe(originalAppliedAt)
    expect(rows[17]).toMatchObject({ version: 18, name: 'pos11_offers_and_quotations' })
    expect(Number.isNaN(Date.parse(rows[17].applied_at))).toBe(false)
    expect(rows[18]).toMatchObject({ version: 19, name: 'catalogue_provenance_and_versions' })
    expect(rows[19]).toMatchObject({ version: 20, name: 'mobile_owner_reports_access' })
    expect(rows[20]).toMatchObject({ version: 21, name: 'stk01_wholesale_pricing_and_trade_schemes' })
    expect(rows[21]).toMatchObject({ version: 22, name: 'print_templates_and_attempts' })
    expect(rows[22]).toMatchObject({ version: 23, name: 'stk02_sale_orders_and_delivery_challans' })
    expect(Number.isNaN(Date.parse(rows[19].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(rows[20].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(rows[18].applied_at))).toBe(false)
    // Existing v17 rows survive unchanged; new column defaults are NULL/0.
    expect(db.prepare("SELECT name, customer_category FROM customers WHERE id = 'upg-cust'").get()).toMatchObject({ name: 'Upgrade Customer', customer_category: null })
    const cols = (table: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name)
    expect(cols('customers')).toContain('customer_category')
    expect(cols('sales')).toContain('quotation_id')
    expect(cols('sale_lines')).toContain('offer_discount_paise')
    for (const table of ['discount_offers', 'quotations', 'quotation_lines', 'sale_offers']) expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)).toBeTruthy()
    for (const trigger of ['discount_offers_no_delete', 'sale_offers_no_update', 'sale_offers_no_delete', 'quotation_lines_no_delete', 'quotations_no_delete']) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(trigger)).toBeTruthy()
    }
    expect(db.prepare('PRAGMA integrity_check').get()).toMatchObject({ integrity_check: 'ok' })
    // Running again is a no-op.
    expect(runMigrations(db)).toBe(23)
    expect((db.prepare('SELECT COUNT(*) AS c FROM schema_migrations').get() as { c: number }).c).toBe(23)
    expect(rows[18]).toMatchObject({ version: 19, name: 'catalogue_provenance_and_versions' })
    expect(rows[19]).toMatchObject({ version: 20, name: 'mobile_owner_reports_access' })
    expect(rows[20]).toMatchObject({ version: 21, name: 'stk01_wholesale_pricing_and_trade_schemes' })
    expect(rows[21]).toMatchObject({ version: 22, name: 'print_templates_and_attempts' })
    expect(rows[22]).toMatchObject({ version: 23, name: 'stk02_sale_orders_and_delivery_challans' })
    expect(Number.isNaN(Date.parse(rows[17].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(rows[18].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(rows[19].applied_at))).toBe(false)
    expect(Number.isNaN(Date.parse(rows[20].applied_at))).toBe(false)
  })


  it('upgrades an existing v19 database through v20 to v21 in place (SYS-07 mobile pairing/token tables + STK-01 wholesale v21), preserving v1–v19 rows and timestamps', () => {
    const { db } = freshDb()
    db.exec(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`)
    const originalAppliedAt = '2026-12-22T00:00:00.000Z'
    for (const migration of MIGRATIONS.slice(0, 19)) {
      db.exec(migration.sql)
      db.prepare('INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)').run(migration.version, migration.name, originalAppliedAt)
    }
    expect(db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: 19 })
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mobile_access_tokens'").get()).toBeUndefined()
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mobile_pairing_challenges'").get()).toBeUndefined()
    db.prepare("INSERT INTO stores(id, code, name, fiscal_year_start, fiscal_year_end, business_date, created_at, updated_at) VALUES ('upg-v19-store', 'V19', 'V19 Store', '2026-04-01', '2027-03-31', '2026-12-22', ?, ?)").run(originalAppliedAt, originalAppliedAt)

    const latest = runMigrations(db)
    expect(latest).toBe(23)
    expect(latest).toBe(MIGRATIONS.length)
    const afterRows = db.prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version').all() as Array<{ version: number; name: string; applied_at: string }>
    expect(afterRows).toHaveLength(23)
    // v1–v19 rows/timestamps are not rewritten; only v20 (SYS-07) and v21 (STK-01) are newly stamped.
    for (const row of afterRows.slice(0, 19)) expect(row).toMatchObject({ name: MIGRATIONS[row.version - 1].name, applied_at: originalAppliedAt })
    expect(afterRows[19]).toMatchObject({ version: 20, name: 'mobile_owner_reports_access' })
    expect(Number.isNaN(Date.parse(afterRows[19].applied_at))).toBe(false)
    expect(afterRows[20]).toMatchObject({ version: 21, name: 'stk01_wholesale_pricing_and_trade_schemes' })
    expect(afterRows[21]).toMatchObject({ version: 22, name: 'print_templates_and_attempts' })
    expect(afterRows[22]).toMatchObject({ version: 23, name: 'stk02_sale_orders_and_delivery_challans' })
    expect(Number.isNaN(Date.parse(afterRows[20].applied_at))).toBe(false)
    // Existing v19 data survives; v20 adds the two mobile tables/indexes and v21 adds wholesale tables only.
    expect(db.prepare("SELECT COUNT(*) AS c FROM stores WHERE id = 'upg-v19-store'").get()).toMatchObject({ c: 1 })
    for (const table of ['mobile_pairing_challenges', 'mobile_access_tokens']) expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table), table).toBeTruthy()
    for (const index of ['idx_mobile_pairing_challenges_store', 'idx_mobile_access_tokens_store']) expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?").get(index), index).toBeTruthy()
    expect(db.prepare('SELECT COUNT(*) AS c FROM mobile_access_tokens').get()).toMatchObject({ c: 0 })
    expect(db.prepare('SELECT COUNT(*) AS c FROM mobile_pairing_challenges').get()).toMatchObject({ c: 0 })
    expect(db.prepare('PRAGMA integrity_check').get()).toMatchObject({ integrity_check: 'ok' })
    // Running again is a no-op; v20/v21 timestamps are stable.
    expect(runMigrations(db)).toBe(23)
    expect((db.prepare('SELECT COUNT(*) AS c FROM schema_migrations').get() as { c: number }).c).toBe(23)
    expect(db.prepare('SELECT applied_at FROM schema_migrations WHERE version = 20').get()).toMatchObject({ applied_at: afterRows[19].applied_at })
    expect(db.prepare('SELECT applied_at FROM schema_migrations WHERE version = 21').get()).toMatchObject({ applied_at: afterRows[20].applied_at })
  })

  it('STK-01 v21 is the final slot after MD-05 v19 + SYS-07 v20: wholesale rules/schemes/settings + paid/free/rate-basis snapshots + retail backfill; v20→v21 preserves rows', () => {
    const v21 = MIGRATIONS.find((migration) => migration.version === 21)
    expect(v21?.name).toBe('stk01_wholesale_pricing_and_trade_schemes')
    expect(MIGRATIONS.filter((migration) => migration.version === 21)).toHaveLength(1)
    expect(v21?.sql).toContain('CREATE TABLE wholesale_price_rules')
    expect(v21?.sql).toContain('CREATE TABLE wholesale_trade_schemes')
    expect(v21?.sql).toContain('CREATE TABLE wholesale_settings')
    expect(v21?.sql).toContain('ALTER TABLE sales ADD COLUMN sale_mode')
    expect(v21?.sql).toContain('ALTER TABLE sale_lines ADD COLUMN paid_qty_units')
    expect(v21?.sql).toContain('ALTER TABLE sale_lines ADD COLUMN free_qty_units')
    expect(v21?.sql).toContain('ALTER TABLE sale_lines ADD COLUMN price_basis')
    expect(v21?.sql).toContain('ALTER TABLE sale_return_lines ADD COLUMN return_kind')
    expect(v21?.sql).toContain('CREATE TRIGGER wholesale_price_rules_no_delete')
    expect(v21?.sql).toContain('CREATE TRIGGER wholesale_trade_schemes_no_delete')
    expect(v21?.sql).toContain("CHECK (return_kind IN ('paid','free'))")
    expect(v21?.sql).toContain('CREATE TRIGGER sale_return_lines_free_kind_guard')
    // v16–v20 keep their merged slots; STK-01 v21 is additive only (final slot after SYS-07 v20).
    expect(MIGRATIONS.find((migration) => migration.version === 16)?.name).toBe('composition_reference_and_rx_substitution')
    expect(MIGRATIONS.find((migration) => migration.version === 17)?.name).toBe('expiry_followup_tasks')
    expect(MIGRATIONS.find((migration) => migration.version === 18)?.name).toBe('pos11_offers_and_quotations')

    // Upgrade an existing v20 database in place (MD-05 v19 + SYS-07 v20 already applied), with a
    // pre-existing retail sale line to verify the paid=full-qty backfill and that no existing row is rewritten.
    const { db } = freshDb()
    db.exec(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`)
    const originalAppliedAt = '2026-12-22T00:00:00.000Z'
    for (const migration of MIGRATIONS.slice(0, 20)) {
      db.exec(migration.sql)
      db.prepare('INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)').run(migration.version, migration.name, originalAppliedAt)
    }
    expect(db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: 20 })
    expect((db.prepare('PRAGMA table_info(sales)').all() as Array<{ name: string }>).map((c) => c.name)).not.toContain('sale_mode')
    expect((db.prepare('PRAGMA table_info(sale_lines)').all() as Array<{ name: string }>).map((c) => c.name)).not.toContain('free_qty_units')
    // Pre-v21 retail sale line (FK enforcement off for this minimal fixture, as in earlier upgrade tests).
    db.exec('PRAGMA foreign_keys = OFF')
    db.prepare(
      `INSERT INTO sale_lines(id, sale_id, line_no, product_id, product_snapshot_json, unit_code, qty_units, qty_base, unit_mrp_paise, unit_price_paise, gross_paise, discount_paise, offer_discount_paise, taxable_paise, tax_rate_bp, tax_inclusive, cgst_paise, sgst_paise, igst_paise, line_total_paise, cogs_paise, created_at)
       VALUES ('upg-v18-line', 'upg-v18-sale', 1, 'upg-v18-prod', '{}', 'pack', 2, 20, 3000, 3000, 6000, 0, 0, 5357, 1200, 1, 322, 321, 0, 6000, 36, ?)`,
    ).run(originalAppliedAt)
    const latest = runMigrations(db)
    expect(latest).toBe(23)
    expect(latest).toBe(MIGRATIONS.length)
    const rows = db.prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version').all() as Array<{ version: number; name: string; applied_at: string }>
    expect(rows).toHaveLength(23)
    for (const row of rows.slice(0, 20)) expect(row.applied_at).toBe(originalAppliedAt)
    expect(rows[19]).toMatchObject({ version: 20, name: 'mobile_owner_reports_access' })
    expect(rows[20]).toMatchObject({ version: 21, name: 'stk01_wholesale_pricing_and_trade_schemes' })
    expect(rows[21]).toMatchObject({ version: 22, name: 'print_templates_and_attempts' })
    expect(rows[22]).toMatchObject({ version: 23, name: 'stk02_sale_orders_and_delivery_challans' })
    // Existing retail sale line is backfilled as paid = full quantity, free = 0, no wholesale basis/rule/scheme.
    expect(db.prepare("SELECT qty_units, qty_base, paid_qty_units, paid_qty_base, free_qty_units, free_qty_base, price_basis, trade_scheme_code, scheme_gst_policy FROM sale_lines WHERE id = 'upg-v18-line'").get()).toMatchObject({
      qty_units: 2, qty_base: 20, paid_qty_units: 2, paid_qty_base: 20, free_qty_units: 0, free_qty_base: 0, price_basis: null, trade_scheme_code: null, scheme_gst_policy: null,
    })
    db.exec('PRAGMA foreign_keys = ON')
    const cols = (table: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name)
    expect(cols('sales')).toEqual(expect.arrayContaining(['sale_mode', 'wholesale_policy', 'wholesale_policy_reference']))
    expect(cols('sale_lines')).toEqual(expect.arrayContaining(['paid_qty_units', 'free_qty_units', 'paid_qty_base', 'free_qty_base', 'price_basis', 'price_rule_id', 'price_rule_code', 'price_rule_name', 'price_rule_rate_paise', 'price_rule_rate_unit', 'price_rule_discount_bp', 'trade_scheme_id', 'trade_scheme_code', 'trade_scheme_name', 'scheme_gst_policy', 'override_reason', 'override_by']))
    expect(cols('sale_return_lines')).toContain('return_kind')
    for (const table of ['wholesale_price_rules', 'wholesale_trade_schemes', 'wholesale_settings']) expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)).toBeTruthy()
    for (const trigger of ['wholesale_price_rules_no_delete', 'wholesale_trade_schemes_no_delete']) expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(trigger)).toBeTruthy()
    expect(db.prepare('PRAGMA integrity_check').get()).toMatchObject({ integrity_check: 'ok' })
    // No-delete triggers are live for wholesale rule/scheme history.
    db.prepare("INSERT INTO stores(id, code, name, fiscal_year_start, fiscal_year_end, business_date, created_at, updated_at) VALUES ('upg-v20-store', 'V20', 'V20 Store', '2026-04-01', '2027-03-31', '2026-12-22', ?, ?)").run(originalAppliedAt, originalAppliedAt)
    db.prepare("INSERT INTO products(id, store_id, sku_code, name, pack_size_base, pack_label, base_unit_label, created_at, updated_at) VALUES ('upg-v20-prod', 'upg-v20-store', 'UPG-V20', 'V20 Product', 10, 'Strip of 10 tablets', 'tablet', ?, ?)").run(originalAppliedAt, originalAppliedAt)
    db.prepare(
      `INSERT INTO wholesale_price_rules(id, store_id, code, name, basis, product_id, rate_paise, rate_unit_code, discount_bp, priority, effective_from, status, created_by, created_at, updated_by, updated_at)
       VALUES ('upg-v20-rule', 'upg-v20-store', 'UPG-V20', 'Upgrade rule', 'ptr', 'upg-v20-prod', 3000, 'pack', 0, 100, '2026-12-01', 'active', 'upg-test', ?, 'upg-test', ?)`,
    ).run(originalAppliedAt, originalAppliedAt)
    expect(() => db.prepare("DELETE FROM wholesale_price_rules WHERE id = 'upg-v20-rule'").run()).toThrow(/cannot be deleted/)
    expect(() => db.prepare("INSERT INTO wholesale_trade_schemes(id, store_id, code, name, apply_unit_code, paid_qty_units, free_qty_units, effective_from, status, created_by, created_at, updated_by, updated_at) VALUES ('upg-v20-scheme', 'upg-v20-store', 'S20', 'Upgrade scheme', 'pack', 10, 1, '2026-12-01', 'active', 'upg-test', ?, 'upg-test', ?)").run(originalAppliedAt, originalAppliedAt)).not.toThrow()
    expect(() => db.prepare("DELETE FROM wholesale_trade_schemes WHERE id = 'upg-v20-scheme'").run()).toThrow(/cannot be deleted/)
    // Running again is a no-op.
    expect(runMigrations(db)).toBe(23)
    expect((db.prepare('SELECT COUNT(*) AS c FROM schema_migrations').get() as { c: number }).c).toBe(23)
  })


  it('upgrades a v21 database (STK-01) to v22 in place (SYS-12 print templates + print attempts), preserving v1–v21 rows and timestamps', () => {
    const { db } = freshDb()
    db.exec(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`)
    const originalAppliedAt = '2026-12-22T00:00:00.000Z'
    for (const migration of MIGRATIONS.slice(0, 21)) {
      db.exec(migration.sql)
      db.prepare('INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)').run(migration.version, migration.name, originalAppliedAt)
    }
    expect(db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: 21 })
    for (const table of ['print_templates', 'print_attempts']) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table), table).toBeUndefined()
    }
    db.prepare("INSERT INTO stores(id, code, name, fiscal_year_start, fiscal_year_end, business_date, created_at, updated_at) VALUES ('upg-v21-store', 'V21', 'V21 Store', '2026-04-01', '2027-03-31', '2026-12-22', ?, ?)").run(originalAppliedAt, originalAppliedAt)
    db.prepare("INSERT INTO customers(id, store_id, name, phone, customer_category, created_at, updated_at) VALUES ('upg-v21-cust', 'upg-v21-store', 'V21 Customer', '9000000994', 'retailer', ?, ?)").run(originalAppliedAt, originalAppliedAt)

    const latest = runMigrations(db)
    expect(latest).toBe(23)
    expect(latest).toBe(MIGRATIONS.length)
    const afterRows = db.prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version').all() as Array<{ version: number; name: string; applied_at: string }>
    expect(afterRows).toHaveLength(23)
    for (const row of afterRows.slice(0, 21)) expect(row).toMatchObject({ name: MIGRATIONS[row.version - 1].name, applied_at: originalAppliedAt })
    expect(afterRows[20]).toMatchObject({ version: 21, name: 'stk01_wholesale_pricing_and_trade_schemes' })
    expect(afterRows[21]).toMatchObject({ version: 22, name: 'print_templates_and_attempts' })
    expect(afterRows[22]).toMatchObject({ version: 23, name: 'stk02_sale_orders_and_delivery_challans' })
    expect(Number.isNaN(Date.parse(afterRows[21].applied_at))).toBe(false)
    // v22 creates only the SYS-12 tables/indexes/triggers; existing v21 rows survive untouched.
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'print_templates'").get()).toBeTruthy()
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'print_attempts'").get()).toBeTruthy()
    for (const index of ['idx_print_templates_default', 'idx_print_templates_store', 'idx_print_attempts_doc', 'idx_print_attempts_recent']) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?").get(index), index).toBeTruthy()
    }
    for (const trigger of ['print_attempts_no_delete', 'print_attempts_final_no_update', 'print_attempts_identity_no_update']) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(trigger), trigger).toBeTruthy()
    }
    const attemptCols = (db.prepare('PRAGMA table_info(print_attempts)').all() as Array<{ name: string }>).map((c) => c.name)
    expect(attemptCols).toEqual(expect.arrayContaining(['request_fingerprint', 'template_snapshot_json', 'document_snapshot_json', 'document_snapshot_sha256', 'reprint_of', 'idempotency_key']))
    expect(db.prepare("SELECT name, customer_category FROM customers WHERE id = 'upg-v21-cust'").get()).toMatchObject({ name: 'V21 Customer', customer_category: 'retailer' })
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'wholesale_price_rules'").get()).toBeTruthy()
    expect(db.prepare('SELECT COUNT(*) AS c FROM print_templates').get()).toMatchObject({ c: 0 })
    expect(db.prepare('SELECT COUNT(*) AS c FROM print_attempts').get()).toMatchObject({ c: 0 })
    // A category default is unique per store + document type.
    db.prepare("INSERT INTO print_templates(id, store_id, name, document_type, paper, copies, margin_top_mm, margin_right_mm, margin_bottom_mm, margin_left_mm, columns_json, options_json, is_default, is_builtin, created_at, updated_at) VALUES ('t1', 'upg-v21-store', 'Default A', 'invoice', 'stockist_10x12', 1, 4, 4, 4, 4, '[]', '{}', 1, 1, ?, ?)").run(originalAppliedAt, originalAppliedAt)
    expect(() => db.prepare("INSERT INTO print_templates(id, store_id, name, document_type, paper, copies, margin_top_mm, margin_right_mm, margin_bottom_mm, margin_left_mm, columns_json, options_json, is_default, is_builtin, created_at, updated_at) VALUES ('t2', 'upg-v21-store', 'Default B', 'invoice', 'stockist_10x6', 1, 4, 4, 4, 4, '[]', '{}', 1, 1, ?, ?)").run(originalAppliedAt, originalAppliedAt)).toThrowError()
    expect((db.prepare('PRAGMA integrity_check').get() as Record<string, unknown>) ?? {}).toMatchObject({ integrity_check: 'ok' })
    expect(runMigrations(db)).toBe(MIGRATIONS.length)
    expect(db.prepare('SELECT applied_at FROM schema_migrations WHERE version = 22').get()).toMatchObject({ applied_at: afterRows[21].applied_at })
  })


  it('STK-02 v23 is the final slot after SYS-12 v22: sale orders, delivery challans, append-only links and immutability triggers; v22→v23 preserves rows', () => {
    const v23 = MIGRATIONS.find((migration) => migration.version === 23)
    expect(v23?.name).toBe('stk02_sale_orders_and_delivery_challans')
    expect(MIGRATIONS.filter((migration) => migration.version === 23)).toHaveLength(1)
    for (const table of ['sale_orders', 'sale_order_lines', 'sale_order_sales', 'sale_order_sale_lines', 'delivery_challans', 'delivery_challan_lines', 'delivery_challan_line_lots']) {
      expect(v23?.sql).toContain(`CREATE TABLE ${table}`)
    }
    for (const trigger of ['sale_orders_no_delete', 'sale_order_lines_no_delete', 'sale_order_lines_insert_guard', 'sale_order_lines_update_guard', 'sale_orders_identity_guard', 'sale_order_sales_no_update', 'sale_order_sales_no_delete', 'sale_order_sale_lines_no_update', 'sale_order_sale_lines_no_delete', 'delivery_challans_no_delete', 'delivery_challan_lines_no_update', 'delivery_challan_lines_no_delete', 'delivery_challan_line_lots_no_update', 'delivery_challan_line_lots_no_delete', 'delivery_challans_identity_immutable', 'delivery_challans_status_guard']) {
      expect(v23?.sql).toContain(`CREATE TRIGGER ${trigger}`)
    }
    expect(MIGRATIONS.find((migration) => migration.version === 22)?.name).toBe('print_templates_and_attempts')
    const { db } = freshDb()
    db.exec(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`)
    const originalAppliedAt = '2026-12-22T00:00:00.000Z'
    for (const migration of MIGRATIONS.slice(0, 22)) {
      db.exec(migration.sql)
      db.prepare('INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)').run(migration.version, migration.name, originalAppliedAt)
    }
    expect(db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: 22 })
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sale_orders'").get()).toBeUndefined()
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'delivery_challans'").get()).toBeUndefined()
    db.prepare("INSERT INTO stores(id, code, name, fiscal_year_start, fiscal_year_end, business_date, created_at, updated_at) VALUES ('upg-v22-store', 'V22', 'V22 Store', '2026-04-01', '2027-03-31', '2026-12-22', ?, ?)").run(originalAppliedAt, originalAppliedAt)
    db.prepare("INSERT INTO customers(id, store_id, name, phone, created_at, updated_at) VALUES ('upg-v22-cust', 'upg-v22-store', 'Upgrade Customer', '9000000999', ?, ?)").run(originalAppliedAt, originalAppliedAt)
    const latest = runMigrations(db)
    expect(latest).toBe(23)
    expect(latest).toBe(MIGRATIONS.length)
    const rows = db.prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version').all() as Array<{ version: number; name: string; applied_at: string }>
    expect(rows).toHaveLength(23)
    for (const row of rows.slice(0, 22)) expect(row.applied_at).toBe(originalAppliedAt)
    expect(rows[21]).toMatchObject({ version: 22, name: 'print_templates_and_attempts' })
    expect(rows[22]).toMatchObject({ version: 23, name: 'stk02_sale_orders_and_delivery_challans' })
    expect(Number.isNaN(Date.parse(rows[22].applied_at))).toBe(false)
    for (const table of ['sale_orders', 'sale_order_lines', 'sale_order_sales', 'sale_order_sale_lines', 'delivery_challans', 'delivery_challan_lines', 'delivery_challan_line_lots']) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table), table).toBeTruthy()
    }
    // Immutability guards are live in the upgraded database.
    expect(() => db.prepare("INSERT INTO sale_orders(id, store_id, order_no, customer_id, customer_snapshot_json, requested_date, quoted_at, created_by, created_at, updated_at) VALUES ('x', 'upg-v22-store', 'SO-9999', 'upg-v22-cust', '{}', '2026-12-22', '2026-12-22T00:00:00.000Z', 'u', '2026-12-22T00:00:00.000Z', '2026-12-22T00:00:00.000Z')").run()).not.toThrow()
    expect(() => db.prepare("DELETE FROM sale_orders WHERE id = 'x'").run()).toThrow(/retained/)
    expect(db.prepare("SELECT COUNT(*) AS c FROM sale_orders").get()).toMatchObject({ c: 1 })
    expect(db.prepare('PRAGMA integrity_check').get()).toMatchObject({ integrity_check: 'ok' })
    // Running again is a no-op; v23 timestamp is stable.
    expect(runMigrations(db)).toBe(23)
    expect(db.prepare('SELECT applied_at FROM schema_migrations WHERE version = 23').get()).toMatchObject({ applied_at: rows[22].applied_at })
    expect((db.prepare('SELECT COUNT(*) AS c FROM schema_migrations').get() as { c: number }).c).toBe(23)
  })

})
