/**
 * Catalog, supplier and rack-adjacent read routes.
 * Mounted at /api by app.ts. Thin validation layer over services/catalog.ts
 * and services/suppliers.ts; permissions and store scope are enforced there.
 *
 * NOTE: GET /api/products/:id/purchase-history is owned by the purchasing
 * module (services/purchasing.ts) and is intentionally not mounted here.
 */
import { Router, type Request } from 'express'
import { z } from 'zod'
import { requireAuth } from '../auth'
import { ctxOf, param, parse, queryString, route, writeRoute } from './helpers'
import { badRequest } from '../../shared/errors'
import { ALIAS_KINDS, SCHEDULES, addProductAlias, archiveProduct, createProduct, createProductRule, deleteProductAlias, getCatalogStatus, getProductAvailability, getProductDetail, getStockPolicy, listProductAliases, listProductRules, resolveBarcode, searchProducts, updateProduct, updateStockPolicy } from '../services/catalog'
import { archiveSupplier, createSupplier, createSupplierProduct, deleteSupplierProduct, getSupplier, listSupplierProducts, listSuppliers, reactivateSupplier, updateSupplier, updateSupplierProduct } from '../services/suppliers'

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')

const UnitSchema = z.object({
  code: z.string().min(2).max(25),
  label: z.string().min(1).max(80),
  factorToBase: z.number().int().min(1),
  canSell: z.boolean(),
  canPurchase: z.boolean(),
  isDefaultSale: z.boolean().optional(),
  isDefaultPurchase: z.boolean().optional(),
})

const RuleSchema = z.object({
  effectiveFrom: isoDate.optional(),
  effectiveTo: isoDate.nullable().optional(),
  hsn: z.string().min(4).max(8),
  gstRateBp: z.number().int().min(0).max(10000),
  taxInclusive: z.boolean().optional(),
  schedule: z.enum(SCHEDULES),
  prescriptionRequired: z.boolean().optional(),
  classificationVerified: z.boolean().optional(),
  storageClass: z.string().max(60).nullable().optional(),
  source: z.string().max(160).nullable().optional(),
  verifiedAt: z.string().nullable().optional(),
})

const AliasInputSchema = z.union([
  z.string().min(1).max(120),
  z.object({ alias: z.string().min(1).max(120), kind: z.enum(ALIAS_KINDS).optional() }),
])

const ProductCreateSchema = z.object({
  skuCode: z.string().min(2).max(40),
  name: z.string().min(2).max(200),
  brand: z.string().max(120).nullable().optional(),
  genericName: z.string().max(200).nullable().optional(),
  composition: z.array(z.union([z.string().max(200), z.record(z.string(), z.unknown())])).max(50).optional(),
  strength: z.string().max(80).nullable().optional(),
  dosageForm: z.string().max(80).nullable().optional(),
  route: z.string().max(80).nullable().optional(),
  releaseType: z.string().max(80).nullable().optional(),
  manufacturer: z.string().max(160).nullable().optional(),
  packSizeBase: z.number().int().min(1).max(100000),
  packLabel: z.string().min(1).max(80),
  baseUnitLabel: z.string().min(1).max(40),
  boxesPerCase: z.number().int().min(1).max(1000).nullable().optional(),
  barcode: z.string().max(40).nullable().optional(),
  category: z.string().max(80).nullable().optional(),
  defaultRack: z.string().max(40).nullable().optional(),
  splittable: z.boolean().optional(),
  notes: z.string().max(1000).nullable().optional(),
  provenance: z.record(z.string(), z.unknown()).optional(),
  units: z.array(UnitSchema).min(1).optional(),
  rule: RuleSchema,
  aliases: z.array(AliasInputSchema).max(50).optional(),
  allowSharedBarcode: z.boolean().optional(),
})

const ProductPatchSchema = z.object({
  skuCode: z.string().min(2).max(40).optional(),
  name: z.string().min(2).max(200).optional(),
  brand: z.string().max(120).nullable().optional(),
  genericName: z.string().max(200).nullable().optional(),
  composition: z.array(z.union([z.string().max(200), z.record(z.string(), z.unknown())])).max(50).optional(),
  strength: z.string().max(80).nullable().optional(),
  dosageForm: z.string().max(80).nullable().optional(),
  route: z.string().max(80).nullable().optional(),
  releaseType: z.string().max(80).nullable().optional(),
  manufacturer: z.string().max(160).nullable().optional(),
  packSizeBase: z.number().int().min(1).max(100000).optional(),
  packLabel: z.string().min(1).max(80).optional(),
  baseUnitLabel: z.string().min(1).max(40).optional(),
  boxesPerCase: z.number().int().min(1).max(1000).nullable().optional(),
  barcode: z.string().max(40).nullable().optional(),
  category: z.string().max(80).nullable().optional(),
  defaultRack: z.string().max(40).nullable().optional(),
  splittable: z.boolean().optional(),
  notes: z.string().max(1000).nullable().optional(),
  provenance: z.record(z.string(), z.unknown()).optional(),
  units: z.array(UnitSchema).min(1).optional(),
  aliases: z.array(AliasInputSchema).max(50).optional(),
  allowSharedBarcode: z.boolean().optional(),
})

