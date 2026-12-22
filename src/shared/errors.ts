/**
 * Stable application error shape. Routes never throw raw strings; services raise
 * AppError so the HTTP layer can return a deterministic code and status.
 */
export class AppError extends Error {
  readonly status: number
  readonly code: string
  readonly details?: unknown
  readonly extra?: Record<string, unknown>

  constructor(
    status: number,
    code: string,
    message: string,
    details?: unknown,
    extra?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'AppError'
    this.status = status
    this.code = code
    this.details = details
    this.extra = extra
  }

  toJSON() {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.details === undefined ? {} : { details: this.details }),
        ...(this.extra ?? {}),
      },
    }
  }
}

export const badRequest = (code: string, message: string, details?: unknown) =>
  new AppError(400, code, message, details)
export const unauthorized = (message = 'Sign in to continue') =>
  new AppError(401, 'UNAUTHENTICATED', message)
export const forbidden = (message = 'You do not have permission to perform this action', details?: unknown) =>
  new AppError(403, 'FORBIDDEN', message, details)
export const notFound = (what = 'Record', details?: unknown) =>
  new AppError(404, 'NOT_FOUND', `${what} was not found`, details)
export const conflict = (code: string, message: string, details?: unknown) =>
  new AppError(409, code, message, details)
export const unprocessable = (code: string, message: string, details?: unknown) =>
  new AppError(422, code, message, details)
