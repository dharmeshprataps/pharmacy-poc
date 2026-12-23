#!/usr/bin/env node
// Build the offline Windows portable package for Pharmacy POC.
//
//   node scripts/build-windows.mjs
//
// What it does
//   1. Builds the web UI (vite) and the server bundle (esbuild) from this checkout.
//   2. Fetches the official Node.js v26.8.1 win-x64 node.exe (or reuses a cached /
//      explicitly supplied copy), verifies its SHA-256 against nodejs.org SHASUMS256.txt.
//   3. Stages node.exe + server + public UI + launcher/installer/uninstaller/verify
//      scripts + README + manifest.json.
//   4. Zips the staged folder to dist/pharmacy-poc-win-x64-portable.zip and writes a
//      .sha256 sidecar.
//
// The package is assembled on macOS/Linux; it is NOT executed on Windows by this
// script. Run packaging/windows/verify-windows.ps1 on a real Windows PC.
//
// Options
//   --skip-build          reuse existing dist/public and dist/server.mjs
//   --allow-missing-web   if src/client is absent (foundation-only branch), ship the
//                         clearly-labelled fallback page instead of failing
//   --public <dir>        stage this directory as dist/public (implies skip web build)
//   --node-exe <path>     reuse a local node.exe (must match the pinned SHA-256)
//   --out <zip>           output zip path (default dist/pharmacy-poc-win-x64-portable.zip)
//   --cache-dir <dir>     download cache (default dist/.cache/windows-node)
//   --skip-verify         do not run scripts/verify-package.mjs afterwards
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PACKAGING_DIR = join(ROOT, 'packaging', 'windows')
const STAGE_PARENT = join(ROOT, 'dist', 'windows-stage')
const PACKAGE_NAME = 'pharmacy-poc-win-x64-portable'
const STAGE_DIR = join(STAGE_PARENT, PACKAGE_NAME)

const NODE_VERSION = 'v26.8.1'
const NODE_RELEASE_BASE = `https://nodejs.org/dist/${NODE_VERSION}`
// SHA-256 of win-x64/node.exe as published in https://nodejs.org/dist/v26.8.1/SHASUMS256.txt
const NODE_EXE_SHA256 = '5cba0ea928508c65ddadefc0681d2fb6d95f1f3beea4428f04397631140ee8e5'
const NODE_ZIP_SHA256 = '57693d8e93d1b04e7b7de46aca53ecd63e97564e73de36a68428d7ff08d83587'
const SIZE_TARGET_MB = 150

function parseArgs(argv) {
  const opts = {
    skipBuild: false,
    allowMissingWeb: false,
    publicDir: null,
    nodeExe: null,
    out: join(ROOT, 'dist', `${PACKAGE_NAME}.zip`),
    cacheDir: join(ROOT, 'dist', '.cache', 'windows-node'),
    skipVerify: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--skip-build') opts.skipBuild = true
    else if (arg === '--allow-missing-web') opts.allowMissingWeb = true
    else if (arg === '--skip-verify') opts.skipVerify = true
    else if (arg === '--public') opts.publicDir = resolve(argv[++i] ?? '')
    else if (arg === '--node-exe') opts.nodeExe = resolve(argv[++i] ?? '')
    else if (arg === '--out') opts.out = resolve(argv[++i] ?? '')
    else if (arg === '--cache-dir') opts.cacheDir = resolve(argv[++i] ?? '')
    else if (arg === '--help' || arg === '-h') {
      console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(0, 31).join('\n'))
      process.exit(0)
    } else {
      throw new Error(`Unknown option: ${arg} (use --help)`)
    }
  }
  return opts
}

function run(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, { cwd: ROOT, encoding: 'utf8', ...options })
  if (result.error) throw result.error
  if (result.status !== 0) {
    const detail = [result.stdout, result.stderr].filter(Boolean).join('\n').trim()
    throw new Error(`Command failed (${result.status}): ${cmd} ${args.join(' ')}\n${detail}`)
  }
  return result.stdout ?? ''
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function walkFiles(dir, base = dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkFiles(full, base))
    else if (entry.isFile()) out.push({ abs: full, rel: relative(base, full).split('\\').join('/') })
  }
  return out
}

function ensureDir(path) {
  mkdirSync(path, { recursive: true })
}

async function downloadText(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(30000) })
  if (!res.ok) throw new Error(`GET ${url} -> HTTP ${res.status}`)
  return await res.text()
}

async function downloadFile(url, dest) {
  const res = await fetch(url, { signal: AbortSignal.timeout(180000) })
  if (!res.ok) throw new Error(`GET ${url} -> HTTP ${res.status}`)
  const buf = Buffer.from(await res.arrayBuffer())
  const tmp = `${dest}.download-${process.pid}`
  writeFileSync(tmp, buf)
  renameSync(tmp, dest)
  return buf
}

