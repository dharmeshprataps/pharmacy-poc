# Repository agent instructions

## Goal and source of truth

Read README.md, pharmacy-poc-requirements.md and the GitHub issue before implementation. The CSV is the requirement index. Use stable IDs (e.g. INV-01) to find related issues, and the issue's acceptance conditions and definition of done to scope work. The harness is intentionally provider-neutral.

## Implement and verify

- Begin with prerequisites or coordinate the minimal interfaces if work overlaps. Select a small vertical slice that integrates through normal application entry points. Record stack decisions based on local benchmarks and avoid adding expensive infrastructure without evidence.
- Core functionality must work with internet disconnected on Windows, from login to printing and daily close. Proposed baseline is a 4 GB x64 PC on appropriate Windows hardware. Use the documented performance targets and record actual benchmark results. Android scanning must use an installed offline model and transfer to the authenticated store PC or local file.
- Use the authoritative host database, exact base-unit quantities and decimal monetary arithmetic. Inventory, invoice, accounts and prescription records must commit consistently. Keep immutable posted references, reversible records, audit trails, and idempotent retry behavior. Protect against concurrency and interrupted writes.
- Respect role and store boundaries, private attachment handling and approved medicine data. Use synthetic or de-identified authorized fixtures. For prescription-only products, support required verification and block unsupported drug categories. For OCR, require verified product, batch, expiry, quantity and financial fields before posting stock. Follow applicable pharmacist/accountant review requirements documented in the research.
- Keep offline workflows free of required online login, cloud services, paid providers, and remote assets. External integrations should have explicit unavailable/pending states, appropriate confirmations and tested retries.
- Implement the normal UI/API/workflow, relevant persistence and migrations, validation, errors, and regression coverage specified in the issue. Test success, boundary, retry/failure, permissions and data reconciliation where relevant. Run relevant existing checks.
- Record reproducible test commands, outputs, fixtures and any unmet acceptance criteria in the PR. Include actual Windows/Android hardware evidence when an issue requires it. A test on another platform cannot establish compatibility. Mark a requirement complete once mandatory acceptance conditions pass.
- Keep changes focused. Follow the existing project conventions once implementation begins. Preserve unrelated product scope.

## GitHub workflow

Use issue titles with requirement IDs to locate work, and reference the issue in the branch/PR. `gh issue view <number>` shows the full specification. Check that prerequisites have suitable implementations. Use the issue Definition of Done as a completion checklist. Update the requirements or issue when a product decision changes, and preserve traceability across IDs.

## Agent operating system (roles, loop, evidence gate)

The pharmacy-poc build is run by DSH Agent Teams under the operating system in [`docs/agent-ops/README.md`](docs/agent-ops/README.md). Read [`ROLES.md`](docs/agent-ops/ROLES.md) for the four roles and model settings (conductor/coder/reviewer at low reasoning effort, architect at high and only woken on reviewer request), [`LOOP.md`](docs/agent-ops/LOOP.md) for the executable per-round loop, and [`GITHUB-WORKFLOW.md`](docs/agent-ops/GITHUB-WORKFLOW.md) for the single-account review/merge evidence gate. Role prompts and exact DSH `subagent(...)` invocation: [`.agents/README.md`](.agents/README.md).

Non-negotiables for any agent:

- **Pick work through the board.** The conductor uses `node scripts/agent-board.mjs next` / `claim` / `review` / `block` / `complete` (durable mirror `docs/agent-ops/board.json` + issue `status:*` labels; live channel = DSH shared Team task board via `team_task_*`). Do not start an issue whose prerequisites are not `done` without a recorded `--force` decision. Coders do not edit `board.json` or approval labels.
- **Evidence gate, not formal approval.** The single owner account cannot formally approve its own PR and the private repo has no branch protection. Merge eligibility = head-bound comment markers + labels + green required checks (`verify`, `pr-policy`): reviewer `dsh:review` approval; architect signoff only when the reviewer requested architecture review for a major change; per-screen conductor screenshot approval for UI PRs; conductor `dsh:merge-approval`; then the auto-merge workflow re-verifies everything at the exact head and merges with `--match-head-commit`. Any new commit invalidates all approvals. See [`GITHUB-WORKFLOW.md`](docs/agent-ops/GITHUB-WORKFLOW.md).
- **Roles are strict.** Coder: implement, test, open a ready PR, capture UI screenshots; never merge or post approvals. Reviewer: review only, post the structured decision, request architecture only for major changes; never write code or merge. Architect: only on reviewer request; advise + sign off; never write code/merge. Conductor: pick/assign, monitor gates, **approve screenshots for every screen**, approve merge only after the pre-merge gate passes, complete the issue, report blockers.
- **UI PRs need a screenshot manifest + per-screen approval.** `screens:required` + `docs/agent-ops/screens/pr-<N>/manifest.json` with real captures at the stated route/viewport with synthetic data; the conductor approves each screen (`agent-screens.mjs approve`), rejecting with reasons where needed. See [`SCREEN-APPROVAL.md`](docs/agent-ops/SCREEN-APPROVAL.md).
- **Honest evidence only.** Copy real test commands/output into the PR; state unmet acceptance criteria and platform limits. Never fabricate tests, screenshots, approvals or hardware evidence.
- **BLOCK-001 is open:** the `gh` token lacks `read:project`, so the GitHub Project cannot be read or updated. Issue labels + `board.json` are canonical; **never claim the GitHub Project was updated**. Blocker/incident protocol: [`BLOCKERS.md`](docs/agent-ops/BLOCKERS.md).
- **Ops checks:** `node --test scripts/agent-*.test.mjs`; label sync `node scripts/agent-labels.mjs ensure`; board integrity `node scripts/agent-board.mjs sync --check`.
