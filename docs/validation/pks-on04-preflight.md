# ON-04 (#145) — PKS Stockist backup read-only preflight & reconciled dry run

**Status:** implemented on branch `feat/on04-pks-preflight`; PR reviewed separately. #145 remains **In Progress** until reviewer, architect, conductor screens and Windows CI are complete and approved opening-commit prerequisites (#3) are met. This is a **dry run**, not a live cutover and not owner/accountant approval of the actual snapshot.

**Evidence (sanitized aggregate only):** [`docs/validation/pks-on04/actual-backup-2026-12-21/`](pks-on04/actual-backup-2026-12-21/) — `report.md`, `report.json`, `run-manifest.json`.
**Owner + accountant review pack:** [`docs/validation/pks-on04/owner-accountant-review-pack.md`](pks-on04/owner-accountant-review-pack.md) — sanitized aggregate review pack, decisions/acknowledgement checklist, local kept-trial open instructions (placeholders only) and remaining blockers.
**Runbook:** [`docs/operations/PKS-ON04-PREFLIGHT.md`](../operations/PKS-ON04-PREFLIGHT.md) (how to run on a trial store, ZIP or extracted folder; 4 GB Windows target-PC evidence is explicitly pending).
**Screens (synthetic data only):** `docs/agent-ops/screens/pr-<N>/` after capture at the final code head.

## What ON-04 adds

- **Read-only local preflight** of a PKS Stockist v26.03 backup as a `.zip` or extracted `.dbf` folder, supplied as a local path (API `sourcePath`; UI path field). The source is opened read-only; nothing is written to it, uploaded, sent to a model or copied into the repo.
- **Strict allowlist & structure checks**: only 11 named PKS tables and their named business fields are parsed. Non-allowlisted files (executables, config, password-like/txt/fpt/cdx/fxp and other 100 DBFs in the actual archive) are ignored, never executed. ZIP central-directory parsing rejects unsafe paths (`..`, absolute, drive-qualified, backslash, traversal), duplicate allowlisted tables, encryption, unsupported compression and size/entry/record limits; CRC32 is verified for all 11 allowlisted tables.
- **Versioned mapping `pks-stockist-v26.03-v1`** (`services/pks-migration.ts`): item/variant master, pack units, company, supplier/customer, receipt-layer opening lots (`ITEM_CD`+`ID_NO` identity; repeated batch codes preserved as distinct layers), lot expiry, MRP, cost, tax/HSN, signed opening balances. Unresolvable unit/pack/precision/encoding/link cases are explicit exceptions; nothing is silently rounded, dropped or guessed.
- **Reconciled dry run through normal entry points**: `POST /api/migrations/pks/dry-run` stages an ON-03 migration via `createMigration` → ON-02 import batch + preview. It **never approves or posts**; target business tables are counted before/after and must be unchanged. Repeats are idempotent by the read-only source fingerprint; an interrupted sidecar is recovered by retrying the same source; a cancelled run can be re-staged.
- **Owner/accountant review gate**: review acknowledgements are recorded on a local-only preflight sidecar (`dataDir/pks-preflight/<migrationId>.json`). **Both** an owner and an accountant acknowledgement are required before ON-03 `approveMigration` can accept a PKS-staged run (`PKS_REVIEW_ACK_REQUIRED` blocker + explicit 409), in addition to all normal ON-03 checks (pre-migration backup, expected totals/resolutions, duplicate source, etc.). Acknowledgement is evidence, not posting.
- **Local-only exception drill-down** in the ON-03 `/migrations` page; **sanitized aggregate report** downloadable as Markdown/JSON (counts, fingerprints, mapping version, dates, exception codes only — no raw rows/names/IDs/phones).
- **As-of semantics**: opening balances and the staged ON-03 migration default to the source snapshot date (backup date). An explicit `asOfDate` is honoured only within `[source snapshot date, store business date]`; it is passed to ON-03 and to opening-balance rows. A different as-of date for the same source fingerprint conflicts (`PKS_AS_OF_DATE_CONFLICT`) instead of silently reusing a staged run.
- **Exact decimal discipline**: DBF numeric fields are parsed at their declared scale as BigInt. Extra non-zero fractional digits beyond the declared scale are never rounded — the row becomes `SOURCE_PRECISION_EXCEEDED`. Cost/MRP value/pack-unit math uses BigInt; per-lot cost is rounded half-up to paise, and any sub-paise rounding is counted (`lotsWithRoundedPaise`, `netRoundingAdjustmentMilliPaise`) and adds `COST_ROUNDING_REVIEW_REQUIRED`. Tests cover 12.345 × 3 = 3704 paise, large integers, fractional pack and non-multiple pack quantities.

