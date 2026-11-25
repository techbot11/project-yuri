// Yuri IDE store: the user's projects, groups, agent sessions, plain terminals and IDE settings (tables in db.ts
// migrate()). Synchronous like every store here; ids are short random strings.

import { randomUUID } from 'node:crypto';
import type { IdeGroup, IdeProject, IdeSession, IdeSettings, IdeState, IdeTask, IdeTaskGate, IdeTaskMember, IdeTerminal } from '@yuri/shared-types';
import type { DB } from './db';

const newId = (): string => randomUUID().replace(/-/g, '').slice(0, 8);

const DEFAULT_SETTINGS: IdeSettings = {
  activeProjectId: null, activeSessionId: null, activeGroupId: null, defaultView: 'chat', chatDefaults: {}, taskRoles: [], taskRolesDisabledByProject: {},
  autoArchive: true, keepAwake: true, notifyDone: true, notifyNeedsYou: true, zoom: 1, hotkeys: {},
};
const freshDefaults = (): IdeSettings => ({ ...DEFAULT_SETTINGS, chatDefaults: {}, taskRoles: [], taskRolesDisabledByProject: {}, hotkeys: {} });
const json = <T>(v: unknown, fallback: T): T => { try { return typeof v === 'string' ? (JSON.parse(v) as T) : fallback; } catch { return fallback; } };

type Row = Record<string, any>;

const toGroup = (r: Row): IdeGroup => ({ id: r.id, name: r.name, gradient: r.gradient, order: r.ord });
const toProject = (r: Row): IdeProject => ({
  id: r.id, name: r.name, path: r.path, color: r.color, groupId: r.group_id ?? null, badge: r.badge ?? null,
  parentProjectId: r.parent_project_id ?? null, worktreeBranch: r.worktree_branch ?? null,
  packageManager: r.package_manager ?? null, worktreeSetup: r.worktree_setup ?? null,
  worktreeCleanup: r.worktree_cleanup ?? null, order: r.ord, createdAt: r.created_at,
});
const toSession = (r: Row): IdeSession => ({
  id: r.id, projectId: r.project_id, name: r.name, cwd: r.cwd, adapterId: r.adapter_id, view: r.view,
  resumeId: r.resume_id ?? null, extraArgs: r.extra_args ?? null, pinned: !!r.pinned, nameSetByUser: !!r.name_set_by_user,
  order: r.ord, createdAt: r.created_at, lastActiveAt: r.last_active_at ?? null, archivedAt: r.archived_at ?? null,
  parentSessionId: r.parent_session_id ?? null, createdBy: r.created_by === 'agent' ? 'agent' : 'user',
});
const toTask = (r: Row): IdeTask => ({
  id: r.id, projectId: r.project_id, title: r.title, brief: r.brief, status: r.status, approvalMode: r.approval_mode,
  roleIds: json<string[]>(r.role_ids, []), leadSessionId: r.lead_session_id ?? null, summary: r.summary ?? null,
  createdAt: r.created_at, endedAt: r.ended_at ?? null, endedReason: r.ended_reason ?? null,
});
const toMember = (r: Row): IdeTaskMember => ({
  id: r.id, taskId: r.task_id, sessionId: r.session_id, projectId: r.project_id, roleId: r.role_id, role: r.role, title: r.title,
  charter: r.charter, reportsTo: r.reports_to ?? null, writes: !!r.writes, skillsRequired: json<string[]>(r.skills_required, []),
  skillsSeen: json<string[]>(r.skills_seen, []), launch: json(r.launch, { systemPrompt: '', permissionMode: 'auto' as const }),
  hiredAt: r.hired_at, dismissedAt: r.dismissed_at ?? null, state: r.state,
});
const toGate = (r: Row): IdeTaskGate => ({
  id: r.id, taskId: r.task_id, memberId: r.member_id, checkpoint: r.checkpoint, summary: r.summary, at: r.at,
  decision: r.decision ?? null, decidedAt: r.decided_at ?? null, note: r.note ?? null,
});

const toTerminal = (r: Row): IdeTerminal => ({
  id: r.id, projectId: r.project_id, name: r.name, cwd: r.cwd, command: r.command ?? null, scriptName: r.script_name ?? null, createdAt: r.created_at,
});

