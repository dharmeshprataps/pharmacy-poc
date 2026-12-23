# CRM-04 — Staff-entered phone / messaging orders with pickup & delivery

Issue: **#59 [CRM-04] P1 — Staff-entered phone/WhatsApp orders with pickup/delivery status** (shared task `task-93`).
Requirement index: `pharmacy-poc-requirements.md` — CRM-04 (Customer, P1): “Staff-entered
phone/WhatsApp orders with pickup/delivery status. Order requires applicable Rx checks
and tracks staff fulfillment and customer authorization.”

This document records what was implemented, the product decisions and honest limits,
the API surface and the reproducible test evidence. The screenshots live in the PR's
`docs/agent-ops/screens/pr-<N>/` manifest (conductor-approved separately).

## Scope delivered

**Staff-entered, local-first.** An order is taken by a staff member from a phone call or an
approved messaging channel (WhatsApp / SMS / other). There is **no WhatsApp Business API,
no SMS gateway, no webhook and no outbound message**; `source` records how the order
arrived and `consent_contact` (+ optional `consent_note`) records that the caller agreed
to be contacted. WhatsApp/SMS orders are refused unless consent is ticked. No internet is
needed for any part of the workflow.

**Minimal caller data + consent.** An order stores caller name and phone, the consent flag
and note, pickup or delivery details (address + optional window), notes and an optional
prescription link. It never copies patient/prescriber data; restricted lines carry only a
`prescriptionId` reference. A saved customer can be linked (or is auto-linked when exactly
one active customer has the same phone digits); on the first deposit receipt a minimal
customer is created if none matched. All demo/test data is synthetic.

