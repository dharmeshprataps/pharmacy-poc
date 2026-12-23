import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { api, errorMessage } from '../api'
import { Icon, type IconName } from './Icons'
import { Alert, Spinner } from './Ui'

/**
 * Shared building blocks for the operational screens (catalogue, inventory,
 * customers, reorder, expiry, suppliers). Everything here is presentation
 * only; data always comes from the local /api endpoints via `useApi`.
 */

const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: 2, maximumFractionDigits: 2 })
const count = new Intl.NumberFormat('en-IN')

/** Format integer paise as Indian rupees. No fabricated/estimated values. */
export function formatMoney(paise: number | null | undefined): string {
  if (paise === null || paise === undefined || !Number.isFinite(paise)) return '—'
  return inr.format(paise / 100)
}

export function formatNumber(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—'
  return count.format(value)
}

export function formatQty(qty: number, unit: string): string {
  const label = unit || 'unit'
  const plural = qty === 1 || /s$/i.test(label) ? label : `${label}s`
  return `${formatNumber(qty)} ${plural}`
}

/** Whole calendar days between two YYYY-MM-DD dates (UTC-safe, no timezone drift). */
export function daysBetween(fromIso: string, toIso: string): number {
  const from = Date.parse(`${fromIso}T00:00:00Z`)
  const to = Date.parse(`${toIso}T00:00:00Z`)
  if (Number.isNaN(from) || Number.isNaN(to)) return 0
  return Math.round((to - from) / 86_400_000)
}

export interface ApiState<T> {
  data: T | null
  error: string
  loading: boolean
  reload: () => void
}

/**
 * Fetch a real /api path. `path = null` disables the request (used for
 * permission-gated tabs). Re-fetches whenever the path or reload key changes.
 */
export function useApi<T>(path: string | null): ApiState<T> {
  const [state, setState] = useState<{ data: T | null; error: string; loading: boolean }>({ data: null, error: '', loading: Boolean(path) })
  const [tick, setTick] = useState(0)
  const reload = useCallback(() => setTick((value) => value + 1), [])

  useEffect(() => {
    if (!path) {
      setState({ data: null, error: '', loading: false })
      return
    }
    let cancelled = false
    setState((prev) => ({ data: prev.data, error: '', loading: true }))
    api<T>(path)
      .then((data) => {
        if (!cancelled) setState({ data, error: '', loading: false })
      })
      .catch((error: unknown) => {
        if (!cancelled) setState((prev) => ({ data: prev.data, error: errorMessage(error), loading: false }))
      })
    return () => {
      cancelled = true
    }
  }, [path, tick])

  return { ...state, reload }
}

export function LoadingPanel({ label }: { label: string }) {
  return (
    <div className="ops-loading" role="status">
      <Spinner size={20} />
      <span>{label}</span>
    </div>
  )
}

export function ErrorPanel({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <Alert tone="error" title="This data could not be loaded from the local server">
      <p>{message}</p>
      <div className="ops-alert-actions">
        <button type="button" className="btn btn-secondary btn-sm" onClick={onRetry}>
          <Icon name="refresh" size={15} /> Try again
        </button>
      </div>
    </Alert>
  )
}

export function OpsEmpty({ icon = 'search', title, children }: { icon?: IconName; title: string; children?: ReactNode }) {
  return (
    <div className="ops-empty">
      <span className="ops-empty-icon">
        <Icon name={icon} size={21} />
      </span>
      <div>
        <strong>{title}</strong>
        {children && <p>{children}</p>}
      </div>
    </div>
  )
}

export function ReadOnlyNote({ children }: { children: ReactNode }) {
  return (
    <div className="ops-readonly-note">
      <Icon name="lock" size={14} />
      <span>{children}</span>
    </div>
  )
}

export interface OpTab {
  id: string
  label: string
  count?: number
  icon?: IconName
}

