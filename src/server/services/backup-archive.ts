/**
 * Encrypted backup archive container (SYS-14).
 *
 * A backup is a single `.phb` file:
 *
 *   "PHARMBK1" | version byte | uint32BE header length | header JSON | ciphertext
 *
 * The header is plaintext (it must be readable before the operator supplies the
 * passphrase) and carries the scrypt KDF parameters and the passphrase-wrapped
 * data-encryption key (envelope encryption). The ciphertext is a
 * AES-256-GCM-encrypted payload:
 *
 *   "PHBPAY1\n" | uint32BE manifest length | manifest JSON | entry bytes...
 *
 * The manifest lists every entry (database snapshot, attachment key, encrypted
 * attachment files, config) with its size and SHA-256. Entries are verified
 * against those checksums after decryption, so tampering with either the
 * ciphertext or the plaintext content is rejected.
 *
 * The passphrase itself is never written to an archive or to disk. For
 * unattended scheduled backups the service keeps a scrypt-derived key in a
 * protected local file (see backup.ts); the passphrase can still open the
 * archive on a fresh installation because the archive header records the KDF
 * salt and parameters.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto'

export const BACKUP_FORMAT = 'pharmacy-backup'
export const BACKUP_FORMAT_VERSION = 1
export const BACKUP_MAGIC = Buffer.from('PHARMBK1', 'ascii')
export const BACKUP_PAYLOAD_MAGIC = Buffer.from('PHBPAY1\n', 'ascii')
export const BACKUP_EXTENSION = '.phb'
export const BACKUP_ARCHIVE_PREFIX = 'backup-pharmacy-'
export const BACKUP_AAD_PREFIX = 'pharmacy-backup:v1'

export const BACKUP_PASSPHRASE_MIN_LENGTH = 10
export const BACKUP_PASSPHRASE_MAX_LENGTH = 200

export type BackupKind = 'manual' | 'scheduled-daily' | 'scheduled-hourly' | 'pre-restore' | 'pre-update'
export const BACKUP_KINDS: readonly BackupKind[] = ['manual', 'scheduled-daily', 'scheduled-hourly', 'pre-restore', 'pre-update']

export interface BackupKdf {
  name: 'scrypt'
  N: number
  r: number
  p: number
  salt: string
}

export interface BackupKeySlot {
  cipher: 'aes-256-gcm'
  iv: string
  tag: string
  wrappedKey: string
}

export interface BackupHeader {
  format: typeof BACKUP_FORMAT
  formatVersion: number
  createdAt: string
  kind: BackupKind
  kdf: BackupKdf
  keySlot: BackupKeySlot
  payload: { cipher: 'aes-256-gcm'; iv: string; tag: string; length: number }
}

export type BackupEntryRole = 'database' | 'attachment-key' | 'attachment' | 'config' | 'readme'

export interface BackupEntry {
  path: string
  role: BackupEntryRole
  size: number
  sha256: string
}

export interface BackupAttachmentRef {
  id: string
  storeId: string
  path: string
  size: number
  /** SHA-256 of the stored (already encrypted at rest) attachment file. */
  sha256: string
  /** SHA-256 of the attachment plaintext, as recorded in the attachments row. */
  plainSha256: string
  mime: string
  kind: string
  refType: string | null
  refId: string | null
  originalName: string | null
  retentionUntil: string | null
  sizeBytes: number
}

export interface BackupAggregates {
  stockMovements: number
  stockSaleableBase: number
  lots: number
  receivedBaseQty: number
  sales: number
  postedSales: number
  voidedSales: number
  invoiceTotalPaise: number
  saleLineTotalPaise: number
  saleReturns: number
  ledgerEntries: number
  customerBalancePaise: number
  supplierBalancePaise: number
  users: number
  activeUsers: number
  owners: number
  attachments: number
  rxAttachments: number
  attachmentBytes: number
}

export interface BackupStoreIdentity {
  id: string
  code: string
  name: string
  legalName: string | null
  stateCode: string | null
  gstin: string | null
  businessDate: string
}

export interface BackupManifest {
  format: typeof BACKUP_FORMAT
  formatVersion: number
  kind: BackupKind
  createdAt: string
  appVersion: string
  schemaVersion: number
  store: BackupStoreIdentity
  counts: Record<string, number>
  aggregates: BackupAggregates
  entries: BackupEntry[]
  attachments: BackupAttachmentRef[]
  config: {
    appVersion: string
    schemaVersion: number
    createdAt: string
    kind: BackupKind
    platform: string
    nodeVersion: string
    storeId: string
    storeCode: string
    dataDirName: string
    databaseFile: string
    included: string[]
    excluded: string[]
    notes: string[]
  }
  recovery: { formatVersion: number; instructions: string[] }
  warnings: string[]
}

