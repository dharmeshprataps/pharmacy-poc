# SYS-15 signed offline updates — verification evidence (task-90)

Status: implemented on branch `feat/offline-updates` (base main `9a838b4`); **#85 stays In Progress**
until owner acceptance and real Windows/USB/hardware evidence. This file records exactly what was
run locally and what was not.

Operator guide: [docs/operations/OFFLINE-UPDATES.md](../operations/OFFLINE-UPDATES.md).

## Environment

- macOS (Darwin, arm64), Node v26.8.1, built-in `node:sqlite`, local filesystem.
- Synthetic demo seed + synthetic vendor Ed25519 key (`tests/fixtures/updates/synthetic-vendor-private-key.pem`, whose public key is the compiled-in POC trust anchor). No real product/patient data, no network access.
- Base: main `aa27795` (INV-08 cold storage v9, #122; earlier #120 SearchForm autofocus fix and #123 audit); branch adds migration **v10 `offline_update_jobs`** after cold storage v9 — `update_jobs`, `update-trust.ts`, `update-package.ts`, `updates.ts`, routes, Settings → Offline updates UI, tests, docs. Baseline schema **10**; a signed package advances it (v10 → v11 in tests/demo).

## Commands and results (recorded at this PR's head)

| Check | Command | Result |
| --- | --- | --- |
| Typecheck | `npm run typecheck` | clean (exit 0) |
| Unit — package/signature/compatibility + migration SQL guard | `npx vitest run tests/unit/update-package.test.ts` | **16 passed** |
| Integration — full update lifecycle, SQL guard, fatal startup, cross-pending guards | `npx vitest run tests/integration/updates.test.ts` | **10 passed** |
| Migration integrity (v10 after v9 cold storage) | `npx vitest run tests/unit/migrations.test.ts tests/integration/migrations.test.ts` | **10 passed** (6 unit + 4 integration) |
| Unit + integration (full) | `npm test`; `npx vitest run --maxWorkers=4` | **42 files / 365 tests passed** at the merged v10 head (main `aa27795` baseline 40 files / 339 tests; this slice +2 files / +26 tests). Clean run: `npx vitest run --maxWorkers=4` → 42/42 files, 365/365 tests (39.8s). The default high-parallelism `npm test` on the shared host intermittently showed a single **unrelated existing** spec failing by `ETIMEDOUT` / socket hang up / login 401 (`ocr-review`+`purchasing`, then `purchasing-import`, also `suppliers`, `customers`, `reports`, `sales`, `catalog`, `ledger`, `backup-reliability`, `inventory` in earlier runs); each failed spec passed on immediate isolated rerun (e.g. `purchasing-import` 4/4; `ocr-review`+`purchasing` 19/19). No SYS-15 assertion failed. CI `verify` at the final head is the authoritative full-suite run. |
| Build | `npm run build` | Vite client + `dist/server.mjs` built |
| Backup/restore regression | (covered by `npm test`; backup suites unchanged) | existing SYS-14 suites pass with the `pre-update` kind + schema-range restore changes |
| Playwright — updates UI | `PHARMACY_E2E_PORT=4361 npx playwright test tests/e2e/ui-updates.spec.ts` | **2 passed** |
| Playwright — full | `PHARMACY_E2E_PORT=4369 npx playwright test` | **73 passed** (1.5m) after merging main `aa27795`; includes the 2 SYS-15 journeys, both SYS-14 journeys, the INV-08 cold-chain journey and the existing UI/UX suites |
| Screenshot capture | `node scripts/capture-ui-updates.mjs …` + `node scripts/agent-screens.mjs manifest --pr 121` | **9 real captures** at the synced code head; manifest validates at the frozen head; conductor approval pending |

Environment note: the shared host also runs other agents' Playwright/vitest suites in parallel; under
high load existing unrelated specs intermittently fail with supertest `ETIMEDOUT` / `socket hang up`.
Those pass on immediate isolated rerun. No SYS-15 test failed in any full run. New tests are
deterministic: synthetic packages signed with the fixture key; fixed clock; a deterministic
`hook(step)` fault-injection seam for mid-transaction failures; crash states prepared by
uncommitted SQLite transactions / marker + job rows (no timing or OS kills).

## Acceptance mapping (issue #85 / SYS-15)

| Acceptance / scope item | Evidence |
| --- | --- |
| Apply a trusted offline update; verify stored transactions and configuration before/after | `tests/integration/updates.test.ts` happy path: seeded store + posted sale + Rx attachment; preflight (signature, compatibility, snapshot dry-run, no live writes); apply with `UPDATE` confirmation; schema v10→v11, new product `UPD-VITD-500` (with units/rule), future-dated rule for `TEST-PARA-80` (old rule closed 2026-12-31), settings `rx.retentionMonths=24` / `sales.blockBelowCost=true`; **sales rows, stock totals, ledger, users, Rx attachment bytes, all historic table counts unchanged**; attachment still decrypts via API; invoice unchanged; pre-update encrypted backup `kind=pre-update`, schema v10; audit `update.applied`; `update_log`/`update_jobs` applied; status reflects it. |
| Reject corrupt / untrusted or incompatible package; continue prior installation | `tests/integration/updates.test.ts` rejection matrix (16 cases): tampered payload, wrong key (same keyId), unknown key id, corrupt text, empty file, unsupported format v2, app too old, schema downgrade, schema too new, non-contiguous migration plan, failing migration SQL (dry-run), disallowed setting key, invalid setting value, duplicate existing SKU, rule for unknown SKU, missing file. Plus unit tests: ciphertext/signature/header tamper, wrong/rotated/expired anchor, oversized, bad payload schema/expiry, bad settings. Assertions: stable error code, **no product/schema/config/backup change**, historic snapshot identical, no pending marker, rejection recorded (`update_jobs rejected`, `update_log rejected`, `audit update.rejected`). |
| Reject untrusted/corrupt without a token; unsigned/unknown-key never interpreted | `tests/unit/update-package.test.ts`: signature verified before payload interpretation; unsigned → `SIGNATURE_INVALID`; other key → `SIGNATURE_INVALID`; unknown/expired anchor → `UNKNOWN_SIGNING_KEY` / `SIGNING_KEY_EXPIRED`; rotation when anchor added; `parseUpdatePackage` unit tests. |
| Interrupt migration and demonstrate restoration / rollback to a consistent state | `tests/integration/updates.test.ts` rollback suite: (1) fault injection at `after-migrations`, `after-configuration`, `before-commit` — the single SQLite transaction rolls back schema+data; DB still schema v10, no new table/product/setting, historic snapshot identical; job `failed`, `update_log failed`, audit `update.failed`, marker removed, **pre-update backup kept and decryptable**; (2) simulated crash mid-migration (second connection runs DDL + `schema_migrations` insert inside an uncommitted `BEGIN IMMEDIATE`, then closes → SQLite rolls back; job `applying` + marker) → next-start `recoverInterruptedUpdate` returns `rolled_back` (`UPDATE_INTERRUPTED_ROLLED_BACK`), no partial table/schema, historic data intact, attachment readable, backup kept, `update_log`/audit recorded; (3) leftover marker with already-applied job → `applied_cleanup`; (4) stale `validated` job expires, stale `backup_created` job → `rolled_back`, token refused. |
| Consistent pre-update backup + reversible migration | Happy path shows mandatory encrypted pre-update backup (kind `pre-update` on configured destination; `openArchive` verifies schema v10 and counts; `backups` run verified). **Rollback by restore**: preflight + activate the pre-update archive on the updated (schema v11) installation → startup restore applied; schema back to v10, new product/table/settings removed, historic snapshot identical, attachment readable; stale validated job expired by startup reconciliation; the same package can be validated and applied again. Backup/restore schema compatibility widened to `[app baseline .. current DB schema]` so pre-update archives remain restorable; a fresh baseline installation rejects schema-11 archives (`SCHEMA_VERSION_UNSUPPORTED`). |
| Owner authorization + permission at boundary | `updates.apply` (owner only) checked before body validation on `/api/updates/status|preflight|apply`: cashier/pharmacist/accountant/stock_clerk → 403, anonymous → 401; apply requires explicit `UPDATE` confirmation; package token single-use, 30 min TTL, bound to path + SHA-256; package changed after validation → 409 `PACKAGE_CHANGED`; token replay after failure → `UPDATE_JOB_NOT_VALIDATED`; state changed after validation → re-dry-run fails `CATALOGUE_UPDATE_FAILED` before taking another backup. UI hides the tab for non-owners (`ui-updates.spec.ts` + `updates-cashier-owner-only-1366` screen). |
| Progress / explicit pending/failed status; never requires update download for startup | `update_jobs` lifecycle (`validated`→`backup_created`→`applying`→`applied`/`failed`/`rolled_back`; `rejected`), `update_log` outcomes, `update-pending.json` marker, `GET /api/updates/status` (active job, last applied/failed/rejected, pending marker, backup readiness, blockers, update log). Startup `reconcileUpdateState` runs before serving and logs applied-cleanup/rolled-back/inconsistent outcomes; no update is required to start or bill (routes/UI only; no network). |
| Migration / setup / seed / restart behaviour | `tests/unit/migrations.test.ts` + `tests/integration/migrations.test.ts`: contiguous 1..N, unique versions/names, v1–v5 names pinned, v5→v10 in-place upgrade preserves prior rows/applied_at and adds v6/v7/v8/v9/v10 schema (v9 INV-08 cold storage + v10 `update_jobs`), rerun no-op, stored-name mismatch guard; after #122 merge the migration list keeps cold storage at **v9** and `offline_update_jobs` at **v10**. Startup reconciliation is called from `src/server/index.ts` before seeding/serving; no-pending-marker startup is unchanged. |
| Optimistic/boundary conditions | Package duplicate detection by hash and by `packageId+version`; migration version/name conflicts; `PACKAGE_EXPIRED`; backup-not-configured → preflight `readyToApply:false` + no token; `UPDATE_BACKUP_FAILED` (not independently fault-injected; inherited from SYS-14 backup failures); non-contiguous/reordered migrations normalised ascending; settings typed/bounded; allow-list enforced; products duplicate SKU; rules for unknown SKU / overlap (via dry-run) rejected. |
| **Migration SQL guard (architect-required)** | `validateMigrationSql` (`update-package.ts`) tokenizes SQL (strings/quoted identifiers/comments opaque; statement splitting respects `CREATE TRIGGER … BEGIN … END` bodies). Rejects transaction control (`BEGIN`/`COMMIT`/`END`/`ROLLBACK`/`SAVEPOINT`/`RELEASE`), `PRAGMA`, `ATTACH`/`DETACH`, `VACUUM` with `MIGRATION_SQL_NOT_ALLOWED`; allows normal DDL/DML, `CASE … END` expressions, keyword-like text in strings/comments and trigger `BEGIN … END` bodies. Enforced in compatibility validation (preflight + apply), again before each migration in the snapshot dry-run and in the apply transaction, and the transaction must still be active after each migration (`db.isTransaction === false` check). **Unit** (16 tests): 16 unsafe forms incl. lowercase/comment-hidden; safe trigger/CASE/string cases; signed payload compatibility rejects. **Integration**: 5 guard cases added to the rejection matrix (`COMMIT` escape, `PRAGMA writable_schema`, `PRAGMA foreign_keys`, `ATTACH`, `VACUUM`) → 422, no `escape_probe`/`escape_after` tables, schema v10, `PRAGMA foreign_keys` still 1, `writable_schema` still 0, zero backups, rejected rows recorded, historic snapshot identical; plus separate 6-case guard test (`COMMIT`, writable_schema, foreign_keys, ATTACH, VACUUM, SAVEPOINT) and a **normal trigger migration passes** preflight dry-run + apply + triggers really execute (CASE defaults + explicit values) with historic data unchanged. |
| **Fatal startup recovery (architect-required)** | `readPendingUpdateMarker(dataDir)` returns `none` / `valid` / `invalid`; `recoverInterruptedUpdate` returns `marker_invalid` (`UPDATE_PENDING_MARKER_INVALID`, marker kept) for unreadable/invalid marker and never guesses a job; `reconcileUpdateState` returns early for fatal states (no stale-job `rolled_back` rewrites, no validation expiry). `updateRecoveryFatalExit()` maps `inconsistent`/`failed`/`marker_invalid` → exit **3**; `src/server/index.ts` logs an actionable CRITICAL message, keeps `update-pending.json` + pre-update backup, closes the DB and exits 3 before listening (also exits 3 on an unexpected reconciliation exception instead of continuing). **Integration** (`updates.test.ts`): malformed marker + `applying` job → `marker_invalid`, job stays `applying`, `staleJobs=0`, marker kept, fatal exit 3; after removing marker, normal reconcile marks it `rolled_back`; valid marker with mismatched `fromSchema` (+ real job) → `inconsistent` `UPDATE_INTERRUPTED_SCHEMA_MISMATCH`, marker kept, job `failed`, fatal exit 3, no stale/expiry mutations; **real spawned `index.ts`** (`node --import tsx src/server/index.ts`, fresh DB in temp dataDir) exits **3** for both a malformed marker and an inconsistent marker, stderr contains the CRITICAL message, stdout does not contain “listening”, marker still exists. |
| **Cross-feature pending guards (non-blocking recommendation)** | Preflight/apply refuse with 409 `RESTORE_PENDING` while a SYS-14 restore request is staged (asserted between restore activate and restart-apply); restore preflight/activate refuse with 409 `UPDATE_PENDING` while `update-pending.json` exists (asserted while an interrupted update marker is present, before the simulated crash). No data changed/activated by either refusal. |
| UI evidence | Settings → Offline updates: 9 real screens (`updates-empty`, `updates-ready`, `updates-rejected`, `updates-preflight-summary`, `updates-confirm`, `updates-applied`, `updates-history`, `updates-applied-1024`, `updates-cashier-owner-only`) in `docs/agent-ops/screens/pr-121`; E2E journey covers reject → validate → confirm → apply → setting live → history → already-applied refusal → 1024; non-owner no tab + 403. |

## What the dry-run and apply verify

- Preflight dry-run (on a `VACUUM INTO` copy, discarded afterwards): migration SQL executes;
  `createProduct`/`createProductRule`/setting validation succeeds; reconciliation checks pass
  (SQLite integrity, foreign keys, non-negative lot/state stock, invoice totals = lines + round-off,
  invoices have lines, Rx attachments resolve, active owner); **23 historic tables keep identical
  row counts**; stock/invoice/ledger aggregates identical; only declared products/rules/migrations
  changed (expected counts). The live DB is not written and no backup is taken.
- Apply transaction postconditions: same checks inside the transaction before commit; unexpected
  counts or any error throws → full rollback.

## Local performance observation (not a hardware target)

The synthetic update (1.9 KB `.phup`, one migration, one product, one rule, two settings) validated
and applied against the seeded demo DB in the integration test's ~1 s happy path (including all
HTTP, scrypt logins and a pre-update encrypted backup of the whole DB). No benchmark on the 4 GB
Windows/HDD reference PC, a large multi-year dataset or a slow USB drive was performed.

