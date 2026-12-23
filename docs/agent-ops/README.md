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

## Current state (final post-#157 fold, 23 Dec 2026)

- **92 issues** from [ISSUE_INDEX.md](../../ISSUE_INDEX.md) with dependency IDs.
  Final board fold at main `566f365` (post-#157): workflow slices merged —
  **#149 SYS-10 benchmark harness** (`60958e7`), **#152 SYS-14 backup/restore
  drill** (`f5c996a`), **#151 STK-02 sale orders/challans/partial invoicing
  v23** (`24a2857`), **#153 post-wave fold** (`cb066a3`), **#154 PKS ON-04
  sanitized owner+accountant review pack** (`9a4262f`), **#155 SYS-10 memory
  optimisation** (`4d525ce`), **#156 post-#155 fold** (`c80a1a1`), **#157
  SYS-10 import/OCR memory follow-up** (`566f365`); #150 fold (`58fc028`).
  No open PRs (`inReview []`); `board.next = [71, 79]` (mechanical: SYS-01,
  SYS-09).
  Project re-read all 92 items: **8 Done (ON-02 #2, INV-05 #14, SYS-06 #76,
  PUR-02 #35, PUR-04 #37, PUR-07 #40, RX-02 #30, RX-04 #32) · 1 In Progress
  (#145 ON-04) · 83 Todo**. Done list unchanged.
  **NO ACTIVE CLAIMS / WIP 0 ACTIVE slices after this fold** — only **#145
  ON-04** is In Progress (task-161 + conductor task-170 tracking the local
  kept trial; blocked on owner/accountant/hardware). **#80 SYS-10** stays
  OPEN with residual targets → **Todo + `pilot:queued-partial`**
  (`status:in-progress` removed; tasks 183/184/185 completed); **#138 STK-02**,
  **#84 SYS-14**, **#82 SYS-12**, **#137 STK-01**, **#77** and all other merged
  partials are Todo + `pilot:queued-partial`. `mergeState` main `566f365`,
  merged += #156,#157, `inReview []`, `notCoveredByAudit` adds #156,#157;
  `projectSync.lastAudit` snapshot **8/1/83**.
- **#80 SYS-10 memory work — final state after #155 + #157:**
  - **#155 (steady/report):** steady 663.4→**552.0 MB**; imports/OCR
    799.0→**721.0 MB**; report-phase app 1,817.3→**1,264.8 MB** (server
    1,411.9→830.9); overall peak 1,817.3→**1,330.5 MB** (nav).
  - **#157 (bounded import/OCR follow-up; same-host clean-head full fixture,
    baseline #155 code `8b0f991` vs after `5803b56`/`0be1a40`):**
    **imports/OCR comparator 721.0→656.3 MB** (−64.7; **residual +56.3 MB vs
    ≤600 — target NOT met**); import phase 696.4→656.3 (server 320.7→**262.1**;
    browser 382.9→402.1 variance); OCR 721.0→656.3 (server 345.3→**262.1**;
    browser 375.7→394.2 variance); **import request 5,241.9→1,077.7 ms
    (−79.4%)**; steady 552.0→571.3 (browser +20.3 variance, not chased);
    report phase 1,264.8→1,052.6 / server 830.9→600.9 (observed, not a
    target); overall peak 1,330.5→1,192.1; search P95 102.99 ms; bill P95
    8.23 ms; startup 680.7/681.0 ms; CI guards pass;
    **PENDING_TARGET_HARDWARE**. Changes: prepared-statement cache (LRU
    512), import-preview-only `temp_store=FILE` (WAL+`synchronous=FULL`
    unchanged), staging-buffer release, cached SAVEPOINTs, dryRun-only
    history-write skip (approval unchanged); runner/fixture/attribution/
    budgets unchanged. **#155 canonical parity folded**:
    `canonical-parity-9a4262f-vs-4d525ce.json` — all 5 report endpoints
    byte/canonical identical + DB sha256/fixture identity. Preview dry-run
    parity: normalized JSON 2,270,725 bytes old=new (sha `2cd46f19…`,
    reviewer-2 independently confirmed; prose-only artifact noted
    non-blocking). Next levers: fast validation-only preview without 2,000
    real inserts, XLSX parse worker/lazy xlsx, lighter browser shell/page
    lifecycle.
  - **Recommendation: HOLD at #145 owner-review** (no owner reply yet) and
    **schedule the 4 GB Windows target-PC run**; **no further #80 slice
    unless the owner wants it**. No target is claimed met; #80 stays OPEN /
    queued partial.
- **#145 ON-04 state + blocker:** preflight/actual-backup dry run merged
  (#147); **sanitized owner + accountant review pack merged (#154 at
  `9a4262f`) and posted on #145** (comment 7995978024: source 2026-12-21,
  fingerprint `cf96fbdc…`, mapping v1, 1,127 items→811/316, 2,832 lots→576/
  972/1,284, 1,626 exception rows, accepted cost ₹9,01,168.27 / MRP
  ₹42,54,444.07, zero opening balances because BL_AMT all zero → same-date
  PKS outstanding/valuation reports required, checklist A–K). **Local kept
  trial store** (actual family data) staged with `--keep-trial` outside the
  repo (4.6 MB; README-TRIAL local; HTTP 200 then clean stop, no reset; dry
  run 6.6 s / RSS 457 MB; original backup unchanged). **Owner reply pending;
  no approval implied.** Blockers before an approved ON-03 (#3) opening commit
  in a separate trial store: **owner+accountant written acknowledgements,
  same-date PKS outstanding/valuation reports (BL_AMT all zero),
  classification/cost-basis/GST decisions, pre-import encrypted backup/owner
  approval, 4 GB Windows target evidence.** #145 stays In Progress.
- **Workflow execution path (owner direction, 23 Dec):**
  - **A — PKS migration (first priority):** #145 preflight/dry run + review
    pack (#147/#154), local kept trial staged; #2 opening import Done; #3
    ON-03 guided migration merged (#128) queued-partial; #84 backup/restore
    drill merged (#152); #79 installer merged (#136 draft); #72 UX merged
    (#143). **Primary next step: owner+accountant review/acks + same-date
    reports; then 4 GB Windows target.**
  - **B — Stockist billing & collections:** #28 POS-11 merged (#135), #137
    STK-01 v21 (#144), #138 STK-02 v23 (#151), #82 SYS-12 v22 (#142). Queued
    partial for pilot acceptance: real paper/printer/scanner, owner-witnessed
    12-line invoice/collection demo, accountant sign-off on scheme GST/PTR/
    party rates/invoice profile, actual trial evidence.
  - **C — Windows reliability & receiving:** #149 harness + #155 optimisation
    + #157 import/OCR follow-up merged (residuals above; 4 GB pending), #84
    drill (#152), #82, #72, #79, #73, #83/#85/#86 partials; #43–#45 OCR/
    receiving need real phone + printed distributor invoice + Windows pairing
    (hardware/owner blocked); #83 crash/power needs real Windows power-cut/
    disk-full target. All Open in Todo + `pilot:queued-partial`.
  - **Next:** **hold at #145 owner-review** (no owner reply) and **schedule
    the 4 GB Windows target-PC run**; **no further #80 slice unless owner
    wants**. `board.next = [71, 79]` is mechanical only — lead/plan decision,
    no new claim; WIP 0 active.
- **GitHub Project sync active (BLOCK-001 resolved):** the `project` scope is
  granted. After this fold all **92** items were re-read and **8/1/83**
  verified (writes: #80 → Todo + `pilot:queued-partial`; #145 stays In
  Progress; earlier #84/#138/#80 → Todo + `pilot:queued-partial`). Issue labels
  + `board.json` remain the durable mirror; see [BLOCKERS.md](BLOCKERS.md).
- **Owner-directed stockist pilot overlay (23 Dec 2026):** see
  [STOCKIST-PILOT.md](STOCKIST-PILOT.md) — **35 `pilot:stockist-must`** and
  **9 `pilot:stockist-next`** issues in `board.json.pilotStockist`;
  **#145 ON-04 is first priority** (`pilot:stockist-first`). Max three active
  slices one per workflow; WIP 0 active after this fold. Do not bypass evidence
  gates.
- **Merged history and open PRs:** all earlier slices landed on `2a75dcc`
  (v1–v15); wave-2 merges: **#131 MD-06 (v16), #132 EXP-05 (v17), #135 POS-11
  (v18), #134 MD-05 (v19), #133 SYS-07 (v20), #144 STK-01 (v21), #142 SYS-12
  (v22), #151 STK-02 (v23)**; #143 SYS-02 UX, #136 packaging (#79 installer
  draft), #141/#145/#146/#148/#150/#153/#156 docs/audits, **#149 SYS-10
  harness, #152 SYS-14 drill, #154 PKS ON-04 review pack, #155 SYS-10 memory
  optimisation, #157 SYS-10 import/OCR memory follow-up**. Main `566f365` is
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
