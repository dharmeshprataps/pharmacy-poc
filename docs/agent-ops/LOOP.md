# Conductor loop — executable round instructions

This is the per-round operating procedure for the pharmacy-poc team: pick
eligible work, assign it on the DSH shared Team task board, get it built and
reviewed, approve screenshots, pass the evidence gate and complete the issue.
Under user-delegated merge authority the **reviewer owns merge after
acceptance** once every pre-merge condition passes; the conductor approves
screenshots and may precheck the gate, but does not merge by default. Roles and
model routing: [ROLES.md](ROLES.md). Gate and
marker details: [GITHUB-WORKFLOW.md](GITHUB-WORKFLOW.md). Screenshots:
[SCREEN-APPROVAL.md](SCREEN-APPROVAL.md). Blockers: [BLOCKERS.md](BLOCKERS.md).
Role prompts: [.agents/README.md](../../.agents/README.md).

All commands run from the repository root of the conductor's worktree **with
`gh` authenticated as the repo owner** (`gh auth status`). `config.json`
supplies the repo (`dharmeshprataps/pharmacy-poc`), base branch `main` and label
names.

## 0. Preconditions (once per bootstrap, then per round)

```bash
gh auth status                         # owner account; repo + workflow scopes
node scripts/agent-labels.mjs ensure   # create/sync label taxonomy (idempotent)
node scripts/agent-board.mjs sync --check
node scripts/agent-board.mjs show
```

- **Board state after the 23 Dec final post-#157 fold (main `566f365`):**
  **92 issues**; 8 Done (ON-02 #2, INV-05 #14, SYS-06 #76, PUR-02 #35, PUR-04
  #37, PUR-07 #40, RX-02 #30, RX-04 #32), **1 In Progress (#145 ON-04,
  task-161 + conductor task-170), 83 Todo**; `next = [71, 79]` (mechanical
  only). Merged since #155: **#156 post-#155 board fold** (`c80a1a1`) and
  **#157 SYS-10 import/OCR memory follow-up** (`566f365`, code `0be1a40`).
  No open PRs (`inReview []`); `mergeState` main `566f365`, merged +=
  #156,#157, `notCoveredByAudit` adds #156,#157; `projectSync.lastAudit`
  **8/1/83**. **NO ACTIVE CLAIMS / WIP 0 ACTIVE slices** after fold (only #145
  In Progress, blocked on owner/accountant/hardware). **#80 SYS-10** stays
  OPEN with residual targets → **Todo + `pilot:queued-partial`**
  (`status:in-progress` removed; tasks 183/184/185 completed);
  #138/#84/#82/#137/#77 and other merged partials queued partial.
  **#157 measured result (same-host clean-head full fixture; #155 baseline
  archived at code `8b0f991` vs after `5803b56`/`0be1a40`):** imports/OCR
  comparator **721.0→656.3 MB** (−64.7; **residual +56.3 vs ≤600, target NOT
  met**); import 696.4→656.3 (server 320.7→262.1; browser 382.9→402.1
  variance); OCR 721.0→656.3 (server 345.3→262.1; browser 375.7→394.2
  variance); import request **5,241.9→1,077.7 ms** (−79.4%); steady
  552.0→571.3 (browser variance, not chased); report 1,264.8→1,052.6/server
  830.9→600.9 (observed); overall 1,330.5→1,192.1; search P95 102.99, bill
  P95 8.23 ms; CI guards pass; **PENDING_TARGET_HARDWARE**. Changes:
  statement cache (LRU 512), preview-only `temp_store=FILE` (WAL+FULL
  unchanged), buffer release, cached SAVEPOINTs, dryRun-only history skip
  (approval unchanged); runner/fixture/attribution/budgets unchanged. #155
  canonical parity folded: all 5 reports identical
  (`canonical-parity-9a4262f-vs-4d525ce.json`); preview parity normalized
  JSON 2,270,725 bytes old=new (sha `2cd46f19…`, reviewer-2 confirmed;
  prose-only artifact noted non-blocking). Next levers: fast validation-only
  preview, XLSX worker/lazy xlsx, lighter browser shell/page lifecycle.
  **Recommendation: HOLD at #145 owner-review (no reply) and schedule the
  4 GB Windows target; no further #80 slice unless owner wants.** #145 review
  pack merged (#154; comment 7995978024); blockers unchanged (owner+
  accountant acks, same-date PKS reports with BL_AMT all zero, classification/
  cost/GST, pre-import backup, 4 GB Windows target).
