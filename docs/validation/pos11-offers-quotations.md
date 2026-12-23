# POS-11 — Customer discounts, non-drug offers and institutional quotations

Issue: **#28 [POS-11] P1 — Customer discounts, offers and institutional quotations**
(shared task `task-123`). Requirement index: POS-11 (Billing, P1, stage E). Prerequisites
reused: **POS-03** (quantity, discount and safe-pricing controls — `priceBill` / threshold
engine) and **POS-05** (walk-in/customer/B2B billing profiles).

This document records what was implemented, the deterministic rule semantics, product
decisions / honest limits, the API surface and reproducible evidence. Screenshots are in
the PR's `docs/agent-ops/screens/pr-<N>/` manifest (conductor-approved separately).

## Scope delivered

**Offers / pricing rules** (`discount_offers`, owner-managed):
- Effective-dated (`valid_from … valid_to`, inclusive, evaluated against the **store
  business date**), with computed state `active | scheduled | expired | archived`.
- Eligibility selectors (all specified selectors must match):
  - customer: specific `customerId`, `customerType` (`individual|business`), and/or
    `customerCategory` (new `customers.customer_category`, e.g. `senior_citizen`,
    `institution`, `retail`, `staff`; normalized lower-case). **Any customer selector needs
    a saved customer profile** — walk-in callers only receive generic offers.
  - product: `productId`, `productCategory` (catalogue category, e.g. `Wellness`),
    `unitCode` (sale unit, e.g. `pack`) and `minQtyUnits` (minimum sale units per line).
  - Two kinds: `customer_discount` (customer/category discounts; may target any non-blocked
    product, H/H1 allowed — the Rx gate is untouched) and `non_drug_promotion` (**only**
    OTC, non-prescription lines: rule `schedule='otc'`, no prescription requirement). A
    product-specific non-drug promotion can only be created for such a product; category
    promotions skip Rx/scheduled lines at application.
  - Schedule X / NDPS / unverified classifications can never be targeted or discounted.
- Discount values: either **percent off the line gross** (`discountBp`, basis points
  0–10000, rounded half-up to whole paise) or **flat rupees off per sale unit**
  (`flatPerUnitPaise × qtyUnits`), never both. Optional **`maxDiscountPaise` cap per line**
  and **`priority`** (−1000…1000, higher wins). **`stackable`** true = combines with other
  stackable offers; false = exclusive (wins alone).
- Determinism where rules overlap, per line (pure engine in `services/offers.ts`):
  1. Candidates = active rules whose validity covers the business date, whose customer,
     product, category, unit and min-qty selectors match, and whose kind allows the line.
  2. If any candidate is **exclusive**, the single best exclusive applies — **priority DESC**,
     then **larger computed discount DESC**, then **code ASC**, then id ASC. Stackables do
     not combine with an exclusive.
  3. Otherwise every stackable candidate applies (priority DESC, then **larger computed
     discount DESC**, then **code ASC**, then **id ASC** — the same deterministic order as
     exclusive candidates; when the remaining discountable amount runs out, the larger
     discount wins before the code tie-break); each amount is computed on the line gross
     (not compounded) and capped by its own per-line cap and the line's remaining
     discountable amount (`gross − manual discount`).
  4. Total discount never exceeds line gross; the offer never changes unit price or MRP;
     `PRICE_ABOVE_MRP`, below-cost policy (`sales.blockBelowCost`), GST and round-off stay
     exactly the existing `priceBill` behaviour.
- **Selection**: `offerIds` on `POST /api/sales`, `/api/sales/quote` and sale drafts —
  omitted = auto-apply the deterministic best eligible offers (normal counter default);
  `[]` = no offers; a list = apply the selected eligible offers, **still resolved by
  priority/exclusivity if several are selected**. An explicit selection is refused with
  **409 `OFFER_NOT_ELIGIBLE`** (per-offer reasons; nothing priced, posted or written)
  **only** when a selected offer is unknown, ineligible for **every** cart line (expired,
  archived, not-yet-valid, wrong customer/category/product/unit, below min qty, a
  non-drug promotion on a Rx/scheduled-only cart) or has **zero effective discount** on
  every line (e.g. the manual discount already consumes the whole gross). An **eligible
  offer that is merely suppressed by overlap resolution is NOT rejected**: selecting an
  eligible exclusive together with a stackable applies the exclusive only; selecting two
  exclusives applies the higher-priority one (priority → computed discount → code); the
  winners are resolved deterministically as above, non-winning eligible offers **contribute ₹0
  on those lines (this is not an error)**, stay in `offers.available` with `applied: false`
  and the UI explains why (“exclusive … wins”).
  The quote still returns `offers.available` (all eligible offers for the cart, with
  potential amount + why) so the UI can show tick-boxes even when none is selected.
