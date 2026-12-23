# Label validation — INV-07 (#16)

**Suite:** `tests/unit/labels.test.ts` (6 tests), `tests/integration/labels.test.ts` (4 tests)
**UI journey:** `tests/e2e/ui-labels.spec.ts` (1 Playwright test, seeded demo)
**Requirement:** INV-07 — local SKU and lot barcode/QR label generation & printing.
**Prerequisites used:** MD-01 canonical product/SKU ids, INV-01 canonical lot/receipt ids, SYS-12 local print pattern (browser print dialog; no external service).
**Migration:** **none** — label print/reprint/resolve history is stored in append-only `audit_events`; no new tables or columns. `products.barcode` (manufacturer identity) is never written, overwritten or encoded.
**Fixtures:** seeded demo (`Demo Para 500`, SKU `DEMO-PARA-500`, two lots `DP500-A`/`DP500-B`) plus synthetic two-lot products from `tests/integration/sales-fixtures.ts`. Every write goes through the real HTTP routes/services; SQL is used only to read append-only audit/stock rows, set a synthetic manufacturer barcode, or inject a failure trigger.

Run:

```bash
npx vitest run tests/unit/labels.test.ts
npx vitest run tests/integration/labels.test.ts
npx playwright test tests/e2e/ui-labels.spec.ts   # needs a fresh build + seeded demo
npx vitest run            # full suite
```

## Acceptance outcomes

> **Required outcome:** Printed label resolves correct SKU/lot, with physical pack verification when needed.

- **Two lots of one SKU** print distinct lot labels: each lot label encodes its canonical lot id (QR `pharmapoc://label/v1/lot/<lotId>`) or deterministic short token (Code 39 `PLOT-<12hex>`); scanning/resolving each returns that exact lot (batch, expiry, MRP, rack) on the same product. The label text is human-readable and includes product name, SKU, batch, expiry, MRP, rack and the internal `LOT-…` reference.
- **SKU labels are product-level only:** scanning a SKU label returns the product and a FEFO candidate-lot list with `requiresLotConfirmation: true`, `lot: null`; no lot is auto-selected. Both SKU and lot resolutions set `physicalPackVerificationRequired: true` and instruct the user to verify the physical pack's batch/expiry/MRP (and SKU/pack for product-level labels) before dispensing.
- **Unknown/malformed labels fail safely:** unrecognised formats, bad/tampered tokens, canonical ids not in this store, wrong-suffix URIs and raw manufacturer barcodes return `400 INVALID_LABEL_CODE` or `404 LABEL_NOT_FOUND` with **no** `product`/`lot`/`candidateLots` data and no substitution; no resolution audit is written for failures.
- **Printer failure changes nothing and is retryable:** print/reprint is an audited render, never a stock/catalog write. An injected failure of the print-audit insert rolls back the whole job and returns HTTP 500 with no audit/history row, no stock movement, no product/lot change; the identical request then succeeds. The UI also shows a failed print request as an error while history/inventory remain unchanged; retry/reprint is available. A physical printer failure or cancelled browser print dialog is not observable to the web app — stock/label records are still unchanged and the batch can be retried or reprinted; physical print success is therefore **not claimed**.

## What is covered

### Unit — `tests/unit/labels.test.ts` (6 tests)

| Area | Assertions |
| --- | --- |
| Templates & sizes | 4 distinct templates: SKU/lot × QR/Code 39; physical sizes 50×25 / 70×30 / 50×35 / 100×50 mm; `findLabelTemplate`; limits (`maxItems 50`, `maxCopies 50`, `maxTotalLabels 300`). |
| Canonical QR payloads | `pharmapoc://label/v1/sku/<productId>` and `…/lot/<lotId>` round-trip; whitespace tolerated; arbitrary URLs, wrong kind/version, query strings, empty/traversal ids and raw manufacturer barcodes rejected. |
| Short Code 39 tokens | `PSKU-<12 hex>` / `PLOT-<12 hex>` accepted (prefix case-insensitive, token uppercased); wrong length/prefix rejected; `parseLabelCode` accepts both formats and rejects manufacturer barcodes. |
| Sheet layout | `single` = 1 label per template-sized page; A4 210×297 with 6 mm margins / 2 mm gaps → SKU QR 3×10 = 30/page (31 labels → 2 pages), lot Code 39 1×5 = 5/page (6 → 2 pages); grid never exceeds usable area; 0 labels → 0 pages. |
| Code 39 encoder | 44-character alphabet unique; start/stop `*` guards; 5 bars per character; 3-wide element patterns (1/3 module widths); inline SVG contains expected bar rects + accessible label; invalid chars rejected. |
| Formatting/escaping | paise → `₹` with 2 decimals; month/day expiry text; HTML escaping for names/attributes. |

### Integration — `tests/integration/labels.test.ts` (4 tests)

