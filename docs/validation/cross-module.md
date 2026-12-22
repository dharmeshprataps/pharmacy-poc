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

## Gaps / follow-ups (not fixed here)

- **Reservation lifecycle:** `expires_at` is stored on reservations but no service or sweeper transitions
  an expired active reservation; only `completeCustomerRequest` marks reservations `consumed`. A
  reservation created through `POST /api/reservations` (non-`customer_request` source) has no automatic
  consume-on-sale path and must be released manually. Reserved stock does block POS saleability (covered
  above and in the inventory suite), so stale holds can keep stock unsellable until released. This is
  pre-existing and outside this test-only change; it should be handled with the CRM-02/reservation
  follow-up.
- **Not covered by this suite:** prescriptions/Rx gates and H1 register (own suite), OCR import → purchase
  post, supplier returns/claims settlement, sale voids, sale drafts, expenses, multi-day business-date
  rollover/shift handover, concurrent writers, CSV exports, UI/Playwright journeys, and Windows/hardware
  behaviour. `RESERVATION` ↔ sales consumption beyond the availability/release seam above is also not
  covered.
- Evidence here is a local macOS run of TypeScript and Vitest against temp SQLite databases. It is not
  Windows, low-end hardware, printer/scanner or Android evidence.
