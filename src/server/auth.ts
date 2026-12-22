import { randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto'
import type { NextFunction, Request, Response } from 'express'
import type { Db } from './db'
import { newId, sha256Hex, withImmediate } from './db'
import { AppError, badRequest, conflict, forbidden, unauthorized } from '../shared/errors'
import { listPermissions, permissionsForRole, type Permission, type Role, ROLES } from '../shared/permissions'
import type { Actor, ServiceContext } from './context'
import { writeAudit } from './audit'

export const SESSION_COOKIE = 'pharmacy_session'
const SESSION_TTL_MS = 12 * 60 * 60 * 1000
const LOCKOUT_THRESHOLD = 5
const LOCKOUT_MS = 5 * 60 * 1000
const SCRYPT_N = 32768
const SCRYPT_R = 8
const SCRYPT_P = 1
const SCRYPT_KEYLEN = 64

export interface SessionRow {
  id: string
  token_hash: string
  user_id: string
  store_id: string
  csrf_token: string
  created_at: string
  expires_at: string
  last_seen_at: string
  locked_at: string | null
  revoked_at: string | null
}

export function validatePassword(password: string): void {
  if (typeof password !== 'string' || password.length < 8) throw badRequest('WEAK_PASSWORD', 'Password must be at least 8 characters')
  if (password.length > 200) throw badRequest('WEAK_PASSWORD', 'Password must be at most 200 characters')
  if (/^(password|12345678|qwerty123|admin123)$/i.test(password)) throw badRequest('WEAK_PASSWORD', 'Choose a less common password')
}

export function hashPassword(password: string): string {
  validatePassword(password)
  const salt = randomBytes(16)
  const hash = scryptSync(password, salt, SCRYPT_KEYLEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: 64 * 1024 * 1024 })
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64')}$${hash.toString('base64')}`
}

export function verifyPassword(password: string, encoded: string): boolean {
  try {
    const parts = encoded.split('$')
    if (parts.length !== 6 || parts[0] !== 'scrypt') return false
    const n = Number(parts[1])
    const r = Number(parts[2])
    const p = Number(parts[3])
    const salt = Buffer.from(parts[4], 'base64')
    const expected = Buffer.from(parts[5], 'base64')
    const actual = scryptSync(password, salt, expected.length, { N: n, r, p, maxmem: 128 * 1024 * 1024 })
    return actual.length === expected.length && timingSafeEqual(actual, expected)
  } catch {
    return false
  }
}

export function rolesForUserStore(db: Db, userId: string, storeId: string): Role[] {
  const rows = db.prepare('SELECT role FROM user_roles WHERE user_id = ? AND store_id = ?').all(userId, storeId) as Array<{ role: string }>
  return rows.map((r) => r.role).filter((r): r is Role => (ROLES as readonly string[]).includes(r))
}

export function actorForSession(db: Db, session: SessionRow): Actor | null {
  const user = db.prepare('SELECT id, username, display_name, active FROM users WHERE id = ?').get(session.user_id) as
    | { id: string; username: string; display_name: string; active: number }
    | undefined
  if (!user || !user.active) return null
  const allowed = db.prepare('SELECT 1 AS ok FROM user_stores WHERE user_id = ? AND store_id = ?').get(user.id, session.store_id)
  if (!allowed) return null
  const roles = rolesForUserStore(db, user.id, session.store_id)
  return {
    userId: user.id,
    username: user.username,
    displayName: user.display_name,
    storeId: session.store_id,
    roles,
    permissions: new Set(listPermissions(roles)),
    sessionId: session.id,
  }
}

export interface AuthResult {
  token: string
  csrfToken: string
  expiresAt: string
  actor: Actor
  sessionId: string
}

function normalizeUsername(username: string): string {
  return username.trim().toLowerCase()
}

