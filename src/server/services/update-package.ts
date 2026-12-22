/**
 * SYS-15 — signed, versioned offline update package format.
 *
 * A `.phup` file is a UTF-8 JSON envelope:
 *
 *   { format: "pharmacy-update-package", formatVersion: 1, algorithm: "ed25519",
 *     keyId: "poc-vendor-2026", payload: { ... }, signature: "<base64>" }
 *
 * `signature` is Ed25519 over the canonical JSON (`stableStringify`) of the
 * envelope without the signature field. The trust anchor (public key) is
 * compiled into the app (see update-trust.ts); unsigned packages, packages
 * signed by an unknown key and payloads changed after signing are rejected
 * before any payload field is interpreted.
 *
 * The payload carries:
 *   - identity/version/compatibility: packageId, version, kind, vendor,
 *     createdAt, optional expiresAt, releaseNotes, compatibility
 *     {minAppVersion, maxAppVersion?, minSchemaVersion, targetSchemaVersion};
 *   - `migrations`: optional forward SQL migrations that must be contiguous
 *     from the current schema version up to targetSchemaVersion;
 *   - `catalogue`: optional new products and effective-dated tax/classification
 *     rule updates for existing SKUs (applied through the normal catalog
 *     services, so all catalog invariants and audit rows are kept);
 *   - `configuration`: optional allow-listed store policy settings.
 *
 * Nothing here touches the database — this module is pure verification and
 * planning. `updates.ts` performs the snapshot dry-run, backup, transactional
 * apply and recovery.
 */
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto'
import { z } from 'zod'
import { stableStringify } from '../db'
import { APP_VERSION } from './backup'
import { DEFAULT_UPDATE_TRUST_ANCHORS, UPDATE_SIGNATURE_ALGORITHM, type UpdateTrustAnchor } from './update-trust'
import type { ProductInput, RuleInput } from './catalog'

export { APP_VERSION }

export const UPDATE_PACKAGE_FORMAT = 'pharmacy-update-package'
export const UPDATE_PACKAGE_FORMAT_VERSION = 1
export const UPDATE_PACKAGE_EXTENSION = '.phup'
export const UPDATE_CONFIRMATION_PHRASE = 'UPDATE'
export const MAX_UPDATE_PACKAGE_BYTES = 8 * 1024 * 1024

export class UpdatePackageError extends Error {
  readonly code: string
  readonly hint?: string
  readonly details?: unknown
  constructor(code: string, message: string, options: { hint?: string; details?: unknown } = {}) {
    super(message)
    this.name = 'UpdatePackageError'
    this.code = code
    this.hint = options.hint
    this.details = options.details
  }
}

// ---------------------------------------------------------------------------
// Settings that an update package may change (allow-list).
// ---------------------------------------------------------------------------

export interface UpdatableSettingDefinition {
  key: string
  label: string
  description: string
  validate: (value: unknown) => string | null
}

const isIntInRange = (value: unknown, min: number, max: number): boolean => typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max

export const UPDATABLE_SETTINGS: Record<string, UpdatableSettingDefinition> = {
  'sales.blockBelowCost': {
    key: 'sales.blockBelowCost',
    label: 'Block below-cost sales for staff without override',
    description: 'When true, sales below landed cost are blocked for users without sale.discount.override (existing sales are never recalculated).',
    validate: (value) => (typeof value === 'boolean' ? null : 'must be true or false'),
  },
  'sale.discount.lineThresholdBp': {
    key: 'sale.discount.lineThresholdBp',
    label: 'Per-line discount threshold (basis points)',
    description: 'Discounts above this per-line threshold need sale.discount.override.',
    validate: (value) => (isIntInRange(value, 0, 10000) ? null : 'must be an integer between 0 and 10000 basis points'),
  },
  'sale.discount.billThresholdBp': {
    key: 'sale.discount.billThresholdBp',
    label: 'Bill-level discount threshold (basis points)',
    description: 'Discounts above this bill-level threshold need sale.discount.override.',
    validate: (value) => (isIntInRange(value, 0, 10000) ? null : 'must be an integer between 0 and 10000 basis points'),
  },
  'rx.retentionMonths': {
    key: 'rx.retentionMonths',
    label: 'Prescription attachment retention (months)',
    description: 'Default retention for newly captured prescription attachments. Existing records keep their stored retention date.',
    validate: (value) => (isIntInRange(value, 1, 120) ? null : 'must be an integer between 1 and 120 months'),
  },
}

