import { describe, expect, it } from 'vitest'
import { branchMatch, filterScripts, liveSessionsIn, splitChanges, statusLetter, syncAction, trimOutput, worktreeName } from './ide-git'
import type { IdeGitFile, IdeGitStatus, IdeSession, IdeState } from './ide-types'

const f = (path: string, index: string | null, worktree: string | null, untracked = false): IdeGitFile =>
  ({ path, index, worktree, untracked, staged: !untracked && index !== null && index !== '?' })

const session = (id: string, cwd: string, archivedAt: number | null = null): IdeSession => ({
  id, projectId: 'p', name: id, cwd, adapterId: 'claude', view: 'chat', resumeId: null, extraArgs: null, pinned: false, parentSessionId: null, createdBy: 'user',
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
    const state = { projects: [], groups: [], terminals: [], tasks: [], taskMembers: [], taskGates: [], settings: {} as IdeState['settings'], sessions: [session('a', '/r'), session('b', '/r/'), session('c', '/r', 5), session('d', '/r'), session('e', '/other')] } as IdeState
    expect(liveSessionsIn(state, { d: 0 }, '/r').map((s) => s.id)).toEqual(['a', 'b'])
  })

  it('worktreeName', () => {
    expect(worktreeName('Fix Login!', [])).toBe('fix-login')
    expect(worktreeName('app', ['app', 'app-2'])).toBe('app-3')
    expect(worktreeName('', [])).toBe('work')
  })
})

describe('git panel helpers', () => {
  const st = (o: Partial<IdeGitStatus> = {}): IdeGitStatus => ({ enabled: true, branch: 'main', upstream: 'origin/main', hasRemote: true, ahead: 0, behind: 0, files: [], ...o })
  it('branchMatch prefers local, then a remote of the same name', () => {
    const b = { current: 'main', local: ['main', 'x'], remote: ['origin/x', 'origin/feat'] }
    expect(branchMatch(' x ', b)).toEqual({ local: 'x' })
    expect(branchMatch('feat', b)).toEqual({ remote: 'origin/feat' })
    expect(branchMatch('new-one', b)).toEqual({})
  })
  it('syncAction: commit when something is staged or typed, publish an unpublished branch, sync when ahead/behind', () => {
    expect(syncAction(st({ ahead: 2 }), 1, '')).toBe('commit')
    expect(syncAction(st({ ahead: 2 }), 0, 'msg')).toBe('commit')
    expect(syncAction(st({ upstream: null }), 0, '')).toBe('publish')
    expect(syncAction(st({ behind: 1 }), 0, '')).toBe('sync')
    expect(syncAction(st(), 0, '')).toBe('commit')
  })
  it('trimOutput caps lines', () => {
    expect(trimOutput('a\nb\nc\n', 2)).toBe('a\nb\n…(+1 more lines)')
  })
  it('filterScripts matches every word in name or command', () => {
    const s = [{ name: 'dev', command: 'pnpm run dev' }, { name: 'test', command: 'pnpm run test' }]
    expect(filterScripts('pnpm te', s).map((x) => x.name)).toEqual(['test'])
    expect(filterScripts('', s)).toHaveLength(2)
  })
})
