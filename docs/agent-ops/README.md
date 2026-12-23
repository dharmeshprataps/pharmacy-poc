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

## Current state (post-CI board sync, 23 Dec 2026)

- **92 issues** from [ISSUE_INDEX.md](../../ISSUE_INDEX.md) with dependency IDs;
  `board.next = [71, 79]` (SYS-01, SYS-09; SYS-06 #76 is Done). Counts after
  the post-CI board sync at main `36f28bc`: **8 Done (ON-02 #2, INV-05 #14,
  SYS-06 #76, PUR-02 #35, PUR-04 #37, PUR-07 #40, RX-02 #30, RX-04 #32) ·
  72 In Progress · 11 Todo**. The Done list is unchanged. After `6bad2ef`
  indexed **STK-01/02/03 #137–#139** (91 issues), the Project sync moved
  **#16 INV-07, #8 MD-05, #28 POS-11, #55 EXP-05 and #77 SYS-07 → In
  Progress** (#9 MD-06 was already In Progress); Todo is now 33, 42, 50, 58,
  66, 78, 82, 88, 137, 138, 139. **#57 CRM-02, #60 FIN-01, #72 SYS-02, #80
  SYS-10, #83 SYS-13, #84 SYS-14 and #73 SYS-03** stay In Progress with
  updated evidence. See
  [audits/2026-12-23-full-wave-audit.md](audits/2026-12-23-full-wave-audit.md),
  [audits/2026-12-22-final-wave-audit.md](audits/2026-12-22-final-wave-audit.md),
  [audits/2026-12-22-post-ux-followup-audit.md](audits/2026-12-22-post-ux-followup-audit.md),
  [audits/2026-12-22-owner-ux-acceptance-update.md](audits/2026-12-22-owner-ux-acceptance-update.md)
  and [audits/2026-12-22-post-merge-refresh.md](audits/2026-12-22-post-merge-refresh.md).
- **GitHub Project sync active (BLOCK-001 resolved):** the user granted the
  `project` scope; the Project is readable/writable. `board.json.projectSync`
  is `active`/`updated: true`; the full-wave audit read all 88 items and the
  post-CI board sync re-read all **91** items and wrote Project Statuses
  (#16/#8/#28/#55/#77 → In Progress; verified **8 / 72 / 11**). Issue labels
  + `board.json` remain the durable mirror;
  **never claim a GitHub Project update without an actual verified write**.
  See [BLOCKERS.md](BLOCKERS.md).
- **Owner-directed stockist pilot overlay (23 Dec 2026):** see
  [STOCKIST-PILOT.md](STOCKIST-PILOT.md) — **34 `pilot:stockist-must`** and
  **9 `pilot:stockist-next`** issues recorded in `board.json.pilotStockist`.
  Prefer the next eligible pilot-must issue in dependency order before
  elective or unrelated work; do not bypass evidence gates. **Pilot must
  first: #79 SYS-09 installer** (the only dependency-eligible pilot-must
  today; #71 SYS-01 is the board-next prerequisite) → then **#80 SYS-10,
  #82 SYS-12 and #72 SYS-02** before elective work; **#137 STK-01 / #138
  STK-02** only after their dependencies, **#139 STK-03** is pilot-next.
- **All code and UI slices are merged** on main `2a75dcc`: agent-ops
  #90/#97/#99/#107/#114/#123, foundation #89, catalog/inventory #91, ops #92,
  finance #93, UI phase 1 #94, purchasing/OCR #95, sales/Rx #96, platform #98,
  demo #100, audit refresh #101, integration tests #102, UI phase 2a #103,
  UI phase 2b #104, UI phase 2c #106, UI phase 2d #105, owner-UX follow-ups
  #108–#113, ON-02 opening import #116, SYS-14 backup/restore #117, SYS-03
  seven-day exercise #118, CRM-02 reservation lifecycle #115, FIN-01
  owner-ack/corrections #119, the SearchForm autofocus-race fix #120, the
  final post-wave audit #123, and the full wave **#122 (INV-08 cold storage,
  v9), #121 (SYS-15 offline updates, v10), #125 (FIN-06 accounting journals,
  v11), #126 (CRM-04 phone/message orders, v12), #124 (SYS-16 external
  services/outbox, v13), #127 (PUR-08 desktop OCR/PDF fallback, v14) and
  #128 (ON-03 ERP migration, v15)**, plus the follow-ups **#129 full-wave
  audit (`7588242`), #130 INV-07 labels (`3b72fb5`) and #140 agent-board
  dynamic issue counts (`36f28bc`, fixing the red main CI at `6bad2ef`)**.
  Migrations **v1–v15** are contiguous. Independent runs at `2a75dcc`:
  full vitest **50 files / 462 tests** passed; full Playwright **82/82**;
  at `6bad2ef` full vitest **52 files / 473 tests** passed. **Wave-2 PRs
  #131 MD-06, #132 EXP-05, #133 SYS-07, #134 MD-05, #135 POS-11 and #136
  packaging (#79 installer, draft) are open and not covered by the full-wave
  audit**; all need rebase on main, migration-slot ordering, recapture and
  conductor re-approval. No open PRs from #114–#140 were left at this sync.
- **Owner-directed chemist UX acceptance update (19:00Z 22 Dec 2026):**
  mandatory criteria were added to **17 requirements** (#7, #13, #18, #19, #23,
  #24, #35, #43, #44, #45, #46, #48, #51, #60, #67, #72, #80; #72 is the
  cross-module contract). Follow-up tasks **50–53**, the PR109 polish
  (task-61) and the host scanner follow-up (task-60) are merged as **PRs
  #108–#113**. Done list unchanged: **#2 ON-02 and #35 PUR-02 are Done**;
  **#45, #43/#44 (real phone + real USB/NIC), #72/#67/#60 and
  #7/#18/#19/#23/#24, #80 remain In Progress** with exact gaps in the audits.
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