**Catalogue lines.** One line per product (`unitCode` + whole `qtyUnits`, defaulting to the
product's default sale unit) with exact base-unit quantities. Intake re-validates the same
rules as a sale: active product, sellable unit, non-splittable pack rule, and the effective
dated classification. **Schedule X / NDPS** and **unverified / missing classifications**
are refused at intake (`PRODUCT_BLOCKED` / `CLASSIFICATION_UNVERIFIED`) with nothing
written. Lines are editable while the order is waiting; once stock is held they lock
(`ORDER_LINES_LOCKED`) so fulfilment stays reconcilable.

**Lifecycle.** `waiting → partially_ready → ready → dispatched → completed`, or `cancelled`
from waiting/partially_ready/ready. Pickup orders go `ready → completed` at the counter and
cannot be dispatched (`DISPATCH_NOT_ALLOWED`); delivery orders may be dispatched only once
every remaining line is ready (`ORDER_NOT_READY`) and are completed by billing. A dispatched
order cannot be cancelled or re-readied; it is completed with an invoice (or reversed through
a sales return if undeliverable). Re-readiness after partial billing recomputes from the
remaining open quantities.

**Holds reuse CRM-02 / inventory reservations.** Ready quantities are held as
`reservations` with `source_type='staff_order'`, `source_id=orderId`, moved
`saleable → reserved` through the existing inventory ledger (FEFO via `listEligibleLots`).
“Reserve every available unit” holds up to the available saleable quantity per line;
per-line ready units can also be set explicitly (e.g. bill one pack now). Insufficient
stock returns `INSUFFICIENT_STOCK` and rolls the attempted change back, keeping the previous
hold. A committed sale consumes the order's holds through the normal `reservationIds`
consume-on-sale path. `cancel` releases **only this order's active holds** back to saleable
and keeps the order, its lines, events and audit rows; other orders' and manual holds are
untouched. The shared expiry/recall sweep releases expired/recalled lots, and order
readiness is reconciled from the remaining active holds on read (`RX` rule changes too).
Holds have no time-based expiry of their own.

**Rx gate.** Schedule H / H1 (or `prescription_required`) lines can be entered and picked/
held, but dispatch and billing require a verified, non-rejected prescription with a
verified matched line for the same product and enough remaining authorised quantity for the
units being fulfilled. The order view exposes `rxRequired`, `rxOk`, per-line `rxVerified`
and the gate code/message (`RX_REQUIRED`, `RX_VERIFICATION_REQUIRED`, `RX_REJECTED`,
`RX_LINE_MISMATCH`, `RX_QUANTITY_EXCEEDED`). The gate is re-evaluated at dispatch and at
completion (before posting), and the normal sale commit gate (`createSale`) remains the
final authority; the sale consumes the prescription line and writes the H1 register as
usual. OTC lines on an order that also has a prescription link still bill without needing
one. Linking a captured-but-unverified prescription is allowed; it keeps the gate closed
until a pharmacist verifies.

**Invoice conversion / linking.** `POST /api/staff-orders/:id/complete` either:
- posts a **new sale** through the normal sales pipeline (`sale` payload). Items default to
  the order's ready units; optional explicit items must stay within each line's remaining
  quantity. The order's active holds for the billed products are passed as `reservationIds`
  so the sale consumes them. Customer defaults come from the order (saved customer id, or a
  caller name/phone/address snapshot); prescription defaults from the order. Invoice notes
  record the staff order number. Sales pricing, GST, round-off, discount override rules,
  credit limits, shift rules, tenders, H1 register, ledger and audit are the normal ones;
  or
- links an **already posted invoice** (`saleId`). The invoice must be posted (not voided),
  belong to the same customer when the order has one, contain only products on the order,
  and not exceed the remaining quantity per line (`SALE_NOT_POSTED`,
  `SALE_CUSTOMER_MISMATCH`, `ORDER_PRODUCT_MISMATCH`, `ORDER_QTY_EXCEEDED`). Holds for the
  billed quantity are released/consumed; surplus holds stay. Linking the same invoice again
  is an idempotent duplicate; a completed order rejects a different invoice
  (`ORDER_COMPLETED`).

Multiple partial invoices are supported (`staff_order_sales` links, cumulative
`fulfilled_qty_base`); the order completes automatically when every line is fully fulfilled.
A partial invoice transitions the order back to `ready`/`partially_ready`/`waiting` from
the remaining holds and open quantities.

**Deposits / prepayments.** `POST /api/staff-orders/:id/deposits` records a real finance
customer receipt through `createPayment`: a negative customer ledger entry
(`payment_receipt`), a `payments` row, a `cash_movements` receipt on the open shift for
cash (a cash deposit with no open shift is refused with the normal `NO_OPEN_SHIFT`), and
audit (`payment.created`). The receipt is linked in `staff_order_deposits`; “unapplied” is
derived from the payment's remaining allocations, so an advance auto-allocated to older
dues is never double-counted. Deposits need `payment.manage` and are idempotent.

At completion (unless `applyDeposit:false`) the order's **unapplied** deposit is applied to
the new invoice: it is added as a `credit` tender for the applied amount and the caller's
tenders must sum to `invoice total − deposit applied` (`DEPOSIT_TENDER_MISMATCH` otherwise);
the deposit payment's allocations are then written against the invoice's customer ledger
entry (same rows/audit `payment.allocated` as finance allocation) and the advance balance
clears. **No unsecured credit is created:** the existing sales credit-tender check now
allows the portion covered by an existing customer advance (negative ledger balance) — this
is the only change to an existing service and is what lets a prepaid caller without an
approved credit limit settle the advance-covered part of the bill. The rest follows the
unchanged credit-limit rules. If the bill is fully paid by cash/UPI/card (`applyDeposit:
false` or no customer), the deposit stays as an unapplied customer advance for a later bill
or refund. **Cancelling an order never moves money** — deposit receipts remain customer
advances on the ledger (the response/event/audit records the amount); refunding an advance
is a finance/ledger action outside this issue. Linking an existing invoice can also apply
the order's unapplied deposits to that invoice's customer ledger entry when present.

**Permissions & audit.** New permission `order.manage` is granted to owner, pharmacist and
cashier (the roles that run the counter); stock clerk and accountant are read-only (they
still see the queue/detail through `customer.read`). Viewing needs `customer.read` or
`order.manage`; creating/editing/holding/dispatching/cancelling/completing needs
`order.manage`; completion also needs `sale.create`; deposits need `payment.manage`.
Pharmacist has `order.manage` + `sale.create` but not `payment.manage`; accountant has
`payment.manage` and `customer.read` but not `order.manage` (can record a deposit on an
existing order, cannot change lifecycle). Every state change appends to
`staff_order_events` and `audit_events` (`staff_order.created`, `.updated`,
`.readiness_updated`, `.dispatched`, `.sale_linked`, `.completed`, `.cancelled`,
`.deposit_recorded`, `.customer_linked`; allocations audit `payment.allocated`). Store scope
is applied to every query and referenced customer/prescription/sale/order.

**UI.** New `/orders` screen (“Phone orders” under Operations). Queue with status chips
(Active / Waiting / Ready / Completed / Cancelled / All), search by order number/caller/
phone, order detail with caller/consent, pickup/delivery, progress, deposits, line table,
per-line ready units, reserve-all, dispatch, cancel (reason), deposit form, bill preview
(GST-inclusive total, deposit applied, amount to collect), “Bill & complete”, link a posted
invoice, linked invoices and the event timeline. Read-only roles see the queue/detail with a
read-only note and no action controls; deposit controls are hidden without `payment.manage`.

## Data model — migration v12 (after FIN-06 v11)

`src/server/migrations.ts` adds **v12 `staff_orders_pickup_delivery`** after v11, creating:

| Table | Purpose |
| --- | --- |
| `staff_orders` | header: order no (`SO-0001`… per store), source, caller snapshot, consent, pickup/delivery address/window, prescription link, status, business/order date, lifecycle timestamps, latest linked sale. |
| `staff_order_lines` | one row per product: unit/qty in units and base units, `ready_qty_base` (reconciled from active holds), `fulfilled_qty_base`, `sale_line_id`, notes. |
| `staff_order_events` | append-only order timeline (action, actor, note, JSON metadata). |
| `staff_order_deposits` | links each order to its finance receipt (`payment_id`, `ledger_entry_id`, amount, mode, reference). |
| `staff_order_sales` | many-to-many invoice links with amount and actor (unique order+sale). |

`reservations.source_type='staff_order'` is used without a schema change (no CHECK on
source_type). `tests/unit/migrations.test.ts` asserts the contiguous v1–v12 list, the upgrade
from an existing v5 database and the v12 tables/indexes/constraints.

**Merge note (resolved):** this branch started at `9a838b4` (through v8) with a branch-local
v9 placeholder. After #122 (INV-08 v9), #121 (SYS-15 v10) and #125 (FIN-06 v11) merged to
main `6f314bd`, the migration was renumbered to the next free slot, **v12** (constant, SQL
comment, `MIGRATIONS` entry and tests updated); v5–v11 are untouched. Main also brings the
earlier branches' tests (cold storage, offline updates, accounting journals), all kept.

## API summary (all under `/api`, authenticated + store-scoped)

| Method & path | Permission | Purpose |
| --- | --- | --- |
| `GET /staff-orders` | `customer.read` or `order.manage` | list/filter: `status` (comma list), `active`, `source`, `fulfillmentType`, `customerId`, `q` (order no / caller / phone), `from`, `to`, `limit`, `offset`. |
| `POST /staff-orders` | `order.manage` | intake (`idempotencyKey`; source; caller or `customerId`; `consentContact`; pickup/delivery; lines). |
| `GET /staff-orders/:id` | `customer.read` or `order.manage` | order detail view (lines, holds, Rx gate, invoices, deposits, events). |
| `PATCH /staff-orders/:id` | `order.manage` | edit caller/consent/fulfilment/prescription/notes; replace lines only while `waiting`. |
| `POST /staff-orders/:id/ready` | `order.manage` | no body → hold all available units; `{lines:[{lineId, readyUnits}]}` → set specific held units (FEFO, 0 releases). |
| `POST /staff-orders/:id/dispatch` | `order.manage` | delivery only, requires fully ready + Rx gate open; `{note?}`. Idempotent while dispatched. |
| `POST /staff-orders/:id/cancel` | `order.manage` | `{reason?}`; releases only this order's active holds; state-idempotent. |
| `POST /staff-orders/:id/deposits` | `payment.manage` | `{idempotencyKey, amountPaise, mode: cash|upi|card|bank, reference?, note?}` → finance customer receipt. |
| `POST /staff-orders/:id/complete` | `order.manage` + `sale.create` | `{idempotencyKey, saleId} \| {idempotencyKey, sale:{items?, tenders?, …}, applyDeposit?}` → post + link, or link existing; `idempotencyKey` also accepted as `Idempotency-Key` header. |

Idempotency: create/deposit/complete use the shared store-scoped idempotency records
(same key + different payload → `IDEMPOTENCY_CONFLICT`; replay → stored response, no new
rows). Complete wraps the new sale + link + allocations in one transaction, so a failure
(e.g. Rx or tender mismatch) leaves no invoice, link or allocation. Cancel/dispatch and
duplicate invoice-link are state-idempotent. Optimistic concurrency/interrupted-write
protection comes from the existing `BEGIN IMMEDIATE` write unit + single-process SQLite
model.

## Decisions, limits and deliberately out-of-scope items

- **No online messaging or payment integration.** No WhatsApp/SMS API, no message sending,
  no payment gateway, no online order intake; staff enter everything. UPI/card/bank are
  recorded as counter receipts/references only (existing finance behaviour).
- **Deposits are advances, not an escrow/refund workflow.** Cancelling leaves the receipt
  as an unapplied customer advance; refunding it is a finance action not added here. There
  is no partial-order cancellation and no automatic release of a deposit into cash.
- **No partial cancellation / no line removal after holds.** Lines lock once held; cancel
  covers the whole order. To change quantities before pickup, cancel and re-enter (history
  is preserved) — an explicit trade-off to keep holds and fulfilment reconcilable.
- **Existing-invoice linking needs consistency.** A saved-customer order accepts only an
  invoice for the same customer; a walk-in order (no saved customer) accepts an invoice
  with or without a customer (it does not retroactively attach that customer to the order).
  Linking an invoice does not re-check how the invoice was paid; deposit application only
  happens against the invoice's customer ledger entry (credit tenders).
- **Dispatched orders cannot be cancelled** (handled by completing the delivery or a sales
  return); pickup orders have no dispatch step.
- **Credit-tender change (small, deliberate).** `prepareTenders` now allows a credit tender
  only up to an existing negative customer ledger balance (prepaid advance) and applies the
  unchanged credit-limit checks to any remainder. Without an advance the behaviour is
  identical; existing sales/credit tests remain green. This is required to apply a deposit
  to an invoice without extending unsecured credit.
- **Schedule X / NDPS and unverified classifications** remain hard-blocked at intake and at
  billing; no workaround via orders.
- **Platforms.** All automated evidence is from the macOS development host (Node/SQLite +
  Chromium). No Windows/Android hardware acceptance is claimed for this issue; Windows x64
  CI (`verify`) runs the same unit/integration/e2e suite. The target offline workflow has
  no network dependency.
- **Migration v12 is the CRM-04 slot** after renumbering the branch-local v9 placeholder on sync with main `6f314bd` (v9 INV-08, v10 SYS-15, v11 FIN-06); see the merge note above.

## Acceptance scenarios → evidence

1. **Mixed availability request → partial ready → later fulfilled with a valid bill.**
   `tests/integration/staff-orders.test.ts` › “holds ready lines only, bills partial ready
   units, then fulfils the later line with a second invoice and completes” (synthetic
   “later” product starts with no lot; auto-readiness holds only the available line →
   `partially_ready`; billing ready units posts a real invoice, consumes the hold, leaves
   the other line open; after a later lot arrives the line is held, the order becomes
   `ready`, a second invoice is linked and the order completes; both invoices/lines/stock
   reconcile; idempotent retry). Also captured in the partial-ready and completed screens.
2. **Restricted item requires verification before fulfilment.**
   `staff-orders.test.ts` › “holds a restricted H1 line but blocks dispatch and billing
   until a verified prescription covers it; then bills with the H1 register” (RX_REQUIRED
   at dispatch and billing, hold preserved; captured-but-unverified →
   RX_VERIFICATION_REQUIRED; pharmacist verification → gate open → dispatch → bill → sale
   line carries the prescription line, H1 register row written, prescription fulfilled;
   under-authorised prescription → RX_QUANTITY_EXCEEDED; OTC lines still bill).
   Screens: `orders-rx-gate-blocked-*`, `orders-rx-verified-dispatched-1366`.
3. **Cancellation releases only associated reservations, preserves history.**
   `staff-orders.test.ts` › “releases only the cancelled order's reservations, preserves
   history and guards dispatch/cancel states” (two ready orders; cancelling A releases
   A's Para + Vitamin C holds while B's Para hold stays reserved; order/lines/events/audit
   remain; cancel replay adds no movement/event; completed/dispatched guards; delivery
   dispatch flow). Screen: `orders-cancelled-history-1366`.
4. **Deposit/payment reconciliation + RBAC/validation/idempotency.**
   `staff-orders.test.ts` › “records a cash deposit as a finance customer advance, applies
   it to the invoice on completion and reconciles cash/ledger” (payment/ledger/cash rows,
   tender split, allocation, zero customer balance, cash reconciliation, `applyDeposit:
   false`, cancellation keeps advance, no-open-shift refusal, permissions) and
   › “links a posted sale to an order with correct fulfilment, rejects mismatches/voided
   invoices, and enforces RBAC” (partial linking releases only billed holds, duplicate,
   product/quantity/customer/voided guards, pharmacist completion, accountant/stock 403),
   plus the intake/validation/RBAC/list test.
5. **UI flow.** `tests/e2e/ui-orders.spec.ts` (2 tests, passes): real UI intake → ready →
   ₹10 cash deposit → bill preview (₹30 total, ₹10 deposit, collect ₹20) → wrong tender
   refusal → bill & complete (DEMO0001) → timeline; Schedule X intake refusal; accountant
   read-only view; 1024×768 queue check that the Open action is fully inside the viewport
   and the page has no horizontal overflow.
6. **Responsive / evidence follow-up (conductor pre-inspection).** At ≤1180px the order
   queue folds Source into the caller cell and drops the created-time (keeping the business
   date), and the order-lines table folds Available saleable into the Held / ready cell, so
   the queue's Open button and the detail's Set ready units input + Set button stay fully
   usable at 1024×768. `scripts/capture-ui-orders.mjs` asserts the right edge of those
   controls and `document.documentElement.scrollWidth` before shooting the 1024 captures.
   The Rx gate banner now reads “…before billing/dispatch. Link a verified prescription ID
   below.”, and shortened placeholders no longer truncate at 1024 (e.g. “Paste prescription
   ID”). Two scrolled intake captures show the recorded consent + both catalogue lines.

## Verification commands & observed results

Run from the worktree root (branch `feat/crm04-orders` at the PR capture head):

```text
$ npx tsc --noEmit
(clean)

$ npx vitest run
Test Files  39 passed (39)
     Tests  326 passed (326)

$ npx vitest run tests/integration/staff-orders.test.ts
✓ tests/integration/staff-orders.test.ts (6 tests)

$ npx vitest run tests/unit/migrations.test.ts tests/unit/permissions.test.ts
✓ tests/unit/permissions.test.ts (9 tests)
✓ tests/unit/migrations.test.ts (7 tests)

$ npm run build
✓ built (web) + Built dist/server.mjs

$ PHARMACY_E2E_PORT=4331 npx playwright test tests/e2e/ui-orders.spec.ts
✓ 2 passed (chromium, 1366×768 seeded demo server)
```

Notes: the quoted green full-suite run (39 files / 326 tests) was observed on this branch
before the last UI-only/screenshot edits (the service/tests code was unchanged after it;
CRM-04-only runs and the e2e suite were re-run green afterwards). Later full-suite reruns
on this shared, concurrently loaded development host showed 3–4 different, pre-existing
suites failing at random (timeouts / 401 / 409 timing flakes; e.g. backup-reliability,
claims, inventory, reports, cross-module-flow, returns, sales) — each passed immediately
when rerun in isolation and the CRM-04 suite/e2e never failed in those runs. CI on a
clean runner is the reference. The screenshot capture script runs against a freshly seeded
demo server built from the capture commit (`scripts/capture-ui-orders.mjs`).

Screens: 17 real captures at 1366×768 and 1024×768 in `docs/agent-ops/screens/pr-<N>/`
(`screens.json` + generated `manifest.json`), approved per-screen by the conductor. The
intake form is taller than one viewport, so its lower half (recorded consent, notes and
both catalogue lines) has its own scrolled captures (`orders-intake-consent-lines-1366/1024`).
Synthetic data only (Demo Chemist seed + synthetic caller names/phones, synthetic Rx).

## Files

- `src/server/migrations.ts` — v9 migration.
- `src/server/services/staff-orders.ts`, `src/server/routes/staff-orders.ts`, `src/server/app.ts` — domain service, routes, mount.
- `src/server/services/sales.ts` — advance-covered credit-tender allowance (small; see decision above).
- `src/shared/permissions.ts` — `order.manage`.
- `src/client/pages/OrdersPage.tsx`, `src/client/routes.ts`, `src/client/App.tsx`, `src/client/components/Icons.tsx`, `src/client/styles.css` — screen/nav/icon/styles.
- `tests/integration/staff-orders.test.ts`, `tests/integration/staff-orders-fixtures.ts`, `tests/e2e/ui-orders.spec.ts`, `tests/unit/migrations.test.ts`, `tests/unit/permissions.test.ts`.
- `scripts/capture-ui-orders.mjs` + `docs/agent-ops/screens/pr-<N>/`.
- `docs/validation/crm04-orders.md` — this file.
