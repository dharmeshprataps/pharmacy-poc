# Optional mobile owner reports and sync status (SYS-07)

Status: **implemented and locally verified** on macOS (Node 26.8.1) — real phone / LAN / Windows
acceptance and owner sign-off are still pending, so **#77 stays In Progress**. PR: task-127.
Related: **SYS-01** permissions/store isolation, **RPT-01** owner dashboard, **SYS-14** backup status,
**SYS-15** offline update status. **SYS-18** (optional encrypted cloud backup / resumable owner
snapshot sync) is a separate, still-unimplemented requirement — this slice is local-network only.

This is the operator guide and technical contract for the optional **read-only owner snapshot on a
phone** at `/m`, paired from the shop PC and served directly by it over the local network. There is
no cloud account, no internet dependency, no push service and **no write path from the phone**.

---

## 1. What the owner sees on the phone (read-only snapshot)

`GET /api/mobile/reports/snapshot?date=YYYY-MM-DD` returns schema `pharmacy-mobile-owner-snapshot`
v1. The default date is the store business date; `date` may be an earlier real ISO date but not a
future date (`INVALID_DATE`).

| Block | Contents | Source (reused, not recalculated) |
| --- | --- | --- |
| `store` | Store id, code, name, state code, GSTIN, business date | dashboard report + store row |
| `sales` | Posted bills for the date: count, gross, discount, taxable, tax, invoice total, COGS (paise) | `dashboardReport` (`sales` block) |
| `collections` | Confirmed cash/UPI/card tender collections + customer receipts for the date; pending digital and credit are **not** count as collected | `dashboardReport` |
| `dues` | Customer and supplier outstanding as-of the selected date, parties with dues, reconciliation flag | `dashboardReport` (finance ledger helper) |
| `stock` | Lots, total qty/cost value, **saleable** qty/value, quarantined qty/value, SKU count as-of the date | `inventoryReport` totals |
| `pending` | Owner variance acknowledgements pending, pending digital (count/amount, excluded from collections), open shortages, open claims, expired lots, expiring-within-30 lots, open shift | `dashboardReport` |
| `sync` | Last successful backup, last backup failure, backup configured/ok/warnings, pending restore, last applied update + package, app/schema version, pending/active update, latest local record timestamp (`dataThrough`), as-of/business date | `getBackupStatus` (SYS-14) and `getUpdateStatus` (SYS-15) |
| `access` | `mobile-token` or `owner-session`, token label, expiry, last sync/use times | token row / session |
| meta | `schema`, `schemaVersion: 1`, `readOnly: true`, `generatedAt`, `asOf`, `businessDate`, `currency: 'INR'`, `readOnlyNotice` | — |

All amounts are **integer paise**; quantities are **exact base units**. The phone uses the same
authoritative service functions as the desktop dashboard and inventory report, so totals are
identical — not a second mobile-only calculation. `generatedAt` is the snapshot timestamp
(server clock); `asOf` is the selected business/date; `dataThrough` is the latest local record
timestamp among sales, stock movements and payments.

`GET /api/mobile/reports/snapshot` is the **only route that accepts a mobile token**, and it
only reads. The only state it writes is the paired token's `last_used_at` / `last_synced_at` sync
telemetry (no sale, stock, ledger, audit, backup or settings row). A mobile token cannot call
`POST /api/sales`, `/api/backups`, `/api/mobile/pairing` or any other management route (there is no
bearer-authenticated write route at all).

## 2. Access, pairing and revocation

The mobile view is **owner-only** via the new permission **`report.mobile`** (owner baseline; no
other role holds it — additive owner+pharmacist still has it). The same permission guards pairing
creation, device listing, revocation and the snapshot; non-owner sessions get 403; anonymous gets
401. UI hiding is not the boundary.

### Pairing (short-lived single-use code → read-only bearer token)

