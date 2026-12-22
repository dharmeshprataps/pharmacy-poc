import type { Db } from './db'
import type { Permission, Role } from '../shared/permissions'
import { forbidden } from '../shared/errors'

export interface Actor {
  userId: string
  username: string
  displayName: string
  storeId: string
  roles: Role[]
  permissions: Set<Permission>
  sessionId: string
}

export interface ServiceContext {
  db: Db
  actor: Actor
  /** Injectable clock so business-date and expiry tests are deterministic. */
  now: () => Date
  requestId: string
  dataDir: string
}

export function assertPermission(ctx: Pick<ServiceContext, 'actor'>, permission: Permission): void {
  if (!ctx.actor.permissions.has(permission)) {
    throw forbidden(`Missing permission: ${permission}`, { permission })
  }
}

/** Current business date for the actor's store. */
export function businessDate(ctx: Pick<ServiceContext, 'db' | 'actor'>): string {
  const row = ctx.db.prepare('SELECT business_date FROM stores WHERE id = ?').get(ctx.actor.storeId) as
    | { business_date: string }
    | undefined
  if (!row) throw forbidden('Store scope is not available')
  return row.business_date
}

export function nowIso(ctx: Pick<ServiceContext, 'now'>): string {
  return ctx.now().toISOString()
}
