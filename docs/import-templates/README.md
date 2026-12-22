# Import templates

This folder holds the local, synthetic templates for both importers:

- **Opening import (ON-02):** product variants, suppliers, customers, opening
  lots and opening balances — see [opening-import.md](./opening-import.md) and
  the `opening-import-*.csv` files. The API also generates CSV/XLSX live from
  the template definitions.
- **Purchase invoice import (PUR-03):** supplier bill rows — documented below
  and in [purchase-import-template.csv](./purchase-import-template.csv).

---

# Purchase import templates (PUR-03)

Synthetic CSV/XLSX supplier-bill templates for the offline importer. The
importer is preview-only: `POST /api/purchases/import-preview` never creates a
purchase, lot, stock movement or ledger row. A preview returns a
`suggestedDraft` that can be reviewed/corrected and POSTed to
`POST /api/purchases`; posting remains a separate, owner-only
(`purchase.post`), revalidated, idempotent action.

## Supported columns

Header names are matched case-insensitively, ignoring punctuation/spaces
(e.g. `PTR (Rs.)`, `P.T.R`, `Tax %`). Required columns: **Product, Batch,
Expiry, Qty, PTR, MRP** (a missing required column is a recoverable `422
IMPORT_HEADERS_UNRECOGNIZED`, with `missingColumns` and `detectedColumns`).

| Canonical field | Example headers | Notes |
| --- | --- | --- |
| product | Product, Item, Description, Medicine, Name | Printed product text; mapped to the catalogue |
| supplierCode | SupplierCode, Item Code, SKU, Our Code | Supplier's own item code; matched to `supplier_products` |
| batchNo | Batch, Batch No, B.No | Required |
| expiryDate | Expiry, Exp, Exp.Date, Use By | `DD/MM/YYYY`, `DD-MM-YYYY`, `YYYY-MM-DD`; `MM/YYYY` / `YYYY-MM` = month end, `expiry_precision=month` |
| qtyUnits | Qty, Billed, Billed Qty, Quantity | Positive whole number of **paid** units |
| freeUnits | Free, FOC, Free Qty, Scheme | Non-negative whole number of free units |
| ptrPaise | PTR, Rate, Purchase Rate, Rate Rs | **Rupees**, pre-tax, per purchased unit |
| mrpPaise | MRP, MRP Rs | **Rupees**, per product pack (as printed) |
| taxRateBp | Tax%, GST, GST %, Rate% | Percent, e.g. `12` / `12%` → 1200 bp; omitted → product rule default |
| hsn | HSN, HSN Code | Omitted → product rule default |
| discountPaise | Discount, Disc, Line Discount | **Rupees**, line discount |
| lineTotalPaise | Total, Line Total, Amount, Line Amt | **Rupees**, optional; row total mismatch is flagged for review |
| unitCode | Unit, Pack | Optional; defaults to the supplier mapping's unit or the product's default purchase unit |

Money/quantity cells may be strings or numbers. Format: money columns are in
rupees (the importer converts to integer paise); tax is a percentage.

Header fields are detected from rows above the table, on the header row, or a
footer row: `Supplier` / `Supplier Name`, `Invoice No` / `Bill No` /
`Invoice Number`, `Invoice Date` / `Bill Date`, `Grand Total` / `Net Total` /
`Bill Total` / `Total`. They can also be supplied in the request (`invoiceNo`,
`invoiceDate`, `declaredTotalPaise`) or overridden on the draft.

## Per-supplier templates and product mappings

- **Product mapping:** `supplier_products` (`supplier_code`/`supplier_name` →
  `product_id`, `unit_code`) and approved `product_aliases` are matched on
  normalized exact text. There is no fuzzy strength guessing: unknown
  strength/text is `unmatched`; text matching two products is `ambiguous`.
  Both stay in the suggested draft as review lines (no `productId`) and block
  posting until mapped.
- **Column mapping:** pass `mapping: { batchNo: "Lot", expiryDate: "Use By", ptrPaise: "Rate Rs", ... }`
  (canonical field → your header label) plus `saveTemplate: true`. The mapping
  is stored in `store_settings` under `purchase.import.template.<supplierId>`
  and reused automatically on later previews for that supplier (request
  mapping > saved supplier template > auto-detected headers).

## Endpoint

`POST /api/purchases/import-preview` (permission `purchase.import`, CSRF
required for the authenticated session):

```json
{
  "supplierId": "<optional supplier id; otherwise detected from the file>",
  "filename": "demo-distributors-june.csv",
  "contentBase64": "<base64 of the CSV/XLSX bytes>",
  "mapping": { "batchNo": "Lot" },
  "saveTemplate": true,
  "invoiceNo": "IMP/2026/001",
  "invoiceDate": "2026-12-22",
  "declaredTotalPaise": 86800
}
```

Response (abridged): `filename`, `format` (`csv`|`xlsx`), `contentHash`,
`supplier`, `header`, `columns`, `mappingSource`, `rows[]` (`outcome` =
`matched|ambiguous|unmatched|error`, `productId`, `candidates`, `issues`,
`raw`, `line`), `issues[]`, `counts`, `duplicates {posted,drafts}`,
`suggestedDraft`, `canImport`, `noPosting: true`.

`contentHash` is the SHA-256 of the file bytes and becomes the draft's
`sourceFingerprint`. Re-importing the same bytes under any filename/invoice
number is flagged (`duplicates.posted`) and posting is rejected with `409
DUPLICATE_PURCHASE` (`matchedOn: "fingerprint"`). A posted purchase is also
unique by `(store, supplier, normalized invoice number)`; invoice numbers are
normalized by uppercasing and removing non-alphanumerics (`DD/2026/0042` ==
`dd 2026 0042`).

Files are limited to 5 MB / 2000 data rows. Corrupt XLSX, empty CSV, unsupported
extensions and unrecognized headers return recoverable `422` errors; the
original file is never modified and no state is written except an opt-in saved
supplier template. Preview never posts stock.

A ready-to-use synthetic template is [purchase-import-template.csv](./purchase-import-template.csv).
For the same demo products, seed supplier mappings like `DP500 → DEMO-PARA-500`
(`pack`, factor 10) and `DPVC → DEMO-VITC-500` (`pack`) before importing.