- **BLOCK-001 is resolved** (22 Dec 2026): the user granted the `project` scope
  and the GitHub Project is readable/writable (`board.json.projectSync` is
  `active`/`updated: true`). The post-merge audit updated Project Statuses via
  `gh project item-edit`. Issue labels + `docs/agent-ops/board.json` remain the
  durable mirror; never claim a Project change without an actual verified write.
  New blockers start at `BLOCK-002`.
- **Bootstrap exception:** the PR that introduces this workflow cannot be
  auto-merged by its own workflow (the workflow only runs from `main` after
  merge). The lead reviews and merges that PR with the normal tests + reviewer
  evidence. From the next PR onward the gate below is the merge path: the
  reviewer is the default merger under user-delegated merge authority.
- **Conductor's worktree:** the conductor runs from its own worktree/branch
  (e.g. `chore/agent-board`) and never edits a coder's worktree or the lead's
  main worktree. GitHub labels + issue comments are the immediate durable
  mirror. `board.json` changes are committed on the conductor branch and land
  on `main` through a small `chore(board): round <n>` PR at round end (normal
  process evidence; no app code). If the lead explicitly authorises direct
  board-only bookkeeping commits to `main`, that is the only exception; never
  mix app/code changes into it. Until the board PR merges, the labels/comments
  and the conductor's local board are ahead of `main`'s `board.json`.

## 1. Pick the next eligible issue

Read [STOCKIST-PILOT.md](STOCKIST-PILOT.md) from current main before picking. #145 ON-04 is first eligible. Reconcile the live shared task/PR claims and limit active slices to three total, one per workflow. Drain existing work; queue partial work without a live claim (`Todo`, `pilot:queued-partial`). Do not re-promote partials during audits. Complete or explicitly block/release the current slice before starting the next.

```bash
node scripts/agent-board.mjs next --json
node scripts/agent-board.mjs next            # human table + recommended pick
```

Eligibility = `open`, unowned, `blockedBy` empty, **all `dependsOn` issues
`done`**; ordered by `ISSUE_INDEX.md` order. Prefer P0 before P1/P2 (the index
already orders this way). Take the first item unless the lead or a recorded
decision says otherwise; note any skip in the round report.

If nothing is eligible: inspect `show` (active/blocked), unblock where possible
or report blockers; do not invent work. If the board is stale, run
`node scripts/agent-board.mjs sync` and `--check`; never hand-edit `board.json`.

## 2. Claim + assign on the DSH shared Team task board

```bash
# 1) durable mirror: board.json + status:in-progress + issue comment
node scripts/agent-board.mjs claim --issue <N> --owner coder --task task-<K> --note "<short context>"
```

2) **Create the shared task** (live channel): `team_task_create` with:
   - `subject`: `[<REQ-ID>] <issue title> (#<N>)`
   - `description`: the task packet (template in [.agents/README.md](../../.agents/README.md)) —
     issue number + link, requirement IDs, acceptance/DoD, dependencies,
     branch/worktree, write scope, test requirements, UI yes/no, gate links,
     explicit "do not merge / do not post approvals".
   - `write_scopes`: the files/directories the coder may modify.
   - `blocked_by`: any unresolved task ids (normally none for an eligible issue).
   The coder claims the shared task before working: `team_task_get({task_id})` →
   `team_task_update({task_id, expected_revision, action: "claim"})`. Shared-task
   lifecycle: create → get → claim with the current revision → work → complete.
3) **Spawn the coder** (one fresh agent per task):

   - **If you are the root lead:**
     ```js
     subagent({
       name: "coder-<N>",
       description: "Implement <REQ-ID> (#<N>)",
       prompt: "<contents of .agents/coder.md> + task packet for task-<K>",
       provider: "deepseek-account",
       model: "deepseek-flash",
       reasoning_effort: "low",
     });
     ```
     Then `team_task_update({task_id, expected_revision, action: "reassign", owner: "coder-<N>"})`
     so the shared task is owned by the spawned agent.
   - **If you are a teammate (current setup: conductor at depth 1 cannot spawn):**
     `send_message({agent: "lead", message: "<task-<K> + exact subagent(...) args + packet>"})`.
     The lead spawns `coder-<N>` and assigns ownership; you keep monitoring the
     shared task and gates.

   Spawn only as many coders as have disjoint write scopes/worktrees and no
   dependency conflict (the initial `#71`, `#76`, `#79` are independent
   Foundation items, but default to one at a time unless the lead asks for
   parallelism). One coder per issue, fresh context, never reused across issues.

