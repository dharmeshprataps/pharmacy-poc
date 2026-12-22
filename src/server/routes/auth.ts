import { Router } from 'express'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import type { Db } from '../db'
import { withImmediate } from '../db'
import type { AuthMiddlewareOptions } from '../auth'
import {
  actorForSession,
  changePassword,
  clearSessionCookie,
  csrfForRequest,
  lockSession,
  login,
  logout,
  parseCookies,
  SESSION_COOKIE,
  setSessionCookie,
  unlockSession,
} from '../auth'
import { attachRequestContext, requireAuth, requireCsrf } from '../auth'
import { createFirstRun, getStoreRow, setupStatus } from '../services/platform'
import { writeAudit } from '../audit'
import { AppError, badRequest, conflict, forbidden, unauthorized } from '../../shared/errors'
import { listPermissions } from '../../shared/permissions'
import { ctxOf, parse, route, writeRoute } from './helpers'

export interface AuthRouteOptions {
  db: Db
  dataDir: string
  now: () => Date
  useInjectedClock?: boolean
}

function publicUser(actor: NonNullable<import('../context').ServiceContext['actor']>) {
  return {
    id: actor.userId,
    username: actor.username,
    displayName: actor.displayName,
    storeId: actor.storeId,
    roles: actor.roles,
    permissions: listPermissions(actor.roles),
  }
}

function storeFor(db: Db, storeId: string) {
  const s = getStoreRow(db, storeId)
  return {
    id: s.id,
    code: s.code,
    name: s.name,
    state: s.state,
    stateCode: s.state_code,
    gstMode: s.gst_mode,
    businessDate: s.business_date,
    fiscalYearStart: s.fiscal_year_start,
    fiscalYearEnd: s.fiscal_year_end,
    receiptPrinter: s.receipt_printer,
    receiptWidth: s.receipt_width,
    setupComplete: Boolean(s.setup_complete),
  }
}

const LoginInput = z.object({
  username: z.string().min(1).max(64),
  password: z.string().min(1).max(200),
  storeId: z.string().uuid().optional(),
})

const SetupInputSchema = z.object({
  store: z.object({
    name: z.string().min(2).max(120),
    legalName: z.string().max(160).optional().nullable(),
    address: z.string().max(500).optional().nullable(),
    city: z.string().max(100).optional().nullable(),
    state: z.string().max(100).optional().nullable(),
    stateCode: z.string().regex(/^\d{2}$/),
    pincode: z.string().max(10).optional().nullable(),
    phone: z.string().max(30).optional().nullable(),
    email: z.string().max(160).optional().nullable(),
    gstin: z.string().max(20).optional().nullable(),
    gstMode: z.enum(['regular', 'composition', 'unregistered']).default('regular'),
    drugLicenceNo: z.string().min(3).max(80),
    drugLicenceExpiry: z.string().min(10).max(10),
    fiscalYearStart: z.string().length(10),
    fiscalYearEnd: z.string().length(10),
    businessDate: z.string().length(10),
    receiptPrinter: z.string().max(120).optional().nullable(),
    receiptWidth: z.enum(['58mm', '80mm', 'a4']).optional(),
  }),
  owner: z.object({
    username: z.string().min(3).max(32),
    displayName: z.string().min(1).max(100),
    password: z.string().min(8).max(200),
  }),
  invoicePrefix: z.string().max(21).optional(),
  invoiceSeriesCode: z.string().max(20).optional(),
})

