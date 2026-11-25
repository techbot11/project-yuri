import { describe, expect, it } from 'vitest'
import { canPasteInto, displayPath, fuzzyScore, groupMatches, joinRel, parentOf, parseGlobs, rankFiles, rankSymbols } from './ide-files'
import type { IdeSymbol } from './ide-types'

describe('ide-files', () => {
  it('parentOf/joinRel', () => {
    expect(parentOf('src/a/b.ts')).toBe('src/a')
    expect(parentOf('b.ts')).toBe('')
    expect(joinRel('', 'a.ts')).toBe('a.ts')
    expect(joinRel('src', 'a.ts')).toBe('src/a.ts')
    expect(displayPath('/Users/me/x/y', '/Users/me')).toBe('~/x/y')
    expect(displayPath('/tmp/y', '/Users/me')).toBe('/tmp/y')
  })

  it('canPasteInto refuses a folder into itself', () => {
    expect(canPasteInto('src', 'src')).toBe(false)
    expect(canPasteInto('src', 'src/inner')).toBe(false)
    expect(canPasteInto('src', 'srcx')).toBe(true)
    expect(canPasteInto('src/a.ts', '')).toBe(true)
  })

  it('parseGlobs trims and drops empties', () => {
    expect(parseGlobs(' *.ts, src/** ,, ')).toEqual(['*.ts', 'src/**'])
    expect(parseGlobs('')).toEqual([])
  })

  it('groupMatches keeps file order', () => {
    const m = [{ path: 'b.ts', line: 1, column: 1, snippet: 'x' }, { path: 'a.ts', line: 2, column: 1, snippet: 'y' }, { path: 'b.ts', line: 5, column: 1, snippet: 'z' }]
    expect(groupMatches(m).map((g) => [g.path, g.matches.length])).toEqual([['b.ts', 2], ['a.ts', 1]])
  })

  it('fuzzyScore prefers basename and contiguous matches', () => {
    expect(fuzzyScore('xyz', 'src/a.ts')).toBeNull()
    const files = ['src/components/ide/Sidebar.tsx', 'src/side/bar.ts', 'docs/sidebar-notes.md', 'apps/x/SomeIdeBar.ts']
    expect(rankFiles('sidebar', files)[0]).toBe('src/components/ide/Sidebar.tsx')
    expect(rankFiles('', files)).toEqual(files)
    expect(fuzzyScore('st', 'src/a.ts')).not.toBeNull()
  })

  it('rankSymbols', () => {
    const syms: IdeSymbol[] = [
      { name: 'useIdeStore', kind: 'const', path: 'a.ts', line: 1, col: 1 },
      { name: 'IdeStore', kind: 'class', path: 'b.ts', line: 1, col: 1 },
      { name: 'other', kind: 'function', path: 'c.ts', line: 1, col: 1 },
    ]
    expect(rankSymbols('idestore', syms).map((s) => s.name)).toEqual(['IdeStore', 'useIdeStore'])
  })
})
