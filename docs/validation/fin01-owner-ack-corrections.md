# FIN-01 follow-up — owner variance acknowledgement + linked post-close corrections

**Requirement:** FIN-01 (#60) — daily cash register, opening amount, cash receipts/payouts and
expenses. **Task:** task-72. **Branch:** `feat/fin01-owner-ack` (follows PR #93 / FIN-01 base).
**Issues:** Refs #60 #61 #62 #63 #64 #67 #68 #69 #70. **#60 stays In Progress** — see
[Remaining gaps](#remaining-gaps) for what this follow-up does and does not close.

This record documents the two FIN-01 service gaps left open after PR #93:

1. **Owner acknowledgement of a closed shift's cash variance** — who acknowledged, when, and their
   note — persisted without editing the closed shift; and
2. **Linked, authorized post-close correction** — the closed shift stays immutable; anything found
   after close is recorded through an explicit append-only correction linked to the original shift,
   with reason, reference, audit, and correctly attributed cash/ledger effects.

Migration **v8** (`shift_variance_acknowledgement_and_corrections`) in `src/server/migrations.ts`
adds `shift_variance_acknowledgements`, `shift_corrections`, their indexes and **8 triggers** (ack insert /
ack update / ack delete / correction original-closed / correction cash-effect / correction ledger-party /
correction update / correction delete). The merged chain is v1–v4 → v5 `onboarding_import_staging` →
v6 `backup_settings_and_run_diagnostics` → v7 `reservation_lifecycle_links` → **v8**
`shift_variance_acknowledgement_and_corrections`; v8 is additive-only (no existing table/column
altered). Existing v7 databases upgrade on next start (no seed changes; restart-safe — tables/rows are
durable). `tests/integration/migrations.test.ts` guards version/name uniqueness and 1..N contiguity,
fresh-database apply + reopen no-op, and the v7→v8 upgrade (only v8 applied; earlier `schema_migrations`
rows/timestamps untouched; pre-existing schema preserved; v8 tables/triggers live on the upgraded DB).

## Workflow state (explicit)

A closed shift's recorded snapshot (`opening_cash_paise`, `expected_cash_paise`, `counted_cash_paise`,
`variance_paise`, `variance_reason`, `closed_by`, `closed_at`) **never changes after close**
(service checks + migration v3 `shifts_closed_no_update` trigger). The acknowledgement and correction
workflow is derived from append-only rows linked to the shift:

| Shift | Derived `varianceStatus` | Meaning / next action |
| --- | --- | --- |
| open | `not_applicable` | Acknowledgement/corrections apply after close only. |
| closed, variance = 0 | `not_required` | Balanced drawer; `POST /acknowledge-variance` → `409 VARIANCE_ACK_NOT_REQUIRED`. |
| closed, variance ≠ 0, no ack row | `pending_owner_acknowledgement` | Close is final and immutable; the **owner** must acknowledge with a note. Listed by `GET /api/shifts?varianceAck=pending`, counted on the dashboard, flagged in Recent shifts. |
| closed, variance ≠ 0, ack row exists | `acknowledged` | Owner sign-off is persisted; a second acknowledgement → `409 VARIANCE_ALREADY_ACKNOWLEDGED`. |

- **Acknowledgement is owner-only.** New permission `shift.variance.acknowledge` is held by the
  `owner` role only (not accountant, cashier, pharmacist or stock clerk — they get `403 FORBIDDEN`).
  Acknowledgement does **not** block opening the next shift or the close itself; closing remains
  final for cash and immutability, and acknowledgement is the explicit owner sign-off.
- Acknowledgement row: `id, store_id, shift_id (UNIQUE), acknowledged_by, acknowledged_at, note
  (required, non-empty, ≤1000), created_at`. Who/when/note are returned as
  `shift.varianceAcknowledgement` and top-level `varianceAcknowledgement`; the shift view also
  carries `varianceStatus`.
- `POST /api/shifts/:id/acknowledge-variance` body `{ note, idempotencyKey }` (or `Idempotency-Key`
  header). Both note and key are required. Exact retry with the same key/payload replays the
  original response and audit event; same key with a different note → `409 IDEMPOTENCY_CONFLICT`.
  Empty/whitespace note → `400`; open shift → `409 SHIFT_NOT_CLOSED`; balanced shift → `409
  VARIANCE_ACK_NOT_REQUIRED`; already acknowledged → `409 VARIANCE_ALREADY_ACKNOWLEDGED`.
- Audit action `shift.variance.acknowledged` (entity `shift`, entity id = shift id, actor = owner,
  reason = note, `after` = acknowledgement id, note, variance/expected/counted snapshot, closer).
- Append-only at the database layer: `UPDATE`/`DELETE` on `shift_variance_acknowledgements` abort
  (`append-only`); insert requires the linked shift to be closed with a non-zero variance.

## Linked post-close correction contract

`POST /api/shifts/:id/corrections` records an append-only row in `shift_corrections` linked to the
closed `original_shift_id`. Every correction has a `correctionNo` (`SC-0001`, `SC-0002`, … per
store), signed `amountPaise` (≠ 0), `reason` (required), `reference` (required — bill no., receipt,
approval note), operator (`createdBy`), timestamp, and audit action `shift.correction.posted`.

**Permissions:** new `shift.correction.manage` is held by **owner + accountant**; cashier,
pharmacist and stock clerk → `403 FORBIDDEN`. `idempotencyKey` is required (body or header); exact
retry replays the original correction/audit without a duplicate; same key + different payload →
`409 IDEMPOTENCY_CONFLICT`. Corrections are append-only at the DB layer (`UPDATE`/`DELETE` abort);
a mistake is reversed by another linked correction, never edited/deleted.

### `kind: 'cash'` — drawer effect attributed to the current open shift

- `amountPaise` signed: **+ money in** (increases the effect shift's expected cash), **− money out**
  (decreases it). Cash corrections need an **open effect shift** (default: current open shift;
  `effectShiftId` may name the open shift). No open shift → `409 NO_OPEN_SHIFT` and nothing is
  written. The original closed shift can never be the effect shift (it is closed → `409
  SHIFT_CLOSED`; non-existent → `404`).
- Effects written in one transaction: a `cash_movements` row on the **effect shift** with
  `type='shift_correction'`, signed amount, `reference_type='shift_correction'`,
  `reference_id=<correction id>`, note with correction no + reason + operator, and the
  `shift_corrections` row (`effect_shift_id`, `cash_movement_id`). Migration v8 triggers require a
  cash correction to carry its movement and target an open effect shift in the same store; migration
  v3 still rejects any cash movement on the original closed shift.
- **The closed original shift's recorded expected/counted/variance do not change.** Its summary adds
  an analytical view: `cashCorrectionNetPaise` (sum of attributed cash corrections),
  `adjustedExpectedCashPaise = expectedCashPaise + cashCorrectionNetPaise`,
  `adjustedVariancePaise = countedCashPaise − adjustedExpectedCashPaise`.
- **No double counting:** the effect shift's `expectedCashPaise` includes the actual correction cash
  movement; the analytical adjusted original expected is a what-if view only. Example: original
  opening ₹2,000, expected ₹2,000, counted ₹1,990 (variance −₹10); cash-out correction −₹5 posts to a
  new shift opened at ₹50,000 → original `adjustedExpectedCashPaise` ₹1,995 and
  `adjustedVariancePaise` −₹5; effect shift expected ₹49,995. `1,995 + 49,995 = 1,990 + 50,000 =
  51,990`. The `reconciliation.correctionNote` states this.
- Original summary `corrections` are rows attributed to it; `effectCorrections` are corrections
  whose cash movement posted to this shift (so the effect shift shows why its drawer changed).

### `kind: 'ledger'` — party ledger adjustment, no cash

- Requires `partyType` (`customer` | `supplier`) and `partyId` in the same store (unknown → `404`);
  `effectShiftId` is rejected for ledger corrections. `amountPaise` signed: **+ increases the party
  balance** (charge), **− reduces it** (credit). No open shift is needed and no cash movement is
  created.
- Writes a `ledger_entries` row: `entry_type='shift_correction'`, `doc_type='shift_correction'`,
  `doc_id=<correction id>`, `doc_no=<reference>`, `doc_date=<current store business date>`, signed
  `amount_paise`, description with correction no + shift id + reason, `created_by=<operator>`.
  Customer/supplier ledger, aging (positive entries), dues, ledger reconciliation and credit limit
  follow the normal ledger rules: a positive correction is an outstanding charge; a negative one is
  an unapplied credit until allocated. Example: +₹250 → customer balance ₹250/outstanding ₹250;
  then −₹50 → balance ₹200, outstanding ₹250, unapplied credit ₹50, `reconciles: true`.
- The original shift summary reports `ledgerCorrectionNetPaise` and lists the correction; cash
  `cashCorrectionNetPaise`, expected cash and adjusted cash are unchanged. Effect shifts get no
  `effectCorrections` row.

### Read API and UI

- `GET /api/shifts/:id/corrections` (`shift.close`, `report.financial` or
  `shift.correction.manage`) → `{shiftId, items, effectItems, total, cashCorrectionNetPaise,
  ledgerCorrectionNetPaise, definitions}`. `GET /api/shifts/:id/summary` and
  `GET /api/shifts?varianceAck=…` carry the same acknowledgement state/corrections for the closing
  UI; `GET /api/reports/dashboard` adds `pendingVarianceAcknowledgements {count, scope:'current',
  drillDown:'/api/shifts?varianceAck=pending'}` (count only; no cash values — B1 redaction
  preserved) and the corresponding `drillDowns` entry. The audit report includes
  `shift.variance.acknowledged` and `shift.correction.posted` events in the unified feed and accepts
  the `action` filter; `actionValues` lists them.
- Closing UI (`/closing` → closed shift summary): shows the variance acknowledgement state
  (pending alert + owner note form; acknowledged who/when/note; balanced = no acknowledgement
  needed), the linked corrections list with `SC-nnnn`, kind, signed amount, reason/reference,
  operator/time, linked effect shift or ledger party, an analytical reconciliation line, and the
  "Record post-close correction" form (cash/ledger, direction, amount, reason, reference, party
  picker; disabled cash submit with an honest warning when no shift is open). Recent shifts gain an
  "Awaiting owner ack" filter/flag. RBAC is reflected in the UI (owner-only acknowledgement form;
  owner/accountant correction form; read-only text otherwise), while the server remains the
  authoritative boundary.

## Error codes added

`SHIFT_NOT_CLOSED` (ack on an open shift), `VARIANCE_ACK_NOT_REQUIRED`,
`VARIANCE_ALREADY_ACKNOWLEDGED`, `VARIANCE_ACK_NOTE_REQUIRED`, `ORIGINAL_SHIFT_NOT_CLOSED`,
`INVALID_CORRECTION`, plus existing `NO_OPEN_SHIFT`, `SHIFT_CLOSED`, `IDEMPOTENCY_CONFLICT`,
`VALIDATION_ERROR`, `INVALID_AMOUNT`, `FORBIDDEN`. Migration v8 trigger aborts map in `app.ts` to
stable 409/400 codes as a safety net for direct writers.

## Test evidence

Commands (macOS arm64, Node v26.8.1; run from the branch worktree after `npm run build`):

```bash
npx tsc --noEmit
npx vitest run tests/integration/finance.test.ts      # 8 tests: 5 existing FIN-01/03 + 3 follow-up journeys
npx vitest run tests/unit/permissions.test.ts         # owner-only ack; owner/accountant corrections
npx vitest run --maxWorkers=4                          # full backend suite
npm run test:e2e                                      # builds + 67 Playwright tests (2 new closing journeys)
```

`tests/integration/finance.test.ts` — `FIN-01 follow-up — owner variance acknowledgement + linked
post-close corrections` (3 tests; 100+ assertions):

- **Ack workflow/RBAC:** cashier closes ₹10 short → `varianceStatus: pending_owner_acknowledgement`;
  pending filter + dashboard count/drill-down agree; cashier/pharmacist/accountant/stock → 403;
  blank note/no key → 400; owner ack records who/when/note and audit `shift.variance.acknowledged`
  (variance snapshot −1000, expected 200000, counted 199000) without touching the closed row;
  replay returns the original ack (one row, one audit); different note same key → 409 conflict;
  second ack → `VARIANCE_ALREADY_ACKNOWLEDGED`; ack rows append-only; owner queue clears; audit
  report lists the action; open shift → `SHIFT_NOT_CLOSED`; balanced close → `not_required` and
  `VARIANCE_ACK_NOT_REQUIRED`.
- **Cash correction:** no open shift → `NO_OPEN_SHIFT` + zero rows; cashier/pharmacist/stock → 403;
  owner posts −₹5 cash `SC-0001` → cash movement on the open effect shift (type
  `shift_correction`, reference correction id), original snapshot identical byte-for-byte, original
  `adjustedExpectedCashPaise 199500` / `adjustedVariancePaise −500`, effect shift expected 49500,
  identity `199500 + 49500 = 199000 + 50000`; accountant posts +₹3 `SC-0002` with explicit effect
  shift → original adjusted 199800/−800, effect expected 49800; audit event + actor filter; replay
  conflict; corrections list; original-shift correction → `ORIGINAL_SHIFT_NOT_CLOSED`; closed
  effect shift → `SHIFT_CLOSED`; unknown shift → 404; bad amount/reference/party → 400; append-only
  triggers; close effect shift balanced at 49800 → subsequent cash correction → `NO_OPEN_SHIFT`.
- **Ledger correction:** balanced close + open shift; accountant +₹250 customer charge → ledger entry
  (`shift_correction`, doc no = reference, doc date 2026-12-22), customer balance/outstanding 250,
  aging 0–30 = 250, no cash movement; owner −₹50 credit → balance 200, outstanding 250, unapplied
  credit 50, reconciles; supplier +₹20 → supplier balance 20; original summary ledger net 220,
  cash unchanged; replay/conflict; audit; validations (`400` missing party/ref/effectShift,
  `404` unknown party); append-only ledger entries/corrections; 403 for cashier/pharmacist.

`tests/unit/permissions.test.ts`: owner holds `shift.variance.acknowledge`; accountant does not;
owner+accountant hold `shift.correction.manage`; cashier/pharmacist/stock do not.

`tests/e2e/ui-finance.spec.ts` (new journeys; full file 7 tests): owner closes ₹10 short → pending
alert + owner note form is visible to owner; accountant sees read-only ack state but can correct;
cashier sees read-only for both; owner acknowledges with a note → `Owner acknowledged`,
who/note/recorded variance visible, persists after reload, leaves the pending queue; owner posts a
₹5 cash-out correction → `SC-0001` `-₹5.00` linked list, analytical expected ₹1,995 / variance
−₹5, current shift expected ₹1,995; closes the effect shift → "Cash corrections posted to this
shift’s drawer" shows the linked correction, persists after reload; accountant posts a customer
ledger correction (+₹12.50) with the party picker → `Ledger correction` list shows customer
`Demo Customer`, `+₹12.50`, expected cash unchanged, 2 linked corrections; 1024×768 no horizontal
overflow with the correction form open. Existing closing journeys (balanced close, expense,
variance reason, stale expected, RBAC, reports) still pass unchanged.

Screenshots at the capture head are in `docs/agent-ops/screens/pr-<PR>/` (manifest + PNGs); the
conductor approves each screen per `SCREEN-APPROVAL.md`.

## Remaining gaps

- **#60 remains In Progress** — this follow-up closes the two service gaps above, but the issue's
  remaining criteria are still open: direct drill-down to underlying transactions / pending-tender
  reconciliation from the closing state (tender totals only; separate Reports/Invoices links), a
  separate local closing-query timing, physical Windows 125% display and low-end hardware
  benchmark (#72/#80), and the remaining cross-module #72 gaps. FIN-01 is not marked done here.
- Corrections are **append-only**: editing/deleting a correction is refused by DB triggers; a
  mistake is reversed by posting another correction (the UI shows the full linked list). There is
  no "void correction" that removes a row.
- A cash correction can post only to a currently **open** shift; if the shop has no open shift the
  UI warns and the API returns `NO_OPEN_SHIFT` — open the next shift first. The original closed
  shift's recorded expected/variance stay as closed; its adjusted expected/variance are explicitly
  labelled analytical and never used as a stored snapshot.
- Ledger corrections use the existing ledger (no payment/allocation row); positive entries age as
  bills and negative entries are unapplied credits. Reversal/refund of a ledger correction is
  another correction, not a payment reversal.
- Acknowledgement is owner-role-only by design (not delegated to accountant); if the owner is
  unavailable the close remains recorded and the queue stays pending — no auto-acknowledgement.
- No Windows/hardware timing or new separate closing-query benchmark in this follow-up.
