import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// The Android validator is a plain ESM .mjs under android/tools (outside the TS
// project). Do NOT dynamic-import it through Vite/Vitest: `import(pathToFileURL(...))`
// throws SyntaxError for a file: URL .mjs under the Vitest module runner on Windows
// (windows-latest CI). Instead run the validator CLI in a child node process with
// `--json`; this has no bundler/ESM-runner dependence and behaves the same on every OS.
const VALIDATOR_PATH = fileURLToPath(new URL('../../android/tools/validate-scan-package.mjs', import.meta.url))
const MOCK_HOST_PATH = fileURLToPath(new URL('../../android/tools/mock-host.mjs', import.meta.url))
const REPO_ROOT = resolve(fileURLToPath(new URL('../../', import.meta.url)))

type Validation = { ok: boolean; errors: string[]; warnings: string[]; meta: Record<string, unknown> }

let validatorTmpDir: string | null = null

/** Run the validator CLI as a child process (cross-platform, incl. Windows). */
function validateScanPackage(pkg: unknown): Validation {
  if (!validatorTmpDir) validatorTmpDir = mkdtempSync(join(tmpdir(), 'pharmacy-validate-'))
  const file = join(validatorTmpDir, `package-${randomUUID()}.json`)
  writeFileSync(file, JSON.stringify(pkg), 'utf8')
  const res = spawnSync(process.execPath, [VALIDATOR_PATH, file, '--json'], { encoding: 'utf8', timeout: 30000 })
  if (res.error) throw res.error
  let parsed: { ok?: boolean; results?: Validation[] } | null = null
  try {
    parsed = JSON.parse((res.stdout ?? '').trim()) as { ok?: boolean; results?: Validation[] }
  } catch {
    parsed = null
  }
  if (!parsed || !Array.isArray(parsed.results) || parsed.results.length !== 1) {
    throw new Error(`validator CLI did not return JSON (status ${String(res.status)}): ${String(res.stderr ?? '').slice(0, 500)}`)
  }
  return parsed.results[0]
}

afterAll(() => {
  if (validatorTmpDir) {
    rmSync(validatorTmpDir, { recursive: true, force: true })
    validatorTmpDir = null
  }
})

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

// Minimal byte sequence with a JPEG SOI/APP0 prefix; the validator checks the
// JPEG signature + SHA-256, not whether a decoder can render the pixels.
const TINY_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9])

function validPackage(scanId = randomUUID()): Record<string, any> {
  return {
    schemaVersion: 1,
    scanId,
    capturedAt: '2026-12-22T17:24:26.777Z',
    sourceChannel: 'android',
    mime: 'image/jpeg',
    imageBase64: TINY_JPEG.toString('base64'),
    imageSha256: sha256(TINY_JPEG),
    pages: [
      {
        pageNumber: 1,
        width: 200,
        height: 100,
        blocks: [
          { text: 'Paracetamol 500mg', bbox: { x: 10, y: 10, w: 80, h: 16 }, confidence: 0.91, angle: 0 },
          { text: 'PC-2401', bbox: { x: 110, y: 11, w: 40, h: 14 }, confidence: 0.86, angle: 0 },
        ],
        rows: [
          {
            rowIndex: 0,
            yCenter: 18,
            top: 10,
            bottom: 26,
            text: 'Paracetamol 500mg | PC-2401',
            cells: [
              { text: 'Paracetamol 500mg', bbox: { x: 10, y: 10, w: 80, h: 16 } },
              { text: 'PC-2401', bbox: { x: 110, y: 11, w: 40, h: 14 } },
            ],
          },
        ],
      },
    ],
    quality: { blurScore: 2277, glareFraction: 0.963, contrast: 194, usable: true, warnings: [] },
  }
}

