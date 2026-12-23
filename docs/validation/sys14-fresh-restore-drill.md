# SYS-14 (#84) — encrypted backup → fresh-install restore acceptance drill

**Status: local synthetic macOS drill PASS. Target-hardware acceptance: PENDING_TARGET_HARDWARE. #84 stays In Progress.**
This drill supports #84 (SYS-14) and the #145 pre-import backup prerequisite. It runs the **real built server/API** on a **synthetic-only** demo store in scratch directories; it is not the representative 4 GB x64/HDD Windows PC run, and it does not close #84.

**Evidence (sanitized aggregates/hashes/timings only):**
- [`docs/validation/sys14-restore-drill-2026-12-23/drill.md`](sys14-restore-drill-2026-12-23/drill.md) — generated human-readable summary.
- [`drill.json`](sys14-restore-drill-2026-12-23/drill.json) — machine-readable evidence (all checks, negative cases, timings, table hashes; no raw row values or local paths).
- [`server-events.log`](sys14-restore-drill-2026-12-23/server-events.log) — sanitized startup/restore/rollback lines (paths, synthetic store name and IDs redacted).

**Run at clean code head `94fb828364ee9cdb92af8ea57ef19c1131e110da`** (`feat/sys14-fresh-restore-drill`; report `gitDirty:false`) on 23 Dec 2026, macOS arm64 (Apple M4, 16 GB, Node v26.8.1) — a shared development Mac, **not target hardware**. Reproduce: `npm ci && npm run build && npx tsx scripts/sys14-restore-drill.ts --out-dir docs/validation/sys14-restore-drill-2026-12-23` (runbook §11 in [`docs/operations/BACKUP-RESTORE.md`](../operations/BACKUP-RESTORE.md)).

## Scope & safety

- **Synthetic only:** `seedDemo` demo store + API-created synthetic sales, a verified prescription with an encrypted PNG attachment, an extra owner user and changed store settings. **No actual/kept-trial data** is read, copied, logged or committed. Scratch dirs/archives live under an OS temp `.data` directory and are removed after the run (default).
- **Normal entry points only:** `POST /api/backups/passphrase`, `PUT /api/backups/settings`, `POST /api/backups`, `GET /api/backups/status`, `POST /api/sales/quote`, `POST /api/sales`, `POST /api/prescriptions` + `verify`, `PUT /api/store`, `POST /api/users`, `GET /api/setup/status`, `POST /api/setup/restore/preflight|activate`, real server stop/restart (startup apply), `POST /api/restore/preflight|activate|cancel`, real logins/reads after restore. No direct DB writes were used to create business state; direct DB reads were used only for verification hashes/aggregates after stopping the server.
- **No backup/restore defect found; no product/server code changed by this slice** (evidence/script/docs only). One pre-existing, unrelated store-settings gap was encountered (see “Known gap” below).
- Evidence contains only counts, aggregates, SHA-256 hashes, error codes, timings and redacted event lines. Raw names, phone numbers, invoice numbers, patient/Rx details, passphrase, absolute paths and run IDs are omitted or redacted.

## What was run — expected vs observed

