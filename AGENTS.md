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
