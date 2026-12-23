# PKS backup preflight & reconciled dry run — operator runbook (ON-04 / #145)

## What this does (and does not do)

Reads an owner-authorised **local** PKS Stockist v26.03 backup — a `.zip` or an extracted DBF folder — **read-only**, validates its structure/CRC against a strict table/field allowlist, maps it with versioned mapping `pks-stockist-v26.03-v1`, and stages a normal **ON-03 migration** (ON-02 import preview). It never writes the source, never uploads data, never calls the network and **never posts or approves** stock, lots, ledger entries, opening balances or sales.

A dry run is evidence for owner/accountant review. Approved opening commit remains the ON-03 owner gate (#3) with pre-migration backup, expected-control reconciliation, source-report confirmation and owner approval. Unresolved interpretations stay blocked and visible. This does not replace the 4 GB Windows target-PC acceptance run.

**Owner + accountant review pack (actual 2026-12-21 backup, sanitized aggregates):** [`docs/validation/pks-on04/owner-accountant-review-pack.md`](../validation/pks-on04/owner-accountant-review-pack.md) — source identity/fingerprint, row/exception counts, accepted cost/MRP, zero-opening-balance note (same-date PKS reports required), acknowledgement checklist, local kept-trial open instructions (placeholders only) and remaining blockers.

## Who can do what

| Action | Permission | Allowed roles |
| --- | --- | --- |
| Read-only preflight (`POST /api/migrations/pks/preflight`) | `store.manage` OR `report.audit` | owner, accountant |
| Staged dry run (`POST /api/migrations/pks/dry-run`) | `store.manage` | owner |
| Read local preflight + exception drill-down (`GET /api/migrations/:id/pks-preflight`), download sanitized report (`.../report?format=json\|md`) | `store.manage` OR `report.audit` | owner, accountant |
| Record review acknowledgement (`POST /api/migrations/:id/pks-preflight/review`) | `store.manage` OR `report.audit` | owner, accountant |
| Approve ON-03 cutover (`POST /api/migrations/:id/approve`) | `store.manage` + **both PKS review acknowledgements** + backup + expected controls/resolutions | owner (after accountant ack) |

Stock clerk, cashier and pharmacist receive **403** for all PKS preflight/report/review endpoints. The PKS panel is hidden for them on `/migrations`. The dry run UI is where the owner/accountant works; the accountant can sign in on the same trial store at a separate browser session to record their acknowledgement (owner acknowledgement alone keeps review `pending` and ON-03 approval blocked with `PKS_REVIEW_ACK_REQUIRED`).

## Use a separate trial store — never the live store for a first run

Run the app with a fresh data directory, demo seed and reset (the reset guard only accepts names containing `.data` or `/tmp/`):

```bash
# Example (macOS/Linux); Windows PowerShell equivalent below.
PHARMACY_PORT=4567 PHARMACY_DATA_DIR=.tmp/.data-pks-trial PHARMACY_SEED_DEMO=1 PHARMACY_RESET_DATA=1 node dist/server.mjs
```

```powershell
$env:PHARMACY_PORT="4567"; $env:PHARMACY_DATA_DIR=".tmp\.data-pks-trial"; $env:PHARMACY_SEED_DEMO="1"; $env:PHARMACY_RESET_DATA="1"; node dist\server.mjs
```

Open `http://127.0.0.1:4567`, sign in as the owner, go to **ERP migration** (`/migrations`). PKS remaining the operational authority during the trial; schedule any real cutover separately with the owner after acceptance. Never point a live store at an exploratory preflight.

## UI workflow (normal app entry point)

1. On `/migrations`, find **PKS Stockist backup — read-only preflight & reconciled dry run**.
2. Paste/enter the local path to `PK_DATA.ZIP` (or the extracted `PK_DATA` folder) in **PKS backup path**. The backup is opened read-only and stays on the machine.
3. **Run read-only preflight** → aggregate summary: mapping version, backup date, fingerprint, table/row accounting, exact quantity reconciliation, exception codes. No migration is staged and nothing is posted.
4. **Run reconciled dry run (no posting)** → stages the ON-03 migration and shows:
   - row partitions and exact quantity reconciliation (accepted + zero-excluded + exception = source; item↔lot difference; silent-loss zeros),
   - accepted stock cost/MRP interpretation and cost-rounding count,
   - classification safety (`unverified`, Rx required, not verified),
   - owner/accountant review & commit blockers,
   - local-only exception drill-down (synthetic/local display, never included in the aggregate download),
   - **staged ON-03 migration**, ON-02 preview rows/blocking, unchanged-business-table proof, report downloads, and the review acknowledgement form.
5. **Download reconciliation report (.md / .json)** for the owner/accountant review pack. Aggregate only: counts, fingerprints, dates, mapping version and exception codes — no raw names/IDs/phones.
6. **Owner** records a review acknowledgement (note optional) after reading exceptions + same-date source reports. Sign in as **accountant** and record the accountant acknowledgement too. Until both are recorded, review stays **Pending** and ON-03 blocks approval (`PKS_REVIEW_ACK_REQUIRED`).
7. **Open ON-03 migration preview** to review the normal ON-03 reconciliation sheet:
   - Enter expected totals from the same-date PKS **stock valuation** and **outstanding/dues** reports. Actuals shown in the sheet are computed from the staged PKS mapping.
   - The snapshot's opening balances are zero → a fresh same-date PKS outstanding report is required before any approved commit; do not treat zero balances as confirmed.
   - Confirm cost basis (`NET_PURC × accepted pack quantity`), MRP/tax assumptions and any cost-rounding flag with the accountant; review the `unverified`/Rx-required catalogue classification with the pharmacist (MD-05).
8. Only then, if all gates pass, would the owner create the pre-migration backup and approve the ON-03 cutover. That approved step **posts opening data** and is outside this dry-run ticket (#3). An approved cutover has no undo in-app.

### Recovery / interruption / repeat behaviour

- Re-running the same source (ZIP or extracted folder; same logical fingerprint) reuses the same staged migration and completes a missing local preflight sidecar — safe after an interruption and **still no posting**.
- A cancelled PKS run does not block staging the same source again.
- An explicit `asOfDate` must be a real `YYYY-MM-DD` within `[source snapshot date, store business date]`; default is the snapshot (backup) date, not the store business date. Opening-balance rows and ON-03 `as_of_date` use the chosen date. Re-running the same source with a different date conflicts (`PKS_AS_OF_DATE_CONFLICT`); cancel the staged run or reuse the existing date.
- If the local sidecar is missing, `GET .../pks-preflight` returns 409 `PKS_PREFLIGHT_NOT_COMPLETE`; retry the same dry run to rebuild it.

## CLI — actual authorised backup, sanitized evidence

```bash
npm run build
npx tsx scripts/pks-preflight-actual-run.ts \
  --source /path/to/PK_DATA.ZIP --folder /path/to/PK_DATA \
  --out-dir docs/validation/pks-on04/actual-backup-2026-12-21
```

The script:
- hashes the source ZIP and extracted folder before/after (read-only proof),
- starts a **fresh isolated trial server** (seeded demo, data dir default `.tmp/.data-pks-trial-actual`, reset guard satisfied), logs in as owner,
- runs preflight on ZIP + folder, dry-run on ZIP, dry-run on folder and repeat (asserts same staged migration), fetches the migration detail and aggregate report, samples server RSS,
- writes only sanitized `report.md`, `report.json`, `run-manifest.json` (aggregate counts, fingerprints, dates, timings, no raw values or absolute paths),
- kills the trial server and deletes the trial data dir unless `--keep-trial` is passed. **Do not commit the trial data dir, the sidecar or the backup.**

Never pass the actual backup path to CI, fixtures, screenshots, logs or issue comments. Keep the backup under owner control.

## Synthetic fixture, tests and UI capture

```bash
npx tsx scripts/generate-pks-fixtures.ts                 # tests/fixtures/pks-dbf/synthetic-backup.zip (all fictional rows)
npx vitest run tests/unit/pks-migration.test.ts tests/integration/pks-migration.test.ts
npm run build
node scripts/capture-ui-pks-on04.mjs --out docs/agent-ops/screens/pr-<N>
```

Capture starts its own fresh isolated trial server and uses only `tests/fixtures/pks-dbf/synthetic-backup.zip`. Screens: entry/panel, read-only preflight, dry-run summary, exception drill-down, staged report/review, owner-acknowledged (accountant still missing), ON-03 preview, and 1024px responsive view.

## 4 GB Windows target-PC acceptance (PENDING — not claimed by this ticket)

The local actual run was on a Mac. Before accepting the pilot target PC:

1. Copy the packaged app and the owner-authorised backup **locally** (e.g. `D:\PKS_BACKUP\PK_DATA.ZIP`); verify the backup hash out-of-band and keep PKS/its DB separate.
2. Start a fresh trial data directory (PowerShell command above; use a `.data` path for reset) and open the app in the target browser; repeat the UI workflow using the local path field. Do not upload the backup or send it to a model.
3. Record total Windows memory (app + browser), startup time, preflight/dry-run durations and peak memory; compare with the SYS-10 4 GB acceptance targets. Record browser and storage type. Stop if the machine becomes unstable.
4. Capture the **sanitized** report only; record screenshots of synthetic data (never the real backup) in the evidence pack.
5. Complete owner + accountant review, same-date stock/outstanding report reconciliation and the ON-03 backup/approval prerequisites before any cutover. Clean target-PC setup, physical printers/scanners and real 4 GB performance remain manual pilot acceptance steps.

Windows CI (`.github/workflows/windows-ci.yml`) runs the automated unit/integration suite and build on a clean Windows runner; its check on the PR is the automated Windows evidence — it is not a substitute for the target-PC run above.

## API quick reference

| Method + path | Purpose |
| --- | --- |
| `POST /api/migrations/pks/preflight` | body `{sourcePath}` → read-only preflight summary + local exceptions; no staging |
| `POST /api/migrations/pks/dry-run` | body `{sourcePath, asOfDate?}` → preflight + stage via ON-03/ON-02; never approve/post; idempotent |
| `GET /api/migrations/:id/pks-preflight` | local summary + local-only exceptions + review acknowledgements + ON-03 blocking count |
| `POST /api/migrations/:id/pks-preflight/review` | body `{note?}` → record owner/accountant acknowledgement on local sidecar; never posts |
| `GET /api/migrations/:id/pks-preflight/report?format=md\|json` | sanitized aggregate report download |
| Existing ON-03 endpoints | `POST /api/migrations/:id/backup`, `PATCH /api/migrations/:id/reconciliation`, `POST /api/migrations/:id/approve`, `GET /api/migrations/:id/report`, etc. — approval is now additionally gated on both PKS review roles |

Committed actual evidence: [`docs/validation/pks-on04/actual-backup-2026-12-21/`](../validation/pks-on04/actual-backup-2026-12-21/); technical validation write-up: [`docs/validation/pks-on04-preflight.md`](../validation/pks-on04-preflight.md).
