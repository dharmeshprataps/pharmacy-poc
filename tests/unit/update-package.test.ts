import { afterEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  APP_VERSION,
  MAX_UPDATE_PACKAGE_BYTES,
  UPDATE_PACKAGE_FORMAT,
  UPDATE_PACKAGE_FORMAT_VERSION,
  UpdatePackageError,
  buildSignedUpdatePackage,
  canonicalUpdateSigningInput,
  compareUpdateVersions,
  parseUpdatePackage,
  summarizeUpdatePackage,
  updateAnchorFingerprint,
  validateMigrationSql,
  validateUpdateCompatibility,
  type UpdatePackagePayload,
} from '../../src/server/services/update-package'
import { DEFAULT_UPDATE_TRUST_ANCHORS, type UpdateTrustAnchor } from '../../src/server/services/update-trust'

const PRIVATE_KEY = readFileSync(join(process.cwd(), 'tests/fixtures/updates/synthetic-vendor-private-key.pem'), 'utf8')
const NOW = new Date('2026-12-22T09:00:00.000Z')
const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pharmacy-update-test-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function payload(overrides: Partial<UpdatePackagePayload> = {}): UpdatePackagePayload {
  return {
    packageId: 'catalogue-2026-12',
    version: '1.2.0',
    kind: 'combined',
    vendor: 'Pharmacy POC Synthetic Vendor',
    createdAt: '2026-12-22T08:00:00.000Z',
    releaseNotes: 'Synthetic update package for tests',
    compatibility: { minAppVersion: '0.1.0', minSchemaVersion: 10, targetSchemaVersion: 10 },
    migrations: [],
    catalogue: { products: [], rules: [] },
    configuration: {
      settings: [
        { key: 'rx.retentionMonths', value: 24 },
        { key: 'sales.blockBelowCost', value: true },
      ],
    },
    ...overrides,
  }
}

function signed(p: unknown = payload(), keyPem = PRIVATE_KEY, keyId = 'poc-vendor-2026') {
  return buildSignedUpdatePackage(p, keyPem, { keyId })
}

