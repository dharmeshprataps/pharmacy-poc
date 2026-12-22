Pharmacy Scanner - invoice file for USB / local import
======================================================
What to do:
  1. Copy the invoice-<date>-<shortid>.json file to a USB stick. Files saved with
     'Save invoice for USB' in the app use the same invoice-<date>-<shortid>.json naming.
  2. Hand the file to office staff to import on the store computer. The desktop 'Import file'
     control is a separate host follow-up in this POC build - keep the file until it is available.
  3. Importing the same invoice twice must not add a second invoice or draft.
  4. Office staff still verify the rows before anything is posted to stock.

The invoice file is the complete package: schemaVersion 1, scanId, capturedAt,
imageBase64 (JPEG), mime, pages[] with positioned text blocks, textBlocks
(lines/elements), row candidates and quality diagnostics. invoice-<date>-<shortid>.jpg is
the same photo as a standalone file (not needed for import).

The pairing token is NOT in these files.
