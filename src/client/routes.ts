import type { IconName } from './components/Icons'

export interface ModuleDefinition {
  path: string
  navLabel: string
  title: string
  kicker: string
  icon: IconName
  permissions?: string[]
  summary: string
  requirements: string[]
  capabilities: string[]
  /**
   * True when this route is backed by a real operational screen. Routes left
   * at false render the honest "in delivery" module preview placeholder.
   */
  implemented?: boolean
}

export const MODULES: ModuleDefinition[] = [
  {
    path: '/billing',
    navLabel: 'Counter billing',
    title: 'Counter billing',
    kicker: 'POS-01 – POS-10 · RX-02',
    icon: 'billing',
    permissions: ['sale.create'],
    implemented: true,
    summary: 'A focused counter workspace for searching medicines, confirming the physical lot, clearing prescription gates and taking payment.',
    requirements: ['POS-01', 'POS-03', 'POS-04', 'POS-06', 'POS-07', 'RX-02'],
    capabilities: [
      'Keyboard-first search by name, strength, barcode or rack with explicit variant choices',
      'FEFO lot suggestions, physical lot confirmation and split allocations',
      'Prescription verification gate with H1 register capture at commit',
      'Split cash, UPI, card and credit tenders with an idempotent invoice and printable receipt',
    ],
  },
  {
    path: '/invoices',
    navLabel: 'Invoices & returns',
    title: 'Invoices & returns',
    kicker: 'POS-07 – POS-10',
    icon: 'invoices',
    permissions: ['sale.reprint', 'report.financial', 'rx.read'],
    implemented: true,
    summary: 'Search immutable invoices, reprint an original receipt, and reverse a sale only through linked, auditable records.',
    requirements: ['POS-08', 'POS-09', 'POS-10'],
    capabilities: [
      'Filter by invoice number, date, customer or operator with line and lot detail',
      'Reprint the original invoice without touching stock or totals',
      'Invoice-linked partial returns with exact proportional tax, discount and COGS reversal',
      'Pharmacist-approved disposition of returned medicine from quarantine',
    ],
  },
  {
    path: '/catalogue',
    navLabel: 'Medicine catalogue',
    title: 'Medicine catalogue',
    kicker: 'MD-01 – MD-04 · SYS-11',
    icon: 'catalogue',
    permissions: ['catalog.read'],
    implemented: true,
    summary: 'One record per saleable variant: strength, dosage form, pack hierarchy, identifiers, classification and supplier aliases.',
    requirements: ['MD-01', 'MD-02', 'MD-03', 'MD-04', 'SYS-11'],
    capabilities: [
      'Distinct SKUs for different strengths, forms and pack sizes',
      'Effective-dated HSN, GST, schedule and storage classification with provenance',
      'Exact pack-to-base conversions with non-splittable products kept whole',
      'Indexed search that leads with exact identifiers and keeps look-alikes explicit',
    ],
  },
  {
    path: '/catalogue-provenance',
    navLabel: 'Catalogue sources',
    title: 'Catalogue sources & versions',
    kicker: 'MD-05',
    icon: 'shield',
    permissions: ['catalog.read'],
    implemented: true,
    summary: 'Every critical medicine and classification attribute with its source, version and verification; a reviewer queue for unverified or disputed rows; immutable version history with diffs and rollback.',
    requirements: ['MD-05'],
    capabilities: [
      'Per-field source, reference, version and verification date for critical catalogue attributes',
      'Versioned authorised source feed and Ed25519-signed offline catalogue package imports with rejected rows retained',
      'Reviewer queue: unverified restrictions are never silently approved as OTC; verified corrections are effective-dated and audited',
      'Immutable product/classification snapshots, field-level diffs and versioned rollback without rewriting prior sales',
    ],
  },
  {
    path: '/inventory',
    navLabel: 'Inventory & lots',
    title: 'Inventory & lots',
    kicker: 'INV-01 – INV-06',
    icon: 'inventory',
    permissions: ['inventory.read'],
    implemented: true,
    summary: 'An append-only, batch-level stock ledger: every unit is traceable from receipt to sale, return or disposal.',
    requirements: ['INV-01', 'INV-02', 'INV-03', 'INV-04', 'INV-05', 'INV-06'],
    capabilities: [
      'Per-lot saleable, reserved, quarantined, returned and recalled quantities',
      'Expiry-aware FEFO eligibility with hard commit-time gates',
      'Rack locations visible during lookup and picking',
      'Cycle counts, approvals, recall trace-back and quarantine actions with full audit',
    ],
  },
  {
    path: '/cold-chain',
    navLabel: 'Cold chain',
    title: 'Cold chain & temperature',
    kicker: 'INV-08',
    icon: 'thermometer',
    permissions: ['inventory.read'],
    implemented: true,
    summary: 'Log fridge and room temperatures against approved limits, quarantine affected lots when a reading is out of range, and keep the pharmacist review and disposition history.',
    requirements: ['INV-08'],
    capabilities: [
      'Configured storage locations with approved temperature ranges and storage classes',
      'Manual readings and bulk sensor-import logs with sensor, operator, timestamp and limit snapshots',
      'Out-of-range excursions quarantine affected saleable lots and await pharmacist assessment',
      'Per-lot release, disposal or supplier-return disposition with dated action-owner and reason history',
    ],
  },
  {
    path: '/labels',
    navLabel: 'Labels & barcodes',
    title: 'Labels & barcodes',
    kicker: 'INV-07',
    icon: 'barcode',
    permissions: ['inventory.read'],
    implemented: true,
    summary: 'Generate internal SKU and batch/lot labels with QR or Code 39 codes, preview label sheets, print or reprint locally, and resolve a scanned label back to the correct product or exact lot.',
    requirements: ['INV-07'],
    capabilities: [
      'Internal PSKU-/PLOT- label codes and canonical QR payloads, separate from manufacturer barcodes',
      'SKU shelf labels (name, pack, SKU, rack) and lot labels (batch, expiry, MRP, rack, SKU)',
      'Four templates and sizes, single-label/roll or A4 sheet grids with live preview',
      'Local browser printing, audited print/reprint history and safe scan resolution with lot confirmation',
    ],
  },
  {
    path: '/receiving',
    navLabel: 'Receive stock',
    title: 'Receive stock',
    kicker: 'PUR-01 – PUR-07 · PUR-12',
    icon: 'receiving',
    permissions: ['purchase.read'],
    summary: 'Turn a distributor bill into a validated purchase draft — manual entry, spreadsheet import or reviewed Android scan.',
    requirements: ['PUR-02', 'PUR-03', 'PUR-04', 'PUR-05', 'PUR-07', 'PUR-12'],
    capabilities: [
      'Supplier invoice header, scheme quantities, batch, expiry, rate and tax reconciliation',
      'Row-level validation, duplicate-invoice blocks and physical receipt checks',
      'Offline CSV/XLSX preview with supplier code mappings and source row evidence',
      'Atomic posting of accepted lots, stock movements and supplier payable',
    ],
  },
  {
    path: '/scanner',
    navLabel: 'Invoice scanner',
    title: 'Android invoice scanner',
    kicker: 'PUR-10 – PUR-12',
    icon: 'scanner',
    permissions: ['device.manage', 'ocr.review'],
    summary: 'Pair a shop Android phone, collect offline OCR packages and review the original page beside the extracted fields.',
    requirements: ['PUR-10', 'PUR-11', 'PUR-12'],
    capabilities: [
      'Short-lived QR pairing with per-device revoke',
      'Original image plus positioned OCR text stored as a private scan package',
      'Deduplicated intake over local Wi-Fi or USB file import',
      'Human review of every critical field before any stock is posted',
    ],
  },
  {
    path: '/reorder',
    navLabel: 'Short book & orders',
    title: 'Short book & purchase orders',
    kicker: 'ORD-01 – ORD-04',
    icon: 'reorder',
    permissions: ['shortage.manage', 'reorder.manage', 'purchase_order.manage'],
    implemented: true,
    summary: 'Capture unmet demand, explain every reorder proposal, and turn it into supplier-grouped purchase orders.',
    requirements: ['ORD-01', 'ORD-02', 'ORD-03', 'ORD-04'],
    capabilities: [
      'Digital shortage book aggregating counter, manual and low-stock requests',
      'Transparent reorder points built from demand, lead time, safety stock and confirmed inbound',
      'Supplier-grouped draft orders with pack multiples and editable quantities',
      'Order lifecycle from placed to partial receipt, with local exports',
    ],
  },
  {
    path: '/expiry',
    navLabel: 'Expiry & claims',
    title: 'Expiry & supplier returns',
    kicker: 'EXP-01 – EXP-04',
    icon: 'expiry',
    permissions: ['expiry.read'],
    implemented: true,
    summary: 'See value at risk before it is lost, quarantine eligible stock and chase every supplier claim to settlement.',
    requirements: ['EXP-01', 'EXP-02', 'EXP-03', 'EXP-04'],
    capabilities: [
      '30/60/90-day and expired queues with supplier return deadlines and cost value',
      'Quarantine and supplier return slips linked to the original purchase and lot',
      'Partial acknowledgement, rejection, credit note and replacement tracking',
      'Claim settlement reconciled separately from physical stock movement',
    ],
  },
  {
    path: '/print',
    navLabel: 'Printing & scanner',
    title: 'Printing & scanner',
    kicker: 'SYS-12 · #82',
    icon: 'scanner',
    permissions: ['print.use', 'print.manage', 'catalog.read'],
    implemented: true,
    summary: 'Configure printer/paper templates for 58/80 mm receipts, A4/PDF and stockist 10×12 / 10×6 invoice, challan, order and collection-statement formats; preview at physical millimetres, print/reprint originals and test a keyboard-wedge scanner.',
    requirements: ['SYS-12', 'POS-07', 'STK-01', 'STK-02'],
    capabilities: [
      'Saved printer/paper/layout profiles: paper size, copies, margins, ordered columns and print options per document type',
      'Physical-mm preview with 10 mm scale for 58 mm, 80 mm, A4/PDF and stockist 10×12 / 10×6 formats',
      'Print attempt history with honest browser-dialog limits, staff confirmation and idempotent reprint of the original snapshot (no new sale, stock, tax or ledger posting)',
      'Keyboard-wedge scanner input with exact barcode match, shared-barcode choice, internal label resolution and unknown-code recovery with name search',
    ],
  },
  {
    path: '/customers',
    navLabel: 'Customers & requests',
    title: 'Customers & requests',
    kicker: 'CRM-01 – CRM-02 · FIN-02',
    icon: 'customers',
    permissions: ['customer.read'],
    implemented: true,
    summary: 'Minimal customer profiles, credit balances and a request queue that follows every shortage through to fulfilment.',
    requirements: ['CRM-01', 'CRM-02', 'FIN-02'],
    capabilities: [
      'Search by approved identifiers without exposing unnecessary clinical history',
      'Customer request tracking from waiting to ready and completed',
      'Bill-wise outstanding balance with partial receipts and credit allocations',
      'Role-scoped views so counter staff cannot export protected prescription records',
    ],
  },
  {
    path: '/offers',
    navLabel: 'Offers & quotes',
    title: 'Offers & quotations',
    kicker: 'POS-11 · P1',
    icon: 'offers',
    permissions: ['catalog.read'],
    implemented: true,
    summary: 'Owner-managed customer discounts and non-drug promotions, plus institutional quotations with validity, acceptance and revalidated conversion to a normal invoice.',
    requirements: ['POS-11'],
    capabilities: [
      'Effective-dated rules by customer/customer type/category, product/category, sale unit and minimum quantity',
      'Deterministic overlap handling: priority, exclusive vs stackable, per-line caps, explained per eligible row',
      'Non-drug promotions only on OTC non-prescription lines; Rx gate and MRP price limits untouched',
      'Institutional quotations: negotiated price/discount, validity, acceptance, then conversion with price/lot/Rx revalidation',
      'Owner-only rule management; counter roles manage quotations; all roles can view; full audit trail',
    ],
  },
  {
    path: '/wholesale',
    navLabel: 'Wholesale pricing',
    title: 'Wholesale pricing & schemes',
    kicker: 'STK-01 · P0 · pilot',
    icon: 'offers',
    permissions: ['catalog.read'],
    implemented: true,
    summary: 'Owner-managed effective-dated wholesale price-basis rules (PTR / approved wholesale rate / party price), paid+free trade schemes and the synthetic scheme GST valuation policy gate.',
    requirements: ['STK-01'],
    capabilities: [
      'Price rules by party/category × product/category/company(manufacturer)/default with deterministic precedence and effective dates',
      'Exact pack/box/base rate conversion; no silent MRP fallback (WHOLESALE_RATE_UNRESOLVED); owner-only override with audited rationale',
      'Explicit paid+free trade schemes (e.g. 10 paid + 1 free) in whole multiples, never auto-added; archived schemes explicitly ineligible',
      'Scheme GST policy is unconfigured by default and blocks free units until an owner records the supported synthetic zero-value policy + reference',
      'Keyboard-first wholesale billing on /billing?mode=wholesale, paid/free FEFO posting, immutable snapshots, paid/free returns and audit trail',
    ],
  },
  {
    path: '/sale-orders',
    navLabel: 'Sale orders & challans',
    title: 'Sale orders & challans',
    kicker: 'STK-02 · P0 · pilot',
    icon: 'orders',
    permissions: ['catalog.read'],
    implemented: true,
    summary: 'B2B customer sale orders, FEFO picking/reservations, optional delivery challans (NOT A TAX INVOICE) and partial or full invoicing from the order/challan, linked to the normal STK-01 sale, credit and returns path.',
    requirements: ['STK-02'],
    capabilities: [
      'Persistent per-store B2B-#### orders with party, paid+free quantities, approved PTR/party basis & scheme snapshot, requested date/expiry, reference and delivery/pickup note',
      'Hold/resume/edit draft → confirm → partially fulfilled → completed / cancelled / expired; shared FEFO reservations released on cancel/expiry/release',
      'Immutable DC-#### delivery challans with picked lot snapshots, clearly labelled NOT A TAX INVOICE; delivery document only — stock, tax and ledger move once at the invoice',
      'Partial or full invoices from the order/challan with price/authorisation/credit/stock revalidation, over-fulfilment + double-invoice guards, linked void/returns and SYS-12 print preview/reprint',
    ],
  },
  {
    path: '/orders',
    navLabel: 'Phone orders',
    title: 'Phone & message orders',
    kicker: 'CRM-04 · P1',
    icon: 'orders',
    permissions: ['order.manage', 'customer.read'],
    implemented: true,
    summary: 'Staff-entered phone and approved-messaging orders with consent, stock holds, Rx gates, pickup or delivery tracking, deposits and invoice conversion.',
    requirements: ['CRM-04'],
    capabilities: [
      'Take phone or WhatsApp/SMS orders at the counter with minimal caller data and recorded contact consent',
      'Hold ready units FEFO from shared reservations, track partly ready → ready → dispatched → completed or cancel',
      'Block restricted lines until a verified prescription covers the quantity being fulfilled; refuse Schedule X / NDPS',
      'Record deposits as finance customer advances and apply them to the invoice through a normal sale',
    ],
  },
  {
    path: '/prescriptions',
    navLabel: 'Prescriptions',
    title: 'Prescription workspace',
    kicker: 'RX-01 – RX-04',
    icon: 'prescriptions',
    permissions: ['rx.read', 'sale.create'],
    implemented: true,
    summary: 'A pharmacist-led verification record for every restricted supply, with H1 register export and partial fulfilment control.',
    requirements: ['RX-01', 'RX-02', 'RX-03', 'RX-04'],
    capabilities: [
      'Capture patient, prescriber, date and line-level authorised quantities',
      'Protected prescription attachments with audited access',
      'Pharmacist verification of actual product, strength and quantity',
      'H1 register export, partial fulfilment balances and hard blocks for unsupported controlled drugs',
    ],
  },
  {
    path: '/composition-reference',
    navLabel: 'Composition lookup',
    title: 'Composition reference & Rx substitution',
    kicker: 'MD-06 · P1 · RX-02',
    icon: 'shield',
    permissions: ['rx.verify'],
    implemented: true,
    summary: 'Pharmacist-only composition reference lookup with exact/near match reasons, stock and price comparison, and a documented prescriber-approved + pharmacist-verified Rx substitution workflow.',
    requirements: ['MD-06'],
    capabilities: [
      'Exact reference search requires equivalent active ingredients and per-ingredient strengths, overall strength, route, dosage form and release characteristics',
      'Different strength, route, form or release formulation is a near miss with the mismatch reason — never an exact match or permitted replacement',
      'Availability and price comparison without automatically swapping the prescription product; lookup writes nothing',
      'Documented prescriber approval plus separate pharmacist verification before a replacement can be billed, with original request + chosen product retained on the prescription and invoice',
    ],
  },
  {
    path: '/suppliers',
    navLabel: 'Suppliers & payables',
    title: 'Suppliers & payables',
    kicker: 'PUR-01 · FIN-02 · EXP-04',
    icon: 'suppliers',
    permissions: ['supplier.read'],
    implemented: true,
    summary: 'Supplier terms, bill-wise payables and settlements — with the original receipt terms kept on every historical document.',
    requirements: ['PUR-01', 'FIN-02', 'EXP-04'],
    capabilities: [
      'Licence, tax, contact and payment/return terms with active and archived states',
      'Bill-wise outstanding, partial payments and unapplied receipts',
      'Credit notes linked to supplier claims reduce payable only when recorded',
      'Overdue aging with drill-down to the source purchase or return',
    ],
  },
  {
    path: '/imports',
    navLabel: 'Opening import',
    title: 'Opening import',
    kicker: 'ON-02 · MD-01 · MD-03 · INV-01 · PUR-01',
    icon: 'imports',
    permissions: ['purchase.import'],
    implemented: true,
    summary: 'Bring the opening catalogue, suppliers, customers, lots and dues in from local templates with row-level preview, source-ID mapping and one owner-approved atomic posting.',
    requirements: ['ON-02', 'MD-01', 'MD-03', 'INV-01', 'PUR-01'],
    capabilities: [
      'Downloadable local CSV/XLSX templates for products, suppliers, customers, opening lots and opening balances',
      'Staging batch with row-level validity, duplicate, unmatched and ambiguous reasons before anything posts',
      'Map source IDs to existing internal SKUs, suppliers and customers without overwriting masters',
      'Owner-only, idempotent approval posting traceable opening movements and dated opening ledger references exactly once',
    ],
  },
  {
    path: '/migrations',
    navLabel: 'ERP migration',
    title: 'Legacy ERP migration',
    kicker: 'ON-03 · ON-02 · INV-01 · FIN-02',
    icon: 'imports',
    permissions: ['purchase.import'],
    implemented: true,
    summary: 'Guided cutover from local legacy ERP exports: synthetic source presets, per-file field mapping, side-by-side opening-totals reconciliation with explicit discrepancy resolution, required pre-migration backup and an immutable owner-approved cutover report.',
    requirements: ['ON-03', 'ON-02', 'INV-01', 'FIN-02'],
    capabilities: [
      'Synthetic legacy ERP source presets and editable per-file canonical field mapping without vendor credentials',
      'Dry-run preview of opening stock valuation, customer dues, supplier dues, bill-level liabilities and unresolved rows as of an explicit cutover date',
      'Explicit per-discrepancy resolution notes, incomplete-balance blocking and duplicate source-document / duplicate bill-reference rejection',
      'Required encrypted pre-migration backup, owner-only atomic cutover with idempotent retry, immutable approved report (JSON/CSV) and no-undo policy',
    ],
  },
  {
    path: '/closing',
    navLabel: 'Daily close',
    title: 'Daily close',
    kicker: 'FIN-01 · FIN-03',
    icon: 'closing',
    permissions: ['shift.open', 'shift.close', 'report.financial'],
    summary: 'Open the cash shift, record expenses and reconcile expected cash against the actual drawer at closing.',
    requirements: ['FIN-01', 'FIN-03'],
    capabilities: [
      'Opening cash, cash receipts, refunds, payouts and expenses in one shift view',
      'Expected cash from recorded movements, with counted amount and variance reason',
      'Tender totals shown separately, pending digital payments excluded from cash',
      'Closed shifts stay immutable; corrections use linked adjustments',
    ],
  },
  {
    path: '/reports',
    navLabel: 'Reports',
    title: 'Reports & exports',
    kicker: 'RPT-01 – RPT-03 · FIN-04 – FIN-05',
    icon: 'reports',
    permissions: ['report.dashboard', 'report.financial', 'report.inventory'],
    summary: 'Owner oversight of sales, margin, stock value, tax and operator activity — all derived from committed records.',
    requirements: ['RPT-01', 'RPT-02', 'RPT-03', 'FIN-04', 'FIN-05'],
    capabilities: [
      'Actionable owner dashboard with drill-downs to source documents',
      'Inventory valuation and movement reconciliation',
      'GST registers and COGS / gross-profit reporting from historic snapshots',
      'Audit, reprint, void and cash-variance reports with date and operator filters',
    ],
  },
]

