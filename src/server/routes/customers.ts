import { Router } from 'express'
import { z } from 'zod'
import { ctxOf, param, parse, queryString, route, writeRoute } from './helpers'
import { requireAuth } from '../auth'
import {
  archiveCustomer,
  cancelCustomerRequest,
  completeCustomerRequest,
  createCustomer,
  createCustomerRequest,
  getCustomerDetail,
  getCustomerRequest,
  listCustomerRequests,
  listCustomers,
  updateCustomer,
  updateCustomerRequest,
  type CreateCustomerRequestInput,
  type CustomerInput,
  type CustomerUpdateInput,
} from '../services/customers'

const CustomerCreate = z.object({
  name: z.string().min(1).max(120),
  phone: z.string().max(30).optional().nullable(),
  gstin: z.string().max(20).optional().nullable(),
  type: z.enum(['individual', 'business']).optional(),
  customerCategory: z.string().max(60).optional().nullable(),
  state: z.string().max(2).optional().nullable(),
  address: z.string().max(500).optional().nullable(),
  creditLimitPaise: z.number().int().nonnegative().optional(),
  /** Alias for creditLimitPaise (integer paise); kept for requirement wording compatibility. */
  creditLimit: z.number().int().nonnegative().optional(),
  consent: z.boolean().optional(),
  notes: z.string().max(1000).optional().nullable(),
  allowDuplicate: z.boolean().optional(),
})

const CustomerUpdate = z.object({
  name: z.string().min(1).max(120).optional(),
  phone: z.string().max(30).optional().nullable(),
  gstin: z.string().max(20).optional().nullable(),
  type: z.enum(['individual', 'business']).optional(),
  customerCategory: z.string().max(60).optional().nullable(),
  state: z.string().max(2).optional().nullable(),
  address: z.string().max(500).optional().nullable(),
  creditLimitPaise: z.number().int().nonnegative().optional(),
  creditLimit: z.number().int().nonnegative().optional(),
  consent: z.boolean().optional(),
  notes: z.string().max(1000).optional().nullable(),
  active: z.boolean().optional(),
  allowDuplicate: z.boolean().optional(),
})

const CustomerRequestCreate = z.object({
  customerId: z.string().min(1).optional().nullable(),
  customerName: z.string().max(120).optional().nullable(),
  customerPhone: z.string().max(30).optional().nullable(),
  productId: z.string().min(1),
  qtyBase: z.number().int().positive(),
  source: z.string().max(40).optional(),
  notes: z.string().max(1000).optional().nullable(),
  createShortage: z.boolean().optional(),
})

const CustomerRequestUpdate = z.object({
  status: z.enum(['waiting', 'partially_ready', 'ready', 'completed', 'cancelled']).optional(),
  readyQtyBase: z.number().int().nonnegative().optional(),
  /** Optional reservation expiry (ISO timestamp); re-reserves existing holds with the new deadline. */
  expiresAt: z.string().max(40).optional().nullable(),
  notes: z.string().max(1000).optional().nullable(),
  customerName: z.string().max(120).optional().nullable(),
  customerPhone: z.string().max(30).optional().nullable(),
  saleId: z.string().min(1).optional(),
  reason: z.string().max(500).optional().nullable(),
})

const RequestComplete = z.object({ saleId: z.string().min(1) })
const RequestCancel = z.object({ reason: z.string().max(500).optional().nullable() })

function num(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const n = Number(value)
  return Number.isFinite(n) ? n : undefined
}

function mapCustomerCreate(body: z.infer<typeof CustomerCreate>): CustomerInput {
  return {
    name: body.name,
    phone: body.phone,
    gstin: body.gstin,
    type: body.type,
    customerCategory: body.customerCategory,
    state: body.state,
    address: body.address,
    creditLimitPaise: body.creditLimitPaise ?? body.creditLimit,
    consent: body.consent,
    notes: body.notes,
    allowDuplicate: body.allowDuplicate,
  }
}

function mapCustomerUpdate(body: z.infer<typeof CustomerUpdate>): CustomerUpdateInput {
  return {
    name: body.name,
    phone: body.phone,
    gstin: body.gstin,
    type: body.type,
    customerCategory: body.customerCategory,
    state: body.state,
    address: body.address,
    creditLimitPaise: body.creditLimitPaise ?? body.creditLimit,
    consent: body.consent,
    notes: body.notes,
    active: body.active,
    allowDuplicate: body.allowDuplicate,
  }
}

function mapRequestCreate(body: z.infer<typeof CustomerRequestCreate>): CreateCustomerRequestInput {
  return {
    customerId: body.customerId,
    customerName: body.customerName,
    customerPhone: body.customerPhone,
    productId: body.productId,
    qtyBase: body.qtyBase,
    source: body.source,
    notes: body.notes,
    createShortage: body.createShortage,
  }
}

export function customersRouter(): Router {
  const router = Router()

  // ---- Customer profiles (CRM-01) ----
  router.get(
    '/customers',
    requireAuth,
    route((req) => {
      const q = req.query as Record<string, unknown>
      const activeRaw = queryString(q.active)
      return listCustomers(ctxOf(req), {
        q: queryString(q.q),
        active: activeRaw === 'true' || activeRaw === '1' ? true : activeRaw === 'false' || activeRaw === '0' ? false : undefined,
        limit: num(q.limit),
        offset: num(q.offset),
      })
    }),
  )

  router.post(
    '/customers',
    requireAuth,
    writeRoute((req) => createCustomer(ctxOf(req), mapCustomerCreate(parse(CustomerCreate, req.body)))),
  )

  router.get(
    '/customers/:id',
    requireAuth,
    route((req) => getCustomerDetail(ctxOf(req), param(req, 'id'))),
  )

  router.patch(
    '/customers/:id',
    requireAuth,
    writeRoute((req) => updateCustomer(ctxOf(req), param(req, 'id'), mapCustomerUpdate(parse(CustomerUpdate, req.body)))),
  )

  router.post(
    '/customers/:id/archive',
    requireAuth,
    writeRoute((req) => archiveCustomer(ctxOf(req), param(req, 'id'))),
  )

  // ---- Customer requests (CRM-02) ----
  router.get(
    '/customer-requests',
    requireAuth,
    route((req) => {
      const q = req.query as Record<string, unknown>
      return listCustomerRequests(ctxOf(req), {
        status: queryString(q.status),
        productId: queryString(q.productId),
        customerId: queryString(q.customerId),
        q: queryString(q.q),
        limit: num(q.limit),
        offset: num(q.offset),
      })
    }),
  )

  router.post(
    '/customer-requests',
    requireAuth,
    writeRoute((req) => createCustomerRequest(ctxOf(req), mapRequestCreate(parse(CustomerRequestCreate, req.body)))),
  )

  router.get(
    '/customer-requests/:id',
    requireAuth,
    route((req) => getCustomerRequest(ctxOf(req), param(req, 'id'))),
  )

  router.patch(
    '/customer-requests/:id',
    requireAuth,
    writeRoute((req) => updateCustomerRequest(ctxOf(req), param(req, 'id'), parse(CustomerRequestUpdate, req.body))),
  )

  router.post(
    '/customer-requests/:id/complete',
    requireAuth,
    writeRoute((req) => {
      const input = parse(RequestComplete, req.body)
      return completeCustomerRequest(ctxOf(req), param(req, 'id'), input)
    }),
  )

  router.post(
    '/customer-requests/:id/cancel',
    requireAuth,
    writeRoute((req) => {
      const input = parse(RequestCancel, req.body ?? {})
      return cancelCustomerRequest(ctxOf(req), param(req, 'id'), input)
    }),
  )

  return router
}
