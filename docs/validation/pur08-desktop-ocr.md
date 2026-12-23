# PUR-08 — desktop OCR and PDF text-extraction fallback (host-side, offline)

**Issue:** #41 [PUR-08] — desktop OCR and PDF text extraction fallback (P1, E — pilot extension).
**Branch:** `feat/pur08-desktop-ocr` (from main `9a838b4`).
**Fixtures:** synthetic only — `tests/fixtures/desktop-ocr/` (see its README). No real
invoice image, scanner, patient or supplier data is used.
**Not claimed:** real printed-invoice/scanner OCR accuracy, Windows reference-PC
benchmarks and the 30 s/page target remain **pending** (see Gaps).

## What this adds

A local-only fallback for the Windows host when a distributor bill is available as
a file instead of an Android scan package:

1. **Text PDFs** — `pdf-text-v1` reads the PDF text layer directly (positioned
   `Tj`/`TJ`/`Tm`/`Td`/`T*` text ops, FlateDecode streams) and feeds the
   positioned blocks through the **same supplier-table parser/review workspace**
   used for Android/Wi-Fi scans. Text-layer blocks carry confidence 1.0 (they are
   the PDF's own text, not an OCR guess).
2. **Scanned PDFs** — when the PDF has no usable text layer (or the text layer is
   not a recognised supplier table and an embedded page image exists), the
   embedded DeviceGray/DeviceRGB/1-bit FlateDecode or DCTDecode image is decoded
   and run through the bundled **CPU-only local OCR** (`pdf-image-ocr-v1`).
3. **PNG / JPEG images** — decoded locally (pngjs / jpeg-js) and read by the same
   CPU-only bitmap OCR (`bitmap-ocr-v1`).

Extraction **never** creates a purchase, lot, stock movement or ledger entry. It
produces a normal `ocr_scans` record (`sourceChannel: 'usb'`, encrypted original
document, positioned evidence, parser issues, low-confidence flags), so the
existing scanner detail + `OcrReviewWorkspace` + reviewed-row confirmation +
`create-draft` → owner `POST /api/purchases/:id/post` flow is reused unchanged.

## API (added to `src/server/routes/ocr.ts`; CSRF-protected, authenticated)

| Method | Path | Permission | Notes |
| --- | --- | --- | --- |
| GET | `/api/ocr/desktop/capabilities` | any authenticated | engines, supported MIME, 8 MB limit, evidence version, `localOnly: true`, honest hardware note |
| POST | `/api/ocr/desktop/jobs` | `purchase.import` or `ocr.review` | body `{filename, mime?, contentBase64, mode?: 'auto'\|'text'\|'ocr'}`; stores the encrypted original (`attachments.kind='desktop_invoice_source'`), inserts a queued job, schedules the bounded runner, returns `{job}` immediately (`200`). Nothing is drafted/posted. |
| GET | `/api/ocr/desktop/jobs?status&limit&offset` | `ocr.review` or `purchase.read` | recent jobs + progress/stage/diagnostics/result evidence; stale abandoned jobs are recovered here |
| GET | `/api/ocr/desktop/jobs/:id` | `ocr.review` or `purchase.read` | job detail incl. diagnostics + versioned evidence summary |
| POST | `/api/ocr/desktop/jobs/:id/cancel` | `purchase.import` or `ocr.review` | queued → cancelled immediately; running → flagged and stopped at the next cooperative checkpoint; completed/failed → `409 JOB_NOT_CANCELLABLE` |
| POST | `/api/ocr/desktop/jobs/:id/retry` | `purchase.import` or `ocr.review` | body `{mode?: 'auto'\|'text'\|'ocr'}`; creates a **new** job (`retryOf`), reusing the stored original; e.g. retry a `PDF_TEXT_LAYER_EMPTY` text-only attempt with `ocr` fallback |
| POST | `/api/ocr/scans/:id/create-draft` | `purchase.manage` | unchanged shared path (reviewed rows + confirmations; never posts stock) |
| GET | `/api/ocr/scans/:id/image` | `ocr.review` or `purchase.read` | unchanged audited source read; for desktop text PDFs it serves the original PDF bytes (`application/pdf`) |

Additional validation: filename required (≤255), source ≤ **8 MB**, PDF/PNG/JPEG
only (`UNSUPPORTED_DESKTOP_FILE`), valid base64 (`INVALID_FILE_DATA`), `mode`
enum, `mode='text'` only for PDFs (`INVALID_EXTRACTION_MODE`). Public/device
scan endpoints are unchanged: `application/pdf` is **not** accepted on
`POST /api/ocr/scans`/`/api/ocr/import` (only the trusted local extractor passes
an internal `allowPdfSource` option to intake). **`desktopExtraction`
provenance is trusted-only too:** the same intake call must pass the internal
`trustedDesktop` flag (set only by the desktop job runner), otherwise any
passthrough `desktopExtraction` field in a device-Bearer, session
`/api/ocr/scans` or USB `/api/ocr/import` package is stripped before it reaches
`payload_json`/`payloadMeta` — a scan package cannot self-declare desktop
provenance (tested in `desktop-ocr.test.ts`).

## Job model and bounded worker

`desktop_extract_jobs` is **migration v14** in the final merged chain — authored
as a branch-local v9 placeholder, renumbered to v10 after INV-08/#122 merged its
v9 and to v14 after #121 v10, #125 v11, #126 v12 and #124 v13 merged (v5–v13 are
untouched; only this additive table + its two indexes are added). It stores:
filename/mime/size/sha256, encrypted source attachment id, mode, `status`
(`queued|running|completed|failed|cancelled`), `stage`,
`progress_pct`, `pages_total/pages_done`, `engine`, `evidence_version`, `scan_id`,
`scan_record_id`, `review_required`, `result_json`, `error_code/message`,
`diagnostics_json`, `retry_of`, `cancel_requested`, requester and timestamps.