export function OpTabs({ tabs, active, onChange, label, panelId }: { tabs: OpTab[]; active: string; onChange: (id: string) => void; label: string; panelId: string }) {
  const refs = useRef<Array<HTMLButtonElement | null>>([])
  const move = (index: number, direction: 1 | -1 | 'first' | 'last') => {
    if (tabs.length === 0) return
    let next = index
    if (direction === 'first') next = 0
    else if (direction === 'last') next = tabs.length - 1
    else next = (index + direction + tabs.length) % tabs.length
    onChange(tabs[next].id)
    refs.current[next]?.focus()
  }
  return (
    <div className="ops-tabs" role="tablist" aria-label={label}>
      {tabs.map((tab, index) => {
        const selected = tab.id === active
        return (
          <button
            key={tab.id}
            ref={(node) => {
              refs.current[index] = node
            }}
            type="button"
            role="tab"
            id={`${panelId}-tab-${tab.id}`}
            aria-selected={selected}
            aria-controls={panelId}
            tabIndex={selected ? 0 : -1}
            className={`ops-tab ${selected ? 'ops-tab-active' : ''}`}
            onClick={() => onChange(tab.id)}
            onKeyDown={(event) => {
              if (event.key === 'ArrowRight') {
                event.preventDefault()
                move(index, 1)
              } else if (event.key === 'ArrowLeft') {
                event.preventDefault()
                move(index, -1)
              } else if (event.key === 'Home') {
                event.preventDefault()
                move(index, 'first')
              } else if (event.key === 'End') {
                event.preventDefault()
                move(index, 'last')
              }
            }}
          >
            {tab.icon && <Icon name={tab.icon} size={16} />}
            <span>{tab.label}</span>
            {tab.count !== undefined && <span className="ops-tab-count">{formatNumber(tab.count)}</span>}
          </button>
        )
      })}
    </div>
  )
}

export interface SelectOption {
  value: string
  label: string
}

interface SelectFieldProps {
  label: string
  name: string
  value: string
  onChange: (value: string) => void
  options: SelectOption[]
  hint?: string
  error?: string
  required?: boolean
  disabled?: boolean
  className?: string
  autoFocus?: boolean
}

export function SelectField({ label, name, value, onChange, options, hint, error, required, disabled, className, autoFocus }: SelectFieldProps) {
  const id = useId()
  const hintId = hint ? `${id}-hint` : undefined
  const errorId = error ? `${id}-error` : undefined
  return (
    <div className={`field ${className ?? ''}`}>
      <label htmlFor={id}>
        {label}
        {required && (
          <span className="required-mark" aria-hidden="true">
            {' '}
            *
          </span>
        )}
      </label>
      <select
        id={id}
        name={name}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        required={required}
        disabled={disabled}
        autoFocus={autoFocus}
        aria-invalid={error ? true : undefined}
        aria-describedby={[hintId, errorId].filter(Boolean).join(' ') || undefined}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
      {hint && !error && (
        <span className="field-hint" id={hintId}>
          {hint}
        </span>
      )}
      {error && (
        <span className="field-error" id={errorId}>
          {error}
        </span>
      )}
    </div>
  )
}

interface TextAreaFieldProps {
  label: string
  name: string
  value: string
  onChange: (value: string) => void
  placeholder?: string
  hint?: string
  error?: string
  rows?: number
  className?: string
}

export function TextAreaField({ label, name, value, onChange, placeholder, hint, error, rows = 2, className }: TextAreaFieldProps) {
  const id = useId()
  const hintId = hint ? `${id}-hint` : undefined
  const errorId = error ? `${id}-error` : undefined
  return (
    <div className={`field ${className ?? ''}`}>
      <label htmlFor={id}>{label}</label>
      <textarea
        id={id}
        name={name}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        rows={rows}
        aria-invalid={error ? true : undefined}
        aria-describedby={[hintId, errorId].filter(Boolean).join(' ') || undefined}
      />
      {hint && !error && (
        <span className="field-hint" id={hintId}>
          {hint}
        </span>
      )}
      {error && (
        <span className="field-error" id={errorId}>
          {error}
        </span>
      )}
    </div>
  )
}

export function CheckboxField({ label, name, checked, onChange, hint }: { label: string; name: string; checked: boolean; onChange: (value: boolean) => void; hint?: string }) {
  const id = useId()
  return (
    <div className="ops-check">
      <input id={id} name={name} type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} />
      <label htmlFor={id}>
        <span>{label}</span>
        {hint && <span className="field-hint">{hint}</span>}
      </label>
    </div>
  )
}

/**
 * Whether the delayed primary-search autofocus may take focus.
 *
 * The 40 ms timer exists only to select text after the initial `autoFocus`
 * mount and to focus the search when nothing else is focused. It must NEVER
 * steal focus back from a result button or any other interactive element:
 * under load the timer can fire after the user has typed, submitted and moved
 * into the result rows with ArrowDown (or opened another field), and the old
 * unconditional focus()+select() pulled focus back and selected the query text
 * (SYS-02 / #72 keyboard journey race). Only the document body (or the search
 * input itself) makes the timer eligible; buttons, links, selects, textareas,
 * other inputs and contenteditable elements are left alone.
 */
