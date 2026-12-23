/**
 * SYS-12 (#82) keyboard-wedge scanner resolution boundary.
 *
 * A keyboard-wedge scanner is just very fast keyboard input: the UI keeps one
 * focused input and submits on Enter/Tab. The server resolves the scanned code
 * in one place instead of trusting the input as a product id:
 *   1. internal label codes (PSKU-/PLOT- short tokens or the canonical
 *      pharmapoc:// label URI) → the existing INV-07 label resolver (exact lot
 *      or SKU level with lot confirmation), never a manufacturer barcode;
 *   2. otherwise an EXACT manufacturer barcode match (product barcode or a
 *      barcode alias) → one product, or an ambiguous choice when the barcode is
 *      shared by variants;
 *   3. otherwise unknown → explicit recovery payload with safe name-search
 *      suggestions and a `scan.code.unknown` audit row. No product is selected.
 *
 * Resolution is read-only apart from the audit trail; it never creates a sale,
 * reservation or stock movement.
 */
import type { Db } from '../db'
import { fromJson } from '../db'
import type { ServiceContext } from '../context'
import { assertPermission } from '../context'
import { AppError, badRequest, forbidden } from '../../shared/errors'
import { writeAudit } from '../audit'
import { parseLabelCode } from '../../shared/labels'
import { resolveLabel } from './labels'
import { searchProducts, type ProductSearchItem } from './catalog'

export interface ScanProductHit {
  productId: string
  skuCode: string
  name: string
  strength: string | null
  packLabel: string
  barcode: string | null
  category: string | null
  matchType: string
  totalSaleable: number
}

export interface ScanSuggestion {
  productId: string
  skuCode: string
  name: string
  strength: string | null
  packLabel: string
  barcode: string | null
  matchType: string
}

export interface ScanResolveResult {
  kind: 'label' | 'product' | 'ambiguous' | 'unknown'
  /** The trimmed code exactly as normalised for lookup (control characters stripped). */
  code: string
  message: string
  requiresExplicitSelection: boolean
  product?: ScanProductHit
  items?: ScanProductHit[]
  suggestions?: ScanSuggestion[]
  label?: Record<string, unknown>
  /** Total active variants sharing the scanned barcode (may exceed the displayed items). */
  totalMatches?: number
  /** True when a shared barcode has more variants than are displayed (capped at 20). */
  truncated?: boolean
  recovery?: {
    kind: 'unknown'
    actions: Array<'scan_again' | 'search_by_name'>
    searchHint: string
  }
  auditAction: 'scan.code.resolved' | 'scan.code.unknown'
}

function cleanScanCode(raw: unknown): string {
  if (typeof raw !== 'string') throw badRequest('INVALID_SCAN_CODE', 'Scan or type a barcode or internal label code.')
  // Strip ASCII control characters a wedge scanner may append (CR, LF, TAB, STX/ETX).
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim()
  if (!cleaned) throw badRequest('INVALID_SCAN_CODE', 'Scan or type a barcode or internal label code.')
  if (cleaned.length > 300) throw badRequest('INVALID_SCAN_CODE', 'The scanned code is too long (maximum 300 characters). Check the scanner and try again.')
  return cleaned
}

function hitFromItem(item: ProductSearchItem, matchType = item.matchType): ScanProductHit {
  return {
    productId: item.id,
    skuCode: item.skuCode,
    name: item.name,
    strength: item.strength,
    packLabel: item.packLabel,
    barcode: item.barcode,
    category: item.category,
    matchType,
    totalSaleable: item.totalSaleable,
  }
}

function isLabelLike(code: string): boolean {
  return parseLabelCode(code) !== null || /^(PSKU-|PLOT-|pharmapoc:\/\/label\/)/i.test(code)
}

/** Exact barcode match only — fuzzy name hits are suggestions, never a silent selection. */
function exactBarcodeItems(items: ProductSearchItem[], code: string): ProductSearchItem[] {
  const lower = code.toLowerCase()
  return items.filter((item) => {
    if (item.matchType !== 'barcode') return false
    if ((item.barcode ?? '').toLowerCase() === lower) return true
    return (item.aliases ?? []).some((alias) => alias.kind === 'barcode' && alias.alias.toLowerCase() === lower)
  })
}

