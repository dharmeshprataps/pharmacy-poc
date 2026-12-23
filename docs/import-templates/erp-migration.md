# Legacy ERP migration and reconciliation (ON-03 / #3)

Guided, offline cutover from legacy ERP exports (CSV/XLSX) into the canonical
opening catalogue, parties, lots and opening ledger dues. The screen is
**Legacy ERP migration** (`/migrations`, permission `purchase.import`); the
pre-migration backup and cutover approval are owner-only (`backup.manage` +
`store.manage`). Presets and fixtures are **synthetic example layouts** — no
vendor credentials, vendor connector, cloud call or internet access are used.

ON-03 is a guided wrapper over the ON-02 opening import (#116):

- **ON-02** remains the only posting path — products, suppliers, customers,
  opening lots (`inventory-core.createLot` + opening stock movement) and dated
  opening `ledger_entries` (`entry_type/doc_type = opening`) are created by the
  ON-02 `approveImportBatch` inside one transaction, with its content-hash,
  applied-key, duplicate-reference and idempotency guards intact.
- **ON-03** adds source presets + editable per-file field mapping, the source
  fingerprint + duplicate-source-document policy, expected-vs-actual opening
  totals reconciliation (`openingStockValuePaise`, `customerDuesPaise`,
  `supplierDuesPaise` plus optional stock-quantity/advance controls), explicit
  discrepancy resolutions, bill-level liabilities, cutover as-of date, the
  required encrypted pre-migration backup, an immutable approved cutover report
  (JSON + CSV) and the no-undo policy.
- **INV-01** supplies the authoritative opening lot/movement valuation and
  base-unit conversion used by the actual totals; **FIN-02** supplies the
  party ledger references shown as bill-level liabilities. No new stock/ledger
  posting path is introduced.

The existing ON-02 screen (`/imports`) and its API/tests are unchanged; its
parser only gained an optional per-file `columnMap` and an `inspectImportFile`
helper used by the ON-03 wizard.

## Guided workflow (screen + API)

All `/api/migrations` routes require authentication; writes need the session
CSRF header, mirroring the rest of the app.

1. **Choose a source preset, as-of date and files** — `GET /api/migrations/presets`.
   Two synthetic presets ship: `legacy-erp-export` (e.g. `Item ID`, `Item Code`,
   `Vendor ID`, `Party ID`, `Lot Key`, `Doc Key`) and `legacy-chemist-suite`
   (concatenated names such as `LegacyProductId`, `ProductCode`, `VendorCode`,
   `PartyCode`, `LotId`, `DocId`). `custom`/no preset uses canonical template
   headers/aliases. Upload up to 10 files (one per dataset is the normal path;
   multiple files per dataset are accepted); CSV/XLSX, 5 MB/file, existing ON-02
   row limits apply.
2. **Inspect per-file field mapping** — `POST /api/migrations/inspect`
   (`{presetId, files:[{dataset, filename, contentBase64, columnMap?}]}`) returns
   the raw source headers, suggested canonical→source mapping, missing required
   fields and unmapped source headers for every file. The wizard renders one
   editable select per canonical field; the user can override any suggested
   mapping. Nothing is persisted by inspect. Explicit `columnMap` validation
   rejects unknown canonical fields, empty labels, duplicate normalized source
   headers (two canonical fields → the same source column), mapped headers
   missing from the chosen header row, and ambiguous duplicate header cells in
   the file; an explicit mapping wins over a default alias for that field while
   other fields stay auto-detected. Auto-detection/aliases are unchanged when
   no `columnMap` is supplied.
3. **Stage migration & dry run** — `POST /api/migrations` with the edited
   `files[].columnMap`, `asOfDate`, `sourceLabel`, `notes` and optional
   `expected`. The server maps every file to the canonical dataset through the
   ON-02 parser, creates an ON-02 staged batch (which stores original file
   SHA-256/bytes and the ON-02 content hash) and records the migration run.
   Required columns that remain unmapped fail with
   `MIGRATION_COLUMN_MAPPING_INCOMPLETE` before any batch/run row persists; an
   invalid explicit mapping fails with `INVALID_COLUMN_MAPPING` (details
   `reason`: `UNKNOWN_FIELD`, `EMPTY_SOURCE_LABEL`, `DUPLICATE_SOURCE_HEADER`,
   `MAPPED_HEADER_NOT_FOUND`, `MAPPED_HEADER_AMBIGUOUS`) and stages nothing.
   The **effective** canonical→source `columnMap` actually used for every file
   (explicit + preset + auto-detected) is recorded in `import_batches.files_json`
   as `files[].columnMap`, and copied into `migration_runs.files_json` and the
   cutover report. `contentHash` / `source_fingerprint` remain based only on
   dataset + original file bytes (not filename, order or columnMap).
   **Nothing posts while staged**: preview is ON-02's rolled-back transaction.
4. **Reconcile opening totals side-by-side** — `GET /api/migrations/:id` returns
   the ON-02 preview plus `reconciliation.rows`:
   | Control | Expected (legacy cutover) | Actual (ON-02 dry run) | Required |
   | --- | --- | --- | --- |
   | `openingStockValuePaise` — Opening stock valuation | paise (₹ input /100) | `preview.reconciliation.openingLots.valuationPaise` | yes |
   | `customerDuesPaise` — Customer dues (receivable) | paise | `customerReceivablePaise` (positive customer opening balances) | yes |
   | `supplierDuesPaise` — Supplier dues (payable) | paise | `supplierPayablePaise` (positive supplier opening balances) | yes |
   | `openingStockBaseQty` — Opening stock base quantity | whole base units | `openingLots.qtyBase` | optional |
   | `supplierAdvancesPaise` — Supplier advances | paise | `supplierAdvancePaise` (absolute negative supplier balances) | optional |
   | `customerAdvancesPaise` — Customer advances | paise | `customerAdvancePaise` (absolute negative customer balances) | optional |
   `difference = actual − expected`. Status is `matched` (0), `discrepancy`
   (non-zero), `incomplete` (required expected total absent) or `not_checked`
   (optional total absent). Save expected totals / resolutions / as-of date with
   `PATCH /api/migrations/:id/reconciliation` (`expected`, `resolutions`,
   `asOfDate`; amounts are integer paise, quantities integer base units; `null`
   clears an expected total; `''`/`null` clears a resolution). Expected amounts
   are entered in rupees in the UI and converted to exact integer paise.
   The response also contains `billLevelLiabilities` — one row per opening
   balance ledger reference (party, document/bill, doc date, signed amount,
   direction, reference) sorted by party/document — and the stock valuation
   summary. **Bill-level liabilities are informational + report evidence; no
   payment, allocation, credit note, cash movement or adjustment is created.**
   Unresolved source rows (unmatched product/party, duplicate reference,
   invalid values) are listed with their row-level reason and mapping select.
5. **Map unmatched legacy IDs** — `PATCH /api/migrations/:id/mapping` proxies
   ON-02 `updateImportMapping` (`{mapping:{products:{sourceId:target},
   suppliers:{...}, customers:{...}}}`) and recalculates the preview /
   reconciliation. Mapping reuses existing internal masters without overwriting
   them; targets are scoped to the current store. Mapping reveals secondary
   unmatched references (e.g. a lot's legacy supplier alias) — resolve all
   until `preview.summary.blockingRows = 0`.
6. **Pre-migration backup** — `POST /api/migrations/:id/backup` (`backup.manage`,
   owner; optional `{passphrase}` if no stored backup key). Uses the existing
   encrypted local backup (`createManualBackup` from SYS-14), records the
   verified run reference (`runId`, filename, SHA-256, archive path, size,
   status) plus a **migration-state fingerprint** (source fingerprint, mapping,
   as-of, expected totals, resolutions) and a **business-data stamp** (hash of
   filtered business row counts + backup aggregates) on the migration. It runs
   **outside** a DB transaction because the backup snapshot uses `VACUUM INTO`;
   multiple backups while staged are allowed, and the latest valid backup is the
   one the report records. It can only be created while the migration is staged.
   Approval is blocked with `PRE_MIGRATION_BACKUP_REQUIRED` until a backup is
   recorded, then the gate re-verifies (at assessment **and again immediately
   before the ON-02 approval call**):
   - same-store `backups` row, kind `manual` / `scheduled-daily` /
     `scheduled-hourly` (pre-restore safety archives are rejected),
     completed/verified; snapshot and row archive identity agree;
   - `archivePath` exists, is a regular readable file, `statSync.size` matches
     `sizeBytes`, and SHA-256 of the archive bytes equals both recorded hashes;
   - no migration-input changes since the backup (the state fingerprint still
     matches); any mapping or reconciliation/as-of/expected/resolution change
     clears `pre_backup_json`, so a fresh backup is required after the final
     inputs;
   - no business-data changes since the backup (the data stamp still matches);
     a sale/purchase/payment/stock movement/expense/ledger posting or any other
     included business row change yields `PRE_MIGRATION_BACKUP_STALE` and
     requires a fresh backup immediately before approval.
   Missing/corrupt/mismatched artifacts yield `PRE_MIGRATION_BACKUP_INVALID`
   with a `reason` (`BACKUP_ROW_MISSING`, `BACKUP_NOT_COMPLETED`,
   `UNSUPPORTED_BACKUP_KIND`, `BACKUP_SNAPSHOT_MISMATCH`,
   `BACKUP_ARCHIVE_MISSING`, `BACKUP_ARCHIVE_NOT_FILE`,
   `BACKUP_ARCHIVE_SIZE_MISMATCH`, `BACKUP_ARCHIVE_UNREADABLE`,
   `BACKUP_ARCHIVE_HASH_MISMATCH`). The data stamp excludes control/audit/
   staging/session tables (`audit_events`, `idempotency_keys`, `backups`,
   `backup_settings`, `migration_runs`, `import_*`, `schema_migrations`,
   `sessions`, `pairing_challenges`, `devices`, `update_log`, `outbox`), so the
   backup's own metadata/audit writes do not self-invalidate it.
7. **Owner approval / cutover** — `POST /api/migrations/:id/approve` with
   `idempotencyKey` (body or `Idempotency-Key` header; `store.manage` only).
   Explicit approved-duplicate and earlier-staged-duplicate checks run before the
   generic `!canApprove` ordering (so the caller gets `DUPLICATE_SOURCE_DOCUMENT`
   or `DUPLICATE_STAGED_MIGRATION`). The service re-runs the migration gate,
   re-verifies the backup archive/hash/freshness, then calls the ON-02
   `approveImportBatch` inside the same outer transaction. It writes the
   `migration.approved` audit first (obtaining its id), then writes the final
   `report_json` + `status='approved'` in **one** UPDATE, so the approved-row
   immutability trigger never blocks a second report update. `migration.approved`
   (after `import.approved`, product/supplier/customer/lot/opening-ledger audit
   events) records expected/resolutions, reconciliation rows, valuation,
   bill-level liabilities, counts/applied records, backup identity, the report
   and both audit ids.
   `GET /api/migrations/:id/report` returns `{report}`; `?format=csv` downloads
   the same evidence as CSV. Staged migrations have a **DRAFT — NOT APPROVED**
   report (dry-run); approved migrations have the stored immutable report.
   **Same key after success** replays the stored report/audit id with no writes
   (and does not re-check backup freshness/file state); **a different key**
   returns migration-specific `MIGRATION_ALREADY_APPROVED` (details
   `approvedAt`/`importBatchId`), not `BATCH_ALREADY_APPROVED`. A unique-index
   race on the approved fingerprint is mapped to `DUPLICATE_SOURCE_DOCUMENT`
   (never a raw `SQLITE_CONSTRAINT`).
8. **Cancel before cutover** — `POST /api/migrations/:id/cancel` (`purchase.import`)
   cancels the underlying ON-02 batch and the migration run. Nothing is posted;
   the source fingerprint is not consumed, so corrected files can be staged as a
   new migration. Repeating cancel is idempotent.

### ON-02 boundary (direct endpoints cannot bypass the gate)

A batch linked to a **staged** `migration_runs` row is migration-managed: direct
ON-02 `POST /api/imports/:batch/approve`, `PATCH /api/imports/:batch/mapping`
and `POST /api/imports/:batch/cancel` are rejected with **409
`MIGRATION_MANAGED_BATCH`** (details `code: 'USE_MIGRATION_WORKFLOW'`,
`migrationId`, `migrationStatus`, `action`, `workflow: '/api/migrations/:id/...'`).
The ON-02 service functions accept an internal `{ viaMigration: true }` option
used only by `approveMigration`, `updateMigrationMapping` and `cancelMigration`;
the HTTP routes never pass it. After the migration is approved/cancelled, the
ON-02 batch-status and content-hash guards still apply: direct edit/cancel of the
approved batch returns `BATCH_NOT_EDITABLE` / `BATCH_ALREADY_APPROVED`, and a
different unlinked ON-02 batch with the same bytes is refused with
`DUPLICATE_IMPORT` (approved content-hash guard). Cancelling through ON-03 still
cancels the linked ON-02 batch. No new posting path bypasses ON-02.

## Reconciliation, duplicate and conflict policy

Blocking issues are returned in `blockingIssues` and block approval; the owner
can only approve when `canApprove = true` (which implies `blockingIssues = []`).

| Code | Meaning / handling |
| --- | --- |
| `UNRESOLVED_IMPORT_ROWS` | ON-02 preview has invalid / duplicate / unmatched rows (row-level issue codes are shown, e.g. `UNMATCHED_PRODUCT`, `UNKNOWN_SUPPLIER`, `UNMATCHED_PARTY`, `DUPLICATE_OPENING_REFERENCE`). Fix the source file or map source IDs. |
| `RECONCILIATION_INCOMPLETE` | One or more required expected totals are missing → **incomplete balances**; approval blocked. Details include `missingKeys`/`missingLabels`. |
| `RECONCILIATION_DISCREPANCY_UNRESOLVED` | Expected ≠ actual and no explicit resolution note for that metric → **inconsistent / unreconciled balances**; approval blocked. Each discrepancy needs its own written resolution (non-empty, ≤500 chars), stored on the migration and in the audit/report. |
| `BALANCE_AS_OF_AFTER_CUTOVER` | At least one opening-balance bill has `docDate` after the migration as-of date. Move as-of date later (not after the store business date) or correct the bill date. |
| `DUPLICATE_SOURCE_DOCUMENT` | The exact source files (same ON-02 content hash / source fingerprint) were already cut over by another migration or an approved ON-02 batch. Re-upload is rejected at create with 409; approval has an explicit 409 before generic `MIGRATION_NOT_READY`; the partial unique index is the race backstop (mapped, not raw SQLite error). |
| `DUPLICATE_STAGED_MIGRATION` | Another, **earlier-staged** migration has the same fingerprint. Earliest staged run wins (insertion/rowid order); the later run is blocked at assessment/approval with `otherStagedMigrationId` and can proceed once the earlier run is cancelled (or is blocked by `DUPLICATE_SOURCE_DOCUMENT` once the earlier run is approved). |
| `PRE_MIGRATION_BACKUP_REQUIRED` | No backup recorded yet. |
| `PRE_MIGRATION_BACKUP_INVALID` | Recorded backup artifact is unusable: row missing/not completed, non-normal kind, archive missing/unreadable, size/SHA-256 mismatch, or snapshot/row mismatch. Details include `reason`. |
| `PRE_MIGRATION_BACKUP_STALE` | Backup is no longer a fresh recovery point: migration inputs changed (`reason: MIGRATION_INPUTS_CHANGED`, usually also cleared by the edit endpoint) or business data changed (`reason: BUSINESS_DATA_CHANGED`, data-stamp mismatch). Create a fresh backup immediately before approval. |
| `MIGRATION_MANAGED_BATCH` | Direct ON-02 approve/mapping/cancel was attempted on a staged migration-linked batch; use `/api/migrations/:id/*` (`details.code = USE_MIGRATION_WORKFLOW`). |
| `MIGRATION_CANCELLED`, `MIGRATION_NOT_EDITABLE`, `MIGRATION_ALREADY_APPROVED`, `MIGRATION_NOT_READY` | State/conflict errors (409/400) for cancelled/approved/blocked migrations. A different idempotency key on an approved migration returns `MIGRATION_ALREADY_APPROVED`; same key returns 200 with the stored report. |

Additional guards inherited from ON-02: duplicate balance reference for the same
party (`DUPLICATE_OPENING_REFERENCE`), duplicate SKU/supplier/customer codes,
duplicate opening lot keys, re-approval with a different idempotency key
(`BATCH_ALREADY_APPROVED`), and idempotency key reuse on another batch
(`IDEMPOTENCY_CONFLICT`). Unknown preset → `UNKNOWN_MIGRATION_PRESET`; unknown
canonical field in a column map → `INVALID_COLUMN_MAPPING`; invalid expected
values → `INVALID_EXPECTED_TOTAL` / `INVALID_EXPECTED_FIELD`; future/invalid
as-of date → `INVALID_AS_OF_DATE`; missing/empty files → `MALFORMED_IMPORT_FILE`
or `UNSUPPORTED_IMPORT_FORMAT`; malformed file → ON-02 `MALFORMED_IMPORT_FILE`.

**Duplicate source document** semantics: the source fingerprint is the ON-02
content hash of the original file bytes by dataset (not filename, upload order
or columnMap; mapping is provenance). The same legacy bytes re-uploaded with a
different filename and/or different column mapping are still the same source
document and are rejected; changed file bytes are a different document.
Staging the same files twice before either is approved is allowed, but the
**later** run is blocked with `DUPLICATE_STAGED_MIGRATION` (earliest staged row
wins; `reconciliation.duplicateSourceDocument.otherStagedMigrationId` shows the
earlier run). Cancelling the earlier staged run lets the later one proceed;
once the earlier run is approved the later one gains `DUPLICATE_SOURCE_DOCUMENT`.
A DB partial unique index on `(store_id, source_fingerprint) WHERE status =
'approved'` backs the check, and duplicate-index races are mapped to
`DUPLICATE_SOURCE_DOCUMENT`.

**Explicit discrepancy resolution**: the resolution note is free text stored
per metric (not just a boolean acknowledgement), appears in the draft/approved
report JSON + CSV and in the `migration.reconciliation_updated` /
`migration.approved` audit events. Changing expected totals or resolutions on
an approved cutover is rejected (`MIGRATION_NOT_EDITABLE`).

## No-undo, failure, restart and pre-migration backup restore

**No-undo policy:** an approved cutover is immutable and cannot be cancelled,
re-mapped, re-reconciled, re-backed-up or deleted from the migration screen.
The report/UI copy states that after restoring a pre-migration backup the
restored staged migration can be retried once a fresh pre-migration backup is
taken (or cancelled and restaged with a corrected export).
DB triggers `migration_runs_approved_no_update` and
`migration_runs_approved_no_delete` abort any direct SQL UPDATE/DELETE of an
approved `migration_runs` row (the final report is written in the single
staged→approved UPDATE, with its audit event id pre-assigned); staged rows remain
editable/cancellable. Same-key replay reads the stored report without writes and
does not re-check a now-deleted archive; a different key returns
`MIGRATION_ALREADY_APPROVED`.
Corrections use the existing audited workflows (cycle counts and approved
adjustments, quarantine/recall, supplier credits/claims, ledger corrections).
The approved report is a stored snapshot (`report_json`) and all posted rows
have normal opening provenance (`import batch id` = `doc_id` for opening ledger
entries; `source_type='import_opening'`, `source_id=<import batch id>` for
opening stock movements).

**Approval is atomic.** The ON-02 posting and the migration report/status update
run in one outer transaction. If the process or a constraint interrupts cutover
at any point (including after ON-02 rows are written), everything rolls back:
no opening rows, applied keys, idempotency key, `import.approved` or
`migration.approved` audit event survives; the migration and ON-02 batch remain
`staged`, and the recorded pre-migration backup remains intact. Retry with the
**same idempotency key**; after success, replaying the same key returns the same
stored result/audit id without posting again. A different key on an approved
migration is rejected (`BATCH_ALREADY_APPROVED`).

**Recovery after an operator-level inconsistency (criterion 3):**

1. Before cutover, the owner creates the required pre-migration backup from
   Step 3 (or `POST /api/migrations/:id/backup`). The archive is an encrypted
   `.phb` local backup in the configured backup destination.
2. If a cutover fails atomically, the live DB is already unchanged — simply fix
   the cause and retry. If an inconsistent/undesired state was committed
   (including an approved wrong cutover, or dirty rows added after the backup),
   restore that pre-migration archive through the normal local restore workflow
   (`POST /api/restore/preflight` → `POST /api/restore/activate` with
   `confirmation: 'RESTORE'` → restart applies `applyPendingRestore`, or
   Settings → Backup & restore).
3. After restore, the database is the pre-cutover snapshot. The snapshot
   predates the backup's own metadata row (a backup archive cannot contain the
   `backups`/`pre_backup_json` record created after the archive), so the
   restored migration is `staged` and requires a **fresh pre-migration backup**
   before its retry (`PRE_MIGRATION_BACKUP_REQUIRED`). This is expected and is
   enforced by the same archive/hash/freshness gate. A post-approval backup also
   preserves the approved migration row/report, the immutability triggers and
   the approved-fingerprint index; restoring it removes later dirty rows and the
   duplicate guard still rejects re-uploading the same bytes.
4. Create the fresh backup, then retry `POST /api/migrations/:id/approve` with
   an idempotency key. The retry posts exactly once; the previously restored
   dirty rows are gone and the new report references the fresh backup run.

The integration test `tests/integration/erp-migration.test.ts` exercises this
whole path: interrupted cutover (injected trigger) → rollback → dirty post-backup
product → preflight/activate/apply restore → restore verified → fresh backup →
retry same key → exactly-once posting and replay. Existing SYS-14 backup/restore
tests remain the authority for the restore engine itself.

## Data, provenance and audit

Final merged schema (ON-03): **migration version 15
`on03_erp_migration`** in `src/server/migrations.ts` — renumbered from the
branch-local v9 placeholder after main's v9 INV-08 cold storage, v10 SYS-15
offline updates, v11 FIN-06 accounting, v12 CRM-04 staff orders, v13 SYS-16
outbox contracts and v14 PUR-08 desktop extraction; no v1–v14 migration is
edited. It creates `migration_runs` (`id`, `store_id`, `import_batch_id` unique
per store, `status staged|approved|cancelled`, `preset_id/name`,
`source_label`, `as_of_date`, `source_fingerprint`, `files_json` with per-file
SHA-256/size/row count/effective `columnMap`, `expected_json` with expected
totals + resolutions, `pre_backup_json`, `report_json`, `notes`,
created/approved/cancelled actor+timestamps), the partial unique index
`uq_migration_runs_approved_fingerprint`, and the approved-row immutability
triggers `migration_runs_approved_no_update` / `migration_runs_approved_no_delete`.
Fresh upgrade tests cover v5→latest, v11→latest, v12→latest, v13→latest and the
explicit **v14→v15** upgrade (preserves v1–v14 rows/timestamps, creates the v15
table/index/triggers, staged editable/approved immutable); the backup archive is
stamped schema version 15; backup/restore round-trip tests preserve an approved
migration row/report and the partial index/triggers. `migration_runs` is
included in dynamic backup counts automatically and the partial index is part of
the DB snapshot/restore.

The linked ON-02 `import_batches` row stores the original files (bytes replay),
mapping, content hash, row preview and result; `migration_runs` stores the
guided metadata/report. No master, stock or ledger table is written directly by
ON-03; business writes still go through ON-02/domain services.

| Action | Audit event | Entity |
| --- | --- | --- |
| Stage migration | `migration.created` (files, mapping, preset, asOf, fingerprint, expected) | migration_run |
| Map source IDs | `migration.mapping_updated` (before/after mapping) + ON-02 `import.mapping_updated` | migration_run |
| Save expected/resolutions/as-of | `migration.reconciliation_updated` (before/after) | migration_run |
| Create backup | `migration.pre_migration_backup_created` (+ existing `backup.created`) | migration_run |
| Approve cutover | `migration.approved` (expected, resolutions, reconciliation rows, valuation, bills, counts, applied records, backup, no-undo) + ON-02 `import.approved` and master/lot/open-stock audits; report stores both audit event ids and backup run id | migration_run |
| Cancel | `migration.cancelled` + ON-02 `import.cancelled` | migration_run |

**RBAC** (enforced at service boundary, plus tenant `store_id` scoping):

| Action | Permission |
| --- | --- |
| presets, inspect, list/get, report, create/stage, mapping, reconciliation, cancel | `purchase.import` (owner, stock clerk) |
| create pre-migration backup | `backup.manage` (owner) |
| approve cutover | `store.manage` (owner) |

Cross-store migration IDs return 404; mapping targets are resolved only inside
the current store; the other store's run is untouched. Cashier/pharmacist/
accountant receive 403 on migration routes.

## Fixtures and exact expected results

Committed synthetic fixtures live in `tests/fixtures/erp-migration/` (see its
README): `legacy-erp-{products,suppliers,customers,lots,balances}.csv`
(`legacy-erp-export` preset), `chemist-suite-products.csv`,
`custom-products.csv` and `expected-totals.json`.

Legacy ERP fixture expected cutover controls (from `expected-totals.json`):

| Control | Expected | Actual after mapping aliases |
| --- | --- | --- |
| Opening stock valuation | **₹2,415.00** (241500 paise) | ₹2,415.00 |
| Customer dues (receivable) | **₹2,700.00** (270000 paise) | ₹2,700.00 |
| Supplier dues (payable) | **₹13,300.00** (1330000 paise) | ₹13,300.00 |
| Opening stock base quantity (optional) | 410 | 410 |
| Supplier advances (optional) | ₹0.00 (0) | ₹0.00 |
| Customer advances (optional) | ₹100.00 (10000) | ₹100.00 |

Unmatched/alias rows in the fixture: product `ERP-P-EXIST` → existing SKU
`DEMO-PARA-500`; supplier party `ERP-V-EXIST` → existing `SUP-01` (also the
vendor ref on `LEG-LOT-5`); customer party `ERP-C-EXIST` → existing Demo
Customer `9000000101`. Before mapping the preview has 14 rows: 11 valid, 3
unmatched; actual totals are lower (stock ₹2,295.00, customer ₹2,400.00,
supplier ₹12,500.00, base qty 390) and four discrepancies show side-by-side.
After mapping: 14 valid, 0 unmatched; all six expected controls matched;
opening valuation / bill-level references post as 5 lots, 410 base units,
₹2,415.00 valuation and 5 dated opening ledger bills (supplier payable
₹13,300.00, customer receivable ₹2,700.00, customer advance ₹100.00).

## Tests and commands

```bash
npm run typecheck
npm run build
npx vitest run tests/unit/erp-migration.test.ts tests/integration/erp-migration.test.ts
npx vitest run          # full unit/integration suite
npx playwright test tests/e2e/ui-zz-erp-migration.spec.ts --reporter=line
npx playwright test --reporter=line   # full e2e suite on rebuilt dist
npx vitest run --maxWorkers=1          # stable full unit/integration run on shared hosts
```

- `tests/unit/erp-migration.test.ts` (9 tests) — presets/field-map completeness
  and uniqueness, strict expected/resolution parsing, metric definitions, report
  CSV escaping/metadata + formula-injection neutralisation, inspect row/size
  limits, parser mapping errors/override priority, fingerprint-unique error
  mapping.
- `tests/integration/erp-migration.test.ts` (14 tests) — inspection/presets/
  custom field mapping; happy-path alias/unmatched-ID mapping + side-by-side
  totals + backup gate + approval/report/CSV/provenance/audit + idempotent
  replay + duplicate re-upload; incomplete expected totals, inconsistent totals
  + explicit resolutions, as-of-after-cutover rejection; duplicate opening
  reference + staged/post-cutover duplicate source document; earliest-staged
  duplicate wins/cancel unblocks/fingerprint independent of filename+columnMap/
  different-key `MIGRATION_ALREADY_APPROVED`; ON-02 direct approve/mapping/cancel
  bypass blocked and approved/duplicate directions preserved; ON-02 columnMap
  validation + effective mapping provenance; backup archive missing/truncated/
  modified/row-deleted/non-normal-kind; mapping+reconciliation edit backup
  invalidation and business-data staleness; approved-row SQL immutability +
  stored-report replay without re-checking archive; concurrent approvals +
  partial unique-index backstop; post-approval backup/restore round-trip;
  interrupted cutover rollback → backup restore → fresh backup → retry exactly
  once; RBAC/cancel/tenant isolation.
- `tests/e2e/ui-zz-erp-migration.spec.ts` — real browser wizard: inspect mapping →
  dry run → expected values → map aliases → matched side-by-side totals →
  pre-migration backup → owner approval → immutable report/CSV → duplicate
  source rejection. It runs last (after `ui-ux-chemist`) and creates dedicated
  synthetic `E2E-ERP-*` masters, so it never mutates the seeded Demo Para
  stock/parties that earlier journeys assert on.
- Existing ON-02 tests (`tests/unit/imports.test.ts`,
  `tests/integration/imports.test.ts`) continue to pass unchanged.

**Screenshots:** `scripts/capture-ui-erp-migration.mjs` drives the real wizard
against a freshly seeded demo server and writes real 1366×768 / 1024×768
captures + `screens.json`; the conductor-approved manifest lives at
`docs/agent-ops/screens/pr-128/manifest.json` (see the PR).

## Scope limits / gaps

- Presets are synthetic example column maps, not certified connectors for any
  named commercial ERP; arbitrary exports use editable per-file field mapping.
  Multi-file per dataset is supported by API; the wizard uploads one file per
  dataset (combine exports before upload if needed).
- No automatic OCR/PDF/legacy-DB ingestion: CSV/XLSX only (same as ON-02).
- Discrepancy resolution is an explicit written note per metric with
  owner approval; it does not auto-adjust expected totals or post adjustment
  journals. The actual posted opening valuation/dues always come from the
  ON-02 rows.
- No undo of an approved cutover; recovery relies on the pre-migration backup +
  existing audited stock/ledger correction workflows.
- No Windows/Android hardware benchmark for this feature; the migration is local
  SQLite + browser and measured only by the automated test timings in the PR.
  Browser captures are macOS Chromium at 1366×768 and 1024×768.
- **Backup-freshness data stamp residual limitation:** the data stamp is a hash
  of business-table row counts + stock/sales/ledger/attachment aggregates (the
  approach accepted by the architect). It catches inserts/deletes and stock,
  valuation, sales, ledger or attachment aggregate changes after the backup, but
  it does **not** detect a pure in-place edit that leaves counts and aggregates
  unchanged (e.g. changing a customer's phone number or a shelf label after the
  backup). If any in-place master/settings edit is made after the backup, take a
  fresh pre-migration backup immediately before approval.

## ON-04 (#145) — PKS Stockist backup preflight (no schema migration)

A PKS Stockist v26.03 backup (`.zip` or extracted DBF folder) can be read **read-only** on `/migrations` through the **PKS Stockist backup — read-only preflight & reconciled dry run** panel (`services/pks-migration.ts`). It validates structure/CRC against an allowlist, maps a versioned canonical opening dataset (`pks-stockist-v26.03-v1`), and stages the result through the normal ON-03 `createMigration` → ON-02 preview path; nothing posts and the source is never modified/uploaded. Accepted rows use these same canonical columns/templates (products, suppliers, customers, opening_lots, and opening_balances only when `BL_AMT ≠ 0`); exceptions and excluded rows stay in the local preflight and are never silently imported. Both owner and accountant review acknowledgements are required before ON-03 approval of a PKS-staged run (`PKS_REVIEW_ACK_REQUIRED`), in addition to the normal backup/expected-control checks. Actual-run sanitized evidence: `docs/validation/pks-on04/actual-backup-2026-12-21/`; operator steps and 4 GB Windows pending checklist: `docs/operations/PKS-ON04-PREFLIGHT.md`.