* **Bounded in-process worker** (`DesktopExtractionRunner`): at most **one**
  extraction runs at a time; jobs queue FIFO. It yields to the event loop
  (`setTimeout(0)` + `setImmediate`) between reading/extraction/finalising steps
  and between embedded pages, so other HTTP requests (e.g. a cash sale) keep
  being served. `PHARMACY_DESKTOP_OCR_PACE_MS` (0–2000 ms, default 0) adds
  pacing for concurrency tests/benchmarks. It is **not** an OS worker
  thread/child process: the synthetic fixture engines are ~1–50 ms/page; a
  future real OCR engine plugged into `extractDesktopSource` should run in a
  worker_thread/child process if its pages are CPU-heavy.
* **Progress**: `stage` (`reading` → `extracting` → `finalizing` →
  `completed`/`failed`/`cancelled`), `progressPct` (0–100; 100 only at
  completion), `pagesDone/pagesTotal`. Poll `GET /api/ocr/desktop/jobs/:id`.
* **Cancellation**: cooperative flag `cancel_requested`; checked after every
  yield and again after extraction before the scan intake. A cancelled job
  creates **no scan row, draft, lot, movement, ledger or payment** and cannot
  auto-post. Cancel of a completed/failed job → `409 JOB_NOT_CANCELLABLE`.
* **Retry/fallback**: `retry` is a new job linked via `retry_of` (original stays
  failed/cancelled/completed). `mode='text'` on a scanned PDF fails
  `PDF_TEXT_LAYER_EMPTY` with `diagnostics.retryable=true` and a hint to retry
  with `ocr`; `mode='ocr'` or `auto` then runs the bitmap OCR fallback. Retrying
  a successful extraction returns the same scan (intake dedupe by scanId+content,
  `result.duplicateScan=true`).
