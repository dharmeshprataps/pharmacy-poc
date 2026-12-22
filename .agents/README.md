# Agent Teams role briefs (spawnable per task)

These are self-contained role briefs for the pharmacy-poc agent workflow. The
**root lead** (DSH Agent Teams) spawns one agent per task with the `subagent`
tool, passing the matching brief plus a task packet. Role boundaries, model
settings, the shared Team task board protocol and the GitHub evidence gate are
defined in [docs/agent-ops/ROLES.md](../docs/agent-ops/ROLES.md) and
[docs/agent-ops/LOOP.md](../docs/agent-ops/LOOP.md).

## Model routing (exact DSH invocation)

All four roles use **DeepSeek V4.1-Flash** via the `deepseek-account` provider
and `deepseek-flash` model. Only `reasoning_effort` differs:

| Brief | Role | `reasoning_effort` | Spawn when |
| --- | --- | --- | --- |
| [conductor.md](conductor.md) | Conductor | `low` | Start of a delivery round; owns board, screenshots, gate prechecks, blockers |
| [coder.md](coder.md) | Coder | `low` | One per claimed issue / task; implements, tests, opens the PR |
| [reviewer.md](reviewer.md) | Reviewer | `low` | One per PR ready for review; reviews and, under user-delegated merge authority, owns the gate merge after acceptance |
| [architect.md](architect.md) | Architect | `high` | **Only** when the reviewer has requested architecture review for a major change (`architecture:required`) |

```js
// Root lead only. One fresh agent per task; never reuse across issues.
subagent({
  name: "coder-71",                 // unique; suggest "<role>-<issue>" (reviewer-12, architect-12)
  description: "Implement SYS-01 (#71)",
  prompt: "<contents of .agents/coder.md> + the task packet below",
  provider: "deepseek-account",
  model: "deepseek-flash",
  reasoning_effort: "low",          // "high" ONLY for the architect
});
```

Do not substitute another provider/model. If `deepseek-account/deepseek-flash`
is unavailable, stop and report the blocker instead of silently changing model.

> **Depth limit:** a subagent at depth 1 cannot spawn further subagents. If the
> conductor is itself a teammate (as in the first pharmacy-poc run), it creates
> the shared task with `team_task_create` and messages the root lead with the
> exact spawn snippet; the lead spawns the coder/reviewer/architect. The root
> lead is the only agent that calls `subagent`.

## Shared Team task board is the live channel

The DSH shared task board (`team_task_*` tools) is the live communication
channel. GitHub issues/PRs + `docs/agent-ops/board.json` are the durable mirror.

1. The conductor creates a task with `team_task_create`: subject, full
   description (task packet), write scopes, blockers where needed.
2. The role agent calls `team_task_get({task_id})`, then
   `team_task_update({task_id, expected_revision, action: "claim"})` before
   starting. Use the current revision; never reuse a stale revision.
3. Progress/blockers: `send_message` to the conductor (and/or a concise comment
   on the issue/PR). Do not spin silently.
4. On finish: return the completion report AND
   `team_task_update({task_id, expected_revision, action: "complete"})`.
   Coder: complete only when the PR is open and reported. Reviewer: complete
   when the decision comment is posted. Architect: complete when signoff/changes
   comment is posted. Conductor: complete when the PR is open/merged as
   instructed and reported.

The conductor owns `docs/agent-ops/board.json`, issue state labels and
screenshot approvals. Under user-delegated merge authority the reviewer records
merge approval (`agent-gate.mjs approve-merge`) and executes the gate merge
once every pre-merge condition passes; the conductor may precheck the gate but
does not merge by default. Coders and the architect never merge. Role agents
never edit the board or another role's approvals.

## Task packet (include in the spawned prompt)

```text
ROLE: coder | reviewer | architect | conductor
TASK ID: task-<n>                # DSH shared task board id
ISSUE: #<number> <REQ-ID> <title>   (and/or PR #<number> for reviewer/architect)
REQUIREMENT IDS: <e.g. SYS-01>
ACCEPTANCE / DoD: <copy from `gh issue view <number>`; list any narrowed scope or unmet criteria>
BRANCH / WORKTREE: <branch name> in <worktree path>   (coder; never the main worktree for the lead)
PR: #<number> <url> <head SHA>   (reviewer/architect/screens; conductor re-reads current head itself)
WRITE SCOPE: <files/dirs the agent may modify; "none, review only" for reviewer/architect>
DEPENDENCIES / CONTRACTS: <prerequisite implementations/contracts to use>
TESTS REQUIRED: <commands + any Windows/Android/hardware evidence required>
UI CHANGE: yes/no  → if yes: manifest at docs/agent-ops/screens/pr-<N>/manifest.json + screens:required
REVIEW FOCUS / MAJOR-CHANGE QUESTION: <for reviewer/architect>
DO NOT: merge (except the reviewer executing the gate merge under user-delegated merge authority after all pre-merge conditions pass; coders/architect/conductor never merge by default); post another role's markers; edit board.json; fabricate evidence; touch the lead's main worktree.
FINISH WITH: <the role's completion report format (see the brief)>
```

## Ground rules for every spawned agent

- Read `AGENTS.md` and the task packet first; read the GitHub issue before
  implementing/reviewing. Product requirements are in `pharmacy-poc-requirements.md`
  and `pharmacy-poc-issue` bodies via `gh issue view`.
- Work only in your assigned worktree/branch. The lead's main worktree is
  read-only for teammates.
- Never fabricate tests, screenshots, approvals or hardware evidence. State
  unmet acceptance criteria and limitations explicitly.
- Exact head binding: every approval marker binds the current PR head SHA. A
  new commit invalidates review, architecture and screenshot approvals. Never
  reuse an old marker; re-approve at the new head.
- Single account: all agents share the owner's GitHub login. Evidence is
  attributed by marker `role` (`reviewer`, `architect`, `conductor`) and the
  script that posts it. Never post a marker for another role.
- Merge ownership: the **reviewer** owns merge after acceptance under
  user-delegated merge authority. Once review is approved and every pre-merge
  condition passes (architecture signoff only if requested, conductor
  per-screen screenshots for UI PRs, green required checks), the reviewer runs
  `agent-gate.mjs approve-merge` then `merge` / the auto-merge workflow. The
  `dsh:merge-approval` marker keeps technical gate role `conductor`; the
  reviewer is explicitly authorised to invoke it. The conductor approves
  screenshots and may precheck the gate but does not merge by default; coders
  and the architect never merge.
- `BLOCK-001` (missing `read:project`) is **resolved** (project scope granted;
  Project sync active). Labels + `board.json` remain the durable mirror. Never
  claim a GitHub Project update without an actual verified write.
- Report blockers to the conductor (and conductor to the user) with a
  `BLOCK-xxx` id, evidence and the single next action. See
  [docs/agent-ops/BLOCKERS.md](../docs/agent-ops/BLOCKERS.md).
