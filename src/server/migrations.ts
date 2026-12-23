/**
 * Ordered schema migrations. Never edit a released migration: add a new
 * version. Every table that belongs to a store carries store_id; deployment is
 * single-store today but store scoping is enforced in every service.
 */
export interface Migration {
  version: number
  name: string
  sql: string
}

const v1 = `
CREATE TABLE stores (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  legal_name TEXT,
  address TEXT,
  city TEXT,
  state TEXT,
  state_code TEXT,
  pincode TEXT,
  phone TEXT,
  email TEXT,
  gstin TEXT,
  gst_mode TEXT NOT NULL DEFAULT 'regular' CHECK (gst_mode IN ('regular','composition','unregistered')),
  drug_licence_no TEXT,
  drug_licence_expiry TEXT,
  fiscal_year_start TEXT NOT NULL,
  fiscal_year_end TEXT NOT NULL,
  business_date TEXT NOT NULL,
  receipt_printer TEXT,
  receipt_width TEXT NOT NULL DEFAULT '80mm',
  setup_complete INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE store_settings (
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (store_id, key)
);

CREATE TABLE invoice_series (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  code TEXT NOT NULL,
  prefix TEXT NOT NULL,
  next_number INTEGER NOT NULL DEFAULT 1 CHECK (next_number >= 1),
  fiscal_year TEXT NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  UNIQUE (store_id, code, fiscal_year)
);

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  must_change_password INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE user_stores (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, store_id)
);

CREATE TABLE user_roles (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  role TEXT NOT NULL CHECK (role IN ('owner','pharmacist','cashier','stock_clerk','accountant')),
  PRIMARY KEY (user_id, store_id, role)
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  csrf_token TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  locked_at TEXT,
  revoked_at TEXT
);
CREATE INDEX idx_sessions_user ON sessions(user_id);

CREATE TABLE audit_events (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  actor_user_id TEXT,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT,
  reason TEXT,
  before_json TEXT,
  after_json TEXT,
  metadata_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_audit_store_created ON audit_events(store_id, created_at);
CREATE INDEX idx_audit_entity ON audit_events(store_id, entity_type, entity_id);
CREATE TRIGGER audit_events_no_update BEFORE UPDATE ON audit_events
BEGIN SELECT RAISE(ABORT, 'audit_events is append-only'); END;
CREATE TRIGGER audit_events_no_delete BEFORE DELETE ON audit_events
BEGIN SELECT RAISE(ABORT, 'audit_events is append-only'); END;

CREATE TABLE idempotency_keys (
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  key TEXT NOT NULL,
  operation_type TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  response_status INTEGER NOT NULL,
  response_body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (store_id, key)
);

CREATE TABLE attachments (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL,
  ref_type TEXT,
  ref_id TEXT,
  original_name TEXT,
  mime TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  storage_path TEXT NOT NULL,
  iv TEXT NOT NULL,
  auth_tag TEXT NOT NULL,
  retention_until TEXT,
  uploaded_by TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_attachments_ref ON attachments(store_id, ref_type, ref_id);

CREATE TABLE outbox (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','failed','cancelled')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  last_error TEXT,
  external_ref TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (store_id, idempotency_key)
);

CREATE TABLE products (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  sku_code TEXT NOT NULL,
  name TEXT NOT NULL,
  brand TEXT,
  generic_name TEXT,
  strength TEXT,
  dosage_form TEXT,
  route TEXT,
  release_type TEXT,
  manufacturer TEXT,
  pack_size_base INTEGER NOT NULL CHECK (pack_size_base >= 1),
  pack_label TEXT NOT NULL,
  base_unit_label TEXT NOT NULL,
  boxes_per_case INTEGER,
  barcode TEXT,
  category TEXT,
  default_rack TEXT,
  splittable INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
  composition_json TEXT NOT NULL DEFAULT '[]',
  provenance_json TEXT NOT NULL DEFAULT '{}',
  notes TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (store_id, sku_code)
);
CREATE INDEX idx_products_name ON products(store_id, name);
CREATE INDEX idx_products_barcode ON products(store_id, barcode);

CREATE TABLE product_units (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  code TEXT NOT NULL,
  label TEXT NOT NULL,
  factor_to_base INTEGER NOT NULL CHECK (factor_to_base >= 1),
  can_sell INTEGER NOT NULL DEFAULT 1,
  can_purchase INTEGER NOT NULL DEFAULT 1,
  is_default_sale INTEGER NOT NULL DEFAULT 0,
  is_default_purchase INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  UNIQUE (product_id, code)
);

CREATE TABLE product_aliases (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  alias TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'name' CHECK (kind IN ('name','barcode','supplier_code')),
  created_at TEXT NOT NULL
);
CREATE INDEX idx_product_aliases_lookup ON product_aliases(store_id, alias);

CREATE TABLE product_rules (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  effective_from TEXT NOT NULL,
  effective_to TEXT,
  hsn TEXT NOT NULL,
  gst_rate_bp INTEGER NOT NULL CHECK (gst_rate_bp >= 0 AND gst_rate_bp <= 10000),
  tax_inclusive INTEGER NOT NULL DEFAULT 1,
  schedule TEXT NOT NULL CHECK (schedule IN ('otc','h','h1','x','ndps','unverified')),
  prescription_required INTEGER NOT NULL DEFAULT 0,
  classification_verified INTEGER NOT NULL DEFAULT 0,
  storage_class TEXT,
  source TEXT,
  verified_at TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_product_rules_effective ON product_rules(product_id, effective_from);

CREATE TABLE stock_policies (
  product_id TEXT PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  min_stock_base INTEGER NOT NULL DEFAULT 0,
  target_stock_base INTEGER NOT NULL DEFAULT 0,
  safety_stock_base INTEGER NOT NULL DEFAULT 0,
  default_supplier_id TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE suppliers (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  gstin TEXT,
  drug_licence_no TEXT,
  drug_licence_expiry TEXT,
  contact_person TEXT,
  phone TEXT,
  email TEXT,
  address TEXT,
  city TEXT,
  state TEXT,
  state_code TEXT,
  payment_terms_days INTEGER NOT NULL DEFAULT 0,
  credit_limit_paise INTEGER NOT NULL DEFAULT 0,
  lead_time_days INTEGER NOT NULL DEFAULT 0,
  return_window_days INTEGER NOT NULL DEFAULT 30,
  return_terms_verified INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  notes TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (store_id, code)
);
CREATE INDEX idx_suppliers_name ON suppliers(store_id, name);

CREATE TABLE supplier_products (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  supplier_id TEXT NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
  supplier_code TEXT NOT NULL,
  supplier_name TEXT,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  unit_code TEXT NOT NULL,
  pack_description TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (supplier_id, supplier_code)
);

CREATE TABLE customers (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  phone TEXT,
  gstin TEXT,
  customer_type TEXT NOT NULL DEFAULT 'individual' CHECK (customer_type IN ('individual','business')),
  state_code TEXT,
  address TEXT,
  credit_limit_paise INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  consent_reminders INTEGER NOT NULL DEFAULT 0,
  notes TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_customers_lookup ON customers(store_id, name);
CREATE INDEX idx_customers_phone ON customers(store_id, phone);

CREATE TABLE lots (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  supplier_id TEXT REFERENCES suppliers(id) ON DELETE RESTRICT,
  purchase_id TEXT,
  purchase_line_id TEXT,
  batch_no TEXT NOT NULL,
  expiry_date TEXT NOT NULL,
  expiry_precision TEXT NOT NULL DEFAULT 'day' CHECK (expiry_precision IN ('day','month')),
  mrp_paise INTEGER NOT NULL CHECK (mrp_paise >= 0),
  pack_size_base INTEGER NOT NULL CHECK (pack_size_base >= 1),
  rack TEXT,
  landed_cost_micros INTEGER NOT NULL DEFAULT 0 CHECK (landed_cost_micros >= 0),
  received_base_qty INTEGER NOT NULL DEFAULT 0 CHECK (received_base_qty >= 0),
  is_opening INTEGER NOT NULL DEFAULT 0,
  created_by TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_lots_product_expiry ON lots(store_id, product_id, expiry_date);
CREATE INDEX idx_lots_batch ON lots(store_id, batch_no);
CREATE INDEX idx_lots_rack ON lots(store_id, rack);

CREATE TABLE stock_movements (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  lot_id TEXT NOT NULL REFERENCES lots(id) ON DELETE RESTRICT,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  movement_group_id TEXT NOT NULL,
  type TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('saleable','reserved','quarantined','expired','recalled','returned','disposed','in_transit')),
  qty_delta INTEGER NOT NULL,
  source_type TEXT NOT NULL,
  source_id TEXT,
  reason TEXT,
  actor_user_id TEXT,
  business_date TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_movements_lot_state ON stock_movements(lot_id, state);
CREATE INDEX idx_movements_product_state ON stock_movements(store_id, product_id, state);
CREATE INDEX idx_movements_source ON stock_movements(store_id, source_type, source_id);
CREATE INDEX idx_movements_date ON stock_movements(store_id, business_date);
CREATE TRIGGER stock_movements_no_update BEFORE UPDATE ON stock_movements
BEGIN SELECT RAISE(ABORT, 'stock_movements is append-only'); END;
CREATE TRIGGER stock_movements_no_delete BEFORE DELETE ON stock_movements
BEGIN SELECT RAISE(ABORT, 'stock_movements is append-only'); END;

CREATE TABLE reservations (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  lot_id TEXT NOT NULL REFERENCES lots(id) ON DELETE RESTRICT,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  qty_base INTEGER NOT NULL CHECK (qty_base > 0),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','released','consumed','expired')),
  source_type TEXT NOT NULL,
  source_id TEXT,
  expires_at TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  released_at TEXT,
  consumed_at TEXT
);
CREATE INDEX idx_reservations_lot ON reservations(lot_id, status);

CREATE TABLE recalls (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  batch_no TEXT NOT NULL,
  reason TEXT NOT NULL,
  source TEXT,
  recalled_at TEXT NOT NULL,
  recalled_by TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','lifted')),
  notes TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_recalls_batch ON recalls(store_id, product_id, batch_no, status);

CREATE TABLE stock_counts (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','submitted','approved','cancelled')),
  scope_type TEXT NOT NULL CHECK (scope_type IN ('product','rack','lot')),
  rack TEXT,
  product_id TEXT,
  lot_id TEXT,
  note TEXT,
  reason TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  submitted_by TEXT,
  submitted_at TEXT,
  approved_by TEXT,
  approved_at TEXT
);
CREATE TABLE stock_count_lines (
  id TEXT PRIMARY KEY,
  count_id TEXT NOT NULL REFERENCES stock_counts(id) ON DELETE CASCADE,
  lot_id TEXT NOT NULL REFERENCES lots(id) ON DELETE RESTRICT,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  expected_base INTEGER NOT NULL,
  observed_base INTEGER NOT NULL CHECK (observed_base >= 0),
  variance_base INTEGER NOT NULL,
  note TEXT,
  UNIQUE (count_id, lot_id)
);

CREATE TABLE purchases (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  supplier_id TEXT NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
  invoice_no TEXT NOT NULL,
  invoice_no_normalized TEXT,
  invoice_date TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','posted','cancelled')),
  source TEXT NOT NULL DEFAULT 'manual',
  source_scan_id TEXT,
  source_filename TEXT,
  source_fingerprint TEXT,
  notes TEXT,
  payment_mode TEXT NOT NULL DEFAULT 'credit' CHECK (payment_mode IN ('credit','cash')),
  payment_amount_paise INTEGER NOT NULL DEFAULT 0,
  subtotal_paise INTEGER NOT NULL DEFAULT 0,
  discount_paise INTEGER NOT NULL DEFAULT 0,
  taxable_paise INTEGER NOT NULL DEFAULT 0,
  tax_paise INTEGER NOT NULL DEFAULT 0,
  shipping_paise INTEGER NOT NULL DEFAULT 0,
  roundoff_paise INTEGER NOT NULL DEFAULT 0,
  total_paise INTEGER NOT NULL DEFAULT 0,
  declared_total_paise INTEGER,
  reconciliation_note TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  posted_by TEXT,
  posted_at TEXT
);
CREATE INDEX idx_purchases_supplier ON purchases(store_id, supplier_id, invoice_date);
CREATE UNIQUE INDEX uq_purchases_posted_invoice ON purchases(store_id, supplier_id, invoice_no_normalized)
  WHERE status = 'posted' AND invoice_no_normalized IS NOT NULL AND invoice_no_normalized <> '';
CREATE UNIQUE INDEX uq_purchases_posted_fingerprint ON purchases(store_id, source_fingerprint)
  WHERE status = 'posted' AND source_fingerprint IS NOT NULL;

CREATE TABLE purchase_lines (
  id TEXT PRIMARY KEY,
  purchase_id TEXT NOT NULL REFERENCES purchases(id) ON DELETE CASCADE,
  line_no INTEGER NOT NULL,
  product_id TEXT REFERENCES products(id) ON DELETE RESTRICT,
  product_name_text TEXT,
  batch_no TEXT,
  expiry_date TEXT,
  expiry_precision TEXT NOT NULL DEFAULT 'day' CHECK (expiry_precision IN ('day','month')),
  qty_units INTEGER NOT NULL DEFAULT 0,
  free_units INTEGER NOT NULL DEFAULT 0,
  accepted_units INTEGER NOT NULL DEFAULT 0,
  rejected_units INTEGER NOT NULL DEFAULT 0,
  short_units INTEGER NOT NULL DEFAULT 0,
  unit_code TEXT,
  unit_factor INTEGER NOT NULL DEFAULT 1,
  qty_base INTEGER NOT NULL DEFAULT 0,
  free_base INTEGER NOT NULL DEFAULT 0,
  accepted_base INTEGER NOT NULL DEFAULT 0,
  rejected_base INTEGER NOT NULL DEFAULT 0,
  short_base INTEGER NOT NULL DEFAULT 0,
  ptr_paise INTEGER NOT NULL DEFAULT 0,
  mrp_paise INTEGER NOT NULL DEFAULT 0,
  discount_paise INTEGER NOT NULL DEFAULT 0,
  tax_rate_bp INTEGER NOT NULL DEFAULT 0,
  hsn TEXT,
  taxable_paise INTEGER NOT NULL DEFAULT 0,
  tax_paise INTEGER NOT NULL DEFAULT 0,
  line_total_paise INTEGER NOT NULL DEFAULT 0,
  computed_total_paise INTEGER NOT NULL DEFAULT 0,
  effective_unit_cost_micros INTEGER NOT NULL DEFAULT 0,
  validation_errors_json TEXT NOT NULL DEFAULT '[]',
  source_row_json TEXT,
  purchase_order_line_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_purchase_lines_purchase ON purchase_lines(purchase_id);

CREATE TABLE ocr_scans (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  scan_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'received' CHECK (status IN ('received','parsed','draft_created','rejected')),
  source_channel TEXT NOT NULL DEFAULT 'lan' CHECK (source_channel IN ('lan','usb')),
  supplier_guess TEXT,
  layout_id TEXT,
  source_attachment_id TEXT,
  payload_json TEXT NOT NULL,
  parsed_json TEXT,
  issues_json TEXT NOT NULL DEFAULT '[]',
  device_id TEXT,
  received_at TEXT NOT NULL,
  draft_purchase_id TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE (store_id, scan_id)
);

CREATE TABLE devices (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  authorized_at TEXT NOT NULL,
  revoked_at TEXT,
  last_seen_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE pairing_challenges (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  code_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  device_id TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE sales (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  invoice_series TEXT NOT NULL,
  invoice_number INTEGER NOT NULL,
  invoice_no TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted','voided')),
  business_date TEXT NOT NULL,
  sold_at TEXT NOT NULL,
  customer_id TEXT REFERENCES customers(id) ON DELETE RESTRICT,
  customer_snapshot_json TEXT NOT NULL DEFAULT '{}',
  seller_snapshot_json TEXT NOT NULL DEFAULT '{}',
  shift_id TEXT,
  prescription_id TEXT,
  gross_paise INTEGER NOT NULL DEFAULT 0,
  discount_paise INTEGER NOT NULL DEFAULT 0,
  taxable_paise INTEGER NOT NULL DEFAULT 0,
  cgst_paise INTEGER NOT NULL DEFAULT 0,
  sgst_paise INTEGER NOT NULL DEFAULT 0,
  igst_paise INTEGER NOT NULL DEFAULT 0,
  roundoff_paise INTEGER NOT NULL DEFAULT 0,
  total_paise INTEGER NOT NULL DEFAULT 0,
  cogs_paise INTEGER NOT NULL DEFAULT 0,
  notes TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  voided_at TEXT,
  void_reason TEXT,
  voided_by TEXT,
  idempotency_key TEXT,
  source_draft_id TEXT,
  UNIQUE (store_id, invoice_no),
  UNIQUE (store_id, invoice_series, invoice_number)
);
CREATE INDEX idx_sales_date ON sales(store_id, business_date);
CREATE INDEX idx_sales_customer ON sales(store_id, customer_id);

CREATE TABLE sale_lines (
  id TEXT PRIMARY KEY,
  sale_id TEXT NOT NULL REFERENCES sales(id) ON DELETE RESTRICT,
  line_no INTEGER NOT NULL,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  product_snapshot_json TEXT NOT NULL,
  unit_code TEXT NOT NULL,
  qty_units INTEGER NOT NULL CHECK (qty_units > 0),
  qty_base INTEGER NOT NULL CHECK (qty_base > 0),
  unit_mrp_paise INTEGER NOT NULL DEFAULT 0,
  unit_price_paise INTEGER NOT NULL DEFAULT 0,
  gross_paise INTEGER NOT NULL DEFAULT 0,
  discount_paise INTEGER NOT NULL DEFAULT 0,
  taxable_paise INTEGER NOT NULL DEFAULT 0,
  tax_rate_bp INTEGER NOT NULL DEFAULT 0,
  tax_inclusive INTEGER NOT NULL DEFAULT 1,
  cgst_paise INTEGER NOT NULL DEFAULT 0,
  sgst_paise INTEGER NOT NULL DEFAULT 0,
  igst_paise INTEGER NOT NULL DEFAULT 0,
  line_total_paise INTEGER NOT NULL DEFAULT 0,
  cogs_paise INTEGER NOT NULL DEFAULT 0,
  hsn TEXT,
  schedule TEXT,
  prescription_line_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_sale_lines_sale ON sale_lines(sale_id);

CREATE TABLE sale_line_lots (
  id TEXT PRIMARY KEY,
  sale_line_id TEXT NOT NULL REFERENCES sale_lines(id) ON DELETE RESTRICT,
  sale_id TEXT NOT NULL REFERENCES sales(id) ON DELETE RESTRICT,
  lot_id TEXT NOT NULL REFERENCES lots(id) ON DELETE RESTRICT,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  qty_base INTEGER NOT NULL CHECK (qty_base > 0),
  unit_cost_micros INTEGER NOT NULL DEFAULT 0,
  cogs_paise INTEGER NOT NULL DEFAULT 0,
  mrp_snapshot_paise INTEGER NOT NULL DEFAULT 0,
  expiry_snapshot TEXT,
  batch_snapshot TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_sale_line_lots_sale ON sale_line_lots(sale_id, lot_id);
CREATE INDEX idx_sale_line_lots_lot ON sale_line_lots(lot_id);

CREATE TABLE tenders (
  id TEXT PRIMARY KEY,
  sale_id TEXT NOT NULL REFERENCES sales(id) ON DELETE RESTRICT,
  mode TEXT NOT NULL CHECK (mode IN ('cash','upi','card','credit')),
  amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
  tendered_paise INTEGER NOT NULL DEFAULT 0,
  change_paise INTEGER NOT NULL DEFAULT 0,
  reference TEXT,
  status TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed','pending','failed','refunded')),
  provider_status TEXT,
  manually_confirmed_by TEXT,
  confirmed_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_tenders_sale ON tenders(sale_id);

CREATE TABLE tender_events (
  id TEXT PRIMARY KEY,
  tender_id TEXT NOT NULL REFERENCES tenders(id) ON DELETE RESTRICT,
  action TEXT NOT NULL,
  actor_user_id TEXT,
  note TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE sale_drafts (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  label TEXT,
  customer_id TEXT,
  customer_json TEXT NOT NULL DEFAULT '{}',
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'held' CHECK (status IN ('held','posted','cancelled')),
  version INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  sale_id TEXT
);
CREATE INDEX idx_sale_drafts_store ON sale_drafts(store_id, status);

CREATE TABLE sale_returns (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  return_no TEXT NOT NULL,
  sale_id TEXT NOT NULL REFERENCES sales(id) ON DELETE RESTRICT,
  business_date TEXT NOT NULL,
  reason TEXT NOT NULL,
  notes TEXT,
  refund_mode TEXT NOT NULL DEFAULT 'cash' CHECK (refund_mode IN ('cash','credit','original')),
  refund_total_paise INTEGER NOT NULL DEFAULT 0,
  taxable_reversed_paise INTEGER NOT NULL DEFAULT 0,
  tax_reversed_paise INTEGER NOT NULL DEFAULT 0,
  cogs_reversed_paise INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (store_id, return_no)
);
CREATE INDEX idx_sale_returns_sale ON sale_returns(sale_id);

CREATE TABLE sale_return_lines (
  id TEXT PRIMARY KEY,
  return_id TEXT NOT NULL REFERENCES sale_returns(id) ON DELETE CASCADE,
  sale_line_id TEXT NOT NULL REFERENCES sale_lines(id) ON DELETE RESTRICT,
  sale_id TEXT NOT NULL REFERENCES sales(id) ON DELETE RESTRICT,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  unit_code TEXT NOT NULL,
  qty_units INTEGER NOT NULL CHECK (qty_units > 0),
  qty_base INTEGER NOT NULL CHECK (qty_base > 0),
  unit_price_paise INTEGER NOT NULL DEFAULT 0,
  gross_reversed_paise INTEGER NOT NULL DEFAULT 0,
  discount_reversed_paise INTEGER NOT NULL DEFAULT 0,
  taxable_reversed_paise INTEGER NOT NULL DEFAULT 0,
  cgst_reversed_paise INTEGER NOT NULL DEFAULT 0,
  sgst_reversed_paise INTEGER NOT NULL DEFAULT 0,
  igst_reversed_paise INTEGER NOT NULL DEFAULT 0,
  total_reversed_paise INTEGER NOT NULL DEFAULT 0,
  cogs_reversed_paise INTEGER NOT NULL DEFAULT 0,
  tax_rate_bp INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_sale_return_lines_return ON sale_return_lines(return_id);
CREATE INDEX idx_sale_return_lines_line ON sale_return_lines(sale_line_id);

CREATE TABLE sale_return_lots (
  id TEXT PRIMARY KEY,
  return_line_id TEXT NOT NULL REFERENCES sale_return_lines(id) ON DELETE CASCADE,
  return_id TEXT NOT NULL REFERENCES sale_returns(id) ON DELETE CASCADE,
  sale_id TEXT NOT NULL REFERENCES sales(id) ON DELETE RESTRICT,
  sale_line_lot_id TEXT NOT NULL REFERENCES sale_line_lots(id) ON DELETE RESTRICT,
  lot_id TEXT NOT NULL REFERENCES lots(id) ON DELETE RESTRICT,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  qty_base INTEGER NOT NULL CHECK (qty_base > 0),
  cogs_reversed_paise INTEGER NOT NULL DEFAULT 0,
  disposition TEXT NOT NULL DEFAULT 'quarantined' CHECK (disposition IN ('quarantined','saleable','disposed','supplier_return')),
  disposition_by TEXT,
  disposition_at TEXT,
  disposition_reason TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_sale_return_lots_line ON sale_return_lots(return_line_id);
CREATE INDEX idx_sale_return_lots_original ON sale_return_lots(sale_line_lot_id);

CREATE TABLE sale_voids (
  id TEXT PRIMARY KEY,
  sale_id TEXT NOT NULL UNIQUE REFERENCES sales(id) ON DELETE RESTRICT,
  void_no TEXT NOT NULL,
  reason TEXT NOT NULL,
  refund_total_paise INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE prescriptions (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  patient_name TEXT NOT NULL,
  patient_age INTEGER,
  patient_gender TEXT,
  patient_phone TEXT,
  patient_address TEXT,
  prescriber_name TEXT NOT NULL,
  prescriber_reg_no TEXT,
  prescriber_address TEXT,
  rx_date TEXT NOT NULL,
  reference TEXT,
  attachment_id TEXT,
  status TEXT NOT NULL DEFAULT 'captured' CHECK (status IN ('captured','verified','partially_fulfilled','fulfilled','rejected')),
  verified_by TEXT,
  verified_at TEXT,
  notes TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_prescriptions_store ON prescriptions(store_id, rx_date);

CREATE TABLE prescription_lines (
  id TEXT PRIMARY KEY,
  prescription_id TEXT NOT NULL REFERENCES prescriptions(id) ON DELETE CASCADE,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  prescribed_text TEXT,
  authorized_qty_base INTEGER NOT NULL CHECK (authorized_qty_base > 0),
  fulfilled_qty_base INTEGER NOT NULL DEFAULT 0,
  refills_allowed INTEGER NOT NULL DEFAULT 0,
  refills_used INTEGER NOT NULL DEFAULT 0,
  match_status TEXT NOT NULL DEFAULT 'matched' CHECK (match_status IN ('matched','mismatch','unverified')),
  verified_by TEXT,
  verified_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_prescription_lines_rx ON prescription_lines(prescription_id);

CREATE TABLE h1_register (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  sale_id TEXT NOT NULL REFERENCES sales(id) ON DELETE RESTRICT,
  sale_line_id TEXT NOT NULL UNIQUE REFERENCES sale_lines(id) ON DELETE RESTRICT,
  entry_date TEXT NOT NULL,
  patient_name TEXT NOT NULL,
  patient_address TEXT,
  prescriber_name TEXT NOT NULL,
  prescriber_address TEXT,
  drug_name TEXT NOT NULL,
  strength TEXT,
  quantity_base INTEGER NOT NULL,
  batch_no TEXT,
  invoice_no TEXT NOT NULL,
  prescription_ref TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_h1_date ON h1_register(store_id, entry_date);
CREATE TRIGGER h1_register_no_update BEFORE UPDATE ON h1_register
BEGIN SELECT RAISE(ABORT, 'h1_register is append-only'); END;
CREATE TRIGGER h1_register_no_delete BEFORE DELETE ON h1_register
BEGIN SELECT RAISE(ABORT, 'h1_register is append-only'); END;

CREATE TABLE print_events (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  sale_id TEXT,
  kind TEXT NOT NULL,
  format TEXT NOT NULL,
  action TEXT NOT NULL,
  actor_user_id TEXT,
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_print_events_sale ON print_events(store_id, sale_id);

CREATE TABLE shifts (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  opened_by TEXT NOT NULL,
  opened_at TEXT NOT NULL,
  opening_cash_paise INTEGER NOT NULL DEFAULT 0 CHECK (opening_cash_paise >= 0),
  closed_by TEXT,
  closed_at TEXT,
  counted_cash_paise INTEGER,
  expected_cash_paise INTEGER,
  variance_paise INTEGER,
  variance_reason TEXT,
  notes TEXT
);
CREATE INDEX idx_shifts_store ON shifts(store_id, status);

CREATE TABLE cash_movements (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  shift_id TEXT REFERENCES shifts(id) ON DELETE RESTRICT,
  type TEXT NOT NULL,
  amount_paise INTEGER NOT NULL,
  reference_type TEXT,
  reference_id TEXT,
  note TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_cash_movements_shift ON cash_movements(shift_id);

CREATE TABLE expenses (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  shift_id TEXT REFERENCES shifts(id) ON DELETE RESTRICT,
  category TEXT NOT NULL,
  amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
  note TEXT,
  paid_to TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE ledger_entries (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  party_type TEXT NOT NULL CHECK (party_type IN ('customer','supplier')),
  party_id TEXT NOT NULL,
  entry_type TEXT NOT NULL,
  doc_type TEXT NOT NULL,
  doc_id TEXT,
  doc_no TEXT,
  doc_date TEXT NOT NULL,
  amount_paise INTEGER NOT NULL,
  description TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_ledger_party ON ledger_entries(store_id, party_type, party_id);
CREATE INDEX idx_ledger_doc ON ledger_entries(store_id, doc_type, doc_id);
CREATE TRIGGER ledger_entries_no_update BEFORE UPDATE ON ledger_entries
BEGIN SELECT RAISE(ABORT, 'ledger_entries is append-only'); END;
CREATE TRIGGER ledger_entries_no_delete BEFORE DELETE ON ledger_entries
BEGIN SELECT RAISE(ABORT, 'ledger_entries is append-only'); END;

CREATE TABLE payments (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  party_type TEXT NOT NULL CHECK (party_type IN ('customer','supplier')),
  party_id TEXT NOT NULL,
  entry_id TEXT NOT NULL REFERENCES ledger_entries(id) ON DELETE RESTRICT,
  amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
  mode TEXT NOT NULL CHECK (mode IN ('cash','upi','card','bank','adjustment')),
  reference TEXT,
  status TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('pending','confirmed','failed')),
  business_date TEXT NOT NULL,
  shift_id TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_payments_party ON payments(store_id, party_type, party_id);

CREATE TABLE allocations (
  id TEXT PRIMARY KEY,
  payment_id TEXT NOT NULL REFERENCES payments(id) ON DELETE RESTRICT,
  entry_id TEXT NOT NULL REFERENCES ledger_entries(id) ON DELETE RESTRICT,
  amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
  created_at TEXT NOT NULL,
  UNIQUE (payment_id, entry_id)
);
CREATE INDEX idx_allocations_entry ON allocations(entry_id);

CREATE TABLE shortages (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  qty_base INTEGER NOT NULL CHECK (qty_base > 0),
  reason TEXT,
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('lookup','manual','low_stock')),
  customer_request_id TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','ordered','fulfilled','cancelled')),
  notes TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_shortages_product ON shortages(store_id, product_id, status);

CREATE TABLE purchase_orders (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  supplier_id TEXT NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
  order_no TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','placed','partial','received','cancelled')),
  order_date TEXT NOT NULL,
  expected_date TEXT,
  notes TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  placed_at TEXT,
  cancelled_at TEXT,
  cancel_reason TEXT,
  UNIQUE (store_id, order_no)
);
CREATE INDEX idx_purchase_orders_supplier ON purchase_orders(store_id, supplier_id, status);

CREATE TABLE purchase_order_lines (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  qty_base INTEGER NOT NULL CHECK (qty_base > 0),
  unit_code TEXT NOT NULL DEFAULT 'unit',
  qty_units INTEGER NOT NULL DEFAULT 1,
  unit_cost_paise INTEGER NOT NULL DEFAULT 0,
  expected_total_paise INTEGER NOT NULL DEFAULT 0,
  received_base_qty INTEGER NOT NULL DEFAULT 0,
  source_shortage_ids_json TEXT NOT NULL DEFAULT '[]',
  notes TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_po_lines_order ON purchase_order_lines(order_id);

CREATE TABLE supplier_returns (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  return_no TEXT NOT NULL,
  supplier_id TEXT NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
  purchase_id TEXT NOT NULL REFERENCES purchases(id) ON DELETE RESTRICT,
  purchase_line_id TEXT,
  lot_id TEXT NOT NULL REFERENCES lots(id) ON DELETE RESTRICT,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  qty_base INTEGER NOT NULL CHECK (qty_base > 0),
  expected_value_paise INTEGER NOT NULL DEFAULT 0,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','dispatched','partially_settled','settled','rejected','cancelled')),
  notes TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  dispatched_at TEXT,
  dispatched_by TEXT,
  UNIQUE (store_id, return_no)
);
CREATE INDEX idx_supplier_returns_supplier ON supplier_returns(store_id, supplier_id, status);

CREATE TABLE supplier_return_events (
  id TEXT PRIMARY KEY,
  return_id TEXT NOT NULL REFERENCES supplier_returns(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('acknowledged','accepted','rejected','credit_note','replacement','write_off','disposition')),
  qty_base INTEGER NOT NULL DEFAULT 0,
  amount_paise INTEGER NOT NULL DEFAULT 0,
  reference TEXT,
  note TEXT,
  purchase_id TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_supplier_return_events_return ON supplier_return_events(return_id);

CREATE TABLE customer_requests (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  customer_id TEXT,
  customer_name TEXT,
  customer_phone TEXT,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  qty_base INTEGER NOT NULL CHECK (qty_base > 0),
  status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting','partially_ready','ready','completed','cancelled')),
  source TEXT NOT NULL DEFAULT 'counter',
  shortage_id TEXT,
  reservation_id TEXT,
  notes TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_sale_id TEXT
);
CREATE INDEX idx_customer_requests_store ON customer_requests(store_id, status);

CREATE TABLE backups (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL DEFAULT 'manual',
  filename TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('completed','failed','verified')),
  notes TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  verified_at TEXT
);

CREATE TABLE update_log (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  version TEXT NOT NULL,
  package_sha256 TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('applied','rejected','failed')),
  backup_id TEXT,
  applied_by TEXT,
  notes TEXT,
  created_at TEXT NOT NULL
);
`

