# Packaging & platform delivery

This folder holds the Windows portable-package sources and docs. The Android
offline scanner companion lives in [`../android/`](../android/README.md).

| Deliverable | Where | Status |
|---|---|---|
| Windows portable package builder | `scripts/build-windows.mjs` | Built + verified on macOS |
| Windows package verifier | `scripts/verify-package.mjs` | PASS on the built zip |
| Windows package templates (launcher, installer, uninstaller, smoke check, README) | [`windows/`](windows/README.md) | Text/syntax reviewed; **not executed on Windows** |
| Actual portable zip (git-ignored build output) | `dist/pharmacy-poc-win-x64-portable.zip` | Rebuilt 2026-12-22 from synced head; **37.51 MB**, real UI, SHA-256 below |
| Android offline scanner + emulator evidence | [`../android/`](../android/README.md) | Built APK + emulator smoke PASS (synthetic invoice, mock host) |
| Contract/static unit tests | `tests/unit/platform-delivery.test.ts` | 13 tests PASS |

## Build the Windows portable package

```bash
# from the repo root, on macOS or Linux (needs Node >= 24, npm deps installed, `zip`/`unzip`)
node scripts/build-windows.mjs
# -> dist/pharmacy-poc-win-x64-portable.zip + .sha256 + dist/windows-stage/
```

The builder:
1. runs `npm run build:web` (Vite → `dist/public`) and `npm run build:server`
   (esbuild → `dist/server.mjs`);
2. downloads official Node **v26.8.1 win-x64 `node.exe`** and verifies its
   SHA-256 against `https://nodejs.org/dist/v26.8.1/SHASUMS256.txt`
   (`5cba0ea928508c65ddadefc0681d2fb6d95f1f3beea4428f04397631140ee8e5`);
   a cached copy in `dist/.cache/windows-node/` or `--node-exe <path>` is reused
   after the same hash check;
3. stages `node.exe`, `server.mjs`, `launcher.mjs`, `start-pharmacy.cmd`,
   `install.ps1`, `uninstall.ps1`, `verify-windows.ps1`, `README.txt`,
   `dist/public/**` and a `manifest.json` with size + SHA-256 for every file;
4. zips the folder, writes the `.sha256` sidecar and runs `scripts/verify-package.mjs`.

Useful options: `--skip-build` (reuse existing `dist/`), `--allow-missing-web`
(foundation-only branch without `src/client`: ship the clearly-labelled fallback
page instead of failing), `--public <dir>` (stage a UI built elsewhere),
`--node-exe <path>`, `--out <zip>`, `--skip-verify`.

### This branch’s artifact (rebuilt 2026-12-22 after syncing with `main`)