export const DEFAULT_KDF_PARAMS = { name: 'scrypt' as const, N: 32768, r: 8, p: 1 }
const SCRYPT_MAXMEM = 128 * 1024 * 1024
const SALT_BYTES = 16

export class BackupArchiveError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'BackupArchiveError'
    this.code = code
  }
}

export function sha256Buffer(input: Buffer | string): string {
  return createHash('sha256').update(input).digest('hex')
}

/** A passphrase is only ever held in memory for the duration of one request. */
export function validateBackupPassphrase(passphrase: unknown): string {
  if (typeof passphrase !== 'string') throw new BackupArchiveError('BACKUP_PASSPHRASE_REQUIRED', 'Enter the backup passphrase.')
  if (passphrase.length < BACKUP_PASSPHRASE_MIN_LENGTH) {
    throw new BackupArchiveError('BACKUP_PASSPHRASE_WEAK', `Use a backup passphrase of at least ${BACKUP_PASSPHRASE_MIN_LENGTH} characters.`)
  }
  if (passphrase.length > BACKUP_PASSPHRASE_MAX_LENGTH) {
    throw new BackupArchiveError('BACKUP_PASSPHRASE_WEAK', `The backup passphrase may be at most ${BACKUP_PASSPHRASE_MAX_LENGTH} characters.`)
  }
  if (passphrase.trim().length < BACKUP_PASSPHRASE_MIN_LENGTH) {
    throw new BackupArchiveError('BACKUP_PASSPHRASE_WEAK', 'The backup passphrase cannot be only spaces.')
  }
  return passphrase
}

export function createKdf(salt: Buffer = randomBytes(SALT_BYTES)): BackupKdf {
  return { ...DEFAULT_KDF_PARAMS, salt: salt.toString('base64') }
}

function assertKdf(kdf: unknown): BackupKdf {
  const k = kdf as Partial<BackupKdf> | undefined
  if (!k || k.name !== 'scrypt') throw new BackupArchiveError('ARCHIVE_CORRUPT', 'The backup archive has an unsupported key-derivation method.')
  if (
    typeof k.N !== 'number' ||
    typeof k.r !== 'number' ||
    typeof k.p !== 'number' ||
    typeof k.salt !== 'string' ||
    !Number.isInteger(k.N) ||
    !Number.isInteger(k.r) ||
    !Number.isInteger(k.p) ||
    k.N < 16384 ||
    k.N > 65536 ||
    (k.N & (k.N - 1)) !== 0 ||
    k.r < 1 ||
    k.r > 8 ||
    k.p < 1 ||
    k.p > 4
  ) {
    throw new BackupArchiveError('ARCHIVE_CORRUPT', 'The backup archive has invalid key-derivation parameters.')
  }
  const salt = Buffer.from(k.salt, 'base64')
  if (salt.length < 8 || salt.length > 64) throw new BackupArchiveError('ARCHIVE_CORRUPT', 'The backup archive has an invalid KDF salt.')
  return k as BackupKdf
}

/** Derive the key-encryption key from a passphrase. Never persisted. */
export function deriveBackupKey(passphrase: string, kdf: BackupKdf): Buffer {
  const salt = Buffer.from(kdf.salt, 'base64')
  try {
    return scryptSync(passphrase, salt, 32, { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: SCRYPT_MAXMEM })
  } catch {
    // assertKdf() clamps the accepted parameters (N <= 65536, r <= 8, p <= 4),
    // so this is only reachable for a damaged archive or an exhausted machine.
    // Never leak a raw scrypt/alloc error to the API caller.
    throw new BackupArchiveError('ARCHIVE_DECRYPT_FAILED', 'The backup archive key-derivation parameters could not be processed. The archive may be damaged.')
  }
}

function keyAad(): Buffer {
  return Buffer.from(`${BACKUP_AAD_PREFIX}:key`, 'utf8')
}

function payloadAad(header: Pick<BackupHeader, 'formatVersion' | 'createdAt' | 'kind'>): Buffer {
  return Buffer.from(`${BACKUP_AAD_PREFIX}:payload:${header.formatVersion}:${header.createdAt}:${header.kind}`, 'utf8')
}

function wrapKey(kek: Buffer, dek: Buffer): BackupKeySlot {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', kek, iv)
  cipher.setAAD(keyAad())
  const wrapped = Buffer.concat([cipher.update(dek), cipher.final()])
  return { cipher: 'aes-256-gcm', iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), wrappedKey: wrapped.toString('base64') }
}

