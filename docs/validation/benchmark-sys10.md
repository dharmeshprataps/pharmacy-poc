# SYS-10 (#80) — low-end Windows performance benchmark: method, harness and evidence

**Status: #80 remains In Progress.** The reproducible workload, harness, budget checks, tests and hosted Windows regression workflow are implemented. **Acceptance on a representative 4 GB x64 Windows PC with an HDD, normal background processes, real 125% scaling and owner-witnessed timings remains PENDING** — neither a macOS development host nor a GitHub-hosted `windows-latest` runner is target-hardware evidence. This document never claims target acceptance from CI or from the Mac run.

**Evidence (this run):**
- [`docs/validation/sys10-benchmark/sys10-benchmark.md`](sys10-benchmark/sys10-benchmark.md) — generated human-readable report (budget checks, distributions, raw method).
- [`docs/validation/sys10-benchmark/sys10-benchmark.json`](sys10-benchmark/sys10-benchmark.json) — machine-readable report with every sample, host/CI metadata and fixture hash.
- [`docs/validation/sys10-benchmark/fixture-manifest.json`](sys10-benchmark/fixture-manifest.json) — deterministic fixture counts, seed, contentHash, row IDs/search terms (all synthetic; absolute paths removed).
- [`docs/validation/sys10-benchmark/server.log`](sys10-benchmark/server.log) — sanitized startup/warm-restart log (local paths redacted).

## What is implemented

| Piece | Location | Purpose |
| --- | --- | --- |
| Deterministic fixture generator | `scripts/benchmark-fixture.ts` | Fresh real schema (all migrations) + demo users/series, then bulk synthetic catalogue/lots/invoices/customers/dues. `full` profile = 25,000 SKUs / 50,000 lots / 100,000 historical invoices / 10,000 dense 12-line B2B credit bills. Same seed+profile ⇒ same logical rows (`contentHash`). |
| Shared profiles, budgets, stats, path hygiene | `scripts/benchmark-lib.ts` | Profiles (`full`/`ci`/`smoke`), SYS-10 target budgets, hosted-CI regression ceilings, nearest-rank percentiles, deterministic PRNG, process-tree math, evidence path sanitization. |
| OS process-tree sampler | `scripts/benchmark-processes.ts` | Real OS working-set sampling: POSIX `ps` parent/child tree; Windows `Win32_Process` working sets (Chromium-family attribution, runner excluded). |
| End-to-end runner | `scripts/benchmark-runner.ts` | Built server + real Playwright Chromium: cold/warm startup, whole-app memory, indexed HTTP search + keyboard-to-visible, durable 12-line bill save, reports, import, OCR, repeated navigation; JSON+MD+manifest+log; budget checks; `--enforce-regression`. |
| Windows regression workflow | `.github/workflows/windows-benchmark.yml` | Clean `windows-latest` run of the small `ci` profile with regression guards, job summary and uploaded JSON/MD/manifest/log artifacts. Regression only, not target acceptance. |
| Unit tests | `tests/unit/sys10-bench.test.ts` | Profiles/targets vs CI ceilings, budget evaluation (incl. non-finite), percentiles, PRNG/date determinism, process-tree attribution, memory summarization, path hygiene, deterministic fixture contentHash/counts/manifest. |
| Search bottleneck fix | `src/server/services/catalog.ts` | Measured alias-search query rewrite (see “Measured bottlenecks” below); existing MD-04 alias/search tests cover semantics. |
| npm entry points | `package.json` | `benchmark:fixture`, `benchmark:smoke`, `benchmark:ci`, `benchmark:full`. |

No application schema migration is added by this harness: it uses the existing schema/migrations and the same authoritative APIs (`/api/sales`, `/api/imports`, `/api/ocr/desktop/jobs`, `/api/reports/*`, `/api/products`). The only server code change is the measured alias-search query rewrite.

## Deterministic synthetic workload

Profiles (`scripts/benchmark-lib.ts`):

| Profile | SKUs | Lots | Invoices | Dense 12-line B2B bills | Customers | Import rows | Search samples | Bill samples | Report iterations | Nav cycles | Use |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `full` | 25,000 | 50,000 | 100,000 | 10,000 | 240 | 2,000 | 30 | 12 | 3 | 2 | representative local workload; target-PC methodology |
| `ci` | 1,200 | 2,400 | 3,000 | 300 | 60 | 300 | 12 | 6 | 2 | 1 | hosted Windows regression only (generous ceilings) |
| `smoke` | 120 | 240 | 120 | 20 | 16 | 20 | 4 | 2 | 1 | 1 | local harness/smoke development |

