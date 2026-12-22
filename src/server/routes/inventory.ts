/**
 * Inventory routes: lots/ledger views, racks, quarantine, recalls, stock
 * counts and reservations. Mounted at /api by app.ts. Validation only lives
 * here; permissions, store scope and atomicity are enforced by the service.
 */
import { Router, type Request } from 'express'
import { z } from 'zod'
import { requireAuth } from '../auth'
import { badRequest } from '../../shared/errors'
import { ctxOf, param, parse, queryString, route, writeRoute } from './helpers'
import {
  approveStockCount,
  createRecall,
  createReservation,
  createStockCount,
  getInventorySummary,
  getReservation,
  getStockCount,
  listInventoryLots,
  listRacks,
  listRecalls,
  listReservations,
  listStockCounts,
  quarantineLot,
  releaseQuarantinedLot,
  releaseReservation,
  submitStockCount,
  sweepReservations,
  traceRecall,
  updateLotRack,
  updateStockCountLines,
} from '../services/inventory'

const RackInput = z.object({
  rack: z.string().max(40).nullable(),
  reason: z.string().max(300).nullable().optional(),
})

const QuarantineInput = z.object({
  qtyBase: z.number().int().positive(),
  reason: z.string().min(1).max(300),
})

const RecallInput = z.object({
  productId: z.string().min(1),
  batchNo: z.string().min(1).max(80),
  reason: z.string().min(1).max(500),
  source: z.string().max(160).nullable().optional(),
  notes: z.string().max(1000).nullable().optional(),
})

const StockCountCreateInput = z.object({
  scopeType: z.enum(['product', 'rack', 'lot']),
  productId: z.string().min(1).nullable().optional(),
  rack: z.string().max(40).nullable().optional(),
  lotId: z.string().min(1).nullable().optional(),
  note: z.string().max(500).nullable().optional(),
})

const CountLineInput = z.object({
  lineId: z.string().min(1).optional(),
  lotId: z.string().min(1).optional(),
  observedBase: z.number().int().min(0).max(10_000_000),
  note: z.string().max(300).nullable().optional(),
})

const CountLinesPatchInput = z.object({
  lines: z.array(CountLineInput).min(1).optional(),
  lineId: z.string().min(1).optional(),
  lotId: z.string().min(1).optional(),
  observedBase: z.number().int().min(0).max(10_000_000).optional(),
  note: z.string().max(300).nullable().optional(),
})

const SingleCountLineInput = z.object({
  observedBase: z.number().int().min(0).max(10_000_000),
  note: z.string().max(300).nullable().optional(),
})

const CountApproveInput = z.object({
  reason: z.string().max(500).nullable().optional(),
})

const ReservationCreateInput = z.object({
  lotId: z.string().min(1),
  productId: z.string().min(1).nullable().optional(),
  qtyBase: z.number().int().positive(),
  sourceType: z.string().min(1).max(40),
  sourceId: z.string().max(100).nullable().optional(),
  expiresAt: z.string().nullable().optional(),
})

const ReservationReleaseInput = z.object({
  reason: z.string().max(300).nullable().optional(),
})

function limitOffset(req: Request): { limit?: number; offset?: number } {
  const q = req.query as Record<string, unknown>
  const limit = queryString(q.limit)
  const offset = queryString(q.offset)
  return {
    ...(limit !== undefined ? { limit: Number(limit) } : {}),
    ...(offset !== undefined ? { offset: Number(offset) } : {}),
  }
}

function boolQuery(value: unknown): boolean | undefined {
  const s = queryString(value)
  if (s === undefined) return undefined
  if (s === 'true' || s === '1') return true
  if (s === 'false' || s === '0') return false
  throw badRequest('VALIDATION_ERROR', 'Boolean query parameters must be true or false')
}

