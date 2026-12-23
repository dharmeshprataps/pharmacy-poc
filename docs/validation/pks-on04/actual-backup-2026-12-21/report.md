# ON-04 — PKS Stockist backup read-only preflight & reconciled dry run

Generated: 2026-12-23T11:51:22.734Z · mapping version: **pks-stockist-v26.03-v1** · source: **zip** (`PK_DATA.ZIP`)

> **DRY RUN ONLY — NOTHING POSTED.** This is a read-only, local preflight + reconciled dry run. It never writes to the PKS source, never posts stock/ledger/opening balances, and is not a production cutover. Approved opening commit remains the ON-03 (#3) owner gate with pre-migration backup and same-date source-report reconciliation.

## Source identity

| Item | Value |
| --- | --- |
| Source kind / label | zip · PK_DATA.ZIP |
| SHA-256 (ZIP) | 0cfa50fc1cd517fa1b65379c6a5c164fabb208cf1d22aea98644c0fc254afe24 |
| Folder content SHA-256 | n/a |
| Source fingerprint (allowlisted content, mapping + DBF bytes) | cf96fbdc4c35e9d961bd120ab346ceffb044e5322b820925a102ebac5773a85c |
| Backup date (source metadata / latest business date) | 2026-12-21 / 2026-12-20 |
| Opening balances / migration as-of date | 2026-12-21 (defaults to source snapshot date; explicit asOfDate validated ≤ store business date and ≥ snapshot date) |
| Source bytes / entries / CRC-verified allowlisted tables | 7,60,606 / 117 / 11 |
| Ignored non-allowlisted files / DBFs | 106 / 100 (never read as data; never executed) |
| Read-only / network used | YES (source opened read-only) / NO (offline) |

## Table allowlist & row accounting

| Table | Role | Records | Deleted | Accepted | Excluded | Exceptions | Imported |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| FAMS0301.DBF | required | 1,127 | 0 | 811 | 0 | 316 | yes (staged) |
| FAMS0302.DBF | required | 2,832 | 0 | 576 | 972 | 1,284 | yes (staged) |
| FAMS0501.DBF | required | 415 | 0 | 415 | 0 | 0 | no |
| FAMS0401.DBF | party | 524 | 0 | 498 | 0 | 26 | yes (staged) |
| FAMS0601.DBF | party | 139 | 0 | 139 | 0 | 0 | yes (staged) |
| FATR0101.DBF | history | 734 | 0 | 0 | 734 | 0 | no |
| FATR0102.DBF | history | 2,304 | 1 | 0 | 2,303 | 0 | no |
| FATR0401.DBF | history | 61 | 0 | 0 | 61 | 0 | no |
| FATR0402.DBF | history | 2,319 | 3 | 0 | 2,316 | 0 | no |
| FATR0105.DBF | history | 63 | 0 | 0 | 63 | 0 | no |
| FATR0405.DBF | history | 8 | 0 | 0 | 8 | 0 | no |

Every source row is accounted for: `records = accepted + excluded + exceptions` (deleted DBF records are counted in `deleted` and within `excluded`). History tables are coverage-only and never imported as postings.

## Exact reconciliation

- **Items:** 1127 source → 811 accepted · 316 exception · 0 deleted. 597 accepted zero-stock items, 214 positive-stock accepted.
- **Lots:** 2832 source → 576 accepted · 972 zero-balance excluded · 1284 exception · 0 deleted.
- **Quantity (milli-base units, exact integers):** source item sum 83644500 = source lot sum 83644500; accepted 93454000 + zero-excluded 0 + exceptions -9809500; item↔lot difference 0; partition difference 0.
- **Balance equation OP_QTY + PURC_QTY − SALE_QTY = BL_QTY:** 0 mismatches over 2832 lots.
- **Silent loss:** items 0, lots 0, quantity 0 (all zero: YES).
- **Accepted opening stock:** 576 lots · 93454000 milli-base · mapped cost 90116827 paise · MRP value 425444407 paise · cost/MRP 21.18% (basis: NET_PURC × accepted pack quantity (NET_PURC interpreted as landed purchase rate per purchased pack; PACK=1 ⇒ per base unit); exact BigInt decimal math with round-half-up per lot to paise; any sub-paise rounding is counted and flagged).
- **Cost rounding:** 0 lot(s) required half-up sub-paise rounding (net adjustment 0 milli-paise); any such lot is flagged for accountant review.
- **Repeated batches preserved:** 273 item+batch groups / 776 lots; 205 blank-batch rows (explicit MISSING_BATCH exceptions where positive).

## Exceptions (counts only in this aggregate report; local-only drill-down in the app data directory)

Rows with at least one exception: **1626** (detail rows retained locally: 1626).

| Exception code | Rows (reason occurrences) |
| --- | ---: |
| DUPLICATE_CUSTOMER_MATCH | 26 |
| EXPIRED_AT_BACKUP | 493 |
| EXPIRY_MISSING_OR_INVALID | 159 |
| FRACTIONAL_BALANCE | 6 |
| FRACTIONAL_QTY | 8 |
| ITEM_BLOCKED | 478 |
| LOCKED_FLAG_SET | 1 |
| MISSING_BATCH | 75 |
| MISSING_HSN | 13 |
| MISSING_UNIT | 11 |
| NEGATIVE_BALANCE | 424 |
| NONPOSITIVE_MRP | 633 |
| UNSUPPORTED_PACK_SIZE | 6 |

## Mapping decisions & required review (v1)

- Item master: ITEM_CD → canonical sourceId + SKU suffix; ITEM_NM → product name; COM_CD → company name used for brand/manufacturer (FAMS0501).
- Pack units v1: PACK=1 only is accepted (single base/pack unit = UNIT). PACK≠1 is an explicit UNSUPPORTED_PACK_SIZE exception (pack semantics need owner/pharmacist mapping review before a later mapping version).
- Receipt layers: every non-deleted FAMS0302 row is a receipt layer keyed by ITEM_CD+ID_NO; repeated ITEM_CD+BATCH_NO rows are preserved as distinct lotSourceIds (never collapsed).
- Opening lot quantity = FAMS0302.BL_QTY in base units (PACK=1). OP_QTY+PURC_QTY−SALE_QTY=BL_QTY is verified per lot; any mismatch is an exception.
- Lot MRP = FAMS0302.MRP (rupees → paise). Item MRP is retained only as a source control; lot MRP drives the opening lot. Non-positive MRP is a NONPOSITIVE_MRP exception.
- Cost v1: FAMS0302.NET_PURC is interpreted as the landed purchase rate per purchased pack (PACK=1 ⇒ per base unit); mapped total cost = NET_PURC × accepted pack quantity. This interpretation is flagged for accountant reconciliation to a same-date PKS stock valuation report before commit.
- GST: GST_PER (%) → gstRateBp = round(GST_PER×100); HSN_CD → HSN. taxInclusive defaults to Yes (Indian retail MRP convention); requires accountant confirmation against source invoices.
- Classification: the PKS backup has no drug-schedule / Rx field. Every imported product is staged as schedule=unverified, prescriptionRequired=true, classificationVerified=false — never silently OTC. A pharmacist must classify/verify in the catalogue (MD-05) before sale.
- Deleted records (DBF 0x2A): excluded from mapping and counted per table; never imported. Source fingerprint still covers their bytes for identity.
- Encoding: language-driver byte 0 is unspecified. ASCII rows are accepted; any non-ASCII byte in allowlisted text makes that row an explicit encoding exception (no silent mojibake/guessing). The actual backup has zero such rows in allowlisted master text (checked).
- Supplier link: FAMS0302.SUP_CD → supplierSourceId when present and resolvable; blank supplier codes remain blank (optional supplier). Unknown non-blank supplier codes are UNKNOWN_SUPPLIER exceptions.
- Company: FAMS0501 rows are used as the company reference map for accepted item brand/manufacturer; companies are not a separate canonical import entity in ON-02.
- History (FATR*): never imported as postings and never double-counted as opening stock/dues. Only aggregate coverage/link-gap counts are reported; purchase lines without headers and headers without lines remain explicit coverage gaps.
- Party balances: FAMS0401.BL_AMT / FAMS0601.BL_AMT (signed rupees → paise) are the only opening balance source. This snapshot has all zero; historical FATR*.BL_AMT is also zero. Opening dues must be reconciled to a fresh same-date PKS outstanding report by the owner/accountant before commit.
- Precision: DBF numeric fields are parsed exactly at their declared scale. Extra non-zero fractional digits beyond the declared scale are never rounded — the row gets an explicit SOURCE_PRECISION_EXCEEDED exception. Cost/MRP/pack math uses BigInt; per-lot cost is rounded half-up to paise and any sub-paise rounding is counted and flagged for accountant review.
- As-of date: opening balances and the staged ON-03 migration default to the source snapshot date (backup date). An explicit asOfDate may be supplied only within [source snapshot date, store business date]; an existing staged run for the same source fingerprint with a different as-of date conflicts instead of silently reusing.
- Tax/price/valuation/classification are financial interpretations: the dry run is evidence for review, not approval. Commit remains the ON-03 owner gate with pre-migration backup + source-report reconciliation (#3).

## Classification, cost basis and balances

- Schedule/classification: source has no schedule field → imported product masters are staged **unverified** with prescriptionRequired=true and classificationVerified=false. PKS has no drug-schedule/Rx field. Accepted item masters are staged as schedule=unverified + prescriptionRequired=true + classificationVerified=false (never silently OTC); a pharmacist must classify/verify via the catalogue (MD-05) before sale.
- Cost basis: Not confirmed against a same-date PKS stock valuation/source report in this dry run; mapped MRP value and cost are shown for review only.
- Party opening balances: customers 524 rows (nonzero 0, signed total 0 paise); suppliers 139 rows (nonzero 0, signed total 0 paise). Opening balance rows generated: **0**. Only FAMS0401/FAMS0601 BL_AMT is mapped to opening balances. In this snapshot all customer/supplier BL_AMT and all historical BL_AMT/BAL_AMT values are zero: no opening dues can be derived. Owner/accountant must reconcile balances to a fresh same-date PKS outstanding report before any approved commit.

## Historical coverage (never posted as new transactions)

- Sales: 734 headers / 2303 lines (1 deleted lines); headers without lines 180; lines without headers 0.
- Purchases: 61 headers / 2316 lines (3 deleted lines); headers without lines 1; **lines without matching headers 112**.
- Customer receipts: 63; supplier payments: 8. Historical outstanding/BAL_AMT fields: sales 0, purchases 0, receipts 0, supplier payments 0 paise.

## Review, blockers and commit boundary

- Review required: **YES** by owner + accountant; status: **pending**; acknowledgements: 0.
- Dry run: Dry run stages an ON-03 migration run (and its ON-02 import batch) only. It never approves or posts stock movements, lots, ledger entries, opening balances or sales; target business-table counts are verified unchanged. Commit remains the ON-03 owner gate (#3) with pre-migration backup + source-report reconciliation.
- ON-03 entry point: POST /api/migrations (createMigration → ON-02 staged import batch + preview/reconciliation)
- Commit blockers before any approved opening import:
  - OWNER_AND_ACCOUNTANT_REVIEW_REQUIRED
  - SOURCE_REPORT_BALANCE_RECONCILIATION_REQUIRED
  - COST_BASIS_ACCOUNTANT_CONFIRMATION_REQUIRED
  - PHARMACIST_CLASSIFICATION_REVIEW_REQUIRED
  - HISTORICAL_TRANSACTIONS_NOT_IMPORTED
  - PRE_MIGRATION_BACKUP_AND_ON03_OWNER_APPROVAL_REQUIRED

## Scope limits

- This is a dry run on a fresh/separate trial store. It does not prove the owner's live store, same-date stock/dues reconciliation, accounting/tax correctness, physical printer output, or the 4 GB Windows target-PC conditions.
- The actual backup and local exception detail are never committed, uploaded or logged. Only sanitized aggregate counts/fingerprints/date/flags appear in this report.
- Approved opening commit remains ON-03 (#3): owner approval, pre-migration backup, expected controls matched/resolved, and accountant-confirmed opening dues/cost/valuation; #145 stays In Progress until all acceptance evidence exists.

