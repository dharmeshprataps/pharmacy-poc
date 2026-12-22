# Signed offline updates and safe migrations (SYS-15)

Status: **implemented and locally verified** on macOS (Node 26.8.1) — owner acceptance and real
Windows / USB / low-end hardware evidence are still pending, so **#85 stays In Progress**.
PR: task-90. Related: **SYS-14** encrypted backup/restore (#84) and **SYS-13** crash/disk recovery
(#83) are reused (pre-update backup, startup reconciliation, disk checks).

This is the operator guide and technical contract for importing a **signed, versioned offline
update package** (`.phup`) from local disk or a USB drive. Nothing is downloaded and no update
is required for normal startup or billing: an update is an explicit owner action.

---

## 1. Package format (`.phup`)

A package is one UTF-8 JSON file (≤ 8 MB):

```json
{
  "format": "pharmacy-update-package",
  "formatVersion": 1,
  "algorithm": "ed25519",
  "keyId": "poc-vendor-2026",
  "payload": { "...": "signed payload" },
  "signature": "<base64 Ed25519 signature>"
}
```

`signature` is Ed25519 over the **canonical JSON** (`stableStringify`, keys sorted) of
`{format, formatVersion, algorithm, keyId, payload}` — the envelope without `signature`.
Files are produced by `scripts/build-update-package.mjs` from a payload JSON + vendor private
key; the app never signs packages.

### Payload

| Field | Meaning |
| --- | --- |
| `packageId`, `version` (semver), `kind` (`software` / `catalogue` / `configuration` / `combined`) | Identity of the release. `packageId + version` and the exact file SHA-256 identify an applied package; re-applying either is refused (`PACKAGE_ALREADY_APPLIED`). |
| `vendor`, `createdAt`, optional `expiresAt`, `releaseNotes` | Provenance/metadata. An expired package is rejected (`PACKAGE_EXPIRED`). |
| `compatibility.minAppVersion`, optional `maxAppVersion` | Allowed app versions. Current app is `0.1.0`. Outside the window → `APP_VERSION_UNSUPPORTED`. |
| `compatibility.minSchemaVersion`, `targetSchemaVersion` | Database schema requirements. Current DB schema must be ≥ `minSchemaVersion`; `target < current` → `UPDATE_DOWNGRADE_UNSUPPORTED`; `target > current` requires migrations that cover exactly `current+1 … target`. |
| `migrations[]` | `{ version, name, sql }` sorted ascending. Versions must be contiguous from the current schema to the target, names unique (lowercase snake_case), SQL non-empty. `schema_migrations` gets one row per applied migration inside the same transaction. **SQL guard**: migrations stay inside the update's single transaction — transaction-control statements (`BEGIN`/`COMMIT`/`END`/`ROLLBACK`/`SAVEPOINT`/`RELEASE`), `PRAGMA`, `ATTACH`/`DETACH` and `VACUUM` are rejected with `MIGRATION_SQL_NOT_ALLOWED` (checked in compatibility, in the snapshot dry-run and again at apply; after each migration the transaction must still be active). Normal DDL/DML, `CASE … END` expressions, keyword-like text in strings/comments and `CREATE TRIGGER … BEGIN … END` bodies are allowed. |
| `catalogue.products[]` | New **product master** entries, same fields as `createProduct` (SKU, name, pack size/labels, optional units, rule with HSN/GST/schedule, aliases…). Applied through the normal catalog service → units, initial rule, stock policy and audit rows are created correctly. Duplicate SKU → validation fails and nothing is applied. |
| `catalogue.rules[]` | `{ skuCode, rule: { hsn, gstRateBp, schedule, …, effectiveFrom?, effectiveTo? } }` — effective-dated classification/tax changes for an existing SKU, applied through `createProductRule` (overlap rules and auto-closing the previous open rule still apply). |
| `configuration.settings[]` | Allow-listed operational settings only (see §3), with typed/bounded values. Unknown key → `CONFIGURATION_SETTING_NOT_ALLOWED`; bad value → `CONFIGURATION_VALUE_INVALID`; duplicate key → `PACKAGE_INVALID`. |

At least one migration, product, rule or setting is required (`PACKAGE_EMPTY`). Unknown payload
fields are rejected by the schema (`PACKAGE_INVALID`).

### Trust anchor and signing keys

- The app trusts only **compiled-in Ed25519 public keys**: `src/server/services/update-trust.ts`
  (`DEFAULT_UPDATE_TRUST_ANCHORS`, key id `poc-vendor-2026`).
- There is **no unsigned or allow-unsigned path**. A package signed by another key, with a
  different key id, or altered after signing is rejected (`SIGNATURE_INVALID`,
  `UNKNOWN_SIGNING_KEY`; anchors may also have `notBefore`/`notAfter` → `SIGNING_KEY_NOT_ACTIVE`
  / `SIGNING_KEY_EXPIRED`).
- **The default POC anchor is synthetic**: its private key is
  `tests/fixtures/updates/synthetic-vendor-private-key.pem`, used by tests, the capture script and
  the reproducible demo packages. It is **not a production secret**. Before any real deployment,
  generate a vendor keypair, compile the public key into the trust anchor (replace the default
  entry), keep the private key offline at the vendor, and retire the synthetic anchor. Rotation:
  add a new `{keyId, publicKeyPem}` anchor, sign new packages with the new key, and remove the old
  anchor once old packages are no longer needed.
- The trust anchor lives in the app binary, not in an editable data file or the package itself.

## 2. Lifecycle

### 2.1 Preflight / validation — no live changes

`POST /api/updates/preflight { packagePath }` (owner, `updates.apply`):

1. Read the `.phup` from the absolute local path (size/read errors: `UPDATE_PACKAGE_NOT_FOUND`,
   `PACKAGE_TOO_LARGE`, `PACKAGE_CORRUPT`).
2. Verify the Ed25519 signature against the trusted anchor **before** interpreting the payload;
   validate the payload schema and expiry.
3. Check app/schema compatibility, the migration plan and the **migration SQL guard**
   (`MIGRATION_SQL_NOT_ALLOWED`: no transaction control, PRAGMA, ATTACH/DETACH or VACUUM in
   signed migration SQL; `CREATE TRIGGER … BEGIN … END` remains allowed); refuse an
   already-applied `packageId+version` or file hash (`PACKAGE_ALREADY_APPLIED`) and migration
   version/name conflicts.
4. **Dry-run on a consistent snapshot copy**: `VACUUM INTO` a temporary copy of the live DB, then
   apply the package there — each migration (and its `schema_migrations` row), each catalogue
   product/rule through the real catalog services, each setting — all inside one transaction on the
   copy. Then run the reconciliation checks and verify:
   - SQLite integrity, foreign keys, non-negative lot/state stock, invoice totals, Rx attachment
     links, active owner, etc. (the same SYS-14 reconciliation);
   - **historic tables are unchanged** (`sales`, `sale_lines`, `sale_line_lots`, `tenders`,
     `sale_returns`, `stock_movements`, `lots`, `ledger_entries`, `payments`, `allocations`,
     `purchases`, `purchase_lines`, `shifts`, `cash_movements`, `expenses`, `prescriptions`,
     `prescription_lines`, `h1_register`, `customers`, `suppliers`, `users`, `user_roles`,
     `attachments`) and stock/invoice/ledger aggregates are identical;
   - only the declared products/rules/migrations changed (expected row counts).
   The temporary copy is discarded; **the live database is not written**.
5. Check backup readiness: a backup passphrase (`backup.key`) and destination folder must be
   configured. If not, the package is still validated but **no token is issued**
   (`readyToApply: false`, blockers `UPDATE_BACKUP_NOT_CONFIGURED`) — configure backups under
   Settings → Backup & restore and validate again.
6. On success issue a single-use token (30 min TTL, stored hashed in `update_jobs` status
   `validated`) and return the summary: package identity/hash, compatibility, declared changes,
   dry-run checks/changes, backup readiness, blockers.

Validation failures are recorded as **rejected** attempts (`update_jobs.status='rejected'`,
`update_log.status='rejected'`, audit `update.rejected`) with a best-effort package identity and
the error code; the live data is untouched and no pre-update backup is taken (nothing to protect).
A package that cannot be parsed is recorded as `untrusted-package` / `unknown`.

### 2.2 Apply

`POST /api/updates/apply { packagePath, preflightToken, confirmation: "UPDATE" }` (owner):

1. Require the literal confirmation phrase (`UPDATE_CONFIRMATION_REQUIRED`) and a valid,
   unexpired, still-`validated` token.
2. Re-read the package from disk. The path and SHA-256 must equal the validated package exactly
   (`PACKAGE_CHANGED`), then re-verify the signature and identity.
3. Re-check compatibility/duplicates/conflicts and **re-run the dry-run against the current
   state** (data may have changed since validation; e.g. another update added the same SKU →
   `CATALOGUE_UPDATE_FAILED` before any backup/apply).
4. **Mandatory pre-update backup**: via SYS-14 `createBackup` with kind `pre-update` to the
   configured external destination, encrypted with the configured passphrase-derived key, verified
   by decrypting, recorded in `backups` + audit. If it cannot be created, the update is not
   attempted (`UPDATE_BACKUP_FAILED`, nothing changed).
5. Record the backup in the job, write the durable `dataDir/update-pending.json` marker
   (+ `update_jobs.status='applying'`).
6. **One SQLite `BEGIN IMMEDIATE` transaction**:
   - package migrations + `schema_migrations` rows;
   - catalogue products/rules through the catalog services;
   - allow-listed settings;
   - postconditions: reconciliation passes, historic table counts unchanged, expected
     product/rule/migration counts; any mismatch throws and rolls the whole transaction back;
   - mark the job `applied`, insert the `update_log` outcome row and the `update.applied` audit
     event **in the same transaction**.
7. Remove the pending marker and return the applied summary (schema change, changes, backup path,
   verification checks, rollback guidance).

If the process crashes at any point after the marker is written: SQLite rolls back an uncommitted
transaction (including DDL), and the next start reconciles from the marker + job row (§4).

A failed apply rolls everything back: the live DB stays at the previous schema/data, the job is
`failed` with the error code, `update_log` gets a `failed` row, audit gets `update.failed`, the
marker is removed and the pre-update backup stays available.

### 2.3 Status / permissions

`GET /api/updates/status` (owner) returns: app version, current/baseline schema, trusted anchors
(key id, label, fingerprint), backup readiness/blockers, recent jobs, active job, last
applied/failed/rejected, pending marker, update log, rollback guidance and the allow-listed
settings. Stale validations expire on startup; any `validated` job left by a restart is failed
with `UPDATE_VALIDATION_EXPIRED`.

All `/api/updates/*` routes require `updates.apply`, which only the **owner** role holds; the
permission is checked before request-body validation (other roles get 403; anonymous 401).
The update path is local-only: no network request is made. Owner authorization is the session;
the package's signature is the vendor authorization.

## 3. Allow-listed configuration settings

| Key | Type / range | Effect |
| --- | --- | --- |
| `rx.retentionMonths` | integer 1–120 | Default retention for newly captured prescription attachments (existing records keep their stored date). |
| `sales.blockBelowCost` | boolean | When true, below-cost sales are blocked for users without `sale.discount.override`. |
| `sale.discount.lineThresholdBp` | integer 0–10000 | Per-line discount threshold in basis points. |
| `sale.discount.billThresholdBp` | integer 0–10000 | Bill-level discount threshold in basis points. |

Any other setting is rejected (`CONFIGURATION_SETTING_NOT_ALLOWED`). These are the app settings
currently read from `store_settings`; the allow-list lives in `UPDATABLE_SETTINGS`
(`src/server/services/update-package.ts`).

## 4. Interrupted apply and rollback

The migration/apply transaction is **all-or-nothing**. The job's `applied` row is written in the
same transaction as the data, so a non-applied job is authoritative: SQLite did not commit and the
old schema/data are live.

**Crash / interruption recovery** (`reconcileUpdateState` at startup, before serving requests):

- `update-pending.json` + job `applied` → the transaction committed; only the marker cleanup was
  interrupted → marker removed, job stays `applied` (`applied_cleanup`).
- marker + job `validated`/`backup_created`/`applying` → the transaction did not commit; the job
  becomes `rolled_back` (`UPDATE_INTERRUPTED_ROLLED_BACK`), `update_log` gets a `failed` row,
  audit gets `update.rolled_back`, the marker is removed, and the pre-update backup path is kept.
  The old data is live. **Nothing is re-applied automatically.**
- If the schema somehow differs from the marker's `fromSchema` while the job is not applied, the
  job is marked failed (`UPDATE_INTERRUPTED_SCHEMA_MISMATCH`), the marker is kept and **startup
  stops** (see fatal states below).
- Without a marker, any job left `validated` is expired; any `backup_created`/`applying` job is
  marked `rolled_back` (the app restarted before it committed).
- The pre-update backup is never deleted by recovery; the job history and `update_log` show it.

**Fatal recovery states — startup stops (non-zero exit 3) instead of serving.** The app refuses to
listen and keeps both the marker and the pre-update backup when:

- the marker exists but is unreadable/invalid JSON or is missing required fields
  (`marker_invalid` / `UPDATE_PENDING_MARKER_INVALID`) — it is **not** treated as “no marker”; stale
  `applying` jobs are **not** rewritten as rolled_back blindly, and no stale validations are expired;
- an interrupted update is `inconsistent` (schema differs from the marker's `fromSchema`), or
  recovery itself `failed` (`UPDATE_INTERRUPTED_*` / recovery error).

The console/log explains that the marker (`dataDir/update-pending.json`) and pre-update backup were
kept. Operator: inspect Settings → Offline updates history / `update_log` / `update_jobs`; to
recover, restore the pre-update backup through Settings → Backup & restore, or contact the vendor.
A duplicate marker file can be repaired by an operator only after confirming the backup and the
desired state; do not delete it to “make startup pass” without inspecting. After a transient
marker problem is fixed, a normal restart reconciles any remaining stale `applying` job as
`rolled_back`.

**Cross-feature pending guards:** an update cannot be validated/applied while a SYS-14 restore is
staged (`RESTORE_PENDING`), and a backup restore cannot be preflighted/activated while an update
marker exists (`UPDATE_PENDING`); finish/cancel or restart to reconcile first. No data is changed
by these refusals.

**Undo a successful update** (reversible migration): restore the pre-update backup through
**Settings → Backup & restore** (owner passphrase + explicit confirmation + restart). The pre-update
archive is a normal encrypted SYS-14 `.phb` with `kind=pre-update` and the schema before the
update. SYS-14 restore compatibility is now a range: it accepts archives whose schema is between
the app's bundled baseline (`latestSchemaVersion()`) and the current database schema
(`schemaVersionOf(db)`). On an updated DB (e.g. schema 11 after this package) both a pre-update archive (schema 10) and
a post-update archive (schema 11) are restorable; a fresh installation at the baseline (schema 10)
rejects schema-10 archives (`SCHEMA_VERSION_UNSUPPORTED`) until the update that knows that schema
is applied. After restoring an older schema, stale `update_jobs` rows from the snapshot are expired
by startup reconciliation and the package can be validated/applied again.

Rollback copies/backups contain the plaintext database inside the protected data directory or the
encrypted archive; protect the data directory and backup destination accordingly.

## 5. Operator runbook

### Apply an offline update (owner)

1. Copy the vendor's `.phup` file to the PC or a USB drive. Do not rename/edit it.
2. Ensure a backup passphrase and destination are configured (Settings → Backup & restore) and the
   destination drive is connected. A pre-update backup is mandatory.
3. Settings → **Offline updates**. Enter the full path of the `.phup` and choose **Validate
   package**.
4. Review the summary: package id/version/vendor, signing key, app/schema compatibility, declared
   migrations/products/rules/settings and the dry-run checks (including “Historic sales, stock,
   ledger, users and attachments unchanged”).
5. If any blocker is shown (e.g. backup not configured, package incompatible), resolve it and
   validate again. Rejected packages show the error code and are recorded in history; nothing has
   changed.
6. Type `UPDATE` and choose **Apply update**. The app writes the encrypted pre-update backup, then
   applies and verifies the update in one transaction.
7. Review the applied summary, backup path and verification checks. Keep the backup. Restart the
   app at a convenient time if the release notes announce a new app build; data-only updates do
   not require a restart while counter work continues.

### Vendor workflow (build a package)

```bash
cat > payload.json <<'JSON'
{
  "packageId": "poc-2026-12-catalogue",
  "version": "1.3.0",
  "kind": "combined",
  "vendor": "Pharmacy POC Synthetic Vendor",
  "createdAt": "2026-12-22T08:00:00.000Z",
  "releaseNotes": "…",
  "compatibility": { "minAppVersion": "0.1.0", "minSchemaVersion": 10, "targetSchemaVersion": 11 },
  "migrations": [{ "version": 11, "name": "update_catalogue_notes", "sql": "CREATE TABLE …;" }],
  "catalogue": { "products": [ … ], "rules": [ … ] },
  "configuration": { "settings": [ { "key": "rx.retentionMonths", "value": 24 } ] }
}
JSON
node scripts/build-update-package.mjs --spec payload.json --key vendor-private-key.pem --out pharmacy-update-1.3.0.phup
```

The script prints the package id, size and SHA-256. Give the vendor the private key; ship only the
public anchor in the app. Keep a copy of each payload (what changed) with the release.

### Recover from an interrupted / failed update

- **Automatic**: a failed apply rolls back immediately; a crash mid-apply is rolled back by SQLite
  and reported on the next start (job `rolled_back`, error `UPDATE_INTERRUPTED_ROLLED_BACK`), old
  data live. Check Settings → Offline updates history and the log.
- **Startup stopped with exit 3**: the log says an interrupted update could not be reconciled safely
  (invalid/unreadable marker, inconsistent schema, or recovery failure). The marker and pre-update
  backup are kept. Do not delete the marker or the backup blindly: inspect the log/history, restore
  the pre-update backup through Settings → Backup & restore if needed, and contact the vendor if the
  state is unclear. Startup will keep refusing while the unsafe marker is present.
- **Undo a successful update**: restore the pre-update backup via Settings → Backup & restore
  (path shown in update history); confirm and restart.
- Never delete the pre-update backup or edit `schema_migrations` by hand. `runMigrations` refuses a
  stored migration-name mismatch and startup refuses to run on a corrupt database.

## 6. API reference (owner session + CSRF)

```bash
BASE=http://127.0.0.1:4310
curl -s -c /tmp/cookies -H 'Content-Type: application/json' -d '{"username":"owner","password":"…"}' "$BASE/api/auth/login" > /tmp/login.json
CSRF=$(node -e "console.log(require('/tmp/login.json').csrfToken)")
AUTH=(-b /tmp/cookies -H "X-CSRF-Token: $CSRF" -H 'Content-Type: application/json')

curl -s "${AUTH[@]}" "$BASE/api/updates/status"
curl -s "${AUTH[@]}" -d '{"packagePath":"/media/usb/pharmacy-update-1.3.0.phup"}' "$BASE/api/updates/preflight"
# → review summary; copy token, then:
curl -s "${AUTH[@]}" -d '{"packagePath":"/media/usb/pharmacy-update-1.3.0.phup","preflightToken":"…","confirmation":"UPDATE"}' "$BASE/api/updates/apply"
```

Stable error codes: `UPDATE_CONFIRMATION_REQUIRED`, `UPDATE_PREFLIGHT_REQUIRED`,
`UPDATE_PREFLIGHT_EXPIRED`, `UPDATE_JOB_NOT_VALIDATED`, `PACKAGE_CHANGED`,
`PACKAGE_ALREADY_APPLIED`, `UPDATE_PACKAGE_NOT_FOUND`, `UPDATE_PACKAGE_PATH_INVALID`,
`UPDATE_PACKAGE_PATH_REQUIRED`, `PACKAGE_CORRUPT`, `PACKAGE_TOO_LARGE`, `PACKAGE_NOT_RECOGNIZED`,
`PACKAGE_UNSUPPORTED_FORMAT`, `PACKAGE_UNSUPPORTED_ALGORITHM`, `PACKAGE_INVALID`,
`PACKAGE_EXPIRED`, `PACKAGE_EMPTY`, `SIGNATURE_INVALID`, `UNKNOWN_SIGNING_KEY`,
`SIGNING_KEY_NOT_ACTIVE`, `SIGNING_KEY_EXPIRED`, `APP_VERSION_UNSUPPORTED`,
`SCHEMA_VERSION_UNSUPPORTED`, `UPDATE_DOWNGRADE_UNSUPPORTED`, `MIGRATION_PLAN_INVALID`,
`MIGRATION_FAILED`, `MIGRATION_SQL_NOT_ALLOWED`, `MIGRATION_NAME_CONFLICT`, `MIGRATION_VERSION_CONFLICT`,
`CATALOGUE_UPDATE_FAILED`, `CONFIGURATION_SETTING_NOT_ALLOWED`, `CONFIGURATION_VALUE_INVALID`,
`UPDATE_DRY_RUN_FAILED`, `UPDATE_VERIFICATION_FAILED`, `UPDATE_BACKUP_NOT_CONFIGURED`,
`UPDATE_BACKUP_FAILED`, `UPDATE_STATE_FAILED`, `UPDATE_INTERRUPTED_ROLLED_BACK`,
`UPDATE_INTERRUPTED_SCHEMA_MISMATCH`, `UPDATE_VALIDATION_EXPIRED`, `UPDATE_PENDING_MARKER_INVALID`,
`UPDATE_PENDING`, `RESTORE_PENDING`.

## 7. State and implementation map

> Migration order: **v9** is INV-08 cold storage (`cold_storage_temperature_logs_and_excursions`, merged
> in PR #122); SYS-15 adds **v10 `offline_update_jobs`** after it and does not edit v1–v9. A generated
> `.phup` may advance the schema further (e.g. v10 → v11 in tests/demo) — see the package example above.

| Path / table | Purpose |
| --- | --- |
| `update_jobs` (v10) | One row per attempt: package identity/hash/path/key, from/to schema, status (`validated` → `backup_created` → `applying` → `applied` \| `failed` \| `rolled_back`; rejected), backup run id/path/sha, error, summary, actor, timestamps, hashed preflight token. |
| `update_log` (v1) | Outcome log: `applied` / `failed` / `rejected` with version, package SHA-256, backup id, actor, notes. |
| `audit_events` | `update.validated`, `update.applied`, `update.failed`, `update.rolled_back`, `update.rejected` with actor/reason/metadata (no secrets). |
| `dataDir/update-pending.json` | Durable marker written before the apply transaction; reconciled on startup. |
| `backups` / destination `.phb` | Pre-update encrypted archive, kind `pre-update` (normal retention). |

| File | Role |
| --- | --- |
| `src/server/services/update-trust.ts` | Compiled-in Ed25519 trust anchors (synthetic POC anchor + rotation fields). |
| `src/server/services/update-package.ts` | Envelope, canonical signing/verification, payload schema, allow-list, compatibility/migration plan, summary. |
| `src/server/services/updates.ts` | Preflight + snapshot dry-run, migration SQL guard enforcement, apply (backup → marker → one transaction → postconditions), recovery/reconciliation (fatal-state exit signal, invalid-marker handling), pending-restore guards, status, rejected-attempt audit. |
| `src/server/routes/updates.ts`, `app.ts`, `index.ts`, `migrations.ts` (v10) | Owner-only routes, startup reconciliation/exit 3 on fatal update recovery, `update_jobs` migration. |
| `src/client/pages/UpdatePanel.tsx`, `SettingsPage.tsx`, `styles.css` | Settings → Offline updates UI. |
| `scripts/build-update-package.mjs` | Vendor/test `.phup` builder + Ed25519 signing. |
| `scripts/capture-ui-updates.mjs` | Real capture script for the 9 update screens. |
| `src/server/services/backup.ts` / `backup-archive.ts` | `pre-update` backup kind; schema-range restore compatibility; existing restore/rollback reused. |
| `tests/unit/update-package.test.ts`, `tests/integration/updates.test.ts`, `tests/e2e/ui-updates.spec.ts`, `tests/unit/migrations.test.ts` | Signature/tamper/compat/migration tests; full lifecycle, RBAC, rollback, crash/recovery; UI; migration v10 integrity after INV-08 cold storage v9. |

## 8. Honest gaps and pending acceptance (#85 stays In Progress)

- **No app-binary replacement.** A POC update package carries signed SQL migrations, catalogue
  and configuration data; installing a new application build is the packaging/installer track
  (SYS-09). The package's compatibility window/code version is checked against the running app;
  a package requiring a newer app is refused (`APP_VERSION_UNSUPPORTED`). Actual binary swap +
  service restart on Windows is not implemented/verified here.
- **Real Windows hardware / USB / low-end PC** update runs are not executed. Automated evidence is
  macOS + Windows x64 CI semantics only; a real USB removal mid-validation, antivirus/EDR file
  locking, NTFS ACLs and real disk-full during apply are not hardware-tested (disk precheck is
  inherited from the backup step; an injectable probe is tested for backup/restore, not for update).
- **Power cut / process kill** during the apply is simulated deterministically (uncommitted SQLite
  transaction closed without commit, marker/job states, stale validations, leftover marker after
  commit). A real OS crash on hardware is not exercised; SQLite's rollback journal/WAL guarantee
  is relied on.
- **Trust anchor is synthetic** in this POC (private key in `tests/fixtures`), and the package
  authenticity boundary is the vendor's private key + compiled anchor. Real key custody/HSM,
  signing ceremony, key-revocation distribution and anchor rotation in a shipped installer are
  vendor/operator responsibilities, not implemented.
- **Migration SQL is signed vendor SQL**: the guard rejects transaction control, PRAGMA,
  ATTACH/DETACH and VACUUM and keeps the update inside one transaction; other DDL/DML (including
  destructive statements) remains possible for a *trusted* vendor package and is bounded by the
  snapshot dry-run, the single transaction and postcondition/historic-data checks. A malicious
  trusted vendor could still write arbitrary schema/data allowed by that guard — authenticity is
  the vendor signing key.
- **Startup stops hard on fatal update recovery**: the operator must inspect/repair (restore backup
  or fix the marker) before the app serves again; this is deliberate (fail closed) and is tested via
  a real spawned `index.ts` exit code 3, but there is no automated repair wizard.
- **No downgrade / no cross-version migration of old packages**: `targetSchemaVersion` below the
  current DB is refused. Reverting a *successful* update means restoring the pre-update backup
  (which restores data+schema at the old schema); the pre-update archive can only be restored on
  an installation whose current DB schema is ≥ the archive schema (the updated DB) or equal
  baseline on a fresh PC — restoring an older-schema backup on a fresh baseline install is
  supported only if the archive schema equals the baseline.
- **Schema range + baseline**: a fresh installation can only restore backups at the bundled
  baseline schema; backups at newer schemas need the matching update package/app first. The
  bundled baseline is app-version dependent.
- Package `kind` is descriptive; content rules are enforced (migration plan, allow-listed settings,
  catalogue validation) but a `software` package with only config is not rejected on the label alone.
- Vendor catalogue content is synthetic demo data; real schedule/tax classification must be
  verified by a pharmacist/tax professional as in the existing catalogue controls.
- Only the four operational settings above are updatable; other settings/policy edits remain
  owner UI actions. Catalogue updates can add products and effective-dated rules, not edit/delete
  historic products/rules/stock.
- Update apply/preflight run synchronously on the Node event loop (snapshot dry-run + scrypt backup
  + DDL); expect a brief HTTP pause proportional to DB/attachment size. No background job/worker.
- Not verified with 4 GB/HDD reference hardware timings or a real multi-year dataset.
- #85 remains In Progress until the owner accepts the pending hardware/acceptance runs.
