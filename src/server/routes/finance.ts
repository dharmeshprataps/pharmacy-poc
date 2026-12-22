import { Router, type Request } from 'express'
import { z } from 'zod'
import { ctxOf, param, parse, queryString, route, writeRoute } from './helpers'
import { requireAuth } from '../auth'
import { badRequest } from '../../shared/errors'
import { acknowledgeShiftVariance, closeShift, createExpense, createShiftCorrection, getCurrentShift, getShiftSummary, listExpenses, listShiftCorrections, listShifts, openShift } from '../services/finance'

const OpenShiftInput = z.object({
  openingCashPaise: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  notes: z.string().max(1000).optional().nullable(),
  idempotencyKey: z.string().min(1).max(200).optional(),
})

const CloseShiftInput = z.object({
  countedCashPaise: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  varianceReason: z.string().max(1000).optional().nullable(),
  notes: z.string().max(1000).optional().nullable(),
  idempotencyKey: z.string().min(1).max(200).optional(),
})

const AcknowledgeVarianceInput = z.object({
  note: z.string().trim().min(1).max(1000),
  idempotencyKey: z.string().min(1).max(200).optional(),
})

const ShiftCorrectionInput = z.object({
  kind: z.enum(['cash', 'ledger']),
  amountPaise: z
    .number()
    .int()
    .refine((value) => value !== 0, { message: 'Correction amount must be non-zero (signed paise)' })
    .refine((value) => Number.isSafeInteger(value), { message: 'Correction amount is too large' }),
  reason: z.string().trim().min(1).max(1000),
  reference: z.string().trim().min(1).max(200),
  effectShiftId: z.string().min(1).max(200).optional().nullable(),
  partyType: z.enum(['customer', 'supplier']).optional().nullable(),
  partyId: z.string().min(1).max(200).optional().nullable(),
  idempotencyKey: z.string().min(1).max(200).optional(),
})

const ExpenseInput = z.object({
  category: z.string().trim().min(1).max(80),
  amountPaise: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  note: z.string().max(1000).optional().nullable(),
  paidTo: z.string().max(160).optional().nullable(),
  shiftId: z.string().min(1).optional().nullable(),
  idempotencyKey: z.string().min(1).max(200).optional(),
})

/** Accept the idempotency key from the body (preferred) or the Idempotency-Key header. */
function bodyWithIdempotencyHeader(req: Request, raw: unknown): Record<string, unknown> {
  const body = { ...(raw ?? {}) } as Record<string, unknown>
  if (body.idempotencyKey === undefined) {
    const headerKey = req.header('idempotency-key')
    if (headerKey) body.idempotencyKey = headerKey
  }
  return body
}

function optionalInt(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const n = Number(value)
  if (!Number.isFinite(n)) throw badRequest('VALIDATION_ERROR', 'limit/offset must be numbers')
  return Math.trunc(n)
}

export function financeRouter(): Router {
  const router = Router()

  router.get(
    '/shifts/current',
    requireAuth,
    route((req) => getCurrentShift(ctxOf(req))),
  )

  router.post(
    '/shifts/open',
    requireAuth,
    writeRoute((req) => openShift(ctxOf(req), parse(OpenShiftInput, bodyWithIdempotencyHeader(req, req.body)))),
  )

  router.post(
    '/shifts/:id/close',
    requireAuth,
    writeRoute((req) => closeShift(ctxOf(req), param(req, 'id'), parse(CloseShiftInput, bodyWithIdempotencyHeader(req, req.body)))),
  )

  router.get(
    '/shifts/:id/summary',
    requireAuth,
    route((req) => getShiftSummary(ctxOf(req), param(req, 'id'))),
  )

  router.post(
    '/shifts/:id/acknowledge-variance',
    requireAuth,
    writeRoute((req) => acknowledgeShiftVariance(ctxOf(req), param(req, 'id'), parse(AcknowledgeVarianceInput, bodyWithIdempotencyHeader(req, req.body)))),
  )

  router.get(
    '/shifts/:id/corrections',
    requireAuth,
    route((req) => {
      const q = req.query as Record<string, unknown>
      return listShiftCorrections(ctxOf(req), param(req, 'id'), { limit: optionalInt(q.limit), offset: optionalInt(q.offset) })
    }),
  )

  router.post(
    '/shifts/:id/corrections',
    requireAuth,
    writeRoute((req) => createShiftCorrection(ctxOf(req), param(req, 'id'), parse(ShiftCorrectionInput, bodyWithIdempotencyHeader(req, req.body)))),
  )

  router.get(
    '/shifts',
    requireAuth,
    route((req) => {
      const q = req.query as Record<string, unknown>
      const varianceAck = queryString(q.varianceAck)
      if (varianceAck !== undefined && !['pending', 'acknowledged', 'not_required'].includes(varianceAck)) {
        throw badRequest('VALIDATION_ERROR', 'varianceAck must be pending, acknowledged or not_required')
      }
      return listShifts(ctxOf(req), {
        status: queryString(q.status) as 'open' | 'closed' | undefined,
        varianceAck: varianceAck as 'pending' | 'acknowledged' | 'not_required' | undefined,
        from: queryString(q.from),
        to: queryString(q.to),
        openedBy: queryString(q.openedBy),
        limit: optionalInt(q.limit),
        offset: optionalInt(q.offset),
      })
    }),
  )

  router.get(
    '/expenses',
    requireAuth,
    route((req) => {
      const q = req.query as Record<string, unknown>
      return listExpenses(ctxOf(req), {
        shiftId: queryString(q.shiftId),
        category: queryString(q.category),
        from: queryString(q.from),
        to: queryString(q.to),
        limit: optionalInt(q.limit),
        offset: optionalInt(q.offset),
      })
    }),
  )

  router.post(
    '/expenses',
    requireAuth,
    writeRoute((req) => createExpense(ctxOf(req), parse(ExpenseInput, bodyWithIdempotencyHeader(req, req.body)))),
  )

  return router
}
