import { describe, expect, it } from 'vitest'
import { ALL_PERMISSIONS, ROLES, hasPermission, listPermissions, permissionsForRoles } from '../../src/shared/permissions'

describe('SYS-01 permission matrix', () => {
  it('owner holds every permission except clinical authority (Rx verification and return disposition)', () => {
    const owner = new Set(listPermissions(['owner']))
    expect(owner.has('rx.read')).toBe(true)
    expect(owner.has('rx.export')).toBe(true)
    expect(owner.has('rx.attachment.read')).toBe(true)
    expect(owner.has('rx.verify')).toBe(false)
    expect(owner.has('return.disposition')).toBe(false)
    // Everything else remains with the owner baseline.
    const expected = new Set(ALL_PERMISSIONS.filter((p) => p !== 'rx.verify' && p !== 'return.disposition'))
    expect(owner).toEqual(expected)
  })
  it('an owner who is also a pharmacist gains clinical authority through the additive pharmacist role', () => {
    expect(hasPermission(['owner'], 'rx.verify')).toBe(false)
    expect(hasPermission(['owner', 'pharmacist'], 'rx.verify')).toBe(true)
    expect(hasPermission(['owner', 'pharmacist'], 'return.disposition')).toBe(true)
    expect(hasPermission(['owner'], 'return.disposition')).toBe(false)
  })
  it('cashier cannot export Rx, adjust stock or manage users', () => {
    const p = permissionsForRoles(['cashier'])
    expect(p.has('sale.create')).toBe(true)
    expect(p.has('inventory.adjust')).toBe(false)
    expect(p.has('rx.export')).toBe(false)
    expect(p.has('rx.read')).toBe(false)
    expect(p.has('users.manage')).toBe(false)
    expect(p.has('purchase.post')).toBe(false)
  })
  it('pharmacist can verify and export prescriptions, but cannot settle claims or manage users', () => {
    const p = permissionsForRoles(['pharmacist'])
    expect(p.has('rx.verify')).toBe(true)
    expect(p.has('rx.attachment.read')).toBe(true)
    expect(p.has('return.disposition')).toBe(true)
    expect(p.has('claim.settle')).toBe(false)
    expect(p.has('store.manage')).toBe(false)
  })
  it('stock clerk can submit counts but not approve them or post purchases', () => {
    const p = permissionsForRoles(['stock_clerk'])
    expect(p.has('inventory.count.submit')).toBe(true)
    expect(p.has('inventory.count.approve')).toBe(false)
    expect(p.has('purchase.manage')).toBe(true)
    expect(p.has('purchase.post')).toBe(false)
  })
  it('accountant can read financials and audit but cannot create sales or change stock', () => {
    const p = permissionsForRoles(['accountant'])
    expect(p.has('report.financial')).toBe(true)
    expect(p.has('audit.read')).toBe(true)
    expect(p.has('sale.create')).toBe(false)
    expect(p.has('inventory.adjust')).toBe(false)
  })
  it('FIN-01 follow-up: variance acknowledgement is owner-only; post-close corrections are owner/accountant', () => {
    expect(hasPermission(['owner'], 'shift.variance.acknowledge')).toBe(true)
    for (const role of ['cashier', 'pharmacist', 'accountant', 'stock_clerk']) {
      expect(hasPermission([role], 'shift.variance.acknowledge'), role).toBe(false)
    }
    for (const role of ['owner', 'accountant']) {
      expect(hasPermission([role], 'shift.correction.manage'), role).toBe(true)
    }
    for (const role of ['cashier', 'pharmacist', 'stock_clerk']) {
      expect(hasPermission([role], 'shift.correction.manage'), role).toBe(false)
    }
    // Ownership is additive: an owner who is also a pharmacist still holds the owner-only permission.
    expect(hasPermission(['owner', 'pharmacist'], 'shift.variance.acknowledge')).toBe(true)
  })
  it('CRM-04: order.manage is held by owner, pharmacist and cashier; stock clerk and accountant are read-only', () => {
    for (const role of ['owner', 'pharmacist', 'cashier']) expect(hasPermission([role], 'order.manage'), role).toBe(true)
    for (const role of ['stock_clerk', 'accountant']) expect(hasPermission([role], 'order.manage'), role).toBe(false)
    // Viewing orders needs customer.read (or order.manage), held by every operational/finance role.
    for (const role of ['owner', 'pharmacist', 'cashier', 'stock_clerk', 'accountant']) expect(hasPermission([role], 'customer.read'), role).toBe(true)
    // Deposits stay behind the finance payment permission; cashier/accountant/owner hold it, pharmacist does not.
    expect(hasPermission(['cashier'], 'payment.manage')).toBe(true)
    expect(hasPermission(['accountant'], 'payment.manage')).toBe(true)
    expect(hasPermission(['pharmacist'], 'payment.manage')).toBe(false)
    // Ownership remains additive with clinical authority.
    expect(hasPermission(['owner'], 'order.manage')).toBe(true)
    expect(hasPermission(['owner'], 'rx.verify')).toBe(false)
  })
  it('FIN-06 accounting journals: owner and accountant manage the books; cashier/pharmacist/stock cannot', () => {
    for (const role of ['owner', 'accountant']) expect(hasPermission([role], 'accounting.manage'), role).toBe(true)
    for (const role of ['cashier', 'pharmacist', 'stock_clerk']) expect(hasPermission([role], 'accounting.manage'), role).toBe(false)
  })
  it('INV-08 cold storage: stock clerk can log readings but only owner/pharmacist can review and resolve excursions', () => {
    for (const role of ['owner', 'pharmacist', 'stock_clerk']) {
      expect(hasPermission([role], 'inventory.temperature.manage'), role).toBe(true)
    }
    for (const role of ['cashier', 'accountant']) {
      expect(hasPermission([role], 'inventory.temperature.manage'), role).toBe(false)
      expect(hasPermission([role], 'inventory.read'), role).toBe(true)
    }
    for (const role of ['owner', 'pharmacist']) {
      expect(hasPermission([role], 'inventory.temperature.review'), role).toBe(true)
    }
    for (const role of ['stock_clerk', 'cashier', 'accountant']) {
      expect(hasPermission([role], 'inventory.temperature.review'), role).toBe(false)
    }
    // Recording a reading never confers review authority, even if a user holds both roles additively.
    expect(hasPermission(['stock_clerk', 'cashier'], 'inventory.temperature.review')).toBe(false)
  })
  it('POS-11: offer rules are owner-only; quotation lifecycle is owner/pharmacist/cashier; all roles can view via catalog.read', () => {
    expect(hasPermission(['owner'], 'offer.manage')).toBe(true)
    for (const role of ['pharmacist', 'cashier', 'stock_clerk', 'accountant']) expect(hasPermission([role], 'offer.manage'), role).toBe(false)
    for (const role of ['owner', 'pharmacist', 'cashier']) expect(hasPermission([role], 'quotation.manage'), role).toBe(true)
    for (const role of ['stock_clerk', 'accountant']) expect(hasPermission([role], 'quotation.manage'), role).toBe(false)
    // Quotation conversion still needs sale.create (all quotation-managing roles hold it).
    for (const role of ['owner', 'pharmacist', 'cashier']) expect(hasPermission([role], 'sale.create'), role).toBe(true)
    // Read-only visibility of offers/quotations rides on catalog.read (held by every role).
    for (const role of ['owner', 'pharmacist', 'cashier', 'stock_clerk', 'accountant']) expect(hasPermission([role], 'catalog.read'), role).toBe(true)
    // Owner-only discount override is unchanged: offers are pre-authorized, manual overrides are not.
    expect(hasPermission(['owner'], 'sale.discount.override')).toBe(true)
    expect(hasPermission(['cashier'], 'sale.discount.override')).toBe(false)
  })
  it('INV-07 label printing: owner/pharmacist/stock clerk can print labels; cashier/accountant can only read and resolve', () => {
    for (const role of ['owner', 'pharmacist', 'stock_clerk']) {
      expect(hasPermission([role], 'inventory.label.print'), role).toBe(true)
    }
    for (const role of ['cashier', 'accountant']) {
      expect(hasPermission([role], 'inventory.label.print'), role).toBe(false)
      expect(hasPermission([role], 'inventory.read'), role).toBe(true)
    }
    expect(hasPermission(['cashier', 'accountant'], 'inventory.label.print')).toBe(false)
  })
  it('STK-01: wholesale rule/scheme/policy management and manual rate override are owner-only; wholesale billing rides on sale.create; reads on catalog.read', () => {
    for (const permission of ['wholesale.rule.manage', 'wholesale.override'] as const) {
      expect(hasPermission(['owner'], permission), permission).toBe(true)
      for (const role of ['pharmacist', 'cashier', 'stock_clerk', 'accountant']) expect(hasPermission([role], permission), `${role}:${permission}`).toBe(false)
    }
    for (const role of ['owner', 'pharmacist', 'cashier']) expect(hasPermission([role], 'sale.create'), role).toBe(true)
    for (const role of ['stock_clerk', 'accountant']) expect(hasPermission([role], 'sale.create'), role).toBe(false)
    for (const role of ['owner', 'pharmacist', 'cashier', 'stock_clerk', 'accountant']) expect(hasPermission([role], 'catalog.read'), role).toBe(true)
    expect(hasPermission(['cashier'], 'wholesale.override')).toBe(false)
    expect(hasPermission(['owner'], 'sale.discount.override')).toBe(true)
  })
  it('multiple roles union their permissions and unknown roles add none', () => {
    expect(hasPermission(['cashier', 'pharmacist'], 'rx.verify')).toBe(true)
    expect(hasPermission(['cashier', 'pharmacist'], 'inventory.adjust')).toBe(true)
    expect(hasPermission(['nonsense'], 'sale.create')).toBe(false)
    expect(new Set(Object.keys(ROLES))).toBeDefined()
  })

  it('SYS-12 printing: counter/ops roles can print, but only the owner manages printer/paper templates', () => {
    // Printing (preview, print, reprint, status/history) is available to every operational role.
    for (const role of ['owner', 'pharmacist', 'cashier', 'stock_clerk', 'accountant']) {
      expect(hasPermission([role], 'print.use'), role).toBe(true)
    }
    // Printer/paper template configuration (margins, columns, copies, defaults) stays owner-only.
    expect(hasPermission(['owner'], 'print.manage')).toBe(true)
    for (const role of ['pharmacist', 'cashier', 'stock_clerk', 'accountant']) {
      expect(hasPermission([role], 'print.manage'), role).toBe(false)
    }
    // Document-type gates are separate: collection statements need ledger.read (owner/pharmacist/accountant),
    // invoices need sale.reprint (owner/pharmacist/cashier), challans need only print.use.
    for (const role of ['cashier', 'stock_clerk']) expect(hasPermission([role], 'ledger.read'), role).toBe(false)
    for (const role of ['owner', 'pharmacist', 'accountant']) expect(hasPermission([role], 'ledger.read'), role).toBe(true)
    for (const role of ['stock_clerk', 'accountant']) expect(hasPermission([role], 'sale.reprint'), role).toBe(false)
    for (const role of ['owner', 'pharmacist', 'cashier']) expect(hasPermission([role], 'sale.reprint'), role).toBe(true)
  })

})
