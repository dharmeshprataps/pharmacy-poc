# Post-merge acceptance audit — 22 Dec 2026 (main `71f2e7c`)

Conductor audit of the merged slices: foundation #89, catalog/inventory #91,
ops #92, UI phase 1 #94, agent-ops #90/#97. The audit compares every audited
issue's functional scope and acceptance scenarios with the merged evidence on
`main` and updates the GitHub Project Status field + per-issue comments.

> **Superseded counts:** this is the `71f2e7c` snapshot (1 Done). See the
> [post-merge refresh](2026-12-22-post-merge-refresh.md) at main `f5b964e`
> (all code slices merged; 6 Done / 56 In Progress / 26 Todo) for the current
> state and the newly accepted issues.

> **Post-audit update — 22 Dec 2026, 18:20 UTC.** This audit evidence is a
> **snapshot of main `71f2e7c`** (recorded 18:04:44Z). After that snapshot,
> **#98 merged at 18:02:55Z** and **#95 merged at 18:04:57Z**, so current main is
> **`35015ae`**. Both are merged but are **not covered by this audit** — they are
> queued for the next audit pass. The "in review" rows and status counts below
> describe the `71f2e7c` snapshot only; the Project README carries the current
> live status.

**Rule applied:** Project Status is **Done** only when every acceptance scenario
and functional-scope item for the issue is demonstrated by merged, reviewed
evidence on `main` (tests, E2E, APIs, screens) and no known merged-PR gap remains.
Partial, UI-pending, cross-module-pending, benchmark/hardware-dependent or
otherwise unverified issues stay **In Progress** with the remaining gap noted.
Issues remain open on GitHub (only the Project Status was changed by this audit).

## Verification of main at audit

Run from a clean worktree at `71f2e7caa4` (Node v26.8.1, macOS host):

```text
$ npm run typecheck            # tsc --noEmit, clean
$ npx vitest run               # 14 files / 113 tests passed
$ npm run build                # Vite build + esbuild server OK
$ npx playwright test          # 9/9 passed
$ node --test scripts/agent-*.test.mjs   # 132 gate tests passed
$ node scripts/agent-board.mjs sync --check   # 88 issues match ISSUE_INDEX.md
```

