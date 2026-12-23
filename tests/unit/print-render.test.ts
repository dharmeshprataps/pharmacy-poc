import { describe, expect, it } from 'vitest'
import { renderPrintDocumentHtml, samplePrintDocument } from '../../src/server/services/print-render'
import { PRINT_COLUMNS, defaultOptions } from '../../src/shared/print'
import type { PrintDocumentType, PrintTemplateSnapshot } from '../../src/shared/print'

const HOSTILE = `<script>alert("xss")</script><img src=x onerror="alert(1)"> & " '`
const ESCAPED_SCRIPT = '&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'
const ESCAPED_IMG = '&lt;img src=x onerror=&quot;alert(1)&quot;&gt;'

function snapshotFor(documentType: PrintDocumentType): PrintTemplateSnapshot {
  const paper = documentType === 'receipt' ? 'thermal_80' : 'stockist_10x12'
  return {
    id: null,
    name: HOSTILE,
    documentType,
    paper,
    printerName: HOSTILE,
    copies: 1,
    marginTopMm: 4,
    marginRightMm: 4,
    marginBottomMm: 4,
    marginLeftMm: 4,
    columns: documentType === 'receipt' ? [] : PRINT_COLUMNS[documentType].map((c) => c.key),
    options: defaultOptions(documentType),
    isBuiltin: false,
    notes: HOSTILE,
  }
}

function poison(documentType: PrintDocumentType) {
  const doc = samplePrintDocument(documentType)
  doc.seller.name = `Shop ${HOSTILE}`
  doc.seller.address = `Addr ${HOSTILE}`
  doc.seller.gstin = `GST ${HOSTILE}`
  doc.party.name = `Party ${HOSTILE}`
  doc.party.address = `Party addr ${HOSTILE}`
  doc.party.gstin = `27${HOSTILE}`
  doc.party.phone = `90000 ${HOSTILE}`
  doc.partyName = HOSTILE
  doc.documentNo = `DOC-${HOSTILE}`
  doc.documentDate = HOSTILE
  doc.notes = `Note ${HOSTILE}`
  doc.meta[0] = { label: HOSTILE, value: HOSTILE }
  if (doc.items.length > 0) {
    doc.items[0].name = `Item ${HOSTILE}`
    doc.items[0].strength = HOSTILE
    doc.items[0].packLabel = HOSTILE
    doc.items[0].batchNo = HOSTILE
    doc.items[0].expiry = HOSTILE
    doc.items[0].hsn = HOSTILE
  }
  if (doc.infoLines) doc.infoLines = [`Info ${HOSTILE}`]
  if (doc.statement) {
    doc.statement.rows[0].description = HOSTILE
    doc.statement.rows[0].docNo = HOSTILE
    doc.statement.rows[0].type = HOSTILE
  }
  if (doc.receiptModel) {
    ;(doc.receiptModel.seller as Record<string, unknown>).name = `Shop ${HOSTILE}`
    ;(doc.receiptModel.seller as Record<string, unknown>).address = `Addr ${HOSTILE}`
    ;(doc.receiptModel.customer as Record<string, unknown>).name = `Customer ${HOSTILE}`
    ;(doc.receiptModel.customer as Record<string, unknown>).address = `Addr ${HOSTILE}`
    doc.receiptModel.invoice.no = `INV-${HOSTILE}`
    doc.receiptModel.invoice.notes = `Inv note ${HOSTILE}`
    doc.receiptModel.lines[0].name = `Item ${HOSTILE}`
    doc.receiptModel.lines[0].batchNo = HOSTILE
    doc.receiptModel.lines[0].expiry = HOSTILE
  }
  return doc
}

describe('SYS-12 printable HTML — escaping and snapshot safety', () => {
  for (const documentType of ['invoice', 'challan', 'order', 'collection_statement', 'receipt'] as PrintDocumentType[]) {
    it(`${documentType}: hostile names/notes/item fields are HTML-escaped in every printed position`, () => {
      const doc = poison(documentType)
      const before = JSON.stringify(doc)
      const html = renderPrintDocumentHtml(doc, snapshotFor(documentType), {
        action: 'print',
        attemptNo: 1,
        reprintOfAttemptNo: null,
        generatedAt: '2026-12-22T09:00:00.000Z',
        attemptId: 'attacker-controlled-id',
        preview: false,
      })
      // No raw tag or event-handler attribute from any field, and no raw template name/notes/printer hint.
      expect(html).not.toContain('<script')
      expect(html).not.toContain('<img')
      expect(html).not.toContain('<svg')
      expect(html).not.toContain('onerror="alert')
      // The values are still printed — escaped, not dropped.
      expect(html).toContain(ESCAPED_SCRIPT)
      expect(html).toContain(ESCAPED_IMG)
      expect(html).toContain('&amp;')
      // Rendering is side-effect free: the stored document snapshot is unchanged
      // (receipts must not gain render-only reprint flags — the stored hash must keep matching).
      expect(JSON.stringify(doc)).toBe(before)
      if (doc.receiptModel) {
        expect(doc.receiptModel.reprint).toBe(false)
        expect(doc.receiptModel.reprintCount).toBe(0)
      }
      // The HTML carries no external network resources (offline, local fonts only).
      expect(html).not.toMatch(/<script[^>]+src=/i)
      expect(html).not.toMatch(/<link[^>]+href=["']https?:/i)
      expect(html).not.toMatch(/@import\s+url\(/i)
    })
  }

  it('reprint HTML marks the original attempt in the banner and does not inherit template-injected markup', () => {
    const doc = samplePrintDocument('invoice')
    const snapshot = snapshotFor('invoice')
    snapshot.copies = 2
    const html = renderPrintDocumentHtml(doc, snapshot, { action: 'reprint', attemptNo: 2, reprintOfAttemptNo: 1, generatedAt: '2026-12-22T09:00:00.000Z', attemptId: 'a1', preview: false })
    expect(html).toContain('REPRINT of original print attempt #1')
    expect(html).toContain('REPRINT')
    expect((html.match(/class="sheet"/g) ?? []).length).toBe(2)
    // Template name/notes/printer are not part of the paper output.
    expect(html).not.toContain('xss')
  })
})
