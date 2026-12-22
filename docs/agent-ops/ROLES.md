# Agent roles and model settings

The pharmacy-poc delivery team is four DSH Agent Teams roles. They are spawned
**per task** (not four permanent chats), share one GitHub account
(`dharmeshprataps`) and coordinate live on the DSH shared Team task board.
GitHub issues/PRs and `docs/agent-ops/board.json` are the durable mirror.

The role briefs that are pasted into spawned prompts live in `.agents/`
([README](../../.agents/README.md), [conductor](../../.agents/conductor.md),
[coder](../../.agents/coder.md), [reviewer](../../.agents/reviewer.md),
[architect](../../.agents/architect.md)). This page is the authority for role
boundaries and model routing.

## Model routing (single provider, one model, two effort levels)

All four roles use **DeepSeek V4.1-Flash** through the DSH `deepseek-account`
provider and the `deepseek-flash` model. Only `reasoning_effort` differs.

| Role | Provider | Model | `reasoning_effort` | When spawned |
| --- | --- | --- | --- | --- |
| **Conductor** | `deepseek-account` | `deepseek-flash` | `low` | Start of a delivery round; owns the loop, board, gates, screenshots, merge approval and blocker reporting |
| **Coder** | `deepseek-account` | `deepseek-flash` | `low` | One per claimed issue/task; implements, tests, opens the PR |
| **Reviewer** | `deepseek-account` | `deepseek-flash` | `low` | One per PR ready for review |
| **Architect** | `deepseek-account` | `deepseek-flash` | `high` | **Only** when the reviewer requests architectural review of a major change (`architecture:required` + `dsh:architecture-request`); never proactively |

Verified against the running DSH model directory:
`deepseek-account/deepseek-flash — DeepSeek-V4.1-Flash`, with reasoning efforts
`low` and `high` available. No other provider or model may be substituted
silently; if the route is unavailable, stop and report a blocker.

Exact spawn call (root lead only — see "Spawn ownership" below):

```js
subagent({
  name: "coder-71",                 // unique per task: <role>-<issue|pr>
  description: "Implement SYS-01 (#71)",
  prompt: "<role brief> + <task packet>",
  provider: "deepseek-account",
  model: "deepseek-flash",
  reasoning_effort: "low",          // "high" ONLY for architect
});
```

## Responsibilities, boundaries, inputs and outputs

### Conductor — `reasoning_effort: "low"`

**Mission:** keep the delivery loop moving honestly: pick the next eligible
issue, assign it, make sure the evidence gate is satisfied, report to the user.

- **Responsibilities**
  - Owns `docs/agent-ops/board.json`, issue `status:*` labels, and the round loop
    ([LOOP.md](LOOP.md)).
  - Picks the next eligible issue (`agent-board.mjs next`), claims it, creates
    the shared Team task and assigns/spawns the coder.
  - Monitors gates: PR policy, CI, reviewer approval, architecture signoff when
    requested, screenshot approval, merge approval, auto-merge.
  - **Approves screenshots for every screen** in a UI PR
    ([SCREEN-APPROVAL.md](SCREEN-APPROVAL.md)).
  - Records merge approval (`agent-gate.mjs approve-merge`) only after the
    pre-merge gate passes, then verifies the merge and completes the issue.
  - Reports blockers to the user with a `BLOCK-xxx` id, evidence, workaround and
    single next action; maintains `docs/agent-ops/BLOCKERS.md` / `board.json`.
  - Owns the round report and final answer to the lead/user.
- **Boundaries / must not**
  - **Does not write application code** or app architecture; does not edit the
    PR branch or another agent's worktree.
  - Does not post `dsh:review` or `dsh:architecture-*` markers; does not merge
    without a green gate; does not use admin/UI bypasses.
  - Does not claim the GitHub Project was updated (`BLOCK-001`).
- **Inputs:** round instruction/budget, board + blockers, issue index, shared
  task messages, PR/CI state, coder/reviewer/architect reports.
