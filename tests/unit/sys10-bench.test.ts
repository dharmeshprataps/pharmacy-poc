/**
 * SYS-10 (#80) — pure helpers, budget evaluation, memory attribution and deterministic fixture tests.
 * These are harness/unit checks; target 4 GB Windows acceptance remains a manual hardware gate.
 */
import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BENCHMARK_PROFILES,
  CI_REGRESSION_BUDGETS,
  TARGET_BUDGETS,
  addDaysIso,
  attributeProcessTree,
  displayPath,
  evaluateBudgets,
  makeRng,
  percentile,
  pick,
  redactPaths,
  rngInt,
  round,
  summarize,
  summarizeMemory,
  type ProcessSample,
  type ProcessTreeMemory,
  type BudgetObserved,
} from '../../scripts/benchmark-lib'
import { generateBenchmarkFixture, readFixtureManifest } from '../../scripts/benchmark-fixture'

const within: BudgetObserved = {
  steadyRssMb: 300,
  peakRssMb: 500,
  searchP95Ms: 150,
  billSaveP95Ms: 500,
  coldStartupMs: 5000,
  warmStartupMs: 3000,
}

describe('SYS-10 benchmark profiles, targets and budget evaluation', () => {
  it('defines the full stockist workload (25k SKUs / 50k lots / 100k invoices / 10k dense 12-line B2B bills) and keeps target vs CI budgets distinct', () => {
    const full = BENCHMARK_PROFILES.full
    expect(full).toMatchObject({ skus: 25_000, lots: 50_000, invoices: 100_000, denseBills: 10_000, customers: 240 })
    expect(full.navCycles).toBeGreaterThanOrEqual(2)
    expect(full.reportIterations).toBeGreaterThanOrEqual(2)
    // Acceptance targets from issue #80 must not be relaxed by CI regression ceilings.
    expect(TARGET_BUDGETS).toEqual({ steadyRssMb: 400, peakRssMb: 600, searchP95Ms: 200, billSaveP95Ms: 1000 })
    expect(CI_REGRESSION_BUDGETS.steadyRssMb).toBeGreaterThan(TARGET_BUDGETS.steadyRssMb)
    expect(CI_REGRESSION_BUDGETS.peakRssMb).toBeGreaterThan(TARGET_BUDGETS.peakRssMb)
    expect(CI_REGRESSION_BUDGETS.searchP95Ms).toBeGreaterThan(TARGET_BUDGETS.searchP95Ms)
    expect(CI_REGRESSION_BUDGETS.billSaveP95Ms).toBeGreaterThan(TARGET_BUDGETS.billSaveP95Ms)
    // CI fixture is intentionally small and explicitly labelled regression-only.
    expect(BENCHMARK_PROFILES.ci.skus).toBeLessThan(full.skus)
    expect(BENCHMARK_PROFILES.ci.description.toLowerCase()).toContain('not target-hardware acceptance')
  })

  it('evaluates observed values against numeric targets and CI ceilings without ever claiming target-hardware acceptance', () => {
    const ok = evaluateBudgets(within)
    expect(ok.targetAcceptance).toBe('PENDING_TARGET_HARDWARE')
    expect(ok.targetAcceptanceReason).toContain('4 GB x64 Windows PC')
    expect(ok.withinAllNumericTargetsOnThisHost).toBe(true)
    expect(ok.targetChecks.every((check) => check.withinBudget && check.scope === 'development-host-observation-not-target-acceptance')).toBe(true)
    expect(ok.regressionPass).toBe(true)

    const overTarget = evaluateBudgets({ ...within, steadyRssMb: 401, peakRssMb: 601, searchP95Ms: 201, billSaveP95Ms: 1001 })
    expect(overTarget.withinAllNumericTargetsOnThisHost).toBe(false)
    expect(overTarget.targetChecks.filter((check) => !check.withinBudget).map((check) => check.id)).toEqual(['steadyRssMb', 'peakRssMb', 'searchP95Ms', 'billSaveP95Ms'])
    // Target overage alone does not fail CI regression guards (they are separate, generous ceilings).
    expect(overTarget.regressionPass).toBe(true)
    expect(overTarget.targetAcceptance).toBe('PENDING_TARGET_HARDWARE')

    const overRegression = evaluateBudgets({ ...within, steadyRssMb: CI_REGRESSION_BUDGETS.steadyRssMb + 1 })
    expect(overRegression.regressionPass).toBe(false)
    expect(overRegression.withinAllNumericTargetsOnThisHost).toBe(false)
    // A non-finite measurement must never pass a guard.
    const nan = evaluateBudgets({ ...within, searchP95Ms: Number.NaN })
    expect(nan.regressionPass).toBe(false)
    expect(nan.withinAllNumericTargetsOnThisHost).toBe(false)
  })
})