`full` fixture construction (seed `20261222`):
- Fresh DB via real migrations + `seedDemo` (owner/staff users, store, invoice series, shift, demo products/customers/suppliers); then synthetic rows are inserted in one transaction.
- 25,000 synthetic products (`SYN-00001…`, synthetic molecule/brand/pack/HSN/GST/barcode; 24 “hot” products with opening stock for write scenarios), 50,000 receipt lots (2 per SKU, `B-…` batches), 240 synthetic customers (192 B2B stockists with credit limits + 48 retail), ~90 days of history ending on the store business date **2026-12-22** (2026-09-23 → 2026-12-22).
- 100,000 posted historical invoices: 10,000 dense **12-line B2B credit bills** (120,000 lines, each with a customer ledger due entry), plus 90,000 mixed cash/UPI/credit invoices (1–6 lines) → **326,074 sale lines** and matching sale-line-lot allocations; **22,635 credit invoices / ledger due entries**.
- Historical money is internally consistent by header (`header = Σ lines`, tax split in rounding); it is a **synthetic read model for query/report load**. Historical rows do not consume the current lot quantities received by the fixture; write scenarios (12-line bill save, import, OCR) exercise the real API and real opening stock. A separate opening-fixture/accounting reconciliation is out of scope for this performance workload.
- Determinism: seed + profile ⇒ same rows; `contentHash` is SHA-256 over sorted logical row fields (SKUs, lots, historical sales, credit ledger dues, customers) using deterministic identifiers (`SYN-…`, `B-…`, `DEMO…`, `bench-cust-…`). Store/user UUIDs from `seedDemo` are random and excluded from the hash. Wall-clock `generatedAt`, `storeId`, `ownerUserId` are metadata only.
- No real patient, party or product data; all names/IDs are synthetic.

Commands:

```bash
# fixture only (fresh DB; ~500 MB for full)
npx tsx scripts/benchmark-fixture.ts --profile full --seed 20261222 --data-dir benchmark-data/full
# inspect: benchmark-data/full/benchmark-fixture.json (counts, contentHash, hot rows, search terms)
```

`benchmark-data/` and `benchmark-artifacts/` are gitignored. Committed evidence contains only the sanitized manifest/report/log (repo-relative or `~` paths; home/worktree paths redacted).

## Measurement method (what each number means)

- **Server:** built `dist/server.mjs` started by the harness with `PHARMACY_DATA_DIR` = fixture dir (`PHARMACY_SEED_DEMO=0`); harness never changes SQLite pragmas. `src/server/db.ts` uses `journal_mode=WAL`, `synchronous=FULL`, `busy_timeout=5000` by default; durable bill-save evidence records `harnessChangedPragmas:false`.
- **Real browser:** Playwright 1.64.1 Chromium (`chromium.launch()`, default headless in this environment). All browser scenarios use the real SPA at `http://127.0.0.1:<port>` with the owner session.
- **Cold startup:** first `node dist/server.mjs` → `GET /api/health` 200 on the generated DB. **Warm startup:** stop that process, start a second process on the same DB → `/api/health` 200. Browser launch/render is separate (reported in memory phases).
- **Whole-app working set:** sampled OS process-tree memory every ~100 ms on POSIX (~450 ms on Windows). `app = Node server tree + Chromium browser tree`; the harness Node process is excluded. POSIX uses the real parent/child graph; Windows uses `Win32_Process` WorkingSetSize and attributes non-runner Node processes to the server and Chromium-family processes to the browser (documented heuristic; no unrelated app process was present on the runner).
  - **steady:** median app working set over a ~2.2 s idle window after sign-in + overview load, before search/write load.
  - **peak imports/OCR (budget comparator):** `max(import-phase peak, OCR-phase peak)` per the SYS-10 wording “≤600 MB peak imports/OCR”.
  - **overall peak:** worst phase across the whole run (including report/nav); reported separately and not substituted for the budget comparator.