const v2 = `
-- Defense in depth: the application primitive checks availability inside the
-- same BEGIN IMMEDIATE transaction, and this trigger makes a negative
-- per-(lot,state) balance impossible even for direct SQL or a missed caller.
CREATE TRIGGER stock_movements_no_negative_balance
BEFORE INSERT ON stock_movements
WHEN NEW.qty_delta < 0 AND (
  COALESCE((SELECT SUM(qty_delta) FROM stock_movements WHERE lot_id = NEW.lot_id AND state = NEW.state), 0) + NEW.qty_delta < 0
)
BEGIN
  SELECT RAISE(ABORT, 'stock_movements would make state balance negative');
END;

-- One cash drawer per store: opening a second shift while one is open must be
-- impossible at the database layer as well as in the service.
CREATE UNIQUE INDEX uq_shifts_one_open_per_store ON shifts(store_id) WHERE status = 'open';
`

const v3 = `
-- v3: closed-shift and open-shift database guards (FIN-01 cross-module boundary).
-- Finance validates these in its own services; these triggers make the same
-- invariants hold for every direct writer (sales, purchasing, claims, imports).
-- A closed shift is immutable: no cash movement or expense may target it, and
-- the shift row itself cannot be updated after close (corrections must be
-- append-only linked rows, never edits). Cash-affecting postings must attach to
-- an open shift; a null-shift cash row would silently disappear from expected
-- cash and the daily close. Services map these aborts to 409 SHIFT_CLOSED /
-- NO_OPEN_SHIFT.
CREATE TRIGGER cash_movements_require_open_shift
BEFORE INSERT ON cash_movements
WHEN NEW.shift_id IS NULL
BEGIN
  SELECT RAISE(ABORT, 'NO_OPEN_SHIFT: cash movement requires an open shift');
END;

CREATE TRIGGER cash_movements_closed_shift_guard
BEFORE INSERT ON cash_movements
WHEN NEW.shift_id IS NOT NULL AND (SELECT status FROM shifts WHERE id = NEW.shift_id) = 'closed'
BEGIN
  SELECT RAISE(ABORT, 'SHIFT_CLOSED: cash movement targets a closed shift');
END;

CREATE TRIGGER expenses_require_open_shift
BEFORE INSERT ON expenses
WHEN NEW.shift_id IS NULL
BEGIN
  SELECT RAISE(ABORT, 'NO_OPEN_SHIFT: expense requires an open shift');
END;

CREATE TRIGGER expenses_closed_shift_guard
BEFORE INSERT ON expenses
WHEN NEW.shift_id IS NOT NULL AND (SELECT status FROM shifts WHERE id = NEW.shift_id) = 'closed'
BEGIN
  SELECT RAISE(ABORT, 'SHIFT_CLOSED: expense targets a closed shift');
END;

CREATE TRIGGER shifts_closed_no_update
BEFORE UPDATE ON shifts
WHEN OLD.status = 'closed'
BEGIN
  SELECT RAISE(ABORT, 'SHIFT_CLOSED: closed shifts are immutable; append a linked correction');
END;
`

