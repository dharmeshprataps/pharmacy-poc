#!/usr/bin/env node
// Build a signed SYS-15 offline update package (.phup) from a payload JSON + Ed25519 private key.
//
//   node scripts/build-update-package.mjs --spec payload.json --key vendor-private-key.pem --out update-1.0.0.phup
//        [--key-id poc-vendor-2026] [--format-version 1]
//
// The canonical signing input is the stable-stringified envelope WITHOUT the
// signature field (`{format, formatVersion, algorithm, keyId, payload}`), signed
// with Ed25519. The app verifies it against its compiled-in trust anchor
// (src/server/services/update-trust.ts).
//
// The repository's synthetic vendor private key (tests/fixtures/updates/) is
// for demo/tests only — a real vendor keeps its private key offline and ships
// only the public key in the app trust anchor.
import { createPrivateKey, createHash, sign } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`
  const keys = Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
}

const specPath = arg('spec')
const keyPath = arg('key')
const outPath = arg('out')
if (!specPath || !keyPath || !outPath) {
  console.error('Usage: node scripts/build-update-package.mjs --spec <payload.json> --key <ed25519-private-key.pem> --out <package.phup> [--key-id poc-vendor-2026]')
  process.exit(2)
}
const payload = JSON.parse(readFileSync(resolve(specPath), 'utf8'))
const privateKeyPem = readFileSync(resolve(keyPath), 'utf8')
const keyId = arg('key-id', 'poc-vendor-2026')
const formatVersion = Number(arg('format-version', '1'))
const unsigned = {
  format: 'pharmacy-update-package',
  formatVersion,
  algorithm: 'ed25519',
  keyId,
  payload,
}
const signature = sign(null, Buffer.from(stableStringify(unsigned), 'utf8'), createPrivateKey(privateKeyPem)).toString('base64')
const envelope = { ...unsigned, signature }
const buffer = Buffer.from(JSON.stringify(envelope), 'utf8')
writeFileSync(resolve(outPath), buffer)
console.log(
  JSON.stringify(
    {
      out: resolve(outPath),
      bytes: buffer.length,
      packageId: payload.packageId,
      version: payload.version,
      keyId,
      packageSha256: createHash('sha256').update(buffer).digest('hex'),
    },
    null,
    2,
  ),
)
