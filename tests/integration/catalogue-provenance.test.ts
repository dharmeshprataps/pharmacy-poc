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
    const verifiedAt = '2026-12-22T09:00:00.000Z'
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
      verifiedAt: '2026-12-22T09:00:00.000Z',
    })
    expect(verifiedReview.status, JSON.stringify(verifiedReview.body)).toBe(200)
    expect(verifiedReview.body).toMatchObject({ productCreated: true, ruleApplied: true, heldClassification: false })
    const heldVariant = productBySku(h, 'PKG-UNVERIFIED-1')!
    expect(heldVariant).toBeTruthy()
    expect(h.db.prepare('SELECT schedule, prescription_required, classification_verified, source, verified_at FROM product_rules WHERE product_id = ?').get(heldVariant.id)).toMatchObject({
      schedule: 'otc', prescription_required: 0, classification_verified: 1, source: 'Synthetic vendor SmPC verified by pharmacist', verified_at: '2026-12-22T09:00:00.000Z',
    })
    const heldProv = (await get(h, s.cashier, `/api/products/${heldVariant.id}/provenance`)).body
    expect(heldProv.fields.find((f: { field: string }) => f.field === 'classificationVerified')).toMatchObject({ value: true, verified: true, verifiedAt: '2026-12-22T09:00:00.000Z' })
    expect(heldProv.lastVerifiedAt).toBe('2026-12-22T09:00:00.000Z')
    const firstBatchAfter = (await get(h, s.cashier, `/api/catalogue/provenance/batches/${batch.id}`)).body.batch
    expect(firstBatchAfter).toMatchObject({ status: 'applied', rowsApplied: 3, rowsHeld: 0, rowsRejected: 0 })

    // Overview: both signed batches + the last verified date are visible; rejected rows are retained per batch.
    const overview = (await get(h, s.cashier, '/api/catalogue/provenance')).body
    expect(overview.pendingReviewCount).toBe(0)
    expect(overview.totalBatches).toBe(2)
    expect(overview.lastVerifiedAt).toBe('2026-12-22T09:00:00.000Z')
    expect(overview.batches.map((b: { packageVersion: string }) => b.packageVersion).sort()).toEqual(['1.0.0', '1.1.0'])
    expect(overview.batches.every((b: { rejectedRows: unknown[] }) => Array.isArray(b.rejectedRows))).toBe(true)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'catalogue.import.received'")).toBe(2)
  })
})

// ─────────────────── architect follow-up: critical extras ───────────────────

