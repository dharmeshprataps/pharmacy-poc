/**
 * INV-07 local SKU/lot label routes: templates, preview, print/reprint, history
 * and scan resolution. Reads/preview/resolve require `inventory.read`; creating
 * a print/reprint batch requires `inventory.label.print` (owner, pharmacist,
 * stock clerk). Nothing here touches stock or the manufacturer barcode.
 */
import { Router } from 'express'
import { z } from 'zod'
import { requireAuth } from '../auth'
import { ctxOf, parse, queryString, route, writeRoute } from './helpers'
import { listLabelHistory, listLabelTemplates, previewLabels, printLabels, resolveLabel } from '../services/labels'

const LabelItem = z.object({
  kind: z.string(),
  productId: z.string().nullable().optional(),
  lotId: z.string().nullable().optional(),
  copies: z.number(),
})

const LabelSelection = z.object({
  templateId: z.string().optional(),
  sheet: z.string().optional(),
  items: z.array(LabelItem).optional(),
})

const LabelPrint = LabelSelection.extend({
  reprint: z.boolean().optional(),
  reason: z.string().max(500).nullable().optional(),
  reprintOf: z.string().max(120).nullable().optional(),
})

const LabelResolve = z.object({
  code: z.string().max(500).nullable().optional(),
})

export function labelsRouter(): Router {
  const router = Router()

  router.get(
    '/labels/templates',
    requireAuth,
    route((req) => listLabelTemplates(ctxOf(req))),
  )

  router.post(
    '/labels/preview',
    requireAuth,
    route((req) => previewLabels(ctxOf(req), parse(LabelSelection, req.body ?? {}))),
  )

  router.post(
    '/labels/print',
    requireAuth,
    writeRoute((req) => printLabels(ctxOf(req), parse(LabelPrint, req.body ?? {}))),
  )

  router.get(
    '/labels/history',
    requireAuth,
    route((req) => {
      const raw = queryString((req.query as Record<string, unknown>).limit)
      const limit = raw ? Number(raw) : undefined
      return listLabelHistory(ctxOf(req), { limit: Number.isFinite(limit) ? limit : undefined })
    }),
  )

  router.post(
    '/labels/resolve',
    requireAuth,
    writeRoute((req) => resolveLabel(ctxOf(req), parse(LabelResolve, req.body ?? {}))),
  )

  return router
}
