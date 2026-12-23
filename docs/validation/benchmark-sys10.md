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

`tests/unit/sys10-bench.test.ts` covers: full/ci/smoke profile constants; target vs CI budget separation and evaluation boundaries (including NaN/non-finite and overage-only); nearest-rank percentile boundaries; seeded PRNG determinism/uniformity bounds; date arithmetic; process-tree attribution (runner excluded, server+browser sum, root-server case); steady-median/overall-peak/import-OCR-peak math; path sanitization; deterministic fixture generation (same seed ⇒ same `contentHash`/counts across fresh DBs; different seed ⇒ different hash; exact smoke counts; 24 hot products; reproducible manifest; synthetic-only IDs). `tests/integration/catalog.test.ts` (MD-04) covers the product alias search semantics changed by the measured optimization.

## Latest full local run — evidence at clean code head `8aba92f` (23 Dec 2026)

**Host (NOT target hardware):** macOS `darwin 25.3.0` arm64, Apple M4, 10 logical CPUs, 16 GB RAM, Node v26.8.1, Playwright 1.64.1 Chromium headless (real process tree). Report `gitSha: 8aba92f`, `gitDirty: false`, fixture seed `20261222`, contentHash `82a4d6c4…`, DB **506.4 MB**, full profile. Timings are real observations on a shared development Mac; other project test suites may have been running. The evidence files in `docs/validation/sys10-benchmark/` are exactly this run.

| Budget metric | Observed on this host | Target | Host result (not acceptance) |
| --- | ---: | ---: | --- |
| Steady app working set (server + browser) | **627.2 MB** (server 240.7 + browser 386.4; 21 samples) | ≤ 400 MB | **OVER** numeric target (627.2 / 400) |
| Peak imports/OCR working set | **665.0 MB** = max(import 665.0, OCR 559.9) | ≤ 600 MB | **OVER** numeric target (665.0 / 600) |
| Indexed search P95 (HTTP) | **138.87 ms** (P50 103.46 · max 149.68; n=30) | ≤ 200 ms | within numeric target |
| Durable 12-line bill-save P95 | **31.72 ms** (P50 7.35 · max 31.72; n=12) | ≤ 1000 ms | within numeric target |
| Cold / warm startup to `/api/health` | **2,137.5 ms / 898.2 ms** | recorded (no fixed number) | recorded |

Hosted-CI regression guards for this run: **PASS** (steady 627.2 ≤ 1100 MB; peak 665.0 ≤ 1600 MB; search 138.87 ≤ 2500 ms; bill 31.72 ≤ 8000 ms; cold 2137.5 ≤ 30000 ms; warm 898.2 ≤ 30000 ms). **Target acceptance: `PENDING_TARGET_HARDWARE`** — a hosted/Mac pass never closes it.

Whole-app working-set phases (app = server + browser; runner excluded):

| Phase | Peak app MB | Peak server MB | Peak browser MB | Samples |
| --- | ---: | ---: | ---: | ---: |
| startup | 117.2 | 115.6 | 1.6 | 1 |
| idle-server | 152.4 | 150.9 | 1.6 | 9 |
| browser-launch | 635.3 | 247.4 | 392.4 | 14 |
| steady | 633.1 | 241.0 | 392.1 | 21 |
| search | 585.9 | 229.1 | 361.8 | 32 |
| bill-save | 542.3 | 212.3 | 330.0 | 1 |
| import | **665.0** | 334.8 | 330.2 | 90 |
| ocr | 559.9 | 313.4 | 246.6 | 7 |
| keyboard | 705.5 | 313.4 | 397.8 | 19 |
| reports | **1358.8** | 990.3 | 405.9 | 142 |
| nav | 983.3 | 445.2 | 621.7 | 75 |
| post-browser | 338.8 | 337.2 | 1.6 | 5 |

