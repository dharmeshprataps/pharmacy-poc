# SYS-03 — seven-simulated-day offline-first store exercise

**Suite:** `tests/integration/seven-day-offline.test.ts` (2 tests)
**Requirement:** SYS-03 (#73) — end-to-end offline-first store operation.
**Fixtures:** synthetic only. The week test starts from the seeded demo store
(10 synthetic products, 11 opening lots, demo users); the cold-start test starts
from an empty data directory and creates its store, owner, supplier, product and
receipt entirely through the normal API. No real patient, product, supplier or
money data is used.

```bash
npx tsc --noEmit
npx vitest run tests/integration/seven-day-offline.test.ts
npx vitest run            # full suite
```

## What the exercise does

Two tests:

1. **Seven simulated days (2026-12-22 → 2026-12-28)** on one persistent SQLite
   data file. Business dates are advanced with the owner's real
   `PUT /api/store { businessDate }` endpoint and the harness's injected clock
   (`now`) moves forward to the same day; no production code, schema or clock
   hook was added or weakened. Each day: restart → local sign-in → open shift →
   operations → expenses → close → daily reports. Restarts close the SQLite
   connection and reopen the same data directory (`makeHarness({ dataDir, seed:false })`),
   including one unexpected **mid-day** restart on day 4.
2. **Cold start without `seedDemo`**: empty data dir → `GET /api/setup/status`
   says `needsSetup` → `POST /api/setup` creates store + owner + invoice series
   → supplier/product via APIs → first purchase receipt → open shift → cash sale
   + printed receipt → restart 15 minutes later in the same day → the same
   cookie/CSRF session still works, the data and open shift are intact, a
   restart-time expense/close succeeds, and a fresh login with the setup
   password also works.

Every write goes through the real HTTP routes/services (`POST /api/purchases/:id/post`,
`POST /api/sales`, `POST /api/sales/:id/returns`, `POST /api/sales/:id/returns/:returnId/dispositions`,
`POST /api/prescriptions` + `/verify`, `POST /api/shortages`, `POST /api/purchase-orders` + `/place`,
`POST /api/payments`, `POST /api/expenses`, `POST /api/shifts/open|close`, `POST /api/tenders/:id/confirm`).
SQL is used only to read append-only ledgers/audits and to assert that blocked or
retried operations left no extra rows.

## Day-by-day walkthrough (amounts in paise unless ₹)

| Day | Work done | Drawer (opening → expected → counted) | End-of-day balances |
| --- | --- | --- | --- |
| 1 · 2026-12-22 | Startup checks (health, setup status, offline catalogue, 10 products). Create user `counter2`, change `receiptWidth`/phone. Credit purchase `SD-D1-PUR-01` (6 PARA-650 packs; taxable 15,000 + GST 1,800 = 16,800; new lot `SD650-D1` 60 tablets at 250 paise/tablet). Capture + pharmacist-verify Rx **SD-RX-001** (Schedule H1) → cash sale DEMO0001, 2 COLD-H1 packs = 13,000 (tendered 15,000, change 2,000), printed thermal + reprint, H1 register row. OTC cash sale DEMO0002 (3 PARA-500 packs, 9,000) and credit sales DEMO0003 (2 VITC-500 packs, 8,400) + DEMO0004 (Rx **SD-RX-002**, 5 AZITH-250 packs, 45,000). Create shortage 12 base AZITH-250. Proposal: on-hand 30, sold 30, avg 1/day, lead 2, safety 6, reorder point 8, target 40, recommended 12 (2 packs of 6), action `order`; create PO 2 packs, place it (shortage → `ordered`). | 200,000 → **222,000** → 222,000 (variance 0) | Sales 75,400 · COGS 331 · customer dues 53,400 · supplier dues 16,800 · collections 22,000 |
| 2 · 2026-12-23 | Restart; 12 h day-1 sessions expired → local sign-in again; data, settings, users, invoices, print trail and ledger verified across restart. Receive the PO: purchase `SD-D2-PUR-01` 2 AZITH-250 packs, taxable 13,000 + GST 1,560 = 14,560, linked `purchaseOrderLineId` → PO `received`, new lot `SD250-D2` 12 tablets, shortage manually confirmed `fulfilled`. Pay day-1 supplier bill 16,800 by bank; customer receipt 20,000 by bank allocated 8,400 (DEMO0003) + 11,600 (DEMO0004). Cash sale DEMO0005 (5 PARA-500 packs, 15,000). Return 1 pack (10 base) for cash: refund 3,001, COGS reversed 18; owner disposition attempt 403; pharmacist disposes `saleable` (DP500-A back to 50). Expense 12,000. | 150,000 → **149,999** → 149,999 (variance 0) | Sales 15,000 · return 3,001 · net COGS 72 · customer dues 33,400 · supplier dues 14,560 · collections 35,000 (15,000 cash + 20,000 receipt) |
| 3 · 2026-12-24 | Restart. Rx **SD-RX-003** (Schedule H) → credit sale DEMO0006 AZITH-500 2 packs = 24,000. Safety: verify Rx **SD-RX-X** for Schedule X then attempt sale → `409 PRODUCT_BLOCKED` (`SCHEDULE_X_UNSUPPORTED`), no sale/stock/ledger row. FEFO sale DEMO0007: 8 PARA-500 packs = 24,600 cash (tendered 25,000, change 400), split 50 base from DP500-A (expiry 2027-02-28) + 30 from DP500-B (expiry 2027-06-30), COGS 90 + 57 = 147. Expense 8,000; supplier payment 10,000 → remaining 4,560. Reorder proposal now `onHand 42, inbound 0, recommended 0`. | 120,000 → **136,600** → 136,600 (variance 0) | Sales 48,600 · COGS 219 · customer dues 57,400 · supplier dues 4,560 · collections 24,600 |
| 4 · 2026-12-25 | Restart. Cash sales DEMO0008 VITC-500 3 packs = 12,600 and DEMO0009 PARA-650 2 packs = 7,200 (FEFO from DP650-A). **Mid-day restart** 2 h later: same session still authenticated (12 h TTL), same open shift expected 119,800, same 2 sales; re-posting DEMO0008 with its original idempotency key replays the same sale and adds no sale/stock/cash row; reprint after restart resolves the same invoice (2 reprint events; the second is flagged `reprint:true`). Expense 5,000; close with a deliberate short: counted = expected − 200, reason required and stored. | 100,000 → **114,800** → 114,600 (variance −200, reason “Short by ₹2 at physical count”) | Sales 19,800 · COGS 105 · customer dues 57,400 · supplier dues 4,560 · collections 19,800 |
| 5 · 2026-12-26 | Restart; the `counter2` user created on day 1 signs in and rings DEMO0011 (2 PARA-500 packs, 6,400 cash). DEMO0010 SYRUP-100 2 bottles = 22,000 with 8,000 cash + **14,000 pending UPI**: only cash is in the drawer; pending 14,000 is shown in shift, dashboard and `/api/tenders?pendingDigital=1`, excluded from collections. Confirm the UPI tender → `confirmed`/`manual_confirmed`, no cash movement, collections become 28,400. Customer receipt 15,000 bank (DEMO0006 → 9,000 outstanding). Supplier payment 4,560 → SUP-01 fully settled. Expense 30,000. | 180,000 → **164,400** → 164,400 (variance 0) | Sales 28,400 · COGS 51 · customer dues 42,400 · supplier dues 0 · collections 43,400 (28,400 tenders + 15,000 receipt) |
| 6 · 2026-12-27 | Restart. Second supplier SUP-02 receipt `SD-D6-PUR-01`: 5 VITC-500 packs, taxable 13,000 + GST 1,560 = 14,560, new lot `SDVC-D6` 50 tablets at 260 paise/tablet. Rx **SD-RX-004** (H1) → cash sale DEMO0012 (65 COLD-H1) → full cash return 6,500, COGS reversed 35 → pharmacist disposition `disposed` (10 base; saleable 20, disposed 10). Rx **SD-RX-005** (H) → credit sale DEMO0013 AZITH-250 2 packs = 18,000 (FEFO keeps using AZ250-A). Cash sale DEMO0014 PARA-650 2 packs = 7,200. Expense 4,500. | 160,000 → **162,700** → 162,700 (variance 0) | Sales 31,700 · return 6,500 · net COGS 108 · customer dues 60,400 · supplier dues 14,560 · collections 13,700 |
| 7 · 2026-12-28 | Restart. Cash sale DEMO0015 PARA-500 4 packs = 12,800 (tendered 13,000, change 200; DP500-B → 10). Credit sale DEMO0016 VITC-500 4 packs = 16,800. Pay SUP-02 14,560 bank → all supplier bills settled. Customer receipt 20,000 bank allocated 9,000 (DEMO0006) + 11,000 (DEMO0013) → dues 57,200. Expense 25,000. Evening restart at 18:00: same session still valid, then whole-week reconciliation below. | 190,000 → **177,800** → 177,800 (variance 0) | Sales 29,600 · COGS 160 · customer dues 57,200 · supplier dues 0 · collections 32,800 |

## Whole-week reconciliation (asserted after the final restart)

- **Invoices:** 16 posted sales, invoice numbers `DEMO0001`–`DEMO0016` with no gaps; per-day counts 4/1/2/2/2/3/2; no voided or non-posted sales.
- **Sales:** 248,500 gross = total; COGS 1,099; round-off 0. **Returns:** 2 returns, refunds 9,501 (D2 ₹30.01 + D6 ₹65.00), COGS reversed 53. **Net:** COGS 1,046, net sales value 238,999, gross profit = net taxable − 1,046.
- **Tax register (`/api/reports/tax?from=…&to=…`):** sales / purchases / returns `reconciles` all true; 16 sales rows, 2 credit-note rows, 3 purchase rows with taxable 41,000 + tax 4,920 = 45,920; line totals equal the sales report's header/tax totals.
- **Profit (`/api/reports/profit`):** accrual revenue = sales-report net revenue; COGS 1,046 = sales COGS 1,099 − return COGS 53; `missingCostFlag:false`, `cogsComplete:true`.
- **Stock:** `movementSummary.reconciles` true; closing on-hand **407** tablets = opening 699 + purchases 122 − (sold 434 − returned 20); closing valuation **41,946** = opening 1,992 + purchase taxable 41,000 − net COGS 1,046. Lot residuals: DP500-A 0 (sold out), DP500-B 10, DP650-A 40, SD650-D1 60, AZ250-A 18, SD250-D2 12, AZ500-A 30, CC-H1-A 30 (20 saleable + 10 disposed), SX-01 20, VC-A 60, SDVC-D6 50, SY-A 22, EXP-30 25, UV-01 30; quarantined 0.
- **Customer ledger:** credit sales 8,400 + 45,000 + 24,000 + 18,000 + 16,800 = 112,200; three bank receipts 20,000 + 15,000 + 20,000 = 55,000; net **57,200**; all open bills 0–30 days; ledger `reconciles:true`; aging total = dashboard `customerDuesPaise` = 57,200.
- **Supplier ledger:** purchases 16,800 + 14,560 + 14,560 = 45,920; bank/UPI payments 16,800 + 10,000 + 4,560 + 14,560 = 45,920; both suppliers `totalBalancePaise: 0`, aging empty, dashboard `supplierDuesPaise: 0`, every bill fully allocated.
- **Shifts:** 7 closed shifts (day 1 uses the seeded open shift; days 2–7 opened via `POST /api/shifts/open`), no open shift at the end; each summary `expectedCashPaise === computedExpectedCashPaise` and `postCloseChangeDetected:false`; only day 4 has a (reasoned) variance of −200.
- **Users/settings:** 6 users after restart including `counter2` (cashier) and the 5 demo accounts; `owner` can still list them. Store name, business date 2026-12-28, `receipt_width: 58mm`, phone and seeded printer persist across every restart. A fresh local login with the setup password works after the cold-start restart.
- **Sessions:** day-1 cookies are rejected on day 2 (12 h TTL) → sign in again locally; the same cookie + CSRF token continue to work across the day-4 mid-day restart, across the cold-start restart and across the day-7 evening restart (all inside the TTL).
- **Audit / print / H1:** audit counts for the week: `sale.posted` 16, `purchase.posted` 3, `shift.opened` 6, `shift.closed` 7, `prescription.created` 6, `prescription.verified` 6, `sale.returned` 2, `return.disposition` 2, `payment.created` 7, `expense.created` 6, `tender.confirmed` 1, `user.created` 1, `store.updated` 7; 4 receipt print/reprint events; H1 register still has both H1 invoices (DEMO0001, DEMO0012) after the day-6 return; `/api/reports/audit` returns rows.
- **Persistence checks:** `PRAGMA quick_check` (`assertIntegrity`) is `ok` after every restart; the idempotent replay across the mid-day restart produces no new sale, stock or cash row; `GET /api/setup/status` says `needsSetup:false` and `/api/health` answers with the simulated clock.

## Offline / no-WAN assertions

- `globalThis.fetch` is replaced with a **throwing spy** for both tests; it is never called, so no code path attempted an outbound HTTP request. Each harness starts one loopback-only HTTP listener on `127.0.0.1` and supertest drives it over that local socket (no remote host, no internet; supertest's default one-ephemeral-server-per-request mode occasionally raced over the hundreds of requests, so this exercise pins one listener per harness and closes it with the DB on restart).
- No external assets in the printed receipts: HTML has no `<script>` and no `http(s)://` URL except the `www.w3.org` XML namespace.
- The catalogue status endpoint reports `offline:true` before and after the week; health, setup, login, catalogue, sales, purchasing, finance and reports all work with the stub in place.
- **Limit:** this is an application-level assertion, not a firewall-level WAN-isolation test. The server has no outbound HTTP client; running the built server on a network-isolated Windows machine remains a separate SYS-03/hardware gate (see README).

## Findings (reported, not fixed here)

1. **`PUT /api/store` silently ignores `receiptPrinter` and `legalName`.** The route schema accepts them and returns 200, but `updateStore` only maps `receiptWidth` (among the camelCase fields) and leaves `receipt_printer` / `legal_name` at the previous values. Repro: as owner `PUT /api/store {"receiptPrinter":"Probe printer 58mm","legalName":"Probe Legal Name"}` → 200, then `GET /api/store` still shows the old printer/legal name (`Demo thermal 80mm` / `Demo Chemist & Wellness (Synthetic Fixture)`). The exercise changes only `receiptWidth` and `phone` (which do persist) and asserts the seeded printer stays; a follow-up should map these two fields in `services/platform.ts`. This is not a blocker for the seven-day workflow.
2. **A PO receipt does not auto-fulfil the linked shortage.** Posting the linked purchase moves the PO to `received`, but the shortage stays `ordered`; the operator confirms `PATCH /api/shortages/:id {status:'fulfilled'}` (allowed once the PO is no longer draft/placed/partial). The exercise does that manually and asserts both states. If automatic fulfilment is desired, it needs an explicit product decision.
3. **Cumulative partial-return rounding.** A 1-of-5 return of a ₹150 cash sale at ₹30/pack credits **₹30.01** (bucket rounding), not ₹30.00; the shift therefore expects ₹1,499.99 that day. The tax register still reconciles because the credit note stores the exact reversed buckets. This matches `docs/validation/cross-module.md`; UIs that display naive qty × price for partial returns will differ by a paisa.
4. **Dashboard collections are gross**, not net drawer cash: on day 2 it reports 35,000 (15,000 cash tender + 20,000 receipt) even though 3,001 was refunded; the shift summary/expected cash shows the refund. This is the documented definition, but it means a single “collections” number cannot be compared to the drawer without refunds.
5. **Minor shape inconsistency:** `POST /api/users` returns `active: true`, while `GET /api/users` returns the DB value `active: 1`. The test asserts the raw list value; a normaliser would be cosmetic.
6. **Seeded shift has no `opening` cash row** (`seedDemo` writes the shift row directly); `shiftSummary` still reconciles via `opening_cash_paise + non-opening movements`. The rest of the week's shifts are opened through the API and do have the opening row. No money is double counted.

## Not covered / evidence limits

- Simulated dates and a fixed harness clock: this does not wait seven real days, and does not exercise wall-clock background jobs.
- No real WAN/firewall isolation, packet capture, DNS failure or proxy behaviour; no Windows 10/11, low-end 4 GB hardware, disk-full, power-loss, installer or backup/restore run (separate SYS-03/SYS-08/09/13 gates).
- No browser/Playwright journey in this suite (UI journeys are covered by the Playwright suites); no physical thermal/A4 printer, scanner or Android phone — receipts are rendered HTML and print events are asserted, not paper.
- Single process, sequential requests only: no concurrent writers/transactions. Migration upgrade from an older schema and multiple stores are out of scope.
- A shared-host full run can be slow/flaky under load (one baseline run showed unrelated catalog/claims/inventory flakes that passed in isolation). After pinning one loopback listener per harness, the seven-day suite passed 15/15 consecutive runs (and the full suite passed); it takes ~3–4 s normally and uses a 240 s timeout.
- **#73 stays In Progress** until the hardware/interactive parts of SYS-03 (Windows offline run, real printer, seven-day wall-clock/restart drill) are demonstrated; this note only claims the automated local-process exercise.
