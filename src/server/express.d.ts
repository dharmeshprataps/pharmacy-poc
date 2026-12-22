import type { ServiceContext } from './context'
import type { SessionRow } from './auth'

declare global {
  namespace Express {
    interface Request {
      requestId: string
      sessionRow?: SessionRow | null
      ctx?: ServiceContext
    }
  }
}

export {}
