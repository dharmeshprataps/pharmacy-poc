# Retail pharmacy operating system — POC requirements and research

**Research date:** 22 December 2026  
**Target:** Independent licensed retail chemist in India, with a first pilot covering a single-site stockist’s wholesale/retail workflows
**Status:** Desk research and proposed requirements for field validation (updated with offline Android invoice scanning)

## 1. Executive brief

Build an integrated system that lets a chemist receive stock, find and dispense the right medicine, raise a bill, collect money, reorder shortages, recover credits on aging stock and close the day's accounts from one workspace.

The opportunity is to remove repetitive entry and follow-ups across the entire stock-to-cash cycle. A rapid billing screen is essential, but the biggest opportunities to test are distributor invoice ingestion, accurate strip/tablet inventory, actionable expiry returns, automatic shortage lists and reconciliation.

The POC should be a usable vertical slice with real calculations, persistent transactions, realistic data and exception handling. Offline-first Windows operation on inexpensive, older PCs is a core product requirement. The store must be able to install, open, run and close the shop using local data even when the internet is unavailable. Cloud services are optional enhancements. The POC includes a lightweight Android companion for photographing and recognizing printed supplier invoices on the phone, transferring the original image and OCR output to the local Windows purchase-review workspace without internet. The desktop remains independently usable for manual and spreadsheet-based purchases. A suggested pilot target is to cover at least 80% of observed routine transaction types and reduce administrative handling time by 30–50%. These are proposed targets, pending measurement across actual shops.

### Target shop assumptions

- One independently managed licensed medical store, with an owner, registered pharmacist and one or more assistants or billing operators.
- A mix of prescription drugs, permitted non-prescription items, wellness products, devices and FMCG.
- Multiple local distributors serving different manufacturers, with both cash and credit purchases.
- Counter sales with some phone or messaging-based orders and a printer. Assume low-end Windows PCs, intermittent internet and occasional power interruptions. Establish the real OS, RAM, processor, storage and printer distribution during interviews. The baseline is one Windows PC with local storage and a USB printer/scanner, and no internet dependency.
- An Android phone with a usable camera is the preferred printed-invoice capture device where available. Validate phone models, camera quality, Android versions, available local connectivity, and staff willingness during shop interviews.
- Illustrative POC dataset of 5,000 product variants, 10,000 inventory lots, 10 suppliers, 500 synthetic customers and 90 days of synthetic history. These are test-fixture choices, subject to actual pilot-shop scale.

### Primary job to be done

When a customer arrives, the pharmacist needs to identify the precise product and strength, confirm the prescription where required, locate available stock, choose a suitable batch, dispense the correct quantity, and finish payment quickly. Every transaction should automatically feed inventory, supplier planning, accounts and operational reporting.

## 2. Research findings and evidence

The supplied PKS page draws extensively on Marg branding and features, so count it as a reference inventory alongside Marg, with Gofrugal and eVitalRx serving as additional competing approaches. Vendor pages describe advertised capabilities. Performance promises, accuracy claims and claimed reductions in expiry losses require independent measurement.

| Evidence | What it suggests for the POC |
| --- | --- |
| [S1] PKS describes close integration of sales, individual-unit billing, shelf lookup, supplier deals, expiry returns, stock recommendations, credit ledgers and audit reports. | Preserve the pharmacy-specific purchase-to-sale loop across modules. |
| [S2] Marg advertises distributor connectivity, import mapping, barcode and keyboard billing, prescription tracking, stock planning and GST reporting. | Prioritize speed, a supplier alias map, validated imports and a practical ordering process. |
| [S3] Gofrugal emphasizes local deployment, shelf location, procurement, stock checks and operating reports. Its knowledge base documents selection of a specific lot at checkout. | Local continuity, actual lot selection and stocktaking are important design requirements. |
| [S4] eVitalRx emphasizes cloud/mobile access, digital shortages, batch QR labels, purchase CSV ingestion and reminders. | A simple action list and low-friction ingestion can distinguish a modern workflow. |
| [S5] A Goa inventory study using a convenience sample of roughly 300 retailers and staff ranked demand, ability to pay distributors and expiry among its leading stocking considerations. | Replenishment should take account of demand, available working capital and expiry exposure. The sample is local and cannot establish nationwide prevalence. |
| [S6] A Chennai pilot visited 25 pharmacies and observed frequent deficiencies in prescription verification for the test drug. | Build prescription checks and pharmacist verification into checkout. The pilot is limited to its sample and scenario. |
| [S7–S10] Indian pharmacy, tax and privacy sources establish relevant recordkeeping, dispensing and invoice requirements. | Design enforceable controls and reviewer-approved tax/medicine master configuration from the start. |

### Competitor capability comparison

Features are based on public descriptions, with “unclear” meaning the reviewed source lacks sufficient detail. This is a workflow benchmark rather than a tested product comparison.

| Capability | PKS reference | Marg | Gofrugal | eVitalRx | POC decision |
| --- | --- | --- | --- | --- | --- |
| Fast sales and GST billing | Advertised | Advertised | Advertised | POS advertised | P0 |
| Strip/tablet billing | Explicit | Confirm in demo | Confirm in demo | Confirm in demo | P0, exact unit conversions |
| Batch and expiry | Advertised | Advertised | Documented | Advertised | P0 |
| Rack/locator | Explicit | Confirm in demo | Explicit | QR locator | P0 |
| Supplier invoice ingestion | Spreadsheet/PDF claimed | Spreadsheet, photo advertised | Automated purchase advertised | CSV/email advertised | P0 manual, spreadsheet and Android printed-invoice capture/OCR; P1 PC OCR/PDF fallback |
| Reorder and shortages | Multiple rules | Stock/sales rules | Min/max | Digital short book | P0 |
| Returns, claims and credit | Detailed | Expiry return advertised | Expiry return workflow | Returns tracking | P0 end-to-end |
| Prescriptions | Records and reminders | Records and reports | Advertised | Review detailed workflow | P0 verification |
| Salt lookup | Advertised | Advertised | Advertised | Review detailed workflow | P1 reference and prescriber approval |
| Family/customer records | Family ledger | Family ledger | Retention and records | Refill reminders | P0 basic, P1 extended |
| Accounting | Broad ledger and financial statements | Integrated | Integrated | Payments and reports | P0 operational ledgers, P1 accounting export |
| Ordering integrations | Marg network | ERP-to-ERP | Procurement features | Distributor discovery | P0 editable order export, P2 live |
| Connectivity | Unclear | Confirm deployment | On-premises advertised | Cloud/mobile advertised | P0 local continuity |
| Delivery | Described as forthcoming on older page | Review | Online storefront/delivery | Review | P1 simple order queue |

## 3. The chemist's working day

| When / event | Work performed today (hypothesis) | POC workflow | Success measure |
| --- | --- | --- | --- |
| Opening | Check cash, urgent shortages, pending customer requests, due supplier orders and expiring lots | Opening register and actionable dashboard | Opening checklist time |
| Customer walk-in | Read prescription or item request, find medicine by brand, look in racks, select quantity | Search with strength, formulation, rack and eligible lot availability | Search + picking time, fill rate |
| Counter payment | Calculate packs/loose quantity, apply discount, collect cash/UPI/card or credit, print | Keyboard POS updates sale, inventory and receivable atomically | Minutes per bill, billing errors |
| Medicine unavailable | Ring distributor, write item in shortage notebook, promise to call customer | Digital short book linked to requested item and customer order | Captured shortages and fulfilled requests |
| Stock receipt | Check delivery against bill, type line items, compare schemes and MRP, arrange stock | Scan invoice on Android or import spreadsheet, transfer draft offline, validate lot/pack data and counts, assign rack, post stock and payable | Minutes per supplier invoice, corrections |
| Procurement | Estimate fast movers, call distributors, compare quotations, track incomplete delivery | Reorder proposals grouped by supplier with recent effective unit cost | Time to order, stockout rate |
| Expiry check | Search racks, find original supplier, make return list and chase credit | Expiry queue with return-by dates, quarantine, return slips, credit tracking | Value returned and recovered |
| Customer credit/return | Locate bill, decide whether goods can reenter stock, refund or collect due | Invoice-linked return, pharmacist disposition, refund/ledger movement | Discrepancies, pending balances |
| End of day | Count cash, tally UPI/card and sales, write expenses or send data to accountant | Closing summary with payment matching and discrepancy reasons | Closing time and reconciliation variance |
| Weekly/monthly | Count stock, analyze profitability, pay suppliers, prepare GST paperwork | Cycle counts, aging, due bills, margin and accountant exports | Count accuracy and preparation time |

### Roles and access

| Role | Responsibilities | Permissions |
| --- | --- | --- |
| Owner/manager | Purchasing, commercial decisions, settlements, audits | Approve pricing within configured limits, discounts, adjustments, supplier claims, reports, roles |
| Registered pharmacist | Verify prescriptions and actual dispensing, approve applicable exceptions, evaluate returned drugs | Access prescription information and drug records, approve dispensing and disposition |
| Assistant/cashier | Assemble products under pharmacist supervision, billing, collect money | Product and rack search, draft bill, payments, print and routine operations |
| Stock clerk | Receive goods, locate stock, prepare returns and count | Purchase drafts, count submission, draft return |
| Accountant | Reconcile transactions, prepare books and tax reports | Authorized financial read/export, controlled adjustment entries |
| Customer | Requests medicine, pays, collects order | Receipt and opted-in communications only |

