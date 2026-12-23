# SYS-16 — offline external-service degradation, retry and acknowledgement contracts

**Suite:** `tests/integration/external-degradation.test.ts` (15 tests) + `tests/e2e/ui-zz-external-outbox.spec.ts` (2 Playwright UI tests)
**Requirement:** SYS-16 (#86) — graceful degradation of web-dependent integrations and payment verification.
**Migration:** **v13 `external_service_outbox_contracts`** — renumbered from the branch-local v9 placeholder after main took v9 INV-08, v10 SYS-15, v11 FIN-06 and v12 CRM-04 (#122/#121/#125/#126).
**Fixtures:** synthetic only — the seeded demo store plus a scripted fake gateway named `fake-provider (synthetic fixture)`. The default gateway is `unconfigured`; no real PSP, bank, distributor, SMS or cloud provider is contacted. The fake gateway lives only in the test and is injected through `createApp({ externalGateway })`.

```bash
npx tsc --noEmit
npx vitest run tests/integration/external-degradation.test.ts
npx vitest run
npm run build && npx playwright test
```

## What the contract is

The counter never waits for a network. A local document commits first (sale, purchase order,
message request); the external action is a durable `outbox` row created **inside the same
SQLite transaction** as that document, with an idempotency key, source id and source
timestamp. Provider attempts happen later, outside any SQLite transaction, through a pluggable
`ExternalGateway`; an acknowledgement only reconciles the existing row/tender, it never creates
a second payment, sale, purchase order, stock movement, ledger entry or message.

### Capability states (`GET /api/outbox/capabilities` → `services[]`)

| State | Meaning | What the dispatcher does |
| --- | --- | --- |
| `available` | Provider is configured and reports healthy. | Attempt due rows; validate the acknowledgement. |
| `degraded` | Provider is configured but reports a degraded capability (with a reason). | Still attempts due rows (the result decides confirmed/pending/failed). |
| `unavailable` | No provider is configured, or the capability is down (reason e.g. `provider_not_configured`). | **No provider call.** Queued/pending rows become `unavailable` with `CAPABILITY_UNAVAILABLE`; manual fallback applies. |

`provider: "unconfigured"` + all four services `unavailable` / `provider_not_configured` is the
default deployment. The app cannot fabricate a payment, distributor or message acknowledgement.
The capabilities response also reports `summary.legacyOperations` — pre-v13 rows whose `kind`
is not one of the four known kinds (see “Unknown legacy kinds” below); they are visible and
read-only for review and are never auto-dispatched.

### Outbox states (`GET /api/outbox`, `GET /api/outbox/:id`)

| State | Meaning |
| --- | --- |
| `unavailable` | Capability was down / not configured at the last dispatch; no provider attempt was made. The local document is committed; the manual fallback applies. |
| `queued` | Accepted locally with an idempotency key; waiting for its first attempt. |
| `pending` | A provider attempt is in flight or its outcome is not confirmed yet (timeout, thrown error or retryable rejection). One attempt at a time; `nextAttemptAt` is either the in-flight **lease** (claim + timeout + grace) or the bounded backoff for the next attempt. A pending payment tender stays pending until ack/manual confirm. |
| `confirmed` | Provider acknowledgement recorded (`externalRef`, `provider`, `providerStatus`, `providerAcknowledgedAt`) **or** an operator confirmed the manual fallback (`provider: manual`, `confirmedBy`, `confirmedAt`). Terminal. |
| `failed` | Terminal for this run: non-retryable rejection, an invalid/duplicate-reference acknowledgement, a provider ack that conflicts with a non-pending tender, the bounded retry budget was exhausted, or the linked tender/PO is no longer valid for sending. An operator may retry or confirm manually. |
| `cancelled` | Operator cancelled it, or the local source (e.g. placed purchase order) was cancelled before acknowledgement. Terminal. |

### Kinds, sources and acknowledgement effects

| Kind | Created by | Idempotency key | Provider ack effect |
| --- | --- | --- | --- |
| `digital_payment_verification` | `POST /api/sales` when a UPI/card tender is recorded `pending` (same transaction). Payload: `tenderId, saleId, invoiceNo, mode, amountPaise, reference`. | `payment-verify:<tenderId>` | Confirms the **existing pending tender** exactly once (`status=confirmed`, `provider_status=provider_confirmed`, `confirmed_at`, one `tender_events` row `confirmed`, one `tender.confirmed` audit). No cash movement, ledger entry, payment row or new invoice. |
| `supplier_order` | `POST /api/purchase-orders/:id/place` (same transaction). Payload: `orderId, orderNo, supplierId, supplierName, placedAt, expectedDate, lineCount, totalQtyBase, expectedTotalPaise`. | `supplier-order:<orderId>` | Marks the transmission `confirmed` with the distributor reference. The PO stays `placed`; no stock, payable or second PO is created. |
| `outbound_message` | `POST /api/outbox` (owner `outbox.manage`) with `payload {channel, to, body,...}`. | caller key | The outbox row **is** the single message record; acknowledgement only confirms it. |
| `network_integration` | `POST /api/outbox` with `payload {integration, ...}`. | caller key | Confirms the integration request; a retryable rejection goes `pending` → backoff → retry. |

`POST /api/outbox` rejects the two source-managed kinds (`digital_payment_verification`,
`supplier_order`) so a caller cannot create a detached payment/order record.

### Retry, backoff, timeout and single-flight lease

- **Defaults** (overridable via `createApp({ outboxPolicy })`): **max 3 attempts/run**;
  backoff `min(maxDelayMs, baseDelayMs × 2^(attempt−1))` = 30 s → 60 s → 120 s … cap 15 min
  (deterministic, no jitter); **provider timeout 2 s**; **lease grace 5 s**; **dispatch batch 25**.
- **One attempt in flight per row.** At claim time the row’s `nextAttemptAt` is set to
  `claimedAt + timeout + leaseGrace` (a lease) and an `in_flight` attempt is inserted. Due
  selection excludes the leased row; a second concurrent `dispatch` gets `considered: 0` (or
  `skipped`/`OUTBOX_IN_FLIGHT`, `attempted: 0`) and **no second provider call / no attempt
  increment**. `POST /api/outbox/:id/retry` while an attempt is live is
  `409 OUTBOX_IN_FLIGHT`; it never resets an in-flight row to `queued`.
- **Crash/stale-lease recovery.** After a crash the row remains `pending` with the lease and an
  `in_flight` attempt. Once `now > startedAt + timeout + grace` the row is due again: the stale
  attempt is closed as `error` / `LEASE_EXPIRED` and a fresh attempt number is claimed
  (`attempt_no` is unique per outbox row and never reused; the bounded budget still counts the
  crashed claim). No provider call is made before the lease expires.
- **Outcomes.** Timeout/throw/retryable rejection → attempt recorded as
  `timeout`/`error`/`rejected`; before the budget is exhausted the row is `pending` with
  `nextAttemptAt = now + backoff`; at the budget it is `failed`. A non-retryable rejection or an
  invalid acknowledgement is `failed` immediately. A retryable rejection whose attempt number
  reaches `maxAttempts` fails immediately.
- **Explicit dispatch.** `POST /api/outbox/dispatch` (or Settings → External services **Attempt
  due now**) attempts only **due** rows (`queued`/`unavailable` with no future `nextAttemptAt`,
  `pending` whose backoff/lease has elapsed), for the kinds the actor may manage. There is no
  background timer or retry storm.
- **Manual retry.** `POST /api/outbox/:id/retry` makes one row due now and performs one attempt.
  A `failed` row gets a fresh bounded run: the budget is extended by 3 and attempt numbers keep
  increasing (1,2,3 then 4…). Under an `unavailable` capability the retry becomes `unavailable`
  without consuming an attempt. `confirmed`/`cancelled` rows are not retryable (409).
- **Attempt history.** A bounded `outbox_attempts` table keeps every attempt (`in_flight`,
  `acknowledged`, `rejected`, `invalid`, `timeout`, `unavailable`, `error`); DELETE is blocked
  by a trigger and `(outbox_id, attempt_no)` is unique. Claim and finalisation are separate short
  transactions around the provider call, so a crash never loses the row.

### Terminal-state races — first terminal resolution wins

Inside the finalisation transaction the service re-reads the row and the matching attempt. A
provider outcome only transitions the outbox when the row is still **`pending`** and its
`in_flight` attempt is still open. If `confirmed`, `cancelled` or `failed` was already set by an
operator, a tender/source reconciliation or a recovered stale lease, then:

- the outbox **status is not changed** and no `outbox.confirmed`/`outbox.failed` audit or tender
  confirmation/failure is written (no second tender event/audit, no extra provider call);
- the provider result is recorded only on that attempt row (`outcome`, `provider_ref`, bounded
  `message`, `finished_at`) and in one explicit **`outbox.late_outcome`** audit event
  (`metadata.late = true`, attempt number, outcome, provider, external reference/tender state,
  `requiresManualFollowUp` — true when the winning state is not `confirmed`);
- the result returned to the dispatcher is `outcome: "late"` with the current status
  (`summary.late` counts it). A manual confirmation therefore stays authoritative when a late
  ack, timeout, thrown error or rejection arrives; a cancellation/failure stays cancelled/failed
  when a late ack or timeout arrives.

For a `digital_payment_verification` ack, **`confirmed` in the outbox always implies the tender is
confirmed**:

- pending posted tender → the ack confirms that existing tender exactly once (then outbox
  `confirmed`), subject to the duplicate-reference rule below;
- tender already `confirmed` (e.g. manual confirmation won before the finalisation read) → the
  outbox is reconciled to `confirmed` without a second tender event;
- tender missing, `failed`, `refunded` or sale `voided` → the outbox is **not** confirmed: it
  becomes `failed` with `PROVIDER_ACK_TENDER_MISSING|TENDER_FAILED|TENDER_REFUNDED|SALE_VOIDED|
  TENDER_NOT_PENDING`, the attempt keeps the provider acknowledgement (`outcome: acknowledged`,
  `provider_ref`), and an `outbox.late_outcome` audit with `requiresManualFollowUp: true` flags
  the possible money movement for manual reconciliation. The tender state is unchanged.

`syncDigitalPaymentOutboxOnTenderResolution` (manual tender confirmation/fail/void) remains the
authoritative source reconciliation: a manual confirmation can reconcile a queued, pending,
unavailable, failed or cancelled verification to `confirmed` exactly once; a pending-sale void or
failed tender reconciles open rows to `failed`; a confirmed verification stays confirmed when a
paid sale is later voided (the tender is refunded; the send evidence is kept).

### Duplicate payment references

One provider/manual reference may confirm at most one payment in a store. A reference already
attached to another open/confirmed tender on a posted sale **or** already recorded as the
`external_ref` of another `confirmed` digital-payment verification is refused:

- **provider ack** → invalid ack: outbox `failed` with `DUPLICATE_PROVIDER_REFERENCE`, attempt
  `invalid`, no second tender confirmation, tender stays pending, `outbox.failed` audit;
- **manual outbox confirm** with `externalRef`/`reference` → `409 DUPLICATE_PROVIDER_REFERENCE`
  before any tender change (row/tender unchanged);
- **manual tender confirm** (`POST /api/tenders/:id/confirm` with `reference` override) →
  `409 DUPLICATE_TENDER_REFERENCE` (existing code/error; now also checks confirmed verification
  `external_ref` values).

### Acknowledgement validation (invalid responses)

An `acknowledged` outcome is accepted only when it has a non-empty `externalRef` of at most 200
characters; when it echoes `idempotencyKey` it must match the row; when it includes `amountPaise`
it must equal the local payload amount; when it includes `acknowledgedAt` it must be a valid ISO
time; `providerStatus` is bounded to 80 characters and `message` to 1,000. Otherwise the attempt
is `invalid` and the row becomes `failed` (codes `INVALID_PROVIDER_RESPONSE`,
`PROVIDER_AMOUNT_MISMATCH`, `PROVIDER_IDEMPOTENCY_MISMATCH`) — the tender stays `pending` and no
payment/order/message record is created. Unknown outcomes are invalid. `confirmed` is terminal:
a duplicate dispatch or retry cannot call the provider again or create another record.

### Manual fallback paths

- **Digital payment:** confirm or fail the pending tender at the counter (Billing / Closing or
  `POST /api/tenders/:id/confirm|fail`), or `POST /api/outbox/:id/confirm` on the verification
  row (which calls the same authoritative tender confirmation). Failing/voiding the tender
  reconciles the outbox row. A confirmed digital payment is never counted as cash.
- **Supplier order, message, integration:** after verifying the outcome out-of-band (phone,
  distributor portal, bank statement, call log), `POST /api/outbox/:id/confirm` with an optional
  `externalRef`/`note`, or `POST /api/outbox/:id/cancel` with a reason. The local source record
  is unchanged; no provider is called and no new record is created.

### RBAC and audit

- Read capabilities/list (`GET /api/outbox`, `GET /api/outbox/:id`, `GET /api/outbox/capabilities`):
  any of `outbox.manage`, `payment.manage`, `report.dashboard`.
- Digital-payment actions (dispatch/retry/confirm/cancel): `payment.manage` or `outbox.manage`.
- Supplier-order / outbound-message / network-integration actions: `outbox.manage` only.
  `POST /api/outbox` (generic enqueue) also needs `outbox.manage`.
- Unauthenticated 401; stock clerk (no dashboard/payment/outbox permission) 403.
- Audit events: `outbox.enqueued`, `outbox.confirmed`, `outbox.failed`, `outbox.retried`,
  `outbox.cancelled`, `outbox.late_outcome`, plus the existing `tender.confirmed` / `tender.failed`
  (with provider/source metadata on the ack path). `outbox_attempts` is the durable per-attempt
  history. Late outcomes never emit `outbox.confirmed`/`outbox.failed` state-change audits.

### API summary

| Method + path | Purpose |
| --- | --- |
| `GET /api/outbox/capabilities` | Provider/state per kind, backlog counts (incl. `legacyOperations`), policy, state definitions and manual fallbacks. |
| `GET /api/outbox?status=&kind=&sourceType=&sourceId=&limit=&offset=` | Bounded list of durable external operations. |
| `POST /api/outbox` | Enqueue an authorized `outbound_message` / `network_integration`; idempotent on the key (same payload replays, different payload 409 `OUTBOX_IDEMPOTENCY_CONFLICT`). |
| `POST /api/outbox/dispatch` | Attempt due operations this actor may manage; returns summary (incl. `late`, `skipped`) + per-item outcomes. |
| `GET /api/outbox/:id` | Item + append-only attempt/ack history. |
| `POST /api/outbox/:id/retry` | Requeue one item and attempt it now; `409 OUTBOX_IN_FLIGHT` while an attempt is live. |
| `POST /api/outbox/:id/confirm` | Manual fallback acknowledgement (optional `externalRef`, `reference`, `note`); duplicate payment reference → 409. |
| `POST /api/outbox/:id/cancel` | Cancel an unacknowledged item (`reason`). |

### Schema — migration v13

`external_service_outbox_contracts` follows v12 in the contiguous 1..13 list. It rebuilds
`outbox` (states + retry/ack/source columns; legacy `pending→queued`, `sent→confirmed`,
`failed`/`cancelled` preserved, payload/idempotency/attempts/external ref/timestamps carried;
`provider='legacy'`; ambiguous old `next_attempt_at` kept) and adds `outbox_attempts`
(`(outbox_id, attempt_no)` unique; DELETE blocked by trigger). `MIGRATIONS` stays contiguous, so
the migration contiguity and backup `schemaVersion = MIGRATIONS.length` tests pass; the
`tests/unit/migrations.test.ts` v5→latest, v11→latest and a dedicated **v12→v13 legacy carry-over**
test cover the upgrade. The backup integration test and `tests/unit/update-package.test.ts`
schema-sensitive expectations were checked/updated for 13.

**Unknown legacy kinds.** Baseline `outbox.kind` had no CHECK. To make the upgrade safe for an
existing DB with old rows, the rebuilt `outbox.kind` is deliberately not CHECK-constrained and the
migration copies `kind` verbatim: an unknown legacy kind is **preserved, not mapped and not
dropped** (`pending→queued` etc. still applies to its status). All new writes are limited to the
four known kinds by service/API validation; dispatch selects only known kinds, so legacy rows are
never auto-dispatched. They are listed with their raw kind and an explanatory manual fallback,
reported in `capabilities.summary.legacyOperations`, refused by `retry`/`confirm`
(`409 OUTBOX_LEGACY_KIND`) and cancellable with a reason by `outbox.manage` only (the owner). No
attempt/audit history is fabricated by the migration.

## Offline simulation evidence (expected → observed)

| Acceptance scenario | Simulation | Observed |
| --- | --- | --- |
| 1. Disconnect during action; local sale remains responsive and the external operation is visibly pending. | Default gateway (`provider_not_configured`): UPI/card sale; dispatch. Also scripted `unavailable` capability for a placed PO and an outbound message. | Sale `200` immediately: invoice, stock decrement, ₹34 cash movement, pending ₹50 UPI tender; no cash/ledger/payment row for UPI; shift expected ₹2,034 and pending digital ₹50; outbox row `queued` → `unavailable` (`CAPABILITY_UNAVAILABLE`, 0 attempts, no provider call); capabilities list the backlog and manual fallback. PO is already `placed` and a message request is stored while the provider is unavailable. |
| 2. Reconnect/retry receives acknowledgement exactly once. | Fake provider: attempt 1 never answers (policy timeout); restart the DB; attempt 2 acknowledges with its reference, amount and idempotency key. | Attempt 1 → `pending` (`PROVIDER_TIMEOUT`, `nextAttemptAt` = now + 1 s). Restart preserves the row and history. Due attempt 2 → `confirmed` (external ref/provider/status/ack time); the existing tender becomes confirmed once (2 events total: recorded + confirmed), one `tender.confirmed` and one `outbox.confirmed` audit, 2 attempt rows. Repeat dispatch = 0 considered / no provider call; retry = 409. No extra sale, tender, cash movement, ledger row or payment. One idempotency key for every attempt. |
| 3. Invalid or duplicate provider response cannot create extra payment/order/messaging record. | Ack missing reference; wrong amount; wrong idempotency key; bad timestamp; then a corrected ack. Also: provider ack arrives after an in-flight manual confirmation; duplicate dispatch after confirmation; cancelled PO never transmitted. | Each invalid ack → `failed` (`INVALID_PROVIDER_RESPONSE` / `PROVIDER_AMOUNT_MISMATCH` / `PROVIDER_IDEMPOTENCY_MISMATCH`), tender still `pending`, 0 confirmed events, no payment/cash/ledger row. Corrected retry → exactly one confirmation. In-flight race: manual confirmation stays authoritative, late ack only appended to attempt history (`outcome: late`, `outbox.late_outcome`), clean tender stays pending/confirmed as appropriate, one tender confirmation event, one outbox row/audit. A cancelled PO's supplier-order row is `cancelled` and never attempted; retry/confirm on it 409. |
| Terminal-state races (manual confirm wins) | In-flight attempt later times out, throws, or is rejected; operator confirmed the tender manually while it was awaiting. | Outbox stays `confirmed` (manual), attempts `[timeout|error|rejected]`, no `outbox.failed`, no second tender event/audit, one `outbox.confirmed`, `outbox.late_outcome` (`requiresManualFollowUp:false`), next dispatch 0 calls, retry 409. |
| Terminal-state races (cancel wins) | In-flight attempt later acks, or times out, after the operator cancelled the outbox row. | Outbox stays `cancelled`, tender stays pending with only its recorded event, no confirmation audit, attempts `[acknowledged|timeout]`, `outbox.late_outcome` (`requiresManualFollowUp:true`), retry/confirm 409, dispatch 0 calls. |
| Terminal-state races (tender/sale already failed/voided) | Tender marked failed, or the pending sale voided, while the provider call is in flight; late ack arrives. | Outbox stays `failed` (`TENDER_FAILED`), tender stays failed, sale voided, no confirmation event/audit; attempt records `acknowledged` + provider ref; `outbox.late_outcome` has `requiresManualFollowUp:true`, tender/sale state; retry re-checks the tender and makes no provider call; no duplicate money rows. |
| Manual tender confirmation is authoritative | Invalid ack failed the verification (tender pending); or verification was cancelled; then the tender is confirmed manually. | Outbox reconciles failed/cancelled → `confirmed` (`provider: manual`), exactly one tender confirmation event, one `outbox.confirmed` audit, no extra provider call; cancelled case has 0 attempts; both terminal for dispatch/retry. |
| Duplicate provider reference | Two pending UPI payments; provider acks both with the same external reference. Also manual outbox/tender confirmation with that reference; fresh reference succeeds. | First tender confirmed; second outbox `failed` `DUPLICATE_PROVIDER_REFERENCE`, attempt `invalid`, tender stays pending, no confirmation event/audit. Manual outbox confirm → 409 `DUPLICATE_PROVIDER_REFERENCE` (row/tender unchanged); manual tender confirm → 409 `DUPLICATE_TENDER_REFERENCE`. A unique reference then confirms each payment once (4 payments, 4 confirmations, no duplicate events). |
| Single-flight / lease | Two concurrent dispatches against a slow gateway; retry while in flight; simulated crash after claim (pending + in_flight attempt + lease); dispatch before/after lease expiry. | Only one provider call and one attempt row; second dispatch `attempted:0`; retry → 409 `OUTBOX_IN_FLIGHT`; before lease expiry dispatch considered 0; after lease expiry the stale attempt is closed `error/LEASE_EXPIRED`, attempt 2 is claimed and acknowledged once; attempt numbering never reused; budget/attempts intact. |
| Legacy unknown kind | Injected pre-v13 style row `kind='legacy_sync_export'` (preserved through v12→v13 migration test) in a live store. | Capabilities `legacyOperations:1`; row listed/read-only; dispatch considers 0 (no provider call); retry/confirm 409 `OUTBOX_LEGACY_KIND`; cashier cancel 403; owner cancel succeeds; 0 attempts. |
| Supplier order & messages | Placed PO; provider ack; unavailable PO confirmed by phone; cancelled PO; outbound message + network integration with retryable rejection then ack; idempotent enqueue. | PO place never calls the provider; ack confirms the outbox row only (PO stays placed, no new PO/stock/ledger). Phone confirm records `PHONE-ORDER-77` with 0 attempts. Cancelled PO → outbox `cancelled` (`SOURCE_CANCELLED`), no send. Message enqueue replay returns the same row, a different payload under the same key → 409; dispatch acks the message once; integration `UPSTREAM_BUSY` → `pending` → backoff → ack; degraded capability still attempts and is reported as `degraded`. |
| Bounded retry/backoff | 3 attempts: timeouts at t0 and t0+1 s, provider error at t0+3 s; then manual fallback; separate card item exhausts retries, provider recovers, operator retries. | Backoff 1 000 ms then 2 000 ms (capped by 4 000 ms policy); attempt 3 → `failed` (`PROVIDER_ERROR`), attempts 3/3, no confirmation/payment. Manual confirm → `confirmed` (`provider: manual`, external ref, 3 attempts stay recorded, no provider call). Manual retry of the failed card row resets the *run* (budget 3→6, attempt number 4) and confirms once; attempt history [timeout, timeout, timeout, acknowledged]; `outbox_attempts` DELETE rejected as append-only. |
| RBAC / audit | Cashier, stock clerk, pharmacist and unauthenticated requests; owner actions. | Cashier can read status and act only on digital-payment verification; supplier/message actions 403; stock clerk cannot read; pharmacist read-only; unauthenticated 401; audit counts for enqueued/confirmed/failed/retried/cancelled/late_outcome and tender.confirmed are asserted. |
| Restart | Close SQLite connection and reopen the same data dir between the timeout and the retry. | Pending row, attempts, next-attempt time and pending tender survive; the retry after restart confirms once. |
| UI E2E (real browser, default unconfigured gateway) | Settings → External services: owner dispatch → unavailable; manual Confirm… with bank ref; Cancel… a message with reason; Retry now on a failed verification under unconfigured capability; 1024 viewport. Cashier: digital row actions only, owner-only rows have no buttons/“Owner only”; API 403 for owner-only kinds. Pharmacist: read-only. Stock clerk: no tab. | 2 Playwright tests pass: honest Unavailable cards and “No external provider is configured” notice; after dispatch UPI/message become `unavailable`/`CAPABILITY_UNAVAILABLE` with 0 attempts; manual confirm confirms the existing tender (one event, no cash row, provider manual + reference); cancel records reason/cancelled; retry re-queues (budget 3→6) and becomes `unavailable` with no attempt/provider call; table fits at 1024 without page-level overflow; RBAC/read-only/no-tab as above. |

## Results (local, macOS, synthetic)

- `npx tsc --noEmit` — clean.
- `npx vitest run tests/integration/external-degradation.test.ts` — **15 tests passed**.
- `npx vitest run` — **46 files / 415 tests passed** (main `a2b6a17` baseline: 46 files / 400 tests; SYS-16 adds 15 integration tests; `tests/unit/migrations.test.ts` updated for v13, including a new v12→v13 legacy carry-over test; backup schema assertion updated to 13).
- `npm run build && npx playwright test` — **78 tests passed** (76 existing + 2 new SYS-16 UI tests; SYS-16 spec `ui-zz-external-outbox.spec.ts` runs last because the shared seeded E2E store is mutated; it cancels still-open outbox rows left by earlier specs before each scenario and never deletes history).
- CI at the final head is authoritative for unrelated host-load flakes (the shared macOS host occasionally produced a supertest socket timeout in existing suites; reruns passed cleanly). `verify` + `Windows x64 build and test` at the head are recorded on PR #124.
- Screens: recaptured at the final code head (see PR `Screenshots / evidence`; manifest `docs/agent-ops/screens/pr-124/manifest.json`). The capture script drives only the real local API on the default unconfigured gateway; no mockups.

## Findings, limits and follow-ups

- **No real provider connectors** (P2 scope): UPI/PSP/card verification, distributor order transmission, SMS/WhatsApp delivery, cloud sync and online filing remain synthetic or manual. The gateway contract (`ExternalGateway.dispatch` / `capabilities`) is the seam an approved connector would implement. No provider credentials, network calls or settlement logic exist in this PR.
- **Dispatch is explicit** (`POST /api/outbox/dispatch` / the UI “Attempt due now” button, or `retry`). There is no background timer or automatic reconnect detector; this avoids retry storms and hidden network activity, and is deterministic in tests. A future connector/daemon may call the same service.
- **Provider configuration** is a server-side injection (`createApp({ externalGateway, outboxPolicy })`); there is no per-store provider settings UI. The default is honestly `unconfigured`.
- **Single-process single-flight only.** The lease prevents concurrent dispatch/retry double-sends within this SQLite-backed server (and recovers after a crash once the lease expires). It is not a distributed lock across multiple processes/hosts; multi-store provider config, webhook callbacks, bank-statement import and per-attempt jitter are not included. A provider that truly processes two different external references for the same payment remains an external reconciliation matter (late outcomes are flagged for manual follow-up; `DUPLICATE_PROVIDER_REFERENCE` stops reuse of the same reference).
- **Outbox history shape.** `outbox_attempts` rows move `in_flight` → final outcome (or are closed `LEASE_EXPIRED`); DELETE is blocked by a trigger, UPDATE is allowed for finalisation (documented). The source record (tender/PO) is authoritative for its own state.
- **Legacy kinds.** Unknown pre-v13 kinds are preserved read-only (never auto-dispatched; owner may cancel). They need manual review before any migration to a real connector; no mapping is guessed.
- **UI evidence:** Settings → External services (owner capabilities/backlog/inline manual confirm/cancel/retry; 1024 layout; cashier digital-only actions; pharmacist read-only). Screens are captured at the code head and approved by the conductor; see the PR `Screenshots / evidence` section. The existing Billing/Closing pending-tender confirm/fail workflow is unchanged and still the primary counter manual path.
- **Not covered:** real WAN/firewall/network loss, real PSP/bank/distributor/SMS services, Windows/low-end hardware, power-loss injection during the in-flight provider call (durable `pending` + `in_flight` attempt + lease-recovery is asserted by simulation, not a real crash), real multi-process concurrency, and wall-clock backoff timing beyond the deterministic policy assertions. #86 stays **In Progress** for external/hardware acceptance gates.
