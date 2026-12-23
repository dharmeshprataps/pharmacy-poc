#!/usr/bin/env tsx
/**
 * SYS-14 (#84) — acceptance drill: encrypted manual backup → guided restore into a FRESH data
 * directory via the real built server/API, reconciliation, negative cases, existing-install
 * safety backup + cancel, and startup rollback after a tampered staged attachment.
 *
 * Synthetic demo store only (seedDemo + synthetic sales/Rx/settings/user). No real/actual or
 * kept-trial data is read, written, logged or committed. All evidence is sanitized aggregates,
 * hashes, error codes and timings; raw row values and absolute local paths are omitted/redacted.
 * Scratch data dirs live under the OS temp dir and are removed at the end (unless --keep-scratch).
 *
 * Usage:
 *   npx tsx scripts/sys14-restore-drill.ts [--out-dir docs/validation/sys14-restore-drill-2026-12-23]
 *
 * Normal entry points exercised: POST /api/backups/passphrase, PUT /api/backups/settings,
 * POST /api/backups, GET /api/backups/status, POST /api/sales, POST /api/prescriptions(+verify),
 * PUT /api/store, POST /api/users, GET /api/setup/status, POST /api/setup/restore/preflight,
 * POST /api/setup/restore/activate (+ real server restart → startup apply), POST /api/restore/preflight,
 * POST /api/restore/activate, POST /api/restore/cancel (+ restart apply / rollback).
 */
import { spawn, execFileSync, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, join, relative, resolve, sep } from 'node:path'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { openDatabase } from '../src/server/db'
import {
  computeReconciliation,
  getPendingRestoreInfo,
  readRestoreLog,
  RESTORE_PENDING_FILE,
  RESTORE_ROLLBACK_DIR,
  RESTORE_STAGING_DIR,
  type Reconciliation,
} from '../src/server/services/backup'
import { openArchive } from '../src/server/services/backup-archive'

const args = process.argv.slice(2)
function arg(name: string, fallback?: string): string | undefined {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}
const outDir = resolve(arg('out-dir', 'docs/validation/sys14-restore-drill-2026-12-23')!)
const keepScratch = args.includes('--keep-scratch')
const repoRoot = process.cwd()
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const nowIso = (): string => new Date().toISOString()
const sha256 = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex')
const round = (n: number, d = 2): number => Math.round((n + Number.EPSILON) * 10 ** d) / 10 ** d
const DRILL_STORE = 'SYS-14 Drill Chemist (Synthetic)'
const DRILL_PHONE = '020-0000-0140'
const DRILL_RECEIPT_WIDTH = '58mm'
const PASS = 'Synthetic-SYS14-Drill-Passphrase-2026'
const WRONG_PASS = 'Synthetic-SYS14-Wrong-Passphrase-2026'
const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const EXTRA_OWNER = { username: 'sys14drillowner', displayName: 'SYS-14 Drill Second Owner (Synthetic)', password: 'Synthetic-Drill-Owner-2026' }
const RX_REFERENCE = 'SYS14-DRILL-RX-001'
const VOLATILE_TABLES = new Set(['sessions', 'audit_events', 'backups'])
const VOLATILE_USER_COLUMNS = new Set(['failed_attempts', 'locked_until', 'updated_at'])
const MIGRATION_TABLES = new Set(['migrations'])

interface Session { cookie: string; csrfToken: string; user: any }
interface ServerHandle { child: ChildProcess; port: number; baseUrl: string; logs: string[]; startMs: number; label: string }
interface TimedResponse { status: number; ms: number; json: any; text: string }

function displayPath(absPath: string): string {
  const rel = relative(repoRoot, absPath)
  if (rel && !rel.startsWith('..') && !rel.startsWith('/')) return rel.replace(/\\/g, '/')
  return basename(absPath)
}

function redactLogs(lines: string[], scratchRoot: string, destDir: string): string[] {
  const out: string[] = []
  for (let line of lines) {
    line = line
      .split(scratchRoot).join('<scratch>')
      .split(destDir).join('<backup-destination>')
      .split(repoRoot).join('.')
      .split(process.env.HOME ?? '\u0000').join('~')
    // Defensive: never keep an absolute path fragment in evidence.
    line = line.replace(/(?:[A-Za-z]:)?\/(?:Users|private\/var|var\/folders|tmp|home)\/[^\s"']*/g, '<local-path>')
    line = line.split(DRILL_STORE).join('<synthetic-store>')
    line = line.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>')
    out.push(line.slice(0, 500))
  }
  return out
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

async function startServer(label: string, dataDir: string, seedDemo: boolean): Promise<ServerHandle> {
  const port = await freePort()
  const started = performance.now()
  const child = spawn(process.execPath, ['dist/server.mjs'], {
    cwd: repoRoot,
    env: {
      ...process.env,
      PHARMACY_PORT: String(port),
      PHARMACY_HOST: '127.0.0.1',
      PHARMACY_DATA_DIR: dataDir,
      PHARMACY_SEED_DEMO: seedDemo ? '1' : '0',
      NODE_ENV: 'production',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  const logs: string[] = []
  child.stdout?.on('data', (chunk) => logs.push(String(chunk)))
  child.stderr?.on('data', (chunk) => logs.push(String(chunk)))
  const baseUrl = `http://127.0.0.1:${port}`
  const deadline = Date.now() + 60000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`server ${label} exited early (${child.exitCode}): ${logs.join('').slice(-1500)}`)
    try {
      const r = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(800) })
      if (r.ok) return { child, port, baseUrl, logs, startMs: round(performance.now() - started, 1), label }
    } catch { /* not ready */ }
    await sleep(50)
  }
  try { child.kill('SIGKILL') } catch { /* ignore */ }
  throw new Error(`server ${label} did not become healthy in 60s`)
}

async function stopServer(handle: ServerHandle | null): Promise<void> {
  if (!handle || handle.child.exitCode !== null) return
  const exited = new Promise<void>((res) => handle.child.once('exit', () => res()))
  try { handle.child.kill('SIGTERM') } catch { /* ignore */ }
  await Promise.race([exited, sleep(5000)])
  if (handle.child.exitCode === null) {
    try { handle.child.kill('SIGKILL') } catch { /* ignore */ }
    await sleep(200)
  }
}

async function api(handle: ServerHandle, session: Session | null, method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown, timeoutMs = 120000): Promise<TimedResponse> {
  const t0 = performance.now()
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (session) {
    headers.Cookie = session.cookie
    if (method !== 'GET') headers['X-CSRF-Token'] = session.csrfToken
  }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const res = await fetch(`${handle.baseUrl}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) })
  const text = await res.text()
  let json: any = null
  try { json = JSON.parse(text) } catch { /* ignore */ }
  return { status: res.status, ms: round(performance.now() - t0, 2), json, text }
}

async function login(handle: ServerHandle, username: string, password: string): Promise<Session> {
  const res = await api(handle, null, 'POST', '/api/auth/login', { username, password })
  if (res.status !== 200) throw new Error(`login failed for ${username}: ${res.status} ${res.json?.error?.code ?? res.text.slice(0, 100)}`)
  // Fetch with raw headers to capture Set-Cookie.
  const raw = await fetch(`${handle.baseUrl}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }) })
  const cookie = raw.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
  const body = await raw.json()
  return { cookie, csrfToken: body.csrfToken, user: body.user }
}

function errorCode(res: TimedResponse): string | null {
  return res.json?.error?.code ?? null
}

function assertTrue(cond: unknown, message: string): void {
  if (!cond) throw new Error(`DRILL ASSERTION FAILED: ${message}`)
}

interface StateSnapshot {
  aggregates: Reconciliation['aggregates']
  integrity: string
  foreignKeyViolations: number
  checks: Reconciliation['checks']
  tables: Record<string, { rows: number; sha256: string; excludedColumns: string[] }>
  hashedRowTotal: number
  excludedTables: string[]
  allTableCounts: Record<string, number>
}

/** Canonical full-DB state snapshot (hash all tables except volatile backup/login tables/columns). Server must be stopped. */
function snapshotState(dataDir: string): StateSnapshot {
  const db = openDatabase(join(dataDir, 'pharmacy.db'))
  try {
    const recon = computeReconciliation(db)
    const names = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name)
    const tables: StateSnapshot['tables'] = {}
    let hashedRowTotal = 0
    for (const name of names) {
      if (VOLATILE_TABLES.has(name)) continue
      const columns = (db.prepare(`PRAGMA table_info("${name.replace(/"/g, '""')}")`).all() as Array<{ name: string }>).map((c) => c.name)
      const excludedColumns = name === 'users' ? columns.filter((c) => VOLATILE_USER_COLUMNS.has(c)) : []
      const included = columns.filter((c) => !excludedColumns.includes(c))
      let rows: Record<string, unknown>[]
      try {
        rows = db.prepare(`SELECT ${included.map((c) => `"${c.replace(/"/g, '""')}"`).join(', ')} FROM "${name.replace(/"/g, '""')}" ORDER BY rowid`).all() as Record<string, unknown>[]
      } catch {
        rows = db.prepare(`SELECT ${included.map((c) => `"${c.replace(/"/g, '""')}"`).join(', ')} FROM "${name.replace(/"/g, '""')}"`).all() as Record<string, unknown>[]
      }
      const hash = createHash('sha256')
      for (const row of rows) hash.update(JSON.stringify(included.map((c) => row[c] ?? null)) + '\n')
      tables[name] = { rows: rows.length, sha256: hash.digest('hex'), excludedColumns }
      hashedRowTotal += rows.length
    }
    return {
      aggregates: recon.aggregates,
      integrity: recon.integrity,
      foreignKeyViolations: recon.foreignKeyViolations,
      checks: recon.checks,
      tables,
      hashedRowTotal,
      excludedTables: [...VOLATILE_TABLES].sort(),
      allTableCounts: recon.counts,
    }
  } finally {
    try { db.close() } catch { /* ignore */ }
  }
}

function compareStates(a: StateSnapshot, b: StateSnapshot, tablesFilter?: string[]): { equal: boolean; aggregateMismatch: string[]; hashMismatches: string[]; countMismatches: string[]; comparedTables: string[] } {
  const aggA = a.aggregates as unknown as Record<string, number>
  const aggB = b.aggregates as unknown as Record<string, number>
  const aggregateMismatch = Object.keys(aggA).filter((k) => aggA[k] !== aggB[k])
  const names = tokens(tablesFilter) ?? [...new Set([...Object.keys(a.tables), ...Object.keys(b.tables)])].sort()
  const hashMismatches = names.filter((name) => a.tables[name]?.sha256 !== b.tables[name]?.sha256 || a.tables[name]?.rows !== b.tables[name]?.rows)
  const countMismatches = names.filter((name) => (a.allTableCounts[name] ?? 0) !== (b.allTableCounts[name] ?? 0))
  return { equal: aggregateMismatch.length === 0 && hashMismatches.length === 0, aggregateMismatch, hashMismatches, countMismatches, comparedTables: names }
}

function tokens(filter?: string[]): string[] | undefined {
  return filter && filter.length ? filter : undefined
}

function tableCountsEqual(a: Record<string, number>, b: Record<string, number>, exclude: string[]): { equal: boolean; mismatches: string[] } {
  const names = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((n) => !exclude.includes(n)).sort()
  const mismatches = names.filter((n) => (a[n] ?? 0) !== (b[n] ?? 0))
  return { equal: mismatches.length === 0, mismatches }
}