describe('MD-05 critical extras: composition, units, aliases and allowSharedBarcode', () => {
  it('holds composition-only and units/aliases/allowSharedBarcode differences as conflicts (never unchanged), records their provenance, snapshots/diffs them and rolls them back', async () => {
    const h = harness()
    const s = await roles(h, ['owner', 'pharmacist', 'cashier'])
    const source = (version: string) => ({ label: 'Synthetic extras feed', ref: 'SYN-EXTRAS', version, verified: true })
    const unitDefs = [
      { code: 'tablet', label: 'Tablet', factorToBase: 1, canSell: true, canPurchase: true },
      { code: 'pack', label: 'Strip of 10 tablets', factorToBase: 10, canSell: true, canPurchase: true, isDefaultSale: true, isDefaultPurchase: true },
    ]
    const rule = { hsn: '30049099', gstRateBp: 1200, schedule: 'otc', prescriptionRequired: false, classificationVerified: true, source: 'Synthetic regulator extras list', storageClass: 'room' }
    const baseProduct = {
      ...(newVariantRow('EXTRAS-1').product as Record<string, unknown>),
      composition: [{ ingredient: 'Paracetamol', strength: '500 mg' }],
      units: unitDefs,
      aliases: [{ alias: 'Extras 500', kind: 'name' }],
    }

    // v1: verified new variant with composition + units + aliases.
    const imported = await post(h, s.owner, '/api/catalogue/provenance/import', { source: source('1.0.0'), rows: [{ skuCode: 'EXTRAS-1', product: baseProduct, rule }] })
    expect(imported.status, JSON.stringify(imported.body)).toBe(200)
    expect(imported.body.batch).toMatchObject({ rowsApplied: 1, rowsHeld: 0, rowsRejected: 0 })
    const id = productId(h, 'EXTRAS-1')
    let prov = (await get(h, s.cashier, `/api/products/${id}/provenance`)).body
    expect(prov.currentVersion).toBe(1)
    for (const field of ['composition', 'units', 'aliases', 'allowSharedBarcode']) {
      const row = prov.fields.find((f: { field: string }) => f.field === field)
      expect(row, field).toMatchObject({ field, verified: true, sourceKind: 'import', sourceLabel: 'Synthetic extras feed', sourceVersion: '1.0.0' })
    }
    expect(prov.fields.find((f: { field: string }) => f.field === 'composition').value).toEqual([{ ingredient: 'Paracetamol', strength: '500 mg' }])

    // v2: a COMPOSITION-ONLY difference must be a conflict, not "unchanged"; nothing is applied yet.
    const compRow = await post(h, s.owner, '/api/catalogue/provenance/import', {
      source: source('2.0.0'),
      rows: [{ skuCode: 'EXTRAS-1', product: { composition: [{ ingredient: 'Paracetamol', strength: '650 mg' }] }, rule }],
    })
    expect(compRow.status, JSON.stringify(compRow.body)).toBe(200)
    expect(compRow.body.batch).toMatchObject({ rowsApplied: 0, rowsHeld: 1, rowsRejected: 0 })
    const compReview = compRow.body.reviews[0]
    expect(compReview).toMatchObject({ skuCode: 'EXTRAS-1', reviewKind: 'conflict', status: 'pending' })
    expect(compReview.conflicts.map((c: { field: string }) => c.field)).toEqual(['composition'])
    expect(JSON.parse((h.db.prepare('SELECT composition_json FROM products WHERE id = ?').get(id) as { composition_json: string }).composition_json)).toEqual([{ ingredient: 'Paracetamol', strength: '500 mg' }])
    prov = (await get(h, s.cashier, `/api/products/${id}/provenance`)).body
    expect(prov.currentVersion).toBe(1)

    // Approve the composition correction; provenance, version snapshot + diff record it.
    const compApproved = await post(h, s.pharmacist, `/api/catalogue/provenance/reviews/${compReview.id}/approve`, { note: 'Approved composition correction against the synthetic reference' })
    expect(compApproved.status, JSON.stringify(compApproved.body)).toBe(200)
    expect(compApproved.body).toMatchObject({ appliedProductId: id, ruleApplied: false, productVersion: 2 })
    expect(JSON.parse((h.db.prepare('SELECT composition_json FROM products WHERE id = ?').get(id) as { composition_json: string }).composition_json)).toEqual([{ ingredient: 'Paracetamol', strength: '650 mg' }])
    prov = (await get(h, s.cashier, `/api/products/${id}/provenance`)).body
    expect(prov.currentVersion).toBe(2)
    expect(prov.fields.find((f: { field: string }) => f.field === 'composition')).toMatchObject({ value: [{ ingredient: 'Paracetamol', strength: '650 mg' }], sourceKind: 'correction', sourceVersion: '2.0.0', verified: true })
    const compVersion = (await get(h, s.cashier, `/api/products/${id}/versions/2`)).body.version
    expect(compVersion.changeType).toBe('updated')
    expect(compVersion.changedFields).toContain('product.composition')
    expect(compVersion.diff).toEqual(expect.arrayContaining([expect.objectContaining({ path: 'product.composition' })]))
    expect(compVersion.snapshot.product.composition).toEqual([{ ingredient: 'Paracetamol', strength: '650 mg' }])

    // v3: units + aliases + allowSharedBarcode differences are conflicts too, and the conflict lists each extra.
    const unitsV3 = [...unitDefs, { code: 'box', label: 'Box of 10 strips', factorToBase: 100, canSell: true, canPurchase: true }]
    const aliasesV3 = ['Extras 650', 'EXTRAS-SUP']
    const extrasRow = await post(h, s.owner, '/api/catalogue/provenance/import', {
      source: source('3.0.0'),
      rows: [{ skuCode: 'EXTRAS-1', product: { units: unitsV3, aliases: aliasesV3, allowSharedBarcode: true }, rule }],
    })
    expect(extrasRow.status, JSON.stringify(extrasRow.body)).toBe(200)
    expect(extrasRow.body.batch).toMatchObject({ rowsApplied: 0, rowsHeld: 1, rowsRejected: 0 })
    const extrasReview = extrasRow.body.reviews[0]
    expect(extrasReview).toMatchObject({ skuCode: 'EXTRAS-1', reviewKind: 'conflict', status: 'pending' })
    expect(extrasReview.conflicts.map((c: { field: string }) => c.field).sort()).toEqual(['aliases', 'allowSharedBarcode', 'units'])
    // Still unchanged in the live record until approved.
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM product_aliases WHERE product_id = ?').get(id) as { c: number }).c).toBe(1)
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM product_units WHERE product_id = ?').get(id) as { c: number }).c).toBe(2)

    const extrasApproved = await post(h, s.pharmacist, `/api/catalogue/provenance/reviews/${extrasReview.id}/approve`, { note: 'Approved units, aliases and shared-barcode flag against the synthetic source' })
    expect(extrasApproved.status, JSON.stringify(extrasApproved.body)).toBe(200)
    expect(extrasApproved.body).toMatchObject({ appliedProductId: id, ruleApplied: false, productVersion: 3 })
    const dbUnits = h.db.prepare('SELECT code, factor_to_base FROM product_units WHERE product_id = ? ORDER BY code').all(id) as Array<{ code: string; factor_to_base: number }>
    expect(dbUnits).toEqual([{ code: 'box', factor_to_base: 100 }, { code: 'pack', factor_to_base: 10 }, { code: 'tablet', factor_to_base: 1 }])
    const dbAliases = h.db.prepare('SELECT alias, kind FROM product_aliases WHERE product_id = ? ORDER BY alias').all(id) as Array<{ alias: string; kind: string }>
    expect(dbAliases.map((a) => a.alias)).toEqual(['EXTRAS-SUP', 'Extras 650'])
    prov = (await get(h, s.cashier, `/api/products/${id}/provenance`)).body
    expect(prov.fields.find((f: { field: string }) => f.field === 'units')).toMatchObject({ sourceKind: 'correction', sourceVersion: '3.0.0', verified: true })
    expect((prov.fields.find((f: { field: string }) => f.field === 'units').value as Array<{ code: string }>).map((u) => u.code)).toEqual(['box', 'pack', 'tablet'])
    expect(prov.fields.find((f: { field: string }) => f.field === 'aliases').value).toEqual(expect.arrayContaining([{ alias: 'Extras 650', kind: 'name' }, { alias: 'EXTRAS-SUP', kind: 'name' }]))
    expect(prov.fields.find((f: { field: string }) => f.field === 'allowSharedBarcode')).toMatchObject({ value: true, sourceKind: 'correction', sourceVersion: '3.0.0', verified: true })
    const extrasVersion = (await get(h, s.cashier, `/api/products/${id}/versions/3`)).body.version
    expect(extrasVersion.changedFields).toEqual(expect.arrayContaining(['units', 'aliases', 'product.allowSharedBarcode']))
    expect(extrasVersion.snapshot.units.map((u: { code: string }) => u.code)).toEqual(['tablet', 'pack', 'box'])
    expect(extrasVersion.snapshot.product.allowSharedBarcode).toBe(true)

    // Rollback to v1 restores composition, units, aliases and allowSharedBarcode as a NEW version; v2/v3 stay.
    const rolled = await post(h, s.owner, `/api/products/${id}/versions/1/rollback`, { reason: 'Synthetic extras correction withdrawn; restore the verified original composition/pack/aliases' })
    expect(rolled.status, JSON.stringify(rolled.body)).toBe(200)
    expect(rolled.body).toMatchObject({ previousVersion: 3, newVersion: 4, restoredFromVersion: 1 })
    expect(rolled.body.diff).toEqual(expect.arrayContaining([expect.objectContaining({ path: 'product.composition' }), expect.objectContaining({ path: 'units' }), expect.objectContaining({ path: 'aliases' }), expect.objectContaining({ path: 'product.allowSharedBarcode' })]))
    expect(JSON.parse((h.db.prepare('SELECT composition_json FROM products WHERE id = ?').get(id) as { composition_json: string }).composition_json)).toEqual([{ ingredient: 'Paracetamol', strength: '500 mg' }])
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM product_units WHERE product_id = ?').get(id) as { c: number }).c).toBe(2)
    expect((h.db.prepare('SELECT alias FROM product_aliases WHERE product_id = ?').all(id) as Array<{ alias: string }>).map((a) => a.alias)).toEqual(['Extras 500'])
    const rolledProv = (await get(h, s.cashier, `/api/products/${id}/provenance`)).body
    expect(rolledProv.versions.map((v: { version: number; changeType: string }) => [v.version, v.changeType])).toEqual([[4, 'rollback'], [3, 'updated'], [2, 'updated'], [1, 'created']])
    expect(rolledProv.fields.find((f: { field: string }) => f.field === 'composition')).toMatchObject({ value: [{ ingredient: 'Paracetamol', strength: '500 mg' }], sourceKind: 'rollback', sourceLabel: 'Rollback to version 1' })
    expect(rolledProv.fields.find((f: { field: string }) => f.field === 'units').value).toHaveLength(2)
    expect(rolledProv.fields.find((f: { field: string }) => f.field === 'aliases').value).toEqual([{ alias: 'Extras 500', kind: 'name' }])
    expect(rolledProv.fields.find((f: { field: string }) => f.field === 'allowSharedBarcode').value).toBe(false)
    expect((await get(h, s.cashier, `/api/products/${id}/versions/2`)).body.version.snapshot.product.composition).toEqual([{ ingredient: 'Paracetamol', strength: '650 mg' }])
    expect((await get(h, s.cashier, `/api/products/${id}/versions/3`)).body.version.snapshot.product.allowSharedBarcode).toBe(true)
  })
})