// ---------------------------------------------------------------------------
// Payload schema
// ---------------------------------------------------------------------------

const semverSchema = z.string().regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/, 'must be a semantic version like 1.2.3')
const isoDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'must be an ISO date (YYYY-MM-DD)')
const timestampSchema = z.string().min(10).max(40)

const ruleSchema = z
  .object({
    hsn: z.string().regex(/^\d{4,8}$/, 'HSN must be 4–8 digits'),
    gstRateBp: z.number().int().min(0).max(10000),
    taxInclusive: z.boolean().optional(),
    schedule: z.enum(['otc', 'h', 'h1', 'x', 'ndps', 'unverified']),
    prescriptionRequired: z.boolean().optional(),
    classificationVerified: z.boolean().optional(),
    storageClass: z.string().max(40).nullable().optional(),
    source: z.string().max(160).nullable().optional(),
    verifiedAt: z.string().max(40).nullable().optional(),
    effectiveFrom: isoDateSchema.optional(),
    effectiveTo: isoDateSchema.nullable().optional(),
  })
  .strict()

const unitSchema = z
  .object({
    code: z.string().min(1).max(24),
    label: z.string().min(1).max(80),
    factorToBase: z.number().int().min(1).max(100000),
    canSell: z.boolean(),
    canPurchase: z.boolean(),
    isDefaultSale: z.boolean().optional(),
    isDefaultPurchase: z.boolean().optional(),
  })
  .strict()

const aliasSchema = z.union([
  z.string().min(1).max(120),
  z
    .object({
      alias: z.string().min(1).max(120),
      kind: z.string().max(24).optional(),
    })
    .strict(),
])

const productSchema = z
  .object({
    skuCode: z.string().min(1).max(60),
    name: z.string().min(1).max(160),
    brand: z.string().max(120).nullable().optional(),
    genericName: z.string().max(200).nullable().optional(),
    composition: z.array(z.unknown()).max(20).optional(),
    strength: z.string().max(80).nullable().optional(),
    dosageForm: z.string().max(80).nullable().optional(),
    route: z.string().max(60).nullable().optional(),
    releaseType: z.string().max(60).nullable().optional(),
    manufacturer: z.string().max(160).nullable().optional(),
    packSizeBase: z.number().int().min(1).max(100000),
    packLabel: z.string().min(1).max(120),
    baseUnitLabel: z.string().min(1).max(40),
    boxesPerCase: z.number().int().min(1).max(10000).nullable().optional(),
    barcode: z.string().max(40).nullable().optional(),
    category: z.string().max(80).nullable().optional(),
    defaultRack: z.string().max(40).nullable().optional(),
    splittable: z.boolean().optional(),
    notes: z.string().max(2000).nullable().optional(),
    provenance: z.record(z.unknown()).optional(),
    units: z.array(unitSchema).max(20).optional(),
    rule: ruleSchema,
    aliases: z.array(aliasSchema).max(30).optional(),
    allowSharedBarcode: z.boolean().optional(),
  })
  .strict()

const catalogueRuleSchema = z
  .object({
    skuCode: z.string().min(1).max(60),
    rule: ruleSchema,
  })
  .strict()

const settingSchema = z
  .object({
    key: z.string().min(1).max(80),
    value: z.any(),
  })
  .strict()

const migrationSchema = z
  .object({
    version: z.number().int().min(1).max(100000),
    name: z.string().regex(/^[a-z][a-z0-9_]{4,80}$/, 'migration name must be lowercase snake_case (5–81 chars)'),
    sql: z.string().min(1).max(200000),
  })
  .strict()