export function resolveScanCode(ctx: ServiceContext, input: { code?: unknown }): ScanResolveResult {
  assertPermission(ctx, 'catalog.read')
  const code = cleanScanCode(input.code)
  const now = ctx.now()

  // 1. Internal label code → existing label resolver (has its own audit event too).
  if (isLabelLike(code)) {
    try {
      const resolution = resolveLabel(ctx, { code }) as unknown as Record<string, unknown>
      const product = (resolution.product ?? {}) as Record<string, any>
      const lot = (resolution.lot ?? null) as Record<string, any> | null
      const level = resolution.level === 'lot' ? 'lot' : 'sku'
      const auditId = writeAudit(ctx.db, {
        storeId: ctx.actor.storeId,
        actorUserId: ctx.actor.userId,
        action: 'scan.code.resolved',
        entityType: 'scan',
        entityId: null,
        after: {
          code,
          kind: 'label',
          level,
          productId: product.id ?? null,
          productName: product.name ?? null,
          skuCode: product.skuCode ?? null,
          lotId: lot?.id ?? null,
          batchNo: lot?.batchNo ?? null,
          requiresLotConfirmation: Boolean(resolution.requiresLotConfirmation),
        },
        now,
      })
      return {
        kind: 'label',
        code,
        message: String(resolution.message ?? 'Internal label resolved.'),
        requiresExplicitSelection: false,
        product: product.id
          ? {
              productId: String(product.id),
              skuCode: String(product.skuCode ?? ''),
              name: String(product.name ?? ''),
              strength: (product.strength ?? null) as string | null,
              packLabel: String(product.packLabel ?? ''),
              barcode: (product.barcode ?? null) as string | null,
              category: (product.category ?? null) as string | null,
              matchType: 'label',
              totalSaleable: 0,
            }
          : undefined,
        label: { ...resolution, auditEventId: auditId },
        auditAction: 'scan.code.resolved',
      }
    } catch (error) {
      if (error instanceof AppError && (error.status === 400 || error.status === 404)) {
        return unknownResult(ctx, code, error.message, [])
      }
      throw error
    }
  }

  // 2. Manufacturer barcode: exact match only; fuzzy hits become suggestions.
  // Fetch up to 50 candidates, but count the exact shared variants in SQL so a
  // barcode shared by more than 20 variants is reported truthfully (and capped
  // at 20 choices) rather than silently truncated to the search page size.
  const search = searchProducts(ctx, { q: code, status: 'active', limit: 50, offset: 0 })
  const exact = exactBarcodeItems(search.items, code)
  const lowerCode = code.toLowerCase()
  const exactTotalRow = ctx.db
    .prepare(
      `SELECT COUNT(DISTINCT p.id) AS c FROM products p WHERE p.store_id = ? AND p.status = 'active' AND (lower(p.barcode) = ? OR EXISTS (SELECT 1 FROM product_aliases a WHERE a.product_id = p.id AND a.kind = 'barcode' AND lower(a.alias) = ?))`,
    )
    .get(ctx.actor.storeId, lowerCode, lowerCode) as { c: number }
  const exactTotal = Math.max(Number(exactTotalRow.c), exact.length)
  if (exact.length === 1 && exactTotal === 1) {
    const hit = hitFromItem(exact[0], 'barcode')
    const auditId = writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'scan.code.resolved',
      entityType: 'scan',
      entityId: null,
      after: { code, kind: 'product', productId: hit.productId, productName: hit.name, skuCode: hit.skuCode, matchType: 'barcode' },
      now,
    })
    return {
      kind: 'product',
      code,
      message: 'Barcode matched one product variant. Confirm the pack before billing.',
      requiresExplicitSelection: false,
      product: hit,
      auditAction: 'scan.code.resolved',
      label: { auditEventId: auditId },
    }
  }
  if (exact.length > 0 && exactTotal > 1) {
    const capped = exact.slice(0, 20)
    const truncated = exactTotal > capped.length
    const hits = capped.map((item) => hitFromItem(item, 'barcode'))
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'scan.code.resolved',
      entityType: 'scan',
      entityId: null,
      after: {
        code,
        kind: 'ambiguous',
        matchCount: exactTotal,
        shownCount: hits.length,
        truncated,
        productIds: hits.map((h) => h.productId),
        names: hits.map((h) => h.name),
      },
      now,
    })
    return {
      kind: 'ambiguous',
      code,
      message: truncated
        ? `This barcode is shared by ${exactTotal} product variants; only the first ${capped.length} are shown. Choose the intended strength, form and pack — nothing was selected automatically. Correct the shared barcode or search by name/SKU to narrow it down.`
        : `This barcode is shared by ${hits.length} product variants. Choose the intended strength, form and pack — nothing was selected automatically.`,
      requiresExplicitSelection: true,
      items: hits,
      totalMatches: exactTotal,
      truncated,
      auditAction: 'scan.code.resolved',
    }
  }

  // 3. Unknown: safe recovery with suggestions; no product selected.
  const suggestions = search.items
    .filter((item) => item.matchType !== 'barcode')
    .slice(0, 4)
    .map<ScanSuggestion>((item) => ({
      productId: item.id,
      skuCode: item.skuCode,
      name: item.name,
      strength: item.strength,
      packLabel: item.packLabel,
      barcode: item.barcode,
      matchType: item.matchType,
    }))
  return unknownResult(
    ctx,
    code,
    'This code is not a known internal label or manufacturer barcode in this store. Nothing was selected — check the code and scan again, or search by product name.',
    suggestions,
  )
}

