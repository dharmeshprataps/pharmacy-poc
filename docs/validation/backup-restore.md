# SYS-14 backup + guided restore — verification evidence (task-70)

Status: implemented on branch `feat/backup-restore` (synced with main `2ef6cd6`); **#84 (SYS-14) and
#83 (SYS-13) stay In Progress** until real Windows / external-disk / disk-full acceptance
runs are accepted by the owner. This file records exactly what was run locally and what
was not.

> **23 Dec 2026 acceptance-drill addendum:** a repeatable synthetic-only drill now exercises the built server end-to-end: encrypted manual backup → fresh-install guided restore on a restart → full DB/invoice/stock/ledger/users/roles/Rx/settings reconciliation → wrong passphrase/tampered/truncated/missing/unavailable negatives → existing-install encrypted pre-restore safety backup + cancel + apply → automatic rollback after a tampered staged attachment. Evidence: [`sys14-restore-drill-2026-12-23/`](sys14-restore-drill-2026-12-23/drill.md); analysis/limits: [`sys14-fresh-restore-drill.md`](sys14-fresh-restore-drill.md); runbook §11. Target-hardware acceptance (real Windows/NTFS/USB/4 GB/HDD/power cut/scheduler) remains **PENDING**; #84 stays In Progress.

Operator guide: [docs/operations/BACKUP-RESTORE.md](../operations/BACKUP-RESTORE.md).

## Environment

- macOS (Darwin, arm64), Node v26.8.1, built-in `node:sqlite`, local filesystem. Branch synced with main `2ef6cd6` (ON-02 onboarding v5 + seven-day SYS-03 exercise); the SYS-14 migration is `v6`.
- Synthetic demo seed (`seedDemo`) + synthetic prescription attachments only; no real
  pharmacy or patient data.
- No network access is needed by the feature or the tests.

## Commands and results (recorded at this PR's head)

| Check | Command | Result |
| --- | --- | --- |
| Typecheck | `npm run typecheck` | clean (exit 0) |
| Unit + integration | `npm test` | **36 files / 294 tests passed** (clean run; merged-main baseline `2ef6cd6`: 31 files / 258 tests; this slice adds 5 files / 36 tests). |
| Backup/restore/migration suites only | `npx vitest run tests/unit/migrations.test.ts tests/unit/backup-archive.test.ts tests/integration/backup.test.ts tests/integration/backup-reliability.test.ts tests/integration/backup-scheduler.test.ts` | **36 tests passed** (6 + 9 + 3 + 14 + 4) |
| Build | `npm run build` | Vite client + `dist/server.mjs` built |
| Playwright (full) | `PHARMACY_E2E_PORT=4351 npx playwright test` | **66 passed, 1 failed**: the 1 failure is the existing `tests/e2e/ui-ux-chemist.spec.ts` “keyboard-selectable catalogue rows, expiry window buttons and shortage entry” test (ArrowUp focus on a catalogue row); it is not a backup/restore test, catalogue/keyboard code is unchanged by this branch (App route added by main), and it passes in isolation (`--grep`). Earlier full runs at the pre-merge head passed 67/67; recorded here honestly, not hidden. |
| Playwright (backup) | `PHARMACY_E2E_PORT=4353 npx playwright test tests/e2e/ui-backup.spec.ts` | **2 passed** at the rework head |
| Screenshot capture | `node scripts/capture-ui-backup.mjs …` + `node scripts/agent-screens.mjs manifest --pr 117` | 16 real captures, manifest in `docs/agent-ops/screens/pr-117`; **conductor re-approval pending at this head** |

Environment note: the shared host runs several agents' Playwright/vitest suites in parallel.
Under high load, existing unrelated specs intermittently failed with supertest `Parse Error`
/ `socket hang up` / `ETIMEDOUT` (customers, ledger, purchasing, OCR, sales, and once the
backup permissions loop); each passed on immediate isolated rerun, and a low-load clean run
passed 36/36 files / 294/294 tests. No backup/restore assertion failed in any run after the
rework; the new tests are deterministic (injected clock, free-space probe and an injectable
file-move seam for interrupted-swap simulations). CI `verify` at the PR head is the
authoritative full-suite run.

## Acceptance mapping (issue #84 / SYS-14)

