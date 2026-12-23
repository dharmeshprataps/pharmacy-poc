# SYS-07 optional mobile owner reports and sync status — verification evidence (task-127)

Status: implemented on branch `feat/mobile-owner-reports` (base main `749fda0`, after #143 SYS-02 UX); **#77 stays In
Progress** until real-phone/LAN/hardware acceptance and owner sign-off. This file records what was
run locally and what was not.

Operator guide: [docs/operations/MOBILE-OWNER-REPORTS.md](../operations/MOBILE-OWNER-REPORTS.md).

## Environment

- macOS (Darwin, arm64), Node v26.8.1, built-in `node:sqlite`, local filesystem; synthetic seeded
  store/users/products; no internet or cloud calls.
- Base: main `749fda0` (after #131 v16 MD-06, #132 v17 EXP-05, #135 v18 POS-11, #134 v19 MD-05 and #143 SYS-02 UX); branch adds **migration v20 `mobile_owner_reports_access`** (final wave-2 slot after v19, renumbered from branch-local v16; v1–v19 untouched), `report.mobile` (owner-only permission),
  mobile service/routes, `/m` phone page, Settings → Mobile reports panel, tests, docs.
- Phone evidence: a separate **390×844 Chromium browser context with no desktop session** opening
  `/m` on the local server — not a real phone. Desktop evidence at 1366×768 and 1024×768.

## Commands and results (at this branch head)

| Check | Command | Result |
| --- | --- | --- |
| Typecheck | `npm run typecheck` | clean (exit 0) |
| Unit — SYS-07 permission/contract guards | `npx vitest run tests/unit/mobile-reports.test.ts` | **4 passed** |
| Integration — pairing/token/RBAC/snapshot/sync/revocation | `npx vitest run tests/integration/mobile-reports.test.ts` | **3 passed** |
| Migration integrity incl. v20 | `npx vitest run tests/unit/migrations.test.ts tests/integration/migrations.test.ts` | **22 passed** (fresh DB, v5→v20 upgrade, v14→v15…v20, v19→v20 dedicated upgrade, v20 tables/indexes, name/contiguity guards; backup schema 20 test also passes) |
| Unit + integration (full) | `npx vitest run --maxWorkers=2` | **60 files / 538 tests** at the final v20 head synced with `749fda0`; main `749fda0` baseline 58 files / 531 tests; this slice +2 files / +7 tests and extends migration/backup expectations for v20. On the shared host under concurrent load, `--maxWorkers=2` runs each had 2–3 **unrelated existing** specs fail with login-401/parse/socket errors (`catalog`, `claims`, `reports`, `purchasing`, `accounting`, `desktop-ocr`), each passing on immediate isolated rerun (35/35, 22/22, 22/22); no SYS-07 assertion failed. CI `verify` at the PR head is authoritative. |
| Build | `npm run build` | Vite client + `dist/server.mjs` built |
| Playwright — SYS-07 UI | `PHARMACY_E2E_PORT=4373 npx playwright test tests/e2e/ui-mobile-reports.spec.ts` | **2 passed** (pair→snapshot→offline stale→reconnect→revoke; unavailable/no-cache, non-owner, 1024) |
| Playwright — full | `PHARMACY_E2E_PORT=4377 npx playwright test` | **99 passed** (2.3m; 22 spec files, incl. the new `ui-mobile-reports.spec.ts` with 2 SYS-07 journeys plus all merged wave-2 and SYS-02 pilot journeys; an orphan node server on port 4323 was killed before the clean rerun) |
| Screenshot capture | `node scripts/capture-ui-mobile-reports.mjs …` + `node scripts/agent-screens.mjs manifest --pr <N>` | **12 real captures at the final v20 code head synced with 749fda0** (fresh seeded server schema v20, synthetic sale + verified external backup + applied config update, 390×844 phone context); manifest validates at the final head; conductor approval pending at final head |

Shared-host note: under high parallel agent load, the default high-parallelism `npm test` can show
an unrelated existing spec failing by `ETIMEDOUT` / socket hang up / login 401 (seen in earlier
slices on `suppliers`, `customers`, `reports`, `sales`, `catalog`, `ledger`, `backup-reliability`,
`inventory`, `ocr-review`, `purchasing`). Each such spec passes on immediate isolated rerun; no
SYS-07 assertion failed in any run; **CI `verify` at the PR head is authoritative**.

## Acceptance mapping (#77 / SYS-07)

| Acceptance / scope item | Evidence |
| --- | --- |
| Owner views correct snapshot with timestamp | `tests/integration/mobile-reports.test.ts`: seeded store + posted cash sale; mobile snapshot (bearer token) `sales.count/totalPaise/grossPaise/taxPaise`, `collections.totalPaise`, dues, `stock` lots/saleable qty/value/quarantine, pending counts, expiry counts are asserted **equal to the desktop `GET /api/reports/dashboard` + `GET /api/reports/inventory`** for the same store/date; `store` identity/name; `generatedAt` ISO, `asOf`, `businessDate`; `sync` last backup/last update; `GET /api/mobile/devices` shows `lastSyncedAt`. E2E compares the rendered `mobile-sales-total`, `mobile-pending-acks`, stock value and store name/date against the desktop reports API, and asserts “Last successful sync” + snapshot generated + app/schema. Screens `mobile-phone-snapshot-390`, `mobile-phone-sync-390`. |
| Revoked user / access control (owner-only, store identity, role access) | Integration: cashier/pharmacist/accountant/stock clerk get 403 on pairing, device list, snapshot; anon 401; pairing/list/revoke owner-only. Revoked token → `401 MOBILE_ACCESS_REVOKED` while another paired phone still reads; revoke is idempotent, audited, unknown device 404. Expired token (12 h) → `401 MOBILE_ACCESS_EXPIRED`; pairing code expired (5 min) → `410 MOBILE_PAIRING_EXPIRED`; single-use → `409 MOBILE_PAIRING_USED`; invalid/malformed → 400/401; deactivated owner → token `403 MOBILE_ACCESS_FORBIDDEN` and owner session 401; owner demoted (role removed) → token 403 and pairing exchange 403. Token/code stored only as domain-separated sha256 hashes; plaintext never in DB; store-bound token; phone store-id guard. E2E: revoke → phone shows access-ended, cached snapshot cleared (localStorage null), no metrics; cashier has no Mobile reports tab, `/m` access-ended, API 403. Screens `mobile-phone-revoked-390`, `mobile-phone-forbidden-390`, `mobile-cashier-settings-1366`. |
| Disconnect network → show stale/unavailable state without fabricated current metrics | E2E: after pairing, the phone’s snapshot endpoint is aborted; Refresh keeps the saved snapshot with an amber **“Offline — showing the last saved snapshot, which may be stale”** banner, unchanged last-sync timestamp, `Stale · offline` pill, and the text “not live”; the saved values are unchanged, no new “current” numbers. A fresh phone context with **no cache** and the endpoint unreachable shows **“Unavailable offline / No saved snapshot on this phone”** with no metrics/numbers at all; once reachable it goes to the pairing screen (still no metrics). A page left open >5 min with a successful fetch is marked **Stale**. Screens `mobile-phone-offline-stale-390`, `mobile-phone-unavailable-390`. |
| Reconnecting updates view with no duplicate business records | E2E: after unroute + Refresh, status returns to Live, totals equal the desktop reports; dashboard `sales.count/totalPaise` unchanged before/after offline+reconnect and after a second refresh; no duplicate records. Integration: snapshot GET writes **no** `sales`/`sale_lines`/`stock_movements`/`payments`/`audit_events` rows (counts identical), only the token’s `last_used_at`/`last_synced_at`; a second sale then refresh shows count 2 / summed total, DB sales count +1 only. Repeated snapshot reads never duplicate. There is no mobile write route; bearer token POSTs to `/api/sales`, `/api/backups`, `/api/mobile/pairing` are 401 and POST `/api/mobile/reports/snapshot` is rejected (401/404). |
| Daily sales, collections, stock and outstanding summaries | Snapshot blocks verified against the desktop reports: `sales` (gross/discount/taxable/tax/total/COGS/count), `collections` (confirmed tenders + customer payments; credit/pending digital excluded), `dues` (supplier + customer totals, parties, as-of date, reconciliation flags), `stock` (lots, qty, cost value, saleable qty/value, quarantined, SKU count), `pending` (variance acknowledgements, pending digital count/amount, open shortages, open claims, expired / expiring-30 lots, open shift). Screens show sales ₹30.00 from a real synthetic cash sale, stock ₹19.74, collections ₹30.00, dues/pending truthfully. |
| Sync status: last backup / last update / as-of / freshness | Integration: before backup → `configured:false, lastSuccessAt:null` (no fabricated success); after backup configured + `POST /api/backups` verified → `lastSuccessAt`, `lastSuccessKind='manual'`, `ok:true`; after a real signed SYS-15 configuration update applied → `sync.update.lastAppliedPackage = {packageId, packageVersion, toSchemaVersion}`, `lastAppliedAt = appliedAt`, schema 20, no pending/failed/rejected flags; business totals unchanged. Snapshot carries `asOf`, `businessDate`, `generatedAt`, `dataThrough` (latest sales/stock/payment timestamp), backup warnings/pending restore, pending/active update, app/schema version. E2E asserts the sync card text + last-sync timestamp; captures show a verified backup (external “One Touch” volume) and an applied update. |
| Reads reuse dashboard/reports/backup/update (not a second calculation) | `getMobileSnapshot` calls `dashboardReport`, `inventoryReport`, `getBackupStatus`, `getUpdateStatus`; integration asserts exact equality of every mobile block to the desktop report responses and update/backup state. |
| Permissions/validation enforced at the authoritative boundary | Service `assertPermission('report.mobile')` on pairing/list/revoke/snapshot; owner-only permission added to `src/shared/permissions.ts` (unit guard); non-owner denied at route/service before body/data (403); anonymous 401. Snapshot date validation: earlier date works (`2026-12-21` → count 0), invalid (`2026-02-30`) → 400, future → 400 `INVALID_DATE`. |
| **Architect-required (task-140): bearer context is truly read-only + permission intersection** | `MOBILE_READ_PERMISSIONS` is now exactly `{report.mobile, report.dashboard, report.financial, report.inventory}` — **`updates.apply` was removed**. Update sync status is read via the new read-only `getUpdateStatusForReport(ctx)` (guarded by `report.mobile`/`report.dashboard`), while `getUpdateStatus(ctx)` and every `/api/updates/*` route still require `updates.apply` + owner session and never accept a bearer token (bearer GET `/api/updates/status`, POST `/api/updates/preflight`, POST `/api/updates/apply` → 401 in integration; owner session GET status → 200). Added canonical `READ_ONLY_PERMISSIONS` + `isReadOnlyPermission()` classification; unit tests derive the mobile check from that classification ("any permission not classified read-only must be absent") and explicitly assert `updates.apply`, `backup.manage`, `sale.create`, `purchase.post`, `payment.manage`, `inventory.adjust`, `store.manage`, `users.manage`, `device.manage`, `report.export`, … are absent. `mobilePermissionsForOwner(ownerEffective)` now builds token permissions as the **intersection** of the owner's current effective permissions with the read-only allow-list (empty if `report.mobile` is missing; never adds anything the owner lacks; unit tests cover full owner, missing `report.financial`, minimal `report.mobile`-only role, extra mutating perms ignored); `mobileContextFromToken` uses it. Integration asserts the resolved bearer context's permissions equal only `MOBILE_READ_PERMISSIONS` and contain no mutating permission, and that the snapshot still returns current update sync status including `lastRejectedAt`, `pendingUpdate`, `activeJob`, last applied package and app/schema. |
| Persisted state / migration / restart / seed | Migration **v20** creates only `mobile_pairing_challenges` + `mobile_access_tokens` and indexes; v1–v19 untouched; migration tests cover fresh DB, v5→v20, v14→v15…v20, v19→v20, contiguity/unique names, rerun no-op. No seed change needed (accounts/catalogue from existing synthetic seed); no reset of business data by SYS-07. Tokens/pairing rows persist across requests/restarts; expiry/revocation are time/persisted-state based. A pending update/restore and last backup/update are read from existing persisted state. |
| Honest limits / unavailable behaviour | No metric is synthesised when data is unavailable; the UI states plain-language limits (no cloud/resumable sync, no writes, no PWA cold reload, plain HTTP LAN, unencrypted browser cache, no pairing rate limiter, owner-only, caching on lost phone). Backed by docs and asserted unavailability/no-metrics E2E. |

## What is intentionally NOT verified / gaps

- **Real phone hardware / real LAN / Windows**: automated evidence is macOS + desktop Chromium at
  390×844; Android/iOS browser behaviour, real Wi-Fi phone, Windows firewall/Defender prompt,
  `PHARMACY_HOST=0.0.0.0` bind on Windows, slow/low-end phone performance/memory and battery are
  not measured. No native mobile app; responsive web page only.
- **SYS-18 cloud/snapshot sync is not implemented**: no cloud upload, resumable encrypted sync,
  push notifications, remote wipe or multi-device aggregation. “Sync” is the phone fetching the
  shop PC’s local snapshot. SYS-18 remains an open requirement.
- **No PWA/service worker**: a cold reload with the shop PC switched off cannot load the app shell
  (the in-page cached snapshot covers a connection drop while the page stays open; browser
  bfcache may help). Not installable; no offline cold start.
- **Transport/cache security limits**: plain HTTP on the local network (no TLS); the last snapshot
  + token are in browser `localStorage` (unencrypted at rest; phone lock/PIN assumed); a lost
  offline phone cannot be remotely wiped; already-viewed data cannot be recalled. Tokens are
  bearer secrets until expiry (12 h) or revocation.
- **No explicit pairing brute-force rate limiter**: 8-character (~40-bit) single-use code with
  5-min TTL, LAN-only exposure, audit; not intended for hostile LAN/public internet exposure.
- **Owner-only, fixed scope**: no delegated accountant/pharmacist viewer, no per-phone PIN beyond
  the pairing code, no push/QR pairing, no mobile write/acknowledgement actions, no filters beyond
  one business date, no charts/trends/PDF export, no multi-store roll-up.
- **Synchronous snapshot**: computes dashboard + inventory reports + backup/update status on each
  request; no precomputed/cached server-side snapshot; large data sets/HDD could be slow (not
  benchmarked; no 4 GB/HDD measurement).
- **Backup/update status is as-of snapshot time** (reused honest status, including warnings/pending
  flags); the phone cannot repair or trigger backup/update. A cached snapshot can show older
  status until refreshed.
- **Migration v20 is the final wave-2 slot** after MD-05 v19 (renumbered from the branch-local v16 placeholder; #131 v16, #132 v17, #135 v18, #134 v19 unchanged); the next wave starts at v21 — renumber tests/docs/capture if another branch takes v21 first.
- **#77 remains In Progress** in the issue tracker pending owner acceptance and real device/hardware
  evidence.

## Screenshot manifest (12 screens, real captures)

`docs/agent-ops/screens/pr-<N>/manifest.json` — capture script `scripts/capture-ui-mobile-reports.mjs`
against a freshly seeded demo server (schema v20), synthetic sale (₹30.00) + verified external
backup + applied synthetic configuration update, then the real `/m` page in a separate 390×844
phone context (no desktop session) and owner/cashier desktop contexts:

| Screen id | Route | Viewport |
| --- | --- | --- |
| mobile-settings-ready-1366 | /settings → Mobile reports | 1366×768 |
| mobile-settings-pairing-code-1366 | /settings → Mobile reports | 1366×768 |
| mobile-phone-pair-390 | /m (unpaired) | 390×844 |
| mobile-phone-snapshot-390 | /m (live snapshot) | 390×844 |
| mobile-phone-sync-390 | /m (sync card) | 390×844 |
| mobile-settings-paired-1366 | /settings → Mobile reports | 1366×768 |
| mobile-settings-paired-1024 | /settings → Mobile reports | 1024×768 |
| mobile-phone-offline-stale-390 | /m (offline stale cache) | 390×844 |
| mobile-phone-unavailable-390 | /m (no cache + unreachable) | 390×844 |
| mobile-phone-revoked-390 | /m (access ended after revoke) | 390×844 |
| mobile-cashier-settings-1366 | /settings (cashier, no tab) | 1366×768 |
| mobile-phone-forbidden-390 | /m (cashier, 403) | 1366×768 |

Note: the last screen is a 1366×768 browser capture of a non-owner opening `/m` (the access-ended
card is intentionally small); the phone is 390×844 for the paired/normal/offline/revoked states.
