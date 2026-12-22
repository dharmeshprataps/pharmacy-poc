# GitHub review / approval / merge workflow (single account)

The repository is private and owned by **one GitHub account**
(`dharmeshprataps`). The conductor, coders, reviewers and the architect all
comment and push through that same account. On this plan we have **no branch
protection** and GitHub does not allow formal self-approval of a PR. A
traditional "required approving review + protected branch" gate is therefore
not available.

Instead, merge eligibility is proven by **head-bound evidence**:

- a **reviewer approval comment marker** (`dsh:review`) + `review:approved` label,
- an **architect signoff marker** (`dsh:architecture-signoff`) + labels, **only
  when the reviewer requested architecture review** for a major change,
- a **screenshot manifest + per-screen conductor approval markers** (`dsh:screens`)
  + labels for every UI PR,
- **CI green** for the exact head (`verify`, `pr-policy`),
- the **merge approval marker** (`dsh:merge-approval`, technical gate role
  `conductor`, recorded by the reviewer under user-delegated merge authority) +
  `merge:approved` label, added only after the pre-merge gate passes,
- an **auto-merge workflow** that re-verifies everything at the exact head SHA
  and merges with `--match-head-commit`.

### Honest scope of the guarantee

This is a **procedural + automated gate**, not a server-enforced branch
protection. The repository owner technically has the access to push to `main`,
force-merge in the UI, edit labels/comments, or change the workflow. The gate
works because the agents follow it and because the auto-merge workflow is the
canonical merge path; it cannot prevent the owner from deliberately bypassing
it. Consequences:

- **Merge is reviewer-owned under user delegation.** Once a PR is accepted and
  every pre-merge condition passes, the **reviewer** records the gate merge
  approval (`agent-gate.mjs approve-merge`) and executes the merge
  (`agent-gate.mjs merge` or the auto-merge workflow). Coders and the architect
  never merge. The **conductor** approves screenshots and may precheck the gate
  (`evaluate --pre-merge`) but does not merge by default. Nobody may use
  `--admin` or bypass a failing gate. The reviewer's authority comes from the
  user's explicit delegation, recorded in the shared task/merge comment; the
  `dsh:merge-approval` marker and `merge:approved` label keep their technical
  gate role `conductor` (see "Merge ownership" below).
- The auto-merge workflow runs the **trusted gate code and config from `main`**
  (`pull_request_target` + `actions/checkout ref: main`), never code from the
  PR branch, and checks out no PR head code.
- If branch protection / a second reviewer is ever added, revisit this design:
  formal self-approval is impossible for a single account, and the free private
  plan does not provide branch protection. Setting GitHub's "Allow GitHub
  Actions to create and approve pull requests" is **not** required: we do not
  create PRs or submit formal reviews; the workflow only reads evidence,
  comments, labels and merges with the built-in token.
- Approval markers are HTML comments in PR comments (or review bodies). They are
  easy to audit and survive edits; they can be forged by anyone with write
  access — which is exactly the set of people allowed to approve.

## Authorization and the single-account exception

- **Authorized actors** = the repository owner + collaborators with push
  permission (read at gate time via the GitHub API), plus commenters whose
  GitHub-verified `authorAssociation` is `OWNER`, `MEMBER` or `COLLABORATOR`
  (and, if the collaborator API is unavailable, the same-repo PR author). A
  marker from any other account is ignored.
- **Same-account approvals are allowed** (`allowSameAccountApproval: true` in
  `config.json`) because there is only one account. The roles are separated by
  **marker type + `role` field + the script/protocol that posts them**, not by
  distinct GitHub logins:
  - `dsh:review` must have `"role": "reviewer"`,
  - `dsh:architecture-request` must have `"role": "reviewer"`,
  - `dsh:architecture-signoff` must have `"role": "architect"`,
  - `dsh:screens` and `dsh:merge-approval` must have `"role": "conductor"`.
  Role attribution is therefore a process/audit property: coders must not run
  approval commands, and a reviewer must not post a signoff on the architect's
  behalf. The one deliberate exception is the gate merge: under user-delegated
  merge authority the reviewer invokes `agent-gate.mjs approve-merge` / `merge`,
  which still emits `"role": "conductor"` because that is the technical gate
  role expected by the marker contract; the merge-approval comment and shared
  task record that it was the reviewer acting as delegated merger. The audit
  trail (who ran what, which role agent task) is in the shared Team tasks + PR
  comments.
