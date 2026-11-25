import { describe, expect, it } from 'vitest'
import { liveSessionsIn, splitChanges, statusLetter, worktreeName } from './ide-git'
import type { IdeGitFile, IdeSession, IdeState } from './ide-types'

const f = (path: string, index: string | null, worktree: string | null, untracked = false): IdeGitFile =>
  ({ path, index, worktree, untracked, staged: !untracked && index !== null && index !== '?' })

const session = (id: string, cwd: string, archivedAt: number | null = null): IdeSession => ({
  id, projectId: 'p', name: id, cwd, adapterId: 'claude', view: 'chat', resumeId: null, extraArgs: null, pinned: false,
  nameSetByUser: false, order: 0, createdAt: 0, lastActiveAt: null, archivedAt,
})

describe('ide-git', () => {
  it('splitChanges', () => {
    const files = [f('a.ts', 'M', null), f('b.ts', 'M', 'M'), f('c.ts', null, 'M'), f('n.ts', '?', '?', true)]
    const { staged, changes } = splitChanges(files)
    expect(staged.map((x) => x.path)).toEqual(['a.ts', 'b.ts'])
    expect(changes.map((x) => x.path)).toEqual(['b.ts', 'c.ts', 'n.ts'])
  })

  it('statusLetter', () => {
    expect(statusLetter(f('n', '?', '?', true), false)).toBe('U')
    expect(statusLetter(f('a', 'A', null), true)).toBe('A')
    expect(statusLetter(f('a', 'M', 'D'), false)).toBe('D')
    expect(statusLetter(f('a', 'R', null), true)).toBe('R')
    expect(statusLetter(f('a', 'U', 'U'), false)).toBe('!')
  })

  it('liveSessionsIn ignores archived and exited sessions', () => {
    const state = { projects: [], groups: [], settings: {} as IdeState['settings'], sessions: [session('a', '/r'), session('b', '/r/'), session('c', '/r', 5), session('d', '/r'), session('e', '/other')] } as IdeState
    expect(liveSessionsIn(state, { d: 0 }, '/r').map((s) => s.id)).toEqual(['a', 'b'])
  })

  it('worktreeName', () => {
    expect(worktreeName('Fix Login!', [])).toBe('fix-login')
    expect(worktreeName('app', ['app', 'app-2'])).toBe('app-3')
    expect(worktreeName('', [])).toBe('work')
  })
})