One person can hold multiple roles at a small shop. Associate pharmacist identity with dispensing rather than assuming ownership status establishes qualification.

## 4. Proposed requirements backlog

**P0** = working, connected POC functionality. **P1** = important extension for an early pilot/product iteration. **P2** = later capabilities with higher integration or operating cost. IDs also serve as acceptance-test references. Observable acceptance criteria are proposed, subject to field validation.

| ID | Module | Priority | Requirement | Acceptance criteria |
| --- | --- | --- | --- | --- |
| ON-01 | Onboarding | P0 | Configure store, fiscal year, GST registration mode, licence details, invoice series, printer and roles. | Settings appear on bills as applicable, and only an authorized owner can change them. |
| ON-02 | Onboarding | P0 | Import product, supplier, opening balances and opening lot stock using templates. | Preview shows invalid, duplicate and unmatched rows with reasons, and approved import posts opening balances exactly once. |
| ON-03 | Onboarding | P1 | Guided migration from existing ERP exports with mapping and reconciliation. | Totals for opening stock, customer dues and supplier dues reconcile before go-live. |
| MD-01 | Product master | P0 | Unique SKU variants by brand, generic composition, strength, dose form, release type, manufacturer, pack and barcode. | Two strengths or different pack sizes remain separate products. |
| MD-02 | Product master | P0 | Category, HSN, effective-dated tax, schedule, prescription status, storage and rack location. | Billing uses the correct dated tax setup and flags unverified drug restrictions. |
| MD-03 | Product master | P0 | Pack hierarchy with exact base-unit conversions and permitted sale units. | A strip of 10 and loose units update the same lot quantities accurately. Non-splittable products remain whole. |
| MD-04 | Product master | P0 | Fast search by name, alias, product code or scan with typo suggestions and variant distinctions. | Results show strength, form, stock, rack, price and expiry with clear confirmation of selected item. |
| MD-05 | Product master | P1 | Sourced catalogue of active products with provenance, review and version history. | Each imported critical field has a source and correction path. Unverified items cannot be silently classified as permitted OTC. |
| MD-06 | Product master | P1 | Same-composition reference search for pharmacist review. | Results require equivalent ingredients, strengths, route, form and release characteristics, and documented prescriber approval for Rx substitution. |
| INV-01 | Inventory | P0 | Lot-level stock ledger linked to receipt, supplier, batch, expiry, MRP and cost. | Same product from two batches remains independently identifiable even with different MRPs. |
| INV-02 | Inventory | P0 | Available, reserved, quarantined, expired, returned and disposed quantities. | Quarantined, recalled, expired and insufficient quantities cannot be invoiced. |
| INV-03 | Inventory | P0 | Suggest first-expiry-first-out (FEFO) lots and allow physical lot confirmation or valid split across lots. | Scan/select actual picked lot, and the bill and stock ledger record its identity. |
| INV-04 | Inventory | P0 | Rack/shelf field visible during search and billing. | An operator can identify the storage location without opening product edit. |
| INV-05 | Inventory | P0 | Cycle-count entries and authorized differences with reasons. | A physical count posts a traceable adjustment and retains the prior count. |
| INV-06 | Inventory | P0 | Batch recall/quarantine action and trace-back report. | A recalled batch is blocked at sale, and related purchases and sales can be retrieved. |
| INV-07 | Inventory | P1 | Barcode/QR label generation for internal SKU or batch labels. | Printed label resolves correct SKU/lot, with physical pack verification when needed. |
| INV-08 | Inventory | P1 | Cold-storage location, temperature log and excursion quarantine. | A failed storage check creates a quarantine action and review record. |
| POS-01 | Billing | P0 | Keyboard-first point of sale for barcode or search, quantity and price. | A 3-line routine bill completes via keyboard/scanner and receipt print. |
| POS-02 | Billing | P0 | Hold and resume multiple open carts and cancel drafts. | Switching customers preserves each draft. Final stock is validated during commit. |
| POS-03 | Billing | P0 | Strip/tablet/box/unit quantities, line and bill discounts, price caps and below-margin alerts. | Units convert exactly, financial values round consistently and unauthorized discounts are blocked. |
| POS-04 | Billing | P0 | Lot-specific MRP, correct unit rate, HSN and configured tax breakdown. | Mixed-tax invoice totals reconcile to its lines and configured rounding. |
| POS-05 | Billing | P0 | Walk-in or named customer, optional GSTIN for eligible B2B invoice, prescriber fields as required. | Anonymous permitted sale needs minimal data and Rx sale invokes verification workflow. |
| POS-06 | Billing | P0 | Cash, UPI, card, credit and mixed payment, with reference and status. | A bill paid partly by cash and partly by UPI shows each amount. Pending tender is visible. |
| POS-07 | Billing | P0 | Finalize once, generate invoice series/number and print thermal or A4/PDF receipt. | Retry or printer fault produces a reprint of the same invoice without repeat stock deduction. |
| POS-08 | Billing | P0 | Invoice history, search by ID/date/customer and audited reprint/void. | Corrections use linked reversal records and retain original transaction history. |
| POS-09 | Billing | P0 | Linked full or partial sales return/exchange and original tax/discount handling. | Maximum return is remaining invoiced quantity and exact original amounts are reversed proportionally. |
| POS-10 | Billing | P0 | Returned medicine disposition with pharmacist review and quarantine default. | Returned drug does not become saleable automatically. Approved disposition is documented. |
| POS-11 | Billing | P1 | Customer-specific permissible discounts, non-drug offers, quotations or special institutional billing. | Rules are deterministic, auditable and respect applicable price/dispensing constraints. |
| RX-01 | Prescription | P0 | Capture date, patient, prescriber, prescription reference, optional secure image and line matching. | A pharmacist can verify prescribed product, strength and allowed quantity against actual dispensed line. |
| RX-02 | Prescription | P0 | Drug schedule gate and pharmacist approval status at checkout. | Restricted or unverified-classification product is held until legally required verification is complete. |
| RX-03 | Prescription | P0 | H1 register export with required patient, prescriber details, medicine and quantity, retention configuration. | Relevant sale creates inspectable chronological record and authorized export. |
| RX-04 | Prescription | P0 | Controlled product scope and restrictive handling of unfinished prescriptions. | Unsupported Schedule X/NDPS workflow is blocked. Partial fulfilment records supplied and outstanding quantity with refill rules. |
| RX-05 | Prescription | P1 | Image-based prescription draft extraction with human validation. | Unknown medicine, strength or quantity is marked for review and cannot create a dispensing commitment. |
| PUR-01 | Purchasing | P0 | Supplier master, company associations, licence/tax data, contacts, terms, lead times and return deadlines. | Supplier selection provides the relevant terms in purchase and replacement workflows. |
| PUR-02 | Purchasing | P0 | Manual bill entry with supplier invoice ID/date, batch, expiry, quantity, free quantity, PTR, MRP, HSN, taxes, discount and bill total. | Inward posting reconciles line totals to the actual received bill. |
| PUR-03 | Purchasing | P0 | CSV/XLSX import, supplier-column templates and product aliases. | Matched rows prefill drafts and unmatched/ambiguous items appear in a review queue. |
| PUR-04 | Purchasing | P0 | Validate duplicates, required fields, pack conversions, expiry, total mismatch and physical receipt. | Re-upload cannot duplicate stock. Invalid lots remain on hold. |
| PUR-05 | Purchasing | P0 | Store previous purchase rates and schemes and compare effective cost. | A higher cost, packing change or different deal is visible before approval. |
| PUR-06 | Purchasing | P0 | Receive against order, allow partial receipt, record shortages, excess, damages and rejections. | Only accepted physical quantities post to sellable stock and pending quantities remain visible. |
| PUR-07 | Purchasing | P0 | Purchase posting creates lot records and supplier payable or immediate payment together. | A failure rolls back the entire posting and reattempt is safe. |
| PUR-08 | Purchasing | P1 | Desktop fallback for offline PDF text extraction and CPU-only printed-invoice OCR, run in a bounded background worker. | Supports agreed PDF/JPG/PNG layouts without WAN, produces positioned text, flags uncertain/mismatched fields, permits parallel checkout and requires verified draft before stock posting. |
| PUR-09 | Purchasing | P2 | Authorized direct distributor inventory/order/API and inbox import. | Confirmed connector returns status and retries without duplicate orders or purchases. |
| PUR-10 | Purchasing | P0 | Android companion app captures a printed supplier invoice, corrects crop/orientation and performs OCR on-device using a bundled model without internet. | Install app with bundled recognition model, scan supported printed invoice with phone internet disabled, produce positioned text and source image, show progress and allow recapture while Windows continues billing. |
| PUR-11 | Purchasing | P0 | Authorized phone-to-Windows invoice transfer over local Wi-Fi/LAN or hotspot with local file/USB import fallback. | Pair by short-lived QR code with intended PC while WAN is disabled, queue scan when unavailable, receive source and extracted data when reachable, acknowledge exactly one draft per scan ID; local file import follows the same duplicate protection. |
| PUR-12 | Purchasing | P0 | Shared validated invoice format and Windows-side purchase review for supported supplier layouts, independent of capture source. | Android OCR creates editable purchase draft with source positions, product/pack mapping and verified critical fields; ambiguous or invalid rows, duplicate invoices and mismatched totals are blocked from posting; staff approve actual quantities and final totals. |
| ORD-01 | Reorder | P0 | Digital shortage list from out-of-stock lookup, manual request and low stock. | Duplicate requests aggregate with quantities, store date and reason, retaining linked customer requests. |
| ORD-02 | Reorder | P0 | Configurable min/max, sales velocity, lead time and safety stock. | Proposal displays demand and usable/inbound/reserved stock with editable quantity and reason. |
| ORD-03 | Reorder | P0 | Supplier-grouped order draft with last deal/cost, pack multiples and order totals. | Order can be reviewed, saved and exported as PDF/text/CSV by supplier. |
| ORD-04 | Reorder | P0 | Placed/partial/received/cancelled states tied to inward bills. | Pending items and expected dates update after a partial delivery. |
| ORD-05 | Reorder | P1 | Budget-aware supplier comparison including due balance, lead time, minimum order and reliability. | Proposed purchase cost remains visible against owner-entered budget. |
| EXP-01 | Expiry | P0 | Action queue for expired and next 30/60/90 days, configurable by supplier. | Shows lot, remaining units, value, supplier, rack and next return deadline. |
| EXP-02 | Expiry | P0 | Quarantine selected stock and prepare eligible expiry/damage/recall purchase returns. | Stock is unavailable immediately and return references source purchase and lot. |
| EXP-03 | Expiry | P0 | Return status and expected credit/replacement tracking. | Dispatch, supplier acknowledgment, partial credit, replacement and rejected quantities are recorded. |
| EXP-04 | Expiry | P0 | Credit note or replacement settlement linked to supplier ledger. | Partial supplier credit reduces payable only by recorded settled amount and leaves remaining claim outstanding. |
| EXP-05 | Expiry | P1 | Aging, expiry exposure and recovery rate reports with staff assignment and aging alerts. | Owner can see overdue uncollected claims and export stock-at-risk values. |
| CRM-01 | Customer | P0 | Optional customer profile, purchase history and credit ledger. | Search by ID or approved contact field retrieves authorized records and due amount. |
| CRM-02 | Customer | P0 | Track a pending or partially fulfilled customer request from shortage to receipt. | Customer request progresses through waiting, ready and completed with actual products and quantities. |
| CRM-03 | Customer | P1 | Opt-in refill reminders, family grouping and customer communication preferences. | Reminders require appropriate authorization and opt-in, are minimal and can be stopped. |
| CRM-04 | Customer | P1 | Staff-entered phone/WhatsApp orders with pickup/delivery status. | Order requires applicable Rx checks and tracks staff fulfillment and customer authorization. |
| FIN-01 | Accounts | P0 | Daily cash register, opening amount, cash receipts/payouts and expenses. | Closing expected cash equals recorded opening plus net movements, with recorded variance. |
| FIN-02 | Accounts | P0 | Customer and supplier bill-wise dues, partial receipts, payments and allocation. | Outstanding amount per party reconciles with transactions and credit notes. |
| FIN-03 | Accounts | P0 | Payment-mode totals, refunds, reference matching, pending UPI/card attempts and manual reconciliation. | An unconfirmed transaction is visible without treating it as settled. |
| FIN-04 | Accounts | P0 | Tax register, invoice and credit/debit note export with original references and applicable tax fields. | Sample exports reconcile with source invoices and accountant-approved expectations. |
| FIN-05 | Accounts | P0 | Sales, COGS and gross profit by item, lot and invoice. | Returns reverse associated revenue and cost and reporting distinguishes gross profit from cash collected. |
| FIN-06 | Accounts | P1 | Income/expense categories, journals, trial balance and accountant integration/export. | Financial entries balance and parties, taxes and stock reconcile to underlying transactions. |
| FIN-07 | Accounts | P2 | Live bank/PSP feeds, direct statutory filing and applicable e-invoicing. | Integration is validated against official schemas and authorized test credentials before use. |
| RPT-01 | Reports | P0 | Owner dashboard with today sales, collections, pending supplier payments, shortages and expiry tasks. | Every metric drills down to underlying dated transactions or actionable records. |
| RPT-02 | Reports | P0 | Stock valuation, lot availability, fast/slow movement, shortages and purchase/sales history. | Report totals are reproducible from inventory movements and can be filtered/exported. |
| RPT-03 | Reports | P0 | Daily close, cancelled bills, reprints, margin alerts and operator actions. | Owner can investigate a transaction, user, time and reason from one report. |
| RPT-04 | Reports | P1 | ABC by sales value or consumption, dead stock and demand trends. | Metric definition, date window and calculation are visible. |
| SYS-01 | Platform | P0 | Role-based permissions on server and UI, with access scoped to store. | Cashier cannot export Rx records or post owner-only adjustments through direct requests. |
| SYS-02 | Platform | P0 | Counter ergonomics on low-resolution Windows screens, keyboard shortcuts, scanner support and configurable local printer. | Staff complete priority tasks at 1366×768 and 1024×768, using keyboard and scanner without network access. |
| SYS-03 | Platform | P0 | Standalone offline-first store operation, local authentication, and durable transactions without WAN. | Start the PC offline, sign in locally, receive stock, verify prescriptions, bill, print, return, reorder, close and restart over seven simulated days without an internet connection. |
| SYS-04 | Platform | P0 | Audit log for critical changes and reversals, secure credential handling and backups. | Test restore recovers committed data and audit events retain actor, timestamp and reason. |
| SYS-05 | Platform | P0 | Minimize patient information, encrypted private attachments, retention rules and authorized access logging. | Unauthorized users cannot access prescription images, and exports are scoped and recorded. |
| SYS-06 | Platform | P0 | Concurrency and idempotency for inventory and document posting. | Two counters cannot oversell the last unit and repeated requests cannot create duplicate invoices. |
| SYS-07 | Platform | P1 | Owner mobile view with authorized read access and synchronization. | Mobile dashboard shows sync state and consistent totals. |
| SYS-08 | Platform | P2 | Multi-store inventory transfers, central buying, wholesale and inter-branch accounting. | Branch stock and financial movements are independently traceable. |
| SYS-09 | Platform | P0 | Windows installer with all required runtime dependencies and offline catalogue/seed import. | On a clean supported Windows machine with WAN disabled, installer creates desktop shortcut, data directory and local application startup. No mandatory web login or download. |
| SYS-10 | Platform | P0 | Enforceable low-end PC performance budget, including UI, database and bundled processes. | Meets performance targets in section 7 on baseline 4 GB machine with normal Windows background processes and realistic data. |
| SYS-11 | Platform | P0 | Indexed persistent local medicine lookup, lot search and catalogue version metadata. | Search, rack lookup and configured rules remain available offline. Shows last verified update and unresolved classification data. |
| SYS-12 | Platform | P0 | Local Windows printing with configurable receipt layouts, scanner input and print recovery. | Works with tested USB 58/80 mm receipt and A4 printers, keyboard-wedge scanner; paper-out/reconnect permits reprinting the original invoice. |
| SYS-13 | Platform | P0 | Crash recovery, safe disk-full handling, transactional writes and startup integrity diagnostics. | Forced process termination or abrupt power-off during posting yields either one complete transaction or no committed transaction. Low space generates an actionable message and never produces a false success. |
| SYS-14 | Platform | P0 | Scheduled and manual consistent backups to a selectable external location, protected by encryption, with guided restore. | Restore a verified backup to a fresh Windows installation and reconcile invoices, stock, ledgers, users and required Rx attachments. UI displays last success and failure. |
| SYS-15 | Platform | P0 | Offline-compatible update and configuration import using authenticated, versioned packages. | Apply a validated package from local disk/USB with a pre-update backup and reversible migration. Reject corrupt or untrusted packages. |
| SYS-16 | Platform | P0 | Graceful degradation of web-dependent integrations and payment verification. | Connection loss does not freeze the counter. External operations are marked pending/unavailable with manual workflows; reconnect or retry does not duplicate a sale, payment or outgoing request. |
| SYS-17 | Platform | P0 | Local access and kiosk-style workflow using individual staff accounts with appropriate permissions. | Cashier signs in offline, owner changes local credentials and permissions, and lock/switch-user protects patient records on a shared PC. |
| SYS-18 | Platform | P1 | Optional owner cloud backup or read-only dashboard with resumable encrypted sync. | An interrupted upload resumes without duplicating records; local billing performance and availability remain independent of the cloud. |


