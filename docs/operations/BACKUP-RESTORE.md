# Encrypted backup and guided restore (SYS-14)

Status: **implemented and locally verified** on macOS (Node 26.8.1) — real Windows hardware,
external-drive failure and disk-full acceptance evidence is still pending, so SYS-14 (#84)
and the related SYS-13 (#83) remain **In Progress** until the owner accepts those runs.

This is the operator guide and the technical contract for the local backup/restore feature:

- **SYS-14** — encrypted consistent backups to a selectable external location, retention,
  last-success/failure status and warning, guided restore of a verified archive.
- **SYS-13 hooks** — pre-restore/pre-backup disk-space checks, startup diagnostics for a
  pending/failed restore, and fail-safe startup (no silent reset of a corrupt database).

Everything works with no internet connection. Backups are local files; the only optional
"cloud" is a folder the owner chooses on a synced drive.

---

## 1. What a backup contains

A backup is **one `.phb` file** written to the chosen destination folder:

```
backup-pharmacy-<kind>-<YYYYMMDD-HHmmss>-<random>.phb
```

`<kind>` is `manual`, `scheduled-daily`, `scheduled-hourly` or `pre-restore` (safety copy).
`<YYYYMMDD-HHmmss>` is UTC.

Inside the encrypted payload:

| Entry | Contents |
| --- | --- |
| `database.sqlite` | A transactionally consistent SQLite snapshot made with `VACUUM INTO` (never a raw copy of a live WAL database). Includes stores, users/roles, products, lots, the stock ledger, purchases, invoices/returns, tenders, ledger/payments, prescriptions/H1 register, audit events, sessions, `backup_settings`/`backups`, etc. |
| `attachment.key` | The installation's attachment encryption key file (base64, same format the attachment reader expects). It travels **inside** the passphrase-encrypted archive so restored Rx attachments stay readable. |
| `attachments/<storeId>/<id>.bin` | Every encrypted attachment file referenced by the snapshot, byte-for-byte. Each is first decrypted with `attachment.key` and checked against the SHA-256/size in the `attachments` row before the backup is written; a corrupt attachment aborts the backup instead of silently carrying damage. |
| `config.json` | App/schema version, kind, timestamp, platform, store identity, included/excluded notes. |
| `README.txt` | Short recovery instructions stored in the archive itself. |
| manifest | Encrypted with the payload: format version, schema version, store identity **read from the snapshot database itself** (not from the live DB), **counts of every table**, stock/invoice/ledger/user/attachment aggregates, per-entry SHA-256 + size, attachment references with ciphertext and plaintext hashes. |

After writing, the archive is **read back and decrypted again**; a checksum or manifest
mismatch discards the new file and records a failed run.

Deliberately **not** included: `backup.key` (the local derived scheduled-backup key — set the
passphrase again on the new PC), log/temp files, the destination folder itself. Ordinary
sessions are part of the database snapshot but are not usable without the matching cookie.

## 2. Encryption and passphrases

- Envelope encryption: a random 32-byte data key (DEK) per archive encrypts the payload with
  **AES-256-GCM**; the DEK is wrapped with a key-encryption key (KEK) derived from the
  operator passphrase with **scrypt** (`N=32768, r=8, p=1`, 16-byte random salt).
- KDF parameters read from an archive header are clamped (`N` 16384–65536, `r` 1–8, `p` 1–4)
  before scrypt is called, so a tampered header cannot force a huge allocation; a scrypt
  failure is mapped to a normal archive error, never a raw runtime error.
- The header (plaintext) holds only the KDF salt/parameters, the wrapped DEK and the payload
  nonce/length. Header fields, the wrapped key and the ciphertext are authenticated; the
  payload AAD binds format version, creation timestamp and kind.
- **The passphrase is never stored** — not in the archive, not in the database, not in a
  settings row, not in logs. It is sent only in the request and used in memory.
- For **unattended scheduled backups**, setting the passphrase stores only a
  scrypt-derived key in `dataDir/backup.key` (JSON, mode `0600`; Windows ACLs are not
  enforced by `chmod` — see gaps). The archive header records the same salt, so the
  **original passphrase alone opens any archive on a fresh PC**. Changing the passphrase
  updates the local derived key; older archives still need the passphrase that created them.
- Restore always derives the key from the passphrase you type, never from the local
  `backup.key`, which is why a fresh installation can restore a backup from another PC.
- There is no passphrase escrow or recovery. **If the passphrase is lost, the archive
  cannot be restored.** Keep it somewhere safe and separate from the backup drive.

Archive rejection behaviour (all before any data is touched):

| Situation | Error code |
| --- | --- |
| Not a `.phb` file / wrong magic | `NOT_A_BACKUP_ARCHIVE` |
| Wrong passphrase, damaged/tampered ciphertext, tampered header or key slot | `ARCHIVE_DECRYPT_FAILED` (message says "passphrase is incorrect, or the archive is damaged") |
| File cut short / copied partially | `ARCHIVE_TRUNCATED` |
| Unknown archive or manifest format version | `ARCHIVE_UNSUPPORTED_VERSION` |
| Manifest entry bytes do not match the declared checksum | `ENTRY_CHECKSUM_MISMATCH` |
| Snapshot counts/totals differ from the manifest, or attachment metadata mismatches | `MANIFEST_INCONSISTENT` |
| Database snapshot fails integrity/reconciliation checks | `ARCHIVE_DATABASE_CORRUPT` / `ARCHIVE_RECONCILIATION_FAILED` |
| Backup made with a different database schema version | `SCHEMA_VERSION_UNSUPPORTED` |
| Attachment cannot be decrypted/verified | `ATTACHMENT_INTEGRITY_FAILED` / `ATTACHMENT_KEY_MISSING` / `ATTACHMENT_KEY_INVALID` |

The archive is authenticated, not *signed for a second party*: anyone who knows the
passphrase can create an archive that passes verification (it restores the store/user/
settings it contains). Treat passphrase custody as the trust boundary.

## 3. What is verified before activation

Preflight (`POST /api/restore/preflight`, or `/api/setup/restore/preflight` on a fresh
installation) decrypts the archive into a temporary directory, never into the live data
directory, and reports a summary:

- archive SHA-256, creation time, kind, format/schema version, app version;
- store identity and **counts of every table** plus aggregates: saleable base units, lots,
  posted/voided invoices, invoice total, sale-line total, sale-returns count, ledger entries,
  customer and supplier balances, users/active users/owners, attachments/Rx attachments;
- reconciliation checks: SQLite `quick_check`, `PRAGMA foreign_key_check`, no negative
  lot/state stock balance, invoice total = line totals + round-off, every invoice has lines,
  every `prescriptions.attachment_id` resolves, at least one active owner;
- every attachment: entry SHA-256, decryption with the archived attachment key, plaintext
  size and plaintext SHA-256 from the snapshot row (Rx attachments included);
- **disk-space precheck** for the data drive: required = database + attachments + key +
  2 MB margin; `space.sufficient` is shown in the UI and activation is refused when it
  is false;
- a count delta against the current installation (when one exists).

The result is a single-use token valid for 30 minutes, bound to the archive path + SHA-256
and to whether it was a fresh-install or existing-install preflight.

## 4. Guided restore — safety model

Restore is **two-phase** because Windows locks the open database file, and because the
owner should see exactly what will happen before anything is replaced.

1. **Verify** (`preflight`): as above. No writes to the live database; a request file with
   a hashed token is written under `dataDir/restore-requests/` (valid 30 min).
2. **Activate** (`activate`, body includes `confirmation: "RESTORE"`):
   - re-validates the confirmation phrase, token, expiry, path, archive SHA-256 and
     **re-runs the full verification** from scratch (an archive changed after preflight
     is rejected with `ARCHIVE_CHANGED`);
   - on an existing installation, first creates an encrypted **pre-restore safety backup**
     (`kind=pre-restore`) into `dataDir/safety-backups/` (keeps the last 5). If that backup
     cannot be written, activation fails and nothing is staged;
   - stages the restored database, `attachment.key` and attachments under
     `dataDir/restore-staging/<restoreId>/` and writes `dataDir/restore-pending.json`
     atomically;
   - records an audit event and returns `restart_required` with the safety-backup path and
     restart guidance. **The running database is not modified.**
3. **Apply on next start** (before the database is opened):
   - verifies every staged file against the marker, verifies the staged database
     (`quick_check`, schema, counts, aggregates, reconciliation) before touching live data;
   - moves the live database (+ `-wal`/`-shm`), `attachment.key` and `attachments/` into
     `dataDir/restore-rollback/<restoreId>/` (same-volume renames), then moves the staged
     files into place;
   - opens the applied database, re-runs reconciliation, compares counts/aggregates to the
     manifest and decrypts/verifies every restored attachment;
   - on success: removes the marker, writes a `backup.restore.applied` audit event inside the
     restored database, appends to `dataDir/restore-log.json` and keeps the rollback folder;
   - on any post-swap failure: **rolls back** to the previous database/attachments and
     records `rolled_back` in `restore-log.json`; the app then starts with the previous data.
     If the rollback itself fails, startup stops (exit 3) with a message naming the
     pre-restore safety backup and rollback folder — it never runs on half-applied data.
   - a restore that fails **before** the swap (staged checksum/reconciliation) leaves the
     live database untouched and records `failed`.

On an **existing installation**, restore can be cancelled before restart from Settings →
Backup & restore (`POST /api/restore/cancel`): the marker and staging folder are removed,
the existing data is unchanged, and the safety backup remains on disk.

A **fresh installation** has no owner session, so its staged restore has no UI cancel path:
it is applied by the next start. To abandon it, stop the app and delete `restore-pending.json`
and `restore-staging/` from the data directory before starting again. The fresh-install
restart guidance says this, and the “Back” button there only returns to the setup form — it
does not cancel the staged restore.

While a restore is pending for the next restart: the scheduler refuses to take new
backups, new restore preflights are rejected with `409 RESTORE_PENDING` (verify the archive
again only after a restart or a cancel), and a fresh installation cannot create a workspace
(`POST /api/setup` → `409 RESTORE_PENDING`) so a newly created store can never be silently
replaced by the staged backup. **Restart promptly after staging:** data entered after
activation is not part of the pre-restore safety backup (which was taken at activation) and
will be replaced when the restore is applied. Do not move or rename the data directory
between activation and restart — the pending marker stores the database file path.

After a restore, sign in with the accounts that were in the backup. On a new PC, set the
backup passphrase again before enabling scheduled backups.

### Crash / interruption safety

- Pending restore marker writes are atomic (temp file + rename). The marker records which
  live artifacts existed before the swap (`priorLiveArtifacts`: database, `-wal`/`-shm`,
  `attachment.key`, `attachments`), so recovery is driven by what existed before the swap —
  never by guessing from the current file tree.
- **Interrupted-swap recovery.** On every start with a marker, if
  `restore-rollback/<restoreId>/` already contains any of those artifacts, a previous swap
  (or rollback) was interrupted. The app restores the previous artifacts from the rollback
  folder (only those present), removes live counterparts that did not exist before the
  swap, verifies the restored old database with `PRAGMA quick_check`, removes the decrypted
  staging folder, clears the marker, appends `rolled_back` to `restore-log.json` and
  continues with the previous data. It never deletes or re-applies over a non-empty
  rollback folder.
- If that recovery itself fails (I/O error), startup **stops** (thrown error → `index.ts`
  exits 3) with the marker and rollback folder kept; the next start retries from disk. A
  failed rollback after a move/verification failure is handled the same way: the app never
  opens a half-applied installation.
- Deterministic simulated-crash tests cover: partial stash (DB files moved, key/attachments
  still live); all live artifacts stashed and the live DB missing; staged DB moved in but
  the rest of the stage incomplete; full swap with the stage removed but the marker still
  present; crash mid-rollback; recovery failure; post-swap verification failure; stash
  failure with a successful put-back (`failed`, no swap); stash failure with a failed
  put-back (startup stops, next start recovers).
- **Plaintext staging / rollback retention.** `restore-staging/<id>/` is a decrypted copy
  and is removed on applied, failed-before-swap, rolled-back and interrupted-recovery paths.
  `restore-rollback/<id>/` holds the previous database (plaintext), attachment key and
  attachment files for manual recovery; it is kept after a successful restore or rollback
  and the app prunes it to the **3 newest** rollback folders (`pruneRollbackDirs`). Both
  live inside the protected data directory — protect that folder accordingly.
- A failure before any live artifact is moved clears the marker, cleans the staging and
  leaves the live data untouched (`failed`). A stash failure is reported as `failed` only
  when every moved artifact was put back; otherwise startup stops.
- Ordinary backup does not modify the live database (`VACUUM INTO` is a read snapshot).

## 5. Schedule, retention, status and warnings

Owner-configurable per store in Settings → Backup & restore (also `PUT
/api/backups/settings`):

| Setting | Meaning |
| --- | --- |
| `destinationDir` | Absolute path to a folder on a separate external drive/share. Created if missing. Required for any backup. |
| `dailyEnabled`, `dailyTime` (`HH:MM`, server local time) | One daily snapshot. If the app is started after the configured time and no daily run happened today, it runs on the next scheduler tick. |
| `hourlyEnabled` | Optional hourly snapshot while the app is open. A daily run in an hour counts as that hour's snapshot. |
| `retainCount` | Keep the newest N dated archives (`1..365`, default 14). Only files named `backup-pharmacy-*.phb` are eligible; unrelated files are never deleted. Safety backups keep their own last 5. |

Scheduler semantics (`createBackupScheduler`, `tick(now)`):

- Pure decision from settings + local wall clock + the `backups` run history; one tick runs
  at most one slot per store. A **failed attempt covers its slot** (no per-minute retry
  storm); the next daily/hourly slot is tried normally. Failures show as warnings.
- The scheduler is an unref'd background timer (60 s); a failure only logs and records a
  failed run and never stops the server. **The snapshot, attachment verification,
  encryption and write run synchronously on the Node event loop**, so a backup briefly
  pauses HTTP request handling (measured ≈70 ms for the 2.4 MB synthetic fixture; a large
  real database/attachment set pauses longer). There is no network wait, and the timer
  does not block the UI by itself, but do not assume zero latency impact during a large
  scheduled run.
- While a restore is pending for the next restart, the scheduler refuses to back up the old
  database.
- It will not write an archive without a configured passphrase/key. Enabling a schedule
  without a passphrase or destination is rejected at settings-save time.

Status: `GET /api/backups/status` (owner only) returns settings, passphrase state,
destination availability/free space/same-device flag, last success, last failure, recent
runs, next scheduled times, restore log, pending restore, and warnings.

| Warning code | Severity | Meaning / action |
| --- | --- | --- |
| `LAST_BACKUP_FAILED` | error | Newest run failed. Message includes the cause; `action` is the recovery hint (connect drive, free space, …). Clears when a newer run succeeds (last failure stays visible for audit). |
| `NO_BACKUP_YET` | warning | No verified backup exists. Create one and copy it off the PC. |
| `DESTINATION_UNAVAILABLE` | warning | Configured destination folder is not reachable now. |
| `DESTINATION_NOT_CONFIGURED` | error | Schedule enabled but no folder chosen. |
| `BACKUP_PASSPHRASE_NOT_SET` | error | Schedule enabled (or key file removed) but no derived key exists. |
| `BACKUP_KEY_INVALID` | error | Local `backup.key` is unreadable; set the passphrase again. |
| `DESTINATION_SAME_DEVICE` | warning | Destination is on the same volume as the data directory. Protects against accidents, not disk failure — choose an external drive. |
| `DAILY_BACKUP_STALE` | warning | Last success older than 26 h with daily enabled. |
| `HOURLY_BACKUP_STALE` | warning | Last success older than 2 h with hourly enabled. |
| `RESTORE_PENDING` | warning | A staged restore waits for a restart; restart or cancel. |

Other failure codes recorded on failed runs (`error_code`): `DESTINATION_UNAVAILABLE`,
`DESTINATION_NOT_WRITEABLE` (reserved), `DISK_SPACE_INSUFFICIENT`, `SNAPSHOT_FAILED`,
`SNAPSHOT_CORRUPT`, `ATTACHMENT_FILE_MISSING`, `ATTACHMENT_KEY_MISSING`,
`ATTACHMENT_INTEGRITY_FAILED`, `BACKUP_WRITE_FAILED`, `VERIFY_FAILED`, `BACKUP_FAILED`.
A manual backup failure returns HTTP 503 with the same code plus `details.hint` and
`details.runId`; the failed run is already recorded. Operator input errors (wrong
passphrase for a manual backup, weak passphrase, bad settings) return 4xx and are not
recorded as failed backups.

Disk precheck: before a backup, the destination must have at least
`db size + WAL + attachment bytes + 4 MB` free and the data drive at least
`db size + WAL + 2 MB`; both are checked with `statfsSync`. If free space cannot be
determined, the backup proceeds and adds a warning. The restore precheck covers the data
drive as described above. This is a best-effort precheck, not a reservation; the UI never
reports a false success — write/verification errors are recorded.

## 6. Operator runbooks

### A. Set up backups (owner, existing installation)

1. Sign in as the owner → **Settings → Backup & restore**.
2. Under **Backup passphrase**, enter and confirm a passphrase (≥ 10 characters). Record it
   somewhere safe and separate from the drive. The app stores only a derived key.
3. Under **Destination & schedule**, enter the full path to a folder on a separate external
   drive (e.g. `E:\PharmacyBackups` or `/Volumes/BackupDrive/PharmacyBackups`), choose how
   many dated backups to keep, optionally enable **Daily at** (e.g. 21:00) and **Hourly**,
   and save. A warning appears if the folder is on the same volume as the data directory.
4. Choose **Back up now**. A verified run appears in the history and "Last successful
   backup". Disconnect the drive once to see the actionable failure warning; reconnect and
   retry.

### B. Restore on a fresh Windows PC

1. Install/run the same app version on the clean PC (do **not** finish setup).
2. On the first-run Setup screen choose **Restore from a backup instead**.
3. Enter the full path of the `.phb` file on the connected backup drive and the backup
   passphrase. Choose **Verify backup**.
4. Review the summary (store, stock, invoices, balances, users, attachments, checks, disk
   space). Nothing has been activated.
5. Type `RESTORE` and choose **Stage restore and restart**.
6. Close the browser window and start the app again. Before opening the database it applies
   the verified restore, reconciles it against the manifest and rolls back automatically if
   anything fails.
7. Sign in with the accounts from the backup. Check: store identity, invoices, stock, ledger/
   reports, staff accounts and a prescription attachment.
8. Set the backup passphrase again in Settings → Backup & restore and configure a
   destination on the new PC.

The fresh-installation endpoints are only available while the installation has no store/
users; once configured, they return `409 ALREADY_SETUP` and the owner session path must be
used.

### C. Restore on an existing installation

1. Owner → Settings → Backup & restore → **Restore from a verified backup**.
2. Archive path + passphrase → **Verify backup** → review summary and count delta → type
   `RESTORE` → **Stage restore and restart**.
3. A **safety backup** of the current data is created first (`dataDir/safety-backups/`,
   encrypted with the passphrase you typed) and its path is shown. Nothing is replaced yet.
4. Restart. The restore is applied and reconciled; if it fails, the previous database is
   reinstated.
5. If you change your mind before restarting, choose **Cancel staged restore**. (This
   cancel applies to an existing installation. A fresh installation has no owner session:
   its staged restore is applied by the next start; to abandon it, stop the app and delete
   `restore-pending.json` and `restore-staging/` before starting again — the “Back” button
   in the setup restore view does not cancel it.)

### D. If a restore fails

- Read `restore-log.json` in the data directory: it records `applied`, `failed`,
  `rolled_back` and `cancelled` attempts with archive SHA-256, store, counts, rollback path
  and the error.
- On `rolled_back`/`failed` early: the previous data is active; fix the cause (wrong file,
  disk space, damaged drive) and retry.
- `restore-rollback/<restoreId>/` holds the pre-restore copy of the old database, key and
  attachments (kept after a successful restore too).
- `safety-backups/` holds encrypted `pre-restore` archives which can be restored with the
  passphrase you used for the restore. If the app cannot start after a restore, recover
  from the safety backup or copy the rollback files back with the app stopped.
- Never delete or "reset" the data directory on an integrity error: startup refuses to run
  on a corrupt database and says so; restore a backup or use the safety copy.

### E. Manual file-level recovery (last resort)

With the app stopped, the pre-restore copy in `dataDir/restore-rollback/<restoreId>/`
contains the old `pharmacy.db`, `attachment.key` and `attachments/`. Copy them back to
`dataDir/` (remove `pharmacy.db-wal` / `-shm`), remove `restore-pending.json` if present, then
start the app. Prefer the guided restore paths above.

## 7. API / CLI reference (owner session unless noted)

All authenticated mutations need the session cookie and `X-CSRF-Token` from login. The
passphrase is sent only in the request body; avoid putting it in shell history on a shared
PC (use a prompt/read or the UI).

```bash
BASE=http://127.0.0.1:4310
# 1. Sign in (synthetic demo credentials shown; never use them for real data)
curl -s -c /tmp/pharmacy-cookies.txt -H 'Content-Type: application/json' \
  -d '{"username":"owner","password":"Owner#2026"}' "$BASE/api/auth/login" > /tmp/pharmacy-login.json
CSRF=$(node -e "console.log(require('/tmp/pharmacy-login.json').csrfToken)")
AUTH=(-b /tmp/pharmacy-cookies.txt -H "X-CSRF-Token: $CSRF" -H 'Content-Type: application/json')

# 2. Set the backup passphrase (derived key only; passphrase not stored)
curl -s "${AUTH[@]}" -d '{"passphrase":"your-long-passphrase"}' "$BASE/api/backups/passphrase"
# 3. Destination + optional schedule
curl -s "${AUTH[@]}" -X PUT -d '{"destinationDir":"/Volumes/BackupDrive/PharmacyBackups","retainCount":14,"dailyEnabled":true,"dailyTime":"21:00","hourlyEnabled":false}' "$BASE/api/backups/settings"
# 4. Manual backup
curl -s "${AUTH[@]}" -X POST -d '{}' "$BASE/api/backups"
# 5. Status / history / cancel a staged restore
curl -s "${AUTH[@]}" "$BASE/api/backups/status"
curl -s "${AUTH[@]}" "$BASE/api/backups?limit=20"
curl -s "${AUTH[@]}" -X POST -d '{}' "$BASE/api/restore/cancel"

# 6. Existing installation restore (owner)
curl -s "${AUTH[@]}" -d '{"archivePath":"/Volumes/BackupDrive/PharmacyBackups/backup-pharmacy-manual-....phb","passphrase":"your-long-passphrase"}' "$BASE/api/restore/preflight"
# → copy token from the response, then:
curl -s "${AUTH[@]}" -d '{"archivePath":"…same path…","passphrase":"…","preflightToken":"…","confirmation":"RESTORE"}' "$BASE/api/restore/activate"
# Restart the app to apply.

# 7. Fresh installation (no session, only while setup is incomplete)
curl -s -d '{"archivePath":"/path/backup.phb","passphrase":"…"}' "$BASE/api/setup/restore/preflight"
curl -s -d '{"archivePath":"/path/backup.phb","passphrase":"…","preflightToken":"…","confirmation":"RESTORE"}' "$BASE/api/setup/restore/activate"
```

Permission: `backup.manage` (owner role only). Other roles get 403 on every
`/api/backups*`, `/api/restore/*` route; anonymous calls get 401. The fresh-installation
`/api/setup/restore/*` routes are gated on `setupStatus().needsSetup` and the archive
passphrase + confirmation; they are not available on a configured installation.

`status` also includes `restoreLog` (last 5 entries from `restore-log.json`); a manual
backup response is a run summary (`id`, `kind`, `status`, `filename`, `archivePath`,
`archiveSha256`, `sizeBytes`, `startedAt`, `finishedAt`, `verifiedAt`, `counts`, `warnings`,
`retention`). Codes are stable for UI/tests: `RESTORE_CONFIRMATION_REQUIRED`,
`RESTORE_PREFLIGHT_REQUIRED`, `RESTORE_PREFLIGHT_EXPIRED`, `RESTORE_PREFLIGHT_MISMATCH`,
`ARCHIVE_CHANGED`, `DISK_SPACE_INSUFFICIENT`, `ALREADY_SETUP`, `BACKUP_DESTINATION_REQUIRED`,
`BACKUP_DESTINATION_INVALID`, `BACKUP_PASSPHRASE_NOT_SET`, `BACKUP_PASSPHRASE_MISMATCH`,
`BACKUP_PASSPHRASE_WEAK`, `BACKUP_RETENTION_INVALID`, `BACKUP_TIME_INVALID`.

## 8. Files in the data directory

| Path | Purpose |
| --- | --- |
| `backup.key` | Derived scheduled-backup key + KDF params + created time (mode 0600). Never contains the passphrase. Delete it to disable unattended backups; set the passphrase again to recreate. |
| `safety-backups/` | Encrypted `pre-restore` archives (last 5 kept). |
| `restore-staging/<restoreId>/` | Staged restore files pending a restart. |
| `restore-pending.json` | Pending-restore marker (atomic). Applied on next start; blocks the scheduler. |
| `restore-requests/` | Short-lived preflight tokens (hashed; 30 min TTL; cleaned lazily). |
| `restore-rollback/<restoreId>/` | Pre-restore copy of live database (plaintext)/key/attachments, kept for manual recovery and interrupted-swap recovery; newest 3 kept; used by the recovery logic before any apply. |
| `restore-log.json` | Last 20 restore attempts (applied/failed/rolled_back/cancelled) with counts and error. |
| `.backup-tmp-*` | Temporary snapshot workspace during a backup (removed in `finally`). |

## 9. Implementation map

| File | Role |
| --- | --- |
| `src/server/services/backup-archive.ts` | `.phb` container, scrypt/AES-256-GCM envelope encryption, manifest packing/checksum verification. |
| `src/server/services/backup.ts` | Settings/passphrase, consistent snapshot + manifest + encryption + post-write verification, retention, status/warnings, restore preflight/activation, startup apply/rollback, reconciliation checks. |
| `src/server/services/backup-scheduler.ts` | Deterministic daily/hourly slot decisions, background tick, failure handling. |
| `src/server/routes/backup.ts` | Owner-only `/api/backups*` + `/api/restore/*`; fresh-install `/api/setup/restore/*`. |
| `src/server/index.ts` | Applies a pending restore before opening the DB; starts the scheduler; startup integrity/restore diagnostics. |
| `src/server/migrations.ts` (v6) | Extends `backups` with archive path/error/manifest/trigger/start/finish columns, adds `backup_settings`. Authored as v5; renumbered to v6 when the ON-02 onboarding import migration merged as v5 first. |
| `src/client/pages/BackupRestorePanel.tsx` | Settings → Backup & restore panel + the first-run Setup restore flow (`FreshRestorePanel`). |
| `src/client/pages/SettingsPage.tsx`, `SetupPage.tsx`, `styles.css` | Owner-only tab, Setup entry, styles. |
| `tests/unit/backup-archive.test.ts` | Archive/encryption roundtrip; wrong passphrase; tamper/truncate/version/checksum rejection; KDF-parameter clamp. |
| `tests/unit/migrations.test.ts` | Migration list contiguity/uniqueness, v1–v5 name stability, v5→v6 upgrade, stored-name mismatch guard. |
| `tests/integration/backup.test.ts` | Fresh-install roundtrip (stock, invoices, balances, users, settings, Rx attachment, reconciliation), corrupted archives, permissions. |
| `tests/integration/backup-reliability.test.ts` | Retention, failed destination + warning clear, settings/passphrase validation, disk precheck, existing-install safety backup/cancel/apply/rollback, plus deterministic interrupted-swap recovery tests (partial stash, full stash, partial move, stage removed before marker cleared, mid-rollback, recovery failure, stash/put-back failures). |
| `tests/integration/backup-scheduler.test.ts` | Slot determinism, no duplicate runs, failed-slot single attempt, missing key/pending-restore guards. |
| `tests/e2e/ui-backup.spec.ts` | Owner UI journey (passphrase → destination → backup → verify → stage → cancel; 1024 layout) and non-owner access. |
| `scripts/capture-ui-backup.mjs` | Real screenshots + manifest input for conductor screen approval. |

## 10. Honest gaps and pending acceptance (kept In Progress)

- **Real Windows hardware** restore on a clean Windows installation (with the portable
  package/installer, NTFS ACL on `backup.key`/data files, file locking during the swap,
  external USB/HDD disconnect): not executed here. Automated evidence is macOS + Windows
  x64 CI semantics only; `chmod 0600` is not a guaranteed ACL on Windows.
- **Real external-drive failure** (cable pulled mid-write, read-only/removable media):
  simulated with a blocked/unwritable destination path; not a physical unplug. Destination
  same-device detection (`stat.dev`) may not identify every Windows volume/network share.
- **Disk full** is tested via deterministic injected free-space probes and the real
  `statfsSync` precheck; a genuinely full partition during a write is not exercised on
  hardware.
- **≤30 min restoration** target and a 4 GB/HDD reference PC timing: not measured. Local
  timing for the seeded synthetic fixture is recorded in
  `docs/validation/backup-restore.md`; it does not establish the hardware target.
- **Power cut during the actual file swap** is simulated deterministically at the tested
  interruption points (partial stash, full stash, partial move, stage removed before marker
  cleared, mid-rollback, recovery failure) and recovers from the rollback folder; a real
  power cut on hardware is not exercised. The rollback folder + marker also allow manual
  recovery.
- **Fresh-installation staged restore cannot be cancelled from the UI** (there is no owner
  session yet; the “Back” button only returns to the setup form). Restart applies it; to
  abandon it, stop the app and delete `restore-pending.json` and `restore-staging/` from the
  data directory. On an existing installation the owner can cancel from Settings.
- **Scheduled/manual backup runs synchronously on the Node event loop** (snapshot,
  attachment verification, encryption, write). It is a background timer and never waits on
  a network service, but a large store/attachment set will pause HTTP handling while it
  runs; measured ≈70 ms for the 2.4 MB synthetic fixture. A worker thread is a future
  optimisation.
- **Rollback copies are plaintext and retained** (newest 3 under `restore-rollback/`), and
  `restore-staging/` is plaintext while a restore is pending. Both are in the protected data
  directory; disk encryption/permissions are the operator's responsibility.
- **Passphrase custody is the authenticity boundary**: archives are authenticated with the
  passphrase-derived key, not signed by a separate key. Anyone who knows the passphrase can
  create an archive that passes verification — protect the passphrase.
- **Schema version**: an archive restores only on the app version with the same database
  schema version (`SCHEMA_VERSION_UNSUPPORTED` otherwise). There is no cross-version
  migration of old backups; take a fresh backup after updating.
- **Multi-store** is a POC single-store case: the database snapshot is installation-wide
  while backup settings are stored per store; the scheduler iterates stores, but schedule
  settings are effectively one owner store.
- **No passphrase recovery / no second recovery key**; losing the passphrase loses access.
- **No backup of `backup.key`**; re-enter the passphrase on the new PC to re-enable
  scheduled backups (old archives remain openable with the passphrase).
- **Archive authenticity is passphrase-based**, not a separate signing key; there is no
  protection against a person who knows the passphrase crafting a replacement archive.
- Scheduler runs only while the app is open (no Windows service/Task Scheduler
  registration); a missed day is not retroactively backed up.
- External drive encryption (BitLocker/VeraCrypt) and offline backup rotation are operator
  responsibilities.
- Requirement #84 (and SYS-13 #83) remain **In Progress** until the owner accepts the
  real-hardware runs above; this implementation does not self-approve or mark them Done.

---

## 11. Repeatable acceptance drill — encrypted backup → fresh-install restore (SYS-14 #84)

A reproducible, **synthetic-only** end-to-end drill exercises the whole owner/restore path on the real built server (`dist/server.mjs`) using normal HTTP entry points and scratch data directories. It is evidence for the local Mac path and for #145's pre-import backup prerequisite; **it is not the representative 4 GB/HDD Windows target-PC acceptance run.**

```bash
npm ci
npm run build
npx tsx scripts/sys14-restore-drill.ts --out-dir docs/validation/sys14-restore-drill-2026-12-23
# optional local debugging only (keeps scratch dirs; never commit them): add --keep-scratch
```

The drill:

1. Creates a fresh isolated **synthetic** demo store (`seedDemo`), then through the normal APIs creates 2 posted invoices (cash + credit → customer ledger balance), a verified prescription with an encrypted PNG attachment, an extra owner user and changed store settings (name, phone, receipt width).
2. Configures a synthetic passphrase, first attempts a manual backup to an **unavailable destination** (503 `DESTINATION_UNAVAILABLE`, failed run + `LAST_BACKUP_FAILED` warning, no archive), then backs up to a writable scratch destination directory and verifies the encrypted archive (`PHARMBK1`, no plaintext markers/SQLite header, SHA-256, last-success status).
3. Restores into an **empty fresh data directory** via the real fresh-install path: `/api/setup/restore/preflight` (wrong passphrase, tampered ciphertext, truncated archive and missing archive all rejected first without staging; unconfirmed activation rejected), then `activate` with `confirmation: "RESTORE"`, then stops/restarts the built server so startup applies the staged restore before opening the database.
4. Reconciles via real logins/APIs **and** a canonical SHA-256 over every non-volatile DB table/row (exact aggregates, invoice/stock/lot/ledger/users/roles/Rx/settings; raw values never written to evidence).
5. Uses the restored installation as an **existing installation**: adds a later sale, runs owner preflight/activate (which must create & verify an encrypted `pre-restore` **safety backup of current data before any swap**), cancels a staged restore (data untouched), re-stages and restarts to apply (later sale replaced by archive state; safety backup retained).
6. Runs a **rollback** probe: adds another later sale, stages a restore, tampers a staged attachment while keeping the marker checksum/size consistent (so pre-swap checks pass), restarts; post-swap reconciliation must fail, automatically roll back, and leave the server healthy with the previous data; `restore-log.json` records `rolled_back`, the rollback artifacts and safety backup remain.
7. Removes all scratch data dirs, archives, temporary state and tampered copies at the end (unless `--keep-scratch`). Only sanitized counts, aggregates, hashes, error codes, timings and redacted event lines are written to the evidence directory.

Evidence and full results/limits: [`docs/validation/sys14-restore-drill-2026-12-23/drill.md`](../validation/sys14-restore-drill-2026-12-23/drill.md), [`drill.json`](../validation/sys14-restore-drill-2026-12-23/drill.json), [`server-events.log`](../validation/sys14-restore-drill-2026-12-23/server-events.log); analysis: [`docs/validation/sys14-fresh-restore-drill.md`](../validation/sys14-fresh-restore-drill.md).

**Still pending / not established (hardware blockers):** real Windows clean-install restore on the 4 GB x64/HDD baseline (NTFS/ACL/file locking), physical external USB drive disconnect/read-only/full, the ≤30-minute restore target and owner-witnessed timings, power cut during the actual file-swap window, scheduler running only while the app is open (no Windows service/Task Scheduler), real 125% scaling and printer/scanner checks. **#84 remains In Progress** until the owner accepts the target-hardware runs. The drill uses a synthetic passphrase only; never run it against real/actual or kept-trial store data, and never commit the scratch dirs/archives.