/** Read selected values from a stopped DB (synthetic drill only). */
function readDb(dataDir: string, sql: string, ...params: unknown[]): any[] {
  const db = new DatabaseSync(join(dataDir, 'pharmacy.db'), { readOnly: true })
  try { return db.prepare(sql).all(...(params as never[])) as any[] } finally { try { db.close() } catch { /* ignore */ } }
}

/**
 * Real evidence-hygiene scan: serialized evidence must not contain local paths, the synthetic
 * passphrases, synthetic raw row values (store/phone/Rx/user names), actual-backup markers or UUIDs.
 * Only counts are recorded; forbidden values themselves never enter evidence.
 */
function scanEvidenceTexts(texts: string[]): {
  passed: boolean
  checkedStrings: number
  checkedBytes: number
  pathHits: number
  secretHits: number
  rawMarkerHits: number
  actualDataMarkerHits: number
  uuidHits: number
} {
  const combined = texts.join('\n')
  const countAll = (needles: string[]): number => needles.reduce((acc, needle) => acc + (needle ? combined.split(needle).length - 1 : 0), 0)
  const pathNeedles = [repoRoot, process.env.HOME ?? '', scratchRootForScan(), '/Users/', '/private/', '/var/folders', '/tmp/', 'C:\\Users\\', '\\\\Users\\\\'].filter((v) => v && v.length > 1)
  const secretNeedles = [PASS, WRONG_PASS]
  const rawNeedles = [DRILL_STORE, DRILL_PHONE, RX_REFERENCE, EXTRA_OWNER.username, EXTRA_OWNER.displayName, EXTRA_OWNER.password, 'SYS-14 Synthetic Patient', 'Dr SYS-14 Synthetic', 'DEMO-PARA-500', 'DEMO-PARA-650', 'DEMO-AZITH-250', '9000000123', 'REG-SYS14-1']
  const actualMarkers = ['PK_DATA', 'PK_DATA.ZIP', 'PK_DATA/', '0cfa50fc1cd517fa']
  const pathHits = countAll(pathNeedles)
  const secretHits = countAll(secretNeedles)
  const rawMarkerHits = countAll(rawNeedles)
  const actualDataMarkerHits = countAll(actualMarkers)
  const uuidHits = (combined.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) ?? []).length
  const passed = pathHits === 0 && secretHits === 0 && rawMarkerHits === 0 && actualDataMarkerHits === 0 && uuidHits === 0
  return { passed, checkedStrings: texts.length, checkedBytes: texts.reduce((acc, t) => acc + Buffer.byteLength(t, 'utf8'), 0), pathHits, secretHits, rawMarkerHits, actualDataMarkerHits, uuidHits }
}

let scratchRootGlobal = ''
function scratchRootForScan(): string { return scratchRootGlobal }

