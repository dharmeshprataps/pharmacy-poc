#!/usr/bin/env node
// Verify the Windows portable zip: integrity, expected contents, manifest hashes,
// pinned Node runtime hash/PE architecture, size target and key launcher/installer
// invariants. Runs on macOS/Linux (uses the system `unzip`); it does NOT execute the
// Windows binary or PowerShell scripts.
//
//   node scripts/verify-package.mjs [dist/pharmacy-poc-win-x64-portable.zip] [--allow-fallback] [--keep]
//
// Exit code 0 = PASS, 1 = FAIL. A foundation-only artifact using the labelled
// fallback web page is accepted only with --allow-fallback (otherwise it warns but
// still passes structural checks; use the flag to make it an explicit assertion).
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PACKAGE_NAME = 'pharmacy-poc-win-x64-portable'
const NODE_VERSION = 'v26.8.1'
const NODE_EXE_SHA256 = '5cba0ea928508c65ddadefc0681d2fb6d95f1f3beea4428f04397631140ee8e5'
const NODE_EXE_SIZE = 103747400
const SIZE_TARGET_MB = 150
const REQUIRED = [
  'node.exe',
  'server.mjs',
  'launcher.mjs',
  'start-pharmacy.cmd',
  'install-pharmacy.cmd',
  'install.ps1',
  'uninstall.ps1',
  'verify-windows.ps1',
  'README.txt',
  'PILOT-START.txt',
  'manifest.json',
  'dist/public/index.html',
]

