# Cross-module validation — seeded store flows

**Suite:** `tests/integration/cross-module-flow.test.ts` (7 tests)
**Scope:** seams and reconciliation identities between POS/returns, inventory, finance
(shifts, ledger, payments), purchasing and the GST/COGS/stock/dashboard reports.
**Fixtures:** the seeded demo store (`seedDemo`, synthetic data only) plus one
synthetic customer created through `POST /api/customers`. Every write goes through
the real HTTP routes and services; SQL is used only to read the append-only
ledgers and to assert that rejected writes left no partial rows.

Run:

```bash
npx tsc --noEmit
npx vitest run tests/integration/cross-module-flow.test.ts
npx vitest run            # full suite
```

## What is covered

| Flow | Seams exercised |
| --- | --- |
| FEFO cash sale → returns → pharmacist disposition → shift close → reports | Close the seeded shift, open a known float. Sell 15 packs of `DEMO-PARA-500` at ₹29.99 with round-off: FEFO splits 12 packs from `DP500-A` (120 tablets) and 3 from `DP500-B` (30 tablets), one sale movement per lot, one cash movement equal to the sale total (₹500 tendered less ₹50 change — 50,000 and 5,000 paise — is not drawer cash), no customer ledger row. Return 2 packs then 3 packs (cash), both from the remaining sale-line lot; owner alone cannot approve `saleable` (403), the pharmacist dispositions 2 packs `saleable` and 3 packs `disposed`. Close with a counted shortfall and reason. |
| Credit purchase → receipt → supplier payment/allocation → payables | Credit purchase posts with **no open shift** (5 billed + 1 free pack; tax excluded from landed cost, spread over all 6 packs). Checks lot, `purchase_receipt` movement, supplier ledger bill, `0-30` aging bucket and dashboard dues ₹140. ₹100 bank payment allocated to the bill → ₹40 outstanding; second ₹40 payment → outstanding 0, aging empty, dues 0, both payments `confirmed` with allocations. Tax register keeps the purchase at ₹125 + ₹15 = ₹140. |
| Cash purchase ↔ open shift | After closing the seeded shift, posting a cash purchase returns `409 NO_OPEN_SHIFT` with zero side effects (no lot, movement, ledger, payment, allocation, cash row or posted flag). After opening a shift, the same idempotency key posts; creates supplier payment, allocation, negative `supplier_payment` cash row on the new shift; bill nets to zero; expected drawer = opening − ₹67.20. Shift closes on that expected amount with zero variance. |
| Purchase landed cost → sale COGS → profit/inventory | Sells 2 packs from the newly purchased batch explicitly (the older demo lot is untouched). Effective cost 208.333333 paise/tablet → lot COGS ₹41.67, revenue ex-tax ₹64.29, gross profit ₹22.62. Inventory value falls by exactly the COGS; tax invoice and purchase register agree. |
| Credit sale → customer receipt → credit limit freed | ₹90 limit. ₹90 credit sale uses the limit; a further ₹30 credit sale is refused (`CREDIT_LIMIT_EXCEEDED`, outstanding ₹90, available ₹0, no stock/ledger change). ₹30 bank receipt allocated to the invoice frees ₹30; a ₹30 credit sale then succeeds; a further one is refused again. Ledger, aging, dashboard customer dues, customer detail and collections reconcile; credit tenders are not collections. |
| Pending digital tender → confirm / fail → close | ₹34 cash + ₹50 pending UPI, and a ₹42 pending card sale. Only the ₹34 cash reaches `cash_movements`; shift expected is ₹2,034 and pending digital ₹92 is excluded. `/api/tenders?pendingDigital=1`, the dashboard pending drill-down and the shift summary all list the same ₹92. Confirm card → `confirmed`/`manual_confirmed`; fail UPI → `failed`; neither creates a cash or ledger row. Idempotent repeats add no events; failed cannot be confirmed and confirmed cannot be failed. After resolution pending is empty, collections are ₹76 (cash + confirmed card), the failed ₹50 is excluded, and the shift closes at ₹2,034 with zero variance. |
| Reservation seam | A 100-tablet manual reservation on 150 saleable tablets leaves 50 saleable: 6 packs is refused (`409 INSUFFICIENT_STOCK`, shortfall 10, 50 eligible), 5 packs sells exactly; reserved stock remains on-hand in valuation but outside saleable. Release restores 100 saleable and a further 5-pack sale succeeds. |

