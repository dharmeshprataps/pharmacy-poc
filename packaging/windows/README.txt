Pharmacy POC - Windows portable package (64-bit, offline)
==========================================================
Version: see manifest.json (app version, Node version, build time and SHA-256s).
For a supervised trial alongside an existing ERP, read PILOT-START.txt first.

This folder contains everything needed to run the Pharmacy POC locally on
Windows 10/11 x64. No internet connection, no admin rights and no separate
Node.js install are required: the official Node runtime is bundled as
node.exe. All business data stays in a local SQLite database on this PC.

QUICK START (portable, no install)
----------------------------------
1. Extract the whole zip to a normal local folder, e.g. C:\PharmacyPOC-portable
   (do not run it from inside the zip or from a network/OneDrive folder).
2. Double-click:  start-pharmacy.cmd
3. Your default browser opens http://127.0.0.1:4310/ (or the next free port;
   the actual URL is printed in the launcher window). Keep that window open.
4. Portable mode stores data in: %LOCALAPPDATA%\PharmacyPOC\data
   (the same persistent folder used by the installed copy).

INSTALL FOR THIS USER (no admin)
--------------------------------
Double-click install-pharmacy.cmd in the extracted folder.
Alternatively, open PowerShell in this extracted folder and run:

    powershell -ExecutionPolicy Bypass -File .\install.ps1

The installer:
  - copies the app to %LOCALAPPDATA%\PharmacyPOC\app (upgrade-safe swap)
  - creates Start Menu and Desktop shortcuts ("Pharmacy POC")
  - creates %LOCALAPPDATA%\PharmacyPOC\data for the database and attachments
  - NEVER deletes or overwrites existing business data
  - does not need admin rights and does not open any inbound firewall port
    (the server listens on 127.0.0.1 only)
Optional switches: -NoDesktopShortcut, -Autostart (adds a Startup shortcut;
off by default), -NoLaunch, -InstallDir <path>.

VERIFY THE INSTALL (recommended before real use)
------------------------------------------------
    powershell -ExecutionPolicy Bypass -File .\verify-windows.ps1
Starts the packaged server with a temporary data folder, checks
GET /api/health and that SQLite is created, then stops it. It does not touch
your real data. A "PASS" means the bundled runtime, server and database
initialise on this Windows PC. Also see the smoke checklist in
packaging/windows/README.md in the source repository.

START / STOP
------------
Start: Start Menu -> "Pharmacy POC" (or the Desktop shortcut).
Stop:  close the launcher window or press Ctrl+C in it.
If port 4310 is busy the launcher picks the next free port (4310-4349) and
prints it; set PHARMACY_PORT before starting to force a port.
If the app was opened but the browser does not appear, open the URL printed
in the launcher window manually.

BACKUP AND RESTORE
------------------
All business data is in:  %LOCALAPPDATA%\PharmacyPOC\data
  - pharmacy.db (+ -wal / -shm files while the app is running)
  - attachments\ (uploaded prescription/scan files)
1. Stop Pharmacy POC (close the launcher window).
2. Copy the whole data folder to your backup drive/USB.
To restore: stop the app, replace the data folder with the backed-up copy,
start the app again. Back up regularly (e.g. daily after closing).
Do not place the data folder on a network share or a cloud-synced folder
(SQLite WAL locking can break there).

UNINSTALL
---------
From the installed app folder (%LOCALAPPDATA%\PharmacyPOC\app) or from the
extracted package:
    powershell -ExecutionPolicy Bypass -File .\uninstall.ps1
This removes the app files and shortcuts and KEEPS all business data.
To also delete business data (destructive - back up first):
    powershell -ExecutionPolicy Bypass -File .\uninstall.ps1 -RemoveData
Portable users: simply delete the extracted folder. Data in
%LOCALAPPDATA%\PharmacyPOC\data is kept unless you delete it yourself.

UPGRADES
--------
Extract the new package and run install.ps1 again (or run it from the new
package folder). App files are replaced; the data folder is never touched.

TROUBLESHOOTING / IMPORTANT NOTES
---------------------------------
- This POC build is NOT code-signed. Windows SmartScreen/Defender may show
  "Windows protected your PC" for the downloaded zip or node.exe; use
  "More info" -> "Run anyway" only if you received the package from a trusted
  source. For pilots, distribute the verified zip over an internal share and
  check its SHA-256 against the published .sha256 file.
- Windows 10/11 may block scripts from downloaded zips ("Unblock file" in
  file Properties, or run: Get-ChildItem | Unblock-File) before install.
- Keep the extracted/installed folder on a local disk.
- Antivirus may scan node.exe on first launch; the first start can take a
  few seconds longer.
- A Windows smoke test on real hardware is still required for each release;
  the build machine cannot run Windows. Run verify-windows.ps1 and follow the
  checklist in packaging/windows/README.md.
- Reports and receipts print from the browser (Ctrl+P); no printer driver is
  installed by this package.
- Logs: launcher/server messages appear in the console window. If the server
  fails to start, run verify-windows.ps1 from the package folder and include
  its output in a bug report.

Package contents
----------------
  node.exe            official Node.js win-x64 runtime (version in manifest.json)
  server.mjs          bundled Pharmacy POC API + static file server
  launcher.mjs        picks a free port, sets data dir, opens the browser
  start-pharmacy.cmd  double-click launcher
  install.ps1         per-user installer (shortcuts, upgrade-safe copy)
  uninstall.ps1       removes app + shortcuts; keeps data unless -RemoveData
  verify-windows.ps1  runtime/health/SQLite smoke check
  manifest.json       app version, Node version, file sizes and SHA-256 hashes
  dist\public\        web UI (or a clearly-labelled fallback page if the build
                      branch had no UI)
  README.txt          this file
