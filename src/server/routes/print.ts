/**
 * SYS-12 (#82) print profiles, preview, jobs, attempt status and history routes.
 * RBAC is enforced inside the print service (print.use / print.manage and the
 * per-document-type gate); no business posting happens on any of these routes.
 */
import { Router } from 'express'
import type { Request } from 'express'
import { requireAuth } from '../auth'
import { ctxOf, queryString, route, writeRoute } from './helpers'
import {
  createPrintJob,
  createPrintTemplate,
  deletePrintTemplate,
  listPrintAttempts,
  listPrintDocuments,
  listPrintTemplates,
  previewPrintDocument,
  previewSampleTemplate,
  updatePrintAttemptStatus,
  updatePrintTemplate,
} from '../services/print'

function bodyObject(req: Request): Record<string, unknown> {
  const raw = req.body as unknown
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
}

function withIdempotencyKey(req: Request): Record<string, unknown> {
  const body = bodyObject(req)
  return { ...body, idempotencyKey: body.idempotencyKey ?? req.header('idempotency-key') }
}

export function printRouter(): Router {
  const router = Router()

  // ---- Templates (printer / paper / layout profiles) ----
  router.get('/print/templates', requireAuth, route((req) => listPrintTemplates(ctxOf(req))))

  router.post('/print/templates', requireAuth, writeRoute((req) => createPrintTemplate(ctxOf(req), bodyObject(req))))

  router.patch(
    '/print/templates/:id',
    requireAuth,
    writeRoute((req) => updatePrintTemplate(ctxOf(req), String(req.params.id), bodyObject(req))),
  )

  router.delete(
    '/print/templates/:id',
    requireAuth,
    writeRoute((req) => deletePrintTemplate(ctxOf(req), String(req.params.id))),
  )

  // Draft template preview with synthetic sample data (no print attempt recorded).
  router.post('/print/sample-preview', requireAuth, route((req) => previewSampleTemplate(ctxOf(req), bodyObject(req))))

  // ---- Document choices + preview ----
  router.get('/print/documents', requireAuth, (req, res, next) => {
    try {
      const q = req.query as Record<string, unknown>
      res.json(
        listPrintDocuments(ctxOf(req), {
          documentType: queryString(q.documentType),
          q: queryString(q.q) ?? null,
          limit: queryString(q.limit),
        }),
      )
    } catch (error) {
      next(error)
    }
  })

  router.post(
    '/print/preview',
    requireAuth,
    route((req) => previewPrintDocument(ctxOf(req), bodyObject(req))),
  )

  // ---- Print jobs (attempts) ----
  router.post(
    '/print/jobs',
    requireAuth,
    writeRoute((req) => createPrintJob(ctxOf(req), withIdempotencyKey(req))),
  )

  router.get('/print/attempts', requireAuth, (req, res, next) => {
    try {
      const q = req.query as Record<string, unknown>
      res.json(
        listPrintAttempts(ctxOf(req), {
          documentType: queryString(q.documentType) ?? null,
          documentId: queryString(q.documentId) ?? null,
          status: queryString(q.status) ?? null,
          limit: queryString(q.limit),
        }),
      )
    } catch (error) {
      next(error)
    }
  })

  router.post(
    '/print/attempts/:id/status',
    requireAuth,
    writeRoute((req) => updatePrintAttemptStatus(ctxOf(req), String(req.params.id), bodyObject(req))),
  )

  return router
}