const v4 = `
-- v4: append-only print/reprint history (POS-08 audited reprint).
-- (v3 is the finance branch's closed-shift guards; the merged migration list is
-- [v1, v2, v3, v4].) print_events is audit evidence: print attempts and
-- reprints append new rows, and existing rows can never be edited or deleted,
-- exactly like audit_events, stock_movements and h1_register.
--
-- Invoice round-off reversal on returns needs no new column: sale_returns.refund_total_paise
-- carries line totals + round-off, and finance tax reconciliation derives
-- roundoff_reversed = refund_total_paise - SUM(sale_return_lines.total_reversed_paise)
-- (RPT/FIN-04, coordinated with PR #93; credit-note/tax value = line totals only).
CREATE TRIGGER print_events_no_update BEFORE UPDATE ON print_events
BEGIN SELECT RAISE(ABORT, 'print_events is append-only'); END;
CREATE TRIGGER print_events_no_delete BEFORE DELETE ON print_events
BEGIN SELECT RAISE(ABORT, 'print_events is append-only'); END;
`

const v5 = `
-- v5: ON-02 opening catalogue / parties / opening lots / balances import.
-- Staging holds the uploaded source rows and the source-ID mapping only; a
-- preview never persists business rows (it dry-runs the same application
-- path inside a rolled-back transaction). Approval applies all rows in one
-- transaction and records applied source keys so the same source row cannot
-- post twice across different files/batches. A partial unique index makes a
-- second approved batch for identical file bytes impossible at the DB layer.
CREATE TABLE import_batches (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'staged' CHECK (status IN ('staged','approved','cancelled')),
  content_hash TEXT NOT NULL,
  files_json TEXT NOT NULL DEFAULT '[]',
  mapping_json TEXT NOT NULL DEFAULT '{}',
  source_label TEXT,
  notes TEXT,
  row_count INTEGER NOT NULL DEFAULT 0,
  summary_json TEXT,
  result_json TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  approved_by TEXT,
  approved_at TEXT,
  cancelled_by TEXT,
  cancelled_at TEXT
);
CREATE INDEX idx_import_batches_store_created ON import_batches(store_id, created_at);
CREATE UNIQUE INDEX uq_import_batches_approved_hash ON import_batches(store_id, content_hash) WHERE status = 'approved';

CREATE TABLE import_rows (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL REFERENCES import_batches(id) ON DELETE CASCADE,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  dataset TEXT NOT NULL CHECK (dataset IN ('products','suppliers','customers','opening_lots','opening_balances')),
  row_no INTEGER NOT NULL,
  source_file TEXT,
  source_row INTEGER,
  source_id TEXT,
  raw_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (batch_id, dataset, row_no)
);
CREATE INDEX idx_import_rows_batch_dataset ON import_rows(batch_id, dataset, row_no);

CREATE TABLE import_applied_items (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  dataset TEXT NOT NULL CHECK (dataset IN ('products','suppliers','customers','opening_lots','opening_balances')),
  source_key TEXT NOT NULL,
  batch_id TEXT NOT NULL REFERENCES import_batches(id) ON DELETE RESTRICT,
  target_id TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (store_id, dataset, source_key)
);
CREATE INDEX idx_import_applied_batch ON import_applied_items(batch_id);
`

// v6 (the SYS-14 migration was authored as v5 before ON-02 onboarding landed
// as v5 on main; renumbered here so the migration list stays contiguous).
const v6 = `-- v6: encrypted backup / guided restore state (SYS-14).
-- The original 'backups' table only recorded a filename and status; extend it
-- with the archive path, failure diagnostics, a manifest summary and the
-- scheduler trigger so the owner UI can show last success/failure and the
-- scheduler can prove each daily/hourly slot ran at most once.
ALTER TABLE backups ADD COLUMN archive_path TEXT;
ALTER TABLE backups ADD COLUMN error_code TEXT;
ALTER TABLE backups ADD COLUMN error_message TEXT;
ALTER TABLE backups ADD COLUMN manifest_json TEXT;
ALTER TABLE backups ADD COLUMN trigger_source TEXT;
ALTER TABLE backups ADD COLUMN started_at TEXT;
ALTER TABLE backups ADD COLUMN finished_at TEXT;
CREATE INDEX idx_backups_store_created ON backups(store_id, created_at);
CREATE INDEX idx_backups_kind_started ON backups(kind, started_at);

-- One backup policy per store (the database snapshot itself covers the whole
-- local installation; the POC is single-store). Passphrases are never stored
-- here: only a derived key file outside the database (see services/backup.ts).
CREATE TABLE backup_settings (
  store_id TEXT PRIMARY KEY REFERENCES stores(id) ON DELETE RESTRICT,
  destination_dir TEXT,
  daily_enabled INTEGER NOT NULL DEFAULT 0 CHECK (daily_enabled IN (0, 1)),
  daily_time TEXT NOT NULL DEFAULT '21:00',
  hourly_enabled INTEGER NOT NULL DEFAULT 0 CHECK (hourly_enabled IN (0, 1)),
  retain_count INTEGER NOT NULL DEFAULT 14 CHECK (retain_count BETWEEN 1 AND 365),
  updated_by TEXT,
  updated_at TEXT NOT NULL
);`

const v7 = `
-- v7: CRM-02 reservation lifecycle (authored as v5 before onboarding v5 + backup v6 landed). (expiry sweep + consume-on-sale).
-- sales.customer_request_id links a posted invoice to the customer request whose
-- reserved stock it consumed (NULL when the sale is not request-linked).
-- reservations.consumed_sale_id names the sale that consumed a reservation; an
-- expired reservation keeps released_at as its disposition timestamp.
ALTER TABLE sales ADD COLUMN customer_request_id TEXT;
ALTER TABLE reservations ADD COLUMN consumed_sale_id TEXT;
CREATE INDEX idx_reservations_expiry ON reservations(store_id, status, expires_at);
CREATE INDEX idx_sales_customer_request ON sales(store_id, customer_request_id);
`

const v8 = `
-- v8: FIN-01 follow-up — owner acknowledgement of closed-shift cash variance and
-- linked, authorized post-close corrections.
--
-- Closed shift rows stay immutable (v3 trigger shifts_closed_no_update). A
-- variance acknowledgement is a separate append-only row: who acknowledged,
-- when, and why. A post-close correction is also a separate append-only row
-- linked to the closed original shift. A cash correction posts its cash
-- movement to a CURRENT OPEN effect shift (the current drawer) and never edits
-- the closed shift's expected/counted/variance snapshot; a ledger correction
-- posts a signed ledger entry for a customer/supplier. Both carry a reason and
-- a reference, an audit event, and an operator. Corrections are append-only:
-- a mistake is reversed with another linked correction, never edited/deleted.

CREATE TABLE shift_variance_acknowledgements (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  shift_id TEXT NOT NULL UNIQUE REFERENCES shifts(id) ON DELETE RESTRICT,
  acknowledged_by TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  acknowledged_at TEXT NOT NULL,
  note TEXT NOT NULL CHECK (length(trim(note)) > 0),
  created_at TEXT NOT NULL
);
CREATE INDEX idx_shift_variance_ack_store ON shift_variance_acknowledgements(store_id, shift_id);

-- An acknowledgement is only meaningful for a CLOSED shift whose persisted
-- variance is non-zero (a balanced drawer needs no acknowledgement).
CREATE TRIGGER shift_variance_ack_requires_variance
BEFORE INSERT ON shift_variance_acknowledgements
WHEN NOT EXISTS (
  SELECT 1 FROM shifts
  WHERE id = NEW.shift_id AND store_id = NEW.store_id AND status = 'closed' AND COALESCE(variance_paise, 0) <> 0
)
BEGIN
  SELECT RAISE(ABORT, 'VARIANCE_ACK_NOT_REQUIRED: acknowledgement requires a closed shift with a non-zero variance');
END;
CREATE TRIGGER shift_variance_ack_no_update BEFORE UPDATE ON shift_variance_acknowledgements
BEGIN SELECT RAISE(ABORT, 'shift_variance_acknowledgements is append-only'); END;
CREATE TRIGGER shift_variance_ack_no_delete BEFORE DELETE ON shift_variance_acknowledgements
BEGIN SELECT RAISE(ABORT, 'shift_variance_acknowledgements is append-only'); END;

CREATE TABLE shift_corrections (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  correction_no TEXT NOT NULL,
  original_shift_id TEXT NOT NULL REFERENCES shifts(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK (kind IN ('cash','ledger')),
  amount_paise INTEGER NOT NULL CHECK (amount_paise <> 0),
  reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  reference TEXT NOT NULL CHECK (length(trim(reference)) > 0),
  effect_shift_id TEXT REFERENCES shifts(id) ON DELETE RESTRICT,
  cash_movement_id TEXT REFERENCES cash_movements(id) ON DELETE RESTRICT,
  ledger_entry_id TEXT REFERENCES ledger_entries(id) ON DELETE RESTRICT,
  party_type TEXT CHECK (party_type IN ('customer','supplier')),
  party_id TEXT,
  created_by TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL,
  UNIQUE (store_id, correction_no)
);
CREATE INDEX idx_shift_corrections_original ON shift_corrections(store_id, original_shift_id);
CREATE INDEX idx_shift_corrections_effect ON shift_corrections(store_id, effect_shift_id);
CREATE INDEX idx_shift_corrections_ledger ON shift_corrections(store_id, ledger_entry_id);

-- A post-close correction must target a CLOSED original shift in the same store.
CREATE TRIGGER shift_corrections_original_closed
BEFORE INSERT ON shift_corrections
WHEN NOT EXISTS (SELECT 1 FROM shifts WHERE id = NEW.original_shift_id AND store_id = NEW.store_id AND status = 'closed')
BEGIN
  SELECT RAISE(ABORT, 'ORIGINAL_SHIFT_NOT_CLOSED: post-close corrections require a closed original shift');
END;

-- A cash correction must post its cash movement to an OPEN effect shift (the current drawer).
CREATE TRIGGER shift_corrections_cash_effect
BEFORE INSERT ON shift_corrections
WHEN NEW.kind = 'cash' AND (
  NEW.effect_shift_id IS NULL OR NEW.cash_movement_id IS NULL OR NEW.ledger_entry_id IS NOT NULL OR NEW.party_type IS NOT NULL OR NEW.party_id IS NOT NULL
  OR NOT EXISTS (SELECT 1 FROM shifts WHERE id = NEW.effect_shift_id AND store_id = NEW.store_id AND status = 'open')
)
BEGIN
  SELECT RAISE(ABORT, 'NO_OPEN_SHIFT: a cash correction must post to an open effect shift and carry its cash movement');
END;

-- A ledger correction carries a party and its ledger entry, and no cash/shift effect.
CREATE TRIGGER shift_corrections_ledger_party
BEFORE INSERT ON shift_corrections
WHEN NEW.kind = 'ledger' AND (
  NEW.party_type IS NULL OR NEW.party_id IS NULL OR NEW.ledger_entry_id IS NULL OR NEW.effect_shift_id IS NOT NULL OR NEW.cash_movement_id IS NOT NULL
)
BEGIN
  SELECT RAISE(ABORT, 'INVALID_CORRECTION: a ledger correction requires a party and its ledger entry and no cash effect');
END;

CREATE TRIGGER shift_corrections_no_update BEFORE UPDATE ON shift_corrections
BEGIN SELECT RAISE(ABORT, 'shift_corrections is append-only'); END;
CREATE TRIGGER shift_corrections_no_delete BEFORE DELETE ON shift_corrections
BEGIN SELECT RAISE(ABORT, 'shift_corrections is append-only'); END;
`