const payloadSchema = z
  .object({
    packageId: z.string().min(2).max(80).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'packageId may use letters, digits, dot, underscore and hyphen'),
    version: semverSchema,
    kind: z.enum(['software', 'catalogue', 'configuration', 'combined']),
    vendor: z.string().min(1).max(160),
    createdAt: timestampSchema,
    expiresAt: timestampSchema.optional(),
    releaseNotes: z.string().max(4000).optional(),
    compatibility: z
      .object({
        minAppVersion: semverSchema,
        maxAppVersion: semverSchema.optional(),
        minSchemaVersion: z.number().int().min(1).max(100000),
        targetSchemaVersion: z.number().int().min(1).max(100000),
      })
      .strict(),
    migrations: z.array(migrationSchema).max(50).optional(),
    catalogue: z
      .object({
        products: z.array(productSchema).max(200).optional(),
        rules: z.array(catalogueRuleSchema).max(500).optional(),
      })
      .strict()
      .optional(),
    configuration: z
      .object({
        settings: z.array(settingSchema).max(50).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()

export type UpdatePackagePayload = z.infer<typeof payloadSchema>
export type UpdateMigration = { version: number; name: string; sql: string }

export interface UpdatePackageEnvelope {
  format: string
  formatVersion: number
  algorithm: string
  keyId: string
  payload: unknown
  signature: string
}

export interface ParsedUpdatePackage {
  envelope: UpdatePackageEnvelope
  payload: UpdatePackagePayload
  keyId: string
  anchorLabel: string
  packageSha256: string
  sizeBytes: number
}

export interface UpdatePlan {
  fromSchemaVersion: number
  targetSchemaVersion: number
  migrations: UpdateMigration[]
  products: ProductInput[]
  rules: Array<{ skuCode: string; rule: RuleInput }>
  settings: Array<{ key: string; value: unknown }>
}

export interface UpdateCompatibilityInput {
  appVersion?: string
  currentSchemaVersion: number
}

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** Compare two `major.minor.patch` versions (-1, 0, 1). */
export function compareUpdateVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  for (let i = 0; i < 3; i += 1) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0) ? 1 : -1
  }
  return 0
}

/** Canonical bytes covered by the Ed25519 signature (also used by tooling/tests that construct signed fixtures). */
export function canonicalUpdateSigningInput(envelope: Pick<UpdatePackageEnvelope, 'format' | 'formatVersion' | 'algorithm' | 'keyId' | 'payload'>): Buffer {
  return signingInput(envelope)
}

function signingInput(envelope: Pick<UpdatePackageEnvelope, 'format' | 'formatVersion' | 'algorithm' | 'keyId' | 'payload'>): Buffer {
  return Buffer.from(
    stableStringify({
      format: envelope.format,
      formatVersion: envelope.formatVersion,
      algorithm: envelope.algorithm,
      keyId: envelope.keyId,
      payload: envelope.payload,
    }),
    'utf8',
  )
}

function normalizeEnvelopeForSigning(envelope: UpdatePackageEnvelope): UpdatePackageEnvelope {
  return {
    format: envelope.format,
    formatVersion: envelope.formatVersion,
    algorithm: envelope.algorithm,
    keyId: envelope.keyId,
    payload: envelope.payload,
    signature: envelope.signature,
  }
}

/**
 * Build a signed package from a payload object. Validates the payload first,
 * so a malformed fixture can never produce a "validly signed" bad package by
 * accident. Used by tests, the vendor packaging script and the capture script.
 */
export function buildSignedUpdatePackage(
  payload: unknown,
  privateKeyPem: string,
  options: { keyId?: string; formatVersion?: number } = {},
): { buffer: Buffer; envelope: UpdatePackageEnvelope; payload: UpdatePackagePayload; packageSha256: string; keyId: string } {
  const parsed = payloadSchema.safeParse(payload)
  if (!parsed.success) {
    throw new UpdatePackageError('PACKAGE_INVALID', 'The update payload does not match the package schema.', {
      details: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
    })
  }
  const unsigned = {
    format: UPDATE_PACKAGE_FORMAT,
    formatVersion: options.formatVersion ?? UPDATE_PACKAGE_FORMAT_VERSION,
    algorithm: UPDATE_SIGNATURE_ALGORITHM,
    keyId: options.keyId ?? 'poc-vendor-2026',
    payload: parsed.data,
  }
  const signature = sign(null, signingInput(unsigned), createPrivateKey(privateKeyPem)).toString('base64')
  const envelope: UpdatePackageEnvelope = { ...unsigned, signature }
  const buffer = Buffer.from(JSON.stringify(envelope), 'utf8')
  return { buffer, envelope, payload: parsed.data, packageSha256: sha256Hex(buffer), keyId: unsigned.keyId }
}

export interface ParseUpdatePackageOptions {
  trustAnchors?: readonly UpdateTrustAnchor[]
  now?: Date
}

/**
 * Parse, authenticate and structurally validate a `.phup` package.
 * Throws UpdatePackageError with a stable code before any payload is used.
 */