### Owner-directed stockist pilot requirements (23 December 2026)

The first pilot operates a 4 GB Windows PC running PKS Stockist 26.03.00 with wholesale/retail sales, customer credit and stockist reporting. The owner reports paying approximately ₹3,000 per year for PKS. This is a pilot benchmark; market rates and eventual commercial pricing require separate validation.

Pilot priorities are recorded in the [stockist delivery plan](docs/agent-ops/STOCKIST-PILOT.md). The migration target is a direct offline PKS ZIP/DBF preflight using verified table-format evidence and the authoritative opening-import/reconciliation flow. Prioritize a dense keyboard B2B counter, PTR/party rates and paid/free goods, bill-wise collections, existing paper invoice sizes, purchase invoice OCR with verification, actionable stock/expiry and company-wise reporting. A supervised shadow trial on the actual shop hardware is the goal; PKS stays operational until a separately approved reconciled cutover. Use synthetic or approved de-identified fixtures and preserve safety gates. All original requirements and stable IDs remain in scope.

| ID | Module | Priority | Requirement | Acceptance criteria |
| --- | --- | --- | --- | --- |
| STK-01 | Billing | P0 | Explicit authorised PTR/party/company wholesale rates, pack/case quantities and paid/free trade schemes using shared stock and payment posting. | Keyboard B2B quote with verified price/tax and paid/free receipt-layer allocation reconciles physical stock, COGS, credit and invoice; partial return and retry cannot double-post. |
| STK-02 | Billing | P0 | Persistent customer sale orders, linked delivery challans and partial/full stockist invoice conversion with traceable fulfilment. | Synthetic partial fulfilment, cancellation, retry and subsequent collection reconcile remaining ordered quantities, eligible lots, posted invoice and ledger exactly. |
| STK-03 | Inventory | P1 | Same-business internal counter/godown stock balances and authorised receipt-layer transfers in one local database, conditional on owner-confirmed need. | Two local locations reconcile lot balances, shared valuation, internal transfer and sale; blocked/negative/duplicate transfer is rejected without changing whole-store totals. |
| ON-04 | Onboarding | P0 | Read-only offline preflight and canonical migration dry run on the owner-provided PKS backup, with reviewed mapping, exact reconciliation and explicit exceptions. | Local actual-backup dry run reconciles item/receipt-layer controls, accounts for all accepted/excluded/exception rows, preserves source and target stock, and produces reproducible sanitized evidence; synthetic regression tests and Windows CI pass. |

