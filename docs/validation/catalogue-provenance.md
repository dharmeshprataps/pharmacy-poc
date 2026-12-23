# MD-05 — verified catalogue provenance and versioned updates

**Requirement:** MD-05 (#8, P1) — sourced catalogue of active products with provenance, review and version history.
**Migration:** **v16 `catalogue_provenance_and_versions`** — branch-local placeholder added after main v1–v15 (wave merge order assigns the final v16+).
**Suites:** `tests/integration/catalogue-provenance.test.ts` (4 scenario tests) · `tests/unit/migrations.test.ts` (v16 migration + upgrade/carry-over coverage) · `tests/e2e/ui-zzz-catalogue-provenance.spec.ts` (2 Playwright UI tests) · existing catalogue/update/backup suites re-run.
**Fixtures:** synthetic only — seeded demo store, synthetic vendor key (`tests/fixtures/updates/synthetic-vendor-private-key.pem`) for signed `.phup` catalogue packages, synthetic source labels/refs. No real vendor/regulator/PSP data.

```bash
npx tsc --noEmit
npx vitest run tests/integration/catalogue-provenance.test.ts
npx vitest run
npm run build && npx playwright test
```

## What the contract is

Every critical catalogue attribute has a **source, version, verification state and correction path**. Nothing unverified or conflicting silently reaches the live catalogue; nothing historical is rewritten.

### Provenance per critical attribute

`catalogue_field_provenance` — one row per `(product, field)` with the value snapshot and:

| Column | Meaning |
| --- | --- |
| `value_json` | Value of the attribute at record time (product fields + effective-dated classification fields). |
| `source_kind` | `manual`, `existing_record` (baseline/local seed), `import` (versioned JSON feed), `signed_package` (signed offline package), `correction` (reviewer-approved correction), `rollback`. |
| `source_label`, `source_ref`, `source_version` | Human source name, reference (package/source ref, batch, or version target) and source version. Per-field overrides via `fieldSources` are supported on import rows. |
| `verified`, `verified_by`, `verified_at` | Verification state and who/when. Classification fields are tied to the rule's own `classification_verified`/`source`/`verified_at` — an unverified rule can never present itself as verified proof. |
| `recorded_by`, `recorded_at`, `batch_id` | Who/when recorded and the import/package batch. |

Critical fields: `name, brand, genericName, strength, dosageForm, route, releaseType, manufacturer, packSizeBase, packLabel, baseUnitLabel, boxesPerCase, barcode, category, defaultRack, splittable` + `hsn, gstRateBp, taxInclusive, schedule, prescriptionRequired, storageClass, classificationVerified`.

Baseline/legacy products (seed or pre-v16 rows) get a lazy, idempotent **baseline** snapshot and provenance derived from the stored record + current rule + legacy `provenance_json` source markers (`existing_record`), so every product has a source and correction path without a destructive backfill. A classification's provenance always describes the rule **currently effective**; a future-dated rule's verified source is recorded on the rule row and the version snapshot (it becomes the current field provenance when effective and re-read? — see limits: baseline/current field provenance is refreshed by the next recorded change).

### Version history & snapshots

`catalogue_product_versions` — append-only (UPDATE/DELETE triggers abort) snapshot per product version (`products.version`): product critical fields + units + aliases + all effective-dated rules + provenance, a structured diff against the previous version, `change_type` (`baseline|created|updated|classification_added|classification_corrected|archived|rollback`), source kind/label/ref/version, batch, actor, reason, `restored_from_version`, timestamp.

- Product create → v1 `created`; product edit → bump + `updated`; classification add/correction → bump + `classification_added`/`classification_corrected`; archive (removal) → bump + `archived` (history retained; no delete); rollback → bump + `rollback`.
- `GET /api/products/:id/versions/:version[?compareTo=N]` returns the snapshot and field-level diff (product paths, units/aliases, each `rules[effectiveFrom].field`); `GET /api/products/:id/provenance` returns provenance + version summaries + last verified date.
- **Rollback** (`POST /api/products/:id/versions/:version/rollback {reason}`; owner `catalog.manage`) restores product fields, units, aliases, all rules and provenance from the target snapshot as a **new version** (`restored_from_version`), with audit `catalogue.version.rolled_back`. Prior versions, old sale snapshots and audit rows are untouched. Refused: target not older than current (`409 INVALID_ROLLBACK_TARGET`), missing reason (`400 ROLLBACK_REASON_REQUIRED`), SKU/barcode now used elsewhere, or SKU/pack/unit changes while stock/purchase/sale history references the product (`409 ROLLBACK_PACK_LOCKED`).
- **Corrections** — a same-start classification correction replaces the rule row and records the previous rule in the audit `before` + version snapshot; a correction starting after the current rule closes the previous rule the day before and appends the new rule. Both are effective-dated, audited (`catalog.rule.corrected`) and bump the product version. No manual rule window overlap is allowed (`RULE_OVERLAP`).

### Import batches, version rules and rejected rows

`catalogue_import_batches` records every authorised source delivery: `CB-nnnn`, `manual_feed` or `signed_package`, source label/ref/version, package id/version/SHA-256, content hash, actor/time, status (`applied|partially_applied|awaiting_review|rejected`), applied/held/rejected counts, `rejected_rows_json`, summary. `catalogue_review_items` holds each held row/proposal/conflicts/decision.

- **Manual versioned source feed** — `POST /api/catalogue/provenance/import` (owner `catalog.manage`): `{source:{label,ref?,version,verified?,verifiedAt?}, rows:[...]}`. Version must be `MAJOR.MINOR.PATCH` (`400 INVALID_CATALOGUE_VERSION`).
- **Signed offline package** — `POST /api/catalogue/provenance/import-package {packagePath}` (owner `catalog.manage`): a local/USB `.phup` package in the SYS-15 envelope, verified with the installed **Ed25519 trust anchor** and compatibility rules (`parseUpdatePackage` + `validateUpdateCompatibility`). Must be `kind:"catalogue"` with no migrations/configuration (`400 CATALOGUE_PACKAGE_KIND_INVALID` / `CATALOGUE_PACKAGE_NOT_CATALOGUE_ONLY`); tampered signature → `409 SIGNATURE_INVALID`; invalid semver / malformed payload → `422 PACKAGE_INVALID`.
- **Version refusals** — exact duplicate feed/package (`409 DUPLICATE_CATALOGUE_FEED` / `DUPLICATE_CATALOGUE_PACKAGE`), same version with different content (`409 CATALOGUE_VERSION_CONFLICT`), older version than already received for that source/`packageId` (`409 CATALOGUE_VERSION_NOT_NEWER`); DB unique partial indexes on `(store, package_id, package_version)` and `(store, package_sha256)` are the backstop. Newer versions are accepted.
- **Row processing** — each row is validated structurally; a malformed row is recorded on the batch as `MALFORMED_SOURCE_RECORD` (row no, SKU, errors) and never applied; it does not abort valid rows. Same SKU twice in a batch → `DUPLICATE_SKU_IN_BATCH`. Applied rows run in a per-row SAVEPOINT. Row outcomes: **applied** (verified reliable new variant / verified classification change), **held** (new variant without verified source/classification, identity conflict, unverified or changed restriction), **unchanged** (no critical difference), **rejected**.
- **What is "reliable"** — a new variant auto-applies only when its source is verified, its classification is `classificationVerified:true` with a named clinical `source`, and required identity/pack fields + rule are complete. A classification change to an existing product applies only when source-verified and the rule is verified with a source; an explicit `provenance.verified:false` row is always held. **An unverified item is never silently applied as OTC**; an unverified change/restriction is held for review.
- **Changed product restrictions** — a change to `schedule` / `prescriptionRequired` / `gstRateBp` etc. is a classification change; verified changes apply effective-dated (today → approved correction; future → new rule) and are audited/versioned; unverified changes are `changed_restriction` review items and leave the current rule unchanged.
- **Identity conflicts** — product fields (name/strength/pack/barcode/etc.) that differ from the stored product are always held as `conflict` reviews; they are never silently overwritten.

### Reviewer workflow

`GET /api/catalogue/provenance/reviews?status=pending` (owner/pharmacist: `catalog.classification.manage`) lists held rows with current-vs-proposed conflicts and source. Decisions:

- `POST …/reviews/:id/approve {note?, classificationVerified?, source?, verifiedAt?}` — approve the row:
  - **new variant, no verified source**: the product is created with a forced `schedule:'unverified'`, `prescriptionRequired:true`, `classificationVerified:false` rule — safe, never OTC; provenance shows classification unverified.
  - **new variant, reviewer records verification** (`classificationVerified:true` + `source`, optional `verifiedAt`): created with the verified rule; provenance `verified`, `verified_by`, `verified_at`; `lastVerifiedAt` updated.
  - **changed restriction / unverified classification change**: approval **without** a verified source is refused (`409 CLASSIFICATION_VERIFICATION_REQUIRED`; review stays pending). With the reviewer's verified source it is applied as an approved effective-dated correction.
  - **conflict**: applies the approved product-field changes (and the rule only if verified); an unverified rule part stays on hold (`heldClassification:true`).
  - Reviewer decisions require both a verified source and `classificationVerified:true`; a source-less claim is `400 CLASSIFICATION_SOURCE_REQUIRED`.
- `POST …/reviews/:id/reject {reason}` — reason required (`400 REJECTION_REASON_REQUIRED`); the row becomes rejected, batch counts/status update, nothing is applied.
- Batch status recomputes: pending reviews → `awaiting_review`/`partially_applied`; all resolved → `applied` or `partially_applied`/`rejected` depending on rejected rows. Rejected rows and review decisions are retained forever; decided review rows reject UPDATE/DELETE by trigger (`catalogue_review_items_decided_no_update`, `catalogue_review_items_no_delete`).

### RBAC & audit

- Read provenance/versions/batches/overview: `catalog.read` (all staff roles; page shows read-only for cashier/stock clerk).
- Import feed/package, rollback: `catalog.manage` (owner only).
- Review list/approve/reject: `catalog.classification.manage` (owner + pharmacist). The reviewer's authority covers applying the approved proposal through the catalogue service; a cashier/stock clerk gets 403 at the API boundary. Reviewer decisions never elevate an unverified restriction to OTC.
- Audit actions: existing `catalog.product.created|updated|archived`, `catalog.rule.created`, plus `catalog.rule.corrected`, `catalogue.import.received`, `catalogue.review.queued|approved|rejected`, `catalogue.version.rolled_back`. `catalogue_product_versions` and `catalogue_review_items` are append-only evidence at the DB level; `catalogue_field_provenance` is mutable state for the current source.

### API summary

| Method + path | Purpose |
| --- | --- |
| `GET /api/catalogue/provenance` | Overview: last verified date, pending reviews, batches (with rejected rows), unverified classification count, state definitions. |
| `GET /api/catalogue/provenance/batches[?limit]` / `GET …/batches/:id` | Batch history / detail incl. rejected rows + reviews. |
| `POST /api/catalogue/provenance/import` | Owner versioned JSON source feed. |
| `POST /api/catalogue/provenance/import-package` | Owner signed `.phup` catalogue package (Ed25519 + compatibility + dup/stale version checks). |
| `GET/POST /api/catalogue/provenance/reviews[?status&batchId]`, `POST …/:id/approve|reject` | Reviewer queue + decisions. |
| `GET /api/products/:id/provenance` | Per-field provenance, version summaries, last verified date, pending review count. |
| `GET /api/products/:id/versions`, `…/versions/:version[?compareTo=N]` | Version history / snapshot + diff. |
| `POST /api/products/:id/versions/:version/rollback` | Owner rollback as a new version (reason required). |

### Migration v16 and compatibility

`catalogue_provenance_and_versions` adds `catalogue_import_batches`, `catalogue_field_provenance`, `catalogue_product_versions` (append-only triggers), `catalogue_review_items` (decision-immutability + no-delete triggers) and their indexes; **no existing table is edited** (product/rule tables are used as-is; `products.version` already existed and is now incremented for classification changes/archives/rollback as well as product edits). `MIGRATIONS` stays contiguous 1..16. The v5→latest, v11→latest, v12→v13 legacy outbox and v14→latest upgrade tests were updated for v16, and the backup schema assertion is 16. Existing rows need no migration step: baseline provenance/version is established lazily on first read/change (`existing_record`), and old seed products remain sellable per their existing verified rules.

## Acceptance evidence (expected → observed, deterministic synthetic fixtures)

| Issue scenario | Fixture | Observed |
| --- | --- | --- |
| 1. Import fixture with reliable and unverified data; keep unverified restrictions on hold. | Feed `SYN-FEED-1` v`2026.12.1`: verified new variant `NEW-RELIABLE-1`; unverified new variant `NEW-UNVERIFIED-1`; unverified `DEMO-PARA-650` OTC→H change; malformed row `BAD-ROW-1`. | Batch `partially_applied`: 1 applied, 2 held, 1 rejected; `NEW-RELIABLE-1` live with 23 per-field provenance rows (source version/label/verifiedAt) and version v1; `NEW-UNVERIFIED-1` not created; `DEMO-PARA-650` current rule still OTC/GST 1200; reviews pending exactly `new_variant` + `changed_restriction`; malformed row retained as `MALFORMED_SOURCE_RECORD` (row 4, errors). Applies after DB restart. |
| 2. Apply update changing one classification; retain audit trail and prior sale snapshot. | Prior OTC sale of `DEMO-PARA-500`; feed holds an unverified OTC→H/GST 1800 change; pharmacist approves without verification (409 `CLASSIFICATION_VERIFICATION_REQUIRED`, rule unchanged), then with `classificationVerified:true`, source `Synthetic Gazette correction 2026-12-22`, `verifiedAt` → applied. | Rules: prior 2020 rule closed `2026-12-21` (OTC), new rule effective `2026-12-22` schedule H, Rx required, GST 1800, verified + source/verified_at. Audit `catalog.rule.corrected` before `{closedPreviousRule: otc, effectiveTo 2026-12-21}` / after `{rule: h, source …}`, actor + reason; batch/reviewer audits; product v2 `classification_corrected` snapshot + diff; provenance classification fields verified by reviewer source, lastVerifiedAt = 2026-12-22T10:00Z. New sale blocked `409 RX_REQUIRED`; prior sale line snapshot still `schedule:'otc'` (DB + API), sale posted. Owner rollback to v1 → new v3 `rollback`, v2 retained, rule OTC restored, fresh sale succeeds, prior sale snapshot unchanged; version/review rows reject UPDATE/DELETE. |
| 3. Reject invalid version, duplicate package and malformed source records. | Manual feed guards: invalid `v1`, exact re-import, same version + different content, older version; malformed-only batch. Signed packages: exact re-import, same packageId+version different content, older package version, tampered payload, invalid semver `1.0`, malformed product (missing `packLabel`). | `400 INVALID_CATALOGUE_VERSION`; `409 DUPLICATE_CATALOGUE_FEED`; `409 CATALOGUE_VERSION_CONFLICT`; `409 CATALOGUE_VERSION_NOT_NEWER`; malformed-only batch recorded `rejected` with the row + errors and no product; signed: `409 DUPLICATE_CATALOGUE_PACKAGE`, `409 CATALOGUE_VERSION_CONFLICT`, `409 CATALOGUE_VERSION_NOT_NEWER`, `409 SIGNATURE_INVALID` (tampered), `422 PACKAGE_INVALID` (invalid semver / malformed payload); batch count/products unchanged on every refusal; newer valid package accepted (1.1.0) with `signed_package` provenance. |
| Reviewer workflow / "unverified items cannot be silently classified as permitted OTC". | Unverified new variant approved without source; unverified existing classification change approved without source then with source; second batch row rejected. | Approve new variant without source → created with `schedule:'unverified', prescription_required:1, classification_verified:0`; quote blocked `409 CLASSIFICATION_UNVERIFIED`; provenance shows unverified. Existing change without source → `409 CLASSIFICATION_VERIFICATION_REQUIRED`, still pending, rule OTC; with source → applied H verified. Reject requires reason; reason-less `400`; rejected batch `rejected`, no product, audit `catalogue.review.rejected`; decided review can't be re-decided (`409 REVIEW_ALREADY_DECIDED`) or edited at DB level. Signed-package held variant approved with reviewer verification source → OTC verified with source/verifiedAt, `lastVerifiedAt` advanced 11:00Z; batch `applied` 3/3. |
| Signed/versioned offline package. | `.phup` built with `buildSignedUpdatePackage` + synthetic vendor key; catalogue products (verified + unverified) + future-dated rule for `DEMO-PARA-650` (`2027-01-01` H/GST 1800). | Ed25519 + compatibility verified; batch `signed_package`, packageId/pkg version/SHA-256; verified new product provenance `sourceKind:'signed_package'`, `sourceVersion:'1.0.0'`, `sourceRef` packageId, batchId; rule added effective 2027-01-01 (today still OTC; 2027-01-02 H verified); unverified product held; snapshot v2 `classification_added`; overview lists both batches + last verified date; rejected rows array per batch. |
| RBAC. | Cashier/stock/pharmacist/owner on every endpoint; UI. | cashier & stock: import/rollback/review 403; pharmacist: review list/approve 200, import/rollback 403; owner: all 200; read provenance/overview allowed to all `catalog.read` roles. UI: owner import+review+rollback; pharmacist review; cashier/stock read-only without import/review/rollback controls; stock clerk nav entry visible, cashier read-only; no page overflow at 1024. |
| Migration / upgrade / restart. | Fresh DB; v5→latest, v11→latest, v14→latest, v12→v13 legacy outbox, backup schema; restart after import. | Migrations 1..16 contiguous; v16 tables/triggers/indexes created; old rows/timestamps preserved; seed/old products backfill baseline provenance lazily; batch/review/provenance/version state survives DB reopen. |

## Results (local, macOS, synthetic)

- `npx tsc --noEmit` — clean.
- `npx vitest run tests/integration/catalogue-provenance.test.ts` — **4 tests passed**.
- `npx vitest run tests/unit/migrations.test.ts tests/integration/migrations.test.ts` — **16 tests passed** (v16 + legacy carry-over + backup schema 16).
- Existing catalogue/update/backup suites re-run: `catalog`, `updates`, `backup`, `backup-reliability`, `unit/update-package` — **56 tests passed**.
- `npx vitest run` (full) — **51 files / 466 tests**: 461 passed + 5 load-related failures in 4 existing suites (supertest socket timeout / `Parse Error` / job-poll 401 under a shared-host load average > 20); the 4 files (`coldchain`, `prescriptions`, `desktop-ocr`, `erp-migration`) passed **47/47** on immediate isolated rerun. Main `2a75dcc` baseline: 50 files / 462 tests; MD-05 adds 4 integration tests. CI at the head is the authoritative full-suite run.
- `npm run build && PHARMACY_E2E_PORT=4339 npx playwright test` — **84 tests passed** (82 existing + 2 MD-05 UI tests; run on a free port because another host process held 4319). SYS-16 and earlier specs run before the MD-05 spec, which is `ui-zzz` last because it mutates the shared seeded catalogue.
- Screens: recaptured at the final code head (see PR `Screenshots / evidence`; manifest `docs/agent-ops/screens/pr-<N>/manifest.json`); conductor approval requested.

## Findings, limits and follow-ups

- **P1 scope / no external catalogue service**: imports are owner-supplied JSON feeds or signed `.phup` packages; there is no online regulator/vendor API or automatic subscription. The signed-package path reuses the POC synthetic vendor trust anchor; real vendor key rotation/onboarding is deployment work.
- **Field provenance granularity**: one current source/version/verification row per critical attribute per product (the effective rule's source is authoritative for classification). A future-dated rule's provenance is stored on the rule + version snapshot, not duplicated into the current field-provenance row until it is effective and a later change re-records it; the version snapshot & rule row always carry it. Effective-dated rules remain the source of truth for historical tax/schedule (sale-line snapshots unchanged).
- **No auto-merge/conflict resolution on identity**: imported product-field differences always require a reviewer; no automatic overwrite. An unverified new variant can only be approved as unverified/Rx-only unless the reviewer records a verified source. A reviewer cannot fabricate verification without naming a source (validated + audited).
- **Rollback** restores the stored snapshot (fields/units/aliases/rules/provenance) as a new version; it is refused when pack/SKU identity changes would break stock/purchase/sale history, and does not rewrite past sale snapshots, ledger/tax/stock documents or audit rows. It is not a time-travel of transactions.
- **Reviewer authority elevation**: a pharmacist with `catalog.classification.manage` can apply an approved proposal (create/update the catalogue record) through the catalog service; the direct `catalog.manage` API boundary remains owner-only. Reviewer identity/reason/source are audited; this is the explicit review workflow, not a general permission change.
- **No re-verification sweep**: `lastVerifiedAt` reflects newest recorded verified field/rule evidence; there is no automatic expiry/staleness scheduler for old catalogue data. Notifications to vendors/reviewers are out of scope (offline app).
- **Not covered:** real vendor/regulator data, diff/patch negotiation with external catalogues, bulk >500-row feeds, per-field history beyond per-product version snapshots, Windows/Android hardware benchmarks. #8 could remain In Progress/closed per lead depending on pilot evidence.
