# Pharmacy POC

An offline-first pharmacy operating system for independent Indian retail chemists. The planned application runs on low-end Windows PCs with local storage, keyboard-first billing, batch/strip/tablet inventory, purchases, supplier returns, reorder, account reconciliation, and an Android companion that recognizes printed distributor invoices offline and transfers drafts to the store PC.

## Start here

- [Full requirements and research](pharmacy-poc-requirements.md) — scope, workflows, source links, data invariants, acceptance scenarios and proposed benchmarks.
- [Feature backlog](pharmacy-poc-feature-backlog.csv) — 88 stable requirement IDs and priorities.
- [Agent guidance](AGENTS.md) — implementation and verification expectations for any coding harness.
- [GitHub Project](https://github.com/users/dharmeshprataps/projects/1) — private, milestone-grouped delivery backlog.
- [Implementation issue index](ISSUE_INDEX.md) — direct links and dependency-respecting sequence for any coding harness.
- [GitHub issues](https://github.com/dharmeshprataps/pharmacy-poc/issues) — one issue per requirement with workflow, functional scope, prerequisite IDs, acceptance scenarios and definition of done.

## Windows testing

[Windows CI](https://github.com/dharmeshprataps/pharmacy-poc/actions/workflows/windows-ci.yml) runs on Windows for code pushes to main, pull requests and manual dispatch. It detects tracked .NET projects, restores dependencies, builds in Release configuration, runs the tests and publishes TRX results. Use a root solution including all code and test projects and a root `global.json` to pin the chosen SDK once implementation begins. Without a solution, CI builds/tests each tracked .NET project. Without a pinned SDK, it uses .NET 10 LTS.

The initial requirements-only repository reports that no application tests ran. A Windows runner verifies automated build/test behavior; interactive installer, printer, scanner, offline and low-end hardware acceptance tests remain part of SYS-09, SYS-10, SYS-12 and SYS-03.

## Delivery direction

The first pilot is designed for one licensed chemist on a secure, low-end Windows PC. Use local authentication and an embedded transactional relational database with an authoritative stock ledger. Benchmark a lightweight native or local UI before fixing the desktop stack. Android invoice recognition is a core POC workflow with a bundled offline model. All OCR outputs require desktop review and approved purchase posting.

Priorities: **P0** core POC (69 requirements), **P1** early extensions (16), and **P2** later integrations/expansion (3).

Begin with platform/transaction foundations, then a connected receipt-to-sale vertical slice. Add mobile capture, batch safety, returns, reordering, expiry claims, reconciliation, and usability/reporting in dependency order. See the build sequence in the requirements and issue prerequisite IDs.

This repository currently contains product requirements. Hardware compatibility, field metrics, actual drug data, and regulatory applicability are pending validation before using real pharmacy data.

## Implementation workspace (in progress)

The repository is being implemented as a local-first TypeScript application:

- **Architecture and delivery contracts:** [docs/architecture/ARCHITECTURE.md](docs/architecture/ARCHITECTURE.md)
- **Agent operating model:** [docs/agent-ops/ROLES.md](docs/agent-ops/ROLES.md) (once the agent-workflow PR lands)
- **Server:** Node.js >= 24 + Express 5 + built-in `node:sqlite` (WAL, `synchronous=FULL`, append-only stock/audit ledgers, idempotent posting).
- **UI:** React 19 + Vite, served locally by the same process; no remote fonts/CDN/assets.

### Local development (macOS/Linux; logic/UI verification)

```bash
npm install
npm run build                # builds dist/public and dist/server.mjs
npm run demo                 # resets .data, seeds synthetic demo, serves http://127.0.0.1:4310
# or: npm run dev:api + npm run dev:web (Vite on :5173 proxies /api to :4310)
npm test                     # unit + integration tests (temp SQLite databases)
npm run test:e2e             # builds, starts seeded test server on :4319, Playwright journeys
```

`npm run demo` is development-only: it resets the `.data` directory and loads **synthetic** records. Never use the demo seed or its documented demo passwords for real pharmacy data.

Demo accounts (synthetic fixture only): `owner / Owner#2026`, `pharmacist / Pharmacist#2026`, `cashier / Cashier#2026`, `stockclerk / Stock#2026`, `accountant / Accountant#2026`.

### Verification status

- Verified on this host: unit/integration tests, TypeScript typecheck, Vite build, Playwright UI checks as reported in PRs.
- **Pending real-hardware evidence:** Windows 11/10 installer run with WAN disabled, 4 GB/HDD performance budgets, thermal/A4 printer and scanner checks, and Android phone camera/offline-OCR accuracy. macOS/browser/unit evidence does not establish those claims.
- GitHub Project V2 sync is currently blocked: the local `gh` token lacks `read:project`; issue labels and the repository agent board are the fallback until project scope is granted.
