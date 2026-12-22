# Blockers and incidents

A blocker is anything that stops a round or an issue and needs a decision,
access grant, external dependency or investigation. The conductor owns the
`BLOCK-xxx` registry; every role reports blockers with concrete evidence.

Machine-readable record: `blockers` in [board.json](board.json) (source of truth
for the CLI); human summary below. Issue-level blocks are set with
`node scripts/agent-board.mjs block` / `unblock` and mirrored as
`status:blocked`. New user-action blockers/incidents should also be opened from
[.github/ISSUE_TEMPLATE/incident-blocker.yml](../../.github/ISSUE_TEMPLATE/incident-blocker.yml)
(label `incident:blocker`).

## Open blockers

| Id | Scope | Status | Summary | Owner / next action |
| --- | --- | --- | --- | --- |
| `BLOCK-001` | project | **open — accepted workaround** | GitHub Project v2 cannot be read or updated by the agent token (missing `read:project` scope) | User: grant `read:project` + `project` write when convenient; no issue work blocked |

Next free id: **`BLOCK-002`** (`agent-board.mjs block` allocates it
automatically when `--blocker` is omitted).

---

## BLOCK-001 — GitHub Project v2 inaccessible (missing `read:project` scope)

- **Id:** `BLOCK-001`
- **Scope:** project-wide (`board.json.projectSync`), not a single issue — it does
  **not** prevent issue work, code, review or merge.
- **Status:** open; accepted workaround in force.
- **Detected:** 2026-12-22, by the conductor (task-1).
- **Target:** https://github.com/users/dharmeshprataps/projects/1 (private user
  Project, milestone-grouped delivery backlog linked from `README.md` /
  `ISSUE_INDEX.md`).

### Evidence (actual, 2026-12-22)

```text
$ gh auth status
github.com
  ✓ Logged in to github.com account dharmeshprataps (keyring)
  - Active account: true
  - Git operations protocol: https
  - Token: gho_************************************
  - Token scopes: 'gist', 'read:org', 'repo', 'workflow'

$ gh project view 1 --owner dharmeshprataps
error: your authentication token is missing required scopes [read:project]
To request it, run:  gh auth refresh -s read:project

$ gh project list --owner dharmeshprataps
error: your authentication token is missing required scopes [read:project]
To request it, run:  gh auth refresh -s read:project
```

The token has `repo` and `workflow` (enough for issues, PRs, labels, comments,
checks, merges and Actions) but no `read:project` (and no `project` write)
scope. `gh project view/list` fail before any Project data is read. Retrying
does not help until the user changes the token.

### Impact

- The GitHub Project cannot be used as the live work board and cannot be kept in
  sync automatically; it can drift from the real state.
- Project views/custom fields/iterations are unavailable to the conductor.
- **Not affected:** issue reading, claims, PRs, review/architecture/screenshot
  evidence, CI, auto-merge, labels, board.json, issue comments.

### Workaround (canonical until resolved)

- **Issue `status:*` labels + comments** are the immediate durable mirror.
- **[board.json](board.json)** is the durable work board (`status`, `owner`,
  `blockedBy`, `pr`, `next`, `blockers`, `projectSync`); the DSH shared Team
  task board is the live channel.
- `board.json.projectSync`: `{ "status": "blocked", "blocker": "BLOCK-001",
  "mode": "labels+board.json", "updated": false }`.
- **Never claim the GitHub Project was updated.** No agent may report Project
  changes, add Project items, or mark it synced. Reports must state BLOCK-001
  as context when describing the board.

### Resolution (user action)

1. User runs `gh auth refresh -s read:project,project` (the token needs
   `read:project` to read and `project` to write; `gh` re-authenticates via the
   browser — approve the requested scopes).
2. Verify: `gh project view 1 --owner dharmeshprataps` and
   `gh project list --owner dharmeshprataps` succeed.
3. Conductor implements/executes the Project sync (not in the current tooling —
   `agent-board.mjs` has no Project calls), reconciles the Project with
   `board.json` + issue labels, then records the result here and sets
   `projectSync.updated` only after an actual successful write.
4. Close BLOCK-001 in `board.json` `blockers` and this table when verified.

- **Owner:** user (access grant); conductor (follow-up sync).
- **Next action:** grant the scope when convenient. No issue work is blocked by
  BLOCK-001; do not wait on it to start `#71`, `#76`, `#79`.

---

## Blocker protocol

1. **Detect & contain:** stop the affected work; do not spin or bypass. Preserve
   evidence (command + actual output, logs, links, PR/commit SHAs).
2. **Record once:** `node scripts/agent-board.mjs block --issue <N> --note "<what is blocked and why>"`
   (auto id) or `--blocker BLOCK-002 --title "<short>"`. This sets
   `status:blocked`, `blockedBy`, adds/updates the `blockers` record in
   `board.json`, and comments the issue. Add the row + details here.
3. **User-action/incident:** open an issue from
   `.github/ISSUE_TEMPLATE/incident-blocker.yml` (label `incident:blocker`; add
   `incident:security` for security/data exposure) capturing impact, evidence,
   workaround, next action + owner.
4. **Report to the user** (conductor round report): blocker id, concrete
   condition, evidence, impact, workaround, single next action + owner. Never
   report "blocked" without a next action.
5. **Resolve:** `node scripts/agent-board.mjs unblock --issue <N> --blocker BLOCK-xxx --note "<resolution>"`
   restores the previous state (or `open`); update the blocker record status and
   this page. For a project blocker like BLOCK-001, resolution requires the
   access grant + sync verification first.
6. **Incidents:** a gate bypass attempt, leaked secret/real patient data,
   corrupted stock/financial state or evidence fabrication is an incident:
   stop, do not merge, preserve evidence, mark `incident:security` + a
   `BLOCK-xxx`, notify the user immediately. Do not continue the round as if it
   did not happen.

## Record conventions

- Ids are `BLOCK-001`, `BLOCK-002`, … (regex `^BLOCK-\d{3}$`); never reuse.
- `board.json` blocker record: `id`, `title`, `status` (`open`/`resolved`),
  `scope` (`project`/`issue`), `area`, `detectedAt`, `detectedBy`,
  `description`, `evidence[]`, `impact`, `workaround`, `resolution`, `owner`,
  `nextAction`, `affects[]` (issue numbers), `affectedPrs[]`, `resolvedAt`.
- `blockedBy` on an issue references blocker ids; `validateBoard` rejects unknown
  ids and a `blocked` issue with an empty `blockedBy`.
- Unblocking an issue removes it from `affects`; an issue-scoped blocker with no
  remaining `affects` becomes `resolved`, while a `project`-scoped blocker (like
  BLOCK-001) stays open until explicitly resolved.
