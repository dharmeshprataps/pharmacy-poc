# SYS-14 backup + guided restore — verification evidence (task-70)

Status: implemented on branch `feat/backup-restore`; **#84 (SYS-14) and #83 (SYS-13) stay
In Progress** until real Windows / external-disk / disk-full acceptance runs are accepted
by the owner. This file records exactly what was run locally and what was not.

Operator guide: [docs/operations/BACKUP-RESTORE.md](../operations/BACKUP-RESTORE.md).

## Environment

- macOS (Darwin, arm64), Node v26.8.1, built-in `node:sqlite`, local filesystem.
- Synthetic demo seed (`seedDemo`) + synthetic prescription attachments only; no real
  pharmacy or patient data.
- No network access is needed by the feature or the tests.

## Commands and results (recorded at this PR's head)

| Check | Command | Result |
| --- | --- | --- |
| Typecheck | `npm run typecheck` | clean (exit 0) |
| Unit + integration | `npm test` | **32 files / 262 tests passed** (28 files / 241 before this PR; +4 files / +21 tests) |
| Backup/restore suites only | `npx vitest run tests/unit/backup-archive.test.ts tests/integration/backup.test.ts tests/integration/backup-reliability.test.ts tests/integration/backup-scheduler.test.ts` | **21 tests passed** |
| Build | `npm run build` | Vite client + `dist/server.mjs` built |
| Playwright (full) | `PHARMACY_E2E_PORT=4333 npx playwright test` | **67 passed** (65 before this PR; +2 in `tests/e2e/ui-backup.spec.ts`) |
| Playwright (backup) | `PHARMACY_E2E_PORT=4331 npx playwright test tests/e2e/ui-backup.spec.ts` | **2 passed** |
| Screenshot capture | `node scripts/capture-ui-backup.mjs …` + `node scripts/agent-screens.mjs manifest --pr <N>` | 16 real captures, manifest in `docs/agent-ops/screens/pr-117`; conductor approval pending |

Environment note: one `npm test` run while several agents were running Playwright/other suites
in parallel showed 4 unrelated failures in existing ledger/purchasing specs (`Parse Error` /
`401` from contention); an immediate clean rerun passed 32/32 files and 262/262 tests, and
the later full E2E + test runs were green. No backup/restore test failed in any full run.
The new tests are deterministic (injected clock and free-space probe where relevant).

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
`screens.json` / generated `manifest.json`. The conductor approves each screen; this PR
does **not** self-approve. The capture command is the `evidence` field of each screen.

## Not verified here / open gaps (also in operator guide §10)

- Real Windows clean-install restore (portable package/installer, NTFS ACLs, file locking),
  real USB/HDD disconnect, read-only media, and a genuinely full partition.
- Hardware timing on the 4 GB/HDD reference PC and the ≤30-minute restore target.
- Power cut during the actual file-swap window (rollback folder + marker allow manual
  recovery; automatic rollback is tested for post-swap verification failure).
- Scheduler only runs while the app is open; no Windows service/Task Scheduler integration.
- Cross-schema-version restore is rejected by design (same app/schema version required).
- Passphrase recovery does not exist; `backup.key` is not included in archives.
- Archive is authenticated with the passphrase, not signed with a separate key.
- Hardware acceptance for #84/#83 remains with the owner/conductor; requirement statuses are
  not marked Done by this PR.