export function login(db: Db, input: { username: string; password: string; storeId?: string }, now: Date): AuthResult {
  const username = normalizeUsername(input.username ?? '')
  const password = String(input.password ?? '')
  let failure: AppError | null = null
  let result: AuthResult | null = null

  // The lockout read-modify-write, session insert and login audit commit as one
  // BEGIN IMMEDIATE unit. Failure outcomes are thrown only after the transaction
  // commits, so failed-attempt counters and lockouts are never rolled back.
  withImmediate(db, () => {
    const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username) as
      | {
          id: string
          username: string
          display_name: string
          password_hash: string
          active: number
          failed_attempts: number
          locked_until: string | null
        }
      | undefined
    if (!user || !user.active) {
      failure = unauthorized('Invalid username or password')
      return
    }
    if (user.locked_until && new Date(user.locked_until).getTime() > now.getTime()) {
      const seconds = Math.ceil((new Date(user.locked_until).getTime() - now.getTime()) / 1000)
      failure = new AppError(423, 'ACCOUNT_LOCKED', 'Too many failed sign-in attempts. Try again shortly.', { retryAfterSeconds: seconds })
      return
    }
    if (!verifyPassword(password, user.password_hash)) {
      const attempts = user.failed_attempts + 1
      const lockUntil = attempts >= LOCKOUT_THRESHOLD ? new Date(now.getTime() + LOCKOUT_MS).toISOString() : null
      db.prepare('UPDATE users SET failed_attempts = ?, locked_until = ?, updated_at = ? WHERE id = ?').run(
        lockUntil ? 0 : attempts,
        lockUntil,
        now.toISOString(),
        user.id,
      )
      failure = lockUntil
        ? new AppError(423, 'ACCOUNT_LOCKED', 'Too many failed sign-in attempts. Try again shortly.', { retryAfterSeconds: Math.ceil(LOCKOUT_MS / 1000) })
        : unauthorized('Invalid username or password')
      return
    }
    const stores = db.prepare('SELECT store_id FROM user_stores WHERE user_id = ? ORDER BY created_at, store_id').all(user.id) as Array<{ store_id: string }>
    if (stores.length === 0) {
      failure = forbidden('This account has no store access')
      return
    }
    const storeId = input.storeId ?? stores[0].store_id
    if (!stores.some((s) => s.store_id === storeId)) {
      failure = forbidden('This account cannot access that store')
      return
    }
    db.prepare('UPDATE users SET failed_attempts = 0, locked_until = NULL, updated_at = ? WHERE id = ?').run(now.toISOString(), user.id)
    const token = randomBytes(32).toString('base64url')
    const csrfToken = randomBytes(24).toString('hex')
    const sessionId = newId()
    const expiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString()
    db.prepare(
      `INSERT INTO sessions(id, token_hash, user_id, store_id, csrf_token, created_at, expires_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(sessionId, sha256Hex(token), user.id, storeId, csrfToken, now.toISOString(), expiresAt, now.toISOString())
    const session: SessionRow = {
      id: sessionId,
      token_hash: sha256Hex(token),
      user_id: user.id,
      store_id: storeId,
      csrf_token: csrfToken,
      created_at: now.toISOString(),
      expires_at: expiresAt,
      last_seen_at: now.toISOString(),
      locked_at: null,
      revoked_at: null,
    }
    const actor = actorForSession(db, session)
    if (!actor) {
      failure = forbidden('Account is not available')
      return
    }
    writeAudit(db, {
      storeId,
      actorUserId: user.id,
      action: 'auth.login',
      entityType: 'session',
      entityId: sessionId,
      now,
    })
    result = { token, csrfToken, expiresAt, actor, sessionId }
  })
  if (failure) throw failure
  if (!result) throw new Error('Sign-in did not complete')
  return result
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (!header) return out
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx < 0) continue
    const k = part.slice(0, idx).trim()
    const v = part.slice(idx + 1).trim()
    if (k) out[k] = decodeURIComponent(v)
  }
  return out
}

export function sessionFromRequest(db: Db, req: Request): SessionRow | null {
  const raw = parseCookies(req.headers.cookie)[SESSION_COOKIE]
  if (!raw) return null
  const row = db.prepare('SELECT * FROM sessions WHERE token_hash = ?').get(sha256Hex(raw)) as SessionRow | undefined
  if (!row || row.revoked_at) return null
  if (new Date(row.expires_at).getTime() <= Date.now() && !row.locked_at) {
    // expiry is evaluated against the live clock; tests with fixed clocks use injected context later
  }
  return row
}

export function setSessionCookie(res: Response, token: string, maxAgeSeconds = SESSION_TTL_MS / 1000): void {
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(maxAgeSeconds)}`,
  )
}

export function clearSessionCookie(res: Response): void {
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`)
}

export interface AuthMiddlewareOptions {
  db: Db
  now: () => Date
  dataDir: string
  /**
   * When true (tests with an injected clock), allow the app's clock to decide
   * expiry. Production uses the real clock.
   */
  useInjectedClock?: boolean
}

export function attachRequestContext(options: AuthMiddlewareOptions) {
  const { db } = options
  return (req: Request, _res: Response, next: NextFunction): void => {
    req.requestId = req.header('x-request-id')?.slice(0, 100) ?? newId()
    const session = sessionFromRequest(db, req)
    if (session) {
      const now = options.now()
      const expired = new Date(session.expires_at).getTime() <= now.getTime()
      if (expired || session.revoked_at) {
        req.sessionRow = null
      } else {
        req.sessionRow = session
        const actor = actorForSession(db, session)
        if (actor) {
          if (!session.locked_at) {
            req.ctx = {
              db,
              actor,
              now: options.now,
              requestId: req.requestId,
              dataDir: options.dataDir,
            } satisfies ServiceContext
          }
        }
      }
    }
    next()
  }
}

export function requireAuth(req: Request, _res: Response, next: NextFunction): void {
  if (!req.ctx) {
    const locked = Boolean(req.sessionRow?.locked_at)
    next(
      new AppError(401, locked ? 'SESSION_LOCKED' : 'UNAUTHENTICATED', locked ? 'Session is locked. Enter your password to continue.' : 'Sign in to continue.'),
    )
    return
  }
  next()
}

export function requireCsrf(req: Request, _res: Response, next: NextFunction): void {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next()
  // Any presented session — including a locked one — must carry its CSRF token
  // for a mutation. Unlock/login/setup are pre-session routes handled before
  // this middleware; a locked session cannot logout/lock or mutate without it.
  if (!req.sessionRow) return next()
  const supplied = req.header('x-csrf-token')
  if (!supplied || supplied !== req.sessionRow.csrf_token) {
    next(forbidden('Invalid or missing CSRF token'))
    return
  }
  next()
}

export function logout(db: Db, sessionId: string, now: Date): void {
  db.prepare('UPDATE sessions SET revoked_at = ? WHERE id = ?').run(now.toISOString(), sessionId)
}

export function lockSession(db: Db, sessionId: string, now: Date): void {
  db.prepare('UPDATE sessions SET locked_at = ? WHERE id = ?').run(now.toISOString(), sessionId)
}

export function unlockSession(db: Db, rawToken: string, password: string, now: Date): SessionRow {
  const row = db.prepare('SELECT * FROM sessions WHERE token_hash = ?').get(sha256Hex(rawToken)) as SessionRow | undefined
  if (!row || row.revoked_at || new Date(row.expires_at).getTime() <= now.getTime()) throw unauthorized('Sign in to continue')
  const user = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(row.user_id) as { password_hash: string } | undefined
  if (!user || !verifyPassword(password, user.password_hash)) throw unauthorized('Incorrect password')
  db.prepare('UPDATE sessions SET locked_at = NULL, last_seen_at = ? WHERE id = ?').run(now.toISOString(), row.id)
  return { ...row, locked_at: null, last_seen_at: now.toISOString() }
}

export function csrfForRequest(req: Request): string {
  return req.sessionRow?.csrf_token ?? ''
}

export function listRolePermissions(): Record<Role, Permission[]> {
  return Object.fromEntries(ROLES.map((r) => [r, [...permissionsForRole(r)]])) as Record<Role, Permission[]>
}

export function changePassword(
  db: Db,
  actor: Actor,
  input: { currentPassword: string; newPassword: string },
  now: Date,
): void {
  if (!actor.roles.length) throw forbidden('No active role')
  const user = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(actor.userId) as { password_hash: string } | undefined
  if (!user || !verifyPassword(input.currentPassword, user.password_hash)) throw badRequest('INVALID_PASSWORD', 'Current password is incorrect')
  validatePassword(input.newPassword)
  if (input.currentPassword === input.newPassword) throw badRequest('WEAK_PASSWORD', 'New password must differ from the current password')
  const newHash = hashPassword(input.newPassword)
  db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0, updated_at = ? WHERE id = ?').run(newHash, now.toISOString(), actor.userId)
  // Revoke every other session for this user; keep the current one active.
  db.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND id <> ? AND revoked_at IS NULL').run(now.toISOString(), actor.userId, actor.sessionId)
  writeAudit(db, {
    storeId: actor.storeId,
    actorUserId: actor.userId,
    action: 'auth.password.changed',
    entityType: 'user',
    entityId: actor.userId,
    now,
  })
}

export function assertKnownRole(role: string): asserts role is Role {
  if (!(ROLES as readonly string[]).includes(role)) throw badRequest('INVALID_ROLE', `Unknown role: ${role}`)
  if (role === 'owner') {
    // owner is valid
  }
}

export function conflictIfLastOwner(remainingOwners: number): void {
  if (remainingOwners <= 0) throw conflict('LAST_OWNER', 'At least one active owner must remain')
}