## 5. Workflow design

### Counter sale

1. Scan or type medicine. Results emphasize brand, ingredients/strength, form, location and eligible stock.
2. Select quantity and sale unit. The system proposes eligible FEFO lots and displays the physical lot to confirm.
3. For applicable prescription drugs, attach or record Rx and route verification to the registered pharmacist before any dispensing commitment.
4. Review price, discount, quantities, tax, and any pending items. Add additional products or hold the cart.
5. Record payment or on-account sale. Verify digital payment status where available.
6. Commit sale, stock movements, payment or receivable, tax snapshots and register records in one transaction. Print bill. Failed payment and failed printing follow independent recovery flows.

Missing products should be recordable as shortage requests in the counter workflow with a single shortcut. A request does not count as sale or available inventory.

### Purchase entry and automated import

1. Select distributor, order if available and incoming bill.
2. On paper invoice arrival, open Android scanner, photograph each page, run bundled OCR offline and transfer original image and positioned OCR data to Windows. For electronic invoices import the spreadsheet or manually enter the bill. Identify supplier codes, product aliases, strength, pack, lot and batch data.
3. Review ambiguous matches, missing tax/expiry/price, duplicate invoice, differences in deals, freight, totals and receiving counts.
4. Confirm actual receipt and approved cost; optionally add rack assignment.
5. Commit accepted quantity, payable/payment and stock movement simultaneously.
6. Update order status, margin and shortage list automatically. Keep original file and row-level provenance for audit.

### Expiry and return recovery

1. Calculate return-by date from lot expiry and verified supplier terms. A supplier may require earlier return or reject loose stock.
2. Rank queue by approaching return deadline and recoverable value. Let staff find items by rack.
3. Confirm stock count and move lot quantities into quarantine. Prepare supplier return slip with original purchase reference.
4. Record dispatch and supplier acknowledgment. Track accepted, rejected and pending quantities.
5. Record credit note, replacement or write-off at actual settled value. Reconcile claim and payable separately.
6. Keep a traceable distinction between physical stock movement and supplier settlement.

### Reorder and shortages

Use a transparent starter rule and let the owner approve the output.

- Inventory position = saleable on hand + confirmed eligible incoming quantities − reserved/customer-required quantities.
- Reorder point = average daily unit demand × supplier lead days + safety stock.
- When inventory position is at or below the reorder point, propose the positive difference between the configured target stock level and inventory position, rounded to supplier pack multiple.
- Capture unmet demand separately because only counting recorded sales can understate stockouts. Exclude expired, recalled or otherwise unusable lots. Flag short-expiry exposure before increasing stock.
- Compare last deal, outstanding balance and supplier terms. A placed order updates inbound stock only when confirmed; receiving creates the stock.

### Example with calculation checks

Use fictional **Demo SKU A, 10 units per strip**. Receive 10 paid strips and 2 free strips at a total pre-tax acquisition cost of ₹600 (assuming no additional allocated charges). This creates 120 saleable base units at ₹5/unit effective cost. If MRP is ₹80/strip and a valid sale is 3 units at ₹8/unit including configured tax, the gross receipt is ₹24, stock becomes 117 units, and pre-tax gross profit uses net sales excluding output tax less ₹15 COGS (subject to accounting rounding policy). Tax treatment for promotional quantities must follow the verified supplier invoice and accountant policy.

A customer returns one of those units. The original bill permits only up to the remaining returnable quantity. Refund uses original financial values, and the one unit is quarantined until disposition. If approved for return to saleable stock, available becomes 118 units. If disposed, available remains 117. Returns and cost reversals are reconciled to the original accounting entries.

## 6. Proposed POC screens

| Screen | Main content and primary action |
| --- | --- |
| Opening dashboard | Today totals and tasks needing attention, expiry returns, shortages, outstanding credits, open shift |
| Counter billing | Search/scanner, results with rack and stock, cart lot/unit/price, Rx verification, payment and print |
| Invoice history | Filters, line detail, reprint, original-linked return |
| Medicine catalogue | Variant editor, schedule, pack/unit conversion, identifiers, supplier alias mappings |
| Inventory | On-hand vs saleable, batches, lot expiry, rack, valuation, adjust/count and quarantine |
| Receive stock | Manual/structured import or incoming Android scan queue, invoice source preview, editable draft grid, reconciliation errors, post |
| Android invoice scanner (P0) | Pair by QR, capture/crop/recapture, local OCR progress, pending scans, transfer status and file export |
| Short book / purchase orders | Aggregated shortages, proposed quantities, supplier grouping, order status |
| Expiry & returns | Age buckets and return deadlines, value at risk, stock action and claim status |
| Customer requests & ledger | Order state, purchase history, dues and permitted contact details |
| Prescription workspace | Pharmacist review of Rx lines, restricted item statuses and register export |
| Supplier ledger | Bills, payment allocation, returns and credit/replacement claims |
| Daily close | Cash count, tender totals, pending payments, expenses and variance approval |
| Reports and settings | Sales, stock, profit, tax export, licences, printer, roles, backup and audit |

Prioritize practical interaction speed. Counter search gets keyboard focus, results indicate similar-name variants clearly, shortcuts support common actions, and the user can hold multiple carts. Owner dashboard alerts link directly to work that resolves the issue. Optimize the first mobile companion screen for invoice capture, pairing, local OCR progress and transfer. Owner summaries and stock counts can be extended later.

## 7. Data model and transactional integrity

| Entity | Important data |
| --- | --- |
| Store and user | Location, licence, GST profile, fiscal year, role assignments, pharmacist registration and device identity |
| Product variant | Internal SKU, brand, ingredients/strengths, dosage form, route, release, manufacturer, pack, allowed units, barcode, classification and source |
| Tax/price rule | HSN, tax regime/rate, effective period, price limits, change source |
| Supplier and product alias | Supplier code, product mapping, packaging, licence, tax ID, lead time, payment and return terms |
| Purchase order and receipt | Supplier, items, ordered/received/pending quantity, dates, source document, original totals |
| Lot / inventory balance | SKU, manufacturer's lot, expiry representation and interpreted date, receipt source, physical rack, MRP, landed unit cost, stock state |
| Stock movement | Lot, base-unit quantity change, movement type, from/to state, transaction and actor |
| Sale invoice and line | Series, date, customer/tax profile snapshot, sold lot, qty/units, unit rate, discounts, tax, COGS and final amounts |
| Payment and allocation | Mode, amount, state, reference, party, bill allocation, shift, refund/reversal link |
| Prescription and register entry | Patient/prescriber details as needed, issue date, linked drug and quantity, verification, restricted archive metadata |
| Sale return | Source line, quantity, reason, refund/credit and inventory disposition |
| Supplier claim and settlement | Lot/receipt, qty, expected value, dispatch, accepted qty, credit/replacement/rejection and linked ledger entries |
| Stock count | Expected/observed qty, variance, reason, actor and approval |
| Journal or operational ledger | References to sales, purchases, payments, returns, expenses, tax and balancing amounts |
| Audit event | Actor, timestamp, action, prior/new state or references, reason |
| Customer request | Requested variant, qty, permitted contact, reserve/fulfilment link and status |

Core invariants