describe('SYS-10 statistics, deterministic PRNG and date helpers', () => {
  it('uses documented nearest-rank percentiles and summary statistics', () => {
    const values = Array.from({ length: 100 }, (_, i) => i + 1)
    expect(percentile(values, 50)).toBe(50)
    expect(percentile(values, 95)).toBe(95)
    expect(percentile(values, 100)).toBe(100)
    expect(percentile(values, 0)).toBe(1)
    expect(percentile([], 95)).toBe(0)
    expect(percentile([10, 20], 95)).toBe(20)
    expect(summarize([5, 1, 3, 2, 4])).toEqual({ n: 5, min: 1, p50: 3, p95: 5, max: 5, mean: 3 })
    expect(round(1.005, 2)).toBe(1.01)
  })

  it('is deterministic from a seed (same seed → same sequence; different seed → different sequence)', () => {
    const a = makeRng(20261222)
    const b = makeRng(20261222)
    const c = makeRng(20261223)
    const seqA = Array.from({ length: 20 }, () => a())
    const seqB = Array.from({ length: 20 }, () => b())
    const seqC = Array.from({ length: 20 }, () => c())
    expect(seqA).toEqual(seqB)
    expect(seqA).not.toEqual(seqC)
    expect(Math.min(...seqA)).toBeGreaterThanOrEqual(0)
    expect(Math.max(...seqA)).toBeLessThan(1)
    const rng = makeRng(7)
    expect(rngInt(rng, 1, 3)).toBeGreaterThanOrEqual(1)
    expect(rngInt(rng, 1, 3)).toBeLessThanOrEqual(3)
    expect(['a', 'b', 'c']).toContain(pick(rng, ['a', 'b', 'c']))
    expect(addDaysIso('2026-12-31', 1)).toBe('2027-01-01')
    expect(addDaysIso('2026-03-01', -1)).toBe('2026-02-28')
    expect(addDaysIso('2024-03-01', -1)).toBe('2024-02-29')
  })
})

describe('SYS-10 process-tree memory attribution and whole-app footprint', () => {
  // runner(1) → server(2) → server worker(3); runner(1) → chromium(4) → renderer(5); unrelated process(6)
  const processes: ProcessSample[] = [
    { pid: 1, ppid: 0, rssMb: 200, name: 'node' },
    { pid: 2, ppid: 1, rssMb: 120.5, name: 'node' },
    { pid: 3, ppid: 2, rssMb: 30.5, name: 'node' },
    { pid: 4, ppid: 1, rssMb: 80, name: 'chrome' },
    { pid: 5, ppid: 4, rssMb: 70.5, name: 'chrome' },
    { pid: 6, ppid: 0, rssMb: 999, name: 'unrelated' },
  ]

  it('sums server + browser trees and excludes the harness and unrelated processes', () => {
    const tree = attributeProcessTree(processes, 1, 2)
    expect(tree).toMatchObject({
      runnerRssMb: 200,
      serverRssMb: 151,
      browserRssMb: 150.5,
      appRssMb: 301.5,
      serverProcessCount: 2,
      browserProcessCount: 2,
    })
    // Independently-started server root (runnerPid === serverPid) still attributes its own descendants as server.
    const root = attributeProcessTree(processes, 2, 2)
    expect(root.serverProcessCount).toBe(2)
    expect(root.browserProcessCount).toBe(0)
  })

  it('reduces phase samples into steady median, overall peak and import/OCR peak (budget comparator)', () => {
    const sample = (app: number, server: number, browser: number): ProcessTreeMemory => ({ runnerRssMb: 100, serverRssMb: server, browserRssMb: browser, appRssMb: app, serverProcessCount: 1, browserProcessCount: 1 })
    const perPhase: Record<string, ProcessTreeMemory[]> = {
      startup: [sample(100, 90, 10)],
      browser: [sample(500, 200, 300)],
      steady: [sample(550, 220, 330), sample(500, 210, 290), sample(580, 230, 350)],
      import: [sample(620, 320, 300), sample(590, 300, 290)],
      ocr: [sample(600, 310, 290), sample(640, 330, 310)],
      reports: [sample(1500, 1200, 300)],
    }
    const memory = summarizeMemory(perPhase)
    expect(memory.steady.appRssMb).toBe(550)
    expect(memory.steady.samples).toBe(3)
    expect(memory.peak).toMatchObject({ appRssMb: 1500, phase: 'reports' })
    expect(memory.phases.import.peakAppRssMb).toBe(620)
    expect(memory.phases.ocr.peakAppRssMb).toBe(640)
    // The budget comparator is max(import, OCR), not the overall peak across every phase.
    const importOcrPeak = Math.max(memory.phases.import.peakAppRssMb, memory.phases.ocr.peakAppRssMb)
    expect(importOcrPeak).toBe(640)
    expect(memory.peak.appRssMb).toBeGreaterThan(importOcrPeak)
  })
})

