export interface User {
  id: string
  username: string
  displayName: string
  storeId: string
  roles: string[]
  permissions: string[]
}

export interface StoreSummary {
  id: string
  code: string
  name: string
  state: string | null
  stateCode: string | null
  gstMode: string
  businessDate: string
  fiscalYearStart: string
  fiscalYearEnd: string
  receiptPrinter: string | null
  receiptWidth: string
  setupComplete: boolean
}

export interface SessionInfo {
  authenticated: boolean
  user?: User
  csrfToken?: string
  store?: StoreSummary
  expiresAt?: string
  needsSetup?: boolean
  locked?: boolean
  lockedUsername?: string | null
}

export class ApiError extends Error {
  readonly status: number
  readonly code: string
  readonly details?: unknown

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.details = details
  }
}

let csrfToken = ''

export function setCsrfToken(token: string | undefined): void {
  csrfToken = token ?? ''
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  body?: unknown
  signal?: AbortSignal
}

/**
 * Same-origin JSON client. Session cookies are HttpOnly; mutations carry the
 * per-session CSRF token. Expired/locked sessions emit an event so the app
 * shell can return to login/lock without losing the user's place.
 */
export async function api<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const method = options.method ?? 'GET'
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (options.body !== undefined) headers['Content-Type'] = 'application/json'
  if (method !== 'GET' && csrfToken) headers['X-CSRF-Token'] = csrfToken
  let response: Response
  try {
    response = await fetch(`/api${path}`, {
      method,
      credentials: 'same-origin',
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: options.signal,
    })
  } catch (error) {
    if ((error as Error).name === 'AbortError') throw error
    throw new ApiError(0, 'LOCAL_SERVER_UNREACHABLE', 'The local workspace server is not reachable. Check that the Pharmacy app is running on this PC.')
  }
  let data: unknown = null
  const text = await response.text()
  if (text) {
    try {
      data = JSON.parse(text)
    } catch {
      data = null
    }
  }
  if (!response.ok) {
    const payload = (data && typeof data === 'object' ? (data as { error?: { code?: string; message?: string; details?: unknown } }) : null)?.error
    const err = new ApiError(response.status, payload?.code ?? `HTTP_${response.status}`, payload?.message ?? 'The request could not be completed.', payload?.details)
    if (response.status === 401 && (err.code === 'SESSION_LOCKED' || err.code === 'UNAUTHENTICATED')) {
      window.dispatchEvent(new CustomEvent('pharmacy:session-expired', { detail: { code: err.code } }))
    }
    throw err
  }
  return data as T
}

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message
  if (error instanceof Error) return error.message
  return 'Something went wrong. Please try again.'
}

export function errorCode(error: unknown): string {
  return error instanceof ApiError ? error.code : ''
}

export const getSession = () => api<SessionInfo>('/auth/session')

export function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => word[0]?.toUpperCase() ?? '')
    .join('')
}

export function roleLabel(role: string): string {
  return (
    {
      owner: 'Owner',
      pharmacist: 'Pharmacist',
      cashier: 'Cashier',
      stock_clerk: 'Stock clerk',
      accountant: 'Accountant',
    }[role] ?? role
  )
}

export function formatBusinessDate(iso: string | null | undefined): string {
  if (!iso) return '—'
  const date = new Date(`${iso}T00:00:00`)
  if (Number.isNaN(date.getTime())) return iso
  return new Intl.DateTimeFormat('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }).format(date)
}

export function formatDateTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return new Intl.DateTimeFormat('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(date)
}

export function todayIso(): string {
  const now = new Date()
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

export function fiscalYearForDate(dateIso: string): { start: string; end: string; label: string } {
  const [y, m] = dateIso.split('-').map(Number)
  const startYear = m >= 4 ? y : y - 1
  const endYear = startYear + 1
  return { start: `${startYear}-04-01`, end: `${endYear}-03-31`, label: `${startYear}-${String(endYear).slice(-2)}` }
}
