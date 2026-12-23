/**
 * Canonical permission matrix. The server checks these keys at the route and
 * service boundary; the client only uses them to hide unavailable actions.
 */
export const ROLES = ['owner', 'pharmacist', 'cashier', 'stock_clerk', 'accountant'] as const
export type Role = (typeof ROLES)[number]

export const PERMISSIONS = [
  'store.read',
  'store.manage',
  'users.manage',
  'invoice_series.manage',
  'backup.manage',
  'updates.apply',
  'catalog.read',
  'catalog.manage',
  'catalog.classification.manage',
  'inventory.read',
  'inventory.adjust',
  'inventory.count.submit',
  'inventory.count.approve',
  'inventory.quarantine',
  'inventory.recall.manage',
  'inventory.rack.update',
  'inventory.temperature.manage',
  'inventory.temperature.review',
  'inventory.label.print',
  'print.use',
  'print.manage',
  'purchase.read',
  'purchase.manage',
  'purchase.post',
  'purchase.import',
  'supplier.read',
  'supplier.manage',
  'customer.read',
  'customer.manage',
  'order.manage',
  'sale_order.manage',
  'offer.manage',
  'quotation.manage',
  'wholesale.rule.manage',
  'wholesale.override',
  'sale.create',
  'sale.discount.override',
  'sale.void',
  'sale.reprint',
  'return.create',
  'return.disposition',
  'rx.read',
  'rx.verify',
  'rx.export',
  'rx.attachment.read',
  'shortage.manage',
  'reorder.manage',
  'purchase_order.manage',
  'expiry.read',
  'expiry.manage',
  'claim.manage',
  'claim.settle',
  'ledger.read',
  'payment.manage',
  'shift.open',
  'shift.close',
  'shift.variance.acknowledge',
  'shift.correction.manage',
  'expense.manage',
  'report.dashboard',
  // SYS-07: owner-only mobile read-only reports/pairing. No other role is granted it.
  'report.mobile',
  'report.financial',
  'report.tax',
  'report.audit',
  'report.inventory',
  'report.profit',
  'report.export',
  'accounting.manage',
  'audit.read',
  'ocr.review',
  'device.manage',
  'outbox.manage',
] as const
export type Permission = (typeof PERMISSIONS)[number]

export const ALL_PERMISSIONS: readonly Permission[] = PERMISSIONS

/**
 * Canonical read-only permission classification (SYS-07 least privilege).
 *
 * These permissions only read data and never create/change business, print,
 * export, review or system state. Anything NOT listed here is treated as
 * mutating for the mobile bearer-token boundary. Deliberately excluded despite
 * sounding read-like: `sale.reprint` / `inventory.label.print` (write print
 * events + audit), `rx.export` / `report.export` (produce export artefacts +
 * audit), `ocr.review` (writes review/draft state).
 */
export const READ_ONLY_PERMISSIONS = [
  'store.read',
  'catalog.read',
  'inventory.read',
  'purchase.read',
  'supplier.read',
  'customer.read',
  'rx.read',
  'rx.attachment.read',
  'expiry.read',
  'ledger.read',
  'audit.read',
  'report.dashboard',
  // SYS-07: owner-only read-only mobile reports/pairing permission.
  'report.mobile',
  'report.financial',
  'report.tax',
  'report.audit',
  'report.inventory',
  'report.profit',
] as const satisfies readonly Permission[]

export type ReadOnlyPermission = (typeof READ_ONLY_PERMISSIONS)[number]

export function isReadOnlyPermission(permission: Permission): permission is ReadOnlyPermission {
  return (READ_ONLY_PERMISSIONS as readonly Permission[]).includes(permission)
}

// Ownership grants commercial/administrative control, but it does not confer
// clinical authority: verifying a prescription and approving a returned
// medicine for saleable stock require the pharmacist role. An owner who is a
// registered pharmacist holds both roles (roles are additive).
const ownerBaselinePermissions = PERMISSIONS.filter(
  (permission) => permission !== 'rx.verify' && permission !== 'return.disposition',
)

