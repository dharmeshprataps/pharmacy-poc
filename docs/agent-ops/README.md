# Agent operating system (pharmacy-poc)

How the pharmacy-poc build is run by DSH Agent Teams: four roles, a
round-by-round conductor loop, a single-account GitHub review/merge evidence
gate, per-screen screenshot approval, a durable board and blocker handling.
This is process tooling — no application code or app architecture lives here
(application architecture is owned separately by the lead).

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
| [board.json](board.json) | Durable work board: all 88 issues from `ISSUE_INDEX.md` + workflow state + `next` + blockers |
| [config.json](config.json) | Gate policy: repo, base branch, required checks, label names, manifest path |
| [labels.json](labels.json) | Machine-readable label taxonomy (`agent-labels.mjs ensure`) |
| [screens/](screens/README.md) | Manifest/approval/registry schemas, illustrative example (not evidence), durable registry |

## Current state (post-UX follow-up audit, 22 Dec 2026)

- **88 issues** from [ISSUE_INDEX.md](../../ISSUE_INDEX.md) with dependency IDs;
  `board.next = [71, 79]` (SYS-01, SYS-09; SYS-06 #76 is Done). Counts after
  the post-UX follow-up audit at main `f6ee2df`: **7 Done (INV-05 #14,
  SYS-06 #76, PUR-02 #35, PUR-04 #37, PUR-07 #40, RX-02 #30, RX-04 #32) ·
  55 In Progress · 26 Todo**. **#35 PUR-02 became Done** after the merged
  owner-UX follow-up batch (#108–#113); **#45 PUR-12, #43/#44, #72/#67/#60**
  and the other updated requirements remain In Progress with recorded gaps. See
  [audits/2026-12-22-post-ux-followup-audit.md](audits/2026-12-22-post-ux-followup-audit.md),
  [audits/2026-12-22-owner-ux-acceptance-update.md](audits/2026-12-22-owner-ux-acceptance-update.md)
  and [audits/2026-12-22-post-merge-refresh.md](audits/2026-12-22-post-merge-refresh.md).
- **GitHub Project sync active (BLOCK-001 resolved):** the user granted the
  `project` scope; the Project is readable/writable. `board.json.projectSync`
  is `active`/`updated: true`; the audits read all 88 items and wrote Project
  Statuses (#35 → Done, verified 7 / 55 / 26). Issue labels + `board.json`
  remain the durable mirror;
  **never claim a GitHub Project update without an actual verified write**.
  See [BLOCKERS.md](BLOCKERS.md).
- **All code and UI slices are merged** on main `f6ee2df`: agent-ops
  #90/#97/#99/#107, foundation #89, catalog/inventory #91, ops #92, finance #93,
  UI phase 1 #94, purchasing/OCR #95, sales/Rx #96, platform #98, demo #100,
  audit refresh #101, integration tests #102, UI phase 2a #103, UI phase 2b
  #104, UI phase 2c #106, UI phase 2d #105, and the owner-UX follow-ups #108
  (Android), #109 (shell/shortcut/overview + closing findings), #110 (POS
  keyboard/holds/recovery), #111 (purchase grid + OCR review), #112
  (catalogue/closing/topbar polish) and #113 (host `/scanner` USB import, LAN
  address display + OCR follow-ups, task-60). **No open PRs** at this record.
- **Owner-directed chemist UX acceptance update (19:00Z 22 Dec 2026):**
  mandatory criteria were added to **17 requirements** (#7, #13, #18, #19, #23,
  #24, #35, #43, #44, #45, #46, #48, #51, #60, #67, #72, #80; #72 is the
  cross-module contract). Follow-up tasks **50–53**, the PR109 polish
  (task-61) and the host scanner follow-up (task-60) are merged as **PRs
  #108–#113**: Android state UX + USB fallback,
  collapsible shell / shortcut guide / keyboard journeys / actionable
  overview, POS keyboard checkout + held bills + payment/receipt recovery,
  compact keyboard purchase grid + OCR review workspace, host USB import +
  LAN pairing address, and the catalogue/closing/topbar polish. **#35 PUR-02
  is Done**; **#45, #43/#44 (real phone + real USB/NIC), #72/#67/#60 and
  #7/#18/#19/#23/#24, #80 remain In Progress** with exact gaps in the audit. Hardware/benchmark
  gaps remain (real Windows/phone, physical printer/scanner, 25k P95,
  low-end 4 GB/HDD).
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