## Actual backup — local run (sanitized aggregates)

Authorised owner backup snapshot dated **21 Dec 2026**; read-only local run on a Mac in a **fresh isolated trial store**, via the normal HTTP entry point, then the trial data directory (including the local exception sidecar) was deleted. The backup itself was never copied into the repo, uploaded or logged raw.

| Item | Evidence |
| --- | --- |
| Source | ZIP + extracted folder, 117 entries/files; `PK_DATA.ZIP` 760,606 bytes |
| ZIP SHA-256 | `0cfa50fc1cd517fa1b65379c6a5c164fabb208cf1d22aea98644c0fc254afe24` |
| Source fingerprint (allowlisted content, mapping + DBF bytes) | `cf96fbdc4c35e9d961bd120ab346ceffb044e5322b820925a102ebac5773a85c` — ZIP and extracted folder matched |
| Backup date / latest business date | **2026-12-21** / **2026-12-20** |
| Allowlisted tables CRC-verified | 11 (of 111 DBFs; 100 non-allowlisted DBFs + 6 other files ignored, never parsed as data) |
| Mapping version | `pks-stockist-v26.03-v1` |
| Opening / migration as-of date | **2026-12-21** (source snapshot default; trial business date was 2026-12-22) |
| Source unchanged | ZIP SHA-256 + mtime identical before/after; extracted folder content hash identical (117 files); read-only, no network |
| Dry run | staged only; not approved; ON-03 blocking issues = expected controls incomplete, PKS owner/accountant review pending, pre-migration backup required |

### Row accounting (exact partitions; zero silent loss)

| Area | Source | Accepted / imported (staged) | Excluded | Exception rows | Deleted | Partition diff |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Items (`FAMS0301`) | 1,127 | 811 (597 zero-stock + 214 positive-stock) | 0 | 316 | 0 | 0 |
| Receipt layers / lots (`FAMS0302`) | 2,832 | 576 | 972 zero-balance | 1,284 | 0 | 0 |
| Customers (`FAMS0401`) | 524 | 498 | 0 | 26 duplicate matches | 0 | 0 |
| Suppliers (`FAMS0601`) | 139 | 139 | 0 | 0 | 0 | 0 |
| Companies (`FAMS0501`) | 415 | 415 reference map (not a separate import entity) | 0 | 0 | 0 | 0 |
| History (`FATR*`) | 5,489 rows | **not imported** (coverage only) | 5,485 | 0 | 4 | n/a (coverage) |

`Error rows` include every row with at least one reason; a row can have multiple reasons hence reason-occurrence counts exceed exception-row counts. `SOURCE_PRECISION_EXCEEDED` was **0** on the actual snapshot (precision handling is covered by synthetic fixtures).

**Exact quantity reconciliation** (integer milli-base units):

- Source item-master balance **83,644,500** = source receipt-layer balance **83,644,500**; difference 0.
- Accepted lots **93,454,000** + zero-excluded **0** + exception lots **−9,809,500** = **83,644,500**; partition difference 0.
- Item master: accepted items' source balance 63,592,000 + exception items' source balance 20,052,500 = 83,644,500; difference 0.
- Balance equation `OP_QTY + PURC_QTY − SALE_QTY = BL_QTY`: **0 mismatches over 2,832 lots**.
- **Silent loss:** items 0, lots 0, quantity 0 → `allZero: true`.
- Repeated batches preserved: **273** item+batch groups / **776** lots; blank-batch rows 205 (positive blank-batch rows are `MISSING_BATCH` exceptions; zero/negative rows are classified by their own reason).
- Accepted stock: 576 lots, **93,454 base units**; mapped cost **₹9,01,168.27** (90,116,827 paise); MRP value **₹42,54,444.07**; cost/MRP 21.18%; **0 lots** needed sub-paise rounding (cost rounding blocker absent).

### Exception rows by code (actual snapshot)