- **Fork PRs are rejected** (`isCrossRepository`), and the PR author must be an
  authorized actor. The gate only handles same-repo branch PRs to `main`.
- **Exact head binding:** every marker carries `"pr"`, `"head"` (40-char SHA) and
  `"at"` (ISO timestamp). The gate evaluates against the PR's **current**
  `headRefOid`; markers for any other head are ignored (reported as stale). A
  new commit invalidates **all** approvals — review, architecture, screenshots
  and merge approval. There are no "approve latest" shortcuts.
- **Latest decision wins** at a given head for a given kind (and per screen id
  for screenshots). A later `changes-requested`/rejection overrides an earlier
  approval at the same head. Ordering uses the marker `at` timestamp, then
  comment order.
- Markers must have `"v": 1`; malformed/unsupported-version markers are ignored
  (so they never count as approval). The marker parser neutralises HTML comment
  delimiters in free text, and the CLI escapes human-authored summaries so a
  summary cannot forge another marker.

## Marker catalog

All markers are a single HTML comment containing compact JSON (machine-generated
by the scripts; do not hand-write them):

```html
<!-- dsh:<kind> {"v":1,"pr":12,"head":"<40-hex>","at":"<ISO-8601>", ...} -->
```

| Kind | Posted by | Required role | Key payload | Effect |
| --- | --- | --- | --- | --- |
| `dsh:review` | `agent-review.mjs approve` / `request-changes` | `reviewer` | `decision: approved \| changes-requested`, `summary` | Approval adds `review:approved`; changes clears `review:approved` + `merge:approved` |
| `dsh:architecture-request` | `agent-review.mjs request-architecture` | `reviewer` | `decision: "requested"`, `reason` | Adds `architecture:required`; clears `architecture:approved` + `merge:approved`; wakes the architect |
| `dsh:architecture-signoff` | `agent-review.mjs architect-signoff` / `architect-changes` | `architect` | `decision: approved \| changes-requested`, `summary`, optional `scope` | Approval swaps to `architecture:approved`; changes keeps `architecture:required`, clears `architecture:approved` + `merge:approved` |
| `dsh:screens` | `agent-screens.mjs approve` / `reject` | `conductor` | `screens: [{id, sha256, route, viewport, decision: approved \| rejected, at, note?}]`, optional `note` | Per-screen decisions bound to the current head + manifest hashes; labels swap to `screens:approved` only when every screen is approved |
| `dsh:merge-approval` | `agent-gate.mjs approve-merge` (reviewer under user-delegated merge authority; marker keeps technical gate role `conductor`) | `conductor` | `decision: "approved"`, optional `note` | Adds `merge:approved`; only recorded after `evaluate --pre-merge` passes |

Example (reviewer approval):

```html
<!-- dsh:review {"v":1,"pr":12,"head":"3f6c…40-hex…9a","decision":"approved","role":"reviewer","at":"2026-12-22T10:00:00.000Z","summary":"Reviewed ..."} -->
```

Example (conductor screenshot approval; one entry per screen):

```json
{"v":1,"pr":12,"head":"<sha>","role":"conductor","at":"<iso>","screens":[{"id":"counter-billing","sha256":"<64-hex>","route":"/billing","viewport":"1366x768","decision":"approved","at":"<iso>"}]}
```

Schemas: [screens/schema/manifest.schema.json](screens/schema/manifest.schema.json),
[screens/schema/approval.schema.json](screens/schema/approval.schema.json),
[screens/schema/registry.schema.json](screens/schema/registry.schema.json).
Illustrative (non-evidence) examples live in
[screens/example/](screens/example/README.md).

## Labels

Labels are the index; the comment marker is the evidence. Both are required.
Taxonomy and lifecycle: [LABELS.md](LABELS.md), machine-readable source
[labels.json](labels.json), applied with `node scripts/agent-labels.mjs ensure`.
Task-state labels: `status:in-progress`, `status:in-review`, `status:blocked`,
`status:done` (no status label = open). PR evidence labels: `review:approved`,
`architecture:required`, `architecture:approved`, `screens:required`,
`screens:approved`, `merge:approved`.

