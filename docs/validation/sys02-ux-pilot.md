# SYS-02 (#72) — pilot keyboard / scanner / 1024 / 125% / persisted-state validation

**Requirement:** SYS-02 (#72) — low-resolution keyboard-first Windows UI, pilot `stockist-must`.
**Requirement status after this PR:** **In Progress**, not Done. This PR closes actionable UX contract gaps; physical Windows 125% display, a real USB keyboard-wedge scanner, a real printer and the 4 GB/HDD latency baseline remain open target-hardware gates (#72 / #80).
**Branch:** `feat/sys02-ux-pilot`, synced/rebased on main `7477168` (MD-05 #134; includes POS-11 #135 and EXP-05 #132). **Head:** recorded in the PR / screenshot manifest.

## What problem this addresses

The post-merge SYS-02 audit at main `c27a57c` recorded these remaining actionable gaps:

| Audit gap (main `c27a57c`) | This PR |
| --- | --- |
| No scanner-emulation (barcode-wedge) journey | Keyboard-wedge emulation on Counter billing: fast barcode + Enter flushes the lookup before the 250 ms debounce, adds an exact barcode/SKU match, and never guesses between variants. Automated in `ui-sys02-ux-pilot.spec.ts` with measured keys/ms. |
| Unknown-code recovery not exercised | Explicit unknown-code recovery panel on Counter billing (`Retry code`, `Search by name`, `Open catalogue search`, Esc), read-only and non-destructive; tested by keyboard. |
| Full keyboard-only invoice search / detail / returns not automated | `/` → invoice no → Enter → `↓` → Enter detail → Tab → return qty → refund mode → reason → Enter; Esc returns focus to the row's Open button; reload reopens the selected invoice. Automated and measured. |
| No in-app docs beyond the shortcut overlay | New `/help` **Keyboard & scanner guide** (sidebar footer, account menu, shortcut overlay footer): published shortcuts, priority journeys, scanner/recovery, focus contract, persisted state, 1024/125% notes. The overlay also gained a *Full keyboard & scanner guide* action and a screen-shortcut section. |
| Persisted Reports date range, Closing selection, invoice search or scroll position | URL persistence for: invoice filters + selected invoice; report tab + non-default date range; closing status filter + explicitly opened shift summary; receiving filters + selected draft; scanner tab/filters; settings tab; expiry window/tab; catalogue search. Per-route scroll memory (sessionStorage) restored on reload; browser scroll restoration set to manual so it does not fight. |
| 125% primary task/result/action only verified for Overview/Closing/Billing | 125% equivalent (1093×614) checks added for receiving, reorder, expiry, scanner (including pairing), settings → backup, and `/help`; no page-level horizontal overflow across all owner screens at 1024×768 and 1093×614. Pairing's **Generate pairing code** moved above address diagnostics; backup health gained **Go to manual backup** (lands on and focuses Back up now). |
| No persisted filter/tab/scroll tests | Covered end-to-end in the new spec (reload round-trips and scroll restoration). |
| Long name/error overlay checks missing | Long medicine name (200-char limit), long customer name (120-char limit) and a long search error checked at 1024×768 and 1093×614: no page overflow, rows/alerts inside the viewport, error does not overlap the bill total, Post stays in view. |
| Focus / tab / Escape / Enter / modal audit | Account menu now supports `↑`/`↓`/`Home`/`End`/`Esc` with focus return; shortcut overlay focus trap, full-guide hand-off and `?`/Esc covered by test; invoice detail Esc/focus return covered; late SearchForm autofocus no longer selects over just-typed text (unit + e2e regression); existing guide/close/modal regressions pass. |

## Changed code (all client / tests / docs; no server API, schema or permission changes)

- `src/client/pages/BillingPage.tsx` — scanner-wedge Enter flush, exact-code matching, unknown-code recovery panel, scanner-ready hint; unknown code never adds/posts.
- `src/client/pages/HelpPage.tsx` (new) + `/help` route in `App.tsx`; `src/client/components/Shell.tsx` — sidebar-footer and account-menu guide links, menu keyboard handling, screen shortcut groups in the overlay; `ShortcutGuide.tsx` — *Full keyboard & scanner guide* action.
- `src/client/keyboard.ts` — `Alt+Shift+I` (invoices), `Alt+Shift+P` (reports), screen shortcut groups, `/help` path. Reports autofocuses the active report tab on entry.
- `src/client/persist.ts` (new) — URL query helpers; `src/client/scroll.ts` (new) + `App.tsx` — per-route scroll memory with manual scroll restoration.
- `src/client/pages/InvoicesPage.tsx` — URL-persisted filters/selection, `/` focus (`Field uxSearch`), `↓` into the first row, Esc close + focus return, detail focus, `?sale=` reopen.
- `src/client/pages/ReportsPage.tsx`, `ClosingPage.tsx`, `ReceivingPage.tsx`, `ScannerPage.tsx`, `SettingsPage.tsx`, `CataloguePage.tsx`, `ExpiryPage.tsx` — persisted tab/filter/selection/window state.
- `src/client/pages/ScannerPage.tsx` — pairing primary action above address diagnostics; `BackupRestorePanel.tsx` — *Go to manual backup* jump; `src/client/components/Ui.tsx` — `Field` `uxSearch` / `onKeyDown`.
- `src/client/styles.css` — unknown-code recovery, in-app guide, pairing action, help link, jump action; responsive rules at 1180/900/560.
- `scripts/capture-ui-sys02-pilot.mjs` (new) — real captures at 1366×768, 1024×768 and 1093×614 + `screens.json` for the conductor manifest; every capture asserts the PNG pixel dimensions equal the declared viewport (and the expiry 125% shot sets 1093×614 after the help shot).
- `tests/e2e/ui-sys02-ux-pilot.spec.ts` (new) — 8 Playwright tests (below).
- `src/client/components/Ops.tsx` + `tests/unit/search-autofocus.test.ts` — late SearchForm autofocus timer no longer `select()`s over text the operator already typed (an intermittent full-suite failure exposed the race; unit + deterministic e2e regression added).
- `docs/operations/KEYBOARD-SCANNER-GUIDE.md` (new) — durable copy of the in-app guide.
- `docs/validation/sys02-ux-pilot.md` (this file).

## Automated checks (run on this branch, this machine)

| Command | Result |
| --- | --- |
| `npm run typecheck` | PASS (0 errors) |
| `npm run build` | PASS (`vite build` + `node scripts/build-server.mjs`) |
| `npx playwright test tests/e2e/ui-sys02-ux-pilot.spec.ts` | **8 passed** |
| `npx playwright test` (full suite) | **97 passed** (89 existing incl. POS-11 + MD-05 + 8 new) |
| `npx vitest run tests/unit/search-autofocus.test.ts` | **4 passed** (incl. new allowSelect guard test); full `npm test` run recorded in the PR. |

> Full-suite results and exact run timings are repeated in the PR *Tests* section with the head SHA. The automated Linux/macOS Chromium run is **not** Windows/125% display, printer, keyboard-wedge scanner or 4 GB hardware evidence.

### New tests in `tests/e2e/ui-sys02-ux-pilot.spec.ts`

1. **Scanner emulation & unknown-code recovery** — fast barcode + Enter adds the exact medicine; unknown code stays in the box, adds nothing, retries with Enter, recovers via `Retry code → Search by name`, and `Open catalogue search` pre-filters `/catalogue?q=`; all keys only.
2. **Keyboard-only invoice search → detail → linked return → Esc → reload** — `/`, invoice no, Enter, `↓`, Enter, Tab to return qty, refund mode, reason, Enter; Esc returns focus to the row; reload reopens the selected invoice.
3. **Keyboard-only Reports & Expiry** — Alt+Shift+P → tab arrows → Tab to preset → Enter sets the range; Alt+Shift+E → queue tab → 30-day window; URL persistence reload.
4. **Persisted filters/tab/selection/scroll** — closing (closed filter + opened summary), scanner tab, settings users tab, receiving status filter, invoice number, report from-date, catalogue `?q=`, scroll position on a long page.
5. **Long names & long error** — long medicine/customer names wrap inside the viewport; a long server error wraps, does not overflow, does not overlap the bill total and leaves Post in view at 1024 and 1093.
6. **Remaining screens at 1024/125%** — cold chain, labels, scanner, orders, prescriptions, suppliers, imports, migrations, settings, help: no page-level horizontal overflow; receiving/reorder/expiry actions in view; scanner pairing Generate and settings backup jump in view at 1093×614.
7. **Focus / menu / overlay audit** — account menu `↑`/`↓`/`Esc` with focus return; F1 overlay traps Tab, *Full keyboard & scanner guide* opens `/help`; `?` opens the same overlay and Esc closes it.
8. **Late autofocus timer never wipes typed text** — deterministic delayed-40 ms-timer race on `/catalogue`: `Demo` → wait past the timer → ` Para` still appends to `Demo Para` and the search returns the 2 Demo Para variants. (Fixes the race the full suite exposed; unit-tested with fake timers.)

### Measured keyboard-only journeys (from the new test run, developer Chromium)

Measured in the passing run (`[SYS-02 measured]` lines): these are key counts from the automated journey and wall-clock time from the first key to the asserted result. They are **not** a target-hardware benchmark and exclude human reading/decision time.

| Journey | Keys | Elapsed | Notes |
| --- | --- | --- | --- |
| Scanner wedge: barcode + Enter → cart line | 14 (13-digit barcode + Enter) | ~70–90 ms | Enter flushes the lookup before the debounce; exact match added; focus lands on quantity. |
| Unknown-code panel after scan | 1 (barcode length + Enter) | ~65–75 ms | No item added; code kept; recovery panel; focus stays in search. |
| Unknown-code recovery by keyboard | 4 (Tab, Tab, Enter, Enter) | — | Retry → Search by name → cleared box focused; Open catalogue search also reached by 3 Tabs + Enter. |
| Invoice search → detail → linked return | 51 | ~260–320 ms | `/` → invoice no → Enter → `↓` → Enter → 2 Tabs to return qty → qty → 3 Tabs → reason → Enter. Esc returns focus to the row. |
| Reports: Alt+Shift+P → Sales summary → Last 7 days preset | 17 (1 shortcut + 5 ArrowRight + 10 Tabs + Enter) | ~80–145 ms | Active report tab focused on entry; range persisted to URL. |
| Expiry: Alt+Shift+E → queue tab → 30-day window (incl. reload) | 4 | ~45–95 ms | Window persisted to URL and restored after reload. |

No accidental focus loss or page-level horizontal scroll was observed in these journeys. The measured values have run-to-run variance on a shared developer machine (runs on the rebased head: scanner 69–91 ms, invoice 260–316 ms, reports 81–142 ms); rerun the spec for current numbers.

## Persisted state — what a reload restores

| State | URL / storage | Evidence |
| --- | --- | --- |
| Invoice filters + selected invoice | `/invoices?invoiceNo=…&sale=…` | Test 2 & 4 |
| Report tab + non-default dates | `/reports?tab=sales&from=2026-12-16` | Test 3 & 4; default-date URLs stay clean (`/reports?tab=sales`). |
| Closing filter + explicitly opened summary | `/closing?shiftStatus=closed&shift=…` | Test 4 (auto-selected summary after a close is intentionally transient, so the existing close/reload flow still shows a clickable *View summary*). |
| Scanner tab + filters | `/scanner?tab=devices&status=…&channel=…` | Test 4 |
| Settings section | `/settings?tab=users` / `?tab=backup` | Test 4 & 5 |
| Receiving filters + draft | `/receiving?q=…&status=…&supplier=…&purchase=…` | Test 4 |
| Expiry window/tab | `/expiry?window=30` | Test 3 |
| Catalogue search | `/catalogue?q=…` | Test 1 & 4 |
| Scroll position | `sessionStorage` per route, restored only when the page is still at the top and cancellation on user intent | Test 4 |
| Collapsed sidebar | `localStorage` (existing) | Existing `ui-ux-chemist` test |

No patient/prescription data is written to the URL; only local filter values and opaque ids.

## 125% equivalent (1093×614) and 1024×768 coverage

Automated checks in this PR plus the existing `ui-ux-chemist` layout test cover **all implemented owner routes** at 1024×768 and 1093×614 with no page-level horizontal scroll. This PR specifically adds checks/evidence for the screens the audit named:

| Screen | New evidence at 125% (1093×614) |
| --- | --- |
| `/receiving` | no page overflow; *New purchase draft* and *Open invoice scanner* in view; captures. |
| `/reorder` | no page overflow; *Add shortage* and *Reorder proposals* tab in view. |
| `/expiry` | no page overflow; *Expiry queue* tab and 90-day/30-day window chips in view; 30-day capture. |
| `/scanner` → Devices & pairing | no page overflow; **Generate pairing code** now above address diagnostics and in view (was below the fold); capture `scanner-pairing-125pct-1093x614`. |
| `/settings?tab=backup` | no page overflow; backup health + **Go to manual backup** in view; jump lands on and focuses `Back up now` (disabled until passphrase/destination set); capture. |
| `/help` | no page overflow; guide primary action in view; guide is in the sidebar and account menu; captures at 1366/1024/1093. |
| `/billing`, `/invoices`, `/reports` | scanner/recovery (at 1093×614 a fresh unknown-code lookup scrolls the recovery panel clear of the fixed bill bar so Retry / Search by name / Open catalogue search are in view), keyboard invoice detail, persisted sales range captures at 1366/1024/1093. |

Screenshots are captured by `scripts/capture-ui-sys02-pilot.mjs` against a fresh seeded server and committed under `docs/agent-ops/screens/pr-<PR>/` with a manifest. **Conductor approval is pending**; this document does not mark any screen approved.

## Focus / Escape / Enter / modal audit summary

- **Shortcut overlay** (`ShortcutGuide`): opens via topbar, `?`, `F1` or Alt+Shift+K; focus moves to the dialog; Tab/Shift+Tab cycle inside; Esc closes and returns focus to the opener; the new *Full keyboard & scanner guide* action navigates to `/help`; the guide does not open while typing.
- **Account menu**: `ArrowDown` on the user chip opens and focuses the first item; `↑`/`↓`/`Home`/`End` move; Esc closes and returns focus to the chip; outside click closes. The new *Keyboard & scanner guide* menu item navigates to `/help`.
- **Invoice detail**: opens from the row's Open button (or `↓` + Enter from the invoice-number box); focus moves to the detail section; Esc closes and returns focus to the originating Open button; typing inside the return form is not interrupted by Esc.
- **Held bills**, **purchase-post confirm**, **device revoke confirm**, **void confirm**: existing inline alert-dialogs/panels; no overlay breakage introduced; the existing Playwright suite covers focus/keys for the counter, purchase grid and close flows.
- **No double post**: existing in-flight lock + idempotency; unchanged by this PR (existing POS/return/close tests pass).
- **Help callout fix (PR review)**: the scanner-recovery callout's inline `Labels & barcodes` link used to become its own flex item under `.help-callout { display:flex }`; every callout now uses one `.help-callout-text` span and the link navigates via the SPA router. Recaptured at all widths.
- **Autofocus & typing**: the 40 ms SearchForm autofocus timer may still focus the search field, but it no longer `select()`s once the operator has typed; the deterministic unit + e2e race tests use a delayed timer to reproduce the old failure.
- **Native widgets**: `<input type="date">` and `<select>` keep browser keyboard behaviour. Reports date ranges can be changed entirely by keyboard via the preset buttons (and the active report tab is focused on entry); the raw date inputs still use Chrome's segmented editing.

## Residual gaps / honest limits (still open under #72 and linked issues)

- **Physical Windows 125% display / 1024×768 monitor** not tested; 1093×614 is a CSS-viewport equivalent only. 819×614 (1024×768 at 125%) is not covered.
- **Real USB keyboard-wedge scanner**, **real printer**, **real keyboard** and **4 GB/HDD latency/RAM**: not available; scanner behaviour is emulated with fast `keyboard.type` + Enter on the focused search box.
- **Paired devices list** and the manual **Back up now** button still need a short scroll at 1093×614; the primary pairing action and the backup health + jump are above the fold. 
- **Density / per-section collapsible navigation** control is not added; the single persisted sidebar collapse remains.
- **Wholesale 12-line B2B grid, held-bill/collection, receipt-against-older-invoice, purchase import reconciliation, 12-line invoice timing and PKS operator comparison** are STK-01/STK-02 / pilot journeys owned by their issues; the stockist 12-line grid is not in this PR.
- **Screen-reader run (NVDA/Narrator)** not performed; accessible roles/names are asserted via Playwright role locators only.
- **Real Android phone / LAN / USB / NIC** unchanged from prior audits; not touched here.
- **125% evidence is automated and screenshot-based**, not a physical display measurement; no speed-improvement claim is made.

## Reproduce

```bash
# from the branch/worktree, Node >= 24
npm run typecheck
npm run build
npx playwright test tests/e2e/ui-sys02-ux-pilot.spec.ts   # 8 tests
npx playwright test                                      # full suite (97 tests)

# real captures for conductor review (fresh seeded server on a free port)
PHARMACY_PORT=4322 PHARMACY_DATA_DIR=.data-sys02-screens PHARMACY_SEED_DEMO=1 PHARMACY_RESET_DATA=1 node dist/server.mjs &
node scripts/capture-ui-sys02-pilot.mjs --base-url http://127.0.0.1:4322 --out docs/agent-ops/screens/pr-<PR>
node scripts/agent-screens.mjs manifest --pr <PR> --input docs/agent-ops/screens/pr-<PR>/screens.json --dir docs/agent-ops/screens/pr-<PR> --head "$(git rev-parse HEAD~1)"
```

## Issue linkage

Refs #72 (SYS-02) — no closing keyword. Related: #80 (SYS-10 benchmark), #137–#139 (STK-01..03), #14/#30/#32/#40 (done slices unrelated to this UI-only change). The conductor decides when #72 is Done after the hardware gates and screenshot approvals.
