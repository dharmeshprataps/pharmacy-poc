Pharmacy Scanner - exported scan packages
==============================================
Each scan-<scanId>.json is the complete package: schemaVersion 1, scanId,
capturedAt, imageBase64 (JPEG), mime, pages[] with positioned text blocks,
textBlocks (lines/elements), row candidates and quality diagnostics.
scan-<scanId>.jpg is the same image as a standalone file.

Import on the store PC (file/USB fallback):
  Use the PC's OCR / invoice-import screen to import the JSON package
  (host endpoint POST /api/ocr/import, same validator and scanId dedupe as
  the LAN upload). Importing the same scanId twice must not create a second
  draft. Review parsed rows before creating a purchase draft; the phone
  never posts stock or creates purchases.

The pairing token is NOT in these files.