export function parseUpdatePackage(input: Buffer | string, options: ParseUpdatePackageOptions = {}): ParsedUpdatePackage {
  const raw = Buffer.isBuffer(input) ? input : Buffer.from(input, 'utf8')
  if (raw.length === 0) throw new UpdatePackageError('PACKAGE_CORRUPT', 'The update package file is empty.')
  if (raw.length > MAX_UPDATE_PACKAGE_BYTES) {
    throw new UpdatePackageError('PACKAGE_TOO_LARGE', `The update package is larger than ${Math.round(MAX_UPDATE_PACKAGE_BYTES / 1024 / 1024)} MB.`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.toString('utf8'))
  } catch {
    throw new UpdatePackageError('PACKAGE_CORRUPT', 'The update package is not valid JSON. Copy the whole .phup file again from the vendor/USB drive.', {
      hint: 'Use the file exactly as supplied by the vendor; do not edit or rename it to a different format.',
    })
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new UpdatePackageError('PACKAGE_NOT_RECOGNIZED', 'This file is not a pharmacy update package (.phup).')
  }
  const envelope = parsed as Partial<UpdatePackageEnvelope>
  if (envelope.format !== UPDATE_PACKAGE_FORMAT) {
    throw new UpdatePackageError('PACKAGE_NOT_RECOGNIZED', 'This file is not a pharmacy update package (.phup).')
  }
  if (envelope.formatVersion !== UPDATE_PACKAGE_FORMAT_VERSION) {
    throw new UpdatePackageError('PACKAGE_UNSUPPORTED_FORMAT', `This update package uses format v${String(envelope.formatVersion)}; this app supports v${UPDATE_PACKAGE_FORMAT_VERSION}.`, {
      hint: 'Install a matching app version first, or ask the vendor for a package in the supported format.',
    })
  }
  if (envelope.algorithm !== UPDATE_SIGNATURE_ALGORITHM) {
    throw new UpdatePackageError('PACKAGE_UNSUPPORTED_ALGORITHM', `This update package uses an unsupported signature algorithm (${String(envelope.algorithm)}).`)
  }
  if (typeof envelope.keyId !== 'string' || envelope.keyId.length === 0 || envelope.keyId.length > 80) {
    throw new UpdatePackageError('PACKAGE_INVALID', 'The update package does not name a signing key.')
  }
  if (typeof envelope.signature !== 'string' || envelope.signature.length === 0) {
    throw new UpdatePackageError('SIGNATURE_INVALID', 'The update package is not signed. Unsigned packages are not accepted.', {
      hint: 'Only packages signed by the trusted vendor key can be applied.',
    })
  }
  const anchors = options.trustAnchors ?? DEFAULT_UPDATE_TRUST_ANCHORS
  const anchor = anchors.find((item) => item.keyId === envelope.keyId)
  if (!anchor) {
    throw new UpdatePackageError('UNKNOWN_SIGNING_KEY', `The update package is signed with an unknown key (“${envelope.keyId}”). This installation does not trust that signer.`, {
      hint: 'Only packages signed by a trusted vendor key can be applied. Check you are using the vendor’s official package for this app version.',
      details: { keyId: envelope.keyId },
    })
  }
  const now = options.now ?? new Date()
  if (anchor.notBefore && now.getTime() < Date.parse(anchor.notBefore)) {
    throw new UpdatePackageError('SIGNING_KEY_NOT_ACTIVE', `The signing key “${anchor.keyId}” is not yet valid for this installation.`)
  }
  if (anchor.notAfter && now.getTime() > Date.parse(anchor.notAfter)) {
    throw new UpdatePackageError('SIGNING_KEY_EXPIRED', `The signing key “${anchor.keyId}” is no longer valid for this installation.`, {
      hint: 'Ask the vendor for a package signed with the current key.',
    })
  }
  const signingEnvelope = normalizeEnvelopeForSigning(envelope as UpdatePackageEnvelope)
  let signatureValid = false
  try {
    signatureValid = verify(null, signingInput(signingEnvelope), createPublicKey(anchor.publicKeyPem), Buffer.from(envelope.signature, 'base64'))
  } catch {
    signatureValid = false
  }
  if (!signatureValid) {
    throw new UpdatePackageError(
      'SIGNATURE_INVALID',
      'The update package signature is not valid for its contents. The file is corrupt or was modified after the vendor signed it.',
      { hint: 'Copy the package again from the vendor/USB drive. Modified or re-packaged files are rejected and nothing is changed.' },
    )
  }
  const payloadResult = payloadSchema.safeParse(envelope.payload)
  if (!payloadResult.success) {
    throw new UpdatePackageError('PACKAGE_INVALID', 'The signed update package payload is malformed or contains unsupported fields.', {
      details: payloadResult.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
    })
  }
  const payload = payloadResult.data
  if (Number.isNaN(Date.parse(payload.createdAt))) {
    throw new UpdatePackageError('PACKAGE_INVALID', 'The update package has an invalid createdAt timestamp.')
  }
  if (payload.expiresAt) {
    if (Number.isNaN(Date.parse(payload.expiresAt))) throw new UpdatePackageError('PACKAGE_INVALID', 'The update package has an invalid expiresAt timestamp.')
    if (now.getTime() > Date.parse(payload.expiresAt)) {
      throw new UpdatePackageError('PACKAGE_EXPIRED', `This update package expired on ${payload.expiresAt}.`, {
        hint: 'Ask the vendor for a current package. Expired packages are not applied.',
      })
    }
  }
  return {
    envelope: signingEnvelope,
    payload,
    keyId: envelope.keyId,
    anchorLabel: anchor.label,
    packageSha256: sha256Hex(raw),
    sizeBytes: raw.length,
  }
}