const v9 = `
-- v9: INV-08 cold-storage locations, temperature logs and excursion quarantine.
-- Branch-local placeholder: authored as v9 on top of main v1..v8 (v8 FIN-01
-- follow-up). If another branch merges with a v9, renumber this migration and
-- keep the list contiguous/unique (tests/unit/migrations.test.ts enforces it).
--
-- Temperature logs are append-only in their measured/identity columns: a correction inserts
-- a new linked row and only status, superseded_by_log_id and correction_reason may be
-- updated on the original. DELETE is always aborted. (See triggers below, after the tables.)
--
-- Storage locations carry approved temperature limits in milli-degrees Celsius
-- (2000 = 2.000 C, 8000 = 8.000 C). Each log snapshots the limits in force at
-- recording time so later limit edits do not rewrite history. An out-of-range
-- reading opens a temperature_excursions review row and quarantines the
-- saleable AND reserved stock of affected lots (lots explicitly assigned to the
-- location, or lots with no explicit location whose effective product rule
-- storage_class matches the location class; both saleable -> quarantined and
-- reserved -> quarantined via the existing ledger). Reserved units are covered
-- too: active holds on an affected lot are suspended (reservation expired,
-- sweepReason 'cold_chain_excursion'), so a linked sale cannot consume held units
-- and a later hold expiry/release cannot move affected stock back to saleable.
-- A lot's storage_location_id is metadata only; it never changes stock.
CREATE TABLE storage_locations (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  storage_class TEXT NOT NULL,
  min_temp_milli_c INTEGER NOT NULL,
  max_temp_milli_c INTEGER NOT NULL,
  rack TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  notes TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (store_id, code),
  CHECK (min_temp_milli_c <= max_temp_milli_c)
);
CREATE INDEX idx_storage_locations_store ON storage_locations(store_id, active);

ALTER TABLE lots ADD COLUMN storage_location_id TEXT REFERENCES storage_locations(id);
CREATE INDEX idx_lots_storage_location ON lots(store_id, storage_location_id);

CREATE TABLE temperature_logs (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  location_id TEXT NOT NULL REFERENCES storage_locations(id) ON DELETE RESTRICT,
  observed_at TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  temp_milli_c INTEGER NOT NULL,
  min_temp_milli_c INTEGER NOT NULL,
  max_temp_milli_c INTEGER NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('manual','sensor_import')),
  sensor_id TEXT NOT NULL,
  operator_user_id TEXT NOT NULL,
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'recorded' CHECK (status IN ('recorded','superseded')),
  corrects_log_id TEXT REFERENCES temperature_logs(id) ON DELETE RESTRICT,
  correction_reason TEXT,
  superseded_by_log_id TEXT,
  external_ref TEXT,
  created_at TEXT NOT NULL,
  CHECK (min_temp_milli_c <= max_temp_milli_c)
);
CREATE INDEX idx_temperature_logs_location_time ON temperature_logs(store_id, location_id, observed_at);
CREATE INDEX idx_temperature_logs_store_time ON temperature_logs(store_id, observed_at);
CREATE UNIQUE INDEX uq_temperature_logs_external ON temperature_logs(store_id, source, external_ref) WHERE external_ref IS NOT NULL;

CREATE TABLE temperature_excursions (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  location_id TEXT NOT NULL REFERENCES storage_locations(id) ON DELETE RESTRICT,
  log_id TEXT NOT NULL REFERENCES temperature_logs(id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'pending_review' CHECK (status IN ('pending_review','resolved')),
  observed_at TEXT NOT NULL,
  temp_milli_c INTEGER NOT NULL,
  min_temp_milli_c INTEGER NOT NULL,
  max_temp_milli_c INTEGER NOT NULL,
  deviation_milli_c INTEGER NOT NULL DEFAULT 0,
  review_owner_user_id TEXT,
  resolution_disposition TEXT CHECK (resolution_disposition IN ('released_saleable','disposed','supplier_return','mixed','no_affected_lots')),
  resolution_reason TEXT,
  resolved_by TEXT,
  resolved_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_temperature_excursions_store_status ON temperature_excursions(store_id, status, created_at);

CREATE TABLE temperature_excursion_lots (
  id TEXT PRIMARY KEY,
  excursion_id TEXT NOT NULL REFERENCES temperature_excursions(id) ON DELETE CASCADE,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  lot_id TEXT NOT NULL REFERENCES lots(id) ON DELETE RESTRICT,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  qty_base INTEGER NOT NULL CHECK (qty_base > 0),
  saleable_qty_base INTEGER NOT NULL DEFAULT 0,
  reserved_qty_base INTEGER NOT NULL DEFAULT 0,
  quarantine_movement_group_id TEXT,
  disposition TEXT NOT NULL DEFAULT 'pending' CHECK (disposition IN ('pending','released_saleable','disposed','supplier_return')),
  disposition_reason TEXT,
  disposition_by TEXT,
  disposition_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (excursion_id, lot_id)
);
CREATE INDEX idx_temperature_excursion_lots_excursion ON temperature_excursion_lots(excursion_id);
CREATE INDEX idx_temperature_excursion_lots_lot ON temperature_excursion_lots(store_id, lot_id);

CREATE TABLE temperature_excursion_events (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  excursion_id TEXT NOT NULL REFERENCES temperature_excursions(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  disposition TEXT,
  qty_base INTEGER NOT NULL DEFAULT 0,
  lot_id TEXT,
  reason TEXT,
  actor_user_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_temperature_excursion_events_excursion ON temperature_excursion_events(excursion_id, created_at);

-- A supplier-return document can consume the excursion's supplier_return disposition hold.
-- excursion_hold_qty records how much of that return's qty came from the disposition hold:
-- it reduces the excursion hold while the return is live (draft/dispatched/settled) and is
-- ignored when the return is cancelled/rejected (the hold returns). Stock leaves quarantine as
-- returned only on dispatch; the link then keeps the disposition hold cleared.
ALTER TABLE supplier_returns ADD COLUMN excursion_hold_qty INTEGER NOT NULL DEFAULT 0 CHECK (excursion_hold_qty >= 0);

CREATE TRIGGER temperature_excursion_events_no_update BEFORE UPDATE ON temperature_excursion_events
BEGIN SELECT RAISE(ABORT, 'temperature_excursion_events is append-only'); END;
CREATE TRIGGER temperature_excursion_events_no_delete BEFORE DELETE ON temperature_excursion_events
BEGIN SELECT RAISE(ABORT, 'temperature_excursion_events is append-only'); END;

-- temperature_logs: measured values, identity and provenance are immutable. A correction adds a
-- new row (corrects_log_id) and supersedes the original via status/superseded_by_log_id.
CREATE TRIGGER temperature_logs_no_delete BEFORE DELETE ON temperature_logs
BEGIN SELECT RAISE(ABORT, 'temperature_logs is append-only: DELETE is not allowed'); END;
CREATE TRIGGER temperature_logs_no_measured_update BEFORE UPDATE ON temperature_logs
WHEN NEW.store_id IS NOT OLD.store_id
  OR NEW.location_id IS NOT OLD.location_id
  OR NEW.observed_at IS NOT OLD.observed_at
  OR NEW.recorded_at IS NOT OLD.recorded_at
  OR NEW.temp_milli_c IS NOT OLD.temp_milli_c
  OR NEW.min_temp_milli_c IS NOT OLD.min_temp_milli_c
  OR NEW.max_temp_milli_c IS NOT OLD.max_temp_milli_c
  OR NEW.source IS NOT OLD.source
  OR NEW.sensor_id IS NOT OLD.sensor_id
  OR NEW.operator_user_id IS NOT OLD.operator_user_id
  OR NEW.notes IS NOT OLD.notes
  OR NEW.external_ref IS NOT OLD.external_ref
  OR NEW.corrects_log_id IS NOT OLD.corrects_log_id
  OR NEW.id IS NOT OLD.id
BEGIN
  SELECT RAISE(ABORT, 'temperature_logs measured/identity columns are immutable: record a correction instead');
END;
`

const v10 = `
-- v10: SYS-15 signed offline update state.
-- update_jobs tracks one update attempt through its lifecycle:
--   validated (preflight token issued) -> backup_created -> applying ->
--   applied | failed | rolled_back. Rejected packages get a 'rejected' row.
-- The signed package is only applied after preflight + a pre-update encrypted
-- backup; a pending marker file survives a crash so startup can reconcile the
-- job (the migration itself runs in one SQLite transaction, so a crash rolls
-- the schema/data back automatically).
CREATE TABLE update_jobs (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  token_hash TEXT,
  package_id TEXT NOT NULL,
  package_version TEXT NOT NULL,
  package_kind TEXT NOT NULL CHECK (package_kind IN ('software','catalogue','configuration','combined','unknown')),
  package_sha256 TEXT NOT NULL,
  package_path TEXT,
  key_id TEXT,
  from_schema_version INTEGER NOT NULL,
  to_schema_version INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('validated','backup_created','applying','applied','failed','rolled_back','rejected')),
  backup_run_id TEXT,
  backup_path TEXT,
  backup_sha256 TEXT,
  error_code TEXT,
  error_message TEXT,
  summary_json TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX idx_update_jobs_store_created ON update_jobs(store_id, created_at);
CREATE INDEX idx_update_jobs_status ON update_jobs(status);
CREATE UNIQUE INDEX uq_update_jobs_token_hash ON update_jobs(token_hash) WHERE token_hash IS NOT NULL;
`

const v11 = `
-- v11: FIN-06 balanced accounting journals, expense-category mapping and accounting periods.
-- Journals are append-only, double-entry and idempotently generated from committed operational
-- documents: a journal entry has UNIQUE(store_id, source_type, source_id) so a retry/regeneration
-- never duplicates it. Every entry asserts debit_total = credit_total and > 0; every line has
-- exactly one of debit/credit > 0. Source documents (sales, purchases, returns, payments, expenses,
-- shifts, corrections) remain the authoritative records and are never rewritten by journals.
--
-- FIN-06 B1/B3 accounting-date contract: every operational document that creates a journal or a cash
-- movement carries the store business date on which it was accounted. This lets journals and the cash
-- reconciliation use ONE accounting date per source (no UTC-vs-IST drift), clamps reversals so a void or
-- backdated return can never be dated before the original sale, and lets cash movements sort with
-- their GL entries. Existing rows are backfilled deterministically from the linked document date or
-- the UTC created/closed/approved timestamp; services write the real business date from now on.
ALTER TABLE sale_voids ADD COLUMN business_date TEXT;
ALTER TABLE shifts ADD COLUMN business_date TEXT;
ALTER TABLE shifts ADD COLUMN closed_business_date TEXT;
ALTER TABLE expenses ADD COLUMN business_date TEXT;
ALTER TABLE shift_corrections ADD COLUMN business_date TEXT;
ALTER TABLE stock_counts ADD COLUMN approved_business_date TEXT;
ALTER TABLE supplier_return_events ADD COLUMN business_date TEXT;
ALTER TABLE cash_movements ADD COLUMN business_date TEXT;

UPDATE sale_voids SET business_date = substr(created_at, 1, 10) WHERE business_date IS NULL;
UPDATE shifts SET business_date = substr(opened_at, 1, 10) WHERE business_date IS NULL;
UPDATE shifts SET closed_business_date = substr(closed_at, 1, 10) WHERE closed_at IS NOT NULL AND closed_business_date IS NULL;
UPDATE expenses SET business_date = COALESCE((SELECT sh.business_date FROM shifts sh WHERE sh.id = expenses.shift_id), substr(created_at, 1, 10)) WHERE business_date IS NULL;
UPDATE shift_corrections SET business_date = COALESCE((SELECT le.doc_date FROM ledger_entries le WHERE le.id = shift_corrections.ledger_entry_id), substr(created_at, 1, 10)) WHERE business_date IS NULL;
UPDATE stock_counts SET approved_business_date = substr(approved_at, 1, 10) WHERE approved_at IS NOT NULL AND approved_business_date IS NULL;
UPDATE supplier_return_events SET business_date = CASE WHEN type = 'credit_note' THEN COALESCE((SELECT le.doc_date FROM ledger_entries le WHERE le.doc_type = 'supplier_return' AND le.doc_id = supplier_return_events.return_id AND le.entry_type = 'credit_note' ORDER BY le.rowid LIMIT 1), substr(created_at, 1, 10)) ELSE substr(created_at, 1, 10) END WHERE business_date IS NULL;
UPDATE cash_movements SET business_date = COALESCE(
  CASE type
    WHEN 'cash_sale' THEN (SELECT s.business_date FROM sales s WHERE s.id = cash_movements.reference_id)
    WHEN 'sale_refund' THEN (SELECT r.business_date FROM sale_returns r WHERE r.id = cash_movements.reference_id)
    WHEN 'sale_void_refund' THEN (SELECT CASE WHEN s.business_date >= v.business_date THEN s.business_date ELSE v.business_date END FROM sale_voids v JOIN sales s ON s.id = v.sale_id WHERE v.id = cash_movements.reference_id)
    WHEN 'receipt' THEN (SELECT p.business_date FROM payments p WHERE p.id = cash_movements.reference_id)
    WHEN 'supplier_payment' THEN (SELECT p.business_date FROM payments p WHERE p.id = cash_movements.reference_id OR p.reference = 'purchase:' || cash_movements.reference_id LIMIT 1)
    WHEN 'expense' THEN (SELECT e.business_date FROM expenses e WHERE e.id = cash_movements.reference_id)
    WHEN 'shift_correction' THEN (SELECT sc.business_date FROM shift_corrections sc WHERE sc.id = cash_movements.reference_id)
    WHEN 'opening' THEN (SELECT sh.business_date FROM shifts sh WHERE sh.id = cash_movements.shift_id)
  END,
  substr(created_at, 1, 10)
) WHERE business_date IS NULL;

CREATE TABLE expense_category_mappings (
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  category_key TEXT NOT NULL,
  category_label TEXT NOT NULL,
  account_code TEXT NOT NULL,
  updated_by TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (store_id, category_key)
);

CREATE TABLE journal_entries (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  entry_no TEXT NOT NULL,
  entry_date TEXT NOT NULL,
  period TEXT NOT NULL,
  source_type TEXT NOT NULL,
  source_id TEXT NOT NULL,
  source_ref TEXT,
  description TEXT NOT NULL,
  reverses_entry_id TEXT REFERENCES journal_entries(id) ON DELETE RESTRICT,
  debit_total_paise INTEGER NOT NULL CHECK (debit_total_paise > 0),
  credit_total_paise INTEGER NOT NULL CHECK (credit_total_paise > 0),
  created_by TEXT,
  created_at TEXT NOT NULL,
  CHECK (debit_total_paise = credit_total_paise),
  UNIQUE (store_id, entry_no),
  UNIQUE (store_id, source_type, source_id)
);
CREATE INDEX idx_journal_entries_date ON journal_entries(store_id, entry_date);
CREATE INDEX idx_journal_entries_period ON journal_entries(store_id, period);
CREATE INDEX idx_journal_entries_reversal ON journal_entries(store_id, reverses_entry_id);

CREATE TABLE journal_lines (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  entry_id TEXT NOT NULL REFERENCES journal_entries(id) ON DELETE RESTRICT,
  line_no INTEGER NOT NULL,
  account_code TEXT NOT NULL,
  account_name TEXT NOT NULL,
  account_type TEXT NOT NULL CHECK (account_type IN ('asset','liability','equity','income','expense')),
  debit_paise INTEGER NOT NULL DEFAULT 0 CHECK (debit_paise >= 0),
  credit_paise INTEGER NOT NULL DEFAULT 0 CHECK (credit_paise >= 0),
  party_type TEXT CHECK (party_type IS NULL OR party_type IN ('customer','supplier')),
  party_id TEXT,
  party_name TEXT,
  description TEXT,
  created_at TEXT NOT NULL,
  CHECK ((debit_paise > 0 AND credit_paise = 0) OR (credit_paise > 0 AND debit_paise = 0)),
  UNIQUE (entry_id, line_no)
);
CREATE INDEX idx_journal_lines_entry ON journal_lines(entry_id);
CREATE INDEX idx_journal_lines_account ON journal_lines(store_id, account_code);

CREATE TABLE accounting_periods (
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  period TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  closed_by TEXT REFERENCES users(id) ON DELETE RESTRICT,
  closed_at TEXT,
  reopened_by TEXT REFERENCES users(id) ON DELETE RESTRICT,
  reopened_at TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (store_id, period)
);

CREATE TRIGGER journal_entries_no_update BEFORE UPDATE ON journal_entries
BEGIN SELECT RAISE(ABORT, 'journal_entries is append-only'); END;
CREATE TRIGGER journal_entries_no_delete BEFORE DELETE ON journal_entries
BEGIN SELECT RAISE(ABORT, 'journal_entries is append-only'); END;
CREATE TRIGGER journal_lines_no_update BEFORE UPDATE ON journal_lines
BEGIN SELECT RAISE(ABORT, 'journal_lines is append-only'); END;
CREATE TRIGGER journal_lines_no_delete BEFORE DELETE ON journal_lines
BEGIN SELECT RAISE(ABORT, 'journal_lines is append-only'); END;
`

