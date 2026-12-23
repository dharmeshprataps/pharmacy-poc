import { describe, expect, it } from 'vitest'
import { ALL_PERMISSIONS, READ_ONLY_PERMISSIONS, hasPermission, isReadOnlyPermission, permissionsForRoles, type Permission } from '../../src/shared/permissions'
import {
  MOBILE_PAIRING_CODE_TTL_MS,
  MOBILE_READ_PERMISSIONS,
  MOBILE_REPORTS_PATH,
  MOBILE_SNAPSHOT_SCHEMA,
  MOBILE_SNAPSHOT_SCHEMA_VERSION,
  MOBILE_TOKEN_TTL_MS,
  mobilePermissionsForOwner,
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
    // report.mobile is classified read-only (it only reads/pairs; no business write).
    expect(isReadOnlyPermission('report.mobile')).toBe(true)
  })

  it('a verified mobile token carries only the narrow read-only set — every permission is classified read-only and NO mutating permission (incl. updates.apply / backup.manage / sale.create) is present', () => {
    const allowed = new Set(MOBILE_READ_PERMISSIONS)
    const readOnly: Set<string> = new Set<string>(READ_ONLY_PERMISSIONS)
    // Required read permissions the snapshot needs.
    expect(allowed).toEqual(new Set(['report.mobile', 'report.dashboard', 'report.financial', 'report.inventory']))
    // Canonical read-only classification: every allowed permission is read-only ...
    for (const permission of allowed) {
      expect(isReadOnlyPermission(permission), `${permission} must be classified read-only`).toBe(true)
    }
    // ... and, derived from the classification, no permission outside the read-only set may be present.
    for (const permission of ALL_PERMISSIONS) {
      if (!readOnly.has(permission)) {
        expect(allowed.has(permission), `${permission} is mutating/non-read-only and must never be on a phone token`).toBe(false)
      }
    }
    // Explicit spot-checks required by the architect: update-apply and other write permissions are absent.
    for (const permission of [
      'updates.apply',
      'backup.manage',
      'sale.create',
      'sale.void',
      'sale.discount.override',
      'sale.reprint',
      'return.create',
      'return.disposition',
      'payment.manage',
      'inventory.adjust',
      'inventory.quarantine',
      'inventory.count.approve',
      'inventory.label.print',
      'purchase.post',
      'catalog.manage',
      'catalog.classification.manage',
      'users.manage',
      'store.manage',
      'outbox.manage',
      'expense.manage',
      'shift.open',
      'shift.close',
      'accounting.manage',
      'device.manage',
      'report.export',
      'rx.export',
      'ocr.review',
    ] as const) {
      expect(allowed.has(permission), `${permission} must be absent`).toBe(false)
      expect(isReadOnlyPermission(permission), `${permission} must not be classified read-only`).toBe(false)
    }
    // The classification itself is sound: every read-only key is a real permission, unique, and includes the report readers.
    for (const permission of READ_ONLY_PERMISSIONS) expect(ALL_PERMISSIONS, permission).toContain(permission)
    expect(new Set(READ_ONLY_PERMISSIONS).size).toBe(READ_ONLY_PERMISSIONS.length)
    for (const permission of ['store.read', 'inventory.read', 'ledger.read', 'report.dashboard', 'report.financial', 'report.inventory', 'audit.read'] as const) {
      expect(readOnly.has(permission), permission).toBe(true)
    }
  })

  it('token permissions are the intersection of the owner’s current effective permissions with the mobile read-only allow-list (never more than the owner currently has)', () => {
    const owner = permissionsForRoles(['owner'])
    // Full owner: exactly the read-only mobile set (no updates.apply despite the owner holding it).
    expect(mobilePermissionsForOwner(owner)).toEqual(new Set(MOBILE_READ_PERMISSIONS))
    expect(owner.has('updates.apply')).toBe(true)
    expect(mobilePermissionsForOwner(owner).has('updates.apply')).toBe(false)

    // Removing a report permission from the owner's effective roles removes it from the token too.
    const noFinancial: Set<Permission> = new Set([...owner].filter((permission) => permission !== 'report.financial'))
    const intersection = mobilePermissionsForOwner(noFinancial)
    expect(intersection.has('report.financial')).toBe(false)
    expect(intersection.has('report.mobile')).toBe(true)
    expect(intersection.has('report.dashboard')).toBe(true)
    expect([...intersection].every((permission) => noFinancial.has(permission))).toBe(true)

    // A custom/minimal role that only has report.mobile gets only report.mobile (not report.dashboard/report.financial/inventory).
    expect(mobilePermissionsForOwner(new Set(['report.mobile']))).toEqual(new Set(['report.mobile']))
    // An effective set with extra mutating/read permissions never leaks them into the token.
    expect(mobilePermissionsForOwner(new Set(['report.mobile', 'report.dashboard', 'updates.apply', 'backup.manage', 'sale.create', 'store.manage']))).toEqual(
      new Set(['report.mobile', 'report.dashboard']),
    )
    // No report.mobile → empty set (mobileAccessAllowed refuses before this anyway).
    expect(mobilePermissionsForOwner(new Set(['report.dashboard', 'report.financial', 'report.inventory']))).toEqual(new Set())
    expect(mobilePermissionsForOwner(new Set())).toEqual(new Set())
    // Every element of the result is read-only by classification.
    for (const permission of mobilePermissionsForOwner(owner)) expect(isReadOnlyPermission(permission), permission).toBe(true)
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
