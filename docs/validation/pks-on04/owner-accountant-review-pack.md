# PKS ON-04 — owner + accountant review pack and acknowledgement checklist

**Actual backup: 2026-12-21 (PKS Stockist v26.03); mapping `pks-stockist-v26.03-v1`; dry run only — nothing posted.**

This is a **sanitised review pack** for the owner and the accountant. All source,
row, cost, MRP, exception, balance and history figures come from the committed
aggregate report only (`docs/validation/pks-on04/actual-backup-2026-12-21/`) — no
raw rows, customer/supplier names, batch values or local paths are in this
repository. Checklist K additionally cites the later kept-trial re-run timing/memory
from `docs/agent-ops/LOOP.md` (~6.6 s / ~457 MB); that observation is outside the
committed aggregate report and is clearly labelled as such. The actual backup, the
local exception drill-down and the local kept trial store stay on the owner's
authorised computer.

**Status:** #145 ON-04 remains **In Progress**. The reconciled dry run is staged in
an isolated local trial store; an approved opening commit is **not** requested by
this pack and remains the ON-03 (#3) owner gate (separate trial store, pre-import
backup, expected-control reconciliation, owner+accountant review, no production
cutover). PKS stays authoritative.

- Sanitised aggregate report: [`docs/validation/pks-on04/actual-backup-2026-12-21/report.md`](actual-backup-2026-12-21/report.md) · `report.json` · `run-manifest.json`
- Method / evidence: [`docs/validation/pks-on04-preflight.md`](../pks-on04-preflight.md)
- Later kept-trial re-run observation cited in checklist K (not part of the committed aggregate report): [`docs/agent-ops/LOOP.md`](../../agent-ops/LOOP.md)
- Operator runbook: [`docs/operations/PKS-ON04-PREFLIGHT.md`](../../operations/PKS-ON04-PREFLIGHT.md)

## 1. Source identity and mapping

| Item | Value |
| --- | --- |
| Source | PKS Stockist v26.03 backup `PK_DATA.ZIP` (read-only; never copied into the repo) |
| Backup date / latest business date | **2026-12-21** / 2026-12-20 |
| Opening balances & staged migration as-of date | 2026-12-21 |
| Source ZIP SHA-256 | `0cfa50fc1cd517fa1b65379c6a5c164fabb208cf1d22aea98644c0fc254afe24` |
| Allowlisted-content fingerprint | `cf96fbdc4c35e9d961bd120ab346ceffb044e5322b820925a102ebac5773a85c` |
| Mapping / preset | `pks-stockist-v26.03-v1` (version 1) |
| Source size / entries / CRC-verified allowlisted tables | 760,606 bytes / 117 entries / 11 |
| Ignored non-allowlisted files / DBFs | 106 / 100 (never parsed as data, never executed) |
| Read-only source / network used | YES / NO (offline) |

The fingerprint covers the allowlisted content, mapping and DBF bytes; repeat runs
on the same source are identified by it. The original backup and extracted folder
were not modified by the dry run.

## 2. Row accounting (exact partitions — zero silent loss)

| Source table(s) | Source rows | Accepted | Zero excluded | Exceptions | Deleted |
| --- | ---: | ---: | ---: | ---: | ---: |
| Items `FAMS0301` | 1,127 | **811** | — | **316** | 0 |
| Lots `FAMS0302` | 2,832 | **576** | **972** (zero balance) | **1,284** | 0 |
| Customers `FAMS0401` | 524 | 498 | — | 26 | 0 |
| Suppliers `FAMS0601` | 139 | 139 | — | 0 | 0 |
| Companies `FAMS0501` | 415 (mapped reference) | 415 | — | 0 | 0 |
| History `FATR0101/0102/0401/0402/0105/0405` | 5,489 | 0 (coverage only — never imported) | — | — | 4 lines |

- **Exception rows: 1,626** with at least one exception (316 items + 1,284 lots + 26 customers); the same 1,626 detail rows are retained **locally only** for drill-down.
- `records = accepted + excluded + exceptions` holds for every table; accepted items = 597 zero-stock + 214 positive-stock.
- Quantity (exact integers, milli-base units): source item sum 83,644,500 = source lot sum 83,644,500; accepted 93,454,000 + zero-excluded 0 + exceptions −9,809,500; item↔lot difference 0; partition difference 0.
- Balance equation `OP_QTY + PURC_QTY − SALE_QTY = BL_QTY`: **0 mismatches** over 2,832 lots.
- Silent loss: items 0, lots 0, quantity 0.

