// Yuri IDE store: the user's projects, groups, agent sessions, plain terminals and IDE settings (tables in db.ts
// migrate()). Synchronous like every store here; ids are short random strings.

import { randomUUID } from 'node:crypto';
import type { IdeGroup, IdeProject, IdeSession, IdeSettings, IdeState, IdeTerminal } from '@yuri/shared-types';
import type { DB } from './db';

const newId = (): string => randomUUID().replace(/-/g, '').slice(0, 8);

const DEFAULT_SETTINGS: IdeSettings = { activeProjectId: null, activeSessionId: null, activeGroupId: null, defaultView: 'chat', chatDefaults: {} };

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
  addSession(s: Omit<IdeSession, 'id' | 'order' | 'createdAt' | 'pinned' | 'nameSetByUser' | 'lastActiveAt' | 'archivedAt'>): IdeSession {
    const ord = (this.db.prepare('SELECT COALESCE(MAX(ord) + 1, 0) AS n FROM ide_sessions WHERE project_id = ?').get(s.projectId) as Row).n as number;
    const session: IdeSession = { ...s, id: newId(), order: ord, createdAt: Date.now(), pinned: false, nameSetByUser: false, lastActiveAt: null, archivedAt: null };
    this.db.prepare(`INSERT INTO ide_sessions (id, project_id, name, cwd, adapter_id, view, resume_id, extra_args, pinned,
      name_set_by_user, ord, created_at) VALUES (?,?,?,?,?,?,?,?,0,0,?,?)`).run(
      session.id, session.projectId, session.name, session.cwd, session.adapterId, session.view, session.resumeId, session.extraArgs, ord, session.createdAt);
    return session;
  }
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

  // ── settings ──
  settings(): IdeSettings {
    const row = this.db.prepare("SELECT value FROM ide_settings WHERE key = 'settings'").get() as Row | undefined;
    if (!row) return { ...DEFAULT_SETTINGS, chatDefaults: {} };
    try { return { ...DEFAULT_SETTINGS, ...JSON.parse(row.value) }; } catch { return { ...DEFAULT_SETTINGS, chatDefaults: {} }; }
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