function unknownResult(ctx: ServiceContext, code: string, message: string, suggestions: ScanSuggestion[]): ScanResolveResult {
  const now = ctx.now()
  writeAudit(ctx.db, {
    storeId: ctx.actor.storeId,
    actorUserId: ctx.actor.userId,
    action: 'scan.code.unknown',
    entityType: 'scan',
    entityId: null,
    after: { code, kind: 'unknown', suggestionCount: suggestions.length, suggestionSkuCodes: suggestions.map((s) => s.skuCode) },
    now,
  })
  return {
    kind: 'unknown',
    code,
    message,
    requiresExplicitSelection: false,
    suggestions,
    recovery: {
      kind: 'unknown',
      actions: ['scan_again', 'search_by_name'],
      searchHint: 'Check the printed code, scan it again, or search by product name / SKU below. No product was selected.',
    },
    auditAction: 'scan.code.unknown',
  }
}

export interface ScanHistoryItem {
  id: string
  action: string
  kind: string
  code: string
  productId: string | null
  productName: string | null
  skuCode: string | null
  detail: string | null
  actorName: string | null
  createdAt: string
}

/** Recent scanner resolutions/unknowns from the audit trail (session-recovery aid). */
export function listScanHistory(ctx: ServiceContext, input: { limit?: unknown } = {}): { items: ScanHistoryItem[]; total: number } {
  const canRead = ['catalog.read', 'audit.read', 'report.audit'].some((p) => ctx.actor.permissions.has(p as never))
  if (!canRead) throw forbidden('Missing permission: catalog.read or audit.read', { permission: 'catalog.read' })
  const raw = Number(input.limit)
  const limit = Number.isFinite(raw) && raw > 0 ? Math.min(30, Math.max(1, Math.floor(raw))) : 10
  const db: Db = ctx.db
  const total = (db.prepare("SELECT COUNT(*) AS c FROM audit_events WHERE store_id = ? AND action IN ('scan.code.resolved','scan.code.unknown')").get(ctx.actor.storeId) as { c: number }).c
  const rows = db
    .prepare(
      "SELECT e.id, e.action, e.after_json, e.created_at, e.actor_user_id, u.display_name AS actor_name FROM audit_events e LEFT JOIN users u ON u.id = e.actor_user_id WHERE e.store_id = ? AND e.action IN ('scan.code.resolved','scan.code.unknown') ORDER BY e.created_at DESC, e.rowid DESC LIMIT ?",
    )
    .all(ctx.actor.storeId, limit) as Array<{ id: string; action: string; after_json: string | null; created_at: string; actor_name: string | null }>
  const items: ScanHistoryItem[] = rows.map((row) => {
    const after = fromJson<Record<string, any>>(row.after_json, {})
    const kind = String(after.kind ?? 'unknown')
    return {
      id: row.id,
      action: row.action,
      kind,
      code: String(after.code ?? ''),
      productId: (after.productId ?? null) as string | null,
      productName: (after.productName ?? null) as string | null,
      skuCode: (after.skuCode ?? null) as string | null,
      detail:
        kind === 'label'
          ? after.level === 'lot'
            ? `Lot label${after.batchNo ? ` · batch ${after.batchNo}` : ''}`
            : 'SKU label — confirm lot'
          : kind === 'ambiguous'
            ? `Shared barcode · ${after.matchCount ?? 1} variants`
            : kind === 'unknown'
              ? after.suggestionCount
                ? `Unknown code · ${after.suggestionCount} suggestion(s)`
                : 'Unknown code'
              : 'Barcode matched one product',
      actorName: row.actor_name,
      createdAt: row.created_at,
    }
  })
  return { items, total }
}
