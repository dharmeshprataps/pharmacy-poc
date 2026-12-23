# STK-01 — Wholesale PTR / party / company pricing and paid+free trade schemes

Issue: **#137 [STK-01] Wholesale PTR pricing, party/company price rules and paid/free trade schemes**
(P0, `pilot:stockist-must`; shared task `task-148`). Prerequisites reused: POS-11 offers/quotations
+ shared pricing engine (`priceBill`, offer discount separation), POS-01…POS-10 sale/FEFO/tender/
credit/holds, FIN-02/04/05 ledger + customer receipts, INV-08 lot gating, MD-06/Rx gates.

**Dependency waiver (lead-approved 23 Dec 2026):** board deps #6/#18/#20/#21/#22/#23/#24/#28/#61/#63/#64
are In Progress with merged cores + recorded residuals; #28 POS-11 merged via #135 (`d2000d7`). Waiver
recorded on issue #137 + task-148; `board.dependsOn` was not edited. Final slot for the migration is
**v21** after #134 v19 and #133 v20; the branch currently uses the branch-local **v19** placeholder.

## Scope delivered (narrow pilot vertical slice, one PR)

1. **Wholesale price-basis rules** (`wholesale_price_rules`, owner-managed, effective-dated):
   - Explicit basis: **PTR** (`ptr`), **approved wholesale rate** (`wholesale_rate`), **permitted party
     price** (`party_price`). The basis label + rule identity + stored rate/unit are snapshotted on
     the invoice line — legacy purchase `ptr` fields are never reinterpreted.
   - Scope dimensions: party (`customerId` **or** `customerCategory`, at most one; empty = any party)
     × product (`productId` **or** `productCategory` **or** `company` = `products.manufacturer`, at most
     one; empty = store default). Any customer selector needs a saved customer profile; a walk-in can
     use product/company/store-default rules only.
   - Rate is **per rate unit** (`rateUnitCode`, e.g. `pack`, `box`, base unit) and converted exactly to
     the line's sale unit with shared pack factors + `roundHalfUp`:
     `unitRate = roundHalfUp(ratePaise × lineUnitFactor, rateUnitFactor)`. Example: PTR ₹33.00 per pack
     (10 base) → box/case of 12 packs (120 base) = ₹396.00. The rate unit must be a sellable unit of
     the matched product; otherwise the rule is not usable and never silently guessed.
   - Optional **trade discount** `discountBp` (percent of the *paid* gross, roundHalfUp), priority,
     inclusive effective window evaluated on the store business date (state `active|scheduled|expired|
     archived`), notes, archive-only (no-delete trigger).
   - **Deterministic precedence** (same as documented in ARCHITECTURE):
     party tier: `customerId` match (3) > `customerCategory` match (2) > no party selector (1);
     product tier: `productId` (4) > `productCategory` (3) > `company` (2) > no product selector (1).
     Score = partyTier×10 + productTier (party-specific default 31 beats non-party product-specific 14).
     Ties: priority DESC → effectiveFrom DESC → code ASC → id ASC.
   - **No silent MRP fallback:** no usable effective rule → `409 WHOLESALE_RATE_UNRESOLVED` (with
     product/unit/customer/date + next actions); rate above the derived unit MRP → existing
     `400 PRICE_ABOVE_MRP`; zero/invalid rate refused at creation/override. Retail mode is untouched;
     only an explicit `saleMode:'wholesale'` takes this path.
   - **Manual override** (`manualRatePaise` + `overrideReason`) requires `wholesale.override` (**owner
     only**) → otherwise `403 WHOLESALE_OVERRIDE_FORBIDDEN`; missing reason
     `409 WHOLESALE_OVERRIDE_REASON_REQUIRED`; above MRP/zero → existing 400s. On success the line
     snapshots `price_basis='manual_override'`, the resolved rule context (id/code/name/rate), the
     manual rate, `override_reason`, `override_by`; the rule's trade discount is not applied; audit
     `wholesale.rate_overridden` records invoice/line/product/rule/rate/reason/by. Owner-owned rules
     are authorized like offers (trade-discount portion excluded from cashier manual-discount
     thresholds; a manual line discount still counts).
