import { useEffect, useRef } from 'react'
import { comboKeys } from '../keyboard'
import { Icon } from './Icons'

export interface ShortcutItem {
  combo: string
  label: string
}

export interface ShortcutGroup {
  title: string
  hint?: string
  items: ShortcutItem[]
}

function Keys({ combo }: { combo: string }) {
  return (
    <span className="shortcut-keys">
      {comboKeys(combo).map((key, index) => (
        <span key={`${key}-${index}`}>
          {index > 0 && <span className="shortcut-plus">+</span>}
          <kbd>{key}</kbd>
        </span>
      ))}
    </span>
  )
}

/**
 * The published keyboard shortcut guide. Opens from the topbar keyboard button,
 * the `?` key or Alt+Shift+K. Focus moves into the dialog, Tab cycles inside
 * it, Escape closes it and focus returns to the element that opened it.
 */
export default function ShortcutGuide({
  open,
  onClose,
  onOpenHelp,
  groups,
}: {
  open: boolean
  onClose: () => void
  onOpenHelp?: () => void
  groups: ShortcutGroup[]
}) {
  const dialogRef = useRef<HTMLDivElement>(null)
  const previousFocus = useRef<HTMLElement | null>(null)
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  const helpRef = useRef(onOpenHelp)
  helpRef.current = onOpenHelp

  useEffect(() => {
    if (!open) return
    previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const timer = window.setTimeout(() => dialogRef.current?.focus(), 0)
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        closeRef.current()
        return
      }
      if (event.key !== 'Tab') return
      const root = dialogRef.current
      if (!root) return
      const focusable = Array.from(root.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])')).filter(
        (element) => element.offsetParent !== null,
      )
      if (focusable.length === 0) {
        event.preventDefault()
        return
      }
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      const active = document.activeElement
      if (event.shiftKey) {
        if (active === first || active === root || !root.contains(active)) {
          event.preventDefault()
          last.focus()
        }
      } else if (active === last || !root.contains(active)) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('keydown', onKeyDown, true)
      previousFocus.current?.focus?.()
    }
  }, [open])

  if (!open) return null

  return (
    <div
      className="shortcut-scrim"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) closeRef.current()
      }}
    >
      <div
        className="shortcut-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="shortcut-guide-title"
        aria-describedby="shortcut-guide-desc"
        tabIndex={-1}
        ref={dialogRef}
        data-testid="shortcut-guide"
      >
        <div className="shortcut-dialog-head">
          <div>
            <span className="eyebrow">Keyboard</span>
            <h2 id="shortcut-guide-title">Keyboard shortcuts</h2>
            <p id="shortcut-guide-desc">
              Work the counter without the mouse. Shortcuts are ignored while you type in a field (except the Alt+Shift combos), never override browser or OS shortcuts, and a barcode scanner is
              optional — a keyboard-wedge scanner simply types into the focused search box.
            </p>
          </div>
          <button type="button" className="icon-button" onClick={() => closeRef.current()} aria-label="Close keyboard shortcuts" title="Close (Esc)">
            <Icon name="close" size={18} />
          </button>
        </div>

        <div className="shortcut-groups">
          {groups.map((group) => (
            <section className="shortcut-group" key={group.title} aria-label={group.title}>
              <h3>{group.title}</h3>
              {group.hint && <p className="shortcut-hint">{group.hint}</p>}
              <ul>
                {group.items.map((item) => (
                  <li key={`${group.title}-${item.combo}-${item.label}`}>
                    <Keys combo={item.combo} />
                    <span>{item.label}</span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>

        <div className="shortcut-dialog-foot">
          <span>
            <Icon name="info" size={14} /> Press <kbd>Esc</kbd> to close this guide. Selection, drafts and scroll position stay where you left them while a dialog is open.
          </span>
          <span className="shortcut-dialog-actions">
            {helpRef.current && (
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => helpRef.current?.()}>
                <Icon name="info" size={15} /> Full keyboard &amp; scanner guide
              </button>
            )}
            <button type="button" className="btn btn-primary btn-sm" onClick={() => closeRef.current()}>
              <Icon name="check" size={15} /> Got it
            </button>
          </span>
        </div>
      </div>
    </div>
  )
}
