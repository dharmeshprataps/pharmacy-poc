# Chemist UX follow-up — representative slow-machine / local-only UI workload

Automated evidence for task-52 / SYS-02 (#72). **This is a CPU-throttled Chromium run on macOS against the real local API — it is not physical Windows or low-end hardware evidence**, which remains pending.

- Run at: 2026-12-22T19:49:21.028Z
- App: http://127.0.0.1:4392 (fresh seeded synthetic demo)
- Viewport: 1366×768
- CPU throttling: **4×** via CDP `Emulation.setCPUThrottlingRate`
- Environment: darwin arm64 · Chromium (Playwright) · automated CPU throttling, not physical Windows hardware
- All non-loopback requests were blocked and counted: **0 external request(s) attempted** (53 loopback request(s) served). The whole routine ran local-only.
- Steps measured with wall-clock timings around the user-visible completion point (no assertions relaxed).

| # | Representative step | Time |
| --- | --- | --- |
| 1 | sign-in → cashier lands in counter billing (4× CPU) | 582 ms |
| 2 | lookup: type a medicine query and see real results | 348 ms |
| 3 | add the highlighted result to the cart (ArrowDown + Enter) | 240 ms |
| 4 | post the cash sale (Ctrl+Enter) and see the receipt summary | 448 ms |
| 5 | open daily close and load the current shift + guided close bar | 174 ms |
| 6 | switch user: sign out → owner overview (owner-only screens follow) | 306 ms |
| 7 | load the owner reports dashboard | 117 ms |
| 8 | lookup screen: catalogue with keyboard-focused search | 99 ms |
| 9 | purchase entry: receiving screen opens the manual draft form | 122 ms |
| 10 | shortage/reorder: reorder screen loads the shortage book | 85 ms |
| 11 | expiry: expiry queue loads at the 30-day window | 69 ms |

- **Total routine:** 2590 ms
- **Slowest step:** sign-in → cashier lands in counter billing (4× CPU) — 582 ms

## What this does and does not establish

- Establish: the routine (sign-in, medicine lookup, keyboard add, cash checkout, daily close load, owner dashboard, catalogue, purchase-entry start, shortage book, expiry queue) completes with **no external network requests** while the renderer is throttled 4×, with no page-level horizontal overflow expected at 1366×768 (checked by the E2E layout journey).
- Not established: real low-end Windows hardware timings, 4 GB RAM / HDD behaviour, a physical 125% display-scaling session, barcode-scanner hardware emulation, or thermal/battery effects. Those remain follow-up evidence for #72.
