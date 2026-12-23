import { basename } from 'node:path'
import { homedir } from 'node:os'

/**
 * SYS-10 (#80) — shared benchmark definitions, budgets and pure helpers.
 *
 * The harness reports two distinct things and never conflates them:
 *  1. TARGET-PC BUDGETS from the issue: steady app footprint ≤400 MB, peak imports/OCR ≤600 MB,
 *     indexed search P95 ≤200 ms, durable ordinary bill save P95 ≤1 s, plus recorded startup.
 *     These are acceptance targets for the representative 4 GB x64/HDD Windows PC with normal
 *     background processes. A macOS development host or a GitHub-hosted Windows runner cannot
 *     establish them — target acceptance stays PENDING until the real-hardware run is witnessed.
 *  2. CI REGRESSION GUARDS: deliberately generous ceilings for the small `ci` fixture on a
 *     windows-latest runner. They catch gross regressions and produce a traceable artifact; they
 *     are NOT target-hardware evidence.
 */

export type BenchmarkProfileName = 'full' | 'ci' | 'smoke'

export interface BenchmarkProfile {
  name: BenchmarkProfileName
  description: string
  /** Products = distinct SKUs. */
  skus: number
  /** Lots = receipt lots (2 per SKU across the generated catalogue). */
  lots: number
  /** Historical posted invoices. */
  invoices: number
  /** Of those, dense 12-line B2B credit bills (each with a customer ledger due). */
  denseBills: number
  /** Synthetic B2B/retail customers added (plus the seeded Demo Customer/Clinic). */
  customers: number
  /** Product rows in the staged opening-import memory scenario. */
  importRows: number
  /** HTTP search latency samples (one request each). */
  searchSamples: number
  /** Durable 12-line bill-save samples (quote untimed, POST /api/sales timed). */
  billSamples: number
  /** Iterations per dashboard/report endpoint. */
  reportIterations: number
  /** Full cycles over the repeated-navigation route list (3 viewports per cycle). */
  navCycles: number
  /** Desktop OCR jobs run for the OCR peak scenario. */
  ocrRuns: number
}

export const BENCHMARK_PROFILES: Record<BenchmarkProfileName, BenchmarkProfile> = {
  full: {
    name: 'full',
    description: 'SYS-10 target workload: ~25k SKUs / 50k lots / 100k historical invoices, 10k dense 12-line B2B credit bills.',
    skus: 25_000,
    lots: 50_000,
    invoices: 100_000,
    denseBills: 10_000,
    customers: 240,
    importRows: 2_000,
    searchSamples: 30,
    billSamples: 12,
    reportIterations: 3,
    navCycles: 2,
    ocrRuns: 1,
  },
  ci: {
    name: 'ci',
    description: 'GitHub-hosted Windows regression fixture (small); NOT target-hardware acceptance.',
    skus: 1_200,
    lots: 2_400,
    invoices: 3_000,
    denseBills: 300,
    customers: 60,
    importRows: 300,
    searchSamples: 12,
    billSamples: 6,
    reportIterations: 2,
    navCycles: 1,
    ocrRuns: 1,
  },
  smoke: {
    name: 'smoke',
    description: 'Tiny local smoke fixture for harness development/tests.',
    skus: 120,
    lots: 240,
    invoices: 120,
    denseBills: 20,
    customers: 16,
    importRows: 20,
    searchSamples: 4,
    billSamples: 2,
    reportIterations: 1,
    navCycles: 1,
    ocrRuns: 1,
  },
}

export interface TargetBudgets {
  steadyRssMb: number
  peakRssMb: number
  searchP95Ms: number
  billSaveP95Ms: number
}

/** Acceptance targets from SYS-10 issue #80 (4 GB x64/HDD Windows PC, normal background load). */
export const TARGET_BUDGETS: TargetBudgets = {
  steadyRssMb: 400,
  peakRssMb: 600,
  searchP95Ms: 200,
  billSaveP95Ms: 1000,
}

/**
 * Regression ceilings for hosted `windows-latest` CI runs (`--profile ci`). Generous by design:
 * they catch order-of-magnitude regressions / crashes / leaks without pretending to be target-PC
 * acceptance or failing on normal runner variance. Startup includes Node server start only.
 */
export interface RegressionBudget {
  steadyRssMb: number
  peakRssMb: number
  searchP95Ms: number
  billSaveP95Ms: number
  coldStartupMs: number
  warmStartupMs: number
}

