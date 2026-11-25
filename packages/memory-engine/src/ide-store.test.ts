import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { migrate, openDb, type DB } from './db';
import { IdeStore } from './ide-store';

let dir: string;
let db: DB;
let store: IdeStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ide-store-'));
  db = openDb(join(dir, 'y.db'));
  store = new IdeStore(db);
});
afterEach(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

const project = (path: string, extra = {}) => store.addProject({
  name: path.split('/').pop()!, path, color: '#dd8a6a', groupId: null, badge: null, parentProjectId: null,
  worktreeBranch: null, packageManager: null, worktreeSetup: null, worktreeCleanup: null, ...extra,
});
const session = (projectId: string, name = 's') => store.addSession({ projectId, name, cwd: '/p', adapterId: 'claude', view: 'chat', resumeId: null, extraArgs: null });

describe('IdeStore', () => {
  it('addProject then state() lists it with order 0 and createdAt set', () => {
    const p = project('/code/yuri');
    const s = store.state();
    expect(s.projects).toEqual([p]);
    expect(p.order).toBe(0);
    expect(p.createdAt).toBeGreaterThan(0);
    expect(project('/code/api').order).toBe(1);
  });

  it('ensureHomeProject adds Home first, once, and follows the home folder', () => {
    const p = project('/code/yuri');
    store.ensureHomeProject('/Users/me');
    store.ensureHomeProject('/Users/me');
    const s = store.state();
    expect(s.projects.map((x) => x.id)).toEqual(['home', p.id]);
    expect(s.projects[0]).toMatchObject({ id: 'home', name: 'Home', path: '/Users/me', color: '#94a3b8', groupId: null, parentProjectId: null });
    store.updateProject('home', { color: '#123456', badge: 'HM' });
    store.ensureHomeProject('/Users/other');
    expect(store.state().projects[0]).toMatchObject({ path: '/Users/other', color: '#123456', badge: 'HM', name: 'Home' });
  });

  it('removeProject removes its sessions', () => {
    const p = project('/code/yuri');
    const q = project('/code/api');
    session(p.id); session(q.id);
    store.removeProject(p.id);
    expect(store.state().sessions.map((x) => x.projectId)).toEqual([q.id]);
  });

  it('removeGroup keeps its projects with groupId null', () => {
    const g = store.addGroup({ name: 'Work', gradient: 'sunset' });
    const p = project('/code/yuri', { groupId: g.id });
    store.removeGroup(g.id);
    expect(store.state().groups).toEqual([]);
    expect(store.state().projects.find((x) => x.id === p.id)?.groupId).toBeNull();
  });

  it('reorderSessions persists the given order within a project', () => {
    const p = project('/code/yuri');
    const a = session(p.id, 'a'); const b = session(p.id, 'b'); const c = session(p.id, 'c');
    store.reorderSessions(p.id, [c.id, a.id, b.id]);
    expect(store.state().sessions.map((s) => s.name)).toEqual(['c', 'a', 'b']);
  });

  it('archiveSession sets archivedAt; unarchiveSession clears it', () => {
    const s = session(project('/code/yuri').id);
    store.archiveSession(s.id, 1234);
    expect(store.state().sessions[0]!.archivedAt).toBe(1234);
    store.unarchiveSession(s.id);
    expect(store.state().sessions[0]!.archivedAt).toBeNull();
  });

  it('updateSession and setResumeId round-trip booleans and ids', () => {
    const s = session(project('/code/yuri').id);
    store.updateSession(s.id, { pinned: true, name: 'fix auth', nameSetByUser: true, view: 'terminal' });
    store.setResumeId(s.id, 'r1');
    expect(store.state().sessions[0]).toMatchObject({ pinned: true, name: 'fix auth', nameSetByUser: true, view: 'terminal', resumeId: 'r1' });
  });

  it('migrate twice is idempotent', () => {
    expect(() => migrate(db)).not.toThrow();
  });

  it('settings() defaults to {defaultView:"chat", chatDefaults:{}} with null active ids', () => {
    expect(store.settings()).toEqual({ activeProjectId: null, activeSessionId: null, activeGroupId: null, defaultView: 'chat', chatDefaults: {}, taskRoles: [], taskRolesDisabledByProject: {},
      autoArchive: true, keepAwake: true, notifyDone: true, notifyNeedsYou: true, zoom: 1, hotkeys: {} });
    store.updateSettings({ activeProjectId: 'p1', chatDefaults: { claude: { permissionMode: 'plan' } } });
    expect(store.settings()).toMatchObject({ activeProjectId: 'p1', chatDefaults: { claude: { permissionMode: 'plan' } } });
  });
  it('syncWorktreeProjects adds and removes children', () => {
    const parent = project('/r', { color: '#7aa6d6', packageManager: 'pnpm' });
    const kept = project('/r/.worktree/a', { parentProjectId: parent.id, worktreeBranch: 'a' });
    const gone = project('/r/.worktree/b', { parentProjectId: parent.id, worktreeBranch: 'b' });
    session(gone.id);
    const r = store.syncWorktreeProjects(parent.id, [{ path: '/r/.worktree/a', branch: 'a' }, { path: '/elsewhere/c', branch: 'c' }, { path: '/elsewhere/d', branch: null }]);
    expect(r.removed).toEqual([gone.id]);
    expect(r.added.map((p) => [p.name, p.path, p.worktreeBranch, p.color, p.packageManager, p.parentProjectId])).toEqual([
      ['c', '/elsewhere/c', 'c', '#7aa6d6', 'pnpm', parent.id], ['d', '/elsewhere/d', null, '#7aa6d6', 'pnpm', parent.id],
    ]);
    const st = store.state();
    expect(st.projects.map((p) => p.id)).toContain(kept.id);
    expect(st.projects.map((p) => p.id)).not.toContain(gone.id);
    expect(st.sessions).toHaveLength(0);
    expect(store.syncWorktreeProjects(parent.id, [{ path: '/r/.worktree/a', branch: 'a' }, { path: '/elsewhere/c', branch: 'c' }, { path: '/elsewhere/d', branch: null }])).toEqual({ added: [], removed: [] });
  });
  it('terminals round-trip and go with their project', () => {
    const p = project('/t');
    const t = store.addTerminal({ projectId: p.id, name: 'terminal 1', cwd: '/t', command: null, scriptName: null });
    const s = store.addTerminal({ projectId: p.id, name: 'dev', cwd: '/t/app', command: 'pnpm run dev', scriptName: 'dev' });
    expect(t.id).toMatch(/^t_[0-9a-f]{8}$/);
    store.renameTerminal(t.id, 'shell');
    expect(store.state().terminals).toEqual([{ ...t, name: 'shell' }, s]);
    store.removeTerminal(s.id);
    expect(store.state().terminals.map((x) => x.id)).toEqual([t.id]);
    store.removeProject(p.id);
    expect(store.state().terminals).toEqual([]);
  });

  it('stores a task with members and gates', () => {
    const p = project('/p');
    const lead = store.addSession({ projectId: p.id, name: 'Lead', cwd: '/p', adapterId: 'claude', view: 'terminal', resumeId: null, extraArgs: null, createdBy: 'agent' });
    const t = store.addTask({ projectId: p.id, title: 'T', brief: 'do it', status: 'composing', approvalMode: 'gated', roleIds: ['builtin-orchestrator', 'builtin-builder'] });
    expect(t.id).toMatch(/^k_/);
    store.updateTask(t.id, { status: 'running', leadSessionId: lead.id });
    const m = store.addTaskMember({ taskId: t.id, sessionId: lead.id, projectId: p.id, roleId: 'builtin-orchestrator', role: 'orchestrator', title: 'Lead',
      charter: 'do it', reportsTo: null, writes: false, skillsRequired: ['tdd'], launch: { systemPrompt: 'x', permissionMode: 'auto', disallowedTools: ['Edit'] }, state: 'starting' });
    const g = store.addTaskGate({ taskId: t.id, memberId: m.id, checkpoint: 'pre-commit', summary: 'ok?' });
    const st = store.state();
    expect(st.tasks[0]).toMatchObject({ id: t.id, status: 'running', leadSessionId: lead.id, roleIds: ['builtin-orchestrator', 'builtin-builder'], approvalMode: 'gated', summary: null, endedAt: null });
    expect(st.taskMembers[0]).toMatchObject({ id: m.id, skillsRequired: ['tdd'], skillsSeen: [], launch: { systemPrompt: 'x', permissionMode: 'auto', disallowedTools: ['Edit'] }, reportsTo: null, writes: false, dismissedAt: null });
    expect(st.taskGates[0]).toMatchObject({ id: g.id, decision: null, note: null, checkpoint: 'pre-commit' });
    expect(store.memberForSession(lead.id)?.id).toBe(m.id);
    expect(store.memberForSession('nope')).toBeNull();
    store.updateTaskMember(m.id, { state: 'working' });
    expect(store.state().taskMembers[0]!.state).toBe('working');
  });

  it('resolveTaskGate answers once', () => {
    const p = project('/p');
    const t = store.addTask({ projectId: p.id, title: 'T', brief: 'b', status: 'running', approvalMode: 'gated', roleIds: [] });
    const g = store.addTaskGate({ taskId: t.id, memberId: 'm_x', checkpoint: 'c', summary: 's' });
    expect(store.resolveTaskGate(g.id, 'approved', '  go  ')).toMatchObject({ decision: 'approved', note: 'go' });
    expect(store.resolveTaskGate(g.id, 'rejected')).toBeNull();
    expect(store.state().taskGates[0]!.decision).toBe('approved');
  });

  it('removeTask removes members and gates', () => {
    const p = project('/p');
    const t = store.addTask({ projectId: p.id, title: 'T', brief: 'b', status: 'running', approvalMode: 'autonomous', roleIds: [] });
    const m = store.addTaskMember({ taskId: t.id, sessionId: 's', projectId: p.id, roleId: 'r', role: 'builder', title: 'b', charter: 'c',
      reportsTo: null, writes: true, skillsRequired: [], launch: { systemPrompt: '', permissionMode: 'auto' }, state: 'idle' });
    store.addTaskGate({ taskId: t.id, memberId: m.id, checkpoint: 'c', summary: 's' });
    store.removeTask(t.id);
    const st = store.state();
    expect([st.tasks.length, st.taskMembers.length, st.taskGates.length]).toEqual([0, 0, 0]);
  });

  it('markMemberSkillSeen only for required skills, once', () => {
    const p = project('/p');
    const t = store.addTask({ projectId: p.id, title: 'T', brief: 'b', status: 'running', approvalMode: 'autonomous', roleIds: [] });
    const m = store.addTaskMember({ taskId: t.id, sessionId: 's', projectId: p.id, roleId: 'r', role: 'builder', title: 'b', charter: 'c',
      reportsTo: null, writes: true, skillsRequired: ['tdd'], launch: { systemPrompt: '', permissionMode: 'auto' }, state: 'idle' });
    expect(store.markMemberSkillSeen(m.id, 'other')).toBe(false);
    expect(store.markMemberSkillSeen(m.id, 'tdd')).toBe(true);
    expect(store.markMemberSkillSeen(m.id, 'tdd')).toBe(false);
    expect(store.state().taskMembers[0]!.skillsSeen).toEqual(['tdd']);
  });

  it('sessions keep parent and createdBy, and can move', () => {
    const p = project('/p');
    const q = project('/q');
    const a = session(p.id);
    expect(a).toMatchObject({ parentSessionId: null, createdBy: 'user' });
    const b = store.addSession({ projectId: p.id, name: 'kid', cwd: '/p', adapterId: 'claude', view: 'terminal', resumeId: null, extraArgs: null, parentSessionId: a.id, createdBy: 'agent' });
    store.moveSession(b.id, q.id, '/q');
    expect(store.state().sessions.find((s) => s.id === b.id)).toMatchObject({ parentSessionId: a.id, createdBy: 'agent', projectId: q.id, cwd: '/q' });
  });

  it('settings round-trip taskRoles and taskRolesDisabledByProject', () => {
    expect(store.settings()).toMatchObject({ taskRoles: [], taskRolesDisabledByProject: {} });
    const role = { id: 'r1', name: 'x', label: 'X', description: '', systemPrompt: '', writes: false, requiredSkills: [], resources: [], enabled: true };
    store.updateSettings({ taskRoles: [role], taskRolesDisabledByProject: { p1: ['r1'] } });
    expect(store.settings()).toMatchObject({ taskRoles: [role], taskRolesDisabledByProject: { p1: ['r1'] } });
  });
});