1. **Two lots + SKU scan + no manufacturer-barcode mutation** — templates list; A4 lot preview for 2 copies of lot A + 1 of lot B (summary layout 3×7, labelCount 3; HTML contains 3 QR SVGs, batch/expiry/MRP/rack/SKU text, canonical payloads in order; no `inventory.label.printed` audit yet; snapshot unchanged). Print as stock clerk → jobId + `inventory.label.printed` audit on `label_batch` with template/sheet/items/counts/actor; stock movements, products, lots, sales and the manufacturer barcode `8901234567890` are unchanged; `stateQty` unchanged. History readable by accountant (job/actor/template/count; reprint false). Resolve both lot QR payloads → exact distinct lots (DP500-A-like LAB-A: 2027-06-30/₹80, LAB-B: 2027-09-30/₹85), same product, `requiresLotConfirmation:false`, `physicalPackVerificationRequired:true`, `candidateLots: []`; 2 `inventory.label.resolved` audits. SKU Code 39 preview/print (single sheet, 2 pages, 2 barcode SVGs, PSKU- token, no manufacturer barcode) → resolve token → `level:'sku'`, `requiresLotConfirmation:true`, `lot:null`, candidate lots FEFO `[lotA, lotB]`. SKU QR preview → canonical product URI; resolve → product-level with 2 candidates. Direct resolve of the manufacturer barcode → 400 `INVALID_LABEL_CODE`, no product data; `products.barcode` still `8901234567890`; final snapshot unchanged.
2. **Malformed/unknown/tampered safe errors** — empty, `not-a-label`, manufacturer barcode, `PSKU-123`, incomplete canonical URI, traversal path, canonical URI with query string → 400 `INVALID_LABEL_CODE`; unknown PSKU/PLOT tokens, unknown UUID lot/sku canonical ids, tampered lot id → 404 `LABEL_NOT_FOUND`. Every response has no `product`/`lot`/`candidateLots`/`ok`; zero `inventory.label.resolved` audits; snapshot unchanged. Positive control resolves the genuine lot code and audits exactly one resolution.
3. **Failed print → retry → reprint** — injected audit trigger abort for `inventory.label.printed|reprinted` → print returns 500; zero print/reprint audits, history total 0, stock/products/lots unchanged (snapshot equal). Drop trigger and retry the same selection → 200, one audit, snapshot still unchanged, 3 Code 39 labels/pages (`PLOT-` payloads: A,A,B distinct per lot). A second ordinary print is a separate audited job. Reprint without reason → 400 `REPRINT_REASON_REQUIRED`; changed template with `reprintOf` → 400 `REPRINT_SELECTION_MISMATCH`; unknown original → 404 `LABEL_PRINT_NOT_FOUND`; none write audit. Valid reprint with reason + `reprintOf` → 200 `job3`, HTML carries `data-reprint="true"`/`REPRINT`/reason/`data-job-id`, payloads identical to the original; audit `inventory.label.reprinted` with reason/reprintOf. History newest-first `[job3, second, job1]` with reprint marker and original preserved; snapshot unchanged throughout.
4. **RBAC + validation** — cashier/accountant print → 403 `FORBIDDEN` (but preview/history/resolve 200); owner/pharmacist/stock clerk print 200; anonymous 401. Validation cases with stable codes: `UNKNOWN_LABEL_TEMPLATE`, `INVALID_LABEL_SHEET`, `LABEL_SELECTION_EMPTY`, `LABEL_ITEM_KIND_MISMATCH`, `INVALID_LABEL_ITEM`, `LABEL_PRODUCT_NOT_FOUND` (404), `LABEL_LOT_NOT_FOUND` (404), `INVALID_LABEL_COPIES` (0 / 51 / 1.5), `DUPLICATE_LABEL_ITEM`, `LABEL_SELECTION_LIMIT` (51 items), `REPRINT_REASON_REQUIRED`, `LABEL_COUNT_LIMIT` (7 products × 50 copies = 350 > 300); each writes no print audit. Archived product SKU label → 409 `PRODUCT_ARCHIVED`, no audit.

### UI — `tests/e2e/ui-labels.spec.ts`

Stock clerk: search Demo Para 500, select both lots (2 copies DP500-A + 1 DP500-B) → live A4 preview with 3 lot labels (both batches, QR); print → history row; intercepted `/api/labels/print` 500 → error alert, history stays 1 (inventory unchanged) → retry → history 2; “Load for reprint” → reprint reason required → fill reason → reprint → history 3 with `Reprint` + reason; scan lot QR payload → `data-scan-level="lot"`, exact batch/expiry/MRP, physical-pack note; switch to SKU tab, select Demo Para 500, Code 39 template → preview barcode, PSKU- token; resolve → product-level only with `Confirm physical pack / lot`, both candidate lots, no auto-selected lot; malformed code → safe error and no result card. Cashier: read-only note, no print button, no reprint actions, scan still resolves the lot.

