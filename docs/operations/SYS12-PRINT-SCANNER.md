# SYS-12 — local printing, configurable stockist templates and keyboard-wedge scanner (#82)

**Status:** actionable software scope implemented on branch `feat/sys12-print-scanner` (task-149). **#82 stays In Progress**: physical printer/driver/paper, paper-out/reconnect, a real keyboard-wedge scanner and low-end Windows timing remain real-hardware gates (see [Honest gaps](#honest-gaps--not-verified)). No hardware claim is made from browser/emulator/synthetic evidence.

**Where:** `Printing & scanner` in the Stock navigation (`/print`) → tabs **Print & reprint**, **Templates & paper**, **Print history**, **Scanner**. Also reachable from the existing Invoices (`/invoices` reprint) and Labels (`/labels`) screens, which are unchanged.

## What the user can do

| Need | Screen | Result |
|---|---|---|
| Configure a printer/paper profile | Templates & paper → New template / Edit | Saved. Paper (58 mm, 80 mm, A4/PDF, stockist 10×12, 10×6), copies (1–5), four margins (mm), ordered item columns, print options, default flag, optional Windows printer name hint and notes. |
| Check a stockist format **before** printing | physical-mm preview (right side, Updates live) | The exact printable HTML at real mm sizing (`@page` + `.sheet` in mm), a 10 mm ruler scale, copy sheets and the selected columns. Sample data for template editing; real document snapshot for Print & reprint. |
| Print the original invoice/receipt/challan/order/statement | Print & reprint → choose document → **Print original** | A print attempt (#1, `print`) is created; the browser print dialog opens for the local printer. **No sale, stock, tax, ledger or invoice number is written.** |
| Record what happened at the printer | Confirm box: **It printed** / **Printer error or paper out** | `confirmed` or `failed` (with a failure reason such as “Printer offline / paper out”). Repeating the same status is idempotent. A final attempt cannot change status. |
| Recover from paper-out / offline printer | Failed attempt → **Reprint original after printer fix** | A new attempt (`reprint`, attempt #2…) re-renders the **stored original document snapshot** and **original template snapshot** — same invoice number, same values, visibly marked `REPRINT of original print attempt #1`. The failed attempt stays in history. |
| Reprint a copy after a price/template change | Enter a reprint reason → **Reprint original** | The reprint uses the stored snapshot from the referenced attempt, not the edited template; a reason is mandatory and audited. A fresh print (new document state) only happens by selecting the document again without a reprint reference. |
| Audit print history | Print history tab | Every attempt (newest first) with document, template/paper, copies, action, status, actor, reason/failure; filter by document type/status; “Open to reprint” loads the document back into Print & reprint. |
| Test the barcode scanner | Scanner tab | One focused input (“Scan barcode or label”) that keeps focus after each scan; accepts Enter **or** Tab as the wedge terminator. Exact manufacturer barcode → one product; shared barcode → explicit variant choice; internal `PSKU-`/`PLOT-`/`pharmapoc://` label → existing INV-07 resolver; unknown → recovery panel. Recent scans from the audit trail. |

## Printer / paper profiles

A **template** is the saved printer + paper + layout profile. Built-in templates are seeded once per store (idempotent, lazily on first use) and can be edited but not deleted; custom templates can be created, edited and deleted. Exactly one default exists per document type (partial unique index + service promotion on delete).

| Paper key | Label | Physical size | Allowed document types |
|---|---|---|---|
| `thermal_58` | Thermal receipt 58 mm roll | 58 mm wide roll | receipt |
| `thermal_80` | Thermal receipt 80 mm roll | 80 mm wide roll | receipt |
| `a4` | A4 sheet / PDF | 210 × 297 mm | receipt, invoice, challan, order, collection statement |
| `stockist_10x12` | Stockist 10 × 12 in | **254 × 305 mm** | invoice, challan, order, collection statement |
| `stockist_10x6` | Stockist 10 × 6 in | **254 × 152 mm** | invoice, challan, order, collection statement |

- **PDF** is produced by choosing “Save as PDF” in the browser print dialog; the A4 template is the paper/layout for that path. The app never silently changes the Windows default printer: the operator chooses the printer (e.g. the name hinted in the template) in the dialog.
- **Copies** (1–5) are part of the stored template and can be overridden for one print in the UI. Stockist sheets render one copy per page with copy badges (`ORIGINAL FOR BUYER`, `OFFICE COPY`, `TRANSPORT COPY`, `DUPLICATE`, …) and `Copy n of N`; the 10×12 invoice default is 2 copies (original + office copy). Receipt copies repeat the receipt on separate pages.
- **Margins** are top/right/bottom/left in millimetres (0–40, one decimal); the service rejects margins that leave less than 20 mm printable width (or less than 30 mm printable height on fixed sheets).
- **Columns** (invoice/challan/order): `sr`, `item`, `hsn`, `batch`, `expiry`, `qty`, `free`, `rate`, `mrp`, `discount`, `tax`, `amount`. Only applicable keys per document type are accepted; order is canonical (`PRINT_COLUMNS`). The item cell prints name + strength + pack; qty shows the selling unit label. Receipts use the existing receipt renderer (not column-configurable).
- **Options**: invoice — party GSTIN/address, CGST/SGST/IGST breakup, amount in words, payments/balance (tenders), signature line, terms; challan — party GSTIN/address, signature, note; order — signature, note; statement — party GSTIN/address, signature, note. Receipt has no options.
- **Built-ins** (12 seeded; plus A4 variants → 15): receipts 58/80/A4; stockist invoice 10×12 (2 copies, default), 10×6, A4; challan 10×12 (default), 10×6, A4; sale order 10×12 (default), 10×6, A4; collection statement 10×12 (default), 10×6, A4.

### Document types and their source snapshots (no second writer)

| Type | Source (read-only) | Printed fields |
|---|---|---|
| `receipt` | Existing `src/server/services/receipts.ts` `buildReceiptModel` + `renderReceiptHtml` on the immutable sale snapshot (includes STK-01 wholesale paid/free, basis/rule/scheme snapshots and the `wholesale` policy block) | Existing receipt layout including STK-01 wholesale lines (`+ N free`, `Basis …`, `Scheme …`, zero-value free supply note); template paper/copies/margins applied (`@page` margin override, copy pages). |
| `invoice` | Immutable sale snapshot: `sales`, `sale_lines`, `sale_line_lots`, `tenders`, `seller_snapshot_json`, `customer_snapshot_json` | Header + GSTIN/DL, party GSTIN/address/state code, invoice no/date/place of supply, item/batch/expiry/qty/free/rate (PTR/unit price)/MRP/discount/GST%/amount, totals (discount, taxable, CGST/SGST/IGST, round-off, grand total), amount in words, paid/credit/pending/balance, signature and declaration. **Paid/free (STK-01 v21):** reads the stored `paid_qty_units` / `free_qty_units` (+ `paid_qty_base` / `free_qty_base`) snapshots: `Qty` is the paid (billable) quantity, `Free` is the trade-scheme free quantity; retail lines have free = 0 and print `—` in the Free column. Wholesale lines print the short sale-unit code (`pack`/`box`). |
| `challan` | Same immutable sale snapshot, **no amounts by default** | `DELIVERY CHALLAN · NOT A TAX INVOICE`, against-invoice reference, party, batch/expiry/qty/free columns, receiver signature, note that it is a goods-movement copy with no second stock/tax/ledger posting. STK-02’s independent sale-order/challan trace is not merged yet; this adapter can be extended to its snapshot without changing the renderer/UI. |
| `order` | Existing customer order view (`getStaffOrder` → `staff_orders`, `staff_order_lines`) | `SALE ORDER · NOT A TAX INVOICE`, order no/date/status/source/fulfilment, customer name/phone/address, item lines with qty/free columns, deposit/“invoiced as” info lines, customer acknowledgement. No invented prices/totals. |
| `collection_statement` | Existing customer ledger view (`getCustomerDetail` → `ledger_entries`, `payments`) | `COLLECTION STATEMENT`, party name/phone/GSTIN/address, statement no + “as on”, ledger rows with date/type/doc no/particulars/debit/credit/running balance, total debits/credits, closing balance, outstanding, payment-request note + signature. Debit = positive ledger entry (invoice), credit = negative (receipt). |

Everything printed comes from stored snapshots / order / ledger views. **Invoice & challan sources are frozen before printing:** a voided sale is rejected (`409 SALE_NOT_POSTED`) and a sale with a pending digital tender is rejected (`409 PENDING_TENDER`), so a printed tax invoice/delivery challan has a final settlement; a voided sale can no longer be reprinted from the print page (`409 SALE_VOIDED`). A **receipt** may be printed while a UPI/card tender is pending (it shows the pending settlement); once the tender is confirmed the live source differs, so a receipt reprint reports `originalSnapshotMatches: false` and still renders the stored original (pending) snapshot. **Order** and **collection-statement** templates read the current order view / party ledger at print time; a reprint (`reprintOf`) uses the stored attempt snapshot, so later order edits or new ledger rows never change that reprint. Printed product/seller/customer values come from the stored sale snapshots (never mutable product master data); statement party identity comes from the party view. Printing/reprinting adds **only** `print_attempts` + `audit_events`, plus one mirrored `print_events` row per sale-linked attempt **once the dialog actually opens** (`attempted`). It never inserts into `sales`, `sale_lines`, `stock_movements`, `ledger_entries`, `tenders`, `cash_movements` or `invoice_series`; no new invoice number is consumed.

## Print attempt lifecycle and honest browser limits

```
prepared ──► attempted ──► confirmed
   │              │
   └──────────────┴──────► failed
```

- `prepared` — the API created the attempt, rendered HTML and returned it (recorded before the dialog).
- `attempted` — the page called `window.print()` in a hidden iframe (the **only** thing a browser can observe). The UI says “Dialog opened — confirm” and asks staff.
- `confirmed` — staff clicked **It printed**. This is a human confirmation, not a printer sensor reading.
- `failed` — staff saw a printer error / paper out / cancelled dialog (reason stored; default “Marked failed by staff (printer error or paper out)”).
- Final attempts are immutable; retry/reprint creates a new attempt (with `reprintOf` pointing at the original attempt). Repeated `attempted`/same status is idempotent (no duplicate audit row). Illegal transitions return `409 PRINT_ATTEMPT_FINAL`; malformed status → `400 INVALID_PRINT_STATUS`.
- **DB-level guards** (triggers in the migration, direct-SQL tested): `print_attempts_no_delete` (history is never deleted), `print_attempts_final_no_update` (a `confirmed`/`failed` attempt cannot change at all), `print_attempts_identity_no_update` (store, document refs/no/date, template id/name + snapshot, document snapshot, snapshot hash, paper, copies, action, attempt_no, reprint_of, idempotency_key, request_fingerprint, reason, actor, created_at are immutable; nullable columns compared with `IS NOT` so `NULL → value` is rejected too). While non-final, only `status`, `failure_reason`, `note`, `attempted_at`, `confirmed_at`, `updated_at` may change. The service only performs legal transitions.
- **`print_events` mirror timing:** a sale-linked attempt (receipt/invoice/challan) is mirrored into the append-only `print_events` log **only on the first transition to `attempted`** — i.e. when the browser print dialog actually opened — in the same transaction and with the **same id**. So: prepared-only or `prepared → failed` (dialog never opened) → **0** print_events rows; `attempted → confirmed|failed` → exactly **1**; a reprint whose dialog opens → a second row (its own attempt id). The full lifecycle (`print.job.prepared|reprinted|attempted|confirmed|failed`) stays in `audit_events` and `/print` history. In the unfiltered RPT-03 operator feed, a dialog-opened attempt appears once as `print.print` / `print.reprint` (same id) and its `print.job.*` lifecycle rows are skipped; an attempt that **failed before the dialog opened** (no `print_events` row) appears once via its `print.job.failed` audit row, so it is not missing from the combined feed. With an explicit `?action=print.job.prepared|reprinted|attempted|confirmed|failed` filter the audit view returns the matching lifecycle rows (it remains a faithful `audit_events` view — not zeroed). Legacy receipt `reprintCount` counts dialog-opened receipt attempts only.

**Honest limits** (shown in the UI and stored in `PRINT_BROWSER_LIMIT_NOTE`): a browser cannot detect whether the paper actually came out, whether the user cancelled the dialog, or whether the Windows driver reported paper-out/offline. The app records *dialog opened* (`attempted`) and *staff confirmation* (`confirmed`/`failed`); print history is a staff-confirmed attempt log, not a hardware sensor log. Driver-level printer status / spooler job status is **not** integrated.

### Idempotency and original reprint

- `POST /api/print/jobs` accepts `idempotencyKey` (body or `Idempotency-Key` header). The key is bound to the **complete requested action** via `request_fingerprint` = SHA-256 over `{documentType, documentId, templateId, copies, reprintOf, reason, note}` (omitted optional fields = null). An identical replay returns the same attempt (`duplicate: true`) with no new attempt/audit/print_event row, and **re-renders the same HTML** (including the `REPRINT of original print attempt #N` banner and the same `originalSnapshotMatches` value, derived from the stored `reprint_of` row). The same key with *any* different request field (document, template, copies, action/reprint reference, reason or note) returns `409 IDEMPOTENCY_KEY_REUSED` — never a silent old attempt. The UI reuses one key per print intention (retry after a lost response replays the attempt) and refreshes the attempt list on error.
- Each attempt stores `template_snapshot_json`, `document_snapshot_json` and `document_snapshot_sha256`. **Hash invariant (tested for receipt/invoice/challan/order/statement, print + reprint):** `document_snapshot_sha256 === sha256(stableStringify(JSON.parse(document_snapshot_json)))`. Receipt rendering works on a deep clone of the receipt model, so the render-only `reprint`/`reprintCount` flags never mutate the stored snapshot.
- A reprint with `reprintOf` (UI: retry after failure, reprint original) renders the **referenced attempt’s stored document + template snapshots**; it ignores newer template edits and newer ledger/order state. `originalSnapshotMatches` reports whether the live source still hashes to the original snapshot: `true` for an unchanged posted invoice (printed only after pending tenders settle), `false` for a customer statement after new ledger entries, a receipt printed while a tender was pending and later confirmed, or an edited order; `null` when the live source is unavailable/not printable. A reprint of a sale that has since been **voided** is blocked (`409 SALE_VOIDED`); a receipt for a voided sale can be previewed/printed but is tagged **Voided**.
- A reprint without `reprintOf` (document printed before, current template chosen) uses the current document snapshot; it is still `action: reprint` and still requires a reason. The UI always passes the latest attempt when reprinting from the same document.
- Reprints require a reason (`REPRINT_REASON_REQUIRED`), except retrying a `failed` attempt, which defaults to “Printer error — reprint original”.
- A reprint is visibly marked on paper: `REPRINT` badge, “REPRINT of original print attempt #N of <doc> — same original document, no new sale, stock, tax or ledger posting”. **Receipts** also carry “REPRINT of original print attempt #N — same original receipt; …” above the receipt block (the receipt renderer’s own “Reprint #N” alone did not identify the attempt). `print_events` gets a new row only when that reprint’s dialog opens (same sale, `kind` = document type, `action` = reprint).

**Paper-out / printer-offline scenario (automated):** print original (#1) → attempted → failed “Printer offline — paper out” → reprint `reprintOf #1` (#2, same invoice number, stored snapshot) → attempted → confirmed. After the sequence there is exactly **one** sale, one invoice number, the same stock movements; audit has prepared/attempted/failed/reprinted/attempted/confirmed; `print_events` has 2 rows (kind invoice); the failed attempt stays failed. See `tests/integration/print-scanner.test.ts` (“handles printer unavailable…”).

## RBAC and audit

| Gate | Who |
|---|---|
| `print.use` — preview, print, reprint, attempt status, history | owner, pharmacist, cashier, stock_clerk, accountant |
| `print.manage` — create/edit/delete templates, defaults | **owner only** (cashiers etc. get `403 FORBIDDEN`; UI is read-only) |
| `receipt`, `invoice` print | + `sale.reprint` → owner, pharmacist, cashier (stock clerk/accountant get 403) |
| `challan` print | only `print.use` (stock clerk can print the dispatch copy) |
| `order` print | + `customer.read` (all operational roles) |
| `collection_statement` print | + `ledger.read` → owner, pharmacist, accountant (cashier cannot; not listed in the UI and the API returns 403) |
| scan resolve/history | `catalog.read` (all operational roles); history also allows `audit.read`/`report.audit` |
| history read | `print.use` or `audit.read`/`report.audit` |

- No session → 401. Documents are loaded with `store_id = actor.storeId`; another store’s document id returns 404. Attempt/status/template ids are store-scoped.
- Unknown template/document ids → 404; wrong document type for a template → 400 `TEMPLATE_DOCUMENT_MISMATCH`; invalid options/columns/margins/copies → 400 with plain messages; duplicate template name → 409.
- **Audit events** (`audit_events`, append-only): `print.template.created|updated|deleted`, `print.job.prepared|reprinted`, `print.job.attempted|confirmed|failed`, `scan.code.resolved|unknown` (+ the existing `inventory.label.resolved` from the label resolver). Sale-linked attempts are mirrored to the append-only `print_events` **at the first `attempted` transition only** (same attempt id; kind = receipt/invoice/challan, format = paper, action = print/reprint); prepared-only/prepared→failed attempts never reach `print_events` (they remain in `/print` history + `audit_events`). The unfiltered RPT-03 operator feed has one row per dialog-opened attempt (`print.print`/`print.reprint`), skips the other `print.job.*` lifecycle rows, and shows a failed-before-dialog attempt once via `print.job.failed`. An explicit `?action=print.job.*` query returns the matching lifecycle rows. Legacy receipt reprint counters count dialog-opened receipt attempts.
- **Legacy routes untouched:** `GET /api/sales/:id/receipt`, `POST /api/sales/:id/reprint`, `/api/labels/*` keep their behaviour and `print_events`/audit entries. The new print page adds the configurable stockist templates + attempt history; it does not replace the Invoices reprint button.

## Keyboard-wedge scanner

`POST /api/scan/resolve { code }` — one server-side resolution boundary (no product is selected by the client):

1. **Internal label code** (`pharmapoc://label/v1/sku|lot/<id>` or `PSKU-`/`PLOT-` + 12 hex) → existing `resolveLabel`: lot label → exact lot (batch, expiry, MRP, rack, saleable); SKU label → product only with `requiresLotConfirmation: true` + candidate lots. Adds `scan.code.resolved` (kind label) alongside `inventory.label.resolved`.
2. **Exact manufacturer barcode** (product `barcode` or a `barcode` alias, case-insensitive) → `kind: product`, one hit, message “confirm the pack before billing”. Fuzzy name hits are never treated as an exact barcode match.
3. **Shared barcode** (same barcode on 2+ active variants) → `kind: ambiguous`, `requiresExplicitSelection: true`, all variants listed; the UI asks the operator to choose the intended strength/form/pack. **Guard for >20 shared variants:** the exact match count is taken from SQL (not the search page size); when there are more than 20 variants the response is still `ambiguous` with `truncated: true`, `totalMatches: N`, the first 20 items and a truthful message (“shared by N product variants; only the first 20 are shown … correct the shared barcode or search by name/SKU”), and the audit row records `matchCount`/`shownCount`/`truncated`. It never auto-selects a product.
4. **Unknown** → `kind: unknown`, recovery: `{ actions: ['scan_again','search_by_name'], searchHint }`, name/SKU suggestions (marked “not selected”), audited `scan.code.unknown`. A malformed internal label (e.g. `PSKU-NOT-A-REAL-CODE`) is also an explicit unknown, not a product match. Empty/too-long input → 400 `INVALID_SCAN_CODE`.

UI: the scan box is focused when the Scanner tab opens and after each resolve; the page accepts Enter or a non-empty Tab as the wedge terminator; control characters (CR/LF/TAB/STX/ETX) are stripped server-side. Recovery actions: **Scan again** (refocus), **Search by name instead** → manual product search → explicit “Select product” (no sale/stock/reservation; a reminder to bill from Counter billing). Recent scans (last 10) read `scan.code.*` audit events. Resolution never writes sales, stock movements, reservations or label print jobs.

## API summary

| Method & path | Gate | Purpose |
|---|---|---|
| `GET /api/print/templates` | print.use | List templates (seeds built-ins on first call). |
| `POST /api/print/templates` | print.manage | Create custom template (validated; optional default). |
| `PATCH /api/print/templates/:id` | print.manage | Update (document type immutable; default demotion). |
| `DELETE /api/print/templates/:id` | print.manage | Delete custom template; promote a remaining default. Built-ins → 409. |
| `POST /api/print/sample-preview` | print.use | Render a draft template against synthetic sample data (no attempt). |
| `GET /api/print/documents?documentType=&q=&limit=` | print.use + doc gate | Document choices: posted sales (receipt/invoice/challan), customer orders, customers (statement). |
| `POST /api/print/preview` | print.use + doc gate | Render a real document with a template — preview only, no attempt/audit. |
| `POST /api/print/jobs` | print.use + doc gate | Create print/reprint attempt; returns HTML + attempt + paper. Full-request-bound idempotency key; reprint reason rules; void/pending-tender guards. |
| `GET /api/print/attempts?documentType=&documentId=&status=&limit=` | print.use or audit read | Attempt history (newest first) with actor names. |
| `POST /api/print/attempts/:id/status` | print.use | `attempted` / `confirmed` / `failed` (+ reason); final attempts immutable. |
| `POST /api/scan/resolve` | catalog.read | Resolve one scanned code with recovery; audited. |
| `GET /api/scan/history?limit=` | catalog.read or audit read | Recent scanner resolutions/unknowns from the audit trail. |

Shared constants/types: `src/shared/print.ts` (papers, document types, allowed papers, columns, options, built-ins, status labels, browser-limit note, amount-in-words). UI: `src/client/pages/PrintScanPage.tsx`, CSS block `SYS-12 (#82) printing & scanner` in `src/client/styles.css`, nav `/print` under Stock.

## Migration

`print_templates_and_attempts` is the **final slot v22**: the branch has merged current main `043be26`, with EXP-05 v17, POS-11 v18, MD-05 catalogue provenance v19, SYS-07 mobile owner reports v20 and STK-01 wholesale pricing/trade schemes v21 (v1–v21 untouched). Tables:

- `print_templates` — id, store, name (unique per store), document_type, paper, printer_name, copies 1–5, four margins 0–40 mm, `columns_json`, `options_json`, `is_default`, `is_builtin`, notes, timestamps; partial unique index `idx_print_templates_default` (one default per store + document type).
- `print_attempts` — id, store, document_type/id/no/date, template id/name, `template_snapshot_json`, `document_snapshot_json`, paper, copies, action (`print`|`reprint`), attempt_no (unique per store+doc), status, `reprint_of`, `idempotency_key` (unique per store), `request_fingerprint` (full-request idempotency binding), reason, note, failure_reason, `document_snapshot_sha256`, actor, created/attempted/confirmed/updated timestamps.
- **Triggers:** `print_attempts_no_delete`; `print_attempts_final_no_update` (WHEN OLD.status IN ('confirmed','failed')); `print_attempts_identity_no_update` (all identity/snapshot/hash/request-binding/action/actor/created_at/reason columns, `IS NOT` for nullable ones; only status/failure_reason/note/attempted_at/confirmed_at/updated_at may change while non-final). Direct-SQL UPDATE/DELETE tests live in `tests/integration/print-scanner.test.ts`.
- No rows are seeded by SQL; built-in templates are seeded idempotently per store on first use (deterministic ids `ptplb_<storeId>_<key>`). Known edge: if a custom template already uses a built-in name, that built-in row is skipped (the custom row stays default-eligible); built-ins cannot be deleted, so the default always resolves.

Migration tests: `tests/unit/migrations.test.ts` (fresh/replay + v17→latest + **v21→v22 STK-01→SYS-12 upgrade** + trigger/fingerprint presence + default uniqueness), `tests/integration/migrations.test.ts` (v16→latest + v21→v22) and `tests/integration/backup.test.ts` (schema version 22) updated. The final v22 migration keeps the v19 catalogue provenance, v20 mobile-report and v21 STK-01 objects untouched.

## Verification (this branch)

```bash
npm run typecheck                      # tsc --noEmit
npm test                               # full vitest suite (see PR for counts)
npx playwright test tests/e2e/ui-print-scan.spec.ts   # with PHARMACY_E2E_PORT set; builds from dist/
node scripts/capture-ui-sys12-print.mjs --out docs/agent-ops/screens/pr-142 --port 4607
```

- **Integration** `tests/integration/print-scanner.test.ts`: **23 tests** — includes the SYS-12 × STK-01 paid/free/basis test; template seeding/validation/RBAC/audit; RPT-03 one-row-per-attempt feed + explicit `?action=print.job.*` audit filters + failed-before-dialog row; physical-mm page CSS + copies + columns/options; invoice/challan/order/statement/receipt rendering from snapshots; prepared→attempted→confirmed; full-request idempotency binding (template/copies/reason/note/reprint reference mismatches → 409); DB triggers (identity/final/no-delete direct SQL); print_events mirror timing (prepared-only/prepared→failed = 0; attempted = 1; reprint = 2nd) + RPT-03 one-row-per-attempt feed; reprint replay HTML/REPRINT reference; parent template snapshot after edits; paper-out → reprint same invoice with exactly one sale/stock movement; statement original snapshot vs fresh print; voided-sale blocking (invoice/challan preview+job 409 SALE_NOT_POSTED, reprint 409 SALE_VOIDED, receipt tagged VOIDED); pending-tender block for invoice/challan + receipt qualification (`originalSnapshotMatches:false` after confirmation) + confirmed invoice reprint `true`; snapshot hash invariant for every doc type incl. receipt print+reprint; API-level XSS with hostile customer name/sale note; scanner exact/ambiguous/>20-cap/unknown+recovery/SKU+lot labels/broken label/history; RBAC/store-scoping/401/403/404/400.
- **Unit renderer** `tests/unit/print-render.test.ts`: 6 tests — hostile text escaped in every printed position for all five document types (no raw script/img/event attrs, no external resources), render is side-effect free (receipt snapshot not mutated), reprint banner/reference + copy sheets.
- **Unit** `tests/unit/print-templates.test.ts` (5), `tests/unit/permissions.test.ts` (13: print.use roles, print.manage owner-only, document gates), `tests/unit/migrations.test.ts` (14 incl. v18→v19 guards), `tests/integration/migrations.test.ts` (8 incl. v18→v19), `tests/integration/backup.test.ts` (3; schema version 19), `tests/integration/reports.test.ts` RPT-03.
- **Full suite at the final v22 head (merged main 043be26):** `npx tsc --noEmit` exit 0; `npx vitest run` and `npm run build` results are recorded in the PR body / final report; targeted SYS-12 + migrations + backup + reports + STK-01 files pass together; `tests/e2e/ui-print-scan.spec.ts`: 2 passed. **Windows CI** runs on the PR.
- **E2E** `tests/e2e/ui-print-scan.spec.ts`: 2 tests (1366×768 full journey; 1024×768 keyboard-only + no horizontal overflow) — template creation, live preview, print/confirm, reprint reason, paper-out/failed, reprint after fix, same invoice only, history filter + open-to-reprint, challan/order/statement, scanner barcode/unknown/manual search/SKU label, cashier read-only.
- **Screenshots**: `docs/agent-ops/screens/pr-142/` (20 captures at 1366×768 and 1024×768; see manifest). Capture script starts its own seeded server on a temp `.data-sys12-capture` dir and uses synthetic demo data only.
- **Real window/browser:** Playwright Chromium at 1366×768 and 1024×768 (not the 4 GB Windows PC, not Edge/Chrome on the pilot machine).

## Honest gaps / not verified

- **No real printer/driver/paper evidence.** No USB 58/80 mm thermal printer, A4 printer or the owner’s 10×12 / 10×6 stockist printer was available. The exact 10×12 = 254×305 mm and 10×6 = 254×152 mm page sizes, margins and column widths are the configured assumptions — they must be validated against a trial print on the owner’s printer and paper, and adjusted with the owner. `window.print()` uses the browser dialog; no Windows spooler job status is read. Real print/reprint timing, paper-out/reconnect and 4 GB Windows performance are **not measured**.
- **Scanner hardware not verified.** Playwright keyboard typing stands in for the keyboard-wedge scanner; no physical scanner, suffix configuration (Enter vs Tab), keyboard layout or fast 50 ms keystroke behaviour on the pilot PC was tested. The page accepts Enter/Tab and has a focused input; physical scanning remains open.
- **STK-01 is merged (v21); STK-02 is not.** Paid/free, wholesale price basis and trade-scheme snapshots are read from the STK-01 sale lines (`paid_qty_units`/`free_qty_units`, `price_basis`, rule/scheme codes/names, `scheme_gst_policy`, `override_reason`) — see the dedicated SYS-12 × STK-01 test: invoice/challan print paid Qty + Free (1+1 pack), receipt prints `+ 1 free` + `Basis Wholesale rate` + `Scheme PRINT1+1` + zero-value free-supply note, reprint keeps the snapshot; retail keeps `Free —`. Independent B2B sale orders/challans (**STK-02**) do not exist yet → the `challan` template is an invoice-derived delivery copy (clearly labelled not a tax invoice, no amounts, no extra stock posting), and the `order` template prints the existing customer/staff order (no rates); wire the STK-02 snapshots into `loadOrderDocument`/the challan adapter when they land — renderer, templates, attempts and UI stay unchanged.
- **Statutory/accountant validation.** This is a POC print layout, not a GST return or statutory invoice format sign-off. Item names, HSN, batch/expiry, PTR/rate, discount, tax and totals are printed from the stored sale snapshot; fields like e-invoice IRN, bank details, vehicle/transport, e-way bill, round-off display policy or state-specific declarations were not specified/approved by the accountant and are not added. Signature/terms text is generic.
- **`challan`/`order`/`statement` labels.** “Sale order” and “delivery challan” derive from existing models; they are not a legal challan register or B2B order book; STK-02 will define the final document numbering/immutability semantics.
- **Pending-tender / void behaviour (documented, tested):** invoice/challan printing is blocked while a digital tender is pending (`409 PENDING_TENDER`) and reprinting a pre-void invoice/receipt is blocked (`409 SALE_VOIDED`); a receipt printed while a tender is pending keeps the pending snapshot and its reprint reports `originalSnapshotMatches:false` once the tender is confirmed. `originalSnapshotMatches` is informational, never a validation gate for the stored original. `print_attempts` DB triggers protect identity/final rows; the service additionally enforces legal status transitions (direct SQL status skips are not a supported API).
- **Copy semantics.** Copies are printed as separate pages within one browser print job; setting the *driver* copy count as well would multiply copies — the UI says the template copies are included and the operator should leave the dialog copies at 1.
- **No instrumented print-dialog outcome.** `attempted`/`confirmed`/`failed` rely on the browser call returning and on staff action; a user who never confirms leaves `attempted` (shown honestly in history).
- **A4/PDF** is a browser “Save as PDF” path; no server-side PDF file is generated. No server-side print queue/spooler integration.
- **Receipt layout** is unchanged from POS-07; only paper/copies/margins are template-controlled (no configurable receipt columns). Legacy `/invoices` reprint still logs to `print_events` only (not `print_attempts`); the new page is the unified attempt history.
- **Performance:** no 4 GB Windows measurements; no load test for very long invoices (10×6 may spill to a second sheet; the preview shows the real page boxes and the operator should use 10×12/A4 for long bills).
- **Accessibility:** buttons/inputs are native controls with labels, keyboard reachable; no formal WCAG audit.
- **Migration slot:** final **v22** after MD-05 v19, SYS-07 v20 and STK-01 v21 (merged main `043be26`); v1–v21 untouched. Migration/backup tests are updated (schema version 22).

## Related

- Issue **#82** (SYS-12) — remains **In Progress**; #43/#44 (Android) unaffected.
- Prerequisite **SYS-09** (#79 Windows installer) — unchanged.
- Stockist pilot overlay: `docs/agent-ops/STOCKIST-PILOT.md`; “Counter and print parity” wave. STK-01 (#137) wholesale pricing/paid-free; STK-02 (#138) B2B orders/challans/partial invoicing — print adapters coordinate with their snapshots as they land.
