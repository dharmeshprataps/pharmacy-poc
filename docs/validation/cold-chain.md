# Cold-chain validation — INV-08 (#17)

**Suite:** `tests/integration/coldchain.test.ts` (9 tests)
**UI journey:** `tests/e2e/ui-cold-chain.spec.ts` (1 Playwright test, seeded demo)
**Requirement:** INV-08 — cold-storage location, temperature log and excursion quarantine.
**Prerequisites used:** INV-02 stock states/quarantine gate, MD-02 effective-dated `product_rules.storage_class`.
**Fixtures:** seeded demo store + synthetic test products created through the shared
`tests/integration/sales-fixtures.ts` helpers (`createTestProduct`, storage class set by test SQL);
synthetic readings in milli-degrees Celsius. Every write goes through the real HTTP routes/services;
SQL is used only to read append-only ledger/audit rows and to set up the product storage class.

Run:

```bash
npx vitest run tests/integration/coldchain.test.ts
npx playwright test tests/e2e/ui-cold-chain.spec.ts   # needs a fresh build + seeded demo
npx vitest run            # full suite
```

## Acceptance outcomes

> **Required outcome:** A failed storage check creates a quarantine action and review record.

An out-of-range reading (`temp < min || temp > max`) writes the `temperature_logs` row, opens a
`temperature_excursions` row with `status='pending_review'`, and moves every affected lot's saleable
quantity to `quarantined` through the existing INV-02 transition (`saleable → quarantined`, one
movement group, `source_type='temperature_excursion'`). It writes `coldchain.excursion.detected` and
`inventory.lot.cold_quarantined` audit rows plus append-only `temperature_excursion_events`
(`detected`, `lot_quarantined`). Quarantined stock is excluded by the sale eligibility gate: a normal
`POST /api/sales` is refused with `409 INSUFFICIENT_STOCK` and no invoice/movement is created. The
log, excursion, quarantine, events and audit commit or roll back atomically.

An in-range reading (`min <= temp <= max`, inclusive) records the log with its operator, observed
time, sensor ID, source and limit snapshot; it creates no excursion and no stock movement.

## What is covered

| Scenario / criterion | Test evidence (`coldchain.test.ts`) |
| --- | --- |
| **1. Record value within approved limits — no excursion** | In-range 5.2 °C plus the inclusive boundaries 2.0 °C and 8.0 °C record logs with location, observed time, session operator, required sensor ID, source and limit snapshot; zero excursions and zero stock movements; stock unchanged. The dated list is filterable by location/date and readable by all `inventory.read` roles. RBAC: stock clerk/pharmacist/owner can record; cashier/accountant get 403. |
| **2. Out-of-range reading → quarantine affected lots pending review** | 12.4 °C at a 2.0–8.0 °C location opens a `pending_review` excursion (`deviationMilliC 4400`) and quarantines the cold-class lot (saleable 40 → quarantined 40) while a room-class lot stays saleable. A normal sale of the quarantined lot is refused (`INSUFFICIENT_STOCK`), no sale row or movement appears. Audit + `detected`/`lot_quarantined` events exist. Pending list/summary show the review and 40 quarantined units. |
| **3. Missing sensor/location metadata rejected; correction history retained** | No/blank `sensorId` (`VALIDATION_ERROR`), no location (`LOCATION_REQUIRED`), unknown location (404), bad timestamp (`INVALID_TIMESTAMP`), future timestamp (`OBSERVED_AT_IN_FUTURE`), non-integer and out-of-range temperature (`VALIDATION_ERROR` / `INVALID_TEMPERATURE`) and unknown source are all rejected with zero log/excursion/movement side effects. Correcting a 5.2 °C reading to 12.4 °C retains the original as `superseded` with `supersededByLogId` and inserts a `recorded` correction row (`correctsLogId`, `correctionReason`); the corrected out-of-range value opens a new excursion. Correcting the same log again → `409 LOG_ALREADY_CORRECTED`. Correcting an out-of-range reading to 5.0 °C records the correction and `log_corrected` history event but **does not** release the existing quarantine or resolve the excursion — a pharmacist must still disposition and close it. |
| **4. Dispositions & return flow** | `released_saleable` moves the excursion quarantined qty `quarantined → saleable` (audited, movement type `cold_excursion_release`); the lot is saleable again and a normal sale succeeds. `disposed` moves it `quarantined → disposed` and a sale stays refused. `supplier_return` records the disposition and leaves stock `quarantined` for the existing EXP-02 supplier-return flow — no movement to saleable/returned; the sale remains refused. |
| **5. Resolution with action owner, disposition and reason history** | Pending review cannot be closed without dispositioning pending lots (`409 PENDING_LOT_DISPOSITIONS`). The pharmacist sets the action owner (only an active store user with `inventory.temperature.review`; cashier rejected `INVALID_OWNER`), adds a dated note, then `resolve`s with a reason. Events record `detected → lot_quarantined → assigned → note → lot_disposition → resolved`; audit records `coldchain.excursion.resolved`. Resolved status, disposition, reason, resolver and timestamps are persisted. Repeat identical resolve/disposition is idempotent (`duplicate: true`, no extra movement/audit/event); conflicting repeats → `409 EXCURSION_ALREADY_RESOLVED` / `LOT_ALREADY_DISPOSITIONED`. An excursion with no pending lots can be closed with `no_affected_lots`. |
| **6. Explicit-lot assignment vs storage-class fallback** | `PATCH /inventory/lots/:id/storage-location` assigns metadata only (no movement/qty change, audited). A room-class lot explicitly assigned to the cold location becomes affected; a cold-class lot explicitly moved to a second location is excluded from the first location's excursion. Location previews reflect affected lots. Clearing the assignment returns the lot to class fallback; non-managers get 403; unknown location 404; inactive location 409. |
| **7. Sensor import (bulk)** | `POST /temperature-logs/import` validates and applies all readings atomically: one row missing `sensorId` rejects the whole batch with zero logs. A valid 3-row logger batch records `source='sensor_import'` logs with `externalRef`s and one out-of-range excursion/quarantine. Replaying the same batch creates no logs/excursions/movements (`created: 0, duplicates: 3`). Reusing an `externalRef` with a different reading → `409 DUPLICATE_EXTERNAL_REF`. Cashier → 403. |
| **8. Limits snapshot + location lifecycle** | Location creation validates unique code (case-normalised), range (`INVALID_TEMPERATURE_RANGE`), and permissions (owner/stock clerk/pharmacist allowed; cashier 403); updates are audited. Tightening the approved range from 2–8 °C to 2–4 °C leaves the earlier 5.2 °C log `inRange: true` with its 2–8 snapshot, while a new 5.2 °C log is an excursion against 2–4. Deactivating a location blocks new readings and new lot assignments (`LOCATION_INACTIVE`); an existing review remains resolvable after reactivation. |
| **9. Rollback + concurrency** | An injected failure on the `coldchain.excursion.detected` audit insert (after the log, excursion, quarantine movement and per-lot rows were written) rolls all of them back — no log/excursion/event/movement/audit persists and saleable qty is untouched; retry succeeds and quarantines once. Two concurrent out-of-range readings serialise: the lot is quarantined exactly once (one `inventory.lot.cold_quarantined` audit), one review carries the 15-unit affected snapshot and the second has zero affected lots; the zero-lot review closes explicitly as `no_affected_lots`. |

