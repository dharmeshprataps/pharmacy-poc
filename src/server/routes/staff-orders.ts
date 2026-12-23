/**
 * Thin Express router for CRM-04 staff-entered phone / messaging orders.
 * Permissions and store scope are enforced in the service; request bodies are
 * validated with Zod here. Completion and deposit endpoints accept the
 * idempotency key in the body or the `Idempotency-Key` header.
 */
import { Router, type Request } from 'express'
import { requireAuth } from '../auth'
import { ctxOf, param, parse, queryString, route, writeRoute } from './helpers'
import {
  cancelStaffOrder,
  completeStaffOrder,
  createStaffOrder,
  dispatchStaffOrder,
  getStaffOrder,
  listStaffOrders,
  recordStaffOrderDeposit,
  setStaffOrderReadiness,
  staffOrderCancelSchema,
  staffOrderCompleteSchema,
  staffOrderCreateSchema,
  staffOrderDepositSchema,
  staffOrderDispatchSchema,
  staffOrderReadySchema,
  staffOrderUpdateSchema,
  updateStaffOrder,
} from '../services/staff-orders'

function bodyObject(req: Request): Record<string, unknown> {
  const raw = req.body as unknown
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
}

function withIdempotencyKey(req: Request): Record<string, unknown> {
  const body = bodyObject(req)
  return { ...body, idempotencyKey: body.idempotencyKey ?? req.header('idempotency-key') }
}

function optionalNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const n = Number(value)
  return Number.isFinite(n) ? n : undefined
}

export function staffOrdersRouter(): Router {
  const router = Router()

  router.get(
    '/staff-orders',
    requireAuth,
    route((req) => {
      const q = req.query as Record<string, unknown>
      const activeRaw = queryString(q.active)
      return listStaffOrders(ctxOf(req), {
        status: queryString(q.status),
        source: queryString(q.source),
        fulfillmentType: queryString(q.fulfillmentType),
        customerId: queryString(q.customerId),
        q: queryString(q.q),
        from: queryString(q.from),
        to: queryString(q.to),
        active: activeRaw === 'true' || activeRaw === '1' ? true : undefined,
        limit: optionalNumber(q.limit),
        offset: optionalNumber(q.offset),
      })
    }),
  )

  router.post(
    '/staff-orders',
    requireAuth,
    writeRoute((req) => {
      const input = parse(staffOrderCreateSchema, withIdempotencyKey(req))
      return createStaffOrder(ctxOf(req), input)
    }),
  )

  router.get(
    '/staff-orders/:id',
    requireAuth,
    route((req) => getStaffOrder(ctxOf(req), param(req, 'id'))),
  )

  router.patch(
    '/staff-orders/:id',
    requireAuth,
    writeRoute((req) => {
      const input = parse(staffOrderUpdateSchema, bodyObject(req))
      return updateStaffOrder(ctxOf(req), param(req, 'id'), input)
    }),
  )

  router.post(
    '/staff-orders/:id/ready',
    requireAuth,
    writeRoute((req) => {
      const input = parse(staffOrderReadySchema, bodyObject(req))
      return setStaffOrderReadiness(ctxOf(req), param(req, 'id'), input)
    }),
  )

  router.post(
    '/staff-orders/:id/dispatch',
    requireAuth,
    writeRoute((req) => {
      const input = parse(staffOrderDispatchSchema, bodyObject(req))
      return dispatchStaffOrder(ctxOf(req), param(req, 'id'), input)
    }),
  )

  router.post(
    '/staff-orders/:id/cancel',
    requireAuth,
    writeRoute((req) => {
      const input = parse(staffOrderCancelSchema, bodyObject(req))
      return cancelStaffOrder(ctxOf(req), param(req, 'id'), input)
    }),
  )

  router.post(
    '/staff-orders/:id/complete',
    requireAuth,
    writeRoute((req) => {
      const input = parse(staffOrderCompleteSchema, withIdempotencyKey(req))
      return completeStaffOrder(ctxOf(req), param(req, 'id'), input)
    }),
  )

  router.post(
    '/staff-orders/:id/deposits',
    requireAuth,
    writeRoute((req) => {
      const input = parse(staffOrderDepositSchema, withIdempotencyKey(req))
      return recordStaffOrderDeposit(ctxOf(req), param(req, 'id'), input)
    }),
  )

  return router
}
