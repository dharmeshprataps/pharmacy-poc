# Post-UX follow-up acceptance audit — 22 Dec 2026 (main `f6ee2df`)

**Recorded:** 22 Dec 2026, 20:55 UTC · **main:** `f6ee2df506709250919fa6a79c886fc98667425a` · **task:** task-66 · **owner:** conductor

Audit of the owner-directed chemist UX follow-up batch merged after the
19:30Z owner update record: Android scanner UX (#108), #72 shell/keyboard/
overview + closing findings (#109), POS keyboard/holds/recovery (#110),
compact purchase grid + OCR review workspace (#111), the PR109 polish (#112)
and the host `/scanner` follow-up (#113, task-60). It re-reads the updated
issue bodies, the merged evidence on `main`, the conductor screen approvals
and the merged PRs' recorded gaps.

> **Supersedes counts:** the [owner UX acceptance update record](2026-12-22-owner-ux-acceptance-update.md)
> at main `7e75c50` recorded **6 Done / 56 In Progress / 26 Todo** with no new Done.
> This record is at main `f6ee2df`: **7 Done / 55 In Progress / 26 Todo** —
> **#35 PUR-02 is newly Done**; **#45 PUR-12 stays In Progress** (exact-match
> accuracy, real supplier formats and review timing are not measured).

## What merged in this batch

| PR | Requirement / task | Head → merge commit | Screens (conductor) |
| --- | --- | --- | --- |
| #108 | #43/#44 PUR-10/PUR-11 Android scanner UX (task-50) | `56092a4` → `eeae9cd` 20:18:10Z | 20/20 at `56092a4` (capture `adc15e4`) |
| #109 | #72 SYS-02 shell, shortcut guide, keyboard journeys, actionable overview + PR105 closing findings (task-52) | `057abe6` → `a478fed` 20:00:45Z | 33/33 at `057abe6` (capture `3b9f7d21`) |
| #110 | #7/#18/#19/#23/#24/#72 POS keyboard checkout, held bills, payment/receipt recovery, B1 fix (task-53) | `6f62962` → `5a76ad0` 20:23:02Z | 17/17 at `6f62962` (capture `3048823`) |
| #111 | #35/#45 PUR-02/PUR-12 compact purchase grid + OCR review workspace (task-51) | `183eb65` → `bc1dc27` 20:13:48Z | 16/16 at `183eb65` (capture `6690b1e`) |
| #112 | PR109 polish: catalogue 1024/125% sticky+focused rows, closing wording/jump, 125% topbar (task-61) | `cb9548c` → `9a23b25` 20:24:58Z | 11/11 at `cb9548c` (capture `070228b`) |
| #113 | host `/scanner`: USB/local Import file, LAN address + pairing copy, OCR tax parity/prefill/Shift+Enter/name mapping (task-60) | `16b352b` → `f6ee2df` 20:52:47Z | 16/16 at `16b352b` (capture `52ad52c`) |
| #107 | owner UX acceptance update record (task-49) | `318f77f` → `7cdbc05` 19:43:30Z | n/a (docs) |

All six UI/Android follow-up PRs were conductor-approved per screen at the
exact frozen heads, reviewed (`review:approved`), gated (`merge:approved`) and
merged by the reviewer-owned gate with green required checks. **No open PRs**
at this snapshot; the host `/scanner` follow-up (#113, task-60) is merged.

## Verification at `f6ee2df`

- #111 at code head `6690b1e`: tsc clean; vitest **27 files / 236 tests**;
  Playwright **50/50** (9 `ui-supply` journeys + 9 chemist-UX + rest); 16-screen
  manifest valid; capture head bound; 44 script tests.
- #110 at code head `3048823`: tsc clean; build OK; Playwright **56/56**
  (10 `ui-pos-ux`, incl. 3 new B1 recovery tests; 9 `ui-ux-chemist` adapted);
  vitest **231/231** clean rerun; 17-screen manifest valid.
- #112 at merged code head `070228b` (after PR111/main sync): tsc clean; build
  OK; vitest **27 files / 236 tests**; Playwright **52/52**; 11-screen manifest
  valid.
- #108: Android JVM unit tests updated (7 JUnit), tsc clean, vitest 26/231,
  build OK; 20-screen emulator manifest valid; capture head bound.
- #113 at code head `52ad52c`: tsc clean; vitest **28 files / 241 tests**
  (new `pairing-info.test.ts` 4 tests; extended `ocr-review.test.ts` 6);
  Playwright **65/65** (`ui-supply` 12/12 incl. host USB import, host pairing
  address/copy/device name, OCR prefill + Shift+Enter); 16-screen manifest
  valid; capture was run against two fresh seeded servers (LAN-bound
  `0.0.0.0:4511` → `192.168.1.5:4511`, loopback `127.0.0.1:4512` warning);
  Windows x64 CI pass 6m34s.
- This audit pass: `agent-screens validate --pr 108|109|110|111|112|113` all OK at
  their heads; `node --test scripts/agent-board.test.mjs scripts/agent-repo.test.mjs`
  run after the board/test updates in this PR (green).
- All merged PRs had green required checks (`verify`, `Windows x64 build and
  test`, `pr-policy`). CI/screenshots are **not** physical-hardware evidence.

## Rule applied

Done only where every functional-scope item, acceptance scenario and the
mandatory owner-UX criteria for that requirement are demonstrated by merged,
reviewed evidence on `main`. Cross-cutting physical evidence (real Windows
x64/4 GB/HDD/125% display, printer/scanner, physical Android camera/OCR/
transfer, 25k lookup P95) is tracked under #72/#80 and the Project README and
is **not** inferred from CI, viewport-equivalent captures or emulator runs.
This Done for #35 covers the merged workflow and its acceptance scenarios; the
cross-cutting hardware/benchmark item remains open under #72/#80 and is not
claimed here.

## Newly Done — #35 PUR-02 Manual distributor invoice receiving workflow

**Evidence on main:** PR #111 (`bc1dc27`) + PR #109/#112 shell/layout/125%
fixes; conductor approval 16/16 at `183eb65`; no open requirement gap found.

| Criterion | Merged evidence |
| --- | --- |
| Purchase draft: supplier invoice header/date/source; product/lot, batch, expiry, billed/free/accepted/rejected/short qty, unit, PTR, MRP, HSN/GST, discount, line total | `PurchaseGridEditor.tsx`; `receiving-grid-create-1366` (2-line CAP-GRID-001: ₹82.88 = 53.76 + 29.12, accepted 30 base, free 0, duplicate/remove); `receiving-grid-edit-ocr-1366` (10+2 free scheme, 150 accepted + 20 free) |
| Mapped unit conversions; physical accepted/short; source-total reconciliation | Pack↔base hints; accepted/rejected/short columns; live source vs computed strip (`₹0.00`, `−₹134.40` mismatch states); `receiving-grid-edit-mismatch-1366` blocks TOTAL_MISMATCH pre-save |
| Draft editable; invalid lines on hold; explicit approval before posting | Save draft / Save & validate draft; BATCH_REQUIRED blocking cell + Jump to next issue + entries preserved (`receiving-grid-error-1366`); posting is a separate owner-only explicit action; E2E posts once and a second post returns 409 PURCHASE_ALREADY_POSTED |
| Owner UX: compact keyboard grid, Tab/Enter navigation, add/duplicate row, inline errors, never silently infer batch/expiry/product/qty/price | `ui-supply.spec.ts` keyboard journey (Enter/Shift+Enter/Tab/Ctrl+Enter, add/duplicate row, advisory duplicate-line warning, error jump); reused lookup/PTR/MRP/GST/HSN values visibly editable; keyboard timing annotation **1433 ms** for 2-line entry + validation (single run, macOS Chromium, not a benchmark) |
| Owner UX: single validate; jump to blocking cell; same workflow manual/CSV/OCR | Manual grid; CSV import preview → same grid (`receiving-grid-csv-import-1366`, 1 matched/1 unmatched, fingerprint); OCR-reviewed draft → same grid (`receiving-grid-edit-ocr-1366`); `receiving-grid-1024` (1024×768, grid scrolls in its own region) and `receiving-grid-125` (1093×614 equivalent) |
| Acceptance 1: 10+2 scheme, tax, normalized qty/effective cost | `tests/integration/purchasing.test.ts:73` (10+2 strips → 120 base units at 500000000 micros/base, one lot/movement/payable); E2E OCR 10+2 free (140 + 50 base, ledger 100240) |
| Acceptance 2: missing expiry/invalid pack → actionable line error, no stock movement | PUR-04 shared validation tests; grid BATCH_REQUIRED jump; OCR past-expiry/blocking state; no stock before post |
| Acceptance 3: save draft, restart offline, reopen | `tests/integration/purchasing.test.ts:865` (close and reopen DB; draft reopens intact); E2E saves/opens drafts through the grid |
| Ledger and receipt reconciliation; no duplicate stock/payable | E2E: KBD-001 total 8288, 2 lots 30 base, ledger 8288; OCR 100240, DP500-A 140 base + VC-A 50, ledger 100240; duplicate post 409 without extra rows |

**Scope limits recorded (not open requirement gaps):** CSV/XLSX preview uses
the existing supplier-mapping auto-detection (no column-mapping UI); `.xlsx`
upload shares the same endpoint but is not covered by an E2E test; date and
native select widgets use normal browser keyboard behaviour; real Windows
125% display / 4 GB/HDD / low-memory benchmarks remain under #72/#80 and are
not claimed.

## Not Done — #45 PUR-12 OCR review workspace (stays In Progress)

**Now met (PR #111, 16/16 screens at `183eb65`):** editable OCR review
workspace with authenticated source photo (`source-1366`), textual
Matched/Unmatched/Ambiguous/Checking status + filters + Jump to next issue
(`errors-1366`), source/declared vs computed totals (`total-mismatch-1366`),
explicit per-row “Row verified” + final confirmation checkbox
(`verified-1366`), reviewed draft creation (`created-1366`, 2/2 matched by
reviewer/product_master), OCR draft edited in the shared purchase grid,
live reconciliation blocking an edited mismatch, posted-once OCR purchase,
1024 review with source collapsed and a 1024 source toggle that preserves
edits (`scanner-review-1024`, `scanner-review-source-toggle-1024`), 125%
review. Server re-checks reviewed confirmation, mapping, totals and shared
purchase validation inside the create transaction; unconfirmed/unresolved/
mismatch/rollback/repeat/role gates covered in `tests/integration/ocr-review.test.ts`.
No unreviewed stock: create-draft never posts stock; posting is a separate
owner-only action.

**Added by PR #113 (host `/scanner` follow-up, 16/16 screens at `16b352b`):**
host USB/local **Import file** wired to `POST /api/ocr/import` (empty state,
NOT_JSON error, imported → review, duplicate no-op, USB row in scan list);
review-preview ↔ create-draft **tax parity** (omitted tax uses the effective
dated GST rule; explicit zero stays zero; `effectiveTaxRateBp`/`effectiveHsn`);
OCR product pick **prefill** of GST/HSN (and MRP when blank, keeping a
scanned MRP); Shift+Enter E2E; mapping result now shows product name + SKU +
unit; review-preview tax parity covered in `ocr-review.test.ts`; host E2E
`ui-supply` 12/12. These close the host-side dead-ends and PR111 review
follow-ups, but do not change the accuracy/timing gaps below.

**Why not Done — concrete remaining gaps:**

- **95% exact-match per critical field on held-out clean supported layouts is
  not measured** (the audit refresh and PR #108 already record this); the
  capture uses a synthetic invoice rendered from the parser fixture, so there
  is no measured accuracy or error-rate evidence on held-out documents.
- **2–3 real recurring supplier formats were not used** (synthetic A/B/C
  layouts only), so supplier/layout coverage and alias/pack mapping for real
  formats remain unverified.
- **Acceptance scenario 1's two-page sample is not exercised** (OCR fixture is
  one page; `pageCount: 1` in `ocr.test.ts`); multi-page header repetition is
  implemented but has no reviewed acceptance evidence.
- **Review/correction time was not recorded** (only the 1433 ms grid-entry
  timing); the mixed-error scenario does not record fields corrected, steps or
  time.
- **Real Android OCR capture/accuracy/latency is unverified** (#43); the host
  workspace works from an imported synthetic scan payload, not a real phone.
- Deliberate scope limits: OCR row edits persist only on successful draft
  creation (refresh discards uncommitted edits); no `.xlsx` E2E; CSV column
  mapping UI absent; mapping result table shows raw product IDs rather than
  names (non-blocking observation).

## Other updated requirements reassessed (all stay In Progress)

### #43 PUR-10 Android offline capture and OCR — In Progress
**Now met (PR #108, 20/20 at `56092a4`):** plain 4-step sequence (Photo →
Check → Read → Send), photo preview/guidance (blur/glare), rotate/trim/reset,
progress + cancel, plain awaiting-verification result, “See what was read”
(rows are review-only, never auto-posted), hidden diagnostics (still retained
on disk), camera permission denial + gallery fallback, rescan with a queued
invoice kept, send-failed/retry, revoked-device handling, local USB/file
fallback with corrected copy, emulator captures for all states; pairing copy
aligned to the real host labels. **Remaining:** real camera capture,
EXIF-rotated/gallery photos, variable lighting/rotated/cropped/long real
invoices, real OCR accuracy/latency on budget Android hardware, airplane-mode/
interruption validation on a physical device; Latin recognizer only; no
manual touch crop/perspective; emulator + synthetic + mock host only. Real
phone remains the gate for #43.

### #44 PUR-11 Secure Android-to-Windows pairing and transfer — In Progress
**Now met (PR #108 + PR #113):** typed 8-character pairing code, paired
shop/device name, connected/queued/sending/sent/needs-attention states,
wrong/expired/already-used code messages, revoked-device re-pairing, rescan
without losing queued invoices, send retry/idempotency, local file/USB export
with plain instructions and acknowledgement, emulator captures. **Host
follow-up #113 (task-60) delivered:** desktop **Import file** control for the
phone's `invoice-<date>-<shortid>.json` export wired to `POST /api/ocr/import`
(empty/instructions, NOT_JSON error, imported → reviewed rows, duplicate
no-op); new `GET /api/devices/pairing-info` (auth + `device.manage`; returns
bind host/port and recommended private LAN address, Android allow-list
filtering, loopback / no-LAN honest warnings) shown as “This computer's
address” + port; Android-aligned steps (“Pair phone”; phone sends its own
device name; actual `address:port` repeated; no QR is shown and copy says so);
paired phone shown by sent name; 1024 + 125% captures.
**Remaining:** real phone-to-PC transfer over a real LAN/hotspot was not
exercised (emulator + mock host `10.0.2.2:18787`; #113 used a synthetic
Android export JSON via the real `/api/ocr/import` and two capture servers on
loopback/LAN bind); real removable USB/SD + host-side import not tested;
actual phone→real-Windows validation must be recorded separately from
emulation; the default `PHARMACY_HOST` stays `127.0.0.1` for a safe local
default (operator must restart with `PHARMACY_HOST=0.0.0.0`/LAN address —
stated honestly in the UI); address discovery is OS-interface based (no mDNS/
QR); Android copy still says “ask the operator for the local address” (a later
Android pass); real NIC/hardware. Keeping In Progress until real-device
transfer validation exists.

### #72 SYS-02 Low-resolution keyboard-first Windows UI — In Progress
**Now met across #108–#113:** collapsible persisted nav rail; compact shell;
published shortcut guide (topbar/`?`/F1/Alt+Shift+K; POS group derived from
`pos-shortcuts.ts`; B1-aware Ctrl+Enter text); primary-input autofocus;
keyboard-selectable result rows with visible focus; keyboard-only 3-line
checkout (search → variant → lot confirm → qty/unit → customer → tender →
post); hold/resume/reload; failed post/print recovery and B1 conflict
handling; keyboard purchase grid (Enter/Shift+Enter/Ctrl+Enter, jump-to-error);
shortage/receiving/reports 1024/125% evidence; slow-machine local-only
workload (4× CPU-throttled Chromium, 11 steps, 2590 ms total, 0 external
requests — `2026-12-22-ui-chemist-ux-workload.md`); all 6 UI PRs' Playwright
journeys (65 after #113, incl. host USB import + pairing/address + OCR
prefill/Shift+Enter). **Remaining:** no scanner-emulation (barcode-wedge)
journey;
full keyboard-only invoice search/detail/returns not automated; no per-section
collapsible nav or density control; no persisted Reports date range, Closing
selection, invoice search or scroll position; primary task/result/action at
125% is only verified for Overview/Closing/Billing (receiving/reorder/expiry
only no-overflow); no physical Windows 125% display, 4 GB/HDD baseline, real
printer/scanner; #80 benchmark, #13/#46/#48/#51 compact UX, #67/#60 residual
gaps; real hardware validation; #113's 125% pairing screen needs vertical
scroll for Generate/Paired devices. See PR109 risks.

### #67 RPT-01 Actionable owner dashboard and drill-downs — In Progress
**Now met (PR #109, screens + `ui-ux-chemist`):** oversized readiness banner/
cards removed; 8 live cards above the fold at 1024×768 and 1093×614 (sales
billed incl. GST, collections, pending digital, open shift, open shortages,
expiring in 30 days, supplier dues, customer dues); honest start-of-day zeros,
populated and cashier-redacted captures; cards drill to filtered sources
(`/reports?tab=…`, `/expiry?window=30`, `/reorder`, `/closing`); quick actions
(New bill, Medicine lookup, Receive stock, Shortage book, Expiry review, Daily
close); role redaction; loading/error + Refresh. **Remaining:** no separate
return-deadline card; no open-claims card; dues cards drill to the Reports
dashboard rather than a filtered bill-wise ledger/task; no inline pending
state beyond a spinner and no auto-refresh after commits; “All workspaces”
below the fold; local dashboard query timing not separately recorded (the
workload is whole-flow); physical 125%/hardware benchmark remaining.

### #60 FIN-01 Cash shift opening, expenses and daily close — In Progress
**Now met (PR #109 + #105, 33/33 screens at `057abe6`):** compact guided close
bar above the fold at 1366/1024/1093×614 with counted-cash autofocus;
always-visible variance reason; stale expected-cash race fixed (server
expected wins, counted preserved, +₹100 variance, reason required, focus to
reason: `closing-variance-refresh-1366`); SHIFT_ALREADY_CLOSED/SHIFT_CLOSED/
NO_OPEN_SHIFT refresh and stale form withdrawn; duplicate-close handled
without a stale form; closed summary with tender totals, difference/reason and
recorded variance; no-open-shift corrected notice + inline reason +
“View closed-shift summary” jump; signing in/out; opening cash; screens at
1024/125%; `ui-ux-chemist` closing journeys. **Remaining:** no direct
drill-down to the underlying transactions / pending tender reconciliation
from the closing state (tender totals only; separate Reports/Invoices links);
original FIN-01 service gaps remain — **owner acknowledgement of variance and
linked post-close correction are not implemented** (closed shifts immutable;
only an advisory line in the snapshot); no separate local closing query
timing; physical Windows/125%/benchmark pending; #72 cross-module gaps.

### #7 MD-04 Keyboard medicine lookup with distinct variants — In Progress
**Now met:** shared compact lookup used by billing and purchase mapping;
brand/strength/form/pack/stock/rack/expiry/MRP context; distinct variants and
outcome/unavailable evidence; ↑/↓/Enter/Esc + focus retention; query
preserved on unknown/unmatched; keyboard-selectable rows; 1024 populated
catalogue lookup (`catalogue-1024` in #112) and billing keyboard results
(#110). **Remaining:** realistic large synthetic catalogue / look-alike /
missing-barcode / shared-barcode / stock-split evidence and **p95 lookup
timing against SYS-10 targets** are not recorded (25k catalogue is #81/#80);
ambiguity confirmation for scans is not demonstrated end-to-end; physical
hardware.

### #18 POS-01 Keyboard-first counter billing workspace — In Progress
**Now met (PR #110/#109/#112):** 1024×768 compact workspace with search, cart,
pinned bill total + Post sale (`billing-1024x768`), 819×614 equivalent;
autofocus search; keyboard search → highlighted result → Enter add → lot
confirmation (Enter in qty / Confirm FEFO lots) → qty/unit → add line →
return to search; 3-line keyboard cart ₹212.00 with customer via Alt+C;
shortcut guide incl. F2/F3/Alt+C/Alt+T/Ctrl+Enter; visible focus rows;
in-flight guard + duplicate-post prevention; inline blocking guidance; cart
preserved; 1024/125% evidence. **Remaining:** scanner-emulated input and
loose-unit quantity in the three-line no-mouse journey are not demonstrated;
actual steps/keystrokes/time not reported for the checkout path (only the
1433 ms purchase-grid timing); restricted/ambiguous-medicine error capture at
1024 is not included; native selects/date widgets keep browser behaviour;
physical scanner/keyboard/125% DPI pending.

### #19 POS-02 Hold, resume and cancel independent sales drafts — In Progress
**Now met (PR #110):** hold (F2) with label/total/item count, held-bills panel
after full reload, resume (F3/Enter) restoring lines, pinned lots, customer
and state indicator, hold while a resumed bill is edited, cancel
confirmation, Hold/held bills paused during an ambiguous post, 3-line held
bill resumed at ₹212.00 (`billing-held-bills-1366`,
`billing-resumed-held-1366`). **Remaining:** an explicit A → B → A counter
switch sequence is not demonstrated; no 1024×768 held-bill capture; “failed
revalidation presents line-level correction” on resume not evidenced;
reservation/permission/atomic rules rely on existing API tests; physical
hardware.

### #23 POS-06 Cash, UPI, card, credit and mixed tender — In Progress
**Now met (PR #110):** amount due/tendered/allocation summary; multiple
tenders; pending UPI with explicit confirm → Confirmed on the invoice without
re-posting (`billing-pending-tender-1366`,
`billing-tender-confirmed-1366`); over/under allocation feedback; no double
posting; B1 and print recovery; 1024/125% billing with pinned total.
**Remaining:** keyboard-only cash-with-change, mixed tender and rejected/
insufficient tender scenarios are not demonstrated in the screen/test
evidence; no 1024 payment-state capture (pending/confirmed are 1366 only);
pending-tender confirmation lives only in the success panel (no confirm on
`/invoices`); physical hardware.

### #24 POS-07 Atomic sale posting, invoice numbering and receipt — In Progress
**Now met (PR #110):** one clear finalize action; repeat-safe (in-flight
guard, same key); invoice number on success; print thermal/A4 receipt; failed
print retry re-renders only, never re-posts (`billing-print-recovery-1366`,
`billing-receipt-preview-1366`); same-key replay/recovery and B1 conflict
recovery; ledger/invoice reconciles; 1024/125% billing evidence. **Remaining:**
offline operation in this batch is not exercised; 1024 receipt/print-state
capture not included; physical printer acceptance remains SYS-12; hardware.

### #80 SYS-10 low-end Windows benchmark — In Progress
4× CPU-throttled Chromium workload (macOS, 11 steps, 2590 ms total, 0
external requests) recorded by #109; **physical Windows x64 4 GB/HDD baseline,
bundled Runtime/browser footprint, 25k-product lookup P95, offline installer
and physical printer/scanner/phone** remain pending. Runner/CI evidence is
not hardware evidence.

### Unchanged in this batch
#13 INV-04, #46 ORD-01, #48 ORD-03, #51 EXP-01 (compact rack / add-to-shortage
/ supplier-grouped reorder / expiry daily queue) were not touched by #108–#112;
their prior comments stand (still In Progress, ops-queue follow-up).

## Non-blocking observations recorded (not blockers)

- **Fixed by #112 (verified):** catalogue 1024/125% table auto-scroll/hidden
  medicine & unclear focus row → sticky folded Medicine cell + clear focus
  highlight; closing no-open-shift wording → “open below the Recent shifts
  list” + jump; 125% topbar truncation → full “Demo Chemist & Wellness” on
  the affected screens.
- #110: generic “server not reachable” copy on aborted post/receipt requests
  (could distinguish timeout/abort); highlighted lookup row partly under the
  fixed bottom bar.
- #111: mapping result table showed raw product UUIDs instead of medicine
  name/SKU — **fixed by #113** (now name + SKU + unit); CSV/XLSX has no
  column-mapping UI; `.xlsx` not E2E; no standalone save of an in-progress
  OCR review.
- #113: at 1093×614 the `Generate pairing code` button and the Paired devices
  panel are below the fold (vertical scroll only; no page-level horizontal
  overflow) while the 125% capture note said the paired phone remains
  “inside the viewport” — coder-ui-6 clarified the wording in the PR body and
  recorded a compact/reword follow-up; the capture is labelled
  viewport-equivalent only. No QR is shown and the screen says so; host
  `PHARMACY_HOST` default remains `127.0.0.1` (restart hint shown).
- #108: privacy line clipped under the fixed header in scrolled captures;
  emulator model name and `10.0.2.2:18787` mock host are expected; real phone
  and real host were not run.
- PR106 leftovers still open for a polish pass: `.supply-tab:hover` overriding
  `.supply-tab-active` contrast; consumed pairing-code countdown until reload.
- PR110 recorded semantics: pending-tender confirm only in success panel;
  held-bill edit semantics; lot confirmation now mandatory; 125% is
  viewport-equivalent.

## Still pending (follow-up, not part of this snapshot)

- **task-60 host `/scanner` follow-up is merged (#113, `f6ee2df`, 16/16 at
  `16b352b`):** desktop `Import file`, LAN address/port display, Android copy
  alignment and the PR111 follow-ups (tax parity, OCR prefill, Shift+Enter,
  product-name mapping) are delivered and inspected. **#44 remains In
  Progress** until real phone-to-PC LAN/hotspot transfer, real removable USB
  + host import and real-Windows validation are recorded; tightening the
  Android “ask the operator for the local address” hint is a later Android
  pass (would need JVM tests + emulator recapture); the default
  `PHARMACY_HOST=127.0.0.1` remains the safe default.
- **#45 accuracy/field evidence:** 95% exact-match per critical field on
  held-out clean supported layouts, 2–3 real recurring supplier formats,
  two-page sample, review/correction time, real Android OCR accuracy/latency.
- **Hardware/field validation:** physical Windows x64 4 GB/HDD/125% display,
  offline installer, thermal/A4 printer and USB scanner, physical Android
  camera/OCR/pairing/transfer, pharmacist/accountant tax/classification
  validation; 25k lookup P95 (#80/#81).
- **#72/#67/#60** residual gaps listed above; **#13/#46/#48/#51** compact UX
  ops queue; PR111 follow-ups; residual polish (supply-tab hover, pairing
  countdown, UUID display, error copy, `/invoices` tender confirm).
- **FIN-01 (#60):** owner acknowledgement of variance and linked post-close
  correction (original service gaps) remain unimplemented.

## Records written in this pass

- **Project README refreshed** (22 Dec 2026, 20:55 UTC; main `f6ee2df`):
  counts **7 Done / 55 In Progress / 26 Todo**, batch #108–#113 merged,
  #35 Done, #45/#43/#44/#72/#67/#60/#7/#18/#19/#23/#24/#80 remaining gaps,
  task-60 landed, no open PRs.
- **GitHub Project statuses:** #35 PUR-02 → Done (issue closed `completed`,
  `status:done` label; Project status verified Done); all 88 items re-read:
  7 Done / 55 In Progress / 26 Todo. No other status changes.
- **Issue comments (16 total):** #35 (Done evidence + scope caveat), then
  evidence/gap comments on #45, #43, #44, #72, #67, #60, #7, #18, #19, #23,
  #24, #80; post-#113 updates on #44, #45, #72.
- **`docs/agent-ops/board.json`:** mergeState to main `f6ee2df…`
  (`previousAudit` = 9a23b25), merged #90…#113 (25 PRs incl. #107–#113),
  inReview [], lastAudit counts 7/55/26 & Done list, `postUxAudit` record.
- **Docs PR:** `docs/post-ux-followup-audit` — this audit note, README/LOOP
  state, board.json and agent-board/repo test expectations (132/132 script
  tests green; `board sync --check` OK). No application code changed.
