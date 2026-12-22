/**
 * SYS-15 — owner-only signed offline update routes.
 *
 *   GET  /api/updates/status     lifecycle, last success/failure/rejection, backup readiness, trust anchors
 *   POST /api/updates/preflight  verify signature/compatibility + dry-run on a snapshot copy; issues a token + summary
 *   POST /api/updates/apply      re-verify, take a pre-update backup, apply in one transaction, record audit
 *
 * Every route requires `updates.apply` (owner only), checked before request
 * body validation so non-owners always get 403. The package is read from a
 * local/USB path supplied by the operator; nothing is downloaded.
 */
import { Router, type NextFunction, type Request, type Response } from 'express'
import { z } from 'zod'
import { requireAuth } from '../auth'
import { assertPermission } from '../context'
import { ctxOf, parse, route } from './helpers'
import { applyUpdate, getUpdateStatus, preflightUpdate } from '../services/updates'
import type { UpdateTrustAnchor } from '../services/update-trust'
import type { Db } from '../db'

const PreflightInput = z.object({
  packagePath: z.string().min(1).max(1000),
})

const ApplyInput = z.object({
  packagePath: z.string().min(1).max(1000),
  preflightToken: z.string().min(16).max(200),
  confirmation: z.string().min(1).max(40),
})

export interface UpdateRouterOptions {
  db: Db
  dataDir: string
  now: () => Date
  trustAnchors?: readonly UpdateTrustAnchor[]
  freeBytes?: (dir: string) => number | null
}

export function updateRouter(options: UpdateRouterOptions): Router {
  const router = Router()
  const requireUpdateOwner = (req: Request, _res: Response, next: NextFunction): void => {
    try {
      assertPermission({ actor: ctxOf(req).actor }, 'updates.apply')
      next()
    } catch (error) {
      next(error)
    }
  }
  const ownerRoute = [requireAuth, requireUpdateOwner]

  router.get(
    '/updates/status',
    ...ownerRoute,
    route((req) => getUpdateStatus(ctxOf(req), { trustAnchors: options.trustAnchors, freeBytes: options.freeBytes })),
  )

  router.post(
    '/updates/preflight',
    ...ownerRoute,
    route((req) => preflightUpdate(ctxOf(req), parse(PreflightInput, req.body), { trustAnchors: options.trustAnchors, freeBytes: options.freeBytes })),
  )

  router.post(
    '/updates/apply',
    ...ownerRoute,
    route((req) => applyUpdate(ctxOf(req), parse(ApplyInput, req.body), { trustAnchors: options.trustAnchors, freeBytes: options.freeBytes })),
  )

  return router
}