// ---------------------------------------------------------------------------
// Migration SQL guard
// ---------------------------------------------------------------------------

interface SqlToken {
  kind: 'word' | 'punct' | 'string' | 'ident' | 'number'
  value: string
  upper: string
}

/**
 * Tokenize SQL enough to reason about statement boundaries and keywords:
 * single-quoted strings, quoted identifiers (`"x"`, `` `x` ``, `[x]`), line
 * comments and block comments are skipped/opaque; other words are upper-cased.
 */
function tokenizeMigrationSql(sql: string): SqlToken[] {
  const tokens: SqlToken[] = []
  let i = 0
  const n = sql.length
  while (i < n) {
    const ch = sql[i]
    if (/\s/.test(ch)) {
      i += 1
      continue
    }
    if (ch === '-' && sql[i + 1] === '-') {
      const nl = sql.indexOf('\n', i)
      i = nl === -1 ? n : nl + 1
      continue
    }
    if (ch === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2)
      i = end === -1 ? n : end + 2
      continue
    }
    if (ch === "'") {
      let j = i + 1
      while (j < n) {
        if (sql[j] === "'") {
          if (sql[j + 1] === "'") {
            j += 2
            continue
          }
          break
        }
        j += 1
      }
      tokens.push({ kind: 'string', value: "'", upper: '' })
      i = j + 1
      continue
    }
    if (ch === '"' || ch === '`') {
      let j = i + 1
      while (j < n) {
        if (sql[j] === ch) {
          if (sql[j + 1] === ch) {
            j += 2
            continue
          }
          break
        }
        j += 1
      }
      tokens.push({ kind: 'ident', value: ch, upper: '' })
      i = j + 1
      continue
    }
    if (ch === '[') {
      const end = sql.indexOf(']', i + 1)
      tokens.push({ kind: 'ident', value: '[', upper: '' })
      i = end === -1 ? n : end + 1
      continue
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1
      while (j < n && /[A-Za-z0-9_$]/.test(sql[j])) j += 1
      const value = sql.slice(i, j)
      tokens.push({ kind: 'word', value, upper: value.toUpperCase() })
      i = j
      continue
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1
      while (j < n && /[0-9A-Za-z_.]/.test(sql[j])) j += 1
      tokens.push({ kind: 'number', value: sql.slice(i, j), upper: '' })
      i = j
      continue
    }
    tokens.push({ kind: 'punct', value: ch, upper: ch })
    i += 1
  }
  return tokens
}

function startsCreateTrigger(tokens: SqlToken[], index: number): boolean {
  if (tokens[index]?.kind !== 'word' || tokens[index].upper !== 'CREATE') return false
  let j = index + 1
  if (tokens[j]?.upper === 'TEMP' || tokens[j]?.upper === 'TEMPORARY') j += 1
  if (tokens[j]?.upper === 'IF' && tokens[j + 1]?.upper === 'NOT' && tokens[j + 2]?.upper === 'EXISTS') j += 3
  return tokens[j]?.kind === 'word' && tokens[j].upper === 'TRIGGER'
}

