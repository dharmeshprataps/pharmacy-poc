/**
 * Thin Express router for prescriptions, attachments and the Schedule H1
 * register. Permission checks live in the service boundary.
 */
import { Router } from 'express'
import { requireAuth } from '../auth'
import { ctxOf, param, parse, queryString, route, writeRoute } from './helpers'
import {
  createPrescription,
  getH1Register,
  getPrescription,
  getPrescriptionAttachment,
  listPrescriptions,
  prescriptionCreateSchema,
  prescriptionVerifySchema,
  verifyPrescription,
} from '../services/prescriptions'

function optionalNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  return Number(value)
}

export function prescriptionsRouter(): Router {
  const router = Router()

  router.get(
    '/prescriptions',
    requireAuth,
    route((req) => {
      const q = req.query as Record<string, unknown>
      return listPrescriptions(ctxOf(req), {
        status: queryString(q.status),
        from: queryString(q.from),
        to: queryString(q.to),
        q: queryString(q.q),
        limit: optionalNumber(q.limit),
        offset: optionalNumber(q.offset),
      })
    }),
  )

  router.post(
    '/prescriptions',
    requireAuth,
    writeRoute((req) => {
      const input = parse(prescriptionCreateSchema, req.body)
      return createPrescription(ctxOf(req), input)
    }),
  )

  router.get(
    '/prescriptions/:id',
    requireAuth,
    route((req) => getPrescription(ctxOf(req), param(req, 'id'))),
  )

  router.post(
    '/prescriptions/:id/verify',
    requireAuth,
    writeRoute((req) => {
      const input = parse(prescriptionVerifySchema, req.body ?? {})
      return verifyPrescription(ctxOf(req), param(req, 'id'), input)
    }),
  )

  // Reading an attachment writes an audit event, so it runs in a write unit.
  router.get(
    '/prescriptions/:id/attachment',
    requireAuth,
    writeRoute((req) => getPrescriptionAttachment(ctxOf(req), param(req, 'id'))),
  )

  // H1 register read/export writes an audit event; CSV requires rx.export.
  router.get(
    '/h1-register',
    requireAuth,
    writeRoute((req, res) => {
      const q = req.query as Record<string, unknown>
      const result = getH1Register(ctxOf(req), {
        from: queryString(q.from),
        to: queryString(q.to),
        format: queryString(q.format),
      })
      if (result.format === 'csv') {
        const suffix = `${result.from ? `-from-${result.from}` : ''}${result.to ? `-to-${result.to}` : ''}`
        res
          .type('text/csv; charset=utf-8')
          .set('Content-Disposition', `attachment; filename="h1-register${suffix}.csv"`)
          .send(result.csv)
        return undefined
      }
      return result
    }),
  )

  return router
}