**Stale-label handling:** on `synchronize` / `reopened`, the auto-merge workflow
removes `review:approved`, `architecture:approved`, `screens:approved` and
`merge:approved` and comments that fresh approvals are required at the new head
(never merges in that run). `architecture:required` / `screens:required` stay
until the corresponding signoff/approval. Without the workflow active (before
bootstrap), stale labels remain but the gate still rejects them because the
marker SHA does not match; the next `approve`/`approve-merge` at the new head
restores the right labels.

## PR policy and CI

### `pr-policy` (required check)

`.github/workflows/pr-policy.yml` runs `agent-gate.mjs policy` on PR
`opened/edited/synchronize/reopened/ready_for_review` (read-only token). It
checks, against `.github/PULL_REQUEST_TEMPLATE.md`:

- PR body has the required sections: **Summary**, **Linked issue**, **Tests**,
  **Risks**;
- the body references a DSH task (`task-N`) or an issue (`Closes/Fixes/Refs/… #N`);
- descriptive title, base `main`, dedicated head branch, ≥1 changed file.

It emits a warning (not failure) when no `type:*` label is present. Coder PRs
must use the template; the policy check is `pr-policy` in the required-check
list.

### `verify` (required check)

`.github/workflows/ci.yml` runs on PRs to `main` and pushes to `main`:

1. **Always:** `node --test scripts/agent-*.test.mjs` (agent-ops self-tests).
2. **Once a root `package.json` exists:** detects the package manager, installs
   dependencies (pnpm/yarn/npm lockfile-aware) and runs whichever of
   `typecheck`, `lint`, `test`, `build` scripts are defined. With no
   `package.json` yet the app steps are skipped — the CI skeleton activates
   automatically when the app package lands.

The workflow runs **Node 24** (the app baseline requires Node ≥24 for
`node:sqlite`) and sets `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1` for the install so
`npm ci` does not download Playwright browsers in CI. The `build` step is kept
even before the UI sources land: the app's build is expected to skip gracefully
when its inputs (e.g. `src/client/index.html`) are absent, and it still runs
when they exist.

Both workflows publish checks named exactly `verify` and `pr-policy`; the gate
requires both to be `COMPLETED`/`SUCCESS` on the PR's current head **from their
pinned workflow** (`config.requiredCheckWorkflows`: `verify` → `CI`,
`pr-policy` → `PR policy`). A same-name check from any other workflow/app is
treated as spoofed/ambiguous and blocks the gate even if the real check is
green; a check without workflow metadata does not count. Duplicate runs from
the expected workflow are resolved by the most recent `completedAt`/`startedAt`
(older cancelled runs are common); if no unique latest run can be determined
the gate fails closed. Extra checks are ignored (they may still fail without
blocking the agent gate — the app CI can extend `requiredChecks` **and**
`requiredCheckWorkflows` in `config.json` if needed).

## Gate checks

`node scripts/agent-gate.mjs evaluate --pr <N>` (full) or `--pre-merge` (all
except the gate merge approval). All checks must pass at the **same** head;
`evaluate` exits non-zero otherwise. The reviewer may run `--pre-merge` before
recording merge approval; the conductor may also precheck it.

| Check id | What must be true |
| --- | --- |
| `pr-open` | PR is OPEN and not a draft |
| `base-branch` | base is `main` |
| `head-sha` | head is a 40-char lowercase SHA; all evidence is bound to it |
| `authorized-author` | author is owner/collaborator; not a fork PR |
| `mergeable` | GitHub reports `MERGEABLE` and not `DIRTY` (conflicts / unknown are blocking; retry) |
| `review-marker` | latest `dsh:review` at head is `approved`, `role=reviewer`, authorized, v1, valid timestamp |
| `review-label` | `review:approved` present |
| `architecture` | skipped unless reviewer requested (`architecture:required` / `architecture:approved` / reviewer request marker at head) |
| `architecture-labels` | when required: `architecture:approved` present, `architecture:required` cleared |
| `architecture-signoff` | when required: latest `dsh:architecture-signoff` at head is `approved`, `role=architect`, authorized, v1, valid timestamp |
| `screens` | skipped unless `screens:*` label or a manifest exists |
| `screens-manifest` | manifest exists at `docs/agent-ops/screens/pr-<N>/manifest.json`, validates (schema, `pr`, all image files exist at head and SHA-256 matches, `head` capture SHA), ≥1 screen |
| `screens-capture-head` | `manifest.head` is a real commit and an ancestor of (or equal to) the current PR head; every file changed between capture head and current head is under `docs/agent-ops/screens/pr-<N>/` — no UI-relevant file changed after capture. Compare API errors, non-ancestor/unknown capture commits, truncated file lists and missing compare data fail closed |
| `screens-labels` | when screens required: `screens:approved` present, `screens:required` cleared |
| `screens-approval` | every manifest screen has a latest `dsh:screens` decision at head that is `approved`, `role=conductor`, authorized, and whose `sha256` + `route` + `viewport` match the manifest entry (+ per-screen timestamp) |
| `ci-green` | required checks `verify` (workflow `CI`) + `pr-policy` (workflow `PR policy`) are `COMPLETED`/`SUCCESS` at head; same-name checks from other workflows and ambiguous duplicates fail closed |
| `merge-label` | `merge:approved` present (merge stage only) |
| `merge-approval` | latest `dsh:merge-approval` at head is `approved`, `role=conductor`, authorized, v1, valid timestamp (merge stage only) |