- **Pricing parity & threshold semantics**: the offer amount is part of the line
  `discountPaise` and goes through the same `priceBill` → GST/taxable/round-off/COGS and
  later return reversal arithmetic. `priceBill` now accepts `offerDiscountPaise` (the
  authorized offer portion) and reports it on the line/totals; **cashier discount
  thresholds apply only to the manual (non-offer) part of a line discount** — a 20% rule
  managed by the owner is pre-authorized and needs no `sale.discount.override`; a manual
  discount over the limit still requires the owner override (`403 DISCOUNT_THRESHOLD_EXCEEDED`).
- **Audit**: `offer.created`, `offer.updated` (before/after), `offer.archived`. Applied
  offers are persisted as an append-only `sale_offers` snapshot (offer code/name/kind,
  total, per-line allocations, "why" reason) in the same transaction as the sale; the
  `sale.posted` audit row includes `offerDiscountPaise` and `appliedOffers`, and
  `sale_lines.offer_discount_paise` keeps the authorized portion per line. Offers are
  archived, never deleted (DB trigger); no offer is seeded by default so existing POS
  totals are unchanged.

**Institutional quotations** (`quotations` + `quotation_lines`):
- A saved, active customer (typically business/institution, e.g. `Demo Clinic
  (Synthetic)` with category `institution`); required validity window `validFrom … validUntil`
  (inclusive) plus notes/terms, optional prescription link and optional whole-rupee round-off.
- Lines: product + sale unit + whole sale units (+ optional notes), optional **negotiated
  unit price** (must be ≤ lot MRP; blank = catalogue MRP) and optional **line discount**
  (rupees off gross). Priced by the same `quoteSale`/`priceBill` engine as a sale; the
  frozen `pricing_snapshot_json` and `quotation_lines` store the quoted unit price, MRP
  basis, gross, discount, taxable, GST, round-off and totals. Offers are **not**
  auto-applied to a quotation (its negotiated price/discount is the agreed price); the
  converted sale carries `offerIds: []` so its total equals the quote.
- Lifecycle (audited): `open → accepted → converted`; `open|accepted → cancelled`;
  `open|accepted` past `validUntil` is computed **expired**. `accept` records who/when/note
  and is idempotent (repeat accept returns the same acceptedAt); an accepted quote is locked
  for edits; `PATCH` (validity/notes/terms/prescription link) is allowed only while open.
  `cancel` is state-idempotent; a converted quotation cannot be cancelled/edited/
  re-converted (new key → 409 `QUOTATION_ALREADY_CONVERTED`). `open` → convert is
  `QUOTATION_NOT_ACCEPTED`; expired → `QUOTATION_EXPIRED`.
- **Conversion revalidation** (`POST /quotations/:id/convert`, one transaction + idempotent):
  checks acceptance, validity window and the quotation's business date; re-runs `quoteSale`
  at **current** lot MRP/FEFO/tax rules and compares every line's effective unit price,
  gross, discount, taxable, **tax rate (`taxRateBp`), inclusive/exclusive flag
  (`taxInclusive`), CGST/SGST/IGST split** and line total plus the bill total against the
  frozen snapshot → any difference is `409 QUOTATION_PRICE_CHANGED` (details: quoted vs
  current, changed fields; also covers `PRICE_ABOVE_MRP` when a negotiated price is now
  above MRP). Comparing the tax fields matters because a GST-rate change, a switch between
  tax-inclusive and tax-exclusive, or a customer-state change (intra-state CGST+SGST →
  inter-state IGST) can alter the tax liability/split **while the total stays the same**;
  such a change is refused and asks for a re-quote. Current
  lot availability is checked by the same quote (e.g. `409 INSUFFICIENT_STOCK`); the normal
  Rx gate is evaluated (`RX_REQUIRED` / `RX_VERIFICATION_REQUIRED` / `RX_QUANTITY_EXCEEDED`
  …) using the **effective prescription link**: `conversion.prescriptionId ?? quotation.prescriptionId`.
  **Override rule (explicit):** a `prescriptionId` supplied on convert **overrides** the
  quotation's stored link for that sale (`input.prescriptionId ?? row.prescription_id`); the
  Rx gate validates the effective (conversion) prescription; the posted sale carries the
  effective prescription id/line; the quotation view keeps its originally stored
  `prescriptionId` (the frozen quote record) — it does not silently rewrite history. If
  convert omits `prescriptionId`, the stored quotation link is used. Covered by integration
  test “conversion prescriptionId overrides the stored quotation link for the sale; the
  quotation keeps its stored link” (stored Rx A, conversion Rx B → sale under B, quotation
  still shows A, H1 register links the sale once). On any
  failure **no sale, stock movement or ledger entry is written and the quotation stays
  accepted** (can be converted once the cause is fixed). On success a **normal sale** is
  posted through `createSale` (normal invoice number, GST, tender, shift, credit-limit,
  H1-register, ledger and audit rules; tender allocations must add to the quoted total,
  otherwise the normal `TENDER_MISMATCH`); `sales.quotation_id` links the invoice,
  `quotations.converted_sale_id` links back, and the quotation becomes `converted`.
  Replay with the same idempotency key returns the original result and does not post twice.