describe('Android scan package validator (schemaVersion 1, host OCR contract)', () => {
  it('accepts the real package exported by the emulator run', () => {
    const dir = join(REPO_ROOT, 'android', 'evidence', 'exports')
    // Android exports and the USB file picker both produce invoice-<date>-<shortid>.json
    const files = readdirSync(dir).filter((f) => /^invoice-.*\.json$/.test(f))
    expect(files.length).toBeGreaterThanOrEqual(1)
    const pkg = JSON.parse(readFileSync(join(dir, files[0]), 'utf8'))
    const result = validateScanPackage(pkg)
    expect(result.errors).toEqual([])
    expect(result.ok).toBe(true)
    expect(result.meta.blocks).toBe(33)
    expect(result.meta.imageBytes).toBe(80924)
    expect(pkg.pages[0].width).toBe(1140)
    expect(pkg.pages[0].height).toBe(1350)
    expect(pkg.pages[0].rows).toHaveLength(10)
    // Pixel bboxes of the synthetic invoice table must sit inside the page.
    for (const block of pkg.pages[0].blocks) {
      expect(block.bbox.x).toBeGreaterThanOrEqual(0)
      expect(block.bbox.x + block.bbox.w).toBeLessThanOrEqual(1140)
      expect(block.bbox.y + block.bbox.h).toBeLessThanOrEqual(1350)
    }
    // The pairing token must never be inside an export.
    expect(JSON.stringify(pkg)).not.toMatch(/"token"\s*:/)
  })

  it('accepts a minimal hand-built package', () => {
    const r = validateScanPackage(validPackage())
    expect(r.errors).toEqual([])
    expect(r.ok).toBe(true)
  })

  it('rejects a mismatched imageSha256', () => {
    const pkg = validPackage()
    pkg.imageSha256 = '0'.repeat(64)
    const r = validateScanPackage(pkg)
    expect(r.ok).toBe(false)
    expect(r.errors.join('\n')).toMatch(/imageSha256 does not match/)
  })

  it('rejects normalized/out-of-page bboxes when width/height are pixel dimensions', () => {
    const pkg = validPackage()
    pkg.pages[0].width = 1
    pkg.pages[0].height = 1
    const r = validateScanPackage(pkg)
    expect(r.ok).toBe(false)
    expect(r.errors.join('\n')).toMatch(/extends outside the page/)
  })

  it('rejects a package carrying a pairing token or unknown secret field', () => {
    const pkg: Record<string, any> = validPackage()
    pkg.device = { deviceId: 'dev_abc', token: 'super-secret' }
    const r = validateScanPackage(pkg)
    expect(r.ok).toBe(false)
    expect(r.errors.join('\n')).toMatch(/device\.token must never be present/)
  })

  it('rejects empty pages/blocks and a wrong mime type', () => {
    const empty = validPackage()
    empty.pages[0].blocks = []
    expect(validateScanPackage(empty).errors.join('\n')).toMatch(/blocks must be a non-empty array/)
    const noPages = validPackage()
    noPages.pages = []
    expect(validateScanPackage(noPages).errors.join('\n')).toMatch(/pages must be a non-empty array/)
    const badMime = validPackage()
    badMime.mime = 'text/plain'
    expect(validateScanPackage(badMime).errors.join('\n')).toMatch(/mime must be one of/)
  })

  it('rejects row candidates whose cell texts do not match the blocks the host parses', () => {
    const pkg = validPackage()
    pkg.pages[0].rows[0].cells[0].text = 'Invented field value'
    const r = validateScanPackage(pkg)
    expect(r.ok).toBe(false)
    expect(r.errors.join('\n')).toMatch(/cells do not match blocks/)
  })
})

function getFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close((err) => (err ? reject(err) : resolvePort(port)))
    })
  })
}