const PROJECT_COLS: Record<string, string> = {
  name: 'name', path: 'path', color: 'color', groupId: 'group_id', badge: 'badge', parentProjectId: 'parent_project_id',
  worktreeBranch: 'worktree_branch', packageManager: 'package_manager', worktreeSetup: 'worktree_setup', worktreeCleanup: 'worktree_cleanup',
};
const SESSION_COLS: Record<string, string> = {
  name: 'name', cwd: 'cwd', adapterId: 'adapter_id', view: 'view', resumeId: 'resume_id', extraArgs: 'extra_args',
  pinned: 'pinned', nameSetByUser: 'name_set_by_user', lastActiveAt: 'last_active_at', archivedAt: 'archived_at', projectId: 'project_id',
  parentSessionId: 'parent_session_id',
};
const TASK_COLS: Record<string, string> = {
  title: 'title', brief: 'brief', status: 'status', approvalMode: 'approval_mode', roleIds: 'role_ids', leadSessionId: 'lead_session_id',
  summary: 'summary', endedAt: 'ended_at', endedReason: 'ended_reason', projectId: 'project_id',
};
const MEMBER_COLS: Record<string, string> = {
  title: 'title', charter: 'charter', reportsTo: 'reports_to', state: 'state', dismissedAt: 'dismissed_at', skillsSeen: 'skills_seen',
  launch: 'launch', sessionId: 'session_id', projectId: 'project_id',
};

export class IdeStore {
  constructor(private readonly db: DB) {}

  state(): IdeState {
    return {
      groups: (this.db.prepare('SELECT * FROM ide_groups ORDER BY ord, rowid').all() as Row[]).map(toGroup),
      projects: (this.db.prepare('SELECT * FROM ide_projects ORDER BY ord, rowid').all() as Row[]).map(toProject),
      sessions: (this.db.prepare('SELECT * FROM ide_sessions ORDER BY project_id, ord, rowid').all() as Row[]).map(toSession),
      terminals: (this.db.prepare('SELECT * FROM ide_terminals ORDER BY created_at, rowid').all() as Row[]).map(toTerminal),
      settings: this.settings(),
      tasks: (this.db.prepare('SELECT * FROM ide_tasks ORDER BY created_at, rowid').all() as Row[]).map(toTask),
      taskMembers: (this.db.prepare('SELECT * FROM ide_task_members ORDER BY hired_at, rowid').all() as Row[]).map(toMember),
      taskGates: (this.db.prepare('SELECT * FROM ide_task_gates ORDER BY at, rowid').all() as Row[]).map(toGate),
    };
  }