| Code | Rows | Meaning / treatment |
| --- | ---: | --- |
| `EXPIRED_AT_BACKUP` | 493 | Positive lot expiry before 2026-12-21 → excluded, explicit |
| `EXPIRY_MISSING_OR_INVALID` | 159 | Missing/invalid `EXP_DT` on positive lot → excluded |
| `EXPIRY_IMPLAUSIBLE` | 0 | Outside 2000..2035; none in snapshot |
| `NONPOSITIVE_MRP` | 633 | Lot MRP ≤ 0 → excluded (item MRP ≤ 0 also blocks its items) |
| `ITEM_BLOCKED` | 478 | Lot belongs to an item blocked by an item-level exception → excluded |
| `NEGATIVE_BALANCE` | 424 | Signed negative stock rows → excluded (never converted to positive/opening) |
| `MISSING_BATCH` | 75 | Positive lot without batch → excluded |
| `MISSING_UNIT` | 11 | Item without unit → excluded |
| `MISSING_HSN` | 13 | Item without HSN → excluded |
| `UNSUPPORTED_PACK_SIZE` | 6 | `PACK ≠ 1` (mapping v1 supports single pack only) → excluded |
| `FRACTIONAL_BALANCE` | 6 | Item balance not whole base units → excluded |
| `FRACTIONAL_QTY` | 8 | Positive lot quantity not whole base units → excluded |
| `LOCKED_FLAG_SET` | 1 | Positive lot with `LOCK > 0` → excluded, review |
| `DUPLICATE_CUSTOMER_MATCH` | 26 | Duplicate customer phone/GSTIN/name per ON-02 rules → excluded, owner/accountant to map |
| Total exception rows | **1,626** | 316 items + 1,284 lots + 26 customers; detail retained only locally (deleted with trial store) |

### Coverage gaps & required review (not silently resolved)

