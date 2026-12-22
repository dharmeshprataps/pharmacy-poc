import { useState, type FormEvent } from 'react'
import { api, errorCode, errorMessage } from '../api'
import { BrandMark } from '../components/Shell'
import { Icon } from '../components/Icons'
import { Alert, PasswordField, Spinner } from '../components/Ui'

interface LoginPageProps {
  onLoggedIn: () => Promise<void>
}

const features = [
  {
    icon: 'shield' as const,
    title: 'One local source of truth',
    text: 'Stock, bills, payments and audit share one SQLite transaction.',
  },
  {
    icon: 'wifiOff' as const,
    title: 'Built for the internet-off day',
    text: 'Sign in, bill, receive stock and close the day on this PC.',
  },
  {
    icon: 'sparkle' as const,
    title: 'Automation with a human gate',
    text: 'Invoice OCR and reorder proposals stay drafts until staff approve.',
  },
]

export default function LoginPage({ onLoggedIn }: LoginPageProps) {
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [submitting, setSubmitting] = useState(false)

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setError('')
    if (!username.trim() || !password) {
      setError('Enter your username and password to continue.')
      return
    }
    setSubmitting(true)
    try {
      const result = await api<{ user: { displayName: string; username: string } }>('/auth/login', {
        method: 'POST',
        body: { username: username.trim(), password },
      })
      try {
        localStorage.setItem('pharmacy:last-user', JSON.stringify({ displayName: result.user.displayName, username: result.user.username }))
      } catch {
        /* storage may be unavailable; not required for sign-in */
      }
      await onLoggedIn()
    } catch (err) {
      if (errorCode(err) === 'ACCOUNT_LOCKED') {
        setError('This account is temporarily locked after repeated failed attempts. Wait a few minutes and try again.')
      } else {
        setError(errorMessage(err))
      }
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="auth-shell">
      <section className="auth-brand" aria-label="About this workspace">
        <div className="auth-brand-top">
          <BrandMark size={40} />
          <span className="auth-wordmark">Pharmacy POC</span>
        </div>

        <div className="auth-hero">
          <div className="eyebrow eyebrow-light">For independent retail chemists</div>
          <h1>
            The counter, the stock and the books <em>on one local PC.</em>
          </h1>
          <p className="auth-hero-copy">
            A calm, offline-first workspace for receiving stock, dispensing safely, collecting payments and closing the day — without waiting on the internet.
          </p>
          <div className="auth-features">
            {features.map((feature) => (
              <div className="auth-feature" key={feature.title}>
                <span className="auth-feature-icon">
                  <Icon name={feature.icon} size={18} />
                </span>
                <div>
                  <strong>{feature.title}</strong>
                  <span>{feature.text}</span>
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="auth-brand-foot">
          <span>Offline-first</span>
          <span>Windows desktop target</span>
          <span>Android invoice scanner</span>
        </div>
        <div className="auth-orbit auth-orbit-one" aria-hidden="true" />
        <div className="auth-orbit auth-orbit-two" aria-hidden="true" />
      </section>

      <section className="auth-form-side">
        <div className="auth-card">
          <div className="auth-mobile-brand">
            <BrandMark size={34} />
            <span>Pharmacy POC</span>
          </div>
          <div className="eyebrow">Local workspace</div>
          <h2>Welcome back</h2>
          <p className="auth-lede">Sign in with your local staff account. Your role decides what this workspace shows.</p>

          {error && <Alert tone="error" title="Could not sign in">{error}</Alert>}

          <form className="auth-form" onSubmit={submit} noValidate>
            <div className="field">
              <label htmlFor="login-username">Username</label>
              <input
                id="login-username"
                name="username"
                type="text"
                value={username}
                onChange={(event) => setUsername(event.target.value)}
                placeholder="e.g. owner"
                autoComplete="username"
                autoCapitalize="none"
                spellCheck={false}
                autoFocus
                disabled={submitting}
                aria-invalid={Boolean(error) || undefined}
              />
            </div>
            <PasswordField label="Password" name="password" value={password} onChange={setPassword} autoComplete="current-password" placeholder="Your local password" required disabled={submitting} />
            <button className="btn btn-primary btn-full btn-lg" type="submit" disabled={submitting}>
              {submitting ? (
                <>
                  <Spinner size={18} /> Signing in…
                </>
              ) : (
                <>
                  Sign in to workspace <Icon name="arrowRight" size={18} />
                </>
              )}
            </button>
          </form>

          <div className="auth-note">
            <Icon name="info" size={17} />
            <span>
              <strong>Using the synthetic demo?</strong> The demo accounts are documented in the project README. Real patient data should never be entered in the demo workspace.
            </span>
          </div>
          <div className="auth-foot">Local accounts · No remote sign-in · Session expires automatically</div>
        </div>
      </section>
    </div>
  )
}
