import { describe, expect, it } from 'vitest'
import { diffPanelId, filePanelId, panelIdFor, parsePanelId, prPanelId, sessionPanelId, terminalPanelId } from './ide-panels'

describe('panel ids', () => {
  it('round-trip', () => {
    expect(parsePanelId(sessionPanelId('s1'))).toEqual({ kind: 'session', sessionId: 's1' })
    expect(parsePanelId(filePanelId('p1', 'src/a b:c.ts'))).toEqual({ kind: 'file', projectId: 'p1', path: 'src/a b:c.ts' })
    expect(parsePanelId(diffPanelId('p1', 'x.ts', true))).toEqual({ kind: 'diff', projectId: 'p1', path: 'x.ts', staged: true })
    expect(diffPanelId('p1', 'x.ts', false)).not.toBe(diffPanelId('p1', 'x.ts', true))
    expect(parsePanelId('garbage')).toBeNull()
    expect(panelIdFor({ kind: 'file', projectId: 'p1', path: 'a', line: 3 })).toBe(filePanelId('p1', 'a'))
  })

  it('round-trip for pull requests, terminals and commit diffs', () => {
    expect(parsePanelId(prPanelId('p1', 12))).toEqual({ kind: 'pr', projectId: 'p1', number: 12 })
    expect(parsePanelId(terminalPanelId('t_abc'))).toEqual({ kind: 'terminal', terminalId: 't_abc' })
    const id = panelIdFor({ kind: 'diff', projectId: 'p1', path: 'a/b.ts', staged: false, commit: 'abc1234', oldPath: 'old.ts' })
    expect(parsePanelId(id)).toEqual({ kind: 'diff', projectId: 'p1', path: 'a/b.ts', staged: false, commit: 'abc1234' })
    expect(id).not.toBe(diffPanelId('p1', 'a/b.ts', false))
    expect(parsePanelId('pr:p1:x')).toBeNull()
  })
})