2. **Paid + free trade schemes** (`wholesale_trade_schemes`, owner-managed, effective-dated):
   - `paidQtyUnits` + separate `freeQtyUnits` in `applyUnitCode` (e.g. 10 paid + 1 free in `pack`, or
     1 paid + 1 free in `box`), optional party scope, product/category/company scope, priority,
     validity, archive-only.
   - **Explicit opt-in only**: the operator selects `tradeSchemeId` on the line; the server computes
     `free = floor(paidSchemeUnits / paidQtyUnits) × freeQtyUnits` in whole multiples and converts to
     the line sale unit exactly via pack factors (non-integral conversions → ineligible, never
     rounded). Free units are **never added silently**; `freeQtyUnits` without a scheme →
     `409 TRADE_SCHEME_REQUIRED_FOR_FREE`; supplied free qty must equal the scheme multiple →
     `409 TRADE_SCHEME_FREE_MISMATCH` (expected vs requested). Below minimum paid / wrong unit /
     archived / wrong party/product/company → `409 TRADE_SCHEME_NOT_ELIGIBLE` with reasons
     (`scheme_min_paid_not_met`, `scheme_unit_conversion_not_integral`, `scheme_archived`,
     `scheme_not_found`, scope mismatch…).
   - `quoteSale` returns `wholesale.lines[].eligibleSchemes` (eligible ones with computed free units,
     multiples, why, `policyBlocked`) so the UI offers a picker; auto mode never chooses a scheme.
   - Distinct from retail POS-11 offers and purchase schemes: wholesale mode never evaluates or
     persists retail offers (`offerIds` non-empty → `409 WHOLESALE_OFFERS_NOT_APPLICABLE`; bill-level
     manual discount → `409 WHOLESALE_BILL_DISCOUNT_NOT_ALLOWED`; explicit lots →
     `409 WHOLESALE_EXPLICIT_LOTS_NOT_SUPPORTED`; `unitPricePaise` → `400 WHOLESALE_RATE_INPUT_NOT_SUPPORTED`).
     `saleMode` omitted = retail, so retail quick-sale/purchase is unchanged.
3. **Scheme GST valuation / credit-note policy gate** (`wholesale_settings`, one row per store):
   - Default **unconfigured** (`scheme_gst_policy NULL`). Any quote/posting with free units is blocked
     with `409 WHOLESALE_SCHEME_GST_POLICY_UNCONFIGURED` and actionable guidance (owner opens
     Wholesale pricing → Scheme GST policy); paid-only wholesale lines still work.
   - The only supported synthetic option is **`zero_value_free_supply`**: free units carry **zero
     taxable value/payable** (gross = rate × paid units only), are included in physical stock, FEFO
     allocation, COGS, and invoice snapshots (`scheme_gst_policy`, policy reference, wholesale policy
     on the sale). The invoice records the policy and reference; the sale view exposes
     `wholesale: { saleMode, policy, policyReference }`.
   - Enabling requires a non-empty `policyReference` + explicit `attestation: true` (else
     `WHOLESALE_POLICY_REFERENCE_REQUIRED` / `WHOLESALE_POLICY_ATTESTATION_REQUIRED`); other policy
     values are refused (`WHOLESALE_SCHEME_GST_POLICY_UNSUPPORTED`), including credit-note variants —
     the application does not invent a tax rule or generate a credit note. This is a configurable
     synthetic policy, **not tax advice or a compliance determination**; real accountant validation
     remains open.
   - Clearing (`schemeGstPolicy: null`) returns to the blocked unconfigured state. All policy changes
     audit `wholesale.policy.updated`.