export function authRouter(options: AuthRouteOptions): Router {
  const { db } = options
  const router = Router()
  router.use(attachRequestContext({ ...options } satisfies AuthMiddlewareOptions & { dataDir: string }))

  router.get('/health', route(() => ({ ok: true, service: 'pharmacy-poc', time: options.now().toISOString() })))

  router.get(
    '/setup/status',
    route(() => {
      const status = setupStatus(db)
      return { ...status, storeName: status.hasStore ? (db.prepare('SELECT name FROM stores LIMIT 1').get() as { name: string })?.name : null }
    }),
  )

  router.post(
    '/setup',
    route((req, res) => {
      // Do not create a workspace on top of a staged restore: the staged backup
      // would replace it on the next start. Restart applies the restore first.
      if (existsSync(join(resolve(options.dataDir), 'restore-pending.json'))) {
        throw conflict('RESTORE_PENDING', 'A verified restore is staged and will be applied when the app restarts. Restart the app to apply it before creating a workspace.', {
          hint: 'Close this window and start the app again to apply the staged restore. A fresh installation has no owner session: to abandon the staged restore, stop the app and delete restore-pending.json and restore-staging/ from the data directory before restarting.',
        })
      }
      const input = parse(SetupInputSchema, req.body)
      const result = withImmediate(db, () => createFirstRun(db, input, options.now()))
      const auth = login(db, { username: input.owner.username, password: input.owner.password }, options.now())
      setSessionCookie(res, auth.token)
      return {
        store: storeFor(db, auth.actor.storeId),
        user: publicUser(auth.actor),
        csrfToken: auth.csrfToken,
        expiresAt: auth.expiresAt,
        owner: result.owner,
      }
    }),
  )

  router.get(
    '/auth/session',
    route((req) => {
      const status = setupStatus(db)
      if (req.ctx) {
        return {
          authenticated: true,
          user: publicUser(req.ctx.actor),
          csrfToken: csrfForRequest(req),
          store: storeFor(db, req.ctx.actor.storeId),
          expiresAt: req.sessionRow?.expires_at,
        }
      }
      return {
        authenticated: false,
        needsSetup: status.needsSetup,
        locked: Boolean(req.sessionRow?.locked_at),
        // A locked same-origin session still needs its CSRF token to perform
        // the two allowed session actions: unlock (password required) and
        // logout/switch-user. The token is not an authentication secret; the
        // HttpOnly cookie remains the credential and no private data is returned.
        ...(req.sessionRow?.locked_at ? { lockedUsername: null, csrfToken: req.sessionRow.csrf_token } : {}),
      }
    }),
  )

  router.post(
    '/auth/login',
    route((req, res) => {
      const input = parse(LoginInput, req.body)
      const auth = login(db, input, options.now())
      setSessionCookie(res, auth.token)
      return {
        user: publicUser(auth.actor),
        csrfToken: auth.csrfToken,
        store: storeFor(db, auth.actor.storeId),
        expiresAt: auth.expiresAt,
      }
    }),
  )

  router.post(
    '/auth/logout',
    requireCsrf,
    route((req, res) => {
      if (req.sessionRow) withImmediate(db, () => logout(db, req.sessionRow!.id, options.now()))
      clearSessionCookie(res)
      return { ok: true }
    }),
  )

  router.post(
    '/auth/lock',
    requireAuth,
    requireCsrf,
    route((req) => {
      const ctx = ctxOf(req)
      withImmediate(db, () => {
        lockSession(db, ctx.actor.sessionId, options.now())
        writeAudit(db, { storeId: ctx.actor.storeId, actorUserId: ctx.actor.userId, action: 'auth.locked', entityType: 'session', entityId: ctx.actor.sessionId, now: options.now() })
      })
      return { ok: true, locked: true }
    }),
  )

  router.post(
    '/auth/unlock',
    route((req, res) => {
      const raw = parseCookies(req.headers.cookie)[SESSION_COOKIE]
      if (!raw) throw unauthorized()
      const body = parse(z.object({ password: z.string().min(1).max(200) }), req.body)
      const unlocked = withImmediate(db, () => {
        const session = unlockSession(db, raw, body.password, options.now())
        const actor = actorForSession(db, session)
        if (!actor) throw unauthorized()
        writeAudit(db, {
          storeId: actor.storeId,
          actorUserId: actor.userId,
          action: 'auth.unlocked',
          entityType: 'session',
          entityId: actor.sessionId,
          now: options.now(),
        })
        return { session, actor }
      })
      return {
        authenticated: true,
        user: publicUser(unlocked.actor),
        csrfToken: unlocked.session.csrf_token,
        store: storeFor(db, unlocked.actor.storeId),
      }
    }),
  )

  router.post(
    '/auth/change-password',
    requireAuth,
    requireCsrf,
    writeRoute((req) => {
      const ctx = ctxOf(req)
      const body = parse(z.object({ currentPassword: z.string().min(1).max(200), newPassword: z.string().min(8).max(200) }), req.body)
      changePassword(ctx.db, ctx.actor, body, ctx.now())
      return { ok: true }
    }),
  )

  return router
}

export { requireCsrf, requireAuth, AppError, badRequest, forbidden, ctxOf }
