/**
 * INV-08 cold-storage routes: storage locations, temperature logs (manual,
 * bulk sensor import, corrections), excursion review/disposition and lot to
 * location assignment. Mounted at /api after the inventory router.
 *
 * Validation lives here (Zod) and in the service; permissions and atomicity are
 * enforced at the service boundary. Reads require inventory.read; logging and
 * location config require inventory.temperature.manage; excursion review /
 * disposition requires inventory.temperature.review.
 */
import { Router, type Request } from 'express'
import { z } from 'zod'
import { requireAuth } from '../auth'
import { ctxOf, param, parse, queryString, route, writeRoute } from './helpers'
import {
  assignLotStorageLocation,
  correctTemperatureLog,
  createStorageLocation,
  disposeTemperatureExcursionLot,
  getStorageLocation,
  getTemperatureExcursion,
  getTemperatureLog,
  importTemperatureLogs,
  listStorageLocations,
  listTemperatureExcursions,
  listTemperatureLogs,
  listTemperatureReviewOwners,
  recordTemperatureLog,
  resolveTemperatureExcursion,
  temperatureSummary,
  updateStorageLocation,
  updateTemperatureExcursion,
} from '../services/coldchain'

const LocationCreate = z.object({
  code: z.string().min(1).max(20),
  name: z.string().min(1).max(80),
  storageClass: z.string().min(1).max(40),
  minTempMilliC: z.number().int(),
  maxTempMilliC: z.number().int(),
  rack: z.string().max(40).nullable().optional(),
  notes: z.string().max(1000).nullable().optional(),
})

const LocationUpdate = z.object({
  name: z.string().min(1).max(80).optional(),
  storageClass: z.string().min(1).max(40).optional(),
  minTempMilliC: z.number().int().optional(),
  maxTempMilliC: z.number().int().optional(),
  rack: z.string().max(40).nullable().optional(),
  notes: z.string().max(1000).nullable().optional(),
  active: z.boolean().optional(),
})

const LotStorageLocation = z.object({
  storageLocationId: z.string().min(1).nullable(),
})

const LogReading = z.object({
  locationId: z.string().min(1).optional(),
  locationCode: z.string().min(1).max(20).optional(),
  observedAt: z.string().min(1).max(40),
  tempMilliC: z.number().int(),
  source: z.enum(['manual', 'sensor_import']).optional(),
  sensorId: z.string().min(1).max(80),
  notes: z.string().max(1000).nullable().optional(),
  externalRef: z.string().max(120).nullable().optional(),
})

const LogCreate = LogReading

const LogImport = z.object({
  readings: z.array(LogReading).min(1).max(500),
})

const LogCorrection = z.object({
  tempMilliC: z.number().int(),
  observedAt: z.string().min(1).max(40).optional(),
  sensorId: z.string().min(1).max(80).optional(),
  notes: z.string().max(1000).nullable().optional(),
  reason: z.string().min(1).max(500),
})

const ExcursionPatch = z.object({
  ownerUserId: z.string().min(1).nullable().optional(),
  note: z.string().max(1000).nullable().optional(),
})

const LotDisposition = z.object({
  disposition: z.enum(['released_saleable', 'disposed', 'supplier_return']),
  reason: z.string().min(1).max(500),
})

const ExcursionResolve = z.object({
  disposition: z.enum(['released_saleable', 'disposed', 'supplier_return', 'mixed', 'no_affected_lots']).optional(),
  reason: z.string().min(1).max(500),
})

function num(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const n = Number(value)
  return Number.isFinite(n) ? n : undefined
}

function activeFilter(req: Request): boolean | undefined {
  const raw = queryString((req.query as Record<string, unknown>).active)
  if (raw === 'true' || raw === '1') return true
  if (raw === 'false' || raw === '0') return false
  return undefined
}

