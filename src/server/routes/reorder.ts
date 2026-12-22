import { Router } from 'express'
import { z } from 'zod'
import { ctxOf, param, parse, queryString, route, writeRoute } from './helpers'
import { requireAuth } from '../auth'
import {
  cancelPurchaseOrder,
  createPurchaseOrder,
  createShortage,
  exportPurchaseOrder,
  getPurchaseOrder,
  getShortage,
  listPurchaseOrders,
  listReorderProposals,
  listShortages,
  placePurchaseOrder,
  updatePurchaseOrder,
  updateShortage,
  type PurchaseOrderExportFormat,
} from '../services/reorder'

const ShortageCreate = z.object({
  productId: z.string().min(1),
  qtyBase: z.number().int().positive(),
  reason: z.string().max(300).optional().nullable(),
  source: z.enum(['lookup', 'manual', 'low_stock']).optional(),
  customerRequestId: z.string().min(1).optional().nullable(),
  notes: z.string().max(1000).optional().nullable(),
})

const ShortageUpdate = z.object({
  qtyBase: z.number().int().positive().optional(),
  status: z.enum(['open', 'ordered', 'fulfilled', 'cancelled']).optional(),
  reason: z.string().max(300).optional().nullable(),
  notes: z.string().max(1000).optional().nullable(),
})

const PurchaseOrderLine = z.object({
  productId: z.string().min(1),
  qtyBase: z.number().int().positive(),
  unitCode: z.string().min(1).max(40).optional(),
  unitCostPaise: z.number().int().nonnegative().optional(),
  sourceShortageIds: z.array(z.string().min(1)).max(100).optional(),
  notes: z.string().max(500).optional().nullable(),
})

const PurchaseOrderCreate = z.object({
  supplierId: z.string().min(1),
  expectedDate: z.string().max(10).optional().nullable(),
  notes: z.string().max(1000).optional().nullable(),
  lines: z.array(PurchaseOrderLine).min(1).max(200),
})

const PurchaseOrderUpdate = z.object({
  supplierId: z.string().min(1).optional(),
  expectedDate: z.string().max(10).optional().nullable(),
  notes: z.string().max(1000).optional().nullable(),
  lines: z.array(PurchaseOrderLine).min(1).max(200).optional(),
})

const CancelInput = z.object({ reason: z.string().min(1).max(500) })

function num(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const n = Number(value)
  return Number.isFinite(n) ? n : undefined
}

export function reorderRouter(): Router {
  const router = Router()

  // ---- Shortage book (ORD-01) ----
  router.get(
    '/shortages',
    requireAuth,
    route((req) => {
      const q = req.query as Record<string, unknown>
      return listShortages(ctxOf(req), {
        status: queryString(q.status),
        productId: queryString(q.productId),
        customerRequestId: queryString(q.customerRequestId),
        limit: num(q.limit),
        offset: num(q.offset),
      })
    }),
  )

  router.post(
    '/shortages',
    requireAuth,
    writeRoute((req) => {
      const input = parse(ShortageCreate, req.body)
      return createShortage(ctxOf(req), input)
    }),
  )

  router.get(
    '/shortages/:id',
    requireAuth,
    route((req) => getShortage(ctxOf(req), param(req, 'id'))),
  )

  router.patch(
    '/shortages/:id',
    requireAuth,
    writeRoute((req) => {
      const input = parse(ShortageUpdate, req.body)
      return updateShortage(ctxOf(req), param(req, 'id'), input)
    }),
  )

  // ---- Reorder proposals (ORD-02) ----
  router.get(
    '/reorder/proposals',
    requireAuth,
    route((req) => {
      const q = req.query as Record<string, unknown>
      return listReorderProposals(ctxOf(req), {
        productId: queryString(q.productId),
        action: queryString(q.action),
        search: queryString(q.search),
        includeArchived: q.includeArchived === 'true' || q.includeArchived === '1',
        limit: num(q.limit),
        offset: num(q.offset),
      })
    }),
  )

  // ---- Purchase orders (ORD-03 / ORD-04) ----
  router.get(
    '/purchase-orders',
    requireAuth,
    route((req) => {
      const q = req.query as Record<string, unknown>
      return listPurchaseOrders(ctxOf(req), {
        status: queryString(q.status),
        supplierId: queryString(q.supplierId),
        q: queryString(q.q),
        limit: num(q.limit),
        offset: num(q.offset),
      })
    }),
  )

  router.post(
    '/purchase-orders',
    requireAuth,
    writeRoute((req) => {
      const input = parse(PurchaseOrderCreate, req.body)
      return createPurchaseOrder(ctxOf(req), input)
    }),
  )

  router.get(
    '/purchase-orders/:id',
    requireAuth,
    route((req) => getPurchaseOrder(ctxOf(req), param(req, 'id'))),
  )

  router.patch(
    '/purchase-orders/:id',
    requireAuth,
    writeRoute((req) => {
      const input = parse(PurchaseOrderUpdate, req.body)
      return updatePurchaseOrder(ctxOf(req), param(req, 'id'), input)
    }),
  )

  router.post(
    '/purchase-orders/:id/place',
    requireAuth,
    writeRoute((req) => placePurchaseOrder(ctxOf(req), param(req, 'id'))),
  )

  router.post(
    '/purchase-orders/:id/cancel',
    requireAuth,
    writeRoute((req) => {
      const input = parse(CancelInput, req.body)
      return cancelPurchaseOrder(ctxOf(req), param(req, 'id'), input)
    }),
  )

  router.get(
    '/purchase-orders/:id/export',
    requireAuth,
    route((req, res) => {
      const format = (queryString((req.query as Record<string, unknown>).format) ?? 'json') as PurchaseOrderExportFormat
      const result = exportPurchaseOrder(ctxOf(req), param(req, 'id'), format)
      if (result.format === 'json') return result.body
      res.setHeader('Content-Type', result.contentType)
      res.setHeader('Content-Disposition', `attachment; filename="${result.filename}"`)
      res.send(result.body as string)
      return undefined
    }),
  )

  return router
}