function unwrapKey(kek: Buffer, slot: BackupKeySlot): Buffer {
  try {
    const iv = Buffer.from(slot.iv, 'base64')
    const tag = Buffer.from(slot.tag, 'base64')
    const wrapped = Buffer.from(slot.wrappedKey, 'base64')
    if (iv.length !== 12 || tag.length !== 16 || wrapped.length !== 32) throw new Error('bad key slot')
    const decipher = createDecipheriv('aes-256-gcm', kek, iv)
    decipher.setAAD(keyAad())
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(wrapped), decipher.final()])
  } catch {
    throw new BackupArchiveError('ARCHIVE_DECRYPT_FAILED', 'The passphrase is incorrect, or the backup archive is damaged. Check the passphrase and try again.')
  }
}

export function packPayload(manifest: BackupManifest, entries: Map<string, Buffer>): Buffer {
  const manifestBytes = Buffer.from(JSON.stringify(manifest), 'utf8')
  const len = Buffer.alloc(4)
  len.writeUInt32BE(manifestBytes.length, 0)
  const parts: Buffer[] = [BACKUP_PAYLOAD_MAGIC, len, manifestBytes]
  for (const entry of manifest.entries) {
    const bytes = entries.get(entry.path)
    if (!bytes) throw new BackupArchiveError('ARCHIVE_CORRUPT', `Archive entry is missing from the payload: ${entry.path}`)
    parts.push(bytes)
  }
  return Buffer.concat(parts)
}

interface UnpackedPayload {
  manifest: BackupManifest
  entries: Map<string, Buffer>
}

export function unpackPayload(payload: Buffer): UnpackedPayload {
  if (payload.length < BACKUP_PAYLOAD_MAGIC.length + 4 || !payload.subarray(0, BACKUP_PAYLOAD_MAGIC.length).equals(BACKUP_PAYLOAD_MAGIC)) {
    throw new BackupArchiveError('ARCHIVE_CORRUPT', 'The decrypted backup payload is not in the expected format.')
  }
  const manifestLen = payload.readUInt32BE(BACKUP_PAYLOAD_MAGIC.length)
  const manifestStart = BACKUP_PAYLOAD_MAGIC.length + 4
  if (manifestLen <= 0 || manifestStart + manifestLen > payload.length) {
    throw new BackupArchiveError('ARCHIVE_TRUNCATED', 'The backup payload is incomplete. The archive may have been cut short during copying.')
  }
  let manifest: BackupManifest
  try {
    manifest = JSON.parse(payload.subarray(manifestStart, manifestStart + manifestLen).toString('utf8')) as BackupManifest
  } catch {
    throw new BackupArchiveError('ARCHIVE_CORRUPT', 'The backup manifest could not be read.')
  }
  if (!manifest || manifest.format !== BACKUP_FORMAT || !Array.isArray(manifest.entries)) {
    throw new BackupArchiveError('ARCHIVE_CORRUPT', 'The backup manifest is not a recognised pharmacy backup.')
  }
  if (manifest.formatVersion !== BACKUP_FORMAT_VERSION) {
    throw new BackupArchiveError('ARCHIVE_UNSUPPORTED_VERSION', `This backup uses archive format v${String(manifest.formatVersion)}; this app supports v${BACKUP_FORMAT_VERSION}.`)
  }
  let cursor = manifestStart + manifestLen
  const entries = new Map<string, Buffer>()
  for (const entry of manifest.entries) {
    if (!entry || typeof entry.path !== 'string' || typeof entry.size !== 'number' || entry.size < 0 || cursor + entry.size > payload.length) {
      throw new BackupArchiveError('ARCHIVE_TRUNCATED', `The backup payload is missing entry data for ${String(entry?.path)}.`)
    }
    const bytes = payload.subarray(cursor, cursor + entry.size)
    cursor += entry.size
    if (sha256Buffer(bytes) !== entry.sha256) {
      throw new BackupArchiveError('ENTRY_CHECKSUM_MISMATCH', `The backup entry checksum does not match its manifest: ${entry.path}`)
    }
    if (entries.has(entry.path)) throw new BackupArchiveError('ARCHIVE_CORRUPT', `The backup manifest lists a duplicate entry: ${entry.path}`)
    entries.set(entry.path, bytes)
  }
  if (cursor !== payload.length) {
    throw new BackupArchiveError('ARCHIVE_CORRUPT', 'The backup payload has unexpected trailing data.')
  }
  return { manifest, entries }
}