4. **Posting on the existing sale pipeline** (`createSale`/`prepareSale`, no second stock/ledger
   writer):
   - Wholesale line: paid qty (billable) + scheme free qty; **total physical base = (paid + free) ×
     unitFactor** allocated atomically by the shared FEFO planner in the same transaction; no
     reservation/stock movement on quote. `INSUFFICIENT_STOCK` for the **total** (including free)
     blocks before any write; any tender/credit/stock/Rx failure rolls everything back (one immutable
     invoice or none).
   - Invoice snapshot columns (`sale_lines`): `paid_qty_units`, `free_qty_units`, `paid_qty_base`,
     `free_qty_base`, `price_basis`, `price_rule_id/code/name/rate_paise/rate_unit/discount_bp`,
     `trade_scheme_id/code/name`, `scheme_gst_policy`, `override_reason`, `override_by`; `sales`:
     `sale_mode`, `wholesale_policy`, `wholesale_policy_reference`. `qty_units` = paid units,
     `qty_base` = total physical base. Lot allocations + COGS cover paid + free. Rule/scheme edits or
     archives later never change a posted invoice (snapshot verified in test).
   - Normal tender/cash/credit-limit/ledger/H1/Rx/audit/print paths apply: credit tender enforces the
     existing customer credit limit (`CREDIT_LIMIT_EXCEEDED`); the customer ledger entry is created by
     the existing finance path and a normal `POST /api/payments` receipt auto-allocates the invoice
     (test reconciles due → 0 + allocation = invoice total). Idempotent replay returns the same sale;
     a new key posts a new invoice (and is refused if stock is exhausted).
   - Rx/classification gates unchanged (H1 etc. still need a verified prescription; `prescriptionId`
     accepted on quote/post).
5. **Returns** (`createSaleReturn`): items accept `kind: 'paid' | 'free'` (default `paid`; `free` on a
   non-wholesale sale → `400 RETURN_KIND_NOT_APPLICABLE`); `sale_return_lines.return_kind` snapshots it.
   - Paid returns: exact cumulative proportional reversal of the paid gross/discount/taxable/CGST/SGST/
     IGST/total (same arithmetic as retail, denominators = paid base) — cash (open shift, negative
     cash movement) or credit (negative customer ledger entry) as before.
   - Free returns: **refund ₹0** (gross/taxable/tax/total reversed = 0; no cash movement or zero
     ledger entry), reverse the original lot-linked COGS and quarantine stock through the original
     invoice lot allocations (`sale_return_lots`). 
   - Caps are per kind: cumulative paid returns ≤ paid qty base, cumulative free ≤ free qty base
     (`409 RETURN_QTY_EXCEEDED` with kind/remaining details); no duplicate refund/stock; same-key
     replay is idempotent; lot COGS reversal is cumulative-exact.
   - A wholesale invoice can be voided via the normal owner void (restores all physical base, refunds
     the paid total); the sale is marked voided as usual.
6. **UI**
   - **`/billing?mode=wholesale` — “Wholesale counter”**: explicit Wholesale billing tab on
     `/billing` (retail billing remains the default and unchanged; tabs switch modes). Keyboard-first:
     search + Enter adds the first match (wholesale defaults to the largest sellable unit, e.g. box of
     12 bottles), editable unit / paid qty / scheme / free-qty override / rate override (owner only) /
     line-discount cells, scheme picker (explicit), resolved **basis badge + rule code** per line
     (PTR / Wholesale rate / Party price / Manual override), sticky bill summary (billable qty, free
     qty, total physical base units, taxable, discount, net payable), payment mode/reference, round
     off, blocked/unconfigured/Rx/override/reason validation states, and a posted-success panel with
     invoice / basis-scheme snapshot + invoice/receipt link.
   - **`/wholesale` — “Wholesale pricing & schemes”** (Operations nav; all roles can view, owner edits):
     Price-basis rules tab (list with scope/why/validity/state; create/edit/archive form covering
     basis, rate ₹, rate unit, trade %, priority, effective dates, party/category, product/category/
     company); Paid + free trade schemes tab (list + create/edit/archive form); Scheme GST policy tab
     (unconfigured warning, supported synthetic policy, reference + attestation, configured status,
     owner-only, limits). Read-only roles see a read-only note and no management controls.
   - Responsive captures at 1366×768 and 1024×768 in `docs/agent-ops/screens/pr-<N>/`.
