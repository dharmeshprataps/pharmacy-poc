# Final post-wave acceptance audit — 22 Dec 2026 (main `23a052f`)

**Recorded:** 22 Dec 2026, 22:50 UTC · **main:** `23a052f00230f516eaebceb0a50caf02e01b963a` · **task:** task-89 · **owner:** conductor

Final audit of the post-owner-UX wave merged after the [post-UX follow-up audit](2026-12-22-post-ux-followup-audit.md)
(main `f6ee2df`): the ON-02 opening import (#116), SYS-14 encrypted backups
and guided restore (#117), the SYS-03 seven-simulated-day exercise (#118),
CRM-02 reservation expiry/consume-on-sale lifecycle (#115), the FIN-01
owner-acknowledgement + post-close-correction follow-up (#119), and the
SearchForm autofocus-race bugfix (`#120`). It re-reads the issue
criteria, merged evidence, conductor screen approvals, architecture signoffs
and recorded gaps.

> **Supersedes counts:** the post-UX follow-up audit at `f6ee2df` recorded
> **7 Done / 55 In Progress / 26 Todo** with `#35` newly Done. This record is at
> main `23a052f`: **8 Done / 59 In Progress / 21 Todo**.
> **#2 ON-02 is newly Done.** **#84 SYS-14, #83 SYS-13, #73 SYS-03 and #80
> SYS-10 moved Todo → In Progress** (merged/partial work with recorded gaps);
> #57, #60, #72 and the other In Progress requirements stay In Progress.
> No other status changes.

## What merged since the post-UX follow-up audit (`f6ee2df` → `23a052f`)

| PR | Requirement / task | Head → merge commit | Screens / approvals |
| --- | --- | --- | --- |
| #114 | post-UX follow-up audit record (task-66) | `ca863eb` → `4fd878c` 21:00:52Z | n/a (docs) |
| #116 | #2 ON-02 opening catalogue, parties, opening lots/balances import (task-71) | `a9a6b77` → `2683edb` 21:32:18Z | 9/9 at `a9a6b77` (capture `d12bc9b`); architecture approved |
| #117 | #84 SYS-14 encrypted consistent backups + guided restore owner UI (+ #83 crash-safe restore recovery) (task-70) | `6872f0b` → `1d90ff9` 21:55:08Z | 16/16 at `6872f0b` (capture `8c60c13`); architecture approved |
| #118 | #73 SYS-03 seven-simulated-day offline-first store exercise (test-only) | `03739a1` → `2ef6cd6` 21:34:53Z | n/a (test-only) |
| #115 | #57 CRM-02 reservation expiry sweep + consume-on-sale lifecycle (task-73) | `978d2d9` → `2124203` 22:09:16Z | n/a (no UI); architecture approved |
| #119 | #60 FIN-01 follow-up: owner variance acknowledgement + linked post-close corrections (task-72) | `cdce13b` → `9a838b4` 22:26:03Z | 12/12 at `cdce13b` (capture `05acc92`); architecture approved |
| #120 | SearchForm 40 ms autofocus timer race fix + regression test (task-88) | `6752c0b8810af413014b9f7915cca9495fdf42b1` → `23a052f` 22:44:10Z | n/a (behaviour-only; no visual redesign) |

All UI PRs were conductor-approved per screen at the exact frozen heads,
architect-signed where required, reviewer-approved and merged by the
reviewer-owned gate with green required checks. **No open PRs from the
#114–#120 batch** at this snapshot.

> **Next wave (NOT in this snapshot):** PRs **#121** (SYS-15 signed offline
> updates; migration v9→v10 once #122 lands) and **#122** (INV-08 cold storage
> + excursion quarantine; migration v9) opened at/just after this `23a052f`
> snapshot. They are **not covered by this audit**; their merges require a
> follow-up status/README/audit update.

## Verification at `23a052f`

- **PR #116** at `a9a6b77` (code `d12bc9b`): tsc clean; build OK; import tests
  **15/15** (8 unit + 7 integration); full vitest **30 files / 256 tests**;
  9-screen manifest valid (capture-head bound); Windows x64 CI pass; migration
  v5 (`onboarding_import_staging`) + migration-integrity tests; architecture
  approved.
- **PR #117** at `6872f0b` (code `8c60c13`): tsc clean; build clean; full
  `npm test` **36 files / 294 tests**; `ui-backup.spec.ts` 2/2; migration v6
  (`backup_settings_and_run_diagnostics`) with v5→v6 upgrade test; 8
  deterministic simulated-crash tests; full Playwright 66 passed / 1 failed at
  that head (the pre-existing autofocus race, fixed by #120); Windows x64
  CI pass; architecture approved.
- **PR #118** at `03739a1`: tsc clean; new `seven-day-offline.test.ts` 2 tests;
  full vitest **29 files / 243 tests**; 15/15 consecutive clean runs; CI
  verify + Windows x64 pass.
- **PR #115** at `978d2d9` (code `dfe3d16`): tsc clean; build OK;
  `reservation-lifecycle.test.ts` **17 tests**; full vitest **37 files / 311
  tests** (host-load transport flakes noted and rerun green); CI verify +
  Windows x64 pass; architect signoff at exact head; migration **v7**
  (`reservation_lifecycle_links`).
- **PR #119** at `cdce13b` (code `05acc92`): tsc clean; build OK; backend
  **38 files / 318 tests**; finance tests 8; migration/backup tests 12;
  Playwright **68 passed / 1 failed** — the single failure was
  `ui-ux-chemist.spec.ts:371` catalogue keyboard journey, reproduced on clean
  main and fixed by #120; migration **v8**
  (`shift_variance_acknowledgement_and_corrections`) after v5/v6/v7; 12-screen
  manifest valid; architect approved.
- **#120** (SearchForm autofocus race): tsc clean; build OK; new fake-timer unit tests (`tests/unit/search-autofocus.test.ts`) + deterministic delayed-timer Playwright regression (fails against the old `Ops.tsx`, passes with the fix); previously failing `ui-ux-chemist.spec.ts:371` journey passes 5/5 repeats; **full Playwright 70/70**; full vitest **39 files / 321 tests**; CI verify + Windows x64 pass; merged by reviewer gate at `23a052f`.
- **This audit pass:** `agent-screens validate --pr 116|117|119` all OK at
  their heads; `node --test scripts/agent-*.test.mjs` **132/132**; `node
  scripts/agent-board.mjs sync --check` OK; Project re-read after the status
  writes: **8 Done / 59 In Progress / 21 Todo**.

## Rule applied

Done only where every functional-scope item, acceptance scenario and mandatory
owner-UX criterion are demonstrated by merged, reviewed evidence on `main`.
Cross-cutting physical evidence — real Windows x64 4 GB/HDD/125% display,
printer/scanner, physical Android camera/OCR/transfer, real power cut, 25k
lookup P95 — remains tracked under #72/#80 and the Project README and is
**not** inferred from CI, screenshots, emulator runs or simulated harnesses.
This audit's new Done (#2) covers merged functional scope, acceptance
scenarios, screens and architecture; the cross-cutting hardware/benchmark item
is not claimed.

## Newly Done — #2 ON-02 Opening catalogue, lot inventory and balances import

**Evidence on main:** PR #116 (`2683edb`; head `a9a6b77`; 9/9 conductor screens
at `a9a6b77`; architecture approved); no open requirement gap found.

| Criterion | Merged evidence |
| --- | --- |
| Downloadable local templates for product variants, suppliers, parties, opening lots, balances with known columns/units | 5 locally generated CSV/XLSX templates (`GET /api/imports/templates`, no network); columns/units/required/example notes; `opening-import-templates-1366`; empty-state honest |
| Load into staging; preview row-level validity/conflicts; map source IDs to internal SKU/party IDs before approval | Staging batch + rolled-back dry-run preview; row reasons `AMBIGUOUS_PACK`, `INVALID_EXPIRY`, `UNKNOWN_SUPPLIER`, `UNMATCHED_PRODUCT`, `UNMATCHED_PARTY`, `ZERO_BALANCE`, `SKU_EXISTS`; `opening-import-preview-blocked-lots-1366`, `-blocked-balances-1366`, `-mapping-product-1366` (duplicate SKU never silently merged; one-click map to existing), `-mapping-parties-1366`; mapping reuses masters without overwriting |
| Post opening quantities via traceable opening movements; opening dues via dated ledger references; duplicate protection; reconciliation summary | Opening lots via `inventory-core.createLot` + `appendStockMovement` (`type=opening`, `is_opening=1`, `source_type=import_opening`, `source_id=batch`); opening dues via dated append-only `ledger_entries` (`entry_type/doc_type=opening`); content-hash partial unique index + applied source keys + unique opening refs + approval idempotency key; `opening-import-ready-1366/1024` (reconciliation: 1 lot × 30 base units, cost/value ₹150; supplier payable ₹500, customer advance ₹100), `-approved-1366`, `-history-1366`; preview posts nothing |
| Acceptance 1: 2 products with multiple lots and an opening supplier balance, reconciled | Integration test: starter import → 2 products, 1 supplier, 2 customers, 4 opening lots, 4 traceable opening movements (390 base units, 229500 paise), 2 dated opening ledger entries (₹12,500 supplier payable, ₹2,400 customer receivable); no business rows before approval |
| Acceptance 2: re-upload same file rejected as duplicate; ambiguous pack / unknown supplier / malformed expiry remain in preview | Content-hash / applied-key / opening-reference duplicate guards; blocked fixtures keep ambiguous pack, malformed expiry, unknown supplier, unmatched rows in preview and reject approval with `IMPORT_NOT_READY` while posting nothing; duplicate re-upload acknowledged/rejected |
| Acceptance 3: interrupt import and retry without duplicating approved rows | Interrupted approval rolls back everything; retry with the same approval key posts once (integration test); replay/duplicate guards |
| Permissions / validation / atomicity | Owner-only approval (server authoritative); shared domain validation re-run inside the approval transaction; append-only audit; migration v5 staging tables only |
| Screens / 1024 / reconciliation accuracy | 9/9 screens at `a9a6b77` (capture `d12bc9b`); 1024 ready state no page-level overflow; **conductor found and rejected 3 screens** at `bd987e8` because the reconciliation card contradicted itself (`30 base units` vs hardcoded `12 strips × 10 = 120 base units`); fixed to derive the sentence from the actual rows (`This batch: 3 packs × 10 = 30 base units.`), with unit/integration assertions + capture guard; re-approved 9/9 at `a9a6b77` |
| Migration / tests / review | Migration v5 (`onboarding_import_staging`) + migration integrity tests; 15 import tests; full vitest 30/256; architecture approved; reviewer gate merged |

**Scope limits recorded (not open requirement gaps):** one dataset per file
(first XLSX sheet only); no in-grid row editing (correct a bad file and stage a
new batch); extra unrecognised columns ignored; 5 MB / 2000 rows per file and
10 files / 5000 rows per batch; mapped rows reuse existing masters and do not
validate other cells against the master; archived product opening lots blocked;
no real Tally/ERP export or PDF statement; owner-only approval; preview is a
rolled-back write transaction and slower near the row cap. **No real
Windows/Android hardware or benchmark evidence** — cross-cutting #72/#80, not
claimed.

## Reassessed — stay In Progress (exact remaining gaps)

### #84 SYS-14 Consistent encrypted backup and guided restore — In Progress
**Delivered (PR #117 `1d90ff9`; 16/16 screens at `6872f0b`; architecture
approved):** consistent `VACUUM INTO` SQLite snapshot + attachment key +
encrypted attachments (each decrypted/verified) + config/README + checksummed
manifest with per-table counts/aggregates; AES-256-GCM envelope with
scrypt-derived passphrase key and locally stored derived key for schedules;
scheduled daily/hourly + manual backup to a separate destination with retention
and verified success; backup health with last success/failure, actionable
failed-destination warning, history; guided restore preflight (verification,
store/stock/invoice/ledger/user/attachment summary, integrity + checksum +
disk-space checks, replacement deltas), explicit `RESTORE` confirmation,
staged restore applied on next start with pre-restore safety backup, restart
guidance, cancel (existing install) and rollback; owner-only + cashier 403;
fresh-Setup “Restore from a backup instead” entry, wrong-passphrase error,
summary and staged restart (manual-abandon guidance; no owner session on fresh
install); migration v6; 8 deterministic simulated-crash tests (interrupted
swap recovery, fatal partial rollback, stash put-back failures) + v5→v6 upgrade
tests; 36 files / 294 tests.
**Remaining:** real Windows clean-install restore with the portable package
(NTFS ACLs, file locks, installer); physical USB/HDD unplug or read-only media;
a genuinely full partition during writes; the **≤30-minute restore target on
4 GB/HDD hardware** and a real power cut inside the file swap (simulated crash
states only); fresh-install staged restore cannot be cancelled from the UI
(restart applies it; manual abandon = stop app + delete `restore-pending.json`
+ `restore-staging/`; Back only returns to setup); passphrase custody is the
authenticity boundary (no separate signing key; no passphrase recovery);
backup runs synchronously on the Node event loop (≈70 ms for the 2.4 MB
fixture; longer for large stores); rollback copies are plaintext, newest 3
retained; failed-run rows record the intended timestamped `archivePath`
(minor); no 125% backup captures (1366 + 1024 only). **#83/#84 stay In
Progress.**

### #83 SYS-13 Crash, power interruption and low-disk recovery — In Progress
**Delivered (PR #117 + #118 + prior foundation):** crash-safe interrupted
restore-swap recovery and fatal partial-rollback semantics (never opens
half-applied data; recovery failures stop startup with marker/rollback kept);
8 deterministic simulated-crash tests for stash/apply/mid-rollback/put-back
failures; `ROLLBACK_STAGING_FAILED` fatal when put-back incomplete; migration
integrity guard; disk-space precheck (2.9 MB needed vs 23.21 GB free in the
restore capture); low-space/backup-destination failure shown as actionable
errors with recorded failure; seven-day exercise restarts + cold start
(#118); transactional/idempotent posting tests from prior slices.
**Remaining:** real abrupt process kill or power loss **during receipt/sale
posting** (simulated crash coverage is for the restore swap; seven-day exercise
is simulated), a genuinely full/read-only disk or low-space write error during
posting/import (not just restore preflight), real Windows/NTFS and physical
media failure; real power-cut recovery with documented device/limitations;
hardware benchmark. **In Progress** (was Todo).

### #57 CRM-02 Customer request through shortage, receipt and fulfilment — In Progress
**Delivered (PR #115 `2124203`; head `978d2d9`; architecture + reviewer
approved; no UI):** reservation expiry sweep (elapsed `expires_at`, expired lot,
active-recall precedence → `recalled`; recall wins; `createRecall` sweeps
immediately), consume-on-sale inside the sale commit (reserved-state outflows,
partial reservation split rows, `sales.customer_request_id`, auto-link only an
unambiguous single ready/partially_ready request, explicit request/reservation
validation, `RESERVATION_EXPLICIT_LOT_CONFLICT`), request/shortage
reconciliation, release/cancel sweep, explicit `POST /api/reservations/expire`,
migration v7; 17 lifecycle tests; 37 files / 311 tests; CI verify + Windows
pass.
**Remaining:** POS UI does not send `customerRequestId`/`reservationIds` (auto-
link only for a single unambiguous request; request UI linking pending); Rx
revalidation at completion; void/return of a request-linked sale does not
reopen/reduce the request or restore consumed reservation rows (`completed`
can show remaining > 0; shortage not rolled back); no background expiry timer
(lazy sweep + explicit endpoint; external scheduler needed for unattended
expiry); lazy GET sweeps can be triggered by read-only roles (accepted POC
exception); date-only `expiresAt` = midnight UTC; legacy manual completion
path remains; non-blocking audit-label nit: `createRecall`'s store-wide sweep
passes reason “Lot batch recalled” to unrelated elapsed holds (their
`after.sweepReason` is correct); no hardware. **#57 stays In Progress.**

### #60 FIN-01 Cash shift opening, expenses and daily close — In Progress
**Delivered (PR #119 `9a838b4`; head `cdce13b`; 12/12 screens at `cdce13b`;
architecture approved; plus PR #109/#105):** owner variance acknowledgement
(pending alert/queue “Awaiting owner ack”, owner-only note required, who/when/
note appended, closed snapshot unchanged, queue clears), cashier read-only and
accountant correction-only RBAC, linked post-close corrections (cash correction
posts to the current open effect shift; ledger correction to customer/supplier;
append-only SC-nnnn rows with reason/reference/audit; original closed shift
immutable; recorded expected/counted/variance unchanged while *analytical*
adjusted expected/variance are clearly labelled; effect-shift attribution;
reversal by another linked correction); migration v8 (2 tables + 8 triggers;
v7→v8 upgrade test); 12 screens incl. 1024×768; finance/migration tests; backend
38 files / 318 tests; Playwright 68/1 (autofocus race → fixed by #120).
**Remaining:** no direct drill-down to the underlying transactions / pending
tender reconciliation from the closing state (tender totals only; separate
Reports/Invoices links); no separate local closing-query timing; physical
Windows 125% display + low-end hardware benchmark (#72/#80); #72 cross-module
gaps; acknowledgement is owner-role-only (no delegation/auto-ack); cash
corrections require an open effect shift; ledger corrections are dated the
current business date; corrections cannot be edited/voided (reverse with
another correction); no 125% closing capture in this PR. **#60 stays In
Progress.**

### #73 SYS-03 End-to-end offline-first store operation — In Progress
**Delivered (PR #118 `2ef6cd6`; test-only; head `03739a1`):**
`tests/integration/seven-day-offline.test.ts` — 2 tests: seven simulated days
over a fixed harness clock (`PUT /api/store` business date): startup → receipt →
Rx verify → POS/print → return → reorder → daily close → restart, reconciling
16 sequential invoices `DEMO0001`–`DEMO0016`, 248,500 sales, 2 returns /
9,501 refunds, COGS 1,099 − 53 = 1,046, tax reconcile, restarts; plus cold
start without the demo seed (first-run setup → receipt → POS → restart, same
session/data). 29 files / 243 tests; 15/15 clean runs; CI verify + Windows x64
pass.
**Remaining:** test-only **simulated** exercise (no browser/normal-UI journey,
no real thermal/A4 print, no real WAN-off/offline PC, no real 7-day wall-clock
drill); fixed harness clock, not evidence for Windows/hardware, power loss,
backup/restore, concurrency; findings not fixed: `PUT /api/store` silently
ignores `receiptPrinter` and `legalName` (pre-existing), a PO receipt does not
auto-fulfil the linked shortage (operator confirms; documented), partial-return
cumulative rounding (1-of-5 return of ₹150 credits ₹30.01, tax reconciles),
dashboard `collections` is gross (refunds in shift summary), seeded shift has
no `opening` cash row yet reconciles. **In Progress** (was Todo).

### #72 SYS-02 Low-resolution keyboard-first Windows UI — In Progress
**New evidence this wave:** ON-02 Opening import screen follows the shared
shell/owner-only pattern (#116; 1024 ready capture); FIN-01 owner ack +
post-close corrections with 1024 captures and cashier/accountant RBAC (#119);
**SearchForm 40 ms autofocus timer race fixed** (#120) — the
`ui-ux-chemist.spec.ts:371` catalogue keyboard journey now passes with a
regression test; full Playwright at the merged head 70/70.
**Remaining (unchanged):** no scanner-emulation (barcode-wedge) journey; full
keyboard-only invoice search/detail/returns not automated; no per-section
collapsible nav/density control; no persisted Reports date range, Closing
selection, invoice search or scroll position; 125% primary task/result/action
fully verified only for Overview/Closing/Billing (receiving/reorder/expiry
no-overflow only; backup/pairing screens have 1024, not 125% equivalents);
physical Windows 125% display, 4 GB/HDD baseline, real printer/scanner/
keyboard; #80 benchmark; #13/#46/#48/#51 compact UX; #67/#60 residuals; real
phone/USB/NIC. See PR109/PR117/PR119 risks.

### #80 SYS-10 Low-end Windows performance benchmark and resource budgets — In Progress
**Recorded:** 4× CPU-throttled Chromium local-only workload on macOS — 11
steps, 2590 ms total, 53 loopback requests, 0 external requests
(`2026-12-22-ui-chemist-ux-workload.md`); Playwright journeys and 97-screen
capture evidence for the owner-UX batch; CI Windows x64 pass.
**Remaining:** physical Windows x64 4 GB/HDD baseline; bundled Runtime +
browser footprint; 25k-product lookup P95 (#81); offline installer; physical
printer/scanner/phone; real 125% display. Runner/CI/throttled/simulated runs
are not hardware evidence. **In Progress** (was Todo; partial workload
evidence exists).

### Unchanged
#35 PUR-02 stays Done (prior audit). **#45 PUR-12** (95% exact-match per
critical field on held-out/real layouts, 2–3 real supplier formats, two-page
sample, review/correction timing, real Android OCR — unchanged),
**#43/#44** (real phone camera/OCR/latency; real LAN/hotspot transfer, real
USB/NIC, real-Windows validation; host task-60 delivered by #113),
**#7/#18/#19/#23/#24** (POS residuals from prior audit), **#67** (dashboard
residuals), **#13/#46/#48/#51** (compact ops UX) and the remaining owner-UX
requirements keep their prior audit comments and gaps. **No other Done claims.**

## Playwright autofocus-race fix — PR #120 (task-88)

**Finding (not a flaky test — a production race).** At `9a838b4` the full
Playwright run failed `tests/e2e/ui-ux-chemist.spec.ts:371`
(keyboard-selectable catalogue rows: `firstView` not focused after ArrowDown,
sometimes later Enter/Medicine record). Lead root-caused it to `SearchForm`
(`src/client/components/Ops.tsx`): a 40 ms `setTimeout` autofocus effect called
`focus()` + `select()` unconditionally; under load it fired **after** the
operator/test had typed, submitted and ArrowDown-moved focus to the first
result button, stealing focus back to the search input and selecting the query
(failure screenshot showed “Demo Para” selected). The same failure reproduced
on clean main and was seen at the previous heads (66/1 at #117, 68/1 at #119).
**Fix (PR #120, head `6752c0b8810af413014b9f7915cca9495fdf42b1`, merged `23a052f`):**
autofocus helpers only focus/select when the active element is body (or null/html) or already the search input (`searchAutofocusEligible`/`applySearchAutofocus`/`scheduleSearchAutofocus`); timers never steal from buttons/links/selects/textarea/other inputs/contenteditable; initial autofocus/select and `/` shortcut unchanged; timer cancelled on unmount. tsc clean; build OK; new fake-timer unit tests (`tests/unit/search-autofocus.test.ts`) + deterministic delayed-timer Playwright regression (fails against the old `Ops.tsx`, passes with the fix); previously failing `ui-ux-chemist.spec.ts:371` journey passes 5/5 repeats; **full Playwright 70/70**; full vitest **39 files / 321 tests**; CI verify + Windows x64 pass; merged by reviewer gate at `23a052f`.
**Audit note:** earlier “unrelated/environmental” characterisations of this
failure in PR #117/#119 bodies are superseded — it was a real autofocus race
in production code and is now fixed with a deterministic regression test. No
separate issue is needed; the fix PR is the record. Residual watch item:
other delayed-focus patterns should not steal focus from interactive elements
in future screens.

## Non-blocking observations / residual follow-ups

- **Playwright autofocus race** — fixed by #120 (above); previous flake
  notes superseded.
- **PR #118 findings (not fixed):** `PUT /api/store` silently ignores
  `receiptPrinter` and `legalName` (pre-existing; returns 200 but keeps old
  values); a PO receipt does not auto-fulfil the linked shortage (operator
  confirms; documented). By-design notes: partial-return cumulative rounding,
  gross `collections`, seeded shift without an `opening` row but reconciled,
  `GET /api/users` `active: 1` shape.
- **PR #115:** `createRecall` store-wide sweep reason-label nit; lazy GET
  sweep writes by read-only roles (accepted POC exception); no background
  expiry timer; void/return non-reopen; date-only `expiresAt` midnight UTC.
- **PR #117:** fresh-install staged restore has no UI cancel (manual abandon);
  passphrase custody is the authenticity boundary; backup runs synchronously
  on the Node event loop (≈70 ms / 2.4 MB); plaintext rollback copies newest 3
  retained; failed-run `archivePath` minor; no 125% backup captures.
- **PR #119:** owner-only acknowledgement; cash correction needs an open
  effect shift; corrections append-only (reverse via new correction); ledger
  corrections dated current business date; no closing drill-down/timing.
- **PR #116:** no in-grid row editing / one dataset per file / first XLSX
  sheet only / row & file caps; no real Tally/ERP export; mapping reuses
  masters without overwriting.
- **Earlier residuals still open:** OCR 95% accuracy / real supplier formats /
  two-page sample / review timing / real Android OCR; real phone-to-PC LAN/
  hotspot, real USB/NIC, real-Windows validation; physical Windows 125% + 4 GB/
  HDD + printer/scanner; 25k P95; `.xlsx` E2E and CSV column-mapping UI; no
  standalone OCR review save; pending-tender confirm only in success panel;
  supply-tab hover contrast; consumed pairing-code countdown; generic “server
  not reachable” copy; 125% layout-equivalent only.
- **Hardware/field validation:** never claimed; remains the acceptance gate
  for #72/#80/#83/#84/#43/#44.

## Records written in this pass

- **Project README refreshed** (22 Dec 2026, 22:50 UTC; main
  `23a052f`): counts **8 Done / 59 In Progress / 21 Todo**; batch
  #114–#120/#116/#117/#118/#115/#119 merged; **#2 ON-02 Done**;
  Playwright autofocus fix; remaining gaps; no open PRs.
- **GitHub Project statuses:** #2 ON-02 → **Done** (issue closed `completed`,
  `status:done` label, Project status verified); **#84, #83, #73, #80 →
  In Progress**; all 88 items re-read: **8 Done / 59 In Progress / 21 Todo**
  (Done: INV-05 #14, ON-02 #2, SYS-06 #76, PUR-02 #35, PUR-04 #37, PUR-07 #40,
  RX-02 #30, RX-04 #32). No other status changes.
- **Issue comments (8):** #2 Done evidence + scope caveat; reassessments on
  #84, #83, #57, #60, #73, #72, #80. Prior comments stand for unchanged issues.
- **`docs/agent-ops/board.json`:** mergeState main `23a052f00230f516eaebceb0a50caf02e01b963a`
  (`previousAudit` = f6ee2df), merged #90…#120 (32 PRs incl.
  #114–#120), inReview [], lastAudit done/inProgress/todo lists +
  statusCounts 8/59/21, `finalWaveAudit` record; `README.md`, `LOOP.md`
  updated; test expectations updated.
- **Docs PR:** #this PR (`docs/final-wave-audit`) (`docs/final-wave-audit`) — this audit note,
  README/LOOP/board and agent-board/repo test expectations (132/132 script
  tests; `board sync --check` OK; screens validated at their heads). No
  application code changed in this docs PR.
