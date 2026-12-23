# MD-06 (#9) composition reference lookup with prescriber authorization — verification evidence

Status: implemented on branch `feat/md06-composition-lookup` (base main `2a75dcc`, ON-03 merged). Migration **v16 `composition_reference_and_rx_substitution`** is kept as the first slot in wave-2 merge order (lead-confirmed; main `3b72fb5` ends at v15); #132 will renumber its migration to v17 after #131 merges. **#9 stays In Progress** until review, conductor screen approval and merge.

Operator guide: [docs/operations/MD-06-COMPOSITION-REFERENCE.md](../operations/MD-06-COMPOSITION-REFERENCE.md).

## Environment & scope

- macOS (Darwin, arm64), Node v26.x, local SQLite, synthetic demo seed + committed synthetic MD-06 fixtures (`tests/fixtures/md06-composition/products.csv`, `lots.csv`); no real medicine/patient data, no external services.
- Adds pharmacist-only composition reference lookup and a documented prescriber-approved + pharmacist-verified Rx substitution workflow. Reuses existing product composition/strength/route/form/release fields, product classification rules, prescriptions/prescription lines, sales/H1 gates and RBAC (`rx.verify`).
- No changes to seeded demo products; fixtures are imported through the real ON-02 opening-import flow for e2e/capture and created through the catalogue API in integration tests. No new dependency.
- Migration: v16 `composition_reference_and_rx_substitution` (`rx_substitutions`; `sale_lines.substitution_id` + `substituted_for_product_id`; indexes; immutability/evidence triggers). v1–v15 untouched. Lead confirmed **v16 stays** (first in wave-2 order); #132 will renumber to v17 after this merges.

## Acceptance mapping (issue #9 / MD-06)