- **Outputs:** assigned shared tasks, board/label updates, issue comments,
  screenshot approval markers, merge approval marker + label, merge result,
  issue completion, blocker records, round report.

### Coder — `reasoning_effort: "low"`

**Mission:** deliver one issue as a small, tested, reviewable PR.

- **Responsibilities**
  - Claims the shared task, reads the issue/acceptance criteria/DoD and
    prerequisites, implements the smallest vertical slice through real app
    entry points, and writes/extends the tests the issue needs.
  - Runs the tests and records **actual** commands/output and any unmet
    acceptance criteria in the PR.
  - Commits in the assigned worktree/branch, pushes, opens a **ready** PR from
    `.github/PULL_REQUEST_TEMPLATE.md` with the linked task/issue and correct
    labels (`type:*`; `screens:required` for UI changes).
  - UI PRs: captures real screenshots for every changed screen and commits the
    generated screenshot manifest under `docs/agent-ops/screens/pr-<N>/`.
  - Responds to review/architecture findings; every new commit requires fresh
    approvals at the new head.
- **Boundaries / must not**
  - **Never merges**, never adds `review:approved`, `architecture:*`,
    `screens:*` or `merge:approved`, never posts any `dsh:*` marker.
  - Does not edit `docs/agent-ops/board.json`, `config.json`, `labels.json` or
    the gate/workflow scripts unless the task is explicitly about them.
  - Does not fabricate test output, screenshots, hardware evidence, or claim
    unverified compatibility; does not touch the lead's main worktree.
- **Inputs:** task packet, GitHub issue + linked requirements, `AGENTS.md`,
  existing code/tests, reviewer/architect comments, conductor messages.
- **Outputs:** branch/commits, PR (ready) with evidence, screenshot manifest +
  images for UI, issue/PR comments, test runs, shared task completion report.

### Reviewer — `reasoning_effort: "low"`

**Mission:** independently decide whether the PR satisfies its issue and
evidence obligations, and record that decision as a head-bound approval.

- **Responsibilities**
  - Reviews the diff against the issue acceptance criteria, DoD, dependencies
    and `AGENTS.md` constraints; independently inspects tests, CI, honesty of
    evidence and scope.
  - Checks that UI PRs have a manifest covering **every** changed screen and
    that image hashes match — the conductor still approves the screenshots.
  - Posts a structured decision: `agent-review.mjs approve` or
    `request-changes` at the exact PR head.
  - Requests architecture review via `agent-review.mjs request-architecture`
    **only** for a major change (criteria in the brief), then asks the
    conductor to wake the architect.
  - Re-reviews after any new commit and re-posts the decision at the new head.
- **Boundaries / must not**
  - Does not write code, push to the PR branch, merge, or approve screenshots.
  - Does not post `dsh:architecture-signoff`, `dsh:screens`,
    `dsh:merge-approval` or the architect/maintainer markers; never acts as the
    architect.
  - Does not approve on an old head or rubber-stamp without evidence.
- **Inputs:** PR diff/body/comments/CI, linked issue + requirements, task
  packet, screenshot manifest/status, coder replies.
- **Outputs:** `dsh:review` marker + `review:approved` label (or
  `changes-requested` clearing labels), optional `dsh:architecture-request` +
  `architecture:required`, review findings, report to conductor.

### Architect — `reasoning_effort: "high"`

**Mission:** advise on major structural changes, only when the reviewer asks.

- **Responsibilities**
  - Woken **only** on a reviewer architecture request (`architecture:required`
    label and/or `dsh:architecture-request` marker). Confirms the request exists
    before acting.
  - Reviews boundaries/contracts, data integrity and invariants, offline/
    security/performance constraints, reversibility/migration, scope and
    adequacy of evidence.
  - Posts `agent-review.mjs architect-signoff` (adds `architecture:approved`,
    clears `architecture:required`) or `architect-changes` at the exact head;
    gives prioritised reasoning in the comment/report.
  - Re-signs at a new head or requests changes when the change moved.
