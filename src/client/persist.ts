/**
 * URL state persistence for SYS-02 (#72) — compact working state should survive
 * a reload, a browser Back/Forward and a trip to another screen.
 *
 * Filters, tabs and selected rows live in the query string rather than hidden
 * component state:
 * - a refresh or a printed URL reproduces the same working view;
 * - browser Back/Forward restores the previous filter/tab/selection;
 * - links can deep-link to a filtered report, invoice or shift.
 *
 * `replaceState` is used so filtering never floods the Back button. The pages
 * that read these keys own their validation (e.g. only known tab ids apply).
 */

/** Read one query-string value from the current URL. Never throws. */
export function queryValue(key: string): string {
  try {
    return new URLSearchParams(window.location.search).get(key) ?? ''
  } catch {
    return ''
  }
}

/** Read a query-string value only when it is one of the allowed values. */
export function queryValueIn<T extends string>(allowed: readonly T[], key: string): T | '' {
  const raw = queryValue(key)
  return (allowed as readonly string[]).includes(raw) ? (raw as T) : ''
}

/**
 * Merge a patch into the current query string with `history.replaceState`.
 * Empty / null / undefined values remove the key. No-op when nothing changed,
 * so React effects that call this on every render do not churn history.
 */
export function setQueryParams(patch: Record<string, string | null | undefined>): void {
  try {
    const url = new URL(window.location.href)
    let changed = false
    for (const [key, value] of Object.entries(patch)) {
      const next = value ?? ''
      if (next === '') {
        if (url.searchParams.has(key)) {
          url.searchParams.delete(key)
          changed = true
        }
      } else if (url.searchParams.get(key) !== next) {
        url.searchParams.set(key, next)
        changed = true
      }
    }
    if (!changed) return
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`)
  } catch {
    /* URL updates are a convenience; the in-memory state still changes without them. */
  }
}

/** Remove the given query-string keys (e.g. when clearing filters or closing a detail). */
export function clearQueryParams(keys: readonly string[]): void {
  setQueryParams(Object.fromEntries(keys.map((key) => [key, null])))
}

/**
 * True when `event` is a plain Escape press that a page-level handler may use
 * to close a detail/selection. Typing fields, menus, dialogs and modified
 * chords are left to their own owners.
 */
export function isPlainEscape(event: KeyboardEvent): boolean {
  if (event.key !== 'Escape' || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false
  const target = event.target as HTMLElement | null
  const tag = target?.tagName ?? ''
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return false
  if (target?.closest?.('[data-testid="shortcut-guide"], [role="menu"], [role="dialog"]')) return false
  return true
}
