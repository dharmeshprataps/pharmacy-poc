export interface UnitDef {
  code: string
  label: string
  factorToBase: number
  canSell: boolean
  canPurchase: boolean
  isDefaultSale?: boolean
  isDefaultPurchase?: boolean
}

export function validateUnitDefs(units: UnitDef[]): void {
  if (units.length === 0) throw new Error('At least one unit is required')
  const codes = new Set<string>()
  let hasBase = false
  for (const u of units) {
    if (!/^[a-z][a-z0-9_]{1,24}$/.test(u.code)) throw new Error(`Invalid unit code: ${u.code}`)
    if (codes.has(u.code)) throw new Error(`Duplicate unit code: ${u.code}`)
    codes.add(u.code)
    if (!Number.isInteger(u.factorToBase) || u.factorToBase < 1) throw new Error(`Unit ${u.code} needs a positive integer factor`)
    if (u.factorToBase === 1) hasBase = true
    if (!u.canSell && !u.canPurchase) throw new Error(`Unit ${u.code} must be usable for sale or purchase`)
  }
  if (!hasBase) throw new Error('A base unit with factor 1 is required')
  if (!units.some((u) => u.canSell)) throw new Error('At least one sale unit is required')
  if (!units.some((u) => u.canPurchase)) throw new Error('At least one purchase unit is required')
  if (units.filter((u) => u.isDefaultSale).length > 1) throw new Error('Only one default sale unit allowed')
  if (units.filter((u) => u.isDefaultPurchase).length > 1) throw new Error('Only one default purchase unit allowed')
}

export function findUnit(units: UnitDef[], code: string): UnitDef {
  const u = units.find((x) => x.code === code)
  if (!u) throw new Error(`Unknown unit "${code}"`)
  return u
}

/** Convert a whole number of sale/purchase units into integer base units. */
export function unitsToBase(qtyUnits: number, unit: Pick<UnitDef, 'factorToBase'>): number {
  if (!Number.isInteger(qtyUnits) || qtyUnits <= 0) throw new Error('Quantity must be a positive whole number')
  const result = qtyUnits * unit.factorToBase
  if (!Number.isSafeInteger(result)) throw new Error('Quantity is too large')
  return result
}

/** Unit price from a pack MRP. Both amounts in paise. */
export function unitMrpPaise(packMrpPaise: number, packSizeBase: number, factorToBase: number): number {
  if (packSizeBase <= 0 || factorToBase <= 0) throw new Error('Invalid pack conversion')
  return Math.floor((packMrpPaise * factorToBase * 2 + packSizeBase) / (2 * packSizeBase))
}