const v12 = `
-- v12 (CRM-04): staff-entered phone/messaging orders with pickup/delivery
-- lifecycle, catalogue lines, holds, deposits and linked invoices.
-- Renumbered from the branch-local v9 placeholder onto the next free slot after
-- v11 (cold storage v9, offline updates v10, accounting journals v11); v5-v11
-- are unchanged and this migration only appends its own tables/indexes.
--
-- An order is staff-entered from a phone call or an approved messaging channel
-- (WhatsApp/SMS); there is no online messaging integration or callback and no
-- outbound message is sent. Caller name/phone are minimal contact data with an
-- explicit contact-consent flag; the store business date is the order date.
--
-- Stock holds reuse the shared reservations table (source_type='staff_order',
-- source_id=order id); a sale consumes them through the normal
-- reservationIds consume-on-sale path. Fulfilment is tracked cumulatively
-- through staff_order_sales links to posted invoices.
CREATE TABLE staff_orders (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  order_no TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'phone' CHECK (source IN ('phone','whatsapp','sms','other')),
  customer_id TEXT REFERENCES customers(id) ON DELETE RESTRICT,
  customer_name TEXT NOT NULL,
  customer_phone TEXT NOT NULL,
  consent_contact INTEGER NOT NULL DEFAULT 0,
  consent_note TEXT,
  fulfillment_type TEXT NOT NULL DEFAULT 'pickup' CHECK (fulfillment_type IN ('pickup','delivery')),
  delivery_address TEXT,
  delivery_window TEXT,
  prescription_id TEXT REFERENCES prescriptions(id) ON DELETE RESTRICT,
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting','partially_ready','ready','dispatched','completed','cancelled')),
  order_date TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  ready_at TEXT,
  dispatched_at TEXT,
  completed_at TEXT,
  cancelled_at TEXT,
  cancelled_by TEXT,
  cancel_reason TEXT,
  sale_id TEXT REFERENCES sales(id) ON DELETE RESTRICT,
  linked_at TEXT,
  UNIQUE (store_id, order_no)
);
CREATE INDEX idx_staff_orders_store_status ON staff_orders(store_id, status);
CREATE INDEX idx_staff_orders_customer ON staff_orders(store_id, customer_id);
CREATE INDEX idx_staff_orders_phone ON staff_orders(store_id, customer_phone);
CREATE INDEX idx_staff_orders_sale ON staff_orders(store_id, sale_id);

CREATE TABLE staff_order_lines (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES staff_orders(id) ON DELETE CASCADE,
  line_no INTEGER NOT NULL,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  unit_code TEXT NOT NULL,
  qty_units INTEGER NOT NULL CHECK (qty_units > 0),
  qty_base INTEGER NOT NULL CHECK (qty_base > 0),
  ready_qty_base INTEGER NOT NULL DEFAULT 0 CHECK (ready_qty_base >= 0),
  fulfilled_qty_base INTEGER NOT NULL DEFAULT 0 CHECK (fulfilled_qty_base >= 0),
  sale_line_id TEXT,
  notes TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (order_id, line_no),
  UNIQUE (order_id, product_id)
);
CREATE INDEX idx_staff_order_lines_order ON staff_order_lines(order_id);
CREATE INDEX idx_staff_order_lines_product ON staff_order_lines(product_id);

CREATE TABLE staff_order_events (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  order_id TEXT NOT NULL REFERENCES staff_orders(id) ON DELETE RESTRICT,
  action TEXT NOT NULL,
  actor_user_id TEXT,
  note TEXT,
  metadata_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_staff_order_events_order ON staff_order_events(order_id, created_at);

-- Deposit/prepayment links: each deposit is a real finance customer receipt
-- (ledger_entries + payments + a cash movement on the open shift for cash).
-- Unapplied value is derived from the payment's remaining allocations, so an
-- advance auto-allocated to older dues is never double-counted.
CREATE TABLE staff_order_deposits (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  order_id TEXT NOT NULL REFERENCES staff_orders(id) ON DELETE RESTRICT,
  amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
  mode TEXT NOT NULL CHECK (mode IN ('cash','upi','card','bank')),
  reference TEXT,
  note TEXT,
  payment_id TEXT NOT NULL UNIQUE REFERENCES payments(id) ON DELETE RESTRICT,
  ledger_entry_id TEXT NOT NULL REFERENCES ledger_entries(id) ON DELETE RESTRICT,
  received_by TEXT NOT NULL,
  received_at TEXT NOT NULL
);
CREATE INDEX idx_staff_order_deposits_order ON staff_order_deposits(order_id);

-- Posted invoices linked to an order (multiple partial invoices allowed).
CREATE TABLE staff_order_sales (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  order_id TEXT NOT NULL REFERENCES staff_orders(id) ON DELETE RESTRICT,
  sale_id TEXT NOT NULL REFERENCES sales(id) ON DELETE RESTRICT,
  amount_paise INTEGER NOT NULL DEFAULT 0,
  linked_by TEXT NOT NULL,
  linked_at TEXT NOT NULL,
  UNIQUE (order_id, sale_id)
);
CREATE INDEX idx_staff_order_sales_order ON staff_order_sales(order_id);
CREATE INDEX idx_staff_order_sales_sale ON staff_order_sales(sale_id);
-- One posted invoice can fulfil at most one staff order (partial invoices = many sales per
-- order, never one sale across two orders). Service rejects with 409 SALE_ALREADY_LINKED;
-- this unique index is the DB backstop (and the service maps a unique race to the same 409).
CREATE UNIQUE INDEX uq_staff_order_sales_store_sale ON staff_order_sales(store_id, sale_id);

-- Append-only history: order events can never be edited or deleted; invoice links and
-- deposit receipt links can never be deleted (voids keep the history row; receipts stay on
-- the customer ledger). A direct UPDATE on staff_order_events aborts; DELETE aborts on all
-- three history tables. (UPDATES to staff_order_sales/deposits are not part of any service path.)
CREATE TRIGGER staff_order_events_no_update BEFORE UPDATE ON staff_order_events
BEGIN SELECT RAISE(ABORT, 'staff_order_events is append-only'); END;
CREATE TRIGGER staff_order_events_no_delete BEFORE DELETE ON staff_order_events
BEGIN SELECT RAISE(ABORT, 'staff_order_events is append-only'); END;
CREATE TRIGGER staff_order_sales_no_delete BEFORE DELETE ON staff_order_sales
BEGIN SELECT RAISE(ABORT, 'staff_order_sales is append-only; retain invoice link history'); END;
CREATE TRIGGER staff_order_deposits_no_delete BEFORE DELETE ON staff_order_deposits
BEGIN SELECT RAISE(ABORT, 'staff_order_deposits is append-only; retain deposit receipt links'); END;
`

/**
 * v13 — SYS-16 external-service degradation/retry contracts (renumbered from the
 * branch-local v9 after #122/#121/#125/#126 took v9..v12 on main).
 *
 * `outbox` becomes the durable record of authorized external operations with
 * explicit states: unavailable (capability down), queued (accepted, waiting),
 * pending (attempted, outcome not yet confirmed), confirmed, failed, cancelled.
 * It gains the retry/backoff fields, the provider acknowledgement identity and
 * the local source identity/timestamp. `outbox_attempts` keeps every provider
 * attempt (including timeouts and invalid acknowledgements) so a retry never
 * loses history. The rebuild carries any pre-v13 rows through the new state
 * names (pending→queued, sent→confirmed, failed/cancelled preserved). The
 * baseline `outbox.kind` had no CHECK, so unknown legacy kinds are carried over
 * verbatim instead of failing the upgrade; only the four known kinds are ever
 * written by the service or dispatched automatically.
 */
const v13 = `
CREATE TABLE outbox_v13 (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  -- Deliberately not CHECK-constrained: pre-v13 outbox.kind had no CHECK, so an unknown legacy
  -- kind must be carried over verbatim (never auto-dispatched) instead of failing the upgrade.
  -- New writes are limited to the four known kinds by the service/API validation.
  kind TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('unavailable','queued','pending','confirmed','failed','cancelled')),
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  next_attempt_at TEXT,
  last_attempt_at TEXT,
  last_error_code TEXT,
  last_error TEXT,
  external_ref TEXT,
  provider TEXT,
  provider_status TEXT,
  provider_acknowledged_at TEXT,
  source_type TEXT,
  source_id TEXT,
  source_created_at TEXT,
  confirmed_by TEXT,
  confirmed_at TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (store_id, idempotency_key)
);
INSERT INTO outbox_v13 (id, store_id, kind, idempotency_key, payload_json, status, attempts, max_attempts, next_attempt_at,
  last_error, external_ref, provider, source_created_at, created_at, updated_at)
  SELECT id, store_id, kind, idempotency_key, payload_json,
    CASE status WHEN 'sent' THEN 'confirmed' WHEN 'pending' THEN 'queued' ELSE status END,
    attempts, 3, next_attempt_at, last_error, external_ref, 'legacy', created_at, created_at, updated_at
  FROM outbox;
DROP TABLE outbox;
ALTER TABLE outbox_v13 RENAME TO outbox;
CREATE INDEX idx_outbox_store_status ON outbox(store_id, status, next_attempt_at);
CREATE INDEX idx_outbox_source ON outbox(store_id, source_type, source_id);
CREATE INDEX idx_outbox_kind ON outbox(store_id, kind, status);

CREATE TABLE outbox_attempts (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  outbox_id TEXT NOT NULL REFERENCES outbox(id) ON DELETE RESTRICT,
  attempt_no INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('in_flight','acknowledged','rejected','invalid','timeout','unavailable','error')),
  error_code TEXT,
  message TEXT,
  provider_ref TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (outbox_id, attempt_no)
);
CREATE INDEX idx_outbox_attempts_outbox ON outbox_attempts(outbox_id, attempt_no);
CREATE TRIGGER outbox_attempts_no_delete BEFORE DELETE ON outbox_attempts
BEGIN SELECT RAISE(ABORT, 'outbox_attempts is append-only'); END;
`

// v14 (PUR-08): authored as v9 on top of main v1..v8, then v10 after #122;
// renumbered to v14 when #121 v10, #125 v11, #126 v12 and #124 v13 merged.
// Keep this additive migration at the next contiguous version if another
// branch merges ahead of this PR.
const v14 = `
-- PUR-08 desktop fallback: bounded offline PDF-text / CPU bitmap-OCR extraction
-- jobs. The original document is stored encrypted in attachments; job rows
-- carry only metadata, progress, diagnostics and versioned extraction evidence.
CREATE TABLE desktop_extract_jobs (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  filename TEXT NOT NULL,
  mime TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  source_sha256 TEXT NOT NULL,
  source_attachment_id TEXT,
  mode TEXT NOT NULL DEFAULT 'auto' CHECK (mode IN ('auto','text','ocr')),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','completed','failed','cancelled')),
  stage TEXT NOT NULL DEFAULT 'queued',
  progress_pct INTEGER NOT NULL DEFAULT 0 CHECK (progress_pct >= 0 AND progress_pct <= 100),
  pages_total INTEGER NOT NULL DEFAULT 0,
  pages_done INTEGER NOT NULL DEFAULT 0,
  engine TEXT,
  evidence_version INTEGER NOT NULL DEFAULT 1,
  scan_id TEXT,
  scan_record_id TEXT,
  review_required INTEGER NOT NULL DEFAULT 0,
  result_json TEXT,
  error_code TEXT,
  error_message TEXT,
  diagnostics_json TEXT NOT NULL DEFAULT '{}',
  retry_of TEXT,
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  requested_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  updated_at TEXT NOT NULL,
  cancelled_by TEXT,
  cancelled_at TEXT
);
CREATE INDEX idx_desktop_extract_jobs_store ON desktop_extract_jobs(store_id, created_at);
CREATE INDEX idx_desktop_extract_jobs_status ON desktop_extract_jobs(store_id, status);
`

const v15 = `
-- v15: ON-03 guided legacy ERP migration runs (final merge-order version after
-- main v9..v14; renumbered from branch-local v9).
-- A migration run is a guided wrapper around an ON-02 import batch: it records
-- the source preset/field mappings, original-file fingerprint, cutover as-of
-- date, expected reconciliation totals + discrepancy resolutions, the required
-- pre-migration backup and the immutable approved cutover report. Business
-- rows still post only through the ON-02 approval path (same transaction).
CREATE TABLE migration_runs (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  import_batch_id TEXT NOT NULL REFERENCES import_batches(id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'staged' CHECK (status IN ('staged','approved','cancelled')),
  preset_id TEXT,
  preset_name TEXT,
  source_label TEXT,
  as_of_date TEXT NOT NULL,
  source_fingerprint TEXT NOT NULL,
  files_json TEXT NOT NULL DEFAULT '[]',
  expected_json TEXT NOT NULL DEFAULT '{}',
  pre_backup_json TEXT,
  report_json TEXT,
  notes TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  approved_by TEXT,
  approved_at TEXT,
  cancelled_by TEXT,
  cancelled_at TEXT,
  UNIQUE (store_id, import_batch_id)
);
CREATE INDEX idx_migration_runs_store_created ON migration_runs(store_id, created_at);
-- A source document fingerprint can be cut over only once per store.
CREATE UNIQUE INDEX uq_migration_runs_approved_fingerprint ON migration_runs(store_id, source_fingerprint) WHERE status = 'approved';
-- Approved migration runs are immutable evidence: DB backstop for the service
-- discipline. Staged rows remain editable/cancellable; approved rows may never
-- be updated (report/status/audit identity) or deleted.
CREATE TRIGGER migration_runs_approved_no_update BEFORE UPDATE ON migration_runs
WHEN OLD.status = 'approved'
BEGIN
  SELECT RAISE(ABORT, 'MIGRATION_RUN_IMMUTABLE: an approved migration run cannot be updated');
END;
CREATE TRIGGER migration_runs_approved_no_delete BEFORE DELETE ON migration_runs
WHEN OLD.status = 'approved'
BEGIN
  SELECT RAISE(ABORT, 'MIGRATION_RUN_IMMUTABLE: an approved migration run cannot be deleted');
END;
`


const v16 = `
-- v16: MD-06 composition reference lookup with prescriber authorization.
-- BRANCH-LOCAL PLACEHOLDER version (main ends at v15); wave merge order assigns
-- the final slot. Adds the Rx substitution workflow/evidence and sale-line
-- references; composition matching itself is derived from the existing
-- products.composition_json + strength/route/form/release fields (no duplicate
-- ingredient master).
CREATE TABLE rx_substitutions (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  prescription_id TEXT NOT NULL REFERENCES prescriptions(id) ON DELETE RESTRICT,
  prescription_line_id TEXT NOT NULL REFERENCES prescription_lines(id) ON DELETE RESTRICT,
  original_product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  replacement_product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'requested' CHECK (status IN ('requested','prescriber_approved','verified','rejected','cancelled')),
  reason TEXT,
  match_key TEXT NOT NULL,
  match_basis_json TEXT NOT NULL DEFAULT '[]',
  original_product_snapshot_json TEXT NOT NULL,
  replacement_product_snapshot_json TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  requested_at TEXT NOT NULL,
  prescriber_approval_method TEXT,
  prescriber_approval_reference TEXT,
  prescriber_approval_at TEXT,
  prescriber_approval_notes TEXT,
  prescriber_approval_recorded_by TEXT,
  prescriber_approval_recorded_at TEXT,
  verified_by TEXT,
  verified_at TEXT,
  verification_note TEXT,
  rejected_by TEXT,
  rejected_at TEXT,
  rejection_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- Only one active substitution request per prescription line + replacement.
CREATE UNIQUE INDEX uq_rx_substitutions_active ON rx_substitutions(store_id, prescription_line_id, replacement_product_id) WHERE status IN ('requested','prescriber_approved','verified');
CREATE INDEX idx_rx_substitutions_store_status ON rx_substitutions(store_id, status, created_at);
CREATE INDEX idx_rx_substitutions_prescription ON rx_substitutions(prescription_id, created_at);
CREATE INDEX idx_rx_substitutions_line ON rx_substitutions(prescription_line_id);
CREATE INDEX idx_rx_substitutions_replacement ON rx_substitutions(store_id, replacement_product_id, status);
-- A verified/rejected substitution is evidence: no further edits; no row may be
-- deleted (invoice/prescription references must remain resolvable).
CREATE TRIGGER rx_substitutions_terminal_no_update BEFORE UPDATE ON rx_substitutions
WHEN OLD.status IN ('verified','rejected','cancelled')
BEGIN
  SELECT RAISE(ABORT, 'RX_SUBSTITUTION_IMMUTABLE: a verified, rejected or cancelled substitution cannot be changed');
END;
CREATE TRIGGER rx_substitutions_identity_no_update BEFORE UPDATE ON rx_substitutions
WHEN NEW.prescription_id <> OLD.prescription_id
  OR NEW.prescription_line_id <> OLD.prescription_line_id
  OR NEW.original_product_id <> OLD.original_product_id
  OR NEW.replacement_product_id <> OLD.replacement_product_id
  OR NEW.match_key <> OLD.match_key
  OR NEW.match_basis_json <> OLD.match_basis_json
  OR NEW.original_product_snapshot_json <> OLD.original_product_snapshot_json
  OR NEW.replacement_product_snapshot_json <> OLD.replacement_product_snapshot_json
  OR NEW.requested_by <> OLD.requested_by
  OR NEW.requested_at <> OLD.requested_at
BEGIN
  SELECT RAISE(ABORT, 'RX_SUBSTITUTION_IDENTITY_IMMUTABLE: the original request and chosen product cannot be rewritten');
END;
CREATE TRIGGER rx_substitutions_no_delete BEFORE DELETE ON rx_substitutions
BEGIN
  SELECT RAISE(ABORT, 'RX_SUBSTITUTION_IMMUTABLE: substitution evidence cannot be deleted');
END;
-- Sale-line references retain the original request + chosen product on the invoice.
-- No ON DELETE action: referenced substitution evidence is never deleted.
ALTER TABLE sale_lines ADD COLUMN substitution_id TEXT REFERENCES rx_substitutions(id);
ALTER TABLE sale_lines ADD COLUMN substituted_for_product_id TEXT REFERENCES products(id);
CREATE INDEX idx_sale_lines_substitution ON sale_lines(substitution_id) WHERE substitution_id IS NOT NULL;
`

