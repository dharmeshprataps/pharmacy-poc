# Pharmacy Scanner — Android offline invoice companion (PUR-10 / PUR-11)

Lightweight single-activity Java app for the Pharmacy POC. It captures/imports a
printed supplier invoice, checks basic image quality, runs **bundled ML Kit Latin
OCR on-device** (airplane-mode safe), builds a positioned-text JSON package with
y-centre row candidates, keeps it in a private pending queue, pairs with the store
PC and uploads over the local Wi-Fi/LAN. Saving the invoice file for USB / local
import is the fallback when the computer is unavailable.

This revision implements the **owner-directed Android UX follow-up (task-50 /
19:00Z chemist-focused acceptance update for #43 + #44)**: one simple four-step
sequence, plain-language photo guidance, an explicit “awaiting verification”
result state, clear connected/queued/sending/sent/needs-attention transfer states,
step-by-step pairing with shop + device names, concise USB instructions, and
technical detail hidden behind an optional diagnostics area.

- Application ID: `com.pharmacy.poc.scanner`
- Debug APK (built 2026-12-23, after the UX changes):
  `app/build/outputs/apk/debug/app-debug.apk` — **46,937,422 bytes**, SHA-256
  `a23dfaa63a1a9a8ef98a671d07d8632770428d81cfec9d5b5dc8f6ce2f8bf9d1`
  (build output is git-ignored; rebuild with the command below). This is the
  copy-corrected build after the host-label/USB-import review fixes.
- Evidence: [`evidence/`](evidence/) — real emulator screenshots (20), logcat,
  exported package, mock receipts, run state.
- Screen manifest for this PR: `docs/agent-ops/screens/pr-108/` (see the PR body).
- Host contract: agreed with task-5 / #95 — see “Payload contract” below.

> **Evidence scope:** everything marked “verified” below was run on the **headless
> Android emulator** (`Medium_Phone_API_37.0`, Android 17 / API 37, arm64-v8a,
> 1080×2400) with the **synthetic invoice** and the **local mock host**
> (`tools/mock-host.mjs`), **not** on a real phone, not with real supplier
> invoices, and not against the production host. Real-phone camera, OCR accuracy
> and latency on budget Android hardware remain **unverified** — see
> [Unverified / limitations](#unverified--limitations). #43 and #44 stay open.

## What the user sees — one simple sequence

The screen has a four-chip progress indicator (`1 Photo → 2 Check → 3 Read → 4 Send`)
and a plain sentence for the current step. The primary next action is always the
teal button in the current step's card.

| Step | What the user sees | What they can do |
|---|---|---|
| **1 Photo** | “Step 1 of 4 — Add a photo of the invoice.” Photo card with a one-line tip and privacy line: “Works offline. Photos and text stay on this phone until you send them.” | `Take photo` (primary), `Choose photo` (system gallery picker), `Sample invoice` (bundled synthetic sample). |
| **2 Check** | Large photo preview, then **plain guidance**: green “Photo looks clear — ready to read.” or amber “Photo is blurry — retake” / “Glare detected — move away from light” with a short hint. | `Rotate left`, `Rotate right`, `Trim edges` (auto-trim to the invoice content), `Reset edits`, `Read invoice text` (teal primary). Warnings never block reading; the hint says “You can still read the text if it looks readable.” |
| **3 Read** | “Step 3 of 4 — Reading the invoice on this phone…”; progress bar, `Reading…` and `Cancel`. The bundled model runs on-device (airplane mode is fine). | `Cancel` — plain notice “Reading cancelled. Nothing was saved; invoices already on this phone are unchanged.” |
| **4 Send** | “Invoice read — awaiting verification”: “Office staff must check the product, batch, expiry, quantity, price and tax on the store computer before anything is posted to stock. Nothing is posted from this phone.” Summary: “10 text rows recognised · saved on this phone”. Optional `See what was read` shows the numbered row candidates. | Pair / send / save a copy for USB (below). Retaking a photo or reading a new invoice never removes invoices already queued. |

**Photo guidance is advice, not a field guess.** The plain lines come from the same
quality check as before (Laplacian-variance blur; contrast / dark-percentile
washout for glare), but raw numbers are no longer in the main screen. Camera
permission denial shows: “Camera isn’t allowed. Choose a photo from the gallery
instead.” plus a banner and the gallery/sample fallback; the `Choose photo` picker
still works. (Verified on emulator: permission dialog → deny → plain notice →
gallery picker opened → `Sample invoice` still loaded.)

**Rows are not final.** The result card says “awaiting verification”; after a
successful upload the status says **“Sent — received for desktop review”** and
explains that office staff verify the rows before anything is posted. Nothing is
auto-posted from the phone; the host parses `blocks[]` and a reviewer confirms
fields (PUR-12 / #45).

### Send states (at a glance)

| State | Headline shown in “Send to the store computer” |
|---|---|
| Not connected | “Not connected yet — pair the store computer to send” / “N invoices saved on this phone — pair the computer to send” |
| Connected, queue empty | “Connected — nothing waiting to send” |
| Connected, queued | “Connected — 1 invoice waiting to send” (+ `Send invoice now` / `Send N invoices now`) |
| Sending | “Sending invoice to the store computer…” + progress bar |
| Sent | “Sent — received for desktop review” + “✓ Sent 19:32 UTC — received for desktop review” lines and the desktop-review explanation |
| Needs attention | “Needs attention — 1 invoice still saved on this phone” + per-invoice line “Needs attention — could not send” (or “pair the computer again” after a revoked token) + a plain retry hint |

Per-invoice queue lines read “Invoice from 19:15 UTC / Waiting to send”,
“Sending…”, “Needs attention — could not send”, or “Needs attention — pair the
computer again”. The queue survives rescanning, app restarts and failed uploads.
`Send invoice now` sends every queued invoice in order; a network failure stops
early and keeps the rest; a revoked/invalid device token clears the pairing once
and keeps every invoice pending. After the mock auto-revoked the device in the
evidence run: scan 1 was accepted, scan 2 returned 401 `DEVICE_REVOKED` → pairing
cleared, “Needs attention — pair the computer again”, invoice kept → fresh code
→ re-pair → send → “Sent — received for desktop review”.

### Pairing — plain steps matching the real host UI, shop + device name

Not connected yet shows **four numbered steps that match the actual host UI**
(**Invoice scanner → Devices & pairing → Pair a shop Android phone → Generate
pairing code**; host `main` 7cdbc05 `ScannerPage.tsx`) and two fields:

1. “On the store computer, open Pharmacy POC, then Invoice scanner → Devices & pairing.”
2. “Under “Pair a shop Android phone”, choose Generate pairing code. A one-time 8-character code appears for 5 minutes.”
3. “Type that code into this phone and tap Pair phone.”
4. “For the address, ask the computer operator for this computer’s local address — the pairing screen shows the port to add after it.”

Fields: **Pairing code from the computer** (8 characters, upper-case) and **Store
computer address** (e.g. `192.168.1.20:4310`). The host pairing screen shows only
the **port** (`window.location.port`) and never the PC’s LAN address, so the app
asks the user to get the local address from the operator and add the port shown
on that screen (the field hint says this). Local discovery/QR is not implemented
— no protocol/API/URL wording is shown.

Errors are plain: “That code isn’t right…”, “That code has expired. Ask the
computer to show a new code — codes last 5 minutes.”, “That code has already been
used. Ask the computer for a new code.”, “Can’t reach the store computer…”, and a
404 says “This computer doesn’t seem to be showing the pairing screen. Open
Pharmacy POC on the computer, then Invoice scanner → Devices & pairing, and try
again.”

**Host-copy gaps (recorded host `/scanner` follow-up, NOT changed in this PR):**
the host pairing screen tells the phone user to choose “Pair with store” and enter
“a device name”, and the host never displays the PC’s LAN address. The app button
is **Pair phone** and it sends its own device name (“Pharmacy Scanner (<model>)”)
automatically; the app’s steps follow the host’s actual labels/path and ask the
operator for the local address. Host copy/display fixes and a desktop list of the
phone name are a separate host follow-up.

After pairing the card shows **“Connected to Shree Medical Store, Pune”** (the
shop name is read from the computer’s public `GET /api/setup/status`; if the host
does not return it the app says “Connected to the store computer” and “The shop
name is shown on the computer’s Invoice scanner screen.”) and **“Paired as
‘Pharmacy Scanner (sdk_gphone64_arm64)’.”** — the device name the computer
displays in its device list. `Forget this computer` asks for confirmation.
Tokens/device ids are app-private and are never shown as primary copy.

### No connection? Save a copy for USB

The fallback box says: “Save the invoice file to this phone, copy it to a USB
stick, then hand it to office staff to import on the store computer. An imported
invoice still needs the same review and is added only once.”

The desktop **Import file** control does **not** exist on the host yet (recorded
host `/scanner` follow-up: `POST /api/ocr/import` exists server-side, but the
Scanner page has no import control at main 7cdbc05), so the app does not point at
a nonexistent PC control — it tells the user to hand the file to office staff.
**Until that host follow-up lands, the USB path is export-only on the PC.**

- **Save invoice for USB** — the system file picker (`ACTION_CREATE_DOCUMENT`,
  suggested name `invoice-<date>-<shortid>.json`), one picker per queued invoice;
  the confirmation says “Invoice file saved. Copy it to a USB stick and hand it to
  office staff to import on the store computer. An imported invoice still needs
  the same review.” (Verified on emulator: system “Save to Downloads” picker →
  SAVE → `USB_SAVE_DONE count=1`.)
- **Save copies on this phone** — writes copies of all unsent invoices
  (`invoice-<date>-<shortid>.json` + `.jpg` + `README-EXPORT.txt`) into the app’s
  exports folder without a picker — the same `invoice-*.json` naming as the USB
  picker (useful on test devices; the activity line says “Saved 1 copy on this
  phone.”). The exported file is the exact upload body; `README-EXPORT.txt` uses
  the same `invoice-<date>-<shortid>` names and explains the import follow-up.

Both fallback paths therefore produce an `invoice-<date>-<shortid>.json`. An
acknowledged LAN upload and a (host-follow-up) USB import share the same host-side
`scanId` dedupe: importing the same invoice twice must not create a second draft.

### Diagnostics stay optional

Raw quality metrics (blur score, contrast, dark p2, highlight share), scan id,
image sha-256, byte sizes, block/line/element counts, pairing device id/address,
storage paths and the technical event log are **hidden by default** behind
`Diagnostic details (support)` at the bottom of the screen. The evidence run
asserts `Scan ID:` is not present in the UI hierarchy until that toggle is opened
(`run-state.json` → `diagnosticsHiddenByDefault: true`). Source evidence and
technical metadata are still retained: the pending package JSON + JPEG + meta in
`files/pending/<scanId>/`, the acknowledged log and the exported copies.
“See what was read” is a separate optional preview of the rows; it does not expose
payload internals.

## What it does (technical summary)

| Area | Implementation |
|---|---|
| Image source | Bundled synthetic sample (`Sample invoice`); system photo picker (`ACTION_OPEN_DOCUMENT`, `Choose photo`); camera (`ACTION_IMAGE_CAPTURE` + `FileProvider` + runtime `CAMERA` permission, `Take photo`, output in app cache). EXIF rotation is applied on import; decoded images are limited to 1800 px max dimension. Camera denial → plain notice + banner; gallery/sample fallback. |
| Corrections | `Rotate left` / `Rotate right` 90°; `Trim edges` auto-trims blank margins to the dark-ink bounding box (+24 px padding); `Reset edits`. **No manual touch crop, perspective correction or deskew** (documented limit). |
| Quality guidance | Blur = variance of 4-neighbour Laplacian (< 120 → blurry); glare/washout = contrast p95−p2 < 120 or dark p2 > 110. UI shows the plain lines from `ScannerStates.qualityAdvice()`; `quality` in the package still carries `blurScore`, `glareFraction`, `contrast`, `darkPercentile`, `usable`, `warnings`. Advisory only; no field values are estimated. |
| OCR | `com.google.mlkit:text-recognition:16.0.1` **bundled** Latin model inside the APK (no Play Services, no model download). `OCR_START`/`OCR_SUCCESS`/`OCR_ROW` logged under tag `PharmacyScanner`. Progress + Cancel. |
| Package | `scanId` (UUID v4, generated at OCR start), `capturedAt` (UTC ISO-8601), JPEG ≤ 2 MB (max dim 1800, quality 84→60 then 0.75 downscale fallback), `imageBase64`, `imageSha256`, `mime: image/jpeg`, `pages[]`. |
| Positioned text | `blocks[]` = flat line-level fragments with **pixel** `bbox {x,y,w,h}`, `confidence`, `angle`; `textBlocks[]` = ML Kit blocks → lines → elements; `rows[]` = candidates rebuilt by clustering line bounding boxes on y-centre (vertical overlap ≥ 50% of the smaller height) and ordering cells left-to-right. `result.getText()` is never used for table rows. |
| Pending queue | `files/pending/<scanId>/{package.json,image.jpg,meta.json}` (app-private). Saved immediately after OCR before any upload attempt; status, attempts and last error are shown in plain language. Retry = send again; “Delete unsent invoices” lives under diagnostics and asks for confirmation. |
| Pairing | Store-computer address + 8-character code; `POST /api/devices/pair {code, name}` → `{deviceId, token, storeId, deviceName, authorizedAt}`; optional shop name from `GET /api/setup/status` (public, best effort). Token/deviceId are in app-private `SharedPreferences` (`allowBackup=false`, excluded from backup/device transfer). 410 expired / 400 invalid / 409 used are mapped to plain messages. Only loopback/RFC1918/link-local numeric hosts (+ `localhost`) are accepted — **public internet hosts are rejected**. No QR scanning (manual code is the “code or QR” path). |
| Upload | `POST /api/ocr/scans` with `Authorization: Bearer <token>` and the package JSON. 2xx → invoice removed from pending and appended to `files/acknowledged.log` (shown as “Sent … — received for desktop review”); network/4xx/5xx keep it pending (attempts++). 401 `DEVICE_REVOKED`/`INVALID_DEVICE_TOKEN` clears pairing, keeps every invoice pending and asks to pair again. 409 conflict / 400 validation keep it pending for USB export. |
| USB / local file | `Save invoice for USB` (`ACTION_CREATE_DOCUMENT`, `application/json`) and `Save copies on this phone` (app exports folder) — both produce `invoice-<date>-<shortid>.json`. Copy tells the user to hand the file to office staff for import on the store computer; the PC Import-file control is a recorded host follow-up (not in this PR). Same host validator + scanId dedupe when import lands. |
| Safety | No stock/purchase posting from the phone; no patient data; token never in packages/exports/logs; only private LAN hosts; the host parses and a reviewer confirms before posting. |

### Payload contract (schemaVersion 1)

Unchanged from #98. `blocks[]` is the array the host parser reads (one block per
ML Kit line/cell); `textBlocks`, `rows`, `quality`, `imageSha256` are additive and
ignored by the non-strict host schema. Bboxes are **pixels, top-left origin**, in
the stored page image (`width`/`height`). The pairing token is never in the
package.

```json
{
  "schemaVersion": 1,
  "scanId": "f067e9af-95c6-4a8c-ab8c-b67bc434ceeb",
  "capturedAt": "2026-12-22T20:00:26.000Z",
  "sourceChannel": "android",
  "mime": "image/jpeg",
  "imageBase64": "<base64 JPEG>",
  "imageSha256": "06816aad…5f154f",
  "imageBytes": 80924,
  "width": 1140,
  "height": 1350,
  "rotation": 0,
  "device": { "deviceId": "dev_f8ca…", "name": "Pharmacy Scanner (sdk_gphone64_arm64)" },
  "quality": { "blurScore": 6323, "glareFraction": 0.95, "contrast": 176, "darkPercentile": 79, "usable": true, "warnings": [] },
  "pages": [{
    "pageNumber": 1, "width": 1140, "height": 1350,
    "blocks": [
      { "text": "Paracetamol 500mg", "bbox": { "x": 108, "y": 350, "w": 186, "h": 20 }, "confidence": 0.8916, "angle": 0 }
    ],
    "textBlocks": [
      { "text": "…", "bbox": { "x": 0, "y": 0, "w": 0, "h": 0 },
        "lines": [{ "text": "…", "bbox": { "x": 0, "y": 0, "w": 0, "h": 0 }, "confidence": 0.9, "angle": 0,
                    "elements": [{ "text": "…", "bbox": { "x": 0, "y": 0, "w": 0, "h": 0 }, "confidence": 0.92 }] }] }
    ],
    "rows": [
      { "rowIndex": 5, "yCenter": 360, "top": 350, "bottom": 370,
        "text": "1 | Paracetamol 500mg | PC-2401 | 08/2027 | 10 | 25.50 | 255.00",
        "cells": [{ "text": "1", "bbox": { "x": 60, "y": 353, "w": 7, "h": 14 }, "confidence": 0.8242 }] }
    ]
  }]
}
```

`android/tools/validate-scan-package.mjs` enforces the contract (image hash, JPEG
signature, pixel bbox inside the page, row cells matching `blocks[]`, no token
fields); the mock host and unit tests use it. `node android/tools/validate-scan-package.mjs --json <file>`
prints a machine-readable result for the test harness (child-process invocation is
Windows-safe).

### Actual row reconstruction (emulator, synthetic invoice)

```
 1. SUNRISE PHARMA DISTRIBUTORS
 2. GSTIN: 27ABCDE1234F125 Invoice No: INV-2026-0042 | Date: 22-12-2026
 3. Supplier: Sunrise Pharma Distributors, Mumbai
 4. Buyer: Shree Medical Store, Pune
 5. Medicine | Batch | Exp | Qty | Rate | Amount
 6. 1 | Paracetamol 500mg | PC-2401 | 08/2027 | 10 | 25.50 | 255.00
 7. 2 | Amoxicillin 250mg | AM-1187 | 03/2027 | 5 | 62.00 | 310.00
 8. 3 | Cetirizine 10mg | CT-5520 | 11/2026 | 8 | 18.75 | 150.00
 9. Total: Rs. 715.00
10. GST @ 12%: Rs. 85.80 | Grand Total: Rs. 800.80
```

33 lines / 64 elements / 10 row candidates. Known OCR noise on this synthetic bill:
GSTIN `…F1Z5` read as `…F125` (Z→2) and the row-number `#` column read as 1/2/3.
Rows are candidates shown only in “See what was read”; the host parses `blocks[]`
and a reviewer decides. Row 10 merges two footer labels because ML Kit returned
one line — same as before.

## Build

Toolchain verified on this Mac (2026-12-23): OpenJDK 17.0.21.1, Gradle 8.11.1
(wrapper, cached), AGP 8.7.3, compileSdk 35, build-tools 36.0.0,
ML Kit 16.0.1, `androidx.core:core:1.13.1` (FileProvider only), JUnit 4.13.2 for
JVM unit tests.

```bash
export JAVA_HOME=/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home
export ANDROID_HOME="$HOME/Library/Android/sdk"
cd android
printf 'sdk.dir=%s/Library/Android/sdk\n' "$HOME" > local.properties   # git-ignored
./gradlew testDebugUnitTest assembleDebug --console=plain
# -> app/build/outputs/apk/debug/app-debug.apk
```

- `ScannerStates.java` holds the pure-Java state sequence + plain-language copy;
  `app/src/test/java/com/pharmacy/poc/scanner/ScannerStatesTest.java` has **7 JVM
  unit tests** (step sequence, blur/glare/clear guidance, awaiting-verification
  explanation, transfer states, pairing steps + shop/device names, USB
  instructions, and “no protocol/payload/raw-metric jargon in primary copy”).
  `./gradlew testDebugUnitTest` → **BUILD SUCCESSFUL, 7 tests passed**.
- `app/build.gradle.kts` adds `junit:junit:4.13.2` + UTF-8 Java compile encoding
  (em dash/curly quotes in the copy) and the `kotlin-bom:1.8.22` alignment needed
  for ML Kit + androidx.core.
- Debug build only; no release signing/R8. `local.properties`, `.gradle/`,
  `app/build/`, `*.apk` are git-ignored.

## Tests / checks (this branch, `main` at `5f5f8f6`)

```text
$ npx tsc --noEmit                  -> exit 0
$ npx vitest run                    -> 26 files / 231 tests passed
$ npm run build                     -> Vite (dist/public) + dist/server.mjs OK
$ cd android && ./gradlew testDebugUnitTest assembleDebug
                                    -> BUILD SUCCESSFUL; 7 JUnit tests passed
$ node android/tools/validate-scan-package.mjs android/evidence/exports/scan-*.json
                                    -> PASS (33 blocks, 80,924 B JPEG)
```

`tests/unit/platform-delivery.test.ts` (from #98) still reads the exported
package in `android/evidence/exports/` and passes (1140×1350, 33 blocks, 10 rows,
80,924 B).

## Emulator smoke test (what the evidence shows)

The emulator is the pre-existing headless AVD `Medium_Phone_API_37.0` (Android 17 /
API 37, arm64-v8a, 1080×2400). Boot took ~15 s this run; software GPU can show a
“System UI isn’t responding” dialog (the driver taps **Wait**) — do not benchmark
on this emulator. The driver is committed so the run is repeatable; it uses the
real app UI via `adb` + `uiautomator`.

```bash
export PATH="$HOME/Library/Android/sdk/platform-tools:$PATH"
android/scripts/start-emulator.sh

# Mock host (test double). --ttl-ms is raised for the long scripted run; the app's
# expiry path is exercised with the pre-expired EXPIRED1 code.
node android/tools/mock-host.mjs --port 18787 --code PAIR2026 \
  --expired-code EXPIRED1 --used-code USED0001 --reject-uploads 1 \
  --revoke-after-upload --out-dir /tmp/pharmacy-mock \
  --store-name "Shree Medical Store, Pune" --ttl-ms 1200000

# Drives the whole owner UX flow and saves real screenshots into android/evidence/
python3 android/scripts/emulator-smoke.py --evidence-dir android/evidence \
  --host http://10.0.2.2:18787 --mock-state-url http://127.0.0.1:18787
```

The driver resets app data, installs the debug APK and runs: initial capture →
blur asset → glare asset → airplane-mode offline proof → sample → clear guidance
→ trim → reset → read (progress capture) → awaiting verification → what-was-read →
save copies on phone → USB instructions → expired/wrong/used pairing errors →
valid pair → 503 send failure → rescan while queued (2 invoices) → retry with
auto-revoke (scan1 accepted, scan2 401) → re-pair fresh code → send → sent for
desktop review → diagnostics toggle → camera permission denial + gallery picker +
sample fallback. (The cancel-reading and USB file-picker captures are targeted
follow-ups after the main run; see below.)

### Measured results (run 2026-12-23 01:27–01:37 IST; follow-ups 01:37–01:39 IST) — copy-corrected recapture

| Step | Result |
|---|---|
| Offline proof | `airplane_mode_on=1`; `ping -c 1 -W 2 8.8.8.8` → `connect: Network is unreachable` while sample loaded + OCR ran (`offline-proof.txt`). |
| Capture start | Step 1 of 4; `Take photo` / `Choose photo` / `Sample invoice`; privacy line; pairing steps visible below (`ux-01-capture.png`). |
| Quality — blur | Bundled `invoice_blur.png` (Gaussian radius 3.2) → **“Photo is blurry — retake”** + **“Glare detected — move away from light”** + short hints; raw metrics only in diagnostics (`ux-03-quality-blur.png`, `quality-blur.txt`). |
| Quality — glare | Bundled `invoice_glare.png` → **“Glare detected — move away from light”** (`ux-04-quality-glare.png`, `quality-glare.txt`). |
| Quality — clear | Sample → “Photo looks clear — ready to read.” (`ux-02-photo-clear.png`). |
| Edit | `Trim edges` → “Empty edges trimmed. Check the photo, then read the invoice again.” (trimmed 1097×525 preview); `Reset edits` restores 1140×1350 (`ux-05-photo-edited.png`, `photo-edited.txt`). |
| Read (offline) | Captured in-progress state: Step 3, “Reading the invoice on this phone…”, progress bar, `Reading…` + `Cancel` (`ux-06-reading.png`). OCR 2,938 ms (second scan 2,694 ms on this slower emulator run); 32 blocks / 33 lines / 64 elements / 10 rows; JPEG 80,924 B; package 127,671 B; scanId `f067e9af-…-ceeb` (`logcat-main.txt`). |
| Awaiting verification | “Invoice read — awaiting verification” + office-staff review paragraph + “10 text rows recognised · saved on this phone” + `See what was read`; Send card: “1 invoice saved on this phone — pair the computer to send” (`ux-07-awaiting-verification.png`). |
| See what was read | Optional row preview expanded with the 10 numbered rows; no raw IDs/metrics (`ux-08-what-was-read.png`). Toggle hidden again. |
| USB fallback | `Save copies on this phone` → “Copy saved on this phone…” in the USB box; instructions + both buttons visible (`ux-09-usb-fallback.png`); exported `invoice-20261223-0131-f067e9af.json` (127,671 B) + `.jpg` (80,924 B) pulled; validator PASS. `README-EXPORT.txt` uses the same `invoice-<date>-<shortid>` names and notes the host import control is a follow-up. |
| Pairing errors | expired → “That code has expired. Ask the computer to show a new code — codes last 5 minutes.” (410); wrong → “That code isn’t right. Check the 8 characters shown on the computer and try again.” (400); used → “That code has already been used. Ask the computer for a new code.” (409). Screenshot of expired state (`ux-10-pairing-error.png`). |
| Paired / connected | “Connected — 1 invoice waiting to send”; “Connected to Shree Medical Store, Pune” (from `/api/setup/status`); “Paired as ‘Pharmacy Scanner (sdk_gphone64_arm64)’.” (`ux-11-paired-connected.png`). |
| Send failure | mock 503 → “Needs attention — 1 invoice still saved on this phone”; pending line “Needs attention — could not send” + hint; attempts=1, lastError stored (`ux-12-send-failed.png`, `pending-meta-after-failure.json`). |
| Rescan while queued | After the failure, `Sample invoice` + read again → queue has the old failed invoice **and** the new “Waiting to send” invoice; “Send 2 invoices now” (`ux-13-rescan-two-queued.png`). |
| Retry / revocation | `Send 2 invoices now`: scan1 `f067e9af…` accepted (201; mock auto-revoked the device) → scan2 `22ff617c…` `401 DEVICE_REVOKED` → pairing cleared, scan2 kept: “Needs attention — pair the computer again”; corrected pairing steps shown again (`ux-14-revoked-needs-attention.png`). |
| Re-pair / sent | Fresh code from mock (`RMNCKXZ7`) → paired (`dev_c750…`) → `Send invoice now` → 201 → **“Sent — received for desktop review”**, recent-send lines for both invoices, “nothing waiting to send” (`ux-15-sent-desktop-review.png`, `mock-state-final.json`). |
| Camera denial | `pm revoke CAMERA` → `Take photo` → system dialog “Don’t allow” → “Camera isn’t allowed. Choose a photo from the gallery instead.” + banner; `Choose photo` opened the system picker; `Sample invoice` still loaded the photo (`ux-16-camera-denied.png`, `camera-denied.txt`, `run-state.json`). |
| Diagnostics | `Diagnostic details (support)` expands raw scan id, sha-256, image/package sizes, block/line/element counts, blur/contrast/p2/highlight numbers, pairing id/address, paths and log; `Scan ID:` is absent before opening (`ux-17-diagnostics.png`, `diagnostics.txt`). |
| Cancel reading | **Targeted follow-up** on cleared app data: tap Read then Cancel → `OCR_CANCELLED` at 01:37:36; “Reading cancelled. Nothing was saved; invoices already on this phone are unchanged.”; pending list identical before/after (empty) (`ux-18-ocr-cancelled.png`, `ocr-cancelled.txt`). |
| USB file picker | **Targeted follow-up**: `Save invoice for USB` → system “Save to Downloads” picker with suggested `invoice-20261223-0138-6929dfda.json` (`ux-19-usb-picker.png`; an earlier synthetic test file is also visible in Downloads) → SAVE → `USB_SAVE_DONE count=1`; “Invoice file saved. Copy it to a USB stick and hand it to office staff to import on the store computer. An imported invoice still needs the same review.”; activity “Saved 1 invoice file for USB.” (`ux-20-usb-saved.png`). |
| Host received | mock: `RECEIVED scanId=22ff617c… blocks=33 rows=10 image=80924B` and `RECEIVED f067e9af…`; both packages validate; pending cleared after acks (`mock-received/scan-*.json` + `receipts.jsonl`, `mock-state-final.json`). |

`evidence/run-state.json` records scan IDs, capture names, quality text, pairing
text, camera-denial result, follow-up notes and screenshot list;
`evidence/emulator-run.log` is the driver's step log; `evidence/logcat-main.txt`
has `OCR_*`, `QUALITY`, `PAIR_*`, `UPLOAD_*`, `EXPORT_*`, `USB_*`,
`CAMERA_PERMISSION_DENIED` lines. `evidence/exports/` holds the exported invoice
JSON + JPEG; `evidence/mock-received/` holds the two packages the mock host
received (copied from its `--out-dir`) plus `receipts.jsonl`; `mock-state-final.json`
is the mock state after the run.

### Debug-only test hooks

Debuggable builds accept `--es debugSample invoice_blur.png|invoice_glare.png` on
the launch intent; `Sample invoice` then loads that bundled degraded asset instead
of `invoice.png` (quality-warning screenshots). Release builds ignore the extra
(gated on `ApplicationInfo.FLAG_DEBUGGABLE`). No synthetic asset is presented as a
real invoice; no field is fabricated.

## Unverified / limitations (read before claiming #43/#44 complete)

**Verified only on the emulator with the synthetic invoice and the local mock
host. #43 and #44 remain open.** Specifically not verified here:

1. **Real phone hardware / camera / gallery selection.** `Take photo`,
   `ACTION_IMAGE_CAPTURE`, EXIF rotation and gallery selection of a real photo are
   implemented and compile, but only the **permission-denied** path and the
   **picker opening** were exercised on the emulator; no real camera photo was
   captured or read. Real invoice accuracy/latency on budget Android hardware —
   there are **no real-invoice measurements**. Known synthetic-bill OCR noise:
   `Z→2` in the GSTIN, `#` header → `1`.
2. **Real host + host `/scanner` gaps (separate host follow-up, not this PR).**
   Pairing/upload were tested against `android/tools/mock-host.mjs` (also serving
   `GET /api/setup/status` for the shop name), implementing the agreed task-5
   contract; they were **not** re-run against the merged host routes on this
   branch. Against the actual host at `main` 7cdbc05 the app copy now matches the
   real path/labels, but four host gaps remain and are recorded for a separate
   host follow-up: **(a)** the scanner page has **no “Import file” control**
   (`POST /api/ocr/import` exists server-side; `src/client` never calls it) — the
   USB flow is export-only until that lands; **(b)** the host shows only the
   **port**, never the PC’s LAN address, so the phone asks the operator for the
   local address; **(c)** host copy still says the phone should “choose Pair with
   store” and enter “a device name” while the app button is **Pair phone** and it
   sends its own name; **(d)** there is no QR image/host discovery. Re-run the
   driver against the merged host after the follow-up.
3. **Manual crop / perspective / deskew / multipage.** Not implemented. Only 90°
   rotation, automatic ink-bbox trim (`Trim edges`) and reset; one page per scan.
4. **Pairing QR scan.** The PC can show a QR (`qrPayload`) but the phone only
   accepts the manually typed 8-character code + computer address. No QR scanning;
   no local discovery (the address is typed once).
5. **Shop name.** It is read best-effort from the public `GET /api/setup/status`
   store name; the pair response itself does not include it. If the host does not
   return a store name, the screen says “Connected to the store computer” and the
   paired device name is shown. If a different shop is configured, the app shows
   whatever that endpoint reports.
6. **USB details.** The system file picker → Downloads position was exercised, but
   not an actual removable USB/SD drive. The host has **no desktop import control
   yet** (see item 2), so an exported file cannot be imported on the PC in this
   build; the USB path is export-only until the host follow-up lands. `Save copies
   on this phone` uses the app-specific external folder, which is awkward for real
   users on Android 11+ — `Save invoice for USB` (picker) is the intended path.
   Both paths write `invoice-<date>-<shortid>.json` (+ `.jpg` for the copies
   helper); `README-EXPORT.txt` uses the same names.
7. **No Android instrumentation tests.** `ScannerStatesTest` covers the copy and
   state sequence on the JVM; the real UI is covered by the emulator driver.
   Row/bbox logic is covered by the real OCR run and the host contract unit tests.
8. **Security envelope unchanged.** LAN HTTP is cleartext; token in app-private
   `SharedPreferences` (not Keystore); no pinning; only private/LAN numeric hosts
   accepted; backup/device transfer disabled; token never exported/logged. POC,
   not production security.
9. **Other.** Latin recognizer only; uploads not cancellable mid-request (retry
   keeps pending); one rescan flow tested; emulator software GPU timings not
   representative; no release signing/Play Store build. `Save invoice for USB`
   and the cancel-reading state were captured in targeted follow-ups after the
   main flow (noted in the table and `run-state.json`).

## Files

```
android/
  app/src/main/java/com/pharmacy/poc/scanner/
    MainActivity.java        step-based single-activity UI: 1 Photo → 2 Check → 3 Read → 4 Send,
                             plain quality guidance, awaiting-verification result, transfer states,
                             pairing steps, USB fallback, collapsed diagnostics
    ScannerStates.java       pure-Java state sequence + plain-language copy (unit-tested)
    OcrEngine.java           bundled ML Kit wrapper, positioned blocks/lines/elements + y-centre rows, cancel
    ScanPackage.java         schemaVersion 1 JSON builder, SHA-256, bbox helpers
    ImageQuality.java        blur/contrast/glare heuristics; plain flags + raw metrics
    HostClient.java          LAN-only address validation, plain error messages, pair/upload HTTP, fetchStoreName()
    ScanStore.java           private pending queue, exports, acknowledged history, pairing prefs, ack log
  app/src/test/java/com/pharmacy/poc/scanner/ScannerStatesTest.java   7 JVM unit tests
  app/src/main/assets/{invoice,invoice_blur,invoice_glare}.png       synthetic test assets
  tools/mock-host.mjs        local test double for /api/devices/pair + /api/ocr/scans + /api/setup/status
  tools/validate-scan-package.mjs   package validator (also used by unit tests / mock)
  scripts/start-emulator.sh  boot headless AVD
  scripts/install-run.sh     adb install + launch
  scripts/emulator-smoke.py  UX evidence run (adb + uiautomator, 18 captures + follow-ups)
  evidence/                  ux-01..ux-20 screenshots, logs, exported package, run-state, mock state
```

Issue references: **PUR-10** (#43), **PUR-11** (#44); related **SYS-09** (#79),
**SYS-10** (#80), **PUR-12** (#45). Keep #43/#44 open until real-phone validation
and merged-host re-run are done.
