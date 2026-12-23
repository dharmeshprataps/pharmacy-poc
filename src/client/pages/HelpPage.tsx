import type { User } from '../api'
import { Icon, type IconName } from '../components/Icons'
import { PageHeader } from '../components/Ui'
import { GUIDE_COMBO, NAV_SHORTCUTS, NAV_TOGGLE_COMBO, SCREEN_SHORTCUT_GROUPS, comboKeys } from '../keyboard'
import { POS_SHORTCUT_GROUPS, POS_SHORTCUTS } from './pos-shortcuts'

interface HelpPageProps {
  user: User
  navigate: (to: string) => void
}

function Kbd({ combo }: { combo: string }) {
  return (
    <span className="help-keys">
      {comboKeys(combo).map((key, index) => (
        <span key={`${key}-${index}`}>
          {index > 0 && <span className="help-key-plus">+</span>}
          <kbd>{key}</kbd>
        </span>
      ))}
    </span>
  )
}

interface Journey {
  title: string
  icon: IconName
  route: string
  start: string
  steps: string[]
  keys: string
}

const JOURNEYS: Journey[] = [
  {
    title: 'Medicine lookup & add',
    icon: 'search',
    route: '/billing',
    start: 'Counter opens with product search focused.',
    steps: ['Type a name, strength, SKU or barcode', '↑/↓ highlights a variant, or scan a barcode + Enter', 'Enter adds the highlighted variant', 'Type the quantity and press Enter to confirm the FEFO lot and return to search'],
    keys: '/ · ↑/↓ · Enter',
  },
  {
    title: 'Counter checkout',
    icon: 'billing',
    route: '/billing',
    start: 'Add at least one line, or resume a held bill with F3.',
    steps: ['Alt+C chooses the customer', 'Alt+T jumps to the cash tender', 'Ctrl+Enter posts once (the in-flight guard ignores a repeated press)', 'The posted bill keeps print and Open invoice actions in focus order'],
    keys: 'Alt+C · Alt+T · Ctrl+Enter',
  },
  {
    title: 'Hold & resume a bill',
    icon: 'orders',
    route: '/billing',
    start: 'Build the cart, then hold it before the customer steps away.',
    steps: ['F2 holds the current bill (no stock is reserved)', 'F3 opens the held-bill list', '↑/↓ + Enter resumes a held bill; Esc closes the list', 'Reload-safe: the draft stays with its lines and customer'],
    keys: 'F2 · F3 · ↑/↓ · Enter',
  },
  {
    title: 'Receive a supplier bill',
    icon: 'receiving',
    route: '/receiving',
    start: 'Open Receive stock; the purchase list search is focused by / .',
    steps: ['Choose New purchase draft; the supplier field is focused', 'Tab to invoice number, then Enter moves cell by cell through the purchase grid', 'Ctrl+Enter saves & validates; fix any row issue that receives focus', 'Review the totals and Post once; the draft stays editable until it is valid'],
    keys: '/ · Tab · Enter · Shift+Enter · Ctrl+Enter',
  },
  {
    title: 'Expiry, shortage & reorder lookup',
    icon: 'expiry',
    route: '/expiry',
    start: 'Open Expiry & supplier returns or Short book & purchase orders from the sidebar.',
    steps: ['Tab to the window chips (30/60/90/all) and press Enter or Space', 'The lot table scrolls inside its own region; page headers stay put', 'Open Short book → Add shortage and choose a medicine by keyboard', 'Reorder proposals keep the demand, lead-time and inbound arithmetic visible before ordering'],
    keys: 'Tab · ↑/↓ · Enter',
  },
  {
    title: 'Invoice search, detail & return',
    icon: 'invoices',
    route: '/invoices',
    start: 'Press / to jump to the invoice-number search box.',
    steps: ['Type the invoice number and press Enter to search', '↓ moves to the first matching invoice’s Open button; ↑/↓/Home/End move between rows', 'Enter opens the detail and moves focus into it', 'Tab to the return quantity → refund mode → reason → Create return', 'Esc closes the detail and returns focus to its Open button'],
    keys: '/ · Enter · ↓ · Tab · Esc',
  },
  {
    title: 'Daily close',
    icon: 'closing',
    route: '/closing',
    start: 'Open Daily close from the sidebar or the Overview card.',
    steps: ['Counted cash is focused when a shift is open', 'Type the count and press Enter to close; a non-zero variance requires a reason', 'Enter in the reason closes; the closed summary opens below the list', 'If the drawer moved since load, the server expected amount wins and the counted value is kept'],
    keys: 'Enter · Tab',
  },
] as const

