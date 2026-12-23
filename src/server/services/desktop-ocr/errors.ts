/** Stable, user-actionable failures for the desktop OCR/PDF fallback (PUR-08). */
export interface DesktopExtractFailureDiagnostics {
  hint?: string
  [key: string]: unknown
}

export class DesktopExtractError extends Error {
  readonly code: string
  readonly diagnostics: DesktopExtractFailureDiagnostics
  readonly retryable: boolean

  constructor(code: string, message: string, diagnostics: DesktopExtractFailureDiagnostics = {}, retryable = true) {
    super(message)
    this.name = 'DesktopExtractError'
    this.code = code
    this.diagnostics = diagnostics
    this.retryable = retryable
  }
}
