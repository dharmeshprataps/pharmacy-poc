import { Router } from 'express'
import { z } from 'zod'
import { ctxOf, param, parse, queryString, route, writeRoute } from './helpers'
import { assertPermission } from '../context'
import { listAudit } from '../audit'
import {
  createInvoiceSeries,
  createUser,
  getRoleMatrix,
  getStore,
  listInvoiceSeries,
  listUsers,
  resetUserPassword,
  updateStore,
  updateUserRoles,
} from '../services/platform'
import { requireAuth } from '../auth'

const StoreInput = z.object({
  name: z.string().min(2).max(120).optional(),
  legalName: z.string().max(160).optional().nullable(),
  address: z.string().max(500).optional().nullable(),
  city: z.string().max(100).optional().nullable(),
  state: z.string().max(100).optional().nullable(),
  stateCode: z.string().regex(/^\d{2}$/).optional(),
  pincode: z.string().max(10).optional().nullable(),
  phone: z.string().max(30).optional().nullable(),
  email: z.string().max(160).optional().nullable(),
  gstin: z.string().max(20).optional().nullable(),
  gstMode: z.enum(['regular', 'composition', 'unregistered']).optional(),
  drugLicenceNo: z.string().max(80).optional().nullable(),
  drugLicenceExpiry: z.string().max(10).optional().nullable(),
  fiscalYearStart: z.string().length(10).optional(),
  fiscalYearEnd: z.string().length(10).optional(),
  businessDate: z.string().length(10).optional(),
  receiptPrinter: z.string().max(120).optional().nullable(),
  receiptWidth: z.enum(['58mm', '80mm', 'a4']).optional(),
})

const SeriesInput = z.object({
  code: z.string().min(2).max(20),
  prefix: z.string().min(1).max(21),
  fiscalYear: z.string().regex(/^\d{4}-\d{2}$/),
  isDefault: z.boolean().optional(),
  active: z.boolean().optional(),
})

const CreateUserInput = z.object({
  username: z.string().min(3).max(32),
  displayName: z.string().min(1).max(100),
  password: z.string().min(8).max(200),
  roles: z.array(z.string()).min(1),
})

export function platformRouter(): Router {
  const router = Router()

  router.get('/permissions', requireAuth, route(() => ({ roles: getRoleMatrix() })))

  router.get('/store', requireAuth, route((req) => getStore(ctxOf(req))))

  router.put(
    '/store',
    requireAuth,
    writeRoute((req) => {
      const input = parse(StoreInput, req.body)
      return updateStore(ctxOf(req), input)
    }),
  )

  router.get('/invoice-series', requireAuth, route((req) => ({ items: listInvoiceSeries(ctxOf(req)) })))

  router.post(
    '/invoice-series',
    requireAuth,
    writeRoute((req) => {
      const input = parse(SeriesInput, req.body)
      return createInvoiceSeries(ctxOf(req), input)
    }),
  )

  router.get('/users', requireAuth, route((req) => ({ items: listUsers(ctxOf(req)) })))

  router.post(
    '/users',
    requireAuth,
    writeRoute((req) => {
      const input = parse(CreateUserInput, req.body)
      return createUser(ctxOf(req), input)
    }),
  )

  router.patch(
    '/users/:id/roles',
    requireAuth,
    writeRoute((req) => {
      const body = parse(z.object({ roles: z.array(z.string()).min(1) }), req.body)
      return updateUserRoles(ctxOf(req), param(req, 'id'), body.roles)
    }),
  )

  router.post(
    '/users/:id/password',
    requireAuth,
    writeRoute((req) => {
      const body = parse(z.object({ newPassword: z.string().min(8).max(200) }), req.body)
      resetUserPassword(ctxOf(req), param(req, 'id'), body.newPassword)
      return { ok: true }
    }),
  )

  router.get(
    '/audit',
    requireAuth,
    route((req) => {
      const ctx = ctxOf(req)
      assertPermission(ctx, 'audit.read')
      const q = req.query as Record<string, unknown>
      return listAudit(ctx.db, ctx.actor.storeId, {
        from: queryString(q.from),
        to: queryString(q.to),
        actorUserId: queryString(q.actorUserId),
        entityType: queryString(q.entityType),
        entityId: queryString(q.entityId),
        action: queryString(q.action),
        limit: q.limit ? Number(q.limit) : undefined,
        offset: q.offset ? Number(q.offset) : undefined,
      })
    }),
  )

  return router
}
