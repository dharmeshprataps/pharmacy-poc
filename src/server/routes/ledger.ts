import { Router } from 'express'
import { z } from 'zod'
import { ctxOf, param, parse, queryString, route, writeRoute } from './helpers'
import { requireAuth } from '../auth'
import { badRequest } from '../../shared/errors'
import { applyPaymentAllocations, createPayment, ledgerAging, listLedger, listPayments, type PartyType, type PaymentMode } from '../services/ledger'

const PartyTypeEnum = z.enum(['customer', 'supplier'])
const ModeEnum = z.enum(['cash', 'upi', 'card', 'bank', 'adjustment'])

const AllocationInput = z.object({
  entryId: z.string().min(1).max(200),
  amountPaise: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
})

const CreatePaymentInput = z.object({
  partyType: PartyTypeEnum,
  partyId: z.string().min(1).max(200),
  amountPaise: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  mode: ModeEnum,
  reference: z.string().max(200).optional().nullable(),
  businessDate: z.string().length(10).optional(),
  allocations: z.array(AllocationInput).max(500).optional(),
  shiftId: z.string().min(1).max(200).optional().nullable(),
  idempotencyKey: z.string().min(1).max(200).optional(),
})

const AllocationsInput = z.object({
  allocations: z.array(AllocationInput).min(1).max(500),
  idempotencyKey: z.string().min(1).max(200).optional(),
})

function optionalInt(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const n = Number(value)
  if (!Number.isFinite(n)) throw badRequest('VALIDATION_ERROR', 'limit/offset must be numbers')
  return Math.trunc(n)
}

function partyTypeParam(req: Parameters<typeof param>[0]): PartyType {
  const raw = param(req, 'partyType')
  const parsed = PartyTypeEnum.safeParse(raw)
  if (!parsed.success) throw badRequest('VALIDATION_ERROR', 'partyType must be customer or supplier')
  return parsed.data
}

function modeQuery(value: string | undefined): PaymentMode | undefined {
  if (!value) return undefined
  const parsed = ModeEnum.safeParse(value)
  if (!parsed.success) throw badRequest('VALIDATION_ERROR', 'mode must be one of cash, upi, card, bank, adjustment')
  return parsed.data
}

export function ledgerRouter(): Router {
  const router = Router()

  // Static path must be declared before the parameterised ledger route.
  router.get(
    '/ledger/aging',
    requireAuth,
    route((req) => {
      const q = req.query as Record<string, unknown>
      const rawPartyType = queryString(q.partyType)
      let partyType: PartyType | undefined
      if (rawPartyType) {
        const parsed = PartyTypeEnum.safeParse(rawPartyType)
        if (!parsed.success) throw badRequest('VALIDATION_ERROR', 'partyType must be customer or supplier')
        partyType = parsed.data
      }
      return ledgerAging(ctxOf(req), {
        partyType,
        partyId: queryString(q.partyId),
        asOf: queryString(q.asOf),
      })
    }),
  )

  router.get(
    '/ledger/:partyType/:partyId',
    requireAuth,
    route((req) => {
      const q = req.query as Record<string, unknown>
      return listLedger(ctxOf(req), partyTypeParam(req), param(req, 'partyId'), {
        asOf: queryString(q.asOf),
        limit: optionalInt(q.limit),
        offset: optionalInt(q.offset),
      })
    }),
  )

  router.get(
    '/payments',
    requireAuth,
    route((req) => {
      const q = req.query as Record<string, unknown>
      const rawPartyType = queryString(q.partyType)
      let partyType: PartyType | undefined
      if (rawPartyType) {
        const parsed = PartyTypeEnum.safeParse(rawPartyType)
        if (!parsed.success) throw badRequest('VALIDATION_ERROR', 'partyType must be customer or supplier')
        partyType = parsed.data
      }
      return listPayments(ctxOf(req), {
        partyType,
        partyId: queryString(q.partyId),
        mode: modeQuery(queryString(q.mode)),
        status: queryString(q.status),
        from: queryString(q.from),
        to: queryString(q.to),
        shiftId: queryString(q.shiftId),
        limit: optionalInt(q.limit),
        offset: optionalInt(q.offset),
      })
    }),
  )

  router.post(
    '/payments',
    requireAuth,
    writeRoute((req) => {
      const body = { ...(req.body ?? {}) } as Record<string, unknown>
      if (body.idempotencyKey === undefined) {
        const headerKey = req.header('idempotency-key')
        if (headerKey) body.idempotencyKey = headerKey
      }
      return createPayment(ctxOf(req), parse(CreatePaymentInput, body))
    }),
  )

  router.post(
    '/payments/:id/allocations',
    requireAuth,
    writeRoute((req) => {
      const body = { ...(req.body ?? {}) } as Record<string, unknown>
      if (body.idempotencyKey === undefined) {
        const headerKey = req.header('idempotency-key')
        if (headerKey) body.idempotencyKey = headerKey
      }
      return applyPaymentAllocations(ctxOf(req), param(req, 'id'), parse(AllocationsInput, body))
    }),
  )

  return router
}
