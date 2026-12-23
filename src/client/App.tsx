import { useCallback, useEffect, useRef, useState } from 'react'
import { api, errorMessage, getSession, setCsrfToken, type SessionInfo, type StoreSummary, type User } from './api'
import Shell, { BrandMark } from './components/Shell'
import { Icon } from './components/Icons'
import { Spinner } from './components/Ui'
import { MODULES, canAccess } from './routes'
import { restoreScrollPosition, saveScrollPosition, scrollPositionFor } from './scroll'
import BillingPage from './pages/BillingPage'
import CataloguePage from './pages/CataloguePage'
import CatalogueProvenancePage from './pages/CatalogueProvenancePage'
import ClosingPage from './pages/ClosingPage'
import ColdChainPage from './pages/ColdChainPage'
import CustomersPage from './pages/CustomersPage'
import OrdersPage from './pages/OrdersPage'
import OffersQuotationsPage from './pages/OffersQuotationsPage'
import WholesalePricingPage from './pages/WholesalePricingPage'
import DashboardPage from './pages/DashboardPage'
import ExpiryPage from './pages/ExpiryPage'
import InventoryPage from './pages/InventoryPage'
import LabelsPage from './pages/LabelsPage'
import PrintScanPage from './pages/PrintScanPage'
import SaleOrdersPage from './pages/SaleOrdersPage'
import InvoicesPage from './pages/InvoicesPage'
import OpeningImportPage from './pages/OpeningImportPage'
import ErpMigrationPage from './pages/ErpMigrationPage'
import LockPage from './pages/LockPage'
import LoginPage from './pages/LoginPage'
import ModulePage from './pages/ModulePage'
import PrescriptionsPage from './pages/PrescriptionsPage'
import CompositionReferencePage from './pages/CompositionReferencePage'
import ReceivingPage from './pages/ReceivingPage'
import ReorderPage from './pages/ReorderPage'
import ReportsPage from './pages/ReportsPage'
import ScannerPage from './pages/ScannerPage'
import SettingsPage from './pages/SettingsPage'
import MobileOwnerPage from './pages/MobileOwnerPage'
import SetupPage from './pages/SetupPage'
import SuppliersPage from './pages/SuppliersPage'
import HelpPage from './pages/HelpPage'

interface AuthSession extends SessionInfo {
  authenticated: true
  user: User
  store: StoreSummary
  csrfToken: string
}

function normalizePath(pathname: string): string {
  if (!pathname || pathname === '/') return '/'
  const cleaned = pathname.replace(/\/+$/, '')
  return cleaned || '/'
}

function usePath(): [string, (to: string, replace?: boolean) => void] {
  const [path, setPath] = useState(() => normalizePath(window.location.pathname))
  const pathRef = useRef(normalizePath(window.location.pathname))
  const restoreCancelRef = useRef<() => void>(() => {})
  // Read the saved position during the first render — before a reload's initial
  // scroll event can reset it to 0 and before effects run.
  const initialScrollTargetRef = useRef(scrollPositionFor(normalizePath(window.location.pathname)))

  const scheduleRestore = useCallback((next: string) => {
    restoreCancelRef.current()
    restoreCancelRef.current = restoreScrollPosition(next)
  }, [])

  // Remember scroll positions while the operator scrolls (throttled to one write per frame).
  useEffect(() => {
    let raf = 0
    const onScroll = () => {
      cancelAnimationFrame(raf)
      raf = window.requestAnimationFrame(() => saveScrollPosition(pathRef.current, window.scrollY))
    }
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      cancelAnimationFrame(raf)
      window.removeEventListener('scroll', onScroll)
    }
  }, [])

  // Restore scroll memory on a page reload (browser Back/Forward is covered below).
  useEffect(() => {
    const cancel = restoreScrollPosition(normalizePath(window.location.pathname), initialScrollTargetRef.current)
    restoreCancelRef.current = cancel
    return () => cancel()
  }, [])

  useEffect(() => {
    const onChange = () => {
      const next = normalizePath(window.location.pathname)
      const changed = next !== pathRef.current
      // Save the position of the route we are leaving before the URL changes state.
      saveScrollPosition(pathRef.current, window.scrollY)
      pathRef.current = next
      setPath(next)
      if (changed) scheduleRestore(next)
    }
    window.addEventListener('popstate', onChange)
    return () => window.removeEventListener('popstate', onChange)
  }, [scheduleRestore])

  const navigate = useCallback((to: string, replace = false) => {
    const url = new URL(to, window.location.origin)
    const next = normalizePath(url.pathname)
    const target = `${next}${url.search}${url.hash}`
    const current = `${window.location.pathname}${window.location.search}${window.location.hash}`
    const changed = next !== pathRef.current
    saveScrollPosition(pathRef.current, window.scrollY)
    restoreCancelRef.current()
    restoreCancelRef.current = () => {}
    if (target !== current) {
      if (replace) window.history.replaceState(null, '', target)
      else window.history.pushState(null, '', target)
    }
    pathRef.current = next
    setPath(next)
    window.scrollTo({ top: 0, behavior: 'auto' })
    if (changed) scheduleRestore(next)
    else saveScrollPosition(next, 0)
    // Query changes on the same pathname do not re-render this component's path state; let the page react.
    window.dispatchEvent(new CustomEvent('pharmacy:navigate', { detail: { path: next, search: url.search } }))
  }, [scheduleRestore])
  return [path, navigate]
}