| Acceptance / scope | Evidence |
| --- | --- |
| Pharmacist-only reference search based on active ingredients **and** strength, route, form and release characteristics | `GET /api/composition-reference/search?productId=…|q=…` requires `rx.verify`. Unit: exact requires all six dimensions — active ingredients + per-ingredient strengths, overall strength, route, dosage form, release characteristics, **and normalised base unit** — **and a recorded per-ingredient strength for every ingredient**; strength canonicalisation (500 mg = 0.5 g; combination order-insensitive); missing composition/ingredient-strength/strength/route/form/release/base-unit never exact; ingredient names normalised. Reviewer-2 repro: composition entries omitting per-ingredient strengths while overall strength/route/form/release match are `exact:false` with `INGREDIENT_STRENGTH_MISSING`, no false “per-ingredient strengths match” reason. Architect-required base-unit repro: normalised `base_unit_label` is in the composition signature + `match_key`; tablet vs capsule/strip/missing is `exact:false` (`BASE_UNIT_MISMATCH`, near miss), base unit is a blocker, and the sale gate re-validates it; pack size may differ when base unit is equal. Integration: pharmacist 200; owner (no clinical authority), cashier, stock, accountant → 403; anonymous 401; `q` search, includeNear=0, bad input 400, unknown product 404; read-only (products/rules/stock/sales/prescriptions/substitutions unchanged). E2E: pharmacist nav shows Composition lookup; cashier nav hides it and direct URL is refused. |
| Show why a variant matched | Every exact candidate carries six `match.matchReasons` (active ingredients + per-ingredient strengths; overall strength; route; dosage form; release; base unit). Unit asserts exact reasons; integration asserts all six; UI renders the reason chips on the match card and substitution evidence; e2e asserts “Why it matched” + ingredient/release reasons. |
| Different strength or release formulation returns **no exact matching reference** (near miss with reason) | Unit: 650 mg vs 500 mg → not exact, near, `STRENGTH_MISMATCH` + `INGREDIENTS_OR_STRENGTH_MISMATCH`; Extended Release vs Immediate → not exact, near, `RELEASE_TYPE_MISMATCH`; Capsule / Rectal similarly. Integration: exact ids exclude 650 mg, XR, Capsule, Rectal; near list contains each with the mismatch; different active ingredient is neither. E2E: search XR source → `No exact composition reference match`, 0 exact, near table shows `RELEASE_TYPE_MISMATCH`; 650 mg source → 0 exact, `STRENGTH_MISMATCH`; no request action. Screens: `md06-reference-no-exact-release-1366`, `md06-reference-no-exact-strength-1366`. |
| Enable availability/price comparison **without automatically swapping** a prescription product | Reference candidates include eligible saleable base units, lot count, nearest expiry, lot MRP range and derived MRP per base; source availability/price shown alongside. Integration: source 100 base @ ₹80 vs exact alt 50 base @ ₹85; lookup writes nothing; no substitution/sale/stock/product change; e2e asserts stock/price comparison and still “No substitution requests for this prescription yet” before explicit request; UI requires explicit Review → Request; no auto-swap. |
| Require documented prescriber approval **and** pharmacist verification for any permitted Rx replacement; store original request + chosen product | Two separate state transitions: `POST …/:id/prescriber-approval` (method, required reference, required approved-at time, notes; recorded-by) then `POST …/:id/verify` (`rx.verify`; re-validates current composition/rules). Request stores immutable snapshots of original product + chosen replacement, requester/time/reason, match key + basis. Integration covers approval validation (invalid method/reference/time, future, before Rx date; cashier/stock 403), verify-before-approval 409, replay idempotency, approval change refused. Migration tests cover `rx_substitutions` identity/terminal immutability and no-delete. |
| Attempt Rx substitution absent prescriber approval → block dispense | Integration: (a) no request → `409 RX_SUBSTITUTION_NOT_APPROVED` reason `NO_SUBSTITUTION_REQUEST`; (b) request only → `PRESCRIBER_APPROVAL_MISSING`; (c) prescriber approved but not pharmacist-verified → `PHARMACIST_VERIFICATION_MISSING`; (d) rejected → `SUBSTITUTION_REJECTED`. In each case no sale, no stock movement and prescription line remains unfulfilled. E2E: cashier replacement attempt before approval → 409 `RX_SUBSTITUTION_NOT_APPROVED` + no sales; after approval UI shows verification still required. |
| With documented approval + matching verified product, retain references on prescription and invoice | Integration happy path: after approval + separate verification, sale for exact alt succeeds; sale line carries `substitution_id` + `substituted_for_product_id`; invoice `getSale` line has invoice-safe substitution evidence (original product, approval method/reference/time, verification, substitution id) and prescription reference; `GET /api/prescriptions/:id` has `substitutions` (original request/chosen product, reason, match basis, approval, verification, dispense refs incl. invoice no + qty) while the line keeps original product id and remaining qty; second dispense retains same ref on second invoice; audit `rx_substitution.dispensed`. E2E covers the UI invoice block and prescription evidence section + link. Screens: `md06-invoice-substitution-reference-1366`, `md06-prescription-substitution-evidence-1366`, `md06-prescription-substitution-card-1366`, `md06-prescription-substitution-evidence-1024`. |
| Do not regress H / H1 / X | Existing `tests/integration/prescriptions.test.ts` (6) + `sales.test.ts` (17) pass unchanged. New MD-06 H1 integration: H1 source + same-composition H1 replacement only dispenses via verified substitution; H1 register row logs the chosen replacement drug + strength + original `prescription_ref`; H1 register remains append-only; X/NDPS exact references are not substitutable (`SCHEDULE_UNSUPPORTED`) and direct X/NDPS sale remains `PRODUCT_BLOCKED` with existing `SCHEDULE_X_UNSUPPORTED` / `NDPS_UNSUPPORTED`. |
| Durable atomic writes, audit, retry | Substitution request/approval/verify/reject run in `withImmediate` transactions with state-guarded UPDATE … WHERE status checks and audit events; immutable evidence triggers. Duplicate active request → 409 with existing id (no duplicate); identical approval/verify/reject replay returns existing view with no extra audit; sale remains idempotent (existing suite). |
| Migration + upgrade behaviour | Contiguous v1–v16 list; fresh apply; v5→v16, v11→v16, v12→v16, v14→v16, **v15→v16** in-place upgrades preserve prior rows/timestamps; v16 adds table/indexes/triggers/sale-line columns; v15→v16 test exercises requested→prescriber_approved→verified transitions, identity-blocked update, terminal update blocked, no-delete; backup schema version 16; all pass. |
| Synthetic fixtures only; configurable restrictions; no legal claims | `tests/fixtures/md06-composition/` is entirely synthetic; integration creates `MD06-*` products via API with synthetic composition labels; docs and UI state synthetic POC/no real-drug legal claims. Restrictions are store product rules/schedules, not hard-coded real drug names. |
| UI | New pharmacist-only `/composition-reference` workspace (search, source + exact/near comparison, availability/price, Rx context, request, prescriber-approval form, separate verify, reject, evidence timeline); prescription detail gains substitution link + evidence section; invoice detail gains a substitution reference block. 14 real captures + manifest pending conductor approval (see below). |