- Every committed inventory change has a lot-specific movement and source event. Saleable balance cannot cross below zero.
- A batch code is not globally unique. Keep product/manufacturer identity and distinct receipt cost layers where required.
- Decimal currency arithmetic and integer base units wherever appropriate. Preserve exact pack ratios and historic tax/price snapshots.
- Committed invoices use immutable IDs, linked returns and reversible entries. Every sale, purchase or stock adjustment is idempotent and atomic.
- Stock reservations, actual physical lot selection, and commit-time locking prevent duplicate consumption. Expiry validation uses local business date and correct label precision.
- Stock, claims, dues and payment reports must reconcile to underlying records. A claim raised does not automatically imply a received credit.
- Every operation has timestamps, user IDs and store scoping. Backup and tested restore include encrypted attachment references.

### Offline-first Windows architecture proposal

The application must remain useful on a PC that has no working internet connection at installation, startup or during a full shop day. Use a single self-contained Windows installer. All executable dependencies, fonts, icons, approved base catalogue data, static UI resources and print templates are installed locally. Staff open a desktop shortcut and authenticate against local accounts. No remote authentication, mandatory online licence check, web-hosted assets, cloud-based calculation or automatic update is on the counter's critical path.

For the initial POC, build a native Windows desktop interface or a compact local application with an existing compatible Windows browser. Benchmark both candidates using actual stock searches, print and transaction workflows on the same low-end reference PC. A Windows desktop toolkit such as WinForms is a candidate for a responsive keyboard-first interface. A local web interface is attractive for later LAN access if it meets the memory and startup targets. Avoid bundling a second browser engine or heavyweight infrastructure without measured need. Select the supported runtime and version only after validating Windows versions and installer requirements on shop hardware.

Use an embedded transactional SQLite database on the physical host PC, with an append-only stock movement record and atomic financial/inventory transactions. SQLite WAL mode permits concurrent reading/writing on the same host, with one writer at a time. Keep the database and journals on the host's local filesystem. For any second counter, connect over a local authenticated application API to that same PC. A shared Windows-folder database or separate independently writable copies introduce unsafe coordination. [S12]

Use durable commit settings (including FULL synchronization if WAL is selected), indexed product/batch/invoice lookups, short transactions, bounded timeouts and appropriate checkpointing. Benchmark disk writes on an HDD as well as SSD. Use a current maintained SQLite package, including fixes relevant to selected mode. Do not trade acknowledged transaction durability for faster benchmark results. The database lives in a protected data directory independent of install binaries; attachments are stored privately with versioned references. Software upgrades do not overwrite business data.

| Deployment mode | What the chemist needs | Availability |
| --- | --- | --- |
| One PC (P0 baseline) | Windows PC + local printer/scanner, app and database on the same machine | All desktop core P0 workflows run offline, no LAN needed. Android scanning can send files through USB import. |
| One PC + Android phone (P0 scanner) | Existing local router/Wi-Fi, compatible hotspot connection, or USB file transfer | Phone OCR runs offline and transfers source/recognized text locally, with Windows review and posting. |
| Multiple counters in one shop (optional POC extension) | Existing main PC + other PCs on LAN, one authoritative database | WAN can be absent, but other counters must reach host |
| Optional connected mode (P1/P2) | Internet only for approved integrations and remote owner access | External work resumes when connectivity returns, local operations continue |

The app can run without internet, but physical UPI/card network settlement, supplier live stock, outgoing messaging and statutory online filing still require appropriate external access. Record cash and manual credit locally; for online tender, record the amount and reference and leave reconciliation pending until authorized confirmation. Simulate external supplier/payment connectors using clearly marked fixtures.

### Windows test environments

Use GitHub Actions Windows x64 CI for routine automated Windows compatibility,
package smoke testing and applicable integration/UI tests. Keep the local ARM
guest stopped following the reported Mac restart; any interactive guest session
requires explicit owner authorization. See the [Windows testing runbook](docs/agent-ops/WINDOWS-TESTING.md).
Measure baseline performance, offline installation and physical peripheral
acceptance on representative Windows x64 shop hardware. The existing Android
real-device acceptance criteria also apply. The test environment decision
preserves all product requirements and definitions of done.

### Minimum hardware and performance budget

These are proposed engineering and benchmark targets, not observations about the hardware distribution of Indian chemists. Validate at shops before committing production support.

| Dimension | Baseline target | Stretch/validation |
| --- | --- | --- |
| Processor | Older Intel Core i3-class or equivalent dual-core x64 PC | Low-end Celeron/Pentium-class devices observed in shops |
| Memory | 4 GB total RAM including Windows and normal background processes | Test 2 GB with a lightweight UI if actual shops need it; support decision follows measurement |
| OS | Windows 11 where supported; Windows 10 22H2 x64 compatibility evaluation on appropriately secured legacy PCs | Inventory Windows 7/8.1 and 32-bit prevalence; assess runtime and security feasibility before promising support |
| Storage | HDD or SSD, 10 GB free starting space, configurable attachment limits and backup location | Test slow HDD, degraded drive and nearly full partition; SSD is a performance improvement |
| Display | 1366×768; essential checkout works at 1024×768 including Windows scaling | 100% and 125% DPI tests with keyboard navigation |
| Peripherals | USB keyboard-wedge barcode scanner, ordinary Windows printer drivers and 58/80 mm thermal receipts; A4 | Dot-matrix, billing scale, drawer, locale-specific printing if observed |
| Installer | Target ≤150 MB offline installer (including runtime if needed) | Test clean install from copied file, non-technical setup and no internet |
| Application memory | Target ≤400 MB steady-state total application/process memory on reference PC | ≤600 MB peak during supported imports/reports; measure UI + backend together, excluding Windows itself |
| Startup | Billing ready ≤5 s warm, ≤15 s cold on baseline HDD | Measure cold boot separately from application startup |
| Search | P95 ≤200 ms for indexed product/batch search | 25,000 SKUs, 50,000 lots and 100,000 historical invoice records |
| Billing save | P95 ≤1 s for durable commit of ordinary 3–10 line bill, receipt output initiated separately | Hardware tests include HDD flush latency, repeated posting and simultaneous stock checks |
| Reporting | Daily dashboard ≤2 s and common dated reports ≤5 s | Large exports execute in bounded batches with visible progress, minimize checkout contention |
| Network | Zero internet calls needed for critical operation | Seven-day offline simulation with repeated restarts and optional integrations unavailable |

Windows 10 general support ended on October 14, 2025. Microsoft's Extended Security Updates program offers eligible Windows 10 22H2 devices a path to continued security updates. Evaluate legacy compatibility while using an appropriately secured supported/serviced operating system for real patient data. An older operating system may need a separate product support decision. [S13]

Performance design choices include lightweight forms, indexed/paginated search, no remote images/fonts, no always-running AI processes, bounded thumbnail/image decode, efficient reports, and low-priority import/backup processing. Use deterministic local rules for expiry, reorder, tax and totals. PDF/image extraction may be an optional background job, with manual entry and offline CSV/XLSX imports available at all times. Benchmark before shipping local OCR or machine-learning models on weak PCs.

### Offline capability matrix

| Workflow | Without internet | External-service dependency |
| --- | --- | --- |
| Login, products, barcode and rack lookup | Fully local | Optional approved catalogue update package |
| Billing, stock decrement, taxes and receipt | Fully local using verified cached configuration | Live e-invoicing submission only where applicable |
| Cash and credit | Fully local | None |
| UPI/card | Record pending or documented manual confirmation | Actual online payment authorization/settlement and automatic verification |
| Purchases and supplier invoices | Manual entry, spreadsheet import, bundled Android OCR and local transfer on supported layouts | Fetching remote supplier files and connected supplier APIs; optional desktop/remote OCR varies by source |
| Reorder and digital shortage list | Calculate, review, save, print and export locally | Sending order to distributor or live stock checks |
| Expiry, returns and credits | Fully local including queue, status and settlements | Distributor communications and online credit confirmation where used |
| Prescription | Secure local capture, pharmacist verification, register exports | Optional connected OCR or remote e-prescription services |
| Daily close, accounts and reports | Fully local | Automatic bank feed and online GST filing |
| Customer reminders | Local due list | Actual message delivery |
| Backup and restore | Local and external removable storage | Optional encrypted cloud copy |
| App/catalogue updates | Validated offline package import | Downloading refreshed source packages elsewhere |

Show explicit integration states (unavailable, pending, confirmed, failed). When remote requests are selected for automatic retry later, persist a local outbox, require idempotency identifiers and record acknowledgement. Do not delay finalizing local cash/credit documents to await network.

### Offline purchase invoice OCR feasibility and design

Printed distributor invoices are a strong candidate for offline automation. The primary POC photo-scanning route runs recognition on Android and sends the result to the desktop for review. For a desktop fallback evaluate lightweight text extraction and CPU-only OCR such as Tesseract 5 with the English tessdata_fast model installed locally on the 4 GB reference PC. Official Tesseract documentation recommends its fast model for everyday recognition, and identifies table layout analysis as a limitation that needs explicit segmentation. [S14, S15] No discrete GPU or generative model is required for this design. Verify the packaged Windows dependencies and actual speed/memory through a reference-machine benchmark before committing a supported minimum.

