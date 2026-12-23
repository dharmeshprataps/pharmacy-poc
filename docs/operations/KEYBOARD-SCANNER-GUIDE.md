# Keyboard & scanner guide (SYS-02 / #72)

This is the durable copy of the in-app guide at **`/help`** (sidebar footer → *Keyboard & scanner guide*, the account menu, or the *Full keyboard & scanner guide* button in the shortcut overlay). The in-app page is the operator-facing source; this file records the published shortcuts and contracts for review.

The same shortcut data is rendered from `src/client/keyboard.ts` and `src/client/pages/pos-shortcuts.ts`, so the guide cannot drift from the handlers.

## How shortcuts work

- `Alt+Shift+<letter>` navigation works even while a field is focused and never types a character. Plain keys (`/`, `?`, `Esc`) are ignored while you are typing in an input, textarea, select or contenteditable field.
- `F1`, `?` or the top-bar keyboard button opens the shortcut overlay from any screen. `Esc` closes it and returns focus to the control that opened it.
- No browser/OS shortcut is overridden: Alt+Shift combinations are not claimed by Chromium, Windows or macOS.
- A barcode scanner is optional. Every lookup and tab also works from the keyboard.

### Go to

| Shortcut | Destination |
| --- | --- |
| `Alt+Shift+O` | Overview |
| `Alt+Shift+B` | Counter billing |
| `Alt+Shift+I` | Invoices, reprints & returns |
| `Alt+Shift+R` | Receive stock — purchase entry |
| `Alt+Shift+S` | Shortage book, reorder & purchase orders |
| `Alt+Shift+E` | Expiry & supplier claims |
| `Alt+Shift+D` | Daily close |
| `Alt+Shift+P` | Reports & exports |
| `Alt+Shift+M` | Collapse / expand the navigation sidebar |
| `Alt+Shift+K` | Keyboard shortcut overlay (also `F1` or `?`) |

### On every screen

| Key | Action |
| --- | --- |
| `/` | Jump to the primary search box on the current screen |
| `↑` / `↓` | Move between the buttons/links of table rows |
| `Home` / `End` | First / last selectable table row |
| `?` | Open the shortcut overlay when not typing |
| `Esc` | Close the overlay, account menu or an opened invoice detail |

## Priority keyboard-only journeys

| Journey | Route | Keys (minimum) |
| --- | --- | --- |
| Medicine lookup & add | `/billing` | `/` → type → `↑`/`↓` → `Enter` → qty → `Enter` (confirms the FEFO lot) |
| Counter checkout | `/billing` | `Alt+C` customer → `Alt+T` cash tender → `Ctrl+Enter` post (in-flight guard allows one sale) |
| Hold & resume | `/billing` | `F2` hold → `F3` held bills → `↑`/`↓` → `Enter` resume; `Esc` closes the list |
| Receive a supplier bill | `/receiving` | `/` search, then `New purchase draft` → supplier focused → `Tab` invoice no → `Enter` next cell / `Shift+Enter` previous → `Ctrl+Enter` save & validate → `Post` once |
| Expiry lookup | `/expiry` | `Alt+Shift+E` → `Tab` to the queue tab → `Tab` to the window chip → `Enter` |
| Reports lookup | `/reports` | `Alt+Shift+P` → `←`/`→` report tabs → `Tab` to a date preset → `Enter` |
| Invoice search, detail & return | `/invoices` | `/` → invoice no → `Enter` → `↓` → `Enter` detail → `Tab` to return qty → refund mode → reason → `Enter` `Create return` |
| Daily close | `/closing` | counted cash autofocus → type → `Enter` → reason (if variance) → `Enter`; `Tab` through counted cash → reason → Close shift & reconcile |

The automated keystroke/time counts are in [docs/validation/sys02-ux-pilot.md](../validation/sys02-ux-pilot.md). They are measured on the developer Chromium build and are not a claim about the 4 GB Windows target.

## Scanner wedge & unknown-code recovery

A standard USB keyboard-wedge scanner types the barcode into the focused field and ends with `Enter`. No driver, browser extension, camera or network service is involved.

1. Open **Counter billing**; **Search products** is focused automatically (`/` if focus is elsewhere).
2. Scan the pack barcode. The scanner types the digits and sends `Enter` — often before the normal 250 ms search debounce would run.
3. **Enter flushes the lookup immediately.** An exact barcode/SKU match (or the only result) is added to the bill; multiple matches highlight the first row for `↑`/`↓` + `Enter` instead of guessing.
4. Focus moves to the new line's quantity: type the quantity and press `Enter` to confirm the lot, and the clear search box is ready for the next scan.

