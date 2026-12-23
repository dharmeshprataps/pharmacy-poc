import { describe, expect, it } from 'vitest'
import { ALL_PERMISSIONS, hasPermission, permissionsForRoles } from '../../src/shared/permissions'
import {
  MOBILE_PAIRING_CODE_TTL_MS,
  MOBILE_READ_PERMISSIONS,
  MOBILE_REPORTS_PATH,
  MOBILE_SNAPSHOT_SCHEMA,
  MOBILE_SNAPSHOT_SCHEMA_VERSION,
  MOBILE_TOKEN_TTL_MS,
} from '../../src/server/services/mobile-reports'

describe('SYS-07 mobile owner reports — permission and contract guards', () => {
  it('report.mobile is owner-only: no other role can generate pairing codes, list devices or read the mobile snapshot', () => {
    expect(hasPermission(['owner'], 'report.mobile')).toBe(true)
    for (const role of ['pharmacist', 'cashier', 'stock_clerk', 'accountant']) {
      expect(hasPermission([role], 'report.mobile'), role).toBe(false)
    }
    // Additive roles: an owner who is also a pharmacist keeps the owner-only permission.
    expect(hasPermission(['owner', 'pharmacist'], 'report.mobile')).toBe(true)
    // Owner baseline is still "everything except clinical authority"; report.mobile belongs to it.
    const owner = permissionsForRoles(['owner'])
    expect(owner.has('report.mobile')).toBe(true)
    expect(owner.has('rx.verify')).toBe(false)
    expect(owner.has('return.disposition')).toBe(false)
    expect(ALL_PERMISSIONS).toContain('report.mobile')
  })

  it('a verified mobile token carries only the narrow read permissions the snapshot reuses — never business write permissions', () => {
    const allowed = new Set(MOBILE_READ_PERMISSIONS)
    const owner = permissionsForRoles(['owner'])
    for (const permission of allowed) expect(owner.has(permission), permission).toBe(true)
    // Read permissions the snapshot needs.
    for (const required of ['report.mobile', 'report.dashboard', 'report.financial', 'report.inventory'] as const) {
      expect(allowed.has(required), required).toBe(true)
    }
    // Write/mutating permissions must never be on a phone token.
    const forbidden = ['sale.create', 'sale.void', 'sale.discount.override', 'return.create', 'return.disposition', 'payment.manage', 'inventory.adjust', 'inventory.quarantine', 'inventory.count.approve', 'purchase.post', 'catalog.manage', 'catalog.classification.manage', 'users.manage', 'store.manage', 'backup.manage', 'outbox.manage', 'expense.manage', 'shift.open', 'shift.close', 'accounting.manage', 'device.manage', 'report.export'] as const
    for (const permission of forbidden) expect(allowed.has(permission), permission).toBe(false)
  })

  it('keeps stable SYS-07 constants: path, snapshot schema/version and short pairing / bounded token TTLs', () => {
    expect(MOBILE_REPORTS_PATH).toBe('/m')
    expect(MOBILE_SNAPSHOT_SCHEMA).toBe('pharmacy-mobile-owner-snapshot')
    expect(MOBILE_SNAPSHOT_SCHEMA_VERSION).toBe(1)
    expect(MOBILE_PAIRING_CODE_TTL_MS).toBe(5 * 60 * 1000)
    expect(MOBILE_TOKEN_TTL_MS).toBe(12 * 60 * 60 * 1000)
    // Tokens outlive a pairing code but are bounded to a shift-length window.
    expect(MOBILE_TOKEN_TTL_MS).toBeGreaterThan(MOBILE_PAIRING_CODE_TTL_MS)
    expect(MOBILE_TOKEN_TTL_MS).toBeLessThanOrEqual(24 * 60 * 60 * 1000)
  })
})