describe('mock OCR host contract (test double aligned with task-5)', () => {
  let base = ''
  let child: ChildProcess | undefined

  beforeAll(async () => {
    // Pick a free loopback port (works on shared/Windows CI runners too).
    const port = await getFreePort()
    base = `http://127.0.0.1:${port}`
    child = spawn(
      process.execPath,
      [MOCK_HOST_PATH, '--port', String(port), '--host', '127.0.0.1', '--code', 'PAIR2026', '--expired-code', 'EXPIRED1', '--used-code', 'USED0001'],
      { cwd: REPO_ROOT, stdio: 'ignore' },
    )
    const deadline = Date.now() + 10000
    let healthy = false
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${base}/api/health`)
        if (res.ok) {
          healthy = true
          break
        }
      } catch {
        /* not up yet */
      }
      await new Promise((r) => setTimeout(r, 150))
    }
    if (!healthy) throw new Error('mock host did not become healthy on test port')
  })

  afterAll(async () => {
    if (child && child.exitCode === null) {
      child.kill('SIGTERM')
      await new Promise<void>((done) => {
        const timer = setTimeout(done, 3000)
        child!.once('exit', () => {
          clearTimeout(timer)
          done()
        })
      })
    }
  })

  async function post(path: string, body: unknown, token?: string) {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    })
    return { status: res.status, body: (await res.json()) as Record<string, any> }
  }

  it('enforces pairing code states: invalid 400, expired 410, used 409, then valid 200 once', async () => {
    expect((await post('/api/devices/pair', { code: 'WRONG999', name: 'test' })).body.error.code).toBe('PAIRING_CODE_INVALID')
    expect((await post('/api/devices/pair', { code: 'EXPIRED1', name: 'test' })).status).toBe(410)
    expect((await post('/api/devices/pair', { code: 'USED0001', name: 'test' })).body.error.code).toBe('PAIRING_CODE_USED')
    const ok = await post('/api/devices/pair', { code: 'PAIR2026', name: 'test phone' })
    expect(ok.status).toBe(200)
    expect(ok.body.deviceId).toMatch(/^dev_/)
    expect(ok.body.token).toMatch(/^[0-9a-f]{64}$/)
    // Single use.
    const again = await post('/api/devices/pair', { code: 'PAIR2026', name: 'test phone' })
    expect(again.status).toBe(409)
    expect(again.body.error.code).toBe('PAIRING_CODE_USED')
  })

  it('rejects missing/unknown tokens, dedupes identical payloads, rejects scanId conflicts and revoked devices', async () => {
    // PAIR2026 was consumed above; create a fresh code through the mock helper.
    const fresh = await fetch(`${base}/__mock/new-code`, { method: 'POST' }).then((r) => r.json() as Promise<{ code: string }>)
    const paired = await post('/api/devices/pair', { code: fresh.code, name: 'test phone 2' })
    expect(paired.status).toBe(200)
    const token = paired.body.token as string

    const missing = await post('/api/ocr/scans', validPackage())
    expect(missing.status).toBe(401)
    expect(missing.body.error.code).toBe('INVALID_DEVICE_TOKEN')
    const unknown = await post('/api/ocr/scans', validPackage(), 'not-a-real-token')
    expect(unknown.status).toBe(401)
    expect(unknown.body.error.code).toBe('INVALID_DEVICE_TOKEN')

    const pkg = validPackage()
    const first = await post('/api/ocr/scans', pkg, token)
    expect(first.status).toBe(201)
    expect(first.body.status).toBe('received')
    expect(first.body.scanId).toBe(pkg.scanId)
    // Same bytes -> same scan (duplicate ack), no second draft.
    const dup = await post('/api/ocr/scans', pkg, token)
    expect(dup.status).toBe(200)
    expect(dup.body.duplicate).toBe(true)
    // Same scanId, different payload -> conflict.
    const changed = { ...pkg, pages: [{ ...pkg.pages[0], blocks: [{ ...pkg.pages[0].blocks[0], text: 'Different text' }], rows: [] }] }
    const conflict = await post('/api/ocr/scans', changed, token)
    expect(conflict.status).toBe(409)
    expect(conflict.body.error.code).toBe('SCAN_ID_CONFLICT')
    // Invalid package -> 400 VALIDATION_ERROR and nothing stored.
    const invalid = validPackage()
    invalid.imageSha256 = 'f'.repeat(64)
    const bad = await post('/api/ocr/scans', invalid, token)
    expect(bad.status).toBe(400)
    expect(bad.body.error.code).toBe('VALIDATION_ERROR')

    // Revoke -> next upload is 401 DEVICE_REVOKED.
    const revoke = await post('/__mock/revoke', { deviceId: paired.body.deviceId })
    expect(revoke.status).toBe(200)
    const revoked = await post('/api/ocr/scans', validPackage(), token)
    expect(revoked.status).toBe(401)
    expect(revoked.body.error.code).toBe('DEVICE_REVOKED')
  })
})

describe('Windows portable package sources (static; Windows execution is verified separately)', () => {
  const winDir = join(REPO_ROOT, 'packaging', 'windows')

  it('ships launcher, per-user installer, uninstaller, smoke check and README', () => {
    for (const file of ['start-pharmacy.cmd', 'launcher.mjs', 'install.ps1', 'uninstall.ps1', 'verify-windows.ps1', 'README.txt', 'fallback-public/index.html']) {
      expect(existsSync(join(winDir, file)), `missing packaging/windows/${file}`).toBe(true)
    }
    expect(existsSync(join(REPO_ROOT, 'scripts', 'build-windows.mjs'))).toBe(true)
    expect(existsSync(join(REPO_ROOT, 'scripts', 'verify-package.mjs'))).toBe(true)
  })

  it('launcher and cmd use the persistent per-user data folder and never a remote origin', () => {
    const cmd = readFileSync(join(winDir, 'start-pharmacy.cmd'), 'utf8')
    expect(cmd).toContain('node.exe')
    expect(cmd).toContain('launcher.mjs')
    expect(cmd).toContain('%LOCALAPPDATA%\\PharmacyPOC\\data')
    expect(cmd).not.toMatch(/https?:\/\//)
    const launcher = readFileSync(join(winDir, 'launcher.mjs'), 'utf8')
    expect(launcher).toContain('PHARMACY_DATA_DIR')
    expect(launcher).toContain("127.0.0.1")
    expect(launcher).toContain('/api/health')
    expect(launcher).not.toMatch(/https?:\/\/(?!127\.0\.0\.1)/)
  })

  it('installer creates shortcuts, keeps data outside app/ and never deletes data; uninstaller preserves data by default', () => {
    const install = readFileSync(join(winDir, 'install.ps1'), 'utf8')
    expect(install).toMatch(/startmenu/i)
    expect(install).toMatch(/desktop/i)
    expect(install).toMatch(/getfolderpath/i)
    expect(install).toContain("Join-Path $InstallDir 'data'")
    expect(install).toContain("Join-Path $InstallDir 'app'")
    expect(install).toContain('NEVER touches')
    expect(install).not.toMatch(/Remove-Item[^\r\n]*\$dataDir/i)
    const uninstall = readFileSync(join(winDir, 'uninstall.ps1'), 'utf8')
    expect(uninstall).toContain('-RemoveData')
    expect(uninstall).toContain('PRESERVED')
  })

  it('fallback page is clearly labelled as a non-UI build (never pretends to be the app)', () => {
    const html = readFileSync(join(winDir, 'fallback-public', 'index.html'), 'utf8')
    expect(html).toContain('This build has no web UI bundled')
    expect(html).toContain('/api/health')
    expect(html).not.toMatch(/https?:\/\//)
  })
})
