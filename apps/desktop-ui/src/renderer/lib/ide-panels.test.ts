import { describe, expect, it } from 'vitest'
import { diffPanelId, filePanelId, panelIdFor, parsePanelId, sessionPanelId } from './ide-panels'

describe('panel ids', () => {
  it('round-trip', () => {
    expect(parsePanelId(sessionPanelId('s1'))).toEqual({ kind: 'session', sessionId: 's1' })
    expect(parsePanelId(filePanelId('p1', 'src/a b:c.ts'))).toEqual({ kind: 'file', projectId: 'p1', path: 'src/a b:c.ts' })
    expect(parsePanelId(diffPanelId('p1', 'x.ts', true))).toEqual({ kind: 'diff', projectId: 'p1', path: 'x.ts', staged: true })
    expect(diffPanelId('p1', 'x.ts', false)).not.toBe(diffPanelId('p1', 'x.ts', true))
    expect(parsePanelId('garbage')).toBeNull()
    expect(panelIdFor({ kind: 'file', projectId: 'p1', path: 'a', line: 3 })).toBe(filePanelId('p1', 'a'))
  })
})
