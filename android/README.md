# Pharmacy Scanner — Android offline invoice companion (PUR-10 / PUR-11)

Lightweight single-activity Java app for the Pharmacy POC. It captures/imports a
printed supplier invoice, checks basic image quality, runs **bundled ML Kit Latin
OCR on-device** (airplane-mode safe), builds a positioned-text JSON package with
y-centre row candidates, keeps it in a private pending queue, pairs with the store
PC and uploads over the local Wi-Fi/LAN. Exporting JSON + JPEG to app files is the
USB/file-import fallback.

- Application ID: `com.pharmacy.poc.scanner`
- Debug APK (built 2026-12-22): `app/build/outputs/apk/debug/app-debug.apk`
  — **46,855,275 bytes (44.7 MiB)**, SHA-256 `333ffaa6a66bee71234f9b29afee17d29833f7df182a5c42b9089a07b487ea7e`
  (build output is git-ignored; rebuild with the command below).
- Evidence: [`evidence/`](evidence/) — emulator screenshots, logcat, exported package, mock receipts.
- Host contract: agreed with coder-purchasing (task-5) — see “Payload contract” below.

> **Evidence scope:** everything marked “verified” below was run on the **headless
> Android emulator** (`Medium_Phone_API_37.0`, Android 17 / API 37, arm64-v8a,
> 1080×2400) against the **local mock host** (`tools/mock-host.mjs`), not on a real
> phone, not against the merged production host, and not with real invoices. See
> [Unverified / limitations](#unverified--limitations).

## What it does

| Area | Implementation |
|---|---|
| Image source | Bundled synthetic sample (`Load sample`); system photo picker (`ACTION_OPEN_DOCUMENT`); camera (`ACTION_IMAGE_CAPTURE` + `FileProvider` + runtime `CAMERA` permission, output in app cache). EXIF rotation is applied on import; decoded images are limited to 1800 px max dimension. |
| Corrections | Rotate left/right 90°; auto-trim blank margins to the dark-ink bounding box (+24 px padding); reset edits. Rotation and trim are the implemented corrections — there is **no manual touch crop, perspective correction or deskew**. |
| Quality guidance | Blur score = variance of 4-neighbour Laplacian; contrast = p95−p2 luminance; dark p2; highlight share. Warnings: “Image may be blurry…” (blur < 120) and “Washed-out contrast — possible glare or overexposure” (contrast < 120 or dark p2 > 110). Thresholds calibrated on the bundled invoice + degraded variants. Heuristics are advisory; the app never estimates or invents fields. |
| OCR | `com.google.mlkit:text-recognition:16.0.1` **bundled** Latin model inside the APK (no Play Services, no model download). `OCR` runs with airplane mode on; progress bar + Cancel; `OCR_START`/`OCR_SUCCESS`/`OCR_ROW` logged under tag `PharmacyScanner`. |
| Package | `scanId` (UUID v4, generated at OCR start), `capturedAt` (UTC ISO-8601), JPEG ≤ 2 MB (max dim 1800, quality 84→60 then a 0.75 downscale fallback), `imageBase64`, `imageSha256`, `mime: image/jpeg`, `pages[]`. |
| Positioned text | `blocks[]` = flat line-level fragments with **pixel** `bbox {x,y,w,h}`, `confidence`, `angle`; `textBlocks[]` = ML Kit blocks → lines → elements (all positioned, confidences, angles); `rows[]` = candidates rebuilt by clustering line bounding boxes on y-centre (vertical overlap ≥ 50% of the smaller height) and ordering cells left-to-right. `result.getText()` is never used for table rows. |
| Pending queue | `files/pending/<scanId>/{package.json,image.jpg,meta.json}` (app-private). Saved immediately after OCR before any upload attempt; status, attempts and last error are shown. Retry = upload again; `Clear pending` asks confirmation. |
| Pairing | Host base URL + 8-character code entered manually; `POST /api/devices/pair {code, name}` → `{deviceId, token, …}`. Token/deviceId are kept in app-private `SharedPreferences` (`allowBackup=false`, excluded from backup/device transfer). Pairing errors 410 expired / 400 invalid / 409 used are shown with specific messages. Only loopback/RFC1918/link-local numeric hosts (and `localhost`) are accepted — **public internet hosts are rejected**. |
| Upload | `POST /api/ocr/scans` with `Authorization: Bearer <token>` and the package JSON. 2xx → the scan is removed from pending and logged to `files/acknowledged.log`; network/4xx/5xx errors keep it pending (attempts++). 401 `DEVICE_REVOKED`/`INVALID_DEVICE_TOKEN` clears the stored pairing, keeps every scan pending and asks for a new code. A scan stays pending on 409 conflict / 400 validation. |
| USB/file fallback | `Save export files (pending)` writes `scan-<id>.json` (exact upload body, image embedded) + `scan-<id>.jpg` + `README-EXPORT.txt` to `/sdcard/Android/data/com.pharmacy.poc.scanner/files/exports/`. `Export last package…` uses `ACTION_CREATE_DOCUMENT` to save the JSON at a user-chosen location. Import on the PC via the host’s OCR/file import (same scanId dedupe). |
| Safety | No stock/purchase posting from the phone; no patient data; pairing token is never included in packages, exports or logs; the host parses and a reviewer must confirm fields before creating a draft. |

### Payload contract (schemaVersion 1)

`blocks[]` is the array the host parser reads (per coder-purchasing: “only `blocks`
is parsed”; one block per ML Kit line/cell is ideal). `textBlocks`, `rows`, `quality`
and `imageSha256` are additive; the host ignores unknown keys. Bboxes are **pixels
with top-left origin** in the stored page image (`width`/`height`).

```json
{
  "schemaVersion": 1,
  "scanId": "066b6f16-0719-45d1-8aee-481653028511",
  "capturedAt": "2026-12-22T17:24:26.777Z",
  "sourceChannel": "android",
  "mime": "image/jpeg",
  "imageBase64": "<base64 JPEG>",
  "imageSha256": "06816aad…5f154f",
  "imageBytes": 80924,
  "width": 1140,
  "height": 1350,
  "rotation": 0,
  "device": { "deviceId": "dev_677b…", "name": "Pharmacy Scanner (sdk_gphone64_arm64)" },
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

The pairing token is intentionally **not** in the schema. `android/tools/validate-scan-package.mjs`
enforces the contract (image hash, JPEG signature, pixel bbox inside page, row cells
matching blocks, no token fields) and is used by the mock host and unit tests.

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

33 lines / 64 elements / 10 rows. Known OCR character noise on this synthetic bill:
GSTIN `…F1Z5` read as `…F125` (Z→2) and the row-number `#` column read as `1/2/3`.
The host parser and a human reviewer must treat these as candidates, not facts.
Row 10 merges two footer labels because ML Kit returned them as one line — the host
parses `blocks[]`, not `rows[]`.

## Build

Toolchain verified on this Mac (2026-12-22): OpenJDK 17.0.21.1, Gradle 8.11.1
(wrapper, cached), AGP 8.7.3, Android SDK platform 35, build-tools 36.0.0,
ML Kit 16.0.1, `androidx.core:core:1.13.1` (only for `FileProvider`).

```bash
export JAVA_HOME=/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home
export ANDROID_HOME="$HOME/Library/Android/sdk"
cd android
printf 'sdk.dir=%s/Library/Android/sdk\n' "$HOME" > local.properties   # git-ignored
./gradlew assembleDebug --console=plain
# -> app/build/outputs/apk/debug/app-debug.apk
```

Notes:
- The APK is ~46.9 MB because the bundled OCR model + native pipeline are inside
  (`assets/mlkit-google-ocr-models/…`, `lib/*/libmlkit_google_ocr_pipeline.so`).
- `app/build.gradle.kts` adds `implementation(platform("org.jetbrains.kotlin:kotlin-bom:1.8.22"))`
  to align kotlin-stdlib 1.8.22 (from androidx.core) with kotlin-stdlib-jdk7/jdk8
  1.6.21 (from ML Kit); without it `checkDebugDuplicateClasses` fails.
- Debug build only; no release signing/R8. `local.properties`, `.gradle/`,
  `app/build/`, `*.apk` are git-ignored.

## Emulator smoke test (what the evidence shows)

The emulator is the pre-existing headless AVD `Medium_Phone_API_37.0` (Android 17 /
API 37, arm64-v8a, 1080×2400). Boot takes ~1–3 min; software GPU is slow and can
show a “System UI isn’t responding” dialog — the driver taps **Wait** and
continues; the app itself was unaffected. Do not benchmark on this emulator.

```bash
export PATH="$HOME/Library/Android/sdk/platform-tools:$PATH"

# 1. Boot headless emulator (cold boot ~75-210 s)
android/scripts/start-emulator.sh

# 2. Start the local mock host (test double aligned with task-5; port 18787
#    because 8787 was taken on this Mac). Flags create all failure scenarios:
node android/tools/mock-host.mjs --port 18787 --code PAIR2026 \
  --expired-code EXPIRED1 --used-code USED0001 --reject-uploads 1 \
  --revoke-after-upload --out-dir /tmp/pharmacy-mock

# 3. Install the APK (driver's default is app/build/outputs/apk/debug/app-debug.apk)
android/scripts/install-run.sh

# 4. Drive the real UI: airplane-mode OCR -> export -> pairing errors ->
#    upload 503 kept pending -> retry ack -> revoked token -> re-pair -> ack ->
#    cancel OCR -> blur/glare guidance. Resets app data first (pm clear).
python3 android/scripts/emulator-smoke.py --skip-install \
  --host http://10.0.2.2:18787 --mock-state-url http://127.0.0.1:18787 \
  --evidence-dir android/evidence
```

The emulator reaches the host Mac at `10.0.2.2` (10/8 ⇒ allowed by the LAN-only
host check). The script is committed so the run is repeatable; it uses the real
app UI via `adb` + `uiautomator` (no app test hooks except the debug-only asset
extra described below).

### Measured results (run of 2026-12-22 22:54–22:59 IST; see `evidence/`)

| Step | Result |
|---|---|
| Offline proof | `airplane_mode_on=1`; `ping -c 1 -W 2 8.8.8.8` → `connect: Network is unreachable` (`offline-proof.txt`). WAN stayed unreachable while sample loaded + OCR ran. |
| Sample load + quality | `Quality looks usable for OCR.` blur 6323, contrast 176, dark p2 79, highlight 95%, 0 warnings (`01-sample-quality.png`). |
| On-device OCR (offline) | 2,954 ms; 32 ML Kit blocks / 33 lines / 64 elements / 10 row candidates; JPEG 80,924 B; JSON 127,671 B; scanId `066b6f16-…-028511` (`02-ocr-result.png`, `03-ocr-rows.png`, `logcat-main.txt`). |
| Pending queue | `Pending scans (1)` with attempts 0 before upload; saved in app-private `files/pending` (`04-pending-queue.png`, `pending-before-upload.txt`). |
| Export files | `EXPORT_OK count=1`, files pulled: `scan-066b6f16-….json` (127,671 B), `.jpg` (80,924 B), `README-EXPORT.txt` (`05-export-saved.png`, `evidence/exports/`). Validator PASS: 33 blocks, 80,924 image bytes. |
| Pairing errors | expired → 410 `PAIRING_CODE_EXPIRED`; wrong → 400 `PAIRING_CODE_INVALID`; used → 409 `PAIRING_CODE_USED`; messages shown in the UI (`06-pairing-errors.png`, `pairing-*.txt`). |
| Valid pairing | 200; device `dev_677b…`; “Paired with http://10.0.2.2:18787 …” (`07-paired.png`, `pairing-valid.txt`). |
| Upload failure | mock returns 503 `MOCK_UNAVAILABLE`; status “Upload finished: 0 acknowledged, 1 failed and kept pending.”; pending meta attempts=1, lastError kept (`08-upload-failed-kept-pending.png`, `pending-meta-after-failure.json`). |
| Upload retry | 201 `received`; pending removed (empty); mock receipt + raw package stored (`09-upload-acknowledged.png`, `mock-state-after-retry.json`, `mock-received/`). |
| Revoked token | after first ack the mock auto-revoked the device; second scan upload → 401 `DEVICE_REVOKED`; pairing cleared (“Not paired…”), scan kept pending, attempts=1 (`10-revoked-token-kept-pending.png`, `pending-after-revoke.txt`). |
| Re-pair + retry | fresh single-use code from mock → pair 200 → upload 201; pending empty; 2 scans on mock (`11-repaired-upload-acknowledged.png`, `mock-state-final.json`). |
| Cancel OCR | targeted follow-up (right half of the OCR row, because `uiautomator dump` waits for UI idle and misses the transient Cancel button): `OCR_CANCELLED` logged; “OCR cancelled. No package was created; pending scans are unchanged.”; pending list identical before/after (`12-ocr-cancelled.png`, `ocr-cancelled.txt`). |
| Blur guidance | bundled `invoice_blur.png` (Gaussian radius 3.2) → warning “Image may be blurry…” + washed-out contrast; blur 27, contrast 91, dark p2 164. OCR then found only **2 lines** and the UI warned “very little text was found”. (`13-quality-blur.png`, `quality-invoice_blur.txt`, `blur-lowtext-warning`… see `blur-ocr-status.txt`). |
| Glare guidance | bundled `invoice_glare.png` (synthetic overexposed band + haze) → “Washed-out contrast — possible glare or overexposure.”; blur 2713, contrast 97, dark p2 158 (`14-quality-glare.png`, `quality-invoice_glare.txt`). |
| Host-side validation | `node android/tools/validate-scan-package.mjs android/evidence/exports/scan-*.json` → PASS; both mock-received packages PASS; mock logged 33 blocks / 10 rows / 80,924 B image for both (`evidence/mock-host.log`). |

`evidence/run-state.json` records scan IDs, exported files and quality metrics;
`evidence/emulator-run.log` is the driver’s step log; `evidence/logcat-main.txt`
contains `OCR_START/OCR_SUCCESS/OCR_ROW/QUALITY/PAIR_*/UPLOAD_*/EXPORT_*` lines.
The mock received the same `imageSha256` (`06816aad…5f154f`) that the app logged.

### Debug-only test hook

Debuggable builds accept `--es debugSample invoice_blur.png|invoice_glare.png` on
the launch intent; pressing **Load sample** then loads that bundled degraded asset
instead of `invoice.png`. This is only used to exercise the quality heuristics on
emulator (screenshots 13/14). Release builds ignore the extra (it is gated on
`ApplicationInfo.FLAG_DEBUGGABLE`). No sample is fabricated or uploaded as a real
invoice.

## Unverified / limitations (read before claiming PUR-10/PUR-11 complete)

**Verified only on the emulator with the synthetic invoice and the local mock
host; the real Windows host routes and merged host were not available on this
branch.** Specifically not verified here:

1. **Real phone hardware / camera.** `Take photo` (`ACTION_IMAGE_CAPTURE` +
   `FileProvider`) and runtime `CAMERA` permission are implemented and compile,
   but were **not exercised** (emulator virtual camera not tested). Photo-picker
   import (`Choose photo`) was not exercised with a real gallery photo either;
   only the bundled sample path was run. A real phone camera photo can be large,
   rotated via EXIF, or skewed — EXIF rotation and 1800 px downscaling are
   implemented but not tested on a real capture.
2. **Real invoice accuracy.** Only the synthetic 1140×1350 invoice was measured
   (`Paracetamol/Cetirizine/Amoxicillin`). No real supplier bills, thermal
   paper, stamps, handwriting, regional fonts or 30–50 sample benchmark. No
   accuracy/precision figures can be claimed. Known confusions: `Z→2` in the
   GSTIN, `#` header → `1`.
3. **Real Windows/POC host implementation.** Pairing/upload were tested against
   `android/tools/mock-host.mjs`, which implements the contract agreed with
   coder-purchasing (task-5) — not the merged `src/server/routes/ocr.ts` on
   `main`. Re-run the smoke against the real host once task-5 is merged.
4. **Manual crop / perspective / deskew.** Not implemented. Only 90° rotation,
   automatic ink-bbox trim and reset. Multi-page capture is not implemented
   (one page per scan; `pages[]` is an array for future use).
5. **Pairing QR scan.** Host pairing generates a QR payload, but the phone app
   only accepts a manually typed host URL + 8-character code. QR scanning is not
   implemented (manual entry is the “or” path in the task).
6. **No Android instrumentation/JUnit tests.** Correctness evidence is the
   emulator script + host contract unit tests. Row reconstruction logic is
   exercised by the real OCR run; there is no pure-Java unit test for it.
7. **Security envelope.** LAN HTTP is cleartext (`usesCleartextTraffic=true`)
   because the POC host has no TLS certificate; the token is in app-private
   `SharedPreferences` (not Android Keystore/encrypted). App backup and device
   transfer are disabled and tokens are never exported/logged. Only private
   LAN/loopback numeric hosts are accepted, but there is no certificate pinning
   or mitigation against a hostile LAN. Not production security.
8. **Other.** Only the bundled Latin recognizer (no Devanagari/other scripts);
   uploads cannot be cancelled mid-request (connect 8 s / read 120 s timeouts;
   failed scans stay pending for retry); OCR Cancel works on-device and was
   verified separately; no Play Store/signing/release APK; `Export last package…`
   (SAF picker) is implemented but not exercised on the emulator; emulator ANR
   dialogs and slow software GPU are not representative of phone performance.

## Files

```
android/
  app/src/main/AndroidManifest.xml           permissions, FileProvider, backup rules
  app/src/main/java/com/pharmacy/poc/scanner/
    MainActivity.java                        single-activity UI + capture/import/edit/OCR/queue/upload/export flows
    OcrEngine.java                           bundled ML Kit wrapper, positioned blocks/lines/elements + y-centre rows, cancel
    ScanPackage.java                         schemaVersion 1 JSON builder, SHA-256, bbox helpers
    ImageQuality.java                        blur/contrast/glare heuristics + warnings
    HostClient.java                          LAN-only URL validation, pair/upload HTTP, error mapping
    ScanStore.java                           private pending queue, exports, pairing prefs, ack log
  app/src/main/assets/{invoice,invoice_blur,invoice_glare}.png   synthetic test assets
  tools/mock-host.mjs                        local test double for /api/devices/pair + /api/ocr/scans
  tools/validate-scan-package.mjs            package validator (also used by unit tests)
  scripts/start-emulator.sh                  boot headless AVD
  scripts/install-run.sh                     adb install + launch
  scripts/emulator-smoke.py                  full UI-driven smoke scenario (adb + uiautomator)
  evidence/                                  screenshots, logs, exported package, mock receipts
```

Issue references: **PUR-10** (offline capture + bundled on-device OCR with
positioned text/source image, progress, recapture) and **PUR-11** (short-lived
pairing, local LAN transfer, offline queue, ack/retry, USB export fallback, one
draft per scanId on the host side).
