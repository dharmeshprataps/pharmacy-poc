# Issue status and PR evidence labels

Machine-readable source: [labels.json](labels.json). Apply/sync with:

```bash
node scripts/agent-labels.mjs ensure   # create missing, update drifted color/description (idempotent)
node scripts/agent-labels.mjs check    # read-only; exit 1 on missing/drifted labels
node scripts/agent-labels.mjs list     # print the local taxonomy
```

`ensure` is part of bootstrap. The PR gate reads labels + head-bound comment
markers together; a label without a valid marker at the exact head is not
enough. Taxonomy counts: 4 task-state, 6 PR-evidence, 6 PR-type, 2 incident.

## Task state labels (issues; mirror of `board.json`)

The conductor is the **only** writer of `status:*` labels. They mirror the
issue's `status` in [board.json](board.json); the transition is done by
`scripts/agent-board.mjs` (`claim`, `review`, `block`, `unblock`, `complete`),
which also comments the issue.

**Open / backlog = no status label.** This avoids labelling all 88 issues on
day one; an issue without any `status:*` label is `open` in the board (whether
or not its prerequisites are satisfied — eligibility is computed by `next`).

| Label | Board status | Meaning | Set by | Cleared by |
| --- | --- | --- | --- | --- |
| `status:in-progress` | `in-progress` | Claimed by a coder/teammate; DSH task active | `agent-board.mjs claim` | `review`, `block`, `complete` (or a forced claim) |
| `status:in-review` | `in-review` | PR open; review/architecture/screens/gate evidence being collected | `agent-board.mjs review --pr N` | `block`, `complete`, changes that reset the round |
| `status:blocked` | `blocked` | Blocked; `blockedBy` lists `BLOCK-xxx` ids; see blocker record | `agent-board.mjs block` | `agent-board.mjs unblock` (restores prior state) |
| `status:done` | `done` | PR merged, issue closed, evidence recorded | `agent-board.mjs complete --pr N` | never (reopen only via a deliberate new issue/board edit) |

State flow: `open` → `in-progress` → `in-review` → `done`. `blocked` can be
entered from any non-done state (the previous state is remembered in
`blockedFrom` and restored on unblock). A new commit does **not** change the
issue status; it just invalidates PR approvals (the issue stays `in-review`).

## PR evidence labels (the merge gate index)

Each is paired with a `dsh:*` comment marker bound to the exact PR head SHA.
**A new commit invalidates all of these** — the auto-merge workflow removes
`review:approved`, `architecture:approved`, `screens:approved` and
`merge:approved` on `synchronize`/`reopened`; the gate ignores markers from any
other head regardless. Only the named role agent may apply them (single account,
role enforced by marker `role` + protocol). Under user-delegated merge
authority the reviewer is the one role authorised to add `merge:approved` via
`agent-gate.mjs approve-merge` after every pre-merge condition passes; the
marker keeps its technical gate role `conductor`.

| Label | Set by | Requires marker | Meaning / lifecycle |
| --- | --- | --- | --- |
| `review:approved` | Reviewer via `agent-review.mjs approve` | `dsh:review` (`decision: approved`, `role: reviewer`) | Latest reviewer decision at current head is approved. `request-changes` removes it and `merge:approved`. |
| `architecture:required` | Reviewer via `agent-review.mjs request-architecture` | `dsh:architecture-request` | Reviewer flagged a major change; architect (high) must sign off. Stays until signoff/changes decision. |
| `architecture:approved` | Architect via `agent-review.mjs architect-signoff` | `dsh:architecture-signoff` (`decision: approved`, `role: architect`) | Architect signed off at the current head; `architecture:required` is removed on swap. `architect-changes` keeps `architecture:required` and clears this + `merge:approved`. |
| `screens:required` | Coder adds it with the manifest (`gh pr edit`) | manifest at `docs/agent-ops/screens/pr-<N>/manifest.json` | UI PR: per-screen conductor approval is required. Kept until every screen is approved; also re-added on rejection. |
| `screens:approved` | Conductor via `agent-screens.mjs approve` (automatic only when all screens approved) | one `dsh:screens` approval per manifest screen at the current head | Every screen approved; `screens:required` is cleared. Rejection removes it. |
| `merge:approved` | Reviewer under user-delegated merge authority via `agent-gate.mjs approve-merge` (only after pre-merge checks pass; marker technical role `conductor`) | `dsh:merge-approval` (`decision: approved`, `role: conductor`) | Authorizes the auto-merge workflow to re-verify the full gate and merge at the exact head; removed if the gate declines or on a new commit. |

Notes:

- `merge:approved` is the **trigger** for the auto-merge workflow; it is never
  added by a coder or the architect, and never before the pre-merge gate
  passes. The reviewer adds it under user-delegated merge authority (the
  conductor only if the user/lead explicitly delegates merger duty).
- `screens:required` and `architecture:required` are **requirement** labels and
  remain across commits until resolved (they are not cleared by `synchronize`);
  the approvals that satisfy them are head-bound and do become stale.
- `architecture:*` labels are absent for non-major PRs; the gate skips
  architecture when no `architecture:required`/`architecture:approved` label
  and no reviewer request marker at head exist.
- `screens:*` labels are absent for non-UI PRs; the gate skips screenshots when
  no `screens:*` label and no manifest exist.
- Existing repo labels (`priority:p0..p2`, `stage:a..f`, `module:*`,
  `offline-first`, `safety-critical`, `android-ocr`, GitHub defaults) are
  untouched and orthogonal.

## PR type labels (optional, recommended)

`pr-policy` emits a warning (not a failure) if no `type:*` label is present.

| Label | Use for |
| --- | --- |
| `type:feature` | Product functionality |
| `type:bug` | Defect fix |
| `type:docs` | Documentation only |
| `type:process` | Agent operating system / workflow artifacts (e.g. this PR) |
| `type:test` | Test coverage or fixtures |
| `type:chore` | Maintenance / housekeeping |

## Incident / blocker labels

Applied to issues opened from `.github/ISSUE_TEMPLATE/incident-blocker.yml`
(see [BLOCKERS.md](BLOCKERS.md)):

| Label | Meaning |
| --- | --- |
| `incident:blocker` | Active blocker recorded in `board.json` `blockers` and `BLOCKERS.md` |
| `incident:security` | Security or data-exposure incident — stop, preserve evidence, report to the user |

## Label ownership summary

| Actor | May add/remove |
| --- | --- |
| Conductor | `status:*`, `screens:required` (via rejection), `screens:approved`; `incident:blocker` on incident issues (`merge:approved` only if explicitly delegated merger duty) |
| Coder | `type:*`, `screens:required` on its PR (never approval/merge labels) |
| Reviewer | `review:approved` (via CLI), `architecture:required` (via CLI request), `merge:approved` via `agent-gate.mjs approve-merge` under user-delegated merge authority after all pre-merge conditions pass, clears via CLI |
| Architect | `architecture:approved` / `architecture:required` (via CLI signoff/changes) |
| Any human maintainer | Anything — but the gate will still require matching head-bound evidence to auto-merge |

`agent-labels.mjs ensure` reconciles colors/descriptions with [labels.json](labels.json);
do not edit labels in the GitHub UI without updating `labels.json` and this
page.