export interface NavItem {
  path: string
  label: string
  icon: IconName
  permissions?: string[]
}

export interface NavSection {
  label: string
  items: NavItem[]
}

export function canAccess(permissions: string[], required?: string[]): boolean {
  if (!required || required.length === 0) return true
  return required.some((permission) => permissions.includes(permission))
}

export function visibleNav(permissions: string[]): NavSection[] {
  const sections: Array<{ label: string; paths: string[] }> = [
    { label: 'Workspace', paths: ['/', '/billing', '/invoices'] },
    { label: 'Stock', paths: ['/catalogue', '/catalogue-provenance', '/inventory', '/cold-chain', '/labels', '/print', '/receiving', '/imports', '/migrations', '/scanner'] },
    { label: 'Operations', paths: ['/reorder', '/expiry', '/customers', '/orders', '/sale-orders', '/offers', '/wholesale', '/prescriptions', '/composition-reference', '/suppliers'] },
    { label: 'Finance', paths: ['/closing', '/reports'] },
    { label: 'Administration', paths: ['/settings'] },
  ]
  const all: Array<NavItem & { path: string }> = [
    { path: '/', label: 'Overview', icon: 'dashboard' },
    ...MODULES.map((module) => ({ path: module.path, label: module.navLabel, icon: module.icon, permissions: module.permissions })),
  ]
  const byPath = new Map(all.map((item) => [item.path, item]))
  return sections
    .map((section) => ({
      label: section.label,
      items: section.paths
        .map((path) => byPath.get(path))
        .filter((item): item is NavItem => Boolean(item))
        .filter((item) => canAccess(permissions, item.permissions)),
    }))
    .filter((section) => section.items.length > 0)
}