| Acceptance / scope item | Evidence |
| --- | --- |
| Consistent database snapshot + protected attachments/config + manifest/integrity checks + encryption | `tests/unit/backup-archive.test.ts` (roundtrip, AES-256-GCM + scrypt, header has only KDF/wrapped key, plaintext never in archive, distinct salt/DEK per archive); `tests/integration/backup.test.ts` (real backup via API; archive starts `PHARMBK1` and contains no store/user/SKU plaintext; manifest counts/aggregates equal the snapshot; attachments decrypted and verified). `VACUUM INTO` snapshot, all attachment files + `attachment.key` + config + README. |
| Scheduled daily / optional hourly + manual backups to a selectable destination | `backup-scheduler.test.ts`: local-time daily slot at 21:00, hourly slot once per hour, no duplicate on repeated ticks, next-day slots, disabled/no-key/pending-restore guards. `backup-reliability.test.ts`: manual backup to external/temp destination; settings validation. `backup.test.ts`: archive written under the selected directory. |
| Retention | `backup-reliability.test.ts`: retain 2 → 3 backups leaves the newest 2, deletes the oldest, never deletes an unrelated file; run history keeps all 3. Safety backups keep their own last 5. |
| Status + actionable failed-backup warning | `backup-reliability.test.ts`: blocked destination → 503 `DESTINATION_UNAVAILABLE`, failed run recorded, status `lastFailure` + `LAST_BACKUP_FAILED` error with hint; after a later success the warning clears while the last failure remains visible. UI: `ui-backup.spec.ts` + `backup-failed-warning-1366` / `backup-success-1366` screens. |
| Guided restore on a fresh installation; archive verified before activation | `backup.test.ts` roundtrip: fresh empty data dir → `/api/setup/restore/preflight` (checks, counts, aggregates, Rx attachments, disk space, `current: null`) → unconfirmed activation rejected → `activate` stages only (`restart_required`, safety-backup null for empty install) → `applyPendingRestore` behaves like startup → restored DB/app reconciles. UI: `setup-fresh-restore-*` screens; fresh-install endpoints return `409 ALREADY_SETUP` once configured (tested). |
| Wrong passphrase / tamper / truncation rejected; invalid archive not activated | Unit: wrong passphrase, ciphertext flip, header createdAt tamper, wrapped-key tamper, ciphertext truncation, header truncation, wrong version, non-archive, bad magic, entry checksum mismatch (via payload unpack), trailing bytes. Integration: 7 invalid inputs through `/api/restore/preflight` (wrong passphrase, tampered, header-tampered, truncated, text file, missing file); no staging/pending marker; DB counts/aggregates unchanged. Activation with a token for a different path → `409 ARCHIVE_CHANGED`; archive replaced after preflight → rejected, nothing staged. |
| Restore reconciliation of lot stock, invoices, balances, users, Rx attachments | `backup.test.ts`: seeded store + 2 posted invoices (cash + credit), customer ledger balance, extra owner user, changed store name/settings, verified prescription with encrypted PNG attachment. After fresh restore: `computeReconciliation` equals pre-backup counts (except the restore audit event) and aggregates; invoices and ledger rows identical; user set includes new owner; store name/settings restored; restored owner/cashier/pharmacist logins work; `GET /api/prescriptions/:id/attachment` returns the exact original PNG base64; lot saleable base = 115 after 3+2 units sold. Every preflight/apply runs: SQLite `quick_check`, `foreign_key_check`, non-negative lot/state stock, invoice totals = lines + round-off, invoices have lines, Rx attachment links resolve, active owner, attachment ciphertext SHA-256 + decrypt + plaintext SHA-256. |
| Safety backup + rollback | `backup-reliability.test.ts`: existing installation restore → encrypted `pre-restore` safety archive (decryptable with passphrase; contains the *current* data including the later sale) + path returned; cancel removes marker/staging and keeps data; re-stage + startup apply replaces with the backup and keeps the safety archive/rollback folder; rollback test corrupts a staged attachment in a marker-consistent way → `applyPendingRestore` fails post-swap reconciliation, rolls back, previous DB with the later sale is active, `restore-log.json` shows `rolled_back`. |
| Disk-space precheck (before backup and restore) | `backup-reliability.test.ts`: injected free-space probe 1 MiB → backup 503 `DISK_SPACE_INSUFFICIENT` + failed run + warning + no archive; fresh restore preflight `space.sufficient=false`, activation `409 DISK_SPACE_INSUFFICIENT`, nothing staged. Real `statfsSync` is used in production; precheck estimates are in the operator guide. |
| Owner-only permissions | `backup.test.ts`: cashier/pharmacist/accountant/stock_clerk get 403 on status, list, manual backup, settings, passphrase, restore preflight/activate/cancel; anonymous 401; non-owner activation with a valid token 403; fresh-install endpoints closed after setup; `ui-backup.spec.ts` + `backup-owner-only-cashier-1366`. |
| UI displays last success and failure | Settings → Backup & restore health cards + warning list; `ui-backup.spec.ts`; screens `backup-empty`, `backup-configured`, `backup-failed-warning`, `backup-success`, `backup-runs`, `backup-restore-summary`, `backup-restore-confirm`, `backup-restart-required`, `backup-restore-cancelled`, `backup-success-1024`; fresh Setup screens. |
| Ordinary offline startup unaffected | Scheduler is an unref'd background timer; backup never runs inside a posting transaction; `VACUUM INTO` never writes to the live DB; a backup failure is caught, recorded and logged, and the server keeps serving. Startup applies pending restores before opening the DB; no pending marker → identical startup path. Full existing suite + 65 prior E2E journeys still pass. |
| SYS-13 alignment | Startup `assertIntegrity` failure now logs actionable guidance and exits without resetting data; pending-restore apply/failure/rollback diagnostics are logged and written to `restore-log.json`; disk-space precheck before backup/restore; scheduler refuses to snapshot the old DB while a restore is pending. No crash-injection/power-cut hardware test is claimed. |

