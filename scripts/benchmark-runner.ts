#!/usr/bin/env tsx
/**
 * SYS-10 (#80) — end-to-end performance benchmark runner.
 *
 * Runs the real built server (`dist/server.mjs`) against a deterministic synthetic fixture and a
 * real Playwright Chromium browser, measuring:
 *   - cold and warm server startup to /api/health;
 *   - whole-app working set = Node server process tree + Chromium process tree (sampled OS RSS /
 *     Windows WorkingSetSize; the harness Node process is excluded);
 *   - indexed search P95 over HTTP and keyboard-to-visible-result in the real billing search;
 *   - durable 12-line bill save P95 through POST /api/sales with default WAL+synchronous=FULL
 *     (the harness never changes SQLite pragmas; quotes are untimed, saves are timed);
 *   - dashboard + sales/tax/profit/ABC report latency;
 *   - large opening-import staging peak and desktop-OCR job peak;
 *   - repeated navigation across real pages at 1366×768, 1024×768 and 1093×614 (125%-equivalent).
 *
 * Honest reporting: the 4 GB x64/HDD Windows target budget is evaluated numerically on this host
 * but acceptance stays PENDING_TARGET_HARDWARE. Hosted Windows runner measurements are regression
 * evidence only. No synthetic timing numbers are invented; every sample is recorded.
 *
 * Usage:
 *   npx tsx scripts/benchmark-runner.ts [--profile full|ci|smoke] [--seed N]
 *      [--data-dir DIR] [--out-dir DIR] [--skip-fixture] [--enforce-regression]
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { cpus, arch, platform, release, totalmem } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { chromium } from 'playwright'
import * as XLSX from 'xlsx'
import { IMPORT_TEMPLATES } from '../src/server/services/imports'
import {
  BENCHMARK_PROFILES,
  addDaysIso,
  displayPath,
  evaluateBudgets,
  formatDurationMs,
  redactPaths,
  percentile,
  round,
  summarize,
  summarizeMemory,
  type BenchmarkProfileName,
  type BudgetEvaluation,
  type BudgetObserved,
  type MemoryStats,
  type StatSummary,
} from './benchmark-lib'
import { MemorySampler } from './benchmark-processes'
import { generateBenchmarkFixture, readFixtureManifest, type FixtureManifest } from './benchmark-fixture'

const sleep = (ms: number): Promise<void> => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
const nowIso = (): string => new Date().toISOString()

interface CliOptions {
  profile: BenchmarkProfileName
  seed: number
  dataDir: string
  outDir: string
  skipFixture: boolean
  enforceRegression: boolean
}

function parseArgs(argv: string[]): CliOptions {
  let profile: BenchmarkProfileName = 'full'
  let seed = 20261222
  let dataDir: string | undefined
  let outDir = 'docs/validation/sys10-benchmark'
  let skipFixture = false
  let enforceRegression = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = (): string => {
      const value = argv[++i]
      if (value === undefined) throw new Error(`Missing value for ${arg}`)
      return value
    }
    if (arg === '--profile') profile = next() as BenchmarkProfileName
    else if (arg === '--seed') seed = Number(next())
    else if (arg === '--data-dir') dataDir = next()
    else if (arg === '--out-dir') outDir = next()
    else if (arg === '--skip-fixture') skipFixture = true
    else if (arg === '--enforce-regression') enforceRegression = true
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: npx tsx scripts/benchmark-runner.ts [--profile full|ci|smoke] [--seed N] [--data-dir DIR] [--out-dir DIR] [--skip-fixture] [--enforce-regression]')
      process.exit(0)
    } else throw new Error(`Unknown argument: ${arg}`)
  }
  if (!BENCHMARK_PROFILES[profile]) throw new Error(`Unknown profile ${profile}`)
  return { profile, seed, dataDir: resolve(dataDir ?? join(process.cwd(), 'benchmark-data', profile)), outDir: resolve(outDir), skipFixture, enforceRegression }
}

async function freePort(): Promise<number> {
  return await new Promise((resolvePort, rejectPort) => {
    const srv = createServer()
    srv.once('error', rejectPort)
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address()
      const port = typeof address === 'object' && address ? address.port : 0
      srv.close(() => resolvePort(port))
    })
  })
}

interface ApiSession {
  baseUrl: string
  cookie: string
  csrf: string
  userId: string
}

async function login(baseUrl: string, username = 'owner', password = 'Owner#2026'): Promise<ApiSession> {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
    signal: AbortSignal.timeout(15000),
  })
  if (response.status !== 200) throw new Error(`Login failed: ${response.status} ${await response.text()}`)
  const cookie = response.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ')
  const json = (await response.json()) as { csrfToken: string; user: { id: string } }
  return { baseUrl, cookie, csrf: json.csrfToken, userId: json.user.id }
}

interface TimedResponse {
  status: number
  ms: number
  bytes: number
  json: any
  text: string
}

async function timedRequest(
  session: ApiSession,
  path: string,
  init: { method?: 'GET' | 'POST'; body?: unknown; timeoutMs?: number; keepText?: boolean } = {},
): Promise<TimedResponse> {
  const started = performance.now()
  const headers: Record<string, string> = { Cookie: session.cookie, Accept: 'application/json' }
  if (init.method && init.method !== 'GET') {
    headers['Content-Type'] = 'application/json'
    headers['X-CSRF-Token'] = session.csrf
  }
  const response = await fetch(`${session.baseUrl}${path}`, {
    method: init.method ?? 'GET',
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: AbortSignal.timeout(init.timeoutMs ?? 180000),
  })
  const text = await response.text()
  const ms = performance.now() - started
  let json: any = null
  if (text && text.length <= 2_500_000) {
    try {
      json = JSON.parse(text)
    } catch {
      /* non-JSON body; only status/bytes matter */
    }
  }
  return { status: response.status, ms, bytes: Buffer.byteLength(text), json, text: init.keepText ? text : '' }
}

function expectOk(response: TimedResponse, label: string): any {
  if (response.status < 200 || response.status >= 300) throw new Error(`${label} failed (${response.status}): ${response.text.slice(0, 400)}`)
  return response.json
}

async function findServerScript(): Promise<string> {
  const candidates = [join(process.cwd(), 'dist', 'server.mjs'), join(process.cwd(), 'dist', 'server.js')]
  for (const candidate of candidates) if (existsSync(candidate)) return candidate
  throw new Error('Built server not found. Run `npm run build` before the benchmark runner.')
}

interface ServerHandle {
  child: ChildProcess
  logs: string[]
  script: string
  port: number
  baseUrl: string
  healthMs: number
}

