/**
 * Thin Express router for POS/billing, sale drafts, returns and receipts.
 * Validation lives here (Zod) and in the service; every handler is wrapped so
 * the service runs inside one `BEGIN IMMEDIATE` transaction (nested service
 * transactions join it).
 */
import { Router, type Request } from 'express'
import { requireAuth } from '../auth'
import { ctxOf, param, parse, queryString, route, writeRoute } from './helpers'
import {
  cancelSaleDraft,
  confirmTender,
  createSale,
  createSaleDraft,
  createSaleReturn,
  disposeReturnLot,
  failTender,
  listTenders,
  draftCreateSchema,
  draftPatchSchema,
  draftPostSchema,
  getSale,
  getSaleDraft,
  getSaleReceipt,
  getSaleReturn,
  listSaleDrafts,
  listSaleReturns,
  listSales,
  postSaleDraft,
  quoteSale,
  reprintSale,
  reprintSchema,
  returnDispositionSchema,
  saleQuoteSchema,
  saleRequestSchema,
  saleReturnSchema,
  saleVoidSchema,
  tenderActionSchema,
  updateSaleDraft,
  voidSale,
} from '../services/sales'

function bodyObject(req: Request): Record<string, unknown> {
  const raw = req.body as unknown
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
}

/**
 * Idempotent posting endpoints accept the key in the JSON body or the
 * `Idempotency-Key` header (architecture API convention). A missing key is a
 * 400 VALIDATION_ERROR from the schema.
 */
function withIdempotencyKey(req: Request): Record<string, unknown> {
  const body = bodyObject(req)
  return { ...body, idempotencyKey: body.idempotencyKey ?? req.header('idempotency-key') }
}

function optionalNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  return Number(value)
}