| Interrupted-swap recovery + fatal half-applied states | `backup-reliability.test.ts` “interrupted restore swap recovery (simulated crashes)”: (a) all live artifacts stashed / live DB missing; (b) staged DB moved in, stage incomplete; (c) partial stash; (d) full swap + stage removed before marker cleared; (e) crash mid-rollback; recovery failure stops startup and next start finishes; stash failure with failed put-back stops startup and next start restores; stash failure with successful put-back reports `failed`/no swap. `applyPendingRestore` never deletes or re-applies over a non-empty rollback folder; recovery is driven by `priorLiveArtifacts`; plaintext staging is cleaned on failed/rolled_back/recovery; rollback copies are pruned to the newest 3. |
| Migration collision / integrity | `tests/unit/migrations.test.ts`: strict contiguous 1..N, unique versions, unique non-empty names, v1–v5 names pinned, **v5→v6 in-place upgrade** (v6 adds backup columns/table, prior rows/applied_at untouched, rerun no-op), stored-name mismatch guard in `runMigrations` (throws `Migration N name mismatch` and refuses to continue). Backup migration renamed `v5 → v6` with name `backup_settings_and_run_diagnostics` unchanged. |
| Restore safety hardening | Live DB must be inside the data directory (`isPathInsideReal`, symlink-aware; `409 RESTORE_DB_PATH_UNSUPPORTED`); manifest store identity is read from the snapshot DB; KDF header params clamped (N 16384–65536, r 1–8, p 1–4) and scrypt failures mapped to archive errors (unit-tested); fresh-install staged restore has no UI cancel and the guidance/hints/docs say restart applies it and manual abandon = stop app + delete `restore-pending.json` + `restore-staging/`; owner cancel applies to existing installations only. |

## Local performance observation (not the hardware acceptance target)

Measured with a throwaway script on the synthetic seeded store (11 lots, 10 products, 5 users,
0 invoices) plus **3 × 512 KiB synthetic Rx attachments**; archive **2,449,752 bytes**:

| Step | Time |
| --- | --- |
| set passphrase (two scrypt derivations incl. verification) | 55 ms |
| manual backup: VACUUM INTO + attachment decrypt-verify + encrypt + write + decrypt-verify | 72 ms |
| restore preflight: decrypt + manifest/database/attachment verification | 64 ms |
| restore activation: re-verify + pre-restore safety backup + staging | 148 ms |
| startup apply: staged verify + file swap + reconciliation + attachment decrypt | 10 ms |
| **total restore path (preflight → applied)** | **≈222 ms** |

This is a tiny fixture on an Apple-silicon Mac with a warm cache. It does **not** demonstrate
the ≤30-minute restoration target on a 4 GB Windows/HDD reference PC, nor performance with a
real multi-year dataset. Those remain pending owner acceptance (see operator guide §10).

## Screenshots

Real captures from the built app at 1366×768 (plus one 1024×768), synthetic data, external
destination on the attached “One Touch” volume: `docs/agent-ops/screens/pr-117/` with
`screens.json` / generated `manifest.json` (16 screens; recaptured after the main sync,
migration v6 renumber and crash-recovery rework). The conductor approves each screen at the
exact head; this PR does **not** self-approve. The capture command is the `evidence` field
of each screen. The 16 ids are listed in the PR body.

## Not verified here / open gaps (also in operator guide §10)

- Real Windows clean-install restore (portable package/installer, NTFS ACLs, file locking),
  real USB/HDD disconnect, read-only media, and a genuinely full partition.
- Hardware timing on the 4 GB/HDD reference PC and the ≤30-minute restore target.
- Power cut during the actual file-swap window (rollback folder + marker allow manual
  recovery; automatic rollback is tested for post-swap verification failure).
- Scheduler only runs while the app is open; no Windows service/Task Scheduler integration.
- Cross-schema-version restore is rejected by design (same app/schema version required).
- Passphrase recovery does not exist; `backup.key` is not included in archives.
- **Passphrase custody is the authenticity boundary**: archives are authenticated with the passphrase-derived key, not signed with a separate key; anyone who knows the passphrase can create a replacement archive that passes verification.
- **A fresh-installation staged restore has no UI cancel path** (no owner session yet): restart applies it; to abandon it, stop the app and delete `restore-pending.json` + `restore-staging/`; the “Back” button in the fresh restore view only returns to the setup form. Owner cancel exists on an existing installation.
- **Scheduled/manual backup snapshot + encryption + write run synchronously on the Node event loop** (≈70 ms for the 2.4 MB synthetic fixture; longer for large stores) — a background timer with no network wait, but not zero HTTP latency impact; a worker thread is a future optimisation.
- **Rollback copies are plaintext and retained** (newest 3 under `restore-rollback/`); `restore-staging/` is plaintext while a restore is pending — both live under the protected data directory.
- Hardware acceptance for #84/#83 remains with the owner/conductor; requirement statuses are
  not marked Done by this PR.
