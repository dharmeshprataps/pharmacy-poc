/**
 * Cross-module keyboard conventions for the chemist UX contract (SYS-02 / #72).
 *
 * - Global navigation shortcuts use Alt+Shift+<letter> (no browser/OS conflict,
 *   and they still work while a field is focused without typing a character).
 * - `/` moves focus to the primary visible search field on the current screen.
 * - Arrow Up/Down and Home/End move between the buttons/links of table rows
 *   (keyboard-selectable result rows) without assuming a barcode scanner.
 * - `?` opens the shortcut guide; Escape closes it.
 * These helpers never run while the user is typing in an input, textarea,
 * select or contenteditable field, except for the Alt+Shift combos.
 */

export interface NavShortcut {
  id: string
  /** Display form, e.g. `Alt+Shift+B` (split on + for <kbd> chips). */
  combo: string
  key: string
  path: string
  label: string
}

export const NAV_SHORTCUTS: NavShortcut[] = [
  { id: 'overview', combo: 'Alt+Shift+O', key: 'o', path: '/', label: 'Overview' },
  { id: 'billing', combo: 'Alt+Shift+B', key: 'b', path: '/billing', label: 'New bill — counter billing' },
  { id: 'invoices', combo: 'Alt+Shift+I', key: 'i', path: '/invoices', label: 'Invoices, reprints & returns' },
  { id: 'receiving', combo: 'Alt+Shift+R', key: 'r', path: '/receiving', label: 'Receive stock — purchase entry' },
  { id: 'reports', combo: 'Alt+Shift+P', key: 'p', path: '/reports', label: 'Reports & exports' },
  { id: 'reorder', combo: 'Alt+Shift+S', key: 's', path: '/reorder', label: 'Shortage book, reorder & purchase orders' },
  { id: 'expiry', combo: 'Alt+Shift+E', key: 'e', path: '/expiry', label: 'Expiry & supplier claims' },
  { id: 'closing', combo: 'Alt+Shift+D', key: 'd', path: '/closing', label: 'Daily close' },
]

export const GUIDE_COMBO = 'Alt+Shift+K'
export const NAV_TOGGLE_COMBO = 'Alt+Shift+M'

export function isTypingTarget(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null
  if (!element || typeof element.tagName !== 'string') return false
  const tag = element.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (element.isContentEditable) return true
  return Boolean(element.closest?.('[contenteditable="true"]'))
}

/** Focus the first visible primary search box in the main content. Returns false when the screen has none. */
export function focusPrimarySearch(): boolean {
  const candidates = Array.from(document.querySelectorAll<HTMLInputElement>('main input[type="search"], main [data-ux-search]'))
  const target = candidates.find((element) => element.offsetParent !== null && !element.disabled && !element.readOnly)
  if (!target) return false
  target.focus()
  target.select?.()
  return true
}

/** Focus the first field the browser marked invalid (aria-invalid) so validation errors are not silent. */
export function focusFirstInvalid(scope?: ParentNode | null): boolean {
  const root = scope ?? document
  const target = root.querySelector<HTMLElement>('[aria-invalid="true"]')
  if (!target) return false
  target.focus()
  return true
}

function focusableInRow(row: Element): HTMLElement[] {
  return Array.from(row.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])')).filter(
    (element) => element.offsetParent !== null && !element.hasAttribute('disabled'),
  )
}

/**
 * Arrow Up/Down and Home/End move between the interactive controls of table
 * rows in the same tbody. Only called when the event target is not a typing
 * control; it is a no-op outside a table body. Returns true when it handled
 * the key (so the caller can preventDefault).
 */
export function moveTableRowFocus(event: KeyboardEvent): boolean {
  if (event.altKey || event.ctrlKey || event.metaKey) return false
  const target = event.target as HTMLElement | null
  if (!target) return false
  const row = target.closest('tbody tr')
  if (!row) return false
  const table = target.closest('table')
  if (!table) return false
  const rows = Array.from(table.querySelectorAll('tbody tr')).filter((candidate) => focusableInRow(candidate).length > 0)
  const current = rows.indexOf(row)
  if (current < 0) return false
  let next = current
  if (event.key === 'ArrowDown') next = Math.min(rows.length - 1, current + 1)
  else if (event.key === 'ArrowUp') next = Math.max(0, current - 1)
  else if (event.key === 'Home') next = 0
  else if (event.key === 'End') next = rows.length - 1
  else return false
  event.preventDefault()
  focusableInRow(rows[next])[0]?.focus()
  return true
}

/** Split a display combo such as `Alt+Shift+B` into <kbd> chip labels. */
export function comboKeys(combo: string): string[] {
  return combo.split('+').map((part) => part.trim()).filter(Boolean)
}

/** Route of the in-app keyboard, scanner and 1024/125% help page. */
export const HELP_PATH = '/help'

export interface ShortcutDef {
  combo: string
  label: string
}

export interface ShortcutGroupDef {
  title: string
  hint?: string
  items: ShortcutDef[]
}

/**
 * Screen-level shortcut contracts beyond the counter. Single source of truth
 * for both the shortcut dialog and the in-app Keyboard & scanner guide.
 * Only shortcuts that are actually implemented are listed here.
 */
export const SCREEN_SHORTCUT_GROUPS: ShortcutGroupDef[] = [
  {
    title: 'Invoices & returns',
    hint: 'Open an invoice from a posted-sale link, the sidebar or the invoice search.',
    items: [
      { combo: '/', label: 'Jump to the invoice-number search box' },
      { combo: '↓', label: 'From the invoice-number box, focus the first matching invoice’s Open button' },
      { combo: '↑ / ↓', label: 'Move between the Open buttons of the invoice result rows' },
      { combo: 'Home / End', label: 'First or last invoice row' },
      { combo: 'Enter', label: 'Search invoices, or open the focused invoice detail' },
      { combo: 'Esc', label: 'Close the invoice detail and return focus to its Open button' },
      { combo: 'Tab', label: 'Move through the return form: quantity → refund mode → reason → Create return' },
    ],
  },
  {
    title: 'Receive stock — purchase grid',
    hint: 'Enter the bill header, then fill the grid without the mouse.',
    items: [
      { combo: 'Enter', label: 'Next cell (and from the last cell, add a new row)' },
      { combo: 'Shift+Enter', label: 'Previous cell' },
      { combo: 'Tab', label: 'Next field' },
      { combo: 'Ctrl+Enter', label: 'Save & validate the draft' },
    ],
  },
  {
    title: 'Scanner & unknown codes',
    hint: 'A keyboard-wedge scanner types into the focused field and ends with Enter — no special driver or browser extension.',
    items: [
      { combo: 'Scan + Enter', label: 'Counter billing: flush the barcode lookup immediately and add an exact match' },
      { combo: 'Enter', label: 'Unknown code: retry the same lookup' },
      { combo: 'Tab', label: 'Unknown code: move to Retry code → Search by name → Open catalogue search' },
      { combo: 'Esc', label: 'Clear the search box and return to an empty lookup' },
    ],
  },
  {
    title: 'Reports & settings',
    items: [
      { combo: '← / →', label: 'Move between report tabs (Home / End jump to the first or last)' },
      { combo: 'Enter', label: 'Apply the focused date preset or tab' },
      { combo: 'Tab', label: 'Move through date fields, presets and the report table' },
    ],
  },
]
