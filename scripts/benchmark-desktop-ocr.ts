#!/usr/bin/env tsx
/**
 * PUR-08 desktop fallback benchmark (local, synthetic fixtures).
 *
 * Measures the local extraction engines (PDF text layer / scanned-PDF OCR /
 * PNG-JPEG bitmap OCR) on this host: per-page wall time, event-loop lag while
 * the bounded cooperative worker runs (checkout responsiveness proxy) and
 * process memory. It does NOT benchmark Windows reference hardware or real
 * scanner images — those remain pending and are reported as such.
 *
 * Usage: npx tsx scripts/benchmark-desktop-ocr.ts [--iterations 5] [--json]
 */
import { readFileSync } from 'node:fs'
import { cpus, platform, release, arch, totalmem } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { createHash } from 'node:crypto'
import { evaluateExtractedPages, extractDesktopSource } from '../src/server/services/desktop-ocr'
import type { DesktopJobRow } from '../src/server/services/desktop-ocr'

const args = process.argv.slice(2)
const jsonOut = args.includes('--json')
const iterArg = args.indexOf('--iterations')
const iterations = iterArg >= 0 ? Math.max(1, Math.min(50, Number(args[iterArg + 1]) || 5)) : 5

const FIX_DIR = join(process.cwd(), 'tests/fixtures/desktop-ocr')
const CASES: Array<{ file: string; mime: string; mode: 'auto' | 'text' | 'ocr'; label: string }> = [
  { file: 'synthetic-a-text.pdf', mime: 'application/pdf', mode: 'auto', label: 'text PDF (pdf-text-v1)' },
  { file: 'synthetic-a-scanned.pdf', mime: 'application/pdf', mode: 'auto', label: 'scanned PDF → local OCR' },
  { file: 'synthetic-a.png', mime: 'image/png', mode: 'auto', label: 'PNG → local OCR' },
  { file: 'synthetic-a.jpg', mime: 'image/jpeg', mode: 'auto', label: 'JPEG → local OCR' },
  { file: 'synthetic-a-low-ink.png', mime: 'image/png', mode: 'auto', label: 'low-ink PNG (review exception)' },
]

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 === 0 ? (s[mid - 1] + s[mid]) / 2 : s[mid]
}

function round(n: number, digits = 2): number {
  const f = 10 ** digits
  return Math.round(n * f) / f
}

async function runCase(c: (typeof CASES)[number]): Promise<Record<string, unknown>> {
  const bytes = readFileSync(join(FIX_DIR, c.file))
  const sha = createHash('sha256').update(bytes).digest('hex')
  const job: Pick<DesktopJobRow, 'id' | 'filename' | 'mime' | 'mode' | 'source_sha256'> = {
    id: `bench-${c.file}`,
    filename: c.file,
    mime: c.mime,
    mode: c.mode,
    source_sha256: sha,
  }
  const wall: number[] = []
  let pages = 0
  let blocks = 0
  let rows = 0
  let engine = ''
  let maxLagMs = 0
  for (let i = 0; i < iterations; i++) {
    let last = performance.now()
    let lag = 0
    const timer = setInterval(() => {
      const now = performance.now()
      lag = Math.max(lag, now - last - 2)
      last = now
    }, 2)
    const t0 = performance.now()
    const result = await extractDesktopSource(job, bytes, {
      step: async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
        await new Promise<void>((resolve) => setImmediate(resolve))
      },
    })
    const elapsed = performance.now() - t0
    clearInterval(timer)
    wall.push(elapsed)
    maxLagMs = Math.max(maxLagMs, lag)
    pages = result.pageCount
    blocks = result.blockCount
    engine = result.engine
    // Count parsed rows with the same shared parser the job uses (not timed).
    rows = evaluateExtractedPages(result.pages, bytes, c.mime, result.engine, sha).rows
  }
  return {
    file: c.file,
    label: c.label,
    mime: c.mime,
    engine,
    pages,
    blocks,
    medianMs: round(median(wall), 2),
    minMs: round(Math.min(...wall), 2),
    maxMs: round(Math.max(...wall), 2),
    maxEventLoopLagMs: round(maxLagMs, 2),
    perPageMs: pages > 0 ? round(median(wall) / pages, 2) : null,
    rows,
  }
}

async function main(): Promise<void> {
  const memBefore = process.memoryUsage()
  const results: Array<Record<string, unknown>> = []
  for (const c of CASES) results.push(await runCase(c))
  // High-water RSS after back-to-back decode/OCR iterations (before GC), then
  // settle briefly and collect when the runtime exposes gc (--expose-gc).
  const memAfter = process.memoryUsage()
  ;(globalThis as { gc?: () => void }).gc?.()
  await new Promise<void>((resolve) => setTimeout(resolve, 50))
  ;(globalThis as { gc?: () => void }).gc?.()
  const memSettled = process.memoryUsage()
  const env = {
    node: process.version,
    platform: platform(),
    release: release(),
    arch: arch(),
    cpu: cpus()[0]?.model ?? 'unknown',
    logicalCpus: cpus().length,
    totalMemGb: round(totalmem() / 1024 / 1024 / 1024, 1),
    iterations,
    rssBeforeMb: round(memBefore.rss / 1024 / 1024, 1),
    rssAfterMb: round(memAfter.rss / 1024 / 1024, 1),
    rssSettledMb: round(memSettled.rss / 1024 / 1024, 1),
    heapUsedBeforeMb: round(memBefore.heapUsed / 1024 / 1024, 1),
    heapUsedAfterMb: round(memAfter.heapUsed / 1024 / 1024, 1),
    heapUsedSettledMb: round(memSettled.heapUsed / 1024 / 1024, 1),
    gcExposed: typeof (globalThis as { gc?: () => void }).gc === 'function',
  }
  const output = { generatedAt: new Date().toISOString(), syntheticFixturesOnly: true, windowsReferencePc: 'NOT_MEASURED — pending target hardware', env, results }
  if (jsonOut) {
    console.log(JSON.stringify(output, null, 2))
    return
  }
  console.log('PUR-08 desktop fallback benchmark — synthetic fixtures only (NOT Windows reference hardware)\n')
  console.log(`Host: ${env.cpu} · ${env.logicalCpus} logical CPUs · ${env.totalMemGb} GB RAM · ${env.platform} ${env.release} ${env.arch} · Node ${env.node}`)
  console.log(`Iterations per fixture: ${iterations}. Target: ≤ 30 s per page on reference Windows PC (pending).\n`)
  console.log('| Fixture | Engine | Pages | Blocks | Rows | Median ms | Max ms | Max event-loop lag ms |')
  console.log('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |')
  for (const r of results) {
    console.log(`| ${r.label} | ${r.engine} | ${r.pages} | ${r.blocks} | ${r.rows} | ${r.medianMs} | ${r.maxMs} | ${r.maxEventLoopLagMs} |`)
  }
  console.log(`\nProcess RSS: ${env.rssBeforeMb} MB → ${env.rssAfterMb} MB high-water (+${round(env.rssAfterMb - env.rssBeforeMb, 1)} MB); settled ${env.rssSettledMb} MB${env.gcExposed ? ' (gc exposed)' : ' (no forced gc)'}. heapUsed ${env.heapUsedBeforeMb} → ${env.heapUsedSettledMb} MB settled.`)
  console.log('Notes: synthetic 5×7 bitmap fixtures only; real printed invoices/scanners, Windows reference hardware and the 30 s/page target are NOT measured here.')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
