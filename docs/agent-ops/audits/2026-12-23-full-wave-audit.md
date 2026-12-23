# Full-wave acceptance audit — 23 Dec 2026 (main `2a75dcc`)

**Recorded:** 23 Dec 2026, 01:55 UTC · **main:** `2a75dccf4138c0acd82dfa9995d0ea431153e8bc` · **task:** task-121 · **owner:** conductor

Full-wave audit of the seven feature PRs merged after the
[final post-wave audit](2026-12-22-final-wave-audit.md) (main `23a052f`):
INV-08 cold storage (#122, migration **v9**), SYS-15 signed offline updates
(#121, **v10**), FIN-06 accounting journals (#125, **v11**), CRM-04
phone/message orders (#126, **v12**), SYS-16 external-service degradation and
outbox (#124, **v13**), PUR-08 desktop PDF/OCR fallback (#127, **v14**) and
ON-03 guided legacy ERP migration (#128, **v15**). It re-reads issue
criteria, merged evidence, conductor screen approvals, architecture signoffs
and recorded gaps.

> **Supersedes counts:** the final post-wave audit at `23a052f` recorded
> **8 Done / 59 In Progress / 21 Todo**. This record is at main `2a75dcc`:
> **8 Done / 66 In Progress / 14 Todo**. The **Done list is unchanged** —
> #2 ON-02, INV-05 #14, SYS-06 #76, PUR-02 #35, PUR-04 #37, PUR-07 #40,
> RX-02 #30, RX-04 #32. **#17 INV-08, #85 SYS-15, #65 FIN-06, #59 CRM-04,
> #86 SYS-16, #41 PUR-08 and #3 ON-03 moved Todo → In Progress** (merged
> implementation with recorded residuals). #57/#60/#72/#80/#83/#84/#73 and
> the other In Progress requirements stay In Progress.

## What merged since `23a052f` (git history order)

| PR | Requirement / task | Final PR head → merge commit | Merge time (UTC) | Screens / architecture |
| --- | --- | --- | --- | --- |
| #123 | final post-wave audit record (task-89) | `80adbe0` → `9368d45` | 22:50 | docs only (reviewer-4) |
| #122 | #17 INV-08 cold-storage locations, temperature log, excursion quarantine (task-92) | `813de05` → `aa27795` | 23:22:03 | 5/5 at `813de05`; architecture approved |
| #121 | #85 SYS-15 signed, versioned offline updates + safe migrations (task-90) | `640b5b0` → `17fcfcf` | 23:38:06 | 9/9 at `640b5b0`; architecture approved |
| #125 | #65 FIN-06 balanced accounting journals, trial balance, accountant export (task-91) | `da2ea54` → `6f314bd` | 00:02:02 | 10/10 at `da2ea54`; architecture approved |
| #126 | #59 CRM-04 staff-entered phone/message orders with pickup & delivery | `c1529f7` → `a2b6a17` | 00:30:04 | 17/17 at `c1529f7`; architecture approved |
| #124 | #86 SYS-16 offline external-service degradation, outbox, payment verification (task-94) | `0d74a8d` → `1fcc9e7` | 01:00:02 | 7/7 at `0d74a8d`; architecture approved |
| #127 | #41 PUR-08 desktop OCR / PDF-text extraction fallback (task-95) | `2f477ec` → `fdb3488` | 01:19:23 | 9/9 at `2f477ec`; architecture approved |
| #128 | #3 ON-03 guided legacy ERP migration and reconciliation | `1d3338a` → `2a75dcc` | 01:45:33 | 13/13 at `1d3338a`; architecture approved |

The seven feature PRs were merged in migration order **v9 → v15**; each synced
`main` before its final head, and every PR's final-head checks were green
(`verify`, `Windows x64 build and test`, `pr-policy`; `auto-merge` skipped —
reviewer-owned merge after acceptance). All UI PRs were conductor-approved
per screen at the exact frozen heads (after recaptures following review /
architecture fixes); architecture signoff was recorded at the exact final
heads; reviewer gates merged. **No open PRs from the wave**; this docs PR is
the audit record.

## Verification at `2a75dcc`

Independent conductor runs on merged `main` (`2a75dcc`, macOS arm64, Node
v26.8.1, 23 Dec 2026):

- `npx vitest run --maxWorkers=4` → **50 test files passed / 462 tests passed**
  (42.9 s).
- `npm run build` → exit 0; `npx playwright test --reporter=line` →
  **82 passed (1.7m)**, including the new `ui-zz-erp-migration`,
  `ui-zz-external-outbox`, `ui-desktop-ocr` and inherited journeys.
- **CI at every final PR head:** `verify` pass, `Windows x64 build and test`
  pass, `pr-policy` pass (#122, #121, #125, #126, #124, #127, #128).
- **Migrations v1–v15 contiguous** (`src/server/migrations.ts`,
  `MIGRATIONS.length = 15`); no v1–v14 migration was edited by a later wave
  PR; each PR added its own fresh/upgrade/backup-schema tests:

| # | Migration name | PR |
| --- | --- | --- |
| 1–8 | `initial_schema` … `shift_variance_acknowledgement_and_corrections` | prior waves |
| 9 | `cold_storage_temperature_logs_and_excursions` | #122 INV-08 |
| 10 | `offline_update_jobs` | #121 SYS-15 |
| 11 | `accounting_journals_and_trial_balance` | #125 FIN-06 |
| 12 | `staff_orders_pickup_delivery` | #126 CRM-04 |
| 13 | `external_service_outbox_contracts` | #124 SYS-16 |
| 14 | `desktop_extraction_jobs` | #127 PUR-08 |
| 15 | `on03_erp_migration` | #128 ON-03 |

Per-PR evidence highlights (for full detail see each PR/issue and the audit
comments): #122 — 16 integration tests + 1 Playwright, 39 files / 328 tests
at its head; #121 — update-package 16 + updates 10 + 2 Playwright, 42 / 365,
full Playwright 73; #125 — accounting 11 (incl. B1–B5), 44 / 382, full
Playwright 74; #126 — staff-orders 13, targeted 57, full Playwright 76/76;
#124 — external-degradation 15, 46 / 415, full Playwright 78/78; #127 —
desktop OCR unit 11 + integration 11 + 3 Playwright, 48 / 438 files exist at
v14, full Playwright 81/81, macOS benchmark; #128 — ON-03 unit 9 + integration
14, targeted 57/57, full Playwright 82/82. Full-vitest runs under shared-host
load showed pre-existing suite flakes at several heads (varying files,
passing in isolation); the independent clean full run at merged `main`
`2a75dcc` is **50 files / 462 tests passed**.

This audit pass: `node --test scripts/agent-*.test.mjs` **132/132**;
`node scripts/agent-board.mjs sync --check` OK; `agent-screens validate` was
run for each PR at its final head during approval; Project re-read after the
status writes: **8 Done / 66 In Progress / 14 Todo**.

## Rule applied

Done only where every functional-scope item, acceptance scenario and mandatory
owner-UX criterion are demonstrated by merged, reviewed evidence on `main`.
Cross-cutting physical evidence — real Windows x64 4 GB/HDD/125% display,
printer/scanner, physical Android camera/OCR/transfer, real power cut, 25k
lookup P95 — remains tracked under #72/#80 and the Project README and is
**not** inferred from CI, screenshots, emulator runs or simulated harnesses.
Each wave issue's Definition of Done also requires applicable hardware /
benchmark measurement, which these slices do not claim. **No new Done in this
wave**; the seven delivered requirements move Todo → In Progress with their
exact remaining gaps below.

## Todo → In Progress — delivered evidence and remaining gaps

### #17 INV-08 Cold storage log and excursion quarantine — In Progress
**Delivered (PR #122 → `aa27795`; v9; 5/5 screens at `813de05`; architecture
approved):** configured storage locations + approved limits; temperature log
(manual/sensor/import) with observed time, operator and source; out-of-range
reading creates a pharmacist review and quarantines affected **saleable and
reserved** stock (suspending active holds); action owner, reason, dated notes,
release-to-saleable / dispose / supplier-return dispositions and history;
append-only correction history (5.2 → 6.1 superseded original retained;
measured/identity columns immutable at DB level, DELETE blocked); release
does not silently restore suspended holds; RBAC; migration v9.
**Remaining:** 1366-only captures (no 1024/125% for this screen); no physical
Windows/Android/low-end hardware validation or benchmark; stability judgments
remain pharmacist decisions (by design).

### #85 SYS-15 Signed, versioned offline updates and safe migrations — In Progress
**Delivered (PR #121 → `17fcfcf`; v10; 9/9 at `640b5b0`; architecture
approved):** Ed25519 `.phup` packages verified against the compiled-in vendor
anchor; preflight signature/compatibility/schema/payload dry-run; mandatory
pre-update encrypted backup; owner-only apply with typed `UPDATE`; single-
transaction apply with migration SQL guard, post-commit verification and
rollback/restore guidance; startup reconciliation + fatal exit 3 on invalid
recovery marker; update history; migration v10.
**Remaining:** app-binary replacement/installer (SYS-09 #79) and real
Windows/USB update flow pending; vendor key custody/HSM is synthetic POC;
downgrade/cross-version conversion out of scope; no hardware/benchmark;
upload/applying/wrong-key states test-covered but not separately pictured;
1024 capture is applied state only.

### #65 FIN-06 Balanced accounting journals and accountant export — In Progress
**Delivered (PR #125 → `6f314bd`; v11; 10/10 at `da2ea54`; architecture
approved; B5 seed-date fix):** balanced double-entry journals from committed
sources; chart/category mapping (unmatched expense blocks posting/export; no
suspense journal); trial balance with per-entry integrity check; reconciliation
of 13 control accounts to source ledgers/reports; append-only journal register
with linked reversals; accounting periods + close/reopen/frontier with
`PERIOD_CLOSED`; accountant workbook XLSX + journal-register/trial-balance
CSV; accountant RBAC; migration v11.
**Remaining:** no statutory/full accounting (VAT/TDS, fixed assets, bank
reconciliation, purchase debit-note tax, multi-currency, fiscal-year
close/filing); `1010` bank/digital clearing has no source-reconciliation
check; ON-02 opening-import→journal reconciliation not separately tested;
prior-status report filtering caveats for backdated void/return; no external
accountant review; no hardware; 1024 covers trial balance + reconciliation.

### #59 CRM-04 Staff-entered phone/messaging orders and pickup/delivery — In Progress
**Delivered (PR #126 → `a2b6a17`; v12; 17/17 at `c1529f7`; architecture
approved; review rulings):** `/orders` phone/WhatsApp/SMS intake with caller,
recorded consent, source, pickup/delivery; queue + waiting/ready/dispatched/
completed/cancelled; FEFO holds + partial-ready; Rx gate (`RX_REQUIRED` 409
blocks dispatch/billing; verified Rx link opens it); deposits as finance
customer receipts with scoped advance cover; bill preview + one-invoice-one-
order (`SALE_ALREADY_LINKED` + unique index); void/return reopens order
coherently; cancellation releases only that order's reservation; read-only
accountant view; migration v12.
**Remaining:** no online messaging integration (staff-entered only by
design); recorded consent note is the authorization evidence; no
Windows/Android hardware testing; void does not auto-unwind deposit
allocation (documented ruling); general advance settlement is a separate
flow; no background expiry timer.

### #86 SYS-16 Offline external-service degradation and retry contracts — In Progress
**Delivered (PR #124 → `1fcc9e7`; v13; 7/7 at `0d74a8d`; architecture
approved; terminal-state/single-flight/duplicate-ref fixes):** outbox state
machine + capabilities (default gateway honestly `unconfigured`, never
fabricates acknowledgement); durable outbox + attempts with idempotency,
single-flight lease, terminal-state race guards, duplicate provider-ref
rejection and legacy carry-over (v12→v13); payment verification,
supplier-order transmission and outbound-message operations; manual
retry/confirm/cancel fallbacks; Settings → External services UI; owner /
payment.manage RBAC; migration v13.
**Remaining:** no real provider connectors (UPI/PSP/card, distributor,
messaging) — `ExternalGateway` seam only; no real WAN loss, Windows/low-end
hardware, power-loss, multi-process concurrency or wall-clock backoff timing
evidence; provider config server-side only; no jitter; `outbox_attempts` uses
UPDATE for finalisation (DELETE blocked); legacy unknown kinds read-only; 1024
long identifier/status tokens wrap mid-word.

### #41 PUR-08 Desktop OCR and PDF text extraction fallback — In Progress
**Delivered (PR #127 → `fdb3488`; v14; 9/9 at `2f477ec`; architecture
approved):** desktop fallback "No phone? Extract from a PDF or image";
text-layer PDF read directly with positioned evidence (x, y, w×h, 100%
text-layer confidence); scanned PDF/PNG/JPEG read by bounded local CPU OCR
one page at a time; encrypted source + review workspace with per-field
evidence and editable rows; LOW_CONFIDENCE 35% review warnings; failure states
(`PDF_PARSE_FAILED`, `PDF_TEXT_LAYER_EMPTY`), retry/cancel; nothing
auto-drafted/posted; migration v14; macOS benchmark (text 4.19 ms, scanned
8.82 ms, PNG 21.69 ms, JPEG 48.04 ms, low-ink 20.39 ms).
**Remaining:** real scanner accuracy on arbitrary printed invoices pending
(deterministic synthetic-layout recogniser); Windows reference-PC 30 s/page,
memory and 4 GB budget **not measured**; desktop job/attachment retention not
auto-purged; no Android/device path; 18 repeated LOW_CONFIDENCE warnings;
1024 review capture covers top/source area only.

### #3 ON-03 Guided legacy ERP migration and reconciliation — In Progress
**Delivered (PR #128 → `2a75dcc`; v15; 13/13 at `1d3338a`; architecture
approved after changes requested):** `/migrations` 4-step wizard — synthetic
presets + editable per-file field mapping, dry-run ON-02 preview, side-by-side
expected vs actual opening stock/customer dues/supplier dues (+ optional
controls), explicit discrepancy resolutions, unresolved alias mapping,
bill-level liabilities; required pre-migration encrypted backup gate with
archive existence/size/SHA-256/freshness re-verification at assessment and
before approval; owner-only atomic cutover with idempotency, DB-immutable
approved `migration_runs`, one-shot stored report, provenance (per-file
SHA-256 + mapping), CSV/JSON export, history; ON-02 reuse with bypass and
duplicate guards; migration v15.
**Remaining:** presets are synthetic example layouts only (not vendor-
certified connectors; arbitrary exports use manual mapping); CSV/XLSX only;
one file per dataset via wizard; owner-entered expected totals are not
independently verified and no tolerance thresholds; no Windows/Android
hardware benchmark; approved cutover is no-undo (corrections via audited
stock/ledger workflows; recovery via pre-migration backup + restore); 1024
capture reconciled-state only; blocking-alert amounts shown in paise integers
vs ₹ in the table (unify units follow-up).

## Reassessed — stay In Progress (updated evidence, same gaps)

- **#57 CRM-02** — PR #115 reservation lifecycle stands; CRM-04 (#126) adds
  staff-order holds/invoice links on top but does not close CRM-02's remaining
  gaps (POS UI customer-request linking, Rx revalidation at completion,
  void/return reopen, no background expiry, date-only `expiresAt` midnight
  UTC, `createRecall` reason-label nit). **In Progress.**
- **#60 FIN-01** — PR #119 acknowledgement/corrections stand; FIN-06 (#125)
  journals from the same sources and reconciles cash, but no closing
  drill-down/pending-tender reconciliation, no separate closing-query timing,
  owner-only ack, corrections append-only dated current business date, cash
  corrections need an open effect shift, no 125%. **In Progress.**
- **#72 SYS-02 owner UX / 1024 / keyboard / 125%** — autofocus race fixed by
  #120; wave adds 1024 layouts for #124/#125/#126/#127/#128 and key-path
  journeys, but scanner-emulation journey, per-section density/nav, persisted
  filters/selection, 125% primary-action coverage, physical Windows/printer/
  scanner and remaining #67/#60/#80 residuals remain. **In Progress.**
- **#80 SYS-10 low-end Windows benchmark** — #127 contributes a macOS/Apple M4
  OCR benchmark (not Windows): 4 GB/HDD hardware, footprint, 25k lookup P95
  (#81), installer and physical peripherals remain. **In Progress.**
- **#83 SYS-13 / #84 SYS-14 crash, backup, restore** — #128 exercises the
  pre-migration backup gate + restore→retry path on synthetic fixtures and
  #121 uses pre-update backup/restore; real abrupt kill/power loss during
  posting, genuinely full/read-only disk, real Windows/NTFS, clean-install
  restore on target hardware and ≤30-min 4 GB/HDD target remain. **In
  Progress.**
- **#73 SYS-03 seven-day offline exercise** — coupled with #126/#128 journeys
  on the same store; still a simulated seven-day exercise over a fixed harness
  clock, not real wall-clock/offline/hardware. **In Progress.**

## Done — unchanged (8)

ON-02 #2, INV-05 #14, RX-02 #30, RX-04 #32, PUR-02 #35, PUR-04 #37, PUR-07 #40,
SYS-06 #76. No new Done claim in this wave.

## Non-blocking observations / residual follow-ups

- **#122:** 1366-only captures (no 1024/125%); one locations note wording nit.
- **#121:** package upload / in-progress applying / wrong-key & unsupported-
  version states not separately pictured (tests cover; tampered rejected
  pictured); 1024 applied-only.
- **#125:** accountant capture does not show the periods table ("no Reopen"
  test-covered); "1 expense row need"→needs; "1 control difference(s)"; 1024
  covers trial balance + reconciliation.
- **#126:** fixed pre-inspection items verified at `c1529f7`; remaining copy/
  layout nits nil blocking; void deposit allocation not auto-unwound;
  general advance settlement separate.
- **#124:** 1024 long tokens wrap mid-word; contract-reference section shows
  API contract text by design; no real connectors (P2).
- **#127:** 18 repeated LOW_CONFIDENCE warnings could be grouped by row/field;
  1024 review capture covers top/source area only; no retention purge.
- **#128:** blocking-alert amounts use paise integers while the table uses ₹
  (unify units); 1024 reconciled-only; file inputs below fold.
- **Earlier residuals remain:** real Windows 125% + 4 GB/HDD + printer/scanner;
  real Android camera/OCR/phone-to-PC LAN/USB/NIC; 25k P95; OCR 95% accuracy;
  fresh-install restore cancel; passphrase custody; backup on Node event loop;
  etc. Hardware/field validation is never claimed; remains the acceptance gate
  for #72/#80/#83/#84/#43/#44.

## Records written in this pass

- **GitHub Project statuses:** #17, #85, #65, #59, #86, #41, #3 → **In
  Progress** (7 `gh project item-edit` writes; all 88 items re-read and
  verified: **8 Done / 66 In Progress / 14 Todo**; Done list unchanged; Todo
  now 8, 9, 16, 28, 33, 42, 50, 55, 58, 66, 77, 78, 82, 88).
- **Issue comments (7):** #17, #85, #65, #59, #86, #41, #3 — delivered
  evidence + remaining gaps; prior comments stand for unchanged issues.
- **`docs/agent-ops/board.json`:** `mergeState` main
  `2a75dccf4138c0acd82dfa9995d0ea431153e8bc`, previous audit `23a052f…`,
  merged += #122/#121/#125/#126/#124/#127/#128, `fullWaveAudit` record,
  `projectSync.lastAudit` lists/counts 8/66/14; tests updated.
- **README.md / LOOP.md** refreshed for the full-wave state (main `2a75dcc`,
  8/66/14, migrations v1–v15, 50 files / 462 tests, Playwright 82/82,
  residuals, next = [71, 79]).
- **Docs PR:** this audit note, README/LOOP/board and agent-board/repo test
  expectations. No application code changed in this docs PR. Reviewer-owned
  merge via the normal gate.
