/**
 * ON-03 guided legacy ERP migration routes.
 *
 *   GET   /api/migrations/presets                    purchase.import  (synthetic source presets + canonical fields)
 *   POST  /api/migrations/inspect                    purchase.import  (detect source headers + suggested per-file mapping; no persistence)
 *   GET   /api/migrations                            purchase.import  (list migration runs)
 *   POST  /api/migrations                            purchase.import  (stage source files + preset/mapping → dry-run migration)
 *   GET   /api/migrations/:id                        purchase.import  (migration + ON-02 preview + reconciliation + draft/approved report)
 *   PATCH /api/migrations/:id/mapping                purchase.import  (map unmatched source IDs → existing SKU/supplier/customer)
 *   PATCH /api/migrations/:id/reconciliation         purchase.import  (as-of date, expected totals, explicit discrepancy resolutions)
 *   POST  /api/migrations/:id/backup                 backup.manage    (required pre-migration encrypted backup; owner)
 *   POST  /api/migrations/:id/approve                store.manage     (owner-only atomic cutover; required idempotencyKey)
 *   POST  /api/migrations/:id/cancel                 purchase.import  (cancel staged migration; approved cutover immutable)
 *   GET   /api/migrations/:id/report?format=json|csv purchase.import  (draft or approved cutover report download)
 *
 * ON-04 (#145) PKS backup read-only preflight + reconciled dry run (owner/accountant; no posting):
 *   POST  /api/migrations/pks/preflight                 owner/accountant (store.manage|report.audit)  read-only preflight; no persistence
 *   POST  /api/migrations/pks/dry-run                   store.manage       stage ON-03 migration via normal createMigration; never posts
 *   GET   /api/migrations/:id/pks-preflight             owner/accountant   local summary + local-only exception drilldown + review
 *   POST  /api/migrations/:id/pks-preflight/review      owner/accountant   record owner/accountant review acknowledgement (no posting)
 *   GET   /api/migrations/:id/pks-preflight/report      owner/accountant   sanitized aggregate reconciliation report (json|md)
 *
 * Preview/reconciliation is a dry run: nothing posts until owner approval.
 */
import { Router, type Request } from 'express'
import { z } from 'zod'
import { requireAuth } from '../auth'
import { assertPermission } from '../context'
import { badRequest } from '../../shared/errors'
import { ctxOf, param, parse, queryString, route, writeRoute } from './helpers'
import { IMPORT_DATASETS } from '../services/imports'
import {
  approveMigration,
  cancelMigration,
  createMigration,
  createPreMigrationBackup,
  getMigration,
  inspectMigrationSources,
  listMigrationPresets,
  listMigrations,
  renderMigrationReportCsv,
  updateMigrationMapping,
  updateMigrationReconciliation,
} from '../services/erp-migration'
import {
  dryRunPksBackup,
  getPksPreflight,
  getPksReportSummary,
  preflightPksBackup,
  renderPksReportMarkdown,
  reviewPksPreflight,
} from '../services/pks-migration'

const DatasetEnum = z.enum(IMPORT_DATASETS)

const SourceFileSchema = z.object({
  dataset: DatasetEnum,
  filename: z.string().min(1).max(200),
  contentBase64: z.string().min(1).max(8_000_000),
  columnMap: z.record(z.string(), z.string().max(120)).nullable().optional(),
})

const InspectSchema = z.object({
  presetId: z.string().max(80).nullable().optional(),
  files: z.array(SourceFileSchema).min(1).max(10),
})

