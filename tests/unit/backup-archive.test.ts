import { describe, expect, it } from 'vitest'
import {
  BACKUP_FORMAT,
  BACKUP_FORMAT_VERSION,
  BACKUP_MAGIC,
  BackupArchiveError,
  buildArchive,
  createKdf,
  deriveBackupKey,
  openArchive,
  packPayload,
  sha256Buffer,
  unpackPayload,
  validateBackupPassphrase,
  type BackupManifest,
} from '../../src/server/services/backup-archive'

const PASSPHRASE = 'Synthetic-Backup-Passphrase-2026'

function manifestBase(overrides: Partial<Omit<BackupManifest, 'entries'>> = {}): Omit<BackupManifest, 'entries'> {
  return {
    format: BACKUP_FORMAT,
    formatVersion: BACKUP_FORMAT_VERSION,
    kind: 'manual',
    createdAt: '2026-12-22T09:00:00.000Z',
    appVersion: '0.1.0',
    schemaVersion: 10,
    store: { id: 'store-1', code: 'STORE-1', name: 'Synthetic Backup Chemist', legalName: null, stateCode: '27', gstin: null, businessDate: '2026-12-22' },
    counts: { lots: 2, sales: 1 },
    aggregates: {
      stockMovements: 2,
      stockSaleableBase: 10,
      lots: 2,
      receivedBaseQty: 10,
      sales: 1,
      postedSales: 1,
      voidedSales: 0,
      invoiceTotalPaise: 2400,
      saleLineTotalPaise: 2400,
      saleReturns: 0,
      ledgerEntries: 0,
      customerBalancePaise: 0,
      supplierBalancePaise: 0,
      users: 2,
      activeUsers: 2,
      owners: 1,
      attachments: 1,
      rxAttachments: 1,
      attachmentBytes: 68,
    },
    attachments: [],
    config: {
      appVersion: '0.1.0',
      schemaVersion: 10,
      createdAt: '2026-12-22T09:00:00.000Z',
      kind: 'manual',
      platform: 'test',
      nodeVersion: process.version,
      storeId: 'store-1',
      storeCode: 'STORE-1',
      dataDirName: 'data',
      databaseFile: 'pharmacy.db',
      included: ['database.sqlite'],
      excluded: ['backup.key'],
      notes: [],
    },
    recovery: { formatVersion: 1, instructions: [] },
    warnings: [],
    ...overrides,
  }
}

function entries() {
  return [
    { path: 'database.sqlite', role: 'database' as const, bytes: Buffer.from('synthetic sqlite snapshot bytes') },
    { path: 'config.json', role: 'config' as const, bytes: Buffer.from('{"synthetic":true}') },
    { path: 'attachments/store-1/att-1.bin', role: 'attachment' as const, bytes: Buffer.from('encrypted attachment payload') },
  ]
}