## 3. Accepted opening stock — cost / MRP totals (for accountant review, not yet confirmed)

| Accepted opening stock | Value |
| --- | ---: |
| Lots / base quantity | 576 lots · 93,454,000 milli-base = **93,454 base units** |
| Mapped cost (`net_purc_x_pack_qty_v1`) | **₹9,01,168.27** (90,116,827 paise) |
| MRP value | **₹42,54,444.07** (425,444,407 paise) |
| Mapped cost ÷ MRP | 21.18% |
| Lots needing sub-paise cost rounding | 0 (net adjustment 0) |
| Repeated-batch groups | 273 item+batch groups / 776 lots (receipt layers preserved; never collapsed) |
| Blank batch rows | 205 (explicit `MISSING_BATCH` exception where positive) |

**Cost-basis assumption to confirm:** `NET_PURC` is read as the landed purchase
rate **per purchased pack**; `PACK=1` here, so per base unit; mapped total cost =
`NET_PURC × accepted pack quantity`. This is **not** confirmed against a same-date
PKS stock valuation/report; mapped cost and MRP are shown for review only. Any
different cost basis, discount, freight or tax treatment changes the opening
valuation and must be recorded as a reviewed decision.

## 4. Exception summary (counts only; row detail stays local)

| Exception code | Rows (reason occurrences) |
| --- | ---: |
| `NONPOSITIVE_MRP` | 633 |
| `EXPIRED_AT_BACKUP` | 493 |
| `ITEM_BLOCKED` | 478 |
| `NEGATIVE_BALANCE` | 424 |
| `EXPIRY_MISSING_OR_INVALID` | 159 |
| `MISSING_BATCH` | 75 |
| `DUPLICATE_CUSTOMER_MATCH` | 26 |
| `MISSING_HSN` | 13 |
| `MISSING_UNIT` | 11 |
| `FRACTIONAL_QTY` | 8 |
| `FRACTIONAL_BALANCE` | 6 |
| `UNSUPPORTED_PACK_SIZE` | 6 |
| `LOCKED_FLAG_SET` | 1 |

Rows can carry more than one reason. Exceptions and zero-excluded lots are **not
silently imported**: only accepted canonical rows are staged in the ON-03 preview.
Unresolved interpretations stay blocked and visible in the local exception
drill-down. `UNSUPPORTED_PACK_SIZE` (PACK≠1) means pack semantics need an
owner/pharmacist mapping decision before a later mapping version; v1 accepts
single-unit packs only.

## 5. Opening dues: source balances are all zero — same-date reports required

- Customer opening balances: 524 rows, **nonzero 0**, signed total **₹0.00** (0 paise) — source field `FAMS0401.BL_AMT`.
- Supplier opening balances: 139 rows, **nonzero 0**, signed total **₹0.00** — source field `FAMS0601.BL_AMT`.
- Opening balance rows generated: **0**; historical sales/purchases/receipts/payment outstanding fields are also 0.
- **All `BL_AMT`/`BAL_AMT` fields in this snapshot are zero, so no opening dues can be derived from the backup.** Zero source balances are not evidence that no dues exist.
- **Required from owner/accountant:** a **fresh same-date (2026-12-21) PKS customer outstanding report and supplier outstanding report**, plus a **same-date PKS stock valuation report** (for cost/MRP confirmation). Enter the expected opening stock valuation, customer dues (receivable) and supplier dues (payable) as expected totals in the ON-03 reconcile/preview step and resolve every non-zero difference with a written reason. Missing expected totals keep the `RECONCILIATION_INCOMPLETE` blocker open.

## 6. Decisions and acknowledgements checklist

Tick each item only after the owner **and** the accountant have reviewed the
evidence. Record the outcome locally (review acknowledgement in the ERP migration
screen) and post a sanitised decision comment on #145 (no raw data/names/amounts
from source rows).

