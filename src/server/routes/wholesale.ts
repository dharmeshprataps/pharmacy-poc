/**
 * STK-01 routes — wholesale PTR / party / company price-basis rules, paid+free trade
 * schemes and the synthetic scheme-GST policy setting. Permissions are enforced in
 * the service layer: owner-only `wholesale.rule.manage` for all mutations; reads via
 * catalog.read.
 */
import { Router, type Request } from 'express'
import { requireAuth } from '../auth'
import { ctxOf, param, parse, queryString, route, writeRoute } from './helpers'
import {
  archiveWholesalePriceRule,
  archiveWholesaleTradeScheme,
  createWholesalePriceRule,
  createWholesaleTradeScheme,
  getWholesalePolicyView,
  getWholesalePriceRule,
  getWholesaleTradeScheme,
  listWholesalePriceRules,
  listWholesaleTradeSchemes,
  putWholesaleSettings,
  updateWholesalePriceRule,
  updateWholesaleTradeScheme,
  wholesaleRuleCreateSchema,
  wholesaleRuleUpdateSchema,
  wholesaleSchemeCreateSchema,
  wholesaleSchemeUpdateSchema,
  wholesaleSettingsPutSchema,
} from '../services/wholesale'

function optionalNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const n = Number(value)
  return Number.isFinite(n) ? n : undefined
}

export function wholesaleRouter(): Router {
  const router = Router()

  router.get(
    '/wholesale/price-rules',
    requireAuth,
    route((req) => {
      const q = req.query as Record<string, unknown>
      return listWholesalePriceRules(ctxOf(req), {
        status: queryString(q.status),
        basis: queryString(q.basis),
        q: queryString(q.q),
        limit: optionalNumber(q.limit),
        offset: optionalNumber(q.offset),
      })
    }),
  )
  router.post(
    '/wholesale/price-rules',
    requireAuth,
    writeRoute((req) => createWholesalePriceRule(ctxOf(req), parse(wholesaleRuleCreateSchema, req.body))),
  )
  router.get('/wholesale/price-rules/:id', requireAuth, route((req) => getWholesalePriceRule(ctxOf(req), param(req, 'id'))))
  router.patch(
    '/wholesale/price-rules/:id',
    requireAuth,
    writeRoute((req) => updateWholesalePriceRule(ctxOf(req), param(req, 'id'), parse(wholesaleRuleUpdateSchema, req.body))),
  )
  router.post(
    '/wholesale/price-rules/:id/archive',
    requireAuth,
    writeRoute((req) => archiveWholesalePriceRule(ctxOf(req), param(req, 'id'))),
  )

  router.get(
    '/wholesale/schemes',
    requireAuth,
    route((req) => {
      const q = req.query as Record<string, unknown>
      return listWholesaleTradeSchemes(ctxOf(req), {
        status: queryString(q.status),
        q: queryString(q.q),
        limit: optionalNumber(q.limit),
        offset: optionalNumber(q.offset),
      })
    }),
  )
  router.post(
    '/wholesale/schemes',
    requireAuth,
    writeRoute((req) => createWholesaleTradeScheme(ctxOf(req), parse(wholesaleSchemeCreateSchema, req.body))),
  )
  router.get('/wholesale/schemes/:id', requireAuth, route((req) => getWholesaleTradeScheme(ctxOf(req), param(req, 'id'))))
  router.patch(
    '/wholesale/schemes/:id',
    requireAuth,
    writeRoute((req) => updateWholesaleTradeScheme(ctxOf(req), param(req, 'id'), parse(wholesaleSchemeUpdateSchema, req.body))),
  )
  router.post(
    '/wholesale/schemes/:id/archive',
    requireAuth,
    writeRoute((req) => archiveWholesaleTradeScheme(ctxOf(req), param(req, 'id'))),
  )

  router.get('/wholesale/settings', requireAuth, route((req) => getWholesalePolicyView(ctxOf(req))))
  router.put(
    '/wholesale/settings',
    requireAuth,
    writeRoute((req) => putWholesaleSettings(ctxOf(req), parse(wholesaleSettingsPutSchema, req.body))),
  )

  return router
}

/** Exported for typing only; keeps the route module aligned with the helpers’ request type. */
export type WholesaleRouteRequest = Request