export const CI_REGRESSION_BUDGETS: RegressionBudget = {
  steadyRssMb: 1100,
  peakRssMb: 1600,
  searchP95Ms: 2500,
  billSaveP95Ms: 8000,
  coldStartupMs: 30000,
  warmStartupMs: 30000,
}

export interface BudgetObserved {
  steadyRssMb: number
  peakRssMb: number
  searchP95Ms: number
  billSaveP95Ms: number
  coldStartupMs: number
  warmStartupMs: number
}

export interface TargetBudgetCheck {
  id: keyof TargetBudgets
  label: string
  observed: number
  unit: 'MB' | 'ms'
  budget: number
  /** Observed value on THIS host is within the numeric target. Not acceptance evidence by itself. */
  withinBudget: boolean
  status: 'within-numeric-target-on-observed-host' | 'over-numeric-target-on-observed-host'
  scope: 'development-host-observation-not-target-acceptance'
}

export interface RegressionBudgetCheck {
  id: keyof RegressionBudget
  label: string
  observed: number
  unit: 'MB' | 'ms'
  ceiling: number
  pass: boolean
}

export interface BudgetEvaluation {
  targetChecks: TargetBudgetCheck[]
  regressionChecks: RegressionBudgetCheck[]
  targetAcceptance: 'PENDING_TARGET_HARDWARE'
  targetAcceptanceReason: string
  regressionPass: boolean
  withinAllNumericTargetsOnThisHost: boolean
}

const TARGET_META: Array<{ id: keyof TargetBudgets; label: string; unit: 'MB' | 'ms' }> = [
  { id: 'steadyRssMb', label: 'Steady app working set (Node server + browser process trees)', unit: 'MB' },
  { id: 'peakRssMb', label: 'Peak app working set (imports / OCR / scenarios)', unit: 'MB' },
  { id: 'searchP95Ms', label: 'Indexed search P95 (HTTP)', unit: 'ms' },
  { id: 'billSaveP95Ms', label: 'Durable 12-line bill save P95 (POST /api/sales, WAL+synchronous=FULL)', unit: 'ms' },
]

const REGRESSION_META: Array<{ id: keyof RegressionBudget; label: string; unit: 'MB' | 'ms' }> = [
  { id: 'steadyRssMb', label: 'Steady app working set', unit: 'MB' },
  { id: 'peakRssMb', label: 'Peak app working set', unit: 'MB' },
  { id: 'searchP95Ms', label: 'Indexed search P95', unit: 'ms' },
  { id: 'billSaveP95Ms', label: 'Durable 12-line bill save P95', unit: 'ms' },
  { id: 'coldStartupMs', label: 'Cold server startup to /api/health', unit: 'ms' },
  { id: 'warmStartupMs', label: 'Warm server restart to /api/health', unit: 'ms' },
]

export function evaluateBudgets(observed: BudgetObserved): BudgetEvaluation {
  const targetChecks: TargetBudgetCheck[] = TARGET_META.map((meta) => {
    const value = observed[meta.id]
    const withinBudget = Number.isFinite(value) && value <= TARGET_BUDGETS[meta.id]
    return {
      ...meta,
      observed: round(value, 2),
      budget: TARGET_BUDGETS[meta.id],
      withinBudget,
      status: withinBudget ? 'within-numeric-target-on-observed-host' : 'over-numeric-target-on-observed-host',
      scope: 'development-host-observation-not-target-acceptance',
    }
  })
  const regressionChecks: RegressionBudgetCheck[] = REGRESSION_META.map((meta) => {
    const value = observed[meta.id]
    return { ...meta, observed: round(value, 2), ceiling: CI_REGRESSION_BUDGETS[meta.id], pass: Number.isFinite(value) && value <= CI_REGRESSION_BUDGETS[meta.id] }
  })
  return {
    targetChecks,
    regressionChecks,
    targetAcceptance: 'PENDING_TARGET_HARDWARE',
    targetAcceptanceReason:
      'Requires the representative 4 GB x64 Windows PC with HDD, normal background processes, 125% scaling and owner-witnessed timings. macOS dev-host and windows-latest runner runs are regression evidence only.',
    regressionPass: regressionChecks.every((check) => check.pass),
    withinAllNumericTargetsOnThisHost: targetChecks.every((check) => check.withinBudget),
  }
}

// ---------------------------------------------------------------------------
// Statistics (deterministic, documented definitions)
// ---------------------------------------------------------------------------