- **Audit**: `quotation.created`, `quotation.updated`, `quotation.accepted`,
  `quotation.cancelled`, `quotation.converted`. Quotations/lines are never deleted (DB
  triggers); cancel instead.
- **RBAC**: `offer.manage` — **owner only** (rules authorize discounts; mirrors the
  owner-only `sale.discount.override`); `quotation.manage` — owner, pharmacist, cashier;
  conversion also needs `sale.create` (all three hold it). Every role with `catalog.read`
  (all five roles) can view offers/quotations read-only. The customer category field is
  editable via the customer API (`customerCategory`, `customer.manage`), and both seeded
  demo customers carry categories (`retail`, `institution`).

**UI**
- New `/offers` screen ("Offers & quotes" under Operations): *Discounts & offers* tab with
  rule list (why/eligibility, validity, priority/stacking, state, Edit/Archive) and an
  owner-only create/edit form (all selectors, percent/flat, cap, priority, stackable,
  dates, customer/product category, unit, min qty); *Institutional quotations* tab with
  list, create form (customer picker, validity, notes/terms, prescription link, round-off,
  dynamic product/unit/qty/negotiated price/line-discount lines), detail (totals, lines,
  lifecycle), Accept (with note), Cancel (reason), Convert (tender mode/amount/reference,
  Rx id; shows the resulting invoice link). Read-only roles see a read-only note and no
  management controls.
- Counter billing (`BillingPage`) shows an **“Offers & discounts”** panel when eligible
  offers exist for the current cart/customer: each eligible offer with tick-box, why
  (customer/category/product/min-qty/validity/priority/cap), applied amount and per-line
  breakdown. Auto-apply by default; unticking/adding switches to explicit `offerIds`
  (a change of cart/customer resets to auto so a stale id can never block checkout);
  “Use best offers” restores auto. The server remains authoritative for every price.
- 1024×768 and 1366×768 captures cover the offers list/form, billing offer application,
  quotation form/detail lifecycle and an expired quotation, plus an accountant read-only
  view (see `docs/agent-ops/screens/pr-<N>/`).

## Review follow-up — architect blocking finding: explicit selection overlap (fixed)

The architect found that an explicit `offerIds` selection containing an eligible
exclusive **plus** an eligible stackable (or two eligible exclusives) returned
`409 OFFER_NOT_ELIGIBLE`: the deterministic engine correctly applied the exclusive
winner, but the rejection pass marked every selected-but-not-applied offer as
“no_applicable_lines” and `evaluateOffersForSale` threw on that. The contract is that
selection is **still resolved by priority/exclusivity** — the exclusive wins — not that
a suppressed-but-eligible offer invalidates the selection. Fixed in `evaluateOffers`:
a selected offer is rejected only if it is unknown, not in `available` because it is
ineligible for every line, or has zero effective discount everywhere it could apply
(`discount_amount_zero`); any offer in `available` (eligible for ≥1 line) is never
rejected merely because an exclusive/priority/cap resolution left it unapplied. The
`available[].applied=false` state drives the UI note “Not applied — the exclusive offer
… wins on these lines (priority first)”, and the billing panel copy states the
exclusive/stackable rule. Tests: unit `offers-engine.test.ts` › “explicit selection
resolves exclusive vs stackable and exclusive vs exclusive by priority — suppressed
eligible offers are not rejected” (exclusive+stackable → exclusive only, no rejected;
two exclusives → higher priority wins even with smaller discount; mixed with an expired
id → only that id rejected; zero-effect manual-consumed selection → `discount_amount_zero`);
integration › “selecting an eligible exclusive plus a stackable (or two exclusives)
applies the winner instead of returning OFFER_NOT_ELIGIBLE” (quote 200 + winner 630,
available applied flags, posted sale snapshot; archived id in selection still 409, no
sale). This replace the earlier “any selected ineligible → 409” reading for
eligible-suppressed offers; truly ineligible/unknown selections still 409 as before.

