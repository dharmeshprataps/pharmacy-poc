# Supervised PKS migration and 4 GB Windows pilot

The first pilot is an independent chemist who already uses PKS and has a 4 GB Windows PC. Run the new application on a separate trial store with an owner-authorized copy of relevant shop data. PKS remains the operational authority during the trial. Schedule any real cutover separately with the owner after acceptance.

Related requirements: [SYS-09 #79](https://github.com/dharmeshprataps/pharmacy-poc/issues/79), [SYS-10 #80](https://github.com/dharmeshprataps/pharmacy-poc/issues/80), [ON-03 #3](https://github.com/dharmeshprataps/pharmacy-poc/issues/3), [ON-02 #2](https://github.com/dharmeshprataps/pharmacy-poc/issues/2), [SYS-03 #73](https://github.com/dharmeshprataps/pharmacy-poc/issues/73), [SYS-12 #82](https://github.com/dharmeshprataps/pharmacy-poc/issues/82), [PUR-10 #43](https://github.com/dharmeshprataps/pharmacy-poc/issues/43).

## Delivery and installation

- Produce the Windows x64 portable package through the Windows pilot package GitHub Actions workflow. The downloadable verified artifact contains the ZIP, its SHA-256 sidecar and source commit. Keep the exact artifact and record the installed hash. The package must include the actual web UI, bundled runtime, double-click installer and PILOT-START.txt.
- On the shop PC confirm Windows version, x64 bitness, RAM, free space, browser, HDD/SSD and printer/scanner models. The app is intended for 4 GB but performance on this device must be measured. Verify hash, extract locally, run the packaged installer and smoke check according to PILOT-START.txt and packaging/windows/README.md. Use a new local owner password and test invoice series. Keep the existing PKS installation and database separate.
- First run with synthetic data. Check sign-in, search, counter billing, receipt preview, manual receiving and persistence after restart. Record Windows version/architecture and memory before continuing.

## Export and migration

We have a generic CSV/XLSX migration wizard. PKS-specific menu paths, fields and export format have yet to be confirmed. Use the existing software's own backup and export commands; no vendor database access or credentials are needed.

| Report/data export | Required mapping/reconciliation |
| --- | --- |
| Item or medicine master | Unique item code, product/brand, strength, form, pack and unit conversion, HSN/GST and verified classification/source where available |
| Batch-wise stock report | Item code, batch/lot, expiry, available quantity, pack/loose unit, MRP, landed cost or sufficient source information, and stock valuation |
| Supplier master | Stable supplier reference and required supplier fields |
| Customer master (only if separately approved and necessary) | Use de-identified references for trial; omit names, contact details and patient data |
| Supplier and customer outstanding bills | Party references, bill number/date, amount, advance/dues sign, as-of date; de-identify customer rows |
| Summary/control report | Stock valuation, total supplier payable and customer receivable at the same snapshot date; record stock units if meaningful |

Keep real exports on the shop PC under owner control. Use a small representative subset first and de-identify any sample sent to developers. Never upload a PKS database backup or real patient data. Confirm source classifications with a pharmacist; unknown or unsupported drug classification stays blocked by existing controls. Do not silently assume MRP per pack, stock units, purchase cost, or date formats.

Use [Legacy ERP migration](../import-templates/erp-migration.md) to inspect fields, select custom mapping and stage a dry run. The currently documented importer limits are 5 MB/2,000 rows per file, 10 files/5,000 rows per batch. If a full shop export exceeds the current batch limit, raise a migration scalability gap before trying full-volume cutover. Preserve a pre-import encrypted backup. Compare same-scope stock valuation and both outstanding balances, resolve discrepancies, and approve only for the separate trial. Preserve the reconciliation report. Test historical transactions with fictional records; opening import is not full historical invoice migration.

## Shop acceptance

- Complete a representative sale with three items, similar brands/strengths, strip and loose quantities, correct physical lot, cash and other supported tender states. Preview/print a clearly marked trial receipt. Record time, clicks/keystrokes and price/stock reconciliation.
- Receive a multi-line supplier invoice from approved de-identified data. Use manual, CSV and phone scanning with human verification. Confirm batch/expiry, free quantity, pack, price/tax and stock/payable reconciliation.
- Check daily closing, short book, reorder, expiry and supplier dues. Verify a restore from a synthetic backup and offline operation.
- Record total Windows memory across app plus browser, startup time, search response and durable bill-save timings. Compare the existing 4 GB acceptance targets under SYS-10. Record printer/scanner behavior and current PKS baseline. Stop if system stability deteriorates.
- Keep one authoritative system for real business transactions. During this trial record simulated transactions separately; do not use POC output for payments, genuine invoices, dispensing or official reporting.
- Store only redacted screenshots/logs and synthetic fixtures in GitHub. No actual shop names, patients or customer records. Record the pilot's usability issues against their existing requirement IDs.

The Windows automated installation/runtime smoke test is a preparation gate. Clean target-PC installation, real 4 GB performance, physical peripherals, an owner-approved PKS export and reconciled shop migration remain manual pilot acceptance steps.