// Keywords that may never appear in a signed migration (outside strings,
// quoted identifiers and comments). BEGIN/END are handled separately so that
// `CREATE TRIGGER ... BEGIN ... END` and `CASE ... END` expressions remain valid.
const MIGRATION_FORBIDDEN_KEYWORDS = new Set(['PRAGMA', 'ATTACH', 'DETACH', 'VACUUM', 'COMMIT', 'ROLLBACK', 'SAVEPOINT', 'RELEASE'])
const MIGRATION_FORBIDDEN_LEADING = new Set(['BEGIN', 'END', 'COMMIT', 'ROLLBACK', 'SAVEPOINT', 'RELEASE'])
const MIGRATION_ALLOWED_FIRST = new Set([
  'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'REPLACE', 'WITH', 'CREATE', 'ALTER', 'DROP', 'INDEX', 'REINDEX', 'ANALYZE',
])

/**
 * Validate the SQL of one package migration. Signed migration SQL is vendor-
 * controlled, but a migration must stay inside the update's single transaction:
 * it may not commit/roll back/start transactions or savepoints, and may not use
 * PRAGMA / ATTACH / DETACH / VACUUM to escape the transaction or change SQLite
 * internals. `CREATE TRIGGER ... BEGIN ... END` bodies (and CASE ... END
 * expressions) are allowed. Returns a human-readable reason, or null when safe.
 */
export function validateMigrationSql(sql: string): string | null {
  const tokens = tokenizeMigrationSql(sql)
  if (tokens.length === 0) return 'the migration SQL is empty'
  interface Statement {
    tokens: SqlToken[]
    isTrigger: boolean
  }
  const statements: Statement[] = []
  let i = 0
  while (i < tokens.length) {
    const token = tokens[i]
    if (token.kind === 'punct' && token.value === ';') {
      i += 1
      continue
    }
    if (startsCreateTrigger(tokens, i)) {
      const stmt: SqlToken[] = []
      let beginSeen = false
      let bodyDepth = 0
      let caseDepth = 0
      let j = i
      let closed = false
      while (j < tokens.length) {
        const tok = tokens[j]
        stmt.push(tok)
        if (tok.kind === 'word') {
          if (!beginSeen) {
            if (tok.upper === 'CASE') caseDepth += 1
            else if (tok.upper === 'END' && caseDepth > 0) caseDepth -= 1
            else if (tok.upper === 'BEGIN' && caseDepth === 0) {
              beginSeen = true
              bodyDepth = 1
            }
          } else if (tok.upper === 'CASE') caseDepth += 1
          else if (tok.upper === 'END') {
            if (caseDepth > 0) caseDepth -= 1
            else {
              bodyDepth -= 1
              if (bodyDepth === 0) closed = true
            }
          } else if (tok.upper === 'BEGIN') bodyDepth += 1
        }
        if (closed && tok.kind === 'punct' && tok.value === ';') {
          j += 1
          break
        }
        j += 1
      }
      if (!beginSeen || !closed) return 'a CREATE TRIGGER statement is missing its BEGIN … END body'
      statements.push({ tokens: stmt, isTrigger: true })
      i = j
      continue
    }
    // Plain statement: collect until the next top-level semicolon. Semicolons
    // are not valid inside non-trigger SQL statements in SQLite, so a plain
    // scan is sufficient here.
    const stmt: SqlToken[] = []
    let j = i
    while (j < tokens.length) {
      const tok = tokens[j]
      if (tok.kind === 'punct' && tok.value === ';') {
        j += 1
        break
      }
      stmt.push(tok)
      j += 1
    }
    if (stmt.length > 0) statements.push({ tokens: stmt, isTrigger: false })
    i = j
  }
  if (statements.length === 0) return 'the migration SQL does not contain a statement'

  for (const statement of statements) {
    const words = statement.tokens.filter((token) => token.kind === 'word')
    const firstWord = words[0]
    const leading = statement.tokens.find((token) => token.kind !== 'punct')
    if (firstWord && MIGRATION_FORBIDDEN_LEADING.has(firstWord.upper)) {
      return `${firstWord.upper} statements are not allowed in a migration (the update manages one transaction)`
    }
    if (!statement.isTrigger && firstWord && !MIGRATION_ALLOWED_FIRST.has(firstWord.upper)) {
      return `statement starting with ${firstWord.upper || leading?.value || '?'} is not allowed in a migration`
    }
    for (const token of statement.tokens) {
      if (token.kind !== 'word') continue
      if (MIGRATION_FORBIDDEN_KEYWORDS.has(token.upper)) {
        return `${token.upper} is not allowed in a migration (use data/schema statements only)`
      }
      if (token.upper === 'BEGIN' && !statement.isTrigger) {
        return 'BEGIN is not allowed in a migration outside a CREATE TRIGGER body'
      }
    }
  }
  return null
}