7. **RBAC / audit**
   - `wholesale.rule.manage` — **owner only** (price rules, trade schemes, policy).
   - `wholesale.override` — **owner only** (manual rate override).
   - Wholesale billing uses existing `sale.create`; reads via `catalog.read` (all roles).
   - Audit: `wholesale.price_rule.created|updated|archived`, `wholesale.trade_scheme.created|updated|
     archived`, `wholesale.policy.updated`, `wholesale.rate_overridden`, plus sale.posted metadata
     (`saleMode`, `wholesalePolicy`, `wholesalePolicyReference`, `wholesaleLines`).
8. **Migration v19 (branch-local placeholder → final v21 after #134/#133)**
   - `src/server/migrations.ts` adds `stk01_wholesale_pricing_and_trade_schemes`:
     `wholesale_price_rules`, `wholesale_trade_schemes`, `wholesale_settings`, no-delete triggers on
     rules/schemes; `sales.sale_mode` (default `'retail'`, CHECK), `sales.wholesale_policy`,
     `sales.wholesale_policy_reference`, index `idx_sales_store_mode`; `sale_lines` paid/free qty/base
     + 13 snapshot columns; `sale_return_lines.return_kind` (default `'paid'`), index on
     `(sale_line_id, return_kind)`; backfill `paid_qty_units = qty_units`, `paid_qty_base = qty_base`
     for all existing (retail) lines. Additive only; v1–v18 untouched. Renumber to **v21** on sync
     after #134 (v19) / #133 (v20) merge; tests + docs updated then.
9. **Small shared-engine changes**: `priceBill` accepts `freeQtyUnits` (expected allocated base =
   `(qtyUnits + freeQtyUnits) × unitFactor`; gross stays `unitPrice × paid qty`; COGS/allocations
   cover total physical base; `PricedLine.freeQtyUnits`); non-splittable products may be sold in bulk
   units that are exact whole multiples of the pack (e.g. a box/case of 12 bottles) — loose base units
   remain blocked (existing tests still pass).

## API summary (all under `/api`)

| Method & path | Permission | Purpose |
| --- | --- | --- |
| `GET /wholesale/price-rules` | `catalog.read` | list/filter `status`/`basis`/`q`; computed state + why. |
| `POST /wholesale/price-rules` | `wholesale.rule.manage` | create effective-dated price-basis rule. |
| `GET/PATCH /wholesale/price-rules/:id`, `POST …/archive` | read / manage | view / edit active rule / archive (never delete). |
| `GET /wholesale/schemes`, `POST /wholesale/schemes` | read / manage | list / create paid+free scheme. |
| `GET/PATCH /wholesale/schemes/:id`, `POST …/archive` | read / manage | view / edit / archive. |
| `GET /wholesale/settings` | `catalog.read` | configured state, policy label/reference/attestation, message. |
| `PUT /wholesale/settings` | `wholesale.rule.manage` | record/clear synthetic policy (`zero_value_free_supply` only; needs reference + attestation) or clear. |
| `POST /sales/quote` + `POST /sales` | `sale.create` | `saleMode:'wholesale'` (default retail) + per-item `tradeSchemeId` / `freeQtyUnits` / `manualRatePaise` / `overrideReason`; quote returns `wholesale` block; sale returns immutable snapshots. |
| `POST /sales/:id/returns` | `return.create` | item `kind: 'paid'|'free'`; free refunds ₹0 (COGS/stock only); per-kind caps. |

Error codes added: `WHOLESALE_RATE_UNRESOLVED` (409), `WHOLESALE_RATE_INVALID` (409/400),
`WHOLESALE_RATE_UNIT_UNAVAILABLE` (409/400), `WHOLESALE_CODE_EXISTS` (409), `WHOLESALE_SCOPE_CONFLICT`
(409), `WHOLESALE_CUSTOMER_NOT_FOUND` / `WHOLESALE_PRODUCT_NOT_FOUND` (409),
`WHOLESALE_INVALID_RANGE` (409), `WHOLESALE_ARCHIVED` (409), `WHOLESALE_SCHEME_UNIT_UNAVAILABLE`
(409), `WHOLESALE_SCHEME_INVALID_MULTIPLE` (409), `WHOLESALE_SCHEME_GST_POLICY_UNCONFIGURED` (409),
`WHOLESALE_SCHEME_GST_POLICY_UNSUPPORTED` (409), `WHOLESALE_POLICY_REFERENCE_REQUIRED` (409),
`WHOLESALE_POLICY_ATTESTATION_REQUIRED` (409), `WHOLESALE_MODE_REQUIRED` (400),
`WHOLESALE_OFFERS_NOT_APPLICABLE` (409), `WHOLESALE_BILL_DISCOUNT_NOT_ALLOWED` (409),
`WHOLESALE_EXPLICIT_LOTS_NOT_SUPPORTED` (409), `WHOLESALE_RATE_INPUT_NOT_SUPPORTED` (400),
`WHOLESALE_OVERRIDE_FORBIDDEN` (403), `WHOLESALE_OVERRIDE_REASON_REQUIRED` (409),
`TRADE_SCHEME_NOT_ELIGIBLE` (409; `details.reasons[]`), `TRADE_SCHEME_FREE_MISMATCH` (409),
`TRADE_SCHEME_REQUIRED_FOR_FREE` (409), `RETURN_KIND_NOT_APPLICABLE` (400); existing
`PRICE_ABOVE_MRP`, `INSUFFICIENT_STOCK`, `CREDIT_LIMIT_EXCEEDED`, `RETURN_QTY_EXCEEDED`, Rx codes,
`UNIT_NOT_SELLABLE`, `UNKNOWN_UNIT` still apply.

## Acceptance scenarios → evidence

1. **Synthetic B2B order: 2 permitted products, pack/case order, approved paid/free scheme; reconcile
   request vs actual allocation/total base/taxable/COGS/invoice/credit/collection/receipt.**
   `tests/integration/stk01-wholesale.test.ts` › “prices two products by deterministic precedence,
   posts paid+free atomically with immutable snapshots, and reconciles stock/COGS/tax/invoice/credit/
   collection”: party stockist + PTR/party rules; Demo Vitamin C **10 paid + 1 free pack** (110 base,
   rate ₹33.00/pack, 5% trade discount) and Demo Cough Syrup **1 paid + 1 free box** (box = 12
   bottles, 24 base, ₹37.00/box). Observed: gross 36700, discount 1650, taxable 31295, CGST 1878,
   SGST 1877, total 35050, COGS 387; lots VC-A 110 / SY-A 24; saleable 150→40 and 24→0; credit ledger
   +35050 → customer receipt ₹350.50 → due 0 + allocation 35050; rule edit after posting leaves the
   invoice unchanged; idempotent replay same invoice; new key refused on stock. Also policy gate
   blocked the free scheme before the owner recorded the synthetic policy (see 2).
2. **Party-specific vs product/company default rate, expiry, unauthorized override, unrelated party
   isolation, changes after posting / no drift.**
   - Unit engine tests: precedence chain (party id > customer category > product id > product category
     > company > store default; party-default beats product-specific), ties (priority → effectiveFrom →
     code), expiry/scheduled/archived mismatch reasons, unrelated-party isolation.
   - Integration: `STOCKIST-RESP` (party category × category) wins for syrup; `PARTY-VITC` (party ×
     product) wins for VITC; `E2E`/company/default fallback in management test; later rule change
     patch (₹999.00, 0% discount) leaves the posted line at ₹33.00/5%/₹350.50; party categories
     normalized; expired/scheduled archived rules are listed with state and never price.
   - Override: cashier → 403 `WHOLESALE_OVERRIDE_FORBIDDEN`; owner without reason → 409
     `WHOLESALE_OVERRIDE_REASON_REQUIRED`; above MRP → 400 `PRICE_ABOVE_MRP`; zero → 400; valid owner
     override → 200 quote/sale with `price_basis:'manual_override'`, rule context, reason/by snapshot
     and one `wholesale.rate_overridden` audit event.
3. **Insufficient stock for free units, blocked/expired lot, ambiguous pack, zero/invalid rate,
   customer credit limit, duplicate post and interruption rollback; invalid transactions leave
   stock/accounting unchanged and allow draft correction.**
   Integration › “blocks unresolved/ambiguous rates, scheme/policy violations, unauthorized or bad
   overrides, credit-limit excess and stock-for-free; only valid owner override posts”: no rule /
   unusable rate unit → `WHOLESALE_RATE_UNRESOLVED`; unknown unit → `UNKNOWN_UNIT`; zero rate → 400;
   scheme below minimum/mismatch/unconfigured/archived/not-found; credit limit 100 paise → 409
   `CREDIT_LIMIT_EXCEEDED`; syrup 2 paid + 2 free boxes (48 > 24) → `INSUFFICIENT_STOCK` while
   paid-only 2 boxes fits; quarantined VC-A 140 → `INSUFFICIENT_STOCK`, release → 200; tender mismatch
   → rollback (no sale/stock/ledger). After all failures only the one valid override sale exists.
   (Expired/recalled lot eligibility is enforced by the shared FEFO planner used here; INV-08 tests
   cover those gates.)
4. **Partial paid and free returns with exact original price/tax/lot snapshots; no duplicate refund
   or inventory return.**
   Integration › “refunds paid returns proportionally, refunds nothing for free returns (COGS/stock
   only), caps paid/free cumulatively and replays idempotently”: sale 10 paid + 1 free VITC pack
   (₹330.00; taxable 29464; CGST 1768; SGST 1768; COGS 231). Return paid 20 base (cash): refund 6601
   (taxable 5893, CGST 354, SGST 354, COGS 42); replay idempotent. Return paid 80 base (credit):
   refund 26399 (taxable 23571, tax 2828, COGS 168), negative ledger entry, no cash movement; paid
   total 33000 exactly. Return free 10 base (credit): refund 0, taxable/tax 0, COGS 21, no cash or
   ledger row; original lot VC-A, qty 10 quarantined; free cap + paid cap → 409 `RETURN_QTY_EXCEEDED`;
   total quarantined 110, cogs reversed 231, refunds 33000; `kind:'free'` on retail → 400
   `RETURN_KIND_NOT_APPLICABLE`.
5. **Keyboard-only journey with time/keystroke count; Windows runtime evidence; 1366/1024 populated
   screens.**
   `tests/e2e/ui-zzzz-stk01-wholesale.spec.ts`: owner creates rule + scheme + policy through the real
   `/wholesale` screen (including unconfigured/attestation refusals), accountant read-only; cashier
   then performs the whole wholesale bill using only Tab/typing/Enter from `/billing?mode=wholesale`:
   search → Enter add → paid qty 10 → scheme type-ahead `E2E-PACK10+1` → post. **Measured: 61 key
   events, 1.25–1.30 s** (headless Chromium on the macOS host; includes waits for the 220 ms quote
   debounce; no pointer input). Verified immutable snapshots via API: 10 paid + 1 free, 110 base
   VC-A, PTR ₹33.00/pack, scheme E2E-PACK10+1, policy + reference, total ₹330.00, offers `[]`; retail
   `/billing` still shows the retail cart and no wholesale fields. 16 screens at 1366×768/1024×768
   in `docs/agent-ops/screens/pr-<N>/`. **Windows x64 CI / 4 GB hardware timing, 125% scaling,
   physical printer and real accountant/pharmacist validation remain open** (CI only; local VM stays
   stopped per WINDOWS-TESTING.md).

## Decisions, limits and honest gaps

- **No full ERP / no purchase-scheme change:** this is the STK-01 wholesale vertical slice; purchase
  schemes, supplier deals, STK-02 sale orders/challans/partial invoicing, company-wise reports, phone
  orders etc. are untouched/separate issues.
- **Scheme GST policy is a synthetic configurable gate:** only `zero_value_free_supply` is supported
  (free units zero taxable value, in stock/COGS, no credit note); unconfigured by default and blocks
  free units; enabling requires owner reference + attestation; other policies unsupported. No tax
  advice/compliance claim; **qualified accountant/pharmacist validation remains open** (#137 DoD).
- **Wholesale mode is explicit** (`saleMode:'wholesale'` / `/billing?mode=wholesale`); retail default,
  retail offers, POS-11 quotations and manuals are unchanged. Retail PO-11 offers never apply in
  wholesale mode (not just hidden — rejected).
- **Lot/batch:** wholesale posting allocates the **total** paid+free quantity by current FEFO; explicit
  lot pinning is not supported in wholesale mode (rejected with a clear error). Insufficient stock for
  free units blocks the whole posting; no partial posting.
- **Returns UI:** paid/free return kinds are implemented and tested on the returns API; the existing
  invoice/returns UI does not yet expose a paid-vs-free picker for wholesale invoices — returns for
  wholesale lines must use the API `kind` field for now (honest gap; follow-up UI wiring). The normal
  void path works for wholesale invoices.
- **Price rules do not override classification / Rx / MRP:** controls, schedules and MRP ceiling still
  apply; wholesale rate must be ≤ derived unit MRP (no above-MRP pricing).
- **Scheme selection in UI is explicit via picker/type-ahead; free qty cell is editable but must equal
  the scheme multiple** (server validates; mismatch is a clear 409). A scheme cannot be "partially"
  taken; select none for paid-only.
- **Tax-inclusive pricing:** all demo product rules are tax-inclusive; the wholesale rate is treated as
  the tax-inclusive line price by the shared `priceBill` (tax split derived). Tax-exclusive product
  rules continue to work through the same engine. Round-off optional per bill.
- **Per-unit rate is per chosen sale unit** with rate-unit conversion only from the rule's rate unit
  to the line unit; no compounding/percentage MRP recalculation beyond the explicit `discountBp`.
- **Company** is `products.manufacturer` (case-insensitive exact match, normalized); demo seed
  manufacturer is `Demo Labs Pvt Ltd (synthetic)`.
- **Free units and COGS:** under zero-value free supply, COGS includes free units (reported in
  `cogs_paise` and lot COGS snapshots); invoice taxable/payable excludes free value. No supplier
  credit-note/ITC claim is modelled.
- **Draft offers:** sale drafts can technically carry wholesale fields (schema shared) but the
  wholesale UI does not implement hold/resume; not claimed. (Existing retail drafts unchanged.)
- `wholesale_settings` is a per-store singletons table; no multi-store/company hierarchy.
- No real patient/shop data; all fixtures synthetic (`Demo Labs Pvt Ltd (synthetic)`, `Synthetic
  Stockist Party`, etc.). No fabricated evidence. Coder does not merge/approve screens.

## Verification commands & evidence (code head `1d88ab0`, branch-local v19 placeholder)

```text
$ npx tsc --noEmit                                   clean
$ npm run build                                      web bundle + dist/server.mjs OK

$ npx vitest run tests/unit/wholesale-pricing.test.ts
  Test Files  1 passed (1) / Tests  9 passed (9)

$ npx vitest run tests/integration/stk01-wholesale.test.ts
  Test Files  1 passed (1) / Tests  4 passed (4)

$ npx vitest run --maxWorkers=2 <14 affected suites: wholesale engine/integration, pricing unit, sales,
  returns, offers engine/integration, migrations unit/integration, backup, permissions, staff-orders,
  customers, cross-module>
  Test Files  14 passed (14) / Tests  137 passed (137)

$ npx vitest run --maxWorkers=2 (full suite)
  Test Files  1 failed | 58 passed (59)
       Tests  2 failed | 534 passed (536)
   failures: tests/integration/erp-migration.test.ts (2 ON-03 tests) under concurrent host load.
   Immediately rerun isolated:
$ npx vitest run --maxWorkers=2 tests/integration/erp-migration.test.ts
  Test Files  1 passed (1) / Tests  14 passed (14)
   (CI verify is the authoritative clean-runner full-suite result; no STK-01/POS-11/wholesale test failed.)

$ PHARMACY_E2E_PORT=4331 npx playwright test --reporter=line
  89 passed (2.0m)        — full Playwright incl. 2 new STK-01 specs
  STK01_KEYBOARD_JOURNEY keys=61 elapsedMs=1237   (keyboard-only wholesale bill: Tab/type/Enter only)

$ PHARMACY_E2E_PORT=4331 npx playwright test tests/e2e/ui-zzzz-stk01-wholesale.spec.ts
  2 passed (4.4s)         (isolated; full suite passes too after tolerating multi-lot VC-A)
```

Notes: the STK-01 e2e spec runs after `ui-zzz-pos11-offers` and consumes 110 VC-A base (10 paid + 1 free
pack); the shared seeded e2e store resets on each full run and leaves enough VC-A for it (FEFO may draw
from more than one same-batch VC-A lot after earlier receipt specs, so the assertion checks the allocation
total 110 across batch VC-A). The migration unit test count is 14 (includes the new v18→v19 backfill test);
integration migrations + backup + permissions = 24 tests pass together. Host-load flakes are reported
honestly and rerun isolated; CI verify is authoritative.

**Screens:** 16 real captures at 1366×768 and 1024×768 (`scripts/capture-ui-stk01-wholesale.mjs` on a fresh
seeded server): wholesale-rules-empty-1366; wholesale-rule-form-1366; wholesale-rules-list-1366;
wholesale-rules-list-1024; wholesale-scheme-form-1366; wholesale-schemes-list-1366;
wholesale-policy-unconfigured-1366; wholesale-billing-empty-1366; wholesale-billing-policy-blocked-1366;
wholesale-billing-lines-1366; wholesale-billing-lines-table-1024; wholesale-billing-lines-1024;
wholesale-posted-1366; wholesale-billing-override-1366; wholesale-readonly-accountant-1366 (+ screens.json).
Manifest at the final code head; conductor per-screen approval requested.

## Files

- `src/server/migrations.ts` — v19 `stk01_wholesale_pricing_and_trade_schemes` (→ v21 at merge).
- `src/server/services/wholesale-pricing.ts` — pure engine (precedence, effective dates, pack/box
  conversion, paid/free multiples, policy gate).
- `src/server/services/wholesale.ts` — rule/scheme/settings CRUD + validation + RBAC/audit + line
  resolution (price rule or permitted override, explicit scheme, eligible schemes, policy gate).
- `src/server/routes/wholesale.ts`, `src/server/app.ts` — REST routes + mount.
- `src/server/services/sales.ts` — `saleMode:'wholesale'` pricing path, paid+free FEFO posting,
  immutable snapshots, `quote.wholesale`, overrides audit, paid/free return kinds/caps/zero refunds;
  non-splittable whole-multiple bulk units allowed. `src/server/services/pricing.ts` — `freeQtyUnits`
  support in `priceBill`.
- `src/shared/permissions.ts` — `wholesale.rule.manage`, `wholesale.override` (owner only).
- `src/client/pages/WholesaleBillingPage.tsx`, `src/client/pages/WholesalePricingPage.tsx`,
  `src/client/pages/BillingPage.tsx` (mode wrapper/tabs), `src/client/routes.ts`, `src/client/App.tsx`,
  `src/client/styles.css`.
- `tests/unit/wholesale-pricing.test.ts`, `tests/integration/stk01-wholesale.test.ts`,
  `tests/e2e/ui-zzzz-stk01-wholesale.spec.ts`, migrations/permissions/backup tests.
- `scripts/capture-ui-stk01-wholesale.mjs`, `docs/agent-ops/screens/pr-<N>/`, this doc,
  `docs/architecture/ARCHITECTURE.md`.