const v17 = `
-- v17: EXP-05 expiry exposure, aging and realized-recovery reporting — staff follow-up tasks.
-- A follow-up task assigns accountability for a lot (and optionally a specific supplier return/claim)
-- to an active staff user. The report derives its "owner" dimension from the latest OPEN task for a lot
-- (or claim), while closed tasks remain as history. Tasks are mutable workflow records (unlike stock
-- or ledger documents): status transitions open -> done/cancelled and reopen to open are audited.
CREATE TABLE expiry_followup_tasks (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  lot_id TEXT NOT NULL REFERENCES lots(id) ON DELETE RESTRICT,
  supplier_return_id TEXT REFERENCES supplier_returns(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  note TEXT,
  assignee_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','done','cancelled')),
  due_date TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_by TEXT,
  updated_at TEXT NOT NULL,
  closed_by TEXT,
  closed_at TEXT
);
CREATE INDEX idx_expiry_followups_store_status ON expiry_followup_tasks(store_id, status);
CREATE INDEX idx_expiry_followups_lot ON expiry_followup_tasks(store_id, lot_id);
CREATE INDEX idx_expiry_followups_return ON expiry_followup_tasks(store_id, supplier_return_id);

-- Workflow history is retained: tasks are mutable (status, assignee, due date, note) but rows are never
-- deleted; complete/cancel instead. Reopen is a status transition, not a new row.
CREATE TRIGGER expiry_followup_tasks_no_delete BEFORE DELETE ON expiry_followup_tasks
BEGIN
  SELECT RAISE(ABORT, 'expiry_followup_tasks history is retained; complete or cancel the task instead of deleting it');
END;
`

const v18 = `
-- v18 (POS-11): customer discounts, non-drug offers and institutional quotations.
-- Wave-2 merge order: v16 MD-06, v17 EXP-05, v18 POS-11 (final slot after #131/#132).
-- Additive only:
-- new offer/quotation/sale-offer tables, one nullable customer category column,
-- two defaulted/nullable sale columns, and append-only history triggers. No
-- existing row is rewritten.
--
-- Offers are authorized pricing rules (owner-managed, effective-dated, eligible
-- by customer selectors / product / product category / sale unit / minimum sale
-- units, with priority, stacking/exclusivity and an optional per-line cap).
-- Non-drug promotions only ever apply to OTC, non-prescription lines. Applied
-- discount is recorded as a line discount through the normal priceBill engine,
-- with the authorized offer portion stored separately (sale_lines.offer_discount_paise)
-- so cashier discount thresholds apply only to manual discounts.
--
-- Quotations are institutional negotiated quotes: their pricing snapshot is
-- frozen for their validity window and revalidated (price basis + lot
-- availability + Rx gate) when converted into a normal sale.
ALTER TABLE customers ADD COLUMN customer_category TEXT;

CREATE TABLE discount_offers (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('customer_discount','non_drug_promotion')),
  description TEXT,
  customer_id TEXT REFERENCES customers(id) ON DELETE RESTRICT,
  customer_type TEXT CHECK (customer_type IN ('individual','business')),
  customer_category TEXT,
  product_id TEXT REFERENCES products(id) ON DELETE RESTRICT,
  product_category TEXT,
  unit_code TEXT,
  min_qty_units INTEGER NOT NULL DEFAULT 0 CHECK (min_qty_units >= 0),
  discount_bp INTEGER NOT NULL DEFAULT 0 CHECK (discount_bp >= 0 AND discount_bp <= 10000),
  flat_per_unit_paise INTEGER NOT NULL DEFAULT 0 CHECK (flat_per_unit_paise >= 0),
  max_discount_paise INTEGER CHECK (max_discount_paise IS NULL OR max_discount_paise > 0),
  priority INTEGER NOT NULL DEFAULT 0,
  stackable INTEGER NOT NULL DEFAULT 1 CHECK (stackable IN (0,1)),
  valid_from TEXT NOT NULL,
  valid_to TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (store_id, code),
  CHECK (discount_bp > 0 OR flat_per_unit_paise > 0),
  CHECK (valid_to >= valid_from)
);
CREATE INDEX idx_discount_offers_store_status ON discount_offers(store_id, status, valid_from, valid_to);
CREATE INDEX idx_discount_offers_customer ON discount_offers(store_id, customer_id);

CREATE TABLE quotations (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  quote_no TEXT NOT NULL,
  customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
  customer_snapshot_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','accepted','converted','cancelled')),
  valid_from TEXT NOT NULL,
  valid_until TEXT NOT NULL,
  notes TEXT,
  terms TEXT,
  prescription_id TEXT REFERENCES prescriptions(id) ON DELETE RESTRICT,
  pricing_snapshot_json TEXT NOT NULL,
  quoted_total_paise INTEGER NOT NULL CHECK (quoted_total_paise >= 0),
  quoted_taxable_paise INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  accepted_at TEXT,
  accepted_by TEXT,
  acceptance_note TEXT,
  converted_at TEXT,
  converted_by TEXT,
  converted_sale_id TEXT REFERENCES sales(id) ON DELETE RESTRICT,
  cancelled_at TEXT,
  cancelled_by TEXT,
  cancel_reason TEXT,
  UNIQUE (store_id, quote_no),
  CHECK (valid_until >= valid_from)
);
CREATE INDEX idx_quotations_store_status ON quotations(store_id, status, valid_until);
CREATE INDEX idx_quotations_customer ON quotations(store_id, customer_id);

CREATE TABLE quotation_lines (
  id TEXT PRIMARY KEY,
  quotation_id TEXT NOT NULL REFERENCES quotations(id) ON DELETE RESTRICT,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  line_no INTEGER NOT NULL,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  product_snapshot_json TEXT NOT NULL,
  unit_code TEXT NOT NULL,
  qty_units INTEGER NOT NULL CHECK (qty_units > 0),
  qty_base INTEGER NOT NULL CHECK (qty_base > 0),
  unit_mrp_paise INTEGER NOT NULL,
  unit_price_paise INTEGER NOT NULL,
  gross_paise INTEGER NOT NULL,
  discount_paise INTEGER NOT NULL DEFAULT 0,
  taxable_paise INTEGER NOT NULL,
  tax_rate_bp INTEGER NOT NULL,
  tax_inclusive INTEGER NOT NULL,
  cgst_paise INTEGER NOT NULL DEFAULT 0,
  sgst_paise INTEGER NOT NULL DEFAULT 0,
  igst_paise INTEGER NOT NULL DEFAULT 0,
  line_total_paise INTEGER NOT NULL,
  notes TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (quotation_id, line_no),
  UNIQUE (quotation_id, product_id)
);
CREATE INDEX idx_quotation_lines_quotation ON quotation_lines(quotation_id);

ALTER TABLE sales ADD COLUMN quotation_id TEXT REFERENCES quotations(id) ON DELETE RESTRICT;
CREATE INDEX idx_sales_quotation ON sales(quotation_id);
ALTER TABLE sale_lines ADD COLUMN offer_discount_paise INTEGER NOT NULL DEFAULT 0 CHECK (offer_discount_paise >= 0);

CREATE TABLE sale_offers (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  sale_id TEXT NOT NULL REFERENCES sales(id) ON DELETE RESTRICT,
  offer_id TEXT NOT NULL REFERENCES discount_offers(id) ON DELETE RESTRICT,
  offer_code TEXT NOT NULL,
  offer_name TEXT NOT NULL,
  offer_kind TEXT NOT NULL,
  discount_paise INTEGER NOT NULL CHECK (discount_paise > 0),
  allocation_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (sale_id, offer_id)
);
CREATE INDEX idx_sale_offers_sale ON sale_offers(sale_id);
CREATE INDEX idx_sale_offers_offer ON sale_offers(offer_id);

-- Auditable history: offers are archived, never deleted; applied-offer links are
-- append-only; quotation documents/lines are cancelled, never deleted.
CREATE TRIGGER discount_offers_no_delete BEFORE DELETE ON discount_offers
BEGIN SELECT RAISE(ABORT, 'discount_offers cannot be deleted; archive instead'); END;
CREATE TRIGGER sale_offers_no_update BEFORE UPDATE ON sale_offers
BEGIN SELECT RAISE(ABORT, 'sale_offers is append-only'); END;
CREATE TRIGGER sale_offers_no_delete BEFORE DELETE ON sale_offers
BEGIN SELECT RAISE(ABORT, 'sale_offers is append-only'); END;
CREATE TRIGGER quotation_lines_no_delete BEFORE DELETE ON quotation_lines
BEGIN SELECT RAISE(ABORT, 'quotation_lines cannot be deleted; issue a new quotation'); END;
CREATE TRIGGER quotations_no_delete BEFORE DELETE ON quotations
BEGIN SELECT RAISE(ABORT, 'quotations cannot be deleted; cancel instead'); END;`

const v22 = `
-- v22: SYS-12 (#82) configurable print templates, printer/paper profiles and
-- print-attempt history for receipts and stockist invoice/challan/order/
-- collection-statement documents.
--
-- Final wave slot v22 after #134 catalogue provenance v19, #133 mobile owner
-- reports v20 and STK-01 wholesale pricing/trade schemes v21 (EXP-05 v17,
-- POS-11 v18 precede them). Additive only: new print_templates/print_attempts
-- tables, indexes, and integrity triggers; no existing row is rewritten.
--
-- print_templates is the saved printer/paper/layout profile (paper, copies,
-- margins, ordered columns, print options). print_attempts is the print/reprint
-- history: one row per prepared attempt, with the template snapshot and a hash
-- of the immutable document snapshot. Nothing here writes sales, stock, ledger
-- or tax rows: a print attempt is an audited render, never a business posting.
-- Existing append-only print_events stays the sale-receipt print log; sale-linked
-- attempts in this table are mirrored into print_events with the same id.
CREATE TABLE print_templates (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  document_type TEXT NOT NULL CHECK (document_type IN ('receipt','invoice','challan','order','collection_statement')),
  paper TEXT NOT NULL CHECK (paper IN ('thermal_58','thermal_80','a4','stockist_10x12','stockist_10x6')),
  printer_name TEXT,
  copies INTEGER NOT NULL DEFAULT 1 CHECK (copies BETWEEN 1 AND 5),
  margin_top_mm REAL NOT NULL DEFAULT 4 CHECK (margin_top_mm >= 0 AND margin_top_mm <= 40),
  margin_right_mm REAL NOT NULL DEFAULT 4 CHECK (margin_right_mm >= 0 AND margin_right_mm <= 40),
  margin_bottom_mm REAL NOT NULL DEFAULT 4 CHECK (margin_bottom_mm >= 0 AND margin_bottom_mm <= 40),
  margin_left_mm REAL NOT NULL DEFAULT 4 CHECK (margin_left_mm >= 0 AND margin_left_mm <= 40),
  columns_json TEXT NOT NULL DEFAULT '[]',
  options_json TEXT NOT NULL DEFAULT '{}',
  is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0,1)),
  is_builtin INTEGER NOT NULL DEFAULT 0 CHECK (is_builtin IN (0,1)),
  notes TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT,
  UNIQUE (store_id, name)
);
CREATE UNIQUE INDEX idx_print_templates_default ON print_templates(store_id, document_type) WHERE is_default = 1;
CREATE INDEX idx_print_templates_store ON print_templates(store_id, document_type);

CREATE TABLE print_attempts (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  document_type TEXT NOT NULL CHECK (document_type IN ('receipt','invoice','challan','order','collection_statement')),
  document_id TEXT NOT NULL,
  document_no TEXT,
  document_date TEXT,
  template_id TEXT,
  template_name TEXT NOT NULL,
  template_snapshot_json TEXT NOT NULL,
  document_snapshot_json TEXT NOT NULL,
  paper TEXT NOT NULL,
  copies INTEGER NOT NULL CHECK (copies BETWEEN 1 AND 5),
  action TEXT NOT NULL CHECK (action IN ('print','reprint')),
  attempt_no INTEGER NOT NULL CHECK (attempt_no >= 1),
  status TEXT NOT NULL DEFAULT 'prepared' CHECK (status IN ('prepared','attempted','confirmed','failed')),
  reprint_of TEXT REFERENCES print_attempts(id) ON DELETE RESTRICT,
  idempotency_key TEXT,
  request_fingerprint TEXT NOT NULL,
  reason TEXT,
  note TEXT,
  failure_reason TEXT,
  document_snapshot_sha256 TEXT NOT NULL,
  actor_user_id TEXT,
  created_at TEXT NOT NULL,
  attempted_at TEXT,
  confirmed_at TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE (store_id, idempotency_key),
  UNIQUE (store_id, document_type, document_id, attempt_no)
);
CREATE INDEX idx_print_attempts_doc ON print_attempts(store_id, document_type, document_id, attempt_no);
CREATE INDEX idx_print_attempts_recent ON print_attempts(store_id, created_at DESC);

-- Integrity guards (SYS-12 review): attempt identity, document/template snapshots,
-- hash, action/attempt numbering, idempotency binding and actor are immutable once
-- written; only the status workflow columns (status, failure_reason, note,
-- attempted_at, confirmed_at, updated_at) may change while an attempt is
-- prepared/attempted. Confirmed/failed attempts are final and can never change
-- (reprint the original for a new attempt). Rows are never deleted; print history
-- is retained. Compare nullable identity columns with IS NOT so NULL -> value
-- changes are rejected too.
CREATE TRIGGER print_attempts_no_delete BEFORE DELETE ON print_attempts
BEGIN SELECT RAISE(ABORT, 'print_attempts history is retained; reprint the original instead of deleting an attempt'); END;

CREATE TRIGGER print_attempts_final_no_update BEFORE UPDATE ON print_attempts
WHEN OLD.status IN ('confirmed','failed')
BEGIN SELECT RAISE(ABORT, 'print_attempts final attempts are immutable; reprint the original for a new attempt'); END;

CREATE TRIGGER print_attempts_identity_no_update BEFORE UPDATE ON print_attempts
WHEN
  NEW.id IS NOT OLD.id OR
  NEW.store_id IS NOT OLD.store_id OR
  NEW.document_type IS NOT OLD.document_type OR
  NEW.document_id IS NOT OLD.document_id OR
  NEW.document_no IS NOT OLD.document_no OR
  NEW.document_date IS NOT OLD.document_date OR
  NEW.template_id IS NOT OLD.template_id OR
  NEW.template_name IS NOT OLD.template_name OR
  NEW.template_snapshot_json IS NOT OLD.template_snapshot_json OR
  NEW.document_snapshot_json IS NOT OLD.document_snapshot_json OR
  NEW.paper IS NOT OLD.paper OR
  NEW.copies IS NOT OLD.copies OR
  NEW.action IS NOT OLD.action OR
  NEW.attempt_no IS NOT OLD.attempt_no OR
  NEW.reprint_of IS NOT OLD.reprint_of OR
  NEW.idempotency_key IS NOT OLD.idempotency_key OR
  NEW.request_fingerprint IS NOT OLD.request_fingerprint OR
  NEW.document_snapshot_sha256 IS NOT OLD.document_snapshot_sha256 OR
  NEW.actor_user_id IS NOT OLD.actor_user_id OR
  NEW.created_at IS NOT OLD.created_at OR
  NEW.reason IS NOT OLD.reason
BEGIN SELECT RAISE(ABORT, 'print_attempts identity and snapshot columns are immutable'); END;
`


