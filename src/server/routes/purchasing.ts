/**
 * Purchasing HTTP routes (PUR-02..07). Thin validation + delegation; all
 * business rules, permissions and transactions live in services/purchasing.ts.
 *
 *   GET    /api/purchases                     purchase.read
 *   POST   /api/purchases                     purchase.manage   (draft)
 *   POST   /api/purchases/import-preview      purchase.import   (read-only preview)
 *   GET    /api/purchases/:id                 purchase.read
 *   PATCH  /api/purchases/:id                 purchase.manage   (draft only)
 *   POST   /api/purchases/:id/validate        purchase.manage
 *   POST   /api/purchases/:id/post            purchase.post     (idempotencyKey required)
 *   POST   /api/purchases/:id/cancel          purchase.manage   (draft only)
 *   GET    /api/products/:id/purchase-history purchase.read     (deal history + effective cost)
 */
import { Router } from 'express'
import { z } from 'zod'
import { ctxOf, param, parse, queryString, route, writeRoute } from './helpers'
import { requireAuth } from '../auth'
import { badRequest } from '../../shared/errors'
import {
  cancelPurchase,
  createPurchaseDraft,
  getProductPurchaseHistory,
  getPurchase,
  importPreview,
  listPurchases,
  postPurchase,
  updatePurchaseDraft,
  validatePurchaseDraft,
  type ImportPreviewInput,
  type PurchaseDraftInput,
  type PurchaseLineInput,
  type PurchasePatchInput,
} from '../services/purchasing'

const nullableStr = (max: number) => z.string().max(max).nullable().optional()

const LineSchema = z.object({
  productId: nullableStr(80),
  productNameText: nullableStr(300),
  batchNo: nullableStr(80),
  expiryDate: nullableStr(30),
  expiryPrecision: z.enum(['day', 'month']).optional(),
  qtyUnits: z.number().int().optional(),
  freeUnits: z.number().int().optional(),
  acceptedUnits: z.number().int().optional(),
  rejectedUnits: z.number().int().optional(),
  shortUnits: z.number().int().optional(),
  unitCode: nullableStr(40),
  ptrPaise: z.number().int().optional(),
  mrpPaise: z.number().int().optional(),
  discountPaise: z.number().int().optional(),
  taxRateBp: z.number().int().nullable().optional(),
  hsn: nullableStr(20),
  purchaseOrderLineId: nullableStr(80),
  sourceRowJson: z.unknown().optional(),
})

const CreateSchema = z.object({
  supplierId: z.string().min(1).max(80),
  invoiceNo: z.string().min(1).max(80),
  invoiceDate: z.string().min(1).max(20),
  paymentMode: z.enum(['credit', 'cash']).optional(),
  declaredTotalPaise: z.number().int().nullable().optional(),
  shippingPaise: z.number().int().optional(),
  billDiscountPaise: z.number().int().optional(),
  roundoffPaise: z.number().int().optional(),
  notes: nullableStr(2000),
  source: z.string().max(30).optional(),
  sourceFingerprint: nullableStr(128),
  sourceScanId: nullableStr(100),
  sourceFilename: nullableStr(255),
  lines: z.array(LineSchema).max(500).optional().default([]),
})

const PatchSchema = CreateSchema.partial()

const ImportPreviewSchema = z.object({
  supplierId: z.string().max(80).nullable().optional(),
  filename: z.string().min(1).max(255),
  contentBase64: z.string().min(1),
  mapping: z.record(z.string().max(120)).nullable().optional(),
  saveTemplate: z.boolean().optional(),
  invoiceNo: nullableStr(80),
  invoiceDate: nullableStr(20),
  declaredTotalPaise: z.number().int().nullable().optional(),
  paymentMode: z.enum(['credit', 'cash']).optional(),
  shippingPaise: z.number().int().optional(),
  roundoffPaise: z.number().int().optional(),
  notes: nullableStr(2000),
})

function queryNumber(value: unknown, name: string): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const n = Number(Array.isArray(value) ? value[0] : value)
  if (!Number.isFinite(n)) throw badRequest('VALIDATION_ERROR', `${name} must be a number`)
  return n
}

export function purchasingRouter(): Router {
  const router = Router()

  router.get(
    '/purchases',
    requireAuth,
    route((req) => {
      const q = req.query as Record<string, unknown>
      return listPurchases(ctxOf(req), {
        status: queryString(q.status),
        supplierId: queryString(q.supplierId),
        from: queryString(q.from),
        to: queryString(q.to),
        q: queryString(q.q),
        limit: queryNumber(q.limit, 'limit'),
        offset: queryNumber(q.offset, 'offset'),
      })
    }),
  )

  router.post(
    '/purchases/import-preview',
    requireAuth,
    writeRoute((req) => {
      const input = parse(ImportPreviewSchema, req.body ?? {}) as ImportPreviewInput
      return importPreview(ctxOf(req), input)
    }),
  )

  router.post(
    '/purchases',
    requireAuth,
    writeRoute((req) => {
      const input = parse(CreateSchema, req.body ?? {}) as unknown as PurchaseDraftInput
      return createPurchaseDraft(ctxOf(req), input)
    }),
  )

  router.get(
    '/purchases/:id',
    requireAuth,
    route((req) => getPurchase(ctxOf(req), param(req, 'id'))),
  )

  router.patch(
    '/purchases/:id',
    requireAuth,
    writeRoute((req) => {
      const input = parse(PatchSchema, req.body ?? {}) as unknown as PurchasePatchInput
      return updatePurchaseDraft(ctxOf(req), param(req, 'id'), input)
    }),
  )

  router.post(
    '/purchases/:id/validate',
    requireAuth,
    writeRoute((req) => validatePurchaseDraft(ctxOf(req), param(req, 'id'))),
  )

  router.post(
    '/purchases/:id/post',
    requireAuth,
    writeRoute((req) => {
      const body = (req.body ?? {}) as Record<string, unknown>
      const key = typeof body.idempotencyKey === 'string' ? body.idempotencyKey : req.header('idempotency-key')
      return postPurchase(ctxOf(req), param(req, 'id'), key)
    }),
  )

  router.post(
    '/purchases/:id/cancel',
    requireAuth,
    writeRoute((req) => cancelPurchase(ctxOf(req), param(req, 'id'))),
  )

  router.get(
    '/products/:id/purchase-history',
    requireAuth,
    route((req) => {
      const q = req.query as Record<string, unknown>
      return getProductPurchaseHistory(ctxOf(req), param(req, 'id'), {
        limit: queryNumber(q.limit, 'limit'),
        supplierId: queryString(q.supplierId),
        ptrPaise: queryNumber(q.ptrPaise, 'ptrPaise'),
        qtyUnits: queryNumber(q.qtyUnits, 'qtyUnits'),
        freeUnits: queryNumber(q.freeUnits, 'freeUnits'),
        discountPaise: queryNumber(q.discountPaise, 'discountPaise'),
        unitCode: queryString(q.unitCode),
      })
    }),
  )

  return router
}