## Not verified here / honest gaps (also in operator guide §8)

- **No app-binary replacement**: packages carry signed migrations + catalogue/config data; the
  installer/binary update track (SYS-09) is separate. A package requiring a newer app is refused;
  actual Windows binary swap/service restart is not implemented.
- **Real Windows / USB / low-end hardware**: real USB removal mid-validation, NTFS ACLs/EDR file
  locking, genuine disk-full during apply, antivirus scanning delays and 4 GB/HDD timings are not
  tested. Windows x64 CI runs the automated test suite only.
- **Real power cut/process kill** during apply is simulated deterministically (uncommitted SQLite
  transaction/marker/job states); hardware power-loss is not exercised — SQLite rollback is relied
  on. Fatal startup recovery is tested through a real spawned `index.ts` (exit 3), but there is no
  automated repair wizard: an operator must inspect/restore the backup or repair the marker.
- **Signed migration SQL remains trusted vendor input**: the SQL guard blocks transaction escape
  and SQLite internals and keeps every migration inside the update transaction, but a trusted
  vendor can still run arbitrary allowed DDL/DML; the snapshot dry-run, single transaction,
  postconditions and historic-data checks bound what commits. Authenticity is the vendor key.
- **Synthetic trust anchor/private key in the repo** (demo/tests only). Real vendor key custody,
  signing ceremony, revocation distribution, anchor rotation in a shipped installer are process
  responsibilities, not implemented. Authenticity boundary = vendor private key + compiled anchor.
- **No downgrade / no cross-version package conversion**: older target schema is refused; undoing a
  successful update = restoring the pre-update backup. Fresh baseline installs only accept
  baseline-schema archives (newer archives need the matching update first).
- Package `kind` is descriptive; content rules (migration plan, allow-listed settings, catalogue
  validation) are enforced but a mislabelled kind alone is not rejected.
- Only four store settings are updatable; catalogue updates add products and effective-dated rules
  only (no editing/deleting historic products, sales, stock or ledger).
- Preflight/apply run synchronously on the Node event loop (snapshot copy + dry-run + scrypt backup
  + DDL); expect a brief HTTP pause proportional to DB/attachment size.
- **#85 remains In Progress** until the owner accepts the pending hardware/real-world runs; this PR
  does not mark it Done.