## Review follow-up — tax basis/split revalidation (architect item 2)

`convertQuotation` revalidation now compares **`taxRateBp`, `taxInclusive`, `cgstPaise`,
`sgstPaise`, `igstPaise`** in addition to unit price, gross, discount, taxable, line total
and bill total against the frozen `quotation_lines` snapshot. This closes the gap where a
GST-rate change, an inclusive/exclusive flip or an intra-state→inter-state change could
alter tax liability/split while leaving the total unchanged. Integration test ›
“revalidation catches tax-rate, tax-inclusive and tax-split (CGST/SGST vs IGST) changes
even when the total is unchanged”: (a) set the customer state 27→29 → 409 with changed
cgst 161→0, sgst 160→0, igst 0→321, same total ₹30.00; (b) `tax_inclusive` 1→0 → 409 with
`taxInclusive` 1→0; (c) `gst_rate_bp` 1200→500 → 409 with `taxRateBp` 1200→500; restore →
converts at ₹30.00 with cgst 161/sgst 160/igst 0, one sale.

## Review follow-up — lot/batch, expiry and void semantics (architect item 3)

**Quotation = price offer, not a stock reservation.** Creating/accepting a quotation moves
no stock and creates no reservation row (asserted: saleable quantities and reservation
count unchanged). **Conversion uses current FEFO** lot allocations and does not pin lots
at quote time: integration test adds `EXP-30-B` at the same ₹25 MRP as `EXP-30`; an
unrelated cash sale consumes 20 base FEFO from `EXP-30` (leaving 5) while the accepted
quote is for 20 base; conversion succeeds at the unchanged ₹50.00 and the sale uses
5 × EXP-30 + 15 × EXP-30-B (FEFO), leaving EXP-30 0 / EXP-30-B 5; the quotation snapshot
stays frozen. A shortage refuses with `INSUFFICIENT_STOCK` (acceptance-3 test) and a
price/tax difference refuses with `QUOTATION_PRICE_CHANGED`. **Accepted-then-expired** cannot
convert: accept a quote valid only for 22 Dec, roll the store business date to 23 Dec →
state `expired`, `canConvert:false`, convert → `409 QUOTATION_EXPIRED`, no sale (the
`QUOTATION_EXPIRED` check runs before the accepted check; now explicitly tested for an
accepted quote). **Void-after-convert:** convert then owner-void the invoice → sale
`voided` (stock restored via the normal void path), quotation stays `converted` with
`convertedSale { id, status: 'voided' }`, `canAccept/canConvert/canCancel` all false,
`convertedAt` unchanged, re-convert (new key) → `QUOTATION_ALREADY_CONVERTED`; no posted sale
remains for the quotation. The invoice reversal is the correction path; a quotation is
never reopened.

## Review follow-up — held sale drafts carry offers; category normalization (reviewer minor)

- **Held drafts:** `offerIds` travel in the held draft payload (validated by
  `draftPayloadSchema`, shown back in `payload.offerIds`). Posting a draft re-evaluates
  offers in `prepareSale`: draft A with explicit `[DRAFT20]` posts at ₹67.20 with
  `sale_offers` snapshot; draft B with `[DRAFT10-TEMP]` is refused after that rule is
  archived (`409 OFFER_NOT_ELIGIBLE`, `offer_archived`), stays `held`, nothing posted; the
  cashier re-posts with `payload: { offerIds: [DRAFT20], tenders: … }` → ₹33.60 and posted.
- **Customer category consistency:** offers now use the same exported
  `normalizeCustomerCategory` as customer profiles (trim + lowercase + allowed-character
  regex, max 60, `INVALID_CUSTOMER_CATEGORY`). Integration assertions: `Senior_Citizen` on
  both customer and offer → `senior_citizen`; `'  Institution  '` on an offer →
  `institution`; `'no!!'` refused 400 with `INVALID_CUSTOMER_CATEGORY`.
