# Pharmacy POC architecture

Status: **accepted for implementation** by the lead, pending independent architectural review (required before merging major changes).
Owners: lead (architecture), conductor (flow), coders (modules listed below), reviewer (PR gate), architect (major-change review only).
Requirement source: `pharmacy-poc-requirements.md`, the 88 GitHub issues, and `ISSUE_INDEX.md`.

## 1. Product shape and non-negotiables

A local-first pharmacy operating system for one independent Indian chemist. The critical path (login, lookup, stock receipt, prescription gate, billing, payment recording, receipt, return, reorder, daily close, backup) works with no internet. A second, optional Android companion captures printed distributor invoices and runs bundled on-device OCR; the Windows host never needs the phone and the phone never posts stock directly.

Hard invariants:

1. **One authoritative local database.** SQLite in WAL mode with `synchronous=FULL`, foreign keys on, busy timeout, and `BEGIN IMMEDIATE` for every write. The database and attachments live in a protected data directory outside application binaries.
2. **Integer base units.** Stock quantities are integers in the product's base unit (e.g. tablets). Pack conversions are explicit `product_units.factor_to_base`; fractional units are rejected.
3. **Exact money.** All currency values are integer paise; rates are basis points. No floating point is used for money. Rounding is deterministic half-up per documented step; snapshots are persisted on documents.
4. **Append-only ledger.** Every stock change is an immutable `stock_movements` row (state bucket + signed base delta + source + actor). Every posted document is immutable; reversal/correction creates linked records. Totals are derived from the ledger, never from editable "current quantity" fields.
5. **Atomic, idempotent posting.** Sale, purchase, return, count approval, claim settlement and shift close each run in one database transaction. Each receives a required idempotency key; a retry returns the original response, and a different payload under the same key is rejected.
6. **Permission at the service boundary.** The HTTP route checks role/permission before calling a service; services also enforce store scope and load the actor from the session (never trust client-supplied actor/store). UI hiding is convenience, never security.
7. **Synthetic data only.** All fixtures and demo data are explicitly fictional (Demo SKU, synthetic patients, suppliers, GSTINs). No real patient data, real drug classification claims, or real invoices.
8. **No unverified claims.** Hardware-specific acceptance items (Windows/Android device tests, 4 GB/HDD benchmarks, real printer/scanner) are recorded truthfully as pending when the hardware is unavailable.

## 2. Stack decision

| Layer | Decision | Why |
| --- | --- | --- |
| Runtime | Node.js >= 24 (primary dev/verification on Node 26.8.1), ESM + TypeScript 5.9 | One language for server, tools, tests, UI; small runtime footprint; built-in SQLite removes native modules. |
| Database | Built-in `node:sqlite` (`DatabaseSync`, SQLite 3.54.1), WAL + `synchronous=FULL` + `BEGIN IMMEDIATE` | Zero native dependencies, cross-platform prebuild-free Windows packaging, real ACID transactions. `scripts/build-server.mjs` marks `node:sqlite` external only because it is a Node builtin. |
| API | Express 5 + Zod 3 validation, same-origin JSON API under `/api`, static SPA served by the same process | Small, familiar, easy to test with `supertest`; loopback bind by default. |
| UI | React 19 + Vite 7, plain CSS with local system font stack, no remote assets or font/CDN calls | Fast local rendering at 1024×768 and 1366×768, keyboard-first. No browser engine bundled. |
| Browser automation | Playwright 1.64.1 Chromium (cached in this environment), screenshots at 1366×768 and 1024×768 | E2E + screen approvals; deterministic local-only browser. |
| Unit/integration tests | Vitest 3 + supertest against an ephemeral temp DB | Fast, deterministic, no network. Domain logic kept pure where possible. |
| Desktop distribution | Single local process + static assets; Windows portable bundle (`node.exe` + app + launcher) and PowerShell installer script; primary target is the installed local browser UI (no mandatory internet) | Avoids Electron/Tauri footprint and cross-compilation; satisfies "compact local application with existing compatible Windows browser". A signed installer is a packaging concern; Windows hardware verification is a documented pending gate. |
| Android companion | Small native Android app under `android/`, Kotlin, bundled ML Kit text recognition v2 (Latin), private pending-scan storage, JSON package export + local HTTP transfer | Offline OCR without downloading a model; separate from host build. Emulator feasibility is being validated by platform spike; device benchmarks remain a manual target-hardware gate. |
| Android-to-host transport | Versioned JSON scan package (source image + positioned OCR blocks + stable `scanId`), accepted over local LAN via pairing or manual/USB file import; same validator for both channels | One idempotent intake path; no public exposure; the host remains the only writer of stock. |

We considered Electron and Tauri. Electron alone approaches or exceeds the 150 MB installer target and adds a browser runtime; Tauri requires a Rust toolchain and Windows cross-compilation. The requirement permits a compact local web UI. We package the Node runtime and static assets for offline Windows use, and benchmark memory on actual Windows hardware later rather than claiming it.

## 3. Repository layout

```
src/shared/        pure types, permissions, money/tax/unit/date helpers, Zod schemas (no DB/HTTP imports)
src/server/
  index.ts         startup, env, migration, optional demo seed, listen
  app.ts           createApp(): middleware, auth, static UI, API router, error handler
  db.ts            openDatabase(), migration runner, transactions, idempotency helpers
  migrations.ts    ordered SQL migrations (current schema version)
  auth.ts          password hashing (scrypt), sessions, cookies, CSRF, RBAC middleware
  audit.ts         audit writer/query
  context.ts       Actor/ServiceContext types + row helpers
  errors.ts        AppError + HTTP error mapping
  services/        one module per domain (see below), all SQL lives here
  routes/          thin Express routers validating input and delegating to services
  seed.ts          demo fixture seed (synthetic)
src/client/        React SPA: api client + pages/components/styles
tests/unit/        pure helpers + gate/workflow logic
tests/integration/ API + database tests using temp SQLite
tests/e2e/         Playwright journeys, keyboard paths, screenshots
docs/architecture/ this document + ADRs/data model notes
docs/agent-ops/    agent roles, loop, GitHub workflow, screen approvals, board (conductor owns)
docs/screens/      approved screenshots + manifest (conductor approves each screen)
android/           Android companion (separate Gradle project)
packaging/         Windows bundle + installer script/specs
scripts/           build-server, seed, screenshots, benchmark, merge helper
```

### Module ownership

| Module | Primary requirements | Service file(s) | Main tables |
| --- | --- | --- | --- |
| Platform/auth/store | SYS-01, SYS-17, ON-01, SYS-04, SYS-05, SYS-06, SYS-16 | `platform.ts`, `auth.ts`, `audit.ts` | stores, invoice_series, store_settings, users, user_stores, user_roles, sessions, audit_events, idempotency_keys, attachments, outbox |
| Product master / catalog | MD-01..04, MD-05/06 (P1), INV-04, SYS-11 | `catalog.ts` | products, product_units, product_aliases, product_rules, stock_policies, lots, recalls |
| Inventory | INV-01..06, SYS-06, SYS-13 | `inventory.ts`, `stockCounts.ts`, `recalls.ts` | lots, stock_movements, stock_counts/lines, reservations, recalls |
| Purchasing + OCR intake | PUR-01..07, PUR-10..12; PUR-08/09 (P1/P2) | `purchasing.ts`, `suppliers.ts`, `ocr.ts`, `pairing.ts` | suppliers, supplier_products, purchases, purchase_lines, ocr_scans, devices, pairing_challenges |
| POS / billing | POS-01..10, POS-11 (P1), SYS-12 (print boundary) | `sales.ts`, `pricing.ts`, `receipts.ts` | sales, sale_lines, sale_line_lots, tenders, sale_drafts, sale_returns, sale_return_lines/lots, sale_voids |
| Prescriptions | RX-01..04; RX-05 (P1) | `prescriptions.ts` | prescriptions, prescription_lines, h1_register, attachments |
| Reorder / POs / shortages | ORD-01..04; ORD-05 (P1) | `reorder.ts` | shortages, purchase_orders, purchase_order_lines |
| Expiry / supplier returns / claims | EXP-01..04; EXP-05 (P1) | `expiry.ts`, `claims.ts` | supplier_returns, supplier_return_events, credits/ledger |
| Customers / requests | CRM-01..02; CRM-03..04 (P1) | `customers.ts` | customers, customer_requests, reservations |
| Finance / ledgers / close / reports | FIN-01..05 (P0); FIN-06/07 (P1/P2), RPT-01..03, RPT-04 (P1) | `finance.ts`, `ledger.ts`, `reports.ts`, `tax.ts` | ledger_entries, allocations, payments, shifts, cash_movements, expenses, h1_register, tax exports |
| Reliability / packaging / updates / backup | SYS-03, SYS-09, SYS-10, SYS-13..15 | `backup.ts`, `backup-archive.ts`, `backup-scheduler.ts`, `updates.ts`, `packaging/`, `scripts/benchmark.ts` | backups, backup_settings, schema_migrations |
| Android scanner | PUR-10, PUR-11 | `android/` + `ocr.ts` host intake | ocr_scans, devices, pairing_challenges |

