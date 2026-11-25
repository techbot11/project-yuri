import { describe, expect, it } from 'vitest'
import { rankCommands, rankProjects, rankSessions, subsequenceScore } from './ide-palette'
import type { IdeProject, IdeSession } from './ide-types'

const p = (id: string, name: string, path = `/code/${name}`): IdeProject => ({ id, name, path, color: '#fff', groupId: null, badge: null, parentProjectId: null, worktreeBranch: null, packageManager: null, worktreeSetup: null, worktreeCleanup: null, order: 0, createdAt: 1 })
const s = (id: string, name: string, projectId: string, createdAt: number): IdeSession => ({ id, projectId, name, cwd: '/', adapterId: 'claude', view: 'chat', resumeId: null, extraArgs: null, pinned: false, nameSetByUser: false, order: 0, createdAt, lastActiveAt: null, archivedAt: null, parentSessionId: null, createdBy: 'user' })

describe('palette ranking', () => {
  it('subsequence', () => {
    expect(subsequenceScore('settings', 'stg')).not.toBeNull()
    expect(subsequenceScore('settings', 'gts')).toBeNull()
    expect(subsequenceScore('abc', 'ab')! < subsequenceScore('axbc', 'ab')!).toBe(true)
  })
  it('commands: exact, prefix, substring, group, keyword, subsequence; no match dropped', () => {
    const c = (label: string, group = 'App', keywords?: string[]) => ({ label, group, ...(keywords ? { keywords } : {}) })
    const list = [c('Open settings'), c('Settings'), c('Zen mode', 'Layout', ['focus']), c('New session', 'Sessions'), c('History')]
    expect(rankCommands(list, 'settings').map((x) => x.label)).toEqual(['Settings', 'Open settings'])
    expect(rankCommands(list, 'layout').map((x) => x.label)).toEqual(['Zen mode'])
    expect(rankCommands(list, 'focus').map((x) => x.label)).toEqual(['Zen mode'])
    expect(rankCommands(list, 'nws').map((x) => x.label)).toEqual(['New session'])
    expect(rankCommands(list, 'qqq')).toEqual([])
    expect(rankCommands(list, ' ')).toBe(list)
  })
  it('projects: name prefix, then name, then path', () => {
    const list = [p('1', 'web-app'), p('2', 'app'), p('3', 'api', '/code/app-server/api'), p('4', 'other')]
    expect(rankProjects(list, 'app').map((x) => x.id)).toEqual(['2', '1', '3'])
    expect(rankProjects(list, '').map((x) => x.id)).toEqual(['1', '2', '3', '4'])
  })
  it('sessions: focused project first, newest first with no query', () => {
    const list = [s('a', 'fix login', 'p1', 1), s('b', 'login page', 'p2', 3), s('c', 'refactor', 'p1', 2)]
    expect(rankSessions(list, '', 'p1').map((x) => x.id)).toEqual(['c', 'a', 'b'])
    expect(rankSessions(list, 'login', 'p1').map((x) => x.id)).toEqual(['b', 'a'])
    expect(rankSessions(list, 'zzz', null)).toEqual([])
  })
})
