import { describe, expect, it } from 'vitest'
import { create } from 'zustand'
import { appendTaskMessages } from './ide-messages'
import { TASK_STATUS_COPY, layoutTeam, memberStatuses, missingSkillsOf, rolesForNewTask, timeOf } from './ide-team'
import type { IdeTaskMember, IdeTaskMessage, IdeTaskRole } from './ide-types'

const member = (id: string, extra: Partial<IdeTaskMember> = {}): IdeTaskMember => ({
  id, taskId: 'k_1', sessionId: `s_${id}`, projectId: 'p', roleId: 'r', role: 'builder', title: id, charter: 'c', reportsTo: null, writes: true,
  skillsRequired: [], skillsSeen: [], launch: { systemPrompt: '', permissionMode: 'auto' }, hiredAt: 0, dismissedAt: null, state: 'idle', ...extra,
})
const role = (id: string, name: string, enabled = true): IdeTaskRole => ({ id, name, label: name, description: '', systemPrompt: '', writes: false, requiredSkills: [], resources: [], enabled })

describe('ide-team', () => {
  it('layoutTeam puts the lead on top and reports under their manager', () => {
    const l = layoutTeam([member('lead'), member('a', { reportsTo: 'lead' }), member('b', { reportsTo: 'lead' }), member('c', { reportsTo: 'a' })])
    const at = Object.fromEntries(l.nodes.map((n) => [n.member.id, n]))
    expect(at.lead!.depth).toBe(0)
    expect(at.a!.y).toBeGreaterThan(at.lead!.y)
    expect(at.a!.y).toBe(at.b!.y)
    expect(at.c!.y).toBeGreaterThan(at.a!.y)
    expect(l.edges.map((e) => e.id).sort()).toEqual(['a:c', 'lead:a', 'lead:b', 'task:lead'].sort())
    expect(l.root).toEqual({ x: at.lead!.x, y: 0 })
    expect(layoutTeam([]).nodes).toEqual([])
  })

  it('layoutTeam wraps wide rows', () => {
    const kids = Array.from({ length: 5 }, (_, i) => member(`k${i}`, { reportsTo: 'lead' }))
    const narrow = layoutTeam([member('lead'), ...kids], 400)
    const ys = new Set(narrow.nodes.filter((n) => n.member.id !== 'lead').map((n) => n.y))
    expect(ys.size).toBe(3)   // 2 per row at 400px
    expect(narrow.width).toBeLessThanOrEqual(400)
  })

  it('status copy covers every status', () => {
    expect(Object.keys(TASK_STATUS_COPY).sort()).toEqual(['awaiting-approval', 'cancelled', 'composing', 'done', 'failed', 'paused', 'running'])
  })

  it('member statuses follow the session, the gate and busy reports', () => {
    const lead = member('lead', { state: 'idle' })
    const a = member('a', { reportsTo: 'lead', state: 'working' })
    const b = member('b', { reportsTo: 'lead', state: 'dismissed' })
    const st = memberStatuses([lead, a, b], { s_a: { working: true, awaitingInput: false, tool: 'Bash', lastEventAt: 1 } }, new Set(['s_lead', 's_a']), [])
    expect(st.a).toEqual({ status: 'running', detail: 'Running Bash' })
    expect(st.b).toEqual({ status: 'idle', detail: 'Closed' })
    expect(st.lead).toEqual({ status: 'running', detail: 'Waiting on 1 teammate' })
    const gated = memberStatuses([a], {}, new Set(), [{ id: 'g', taskId: 'k_1', memberId: 'a', checkpoint: 'c', summary: 's', at: 0, decision: null, decidedAt: null, note: null }])
    expect(gated.a!.status).toBe('waiting')
  })

  it('rolesForNewTask honours per-repo disables', () => {
    const roles = [role('builtin-orchestrator', 'orchestrator', false), role('b', 'builder'), role('t', 'tester'), role('x', 'off', false)]
    const rows = rolesForNewTask({ taskRoles: roles, taskRolesDisabledByProject: { root: ['t', 'builtin-orchestrator'] } }, 'root')
    expect(rows.map((r) => [r.role.name, r.checked, r.offForRepo])).toEqual([['orchestrator', true, false], ['builder', true, false], ['tester', false, true]])
  })

  it('skills and times', () => {
    expect(missingSkillsOf({ skillsRequired: ['p:tdd', 'lint'], skillsSeen: ['TDD'] })).toEqual(['lint'])
    expect(timeOf(65_000, 0)).toBe('1:05')
  })

  it('messages de-dupe by id and stay in time order', () => {
    const store = create(() => ({ taskMessages: {} as Record<string, IdeTaskMessage[]> })) as any
    const m = (id: string, at: number): IdeTaskMessage => ({ id, taskId: 'k_1', kind: 'note', body: id, at })
    appendTaskMessages(store, 'k_1', [m('b', 2)])
    appendTaskMessages(store, 'k_1', [m('a', 1), m('b', 2), m('a', 1)])
    expect(store.getState().taskMessages.k_1.map((x: IdeTaskMessage) => x.id)).toEqual(['a', 'b'])
  })
})
