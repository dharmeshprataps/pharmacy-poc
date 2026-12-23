/**
 * Per-route scroll memory for SYS-02 (#72).
 *
 * The operator should come back to the same place in a long list/report after
 * a reload or after visiting another screen within the same task. Positions
 * are stored in `sessionStorage` (per tab, never shared between operators).
 *
 * Restoration is deliberately polite: it only runs when the page is still at
 * the top, waits for the asynchronously loaded content to grow tall enough,
 * and cancels itself as soon as the operator scrolls, presses a navigation
 * key or the page scrolls itself (e.g. opening an invoice detail).
 */

const STORAGE_KEY = 'pharmacy.scroll.v1'
const ATTEMPT_DELAYS = [0, 60, 160, 350, 700, 1200, 2000]

type ScrollMap = Record<string, number>

function readMap(): ScrollMap {
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object') return {}
    const out: ScrollMap = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) out[key] = value
    }
    return out
  } catch {
    return {}
  }
}

function writeMap(map: ScrollMap): void {
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(map))
  } catch {
    /* storage disabled (private mode) — scroll memory is simply unavailable */
  }
}

/** Save the current vertical position for a route pathname. */
export function saveScrollPosition(pathname: string, y = window.scrollY): void {
  if (!pathname) return
  try {
    const map = readMap()
    const rounded = Math.round(y)
    if (rounded > 0) map[pathname] = rounded
    else delete map[pathname]
    writeMap(map)
  } catch {
    /* ignore */
  }
}

export function scrollPositionFor(pathname: string): number {
  return readMap()[pathname] ?? 0
}

/**
 * Try to restore the saved position for `pathname`. Returns a cancel function.
 * Safe to call for a route with no saved position (returns a no-op).
 */
export function restoreScrollPosition(pathname: string, targetOverride?: number): () => void {
  const target = targetOverride ?? scrollPositionFor(pathname)
  if (target <= 0) return () => {}

  let cancelled = false
  let applied = false
  const timers: number[] = []

  const onUserIntent = (event: Event) => {
    // A key that scrolls (PageDown / arrows / space / Home / End) also takes over.
    if (event.type === 'keydown') {
      const key = (event as KeyboardEvent).key
      if (!['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End', ' '].includes(key)) return
    }
    if (!applied) cancel()
  }

  function cleanup() {
    for (const timer of timers) window.clearTimeout(timer)
    window.removeEventListener('wheel', onUserIntent)
    window.removeEventListener('touchstart', onUserIntent)
    window.removeEventListener('keydown', onUserIntent)
    window.removeEventListener('pointerdown', onUserIntent)
  }

  function cancel() {
    if (cancelled) return
    cancelled = true
    cleanup()
  }

  function attempt() {
    if (cancelled) return
    if (Math.abs(window.scrollY - target) <= 2) {
      applied = true
      cleanup()
      return
    }
    if (applied) {
      // Something else moved the viewport after our restore (operator, focus or a page action): do not fight it.
      cancel()
      return
    }
    if (window.scrollY > 1) {
      // The page scrolled itself while loading (e.g. scrollIntoView on an opened detail): leave it there.
      cancel()
      return
    }
    const needed = target + window.innerHeight - 4
    if (document.documentElement.scrollHeight < needed) return // content still loading — a later attempt will retry
    window.scrollTo({ top: target, behavior: 'auto' })
    applied = true
  }

  window.addEventListener('wheel', onUserIntent, { passive: true })
  window.addEventListener('touchstart', onUserIntent, { passive: true })
  window.addEventListener('keydown', onUserIntent)
  window.addEventListener('pointerdown', onUserIntent)
  for (const delay of ATTEMPT_DELAYS) timers.push(window.setTimeout(attempt, delay))
  return cancel
}