**Unknown code** — no medicine matches:

- The code stays in the search box and a recovery panel appears (`role="alert"`). No product, stock movement or sale is created, and no fabricated match is shown.
- `Retry code` (or `Enter` in the search box) runs the same lookup again.
- `Search by name` clears the box and returns focus there for a name/strength/SKU/rack lookup.
- `Open catalogue search` opens `/catalogue?q=<code>` pre-filtered with the same code.
- `Esc` clears the code; the bill is unchanged.

Internal SKU/lot labels (`PSKU-…` / `PLOT-…`, QR) are resolved on **Labels & barcodes**, not in the medicine search. A label resolves to the exact lot; a manufacturer barcode resolves to the saleable variant.

## Focus, Enter, Escape & dialogs

- **Visible focus**: 2–3 px accent ring on every control; the focused table row is tinted and edged so the current line is never colour-only.
- **Primary autofocus**: Counter billing → product search; Daily close → counted cash; new purchase draft → supplier; Reports → the active report tab. The late autofocus timer never steals focus from a keyboard-selected result row and never selects over text you have already typed.
- **Escape**: closes the shortcut overlay (focus returns to its opener), the account menu (focus returns to the user chip), the held-bill list (focus returns to search) and an opened invoice detail (focus returns to the row's *Open* button). In a text field, `Esc` leaves the field (counter) or clears search.
- **Dialogs cannot trap focus**: the shortcut overlay moves focus inside, cycles `Tab`/`Shift+Tab`, closes on `Esc` and restores focus. The account menu closes on `Esc`, supports `↑`/`↓`/`Home`/`End` and returns focus to the user chip. While the overlay is open the page behind it is not reachable by Tab.
- **No accidental double post**: posting actions use an in-flight lock and a stable idempotency key; a repeated `Ctrl+Enter` or double click cannot create a second sale, return, purchase, close or payment. A failed post keeps the cart/draft for retry.
- **Long text**: long medicine/customer names and long server errors wrap inside their row/card/alert and never overlay the bill total or the primary action (checked at 1024×768 and 1093×614).

## State that is remembered

| State | Kept in | Survives |
| --- | --- | --- |
| Invoice search & selected invoice | `/invoices?invoiceNo=…&from=…&to=…&status=…&sale=…` | Reload / Back reopens the same filtered list and invoice detail |
| Report tab & date range | `/reports?tab=sales&from=…&to=…` | Reload restores the tab and dates; default dates keep the URL clean |
| Shift filter & selected shift | `/closing?shiftStatus=closed&shift=…` | Reload restores the filter and reopens the closed-shift summary |
| Purchase filters & selected draft | `/receiving?q=…&status=…&supplier=…&purchase=…` | Reload keeps the search, filters and open draft |
| Scanner tab & filters | `/scanner?tab=devices&status=…&channel=…` | Reload returns to the same tab and filters |
| Settings section | `/settings?tab=users` | Reload returns to the same settings tab (incl. `backup`) |
| Expiry window & tab | `/expiry?window=30&tab=returns` | Reload keeps the window and tab |
| Catalogue search | `/catalogue?q=…` | A catalogue lookup can be linked or reopened after refresh |
| Scroll position | `sessionStorage` per route (per browser tab) | Returning to a long list/report restores the position until the user or the page scrolls; explicit page scrolls (e.g. an opened detail) win |
| Collapsed sidebar | `localStorage` | Stays collapsed across reloads in this browser |

URL parameters contain only local filter values and opaque record ids — no patient or prescription data. Nothing leaves the PC: no remote fonts, images, CDN or analytics.

## 1024×768 and 125% scaling

At 125% Windows scaling a 1366×768 display exposes roughly a 1093×614 CSS viewport; a 1024×768 display at 125% exposes roughly 819×614. Automated layout checks cover 1366×768, 1024×768 and 1093×614:

- No page-level horizontal scroll on any implemented owner screen; wide tables scroll inside their own region.
- Primary task/result/action stay reachable at 1093×614: billing search + total + Post, daily-close bar, Overview cards, receiving/reorder/expiry actions, scanner **Import file** and **Generate pairing code**, backup health + the jump to manual backup, and the in-app guide.
- The sidebar can be collapsed (top-bar button or `Alt+Shift+M`); labels remain accessible names and tooltips.

**Not yet claimed:** a physical Windows PC at 125% scaling, a real USB keyboard-wedge scanner, a real printer and the 4 GB/HDD latency baseline are target-hardware gates under SYS-02/SYS-10 and remain open. The automated CSS-viewport 1093×614 captures are scaling *equivalents*, not Windows display evidence.
