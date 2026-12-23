# Windows portable package — build, install, verify

Offline Windows 10/11 x64 delivery for the Pharmacy POC: a portable zip containing
the official **Node.js v26.8.1 win-x64 runtime**, the bundled server (esbuild
bundle using built-in `node:sqlite` — no native SQLite DLL), the built web UI, a
launcher, a per-user PowerShell installer/uninstaller and a smoke-check script.
No admin rights, no runtime internet access, no separate Node install, no MSI.

> **Verification status (2026-12-22):** the zip was rebuilt from the head synced
> with `main` at `71f2e7c` (real React UI + full server bundle), structurally
> verified on macOS (hash/contents/PE/node.exe hash/Vite UI/script invariants) and
> the launcher+server+UI were smoke-run from the extracted package with Node 26.8.1
> on macOS. **Portable package execution on Windows is still unverified.**
> Windows x64 CI has passed application build, tests and runtime smoke checks;
> the portable installer, bundled runtime and PowerShell scripts still need
> Windows execution. The local Windows ARM VM is stopped after a host restart.
> Extend Windows CI for package verification and use the checklist below for
> pilot acceptance. See [Windows testing](../../docs/agent-ops/WINDOWS-TESTING.md)
> and [Gaps](#gaps--unverified).

## Package layout

```
pharmacy-poc-win-x64-portable/
  node.exe            official Node.js v26.8.1 win-x64 (103,747,400 B; SHA-256 5cba0ea9…e8e5)
  server.mjs          bundled Pharmacy POC API + static server (uses node:sqlite)
  launcher.mjs        chooses a free port 4310-4349, sets PHARMACY_DATA_DIR, waits for /api/health, opens default browser
  start-pharmacy.cmd  double-click entry point (portable or installed); sets data dir to %LOCALAPPDATA%\PharmacyPOC\data
  install-pharmacy.cmd  double-click installer entry point (calls install.ps1)
  install.ps1         per-user installer: copies app to %LOCALAPPDATA%\PharmacyPOC\app, shortcuts, preserves data
  uninstall.ps1       removes app + shortcuts; keeps data unless -RemoveData
  verify-windows.ps1  starts the server with a temp data dir, checks /api/health + SQLite creation, stops it
  README.txt          end-user instructions shipped in the zip
  PILOT-START.txt      supervised existing-ERP trial instructions
  manifest.json       appVersion, nodeVersion, nodeExeSha256, webUi kind, builtAt, per-file size+SHA-256
  dist/public/        built web UI (or the labelled fallback page in a foundation-only build)
```

Data always lives outside `app/`, at `%LOCALAPPDATA%\PharmacyPOC\data`
(`pharmacy.db` + `-wal`/`-shm`, `attachments/`). The server binds **127.0.0.1
only** (no inbound firewall prompt). The launcher finds a free port starting at
4310 (`PHARMACY_PORT` overrides; 4310–4349 tried), so a busy port does not break
startup. The browser opens `http://127.0.0.1:<chosen-port>/`; the URL is also
printed in the launcher window.

## Build

Requirements on the build machine (macOS or Linux): Node ≥ 24 with dev
dependencies installed (`npm ci`), `zip` and `unzip` commands, network access to
`nodejs.org` **only at build time** (or a pre-fetched `node.exe` / cached copy).

```bash
# from repo root
node scripts/build-windows.mjs
```

- Downloads `https://nodejs.org/dist/v26.8.1/win-x64/node.exe` and checks it
  against the `win-x64/node.exe` entry of `https://nodejs.org/dist/v26.8.1/SHASUMS256.txt`.
  Pinned SHA-256: `5cba0ea928508c65ddadefc0681d2fb6d95f1f3beea4428f04397631140ee8e5`.
  Cache: `dist/.cache/windows-node/v26.8.1-win-x64/node.exe`. Reuse a verified
  local copy with `--node-exe /path/to/node.exe` (still hash-checked).
- Runs `npm run build:web` + `npm run build:server` unless `--skip-build`.
- Syntactically checks the shipped `server.mjs` / `launcher.mjs` with
  `node --check`; stages files; writes `manifest.json`; zips with `zip -r -9`.
- Writes `dist/pharmacy-poc-win-x64-portable.zip` and `.sha256`, then runs the
  verifier. Exit non-zero if the zip exceeds the 150 MB target or verification fails.

Options: `--skip-build`, `--allow-missing-web`, `--public <dir>`, `--node-exe <path>`,
`--out <zip>`, `--cache-dir <dir>`, `--skip-verify`. Run `--help` for the header.

**Foundation-only branches** (no `src/client`): the builder fails by default.
`--allow-missing-web` stages `packaging/windows/fallback-public/index.html` — a
clearly-labelled page saying the web UI is not bundled — and records
`webUi: "fallback-placeholder"` in the manifest. Rebuild from `main` after the
UI merge **without** that flag to get the real app; the verifier then requires a
real built `dist/public/index.html` and fails if the fallback page is passed off
as the UI.

## Verify the artifact (macOS/Linux)

```bash
node scripts/verify-package.mjs
# PASS: unzip -t, sidecar SHA-256, 16 entries / single top-level folder, required files,
#       per-file manifest hashes+sizes, node.exe pinned hash/size/PE32+ x86-64,
#       Vite-build UI (<script src> present; not the fallback page),
#       script invariants (data dir, shortcuts, no internet fetch, uninstall data handling).
```

`--allow-fallback` only applies to foundation-only builds using
`--allow-missing-web`; it makes the fallback-UI warning an explicit expected
condition. The current artifact has the real UI (`manifest.webUi=vite-build`) and
passes without it.

## Install on Windows (per user, no admin)

1. Verify the zip on the Windows PC:
   `certutil -hashfile pharmacy-poc-win-x64-portable.zip SHA256` must equal the
   published `.sha256`. If the zip came from a browser, consider
   `Get-ChildItem | Unblock-File` in the extracted folder.
2. Extract the **whole** zip to a local folder (e.g. `C:\PharmacyPOC-portable`).
   Do not run from inside the zip, a network share or a OneDrive-synced folder
   (SQLite WAL locking).
3. Portable: double-click `start-pharmacy.cmd`.
4. Install for the current user by double-clicking `install-pharmacy.cmd`, or run:

   ```powershell
   powershell -ExecutionPolicy Bypass -File .\install.ps1
   ```

   `install.ps1` stops any running instance from the install folder, stages and
   swaps `%LOCALAPPDATA%\PharmacyPOC\app`, creates a Start Menu folder
   `Pharmacy POC` + Desktop shortcut, creates `%LOCALAPPDATA%\PharmacyPOC\data`,
   and launches the app. `-Autostart` adds a Startup shortcut (off by default);
   `-NoDesktopShortcut` and `-NoLaunch` are available; `-InstallDir <path>`
   changes the root. No admin rights are
   required; no service, registry or firewall rule is created.
5. On the target PC run the smoke check from the installed app folder:

   ```powershell
   powershell -ExecutionPolicy Bypass -File "$env:LOCALAPPDATA\PharmacyPOC\app\verify-windows.ps1"
   ```

## Upgrade

Extract the new package, run `install.ps1` again (from the new package). App
files are replaced; `%LOCALAPPDATA%\PharmacyPOC\data` is **never** touched. A
running old instance is stopped first; if Windows still locks `node.exe`, close
the launcher window and rerun. Stop the app and take a data-folder backup before
upgrading production/pilot data.

## Backup / restore

1. Stop Pharmacy POC (close the launcher window / Ctrl+C).
2. Copy `%LOCALAPPDATA%\PharmacyPOC\data` (database + `-wal`/`-shm` + attachments)
   to a backup drive. Back up daily after close.
3. Restore: stop the app, replace the data folder with the backup, start again.
4. Never put the data folder on a network/cloud-synced path.

## Uninstall

From the installed app folder or the extracted package:

```powershell
powershell -ExecutionPolicy Bypass -File .\uninstall.ps1              # removes app + shortcuts, KEEPS data
powershell -ExecutionPolicy Bypass -File .\uninstall.ps1 -RemoveData  # destructive: also deletes data folder
```

The default uninstall prints the preserved data path and how to delete it later.
`-KeepApp` leaves app files in place. Portable users can delete the extracted
folder; `%LOCALAPPDATA%\PharmacyPOC\data` is kept unless deleted/`-RemoveData`.

## Windows smoke-test checklist (required on real Windows 10/11 x64)

Run on a clean-ish Windows 10/11 x64 PC **with Wi-Fi/ethernet disconnected**
(no internet) and a local user account (non-admin). Record pass/fail, Windows
build, browser used, and any SmartScreen/AV prompts. Do not claim Windows
support until this is complete.

- [ ] SHA-256 of the zip matches the published `.sha256`; extraction has the
      single folder `pharmacy-poc-win-x64-portable` and all 16 entries.
- [ ] `certutil -hashfile ...\node.exe SHA256` = `5cba0ea9…e8e5` (or rely on manifest).
- [ ] **Portable run:** double-click `start-pharmacy.cmd` in the extracted folder
      with internet disconnected → launcher window shows URL; default browser
      opens the app within ~30 s; no admin prompt / firewall prompt.
- [ ] `GET http://127.0.0.1:<port>/api/health` → `{"ok":true,"service":"pharmacy-poc",…}`
      and `/` shows the real Pharmacy POC UI (`<title>Pharmacy POC · Offline workspace`).
- [ ] `%LOCALAPPDATA%\PharmacyPOC\data\pharmacy.db` is created; `GET /api/setup/status`
      shows `needsSetup:true` on a fresh data dir; complete setup/login with the
      demo store (synthetic data) if the UI is bundled; restart and confirm data persists.
- [ ] Run `verify-windows.ps1` in the extracted folder → **PASS** (node.exe version,
      `/api/health`, `/api/setup/status`, SQLite file created, temp cleaned).
- [ ] Close launcher window → process ends; check Task Manager no stray `node.exe`
      from this folder. Reopen → same data.
- [ ] **Install:** `install.ps1` completes without admin; Start Menu + Desktop
      “Pharmacy POC” shortcuts exist and launch the app; data folder is at
      `%LOCALAPPDATA%\PharmacyPOC\data`; no files written to `Program Files`.
- [ ] **Upgrade:** create a marker record/DB change; run `install.ps1` from the
      same package again (or a newer zip) → data still present, app version from
      `manifest.json`; shortcut works.
- [ ] **Uninstall (default):** `uninstall.ps1` → app folder + shortcuts gone,
      `data` folder still present; reinstall → data still there.
- [ ] **Uninstall `-RemoveData`:** after a backup, run it → app + data removed;
      `%LOCALAPPDATA%\PharmacyPOC` removed if empty.
- [ ] **Port conflict:** start another listener on 4310, launch → app starts on
      4311 (or next free) and the printed URL works.
- [ ] **Offline:** with internet off, all of the above work; no request to any
      public host is needed (browser devtools/network shows only 127.0.0.1).
- [ ] **SmartScreen/Defender:** note whether “Windows protected your PC” appears
      and that “More info → Run anyway” works; note any AV quarantine of node.exe.
- [ ] **Android + Windows combined (after host OCR routes are merged):** pair the
      phone with the Windows PC by code/QR, scan synthetic invoice offline, upload;
      confirm scan appears once; retry/duplicate/expired-code/revoked-device paths;
      USB export import fallback. (This branch’s Android evidence uses the mock host.)
- [ ] Record results in the PR / pilot notes; attach `verify-windows.ps1` output.

## This build (2026-12-22, rebuilt after syncing with `main`) — what was actually verified

Built on macOS arm64 from `feat/platform-delivery` synced with `main` at `71f2e7c`
(merge commit `d4e389c`: foundation #89, catalog #91, ops #92, UI #94), using the
cached official `node.exe`:

| Item | Value |
|---|---|
| Zip | `dist/pharmacy-poc-win-x64-portable.zip` — 39,333,757 B / **37.51 MB** (target ≤ 150 MB) |
| Zip SHA-256 | `6440d12ee8d31754518a246ee0b6669d47ac69e898889457f4aa99982b03f3ed` |
| Entries | 16 (11 hashed files + manifest.json + 4 directory entries), single top-level folder |
| node.exe | official v26.8.1 win-x64, 103,747,400 B, SHA-256 `5cba0ea9…e8e5`, PE32+ x86-64; matches nodejs.org SHASUMS256 |
| App bundle | `server.mjs` 1,769,083 B (esbuild bundle including catalog/inventory/ops routes; `node:sqlite` external built-in) |
| Web UI | **real Vite build** (`manifest.webUi = vite-build`): `dist/public/index.html` 852 B + `assets/index-WCOAUfLA.css` 43,232 B + `assets/index-DjZfq0KC.js` 268,765 B |
| Verifier | `node scripts/verify-package.mjs` → PASS (real-UI assertion passes; exit 0) |
| macOS launcher smoke | staged package run with Node 26.8.1: `/api/health` ok; `/` 200 real app HTML (852 B, `Pharmacy POC · Offline workspace`, JS+CSS assets); `/api/setup/status` `needsSetup:true`; DB created; 2nd instance picked 4311; SIGTERM stopped both children |
| Windows run | **NOT DONE** |

Build log summary: `[build] npm run build:web ...` (40 modules, Vite build OK),
`[build] npm run build:server ...`, `[node] using supplied node.exe (103747400 bytes,
SHA-256 verified)`, `[stage] node --check passed`, `[stage] staged 12 files, 101.0 MB
uncompressed`, `[zip] size: 39333757 bytes (37.51 MB)`, `web UI: vite-build`, verifier
PASS. The zip itself is not committed (git-ignored); the PR records hash/size and
the build command for reproduction.

To reproduce on any machine with the repo and `zip`/`unzip` (network needed only to
download the pinned official `node.exe` unless cached):

```bash
node scripts/build-windows.mjs            # downloads/verifies node.exe if not cached
node scripts/verify-package.mjs           # requires webUi=vite-build and a real index.html
```

## Gaps / unverified

- **Portable package execution on Windows unverified**: launching `node.exe`,
  HTTP on Windows, `node:sqlite` on NTFS, browser open via `cmd /c start`,
  PowerShell 5.1 parsing/execution, ExecutionPolicy, shortcut creation with
  `WScript.Shell`, Defender/SmartScreen, AV scanning of node.exe, path/locale
  and WAL behaviour, startup folder, upgrade while old app is running.
- **PowerShell scripts were not run or parse-checked** on this Mac (`pwsh` is not
  installed). They were written for Windows PowerShell 5.1 and reviewed by hand;
  the verifier only asserts text invariants. Run them on Windows first.
- The rebuilt zip includes the real UI and the server routes merged into `main`
  through `71f2e7c`; it has **not** been executed on Windows, and it was not rebuilt
  after any later `main` changes. Rebuild from the final branch head before pilot use.
- No code signing / certificate; unsigned zip + node.exe will likely trigger
  SmartScreen in downloaded form. No MSI/NSIS/auto-update/tray; portable zip +
  per-user PowerShell install is the POC path chosen after the feasibility spike
  rejected electron-builder (needs Wine) and SEA (99 MB, unsigned modified exe).
- The server does not yet include the host OCR/pairing routes (task-5); the Android
  evidence therefore uses a local mock host.
- The `windows-latest` workflow on `main` runs `npm run typecheck`, `npm test` and
  `npm run build`, then starts the built server on Windows and probes `/api/health`.
  It does **not** run `install.ps1`/`uninstall.ps1`/`verify-windows.ps1`, so
  PowerShell install, shortcuts, uninstall, Defender/SmartScreen and offline
  browser/installer checks remain manual gates from the checklist above.