- **Doc wording:** suppressed eligible offers **apply ₹0** on the lines won by the
  exclusive/priority winner — they are not an error and not rejected. The billing panel
  shows “Not applied — contributes ₹0 on these lines; exclusive offer “…” wins”.

## Data model — migration v18 (final wave-2 slot: v16 MD-06, v17 EXP-05, v18 POS-11)

`src/server/migrations.ts` adds **v18 `pos11_offers_and_quotations`** after v17
(`expiry_followup_tasks`; v16 = MD-06 `composition_reference_and_rx_substitution`),
creating:
- `discount_offers` (rule definitions; `UNIQUE(store_id, code)`; checks: one discount
  mechanism, valid range, kind/type/status domains; DELETE trigger → archive instead).
- `quotations` (header: `quote_no` `QT-nnnn` per store unique, customer + snapshot,
  status, validity, notes/terms, prescription link, pricing snapshot, quoted totals,
  acceptance/conversion/cancellation stamps; `UNIQUE(store_id, quote_no)`; DELETE trigger).
- `quotation_lines` (frozen line snapshots; `UNIQUE(quotation_id, line_no)` +
  `UNIQUE(quotation_id, product_id)`; DELETE trigger).
- `sale_offers` (append-only applied-offer snapshots per sale; `UNIQUE(sale_id, offer_id)`;
  UPDATE/DELETE triggers).
- `ALTER TABLE customers ADD COLUMN customer_category TEXT`;
  `ALTER TABLE sales ADD COLUMN quotation_id TEXT REFERENCES quotations(id)`;
  `ALTER TABLE sale_lines ADD COLUMN offer_discount_paise INTEGER NOT NULL DEFAULT 0`.
Additive-only: no existing row is rewritten; all new columns are nullable/defaulted.
**Final wave-2 slot:** the branch was synced onto main `c27a57c` (v16 MD-06, v17 EXP-05)
and POS-11 was renumbered from its branch-local v16 placeholder to **v18**; v5–v17 are
untouched. `tests/unit/migrations.test.ts` asserts the contiguous v1–v18 list, fresh DB,
the v5→latest, v11→latest, v14→latest, v15→latest and v16→latest upgrades, a dedicated
**v17→v18** upgrade preserving rows/timestamps, the v18 objects/columns/triggers, and
`tests/integration/migrations.test.ts` (v13→v14 upgrade now through v18) +
`tests/integration/backup.test.ts` pin schema **v18**.

## API summary (all under `/api`, authenticated + store-scoped)

| Method & path | Permission | Purpose |
| --- | --- | --- |
| `GET /offers` | `catalog.read` | list/filter `status` (active/archived), `kind`, `q`, `limit`, `offset`; returns computed `state` + `why`. |
| `POST /offers` | `offer.manage` (owner) | create rule. |
| `GET /offers/:id` | `catalog.read` | rule view. |
| `PATCH /offers/:id` | `offer.manage` | edit an active/scheduled/expired rule (before archive). |
| `POST /offers/:id/archive` | `offer.manage` | archive (never deleted; archived never applies). |
| `GET /quotations` | `catalog.read` | list/filter `status` (open/accepted/converted/cancelled/expired/active), `customerId`, `q`. |
| `POST /quotations` | `quotation.manage` + `sale.create` | create a priced institutional quotation (`idempotencyKey` optional). |
| `GET /quotations/:id` | `catalog.read` | detail incl. lines, totals, state, acceptance/conversion/cancel info. |
| `PATCH /quotations/:id` | `quotation.manage` | edit validity/notes/terms/prescription link while open. |
| `POST /quotations/:id/accept` | `quotation.manage` | record customer acceptance `{note?}` (idempotent). |
| `POST /quotations/:id/cancel` | `quotation.manage` | cancel `{reason?}` (state-idempotent). |
| `POST /quotations/:id/convert` | `quotation.manage` + `sale.create` | `{idempotencyKey, tenders, shiftId?, prescriptionId?, notes?}` → revalidate + post normal sale + link. |

