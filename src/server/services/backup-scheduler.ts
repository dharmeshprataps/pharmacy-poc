/**
 * Deterministic daily / optional hourly backup scheduler (SYS-14).
 *
 * `tick(now)` decides which slots are due purely from the persisted schedule
 * settings, the local wall clock and the `backups` run history — so a restart
 * cannot double-run a slot and a missed slot can be reasoned about. A slot is
 * attempted at most once: a failed daily/hourly attempt covers that slot until
 * the next day/hour (the failure is surfaced as a warning on the status
 * endpoint instead of retrying every minute).
 *
 * The timer in `index.ts` only calls `tick()` in the background; there is no
 * network wait and a failed backup never stops the server. The snapshot and
 * encryption work itself is synchronous on the Node event loop, so a large
 * backup briefly pauses HTTP request handling (do not expect zero latency
 * impact during a scheduled run).
 */
import type { Db } from '../db'
import { getBackupSettings, createBackup, getPassphraseState, getPendingRestoreInfo, type BackupSettings } from './backup'

export type ScheduledBackupKind = 'scheduled-daily' | 'scheduled-hourly'

export interface BackupSchedulerOptions {
  db: Db
  dataDir: string
  now?: () => Date
  freeBytes?: (dir: string) => number | null
  intervalMs?: number
}

export interface BackupTickOutcome {
  kind: ScheduledBackupKind
  storeId: string
  status: 'verified' | 'failed'
  runId?: string
  archivePath?: string | null
  errorCode?: string
  error?: string
}

export interface BackupScheduler {
  /** Evaluate due slots for the given clock and run them synchronously (call from a timer or tests). */
  tick(now?: Date): BackupTickOutcome[]
  start(options?: { intervalMs?: number; runOnStart?: boolean }): void
  stop(): void
  isRunning(): boolean
}

interface RunSlotRow {
  kind: string
  status: string
  started_at: string | null
  created_at: string
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

/** Local calendar day key, e.g. 2026-12-22 (server local time). */
export function localDateKey(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

/** Local hour-slot key, e.g. 2026-12-22T21 (server local time). */
export function localHourKey(date: Date): string {
  return `${localDateKey(date)}T${pad2(date.getHours())}`
}

function localMinutes(date: Date): number {
  return date.getHours() * 60 + date.getMinutes()
}

function scheduledMinutes(dailyTime: string): number | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(dailyTime)
  if (!match) return null
  return Number(match[1]) * 60 + Number(match[2])
}

function startOfLocalDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0)
}

/**
 * Pure decision helper: which scheduled slots are due for this store at `now`?
 * Daily and hourly are independent; when the daily slot is due in the same hour
 * the daily run counts as that hour's snapshot (so one tick never writes two
 * archives).
 */
export function computeDueBackupKinds(
  db: Db,
  storeId: string,
  settings: BackupSettings,
  now: Date,
): ScheduledBackupKind[] {
  if (!settings.dailyEnabled && !settings.hourlyEnabled) return []
  if (!settings.destinationDir) return []
  const dayStart = startOfLocalDay(now)
  const rows = db
    .prepare(
      `SELECT kind, status, started_at, created_at FROM backups
       WHERE store_id = ? AND kind IN ('scheduled-daily', 'scheduled-hourly') AND (started_at >= ? OR created_at >= ?)`,
    )
    .all(storeId, dayStart.toISOString(), dayStart.toISOString()) as unknown as RunSlotRow[]
  const withDates = rows
    .map((row) => {
      const raw = row.started_at ?? row.created_at
      const parsed = new Date(raw)
      return Number.isNaN(parsed.getTime()) ? null : { kind: row.kind, date: parsed }
    })
    .filter((entry): entry is { kind: string; date: Date } => entry !== null)
  const todayKey = localDateKey(now)
  const hourKey = localHourKey(now)
  // Only a daily run (or a previous daily attempt) satisfies the daily slot; an
  // hourly snapshot earlier in the day must not suppress the daily backup.
  const dailyAttemptedToday = withDates.some((entry) => entry.kind === 'scheduled-daily' && localDateKey(entry.date) === todayKey)
  // Either kind taken in the current hour covers the hourly slot (a daily run
  // in that hour is that hour's snapshot).
  const hourCovered = withDates.some((entry) => localHourKey(entry.date) === hourKey)
  const due: ScheduledBackupKind[] = []
  if (settings.dailyEnabled) {
    const target = scheduledMinutes(settings.dailyTime)
    if (target !== null && localMinutes(now) >= target && !dailyAttemptedToday) due.push('scheduled-daily')
  }
  if (settings.hourlyEnabled && !hourCovered && due.length === 0) due.push('scheduled-hourly')
  return due
}