1. **Owner desktop**: Settings → **Mobile reports** → *Generate pairing code*. The server creates an
   8-character code from a 32-symbol alphabet (no I/O/0/1), valid for **5 minutes**, single-use.
   Only `sha256('pharmacy-mobile-pair:' + code)` is stored in `mobile_pairing_challenges`; the
   plaintext is shown once on the desktop (with countdown and the phone URL) and audited
   (`mobile.pairing.created`).
2. **Phone**: open `/m` on the same local Wi-Fi, enter the code and a device name → `POST
   /api/mobile/pair` (public, code-only, CSRF-exempt like `/api/devices/pair`; no session/cookie
   authority). The server checks the hash, unused, ≤5 min, and that the owner who created the code
   is still an active owner with `report.mobile` (`MOBILE_PAIRING_FORBIDDEN` otherwise).
3. The phone receives a token `phmob_<32 random bytes base64url>` **once**; only
   `sha256('pharmacy-mobile-token:' + token)` is stored (`mobile_access_tokens`). Token TTL is
   **12 hours** from pairing. It is bound to the code's store (`store_id`).
4. The desktop lists paired phones with label, paired time, last successful sync, expiry and
   status (Active / Expired / Revoked). Revoke (`POST /api/mobile/devices/:id/revoke`) sets
   `revoked_at` immediately (idempotent, audited `mobile.revoked`); the phone's next request gets
   `401 MOBILE_ACCESS_REVOKED`.

The code is single-use (`MOBILE_PAIRING_USED`), expires after 5 minutes
(`MOBILE_PAIRING_EXPIRED`), and a malformed/unknown code returns `MOBILE_PAIRING_INVALID`. Codes
are reused only after a fresh generate; there is no way to list or recover a plaintext code/token.

### Token validity (checked on every snapshot read)

- Unknown/tampered token → `401 MOBILE_ACCESS_INVALID`; revoked → `401 MOBILE_ACCESS_REVOKED`;
  expired → `401 MOBILE_ACCESS_EXPIRED`; empty bearer → no snapshot.
- The token acts as its creating owner, but with a **narrow read-only permission set intersected
  with the owner's current effective permissions** and only via the snapshot GET. The mobile
  allow-list is `{report.mobile, report.dashboard, report.financial, report.inventory}` — every
  entry is in the canonical `READ_ONLY_PERMISSIONS` classification (`src/shared/permissions.ts`)
  and **no mutating permission is ever present** (`updates.apply`, `backup.manage`, `sale.create`,
  `payment.manage`, `inventory.adjust`, `store.manage`, `catalog.manage`, … are absent). The token
  context is built as `mobilePermissionsForOwner(permissionsForRoles(ownerRoles))` — if a report
  permission is removed from the owner's effective roles, the token loses it on the next request;
  the token never carries anything the owner no longer has. If the owner account is deactivated,
  removed from the store, or loses the owner role/`report.mobile` (demotion), the token is refused
  with `403 MOBILE_ACCESS_FORBIDDEN` — immediate, no restart. The owner session itself is also
  invalidated (deactivated user → 401; demoted user → 403 on the snapshot).
- **Update sync status is read through a read-only SYS-15 helper**, not by granting `updates.apply`:
  `getUpdateStatus(ctx)` (used by `/api/updates/*`) still requires the mutating `updates.apply`;
  the snapshot calls `getUpdateStatusForReport(ctx)`, guarded by `report.mobile`/`report.dashboard`,
  which exposes the same composed status view read-only and cannot preflight/apply/recover. A
  phone bearer token is not accepted by `/api/updates/*` (GET status / preflight / apply → 401);
  those routes keep requiring an owner session with `updates.apply`.
- Store identity: the snapshot only contains the token's store; the phone also caches its paired
  `storeId` and refuses/clears a snapshot from another store (`STORE_MISMATCH`). There is no
  cross-store aggregation.
- **No explicit pairing brute-force rate limiter** in this slice: protection is the ~40-bit
  8-character code, 5-minute TTL, single-use, LAN-only exposure and an audit trail. Do not expose
  the app to the public internet (see limits).

## 3. Mobile page `/m`

`/m` is a standalone, mobile-first page (no desktop shell) and works without login when paired:

- **Unpaired**: pairing screen (“Pair this phone”) asking for the code + a name; it explains where
  the owner generates the code. An invalid/expired/used code shows the stable error message.
- **Paired**: the snapshot, with a status pill **Live snapshot / Stale / Stale · offline**:
  - **Last successful sync** — when this phone last successfully fetched a snapshot (local time);
    also stored server-side as `last_synced_at` and shown on the desktop.
  - **Snapshot generated** (server time), data **as of** the selected business date, **data
    through** latest local record, **last successful backup**, **last applied update**, app/schema
    version, pending restore/update warnings.
  - KPI cards: sales today (bills, gross), collections, outstanding dues (customer + supplier),
    saleable stock value/qty, pending acknowledgements; details for sales/collections, dues/stock/
    action queues and backup/update/freshness.
  - Snapshot date selector (earlier dates allowed; future blocked). Changing the date re-fetches;
    no data is modified.
  - **Refresh** button; **Forget this device & clear cache** (clears token + cached snapshot); link
    for owner sign-in on the PC.

### Offline / stale / unavailable behaviour (honest freshness)

- The last successful snapshot is cached in this browser's `localStorage` under
  `pharmacy.mobile.owner.v1` (token included while paired).
- **Refresh/network failure with a cached snapshot** → keep showing exactly that saved snapshot,
  with an amber banner *“Offline — showing the last saved snapshot, which may be stale”*, the
  unchanged last-sync timestamp and a **Stale · offline** pill. It states the numbers are not live.
  **No new/fabricated “current” numbers are shown.**
- **No cached snapshot and unreachable server** → *“Unavailable offline — No saved snapshot on this
  phone”* with a retry button and **no metrics at all**.
- **Successful fetch but cache older than 5 minutes** (page kept open) → **Stale** pill + banner
  asking to refresh.
- **Reconnect & refresh** → replaces the snapshot with the fresh authoritative numbers; because
  the view is read-only, this never creates/duplicates business records (verified: repeated
  refreshes leave `sales`/`stock_movements`/`audit_events` counts unchanged and totals equal).
- **401/403 on refresh** (revoked, expired, deactivated/demoted owner, non-owner) → the page
  **clears the token and cached snapshot** and shows the access-ended card (`MOBILE_ACCESS_*`
  code, “Pair again”), never old metrics.

### Cold reload without the shop PC

The app shell (`/m` page JS/CSS) is served by the shop PC; there is **no service worker/PWA
offline shell** in this slice. A cold reload with the PC unreachable fails at the browser level —
the in-page stale cache covers a dropped connection while the page is open (or the page is
re-opened from the back/forward cache). This is an explicit limit, not a claimed PWA.

## 4. Desktop panel: Settings → Mobile reports (owner)

- Shows what the phone can see, access/security rules, the local URL to type on the phone and an
  **Open mobile view** link (on this PC `/m` uses the owner session directly — no pairing needed).
- **Generate pairing code**: large 8-character code with live countdown (5 min), the exact
  `http://<lan-ip>:<port>/m` URL and “single use” note. Generating again creates an additional
  code; old codes cannot be reused after use/expiry.
- **Paired phones** table: phone label, paired time/by, last successful sync, token expiry,
  status (Active/Expired/Revoked), and **Revoke** (immediate, idempotent). “Last phone sync” at the
  top. Pending challenges count is returned by the API (`pendingPairings`).
- Local URL uses the existing host pairing info (`GET /api/devices/pairing-info`): by default the
  server binds `127.0.0.1` only. For a real phone, start the app with **`PHARMACY_HOST=0.0.0.0`**
  (or a LAN IP) and use the recommended LAN URL; the panel shows the existing restart warning
  when the PC is loopback-only.
- Limits/security note is shown on the panel: no cloud, plain HTTP on local network, cached copy on
  the phone, device lock/PIN, revoke if lost.

### Operator steps

1. On the shop PC: choose a backup passphrase/destination (Settings → Backup & restore) and,
   ideally, run/verify a backup and apply any pending offline update → the phone sync card then
   shows real last-backup/last-update evidence.