const AliasSchema = z.object({ alias: z.string().min(1).max(120), kind: z.enum(ALIAS_KINDS).optional() })

const StockPolicySchema = z.object({
  minStockBase: z.number().int().min(0).max(10_000_000).optional(),
  targetStockBase: z.number().int().min(0).max(10_000_000).optional(),
  safetyStockBase: z.number().int().min(0).max(10_000_000).optional(),
  defaultSupplierId: z.string().nullable().optional(),
})

const SupplierFields = {
  code: z.string().min(2).max(30),
  name: z.string().min(2).max(160),
  gstin: z.string().max(20).nullable().optional(),
  drugLicenceNo: z.string().max(80).nullable().optional(),
  drugLicenceExpiry: z.string().max(10).nullable().optional(),
  contactPerson: z.string().max(120).nullable().optional(),
  phone: z.string().max(24).nullable().optional(),
  email: z.string().max(160).nullable().optional(),
  address: z.string().max(500).nullable().optional(),
  city: z.string().max(100).nullable().optional(),
  state: z.string().max(100).nullable().optional(),
  stateCode: z.string().max(2).nullable().optional(),
  paymentTermsDays: z.number().int().min(0).max(365).optional(),
  creditLimitPaise: z.number().int().min(0).max(10_000_000_000_00).optional(),
  leadTimeDays: z.number().int().min(0).max(365).optional(),
  returnWindowDays: z.number().int().min(0).max(365).optional(),
  returnTermsVerified: z.boolean().optional(),
  active: z.boolean().optional(),
  notes: z.string().max(1000).nullable().optional(),
}

const SupplierCreateSchema = z.object(SupplierFields)
const SupplierPatchSchema = z.object({
  ...SupplierFields,
  code: SupplierFields.code.optional(),
  name: SupplierFields.name.optional(),
})

const SupplierProductCreateSchema = z.object({
  supplierCode: z.string().min(1).max(60),
  supplierName: z.string().max(160).nullable().optional(),
  productId: z.string().min(1),
  unitCode: z.string().min(1).max(25),
  packDescription: z.string().max(200).nullable().optional(),
})

