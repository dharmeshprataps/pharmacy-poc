# Post-merge acceptance audit refresh — 22 Dec 2026 (main `f5b964e`)

> **Later state:** after this refresh, UI phase 2a–2d (#103/#106/#105/#104)
> merged and the owner added mandatory chemist UX criteria to 17 requirements.
> Those slices are accepted as **partial slices only**; no requirement was
> marked Done and counts stayed 6/56/26. See the
> [owner UX acceptance update record](2026-12-22-owner-ux-acceptance-update.md)
> (main `7e75c50`).

Second acceptance/status pass after **#93 finance**, **#95 purchasing/OCR**,
**#96 sales/Rx** and **#98 platform** merged. Builds on the
[first post-merge audit](2026-12-22-post-merge.md) (snapshot `71f2e7c`, which
recorded `INV-05` #14 as the only Done issue).

**Audit snapshot:** main `f5b964e8759bb3b9e2d2f3da1bf13f4d6301ebe2` = code
`cc1bee1` (#96) + docs-only `f5b964e` (Windows CI-first testing note). The only
open PR at the snapshot is `#100 chore/demo-docs` (demo launcher + README) — not
part of this audit. UI phase 2 operational screens are in progress on
`feat/ui-operations` with **no PR yet** (catalogue, inventory, customers,
reorder, expiry), so operational UI is still the phase-1 placeholder state.
Recorded 22 Dec 2026, 18:40 UTC.

**Rule (unchanged from the first audit):** Project Status is **Done** only when
every acceptance scenario and functional-scope item is demonstrated by merged,
reviewed evidence on main. An issue whose functional scope or acceptance needs
a user-visible operational screen (billing, Rx workspace, reports/dashboard,
receiving, closing, register print, drill-down) stays **In Progress** while the
UI is a placeholder. Backend-only issues with no user-visible screen requirement
may be Done at the service/API boundary. `FIN-01` is explicitly **not** complete.

## Verification at `f5b964e`

```text
$ npm run typecheck                  # tsc --noEmit, clean
$ npx vitest run                     # 25 files / 224 tests passed (rerun)
$ npm run build                      # Vite + esbuild OK
$ npx playwright test                # 9/9 passed (phase-1 UI journeys)
$ node --test scripts/agent-*.test.mjs   # 132/132 passed
$ node scripts/agent-board.mjs sync --check   # 88 issues match; next [71, 79]
```

**Flake note:** two cold parallel Vitest runs had a transient failure that
passed on immediate rerun (`reorder.test.ts` ORD-03/ORD-04 on the first run at
`cc1bee1`; `inventory.test.ts` INV-02 reservation on the first run at
`f5b964e`). The files passed individually and the full suite then passed
224/224. Treat a single cold-run failure as a flake risk to re-run, not a
confirmed regression; the suite should be stabilised (retry/pool/sequence).

## GitHub Project status changes

Project counts: **6 Done / 56 In Progress / 26 Todo** (previously 1 / 61 / 26).
Verified by re-reading all 88 Project items after `gh project item-edit`.

### Newly Done (5)

| Issue | Requirement | Evidence on main |
| --- | --- | --- |
| #76 | SYS-06 Idempotent posting and concurrency safety | `sales.test.ts` last-unit race (`Promise.all` two posts → one 200 / one 409 `INSUFFICIENT_STOCK`, stock 0, one sale/movement); idempotent replay for sale/purchase/return/expense/close/payment; rollback on injected mid-post failures (sale late tender insert, purchase lot insert) with retry-once; DB keys/sequences, `BEGIN IMMEDIATE`, two-connection serialization. No UI requirement. |
| #37 | PUR-04 Purchase validation, duplicate prevention and physical receipt checks | `purchasing.test.ts` / `purchasing-import.test.ts`: central validation blocks invalid expiry/pack/totals with no stock; duplicate supplier invoices rejected under normalized invoice + source fingerprint; renamed re-import flagged; only accepted quantities post (rejected/short documented); controlled draft correction/audit. No UI requirement. |
| #40 | PUR-07 Atomic purchase posting and payable creation | `purchasing.test.ts`: 10+2 receipt reconciles one lot/movement/payable; cash purchase nets payable; injected failure rolls back lots/movements/ledger/audit/idempotency then retry posts once; idempotent retry → one receipt/movement group; PO status update. No UI requirement. |
| #30 | RX-02 Prescription/schedule dispensing gates | `prescriptions.test.ts`: Rx-required, captured-but-unverified, unverified classification and Schedule X/NDPS blocked at commit (409, even with UI bypassed); permitted verified Rx posts and persists pharmacist id. Backend gate, no screen requirement. |
| #32 | RX-04 Partial fulfilment and unsupported controlled-drug gate | `prescriptions.test.ts`: 6 then 4 dispensed; over-quantity rejected without consuming allowance; failed over-quantity leaves allowance; cumulative refill model; controlled category blocked at commit. No screen requirement. |

### Kept In Progress (with per-issue comments — 51 comments posted in this pass)

- **Finance/reports (#93):** **FIN-01 (#60) NOT complete** — owner acknowledgement
  and linked post-close correction are not implemented (PR #93 says so), closing
  UI placeholder. FIN-02..05 (#61–#64) and RPT-01..04 (#67–#70): APIs + tests
  merged, but closing/reports/dashboard screens are phase-2 placeholders
  (display, drill-down, export UI, baseline benchmark); FIN-04 has no
  accountant/tax-professional validation before real filing; FIN-05 report
  presentation pending. All remain In Progress.
- **Purchasing/OCR (#95):** PUR-02/03/05/06 (#35/#36/#38/#39) — receiving UI
  placeholder; PUR-06 excess-delivery flagged-for-approval path is not
  implemented. PUR-10/11/12 (#43/#44/#45) — Android emulator evidence only; real
  phone camera/OCR accuracy, real LAN pairing/Windows and host re-run against
  the merged Android app remain unverified; 95% field accuracy not measured.
- **Sales/Rx (#96):** POS-01..10 (#18–#27) and RX-01 (#29), RX-03 (#31) —
  service/API + extensive tests merged, but the billing workspace, invoice
  history, returns, Rx review workspace and H1 register screens are phase-2
  placeholders; printer hardware behaviour unverified; RX-03 pharmacist format
  validation pending. Authors' own note: P0 issue DoD also depends on UI/E2E
  screens and hardware evidence.
- **Platform (#98):** real Windows/phone execution remains unverified; Android
  evidence is emulator-only against a mock host; PR #98 explicitly said not to
  claim complete yet.
- **Previously audited issues re-checked now that dependencies merged:**
  - Still In Progress: #1 ON-01 (two-fiscal-year series allocation + printer
    choice persistence not demonstrated), #6 MD-03, #10 INV-01 (only remaining:
    explicit opening+movements reconciliation after process restart test), #15
    INV-06 (recalled-stock disposition + trace UI), #34 PUR-01 (supplier UI),
    #46 ORD-01, #47 ORD-02, #49 ORD-04 (close-remainder/reopen + UI), #51
    EXP-01, #52 EXP-02 (return workflow UI), #53 EXP-03 (follow-up owner/date +
    claims UI), #54 EXP-04 (claims UI), #56 CRM-01 (customer UI; retention
    preferences), #57 CRM-02 (customer-request reservation is still not consumed
    by sales planning; request UI), #71 SYS-01 (API enforcement now covers Rx/
    finance/stock adjustment; operational UI enforcement remains phase 2),
    #74 SYS-04 (backup/restore #84 still unmerged), #87 SYS-17 (credential
    change UI/owner recovery), #72 SYS-02, #73 SYS-03 (still Todo: seven-day
    end-to-end exercise not executed), #81 SYS-11 (25k benchmark + UI).
  - Unchanged from the first audit: MD-01/02/04, INV-02/04, PUR-01 etc. remain
    UI-dependent; no further Done claims.

## Why not more Done

The newly merged slices are service/API + tests; the operational UI (billing,
receiving, Rx workspace, reports/closing, etc.) is deliberately phase-2 work on
`feat/ui-operations` with no PR yet. Marking those requirements Done would
overstate the delivered product and contradict the merged PRs' own gaps. `FIN-01`
is explicitly incomplete; hardware/benchmark evidence (real Windows, physical
printer/scanner, real Android phone/OCR accuracy, 25k-product P95, low-end
4 GB/HHD) remains pending as recorded in the Project README.

## State / docs updated in this refresh

- GitHub Project statuses: 5 items → Done (#76, #37, #40, #30, #32); counts
  **6 Done / 56 In Progress / 26 Todo**; 51 evidence comments posted.
- Project README refreshed (timestamp 22 Dec 2026, 18:50 UTC): all code slices
  merged, UI phase 2 in progress with no PR yet, open PR #100, audit counts and
  honest hardware/benchmark gaps.
- `docs/agent-ops/board.json`: done issues added (#76/#30/#32/#37/#40 with
  PR/task/owner/timestamps); `mergeState` → main `f5b964e`, merged includes
  #93/#95/#96/#98/#99, inReview [#100], `notCoveredByAudit: []`, previous audit
  snapshot kept; `projectSync.lastAudit` updated (done/inProgress/todo, counts,
  report link); `next` recomputed = `[71, 79]`.
- `docs/agent-ops/README.md` + `LOOP.md` current-state counts/next updated;
  first audit doc gets a pointer to this refresh. Board tests updated.
- No application code changed. Issues remain open on GitHub; only Project Status
  and comments changed.