function BootScreen() {
  return (
    <div className="boot-screen">
      <div className="boot-card">
        <BrandMark size={44} />
        <Spinner size={22} />
        <span>Opening your local workspace…</span>
      </div>
    </div>
  )
}

function BootErrorScreen({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="boot-screen">
      <div className="boot-card boot-card-error">
        <BrandMark size={44} />
        <span className="eyebrow">Local workspace</span>
        <h1>The workspace could not start</h1>
        <p>{message}</p>
        <button type="button" className="btn btn-primary" onClick={onRetry}>
          <Icon name="refresh" size={17} /> Try again
        </button>
        <span className="boot-hint">Check that the Pharmacy POC server is running on this PC, then retry.</span>
      </div>
    </div>
  )
}

function RestrictedPage({ onHome }: { onHome: () => void }) {
  return (
    <div className="state-page">
      <div className="state-card">
        <span className="state-icon"><Icon name="lock" size={28} /></span>
        <div className="eyebrow">Permission required</div>
        <h1>This area is not available for your role</h1>
        <p>Your account does not have permission to open this module. Ask the store owner if you need access; role changes take effect on your next request.</p>
        <button type="button" className="btn btn-primary" onClick={onHome}>
          <Icon name="dashboard" size={17} /> Back to overview
        </button>
      </div>
    </div>
  )
}

function NotFoundPage({ onHome }: { onHome: () => void }) {
  return (
    <div className="state-page">
      <div className="state-card">
        <span className="state-icon"><Icon name="search" size={28} /></span>
        <div className="eyebrow">Not found</div>
        <h1>That page is not part of this workspace</h1>
        <p>The address may be mistyped, or the module may still be on its way. Use the sidebar to return to a known workspace area.</p>
        <button type="button" className="btn btn-primary" onClick={onHome}>
          <Icon name="dashboard" size={17} /> Back to overview
        </button>
      </div>
    </div>
  )
}