async function resolveNodeExe(opts) {
  if (opts.nodeExe) {
    if (!existsSync(opts.nodeExe)) throw new Error(`--node-exe not found: ${opts.nodeExe}`)
    const actual = sha256File(opts.nodeExe)
    if (actual !== NODE_EXE_SHA256) {
      throw new Error(`--node-exe SHA-256 mismatch.\n  expected ${NODE_EXE_SHA256}\n  actual   ${actual}`)
    }
    console.log(`[node] using supplied node.exe (${statSync(opts.nodeExe).size} bytes, SHA-256 verified)`)
    return opts.nodeExe
  }
  const cached = join(opts.cacheDir, `${NODE_VERSION}-win-x64`, 'node.exe')
  if (existsSync(cached) && sha256File(cached) === NODE_EXE_SHA256) {
    console.log(`[node] using cached node.exe (SHA-256 verified): ${relative(ROOT, cached)}`)
    return cached
  }
  ensureDir(dirname(cached))
  console.log(`[node] fetching ${NODE_RELEASE_BASE}/SHASUMS256.txt ...`)
  const shasums = await downloadText(`${NODE_RELEASE_BASE}/SHASUMS256.txt`)
  const entry = shasums
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/))
    .find((parts) => parts.length === 2 && parts[1] === 'win-x64/node.exe')
  if (!entry) throw new Error('Could not find win-x64/node.exe in nodejs.org SHASUMS256.txt')
  if (entry[0] !== NODE_EXE_SHA256) {
    throw new Error(`nodejs.org SHASUMS256.txt lists win-x64/node.exe as ${entry[0]}, expected pinned ${NODE_EXE_SHA256}. Refusing to build.`)
  }
  writeFileSync(join(opts.cacheDir, `${NODE_VERSION}-SHASUMS256.txt`), shasums)
  console.log(`[node] downloading ${NODE_RELEASE_BASE}/win-x64/node.exe ...`)
  await downloadFile(`${NODE_RELEASE_BASE}/win-x64/node.exe`, cached)
  const actual = sha256File(cached)
  if (actual !== NODE_EXE_SHA256) {
    rmSync(cached, { force: true })
    throw new Error(`Downloaded node.exe SHA-256 mismatch: expected ${NODE_EXE_SHA256}, got ${actual}`)
  }
  console.log(`[node] downloaded node.exe (${statSync(cached).size} bytes, SHA-256 verified against SHASUMS256.txt)`)
  return cached
}

function readPackageVersion() {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  return { version: pkg.version ?? '0.0.0', name: pkg.name ?? 'pharmacy-poc' }
}

function buildApp(opts) {
  if (opts.skipBuild) {
    console.log('[build] --skip-build: reusing existing dist/server.mjs and dist/public')
    return
  }
  const clientEntry = join(ROOT, 'src', 'client', 'index.html')
  let webBuilt = false
  if (opts.publicDir) {
    console.log(`[build] --public: will stage ${opts.publicDir} as the web UI (skipping vite build)`)
  } else if (!existsSync(clientEntry)) {
    if (!opts.allowMissingWeb) {
      throw new Error(
        'src/client/index.html is missing in this checkout (frontend not merged on this branch).\n' +
          'Rebuild from main once the UI is merged, or pass --allow-missing-web to ship the labelled fallback page.'
      )
    }
    console.log('[build] WARNING: src/client is not present in this branch; will ship the labelled fallback page (--allow-missing-web).')
  } else {
    console.log('[build] npm run build:web ...')
    run('npm', ['run', 'build:web'])
    if (!existsSync(join(ROOT, 'dist', 'public', 'index.html'))) {
      throw new Error('npm run build:web succeeded but dist/public/index.html is missing')
    }
    webBuilt = true
  }
  console.log('[build] npm run build:server ...')
  run('npm', ['run', 'build:server'])
  if (!existsSync(join(ROOT, 'dist', 'server.mjs'))) throw new Error('dist/server.mjs was not produced')
  return webBuilt
}

