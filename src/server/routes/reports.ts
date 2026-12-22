import { Router, type Response } from 'express'
import { ctxOf, queryString, route } from './helpers'
import { requireAuth } from '../auth'
import { badRequest } from '../../shared/errors'
import {
  abcReport,
  auditReport,
  claimsDrillDown,
  dashboardReport,
  expiryActionsDrillDown,
  inventoryReport,
  profitReport,
  salesReport,
  shortagesDrillDown,
  taxReport,
  tenderDrillDown,
  type CsvExportResult,
} from '../services/reports'

function optionalInt(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const n = Number(value)
  if (!Number.isFinite(n)) throw badRequest('VALIDATION_ERROR', 'limit/offset must be numbers')
  return Math.trunc(n)
}

function formatQuery(q: Record<string, unknown>): 'json' | 'csv' {
  const raw = (queryString(q.format) ?? 'json').toLowerCase()
  if (raw !== 'json' && raw !== 'csv') throw badRequest('VALIDATION_ERROR', 'format must be json or csv')
  return raw
}

function sendResult(res: Response, result: Record<string, unknown> | CsvExportResult): void {
  if ('__csv' in result && result.__csv === true) {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8')
    res.setHeader('Content-Disposition', `attachment; filename="${result.filename}"`)
    res.setHeader('X-Report-Row-Count', String(result.rowCount))
    res.send(result.csv)
    return
  }
  res.json(result)
}

export function reportsRouter(): Router {
  const router = Router()

  router.get(
    '/reports/dashboard',
    requireAuth,
    route((req, res) => {
      const q = req.query as Record<string, unknown>
      sendResult(res, dashboardReport(ctxOf(req), { date: queryString(q.date) }))
    }),
  )

  router.get(
    '/reports/inventory',
    requireAuth,
    route((req, res) => {
      const q = req.query as Record<string, unknown>
      sendResult(
        res,
        inventoryReport(ctxOf(req), {
          asOf: queryString(q.asOf),
          productId: queryString(q.productId),
          supplierId: queryString(q.supplierId),
          rack: queryString(q.rack),
          status: queryString(q.status),
          expiryBucket: queryString(q.expiryBucket),
          format: formatQuery(q),
          limit: optionalInt(q.limit),
          offset: optionalInt(q.offset),
        }),
      )
    }),
  )

  router.get(
    '/reports/sales',
    requireAuth,
    route((req, res) => {
      const q = req.query as Record<string, unknown>
      sendResult(res, salesReport(ctxOf(req), { from: queryString(q.from), to: queryString(q.to) }))
    }),
  )

  router.get(
    '/reports/tax',
    requireAuth,
    route((req, res) => {
      const q = req.query as Record<string, unknown>
      sendResult(res, taxReport(ctxOf(req), { from: queryString(q.from), to: queryString(q.to), format: formatQuery(q) }))
    }),
  )

  router.get(
    '/reports/profit',
    requireAuth,
    route((req, res) => {
      const q = req.query as Record<string, unknown>
      sendResult(res, profitReport(ctxOf(req), { from: queryString(q.from), to: queryString(q.to), format: formatQuery(q) }))
    }),
  )

  router.get(
    '/reports/audit',
    requireAuth,
    route((req, res) => {
      const q = req.query as Record<string, unknown>
      sendResult(
        res,
        auditReport(ctxOf(req), {
          from: queryString(q.from),
          to: queryString(q.to),
          actorUserId: queryString(q.actorUserId),
          action: queryString(q.action),
          format: formatQuery(q),
          limit: optionalInt(q.limit),
          offset: optionalInt(q.offset),
        }),
      )
    }),
  )

  router.get(
    '/reports/tenders',
    requireAuth,
    route((req, res) => {
      const q = req.query as Record<string, unknown>
      sendResult(
        res,
        tenderDrillDown(ctxOf(req), {
          date: queryString(q.date),
          status: queryString(q.status),
          modes: queryString(q.modes),
          limit: optionalInt(q.limit),
          offset: optionalInt(q.offset),
        }),
      )
    }),
  )

  router.get(
    '/reports/shortages',
    requireAuth,
    route((req, res) => {
      const q = req.query as Record<string, unknown>
      sendResult(
        res,
        shortagesDrillDown(ctxOf(req), {
          status: queryString(q.status),
          limit: optionalInt(q.limit),
          offset: optionalInt(q.offset),
        }),
      )
    }),
  )

  router.get(
    '/reports/expiry-actions',
    requireAuth,
    route((req, res) => {
      const q = req.query as Record<string, unknown>
      sendResult(
        res,
        expiryActionsDrillDown(ctxOf(req), {
          asOf: queryString(q.asOf),
          bucket: queryString(q.bucket),
          limit: optionalInt(q.limit),
          offset: optionalInt(q.offset),
        }),
      )
    }),
  )

  router.get(
    '/reports/claims',
    requireAuth,
    route((req, res) => {
      const q = req.query as Record<string, unknown>
      sendResult(
        res,
        claimsDrillDown(ctxOf(req), {
          status: queryString(q.status),
          limit: optionalInt(q.limit),
          offset: optionalInt(q.offset),
        }),
      )
    }),
  )

  router.get(
    '/reports/abc',
    requireAuth,
    route((req, res) => {
      const q = req.query as Record<string, unknown>
      const by = queryString(q.by)
      if (by !== undefined && by !== 'value' && by !== 'qty' && by !== 'cogs') throw badRequest('VALIDATION_ERROR', 'by must be value, qty or cogs')
      sendResult(
        res,
        abcReport(ctxOf(req), {
          from: queryString(q.from),
          to: queryString(q.to),
          by,
          aThresholdBp: optionalInt(q.aThresholdBp),
          bThresholdBp: optionalInt(q.bThresholdBp),
        }),
      )
    }),
  )

  return router
}