Use the following local processing paths.

| Input | Processing | Expected difficulty |
| --- | --- | --- |
| CSV/XLSX distributor export | Structured parser with supplier column/alias map | Lowest |
| Digitally generated PDF with text layer | Extract positioned text and rows directly, using supplier layout rules | Low to medium |
| Scanned printed invoice / image-only PDF | Render one page at a time, preprocess image, CPU OCR and grid/column segmentation | Medium |
| Phone photo of printed bill | Crop page, perspective/rotation correction, contrast normalization, OCR and column extraction | Medium to high, dependent on photo quality |
| Faded dot-matrix, crumpled or blurred print | Try preprocessing and localized retry, request clearer scan or manual correction | High |

Pipeline: identify input → detect supplier/layout → extract direct text or local OCR → identify rows and headers → normalize dates and numerics without guessing → map supplier codes/medicine variants with approved aliases → validate invoice totals and actual quantities → show original image and editable extracted draft → owner/operator confirms → existing purchase posting workflow.

Capture supplier name, GSTIN and invoice date/number; for each line capture medicine identity, pack size, batch, expiry, billed/free quantity, purchase rate, MRP, discounts, tax, HSN and amount. Include invoice-level totals/round-off. Store source document, page/coordinates or other source evidence, extracted value, confidence/warning and reviewed value. Treat low confidence, missing cells, ambiguous strength/pack, invalid dates, duplicate invoice or inconsistent totals as exceptions. A total matching by coincidence cannot validate a wrong batch or expiry.

Create 2–3 common fixed distributor-format profiles first and collect at least 30–50 de-identified sample invoices from several suppliers including text PDFs, scans and mobile photos. Once user-approved mappings are recorded, reuse them for repeat bills. New or changing layouts require a reviewable template update; unrecognized documents can use manual entry or imported spreadsheets.

Performance and user experience:
- Run OCR only when requested, in a single low-priority background worker with one active page at a time. Limit render resolution, image dimensions, processing threads and queued work; release image buffers after each page. Avoid a resident model or heavyweight inference stack.
- Let staff continue billing and other work while extraction runs. Give progress, cancellation, safe retry, pause during counter contention and resumable raw document storage. Never post stock until the user approves all critical fields.
- Initial benchmark targets for clean printed invoices are OCR draft ≤30 seconds per page on a baseline 4 GB HDD PC, total application + worker memory ≤600 MB peak if achievable, and ongoing search/bill-save performance near section 7 targets during extraction. These are provisional engineering goals with no real Windows measurements yet.
- Measure raw exact-match accuracy separately for medicine ID, batch, expiry, quantities, amounts and tax. Start with a proposed ≥95% critical-field exact-match target on held-out clean supported layouts, all exceptions surfaced and 100% verified critical fields and invoice reconciliation before posting. Track review time and end-to-end time saved vs manual entry. Challenging scans should be scored separately.
- First POC foundation includes an OCR feasibility experiment on reference hardware and representative Android phones. The P0 delivery target is phone OCR for supported printed supplier layouts with correct review and responsive desktop checkout. Desktop OCR/PDF extraction is a P1 fallback. Keep spreadsheet/manual input available from installation. Advanced handwriting and generic arbitrary layout extraction remain additional work.

Handwritten prescriptions need a different evaluation and review workflow because recognition accuracy and medically correct identification are critical. Optional cloud OCR for difficult documents can be evaluated separately with explicit authorization and appropriate handling of sensitive information.

### Android phone as an offline invoice scanner

A smartphone can perform the image capture, preprocessing and text recognition instead of using the shop PC's CPU for these steps. This is the primary photo capture route for the POC because the phone can be used while a customer is being billed on a weaker PC. Some phones may be considerably faster than old computers, but the distribution of devices and actual latency must be measured in field research.

Use a small Android companion app, initially targeting Android phones observed in pilot shops. Google ML Kit Text Recognition v2 is a candidate for local Android OCR. Bundle the Latin-script model in the app and add the Devanagari model if supported bills need it. The bundled model is available immediately without an initial network model download. The API returns positioned text at several granularities including lines and elements, with confidence information where available. [S16, S17] Use the Windows application for supplier/table rules, catalogue mapping, financial validation, review and stock posting. This preserves one source of truth.

| Step | Phone | Windows |
| --- | --- | --- |
| Pair | Scan a short-lived QR pairing code from the intended shop PC and approve device | Issue authenticated pairing with shop identity |
| Capture | Photograph printed invoice, crop/rotate, detect poor focus or glare and recapture | Continue normal billing |
| Extract | Run bundled on-device OCR on cropped page, collect original image, word/line positions and confidence when supplied | No OCR computation required for a phone-scanned bill |
| Transfer | Send source photo and versioned structured OCR observations using stable unique scan ID over the local network | Validate store/device and payload, store once and acknowledge receipt |
| Review | Show received/pending status | Resolve supplier, segment rows/columns, map medicine aliases/pack, check batch/expiry/qty/price and review source |
| Post | No direct inventory posting | Authorized staff approve existing standard purchase transaction |

The phone and PC can connect through an existing local Wi-Fi router (including when broadband is down), or a phone hotspot with cellular data switched off if the PC has Wi-Fi support. Some wired-only PCs need access through the local router, a Wi-Fi adapter or USB transfer. If LAN is unavailable, export a versioned invoice package with photo, positioned OCR observations and scan ID for local file import using USB. The phone can keep encrypted app-private pending scans until the PC is reachable. Repeated delivery or re-import must produce the same draft, not duplicate purchases. The PC remains usable while a scan queues.

LAN transfers require short-lived authenticated pairing, protected transport with identity verification, per-device revocation and store scoping. Keep scans private, avoid requiring camera gallery cloud sync, minimize retention on the phone after successful acknowledged transfer, and show retry/review states. Validate package schema, image dimensions and size, source checksum and scan ID before import; all data and financial calculations remain subject to Windows-side approval. No external cloud OCR or public network service is necessary for this workflow.

Feasibility spike: compare the same invoices on several representative budget Android phones and the 4 GB Windows reference PC. Photograph real de-identified samples with different lighting, dot-matrix print and long invoices. Target a clean single-page capture-to-OCR result in 3–10 seconds on representative phones, with image quality and field accuracy targets evaluated separately. These are hypotheses rather than measured performance. Test airplane mode with local Wi-Fi active, phone hotspot without mobile data, loss of connectivity during transfer, duplicated scan IDs, revocation, queue recovery and local file import. Include all review time when comparing against manual entry. Use the benchmark to refine supported phone and invoice layouts. Deliver the P0 phone scanner alongside manual/structured spreadsheet input; keep PC OCR and PDF extraction as a P1 fallback.

### Reliability, backup and upgrades

- A finalized bill must have committed all required stock, tax and payment/receivable entries before printing. Printer failure permits reprint with the original number.
- On startup following forced shutdown, recover committed transactions and surface an uncommitted draft as a draft where safe. Test interruption during stock receipt, sale posting, return and backup.
- Generate consistent backups using SQLite-supported snapshot/backup features and include necessary private attachments, configuration and metadata. Copy the completed encrypted archive to an external drive or owner-selected destination. Keep multiple dated generations, monitor failures and test restoration on another PC. Disk failure protection requires a backup on a different physical device.
- Default backup cadence: at least at daily close, with an hourly snapshot while open when performance and destination availability allow. Proposed recovery target ≤1 business-day data loss from physical disk failure (≤1 hour when hourly external backups succeed) and restoration within 30 minutes on reference hardware. A committed local database should preserve transactions across ordinary process/power interruptions subject to storage hardware integrity.
- Handle low disk space, read-only media, failed printer, unavailable external backup destination, damaged database, expired catalogue and incorrect system clock with precise recovery messages. Do not silently reset a store or overwrite an existing database. Track data version and local time/date, flag significant clock changes and apply regulated-product/data freshness policies where needed.
- Application packages and catalogue updates should be signed/validated, applied by authorized users with a backup and migration check. Keep billing available when an optional update is pending. Enable secure offline account recovery for the owner.
- Run as a standard Windows user after setup. Keep the local API bound to loopback for a standalone shop. Enable authenticated LAN access only when explicitly configured with protected device access and transport. Expose no public service by default.


## 8. India-specific dispensing, tax and privacy requirements

These are engineering requirements derived from public sources. Before handling actual customers, a licensed pharmacist and tax professional must validate the applicable drug schedules, local licensing/inspection practices, tax configuration and mandated records.