2. Start with LAN access: `PHARMACY_HOST=0.0.0.0 PHARMACY_PORT=4310` (default port 4310). Allow the
   port through the Windows firewall for the private network.
3. Owner: Settings → **Mobile reports** → *Generate pairing code*.
4. Phone (same Wi-Fi): open the shown URL (`http://<pc-ip>:4310/m`), type the code + a name, tap
   **Pair & view snapshot**.
5. Review sales/collections/dues/stock/pending + last backup/update/sync. Use **Refresh** before
   relying on figures; treat an offline/stale banner as “not current”.
6. To revoke: desktop Settings → Mobile reports → **Revoke** (or deactivate/demote the owner).
   On the phone, **Forget this device & clear cache** removes the token + cached snapshot locally.
7. If the phone is lost: revoke on the desktop; the next phone request fails and clears its cache.
   Note that data already displayed/cached on an offline lost phone cannot be remotely erased.

## 5. Sync-status definitions (what “fresh” means)

| Label | Meaning |
| --- | --- |
| **Last successful sync** | When this phone last successfully fetched a snapshot. Phone stores it locally at fetch time; server stores `mobile_access_tokens.last_synced_at` (and `last_used_at`) and shows it in the desktop list. It is *not* a cloud upload/sync. |
| **Snapshot generated** | Server `now` when the snapshot was built (`generatedAt`). |
| **As of** | Selected business date for sales/collections and as-of date for dues, stock and expiry queues. |
| **Data through** | Latest `created_at` among sales, stock movements and payments in the store at snapshot time. |
| **Last successful backup** | Latest `backups` run with status `verified` (SYS-14): time, kind (`manual`/`daily`/`hourly`/`pre-update`/…), age; `ok`/warnings, last failure code/time, pending restore, schedule. |
| **Last applied update** | Latest applied SYS-15 offline update job: package id/version, applied time, schema target, plus app version/current schema and pending/active/failed/rejected flags. |
| **Live / Stale / Stale · offline** | Client freshness: Live = this page's last fetch succeeded and the last sync is <5 minutes old; Stale = successful but older than 5 min; Stale · offline = the last refresh could not reach the shop PC, so the saved snapshot is shown with a warning. Unavailable = no saved snapshot and no connection (no numbers). |

“Sync” here is deliberately local-only: the phone pulls from the shop PC; nothing is uploaded to a
cloud, and there is no background push. The shop PC remains the authoritative system; mobile
availability does not depend on the internet and never blocks billing/stock operations on the PC.

## 6. API reference

All under `/api`; JSON; session routes need the owner session cookie + CSRF for mutations (except
the public pair route). `Cache-Control: no-store` on mobile responses.

| Method & path | Auth | Purpose |
| --- | --- | --- |
| `POST /mobile/pairing` | owner session + CSRF + `report.mobile` | Create 8-char single-use code (5 min). Returns `challengeId, code, expiresAt, ttlSeconds, path:'/m', mobileUrl, loopbackUrl, lanReachable, needsRestart, warning, restartHint, storeId, storeName`. |
| `POST /mobile/pair` | public, code only (CSRF-exempt) | Body `{code, label?}`. Exchanges a valid unused unexpired code for `{token, tokenId, storeId, storeName, label, createdAt, expiresAt, path}` — token shown once. |
| `GET /mobile/devices` | owner session + `report.mobile` | `{items:[{id,label,storeId,createdAt,createdBy,createdByName,expiresAt,lastUsedAt,lastSyncedAt,revokedAt,revokedBy,revokedByName,active,expired}], pendingPairings, lastSyncedAt, generatedAt, tokenTtlSeconds, pairingCodeTtlSeconds}`. No token/code plaintext or hash. |
| `POST /mobile/devices/:id/revoke` | owner session + CSRF + `report.mobile` | Immediate idempotent revocation; returns the public device. Audited `mobile.revoked`. |
| `GET /mobile/reports/snapshot?date=` | **mobile Bearer `phmob_…`** or owner session (`report.mobile`) | Read-only snapshot + sync status (schema above). Sets token `last_used_at`/`last_synced_at` on a bearer read. |