function expectCode(fn: () => unknown, code: string): void {
  let caught: unknown
  try {
    fn()
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(UpdatePackageError)
  expect((caught as UpdatePackageError).code).toBe(code)
}

function rawSigned(payloadValue: unknown, keyPem = PRIVATE_KEY, keyId = 'poc-vendor-2026', extra: Record<string, unknown> = {}): Buffer {
  const unsigned = { format: UPDATE_PACKAGE_FORMAT, formatVersion: UPDATE_PACKAGE_FORMAT_VERSION, algorithm: 'ed25519', keyId, payload: payloadValue, ...extra }
  const signature = sign(null, canonicalUpdateSigningInput(unsigned), keyPem).toString('base64')
  return Buffer.from(JSON.stringify({ ...unsigned, signature }), 'utf8')
}

describe('SYS-15 update package format, signature and trust anchor', () => {
  it('round-trips a signed package and reports identity, integrity and a readable summary', () => {
    const built = signed()
    expect((JSON.parse(built.buffer.toString('utf8')) as { format: string }).format).toBe('pharmacy-update-package')
    const parsed = parseUpdatePackage(built.buffer, { trustAnchors: DEFAULT_UPDATE_TRUST_ANCHORS, now: NOW })
    expect(parsed.packageSha256).toBe(built.packageSha256)
    expect(parsed.packageSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(parsed.payload.packageId).toBe('catalogue-2026-12')
    expect(parsed.payload.version).toBe('1.2.0')
    expect(parsed.payload.configuration?.settings).toHaveLength(2)
    expect(parsed.keyId).toBe('poc-vendor-2026')
    expect(parsed.anchorLabel).toMatch(/synthetic vendor/i)
    const summary = summarizeUpdatePackage(parsed)
    expect(summary).toMatchObject({ packageId: 'catalogue-2026-12', version: '1.2.0', kind: 'combined', keyId: 'poc-vendor-2026' })
    expect(summary.configuration).toEqual([
      { key: 'rx.retentionMonths', label: 'Prescription attachment retention (months)', value: 24 },
      { key: 'sales.blockBelowCost', label: 'Block below-cost sales for staff without override', value: true },
    ])
  })

  it('rejects any payload field changed after signing (tamper) and any changed signature', () => {
    const built = signed()
    const envelope = JSON.parse(built.buffer.toString('utf8')) as { payload: { releaseNotes: string }; signature: string }
    // Change the release notes (or a migration SQL) without re-signing.
    envelope.payload.releaseNotes = 'Tampered release notes'
    expectCode(() => parseUpdatePackage(Buffer.from(JSON.stringify(envelope)), { now: NOW }), 'SIGNATURE_INVALID')
    // Flip a signature byte.
    const sig = Buffer.from(built.envelope.signature, 'base64')
    sig[0] ^= 0xff
    expectCode(() => parseUpdatePackage(Buffer.from(JSON.stringify({ ...built.envelope, signature: sig.toString('base64') })), { now: NOW }), 'SIGNATURE_INVALID')
    // An unsigned package is never accepted.
    const unsigned = { ...built.envelope }
    delete (unsigned as { signature?: string }).signature
    expectCode(() => parseUpdatePackage(Buffer.from(JSON.stringify(unsigned)), { now: NOW }), 'SIGNATURE_INVALID')
  })

  it('rejects a package signed by a different key, even when it claims the trusted key id', () => {
    const other = generateKeyPairSync('ed25519')
    const otherPrivatePem = other.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    // Same keyId as the trusted anchor, but signed by another key.
    expectCode(() => parseUpdatePackage(signed(payload(), otherPrivatePem, 'poc-vendor-2026').buffer, { now: NOW }), 'SIGNATURE_INVALID')
    // A key id that is not in the trust anchor list.
    expectCode(() => parseUpdatePackage(signed(payload(), otherPrivatePem, 'unknown-vendor-key').buffer, { now: NOW }), 'UNKNOWN_SIGNING_KEY')
    // Rotation: the same other key becomes trusted only when its key id is added to the anchor list.
    const otherPublicPem = other.publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const anchors: UpdateTrustAnchor[] = [...DEFAULT_UPDATE_TRUST_ANCHORS, { keyId: 'poc-vendor-2027', label: 'Next vendor key', publicKeyPem: otherPublicPem }]
    const parsed = parseUpdatePackage(signed(payload(), otherPrivatePem, 'poc-vendor-2027').buffer, { trustAnchors: anchors, now: NOW })
    expect(parsed.keyId).toBe('poc-vendor-2027')
    // An anchor outside its validity window is refused.
    expectCode(
      () => parseUpdatePackage(signed().buffer, { trustAnchors: [{ ...DEFAULT_UPDATE_TRUST_ANCHORS[0], notAfter: '2026-01-01T00:00:00.000Z' }], now: NOW }),
      'SIGNING_KEY_EXPIRED',
    )
  })

  it('rejects corrupt, empty, oversized, wrong-format and unsupported-algorithm files', () => {
    expectCode(() => parseUpdatePackage(Buffer.alloc(0)), 'PACKAGE_CORRUPT')
    expectCode(() => parseUpdatePackage('not json at all'), 'PACKAGE_CORRUPT')
    expectCode(() => parseUpdatePackage('{"format":"something-else"}'), 'PACKAGE_NOT_RECOGNIZED')
    const built = signed()
    expectCode(() => parseUpdatePackage(Buffer.from(JSON.stringify({ ...built.envelope, formatVersion: 2 })), { now: NOW }), 'PACKAGE_UNSUPPORTED_FORMAT')
    expectCode(() => parseUpdatePackage(Buffer.from(JSON.stringify({ ...built.envelope, algorithm: 'rsa-sha256' })), { now: NOW }), 'PACKAGE_UNSUPPORTED_ALGORITHM')
    expectCode(() => parseUpdatePackage(Buffer.alloc(MAX_UPDATE_PACKAGE_BYTES + 1)), 'PACKAGE_TOO_LARGE')
    // A truncated/copied-partially file is not valid JSON.
    expectCode(() => parseUpdatePackage(built.buffer.subarray(0, built.buffer.length - 20)), 'PACKAGE_CORRUPT')
  })

  it('validates payload structure after the signature check and reports precise issues', () => {
    const bad = { ...payload(), compatibility: { minAppVersion: 'one', minSchemaVersion: 10, targetSchemaVersion: 10 } }
    expectCode(() => parseUpdatePackage(rawSigned(bad), { now: NOW }), 'PACKAGE_INVALID')
    const badMigration = payload({ migrations: [{ version: 11, name: 'Bad Name!', sql: 'SELECT 1' }], compatibility: { minAppVersion: '0.1.0', minSchemaVersion: 10, targetSchemaVersion: 11 } })
    expectCode(() => parseUpdatePackage(rawSigned(badMigration), { now: NOW }), 'PACKAGE_INVALID')
    const unknownField = { ...payload(), surprise: true }
    expectCode(() => parseUpdatePackage(rawSigned(unknownField), { now: NOW }), 'PACKAGE_INVALID')
    // Expiry is enforced at parse time.
    const expired = payload({ expiresAt: '2026-01-01T00:00:00.000Z' })
    expectCode(() => parseUpdatePackage(rawSigned(expired), { now: NOW }), 'PACKAGE_EXPIRED')
    // Builder refuses malformed payloads before signing anything.
    expectCode(() => buildSignedUpdatePackage(bad, PRIVATE_KEY), 'PACKAGE_INVALID')
  })
})

describe('SYS-15 migration SQL guard (transaction escape / SQLite internals)', () => {
  it('rejects transaction-control, PRAGMA, ATTACH/DETACH and VACUUM statements, including lower-case/comment-hidden ones', () => {
    const unsafe = [
      'CREATE TABLE t (x TEXT); COMMIT;',
      'BEGIN IMMEDIATE; CREATE TABLE t (x TEXT);',
      'CREATE TABLE t (x TEXT); ROLLBACK;',
      'SAVEPOINT sp; CREATE TABLE t (x TEXT); RELEASE sp;',
      'END;',
      'CREATE TABLE t (x TEXT);\n  commit transaction;',
      '/* harmless comment */ PRAGMA writable_schema=ON;',
      'PRAGMA foreign_keys = OFF;',
      'PRAGMA journal_mode = DELETE;',
      "ATTACH DATABASE ':memory:' AS other;",
      'DETACH DATABASE other;',
      'VACUUM;',
      "VACUUM INTO 'copy.db';",
      "CREATE TABLE t (x TEXT); -- comment\nPRAGMA writable_schema = ON;",
      'CREATE TABLE t (x TEXT); COMMIT; CREATE TABLE after_commit (id TEXT);',
      'CREATE TABLE t (x TEXT); BEGIN; INSERT INTO t VALUES (1);',
    ]
    for (const sql of unsafe) expect(validateMigrationSql(sql), sql).toBeTruthy()
  })

  it('allows normal DDL/DML, keyword-like text in strings/comments, CASE ... END expressions and CREATE TRIGGER ... BEGIN ... END bodies', () => {
    const safe = [
      "CREATE TABLE t (id TEXT PRIMARY KEY, note TEXT DEFAULT 'COMMIT; PRAGMA writable_schema=ON;');",
      '-- COMMIT; PRAGMA foreign_keys=OFF; ATTACH DATABASE x AS y;\nCREATE INDEX idx_t ON t(id);',
      "INSERT INTO t(id, note) VALUES ('BEGIN', 'END');",
      "UPDATE t SET note = CASE WHEN id IS NULL THEN 'BEGIN' ELSE note END;",
      'CREATE TRIGGER trg_after_t AFTER INSERT ON t BEGIN UPDATE t SET note = CASE WHEN NEW.note IS NULL THEN \'x\' ELSE NEW.note END WHERE id = NEW.id; END;',
      'CREATE TABLE guard_probe (id TEXT PRIMARY KEY, val INTEGER NOT NULL DEFAULT 0);\nCREATE TRIGGER guard_trg AFTER INSERT ON guard_probe BEGIN UPDATE guard_probe SET val = CASE WHEN NEW.val = 0 THEN 1 ELSE NEW.val END WHERE id = NEW.id; END;',
      'CREATE TEMP TRIGGER IF NOT EXISTS guard_trg2 AFTER UPDATE ON guard_probe BEGIN SELECT CASE WHEN NEW.val < 0 THEN RAISE(ABORT, \'negative\') END; END;',
      'ALTER TABLE guard_probe ADD COLUMN label TEXT;',
    ]
    for (const sql of safe) expect(validateMigrationSql(sql), sql).toBeNull()
  })

  it('rejects transaction-control and PRAGMA migrations during compatibility validation (before any dry-run or apply)', () => {
    const withMigration = (sql: string, name = 'guard_escape') =>
      payload({
        kind: 'software',
        compatibility: { minAppVersion: '0.1.0', minSchemaVersion: 10, targetSchemaVersion: 11 },
        migrations: [{ version: 11, name, sql }],
        configuration: { settings: [] },
        catalogue: { products: [], rules: [] },
      })
    for (const sql of [
      'CREATE TABLE escape_probe (id TEXT); COMMIT; CREATE TABLE escape_after (id TEXT);',
      'PRAGMA writable_schema=ON; CREATE TABLE escape_probe (id TEXT);',
      'PRAGMA foreign_keys=OFF;',
      "ATTACH DATABASE ':memory:' AS other;",
      'VACUUM;',
    ]) {
      const parsed = parseUpdatePackage(rawSigned(withMigration(sql)), { now: NOW })
      expectCode(() => validateUpdateCompatibility(parsed.payload, { appVersion: '0.1.0', currentSchemaVersion: 10 }), 'MIGRATION_SQL_NOT_ALLOWED')
    }
    // A normal trigger migration passes compatibility.
    const triggerSql = "CREATE TABLE guard_probe (id TEXT PRIMARY KEY, val INTEGER NOT NULL DEFAULT 0);\nCREATE TRIGGER guard_trg AFTER INSERT ON guard_probe BEGIN UPDATE guard_probe SET val = CASE WHEN NEW.val = 0 THEN 1 ELSE NEW.val END WHERE id = NEW.id; END;"
    const parsed = parseUpdatePackage(rawSigned(withMigration(triggerSql, 'guard_trigger')), { now: NOW })
    const plan = validateUpdateCompatibility(parsed.payload, { appVersion: '0.1.0', currentSchemaVersion: 10 })
    expect(plan.migrations).toHaveLength(1)
  })
})

describe('SYS-15 compatibility and migration planning', () => {
  it('accepts a compatible configuration/catalogue package for the current app and schema', () => {
    const parsed = parseUpdatePackage(signed().buffer, { now: NOW })
    const plan = validateUpdateCompatibility(parsed.payload, { appVersion: APP_VERSION, currentSchemaVersion: 10 })
    expect(plan).toMatchObject({ fromSchemaVersion: 10, targetSchemaVersion: 10, migrations: [] })
    expect(plan.settings).toEqual([
      { key: 'rx.retentionMonths', value: 24 },
      { key: 'sales.blockBelowCost', value: true },
    ])
  })

  it('rejects app versions outside the package compatibility window', () => {
    const parsed = parseUpdatePackage(rawSigned(payload({ compatibility: { minAppVersion: '0.2.0', minSchemaVersion: 10, targetSchemaVersion: 10 } })), { now: NOW })
    expectCode(() => validateUpdateCompatibility(parsed.payload, { appVersion: '0.1.0', currentSchemaVersion: 10 }), 'APP_VERSION_UNSUPPORTED')
    const maxed = parseUpdatePackage(rawSigned(payload({ compatibility: { minAppVersion: '0.1.0', maxAppVersion: '0.0.9', minSchemaVersion: 10, targetSchemaVersion: 10 } })), { now: NOW })
    expectCode(() => validateUpdateCompatibility(maxed.payload, { appVersion: '0.1.0', currentSchemaVersion: 10 }), 'APP_VERSION_UNSUPPORTED')
    expect(compareUpdateVersions('0.1.0', '0.1.0')).toBe(0)
    expect(compareUpdateVersions('0.1.1', '0.1.0')).toBe(1)
    expect(compareUpdateVersions('0.0.9', '0.1.0')).toBe(-1)
  })

  it('rejects downgrades, too-new minimum schemas, empty packages and non-contiguous migration plans', () => {
    const downgrade = parseUpdatePackage(rawSigned(payload({ compatibility: { minAppVersion: '0.1.0', minSchemaVersion: 9, targetSchemaVersion: 9 } })), { now: NOW })
    expectCode(() => validateUpdateCompatibility(downgrade.payload, { appVersion: '0.1.0', currentSchemaVersion: 10 }), 'UPDATE_DOWNGRADE_UNSUPPORTED')

    const tooNewMinimum = parseUpdatePackage(rawSigned(payload({ compatibility: { minAppVersion: '0.1.0', minSchemaVersion: 11, targetSchemaVersion: 11 }, migrations: [{ version: 11, name: 'm11_update', sql: 'CREATE TABLE x (id TEXT)' }] })), { now: NOW })
    expectCode(() => validateUpdateCompatibility(tooNewMinimum.payload, { appVersion: '0.1.0', currentSchemaVersion: 10 }), 'SCHEMA_VERSION_UNSUPPORTED')

    const empty = parseUpdatePackage(rawSigned(payload({ configuration: { settings: [] } })), { now: NOW })
    expectCode(() => validateUpdateCompatibility(empty.payload, { appVersion: '0.1.0', currentSchemaVersion: 10 }), 'PACKAGE_EMPTY')

    const cases: Array<{ migrations: UpdatePackagePayload['migrations']; target: number }> = [
      { migrations: [], target: 11 }, // declared target with no migration
      { migrations: [{ version: 12, name: 'm12_wrong', sql: 'SELECT 1' }], target: 11 }, // gap / wrong version
      { migrations: [{ version: 11, name: 'm11_update', sql: 'SELECT 1' }, { version: 13, name: 'm13_gap', sql: 'SELECT 1' }], target: 13 }, // missing v12
      { migrations: [{ version: 11, name: 'm11_update', sql: 'SELECT 1' }], target: 10 }, // migrations but target == current
    ]
    for (const item of cases) {
      const p = parseUpdatePackage(rawSigned(payload({ migrations: item.migrations, compatibility: { minAppVersion: '0.1.0', minSchemaVersion: 10, targetSchemaVersion: item.target } })), { now: NOW })
      expectCode(() => validateUpdateCompatibility(p.payload, { appVersion: '0.1.0', currentSchemaVersion: 10 }), 'MIGRATION_PLAN_INVALID')
    }
    const dupNames = parseUpdatePackage(
      rawSigned(payload({ migrations: [{ version: 11, name: 'm11_same_name', sql: 'SELECT 1' }, { version: 12, name: 'm11_same_name', sql: 'SELECT 1' }], compatibility: { minAppVersion: '0.1.0', minSchemaVersion: 10, targetSchemaVersion: 12 } })),
      { now: NOW },
    )
    expectCode(() => validateUpdateCompatibility(dupNames.payload, { appVersion: '0.1.0', currentSchemaVersion: 10 }), 'MIGRATION_PLAN_INVALID')
  })

  it('accepts a contiguous migration plan from the current schema to the target', () => {
    const p = payload({
      kind: 'software',
      compatibility: { minAppVersion: '0.1.0', minSchemaVersion: 10, targetSchemaVersion: 12 },
      migrations: [
        { version: 12, name: 'm12_additional', sql: 'CREATE TABLE IF NOT EXISTS m11_t (id TEXT)' },
        { version: 11, name: 'm11_update', sql: 'CREATE TABLE IF NOT EXISTS m10_t (id TEXT)' },
      ],
      configuration: { settings: [] },
      catalogue: { products: [], rules: [] },
    })
    const parsed = parseUpdatePackage(rawSigned(p), { now: NOW })
    const plan = validateUpdateCompatibility(parsed.payload, { appVersion: '0.1.0', currentSchemaVersion: 10 })
    // Sorted ascending regardless of package order.
    expect(plan.migrations.map((m) => m.version)).toEqual([11, 12])
    expect(plan.targetSchemaVersion).toBe(12)
  })

  it('allow-lists configuration keys and validates bounded values', () => {
    const unknown = parseUpdatePackage(rawSigned(payload({ configuration: { settings: [{ key: 'store.gstin', value: '27ABCDE1234F1Z5' }] } })), { now: NOW })
    expectCode(() => validateUpdateCompatibility(unknown.payload, { appVersion: '0.1.0', currentSchemaVersion: 10 }), 'CONFIGURATION_SETTING_NOT_ALLOWED')
    const badValue = parseUpdatePackage(rawSigned(payload({ configuration: { settings: [{ key: 'rx.retentionMonths', value: 999 }] } })), { now: NOW })
    expectCode(() => validateUpdateCompatibility(badValue.payload, { appVersion: '0.1.0', currentSchemaVersion: 10 }), 'CONFIGURATION_VALUE_INVALID')
    const duplicateKey = parseUpdatePackage(rawSigned(payload({ configuration: { settings: [{ key: 'rx.retentionMonths', value: 12 }, { key: 'rx.retentionMonths', value: 24 }] } })), { now: NOW })
    expectCode(() => validateUpdateCompatibility(duplicateKey.payload, { appVersion: '0.1.0', currentSchemaVersion: 10 }), 'PACKAGE_INVALID')
    // Duplicate product SKUs inside the package are refused.
    const product = {
      skuCode: 'UPD-DUP-1', name: 'Update Duplicate One', packSizeBase: 10, packLabel: 'Strip of 10', baseUnitLabel: 'tablet',
      rule: { hsn: '30049099', gstRateBp: 1200, schedule: 'otc' as const, prescriptionRequired: false, classificationVerified: true },
    }
    const dupProduct = parseUpdatePackage(rawSigned(payload({ configuration: { settings: [] }, catalogue: { products: [product, product], rules: [] } })), { now: NOW })
    expectCode(() => validateUpdateCompatibility(dupProduct.payload, { appVersion: '0.1.0', currentSchemaVersion: 10 }), 'PACKAGE_INVALID')
  })

  it('reports anchor fingerprints and verifies the fixture public key matches the synthetic private key', () => {
    const anchor = DEFAULT_UPDATE_TRUST_ANCHORS[0]
    expect(updateAnchorFingerprint(anchor)).toMatch(/^[0-9a-f]{16}$/)
    expect(updateAnchorFingerprint({ ...anchor, publicKeyPem: 'not a key' })).toBe('invalid')
    expect(() => parseUpdatePackage(signed().buffer, { now: NOW })).not.toThrow()
  })

  it('keeps the node builder script (scripts/build-update-package.mjs) compatible with app verification', () => {
    const dir = tempDir()
    const specPath = join(dir, 'payload.json')
    const outPath = join(dir, 'update.phup')
    writeFileSync(specPath, JSON.stringify(payload({ packageId: 'script-parity', version: '1.0.0' })))
    const output = execFileSync(process.execPath, ['scripts/build-update-package.mjs', '--spec', specPath, '--key', 'tests/fixtures/updates/synthetic-vendor-private-key.pem', '--out', outPath], {
      cwd: process.cwd(),
      encoding: 'utf8',
    })
    const meta = JSON.parse(output) as { packageSha256: string; bytes: number; packageId: string }
    const fileSha = createHash('sha256').update(readFileSync(outPath)).digest('hex')
    expect(meta.packageSha256).toBe(fileSha)
    expect(meta.packageId).toBe('script-parity')
    const parsed = parseUpdatePackage(readFileSync(outPath), { now: NOW })
    expect(parsed.packageSha256).toBe(fileSha)
    expect(parsed.payload.packageId).toBe('script-parity')
  })

  it('rejects a package whose payload was signed with an algorithm field that is not ed25519', () => {
    const built = signed()
    const envelope = JSON.parse(built.buffer.toString('utf8')) as Record<string, unknown>
    envelope.algorithm = 'ed25519ph'
    expectCode(() => parseUpdatePackage(Buffer.from(JSON.stringify(envelope)), { now: NOW }), 'PACKAGE_UNSUPPORTED_ALGORITHM')
  })
})
