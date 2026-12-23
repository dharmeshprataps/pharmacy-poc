/**
 * MD-06 — composition reference lookup + prescriber-authorized Rx substitution.
 *
 *   GET  /api/composition-reference/search?productId=...|q=...   rx.verify (pharmacist/owner; read-only)
 *   GET  /api/composition-reference/substitutions                 rx.verify
 *   POST /api/composition-reference/substitutions                 rx.verify (request; original + chosen snapshots)
 *   GET  /api/composition-reference/substitutions/:id             rx.verify
 *   POST /api/composition-reference/substitutions/:id/prescriber-approval  rx.verify
 *   POST /api/composition-reference/substitutions/:id/verify      rx.verify
 *   POST /api/composition-reference/substitutions/:id/reject      rx.verify
 *
 * All permission checks, store scoping, state transitions and validation live
 * in services/composition-reference.ts.
 */
import { Router } from 'express'
import { z } from 'zod'
import { requireAuth } from '../auth'
import { ctxOf, param, parse, queryString, route, writeRoute } from './helpers'
import {
  createRxSubstitution,
  getRxSubstitution,
  listRxSubstitutions,
  PRESCRIBER_APPROVAL_METHODS,
  recordPrescriberApproval,
  rejectRxSubstitution,
  searchCompositionReferences,
  verifyRxSubstitution,
} from '../services/composition-reference'

const CreateSubstitutionSchema = z.object({
  prescriptionId: z.string().trim().min(1).max(200),
  prescriptionLineId: z.string().trim().min(1).max(200),
  replacementProductId: z.string().trim().min(1).max(200),
  reason: z.string().trim().max(500).nullable().optional(),
})

const ApprovalSchema = z.object({
  method: z.enum(PRESCRIBER_APPROVAL_METHODS),
  reference: z.string().trim().min(1).max(160),
  approvedAt: z.string().trim().min(4).max(40),
  notes: z.string().trim().max(500).nullable().optional(),
})

const VerifySchema = z.object({
  note: z.string().trim().max(500).nullable().optional(),
})

const RejectSchema = z.object({
  reason: z.string().trim().min(1).max(500),
})

function optionalNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const n = Number(value)
  return Number.isFinite(n) ? n : undefined
}

export function compositionReferenceRouter(): Router {
  const router = Router()
  router.use(requireAuth)

  router.get(
    '/composition-reference/search',
    route((req) => {
      const q = req.query as Record<string, unknown>
      const includeNearRaw = queryString(q.includeNear)
      return searchCompositionReferences(ctxOf(req), {
        productId: queryString(q.productId),
        q: queryString(q.q),
        includeNear: includeNearRaw === undefined ? true : !['0', 'false', 'no'].includes(includeNearRaw.toLowerCase()),
        limit: optionalNumber(q.limit),
      })
    }),
  )

  router.get(
    '/composition-reference/substitutions',
    route((req) => {
      const q = req.query as Record<string, unknown>
      return listRxSubstitutions(ctxOf(req), {
        prescriptionId: queryString(q.prescriptionId),
        status: queryString(q.status),
        limit: optionalNumber(q.limit),
        offset: optionalNumber(q.offset),
      })
    }),
  )

  router.post(
    '/composition-reference/substitutions',
    writeRoute((req) => {
      const input = parse(CreateSubstitutionSchema, req.body ?? {})
      return createRxSubstitution(ctxOf(req), input)
    }),
  )

  router.get(
    '/composition-reference/substitutions/:id',
    route((req) => getRxSubstitution(ctxOf(req), param(req, 'id'))),
  )

  router.post(
    '/composition-reference/substitutions/:id/prescriber-approval',
    writeRoute((req) => {
      const input = parse(ApprovalSchema, req.body ?? {})
      return recordPrescriberApproval(ctxOf(req), param(req, 'id'), input)
    }),
  )

  router.post(
    '/composition-reference/substitutions/:id/verify',
    writeRoute((req) => {
      const input = parse(VerifySchema, req.body ?? {})
      return verifyRxSubstitution(ctxOf(req), param(req, 'id'), input)
    }),
  )

  router.post(
    '/composition-reference/substitutions/:id/reject',
    writeRoute((req) => {
      const input = parse(RejectSchema, req.body ?? {})
      return rejectRxSubstitution(ctxOf(req), param(req, 'id'), input)
    }),
  )

  return router
}
