# ON-03 legacy ERP migration fixtures (synthetic only)

All files are synthetic and vendor-neutral; no real supplier, customer, product, invoice or GSTIN data is present.

- `legacy-erp-*.csv` + `expected-totals.json` — a complete synthetic legacy ERP export for the `legacy-erp-export` preset. It includes:
  - two new product variants (`ERP-P-001`, `ERP-P-002`) with multiple lots (pack and box conversions, day and month expiry),
  - a lot referencing an **unmatched legacy product alias** `ERP-P-EXIST` (intended mapping → existing SKU `DEMO-PARA-500`),
  - one new supplier (`ERP-V-001`) and customer (`ERP-C-001`), plus opening balances referencing **unmatched legacy party aliases** `ERP-V-EXIST` (→ existing `SUP-01`) and `ERP-C-EXIST` (→ existing Demo Customer `9000000101`),
  - a customer advance (`-100.00`) alongside positive dues.
  `expected-totals.json` holds the legacy cutover trial-balance controls: opening stock valuation 241500 paise (₹2,415.00), customer dues 270000 paise (₹2,700.00), supplier dues 1330000 paise (₹13,300.00), opening stock 410 base units, customer advances 10000 paise.
- `chemist-suite-products.csv` — a second synthetic layout for the `legacy-chemist-suite` preset.
- `custom-products.csv` — arbitrary headers that match no preset; used to prove editable per-file field mapping (`columnMap`).

Expected dry-run mapping before the source-ID mapping step: `LEG-LOT-5` is `UNMATCHED_PRODUCT`; `LEG-BAL-3` / `LEG-BAL-4` are `UNMATCHED_PARTY`. Map product `ERP-P-EXIST` → `DEMO-PARA-500` (SKU), supplier `ERP-V-EXIST` → `SUP-01` (code), customer `ERP-C-EXIST` → `9000000101` (phone) and the totals above match exactly.