`approve-merge` runs the **pre-merge** checks; the auto-merge workflow (or
`merge`) runs the **full** gate including the merge-approval marker + label.

## Merge ownership (reviewer-owned under user delegation)

The user has delegated merge responsibility to the **reviewer**:

- After the reviewer has approved the PR at the current head and **every**
  pre-merge condition passes — reviewer approval, architecture signoff only if
  requested, conductor per-screen screenshot approval for UI PRs, and green
  required checks — the reviewer records the gate merge approval with
  `node scripts/agent-gate.mjs approve-merge --pr <N> --note "..."` and then
  executes the gate merge with `node scripts/agent-gate.mjs merge --pr <N>` (or
  lets the `merge:approved`-triggered auto-merge workflow do it). The reviewer
  must re-read the current head first and must never bypass a failing check.
- The reviewer's approval of the review and the merge are separate decisions:
  `dsh:review` is the review approval; `dsh:merge-approval` is the gate merge
  approval recorded only after all other evidence is green. The technical gate
  role for `dsh:merge-approval` remains `"conductor"` (single-account marker
  contract); the reviewer is explicitly authorised to invoke `approve-merge` /
  `merge` under this delegation. The merge-approval comment states the
  delegation.
- The **conductor** still approves screenshots for every screen and may precheck
  the gate (`agent-gate.mjs evaluate --pr <N> --pre-merge`), but does **not**
  merge by default. After the reviewer merges, the conductor completes the
  issue, registers UI screenshot evidence and records the board/round outcome.
- **Coders and the architect never merge** and never record
  `dsh:merge-approval` or `merge:approved`. Only the reviewer (or the conductor
  when the user/lead explicitly asks it to act as merger) executes a gate merge;
  always via `agent-gate.mjs` and never with `--admin` or a UI merge.

## Single-account approval flow

```text
coder opens ready PR at head H
  │
  ├─ CI: verify + pr-policy SUCCESS at H
  ├─ reviewer (low) reviews H ──▶ agent-review.mjs approve → dsh:review approved + review:approved
  │        └─ major change? request-architecture → dsh:architecture-request + architecture:required
  │                 └─ architect (high) reviews H → architect-signoff → dsh:architecture-signoff approved
  │                    + architecture:approved (or architect-changes → keep required)
  ├─ UI PR: coder commits manifest at docs/agent-ops/screens/pr-N/ + screens:required
  │        └─ conductor approves EVERY screen → dsh:screens per-screen approved + screens:approved
  ├─ reviewer (or conductor precheck): agent-gate.mjs evaluate --pre-merge → all pass
  │        └─ reviewer: agent-gate.mjs approve-merge → dsh:merge-approval (technical role conductor) + merge:approved
  └─ auto-merge workflow (trigger: merge:approved label) → re-verify ALL at H → gh pr merge --squash --match-head-commit H
           (manual/fallback: reviewer runs agent-gate.mjs merge --pr N)
```

Why this stays possible with one account even though GitHub forbids formal
self-approval: no formal GitHub review/approval is used at all. The reviewer's
decision is a comment marker; the reviewer's gate merge approval is another
comment marker + label (technical role `conductor`); the CI workflow re-checks
the markers and merges using
`GITHUB_TOKEN` with `--match-head-commit`. The PR is never blocked by a
"Review required" branch-protection rule because no such rule exists on the free
private plan. The trade-off is that this gate is procedural, not server-enforced
(see "Honest scope" above).