- [ ] **A. Source & mapping v1** — confirm the source identified above (backup date 2026-12-21, fingerprint, `pks-stockist-v26.03-v1`) and the accepted scope: 811/1,127 items, 576/2,832 lots (972 zero-balance excluded), 498/524 customers, 139/139 suppliers.
- [ ] **B. Exception review** — review the 1,626 exception rows in the local drill-down and decide which are accepted exclusions vs must be corrected in PKS and re-exported; note the key codes (`NONPOSITIVE_MRP` 633, `EXPIRED_AT_BACKUP` 493, `ITEM_BLOCKED` 478, `NEGATIVE_BALANCE` 424, `EXPIRY_MISSING_OR_INVALID` 159, `MISSING_BATCH` 75, `DUPLICATE_CUSTOMER_MATCH` 26, `MISSING_HSN` 13, `MISSING_UNIT` 11, `FRACTIONAL_QTY` 8, `FRACTIONAL_BALANCE` 6, `UNSUPPORTED_PACK_SIZE` 6, `LOCKED_FLAG_SET` 1).
- [ ] **C. Same-date outstanding reports (customer + supplier)** — obtain fresh 2026-12-21 PKS outstanding reports because source `BL_AMT` is all zero; agree opening customer dues and supplier dues and their as-of date; record expected totals and resolve differences.
- [ ] **D. Same-date stock valuation & cost basis** — confirm `NET_PURC` interpretation (landed purchase rate per purchased pack; PACK=1 ⇒ per base unit) against a same-date PKS stock valuation; agree mapped cost **₹9,01,168.27** and MRP **₹42,54,444.07** (or record the corrected basis/valuation and reason).
- [ ] **E. GST / invoice profile / PTR & trade-scheme policy** — confirm GST rate mapping (`GST_PER` → rate ×100 bp) and tax-inclusive default against source invoices; confirm stockist invoice profile/fields, seller snapshot and invoice series; confirm PTR / approved wholesale / party price-basis rules and trade-scheme GST policy (only the synthetic `zero_value_free_supply` option is supported; no tax/compliance determination).
- [ ] **F. Classification / pharmacist review** — acknowledge that the PKS backup has **no drug-schedule/Rx field**; accepted products are staged `schedule=unverified`, `prescriptionRequired=true`, `classificationVerified=false` (never silently OTC). A pharmacist must classify/verify in the catalogue (MD-05) before dispensing.
- [ ] **G. Historical data** — acknowledge historical transactions are coverage-only and **never imported as postings** (sales 734 headers/2,303 lines with 180 headers without lines; purchases 61/2,316 with 1 header without lines and 112 lines without headers; customer receipts 63; supplier payments 8). Keep historical records in the original system/archive; do not replay into opening balances.
- [ ] **H. Pre-import backup** — before any approved ON-03 trial opening commit, create and verify an encrypted pre-migration backup; keep the original PKS backup untouched (read-only) and preserve both locally.
- [ ] **I. Written acknowledgements (owner + accountant — both roles required)** — owner and accountant record their review acknowledgement (local review form) and post a sanitised decision comment on #145 stating: mapping/scope accepted, exception decisions, expected controls/dues/valuation figures confirmed (aggregate only), and any conditions.
- [ ] **J. ON-03 approved trial opening commit gate** — approve only in a **separate trial store**, after ON-03 owner approval + verified pre-migration backup + expected controls matched/resolved + accountant-confirmed dues/cost/valuation; no production cutover; PKS remains authoritative until owner-approved cutover. None of this is performed by the dry run.
- [ ] **K. 4 GB Windows target** — acknowledge target-PC acceptance is still pending. The committed actual-backup `run-manifest.json` records dry-run staging **8,797 ms** and server peak RSS **599.5 MB** (Node server process; browser/UI is not part of that API dry-run evidence). The later kept-trial re-run recorded in `docs/agent-ops/LOOP.md` is ~6.6 s / ~457 MB. Neither is 4 GB Windows/HDD target evidence; Windows target install/review/restore/timing remains open.

## 7. Blockers before an approved opening import (current)

| Blocker (from report) | What closes it |
| --- | --- |
| `OWNER_AND_ACCOUNTANT_REVIEW_REQUIRED` | Checklist A–G reviewed; owner + accountant acknowledgements recorded (I). |
| `SOURCE_REPORT_BALANCE_RECONCILIATION_REQUIRED` | Same-date PKS customer/supplier outstanding reports + expected totals reconciled (C). |
| `COST_BASIS_ACCOUNTANT_CONFIRMATION_REQUIRED` | Same-date stock valuation report + cost basis confirmation (D). |
| `PHARMACIST_CLASSIFICATION_REVIEW_REQUIRED` | Pharmacist classification/verification of accepted products, or documented staged-unverified trial scope (F). |
| `HISTORICAL_TRANSACTIONS_NOT_IMPORTED` | Acknowledged coverage-only; historical records kept in PKS/archive (G). |
| `PRE_MIGRATION_BACKUP_AND_ON03_OWNER_APPROVAL_REQUIRED` | Verified encrypted pre-import backup + ON-03 owner approval in separate trial store (H, J). |
| `RECONCILIATION_INCOMPLETE` (ON-03 preview) | Expected totals for opening stock valuation, customer dues and supplier dues entered and differences resolved (C/D). |