## 3. Coder delivers a ready PR

The coder (brief: [.agents/coder.md](../../.agents/coder.md)) claims the shared
task, implements in its worktree, runs tests, pushes, and opens a **ready
(non-draft)** PR using `.github/PULL_REQUEST_TEMPLATE.md`, linking the task and
issue, with `type:*` labels and — for any user-visible UI change —
`screens:required` plus a manifest under `docs/agent-ops/screens/pr-<PR>/`.
It reports: PR number/URL, head SHA, test commands + real output, UI yes/no,
manifest path, gaps. The coder never merges or posts approval markers.

Conductor sanity check when the report arrives:

```bash
gh pr view <PR> --json number,url,state,isDraft,headRefOid,baseRefName,labels,title,body,statusCheckRollup
node scripts/agent-gate.mjs policy --pr <PR>
```

If the PR is a draft, has no linked work, or the body/tests are missing, ask the
coder (via the shared task comment/`send_message`) to fix before review.

## 4. Move the issue to review + spawn the reviewer

```bash
node scripts/agent-board.mjs review --issue <N> --pr <PR>
```

Create a shared review task (`team_task_create`; subject `Review PR #<PR> for
#<N>`; description = PR head SHA at assignment, issue/DoD, review focus, task
packet) and spawn `reviewer-<PR>` with [.agents/reviewer.md](../../.agents/reviewer.md)
at `reasoning_effort: "low"` (root lead spawns; teammate conductor messages the
lead). The reviewer:

1. claims the review task, reads the PR at the current head, diff, issue, CI,
   tests and manifest;
2. posts `node scripts/agent-review.mjs approve --pr <PR> --summary "..."` or
   `request-changes --pr <PR> --summary "..."`;
3. for a **major change**, posts
   `node scripts/agent-review.mjs request-architecture --pr <PR> --reason "..."`.
   The gate then requires an architect signoff at the exact head.
4. when the review is approved and every pre-merge condition is green, **owns
   the merge**: records merge approval and executes the gate merge (§7) under
   user-delegated merge authority.

**After any new commit**, all existing approvals are stale. The coder pushes
fixes, then the reviewer re-reviews and re-posts the decision at the new head.
The auto-merge workflow clears approval labels on `synchronize`; before the
workflow is active, the old labels are ignored by the gate because their
markers bind the old SHA.

## 5. Architecture review (only on reviewer request)

If and only if the reviewer posted an architecture request
(`architecture:required` label + `dsh:architecture-request` marker, or the
`architecture:approved` label from a prior re-sign):

- create a shared architecture task with the reviewer's question/diff focus;
- spawn `architect-<PR>` with [.agents/architect.md](../../.agents/architect.md)
  at **`reasoning_effort: "high"`** (and every other setting unchanged:
  `provider: "deepseek-account"`, `model: "deepseek-flash"`);
- the architect posts `node scripts/agent-review.mjs architect-signoff --pr <PR> --summary "..."`
  (swaps `architecture:required` → `architecture:approved`) or
  `architect-changes --pr <PR> --summary "..."` (keeps required, clears
  approved/merge labels);
- the conductor relays the advice and expects the coder to address structural
  changes; then re-review/re-sign at the new head.

Do **not** spawn the architect for ordinary PRs. If there is no request, the
gate skips architecture and the architect is not part of the round.

## 6. Screenshot approval (conductor — every screen, UI PRs only)

Trigger: the PR has `screens:required` (or a manifest exists at
`docs/agent-ops/screens/pr-<PR>/manifest.json`). Non-UI PRs with neither are
not screenshot-gated.

```bash
node scripts/agent-screens.mjs status --pr <PR>        # manifest validity + per-screen status
node scripts/agent-screens.mjs validate --pr <PR>      # remote hashes at the current head
node scripts/agent-screens.mjs approve --pr <PR> --all --note "<what you checked>"
# or per screen (each decision is recorded per screen):
node scripts/agent-screens.mjs approve --pr <PR> --screen counter-billing --note "..."
node scripts/agent-screens.mjs reject  --pr <PR> --screen counter-billing --note "<what is wrong>"
```

