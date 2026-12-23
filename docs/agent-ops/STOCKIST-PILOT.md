# Owner-directed stockist pilot priority

The first pilot is a single-site stockist using PKS Stockist v26.03.00 on a 4 GB Windows PC. Observed workflows include keyboard-first wholesale cash/credit billing, paid/free goods, PTR rate basis, receipts against bills, outstanding party balances, company-wise sales and traditional invoice paper preferences. The owner reports an incumbent annual subscription of approximately ₹3,000. This is a pilot economics benchmark.

## Priority and task selection

Finish active review and merge work safely, reread updated issues, and prefer the next eligible `pilot:stockist-must` issue in dependency order before elective follow-up or unrelated integration work. Resolve prerequisites first; do not bypass the board's acceptance or code review/screenshot/architecture evidence gates. Record real hardware/business evidence separately from automated/synthetic checks.

| Wave | Work | Evidence |
| --- | --- | --- |
| 1. Installer, migration, safety | #79, #80, #3, #84, #72, #73; existing foundational prerequisites | Reproducible Windows package/installation, direct PKS ZIP/DBF dry run, exact same-date stock/liability controls, encrypted backup/restore, actual 4 GB latency/RAM, WAN-off operation |
| 2. Counter and print parity | #4, #6, #7, #18–#26, #28, #82, [STK-01](https://github.com/dharmeshprataps/pharmacy-poc/issues/137) | Full-width compact keyboard grid, paid/free and PTR terms, 12-line bill, actual selected lots, credit, correct invoice and original reprint in confirmed physical paper formats |
| 3. Credit and outbound business | #56, #61, #60, #63, #64, [STK-02](https://github.com/dharmeshprataps/pharmacy-poc/issues/138) | Party accounts, aging, partial allocated collections, receipt/reversal & close/ledger reconciliation; separate sale order/challan/partial invoice trace |
| 4. Work reduction | #34, #43–#45, #51, #67, #68 | Actual supplier invoice review and correction effort, offline phone-to-PC transfer, expiry/negative-stock exceptions, actionable collections/stock dashboard |
| 5. Follow-up after core readiness | #38, #41, #47, #48, #59, #70, #77, #78, [STK-03](https://github.com/dharmeshprataps/pharmacy-poc/issues/139) | Supplier deal/reorder, company/month/area reports, phone orders, conditional godown, optional mobile or expansion; prioritize only actual user need |

## Scope and acceptance

- **34 must-have issues** (pilot P0 overlay) and **9 follow-up issues** (pilot P1 overlay). The original requirement's priority remains recorded; the pilot overlay determines sequencing among eligible work. Use [P0 issue filter](https://github.com/dharmeshprataps/pharmacy-poc/issues?q=is%3Aissue+label%3Apilot%3Astockist-must) and [P1 issue filter](https://github.com/dharmeshprataps/pharmacy-poc/issues?q=is%3Aissue+label%3Apilot%3Astockist-next). Link issues in assigned tasks and PRs. The issue bodies contain detailed additional mandatory acceptance criteria.
- **Must-have issue numbers:** #3, #4, #6, #7, #18, #19, #20, #21, #22, #23, #24, #25, #26, #28, #34, #43, #44, #45, #51, #56, #60, #61, #63, #64, #67, #68, #72, #73, #79, #80, #82, #84, #137, #138.
- **Follow-up issue numbers:** #38, #41, #47, #48, #59, #70, #77, #78, #139. Confirm godown use before making STK-03 pilot-blocking. Multi-store expansion and remote owner sync stay optional.
- Keep the PKS source installation and backup intact. Confirm actual export/backup schema by structural inspection and use synthetic DBF-shaped fixtures in development. Map item+receipt identity, pack units, cost/MRP, batch expiry and signed outstanding; surface negative/fractional/unpriced/ambiguous data as review exceptions. No live proprietary database writes or credential import.
- Supervised trial uses a separate store and distinct test reference series. PKS remains authoritative for real transactions until owner-approved cutover, actual Windows target acceptance, reconciled same-date snapshot and safety controls. Real patient/shop records stay with the owner.
- Report measured total app/browser RAM, cold/warm startup, search and durable posting on a representative PC, keyboard and elapsed time for a 12-line wholesale invoice, customer collection, representative supplier OCR review, printed output and backup/restore. Compare these against incumbent workflows with owner approval. Record limitations and source coverage; no simulated or hosted runner evidence establishes target hardware or payment/tax correctness by itself.
- Keep pharmacist/accountant validation for trade schemes, taxable amounts, drug classification, invoice profiles/fields, price basis, credit and opening balances. Verify authorisation, stock conservation, exact money, reversal, idempotency, offline availability and no duplicate posting across all entry points.

GitHub Actions was reported billing-blocked during the pilot package run; resolve runner availability before claiming CI verification. The local VM remains stopped. See [Windows testing](WINDOWS-TESTING.md).