P1/P2 issues are intentionally separated after the P0 backbone. P2 connectors are explicit outbox/contract stubs with manual fallback, not live integrations.

## 4. Financial and quantity arithmetic

All helpers live in `src/shared/money.ts`, `tax.ts`, `units.ts`; pure and unit-tested.

- `paise` integer; `rateBp` integer (1200 = 12.00%).
- `roundHalfUp(numerator, denominator)` for non-negative integers using BigInt; negative amounts use symmetric rounding explicitly where needed.
- **Tax-inclusive MRP** (default in India retail): for a line with net-of-discount gross `G` and rate `r` bp, taxable `T = roundHalfUp(G * 10000, 10000 + r)`, tax `= G - T`.
- **Tax-exclusive** input (if configured): `T = G`, tax `= roundHalfUp(G * r, 10000)`, total `= G + tax`.
- Intra-state sales split tax into `cgst = roundHalfUp(tax, 2)`, `sgst = tax - cgst`; inter-state uses `igst = tax`. Store state code vs customer state code decides; default walk-in is intra-state. Purchase tax uses the supplier state code (IGST if different).
- Each line stores: `gross_paise` (quantity × unit price before discount), `discount_paise`, `taxable_paise`, `tax_rate_bp`, `tax_inclusive`, `cgst_paise`, `sgst_paise`, `igst_paise`, `line_total_paise`, `cogs_paise`, `hsn`, plus snapshots. Invoice totals are sums of lines; optional `roundoff_paise` makes the payable a whole rupee after line totals (nearest rupee, half-up), documented and persisted. Tender allocations must equal `total_paise` (including round-off).
- Line price must not exceed the lot/pack MRP and must be positive. Discounts above the actor's allowed threshold are rejected unless a permission (`sale.discount.override`) is held. Below-cost net revenue is a warning, recorded; terminal blocks only when a role/permission prohibits it.
- **Pack hierarchy:** `product_units.factor_to_base` is the exact integer multiplier (e.g. strip=10, unit=1, box=10 strips=100). `sale qty_base = qty_units * factor`. Non-splittable products only allow one whole-pack unit. Changing a pack conversion after any lot/document references it is rejected; a new variant is required. Lot stores `pack_size_base` at receipt.
- **MRP:** lot stores `mrp_paise` per product pack (`pack_size_base` base units). Unit rate for sale unit with factor `f` = `roundHalfUp(mrp_paise * f, pack_size_base)` paise. This gives ₹80/strip of 10 → ₹8/loose tablet. Explicit price below MRP is allowed subject to rules; above MRP rejected.
- **Costs:** landed acquisition cost is stored in micro-paise per base unit (`landed_cost_micros`, 1 paise = 1,000,000 micros) to keep fractional costs. Sale allocations store the cost snapshot; COGS = `roundHalfUp(cost_micros * qty_base, 1_000_000)`. For 10 paid + 2 free strips @ ₹600 for 10-tablet strips: 120 base units, 500 paise/unit; selling 3 units → COGS 1500 paise. Returns reverse COGS proportionally to the returned base quantity using the original allocation.
- **Pass/fail fixtures:** 10+2 @ ₹600 → 120 units @ ₹5; sell 3 @ ₹8 incl. tax → gross ₹24, etc. Tests compute exact expected values from these formulas.

## 5. Data model and invariants

Migration SQL is the authoritative schema (`src/server/migrations.ts`); this section lists intent and relationships. All tables include `store_id` where scoped, ISO-8601 UTC `created_at`, and string UUID ids.

### Identity, store, audit

- `stores` — legal/trade identity, address/state code, GST mode (`regular|composition|unregistered`), GSTIN, drug licence no/expiry, fiscal year boundaries, business date, local settings.
- `invoice_series` — per store + fiscal year + code: prefix, next number, active; allocation occurs inside the posting transaction with a conditional increment. Posted invoice stores snapshot `invoice_no` and `seller_snapshot_json`.
- `users`, `user_stores`, `user_roles` — users are global identities; access/roles are per store (multiple roles allowed). Password hashes use scrypt with random salt; failed attempts/lockouts persisted.
- `sessions` — hashed opaque session token in HttpOnly SameSite=Strict cookie, CSRF token returned to the SPA and required as `X-CSRF-Token` on mutations. Locking sets `locked_at`; unlocking re-checks password; logout revokes.
- `audit_events` — append-only (SQLite triggers reject UPDATE/DELETE). `action`, `entity_type`, `entity_id`, `reason`, `before_json`, `after_json`, actor/store/time. Secrets/password hashes never stored.
- `idempotency_keys` — `(store_id, key)` unique, operation type, canonical request hash, stored response status/body, created_at. Written in the same transaction as the business change.
- `attachments` — encrypted at rest with AES-256-GCM using a per-install key file (0600) stored in the data directory; metadata + hash + retention; access audited. Only Rx-authorized roles can read/export; requests without permission get 403 before decryption.
- `outbox` — durable external-service operations (`pending|sent|failed|cancelled`) with idempotency key, attempts, error, external reference; local transactions never await network.

### Catalog and classification

- `products` — SKU code, brand/name, generic composition JSON, strength, dosage form, route, release type, manufacturer, pack size/base unit labels, splittable flag, category, default rack, barcode, status (`active|archived`), provenance JSON, version. Product rows referenced by history are archived, not deleted.
- `product_units` — per product: code, label, integer `factor_to_base`, `can_sell`, `can_purchase`, default flags.
- `product_aliases` — names/supplier codes/barcodes for search and imports; unique per scope; supplier-specific mappings in `supplier_products`.
- `product_rules` — effective-dated `(effective_from, effective_to)` rows holding HSN, GST rate bp, tax-inclusive flag, schedule (`otc|h|h1|x|ndps|unverified`), prescription_required, classification_verified, storage class, source, verified_at. The rule used is the latest row covering the document's business date. Future changes never alter historical documents (snapshotted). Overlaps are rejected.
- `suppliers` — identity, GSTIN, drug licence, contacts, state, payment terms days, credit limit, lead time, return window days, `return_terms_verified`, active. `supplier_products` maps supplier code/name → product/unit.
- `customers` — minimal optional profile: name, phone, GSTIN, type, state, credit limit, consent; explicit search only; no medical history on profile.

### Inventory ledger