## Auto-merge workflow (`auto-merge.yml`)

- Trigger: `pull_request_target` types `labeled`, `synchronize`, `reopened`,
  `ready_for_review` (base `main`), plus manual `workflow_dispatch` with a PR
  number. Job condition: only on the `merge:approved` label for `labeled`
  events.
- Permissions: `contents: write`, `pull-requests: write`, `issues: write`,
  `actions: read`, `checks: read`, `statuses: read`; uses only the built-in
  token (`GH_TOKEN: ${{ github.token }}`) — no repository secrets.
  `actions: read` is required in addition to `checks: read` because reading
  `statusCheckRollup`'s workflow metadata (`checkSuite.workflowRun`) on a
  private repo needs Actions read; without it the workflow fails on every PR
  with `GraphQL: Resource not accessible by integration`.
- Checks out `main` (`ref: main`) for the trusted gate script/config; never
  checks out PR head code. Runs `node scripts/agent-gate.mjs auto-merge --pr N --event <action>`.
- Behavior:
  - **`synchronize` / `reopened`:** removes head-bound approval labels, comments
    that re-approval is required at the new head, and **never merges** in that
    run.
  - **eligible:** merges with `gh pr merge --squash --match-head-commit <head>`
    (the merge API atomically rejects a moved head), comments the merged
    head/commit + verified checks, optionally deletes the merged branch, and
    writes a job summary.
  - **not eligible with `merge:approved` present:** removes `merge:approved`,
    comments the exact failing checks, posts a job summary; does not merge.
  - **evaluation error (API permission/outage):** if `merge:approved` is
    present, removes it, comments the error (and the `actions: read` hint for
    statusCheckRollup), posts a job summary, and fails the run; the PR is not
    merged. This prevents a crashed run from leaving a stale approval label.
  - **not eligible without the label:** does nothing (exit 0).
- **Loop avoidance:** the workflow never listens to `issue_comment`/`pull_request_review`
  events; all GitHub writes use `GITHUB_TOKEN`, and events triggered by
  `GITHUB_TOKEN` do not start new workflow runs. It only writes comments/labels
  when a merge label is present or on synchronize/reopen, so it cannot loop.
- **Bootstrap:** the workflow file only takes effect on `main` after this
  process PR is merged. The PR that introduced the workflow was merged by the
  lead on its own tests + review evidence. From the next PR onward the reviewer
  is the default merger under user-delegated merge authority; until the
  workflow is active the reviewer uses
  `node scripts/agent-gate.mjs merge --pr N` (same full gate,
  `--match-head-commit`) as the merge path.

## Failure handling / edge cases

| Situation | What happens | What to do |
| --- | --- | --- |
| New commit after approval | Old markers ignored (head mismatch); auto-merge on `synchronize` clears approval labels; never merges | Re-review at new head, re-approve screenshots if UI, re-run gate + `approve-merge` |
| `approve-merge` fails pre-merge | Exit 1, no marker/label added | Read failed check ids; fix evidence; do not add labels by hand |
| Auto-merge declines | Removes `merge:approved`, comments reasons | Reviewer fixes the failed checks at the same head or requests a new commit, then re-approves |
| `gh pr merge` fails (head moved/conflict) | Error; workflow attempts to remove `merge:approved` and comment; PR not merged | Re-evaluate at the new head; resolve conflicts via coder; re-approve |
| Draft PR | `pr-open` fails; review/screens/merge approvals refuse drafts | Coder marks ready; then collect evidence |
| CI pending/red | `ci-green` fails | Fix/flaky rerun; evidence at exact head required |
| Unauthorized actor marker | Ignored by gate; `review-marker`/`screens-approval` stay unsatisfied | Only authorized owner/collaborators may approve |
| Manifest edited after approval | Hash mismatch / head mismatch fails | Re-capture + re-approve at the new head |
| UI code changed after capture (or capture head is not an ancestor/unknown) | `screens-capture-head` fails; screenshot/manifest-only commits after capture are allowed | Re-capture at the current head and have the conductor re-approve at that head |
| Review label present, marker missing/stale | `review-marker` fails even though label exists | Re-run reviewer approval at current head |
| `architecture:required` requested, then new head | Signoff at old head ignored; `architecture:approved` may remain but gate requires fresh signoff | Architect re-signs at new head (or reviewer removes the request label for a non-major revision) |
| Fork PR / wrong base | `authorized-author` / `base-branch` fail | Not part of the workflow; open a branch PR to `main` from this repo |
| Auto-merge workflow unavailable | `merge:approved` set but no merge; or bootstrap | Reviewer runs `agent-gate.mjs merge --pr N` (full gate) |
| Auto-merge evaluation error (e.g. missing `actions: read`) | Run fails; workflow attempts to remove `merge:approved` and comment the error; PR not merged | Fix workflow permissions/API state, re-run `evaluate --pre-merge`, then re-approve |
| Board and GitHub disagree | Labels/comments are immediate; board is the mirror | `agent-board.mjs sync`/`--check`; re-read GitHub; never hand-edit labels to fake state |

