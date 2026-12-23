/**
 * ON-02 opening catalogue / parties / lots / balances import routes.
 *
 *   GET   /api/imports/templates                 purchase.import  (list downloadable local templates)
 *   GET   /api/imports/templates/:dataset       purchase.import  (?format=csv|xlsx download)
 *   GET   /api/imports                           purchase.import  (list staged/approved/cancelled batches)
 *   POST  /api/imports                           purchase.import  (stage CSV/XLSX files; no business posting)
 *   GET   /api/imports/:id                       purchase.import  (batch + live preview; preview never posts)
 *   PATCH /api/imports/:id/mapping               purchase.import  (map source IDs -> internal SKU/supplier/customer)
 *   POST  /api/imports/:id/approve               store.manage     (owner-only, required idempotencyKey, atomic)
 *   POST  /api/imports/:id/cancel                purchase.import  (cancel a staged batch; approved batches immutable)
 *
 * Preview is a dry-run and never persists stock/ledger/audit rows. Approval
 * applies all rows in one transaction through the domain services.
 */
import { Router, type Request } from 'express'
import { z } from 'zod'
import { requireAuth } from '../auth'
import { assertPermission } from '../context'
import { badRequest } from '../../shared/errors'
import { ctxOf, param, parse, queryString, route, writeRoute } from './helpers'
import {
  IMPORT_DATASETS,
  approveImportBatch,
  cancelImportBatch,
  createImportBatch,
  getImportBatch,
  isImportDataset,
  listImportBatches,
  listImportTemplates,
  renderImportTemplateCsv,
  renderImportTemplateXlsx,
  updateImportMapping,
} from '../services/imports'

const DatasetEnum = z.enum(IMPORT_DATASETS)

const CreateBatchSchema = z.object({
  files: z
    .array(
      z.object({
        dataset: DatasetEnum,
        filename: z.string().min(1).max(200),
        contentBase64: z.string().min(1).max(8_000_000),
        columnMap: z.record(z.string(), z.string().max(120)).optional(),
      }),
    )
    .min(1)
    .max(10),
  sourceLabel: z.string().max(120).nullable().optional(),
  notes: z.string().max(1000).nullable().optional(),
})

const MappingSchema = z.object({
  mapping: z
    .object({
      products: z.record(z.string(), z.string().nullable()).optional(),
      suppliers: z.record(z.string(), z.string().nullable()).optional(),
      customers: z.record(z.string(), z.string().nullable()).optional(),
    })
    .optional(),
})

const ApproveSchema = z.object({
  idempotencyKey: z.string().min(1).max(200).optional(),
})

const CancelSchema = z.object({
  reason: z.string().max(500).nullable().optional(),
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

export function importsRouter(): Router {
  const router = Router()
  router.use(requireAuth)

  // Static template routes must be registered before /imports/:id.
  router.get(
    '/imports/templates',
    route((req) => {
      assertPermission(ctxOf(req), 'purchase.import')
      return listImportTemplates()
    }),
  )

  router.get(
    '/imports/templates/:dataset',
    route((req, res) => {
      assertPermission(ctxOf(req), 'purchase.import')
      const dataset = param(req, 'dataset')
      if (!isImportDataset(dataset)) throw badRequest('INVALID_DATASET', `dataset must be one of: ${IMPORT_DATASETS.join(', ')}`, { dataset })
      const format = (queryString(req.query.format) ?? 'csv').toLowerCase()
      res.setHeader('Cache-Control', 'no-store')
      if (format === 'csv') {
        res.setHeader('Content-Type', 'text/csv; charset=utf-8')
        res.setHeader('Content-Disposition', `attachment; filename="${dataset === 'opening_lots' ? 'opening-import-lots' : dataset === 'opening_balances' ? 'opening-import-balances' : `opening-import-${dataset}`}.csv"`)
        res.send(renderImportTemplateCsv(dataset))
        return
      }
      if (format === 'xlsx') {
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
        res.setHeader('Content-Disposition', `attachment; filename="${dataset === 'opening_lots' ? 'opening-import-lots' : dataset === 'opening_balances' ? 'opening-import-balances' : `opening-import-${dataset}`}.xlsx"`)
        res.send(renderImportTemplateXlsx(dataset))
        return
      }
      throw badRequest('INVALID_TEMPLATE_FORMAT', 'format must be csv or xlsx', { format })
    }),
  )

  router.get(
    '/imports',
    route((req) => {
      const q = req.query as Record<string, unknown>
      return listImportBatches(ctxOf(req), { status: queryString(q.status), ...limitOffset(req) })
    }),
  )

  router.post(
    '/imports',
    writeRoute((req) => {
      const input = parse(CreateBatchSchema, req.body ?? {})
      return createImportBatch(ctxOf(req), input)
    }, { fileTempStore: true }),
  )

  router.get(
    '/imports/:id',
    route((req) => getImportBatch(ctxOf(req), param(req, 'id'))),
  )

  router.patch(
    '/imports/:id/mapping',
    writeRoute((req) => {
      const input = parse(MappingSchema, req.body ?? {})
      return updateImportMapping(ctxOf(req), param(req, 'id'), input)
    }),
  )

  router.post(
    '/imports/:id/approve',
    writeRoute((req) => {
      const body = parse(ApproveSchema, req.body ?? {})
      const key = body.idempotencyKey ?? req.header('idempotency-key') ?? undefined
      return approveImportBatch(ctxOf(req), param(req, 'id'), key)
    }),
  )

  router.post(
    '/imports/:id/cancel',
    writeRoute((req) => {
      const body = parse(CancelSchema, req.body ?? {})
      return cancelImportBatch(ctxOf(req), param(req, 'id'), { reason: body.reason ?? null })
    }),
  )

  return router
}