Sale/quote additions: `offerIds?: string[]` on `POST /api/sales`, `POST /api/sales/quote`
and sale-draft payloads. Quote response adds `offers: {mode, applied, available, rejected,
lineDiscounts, totalOfferDiscountPaise}`; sale detail adds `offers[]` (snapshot) and
`quotation {id, quoteNo, status} | null`; sale lines include `offer_discount_paise`.
Error codes added: `OFFER_NOT_ELIGIBLE` (409; reasons in `details.selections`),
`OFFER_CODE_EXISTS` (409), `OFFER_ARCHIVED` (409), `OFFER_PRODUCT_NOT_NON_DRUG` (409),
`OFFER_PRODUCT_BLOCKED` (409), `OFFER_INVALID_RANGE` (400), `OFFER_CUSTOMER_SELECTOR_CONFLICT`
(400), `INVALID_OFFER` (400), `QUOTATION_NOT_ACCEPTED` (409), `QUOTATION_EXPIRED` (409),
`QUOTATION_NOT_YET_VALID` (409), `QUOTATION_PRICE_CHANGED` (409), `QUOTATION_ALREADY_CONVERTED`
(409), `QUOTATION_CANCELLED` (409), `QUOTATION_ACCEPTED_LOCKED` (409), `DUPLICATE_QUOTATION_LINE`
(400), `QUOTATION_INVALID_RANGE` (400).

## Decisions, limits and honest gaps

- **Offers are non-stacking with exclusivity as defined above; amounts are computed on the
  line gross, not compounded.** Caps are per line per offer; no bill-level offer cap.
  Offer amounts never exceed line gross − manual discount, never change unit price (MRP
  cap) and never bypass the Rx gate or blocked schedules.
- **Only owner-managed rules authorize a discount without override.** The existing
  `sale.discount.override` (owner only) and manual line/bill threshold rules are unchanged;
  the offer portion is excluded from the manual threshold. The bill-level manual discount
  threshold is unchanged.
- **General advance settlement is not part of POS-11** (unchanged from CRM-04): a credit
  tender is only covered by an existing advance in the trusted staff-order completion path.
- **No time-based offer scheduling worker** — states are computed at read/quote time from
  the store business date; `scheduled`/`expired` rules simply never match. No automatic
  notifications/campaigns; offers never read purchase history or infer treatment needs.
- **Quotations are priced and revalidated, not reserved.** A quotation does not hold stock
  (stock is only checked/reserved at conversion); if stock or **price/tax basis** moves
  before posting, conversion is refused (`QUOTATION_PRICE_CHANGED`, `INSUFFICIENT_STOCK`)
  and the quotation stays accepted for a re-quote (or cancellation). **Lot/batch semantics:**
  the quote freezes a price, not lot allocations — conversion re-plans **current FEFO** at
  posting, so an equal-price batch change (e.g. the first batch is consumed by another
  sale and a later same-MRP batch is used) converts at the quoted price using the current
  lots; only a price/tax difference or a stock shortage refuses. Lots are not pinned at
  quote time. An **accepted quotation that later expires** cannot convert
  (`QUOTATION_EXPIRED`). **Void-after-convert:** voiding the converted invoice (normal
  owner void) leaves the quotation `converted` (`convertedSale.status = voided`); it is
  never reopened or re-converted — the invoice reversal is the correction path. A
  converted quotation cannot be edited/cancelled; reverse the invoice through a sales
  return/void as usual. Cancelling an expired/cancelled/converted quotation follows the
  state rules.
- **Quotation lines are frozen after creation**; validity/notes/terms/prescription link are
  editable only while open. No revision history table beyond `audit_events`; no PDF/print
  quotation document (the screen + API view are the quote; print/export can be a later
  enhancement). No emailing/WhatsApp of quotations (no online integration; local-first).
- **Negotiated prices can be any amount 1 paise..MRP**; the line discount is a rupee amount
  and cannot exceed line gross (priceBill `DISCOUNT_EXCEEDS_GROSS` / `BILL_DISCOUNT_EXCEEDS_NET`
  apply). A quotation total is the accepted price; the conversion never auto-applies offers
  on top.
- **Customer category is free-form normalized text** (lower-case letters/digits/space/_/-),
  managed via the customer API; it is not a fixed enumeration. A customer can hold one
  category; roles are unaffected.
- **No seeded offers** (so existing POS totals/regression suites are untouched); both demo
  customers carry categories. All tests use synthetic products/customers.
- **Platforms:** automated evidence is macOS host + Chromium; Windows x64 CI runs the same
  unit/integration/e2e suite; no Windows/Android hardware benchmark is claimed for this
  issue. Core pricing/offers/quotes are fully local (SQLite) with no WAN dependency.
- **Migration numbering:** POS-11 takes the final wave-2 slot **v18** after v16 MD-06 and
  v17 EXP-05; v5–v17 are unchanged (renumbered from the branch-local v16 placeholder on
  sync with main `c27a57c`).

