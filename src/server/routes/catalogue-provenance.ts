/**
 * MD-05 — verified catalogue provenance, versioned updates and reviewer workflow.
 *
 *   GET  /api/catalogue/provenance                     overview: last verified date, batches, pending reviews
 *   GET  /api/catalogue/provenance/batches             import/package history (rejected rows retained)
 *   GET  /api/catalogue/provenance/batches/:id         batch detail + rejected rows + review items
 *   POST /api/catalogue/provenance/import              owner: authorised versioned JSON catalogue feed
 *   POST /api/catalogue/provenance/import-package      owner: signed .phup catalogue package (Ed25519 trust anchors)
 *   GET  /api/catalogue/provenance/reviews             reviewer queue (pharmacist/owner; catalog.classification.manage)
 *   POST /api/catalogue/provenance/reviews/:id/approve reviewer decision (optional verified source)
 *   POST /api/catalogue/provenance/reviews/:id/reject  reviewer rejection (reason required)
 *   GET  /api/products/:id/provenance                  per-field provenance + version list + last verified date
 *   GET  /api/products/:id/versions                    version summaries
 *   GET  /api/products/:id/versions/:version           snapshot + diff (vs previous or ?compareTo=)
 *   POST /api/products/:id/versions/:version/rollback  owner: restore an old snapshot as a NEW version
 *
 * Permissions are enforced at the service boundary (catalog.read / catalog.manage /
 * catalog.classification.manage); mutations carry the standard session CSRF token.
 */
import { Router, type Request } from 'express'
import { z } from 'zod'
import { requireAuth } from '../auth'
import { ctxOf, param, parse, queryString, route, writeRoute } from './helpers'
import {
  approveCatalogueReview,
  getCatalogueBatch,
  getCatalogueProvenanceOverview,
  getProductProvenance,
  getProductVersion,
  importCatalogueFeed,
  importSignedCataloguePackage,
  listCatalogueBatches,
  listCatalogueReviews,
  listProductVersions,
  rejectCatalogueReview,
  rollbackProductVersion,
} from '../services/catalogue-provenance'
import type { UpdateTrustAnchor } from '../services/update-trust'

const sourceSchema = z
  .object({
    label: z.string().max(160).optional(),
    ref: z.string().max(160).nullable().optional(),
    version: z.string().max(40).optional(),
    verified: z.boolean().optional(),
    verifiedAt: z.string().nullable().optional(),
  })
  .strict()

const ImportInput = z
  .object({
    source: sourceSchema.optional(),
    rows: z.array(z.unknown()).min(1).max(500),
    note: z.string().max(500).nullable().optional(),
  })
  .strict()

const ImportPackageInput = z.object({ packagePath: z.string().min(1).max(1000) }).strict()
const ApproveInput = z
  .object({
    note: z.string().max(1000).nullable().optional(),
    classificationVerified: z.boolean().optional(),
    source: z.string().max(160).nullable().optional(),
    verifiedAt: z.string().nullable().optional(),
  })
  .strict()
const RejectInput = z.object({ reason: z.string().min(1).max(1000) }).strict()
const RollbackInput = z.object({ reason: z.string().min(1).max(1000) }).strict()

function intParam(req: Request, name: string): number {
  const raw = param(req, name)
  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`Invalid ${name}`)
  return parsed
}

export function catalogueProvenanceRouter(options: { trustAnchors?: readonly UpdateTrustAnchor[] } = {}): Router {
  const router = Router()

  router.get(
    '/catalogue/provenance',
    requireAuth,
    route((req) => getCatalogueProvenanceOverview(ctxOf(req))),
  )
  router.get(
    '/catalogue/provenance/batches',
    requireAuth,
    route((req) => listCatalogueBatches(ctxOf(req), { limit: Number(queryString(req.query.limit) ?? 20) })),
  )
  router.get(
    '/catalogue/provenance/batches/:id',
    requireAuth,
    route((req) => getCatalogueBatch(ctxOf(req), param(req, 'id'))),
  )
  router.post(
    '/catalogue/provenance/import',
    requireAuth,
    writeRoute((req) => importCatalogueFeed(ctxOf(req), parse(ImportInput, req.body))),
  )
  router.post(
    '/catalogue/provenance/import-package',
    requireAuth,
    writeRoute((req) => importSignedCataloguePackage(ctxOf(req), parse(ImportPackageInput, req.body), { trustAnchors: options.trustAnchors })),
  )
  router.get(
    '/catalogue/provenance/reviews',
    requireAuth,
    route((req) =>
      listCatalogueReviews(ctxOf(req), {
        status: queryString(req.query.status),
        batchId: queryString(req.query.batchId),
        limit: Number(queryString(req.query.limit) ?? 100),
      }),
    ),
  )
  router.post(
    '/catalogue/provenance/reviews/:id/approve',
    requireAuth,
    writeRoute((req) => approveCatalogueReview(ctxOf(req), param(req, 'id'), parse(ApproveInput, req.body ?? {}))),
  )
  router.post(
    '/catalogue/provenance/reviews/:id/reject',
    requireAuth,
    writeRoute((req) => rejectCatalogueReview(ctxOf(req), param(req, 'id'), parse(RejectInput, req.body ?? {}))),
  )

  router.get(
    '/products/:id/provenance',
    requireAuth,
    route((req) => getProductProvenance(ctxOf(req), param(req, 'id'))),
  )
  router.get(
    '/products/:id/versions',
    requireAuth,
    route((req) => listProductVersions(ctxOf(req), param(req, 'id'))),
  )
  router.get(
    '/products/:id/versions/:version',
    requireAuth,
    route((req) => {
      const compare = queryString(req.query.compareTo)
      return getProductVersion(ctxOf(req), param(req, 'id'), intParam(req, 'version'), compare ? Number(compare) : undefined)
    }),
  )
  router.post(
    '/products/:id/versions/:version/rollback',
    requireAuth,
    writeRoute((req) => rollbackProductVersion(ctxOf(req), param(req, 'id'), intParam(req, 'version'), parse(RollbackInput, req.body ?? {}))),
  )

  return router
}