const CreateSchema = z.object({
  presetId: z.string().max(80).nullable().optional(),
  files: z.array(SourceFileSchema).min(1).max(10),
  asOfDate: z.string().max(10).nullable().optional(),
  sourceLabel: z.string().max(120).nullable().optional(),
  notes: z.string().max(1000).nullable().optional(),
  expected: z.record(z.string(), z.unknown()).nullable().optional(),
  resolutions: z.record(z.string(), z.unknown()).nullable().optional(),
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

const ReconciliationSchema = z.object({
  asOfDate: z.string().max(10).nullable().optional(),
  expected: z.record(z.string(), z.unknown()).nullable().optional(),
  resolutions: z.record(z.string(), z.unknown()).nullable().optional(),
})

const BackupSchema = z.object({
  passphrase: z.string().min(1).max(200).nullable().optional(),
})

const ApproveSchema = z.object({
  idempotencyKey: z.string().min(1).max(200).optional(),
})

const CancelSchema = z.object({
  reason: z.string().max(500).nullable().optional(),
})

const PksSourceSchema = z.object({
  sourcePath: z.string().min(1).max(4096),
})

const PksDryRunSchema = z.object({
  sourcePath: z.string().min(1).max(4096),
  asOfDate: z.string().max(10).nullable().optional(),
})

const PksReviewSchema = z.object({
  note: z.string().max(1000).nullable().optional(),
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

export function migrationsRouter(): Router {
  const router = Router()
  router.use(requireAuth)

  router.get(
    '/migrations/presets',
    route((req) => {
      assertPermission(ctxOf(req), 'purchase.import')
      return listMigrationPresets()
    }),
  )

  // ---- ON-04 (#145) PKS backup read-only preflight / reconciled dry run ----
  router.post(
    '/migrations/pks/preflight',
    writeRoute((req) => preflightPksBackup(ctxOf(req), parse(PksSourceSchema, req.body ?? {}))),
  )

  router.post(
    '/migrations/pks/dry-run',
    writeRoute((req) => dryRunPksBackup(ctxOf(req), parse(PksDryRunSchema, req.body ?? {}))),
  )

  router.post(
    '/migrations/inspect',
    writeRoute((req) => {
      const input = parse(InspectSchema, req.body ?? {})
      return inspectMigrationSources(ctxOf(req), input as Parameters<typeof inspectMigrationSources>[1])
    }),
  )

  router.get(
    '/migrations',
    route((req) => {
      const q = req.query as Record<string, unknown>
      return listMigrations(ctxOf(req), { status: queryString(q.status), ...limitOffset(req) })
    }),
  )

  router.post(
    '/migrations',
    writeRoute((req) => {
      const input = parse(CreateSchema, req.body ?? {})
      return createMigration(ctxOf(req), input as Parameters<typeof createMigration>[1])
    }),
  )

  router.get(
    '/migrations/:id',
    route((req) => getMigration(ctxOf(req), param(req, 'id'))),
  )

  router.patch(
    '/migrations/:id/mapping',
    writeRoute((req) => {
      const input = parse(MappingSchema, req.body ?? {})
      return updateMigrationMapping(ctxOf(req), param(req, 'id'), input)
    }),
  )

  router.patch(
    '/migrations/:id/reconciliation',
    writeRoute((req) => {
      const input = parse(ReconciliationSchema, req.body ?? {})
      return updateMigrationReconciliation(ctxOf(req), param(req, 'id'), input)
    }),
  )

  router.post(
    '/migrations/:id/backup',
    // Not wrapped in writeRoute: the encrypted backup snapshot uses VACUUM INTO
    // and must run outside a transaction; the service records the reference in
    // its own short transaction.
    route((req) => {
      const input = parse(BackupSchema, req.body ?? {})
      return createPreMigrationBackup(ctxOf(req), param(req, 'id'), input)
    }),
  )

  router.post(
    '/migrations/:id/approve',
    writeRoute((req) => {
      const body = parse(ApproveSchema, req.body ?? {})
      const key = body.idempotencyKey ?? req.header('idempotency-key') ?? undefined
      return approveMigration(ctxOf(req), param(req, 'id'), key)
    }),
  )

  router.post(
    '/migrations/:id/cancel',
    writeRoute((req) => {
      const body = parse(CancelSchema, req.body ?? {})
      return cancelMigration(ctxOf(req), param(req, 'id'), { reason: body.reason ?? null })
    }),
  )

  router.get(
    '/migrations/:id/pks-preflight',
    route((req) => getPksPreflight(ctxOf(req), param(req, 'id'))),
  )

  router.post(
    '/migrations/:id/pks-preflight/review',
    writeRoute((req) => reviewPksPreflight(ctxOf(req), param(req, 'id'), parse(PksReviewSchema, req.body ?? {}))),
  )

  router.get(
    '/migrations/:id/pks-preflight/report',
    route((req, res) => {
      const ctx = ctxOf(req)
      const format = (queryString(req.query.format) ?? 'md').toLowerCase()
      if (format !== 'json' && format !== 'md') throw badRequest('INVALID_REPORT_FORMAT', 'format must be json or md', { format })
      const { summary } = getPksReportSummary(ctx, param(req, 'id'))
      res.setHeader('Cache-Control', 'no-store')
      if (format === 'json') {
        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        res.setHeader('Content-Disposition', `attachment; filename="pks-reconciliation-${param(req, 'id').slice(0, 8)}.json"`)
        res.send(JSON.stringify({ report: summary }, null, 2) + '\n')
        return
      }
      res.setHeader('Content-Type', 'text/markdown; charset=utf-8')
      res.setHeader('Content-Disposition', `attachment; filename="pks-reconciliation-${param(req, 'id').slice(0, 8)}.md"`)
      res.send(renderPksReportMarkdown(summary) + '\n')
    }),
  )

  router.get(
    '/migrations/:id/report',
    route((req, res) => {
      const ctx = ctxOf(req)
      const detail = getMigration(ctx, param(req, 'id'))
      if (!detail.report) throw badRequest('REPORT_NOT_AVAILABLE', 'No cutover report is available for this migration state')
      const format = (queryString(req.query.format) ?? 'json').toLowerCase()
      if (format === 'csv') {
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('Content-Type', 'text/csv; charset=utf-8')
        res.setHeader('Content-Disposition', `attachment; filename="migration-cutover-report-${detail.migration.id.slice(0, 8)}-${detail.report.status}.csv"`)
        res.send(renderMigrationReportCsv(detail.report))
        return
      }
      if (format !== 'json') throw badRequest('INVALID_REPORT_FORMAT', 'format must be json or csv', { format })
      return { report: detail.report }
    }),
  )

  return router
}