function gitValue(a: string[]): string | null {
  try { return execFileSync('git', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim() } catch { return null }
}

async function main(): Promise<void> {
  const startedAt = nowIso()
  const t0 = performance.now()
  mkdirSync(outDir, { recursive: true })
  const scratchRoot = mkdtempSync(join(tmpdir(), 'pharmacy-sys14-drill-.data-'))
  scratchRootGlobal = scratchRoot
  const sourceDir = join(scratchRoot, 'source-install')
  const freshDir = join(scratchRoot, 'fresh-install')
  const destDir = join(scratchRoot, 'backup-destination')
  mkdirSync(sourceDir, { recursive: true })
  mkdirSync(freshDir, { recursive: true })
  mkdirSync(destDir, { recursive: true })
  const timings: Record<string, number | null> = {}
  const negativeCases: Array<Record<string, any>> = []
  const events: string[] = []
  let server: ServerHandle | null = null
  let source: ServerHandle | null = null
  let fresh: ServerHandle | null = null
  const logsByPhase: Array<{ phase: string; lines: string[] }> = []
  let allPassed = false

  try {
    // ── 0. Source installation: fresh isolated synthetic demo store ─────────
    source = await startServer('source (seeded synthetic)', sourceDir, true)
    timings.sourceStartupMs = source.startMs
    const owner = await login(source, 'owner', 'Owner#2026')
    const cashier = await login(source, 'cashier', 'Cashier#2026')
    const pharmacist = await login(source, 'pharmacist', 'Pharmacist#2026')

    // Synthetic IDs from the disposable seeded DB (no raw values go into evidence).
    const [saleProduct] = readDb(sourceDir, "SELECT id, sku_code, pack_size_base FROM products WHERE sku_code = 'DEMO-PARA-500'")
    const [laterProduct] = readDb(sourceDir, "SELECT id, sku_code FROM products WHERE sku_code = 'DEMO-PARA-650'")
    const [rxProduct] = readDb(sourceDir, "SELECT id FROM products WHERE sku_code = 'DEMO-AZITH-250'")
    const [customer] = readDb(sourceDir, 'SELECT id FROM customers ORDER BY created_at, id LIMIT 1')
    assertTrue(saleProduct && laterProduct && rxProduct && customer, 'seeded synthetic products/customer must exist')

    // ── 1. Build rich synthetic dataset through the normal API ──────────────
    // cash sale (3 base units)
    const q1 = await api(source, cashier, 'POST', '/api/sales/quote', { items: [{ productId: saleProduct.id, unitCode: 'pack', qtyUnits: 1 }] })
    assertTrue(q1.status === 200, `cash quote ${q1.status} ${errorCode(q1)} ${q1.text.slice(0, 240)}`)
    const cashTotal = q1.json.totals.totalPaise
    const cashSale = await api(source, cashier, 'POST', '/api/sales', {
      idempotencyKey: 'sys14-drill-cash-sale',
      items: [{ productId: saleProduct.id, unitCode: 'pack', qtyUnits: 1 }],
      tenders: [{ mode: 'cash', amountPaise: cashTotal, tenderedPaise: cashTotal }],
    })
    assertTrue(cashSale.status === 200, `cash sale ${cashSale.status} ${errorCode(cashSale)}`)
    const cashSaleId = cashSale.json.sale.id

    // credit sale (2 base units, customer ledger balance)
    const q2 = await api(source, cashier, 'POST', '/api/sales/quote', { customerId: customer.id, items: [{ productId: saleProduct.id, unitCode: 'pack', qtyUnits: 1 }] })
    assertTrue(q2.status === 200, `credit quote ${q2.status} ${errorCode(q2)} ${q2.text.slice(0, 240)}`)
    const creditSale = await api(source, cashier, 'POST', '/api/sales', {
      idempotencyKey: 'sys14-drill-credit-sale',
      customerId: customer.id,
      items: [{ productId: saleProduct.id, unitCode: 'pack', qtyUnits: 1 }],
      tenders: [{ mode: 'credit', amountPaise: q2.json.totals.totalPaise }],
    })
    assertTrue(creditSale.status === 200, `credit sale ${creditSale.status} ${errorCode(creditSale)}`)
    const creditSaleId = creditSale.json.sale.id

    // active prescription + encrypted Rx attachment (verified by pharmacist)
    const rx = await api(source, cashier, 'POST', '/api/prescriptions', {
      patient: { name: 'SYS-14 Synthetic Patient', age: 40, gender: 'F', phone: '9000000123', address: '1 Synthetic Drill Lane' },
      prescriber: { name: 'Dr SYS-14 Synthetic', regNo: 'REG-SYS14-1', address: '2 Synthetic Clinic Road' },
      rxDate: '2026-12-22',
      reference: RX_REFERENCE,
      notes: 'Synthetic SYS-14 acceptance drill fixture only',
      lines: [{ productId: rxProduct.id, authorizedQtyBase: 6, prescribedText: 'Synthetic Rx line' }],
      attachment: { base64: TINY_PNG_BASE64, mime: 'image/png', filename: 'sys14-rx-synthetic.png' },
    })
    assertTrue(rx.status === 200, `prescription create ${rx.status} ${errorCode(rx)}`)
    const rxId = rx.json.id
    const verified = await api(source, pharmacist, 'POST', `/api/prescriptions/${rxId}/verify`, {})
    assertTrue(verified.status === 200, `prescription verify ${verified.status}`)

    // store settings (name, phone, receiptWidth) + extra owner account
    // NOTE: receiptPrinter (camelCase) is a known pre-existing updateStore gap documented in seven-day-offline tests; this drill uses supported persisted settings (name + phone + receiptWidth).
    const storePut = await api(source, owner, 'PUT', '/api/store', { name: DRILL_STORE, receiptWidth: DRILL_RECEIPT_WIDTH, phone: DRILL_PHONE })
    assertTrue(storePut.status === 200, `store update ${storePut.status} ${errorCode(storePut)}`)
    const userPost = await api(source, owner, 'POST', '/api/users', { username: EXTRA_OWNER.username, displayName: EXTRA_OWNER.displayName, password: EXTRA_OWNER.password, roles: ['owner'] })
    assertTrue(userPost.status === 200, `extra owner create ${userPost.status} ${errorCode(userPost)}`)

    // capture attachment plaintext hash through the real API before backup
    const attBefore = await api(source, pharmacist, 'GET', `/api/prescriptions/${rxId}/attachment`)
    assertTrue(attBefore.status === 200 && typeof attBefore.json?.base64 === 'string', 'read Rx attachment before backup')
    const rxPlainBefore = sha256(Buffer.from(attBefore.json.base64, 'base64'))

    // configure real encrypted backup (synthetic passphrase) after an unavailable-destination failure
    const passCfg = await api(source, owner, 'POST', '/api/backups/passphrase', { passphrase: PASS })
    assertTrue(passCfg.status === 200, `set passphrase ${passCfg.status} ${errorCode(passCfg)}`)

    // ── 2. Negative: unavailable/missing backup destination → failed run + warning ──
    const blockerDir = join(scratchRoot, 'blocked-destination-parent')
    mkdirSync(blockerDir, { recursive: true })
    const blockerFile = join(blockerDir, 'not-a-directory')
    writeFileSync(blockerFile, 'a regular file blocks directory creation (synthetic drill)')
    const badDest = join(blockerFile, 'pharmacy-backups')
    const badDestSet = await api(source, owner, 'PUT', '/api/backups/settings', { destinationDir: badDest, retainCount: 5, dailyEnabled: false, hourlyEnabled: false })
    assertTrue(badDestSet.status === 200, `set blocked destination ${badDestSet.status} ${errorCode(badDestSet)}`)
    const failedBackup = await api(source, owner, 'POST', '/api/backups', {})
    assertTrue(failedBackup.status === 503 && errorCode(failedBackup) === 'DESTINATION_UNAVAILABLE', `unavailable destination should fail safely: ${failedBackup.status} ${errorCode(failedBackup)}`)
    const statusAfterFail = await api(source, owner, 'GET', '/api/backups/status')
    assertTrue(statusAfterFail.status === 200, 'backup status after failure')
    negativeCases.push({
      case: 'backup_destination_unavailable',
      expected: 'HTTP 503 DESTINATION_UNAVAILABLE, failed run recorded, actionable LAST_BACKUP_FAILED warning, no archive created',
      status: failedBackup.status,
      errorCode: errorCode(failedBackup),
      failedRunRecorded: Boolean(statusAfterFail.json.lastFailure),
      lastFailureErrorCode: statusAfterFail.json.lastFailure?.errorCode ?? null,
      warningCodes: (statusAfterFail.json.warnings ?? []).map((w: any) => w.code),
      archiveCreated: false,
      passed: failedBackup.status === 503 && errorCode(failedBackup) === 'DESTINATION_UNAVAILABLE' && Boolean(statusAfterFail.json.lastFailure) && (statusAfterFail.json.warnings ?? []).some((w: any) => w.code === 'LAST_BACKUP_FAILED'),
    })

    // Fix destination and create the real encrypted manual backup.
    const goodDestSet = await api(source, owner, 'PUT', '/api/backups/settings', { destinationDir: destDir, retainCount: 5, dailyEnabled: false, hourlyEnabled: false })
    assertTrue(goodDestSet.status === 200, `set good destination ${goodDestSet.status} ${errorCode(goodDestSet)}`)
    const backup = await api(source, owner, 'POST', '/api/backups', {})
    assertTrue(backup.status === 200 && backup.json.status === 'verified', `manual backup should verify: ${backup.status} ${errorCode(backup)}`)
    timings.manualBackupMs = backup.ms
    const archivePath = backup.json.archivePath as string
    const archiveBytes = readFileSync(archivePath)
    const archiveSha = sha256(archiveBytes)
    assertTrue(archiveSha === backup.json.archiveSha256, 'archive SHA-256 matches API')
    const statusAfterBackup = await api(source, owner, 'GET', '/api/backups/status')
    assertTrue(statusAfterBackup.status === 200, 'backup status after success')
    assertTrue(!(statusAfterBackup.json.warnings ?? []).some((w: any) => w.code === 'LAST_BACKUP_FAILED'), 'LAST_BACKUP_FAILED warning cleared after success')

    // Encrypted-at-rest checks on the archive bytes (no plaintext synthetic identifiers).
    const plaintextMarkers = [DRILL_STORE, EXTRA_OWNER.username, RX_REFERENCE, 'DEMO-PARA-500', 'SYS-14 Synthetic Patient', 'Synthetic-SYS14-Drill-Passphrase-2026']
    const plaintextLeak = plaintextMarkers.filter((m) => archiveBytes.includes(Buffer.from(m)))
    const archiveCheck = {
      bytes: archiveBytes.length,
      sha256: archiveSha,
      magic: archiveBytes.subarray(0, 8).toString('ascii'),
      plaintextMarkerLeaks: plaintextLeak.length,
      containsDatabasePlaintext: archiveBytes.includes(Buffer.from('SQLite format 3')),
      encryptedAtRest: plaintextLeak.length === 0 && archiveBytes.subarray(0, 8).toString('ascii') === 'PHARMBK1' && !archiveBytes.includes(Buffer.from('SQLite format 3')),
    }
    assertTrue(archiveCheck.encryptedAtRest, 'archive must be encrypted at rest (no plaintext markers/DB)')

    // Filename is sanitized in evidence (no absolute path).
    const backupSummary = {
      kind: backup.json.kind,
      triggerSource: backup.json.triggerSource,
      status: backup.json.status,
      filename: backup.json.filename,
      archiveSha256: archiveSha,
      filenamePatternOk: /^backup-pharmacy-manual-\d{8}T\d{6}Z-[a-f0-9]{6}\.phb$/.test(String(backup.json.filename)),
    }

    // Stop source server, snapshot pre-backup/archive state.
    await stopServer(source)
    logsByPhase.push({ phase: 'source', lines: source.logs })
    source = null
    const sourceState = snapshotState(sourceDir)
    assertTrue(sourceState.integrity === 'ok' && sourceState.checks.every((c) => c.ok), 'source DB reconciliation checks')
    assertTrue((sourceState.aggregates.sales ?? 0) >= 2 && sourceState.aggregates.rxAttachments === 1 && sourceState.aggregates.owners >= 2, 'synthetic drill dataset shape')
    assertTrue(sourceState.aggregates.customerBalancePaise > 0, 'customer ledger balance must exist')

    // ── 3. Fresh installation: guided restore path ─────────────────────────
    fresh = await startServer('fresh (empty install)', freshDir, false)
    timings.freshColdStartupMs = fresh.startMs
    const setupBefore = await api(fresh, null, 'GET', '/api/setup/status')
    assertTrue(setupBefore.status === 200 && setupBefore.json.needsSetup === true, 'fresh install should need setup')

    // Negative: wrong passphrase
    const wrong = await api(fresh, null, 'POST', '/api/setup/restore/preflight', { archivePath, passphrase: WRONG_PASS })
    assertTrue(wrong.status >= 400 && errorCode(wrong) === 'ARCHIVE_DECRYPT_FAILED', `wrong passphrase: ${wrong.status} ${errorCode(wrong)}`)
    assertTrue(!existsSync(join(freshDir, RESTORE_PENDING_FILE)), 'wrong passphrase must not stage a pending restore')
    negativeCases.push({ case: 'fresh_restore_wrong_passphrase', expected: 'HTTP 4xx ARCHIVE_DECRYPT_FAILED, no pending marker/staging', status: wrong.status, errorCode: errorCode(wrong), pendingMarker: existsSync(join(freshDir, RESTORE_PENDING_FILE)), passed: errorCode(wrong) === 'ARCHIVE_DECRYPT_FAILED' && !existsSync(join(freshDir, RESTORE_PENDING_FILE)) })

    // Negative: tampered ciphertext
    const tamperedPath = join(scratchRoot, 'tampered-archive.phb')
    const tamperedBytes = Buffer.from(archiveBytes)
    tamperedBytes[tamperedBytes.length - 20] ^= 0xff
    writeFileSync(tamperedPath, tamperedBytes)
    const tampered = await api(fresh, null, 'POST', '/api/setup/restore/preflight', { archivePath: tamperedPath, passphrase: PASS })
    assertTrue(tampered.status >= 400 && errorCode(tampered) === 'ARCHIVE_DECRYPT_FAILED', `tampered archive: ${tampered.status} ${errorCode(tampered)}`)
    assertTrue(!existsSync(join(freshDir, RESTORE_PENDING_FILE)), 'tampered archive must not stage')
    negativeCases.push({ case: 'fresh_restore_tampered_ciphertext', expected: 'HTTP 4xx ARCHIVE_DECRYPT_FAILED (auth tag / checksum), no pending marker', status: tampered.status, errorCode: errorCode(tampered), pendingMarker: existsSync(join(freshDir, RESTORE_PENDING_FILE)), passed: errorCode(tampered) === 'ARCHIVE_DECRYPT_FAILED' && !existsSync(join(freshDir, RESTORE_PENDING_FILE)) })

    // Negative: truncated archive
    const truncatedPath = join(scratchRoot, 'truncated-archive.phb')
    writeFileSync(truncatedPath, archiveBytes.subarray(0, Math.max(32, Math.floor(archiveBytes.length / 2))))
    const truncated = await api(fresh, null, 'POST', '/api/setup/restore/preflight', { archivePath: truncatedPath, passphrase: PASS })
    assertTrue(truncated.status >= 400 && errorCode(truncated) === 'ARCHIVE_TRUNCATED', `truncated archive: ${truncated.status} ${errorCode(truncated)}`)
    negativeCases.push({ case: 'fresh_restore_truncated_archive', expected: 'HTTP 4xx ARCHIVE_TRUNCATED, no pending marker', status: truncated.status, errorCode: errorCode(truncated), pendingMarker: existsSync(join(freshDir, RESTORE_PENDING_FILE)), passed: errorCode(truncated) === 'ARCHIVE_TRUNCATED' && !existsSync(join(freshDir, RESTORE_PENDING_FILE)) })

    // Negative: missing archive path
    const missing = await api(fresh, null, 'POST', '/api/setup/restore/preflight', { archivePath: join(destDir, 'does-not-exist.phb'), passphrase: PASS })
    assertTrue(missing.status >= 400 && errorCode(missing) === 'ARCHIVE_NOT_FOUND', `missing archive: ${missing.status} ${errorCode(missing)}`)
    negativeCases.push({ case: 'fresh_restore_missing_archive', expected: 'HTTP 4xx ARCHIVE_NOT_FOUND, no staging', status: missing.status, errorCode: errorCode(missing), pendingMarker: existsSync(join(freshDir, RESTORE_PENDING_FILE)), passed: errorCode(missing) === 'ARCHIVE_NOT_FOUND' && !existsSync(join(freshDir, RESTORE_PENDING_FILE)) })

    // Valid fresh preflight (verify archive before any activation).
    const preflight = await api(fresh, null, 'POST', '/api/setup/restore/preflight', { archivePath, passphrase: PASS })
    assertTrue(preflight.status === 200, `fresh preflight failed: ${preflight.status} ${errorCode(preflight)} ${preflight.text.slice(0, 200)}`)
    timings.freshRestorePreflightMs = preflight.ms
    const pf = preflight.json
    const pfSummary = pf.summary
    assertTrue(pfSummary.freshInstallation === true, 'preflight should identify fresh installation')
    assertTrue(pfSummary.archive.sha256 === archiveSha, 'preflight archive SHA matches')
    assertTrue(pfSummary.checks.every((c: any) => c.ok), 'preflight verification checks all pass')
    assertTrue(pfSummary.attachments.count === 1 && pfSummary.attachments.rxCount === 1 && pfSummary.attachments.verified === true, 'preflight verifies Rx attachment')
    const aggregatesMatchPreflight = JSON.stringify(pfSummary.aggregates) === JSON.stringify(sourceState.aggregates)
    assertTrue(aggregatesMatchPreflight, 'preflight aggregate totals must equal source snapshot aggregates')
    const preflightCountsVsSource = tableCountsEqual(pfSummary.counts, sourceState.allTableCounts, ['backups', 'audit_events'])
    assertTrue(preflightCountsVsSource.equal, `preflight counts vs source mismatch: ${preflightCountsVsSource.mismatches.join(',')}`)

    // Unconfirmed activation is rejected; nothing staged.
    const unconfirmed = await api(fresh, null, 'POST', '/api/setup/restore/activate', { archivePath, passphrase: PASS, preflightToken: pf.token, confirmation: 'yes' })
    assertTrue(unconfirmed.status === 400 && errorCode(unconfirmed) === 'RESTORE_CONFIRMATION_REQUIRED', `unconfirmed activate: ${unconfirmed.status} ${errorCode(unconfirmed)}`)
    assertTrue(!existsSync(join(freshDir, RESTORE_PENDING_FILE)), 'unconfirmed activation must not stage')
    negativeCases.push({ case: 'fresh_restore_unconfirmed_activation', expected: 'HTTP 400 RESTORE_CONFIRMATION_REQUIRED, no pending marker', status: unconfirmed.status, errorCode: errorCode(unconfirmed), pendingMarker: existsSync(join(freshDir, RESTORE_PENDING_FILE)), passed: errorCode(unconfirmed) === 'RESTORE_CONFIRMATION_REQUIRED' && !existsSync(join(freshDir, RESTORE_PENDING_FILE)) })

    // Activate: stage + mark pending; live DB untouched until restart.
    const activated = await api(fresh, null, 'POST', '/api/setup/restore/activate', { archivePath, passphrase: PASS, preflightToken: pf.token, confirmation: 'RESTORE' })
    assertTrue(activated.status === 200 && activated.json.status === 'restart_required', `fresh activate failed: ${activated.status} ${errorCode(activated)} ${activated.text.slice(0, 200)}`)
    timings.freshRestoreActivateMs = activated.ms
    assertTrue(activated.json.safetyBackupPath === null, 'fresh install has no existing data → no safety backup needed')
    assertTrue(existsSync(join(freshDir, RESTORE_PENDING_FILE)), 'fresh activate should write pending marker')
    const setupPending = await api(fresh, null, 'GET', '/api/setup/status')
    assertTrue(setupPending.json.needsSetup === true, 'before restart the fresh install is still unconfigured')

    // "Restart": stop and start the fresh server; startup applies the pending restore.
    await stopServer(fresh)
    logsByPhase.push({ phase: 'fresh-before-apply', lines: fresh.logs })
    fresh = null
    fresh = await startServer('fresh (restart → apply restore)', freshDir, false)
    timings.freshRestoreRestartApplyMs = fresh.startMs
    assertTrue(!existsSync(join(freshDir, RESTORE_PENDING_FILE)), 'pending marker should be cleared after startup apply')
    const setupAfter = await api(fresh, null, 'GET', '/api/setup/status')
    assertTrue(setupAfter.status === 200 && setupAfter.json.needsSetup === false, 'fresh install configured after restore apply')
    const restoreLogAfterFresh = readRestoreLog(freshDir)
    assertTrue(restoreLogAfterFresh.at(-1)?.status === 'applied', `restore log should record applied: ${restoreLogAfterFresh.at(-1)?.status}`)
    assertTrue(restoreLogAfterFresh.at(-1)?.restoreId === activated.json.restoreId, 'restore log restoreId matches activation')

    // Verify restored app via normal login/API (archived credentials + added user).
    const rOwner = await login(fresh, 'owner', 'Owner#2026')
    const rCashier = await login(fresh, 'cashier', 'Cashier#2026')
    const rPharmacist = await login(fresh, 'pharmacist', 'Pharmacist#2026')
    const rExtraOwner = await login(fresh, EXTRA_OWNER.username, EXTRA_OWNER.password)
    const storeGet = await api(fresh, rOwner, 'GET', '/api/store')
    assertTrue(storeGet.status === 200 && storeGet.json.store.name === DRILL_STORE, 'restored store name')
    assertTrue(storeGet.json.store.receipt_width === DRILL_RECEIPT_WIDTH, 'restored receipt_width setting')
    assertTrue(storeGet.json.store.phone === DRILL_PHONE, 'restored store phone setting')
    const usersGet = await api(fresh, rOwner, 'GET', '/api/users')
    const userItems: any[] = usersGet.json?.items ?? []
    const roleCounts = userItems.reduce((acc: Record<string, number>, u: any) => { for (const role of u.roles ?? []) acc[role] = (acc[role] ?? 0) + 1; return acc }, {})
    const usernamesRestored = userItems.map((u: any) => u.username).sort()
    const expectedUsernames = ['cashier', 'owner', 'pharmacist', EXTRA_OWNER.username].sort()
    assertTrue(expectedUsernames.every((u) => usernamesRestored.includes(u)), 'all archived user accounts should log in / be listed')
    assertTrue(rExtraOwner.user.roles.includes('owner'), 'extra owner role preserved')
    assertTrue((roleCounts.owner ?? 0) >= 2, 'owner role count restored')
    const saleCashGet = await api(fresh, rOwner, 'GET', `/api/sales/${cashSaleId}`)
    const saleCreditGet = await api(fresh, rOwner, 'GET', `/api/sales/${creditSaleId}`)
    assertTrue(saleCashGet.status === 200 && saleCreditGet.status === 200, 'restored invoices readable')
    const rxGet = await api(fresh, rPharmacist, 'GET', `/api/prescriptions/${rxId}`)
    assertTrue(rxGet.status === 200, 'restored prescription readable')
    const attAfter = await api(fresh, rPharmacist, 'GET', `/api/prescriptions/${rxId}/attachment`)
    assertTrue(attAfter.status === 200 && typeof attAfter.json?.base64 === 'string', 'restored Rx attachment readable by pharmacist')
    const rxPlainAfter = sha256(Buffer.from(attAfter.json.base64, 'base64'))
    assertTrue(rxPlainAfter === rxPlainBefore, 'restored Rx attachment plaintext must match original SHA-256')
    // customer ledger readable via customer API (balance hash only in evidence)
    const custList = await api(fresh, rOwner, 'GET', '/api/customers?limit=100')
    assertTrue(custList.status === 200, 'restored customers list readable')
    const laterSale1Probe = await api(fresh, rOwner, 'GET', '/api/sales?limit=5')
    const postFreshApi = {
      setupNeedsSetup: setupAfter.json.needsSetup,
      archivedOwnerLogin: true,
      archivedCashierLogin: true,
      archivedPharmacistLogin: true,
      addedOwnerLogin: true,
      roleCounts,
      usersListed: userItems.length,
      storeNameMatches: storeGet.json.store.name === DRILL_STORE,
      receiptWidthMatches: storeGet.json.store.receipt_width === DRILL_RECEIPT_WIDTH,
      phoneMatches: storeGet.json.store.phone === DRILL_PHONE,
      invoicesReadable: saleCashGet.status === 200 && saleCreditGet.status === 200,
      prescriptionReadable: rxGet.status === 200,
      rxAttachmentReadable: attAfter.status === 200,
      rxPlaintextSha256: rxPlainAfter,
      rxPlaintextMatchesBefore: rxPlainAfter === rxPlainBefore,
      salesListStatus: laterSale1Probe.status,
    }
    assertTrue(postFreshApi.storeNameMatches && postFreshApi.invoicesReadable && postFreshApi.rxPlaintextMatchesBefore, 'post-restore API reconciliation')
    assertTrue(laterSale1Probe.status === 200, 'sales list readable')

    // Stop restored server, snapshot state, reconcile against source snapshot.
    await stopServer(fresh)
    logsByPhase.push({ phase: 'fresh-after-apply', lines: fresh.logs })
    fresh = null
    const freshState = snapshotState(freshDir)
    const freshCompare = compareStates(sourceState, freshState)
    assertTrue(freshCompare.equal, `fresh restore state must equal source: agg=${freshCompare.aggregateMismatch.join(',')} hash=${freshCompare.hashMismatches.join(',')}`)
    assertTrue(freshState.checks.every((c) => c.ok), 'restored DB reconciliation checks')
    const freshCountsVsPreflight = tableCountsEqual(freshState.allTableCounts, pfSummary.counts, ['audit_events', 'sessions'])
    assertTrue(freshCountsVsPreflight.equal, `restored counts vs preflight mismatch: ${freshCountsVsPreflight.mismatches.join(',')}`)
    // The restored DB has one additional audit event ('backup.restore.applied').
    const auditDeltaFresh = (freshState.allTableCounts.audit_events ?? 0) - (pfSummary.counts.audit_events ?? 0)
    const sessionsDeltaFresh = (freshState.allTableCounts.sessions ?? 0) - (pfSummary.counts.sessions ?? 0)

    // ── 4. Existing-installation restore: safety backup, cancel, apply ──────
    fresh = await startServer('restored install (existing-install restore)', freshDir, false)
    timings.existingRestoreStartupMs = fresh.startMs
    let eOwner = await login(fresh, 'owner', 'Owner#2026')
    const q3 = await api(fresh, eOwner, 'POST', '/api/sales/quote', { items: [{ productId: laterProduct.id, unitCode: 'pack', qtyUnits: 1 }] })
    assertTrue(q3.status === 200, `later-sale quote ${q3.status} ${errorCode(q3)} ${q3.text.slice(0, 240)}`)
    const laterSale1 = await api(fresh, eOwner, 'POST', '/api/sales', {
      idempotencyKey: 'sys14-drill-later-sale-1',
      items: [{ productId: laterProduct.id, unitCode: 'pack', qtyUnits: 1 }],
      tenders: [{ mode: 'cash', amountPaise: q3.json.totals.totalPaise, tenderedPaise: q3.json.totals.totalPaise }],
    })
    assertTrue(laterSale1.status === 200, `later sale 1 ${laterSale1.status} ${errorCode(laterSale1)}`)
    const laterSale1Id = laterSale1.json.sale.id
    await stopServer(fresh)
    logsByPhase.push({ phase: 'existing-before-later-sale', lines: fresh.logs })
    fresh = null
    const stateWithLater1 = snapshotState(freshDir)
    assertTrue(stateWithLater1.aggregates.sales === freshState.aggregates.sales + 1, 'later sale 1 should add one invoice')

    fresh = await startServer('existing install (preflight/cancel/apply)', freshDir, false)
    timings.existingPreflightStartupMs = fresh.startMs
    eOwner = await login(fresh, 'owner', 'Owner#2026')
    const existingPre = await api(fresh, eOwner, 'POST', '/api/restore/preflight', { archivePath, passphrase: PASS })
    assertTrue(existingPre.status === 200, `existing preflight: ${existingPre.status} ${errorCode(existingPre)} ${existingPre.text.slice(0, 200)}`)
    timings.existingRestorePreflightMs = existingPre.ms
    const exPf = existingPre.json
    assertTrue(exPf.summary.freshInstallation === false, 'existing-install preflight must not report fresh')
    assertTrue(exPf.summary.current?.counts?.sales === stateWithLater1.aggregates.sales, 'preflight current count includes later sale')
    const salesDelta = exPf.summary.countsDelta.find((r: any) => r.table === 'sales')
    assertTrue(salesDelta && salesDelta.delta === -1, 'preflight sales delta should be -1 (later sale would be replaced)')

    // Activate: must create encrypted pre-restore safety backup of CURRENT data before any swap.
    const existingAct = await api(fresh, eOwner, 'POST', '/api/restore/activate', { archivePath, passphrase: PASS, preflightToken: exPf.token, confirmation: 'RESTORE' })
    assertTrue(existingAct.status === 200 && existingAct.json.status === 'restart_required', `existing activate: ${existingAct.status} ${errorCode(existingAct)}`)
    timings.existingRestoreActivateMs = existingAct.ms
    assertTrue(typeof existingAct.json.safetyBackupPath === 'string' && existsSync(existingAct.json.safetyBackupPath), 'existing-install restore must create a safety backup before swap')
    const safetyPath = existingAct.json.safetyBackupPath as string
    const safetyBytes = readFileSync(safetyPath)
    const safetySha = sha256(safetyBytes)
    const safetyOpened = openArchive(safetyBytes, { passphrase: PASS })
    assertTrue(safetyOpened.manifest.kind === 'pre-restore', 'safety archive kind must be pre-restore')
    assertTrue(safetyOpened.manifest.counts.sales === stateWithLater1.aggregates.sales, 'safety backup must protect CURRENT data incl. later sale')
    // Measured explicitly at this point: immediately after activate, before cancel / stop / restart, while live data still has the later sale.
    const safetyPresentAndVerifiedBeforeSwap = existsSync(safetyPath) && safetySha === existingAct.json.safetyBackupSha256 && safetyOpened.manifest.kind === 'pre-restore' && safetyOpened.manifest.counts.sales === stateWithLater1.aggregates.sales
    assertTrue(safetyPresentAndVerifiedBeforeSwap, 'safety archive must exist and verify before cancel/restart/swap')
    const safetyBackup = {
      measuredAt: 'immediately after POST /api/restore/activate, before cancel/stop/restart (live data still had later sale)',
      presentAndVerifiedBeforeSwap: safetyPresentAndVerifiedBeforeSwap,
      kind: safetyOpened.manifest.kind,
      sha256: safetySha,
      bytes: safetyBytes.length,
      archiveShaMatchesApi: safetySha === existingAct.json.safetyBackupSha256,
      manifestSales: safetyOpened.manifest.counts.sales,
      currentSalesIncluded: safetyOpened.manifest.counts.sales === stateWithLater1.aggregates.sales,
      currentStateIncluded: JSON.stringify(safetyOpened.manifest.aggregates) === JSON.stringify(stateWithLater1.aggregates),
      decryptedWithPassphrase: true,
      pathLabel: 'local safety-backups dir (absolute path omitted)',
    }
    assertTrue(safetyBackup.archiveShaMatchesApi && safetyBackup.currentSalesIncluded && safetyBackup.currentStateIncluded, 'safety backup contents should equal current state')
    const pendingInfo = getPendingRestoreInfo(freshDir)
    assertTrue(pendingInfo?.safetyBackupPath === safetyPath, 'pending marker records safety backup path')

    // Cancel: removes pending/staging, keeps live data with later sale.
    const recordedCancel = await api(fresh, eOwner, 'POST', '/api/restore/cancel', {})
    assertTrue(recordedCancel.status === 200 && recordedCancel.json.cancelled === true, `cancel staged restore: ${recordedCancel.status} ${errorCode(recordedCancel)}`)
    assertTrue(!existsSync(join(freshDir, RESTORE_PENDING_FILE)), 'cancel removes pending marker')
    assertTrue(!getPendingRestoreInfo(freshDir), 'pending info cleared after cancel')
    const laterSale1AfterCancel = await api(fresh, eOwner, 'GET', `/api/sales/${laterSale1Id}`)
    assertTrue(laterSale1AfterCancel.status === 200, 'later sale remains after cancel')
    const cancelCase = { case: 'existing_install_cancel_staged_restore', expected: 'pending marker/staging removed, live data untouched (later sale still readable), safety backup retained', cancelled: recordedCancel.json.cancelled, pendingMarker: existsSync(join(freshDir, RESTORE_PENDING_FILE)), laterSaleStillReadable: laterSale1AfterCancel.status === 200, safetyBackupStillExists: existsSync(safetyPath), passed: recordedCancel.json.cancelled === true && !existsSync(join(freshDir, RESTORE_PENDING_FILE)) && laterSale1AfterCancel.status === 200 && existsSync(safetyPath) }
    assertTrue(cancelCase.passed, 'cancel staged restore scenario')

    // Re-stage and apply through real restart.
    const existingPre2 = await api(fresh, eOwner, 'POST', '/api/restore/preflight', { archivePath, passphrase: PASS })
    assertTrue(existingPre2.status === 200, 'existing preflight 2')
    const existingAct2 = await api(fresh, eOwner, 'POST', '/api/restore/activate', { archivePath, passphrase: PASS, preflightToken: existingPre2.json.token, confirmation: 'RESTORE' })
    assertTrue(existingAct2.status === 200 && existingAct2.json.status === 'restart_required', 'existing activate 2')
    await stopServer(fresh)
    logsByPhase.push({ phase: 'existing-before-apply', lines: fresh.logs })
    fresh = null
    fresh = await startServer('existing install (restart → apply)', freshDir, false)
    timings.existingRestoreRestartApplyMs = fresh.startMs
    assertTrue(!existsSync(join(freshDir, RESTORE_PENDING_FILE)), 'pending marker cleared after existing-install apply')
    const logAfterExisting = readRestoreLog(freshDir)
    assertTrue(logAfterExisting.at(-1)?.status === 'applied', `existing restore should be applied: ${logAfterExisting.at(-1)?.status}`)
    const eOwner2 = await login(fresh, 'owner', 'Owner#2026')
    const laterGone = await api(fresh, eOwner2, 'GET', `/api/sales/${laterSale1Id}`)
    assertTrue(laterGone.status === 404, `later sale should be gone after restore (got ${laterGone.status})`)
    const cashStill = await api(fresh, eOwner2, 'GET', `/api/sales/${cashSaleId}`)
    assertTrue(cashStill.status === 200, 'archived sale readable after existing-install apply')
    assertTrue(existsSync(join(freshDir, RESTORE_ROLLBACK_DIR)), 'restore-rollback folder should exist after apply')
    await stopServer(fresh)
    logsByPhase.push({ phase: 'existing-after-apply', lines: fresh.logs })
    fresh = null
    const postExistingState = snapshotState(freshDir)
    const existingCompare = compareStates(sourceState, postExistingState)
    assertTrue(existingCompare.equal, `existing-install apply should return to archive state: agg=${existingCompare.aggregateMismatch.join(',')} hash=${existingCompare.hashMismatches.join(',')}`)
    assertTrue(existsSync(safetyPath), 'safety backup must remain on disk after apply')

    // ── 5. Rollback after post-swap reconciliation failure (tampered staged attachment) ──
    fresh = await startServer('existing install (rollback drill)', freshDir, false)
    let rOwner2 = await login(fresh, 'owner', 'Owner#2026')
    const q4 = await api(fresh, rOwner2, 'POST', '/api/sales/quote', { items: [{ productId: saleProduct.id, unitCode: 'pack', qtyUnits: 1 }] })
    assertTrue(q4.status === 200, `rollback-later quote ${q4.status} ${errorCode(q4)} ${q4.text.slice(0, 240)}`)
    const laterSale2 = await api(fresh, rOwner2, 'POST', '/api/sales', {
      idempotencyKey: 'sys14-drill-later-sale-2',
      items: [{ productId: saleProduct.id, unitCode: 'pack', qtyUnits: 1 }],
      tenders: [{ mode: 'cash', amountPaise: q4.json.totals.totalPaise, tenderedPaise: q4.json.totals.totalPaise }],
    })
    assertTrue(laterSale2.status === 200, `later sale 2 ${laterSale2.status} ${errorCode(laterSale2)}`)
    const laterSale2Id = laterSale2.json.sale.id
    await stopServer(fresh)
    logsByPhase.push({ phase: 'rollback-before-later-sale', lines: fresh.logs })
    fresh = null
    const stateWithLater2 = snapshotState(freshDir)

    fresh = await startServer('existing install (stage rollback probe)', freshDir, false)
    rOwner2 = await login(fresh, 'owner', 'Owner#2026')
    const rbPre = await api(fresh, rOwner2, 'POST', '/api/restore/preflight', { archivePath, passphrase: PASS })
    assertTrue(rbPre.status === 200, 'rollback probe preflight')
    const rbAct = await api(fresh, rOwner2, 'POST', '/api/restore/activate', { archivePath, passphrase: PASS, preflightToken: rbPre.json.token, confirmation: 'RESTORE' })
    assertTrue(rbAct.status === 200 && rbAct.json.status === 'restart_required', `rollback probe activate: ${rbAct.status} ${errorCode(rbAct)}`)
    const safety2Path = rbAct.json.safetyBackupPath as string
    assertTrue(typeof safety2Path === 'string' && existsSync(safety2Path), 'rollback probe creates safety backup')

    // Tamper a staged attachment while keeping marker sha256/size consistent → pre-swap passes, post-swap reconciliation must fail and roll back.
    const markerPath = join(freshDir, RESTORE_PENDING_FILE)
    const marker = JSON.parse(readFileSync(markerPath, 'utf8')) as { restoreId: string; stageDir: string; files: Array<{ path: string; sha256: string; size: number }> }
    const stagedAtt = marker.files.find((f) => f.path.startsWith('attachments/'))
    assertTrue(Boolean(stagedAtt), 'staged restore should include at least one attachment file for rollback probe')
    const stagedAttPath = join(freshDir, marker.stageDir, stagedAtt!.path)
    const tamperedStaged = Buffer.from(readFileSync(stagedAttPath))
    tamperedStaged[0] ^= 0xff
    writeFileSync(stagedAttPath, tamperedStaged)
    stagedAtt!.sha256 = sha256(tamperedStaged)
    stagedAtt!.size = tamperedStaged.length
    writeFileSync(markerPath, JSON.stringify(marker, null, 2))
    await stopServer(fresh)
    logsByPhase.push({ phase: 'rollback-before-restart', lines: fresh.logs })
    fresh = null

    // Restart: startup should detect reconciliation failure, roll back and continue with previous data.
    fresh = await startServer('existing install (restart → rollback)', freshDir, false)
    timings.rollbackRestartMs = fresh.startMs
    const rbHealth = await api(fresh, null, 'GET', '/api/health')
    assertTrue(rbHealth.status === 200, 'server should be healthy after automatic rollback')
    assertTrue(!existsSync(join(freshDir, RESTORE_PENDING_FILE)), 'pending marker cleared after rollback')
    const rbLog = readRestoreLog(freshDir)
    const lastLog = rbLog.at(-1)
    assertTrue(lastLog?.status === 'rolled_back', `restore log should end rolled_back, got ${lastLog?.status}`)
    // restore-log stores a human diagnostic message; classify it as a post-swap reconciliation failure and redact attachment UUIDs.
    const rollbackErrorCategory = /reconciliation|checksum mismatch/i.test(lastLog?.error ?? '') ? 'RESTORE_RECONCILIATION_FAILED' : null
    const rollbackErrorSanitized = (lastLog?.error ?? '').replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>').slice(0, 300)
    assertTrue(rollbackErrorCategory === 'RESTORE_RECONCILIATION_FAILED', `rollback error should classify as RESTORE_RECONCILIATION_FAILED, got ${lastLog?.error}`)
    const rOwner3 = await login(fresh, 'owner', 'Owner#2026')
    const laterSale2Still = await api(fresh, rOwner3, 'GET', `/api/sales/${laterSale2Id}`)
    assertTrue(laterSale2Still.status === 200, 'previous data with later sale 2 must remain active after rollback')
    const archivedSaleDuringRollback = await api(fresh, rOwner3, 'GET', `/api/sales/${laterSale1Id}`)
    assertTrue(archivedSaleDuringRollback.status === 404, 'later sale 1 (not in current DB) must not appear after rollback')
    await stopServer(fresh)
    logsByPhase.push({ phase: 'rollback-after-restart', lines: fresh.logs })
    fresh = null
    const postRollbackState = snapshotState(freshDir)
    const rollbackCompare = compareStates(stateWithLater2, postRollbackState)
    assertTrue(rollbackCompare.equal, `rollback must restore previous state exactly: agg=${rollbackCompare.aggregateMismatch.join(',')} hash=${rollbackCompare.hashMismatches.join(',')}`)
    // Source installation must be byte/logically unchanged by the entire drill: re-snapshot it now (server stopped since backup).
    const sourceAfterState = snapshotState(sourceDir)
    const sourceAfterCompare = compareStates(sourceState, sourceAfterState)
    const rollbackDirExists = existsSync(join(freshDir, RESTORE_ROLLBACK_DIR))
    const rollbackCase = {
      case: 'existing_install_tampered_staged_attachment_rollback',
      expected: 'post-swap reconciliation fails → automatic rollback; startup continues with previous data; restore-log rolled_back; safety backup retained',
      restoreLogStatus: lastLog?.status ?? null,
      errorCode: rollbackErrorCategory,
      restoreLogErrorSanitized: rollbackErrorSanitized,
      errorIndicatesPreviousArtifactsRestored: /previous artifacts restored/i.test(lastLog?.error ?? ''),
      pendingMarkerCleared: !existsSync(join(freshDir, RESTORE_PENDING_FILE)),
      previousDataActive: laterSale2Still.status === 200,
      hashEqualsStateBeforeAttempt: rollbackCompare.equal,
      aggregateMismatch: rollbackCompare.aggregateMismatch,
      hashMismatches: rollbackCompare.hashMismatches,
      rollbackArtifactsPresent: rollbackDirExists,
      safetyBackupStillExists: existsSync(safety2Path),
      passed: lastLog?.status === 'rolled_back' && rollbackErrorCategory === 'RESTORE_RECONCILIATION_FAILED' && /previous artifacts restored/i.test(lastLog?.error ?? '') && laterSale2Still.status === 200 && rollbackCompare.equal && rollbackDirExists && existsSync(safety2Path),
    }
    assertTrue(rollbackCase.passed, 'rollback scenario passed')
    negativeCases.push(rollbackCase)

    // Collect sanitized server events (startup/restore/rollback lines only; paths redacted).
    for (const entry of logsByPhase) {
      for (const line of redactLogs(entry.lines.join('').split('\n').filter(Boolean), scratchRoot, destDir)) {
        if (/restore|rolled|rollback|backup|listening|Data directory|reconcil/i.test(line)) events.push(`[${entry.phase}] ${line}`)
      }
    }
    const restoreLogSummary = readRestoreLog(freshDir).map((entry) => ({
      at: entry.at,
      status: entry.status,
      error: entry.error ? entry.error.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>').slice(0, 300) : null,
      reason: entry.reason ?? null,
      hasSafetyBackup: Boolean(entry.safetyBackupPath),
      hasRollbackDir: Boolean(entry.rollbackDir),
      countsIncludeSales: entry.counts ? entry.counts.sales ?? null : null,
    }))

    // Final evidence: sanitized aggregate-only report.
    const totalMs = round(performance.now() - t0, 1)
    const timingsMs = {
      ...timings,
      totalDrillMs: totalMs,
      freshRestorePathMs: round((timings.freshRestorePreflightMs ?? 0) + (timings.freshRestoreActivateMs ?? 0) + (timings.freshRestoreRestartApplyMs ?? 0), 1),
      existingRestorePathMs: round((timings.existingRestorePreflightMs ?? 0) + (timings.existingRestoreActivateMs ?? 0) + (timings.existingRestoreRestartApplyMs ?? 0), 1),
      rollbackRestartMs: timings.rollbackRestartMs ?? null,
    }
    const dataset = {
      syntheticOnly: true,
      seedSource: 'seedDemo synthetic demo store + API-created synthetic sales/prescription/attachment/settings/user',
      cashSaleQtyBase: 10,
      creditSaleQtyBase: 10,
      laterSale1QtyBase: 10,
      laterSale2QtyBase: 10,
      extraOwnerAdded: 1,
      rxAttachments: 1,
      rxAttachmentPlaintextSha256: rxPlainAfter,
      storeSettingsChanged: true,
      storeSettingsReconciled: ['name', 'phone', 'receipt_width'],
      knownGapNotInScope: 'receiptPrinter camelCase input is silently ignored by updateStore (pre-existing gap documented in seven-day-offline tests); backup/restore preserves whatever is stored but this drill reconciles name/phone/receipt_width only.',
      sourceAggregates: sourceState.aggregates,
    }
    const reconcile = {
      sourceVsFreshRestore: { equal: freshCompare.equal, aggregateMismatch: freshCompare.aggregateMismatch, hashMismatches: freshCompare.hashMismatches, comparedTables: freshCompare.comparedTables.length, hashedRows: freshState.hashedRowTotal, excludedTables: freshState.excludedTables, excludedUserColumns: [...VOLATILE_USER_COLUMNS] },
      sourceVsExistingInstallApply: { equal: existingCompare.equal, aggregateMismatch: existingCompare.aggregateMismatch, hashMismatches: existingCompare.hashMismatches },
      preRollbackStateVsAfterRollback: { equal: rollbackCompare.equal, aggregateMismatch: rollbackCompare.aggregateMismatch, hashMismatches: rollbackCompare.hashMismatches },
      sourceAfterDrill: { equal: sourceAfterCompare.equal, aggregateMismatch: sourceAfterCompare.aggregateMismatch, hashMismatches: sourceAfterCompare.hashMismatches, note: 'source installation re-snapshotted after the entire drill (server stopped); compared to initial source state' },
      aggregatesAfterFreshRestore: freshState.aggregates,
      aggregatesAfterExistingApply: postExistingState.aggregates,
      aggregatesAfterRollback: postRollbackState.aggregates,
      preflightAggregatesMatchSource: aggregatesMatchPreflight,
      preflightCountsVsSourceCore: preflightCountsVsSource,
      restoredCountsVsPreflightCore: freshCountsVsPreflight,
      auditDeltaAfterFreshRestore: auditDeltaFresh,
      sessionsDeltaAfterFreshRestore: sessionsDeltaFresh,
      countExclusionsAfterRestore: ['audit_events (restore-applied event expected +1)', 'sessions (verification logins)'],
      reconciliationChecksSource: sourceState.checks,
      reconciliationChecksFreshRestore: freshState.checks,
      reconciliationChecksAfterRollback: postRollbackState.checks,
      tableHashesAfterFreshRestore: Object.fromEntries(Object.entries(freshState.tables).map(([name, t]) => [name, { rows: t.rows, sha256: t.sha256 }])),
      tableHashMatchesSource: Object.fromEntries(Object.keys(freshState.tables).map((name) => [name, freshState.tables[name]?.sha256 === sourceState.tables[name]?.sha256])),
    }
    // ── 6. Real cleanup + measured evidence hygiene ───────────────────────
    const scratchPaths = [sourceDir, freshDir, destDir, blockerDir, tamperedPath, truncatedPath]
    const scratchContained = scratchPaths.every((p) => p.startsWith(scratchRoot + sep))
    // All servers are stopped here (fresh stopped after rollback, source stopped after backup). Remove scratch NOW,
    // before writing evidence, so scratchRemoved is measured from the real filesystem state rather than assumed.
    await stopServer(fresh); fresh = null
    await stopServer(source); source = null
    await stopServer(server); server = null
    if (!keepScratch) {
      try { rmSync(scratchRoot, { recursive: true, force: true }) } catch { /* verified below */ }
    }
    const scratchRemoved = !existsSync(scratchRoot)
    const scratchCleanupVerified = keepScratch ? !scratchRemoved : scratchRemoved

    const gitSha = gitValue(['rev-parse', 'HEAD'])
    const gitBranch = gitValue(['rev-parse', '--abbrev-ref', 'HEAD'])
    const gitStatus = gitValue(['status', '--porcelain', '--untracked-files=no'])
    const gitDirty = Boolean(gitStatus && gitStatus.split('\n').some((line) => !line.includes('docs/validation/sys14-restore-drill')))

    const evidence: any = {
      schemaVersion: 1,
      tool: 'scripts/sys14-restore-drill.ts (SYS-14 #84 acceptance drill)',
      generatedAt: nowIso(),
      startedAt,
      durationMs: totalMs,
      status: 'PASS_LOCAL_SYNTHETIC_DRILL',
      acceptance: {
        localSyntheticMacDrill: 'PASS',
        targetHardwareAcceptance: 'PENDING_TARGET_HARDWARE',
        note: 'This is a local macOS synthetic drill through the real built server/API. Real Windows clean-install/NTFS/ACL/file-locking, external USB, 4 GB/HDD/125% target and owner-witnessed timings remain pending. #84 stays In Progress.',
      },
      environment: { platform: process.platform, arch: process.arch, node: process.version, osRelease: (await import('node:os')).release(), cpu: (await import('node:os')).cpus()[0]?.model ?? 'unknown', totalMemoryMb: Math.round((await import('node:os')).totalmem() / 1048576), hostNote: 'shared macOS development host — NOT the 4 GB Windows target PC' },
      git: { sha: gitSha, branch: gitBranch, dirty: gitDirty },
      method: {
        normalEntryPoints: ['POST /api/backups/passphrase', 'PUT /api/backups/settings', 'POST /api/backups', 'GET /api/backups/status', 'POST /api/sales/quote', 'POST /api/sales', 'POST /api/prescriptions', 'POST /api/prescriptions/:id/verify', 'PUT /api/store', 'POST /api/users', 'GET /api/setup/status', 'POST /api/setup/restore/preflight', 'POST /api/setup/restore/activate', 'restart server → startup apply', 'POST /api/restore/preflight', 'POST /api/restore/activate', 'POST /api/restore/cancel', 'restart server → apply / rollback'],
        backup: 'Encrypted manual backup via POST /api/backups to a separate scratch destination folder (AES-256-GCM + scrypt; archive verified/decrypted by service after write)',
        freshRestore: 'Empty fresh data dir → real fresh-install guided restore endpoints → explicit RESTORE confirmation → stop/restart built server → startup applies staged restore before opening DB → verify via real logins/APIs + direct read-only state snapshot',
        existingRestore: 'Restored fresh install used as existing installation → add later sale → preflight/activate (safety backup + staging only) → safety archive measured/decrypted immediately before cancel → cancel test → re-stage → restart applies → verify previous state replaced and safety archive contains later-sale state',
        rollback: 'Existing install with later sale → stage restore → tamper first byte of staged attachment and update marker sha256/size (pre-swap checks still pass) → restart → post-swap reconciliation must fail and automatically roll back to previous data',
        stateHash: 'Canonical SHA-256 over all non-volatile DB tables/rows (ordered) after stopping the server; volatile tables excluded: sessions, audit_events, backups; users columns updated_at, failed_attempts, locked_until excluded because login updates them. Aggregates/checks from computeReconciliation. Raw values never written to evidence. Source is re-snapshotted after the whole drill to prove it was unchanged.',
        scratch: 'OS temp dirs with .data in the name; source data dir, fresh data dir, backup destination and tampered archive copies are all under scratchRoot and removed before evidence is written (unless --keep-scratch); scratchRemoved is measured from existsSync after rm, not assumed.',
        passphrase: 'Synthetic drill passphrase only; never logged or written to evidence; local backup.key is inside scratch data dir and removed.',
        timing: 'performance.now() around HTTP calls and server start-to-health; warm local SSD, shared Mac; not the ≤30 min 4 GB/HDD target measurement.',
        preImportBackup: 'ON-03 createPreMigrationBackup calls the same createManualBackup engine exercised here and records/verifies the archive before owner approval (source review; not re-exercised in this drill). Existing-install restore independently creates & verifies an encrypted pre-restore safety archive of current data before staging/swap (measured before cancel/restart here).',
        evidenceScan: 'Before writing, JSON + Markdown + server log are scanned for repo/home/scratch/absolute paths, synthetic passphrases, synthetic raw row values (store/phone/Rx/user names), actual-backup filename/hash markers and UUIDs; only hit counts are recorded. Hygiene booleans and PASS checks are derived from this measured scan and actual cleanup.',
      },
      backup: { ...backupSummary, archive: archiveCheck, status: { lastSuccessRecorded: Boolean(statusAfterBackup.json.lastSuccess), passphraseConfigured: statusAfterBackup.json.passphraseConfigured === true, lastFailureClearedWarning: !(statusAfterBackup.json.warnings ?? []).some((w: any) => w.code === 'LAST_BACKUP_FAILED'), warningCodes: (statusAfterBackup.json.warnings ?? []).map((w: any) => w.code) } },
      dataset,
      negativeCases,
      safeExistingCancel: cancelCase,
      safetyBackup,
      rollback: rollbackCase,
      reconciliation: reconcile,
      postRestoreApiChecks: postFreshApi,
      restoreLog: restoreLogSummary,
      timingsMs,
      checks: {} as Record<string, boolean>,
      serverEvents: events.slice(0, 80),
      hardwareBlockers: [
        'Real Windows clean-install restore on the representative 4 GB x64 PC with HDD: portable/installed app, NTFS/ACL/file-locking behaviour and warm/cold disk timing not exercised here.',
        'External USB drive: physical disconnect/reconnect, read-only media, drive-letter change, sleep/lock and genuinely full partition not exercised here (destination was a local scratch folder on the same host).',
        '≤30-minute restore target and memory/CPU pressure on the 4 GB/HDD baseline: not measured; Mac timings are tiny-fixture, warm-SSD observations only.',
        'Power cut / hard reset during the actual file-swap window: rollback-after-post-swap-failure is exercised here, and interrupted-swap states are covered by existing automated tests, but physical power loss is not tested on hardware.',
        'Scheduler only runs while the app is open; no Windows Task Scheduler/Windows service integration or overnight unattended test here.',
        'Real 125% Windows scaling, physical printer/scanner and owner-witnessed timings remain separate pilot gates.',
        'Passphrase custody is the authenticity boundary (no separate signing key/escrow); lost passphrase cannot be recovered. Fresh-install staged restore has no owner-session cancel UI (restart applies; manual abandon = stop app and remove restore-pending.json + restore-staging/); plaintext restore-staging/rollback copies remain under the protected data dir; cross-schema-version restore is rejected by design.',
      ],
      evidenceHygiene: {} as any,
    }

    // Provisional evidence text (checks/hygiene still empty) → measured scan; scan does not depend on the derived booleans.
    const logText = events.join('\n') + '\n'
    const provisionalJson = JSON.stringify(evidence, null, 2) + '\n'
    const provisionalMd = buildMarkdown(evidence, timingsMs, reconcile, negativeCases, safetyBackup, rollbackCase, {})
    const scan = scanEvidenceTexts([provisionalJson, provisionalMd, logText])
    const hygiene = {
      syntheticOnly: scratchContained && scan.actualDataMarkerHits === 0,
      actualOrTrialStoreDataUsed: !scratchContained || scan.actualDataMarkerHits > 0,
      rawRowValuesIncluded: scan.rawMarkerHits > 0,
      absoluteLocalPathsIncluded: scan.pathHits > 0,
      passphraseIncluded: scan.secretHits > 0,
      scratchRemoved,
      scratchContainedUnderTemp: scratchContained,
      scan: {
        passed: scan.passed,
        checkedStrings: scan.checkedStrings,
        checkedBytes: scan.checkedBytes,
        pathHits: scan.pathHits,
        secretHits: scan.secretHits,
        rawMarkerHits: scan.rawMarkerHits,
        actualDataMarkerHits: scan.actualDataMarkerHits,
        uuidHits: scan.uuidHits,
      },
      note: 'Only counts, aggregates, SHA-256 hashes, error codes, timings and sanitized event lines are recorded. No store/customer/patient names, phones, invoice numbers, passphrases, UUIDs or local paths appear (measured scan before writing).',
    }
    const checks = {
      encryptedBackupVerified: backup.json.status === 'verified',
      archiveEncryptedAtRest: archiveCheck.encryptedAtRest,
      freshPreflightVerifiedArchive: pfSummary.checks.every((c: any) => c.ok),
      freshRestoreAppliedOnRestart: restoreLogAfterFresh.at(-1)?.status === 'applied',
      freshRestoreCoreStateEqualsSource: freshCompare.equal,
      freshRestoreAggregatesEqualSource: JSON.stringify(freshState.aggregates) === JSON.stringify(sourceState.aggregates),
      freshRestoreApiLoginAndReads: postFreshApi.archivedOwnerLogin && postFreshApi.addedOwnerLogin && postFreshApi.invoicesReadable && postFreshApi.rxAttachmentReadable,
      rxAttachmentPlaintextPreserved: rxPlainAfter === rxPlainBefore,
      extraOwnerAndRolesPreserved: (roleCounts.owner ?? 0) >= 2 && usernamesRestored.includes(EXTRA_OWNER.username),
      storeSettingsPreserved: postFreshApi.storeNameMatches && postFreshApi.receiptWidthMatches && postFreshApi.phoneMatches,
      invalidInputsRejectedWithoutStaging: negativeCases.filter((c) => c.case.startsWith('fresh_restore_') && c.case !== 'fresh_restore_unconfirmed_activation').every((c) => c.passed === true),
      unconfirmedActivationRejected: negativeCases.find((c) => c.case === 'fresh_restore_unconfirmed_activation')?.passed === true,
      unavailableDestinationFailedSafely: negativeCases.find((c) => c.case === 'backup_destination_unavailable')?.passed === true,
      existingInstallSafetyBackupCreatedBeforeSwap: safetyBackup.presentAndVerifiedBeforeSwap === true && safetyBackup.currentSalesIncluded && safetyBackup.currentStateIncluded && safetyBackup.decryptedWithPassphrase,
      existingInstallCancelKeptData: cancelCase.passed,
      existingInstallApplyReturnedToArchiveState: existingCompare.equal,
      existingInstallLaterSaleReplaced: laterGone.status === 404,
      rollbackRestoredPreviousData: rollbackCase.passed,
      sourceStateUnchangedAfterDrill: sourceAfterCompare.equal,
      evidenceHygieneScanClean: scan.passed && hygiene.rawRowValuesIncluded === false && hygiene.absoluteLocalPathsIncluded === false && hygiene.passphraseIncluded === false && hygiene.actualOrTrialStoreDataUsed === false,
      noRawActualDataUsed: scratchContained && scan.actualDataMarkerHits === 0 && scan.rawMarkerHits === 0 && scan.pathHits === 0 && scan.secretHits === 0 && hygiene.actualOrTrialStoreDataUsed === false,
      scratchCleanupVerified,
    }
    evidence.checks = checks
    evidence.evidenceHygiene = hygiene
    // Re-scan the FINAL text (with checks/hygiene added) and assert the measured hygiene before writing anything.
    const finalJson = JSON.stringify(evidence, null, 2) + '\n'
    const finalMd = buildMarkdown(evidence, timingsMs, reconcile, negativeCases, safetyBackup, rollbackCase, checks) + '\n'
    const finalScan = scanEvidenceTexts([finalJson, finalMd, logText])
    assertTrue(finalScan.passed && finalScan.pathHits === 0 && finalScan.secretHits === 0 && finalScan.rawMarkerHits === 0 && finalScan.actualDataMarkerHits === 0 && finalScan.uuidHits === 0, `final evidence scan failed: ${JSON.stringify({ pathHits: finalScan.pathHits, secretHits: finalScan.secretHits, rawMarkerHits: finalScan.rawMarkerHits, actualDataMarkerHits: finalScan.actualDataMarkerHits, uuidHits: finalScan.uuidHits })}`)
    assertTrue(Object.values(checks).every((v) => v === true), `some drill checks failed: ${Object.entries(checks).filter(([, v]) => v !== true).map(([k]) => k).join(',')}`)
    allPassed = true

    writeFileSync(join(outDir, 'drill.json'), finalJson)
    writeFileSync(join(outDir, 'drill.md'), finalMd)
    writeFileSync(join(outDir, 'server-events.log'), logText)
    console.log(JSON.stringify({
      ok: true,
      outDir,
      status: evidence.status,
      git: evidence.git,
      archive: { bytes: archiveCheck.bytes, sha256Prefix: archiveSha.slice(0, 16), encrypted: archiveCheck.encryptedAtRest },
      dataset: { sales: sourceState.aggregates.sales, saleableBase: sourceState.aggregates.stockSaleableBase, customerBalancePaise: sourceState.aggregates.customerBalancePaise, users: sourceState.aggregates.users, owners: sourceState.aggregates.owners, rxAttachments: sourceState.aggregates.rxAttachments },
      negativeCases: negativeCases.map((c) => ({ case: c.case, status: c.status ?? null, errorCode: c.errorCode ?? null, passed: c.passed })),
      freshRestoreEqualSource: freshCompare.equal,
      existingApplyEqualSource: existingCompare.equal,
      rollbackEqualPrevious: rollbackCompare.equal,
      sourceUnchangedAfterDrill: sourceAfterCompare.equal,
      safetyBackup: { kind: safetyBackup.kind, presentAndVerifiedBeforeSwap: safetyBackup.presentAndVerifiedBeforeSwap, currentSalesIncluded: safetyBackup.currentSalesIncluded, currentStateIncluded: safetyBackup.currentStateIncluded },
      evidenceHygiene: { syntheticOnly: hygiene.syntheticOnly, actualOrTrialStoreDataUsed: hygiene.actualOrTrialStoreDataUsed, rawRowValuesIncluded: hygiene.rawRowValuesIncluded, absoluteLocalPathsIncluded: hygiene.absoluteLocalPathsIncluded, passphraseIncluded: hygiene.passphraseIncluded, scratchRemoved: hygiene.scratchRemoved, scanPassed: hygiene.scan.passed, scan: hygiene.scan },
      timingsMs,
      checksPassed: Object.values(checks).filter(Boolean).length,
      checksTotal: Object.keys(checks).length,
      serverEvents: events.length,
      scratch: scratchRemoved ? 'removed' : (keepScratch ? scratchRoot : 'NOT REMOVED'),
      allPassed,
    }, null, 2))
    console.log(JSON.stringify({
      ok: true,
      outDir,
      status: evidence.status,
      git: evidence.git,
      archive: { bytes: archiveCheck.bytes, sha256Prefix: archiveSha.slice(0, 16), encrypted: archiveCheck.encryptedAtRest },
      dataset: { sales: sourceState.aggregates.sales, saleableBase: sourceState.aggregates.stockSaleableBase, customerBalancePaise: sourceState.aggregates.customerBalancePaise, users: sourceState.aggregates.users, owners: sourceState.aggregates.owners, rxAttachments: sourceState.aggregates.rxAttachments },
      negativeCases: negativeCases.map((c) => ({ case: c.case, status: c.status ?? null, errorCode: c.errorCode ?? null, passed: c.passed })),
      freshRestoreEqualSource: freshCompare.equal,
      existingApplyEqualSource: existingCompare.equal,
      rollbackEqualPrevious: rollbackCompare.equal,
      safetyBackup: { kind: safetyBackup.kind, currentSalesIncluded: safetyBackup.currentSalesIncluded, currentStateIncluded: safetyBackup.currentStateIncluded },
      timingsMs,
      checksPassed: Object.values(checks).filter(Boolean).length,
      checksTotal: Object.keys(checks).length,
      serverEvents: events.length,
      scratch: keepScratch ? scratchRoot : 'removed',
      allPassed,
    }, null, 2))
  } catch (error) {
    console.error(`[sys14-drill] FAILED: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
    process.exitCode = 1
  } finally {
    try { await stopServer(fresh) } catch { /* ignore */ }
    try { await stopServer(source) } catch { /* ignore */ }
    try { await stopServer(server) } catch { /* ignore */ }
    const logs = logsByPhase.flatMap((e) => redactLogs(e.lines.join('').split('\n').filter(Boolean), scratchRoot, destDir))
    if (logs.length && !allPassed) {
      try { mkdirSync(outDir, { recursive: true }); writeFileSync(join(outDir, 'failure-events.log'), logs.join('\n') + '\n') } catch { /* ignore */ }
      console.error('--- sanitized failure events ---')
      console.error(logs.slice(-40).join('\n'))
    }
    if (!keepScratch) {
      try { rmSync(scratchRoot, { recursive: true, force: true }) } catch { /* ignore */ }
    } else {
      console.error(`[sys14-drill] kept scratch at ${scratchRoot}`)
    }
  }
}

function buildMarkdown(e: any, t: Record<string, number | null>, r: any, negatives: any[], safety: any, rollback: any, checks: Record<string, boolean>): string {
  const lines: string[] = []
  const p = (...s: string[]): void => { lines.push(...s) }
  p(
    '# SYS-14 (#84) — encrypted backup → fresh-install restore acceptance drill (local synthetic)',
    '',
    `Generated: ${e.generatedAt} · status: **${e.status}** · git: \`${e.git.sha ?? 'n/a'}\` (${e.git.branch ?? 'n/a'}${e.git.dirty ? ', dirty' : ''})`,
    '',
    '> **Local macOS synthetic drill: PASS. Target-hardware acceptance: PENDING_TARGET_HARDWARE.** This runs the real built server/API on synthetic demo data in scratch directories. Real Windows clean-install/NTFS/ACL/file-locking, external USB, 4 GB/HDD/125% target and owner-witnessed timings remain pending; **#84 stays In Progress**.',
    '',
    `Synthetic-only: **${e.evidenceHygiene.syntheticOnly ? 'yes' : 'NO'}** · actual/kept-trial data used: **${e.evidenceHygiene.actualOrTrialStoreDataUsed ? 'YES' : 'no'}** · raw row values in evidence: **${e.evidenceHygiene.rawRowValuesIncluded ? 'YES' : 'no'}** · absolute local paths: **${e.evidenceHygiene.absoluteLocalPathsIncluded ? 'YES' : 'no'}** · passphrase in evidence: **${e.evidenceHygiene.passphraseIncluded ? 'YES' : 'no'}** · scratch removed: **${e.evidenceHygiene.scratchRemoved}** · measured evidence scan: **${e.evidenceHygiene.scan?.passed ? 'PASS' : 'FAIL'}** (${e.evidenceHygiene.scan?.checkedBytes ?? 0} bytes; path=${e.evidenceHygiene.scan?.pathHits}, secret=${e.evidenceHygiene.scan?.secretHits}, raw=${e.evidenceHygiene.scan?.rawMarkerHits}, actual=${e.evidenceHygiene.scan?.actualDataMarkerHits}, uuid=${e.evidenceHygiene.scan?.uuidHits})`,
    '',
    '## Environment',
    '',
    `- ${e.environment.platform} ${e.environment.arch}, Node ${e.environment.node}, ${e.environment.cpu}, ${e.environment.totalMemoryMb} MB RAM — ${e.environment.hostNote}`,
    '- Built server `dist/server.mjs`; real HTTP/CSRF/cookie auth; real SQLite WAL + durable sales; normal fresh-install `/api/setup/restore/*` and owner `/api/restore/*` routes.',
    '',
    '## What was exercised',
    '',
    '1. **Synthetic dataset through normal APIs:** 2 posted invoices (1 cash pack = 10 base units, 1 credit pack = 10 base units → customer ledger balance), 1 verified prescription with encrypted PNG attachment, extra owner user, changed store name, phone and receipt-width settings.',
    '2. **Encrypted manual backup** via `POST /api/backups` after configuring a synthetic passphrase and scratch destination; verified archive is `PHARMBK1`, contains no plaintext store/user/Rx/SKU markers or SQLite header; SHA-256 matches; last-success status verified.',
    '3. **Fresh install guided restore:** empty data dir → real `/api/setup/restore/preflight` → explicit `RESTORE` confirmation → `/api/setup/restore/activate` → stop/restart server → startup applies before opening DB → login/API reads + full DB state reconciliation.',
    '4. **Existing-install restore:** add later sale → owner preflight shows delta −1 → activate creates **encrypted `pre-restore` safety backup of current data (including later sale)** → cancel keeps data → re-stage → restart applies → later sale replaced by archive state; safety backup remains.',
    '5. **Rollback:** add another later sale → stage restore → tamper staged attachment (marker sha256/size updated so pre-swap passes) → restart → post-swap reconciliation fails, automatic rollback, server healthy with previous data; restore-log `rolled_back`; safety backup retained.',
    '',
    '## Reconciliation (sanitized aggregates & hashes)',
    '',
    '| Evidence | Result |',
    '| --- | --- |',
    `| Source ↔ fresh restore canonical DB state (all non-volatile tables/rows) | **${r.sourceVsFreshRestore.equal ? 'MATCH' : 'MISMATCH'}** · ${r.sourceVsFreshRestore.comparedTables} tables · ${r.sourceVsFreshRestore.hashedRows} rows · aggregate mismatches ${r.sourceVsFreshRestore.aggregateMismatch.length} · hash mismatches ${r.sourceVsFreshRestore.hashMismatches.length} |`,
    `| Source ↔ existing-install apply | **${r.sourceVsExistingInstallApply.equal ? 'MATCH' : 'MISMATCH'}** |`,
    `| Pre-rollback state ↔ after rollback | **${r.preRollbackStateVsAfterRollback.equal ? 'MATCH' : 'MISMATCH'}** |`,
    `| Source re-snapshotted after whole drill ↔ initial source | **${r.sourceAfterDrill?.equal ? 'MATCH' : 'MISMATCH'}** (aggregate mismatches ${r.sourceAfterDrill?.aggregateMismatch?.length ?? 'n/a'}, hash mismatches ${r.sourceAfterDrill?.hashMismatches?.length ?? 'n/a'}) |`,
    `| Preflight aggregates ↔ source aggregates | **${r.preflightAggregatesMatchSource ? 'MATCH' : 'MISMATCH'}** |`,
    `| Restored counts ↔ preflight counts (core; audit_events/sessions excluded as volatile) | **${r.restoredCountsVsPreflightCore.equal ? 'MATCH' : 'MISMATCH'}** · audit delta ${r.auditDeltaAfterFreshRestore} · sessions delta ${r.sessionsDeltaAfterFreshRestore} |`,
    '',
    'Key aggregates after fresh restore (equal to source):',
    '',
    '| Aggregate | Value |',
    '| --- | ---: |',
    `| Posted sales / invoices | ${r.aggregatesAfterFreshRestore.sales} (posted ${r.aggregatesAfterFreshRestore.postedSales}) |`,
    `| Invoice total (paise) | ${r.aggregatesAfterFreshRestore.invoiceTotalPaise} |`,
    `| Sale lines total (paise) | ${r.aggregatesAfterFreshRestore.saleLineTotalPaise} |`,
    `| Lots / received base qty | ${r.aggregatesAfterFreshRestore.lots} / ${r.aggregatesAfterFreshRestore.receivedBaseQty} |`,
    `| Stock movements / saleable base qty | ${r.aggregatesAfterFreshRestore.stockMovements} / ${r.aggregatesAfterFreshRestore.stockSaleableBase} |`,
    `| Ledger entries / customer balance (paise) | ${r.aggregatesAfterFreshRestore.ledgerEntries} / ${r.aggregatesAfterFreshRestore.customerBalancePaise} |`,
    `| Users / active / active owners | ${r.aggregatesAfterFreshRestore.users} / ${r.aggregatesAfterFreshRestore.activeUsers} / ${r.aggregatesAfterFreshRestore.owners} |`,
    `| Attachments / Rx attachments / bytes | ${r.aggregatesAfterFreshRestore.attachments} / ${r.aggregatesAfterFreshRestore.rxAttachments} / ${r.aggregatesAfterFreshRestore.attachmentBytes} |`,
    '',
    `- **Rx attachment plaintext SHA-256 preserved:** \`${e.dataset.rxAttachmentPlaintextSha256.slice(0, 24)}…\` (read through real pharmacist API before and after; matches).`,
    `- **Archived logins:** owner, cashier, pharmacist and the added second owner all signed in on the restored install; role counts: ${JSON.stringify(e.postRestoreApiChecks.roleCounts)}; store name, phone and receipt-width settings restored.`,
    `- **Volatile exclusions (documented):** tables ${r.sourceVsFreshRestore.excludedTables.join(', ')}; users columns ${r.sourceVsFreshRestore.excludedUserColumns.join(', ')} — login/backup metadata, not business state.`,
    '',
    '## Negative cases & safety controls',
    '',
    '| Case | Status / error code | Passed |',
    '| --- | --- | --- |',
  )
  for (const n of negatives) p(`| ${n.case} | ${n.status ?? '—'} / ${n.errorCode ?? n.restoreLogError ?? '—'} | ${n.passed ? 'PASS' : 'FAIL'} |`)
  p(
    '',
    `- **Pre-restore safety backup (before swap, existing install):** kind \`${safety.kind}\`, SHA-256 \`${safety.sha256.slice(0, 16)}…\`, ${safety.bytes} bytes; decrypts with passphrase; manifest includes current data (sales=${safety.manifestSales}, currentStateIncluded=${safety.currentStateIncluded}); archive SHA matches activation response; retained after apply.`,
    `- **Rollback:** restore-log \`${rollback.restoreLogStatus}\` / ${rollback.errorCode} (sanitized: “${rollback.restoreLogErrorSanitized}”); previous data active (later sale readable), state hash equals pre-attempt state; rollback artifacts present; safety backup retained.`,
    '',
    '## Timing (Mac local observation only — NOT the ≤30-minute target measurement)',
    '',
    '| Step | ms |',
    '| --- | ---: |',
  )
  for (const [k, v] of Object.entries(t)) p(`| ${k} | ${v ?? '—'} |`)
  p(
    '',
    'Tiny synthetic dataset on a warm local SSD; shared Mac. The ≤30-minute restore target on the 4 GB/HDD Windows baseline remains pending.',
    '',
    '## Checks',
    '',
    ...Object.entries(checks).map(([k, v]) => `- ${v ? 'PASS' : 'FAIL'} — \`${k}\``),
    '',
    '## Remaining hardware blockers (#84 stays In Progress)',
    '',
    ...e.hardwareBlockers.map((b: string) => `- ${b}`),
    '',
    '## Evidence & reproduce',
    '',
    '```bash',
    'npm ci && npm run build',
    'npx tsx scripts/sys14-restore-drill.ts --out-dir docs/validation/sys14-restore-drill-2026-12-23',
    '```',
    '',
    'Sanitized evidence: `drill.json` (machine-readable), this file, `server-events.log` (paths redacted). Raw scratch data dirs/archives are removed after the run.',
    '',
  )
  return lines.join('\n')
}

main().catch((error) => {
  console.error(`[sys14-drill] unhandled: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  process.exitCode = 1
})
