import type { NextFunction, Request, RequestHandler, Response } from 'express'
import type { ZodTypeAny, z } from 'zod'
import { ZodError } from 'zod'
import type { ServiceContext } from '../context'
import { badRequest, unauthorized } from '../../shared/errors'
import { withFileTempStore, withImmediate } from '../db'

export function parse<T extends ZodTypeAny>(schema: T, data: unknown): z.infer<T> {
  const result = schema.safeParse(data)
  if (!result.success) {
    throw badRequest('VALIDATION_ERROR', 'Request validation failed', result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })))
  }
  return result.data
}

export function ctxOf(req: Request): ServiceContext {
  if (!req.ctx) throw unauthorized()
  return req.ctx
}

/** Wrap a mutation handler in the request DB's single immediate transaction. */
export function writeRoute(handler: (req: Request, res: Response) => unknown, options: { fileTempStore?: boolean } = {}): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    try {
      const ctx = ctxOf(req)
      const run = () => {
        const result = withImmediate(ctx.db, () => handler(req, res))
        if (result !== undefined && !res.headersSent) res.json(result)
      }
      // Import staging opts into file-backed temp storage for its rolled-back preview dry run.
      // Set outside BEGIN because SQLite rejects a temp_store change inside a transaction.
      if (options.fileTempStore) withFileTempStore(ctx.db, run)
      else run()
    } catch (error) {
      next(error)
    }
  }
}

/** Wrap a read handler and forward errors. */
export function route(handler: (req: Request, res: Response) => unknown): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    try {
      const result = handler(req, res)
      if (result !== undefined && !res.headersSent) res.json(result)
    } catch (error) {
      next(error)
    }
  }
}

export function queryString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

export function param(req: Request, name: string): string {
  const value = req.params[name]
  if (!value || Array.isArray(value)) throw badRequest('VALIDATION_ERROR', `Missing path parameter: ${name}`)
  return value
}