export function inventoryRouter(): Router {
  const router = Router()
  router.use(requireAuth)

  // ---- Lots and summary ----
  router.get(
    '/inventory/lots',
    route((req) => {
      const q = req.query as Record<string, unknown>
      return listInventoryLots(ctxOf(req), {
        productId: queryString(q.productId),
        rack: queryString(q.rack),
        state: queryString(q.state),
        batch: queryString(q.batch),
        q: queryString(q.q),
        includeZero: boolQuery(q.includeZero),
        expiringBefore: queryString(q.expiringBefore),
        ...limitOffset(req),
      })
    }),
  )

  router.get(
    '/inventory/summary',
    route((req) => getInventorySummary(ctxOf(req))),
  )

  router.get(
    '/racks',
    route((req) => {
      const q = req.query as Record<string, unknown>
      return listRacks(ctxOf(req), { q: queryString(q.q) })
    }),
  )

  const rackHandler = writeRoute((req) => {
    const input = parse(RackInput, req.body)
    return updateLotRack(ctxOf(req), param(req, 'id'), input)
  })
  router.patch('/inventory/lots/:id/rack', rackHandler)
  router.post('/inventory/lots/:id/rack', rackHandler)

  // ---- Quarantine ----
  router.post(
    '/inventory/lots/:id/quarantine',
    writeRoute((req) => {
      const input = parse(QuarantineInput, req.body)
      return quarantineLot(ctxOf(req), param(req, 'id'), input)
    }),
  )

  router.post(
    '/inventory/lots/:id/quarantine/release',
    writeRoute((req) => {
      const input = parse(QuarantineInput, req.body)
      return releaseQuarantinedLot(ctxOf(req), param(req, 'id'), input)
    }),
  )

  // ---- Recalls ----
  router.get(
    '/inventory/recalls',
    route((req) => {
      const q = req.query as Record<string, unknown>
      const status = queryString(q.status)
      if (status !== undefined && !['active', 'lifted'].includes(status)) throw badRequest('VALIDATION_ERROR', 'status must be active or lifted')
      return listRecalls(ctxOf(req), {
        productId: queryString(q.productId),
        batchNo: queryString(q.batchNo),
        status: status as 'active' | 'lifted' | undefined,
        ...limitOffset(req),
      })
    }),
  )

  router.post(
    '/inventory/recalls',
    writeRoute((req) => {
      const input = parse(RecallInput, req.body)
      return createRecall(ctxOf(req), input)
    }),
  )

  router.get(
    '/inventory/recalls/:id/trace',
    route((req) => traceRecall(ctxOf(req), param(req, 'id'))),
  )

  // ---- Stock counts ----
  router.get(
    '/stock-counts',
    route((req) => {
      const q = req.query as Record<string, unknown>
      return listStockCounts(ctxOf(req), {
        status: queryString(q.status),
        productId: queryString(q.productId),
        rack: queryString(q.rack),
        ...limitOffset(req),
      })
    }),
  )

  router.post(
    '/stock-counts',
    writeRoute((req) => {
      const input = parse(StockCountCreateInput, req.body)
      return createStockCount(ctxOf(req), input)
    }),
  )

  router.get(
    '/stock-counts/:id',
    route((req) => getStockCount(ctxOf(req), param(req, 'id'))),
  )

  router.patch(
    '/stock-counts/:id/lines',
    writeRoute((req) => {
      const body = parse(CountLinesPatchInput, req.body)
      let entries: Array<{ lineId?: string; lotId?: string; observedBase: number; note?: string | null }>
      if (body.lines) {
        entries = body.lines
      } else {
        if (body.observedBase === undefined) throw badRequest('VALIDATION_ERROR', 'Provide either lines[] or lineId/lotId with observedBase')
        entries = [{ lineId: body.lineId, lotId: body.lotId, observedBase: body.observedBase, note: body.note }]
      }
      return updateStockCountLines(ctxOf(req), param(req, 'id'), entries)
    }),
  )

  router.patch(
    '/stock-counts/:id/lines/:lineId',
    writeRoute((req) => {
      const body = parse(SingleCountLineInput, req.body)
      return updateStockCountLines(ctxOf(req), param(req, 'id'), [{ lineId: param(req, 'lineId'), observedBase: body.observedBase, note: body.note }])
    }),
  )

  router.post(
    '/stock-counts/:id/submit',
    writeRoute((req) => submitStockCount(ctxOf(req), param(req, 'id'))),
  )

  router.post(
    '/stock-counts/:id/approve',
    writeRoute((req) => {
      const body = parse(CountApproveInput, req.body ?? {})
      return approveStockCount(ctxOf(req), param(req, 'id'), { reason: body.reason ?? null })
    }),
  )

  // ---- Reservations ----
  router.get(
    '/reservations',
    route((req) => {
      const q = req.query as Record<string, unknown>
      return listReservations(ctxOf(req), {
        status: queryString(q.status),
        lotId: queryString(q.lotId),
        productId: queryString(q.productId),
        sourceType: queryString(q.sourceType),
        sourceId: queryString(q.sourceId),
        ...limitOffset(req),
      })
    }),
  )

  router.post(
    '/reservations',
    writeRoute((req) => {
      const input = parse(ReservationCreateInput, req.body)
      return createReservation(ctxOf(req), input)
    }),
  )

  // Explicit expiry sweep (CRM-02). Reads also sweep lazily; this endpoint lets
  // a counter/supervisor role release elapsed holds immediately.
  router.post(
    '/reservations/expire',
    writeRoute((req) => {
      const body = parse(z.object({ reason: z.string().max(300).nullable().optional() }), req.body ?? {})
      return sweepReservations(ctxOf(req), { reason: body.reason ?? null })
    }),
  )

  router.get(
    '/reservations/:id',
    route((req) => getReservation(ctxOf(req), param(req, 'id'))),
  )

  router.post(
    '/reservations/:id/release',
    writeRoute((req) => {
      const body = parse(ReservationReleaseInput, req.body ?? {})
      return releaseReservation(ctxOf(req), param(req, 'id'), { reason: body.reason ?? null })
    }),
  )

  return router
}