export function salesRouter(): Router {
  const router = Router()

  // ── Quotes and sales ─────────────────────────────────────────────────────
  router.post(
    '/sales/quote',
    requireAuth,
    route((req) => {
      const input = parse(saleQuoteSchema, req.body)
      return quoteSale(ctxOf(req), input)
    }),
  )

  router.post(
    '/sales',
    requireAuth,
    writeRoute((req) => {
      const input = parse(saleRequestSchema, withIdempotencyKey(req))
      return createSale(ctxOf(req), input)
    }),
  )

  router.get(
    '/sales',
    requireAuth,
    route((req) => {
      const q = req.query as Record<string, unknown>
      return listSales(ctxOf(req), {
        invoiceNo: queryString(q.invoiceNo),
        date: queryString(q.date),
        from: queryString(q.from),
        to: queryString(q.to),
        customerId: queryString(q.customerId),
        status: queryString(q.status),
        operatorId: queryString(q.operatorId),
        limit: optionalNumber(q.limit),
        offset: optionalNumber(q.offset),
      })
    }),
  )

  router.get(
    '/sales/:id',
    requireAuth,
    route((req) => getSale(ctxOf(req), param(req, 'id'))),
  )

  router.post(
    '/sales/:id/void',
    requireAuth,
    writeRoute((req) => {
      const input = parse(saleVoidSchema, withIdempotencyKey(req))
      return voidSale(ctxOf(req), param(req, 'id'), input)
    }),
  )

  router.post(
    '/sales/:id/reprint',
    requireAuth,
    writeRoute((req) => {
      // reprintSchema has no idempotency key: a reprint is an audit-logged read/render,
      // not a financial posting, and must be repeatable after a printer fault.
      const input = parse(reprintSchema, bodyObject(req))
      return reprintSale(ctxOf(req), param(req, 'id'), input)
    }),
  )

  router.get(
    '/sales/:id/receipt',
    requireAuth,
    // A print attempt is logged in print_events, so this read writes one audit row.
    writeRoute((req, res) => {
      const result = getSaleReceipt(ctxOf(req), param(req, 'id'), {
        format: queryString(req.query.format),
        width: queryString(req.query.width),
      })
      if (result.html !== undefined) {
        res.type('html').send(result.html)
        return undefined
      }
      return result
    }),
  )

  // ── Returns and dispositions ─────────────────────────────────────────────
  router.post(
    '/sales/:id/returns',
    requireAuth,
    writeRoute((req) => {
      const input = parse(saleReturnSchema, withIdempotencyKey(req))
      return createSaleReturn(ctxOf(req), param(req, 'id'), input)
    }),
  )

  router.post(
    '/sales/:id/returns/:returnId/dispositions',
    requireAuth,
    writeRoute((req) => {
      const input = parse(returnDispositionSchema, req.body)
      return disposeReturnLot(ctxOf(req), param(req, 'returnId'), input, { saleId: param(req, 'id') })
    }),
  )

  router.get(
    '/returns',
    requireAuth,
    route((req) => {
      const q = req.query as Record<string, unknown>
      return listSaleReturns(ctxOf(req), {
        saleId: queryString(q.saleId),
        from: queryString(q.from),
        to: queryString(q.to),
        refundMode: queryString(q.refundMode),
        limit: optionalNumber(q.limit),
        offset: optionalNumber(q.offset),
      })
    }),
  )

  router.get(
    '/returns/:id',
    requireAuth,
    route((req) => getSaleReturn(ctxOf(req), param(req, 'id'))),
  )

  const dispositionHandler = (fromSalePath: boolean) =>
    writeRoute((req) => {
      const input = parse(returnDispositionSchema, req.body)
      const returnId = fromSalePath ? param(req, 'returnId') : param(req, 'id')
      const saleId = fromSalePath ? param(req, 'id') : undefined
      return disposeReturnLot(ctxOf(req), returnId, input, { saleId })
    })
  router.post('/returns/:id/dispositions', requireAuth, dispositionHandler(false))
  router.post('/returns/:id/disposition', requireAuth, dispositionHandler(false))

  // ── Tender list / drill-down (RPT-01 pendingDigital, reconciliation) ─────
  router.get(
    '/tenders',
    requireAuth,
    route((req) => {
      const q = req.query as Record<string, unknown>
      const pendingRaw = queryString(q.pendingDigital)
      return listTenders(ctxOf(req), {
        status: queryString(q.status),
        mode: queryString(q.mode),
        date: queryString(q.date),
        from: queryString(q.from),
        to: queryString(q.to),
        saleId: queryString(q.saleId),
        invoiceNo: queryString(q.invoiceNo),
        reference: queryString(q.reference),
        pendingDigital: pendingRaw === '1' || pendingRaw === 'true' || pendingRaw === 'yes',
        limit: optionalNumber(q.limit),
        offset: optionalNumber(q.offset),
      })
    }),
  )

  // ── Manual tender confirmation / failure (POS-06) ───────────────────────
  router.post(
    '/tenders/:id/confirm',
    requireAuth,
    writeRoute((req) => {
      const input = parse(tenderActionSchema, bodyObject(req))
      return confirmTender(ctxOf(req), param(req, 'id'), input)
    }),
  )

  router.post(
    '/tenders/:id/fail',
    requireAuth,
    writeRoute((req) => {
      const input = parse(tenderActionSchema, bodyObject(req))
      return failTender(ctxOf(req), param(req, 'id'), input)
    }),
  )

  // ── Held sale drafts (never reserve stock) ──────────────────────────────
  router.get(
    '/sale-drafts',
    requireAuth,
    route((req) => {
      const q = req.query as Record<string, unknown>
      return listSaleDrafts(ctxOf(req), {
        status: queryString(q.status),
        limit: optionalNumber(q.limit),
        offset: optionalNumber(q.offset),
      })
    }),
  )

  router.post(
    '/sale-drafts',
    requireAuth,
    writeRoute((req) => {
      const input = parse(draftCreateSchema, req.body)
      return createSaleDraft(ctxOf(req), input)
    }),
  )

  router.get(
    '/sale-drafts/:id',
    requireAuth,
    route((req) => getSaleDraft(ctxOf(req), param(req, 'id'))),
  )

  router.patch(
    '/sale-drafts/:id',
    requireAuth,
    writeRoute((req) => {
      const input = parse(draftPatchSchema, req.body)
      return updateSaleDraft(ctxOf(req), param(req, 'id'), input)
    }),
  )

  router.post(
    '/sale-drafts/:id/cancel',
    requireAuth,
    writeRoute((req) => cancelSaleDraft(ctxOf(req), param(req, 'id'))),
  )

  // DELETE alias for the architecture's `DELETE /sale-drafts/:id` cancel route.
  router.delete(
    '/sale-drafts/:id',
    requireAuth,
    writeRoute((req) => cancelSaleDraft(ctxOf(req), param(req, 'id'))),
  )

  router.post(
    '/sale-drafts/:id/post',
    requireAuth,
    writeRoute((req) => {
      const input = parse(draftPostSchema, withIdempotencyKey(req))
      return postSaleDraft(ctxOf(req), param(req, 'id'), input)
    }),
  )

  // Unknown sub-routes under /sales or /returns should not fall through to a
  // confusing upstream 404; Express's API 404 handler in app.ts covers them.
  return router
}