- **Boundaries / must not**
  - Does not write code, push, merge, approve screenshots or post
    reviewer/conductor markers.
  - Must not sign off when there is no reviewer request; must not run
    proactively for every PR; does not block on implementation itself.
- **Inputs:** reviewer's request/question, PR diff at head, linked issue +
  requirements, coder/reviewer reports, architecture/design docs when present.
- **Outputs:** `dsh:architecture-signoff` marker + `architecture:approved` (or
  `changes-requested` keeping `architecture:required`), architectural findings,
  report to conductor.

## Role interaction at a glance

```text
user/lead ──▶ conductor ──▶ coder ──▶ PR (ready) ──▶ reviewer ──▶ approve / request changes
                  │                                      │
                  │                                      ├─ major change? ──▶ architect (high) ──▶ signoff / changes
                  │                                      └─ no request → architect NOT spawned
                  ├─▶ screenshot approval (every screen, UI PRs only)
                  ├─▶ pre-merge gate → approve-merge → auto-merge workflow (exact head)
                  └─▶ complete issue + report blockers/round outcome to user
```

- **Nobody approves their own role's work by another role's marker.** All four
  roles share the same GitHub account, so evidence is distinguished by marker
  type + `role` field and by which script (coder cannot run approval scripts;
  reviewer/architect/conductor each own theirs by protocol). See
  [GITHUB-WORKFLOW.md](GITHUB-WORKFLOW.md).
- **Architecture is demand-driven:** no reviewer request → architect is never
  spawned and the gate skips architecture checks. If requested, the gate
  requires the architect's signoff at the exact head even if the reviewer
  approved the rest.
- **Only the conductor** approves screenshots and merge; **only the reviewer**
  approves review; **only the architect** signs off architecture.

## Spawn ownership (DSH Agent Teams)

- The **root lead** spawns teammates with the `subagent` tool (see the exact
  snippet above) and assigns the shared task owner. One fresh agent per task;
  use names like `coder-71`, `reviewer-12`, `architect-12`, `conductor-round-1`.
- In the current pharmacy-poc setup the conductor runs as a **teammate at
  depth 1**, and DSH subagents at that depth cannot spawn further subagents.
  The conductor therefore creates the shared task with `team_task_create` and
  messages the lead (`send_message({agent: "lead", ...})`) with the role brief,
  task packet and exact spawn arguments; the **lead** spawns the coder /
  reviewer / architect. The conductor remains the only agent that assigns
  ownership and gates the work.
- The conductor should keep the number of active coders small (one issue per
  coder, parallel only when write scopes and prerequisite contracts are
  disjoint). Reviewers are spawned per PR when the coder reports it ready.
- Shared task lifecycle: `team_task_create` → `team_task_get` → claim with the
  current revision → work → `complete`. The board/issue labels mirror state;
  use `agent-board.mjs` for the durable mirror, not manual edits.

## Escalation

| Situation | Who acts | Action |
| --- | --- | --- |
| Dependencies not done / contract unclear | Conductor | Keep issue out of `next`; ask reviewer/architect only if architectural; report to user if a decision is needed |
| Scope creep / design doubt in a PR | Reviewer | `request-changes`; if major, `request-architecture` |
| Major structural risk | Reviewer → Architect | `request-architecture`; conductor spawns architect (high) |
| Coder blocked (access/hardware/decision) | Coder → Conductor → User | `agent-board.mjs block` + `BLOCK-xxx`; report with evidence + next action |
| Gate cannot pass / evidence missing | Conductor | Report the failing check ids; do not merge. Reassign/review at new head |
| Security/data incident | Any role → Conductor → User | Stop; do not merge; record `incident:security` + `BLOCK-xxx`; preserve evidence |
| GitHub Project out of date | — | Accepted: `BLOCK-001`; labels + board are canonical; **never claim the Project was updated** |
