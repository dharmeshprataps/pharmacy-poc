# Agent operating system (pharmacy-poc)

How the pharmacy-poc build is run by DSH Agent Teams: four roles, a
round-by-round conductor loop, a single-account GitHub review/merge evidence
gate, per-screen screenshot approval, a durable board and blocker handling.
This is process tooling — no application code or app architecture lives here
(application architecture is owned separately by the lead).

## Current owner direction

Follow [STOCKIST-PILOT.md](STOCKIST-PILOT.md) for the three end-to-end workflows, first-priority #145 ON-04, maximum three active slices, and active-only Project Status semantics. All older audit counts below describe historical snapshots.

## Read in this order

| Document | What it answers |
| --- | --- |
| [ROLES.md](ROLES.md) | Who does what: conductor, coder, reviewer, architect; model routing (`deepseek-account/deepseek-flash`, low/low/low/high); spawn rules |
| [LOOP.md](LOOP.md) | Executable per-round loop: pick → assign → build → review → architecture (on request) → screenshot approval → gate → merge → complete → report |
| [GITHUB-WORKFLOW.md](GITHUB-WORKFLOW.md) | Single-account evidence gate, markers, labels, PR policy, CI, auto-merge workflow, failure handling, BLOCK-001 |
| [WINDOWS-TESTING.md](WINDOWS-TESTING.md) | Windows x64 CI is default, local UTM VM is stopped after a host restart; device verification and safe access on user request |
| [SCREEN-APPROVAL.md](SCREEN-APPROVAL.md) | Screenshot manifest + per-screen conductor approval: hashes, routes, viewports, exact head, decisions, timestamps |
| [LABELS.md](LABELS.md) | Issue `status:*` and PR evidence label taxonomy + lifecycle |
| [BLOCKERS.md](BLOCKERS.md) | `BLOCK-001` (resolved) and the blocker/incident protocol |
| [`.agents/README.md`](../../.agents/README.md) | Spawnable role briefs + task-packet template + exact `subagent(...)` invocation |
| [STOCKIST-PILOT.md](STOCKIST-PILOT.md) | Owner-directed delivery priority waves and stockist acceptance gates |
| [board.json](board.json) | Durable work board: all 92 issues from `ISSUE_INDEX.md` + workflow state + `next` + blockers |
| [config.json](config.json) | Gate policy: repo, base branch, required checks, label names, manifest path |
| [labels.json](labels.json) | Machine-readable label taxonomy (`agent-labels.mjs ensure`) |
| [screens/](screens/README.md) | Manifest/approval/registry schemas, illustrative example (not evidence), durable registry |

## Current state (post-#149 board fold, 23 Dec 2026)

- **92 issues** from [ISSUE_INDEX.md](../../ISSUE_INDEX.md) with dependency IDs.
  Board fold at main `60958e7` after **#149 SYS-10 merged** (`60958e7`) and the
  #148 board fold (`9f619ba`); no open PRs (`inReview []`).
  `board.next = [71, 79]` (SYS-01, SYS-09). Project re-read all 92 items:
  **8 Done (ON-02 #2, INV-05 #14, SYS-06 #76, PUR-02 #35, PUR-04 #37,
  PUR-07 #40, RX-02 #30, RX-04 #32) · 2 In Progress (#138 STK-02, #145 ON-04)
  · 82 Todo**. Done list unchanged.
  **WIP (2 active slices, one per workflow):** **A** #145 ON-04 continuation
  (actual-backup trial staged locally; owner+accountant review, same-date
  source report, 4 GB Windows target; `task-170`/`task-161`); **B** #138
  STK-02 orders→challans→partial invoicing (coder-sales `task-166`;
  lead-approved dependency waiver — board `dependsOn` untouched; migration
  v23 after v22; conductor screens `task-167`, reviewer-4 `task-168`,
  architect `task-169`). **Workflow-C slot is open** — recommendation: #84
  SYS-14 backup/restore acceptance drill (no C claim yet).
  **#80 SYS-10** merged in #149 but stays **OPEN** with residuals (actual
  4 GB/HDD Windows target, owner-witnessed timings, Mac memory over target
  627/400 steady + 665/600 import, search/bill pass) → **Todo +
  `pilot:queued-partial`** (no active claim; `status:in-progress` removed).
  #82/#137/#77/#83/#84/#85 and other merged partials remain Todo +
  `pilot:queued-partial`. `mergeState` main `60958e7`, merged += #149,
  `inReview []`, `notCoveredByAudit` #130–#136,#141–#145,#147,#149;
  `projectSync.lastAudit` snapshot **8/2/82**.