async function startServer(script: string, dataDir: string, port: number, phaseLabel: string): Promise<ServerHandle> {
  const logs: string[] = []
  const started = performance.now()
  const child = spawn(process.execPath, [script], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PHARMACY_PORT: String(port),
      PHARMACY_HOST: '127.0.0.1',
      PHARMACY_DATA_DIR: dataDir,
      PHARMACY_SEED_DEMO: '0',
      NODE_ENV: 'production',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  child.stdout?.on('data', (chunk) => logs.push(String(chunk)))
  child.stderr?.on('data', (chunk) => logs.push(String(chunk)))
  const baseUrl = `http://127.0.0.1:${port}`
  const deadline = Date.now() + 60000
  let healthMs = 0
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Server ${phaseLabel} exited early (${child.exitCode}):\n${logs.join('').slice(-2000)}`)
    try {
      const response = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(1000) })
      if (response.ok) {
        healthMs = performance.now() - started
        return { child, logs, script, port, baseUrl, healthMs }
      }
    } catch {
      /* not ready yet */
    }
    await sleep(40)
  }
  try {
    child.kill()
  } catch {
    /* ignore */
  }
  throw new Error(`Server did not become healthy within 60s (${phaseLabel}):\n${logs.join('').slice(-2000)}`)
}

async function stopServer(handle: ServerHandle | null): Promise<void> {
  if (!handle || handle.child.exitCode !== null) return
  const exited = new Promise<void>((resolveExit) => {
    handle.child.once('exit', () => resolveExit())
  })
  try {
    handle.child.kill()
  } catch {
    /* ignore */
  }
  await Promise.race([exited, sleep(6000)])
  if (handle.child.exitCode === null) {
    try {
      handle.child.kill('SIGKILL')
    } catch {
      /* ignore */
    }
  }
}

function gitValue(args: string[]): string | null {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim()
  } catch {
    return null
  }
}

function buildImportWorkbook(rows: number, seed: number): { buffer: Buffer; rowCount: number } {
  const columns = IMPORT_TEMPLATES.products.columns
  const header = columns.map((column) => column.label)
  const data: unknown[][] = [header]
  for (let i = 0; i < rows; i++) {
    const sourceId = `SYS10-IMP-${String(seed).slice(-4)}-${String(i + 1).padStart(5, '0')}`
    const skuCode = `BENCH-IMP-${String(i + 1).padStart(5, '0')}`
    const example: Record<string, string | number> = {
      sourceId,
      skuCode,
      name: `SYS10 Imported ${String(i + 1).padStart(4, '0')}`,
      brand: 'Synthetic Labs',
      genericName: 'Synthetic active ingredient',
      composition: 'Synthetic active ingredient:10 mg',
      strength: '10 mg',
      dosageForm: 'Tablet',
      route: 'Oral',
      releaseType: 'Immediate',
      manufacturer: 'Synthetic Labs Pvt Ltd',
      packSizeBase: 10,
      packLabel: 'Strip of 10 tablets',
      baseUnitLabel: 'tablet',
      boxesPerCase: 10,
      barcode: '',
      category: 'Benchmark',
      defaultRack: 'Z-01',
      splittable: 'Yes',
      hsn: '30049099',
      gstRateBp: '12',
      taxInclusive: 'Yes',
      schedule: 'otc',
      prescriptionRequired: 'No',
      classificationVerified: 'Yes',
      classificationSource: 'Synthetic SYS-10 benchmark import',
      storageClass: 'room',
      aliases: '',
    }
    data.push(columns.map((column) => example[column.key] ?? ''))
  }
  const workbook = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(data), 'Data')
  const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer
  return { buffer, rowCount: rows }
}

const NAV_ROUTES: Array<{ route: string; label: string }> = [
  { route: '/', label: 'overview' },
  { route: '/billing', label: 'billing' },
  { route: '/catalogue', label: 'catalogue' },
  { route: '/invoices', label: 'invoices' },
  { route: '/reports', label: 'reports' },
  { route: '/customers', label: 'customers' },
]
const NAV_VIEWPORTS = [
  { width: 1366, height: 768, label: '1366x768' },
  { width: 1024, height: 768, label: '1024x768' },
  { width: 1093, height: 614, label: '1093x614' },
]

export interface BenchmarkReport {
  schemaVersion: number
  tool: string
  generatedAt: string
  startedAt: string
  finishedAt: string
  durationMs: number
  profile: BenchmarkProfileName
  seed: number
  targetAcceptance: 'PENDING_TARGET_HARDWARE'
  host: Record<string, unknown>
  ci: Record<string, unknown>
  fixture: Record<string, unknown>
  method: Record<string, unknown>
  results: {
    startup: { coldMs: number; warmMs: number; healthMs: number; script: string }
    memory: MemoryStats
    search: { summary: StatSummary; samples: Array<{ term: string; ms: number; status: number; total: number | null; bytes: number }> }
    keyboard: { summary: StatSummary; warmupMs: number; samples: Array<{ query: string; ms: number }> }
    bills: {
      summary: StatSummary
      samples: Array<{ ms: number; status: number; invoiceNo: string | null; totalPaise: number | null; lines: number }>
      durability: Record<string, unknown>
    }
    reports: { endpoints: Record<string, { summary: StatSummary; bytes: number; status: number; samples: number[] }>; maxMs: number }
    import: { rows: number; requestMs: number; bytes: number; status: number; batchStatus: string | null; cancelled: boolean; peakDuringPhaseMb: number }
    ocr: { iterations: number; elapsedMs: number[]; status: string[]; file: string; peakDuringPhaseMb: number }
    nav: {
      summary: StatSummary
      byRoute: Record<string, StatSummary>
      viewports: string[]
      cycles: number
      samples: Array<{ route: string; viewport: string; ms: number; domNodes: number | null; jsHeapMb: number | null; horizontalOverflow: boolean }>
      pageErrors: string[]
      consoleErrors: string[]
    }
  }
  budgets: BudgetEvaluation & { observed: BudgetObserved }
  limitations: string[]
  notes: string[]
}

async function runBenchmark(options: CliOptions): Promise<BenchmarkReport> {
  const startedAt = nowIso()
  const started = performance.now()
  const profile = BENCHMARK_PROFILES[options.profile]
  const outDir = options.outDir
  mkdirSync(outDir, { recursive: true })
  let manifest: FixtureManifest
  if (options.skipFixture) {
    manifest = readFixtureManifest(options.dataDir)
  } else {
    manifest = generateBenchmarkFixture({ profile: options.profile, seed: options.seed, dataDir: options.dataDir, quiet: true })
  }
  console.log(`[sys10-bench] fixture ready: ${manifest.counts.skus} SKUs / ${manifest.counts.lots} lots / ${manifest.counts.invoices} invoices (${manifest.counts.denseBills} dense 12-line B2B) · DB ${(manifest.dbSizeBytes / 1048576).toFixed(1)} MB`)
  const script = await findServerScript()
  const port = await freePort()
  const serverLogs: string[] = []
  let server: ServerHandle | null = null
  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null
  let sampler: MemorySampler | null = null
  const pageErrors: string[] = []
  const consoleErrors: string[] = []
  try {
    // ── 1. cold server start ────────────────────────────────────────────────
    server = await startServer(script, options.dataDir, port, 'cold start')
    serverLogs.push(...server.logs)
    const coldMs = server.healthMs
    sampler = new MemorySampler(process.pid, server.child.pid ?? 0)
    sampler.start()
    console.log(`[sys10-bench] cold server start: ${formatDurationMs(coldMs)}`)
    sampler.setPhase('idle-server')
    await sleep(700)
    let session = await login(server.baseUrl)
    // warm the API & DB page cache with one untimed search
    await timedRequest(session, '/api/products?q=Synthetic&limit=20')
    await sleep(150)

    // ── 2. browser + steady working set ────────────────────────────────────
    sampler.setPhase('browser-launch')
    const browserStarted = performance.now()
      browser = await chromium.launch({ headless: true })
      const browserLaunchMs = performance.now() - browserStarted
      const context = await browser.newContext({ viewport: { width: 1366, height: 768 } })
      const page = await context.newPage()
      // Empty-browser/empty-page floor: a real browser process tree on about:blank + idle server, before any app JS
      // runs. This is an observational phase (never substituted for steady/import/OCR measurements) so residual
      // target gaps can be attributed to the browser floor rather than to app code.
      sampler.setPhase('browser-floor')
      await sleep(1200)
      page.on('pageerror', (error) => pageErrors.push(String(error).slice(0, 500)))
      page.on('console', (message) => {
        if (message.type() === 'error') consoleErrors.push(message.text().slice(0, 500))
      })
      await page.goto(`${server.baseUrl}/login`, { waitUntil: 'domcontentloaded', timeout: 60000 })
      await page.locator('input[name="username"]').fill('owner')
      await page.locator('input[name="password"]').fill('Owner#2026')
      await page.getByRole('button', { name: /Sign in to workspace/ }).click()
      await page.locator('.app-shell').waitFor({ state: 'visible', timeout: 60000 })
      await page.locator('.dashboard-page').waitFor({ state: 'visible', timeout: 60000 })
      await page.waitForTimeout(600)
      sampler.setPhase('steady')
      await sleep(2200)
      const steadySnapshotBefore = sampler.getPerPhase().steady?.length ?? 0
      console.log(`[sys10-bench] browser ready (launch ${formatDurationMs(browserLaunchMs)}); steady samples=${steadySnapshotBefore}`)

      // ── 3. indexed search P95 (HTTP) ────────────────────────────────────
      sampler.setPhase('search')
      const searchSamples: BenchmarkReport['results']['search']['samples'] = []
      for (let i = 0; i < profile.searchSamples; i++) {
        const term = manifest.searchTerms[i % manifest.searchTerms.length]
        const response = await timedRequest(session, `/api/products?q=${encodeURIComponent(term)}&limit=20`, { timeoutMs: 60000 })
        expectOk(response, `search ${term}`)
        searchSamples.push({ term, ms: round(response.ms, 2), status: response.status, total: response.json?.total ?? null, bytes: response.bytes })
      }
      const searchSummary = summarize(searchSamples.map((sample) => sample.ms))
      console.log(`[sys10-bench] search HTTP P95 ${searchSummary.p95} ms (${searchSamples.length} samples)`)

      // ── 4. durable 12-line bill save P95 ────────────────────────────────
      sampler.setPhase('bill-save')
      const hot = manifest.hotProducts
      const billSamples: BenchmarkReport['results']['bills']['samples'] = []
      const runId = `${Date.now().toString(36)}-${profile.name}`
      for (let i = 0; i < profile.billSamples; i++) {
        const items = Array.from({ length: 12 }, (_, k) => {
          const product = hot[(i * 12 + k) % hot.length]
          return { productId: product.id, unitCode: 'pack', qtyUnits: 1 }
        })
        // Quote is untimed: we time the durable bill posting only (same request the UI sends after quote).
        const quote = await timedRequest(session, '/api/sales/quote', { method: 'POST', body: { items }, timeoutMs: 60000 })
        const quoteBody = expectOk(quote, 'bill quote')
        const total = Number(quoteBody?.totals?.totalPaise)
        if (!Number.isFinite(total)) throw new Error(`Quote returned no totalPaise: ${quote.text.slice(0, 300)}`)
        const save = await timedRequest(session, '/api/sales', {
          method: 'POST',
          body: {
            idempotencyKey: `sys10-bench-${runId}-${i}`,
            items,
            tenders: [{ mode: 'cash', amountPaise: total, tenderedPaise: total }],
          },
          timeoutMs: 120000,
        })
        const body = save.status >= 200 && save.status < 300 ? save.json : null
        if (!body || body?.sale?.status !== 'posted') throw new Error(`Bill save ${i} failed (${save.status}): ${save.text.slice(0, 500)}`)
        billSamples.push({ ms: round(save.ms, 2), status: save.status, invoiceNo: body.sale.invoiceNo ?? null, totalPaise: total, lines: 12 })
      }
      const billSummary = summarize(billSamples.map((sample) => sample.ms))
      console.log(`[sys10-bench] durable 12-line bill save P95 ${billSummary.p95} ms (${billSamples.length} samples)`)

      // ── 5. large opening-import staging peak ────────────────────────────
      sampler.setPhase('import')
      const importWorkbook = buildImportWorkbook(profile.importRows, options.seed)
      sampler.sampleNow()
      const importRes = await timedRequest(session, '/api/imports', {
        method: 'POST',
        body: {
          files: [{ dataset: 'products', filename: 'sys10-benchmark-products.xlsx', contentBase64: importWorkbook.buffer.toString('base64') }],
          sourceLabel: 'Synthetic SYS-10 benchmark import',
          notes: 'Synthetic performance fixture import; cancelled after staging.',
        },
        timeoutMs: 180000,
      })
      sampler.sampleNow()
      const importBody = expectOk(importRes, 'import staging')
      const importBatch = importBody?.batch ?? importBody
      const importBatchId = importBatch?.id as string | undefined
      let importCancelled = false
      if (importBatchId) {
        const cancel = await timedRequest(session, `/api/imports/${importBatchId}/cancel`, { method: 'POST', body: { reason: 'SYS-10 benchmark cleanup' }, timeoutMs: 60000 })
        importCancelled = cancel.status >= 200 && cancel.status < 300
      }
      await sleep(300)
      const importPeak = Math.max(0, ...(sampler.getPerPhase().import ?? []).map((sample) => sample.appRssMb))
      console.log(`[sys10-bench] import staging: ${profile.importRows} rows in ${formatDurationMs(importRes.ms)}, peak ${importPeak} MB, cancelled=${importCancelled}`)

      // ── 6. desktop OCR job peak ─────────────────────────────────────────
      sampler.setPhase('ocr')
      const ocrFixture = join(process.cwd(), 'tests/fixtures/desktop-ocr/synthetic-a.jpg')
      const ocrBase64 = readFileSync(ocrFixture).toString('base64')
      const ocrElapsed: number[] = []
      const ocrStatuses: string[] = []
      for (let run = 0; run < Math.max(1, profile.ocrRuns); run++) {
        const t0 = performance.now()
        sampler.sampleNow()
        const created = await timedRequest(session, '/api/ocr/desktop/jobs', {
          method: 'POST',
          body: { filename: 'synthetic-a.jpg', mime: 'image/jpeg', contentBase64: ocrBase64, mode: 'auto' },
          timeoutMs: 60000,
        })
        const createdBody = expectOk(created, 'OCR job create')
        const jobId = (createdBody?.job?.id ?? createdBody?.id) as string | undefined
        if (!jobId) throw new Error(`OCR job create returned no id: ${created.text.slice(0, 300)}`)
        let jobStatus = 'unknown'
        loop: for (let poll = 0; poll < 600; poll++) {
          await sleep(150)
          const fetched = await timedRequest(session, `/api/ocr/desktop/jobs/${jobId}`, { timeoutMs: 30000 })
          const body = expectOk(fetched, 'OCR job poll')
          jobStatus = String(body?.job?.status ?? body?.status ?? 'unknown')
          if (jobStatus === 'completed' || jobStatus === 'failed' || jobStatus === 'cancelled') break loop
        }
        ocrElapsed.push(round(performance.now() - t0, 1))
        ocrStatuses.push(jobStatus)
        sampler.sampleNow()
        if (jobStatus !== 'completed') throw new Error(`OCR job ${jobId} did not complete (status=${jobStatus})`)
      }
      await sleep(300)
      const ocrPeak = Math.max(0, ...(sampler.getPerPhase().ocr ?? []).map((sample) => sample.appRssMb))
      console.log(`[sys10-bench] OCR: ${ocrElapsed.join(', ')} ms; peak ${ocrPeak} MB`)

      // ── 7. keyboard-to-visible-result in real billing search ────────────
      sampler.setPhase('keyboard')
      await page.setViewportSize({ width: 1366, height: 768 })
      await page.goto(`${server.baseUrl}/billing`, { waitUntil: 'domcontentloaded', timeout: 60000 })
      await page.locator('.page-head').waitFor({ state: 'visible', timeout: 60000 })
      const searchInput = page.getByLabel('Search products')
      await searchInput.waitFor({ state: 'visible', timeout: 30000 })
      // One untimed warm-up lookup (first interaction loads lookup data/debounce); reported separately.
      const warmStart = performance.now()
      await searchInput.fill('Synthetic')
      await page.getByTestId('product-result').first().waitFor({ state: 'visible', timeout: 30000 })
      const keyboardWarmupMs = round(performance.now() - warmStart, 2)
      await searchInput.fill('')
      await page.waitForTimeout(150)
      const keyboardSamples: Array<{ query: string; ms: number }> = []
      for (const query of manifest.keyboardQueries) {
        const t0 = performance.now()
        await searchInput.fill(query)
        await page.getByTestId('product-result').first().waitFor({ state: 'visible', timeout: 30000 })
        keyboardSamples.push({ query, ms: round(performance.now() - t0, 2) })
        await searchInput.fill('')
        await page.waitForTimeout(120)
      }
      const keyboardSummary = summarize(keyboardSamples.map((sample) => sample.ms))
      console.log(`[sys10-bench] keyboard-to-visible P95 ${keyboardSummary.p95} ms`)

      // ── 8. dashboard + report latency ────────────────────────────────────
      sampler.setPhase('reports')
      const from30 = addDaysIso(manifest.businessDate, -30)
      const from91 = manifest.dateRange.from
      const reportEndpoints: Array<{ id: string; path: string }> = [
        { id: 'dashboard', path: `/api/reports/dashboard?date=${manifest.businessDate}` },
        { id: 'sales', path: `/api/reports/sales?from=${from30}&to=${manifest.businessDate}` },
        { id: 'tax', path: `/api/reports/tax?from=${from30}&to=${manifest.businessDate}&format=json` },
        { id: 'profit', path: `/api/reports/profit?from=${from30}&to=${manifest.businessDate}&format=json` },
        { id: 'abc', path: `/api/reports/abc?from=${from91}&to=${manifest.businessDate}` },
      ]
      const reportResults: BenchmarkReport['results']['reports']['endpoints'] = {}
      for (const endpoint of reportEndpoints) {
        const samples: number[] = []
        let bytes = 0
        let status = 0
        for (let i = 0; i < profile.reportIterations; i++) {
          const response = await timedRequest(session, endpoint.path, { timeoutMs: 180000 })
          if (response.status !== 200) throw new Error(`Report ${endpoint.id} failed (${response.status}): ${response.text.slice(0, 300)}`)
          samples.push(round(response.ms, 2))
          bytes = response.bytes
          status = response.status
        }
        reportResults[endpoint.id] = { summary: summarize(samples), bytes, status, samples }
      }
      console.log(`[sys10-bench] reports: ${Object.entries(reportResults).map(([id, value]) => `${id} ${value.summary.p50}ms`).join(', ')}`)

      // ── 9. repeated navigation across viewports ─────────────────────────
      sampler.setPhase('nav')
      const navSamples: BenchmarkReport['results']['nav']['samples'] = []
      for (let cycle = 0; cycle < profile.navCycles; cycle++) {
        for (const viewport of NAV_VIEWPORTS) {
          await page.setViewportSize({ width: viewport.width, height: viewport.height })
          for (const target of NAV_ROUTES) {
            const t0 = performance.now()
            await page.goto(`${server.baseUrl}${target.route}`, { waitUntil: 'domcontentloaded', timeout: 60000 })
            await page.locator(target.route === '/' ? '.dashboard-page' : '.page-head').first().waitFor({ state: 'visible', timeout: 60000 })
            await page.waitForTimeout(120)
            const ms = performance.now() - t0
            const metrics = await page.evaluate(() => {
              const perfMemory = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory
              return {
                domNodes: document.getElementsByTagName('*').length,
                jsHeapMb: perfMemory ? perfMemory.usedJSHeapSize / 1048576 : null,
                horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
              }
            })
            navSamples.push({ route: target.route, viewport: viewport.label, ms: round(ms, 2), domNodes: metrics.domNodes, jsHeapMb: metrics.jsHeapMb === null ? null : round(metrics.jsHeapMb, 1), horizontalOverflow: metrics.horizontalOverflow })
          }
        }
      }
      const navSummary = summarize(navSamples.map((sample) => sample.ms))
      const navByRoute: Record<string, StatSummary> = {}
      for (const target of NAV_ROUTES) navByRoute[target.route] = summarize(navSamples.filter((sample) => sample.route === target.route).map((sample) => sample.ms))
      console.log(`[sys10-bench] repeated nav: ${navSamples.length} navigations, median ${navSummary.p50} ms, max ${navSummary.max} ms`)

      await context.close()
      await browser.close()
      browser = null
      sampler.setPhase('post-browser')
      await sleep(500)

    // ── 10. warm server restart (same data dir; OS/DB cache warm) ──────────
    sampler.stop()
    const coldHandle = server
    await stopServer(coldHandle)
    serverLogs.push(...coldHandle.logs)
    await sleep(250)
    server = await startServer(script, options.dataDir, port, 'warm start')
    const warmMs = server.healthMs
    serverLogs.push(...server.logs)
    const warmSession = await login(server.baseUrl)
    const warmHealth = await timedRequest(warmSession, '/api/products?q=SYN-00001&limit=5', { timeoutMs: 30000 })
    expectOk(warmHealth, 'warm health probe')
    console.log(`[sys10-bench] warm server start: ${formatDurationMs(warmMs)}`)

    const memoryBase = summarizeMemory(sampler.getPerPhase())
    // SYS-10 budget wording: "≤600 MB peak imports/OCR" — use the worst of the measured import and OCR
    // phases for the target check; the overall peak across every phase (incl. repeated navigation) is
    // reported separately and honestly in the memory section.
    const importOcrPeak = round(Math.max(importPeak, ocrPeak), 1)
    const memory: MemoryStats = { ...memoryBase, overallPeakRssMb: memoryBase.peak.appRssMb, importOcrPeakRssMb: importOcrPeak }
    const searchP95 = searchSummary.p95
    const billP95 = billSummary.p95
    const observed: BudgetObserved = {
      steadyRssMb: memory.steady.appRssMb,
      peakRssMb: importOcrPeak,
      searchP95Ms: searchP95,
      billSaveP95Ms: billP95,
      coldStartupMs: round(coldMs, 1),
      warmStartupMs: round(warmMs, 1),
    }
    const budgets = { ...evaluateBudgets(observed), observed }
    const finishedAt = nowIso()
    const finished = performance.now()

    const gitSha = process.env.GITHUB_SHA ?? gitValue(['rev-parse', 'HEAD'])
    const gitBranch = gitValue(['rev-parse', '--abbrev-ref', 'HEAD'])
    // Tracked-file changes only, excluding the generated evidence directory itself (so a clean code head running
    // this harness and overwriting its own report/evidence still reports gitDirty=false).
    const outRel = relative(process.cwd(), options.outDir)
    const statusArgs = ['status', '--porcelain', '--untracked-files=no']
    if (outRel && !outRel.startsWith('..') && !outRel.startsWith('/')) statusArgs.push('--', '.', `:(exclude)${outRel.replace(/\\/g, '/')}`)
    const gitDirty = gitValue(statusArgs)
    const ci = process.env.GITHUB_ACTIONS
      ? {
          githubActions: true,
          workflow: process.env.GITHUB_WORKFLOW ?? null,
          runId: process.env.GITHUB_RUN_ID ?? null,
          runAttempt: process.env.GITHUB_RUN_ATTEMPT ?? null,
          job: process.env.GITHUB_JOB ?? null,
          ref: process.env.GITHUB_REF ?? null,
          sha: process.env.GITHUB_SHA ?? null,
          runnerName: process.env.RUNNER_NAME ?? null,
          runnerOs: process.env.RUNNER_OS ?? null,
          runnerArch: process.env.RUNNER_ARCH ?? null,
          serverUrl: process.env.GITHUB_SERVER_URL ?? null,
          repository: process.env.GITHUB_REPOSITORY ?? null,
          runUrl: process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY && process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : null,
        }
      : { githubActions: false }

    const report: BenchmarkReport = {
      schemaVersion: 1,
      tool: 'scripts/benchmark-runner.ts (SYS-10 #80)',
      generatedAt: finishedAt,
      startedAt,
      finishedAt,
      durationMs: round(finished - started, 1),
      profile: options.profile,
      seed: options.seed,
      targetAcceptance: 'PENDING_TARGET_HARDWARE',
      host: {
        platform: platform(),
        release: release(),
        arch: arch(),
        cpu: cpus()[0]?.model ?? 'unknown',
        logicalCpus: cpus().length,
        totalMemoryMb: round(totalmem() / 1048576, 0),
        node: process.version,
        playwright: 'playwright 1.64.1 (chromium headless; real browser process tree)',
        browserExecutable: 'Playwright-bundled Chromium for Testing (local cache path omitted)',
        gitSha,
        gitBranch,
        gitDirty: gitDirty ? true : false,
        gitDirtyScope: 'tracked files only (generated/untracked report artifacts ignored)',
        processArch: process.arch,
        isLikelyTargetHardware: false,
        targetHardwareNote: 'macOS development host / windows-latest hosted runner — NOT the representative 4 GB x64/HDD Windows PC; target budgets remain PENDING.',
      },
      ci,
      fixture: {
        profile: manifest.profile,
        seed: manifest.seed,
        contentHash: manifest.contentHash,
        dbSizeBytes: manifest.dbSizeBytes,
        dbSizeMb: round(manifest.dbSizeBytes / 1048576, 1),
        counts: manifest.counts,
        dateRange: manifest.dateRange,
        businessDate: manifest.businessDate,
        dataDir: displayPath(manifest.dataDir),
        hotProducts: manifest.hotProducts.length,
        searchTerms: manifest.searchTerms,
        keyboardQueries: manifest.keyboardQueries,
        notes: manifest.notes,
      },
      method: {
        serverCommand: `node ${displayPath(script)}`,
        dataDir: displayPath(options.dataDir),
        durableSqliteSettings: {
          journalMode: 'wal',
          synchronous: 'FULL',
          source: 'src/server/db.ts (openDatabase) — unchanged by the harness; no PRAGMA is issued by the runner/fixture',
          harnessModifiedPragmas: false,
        },
        search: { endpoint: 'GET /api/products?q=<term>&limit=20', samples: profile.searchSamples, terms: manifest.searchTerms, percentile: 'nearest-rank' },
        bills: { endpoint: 'POST /api/sales', lines: 12, quoteUntimed: true, tender: 'cash = quote total', idempotencyKey: 'unique per bill', samples: profile.billSamples },
        reports: { endpoints: reportEndpoints.map((e) => e.path), iterations: profile.reportIterations, note: 'JSON responses read in full over localhost; large tax/profit payloads are validated by status+bytes only.' },
        memory: { server: 'Node server process tree RSS (ps rss on POSIX; Win32_Process WorkingSetSize on Windows)', browser: 'Chromium process tree (POSIX descendants of runner minus server tree; Windows Chromium-family working sets)', sampledEveryMs: process.platform === 'win32' ? 450 : 100, harnessExcludedFromAppFootprint: true, steadyWindowMs: 2200, targetPeakDefinition: 'max(import phase peak, OCR phase peak) per SYS-10 wording; overall peak across all phases is reported separately in results.memory.overallPeakRssMb', browserFloor: 'observational phase: about:blank + idle server before any app JS, to attribute residual gaps to the browser floor; never used as steady/import/OCR measurement' },
        nav: { routes: NAV_ROUTES.map((r) => r.route), viewports: NAV_VIEWPORTS.map((v) => v.label), cycles: profile.navCycles, readySelector: '.page-head / .dashboard-page visible (+120ms settle)', note: '1093×614 approximates a 1366×768 display at 125% Windows scaling; actual 125% rendering and physical HDD/4GB PC remain pending.' },
        timestamp: 'generatedAt is wall clock; fixture rows are deterministic from seed/profile (contentHash). Timing samples are real observations, not deterministic.',
      },
      results: {
        startup: { coldMs: round(coldMs, 1), warmMs: round(warmMs, 1), healthMs: round(coldMs, 1), script: 'node dist/server.mjs → GET /api/health 200' },
        memory,
        search: { summary: searchSummary, samples: searchSamples },
        keyboard: { summary: keyboardSummary, warmupMs: keyboardWarmupMs, samples: keyboardSamples },
        bills: {
          summary: billSummary,
          samples: billSamples,
          durability: {
            sqliteJournalMode: 'wal',
            sqliteSynchronous: 'FULL',
            harnessChangedPragmas: false,
            source: 'src/server/db.ts openDatabase(): PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; busy_timeout=5000 — unchanged for this run',
            note: 'POST /api/sales returns after the durable COMMIT; no batching, deferred write or synchronous=NORMAL/OFF shortcut is used.',
          },
        },
        reports: { endpoints: reportResults, maxMs: Math.max(0, ...Object.values(reportResults).map((entry) => entry.summary.max)) },
        import: {
          rows: importWorkbook.rowCount,
          requestMs: round(importRes.ms, 1),
          bytes: importWorkbook.buffer.length,
          status: importRes.status,
          batchStatus: importBatch?.status ?? null,
          cancelled: importCancelled,
          peakDuringPhaseMb: round(importPeak, 1),
        },
        ocr: { iterations: ocrElapsed.length, elapsedMs: ocrElapsed, status: ocrStatuses, file: 'tests/fixtures/desktop-ocr/synthetic-a.jpg', peakDuringPhaseMb: round(ocrPeak, 1) },
        nav: {
          summary: navSummary,
          byRoute: navByRoute,
          viewports: NAV_VIEWPORTS.map((v) => v.label),
          cycles: profile.navCycles,
          samples: navSamples,
          pageErrors: [...new Set(pageErrors)].slice(0, 20),
          consoleErrors: [...new Set(consoleErrors)].slice(0, 20),
        },
      },
      budgets,
      limitations: [
        'Target-hardware acceptance is PENDING: this run is on a macOS development host or a GitHub-hosted Windows runner, not the representative 4 GB x64 PC with HDD and normal background processes.',
        'Windows 125% scaling and physical HDD/4 GB conditions are not reproduced; 1093×614 is only a CSS-pixel approximation of 125% on 1366×768.',
        'Hosted runner CPU is faster than the target PC; CI measurements are regression signals under a small fixture, not latency/memory acceptance.',
        'Historical invoice rows are a synthetic read model for query/report load; write-path scenarios (12-line bill saves, import, OCR) exercise the real API and real stock. Historical invoices are not ledger-reconciled to current lots.',
        'Browser and server working sets are OS RSS/WorkingSetSize process-tree sums, not V8 heap; shared-page cache and OS compression can affect readings.',
        'OCR uses the repository synthetic invoice image and local fallback recogniser; real scanner/phone image conditions are not measured here.',
        'No owner-witnessed timings, keyboard elapsed workflow, physical print or backup/restore timings are claimed by this harness.',
        'Overall report-phase peak is reported separately and is NOT covered by the ≤600 MB imports/OCR budget comparator: full-period tax/profit register JSON responses are tens of MB and were the highest memory phase on the full local Mac run. Bounded/paginated report exports are the next optimisation if target-hardware runs confirm it matters.',
        'On the full local Mac run, steady app working set (Node server + headless Chromium) exceeded the 400 MB steady target; the browser was the majority. This is a measured risk for the 4 GB target PC, not a pass — confirm with the real Windows browser on the target hardware and revisit the desktop shell/browser choice if needed (Electron/Tauri/web-UI trade-offs are recorded in docs/architecture/ARCHITECTURE.md).',
        'The product-alias search optimisation (correlated EXISTS → uncorrelated IN subquery) was driven by this harness: it reduced the full-fixture alias search from ~19 s to ~20 ms with the same semantics; other measured bottlenecks are documented in docs/validation/benchmark-sys10.md rather than silently tuned away.',
      ],
      notes: [
        'Source of truth for the numbers: report JSON (`sys10-benchmark.json`) written next to this Markdown; raw sample arrays are included.',
        'Budget definitions: SYS-10 #80 — ≤400 MB steady, ≤600 MB peak imports/OCR, ≤200 ms indexed search P95, ≤1 s durable ordinary bill save P95; cold/warm startup recorded.',
        'CI regression ceilings are much looser than target budgets and only apply to the `ci` profile on windows-latest; target acceptance requires the real target PC.',
        'No fake metrics: every latency/memory value is measured from the real server/browser in this run.',
      ],
    }
    // Evidence hygiene: never write absolute local worktree/home paths into committed report artifacts.
    const evidenceManifest = { ...manifest, dataDir: displayPath(manifest.dataDir), dbPath: displayPath(manifest.dbPath) }
    writeFileSync(join(outDir, 'sys10-benchmark.json'), JSON.stringify(report, null, 2) + '\n')
    writeFileSync(join(outDir, 'sys10-benchmark.md'), buildMarkdown(report) + '\n')
    writeFileSync(join(outDir, 'fixture-manifest.json'), JSON.stringify(evidenceManifest, null, 2) + '\n')
    writeFileSync(join(outDir, 'server.log'), redactPaths(serverLogs.join('')).slice(-200_000))
    return report
  } finally {
    sampler?.stop()
    if (browser) {
      try {
        await browser.close()
      } catch {
        /* ignore */
      }
    }
    await stopServer(server)
    if (serverLogs.length === 0 && server) serverLogs.push(...server.logs)
    try {
      writeFileSync(join(outDir, 'server.log'), redactPaths(serverLogs.join('')).slice(-200_000))
    } catch {
      /* ignore */
    }
  }
}

export function buildMarkdown(report: BenchmarkReport): string {
  const lines: string[] = []
  const push = (...line: string[]): void => {
    lines.push(...line)
  }
  const { results: r, budgets: b, host, fixture, ci } = report
  const pct = (value: number, budget: number): string => `${value <= budget ? 'within numeric target on this host' : 'OVER numeric target on this host'} (${value} / ${budget})`
  push(
    '# SYS-10 — low-end performance benchmark report',
    '',
    `Generated: ${report.generatedAt} · profile: **${report.profile}** · seed: ${report.seed} · harness: \`${report.tool}\``,
    '',
    `> **Target-PC acceptance: PENDING_TARGET_HARDWARE.** ${b.targetAcceptanceReason}`,
    '',
    `> **CI/host regression guards: ${b.regressionPass ? 'PASS' : 'FAIL'}.** These generous ceilings are for hosted Windows regression signals only — they are not target-PC acceptance.`,
    '',
    '## Environment',
    '',
    '| Item | Value |',
    '| --- | --- |',
    `| Host | ${String(host.platform)} ${String(host.release)} (${String(host.arch)}), ${String(host.cpu)}, ${host.logicalCpus} logical CPUs, ${host.totalMemoryMb} MB RAM |`,
    `| Node / browser | Node ${String(host.node)} · Playwright 1.64.1 Chromium headless (real process tree) |`,
    `| Git | ${String(host.gitSha ?? 'n/a')} (${String(host.gitBranch ?? 'n/a')}${host.gitDirty ? ', dirty worktree' : ''}) |`,
    `| Target hardware? | No — ${String(host.targetHardwareNote)} |`,
    ci.githubActions
      ? `| CI trace | workflow \`${String(ci.workflow)}\`, run [${String(ci.runId)}](${String(ci.runUrl ?? '')}), job \`${String(ci.job)}\`, runner \`${String(ci.runnerName)}\` (${String(ci.runnerOs)}/${String(ci.runnerArch)}), SHA \`${String(ci.sha)}\` |`
      : '| CI trace | Local development-host run (not GitHub Actions) |',
    '',
    '## Fixture',
    '',
    `Deterministic synthetic workload generated by \`scripts/benchmark-fixture.ts\` (seed \`${fixture.seed}\`, contentHash \`${String(fixture.contentHash).slice(0, 24)}…\`). DB \`${String(fixture.dbSizeMb)}\` MB.`,
    '',
    '| Rows | Count |',
    '| --- | ---: |',
    `| SKUs (synthetic catalogue) | ${String((fixture.counts as any).skus)} |`,
    `| Receipt lots (2 per SKU) | ${String((fixture.counts as any).lots)} |`,
    `| Historical posted invoices | ${String((fixture.counts as any).invoices)} |`,
    `| Dense 12-line B2B credit bills (with customer ledger dues) | ${String((fixture.counts as any).denseBills)} (${String((fixture.counts as any).denseBillLines)} lines) |`,
    `| Total sale lines / lot allocations | ${String((fixture.counts as any).saleLines)} / ${String((fixture.counts as any).saleLineLots)} |`,
    `| Tenders / customer due ledger entries | ${String((fixture.counts as any).tenders)} / ${String((fixture.counts as any).ledgerDueEntries)} |`,
    `| Synthetic customers added (B2B stockists + retail) | ${String((fixture.counts as any).customersAdded)} (${String((fixture.counts as any).b2bCustomers)} B2B) |`,
    `| Business dates | ${String((fixture.dateRange as any).from)} → ${String((fixture.dateRange as any).to)} (${String((fixture.dateRange as any).days)} days; business date ${String(fixture.businessDate)}) |`,
    '',
    'Fixture caveat: historical invoices are a synthetic read model for query/report load; they are internally consistent by header but do not consume current lots. Write scenarios (bill save, import, OCR) hit the real API/stock. See `docs/validation/benchmark-sys10.md` for the full method and gaps.',
    '',
    '## Budget checks',
    '',
    '| Metric | Observed (this host) | Target (SYS-10 #80) | Result on this host |',
    '| --- | ---: | ---: | --- |',
  )
  for (const check of b.targetChecks) push(`| ${check.label} | ${check.observed} ${check.unit} | ≤ ${check.budget} ${check.unit} | ${pct(check.observed, check.budget)} |`)
  push(
    '',
    '**Target acceptance remains PENDING** until the representative 4 GB x64/HDD Windows PC with normal background load, 125% scaling and owner-witnessed timings is measured. The numeric comparison above is shown for honesty and trend only.',
    '',
    '### Hosted CI regression guards',
    '',
    '| Regression guard | Observed | Ceiling | Pass |',
    '| --- | ---: | ---: | --- |',
  )
  for (const check of b.regressionChecks) push(`| ${check.label} | ${check.observed} ${check.unit} | ≤ ${check.ceiling} ${check.unit} | ${check.pass ? 'PASS' : 'FAIL'} |`)
  push(
    '',
    '## Startup',
    '',
    `- Cold server start (first \`node dist/server.mjs\` → \`/api/health\` 200 on the generated DB): **${formatDurationMs(r.startup.coldMs)}** (${r.startup.coldMs} ms).`,
    `- Warm server restart (same data dir, second process): **${formatDurationMs(r.startup.warmMs)}** (${r.startup.warmMs} ms).`,
    '- Server startup only; Playwright browser launch and first page render are separate from these numbers.',
    '',
    '## Whole-app working set (Node server tree + real Chromium process tree)',
    '',
    `Method: sampled OS working set / RSS process trees every ~${String((report.method.memory as any).sampledEveryMs)} ms; the harness Node process is excluded. Steady = median over a 2.2 s idle window after sign-in and overview load.`,
    '',
    '| Phase | Peak app (MB) | Peak server (MB) | Peak browser (MB) | Samples |',
    '| --- | ---: | ---: | ---: | ---: |',
  )
  for (const [phase, value] of Object.entries(r.memory.phases)) push(`| ${phase} | ${value.peakAppRssMb} | ${value.peakServerRssMb} | ${value.peakBrowserRssMb} | ${value.samples} |`)
  push(
    '',
    `- **Steady app working set: ${r.memory.steady.appRssMb} MB** (server ${r.memory.steady.serverRssMb} MB + browser ${r.memory.steady.browserRssMb} MB; harness ${r.memory.steady.runnerRssMb} MB excluded; median of ${r.memory.steady.samples} samples). Target ≤ 400 MB.`,
    `- **Peak app working set (overall, any phase): ${r.memory.peak.appRssMb} MB** in phase \`${r.memory.peak.phase}\` (server ${r.memory.peak.serverRssMb} MB + browser ${r.memory.peak.browserRssMb} MB).`,
    `- **Peak imports/OCR working set (budget comparator): ${r.memory.importOcrPeakRssMb ?? 'n/a'} MB** = max(import phase peak, OCR phase peak). Target ≤ 600 MB.`,
    ...(r.memory.phases['browser-floor'] ? [
      `- **Empty-browser floor (about:blank + idle server, no app JS):** app ${r.memory.phases['browser-floor'].peakAppRssMb} MB (server ${r.memory.phases['browser-floor'].peakServerRssMb} + browser ${r.memory.phases['browser-floor'].peakBrowserRssMb}); observational only — any residual over a target must be read against this floor, which cannot be removed by app code alone.`,
    ] : []),
    '',
    '## Indexed search & keyboard-to-visible result',
    '',
    `HTTP \`GET /api/products?q=<term>&limit=20\`: **P50 ${r.search.summary.p50} ms · P95 ${r.search.summary.p95} ms · max ${r.search.summary.max} ms** (n=${r.search.summary.n}, nearest-rank percentile). Target: search P95 ≤ 200 ms.`,
    '',
    '| Term | ms | Results (total) |',
    '| --- | ---: | ---: |',
  )
  for (const s of r.search.samples) push(`| ${s.term} | ${s.ms} | ${s.total ?? 'n/a'} |`)
  push(
    '',
    `Keyboard-to-visible result in the real billing search (fill query → first \`product-result\` visible): **P50 ${r.keyboard.summary.p50} ms · P95 ${r.keyboard.summary.p95} ms · max ${r.keyboard.summary.max} ms** (n=${r.keyboard.summary.n}; untimed first-interaction warm-up ${r.keyboard.warmupMs} ms).`,
    '',
    '| Query | ms |',
    '| --- | ---: |',
  )
  for (const s of r.keyboard.samples) push(`| ${s.query} | ${s.ms} |`)
  push(
    '',
    '## Durable 12-line bill save',
    '',
    `**P50 ${r.bills.summary.p50} ms · P95 ${r.bills.summary.p95} ms · max ${r.bills.summary.max} ms** over ${r.bills.summary.n} real \`POST /api/sales\` calls (12 lines, qty 1 pack each, cash tender equal to untimed quote total, unique idempotency key). Target: ≤ 1 s P95.`,
    '',
    `Durability: SQLite \`journal_mode=WAL\`, \`synchronous=FULL\` (server default, \`src/server/db.ts\`); **harness changed pragmas: ${String((r.bills.durability as any).harnessChangedPragmas)}**. Each timed request returns only after the durable commit; no write deferral, batch shortcut or synchronous lowering is used.`,
    '',
    '| # | ms | Invoice | Total (paise) |',
    '| ---: | ---: | --- | ---: |',
  )
  r.bills.samples.forEach((s, i) => push(`| ${i + 1} | ${s.ms} | ${s.invoiceNo ?? 'n/a'} | ${s.totalPaise ?? 'n/a'} |`))
  push(
    '',
    '## Dashboard & report latency',
    '',
    '| Endpoint | P50 ms | P95 ms | Max ms | Response bytes | Iterations |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
  )
  for (const [id, value] of Object.entries(r.reports.endpoints)) push(`| ${id} | ${value.summary.p50} | ${value.summary.p95} | ${value.summary.max} | ${value.bytes} | ${value.summary.n} |`)
  push(
    '',
    'Reports are measured on the full fixture date windows (30 days for sales/tax/profit, 91 days for ABC); tax/profit JSON payloads are large (tens of MB) and are read fully over localhost.',
    '',
    '## Import & OCR peak',
    '',
    `- **Import staging:** ${r.import.rows}-row product XLSX through \`POST /api/imports\` in ${formatDurationMs(r.import.requestMs)} (${r.import.bytes} bytes workbook, status ${r.import.status}, batch ${String(r.import.batchStatus)}); peak app working set during the import phase **${r.import.peakDuringPhaseMb} MB**. Batch cancelled after staging: ${r.import.cancelled}.`,
    `- **Desktop OCR:** \`tests/fixtures/desktop-ocr/synthetic-a.jpg\` (116 KB synthetic image) through the real desktop-job queue; elapsed ${r.ocr.elapsedMs.map((ms) => `${Math.round(ms)} ms`).join(', ')}, status ${r.ocr.status.join(', ')}; peak app working set during OCR phase **${r.ocr.peakDuringPhaseMb} MB**.`,
    '',
    '## Repeated navigation & responsiveness',
    '',
    `**${r.nav.samples.length} navigations** over ${r.nav.cycles} cycle(s) × viewports ${r.nav.viewports.join(', ')}; wall time = \`page.goto\` → page ready selector visible + 120 ms settle. **P50 ${r.nav.summary.p50} ms · P95 ${r.nav.summary.p95} ms · max ${r.nav.summary.max} ms**.`,
    '',
    '| Route | P50 ms | P95 ms | Max ms |',
    '| --- | ---: | ---: | ---: |',
  )
  for (const [route, value] of Object.entries(r.nav.byRoute)) push(`| ${route} | ${value.p50} | ${value.p95} | ${value.max} |`)
  push(
    '',
    `Page errors: ${r.nav.pageErrors.length} · console errors: ${r.nav.consoleErrors.length} · horizontal overflow samples: ${r.nav.samples.filter((s) => s.horizontalOverflow).length}/${r.nav.samples.length}.`,
    '',
    '## Measured bottleneck notes & follow-ups',
    '',
    '- **Search alias query (optimised):** the product search alias clause was a correlated `EXISTS` evaluated per candidate product; on the full fixture it took ~19 s for alias-heavy terms. It is now an uncorrelated `p.id IN (SELECT …)` subquery (~20 ms, same semantics; index `product_aliases(store_id, alias)`). See `src/server/services/catalog.ts` and docs/validation/benchmark-sys10.md.',
    '- **Report-phase memory (open):** full 30-day tax/profit register JSON payloads are tens of MB; the report phase was the highest overall memory phase on the full local Mac run. The ≤600 MB comparator is specifically imports/OCR per SYS-10 wording; overall peak is reported separately. Bounded/paginated report export is the next optimisation candidate.',
    '- **Steady footprint (open risk):** Node server + real Chromium exceeded the 400 MB steady target on the full Mac run (browser majority). The desktop-shell choice (browser UI vs Electron/Tauri) is recorded in architecture; confirm on the 4 GB Windows target PC before drawing acceptance conclusions.',
    '',
    '## Limitations & what this does NOT establish',
    '',
    ...report.limitations.map((item) => `- ${item}`),
    '',
    '## Reproduce',
    '',
    '```bash',
    '# from repo root after npm ci && npm run build',
    'npx tsx scripts/benchmark-fixture.ts --profile full --seed 20261222 --data-dir benchmark-data/full',
    'npx tsx scripts/benchmark-runner.ts --profile full --seed 20261222 --data-dir benchmark-data/full --out-dir docs/validation/sys10-benchmark',
    '',
    '# hosted Windows regression fixture (small; CI regression ceilings only)',
    'npx tsx scripts/benchmark-runner.ts --profile ci --out-dir benchmark-artifacts --enforce-regression',
    '```',
    '',
    `Configured by \`scripts/benchmark-lib.ts\` (profiles/budgets). CI workflow: \`.github/workflows/windows-benchmark.yml\` uploads \`sys10-benchmark.json\`, \`sys10-benchmark.md\` and \`fixture-manifest.json\` as artifacts.`,
    '',
  )
  return lines.join('\n')
}