- `lots` — a receipt/cost layer: product, supplier, source purchase line, batch no, expiry (with precision), pack size snapshot, MRP per pack, landed cost micros per base, rack override, received base qty, opening flag. Same batch number across receipts remains distinct; overlapping batch codes/MRPs remain independently traceable. Application lot writers go through `createLot`, which normalizes and validates expiry (the demo seed writes canonical fixture dates directly): day precision must be a real ISO date; month-only labels are stored as the conservative month-end date (e.g. `2027-02` → `2027-02-28`) and are saleable through that date, with FEFO ordering on the stored date.
- `stock_movements` — immutable rows: lot, product, state (`saleable|reserved|quarantined|expired|recalled|returned|disposed|in_transit`), signed base quantity delta, movement type, movement group (links transfer pairs), source type/id, actor, reason, business date. Indexed `(lot_id,state)` and `(product_id,state)`. Available saleable = `SUM(qty_delta)` for state saleable; all balances derive from this table. No stock row is ever updated in place. **Every state bucket is non-negative:** `appendStockMovement` checks the current `(lot,state)` balance inside the posting transaction before inserting a negative delta, and migration v2 installs a `BEFORE INSERT` trigger that rejects any insert which would make `SUM(qty_delta)` negative even via direct SQL. Migration v2 also adds a partial unique index enforcing at most one open cash shift per store. Unit/integration tests cover negative direct append, last-unit contention and the trigger backstop. Posted-document immutability is enforced by service discipline + audit + the append-only triggers on `audit_events`, `stock_movements`, `h1_register` and `ledger_entries`; document status columns (e.g. voided) change only through linked reversal operations that write new stock/ledger/audit rows and never rewrite the original amounts.
- **Eligibility gate (single helper used at commit):** lot state saleable, business date <= expiry date, no active recall for product+batch, quantity available ≥ requested. Expired/recalled/quarantined/reserved quantities are never saleable. A recall moves remaining saleable qty to `recalled`; quarantine moves saleable → quarantined. Transfers are two rows in one movement group so total units reconcile.
- **FEFO:** eligible saleable lots ordered by expiry date (day precision normalized to month end when only month is known), then receipt date/id. Caller may explicitly allocate/split across eligible lots; server revalidates at posting.
- `reservations` — explicit active reservation by source (customer request/hold), moves saleable → reserved; release reverses; consume moves reserved → out in a sale. Blocked from other sales while active. **Lifecycle (migration v7):** a reservation may carry `expires_at`; elapsed holds and holds on expired lots are swept to `expired` with a `reserved → saleable` release, while holds on a recalled batch move `reserved → recalled` (recall takes precedence if triggers overlap; `createRecall` sweeps immediately) with audit rows and idempotent repeat behavior — lazily on reservation/customer-request/sale reads and sale commit, and explicitly via `POST /api/reservations/expire` (inventory adjust/quarantine or sale.create). At sale commit matching holds are consumed: `customerRequestId` consumes that request's holds, `reservationIds` selects holds explicitly, `source_type='customer'` with `source_id=customerId` holds auto-consume for the customer, and a customer sale with exactly one `ready/partially_ready` request for a product auto-links it. The sale's ledger outflow for a consumed slice is written out of `reserved` (never saleable); the row becomes `consumed` with `consumed_sale_id`, partial consumption shrinks the active row and writes a consumed split row, and `sales.customer_request_id` links the invoice to the request. `reservations.consumed_sale_id` / `sales.customer_request_id` are the durable consumption/customer-request links. A retry under the same idempotency key does not consume twice; an expired or recalled hold is never consumed and the sale falls back to saleable stock. Auto-link/customer auto-holds skip products whose sale item explicitly selects lots (explicit sale bills saleable, hold untouched); explicit request/reservation links combined with explicit lots for the same product are rejected with `409 RESERVATION_EXPLICIT_LOT_CONFLICT`. Re-reserving a hold without an `expiresAt` preserves its existing deadline; an expiry-only update keeps the same held quantity.
- `stock_counts` / `stock_count_lines` — snapshot expected qty, observed qty, variance, reason. Owner approval checks current balance still equals the snapshot (otherwise returns `COUNT_STALE` and requires recount), then writes adjustment movement(s) in the same transaction. Observing negative or duplicate approval rejected.
- `recalls` — product+batch source/reason/date; active recall blocks sale and yields trace report (purchases, sales/customers, remaining qty).

### Purchasing and OCR intake

- `purchases` — draft/posted. Header: supplier, normalized invoice number/date, source, source fingerprint/scan ID, totals (declared vs computed), payment mode, physical receipt info, audit fields, idempotency key. Partial unique indexes prevent duplicate posted `(store, supplier, normalized invoice_no)` and duplicate posted source fingerprint. Drafts editable; invalid lines remain blocked until corrected.
- `purchase_lines` — product, batch/expiry, billed/free/accepted/rejected/short quantities (units + base), PTR, MRP, discount, tax rate/HSN, computed amounts, validation errors, provenance. Posting creates one lot/cost layer and receipt movement per accepted line; adds supplier payable (or cash payment) and ledger entry atomically; increments linked PO receipts and PO status.
- `ocr_scans` — received Android/USB payload: stable `scan_id` unique, source attachment, layout/profile id, positioned OCR observations, parsed fields/issues, state (`received|parsed|draft_created|rejected`), linked draft purchase. Dedup on scan ID and invoice fingerprint. `devices` + `pairing_challenges` support short-lived pairing and per-device revocation. USB import uses the same validator/import service.
- Import preview (CSV/XLSX) is a read-only normalization step: supplier template aliases → row outcomes (exact/ambiguous/unmatched/error), source row evidence; no posting until a draft is validated and approved.

### Sales, returns, prescriptions

- `sales` — posted invoice (or draft hold in separate table): store, fiscal series/number, business date, seller snapshot, customer snapshot, prescription link, shift, totals, COGS, status (`posted|voided`), idempotency; append-only invoice/line snapshots keep history stable after master edits.
- `sale_lines` + `sale_line_lots` — line quantity/unit/tax/price snapshots and actual lot allocations (base qty per lot, cost layer, batch/expiry/MRP snapshot). Every allocated base unit is tied to a lot and movement.
- `tenders` — cash/UPI/card/credit allocations, reference, provider/manual status (`pending|confirmed|failed|refunded`), change, confirmation actor/time. Tender sum must equal invoice total; over-allocation/negative rejected. Pending digital is never counted as settled cash; manual confirmation is permissioned and idempotent. Credit requires a customer with credit eligibility.
- `sale_drafts` — persistent holds: label, optional customer, validated item payload, version, status; switching/recall/cancel doesn't touch stock unless explicit reservation. At finalization all stock/prices are revalidated and the draft is marked posted with linked sale (one invoice).
- `sale_returns` + lines/lots — linked to original sale line and its lot allocation; cumulative returned base qty ≤ sold qty; original tax/discount/COGS reversed proportionally with deterministic rounding; stock goes to `quarantined` by default (never saleable automatically). Each return-lot row has a disposition state; only a registered pharmacist (or owner when also pharmacist) may approve `saleable` disposition; double disposition rejected. Refund mode recorded (cash affects shift; credit reduces customer ledger).
- `sale_voids` — owner-only linked reversal (only when no prior returns); reverses stock, ledger and cash movements, marks original voided while retaining original record. Audit + reason required.
- `prescriptions` + `prescription_lines` — required patient/prescriber/reference/date, optional encrypted attachment; each line references product with authorized qty (base) and fulfilled qty/refills. Verification only by a user holding `rx.verify` for the store; verifies product/strength/quantity and records actor/time. Partial fulfillment decrements remaining allowance atomically.
- **Dispensing gate:** resolved rule at transaction business date. `otc` + verified → allowed. `h`/`h1` + verified → requires a verified prescription line matching product with remaining authorized quantity and pharmacist verifier; H1 additionally inserts exactly one `h1_register` row per sale line. `x`/`ndps`/unverified/unknown → hard block at commit (not just UI). Missing/mismatched verification yields actionable 409 codes. H1 register read/export requires `rx.export`; corrections preserve original link.
- `h1_register` — chronological export with patient/prescriber/drug/quantity/supply reference/date.