## Acceptance scenarios → evidence

1. **Apply allowed discount to selected eligible rows and show why.**
   - `tests/integration/offers-quotations.test.ts` › “applies a customer-category rule only
     to the eligible row, explains it, bypasses the cashier threshold only for the
     authorized offer part, and persists the snapshot”: senior-citizen + Wellness +
     min-2-pack 20% rule on a 2-line cart → only the Vitamin C row is discounted (₹16.80),
     Para row untouched; quote `offers.applied[].lines[].reason` + `why`; totals match the
     shared `priceBill` result (gross 11400 → discount 1680 → total 9720; taxable/cgst/sgst
     exact); 20% > 10% cashier threshold but no override required; sale persists
     `sale_offers`, `sale_lines.offer_discount_paise`, audit `appliedOffers`; explicit `[]`
     sells at plain price; too-small qty → `OFFER_NOT_ELIGIBLE` (`min_qty_not_met`).
   - `tests/unit/offers-engine.test.ts` (9 tests): eligibility/reasons, walk-in vs saved
     customer, non-drug promotion skips Rx lines, exclusivity beats stackables, priority
     tie-breaks (discount then code), stacking sum + cap + remaining-gross cap, explicit
     selection/empty selection, determinism across input permutations.
   - UI: `ui-zzz-pos11-offers.spec.ts` (first test) — owner creates rule in `/offers`;
     cashier sees the “Offers & discounts” region with why + −₹6.30 on a ₹42 row, total
     ₹35.70; untick → ₹42.00; “Use best offers” → ₹35.70; posts; API detail carries the
     `E2E-INST15` snapshot (`discountPaise 630`, why). Screens: `billing-offer-applied-*`.
2. **Expired or ineligible offer does not alter price; unauthorized override rejected.**
   - Integration › “expired / wrong-customer / wrong-category sales are refused without
     changing price, non-drug promos skip Rx rows, and only an owner can override manual
     discounts above the limit”: auto quote has no applicable offer & plain total; explicit
     expired/wrong-category → `409 OFFER_NOT_ELIGIBLE` with `offer_expired` /
     `customer_category_mismatch`; expired-offer sale → 409 and zero sales/stock movement;
     non-drug promo on mixed cart discounts only the OTC row, H1 row 0, H1-only explicit →
     `not_non_drug`; cashier manual discount 400 on 3000 (13.3% > 10%) → `403
     DISCOUNT_THRESHOLD_EXCEEDED`, no sale; owner override posts with `discountOverride`
     audit; manual within-limit and manual+offer below gross still work.
   - Unit engine tests cover archived/not-yet-valid/wrong-customer/category/unit/min-qty
     rejection and `OFFER_NOT_ELIGIBLE` reasons.
   - UI: auto-applied rule excludes the retail `Demo Customer`; accountant read-only view
     has no management controls (and cannot create: 403 in integration).
3. **Convert quotation and revalidate prices/lot availability when posted.**
   - Integration › “creates a negotiated quotation on the shared pricing engine, accepts,
     revalidates and converts it to a normal invoice once; invalid tender leaves it
     accepted”: quotation total == `/sales/quote` for the same lines; negotiated unit price
     ₹28 (MRP ₹30) + line discount ₹2; QT-0001; accept (idempotent, locked), wrong tender →
     `TENDER_MISMATCH` no sale, convert → normal invoice (total, lines, notes reference the
     quotation, `sales.quotation_id`, `sale.quotation`, `offers: []`), stock moved once,
     replay same key returns same invoice, new key → `QUOTATION_ALREADY_CONVERTED`, cancel
     path, RBAC (stock/accountant 403), list filters/search.
   - Integration › “revalidates price basis, lot availability, validity and the Rx gate at
     conversion — failures leave the quotation accepted and post nothing”: MRP change
     (DP500-A ₹30→₹32) → `QUOTATION_PRICE_CHANGED` with changed `unitPricePaise` 3000→3200,
     no sale; restore MRP → converts; stock short (quote 10 packs, 6 sold) →
     `INSUFFICIENT_STOCK`, quotation stays accepted; expired quote → state `expired`,
     accept/convert `QUOTATION_EXPIRED`; H1 quotation without Rx → `RX_REQUIRED` (no sale,
     no H1 register), with verified prescriptionId → converts, H1 register row 1.
   - UI: `ui-zzz-pos11-offers.spec.ts` second test — create quote for Demo Clinic
     (Vitamin C 2 packs @ ₹40 negotiated → ₹80), open → accept (note) → convert with wrong
     tender refused client-side → convert → invoice notice, converted state, invoice link,
     API confirms `total_paise 8000`, `unit_price_paise 4000`, `quotation.quoteNo QT-0001`,
     `offers []`. Screens: quotation form/detail accepted/converted + expired.

