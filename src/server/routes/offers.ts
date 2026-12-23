/**
 * POS-11 routes — customer discounts / non-drug offers and institutional quotations.
 * Request validation is with Zod here; permissions and store scope are enforced in
 * the services (offer.manage for rule edits; quotation.manage for quotation
 * lifecycle; conversion additionally needs sale.create; reads via catalog.read).
 */
import { Router, type Request } from 'express'
import { requireAuth } from '../auth'
import { ctxOf, param, parse, queryString, route, writeRoute } from './helpers'
import {
  archiveOffer,
  createOffer,
  getOffer,
  listOffers,
  offerCreateSchema,
  offerUpdateSchema,
  updateOffer,
} from '../services/offers'
import {
  acceptQuotation,
  cancelQuotation,
  convertQuotation,
  createQuotation,
  getQuotation,
  listQuotations,
  quotationAcceptSchema,
  quotationCancelSchema,
  quotationConvertSchema,
  quotationCreateSchema,
  quotationUpdateSchema,
  updateQuotation,
} from '../services/quotations'

function bodyObject(req: Request): Record<string, unknown> {
  const raw = req.body as unknown
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
}

function optionalNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const n = Number(value)
  return Number.isFinite(n) ? n : undefined
}

export function offersRouter(): Router {
  const router = Router()

  // ── Offers / pricing rules ───────────────────────────────────────────────
  router.get(
    '/offers',
    requireAuth,
    route((req) => {
      const q = req.query as Record<string, unknown>
      return listOffers(ctxOf(req), {
        status: queryString(q.status),
        kind: queryString(q.kind),
        q: queryString(q.q),
        limit: optionalNumber(q.limit),
        offset: optionalNumber(q.offset),
      })
    }),
  )

  router.post(
    '/offers',
    requireAuth,
    writeRoute((req) => createOffer(ctxOf(req), parse(offerCreateSchema, bodyObject(req)))),
  )

  router.get('/offers/:id', requireAuth, route((req) => getOffer(ctxOf(req), param(req, 'id'))))

  router.patch(
    '/offers/:id',
    requireAuth,
    writeRoute((req) => updateOffer(ctxOf(req), param(req, 'id'), parse(offerUpdateSchema, bodyObject(req)))),
  )

  router.post(
    '/offers/:id/archive',
    requireAuth,
    writeRoute((req) => archiveOffer(ctxOf(req), param(req, 'id'))),
  )

  // ── Institutional quotations ─────────────────────────────────────────────
  router.get(
    '/quotations',
    requireAuth,
    route((req) => {
      const q = req.query as Record<string, unknown>
      return listQuotations(ctxOf(req), {
        status: queryString(q.status),
        customerId: queryString(q.customerId),
        q: queryString(q.q),
        limit: optionalNumber(q.limit),
        offset: optionalNumber(q.offset),
      })
    }),
  )

  router.post(
    '/quotations',
    requireAuth,
    writeRoute((req) => createQuotation(ctxOf(req), parse(quotationCreateSchema, bodyObject(req)))),
  )

  router.get('/quotations/:id', requireAuth, route((req) => getQuotation(ctxOf(req), param(req, 'id'))))

  router.patch(
    '/quotations/:id',
    requireAuth,
    writeRoute((req) => updateQuotation(ctxOf(req), param(req, 'id'), parse(quotationUpdateSchema, bodyObject(req)))),
  )

  router.post(
    '/quotations/:id/accept',
    requireAuth,
    writeRoute((req) => acceptQuotation(ctxOf(req), param(req, 'id'), parse(quotationAcceptSchema, bodyObject(req)))),
  )

  router.post(
    '/quotations/:id/cancel',
    requireAuth,
    writeRoute((req) => cancelQuotation(ctxOf(req), param(req, 'id'), parse(quotationCancelSchema, bodyObject(req)))),
  )

  router.post(
    '/quotations/:id/convert',
    requireAuth,
    writeRoute((req) => convertQuotation(ctxOf(req), param(req, 'id'), parse(quotationConvertSchema, bodyObject(req)))),
  )

  return router
}
