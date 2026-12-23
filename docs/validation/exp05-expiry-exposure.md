# EXP-05 — expiry exposure, aging and realized recovery reports

**Requirement:** EXP-05 (#55) — expiry exposure, aging and realized recovery reports (P1, module Expiry, primary users stock clerk / owner / pharmacist).
**Task:** task-124. **Branch:** `feat/exp05-expiry-reports`, cut from main `2a75dcc` (migrations through v15 ON-03). **Issues:** Refs #55; dependencies EXP-01 (#51), EXP-03 (#53), EXP-04 (#54).
**Migration:** branch-local **v16 placeholder** `expiry_followup_tasks` (lead's wave merge order assigns the final v16+ slot). Additive-only: one new table + indexes; no v1–v15 edit and no seed change.

## Outcome

- Owner can see **overdue uncollected supplier claims** with age, expected/claimable, realized credits + replacements, write-offs, unresolved and overdue amounts, owner and follow-up tasks.
- Owner/stock clerk/pharmacist can see and **export at-risk stock values** by expiry window, return deadline, supplier, rack, lot and staff owner, at landed cost.
- Reports reconcile **inventory ↔ lots ↔ supplier claims ↔ supplier ledger ↔ recovery identity** on every load; filters and as-of date are reproducible.
- Staff can be **assigned follow-up tasks** on a lot or a specific claim; open task ownership drives the report's Owner dimension and overdue-task alerts; task lifecycle/history is audited.

## Data sources and accounting-date contract (no parallel truth)

| Report concept | Authoritative source | As-of rule |
| --- | --- | --- |
| Stock state / qty per lot | `stock_movements` (append-only stock ledger) | Σ `qty_delta` where `business_date <= asOf` (INV-05 rule) |
| Unit cost / lot value | `lots.landed_cost_micros`, `pack_size_base` | per-lot `round_half_up(micros × qty / 1,000,000)`; per state for state columns, total for `totalCostValuePaise` — same as INV-05 |
| Expiry / days-to-expiry / bucket | `lots.expiry_date` | days = `daysBetween(asOf, expiry_date)`; expired `< 0`, `<=30`, `<=60`, `<=90`, `>90` |
| Supplier return terms / deadline | `suppliers.return_window_days`, `return_terms_verified` | deadline = `expiry_date − window` only when verified; deadline status open if `asOf <= deadline`, passed otherwise, unknown if terms unverified/no supplier |
| Dispatched claim state | `supplier_returns` (+ `stock_movements` `supplier_return_dispatch` business date) | include returns not draft/cancelled whose dispatch business date ≤ asOf; claim age = `daysBetween(dispatchDate, asOf)` |
| Claim events / settlement | `supplier_return_events` via existing `reconcileSupplierReturn` + `deriveReturnStatus` | only events with persisted `business_date <= asOf`; status re-derived from those events (historic snapshots never use a later event) |
| Credit-note recovery | supplier ledger `ledger_entries` (`entry_type='credit_note'`, `doc_type='supplier_return'`, `doc_date <= asOf`) | must equal claim `credit_note` event amounts for the in-scope returns |
| Replacement recovery | `supplier_return_events type='replacement'` qty × expected/qtyBase | replacement stock is a separate posted purchase lot counted once in stock by its own state |
| Owner / tasks | `expiry_followup_tasks` (`open`) | latest open **lot-level** task for stock; latest open **claim-specific** task first for a claim, else lot task; `unassigned` if none. Current open tasks are used for historic trend points (documented limitation; not a historic assignment audit) |
| Inventory reconciliation | `inventoryReport(ctx,{asOf})` (RPT-02/INV-05, unfiltered) | exact checks below |

No new copy of stock, cost, claim or ledger data is stored: the report is derived at read time from the existing ledgers/services. Only follow-up task assignments are new state (migration v16).

## Exposure model (separate states, no double count)

**At-risk stock value** = cost of all on-hand states **except disposed**: saleable + reserved + quarantined + expired + recalled + returned + in_transit. `returned` is the **claim state** (stock dispatched to the supplier under EXP-02/03). Disposed stock is excluded from at-risk and reported separately so `atRisk + disposed = all-state cost` exactly.

Displayed columns per lot: `saleableValuePaise`, `quarantinedValuePaise` (state quarantined only), `blockedValuePaise` (expired + recalled), `claimStateValuePaise` (state returned), `otherOnHandValuePaise` (reserved + in-transit + any per-state rounding residual, derived so the at-risk breakdown adds up), `disposedValuePaise`, `totalCostValuePaise`, `atRiskStockValuePaise = totalCostValuePaise − disposedValuePaise`.

- **No double counting:** a returned unit appears once at landed cost in claim state. The claim's expected / realized recovery is a separate flow/value view and is **never added** to stock exposure. A replacement receipt is a new lot (own state/expiry) counted once; realized replacement value is not added to stock cost. A credit note changes no stock state (the returned unit remains claim state until disposition).
- **Expired exposure:** `expiredValuePaise` = at-risk cost of lots whose expiry date is before asOf (even if the stock state is still saleable/returned). Also `blockedValuePaise` for the explicit expired/recalled states.
- **Return-window exposure:** `returnWindowOpenValuePaise` = at-risk cost where supplier terms are verified and asOf ≤ return deadline; `deadlinePassedValuePaise` and `termsUnknownValuePaise` are reported separately (no recoverable value is assumed for unknown terms).
- **Filters:** `window=30|60|90|all` (default 90; keeps `daysToExpiry <= window`, expired always included), `supplierId`, `rack` (effective rack `COALESCE(NULLIF(lots.rack,''), products.default_rack,'Unassigned')`), `ownerId` (including `unassigned`), `productId`, `expiryBucket`. Filters apply to lots and claims consistently (supplier/product/rack/owner).
- **Aging buckets** (`buckets`): expired, ≤30, ≤60, ≤90, >90 with lot count, at-risk qty/value, saleable/quarantined/blocked/claim-state values, expired value and return-window-open value + TOTAL.
- **Return-deadline buckets** (`deadlineBuckets`): open / passed / unknown with lot count, qty, at-risk value, saleable and claim-state value.
- **Group rows** (`bySupplier`, `byRack`, `byOwner`, plus `deadlineBuckets`): lot count, at-risk value, saleable/quarantined/blocked/claim-state/expired/return-window-open values, open/overdue tasks and claim count/expected/realized/unresolved/overdue. Owner rows are seeded for every staff member with an open task and always include `unassigned`.
- **Owner definition:** stock exposure owner = latest open **lot-level** task (`supplier_return_id IS NULL`); a claim-specific task owns that claim first and falls back to the lot owner. A claim task does not steal stock ownership; without a lot-level task it also becomes the implicit lot fallback owner. Latest = `updated_at DESC, created_at DESC, rowid DESC`.

## Claim recovery, aging and realized vs unrealized reconciliation

Per dispatched claim (as-of):

- `expectedValuePaise` = supplier-return header expected value.
- `acceptedQty` / `acceptedValuePaise` = proportional accepted value (`round_half_up(expected × accepted / qtyBase)`); `rejectedQty` / `rejectedValuePaise`; `pendingQty` / `pendingValuePaise`; `claimableValuePaise` = accepted value once a quantity decision exists, otherwise the full expected value.
- **Realized recovery** = `creditedPaise` (`credit_note` amounts) + `replacementValuePaise` (`round_half_up(expected × replacementQty / qtyBase)`); `writtenOffPaise` is **not** recovery.
- **Unrealized recovery** = `max(0, expected − rejectedValue − realized − writtenOff)`: accepted/pending-review value still collectible. This is the overdue/unresolved base. (The existing supplier-return header `outstandingClaimPaise = expected − settled` includes rejected value and is exposed for continuity but is **not** used for overdue.)
- `unrecoverableValuePaise` = `expected − realized − unrealized` (rejected value, write-offs and any over-settlement residual).
- **Identity:** `expected = realized + unrealized + unrecoverable` — exposed as `recovery.identity {expectedValuePaise, realizedRecoveryPaise, unrealizedRecoveryPaise, unrecoverableValuePaise, differencePaise, reconciles}` and as a reconciliation check. `differencePaise` is 0 by construction and is verified independently against source values.
- **Recovery rate:** `recoveryRateBp = round_half_up(realized / claimable × 10000)` (null when claimable 0); `approvedRecoveryRateBp = round_half_up(realized / acceptedValue × 10000)` (null when nothing accepted).
- **Claim age:** calendar days from the dispatch business date (stock movement `supplier_return_dispatch` business_date; fallback UTC dispatched_at date) to asOf, floored at 0.
- **Overdue unresolved:** `unrealizedRecoveryPaise > 0` and `claimAgeDays > overdueAfterDays` (default 30; 0–365 configurable). `overdueClaims` is sorted oldest/unresolved first; `overdueUnrealizedPaise` is the alert value.
- **Claim aging buckets** (`claimAging`, unresolved claims only): `current` (≤ threshold), `overdue_1_30`, `overdue_31_60`, `overdue_61_plus` beyond the threshold; each with claim count, expected, realized and unresolved.
- **Mixed partial settlements** are represented exactly: e.g. accepted 10 / rejected 10 of 20 (expected ₹120), credit note ₹40, replacement 3 units (₹18), write-off ₹2 → realized ₹58, unresolved ₹2 before write-off then ₹0, unrecoverable ₹60 → ₹62; identity holds at every step (integration test).
- **Credit-note ↔ ledger reconciliation:** `ledgerCreditNotes` check compares claim `creditedPaise` against Σ `-amount_paise` for supplier ledger `credit_note` rows (`doc_type='supplier_return'`, `doc_date <= asOf`) for the same returns. `claimExpectedFromReturns` compares claim expected against `supplier_returns.expected_value_paise`.
- **Historic as-of:** at an earlier asOf, later-dated claim events are excluded and claim status is re-derived; stock states/values use movements ≤ asOf. Same date + filters → same figures (generatedAt aside). A replacement purchase received after asOf is absent from that stock snapshot; a credit note after asOf is not realized yet.

## Staff assignment (follow-up tasks) — migration v16

`expiry_followup_tasks`: `id`, `store_id`, `lot_id` (required, FK lots), `supplier_return_id` (optional, FK supplier_returns; must belong to the same lot), `title`, `note`, `assignee_user_id` (active store user), `status` `open|done|cancelled`, `due_date`, `created_by/at`, `updated_by/at`, `closed_by/at`. Indexes on `(store_id,status)`, `(store_id,lot_id)`, `(store_id,supplier_return_id)`. No seed rows.

- **APIs:** `GET /api/expiry/followups?status=open|done|cancelled|all&lotId=&supplierReturnId=&assigneeUserId=&limit=&offset=` → `{items,total,openCount,overdueCount}`; `POST /api/expiry/followups {lotId, assigneeUserId, supplierReturnId?, dueDate?, note?, title?}`; `PATCH /api/expiry/followups/:id {assigneeUserId?, dueDate?, note?, title?, status?}`.
- **Validation:** lot must exist in store; a supplier return must exist in store and match the lot (`RETURN_LOT_MISMATCH`); assignee must be an active user in the store (`INVALID_ASSIGNEE`); `dueDate` real ISO date or null; note/title length limits. Status transitions: open→done, open→cancelled, done/cancelled→open (reopen); done↔cancelled is refused (`INVALID_STATUS_TRANSITION`); same-status PATCH is allowed as an update. `dueDate < asOf` on an open task → `overdue: true` and an overdue-task alert.
- **Owner/report:** owner = latest open lot-level task per lot, latest open claim-specific task per claim (else lot task). Completing/cancelling/reopening/reassigning updates the report and alerts immediately; closed tasks remain in drill-down history.
- **Alerts:** `overdueClaims {count,valuePaise}`, `expiredStock {count,valuePaise}`, `expiringSoon {count,valuePaise}` (0–30 days), `returnDeadlinePassed`, `termsUnknown`, `unassigned`, `overdueTasks`, `openTasks`, plus `items[]` with severity/title/detail for the UI.
- **RBAC:** list requires `expiry.read` or `report.inventory`; create/update requires `expiry.manage` (owner, pharmacist, stock clerk). Accountant/cashier can view tasks where they hold `expiry.read` but cannot assign; report read is `report.inventory` (so cashier 403; accountant/pharmacist/stock clerk/owner allowed).
- **Audit:** `expiry.followup.created`, `expiry.followup.updated`, `expiry.followup.completed`, `expiry.followup.cancelled`, `expiry.followup.reopened` (entity `expiry_followup`; before/after snapshots); the operator audit report's action list includes them. Task list is mutable workflow state; stock/ledger/claim documents remain authoritative and unchanged.

## Reconciliation checks (exposed in `reconciliation.checks`; each has report/source/difference/reconciles/basis)

| Key | Check |
| --- | --- |
| `inventoryTotal` | unfiltered all-state stock cost = INV-05 inventory report cost value at asOf |
| `atRiskPlusDisposed` | at-risk cost + disposed cost = all-state cost |
| `saleableState` | saleable state value = inventory report saleable value |
| `quarantinedState` | quarantined state value = inventory report quarantined value |
| `otherStates` | blocked + claim state + other on-hand + disposed = inventory report other value |
| `lotsSum` | filtered exposure lot at-risk values sum = filtered at-risk total |
| `lotsCostSum` | filtered lot total cost sum = filtered total cost |
| `claimExpectedFromReturns` | Σ claim expected = Σ supplier_returns expected for in-scope dispatched claims |
| `ledgerCreditNotes` | claim credited (credit_note events) = supplier ledger credit_note rows at asOf |
| `recoveryIdentity` | expected = realized + unrealized + unrecoverable |

Inventory checks are intentionally **unfiltered** at asOf (INV-05 has no window/owner filters); lot-sum checks use the filtered scope. `reconciliation.reconciles` is true only when all checks pass.

## Exposure trend (`trends`)

8 weekly snapshots ending at asOf (`asOf − 49d … asOf`; `trendPoints` 1–13 configurable): `date`, `atRiskStockValuePaise`, `expiredValuePaise`, `quarantinedBlockedValuePaise`, `claimStateValuePaise`, `claimExpectedValuePaise`, `claimRealizedRecoveryPaise`, `claimUnrealizedRecoveryPaise`, `overdueUnrealizedPaise`. Each point recomputes stock/claims with the same filters and as-of rules (current owner tasks are used for owner filtering in every point).

## API, exports, drilldowns

- `GET /api/reports/expiry-exposure?asOf=&window=&supplierId=&rack=&ownerId=&productId=&expiryBucket=&overdueAfterDays=&trendPoints=&format=json|csv|xlsx&view=lots|claims` — JSON is the full report (totals, buckets, deadlineBuckets, bySupplier/byRack/byOwner, lots, claims, overdueClaims, claimAging, recovery, reconciliation, alerts, trends, assignees, filterOptions, definitions, limitations).
- **CSV:** `format=csv&view=lots` → `expiry-exposure-lots-<asOf>.csv` (lot-level columns incl. all state qty/value, owner, deadlines; last row `TOTAL`); `view=claims` → `expiry-exposure-claims-<asOf>.csv` (claim-level expected/accepted/rejected/credited/replacement/written-off/realized/unrealized/unrecoverable/recovery rates/age/overdue/owner; last row `TOTAL`). Formula-injection-safe via the shared `toCsv`; `X-Report-Row-Count` = data row count (TOTAL excluded); audit `report.exported`.
- **XLSX:** `format=xlsx` → `expiry-exposure-<asOf>.xlsx`, sheets **About, Definitions, Summary, ExposureByLot, Claims, Aging, Groupings, Reconciliation, Trends, Alerts** (totals + metric definitions + reconciliation evidence). Formula-like text cells neutralised. audit `report.exported`.
- **Drill-downs:** `GET /api/reports/expiry-exposure/lots/:lotId?asOf=` → lot as-of exposure, stock movements ≤ asOf (type/state/qty/source/reason/date), supplier returns, claims as-of, follow-up tasks; `GET /api/reports/expiry-exposure/claims/:returnId?asOf=&overdueAfterDays=` → claim as-of + events ≤ asOf (type/qty/amount/reference/business date), supplier ledger credit entries ≤ asOf, dispatch movement (returned state, business date), follow-up tasks and slip URL (`/api/supplier-returns/:id/slip?format=html`). Both require `report.inventory`; 404 for unknown/unavailable; 400 for invalid date.
- **Read/export RBAC:** report read `report.inventory` (owner, pharmacist, stock clerk, accountant); export additionally `report.export` (owner, pharmacist, stock clerk, accountant); cashier 403 (and no tab). Lead/principal read is enforced before data access.
- **UI:** Reports → **Expiry & recovery** (EXP-05, `report.inventory`, single as-of date, default business day): alerts, six metric cards, filters (window/supplier/rack/owner/reset), expiry-window table, supplier/rack/owner/return-deadline group tabs, recovery & aging panel, overdue/all claims table, claim drill-down (events, ledger, dispatch, slip link, claim-task assign + complete/reopen/cancel/reassign), lot table, lot drill-down (states, movements, supplier returns, claims, tasks + assign/complete/reopen/reassign), weekly trend table, reconciliation checks table, definitions & limitations. `expiry.manage` gates assignment controls; cashier has no tab. 1024×768 checked.

## Tests and evidence (at final head — updated in PR body)

- `tests/integration/expiry-exposure.test.ts` — 2 comprehensive tests:
  1. **Exposure/aging/recovery reconciliation:** purchases A (10 packs, expiry 2027-01-10 → 19d, deadline passed) and B (2 packs, expiry 2027-02-15 → 55d, window open) dated 15 Nov; return of 20 base from A dispatched 15 Nov (37 days before 22 Dec); replacement receipt C (new lot, far expiry). Asserts at-risk ₹602.16 (seed DP500-A ₹2.16 + EXPA-01 ₹600), saleable ₹482.16, claim state ₹120, deadlines, 1 overdue claim ₹120 at age 37, relaxed 40-day threshold → not overdue; accept 10/reject 10 → claimable 60/rejected 60/unresolved 60; credit note 40 → realized 40/unresolved 20/recovery rate 66.67%; replacement 3 units (₹18) → realized 58/unresolved 2/96.67%; replacement lot absent from 90d window, present in `window=all` and counted once; write-off 2 → unresolved 0, overdue 0, unrecoverable 62, identity 0; as-of 10 Dec (age 25, events excluded, expected 120/unresolved 120/realized 0) reproducible; window 30/60/90/all & bucket filters; 8 weekly trend points; global reconciliation checks all pass (inventory, claims, ledger credit note ₹40, identity); owner assignment (lot task → stock clerk; claim task → pharmacist precedence; complete/reopen fallback), claim and lot drill-downs (events/ledger/dispatch/slip/movements/tasks), RBAC, invalid inputs, CSV lots/claims + TOTAL, XLSX sheets/definitions/reconciliation, audit `report.exported` + follow-up actions, operator audit action list.
  2. **Follow-up lifecycle & alerts:** baseline alerts, overdue task creation, stock clerk creates pharmacist task (latest lot owner), reassign/clear due date, complete both → unassigned alert, done→cancelled 409, reopen restores overdue owner, cancel lifecycle, list filters/counts, cashier view vs assign 403/accountant 403, future asOf 2027-02-01 (EXP-30 expired −11 days, alerts, reconciliation passes, CSV), distinct audit actions, lot drilldown task history.
- `tests/e2e/ui-expiry-exposure.spec.ts` — real UI journey: creates a 15 Nov short-expiry purchase + return dispatched 15 Nov + 22 Dec partial credit note via public APIs; opens Reports → Expiry & recovery; verifies overdue alert, ₹120 expected/₹40 realized/₹80 unresolved, overdue row; claim drill-down (event, ledger credit, dispatch, slip link) + claim task assignment to pharmacist; lot drill-down (movements/return document) + lot task assignment to stock clerk (due 20 Dec → overdue-task alert), owner grouping, mark done; 30-day window filter/reset; downloads lots CSV, claims CSV and XLSX (sheets + claims + definition rows); 1024×768 no horizontal overflow; cashier no tab/403; stock clerk tab + assign form.
- Migrations: `tests/unit/migrations.test.ts` (v5→latest, v11→latest, static slot list, v14→latest, new **v15→v16**), `tests/integration/migrations.test.ts` (fresh, v10→latest, new **v15→v16**), backup `schemaVersion` = 16. SYS-15 `updates.test.ts` / `ui-updates.spec.ts` remain schema-version agnostic (derive `MIGRATIONS.length`).
- Full evidence (`npx tsc --noEmit`, targeted vitest, full `npm test`, `npm run build`, full Playwright, screencaps) is copied into the PR body after the final run.

## Screenshots

Captured at the final code head under `docs/agent-ops/screens/pr-132/` and approved by the conductor per `SCREEN-APPROVAL.md`: reports tab bar incl. Expiry & recovery; exposure overview/metrics/alerts/expiry buckets; supplier/owner grouping; recovery & aging + overdue claims; claim drill-down with documents; lot drill-down with assignment + movements; 1024 layout; cashier/role boundary as appropriate. See PR #132 body for the exact screen table and manifest.

## Limitations / follow-ups (POC)

- Reporting view over local ledgers; no statutory valuation, FX or write-back; not an accountant-certified report.
- Stock valued at landed cost with per-lot half-up rounding (INV-05 rule). State components are rounded per state, so a ±1 paise per-lot residual (when reserved/in-transit/expired states coexist) is grouped in `otherOnHandValuePaise`; totals use the per-lot total cost and reconcile exactly.
- At-risk stock includes saleable, quarantined/blocked, claim-state and other on-hand stock; **disposed stock is excluded** from at-risk (shown separately). Claim expected/unresolved values are a separate claim view and must never be summed with stock cost as one asset.
- Only supplier_return_events settle claims; acknowledgements are informational. Replacement value uses the same proportional expected-value formula; a replacement receipt is counted in stock only as its own purchase lot. Supplier write-offs/dispositions do not create/alter ledger entries beyond EXP-04 rules.
- Claim age is measured from dispatch business date; there is no contractual due date — overdue uses configurable `overdueAfterDays` (default 30). Historic as-of snapshots re-derive claim status/events correctly, but owner assignments are current (open tasks), not a historic assignment audit; weekly trend points also use current owner filtering.
- `supplier_returns.dispatched_at` remains a UTC timestamp; the report uses the `supplier_return_dispatch` stock-movement business date (the same accounting-date contract as FIN-06) with a UTC-date fallback for legacy rows.
- Inventory reconciliation is intentionally unfiltered; with a supplier/rack/product/window/owner filter active the inventory-report check compares full stock, while lot-sum checks cover the filtered scope. Claim-based checks cover the in-scope claims only.
- No statutory/regulatory expiry return or tax treatment; no auto task escalation/notifications (alerts are computed on read; tasks are manually assigned/completed). No attachment/photo evidence for claims (existing slip/ledger/events are linked); no external supplier portal.
- Performance: read-time aggregation over stock movements/events; no benchmark or very-large-history test beyond POC local data. Hardware evidence: local macOS + CI Chromium/Node; Windows build runs in CI; no real Android/Windows low-memory benchmark for this report.
- Migration slot: branch-local v16 placeholder pending lead's wave merge order (main currently v15); if renumbered, update `tests/unit/migrations.test.ts`, `tests/integration/migrations.test.ts`, `tests/integration/backup.test.ts` and docs (tests assert contiguous 1..N).
