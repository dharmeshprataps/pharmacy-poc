# Owner-directed chemist UX acceptance update — post-UI-slice audit record

**Recorded:** 22 Dec 2026, 19:30 UTC · **main:** `7e75c50639d3263a7914a85296ea8d576ad6916a` · **task:** task-49.

> **Superseded counts:** this is the `7e75c50` record (6 Done / 56 In Progress /
> 26 Todo; follow-up tasks 50–53 open). See the
> [post-UX follow-up audit](2026-12-22-post-ux-followup-audit.md) at main
> `f6ee2df` for the merged follow-up batch (#108–#113, incl. the host scanner follow-up), the new Done (#35) and
> the current counts (7 Done / 55 In Progress / 26 Todo).

## What changed (owner, 22 Dec 2026, 19:00Z)

- Owner comment on PRs **#104, #105, #106** (2026-12-22T19:00:28Z) and updated issue
  bodies added **“Chemist-focused design acceptance criteria (owner update)”** —
  mandatory additional acceptance criteria — to **17 requirements**:
  `#7, #13, #18, #19, #23, #24, #35, #43, #44, #45, #46, #48, #51, #60, #67, #72, #80`.
  **#72 (SYS-02)** is the cross-module usability contract; the other updated
  issues link back to it.
- Owner: “These are additional mandatory issue acceptance criteria … If the
  current PR cannot cover all criteria, retain the requirement open and record
  the specific remaining work in the audit.”
- Lead decision (19:02:31Z on #106): **PRs #103/#104/#105/#106 are accepted as
  partial slices**; affected requirements stay OPEN / In Progress; **no new
  Done claims**; gaps recorded for follow-up.

## State after UI phase 2 slices (all merged)

| PR | Slice | Merge / main | Screens at approval |
| --- | --- | --- | --- |
| #103 | UI phase 2a — catalogue, inventory, customers, reorder, expiry, suppliers | merged `244bc2d` 18:55:11Z | 28/28 at `fd7906` (capture 23e5141) |
| #106 | UI phase 2c — receiving + scanner | merged `5f5f8f6` 19:08:26Z | 30/30 at `23d5023` (capture f3ddfb7) |
| #105 | UI phase 2d — daily close + reports | merged `801ebad` 19:19:37Z | 20/20 at `6b92275` (capture ac8d205) |
| #104 | UI phase 2b — billing, invoices/returns, prescriptions | merged `7e75c50` 19:30:21Z | 22/22 at `2f54ab2` (capture e730ea5f) |

- **Project counts unchanged: 6 Done / 56 In Progress / 26 Todo**; Done = #14,
  #30, #32, #37, #40, #76 (all from the 22 Dec audit refresh). **No requirement
  was moved to Done for UI phase 2.** All 17 UX-updated requirements remain
  In Progress/Todo. FIN-01 (#60) is still not complete (owner acknowledgement
  + linked post-close correction missing), in addition to its new UX criteria.
- Issues remain open; PRs used `Refs` only and did not close requirements.
- **#57 was not part of the 17 updated issue bodies** (no owner UX section);
  its prior gap assessment is unchanged.

## Exact gaps per UI PR (owner UX update — NOT covered)

### PR #106 — receiving + scanner (30/30 approved, partial slice)

- **#35 PUR-02 compact keyboard purchase grid — not implemented.** Current
  `/receiving` is a stacked manual draft form (one or more lines; billed qty
  treated as accepted). Missing: editable cell grid for medicine, batch,
  expiry, billed/free/accepted qty, unit, PTR, MRP, HSN/GST, discount, line
  total; source/expected vs computed totals + discrepancy while editing;
  Tab/Enter + next/previous row/field navigation; add/duplicate row; inline
  blocking-cell guidance; single review/validate + jump-to-blocking-cell;
  same workflow for manual/CSV/OCR; rejected/short/free-unit handling and
  per-line edit after save; populated 1024×768 grid + timing/keystroke evidence.
- **#45 PUR-12 OCR review workspace — not implemented.** Current `/scanner`
  shows read-only parsed rows + OCR evidence and a single create-draft form;
  original image is not rendered (metadata only); rows not editable; no
  explicit critical-field verification. Missing: source photo + editable rows
  together or source preview toggle at 1024×768 preserving row/edits; selected
  row/field focus on correction; confirmed vs ambiguous/unmatched status +
  filter/jump-to-next-error; source vs computed totals; explicit verified
  approval before posting; populated/blocking/verified screenshots; mixed
  correct/incorrect mapping test with correction steps/time.
- **#44/#43 Android UX — not covered by the host slice.** Android app unchanged
  since #98. Missing: simple state sequence (photograph/select → image check →
  on-device extract → review readiness → send/save locally); plain quality
  guidance; retry/crop/rotate/progress/cancel; raw heuristics/IDs/debug hidden
  behind optional diagnostic area; concise scan/pending/error status; rescan
  without losing queued invoices; send/export when transfer is unavailable;
  emulator captures for capture/quality/extraction/ready/pending/failure/
  recovery; real budget-phone validation. Host pairing code/paired/revoke/
  scan-review basics are partial.
- **#72/#80** apply across this slice too (compact/keyboard/125%/slow-machine;
  benchmark) — not covered.
