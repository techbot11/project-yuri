import { describe, expect, it } from 'vitest'
import { sidebarModel } from './ide-sidebar'
import type { IdeProject, IdeSession, IdeState } from './ide-types'

const project = (id: string, order: number, groupId: string | null = null): IdeProject => ({
  id, name: id, path: `/${id}`, color: '#fff', groupId, badge: null, parentProjectId: null, worktreeBranch: null,
  packageManager: null, worktreeSetup: null, worktreeCleanup: null, order, createdAt: 1,
})
const session = (id: string, projectId: string, order: number, extra: Partial<IdeSession> = {}): IdeSession => ({
  id, projectId, name: id, cwd: '/', adapterId: 'claude', view: 'chat', resumeId: null, extraArgs: null, pinned: false,
  nameSetByUser: false, order, createdAt: 1, lastActiveAt: null, archivedAt: null, ...extra,
})
const base = (over: Partial<IdeState> = {}): IdeState => ({
  projects: [], groups: [], sessions: [], terminals: [], settings: { activeProjectId: null, activeSessionId: null, activeGroupId: null, defaultView: 'chat', chatDefaults: {} }, ...over,
})

describe('sidebarModel', () => {
  it('groups by order with ungrouped last', () => {
    const m = sidebarModel(base({
      groups: [{ id: 'g2', name: 'B', gradient: '', order: 1 }, { id: 'g1', name: 'A', gradient: '', order: 0 }],
      projects: [project('loose', 0), project('p1', 0, 'g1'), project('p2', 0, 'g2')],
    }), {}, [])
    expect(m.map((g) => g.group?.name ?? '(none)')).toEqual(['A', 'B', '(none)'])
  })

  it('pinned sessions first', () => {
    const m = sidebarModel(base({ projects: [project('p', 0)], sessions: [session('a', 'p', 0), session('b', 'p', 1, { pinned: true })] }), {}, [])
    expect(m[0]!.projects[0]!.sessions.map((s) => s.session.id)).toEqual(['b', 'a'])
  })

  it('worktree projects nest under their parent', () => {
    const wt = { ...project('wt', 0), parentProjectId: 'a', worktreeBranch: 'fix' }
    const m = sidebarModel(base({ projects: [project('a', 0), wt], sessions: [session('s', 'wt', 0)] }), {}, [])
    expect(m[0]!.projects.map((p) => p.project.id)).toEqual(['a'])
    expect(m[0]!.projects[0]!.worktrees.map((w) => [w.project.id, w.sessions.map((x) => x.session.id)])).toEqual([['wt', ['s']]])
  })

  it('archived excluded', () => {
    const m = sidebarModel(base({ projects: [project('p', 0)], sessions: [session('a', 'p', 0, { archivedAt: 5 }), session('b', 'p', 1)] }), {}, [])
    expect(m[0]!.projects[0]!.sessions.map((s) => s.session.id)).toEqual(['b'])
  })

  it('a pending approval makes the ring needs-you; working status makes it working', () => {
    const m = sidebarModel(base({ projects: [project('p', 0)], sessions: [session('a', 'p', 0), session('b', 'p', 1)] }),
      { b: { working: true, awaitingInput: false, tool: null, lastEventAt: 1 } },
      [{ id: 'ide-1', sessionId: 'a', kind: 'tool', title: '', detail: '', canAlways: true, createdAt: 1 }])
    expect(m[0]!.projects[0]!.sessions.map((s) => s.ring)).toEqual(['needs-you', 'working'])
  })
})
