import { useEffect, useState, type FormEvent } from 'react'
import { api, errorMessage } from '../api'
import { BrandMark } from '../components/Shell'
import { Icon } from '../components/Icons'
import { Alert, PasswordField, Spinner } from '../components/Ui'

interface LockPageProps {
  onUnlocked: () => Promise<void>
  onSwitchUser: () => Promise<void>
}

export default function LockPage({ onUnlocked, onSwitchUser }: LockPageProps) {
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [lastUser, setLastUser] = useState<{ displayName?: string; username?: string } | null>(null)

  useEffect(() => {
    try {
      const raw = localStorage.getItem('pharmacy:last-user')
      if (raw) setLastUser(JSON.parse(raw))
    } catch {
      /* ignore */
    }
  }, [])

  const unlock = async (event: FormEvent) => {
    event.preventDefault()
    setError('')
    if (!password) {
      setError('Enter your password to unlock this workspace.')
      return
    }
    setBusy(true)
    try {
      await api('/auth/unlock', { method: 'POST', body: { password } })
      setPassword('')
      await onUnlocked()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const switchUser = async () => {
    setError('')
    setBusy(true)
    try {
      await onSwitchUser()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="lock-shell">
      <div className="lock-ornament lock-ornament-one" aria-hidden="true" />
      <div className="lock-ornament lock-ornament-two" aria-hidden="true" />
      <div className="lock-top">
        <BrandMark size={36} />
        <span>Pharmacy POC</span>
      </div>
      <div className="lock-card">
        <span className="lock-icon">
          <Icon name="lock" size={28} />
        </span>
        <div className="eyebrow">Workspace protected</div>
        <h1>This workspace is locked</h1>
        <p className="lock-lede">
          {lastUser?.displayName
            ? `Welcome back, ${lastUser.displayName}. Enter your password to reveal private records.`
            : 'Enter your password to reveal private records on this shared computer.'}
        </p>

        {error && <Alert tone="error">{error}</Alert>}

        <form onSubmit={unlock} className="auth-form" noValidate>
          <PasswordField label="Password" name="lock-password" value={password} onChange={setPassword} autoFocus autoComplete="current-password" placeholder="Enter your local password" required />
          <button type="submit" className="btn btn-primary btn-full btn-lg" disabled={busy}>
            {busy ? (
              <>
                <Spinner size={18} /> Unlocking…
              </>
            ) : (
              <>
                Unlock workspace <Icon name="arrowRight" size={18} />
              </>
            )}
          </button>
        </form>
        <div className="lock-divider">
          <span>or</span>
        </div>
        <button type="button" className="btn btn-secondary btn-full" onClick={switchUser} disabled={busy}>
          <Icon name="user" size={17} /> Use another staff account
        </button>
        <p className="lock-foot">Patient and prescription records stay hidden until the correct password is entered.</p>
      </div>
      <div className="lock-bottom">Local session · Lock is recorded in the audit trail</div>
    </div>
  )
}
