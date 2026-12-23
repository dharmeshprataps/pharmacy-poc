import { Router, type Response } from 'express'
import { ctxOf, param, queryString, route } from './helpers'
import { requireAuth } from '../auth'
import { badRequest } from '../../shared/errors'
import {
  abcReport,
  auditReport,
  dashboardReport,
  inventoryReport,
  profitReport,
  salesReport,
  taxReport,
  tenderDrillDown,
  type CsvExportResult,
} from '../services/reports'
import { expiryExposureClaimDetail, expiryExposureLotDetail, expiryExposureReport } from '../services/expiry-exposure'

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
  if ('__xlsx' in result && result.__xlsx === true) {
    const workbook = result as unknown as { filename: string; buffer: Buffer; rowCount: number }
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    res.setHeader('Content-Disposition', `attachment; filename="${workbook.filename}"`)
    res.setHeader('X-Report-Row-Count', String(workbook.rowCount))
    res.send(workbook.buffer)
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
    '/reports/expiry-exposure',
    requireAuth,
    route((req, res) => {
      const q = req.query as Record<string, unknown>
      sendResult(
        res,
        expiryExposureReport(ctxOf(req), {
          asOf: queryString(q.asOf),
          window: queryString(q.window),
          supplierId: queryString(q.supplierId),
          rack: queryString(q.rack),
          ownerId: queryString(q.ownerId),
          productId: queryString(q.productId),
          expiryBucket: queryString(q.expiryBucket),
          overdueAfterDays: optionalInt(q.overdueAfterDays),
          trendPoints: optionalInt(q.trendPoints),
          format: (queryString(q.format) ?? 'json').toLowerCase(), // json | csv | xlsx (validated in the service)
          view: queryString(q.view),
        }),
      )
    }),
  )

  router.get(
    '/reports/expiry-exposure/lots/:lotId',
    requireAuth,
    route((req) => {
      const q = req.query as Record<string, unknown>
      return expiryExposureLotDetail(ctxOf(req), param(req, 'lotId'), { asOf: queryString(q.asOf) })
    }),
  )

  router.get(
    '/reports/expiry-exposure/claims/:returnId',
    requireAuth,
    route((req) => {
      const q = req.query as Record<string, unknown>
      return expiryExposureClaimDetail(ctxOf(req), param(req, 'returnId'), { asOf: queryString(q.asOf), overdueAfterDays: optionalInt(q.overdueAfterDays) })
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
