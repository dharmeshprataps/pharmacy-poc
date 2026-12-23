# MD-06 — Composition reference lookup & Rx substitution

Operator guide for the pharmacist-only composition reference workspace at **Operations → Composition lookup** (`/composition-reference`).

> POC / synthetic-data note: compositions, strengths, schedules, prices and availability in this workspace come from the local store catalogue and synthetic fixtures. The workspace implements configured rules; it does not make real-drug legal or clinical claims.

## Who can use it

- **Pharmacist (`rx.verify`)** — can search references, request a substitution, document prescriber approval, verify/reject a substitution, and read the retained evidence on the prescription. The composition lookup navigation entry appears only for `rx.verify`.
- **Owner** — owner baseline does **not** include clinical `rx.verify`. The owner can manage the catalogue/products but does not get the composition reference workspace unless the owner account also holds the pharmacist role. This preserves the clinical-authority boundary used for prescription verification (RX-02).
- **Cashier / stock / accountant** — no reference search or substitution workflow. A cashier attempting to bill a same-composition replacement without an approved, verified substitution gets `409 RX_SUBSTITUTION_NOT_APPROVED` and no sale/stock/fulfilment change.

The API enforces the same rules: all `/api/composition-reference/*` endpoints require `rx.verify`; the reference lookup is read-only.

## What counts as an exact reference

Exact matches require **all** of the following:

1. Equivalent active ingredients **and per-ingredient strengths** (the full multiset; order-insensitive). **Every active ingredient must carry a recorded strength on both products** — a missing per-ingredient strength is never exact (`INGREDIENT_STRENGTH_MISSING`), even if the overall strength label matches.
2. Equivalent overall strength (e.g. `500 mg` equals `0.5 g`; `5 mg / 500 mg` equals `500 mg / 5 mg`).
3. Equivalent route.
4. Equivalent dosage form.
5. Equivalent release characteristics (`Immediate`, `Extended Release`, etc.).
6. Equivalent **base unit label** (`tablet`, `capsule`, `strip`, …; both recorded and normalised). Authorised quantity is expressed in base units (`qty_base`); a product whose base unit differs is **not an exact match** (`BASE_UNIT_MISMATCH`), because 1 strip must never consume 1 tablet of authorisation. Pack size may differ when the base unit is the same.

The normalised base unit is part of the **exact signature and `match_key`** — changing tablet → capsule/strip, or omitting the base unit, creates a different equivalence class. Ingredient names are compared case/punctuation-insensitively. Strength tokens are canonicalised (g → mg, mcg/µg/µg/ug → mg; combination tokens sorted). Missing composition, per-ingredient strength, overall strength, route, form, release or base unit is **never** treated as an exact match.

**Near misses** (same ingredient names, but different strength, route, form, release or base unit) are shown separately with the mismatch reason (for example `STRENGTH_MISMATCH`, `RELEASE_TYPE_MISMATCH`, `DOSAGE_FORM_MISMATCH`, `ROUTE_MISMATCH`, `BASE_UNIT_MISMATCH`) and source → candidate values. Near matches are never substitution-eligible. A different active ingredient is neither an exact nor a near match.

The lookup also shows why a match is exact (six match reasons: active ingredients + per-ingredient strengths, overall strength, route, dosage form, release characteristics, base unit) so the pharmacist can see the basis rather than relying on a score.

## Availability and price comparison

Each reference card shows:

- Eligible **saleable** base units and lot count (computed from the normal FEFO pool, so expired, recalled, quarantined and open-temperature-excursion lots are excluded), plus nearest expiry.
- The saleable-lot **MRP range** for the product pack and a derived MRP per base unit (e.g. ₹85.00 per strip of 10 → ₹8.50 per tablet).
- The source product's stock and MRP beside it for comparison.

This is a comparison aid, not a quote: it does not apply discounts, tax or actual lot allocation, and no price or stock is changed by a lookup. The MRP shown is the lot MRP snapshot; checkout pricing remains authoritative.

## Permitted replacement rules

Even an exact match is shown as **Reference only** unless all of these hold:

- Candidate is active (not archived).
- Candidate classification is verified and is not `unverified`.
- Candidate schedule is not `x` or `ndps` (controlled schedules are not substitutable in this POC).
- Source/ prescribed product classification is verified and not `x`/`ndps`.
- Candidate schedule equals the prescribed product schedule, and prescription-required status is preserved.
- Candidate is not the same product as the source.
- Candidate **base unit label** matches the prescribed product (both recorded and normalised). Authorised quantity is in base units (`qty_base`); an exact tablet alternative whose base unit is `strip` is reference-only (`BASE_UNIT_MISMATCH`) so 1 strip can never consume 1 tablet of authorization.