  // ── projects ──
  addProject(p: Omit<IdeProject, 'id' | 'order' | 'createdAt'>): IdeProject {
    const project: IdeProject = { ...p, id: newId(), order: this.nextOrd('ide_projects'), createdAt: Date.now() };
    this.db.prepare(`INSERT INTO ide_projects (id, name, path, color, group_id, badge, parent_project_id, worktree_branch,
      package_manager, worktree_setup, worktree_cleanup, ord, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      project.id, project.name, project.path, project.color, project.groupId, project.badge, project.parentProjectId,
      project.worktreeBranch, project.packageManager, project.worktreeSetup, project.worktreeCleanup, project.order, project.createdAt);
    return project;
  }
  /**
   * The Home project (fixed id `home`): the user's home folder, listed first, never removed. Kept in step with
   * the home folder; the user's colour and badge survive.
   */
  ensureHomeProject(home: string): void {
    const row = this.db.prepare("SELECT path, name FROM ide_projects WHERE id = 'home'").get() as Row | undefined;
    if (!row) {
      this.db.prepare(`INSERT INTO ide_projects (id, name, path, color, group_id, badge, parent_project_id, worktree_branch,
        package_manager, worktree_setup, worktree_cleanup, ord, created_at) VALUES ('home','Home',?,'#94a3b8',NULL,NULL,NULL,NULL,NULL,NULL,NULL,
        (SELECT COALESCE(MIN(ord) - 1, -1) FROM ide_projects), ?)`).run(home, Date.now());
    } else if (row.path !== home || row.name !== 'Home') {
      this.db.prepare("UPDATE ide_projects SET path = ?, name = 'Home', group_id = NULL, parent_project_id = NULL WHERE id = 'home'").run(home);
    }
  }
  updateProject(id: string, patch: Partial<Omit<IdeProject, 'id' | 'order' | 'createdAt'>>): void { this.update('ide_projects', id, patch, PROJECT_COLS); }
  removeProject(id: string): void {
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM ide_sessions WHERE project_id = ?').run(id);
      this.db.prepare('DELETE FROM ide_terminals WHERE project_id = ?').run(id);
      this.db.prepare('DELETE FROM ide_projects WHERE id = ?').run(id);
    })();
  }
  reorderProjects(ids: string[]): void { this.reorder('ide_projects', ids); }

  /**
   * Makes `parentId`'s worktree children match `git worktree list`: a linked worktree with no project gets
   * one (named by its branch, styled like the parent); a child whose worktree is gone is removed with its rows.
   */
  syncWorktreeProjects(parentId: string, linked: { path: string; branch: string | null }[]): { added: IdeProject[]; removed: string[] } {
    const parent = this.state().projects.find((p) => p.id === parentId);
    if (!parent) return { added: [], removed: [] };
    const children = this.state().projects.filter((p) => p.parentProjectId === parentId);
    const want = new Set(linked.map((l) => l.path));
    const removed = children.filter((c) => !want.has(c.path)).map((c) => c.id);
    for (const id of removed) this.removeProject(id);
    const have = new Set(children.map((c) => c.path));
    const added = linked.filter((l) => !have.has(l.path)).map((l) => this.addProject({
      name: l.branch ?? l.path.split('/').pop() ?? 'worktree', path: l.path, color: parent.color, groupId: parent.groupId, badge: null,
      parentProjectId: parent.id, worktreeBranch: l.branch, packageManager: parent.packageManager, worktreeSetup: null, worktreeCleanup: null,
    }));
    return { added, removed };
  }

  // ── groups ──
  addGroup(g: Omit<IdeGroup, 'id' | 'order'>): IdeGroup {
    const group: IdeGroup = { ...g, id: newId(), order: this.nextOrd('ide_groups') };
    this.db.prepare('INSERT INTO ide_groups (id, name, gradient, ord) VALUES (?,?,?,?)').run(group.id, group.name, group.gradient, group.order);
    return group;
  }
  updateGroup(id: string, patch: Partial<Pick<IdeGroup, 'name' | 'gradient'>>): void { this.update('ide_groups', id, patch, { name: 'name', gradient: 'gradient' }); }
  removeGroup(id: string): void {
    this.db.transaction(() => {
      this.db.prepare('UPDATE ide_projects SET group_id = NULL WHERE group_id = ?').run(id);
      this.db.prepare('DELETE FROM ide_groups WHERE id = ?').run(id);
    })();
  }
  reorderGroups(ids: string[]): void { this.reorder('ide_groups', ids); }

  // ── sessions ──
  addSession(s: Omit<IdeSession, 'id' | 'order' | 'createdAt' | 'pinned' | 'nameSetByUser' | 'lastActiveAt' | 'archivedAt' | 'parentSessionId' | 'createdBy'>
    & { parentSessionId?: string | null; createdBy?: 'user' | 'agent'; nameSetByUser?: boolean }): IdeSession {
    const ord = (this.db.prepare('SELECT COALESCE(MAX(ord) + 1, 0) AS n FROM ide_sessions WHERE project_id = ?').get(s.projectId) as Row).n as number;
    const session: IdeSession = {
      ...s, id: newId(), order: ord, createdAt: Date.now(), pinned: false, nameSetByUser: s.nameSetByUser ?? false, lastActiveAt: null, archivedAt: null,
      parentSessionId: s.parentSessionId ?? null, createdBy: s.createdBy ?? 'user',
    };
    this.db.prepare(`INSERT INTO ide_sessions (id, project_id, name, cwd, adapter_id, view, resume_id, extra_args, pinned,
      name_set_by_user, ord, created_at, parent_session_id, created_by) VALUES (?,?,?,?,?,?,?,?,0,?,?,?,?,?)`).run(
      session.id, session.projectId, session.name, session.cwd, session.adapterId, session.view, session.resumeId, session.extraArgs,
      session.nameSetByUser ? 1 : 0, ord, session.createdAt, session.parentSessionId, session.createdBy);
    return session;
  }
  /** Re-homes a session in another project of the same tree (agent control `move_session`). */
  moveSession(id: string, projectId: string, cwd: string): void { this.updateSession(id, { projectId, cwd }); }
  updateSession(id: string, patch: Partial<Omit<IdeSession, 'id' | 'order' | 'createdAt'>>): void { this.update('ide_sessions', id, patch, SESSION_COLS); }
  removeSession(id: string): void { this.db.prepare('DELETE FROM ide_sessions WHERE id = ?').run(id); }
  archiveSession(id: string, at: number): void { this.updateSession(id, { archivedAt: at }); }
  unarchiveSession(id: string): void { this.updateSession(id, { archivedAt: null }); }
  setResumeId(id: string, resumeId: string | null): void { this.updateSession(id, { resumeId }); }
  reorderSessions(projectId: string, ids: string[]): void {
    const stmt = this.db.prepare('UPDATE ide_sessions SET ord = ? WHERE id = ? AND project_id = ?');
    this.db.transaction(() => ids.forEach((id, i) => stmt.run(i, id, projectId)))();
  }

  // ── plain terminals (ids start `t_`, never colliding with session ids in the session host) ──
  addTerminal(t: Omit<IdeTerminal, 'id' | 'createdAt'>): IdeTerminal {
    const terminal: IdeTerminal = { ...t, id: `t_${newId()}`, createdAt: Date.now() };
    this.db.prepare('INSERT INTO ide_terminals (id, project_id, name, cwd, command, script_name, created_at) VALUES (?,?,?,?,?,?,?)').run(
      terminal.id, terminal.projectId, terminal.name, terminal.cwd, terminal.command, terminal.scriptName, terminal.createdAt);
    return terminal;
  }
  renameTerminal(id: string, name: string): void { this.db.prepare('UPDATE ide_terminals SET name = ? WHERE id = ?').run(name, id); }
  removeTerminal(id: string): void { this.db.prepare('DELETE FROM ide_terminals WHERE id = ?').run(id); }

  // ── team tasks (ids `k_` task, `m_` member, `g_` gate) ──
  addTask(t: Omit<IdeTask, 'id' | 'createdAt' | 'endedAt' | 'endedReason' | 'summary' | 'leadSessionId'>): IdeTask {
    const task: IdeTask = { ...t, id: `k_${newId()}${newId()}`, createdAt: Date.now(), endedAt: null, endedReason: null, summary: null, leadSessionId: null };
    this.db.prepare(`INSERT INTO ide_tasks (id, project_id, title, brief, status, approval_mode, role_ids, created_at)
      VALUES (?,?,?,?,?,?,?,?)`).run(task.id, task.projectId, task.title, task.brief, task.status, task.approvalMode, JSON.stringify(task.roleIds), task.createdAt);
    return task;
  }
  getTask(id: string): IdeTask | null {
    const r = this.db.prepare('SELECT * FROM ide_tasks WHERE id = ?').get(id) as Row | undefined;
    return r ? toTask(r) : null;
  }
  updateTask(id: string, patch: Partial<Omit<IdeTask, 'id'>>): IdeTask | null {
    const p: Record<string, unknown> = { ...patch };
    if (patch.roleIds) p.roleIds = JSON.stringify(patch.roleIds);
    this.update('ide_tasks', id, p, TASK_COLS);
    return this.getTask(id);
  }
  removeTask(id: string): void {
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM ide_task_gates WHERE task_id = ?').run(id);
      this.db.prepare('DELETE FROM ide_task_members WHERE task_id = ?').run(id);
      this.db.prepare('DELETE FROM ide_tasks WHERE id = ?').run(id);
    })();
  }
  addTaskMember(m: Omit<IdeTaskMember, 'id' | 'hiredAt' | 'dismissedAt' | 'skillsSeen'>): IdeTaskMember {
    const member: IdeTaskMember = { ...m, id: `m_${newId()}${newId()}`, hiredAt: Date.now(), dismissedAt: null, skillsSeen: [] };
    this.db.prepare(`INSERT INTO ide_task_members (id, task_id, session_id, project_id, role_id, role, title, charter, reports_to, writes,
      skills_required, skills_seen, launch, hired_at, state) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      member.id, member.taskId, member.sessionId, member.projectId, member.roleId, member.role, member.title, member.charter, member.reportsTo,
      member.writes ? 1 : 0, JSON.stringify(member.skillsRequired), '[]', JSON.stringify(member.launch), member.hiredAt, member.state);
    return member;
  }
  getTaskMember(id: string): IdeTaskMember | null {
    const r = this.db.prepare('SELECT * FROM ide_task_members WHERE id = ?').get(id) as Row | undefined;
    return r ? toMember(r) : null;
  }
  membersOfTask(taskId: string): IdeTaskMember[] {
    return (this.db.prepare('SELECT * FROM ide_task_members WHERE task_id = ? ORDER BY hired_at, rowid').all(taskId) as Row[]).map(toMember);
  }
  memberForSession(sessionId: string): IdeTaskMember | null {
    const r = this.db.prepare('SELECT * FROM ide_task_members WHERE session_id = ? ORDER BY hired_at DESC LIMIT 1').get(sessionId) as Row | undefined;
    return r ? toMember(r) : null;
  }
  updateTaskMember(id: string, patch: Partial<Omit<IdeTaskMember, 'id' | 'taskId'>>): IdeTaskMember | null {
    const p: Record<string, unknown> = { ...patch };
    if (patch.skillsSeen) p.skillsSeen = JSON.stringify(patch.skillsSeen);
    if (patch.launch) p.launch = JSON.stringify(patch.launch);
    this.update('ide_task_members', id, p, MEMBER_COLS);
    return this.getTaskMember(id);
  }
  /** Records that a member used a skill its role requires; false when it is not required or already seen. */
  markMemberSkillSeen(memberId: string, skill: string): boolean {
    const m = this.getTaskMember(memberId);
    if (!m || !m.skillsRequired.includes(skill) || m.skillsSeen.includes(skill)) return false;
    this.updateTaskMember(memberId, { skillsSeen: [...m.skillsSeen, skill] });
    return true;
  }
  addTaskGate(g: Omit<IdeTaskGate, 'id' | 'at' | 'decision' | 'decidedAt' | 'note'>): IdeTaskGate {
    const gate: IdeTaskGate = { ...g, id: `g_${newId()}${newId()}`, at: Date.now(), decision: null, decidedAt: null, note: null };
    this.db.prepare('INSERT INTO ide_task_gates (id, task_id, member_id, checkpoint, summary, at) VALUES (?,?,?,?,?,?)').run(
      gate.id, gate.taskId, gate.memberId, gate.checkpoint, gate.summary, gate.at);
    return gate;
  }
  gatesOfTask(taskId: string): IdeTaskGate[] {
    return (this.db.prepare('SELECT * FROM ide_task_gates WHERE task_id = ? ORDER BY at, rowid').all(taskId) as Row[]).map(toGate);
  }
  /** Decides a gate once: null when it does not exist or was already decided. */
  resolveTaskGate(id: string, decision: 'approved' | 'rejected', note?: string): IdeTaskGate | null {
    const res = this.db.prepare('UPDATE ide_task_gates SET decision = ?, decided_at = ?, note = ? WHERE id = ? AND decision IS NULL')
      .run(decision, Date.now(), note?.trim() || null, id);
    if (!res.changes) return null;
    return toGate(this.db.prepare('SELECT * FROM ide_task_gates WHERE id = ?').get(id) as Row);
  }