- **Indexed search P95:** `GET /api/products?q=<term>&limit=20` over 30 samples across 12 deterministic terms (brand/generic/partial SKU/barcode/broad). Nearest-rank percentile: sorted[ceil(p/100·n)−1]. Includes real HTTP + query + count work; each request's response is read in full but not timed for JSON parse separately.
- **Keyboard-to-visible result:** in the real `/billing` page, fill the search input → first `product-result` visible. One untimed warm-up, then 5 queries (P50/P95/max recorded; n=5).
- **Durable 12-line bill save P95:** for each of 12 bills: an untimed quote for 12 hot products, then timed `POST /api/sales` with 12 lines, qty 1 pack each, cash tender = quote total, unique idempotency key. Timed request returns after the durable COMMIT (WAL+synchronous=FULL); no write deferral/batch shortcut. Quote/tender construction is outside the timed region.
- **Dashboard/report latency:** HTTP `GET` over the fixture date windows: `/api/reports/dashboard` (business date), `/api/reports/sales` + `/api/reports/tax?format=json` + `/api/reports/profit?format=json` (30 days), `/api/reports/abc` (91 days). Responses are read fully over localhost; bytes recorded. These are the same JSON responses the report pages consume.
- **Import peak:** 2,000-row product XLSX through `POST /api/imports` (staged only, then cancelled); request time + peak during the phase.
- **OCR peak:** repository synthetic image `tests/fixtures/desktop-ocr/synthetic-a.jpg` through the real `/api/ocr/desktop/jobs` queue (`mode:auto`) until terminal status; elapsed + peak during the phase. Uses the repository’s local OCR path, not a physical scanner/phone image.
- **Repeated navigation:** 2 cycles × 3 viewports (1366×768, 1024×768, 1093×614 ≈ CSS-pixel approximation of 125% on 1366×768) × 6 routes (`/`, `/billing`, `/catalogue`, `/invoices`, `/reports`, `/customers`), `page.goto` → ready selector visible (+120 ms settle); DOM nodes, JS heap, horizontal overflow, page/console errors and route latency recorded.
- **No fake metrics:** every value comes from the real server/browser run; raw sample arrays are in the JSON report. `generatedAt` is wall clock; fixture rows are deterministic; timings are real observations (not deterministic).

## Budgets and CI regression guards

Target budgets from SYS-10 #80 (for the representative 4 GB x64/HDD Windows PC, normal background load, 125%, owner-witnessed):

| Metric | Target |
| --- | ---: |
| Steady app working set (Node + browser) | ≤ 400 MB |
| Peak imports/OCR working set | ≤ 600 MB |
| Indexed search P95 | ≤ 200 ms |
| Durable ordinary bill-save P95 | ≤ 1 s |
| Cold/warm startup | recorded (no fixed numeric target; target-PC observation) |

Every run’s report marks **`targetAcceptance: PENDING_TARGET_HARDWARE`** and lists target checks as “within/over numeric target on this host” — **never** as acceptance evidence. Hosted-CI guards are separate, deliberately generous ceilings for the small `ci` profile only (`scripts/benchmark-lib.ts`): steady ≤1100 MB, peak ≤1600 MB, search P95 ≤2500 ms, bill-save P95 ≤8000 ms, cold/warm startup ≤30000 ms; `--enforce-regression` fails the process if any guard fails. A target overage alone does not fail a CI regression guard; likewise a CI pass never closes the target-hardware gate.

## Windows GitHub Actions regression

Workflow: `.github/workflows/windows-benchmark.yml` (`Windows SYS-10 benchmark regression`) — triggers on relevant PR/push paths and `workflow_dispatch`, runs on `windows-latest` with Node 24, installs Playwright Chromium, builds `dist/server.mjs`, then:

```powershell
npx tsx scripts/benchmark-runner.ts --profile ci --seed 20261222 `
  --data-dir benchmark-artifacts/ci-data --out-dir benchmark-artifacts --enforce-regression
