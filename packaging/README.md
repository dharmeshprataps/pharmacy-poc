# Packaging & platform delivery

This folder holds the Windows portable-package sources and docs. The Android
offline scanner companion lives in [`../android/`](../android/README.md).

| Deliverable | Where | Status |
|---|---|---|
| Windows portable package builder | `scripts/build-windows.mjs` | Built + verified on macOS |
| Windows package verifier | `scripts/verify-package.mjs` | PASS on the built zip |
| Windows package templates (launcher, installer, uninstaller, smoke check, README) | [`windows/`](windows/README.md) | Text/syntax reviewed; **not executed on Windows** |
| Actual portable zip (git-ignored build output) | `dist/pharmacy-poc-win-x64-portable.zip` | Built 2026-12-22; **37.36 MB**, SHA-256 below |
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

### This branch’s artifact (2026-12-22)

`src/client` is not merged on `feat/platform-delivery`, so the zip was built with
`--allow-missing-web`:

```bash
node scripts/build-windows.mjs --allow-missing-web \
  --node-exe /tmp/pharmacy-spikes/win-spike/node-v26.8.1-win-x64/node.exe
```

- `dist/pharmacy-poc-win-x64-portable.zip` — **39,177,129 bytes (37.36 MB)** (target ≤ 150 MB)
- SHA-256 `a3e33d6911086f3aa36af4be9b44db0df89f1878af7da45c19c7857a10ec66d2`
  (also in `dist/pharmacy-poc-win-x64-portable.zip.sha256`)
- `manifest.appVersion=0.1.0`, `manifest.nodeVersion=v26.8.1`,
  `manifest.webUi=fallback-placeholder`; 13 zip entries / 9 hashed files.
- The bundle is the real foundation server (health/setup/auth APIs, SQLite) but
  **does not contain the React UI**; `dist/public/index.html` is a clearly
  labelled fallback page that says the web UI is not bundled. Once the UI branch
  is merged to `main`, rerun `node scripts/build-windows.mjs` **without**
  `--allow-missing-web`; it will package the real UI (the verifier asserts a
  built Vite app when `manifest.webUi=vite-build`).

`scripts/verify-package.mjs` output for this zip: `PASS` — zip integrity
(`unzip -t`), sidecar hash match, 13 entries, single top-level folder, required
files present, manifest SHA-256/size for every file, `node.exe` pinned hash +
size + PE32+ x86-64 header, script invariants (data dir, shortcuts, no internet
fetch in launcher/cmd, uninstall `-RemoveData`, verify polls `/api/health`).
It prints a warning that the web UI is the fallback page.

### Local (macOS) smoke of the staged package

Windows `node.exe` cannot run on macOS, but the bundled server/launcher logic is
the same Node **v26.8.1** version. Running the staged `launcher.mjs` with the
host Node 26.8.1 from the extracted package folder gave:

- `GET /api/health` → `{"ok":true,"service":"pharmacy-poc",…}`
- `GET /` → HTTP 200 fallback page; `GET /api/setup/status` →
  `{"needsSetup":true,"hasStore":false,"hasUsers":false,"storeName":null}`
- SQLite DB created under the supplied `PHARMACY_DATA_DIR` (`pharmacy.db` + WAL)
- second launcher instance picked the next free port (4310 → 4311)
- SIGTERM to the launcher stopped its child server (both ports closed)

This validates launcher/server/health/SQLite/port-fallback on Node 26.8.1, **not**
the Windows node.exe, PowerShell scripts, shortcuts, browser launch or Defender
behaviour — see the Windows checklist in [`windows/README.md`](windows/README.md).

### Defender / signing note

The package is unsigned. On Windows, SmartScreen may warn about the downloaded
zip or `node.exe`; distribute via a trusted internal share, publish the SHA-256
sidecar and verify it before running. Code signing needs an organisation
certificate and is out of scope for the POC.

## Cross-cutting fix found while testing

`src/server/app.ts`: Express `res.sendFile(indexFile)` for the SPA fallback
returns 404/500 when the app runs from a path containing a dot-directory (all
git worktrees under `.worktrees/`). Fixed with `res.sendFile(indexFile, { dotfiles: 'allow' })`.
This is a one-line change outside the packaging scope; it only affects
development-from-worktree/deep-link serving, not the Windows install path.

## Desired npm scripts (for lead to wire in package.json — not edited here)

```json
"build:win": "node scripts/build-windows.mjs",
"verify:win-package": "node scripts/verify-package.mjs",
"mock:ocr-host": "node android/tools/mock-host.mjs --port 18787 --code PAIR2026 --out-dir /tmp/pharmacy-mock",
"test:platform": "vitest run tests/unit/platform-delivery.test.ts"
```

`build:win` should only be wired after the UI is merged (or with the
`--allow-missing-web` caveat documented above). The zip/outputs under `dist/` are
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
- This artifact has no React UI (fallback page) because `src/client` is not on
  this branch; rebuild after the UI merge.
- No MSI/NSIS installer, code signing, auto-update, tray icon or native desktop
  shell; the portable zip + `install.ps1`/`uninstall.ps1` is the POC delivery
  mechanism chosen in the feasibility spike (electron-builder/Wine rejected).
- The host OCR/pairing routes came from task-5 and were not on this branch; the
  Android evidence uses the local mock host. Re-run the Android smoke against the
  merged host.