## Commands and results at this head

| Check | Command | Result |
| --- | --- | --- |
| Typecheck | `npm run typecheck` | clean |
| Build | `npm run build` | Vite client + `dist/server.mjs` built |
| Unit — composition matching / blockers | `npx vitest run tests/unit/composition-reference.test.ts` | **10 passed** |
| Integration — MD-06 lookup, workflow, gate, H1/X, rejection/retry/immutability | `npx vitest run tests/integration/composition-reference.test.ts` | **4 passed** (large scenario suites: lookup exact/near/RBAC/read-only; full substitution + sale + references; H1/X/NDPS; rejection/retry/triggers) |
| Migration/backup | `npx vitest run tests/unit/migrations.test.ts tests/integration/migrations.test.ts tests/integration/backup.test.ts` | **20 passed** (11 unit + 6 integration + 3 backup) |
| Existing Rx + POS regressions | `npx vitest run tests/integration/prescriptions.test.ts tests/integration/sales.test.ts` | **23 passed** (6 + 17) |
| Full vitest (`--maxWorkers=4`) | `npx vitest run --maxWorkers=4` | 50/52 files, **474/477 passed**; the only failures were unrelated shared-host transients in `accounting.test.ts` (HTTP parse error) and `backup-scheduler.test.ts` (ETIMEDOUT). Immediate isolated rerun of those two files: **15/15 passed**. No MD-06/migration/Rx/POS assertion failed. |
| Full vitest serial | `npx vitest run --maxWorkers=1` | see result note below |
| Playwright — MD-06 journey | `npx playwright test tests/e2e/ui-zz-md06-composition.spec.ts --reporter=line` | **1 passed** (browser journey; owner import → Rx → pharmacist verify → cashier blocked → pharmacist lookup/request/approve/verify → cashier sale/invoice → pharmacist prescription evidence → deep link) |
| Playwright — full | `npx playwright test` | see result note below |
| Screenshot capture | `node scripts/capture-ui-md06-composition.mjs --base-url http://127.0.0.1:4555 --out docs/agent-ops/screens/pr-<N>` | 14 real captures at the capture head; manifest generated via `node scripts/agent-screens.mjs manifest --pr <N> --dir …`; conductor approval pending |

> Full-suite note: the shared host runs other agents' suites concurrently. The `--maxWorkers=4` run showed two unrelated transient files failing by socket/parse/timeout; both passed immediately in isolation and none of the MD-06, migration, prescription, sales, backup or catalog suites failed. A serial full run and the full Playwright run are recorded at the final PR head in the PR comment; CI `verify` is authoritative.

## New tests added