// ─────────────────── architect follow-up: verification chronology ───────────────────

describe('MD-05 verification chronology', () => {
  it('refuses future verification timestamps at batch/row/review boundaries, accepts past ones and defaults/clamps to the decision time so verified_at <= decided_at', async () => {
    const h = harness()
    const s = await roles(h, ['owner', 'pharmacist', 'cashier'])
    const future = '2026-12-23T00:00:00.000Z'
    const baseSource = { label: 'Synthetic chronology feed', ref: 'SYN-CHRONO', verified: true }

    // 1) Feed source verifiedAt in the future → whole import refused (400), no batch created.
    const futureSource = await post(h, s.owner, '/api/catalogue/provenance/import', { source: { ...baseSource, version: '1.0.0', verifiedAt: future }, rows: [newVariantRow('CHRONO-SRC-FUTURE-1')] })
    expect(futureSource.status).toBe(400)
    expect(futureSource.body.error.code).toBe('VERIFICATION_TIME_IN_FUTURE')
    expect(count(h.db, 'SELECT COUNT(*) FROM catalogue_import_batches')).toBe(0)

    // Invalid source timestamp is a 400 validation error, not silently trusted.
    const badSource = await post(h, s.owner, '/api/catalogue/provenance/import', { source: { ...baseSource, version: '1.0.1', verifiedAt: 'not-a-date' }, rows: [newVariantRow('CHRONO-SRC-BAD-1')] })
    expect(badSource.status).toBe(400)

    // 2) Row-level rule/source/fieldSources future timestamps → the row is rejected as malformed and never applied.
    const badRows = await post(h, s.owner, '/api/catalogue/provenance/import', {
      source: { ...baseSource, version: '2.0.0' },
      rows: [
        newVariantRow('CHRONO-BAD-RULE-1', { rule: { ...(newVariantRow('X').rule as Record<string, unknown>), verifiedAt: future } }),
        newVariantRow('CHRONO-BAD-SRC-1', { source: { verifiedAt: future } }),
        newVariantRow('CHRONO-BAD-FS-1', { fieldSources: { name: { source: 'Synthetic list', verifiedAt: future } } }),
      ],
    })
    expect(badRows.status, JSON.stringify(badRows.body)).toBe(200)
    expect(badRows.body.batch).toMatchObject({ status: 'rejected', rowsApplied: 0, rowsHeld: 0, rowsRejected: 3 })
    const rejectedBySku = new Map((badRows.body.batch.rejectedRows as Array<{ skuCode: string; code: string; errors: string[] }>).map((r) => [r.skuCode, r]))
    expect(rejectedBySku.get('CHRONO-BAD-RULE-1')).toMatchObject({ code: 'MALFORMED_SOURCE_RECORD' })
    expect(rejectedBySku.get('CHRONO-BAD-RULE-1')!.errors.join(' ')).toMatch(/rule\.verifiedAt cannot be in the future/)
    expect(rejectedBySku.get('CHRONO-BAD-SRC-1')!.errors.join(' ')).toMatch(/source\.verifiedAt cannot be in the future/)
    expect(rejectedBySku.get('CHRONO-BAD-FS-1')!.errors.join(' ')).toMatch(/fieldSources\.name\.verifiedAt cannot be in the future/)
    for (const sku of ['CHRONO-BAD-RULE-1', 'CHRONO-BAD-SRC-1', 'CHRONO-BAD-FS-1']) expect(productBySku(h, sku)).toBeUndefined()

    // 3) Valid past verification dates are accepted and recorded on provenance; a within-skew future is clamped to now.
    const valid = await post(h, s.owner, '/api/catalogue/provenance/import', {
      source: { ...baseSource, version: '3.0.0', verifiedAt: '2026-12-21T12:00:00.000Z' },
      rows: [
        newVariantRow('CHRONO-1', { rule: { ...(newVariantRow('X').rule as Record<string, unknown>), verifiedAt: '2026-12-21T11:00:00.000Z' }, source: { verifiedAt: '2026-12-21T12:00:00.000Z' } }),
        newVariantRow('CHRONO-CLAMP-1', { source: { verifiedAt: '2026-12-22T09:00:30.000Z' } }),
      ],
    })
    expect(valid.status, JSON.stringify(valid.body)).toBe(200)
    expect(valid.body.batch).toMatchObject({ rowsApplied: 2, rowsHeld: 0, rowsRejected: 0 })
    const chronoProv = (await get(h, s.cashier, `/api/products/${productId(h, 'CHRONO-1')}/provenance`)).body
    expect(chronoProv.fields.find((f: { field: string }) => f.field === 'name').verifiedAt).toBe('2026-12-21T12:00:00.000Z')
    expect(chronoProv.fields.find((f: { field: string }) => f.field === 'schedule').verifiedAt).toBe('2026-12-21T11:00:00.000Z')
    expect(chronoProv.lastVerifiedAt).toBe('2026-12-21T12:00:00.000Z')
    const clampProv = (await get(h, s.cashier, `/api/products/${productId(h, 'CHRONO-CLAMP-1')}/provenance`)).body
    expect(clampProv.fields.find((f: { field: string }) => f.field === 'name').verifiedAt).toBe('2026-12-22T09:00:00.000Z')

    // 4) Reviewer attestation: future verifiedAt refused (review stays pending); valid past accepted and verified_at <= decided_at;
    //    omitting verifiedAt defaults to the decision time (also <= decided_at).
    const held = await post(h, s.owner, '/api/catalogue/provenance/import', {
      source: { ...baseSource, version: '4.0.0' },
      rows: [
        { skuCode: 'DEMO-PARA-500', rule: { effectiveFrom: '2026-12-22', hsn: '30049099', gstRateBp: 1800, schedule: 'h', prescriptionRequired: true, classificationVerified: false, source: null } },
        { skuCode: 'CHRONO-DEFAULT-1', product: newVariantRow('CHRONO-DEFAULT-1').product, rule: { hsn: '30049099', gstRateBp: 1200, schedule: 'otc', prescriptionRequired: false, classificationVerified: false, source: null } },
      ],
    })
    expect(held.status, JSON.stringify(held.body)).toBe(200)
    expect(held.body.batch).toMatchObject({ rowsHeld: 2, rowsApplied: 0 })
    const review500 = held.body.reviews.find((r: { skuCode: string }) => r.skuCode === 'DEMO-PARA-500')
    const reviewDefault = held.body.reviews.find((r: { skuCode: string }) => r.skuCode === 'CHRONO-DEFAULT-1')

    const futureApprove = await post(h, s.pharmacist, `/api/catalogue/provenance/reviews/${review500.id}/approve`, { classificationVerified: true, source: 'Synthetic chronology gazette', verifiedAt: future, note: 'Attempted future verification' })
    expect(futureApprove.status).toBe(400)
    expect(futureApprove.body.error.code).toBe('VERIFICATION_TIME_IN_FUTURE')
    expect((h.db.prepare('SELECT status FROM catalogue_review_items WHERE id = ?').get(review500.id) as { status: string }).status).toBe('pending')

    const pastApprove = await post(h, s.pharmacist, `/api/catalogue/provenance/reviews/${review500.id}/approve`, { classificationVerified: true, source: 'Synthetic chronology gazette', verifiedAt: '2026-12-22T08:30:00.000Z', note: 'Verified with a past timestamp' })
    expect(pastApprove.status, JSON.stringify(pastApprove.body)).toBe(200)
    const para500 = productId(h, 'DEMO-PARA-500')
    const rule500 = h.db.prepare("SELECT verified_at, source FROM product_rules WHERE product_id = ? AND schedule = 'h'").get(para500) as { verified_at: string; source: string }
    const decided500 = h.db.prepare('SELECT decided_at, decision_note FROM catalogue_review_items WHERE id = ?').get(review500.id) as { decided_at: string; decision_note: string }
    expect(rule500).toMatchObject({ verified_at: '2026-12-22T08:30:00.000Z', source: 'Synthetic chronology gazette' })
    expect(Date.parse(rule500.verified_at)).toBeLessThanOrEqual(Date.parse(decided500.decided_at))
    expect((await get(h, s.cashier, `/api/products/${para500}/provenance`)).body.fields.find((f: { field: string }) => f.field === 'schedule').verifiedAt).toBe('2026-12-22T08:30:00.000Z')

    const defaultApprove = await post(h, s.pharmacist, `/api/catalogue/provenance/reviews/${reviewDefault.id}/approve`, { classificationVerified: true, source: 'Synthetic verified new-variant list', note: 'Verified without an explicit timestamp' })
    expect(defaultApprove.status, JSON.stringify(defaultApprove.body)).toBe(200)
    const defaultProduct = productId(h, 'CHRONO-DEFAULT-1')
    const defaultRule = h.db.prepare('SELECT verified_at, classification_verified FROM product_rules WHERE product_id = ?').get(defaultProduct) as { verified_at: string; classification_verified: number }
    const defaultDecided = h.db.prepare('SELECT decided_at FROM catalogue_review_items WHERE id = ?').get(reviewDefault.id) as { decided_at: string }
    expect(defaultRule).toMatchObject({ verified_at: '2026-12-22T09:00:00.000Z', classification_verified: 1 })
    expect(Date.parse(defaultRule.verified_at)).toBeLessThanOrEqual(Date.parse(defaultDecided.decided_at))
    expect((await get(h, s.cashier, `/api/products/${defaultProduct}/provenance`)).body.fields.find((f: { field: string }) => f.field === 'schedule').verifiedAt).toBe('2026-12-22T09:00:00.000Z')
  })
})

