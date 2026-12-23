# FIN-06 — balanced accounting journals, trial balance and accountant export

**Requirement:** FIN-06 (#65) — income/expense categories, journals, trial balance and accountant integration/export.
**Task:** task-91. **Branch:** `feat/fin06-journals` (merged main `17fcfcf`: #122 v9 + #121 v10; migration **v11**; final code head = PR capture head, see PR body). **Issues:** Refs #65; dependencies FIN-02 (#61), FIN-04 (#63), FIN-05 (#64).
**Status:** PR open, not merged. **Limitations / follow-ups** are listed at the end; FIN-06/#65 must not be marked Done on this PR alone without reviewer/conductor acceptance.

## What this adds

1. A **fixed POC chart of accounts** and configurable **expense-category mapping**.
2. **Append-only double-entry journal entries** generated idempotently from committed operational documents, reversals and dated adjustments.
3. **Trial balance** + **reconciliation** to the existing source stock, party, tax and profit reports.
4. **Accounting periods** with close/reopen controls and a late-journal gate.
5. **Accountant export**: journal-register CSV, trial-balance CSV, multi-sheet XLSX workbook and a JSON bundle, blocked while the books are incomplete/unmapped.
6. **Accounting tab** in Reports & exports (owner/accountant): trial balance, reconciliation, journal register, expense mapping, posting, periods and exports.
7. **Migration v11** (`accounting_journals_and_trial_balance`) after syncing main with #122 (v9) and #121 (v10). The branch was originally cut at main `9a838b4` (through v8 FIN-01) and carried a branch-local v9 placeholder until the wave merges assigned **v11**; the migration/backup tests assert the contiguous 1..N list (backup `schemaVersion = MIGRATIONS.length`). The migration is additive-only: new `journal_entries`, `journal_lines`, `expense_category_mappings`, `accounting_periods` + append-only journal triggers, plus nullable **accounting business-date columns** on existing operational tables (`sale_voids.business_date`, `shifts.business_date`/`closed_business_date`, `expenses.business_date`, `shift_corrections.business_date`, `stock_counts.approved_business_date`, `supplier_return_events.business_date`, `cash_movements.business_date`) with deterministic backfill from the linked document date or UTC created/closed/approved timestamp. No existing table/column/trigger is rewritten. The only seed touch is the synthetic open shift: its `business_date` is the **declared store business date `2026-12-22`**, not the UTC seeding clock (B5) — so seeding after UTC midnight never puts the shift opening in the wrong period.

## Chart of accounts (approved POC policy; `ACCOUNTS` in `services/accounting.ts`)

| Code | Account | Type |
| --- | --- | --- |
| 1000 | Cash in Drawer | asset |
| 1010 | Bank & Digital Clearing | asset |
| 1060 | Digital Payment Shortfall | asset |
| 1100 | Accounts Receivable | asset |
| 1200 | Inventory | asset |
| 1300 / 1310 / 1320 | Input CGST / SGST / IGST Credit | asset |
| 2000 | Accounts Payable | liability |
| 2100 / 2110 / 2120 | Output CGST / SGST / IGST Payable | liability |
| 3000 | Opening Balance Equity | equity |
| 4000 | Sales Revenue | income |
| 4010 | Sales Returns & Allowances | income (contra) |
| 4020 | Purchase Returns & Allowances | income (contra) |
| 4900 | Other Operating Income | income |
| 5000 | Cost of Goods Sold | expense |
| 5100–5195 | Operating expense categories (Cleaning 5100, Transport 5110, Utilities 5120, Rent 5130, Salaries 5140, Stationery 5150, Repairs 5160, Marketing 5170, Refreshments 5180, Miscellaneous 5190, Professional & Legal 5195) | expense |
| 5200 | Inventory Adjustments | expense |
| 5250 | Purchase Differences & Shortages | expense |
| 5900 | Rounding & Inventory Differences | expense |
| 5910 | Cash Over / Short | expense |
| 5920 | Other Operating Expenses | expense |

- **Expense categories** are free text on `expenses`. Mapping resolution: per-store override in `expense_category_mappings` first, then `DEFAULT_EXPENSE_MAPPINGS` (cleaning, transport/delivery/freight, utilities, rent, salaries, stationery, repairs, marketing, refreshments, miscellaneous, professional/legal/audit fees, etc.).
- Mapping API: `PUT /api/accounting/mappings {category, accountCode}` (account must be an operating expense account 5100–5195; invalid → `400 INVALID_EXPENSE_ACCOUNT`), `DELETE /api/accounting/mappings/:category` resets an override to the default, `GET /api/accounting/accounts` lists chart + effective mappings. Mapping changes affect **unposted** expenses only; posted journals are append-only and never reclassified. Audited: `accounting.mapping.updated` / `accounting.mapping.reset`.
- **Missing mapping never produces an incomplete/suspense journal.** An unmapped category is reported in `posting.unmappedExpenses`; its expense is not posted; the trial balance and reconciliation show the resulting gap; `POST /accounting/post` still posts everything else and returns `unmappedExpenses`; export → `409 ACCOUNTING_EXPORT_BLOCKED`; period close → `409 PERIOD_NOT_READY`. After mapping + posting, the books reconcile and export unlocks. **B4:** the unmapped gate counts only **not-yet-journaled** expenses (`!existingByKey.has('expense|id')`). Removing/resetting a category mapping *after* its expenses were journaled does **not** re-flag them and does not block export/close/posting (posted journals are append-only and never reclassified); a new expense in that now-unmapped category is flagged and blocks again. Audit: mapping reset is recorded; the unmapped list is a view, not an audit event.

## Accounting-date contract (B1/B3)

One shared resolver (`services/accounting-dates.ts`) supplies **one accounting date per source** to BOTH the journal builders and the cash reconciliation, so the GL and the shop's cash bucket never drift by a UTC-vs-IST day:

| Source | Accounting date (GL entry date and cash movement date) |
| --- | --- |
| Sale, customer receipt / supplier payment | `sales.business_date`, `payments.business_date` (already persisted) |
| Sale void | `max(sales.business_date, sale_voids.business_date)`; `sale_voids.business_date` is written as the store business date at void time; legacy/NULL rows fall back to `max(sale date, UTC created_at date)`. Never before the original sale. |
| Sales return | `max(sales.business_date, sale_returns.business_date)` for the journal and a cash refund's `cash_movements.business_date`; a backdated return is clamped to the original sale date. The return's own `business_date` column is unchanged (FIN-04 register date). |
| Shift opening / closed-shift variance | `shifts.business_date` (written at open; fallback UTC `opened_at`) / `shifts.closed_business_date` (written at close; fallback opening date, then UTC `closed_at`) |
| Expense | `expenses.business_date` (written from `businessDate(ctx)` at create; fallback UTC `created_at`) |
| Approved stock count | `stock_counts.approved_business_date` (written at approval; fallback UTC `approved_at`) |
| Supplier credit-note event | `supplier_return_events.business_date` (written at event; fallback UTC `created_at`; legacy credit notes prefer the linked ledger `doc_date`) |
| Failed digital tender | `max(sales.business_date, UTC date of the failed tender event)`; the 1060 source uses the same clamp, so a failure at 00:30 IST cannot be dated before its sale |
| FIN-01 post-close correction | `shift_corrections.business_date` (written at correction; ledger corrections also use it as the ledger `doc_date`); fallback linked ledger `doc_date`, then UTC `created_at` |
| Payment cash movements, cash purchases, opening cash movement | payment `business_date` / store business date at cash purchase; `cash_movements.business_date` written for every new row |

- Migration backfill: existing rows get deterministic dates (`substr(created_at, 1, 10)` or linked document/payment/ledger date); services write the real business date from then on. Legacy/fixture rows with NULL still resolve through the same linked-document fallbacks.
- **Dependency-first insert:** journal drafts are sorted by `(entry_date, dependency_depth, source_order, source_id)` where sale returns/voids have depth 1 and sales depth 0, so a linked reversal is always inserted after the sale entry it references (`reverses_entry_id` FK) even on the same accounting date. A sale void is linked to the original sale entry and may sit in the next period (e.g. sale 31 Dec, void 1 Jan) — the original entry stays, the reversal is dated in January.
- The cash reconciliation uses the same persisted dates/resolver (shift openings/variance, cash movements) — no UTC `substr(created_at)` cut-offs remain. The 1060 digital-shortfall source applies the same sale-date clamp to failed UPI/card tenders.
- Tests: unit `tests/unit/accounting-dates.test.ts`; integration `B1/B3` (sale+void at 00:30 IST where UTC is the previous day, backdated return before a sale, sale 31 Dec → void 1 Jan, cash/GL boundary checks) and `B3` (expense, stock count, shift variance, cash/ledger correction and supplier credit note all recorded at 00:30 IST stay on 23 Dec; 22 Dec cut-off excludes them and reconciles).

## Journals: table shape, idempotency, immutability

- `journal_entries`: id, store, `entry_no` (`JV-000001…` per store), `entry_date`, `period` (`YYYY-MM`), `source_type`, `source_id`, `source_ref`, `description`, `reverses_entry_id` (link for sale-void reversals and sale-return credit notes), `debit_total_paise`, `credit_total_paise`, created_by/at. Constraints: `debit_total = credit_total > 0`; `UNIQUE(store_id, source_type, source_id)`; `UNIQUE(store_id, entry_no)`.
- `journal_lines`: entry, line_no, account code/name/type snapshot, `debit_paise` or `credit_paise` (exactly one > 0), optional party snapshot, description.
- **Append-only:** UPDATE/DELETE triggers reject edits on both tables; a CHECK rejects unbalanced/zero entries. Corrections/reversals are new linked entries — history is never deleted. Sale void → new `sale_void` entry with `reverses_entry_id` = original sale entry; original sale entry remains. Sale return → `sale_return` entry linked to the original sale entry.
- **Idempotent posting:** `POST /api/accounting/post {asOf?}` (permission `accounting.manage`) runs in one `BEGIN IMMEDIATE` transaction, computes missing drafts and inserts only `(source_type, source_id)` not already journaled. Retrying posts 0 new entries; a direct duplicate insert is rejected by the UNIQUE key. Entry numbers are stable. `withIdempotentOperation` is not needed because the unique source key + empty-diff retry is the idempotency contract. Audit `accounting.journals.posted` records the batch (asOf, count, by source type, entry numbers) only when something was posted.
- **`asOf`** (default store business date; cannot be after it) bounds the sources/entries; entries are generated in deterministic order (entry date, then source dependency order, so a sale precedes its void/return link).

## Source → journal mapping

Entry date = the **shared accounting date** above (persisted store business dates with reversal clamping; legacy fallback UTC timestamp). Purchases still use `purchases.invoice_date` and opening balances use the opening ledger `doc_date`. `period = entry_date.slice(0,7)`.

| Source | Debit | Credit | Notes |
| --- | --- | --- | --- |
| Shift opening (`shifts.opening_cash_paise`) | 1000 Cash | 3000 Opening Balance Equity | Includes seeded shifts that have no opening cash-movement row. |
| Opening inventory (stock movements `type='opening'`, grouped by source/import batch) | 1200 Inventory (lot valuation delta) | 3000 | Seed opening lots and ON-02 `import_opening` batches. |
| Opening party balances (`ledger_entries` entry/doc type `opening`) | AR 1100 (customer +) / AP 2000 (supplier −) / 3000 for advances | 3000 / AP 2000 (supplier +) / AR 1100 (customer −) | Signed ledger opening; customer + = receivable, supplier + = payable. |
| Posted purchase | 1200 Inventory (landed-cost delta) + Input CGST/SGST/IGST split + 5250 difference | 2000 Accounts Payable (total) | Tax split matches FIN-04 (supplier state vs store state). Difference = rejected/short goods + shipping/round-off differences → 5250; never silently absorbed by AP. |
| Sale (posted **and** voided; original entry) | Cash 1000 / Bank & Digital Clearing 1010 / AR 1100 by tender mode + 5000 COGS | 4000 Sales Revenue (taxable) + Output CGST/SGST/IGST + 1200 Inventory (valuation delta) + 5900 plug | Cash=confirmed cash; credit=AR; upi/card (any status)=1010. COGS = persisted `sales.cogs_paise`. Round-off/paise rounding → 5900. |
| Failed digital tender (`tender_events` action='failed' on still-posted sales) | 1060 Digital Payment Shortfall | 1010 Bank & Digital Clearing | Reclassifies a pending/cleared digital tender that failed; confirmation needs no entry (same 1010). |
| Sales return / credit note | 4010 Sales Returns + Output CGST/SGST/IGST (reversed) + 1200 Inventory (valuation delta) + 5900 plug | 5000 COGS (reversed) + 1000 Cash if `refund_mode='cash'` else 1100 AR (`refund_total_paise`) | Linked to the original sale entry; customer credit note matches the AR ledger entry. |
| Sale void | 4000 Revenue + Output tax + 1200 Inventory (void valuation delta) + tender_failed reversals (1010) | 5000 COGS + the original sale's tender debits (Cash/Bank/AR mirrored) + 1060 (reverse failure reclass) + 5900 plug | Linked reversal (`reverses_entry_id`); original sale entry remains. |
| Supplier credit note (`supplier_return_events` type `credit_note` > 0) | 2000 AP | 4020 Purchase Returns & Allowances | Supplier-return state moves do not change the inventory report lot valuation, so Inventory keeps reconciling; adjustment-mode payments are allocation links and not journaled separately. |
| Customer receipt / supplier payment (confirmed, non-adjustment) | customer: 1000 cash or 1010 digital → AR; supplier: 2000 AP | customer: 1100 AR; supplier: 1000 cash or 1010 digital | Modes: cash → 1000; upi/card/bank → 1010. |
| Expense (mapped category) | mapped 5100–5195 account | 1000 Cash | Unmapped categories are skipped + flagged (see above). |
| Approved stock count (`stock_counts.status='approved'` + `count_adjustment` movements) | 1200 Inventory if gain else 5200 Inventory Adjustments | 5200 if shortage else 1200 | Value measured from the same lot valuation delta as the inventory report (e.g. 3 base × ₹6 = ₹18). |
| Closed-shift variance (`variance_paise <> 0`) | 5910 Cash Over/Short if short else 1000 Cash | 1000 Cash if short else 5910 | Adjusts Cash from expected to counted; closed-shift snapshot is never edited. |
| FIN-01 post-close correction `kind='cash'` | 1000 Cash if +; 5900 if − | 4900 Other Operating Income if +; 1000 Cash if − | Cash movement already posts to the current open effect shift. |
| FIN-01 ledger correction | customer +: 1100; customer −: 4900; supplier +: 5900; supplier −: 2000 | customer +: 4900; customer −: 1100; supplier +: 2000; supplier −: 4900 | Dated by the linked ledger entry `doc_date`. |

**Reversals / adjustments:** sale returns and sale voids are distinct linked entries, not edits; stock-count approvals and shifts variances are dated adjustments; opening balances use equity. **No closed-shift snapshot, source document amount, ledger row, stock row, tax row or expense row is rewritten by accounting.** Journals only read them.

## Trial balance & reconciliation

- `GET /api/accounting/trial-balance?asOf=&period=&format=json|csv` and `GET /api/accounting/overview?asOf=&period=`.
- Trial balance: cumulative as of `entry_date <= asOf`; `period=YYYY-MM` sets asOf to month end. Rows: account code/name/type, debit, credit, balance = debit − credit (+ debit balance, − credit balance); totals; `balanced`; `integrity` (every entry's header = line sums, debit_total = credit_total). The trial balance is derived from `journal_lines` (no stored aggregates).
- Reconciliation reuses the existing report functions directly (same definitions): inventory report, tax register, profit report, customer/supplier ledger balances — plus cash from shifts/cash movements and 1060 from failed tenders. Checks (`reconciliation.checks`, each `glPaise`, `sourcePaise`, `differencePaise`, `reconciles`, `basis`):
  - **Cash 1000** vs shift openings + non-opening cash movements + closed-shift variances, each bucketed by the **same accounting date as GL** (persisted business dates; a void/return is clamped to the original sale date). No UTC-vs-IST cut-off drift; see the accounting-date table above.
  - **AR 1100** vs customer ledger balance; **AP 2000** vs supplier ledger balance (doc_date ≤ asOf).
  - **Inventory 1200** vs FIN-05 inventory report `costValuePaise` at asOf (all lot states). Inventory movements are valued by `round(cost*qty_after) − round(cost*qty_before)` in posting order per lot, so Inventory GL telescopes exactly to the report at every cut-off.
  - **Input CGST/SGST/IGST (1300–1320)** vs FIN-04 purchase-register rows; **Output CGST/SGST/IGST (2100–2120)** vs sales-register tax − sales-credit-note tax.
  - **Revenue (4000 − 4010)** and **COGS (5000)** vs FIN-05 profit report `revenueExTaxPaise` / `cogsPaise` (posted sales − returns; voided excluded).
  - **Digital Payment Shortfall 1060** vs failed UPI/card tenders on posted sales.
- **Rounding:** sale/purchase round-off and paise-level COGS/inventory rounding go to 5900; purchase rejected/short/shipping differences to 5250. Revenue and COGS lines reconcile to FIN-05; total profit is **not** expected to equal FIN-05 gross profit because 4900/5200/5250/5900/5910/5920 are ledger-only P&L adjustments not present in that report.
- **As-of caveats (documented in `reconciliation.basis`):** FIN-04/FIN-05 apply *current* document status filtered by date (a later void changes earlier-period figures), so historical as-of reconciliation is exact at the current business date/latest state and may differ for earlier cut-offs — e.g. a sale dated 31 Dec and voided 1 Jan: at 31 Dec cash reconciles (both the cash sale and its GL entry are dated 31 Dec) while revenue/tax differ because the source reports exclude the now-voided sale. A backdated return is clamped to the sale date for the journal/refund while its FIN-04 register row stays on the return's business date; a purchase journal/ledger/tax uses the invoice date while its stock movement uses the posting business date; purchase tax split uses the current supplier state (same as FIN-04). Gross profit is not recomputed here.
- `reconciliation.reconciles` is true only when all checks agree; before posting/mapping it deliberately shows differences (unposted sources → GL missing; unmapped expense → Cash/expense gap).

## Accounting periods

- `accounting_periods` (store, period, status open|closed, closed_by/at, reopened_by/at, updated_at). `GET /api/accounting/periods` lists months with journal activity/pending sources/closed state + current business month and returns `closedThrough`; `GET /api/accounting/overview` includes them plus `closedThrough`, `periodLocked` and per-period `locked`/`lockedByLaterClosedPeriod`.
- `POST /api/accounting/periods/:period/close` (`accounting.manage`; owner/accountant): valid `YYYY-MM`, not after the current business month (`400 FUTURE_PERIOD`); requires every source ≤ period end to be journaled and mapped (`409 PERIOD_NOT_READY` with unposted/unmapped details), a balanced trial balance and reconciled control accounts. Idempotent if already closed (`alreadyClosed:true`). Audit `accounting.period.closed`. Closing an older month while a later closed period exists is allowed once all its sources are journaled.
- **Closed-period frontier (B2) = max(closed period).** A closed period blocks new journals in itself **and every earlier month**, including months with no `accounting_periods` row: `POST /api/accounting/post` returns `409 PERIOD_CLOSED` with `details.{frontier, closedThrough, periods, blockedSources, guidance}` and writes **nothing** (no partial posts). Unposted unmapped expenses ≤ frontier are included in the block. Trial balance and existing exports remain unchanged; a pending late source makes export/close return `ACCOUNTING_EXPORT_BLOCKED` / `PERIOD_NOT_READY` rather than exporting incompletely. Existing entries remain readable/exportable.
- `POST /api/accounting/periods/:period/reopen` requires **`store.manage` (owner only)**; accountant/cashier get 403. **Reopen is allowed only if no later closed period exists**: otherwise `409 REOPEN_LATER_CLOSED_FIRST` with `{period, laterClosedPeriods, latestClosedPeriod}` — reopen the latest closed period first, then earlier months. Audited `accounting.period.reopened`; idempotent if already open. After reopening, late sources can be journaled and the period re-closed. There is no silent auto-reopen.
- Period is `entry_date`'s calendar month; no soft-close; no multi-currency/fiscal-year closedown beyond month lock. Overview `periodStatus` is the explicit row status while `periodLocked` is true when the as-of period is at or before `closedThrough`; UI shows **Locked** for implicitly locked months and only offers Reopen for the latest closed period.

## Accountant export

`GET /api/accounting/export?format=csv|xlsx|json&asOf=|period=&report=journals|trial-balance` (read `report.financial` + `report.export`; owner/accountant):
- **CSV journals** (default `report=journals`): one row per journal line: `entryNo,entryDate,period,sourceType,sourceRef,entryDescription,lineNo,accountCode,accountName,accountType,debitPaise,creditPaise,partyType,partyName,lineDescription,reversesEntryNo`. Text cells starting with `=` `+` `-` `@` (optionally after whitespace) or tab/CR are prefixed with `'`; numeric cells stay numeric (negative/zero remain numeric). `X-Accounting-Row-Count` header. Filename `accountant-journal-register-to-<date>.csv` (or `...-<period>.csv`).
- **CSV trial balance** (`report=trial-balance`): `accountCode,accountName,accountType,debitPaise,creditPaise,balancePaise,balanceSide` + `TOTAL` row; filename `accountant-trial-balance-<scope>.csv`.
- **XLSX workbook** (default format): sheets **About** (scope, policy, limitations), **Journal** (headers + reversesEntryNo), **JournalLines**, **TrialBalance** (+ TOTAL), **ChartOfAccounts**, **Mappings**, **Reconciliation**, **Periods**. Formula-like text cells are apostrophe-prefixed as in CSV. Filename `accountant-export-<scope>.xlsx`.
- **JSON bundle**: `{generatedAt, scope, store, chartOfAccounts, mappings, journals, trialBalance, reconciliation, periods, exportCsvColumns, definitions}`.
- **Export gate:** `409 ACCOUNTING_EXPORT_BLOCKED` with `details.{asOf, period, unpostedSources, unmappedExpenses, guidance}` while any source in scope (≤ asOf) is unposted or any expense category is unmapped. A partial/incomplete journal is never exported silently.
- Every CSV/XLSX/JSON/trial-balance export writes `accounting.exported` (inside `withImmediate`, append-only audit) with format/report/scope/counts. Read views write no audit. Filenames/scope labels: `to-<asOf>` for cumulative, `<YYYY-MM>` for a period.

## RBAC & audit

- `report.financial` (owner, accountant): read overview/journals/trial balance/accounts/periods; `report.export` additionally for exports; `accounting.manage` (owner, accountant): post journals, set/reset mappings, close periods. `store.manage` (owner only): reopen period. Cashier, pharmacist, stock clerk: 403 for all accounting endpoints (tab hidden — `report.financial` not granted). The UI derives buttons from these permissions, but the server enforces.
- Audit actions (appended to the audit report action list): `accounting.journals.posted`, `accounting.mapping.updated`, `accounting.mapping.reset`, `accounting.period.closed`, `accounting.period.reopened`, `accounting.exported`. Existing FIN-01/FIN-03 audit trails untouched.

## UI (`ReportsPage` → “Accounting & journals”, FIN-06 tab)

Owner/accountant see a new **Accounting & journals** tab (single as-of date; default business day) with:
- Status pills: trial balance balanced/unbalanced, controls reconcile / differences, period open/closed, export actions (XLSX workbook, journal CSV, trial balance CSV) — locked with an explanation while unposted/unmapped; forbidden note without `report.export`.
- Posting warnings with a **Post missing journals** action (`accounting.manage`), unmapped-category warning and inline mapping controls (select account + **Map category**), plus an add-mapping form and collapsible effective mapping list.
- Summary cards (journal entries, total debits, total credits, controls).
- **Trial balance** table (code/account/type/debit/credit/balance + TOTAL; integrity note), **Reconciliation** table (GL/source/difference/result/basis per control), **Journals** register (newest entries, expandable balanced lines with account/party/debit/credit and linked reversal indicator), **Accounting periods** table (status, entries, debit/credit, unposted/unmapped, close/reopen buttons with RBAC), policies/limitations details.
- Owner-only **Reopen period** control; accountant can close/post/map but cannot reopen.
- All amounts in ₹ (integer paise in data); 1024×768 checked; no horizontal page overflow; `data-testid`s for Playwright.

## Tests & evidence

- `tests/integration/accounting.test.ts` — **10 tests** (5 core + B1/B3 sk, B3 non-sale, B4 reset, B2 frontier, B3 opposite skew). (1) Opening stock/cash + credit purchase + cash & credit sales + expense + customer cash receipt + supplier bank payment → 8 entries (2 opening + 6), all balanced, ledger/tax/inventory/cash/AR/AP/revenue/COGS reconcile exactly; idempotent retry posts 0; role boundary 403s. (2) Cash sale with round-off + partial cash return; credit sale + full credit return; voided cash sale (linked reversal, original kept); pending UPI tender failed → 1060/1010 reclassification; 10 entries; all checks reconcile; links/`reversesEntryId`; revenue+COGS match FIN-05; history rows retained; append-only/CHECK triggers. (3) Supplier credit note (API claim flow), approved stock-count shortage (3 base, ₹18), closed-shift variance (−₹10), FIN-01 cash −₹5 + customer +₹250/−₹50 + supplier +₹20 ledger corrections; 10 entries; all controls reconcile; individual line assertions; closed shift snapshot unchanged/immutable. (4) Unmapped "Window cleaning" expense: posted only mapped expense; unmapped flagged; export blocked 409; period close 409 PERIOD_NOT_READY; mapping RBAC/validation; map 5100 + post → reconcile; formula-like payment reference neutralised in CSV/XLSX; CSV/TB CSV/XLSX (sheet set)/JSON exports; filter endpoints; cashier/pharmacist/stock 403; audit actions; audit report action filter. (5) Period close idempotency, late expense blocked with PERIOD_CLOSED (no partial writes), export blocked; reopen RBAC (accountant/cashier 403, owner 200, idempotent); post/reconcile/reclose/export closed period; invalid/future period 400; period audit counts; UNIQUE source-key backstop; trial-balance JSON/CSV endpoint.
- `tests/integration/migrations.test.ts` — contiguity/uniqueness 1..N (**through v11**), fresh apply/reopen no-op + FIN-01/INV-08/SYS-15/FIN-06 tables/triggers, previous-version (v7) → latest upgrade, and a **v10→v11 upgrade** test (v1..v10 applied; v11 only applied on startup; journal tables/triggers/business-date columns added; v9/v10 schema retained; no-op re-run). `tests/unit/migrations.test.ts` — inherited migration-list guard: v5 database → v6..v11 rows, timestamps/schema preserved, v9/v10/v11 tables/triggers/columns. `tests/integration/backup.test.ts` — archive `schemaVersion` = current `MIGRATIONS.length` (11).
- `tests/integration/updates.test.ts` (SYS-15, inherited) — **made schema-version agnostic**: `SCHEMA = MIGRATIONS.length`, `NEXT_SCHEMA = SCHEMA + 1` instead of hard-coded v10/v11; update-package fixtures, expectations, markers and recovery tests derive current/next schema so FIN-06 v11 (and later v12+) does not break SYS-15. `tests/e2e/ui-updates.spec.ts` likewise derives the current schema from `MIGRATIONS.length` (initial health + no-schema-change summary).
- `tests/unit/accounting-dates.test.ts` — shared accounting-date resolver unit tests: void clamp across UTC/IST midnight, later-persisted void, backdated return clamp, shift opening/variance fallbacks, expense/credit-note/stock-count/correction persisted dates, max-date helper.
- `tests/unit/permissions.test.ts` — `accounting.manage` owner/accountant only.
- `tests/e2e/ui-finance.spec.ts` — new FIN-06 Playwright journey: record an unmapped "Window cleaning" expense → Accounting tab flags it/export locked → post missing journals (unmapped skipped, still locked) → map via UI to 5100 → post 1 → balanced trial balance + all reconciliation rows "Reconciles" + journals → download CSV + XLSX (assert sheets/lines) → close/reopen period controls → accountant sees tab, can close but no reopen (owner only) → cashier has no Accounting tab and API 403. Owner report tab count updated 7→8. Existing finance/close/report journeys unchanged and passing.
- **Review-round regression tests (B1–B4 + B5)** appended to `tests/integration/accounting.test.ts` (now **11 tests**): **B1/B3** sale+void at 00:30 IST where UTC is still the previous day; backdated return; sale 31 Dec → void 1 Jan; dependency-first order; cash/GL boundary at 22 Dec; **B3** expense, stock count, shift variance, cash/ledger correction and supplier credit note recorded at 00:30 IST stay on 23 Dec, with 22 Dec cut-off excluding them and reconciling; **B4** mapping reset after posting (unmapped 0, export 200, close allowed, post 0) then a new unmapped expense blocks again; **B2** Dec closed → Nov payment 409 `PERIOD_CLOSED` with `frontier/closedThrough`, no partial writes, TB unchanged and export gated, implicit October lock, reopen Nov `REOPEN_LATER_CLOSED_FIRST`, reopen Dec then Nov, post and reconcile, and a closed-period sale+void reversal blocked by the period rule (not FK ordering); **B3 opposite skew** (UTC already 23 Dec 00:15Z while store business date is still 22 Dec: cash sale, cash refund, cash receipt and void stay on 22 Dec for GL+cash, reconcile, and December close is not falsely blocked); **B5** seed at `now=2026-12-23T00:15Z` — seeded shift `business_date` is the declared store date **2026-12-22** (not UTC 23 Dec), post asOf 12-22 includes `shift_opening:1` + opening inventory, Cash GL = source = ₹2,000, reconciles true, and December close succeeds 200. Migration tests assert the new business-date columns on fresh + upgrade.
- **Final evidence at merged code head** (main `17fcfcf` = #122 v9 + #121 v10; see PR body for the exact final head): `npx tsc --noEmit` exit 0; targeted `npx vitest run tests/integration/accounting.test.ts tests/integration/migrations.test.ts tests/integration/backup.test.ts tests/integration/updates.test.ts tests/unit/accounting-dates.test.ts tests/unit/migrations.test.ts tests/unit/permissions.test.ts` → **7 files / 50 tests passed** (accounting now 11/11 incl. B5); `npm run build` → OK; **full Playwright `npx playwright test` → 74 passed (1.5m)** incl. ui-finance 8/8, ui-updates 2/2 and the new FIN-06 journey; `npm run build:web` OK. Full `npm test` is 44 files / 382 tests; local runs under shared host load showed 1–2 unrelated flakes each run (inventory reservation, expiry ETIMEDOUT, RX/CRM, backup/session 401 — different every run; all pass alone and no FIN-06 test fails at the final head); **CI `verify` is authoritative** and the targeted reruns + full Playwright are clean. Full evidence text is copied into the PR body.

## Screenshots

Captured at the final code head under `docs/agent-ops/screens/pr-125/` (10 screens; `screens.json` + generated `manifest.json`) and approved by the conductor per `SCREEN-APPROVAL.md`:

| id | view |
| --- | --- |
| `accounting-unmapped-owner-1366` | Reports → Accounting & journals (tab bar visible): unmapped "Window cleaning" expense flagged, no incomplete journal, export locked, mapping controls |
| `accounting-balanced-owner-1366` | after mapping → 5100 + posting: balanced/reconciled status, all export actions unlocked, success feedback |
| `accounting-trial-balance-1366` | trial balance with account codes/types/debits/credits/balances + TOTAL + integrity note |
| `accounting-reconciliation-1366` | all control-account reconciliation rows (cash, AR, AP, inventory, input/output GST, revenue, COGS, digital shortfall) with GL/source/difference/result/basis |
| `accounting-journals-1366` | append-only journal register, expandable balanced lines, linked reversal indicator |
| `accounting-mappings-1366` | expense mapping: store override for Window cleaning → 5100; add-mapping form; effective mappings |
| `accounting-periods-closed-owner-1366` | owner closed 2026-12: Closed, frontier note (`closed through 2026-12`), PERIOD_CLOSED / REOPEN ordering copy, owner Reopen button |
| `accounting-trial-balance-1024` | trial balance at 1024×768, no page-level horizontal overflow (asserted by capture script) |
| `accounting-reconciliation-1024` | reconciliation at 1024×768 |
| `accounting-accountant-1366` | accountant view: full tab/export, close available, no owner-only Reopen |

Conductor per-screen approval is requested at the final head; reviewer/architect signoff follows. See the PR body for the screen table and manifest path.

## Limitations / follow-ups (POC)

- **Fixed chart of accounts** (not user-editable); only expense-category → operating-expense-account mapping is configurable. No account renaming/archiving, journal manual entries, or custom journal types.
- **No statutory/full accounting**: no VAT/TDS, fixed assets/depreciation, bank reconciliation, credit/debit note tax for purchases, multi-currency, fiscal-year close, or filing. Journals are a local accounting record for accountant review; tax-professional validation pending.
- **Supplier returns**: only `credit_note` events (with amount) are journaled (Dr AP / Cr 4020); write-off/replacement/disposition and non-credit events are not ledger events and are not journaled. Supplier credit notes reduce AP (ledger) but not the inventory report lot value (state moves keep total qty) — booked to 4020 to keep Inventory reconciled.
- **Adjustment-mode payments** are allocation links for supplier credit notes and are not journaled separately. Customer adjustment-mode payments are not used by current flows.
- **Tax split for purchases** uses current supplier state (same as FIN-04); master changes after posting can make historical tax reconciliation differ. Purchase tax has no separate purchase-debit-note register (FIN-04 limitation).
- **Historical as-of reconciliation** to FIN-04/FIN-05 depends on current void status (later voids change earlier-period report figures). Reconcile at the current business date / period end after all known voids. Purchase journal date (invoice date) vs stock-movement posting date can differ for backdated invoices.
- **Total profit ≠ FIN-05 gross profit** by design: 4900/5200/5250/5900/5910/5920 are ledger-only adjustments not in FIN-05. Revenue and COGS lines do reconcile.
- **Accounting period close** requires reconciled controls at period end; closing an older period after later voids/master changes may be refused until reviewed. Reopen is owner-only and only for the latest closed period (a later closed period must be reopened first); no soft-close/approval workflow/threshold.
- **Backdated / cross-period behaviour:** a sale void is dated at max(sale date, void business date) and may fall in the next period; a backdated return is clamped to the sale date for the journal and cash refund (its `sale_returns.business_date` and FIN-04 register date stay as recorded); a purchase invoice date can precede its stock-movement business date. These are documented in `reconciliation.basis` and are the intentional limits of the shared accounting-date contract.
- **No period-level opening/closing balance columns** — trial balance is cumulative as-of; period movement is derived from journal entries filtered by period.
- **No hardware/Windows timing evidence**; no separate accounting performance benchmark. Playwright runs on macOS Chromium (1366×768, 1024×768). Not merged; FIN-06/#65 remains open pending review/screens/architecture/merge.