No approval is implied by this pack; the dry run remains **nothing posted** and
`#145` stays **In Progress** until mandatory acceptance (including the 4 GB
Windows target evidence) passes.

## 8. How to open the local kept trial store (owner's Mac only — never commit paths/data)

The reconciled trial store is **local-only** (outside this repo; ~4.6 MB; staged
PKS migration + local-only exception side-car + synthetic demo seed; nothing
posted). Its location and the original backup path are in the **local handoff
note `README-TRIAL.md`** in the local trial folder — do **not** commit that file,
the local path, the backup or raw rows. Placeholder form (substitute the local
values from `README-TRIAL.md` on the owner's Mac):

```bash
# Local-only values from README-TRIAL.md (not in the repo):
#   LOCAL_KEPT_TRIAL_STORE  = the kept trial store data directory
#   LOCAL_PKS_BACKUP_DIR    = the extracted original backup folder (read-only, unchanged)
# NEVER set PHARMACY_RESET_DATA for the kept store; NEVER commit/upload the data dir.
cd <pharmacy-poc checkout>
PHARMACY_PORT=4567 PHARMACY_DATA_DIR="<LOCAL_KEPT_TRIAL_STORE>" node dist/server.mjs
# open http://127.0.0.1:4567 -> ERP migration (/migrations) -> PKS preflight / ON-03 preview
```

Stop the server after the review. The store contains local business data: do not
commit, paste, upload or send it (or the backup) to any LLM/external service.
The original backup and extracted folder stay read-only and untouched; keep the
kept trial store and its local exception drill-down local. `README-TRIAL.md`
records the sanitised run controls (fingerprint prefix, counts, no posting,
review pending, opening balances zero, original backup unchanged).

## 9. What is committed vs local-only

- **Committed (sanitised aggregates):** `docs/validation/pks-on04/actual-backup-2026-12-21/report.md`, `report.json`, `run-manifest.json`; `docs/validation/pks-on04-preflight.md`; `docs/operations/PKS-ON04-PREFLIGHT.md`; this pack.
- **Local-only (never committed/uploaded):** the actual ZIP/extracted backup, the kept trial store, the 1,626-row exception drill-down, raw item/customer/supplier/batch values, the local `README-TRIAL.md` path details.
- **Not yet available:** same-date PKS outstanding/valuation reports from the owner/accountant; owner+accountant written acknowledgements; pre-import encrypted backup of the trial store; 4 GB Windows target-PC run.

## 10. Recording the outcome (template — sanitised)

After both roles review, post on #145 and record locally:

```text
ON-04 review decision — owner + accountant (both roles)
Date: <YYYY-MM-DD>  ·  Backup: 2026-12-21  ·  Mapping: pks-stockist-v26.03-v1
Owner acknowledgement: <name/role> — accepted / accepted with conditions / changes requested
Accountant acknowledgement: <name/role> — accepted / accepted with conditions / changes requested
Reviewed scope: mapping v1 + exception summary counts (1,626 rows); exception policy: <...>
Same-date reports: customer dues <expected total / difference>, supplier dues <...>, stock valuation <...> — all differences resolved: <yes/no; reasons>
Cost/MRP: confirmed / corrected: <accepted cost ₹... / MRP ₹... / basis ...>
GST / invoice profile / PTR & scheme policy: confirmed / conditions: <...>
Classification: pharmacist review <...>
Pre-import backup: <created/verified at local path — do not post the path>
ON-03 trial opening commit: approved / not yet (separate trial store, owner gate only)
Open items / conditions: <...>   ·  4 GB Windows target: pending
```

Use aggregate figures only in the issue comment — never raw rows, customer/
supplier names or full batch-level values. After the acknowledgements and
same-date reports are recorded, the ON-03 owner gate (pre-import backup, expected
totals, approved trial opening commit) and the 4 GB Windows target run are the
remaining steps for #145.
