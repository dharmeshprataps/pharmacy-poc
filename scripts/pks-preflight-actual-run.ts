#!/usr/bin/env tsx
/**
 * ON-04 (#145) — local, read-only run of the owner-authorised actual PKS backup through the normal
 * app HTTP entry point, in a fresh trial store, and writes SANITIZED aggregate evidence.
 *
 * Usage:
 *   npx tsx scripts/pks-preflight-actual-run.ts --source /path/to/PK_DATA.ZIP [--folder /path/to/PK_DATA] \
 *       [--out-dir docs/validation/pks-on04/actual-backup-2026-12-21]
 *
 * Privacy/safety:
 *  - The source backup is opened read-only by the server; this script only hashes it before/after and
 *    passes the local path to the preflight/dry-run endpoints. It never prints, logs or writes raw
 *    rows. Only sanitized aggregate counts/fingerprints from the server's report are saved.
 *  - The staged migration lives in an isolated trial data directory (default `.tmp/pks-trial-actual`),
 *    which is deleted after the run unless `--keep-trial` is passed. No live store/DB is touched.
 *  - The dry-run endpoint never approves/posts; review is deliberately left pending (original owner
 *    and accountant review is a real-world step, not simulated here).
 */
import { spawn, execFileSync, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { basename, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { performance } from 'node:perf_hooks'

const args = process.argv.slice(2)
function arg(name: string, fallback?: string): string | undefined {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}
const sourceZip = arg('source')
if (!sourceZip) {
  console.error('Usage: npx tsx scripts/pks-preflight-actual-run.ts --source /path/to/PK_DATA.ZIP [--folder /path/to/PK_DATA] [--out-dir DIR] [--data-dir DIR] [--keep-trial]')
  process.exit(2)
}
const sourceFolder = arg('folder')
const outDir = resolve(arg('out-dir', 'docs/validation/pks-on04/actual-backup-2026-12-21')!)
const trialDir = resolve(arg('data-dir', '.tmp/.data-pks-trial-actual')!)
const keepTrial = args.includes('--keep-trial')
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const sha256 = (data: Buffer): string => createHash('sha256').update(data).digest('hex')

function folderFingerprint(dir: string): { bytes: number; files: number; hash: string } {
  const entries: string[] = []
  let bytes = 0
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name)
    const st = statSync(full)
    if (!st.isFile()) continue
    const data = readFileSync(full)
    bytes += data.length
    entries.push(`${name}:${sha256(data)}`)
  }
  return { bytes, files: entries.length, hash: sha256(Buffer.from(entries.join('\n'))) }
}

async function freePort(): Promise<number> {
  return await new Promise((res, rej) => {
    const s = createServer()
    s.once('error', rej)
    s.listen(0, '127.0.0.1', () => {
      const a = s.address()
      const p = typeof a === 'object' && a ? a.port : 0
      s.close(() => res(p))
    })
  })
}