Stable error codes: `MOBILE_PAIRING_INVALID` 400, `MOBILE_PAIRING_USED` 409, `MOBILE_PAIRING_EXPIRED`
410, `MOBILE_PAIRING_FORBIDDEN` 403, `MOBILE_PAIRING_CODE_GENERATION_FAILED` 500,
`MOBILE_ACCESS_INVALID` 401, `MOBILE_ACCESS_REVOKED` 401, `MOBILE_ACCESS_EXPIRED` 401,
`MOBILE_ACCESS_FORBIDDEN` 403, `INVALID_DATE` 400, `VALIDATION_ERROR` 400, `FORBIDDEN` 403 for
non-owner sessions, `UNAUTHENTICATED` 401 for an unpaired/anonymous snapshot request, `NOT_FOUND`
for revoking an unknown device. Error bodies follow the normal `{error:{code,message,details?,requestId}}`.

Example (owner desktop generates, phone pairs, phone reads):

```bash
BASE=http://127.0.0.1:4310
# owner login (cookie jar + csrf from response body), then:
curl -s -b /tmp/cookies -H "X-CSRF-Token: $CSRF" -H 'Content-Type: application/json' -d '{}' \
  "$BASE/api/mobile/pairing"
# → { code: "ABCD2345", mobileUrl: "http://192.168.1.20:4310/m", expiresAt: "..." }

# phone (no cookies):
curl -s -H 'Content-Type: application/json' -d '{"code":"ABCD2345","label":"Owner phone"}' \
  "$BASE/api/mobile/pair"
# → { token: "phmob_…", tokenId: "…", storeId: "…", expiresAt: "..." }

curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/mobile/reports/snapshot"
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/mobile/reports/snapshot?date=2026-12-21"
```

## 7. State and implementation map

