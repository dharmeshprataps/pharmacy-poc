import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { User } from '../api'
import { formatBusinessDate, initials, roleLabel } from '../api'
import { Icon } from './Icons'
import { MODULES, canAccess, visibleNav } from '../routes'
import { GUIDE_COMBO, HELP_PATH, NAV_SHORTCUTS, NAV_TOGGLE_COMBO, SCREEN_SHORTCUT_GROUPS, focusPrimarySearch, isTypingTarget, moveTableRowFocus } from '../keyboard'
import ShortcutGuide, { type ShortcutGroup } from './ShortcutGuide'
import { POS_SHORTCUTS } from '../pages/pos-shortcuts'

const NAV_COLLAPSE_KEY = 'pharmacy.nav.collapsed'

interface ShellProps {
  user: User
  storeName: string
  businessDate: string
  path: string
  navigate: (path: string) => void
  onLock: () => Promise<void>
  onLogout: () => Promise<void>
  children: ReactNode
}

function BrandMark({ size = 36 }: { size?: number }) {
  return (
    <span className="brand-mark" style={{ width: size, height: size }} aria-hidden="true">
      <svg viewBox="0 0 40 40" width={size} height={size} fill="none">
        <rect width="40" height="40" rx="11" fill="currentColor" />
        <path d="M20 10.5v19M10.5 20h19" stroke="#0b3735" strokeWidth="5.2" strokeLinecap="round" />
        <circle cx="29" cy="11" r="3" fill="#e7ad78" />
      </svg>
    </span>
  )
}

export { BrandMark }