| Area | Source-backed implication |
| --- | --- |
| Prescription-only drugs | Rule 65 includes prescription conditions for Schedule H, H1 and X. Require appropriate Rx gates, verified product classification, actual pharmacist involvement and auditable records. [S7, S8] |
| H1 register | Generate separate records at supply with required patient, prescriber, drug and quantity information, preserving them for the required three-year period. Verify the format and electronic-register acceptance with the licensing authority. [S7] |
| Schedule X and specially controlled drugs | Schedule X has additional prescription and retention obligations. The initial POC explicitly blocks unsupported controlled-drug transactions. If the pilot handles them, scope and validate the required separate workflow including licence and NDPS applicability. [S7] |
| Substitution | Composition lookup can assist a pharmacist in identifying references. PCI regulations require the prescribing medical practitioner's consent for prescription substitution. Capture authorization. No automatic therapeutic switch based on margin, OCR or same salt alone. [S8] |
| Pharmacy incentives | PCI's ethics provisions address referral remuneration and fee-sharing. Avoid doctor/referral commission functionality in this product scope and review any commercial incentive scheme for compliance. [S8] |
| GST documents | Support serial numbering, supplier/recipient fields when applicable, item description, HSN, qty/unit, discounts, applicable tax split and reference-linked notes. Tax rates and registration types must be configurable and dated. [S9] |
| E-invoicing | Turnover and transaction type determine applicability. The GSTN guide identifies the ₹5 crore threshold from August 2023 and notified transactions. Store a configurable applicability flag and validate current notifications before live B2B filing. [S10] |
| Privacy | India's DPDP Rules, 2025 use phased commencement. Design for data minimization, notice, appropriate access/authorization, security, documented retention, correction requests and deletion consistent with mandatory recordkeeping. Verify effective dates and obligations before live pilot. [S11] |
| Price and drug master | Apply verified MRP/price ceilings, classification, restrictions and storage guidance using appropriately sourced data. Validate NPPA and CDSCO notices, including changes after consolidated rules, before using real catalogue entries. |

## 9. Explicit POC feature boundaries

The planned POC comprises P0 modules in the backlog, with selected P1 automation depending on pilot evidence.

The connected core includes Android printed-invoice capture, offline OCR, secure local transfer and desktop-side review. Early extensions after the core are desktop PDF/OCR intake, prescription draft extraction, consented reminders and an owner mobile view. OCR confidence is field-specific and human review is mandatory for stock and medicine identification. Start with a small number of reproducible invoice layouts and capture ground truth.

Later product areas include full statutory filing, connected banking, automated payments, live distributor network, full accounting ERP, multiple outlets/warehouse, wholesale, consumer e-commerce and delivery integrations. An independently licensed drug catalogue is necessary for large-scale production selection and should include ongoing classification and price updates. Avoid depending on competitors' proprietary product databases or unsupported APIs.

## 10. Demo and acceptance scenarios

| # | Scenario | Required outcome |
| --- | --- | --- |
| 1 | Receive imported supplier invoice with 10+2 scheme, mixed tax lines and varying expiry. | Mapped valid purchase, exact amounts and stock, new payable, source retained. |
| 2 | Re-upload the same invoice, then upload one with an ambiguous strength and incorrect total. | Duplicate blocked, mismatches queued, no unintended stock changes. |
| 2a | Photograph a supported printed purchase bill on Android with mobile data/internet disabled. Pair to Windows, transfer, map and verify. | On-device OCR runs without model download, source image and positioned text arrive as a draft; Windows continues checkout; approved stock and payable reconcile. |
| 2b | Disconnect the LAN while sending, reconnect and retry; also import the same scan package over USB. | Pending scan survives interruption, the correct PC acknowledges receipt, one draft per scan ID is preserved, and duplicate purchase posting is prevented. |
| 2c | Capture a blurred/glare-heavy document and an unrecognized supplier layout. | Recapture/manual review offered; unreadable or ambiguous batches, expiry and quantities are flagged, no unverified posting. |
| 3 | Search and sell 3 loose units plus one strip from a second batch. | Exact unit conversion, physical lot confirmed, correct remaining inventory and invoice amounts. |
| 4 | Search for similar-looking products of different strengths. | Distinct variants, explicit choice, no automatic wrong-product selection. |
| 5 | Attempt sale of expired, recalled, quarantined and zero-stock lots. | Each blocked. Permitted alternative stock location can be shown. |
| 6 | Attempt H/H1 and unsupported controlled-product transactions. | Rx gate, pharmacist verification and applicable register, unsupported category prevented. |
| 7 | Customer pays split cash/UPI with pending digital reference and receipt printer fails. | Correct tender status, successful recovery and one invoice only. |
| 8 | Return one unit from an existing partially returned bill. | Original linked refund, remaining returnable quantity enforced and stock quarantined. |
| 9 | Out-of-stock customer request and low-stock trigger generate purchase proposal. | Shortage captured, owner edits order, supplier order exported, partial receipt updates pending request. |
| 10 | Supplier return initiated 60 days before expiry and partially credited. | Quarantine/dispatch updates inventory, partial claim settlement and correct payable remaining. |
| 11 | Physical count mismatch and owner-authorized adjustment. | Reason, traceable movement and updated stock valuation. |
| 12 | Two terminals attempt to sell final available unit at once. | One committed sale, other receives stock conflict and can revise cart. |
| 13 | Install from a local file on a reference Windows PC without internet, perform full business workflow and restart offline. | Local login, search, purchase, Rx checks, sale, print, return, reorder and close all work. Transactions survive restart. |
| 13a | Run the seven-day offline simulation, reconnect internet midway through other pending integration jobs. | Local sale and stock remain complete. External jobs reconcile without duplicates. |
| 13b | Simulate abrupt interruption during sale, inward receipt and daily close. | Store resumes with committed transaction state consistent; no partial stock/ledger changes or duplicated invoice. |
| 13c | Stress test on 4 GB reference PC with large history, normal Windows background processes, and slow HDD. | Meets section 7 startup, RAM, search and bill-save P95 targets, with responsive keyboard interactions. |
| 13d | Disconnect scanner/printer, simulate full disk, unavailable backup drive and corrupted update package. | No false success, safe recoverable states and reprint of original invoice after hardware returns. |
| 14 | Close shop with cash variance, refunds, expenses and pending UPI. | Separate expected/actual cash, documented variance and mode totals. |
| 15 | Accountant exports sales and purchase tax records and owner restores backup. | Figures reconcile to source documents and restore test recovers the committed workflow. |

All monetary and inventory acceptance tests use synthetic data and predetermined expected answers. Verify a complete end-to-end scenario with a pharmacist, shop owner and counter operator.

## 11. Measure whether we solve the majority of work

Build a baseline from observed time, counts and error rates rather than using feature count or vendor claims.

| Measure | Definition | Proposed POC target |
| --- | --- | --- |
| Routine workflow coverage | Observed common transaction types completed in POC / observed common types, weighted by frequency | ≥80% |
| Staff administrative time saved | (Baseline admin minutes − POC admin minutes) / baseline admin minutes across comparable workload | 30–50% reduction |
| Median bill time | Start of confirmed request to successful bill/payment recording, include normal prescription verification where applicable | ≤30 seconds for a 3-line routine, non-Rx test bill, then compare real median |
| Purchase processing | Staff time from receiving invoice to approved stock entry for comparable line counts | ≥60% less for supported structured invoice formats; compare mobile OCR end-to-end review time separately |
| Android OCR processing | Time from clean single-page capture to on-device positioned text output | 3–10 seconds proposed, verify on representative budget Android devices |
| Android transfer reliability | Paired scan transfers with network interruptions and retries that result in a unique verified draft | 100% success in controlled retry tests; zero duplicate draft/commit |
| Stock match | Sampled physical lot/base-unit counts matching system / all sampled lot counts | ≥98% pilot target |
| Expiry preparation | Staff minutes to produce an actionable supplier return list | ≥50% less than baseline |
| Expiry risk and recovery | At-risk cost value within return window, supplier claim value and actually recovered credits | Track baseline and change, no guaranteed savings |
| Stockout capture | Identified shortage requests recorded / observed shortages | ≥90% |
| Closing time | Minutes to prepare daily cash/tender reconciliation and variance explanation | ≤10 minutes target |
| Critical correctness | Synthetic test cases for expired stock, Rx gates, concurrency, duplicate and tax/stock reconciliation | 100% pass before pilot |
| Offline availability | P0 workflow tests with WAN disconnected from clean install to shop closing, repeated restart, seven simulated days | 100% of locally supported workflows |
| Low-end performance | Memory, P95 search and durable bill-save time on baseline 4 GB HDD reference machine | ≤400 MB steady application footprint, ≤200 ms search and ≤1 s durable bill save as targets |
| Recovery | Successful restore on clean machine from external backup with reconciled records | ≤30 minutes on target test hardware |
| Usability and adoption | Staff completion of five frequent tasks with no assistance after orientation | ≥80%, measure per role |
| Import accuracy | Critical-field error rate before and after manual review, rejected/unknown rows and repeat-import correctness | 100% of accepted fixture fields verified before posting |

Record exceptions, median and P90 timings, and weekly qualitative feedback. Use realistic comparison workload and avoid recording identifiable medical details during research.

## 12. Primary research plan — requirement discovery in shops

### Sample and method

Recruit 8–12 chemists, where possible across a neighborhood independent chemist, near-hospital high-volume shop, smaller town/rural shop, a shop using existing ERP and one using paper/Excel. Interview owner, registered pharmacist, cashier/assistant and the accountant. Interview two or three distributors to understand actual invoice exports, ordering and return processes. Sampling is proposed and is not representative of the entire Indian market.

Observe at least two shops for a full business cycle (opening, rush hour, inward stock, closing), and capture a minimum 30 counter scenarios, 10 purchase invoices from different suppliers and several returns/claims with authorized anonymized documents. Ask for a walkthrough of current software with the shop's permission. Obtain consent and use de-identified or synthetic patient data for any artifacts.