const PERSISTED_STATE: Array<{ label: string; where: string; detail: string }> = [
  { label: 'Invoice search & selected invoice', where: '/invoices?invoiceNo=…&from=…&to=…&status=…&sale=…', detail: 'Reload or Back reopens the same filtered list and invoice detail.' },
  { label: 'Report tab & date range', where: '/reports?tab=sales&from=…&to=…', detail: 'A refresh restores the same report and dates; preset chips keep their pressed state.' },
  { label: 'Shift filter & selected shift', where: '/closing?shiftStatus=closed&shift=…', detail: 'Reload restores the filter and reopens the selected closed-shift summary.' },
  { label: 'Purchase filters & selected draft', where: '/receiving?q=…&status=…&supplier=…&purchase=…', detail: 'A refresh keeps the search, filters and the open draft.' },
  { label: 'Scanner tab & filters', where: '/scanner?tab=devices&status=…&channel=…', detail: 'Reload returns to the same scanner tab and filter set.' },
  { label: 'Settings section', where: '/settings?tab=users', detail: 'Reload returns to the same settings tab (store, series, users, audit, backup, updates).' },
  { label: 'Catalogue search', where: '/catalogue?q=…', detail: 'A catalogue lookup can be linked or reopened after a refresh.' },
  { label: 'Scroll position', where: 'sessionStorage per tab', detail: 'Returning to a long list or report restores where you were — unless the page itself scrolled you (e.g. an opened detail).' },
  { label: 'Collapsed sidebar', where: 'localStorage', detail: 'The collapsed navigation rail stays collapsed across reloads and devices in this browser.' },
]