export function round(value: number, digits = 2): number {
  const f = 10 ** digits
  return Math.round((value + Number.EPSILON) * f) / f
}

export function mean(values: number[]): number {
  return values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length
}

/** Nearest-rank percentile: sorted[ceil(p/100*n)-1], clamped. Deterministic & simple to reproduce. */
export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const rank = Math.ceil((Math.min(100, Math.max(0, p)) / 100) * sorted.length)
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))]
}

export interface StatSummary {
  n: number
  min: number
  p50: number
  p95: number
  max: number
  mean: number
}

export function summarize(values: number[], digits = 2): StatSummary {
  return {
    n: values.length,
    min: round(values.length ? Math.min(...values) : 0, digits),
    p50: round(percentile(values, 50), digits),
    p95: round(percentile(values, 95), digits),
    max: round(values.length ? Math.max(...values) : 0, digits),
    mean: round(mean(values), digits),
  }
}

// ---------------------------------------------------------------------------
// Deterministic PRNG (mulberry32) — no Math.random / wall clock in fixture data
// ---------------------------------------------------------------------------

export function makeRng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function rngInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1))
}

export function pick<T>(rng: () => number, values: readonly T[]): T {
  return values[Math.min(values.length - 1, Math.floor(rng() * values.length))]
}

export function addDaysIso(isoDate: string, deltaDays: number): string {
  const [y, m, d] = isoDate.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays))
  return dt.toISOString().slice(0, 10)
}