export function coldchainRouter(): Router {
  const router = Router()

  // ---- Storage locations + lot assignment ----
  router.get(
    '/storage-locations',
    requireAuth,
    route((req) => {
      const q = req.query as Record<string, unknown>
      return listStorageLocations(ctxOf(req), {
        active: activeFilter(req),
        q: queryString(q.q),
        limit: num(q.limit),
        offset: num(q.offset),
      })
    }),
  )

  router.post(
    '/storage-locations',
    requireAuth,
    writeRoute((req) => createStorageLocation(ctxOf(req), parse(LocationCreate, req.body))),
  )

  router.get(
    '/storage-locations/:id',
    requireAuth,
    route((req) => getStorageLocation(ctxOf(req), param(req, 'id'))),
  )

  router.patch(
    '/storage-locations/:id',
    requireAuth,
    writeRoute((req) => updateStorageLocation(ctxOf(req), param(req, 'id'), parse(LocationUpdate, req.body))),
  )

  router.patch(
    '/inventory/lots/:id/storage-location',
    requireAuth,
    writeRoute((req) => {
      const input = parse(LotStorageLocation, req.body)
      return assignLotStorageLocation(ctxOf(req), param(req, 'id'), { storageLocationId: input.storageLocationId })
    }),
  )

  // ---- Temperature logs ----
  router.get(
    '/temperature-logs',
    requireAuth,
    route((req) => {
      const q = req.query as Record<string, unknown>
      return listTemperatureLogs(ctxOf(req), {
        locationId: queryString(q.locationId),
        status: queryString(q.status) as 'recorded' | 'superseded' | undefined,
        from: queryString(q.from),
        to: queryString(q.to),
        excursionOnly: q.excursionOnly === 'true' || q.excursionOnly === '1',
        limit: num(q.limit),
        offset: num(q.offset),
      })
    }),
  )

  router.post(
    '/temperature-logs',
    requireAuth,
    writeRoute((req) => recordTemperatureLog(ctxOf(req), parse(LogCreate, req.body))),
  )

  router.post(
    '/temperature-logs/import',
    requireAuth,
    writeRoute((req) => importTemperatureLogs(ctxOf(req), parse(LogImport, req.body))),
  )

  router.get(
    '/temperature-logs/:id',
    requireAuth,
    route((req) => getTemperatureLog(ctxOf(req), param(req, 'id'))),
  )

  router.post(
    '/temperature-logs/:id/correct',
    requireAuth,
    writeRoute((req) => correctTemperatureLog(ctxOf(req), param(req, 'id'), parse(LogCorrection, req.body))),
  )

  // ---- Excursions / review ----
  router.get(
    '/cold-chain/summary',
    requireAuth,
    route((req) => temperatureSummary(ctxOf(req))),
  )

  router.get(
    '/cold-chain/reviewers',
    requireAuth,
    route((req) => listTemperatureReviewOwners(ctxOf(req))),
  )

  router.get(
    '/temperature-excursions',
    requireAuth,
    route((req) => {
      const q = req.query as Record<string, unknown>
      return listTemperatureExcursions(ctxOf(req), {
        status: queryString(q.status) as 'pending_review' | 'resolved' | undefined,
        locationId: queryString(q.locationId),
        from: queryString(q.from),
        to: queryString(q.to),
        limit: num(q.limit),
        offset: num(q.offset),
      })
    }),
  )

  router.get(
    '/temperature-excursions/:id',
    requireAuth,
    route((req) => getTemperatureExcursion(ctxOf(req), param(req, 'id'))),
  )

  router.patch(
    '/temperature-excursions/:id',
    requireAuth,
    writeRoute((req) => updateTemperatureExcursion(ctxOf(req), param(req, 'id'), parse(ExcursionPatch, req.body ?? {}))),
  )

  router.post(
    '/temperature-excursions/:id/lots/:lotId/disposition',
    requireAuth,
    writeRoute((req) => {
      const input = parse(LotDisposition, req.body)
      return disposeTemperatureExcursionLot(ctxOf(req), param(req, 'id'), param(req, 'lotId'), input)
    }),
  )

  router.post(
    '/temperature-excursions/:id/resolve',
    requireAuth,
    writeRoute((req) => resolveTemperatureExcursion(ctxOf(req), param(req, 'id'), parse(ExcursionResolve, req.body))),
  )

  return router
}