## Invariants / design decisions

- **No migration:** no `label_jobs`/template table; print/reprint history is in `audit_events` (`inventory.label.printed|reprinted`, entity `label_batch`) and scan history in `inventory.label.resolved` (entity product/lot). No stock movement, sale, product or lot write is performed by any label endpoint.
- **Manufacturer barcode untouched:** `products.barcode` is never updated or encoded in any template; the HTTP/UI test sets it and verifies it is unchanged and rejected as an internal scan code.
- **Deterministic canonical mapping:** QR payloads embed canonical ids; Code 39 tokens are a deterministic 48-bit sha256 prefix scoped by store + kind. Tokens are collision-checked at render and resolution (`LABEL_CODE_COLLISION` / `LABEL_CODE_AMBIGUOUS`) — never silently mapped.
- **No external service:** QR via bundled `qrcode` (`create()` → local SVG); Code 39 pure local encoder; HTML/SVG self-contained; no images/URLs/fonts fetched. Works offline; no network request.
- **Physical printing only through the browser:** print/reprint returns a self-contained document; the UI opens a hidden iframe and calls `contentWindow.print()`. No printer driver/label-roll protocol is implemented; physical label-printer/scanner verification is pending.
- **Error codes:** `UNKNOWN_LABEL_TEMPLATE`, `INVALID_LABEL_SHEET`, `LABEL_SELECTION_EMPTY`, `LABEL_SELECTION_LIMIT`, `INVALID_LABEL_ITEM`, `LABEL_ITEM_KIND_MISMATCH`, `INVALID_LABEL_COPIES`, `DUPLICATE_LABEL_ITEM`, `LABEL_COUNT_LIMIT`, `LABEL_PRODUCT_NOT_FOUND`, `LABEL_LOT_NOT_FOUND`, `PRODUCT_ARCHIVED`, `LABEL_CODE_COLLISION`, `LABEL_CODE_AMBIGUOUS`, `REPRINT_REASON_REQUIRED`, `REPRINT_SELECTION_MISMATCH`, `LABEL_PRINT_NOT_FOUND`, `INVALID_LABEL_CODE`, `LABEL_NOT_FOUND`.
- **RBAC:** `inventory.label.print` (owner, pharmacist, stock clerk) for print/reprint; `inventory.read` for templates/preview/history/resolve (cashier & accountant read-only). `tests/unit/permissions.test.ts` covers the new key and owner baseline; cashier/accountant explicitly 403 on print in integration.
- **Audit / reprint:** first print = `inventory.label.printed`; reprint = `inventory.label.reprinted` + required reason + `reprintOf`; identical-selection check prevents a reprint silently changing template/sheet/items/copies. A reprint is a new audited job, not a mutation of the original; the original audit row is append-only.
- **Warnings:** lot labels warn on expired lots, active recall, zero saleable stock; lot labels for archived products remain possible for identification with `PRODUCT_ARCHIVED` warning; SKU labels for archived products are refused.

## Known gaps / honest limits

- **Physical hardware pending:** no label printer, label roll/stock, scanner or Windows low-end/Android device was available. Printed physical size, bar width/narrow ratios, QR quiet zone, roll/label-stock alignment and real scanner read-back are **not verified**; Code 39 wide:narrow is 3:1 in the SVG. Browser print dialog/print-to-PDF is the only output path (no raw printer commands or PDF binary).
- **Scanner integration scope:** resolution is an API (`POST /api/labels/resolve`) + `/labels` scan resolver; the POS billing search does not yet auto-consume internal label codes and no hardware scanner/keyboard-wedge flow was tested. Manufacturer barcodes are intentionally not resolved here (their identity is preserved, not reused).
- **Physical pack verification is procedural:** the system returns the authoritative SKU/lot and requires human pack verification (batch/expiry/MRP/SKU), especially for product-level codes; it cannot verify the physical pack. A SKU label never selects a lot.
- **Print failure semantics:** a failed browser dialog / offline local printer cannot be observed by the app. Label endpoints never change stock; audit rows record the generated job; retry and reprint are safe/idempotent in effect (no stock/label state to duplicate). The e2e/exception test covers an API/audit failure (no job recorded, retry works), not physical paper output.
- **Template/history limits:** four built-in templates only (no custom designer/logo), no PDF binary, no expiry-date encoding inside the barcode/QR (human-readable batch/expiry/MRP text only; scanner gets authoritative batch/expiry from the server by canonical id), no automatic label queue/background printing, history size capped (UI 12 / API ≤50), labels are not persisted as immutable documents (only audit metadata + reproducible render).
- **Archived/zero-stock:** lot labels may be printed for zero-saleable or expired lots with warnings; SKU labels are refused for archived products. No label revocation; audit history remains append-only.
- No migration, no seed changes, no docs/agent-ops board edits by coder (screenshot manifest only). Evidence is local macOS + CI, not Windows/hardware.
