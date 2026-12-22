#!/usr/bin/env node
// Local mock of the host pairing + OCR intake endpoints owned by task-5, used to
// exercise the Android companion end-to-end before/while the real host routes are
// merged. Behaviour follows the contract agreed with coder-purchasing:
//
//   POST /api/devices/pair    {code, name} -> {deviceId, token, storeId, deviceName, authorizedAt}
//       400 PAIRING_CODE_INVALID | 410 PAIRING_CODE_EXPIRED | 409 PAIRING_CODE_USED
//   POST /api/ocr/scans       Authorization: Bearer <token>; package JSON (schemaVersion 1)
//       201 {scanId, status:'received', issues:[]} | 200 duplicate | 409 SCAN_ID_CONFLICT
//       401 INVALID_DEVICE_TOKEN | 401 DEVICE_REVOKED | 400 VALIDATION_ERROR
//   GET  /__mock/state, POST /__mock/new-code, POST /__mock/revoke  (test helpers)
//
// This is a TEST DOUBLE, not the production host. It applies the same public
// package validation as android/tools/validate-scan-package.mjs and records
// received packages for inspection. No real OCR parsing is performed here.
//
// Usage:
//   node android/tools/mock-host.mjs --port 8787 --code PAIR2026 \
//        --out-dir /tmp/pharmacy-mock [--ttl-ms 300000] [--expired-code OLDCODE1]
//        [--used-code USED0001] [--reject-uploads N] [--revoke-after-upload]
import { createHash, randomBytes } from 'node:crypto'
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { validateScanPackage } from './validate-scan-package.mjs'

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

function parseArgs(argv) {
  const opts = {
    port: 8787,
    host: '0.0.0.0',
    code: null,
    ttlMs: 5 * 60 * 1000,
    expiredCodes: [],
    usedCodes: [],
    outDir: null,
    rejectUploads: 0,
    revokeAfterUpload: false,
    quiet: false,
    storeName: 'Shree Medical Store, Pune',
  }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    const next = () => argv[++i]
    if (a === '--port') opts.port = Number(next())
    else if (a === '--host') opts.host = next()
    else if (a === '--code') opts.code = String(next()).toUpperCase()
    else if (a === '--ttl-ms') opts.ttlMs = Number(next())
    else if (a === '--expired-code') opts.expiredCodes.push(String(next()).toUpperCase())
    else if (a === '--used-code') opts.usedCodes.push(String(next()).toUpperCase())
    else if (a === '--out-dir') opts.outDir = next()
    else if (a === '--reject-uploads') opts.rejectUploads = Number(next())
    else if (a === '--revoke-after-upload') opts.revokeAfterUpload = true
    else if (a === '--quiet') opts.quiet = true
    else if (a === '--store-name') opts.storeName = String(next())
    else if (a === '--help' || a === '-h') {
      console.log('node android/tools/mock-host.mjs --port 8787 --code PAIR2026 --out-dir /tmp/pharmacy-mock [--ttl-ms N] [--expired-code X] [--used-code Y] [--reject-uploads N] [--revoke-after-upload]')
      process.exit(0)
    } else {
      throw new Error(`Unknown option: ${a}`)
    }
  }
  return opts
}

function randomCode() {
  let s = ''
  for (let i = 0; i < 8; i += 1) s += ALPHABET[randomBytes(1)[0] % ALPHABET.length]
  return s
}

const opts = parseArgs(process.argv.slice(2))
const STATE = {
  startedAt: new Date().toISOString(),
  codes: new Map(), // code -> { expiresAt, used }
  devices: new Map(), // deviceId -> { token, name, storeId, authorizedAt, revoked }
  tokens: new Map(), // token -> deviceId
  scans: new Map(), // scanId -> { payloadHash, receivedAt, deviceId, summary }
  rejectRemaining: opts.rejectUploads,
  uploadsOk: 0,
}
const validCode = opts.code || randomCode()
STATE.codes.set(validCode, { expiresAt: Date.now() + opts.ttlMs, used: false })
for (const c of opts.expiredCodes) STATE.codes.set(c.toUpperCase(), { expiresAt: Date.now() - 1000, used: false })
for (const c of opts.usedCodes) STATE.codes.set(c.toUpperCase(), { expiresAt: Date.now() + opts.ttlMs, used: true })
if (opts.outDir) mkdirSync(opts.outDir, { recursive: true })

function log(...args) {
  if (!opts.quiet) console.log(`[mock ${new Date().toISOString().slice(11, 19)}]`, ...args)
}

function send(res, status, body) {
  const json = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(json), 'Cache-Control': 'no-store' })
  res.end(json)
}

function sendError(res, status, code, message, details) {
  send(res, status, { error: { code, message, ...(details === undefined ? {} : { details }) } })
}