function main(): void {
  const options = parseArgs(process.argv.slice(2))
  runBenchmark(options)
    .then((report) => {
      const b = report.budgets
      console.log(`[sys10-bench] report: ${join(options.outDir, 'sys10-benchmark.json')} + .md`)
      console.log(
        `[sys10-bench] observed: steady ${b.observed.steadyRssMb} MB · peak ${b.observed.peakRssMb} MB · search P95 ${b.observed.searchP95Ms} ms · bill-save P95 ${b.observed.billSaveP95Ms} ms · startup ${b.observed.coldStartupMs}/${b.observed.warmStartupMs} ms`,
      )
      console.log(`[sys10-bench] target acceptance: ${b.targetAcceptance} · regression guards: ${b.regressionPass ? 'PASS' : 'FAIL'}`)
      if (options.enforceRegression && !b.regressionPass) {
        console.error('[sys10-bench] regression guard(s) failed:')
        for (const check of b.regressionChecks.filter((entry) => !entry.pass)) console.error(`  - ${check.label}: ${check.observed} > ${check.ceiling} ${check.unit}`)
        process.exitCode = 1
      }
    })
    .catch((error) => {
      console.error(`[sys10-bench] FAILED: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
      process.exitCode = 1
    })
}

const invoked = process.argv[1] ? new URL(`file://${resolve(process.argv[1])}`).href : ''
if (import.meta.url === invoked) main()
