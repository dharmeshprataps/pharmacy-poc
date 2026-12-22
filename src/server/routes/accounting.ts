import { Router, type Response } from 'express'
import { z } from 'zod'
import { ctxOf, param, parse, queryString, route, writeRoute } from './helpers'
import { requireAuth } from '../auth'
import { badRequest } from '../../shared/errors'
import {
  ACCOUNTS,
  accountingOverview,
  closePeriod,
  exportAccounting,
  listAccountingPeriods,
  listExpenseMappings,
  listJournals,
  postJournals,
  reopenPeriod,
  resetExpenseMapping,
  setExpenseMapping,
  trialBalanceReport,
} from '../services/accounting'

const PostJournalsInput = z.object({
  asOf: z.string().optional(),
})

const MappingInput = z.object({
  category: z.string().trim().min(1).max(80),
  accountCode: z.string().trim().min(1).max(16),
})

function optionalInt(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const n = Number(value)
  if (!Number.isFinite(n)) throw badRequest('VALIDATION_ERROR', 'limit/offset must be numbers')
  return Math.trunc(n)
}

function csvFormat(q: Record<string, unknown>): 'json' | 'csv' {
  const raw = (queryString(q.format) ?? 'json').toLowerCase()
  if (raw !== 'json' && raw !== 'csv') throw badRequest('VALIDATION_ERROR', 'format must be json or csv')
  return raw
}

function sendAccountingResult(res: Response, result: Record<string, unknown>): void {
  if ('__csv' in result && result.__csv === true) {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8')
    res.setHeader('Content-Disposition', `attachment; filename="${String(result.filename)}"`)
    res.setHeader('X-Accounting-Row-Count', String(result.rowCount))
    res.send(result.csv)
    return
  }
  if ('__xlsx' in result && result.__xlsx === true) {
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    res.setHeader('Content-Disposition', `attachment; filename="${String(result.filename)}"`)
    res.setHeader('X-Accounting-Row-Count', String(result.rowCount))
    res.send(Buffer.from(result.buffer as Uint8Array))
    return
  }
  res.json(result)
}

export function accountingRouter(): Router {
  const router = Router()

  router.get(
    '/accounting/overview',
    requireAuth,
    route((req) => {
      const q = req.query as Record<string, unknown>
      return accountingOverview(ctxOf(req), { asOf: queryString(q.asOf), period: queryString(q.period) })
    }),
  )

  router.get(
    '/accounting/accounts',
    requireAuth,
    route((req) => {
      const ctx = ctxOf(req)
      const mappings = listExpenseMappings(ctx)
      return {
        chartOfAccounts: ACCOUNTS,
        mappings: mappings.mappings,
        mappingAccounts: mappings.expenseAccounts,
        storeOverrides: mappings.storeOverrides,
        definitions: {
          chart: 'Fixed POC chart of accounts; account types: asset, liability, equity, income, expense.',
          mappings: 'Expense categories resolve to operating expense accounts 5100–5195 via built-in defaults plus per-store overrides (expense_category_mappings). Unmapped categories block journal completeness/export until mapped.',
        },
      }
    }),
  )

  router.get(
    '/accounting/journals',
    requireAuth,
    route((req) => {
      const q = req.query as Record<string, unknown>
      return listJournals(ctxOf(req), {
        from: queryString(q.from),
        to: queryString(q.to),
        period: queryString(q.period),
        sourceType: queryString(q.sourceType),
        accountCode: queryString(q.accountCode),
        limit: optionalInt(q.limit),
        offset: optionalInt(q.offset),
      })
    }),
  )

  router.get(
    '/accounting/trial-balance',
    requireAuth,
    route((req, res) => {
      const q = req.query as Record<string, unknown>
      sendAccountingResult(
        res,
        trialBalanceReport(ctxOf(req), { asOf: queryString(q.asOf), period: queryString(q.period), format: csvFormat(q) }) as Record<string, unknown>,
      )
    }),
  )

  router.get(
    '/accounting/periods',
    requireAuth,
    route((req) => listAccountingPeriods(ctxOf(req))),
  )

  router.post(
    '/accounting/post',
    requireAuth,
    writeRoute((req) => postJournals(ctxOf(req), parse(PostJournalsInput, req.body ?? {}))),
  )

  router.put(
    '/accounting/mappings',
    requireAuth,
    writeRoute((req) => setExpenseMapping(ctxOf(req), parse(MappingInput, req.body ?? {}))),
  )

  router.delete(
    '/accounting/mappings/:category',
    requireAuth,
    writeRoute((req) => resetExpenseMapping(ctxOf(req), param(req, 'category'))),
  )

  router.post(
    '/accounting/periods/:period/close',
    requireAuth,
    writeRoute((req) => closePeriod(ctxOf(req), param(req, 'period'))),
  )

  router.post(
    '/accounting/periods/:period/reopen',
    requireAuth,
    writeRoute((req) => reopenPeriod(ctxOf(req), param(req, 'period'))),
  )

  router.get(
    '/accounting/export',
    requireAuth,
    route((req, res) => {
      const q = req.query as Record<string, unknown>
      const formatRaw = (queryString(q.format) ?? 'xlsx').toLowerCase()
      if (!['csv', 'xlsx', 'json'].includes(formatRaw)) throw badRequest('VALIDATION_ERROR', 'format must be csv, xlsx or json')
      const reportRaw = (queryString(q.report) ?? 'journals').toLowerCase()
      if (!['journals', 'trial-balance'].includes(reportRaw)) throw badRequest('VALIDATION_ERROR', 'report must be journals or trial-balance')
      sendAccountingResult(
        res,
        exportAccounting(ctxOf(req), {
          asOf: queryString(q.asOf),
          period: queryString(q.period),
          format: formatRaw as 'csv' | 'xlsx' | 'json',
          report: reportRaw as 'journals' | 'trial-balance',
        }) as unknown as Record<string, unknown>,
      )
    }),
  )

  return router
}