export default function Shell({ user, storeName, businessDate, path, navigate, onLock, onLogout, children }: ShellProps) {
  const [online, setOnline] = useState(typeof navigator === 'undefined' ? true : navigator.onLine)
  const [menuOpen, setMenuOpen] = useState(false)
  const [mobileNav, setMobileNav] = useState(false)
  const [busy, setBusy] = useState<'lock' | 'logout' | null>(null)
  const [navCollapsed, setNavCollapsed] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(NAV_COLLAPSE_KEY) === '1'
    } catch {
      return false
    }
  })
  const [guideOpen, setGuideOpen] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  const userChipRef = useRef<HTMLButtonElement>(null)
  const pendingMenuFocus = useRef(false)
  const sections = visibleNav(user.permissions)
  const primaryRole = user.roles.includes('owner') ? 'owner' : user.roles[0] ?? ''

  const navShortcuts = useMemo(
    () =>
      NAV_SHORTCUTS.filter((shortcut) => {
        if (shortcut.path === '/') return true
        const target = MODULES.find((item) => item.path === shortcut.path)
        return Boolean(target && canAccess(user.permissions, target.permissions))
      }),
    [user.permissions],
  )

  const shortcutGroups = useMemo<ShortcutGroup[]>(
    () => [
      {
        title: 'Go to',
        hint: 'Alt+Shift combinations work even while a field is focused and never override browser or OS shortcuts.',
        items: [
          ...navShortcuts.map((shortcut) => ({ combo: shortcut.combo, label: shortcut.label })),
          { combo: NAV_TOGGLE_COMBO, label: 'Collapse or expand the navigation sidebar' },
          { combo: GUIDE_COMBO, label: 'Show this keyboard shortcut guide' },
        ],
      },
      {
        title: 'On every screen',
        items: [
          { combo: '/', label: 'Jump to the primary search box (when the screen has one)' },
          { combo: '↑ / ↓', label: 'Move between the buttons and links of table rows' },
          { combo: 'Home / End', label: 'Jump to the first or last selectable table row' },
          { combo: '?', label: 'Show this guide (when not typing in a field)' },
          { combo: 'Esc', label: 'Close a dialog or menu' },
        ],
      },
      {
        // One source of truth with the counter handlers (BillingPage) — never drifts from what F1/F2/F3 do.
        title: 'Counter billing',
        hint: 'Counter shortcuts from the counter billing workspace: F1/F2/F3 work while a field is focused; ↑/↓ also selects result rows.',
        items: POS_SHORTCUTS.map((shortcut) => ({ combo: shortcut.keys, label: `${shortcut.action} — ${shortcut.detail}` })),
      },
      ...SCREEN_SHORTCUT_GROUPS,
      {
        title: 'Daily close',
        items: [
          { combo: 'Enter', label: 'In counted cash, submit the close. A variance reason is always shown and required when counted cash differs from expected.' },
          { combo: 'Tab', label: 'Move through counted cash → variance reason → Close shift & reconcile' },
        ],
      },
    ],
    [navShortcuts],
  )

  useEffect(() => {
    try {
      window.localStorage.setItem(NAV_COLLAPSE_KEY, navCollapsed ? '1' : '0')
    } catch {
      /* private mode or storage disabled — the toggle still works for this session */
    }
  }, [navCollapsed])

  useEffect(() => {
    // Pages (e.g. Counter billing's "Shortcut guide" button) ask the shell to open the one published guide.
    const openGuideFromPage = () => setGuideOpen(true)
    window.addEventListener('pharmacy:open-shortcut-guide', openGuideFromPage)
    return () => window.removeEventListener('pharmacy:open-shortcut-guide', openGuideFromPage)
  }, [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || guideOpen) return
      if (event.altKey && event.shiftKey && !event.ctrlKey && !event.metaKey) {
        const key = event.key.toLowerCase()
        if (key === 'k') {
          event.preventDefault()
          setGuideOpen(true)
          return
        }
        if (key === 'm') {
          event.preventDefault()
          setNavCollapsed((value) => !value)
          return
        }
        const shortcut = navShortcuts.find((item) => item.key === key)
        if (shortcut) {
          event.preventDefault()
          navigate(shortcut.path)
        }
        return
      }
      if (event.code === 'F1') {
        // F1 opens the published guide from any field (including while typing in billing search).
        event.preventDefault()
        setGuideOpen(true)
        return
      }
      if (isTypingTarget(event.target)) return
      // Some keyboard layouts/automation emit Shift+/ as key "/" with shiftKey; treat both as "?".
      if (event.key === '?' || (event.key === '/' && event.shiftKey)) {
        event.preventDefault()
        setGuideOpen(true)
        return
      }
      if (event.key === '/') {
        if (focusPrimarySearch()) event.preventDefault()
        return
      }
      moveTableRowFocus(event)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [guideOpen, navShortcuts, navigate])

  useEffect(() => {
    const update = () => setOnline(navigator.onLine)
    window.addEventListener('online', update)
    window.addEventListener('offline', update)
    return () => {
      window.removeEventListener('online', update)
      window.removeEventListener('offline', update)
    }
  }, [])

  useEffect(() => {
    setMenuOpen(false)
    setMobileNav(false)
    setGuideOpen(false)
  }, [path])

  useEffect(() => {
    if (!menuOpen) return
    const close = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) setMenuOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      setMenuOpen(false)
      userChipRef.current?.focus()
    }
    document.addEventListener('mousedown', close)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', close)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [menuOpen])

  useEffect(() => {
    if (!menuOpen || !pendingMenuFocus.current) return
    pendingMenuFocus.current = false
    const first = menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not([disabled])')
    first?.focus()
  }, [menuOpen])

  const onMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      setMenuOpen(false)
      userChipRef.current?.focus()
      return
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])') ?? [])
    if (items.length === 0) return
    event.preventDefault()
    const current = items.indexOf(document.activeElement as HTMLElement)
    let next = current
    if (event.key === 'ArrowDown') next = current < 0 ? 0 : (current + 1) % items.length
    else if (event.key === 'ArrowUp') next = current < 0 ? items.length - 1 : (current - 1 + items.length) % items.length
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = items.length - 1
    items[next]?.focus()
  }

  const handleLock = async () => {
    setBusy('lock')
    try {
      await onLock()
    } finally {
      setBusy(null)
    }
  }

  const handleLogout = async () => {
    setBusy('logout')
    try {
      await onLogout()
    } finally {
      setBusy(null)
    }
  }

  const link = (to: string) => (event: React.MouseEvent<HTMLAnchorElement>) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return
    event.preventDefault()
    navigate(to)
  }

  return (
    <div className={`app-shell ${navCollapsed ? 'shell-compact' : ''}`}>
      <a className="skip-link" href="#main-content">
        Skip to main content
      </a>
      <aside id="workspace-sidebar" className={`sidebar ${mobileNav ? 'sidebar-open' : ''} ${navCollapsed ? 'sidebar-collapsed' : ''}`} aria-label="Workspace navigation">
        <div className="sidebar-brand">
          <BrandMark />
          <div className="sidebar-brand-text">
            <strong>Pharmacy POC</strong>
            <span>Offline workspace</span>
          </div>
          <button className="sidebar-close icon-button" type="button" onClick={() => setMobileNav(false)} aria-label="Close navigation">
            <Icon name="close" size={18} />
          </button>
        </div>

        <nav className="sidebar-nav" aria-label="Primary">
          {sections.map((section) => (
            <div className="nav-section" key={section.label}>
              <div className="nav-section-label">{section.label}</div>
              <div className="nav-items">
                {section.items.map((item) => {
                  const active = path === item.path || (item.path !== '/' && path.startsWith(item.path + '/'))
                  return (
                    <a
                      key={item.path}
                      href={item.path}
                      className={`nav-item ${active ? 'nav-item-active' : ''}`}
                      aria-current={active ? 'page' : undefined}
                      title={navCollapsed ? item.label : undefined}
                      onClick={link(item.path)}
                    >
                      <Icon name={item.icon} size={19} />
                      <span>{item.label}</span>
                    </a>
                  )
                })}
              </div>
            </div>
          ))}
        </nav>

        <div className="sidebar-foot">
          <a className="sidebar-help-link" href={HELP_PATH} onClick={link(HELP_PATH)} title="Keyboard shortcuts, scanner recovery and 1024/125% layouts">
            <Icon name="keyboard" size={16} />
            <span>Keyboard &amp; scanner guide</span>
          </a>
          <div className="local-card">
            <span className="local-card-icon">
              <Icon name="shield" size={17} />
            </span>
            <div>
              <strong>Local-first by design</strong>
              <span>Core records stay on this PC.</span>
            </div>
          </div>
          <div className="sidebar-meta">
            <span>Build 0.1 · SQLite ledger</span>
            <span className={online ? 'dot dot-ok' : 'dot dot-warn'} aria-hidden="true" />
          </div>
        </div>
      </aside>

      {mobileNav && <button className="sidebar-scrim" type="button" aria-label="Close navigation" onClick={() => setMobileNav(false)} />}

      <div className="app-body">
        <header className="topbar">
          <div className="topbar-left">
            <button className="icon-button mobile-menu-button" type="button" onClick={() => setMobileNav(true)} aria-label="Open navigation">
              <Icon name="menu" size={21} />
            </button>
            <button
              type="button"
              className="icon-button nav-collapse-button"
              aria-label={navCollapsed ? 'Expand navigation' : 'Collapse navigation'}
              aria-pressed={navCollapsed}
              aria-controls="workspace-sidebar"
              title={`${navCollapsed ? 'Expand' : 'Collapse'} navigation (${NAV_TOGGLE_COMBO})`}
              onClick={() => setNavCollapsed((value) => !value)}
            >
              <Icon name="sidebar" size={19} />
            </button>
            <div className="topbar-store">
              <span className="topbar-eyebrow">Workspace</span>
              <span className="topbar-store-name">{storeName}</span>
            </div>
            <span className="topbar-rule" aria-hidden="true" />
            <div className="topbar-date" title="Business date used for new transactions">
              <Icon name="clock" size={16} />
              <span className="topbar-eyebrow">Business day</span>
              <strong>{formatBusinessDate(businessDate)}</strong>
            </div>
          </div>

          <div className="topbar-right">
            <button
              type="button"
              className="icon-button shortcut-guide-button"
              onClick={() => setGuideOpen(true)}
              aria-label="Keyboard shortcuts"
              aria-haspopup="dialog"
              title={`Keyboard shortcuts (?) · ${GUIDE_COMBO}`}
            >
              <Icon name="keyboard" size={18} />
            </button>
            <span className={`connectivity-pill ${online ? 'connectivity-online' : 'connectivity-offline'}`} title="Core workflows run from this PC; internet is optional.">
              <Icon name={online ? 'shield' : 'wifiOff'} size={14} />
              {online ? 'Offline-ready' : 'Local mode'}
            </span>

            <div className="user-menu" ref={menuRef}>
              <button
                type="button"
                className="user-chip"
                ref={userChipRef}
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                onClick={() => setMenuOpen((open) => !open)}
                onKeyDown={(event) => {
                  if (event.key === 'ArrowDown') {
                    event.preventDefault()
                    pendingMenuFocus.current = true
                    setMenuOpen(true)
                  } else if (event.key === 'Escape' && menuOpen) {
                    event.preventDefault()
                    setMenuOpen(false)
                  }
                }}
              >
                <span className="avatar" aria-hidden="true">
                  {initials(user.displayName)}
                </span>
                <span className="user-chip-text">
                  <strong>{user.displayName}</strong>
                  <span>{roleLabel(primaryRole)}</span>
                </span>
                <Icon name="chevronDown" size={15} />
              </button>
              {menuOpen && (
                <div className="user-popover" role="menu" aria-label="Account menu" onKeyDown={onMenuKeyDown}>
                  <div className="user-popover-head">
                    <span className="avatar avatar-large" aria-hidden="true">
                      {initials(user.displayName)}
                    </span>
                    <div>
                      <strong>{user.displayName}</strong>
                      <span>@{user.username}</span>
                    </div>
                  </div>
                  <div className="user-popover-roles">
                    {user.roles.map((role) => (
                      <span className="role-chip" key={role}>
                        {roleLabel(role)}
                      </span>
                    ))}
                  </div>
                  <div className="popover-divider" />
                  <button
                    type="button"
                    className="popover-item"
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(false)
                      navigate(HELP_PATH)
                    }}
                  >
                    <Icon name="keyboard" size={17} />
                    Keyboard &amp; scanner guide
                    <span className="popover-hint">Shortcuts, scanner &amp; 125% layouts</span>
                  </button>
                  <button type="button" className="popover-item" onClick={handleLock} disabled={busy !== null} role="menuitem">
                    <Icon name="lock" size={17} />
                    {busy === 'lock' ? 'Locking…' : 'Lock workspace'}
                    <span className="popover-hint">Protect patient data</span>
                  </button>
                  <button type="button" className="popover-item popover-item-danger" onClick={handleLogout} disabled={busy !== null} role="menuitem">
                    <Icon name="logout" size={17} />
                    {busy === 'logout' ? 'Signing out…' : 'Switch user / sign out'}
                  </button>
                </div>
              )}
            </div>

            <button type="button" className="icon-button lock-quick" onClick={handleLock} disabled={busy !== null} aria-label="Lock workspace" title="Lock workspace">
              <Icon name="lock" size={18} />
            </button>
          </div>
        </header>

        <main id="main-content" className="main-content" tabIndex={-1}>
          <div className="page-container">{children}</div>
        </main>
      </div>

      <ShortcutGuide
        open={guideOpen}
        onClose={() => setGuideOpen(false)}
        onOpenHelp={() => {
          setGuideOpen(false)
          navigate(HELP_PATH)
        }}
        groups={shortcutGroups}
      />
    </div>
  )
}
