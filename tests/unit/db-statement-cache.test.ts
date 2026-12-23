/**
 * SYS-10 (#80) import memory optimisation helpers: per-connection prepared-statement cache and the
 * scoped FILE temp-store helper used by import staging/preview. These pin correctness (fresh bindings,
 * LRU eviction, temp_store restore, no throw inside a transaction) without asserting native byte counts.
 */
import { describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { clearStatementCache, installStatementCache, openDatabase, withFileTempStore, withImmediate } from '../../src/server/db'

describe('SYS-10 database memory helpers', () => {
  it('reuses a prepared statement while binding fresh values and returns a new one after clearing', () => {
    const db = openDatabase(':memory:')
    try {
      db.exec('CREATE TABLE t(x INTEGER, y TEXT)')
      const insertSql = 'INSERT INTO t(x, y) VALUES (?, ?)'
      const first = db.prepare(insertSql)
      first.run(1, 'a')
      expect(db.prepare(insertSql)).toBe(first)
      const second = db.prepare(insertSql)
      second.run(2, 'b')
      const selectSql = 'SELECT x, y FROM t ORDER BY x'
      expect(db.prepare(selectSql).all()).toEqual([{ x: 1, y: 'a' }, { x: 2, y: 'b' }])
      expect(db.prepare(selectSql).all()).toEqual([{ x: 1, y: 'a' }, { x: 2, y: 'b' }])
      clearStatementCache(db)
      expect(db.prepare(insertSql)).not.toBe(first)
      // The recompiled statement still binds new parameters correctly.
      db.prepare(insertSql).run(3, 'c')
      expect(db.prepare(selectSql).all().length).toBe(3)
    } finally {
      db.close()
    }
  })

  it('bounds the cache with LRU eviction and re-prepares evicted SQL correctly', () => {
    // Raw connection so installStatementCache is applied exactly once (openDatabase installs its own cache).
    const db = new DatabaseSync(':memory:')
    installStatementCache(db, 2)
    try {
      db.exec('CREATE TABLE t(x INTEGER)')
      const first = db.prepare('INSERT INTO t(x) VALUES (1)')
      first.run()
      db.prepare('INSERT INTO t(x) VALUES (2)').run()
      db.prepare('INSERT INTO t(x) VALUES (3)').run() // evicts the least-recently-used statement
      // The evicted SQL is re-prepared on the next request; its fresh binding must still run correctly.
      const again = db.prepare('INSERT INTO t(x) VALUES (1)')
      expect(again).not.toBe(first)
      again.run()
      expect((db.prepare('SELECT x FROM t ORDER BY x').all() as Array<{ x: number }>).map((r) => r.x)).toEqual([1, 1, 2, 3])
    } finally {
      clearStatementCache(db)
      db.close()
    }
  })

  it('restores temp_store after the scoped FILE run and is a safe no-op inside an active transaction', () => {
    const db = openDatabase(':memory:')
    try {
      const modeOf = (): number => (db.prepare('PRAGMA temp_store').get() as { temp_store: number }).temp_store
      expect(modeOf()).toBe(2) // MEMORY default
      const seen: number[] = []
      const result = withFileTempStore(db, () => {
        seen.push(modeOf())
        return 42
      })
      expect(result).toBe(42)
      expect(seen).toEqual([1]) // FILE during the scoped run
      expect(modeOf()).toBe(2)
      // SQLite rejects a temp_store change inside BEGIN; the helper must not attempt one there.
      let inside = -1
      withImmediate(db, () => {
        withFileTempStore(db, () => {
          inside = modeOf()
        })
      })
      expect(inside).toBe(2)
      expect(modeOf()).toBe(2)
    } finally {
      db.close()
    }
  })
})
