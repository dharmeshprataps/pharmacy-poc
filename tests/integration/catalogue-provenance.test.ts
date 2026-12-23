/**
 * MD-05 (#8) — verified catalogue provenance and versioned updates.
 *
 * Deterministic synthetic fixtures only. Covers:
 *  - import of reliable + unverified catalogue data: verified rows apply, unverified
 *    restrictions are held for review (never silently classified as permitted OTC),
 *    malformed source rows are rejected and retained on the batch;
 *  - source version rules: invalid version, duplicate feed/package, reused version
 *    with different content and an older version are refused;
 *  - reviewer workflow (new variant / changed restriction): approval without a verified
 *    source cannot turn an unverified restriction into OTC; a reviewer can record a
 *    verified source explicitly;
 *  - a verified classification correction is effective-dated, audited, snapshotted and
 *    leaves the prior sale-line snapshot untouched; the new restriction blocks new sales;
 *  - version history, diff and versioned rollback (a new version; prior versions stay);
 *  - signed/versioned offline `.phup` catalogue package: Ed25519 signature verified,
 *    tampered package refused, provenance/batch/last-verified-date exposed;
 *  - RBAC for import/review/rollback/read.
 */
import { afterEach, describe, expect, it } from 'vitest'
import request from 'supertest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPrivateKey, sign } from 'node:crypto'
import { DEMO, authHeaders, login, makeHarness, type TestHarness } from '../helpers/app'
import { count } from './sales-fixtures'
import { buildSignedUpdatePackage, canonicalUpdateSigningInput, type UpdatePackagePayload } from '../../src/server/services/update-package'
import { MIGRATIONS } from '../../src/server/migrations'
import { CRITICAL_CATALOGUE_FIELDS } from '../../src/server/services/catalogue-history'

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
async function roles(h: TestHarness, names: Array<'owner' | 'pharmacist' | 'cashier' | 'stock'>): Promise<Record<string, Session>> {
  const out: Record<string, Session> = {}
  for (const name of names) {
    const creds = DEMO[name] as readonly [string, string]
    out[name] = await login(h.app, creds[0], creds[1])
  }
  return out
}
const get = (h: TestHarness, s: Session, path: string) => request(h.app).get(path).set(authHeaders(s))
const post = (h: TestHarness, s: Session, path: string, body: Record<string, unknown> = {}) => request(h.app).post(path).set(authHeaders(s)).send(body)
function productBySku(h: TestHarness, sku: string): { id: string; version: number; status: string } | undefined {
  return h.db.prepare('SELECT id, version, status FROM products WHERE sku_code = ?').get(sku) as { id: string; version: number; status: string } | undefined
}
function productId(h: TestHarness, sku: string): string {
  return productBySku(h, sku)!.id
}

/** A complete, verified new-variant record for a manual catalogue feed. */
function newVariantRow(sku: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    skuCode: sku,
    product: {
      name: `Synthetic ${sku}`,
      brand: 'Synthetic Labs',
      genericName: 'Synthetic active ingredient',
      strength: '10 mg',
      dosageForm: 'Tablet',
      route: 'Oral',
      releaseType: 'Immediate',
      manufacturer: 'Synthetic Labs Pvt Ltd',
      packSizeBase: 10,
      packLabel: 'Strip of 10 tablets',
      baseUnitLabel: 'tablet',
      boxesPerCase: 10,
      barcode: null,
      category: 'Synthetic category',
      defaultRack: 'Z-01',
      splittable: true,
    },
    rule: { hsn: '30049099', gstRateBp: 1200, schedule: 'otc', prescriptionRequired: false, classificationVerified: true, source: 'Synthetic regulator list v2026.12', storageClass: 'room' },
    ...overrides,
  }
}

async function cashSale(h: TestHarness, cashier: Session, sku: string, key: string) {
  const product = productId(h, sku)
  const quote = await post(h, cashier, '/api/sales/quote', { items: [{ productId: product, unitCode: 'pack', qtyUnits: 1 }] })
  expect(quote.status, JSON.stringify(quote.body)).toBe(200)
  const total = Number(quote.body.totals.totalPaise)
  const sale = await post(h, cashier, '/api/sales', {
    idempotencyKey: key,
    items: [{ productId: product, unitCode: 'pack', qtyUnits: 1 }],
    tenders: [{ mode: 'cash', amountPaise: total, tenderedPaise: total }],
  })
  return { sale, total, product }
}