## Reconciliation identities asserted

Amounts below are in paise unless prefixed with ₹.

- Cash sale `gross 44,985 + round-off 15 = 45,000`; `taxable 40,165 + CGST 2,410 + SGST 2,410 = 44,985`;
  sale COGS `216 + 57 = 273`; return COGS `36 + 54 = 90` → net COGS `183`.
- Return credit notes: each `line total reversed + roundoff_reversed = refund_total`; tax register derives
  round-off from the header, so `Σ line totals (14,994) + derived round-off (5) = refunds (14,999)`.
- Sales report net = profit report = tax register line totals: revenue ex-tax `26,777`, COGS `183`,
  gross profit `26,594`, net sales value `30,001`, net tax `3,214`.
- Inventory valuation: `opening cost − closing cost = net COGS (183)`; on-hand quantity `−100`,
  saleable `−130` (20 returned to shelf, 30 disposed but still on hand); `movementSummary.reconciles = true`.
- Shift drawer: `opening 150,000 + (45,000 − 14,999) = 180,001`; counted `179,500` → variance `−501`,
  reason mandatory before close. `computedExpectedCashPaise` still equals the closed expected amount.
- Purchase: `taxable 12,500 + tax 1,500 = payable 14,000`; stock value rises by taxable `12,500` only;
  supplier ledger `+14,000 − 10,000 − 4,000 = 0`; aging `0-30 = 14,000 → 4,000 → 0`.
- Cash purchase: `payable 6,720`; ledger `+6,720 − 6,720 = 0`; shift expected `100,000 − 6,720 = 93,280`.
- Customer outstanding = all-time net customer ledger (all amounts paise): after the ₹90 credit sale
  outstanding is `9,000`; the ₹30 receipt makes `9,000 − 3,000 = 6,000`, freeing ₹30 for the next credit
  sale; after that ₹30 credit sale outstanding is `9,000 − 3,000 + 3,000 = 9,000` (limit ₹90).
- Pending digital is never cash: shift expected `200,000 + 3,400 = 203,400` before and after
  confirm/fail; dashboard collections before `3,400`, after `7,600`; failed ₹50 never counted.
- Post-close isolation: a late cash refund returns `409 NO_OPEN_SHIFT` and adds no return, return-lot,
  stock, cash or ledger row.

## Observations (by design, not defects)

- **Partial-return rounding is cumulative, not naive pro-rata.** Selling 15 packs at ₹29.99 gives
  `44,985 + 15 = 45,000`. The first 2-pack return credits ₹59.99 (₹59.97 line + ₹0.02 round-off), not
  ₹60.00; the second 3-pack return credits ₹90.00, and the full 15-pack return would reverse exactly
  ₹450 (45,000 paise). The tax register derives round-off from the refund header, so it reconciles; a UI/receipt
  that prints naive `qty × unit price` for a partial return will differ by up to a paisa.
- **Dashboard collections are gross confirmed collections, not net drawer cash.** After the sale and
  cash refunds, dashboard `collections.totalPaise = 45,000` while the shift's net cash movements are
  `30,001` and expected cash is `180,001`. Refunds are represented in the shift summary and net sales;
  the dashboard definition says collections are confirmed tenders + customer receipts.
- **Supplier "paid" status is derived** from allocations (`outstandingPaise = 0`), not a paid flag.
  Fully paid bills disappear from the aging report; the payment history and ledger allocations remain.