export default function HelpPage({ user, navigate }: HelpPageProps) {
  const openGuide = () => window.dispatchEvent(new CustomEvent('pharmacy:open-shortcut-guide'))

  return (
    <div className="help-page" data-testid="help-page">
      <PageHeader
        eyebrow="SYS-02 · Keyboard, scanner & 1024/125% display"
        title="Keyboard & scanner guide"
        description="How to finish the priority counter, stock and close tasks without a mouse, how the barcode-wedge scanner and unknown-code recovery work, and where the workspace remembers your filters, tab, selection and scroll position."
        actions={
          <>
            <button type="button" className="btn btn-secondary" onClick={openGuide}>
              <Icon name="keyboard" size={16} /> Open shortcut overlay <kbd>{GUIDE_COMBO}</kbd>
            </button>
            <button type="button" className="btn btn-primary" onClick={() => navigate('/billing')}>
              <Icon name="billing" size={16} /> Go to counter billing
            </button>
          </>
        }
      />

      <div className="help-layout">
        <nav className="help-toc panel" aria-label="Guide sections">
          <span className="eyebrow">On this page</span>
          <a href="#help-shortcuts">1 · Keyboard shortcuts</a>
          <a href="#help-journeys">2 · Priority journeys</a>
          <a href="#help-scanner">3 · Scanner & unknown codes</a>
          <a href="#help-focus">4 · Focus, Enter & Escape</a>
          <a href="#help-persistence">5 · Remembered state</a>
          <a href="#help-layouts">6 · 1024×768 & 125%</a>
          <p className="help-toc-note">
            Signed in as {user.displayName}. The shortcut overlay is available on every screen with <Kbd combo="F1" />, <Kbd combo="?" /> or the keyboard button in the top bar.
          </p>
        </nav>

        <div className="help-content">
          <section className="panel help-section" id="help-shortcuts" aria-labelledby="help-shortcuts-title">
            <div className="panel-heading">
              <div>
                <span className="eyebrow">Published shortcut guide</span>
                <h2 id="help-shortcuts-title">Keyboard shortcuts</h2>
                <p className="panel-sub">Alt+Shift combinations are used for navigation because they do not type characters into a field and do not collide with browser or Windows shortcuts. Plain keys such as /, ?, and Esc are ignored while you are typing.</p>
              </div>
            </div>
            <div className="help-group-grid">
              <div className="help-group">
                <h3>Go to</h3>
                <ul className="help-shortcut-list">
                  {NAV_SHORTCUTS.map((shortcut) => (
                    <li key={shortcut.id}>
                      <Kbd combo={shortcut.combo} />
                      <span>{shortcut.label}</span>
                    </li>
                  ))}
                  <li>
                    <Kbd combo={NAV_TOGGLE_COMBO} />
                    <span>Collapse or expand the navigation sidebar</span>
                  </li>
                  <li>
                    <Kbd combo={GUIDE_COMBO} />
                    <span>Open this shortcut overlay (also F1 or ?)</span>
                  </li>
                </ul>
              </div>
              <div className="help-group">
                <h3>On every screen</h3>
                <ul className="help-shortcut-list">
                  <li>
                    <Kbd combo="/" />
                    <span>Jump to the primary search box (when the screen has one)</span>
                  </li>
                  <li>
                    <Kbd combo="↑ / ↓" />
                    <span>Move between the buttons and links of table rows</span>
                  </li>
                  <li>
                    <Kbd combo="Home / End" />
                    <span>First or last selectable table row</span>
                  </li>
                  <li>
                    <Kbd combo="?" />
                    <span>Open the shortcut overlay when not typing in a field</span>
                  </li>
                  <li>
                    <Kbd combo="Esc" />
                    <span>Close the overlay, account menu or invoice detail</span>
                  </li>
                </ul>
              </div>
              {SCREEN_SHORTCUT_GROUPS.filter((group) => group.title !== 'Scanner & unknown codes').map((group) => (
                <div className="help-group" key={group.title}>
                  <h3>{group.title}</h3>
                  {group.hint && <p className="help-group-hint">{group.hint}</p>}
                  <ul className="help-shortcut-list">
                    {group.items.map((item) => (
                      <li key={`${group.title}-${item.combo}-${item.label}`}>
                        <Kbd combo={item.combo} />
                        <span>{item.label}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>

            <details className="help-details">
              <summary>
                <Icon name="billing" size={16} /> Counter billing shortcuts ({POS_SHORTCUTS.length})
              </summary>
              <div className="help-group-grid">
                {POS_SHORTCUT_GROUPS.map((group) => (
                  <div className="help-group" key={group}>
                    <h3>{group}</h3>
                    <ul className="help-shortcut-list">
                      {POS_SHORTCUTS.filter((shortcut) => shortcut.group === group).map((shortcut) => (
                        <li key={shortcut.keys + shortcut.action}>
                          <Kbd combo={shortcut.keys} />
                          <span>
                            <strong>{shortcut.action}</strong>
                            <small>{shortcut.detail}</small>
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            </details>
          </section>

          <section className="panel help-section" id="help-journeys" aria-labelledby="help-journeys-title">
            <div className="panel-heading">
              <div>
                <span className="eyebrow">Keyboard-only journeys</span>
                <h2 id="help-journeys-title">Priority tasks, start to finish</h2>
                <p className="panel-sub">Each journey is exercised by the Playwright keyboard-only tests without pointer clicks. Keystroke counts and elapsed times are recorded in the SYS-02 pilot validation report.</p>
              </div>
            </div>
            <ol className="help-journeys">
              {JOURNEYS.map((journey) => (
                <li key={journey.title} className="help-journey" data-testid="help-journey">
                  <div className="help-journey-head">
                    <h3>
                      <Icon name={journey.icon} size={17} /> {journey.title}
                    </h3>
                    <span className="help-journey-route">{journey.route}</span>
                  </div>
                  <p className="help-journey-start">{journey.start}</p>
                  <ol>
                    {journey.steps.map((step) => (
                      <li key={step}>{step}</li>
                    ))}
                  </ol>
                  <div className="help-journey-keys">
                    <span>Keys:</span> <Kbd combo={journey.keys} />
                  </div>
                </li>
              ))}
            </ol>
            <p className="help-callout">
              <Icon name="info" size={15} />
              <span className="help-callout-text">
                A keyboard-wedge scanner is optional. Every lookup and tab also works from the keyboard; the scanner simply types a barcode and Enter faster than a person can.
              </span>
            </p>
          </section>

          <section className="panel help-section" id="help-scanner" aria-labelledby="help-scanner-title">
            <div className="panel-heading">
              <div>
                <span className="eyebrow">Barcode wedge & recovery</span>
                <h2 id="help-scanner-title">Scanner emulation & unknown codes</h2>
                <p className="panel-sub">A standard USB keyboard-wedge scanner types the barcode into the focused field and finishes with Enter. No driver, browser extension, camera or network service is involved.</p>
              </div>
            </div>
            <div className="help-two-col">
              <div>
                <h3>Scanning at the counter</h3>
                <ol className="help-numbered">
                  <li>
                    Open <strong>Counter billing</strong>; <strong>Search products</strong> is focused automatically. Press <Kbd combo="/" /> if focus is elsewhere.
                  </li>
                  <li>
                    Scan the pack barcode. The scanner types the digits and sends Enter — often before the normal 250 ms search debounce would run.
                  </li>
                  <li>
                    <strong>Enter flushes the lookup immediately.</strong> An exact barcode/SKU match (or the only result) is added to the bill; multiple matches highlight the first row for ↑/↓ + Enter instead of guessing.
                  </li>
                  <li>
                    Focus moves to the new line’s quantity so you can type the quantity and press Enter to confirm the lot. The search box is clear for the next scan.
                  </li>
                </ol>
                <p className="help-callout">
                  <Icon name="shield" size={15} />
                  <span className="help-callout-text">
                    The lookup is read-only. Scanning never creates a product, stock movement or sale; the sale still commits only through the normal idempotent Post action.
                  </span>
                </p>
              </div>
              <div>
                <h3>Unknown code recovery</h3>
                <p>
                  If no medicine matches the code, the search box keeps the code and a recovery panel appears — the operator is never sent to a dead end or shown a fabricated match.
                </p>
                <ul className="help-bullets">
                  <li>
                    <strong>Retry code</strong> — runs the same lookup again (also simply press <Kbd combo="Enter" /> in the search box). Useful after re-scanning the pack.
                  </li>
                  <li>
                    <strong>Search by name</strong> — clears the box and returns focus there so you can type the medicine name, strength, SKU or rack.
                  </li>
                  <li>
                    <strong>Open catalogue search</strong> — opens Medicine catalogue pre-filtered with the same code, where a permitted user can check archived items or add a missing product.
                  </li>
                  <li>
                    <strong>Esc</strong> clears the code; the bill stays exactly as it was.
                  </li>
                </ul>
                <p className="help-callout">
                  <Icon name="barcode" size={15} />
                  <span className="help-callout-text">
                    Internal SKU/lot labels (PSKU-… / PLOT-…, QR) are resolved on{' '}
                    <a
                      href="/labels"
                      onClick={(event) => {
                        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return
                        event.preventDefault()
                        navigate('/labels')
                      }}
                    >
                      Labels &amp; barcodes
                    </a>
                    , not in the medicine search. A label resolves to the exact lot; a manufacturer barcode resolves to the saleable variant.
                  </span>
                </p>
              </div>
            </div>
            <div className="help-group">
              <h3>Scanner & unknown-code keys</h3>
              <ul className="help-shortcut-list">
                {SCREEN_SHORTCUT_GROUPS.find((group) => group.title === 'Scanner & unknown codes')?.items.map((item) => (
                  <li key={item.combo + item.label}>
                    <Kbd combo={item.combo} />
                    <span>{item.label}</span>
                  </li>
                ))}
              </ul>
            </div>
          </section>

          <section className="panel help-section" id="help-focus" aria-labelledby="help-focus-title">
            <div className="panel-heading">
              <div>
                <span className="eyebrow">Focus contract</span>
                <h2 id="help-focus-title">Focus, Enter, Escape & dialogs</h2>
                <p className="panel-sub">The same rules apply on every screen so a keyboard user can predict where focus lands and how to get back.</p>
              </div>
            </div>
            <div className="help-rule-grid">
              <div className="help-rule">
                <h3>Visible focus</h3>
                <p>Every interactive control shows a 2–3 px accent outline when focused. Table rows highlight the focused row and its action button so the current line is never colour-only.</p>
              </div>
              <div className="help-rule">
                <h3>Primary input autofocus</h3>
                <p>Counter billing focuses product search, Daily close focuses counted cash, and a new purchase draft focuses the supplier. The late autofocus timer never steals focus from a keyboard-selected result row.</p>
              </div>
              <div className="help-rule">
                <h3>Escape & Enter</h3>
                <p>Esc closes the shortcut overlay, the account menu, the held-bill list and an opened invoice detail; focus returns to the control that opened it. Enter submits the focused form or activates the focused button; an unknown scan code is retried with Enter.</p>
              </div>
              <div className="help-rule">
                <h3>Dialogs cannot trap focus</h3>
                <p>The shortcut overlay moves focus into the dialog, cycles Tab/Shift+Tab inside it, closes on Esc and restores focus to the button that opened it. The account menu closes on Esc and returns focus to the user chip. Nothing behind an overlay is reachable while it is open.</p>
              </div>
              <div className="help-rule">
                <h3>No accidental double post</h3>
                <p>Posting actions use an in-flight lock and a stable idempotency key: a repeated Ctrl+Enter or double click cannot create a second sale, return, purchase or close. A failed post keeps the cart/draft intact for retry.</p>
              </div>
              <div className="help-rule">
                <h3>Long text stays readable</h3>
                <p>Long medicine, customer and supplier names wrap inside their row/card; long validation and server errors wrap inside the alert and never cover the primary action. Essential actions stay above the fold at 1024×768 and the 125% equivalent.</p>
              </div>
            </div>
          </section>

          <section className="panel help-section" id="help-persistence" aria-labelledby="help-persistence-title">
            <div className="panel-heading">
              <div>
                <span className="eyebrow">State that is remembered</span>
                <h2 id="help-persistence-title">Filters, tabs, selection & scroll</h2>
                <p className="panel-sub">Working state lives in the URL query string (filters, tabs, selected rows) and in per-tab sessionStorage (scroll position). A refresh, browser Back/Forward or a short trip to another screen brings you back to the same working view.</p>
              </div>
            </div>
            <div className="table-wrap">
              <table className="data-table help-persist-table">
                <thead>
                  <tr>
                    <th>State</th>
                    <th>Where it is kept</th>
                    <th>What survives</th>
                  </tr>
                </thead>
                <tbody>
                  {PERSISTED_STATE.map((row) => (
                    <tr key={row.label}>
                      <td>
                        <strong>{row.label}</strong>
                      </td>
                      <td>
                        <code>{row.where}</code>
                      </td>
                      <td>{row.detail}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="help-callout">
              <Icon name="shield" size={15} />
              <span className="help-callout-text">
                Nothing here leaves this PC: there is no remote font, image, CDN, analytics or cloud sync. URL parameters contain only local filter values and opaque record ids; no patient or prescription data is put in the address bar.
              </span>
            </p>
          </section>

          <section className="panel help-section" id="help-layouts" aria-labelledby="help-layouts-title">
            <div className="panel-heading">
              <div>
                <span className="eyebrow">Small screens & Windows scaling</span>
                <h2 id="help-layouts-title">1024×768 and the 125% equivalent</h2>
                <p className="panel-sub">At 125% Windows scaling a 1366×768 display exposes roughly a 1093×614 CSS viewport; a 1024×768 display at 125% exposes roughly 819×614. Layouts are checked at 1366×768, 1024×768 and 1093×614, with the widest table scrolling inside its own region rather than the page.</p>
              </div>
            </div>
            <div className="help-rule-grid">
              <div className="help-rule">
                <h3>No page-level horizontal scroll</h3>
                <p>The shell, page header, tabs and primary actions fit the viewport at 1024×768 and 1093×614. Wide data tables (invoices, purchase grid, expiry queue, reports) scroll horizontally inside their own wrapper with sticky headers where useful.</p>
              </div>
              <div className="help-rule">
                <h3>Primary task, result & action visible</h3>
                <p>Counter billing keeps search, the bill total and Post in view; Daily close keeps the close bar above the fold; Overview, receiving, reorder and expiry keep their primary action and result cards reachable without page-level sideways scrolling.</p>
              </div>
              <div className="help-rule">
                <h3>Collapsible navigation</h3>
                <p>Collapse the sidebar from the top bar or with Alt+Shift+M. Labels remain as accessible names and tooltips; the choice persists across reloads.</p>
              </div>
              <div className="help-rule">
                <h3>What is not yet claimed</h3>
                <p>These are automated CSS-viewport equivalents on this developer machine. A physical Windows PC at 125% scaling, a real USB keyboard-wedge scanner, a real printer and the 4 GB/HDD latency baseline remain open under SYS-02/SYS-10 and must be measured on target hardware.</p>
              </div>
            </div>
          </section>
        </div>
      </div>
    </div>
  )
}