## Verification commands & evidence (final code head — fill from the PR)

Run from `pharmacy-pos11/` (branch `feat/pos11-offers-quotations`; base main `2a75dcc`):

```text
$ npx tsc --noEmit
(clean)

$ npx vitest run tests/unit/offers-engine.test.ts tests/integration/offers-quotations.test.ts
✓ tests/unit/offers-engine.test.ts (9 tests)
✓ tests/integration/offers-quotations.test.ts (5 tests)

$ npx vitest run tests/integration/sales.test.ts tests/integration/returns.test.ts tests/integration/staff-orders.test.ts tests/integration/customers.test.ts tests/integration/cross-module-flow.test.ts tests/integration/offers-quotations.test.ts tests/unit/offers-engine.test.ts
Test Files  7 passed (7)
     Tests  62 passed (62)

$ npx vitest run tests/unit/migrations.test.ts tests/unit/permissions.test.ts tests/integration/backup.test.ts
✓ migrations 11 tests, permissions 12 tests, backup 3 tests

$ npx vitest run --maxWorkers=2
52 files / 478 tests; two full runs showed 473/478 and 475/478 with 3–5 different
unrelated pre-existing suites failing at random under the shared loaded host (e.g.
accounting B5, coldchain, reservation-lifecycle, staff-orders replay, desktop OCR);
each failing suite passed immediately when rerun in isolation (e.g. the three
above → 44/44). CI verify is the authoritative clean-runner result.

$ npm run build
✓ built web + server

$ PHARMACY_E2E_PORT=4331 npx playwright test --reporter=line
84 passed (84)   (second full run; first run 83/84 with one unrelated keyboard test
                  that passed immediately in isolation)

$ PHARMACY_E2E_PORT=4331 npx playwright test tests/e2e/ui-zzz-pos11-offers.spec.ts
2 passed (2)
```

Notes: the new POS-11 e2e spec is named `ui-zzz-pos11-offers` so it runs **last** in the
shared seeded e2e store: it creates a synthetic offer, a discounted sale and a converted
quotation which would otherwise deplete shared stock / change invoice numbering for
existing specs (learned from the earlier CRM-04 full-run finding). Offers are not seeded.
Screens: ~12 real captures at 1366×768 and 1024×768 in `docs/agent-ops/screens/pr-<N>/`
(`screens.json` + generated `manifest.json`); conductor per-screen approval requested.

## Files

- `src/server/migrations.ts` — v18 (tables/columns/triggers; v16 MD-06 / v17 EXP-05 untouched).
- `src/server/services/offers.ts` — deterministic offer engine + rule CRUD/validation.
- `src/server/services/quotations.ts` — quotation lifecycle + revalidated conversion.
- `src/server/routes/offers.ts`, `src/server/app.ts` — REST routes + mount.
- `src/server/services/pricing.ts` — `offerDiscountPaise` input/output; cashier threshold on manual part only.
- `src/server/services/sales.ts` — offer evaluation in `prepareSale`, quote view `offers`, sale snapshot persistence, sale view `offers`/`quotation`, audit; draft payload carries `offerIds`.
- `src/server/services/customers.ts`, `src/server/routes/customers.ts`, `src/server/seed.ts` — `customer_category` (API + demo seed categories).
- `src/shared/permissions.ts` — `offer.manage` (owner), `quotation.manage` (owner/pharmacist/cashier).
- `src/client/pages/OffersQuotationsPage.tsx`, `src/client/pages/BillingPage.tsx`, `src/client/routes.ts`, `src/client/App.tsx`, `src/client/components/Icons.tsx`, `src/client/styles.css`.
- `tests/unit/offers-engine.test.ts`, `tests/integration/offers-quotations.test.ts`, `tests/e2e/ui-zzz-pos11-offers.spec.ts`, `tests/unit/migrations.test.ts`, `tests/integration/migrations.test.ts`, `tests/integration/backup.test.ts`, `tests/unit/permissions.test.ts`.
- `scripts/capture-ui-pos11-offers.mjs`, `docs/agent-ops/screens/pr-<N>/`, this document.
