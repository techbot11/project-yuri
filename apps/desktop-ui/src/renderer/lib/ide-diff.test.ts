import { describe, expect, it } from 'vitest'
import { revertHunk } from './ide-diff'

const original = 'a\nb\nc\nd\n'

describe('revertHunk', () => {
  it('restores a modified block', () => {
    const modified = 'a\nB\nC\nd\n'
    expect(revertHunk(modified, original, { originalStartLineNumber: 2, originalEndLineNumber: 3, modifiedStartLineNumber: 2, modifiedEndLineNumber: 3 })).toBe(original)
  })
  it('re-inserts deleted lines', () => {
    const modified = 'a\nd\n'   // b, c deleted after modified line 1
    expect(revertHunk(modified, original, { originalStartLineNumber: 2, originalEndLineNumber: 3, modifiedStartLineNumber: 1, modifiedEndLineNumber: 0 })).toBe(original)
    expect(revertHunk('c\nd\n', original, { originalStartLineNumber: 1, originalEndLineNumber: 2, modifiedStartLineNumber: 0, modifiedEndLineNumber: 0 })).toBe(original)
  })
  it('removes added lines', () => {
    const modified = 'a\nb\nx\ny\nc\nd\n'
    expect(revertHunk(modified, original, { originalStartLineNumber: 2, originalEndLineNumber: 0, modifiedStartLineNumber: 3, modifiedEndLineNumber: 4 })).toBe(original)
  })
  it('keeps the trailing newline', () => {
    expect(revertHunk('a\nb\nc\nD\n', original, { originalStartLineNumber: 4, originalEndLineNumber: 4, modifiedStartLineNumber: 4, modifiedEndLineNumber: 4 })).toBe(original)
    expect(revertHunk('a\nb\nc\nd', 'a\nb\nc\nd', { originalStartLineNumber: 1, originalEndLineNumber: 1, modifiedStartLineNumber: 1, modifiedEndLineNumber: 1 })).toBe('a\nb\nc\nd')
  })
})