- Non-blocking observations recorded at screen approval: `.supply-tab:hover`
  overrides `.supply-tab-active` (selected-cashier tab label washes out on
  hover); consumed pairing-code box keeps counting down until reload.
  coder-ui-6 recorded both for follow-up (no new head; 30-screen capture kept).

### PR #105 — daily close + reports (20/20 approved, partial slice)

- **#67 RPT-01 overview redesign not done:** oversized readiness banners/
  illustrations remain; compact business-date overview above the fold at
  1024×768 (sales/collections, shortages/reorder, expiring/return-deadline
  stock, supplier dues, pending digital, open shift) + honest empty states +
  one-click/keyboard drill-downs + local query timing + populated 1024/1366 +
  empty screenshots are missing. Live dashboard cards exist (API-backed).
- **#60 FIN-01 guided keyboard-first closing not done:** no compact guided close;
  **stale expected-cash close race (hidden variance reason)** not addressed;
  direct drill-down to underlying transactions/pending reconciliation while
  closing; keyboard-only ordinary/discrepancy/failed/duplicate close evidence;
  1024 populated closing screenshot. FIN-01 also remains functionally
  incomplete (owner acknowledgement + linked post-close correction).
- **“Net sales” label ambiguity** (incl. GST vs revenue) still to clarify;
  **125% scaling-equivalent screenshots and print evidence** missing.
- Cashier redaction / COGS hidden / variance reason / pending-UPI-exclusion
  states are truthful in the captured screens; no fabricated values.

### PR #104 — billing, invoices/returns, prescriptions (22/22 approved, partial slice)

- **#18 POS-01 / #19 POS-02:** no persisted hold/resume/switch UI (drafts API
  exists; billing UI does not expose hold/recall/switch); no full keyboard-only
  3-line checkout with scanner-emulated input + loose unit; no published
  shortcut set; no keyboard-only E2E at 100%.
- **#23 POS-06 / #24 POS-07:** safe payment/receipt recovery paths not complete
  (failed print → successful reprint, pending digital handling, repeated
  submit guard evidence); keyboard-only payment/receipt + 1024 screenshots not
  demonstrated; physical printer remains SYS-12.
- **#7 MD-04:** compact keyboard-navigable lookup, look-alike variant
  distinction, explicit chosen-variant confirmation, p95 lookup timing on a
  large synthetic catalogue, populated 1024×768 lookup screenshot/keyboard
  journey not complete.
- **125% scaling / keyboard-only E2E evidence** missing.
- At the 7431fe6 pre-review the conductor found `prescriptions-status-only-1366`
  was captured before any Rx existed (0 rows); coder-ui-5 fixed the capture
  order and the final head `2f54ab2` shows the populated cashier
  status-only projection (no patient/prescriber/reference/attachment).
- **#60/#67/#72/#80** cross-module criteria apply here too.

### Other updated requirements (#13, #46, #48, #51)

- **#13 INV-04:** compact rack-filtered inventory view; rack codes beside
  search/lot rows; keyboard location edit + updated display; populated 1024
  screen — not yet met (phase-2a inventory is a read-only lot ledger).
- **#46 ORD-01:** add-to-shortage from unavailable lookup/counter while
  preserving the active bill; compact queue with next action/status; keyboard
  counter + shortage flow; 1024 screens — not yet met.
