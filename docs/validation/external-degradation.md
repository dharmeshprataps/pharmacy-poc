# SYS-16 — offline external-service degradation, retry and acknowledgement contracts

**Suite:** `tests/integration/external-degradation.test.ts` (8 tests)
**Requirement:** SYS-16 (#86) — graceful degradation of web-dependent integrations and payment verification.
**Fixtures:** synthetic only — the seeded demo store plus a scripted fake gateway named
`fake-provider (synthetic fixture)`. The default gateway is `unconfigured`; no real PSP,
bank, distributor, SMS or cloud provider is contacted. The fake gateway lives only in the test
and is injected through `createApp({ externalGateway })`.

```bash
npx tsc --noEmit
npx vitest run tests/integration/external-degradation.test.ts
npx vitest run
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

### Outbox states (`GET /api/outbox`, `GET /api/outbox/:id`)

| State | Meaning |
| --- | --- |
| `unavailable` | Capability was down / not configured at the last dispatch; no provider attempt was made. The local document is committed; the manual fallback applies. |
| `queued` | Accepted locally with an idempotency key; waiting for its first attempt. |
| `pending` | At least one provider attempt was made and the outcome is not confirmed yet (timeout, thrown error or retryable rejection). A bounded exponential backoff schedules the next attempt; the payment tender stays `pending` until ack/manual confirm. |
| `confirmed` | Provider acknowledgement recorded (`externalRef`, `provider`, `providerStatus`, `providerAcknowledgedAt`) **or** an operator confirmed the manual fallback (`provider: manual`, `confirmedBy`, `confirmedAt`). |
| `failed` | Terminal for this run: non-retryable rejection, an invalid acknowledgement, the bounded retry budget was exhausted, or the linked tender/PO is no longer valid for sending. An operator may retry or confirm manually. |
| `cancelled` | Operator cancelled it, or the local source (e.g. placed purchase order) was cancelled before acknowledgement. |

### Kinds, sources and acknowledgement effects

| Kind | Created by | Idempotency key | Provider ack effect |
| --- | --- | --- | --- |
| `digital_payment_verification` | `POST /api/sales` when a UPI/card tender is recorded `pending` (same transaction). Payload: `tenderId, saleId, invoiceNo, mode, amountPaise, reference`. | `payment-verify:<tenderId>` | Confirms the **existing pending tender** exactly once (`status=confirmed`, `provider_status=provider_confirmed`, `confirmed_at`, one `tender_events` row `confirmed`, one `tender.confirmed` audit). No cash movement, ledger entry, payment row or new invoice. |
| `supplier_order` | `POST /api/purchase-orders/:id/place` (same transaction). Payload: `orderId, orderNo, supplierId, supplierName, placedAt, expectedDate, lineCount, totalQtyBase, expectedTotalPaise`. | `supplier-order:<orderId>` | Marks the transmission `confirmed` with the distributor reference. The PO stays `placed`; no stock, payable or second PO is created. |
| `outbound_message` | `POST /api/outbox` (owner `outbox.manage`) with `payload {channel, to, body,...}`. | caller key | The outbox row **is** the single message record; acknowledgement only confirms it. |
| `network_integration` | `POST /api/outbox` with `payload {integration, ...}`. | caller key | Confirms the integration request; a retryable rejection goes `pending` → backoff → retry. |

`POST /api/outbox` rejects the two source-managed kinds (`digital_payment_verification`,
`supplier_order`) so a caller cannot create a detached payment/order record.

### Retry, backoff, timeout (defaults, overridable via `createApp({ outboxPolicy })`)

- **Max attempts per run:** 3. **Backoff:** `min(maxDelayMs, baseDelayMs × 2^(attempt−1))` → 30 s,
  60 s, 120 s … capped at 15 min (deterministic, no jitter). **Provider timeout:** 2 s.
  **Dispatch batch limit:** 25.
- Timeout/thrown error → attempt recorded as `timeout`/`error`; retryable provider rejection →
  `rejected`. Before the budget is exhausted the row is `pending` with `nextAttemptAt`; at the
  budget it is `failed`. A non-retryable rejection or an invalid acknowledgement is `failed`
  immediately.
- `POST /api/outbox/dispatch` (or the Settings → External services **Attempt due now** button)
  attempts only **due** rows (`queued`/`unavailable` with no future `nextAttemptAt`, `pending`
  whose backoff has elapsed), for the kinds the actor may manage.
- `POST /api/outbox/:id/retry` makes one row due immediately and performs one attempt. A
  `failed` row gets a fresh bounded run: the budget is extended by 3 and **attempt numbers keep
  increasing** (1,2,3 then 4…) so append-only attempt history can never collide with or be
  overwritten by a retry. `confirmed`/`cancelled` rows are not retryable (409).
- Attempt claims and finalisation are separate short transactions around the provider call. A
  crash after the claim leaves a durable `pending` row (with an `in_flight` attempt row), which
  is retried after its backoff. A bounded `outbox_attempts` table keeps every attempt; DELETE is
  blocked by a trigger.

### Acknowledgement validation (invalid or duplicate responses)

An `acknowledged` outcome is accepted only when it has a non-empty `externalRef`; when it echoes
`idempotencyKey` it must match the row; when it includes `amountPaise` it must equal the local
payload amount; when it includes `acknowledgedAt` it must be a valid ISO time. Otherwise the
attempt is `invalid` and the row becomes `failed` (code `INVALID_PROVIDER_RESPONSE`,
`PROVIDER_AMOUNT_MISMATCH` or `PROVIDER_IDEMPOTENCY_MISMATCH`) — the tender stays `pending` and
no payment/order/message record is created. An unknown outcome is treated as invalid.

`confirmed` is terminal for dispatch: a duplicate dispatch or retry cannot call the provider
again or create another record. If a manual confirmation wins while a provider call is in
flight, the manual confirmation stays authoritative; the late acknowledgement is recorded only
as attempt history (`outbox_attempts.provider_ref`), without a second tender event, audit or
confirmation. Failed/rejected/voided tenders reconcile their verification row to `failed`
(`TENDER_FAILED` / `TENDER_ALREADY_FAILED` / `TENDER_REFUNDED`), and a cancelled PO cancels a
still-open supplier-order row (`SOURCE_CANCELLED`); an already-confirmed transmission stays as
evidence and is never re-sent.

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
  `outbox.cancelled`, plus the existing `tender.confirmed` / `tender.failed` (with provider/source
  metadata on the ack path). `outbox_attempts` is the durable per-attempt history.

### API summary

| Method + path | Purpose |
| --- | --- |
| `GET /api/outbox/capabilities` | Provider/state per kind, backlog counts, policy, state definitions and manual fallbacks. |
| `GET /api/outbox?status=&kind=&sourceType=&sourceId=&limit=&offset=` | Bounded list of durable external operations. |
| `POST /api/outbox` | Enqueue an authorized `outbound_message` / `network_integration`; idempotent on the key (same payload replays, different payload 409 `OUTBOX_IDEMPOTENCY_CONFLICT`). |
| `POST /api/outbox/dispatch` | Attempt due operations this actor may manage; returns summary + per-item outcomes. |
| `GET /api/outbox/:id` | Item + append-only attempt/ack history. |
| `POST /api/outbox/:id/retry` | Requeue one item and attempt it now. |
| `POST /api/outbox/:id/confirm` | Manual fallback acknowledgement (optional `externalRef`, `reference`, `note`). |
| `POST /api/outbox/:id/cancel` | Cancel an unacknowledged item (`reason`). |

### Schema — migration v9 (branch-local placeholder)

`external_service_outbox_contracts` is **v9 on this branch**. Merge order may assign v9/v10…;
renumber only the version (and its name if required by the merge), not the schema contract.
It rebuilds `outbox` (states + retry/ack/source columns; legacy `pending→queued`,
`sent→confirmed`, other states kept, no data loss) and adds `outbox_attempts` (append-only-by-
delete history; `(outbox_id, attempt_no)` unique). `MIGRATIONS` stays contiguous 1..9, so the
migration contiguity and backup `schemaVersion = MIGRATIONS.length` tests pass unchanged.

## Offline simulation evidence (expected → observed)

| Acceptance scenario | Simulation | Observed |
| --- | --- | --- |
| 1. Disconnect during action; local sale remains responsive and the external operation is visibly pending. | Default gateway (`provider_not_configured`): UPI/card sale; dispatch. Also scripted `unavailable` capability for a placed PO and an outbound message. | Sale `200` immediately: invoice, stock decrement, ₹34 cash movement, pending ₹50 UPI tender; no cash/ledger/payment row for UPI; shift expected ₹2,034 and pending digital ₹50; outbox row `queued` → `unavailable` (`CAPABILITY_UNAVAILABLE`, 0 attempts, no provider call); capabilities list the backlog and manual fallback. PO is already `placed` and a message request is stored while the provider is unavailable. |
| 2. Reconnect/retry receives acknowledgement exactly once. | Fake provider: attempt 1 never answers (2 s policy → 40 ms in test); restart the DB; attempt 2 acknowledges with its reference, amount and idempotency key. | Attempt 1 → `pending` (`PROVIDER_TIMEOUT`, `nextAttemptAt` = now + 1 s). Restart preserves the row and history. Due attempt 2 → `confirmed` (`externalRef`, `provider`, `providerStatus`, `providerAcknowledgedAt`); the existing tender becomes confirmed once (2 events total: recorded + confirmed), one `tender.confirmed` and one `outbox.confirmed` audit, 2 attempt rows. Repeat dispatch = 0 considered / no provider call; retry = 409. No extra sale, tender, cash movement, ledger row or payment. One idempotency key for every attempt. |
| 3. Invalid or duplicate provider response cannot create extra payment/order/messaging record. | Ack missing reference; wrong amount; wrong idempotency key; bad timestamp; then a corrected ack. Also: provider ack arrives after an in-flight manual confirmation; duplicate dispatch after confirmation; cancelled PO never transmitted. | Each invalid ack → `failed` (`INVALID_PROVIDER_RESPONSE` / `PROVIDER_AMOUNT_MISMATCH` / `PROVIDER_IDEMPOTENCY_MISMATCH`), tender still `pending`, 0 confirmed events, no payment/cash/ledger row. Corrected retry → exactly one confirmation. In-flight race: manual confirmation stays authoritative, late ack only appended to attempt history, one tender confirmation event, one outbox row/audit. A cancelled PO's supplier-order row is `cancelled` and never attempted; retry/confirm on it 409. |
| Bounded retry/backoff | 3 attempts: timeouts at t0 and t0+1 s, provider error at t0+3 s; then manual fallback; separate card item exhausts retries, provider recovers, operator retries. | Backoff 1 000 ms then 2 000 ms (capped by 4 000 ms policy); attempt 3 → `failed` (`PROVIDER_ERROR`), attempts 3/3, no confirmation/payment. Manual confirm → `confirmed` (`provider: manual`, external ref, 3 attempts stay recorded, no provider call). Manual retry of the failed card row resets the *run* (budget 3→6, attempt number 4) and confirms once; attempt history [timeout, timeout, timeout, acknowledged]; `outbox_attempts` DELETE rejected as append-only. |
| Supplier order & messages | Placed PO; provider ack; unavailable PO confirmed by phone; cancelled PO; outbound message + network integration with retryable rejection then ack; idempotent enqueue. | PO place never calls the provider; ack confirms the outbox row only (PO stays placed, no new PO/stock/ledger). Phone confirm records `PHONE-ORDER-77` with 0 attempts. Cancelled PO → outbox `cancelled` (`SOURCE_CANCELLED`), no send. Message enqueue replay returns the same row, a different payload under the same key → 409; dispatch acks the message once; integration `UPSTREAM_BUSY` → `pending` → backoff → ack; degraded capability still attempts and is reported as `degraded`. |
| RBAC / audit | Cashier, stock clerk, pharmacist and unauthenticated requests; owner actions. | Cashier can read status and act only on digital-payment verification; supplier/message actions 403; stock clerk cannot read; pharmacist read-only; unauthenticated 401; audit counts for enqueued/confirmed/failed/retried/cancelled and tender.confirmed are asserted. |
| Restart | Close SQLite connection and reopen the same data dir between the timeout and the retry. | Pending row, attempts, next-attempt time and pending tender survive; the retry after restart confirms once. |

## Results (local, macOS, synthetic)

- `npx tsc --noEmit` — clean.
- `npx vitest run tests/integration/external-degradation.test.ts` — **8 tests passed**.
- `npx vitest run` — **39 files / 326 tests passed** (baseline on main `9a838b4`: 38 files / 318 tests; this adds 8 tests). Full-suite evidence and CI results are recorded in the PR.
- The suite is deterministic and takes ~3–5 s; it uses the seeded store, a 1 000/2 000/4 000 ms retry policy, a 40 ms timeout and the harness's injected clock. The fake gateway is clearly named `fake-provider (synthetic fixture)`.

## Findings, limits and follow-ups

- **No real provider connectors** (P2 scope): UPI/PSP/card verification, distributor order transmission, SMS/WhatsApp delivery, cloud sync and online filing remain synthetic or manual. The gateway contract (`ExternalGateway.dispatch` / `capabilities`) is the seam an approved connector would implement. No provider credentials, network calls or settlement logic exist in this PR.
- **Dispatch is explicit** (`POST /api/outbox/dispatch` / the UI "Attempt due now" button, or `retry`). There is no background timer or automatic reconnect detector; this avoids retry storms and hidden network activity, and is deterministic in tests. A future connector/daemon may call the same service.
- **Provider configuration** is a server-side injection (`createApp({ externalGateway, outboxPolicy })`); there is no per-store provider settings UI. The default is honestly `unconfigured`.
- **Outbox is per store** (like the rest of the schema). Multi-store/tenant-level provider config, webhook callbacks, bank-statement import for bulk reconciliation and per-attempt jitter are not included. `outbox_attempts` rows transition `in_flight` → final outcome (so not immutable against raw-SQL updates; DELETE is blocked). The source record is authoritative for tender status; the outbox is its durable verification/send record.
- **Migration v9 is a branch-local placeholder**; merge order will assign v9/v10. If renumbered, update only the version number/name in `MIGRATIONS` and this note.
- **UI evidence:** Settings → External services (owner: capabilities, outbox table, inline manual-confirm form; 1024 layout; cashier: digital-only actions; pharmacist: read-only). Screens are captured separately at the code head and approved by the conductor; see the PR `Screenshots / evidence` section. The existing Billing/Closing pending-tender confirm/fail workflow is unchanged and still the primary counter manual path.
- **Not covered:** real WAN/firewall/network loss, real PSP/bank/distributor/SMS services, Windows/low-end hardware, power-loss during the in-flight provider call (the durable `pending` + `in_flight` attempt design is asserted, not crash-injected), real concurrency across processes, and wall-clock backoff timing beyond the deterministic policy assertions. #86 stays **In Progress** for those external/hardware acceptance gates.
