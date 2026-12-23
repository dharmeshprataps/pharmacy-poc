/**
 * SYS-12 (#82) keyboard-wedge scanner routes: resolve one scanned code with
 * explicit unknown-code recovery, and list recent scanner resolutions from the
 * audit trail. Reads/audits only — no sale, reservation or stock writer.
 */
import { Router } from 'express'
import { requireAuth } from '../auth'
import { ctxOf, queryString, route, writeRoute } from './helpers'
import { listScanHistory, resolveScanCode } from '../services/scan'

function bodyObject(req: import('express').Request): Record<string, unknown> {
  const raw = req.body as unknown
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
}

export function scanRouter(): Router {
  const router = Router()

  router.post(
    '/scan/resolve',
    requireAuth,
    writeRoute((req) => resolveScanCode(ctxOf(req), { code: bodyObject(req).code })),
  )

  router.get(
    '/scan/history',
    requireAuth,
    route((req) => {
      const q = req.query as Record<string, unknown>
      return listScanHistory(ctxOf(req), { limit: queryString(q.limit) })
    }),
  )

  return router
}