- **Overall peak across every phase: 1358.8 MB in `reports`** (server 990.3 + browser 405.9). The SYS-10 ≤600 MB comparator is specifically the imports/OCR peak; overall peak is reported separately and honestly. Reports phase also dominates overall peak (full tax/profit JSON registers).
- **Search:** P50 103.46 ms, P95 **138.87 ms**, max 149.68 ms over 30 HTTP samples across 12 terms (generic brands, broad "Synthetic", exact/partial SKU, barcode, hot products). Keyboard-to-visible in real `/billing` search: P50 8.46 ms, P95 **36.1 ms**, max 36.1 ms (n=5; untimed warm-up 850.35 ms).
- **Durable 12-line bill saves:** P50 7.35 ms, P95 **31.72 ms**, max 31.72 ms; 12 real `POST /api/sales` calls; WAL + `synchronous=FULL` unchanged (`harnessChangedPragmas:false`); each timed request returns after durable COMMIT.
- **Reports (HTTP, JSON read fully):** dashboard P50 292.38 / P95 301.2 ms (10.6 KB); sales 235.44 / 257.93 ms (9.4 KB); tax 930.85 / 935.47 ms (**53.77 MB**); profit 1564.98 / 1914.32 ms (**27.18 MB**); abc 1715.11 / 1874.86 ms (7.21 MB) — 30-day sales/tax/profit and 91-day ABC windows.
- **Import peak:** 2,000-row product XLSX through `POST /api/imports` in 8.59 s (2,342,895-byte workbook, status 200, staged, then cancelled); peak 665.0 MB. **OCR peak:** repository synthetic image through real desktop job queue, 229.2 ms, completed; peak 559.9 MB.
- **Repeated navigation:** 36 navigations = 2 cycles × 3 viewports (1366×768, 1024×768, 1093×614) × 6 routes; P50 165.66 ms, P95 **380.8 ms**, max 455.92 ms; page errors 0, console errors 0, horizontal-overflow samples 0/36. Route P50s: `/` 153.99, `/billing` 265.26, `/catalogue` 145.39, `/invoices` 145.98, `/reports` 150.59, `/customers` 289.18 ms.
- **Run-to-run variance on the shared Mac (same fixture/code family, same day):** an earlier full run observed steady 653.8 MB, imports/OCR 777.3 MB, search P95 114.97 ms, bill P95 13.29 ms, cold/warm 1,368/726 ms, overall peak 1,412.2 MB (nav). The committed evidence is the clean-head run above; neither run is cherry-picked and neither is target-PC acceptance. Variance reinforces that target numbers must come from the controlled target-PC run.

**Missed-target decision/optimisation record (per SYS-10 “document any missed target and optimization/decision”):**
- We do **not** lower SQLite durability, shrink the fixture, exclude the browser from import/OCR, or substitute synthetic numbers to meet the 400/600 MB targets.
- **Steady (627 MB vs 400):** browser is 386 MB (62%), server 241 MB. This is a risk for the 4 GB target PC, not proof of failure there (different browser/OS memory behaviour). Candidate actions if the target-PC run confirms a miss: reduce server idle baseline by lazy-loading heavy route/service modules; trim browser renderer retention/unbounded lists; evaluate a WebView2/Tauri shell only if a real target-PC run justifies revisiting the architecture decision (Electron/Tauri trade-offs in `ARCHITECTURE.md`). No stack change is made from a Mac-only observation.
- **Peak imports/OCR (665 MB vs 600):** import adds ~118 MB server heap over steady (XLSX 2,000 rows staged in memory); OCR adds ~73 MB. Candidate actions: chunk/stream XLSX parsing, lower OCR fallback memory; verify on target PC first.
- **Report-phase peak 1,358.8 MB / 53.8 MB tax JSON / 27.2 MB profit JSON:** the highest memory phase and the clearest follow-up: bounded/paginated report data for screen use and streaming CSV/XLSX export, instead of materialising full-period JSON registers in the UI/API. Not changed in this slice; reported openly.
- **Search (within 200 ms on Mac):** the alias query rewrite in `catalog.ts` removed a ~19 s correlated-EXISTS bottleneck; measured P95 remains 115–139 ms across two full local runs. Watch on target hardware (4 GB/HDD may be slower) and consider further query/index work if it regresses.

## Measured bottlenecks & optimizations (from the full local run)

1. **Product search alias query (fixed).** The full fixture exposed a correlated `EXISTS` over `product_aliases` evaluated per candidate product: alias-heavy searches took ~19 s. `src/server/services/catalog.ts` now uses an uncorrelated `p.id IN (SELECT a.product_id … WHERE a.store_id = ? AND lower(a.alias) LIKE ?)` subquery, allowing SQLite to materialise matching IDs once via `product_aliases(store_id, alias)` and probe by product id (~20 ms, same semantics). No schema change. Measured search P95 is reported in the latest run below; all MD-04 alias tests pass.
2. **Report-phase memory (open, documented).** Full 30-day tax/profit JSON registers are 53.8 MB / 27.2 MB; the report phase is the highest overall working-set phase in the full run (1,358.8 MB app, server 990.3 MB). The ≤600 MB budget is specifically the imports/OCR comparator; overall peak is reported separately. Next optimisation candidate: bounded/paginated report exports and/or streaming CSV/XLSX instead of materialising full JSON registers for the UI. Not silently hidden or excluded from the report.
3. **Steady footprint (open risk for target PC).** Node server + headless Chromium measured 627.2 MB steady (server 240.7 + browser 386.4) and exceeded the 400 MB steady target on the full Mac run, with the browser the majority; imports/OCR peak was 665.0 MB vs the 600 MB target. The architecture chose the local installed-browser + single Node process over Electron/Tauri (installer/runtime trade-offs recorded in `docs/architecture/ARCHITECTURE.md`); this measurement is a risk to verify on the real 4 GB Windows browser and revisit if the target run misses. CI or Mac values cannot decide that.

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