- **#145 actual-backup outcome:** lead ran the merged read-only PKS pipeline
  with `--keep-trial` into a **LOCAL-ONLY trial store outside the repo**
  (4.6 MB; staged PKS migration + local exception sidecar; synthetic demo
  seed; nothing posted; source unchanged; all controls matched; dry run 6.6 s,
  RSS 457 MB; local handoff note README-TRIAL.md); the kept trial store was
  health-checked HTTP 200 via a local server, then stopped cleanly (no reset).
  Raw/family data stays local only. **Actual approved ON-03 opening commit
  remains blocked** on owner+accountant acknowledgements, same-date
  outstanding/valuation reports (BL_AMT all zero), classification/cost/GST
  review and 4 GB Windows target evidence.
- **GitHub Project sync active (BLOCK-001 resolved):** the `project` scope is
  granted and the Project is readable/writable. `board.json.projectSync` is
  `active`/`updated: true`; after the fold all **92** items were re-read and
  **8 / 2 / 82** verified (writes: #80 → Todo + `pilot:queued-partial` with
  `status:in-progress` removed; #138/#145 stay In Progress; earlier #82/#137 →
  Todo + `pilot:queued-partial`). Issue labels + `board.json` remain the
  durable mirror; **never claim a GitHub Project update without an actual
  verified write**. See [BLOCKERS.md](BLOCKERS.md).
- **Owner-directed stockist pilot overlay (23 Dec 2026):** see
  [STOCKIST-PILOT.md](STOCKIST-PILOT.md) — **35 `pilot:stockist-must`** and
  **9 `pilot:stockist-next`** issues in `board.json.pilotStockist`;
  **#145 ON-04 is first priority** (`pilot:stockist-first`), then the three
  documented workflows (A migration first, B wholesale billing/printing/
  collections, C Windows/install/receiving/OCR/backup); max three active
  slices, one per workflow. Do not bypass evidence gates.
- **Merged history and open PRs:** all earlier slices landed on `2a75dcc`
  (v1–v15); the wave-2 PRs then merged: **#131 MD-06 (v16), #132 EXP-05 (v17),
  #135 POS-11 (v18), #134 MD-05 (v19), #133 SYS-07 (v20), #144 STK-01 (v21),
  #142 SYS-12 (v22)**; #143 SYS-02 UX, #136 packaging (#79 installer draft),
  #141/#145/#146/#148 docs/audits, **#149 SYS-10 benchmark harness (no
  migration)**. Main `60958e7` is green; no open PRs. Migrations v1–v22 are
  contiguous. WIP round 2 claims recorded in `board.json` (#138
  coder-sales/task-166 with lead dependency waiver; #80 completed in #149 and
  queued partial; #145 continuation). See the historical audits below for
  independent full-suite counts.
- **Historical — owner-directed chemist UX acceptance update (19:00Z 22 Dec 2026):**
  mandatory criteria were added to **17 requirements** (#7, #13, #18, #19, #23,
  #24, #35, #43, #44, #45, #46, #48, #51, #60, #67, #72, #80; #72 is the
  cross-module contract). Follow-up tasks **50–53**, the PR109 polish
  (task-61) and the host scanner follow-up (task-60) are merged as **PRs
  #108–#113**. Done list unchanged: **#2 ON-02 and #35 PUR-02 are Done**;
  **#45, #43/#44 (real phone + real USB/NIC), #72/#67/#60 and
  #7/#18/#19/#23/#24, #80 remain open** with exact gaps in the audits (queued
  `Todo` with `pilot:queued-partial` under the delivery-focus rule).
  Hardware/benchmark gaps remain (real Windows/phone, physical
  printer/scanner, 25k P95, low-end 4 GB/HDD).
- Under user-delegated merge authority the **reviewer** owns merge after
  acceptance; the conductor approves screenshots and may precheck the gate but
  does not merge by default.
- UI PRs get a screenshot manifest + per-screen conductor approval. The
  agent-ops PRs are **not** UI PRs (no manifest, no screenshots).

## Quick start

```bash
# once per bootstrap
node scripts/agent-labels.mjs ensure
node scripts/agent-board.mjs sync --check

# every round
node scripts/agent-board.mjs show
node scripts/agent-board.mjs next

# self-tests (also run in CI "verify")
node --test scripts/agent-*.test.mjs
```

`gh` must be authenticated as the repo owner (`dharmeshprataps`); scripts read
the repository from `config.json` (override with `--repo`).

## The loop in one picture

```text
next ──▶ claim ──▶ team_task_create + spawn coder (low) ──▶ coder implements + tests + ready PR
                                                                │
                                            UI? ──▶ manifest + screens:required
                                                                │
          review ──▶ spawn reviewer (low) ──▶ approve / request-changes
                                         └─ major? ──▶ request-architecture ──▶ spawn architect (high) ──▶ signoff
                                                                │
          conductor ──▶ approve every screen (UI) ──▶ precheck evaluate --pre-merge
                                                                │
          reviewer ──▶ all pre-merge conditions green? ──▶ approve-merge ──▶ auto-merge workflow / merge
                                                                │
                                                                ▼
          merged ──▶ conductor completes issue ──▶ round report
```

