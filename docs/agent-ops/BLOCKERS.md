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

**None.** No `BLOCK-*` is currently open.

Next free id: **`BLOCK-002`** (`agent-board.mjs block` allocates it
automatically when `--blocker` is omitted).

## Resolved blockers

| Id | Scope | Status | Summary | Resolution |
| --- | --- | --- | --- | --- |
| `BLOCK-001` | project | **resolved 2026-12-22** | GitHub Project v2 was unreadable/unwritable (token lacked `read:project`/`project` scope) | User granted the `project` scope; `gh project view/list` works; post-merge audit read all 88 items and wrote Project Status via `gh project item-edit` (`INV-05` #14 → Done; counts after audit: 1 Done / 61 In Progress / 26 Todo) |

---

## BLOCK-001 — GitHub Project v2 inaccessible (RESOLVED)

- **Id:** `BLOCK-001`
- **Scope:** project-wide (`board.json.projectSync`), not a single issue.
- **Detected:** 2026-12-22, by the conductor (task-1).
- **Resolved:** 2026-12-22, after the user granted the `project` scope.
- **Target:** https://github.com/users/dharmeshprataps/projects/1 (private user
  Project, milestone-grouped delivery backlog linked from `README.md` /
  `ISSUE_INDEX.md`).

### Original evidence (before resolution)

```text
$ gh auth status
  - Token scopes: 'gist', 'read:org', 'repo', 'workflow'      # no read:project/project

$ gh project view 1 --owner dharmeshprataps
error: your authentication token is missing required scopes [read:project]
To request it, run:  gh auth refresh -s read:project

$ gh project list --owner dharmeshprataps
error: your authentication token is missing required scopes [read:project]
```

### Resolution evidence (2026-12-22, post-merge acceptance audit)

```text
$ gh auth status
  - Token scopes: 'gist', 'project', 'read:org', 'repo', 'workflow'

$ gh project view 1 --owner dharmeshprataps      # succeeds; project id PVT_kwHOArxWJc4Bwyud
$ gh project field-list 1 --owner dharmeshprataps  # Status: Todo / In Progress / Done
$ gh project item-list 1 --owner dharmeshprataps --limit 200 --format json
  88 items read (61 In Progress, 26 Todo, 1 Done after the audit)
$ gh project item-edit --id PVTI_lAHOArxWJc4BwyudzhT8sg4 \
    --project-id PVT_kwHOArxWJc4Bwyud \
    --field-id PVTSSF_lAHOArxWJc4BwyudzhutmJs \
    --single-select-option-id 98236657          # INV-05 (#14): In Progress → Done
```

The user action was `gh auth refresh -s read:project,project` (the granted token
now carries the `project` scope). No Project write is claimed without a verified
mutation; the audit verified the item status change by re-reading the Project.

### Outcome

- `board.json.projectSync`: `status: "active"`, `blocker: null`,
  `previousBlocker: "BLOCK-001"`, `updated: true`, `lastSyncedAt`,
  `lastAudit` (main commit, done/in-progress lists, report link); `mode` is now
  `github-project+labels+board.json`.
- `board.json.blockers[0]`: `status: "resolved"`, with `resolvedAt`, resolution
  and evidence; `BLOCK-001` is kept for history and never reused.
- The post-merge acceptance audit and exact status changes are recorded in
  [audits/2026-12-22-post-merge.md](audits/2026-12-22-post-merge.md).
- Issue labels + `board.json` remain the durable mirror; keep the Project Status
  in step at each audit. **Never claim the GitHub Project was updated without an
  actual verified write.**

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
   this page. A project-wide blocker is only resolved after the access grant /
   external condition is verified by an actual successful operation (as for
   BLOCK-001 above).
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
- **Current state (22 Dec 2026):** no open blockers; BLOCK-001 resolved; Project
  sync active. New blockers start at `BLOCK-002`.