### Reorder, expiry, claims, customers, finance, reports

- `customers` / `customer_requests` — minimal customer profiles; requests progress `waiting -> partially_ready | ready -> completed | cancelled`. Readiness reserves eligible saleable stock as `customer_request` reservations (optional `expiresAt` on the readiness/update payload; holds without it never expire by time). `fulfilledQtyBase` is derived from posted sales linked by `sales.customer_request_id` (plus the legacy `completed_sale_id` link); `remainingQtyBase = qtyBase − fulfilledQtyBase`. Holds expiring/released downgrade readiness (ready → partially_ready → waiting) and clear `reservation_id`. A request-linked sale that reaches the requested quantity completes the request, sets `completed_sale_id`, and fulfils its linked shortage; partial linked sales keep the request open with the remaining holds active. Cancel releases only that request's holds. `sales.customer_request_id` is set for an explicit `customerRequestId`, an explicit `reservationIds` selection of customer-request holds, or the unambiguous single `ready/partially_ready` request for a customer+product; more than one open request for the same customer+product is left for explicit selection.
- `shortages` capture unmet demand (product, qty, reason/source, optional customer request) without touching stock; aggregate by product keeping source rows. Status open/ordered/fulfilled/cancelled.
- `purchase_orders` + lines — draft/placed/partial/received/cancelled with ordered/received/pending quantities, pack multiples, editable expected costs; placed orders contribute confirmed inbound to reorder position. Placing/exporting never posts stock. Purchase posting updates linked order lines; duplicate receipt is idempotent. Order exports are plain local CSV/text/print views.
- Reorder proposal (pure function + service): average daily demand from posted sale base units over a documented recent window (default 30 days); reorder point = ceil(avg daily demand × supplier lead days + safety stock); target = max(configured target stock, reorder point); inventory position = saleable on hand − active reserved + confirmed inbound (placed/partial PO pending qty); exclude blocked/expired stock; recommended = max(0, target − position) rounded up to supplier pack multiple (default 1). Expose components and reasons; never auto-order. Unmet shortages can add an optional demand signal shown separately, not double counted silently.
- Expiry queue computes days-to-expiry from business date and return-by date = expiry date − verified supplier return-window days; unknown/unverified terms => review flag and no assumed recoverable value. Buckets 30/60/90 and expired; includes qty, cost, rack, batch, recovery value. Export local CSV/print.
- `supplier_returns` + events — create from lot/purchase qty (≤ remaining source qty, supplier match), move qty to quarantined/returned states; dispatch slip; events: acknowledged/accepted/rejected/credit_note/replacement/write_off; accepted + rejected + pending reconcile to dispatched; credit note allowed ≤ claim value/remaining; creates supplier ledger credit only when recorded; replacement requires a posted receipt; duplicate/over-allocation rejected.
- `ledger_entries` + `allocations` + `payments` — signed party ledger: customer invoice credit +, sale return/refund credit −; supplier purchase +, payment −, credit note −, opening +. Payments/receipts allocate bill-wise; unpaid/unapplied funds tracked; over/duplicate allocation rejected. Aging by date and party balance derive from entries minus allocations. Tender receipts are linked, never duplicated.
- Shifts/cash: `shifts` opened with opening cash; `cash_movements` record opening, cash sale, cash refund, expense, payout, cash receipt; expected = opening + net cash movements; close captures actual count, variance and reason, owner acknowledgement; closed shift immutable (no post-close changes; corrections via linked adjustment). Pending digital excluded from cash. `expenses` link shift/cash. Tender summary separately reports cash/UPI/card/credit and pending.
- **Closed-shift variance acknowledgement + post-close corrections (FIN-01 follow-up, migration v8):** closed shifts stay immutable (`shifts_closed_no_update`, v3). An owner-only append-only `shift_variance_acknowledgements` row (one per closed shift with persisted `variance_paise <> 0`; insert requires a closed shift in the same store with non-zero variance; UPDATE/DELETE rejected) records who acknowledged, when and a required note. It is a **visibility/sign-off signal only**: `varianceStatus` is `not_applicable` (open), `not_required` (closed balanced), `pending_owner_acknowledgement` (closed non-zero, no ack) → `acknowledged`; it never blocks close/open or edits the snapshot and has no prerequisite, dual approval or threshold. Post-close corrections are append-only `shift_corrections` linked to a closed original shift (`SC-nnnn` per store via COUNT+1 under `BEGIN IMMEDIATE` + UNIQUE; required reason + reference; operator and audit `shift.correction.posted`; UPDATE/DELETE rejected; reversal is another linked correction — no edit/void primitive). **Cash** corrections (owner or accountant) post a signed `cash_movements` row `type='shift_correction'` to the CURRENT OPEN **effect shift** (default current; explicit must be open; none → `NO_OPEN_SHIFT`), never to the closed original. The original's recorded expected/counted/variance stay as closed; `cashCorrectionNetPaise`, `adjustedExpectedCashPaise = expected + attributed cash corrections` and `adjustedVariancePaise = counted − adjustedExpected` are **analytic only** and are never summed into store cash totals — the effect shift's expected cash includes the physical movement, and `effectCorrections` gives the back-links on the effect shift. **Ledger** corrections post a signed `ledger_entries` row (`entry_type/doc_type='shift_correction'`, `doc_id=correction id`, `doc_no=reference`, `doc_date=current business date`) for a store-scoped customer (+ increases receivable / − credit) or supplier (+ increases payable / − credit); they need no open shift and create no cash movement, opening or GST effect. Migration v8 triggers enforce: original shift closed + same store; cash correction = open effect shift + cash movement and no ledger/party; ledger correction = party + ledger entry and no cash/effect; ack requires closed non-zero variance; both new tables append-only. The service creates the linked cash movement/ledger entry in the same `BEGIN IMMEDIATE` transaction; v8 triggers do not join-validate that `cash_movement_id` belongs to the effect shift or that the ledger entry's party matches (accepted POC depth: service discipline + append-only + closed/open guards; optional stronger join checks are a follow-up). `idempotency_keys` makes ack/correction retries replay-safe (`IDEMPOTENCY_CONFLICT` on same key + different payload). `GET /api/shifts/:id/corrections`, the shift summary/list expose `varianceStatus`, acknowledgement who/when/note, `corrections`/`effectCorrections`, counts and the analytic adjusted values; `GET /api/shifts?varianceAck=pending|acknowledged|not_required` filters the owner queue. Dashboard adds `pendingVarianceAcknowledgements {count, scope:'current', drillDown:'/api/shifts?varianceAck=pending'}` (count only, no cash values) plus `pendingVarianceAcknowledgementCount`; the audit report action list adds `shift.variance.acknowledged` and `shift.correction.posted`. Tests cover RBAC (owner-only ack; owner/accountant corrections), idempotency/conflict, append-only + closed-shift immutability, effect-shift vs analytic-adjusted reconciliation with no double counting, ledger charge/credit + dues/aging, audit, and the v8 fresh + v7→v8 upgrade behaviour.
- Reports: dashboard (today sales, settled collections, pending digital, supplier dues, open shortages, expiry actions, open shift, claims), inventory valuation/movement with as-of reconciliation, tax/GST register (sales, purchases, credit/debit notes; CSV export), COGS/gross profit by product/lot/invoice (excludes tax; returns reverse), audit/reprint/void/expense reports (owner only), ABC/dead-stock P1.
- Backup/update/outbox: encrypted consistent snapshot + attachments + manifest; verify and restore with guard; offline signed update package validation and pre-migration backup; durable outbox states and idempotent retries. Tests cover the local mechanisms; real Windows/Android device runs are documented separately.