Nobody merges without a green gate. The reviewer is the default merger once a
PR is accepted and every pre-merge condition passes; the conductor may precheck
the gate but does not merge by default, and coders/architect never merge. Every
approval is bound to the exact PR head SHA; a new commit invalidates all of
them.

## File map

| Path | Purpose |
| --- | --- |
| `.github/workflows/ci.yml` | `verify` required check: agent-ops tests always; app typecheck/lint/test/build once root `package.json` exists |
| `.github/workflows/pr-policy.yml` | `pr-policy` required check: PR body/template policy, read-only |
| `.github/workflows/auto-merge.yml` | `pull_request_target`: trusted `main` gate, verifies evidence at exact head, `--match-head-commit` squash merge; clears stale labels on sync |
| `.github/PULL_REQUEST_TEMPLATE.md` | Required PR sections + agent checklist |
| `.github/ISSUE_TEMPLATE/incident-blocker.yml`, `config.yml` | Blocker/incident form (`incident:blocker`) |
| `scripts/agent-board.mjs` + `agent-lib/board-core.mjs` | Board sync/next/claim/review/block/unblock/complete/comment; parse `ISSUE_INDEX.md` |
| `scripts/agent-gate.mjs` + `agent-lib/gate-core.mjs` | Policy, gate evaluation, approve-merge, merge, auto-merge workflow entrypoint |
| `scripts/agent-review.mjs` | Reviewer + architect approval/request markers and labels |
| `scripts/agent-screens.mjs` + `agent-lib/screens-core.mjs` | Screenshot manifest generation/validation, per-screen approve/reject, status, registry export |
| `scripts/agent-labels.mjs` + `agent-lib/labels-core.mjs` | Label taxonomy ensure/check/list |
| `scripts/agent-lib/github.mjs` | `gh` CLI adapter: PR context, authorized actors, raw files at head, labels, comments, merge |
| `scripts/agent-lib/markers.mjs` | `<!-- dsh:<kind> {...} -->` comment-marker format/parser |
| `scripts/agent-*.test.mjs` | Node test suites: gate, board, screens, labels, repo invariants |
| `.agents/*.md` | Role briefs + spawn/task-packet instructions |
| `docs/agent-ops/screens/*` | Manifest/approval/registry schemas, illustrative example, approval registry |

## Design decisions and non-goals

- **Single account → comment/label evidence gate.** Formal GitHub self-approval
  is impossible and the free private repo has no branch protection, so the
  reviewer/conductor decisions are head-bound HTML-comment markers (JSON),
  paired with labels, CI and an auto-merge workflow. This is a procedural +
  automated gate, not server-enforced protection: the repo owner can still
  bypass it; the protocol forbids that and the audit trail exposes it. See
  "Honest scope" in [GITHUB-WORKFLOW.md](GITHUB-WORKFLOW.md).
- **Architecture review only on reviewer request.** The architect is spawned
  (high effort) only when the reviewer flags a major change; the gate skips
  architecture when not requested.
- **Screenshots are approved by the conductor for every screen**, not just
  "LGTM" on a PR — per-screen hash/route/viewport/head/decision/timestamp in
  `dsh:screens` markers; manifest + images live in the PR.
- **Reviewer-owned merge after acceptance (user delegation).** Once the review
  is approved and all pre-merge conditions pass (architecture signoff only if
  requested, conductor per-screen screenshots for UI PRs, green required
  checks), the reviewer records `dsh:merge-approval` via
  `agent-gate.mjs approve-merge` and executes the gate merge. The marker and
  `merge:approved` label keep their technical gate role `conductor`; the
  reviewer is explicitly authorised to invoke them. The conductor approves
  screenshots and may precheck but does not merge by default; coders and the
  architect never merge.
- **Durable board is generated, not duplicated.** `board.json` stores issue
  numbers, requirement IDs, dependencies and workflow state — never the 88 issue
  bodies (GitHub issues remain the specification).
- **Not included:** application source, app architecture (`docs/architecture`
  is owned by the lead), GitHub Project automation beyond the audited
  `gh project item-edit` status sync, and any secret-dependent automation (only
  the built-in `GITHUB_TOKEN` is used).
- **Board PR:** the conductor's `board.json` + registry updates travel in a
  small `chore(board)` housekeeping PR at round end; issue labels/comments are
  the immediate mirror. See [LOOP.md](LOOP.md) §0.