| Path / table | Purpose |
| --- | --- |
| `mobile_pairing_challenges` (migration **v16**) | Short-lived pairing codes: store, `code_hash` unique, `expires_at`, `used_at`, `token_id`, `created_by`, `created_at`. No plaintext. |
| `mobile_access_tokens` (v20) | Read-only phone pairings: store, `token_hash` unique, label, creator, timestamps, `expires_at`, `last_used_at`, `last_synced_at` (only sync telemetry), `revoked_at`, `revoked_by`, `pairing_challenge_id`. |
| `audit_events` | `mobile.pairing.created`, `mobile.paired`, `mobile.revoked` (actor = owner; metadata label/expiry/challenge; no token/code). Snapshot GET does not write audit/business rows. |
| `src/server/services/mobile-reports.ts` | Pairing/token lifecycle, revocation, `mobileContextFromToken` (read-only context = read-only allow-list ∩ owner's current effective permissions via `mobilePermissionsForOwner`), `getMobileSnapshot` reusing dashboard/inventory/backup/`getUpdateStatusForReport`, `recordMobileSync`. |
| `src/server/routes/mobile-reports.ts` | `/api/mobile/*` routes; GET snapshot bearer-or-owner-session; `Cache-Control: no-store`. |
| `src/server/app.ts` | Mounts mobile router; `/api/mobile/pair` CSRF-exempt like `/api/devices/pair`. |
| `src/shared/permissions.ts` | Adds owner-only `report.mobile` and the canonical `READ_ONLY_PERMISSIONS` / `isReadOnlyPermission` classification used by the mobile bearer contract and tests. |
| `src/server/migrations.ts` | **v20 `mobile_owner_reports_access`** — final wave-2 slot after MD-05 v19 (renumbered from branch-local v16; v1–v19 untouched; #131 v16, #132 v17, #135 v18, #134 v19). |
| `src/client/pages/MobileOwnerPage.tsx` | Standalone `/m` page (no shell): pair, snapshot, date, sync card, stale/offline/unavailable/revoked states, forget; localStorage cache key `pharmacy.mobile.owner.v1`. |
| `src/client/pages/MobileReportsPanel.tsx`, `SettingsPage.tsx`, `App.tsx`, `styles.css` | Settings → Mobile reports (owner tab, code/URL, paired phones/revoke); `/m` route handling; mobile-first CSS. |
| `scripts/capture-ui-mobile-reports.mjs` | Real capture script for the 12 SYS-07 screens. |
| `tests/unit/mobile-reports.test.ts`, `tests/integration/mobile-reports.test.ts`, `tests/e2e/ui-mobile-reports.spec.ts`, migration/permission tests | Permission/contract guards; pairing/token/RBAC/expiry/revocation/deactivation/demotion; snapshot = desktop reports; sync status after backup + applied update; read-only/no duplicates; offline stale/unavailable; UI + 390×844/1024; v20 migration upgrades (fresh, v5→v20, v19→v20). |

## 8. Honest limits and pending acceptance (#77 stays In Progress)

- **Local only; no cloud / resumable sync.** SYS-18 (optional encrypted cloud backup / resumable
  owner snapshot sync) is not implemented here and is not claimed. There is no upload, no account,
  no push notification, no remote wipe and no multi-device merge. “Sync” = phone fetches the shop
  PC snapshot on the local network.
- **Real phone / LAN / Windows hardware not tested.** Automated evidence is macOS + desktop
  Chromium at 390×844/1024/1366 against loopback. Real Android/iOS browser behaviour, Wi-Fi
  roaming/latency, a real LAN firewall/Windows Defender prompt, `PHARMACY_HOST=0.0.0.0` bind on
  Windows, low-end phone memory/speed and battery are **not** verified. No Android/iOS native app;
  it is a responsive web page.
- **No offline cold reload / no service worker.** Cached snapshot keeps the page useful if the
  connection drops while open; reloading with the shop PC off needs the PC back (app shell is
  served by the PC). Not a PWA installable app.
- **Plain HTTP on the LAN.** No TLS in this POC; use only on a trusted private network and do not
  expose the port to the internet. Anyone on that network who obtains a token/code could read the
  snapshot until expiry/revocation (tokens are bearer secrets; stored hashed server-side).
- **Phone cached copy is not encrypted.** The last snapshot + token live in browser
  `localStorage`; anyone with the unlocked phone/browser can read them. Protection = phone
  lock/PIN, short token TTL (12h), immediate revoke, Forget this device, and clearing site data.
  A lost offline phone cannot be remotely wiped; already-displayed data cannot be un-seen.
- **No explicit brute-force rate limiter for pairing codes** (see §2): ~40-bit single-use 5-min
  code + LAN-only + audit; not hardened for hostile LANs or public exposure.
- **Owner-only; no delegated viewers or per-phone PIN.** Only users holding the owner role (and
  `report.mobile`) can pair/list/revoke/read; no accountant/pharmacist mobile read is granted in
  this slice. Pairing is code-based (not QR), no per-device PIN beyond the pairing code.
- **Snapshot is a synchronous read** of the existing dashboard + inventory reports + backup/update
  status on the request; it can be slower on a very large dataset (no precomputed cache/materialised
  view). The phone cannot filter arbitrary reports or export; it has one date and curated blocks.
- **Desktop writes stay authoritative; the phone has no writes, no acknowledgement action and no
  offline write queue.** Pending acknowledgements are shown as counts only; the owner acknowledges
  on the desktop.
- **No cross-store view**, no historical trend/charts, no PDF export from the phone; date is limited
  to the store's known business dates ≤ current business date.
- **Backup/update freshness is as reported at snapshot time.** If the shop PC has a failing backup
  or a pending/interrupted update, the phone shows warnings/pending flags from the reused status —
  it cannot repair them. A stale cached snapshot may show older status until refreshed.
- **#77 remains In Progress** until the owner accepts the pending real-phone/LAN/hardware checks;
  the synthetic demo fixtures do not make this a production migration commitment; the migration is
  **v20** (final wave-2 slot after v19, renumbered from the branch-local v16 placeholder).