### Backup and restore (SYS-14, implemented; hardware acceptance pending)

- **Archive (`backup-archive.ts`)** — one `.phb` file: `PHARMBK1` | format version | header length | header JSON (scrypt KDF salt/params, AES-256-GCM-wrapped DEK) | AES-256-GCM ciphertext of `PHBPAY1\n` | manifest length | manifest JSON | entry bytes. The manifest is encrypted and carries schema version, store identity, counts of every table, stock/invoice/ledger/user/attachment aggregates, per-entry SHA-256 + size, and attachment ciphertext/plaintext hashes. AAD binds format version, creation time and kind.
- **What is backed up (`backup.ts`)** — SQLite snapshot via `VACUUM INTO` (consistent while WAL is live; never writes the live DB), `attachment.key`, every encrypted attachment file referenced by the snapshot (each decrypted and checked against its row before inclusion), `config.json` and `README.txt`. `backup.key` (the derived scheduled-backup key) is excluded by design.
- **Encryption / passphrase** — envelope encryption with a random data key per archive; the key-encryption key is scrypt-derived from the operator passphrase (N=32768, r=8, p=1, random salt). The passphrase is never stored. Scheduled backups use a scrypt-derived key kept in `dataDir/backup.key` (0600); the archive header records the salt so the passphrase alone opens it on a fresh PC. Restore always derives from the typed passphrase.
- **Schedule / retention / status** — `backup_settings` (destination folder, daily `HH:MM` local, hourly option, retain count 1..365) + `backups` run rows (verified/failed, archive path, error, manifest summary, trigger, start/finish). `backup-scheduler.ts` decides due slots deterministically from settings + local clock + run history; a failed attempt covers its slot (no retry storm); the timer is unref'd background work. Snapshot/encryption/write run synchronously on the Node event loop, so a large backup briefly pauses HTTP handling (measured ≈70 ms for the 2.4 MB synthetic fixture) — there is no network wait and failures never stop the server. Retention prunes only `backup-pharmacy-*.phb` files beyond the newest N; safety backups keep their own last 5. Status warnings cover last failure, destination unavailability/same-device, missing key/passphrase, stale daily/hourly and pending restore. Disk-space prechecks use `statfsSync`. The manifest's store identity is read from the snapshot DB itself.
- **Restore** — two-phase: preflight decrypts to a temp directory and verifies schema compatibility, counts/aggregates, SQLite/foreign-key/stock/invoice/Rx-attachment reconciliation, attachment decryption and data-drive free space, returning a short-lived token bound to path+SHA-256. Activation re-verifies, rejects a live DB outside the data directory, creates an encrypted pre-restore safety backup, records which live artifacts exist (`priorLiveArtifacts`), stages files under `dataDir/restore-staging/<id>/` and writes `restore-pending.json` atomically. On the next startup (before opening the DB) `applyPendingRestore` verifies the staged files, moves live data to `restore-rollback/<id>/`, swaps in the restored database/key/attachments, reconciles against the manifest and rolls back on failure; the outcome is recorded in `restore-log.json` and the restored database's audit trail. If a previous start was interrupted mid-swap (rollback folder contains live artifacts), the next start restores the previous artifacts from the rollback folder — it never deletes or re-applies over a non-empty rollback folder; if recovery itself fails, startup stops (exit 3) with marker + rollback folder kept. Failure before any live move cleans the plaintext staging and clears the marker; a stash failure is only `failed` when every moved artifact was put back, otherwise startup stops. Plaintext staging is removed on applied/failed/rolled_back/recovery paths; rollback copies are retained (newest 3) under the protected data dir. Pending restore blocks the scheduler, new preflights and fresh setup creation. Fresh-installation endpoints (`/api/setup/restore/*`) are available only while `setupStatus().needsSetup`; a fresh staged restore is applied on next start and can only be abandoned manually (`restore-pending.json` + `restore-staging/`), while an existing installation has an owner cancel.
- **Owner-only UI** — Settings → Backup & restore (passphrase, destination/schedule/retention, health cards, warnings, run history, guided verify→review→confirm→stage→cancel) and the first-run Setup "Restore from a backup instead" entry. `backup.manage` is owner-only at the route + service boundary.
- **Operator runbook / limits** — `docs/operations/BACKUP-RESTORE.md`; evidence and pending hardware gaps in `docs/validation/backup-restore.md`. Same schema version is required to restore; real Windows / external-drive / disk-full / ≤30-minute restore timing remain acceptance gates for #84 and #83.


### Signed offline updates and migrations (SYS-15, implemented; hardware acceptance pending)

- **Package (`update-package.ts`, `update-trust.ts`)** — one `.phup` JSON envelope signed with Ed25519 over the canonical `{format, formatVersion, algorithm, keyId, payload}`; trust anchors are compiled-in public keys (`poc-vendor-2026` is a synthetic POC anchor whose private key lives only in `tests/fixtures/updates/` — replace before deployment). No unsigned/unknown-key path. Payload: package id/version/kind/vendor/compatibility (`minAppVersion`, optional `maxAppVersion`, `minSchemaVersion`, `targetSchemaVersion`), optional forward `migrations[]` (contiguous from current schema to target), `catalogue.products[]`/`catalogue.rules[]` (applied through `createProduct`/`createProductRule`), and `configuration.settings[]` restricted to an allow-list (`rx.retentionMonths`, `sales.blockBelowCost`, `sale.discount.lineThresholdBp`, `sale.discount.billThresholdBp`). Payload schema is strict (unknown fields rejected).
- **Preflight** — signature verified before payload interpretation; compatibility and migration plan checked; duplicate `packageId+version` or file hash refused (`PACKAGE_ALREADY_APPLIED`); **dry-run on a `VACUUM INTO` snapshot copy** executes every migration, catalogue op and setting in a transaction, runs reconciliation and asserts the 23 historic tables + stock/invoice/ledger aggregates are unchanged and only declared products/rules/migrations changed; discarded afterwards. Backup readiness (SYS-14 passphrase + destination) is required before a token is issued. Failures are recorded as rejected attempts (`update_jobs`, `update_log`, audit) and never touch live data.
- **Apply** — owner-only `updates.apply`; literal `UPDATE` confirmation; re-reads/re-verifies the exact validated package (path + SHA-256), re-checks compatibility and re-runs the dry-run; creates a mandatory encrypted **pre-update backup** (SYS-14 kind `pre-update`), writes `dataDir/update-pending.json`, then applies migrations (+ `schema_migrations` rows), catalogue ops and allow-listed settings in **one `BEGIN IMMEDIATE` transaction** with postcondition checks before commit. The job's `applied` status, `update_log` row and `update.applied` audit are written in the same transaction. Any error rolls everything back; the job is `failed`, the backup is kept.
- **Recovery / rollback** — `reconcileUpdateState` runs at startup before serving: an interrupted non-applied job means SQLite rolled back → job `rolled_back` (`UPDATE_INTERRUPTED_ROLLED_BACK`), failed outcome + audit, marker removed, backup kept; an applied job with a leftover marker is cleaned up; stale validations expire. A successful update is undone by restoring the pre-update backup through SYS-14. Restore schema compatibility is a range `[app baseline .. current DB schema]`, so pre-update (older schema) and post-update archives are restorable on the updated installation, while a fresh baseline install only accepts baseline-schema archives. No automatic re-apply.
- **State/UI** — migration **v9 `offline_update_jobs`** adds `update_jobs` (lifecycle, backup path, error, hashed preflight token, summary); existing `update_log` records final `applied`/`failed`/`rejected` outcomes. Settings → Offline updates (owner): health, trust anchor, backup readiness/blockers, validate → summary + dry-run checks → type `UPDATE` → apply → checks + backup path + rollback guidance, attempt history. `scripts/build-update-package.mjs` builds/signs packages; runbook `docs/operations/OFFLINE-UPDATES.md`, evidence `docs/validation/offline-updates.md`.
- **Limits** — no app-binary replacement (installer/SYS-09 track); same-version/downgrade refused; real Windows/USB/power-cut/HDD timing not verified; synthetic trust anchor; updates are synchronous on the event loop.

