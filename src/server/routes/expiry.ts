import { Router } from 'express'
import { z } from 'zod'
import { ctxOf, param, parse, queryString, route, writeRoute } from './helpers'
import { requireAuth } from '../auth'
import {
  cancelSupplierReturn,
  computeExpiryQueue,
  createSupplierReturn,
  dispatchSupplierReturn,
  exportExpiryQueueCsv,
  getSupplierReturn,
  getSupplierReturnSlip,
  listSupplierReturns,
  updateSupplierReturn,
  type ExpiryQueueFilters,
  type SupplierReturnSlipFormat,
} from '../services/expiry'

const SupplierReturnCreate = z.object({
  lotId: z.string().min(1),
  purchaseId: z.string().min(1).optional().nullable(),
  qtyBase: z.number().int().positive(),
  expectedValuePaise: z.number().int().nonnegative().optional(),
  reason: z.enum(['expiry', 'damage', 'recall', 'other']),
  notes: z.string().max(1000).optional().nullable(),
  overrideDeadline: z.boolean().optional(),
})

const SupplierReturnUpdate = z.object({
  qtyBase: z.number().int().positive().optional(),
  expectedValuePaise: z.number().int().nonnegative().optional(),
  reason: z.enum(['expiry', 'damage', 'recall', 'other']).optional(),
  notes: z.string().max(1000).optional().nullable(),
})

const SupplierReturnCancel = z.object({ reason: z.string().max(500).optional().nullable() })

function num(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const n = Number(value)
  return Number.isFinite(n) ? n : undefined
}

export function expiryRouter(): Router {
  const router = Router()

  // ---- Expiry action queue (EXP-01) ----
  router.get(
    '/expiry/queue',
    requireAuth,
    route((req, res) => {
      const q = req.query as Record<string, unknown>
      const filters: ExpiryQueueFilters = {
        days: (queryString(q.days) ?? '90') as ExpiryQueueFilters['days'],
        supplierId: queryString(q.supplierId),
        rack: queryString(q.rack),
        productId: queryString(q.productId),
        includeZero: q.includeZero === 'true' || q.includeZero === '1',
      }
      const queue = computeExpiryQueue(ctxOf(req), filters)
      if (queryString(q.format) === 'csv') {
        res.setHeader('Content-Type', 'text/csv; charset=utf-8')
        res.setHeader('Content-Disposition', 'attachment; filename="expiry-queue.csv"')
        res.send(exportExpiryQueueCsv(queue))
        return undefined
      }
      return queue
    }),
  )

  // ---- Supplier returns (EXP-02) ----
  router.get(
    '/supplier-returns',
    requireAuth,
    route((req) => {
      const q = req.query as Record<string, unknown>
      return listSupplierReturns(ctxOf(req), {
        status: queryString(q.status),
        supplierId: queryString(q.supplierId),
        lotId: queryString(q.lotId),
        q: queryString(q.q),
        limit: num(q.limit),
        offset: num(q.offset),
      })
    }),
  )

  router.post(
    '/supplier-returns',
    requireAuth,
    writeRoute((req) => {
      const input = parse(SupplierReturnCreate, req.body)
      return createSupplierReturn(ctxOf(req), input)
    }),
  )

  router.get(
    '/supplier-returns/:id',
    requireAuth,
    route((req) => getSupplierReturn(ctxOf(req), param(req, 'id'))),
  )

  router.patch(
    '/supplier-returns/:id',
    requireAuth,
    writeRoute((req) => {
      const input = parse(SupplierReturnUpdate, req.body)
      return updateSupplierReturn(ctxOf(req), param(req, 'id'), input)
    }),
  )

  router.post(
    '/supplier-returns/:id/dispatch',
    requireAuth,
    writeRoute((req) => dispatchSupplierReturn(ctxOf(req), param(req, 'id'))),
  )

  router.post(
    '/supplier-returns/:id/cancel',
    requireAuth,
    writeRoute((req) => {
      const input = parse(SupplierReturnCancel, req.body ?? {})
      return cancelSupplierReturn(ctxOf(req), param(req, 'id'), input)
    }),
  )

  router.get(
    '/supplier-returns/:id/slip',
    requireAuth,
    route((req, res) => {
      const format = (queryString((req.query as Record<string, unknown>).format) ?? 'html') as SupplierReturnSlipFormat
      const slip = getSupplierReturnSlip(ctxOf(req), param(req, 'id'), format)
      if (slip.format === 'json') return slip.body
      res.setHeader('Content-Type', slip.contentType)
      res.setHeader('Content-Disposition', `inline; filename="${slip.filename}"`)
      res.send(slip.body as string)
      return undefined
    }),
  )

  return router
}
