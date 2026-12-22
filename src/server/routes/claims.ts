import { Router } from 'express'
import { z } from 'zod'
import { ctxOf, param, parse, writeRoute } from './helpers'
import { requireAuth } from '../auth'
import { recordSupplierReturnEvent, type ClaimEventType } from '../services/claims'

const EventInput = z.object({
  type: z.enum(['acknowledged', 'accepted', 'rejected', 'credit_note', 'replacement', 'write_off', 'disposition']),
  qtyBase: z.number().int().positive().optional(),
  amountPaise: z.number().int().positive().optional(),
  reference: z.string().max(200).optional().nullable(),
  note: z.string().max(1000).optional().nullable(),
  purchaseId: z.string().min(1).optional().nullable(),
})

export function claimsRouter(): Router {
  const router = Router()

  // Claim events: acknowledged/accepted/rejected/replacement/disposition require claim.manage;
  // credit_note/write_off require claim.settle. Permission is enforced in the service.
  router.post(
    '/supplier-returns/:id/events',
    requireAuth,
    writeRoute((req) => {
      const input = parse(EventInput, req.body)
      return recordSupplierReturnEvent(ctxOf(req), param(req, 'id'), { ...input, type: input.type as ClaimEventType })
    }),
  )

  return router
}
