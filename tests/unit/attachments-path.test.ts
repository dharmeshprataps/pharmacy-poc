import { describe, expect, it } from 'vitest'
import { safeAttachmentPath } from '../../src/server/services/attachments'

describe('SYS-05 private attachment path containment', () => {
  it('resolves a normal attachment under the data directory', () => {
    const resolved = safeAttachmentPath('/tmp/pharmacy-data', 'attachments/store/a.bin')
    expect(resolved).toContain('a.bin')
  })

  it('rejects traversal and absolute paths on every platform', () => {
    expect(() => safeAttachmentPath('/tmp/pharmacy-data', '../outside.bin')).toThrow(/Invalid attachment path/)
    expect(() => safeAttachmentPath('/tmp/pharmacy-data', 'attachments/../../escape.bin')).toThrow(/Invalid attachment path/)
    expect(() => safeAttachmentPath('/tmp/pharmacy-data', '/etc/passwd')).toThrow(/Invalid attachment path/)
    expect(() => safeAttachmentPath('/tmp/pharmacy-data', '')).toThrow(/Invalid attachment path/)
  })
})