const rolePermissions: Record<Role, readonly Permission[]> = {
  owner: ownerBaselinePermissions,
  pharmacist: [
    'store.read',
    'catalog.read',
    'catalog.classification.manage',
    'inventory.read',
    'inventory.adjust',
    'inventory.count.approve',
    'inventory.quarantine',
    'inventory.recall.manage',
    'inventory.rack.update',
    'inventory.temperature.manage',
    'inventory.temperature.review',
    'inventory.label.print',
    'print.use',
    'purchase.read',
    'supplier.read',
    'customer.read',
    'customer.manage',
    'order.manage',
    'sale_order.manage',
    'quotation.manage',
    'sale.create',
    'sale.reprint',
    'return.create',
    'return.disposition',
    'rx.read',
    'rx.verify',
    'rx.export',
    'rx.attachment.read',
    'shortage.manage',
    'reorder.manage',
    'expiry.read',
    'expiry.manage',
    'claim.manage',
    'ledger.read',
    'shift.open',
    'shift.close',
    'report.dashboard',
    'report.inventory',
    'report.profit',
    'report.export',
    'ocr.review',
  ],
  cashier: [
    'store.read',
    'catalog.read',
    'inventory.read',
    'customer.read',
    'customer.manage',
    'order.manage',
    'sale_order.manage',
    'quotation.manage',
    'sale.create',
    'sale.reprint',
    'print.use',
    'return.create',
    'shortage.manage',
    'expiry.read',
    'payment.manage',
    'shift.open',
    'shift.close',
    'report.dashboard',
    'ocr.review',
  ],
  stock_clerk: [
    'store.read',
    'catalog.read',
    'inventory.read',
    'inventory.count.submit',
    'inventory.quarantine',
    'inventory.rack.update',
    'inventory.temperature.manage',
    'inventory.label.print',
    'print.use',
    'purchase.read',
    'purchase.manage',
    'purchase.import',
    'supplier.read',
    'customer.read',
    'shortage.manage',
    'expiry.read',
    'expiry.manage',
    'claim.manage',
    'report.inventory',
    'report.export',
    'ocr.review',
    'device.manage',
  ],
  accountant: [
    'store.read',
    'catalog.read',
    'inventory.read',
    'purchase.read',
    'supplier.read',
    'customer.read',
    'ledger.read',
    'payment.manage',
    'expense.manage',
    'shift.correction.manage',
    'report.dashboard',
    'report.financial',
    'report.tax',
    'report.audit',
    'report.inventory',
    'report.profit',
    'report.export',
    'accounting.manage',
    'audit.read',
    'print.use',
  ],
}

const sets = new Map<Role, Set<Permission>>(
  Object.entries(rolePermissions).map(([role, perms]) => [role as Role, new Set(perms)]),
)

export function permissionsForRole(role: Role): readonly Permission[] {
  return rolePermissions[role] ?? []
}

export function permissionsForRoles(roles: readonly string[]): Set<Permission> {
  const out = new Set<Permission>()
  for (const r of roles) {
    const set = sets.get(r as Role)
    if (set) for (const p of set) out.add(p)
  }
  return out
}

export function hasPermission(roles: readonly string[], permission: Permission): boolean {
  for (const r of roles) {
    if (sets.get(r as Role)?.has(permission)) return true
  }
  return false
}

/** Permissions implied by a role set, union, in canonical order. */
export function listPermissions(roles: readonly string[]): Permission[] {
  const p = permissionsForRoles(roles)
  return PERMISSIONS.filter((x) => p.has(x))
}

/** A user may approve their own sale return disposition only if they are a pharmacist. */
export function canDisposeReturn(roles: readonly string[]): boolean {
  return hasPermission(roles, 'return.disposition')
}