Playwright `ui-cold-chain.spec.ts` covers the normal workflow through the `/cold-chain` screen:
invalid range rejected in the UI; location configured; saleable demo lot assigned; in-range reading
(no excursion); out-of-range reading → pending review + quarantined lot; stock clerk sees no review
actions; in-range reading corrected with original retained as Superseded + Correction; pharmacist
claims action owner, adds note, releases the lot to saleable and closes the review (history shows
all six event types); correction history survives reload; cashier gets the read-only page.

## Key invariants asserted

- `saleable + quarantined + disposed + other states` reconcile after every transition; a state
  transfer is two rows in one `movement_group_id` and each state bucket stays non-negative.
- No movement ever goes directly from `quarantined` to `saleable` except an explicit pharmacist/owner
  `released_saleable` disposition (audited); `supplier_return` never writes a saleable movement.
- A failed storage check always creates a review record even when no saleable lots are affected
  (`affectedLotCount: 0`, `pending_review`, closable as `no_affected_lots`).
- Reading limits are snapshotted per log (`min_temp_milli_c`, `max_temp_milli_c`), so limit edits do
  not rewrite historical in-range/excursion results; each excursion snapshots its own limits too.
- Audit actions: `coldchain.location.created|updated`, `inventory.lot.storage_location_changed`,
  `coldchain.temperature_log.recorded|corrected`, `coldchain.excursion.detected|assigned|noted|resolved`,
  `inventory.lot.cold_quarantined`, `inventory.lot.cold_excursion_released|disposed|supplier_return_marked`.
- `temperature_excursion_events` is append-only (update/delete triggers abort), and events are
  returned in creation order with actor display names and timestamps.

## RBAC / permissions asserted

- `inventory.temperature.manage` — owner, pharmacist, stock_clerk: configure/update locations,
  assign lots, record readings, import batches, correct readings.
- `inventory.temperature.review` — owner, pharmacist only: assign action owner, per-lot disposition
  (release/dispose/supplier-return), resolve review. Stock clerk/cashier/accountant get 403 even
  when they can read everything (`inventory.read`).
- `GET /cold-chain/reviewers` returns only active store users holding the review permission.
- `tests/unit/permissions.test.ts` covers the new keys; `owner` baseline includes them (owner is not
  given `rx.verify`/`return.disposition`).

## Known gaps / follow-ups

- Temperature capture is manual entry + sensor-import API; there is no background polling daemon,
  device driver, or logger-file upload parser in this change. `POST /temperature-logs/import` is the
  integration point for a future data-logger bridge; offline sensor ingestion is not implemented.
- The system makes **no automatic medicine-stability judgment**: any out-of-range reading quarantines
  affected saleable stock; only a human with `inventory.temperature.review` can release, dispose or
  mark a supplier return and must give a reason. A correction never auto-releases a quarantine.
- Affected lots are limited to lots with saleable qty > 0; stock already `quarantined` or `recalled`
  remains unavailable and is not re-flagged or counted in `affectedQtyBase`. Lots are linked either
  explicitly (`lots.storage_location_id`) or by effective `product_rules.storage_class`; there is no
  multi-location quantity split — one explicit location per lot (metadata only).
- `supplier_return` disposition leaves the units `quarantined`; completing the return uses the
  existing EXP-02 supplier-return flow (it is not automatically created here).
- Storage-location editing is supported by `PATCH /api/storage-locations/:id` (audited; limits are
  snapshotted per reading); the UI exposes create + activate/deactivate and lot assignment, not an
  inline limit-edit form.
- Migration **v9** (`cold_storage_temperature_logs_and_excursions`) is a branch-local placeholder
  authored on top of main v8; if another branch takes v9 first it must be renumbered and the
  migration/backup schema tests updated again. No destructive edits to v1–v8.
- No real thermometer/sensor, Windows low-end hardware, or Android evidence: local macOS + CI
  (Linux) only. Real medicine stability/storage SOP thresholds need pharmacist validation; the
  seeded/test limits (2–8 °C cold, 15–25 °C room) are synthetic examples.