Blockers are shown on the card with stable codes (`ARCHIVED`, `CLASSIFICATION_UNVERIFIED`, `SCHEDULE_UNSUPPORTED`, `SOURCE_SCHEDULE_UNSUPPORTED`, `SCHEDULE_MISMATCH`, `PRESCRIPTION_REQUIREMENT_MISMATCH`, `BASE_UNIT_MISMATCH`, `NOT_EXACT_MATCH`, `SAME_PRODUCT`). Preserving schedule also keeps Schedule H1 register behaviour: an H1 replacement must remain H1.

## Workflow

Open the workspace from a prescription line (**Prescriptions → Open → “Composition reference & substitution”**) or choose a prescription + matched line directly on `/composition-reference`. Reference comparison works without a prescription; the “Request substitution” action needs a matched line.

1. **Request** — pick a permitted exact match and choose **Request substitution** (optional reason). The system stores an immutable snapshot of:
   - the original request: prescription, line, original product snapshot, requester, time, reason;
   - the chosen replacement product snapshot;
   - the exact match key and the six match reasons.
   Only one active (`requested` / `prescriber_approved` / `verified`) request is allowed for a prescription line + replacement. A rejected request can be followed by a fresh request.
2. **Documented prescriber approval** — record:
   - method (`phone`, `whatsapp`, `sms`, `email`, `in_person`, `written`, `other`);
   - a verifiable reference (call log / message / written note; required);
   - when the prescriber approved (required; must be a real time, not more than 5 minutes in the future at capture, not before the prescription date, and **not later than the pharmacist verification time**);
   - optional notes, plus the recording pharmacist/time.
   This step does **not** authorize dispensing; it only documents the prescriber's approval. Replaying identical evidence is idempotent; changing recorded evidence after approval is refused (reject and re-request if it was wrong).
3. **Pharmacist verification** — a separate explicit action by a holder of `rx.verify`, with an optional verification note. At verification time the system re-checks the current product composition, base unit and replacement rules; if a product changed or was archived in the meantime, verification is blocked (`COMPOSITION_NOT_EQUIVALENT` / `REPLACEMENT_NOT_PERMITTED`). **Approval chronology is enforced:** `approvedAt` must be a valid time not later than the verification time (a later/future approval is refused with `APPROVAL_AFTER_VERIFICATION`), and the same `approvedAt <= verifiedAt` check is repeated at the sale gate. The same pharmacist may perform both steps in a single-pharmacist store; both acts are separately audited. Verification is idempotent.
4. **Dispense** — Counter billing may now sell the chosen replacement against the original prescription. No automatic swap occurs: the cashier selects the replacement product and the prescription as usual, and the server matches the verified substitution.
5. **Reject / cancel** — pending requests can be rejected with a required reason. Rejected evidence is retained and immutable. A verified substitution cannot be rejected; it is evidence. There is **no cancel endpoint/action**; `cancelled` is a reserved status only (pending requests are rejected, not cancelled).

## Prescription & invoice references

- The original prescribed prescription line is **not rewritten**. Its `product_id` remains the prescribed product; fulfilment/remaining quantity is consumed by the substituted dispense.
- `sale_lines.substitution_id` and `sale_lines.substituted_for_product_id` record the substitution and original product on the invoice line.
- Prescription detail (full record, `rx.read`) includes `substitutions` — original/chosen product snapshots, match reasons, reason, prescriber approval evidence, verification, rejection and the dispense references (invoice number, sale id, line id, quantity). Each line also carries its substitutions and a link back to the composition workspace.
- Invoice detail (`GET /api/sales/:id`, cashier-readable) includes a `substitution` object on the substituted line: substitution id, original product name/strength/SKU, chosen replacement, prescriber approval method/reference/time, verification time and verifier name. It deliberately does **not** add patient/prescriber PII to the invoice; the existing prescription reference remains the invoice's Rx identifier.
- H1 register (`h1_register`) logs the product actually dispensed (the chosen replacement) with its strength and the original prescription reference. The original prescribed drug remains on the prescription and invoice substitution reference.
- Audit events: `rx_substitution.requested`, `.prescriber_approved`, `.verified`, `.rejected`, `.dispensed` (with sale/invoice ids), plus existing prescription/sale audits.

## Sale-gate errors

A replacement product can only be dispensed with a **verified** substitution for that prescription and replacement. Before that, the sale gate returns **`409 RX_SUBSTITUTION_NOT_APPROVED`** with details, and does not create a sale, consume stock, or consume the prescription line:

| Situation | `details.reason` | Notes |
| --- | --- | --- |
| No substitution request exists for this exact-composition alternative | `NO_SUBSTITUTION_REQUEST` | `requiredSteps` lists request → prescriber approval → pharmacist verification |
| Request exists but prescriber approval not documented | `PRESCRIBER_APPROVAL_MISSING` | also returned when the request is rejected via `SUBSTITUTION_REJECTED` |
| Prescriber approval exists but pharmacist verification is missing | `PHARMACIST_VERIFICATION_MISSING` | |
| Latest request was rejected | `SUBSTITUTION_REJECTED` | a fresh request can be made |
| Verified substitution is no longer valid (composition/classification/schedule changed) | `SUBSTITUTION_NO_LONGER_VALID` | includes blocker codes |

Other protections:

- Exact prescribed-product dispensing is unchanged (no substitution reference).
- Missing/unverified prescription, unverified prescription line, mismatch and quantity/refill rules keep their existing codes (`RX_REQUIRED`, `RX_VERIFICATION_REQUIRED`, `RX_LINE_MISMATCH`, `RX_QUANTITY_EXCEEDED`).
- Schedule X/NDPS remain blocked by the existing `PRODUCT_BLOCKED` gate (`SCHEDULE_X_UNSUPPORTED` / `NDPS_UNSUPPORTED`).
- A verified substitution is re-validated at sale time: current composition, base unit and match-key basis must still be an exact match, both products' schedule/prescription behaviour must still match, and approval evidence must be present with `approvedAt <= verifiedAt`. If the replacement's effective rule changed so it no longer requires a prescription, the presence of a verified substitution still forces the line through the Rx gate.
- H1 lines under a verified H1 substitution create the H1 register row exactly as a normal H1 sale (chosen replacement, original Rx reference).

## Data model & evidence immutability (migration v16)

> **Migration slot:** this branch adds **v16 `composition_reference_and_rx_substitution`** after v15 (ON-03). The lead confirmed v16 is kept as the first wave-2 slot; #132 will renumber its migration to v17 after #131 merges.

- `rx_substitutions` — one row per request: `prescription_id`, `prescription_line_id`, original/replacement product ids, status (`requested`, `prescriber_approved`, `verified`, `rejected`, `cancelled`), reason, `match_key`, `match_basis_json`, immutable original/replacement product snapshot JSON, requester/time, prescriber approval evidence, verifier/time/note, rejection evidence.
- Partial unique index `uq_rx_substitutions_active` on `(store_id, prescription_line_id, replacement_product_id)` for active statuses.
- `sale_lines` additive columns `substitution_id` (FK `rx_substitutions`) and `substituted_for_product_id` (FK `products`), indexed.
- DB triggers: terminal (`verified`/`rejected`/`cancelled`) rows cannot be updated; identity fields (Rx/line/products/match key/basis/snapshots/requester/time) cannot be rewritten even while pending; no row can be deleted. Original request and chosen-product evidence therefore survives invoice/prescription references.
- Retry behaviour: request returns `409 SUBSTITUTION_EXISTS` with the existing substitution id (no duplicate row); identical prescriber-approval replay / verification replay / rejection replay returns the existing view without a second audit row; sale posting remains idempotent via its existing idempotency key.

## Out of scope / limitations

- **Operator-recorded authenticity boundary:** prescriber approval is evidence as recorded by the pharmacist (method, reference, time, notes). The system cannot independently authenticate the phone call, message or signature; a responsible pharmacist must ensure the reference is real and verifiable. The audit trail records who entered what and when, not the authenticity of the underlying conversation.
- **Same-pharmacist gap:** the request, prescriber-approval capture and pharmacist verification may be performed by the same pharmacist (single-pharmacist store supported). There is no two-person dual-control requirement in this POC; all three acts are separately audited. This is a known limitation, not a claim of independent second-person review.
- **No cancel action:** pending requests can be rejected with a reason; `cancelled` is a reserved status with no endpoint. Rejected evidence is retained and immutable.
- No automatic product substitution, no automatic prescriber contact, no e-prescribing integration; approval is captured manually with evidence.
- No substitution for Schedule X / NDPS; schedules must be preserved.
- Strength canonicalisation handles the common mass/volume/percentage/IU tokens and `/` or `+` combinations; unusual free-text strengths (e.g. `10 units/mL` outside these units) simply compare as normalised text and are conservative.
- Price comparison uses lot MRP, not a discounted quote or negotiated price; checkout pricing remains authoritative.
- The H1 register keeps the dispensed replacement drug + original prescription reference; it does **not** add a second "original drug" column. The original prescribed drug is retained on the prescription line and invoice substitution reference; H1 register rows themselves only carry the dispensed replacement drug name/strength + original `prescription_ref`.
- Prescriber approval and pharmacist verification can be performed by the same pharmacist; there is no two-pharmacist dual-control requirement in this POC.
- Screens and the e2e journey use synthetic fixtures only (see `tests/fixtures/md06-composition/`).
