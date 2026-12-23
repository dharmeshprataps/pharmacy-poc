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

## Current state (final post-wave fold, 23 Dec 2026)

- **92 issues** from [ISSUE_INDEX.md](../../ISSUE_INDEX.md) with dependency IDs.
  Final board fold at main `24a2857` after **all three workflow slices merged**:
  **#149 SYS-10 benchmark harness** (`60958e7`), **#152 SYS-14 backup/restore
  acceptance drill** (`f5c996a`), **#151 STK-02 sale orders/challans/partial
  invoicing v23** (`24a2857`); plus #150 board fold (`58fc028`). No open PRs
  (`inReview []`). `board.next = [71, 79]` (mechanical eligibility: SYS-01,
  SYS-09).
  Project re-read all 92 items: **8 Done (ON-02 #2, INV-05 #14, SYS-06 #76,
  PUR-02 #35, PUR-04 #37, PUR-07 #40, RX-02 #30, RX-04 #32) · 1 In Progress
  (#145 ON-04) · 83 Todo**. Done list unchanged.
  **NO ACTIVE CLAIMS remain after this fold** — only **#145 ON-04** is In
  Progress (task-161 + conductor task-170 tracking the local kept trial).
  **#138 STK-02** merged in #151 but stays OPEN with residuals → **Todo +
  `pilot:queued-partial`** (`status:in-progress` removed); **#84 SYS-14**,
  **#80 SYS-10**, **#82 SYS-12**, **#137 STK-01**, **#77** and all other merged
  partials are Todo + `pilot:queued-partial`. WIP limit 3 active slices one per
  workflow; the next slice is not yet chosen (do not claim without lead/plan).
  `mergeState` main `24a2857`, merged += #150,#152,#151, `inReview []`,
  `notCoveredByAudit` adds #150,#152,#151; `projectSync.lastAudit` snapshot
  **8/1/83**.
- **#145 ON-04 final local trial state:** kept trial store with actual family
  stockist data staged **locally with `--keep-trial` outside the repo**
  (4.6 MB; local handoff note README-TRIAL.md; HTTP 200 health-checked, then
  stopped cleanly, no reset; raw/family data never committed/uploaded; dry run
  6.6 s, RSS 457 MB; nothing posted; source unchanged; controls matched).
  **Blockers before an approved ON-03 (#3) opening commit in a separate trial
  store:** owner+accountant written acknowledgements, same-date PKS
  outstanding/valuation control reports (BL_AMT all zero), classification/
  cost-basis/GST review, pre-import backup/owner approval, 4 GB Windows target
  evidence. #145 stays In Progress until mandatory acceptance passes.
- **Workflow execution path (owner direction, 23 Dec):**
  - **A — PKS migration (first priority):** #145 ON-04 preflight/dry-run merged
    (#147) and actual-backup trial staged locally (above); #2 opening import
    Done; #3 ON-03 guided migration merged (#128) queued-partial; #84 backup/
    restore acceptance drill merged (#152, synthetic Mac drill 21/21 checks,
    7/7 negatives, hash MATCH, pre-restore safety archive + rollback; real
    Windows/USB/4 GB/power-cut evidence pending); #79 installer merged (#136,
    draft packaging); #72 UX merged (#143).
  - **B — Stockist billing & collections:** #28 POS-11 merged (#135), #137
    STK-01 wholesale PTR/paid-free/returns merged (#144, v21), #138 STK-02
    orders→challans→partial invoicing merged (#151, v23), #82 SYS-12 print/
    scanner merged (#142, v22); all queued partial for remaining pilot
    acceptance. Open: real paper/printer/scanner, owner-witnessed 12-line
    invoice/collection demo, accountant sign-off on scheme GST/PTR/party rates/
    invoice profile, actual trial evidence.
  - **C — Windows reliability & purchase receiving:** #80 SYS-10 benchmark
    harness merged (#149; Mac steady 627 MB vs 400 target and import/OCR ~665 vs
    600 are honestly OVER; search/bill pass; actual 4 GB/HDD target + owner
    timings pending), #84 drill, #82, #72, #79, #73, #83/#85/#86 partials;
    #43–#45 OCR/receiving need real phone + printed distributor invoice +
    Windows pairing (hardware/owner blocked); #83 crash/power needs real
    Windows power-cut/disk-full target. These stay Open in Todo with
    `pilot:queued-partial`.
  - **Next:** unblock #145 evidence (owner+accountant review pack, same-date
    reports, classification/cost/GST decisions, 4 GB Windows target) before
    approved ON-03 opening commit; then choose the next eligible work
    (`board.next = [71, 79]` mechanical; lead/plan decision — no new claim
    yet).
- **GitHub Project sync active (BLOCK-001 resolved):** the `project` scope is
  granted and the Project is readable/writable. `board.json.projectSync` is
  `active`/`updated: true`; after the final fold all **92** items were
  re-read and **8 / 1 / 83** verified (writes: #138 → Todo +
  `pilot:queued-partial`; #145 stays In Progress; earlier #84/#80 → Todo +
  `pilot:queued-partial`). Issue labels + `board.json` remain the durable
  mirror; **never claim a GitHub Project update without an actual verified
  write**. See [BLOCKERS.md](BLOCKERS.md).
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
  #142 SYS-12 (v22), #151 STK-02 (v23)**; #143 SYS-02 UX, #136 packaging
  (#79 installer draft), #141/#145/#146/#148/#150 docs/audits, **#149 SYS-10
  benchmark harness, #152 SYS-14 backup/restore drill**. Main `24a2857` is
  green; no open PRs. Migrations v1–v23 are contiguous. See the historical
  audits below for independent full-suite counts.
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