function resolvePublicDir(opts) {
  if (opts.publicDir) {
    if (!existsSync(join(opts.publicDir, 'index.html'))) throw new Error(`--public dir has no index.html: ${opts.publicDir}`)
    return { dir: opts.publicDir, kind: 'supplied-public-dir' }
  }
  const built = join(ROOT, 'dist', 'public')
  if (existsSync(join(built, 'index.html'))) return { dir: built, kind: 'vite-build' }
  if (opts.allowMissingWeb || opts.skipBuild) {
    const fallback = join(PACKAGING_DIR, 'fallback-public')
    if (existsSync(join(fallback, 'index.html'))) return { dir: fallback, kind: 'fallback-placeholder' }
  }
  throw new Error('No web UI found (dist/public/index.html missing). Build the UI or pass --allow-missing-web from a branch without src/client.')
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const startedAt = new Date()
  console.log('=== Pharmacy POC Windows portable package build ===')
  console.log(`checkout: ${ROOT}`)

  const tool = spawnSync('zip', ['-v'], { encoding: 'utf8' })
  if (tool.error) throw new Error('The `zip` command is required to build the package (macOS/Linux). Install zip or build on a machine that has it.')

  buildApp(opts)
  const publicDir = resolvePublicDir(opts)
  console.log(`[build] web UI source: ${publicDir.kind} (${publicDir.dir})`)
  if (publicDir.kind === 'fallback-placeholder') {
    console.log('[build] NOTE: packaging a foundation-only server with the fallback page; no React UI in this artifact.')
  }

  console.log('[node] resolving Node runtime ...')
  const nodeExe = await resolveNodeExe(opts)

  console.log('[stage] cleaning dist/windows-stage ...')
  rmSync(STAGE_PARENT, { recursive: true, force: true })
  ensureDir(STAGE_DIR)
  ensureDir(join(STAGE_DIR, 'dist'))

  // Runtime + app server.
  cpSync(nodeExe, join(STAGE_DIR, 'node.exe'))
  cpSync(join(ROOT, 'dist', 'server.mjs'), join(STAGE_DIR, 'server.mjs'))
  // Launcher, installer scripts, user README.
  for (const file of ['launcher.mjs', 'start-pharmacy.cmd', 'install-pharmacy.cmd', 'install.ps1', 'uninstall.ps1', 'verify-windows.ps1', 'README.txt', 'PILOT-START.txt']) {
    cpSync(join(PACKAGING_DIR, file), join(STAGE_DIR, file))
  }
  // Web UI (built or fallback).
  cpSync(publicDir.dir, join(STAGE_DIR, 'dist', 'public'), { recursive: true })

  // Syntax-check the JavaScript that ships (Windows cannot be run here, but a
  // syntax error would be fatal on any platform).
  for (const file of ['server.mjs', 'launcher.mjs']) {
    run(process.execPath, ['--check', join(STAGE_DIR, file)])
  }
  console.log('[stage] node --check passed for server.mjs and launcher.mjs')

  // Manifest: hashes of every staged file except the manifest itself.
  const pkg = readPackageVersion()
  const files = walkFiles(STAGE_DIR).map(({ abs, rel }) => ({
    path: rel,
    size: statSync(abs).size,
    sha256: sha256File(abs),
  }))
  const manifest = {
    schemaVersion: 1,
    packageName: PACKAGE_NAME,
    appName: 'Pharmacy POC',
    appVersion: pkg.version,
    nodeVersion: NODE_VERSION,
    nodeExeSha256: NODE_EXE_SHA256,
    nodeZipSha256: NODE_ZIP_SHA256,
    webUi: publicDir.kind,
    builtAt: startedAt.toISOString(),
    builtOn: `${process.platform}-${process.arch}`,
    note: 'Built on macOS/Linux; Windows runtime/installer execution is verified separately on Windows via verify-windows.ps1.',
    files,
  }
  writeFileSync(join(STAGE_DIR, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  const totalStaged = files.reduce((sum, f) => sum + f.size, 0) + statSync(join(STAGE_DIR, 'manifest.json')).size
  console.log(`[stage] staged ${files.length + 1} files, ${(totalStaged / 1024 / 1024).toFixed(1)} MB uncompressed`)

  // Zip (store manifest + all files; top-level folder keeps extraction tidy).
  ensureDir(dirname(opts.out))
  rmSync(opts.out, { force: true })
  console.log(`[zip] creating ${relative(ROOT, opts.out)} ...`)
  run('zip', ['-r', '-q', '-9', '-X', opts.out, PACKAGE_NAME], { cwd: STAGE_PARENT })

  const zipSha = sha256File(opts.out)
  const zipSize = statSync(opts.out).size
  writeFileSync(`${opts.out}.sha256`, `${zipSha}  ${basename(opts.out)}\n`)
  const sizeMb = zipSize / 1024 / 1024
  console.log('')
  console.log('=== Package built ===')
  console.log(`zip:        ${opts.out}`)
  console.log(`size:       ${zipSize} bytes (${sizeMb.toFixed(2)} MB)  [target <= ${SIZE_TARGET_MB} MB]`)
  console.log(`sha256:     ${zipSha}`)
  console.log(`sidecar:    ${opts.out}.sha256`)
  console.log(`web UI:     ${publicDir.kind}`)
  console.log(`node.exe:   ${NODE_VERSION} win-x64 (${NODE_EXE_SHA256})`)
  if (sizeMb > SIZE_TARGET_MB) {
    console.warn(`WARNING: zip exceeds the ${SIZE_TARGET_MB} MB target.`)
    process.exitCode = 1
  }

  if (!opts.skipVerify) {
    console.log('\n[verify] running scripts/verify-package.mjs ...')
    const verify = spawnSync(process.execPath, [join(ROOT, 'scripts', 'verify-package.mjs'), opts.out], { cwd: ROOT, stdio: 'inherit' })
    if (verify.status !== 0) throw new Error('Package verification failed')
  }
}

main().catch((error) => {
  console.error(`\nBUILD FAILED: ${error?.message ?? error}`)
  process.exit(1)
})