- **Seed-only nuance:** `seedDemo` writes the open shift row directly, so it has no `opening` cash row
  (`openingMovementRows = 0`); shifts opened through `POST /api/shifts/open` do. `shiftSummary` handles
  both because expected cash is `opening_cash_paise + non-opening movements`; the seeded float is still
  counted exactly once.

## CRM-02 follow-up: reservation expiry sweep and consume-on-sale

**Suite:** `tests/integration/reservation-lifecycle.test.ts` (17 tests). Synthetic seeded demo store plus
the sales test-product fixtures; every write goes through the real HTTP routes and services. Run:

```bash
npm run typecheck
npx vitest run tests/integration/reservation-lifecycle.test.ts
npx vitest run            # full suite
```

What it verifies (migration **v7** adds `sales.customer_request_id` and `reservations.consumed_sale_id`;
v5 is onboarding and v6 is backup after the post-fix renumber):

| Flow | Seams exercised |
| --- | --- |
| Expiry sweep | Holds with `expires_at` elapse against the injected clock; a plain `/api/reservations` read and `POST /api/reservations/expire` mark them `expired`, move `reserved → saleable` (one `reservation_expire` group), set `released_at`, leave `consumed_*` NULL, write one `inventory.reservation.expired` audit row and never release twice. A second sweep is a no-op. Cashier (`sale.create`) may run the explicit sweep; accountant gets 403. Creating a hold with a past `expiresAt` is `400 INVALID_EXPIRY`. |
| Recall precedence / expired-lot holds | A hold on a batch with an active recall moves `reserved → recalled` (never saleable; recall trace stays recalled-only) and `createRecall` sweeps immediately instead of waiting for a read. When an elapsed `expires_at` and an active recall both apply, the recall trigger wins (`sweepReason: 'lot_recalled'`, `reserved → recalled`). An elapsed-valid hold whose lot has expired by the business date is released `reserved → saleable` (`sweepReason: 'lot_expired'`) and the expired lot remains unsaleable through the normal eligibility gate. |
| Deadline preservation / explicit lots | Re-reserving a ready request without `expiresAt` (quantity edit or status touch) preserves the earliest existing hold deadline; an expiry-only PATCH keeps the same held quantity. A sale item that explicitly selects lots skips auto-link and customer auto-hold consumption for that product (the explicit sale bills saleable, hold untouched); combining an explicit `customerRequestId`/request hold or explicit `reservationIds` with explicit lots for the same product is rejected with `409 RESERVATION_EXPLICIT_LOT_CONFLICT`, and the same reservation plan is visible on the quote (no consume/write). |
| Customer-request readiness on expiry/release | Request-ready holds carry an optional `expiresAt` (PATCH `expiresAt` re-reserves with the new deadline). A two-lot FEFO hold expiring partially downgrades `ready → partially_ready` (remaining hold kept, `reservation_id` moved) and the last expiry moves `partially_ready → waiting` with `reservationId: null`. Manual `POST /api/reservations/:id/release` on a customer-request hold also reconciles readiness. Both emit `customer_request.reservation_expired|released` audit rows; repeated reads are idempotent. |
| Full consume-on-sale | Request ready for 5; `POST /api/sales` with `customerRequestId` consumes all 5 **out of the reserved state** (no saleable movement), marks the reservation `consumed` with `consumed_sale_id`, sets `sales.customer_request_id`, completes the request (`completed_sale_id`, `fulfilledQtyBase: 5`, `remainingQtyBase: 0`), fulfils the linked shortage and audits each step. Same-idempotency-key retry returns the original sale with no extra movement/audit; a new key for the completed request is `409 REQUEST_ALREADY_COMPLETED`; `POST /customer-requests/:id/complete` on the same sale is an idempotent duplicate. Quote preview exposes the linked request/reserved slice without consuming. |
| Partial consume-on-sale | Selling 3 of 5 held units shrinks the active row to 2 and writes a separate consumed row of 3 linked to the sale; request is `partially_ready` with `fulfilledQtyBase: 3, remainingQtyBase: 2` and no completion audit. The next sale of 2 consumes the remainder and completes the request. The two-lot FEFO case consumes lot A in full (3) and 1 of lot B's 2, keeping lot B's 1-unit remainder active and reconciling 3 + 10 − 5 = 8 on hand. |
| Expired / recalled holds are never consumed | With the clock moved past both a request hold and a generic customer hold, the sale commit's own sweep expires them first; the 5-unit sale then bills from the restored **saleable** state, the reservations stay `expired` with `consumed_sale_id`/`consumed_at` NULL, there is no `inventory.reservation.consumed` audit, and the request (downgraded to `waiting` by the sweep) is completed by the sale. |
| Generic customer holds | `source_type='customer', source_id=customerId` holds are auto-consumed on a sale for that customer, partially (remainder active) then fully; another customer's sale bills saleable and leaves the hold untouched; retry never double-consumes; no customer-request events are produced. |
| Manual holds | `source_type='manual'` holds are never auto-consumed; `reservationIds:[id]` consumes exactly the named hold (partial then remainder), and rejects wrong product (`RESERVATION_PRODUCT_MISMATCH`), unknown (`RESERVATION_NOT_FOUND`) and inactive (`RESERVATION_NOT_ACTIVE`) ids. Naming customer-request holds without `customerRequestId` auto-binds that request. |
| Request auto-link | Two ready requests for the same customer+product are ambiguous: a customerId-only sale does not consume either. Naming one completes only it. Another customer with exactly one ready request is auto-linked by customerId alone. |
| Validation / rollback / race | Unknown request (404), wrong product/customer or anonymous sale (409), cancelled request (409), insufficient stock (`INSUFFICIENT_STOCK` with no movement/hold change). An injected `sale.posted` audit trigger failure rolls back the sale, reserved-state movements, consumed/active reservation rows, request state and audits together, then the same idempotency key succeeds on retry. Two concurrent sales for the same request yield exactly one 200 and one `REQUEST_ALREADY_COMPLETED` with one consumed reservation. |