const SupplierProductPatchSchema = z.object({
  supplierCode: z.string().min(1).max(60).optional(),
  supplierName: z.string().max(160).nullable().optional(),
  unitCode: z.string().min(1).max(25).optional(),
  packDescription: z.string().max(200).nullable().optional(),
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

export function catalogRouter(): Router {
  const router = Router()
  router.use(requireAuth)

  // ---- Catalog metadata / lookup (SYS-11) ----
  router.get(
    '/catalog/status',
    route((req) => getCatalogStatus(ctxOf(req))),
  )

  router.get(
    '/catalog/resolve',
    route((req) => {
      const q = req.query as Record<string, unknown>
      const code = queryString(q.code) ?? queryString(q.barcode) ?? queryString(q.q)
      if (!code) throw badRequest('VALIDATION_ERROR', 'code or barcode query parameter is required')
      return resolveBarcode(ctxOf(req), code)
    }),
  )

  // ---- Products ----
  router.get(
    '/products',
    route((req) => {
      const q = req.query as Record<string, unknown>
      const statusRaw = queryString(q.status)
      if (statusRaw !== undefined && !['active', 'archived', 'all'].includes(statusRaw)) {
        throw badRequest('VALIDATION_ERROR', 'status must be active, archived or all')
      }
      return searchProducts(ctxOf(req), {
        q: queryString(q.q),
        rack: queryString(q.rack),
        status: statusRaw as 'active' | 'archived' | 'all' | undefined,
        category: queryString(q.category),
        ...limitOffset(req),
      })
    }),
  )

  router.post(
    '/products',
    writeRoute((req) => {
      const input = parse(ProductCreateSchema, req.body)
      return createProduct(ctxOf(req), input)
    }),
  )

  router.get(
    '/products/:id',
    route((req) => getProductDetail(ctxOf(req), param(req, 'id'))),
  )

  router.patch(
    '/products/:id',
    writeRoute((req) => {
      const input = parse(ProductPatchSchema, req.body)
      return updateProduct(ctxOf(req), param(req, 'id'), input)
    }),
  )

  router.post(
    '/products/:id/archive',
    writeRoute((req) => {
      const body = parse(z.object({ reason: z.string().max(500).optional().nullable() }), req.body ?? {})
      return archiveProduct(ctxOf(req), param(req, 'id'), body.reason ?? undefined)
    }),
  )

  router.get(
    '/products/:id/availability',
    route((req) => getProductAvailability(ctxOf(req), param(req, 'id'))),
  )

  // ---- Aliases ----
  router.get(
    '/products/:id/aliases',
    route((req) => listProductAliases(ctxOf(req), param(req, 'id'))),
  )

  router.post(
    '/products/:id/aliases',
    writeRoute((req) => {
      const input = parse(AliasSchema, req.body)
      return addProductAlias(ctxOf(req), param(req, 'id'), input)
    }),
  )

  router.delete(
    '/products/:id/aliases/:aliasId',
    writeRoute((req) => deleteProductAlias(ctxOf(req), param(req, 'id'), param(req, 'aliasId'))),
  )

  // ---- Effective-dated classification rules ----
  router.get(
    '/products/:id/rules',
    route((req) => {
      const q = req.query as Record<string, unknown>
      return listProductRules(ctxOf(req), param(req, 'id'), queryString(q.asOf))
    }),
  )

  router.post(
    '/products/:id/rules',
    writeRoute((req) => {
      const input = parse(RuleSchema, req.body)
      return createProductRule(ctxOf(req), param(req, 'id'), input)
    }),
  )

  // ---- Stock policy ----
  router.get(
    '/products/:id/stock-policy',
    route((req) => ({ stockPolicy: getStockPolicy(ctxOf(req), param(req, 'id')) })),
  )

  router.patch(
    '/products/:id/stock-policy',
    writeRoute((req) => {
      const input = parse(StockPolicySchema, req.body)
      return { stockPolicy: updateStockPolicy(ctxOf(req), param(req, 'id'), input) }
    }),
  )

  // ---- Suppliers (PUR-01) ----
  router.get(
    '/suppliers',
    route((req) => {
      const q = req.query as Record<string, unknown>
      const activeRaw = queryString(q.active)
      let active: boolean | undefined
      if (activeRaw !== undefined && activeRaw.toLowerCase() !== 'all') {
        if (activeRaw === 'true' || activeRaw === '1') active = true
        else if (activeRaw === 'false' || activeRaw === '0') active = false
        else throw badRequest('VALIDATION_ERROR', 'active must be true, false or all')
      }
      return listSuppliers(ctxOf(req), {
        q: queryString(q.q),
        active,
        ...limitOffset(req),
      })
    }),
  )

  router.post(
    '/suppliers',
    writeRoute((req) => {
      const input = parse(SupplierCreateSchema, req.body)
      return createSupplier(ctxOf(req), input)
    }),
  )

  router.get(
    '/suppliers/:id',
    route((req) => getSupplier(ctxOf(req), param(req, 'id'))),
  )

  router.patch(
    '/suppliers/:id',
    writeRoute((req) => {
      const input = parse(SupplierPatchSchema, req.body)
      return updateSupplier(ctxOf(req), param(req, 'id'), input)
    }),
  )

  router.post(
    '/suppliers/:id/archive',
    writeRoute((req) => {
      const body = parse(z.object({ reason: z.string().max(500).optional().nullable() }), req.body ?? {})
      return archiveSupplier(ctxOf(req), param(req, 'id'), body.reason ?? undefined)
    }),
  )

  router.post(
    '/suppliers/:id/reactivate',
    writeRoute((req) => reactivateSupplier(ctxOf(req), param(req, 'id'))),
  )

  router.get(
    '/suppliers/:id/products',
    route((req) => listSupplierProducts(ctxOf(req), param(req, 'id'))),
  )

  router.post(
    '/suppliers/:id/products',
    writeRoute((req) => {
      const input = parse(SupplierProductCreateSchema, req.body)
      return createSupplierProduct(ctxOf(req), param(req, 'id'), input)
    }),
  )

  router.patch(
    '/suppliers/:id/products/:mappingId',
    writeRoute((req) => {
      const input = parse(SupplierProductPatchSchema, req.body)
      return updateSupplierProduct(ctxOf(req), param(req, 'id'), param(req, 'mappingId'), input)
    }),
  )

  router.delete(
    '/suppliers/:id/products/:mappingId',
    writeRoute((req) => deleteSupplierProduct(ctxOf(req), param(req, 'id'), param(req, 'mappingId'))),
  )

  return router
}