export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms)) return 'n/a'
  if (ms >= 60000) return `${(ms / 60000).toFixed(2)} min`
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`
  return `${Math.round(ms)} ms`
}

// ---------------------------------------------------------------------------
// Process-tree memory math (pure; the OS sampling lives in benchmark-processes.ts)
// ---------------------------------------------------------------------------

export interface ProcessSample {
  pid: number
  ppid: number
  /** Resident/working set in KiB (POSIX rss) or MiB already converted on Windows. */
  rssMb: number
  name: string
}

export interface ProcessTreeMemory {
  runnerRssMb: number
  serverRssMb: number
  browserRssMb: number
  /** Whole app footprint = server process tree + browser process tree. */
  appRssMb: number
  serverProcessCount: number
  browserProcessCount: number
}

function descendantsOf(processes: ProcessSample[], rootPid: number): Set<number> {
  const children = new Map<number, ProcessSample[]>()
  for (const proc of processes) {
    const list = children.get(proc.ppid) ?? []
    list.push(proc)
    children.set(proc.ppid, list)
  }
  const out = new Set<number>()
  const queue = [...(children.get(rootPid) ?? [])].map((p) => p.pid)
  while (queue.length) {
    const pid = queue.shift()!
    if (out.has(pid) || pid === rootPid) continue
    out.add(pid)
    for (const child of children.get(pid) ?? []) queue.push(child.pid)
  }
  return out
}

/**
 * Attribute a process snapshot to runner (harness Node), server (spawned server + its descendants)
 * and browser (runner descendants that are neither the runner nor in the server tree).
 * Passing `runnerPid === serverPid` treats the server as the root (useful when the harness is not
 * an ancestor, e.g. a separately started server).
 */
export function attributeProcessTree(processes: ProcessSample[], runnerPid: number, serverPid: number): ProcessTreeMemory {
  const serverTree = descendantsOf(processes, serverPid)
  // The server root itself is part of the app footprint whether it is a child of the runner or the root passed in.
  serverTree.add(serverPid)
  const runnerTree = descendantsOf(processes, runnerPid)
  const browserTree = new Set<number>()
  for (const pid of runnerTree) if (!serverTree.has(pid)) browserTree.add(pid)
  const byPid = new Map(processes.map((p) => [p.pid, p]))
  let serverRssMb = 0
  for (const pid of serverTree) serverRssMb += byPid.get(pid)?.rssMb ?? 0
  let browserRssMb = 0
  for (const pid of browserTree) browserRssMb += byPid.get(pid)?.rssMb ?? 0
  const runnerRssMb = byPid.get(runnerPid)?.rssMb ?? 0
  return {
    runnerRssMb: round(runnerRssMb, 1),
    serverRssMb: round(serverRssMb, 1),
    browserRssMb: round(browserRssMb, 1),
    appRssMb: round(serverRssMb + browserRssMb, 1),
    serverProcessCount: serverTree.size,
    browserProcessCount: browserTree.size,
  }
}

export interface MemoryStats {
  steady: { appRssMb: number; serverRssMb: number; browserRssMb: number; runnerRssMb: number; samples: number }
  peak: { appRssMb: number; serverRssMb: number; browserRssMb: number; phase: string; at: string }
  phases: Record<string, { peakAppRssMb: number; peakServerRssMb: number; peakBrowserRssMb: number; samples: number }>
  /** Overall peak across every phase (incl. repeated navigation); informational. */
  overallPeakRssMb?: number
  /** Peak used for the SYS-10 "peak imports/OCR ≤600 MB" budget = max(import phase peak, OCR phase peak). */
  importOcrPeakRssMb?: number
}

/** Reduce raw sampled tree observations per phase into steady/peak stats. */
export function summarizeMemory(perPhase: Record<string, ProcessTreeMemory[]>): MemoryStats {
  const phases: MemoryStats['phases'] = {}
  let peak = { appRssMb: 0, serverRssMb: 0, browserRssMb: 0, phase: 'none', at: '' }
  for (const [phase, samples] of Object.entries(perPhase)) {
    let peakApp = 0
    let peakServer = 0
    let peakBrowser = 0
    for (const sample of samples) {
      peakApp = Math.max(peakApp, sample.appRssMb)
      peakServer = Math.max(peakServer, sample.serverRssMb)
      peakBrowser = Math.max(peakBrowser, sample.browserRssMb)
      if (sample.appRssMb > peak.appRssMb) peak = { appRssMb: sample.appRssMb, serverRssMb: sample.serverRssMb, browserRssMb: sample.browserRssMb, phase, at: new Date().toISOString() }
    }
    phases[phase] = {
      peakAppRssMb: round(peakApp, 1),
      peakServerRssMb: round(peakServer, 1),
      peakBrowserRssMb: round(peakBrowser, 1),
      samples: samples.length,
    }
  }
  const steadySamples = perPhase.steady ?? []
  const sortedApp = steadySamples.map((s) => s.appRssMb).sort((a, b) => a - b)
  const median = sortedApp.length ? sortedApp[Math.floor(sortedApp.length / 2)] : 0
  const steadySample = steadySamples[Math.floor(steadySamples.length / 2)] ?? { appRssMb: 0, serverRssMb: 0, browserRssMb: 0, runnerRssMb: 0 }
  return {
    steady: { appRssMb: round(median, 1), serverRssMb: steadySample.serverRssMb, browserRssMb: steadySample.browserRssMb, runnerRssMb: steadySample.runnerRssMb, samples: steadySamples.length },
    peak: { ...peak, appRssMb: round(peak.appRssMb, 1), serverRssMb: round(peak.serverRssMb, 1), browserRssMb: round(peak.browserRssMb, 1) },
    phases,
  }
}

export function fmtNum(value: number, digits = 1): string {
  return Number.isFinite(value) ? value.toFixed(digits) : 'n/a'
}


// ---------------------------------------------------------------------------
// Evidence path hygiene — committed reports/logs must not leak absolute home/worktree paths
// ---------------------------------------------------------------------------

/** Render an absolute local path as repo-relative / `~`-relative / basename for sanitized evidence. */
export function displayPath(absPath: string, cwd: string = process.cwd(), home: string = homedir()): string {
  if (!absPath) return ''
  const normalized = absPath.replace(/\\/g, '/')
  const cwdN = cwd.replace(/\\/g, '/').replace(/\/$/, '')
  if (cwdN && (normalized === cwdN || normalized.startsWith(cwdN + '/'))) {
    const rel = normalized.slice(cwdN.length + 1)
    return rel || '.'
  }
  const homeN = home.replace(/\\/g, '/').replace(/\/$/, '')
  if (homeN && (normalized === homeN || normalized.startsWith(homeN + '/'))) return `~${normalized.slice(homeN.length)}`
  return basename(absPath)
}

/** Redact the current checkout root and home directory from logs/text before writing committed evidence. */
export function redactPaths(text: string, cwd: string = process.cwd(), home: string = homedir()): string {
  const needles: Array<[string, string]> = []
  for (const value of [cwd, cwd.replace(/\\/g, '/')]) if (value && value.length > 1) needles.push([value, '.'])
  for (const value of [home, home.replace(/\\/g, '/')]) if (value && value.length > 1) needles.push([value, '~'])
  let out = text
  for (const [needle, replacement] of needles) out = out.split(needle).join(replacement)
  return out
}