* **Restart recovery (writer-triggered):** a `queued`/`running` job not owned
  by the live runner and older than `PHARMACY_DESKTOP_OCR_STALE_MS` (default
  120 s) is marked `failed` with `errorCode='WORKER_RESTARTED'`,
  `diagnostics={recovered:true, retryable:true, hint}`. This sweep runs only on
  **writer actions** (`POST /ocr/desktop/jobs`, `POST …/retry`) — read-only
  `GET` list/detail by `purchase.read`/`ocr.review` never writes or audits. The
  audit actor is the job's **original requester** (`requested_by`), with
  `metadata={recoveredBy: <acting writer>, trigger:'writer_action'}`. Retrying
  a stale job works directly (the sweep runs before the status check). The
  original document is kept and the job can be retried; interrupted jobs never
  create draft/stock. *Limitation:* recovery is single-process (an in-memory
  runner registry owns active ids; multi-process SQLite coordination is out of
  scope). A `cancel` is a plain cancel and does not sweep: an abandoned
  running/queued row with no live runner is marked `cancelled` (retryable,
  nothing stored/drafted/posted) — the whole `writeRoute` is one transaction, so
  a sweep followed by a `JOB_NOT_CANCELLABLE` conflict would roll back.
* **Ownership intent (POC):** any user in the same store with
  `purchase.import` or `ocr.review` may cancel/retry **any** desktop job in
  that store (shared workstation); the job retains `requested_by` and retry
  chains via `retry_of`, and the new retry job records the retrying user.
  There is no per-job ownership restriction; adding one would be a policy
  follow-up.
* **Source retention/privacy**: original bytes are stored AES-256-GCM-encrypted
  in `attachments` (`kind='desktop_invoice_source'`, `ref_type='desktop_extract_job'`).
  Scan JSON never contains base64; the resulting scan's own attachment is the
  encrypted original (PDF/PNG/JPEG) served only through the audited
  `/api/ocr/scans/:id/image` read. The scanner UI now labels the PDF source
  document and links it instead of trying to render it as an `<img>`.
* **Audit**: `ocr.desktop.created`, `ocr.desktop.retry_requested`,
  `ocr.desktop.completed`, `ocr.desktop.failed`, `ocr.desktop.cancel_requested`,
  `ocr.desktop.cancelled` on `desktop_extract_job` (actor = requester/canceller;
  `after_json` has filename/mode/engine/rows/issues/scanId/retryOf, never file
  bytes). Scan intake/read audit events are the existing `ocr.scan.received` and
  `ocr.scan.image.read`.

## Extraction engines and their limits (honest)

### `pdf-text-v1` (minimal PDF parser)

Supports: classic indirect objects, `/Type /Page` + `/Contents`, `/MediaBox`,
FlateDecode streams (direct `/Length` or `endstream` fallback), text operators
`Tf`, `Tm`, `Td`, `TD`, `T*`, `Tj`, `TJ`, `'`, `"`, literal-string escapes and
hex strings (UTF-16BE BOM / latin1), embedded image XObjects (DeviceGray /
DeviceRGB / 1-bit FlateDecode; DCTDecode JPEG). Coordinates are converted to a
top-left page origin: `y = pageHeight − baseline − 0.8·fontSize`; x/width use
the text-matrix position and an estimated `0.56·fontSize` glyph width (fixtures
are laid out with the same estimate so column centres match). Text is decoded as
PDFDocEncoding/latin1.

Not supported (fails safely with an actionable code/hint): encrypted PDFs
(`PDF_ENCRYPTED`), xref-stream/object-stream PDFs with no readable page objects
(`PDF_NO_TEXT_OR_IMAGE` / `PDF_TEXT_LAYER_EMPTY`), CID/subset-font encodings
(text may be unreadable/empty → review/fallback), JPXDecode or other image
filters (`PDF_NO_OCR_IMAGE` / `PDF_IMAGE_UNSUPPORTED` diagnostics), vector-only
page rendering (no PDF rasteriser), rotated text/scaled matrices beyond
translation. A text layer that is present but not a recognised supplier table
is kept as a `received` scan with `LAYOUT_UNRECOGNIZED` (review exception).

### Resource bounds (hostile/corrupt inputs)

The single Node process must not allocate an unbounded raster/stream for a
hostile 8 MB upload (synchronous decode would also block checkout):

* PNG **IHDR** and JPEG **SOF** dimensions are read from the header **before**
  `PNG.sync.read` / `jpeg.decode` allocate RGBA+gray buffers. More than
  **20,000,000 pixels** or **20,000 px per side** → non-retryable
  `IMAGE_TOO_LARGE` with dimensions and a downscale/crop/manual hint
  (`assertImageWithinBounds` also re-checks decoded dimensions). Constants:
  `MAX_IMAGE_PIXELS`, `MAX_IMAGE_DIMENSION` in `bitmap.ts`.