/**
 * Check application/schema compatibility and build the executable plan.
 * Throws UpdatePackageError (with a specific code) on any incompatibility.
 */
export function validateUpdateCompatibility(payload: UpdatePackagePayload, input: UpdateCompatibilityInput): UpdatePlan {
  const appVersion = input.appVersion ?? APP_VERSION
  const currentSchema = input.currentSchemaVersion
  const compatibility = payload.compatibility

  // App version window.
  if (compareUpdateVersions(appVersion, compatibility.minAppVersion) < 0) {
    throw new UpdatePackageError(
      'APP_VERSION_UNSUPPORTED',
      `This update requires app version ${compatibility.minAppVersion} or newer; this installation is ${appVersion}.`,
      { hint: 'Install the matching app version first. The current installation was not changed.', details: { appVersion, minAppVersion: compatibility.minAppVersion } },
    )
  }
  if (compatibility.maxAppVersion && compareUpdateVersions(appVersion, compatibility.maxAppVersion) > 0) {
    throw new UpdatePackageError(
      'APP_VERSION_UNSUPPORTED',
      `This update is only for app versions up to ${compatibility.maxAppVersion}; this installation is ${appVersion}.`,
      { hint: 'Ask the vendor for a package for this app version. The current installation was not changed.', details: { appVersion, maxAppVersion: compatibility.maxAppVersion } },
    )
  }

  const target = compatibility.targetSchemaVersion
  if (target < currentSchema) {
    throw new UpdatePackageError(
      'UPDATE_DOWNGRADE_UNSUPPORTED',
      `This package targets database schema v${target}, but this installation is already at v${currentSchema}. Downgrades are not supported.`,
      { hint: 'Restore a pre-update backup through Settings → Backup & restore instead of applying an older package.' },
    )
  }
  if (currentSchema < compatibility.minSchemaVersion) {
    throw new UpdatePackageError(
      'SCHEMA_VERSION_UNSUPPORTED',
      `This update requires database schema v${compatibility.minSchemaVersion} or newer; this installation is at v${currentSchema}.`,
      { hint: 'Install the prerequisite app version/update first; the current installation was not changed.' },
    )
  }

  const migrations = [...(payload.migrations ?? [])].sort((a, b) => a.version - b.version)
  if (target === currentSchema) {
    if (migrations.length > 0) {
      throw new UpdatePackageError('MIGRATION_PLAN_INVALID', `The package declares migrations but its target schema (v${target}) is already the current schema.`)
    }
  } else {
    const expected: number[] = []
    for (let version = currentSchema + 1; version <= target; version += 1) expected.push(version)
    const actual = migrations.map((migration) => migration.version)
    if (actual.length !== expected.length || actual.some((version, index) => version !== expected[index])) {
      throw new UpdatePackageError(
        'MIGRATION_PLAN_INVALID',
        `The package migrations must cover exactly schema v${currentSchema + 1}${target > currentSchema + 1 ? `–v${target}` : ''} in order; found [${actual.join(', ')}].`,
        { hint: 'The package is not applicable to this database version. No data was changed.', details: { currentSchema, target, expected, actual } },
      )
    }
    const names = new Set<string>()
    for (const migration of migrations) {
      if (names.has(migration.name)) throw new UpdatePackageError('MIGRATION_PLAN_INVALID', `Duplicate migration name in the package: ${migration.name}`)
      names.add(migration.name)
    }
  }

  // Signed migration SQL may not escape the update's single transaction or
  // change SQLite internals (transaction control, PRAGMA, ATTACH/DETACH, VACUUM).
  for (const migration of migrations) {
    const reason = validateMigrationSql(migration.sql)
    if (reason) {
      throw new UpdatePackageError('MIGRATION_SQL_NOT_ALLOWED', `Migration v${migration.version} (${migration.name}) contains SQL that is not allowed in a signed migration: ${reason}.`, {
        hint: 'The package was rejected before any change. Ask the vendor for a corrected package; migrations may contain schema/data statements and CREATE TRIGGER … BEGIN … END bodies only.',
        details: { version: migration.version, name: migration.name, reason },
      })
    }
  }

  const products = (payload.catalogue?.products ?? []) as unknown as ProductInput[]
  const rules = (payload.catalogue?.rules ?? []).map((item) => ({ skuCode: item.skuCode, rule: item.rule as unknown as RuleInput }))
  const settings = (payload.configuration?.settings ?? []) as Array<{ key: string; value: unknown }>

  // Allow-listed configuration settings with typed/bounded values.
  const seenKeys = new Set<string>()
  for (const setting of settings) {
    const definition = UPDATABLE_SETTINGS[setting.key]
    if (!definition) {
      throw new UpdatePackageError('CONFIGURATION_SETTING_NOT_ALLOWED', `The package tries to change a setting that updates are not allowed to change: ${setting.key}`, {
        hint: 'Only documented operational settings can be shipped in a configuration update. Nothing was changed.',
      })
    }
    if (seenKeys.has(setting.key)) throw new UpdatePackageError('PACKAGE_INVALID', `The package sets the same configuration key twice: ${setting.key}`)
    seenKeys.add(setting.key)
    const problem = definition.validate(setting.value)
    if (problem) {
      throw new UpdatePackageError('CONFIGURATION_VALUE_INVALID', `Invalid value for configuration setting ${setting.key}: ${problem}.`, {
        hint: 'Nothing was changed. Ask the vendor for a corrected package.',
      })
    }
  }

  // Catalogue product duplicates within the package.
  const skus = new Set<string>()
  for (const product of products) {
    const sku = String(product.skuCode ?? '').trim().toUpperCase()
    if (!sku) throw new UpdatePackageError('PACKAGE_INVALID', 'A catalogue product in the package has no SKU code.')
    if (skus.has(sku)) throw new UpdatePackageError('PACKAGE_INVALID', `The package adds the same product SKU twice: ${sku}`)
    skus.add(sku)
  }

  if (migrations.length + products.length + rules.length + settings.length === 0) {
    throw new UpdatePackageError('PACKAGE_EMPTY', 'The update package does not contain any migrations, catalogue changes or configuration settings.')
  }

  return {
    fromSchemaVersion: currentSchema,
    targetSchemaVersion: target,
    migrations,
    products,
    rules,
    settings,
  }
}

