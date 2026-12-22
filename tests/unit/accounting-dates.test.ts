import { describe, expect, it } from 'vitest'
import {
  correctionAccountingDate,
  expenseAccountingDate,
  maxAccountingDate,
  returnAccountingDate,
  shiftOpeningAccountingDate,
  shiftVarianceAccountingDate,
  stockCountAccountingDate,
  supplierCreditNoteAccountingDate,
  utcDate,
  voidAccountingDate,
} from '../../src/server/services/accounting-dates'

describe('FIN-06 shared accounting-date contract (B1/B3)', () => {
  it('never dates a sale void before its sale: early-morning IST (UTC still previous day) is clamped to the sale date', () => {
    // 00:30 IST on 2026-12-23 is 2026-12-22T19:00Z. A void recorded then has no business_date in legacy
    // rows and its created_at UTC date is 2026-12-22 — it must still be dated 2026-12-23 like the sale.
    expect(utcDate('2026-12-22T19:00:00.000Z')).toBe('2026-12-22')
    expect(voidAccountingDate('2026-12-23', null, '2026-12-22T19:00:00.000Z')).toBe('2026-12-23')
    // Persisted store business date wins when the void is recorded later than the sale.
    expect(voidAccountingDate('2026-12-23', '2026-12-24', '2026-12-24T05:00:00.000Z')).toBe('2026-12-24')
    // A persisted (or legacy fallback) void date earlier than the sale is clamped up to the sale date.
    expect(voidAccountingDate('2026-12-23', '2026-12-22', '2026-12-22T19:00:00.000Z')).toBe('2026-12-23')
    expect(voidAccountingDate('2026-12-31', '2027-01-01', '2027-01-01T05:00:00.000Z')).toBe('2027-01-01')
  })

  it('clamps a backdated sales return to the original sale date, while a later return keeps its own date', () => {
    expect(returnAccountingDate('2026-12-23', '2026-12-22')).toBe('2026-12-23')
    expect(returnAccountingDate('2026-12-23', '2026-12-24')).toBe('2026-12-24')
    expect(returnAccountingDate('2026-12-23', '2026-12-23')).toBe('2026-12-23')
    // Missing sale date falls back to the return date.
    expect(returnAccountingDate(null, '2026-12-22')).toBe('2026-12-22')
  })

  it('shift opening/variance use persisted business dates and deterministic fallbacks', () => {
    // Opening: persisted store business date beats the UTC opened_at date.
    expect(shiftOpeningAccountingDate('2026-12-23', '2026-12-22T19:00:00.000Z')).toBe('2026-12-23')
    expect(shiftOpeningAccountingDate(null, '2026-12-22T19:00:00.000Z')).toBe('2026-12-22')
    // Variance: closed business date, then opening business date, then UTC closed_at.
    expect(shiftVarianceAccountingDate('2026-12-23', '2026-12-24', '2026-12-23T19:00:00.000Z')).toBe('2026-12-24')
    expect(shiftVarianceAccountingDate('2026-12-23', null, '2026-12-23T19:00:00.000Z')).toBe('2026-12-23')
    expect(shiftVarianceAccountingDate(null, null, '2026-12-23T19:00:00.000Z')).toBe('2026-12-23')
  })

  it('expenses, supplier credit notes, stock counts and corrections prefer their persisted business date', () => {
    expect(expenseAccountingDate('2026-12-23', '2026-12-22T19:00:00.000Z')).toBe('2026-12-23')
    expect(expenseAccountingDate(null, '2026-12-22T19:00:00.000Z')).toBe('2026-12-22')
    expect(supplierCreditNoteAccountingDate('2026-12-23', '2026-12-22T19:00:00.000Z')).toBe('2026-12-23')
    expect(supplierCreditNoteAccountingDate(null, '2026-12-22T19:00:00.000Z')).toBe('2026-12-22')
    expect(stockCountAccountingDate('2026-12-23', '2026-12-22T19:00:00.000Z')).toBe('2026-12-23')
    expect(stockCountAccountingDate(null, '2026-12-22T19:00:00.000Z')).toBe('2026-12-22')
    // Correction: persisted correction business date, then linked ledger doc_date, then UTC created_at.
    expect(correctionAccountingDate('2026-12-24', '2026-12-22', '2026-12-22T19:00:00.000Z')).toBe('2026-12-24')
    expect(correctionAccountingDate(null, '2026-12-23', '2026-12-22T19:00:00.000Z')).toBe('2026-12-23')
    expect(correctionAccountingDate(null, null, '2026-12-22T19:00:00.000Z')).toBe('2026-12-22')
  })

  it('maxAccountingDate ignores empty values and returns the latest ISO date', () => {
    expect(maxAccountingDate('', null, undefined)).toBe('')
    expect(maxAccountingDate('2026-12-22', '', '2026-12-23', '2026-12-21')).toBe('2026-12-23')
    expect(maxAccountingDate(null, '2027-01-01T09:00:00Z')).toBe('2027-01-01')
  })
})