## 6. Permission matrix (canonical: `src/shared/permissions.ts`)

Roles: `owner`, `pharmacist`, `cashier`, `stock_clerk`, `accountant`. A user may hold several roles in a store; the effective permission set is the union of those role permissions for the active store. There is no independent per-user permission grant in the POC ("optional / if granted" is not a mechanism). The matrix below matches `src/shared/permissions.ts` and `tests/unit/permissions.test.ts`; dependent modules call the same keys at their service/route boundary and the client only hides actions using `/api/auth/session` permissions. All roles include `store.read` and `catalog.read`; only roles shown with a key hold it.

| Capability (exact permission keys) | owner | pharmacist | cashier | stock_clerk | accountant |
| --- | --- | --- | --- | --- | --- |
| Store settings, users/roles, invoice series, backup/restore/update, outbox (`store.manage`, `users.manage`, `invoice_series.manage`, `backup.manage`, `updates.apply`, `outbox.manage`) | ✅ | — | — | — | — |
| Product master edits (`catalog.manage`) | ✅ | — | — | — | — |
| Classification/tax/schedule rule edits (`catalog.classification.manage`) | ✅ | ✅ | — | — | — |
| Inventory view / search (`inventory.read`) | ✅ | ✅ | ✅ | ✅ | ✅ |
| Count submit (`inventory.count.submit`) | ✅ | — | — | ✅ | — |
| Inventory adjust, count approve, recall (`inventory.adjust`, `inventory.count.approve`, `inventory.recall.manage`) | ✅ | ✅ | — | — | — |
| Quarantine (`inventory.quarantine`) and rack update (`inventory.rack.update`) | ✅ | ✅ | — | ✅ | — |
| Purchases view (`purchase.read`) | ✅ | ✅ | — | ✅ | ✅ |
| Purchase drafts, import and supplier mappings (`purchase.manage`, `purchase.import`) | ✅ | — | — | ✅ | — |
| Purchase posting (`purchase.post`) | ✅ | — | — | — | — |
| Supplier master (`supplier.manage`); view (`supplier.read`) | ✅; ✅ | —; ✅ | —; — | —; ✅ | —; ✅ |
| Customer profile create/edit (`customer.manage`); view (`customer.read`) | ✅; ✅ | ✅; ✅ | ✅; ✅ | —; ✅ | —; ✅ |
| POS sale, hold, reprint, cash receipt (`sale.create`, `sale.reprint`) | ✅ | ✅ | ✅ | — | — |
| Discount above limit and sale void (`sale.discount.override`, `sale.void`) | ✅ | — | — | — | — |
| Sales return create (`return.create`) | ✅ | ✅ | ✅ | — | — |
| Return disposition to saleable (`return.disposition`) | — unless also `pharmacist` | ✅ | — | — | — |
| Prescription read/export/attachment (`rx.read`, `rx.export`, `rx.attachment.read`) | ✅ | ✅ | — | — | — |
| Prescription verification (`rx.verify`) | — unless also `pharmacist` | ✅ | — | — | — |
| Shortage book (`shortage.manage`) | ✅ | ✅ | ✅ | ✅ | — |
| Reorder proposals (`reorder.manage`); purchase orders (`purchase_order.manage`) | ✅; ✅ | ✅; — | —; — | —; — | —; — |
| Expiry queue (`expiry.read`); expiry/quarantine return prep (`expiry.manage`) | ✅; ✅ | ✅; ✅ | ✅; — | ✅; ✅ | —; — |
| Claims manage (`claim.manage`); claim settlement (`claim.settle`) | ✅; ✅ | ✅; — | —; — | ✅; — | —; — |
| Party ledger view (`ledger.read`) | ✅ | ✅ | — | — | ✅ |
| Payments/receipts (`payment.manage`) | ✅ | — | ✅ | — | ✅ |
| Cash shift open/close (`shift.open`, `shift.close`) | ✅ | ✅ | ✅ | — | — |
| Expenses (`expense.manage`) | ✅ | — | — | — | ✅ |
| Closed-shift variance acknowledgement (`shift.variance.acknowledge`) — owner-only sign-off; visibility/queue only, no prerequisite or threshold | ✅ | — | — | — | — |
| Post-close shift corrections (`shift.correction.manage`) — linked append-only cash (to current open effect shift) or party-ledger correction | ✅ | — | — | — | ✅ |
| Dashboard (`report.dashboard`) | ✅ | ✅ | ✅ | — | ✅ |
| Financial/tax/audit reports and export (`report.financial`, `report.tax`, `report.audit`, `audit.read`) | ✅ | — | — | — | ✅ |
| Inventory/profit/export reports (`report.inventory`, `report.profit`, `report.export`) | ✅ | ✅ (`report.inventory`, `report.profit`, `report.export`) | — | ✅ (`report.inventory`, `report.export`) | ✅ |
| OCR scan review (`ocr.review`) | ✅ | ✅ | ✅ | ✅ | — |
| Device pairing/revocation (`device.manage`) | ✅ | — | — | ✅ | — |

Rules that follow from the matrix: **ownership does not confer clinical authority.** The owner baseline deliberately excludes `rx.verify` and `return.disposition`; an owner who is a registered pharmacist must also hold the `pharmacist` role (roles are additive). Prescription verification and approving returned medicine for saleable stock therefore require the pharmacist role in the actor's role set. The stock clerk can receive/import and hold purchase drafts, quarantine stock and prepare supplier returns, but only the owner can post a purchase, settle claims or void a sale; the owner or pharmacist can approve count variances. The registered pharmacist can verify prescriptions, adjust/approve counts and disposition returned medicine, but cannot change store settings, manage users or see tax/audit exports unless also holding the owner or accountant role. Cashiers never receive any `rx.*` permission. All cart items and sensitive Rx data are filtered by the API before reaching a cashier; UI hiding alone is never security. Role assignment changes are audited (`user.roles.updated`) and re-loaded on the next request.

## 7. API conventions

Base URL `http://127.0.0.1:<port>/api`; JSON request/response. Errors: HTTP 4xx/5xx with `{ error: { code, message, details?, requestId? } }`. Codes are stable (`FORBIDDEN`, `UNAUTHENTICATED`, `VALIDATION_ERROR`, `STOCK_CONFLICT`, `DUPLICATE_DOCUMENT`, `IDEMPOTENCY_CONFLICT`, `RX_REQUIRED`, `RX_VERIFICATION_REQUIRED`, `PRODUCT_BLOCKED`, `COUNT_STALE`, `NOT_FOUND`, `CONFLICT`, `SETUP_REQUIRED`, `DISK_SPACE`, etc.).

Auth: `POST /auth/login` (username, password; sets HttpOnly `pharmacy_session`; returns user, role list, permissions, csrfToken, store, needsSetup), `POST /auth/logout`, `GET /auth/session`, `POST /auth/lock`, `POST /auth/unlock`, `POST /auth/change-password`.

Mutating requests require `X-CSRF-Token` matching the session — including lock, logout and user-role/password changes. Pre-session login/setup/unlock and device-token-authenticated pairing/scan upload are the only exemptions; authenticated OCR import still requires CSRF (exemptions are matched on the full URL path, per route). Tests obtain the token from login/session. Idempotent posting endpoints require `idempotencyKey` (body or `Idempotency-Key` header). Responses include `requestId` header.

