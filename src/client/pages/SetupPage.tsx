import { useState, type FormEvent } from 'react'
import { api, errorMessage, fiscalYearForDate, todayIso } from '../api'
import { BrandMark } from '../components/Shell'
import { Icon } from '../components/Icons'
import { Alert, Field, PasswordField, Spinner } from '../components/Ui'
import { FreshRestorePanel } from './BackupRestorePanel'

interface SetupPageProps {
  onCompleted: () => Promise<void>
}

interface FormState {
  name: string
  legalName: string
  address: string
  city: string
  state: string
  stateCode: string
  pincode: string
  phone: string
  email: string
  gstMode: 'regular' | 'composition' | 'unregistered'
  gstin: string
  drugLicenceNo: string
  drugLicenceExpiry: string
  fiscalYearStart: string
  fiscalYearEnd: string
  businessDate: string
  receiptWidth: '58mm' | '80mm' | 'a4'
  ownerDisplayName: string
  username: string
  password: string
  confirmPassword: string
  invoicePrefix: string
}

const STEPS = [
  { label: 'Store identity', hint: 'How your shop appears on bills' },
  { label: 'Tax, licence & fiscal year', hint: 'Compliance and invoice numbering' },
  { label: 'Owner account', hint: 'The first local administrator' },
]

const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/

function initialForm(): FormState {
  const today = todayIso()
  const fy = fiscalYearForDate(today)
  return {
    name: '',
    legalName: '',
    address: '',
    city: '',
    state: '',
    stateCode: '',
    pincode: '',
    phone: '',
    email: '',
    gstMode: 'regular',
    gstin: '',
    drugLicenceNo: '',
    drugLicenceExpiry: '',
    fiscalYearStart: fy.start,
    fiscalYearEnd: fy.end,
    businessDate: today,
    receiptWidth: '80mm',
    ownerDisplayName: '',
    username: '',
    password: '',
    confirmPassword: '',
    invoicePrefix: 'INV',
  }
}

function validateStep(step: number, form: FormState): Record<string, string> {
  const errors: Record<string, string> = {}
  if (step === 0) {
    if (form.name.trim().length < 2) errors.name = 'Enter the name customers see on bills.'
    if (!form.address.trim()) errors.address = 'Street address is required.'
    if (!form.city.trim()) errors.city = 'City or town is required.'
    if (!form.state.trim()) errors.state = 'State is required.'
    if (!/^\d{2}$/.test(form.stateCode.trim())) errors.stateCode = 'Use the two-digit GST state code (e.g. 27).'
  }
  if (step === 1) {
    if (form.gstMode !== 'unregistered') {
      const gstin = form.gstin.trim().toUpperCase()
      if (!gstin) errors.gstin = 'GSTIN is required for a registered store.'
      else if (!GSTIN_RE.test(gstin)) errors.gstin = 'Enter a valid 15-character GSTIN (e.g. 27ABCDE1234F1Z5).'
      else if (gstin.slice(0, 2) !== form.stateCode.trim()) errors.gstin = 'The first two GSTIN digits must match your state code.'
    }
    if (form.drugLicenceNo.trim().length < 3) errors.drugLicenceNo = 'Drug licence number is required.'
    if (!ISO_DATE_RE.test(form.drugLicenceExpiry)) errors.drugLicenceExpiry = 'Enter the licence expiry date.'
    if (!ISO_DATE_RE.test(form.fiscalYearStart) || !ISO_DATE_RE.test(form.fiscalYearEnd)) errors.fiscalYearStart = 'Enter both fiscal-year dates.'
    else if (!form.fiscalYearStart.endsWith('-04-01') || !form.fiscalYearEnd.endsWith('-03-31')) errors.fiscalYearStart = 'Indian fiscal year runs 1 April to 31 March.'
    else if (Number(form.fiscalYearEnd.slice(0, 4)) !== Number(form.fiscalYearStart.slice(0, 4)) + 1) errors.fiscalYearStart = 'The fiscal year must end the following March.'
    if (!ISO_DATE_RE.test(form.businessDate)) errors.businessDate = 'Enter the business date.'
    else if (form.fiscalYearStart && form.fiscalYearEnd && (form.businessDate < form.fiscalYearStart || form.businessDate > form.fiscalYearEnd)) errors.businessDate = 'Business date must fall inside the fiscal year.'
  }
  if (step === 2) {
    if (!form.ownerDisplayName.trim()) errors.ownerDisplayName = 'Owner display name is required.'
    if (!/^[a-z0-9][a-z0-9._-]{2,31}$/.test(form.username.trim().toLowerCase())) errors.username = 'Use 3–32 lowercase letters, digits, dot, underscore or hyphen.'
    if (form.password.length < 8) errors.password = 'Password must be at least 8 characters.'
    if (form.password !== form.confirmPassword) errors.confirmPassword = 'Passwords do not match.'
    if (!/^[A-Za-z0-9][A-Za-z0-9/-]{0,20}$/.test(form.invoicePrefix.trim())) errors.invoicePrefix = 'Use letters, digits, hyphen or slash (max 21 chars).'
  }
  return errors
}

