import type { IdeSession, IdeState } from '@yuri/shared-types';
import { describe, expect, it } from 'vitest';
import { ideRows } from './rows';

const session = (id: string, extra: Partial<IdeSession> = {}): IdeSession => ({
  id, projectId: 'p', name: id, cwd: '/code/yuri', adapterId: 'claude', view: 'chat', resumeId: null, extraArgs: null,
  pinned: false, nameSetByUser: false, order: 0, createdAt: 10, lastActiveAt: null, archivedAt: null, parentSessionId: null, createdBy: 'user', ...extra,
});
const state = (sessions: IdeSession[], extra: Partial<IdeState> = {}): IdeState => ({
  projects: [], groups: [], sessions, terminals: [], tasks: [], taskMembers: [], taskGates: [],
  settings: { activeProjectId: null, activeSessionId: null, activeGroupId: null, defaultView: 'chat', chatDefaults: {}, taskRoles: [], taskRolesDisabledByProject: {} }, ...extra,
});

describe('ideRows', () => {
  it('a working session maps to state working with the tool as activity', () => {
    const [r] = ideRows(state([session('a')]), { a: { working: true, awaitingInput: false, tool: 'Bash', lastEventAt: 20 } }, []);
    expect(r).toMatchObject({ id: 'ide:a', source: 'ide', agent: 'claude', state: 'working', activity: 'Bash', where: 'Yuri IDE', updatedAt: 20 });
  });

  it('a session with a pending approval maps to asks with the request in pending', () => {
    const [r] = ideRows(state([session('a')]), {}, [{ id: 'ide-1', sessionId: 'a', kind: 'tool', title: 'Bash: ls', detail: 'ls', canAlways: true, createdAt: 5 }]);
    expect(r!.state).toBe('asks');
    expect(r!.pending).toEqual([{ id: 'ide-1', kind: 'approval', title: 'Bash: ls', detail: 'ls', choices: [], askedAt: 5 }]);
  });

  it('archived sessions and plain terminals are not listed', () => {
    const rows = ideRows(state([session('a', { archivedAt: 1 }), session('b', { adapterId: 'plain' }), session('c', { adapterId: 'opencode', resumeId: 'ses_1' })]), {}, []);
    expect(rows.map((r) => [r.id, r.sessionId])).toEqual([['ide:c', 'ses_1']]);
  });

  it("an open gate makes the lead's row ask", () => {
    const task = { id: 'k_1', projectId: 'p', title: 'T', brief: 'b', status: 'awaiting-approval' as const, approvalMode: 'gated' as const, roleIds: [], leadSessionId: 'lead', summary: null, createdAt: 0, endedAt: null, endedReason: null };
    const gate = { id: 'g_1', taskId: 'k_1', memberId: 'm_x', checkpoint: 'c', summary: 's', at: 0, decision: null, note: null, decidedAt: null };
    const rows = ideRows(state([session('lead'), session('other')], { tasks: [task], taskGates: [gate] }), {}, []);
    expect(rows.map((r) => [r.id, r.state])).toEqual([['ide:lead', 'asks'], ['ide:other', 'idle']]);
    const answered = ideRows(state([session('lead')], { tasks: [task], taskGates: [{ ...gate, decision: 'approved' }] }), {}, []);
    expect(answered[0]!.state).toBe('idle');
  });
});