* PDF compressed streams: the raw slice limit is **8 MB** (`MAX_STREAM_BYTES`,
  aligned with the 8 MB source cap); `inflateSync(..., { maxOutputLength:
  MAX_INFLATED_STREAM_BYTES })` caps decompressed output at **24 MB**
  (`MAX_INFLATED_STREAM_BYTES` in `pdf.ts`) → non-retryable
  `PDF_STREAM_TOO_LARGE` with a split/re-export/manual hint instead of
  allocating an expansion bomb.
* Embedded PDF image XObjects keep the same 20M-pixel/20000-px check and report
  an actionable diagnostic / `IMAGE_TOO_LARGE`.

### `bitmap-ocr-v1` (CPU-only synthetic-layout recogniser)

Decodes PNG (pngjs) / JPEG (jpeg-js) to 8-bit grayscale, thresholds at 190,
finds text-row bands by row projection, column-projects glyph runs, groups runs
into blocks by gap (words separated by a space; table columns become separate
blocks), then matches each glyph's 5×7 cell pattern against the bundled 5×7
glyph set (`A–Z 0–9 . / - : % &`). Confidence = template-match quality ×
ink-intensity factor. Blocks below `BITMAP_LOW_CONFIDENCE = 0.8` generate
`LOW_CONFIDENCE` review issues; ink lighter than the threshold is **not
recognised at all**, so the parser records a missing field (`ROW_FIELD_MISSING`
→ `EXPIRY_REQUIRED`/`INVALID_PTR` etc.) rather than inventing a value.
This is **not** a general printed-invoice OCR model: arbitrary fonts, real
photos, rotation, skew, glare, multi-column layouts, table borders and
handwriting are unsupported/pending. A real engine (Tesseract/Windows OCR/ML
Kit) can replace `ocrBitmap` behind the same `extractDesktopSource` seam; the
OCR evidence version is stored on the job and scan (`evidenceVersion: 1`).

### Review exceptions (never fabricated, never auto-posted)

* `LOW_CONFIDENCE` — field evidence confidence < 0.8 (shown per field in the
  review workspace evidence table and as non-blocking warnings; the reviewer
  must still explicitly verify each row and tick the final confirmation).
* `ROW_FIELD_MISSING` / `ROW_VALUE_UNPARSEABLE` / missing invoice/date/supplier
  from the shared parser — blocking where the review workspace requires the
  value.
* `LAYOUT_UNRECOGNIZED` — a page with text but no supplier table header: scan is
  `received` with 0 rows, `create-draft` returns 422 `SCAN_NOT_PARSED`.
* `OCR_NO_TEXT` — nothing recognisable (blank/faded page): job completes with
  `reviewRequired: true`, `scanId: null`, no scan row, with Retry/manual entry.
* Every extraction stage only *creates a scan*; `draft_purchase_id` stays null
  until a reviewer explicitly creates a draft; stock only changes on the
  separate owner-only `purchase.post`.

## UI integration

`ScannerPage` (scans tab) now has a **“No phone? Extract from a PDF or image”**
panel (shown to `purchase.import`/`ocr.review` roles):

* file picker (PDF/PNG/JPEG, 8 MB client check), **Enter bill manually** link
  (`/receiving`), local-only/synthetic-accuracy note;
* recent desktop extractions list with filename/type, engine, row count, review
  exception count, status pill, progress bar (`role=progressbar`) while
  queued/running, **Cancel**, **Retry**, **Retry with OCR** (for
  `PDF_TEXT_LAYER_EMPTY`), **Review scan**, and per-job diagnostics + issue list;
* on completion the resulting scan auto-opens in the shared
  `OcrReviewWorkspace`; a `reviewRequired`/failed/no-text job shows an explicit
  warning notice and never opens a draft.

