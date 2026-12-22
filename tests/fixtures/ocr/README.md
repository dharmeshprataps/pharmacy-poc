# Synthetic OCR scan fixtures (PUR-10..12 host side)

`generate-fixtures.mjs` builds these **synthetic** scan packages (fictional
suppliers/products, 1x1 PNG placeholder image bytes):

| File | Supplier | Layout |
| --- | --- | --- |
| `synthetic-a.json` | Demo Distributors | Product / Batch / Expiry / Qty / Free / PTR / MRP / Tax% / Total; 10+2 scheme, month expiry; invoice `DD/2026/0042` |
| `synthetic-b.json` | Sample Pharma Agencies | Item / Batch No / Exp / Billed / FOC / Rate / MRP / GST% / Amount; 3 rows incl. one unmapped product; invoice `SP-7781` |
| `synthetic-c.json` | Unverified Terms Trader | Medicine / Exp. / Batch / Billed / FOC / P.T.R / MRP / GST % / Amount (different column order, ISO date + month expiry); invoice `UT-2026-118` |
| `unrecognized.json` | (none) | No table header → `received` scan with `LAYOUT_UNRECOGNIZED` |

Regenerate with `node tests/fixtures/ocr/generate-fixtures.mjs` (the JSON files
are committed so tests do not need the script).

## Scan package schema accepted by `POST /api/ocr/scans` and `POST /api/ocr/import`

```jsonc
{
  "schemaVersion": 1,
  "scanId": "stable-unique-id",           // 6-100 chars [A-Za-z0-9._:-]
  "capturedAt": "2026-12-22T08:30:00.000Z",
  "sourceChannel": "android",             // android/lan -> stored 'lan'; usb import forces 'usb'
  "supplierGuess": "Demo Distributors",   // optional; parsed "Supplier:" text wins
  "layoutId": "synthetic-a",              // optional label; parser is column-driven
  "mime": "image/png",                    // image/jpeg | image/png | image/webp
  "imageBase64": "<base64 image bytes>",  // <= 8 MB decoded
  "imageSha256": "<hex>",                 // optional; validated against decoded bytes
  "pages": [{
    "pageNumber": 1,
    "width": 1000, "height": 900,         // page pixels
    "blocks": [
      { "text": "Product", "bbox": { "x": 40, "y": 230, "w": 80, "h": 18 }, "confidence": 0.96 }
    ]
  }]
}
```

- **`bbox` is in page pixels** with a top-left origin (`x`,`y`,`w`,`h`); it is
  not normalized. `width`/`height` are the stored page image dimensions.
- `blocks` is a flat list of positioned text fragments. For table
  reconstruction each **cell should be its own block** (the parser clusters
  blocks by y-centre and assigns each cell to the nearest header-column
  x-centre). A whole table row in one block cannot be split into columns.
- Additive Android fields (`textBlocks`, `rows`, `quality`, `device`,
  `capturedAt`, `schemaVersion`, `pages[].pageNumber`, `blocks[].angle`) are
  accepted and ignored. `lines` is accepted as a one-page shorthand.
- `scanId` dedupe: same `scanId` + same content (image/pages) → same scan
  (`duplicate: true`); same `scanId` + different content → `409 SCAN_ID_CONFLICT`.
- Acknowledge: `{ scanId, status: "parsed"|"received", issues, scanRecordId, ... }`.
- `imageBase64` is stored encrypted (AES-256-GCM) as an `attachments` row with
  `kind = invoice_scan`, `ref_type = ocr_scan`, `ref_id = scanId`. The raw
  OCR content (positioned blocks, metadata, `imageSha256`, image size) is kept
  in `ocr_scans.payload_json`, but the plaintext base64 image is **redacted**
  (`imageBase64: ""`) there — the original bytes exist only in the encrypted
  attachment. Dedupe uses the retained image hash + pages.

## Reconstruction and review

`parsed_json` contains `layoutId`, `supplierName`, `invoiceNo`, `invoiceDate`,
`declaredTotalPaise`, `rows[]` and `totals`. Each row keeps the observed text
and positions (`evidence` per column, `source.blocks` with assigned column),
plus canonical fields in paise: `productText`, `batchNo`, `expiryDate` (month
end for month-only), `expiryPrecision`, `qtyUnits`, `freeUnits`, `ptrPaise`,
`mrpPaise`, `taxRateBp`, `hsn`, `discountPaise`, `lineTotalPaise`.

`POST /api/ocr/scans/:id/create-draft` maps rows through `supplier_products` +
approved `product_aliases` and creates a normal editable purchase draft
(`source = android_ocr|usb`, `source_scan_id`, `source_filename`,
`source_fingerprint = ocr:<sha256 of parsed content>`). Unmatched/ambiguous
rows remain draft lines without a product (validation blocks posting); they
are not dropped. One scan can create at most one draft; OCR never posts stock —
posting is the separate owner-only `POST /api/purchases/:id/post`.

The Android app, real camera/OCR accuracy and held-out invoice benchmarks are
separate work and remain **pending**; these fixtures only validate the host
parser/intake/draft path. See `src/server/services/ocr.ts` for the full API
contract and layout definitions.