```

It publishes the generated Markdown to the job summary and uploads `sys10-benchmark.json`, `sys10-benchmark.md`, `fixture-manifest.json` and `server.log` as artifacts (30-day retention). The report records `ci` metadata (workflow, run id/url, runner name/os/arch, SHA) so a hosted run is traceable and clearly distinguished from the Mac/target run. **Hosted runner CPU/memory/disk are not the 4 GB/HDD target PC**; this workflow only catches crashes/leaks/order-of-magnitude regressions and provides repeatable Windows evidence of the harness. The run URL for this PR is linked in the PR’s checks; use `gh run list --workflow windows-benchmark.yml`.

## Automated tests

```bash
npx vitest run tests/unit/sys10-bench.test.ts tests/integration/catalog.test.ts
```

`tests/unit/sys10-bench.test.ts` covers: full/ci/smoke profile constants; target vs CI budget separation and evaluation boundaries (including NaN/non-finite and overage-only); nearest-rank percentile boundaries; seeded PRNG determinism/uniformity bounds; date arithmetic; process-tree attribution (runner excluded, server+browser sum, root-server case); steady-median/overall-peak/import-OCR-peak math; path sanitization; deterministic fixture generation (same seed ⇒ same `contentHash`/counts across fresh DBs; different seed ⇒ different hash; exact smoke counts; 24 hot products; reproducible manifest; synthetic-only IDs). `tests/integration/catalog.test.ts` (MD-04) covers the product alias search semantics changed by the measured optimization. `tests/integration/sys10-report-parity.test.ts` (2 tests) pins the SQL expiry-bucket output against independent per-lot JS bucketing and the streamed tax/profit JSON against independent SQL aggregates (row counts, totals, per-invoice/product/lot/supplier roll-ups) so memory refactors cannot silently change report values.

## SYS-10 memory-optimisation round — clean-head evidence at `8b0f991` (23 Dec 2026)

**Host (NOT target hardware):** macOS `darwin 25.3.0` arm64, Apple M4, 10 logical CPUs, 16 GB RAM, Node v26.8.1, Playwright 1.64.1 Chromium headless (real process tree). Full profile, seed `20261222`, contentHash `82a4d6c4…`, DB **506.6 MB**, report `gitSha: 8b0f991`, `gitDirty: false` (fixture regenerated for this run). Shared development Mac; other project test suites may have been running. **Target acceptance remains `PENDING_TARGET_HARDWARE`.**

Evidence files: current run in `docs/validation/sys10-benchmark/`; same-host pre-optimisation baseline (clean main `9a4262f`, full run regenerated fixture) archived in `docs/validation/sys10-benchmark/before-main-9a4262f/`. The earlier pre-round run at `8aba92f` (steady 627.2 / imports-OCR 665.0 / report peak 1,358.8) is in git history and in the legacy table below; the same-host baseline was higher (663.4 / 799 / 1,817.3), so both baselines are shown honestly rather than choosing the flattering one.

### What changed (profiled hotspots only)

1. **Dashboard expiry buckets — SQL aggregate instead of 50k JS objects** (`reports.ts`). Profiling showed a single dashboard call grew server RSS by **+95 MB** (150→245 MB): loading all **50,011 saleable lots** with 6 fields into JS cost ~29 MB live heap / ~47 MB RSS before any response. The same buckets are now computed by one SQL aggregate; per-lot half-up paise rounding is preserved in the SQL inner query before bucket SUMs; output JSON is structurally identical (canonical hash excluding `generatedAt` matched the baseline for dashboard/tax/profit/abc/sales). Dashboard server RSS delta: **+95 MB → +4–6 MB**.
2. **Tax register — iterate SQL rows into mapped rows** (`reports.ts`). Tax added +359–486 MB server RSS because the raw 111,227-row snapshot array (~217 MB heap) stayed live while mapped `TaxRow` objects were built. Rows are now iterated one at a time via `statement.iterate` into mapped objects; raw snapshot arrays are never retained. Response bytes/status/rows unchanged (canonical JSON hash matched exactly); tax sequential server peak **~646 → ~374–426 MB**; tax P50 884.7 → 760.8 ms.
3. **Profit register — stream sale lines & lot groups** (`reports.ts`). `soldLines` (111k raw rows, ~142 MB heap), `soldLotRows` (100k+ rows) and per-line maps were replaced by one-pass aggregation into product/invoice maps + one-line-at-a-time lot-group buffers. Canonical JSON hash (excluding `generatedAt`) matched baseline exactly for profit/abc/sales/tax/dashboard. Profit adds ~50 MB after tax (was ~169 MB); profit P50 1,325.5 → 1,185.0 ms.
4. **Empty-browser floor measured** (observational phase `browser-floor` after browser launch/about:blank and before app JS; never used as steady/import/OCR). Standalone blank Chromium headless (1366×768, about:blank) on this Mac: **256.6 MB** browser tree; idle server 151–156 MB ⇒ **~408–412 MB floor before any app code**. In the final run the in-benchmark floor phase recorded 390.3 MB browser / 551.9 MB app (Chromium process-tree RSS varies with host memory pressure; an earlier run measured ~257 MB); the floor is reported as a range, not a single stable number.
5. **Rejected experiment (measured, reverted):** route-level `React.lazy` code splitting for all 28 pages reduced the initial JS bundle 1.4 MB → 314 KB, but browser steady only moved 390.7 → 386.4 MB (−4 MB) and imports/OCR 744.8 → 738.0 MB (−7 MB), while repeated-navigation P95 worsened **311.6 → 1,091.5 ms** (on-demand chunk loads; no errors). Reverted — not kept; recorded here as a measured dead end rather than an unexamined assumption.
6. **Parity regression tests** (`tests/integration/sys10-report-parity.test.ts`): SQL expiry buckets verified against an independent per-lot JS bucketing implementation (lots, base qty, half-up paise across all 8 buckets); streamed tax/profit JSON verified against independent SQL aggregates for row counts, taxable/COGS/totals and per-invoice/product/lot/supplier roll-ups. Existing `reports.test.ts` (13) and `sys10-bench.test.ts` (8) also pass.

### Before / after — same host, full fixture, same budgets

| Metric | Baseline `9a4262f` | After `8b0f991` | Delta (after − before) |
| --- | ---: | ---: | ---: |
| Steady app working set | 663.4 MB (server 251.6 + browser 411.9) | **552.0 MB** (server 161.6 + browser 390.3) | **−111.4 MB** (−16.8%) |
| — server steady | 251.6 MB | **161.6 MB** | **−90.0 MB** |
| — browser steady | 411.9 MB | 390.3 MB | −21.6 MB (variance/floor) |
| Peak imports/OCR | 799.0 MB | **721.0 MB** | **−78.0 MB** (−9.8%) |
| — import phase | 765.8 MB (server 367.6 + browser 404.9) | **696.4 MB** (server 320.7 + browser 382.9) | −69.4 MB |
| — OCR phase | 799.0 MB (server 400.8 + browser 398.2) | **721.0 MB** (server 345.3 + browser 375.7) | −78.0 MB |
| Report-phase peak (reports) | 1,817.3 MB (server 1,411.9 + browser 469.5) | **1,264.8 MB** (server 830.9 + browser 448.0) | **−552.5 MB** (−30.4%) |
| — report-phase server peak | 1,411.9 MB | **830.9 MB** | **−581.0 MB** (−41.2%) |
| Overall peak (any phase) | 1,817.3 MB (reports) | **1,330.5 MB** (nav; at peak sample server 659.2 + browser 671.3) | **−486.8 MB** (−26.8%) |
| Indexed search P95 | 106.7 ms | 120.6 ms (P50 91.6; max 120.9) | +13.9 ms variance; within ≤200 |
| Durable 12-line bill-save P95 | 23.25 ms | **10.55 ms** (P50 6.62) | within ≤1000 |
| Cold / warm startup | 692.0 / 682.3 ms | 651.5 / 683.5 ms | ~same |
| Nav P95 / max | 263.1 / 273.1 ms | 318.8 / 340.6 ms | +55.7 ms variance; 0 errors/overflow |
| Tax / profit / ABC P50 | 884.7 / 1,325.5 / 1,230.2 ms | **760.8 / 1,185.0 / 1,215.7 ms** | tax −123.9, profit −140.5, abc −14.5 ms |
| Dashboard P50 | 242.5 ms | 288.3 ms | +45.8 ms (SQL aggregate vs JS loop; tradeoff for −89 MB) |

An earlier clean-head run before this round (`8aba92f`) measured steady 627.2 MB, imports/OCR 665.0 MB, report peak 1,358.8 MB, search 138.87 ms, bill 31.72 ms — shared-host variance is material; use the same-host baseline above for the round comparison. Hosted-CI regression guards for the final run: **PASS** (steady 552.0 ≤1100; peak 721.0 ≤1600; search 120.6 ≤2500; bill 10.55 ≤8000; cold 651.5/warm 683.5 ≤30000 ms). **Target acceptance is still `PENDING_TARGET_HARDWARE`.**

Full phases, final run (app = server + browser; runner excluded):

| Phase | Peak app MB | Peak server MB | Peak browser MB | Samples |
| --- | ---: | ---: | ---: | ---: |
| startup | 120.1 | 118.5 | 1.6 | 1 |
| idle-server | 156.8 | 155.2 | 1.6 | 10 |
| browser-launch | 313.9 | 155.2 | 158.7 | 1 |
| browser-floor (about:blank, observational) | 551.9 | 161.6 | 390.3 | 20 |
| steady | 552.0 | 161.6 | 390.3 | 21 |
| search | 577.7 | 187.8 | 390.4 | 28 |
| bill-save | 585.8 | 203.0 | 382.9 | 1 |
| import | **696.4** | 320.7 | 382.9 | 57 |
| ocr | **721.0** | 345.3 | 375.7 | 7 |
| keyboard | 789.9 | 345.4 | 444.5 | 19 |
| reports | 1,264.8 | 830.9 | 448.0 | 108 |
| nav | 1,330.5 | 659.8 | 671.3 | 72 |
| post-browser | 661.4 | 659.8 | 1.6 | 5 |

Other final-run observations: keyboard-to-visible P50 6.69 / P95 7.77 ms (n=5; warm-up 818.7 ms); search 30 samples (P50 91.6, P95 120.6, max 120.9); durable bill saves 12 samples (P50 6.62, P95 10.55, WAL + `synchronous=FULL` unchanged); import 2,000-row XLSX 5.24 s, peak 696.4 MB (staged, cancelled); OCR 182.5 ms, peak 721.0 MB; repeated nav 36 = 2 cycles × 3 viewports × 6 routes, P50 153.2 / P95 318.8 / max 340.6 ms, page errors 0, console errors 0, overflow 0/36; report bytes: dashboard 10.6 KB, sales 9.4 KB, tax 53.77 MB, profit 27.18 MB, ABC 7.21 MB — **no payload was shrunk or hidden**; tax/profit rows and totals are byte-equivalent (canonical hash) to the baseline.

### Residual against targets, floor and next levers (#80 stays In Progress)

- **Steady: 552.0 MB vs ≤400 MB → residual +152 MB.** Server is now 161.6 MB (idle 156.8; dashboard adds ~5 MB, down from +95). Browser is 390.3 MB, of which ~257 MB is the empty-Chromium floor measured standalone; **blank browser + idle server ≈ 408–412 MB already exceeds 400 MB** on this Mac/Chromium headless, before any app code. Next levers: change the desktop shell/browser runtime (WebView2/Tauri/native or a lighter installed browser, architecture decision), reduce renderer/page footprint; server-side lazy XLSX/OCR modules (~30 MB potential) cannot close this gap alone. Target-PC run must measure its actual installed browser floor.
- **Imports/OCR: 721.0 MB vs ≤600 MB → residual +121 MB.** Import 696.4 (server 320.7 + browser 382.9; +160 MB server over idle), OCR 721.0 (server 345.3 + browser 375.7; +184 MB server over idle). Above the ~408–412 MB floor this is ~310 MB of app/import/OCR overhead. Next levers: chunked/streamed XLSX parsing (avoid loading the whole workbook/parse arrays), lazy-load XLSX (~34 MB startup cost measured via `require('xlsx')`), free OCR image/decoder buffers/worker isolation, and browser-shell/page footprint. Not attempted in this slice; exact residual recorded.
- **Report phase: 1,264.8 MB app (server 830.9, down from 1,411.9) and overall peak 1,330.5 MB now in nav (browser 671.3 MB dominates).** Server report peak is still large because tax/profit JSON registers are 53.8/27.2 MB and their mapped row/aggregate objects remain live; next lever: bounded/paginated report screen data (`limit`/`offset`) plus streaming CSV/XLSX/full-JSON exports and lazy report tabs, then re-measure. Nav browser memory (671 MB across 36 navigations/viewports) is the new overall peak; next lever: page/module lifecycle cleanup, lighter browser shell.
- Search P95 120.6 ms (within 200), durable bill save 10.55 ms (within 1000), cold/warm startup 651.5/683.5 ms — no regression signal attributable to this round; shared-host variance noted in the table.
- **No target is claimed met**; the 400/600 MB targets remain open for the representative 4 GB x64/HDD Windows target PC (which may have a different browser floor), and #80 stays In Progress.

## Import/OCR memory follow-up — clean-head evidence at `5803b56` (23 Dec 2026)

Bounded follow-up to the Round-2 optimisation above, targeting **only** the formal imports/OCR ≤600 MB comparator (steady ≤400 was deliberately not chased: the empty-Chromium + idle-server floor already exceeds it on this Mac). **Host:** same shared macOS arm64 M4 / 16 GB / Node v26.8.1 / Playwright Chromium headless as above; full profile, seed `20261222`, contentHash `82a4d6c4…`, DB **506.6 MB**, `gitSha: 5803b56`, `gitDirty: false` (fixture regenerated for this run). **Target acceptance remains `PENDING_TARGET_HARDWARE`.**

Evidence: after run in `docs/validation/sys10-benchmark/import-ocr-memory/`; #155 baseline archived in `docs/validation/sys10-benchmark/before-import-ocr-8b0f991/` (clean-head run at code `8b0f991`, merged as `4d525ce`; same host, same fixture/seed); #155 canonical parity hash record in `docs/validation/sys10-benchmark/canonical-parity-9a4262f-vs-4d525ce.json`.

### What changed (profiled import path only)

1. **Bounded prepared-statement cache on each DB connection** (`db.ts`). Import staging/preview executes thousands of per-row statements; `db.prepare()` used to compile and discard a fresh SQLite statement each time. A per-connection LRU cache (512 entries, cleared around migrations and on connection close) reuses identical SQL with fresh bindings. Profiling the 2,000-row dry run directly: **~70 MB lower RSS and ~20% faster** before the other changes; result sets/SQL unchanged.
2. **File-backed temp storage for the import staging/preview transaction** (`db.ts`, `routes/helpers.ts`, `routes/imports.ts`, `imports.ts`). The preview dry run performs thousands of writes and rolls them back; `withFileTempStore` sets SQLite `temp_store=FILE` **outside** the transaction (SQLite refuses to change it inside) and restores the prior mode in `finally`; a scoped helper also supports direct non-transaction preview reads. **WAL + `synchronous=FULL` are untouched**; only temporary b-trees use disk. Combined with the cache this saved ~90 MB in the direct dry-run probe.
3. **Release staging buffers before preview** (`imports.ts`). `rowsToInsert` / `stagedFiles` raw references are cleared once `import_rows` are staged, before `getImportBatch` builds the preview.
4. **Fixed-name, cached SAVEPOINT/RELEASE/ROLLBACK statements** per dry-run row (`imports.ts`) instead of compiling 2,000 unique `SAVEPOINT import_row_N` strings.
5. **Skip throwaway history writes inside the preview dry run only** (`imports.ts` + `createProduct(..., { skipCatalogueHistory: dryRun })`). For 2,000 valid product rows, `createProduct` was writing ~2,000 audits + ~20,000 per-field provenance rows + 2,000 catalogue-version snapshots that the enclosing preview transaction immediately rolls back. These writes cannot change preview outcomes; the dry run now skips them, while **real approval (`dryRun=false`) still writes all three exactly as before**. Measured effect: preview dry run **~3.2 s → ~0.7 s**; import request **5,241.9 → 1,077.7 ms (−79.4%)**. Preview parity was verified on the 2,000-row file against the pre-change build on the same DB after stripping only random `generatedAt`/batch/import-row ids: **normalized preview JSON identical (2,270,725 bytes, old = new)**; counts, summary, dataset outcomes and issues unchanged.
6. **Regression tests:** new `tests/unit/db-statement-cache.test.ts` (3 tests: reuse with fresh bindings, LRU eviction/re-prepare, temp_store restore + in-transaction no-op). Import/catalog/provenance/purchasing-import/OCR/reports suites pass; see Tests below.

### Before / after — same host, full fixture, unchanged budgets/attribution

| Metric | #155 baseline `8b0f991`/`4d525ce` | After `5803b56` | Delta (after − before) |
| --- | ---: | ---: | ---: |
| **Imports/OCR comparator (max of import, OCR)** | **721.0 MB** | **656.3 MB** | **−64.7 MB** (−9.0%) |
| Import phase app | 696.4 MB (server 320.7 + browser 382.9) | 656.3 MB (server 262.1 + browser 402.1) | −40.1 MB |
| — import server peak | 320.7 MB | **262.1 MB** | **−58.6 MB** (−18.3%) |
| — import browser | 382.9 MB | 402.1 MB | +19.2 MB host/browser variance |
| OCR phase app | 721.0 MB (server 345.3 + browser 375.7) | 656.3 MB (server 262.1 + browser 394.2) | **−64.7 MB** |
| — OCR server peak | 345.3 MB | **262.1 MB** | **−83.2 MB** (−24.1%; no longer above import high-water) |
| — OCR browser | 375.7 MB | 394.2 MB | +18.5 MB host/browser variance |
| Import request (2,000-row XLSX, same bytes 2,342,895) | 5,241.9 ms | **1,077.7 ms** | **−79.4%** |
| Steady app | 552.0 MB (server 161.6 + browser 390.3) | 571.3 MB (server 160.8 + browser 410.6) | +19.3 MB browser variance; server −0.8 (not chased) |
| Report-phase app / server | 1,264.8 / 830.9 MB | 1,052.6 / 600.9 MB | −212.2 / −230.0 MB (observed; not the slice target) |
| Overall peak (any phase) | 1,330.5 MB (nav) | **1,192.1 MB** (nav) | −138.4 MB |
| Indexed search P95 | 120.6 ms | **102.99 ms** (P50 97.70; max 103.16) | within ≤200 |
| Durable 12-line bill-save P95 | 10.55 ms | **8.23 ms** (P50 5.00) | within ≤1000; WAL+FULL unchanged |
| Cold / warm startup | 651.5 / 683.5 ms | 680.7 / 681.0 ms | ~same |
| Nav P95 / max | 318.78 / 340.61 ms | 316.58 / 320.33 ms | ~same; 0 page errors, 0 console errors, overflow 0/36 |
| Tax / profit / ABC P50 | 760.84 / 1,185.02 / 1,215.67 ms | 763.66 / 1,185.65 / 1,266.33 ms | within run-to-run noise |

Hosted-CI regression guards for the final run: **PASS** (steady 571.3 ≤1100; peak 656.3 ≤1600; search 102.99 ≤2500; bill 8.23 ≤8000; cold 680.7/warm 681.0 ≤30000 ms). Fixture/size, process attribution, 400/600/200/1000 budgets and CI ceilings are unchanged; the benchmark runner was not modified in this follow-up. `pgrep`-style process exclusion and browser closing were not used.

### Residual against the ≤600 MB imports/OCR target and next levers (#80 stays In Progress)

- **Comparator 656.3 MB vs ≤600 → residual +56.3 MB.** Import server peak is now 262.1 MB (idle server 160.8 → **+101.3 MB** for the 2,000-row XLSX staging + preview), browser 402.1 MB. If the browser had stayed at its baseline 382.9 MB, import would read 645.0 MB; with baseline OCR browser 375.7 MB, OCR would read 637.8 MB — still above 600, so the residual is real, not only browser variance. Hosted Mac browser floor alone varies 390–423 MB across runs (`browser-floor` phase 571.2 MB app = 160.8 server + 410.5 browser in this run; standalone about:blank Chromium measured 256.6 MB earlier).
- **Next levers (not attempted in this bounded slice):** (a) validate product rows in a fast preview path without performing 2,000 real product/unit/rule inserts (the remaining dry-run cost; would need exact error/duplicate parity); (b) parse XLSX in an exiting worker thread / release `xlsx` (~29–34 MB in-process at startup) and stream/chunk the workbook; (c) lazy-load XLSX/OCR modules for idle baseline (does not by itself lower import peak because import needs XLSX); (d) lighter browser shell/page (the 394–410 MB browser tree vs ~257 MB blank floor dominates both import and steady); (e) optional report screen pagination/streaming exports (report-phase server is 600.9 MB here).
- The 4 GB x64/HDD Windows target PC and its real browser floor remain untested; **no target is claimed met**, and #80 stays In Progress.

## Limitations / what this does NOT establish

- **Target-hardware acceptance is PENDING**: no representative 4 GB x64/HDD Windows PC run with normal background processes, real 125% scaling and owner-witnessed timings has been executed. Mac and hosted-Windows numbers are regression/trend evidence only. #80 stays In Progress; the hardware gate must be completed on the target PC before closing.
- 1093×614 is only an approximation of 125% on 1366×768; actual Windows DPI scaling, installed browser choice/version, extensions and OS background load are not reproduced.
- HDD cold-cache behaviour and 4 GB RAM pressure are not reproduced on the Mac (fast SSD, 16 GB) or hosted runner (fast SSD, more RAM). Startup/warm cache and memory figures will differ on the target PC.
- Historical invoices are a synthetic read model (internally consistent by header) and do not consume current lots; they are not an accounting/stock reconciliation fixture. Write scenarios hit real API/stock.
- OCR uses a repository synthetic image + local fallback recogniser; real scanner/phone conditions and Android OCR offload are not measured here.
- Browser/Server memory is OS RSS/WorkingSetSize process-tree sums, not V8 heap; shared/paged memory and OS compression can affect readings. Windows Chromium attribution is heuristic (Chromium-family process names, runner excluded).
- Report-phase peak includes full-period tax/profit JSON registers; overall peak is reported separately from the imports/OCR comparator. Import/OCR measurements include the open browser, since that is the real UI condition.
- No owner-witnessed timings, keyboard elapsed workflow, physical printing, backup/restore or 4 GB low-memory pressure runs are claimed by this harness (backup/restore has its own evidence; physical peripherals are separate pilot gates).
- The harness measures the current machine under any concurrent load present at run time; the full local run was on a shared development Mac. Timings are observations, not a controlled lab benchmark.

## Reproduce

```bash
# from repo root, clean checkout; requires npm ci, Playwright Chromium, and ~2 GB free for the full DB
npm ci
npx playwright install chromium
npm run build