- **#48 ORD-03:** supplier-grouped reorder grid with inline quantity
  adjustment/totals/rationale, save + local export/print in the same task,
  1024 review screen — not yet met (proposals/POs are read-only).
- **#51 EXP-01:** compact daily expiry action queue with deadline filters,
  drill-down/preselected lot/return/quarantine, preserved filters, both widths —
  not yet met (queue is read-only).

## Follow-up queue (shared Team tasks 50–53 + proposals)

Shared tasks already created by the lead:
- **task-50 — Android owner UX (#43/#44):** simple state sequence, plain quality
  guidance, pairing/transfer states, local-file fallback, diagnostics hidden,
  emulator captures + real-device gaps. Owner: **coder-platform** (in progress).
- **task-51 — PUR-02/PUR-12 (#35/#45):** compact editable keyboard purchase
  grid for manual/CSV/OCR + OCR review workspace with source photo, editable
  rows, explicit critical-field verification, filter/jump-to-error, 1024;
  populated/blocking/verified screenshots and keyboard journeys. Owner:
  **coder-ui-6** (pending; may add small permissioned server endpoints).
- **task-52 — SYS-02/#72 (+ #67/#60 findings):** collapsible shell, shortcuts,
  autofocus, keyboard-only and scanner-emulation journeys, 125% scaling-
  equivalent evidence, slow-machine workload, actionable overview, PR105 stale
  expected-cash close race/hidden variance reason, “Net sales” label clarity.
  Owner: **coder-ui-7** (pending).
- **task-53 — POS/#72 (#7/#18/#19/#23/#24):** keyboard-only 3-line checkout,
  persisted holds/resume, safe payment/receipt recovery, variant/lot
  confirmation, shortcut guide, 1024/125% evidence. Owner: **coder-ui-5**
  (pending).

Proposed follow-ups (no shared task yet — lead to confirm):
- **#13 INV-04, #46 ORD-01, #48 ORD-03, #51 EXP-01 compact/actionable UX**
  (rack-filtered inventory view; add-to-shortage from counter; supplier-grouped
  reorder grid; expiry daily action list) — owner: coder-ui-4 / coder-ops.
- **#80 SYS-10 benchmark:** full user-facing workload (bundled Node + browser
  footprint, login/populated checkout/large lookup/receiving/dashboard/navigation,
  keyboard-to-visible timing, 125% equivalents, 4 GB x64/HDD target) — owner:
  coder-platform + measurement support. Runner evidence ≠ hardware evidence.
- **PR106 non-blocking polish:** `.supply-tab:hover` vs `.supply-tab-active`
  contrast; clear consumed pairing-code countdown on Refresh/poll — fold into
  task-51 or a tiny follow-up.
- **Real hardware/field validation:** physical Windows x64 4 GB/HDD, real
  thermal/A4 printer, physical Android phone/OCR/pairing, pharmacist/accountant
  validation — remains open (never claimed by screens/CI).

Sequencing suggestion: task-51 (receiving grid + OCR review) and task-53 (POS
keyboard/holds) are the highest-value operator flows; task-52 establishes the
cross-module shell/125% evidence; task-50 Android aligns with task-51's OCR
workspace; #80 benchmark and hardware validation follow.

## Records written in this pass

- Project README refreshed (timestamp 22 Dec 2026, 19:30 UTC): counts 6/56/26, UI 2a/2b/2c/2d
  merged, partial-slice decision, owner UX criteria + remaining work.
- Issue comments posted on the 17 updated requirements (#7, #13, #18, #19,
  #23, #24, #35, #43, #44, #45, #46, #48, #51, #60, #67, #72, #80):
  owner-update acknowledged, requirement remains In Progress, exact remaining
  work recorded. No issue closed; no Project Status changed.
- `docs/agent-ops/board.json`: mergeState updated to main `7e75c50639d3263a7914a85296ea8d576ad6916a` (merged
  #100/#101/#102/#103/#104/#105/#106; inReview []), lastAudit counts 6/56/26,
  `ownerUxUpdate` recorded (17 updated issues; no new Done); `next` [71, 79].
- Issue/PR source comments: owner update on #104/#105/#106 (19:00:28Z); lead
  partial-slice decision (19:02:31Z on #106); coder deferral comments.
- No application code changed in this record; no requirement marked Done.