- **Opening dues cannot be derived**: all customer/supplier `BL_AMT` and all historical `BL_AMT`/`BAL_AMT` are zero → **0 opening-balance rows** staged. `SOURCE_REPORT_BALANCE_RECONCILIATION_REQUIRED`; a fresh same-date PKS outstanding report from owner/accountant is required before any approved commit.
- **Cost basis requires accountant confirmation**: `FAMS0302.NET_PURC` is interpreted as landed purchase rate per purchased pack (PACK=1 ⇒ per base unit); mapped cost = `NET_PURC × accepted pack quantity`, exact BigInt half-up. Not yet reconciled to a same-date PKS stock valuation report. `COST_BASIS_ACCOUNTANT_CONFIRMATION_REQUIRED`.
- **Classification / pharmacist review**: PKS has no drug-schedule/Rx field. Accepted product masters are staged as `schedule=unverified`, `prescriptionRequired=true`, `classificationVerified=false` (never silently OTC). `PHARMACIST_CLASSIFICATION_REVIEW_REQUIRED`; MD-05 catalogue provenance workflow applies before sale.
- **History is not posted**: 734 sales headers / 2,303 active sales lines (1 deleted), 61 purchase headers / 2,316 active purchase lines (3 deleted), 63 customer receipts, 8 supplier payments are coverage only. Link gaps: 180 sales headers without lines, 0 sales lines without headers, **112 purchase lines without headers**, 1 purchase header without lines. `HISTORICAL_TRANSACTIONS_NOT_IMPORTED`.
- **Mapping v1 limits**: PACK≠1 blocked (6 items); item/lot MRP, HSN/GST and cost interpretations need owner/accountant sign-off; `taxInclusive=Yes` is a documented Indian-retail assumption; company is a reference map only; no product schedule/barcode/rack was present (barcode/rack blank in source). **Cost validity follow-up (non-blocking, review note):** v1 does not yet raise an explicit `NONPOSITIVE_COST` exception when `NET_PURC` is blank/zero/negative; on the actual snapshot every accepted positive lot has `NET_PURC > 0`, so there is no current impact — add that explicit exception in a later mapping version.
- **Sidecar hardening follow-up (non-blocking):** sidecar writes are non-atomic and repeat review POSTs append acknowledgements (safe for the gate, which only needs at least one owner + accountant role); tighten with atomic write/dedupe in a later change.
- **Actual snapshot review is still pending**: the actual run deliberately recorded no owner/accountant acknowledgement. Owner + accountant acknowledgement (via `/migrations/:id/pks-preflight/review`) is required for ON-03 approval, together with pre-migration backup, expected totals/resolutions and normal approval controls (#3). This dry run is evidence for that review, not approval.
- **4 GB Windows target PC remains pending**: this actual run is on a Mac; Windows CI runs the automated suite (link in PR checks), but clean target-PC installation/performance/physical peripherals and the 4 GB memory target need the separate target-PC acceptance run.

### No-writing / no-network proof

- `dryRunVerification.unchanged: true` for 9 business tables (`products`, `lots`, `stock_movements`, `sales`, `sale_lines`, `sale_line_lots`, `ledger_entries`, `suppliers`, `customers`) before/after staging; ON-03 status stayed `staged`; `canApprove: false`; no approval was invoked.
- Source ZIP and extracted folder hashes/mtimes identical before/after (see `run-manifest.json`); source opened read-only; service makes no network calls (`networkUsed: false`; no `fetch`/HTTP client in the preflight service).
- The dry run ran in a fresh isolated trial data directory; it was deleted after the run. The live store/DB was not touched.
- Aggregate evidence contains no raw party/product names, phones, GSTINs, batch codes or local absolute paths. Raw exception detail exists only in the local app data directory (local-only drill-down), by design.

### Resource/time observed (actual snapshot, local Mac)

- Server startup 429 ms; preflight ZIP 157 ms; preflight folder 119 ms; dry-run staging 8,797 ms; folder re-run (same staged migration) 1,366 ms; repeat 1,345 ms. Node server peak RSS ≈ **599.5 MB** (sampled every ~120 ms; browser excluded). The machine was concurrently running other project test suites; numbers are indicative local evidence, not the 4 GB Windows acceptance measurement. Trial store and index build dominate the first dry run.

## Automated coverage

- `tests/unit/pks-migration.test.ts` (9 tests): CRC32/ZIP safety (zip-slip, absolute, traversal, backslash, duplicate table, truncated, CRC corruption), 0x03/0xF5 DBF parsing/deleted flags, strict exact decimals and precision exceptions, 12.345×3→3704 paise and large-integer/fractional-pack tests, exact synthetic row/quantity reconciliation, repeated batches, encoding exception, pack semantics, source read-only and ZIP/folder fingerprint identity.
- `tests/integration/pks-migration.test.ts` (3 tests): HTTP RBAC (owner/accountant allowed; stock/cashier/pharmacist 403), read-only preflight, dry-run staging through ON-03/ON-02, all preview rows valid, no posting + business-table counts unchanged, idempotent repeats, interrupted-sidecar recovery, folder support, invalid/unsafe/malformed/missing inputs, as-of default/range/conflict, sanitized report/MD/JSON without raw fixture values, **owner+accountant review approval gate** (409 `PKS_REVIEW_ACK_REQUIRED` until both roles; after both roles remaining blockers are ON-03 backup + expected controls), and source-unchanged proof.
- `tests/helpers/pks-dbf-fixtures.ts` + `tests/fixtures/pks-dbf/synthetic-backup.zip`: synthetic DBF/ZIP generator and **tracked** fixture (3.7 KB, all fictional rows; tracked via the `.gitignore` exception `!tests/fixtures/pks-dbf/synthetic-backup.zip`, since `*.zip` is otherwise ignored) — repeated batch, deleted rows, negative/fractional, unknown encoding, precision excess, unmatched item, unknown supplier, lock, equation mismatch, duplicate customers, signed balances, partial history. No actual backup rows are committed; actual backups must never be placed under `tests/fixtures`.
- Existing ON-03/ON-02 migration tests and the broader suite were rerun; see PR test evidence. Under concurrent shared-machine test load a full run showed transient socket/timeout failures in unrelated integration tests; targeted rerun of all affected files (8 files, 70 tests) passed. CI (including `.github/workflows/windows-ci.yml`) is the authoritative clean-runner check.

## Reproduce

```bash
# 1) Synthetic tests & UI capture fixture
npx vitest run tests/unit/pks-migration.test.ts tests/integration/pks-migration.test.ts
npx tsx scripts/generate-pks-fixtures.ts
npm run build
node scripts/capture-ui-pks-on04.mjs --out docs/agent-ops/screens/pr-<N>

# 2) Actual authorised backup (read-only; trial store; sanitized evidence only)
npx tsx scripts/pks-preflight-actual-run.ts \
  --source /path/to/PK_DATA.ZIP --folder /path/to/PK_DATA \
  --out-dir docs/validation/pks-on04/actual-backup-2026-12-21
```

See the runbook for UI workflow, review roles, trial-store setup and Windows 4 GB steps.