Main CI note: the merges were performed by the auto-merge workflow with
`GITHUB_TOKEN`, so no new `push` workflow runs were created for the merge
commits; the commands above are the conductor's own verification on `main`
at the `71f2e7c` snapshot (later #98/#95 merges are not covered here).
The `verify` + Windows checks passed on each PR head before merge. GitHub-hosted
runner/Windows evidence is not real-hardware evidence (see Project README).

## Merged vs in review at the audit snapshot (`71f2e7c`)

| State | PRs |
| --- | --- |
| Merged on `main` `71f2e7c` | agent-ops #90, #97 · foundation #89 · catalog/inventory #91 · ops #92 · UI phase 1 #94 |
| Merged after this audit snapshot (not covered — next audit pass) | #98 Android scanner + Windows packaging (18:02:55Z), #95 purchasing/OCR (18:04:57Z) → current main `35015ae` |
| In review (not on main at the snapshot; still in review) | #93 finance, #96 sales/Rx |

Merged PRs explicitly stated that requirement issues were not being closed:
#89 "issues remain open until module PRs and UI evidence complete them"; #91
"UI screens … still need conductor screenshot approval before #4/#5/#6/#7/#13/#34/#81
can be closed"; #92 "UI screens + screenshot approval, cross-module posting
paths, P1 expansions and Windows/Android evidence remain outside this branch".
UI phase 1 (#94) deliberately ships honest module-preview placeholders for all
operational routes; the connected operational UI is the next phase.

## GitHub Project status changes

| Issue | Requirement | Before | After | Evidence / remaining gap |
| --- | --- | --- | --- | --- |
| #14 | INV-05 Physical cycle count and approved adjustments | In Progress | **Done** | `inventory.test.ts` INV-05 suites: count sessions (product/rack/lot), observed vs expected, approved adjustment with reason and valuation, before/after + audit (`inventory.count.approved`), duplicate approval 409, unauthorized 403, stale `COUNT_STALE` with no movement and recount. Scope is API/service-level; no UI bullet. |

Project counts after audit: **Done 1 · In Progress 61 · Todo 26** (previously
In Progress 62 · Todo 26). `todo` #73 got an explanatory audit comment; its
status stays Todo.

### Audited issues kept In Progress (with per-issue comments on GitHub)

| Issue | Requirement | Merged evidence (summary) | Remaining before Done |
| --- | --- | --- | --- |
| #4 | MD-01 Canonical medicine and retail product variants | catalog API + tests: separate strengths/packs, barcode ambiguity, historic name snapshots | Product-master UI (placeholder), real billing snapshot via #96 |
| #5 | MD-02 Effective-dated tax/schedule/storage classification | rules resolution by date, future changes, overlaps, unverified flags, unauthorized edit | Unverified-Rx hold in checkout via #96; classification editor UI |
| #6 | MD-03 Exact pack hierarchy and loose unit conversion | unit conversions, non-splittable, `PACK_LOCKED`, pack/lot guard | Receive→sell workflow via #95/#96; UI |
| #7 | MD-04 Keyboard medicine lookup with distinct variants | ranking/aliases/barcode resolution/availability tests | Counter + purchase integration (#95/#96), lookup UI, 25k P95 benchmark |
| #10 | INV-01 Authoritative batch/receipt-layer stock ledger | append-only ledger, independent batches/cost layers, same batch across receipts | Receipt-event idempotency via #95 (no receipt caller/test on main) |
| #11 | INV-02 Stock state transitions and hard availability gates | state transfers, DB non-negative, quarantine/recall/expiry/reserved gates, last-unit serialization | `POST /api/sales` commit gate (#96), per-state UI/counter exposure |
| #13 | INV-04 Rack and shelf location management | rack list/search, reassign audited with zero movement, historic rows unchanged | Lookup/picking UI, location report, missing-location indication |
| #15 | INV-06 Batch recall, quarantine and trace-back | recall across two receipts, block recalled, trace with minimised customer data | Recalled-stock disposition actions, actual sale commit via #96, UI |
| #34 | PUR-01 Supplier master and terms management | supplier CRUD/terms/archive/mappings/tests | Supplier UI; purchase/replacement consumption via #95 |
| #81 | SYS-11 Indexed local medicine lookup and version freshness | version/freshness, aliases, bounded search, unresolved flags | UI display of freshness/unresolved flags; 25k P95 benchmark |
| #46 | ORD-01 Digital shortage book and unmet demand | aggregate demand/source links, edit/cancel, permission, PO link guard | Shortage queue UI; real receipt→shortage via #95 |
| #47 | ORD-02 Explainable reorder proposal | formula + edge cases + pack rounding + no stock writes | Proposal UI with editable qty/reason; real inbound via #95 |
| #48 | ORD-03 Supplier-grouped reorder and PO drafts | PO drafts, totals, exports CSV/text/JSON, no stock effect | PDF export; order review/save/export UI |
| #49 | ORD-04 Purchase order lifecycle and partial receipt | states, draft≠inbound, partial via SQL, cancel releases remainder | Real receipt posting + callback idempotency via #95; close-remainder/reopen; UI |
| #51 | EXP-01 Batch expiry and return-deadline queue | buckets, deadlines, unknown terms, qty/value, filters, CSV | Expiry queue UI; refresh after real flows (#95/#96) |
| #52 | EXP-02 Quarantine and initiate supplier returns | 3-of-10 quarantine, validations, slips, dispatch, no credit until settlement | Real posted source purchase (#95); select/slip UI |
| #53 | EXP-03 Supplier return claims and replacements | 6/2/2 reconciliation, duplicate ack, replacement caps, credits, write-off | Follow-up owner/date fields; replacement receipt via #95; claims UI |
| #54 | EXP-04 Supplier credit note and replacement settlement | credit note + allocation, ₹300/₹500, caps, reconciliation identity, replacement validation | Finance ledger/payments API (#93); replacement receipt (#95); UI |
| #56 | CRM-01 Minimal customer profiles and history | CRUD/search/duplicates, history, ledger, cashier vs pharmacist fields | Customer UI; real partial-payment API (#93); retention preferences |
| #57 | CRM-02 Customer request through shortage/receipt/fulfilment | request states, reservations, cancel, completion link | Reservation↔sales gap (#96), real receipt (#95), request UI, Rx revalidation |
| #71 | SYS-01 Local roles, permissions and store isolation | permission matrix, service-boundary tests, role change + audit, UI role gating | Rx export/financial/stock-adjust scenarios need #96/#93 + UI |
| #74 | SYS-04 Audit trail and secure change history | append-only audit, triggers, before/after, audit UI, events across merged modules | Billing/Rx/financial events (#96/#93); backup/restore verification (#84) |
| #76 | SYS-06 Idempotent posting and concurrency safety | `withImmediate`, `withIdempotentOperation`, non-negative DB guards, last-unit serialization | Posting endpoints (#93/#95/#96); no idempotency caller/test on main yet |
| #87 | SYS-17 Local authentication and user switching | scrypt/CSRF/session/lock/lockout/switch + E2E, audit | Credential-change UI + `must_change_password` enforcement; owner recovery; audit-after-switch |
| #1 | ON-01 Store setup, fiscal and licence configuration | setup wizard, owner-only settings, invoice series, validation, e2e | Invoice/store-identity + snapshots via #96; purchase/register consumption (#95/#93) |
| #72 | SYS-02 Low-resolution keyboard-first Windows UI | responsive shell 1366/1024, keyboard forms, no remote assets, 30/30 screens | Operational POS screens, scanner/printer paths, 125% scaling + low-end Windows hardware |
| #73 | SYS-03 End-to-end offline-first store operation | (comment only; remains Todo) | 7-day end-to-end exercise needs #93/#95/#96 + operational UI |

All of the above received a per-issue GitHub comment with this evidence and the
specific remaining items (28 comments posted 2026-12-22).

## Documentation / state updated with this audit

- `docs/agent-ops/board.json`: `projectSync` → active/updated with `lastSyncedAt`
  + `lastAudit`; `BLOCK-001` → resolved; INV-05 (#14) → `done` (PR #91); new
  `mergeState` records the audit snapshot (`71f2e7c`) and current main
  (`35015ae`): merged #90/#97/#89/#91/#92/#94/#98/#95, in review #93/#96, with
  `#98`/`#95` marked `notCoveredByAudit` (next audit pass); `next` still
  `[71, 76, 79]`.
- `docs/agent-ops/BLOCKERS.md`: BLOCK-001 moved to resolved with resolution
  evidence; no open blockers; Project sync active.
- `docs/agent-ops/README.md`, `LOOP.md`, `GITHUB-WORKFLOW.md`, `ROLES.md`,
  `AGENTS.md`, `.agents/README.md`, `.agents/conductor.md`: BLOCK-001 marked
  resolved and Project sync described as active.
- `scripts/agent-lib/board-core.mjs` defaults + `scripts/agent-board.test.mjs`,
  `scripts/agent-repo.test.mjs` updated to assert the new post-audit state.
- GitHub Project README updated to the post-audit live status.

## Notes and limitations

- **No other issue meets the full acceptance bar yet.** The merged slices are
  backend/API enablement + UI phase 1 shell; operational UI screens are phase 2,
  and #93 finance and #96 sales/Rx remain in review. #95 purchasing and #98
  Android/Windows merged after this audit snapshot and are **not covered** by it
  (next audit pass). Marking more issues Done would overstate the delivered
  product and contradict the merged PRs' own "not Closes / remaining gaps"
  statements.
- **INV-05 (#14) is Done at the service/API boundary.** Its functional scope and
  acceptance scenarios contain no user-visible screen requirement; the
  `/inventory` screen remains an honest phase-2 placeholder. If the team decides
  operational UI must exist before any requirement is Done, revert #14 to In
  Progress — this is the one judgement call in the audit.
- Hardware/field validation remains pending as stated in the Project README:
  Windows 11/10 offline installer, 4 GB/HDD benchmarks, printer/scanner,
  real Android phone camera/OCR accuracy, pharmacist/accountant validation.
- Main merge commits were not covered by `push` CI (auto-merge uses
  `GITHUB_TOKEN`); the conductor ran the full local verification listed above.
  This is a CI trigger observation, not a blocker.