export interface BuildArchiveInput {
  /** Manifest fields except `entries`, which is derived from the supplied entry list. */
  manifest: Omit<BackupManifest, 'entries'>
  entries: Array<{ path: string; role: BackupEntryRole; bytes: Buffer }>
  /** Passphrase used to derive the key-encryption key for this archive. */
  passphrase?: string
  /** Pre-derived key-encryption key (unattended scheduled backups), with its stored KDF. */
  kek?: Buffer
  /** KDF description matching `kek`; required when `kek` is supplied. */
  kdf?: BackupKdf
  salt?: Buffer
}

export interface BuildArchiveResult {
  buffer: Buffer
  archiveSha256: string
  header: BackupHeader
  /** The derived key-encryption key used for this archive (in memory only). */
  kek: Buffer
}

export function buildArchive(input: BuildArchiveInput): BuildArchiveResult {
  if (input.manifest.format !== BACKUP_FORMAT || input.manifest.formatVersion !== BACKUP_FORMAT_VERSION) {
    throw new BackupArchiveError('MANIFEST_INVALID', 'The backup manifest format is invalid.')
  }
  const entryBytes = new Map<string, Buffer>()
  const entries: BackupEntry[] = []
  for (const entry of input.entries) {
    if (!entry.path || entry.path.startsWith('/') || entry.path.includes('..') || entry.path.includes('\\')) {
      throw new BackupArchiveError('MANIFEST_INVALID', `Unsafe archive entry path: ${entry.path}`)
    }
    if (entryBytes.has(entry.path)) throw new BackupArchiveError('MANIFEST_INVALID', `Duplicate archive entry: ${entry.path}`)
    entryBytes.set(entry.path, entry.bytes)
    entries.push({ path: entry.path, role: entry.role, size: entry.bytes.length, sha256: sha256Buffer(entry.bytes) })
  }
  const manifest: BackupManifest = { ...input.manifest, entries }

  let kdf: BackupKdf
  let kek: Buffer
  if (input.kek) {
    if (input.kdf) kdf = assertKdf(input.kdf)
    else kdf = createKdf(input.salt)
    kek = input.kek
    if (kek.length !== 32) throw new BackupArchiveError('MANIFEST_INVALID', 'The backup key-encryption key must be 32 bytes.')
  } else {
    const passphrase = validateBackupPassphrase(input.passphrase)
    kdf = input.salt ? createKdf(input.salt) : createKdf()
    kek = deriveBackupKey(passphrase, kdf)
  }

  const dek = randomBytes(32)
  const keySlot = wrapKey(kek, dek)
  const headerBase = {
    format: BACKUP_FORMAT as typeof BACKUP_FORMAT,
    formatVersion: BACKUP_FORMAT_VERSION,
    createdAt: manifest.createdAt,
    kind: manifest.kind,
  }
  const payload = packPayload(manifest, entryBytes)
  const payloadIv = randomBytes(12)
  const payloadCipher = createCipheriv('aes-256-gcm', dek, payloadIv)
  payloadCipher.setAAD(payloadAad(headerBase))
  const ciphertext = Buffer.concat([payloadCipher.update(payload), payloadCipher.final()])
  const header: BackupHeader = {
    ...headerBase,
    kdf,
    keySlot,
    payload: {
      cipher: 'aes-256-gcm',
      iv: payloadIv.toString('base64'),
      tag: payloadCipher.getAuthTag().toString('base64'),
      length: ciphertext.length,
    },
  }
  const headerBytes = Buffer.from(JSON.stringify(header), 'utf8')
  const prefix = Buffer.alloc(BACKUP_MAGIC.length + 1 + 4)
  BACKUP_MAGIC.copy(prefix, 0)
  prefix.writeUInt8(BACKUP_FORMAT_VERSION, BACKUP_MAGIC.length)
  prefix.writeUInt32BE(headerBytes.length, BACKUP_MAGIC.length + 1)
  const buffer = Buffer.concat([prefix, headerBytes, ciphertext])
  return { buffer, archiveSha256: sha256Buffer(buffer), header, kek }
}