/** Human-readable summary used by preflight responses and the owner UI. */
export function summarizeUpdatePackage(parsed: ParsedUpdatePackage): {
  packageId: string
  version: string
  kind: string
  vendor: string
  createdAt: string
  expiresAt: string | null
  releaseNotes: string
  keyId: string
  packageSha256: string
  sizeBytes: number
  compatibility: UpdatePackagePayload['compatibility']
  migrations: Array<{ version: number; name: string }>
  catalogue: { products: string[]; rules: Array<{ skuCode: string; effectiveFrom: string | null }> }
  configuration: Array<{ key: string; label: string; value: unknown }>
} {
  const payload = parsed.payload
  return {
    packageId: payload.packageId,
    version: payload.version,
    kind: payload.kind,
    vendor: payload.vendor,
    createdAt: payload.createdAt,
    expiresAt: payload.expiresAt ?? null,
    releaseNotes: payload.releaseNotes ?? '',
    keyId: parsed.keyId,
    packageSha256: parsed.packageSha256,
    sizeBytes: parsed.sizeBytes,
    compatibility: payload.compatibility,
    migrations: (payload.migrations ?? []).map((migration) => ({ version: migration.version, name: migration.name })),
    catalogue: {
      products: (payload.catalogue?.products ?? []).map((product) => product.skuCode),
      rules: (payload.catalogue?.rules ?? []).map((item) => ({ skuCode: item.skuCode, effectiveFrom: item.rule.effectiveFrom ?? null })),
    },
    configuration: (payload.configuration?.settings ?? []).map((setting) => ({
      key: setting.key,
      label: UPDATABLE_SETTINGS[setting.key]?.label ?? setting.key,
      value: setting.value,
    })),
  }
}

/** Trust anchor fingerprint helper for diagnostics/UI (SHA-256 of the public key DER, first 16 hex chars). */
export function updateAnchorFingerprint(anchor: UpdateTrustAnchor): string {
  try {
    const der = createPublicKey(anchor.publicKeyPem).export({ type: 'spki', format: 'der' })
    return sha256Hex(Buffer.from(der)).slice(0, 16)
  } catch {
    return 'invalid'
  }
}
