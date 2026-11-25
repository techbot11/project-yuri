import { describe, expect, it } from 'vitest'
import { sidebarModel } from './ide-sidebar'
import type { IdeProject, IdeSession, IdeState } from './ide-types'

const project = (id: string, order: number, groupId: string | null = null): IdeProject => ({
  id, name: id, path: `/${id}`, color: '#fff', groupId, badge: null, parentProjectId: null, worktreeBranch: null,
  packageManager: null, worktreeSetup: null, worktreeCleanup: null, order, createdAt: 1,
})
const session = (id: string, projectId: string, order: number, extra: Partial<IdeSession> = {}): IdeSession => ({
  id, projectId, name: id, cwd: '/', adapterId: 'claude', view: 'chat', resumeId: null, extraArgs: null, pinned: false,
  nameSetByUser: false, order, createdAt: 1, lastActiveAt: null, archivedAt: null, parentSessionId: null, createdBy: 'user', ...extra,
})
const base = (over: Partial<IdeState> = {}): IdeState => ({
  projects: [], groups: [], sessions: [], terminals: [], tasks: [], taskMembers: [], taskGates: [],
  settings: { activeProjectId: null, activeSessionId: null, activeGroupId: null, defaultView: 'chat', chatDefaults: {}, taskRoles: [], taskRolesDisabledByProject: {},
    autoArchive: true, keepAwake: true, notifyDone: true, notifyNeedsYou: true, zoom: 1, hotkeys: {} }, ...over,
})

describe('sidebarModel', () => {
  it('groups by order with ungrouped last', () => {
    const m = sidebarModel(base({
      groups: [{ id: 'g2', name: 'B', gradient: '', order: 1 }, { id: 'g1', name: 'A', gradient: '', order: 0 }],
      projects: [project('loose', 0), project('p1', 0, 'g1'), project('p2', 0, 'g2')],
    }), {}, [])
    expect(m.map((g) => g.group?.name ?? '(none)')).toEqual(['A', 'B', '(none)'])
  })

  it('Home is its own section, always first, even when it is reordered or the state lists it late', () => {
    const m = sidebarModel(base({
      groups: [{ id: 'g1', name: 'A', gradient: 'ocean', order: 0 }],
      projects: [project('p1', 0, 'g1'), project('loose', 1), { ...project('home', 5), name: 'Home' }],
    }), {}, [])
    expect(m.map((g) => (g.home ? 'home' : g.group?.name ?? '(none)'))).toEqual(['home', 'A', '(none)'])
    expect(m[0]!.projects.map((p) => p.project.id)).toEqual(['home'])
    expect(m.at(-1)!.projects.map((p) => p.project.id)).toEqual(['loose'])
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

  it('sub-sessions nest under their parent; team members are left out; tasks list under their project', () => {
    const task = { id: 'k_1', projectId: 'p', title: 'T', brief: 'b', status: 'awaiting-approval' as const, approvalMode: 'gated' as const, roleIds: [], leadSessionId: 'lead', summary: null, createdAt: 1, endedAt: null, endedReason: null }
    const m = (id: string, sessionId: string, state: 'idle' | 'dismissed' = 'idle') => ({
      id, taskId: 'k_1', sessionId, projectId: 'p', roleId: 'r', role: 'builder', title: id, charter: 'c', reportsTo: null, writes: true,
      skillsRequired: [], skillsSeen: [], launch: { systemPrompt: '', permissionMode: 'auto' as const }, hiredAt: 0, dismissedAt: null, state,
    })
    const model = sidebarModel(base({
      projects: [project('p', 0)],
      sessions: [session('a', 'p', 0), session('kid', 'p', 1, { parentSessionId: 'a', createdBy: 'agent' }), session('b', 'p', 2), session('lead', 'p', 3)],
      tasks: [task], taskMembers: [m('m1', 'lead'), m('m2', 'gone', 'dismissed')],
      taskGates: [{ id: 'g', taskId: 'k_1', memberId: 'm1', checkpoint: 'c', summary: 's', at: 0, decision: null, decidedAt: null, note: null }],
    }), {}, [])
    const p = model[0]!.projects[0]!
    expect(p.sessions.map((s) => [s.session.id, s.depth])).toEqual([['a', 0], ['kid', 1], ['b', 0]])
    expect(p.tasks).toEqual([{ task, count: 1, waiting: true }])
  })
})