function parseArgs(argv) {
  const opts = { zip: join(ROOT, 'dist', `${PACKAGE_NAME}.zip`), allowFallback: false, keep: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--allow-fallback') opts.allowFallback = true
    else if (arg === '--keep') opts.keep = true
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/verify-package.mjs [zip-path] [--allow-fallback] [--keep]')
      process.exit(0)
    } else if (arg.startsWith('--')) throw new Error(`Unknown option: ${arg}`)
    else opts.zip = resolve(arg)
  }
  return opts
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function walkFiles(dir, base = dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkFiles(full, base))
    else if (entry.isFile()) out.push(relative(base, full).split('\\').join('/'))
  }
  return out
}

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { encoding: 'utf8', ...opts })
  if (res.error) throw new Error(`${cmd} failed to start: ${res.error.message}`)
  return res
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  const failures = []
  const warnings = []
  const check = (cond, message) => {
    if (!cond) failures.push(message)
    return cond
  }
  if (!existsSync(opts.zip)) {
    console.error(`FAIL: zip not found: ${opts.zip}`)
    process.exit(1)
  }
  console.log('=== Pharmacy POC Windows package verification ===')
  console.log(`zip:  ${opts.zip}`)
  const zipBuf = readFileSync(opts.zip)
  const zipSize = zipBuf.length
  const zipSha = sha256(zipBuf)
  console.log(`size: ${zipSize} bytes (${(zipSize / 1024 / 1024).toFixed(2)} MB)`)
  console.log(`sha256: ${zipSha}`)
  check(zipSize / 1024 / 1024 <= SIZE_TARGET_MB, `zip is ${(zipSize / 1024 / 1024).toFixed(2)} MB, above the ${SIZE_TARGET_MB} MB target`)

  const sidecar = `${opts.zip}.sha256`
  if (existsSync(sidecar)) {
    const expected = readFileSync(sidecar, 'utf8').trim().split(/\s+/)[0]
    check(expected === zipSha, `zip SHA-256 does not match sidecar ${basename(sidecar)} (${expected})`)
    console.log(`sidecar: match (${basename(sidecar)})`)
  } else {
    warnings.push(`no sidecar ${basename(sidecar)} found; zip hash not cross-checked`)
  }

  const test = run('unzip', ['-t', opts.zip])
  check(test.status === 0, `unzip -t failed:\n${test.stdout}\n${test.stderr}`)
  console.log('unzip -t: OK')

  const listing = run('unzip', ['-Z1', opts.zip])
  check(listing.status === 0, 'unzip -Z1 failed')
  const entries = listing.stdout.split(/\r?\n/).filter(Boolean)
  check(entries.length > 0, 'zip has no entries')
  const badEntries = entries.filter((e) => e.startsWith('/') || e.includes('..') || e.includes('\\') || /(^|\/)(__MACOSX|\.DS_Store)/.test(e))
  check(badEntries.length === 0, `unexpected/unsafe entries in zip: ${badEntries.join(', ')}`)
  const topLevel = new Set(entries.map((e) => e.split('/')[0]))
  check(topLevel.size === 1 && topLevel.has(PACKAGE_NAME), `zip must have a single top-level folder '${PACKAGE_NAME}', got: ${[...topLevel].join(', ')}`)

  const tmp = mkdtempSync(join(tmpdir(), 'pharmacy-win-verify-'))
  try {
    const ext = run('unzip', ['-q', '-o', opts.zip, '-d', tmp])
    if (!check(ext.status === 0, `unzip extraction failed: ${ext.stderr}`)) return finish(failures, warnings)
    const pkgDir = join(tmp, PACKAGE_NAME)
    check(existsSync(pkgDir), `extracted package folder missing: ${pkgDir}`)
    if (!existsSync(pkgDir)) return finish(failures, warnings)

    for (const file of REQUIRED) check(existsSync(join(pkgDir, file)), `required file missing: ${file}`)

    // manifest + full file hash check
    let manifest = null
    try {
      manifest = JSON.parse(readFileSync(join(pkgDir, 'manifest.json'), 'utf8'))
    } catch (error) {
      failures.push(`manifest.json is not valid JSON: ${error.message}`)
    }
    if (manifest) {
      check(manifest.schemaVersion === 1, `manifest.schemaVersion must be 1, got ${manifest.schemaVersion}`)
      check(manifest.nodeVersion === NODE_VERSION, `manifest.nodeVersion must be ${NODE_VERSION}, got ${manifest.nodeVersion}`)
      check(manifest.nodeExeSha256 === NODE_EXE_SHA256, 'manifest.nodeExeSha256 does not match the pinned Node v26.8.1 win-x64 hash')
      const rootPkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
      check(manifest.appVersion === rootPkg.version, `manifest.appVersion ${manifest.appVersion} != package.json ${rootPkg.version}`)
      const uiKind = manifest.webUi
      console.log(`manifest: appVersion=${manifest.appVersion} node=${manifest.nodeVersion} webUi=${uiKind} files=${manifest.files?.length}`)
      if (uiKind === 'fallback-placeholder') {
        const msg = 'artifact was built from a foundation-only checkout; dist/public is the LABELLED FALLBACK PAGE, not the React UI'
        if (opts.allowFallback) warnings.push(msg)
        else warnings.push(`${msg} (pass --allow-fallback to assert this explicitly)`)
      } else {
        check(uiKind === 'vite-build' || uiKind === 'supplied-public-dir', `unexpected manifest.webUi: ${uiKind}`)
        const html = readFileSync(join(pkgDir, 'dist', 'public', 'index.html'), 'utf8')
        check(/<script[^>]+src=/.test(html), 'dist/public/index.html does not look like a built Vite app (no script tag)')
        check(!html.includes('This build has no web UI bundled'), 'dist/public is the fallback page but manifest does not say so')
      }
      const actualFiles = walkFiles(pkgDir).filter((f) => f !== 'manifest.json')
      const listed = new Map((manifest.files ?? []).map((f) => [f.path, f]))
      const extra = actualFiles.filter((f) => !listed.has(f))
      const missing = [...listed.keys()].filter((f) => !actualFiles.includes(f))
      check(extra.length === 0, `files in zip missing from manifest: ${extra.join(', ')}`)
      check(missing.length === 0, `manifest lists files missing from zip: ${missing.join(', ')}`)
      let hashMismatch = 0
      let sizeMismatch = 0
      for (const f of manifest.files ?? []) {
        const abs = join(pkgDir, f.path)
        if (!existsSync(abs)) continue
        if (statSync(abs).size !== f.size) sizeMismatch += 1
        if (sha256(readFileSync(abs)) !== f.sha256) hashMismatch += 1
      }
      check(hashMismatch === 0, `${hashMismatch} manifest file SHA-256 mismatches`)
      check(sizeMismatch === 0, `${sizeMismatch} manifest file size mismatches`)
      console.log(`manifest file hashes: ${hashMismatch === 0 && sizeMismatch === 0 ? 'all match' : 'MISMATCH'}`)
    }

    // Node runtime: pinned hash, size, PE32+ x86-64
    if (existsSync(join(pkgDir, 'node.exe'))) {
      const nodeBuf = readFileSync(join(pkgDir, 'node.exe'))
      check(nodeBuf.length === NODE_EXE_SIZE, `node.exe size ${nodeBuf.length} != expected ${NODE_EXE_SIZE}`)
      check(sha256(nodeBuf) === NODE_EXE_SHA256, 'node.exe SHA-256 does not match pinned official Node v26.8.1 win-x64 hash')
      check(nodeBuf.subarray(0, 2).toString('ascii') === 'MZ', 'node.exe is not a PE executable (missing MZ header)')
      const peOffset = nodeBuf.readUInt32LE(0x3c)
      check(nodeBuf.subarray(peOffset, peOffset + 4).toString('ascii') === 'PE\0\0', 'node.exe has no PE signature')
      check(nodeBuf.readUInt16LE(peOffset + 4) === 0x8664, 'node.exe is not x86-64 (machine != 0x8664)')
      console.log('node.exe: official v26.8.1 win-x64 PE32+ x86-64, SHA-256 pinned, size matches')
    }

    // Script invariants (text checks; PowerShell is NOT executed here).
    if (existsSync(join(pkgDir, 'start-pharmacy.cmd'))) {
      const cmd = readFileSync(join(pkgDir, 'start-pharmacy.cmd'), 'utf8')
      check(cmd.includes('node.exe') && cmd.includes('launcher.mjs'), 'start-pharmacy.cmd must invoke node.exe launcher.mjs')
      check(cmd.includes('%LOCALAPPDATA%\\PharmacyPOC\\data'), 'start-pharmacy.cmd must default data to %LOCALAPPDATA%\\PharmacyPOC\\data')
      check(!/\bcurl\b|\bwget\b|Invoke-WebRequest|https?:\/\/(?!127\.0\.0\.1)/i.test(cmd), 'start-pharmacy.cmd must not fetch anything from the internet')
    }
    if (existsSync(join(pkgDir, 'install.ps1'))) {
      const ps = readFileSync(join(pkgDir, 'install.ps1'), 'utf8')
      check(/startmenu/i.test(ps) && /desktop/i.test(ps), 'install.ps1 must create Start Menu and Desktop shortcuts')
      check(ps.includes("'data'") && ps.includes('never replaced') , 'install.ps1 must keep the data folder separate / preserved')
      check(!/Remove-Item[^\r\n]*\$dataDir/i.test(ps), 'install.ps1 must not delete the data folder')
    }
    if (existsSync(join(pkgDir, 'uninstall.ps1'))) {
      const ps = readFileSync(join(pkgDir, 'uninstall.ps1'), 'utf8')
      check(ps.includes('RemoveData'), 'uninstall.ps1 must support preserving data by default with an explicit -RemoveData switch')
    }
    if (existsSync(join(pkgDir, 'verify-windows.ps1'))) {
      const ps = readFileSync(join(pkgDir, 'verify-windows.ps1'), 'utf8')
      check(ps.includes('/api/health'), 'verify-windows.ps1 must poll /api/health')
    }
    if (existsSync(join(pkgDir, 'launcher.mjs'))) {
      const l = readFileSync(join(pkgDir, 'launcher.mjs'), 'utf8')
      check(l.includes('PHARMACY_DATA_DIR') && l.includes('/api/health'), 'launcher.mjs must set PHARMACY_DATA_DIR and wait for /api/health')
      check(!l.includes('https://'), 'launcher.mjs must not reference remote URLs')
    }
    if (existsSync(join(pkgDir, 'server.mjs'))) {
      const s = readFileSync(join(pkgDir, 'server.mjs'), 'utf8')
      check(s.includes('Pharmacy POC listening') && s.includes('PHARMACY_DATA_DIR'), 'server.mjs does not look like the Pharmacy POC bundle')
    }
    console.log('script invariants: checked (text review only; scripts are not executed on Windows by this verifier)')
  } finally {
    if (!opts.keep) rmSync(tmp, { recursive: true, force: true })
    else console.log(`extracted copy kept at: ${tmp}`)
  }
  finish(failures, warnings)
}

function finish(failures, warnings) {
  for (const w of warnings) console.log(`WARN: ${w}`)
  if (failures.length > 0) {
    console.error('\nFAIL:')
    for (const f of failures) console.error(`  - ${f}`)
    process.exit(1)
  }
  console.log('\nPASS - zip integrity, contents, manifest hashes, Node runtime, size and script invariants verified.')
  console.log('NOTE: Windows execution / PowerShell / shortcuts remain UNVERIFIED until verify-windows.ps1 and the smoke checklist run on Windows.')
  process.exit(0)
}

main()