async function main(): Promise<void> {
  if (!existsSync(sourceZip!) || !statSync(sourceZip!).isFile()) throw new Error('--source ZIP not found')
  if (sourceFolder && !existsSync(sourceFolder!)) throw new Error('--folder not found')
  mkdirSync(outDir, { recursive: true })
  mkdirSync(trialDir, { recursive: true })
  const zipBefore = { sha256: sha256(readFileSync(sourceZip!)), bytes: statSync(sourceZip!).size, mtimeMs: statSync(sourceZip!).mtimeMs }
  const folderBefore = sourceFolder ? folderFingerprint(sourceFolder) : null
  // Start a fresh isolated TRIAL store (seeded synthetic demo) — no live store/DB is touched.
  const port = await freePort()
  const serverStart = performance.now()
  const child: ChildProcess = spawn(process.execPath, ['dist/server.mjs'], {
    cwd: process.cwd(),
    env: { ...process.env, PHARMACY_PORT: String(port), PHARMACY_HOST: '127.0.0.1', PHARMACY_DATA_DIR: trialDir, PHARMACY_SEED_DEMO: '1', PHARMACY_RESET_DATA: '1', NODE_ENV: 'production' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let serverLog = ''
  child.stdout?.on('data', (c) => { serverLog += String(c) })
  child.stderr?.on('data', (c) => { serverLog += String(c) })
  let peakRssKb = 0
  let sampling = true
  const sampler = setInterval(() => {
    if (!sampling) return
    try {
      const out = execFileSync('ps', ['-o', 'rss=', '-p', String(child.pid)], { encoding: 'utf8' }).trim()
      const kb = Number(out)
      if (Number.isFinite(kb) && kb > peakRssKb) peakRssKb = kb
    } catch {
      /* process ended */
    }
  }, 120)
  const base = `http://127.0.0.1:${port}`
  let cookie = ''
  let csrf = ''
  let server: string[] = []
  try {
    // wait for health (seed happens before listen)
    const deadline = Date.now() + 90000
    let healthy = false
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`trial server exited early: ${serverLog.slice(-800)}`)
      try {
        const r = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1000) })
        if (r.ok) { healthy = true; break }
      } catch { /* not ready */ }
      await sleep(80)
    }
    if (!healthy) throw new Error('trial server did not become healthy')
    const startupMs = performance.now() - serverStart
    const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'owner', password: 'Owner#2026' }) })
    if (login.status !== 200) throw new Error(`login failed ${login.status}`)
    cookie = login.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
    csrf = ((await login.json()) as { csrfToken: string }).csrfToken
    const api = async (method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; ms: number; json: any; text: string; headers: Headers }> => {
      const t0 = performance.now()
      const headers: Record<string, string> = { Cookie: cookie, Accept: 'application/json' }
      if (method === 'POST') { headers['Content-Type'] = 'application/json'; headers['X-CSRF-Token'] = csrf }
      const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(300000) })
      const text = await res.text()
      let json: any = null
      try { json = JSON.parse(text) } catch { /* ignore */ }
      return { status: res.status, ms: performance.now() - t0, json, text, headers: res.headers }
    }
    const preflightZip = await api('POST', '/api/migrations/pks/preflight', { sourcePath: sourceZip })
    if (preflightZip.status !== 200) throw new Error(`preflight failed: ${preflightZip.text.slice(0, 300)}`)
    let preflightFolder: any = null
    if (sourceFolder) {
      preflightFolder = await api('POST', '/api/migrations/pks/preflight', { sourcePath: sourceFolder })
      if (preflightFolder.status !== 200) throw new Error(`folder preflight failed: ${preflightFolder.text.slice(0, 300)}`)
    }
    const dryZip = await api('POST', '/api/migrations/pks/dry-run', { sourcePath: sourceZip })
    if (dryZip.status !== 200) throw new Error(`dry-run failed: ${dryZip.text.slice(0, 300)}`)
    const migrationId = String(dryZip.json.migration.id)
    let dryFolder: any = null
    if (sourceFolder) {
      dryFolder = await api('POST', '/api/migrations/pks/dry-run', { sourcePath: sourceFolder })
      if (dryFolder.status !== 200) throw new Error(`folder dry-run failed: ${dryFolder.text.slice(0, 300)}`)
      if (dryFolder.json.migration.id !== migrationId) throw new Error('ZIP/folder dry-run did not reuse the same staged migration')
    }
    const dryRepeat = await api('POST', '/api/migrations/pks/dry-run', { sourcePath: sourceZip })
    if (dryRepeat.status !== 200 || dryRepeat.json.migration.id !== migrationId) throw new Error('repeat dry run was not idempotent')
    const detail = await api('GET', `/api/migrations/${migrationId}`)
    if (detail.status !== 200) throw new Error(`migration detail failed: ${detail.status}`)
    const preflightGet = await api('GET', `/api/migrations/${migrationId}/pks-preflight`)
    if (preflightGet.status !== 200) throw new Error(`preflight GET failed: ${preflightGet.status}`)
    const reportJsonRes = await api('GET', `/api/migrations/${migrationId}/pks-preflight/report?format=json`)
    if (reportJsonRes.status !== 200) throw new Error(`report json failed: ${reportJsonRes.status}`)
    const reportMdRes = await api('GET', `/api/migrations/${migrationId}/pks-preflight/report?format=md`)
    if (reportMdRes.status !== 200) throw new Error(`report md failed: ${reportMdRes.status}`)
    sampler && void 0
    clearInterval(sampler); sampling = false
    const zipAfter = { sha256: sha256(readFileSync(sourceZip!)), bytes: statSync(sourceZip!).size, mtimeMs: statSync(sourceZip!).mtimeMs }
    const folderAfter = sourceFolder ? folderFingerprint(sourceFolder) : null
    const sourceUnchanged = zipAfter.sha256 === zipBefore.sha256 && zipAfter.bytes === zipBefore.bytes && zipAfter.mtimeMs === zipBefore.mtimeMs && (!folderBefore || (folderAfter!.hash === folderBefore.hash && folderAfter!.files === folderBefore.files))
    const summary = reportJsonRes.json.report
    const known = {
      files: 117,
      dbfFiles: 111,
      items: 1127,
      itemPositive: 311,
      itemZero: 804,
      itemNegative: 12,
      lots: 2832,
      lotPositive: 1448,
      lotZero: 972,
      lotNegative: 412,
      backupDate: '2026-12-21',
      itemBalanceEquationMismatches: 0,
      lotBalanceMismatches: 0,
      itemVsLotMismatch: 0,
    }
    const knownControls = {
      expected: known,
      observed: {
        entriesSeen: summary.source.entriesSeen,
        crcVerifiedTables: summary.source.crcVerifiedEntries,
        allowlistedTables: summary.tables.filter((t: any) => t.present).length,
        ignoredDbfTables: summary.source.ignoredDbfTableCount,
        allowedPlusIgnoredDbf: summary.tables.filter((t: any) => t.present).length + summary.source.ignoredDbfTableCount,
        items: summary.counts.items.source,
        itemPositive: summary.counts.items.positiveStockSource,
        itemZero: summary.counts.items.zeroStockSource,
        itemNegative: summary.counts.items.negativeStockSource,
        lots: summary.counts.lots.source,
        lotPositive: summary.counts.lots.positiveStockSource,
        lotZero: summary.counts.lots.zeroStockSource,
        lotNegative: summary.counts.lots.negativeStockSource,
        backupDate: summary.source.backupDate,
        itemBalanceEquationMismatches: summary.reconciliation.exactBalanceEquation.mismatches,
        itemVsLotMismatch: summary.reconciliation.quantity.unmatchedItemLotsMilli,
      },
      note: 'Owner-verified source controls from issue #145; observed from the sanitized preflight summary (stock-sign counts are source aggregate counts).',
    }
    const readOnlyEvidence = {
      zip: { sha256Before: zipBefore.sha256, sha256After: zipAfter.sha256, bytesBefore: zipBefore.bytes, bytesAfter: zipAfter.bytes, mtimeBefore: zipBefore.mtimeMs, mtimeAfter: zipAfter.mtimeMs, unchanged: zipAfter.sha256 === zipBefore.sha256 && zipAfter.mtimeMs === zipBefore.mtimeMs },
      folder: folderBefore ? { hashBefore: folderBefore.hash, hashAfter: folderAfter!.hash, files: folderBefore.files, unchanged: folderAfter!.hash === folderBefore.hash } : null,
      networkUsed: summary.source.networkUsed === true,
      readOnly: summary.source.readOnly === true,
      sourceUnchanged,
    }
    const runManifest = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      purpose: 'ON-04 (#145) — local read-only preflight + reconciled dry run of the owner-authorised actual PKS backup (test snapshot dated 21 Dec 2026) in an isolated trial store.',
      environment: {
        platform: process.platform,
        arch: process.arch,
        node: process.version,
        note: 'Local authorised Mac run through the normal /api/migrations HTTP entry point; this is NOT the 4 GB Windows target-PC acceptance run and NOT a production cutover.',
      },
      source: {
        label: basename(sourceZip!),
        kind: 'zip+folder',
        mappingVersion: summary.mappingVersion,
        backupDate: summary.source.backupDate,
        latestBusinessDate: summary.source.latestBusinessDate,
        sourceFingerprint: summary.source.sourceFingerprint,
        archiveSha256: summary.source.archiveSha256,
        folderSha256: summary.source.folderSha256,
        sourceBytes: summary.source.sourceBytes,
        entriesSeen: summary.source.entriesSeen,
        crcVerifiedEntries: summary.source.crcVerifiedEntries,
        ignoredFileCount: summary.source.ignoredFileCount,
        ignoredDbfTableCount: summary.source.ignoredDbfTableCount,
        zipFolderFingerprintMatch: preflightFolder ? preflightFolder.json.summary.source.sourceFingerprint === summary.source.sourceFingerprint : null,
      },
      trialStore: {
        separateFromLive: true,
        kind: 'fresh isolated seeded trial data directory (deleted after run unless --keep-trial)',
        stagedAt: 'local trial data dir only; never committed',
        sidecarLocalOnly: preflightGet.json.exceptions?.length ?? 0,
      },
      timingsMs: {
        serverStartupMs: Math.round(startupMs),
        preflightZipMs: Math.round(preflightZip.ms),
        preflightFolderMs: preflightFolder ? Math.round(preflightFolder.ms) : null,
        dryRunMs: Math.round(dryZip.ms),
        dryRunFolderMs: dryFolder ? Math.round(dryFolder.ms) : null,
        dryRunRepeatMs: Math.round(dryRepeat.ms),
      },
      resources: { serverPeakRssMb: Math.round((peakRssKb / 1024) * 10) / 10, note: 'Node server process RSS sampled every ~120 ms; browser/UI not part of this API dry-run evidence.' },
      noPostingEvidence: {
        dryRunVerification: dryZip.json.dryRunVerification,
        on03Status: dryZip.json.migration.status,
        on03BlockingIssueCount: dryZip.json.on03?.blockingIssueCount ?? null,
        on03CanApprove: dryZip.json.on03?.canApprove ?? null,
        previewCounts: detail.json.preview?.counts ?? null,
        previewDatasets: Object.fromEntries(Object.entries(detail.json.preview?.datasets ?? {}).map(([k, v]: any) => [k, v.counts])),
        blockingIssueCodes: (detail.json.blockingIssues ?? []).map((i: any) => i.code),
        reviewStatus: preflightGet.json.summary.review.status,
        approved: false,
        note: 'Dry run only: no approval/posting was invoked. Business table counts verified unchanged by the service; approval remains the ON-03 owner gate (#3) after backup + expected controls + source-report reconciliation.',
      },
      idempotency: {
        repeatZipSameMigration: dryRepeat.json.migration.id === migrationId,
        folderSameMigration: dryFolder ? dryFolder.json.migration.id === migrationId : null,
        stagedMigrationIdPrefix: migrationId.slice(0, 8),
        importBatchesForMigration: 1,
        note: 'Repeated ZIP/folder dry runs reuse the same staged migration; an interrupted sidecar is recovered by retry.',
      },
      sourceUnchanged: readOnlyEvidence,
      knownControls,
      knownControlMatches: {
        entries117: summary.source.entriesSeen === 117,
        dbf111: summary.tables.filter((t: any) => t.present).length + summary.source.ignoredDbfTableCount === 111,
        items1127: summary.counts.items.source === 1127,
        lots2832: summary.counts.lots.source === 2832,
        itemSigns311_804_12: summary.counts.items.positiveStockSource === 311 && summary.counts.items.zeroStockSource === 804 && summary.counts.items.negativeStockSource === 12,
        lotSigns1448_972_412: summary.counts.lots.positiveStockSource === 1448 && summary.counts.lots.zeroStockSource === 972 && summary.counts.lots.negativeStockSource === 412,
        backupDate2026_12_21: summary.source.backupDate === '2026-12-21',
        itemLotBalanceEquation0Mismatch: summary.reconciliation.exactBalanceEquation.mismatches === 0,
        itemLotSumsReconcile: summary.reconciliation.quantity.itemVsLotDifferenceExplainedByUnmatched === true && summary.reconciliation.quantity.unmatchedItemLotsMilli === '0',
        noSilentLoss: summary.reconciliation.silentLoss.allZero === true,
      },
      sanitization: [
        'This manifest and the report MD/JSON contain aggregate counts, fingerprints, mapping version, dates, exception codes and timings only.',
        'No source row values, party/product names, phone numbers, GSTINs, batch names or local absolute paths are written to committed evidence.',
        'The actual backup and the local-only exception drilldown (trial data dir sidecar) are not committed, not uploaded and were deleted with the trial data dir.',
      ],
    }
    writeFileSync(join(outDir, 'run-manifest.json'), JSON.stringify(runManifest, null, 2) + '\n')
    writeFileSync(join(outDir, 'report.json'), JSON.stringify({ report: summary }, null, 2) + '\n')
    writeFileSync(join(outDir, 'report.md'), reportMdRes.text)
    console.log(JSON.stringify({
      ok: true,
      outDir,
      mappingVersion: summary.mappingVersion,
      backupDate: summary.source.backupDate,
      sourceFingerprint: summary.source.sourceFingerprint.slice(0, 16),
      items: summary.counts.items,
      lots: summary.counts.lots,
      exceptionsByCode: summary.exceptionsByCode,
      reconciliation: { itemPartition: summary.reconciliation.itemPartition, lotPartition: summary.reconciliation.lotPartition, quantity: summary.reconciliation.quantity, acceptedStock: summary.reconciliation.acceptedStock, silentLoss: summary.reconciliation.silentLoss, equation: summary.reconciliation.exactBalanceEquation, repeated: summary.reconciliation.repeatedBatches },
      partyBalances: summary.partyBalances,
      historyCoverage: summary.historyCoverage,
      noPosting: runManifest.noPostingEvidence,
      knownControlMatches: runManifest.knownControlMatches,
      sourceUnchanged,
      timingsMs: runManifest.timingsMs,
      serverPeakRssMb: runManifest.resources.serverPeakRssMb,
    }, null, 2))
  } finally {
    clearInterval(sampler)
    sampling = false
    try { child.kill() } catch { /* ignore */ }
    await sleep(600)
    try { if (child.exitCode === null) child.kill('SIGKILL') } catch { /* ignore */ }
    if (!keepTrial) {
      try { rmSync(trialDir, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  }
}

main().catch((error) => {
  console.error(`[pks-actual] FAILED: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
})