# full representative workload (~500 MB DB; regenerates the deterministic fixture; local Mac/Linux/Windows)
npx tsx scripts/benchmark-runner.ts --profile full --seed 20261222 \
  --data-dir benchmark-data/full --out-dir docs/validation/sys10-benchmark

# small smoke / hosted-CI regression (fixture is regenerated under benchmark-artifacts/)
npm run benchmark:smoke
npm run benchmark:ci

# fixture only (for inspection or reuse with --skip-fixture)
npm run benchmark:fixture -- --profile full --seed 20261222 --data-dir benchmark-data/full
```

The runner exits non-zero if `--enforce-regression` is set and a CI guard fails, or if any scenario errors. To reuse an existing fixture without regenerating, add `--skip-fixture` (the manifest must exist and match counts).

## 4 GB Windows target-PC acceptance checklist (PENDING)

1. On the confirmed shop PC (record exact CPU, RAM, HDD/SSD model, Windows build, browser/version, display scaling 125%, background processes), start from a clean checkout/package at the evidence commit and follow the reproduce commands or run the packaged app's benchmark instructions. Do not start the local Mac VM unless the owner explicitly requests it.
2. Generate/obtain the deterministic `full` fixture locally (or copy the sanitized fixture metadata only; never copy real shop data); run the full harness with the real installed browser where possible. Stop if host stability degrades.
3. Record target-PC steady/peak memory, cold/warm startup, search P95, durable 12-line bill-save P95, report latency, import/OCR peak, repeated navigation and any misses with evidence. Have the owner witness the workflow/timings (owner-witnessed record).
4. Compare against the §7 targets (≤400 MB steady, ≤600 MB peak imports/OCR, ≤200 ms search P95, ≤1 s durable ordinary bill save) and document any missed target + optimization/decision.
5. Confirm 125% scaling / compact viewport behaviour, keyboard-to-visible timing, and physical HDD/4 GB conditions; attach the report JSON/MD and hardware/OS evidence. Only then can #80's hardware gate be assessed.