describe('SYS-10 evidence path hygiene', () => {
  it('turns checkout/home paths into relative or ~ paths and redacts logs', () => {
    expect(displayPath('/work/repo/benchmark-data/full', '/work/repo', '/home/tester')).toBe('benchmark-data/full')
    expect(displayPath('/home/tester/Library/Caches/chrome', '/work/repo', '/home/tester')).toBe('~/Library/Caches/chrome')
    expect(displayPath('/tmp/outside/data', '/work/repo', '/home/tester')).toBe('data')
    expect(displayPath('/work/repo', '/work/repo', '/home/tester')).toBe('.')
    expect(displayPath('C:\\work\\repo\\benchmark-data\\full', 'C:\\work\\repo', 'C:\\Users\\tester')).toBe('benchmark-data/full')
    expect(redactPaths('Data directory: /work/repo/benchmark-data/full and /home/tester/cache', '/work/repo', '/home/tester')).toBe('Data directory: ./benchmark-data/full and ~/cache')
  })
})

describe('SYS-10 deterministic synthetic fixture generator', () => {
  it('generates the smoke workload deterministically with exact row counts, repeated-batch receipts, B2B dues, hot products and reproducible contentHash', () => {
    const dirA = mkdtempSync(join(tmpdir(), 'sys10-fixture-a-'))
    const dirB = mkdtempSync(join(tmpdir(), 'sys10-fixture-b-'))
    const dirC = mkdtempSync(join(tmpdir(), 'sys10-fixture-c-'))
    try {
      const a = generateBenchmarkFixture({ profile: 'smoke', seed: 424242, dataDir: dirA, quiet: true })
      const b = generateBenchmarkFixture({ profile: 'smoke', seed: 424242, dataDir: dirB, quiet: true })
      const c = generateBenchmarkFixture({ profile: 'smoke', seed: 424243, dataDir: dirC, quiet: true })
      expect(a.counts).toMatchObject({ skus: 120, lots: 240, invoices: 120, denseBills: 20, denseBillLines: 240 })
      expect(a.profile).toBe('smoke')
      expect(a.businessDate).toBe('2026-12-22')
      expect(a.hotProducts).toHaveLength(24)
      expect(new Set(a.hotProducts.map((p) => p.id)).size).toBe(24)
      expect(a.hotProducts.every((p) => p.skuCode.startsWith('SYN-') && p.mrpPaise > 0 && p.lotId)).toBe(true)
      expect(a.searchTerms.length).toBeGreaterThanOrEqual(10)
      expect(a.keyboardQueries.length).toBeGreaterThanOrEqual(5)
      expect(a.notes.join(' ')).toContain('not consume current lot quantities')
      // Same seed + profile + fresh data dir → identical logical rows (DB-agnostic contentHash), not just equal counts.
      expect(b.contentHash).toBe(a.contentHash)
      expect(b.counts).toEqual(a.counts)
      // Different seed → different logical rows.
      expect(c.contentHash).not.toBe(a.contentHash)
      // The manifest is readable from the generated data directory (used by --skip-fixture / resume).
      const read = readFixtureManifest(dirA)
      expect(read.contentHash).toBe(a.contentHash)
      expect(read.counts.skus).toBe(120)
      // Deterministic synthetic identifiers only; no real data / wall-clock in the logical hash.
      expect(a.contentHash).toMatch(/^[0-9a-f]{64}$/)
      expect(a.hotProducts[0].name.startsWith('Synthetic')).toBe(true)
    } finally {
      for (const dir of [dirA, dirB, dirC]) rmSync(dir, { recursive: true, force: true })
    }
  }, 60000)
})
