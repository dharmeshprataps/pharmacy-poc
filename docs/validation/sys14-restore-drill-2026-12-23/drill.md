# SYS-14 (#84) — encrypted backup → fresh-install restore acceptance drill (local synthetic)

Generated: 2026-12-23T13:08:49.498Z · status: **PASS_LOCAL_SYNTHETIC_DRILL** · git: `94fb828364ee9cdb92af8ea57ef19c1131e110da` (feat/sys14-fresh-restore-drill)

> **Local macOS synthetic drill: PASS. Target-hardware acceptance: PENDING_TARGET_HARDWARE.** This runs the real built server/API on synthetic demo data in scratch directories. Real Windows clean-install/NTFS/ACL/file-locking, external USB, 4 GB/HDD/125% target and owner-witnessed timings remain pending; **#84 stays In Progress**.

Synthetic-only: **yes** · actual/kept-trial data used: **no** · raw row values in evidence: **no** · absolute local paths: **no** · passphrase in evidence: **no** · scratch removed: **true** · measured evidence scan: **PASS** (53805 bytes; path=0, secret=0, raw=0, actual=0, uuid=0)

## Environment

- darwin arm64, Node v26.8.1, Apple M4, 16384 MB RAM — shared macOS development host — NOT the 4 GB Windows target PC
- Built server `dist/server.mjs`; real HTTP/CSRF/cookie auth; real SQLite WAL + durable sales; normal fresh-install `/api/setup/restore/*` and owner `/api/restore/*` routes.

## What was exercised

1. **Synthetic dataset through normal APIs:** 2 posted invoices (1 cash pack = 10 base units, 1 credit pack = 10 base units → customer ledger balance), 1 verified prescription with encrypted PNG attachment, extra owner user, changed store name, phone and receipt-width settings.
2. **Encrypted manual backup** via `POST /api/backups` after configuring a synthetic passphrase and scratch destination; verified archive is `PHARMBK1`, contains no plaintext store/user/Rx/SKU markers or SQLite header; SHA-256 matches; last-success status verified.
3. **Fresh install guided restore:** empty data dir → real `/api/setup/restore/preflight` → explicit `RESTORE` confirmation → `/api/setup/restore/activate` → stop/restart server → startup applies before opening DB → login/API reads + full DB state reconciliation.
4. **Existing-install restore:** add later sale → owner preflight shows delta −1 → activate creates **encrypted `pre-restore` safety backup of current data (including later sale)** → cancel keeps data → re-stage → restart applies → later sale replaced by archive state; safety backup remains.
5. **Rollback:** add another later sale → stage restore → tamper staged attachment (marker sha256/size updated so pre-swap passes) → restart → post-swap reconciliation fails, automatic rollback, server healthy with previous data; restore-log `rolled_back`; safety backup retained.

## Reconciliation (sanitized aggregates & hashes)

| Evidence | Result |
| --- | --- |
| Source ↔ fresh restore canonical DB state (all non-volatile tables/rows) | **MATCH** · 97 tables · 143 rows · aggregate mismatches 0 · hash mismatches 0 |
| Source ↔ existing-install apply | **MATCH** |
| Pre-rollback state ↔ after rollback | **MATCH** |
| Source re-snapshotted after whole drill ↔ initial source | **MATCH** (aggregate mismatches 0, hash mismatches 0) |
| Preflight aggregates ↔ source aggregates | **MATCH** |
| Restored counts ↔ preflight counts (core; audit_events/sessions excluded as volatile) | **MATCH** · audit delta 10 · sessions delta 8 |

Key aggregates after fresh restore (equal to source):

| Aggregate | Value |
| --- | ---: |
| Posted sales / invoices | 2 (posted 2) |
| Invoice total (paise) | 6000 |
| Sale lines total (paise) | 6000 |
| Lots / received base qty | 11 / 699 |
| Stock movements / saleable base qty | 13 / 679 |
| Ledger entries / customer balance (paise) | 1 / 3000 |
| Users / active / active owners | 6 / 6 / 2 |
| Attachments / Rx attachments / bytes | 1 / 1 / 70 |

- **Rx attachment plaintext SHA-256 preserved:** `c414cd0e204de974f73753c7…` (read through real pharmacist API before and after; matches).
- **Archived logins:** owner, cashier, pharmacist and the added second owner all signed in on the restored install; role counts: {"accountant":1,"cashier":1,"owner":2,"pharmacist":1,"stock_clerk":1}; store name, phone and receipt-width settings restored.
- **Volatile exclusions (documented):** tables audit_events, backups, sessions; users columns failed_attempts, locked_until, updated_at — login/backup metadata, not business state.

## Negative cases & safety controls