function parseHeader(buffer: Buffer): { header: BackupHeader; ciphertext: Buffer; headerLength: number } {
  const minimum = BACKUP_MAGIC.length + 1 + 4
  if (buffer.length < minimum || !buffer.subarray(0, BACKUP_MAGIC.length).equals(BACKUP_MAGIC)) {
    throw new BackupArchiveError('NOT_A_BACKUP_ARCHIVE', 'This file is not a pharmacy backup archive (.phb). Choose a backup file created by this app.')
  }
  const version = buffer.readUInt8(BACKUP_MAGIC.length)
  if (version !== BACKUP_FORMAT_VERSION) {
    throw new BackupArchiveError('ARCHIVE_UNSUPPORTED_VERSION', `This backup uses archive format v${version}; this app supports v${BACKUP_FORMAT_VERSION}.`)
  }
  const headerLen = buffer.readUInt32BE(BACKUP_MAGIC.length + 1)
  const headerStart = minimum
  const dataStart = headerStart + headerLen
  if (headerLen <= 0 || headerLen > 1024 * 1024 || dataStart > buffer.length) {
    throw new BackupArchiveError('ARCHIVE_TRUNCATED', 'The backup archive header is incomplete. The file may have been cut short during copying.')
  }
  let header: BackupHeader
  try {
    header = JSON.parse(buffer.subarray(headerStart, dataStart).toString('utf8')) as BackupHeader
  } catch {
    throw new BackupArchiveError('ARCHIVE_CORRUPT', 'The backup archive header could not be read.')
  }
  if (!header || header.format !== BACKUP_FORMAT || typeof header.createdAt !== 'string' || typeof header.kind !== 'string') {
    throw new BackupArchiveError('NOT_A_BACKUP_ARCHIVE', 'This file is not a pharmacy backup archive (.phb).')
  }
  if (header.formatVersion !== BACKUP_FORMAT_VERSION) {
    throw new BackupArchiveError('ARCHIVE_UNSUPPORTED_VERSION', `This backup uses archive format v${String(header.formatVersion)}; this app supports v${BACKUP_FORMAT_VERSION}.`)
  }
  if (!header.payload || header.payload.cipher !== 'aes-256-gcm' || typeof header.payload.length !== 'number') {
    throw new BackupArchiveError('ARCHIVE_CORRUPT', 'The backup archive header is missing payload information.')
  }
  const ciphertext = buffer.subarray(dataStart)
  if (ciphertext.length !== header.payload.length) {
    throw new BackupArchiveError('ARCHIVE_TRUNCATED', `The backup archive is incomplete (expected ${header.payload.length} encrypted bytes, found ${ciphertext.length}). Copy the whole file again.`)
  }
  return { header, ciphertext, headerLength: headerLen }
}

export interface OpenArchiveKey {
  passphrase?: string
  /** In-memory derived key for verifying an archive created by this process. */
  kek?: Buffer
}

export interface OpenedArchive {
  header: BackupHeader
  manifest: BackupManifest
  entries: Map<string, Buffer>
  archiveSha256: string
}

/**
 * Decrypt and verify an archive. Rejects a wrong passphrase, tampered header
 * or ciphertext, a truncated file, an unsupported version and any entry whose
 * checksum does not match the manifest.
 */
export function openArchive(buffer: Buffer, key: OpenArchiveKey): OpenedArchive {
  const { header, ciphertext } = parseHeader(buffer)
  const kdf = assertKdf(header.kdf)
  let kek: Buffer
  if (key.kek) {
    if (key.kek.length !== 32) throw new BackupArchiveError('ARCHIVE_DECRYPT_FAILED', 'The backup key is invalid.')
    kek = key.kek
  } else {
    const passphrase = validateBackupPassphrase(key.passphrase)
    kek = deriveBackupKey(passphrase, kdf)
  }
  const slot = header.keySlot
  if (!slot || slot.cipher !== 'aes-256-gcm') throw new BackupArchiveError('ARCHIVE_CORRUPT', 'The backup archive has no key slot.')
  const dek = unwrapKey(kek, slot)

  const payloadIv = Buffer.from(header.payload.iv, 'base64')
  const payloadTag = Buffer.from(header.payload.tag, 'base64')
  if (payloadIv.length !== 12 || payloadTag.length !== 16) throw new BackupArchiveError('ARCHIVE_CORRUPT', 'The backup archive payload metadata is invalid.')
  let payload: Buffer
  try {
    const decipher = createDecipheriv('aes-256-gcm', dek, payloadIv)
    decipher.setAAD(payloadAad(header))
    decipher.setAuthTag(payloadTag)
    payload = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  } catch {
    throw new BackupArchiveError('ARCHIVE_DECRYPT_FAILED', 'The passphrase is incorrect, or the backup archive is damaged. Check the passphrase and try again.')
  }
  const { manifest, entries } = unpackPayload(payload)
  if (manifest.createdAt !== header.createdAt || manifest.kind !== header.kind) {
    throw new BackupArchiveError('ARCHIVE_CORRUPT', 'The backup header does not match the encrypted manifest.')
  }
  if (!entries.has('database.sqlite')) throw new BackupArchiveError('ARCHIVE_CORRUPT', 'The backup archive does not contain a database snapshot.')
  return { header, manifest, entries, archiveSha256: sha256Buffer(buffer) }
}