  // ── settings ──
  settings(): IdeSettings {
    const row = this.db.prepare("SELECT value FROM ide_settings WHERE key = 'settings'").get() as Row | undefined;
    if (!row) return freshDefaults();
    try { return { ...freshDefaults(), ...JSON.parse(row.value) }; } catch { return freshDefaults(); }
  }
  updateSettings(patch: Partial<IdeSettings>): IdeSettings {
    const next = { ...this.settings(), ...patch };
    this.db.prepare("INSERT INTO ide_settings (key, value) VALUES ('settings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(next));
    return next;
  }

  // ── helpers ──
  private nextOrd(table: 'ide_projects' | 'ide_groups'): number {
    return (this.db.prepare(`SELECT COALESCE(MAX(ord) + 1, 0) AS n FROM ${table}`).get() as Row).n as number;
  }
  private reorder(table: 'ide_projects' | 'ide_groups', ids: string[]): void {
    const stmt = this.db.prepare(`UPDATE ${table} SET ord = ? WHERE id = ?`);
    this.db.transaction(() => ids.forEach((id, i) => stmt.run(i, id)))();
  }
  private update(table: string, id: string, patch: Record<string, unknown>, cols: Record<string, string>): void {
    const sets: string[] = [];
    const vals: unknown[] = [];
    for (const [k, v] of Object.entries(patch)) {
      const col = cols[k];
      if (!col || v === undefined) continue;
      sets.push(`${col} = ?`);
      vals.push(typeof v === 'boolean' ? (v ? 1 : 0) : v);
    }
    if (!sets.length) return;
    this.db.prepare(`UPDATE ${table} SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
  }
}