Representative endpoints (all under `/api`; final route names frozen in `src/server/routes/index.ts`):

- Setup/health: `GET /health`, `GET /setup/status`, `POST /setup` (first-run owner/store creation, unauthenticated only when no store/users exist).
- Store/config/users: `GET/PUT /store`, `GET /invoice-series`, `POST /invoice-series`, `GET /users`, `POST /users`, `PATCH /users/:id/roles`, `POST /users/:id/password`, `GET /audit` (filtered), `GET /permissions`.
- Products: `GET /products?q=&rack=&active=`, `POST /products`, `GET /products/:id`, `PATCH /products/:id`, `POST /products/:id/archive`, `GET /products/:id/availability`, `GET/POST /products/:id/rules`, `GET/POST /products/:id/aliases`, `GET /products/:id/purchase-history`, `GET/PUT /products/:id/stock-policy`, `GET /racks`.
- Suppliers: CRUD `/suppliers`, product mappings `/suppliers/:id/products`; customers CRUD `/customers`, search.
- Inventory: `GET /inventory/lots`, `GET /inventory/summary`, `POST /inventory/lots/:id/rack`, `POST /inventory/quarantine`, `POST /inventory/recalls`, `GET /inventory/recalls/:id/trace`, `GET/POST /stock-counts`, `POST /stock-counts/:id/lines`, `POST /stock-counts/:id/approve`, `POST /reservations`, `POST /reservations/:id/release`, `POST /reservations/expire`.
- Purchases: `GET/POST /purchases` (draft), `GET/PATCH /purchases/:id`, `POST /purchases/:id/post`, `POST /purchases/:id/validate`, `POST /purchases/import-preview`, `POST /purchases/:id/attach-source`.
- OCR/pairing: `POST /devices/pairing`, `POST /devices/pair`, `GET /devices`, `POST /devices/:id/revoke`, `POST /ocr/scans` (device-token or authenticated USB import), `GET /ocr/scans`, `POST /ocr/scans/:id/create-draft`, `POST /ocr/import`.
- Sales: `POST /sales` (atomic post), `GET /sales`, `GET /sales/:id`, `POST /sales/:id/void`, `POST /sales/:id/reprint` (logs print), `GET /sales/:id/receipt?format=a4|thermal|json`, `POST /sales/:id/returns`, `GET /returns`, `POST /returns/:id/disposition`; drafts: `GET/POST /sale-drafts`, `PATCH/DELETE /sale-drafts/:id`, `POST /sale-drafts/:id/post`; tenders: `POST /tenders/:id/confirm`, `POST /tenders/:id/fail`.
- Prescriptions: `GET/POST /prescriptions`, `GET /prescriptions/:id`, `POST /prescriptions/:id/verify`, `POST /prescriptions/:id/lines/:lineId/verify` if needed, `GET /prescriptions/:id/attachment`, `POST /prescriptions/:id/attachment`, `GET /h1-register`, `GET /h1-register/export`.
- Reorder: `GET/POST /shortages`, `PATCH /shortages/:id`, `GET /reorder/proposals`, `GET/POST /purchase-orders`, `PATCH /purchase-orders/:id`, `POST /purchase-orders/:id/place`, `POST /purchase-orders/:id/cancel`, `GET /purchase-orders/:id/export`.
- Expiry/claims: `GET /expiry/queue`, `GET/POST /supplier-returns`, `POST /supplier-returns/:id/dispatch`, `POST /supplier-returns/:id/events`.
- Customer requests: `GET/POST /customer-requests`, `PATCH /customer-requests/:id`, `POST /customer-requests/:id/complete`.
- Finance: `GET /shifts/current`, `POST /shifts/open`, `POST /shifts/:id/close`, `POST /expenses`, `GET /shifts/:id/summary`, `GET /ledger/:partyType/:partyId`, `POST /payments`, `POST /payments/:id/allocations`, `GET /ledger/aging`.
- Reports: `GET /reports/dashboard`, `GET /reports/inventory`, `GET /reports/sales`, `GET /reports/tax?from&to&format=csv|json`, `GET /reports/profit`, `GET /reports/audit`, `GET /reports/abc` (P1).
- System: `GET /backups/status`, `GET/POST /backups`, `PUT /backups/settings`, `POST /backups/passphrase`, `POST /restore/preflight`, `POST /restore/activate`, `POST /restore/cancel`, fresh-install `POST /setup/restore/preflight|activate`, `GET /updates/status`, `POST /updates/preflight`, `POST /updates/apply`, `GET/POST /outbox`, `POST /outbox/:id/retry`.

Route names may be refined in implementation, but services and tests must keep the contract documented in code. All list endpoints are bounded/paginated (default 50, max 200) and parameterized SQL only.

## 8. UI architecture

- Single React SPA with a left navigation + top status bar (store, business date, user, shift, offline indicator, lock). No external network requests; system font stack; inline SVG icons.
- Screens required by requirements (routes):
  1. `/login` — local sign-in, user switch, offline indicator, lock/unlock.
  2. `/setup` — first-run owner/store wizard.
  3. `/` — Owner dashboard with actionable cards and drill-down links (guard: reports.view/financial).
  4. `/billing` — Keyboard-first counter: search focus, FEFO/rack/stock result list, cart with unit/qty/lot/discount, Rx gate prompts, tenders, post, receipt print.
  5. `/invoices` — History/filter/detail, reprint, linked return, void.
  6. `/catalogue` — Product variants, units, effective rules, aliases, rack, provenance.
  7. `/inventory` — Lots with state quantities, rack filter, quarantine, recalls, counts, valuation.
  8. `/receiving` — Draft list + receive stock editor/manual entry, import preview, OCR queue/source review, validation issues, post.
  9. `/scanner` — Host-side Android scanner pairing, QR/code, pending/received scans, device management, USB import (and link/explanation for phone app).
  10. `/reorder` — Shortage book, explainable proposals, supplier-grouped PO drafts, order lifecycle/export.
  11. `/expiry` — Expiry buckets/deadlines, quarantine/return slips, claims and settlements.
  12. `/customers` — Customer profiles, requests, dues/ledger, payment allocation.
  13. `/prescriptions` — Rx capture/verification workspace, line matching, H1 register + exports.
  14. `/suppliers` — Supplier master/terms, ledger, payments/credit notes.
  15. `/closing` — Shift open/close, cash count, expenses, tender summary/variance.
  16. `/reports` — Sales/tax/profit/inventory/audit/ABC reports and exports.
  17. `/settings` — Store/licence/fiscal/printer fields, users/roles, invoice series, backup/restore, offline updates, audit.
  18. `/scanner-phone`? Android app is separate; host `/scanner` handles pairing. A phone-friendly fallback page may be added later but cannot claim bundled ML Kit.
- Keyboard-first counter: `/` focuses search; arrows navigate results; Enter selects/confirms explicit variant; quantity input; shortcuts for hold, payment, post, print; Escape cancels modal; visible focus ring; accessible labels. Layouts must work at 1366×768 and 1024×768 (responsive breakpoints, scrollable tables, no essential action hidden). Long names/errors wrap.
- Data loading through a typed `api.ts` wrapper (`credentials: same-origin`, CSRF header from session, error display, abort). Server state is authoritative; after mutations, invalidate/refetch relevant view. No optimistic posting.
- Receipt/print views: server-rendered self-contained HTML (inline CSS, local fonts) for A4 and 80/58 mm; print attempt logged via endpoint; browser print/save-PDF supported. Printer configuration is stored; actual printer use is documented as hardware verification pending.
- Screenshot approval: every listed screen must have a reviewed screenshot captured by Playwright against the seeded demo build at 1366×768 (and key screens at 1024×768), reviewed and approved by the conductor in `docs/screens/approvals.json` per `docs/agent-ops/SCREEN-APPROVAL.md`. No screen is "done" without approval. UI changes invalidate affected approvals by build SHA/hash.