| Step | Expected | Observed |
| --- | --- | --- |
| Synthetic dataset via APIs | 2 posted invoices (cash + credit), customer ledger balance, verified Rx with attachment, extra owner, settings change | 2 posted invoices (invoice total 6,000 paise; cash 10 base units + credit 10 base units), ledger 1 / customer balance 3,000 paise, 1 Rx attachment (70 bytes), 6 users / 2 active owners, store name + phone + receipt width updated |
| Manual encrypted backup | `POST /api/backups` → verified; encrypted at rest; status last-success | **verified**; `PHARMBK1`, 1,802,155 bytes, SHA-256 `b9bf78a6…`; 0 plaintext markers; no SQLite header; last-success recorded; `LAST_BACKUP_FAILED` warning cleared after success (`DESTINATION_SAME_DEVICE` remains because scratch destination was on the same host volume — external-drive condition pending) |
| Unavailable destination | 503 `DESTINATION_UNAVAILABLE`, failed run + actionable warning, no archive | **503** `DESTINATION_UNAVAILABLE`; failed run in status; `LAST_BACKUP_FAILED` warning present; no archive |
| Wrong passphrase (fresh preflight) | 4xx `ARCHIVE_DECRYPT_FAILED`, no staging | **422** `ARCHIVE_DECRYPT_FAILED`; no pending marker/staging |
| Tampered ciphertext (fresh preflight) | 4xx auth/decrypt failure, no staging | **422** `ARCHIVE_DECRYPT_FAILED`; no pending marker |
| Truncated archive | 4xx `ARCHIVE_TRUNCATED`, no staging | **422** `ARCHIVE_TRUNCATED`; no pending marker |
| Missing archive path | 4xx `ARCHIVE_NOT_FOUND`, no staging | **400** `ARCHIVE_NOT_FOUND`; no pending marker |
| Unconfirmed activation | 400 `RESTORE_CONFIRMATION_REQUIRED`, no staging | **400** `RESTORE_CONFIRMATION_REQUIRED`; no pending marker |
| Fresh-install guided restore | Empty data dir → preflight (archive verified, checks pass, aggregates equal source) → explicit `RESTORE` → activate stages → restart applies → configured, archived logins work | Preflight checks all pass; 1 Rx attachment verified; aggregates equal source; activate `restart_required`, no safety backup (empty install), pending marker written; after restart: `needsSetup:false`, pending cleared, restore-log `applied`; owner/cashier/pharmacist/**added second owner** all log in; archived invoices/prescription/attachment readable; store name, phone, receipt width restored |
| Existing-install restore | Add later sale → preflight shows −1 sales delta → activate creates encrypted `pre-restore` safety backup of **current** data before swap (measured/decrypted **immediately after activate, before cancel/restart**, while live data still had later sale) → cancel keeps data → re-stage → restart applies → later sale replaced by archive state; safety backup retained | Preflight `freshInstallation:false`, current sales=3, delta −1; activate creates `pre-restore` archive (1,826,756 bytes, SHA matches API; manifest sales=3, current state included, decrypts with passphrase) **before swap**; cancel removes marker/staging and later sale stays readable; re-stage + restart → restore-log `applied`, later sale 404, archived sale readable, state hash = source state; safety backup retained; rollback folder exists |
| Rollback after post-swap verification failure | Tampered staged attachment (marker checksum/size kept consistent) → pre-swap checks pass → restart detects reconciliation failure → automatic rollback → server healthy with previous data | Restore-log `rolled_back`; error classified `RESTORE_RECONCILIATION_FAILED` (“restored attachment checksum mismatch … previous artifacts restored”); later sale still readable; DB state hash equals pre-attempt state; rollback artifacts and safety backup retained; server healthy |

**Negative cases: 7/7 passed.** Full **22/22** drill checks passed (`drill.json.checks`), including measured evidence-integrity checks (see below).

## Reconciliation (exact, sanitized)

Canonical SHA-256 over **every non-volatile table/row** after stopping the server; volatile exclusions: `sessions`, `audit_events`, `backups` plus `users.failed_attempts/locked_until/updated_at` (login/backup metadata, not business state). Aggregates/checks from `computeReconciliation` (`PRAGMA quick_check`, `foreign_key_check`, negative stock, invoice totals, every invoice has lines, Rx links, active owner).

| Comparison | Result |
| --- | --- |
| Source ↔ fresh restore (97 tables, 143 hashed rows; 0 aggregate mismatches, 0 hash mismatches) | **MATCH** |
| Source ↔ existing-install apply | **MATCH** |
| Pre-rollback state ↔ after rollback | **MATCH** |
| **Source re-snapshotted after the whole drill ↔ initial source** (server stopped; 0 aggregate/hash mismatches) | **MATCH** |
| Preflight aggregates ↔ source aggregates | **MATCH** |
| Restored counts ↔ preflight counts (excluding volatile `audit_events` +1 restore event and `sessions` + verification logins) | **MATCH** |

| Aggregate after fresh restore (equal to source) | Value |
| --- | ---: |
| Posted sales / invoice total (paise) | 2 / 6,000 |
| Sale lines total (paise) | 6,000 |
| Lots / received base qty | 11 / 699 |
| Stock movements / saleable base qty | 13 / 679 |
| Ledger entries / customer balance (paise) | 1 / 3,000 |
| Users / active / active owners | 6 / 6 / 2 |
| Attachments / Rx attachments / bytes | 1 / 1 / 70 |

- Rx attachment plaintext SHA-256 `c414cd0e204de974f73753c7…` read through the real pharmacist API before and after — **matches**.
- Users/roles restored: owner, cashier, pharmacist, accountant, stock clerk + added second owner; role counts `{accountant:1, cashier:1, owner:2, pharmacist:1, stock_clerk:1}`.
- Historical sales/stock/lot/ledger tables are included in the canonical hash (not merely aggregate counts); 97 tables/143 rows is the small synthetic seed+drill dataset. Existing SYS-14 integration tests cover the larger multi-table fixture (cold-chain tables/triggers, supplier returns, etc.).

## Pre-import / pre-restore backup confirmation

- **Existing-install restore:** `POST /api/restore/activate` created and verified an encrypted **`pre-restore` safety archive of the current DB/attachments before staging the swap** (manifest sales=3 including the later sale; current aggregates included; decrypts with the operator passphrase; SHA matches the activation response; retained after apply and after rollback).
- **ON-03 pre-migration backup (`#145`):** `createPreMigrationBackup` calls the same `createManualBackup` engine exercised here, refuses to attach a non-verified backup, and ON-03 approval remains blocked without a verified, fresh pre-migration backup record. This drill exercises that backup engine and restore safety path; it does not re-run the ON-03 approval wizard.
- Fresh-install restore from an empty directory correctly has **no** safety backup (there is no existing data to protect).

## Timing — Mac local observation only (NOT the ≤30-minute target measurement)

| Step | ms |
| --- | ---: |
| Source seed + startup | 494.1 |
| Encrypted manual backup (1.8 MB archive incl. scrypt + write + read-back verify) | 24.1 |
| Fresh empty startup | 214.2 |
| Fresh restore preflight | 62.3 |
| Fresh restore activate (stage) | 60.7 |
| Restart → startup apply + reconciliation | 161.0 |
| **Fresh restore path (preflight + activate + restart-apply)** | **284.0** |
| Existing-install preflight | 68.5 |
| Existing-install activate (+ encrypted safety backup of current data) | 138.0 |
| Existing-install restart → apply | 207.1 |
| **Existing-install restore path** | **413.6** |
| Rollback restart (reconciliation failure → automatic rollback) | 160.7 |
| Whole drill (including dataset creation + all negative cases) | 4,663.2 |

Tiny synthetic dataset (~1.8 MB archive), warm local SSD, shared Apple-silicon Mac. This is **not** evidence for the ≤30-minute restore target or for 4 GB/HDD memory/disk pressure; target-PC measurement remains pending.

## Evidence integrity — measured before writing (reviewer-required hardening)

The evidence record is self-checking; none of these PASS fields are hardcoded:

- **Source immutability measured:** after the final rollback and with all servers stopped, the source installation is re-snapshotted with the same canonical hash/aggregate function and compared with the initial source snapshot → **MATCH** (`reconciliation.sourceAfterDrill`; 0 aggregate/hash mismatches). `checks.sourceStateUnchangedAfterDrill` is derived from that comparison.
- **Evidence text scan (before writing):** JSON + Markdown + server log are serialized and scanned for repo/home/scratch/absolute path fragments, the synthetic passphrases, synthetic raw row values (store/phone/Rx/user names), actual-backup filename/hash markers and UUIDs. Final run: 3 strings / **53,805 bytes**, hits: path 0, secret 0, raw 0, actual 0, UUID 0 → `evidenceHygiene.scan.passed:true`. `evidenceHygiene.*`, `checks.evidenceHygieneScanClean` and `checks.noRawActualDataUsed` are computed from this measured scan (plus a path-containment check that source/fresh/destination/tampered files all live under the scratch root).
- **Scratch cleanup measured:** scratch paths are removed **before** evidence is written, then `scratchRemoved` is measured with `existsSync(scratchRoot)` (true); `checks.scratchCleanupVerified` is derived from that actual filesystem state (not from `--keep-scratch` intent). Default run: scratch removed; `--keep-scratch` is local debugging only.
- **Safety backup before-swap measured:** immediately after `POST /api/restore/activate` — before cancel/stop/restart, while the live DB still had the later sale — the safety archive is opened/decrypted and its kind/current-state contents verified (`safetyBackup.presentAndVerifiedBeforeSwap:true`, `measuredAt` recorded). `checks.existingInstallSafetyBackupCreatedBeforeSwap` requires this measured value.
- The run is executed on a clean committed code head (`gitDirty:false`); the evidence/validation-doc commit that follows contains only the generated evidence + docs.

## Known gap encountered (not a backup/restore defect; not fixed here)

`PUT /api/store` accepts `receiptPrinter` (camelCase) in its route schema, but `updateStore` writes `merged.receipt_printer` from the existing row and ignores the camelCase input — a **pre-existing store-settings API gap** already recorded with a repro in `tests/integration/seven-day-offline.test.ts` (that test asserts only supported settings and notes `receiptPrinter` is ignored). The drill therefore reconciles **name, phone and receiptWidth**, which persist and restore correctly. Backup/restore faithfully preserves whatever is stored (including existing `receipt_printer`); this slice does not widen scope to fix the store update mapping. Tracked as a separate store-settings follow-up, not a #84 blocker.

## Remaining hardware blockers — #84 stays In Progress / queued partial

- **Real Windows clean-install restore** on the representative 4 GB x64 PC with HDD: packaged/installed app, NTFS/ACL/file-locking, antivirus/indexer interference, cold-cache disk timing. This drill is macOS local scratch dirs.
- **Physical external USB drive**: unplug/replug, drive-letter change, read-only media, sleep/lock, genuinely full partition, USB-specific write durability. Scratch destination was a local folder on the same host/volume (`DESTINATION_SAME_DEVICE` warning expected).
- **≤30-minute restore target + 4 GB RAM/HDD baseline + 125% scaling + owner-witnessed timings**: not measured; no memory pressure or slow-disk run.
- **Power cut / hard reset during the actual file-swap window**: rollback after post-swap verification failure is exercised here, and interrupted-swap crash states are covered by deterministic automated tests (`backup-reliability.test.ts`), but physical power loss on hardware is not tested.
- **Scheduler only runs while the app is open**: no Windows service/Task Scheduler integration; overnight unattended scheduled backup/retention not exercised here (existing scheduler unit tests cover slot logic only).
- **UI last success/failure + screens**: existing feature UI/tests/screens (task-70, `docs/agent-ops/screens/pr-117`) remain the UI evidence; this slice makes no product UI change and captures no new screens.
- **Passphrase custody is the authenticity boundary** (no separate signing key/escrow; lost passphrase = unrecoverable); fresh-install staged restore has no owner-session cancel UI (restart applies; manual abandon = stop app + remove `restore-pending.json` + `restore-staging/`); plaintext staging/rollback copies remain under the protected data dir; cross-schema-version restore is rejected by design; multi-store is POC single-store; `backup.key` is not archived (re-enter passphrase on the new PC).
- **Owner acceptance** of target-hardware runs is required before #84 can leave In Progress; this PR does not self-approve or mark #84 Done.

## Acceptance mapping (SYS-14 #84)

| Issue acceptance / stockist criterion | Status |
| --- | --- |
| Manual encrypted consistent backup + manifest/integrity/encryption; archive verified | **Covered locally** — this drill + existing unit/integration tests |
| Fresh-install guided restore, explicit confirmation, verify before activation | **Covered locally** — this drill (real fresh data dir, restart apply) + existing tests |
| Reconcile invoices, stock lots/qty, ledger/customer balances, users/roles, Rx attachments, settings | **Covered locally** — exact DB state hash + aggregates + real logins/reads; Rx plaintext hash equal; settings name/phone/receiptWidth (see known gap) |
| Wrong passphrase, corrupt/tampered, truncated, missing archive, unavailable destination | **Covered locally** — 7 negative cases all pass; existing tests cover header tamper/non-archive/wrong token/replaced archive/disk-full |
| Existing-install restore: pre-restore safety archive + cancel + rollback | **Covered locally** — safety archive contains current data before swap; cancel keeps data; apply replaces; tampered staged attachment triggers automatic rollback; existing tests cover crash states |
| Repeat restore / no duplication | Existing tests + state-hash match after apply/rollback; re-stage after cancel works |
| Owner-only permissions / fresh-setup gating | Existing backup integration tests (403/401 checks) + fresh `needsSetup` gating exercised here; not re-run in this drill |
| Scheduled daily/hourly + retention + UI last success/failure | Existing implementation/tests/screens (task-70); scheduler-only-while-open and real scheduling pending |
| 4 GB/HDD Windows PC, external USB, NTFS/ACL, power cut, ≤30 min, owner-witnessed timings | **PENDING** — hardware blockers above; #84 In Progress |
| Dependency waiver | #84 depends on SYS-04/SYS-09/SYS-13; their merged/partial implementations are present on main and exercised indirectly here (audit trail, Windows packaging/installer runbook, crash/disk recovery hooks). No `dependsOn` edit; waiver recorded in the #84 issue comment and task-175. |

## Reproduce / evidence hygiene

```bash
npm ci && npm run build
npx tsx scripts/sys14-restore-drill.ts --out-dir docs/validation/sys14-restore-drill-2026-12-23
# local debugging only (never commit): add --keep-scratch; scratch path is printed only to stderr
```

No migration; no product/server code changes in this slice; evidence/script/docs only. The drill uses a synthetic passphrase only — never run it against real/owner data or the kept trial store. Scratch dirs/archives/tampered copies are removed by default; evidence files are sanitized aggregate-only. Prior implementation evidence: [`docs/validation/backup-restore.md`](backup-restore.md); operator guide: [`docs/operations/BACKUP-RESTORE.md`](../operations/BACKUP-RESTORE.md) §11.