describe('MD-05 import: reliable vs unverified data, malformed source rows and per-field provenance', () => {
  it('applies verified data, holds unverified restrictions on the reviewer queue, rejects malformed rows and exposes source/version/last-verified provenance', async () => {
    const h = harness()
    const s = await roles(h, ['owner', 'pharmacist', 'cashier', 'stock'])
    const feed = {
      source: { label: 'Synthetic catalogue feed', ref: 'SYN-FEED-1', version: '2026.12.1', verified: true },
      rows: [
        newVariantRow('NEW-RELIABLE-1'),
        newVariantRow('NEW-UNVERIFIED-1', {
          rule: { hsn: '30049099', gstRateBp: 1200, schedule: 'otc', prescriptionRequired: false, classificationVerified: false, source: null },
        }),
        {
          skuCode: 'DEMO-PARA-650',
          rule: { effectiveFrom: '2026-12-22', hsn: '30049099', gstRateBp: 1800, schedule: 'h', prescriptionRequired: true, classificationVerified: false, source: 'Unverified distributor notice' },
        },
        { skuCode: 'BAD-ROW-1', product: { name: 'Bad' }, rule: { hsn: '12', gstRateBp: 'oops', schedule: 'otc' } },
      ],
    }
    // Cashier/stock clerk cannot import.
    for (const actor of [s.cashier, s.stock]) {
      const forbidden = await post(h, actor, '/api/catalogue/provenance/import', feed)
      expect(forbidden.status).toBe(403)
      expect(forbidden.body.error.code).toBe('FORBIDDEN')
    }

    const imported = await post(h, s.owner, '/api/catalogue/provenance/import', feed)
    expect(imported.status, JSON.stringify(imported.body)).toBe(200)
    const batch = imported.body.batch
    expect(batch).toMatchObject({
      sourceKind: 'manual_feed',
      sourceLabel: 'Synthetic catalogue feed',
      sourceRef: 'SYN-FEED-1',
      sourceVersion: '2026.12.1',
      status: 'partially_applied',
      rowsTotal: 4,
      rowsApplied: 1,
      rowsHeld: 2,
      rowsRejected: 1,
    })
    expect(batch.batchNo).toMatch(/^CB-\d{4}$/)
    expect(batch.reviewCounts).toMatchObject({ pending: 2, approved: 0, rejected: 0 })
    expect(batch.rejectedRows).toHaveLength(1)
    expect(batch.rejectedRows[0]).toMatchObject({ rowNo: 4, skuCode: 'BAD-ROW-1', code: 'MALFORMED_SOURCE_RECORD' })
    expect(batch.rejectedRows[0].errors.join(' ')).toMatch(/hsn|gstRateBp|name|pack/i)

    // Verified reliable variant is live. Unverified new variant / unverified restriction change are NOT applied.
    expect(productBySku(h, 'NEW-RELIABLE-1')).toBeTruthy()
    expect(productBySku(h, 'NEW-UNVERIFIED-1')).toBeUndefined()
    const para650 = productBySku(h, 'DEMO-PARA-650')!
    expect(h.db.prepare('SELECT schedule, gst_rate_bp, classification_verified FROM product_rules WHERE product_id = ? ORDER BY effective_from DESC LIMIT 1').get(para650.id)).toMatchObject({ schedule: 'otc', gst_rate_bp: 1200, classification_verified: 1 })
    expect(productBySku(h, 'BAD-ROW-1')).toBeUndefined()

    // Two pending reviews: the unverified new variant and the changed restriction.
    expect((await get(h, s.cashier, '/api/catalogue/provenance/reviews')).status).toBe(403)
    const reviews = await get(h, s.pharmacist, '/api/catalogue/provenance/reviews?status=pending')
    expect(reviews.status).toBe(200)
    expect(reviews.body.pendingCount).toBe(2)
    expect(reviews.body.items.map((item: { reviewKind: string }) => item.reviewKind).sort()).toEqual(['changed_restriction', 'new_variant'])
    const variantReview = reviews.body.items.find((item: { reviewKind: string }) => item.reviewKind === 'new_variant')
    expect(variantReview.skuCode).toBe('NEW-UNVERIFIED-1')
    expect(variantReview.conflicts.some((c: { field: string }) => c.field === 'classificationVerified')).toBe(true)
    const restrictionReview = reviews.body.items.find((item: { reviewKind: string }) => item.reviewKind === 'changed_restriction')
    expect(restrictionReview.skuCode).toBe('DEMO-PARA-650')
    expect(restrictionReview.proposal.rule.schedule).toBe('h')

    // Per-field provenance on the verified imported variant: every critical field has a source/version/verification.
    const reliableId = productId(h, 'NEW-RELIABLE-1')
    expect((await get(h, s.cashier, '/api/products/NOPE/provenance')).status).toBe(404)
    const prov = await get(h, s.cashier, `/api/products/${reliableId}/provenance`)
    expect(prov.status).toBe(200)
    expect(prov.body.fields).toHaveLength(CRITICAL_CATALOGUE_FIELDS.length)
    const nameField = prov.body.fields.find((f: { field: string }) => f.field === 'name')
    expect(nameField).toMatchObject({ field: 'name', value: 'Synthetic NEW-RELIABLE-1', sourceKind: 'import', sourceLabel: 'Synthetic catalogue feed', sourceVersion: '2026.12.1', verified: true })
    expect(nameField.verifiedAt).toBeTruthy()
    const scheduleField = prov.body.fields.find((f: { field: string }) => f.field === 'schedule')
    expect(scheduleField).toMatchObject({ field: 'schedule', value: 'otc', sourceKind: 'import', sourceLabel: 'Synthetic regulator list v2026.12', sourceVersion: '2026.12.1', verified: true })
    expect(scheduleField.verifiedBy).toBeTruthy()
    expect(scheduleField.verifiedAt).toBeTruthy()
    expect(prov.body.fields.every((f: { sourceLabel: string; sourceKind: string; verifiedAt: string | null }) => Boolean(f.sourceLabel) && Boolean(f.sourceKind) && Boolean(f.verifiedAt))).toBe(true)
    expect(prov.body.lastVerifiedAt).toBeTruthy()
    expect(prov.body.versions).toHaveLength(1)
    expect(prov.body.versions[0]).toMatchObject({ version: 1, changeType: 'created', sourceKind: 'import', sourceVersion: '2026.12.1', batchId: batch.id })
    expect(prov.body.versions[0].sourceLabel).toBe('Synthetic catalogue feed')
    expect(prov.body.currentVersion).toBe(1)

    // Overview exposes last verified date, batches and rejected rows.
    const overview = await get(h, s.cashier, '/api/catalogue/provenance')
    expect(overview.status).toBe(200)
    expect(overview.body.lastVerifiedAt).toBeTruthy()
    expect(overview.body.pendingReviewCount).toBe(2)
    expect(overview.body.batches[0]).toMatchObject({ batchNo: batch.batchNo, status: 'partially_applied' })
    expect(overview.body.batches[0].rejectedRows[0]).toMatchObject({ rowNo: 4, skuCode: 'BAD-ROW-1' })
    expect(overview.body.batches[0].verifiedAt).toBeTruthy()
    expect(overview.body.counts.unverifiedClassificationProducts).toBeGreaterThanOrEqual(1) // seeded unverified classifications remain flagged

    // Restart durability: the batch, review queue, provenance and snapshots survive a DB reopen.
    const dir = h.dir
    h.close({ keepData: true })
    const h2 = makeHarness({ dataDir: dir, seed: false })
    cleanups.push(h2.close)
    expect(count(h2.db, 'SELECT COUNT(*) FROM catalogue_import_batches')).toBe(1)
    expect(count(h2.db, "SELECT COUNT(*) FROM catalogue_review_items WHERE status = 'pending'")).toBe(2)
    expect(count(h2.db, "SELECT COUNT(*) FROM catalogue_field_provenance WHERE product_id = ? AND verified = 1", reliableId)).toBe(CRITICAL_CATALOGUE_FIELDS.length)
    expect(count(h2.db, 'SELECT COUNT(*) FROM catalogue_product_versions WHERE product_id = ?', reliableId)).toBe(1)
    const reopened = await login(h2.app, ...(DEMO.owner as readonly [string, string]))
    const reopenedProv = await get(h2, reopened, `/api/products/${reliableId}/provenance`)
    expect(reopenedProv.body.fields.find((f: { field: string }) => f.field === 'schedule')).toMatchObject({ value: 'otc', verified: true })
  })
})