## 9. Testing strategy

- **Unit tests (pure, fast):** money/tax rounding, unit conversion, pack math, FEFO sorting, reorder formula, permissions matrix, price/return allocation, GST split, gate logic (Rx/schedule), screen approval/merge-gate helpers, Zod schemas. Attribute requirement IDs in describe/test names.
- **Integration tests (real SQLite temp file + HTTP app via supertest):** each domain's acceptance scenarios, negative/permission/concurrency/idempotency paths; migrations and restart persistence; API + DB assertions (ledger reconciliation); two DB connections for last-unit race; injected failure inside transaction for rollback.
- **E2E Playwright:** seeded synthetic demo, offline (no external requests; block or assert all requests local), keyboard-first billing path, receipt, Rx gate, returns, purchase→stock→sale→close, screenshot capture. Every screen smoke + screenshot approval.
- **Benchmark:** `scripts/benchmark.ts` generator for ~25k SKUs / 50k lots / 100k invoices (configurable smaller in CI) measuring startup, search P95, bill-save P95, dashboard/report timing, process memory; report hardware and settings. 4 GB Windows HDD baseline cannot be measured on this macOS host — record as pending, do not pass off as Windows evidence.
- **Definition of done per issue:** scope implemented at the real service/screen; automated tests cover acceptance + negative + persistence; permissions enforced; docs/PR evidence including commands/results; screenshots approved when UI changed; migration/seed/restart verified; Windows/Android device-only items flagged pending; CI/typecheck/build/tests green; review + architecture signoff if major; merged via gate.
- **No fabricated test evidence.** Tests and commands in PRs must be runnable and actually run by the author on their branch; reviewer reruns focused checks.

## 10. Offline, reliability, security

- Bind 127.0.0.1 by default (`PHARMACY_HOST` override only for explicit LAN with pairing checks). No remote asset fetch in UI. All state local. External operations go through an outbox and are non-blocking.
- SQLite: `journal_mode=WAL`, `synchronous=FULL`, `foreign_keys=ON`, `busy_timeout=5000`, `wal_autocheckpoint` bounded. Startup `PRAGMA quick_check`/integrity; migration transaction; data dir separate from app; disk-space preflight (`statfsSync`) for large imports/backups; error messages with recovery guidance. No silent resets: startup fails safe if DB is corrupt; restoration must be explicit.
- Transactions use `BEGIN IMMEDIATE`; all validation after lock acquisition; unique constraints as backstop. `idempotency_keys` prevents duplicate posting; operation result stored and replayed. Concurrency tests use separate DB connections/worker requests.
- Password hashing scrypt N=2^15/r=8/p=1, random salt, constant-time compare. Failed-attempt counters and lockout (5 failures → 5-minute lock) are updated atomically inside `BEGIN IMMEDIATE`; login inserts the session and `auth.login` audit in the same transaction; unlock and its audit are likewise one transaction. Session TTL is a fixed 12 hours from sign-in (the POC absolute lifetime; no sliding extension), HttpOnly/SameSite=Strict cookie, CSRF header required on mutations including lock/logout (only pre-session login/setup/unlock and device-token pairing/scan routes are exempt). `withImmediate` is synchronous-only and rejects a Promise-returning callback. No default production secrets; first-run creates owner; demo seed uses documented synthetic credentials only via env/system command.
- Attachments encrypted AES-256-GCM; keys generated per data dir (0600), never committed; exports/access audited; role checks at route and service.
- Backups: consistent DB snapshot via SQLite backup/VACUUM into + attachments/config manifest; manifest SHA-256, manifest+archive encrypted; verify before restore; restore only owner, requires explicit confirmation, writes to fresh data dir/atomic swap, pre-restore copy. Schedules: daily close triggers backup attempt; hourly optional via a local scheduler when enabled. UI shows last success/failure. Actual external-drive hardware test pending.
- Offline updates: Ed25519-signed versioned package (`schemaVersion`, minVersion, files hash) verified against a compiled-in public key; owner authorization; pre-update backup; migrations only forward; invalid package leaves current install untouched. Detailed update packaging may follow after core.
- Crash safety: committed transactions survive kill; uncommitted rollback automatically; SQLite WAL recovery startup; test with subprocess kill during posting (`scripts/crash-test` or integration helper) and with an injected SQLite failure (e.g. trigger `RAISE(ABORT)` or faulty clock) proving no partial financial/stock state.
- Privacy: patient/prescriber data only on prescriptions; minimal customer profile; Rx attachment access logs; exports restricted; redact secrets; retention metadata.

## 11. Delivery sequencing and work packages

Dependency order follows `ISSUE_INDEX.md`, grouped into reviewable PRs:

1. **Process:** agent ops/roles/gates (conductor, PR #1) — concurrently with architecture.
2. **Foundation slice A (lead + coder A):** scaffold, DB/migrations, auth/RBAC, setup/store config, audit, idempotency, seed, base UI shell, tests. Must merge first.
3. **Catalog + inventory core (coder B):** product master, units, rules, suppliers, customers, lot ledger, FEFO/eligibility, racks, counts, recalls, tests, basic screens.
4. **Billing + Rx core (coder C):** tax/pricing, sales posting, drafts, tenders, returns/dispositions, cancellations, prescriptions/verification/H1/partial, tests.
5. **Purchasing + OCR intake (coder D):** drafts, validation, import preview, posting/payables, OCR scan schema/pairing/USB import; then Android companion (platform engineer).
6. **Operations (coder E/F):** reorder/shortages/POs, expiry/claims, customers/requests, supplier/customer ledger/payments, shifts/expense/close, reports, tax/profit exports.
7. **Reliability & packaging (coder G):** backup/restore, offline updates, outbox, crash/disk tests, Windows portable bundle/installer, benchmark scripts.
8. **UI/E2E (UI coder + lead):** all screens, Playwright flows, screenshots; conductor approves every screen.
9. **Review loop:** each PR goes to reviewer (low effort); major changes (schema, auth/security, ledger/posting, merge gates, cross-cutting architecture) are escalated by reviewer to architect (high effort) for architectural review; coder addresses findings; CI; conductor verifies gates/screens then merges. Reviewer cannot modify code; architect only wakes on reviewer request; conductor assigns next issue and reports blockers.

Initial reviewer/architect review of this architecture document is a required gate before implementation merges. Work packages and write scopes are recorded on the shared DSH Agent Teams board and mirrored to GitHub labels/repo board because the current token lacks `read:project` (blocker BLOCK-001).

## 12. Known limitations / pending evidence (initial)

- No Windows hardware or printer/scanner available during initial build: Windows installer execution, 4 GB/HDD benchmarks, thermal/A4 printing and scanner hardware tests are **pending**, not passed. macOS + Node 26 verification and Playwright browser tests are valid for logic/UI only.
- Android app/emulator availability is being validated; real phone camera/OCR accuracy (30–50 invoices) and 3–10 s targets are **pending** until target hardware exists. Synthetic layout tests and emulator runs, if any, must be labeled as such.
- Real Indian drug classifications/tax rates require pharmacist/accountant validation; all seeded classifications are synthetic demo fixtures.
- GitHub Project V2 read/write is blocked by missing token scope `read:project`; issue labels + repo board are canonical fallback. User must grant project scope (or use the web UI) before automatic project status sync is claimed.
- Formal GitHub review approval is impossible for a single-account PR author; the approved workflow uses comment/label + head-SHA-bound checks and CI auto-merge after controller approval. Branch protection is unavailable on a free private repo; enforcement is by workflow/merge script, not GitHub-enforced protection.