const v19 = `
-- v19: MD-05 verified catalogue provenance and versioned updates (final wave slot after
-- MD-06 v16, EXP-05 v17 and POS-11 v18 on main). Adds source/version/verification provenance
-- per critical catalogue field, append-only product/classification version
-- snapshots with diffs, import/package batches (rejected rows retained), and a
-- reviewer queue for new/disputed/unverified catalogue data. Historical sales
-- keep their own line/rule snapshots; nothing here rewrites them.
CREATE TABLE catalogue_import_batches (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  batch_no TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('manual_feed','signed_package')),
  source_label TEXT NOT NULL,
  source_ref TEXT,
  source_version TEXT NOT NULL,
  package_id TEXT,
  package_version TEXT,
  package_sha256 TEXT,
  content_hash TEXT NOT NULL,
  received_by TEXT,
  received_at TEXT NOT NULL,
  applied_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('applied','partially_applied','awaiting_review','rejected')),
  rows_total INTEGER NOT NULL DEFAULT 0,
  rows_applied INTEGER NOT NULL DEFAULT 0,
  rows_rejected INTEGER NOT NULL DEFAULT 0,
  rows_held INTEGER NOT NULL DEFAULT 0,
  rejected_rows_json TEXT NOT NULL DEFAULT '[]',
  summary_json TEXT NOT NULL DEFAULT '{}',
  UNIQUE (store_id, batch_no)
);
CREATE INDEX idx_catalogue_batches_store_time ON catalogue_import_batches(store_id, received_at);
-- Duplicate package delivery is refused at the data boundary as well as in the service.
CREATE UNIQUE INDEX uq_catalogue_batches_package_version ON catalogue_import_batches(store_id, package_id, package_version) WHERE package_id IS NOT NULL;
CREATE UNIQUE INDEX uq_catalogue_batches_package_sha ON catalogue_import_batches(store_id, package_sha256) WHERE package_sha256 IS NOT NULL;

CREATE TABLE catalogue_field_provenance (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  field TEXT NOT NULL,
  value_json TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('manual','existing_record','import','signed_package','correction','rollback')),
  source_label TEXT NOT NULL,
  source_ref TEXT,
  source_version TEXT,
  verified INTEGER NOT NULL DEFAULT 0,
  verified_by TEXT,
  verified_at TEXT,
  recorded_by TEXT,
  recorded_at TEXT NOT NULL,
  batch_id TEXT REFERENCES catalogue_import_batches(id) ON DELETE RESTRICT,
  updated_at TEXT NOT NULL,
  UNIQUE (product_id, field)
);
CREATE INDEX idx_catalogue_provenance_product ON catalogue_field_provenance(product_id, field);
CREATE INDEX idx_catalogue_provenance_batch ON catalogue_field_provenance(batch_id);

CREATE TABLE catalogue_product_versions (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  change_type TEXT NOT NULL CHECK (change_type IN ('baseline','created','updated','classification_added','classification_corrected','archived','rollback')),
  source_kind TEXT NOT NULL,
  source_label TEXT,
  source_ref TEXT,
  source_version TEXT,
  batch_id TEXT REFERENCES catalogue_import_batches(id) ON DELETE RESTRICT,
  actor_user_id TEXT,
  reason TEXT,
  restored_from_version INTEGER,
  snapshot_json TEXT NOT NULL,
  diff_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  UNIQUE (product_id, version)
);
CREATE INDEX idx_catalogue_versions_product ON catalogue_product_versions(product_id, version);
CREATE INDEX idx_catalogue_versions_batch ON catalogue_product_versions(batch_id);
-- Version evidence is append-only: corrections/removals/rollbacks add a new
-- version, never edit or delete history.
CREATE TRIGGER catalogue_product_versions_no_update BEFORE UPDATE ON catalogue_product_versions
BEGIN SELECT RAISE(ABORT, 'catalogue_product_versions is append-only'); END;
CREATE TRIGGER catalogue_product_versions_no_delete BEFORE DELETE ON catalogue_product_versions
BEGIN SELECT RAISE(ABORT, 'catalogue_product_versions is append-only'); END;

CREATE TABLE catalogue_review_items (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  batch_id TEXT NOT NULL REFERENCES catalogue_import_batches(id) ON DELETE RESTRICT,
  row_no INTEGER NOT NULL,
  sku_code TEXT NOT NULL,
  review_kind TEXT NOT NULL CHECK (review_kind IN ('new_variant','conflict','unverified','changed_restriction')),
  proposed_json TEXT NOT NULL,
  conflicts_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  decision_by TEXT,
  decided_at TEXT,
  decision_note TEXT,
  applied_product_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (batch_id, row_no)
);
CREATE INDEX idx_catalogue_reviews_status ON catalogue_review_items(store_id, status, created_at);
CREATE INDEX idx_catalogue_reviews_batch ON catalogue_review_items(batch_id, row_no);
-- Reviewer decisions are evidence: after a decision the row can never be edited or deleted.
CREATE TRIGGER catalogue_review_items_decided_no_update BEFORE UPDATE ON catalogue_review_items
WHEN OLD.status <> 'pending'
BEGIN SELECT RAISE(ABORT, 'catalogue review decisions are immutable'); END;
CREATE TRIGGER catalogue_review_items_no_delete BEFORE DELETE ON catalogue_review_items
BEGIN SELECT RAISE(ABORT, 'catalogue review items are append-only evidence'); END;
`

const v20 = `
-- v20: SYS-07 optional mobile owner reports and sync status (branch-local placeholder,
-- renumbered from v16 after #131/#132/#135/#134 took v16–v19; wave merge order assigned v20). Two small additive tables only: no
-- business record is created or modified by pairing or by reading the mobile snapshot.
--
-- mobile_pairing_challenges: short-lived, single-use pairing codes generated by the
-- owner on the shop PC. Only a domain-separated sha256 hash is stored; the plaintext
-- 8-character code is shown once on the desktop and exchanged by the phone for a
-- read-only bearer token.
CREATE TABLE mobile_pairing_challenges (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  code_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  token_id TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_mobile_pairing_challenges_store ON mobile_pairing_challenges(store_id, created_at);

-- mobile_access_tokens: store-scoped, read-only, revocable mobile report tokens.
-- Only the token hash is stored; plaintext is returned once at pairing. Tokens expire
-- and are revoked immediately; last_used_at / last_synced_at are the only columns
-- updated by the mobile snapshot GET (sync telemetry, not business data).
CREATE TABLE mobile_access_tokens (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  token_hash TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_used_at TEXT,
  last_synced_at TEXT,
  revoked_at TEXT,
  revoked_by TEXT,
  pairing_challenge_id TEXT
);
CREATE INDEX idx_mobile_access_tokens_store ON mobile_access_tokens(store_id, created_at);
`

const v21 = `
-- v21 (STK-01, final): wholesale PTR / party / company price-basis rules and paid+free trade schemes.
-- Wave slots on main: v19 MD-05 catalogue provenance, v20 SYS-07 mobile owner reports, v21 STK-01
-- (this migration). Additive only: new wholesale rule/scheme/settings tables, sale/sale-line/return
-- snapshot columns; existing rows are backfilled with paid=full qty. No legacy purchase PTR or
-- offer fields are reinterpreted; wholesale pricing is an explicit mode.

CREATE TABLE wholesale_price_rules (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  basis TEXT NOT NULL CHECK (basis IN ('ptr','wholesale_rate','party_price')),
  customer_id TEXT REFERENCES customers(id) ON DELETE RESTRICT,
  customer_category TEXT,
  product_id TEXT REFERENCES products(id) ON DELETE RESTRICT,
  product_category TEXT,
  company TEXT,
  rate_paise INTEGER NOT NULL CHECK (rate_paise > 0),
  rate_unit_code TEXT NOT NULL DEFAULT 'pack',
  discount_bp INTEGER NOT NULL DEFAULT 0 CHECK (discount_bp >= 0 AND discount_bp <= 10000),
  priority INTEGER NOT NULL DEFAULT 100,
  effective_from TEXT NOT NULL,
  effective_to TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
  notes TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  UNIQUE (store_id, code),
  CHECK (customer_id IS NULL OR customer_category IS NULL),
  CHECK (product_id IS NULL OR (product_category IS NULL AND company IS NULL)),
  CHECK (product_category IS NULL OR company IS NULL),
  CHECK (effective_to IS NULL OR effective_to >= effective_from)
);
CREATE INDEX idx_wholesale_price_rules_store_status ON wholesale_price_rules(store_id, status);
CREATE INDEX idx_wholesale_price_rules_customer ON wholesale_price_rules(store_id, customer_id);
CREATE INDEX idx_wholesale_price_rules_category ON wholesale_price_rules(store_id, customer_category);
CREATE INDEX idx_wholesale_price_rules_product ON wholesale_price_rules(store_id, product_id);
CREATE TRIGGER wholesale_price_rules_no_delete BEFORE DELETE ON wholesale_price_rules
BEGIN SELECT RAISE(ABORT, 'wholesale_price_rules cannot be deleted; archive instead'); END;

CREATE TABLE wholesale_trade_schemes (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  customer_id TEXT REFERENCES customers(id) ON DELETE RESTRICT,
  customer_category TEXT,
  product_id TEXT REFERENCES products(id) ON DELETE RESTRICT,
  product_category TEXT,
  company TEXT,
  apply_unit_code TEXT NOT NULL,
  paid_qty_units INTEGER NOT NULL CHECK (paid_qty_units > 0),
  free_qty_units INTEGER NOT NULL CHECK (free_qty_units > 0),
  priority INTEGER NOT NULL DEFAULT 100,
  effective_from TEXT NOT NULL,
  effective_to TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
  notes TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  UNIQUE (store_id, code),
  CHECK (customer_id IS NULL OR customer_category IS NULL),
  CHECK (product_id IS NULL OR (product_category IS NULL AND company IS NULL)),
  CHECK (product_category IS NULL OR company IS NULL),
  CHECK (effective_to IS NULL OR effective_to >= effective_from)
);
CREATE INDEX idx_wholesale_trade_schemes_store_status ON wholesale_trade_schemes(store_id, status);
CREATE INDEX idx_wholesale_trade_schemes_customer ON wholesale_trade_schemes(store_id, customer_id);
CREATE INDEX idx_wholesale_trade_schemes_category ON wholesale_trade_schemes(store_id, customer_category);
CREATE INDEX idx_wholesale_trade_schemes_product ON wholesale_trade_schemes(store_id, product_id);
CREATE TRIGGER wholesale_trade_schemes_no_delete BEFORE DELETE ON wholesale_trade_schemes
BEGIN SELECT RAISE(ABORT, 'wholesale_trade_schemes cannot be deleted; archive instead'); END;

-- Scheme GST valuation/credit-note policy is an explicit per-store setting. It is NULL by default
-- (unconfigured) and posting free units is blocked until the owner records an accountable,
-- synthetic policy reference. No tax rule is inferred by the application.
CREATE TABLE wholesale_settings (
  store_id TEXT PRIMARY KEY REFERENCES stores(id) ON DELETE RESTRICT,
  scheme_gst_policy TEXT CHECK (scheme_gst_policy IS NULL OR scheme_gst_policy IN ('zero_value_free_supply')),
  policy_reference TEXT,
  policy_attested_by TEXT,
  policy_attested_at TEXT,
  updated_by TEXT,
  updated_at TEXT NOT NULL
);

ALTER TABLE sales ADD COLUMN sale_mode TEXT NOT NULL DEFAULT 'retail' CHECK (sale_mode IN ('retail','wholesale'));
ALTER TABLE sales ADD COLUMN wholesale_policy TEXT;
ALTER TABLE sales ADD COLUMN wholesale_policy_reference TEXT;
CREATE INDEX idx_sales_store_mode ON sales(store_id, sale_mode);

ALTER TABLE sale_lines ADD COLUMN paid_qty_units INTEGER;
ALTER TABLE sale_lines ADD COLUMN free_qty_units INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sale_lines ADD COLUMN paid_qty_base INTEGER;
ALTER TABLE sale_lines ADD COLUMN free_qty_base INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sale_lines ADD COLUMN price_basis TEXT;
ALTER TABLE sale_lines ADD COLUMN price_rule_id TEXT;
ALTER TABLE sale_lines ADD COLUMN price_rule_code TEXT;
ALTER TABLE sale_lines ADD COLUMN price_rule_name TEXT;
ALTER TABLE sale_lines ADD COLUMN price_rule_rate_paise INTEGER;
ALTER TABLE sale_lines ADD COLUMN price_rule_rate_unit TEXT;
ALTER TABLE sale_lines ADD COLUMN price_rule_discount_bp INTEGER;
ALTER TABLE sale_lines ADD COLUMN trade_scheme_id TEXT;
ALTER TABLE sale_lines ADD COLUMN trade_scheme_code TEXT;
ALTER TABLE sale_lines ADD COLUMN trade_scheme_name TEXT;
ALTER TABLE sale_lines ADD COLUMN scheme_gst_policy TEXT;
ALTER TABLE sale_lines ADD COLUMN override_reason TEXT;
ALTER TABLE sale_lines ADD COLUMN override_by TEXT;
UPDATE sale_lines SET paid_qty_units = qty_units, paid_qty_base = qty_base WHERE paid_qty_units IS NULL;

ALTER TABLE sale_return_lines ADD COLUMN return_kind TEXT NOT NULL DEFAULT 'paid' CHECK (return_kind IN ('paid','free'));
CREATE INDEX idx_sale_return_lines_kind ON sale_return_lines(sale_line_id, return_kind);
-- Free-unit return kind is valid only on an explicit wholesale invoice; retail invoices can only
-- return paid quantities (the service layer also enforces this with RETURN_KIND_NOT_APPLICABLE).
CREATE TRIGGER sale_return_lines_free_kind_guard BEFORE INSERT ON sale_return_lines
WHEN NEW.return_kind = 'free' AND (SELECT sale_mode FROM sales WHERE id = NEW.sale_id) IS NOT 'wholesale'
BEGIN
  SELECT RAISE(ABORT, 'free return kind applies only to wholesale invoices');
END;
`


