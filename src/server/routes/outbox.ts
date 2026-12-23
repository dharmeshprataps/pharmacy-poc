/**
 * SYS-16 external-service degradation / outbox HTTP routes.
 *
 *   GET  /api/outbox/capabilities   capability + backlog state for every kind
 *   GET  /api/outbox                list durable external operations
 *   POST /api/outbox                enqueue an authorized message/integration action
 *   POST /api/outbox/dispatch       attempt due operations (bounded; non-blocking)
 *   GET  /api/outbox/:id            item + append-only attempt/ack history
 *   POST /api/outbox/:id/retry      requeue and attempt one item now
 *   POST /api/outbox/:id/confirm    manual fallback: record an out-of-band verification
 *   POST /api/outbox/:id/cancel     stop an unacknowledged operation
 *
 * Read: any of outbox.manage, payment.manage, report.dashboard. Digital-payment
 * verification actions: payment.manage or outbox.manage. Other kinds: outbox.manage.
 */
import { Router, type NextFunction, type Request, type Response } from 'express'
import { z } from 'zod'
import { ctxOf, param, parse, queryString, route, writeRoute } from './helpers'
import { badRequest } from '../../shared/errors'
import {
  EXTERNAL_KINDS,
  cancelOutbox,
  confirmOutboxManually,
  dispatchOutbox,
  enqueueExternalOperation,
  getExternalCapabilities,
  getOutboxItem,
  listOutbox,
  retryOutbox,
  type OutboxDeps,
  type OutboxPolicy,
  type ExternalGateway,
} from '../services/outbox'

const EnqueueInput = z.object({
  kind: z.enum(EXTERNAL_KINDS),
  idempotencyKey: z.string().trim().min(1).max(200),
  payload: z.record(z.string(), z.unknown()).optional(),
  sourceType: z.string().trim().max(60).optional().nullable(),
  sourceId: z.string().trim().max(100).optional().nullable(),
})

const DispatchInput = z.object({
  limit: z.number().int().min(1).max(100).optional(),
  kind: z.enum(EXTERNAL_KINDS).optional(),
})

const ConfirmInput = z.object({
  externalRef: z.string().max(200).optional().nullable(),
  reference: z.string().max(120).optional().nullable(),
  note: z.string().max(500).optional().nullable(),
})

const CancelInput = z.object({ reason: z.string().max(500).optional().nullable() })
const RetryInput = z.object({ note: z.string().max(500).optional().nullable() })

function optionalInt(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const n = Number(value)
  if (!Number.isFinite(n)) throw badRequest('VALIDATION_ERROR', 'limit/offset must be numbers')
  return Math.trunc(n)
}

/** Async handler wrapper: the outbox provider call must NOT run inside a SQLite transaction. */
function asyncRoute(handler: (req: Request, res: Response) => Promise<unknown>) {
  return (req: Request, res: Response, next: NextFunction): void => {
    Promise.resolve()
      .then(() => handler(req, res))
      .then((result) => {
        if (result !== undefined && !res.headersSent) res.json(result)
      })
      .catch(next)
  }
}

export interface OutboxRouterOptions extends OutboxDeps {
  gateway: ExternalGateway
  policy: OutboxPolicy
}

export function outboxRouter(deps: OutboxRouterOptions): Router {
  const router = Router()

  router.get(
    '/outbox/capabilities',
    route((req) => getExternalCapabilities(ctxOf(req), deps)),
  )

  router.get(
    '/outbox',
    route((req) => {
      const q = req.query as Record<string, unknown>
      return listOutbox(ctxOf(req), {
        status: queryString(q.status),
        kind: queryString(q.kind),
        sourceType: queryString(q.sourceType),
        sourceId: queryString(q.sourceId),
        limit: optionalInt(q.limit),
        offset: optionalInt(q.offset),
      })
    }),
  )

  router.post(
    '/outbox',
    writeRoute((req) => {
      const input = parse(EnqueueInput, req.body ?? {})
      return enqueueExternalOperation(ctxOf(req), {
        kind: input.kind,
        idempotencyKey: input.idempotencyKey,
        payload: input.payload ?? {},
        sourceType: input.sourceType ?? null,
        sourceId: input.sourceId ?? null,
      })
    }),
  )

  router.post(
    '/outbox/dispatch',
    asyncRoute(async (req) => {
      const input = parse(DispatchInput, req.body ?? {})
      return dispatchOutbox(ctxOf(req), input, deps)
    }),
  )

  router.get(
    '/outbox/:id',
    route((req) => getOutboxItem(ctxOf(req), param(req, 'id'))),
  )

  router.post(
    '/outbox/:id/retry',
    asyncRoute(async (req) => {
      const input = parse(RetryInput, req.body ?? {})
      return retryOutbox(ctxOf(req), param(req, 'id'), input, deps)
    }),
  )

  router.post(
    '/outbox/:id/confirm',
    writeRoute((req) => confirmOutboxManually(ctxOf(req), param(req, 'id'), parse(ConfirmInput, req.body ?? {}))),
  )

  router.post(
    '/outbox/:id/cancel',
    writeRoute((req) => cancelOutbox(ctxOf(req), param(req, 'id'), parse(CancelInput, req.body ?? {}))),
  )

  return router
}