The branch is synced with `main` at `71f2e7c` (foundation #89, catalog #91, ops #92,
UI #94) via merge commit `d4e389c`, so `src/client` and the full server route set
are present. The zip was rebuilt **without** `--allow-missing-web`:

```bash
node scripts/build-windows.mjs \
  --node-exe /tmp/pharmacy-spikes/win-spike/node-v26.8.1-win-x64/node.exe
```

- `dist/pharmacy-poc-win-x64-portable.zip` — **39,333,757 bytes (37.51 MB)** (target ≤ 150 MB)
- SHA-256 `6440d12ee8d31754518a246ee0b6669d47ac69e898889457f4aa99982b03f3ed`
  (also in `dist/pharmacy-poc-win-x64-portable.zip.sha256`)
- `manifest.appVersion=0.1.0`, `manifest.nodeVersion=v26.8.1`,
  **`manifest.webUi=vite-build`**; 16 zip entries / 11 hashed files + `manifest.json`
  + 4 directory entries. Staged UI: `dist/public/index.html` (852 B),
  `assets/index-WCOAUfLA.css` (43,232 B), `assets/index-DjZfq0KC.js` (268,765 B).
- The zip contains the full server bundle from the synced head — health/setup/auth,
  catalog/inventory, ops (reorder, expiry, claims, customers) and static UI — plus
  the real React shell. The host OCR/pairing routes (task-5) are still not on
  `main`, so the Android evidence uses the local mock host.

`scripts/verify-package.mjs` output for this zip: **PASS** (no `--allow-fallback`
warning) — zip integrity (`unzip -t`), sidecar hash match, 16 entries, single
top-level folder, required files present, manifest SHA-256/size for every file,
`node.exe` pinned hash + size + PE32+ x86-64 header, Vite-build UI check
(`<script src>` present, not the fallback page), script invariants (data dir,
shortcuts, no internet fetch in launcher/cmd, uninstall `-RemoveData`, verify polls
`/api/health`). A branch without `src/client` can still be packaged with
`--allow-missing-web`; that stages `fallback-public/index.html`
(`manifest.webUi=fallback-placeholder`) and the verifier only accepts that with
`--allow-fallback`.

### Local (macOS) smoke of the staged package

Windows `node.exe` cannot run on macOS, but the bundled server/launcher logic is
the same Node **v26.8.1** version. Running the staged `launcher.mjs` with the
host Node 26.8.1 from the extracted package folder gave:

- `GET /api/health` → `{"ok":true,"service":"pharmacy-poc",…}`
- `GET /` → HTTP 200 real app HTML (852 B, `<title>Pharmacy POC · Offline workspace`,
  `assets/index-DjZfq0KC.js` + `assets/index-WCOAUfLA.css`); `GET /api/setup/status` →
  `{"needsSetup":true,"hasStore":false,"hasUsers":false,"storeName":null}`
- SQLite DB created under the supplied `PHARMACY_DATA_DIR` (`pharmacy.db` + WAL)
- second launcher instance picked the next free port (4310 → 4311) (re-tested on this build)
- SIGTERM to the launcher stopped its child server (both ports closed)

This validates launcher/server/health/SQLite/port-fallback on Node 26.8.1, **not**
the Windows node.exe, PowerShell scripts, shortcuts, browser launch or Defender
behaviour — see the Windows checklist in [`windows/README.md`](windows/README.md).

### Defender / signing note

The package is unsigned. On Windows, SmartScreen may warn about the downloaded
zip or `node.exe`; distribute via a trusted internal share, publish the SHA-256
sidecar and verify it before running. Code signing needs an organisation
certificate and is out of scope for the POC.

## Cross-cutting fix found while testing (now also in `main`)

`src/server/app.ts`: Express `res.sendFile(indexFile)` for the SPA fallback returned
404/500 when the app runs from a path containing a dot-directory (all git worktrees
under `.worktrees/`). This PR added `res.sendFile(indexFile, { dotfiles: 'allow' })`.
`main` now carries the same line (present at `71f2e7c`), and the sync merge
(`d4e389c`) took main’s full `app.ts` — all route mounts, CSRF/auth/error handling
and the dotfiles fix. There is no remaining diff between this branch’s `app.ts`
and `main`’s.

## Desired npm scripts (for lead to wire in package.json — not edited here)

```json
"build:win": "node scripts/build-windows.mjs",
"verify:win-package": "node scripts/verify-package.mjs",
"mock:ocr-host": "node android/tools/mock-host.mjs --port 18787 --code PAIR2026 --out-dir /tmp/pharmacy-mock",
"test:platform": "vitest run tests/unit/platform-delivery.test.ts"
```

`build:win` can now be wired as-is: the UI is on the branch, so the builder
produces a real-UI zip without extra flags. The zip/outputs under `dist/` are
git-ignored and are not committed; the `.sha256` and build log are recorded in the
PR.

## Layout

```
packaging/
  README.md                 this file
  windows/
    README.md               package layout, build/install/uninstall/backup, Windows smoke checklist, gaps
    README.txt              user-facing README shipped inside the zip
    start-pharmacy.cmd      double-click launcher (sets data dir, runs bundled node.exe)
    launcher.mjs            picks a free port, sets PHARMACY_DATA_DIR, waits for /api/health, opens browser
    install.ps1             per-user install (shortcuts, upgrade-safe app swap, never touches data)
    uninstall.ps1           removes app + shortcuts; keeps data unless -RemoveData
    verify-windows.ps1      runtime/health/SQLite smoke check on the target Windows PC
    fallback-public/index.html  labelled fallback page used only when no UI is built
scripts/build-windows.mjs   repeatable builder
scripts/verify-package.mjs  artifact verifier
```

## Known gaps (unchanged by this work)

- No Windows machine, Wine or Windows VM here: Windows runtime, PowerShell
  execution/policy, shortcut creation, default-browser launch, NTFS/WAL, Defender
  and SmartScreen are **unverified** until the checklist in
  [`windows/README.md`](windows/README.md) is run on real Windows 10/11 x64.
- The rebuilt zip includes the real UI and the server routes merged into `main`
  through `71f2e7c`; it has **not** been executed on Windows, and it was not rebuilt
  after any later `main` changes. Rebuild from the final branch head before pilot use.
- No MSI/NSIS installer, code signing, auto-update, tray icon or native desktop
  shell; the portable zip + `install.ps1`/`uninstall.ps1` is the POC delivery
  mechanism chosen in the feasibility spike (electron-builder/Wine rejected).
- The host OCR/pairing routes (task-5) are still not on `main`; the Android evidence
  uses the local mock host. Re-run the Android smoke against the merged host once
  task-5 lands.