### Interview prompts

| Audience | Questions and evidence to collect |
| --- | --- |
| Owner | What Windows version/architecture, CPU, RAM, storage type/free space, peripherals, and UPS are actually used? Which staff have an Android or iOS smartphone with a suitable camera, and are they willing to use a local scanner app? Estimate internet and electricity interruptions. Who installs updates and where are backups kept? Which daily tasks consume the most time? Which recurring losses are largest? How do you verify staff billing, purchases and margins? Show the last expiry return and supplier credit. Which reports do you actually use? What software do you pay for and what blocks switching? |
| Pharmacist | How do you process handwritten vs digital Rx? Which classes require extra records? What happens if the exact brand or strength is missing? When can a partial strip be sold? How do you check dispensing, returns, cold storage and recalls? Which register formats do inspectors request? |
| Counter assistant | Walk through a normal and a rush-hour bill. How do you find similar medicine names and racks? What if barcode fails, price differs, medicine is unavailable or a UPI payment is pending? Which tasks require calling the owner? |
| Purchase/stock staff | How many deliveries and invoice lines are typical? Which suppliers send structured data? How do item codes, batch, pack, free quantity, MRP and tax appear? How do you handle duplicates, misdelivery, damage, scheme differences, partial receipt and stock counts? |
| Distributor | How are orders received? Which export formats are available? Do prices/stock update live? What are company-specific credit and expiry windows? When does an expiry claim settle by credit/replacement? |
| Accountant | Which documents, line fields and export formats are needed? How are GST changes, returns, credit notes, inventory valuation and settlement handled? Which GST/e-invoicing provisions apply to the sample shop? |

### Field observation sheet

For each anonymized event capture date/time, role, task, current tool, inputs, steps, duration, re-entry points, interruptions, error/rework, approval need, outcome and frequency per day/week/month. For suggested features, capture willingness to use, required speed, workarounds, data source, constraint, measurable impact and representative exception.

### Scoring after discovery

Score pain points by **frequency (1–5), minutes/cost per occurrence (1–5), business impact (1–5), evidence strength (1–5)** and estimated implementation effort (1–5). Separate mandatory legal and correctness gates from discretionary scores. Review top scores with owners, then adjust P0 feature selection based on actual savings and transaction coverage.

## 13. Build sequence and dependencies

| Stage | Deliverable | Completion gate |
| --- | --- | --- |
| Discovery | Requirements review with chemists, redacted invoice templates, regulatory/price and catalogue plan | Core workflow evidence and access to sample records |
| A. Foundation | Offline Windows installer, runtime and invoice OCR feasibility experiments, store/roles, master data, units, batch ledger and reference dataset | Install and start with no internet on 4 GB baseline, opening stock and traceability reconcile |
| B. Stock to cash | Manual/spreadsheet import, Android invoice scan and offline transfer, purchase review, POS, receipt, Rx gate, sales return, payment state | Full phone scan → transfer → reviewed purchase → sale → refund scenario passes with WAN disconnected |
| C. Inventory operations | Short book, reorder, counts, expiry quarantine, claims, supplier ledger and close | Return/credit and partial receipt scenarios reconcile |
| D. Usability and reporting | Owner dashboard, exports, keyboard route, local printer/backup, Windows performance, offline and crash tests, security/concurrency scenarios | All P0 acceptance gates pass with synthetic data on reference Windows hardware |
| E. Pilot and P1 | Trial at representative shops, expanded supplier templates, desktop PDF/OCR fallback, reminders, mobile read view | Baseline vs POC outcomes and field-roadmap revisions |

### Critical decisions to resolve

1. Which exact Windows versions, 32/64-bit systems, CPU, RAM, HDD/SSD, free disk and printers occur across shops? Which representative Android phones, cameras, OS versions and local transfer options are available? Is the common layout one standalone PC or several LAN terminals? How often is internet or power unavailable? Which minimum viable support and maintenance profile is justified by actual devices?
2. What are actual supplier invoice layouts, spreadsheet formats, preferred order channels and rights to integrate?
3. Which medically maintained source provides Indian branded variants, packs, schedules, current price guidance and updates with usable licensing?
4. What exact GST regime, state drug licences, prescription handling and inspection rules apply to pilot shops?
5. How are loose units identified after cutting strips, and which products may be split or returned?
6. Which expiry return windows and credit rules apply by supplier and manufacturer?
7. Who approves discounts, stock adjustments and customer returns, and where are staff identity checks needed?
8. Which reports and exports are required to coexist with current accounting tools?
9. What are real workflow volumes, pain points, willingness to switch and acceptance thresholds?

## 14. Sources and research limitations

| ID | Source (accessed 22 Dec 2026) | Evidence type |
| --- | --- | --- |
| S1 | [PKS ERP – Pharmacy Shop Software](https://www.pkserp.com/pharmacy-shop-software/) | Vendor feature page, metadata indicates last modification October 2021 |
| S2 | [Marg ERP – Chemist Software](https://margcompusoft.com/retail/chemist_software.html) | Vendor product page |
| S3 | [Gofrugal – Retail Pharmacy](https://www.gofrugal.com/retail/pharmacy-software/) and [batch/expiry help workflow](https://community.gofrugal.com/portal/en/kb/gofrugalretaileasy/inventory-management/physical-inventory/articles/batch-and-expiry) | Vendor and product documentation |
| S4 | [eVitalRx – Run Your Pharmacy Efficiently](https://www.evitalrx.in/products/run-your-pharmacy-efficiently/) and [pricing capability descriptions](https://www.evitalrx.in/pricing/) | Vendor product and plan pages |
| S5 | [Silveira and Barreto – Optimizing Inventory for Stocking-up Medical Drugs in Goa Pharma Retail Industry](https://www.sysrevpharm.org/articles/optimizing-inventory-for-stockingup-medical-drugs-in-the-goa-pharma-retail-industry-107989.html) | Local convenience-sample study |
| S6 | [Prabakaran et al. – Non-compliance with drug regulations among community pharmacies in Chennai](https://www.ijcmph.com/index.php/ijcmph/article/view/13533) | Small 2025 peer-reviewed pilot |
| S7 | [CDSCO – Drugs Rules listings and 2024 compilation](https://cdsco.gov.in/opencms/opencms/en/Acts-and-rules/Drugs-Rules/) and [earlier consolidated Rule 65 text](https://cdsco.gov.in/opencms/export/sites/CDSCO_WEB/Pdf-documents/acts_rules/2016DrugsandCosmeticsAct1940Rules1945.pdf#page=72) | Official authority, confirm latest amendments and state rules |
| S8 | [PCI – Pharmacy Practice Regulations, 2015](https://pci.nic.in/pdf/Pharmacy%20Practice%20Regulations.pdf#page=30) | Official professional regulation, see §§4.3, 9.1, 12 and 13 |
| S9 | [CBIC – Invoice, credit and debit note particulars](https://cbic-gst.gov.in/gst-invoice-rules.html) | Official tax guidance, verify current amendments |
| S10 | [GSTN – E-invoicing overview](https://tutorial.gst.gov.in/downloads/news/pamphlet_e_invoice_overview_updated_on_17_08_2023_approved_final.pdf) | Official guide and applicability overview |
| S11 | [MeitY – Digital Personal Data Protection Rules, 2025](https://www.meity.gov.in/static/uploads/2025/11/53450e6e5dc0bfa85ebd78686cadad39.pdf#page=24) | Gazette notification |
| S12 | [SQLite – Write-Ahead Logging](https://www.sqlite.org/wal.html) | Official database documentation, concurrency, durability and local filesystem requirements |
| S13 | [Microsoft – Windows 10 Extended Security Updates](https://learn.microsoft.com/en-us/windows/whats-new/extended-security-updates) | Official OS support and ESU documentation |
| S14 | [Tesseract – Language model data files](https://tesseract-ocr.github.io/tessdoc/Data-Files.html) | Official model selection and speed/accuracy tradeoffs |
| S15 | [Tesseract – Improving output quality](https://tesseract-ocr.github.io/tessdoc/ImproveQuality.html) | Official image preprocessing and table analysis guidance |
| S16 | [Google ML Kit – Android text recognition v2](https://developers.google.com/ml-kit/vision/text-recognition/v2/android) | Official Android bundled recognition model and image guidance |
| S17 | [Google ML Kit – Text recognition v2](https://developers.google.com/ml-kit/vision/text-recognition/v2) | Official script support and text geometry/confidence outputs |

Local Firecrawl retrieved PKS, Marg, eVitalRx, Gofrugal, CDSCO's catalogue and CBIC after retrying with corrected URLs and increased timeouts. During initial failures, the user authorized web search fallback, which supplied supplementary studies, product documentation and official regulatory excerpts. Competitor products have not been installed, trialed or benchmarked in shops. Primary fieldwork remains a planned research stage. Proposed features, priority labels, hardware profiles, dataset sizes and performance targets are working assumptions for a single-store Indian chemist and require verification before production. Local Firecrawl also retrieved official SQLite and Microsoft documentation on retry. No Windows benchmark or real hardware compatibility test has been conducted yet.
