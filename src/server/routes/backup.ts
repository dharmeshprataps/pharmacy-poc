/**
 * SYS-14 backup + guided-restore routes.
 *
 * Authenticated routes require `backup.manage` (owner only). The two
 * `/setup/restore/*` routes are the fresh-installation path: they are available
 * only while `setupStatus(db).needsSetup` is true, and the archive passphrase +
 * an explicit RESTORE confirmation are required. They are gated so an already
 * configured store can never be overwritten without an owner session.
 */
import { Router } from 'express'
import { z } from 'zod'
import type { NextFunction, Request, Response } from 'express'
import { requireAuth } from '../auth'
import { assertPermission } from '../context'
import { ctxOf, parse, route } from './helpers'
import { setupStatus } from '../services/platform'
import { conflict } from '../../shared/errors'
import {
  activateFreshRestore,
  activateRestore,
  cancelPendingRestore,
  createManualBackup,
  getBackupStatusForContext,
  listBackupRuns,
  preflightFreshRestore,
  preflightRestore,
  setBackupPassphrase,
  updateBackupSettings,
  type BackupRunSummary,
} from '../services/backup'

const PassphraseInput = z.object({ passphrase: z.string().min(1).max(200) })

const SettingsInput = z.object({
  destinationDir: z.string().max(500).nullable().optional(),
  dailyEnabled: z.boolean().optional(),
  dailyTime: z.string().max(5).optional(),
  hourlyEnabled: z.boolean().optional(),
  retainCount: z.number().int().min(1).max(365).optional(),
})

const BackupNowInput = z.object({ passphrase: z.string().max(200).optional() }).optional()

const RestorePreflightInput = z.object({
  archivePath: z.string().min(1).max(1000),
  passphrase: z.string().min(1).max(200),
})

const RestoreActivateInput = RestorePreflightInput.extend({
  preflightToken: z.string().min(16).max(200),
  confirmation: z.string().min(1).max(40),
})

export interface BackupRouterOptions {
  db: import('../db').Db
  dataDir: string
  now: () => Date
  /** Injectable free-space probe for deterministic disk-precheck tests. */
  freeBytes?: (dir: string) => number | null
}

export function backupRouter(options: BackupRouterOptions): Router {
  const { db, dataDir, now } = options
  const router = Router()

  // Permission is checked BEFORE request-body validation so a non-owner always
  // gets 403 (never a validation hint) on owner-only backup/restore routes.
  const requireBackupManage = (req: Request, _res: Response, next: NextFunction): void => {
    try {
      assertPermission({ actor: ctxOf(req).actor }, 'backup.manage')
      next()
    } catch (error) {
      next(error)
    }
  }
  const ownerRoute = [requireAuth, requireBackupManage]

  // ---- owner-only, authenticated routes -----------------------------------
  router.get(
    '/backups/status',
    ...ownerRoute,
    route((req) => {
      const ctx = ctxOf(req)
      return getBackupStatusForContext(ctx)
    }),
  )

  router.get(
    '/backups',
    ...ownerRoute,
    route((req) => {
      const ctx = ctxOf(req)
      // Permission is enforced by the service boundary used for status; list
      // also requires backup.manage so non-owner staff cannot enumerate paths.
      getBackupStatusForContext(ctx, options.freeBytes)
      const raw = Number((req.query as Record<string, unknown>).limit ?? 20)
      const limit = Number.isFinite(raw) ? Math.min(Math.max(Math.trunc(raw), 1), 100) : 20
      const items: BackupRunSummary[] = listBackupRuns(ctx.db, ctx.actor.storeId, limit)
      return { items }
    }),
  )

  router.put(
    '/backups/settings',
    ...ownerRoute,
    route((req) => {
      const ctx = ctxOf(req)
      const input = parse(SettingsInput, req.body ?? {})
      const settings = updateBackupSettings(ctx, input)
      return { settings }
    }),
  )

  router.post(
    '/backups/passphrase',
    ...ownerRoute,
    route((req) => {
      const ctx = ctxOf(req)
      const input = parse(PassphraseInput, req.body)
      return setBackupPassphrase(ctx, input.passphrase)
    }),
  )

  router.post(
    '/backups',
    ...ownerRoute,
    route((req) => {
      const ctx = ctxOf(req)
      const input = parse(BackupNowInput, req.body ?? {})
      return createManualBackup(ctx, input?.passphrase, options.freeBytes)
    }),
  )

  router.post(
    '/restore/preflight',
    ...ownerRoute,
    route((req) => {
      const ctx = ctxOf(req)
      const input = parse(RestorePreflightInput, req.body)
      return preflightRestore(ctx, input, options.freeBytes)
    }),
  )

  router.post(
    '/restore/activate',
    ...ownerRoute,
    route((req) => {
      const ctx = ctxOf(req)
      const input = parse(RestoreActivateInput, req.body)
      return activateRestore(ctx, input, options.freeBytes)
    }),
  )

  router.post(
    '/restore/cancel',
    ...ownerRoute,
    route((req) => {
      const ctx = ctxOf(req)
      return cancelPendingRestore(ctx)
    }),
  )

  // ---- fresh-installation guided restore (available only before setup) ----
  const requireNeedsSetup = (): void => {
    if (!setupStatus(db).needsSetup) {
      throw conflict('ALREADY_SETUP', 'This installation is already set up. Sign in as the owner and use Settings → Backup & restore to restore a backup.', {
        hint: 'Restoring an already configured store requires an owner session.',
      })
    }
  }

  router.post(
    '/setup/restore/preflight',
    route((req) => {
      requireNeedsSetup()
      const input = parse(RestorePreflightInput, req.body)
      return preflightFreshRestore(db, dataDir, now(), input, options.freeBytes)
    }),
  )

  router.post(
    '/setup/restore/activate',
    route((req) => {
      requireNeedsSetup()
      const input = parse(RestoreActivateInput, req.body)
      return activateFreshRestore(db, dataDir, now(), input, options.freeBytes)
    }),
  )

  return router
}