## Screenshot approval registry

Covered in [SCREEN-APPROVAL.md](SCREEN-APPROVAL.md). In short: manifest +
images in the PR at `docs/agent-ops/screens/pr-<N>/`; per-screen conductor
`dsh:screens` comments bound to the exact head; labels `screens:required` →
`screens:approved`; after merge, `agent-screens.mjs register --pr N` appends the
approved evidence to [screens/registry.json](screens/registry.json) for the
durable audit trail.

## Task board and labels (durable mirror)

- Live channel: DSH shared Team task board (`team_task_*`); see
  [LOOP.md](LOOP.md) and [ROLES.md](ROLES.md).
- Durable board: [board.json](board.json) — 88 issues from `ISSUE_INDEX.md` with
  `status`, `owner`, `taskId`, `pr`, `blockedBy`, `dependsOn`, `next`,
  `blockers`, `projectSync`; validated by `agent-board.mjs sync --check` and the
  test suite. State transitions update labels + issue comments first, then the
  file. `status:*` label semantics are in [LABELS.md](LABELS.md).
- **BLOCK-001 / GitHub Project (resolved 22 Dec 2026):** the token originally
  lacked `read:project`/`project`; the user granted the `project` scope
  (`gh auth refresh -s read:project,project` was the resolution step) and the
  Project is now readable/writable. `board.json.projectSync.status = "active"`,
  `updated: true`; the post-merge audit read all 88 items and wrote Project
  Status via `gh project item-edit`. Issue labels + `board.json` remain the
  durable mirror. **Never claim the GitHub Project was updated without an actual
  verified write.** See [BLOCKERS.md](BLOCKERS.md).

## Commands

```bash
node scripts/agent-labels.mjs ensure                 # create/sync labels (taxonomy source of truth)
node scripts/agent-gate.mjs policy --pr N            # PR body policy (pr-policy job)
node scripts/agent-gate.mjs evaluate --pr N [--pre-merge]
node scripts/agent-gate.mjs approve-merge --pr N [--note "..."]
node scripts/agent-gate.mjs merge --pr N
node scripts/agent-gate.mjs auto-merge --pr N --event <action>   # workflow entrypoint
node scripts/agent-review.mjs approve|request-changes|request-architecture|architect-signoff|architect-changes --pr N ...
node scripts/agent-screens.mjs manifest|validate|status|approve|reject|register --pr N ...
node scripts/agent-board.mjs sync|next|show|claim|review|block|unblock|complete|comment ...
node --test scripts/agent-*.test.mjs                 # gate/board/screens/labels/repo tests
```

## Tests and change control

- `node --test scripts/agent-*.test.mjs` covers marker parsing, every gate check
  (happy path + negative: stale head, wrong role/actor, missing labels, CI
  pending/failed, spoofed/duplicate workflow checks, architecture
  request/signoff, screenshots per-screen hash and rejection, capture-head
  ancestor/post-capture-file checks, merge approval), PR policy, ISSUE_INDEX parsing, board
  generation/eligibility/transitions and CLI smoke flows (`--no-github`), the
  label taxonomy and repo/workflow invariants (e.g. auto-merge checks out `main`,
  no secrets, PR template headings, docs links).
- CI always runs these tests (`verify`). Changes to `scripts/agent-*`,
  `.github/workflows/*`, `config.json`, `labels.json` or this protocol must go
  through a reviewed PR; after merge the auto-merge workflow uses the new gate
  code from `main`.
- Any change to evidence rules must keep `docs/agent-ops/GITHUB-WORKFLOW.md`,
  `SCREEN-APPROVAL.md`, `LABELS.md`, `ROLES.md` and the tests in step.