`OcrReviewWorkspace`: for PDF sources the source panel shows the PDF document
card + **Open source PDF** (instead of an `<img>`), labels the extraction engine
+ evidence version, and lists scan extraction issues as non-blocking warnings
(with row/field) beside the source. Image sources keep the existing source
photo viewer. `ScanSummary.payloadMeta.desktopExtraction` carries engine/job/
evidence version; list/detail still never return base64.

## Tests and evidence

Commands run on this branch (macOS host, Node 26.8.1, synthetic fixtures):

```text
$ npx tsc --noEmit
(exit 0)

$ npx vitest run tests/unit/desktop-ocr.test.ts
 Tests  11 passed (11)

$ npx vitest run tests/integration/desktop-ocr.test.ts
 Tests  11 passed (11)

$ npx playwright test tests/e2e/ui-desktop-ocr.spec.ts
 3 passed (3)

$ npx vitest run
 Test Files  48 passed (48)
      Tests  438 passed (438)

$ npx playwright test
 81 passed (81)
```

(Full vitest includes merged main tests: 48 files / 438 tests. On the heavily
loaded shared host a few unrelated suites can show transient supertest socket
`Parse Error` / timeout flakes; every failing test passed isolated, and a clean
full run at this head passed 438/438. Desktop/migration tests passed repeatedly.)

**E2E isolation:** `ui-desktop-ocr.spec.ts` runs alphabetically before
`ui-supply.spec.ts` and creates 2 desktop scans in the shared `.e2e-data` DB. The
inherited `ui-supply` test assumed a globally empty scan list
(`No scan packages have arrived yet.`); that assertion is now conditional on the
list actually being empty (otherwise it only asserts the list is visible), while
all its later checks already filter by its own unique scan IDs. Full Playwright
on fresh `.e2e-data` is green (see PR body / final run); desktop alone 3/3,
ui-supply alone 12/12.

Integration coverage (`tests/integration/desktop-ocr.test.ts`, 11 tests):

1. **Text PDF, no WAN:** job queued→completed; `pdf-text-v1`/textLayer true;
   parsed rows + positions/confidence 1; encrypted original PDF + audited
   `/image` read; review-preview matches supplier mappings & reconciles 86800;
   explicit create-draft (no stock) → owner post (2 lots, +120/+50 stock, +1
   ledger row); no purchase/lot/movement/ledger before the explicit steps.
2. **Scanned PDF:** auto falls back to `pdf-image-ocr-v1`; embedded image OCR
   (224 glyphs, 0 unknown); rows/positions in image pixels; explicit `ocr` mode
   dedupes to the same scan; no stock.
3. **PNG + JPEG:** clean OCR rows; source image endpoint; re-upload dedupes
   (same scan, no extra scan/attachment); no stock.
4. **Review exceptions:** low-ink → ≥12 `LOW_CONFIDENCE` issues, high confidence
   absent, no draft; faded → `ROW_FIELD_MISSING` for expiry/PTR with **null**
   values (no fabricated fields), review-preview mismatch, no draft;
   unrecognized → `received` scan + `LAYOUT_UNRECOGNIZED`, create-draft 422;
   blank → `OCR_NO_TEXT`, no scan row; no purchase/lot/movement.
5. **Retry/fallback:** `mode:'text'` on scanned PDF → failed
   `PDF_TEXT_LAYER_EMPTY` with retry hint; retry `mode:'ocr'` succeeds; retry of
   a completed job dedupes to same scan; unknown job 404.
6. **Cancellation:** running job cancelled at a checkpoint → `cancelled`, no
   scan/draft/stock/ledger/audit-post; cancelled job cannot have auto-posted;
   cancel after completion → 409 `JOB_NOT_CANCELLABLE`.
7. **Restart recovery (writer-triggered, requester-attributed):** read-only
   accountant list/detail does **not** mutate a stale `running` row or write an
   audit; a stock-clerk retry triggers recovery first → stale row `failed`
   `WORKER_RESTARTED` (retryable, recovered diagnostics), audit actor = original
   requester (owner) with `metadata.recoveredBy` = stock clerk; retry completes
   and dedupes to the same scan; no scan/stock from interrupted job. Cancelling a
   stale running row is a plain `cancelled` (no scan/draft/stock) and remains
   retryable.