function readBody(req, limit = 12 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(Object.assign(new Error('payload too large'), { status: 413 }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function parseJson(text) {
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false, value: null }
  }
}

function summarizePayload(pkg) {
  const page = Array.isArray(pkg.pages) ? pkg.pages[0] : null
  const rows = Array.isArray(page?.rows) ? page.rows : []
  return {
    blocks: Array.isArray(page?.blocks) ? page.blocks.length : 0,
    rows: rows.length,
    firstRows: rows.slice(0, 8).map((r) => r.text),
    imageBytes: pkg.imageBase64 ? Buffer.from(pkg.imageBase64, 'base64').length : 0,
    imageSha256: pkg.imageSha256,
    sourceChannel: pkg.sourceChannel,
    capturedAt: pkg.capturedAt,
    qualityWarnings: pkg.quality?.warnings ?? [],
  }
}

function listState() {
  return {
    startedAt: STATE.startedAt,
    storeName: opts.storeName,
    codes: [...STATE.codes.entries()].map(([code, v]) => ({ code, used: v.used, expired: Date.now() > v.expiresAt, expiresAt: new Date(v.expiresAt).toISOString() })),
    devices: [...STATE.devices.entries()].map(([deviceId, d]) => ({ deviceId, name: d.name, storeId: d.storeId, revoked: d.revoked, authorizedAt: d.authorizedAt })),
    scans: [...STATE.scans.entries()].map(([scanId, s]) => ({ scanId, ...s })),
    rejectRemaining: STATE.rejectRemaining,
    uploadsOk: STATE.uploadsOk,
  }
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost')
  const path = url.pathname
  if (req.method === 'GET' && path === '/__mock/state') return send(res, 200, listState())
  if (req.method === 'GET' && path === '/api/health') return send(res, 200, { ok: true, mock: true, service: 'pharmacy-poc-mock' })
  if (req.method === 'GET' && path === '/api/setup/status') {
    // Mirrors the real public setup status endpoint (includes storeName once set up).
    return send(res, 200, { needsSetup: false, hasStore: true, hasUsers: true, storeName: opts.storeName })
  }

  if (req.method === 'POST' && path === '/__mock/new-code') {
    const code = randomCode()
    STATE.codes.set(code, { expiresAt: Date.now() + opts.ttlMs, used: false })
    log(`new code ${code}`)
    return send(res, 201, { code, expiresAt: new Date(Date.now() + opts.ttlMs).toISOString() })
  }
  if (req.method === 'POST' && path === '/__mock/revoke') {
    const body = parseJson(await readBody(req))
    const deviceId = body.ok ? body.value?.deviceId : null
    const device = STATE.devices.get(deviceId) ?? [...STATE.devices.values()][0]
    if (!device) return sendError(res, 404, 'MOCK_NO_DEVICE', 'no device to revoke')
    device.revoked = true
    log(`revoked device ${device.deviceId}`)
    return send(res, 200, { revoked: device.deviceId })
  }

  if (req.method === 'POST' && path === '/api/devices/pair') {
    const body = parseJson(await readBody(req, 64 * 1024))
    if (!body.ok || typeof body.value !== 'object' || body.value === null) {
      return sendError(res, 400, 'VALIDATION_ERROR', 'Body must be JSON {code, name}')
    }
    const code = String(body.value.code ?? '').trim().toUpperCase()
    const name = String(body.value.name ?? '').trim() || 'Android device'
    const entry = STATE.codes.get(code)
    if (!entry) {
      log(`pair ${code || '<empty>'} -> 400 invalid`)
      return sendError(res, 400, 'PAIRING_CODE_INVALID', 'Pairing code is not valid')
    }
    if (entry.used) {
      log(`pair ${code} -> 409 used`)
      return sendError(res, 409, 'PAIRING_CODE_USED', 'Pairing code was already used')
    }
    if (Date.now() > entry.expiresAt) {
      log(`pair ${code} -> 410 expired`)
      return sendError(res, 410, 'PAIRING_CODE_EXPIRED', 'Pairing code has expired')
    }
    entry.used = true
    const deviceId = `dev_${randomBytes(5).toString('hex')}`
    const token = randomBytes(32).toString('hex')
    const device = {
      deviceId,
      token,
      name,
      storeId: 'store_mock_1',
      authorizedAt: new Date().toISOString(),
      revoked: false,
    }
    STATE.devices.set(deviceId, device)
    STATE.tokens.set(token, deviceId)
    log(`pair ${code} -> 200 device=${deviceId} name="${name}"`)
    return send(res, 200, { deviceId, token, storeId: device.storeId, deviceName: name, authorizedAt: device.authorizedAt })
  }

  if (req.method === 'POST' && path === '/api/ocr/scans') {
    const auth = req.headers.authorization || ''
    const m = /^Bearer\s+(.+)$/i.exec(auth)
    if (!m) {
      log('scan -> 401 missing bearer')
      return sendError(res, 401, 'INVALID_DEVICE_TOKEN', 'Authorization: Bearer <device token> is required')
    }
    const deviceId = STATE.tokens.get(m[1].trim())
    const device = deviceId ? STATE.devices.get(deviceId) : null
    if (!device) {
      log('scan -> 401 unknown token')
      return sendError(res, 401, 'INVALID_DEVICE_TOKEN', 'Device token is not recognised')
    }
    if (device.revoked) {
      log(`scan -> 401 revoked device=${device.deviceId}`)
      return sendError(res, 401, 'DEVICE_REVOKED', 'Device was revoked')
    }
    let raw
    try {
      raw = await readBody(req)
    } catch (error) {
      return sendError(res, error.status ?? 400, 'INVALID_BODY', String(error.message ?? error))
    }
    const parsed = parseJson(raw)
    if (!parsed.ok) return sendError(res, 400, 'INVALID_JSON', 'Body is not valid JSON')
    const pkg = parsed.value
    const vr = validateScanPackage(pkg)
    if (!vr.ok) {
      log(`scan from ${device.deviceId} -> 400 validation: ${vr.errors.slice(0, 3).join('; ')}`)
      return sendError(res, 400, 'VALIDATION_ERROR', 'Scan package validation failed', vr.errors)
    }
    const scanId = pkg.scanId
    const payloadHash = createHash('sha256').update(raw).digest('hex')
    const existing = STATE.scans.get(scanId)
    if (existing) {
      if (existing.payloadHash === payloadHash) {
        log(`scan ${scanId} -> 200 duplicate`)
        return send(res, 200, { scanId, status: 'received', issues: [], duplicate: true })
      }
      log(`scan ${scanId} -> 409 conflict`)
      return sendError(res, 409, 'SCAN_ID_CONFLICT', 'scanId was already used with a different payload')
    }
    if (STATE.rejectRemaining > 0) {
      STATE.rejectRemaining -= 1
      log(`scan ${scanId} -> 503 simulated outage (remaining ${STATE.rejectRemaining})`)
      return sendError(res, 503, 'MOCK_UNAVAILABLE', 'Mock host: simulated temporary outage; retry')
    }
    const summary = summarizePayload(pkg)
    const record = { payloadHash, receivedAt: new Date().toISOString(), deviceId: device.deviceId, deviceName: device.name, ...summary }
    STATE.scans.set(scanId, record)
    STATE.uploadsOk += 1
    if (opts.outDir) {
      writeFileSync(join(opts.outDir, `scan-${scanId}.json`), raw)
      appendFileSync(join(opts.outDir, 'receipts.jsonl'), `${JSON.stringify({ scanId, ...record })}\n`)
    }
    if (opts.revokeAfterUpload) {
      device.revoked = true
      log(`auto-revoked device ${device.deviceId} after upload`)
    }
    log(`RECEIVED scanId=${scanId} device=${device.deviceId} blocks=${summary.blocks} rows=${summary.rows} image=${summary.imageBytes}B warnings=${summary.qualityWarnings.length}`)
    log(`  first rows: ${summary.firstRows.map((r) => JSON.stringify(r)).join(' / ')}`)
    return send(res, 201, { scanId, status: 'received', issues: [], duplicate: false })
  }

  return sendError(res, 404, 'NOT_FOUND', `No mock route for ${req.method} ${path}`)
}

const server = createServer((req, res) => {
  handle(req, res).catch((error) => {
    console.error('[mock] handler error:', error)
    if (!res.headersSent) sendError(res, 500, 'MOCK_ERROR', String(error?.message ?? error))
  })
})

server.listen(opts.port, opts.host, () => {
  log(`mock host listening on http://${opts.host}:${opts.port}`)
  log(`valid pairing code: ${validCode} (TTL ${Math.round(opts.ttlMs / 1000)}s, single use)`)
  if (opts.expiredCodes.length) log(`expired codes: ${opts.expiredCodes.join(', ')}`)
  if (opts.usedCodes.length) log(`used codes: ${opts.usedCodes.join(', ')}`)
  if (opts.outDir) log(`writing received packages to ${opts.outDir}`)
  if (opts.rejectUploads) log(`will reject the first ${opts.rejectUploads} upload(s) with 503`)
  if (opts.revokeAfterUpload) log('will revoke the device after the first successful upload')
})

process.on('SIGINT', () => server.close(() => process.exit(0)))
process.on('SIGTERM', () => server.close(() => process.exit(0)))