The conductor must, for **every screen**: confirm the manifest covers every
changed/added screen/route/dialog/report (compare with the PR diff and issue),
inspect the image at its stated route/viewport, check real synthetic data (no
secrets/real patient data), and approve or reject per screen. Approval posts a
`dsh:screens` marker bound to the exact head + per-screen sha256/route/viewport
and swaps `screens:required` → `screens:approved` only when every manifest
screen is approved. Any new commit invalidates approvals; the coder must
recapture at the new head and the conductor re-approve. Full protocol:
[SCREEN-APPROVAL.md](SCREEN-APPROVAL.md).

**Capture-head binding:** the manifest's `head` is the capture commit and must
be a real ancestor of the current PR head. Only screenshot evidence under
`docs/agent-ops/screens/pr-<PR>/` may change after that commit; if any
UI-relevant file changed between capture and the current head, the gate's
`screens-capture-head` check fails and the coder must re-capture at the current
head, then the conductor re-approves. `agent-screens.mjs status`/`validate`
show the same check.

## 7. Gate + merge (reviewer-owned under user delegation)

The **reviewer** is the default merger once the PR is accepted and every
pre-merge condition passes. The **conductor** may run the read-only pre-merge
precheck and report it, but does not merge by default. Coders and the architect
never merge. The `dsh:merge-approval` marker/`merge:approved` label keep their
technical gate role `conductor`; the reviewer is explicitly authorised to invoke
`approve-merge`/`merge` under this delegation.

```bash
node scripts/agent-gate.mjs evaluate --pr <PR> --pre-merge   # everything except the gate merge approval (reviewer or conductor precheck)
node scripts/agent-gate.mjs approve-merge --pr <PR> --note "<round/evidence note>"
# auto-merge workflow triggers on the merge:approved label; it re-evaluates
# ALL checks from trusted main and merges at the exact head with --match-head-commit.
# Manual/fallback path (same full gate):
node scripts/agent-gate.mjs merge --pr <PR>
```

- **Reviewer:** only after your review approval at the current head and all
  other pre-merge conditions pass (architecture signoff when requested,
  conductor per-screen screenshot approval for UI PRs, green required checks),
  run `evaluate --pre-merge`. If eligible, run `approve-merge` then either wait
  for the auto-merge workflow or run `merge` (manual/fallback, same full gate).
  Verify the merged state and report the merge commit.
- `approve-merge` refuses to record approval unless every pre-merge check passes
  (PR open/ready, base `main`, authorized author, mergeable, reviewer marker +
  `review:approved`, architecture when required, screenshot manifest + all
  per-screen approvals + labels when required, required checks `verify` +
  `pr-policy` green from their pinned workflows, and the capture-head check).
- The auto-merge workflow independently verifies the same evidence at the exact
  head and then merges. If it declines, it removes `merge:approved` and posts
  the blocking reasons — read them, fix evidence, re-approve. Never bypass with
  `--admin` or a manual UI merge.
- After merging, verify: `gh pr view <PR> --json state,mergedAt,mergeCommit,headRefOid`.
- If the merge fails because the head moved: the approval is stale; evaluate
  again, ask for re-review/screens at the new head, and re-approve.

## 8. Complete the issue + durable records

```bash
node scripts/agent-board.mjs complete --issue <N> --pr <PR> --note "<merge commit / summary>"
# UI PRs: append the approval record to the durable registry (commit it on main via housekeeping PR):
node scripts/agent-screens.mjs register --pr <PR>
```

The conductor runs this after the reviewer's merge: `complete` verifies the
linked PR is `MERGED`, adds `status:done`, removes the old status label,
comments the completion evidence and closes the issue. It refuses unmerged PRs
unless `--force` (administrative close only). For UI PRs the conductor also runs
`agent-screens.mjs register --pr <PR>` after the merge.

