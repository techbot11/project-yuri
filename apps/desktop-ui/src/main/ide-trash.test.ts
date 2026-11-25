import { describe, expect, it } from 'vitest'
import { isTrashable } from './ide-trash'

describe('trash guard', () => {
  const home = '/Users/me'
  it('refuses the root, the home folder and what contains it', () => {
    for (const p of ['/', '/Users', '/Users/me', '/Users/me/', '/Users/me/../me', 'relative/x', '', 42, '/tmp/x\0y']) expect(isTrashable(p, home)).toBe(false)
  })
  it('allows a file inside a project', () => {
    expect(isTrashable('/Users/me/code/app/src/a.ts', home)).toBe(true)
    expect(isTrashable('/Volumes/work/repo', home)).toBe(true)
  })
})
