import { describe, expect, it } from 'vitest'
import { groupDrop, moveBefore, projectDrop, sessionDrop } from './ide-reorder'
import type { IdeProject, IdeSession, IdeState } from './ide-types'

const project = (id: string, order: number, groupId: string | null = null, parentProjectId: string | null = null): IdeProject => ({
  id, name: id, path: `/${id}`, color: '#fff', groupId, badge: null, parentProjectId, worktreeBranch: null,
  packageManager: null, worktreeSetup: null, worktreeCleanup: null, order, createdAt: 1,
})
const session = (id: string, projectId: string, order: number, archivedAt: number | null = null): IdeSession => ({
  id, projectId, name: id, cwd: '/', adapterId: 'claude', view: 'chat', resumeId: null, extraArgs: null, pinned: false,
  nameSetByUser: false, order, createdAt: 1, lastActiveAt: null, archivedAt, parentSessionId: null, createdBy: 'user',
})
const state = (): IdeState => ({
  groups: [{ id: 'g1', name: 'A', gradient: 'ocean', order: 0 }, { id: 'g2', name: 'B', gradient: 'ember', order: 1 }],
  projects: [project('home', -1), project('a', 0, 'g1'), project('b', 1, 'g1'), project('c', 2), project('d', 3, 'g2'), project('w', 4, null, 'a')],
  sessions: [session('s1', 'a', 0), session('s2', 'a', 1), session('s3', 'a', 2), session('x', 'c', 0), session('old', 'a', 3, 5)],
  terminals: [], tasks: [], taskMembers: [], taskGates: [], settings: {} as IdeState['settings'],
})

describe('sidebar reorder', () => {
  it('moveBefore', () => {
    expect(moveBefore(['a', 'b', 'c'], 'c', 'a')).toEqual(['c', 'a', 'b'])
    expect(moveBefore(['a', 'b', 'c'], 'a', null)).toEqual(['b', 'c', 'a'])
    expect(moveBefore(['a', 'b', 'c'], 'a', 'a')).toEqual(['a', 'b', 'c'])
    expect(moveBefore(['a', 'b'], 'z', 'a')).toEqual(['a', 'b'])
  })
  it('a project moves within its group, or into another group at its end', () => {
    expect(projectDrop(state(), 'b', { groupId: 'g1', beforeId: 'a' })).toEqual({ ids: ['b', 'a', 'c', 'd'] })
    expect(projectDrop(state(), 'c', { groupId: 'g1', beforeId: null })).toEqual({ groupId: 'g1', ids: ['a', 'b', 'c', 'd'] })
    expect(projectDrop(state(), 'a', { groupId: null, beforeId: 'c' })).toEqual({ groupId: null, ids: ['b', 'a', 'c', 'd'] })
    expect(projectDrop(state(), 'a', { groupId: 'g2', beforeId: null })).toEqual({ groupId: 'g2', ids: ['b', 'c', 'd', 'a'] })
  })
  it('no-ops: itself, Home, worktrees, an unknown group, its own place', () => {
    expect(projectDrop(state(), 'a', { groupId: 'g1', beforeId: 'a' })).toBeNull()
    expect(projectDrop(state(), 'home', { groupId: 'g1', beforeId: null })).toBeNull()
    expect(projectDrop(state(), 'a', { groupId: null, beforeId: 'home' })).toBeNull()
    expect(projectDrop(state(), 'w', { groupId: null, beforeId: null })).toBeNull()
    expect(projectDrop(state(), 'a', { groupId: 'gone', beforeId: null })).toBeNull()
    expect(projectDrop(state(), 'a', { groupId: 'g1', beforeId: 'b' })).toBeNull()
    expect(projectDrop(state(), 'a', { groupId: 'g1', beforeId: 'd' })).toBeNull()
  })
  it('groups and sessions', () => {
    expect(groupDrop(state(), 'g2', 'g1')).toEqual(['g2', 'g1'])
    expect(groupDrop(state(), 'g1', 'g2')).toBeNull()
    expect(sessionDrop(state(), 's3', 's1')).toEqual({ projectId: 'a', ids: ['s3', 's1', 's2'] })
    expect(sessionDrop(state(), 's1', 'x')).toBeNull()
    expect(sessionDrop(state(), 's1', 's2')).toBeNull()
  })
})
