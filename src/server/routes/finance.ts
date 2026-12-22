import { Router } from 'express'
import { z } from 'zod'
import { ctxOf, param, parse, queryString, route, writeRoute } from './helpers'
import { requireAuth } from '../auth'
import { badRequest } from '../../shared/errors'
import { closeShift, createExpense, getCurrentShift, getShiftSummary, listExpenses, listShifts, openShift } from '../services/finance'

const OpenShiftInput = z.object({
  openingCashPaise: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  notes: z.string().max(1000).optional().nullable(),
})

const CloseShiftInput = z.object({
  countedCashPaise: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  varianceReason: z.string().max(1000).optional().nullable(),
  notes: z.string().max(1000).optional().nullable(),
})

const ExpenseInput = z.object({
  category: z.string().trim().min(1).max(80),
  amountPaise: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  note: z.string().max(1000).optional().nullable(),
  paidTo: z.string().max(160).optional().nullable(),
  shiftId: z.string().min(1).optional().nullable(),
  idempotencyKey: z.string().min(1).max(200).optional(),
})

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
    writeRoute((req) => openShift(ctxOf(req), parse(OpenShiftInput, req.body))),
  )

  router.post(
    '/shifts/:id/close',
    requireAuth,
    writeRoute((req) => closeShift(ctxOf(req), param(req, 'id'), parse(CloseShiftInput, req.body))),
  )

  router.get(
    '/shifts/:id/summary',
    requireAuth,
    route((req) => getShiftSummary(ctxOf(req), param(req, 'id'))),
  )

  router.get(
    '/shifts',
    requireAuth,
    route((req) => {
      const q = req.query as Record<string, unknown>
      return listShifts(ctxOf(req), {
        status: queryString(q.status) as 'open' | 'closed' | undefined,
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
    writeRoute((req) => {
      const body = { ...(req.body ?? {}) } as Record<string, unknown>
      if (body.idempotencyKey === undefined) {
        const headerKey = req.header('idempotency-key')
        if (headerKey) body.idempotencyKey = headerKey
      }
      return createExpense(ctxOf(req), parse(ExpenseInput, body))
    }),
  )

  return router
}