| Case | Status / error code | Passed |
| --- | --- | --- |
| backup_destination_unavailable | 503 / DESTINATION_UNAVAILABLE | PASS |
| fresh_restore_wrong_passphrase | 422 / ARCHIVE_DECRYPT_FAILED | PASS |
| fresh_restore_tampered_ciphertext | 422 / ARCHIVE_DECRYPT_FAILED | PASS |
| fresh_restore_truncated_archive | 422 / ARCHIVE_TRUNCATED | PASS |
| fresh_restore_missing_archive | 400 / ARCHIVE_NOT_FOUND | PASS |
| fresh_restore_unconfirmed_activation | 400 / RESTORE_CONFIRMATION_REQUIRED | PASS |
| existing_install_tampered_staged_attachment_rollback | — / RESTORE_RECONCILIATION_FAILED | PASS |

- **Pre-restore safety backup (before swap, existing install):** kind `pre-restore`, SHA-256 `70080311f1bd73f1…`, 1826756 bytes; decrypts with passphrase; manifest includes current data (sales=3, currentStateIncluded=true); archive SHA matches activation response; retained after apply.
- **Rollback:** restore-log `rolled_back` / RESTORE_RECONCILIATION_FAILED (sanitized: “Restored data failed reconciliation: restored attachment checksum mismatch: <id>; previous artifacts restored”); previous data active (later sale readable), state hash equals pre-attempt state; rollback artifacts present; safety backup retained.

## Timing (Mac local observation only — NOT the ≤30-minute target measurement)

| Step | ms |
| --- | ---: |
| sourceStartupMs | 494.1 |
| manualBackupMs | 24.12 |
| freshColdStartupMs | 214.2 |
| freshRestorePreflightMs | 62.27 |
| freshRestoreActivateMs | 60.68 |
| freshRestoreRestartApplyMs | 161 |
| existingRestoreStartupMs | 159.7 |
| existingPreflightStartupMs | 161.6 |
| existingRestorePreflightMs | 68.51 |
| existingRestoreActivateMs | 137.98 |
| existingRestoreRestartApplyMs | 207.1 |
| rollbackRestartMs | 160.7 |
| totalDrillMs | 4663.2 |
| freshRestorePathMs | 284 |
| existingRestorePathMs | 413.6 |

Tiny synthetic dataset on a warm local SSD; shared Mac. The ≤30-minute restore target on the 4 GB/HDD Windows baseline remains pending.

## Checks

- PASS — `encryptedBackupVerified`
- PASS — `archiveEncryptedAtRest`
- PASS — `freshPreflightVerifiedArchive`
- PASS — `freshRestoreAppliedOnRestart`
- PASS — `freshRestoreCoreStateEqualsSource`
- PASS — `freshRestoreAggregatesEqualSource`
- PASS — `freshRestoreApiLoginAndReads`
- PASS — `rxAttachmentPlaintextPreserved`
- PASS — `extraOwnerAndRolesPreserved`
- PASS — `storeSettingsPreserved`
- PASS — `invalidInputsRejectedWithoutStaging`
- PASS — `unconfirmedActivationRejected`
- PASS — `unavailableDestinationFailedSafely`
- PASS — `existingInstallSafetyBackupCreatedBeforeSwap`
- PASS — `existingInstallCancelKeptData`
- PASS — `existingInstallApplyReturnedToArchiveState`
- PASS — `existingInstallLaterSaleReplaced`
- PASS — `rollbackRestoredPreviousData`
- PASS — `sourceStateUnchangedAfterDrill`
- PASS — `evidenceHygieneScanClean`
- PASS — `noRawActualDataUsed`
- PASS — `scratchCleanupVerified`

## Remaining hardware blockers (#84 stays In Progress)

- Real Windows clean-install restore on the representative 4 GB x64 PC with HDD: portable/installed app, NTFS/ACL/file-locking behaviour and warm/cold disk timing not exercised here.
- External USB drive: physical disconnect/reconnect, read-only media, drive-letter change, sleep/lock and genuinely full partition not exercised here (destination was a local scratch folder on the same host).
- ≤30-minute restore target and memory/CPU pressure on the 4 GB/HDD baseline: not measured; Mac timings are tiny-fixture, warm-SSD observations only.
- Power cut / hard reset during the actual file-swap window: rollback-after-post-swap-failure is exercised here, and interrupted-swap states are covered by existing automated tests, but physical power loss is not tested on hardware.
- Scheduler only runs while the app is open; no Windows Task Scheduler/Windows service integration or overnight unattended test here.
- Real 125% Windows scaling, physical printer/scanner and owner-witnessed timings remain separate pilot gates.
- Passphrase custody is the authenticity boundary (no separate signing key/escrow); lost passphrase cannot be recovered. Fresh-install staged restore has no owner-session cancel UI (restart applies; manual abandon = stop app and remove restore-pending.json + restore-staging/); plaintext restore-staging/rollback copies remain under the protected data dir; cross-schema-version restore is rejected by design.

## Evidence & reproduce

```bash
npm ci && npm run build
npx tsx scripts/sys14-restore-drill.ts --out-dir docs/validation/sys14-restore-drill-2026-12-23
```

Sanitized evidence: `drill.json` (machine-readable), this file, `server-events.log` (paths redacted). Raw scratch data dirs/archives are removed after the run.