Also:
- mark the shared Team task **complete** (`team_task_update action: "complete"`);
  ask the lead/team to mark the coder/reviewer/architect tasks complete as they
  finish (their own completion is authoritative; the conductor verifies the
  work, it does not fabricate another agent's completion);
- commit `board.json` (+ `BLOCKERS.md` if changed) on the conductor branch and
  open/refresh the `chore(board): round <n>` PR (process-only; normal evidence);
- include the screenshot registry update (`docs/agent-ops/screens/registry.json`)
  in that housekeeping PR.

## 9. Blockers and stop conditions

- **Record once:** `node scripts/agent-board.mjs block --issue <N> --blocker BLOCK-<xxx> --note "<what is blocked and why>"`.
  Auto-allocates the next id if `--blocker` is omitted. The CLI updates
  `board.json` (`blockedBy`, `blockers`), adds `status:blocked`, removes
  `status:in-progress`/`status:in-review`, and comments the issue. For
  user-action blockers also open an issue from
  `.github/ISSUE_TEMPLATE/incident-blocker.yml` and update
  [BLOCKERS.md](BLOCKERS.md) (the table + the `BLOCK-xxx` record).
- **Unblock:** `node scripts/agent-board.mjs unblock --issue <N> --blocker BLOCK-<xxx> --note "<resolution>"`;
  restores the prior status/owner and resolves an issue-scoped blocker.
- **Report to the user** in the round report with: blocker id, concrete
  condition, evidence (command + actual output), impact, workaround, single next
  action + owner. `BLOCK-001` is resolved — do not cite it as a current blocker,
  and never claim a Project update unless the write was verified.
- **Stop the round** when: no eligible issue remains; the only remaining work is
  blocked on user action; the round budget is hit; or a security/data incident
  needs the user. Do not spin, do not let an agent loop, do not weaken the gate.
- An agent that cannot progress must message the conductor with the concrete
  blocker and stop; the conductor either unblocks, reassigns, marks the issue
  blocked, or escalates.

## Round report (to the lead/user; also the conductor's final answer)

```text
Round <n> — <conductor branch/worktree> — <date/time UTC>
Outcome: <merged PR(s) | in review | blocked | no eligible work>
Picked: <#issue REQ-ID>
Merged: PR #<PR> @ <head sha> (merge commit <sha>) — tests: <commands + real results>
In review / awaiting evidence: PR #<PR> — <missing evidence / next actor>
Blockers: <BLOCK-xxx (new) | none>  (BLOCK-001 resolved; Project sync active)
Board: next eligible = <...>; counts open/in-progress/in-review/blocked/done = <...>
Board PR: <# / URL or "pending at round end">
Screenshot registry: <updated / n/a>
Risks / decisions needed from user: <...>
```

## One-page command cheat sheet

| Step | Command |
| --- | --- |
| Board check / next / show | `node scripts/agent-board.mjs sync --check`; `next`; `show` |
| Claim issue | `node scripts/agent-board.mjs claim --issue N --owner coder --task task-K` |
| Move to review | `node scripts/agent-board.mjs review --issue N --pr P` |
| Block / unblock | `node scripts/agent-board.mjs block --issue N --blocker BLOCK-xxx --note "..."`; `unblock --issue N --blocker BLOCK-xxx` |
| Complete after merge | `node scripts/agent-board.mjs complete --issue N --pr P --note "..."` |
| Labels sync | `node scripts/agent-labels.mjs ensure` / `check` |
| Reviewer approve / changes | `node scripts/agent-review.mjs approve --pr P --summary "..."`; `request-changes --pr P --summary "..."` |
| Architecture request / signoff | `node scripts/agent-review.mjs request-architecture --pr P --reason "..."`; `architect-signoff --pr P --summary "..."` |
| Screens | `node scripts/agent-screens.mjs status --pr P`; `approve --pr P --all`; `reject --pr P --screen id --note "..."`; `register --pr P` |
| Gate | `node scripts/agent-gate.mjs evaluate --pr P --pre-merge`; `approve-merge --pr P`; `merge --pr P` (reviewer owns merge after acceptance; conductor may precheck) |
| Policy | `node scripts/agent-gate.mjs policy --pr P` |
| Ops tests | `node --test scripts/agent-*.test.mjs` |

## First round after bootstrap (example, not yet executed)

1. `next` → `[71, 76, 79]`; claim `#71` for `coder-71` on `task-7`.
2. Spawn `coder-71` (low) with the SYS-01 issue + packet; coder delivers the
   first vertical slice PR (role/permission/store-scope contract + tests).
3. `review --issue 71 --pr <PR>`; spawn `reviewer-<PR>` (low). SYS-01 touches
   the permission model → reviewer likely requests architecture; if so spawn
   `architect-<PR>` (high).
4. If the PR changes login/users/roles UI → `screens:required`; conductor
   approves every screen.
5. Reviewer: gate → `approve-merge` → merge/auto-merge (user-delegated merge
   authority); conductor: `complete --issue 71 --pr <PR>`;
   `#1`, `#4`, `#34`, `#74`, `#75` become eligible next.