const v23 = `
-- v23 (STK-02): B2B customer sale orders, delivery challans and partial invoicing.
-- Additive only after SYS-12 v22; v1–v22 untouched. One order → many challans (optional) → many
-- partial invoices, all linked to the original order lines; invoices are ordinary STK-01 wholesale
-- sales (createSale) so stock, COGS, tax, tender/credit/ledger, receipt, returns and void all stay
-- on the one existing posting path. No second stock/ledger writer.
--
-- DOMAIN DECISION (synthetic, owner/accountant decision remains open): a delivery challan is a
-- delivery document only — issuing it records chosen/eligible lots and dispatched quantity, it does
-- NOT move stock, create a receivable/taxable supply or write a ledger entry. Stock leaves saleable
-- and tax/payable/receivable arise exactly once at the linked invoice (or the invoice is posted
-- directly from the order). Intentional reservations use the shared reservations lifecycle with
-- source_type='sale_order', source_id=order id; they are released on cancel/expiry/release or
-- consumed by the invoice. A challan is clearly labelled NOT A TAX INVOICE.

CREATE TABLE sale_orders (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  order_no TEXT NOT NULL,
  customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
  customer_snapshot_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','on_hold','confirmed','partially_fulfilled','completed','cancelled','expired')),
  source TEXT NOT NULL DEFAULT 'counter' CHECK (source IN ('counter','phone','whatsapp','sms','other')),
  source_reference TEXT,
  requested_date TEXT NOT NULL,
  expires_on TEXT,
  reference TEXT,
  delivery_type TEXT NOT NULL DEFAULT 'delivery' CHECK (delivery_type IN ('delivery','pickup')),
  delivery_note TEXT,
  notes TEXT,
  sale_mode TEXT NOT NULL DEFAULT 'wholesale' CHECK (sale_mode = 'wholesale'),
  wholesale_policy TEXT,
  wholesale_policy_reference TEXT,
  pricing_snapshot_json TEXT NOT NULL DEFAULT '{}',
  gross_paise INTEGER NOT NULL DEFAULT 0,
  discount_paise INTEGER NOT NULL DEFAULT 0,
  taxable_paise INTEGER NOT NULL DEFAULT 0,
  cgst_paise INTEGER NOT NULL DEFAULT 0,
  sgst_paise INTEGER NOT NULL DEFAULT 0,
  igst_paise INTEGER NOT NULL DEFAULT 0,
  roundoff_paise INTEGER NOT NULL DEFAULT 0,
  total_paise INTEGER NOT NULL DEFAULT 0,
  quoted_at TEXT NOT NULL,
  confirmed_at TEXT,
  confirmed_by TEXT,
  cancelled_at TEXT,
  cancelled_by TEXT,
  cancel_reason TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_by TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE (store_id, order_no)
);
CREATE INDEX idx_sale_orders_queue ON sale_orders(store_id, status, requested_date, created_at);
CREATE INDEX idx_sale_orders_customer ON sale_orders(store_id, customer_id, created_at);
CREATE INDEX idx_sale_orders_requested ON sale_orders(store_id, requested_date);

CREATE TABLE sale_order_lines (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES sale_orders(id) ON DELETE RESTRICT,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  line_no INTEGER NOT NULL,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  product_snapshot_json TEXT NOT NULL,
  unit_code TEXT NOT NULL,
  unit_factor INTEGER NOT NULL,
  qty_units INTEGER NOT NULL CHECK (qty_units > 0),
  free_qty_units INTEGER NOT NULL DEFAULT 0 CHECK (free_qty_units >= 0),
  paid_qty_base INTEGER NOT NULL,
  free_qty_base INTEGER NOT NULL DEFAULT 0,
  qty_base INTEGER NOT NULL,
  unit_price_paise INTEGER NOT NULL,
  unit_mrp_paise INTEGER NOT NULL,
  price_basis TEXT,
  price_rule_id TEXT,
  price_rule_code TEXT,
  price_rule_name TEXT,
  price_rule_rate_paise INTEGER,
  price_rule_rate_unit TEXT,
  price_rule_discount_bp INTEGER,
  trade_scheme_id TEXT,
  trade_scheme_code TEXT,
  trade_scheme_name TEXT,
  scheme_gst_policy TEXT,
  override_reason TEXT,
  gross_paise INTEGER NOT NULL,
  discount_paise INTEGER NOT NULL DEFAULT 0,
  taxable_paise INTEGER NOT NULL,
  tax_rate_bp INTEGER NOT NULL,
  tax_inclusive INTEGER NOT NULL DEFAULT 1,
  cgst_paise INTEGER NOT NULL DEFAULT 0,
  sgst_paise INTEGER NOT NULL DEFAULT 0,
  igst_paise INTEGER NOT NULL DEFAULT 0,
  line_total_paise INTEGER NOT NULL,
  notes TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (order_id, line_no)
);
CREATE INDEX idx_sale_order_lines_order ON sale_order_lines(order_id, line_no);
CREATE INDEX idx_sale_order_lines_product ON sale_order_lines(store_id, product_id);

-- Append-only links from posted invoice lines to the original order line and (optional) delivery challan.
CREATE TABLE sale_order_sales (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  order_id TEXT NOT NULL REFERENCES sale_orders(id) ON DELETE RESTRICT,
  sale_id TEXT NOT NULL UNIQUE REFERENCES sales(id) ON DELETE RESTRICT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (order_id, sale_id)
);
CREATE INDEX idx_sale_order_sales_order ON sale_order_sales(order_id, created_at);

CREATE TABLE sale_order_sale_lines (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  order_id TEXT NOT NULL REFERENCES sale_orders(id) ON DELETE RESTRICT,
  order_line_id TEXT NOT NULL REFERENCES sale_order_lines(id) ON DELETE RESTRICT,
  sale_id TEXT NOT NULL REFERENCES sales(id) ON DELETE RESTRICT,
  sale_line_id TEXT NOT NULL UNIQUE REFERENCES sale_lines(id) ON DELETE RESTRICT,
  challan_id TEXT,
  qty_units INTEGER NOT NULL,
  free_qty_units INTEGER NOT NULL DEFAULT 0,
  paid_qty_base INTEGER NOT NULL,
  free_qty_base INTEGER NOT NULL DEFAULT 0,
  qty_base INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_sale_order_sale_lines_order_line ON sale_order_sale_lines(order_line_id);
CREATE INDEX idx_sale_order_sale_lines_sale ON sale_order_sale_lines(sale_id);
CREATE INDEX idx_sale_order_sale_lines_challan ON sale_order_sale_lines(challan_id);

CREATE TABLE delivery_challans (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  challan_no TEXT NOT NULL,
  order_id TEXT NOT NULL REFERENCES sale_orders(id) ON DELETE RESTRICT,
  customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
  customer_snapshot_json TEXT NOT NULL,
  business_date TEXT NOT NULL,
  delivery_type TEXT NOT NULL DEFAULT 'delivery' CHECK (delivery_type IN ('delivery','pickup')),
  delivery_note TEXT,
  received_by TEXT,
  vehicle_ref TEXT,
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'issued' CHECK (status IN ('issued','cancelled')),
  lines_locked INTEGER NOT NULL DEFAULT 0 CHECK (lines_locked IN (0,1)),
  issued_by TEXT NOT NULL,
  issued_at TEXT NOT NULL,
  cancelled_by TEXT,
  cancelled_at TEXT,
  cancel_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (store_id, challan_no)
);
CREATE INDEX idx_delivery_challans_order ON delivery_challans(order_id, issued_at);
CREATE INDEX idx_delivery_challans_queue ON delivery_challans(store_id, status, business_date, issued_at);

CREATE TABLE delivery_challan_lines (
  id TEXT PRIMARY KEY,
  challan_id TEXT NOT NULL REFERENCES delivery_challans(id) ON DELETE RESTRICT,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  line_no INTEGER NOT NULL,
  order_line_id TEXT NOT NULL REFERENCES sale_order_lines(id) ON DELETE RESTRICT,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  product_snapshot_json TEXT NOT NULL,
  unit_code TEXT NOT NULL,
  unit_factor INTEGER NOT NULL,
  qty_units INTEGER NOT NULL DEFAULT 0,
  free_qty_units INTEGER NOT NULL DEFAULT 0,
  paid_qty_base INTEGER NOT NULL DEFAULT 0,
  free_qty_base INTEGER NOT NULL DEFAULT 0,
  qty_base INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (challan_id, line_no)
);
CREATE INDEX idx_delivery_challan_lines_challan ON delivery_challan_lines(challan_id, line_no);
CREATE INDEX idx_delivery_challan_lines_order_line ON delivery_challan_lines(order_line_id);

CREATE TABLE delivery_challan_line_lots (
  id TEXT PRIMARY KEY,
  challan_id TEXT NOT NULL REFERENCES delivery_challans(id) ON DELETE RESTRICT,
  challan_line_id TEXT NOT NULL REFERENCES delivery_challan_lines(id) ON DELETE RESTRICT,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  lot_id TEXT NOT NULL REFERENCES lots(id) ON DELETE RESTRICT,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  batch_no TEXT NOT NULL,
  expiry_date TEXT NOT NULL,
  qty_base INTEGER NOT NULL CHECK (qty_base > 0),
  reservation_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_delivery_challan_line_lots_line ON delivery_challan_line_lots(challan_line_id);

-- ── Retention / immutability guards
CREATE TRIGGER sale_orders_no_delete BEFORE DELETE ON sale_orders
BEGIN SELECT RAISE(ABORT, 'sale orders are retained; cancel instead of deleting'); END;
CREATE TRIGGER sale_order_lines_no_delete BEFORE DELETE ON sale_order_lines
WHEN (SELECT status FROM sale_orders WHERE id = OLD.order_id) NOT IN ('draft','on_hold')
BEGIN SELECT RAISE(ABORT, 'sale order lines can only be changed while draft/on hold'); END;
CREATE TRIGGER sale_order_lines_insert_guard BEFORE INSERT ON sale_order_lines
WHEN (SELECT status FROM sale_orders WHERE id = NEW.order_id) NOT IN ('draft','on_hold')
BEGIN SELECT RAISE(ABORT, 'sale order lines can only be added while draft/on hold'); END;
CREATE TRIGGER sale_order_lines_update_guard BEFORE UPDATE ON sale_order_lines
WHEN (SELECT status FROM sale_orders WHERE id = OLD.order_id) NOT IN ('draft','on_hold') AND (
  OLD.order_id IS NOT NEW.order_id OR OLD.line_no IS NOT NEW.line_no OR OLD.product_id IS NOT NEW.product_id OR
  OLD.product_snapshot_json IS NOT NEW.product_snapshot_json OR
  OLD.unit_code IS NOT NEW.unit_code OR OLD.unit_factor IS NOT NEW.unit_factor OR
  OLD.qty_units IS NOT NEW.qty_units OR OLD.free_qty_units IS NOT NEW.free_qty_units OR
  OLD.paid_qty_base IS NOT NEW.paid_qty_base OR OLD.free_qty_base IS NOT NEW.free_qty_base OR OLD.qty_base IS NOT NEW.qty_base OR
  OLD.created_at IS NOT NEW.created_at
)
BEGIN SELECT RAISE(ABORT, 'sale order line quantities/identity are immutable after confirmation; only a recorded reprice may update pricing snapshots'); END;
CREATE TRIGGER sale_orders_identity_guard BEFORE UPDATE ON sale_orders
WHEN OLD.status NOT IN ('draft','on_hold') AND (
  OLD.order_no IS NOT NEW.order_no OR OLD.store_id IS NOT NEW.store_id OR
  OLD.customer_id IS NOT NEW.customer_id OR OLD.customer_snapshot_json IS NOT NEW.customer_snapshot_json OR
  OLD.sale_mode IS NOT NEW.sale_mode OR OLD.requested_date IS NOT NEW.requested_date OR
  OLD.expires_on IS NOT NEW.expires_on OR OLD.source IS NOT NEW.source OR OLD.source_reference IS NOT NEW.source_reference OR
  OLD.reference IS NOT NEW.reference OR OLD.delivery_type IS NOT NEW.delivery_type OR OLD.delivery_note IS NOT NEW.delivery_note OR
  OLD.notes IS NOT NEW.notes OR OLD.wholesale_policy IS NOT NEW.wholesale_policy OR
  OLD.wholesale_policy_reference IS NOT NEW.wholesale_policy_reference OR
  OLD.created_by IS NOT NEW.created_by OR OLD.created_at IS NOT NEW.created_at
)
BEGIN SELECT RAISE(ABORT, 'sale order identity/customer/terms/policy are immutable after confirmation'); END;
CREATE TRIGGER sale_order_sales_no_update BEFORE UPDATE ON sale_order_sales
BEGIN SELECT RAISE(ABORT, 'sale order invoice links are append-only'); END;
CREATE TRIGGER sale_order_sales_no_delete BEFORE DELETE ON sale_order_sales
BEGIN SELECT RAISE(ABORT, 'sale order invoice links are retained'); END;
CREATE TRIGGER sale_order_sale_lines_no_update BEFORE UPDATE ON sale_order_sale_lines
BEGIN SELECT RAISE(ABORT, 'sale order invoice line links are append-only'); END;
CREATE TRIGGER sale_order_sale_lines_no_delete BEFORE DELETE ON sale_order_sale_lines
BEGIN SELECT RAISE(ABORT, 'sale order invoice line links are retained'); END;
CREATE TRIGGER delivery_challans_no_delete BEFORE DELETE ON delivery_challans
BEGIN SELECT RAISE(ABORT, 'delivery challans are retained; cancel an uninvoiced challan instead'); END;
CREATE TRIGGER delivery_challan_lines_no_update BEFORE UPDATE ON delivery_challan_lines
BEGIN SELECT RAISE(ABORT, 'delivery challan lines are immutable'); END;
CREATE TRIGGER delivery_challan_lines_no_delete BEFORE DELETE ON delivery_challan_lines
BEGIN SELECT RAISE(ABORT, 'delivery challan lines are retained'); END;
CREATE TRIGGER delivery_challan_line_lots_no_update BEFORE UPDATE ON delivery_challan_line_lots
BEGIN SELECT RAISE(ABORT, 'delivery challan lot snapshots are immutable'); END;
CREATE TRIGGER delivery_challan_line_lots_no_delete BEFORE DELETE ON delivery_challan_line_lots
BEGIN SELECT RAISE(ABORT, 'delivery challan lot snapshots are retained'); END;
CREATE TRIGGER delivery_challans_identity_immutable BEFORE UPDATE ON delivery_challans
WHEN OLD.challan_no IS NOT NEW.challan_no OR OLD.store_id IS NOT NEW.store_id OR OLD.order_id IS NOT NEW.order_id OR
  OLD.customer_id IS NOT NEW.customer_id OR OLD.customer_snapshot_json IS NOT NEW.customer_snapshot_json OR
  OLD.business_date IS NOT NEW.business_date OR OLD.delivery_type IS NOT NEW.delivery_type OR
  OLD.delivery_note IS NOT NEW.delivery_note OR OLD.received_by IS NOT NEW.received_by OR
  OLD.vehicle_ref IS NOT NEW.vehicle_ref OR OLD.notes IS NOT NEW.notes OR OLD.issued_by IS NOT NEW.issued_by OR
  OLD.issued_at IS NOT NEW.issued_at OR OLD.created_at IS NOT NEW.created_at
BEGIN SELECT RAISE(ABORT, 'delivery challan identity and issued snapshot are immutable'); END;
CREATE TRIGGER delivery_challans_status_guard BEFORE UPDATE ON delivery_challans
WHEN OLD.status = 'cancelled' OR (NEW.status <> 'cancelled' AND NEW.status <> OLD.status)
BEGIN SELECT RAISE(ABORT, 'delivery challan status can only move issued -> cancelled once'); END;
-- Only an issued, still-unsealed challan may receive lines/lots; once the lines have been written
-- (lines_locked=1 at the end of the issue transaction) or the challan is cancelled, additions abort.
CREATE TRIGGER delivery_challan_lines_insert_guard BEFORE INSERT ON delivery_challan_lines
WHEN (SELECT status FROM delivery_challans WHERE id = NEW.challan_id) <> 'issued' OR (SELECT lines_locked FROM delivery_challans WHERE id = NEW.challan_id) <> 0
BEGIN SELECT RAISE(ABORT, 'delivery challan lines can only be added while issuing an issued challan (never after issue or after cancel)'); END;
CREATE TRIGGER delivery_challan_line_lots_insert_guard BEFORE INSERT ON delivery_challan_line_lots
WHEN (SELECT status FROM delivery_challans WHERE id = NEW.challan_id) <> 'issued' OR (SELECT lines_locked FROM delivery_challans WHERE id = NEW.challan_id) <> 0
BEGIN SELECT RAISE(ABORT, 'delivery challan lot snapshots can only be added while issuing an issued challan'); END;
CREATE TRIGGER delivery_challans_lines_lock_guard BEFORE UPDATE ON delivery_challans
WHEN OLD.lines_locked = 1 AND NEW.lines_locked <> 1
BEGIN SELECT RAISE(ABORT, 'delivery challan line lock cannot be cleared'); END;
`

export const MIGRATIONS: Migration[] = [
  { version: 1, name: 'initial_schema', sql: v1 },
  { version: 2, name: 'ledger_non_negative_and_single_open_shift', sql: v2 },
  { version: 3, name: 'closed_shift_and_open_shift_guards', sql: v3 },
  { version: 4, name: 'print_events_append_only', sql: v4 },
  { version: 5, name: 'onboarding_import_staging', sql: v5 },
  { version: 6, name: 'backup_settings_and_run_diagnostics', sql: v6 },
  { version: 7, name: 'reservation_lifecycle_links', sql: v7 },
  { version: 8, name: 'shift_variance_acknowledgement_and_corrections', sql: v8 },
  { version: 9, name: 'cold_storage_temperature_logs_and_excursions', sql: v9 },
  { version: 10, name: 'offline_update_jobs', sql: v10 },
  { version: 11, name: 'accounting_journals_and_trial_balance', sql: v11 },
  { version: 12, name: 'staff_orders_pickup_delivery', sql: v12 },
  { version: 13, name: 'external_service_outbox_contracts', sql: v13 },
  { version: 14, name: 'desktop_extraction_jobs', sql: v14 },
  { version: 15, name: 'on03_erp_migration', sql: v15 },
  { version: 16, name: 'composition_reference_and_rx_substitution', sql: v16 },
  { version: 17, name: 'expiry_followup_tasks', sql: v17 },
  { version: 18, name: 'pos11_offers_and_quotations', sql: v18 },
  { version: 19, name: 'catalogue_provenance_and_versions', sql: v19 },
  { version: 20, name: 'mobile_owner_reports_access', sql: v20 },
  { version: 21, name: 'stk01_wholesale_pricing_and_trade_schemes', sql: v21 },
  // SYS-12 (#82) final slot v22 after #134 v19, #133 v20 and STK-01 v21.
  { version: 22, name: 'print_templates_and_attempts', sql: v22 },
  // STK-02 (#138) branch-local v23 after SYS-12 v22; final slot coordinated with lead at wave merge.
  { version: 23, name: 'stk02_sale_orders_and_delivery_challans', sql: v23 },
]
