/**
 * ON-04 (#145) — PKS backup read-only preflight + reconciled dry run, through the normal HTTP API.
 * Synthetic DBF-shaped fixtures only (tests/helpers/pks-dbf-fixtures.ts); no raw rows from the
 * owner's backup are present in this file or its assertions.
 */
import { afterEach, describe, expect, it } from 'vitest'
import request from 'supertest'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEMO, authHeaders, login, makeHarness, type TestHarness } from '../helpers/app'
import { buildZip, syntheticPksFixture, SYNTHETIC_EXPECTED } from '../helpers/pks-dbf-fixtures'
import { crc32 } from '../../src/server/services/pks-migration'

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})
function harness(): TestHarness {
  const h = makeHarness()
  cleanups.push(h.close)
  return h
}
type Session = Awaited<ReturnType<typeof login>>
async function sessions(h: TestHarness): Promise<Record<'owner' | 'accountant' | 'pharmacist' | 'cashier' | 'stock', Session>> {
  const out: Record<string, Session> = {}
  for (const name of ['owner', 'accountant', 'pharmacist', 'cashier', 'stock'] as const) {
    const creds = DEMO[name]
    out[name] = await login(h.app, creds[0], creds[1])
  }
  return out as Record<'owner' | 'accountant' | 'pharmacist' | 'cashier' | 'stock', Session>
}
const get = (h: TestHarness, s: Session, path: string) => request(h.app).get(path).set(authHeaders(s))
const post = (h: TestHarness, s: Session, path: string, body: Record<string, unknown> = {}) => request(h.app).post(path).set(authHeaders(s)).send(body)
function count(h: TestHarness, table: string): number {
  return Number((h.db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c)
}
const BUSINESS_TABLES = ['products', 'lots', 'stock_movements', 'sales', 'sale_lines', 'sale_line_lots', 'ledger_entries', 'suppliers', 'customers']
function businessCounts(h: TestHarness): Record<string, number> {
  return Object.fromEntries(BUSINESS_TABLES.map((table) => [table, count(h, table)]))
}
function writeSyntheticSource(): { dir: string; zipPath: string; folder: string; files: Record<string, Buffer> } {
  const dir = mkdtempSync(join(tmpdir(), 'pks-synth-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const fixture = syntheticPksFixture()
  const zipPath = join(dir, 'PK_SYNTHETIC.ZIP')
  writeFileSync(zipPath, fixture.zip)
  const folder = join(dir, 'PK_SYNTHETIC')
  mkdirSync(folder, { recursive: true })
  const when = new Date('2026-12-21T12:00:00.000Z')
  for (const [name, data] of Object.entries(fixture.files)) {
    writeFileSync(join(folder, name), data)
    utimesSync(join(folder, name), when, when)
  }
  return { dir, zipPath, folder, files: fixture.files }
}
function sourceSnapshot(dir: string, files: Record<string, Buffer>): string {
  const entries = Object.keys(files).sort().map((name) => {
    const path = join(dir, 'PK_SYNTHETIC', name)
    return `${name}:${createHash('sha256').update(readFileSync(path)).digest('hex')}:${statSync(path).mtimeMs}`
  })
  return entries.join('\n')
}

describe('ON-04 PKS read-only preflight & reconciled dry run', () => {
  it('preflights and stages the synthetic backup through normal ON-03/ON-02 preview without posting; repeat runs are idempotent; reviewer acknowledgement and sanitized report work', async () => {
    const h = harness()
    const s = await sessions(h)
    const src = writeSyntheticSource()
    const zipHashBefore = createHash('sha256').update(readFileSync(src.zipPath)).digest('hex')
    const zipMtimeBefore = statSync(src.zipPath).mtimeMs
    const folderBefore = sourceSnapshot(src.dir, src.files)
    const before = businessCounts(h)

    // RBAC: only owner/accountant may read the local backup/preflight; stock/cashier/pharmacist are refused at the API boundary.
    for (const actor of [s.stock, s.cashier, s.pharmacist]) {
      expect((await post(h, actor, '/api/migrations/pks/preflight', { sourcePath: src.zipPath })).status).toBe(403)
      expect((await post(h, actor, '/api/migrations/pks/dry-run', { sourcePath: src.zipPath })).status).toBe(403)
    }
    // Accountant can run the read-only preflight (no staging) for review; dry-run staging is owner-only.
    const accountantPreflight = await post(h, s.accountant, '/api/migrations/pks/preflight', { sourcePath: src.zipPath })
    expect(accountantPreflight.status, JSON.stringify(accountantPreflight.body)).toBe(200)
    expect(accountantPreflight.body.summary.mappingVersion).toBe('pks-stockist-v26.03-v1')
    expect(accountantPreflight.body.summary.counts.items).toMatchObject(SYNTHETIC_EXPECTED.items)
    expect(accountantPreflight.body.summary.counts.lots).toMatchObject(SYNTHETIC_EXPECTED.lots)
    expect(accountantPreflight.body.summary.source).toMatchObject({ kind: 'zip', readOnly: true, networkUsed: false, backupDate: '2026-12-21' })
    expect(accountantPreflight.body.summary.reconciliation.silentLoss).toMatchObject({ items: 0, lots: 0, quantityMilli: '0', allZero: true })
    expect(accountantPreflight.body.summary.classification).toMatchObject({ importedSchedule: 'unverified', prescriptionRequired: true, classificationVerified: false })
    expect((await post(h, s.accountant, '/api/migrations/pks/dry-run', { sourcePath: src.zipPath })).status).toBe(403)
    expect(count(h, 'migration_runs')).toBe(0)
    expect(count(h, 'import_batches')).toBe(0)

    // Owner dry run: stages ON-03 migration + ON-02 import batch only; business tables unchanged.
    const dry = await post(h, s.owner, '/api/migrations/pks/dry-run', { sourcePath: src.zipPath })
    expect(dry.status, JSON.stringify(dry.body)).toBe(200)
    const body = dry.body
    expect(body.readOnly).toBe(true)
    expect(body.localOnlyDetail).toBe(true)
    expect(body.migration).toMatchObject({ status: 'staged', presetId: 'pks-stockist-v26.03-v1', approvedAt: null })
    expect(body.on03).toMatchObject({ status: 'staged', previewRowCount: 14, canApprove: false, blockingIssueCount: 3 })
    expect(body.dryRunVerification).toMatchObject({ unchanged: true })
    expect(body.dryRunVerification.checked).toEqual(BUSINESS_TABLES)
    expect(businessCounts(h)).toEqual(before)
    expect(businessCounts(h)).toEqual(body.dryRunVerification.after)
    expect(body.summary.dryRun).toMatchObject({ postsStockLedgerOpeningBalances: false, requiresOwnerAccountantReview: true })
    expect(body.summary.review).toMatchObject({ required: true, requiredRoles: ['owner', 'accountant'], status: 'pending' })
    // As-of defaults to the source snapshot (backup) date, not the trial store business date.
    expect(body.summary.openingAsOfDate).toBe('2026-12-21')
    expect(body.migration.asOfDate).toBe('2026-12-21')
    expect(body.summary.exceptionsByCode).toMatchObject({ UNSUPPORTED_ENCODING: 1, BALANCE_EQUATION_MISMATCH: 1, DUPLICATE_CUSTOMER_MATCH: 2, ITEM_BLOCKED: 6, SOURCE_PRECISION_EXCEEDED: 1 })
    expect(body.summary.partyBalances).toMatchObject({ openingBalanceRows: 3, sourceReportReconciliationRequired: true })
    expect(body.summary.historyCoverage).toMatchObject({ importedAsPostings: false, purchaseLinesWithoutHeaders: 1 })
    expect(body.summary.files.map((f: { dataset: string; rowCount: number }) => [f.dataset, f.rowCount])).toEqual([
      ['products', 3], ['suppliers', 2], ['customers', 3], ['opening_lots', 3], ['opening_balances', 3],
    ])
    const migrationId = body.migration.id as string
    expect(count(h, 'migration_runs')).toBe(1)
    expect(count(h, 'import_batches')).toBe(1)

    // Normal ON-03 migration list/detail: PKS preset visible; ON-02 preview has accepted rows only and blocks on owner controls/backup (never auto-approves).
    const list = await get(h, s.owner, '/api/migrations')
    expect(list.status).toBe(200)
    expect(list.body.items[0]).toMatchObject({ id: migrationId, status: 'staged', presetName: 'PKS Stockist v26.03 backup (read-only preflight)', rowCount: 14 })
    const detail = await get(h, s.owner, `/api/migrations/${migrationId}`)
    expect(detail.status).toBe(200)
    expect(detail.body.migration.status).toBe('staged')
    expect(detail.body.canApprove).toBe(false)
    expect((detail.body.blockingIssues as Array<{ code: string }>).map((i) => i.code)).toEqual(expect.arrayContaining(['RECONCILIATION_INCOMPLETE', 'PRE_MIGRATION_BACKUP_REQUIRED', 'PKS_REVIEW_ACK_REQUIRED']))
    expect((detail.body.blockingIssues as Array<{ code: string }>).map((i) => i.code)).not.toContain('UNRESOLVED_IMPORT_ROWS')
    const datasets = detail.body.preview.datasets as Record<string, { counts: { total: number; valid: number; error: number; duplicate: number }; rows: unknown[] }>
    for (const dataset of ['products', 'suppliers', 'customers', 'opening_lots', 'opening_balances']) {
      expect(datasets[dataset].counts, dataset).toMatchObject({ total: datasets[dataset].counts.total, valid: datasets[dataset].counts.total, error: 0, duplicate: 0 })
    }
    expect(datasets.products.counts.total).toBe(3)
    expect(datasets.opening_lots.counts.total).toBe(3)
    expect(datasets.opening_balances.counts.total).toBe(3)
    // Staged product masters must not be silently classified as OTC: unverified / Rx-required / not verified.
    const productRows = datasets.products.rows as Array<{ normalized?: Record<string, unknown>; raw?: Record<string, unknown>; issues?: unknown[] }>
    expect(productRows.every((row) => (row.issues ?? []).length === 0)).toBe(true)
    const previewValues = JSON.stringify(productRows)
    expect(previewValues).toContain('unverified')
    expect(previewValues).not.toContain('"schedule":"otc"')

    // Repeat dry run (retry) is idempotent: same migration, no new batch/migration, no new business writes.
    const dry2 = await post(h, s.owner, '/api/migrations/pks/dry-run', { sourcePath: src.zipPath })
    expect(dry2.status).toBe(200)
    expect(dry2.body.migration.id).toBe(migrationId)
    expect(count(h, 'migration_runs')).toBe(1)
    expect(count(h, 'import_batches')).toBe(1)
    expect(businessCounts(h)).toEqual(before)

    // ON-03 approval gate: a PKS run cannot be approved before BOTH owner + accountant acknowledgements exist (even before backup/expected checks).
    const approvalBeforeReview = await post(h, s.owner, `/api/migrations/${migrationId}/approve`, { idempotencyKey: 'pks-review-gate-probe' })
    expect(approvalBeforeReview.status).toBe(409)
    expect(approvalBeforeReview.body.error.code).toBe('PKS_REVIEW_ACK_REQUIRED')
    expect(approvalBeforeReview.body.error.details.missingRoles).toEqual(['owner', 'accountant'])
    expect(businessCounts(h)).toEqual(before)

    // Owner/accountant review acknowledgement: local sidecar only — never changes migration status or posts business rows.
    expect((await post(h, s.cashier, `/api/migrations/${migrationId}/pks-preflight/review`, { note: 'no' })).status).toBe(403)
    const accountantReview = await post(h, s.accountant, `/api/migrations/${migrationId}/pks-preflight/review`, { note: 'Synthetic accountant review: mapping and exceptions reviewed; source report still required' })
    expect(accountantReview.status, JSON.stringify(accountantReview.body)).toBe(200)
    expect(accountantReview.body.summary.review.status).toBe('pending')
    expect(accountantReview.body.summary.review.acknowledgements).toHaveLength(1)
    expect(accountantReview.body.summary.review.acknowledgements[0]).toMatchObject({ actorRole: 'accountant' })
    expect(accountantReview.body.on03.blockingIssueCount).toBe(3)
    const ownerReview = await post(h, s.owner, `/api/migrations/${migrationId}/pks-preflight/review`, { note: 'Owner reviewed dry run; no posting' })
    expect(ownerReview.status).toBe(200)
    expect(ownerReview.body.summary.review.acknowledgements).toHaveLength(2)
    expect(ownerReview.body.summary.review.acknowledgements.map((a: { actorRole: string }) => a.actorRole).sort()).toEqual(['accountant', 'owner'])
    expect(ownerReview.body.summary.review.status).toBe('acknowledged')
    expect(ownerReview.body.on03.blockingIssueCount).toBe(2)
    expect((h.db.prepare('SELECT status FROM migration_runs WHERE id = ?').get(migrationId) as { status: string }).status).toBe('staged')
    expect(businessCounts(h)).toEqual(before)
    const detailAfterReview = await get(h, s.owner, `/api/migrations/${migrationId}`)
    const blockingAfterReview = (detailAfterReview.body.blockingIssues as Array<{ code: string }>).map((i) => i.code)
    expect(blockingAfterReview).not.toContain('PKS_REVIEW_ACK_REQUIRED')
    expect(blockingAfterReview).toEqual(expect.arrayContaining(['RECONCILIATION_INCOMPLETE', 'PRE_MIGRATION_BACKUP_REQUIRED']))

    // Preflight GET: local-only exception drilldown is available to owner/accountant only; aggregate report is sanitized.
    for (const actor of [s.stock, s.cashier, s.pharmacist]) {
      expect((await get(h, actor, `/api/migrations/${migrationId}/pks-preflight`)).status).toBe(403)
      expect((await get(h, actor, `/api/migrations/${migrationId}/pks-preflight/report?format=json`)).status).toBe(403)
    }
    const localPreflight = await get(h, s.accountant, `/api/migrations/${migrationId}/pks-preflight`)
    expect(localPreflight.status).toBe(200)
    expect(localPreflight.body.exceptions.length).toBe(localPreflight.body.summary.exceptionsRowCount)
    expect(localPreflight.body.exceptions.some((row: { ref: string; reasons: string[] }) => row.ref.includes('R015') && row.reasons.includes('BALANCE_EQUATION_MISMATCH'))).toBe(true)
    const jsonReport = await get(h, s.owner, `/api/migrations/${migrationId}/pks-preflight/report?format=json`)
    expect(jsonReport.status).toBe(200)
    expect(jsonReport.headers['content-disposition']).toContain('attachment')
    expect(jsonReport.body.report).toMatchObject({ mappingVersion: 'pks-stockist-v26.03-v1', schemaVersion: 1 })
    expect(jsonReport.body.report.files).toHaveLength(5)
    const mdReport = await get(h, s.accountant, `/api/migrations/${migrationId}/pks-preflight/report?format=md`)
    expect(mdReport.status).toBe(200)
    expect(mdReport.text).toContain('# ON-04 — PKS Stockist backup read-only preflight & reconciled dry run')
    expect(mdReport.text).toContain('DRY RUN ONLY — NOTHING POSTED')
    expect(mdReport.text).toContain('pks-stockist-v26.03-v1')
    expect(mdReport.text).toContain('UNSUPPORTED_ENCODING')
    expect(mdReport.text).toContain('SOURCE_PRECISION_EXCEEDED')
    expect(mdReport.text).toContain('Opening balances / migration as-of date | 2026-12-21')
    // Aggregate/downloaded evidence must not contain synthetic raw row names/IDs/keys (local drilldown is separate).
    for (const doc of [JSON.stringify(jsonReport.body), mdReport.text]) {
      for (const raw of ['Synthetic Company One', 'Synthetic Walk In', 'BATCH-A', 'BATCH-EQ', 'K001', 'I001', '9000000001', 'Synthetic Paracetamol 500']) {
        expect(doc).not.toContain(raw)
      }
    }
    expect((await get(h, s.owner, `/api/migrations/${migrationId}/pks-preflight/report?format=pdf`)).status).toBe(400)

    // ON-03 owner gate still blocks approval: no pre-migration backup, expected controls incomplete; nothing posts.
    const approval = await post(h, s.owner, `/api/migrations/${migrationId}/approve`, { idempotencyKey: 'pks-dry-run-must-not-post' })
    expect(approval.status).toBe(409)
    expect(approval.body.error.code).toBe('MIGRATION_NOT_READY')
    const approvalCodes = (approval.body.error.details.blockingIssues as Array<{ code: string }>).map((i) => i.code)
    expect(approvalCodes).not.toContain('PKS_REVIEW_ACK_REQUIRED')
    expect(approvalCodes).toEqual(expect.arrayContaining(['RECONCILIATION_INCOMPLETE', 'PRE_MIGRATION_BACKUP_REQUIRED']))
    expect((h.db.prepare('SELECT status FROM migration_runs WHERE id = ?').get(migrationId) as { status: string }).status).toBe('staged')
    expect(businessCounts(h)).toEqual(before)

    // Read-only proof: source ZIP bytes + mtime and extracted folder files are unchanged by preflight/dry-run/report/review.
    expect(createHash('sha256').update(readFileSync(src.zipPath)).digest('hex')).toBe(zipHashBefore)
    expect(statSync(src.zipPath).mtimeMs).toBe(zipMtimeBefore)
    expect(sourceSnapshot(src.dir, src.files)).toBe(folderBefore)
  })

  it('accepts an extracted folder, recovers an interrupted sidecar by retrying the same dry run, and rejects unsafe/malformed/missing inputs cleanly', async () => {
    const h = harness()
    const s = await sessions(h)
    const src = writeSyntheticSource()
    const folderPreflight = await post(h, s.owner, '/api/migrations/pks/preflight', { sourcePath: src.folder })
    expect(folderPreflight.status, JSON.stringify(folderPreflight.body)).toBe(200)
    expect(folderPreflight.body.summary.source.kind).toBe('folder')
    expect(folderPreflight.body.summary.source.backupDate).toBe('2026-12-21')
    const folderDry = await post(h, s.owner, '/api/migrations/pks/dry-run', { sourcePath: src.folder })
    expect(folderDry.status, JSON.stringify(folderDry.body)).toBe(200)
    const migrationId = folderDry.body.migration.id as string
    expect(count(h, 'migration_runs')).toBe(1)

    // Simulate an interruption after staging but before the sidecar was written: local preflight GET reports incomplete; retry recovers the SAME run.
    const sidecar = join(h.dir, 'pks-preflight', `${migrationId}.json`)
    expect(existsSync(sidecar)).toBe(true)
    rmSync(sidecar)
    const missing = await get(h, s.owner, `/api/migrations/${migrationId}/pks-preflight`)
    expect(missing.status).toBe(409)
    expect(missing.body.error.code).toBe('PKS_PREFLIGHT_NOT_COMPLETE')
    const recovered = await post(h, s.owner, '/api/migrations/pks/dry-run', { sourcePath: src.folder })
    expect(recovered.status, JSON.stringify(recovered.body)).toBe(200)
    expect(recovered.body.migration.id).toBe(migrationId)
    expect(count(h, 'migration_runs')).toBe(1)
    expect(count(h, 'import_batches')).toBe(1)
    expect(existsSync(sidecar)).toBe(true)
    const afterRecovery = await get(h, s.owner, `/api/migrations/${migrationId}/pks-preflight`)
    expect(afterRecovery.status).toBe(200)
    expect(afterRecovery.body.summary.review.status).toBe('pending')

    // Same logical source via ZIP and folder has the same fingerprint → a repeat via the other form still reuses the staged run.
    const viaZip = await post(h, s.owner, '/api/migrations/pks/dry-run', { sourcePath: src.zipPath })
    expect(viaZip.status).toBe(200)
    expect(viaZip.body.migration.id).toBe(migrationId)
    expect(count(h, 'migration_runs')).toBe(1)

    // Bad inputs are rejected with sanitized error codes, create no migration and no business writes.
    const before = businessCounts(h)
    const unsafePath = join(src.dir, 'unsafe.zip')
    writeFileSync(unsafePath, buildZip([{ name: '../evil.dbf', data: Buffer.from('x') }, ...Object.entries(src.files).map(([name, data]) => ({ name, data }))]))
    const unsafe = await post(h, s.owner, '/api/migrations/pks/preflight', { sourcePath: unsafePath })
    expect(unsafe.status).toBe(422)
    expect(unsafe.body.error.code).toBe('PKS_ARCHIVE_UNSAFE_PATH')
    expect(JSON.stringify(unsafe.body)).not.toContain('evil.dbf')

    const truncated = join(src.dir, 'truncated.zip')
    writeFileSync(truncated, readFileSync(src.zipPath).subarray(0, 200))
    expect((await post(h, s.owner, '/api/migrations/pks/dry-run', { sourcePath: truncated })).body.error.code).toBe('PKS_ARCHIVE_CORRUPT')

    // Flip the stored CRC of the first central-directory entry: deterministic CRC-mismatch rejection (compressed data stays valid).
    const corruptBytes = Buffer.from(readFileSync(src.zipPath))
    const eocdAt = corruptBytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
    const centralAt = corruptBytes.readUInt32LE(eocdAt + 16)
    corruptBytes[centralAt + 16] ^= 0xff
    const corrupt = join(src.dir, 'corrupt.zip')
    writeFileSync(corrupt, corruptBytes)
    const corruptRes = await post(h, s.owner, '/api/migrations/pks/preflight', { sourcePath: corrupt })
    expect(corruptRes.status, JSON.stringify(corruptRes.body)).toBe(422)
    expect(corruptRes.body.error.code).toBe('PKS_ARCHIVE_CORRUPT')

    const missingSource = await post(h, s.owner, '/api/migrations/pks/preflight', { sourcePath: join(src.dir, 'nope.zip') })
    expect(missingSource.status).toBe(400)
    expect(missingSource.body.error.code).toBe('PKS_SOURCE_NOT_FOUND')
    expect((await post(h, s.owner, '/api/migrations/pks/preflight', { sourcePath: '' })).status).toBe(400)

    // Missing required table → 422; no migration staged.
    const noLotsDir = join(src.dir, 'no-lots.zip')
    writeFileSync(noLotsDir, buildZip(Object.entries(src.files).filter(([name]) => name !== 'FAMS0302.DBF').map(([name, data]) => ({ name, data }))))
    const noLots = await post(h, s.owner, '/api/migrations/pks/preflight', { sourcePath: noLotsDir })
    expect(noLots.status).toBe(422)
    expect(noLots.body.error.code).toBe('PKS_REQUIRED_TABLE_MISSING')
    expect(noLots.body.error.details).toMatchObject({ table: 'FAMS0302.DBF' })

    expect(count(h, 'migration_runs')).toBe(1)
    expect(businessCounts(h)).toEqual(before)
    // Non-PKS migration ids cannot be read through the PKS endpoints.
    expect((await get(h, s.owner, '/api/migrations/not-a-migration/pks-preflight')).status).toBe(404)
  })

  it('defaults asOfDate to the source snapshot date, honours an explicit in-range date through ON-03 and opening balances, and rejects out-of-range dates or silent date conflicts', async () => {
    const h = harness()
    const s = await sessions(h)
    const src = writeSyntheticSource()
    const expectedSnapshot = '2026-12-21'
    const storeBd = '2026-12-22'

    // Explicit asOfDate before the snapshot date or after the store business date is rejected and stages nothing.
    for (const bad of ['2026-12-20', '2026-12-23']) {
      const res = await post(h, s.owner, '/api/migrations/pks/dry-run', { sourcePath: src.zipPath, asOfDate: bad })
      expect(res.status, JSON.stringify(res.body)).toBe(400)
      expect(res.body.error.code).toBe('INVALID_AS_OF_DATE')
    }
    const malformed = await post(h, s.owner, '/api/migrations/pks/dry-run', { sourcePath: src.zipPath, asOfDate: '2026-12-99' })
    expect(malformed.status).toBe(400)
    expect(malformed.body.error.code).toBe('VALIDATION_ERROR')
    expect(count(h, 'migration_runs')).toBe(0)

    // Default: as-of = source snapshot (backup) date 2026-12-21, not store business date 2026-12-22.
    const def = await post(h, s.owner, '/api/migrations/pks/dry-run', { sourcePath: src.zipPath })
    expect(def.status, JSON.stringify(def.body)).toBe(200)
    const migrationId = def.body.migration.id as string
    expect(def.body.migration.asOfDate).toBe(expectedSnapshot)
    expect(def.body.summary.openingAsOfDate).toBe(expectedSnapshot)
    const defDetail = await get(h, s.owner, `/api/migrations/${migrationId}`)
    expect(defDetail.body.migration.asOfDate).toBe(expectedSnapshot)
    expect(defDetail.body.reconciliation.asOfDate).toBe(expectedSnapshot)
    expect(JSON.stringify(defDetail.body.preview.datasets.opening_balances.rows)).toContain('2026-12-21')

    // Same source with a DIFFERENT explicit as-of date must not silently reuse the 2026-12-21 staged run.
    const conflict = await post(h, s.owner, '/api/migrations/pks/dry-run', { sourcePath: src.zipPath, asOfDate: storeBd })
    expect(conflict.status).toBe(409)
    expect(conflict.body.error.code).toBe('PKS_AS_OF_DATE_CONFLICT')
    expect(conflict.body.error.details).toMatchObject({ existingAsOfDate: expectedSnapshot, requestedAsOfDate: storeBd })

    // Cancel the staged run, then stage with explicit asOfDate = store business date; it is passed to ON-03 and opening balances.
    const cancelled = await post(h, s.owner, `/api/migrations/${migrationId}/cancel`, { reason: 'Synthetic as-of test: re-stage at requested cutover date' })
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200)
    const explicit = await post(h, s.owner, '/api/migrations/pks/dry-run', { sourcePath: src.zipPath, asOfDate: storeBd })
    expect(explicit.status, JSON.stringify(explicit.body)).toBe(200)
    const explicitId = explicit.body.migration.id as string
    expect(explicitId).not.toBe(migrationId)
    expect(explicit.body.migration.asOfDate).toBe(storeBd)
    expect(explicit.body.summary.openingAsOfDate).toBe(storeBd)
    const explicitDetail = await get(h, s.owner, `/api/migrations/${explicitId}`)
    expect(explicitDetail.body.migration.asOfDate).toBe(storeBd)
    expect(explicitDetail.body.reconciliation.asOfDate).toBe(storeBd)
    expect(JSON.stringify(explicitDetail.body.preview.datasets.opening_balances.rows)).toContain(storeBd)
    expect(JSON.stringify(explicitDetail.body.preview.datasets.opening_balances.rows)).not.toContain(expectedSnapshot)

    // Repeating with the same explicit date reuses the staged migration; repeating with the default conflicts again.
    const sameAgain = await post(h, s.owner, '/api/migrations/pks/dry-run', { sourcePath: src.zipPath, asOfDate: storeBd })
    expect(sameAgain.status).toBe(200)
    expect(sameAgain.body.migration.id).toBe(explicitId)
    expect(JSON.stringify(explicit.body.summary)).not.toContain('Synthetic Company One')
  })
})