describe('MD-05 source version guards and malformed-only batches', () => {
  it('rejects an invalid version, a duplicate feed, reused-version content and an older version; malformed-only batches are rejected and retained', async () => {
    const h = harness()
    const s = await roles(h, ['owner', 'cashier'])
    const rows = [newVariantRow('VER-OK-1')]
    const feed = { source: { label: 'Synthetic feed', ref: 'SYN-VER-1', version: '2026.12.1', verified: true }, rows }
    const first = await post(h, s.owner, '/api/catalogue/provenance/import', feed)
    expect(first.status, JSON.stringify(first.body)).toBe(200)
    expect(first.body.batch.status).toBe('applied')
    expect(productBySku(h, 'VER-OK-1')).toBeTruthy()
    const productCountBefore = count(h.db, 'SELECT COUNT(*) FROM products')

    // Exact duplicate delivery of the same source version+content.
    const duplicate = await post(h, s.owner, '/api/catalogue/provenance/import', feed)
    expect(duplicate.status).toBe(409)
    expect(duplicate.body.error.code).toBe('DUPLICATE_CATALOGUE_FEED')
    expect(duplicate.body.error.details).toMatchObject({ batchId: first.body.batch.id })

    // Same source version re-used for different content.
    const reused = await post(h, s.owner, '/api/catalogue/provenance/import', { ...feed, rows: [newVariantRow('VER-OK-2')] })
    expect(reused.status).toBe(409)
    expect(reused.body.error.code).toBe('CATALOGUE_VERSION_CONFLICT')

    // Older version for the same source ref.
    const older = await post(h, s.owner, '/api/catalogue/provenance/import', { ...feed, source: { ...feed.source, version: '2026.10.0' }, rows: [newVariantRow('VER-OLD-1')] })
    expect(older.status).toBe(409)
    expect(older.body.error.code).toBe('CATALOGUE_VERSION_NOT_NEWER')

    // Invalid version string.
    const invalid = await post(h, s.owner, '/api/catalogue/provenance/import', { ...feed, source: { ...feed.source, ref: 'SYN-VER-2', version: 'v1' }, rows: [newVariantRow('VER-BAD-VER-1')] })
    expect(invalid.status).toBe(400)
    expect(invalid.body.error.code).toBe('INVALID_CATALOGUE_VERSION')
    expect(productBySku(h, 'VER-BAD-VER-1')).toBeUndefined()

    // A newer version whose only row is malformed: batch is recorded as rejected; nothing is created, the row is retained.
    const malformed = await post(h, s.owner, '/api/catalogue/provenance/import', {
      source: { label: 'Synthetic feed', ref: 'SYN-VER-1', version: '2026.12.2', verified: true },
      rows: [{ skuCode: 'ONLY-BAD-1', product: { name: 'X' }, rule: { hsn: '12', gstRateBp: 0, schedule: 'otc' } }],
    })
    expect(malformed.status, JSON.stringify(malformed.body)).toBe(200)
    expect(malformed.body.batch).toMatchObject({ status: 'rejected', rowsTotal: 1, rowsApplied: 0, rowsHeld: 0, rowsRejected: 1 })
    expect(malformed.body.batch.rejectedRows[0]).toMatchObject({ rowNo: 1, skuCode: 'ONLY-BAD-1', code: 'MALFORMED_SOURCE_RECORD' })
    expect(malformed.body.batch.reviewCounts).toMatchObject({ pending: 0 })
    expect(productBySku(h, 'ONLY-BAD-1')).toBeUndefined()
    expect(count(h.db, 'SELECT COUNT(*) FROM products')).toBe(productCountBefore)

    // Batch history/detail still exposes the rejected row after the fact.
    const detail = await get(h, s.cashier, `/api/catalogue/provenance/batches/${malformed.body.batch.id}`)
    expect(detail.status).toBe(200)
    expect(detail.body.batch.status).toBe('rejected')
    expect(detail.body.batch.rejectedRows[0].errors.length).toBeGreaterThan(0)
    expect(detail.body.reviews).toHaveLength(0)
    const batches = await get(h, s.cashier, '/api/catalogue/provenance/batches')
    expect(batches.body.total).toBe(2)
    expect((await get(h, s.cashier, '/api/catalogue/provenance/batches/NOPE')).status).toBe(404)

    // A later, valid newer version of the same feed still applies.
    const next = await post(h, s.owner, '/api/catalogue/provenance/import', { source: { label: 'Synthetic feed', ref: 'SYN-VER-1', version: '2026.12.3', verified: true }, rows: [newVariantRow('VER-OK-3')] })
    expect(next.status, JSON.stringify(next.body)).toBe(200)
    expect(next.body.batch.status).toBe('applied')
    expect(productBySku(h, 'VER-OK-3')).toBeTruthy()
  })
})

