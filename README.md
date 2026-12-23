# Pharmacy POC

An offline-first pharmacy operating system for independent Indian retail chemists, with a single-site stockist pilot. The planned application runs on low-end Windows PCs with local storage, keyboard-first billing, batch/strip/tablet inventory, purchases, supplier returns, reorder, account reconciliation, and an Android companion that recognizes printed distributor invoices offline and transfers drafts to the store PC.

## Start here

- [Full requirements and research](pharmacy-poc-requirements.md) — scope, workflows, source links, data invariants, acceptance scenarios and proposed benchmarks.
- [Feature backlog](pharmacy-poc-feature-backlog.csv) — 92 stable requirement IDs and priorities.
- [Stockist pilot delivery plan](docs/agent-ops/STOCKIST-PILOT.md) — owner-approved priority waves and pilot gates.
- [Agent guidance](AGENTS.md) — implementation and verification expectations for any coding harness.
- [GitHub Project](https://github.com/users/dharmeshprataps/projects/1) — private, milestone-grouped delivery backlog.
- [Implementation issue index](ISSUE_INDEX.md) — direct links and dependency-respecting sequence for any coding harness.
- [GitHub issues](https://github.com/dharmeshprataps/pharmacy-poc/issues) — one issue per requirement with workflow, functional scope, prerequisite IDs, acceptance scenarios and definition of done.

## Windows testing

[Windows CI](https://github.com/dharmeshprataps/pharmacy-poc/actions/workflows/windows-ci.yml) runs on `windows-latest` for code pushes to main, pull requests and manual dispatch. The app is implemented as a local Node/TypeScript process with built-in SQLite and a local browser UI, so Windows CI sets up Node 24, installs the locked dependencies, runs typecheck + unit/integration tests, builds the server and UI, then starts the built server on the Windows runner and probes `/api/health`.

**Testing environment decision:** Windows x64 CI is the default. A Windows 11 ARM VM exists on the external One Touch drive but is stopped after severe Mac memory pressure and an unexpected host restart reported by the user. Do not launch it during agent rounds. See the [Windows test environment runbook](docs/agent-ops/WINDOWS-TESTING.md) for access instructions, evidence boundaries and the hardware test plan.

A Windows runner verifies automated build/test behavior on Windows x64. Interactive installer, printer, scanner, offline, four-GB/HDD and real Android-phone acceptance tests remain real-hardware gates in SYS-03, SYS-09, SYS-10, SYS-12 and PUR-10.

## Delivery direction

The first pilot is designed for one licensed chemist on a secure, low-end Windows PC. Use local authentication and an embedded transactional relational database with an authoritative stock ledger. Benchmark a lightweight native or local UI before fixing the desktop stack. Android invoice recognition is a core POC workflow with a bundled offline model. All OCR outputs require desktop review and approved purchase posting.

Priorities: **P0** core POC (69 requirements), **P1** early extensions (16), and **P2** later integrations/expansion (3).

Begin with platform/transaction foundations, then a connected receipt-to-sale vertical slice. Add mobile capture, batch safety, returns, reordering, expiry claims, reconciliation, and usability/reporting in dependency order. See the build sequence in the requirements and issue prerequisite IDs.

The repository now contains a working local-first TypeScript implementation, not only requirements. Hardware compatibility, field metrics, actual drug data, and regulatory applicability remain pending validation before using real pharmacy data.

## Implementation status

- **Architecture and delivery contracts:** [docs/architecture/ARCHITECTURE.md](docs/architecture/ARCHITECTURE.md)
- **Encrypted backup & restore runbook (SYS-14):** [docs/operations/BACKUP-RESTORE.md](docs/operations/BACKUP-RESTORE.md) · [verification evidence](docs/validation/backup-restore.md)
- **Signed offline updates runbook (SYS-15):** [docs/operations/OFFLINE-UPDATES.md](docs/operations/OFFLINE-UPDATES.md) · [verification evidence](docs/validation/offline-updates.md)
- **Printing & scanner runbook (SYS-12, in review):** [docs/operations/SYS12-PRINT-SCANNER.md](docs/operations/SYS12-PRINT-SCANNER.md)
- **Mobile owner reports runbook (SYS-07):** [docs/operations/MOBILE-OWNER-REPORTS.md](docs/operations/MOBILE-OWNER-REPORTS.md) · [verification evidence](docs/validation/mobile-owner-reports.md)
- **Agent operating model and evidence gate:** [docs/agent-ops/README.md](docs/agent-ops/README.md) · [ROLES.md](docs/agent-ops/ROLES.md) · [GITHUB-WORKFLOW.md](docs/agent-ops/GITHUB-WORKFLOW.md)
- **Server:** Node.js >= 24 + Express 5 + built-in `node:sqlite` (WAL, `synchronous=FULL`, append-only stock/audit ledgers, idempotent posting, RBAC, fixed sessions and CSRF).
- **UI:** React 19 + Vite, served locally by the same process; no remote fonts/CDN/assets. The shell, first-run setup, login/lock/switch-user, settings/roles/audit, readiness overview and 30-screen evidence are merged. Operational data screens for the modules are being wired in follow-up PRs; pages that are not connected yet say so explicitly and never show fabricated figures.
- **Merged functional slices:** foundation/auth/ledger; catalogue, suppliers and inventory operations; shortages/reorder/purchase orders/expiry/claims/customers; purchasing, import preview and OCR intake; POS sales, pricing/tax, tenders, returns, drafts and prescriptions/H1; shifts, payments/ledger, GST/COGS and reports; Android offline scanner and Windows portable packaging. Delivery evidence and current status are on the [GitHub Project](https://github.com/users/dharmeshprataps/projects/1) and pull requests.
- **Encrypted backup & guided restore (SYS-14, in review):** owner-only Settings → Backup & restore and a first-run Setup “Restore from a backup instead” flow. Consistent `VACUUM INTO` snapshot + attachment key + encrypted Rx attachments + manifest in one AES-256-GCM/scrypt-encrypted `.phb` archive; external folder destination, daily/optional hourly/manual runs, retention, last-success/failure warnings; verified two-phase restore with pre-restore safety backup, restart apply, automatic rollback and interrupted-swap recovery from the rollback folder. See [the operator runbook](docs/operations/BACKUP-RESTORE.md); real Windows/external-drive/disk-full acceptance remains pending, so #84/#83 stay In Progress.
- **Signed offline updates & safe migrations (SYS-15, in review):** owner-only Settings → Offline updates imports Ed25519-signed, versioned `.phup` packages from local disk/USB; signature, app/schema compatibility and a full snapshot dry-run (migrations + catalogue products/rules + allow-listed settings) are verified before anything changes; apply takes a mandatory encrypted pre-update backup, writes a durable pending marker and applies everything in one SQLite transaction with postcondition checks; failures/crashes roll back, startup reconciles an interrupted job, and a successful update can be rolled back by restoring the pre-update backup through SYS-14. See [the operator guide](docs/operations/OFFLINE-UPDATES.md); real Windows/USB/hardware acceptance remains pending, so #85 stays In Progress.
- **Optional mobile owner reports & sync status (SYS-07, in review):** an optional, owner-only, read-only phone snapshot at `/m` served directly by the shop PC over the local network — no cloud account, no internet dependency and no write path from the phone. The owner pairs a phone with a short-lived single-use code (5 min, hash-only) in Settings → Mobile reports; the phone gets a read-only bearer token (12 h, hash-only, store-bound, immediately revocable), and reads daily sales/collections/dues/stock/pending acknowledgements plus sync status (last successful sync, last backup, last applied update, as-of/data-through). Totals reuse the desktop dashboard/inventory reports and the SYS-14/SYS-15 status services. A dropped connection shows the saved snapshot explicitly marked stale (never invented current numbers); revoked/expired/deactivated access clears the cached snapshot and shows an access-ended state. See [the operator guide](docs/operations/MOBILE-OWNER-REPORTS.md); real phone/LAN hardware acceptance and SYS-18 cloud sync remain pending, so #77 stays In Progress.
- **Platforms:** [Android scanner](android/README.md) and [Windows portable package](packaging/windows/README.md) (build with `node scripts/build-windows.mjs`; verify with `node scripts/verify-package.mjs`). CI runs Linux and Windows x64; real Windows/phone hardware remains a separate acceptance gate.

### Local development (macOS/Linux; logic/UI verification)

```bash
npm install
npm run build                # builds dist/public and dist/server.mjs
npm run demo                 # resets .data (via scripts/start-demo.mjs), seeds synthetic demo, serves http://127.0.0.1:4310
# or: npm run dev:api + npm run dev:web (Vite on :5173 proxies /api to :4310)
npm test                     # unit + integration tests (temp SQLite databases)
npm run test:e2e             # builds, starts seeded test server on :4319, Playwright journeys
```

`npm run demo` is development-only: it resets the `.data` directory and loads **synthetic** records. Never use the demo seed or its documented demo passwords for real pharmacy data.

Demo accounts (synthetic fixture only): `owner / Owner#2026`, `pharmacist / Pharmacist#2026`, `cashier / Cashier#2026`, `stockclerk / Stock#2026`, `accountant / Accountant#2026`.

### Verification status

- Automated evidence at this branch head (base main `749fda0`, synced after #131–#134 and #143 SYS-02 UX): TypeScript typecheck clean; **60 unit/integration files / 538 tests** at the final v20 head (main `749fda0` baseline 58 files / 531 tests; this slice adds the SYS-07 mobile-reports unit + integration suites — incl. the read-only bearer/permission-intersection guards — and **v20** migration coverage); **99 Playwright tests across 22 spec files pass** (2.3m; including the 2 new SYS-07 mobile owner journeys plus the merged wave-2 and SYS-02 pilot journeys); Vite + server build pass; Linux and Windows x64 CI run on the PR. Agent-ops gate tests: 132. Delivery audits are recorded under [docs/agent-ops/audits](docs/agent-ops/audits).
- **Pending real-hardware evidence:** Windows 11/10 installer run with WAN disabled, 4 GB/HDD performance budgets, thermal/A4 printer and scanner checks, and Android phone camera/offline-OCR accuracy. macOS/browser/unit evidence and the Windows CI runner do not establish those hardware claims.
- GitHub Project V2 sync is active: the local `gh` token now has `project` scope; the [project README](https://github.com/users/dharmeshprataps/projects/1) and Status field are maintained from the delivery audit. Issue status notes and the repository agent board remain the durable fallback if access is ever lost.