export function searchAutofocusEligible(activeElement: Element | null | undefined, input: HTMLElement | null | undefined): boolean {
  if (!input) return false
  if (!activeElement || activeElement === input) return true
  const tag = (activeElement as HTMLElement).tagName?.toUpperCase()
  return tag === 'BODY' || tag === 'HTML'
}

/** Apply the delayed autofocus only when it is still safe to do so. Returns true when focus ran. */
export function applySearchAutofocus(
  input: HTMLInputElement | null | undefined,
  activeElement: Element | null | undefined,
  options?: { select?: boolean },
): boolean {
  if (!input || !searchAutofocusEligible(activeElement, input)) return false
  input.focus()
  // `select` exists to highlight an untouched (e.g. ?q= prefilled) query. Once the
  // operator has typed, selecting at the late 40 ms timer would replace their text
  // with the next keystrokes (the catalogue "only ra survived" race).
  if (options?.select !== false) input.select?.()
  return true
}

/** Schedule the 40 ms primary-search autofocus; returns its cleanup function. */
export function scheduleSearchAutofocus(options: {
  getInput: () => HTMLInputElement | null | undefined
  getActiveElement: () => Element | null | undefined
  delayMs?: number
  /** Called when the timer fires; return false to focus without selecting (text already typed). */
  allowSelect?: () => boolean
}): () => void {
  const timer = globalThis.setTimeout(() => {
    applySearchAutofocus(options.getInput(), options.getActiveElement(), { select: options.allowSelect ? options.allowSelect() : true })
  }, options.delayMs ?? 40)
  return () => globalThis.clearTimeout(timer)
}

export function SearchForm({ label, value, onChange, onSubmit, placeholder, submitLabel = 'Search', onClear, autoFocus }: { label: string; value: string; onChange: (value: string) => void; onSubmit: () => void; placeholder?: string; submitLabel?: string; onClear?: () => void; autoFocus?: boolean }) {
  const id = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  // Set as soon as the operator edits the field: the late autofocus timer may still
  // focus it, but must never select() over text that was just typed.
  const editedRef = useRef(false)

  // Primary search autofocus on entering the workflow (after the panel has mounted).
  // Non-stealing: the late timer only focuses/selects when focus is still on the
  // body or already on the search input (see searchAutofocusEligible), and it does
  // not select once the operator has typed.
  useEffect(() => {
    if (!autoFocus) return
    editedRef.current = false
    return scheduleSearchAutofocus({
      getInput: () => inputRef.current,
      getActiveElement: () => document.activeElement,
      allowSelect: () => !editedRef.current,
    })
  }, [autoFocus])

  // `/` jumps to the primary search from anywhere on the screen (the shared Shell shortcut also covers type=search inputs).
  useEffect(() => {
    if (!autoFocus) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== '/' || event.defaultPrevented) return
      const target = event.target as HTMLElement | null
      const tag = target?.tagName ?? ''
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return
      event.preventDefault()
      inputRef.current?.focus()
      inputRef.current?.select?.()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [autoFocus])

  return (
    <form
      className="ops-search"
      role="search"
      aria-label={label}
      onSubmit={(event) => {
        event.preventDefault()
        onSubmit()
      }}
    >
      <label className="sr-only" htmlFor={id}>
        {label}
      </label>
      <span className="ops-search-icon">
        <Icon name="search" size={16} />
      </span>
      <input
        ref={inputRef}
        id={id}
        name="q"
        type="search"
        value={value}
        onChange={(event) => {
          editedRef.current = true
          onChange(event.target.value)
        }}
        placeholder={placeholder}
        autoFocus={autoFocus}
        autoComplete="off"
        data-ux-search={autoFocus ? 'primary' : undefined}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            if (value !== '' && onClear) onClear()
            else inputRef.current?.blur()
            return
          }
          if (event.key === 'ArrowDown') {
            // Keyboard-selectable result rows: from the search box straight into the first row action.
            const panel = inputRef.current?.closest('.panel') ?? inputRef.current?.closest('section')
            const target = panel?.querySelector<HTMLElement>('tbody button:not([disabled]), tbody a[href], tbody [tabindex="0"]')
            if (target) {
              event.preventDefault()
              target.focus()
            }
          }
        }}
      />
      {onClear && value !== '' && (
        <button type="button" className="ops-search-clear" onClick={onClear} aria-label="Clear search">
          <Icon name="close" size={14} />
        </button>
      )}
      <button type="submit" className="btn btn-secondary btn-sm">
        {submitLabel}
      </button>
    </form>
  )
}

export function ResultMeta({ children }: { children: ReactNode }) {
  return <p className="ops-result-meta">{children}</p>
}

export type Tone = 'neutral' | 'good' | 'warn' | 'bad' | 'info'