export default function App() {
  const [path, navigate] = usePath()
  const [session, setSession] = useState<SessionInfo | null>(null)
  const [loading, setLoading] = useState(true)
  const [bootError, setBootError] = useState('')

  // The SPA owns scroll restoration (per route, sessionStorage); stop the browser's
  // own reload heuristic from fighting the restored position while content loads.
  useEffect(() => {
    try {
      window.history.scrollRestoration = 'manual'
    } catch {
      /* older browser — the manual restore still runs */
    }
  }, [])

  const refresh = useCallback(async () => {
    try {
      const next = await getSession()
      // The session endpoint also returns the CSRF token for a locked session
      // so the lock screen can securely sign out / switch user (R3).
      if (next.csrfToken) setCsrfToken(next.csrfToken)
      else setCsrfToken('')
      setSession(next)
      setBootError('')
    } catch (error) {
      setBootError(errorMessage(error))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  useEffect(() => {
    const onExpired = () => {
      void refresh()
    }
    window.addEventListener('pharmacy:session-expired', onExpired)
    return () => window.removeEventListener('pharmacy:session-expired', onExpired)
  }, [refresh])

  useEffect(() => {
    if (!session?.authenticated) return
    if (path === '/login' || path === '/setup') {
      // Owner update (#72): start a cashier in the permitted counter workspace; everyone else lands
      // on the actionable overview. A pure cashier (cashier role without owner/pharmacist/accountant)
      // keeps counter access; additive clinical/commercial roles land on the overview. The sidebar
      // still links Overview, so this only decides the post-sign-in landing.
      const roles = session.user?.roles ?? []
      const permissions = session.user?.permissions ?? []
      const cashierLanding = roles.includes('cashier') && !roles.some((role) => ['owner', 'pharmacist', 'accountant'].includes(role)) && permissions.includes('sale.create')
      navigate(cashierLanding ? '/billing' : '/', true)
    }
  }, [session?.authenticated, session?.user, path, navigate])

  useEffect(() => {
    const module = MODULES.find((item) => item.path === path)
    const title = path === '/settings' ? 'Settings' : path === '/m' ? 'Owner mobile reports' : path === '/help' ? 'Keyboard & scanner guide' : module?.title ?? (path === '/' ? 'Overview' : null)
    document.title = title ? `${title} · Pharmacy POC` : 'Pharmacy POC · Offline workspace'
  }, [path])

  const onLock = async () => {
    await api('/auth/lock', { method: 'POST', body: {} })
    await refresh()
  }

  const onLogout = async () => {
    try {
      await api('/auth/logout', { method: 'POST', body: {} })
    } finally {
      setCsrfToken('')
      await refresh()
      navigate('/login', true)
    }
  }

  if (loading) return <BootScreen />
  if (bootError) return <BootErrorScreen message={bootError} onRetry={() => { setLoading(true); void refresh() }} />
  if (!session) return <BootScreen />

  if (session.needsSetup) {
    return (
      <SetupPage
        onCompleted={async () => {
          await refresh()
          navigate('/', true)
        }}
      />
    )
  }

  if (session.locked) {
    return (
      <LockPage
        onUnlocked={async () => {
          await refresh()
        }}
        onSwitchUser={async () => {
          await onLogout()
        }}
      />
    )
  }

  // SYS-07: /m is the standalone read-only mobile owner view. It authenticates itself:
  // a paired phone uses its bearer token (stored in this browser), a desktop owner
  // session previews it directly, and an unpaired phone gets the pairing screen.
  if (path === '/m' || path.startsWith('/m/')) {
    return <MobileOwnerPage />
  }

  if (!session.authenticated || !session.user || !session.store) {
    return <LoginPage onLoggedIn={async () => { await refresh() }} />
  }

  const auth = session as AuthSession
  const module = MODULES.find((item) => item.path === path)

  const allowed = module ? canAccess(auth.user.permissions, module.permissions) : false

  let page
  if (path === '/' || path === '/login' || path === '/setup') {
    page = <DashboardPage session={{ user: auth.user, store: auth.store }} navigate={navigate} />
  } else if (path === '/settings') {
    page = <SettingsPage session={{ user: auth.user }} />
  } else if (path === '/help') {
    page = <HelpPage user={auth.user} navigate={navigate} />
  } else if (path === '/billing') {
    page = allowed ? <BillingPage user={auth.user} store={auth.store} navigate={navigate} /> : <RestrictedPage onHome={() => navigate('/')} />
  } else if (path === '/invoices') {
    page = allowed ? <InvoicesPage user={auth.user} store={auth.store} navigate={navigate} /> : <RestrictedPage onHome={() => navigate('/')} />
  } else if (path === '/prescriptions') {
    page = allowed ? <PrescriptionsPage user={auth.user} navigate={navigate} /> : <RestrictedPage onHome={() => navigate('/')} />
  } else if (path === '/composition-reference') {
    page = allowed ? <CompositionReferencePage user={auth.user} navigate={navigate} /> : <RestrictedPage onHome={() => navigate('/')} />
  } else if (path === '/closing' || path === '/reports') {
    const required = module?.permissions ?? []
    if (!module || !canAccess(auth.user.permissions, required)) {
      page = <RestrictedPage onHome={() => navigate('/')} />
    } else if (path === '/closing') {
      page = <ClosingPage user={auth.user} businessDate={auth.store.businessDate} navigate={navigate} />
    } else {
      page = <ReportsPage user={auth.user} businessDate={auth.store.businessDate} fiscalYearStart={auth.store.fiscalYearStart} navigate={navigate} />
    }
  } else if (module) {
    if (!allowed) {
      page = <RestrictedPage onHome={() => navigate('/')} />
    } else if (module.path === '/receiving') {
      page = <ReceivingPage user={auth.user} navigate={navigate} businessDate={auth.store.businessDate} />
    } else if (module.path === '/scanner') {
      page = <ScannerPage user={auth.user} navigate={navigate} businessDate={auth.store.businessDate} />
    } else if (path === '/catalogue') {
      page = <CataloguePage user={auth.user} />
    } else if (path === '/catalogue-provenance') {
      page = <CatalogueProvenancePage user={auth.user} />
    } else if (path === '/inventory') {
      page = <InventoryPage user={auth.user} />
    } else if (path === '/cold-chain') {
      page = <ColdChainPage user={auth.user} />
    } else if (path === '/labels') {
      page = <LabelsPage user={auth.user} />
    } else if (path === '/print') {
      page = <PrintScanPage user={auth.user} navigate={navigate} />
    } else if (path === '/customers') {
      page = <CustomersPage user={auth.user} />
    } else if (path === '/sale-orders') {
      page = <SaleOrdersPage user={auth.user} navigate={navigate} />
    } else if (path === '/orders') {
      page = <OrdersPage user={auth.user} />
    } else if (path === '/offers') {
      page = <OffersQuotationsPage user={auth.user} />
    } else if (path === '/wholesale') {
      page = <WholesalePricingPage user={auth.user} />
    } else if (path === '/reorder') {
      page = <ReorderPage user={auth.user} />
    } else if (path === '/expiry') {
      page = <ExpiryPage user={auth.user} />
    } else if (path === '/suppliers') {
      page = <SuppliersPage />
    } else if (path === '/imports') {
      page = <OpeningImportPage user={auth.user} navigate={navigate} />
    } else if (path === '/migrations') {
      page = <ErpMigrationPage user={auth.user} navigate={navigate} />
    } else {
      page = <ModulePage module={module} />
    }
  } else {
    page = <NotFoundPage onHome={() => navigate('/')} />
  }

  return (
    <Shell user={auth.user} storeName={auth.store.name} businessDate={auth.store.businessDate} path={path} navigate={navigate} onLock={onLock} onLogout={onLogout}>
      {page}
    </Shell>
  )
}