describe('MD-05 reviewer workflow, approved classification correction, prior sale snapshot and version rollback', () => {
  it('never approves an unverified restriction as OTC; a verified correction takes effect, preserves the prior sale snapshot, and can be rolled back as a new version', async () => {
    const h = harness()
    const s = await roles(h, ['owner', 'pharmacist', 'cashier'])
    const feed = {
      source: { label: 'Synthetic review feed', ref: 'SYN-MD05-REVIEW', version: '1.0.0', verified: true },
      rows: [
        newVariantRow('REVIEW-UNVERIFIED-1', { rule: { hsn: '30049099', gstRateBp: 1200, schedule: 'otc', prescriptionRequired: false, classificationVerified: false, source: null } }),
        { skuCode: 'DEMO-PARA-500', rule: { effectiveFrom: '2026-12-22', hsn: '30049099', gstRateBp: 1800, schedule: 'h', prescriptionRequired: true, classificationVerified: false, source: null } },
      ],
    }
    const imported = await post(h, s.owner, '/api/catalogue/provenance/import', feed)
    expect(imported.status, JSON.stringify(imported.body)).toBe(200)
    expect(imported.body.batch).toMatchObject({ status: 'awaiting_review', rowsApplied: 0, rowsHeld: 2, rowsRejected: 0 })
    const batchId = imported.body.batch.id as string
    const reviews = (await get(h, s.pharmacist, '/api/catalogue/provenance/reviews?status=pending')).body.items as Array<Record<string, any>>
    const variantReview = reviews.find((item) => item.skuCode === 'REVIEW-UNVERIFIED-1')!
    const restrictionReview = reviews.find((item) => item.skuCode === 'DEMO-PARA-500')!

    // Cashier cannot decide reviews.
    expect((await post(h, s.cashier, `/api/catalogue/provenance/reviews/${variantReview.id}/approve`, {})).status).toBe(403)
    expect((await post(h, s.cashier, `/api/catalogue/provenance/reviews/${restrictionReview.id}/reject`, { reason: 'no' })).status).toBe(403)

    // Approving the unverified NEW VARIANT (without a verified source) creates it with an unverified, Rx-only rule — never OTC.
    const variantApproved = await post(h, s.pharmacist, `/api/catalogue/provenance/reviews/${variantReview.id}/approve`, { note: 'Variant accepted; classification remains unverified' })
    expect(variantApproved.status, JSON.stringify(variantApproved.body)).toBe(200)
    expect(variantApproved.body).toMatchObject({ productCreated: true, ruleApplied: true, heldClassification: true })
    const variantId = productBySku(h, 'REVIEW-UNVERIFIED-1')!.id
    expect(variantApproved.body.appliedProductId).toBe(variantId)
    const variantRule = h.db.prepare('SELECT schedule, prescription_required, classification_verified, source FROM product_rules WHERE product_id = ?').get(variantId) as Record<string, any>
    expect(variantRule).toMatchObject({ schedule: 'unverified', prescription_required: 1, classification_verified: 0 })
    const variantProv = (await get(h, s.cashier, `/api/products/${variantId}/provenance`)).body
    expect(variantProv.fields.find((f: { field: string }) => f.field === 'schedule')).toMatchObject({ value: 'unverified', verified: false })
    expect(variantProv.fields.find((f: { field: string }) => f.field === 'classificationVerified')).toMatchObject({ value: false, verified: false })
    // The unverified variant cannot be dispensed as OTC.
    const blockedQuote = await post(h, s.cashier, '/api/sales/quote', { items: [{ productId: variantId, unitCode: 'pack', qtyUnits: 1 }] })
    expect(blockedQuote.status).toBe(409)
    expect(blockedQuote.body.error.code).toBe('CLASSIFICATION_UNVERIFIED')

    // Approving the unverified classification CHANGE without a source is refused; the review stays pending and the rule unchanged.
    const noVerify = await post(h, s.pharmacist, `/api/catalogue/provenance/reviews/${restrictionReview.id}/approve`, { note: 'Try without source' })
    expect(noVerify.status).toBe(409)
    expect(noVerify.body.error.code).toBe('CLASSIFICATION_VERIFICATION_REQUIRED')
    const stillPending = (await get(h, s.pharmacist, '/api/catalogue/provenance/reviews?status=pending')).body.items as Array<Record<string, any>>
    expect(stillPending.some((item) => item.id === restrictionReview.id)).toBe(true)
    const para500 = productId(h, 'DEMO-PARA-500')
    expect(h.db.prepare('SELECT schedule, gst_rate_bp FROM product_rules WHERE product_id = ? AND effective_from <= ? AND (effective_to IS NULL OR effective_to >= ?)').get(para500, '2026-12-22', '2026-12-22')).toMatchObject({ schedule: 'otc', gst_rate_bp: 1200 })

    // A prior OTC sale snapshot is recorded before the restriction changes.
    const prior = await cashSale(h, s.cashier, 'DEMO-PARA-500', 'md05-prior-otc-sale')
    expect(prior.sale.status, JSON.stringify(prior.sale.body)).toBe(200)
    const priorSaleId = prior.sale.body.sale.id as string
    expect(h.db.prepare('SELECT schedule FROM sale_lines WHERE sale_id = ?').get(priorSaleId)).toMatchObject({ schedule: 'otc' })
    const priorSnapshot = JSON.parse((h.db.prepare('SELECT product_snapshot_json FROM sale_lines WHERE sale_id = ?').get(priorSaleId) as { product_snapshot_json: string }).product_snapshot_json)
    expect(priorSnapshot.schedule).toBe('otc')

    // Reviewer records the verified source: the correction becomes effective today, audited and versioned.
    const verifiedAt = '2026-12-22T10:00:00.000Z'
    const approved = await post(h, s.pharmacist, `/api/catalogue/provenance/reviews/${restrictionReview.id}/approve`, {
      note: 'Verified against the synthetic Gazette correction; schedule H with prescription only',
      classificationVerified: true,
      source: 'Synthetic Gazette correction 2026-12-22',
      verifiedAt,
    })
    expect(approved.status, JSON.stringify(approved.body)).toBe(200)
    expect(approved.body).toMatchObject({ ruleApplied: true, productVersion: 2, heldClassification: false })
    expect(approved.body.review).toMatchObject({ status: 'approved', decisionBy: expect.any(String), appliedProductId: para500 })

    const rules = await get(h, s.cashier, `/api/products/${para500}/rules`)
    expect(rules.body.items).toHaveLength(2)
    const oldRule = rules.body.items.find((r: { effectiveFrom: string }) => r.effectiveFrom === '2020-01-01')
    expect(oldRule).toMatchObject({ schedule: 'otc', effectiveTo: '2026-12-21' })
    const newRule = rules.body.items.find((r: { effectiveFrom: string }) => r.effectiveFrom === '2026-12-22')
    expect(newRule).toMatchObject({ schedule: 'h', prescriptionRequired: true, gstRateBp: 1800, classificationVerified: true, source: 'Synthetic Gazette correction 2026-12-22', verifiedAt })
    expect(rules.body.current).toMatchObject({ schedule: 'h', classificationVerified: true, source: 'Synthetic Gazette correction 2026-12-22' })

    // Audit trail: the correction records the previous rule and the new rule with actor/reason/source.
    const correctionAudit = h.db.prepare("SELECT * FROM audit_events WHERE action = 'catalog.rule.corrected' AND entity_id = ? ORDER BY created_at DESC LIMIT 1").get(para500) as Record<string, any>
    expect(correctionAudit).toBeTruthy()
    expect(JSON.parse(correctionAudit.before_json)).toMatchObject({ closedPreviousRule: { schedule: 'otc', effectiveTo: '2026-12-21' } })
    expect(JSON.parse(correctionAudit.after_json).rule).toMatchObject({ schedule: 'h', classificationVerified: true, source: 'Synthetic Gazette correction 2026-12-22' })
    expect(correctionAudit.reason).toContain('synthetic Gazette correction')
    expect(correctionAudit.actor_user_id).toBeTruthy()
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'catalogue.review.approved' AND entity_id = ?", restrictionReview.id)).toBe(1)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'catalogue.review.approved'")).toBe(2)

    // Provenance: classification fields now verified by the reviewer's source; product fields keep their earlier source.
    const prov = (await get(h, s.cashier, `/api/products/${para500}/provenance`)).body
    const scheduleField = prov.fields.find((f: { field: string }) => f.field === 'schedule')
    expect(scheduleField).toMatchObject({ field: 'schedule', value: 'h', sourceKind: 'correction', sourceLabel: 'Synthetic Gazette correction 2026-12-22', sourceVersion: '1.0.0', verified: true })
    expect(scheduleField.verifiedAt).toBe(verifiedAt)
    expect(scheduleField.batchId).toBe(batchId)
    expect(prov.lastVerifiedAt).toBe(verifiedAt)
    expect(prov.versions.map((v: { version: number; changeType: string }) => [v.version, v.changeType])).toEqual([[2, 'classification_corrected'], [1, 'baseline']])
    expect(prov.versions[0]).toMatchObject({ sourceKind: 'correction', sourceVersion: '1.0.0', batchId, restoredFromVersion: null })
    expect(prov.versions[0].changedFields).toEqual(expect.arrayContaining(['rules[2020-01-01].effectiveTo', 'rules[2026-12-22]']))
    const nameField = prov.fields.find((f: { field: string }) => f.field === 'name')
    expect(nameField).toMatchObject({ value: 'Demo Para 500', sourceKind: 'existing_record' })
    expect((await get(h, s.cashier, `/api/products/${para500}/versions/2?compareTo=1`)).body.version.diff).toEqual(expect.arrayContaining([expect.objectContaining({ path: 'rules[2026-12-22]', before: null }), expect.objectContaining({ path: 'rules[2020-01-01].effectiveTo', before: null, after: '2026-12-21' })]))
    expect((await get(h, s.cashier, `/api/products/${para500}/versions/99`)).status).toBe(404)

    // New sales now require a prescription; the prior sale snapshot and its recorded classification are untouched.
    const nowSale = await cashSale(h, s.cashier, 'DEMO-PARA-500', 'md05-post-correction-sale')
    expect(nowSale.sale.status).toBe(409)
    expect(nowSale.sale.body.error.code).toBe('RX_REQUIRED')
    expect(h.db.prepare('SELECT schedule FROM sale_lines WHERE sale_id = ?').get(priorSaleId)).toMatchObject({ schedule: 'otc' })
    const priorSaleDetail = await get(h, s.cashier, `/api/sales/${priorSaleId}`)
    expect(priorSaleDetail.status).toBe(200)
    const priorSaleSnapshotAfter = JSON.parse((h.db.prepare('SELECT product_snapshot_json FROM sale_lines WHERE sale_id = ?').get(priorSaleId) as { product_snapshot_json: string }).product_snapshot_json)
    expect(priorSaleSnapshotAfter.schedule).toBe('otc')
    expect(priorSaleDetail.body.sale.status).toBe('posted')

    // Version rollback (owner only) restores v1 OTC as a NEW version 3; v2 remains in history.
    expect((await post(h, s.pharmacist, `/api/products/${para500}/versions/1/rollback`, { reason: 'not allowed' })).status).toBe(403)
    expect((await post(h, s.cashier, `/api/products/${para500}/versions/1/rollback`, { reason: 'not allowed' })).status).toBe(403)
    expect((await post(h, s.owner, `/api/products/${para500}/versions/1/rollback`, {})).status).toBe(400)
    expect((await post(h, s.owner, `/api/products/${para500}/versions/2/rollback`, { reason: 'current target' })).status).toBe(409)
    const rolled = await post(h, s.owner, `/api/products/${para500}/versions/1/rollback`, { reason: 'Correction was based on a superseded synthetic notice; restore verified OTC classification' })
    expect(rolled.status, JSON.stringify(rolled.body)).toBe(200)
    expect(rolled.body).toMatchObject({ previousVersion: 2, newVersion: 3, restoredFromVersion: 1 })
    expect(rolled.body.diff).toEqual(expect.arrayContaining([expect.objectContaining({ path: 'rules[2020-01-01].effectiveTo', before: '2026-12-21', after: null }), expect.objectContaining({ path: 'rules[2026-12-22]', before: expect.anything(), after: null })]))
    expect(rolled.body.provenance.versions.map((v: { version: number; changeType: string }) => [v.version, v.changeType])).toEqual([[3, 'rollback'], [2, 'classification_corrected'], [1, 'baseline']])
    expect(rolled.body.provenance.versions[0]).toMatchObject({ sourceKind: 'rollback', sourceVersion: '1', restoredFromVersion: 1 })
    const storeCfg = h.db.prepare('SELECT business_date FROM stores LIMIT 1').get() as { business_date: string }
    expect(h.db.prepare('SELECT schedule, classification_verified, source FROM product_rules WHERE product_id = ? AND effective_from <= ? AND (effective_to IS NULL OR effective_to >= ?)').get(para500, storeCfg.business_date, storeCfg.business_date)).toMatchObject({ schedule: 'otc', classification_verified: 1 })
    expect((await get(h, s.cashier, `/api/products/${para500}/provenance`)).body.fields.find((f: { field: string }) => f.field === 'schedule')).toMatchObject({ value: 'otc', sourceKind: 'rollback', sourceLabel: 'Rollback to version 1', verified: true })
    expect((await get(h, s.cashier, `/api/products/${para500}/versions/2`)).body.version.snapshot.rules.some((r: { schedule: string }) => r.schedule === 'h')).toBe(true)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'catalogue.version.rolled_back' AND entity_id = ?", para500)).toBe(1)
    // OTC classification is restored, so a fresh sale works again; the earlier void/restriction never rewrote history.
    const restoredSale = await cashSale(h, s.cashier, 'DEMO-PARA-500', 'md05-post-rollback-sale')
    expect(restoredSale.sale.status, JSON.stringify(restoredSale.sale.body)).toBe(200)
    expect(h.db.prepare('SELECT schedule FROM sale_lines WHERE sale_id = ?').get(priorSaleId)).toMatchObject({ schedule: 'otc' })

    // Version snapshots and decided review rows are append-only evidence at the DB level.
    expect(() => h.db.prepare("UPDATE catalogue_product_versions SET reason = 'tampered' WHERE product_id = ? AND version = 2").run(para500)).toThrow()
    expect(() => h.db.prepare('DELETE FROM catalogue_product_versions WHERE product_id = ? AND version = 2').run(para500)).toThrow()
    expect(() => h.db.prepare("UPDATE catalogue_review_items SET status = 'pending' WHERE id = ?").run(restrictionReview.id)).toThrow()

    // A second batch: reject an unverified new variant with a mandatory reason; nothing is created.
    const second = await post(h, s.owner, '/api/catalogue/provenance/import', {
      source: { label: 'Synthetic review feed', ref: 'SYN-MD05-REVIEW', version: '1.1.0', verified: true },
      rows: [newVariantRow('REJECT-ME-1', { rule: { hsn: '30049099', gstRateBp: 1200, schedule: 'otc', classificationVerified: false, source: null } })],
    })
    expect(second.status, JSON.stringify(second.body)).toBe(200)
    expect(second.body.batch.status).toBe('awaiting_review')
    const rejectReview = second.body.reviews[0]
    expect((await post(h, s.pharmacist, `/api/catalogue/provenance/reviews/${rejectReview.id}/reject`, {})).status).toBe(400)
    const rejected = await post(h, s.pharmacist, `/api/catalogue/provenance/reviews/${rejectReview.id}/reject`, { reason: 'Source could not be verified; do not list this variant' })
    expect(rejected.status, JSON.stringify(rejected.body)).toBe(200)
    expect(rejected.body.review).toMatchObject({ status: 'rejected', decisionNote: 'Source could not be verified; do not list this variant' })
    expect(rejected.body.batch).toMatchObject({ status: 'rejected', rowsApplied: 0, rowsHeld: 0, rowsRejected: 1 })
    expect(productBySku(h, 'REJECT-ME-1')).toBeUndefined()
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'catalogue.review.rejected' AND entity_id = ?", rejectReview.id)).toBe(1)
    expect((await post(h, s.pharmacist, `/api/catalogue/provenance/reviews/${rejectReview.id}/approve`, {})).status).toBe(409)
  })
})