// ─────────────────── architect follow-up: backdated corrections ───────────────────

describe('MD-05 backdated classification corrections', () => {
  it('allows a backdated correction only with an explicit reason, changes as-of classification and new sales while prior sale snapshots/docs stay immutable, and never time-travels transactions', async () => {
    const h = harness()
    const s = await roles(h, ['owner', 'pharmacist', 'cashier'])
    const para650 = productId(h, 'DEMO-PARA-650')
    const para500 = productId(h, 'DEMO-PARA-500')

    // Prior OTC sales before any correction; these snapshots must survive untouched.
    const prior650 = await cashSale(h, s.cashier, 'DEMO-PARA-650', 'md05-backdate-prior-650')
    expect(prior650.sale.status, JSON.stringify(prior650.sale.body)).toBe(200)
    const prior650Id = prior650.sale.body.sale.id as string
    const prior500 = await cashSale(h, s.cashier, 'DEMO-PARA-500', 'md05-backdate-prior-500')
    expect(prior500.sale.status, JSON.stringify(prior500.sale.body)).toBe(200)
    const prior500Id = prior500.sale.body.sale.id as string

    const rule = { effectiveFrom: '2026-12-20', hsn: '30049099', gstRateBp: 1800, schedule: 'h', prescriptionRequired: true, classificationVerified: true, source: 'Synthetic backdated gazette correction', verifiedAt: '2026-12-21T10:00:00.000Z', storageClass: 'room' }

    // 1) Backdated automatic correction with NO reason/note → row rejected CORRECTION_REASON_REQUIRED; live rule unchanged.
    const noReason = await post(h, s.owner, '/api/catalogue/provenance/import', {
      source: { label: 'Synthetic backdated feed', ref: 'SYN-BACKDATE', version: '1.0.0', verified: true },
      rows: [{ skuCode: 'DEMO-PARA-650', rule }],
    })
    expect(noReason.status, JSON.stringify(noReason.body)).toBe(200)
    expect(noReason.body.batch).toMatchObject({ status: 'rejected', rowsApplied: 0, rowsRejected: 1 })
    expect(noReason.body.batch.rejectedRows[0]).toMatchObject({ rowNo: 1, skuCode: 'DEMO-PARA-650', code: 'CORRECTION_REASON_REQUIRED' })
    expect((await get(h, s.cashier, `/api/products/${para650}/rules?asOf=2026-12-22`)).body.current).toMatchObject({ schedule: 'otc', gstRateBp: 1200 })
    expect((await get(h, s.cashier, `/api/products/${para650}/provenance`)).body.currentVersion).toBe(1)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'catalog.rule.corrected' AND entity_id = ?", para650)).toBe(0)

    // 2) Same backdated correction WITH an explicit source note → applied; old rule closes the day before, new rule starts 2026-12-20.
    const backdated = await post(h, s.owner, '/api/catalogue/provenance/import', {
      source: { label: 'Synthetic backdated feed', ref: 'SYN-BACKDATE', version: '1.1.0', verified: true },
      rows: [{ skuCode: 'DEMO-PARA-650', rule, note: 'Backdated correction after synthetic gazette clarification dated 2026-12-20' }],
    })
    expect(backdated.status, JSON.stringify(backdated.body)).toBe(200)
    expect(backdated.body.batch).toMatchObject({ status: 'applied', rowsApplied: 1, rowsHeld: 0, rowsRejected: 0 })
    expect((await get(h, s.cashier, `/api/products/${para650}/rules?asOf=2026-12-19`)).body.current).toMatchObject({ schedule: 'otc', gstRateBp: 1200 })
    expect((await get(h, s.cashier, `/api/products/${para650}/rules?asOf=2026-12-20`)).body.current).toMatchObject({ schedule: 'h', gstRateBp: 1800, prescriptionRequired: true })
    expect((await get(h, s.cashier, `/api/products/${para650}/rules?asOf=2026-12-22`)).body.current).toMatchObject({ schedule: 'h', classificationVerified: true, source: 'Synthetic backdated gazette correction' })
    const closed = h.db.prepare("SELECT effective_from, effective_to, schedule FROM product_rules WHERE product_id = ? AND schedule = 'otc'").get(para650) as { effective_from: string; effective_to: string; schedule: string }
    expect(closed).toMatchObject({ effective_from: '2020-01-01', effective_to: '2026-12-19' })

    const audit = h.db.prepare("SELECT * FROM audit_events WHERE action = 'catalog.rule.corrected' AND entity_id = ? ORDER BY created_at DESC LIMIT 1").get(para650) as Record<string, any>
    expect(JSON.parse(audit.before_json)).toMatchObject({ closedPreviousRule: { schedule: 'otc', effectiveTo: '2026-12-19' } })
    expect(JSON.parse(audit.after_json)).toMatchObject({ backdated: true, rule: { schedule: 'h', classificationVerified: true, source: 'Synthetic backdated gazette correction', verifiedAt: '2026-12-21T10:00:00.000Z' } })
    expect(audit.reason).toContain('Backdated correction after synthetic gazette clarification')
    expect(audit.actor_user_id).toBe(s.owner.body.user.id)
    expect(JSON.parse(audit.metadata_json)).toMatchObject({ backdated: true })

    const prov650 = (await get(h, s.cashier, `/api/products/${para650}/provenance`)).body
    expect(prov650.versions.map((v: { version: number; changeType: string }) => [v.version, v.changeType])).toEqual([[2, 'classification_corrected'], [1, 'baseline']])
    expect(prov650.versions[0].changedFields).toEqual(expect.arrayContaining(['rules[2020-01-01].effectiveTo', 'rules[2026-12-20]']))
    expect(prov650.versions[0].sourceKind).toBe('import')
    expect(prov650.fields.find((f: { field: string }) => f.field === 'schedule')).toMatchObject({ value: 'h', sourceKind: 'import', sourceLabel: 'Synthetic backdated gazette correction', sourceVersion: '1.1.0', verified: true })
    const v2 = (await get(h, s.cashier, `/api/products/${para650}/versions/2`)).body.version
    expect(v2.changeType).toBe('classification_corrected')
    expect(v2.diff).toEqual(expect.arrayContaining([expect.objectContaining({ path: 'rules[2020-01-01].effectiveTo', before: null, after: '2026-12-19' }), expect.objectContaining({ path: 'rules[2026-12-20]' })]))

    // Historical sale snapshot is untouched; the new effective classification applies to later lookups/quotes/sales.
    expect(h.db.prepare('SELECT schedule FROM sale_lines WHERE sale_id = ?').get(prior650Id)).toMatchObject({ schedule: 'otc' })
    const prior650Detail = await get(h, s.cashier, `/api/sales/${prior650Id}`)
    expect(JSON.parse((h.db.prepare('SELECT product_snapshot_json FROM sale_lines WHERE sale_id = ?').get(prior650Id) as { product_snapshot_json: string }).product_snapshot_json).schedule).toBe('otc')
    expect(prior650Detail.body.sale.status).toBe('posted')
    const blocked650 = await cashSale(h, s.cashier, 'DEMO-PARA-650', 'md05-backdate-blocked-650')
    expect(blocked650.sale.status).toBe(409)
    expect(blocked650.sale.body.error.code).toBe('RX_REQUIRED')
    // A quote as of the old date would still see OTC; the today quote (sales/quote) applies the corrected rule to the new sale above.

    // 3) Owner rollback restores the OTC baseline as a new version (same "new version, history untouched, no transaction time-travel" semantics).
    const rolled = await post(h, s.owner, `/api/products/${para650}/versions/1/rollback`, { reason: 'Backdated synthetic correction withdrawn; restore verified OTC baseline' })
    expect(rolled.status, JSON.stringify(rolled.body)).toBe(200)
    expect(rolled.body).toMatchObject({ previousVersion: 2, newVersion: 3, restoredFromVersion: 1 })
    expect((await get(h, s.cashier, `/api/products/${para650}/rules?asOf=2026-12-22`)).body.current).toMatchObject({ schedule: 'otc', gstRateBp: 1200 })
    expect((await get(h, s.cashier, `/api/products/${para650}/rules?asOf=2026-12-20`)).body.current).toMatchObject({ schedule: 'otc' })
    expect(h.db.prepare('SELECT schedule FROM sale_lines WHERE sale_id = ?').get(prior650Id)).toMatchObject({ schedule: 'otc' })
    expect((await get(h, s.cashier, `/api/products/${para650}/provenance`)).body.versions.map((v: { version: number; changeType: string }) => [v.version, v.changeType])).toEqual([[3, 'rollback'], [2, 'classification_corrected'], [1, 'baseline']])
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'catalogue.version.rolled_back' AND entity_id = ?", para650)).toBe(1)
    // The earlier sale remains OTC and a fresh sale succeeds again after rollback.
    const restored = await cashSale(h, s.cashier, 'DEMO-PARA-650', 'md05-backdate-restored-650')
    expect(restored.sale.status, JSON.stringify(restored.sale.body)).toBe(200)
    expect(h.db.prepare('SELECT schedule FROM sale_lines WHERE sale_id = ?').get(prior650Id)).toMatchObject({ schedule: 'otc' })
    expect((await get(h, s.cashier, `/api/sales/${prior650Id}`)).body.sale.status).toBe('posted')

    // 4) Reviewer path: a held backdated restriction change cannot be approved without a reviewer note (400), then applies with note+source.
    const held = await post(h, s.owner, '/api/catalogue/provenance/import', {
      source: { label: 'Synthetic backdated feed', ref: 'SYN-BACKDATE', version: '2.0.0', verified: true },
      rows: [{ skuCode: 'DEMO-PARA-500', rule: { effectiveFrom: '2026-12-20', hsn: '30049099', gstRateBp: 1800, schedule: 'h', prescriptionRequired: true, classificationVerified: false, source: null, storageClass: 'room' } }],
    })
    expect(held.status, JSON.stringify(held.body)).toBe(200)
    expect(held.body.batch).toMatchObject({ rowsHeld: 1, rowsApplied: 0 })
    const review = held.body.reviews[0]
    expect(review).toMatchObject({ skuCode: 'DEMO-PARA-500', reviewKind: 'changed_restriction', status: 'pending' })
    expect((await get(h, s.cashier, `/api/products/${para500}/rules?asOf=2026-12-22`)).body.current).toMatchObject({ schedule: 'otc' })

    const noNote = await post(h, s.pharmacist, `/api/catalogue/provenance/reviews/${review.id}/approve`, { classificationVerified: true, source: 'Synthetic backdated review source', verifiedAt: '2026-12-21T11:00:00.000Z' })
    expect(noNote.status).toBe(400)
    expect(noNote.body.error.code).toBe('CORRECTION_REASON_REQUIRED')
    expect((h.db.prepare('SELECT status FROM catalogue_review_items WHERE id = ?').get(review.id) as { status: string }).status).toBe('pending')
    expect((await get(h, s.cashier, `/api/products/${para500}/rules?asOf=2026-12-22`)).body.current).toMatchObject({ schedule: 'otc' })

    const withNote = await post(h, s.pharmacist, `/api/catalogue/provenance/reviews/${review.id}/approve`, {
      classificationVerified: true,
      source: 'Synthetic backdated review source',
      verifiedAt: '2026-12-21T11:00:00.000Z',
      note: 'Backdated correction verified against the synthetic gazette clarification',
    })
    expect(withNote.status, JSON.stringify(withNote.body)).toBe(200)
    expect(withNote.body).toMatchObject({ ruleApplied: true, appliedProductId: para500 })
    expect((await get(h, s.cashier, `/api/products/${para500}/rules?asOf=2026-12-19`)).body.current).toMatchObject({ schedule: 'otc' })
    expect((await get(h, s.cashier, `/api/products/${para500}/rules?asOf=2026-12-20`)).body.current).toMatchObject({ schedule: 'h', classificationVerified: true, source: 'Synthetic backdated review source', verifiedAt: '2026-12-21T11:00:00.000Z' })
    // Prior sale line for 500 keeps its OTC snapshot; new sale after the effective date is refused.
    expect(h.db.prepare('SELECT schedule FROM sale_lines WHERE sale_id = ?').get(prior500Id)).toMatchObject({ schedule: 'otc' })
    expect(JSON.parse((h.db.prepare('SELECT product_snapshot_json FROM sale_lines WHERE sale_id = ?').get(prior500Id) as { product_snapshot_json: string }).product_snapshot_json).schedule).toBe('otc')
    const blocked500 = await cashSale(h, s.cashier, 'DEMO-PARA-500', 'md05-backdate-blocked-500')
    expect(blocked500.sale.status).toBe(409)
    expect(blocked500.sale.body.error.code).toBe('RX_REQUIRED')

    const reviewAudit = h.db.prepare("SELECT * FROM audit_events WHERE action = 'catalog.rule.corrected' AND entity_id = ? ORDER BY created_at DESC LIMIT 1").get(para500) as Record<string, any>
    expect(JSON.parse(reviewAudit.before_json)).toMatchObject({ closedPreviousRule: { schedule: 'otc', effectiveTo: '2026-12-19' } })
    expect(JSON.parse(reviewAudit.after_json)).toMatchObject({ backdated: true, rule: { schedule: 'h', source: 'Synthetic backdated review source', verifiedAt: '2026-12-21T11:00:00.000Z' } })
    expect(reviewAudit.reason).toContain('Backdated correction verified against the synthetic gazette clarification')
    expect(reviewAudit.actor_user_id).toBe(s.pharmacist.body.user.id)
    expect((await get(h, s.cashier, `/api/products/${para500}/provenance`)).body.versions[0]).toMatchObject({ version: 2, changeType: 'classification_corrected', sourceKind: 'correction', changedFields: expect.arrayContaining(['rules[2020-01-01].effectiveTo', 'rules[2026-12-20]']) })
  })
})