## Gaps / follow-ups (not fixed here)

- **Reservation lifecycle (CRM-02 follow-up, task-73):** the pre-existing gaps — `expires_at` never swept,
  generic `POST /api/reservations` holds having no consume-on-sale path, and stale holds blocking saleability
  until manual release — are addressed by `tests/integration/reservation-lifecycle.test.ts` and the
  `inventory.ts` / `sales.ts` / `customers.ts` changes described above. Residual limits: the expiry sweep is
  lazy (on reads/sale commit) plus the explicit `POST /api/reservations/expire` endpoint; no background
  interval timer is started by the server, so an external scheduler still needs to call the endpoint if
  holds must expire without any read. There is deliberately no standalone "consume" endpoint — consumption
  only happens inside sale posting. Voiding or returning against a request-linked sale does not reopen or
  reduce the request's `fulfilledQtyBase`/status (the sale link stays posted/voided; a voided sale is
  excluded from fulfilment but the request is not automatically downgraded). A customer sale without
  `customerRequestId` only auto-links when there is exactly one open ready request for that customer+product;
  with several, the caller must pass `customerRequestId`. The POS UI does not yet send `customerRequestId`
  explicitly (the single-request auto-link covers the common counter path).
- **Not covered by this suite:** prescriptions/Rx gates and H1 register (own suite), OCR import → purchase
  post, supplier returns/claims settlement, sale voids, sale drafts, expenses, multi-day business-date
  rollover/shift handover, concurrent writers on separate DB connections, CSV exports, UI/Playwright
  journeys, and Windows/hardware behaviour. Cold storage, temperature logs and excursion quarantine
  (INV-08) are covered by the separate `tests/integration/coldchain.test.ts` suite and
  `docs/validation/cold-chain.md`. Reservation ↔ sales consumption and expiry are covered by the
  separate `reservation-lifecycle.test.ts` suite above, not by `cross-module-flow.test.ts`.
- Evidence here is a local macOS run of TypeScript and Vitest against temp SQLite databases. It is not
  Windows, low-end hardware, printer/scanner or Android evidence.