- `tests/unit/composition-reference.test.ts` (13): ingredient/composition parsing and normalisation; strength canonicalisation (g/mg/mcg, combinations order-insensitive); exact vs strength/release/form/route mismatches; missing data never exact; different ingredient neither exact nor near; stable signature; substitution blocker matrix (archived, unverified, X/NDPS, schedule/rx mismatch, non-exact, same product).
- `tests/integration/composition-reference.test.ts` (5):
  1. Reference lookup: exact vs near sets, match reasons, mismatch reasons/values, stock/MRP comparison, blockers, counts, `q` search/grouping, includeNear, RBAC (strict pharmacist-only; owner excluded), invalid inputs, read-only/no auto-swap, no cost leakage.
  2. Substitution workflow + sale gate: no-request block, non-equivalent/same-product refusals, request snapshot evidence, duplicate active guard, requested block, verify-too-early, approval validation, approval replay/idempotency and change refusal, separate verification, sale success + refs on sale/invoice/prescription, second invoice ref, fulfilled/remaining quantity, stock movement only on chosen product, audit dispense, verified/rejected immutability.
  3. H1/X/NDPS: H1 exact alt permitted while X/NDPS alt blocked in reference and substitution request, X/NDPS sale still blocked by existing gate, no H1 row before approval, H1 register logs chosen replacement + original Rx ref, H1 register append-only, prescription retains original H1 product + substitution/dispense refs.
  4. Rejection/retry + DB evidence: reject reason validation/RBAC, rejected block at sale, idempotent replay, terminal/identity/delete triggers, fresh request after rejection, retry completion with both rows retained, rejected row has no dispense while verified retry has one.
- Migration tests updated for v16 + dedicated v15→v16 upgrade test; backup schema assertion updated.
- Approval-chronology test (5th integration it): future approval at verify refused `APPROVAL_AFTER_VERIFICATION` without audit/verified state; corrected approval verifies; a verified row with approval later than verification is blocked at sale (`RX_SUBSTITUTION_NOT_APPROVED` / `SUBSTITUTION_NO_LONGER_VALID`, no sale/fulfilment).
- `tests/e2e/ui-zz-md06-composition.spec.ts` — full browser journey using committed synthetic fixture CSVs imported via ON-02; covers exact/near acceptance 1, RBAC, blocked sale, request/approval/verify UI, invoice reference, prescription evidence, and navigation back to reference with Rx context.
- `tests/fixtures/md06-composition/{products,lots}.csv` + README (synthetic, template-compatible).

## Screens (pending conductor approval)

Directory: `docs/agent-ops/screens/pr-<N>/` (manifest `manifest.json`, 14 PNGs + `screens.json`). Capture command and per-screen notes are in `screens.json`; evidence is synthetic only. Planned coverage:

- `md06-reference-exact-1366` — source + exact alt with all match reasons, availability/price, permitted.
- `md06-reference-near-1366` — near misses with mismatch reasons; unverified exact shown reference-only.
- `md06-reference-exact-1024` — 1024 responsive reference view.
- `md06-reference-no-exact-release-1366` — Extended Release source → no exact, `RELEASE_TYPE_MISMATCH` near miss.
- `md06-reference-no-exact-strength-1366` — 650 mg source → no exact, `STRENGTH_MISMATCH` near miss.
- `md06-substitution-requested-1366` — request created, pending approval.
- `md06-substitution-approval-form-1366` — documented prescriber approval form.
- `md06-substitution-prescriber-approved-1366` — approval recorded; verification still required.
- `md06-substitution-verified-1366` — pharmacist verified; dispense guidance, full evidence timeline.
- `md06-invoice-substitution-reference-1366` — invoice line substitution reference + Rx reference.
- `md06-prescription-substitution-evidence-1366` — prescription line, remaining qty, section header + evidence.
- `md06-prescription-substitution-card-1366` — full retained evidence card + invoice reference + reopen action.
- `md06-prescription-substitution-evidence-1024` — 1024 responsive evidence.
- `md06-cashier-restricted-1366` — RBAC restricted state for cashier; nav hidden.

## Known gaps / notes for reviewers

- Migration v16 is kept as the first wave-2 slot per lead; #132 will renumber its migration to v17 after #131 merges. Main `3b72fb5` (#130 labels + audit) is merged in; labels nav/routes/styles are preserved alongside MD-06.
- No auto-contact with prescriber; approval is manual documentation. Same pharmacist can request/approve/verify (no two-pharmacist dual control required by #9).
- Invoice detail (API/UI) retains the substitution reference; the thermal/A4 receipt print path was not changed (invoice detail is the retained invoice evidence). H1 register records the dispensed replacement; original prescribed product is retained on prescription/invoice, not duplicated as a new H1 column.
- Price comparison is lot MRP-based, not a discounted checkout quote.
- Full vitest shared-host transient failures noted above; isolated reruns and CI are authoritative. Full Playwright and serial vitest results are recorded in the PR.