8. **Parallel checkout:** cash sale (1 pack DEMO-PARA-500, ₹30 cash) posted
   while a paced OCR job was running → sale 200 in **5 ms**; job completed;
   no purchase/stock movement from extraction; process RSS ≈256 MB, heapUsed
   ≈53 MB during the run (test log).
9. **RBAC/CSRF/validation:** anonymous 401; missing CSRF 403; accountant 403 on
   upload/cancel but can read jobs/capabilities; cashier (ocr.review) can
   upload/review but 403 on create-draft; stock clerk can upload/create draft
   but 403 on purchase post; invalid mime/base64/mode/filename cases leave no
   job rows; corrupt PDF/PNG jobs fail with `PDF_PARSE_FAILED` /
   `IMAGE_DECODE_FAILED` and actionable diagnostics; audit actor/payload and
   encrypted source attachment verified; no stock/ledger from any failed path.
10. **No WAN:** with `globalThis.fetch` replaced by a throwing stub, extraction
    completes (fetchCalls 0).
11. **Provenance spoof:** a device-Bearer, session `/api/ocr/scans` or USB
    `/api/ocr/import` package that self-declares
    `desktopExtraction:{engine:'pdf-text-v1',jobId:'spoofed-job-1'}` is accepted
    as a normal scan but the field is **stripped** (`payloadMeta.desktopExtraction
    === null`, `payload_json` clean); the trusted desktop path still records
    provenance.

UI E2E (`tests/e2e/ui-desktop-ocr.spec.ts`, 3 Playwright tests, synthetic
fixtures on the seeded demo server): (1) text-PDF upload → auto-opened review
workspace, PDF source card + `Open source PDF`, desktop provenance, mapped rows
`DEMO PARA 500`/`DEMO VITAMIN C`, evidence 100%, one new scan and **zero** new
purchases, audited PDF source read returns `application/pdf`; (2) low-ink PNG →
`Warnings — review but not blocking` with `LOW_CONFIDENCE`/35% confidence, no
auto-draft; (3) corrupt PDF → `PDF_PARSE_FAILED` diagnostics + Retry creates a
new linked job that fails the same way (no scan/draft change) + `Enter bill
manually` → `/receiving`.

Unit coverage (`tests/unit/desktop-ocr.test.ts`, 11 tests): glyph/space/colon
recognition + pixel bboxes; ink-intensity confidence, faded ink omission, blank
page; PNG+JPEG decode; corrupt/unsupported/empty image errors; PNG round-trip;
PDF text extraction/coordinates/confidence; scanned-PDF image extraction; `TJ`/
`Td`/`T*`/escapes + DCTDecode embedded JPEG; non-PDF/encrypted/object-stream PDF
behaviour; header-dimension `IMAGE_TOO_LARGE` rejection for a hostile 50000×50000
PNG/JPEG header (before decode) + 20M-pixel boundary; FlateDecode expansion bomb
(25 KB → 25 MB) → `PDF_STREAM_TOO_LARGE` with `maxInflatedBytes` diagnostics;
`MAX_STREAM_BYTES=8MB`/`MAX_INFLATED_STREAM_BYTES=24MB` aligned.

Migration tests updated for the final chain (`tests/unit/migrations.test.ts`,
`tests/integration/migrations.test.ts`):
* unique names + strictly contiguous versions `1..14`; `desktop_extraction_jobs`
  is present exactly once at v14 (after v5–v13 keep their merged names);
* v5→latest and v11→latest upgrades apply through v14, keep earlier rows/timestamps
  and every v1–v13 object, and add `desktop_extract_jobs` + its two indexes;
* new integration **v13→v14** in-place upgrade test: applies only v14, preserves
  v1–v13 migration rows/timestamps, v13 tables/triggers and existing store/outbox
  rows, adds only the desktop table/indexes, integrity check ok, re-run no-op;
* `tests/integration/backup.test.ts` backup-schema expectation updated to **14**
  (`MIGRATIONS.length`, `summary.archive.schemaVersion`); inherited updates /
  update-package / backup-archive tests remain schema-agnostic (constants).