describe('MD-05 signed/versioned offline catalogue package (SYS-15 envelope)', () => {
  const PRIVATE_KEY = readFileSync(join(process.cwd(), 'tests/fixtures/updates/synthetic-vendor-private-key.pem'), 'utf8')
  const SCHEMA = MIGRATIONS.length
  const verifiedProduct = (sku: string): any => {
    const row = newVariantRow(sku)
    return {
      ...(row.product as Record<string, unknown>),
      skuCode: sku,
      provenance: {
        verified: true,
        source: 'Synthetic vendor catalogue',
        sourceRef: 'poc-cat-md05',
        version: '1.0.0',
        fieldSources: { name: { source: 'Synthetic vendor catalogue', version: '1.0.0', verified: true } },
      },
      rule: { effectiveFrom: '2026-12-22', ...(row.rule as Record<string, unknown>), source: 'Synthetic vendor SmPC 2026.12' },
    }
  }
  const unverifiedProduct = (sku: string): any => {
    const row = newVariantRow(sku)
    return {
      ...(row.product as Record<string, unknown>),
      skuCode: sku,
      provenance: { verified: false, source: 'Unverified vendor listing' },
      rule: { effectiveFrom: '2026-12-22', hsn: '30049099', gstRateBp: 1200, schedule: 'otc', prescriptionRequired: false, classificationVerified: false, source: null },
    }
  }
  const basePayload = (overrides: Partial<UpdatePackagePayload> = {}): UpdatePackagePayload => ({
    packageId: 'poc-cat-md05',
    version: '1.0.0',
    kind: 'catalogue',
    vendor: 'Synthetic Vendor',
    createdAt: '2026-12-22T08:00:00.000Z',
    releaseNotes: 'Synthetic MD-05 signed catalogue package for deterministic tests',
    compatibility: { minAppVersion: '0.1.0', minSchemaVersion: SCHEMA, targetSchemaVersion: SCHEMA },
    migrations: [],
    catalogue: {
      products: [verifiedProduct('PKG-VARIANT-1'), unverifiedProduct('PKG-UNVERIFIED-1')],
      rules: [{ skuCode: 'DEMO-PARA-650', rule: { effectiveFrom: '2027-01-01', hsn: '30049099', gstRateBp: 1800, schedule: 'h', prescriptionRequired: true, classificationVerified: true, source: 'Synthetic vendor update 2027', storageClass: 'room' } }],
    },
    ...overrides,
  })
  const rawSignedPayload = (payload: Record<string, unknown>): Buffer => {
    const unsigned = { format: 'pharmacy-update-package', formatVersion: 1, algorithm: 'ed25519', keyId: 'poc-vendor-2026', payload }
    const signature = sign(null, canonicalUpdateSigningInput(unsigned as never), createPrivateKey(PRIVATE_KEY)).toString('base64')
    return Buffer.from(JSON.stringify({ ...unsigned, signature }), 'utf8')
  }

  it('verifies the signature and compatibility, applies verified rows, holds unverified rows, and refuses tampered/duplicate/stale/invalid-version packages', async () => {
    const h = harness()
    const s = await roles(h, ['owner', 'pharmacist', 'cashier'])
    const work = mkdtempSync(join(tmpdir(), 'pharmacy-md05-pkg-'))
    cleanups.push(() => rmSync(work, { recursive: true, force: true }))
    const write = (name: string, bytes: Buffer): string => {
      const file = join(work, name)
      writeFileSync(file, bytes)
      return file
    }
    const built = buildSignedUpdatePackage(basePayload(), PRIVATE_KEY)
    const packagePath = write('catalogue-1.0.0.phup', built.buffer)

    // Non-owners cannot import a signed catalogue package.
    expect((await post(h, s.pharmacist, '/api/catalogue/provenance/import-package', { packagePath })).status).toBe(403)
    expect((await post(h, s.cashier, '/api/catalogue/provenance/import-package', { packagePath })).status).toBe(403)

    const imported = await post(h, s.owner, '/api/catalogue/provenance/import-package', { packagePath })
    expect(imported.status, JSON.stringify(imported.body)).toBe(200)
    const batch = imported.body.batch
    expect(batch).toMatchObject({
      sourceKind: 'signed_package',
      sourceLabel: 'Synthetic Vendor',
      sourceRef: 'poc-cat-md05',
      packageId: 'poc-cat-md05',
      packageVersion: '1.0.0',
      sourceVersion: '1.0.0',
      packageSha256: built.packageSha256,
      contentHash: built.packageSha256,
      status: 'partially_applied',
      rowsTotal: 3,
      rowsApplied: 2,
      rowsHeld: 1,
      rowsRejected: 0,
    })
    expect(batch.reviewCounts).toMatchObject({ pending: 1, approved: 0, rejected: 0 })
    expect(batch.verifiedAt).toBeTruthy()

    // Verified package product: created with signed_package provenance, source ref/version and a v1 snapshot.
    const pkgVariant = productBySku(h, 'PKG-VARIANT-1')!
    expect(pkgVariant).toBeTruthy()
    const pkgProv = (await get(h, s.cashier, `/api/products/${pkgVariant.id}/provenance`)).body
    expect(pkgProv.fields.find((f: { field: string }) => f.field === 'name')).toMatchObject({ value: 'Synthetic PKG-VARIANT-1', sourceKind: 'signed_package', sourceLabel: 'Synthetic vendor catalogue', sourceVersion: '1.0.0', sourceRef: 'poc-cat-md05', verified: true })
    expect(pkgProv.fields.find((f: { field: string }) => f.field === 'schedule')).toMatchObject({ value: 'otc', sourceKind: 'signed_package', sourceLabel: 'Synthetic vendor SmPC 2026.12', sourceVersion: '1.0.0', verified: true })
    expect(pkgProv.versions).toHaveLength(1)
    expect(pkgProv.versions[0]).toMatchObject({ version: 1, changeType: 'created', sourceKind: 'signed_package', sourceVersion: '1.0.0', batchId: batch.id })
    expect(pkgProv.lastVerifiedAt).toBeTruthy()

    // Unverified package product is NOT created; it is queued for the reviewer.
    expect(productBySku(h, 'PKG-UNVERIFIED-1')).toBeUndefined()
    const pendingReviews = (await get(h, s.pharmacist, `/api/catalogue/provenance/reviews?status=pending&batchId=${batch.id}`)).body.items as Array<Record<string, any>>
    expect(pendingReviews).toHaveLength(1)
    expect(pendingReviews[0]).toMatchObject({ skuCode: 'PKG-UNVERIFIED-1', reviewKind: 'new_variant' })
    expect(pendingReviews[0].conflicts.some((c: { field: string }) => c.field === 'classificationVerified')).toBe(true)

    // A verified future-dated classification update for an existing product is added effective 2027-01-01.
    const para650 = productId(h, 'DEMO-PARA-650')
    const today = await get(h, s.cashier, `/api/products/${para650}/rules?asOf=2026-12-22`)
    expect(today.body.current).toMatchObject({ schedule: 'otc', gstRateBp: 1200 })
    const future = await get(h, s.cashier, `/api/products/${para650}/rules?asOf=2027-01-02`)
    expect(future.body.current).toMatchObject({ schedule: 'h', gstRateBp: 1800, prescriptionRequired: true, classificationVerified: true, source: 'Synthetic vendor update 2027' })
    expect(future.body.items).toHaveLength(2)
    const updatedProv = (await get(h, s.cashier, `/api/products/${para650}/provenance`)).body
    // Today's schedule is still OTC and keeps its prior source; the verified 2027 rule carries the signed source on the rule/snapshot.
    expect(updatedProv.fields.find((f: { field: string }) => f.field === 'schedule')).toMatchObject({ value: 'otc', sourceKind: 'existing_record', sourceLabel: 'synthetic fixture', verified: true })
    expect(updatedProv.lastVerifiedAt).toBeTruthy()
    expect(updatedProv.versions.map((v: { version: number; changeType: string }) => [v.version, v.changeType])).toEqual([[2, 'classification_added'], [1, 'baseline']])
    expect(updatedProv.versions[0].changedFields).toEqual(expect.arrayContaining(['rules[2027-01-01]']))

    // Tampered package (payload edited after signing) is refused and adds nothing.
    const tampered = JSON.parse(built.buffer.toString('utf8'))
    tampered.payload.releaseNotes = 'Tampered release notes'
    const tamperedPath = write('tampered.phup', Buffer.from(JSON.stringify(tampered), 'utf8'))
    const tamperedRes = await post(h, s.owner, '/api/catalogue/provenance/import-package', { packagePath: tamperedPath })
    expect(tamperedRes.status).toBe(409)
    expect(tamperedRes.body.error.code).toBe('SIGNATURE_INVALID')
    expect(count(h.db, 'SELECT COUNT(*) FROM catalogue_import_batches')).toBe(1)

    // Invalid package version (semver) and a malformed catalogue row are refused by the strict package schema.
    const invalidVersionPath = write('invalid-version.phup', rawSignedPayload({ ...basePayload(), version: '1.0' } as unknown as Record<string, unknown>))
    const invalidVersion = await post(h, s.owner, '/api/catalogue/provenance/import-package', { packagePath: invalidVersionPath })
    expect(invalidVersion.status).toBe(422)
    expect(invalidVersion.body.error.code).toBe('PACKAGE_INVALID')
    const malformedPayload = basePayload({ packageId: 'poc-cat-malformed' })
    const malformedProduct = { ...(malformedPayload.catalogue!.products![0] as Record<string, unknown>) }
    delete malformedProduct.packLabel
    const malformedPath = write('malformed.phup', rawSignedPayload({ ...malformedPayload, catalogue: { products: [malformedProduct], rules: [] } } as unknown as Record<string, unknown>))
    const malformed = await post(h, s.owner, '/api/catalogue/provenance/import-package', { packagePath: malformedPath })
    expect(malformed.status).toBe(422)
    expect(malformed.body.error.code).toBe('PACKAGE_INVALID')
    expect(count(h.db, 'SELECT COUNT(*) FROM catalogue_import_batches')).toBe(1)

    // Exact duplicate package → refused (already received).
    const duplicate = await post(h, s.owner, '/api/catalogue/provenance/import-package', { packagePath })
    expect(duplicate.status).toBe(409)
    expect(duplicate.body.error.code).toBe('DUPLICATE_CATALOGUE_PACKAGE')
    expect(count(h.db, 'SELECT COUNT(*) FROM catalogue_import_batches')).toBe(1)

    // Same package id + version but different content → version conflict; older version → not newer.
    const sameVersionPayload = basePayload({ releaseNotes: 'Different content under the same package version', catalogue: { products: [verifiedProduct('PKG-OTHER-1')], rules: [] } })
    const sameVersionPath = write('same-version.phup', buildSignedUpdatePackage(sameVersionPayload, PRIVATE_KEY).buffer)
    const sameVersion = await post(h, s.owner, '/api/catalogue/provenance/import-package', { packagePath: sameVersionPath })
    expect(sameVersion.status).toBe(409)
    expect(sameVersion.body.error.code).toBe('CATALOGUE_VERSION_CONFLICT')
    const stalePayload = basePayload({ version: '0.9.0', catalogue: { products: [verifiedProduct('PKG-STALE-1')], rules: [] } })
    const stalePath = write('stale.phup', buildSignedUpdatePackage(stalePayload, PRIVATE_KEY).buffer)
    const stale = await post(h, s.owner, '/api/catalogue/provenance/import-package', { packagePath: stalePath })
    expect(stale.status).toBe(409)
    expect(stale.body.error.code).toBe('CATALOGUE_VERSION_NOT_NEWER')
    expect(productBySku(h, 'PKG-OTHER-1')).toBeUndefined()
    expect(productBySku(h, 'PKG-STALE-1')).toBeUndefined()
    expect(count(h.db, 'SELECT COUNT(*) FROM catalogue_import_batches')).toBe(1)

    // A newer version of the same package is accepted; the reviewer can verify and approve the held variant with an explicit source.
    const newerPayload = basePayload({ version: '1.1.0', releaseNotes: 'Synthetic 1.1.0 package with a new verified variant', catalogue: { products: [verifiedProduct('PKG-VARIANT-2')], rules: [] } })
    const newerPath = write('catalogue-1.1.0.phup', buildSignedUpdatePackage(newerPayload, PRIVATE_KEY).buffer)
    const newer = await post(h, s.owner, '/api/catalogue/provenance/import-package', { packagePath: newerPath })
    expect(newer.status, JSON.stringify(newer.body)).toBe(200)
    expect(newer.body.batch).toMatchObject({ packageVersion: '1.1.0', status: 'applied', rowsApplied: 1, rowsHeld: 0 })
    expect(productBySku(h, 'PKG-VARIANT-2')).toBeTruthy()

    const verifiedReview = await post(h, s.pharmacist, `/api/catalogue/provenance/reviews/${pendingReviews[0].id}/approve`, {
      note: 'Vendor SmPC and synthetic regulator list both checked',
      classificationVerified: true,
      source: 'Synthetic vendor SmPC verified by pharmacist',
      verifiedAt: '2026-12-22T11:00:00.000Z',
    })
    expect(verifiedReview.status, JSON.stringify(verifiedReview.body)).toBe(200)
    expect(verifiedReview.body).toMatchObject({ productCreated: true, ruleApplied: true, heldClassification: false })
    const heldVariant = productBySku(h, 'PKG-UNVERIFIED-1')!
    expect(heldVariant).toBeTruthy()
    expect(h.db.prepare('SELECT schedule, prescription_required, classification_verified, source, verified_at FROM product_rules WHERE product_id = ?').get(heldVariant.id)).toMatchObject({
      schedule: 'otc', prescription_required: 0, classification_verified: 1, source: 'Synthetic vendor SmPC verified by pharmacist', verified_at: '2026-12-22T11:00:00.000Z',
    })
    const heldProv = (await get(h, s.cashier, `/api/products/${heldVariant.id}/provenance`)).body
    expect(heldProv.fields.find((f: { field: string }) => f.field === 'classificationVerified')).toMatchObject({ value: true, verified: true, verifiedAt: '2026-12-22T11:00:00.000Z' })
    expect(heldProv.lastVerifiedAt).toBe('2026-12-22T11:00:00.000Z')
    const firstBatchAfter = (await get(h, s.cashier, `/api/catalogue/provenance/batches/${batch.id}`)).body.batch
    expect(firstBatchAfter).toMatchObject({ status: 'applied', rowsApplied: 3, rowsHeld: 0, rowsRejected: 0 })

    // Overview: both signed batches + the last verified date are visible; rejected rows are retained per batch.
    const overview = (await get(h, s.cashier, '/api/catalogue/provenance')).body
    expect(overview.pendingReviewCount).toBe(0)
    expect(overview.totalBatches).toBe(2)
    expect(overview.lastVerifiedAt).toBe('2026-12-22T11:00:00.000Z')
    expect(overview.batches.map((b: { packageVersion: string }) => b.packageVersion).sort()).toEqual(['1.0.0', '1.1.0'])
    expect(overview.batches.every((b: { rejectedRows: unknown[] }) => Array.isArray(b.rejectedRows))).toBe(true)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'catalogue.import.received'")).toBe(2)
  })
})
