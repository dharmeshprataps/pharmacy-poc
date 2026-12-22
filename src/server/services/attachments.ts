import { createCipheriv, createDecipheriv, randomBytes, createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import type { Db } from '../db'
import { newId, sha256Hex } from '../db'
import type { ServiceContext } from '../context'
import { badRequest, forbidden, notFound } from '../../shared/errors'
import { writeAudit } from '../audit'

const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024
const ALLOWED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'application/pdf'])

function loadOrCreateKey(dataDir: string): Buffer {
  const dir = resolve(dataDir)
  mkdirSync(dir, { recursive: true })
  const keyPath = join(dir, 'attachment.key')
  if (!existsSync(keyPath)) {
    const key = randomBytes(32)
    writeFileSync(keyPath, key.toString('base64'), { mode: 0o600 })
    return key
  }
  const key = Buffer.from(readFileSync(keyPath, 'utf8').trim(), 'base64')
  if (key.length !== 32) throw new Error('Attachment key is corrupt')
  return key
}

export interface SaveAttachmentInput {
  storeId: string
  kind: string
  refType?: string | null
  refId?: string | null
  originalName?: string | null
  mime: string
  bytes: Buffer
  retentionUntil?: string | null
  uploadedBy: string
  now: Date
  dataDir: string
}

export interface AttachmentSaved {
  id: string
  sha256: string
  sizeBytes: number
}

/** Encrypt, store on disk, and insert metadata within the caller's transaction. */
export function saveAttachment(db: Db, input: SaveAttachmentInput): AttachmentSaved {
  if (!ALLOWED_MIME.has(input.mime)) throw badRequest('UNSUPPORTED_ATTACHMENT_TYPE', 'Only JPEG, PNG, WebP and PDF attachments are accepted')
  if (input.bytes.length === 0) throw badRequest('EMPTY_ATTACHMENT', 'The attachment is empty')
  if (input.bytes.length > MAX_ATTACHMENT_BYTES) throw badRequest('ATTACHMENT_TOO_LARGE', `Attachments are limited to ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB`)
  const id = newId()
  const key = loadOrCreateKey(input.dataDir)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const ciphertext = Buffer.concat([cipher.update(input.bytes), cipher.final()])
  const authTag = cipher.getAuthTag()
  // Persist a POSIX-normalized relative path (forward slashes) in the database:
  // it is stable across platforms and lets API/tests compare `attachments/...`
  // on Windows too. `resolve()` accepts both separators for the actual file
  // operation, and `safeAttachmentPath()` validates containment with
  // path.relative (correct on Windows).
  const rel = `attachments/${input.storeId}/${id}.bin`
  const abs = resolve(input.dataDir, rel)
  mkdirSync(resolve(abs, '..'), { recursive: true })
  writeFileSync(abs, ciphertext, { mode: 0o600 })
  const sha256 = createHash('sha256').update(input.bytes).digest('hex')
  db.prepare(
    `INSERT INTO attachments(id, store_id, kind, ref_type, ref_id, original_name, mime, size_bytes, sha256, storage_path, iv, auth_tag, retention_until, uploaded_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.storeId,
    input.kind,
    input.refType ?? null,
    input.refId ?? null,
    input.originalName ?? null,
    input.mime,
    input.bytes.length,
    sha256,
    rel,
    iv.toString('base64'),
    authTag.toString('base64'),
    input.retentionUntil ?? null,
    input.uploadedBy,
    input.now.toISOString(),
  )
  return { id, sha256, sizeBytes: input.bytes.length }
}

export interface AttachmentMeta {
  id: string
  store_id: string
  kind: string
  ref_type: string | null
  ref_id: string | null
  original_name: string | null
  mime: string
  size_bytes: number
  sha256: string
  storage_path: string
  iv: string
  auth_tag: string
  retention_until: string | null
  uploaded_by: string | null
  created_at: string
}

export function getAttachmentMeta(db: Db, storeId: string, id: string): AttachmentMeta {
  const row = db.prepare('SELECT * FROM attachments WHERE id = ? AND store_id = ?').get(id, storeId) as AttachmentMeta | undefined
  if (!row) throw notFound('Attachment')
  return row
}

/**
 * Resolve an attachment path and require it to stay inside the data directory.
 * Uses path.relative so the check is correct on both POSIX and Windows
 * (backslash separators); `abs.startsWith(root + '/')` is not.
 */
export function safeAttachmentPath(dataDir: string, storagePath: string): string {
  const root = resolve(dataDir)
  const abs = resolve(root, storagePath)
  const rel = relative(root, abs)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) throw forbidden('Invalid attachment path')
  return abs
}

export function readAttachmentBytes(dataDir: string, meta: AttachmentMeta): Buffer {
  const abs = safeAttachmentPath(dataDir, meta.storage_path)
  if (!existsSync(abs)) throw notFound('Attachment file')
  const key = loadOrCreateKey(dataDir)
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(meta.iv, 'base64'))
  decipher.setAuthTag(Buffer.from(meta.auth_tag, 'base64'))
  const plaintext = Buffer.concat([decipher.update(readFileSync(abs)), decipher.final()])
  const digest = createHash('sha256').update(plaintext).digest('hex')
  if (digest !== meta.sha256) throw new Error('Attachment integrity check failed')
  return plaintext
}

/** Rx attachment access must be explicitly permitted and is always audited. */
export function readPrescriptionAttachment(ctx: ServiceContext, attachmentId: string): { meta: AttachmentMeta; bytes: Buffer } {
  if (!ctx.actor.permissions.has('rx.attachment.read')) throw forbidden('Missing permission: rx.attachment.read', { permission: 'rx.attachment.read' })
  const meta = getAttachmentMeta(ctx.db, ctx.actor.storeId, attachmentId)
  if (meta.kind !== 'prescription') throw notFound('Prescription attachment')
  const bytes = readAttachmentBytes(ctx.dataDir, meta)
  writeAudit(ctx.db, {
    storeId: ctx.actor.storeId,
    actorUserId: ctx.actor.userId,
    action: 'attachment.read',
    entityType: 'attachment',
    entityId: attachmentId,
    metadata: { kind: meta.kind, refType: meta.ref_type, refId: meta.ref_id },
    now: ctx.now(),
  })
  return { meta, bytes }
}