## Benchmark (local host, synthetic fixtures only)

`node --expose-gc --import tsx scripts/benchmark-desktop-ocr.ts --iterations 7`
(Apple M4, 10 logical CPUs, 16 GB RAM, macOS 25.3.0 arm64, Node v26.8.1):

| Fixture | Engine | Pages | Blocks | Rows | Median ms | Max ms | Max event-loop lag ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| text PDF | pdf-text-v1 | 1 | 33 | 2 | 4.19 | 7.18 | 0.89 |
| scanned PDF → local OCR | pdf-image-ocr-v1 | 1 | 33 | 2 | 8.82 | 20.18 | 10.30 |
| PNG → local OCR | bitmap-ocr-v1 | 1 | 33 | 2 | 21.69 | 25.60 | 19.85 |
| JPEG → local OCR | bitmap-ocr-v1 | 1 | 33 | 2 | 48.04 | 54.56 | 46.69 |
| low-ink PNG | bitmap-ocr-v1 | 1 | 33 | 2 | 20.39 | 24.91 | 16.24 |

Process RSS 115 MB → 246 MB high-water; heapUsed 30.6 → 21.1 MB settled after
GC. Max event-loop lag is the longest synchronous decode/OCR slice (JPEG ~47 ms);
the paced concurrency integration test above records a 5 ms cash-sale latency
while extraction was running. **No Windows reference-PC measurement was made**
and the 30 s/page target cannot be marked passed from this host; synthetic
5×7 fixtures are not a real-invoice accuracy benchmark.

## Screenshots

Captured at the code commit (synthetic demo seed + synthetic fixtures, local
SQLite, no remote assets) via `scripts/capture-ui-pur08-desktop-ocr.mjs`; the
conductor-approved manifest lives at `docs/agent-ops/screens/pr-127/manifest.json`
in the PR's screenshot commit (9 screens; recaptured at the final v14 code head).
Screens cover: desktop extraction entry panel, running job with progress + cancel,
text-PDF review workspace with PDF source panel and evidence positions,
scanned-PDF review, low-confidence warning exceptions, failed job + retry,
1024×768 entry, and the 1024×768 PDF review workspace (PDF source card opened
via “Show source document”).

## Gaps / honest limitations

* **Real OCR accuracy pending:** the bundled bitmap recogniser only knows the
  bundled 5×7 font and clean synthetic layouts. Real distributor invoice photos
  (arbitrary fonts, skew, glare, borders, multiple columns) are not recognised
  reliably and need a real local OCR engine + held-out 30–50 invoice benchmark;
  this PR does not claim that accuracy.
* **Windows reference PC:** benchmark above is macOS/Apple M4 only; the
  SYS-10/PUR-08 30 s-per-page and memory/checkout budgets on the 4 GB Windows
  target remain pending (no Windows hardware available).
* **PDF coverage:** minimal parser (classic xref, simple text/image objects);
  encrypted, object-stream/xref-stream PDFs, CID/subset fonts, JPX images,
  rotated/multi-column pages and vector-only pages are not supported and fail
  with diagnostics / review exceptions. They are not silently guessed.
* **Worker model:** bounded in-process scheduler with cooperative yields (one
  job at a time), not a separate OS thread/process; fine for the synthetic
  engines, but a real CPU OCR engine should move to a worker. No job priority
  beyond FIFO; no automatic resume (stale jobs become retryable failures).
* **No supplier debit notes / no auto-posting:** extraction/review never posts;
  rejected/short quantities remain a separate supplier-claims flow.
* **Stale retention:** desktop job/source attachment retention is not
  automatically purged (same gap as scan attachments); no rate limiter on job
  creation (authenticated roles only, 8 MB cap).
* **Migration:** final merged slot is **v14** (`desktop_extraction_jobs`, v5–v13
  untouched; verified by v13→v14 upgrade + uniqueness/contiguity tests). Backups
  made at this head are stamped schema v14; older-schema restore rules apply as
  before.
* **Android path unchanged:** device pairing/scan intake/OCR review behaviour
  remains the foundation/PR113 contract; `/api/ocr/scans` still images-only.
