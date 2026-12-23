/**
 * Thin Express router for STK-02 (#138) B2B sale orders, delivery challans and partial invoicing.
 * Permissions/store scope are enforced in the service; bodies are validated with Zod here.
 */
import { Router, type Request } from 'express'
import { requireAuth } from '../auth'
import { ctxOf, param, parse, queryString, route, writeRoute } from './helpers'
import {
  cancelDeliveryChallan,
  cancelSaleOrder,
  confirmSaleOrder,
  createSaleOrder,
  deliveryChallanCancelSchema,
  deliveryChallanCreateSchema,
  getDeliveryChallan,
  getSaleOrder,
  holdSaleOrder,
  invoiceSaleOrder,
  issueDeliveryChallan,
  listDeliveryChallans,
  listSaleOrders,
  previewSaleOrderInvoice,
  releaseSaleOrderReservations,
  repriceSaleOrder,
  reserveSaleOrder,
  resumeSaleOrder,
  saleOrderCancelSchema,
  saleOrderCreateSchema,
  saleOrderInvoicePreviewSchema,
  saleOrderInvoiceSchema,
  saleOrderReserveSchema,
  saleOrderUpdateSchema,
  updateSaleOrder,
} from '../services/sale-orders'

function bodyObject(req: Request): Record<string, unknown> {
  const raw = req.body as unknown
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
}

/** Accept the idempotency key in the body or the `Idempotency-Key` header (order create / challan issue). */
function withIdempotencyKey(req: Request): Record<string, unknown> {
  const body = bodyObject(req)
  return { ...body, idempotencyKey: body.idempotencyKey ?? req.header('idempotency-key') }
}

function optionalNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const n = Number(value)
  return Number.isFinite(n) ? n : undefined
}

export function saleOrdersRouter(): Router {
  const router = Router()

  // ── Sale orders queue + create/detail ──────────────────────────────────
  router.get(
    '/sale-orders',
    requireAuth,
    route((req) => {
      const q = req.query as Record<string, unknown>
      return listSaleOrders(ctxOf(req), {
        q: queryString(q.q),
        status: queryString(q.status),
        customerId: queryString(q.customerId),
        from: queryString(q.from),
        to: queryString(q.to),
        limit: optionalNumber(q.limit),
        offset: optionalNumber(q.offset),
      })
    }),
  )

  router.post(
    '/sale-orders',
    requireAuth,
    writeRoute((req) => {
      const input = parse(saleOrderCreateSchema, withIdempotencyKey(req))
      return createSaleOrder(ctxOf(req), input)
    }),
  )

  router.get('/sale-orders/:id', requireAuth, route((req) => getSaleOrder(ctxOf(req), param(req, 'id'))))

  router.patch(
    '/sale-orders/:id',
    requireAuth,
    writeRoute((req) => {
      const input = parse(saleOrderUpdateSchema, bodyObject(req))
      return updateSaleOrder(ctxOf(req), param(req, 'id'), input)
    }),
  )

  // ── Lifecycle actions ───────────────────────────────────────────────────
  router.post('/sale-orders/:id/hold', requireAuth, writeRoute((req) => holdSaleOrder(ctxOf(req), param(req, 'id'))))
  router.post('/sale-orders/:id/resume', requireAuth, writeRoute((req) => resumeSaleOrder(ctxOf(req), param(req, 'id'))))
  router.post('/sale-orders/:id/confirm', requireAuth, writeRoute((req) => confirmSaleOrder(ctxOf(req), param(req, 'id'))))
  router.post('/sale-orders/:id/reprice', requireAuth, writeRoute((req) => repriceSaleOrder(ctxOf(req), param(req, 'id'))))

  router.post(
    '/sale-orders/:id/cancel',
    requireAuth,
    writeRoute((req) => {
      const input = parse(saleOrderCancelSchema, bodyObject(req))
      return cancelSaleOrder(ctxOf(req), param(req, 'id'), input)
    }),
  )

  // ── Shared reservation lifecycle (source_type='sale_order') ─────────────
  router.post(
    '/sale-orders/:id/reserve',
    requireAuth,
    writeRoute((req) => {
      const input = parse(saleOrderReserveSchema, bodyObject(req))
      return reserveSaleOrder(ctxOf(req), param(req, 'id'), input)
    }),
  )
  router.post('/sale-orders/:id/release', requireAuth, writeRoute((req) => releaseSaleOrderReservations(ctxOf(req), param(req, 'id'))))

  // ── Delivery challans ───────────────────────────────────────────────────
  router.post(
    '/sale-orders/:id/challans',
    requireAuth,
    writeRoute((req) => {
      const input = parse(deliveryChallanCreateSchema, withIdempotencyKey(req))
      return issueDeliveryChallan(ctxOf(req), param(req, 'id'), input)
    }),
  )

  router.get(
    '/delivery-challans',
    requireAuth,
    route((req) => {
      const q = req.query as Record<string, unknown>
      return listDeliveryChallans(ctxOf(req), {
        q: queryString(q.q),
        status: queryString(q.status),
        orderId: queryString(q.orderId),
        from: queryString(q.from),
        to: queryString(q.to),
        limit: optionalNumber(q.limit),
        offset: optionalNumber(q.offset),
      })
    }),
  )

  router.get('/delivery-challans/:id', requireAuth, route((req) => getDeliveryChallan(ctxOf(req), param(req, 'id'))))

  router.post(
    '/delivery-challans/:id/cancel',
    requireAuth,
    writeRoute((req) => {
      const input = parse(deliveryChallanCancelSchema, bodyObject(req))
      return cancelDeliveryChallan(ctxOf(req), param(req, 'id'), input)
    }),
  )

  // ── Partial/full invoicing from order / challan ─────────────────────────
  router.post(
    '/sale-orders/:id/invoice-preview',
    requireAuth,
    route((req) => {
      const input = parse(saleOrderInvoicePreviewSchema, bodyObject(req))
      return previewSaleOrderInvoice(ctxOf(req), param(req, 'id'), input)
    }),
  )

  router.post(
    '/sale-orders/:id/invoice',
    requireAuth,
    writeRoute((req) => {
      const input = parse(saleOrderInvoiceSchema, withIdempotencyKey(req))
      return invoiceSaleOrder(ctxOf(req), param(req, 'id'), input)
    }),
  )

  return router
}
