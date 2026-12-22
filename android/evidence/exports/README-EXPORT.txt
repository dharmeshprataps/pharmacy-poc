Pharmacy Scanner - invoice file for USB / local import
======================================================
What to do:
  1. Copy the invoice-*.json file to a USB stick (or to the store computer).
  2. On the store computer open Pharmacy POC, then Scanner -> Import file.
  3. Pick the invoice file. Importing it twice does not add a second invoice.
  4. Office staff still verify the rows before anything is posted to stock.

The invoice file is the complete package: schemaVersion 1, scanId, capturedAt,
imageBase64 (JPEG), mime, pages[] with positioned text blocks, textBlocks
(lines/elements), row candidates and quality diagnostics. scan-<scanId>.jpg is
the same photo as a standalone file (not needed for import).

The pairing token is NOT in these files.