export function createBackupScheduler(options: BackupSchedulerOptions): BackupScheduler {
  const { db, dataDir } = options
  const clock = options.now ?? (() => new Date())
  const intervalMs = options.intervalMs ?? 60_000
  let timer: ReturnType<typeof setInterval> | null = null
  let kickoff: ReturnType<typeof setTimeout> | null = null
  let running = false

  function tick(nowArg?: Date): BackupTickOutcome[] {
    const now = nowArg ?? clock()
    const outcomes: BackupTickOutcome[] = []
    // A staged restore is waiting for a restart: never snapshot the old data.
    if (getPendingRestoreInfo(dataDir)) return outcomes
    const stores = db.prepare('SELECT id FROM stores ORDER BY created_at, id').all() as Array<{ id: string }>
    for (const store of stores) {
      const settings = getBackupSettings(db, store.id)
      let due: ScheduledBackupKind[]
      try {
        due = computeDueBackupKinds(db, store.id, settings, now)
      } catch {
        continue
      }
      if (due.length === 0) continue
      if (!settings.destinationDir) continue
      if (!getPassphraseState(dataDir).configured) continue
      for (const kind of due) {
        const slotTime = now
        try {
          const result = createBackup({
            db,
            dataDir,
            storeId: store.id,
            now: slotTime,
            actorUserId: null,
            kind,
            triggerSource: 'scheduler',
            destinationDir: settings.destinationDir,
            retainCount: settings.retainCount,
            freeBytes: options.freeBytes,
          })
          outcomes.push({ kind, storeId: store.id, status: 'verified', runId: result.id, archivePath: result.archivePath })
          console.log(`[backup] ${kind} backup verified: ${result.filename} (${result.sizeBytes} bytes)`)
        } catch (error) {
          const err = error as { code?: string; message?: string; details?: { runId?: string } }
          outcomes.push({ kind, storeId: store.id, status: 'failed', runId: err?.details?.runId, errorCode: err?.code ?? 'BACKUP_FAILED', error: err?.message ?? 'unknown error' })
          console.error(`[backup] ${kind} backup failed: ${err?.code ?? 'BACKUP_FAILED'} ${err?.message ?? ''}`)
        }
      }
    }
    return outcomes
  }

  const scheduler: BackupScheduler = {
    tick,
    start(startOptions = {}) {
      if (running) return
      running = true
      const every = startOptions.intervalMs ?? intervalMs
      timer = setInterval(() => {
        try {
          tick()
        } catch (error) {
          console.error('[backup] scheduler tick failed:', error)
        }
      }, every)
      // Never keep the process alive just for the backup timer.
      timer.unref?.()
      if (startOptions.runOnStart !== false) {
        kickoff = setTimeout(() => {
          try {
            tick()
          } catch (error) {
            console.error('[backup] scheduler kickoff failed:', error)
          }
        }, 1500)
        kickoff.unref?.()
      }
    },
    stop() {
      if (timer) clearInterval(timer)
      if (kickoff) clearTimeout(kickoff)
      timer = null
      kickoff = null
      running = false
    },
    isRunning() {
      return running
    },
  }
  return scheduler
}