export default function SetupPage({ onCompleted }: SetupPageProps) {
  const [step, setStep] = useState(0)
  const [form, setForm] = useState<FormState>(initialForm)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [serverError, setServerError] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [showRestore, setShowRestore] = useState(false)

  const setField = <K extends keyof FormState>(key: K, value: FormState[K]) => {
    setForm((current) => ({ ...current, [key]: value }))
    setErrors((current) => ({ ...current, [key]: '' }))
    setServerError('')
  }

  const next = () => {
    const found = validateStep(step, form)
    if (Object.keys(found).length > 0) {
      setErrors(found)
      return
    }
    setErrors({})
    setStep((s) => Math.min(2, s + 1))
  }

  const back = () => {
    setErrors({})
    setServerError('')
    setStep((s) => Math.max(0, s - 1))
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setServerError('')
    if (step < 2) {
      next()
      return
    }
    const allErrors = { ...validateStep(0, form), ...validateStep(1, form), ...validateStep(2, form) }
    if (Object.keys(allErrors).length > 0) {
      setErrors(allErrors)
      return
    }
    setSubmitting(true)
    try {
      const response = await api<{ user?: { displayName: string; username: string } }>('/setup', {
        method: 'POST',
        body: {
          store: {
            name: form.name.trim(),
            legalName: form.legalName.trim() || null,
            address: form.address.trim(),
            city: form.city.trim(),
            state: form.state.trim(),
            stateCode: form.stateCode.trim(),
            pincode: form.pincode.trim() || null,
            phone: form.phone.trim() || null,
            email: form.email.trim() || null,
            gstMode: form.gstMode,
            gstin: form.gstMode === 'unregistered' ? null : form.gstin.trim().toUpperCase(),
            drugLicenceNo: form.drugLicenceNo.trim(),
            drugLicenceExpiry: form.drugLicenceExpiry,
            fiscalYearStart: form.fiscalYearStart,
            fiscalYearEnd: form.fiscalYearEnd,
            businessDate: form.businessDate,
            receiptWidth: form.receiptWidth,
          },
          owner: {
            username: form.username.trim().toLowerCase(),
            displayName: form.ownerDisplayName.trim(),
            password: form.password,
          },
          invoicePrefix: form.invoicePrefix.trim().toUpperCase(),
          invoiceSeriesCode: 'MAIN',
        },
      })
      try {
        if (response.user) {
          localStorage.setItem('pharmacy:last-user', JSON.stringify({ displayName: response.user.displayName, username: response.user.username }))
        }
      } catch {
        /* ignore */
      }
      await onCompleted()
    } catch (err) {
      setServerError(errorMessage(err))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="setup-shell">
      <aside className="setup-aside">
        <div className="auth-brand-top">
          <BrandMark size={40} />
          <span className="auth-wordmark">Pharmacy POC</span>
        </div>
        {showRestore ? (
          <div className="setup-aside-body">
            <div className="eyebrow eyebrow-light">Restore from backup</div>
            <h1>Bring your pharmacy data back.</h1>
            <p>Verify the encrypted backup from your other PC, then restart to apply it. Accounts, invoices, stock, ledger balances and protected Rx attachments come back together.</p>
          </div>
        ) : (
          <>
            <div className="setup-aside-body">
              <div className="eyebrow eyebrow-light">First-run setup</div>
              <h1>Let’s get your workspace ready.</h1>
              <p>It takes about two minutes. Everything you enter is stored locally on this PC and can be changed later in Settings.</p>
            </div>
            <ol className="setup-steps" aria-label="Setup progress">
              {STEPS.map((item, index) => (
                <li key={item.label} className={`setup-step ${index === step ? 'setup-step-active' : ''} ${index < step ? 'setup-step-done' : ''}`}>
                  <span className="setup-step-num">{index < step ? <Icon name="check" size={15} /> : index + 1}</span>
                  <div>
                    <strong>{item.label}</strong>
                    <span>{item.hint}</span>
                  </div>
                </li>
              ))}
            </ol>
          </>
        )}
        <div className="setup-aside-foot">
          <Icon name="shield" size={16} />
          <span>Offline setup · Local accounts · No remote sign-in</span>
        </div>
        <div className="auth-orbit auth-orbit-one" aria-hidden="true" />
      </aside>

      <main className="setup-main">
        <div className="setup-card">
          {showRestore ? (
            <>
              <div className="setup-progress">
                <span>Restore from backup</span>
                <div className="progress-track" aria-hidden="true">
                  <span style={{ width: '100%' }} />
                </div>
              </div>
              <h2>Restore from an encrypted backup</h2>
              <FreshRestorePanel onCancel={() => setShowRestore(false)} />
            </>
          ) : (
            <>
          <div className="setup-progress">
            <span>
              Step {step + 1} of {STEPS.length}
            </span>
            <div className="progress-track" aria-hidden="true">
              <span style={{ width: `${((step + 1) / STEPS.length) * 100}%` }} />
            </div>
          </div>

          <h2>{STEPS[step].label}</h2>
          <p className="setup-lede">
            {step === 0 && 'Start with the shop identity that will appear on receipts, purchase records and reports.'}
            {step === 1 && 'Set the statutory details and the business dates used for invoice numbering and tax.'}
            {step === 2 && 'Create the owner account. You can add pharmacists, cashiers, stock clerks and accountants after setup.'}
          </p>

          {serverError && (
            <Alert tone="error" title="Setup could not be completed">
              {serverError}
            </Alert>
          )}

          <div className="setup-restore-entry" data-testid="setup-restore-entry">
            <Icon name="shield" size={16} />
            <span>Already have an encrypted backup from another PC?</span>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setShowRestore(true)}>
              Restore from a backup instead
            </button>
          </div>

          <form onSubmit={submit} noValidate>
            {step === 0 && (
              <div className="form-grid">
                <Field label="Store name" name="name" value={form.name} onChange={(v) => setField('name', v)} error={errors.name} required placeholder="e.g. Demo Chemist & Wellness" autoFocus />
                <Field label="Legal name" name="legalName" value={form.legalName} onChange={(v) => setField('legalName', v)} placeholder="Optional registered name" />
                <Field label="Street address" name="address" value={form.address} onChange={(v) => setField('address', v)} error={errors.address} required placeholder="Shop number, street, area" className="field-span-2" />
                <Field label="City / town" name="city" value={form.city} onChange={(v) => setField('city', v)} error={errors.city} required />
                <Field label="State" name="state" value={form.state} onChange={(v) => setField('state', v)} error={errors.state} required placeholder="e.g. Maharashtra" />
                <Field label="GST state code" name="stateCode" value={form.stateCode} onChange={(v) => setField('stateCode', v.replace(/\D/g, '').slice(0, 2))} error={errors.stateCode} required placeholder="e.g. 27" inputMode="numeric" maxLength={2} />
                <Field label="PIN code" name="pincode" value={form.pincode} onChange={(v) => setField('pincode', v)} placeholder="e.g. 411001" inputMode="numeric" maxLength={10} />
                <Field label="Phone" name="phone" value={form.phone} onChange={(v) => setField('phone', v)} placeholder="Shop contact number" inputMode="tel" />
                <Field label="Email" name="email" value={form.email} onChange={(v) => setField('email', v)} type="email" placeholder="Optional" className="field-span-2" />
              </div>
            )}

            {step === 1 && (
              <>
                <div className="form-grid">
                  <div className="field field-span-2">
                    <label htmlFor="gst-mode">GST registration</label>
                    <select id="gst-mode" value={form.gstMode} onChange={(event) => setField('gstMode', event.target.value as FormState['gstMode'])}>
                      <option value="regular">Regular GST registration</option>
                      <option value="composition">Composition scheme</option>
                      <option value="unregistered">Unregistered store</option>
                    </select>
                    <span className="field-hint">Choose the model that applies to this shop. Tax rates are configured on each medicine later.</span>
                  </div>
                  {form.gstMode !== 'unregistered' && (
                    <Field
                      label="GSTIN"
                      name="gstin"
                      value={form.gstin}
                      onChange={(v) => setField('gstin', v.toUpperCase())}
                      error={errors.gstin}
                      required
                      placeholder="15-character GSTIN"
                      maxLength={15}
                      hint="The first two digits must match the GST state code."
                      className="field-span-2"
                    />
                  )}
                  <Field label="Drug licence number" name="drugLicenceNo" value={form.drugLicenceNo} onChange={(v) => setField('drugLicenceNo', v)} error={errors.drugLicenceNo} required placeholder="e.g. MH-DEMO-2026-001" />
                  <Field label="Drug licence expiry" name="drugLicenceExpiry" value={form.drugLicenceExpiry} onChange={(v) => setField('drugLicenceExpiry', v)} type="date" error={errors.drugLicenceExpiry} required />
                  <Field label="Fiscal year starts" name="fiscalYearStart" value={form.fiscalYearStart} onChange={(v) => setField('fiscalYearStart', v)} type="date" error={errors.fiscalYearStart} required hint="Indian fiscal year: 1 April – 31 March." />
                  <Field label="Fiscal year ends" name="fiscalYearEnd" value={form.fiscalYearEnd} onChange={(v) => setField('fiscalYearEnd', v)} type="date" error={errors.fiscalYearStart} required />
                  <Field label="Business date" name="businessDate" value={form.businessDate} onChange={(v) => setField('businessDate', v)} type="date" error={errors.businessDate} required hint="The date used for new bills and expiry checks." />
                  <div className="field">
                    <label htmlFor="receipt-width">Receipt paper</label>
                    <select id="receipt-width" value={form.receiptWidth} onChange={(event) => setField('receiptWidth', event.target.value as FormState['receiptWidth'])}>
                      <option value="80mm">80 mm thermal</option>
                      <option value="58mm">58 mm thermal</option>
                      <option value="a4">A4 / PDF</option>
                    </select>
                    <span className="field-hint">Used by the local receipt layout; hardware printing is configured later.</span>
                  </div>
                </div>
                <div className="setup-callout">
                  <Icon name="info" size={17} />
                  <span>This POC stores synthetic data. Before real use, a pharmacist and tax professional must validate the configured tax, schedule and licence details.</span>
                </div>
              </>
            )}

            {step === 2 && (
              <>
                <div className="form-grid">
                  <Field label="Owner display name" name="ownerDisplayName" value={form.ownerDisplayName} onChange={(v) => setField('ownerDisplayName', v)} error={errors.ownerDisplayName} required placeholder="e.g. Store Owner" autoFocus />
                  <Field label="Username" name="username" value={form.username} onChange={(v) => setField('username', v.toLowerCase())} error={errors.username} required placeholder="e.g. owner" autoComplete="username" hint="Lowercase letters, digits, dot, underscore or hyphen." />
                  <PasswordField label="Password" name="ownerPassword" value={form.password} onChange={(v) => setField('password', v)} error={errors.password} required autoComplete="new-password" hint="At least 8 characters. Stored as a salted scrypt hash on this PC." />
                  <PasswordField label="Confirm password" name="confirmPassword" value={form.confirmPassword} onChange={(v) => setField('confirmPassword', v)} error={errors.confirmPassword} required autoComplete="new-password" />
                  <Field label="Invoice prefix" name="invoicePrefix" value={form.invoicePrefix} onChange={(v) => setField('invoicePrefix', v.toUpperCase())} error={errors.invoicePrefix} required placeholder="INV" maxLength={21} hint="First invoice will be INV0001 for the current fiscal year." className="field-span-2" />
                </div>
                <div className="setup-callout">
                  <Icon name="shield" size={17} />
                  <span>You are creating the owner account for this store. Staff accounts can be added in Settings → Users &amp; roles once setup is complete.</span>
                </div>
              </>
            )}

            <div className="setup-actions">
              {step > 0 ? (
                <button type="button" className="btn btn-secondary" onClick={back} disabled={submitting}>
                  <Icon name="arrowLeft" size={17} /> Back
                </button>
              ) : (
                <span className="setup-action-spacer" />
              )}
              <button type="submit" className="btn btn-primary btn-lg" disabled={submitting}>
                {submitting ? (
                  <>
                    <Spinner size={18} /> Creating workspace…
                  </>
                ) : step < 2 ? (
                  <>
                    Continue <Icon name="arrowRight" size={18} />
                  </>
                ) : (
                  <>
                    Create workspace <Icon name="arrowRight" size={18} />
                  </>
                )}
              </button>
            </div>
          </form>
            </>
          )}
        </div>
      </main>
    </div>
  )
}