function expectArchiveError(fn: () => unknown, code: string): void {
  let caught: unknown
  try {
    fn()
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(BackupArchiveError)
  expect((caught as BackupArchiveError).code).toBe(code)
}

describe('SYS-14 backup archive format and encryption', () => {
  it('round-trips the manifest and every entry with a passphrase-derived key', () => {
    const built = buildArchive({ manifest: manifestBase(), entries: entries(), passphrase: PASSPHRASE })
    expect(built.buffer.subarray(0, BACKUP_MAGIC.length).equals(BACKUP_MAGIC)).toBe(true)
    // The plaintext store name, database bytes and attachment bytes must never
    // appear in the encrypted archive.
    expect(built.buffer.includes(Buffer.from('Synthetic Backup Chemist'))).toBe(false)
    expect(built.buffer.includes(Buffer.from('synthetic sqlite snapshot bytes'))).toBe(false)
    expect(built.buffer.includes(Buffer.from('encrypted attachment payload'))).toBe(false)

    const opened = openArchive(built.buffer, { passphrase: PASSPHRASE })
    expect(opened.archiveSha256).toBe(built.archiveSha256)
    expect(opened.manifest.createdAt).toBe('2026-12-22T09:00:00.000Z')
    expect(opened.manifest.counts).toEqual({ lots: 2, sales: 1 })
    expect(opened.manifest.entries.map((entry) => entry.path)).toEqual([
      'database.sqlite',
      'config.json',
      'attachments/store-1/att-1.bin',
    ])
    expect(opened.entries.get('database.sqlite')?.toString()).toBe('synthetic sqlite snapshot bytes')
    expect(opened.entries.get('attachments/store-1/att-1.bin')?.toString()).toBe('encrypted attachment payload')
    expect(opened.manifest.entries.every((entry) => /^[0-9a-f]{64}$/.test(entry.sha256))).toBe(true)
  })

  it('produces a different ciphertext each time (fresh DEK, IV and salt) with no passphrase stored in the header', () => {
    const a = buildArchive({ manifest: manifestBase(), entries: entries(), passphrase: PASSPHRASE })
    const b = buildArchive({ manifest: manifestBase(), entries: entries(), passphrase: PASSPHRASE })
    expect(a.archiveSha256).not.toBe(b.archiveSha256)
    const headerText = a.buffer.subarray(0, 400).toString('latin1')
    expect(headerText).not.toContain(PASSPHRASE)
    // The header exposes only KDF metadata and wrapped key material.
    expect(a.header.kdf.name).toBe('scrypt')
    expect(a.header.kdf.salt).not.toBe(b.header.kdf.salt)
    expect(a.header.keySlot.wrappedKey).not.toBe(b.header.keySlot.wrappedKey)
  })

  it('opens with the passphrase on another machine (header carries KDF salt/params) and also with a pre-derived key', () => {
    const built = buildArchive({ manifest: manifestBase(), entries: entries(), passphrase: PASSPHRASE })
    const kdf = built.header.kdf
    const derived = deriveBackupKey(PASSPHRASE, kdf)
    const opened = openArchive(built.buffer, { kek: derived })
    expect(opened.manifest.store.name).toBe('Synthetic Backup Chemist')
    // A stored derived key can also build new archives whose header records the same salt.
    const next = buildArchive({ manifest: manifestBase(), entries: entries(), kek: derived, kdf })
    expect(openArchive(next.buffer, { passphrase: PASSPHRASE }).entries.get('config.json')?.toString()).toBe('{"synthetic":true}')
  })

  it('rejects a wrong passphrase with a stable, non-revealing error', () => {
    const built = buildArchive({ manifest: manifestBase(), entries: entries(), passphrase: PASSPHRASE })
    expectArchiveError(() => openArchive(built.buffer, { passphrase: 'A-Different-Passphrase-2026' }), 'ARCHIVE_DECRYPT_FAILED')
    expectArchiveError(() => openArchive(built.buffer, { passphrase: 'Short' }), 'BACKUP_PASSPHRASE_WEAK')
  })

  it('rejects tampering with the ciphertext, header JSON and wrapped key', () => {
    const built = buildArchive({ manifest: manifestBase(), entries: entries(), passphrase: PASSPHRASE })
    const ciphertextTampered = Buffer.from(built.buffer)
    ciphertextTampered[ciphertextTampered.length - 10] ^= 0xff
    expectArchiveError(() => openArchive(ciphertextTampered, { passphrase: PASSPHRASE }), 'ARCHIVE_DECRYPT_FAILED')

    const headerTampered = Buffer.from(built.buffer)
    // Mutate a digit inside the plaintext header JSON (createdAt/kind) while
    // keeping it parseable; the bound AAD must make decryption fail.
    const headerLen = headerTampered.readUInt32BE(BACKUP_MAGIC.length + 1)
    const headerStart = BACKUP_MAGIC.length + 1 + 4
    const headerText = headerTampered.subarray(headerStart, headerStart + headerLen).toString('utf8')
    const tamperedHeaderText = headerText.replace('"createdAt":"2026-12-22T09:00:00.000Z"', '"createdAt":"2026-12-23T09:00:00.000Z"')
    expect(tamperedHeaderText).not.toBe(headerText)
    headerTampered.write(tamperedHeaderText, headerStart, 'utf8')
    expectArchiveError(() => openArchive(headerTampered, { passphrase: PASSPHRASE }), 'ARCHIVE_DECRYPT_FAILED')

    const keySlotTampered = Buffer.from(built.buffer)
    const slotText = keySlotTampered.subarray(headerStart, headerStart + headerLen).toString('utf8')
    const parsedSlot = JSON.parse(slotText) as { keySlot: { wrappedKey: string } }
    const wrapped = Buffer.from(parsedSlot.keySlot.wrappedKey, 'base64')
    wrapped[0] ^= 0xff
    parsedSlot.keySlot.wrappedKey = wrapped.toString('base64')
    const mutatedSlot = Buffer.from(JSON.stringify(parsedSlot), 'utf8')
    // Rebuild with a resized header (same prefix layout).
    const rebuilt = Buffer.concat([keySlotTampered.subarray(0, headerStart), mutatedSlot, keySlotTampered.subarray(headerStart + headerLen)])
    rebuilt.writeUInt32BE(mutatedSlot.length, BACKUP_MAGIC.length + 1)
    expectArchiveError(() => openArchive(rebuilt, { passphrase: PASSPHRASE }), 'ARCHIVE_DECRYPT_FAILED')
  })

  it('rejects a truncated archive, an unsupported version and a non-archive file', () => {
    const built = buildArchive({ manifest: manifestBase(), entries: entries(), passphrase: PASSPHRASE })
    // Cut ciphertext bytes: the declared payload length no longer matches.
    expectArchiveError(() => openArchive(built.buffer.subarray(0, built.buffer.length - 25), { passphrase: PASSPHRASE }), 'ARCHIVE_TRUNCATED')
    // Cut inside the header.
    expectArchiveError(() => openArchive(built.buffer.subarray(0, 40), { passphrase: PASSPHRASE }), 'ARCHIVE_TRUNCATED')

    const wrongVersion = Buffer.from(built.buffer)
    wrongVersion.writeUInt8(9, BACKUP_MAGIC.length)
    expectArchiveError(() => openArchive(wrongVersion, { passphrase: PASSPHRASE }), 'ARCHIVE_UNSUPPORTED_VERSION')

    expectArchiveError(() => openArchive(Buffer.from('this is a text file, not a backup'), { passphrase: PASSPHRASE }), 'NOT_A_BACKUP_ARCHIVE')
    expectArchiveError(() => openArchive(Buffer.alloc(0), { passphrase: PASSPHRASE }), 'NOT_A_BACKUP_ARCHIVE')
  })

  it('detects a manifest entry whose bytes do not match its declared checksum', () => {
    const manifest = {
      ...manifestBase(),
      entries: [
        { path: 'database.sqlite', role: 'database' as const, size: 4, sha256: '0'.repeat(64) },
      ],
    } as BackupManifest
    const payload = packPayload(manifest, new Map([['database.sqlite', Buffer.from('evil')]]))
    expectArchiveError(() => unpackPayload(payload), 'ENTRY_CHECKSUM_MISMATCH')
    // Trailing bytes after the declared entries are rejected too.
    const evil = Buffer.from('evil')
    const declaredManifest = {
      ...manifestBase(),
      entries: [{ path: 'database.sqlite', role: 'database' as const, size: evil.length, sha256: sha256Buffer(evil) }],
    } as BackupManifest
    const validPayload = packPayload(declaredManifest, new Map([['database.sqlite', evil]]))
    expect(() => unpackPayload(validPayload)).not.toThrow()
    expectArchiveError(() => unpackPayload(Buffer.concat([validPayload, Buffer.from('extra')])), 'ARCHIVE_CORRUPT')
  })

  it('rejects tampered KDF parameters outside the accepted clamp without running expensive scrypt', () => {
    const built = buildArchive({ manifest: manifestBase(), entries: entries(), passphrase: PASSPHRASE })
    const tamperKdf = (mutate: (kdf: { N: number; r: number; p: number; salt: string }) => void) => {
      const buffer = Buffer.from(built.buffer)
      const headerLen = buffer.readUInt32BE(9)
      const headerStart = 13
      const header = JSON.parse(buffer.subarray(headerStart, headerStart + headerLen).toString('utf8')) as { kdf: { N: number; r: number; p: number; salt: string } }
      mutate(header.kdf)
      const headerBytes = Buffer.from(JSON.stringify(header), 'utf8')
      const len = Buffer.alloc(4)
      len.writeUInt32BE(headerBytes.length, 0)
      return Buffer.concat([buffer.subarray(0, 9), len, headerBytes, buffer.subarray(headerStart + headerLen)])
    }
    // N above the 65536 clamp (scrypt would otherwise attempt a ~1 GiB allocation).
    expectArchiveError(() => openArchive(tamperKdf((kdf) => { kdf.N = 1048576 }), { passphrase: PASSPHRASE }), 'ARCHIVE_CORRUPT')
    // r above the clamp.
    expectArchiveError(() => openArchive(tamperKdf((kdf) => { kdf.r = 64 }), { passphrase: PASSPHRASE }), 'ARCHIVE_CORRUPT')
    // N below the accepted minimum.
    expectArchiveError(() => openArchive(tamperKdf((kdf) => { kdf.N = 1024 }), { passphrase: PASSPHRASE }), 'ARCHIVE_CORRUPT')
    // p above the clamp.
    expectArchiveError(() => openArchive(tamperKdf((kdf) => { kdf.p = 16 }), { passphrase: PASSPHRASE }), 'ARCHIVE_CORRUPT')
    // In-range KDF tampering still fails authentication (the KEK changes).
    expectArchiveError(() => openArchive(tamperKdf((kdf) => { kdf.N = 16384 }), { passphrase: PASSPHRASE }), 'ARCHIVE_DECRYPT_FAILED')
  })

  it('validates passphrases without ever needing to store them', () => {
    expect(validateBackupPassphrase(PASSPHRASE)).toBe(PASSPHRASE)
    expect(() => validateBackupPassphrase('short')).toThrow(/at least 10/)
    expect(() => validateBackupPassphrase('           ')).toThrow(/only spaces/)
    expect(() => validateBackupPassphrase(undefined)).toThrow(/Enter the backup passphrase/)
    expect(() => validateBackupPassphrase('x'.repeat(201))).toThrow(/at most 200/)
    const kdf = createKdf()
    expect(kdf.salt.length).toBeGreaterThan(8)
    expect(kdf.N).toBe(32768)
  })
})
