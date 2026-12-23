# MD-06 composition reference — synthetic fixtures

These CSV files match the ON-02 opening-import templates (`products`, `opening_lots`) and are
**entirely synthetic** (invented names, ingredient labels, batches, prices and stock). They make no
real-drug clinical or legal claims and are safe to reset/re-import in a local POC database.

- `products.csv` — exact same-composition alternative (`E2E-MD06-PARA-500-ALT`), plus near misses
  with a different strength (650 mg), release formulation (Extended Release) or dosage form
  (Capsule), plus an exact-but-classification-unverified variant.
- `lots.csv` — opening lots with different stock quantities/MRPs so the reference lookup's
  availability and price comparison is visible (source ₹80 / 100 base vs alt ₹85 / 50 base).

Used by `tests/e2e/ui-zz-md06-composition.spec.ts` and
`scripts/capture-ui-md06-composition.mjs`. Imported only into the local demo/test store.
