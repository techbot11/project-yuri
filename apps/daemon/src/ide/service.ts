// apps/daemon/src/ide/service.ts
//
// Yuri IDE in the daemon: the store, the session host (PTYs + Claude chats), the user's opencode
// service, and the approvals broker, behind one object the WebSocket contract calls. State changes are
// broadcast as `ide_state` (debounced); live output goes through IdeStreams to subscribed windows only.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChatItem, IdeAdapterId, IdeHistoryEntry, IdePermissionMode, IdeProject, IdeSession, IdeSessionStatus, IdeState, IdeTerminal, IdeView } from '@yuri/shared-types';
import { cleanProjectPatch } from './project-patch';
import { appendClaudeTitle, claudeTranscriptPath, listClaudeHistory, readClaudeTitle } from './history';
import { idleSessionsToArchive } from './archive';
import { claudeUsage, limitsFromSdk, opencodeMessagesUsage, type ClaudeUsage, type UsageLimits, opencodeLimitsFrom } from './usage';
import type { IdeStore } from '@yuri/memory-engine';
import type { ApprovalAnswer } from './agents/claude-chat';
import { resolveUnixShell, type IdeAdapterRegistry, type RoleArgs } from './agents/core';
import { AUTO_ALLOWED_CONTROL_TOOLS, controlEnv, controlMcpServerForSdk, mintControlToken, writeRolePrompt, type ControlProxy } from './control/inject';
import type { IdeDaemonEvent, OpencodeIdeAdapter } from './agents/opencode';
import { IdeApprovals, type IdeReply } from './approvals';
import { ideChildEnv } from './env';
import { clampToRoot } from './paths';
import type { HostClient } from './host-client';
import type { HostEvent } from './host/protocol';
import { newApprovalId } from './host/chat-manager';
import type { IdeEditor } from './editor';
import type { ControlDispatcher } from './control/dispatch';
import type { TeamOrchestrator } from './team/orchestrator';
import { seedTaskRoles } from './team/roles';
import { addWorktree, listWorktrees, pruneWorktrees, removeWorktree } from './git/worktree';
import { prepareSetupCommand, runCleanupScript } from './git/worktree-setup';

export class IdeError extends Error {
  constructor(readonly code: 'folder_missing' | 'adapter_unavailable' | 'not_found' | 'bad_request' | 'dirty', message: string) { super(message); this.name = 'IdeError'; }
}

export interface IdeStreamsLike { push(sessionId: string, kind: 'pty' | 'chat', data: unknown): void }

/** The Home project's fixed id (the home folder, listed first, never removed). */
export const HOME_PROJECT_ID = 'home';

const COLORS = ['#dd8a6a', '#8fb996', '#7aa6d6', '#c9a0dc', '#e0c36a', '#6ac2c2', '#d68a9e', '#a3a3a3'];

export class IdeService {
  readonly approvals: IdeApprovals;
  private readonly status_ = new Map<string, IdeSessionStatus>();
  private stateTimer: NodeJS.Timeout | null = null;
  streams: IdeStreamsLike = { push: () => {} };
  /** The editor backend (files, search, git, language servers); set by boot. */
  editor: IdeEditor | null = null;
  /** Runs the agent control tools for calls the host forwards; set by boot. */
  control: ControlDispatcher | null = null;
  /** Serves the control tools to the user's opencode service for IDE opencode sessions; set by boot. */
  opencodeBridge: { sync(dirs: Iterable<string>): Promise<void> } | null = null;
  /** Team mode (tasks, members, gates); set by boot. */
  team: TeamOrchestrator | null = null;
  private readonly exits = new Map<string, number | null>();
  private readonly titleSeen = new Map<string, number>();
  private readonly titleReadAt = new Map<string, number>();
  private usageCache: { at: number; value: Promise<Awaited<ReturnType<IdeService['usageNow']>>> } | null = null;
  private titleTimer: NodeJS.Timeout | null = null;
  private titleBusy = false;
  private archiveTimer: NodeJS.Timeout | null = null;

  constructor(private readonly d: {
    store: IdeStore;
    host: HostClient;
    opencode: OpencodeIdeAdapter;
    adapters: IdeAdapterRegistry;
    broadcast(m: object): void;
    exists(p: string): boolean;
    pluginDir: string;
    claudePath(): string;
    eventsPath: string;
    /** The opencode session ids the IDE owns, for the notch's watcher to skip. */
    onOpencodeOwned?(ids: ReadonlySet<string>): void;
    /** The agent control proxy for Claude sessions and where team members' role prompts are written. */
    control?: { proxy: ControlProxy; sock: string; promptsDir: string };
    /** A desktop notification through the primary window; false when no window could show it. */
    notify?(title: string, body: string): boolean;
    /** Every IDE state change, after the debounce (boot writes main's trash allow-list from it). */
    onState?(state: IdeState): void;
  }) {
    this.approvals = new IdeApprovals({
      broadcast: (m) => d.broadcast(m),
      answerHost: (id, a) => d.host.request<boolean>('chat.respond', { id, answer: a }).catch(() => false),
      answerOpencode: (nativeId, reply) => d.opencode.replyPermission(nativeId, reply),
      answerOpencodeForm: (nativeId, answer) => d.opencode.replyForm(nativeId, answer),
      sessionName: (id) => this.session(id)?.name ?? 'Yuri IDE',
      sessionDir: (id) => this.session(id)?.cwd ?? '',
    });
    this.syncOpencodeOwned();
  }

  /** The store's state, with the built-in team roles seeded into the role library. */
  state(): IdeState {
    const st = this.d.store.state();
    return { ...st, settings: { ...st.settings, taskRoles: seedTaskRoles(st.settings.taskRoles) } };
  }
  hasAdapter(id: IdeAdapterId): boolean { return !!this.d.adapters.get(id); }
  statuses(): Record<string, IdeSessionStatus> { return Object.fromEntries(this.status_); }

  // ── projects & groups ──
  addProject(p: string, name?: string): IdeProject {
    const abs = path.resolve(p);
    if (!this.d.exists(abs)) throw new IdeError('folder_missing', 'That folder no longer exists');
    const existing = this.state().projects.find((x) => x.path === abs);
    if (existing) return existing;
    const project = this.d.store.addProject({
      name: name?.trim() || path.basename(abs), path: abs, color: COLORS[this.state().projects.length % COLORS.length]!,
      groupId: null, badge: null, parentProjectId: null, worktreeBranch: null, packageManager: null, worktreeSetup: null, worktreeCleanup: null,
    });
    this.changed();
    return project;
  }
  /** A UI edit: only the fields `cleanProjectPatch` allows (never the path); a group must exist. */
  updateProject(id: string, patch: unknown): void {
    if (!this.state().projects.some((p) => p.id === id)) throw new IdeError('not_found', 'Project not found');
    const clean = cleanProjectPatch(patch, id === HOME_PROJECT_ID);
    if (clean.groupId && !this.state().groups.some((g) => g.id === clean.groupId)) throw new IdeError('not_found', 'Group not found');
    this.d.store.updateProject(id, clean);
    this.changed();
  }
  /** Unregisters a project; a worktree project also has its git worktree removed (cleanup script first). */
  async removeProject(id: string): Promise<void> {
    if (id === HOME_PROJECT_ID) throw new IdeError('bad_request', "Home can't be removed");
    const p = this.state().projects.find((x) => x.id === id);
    if (p?.parentProjectId) { await this.removeWorktreeProject(id, false); return; }
    await this.forgetProjectLive(id);
    this.d.store.removeProject(id);
    this.syncOpencodeOwned();
    this.changed();
  }
  store(): IdeStore { return this.d.store; }

  /** The root project a worktree belongs to (itself for a root). */
  private rootOf(projectId: string): IdeProject {
    const p = this.state().projects.find((x) => x.id === projectId);
    if (!p) throw new IdeError('not_found', 'Project not found');
    const root = p.parentProjectId ? this.state().projects.find((x) => x.id === p.parentProjectId) : p;
    if (!root) throw new IdeError('not_found', 'Parent project not found');
    return root;
  }

  /**
   * A linked worktree of the project (or of a worktree's parent), registered as a child project. Returns the
   * setup script's command for the UI to run in a terminal the user can watch, and what .worktreeinclude copied.
   */
  async createWorktree(projectId: string, o: { branch: string; newBranch: boolean; base?: string }): Promise<{ project: IdeProject; setupCommand: string | null; copied: string[] }> {
    const root = this.rootOf(projectId);
    const r = await addWorktree(root.path, o);
    if (!r.ok) throw new IdeError('bad_request', r.error);
    await this.syncWorktrees(root.id);
    // git reports real paths; a project registered through a symlink is matched by its real path too.
    const real = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
    const project = this.state().projects.find((x) => x.parentProjectId === root.id && real(x.path) === real(r.path));
    if (!project) throw new IdeError('not_found', 'The new worktree did not show up in git worktree list');
    return { project, setupCommand: await prepareSetupCommand(root, r.path, r.branch), copied: r.copied ?? [] };
  }

  /**
   * Removes a worktree project and its git worktree. The parent's cleanup script runs first; if it fails the
   * worktree is kept. A worktree with changes is refused (`dirty`) unless `force`.
   */
  async removeWorktreeProject(id: string, force: boolean): Promise<void> {
    const wt = this.state().projects.find((x) => x.id === id);
    if (!wt?.parentProjectId) throw new IdeError('bad_request', 'Not a worktree');
    const parent = this.state().projects.find((x) => x.id === wt.parentProjectId);
    if (!parent) throw new IdeError('not_found', 'Parent project not found');
    if (this.d.exists(wt.path)) {
      const cleanup = await runCleanupScript(parent, wt.path, wt.worktreeBranch ?? '');
      if (!cleanup.ok) throw new IdeError('bad_request', `The cleanup script failed, so the worktree was kept.\n${cleanup.output}`);
    }
    await this.forgetProjectLive(id);
    if (this.d.exists(wt.path)) {
      const r = await removeWorktree(parent.path, wt.path, force);
      if (!r.ok) {
        if (r.dirty) throw new IdeError('dirty', 'This worktree has changes that are not committed.');
        throw new IdeError('bad_request', r.error);
      }
    }
    await pruneWorktrees(parent.path);
    if (!(await this.syncWorktrees(parent.id)).includes(id)) this.d.store.removeProject(id);
    this.syncOpencodeOwned();
    this.changed();
  }

  /** Matches the worktree child projects of `projectId`'s root (or of every root) to `git worktree list`. */
  async syncWorktrees(projectId: string | null): Promise<string[]> {
    const roots = projectId ? [this.rootOf(projectId)] : this.state().projects.filter((p) => !p.parentProjectId);
    const removedAll: string[] = [];
    for (const root of roots) {
      if (!this.d.exists(root.path)) continue;
      const list = await listWorktrees(root.path);
      if (!list.length) continue;
      const rootPath = path.resolve(root.path);
      const linked = list.filter((w) => !w.isMain && !w.isPrunable && path.resolve(w.path) !== rootPath).map((w) => ({ path: w.path, branch: w.branch }));
      const want = new Set(linked.map((l) => l.path));
      for (const c of this.state().projects.filter((p) => p.parentProjectId === root.id && !want.has(p.path))) await this.forgetProjectLive(c.id);
      const { added, removed } = this.d.store.syncWorktreeProjects(root.id, linked);
      removedAll.push(...removed);
      if (added.length || removed.length) { this.syncOpencodeOwned(); this.changed(); }
    }
    return removedAll;
  }

  /** Stops everything live in a project (sessions, terminals) and drops its editor caches and language servers. */
  private async forgetProjectLive(id: string): Promise<void> {
    for (const s of this.state().sessions.filter((x) => x.projectId === id)) await this.stopSession(s.id).catch(() => {});
    for (const t of this.state().terminals.filter((x) => x.projectId === id)) await this.d.host.request('pty.stop', { sessionId: t.id }).catch(() => {});
    const p = this.state().projects.find((x) => x.id === id);
    if (p) this.editor?.forgetProject(id, p.path);
  }

  // ── sessions ──
  session(id: string): IdeSession | undefined { return this.state().sessions.find((s) => s.id === id); }

  async startSession(o: {
    projectId: string; adapterId: IdeAdapterId; view?: IdeView; name?: string;
    /** Set when an agent (control tools, a task lead) starts it; such sessions nest under their parent. */
    parentSessionId?: string | null; createdBy?: 'user' | 'agent'; extraArgs?: string | null;
    /** false: create the row only (a team member's role row is added before it opens). */
    open?: boolean;
  }): Promise<IdeSession> {
    const project = this.state().projects.find((p) => p.id === o.projectId);
    if (!project) throw new IdeError('not_found', 'No such project');
    if (!this.d.exists(project.path)) throw new IdeError('folder_missing', 'That folder no longer exists');
    const adapter = this.d.adapters.get(o.adapterId);
    if (!adapter) throw new IdeError('adapter_unavailable', `${o.adapterId} is not available yet`);
    const view: IdeView = adapter.features.chat ? (o.view ?? this.d.store.settings().defaultView) : 'terminal';
    const name = o.name?.trim() || `${adapter.displayName} ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
    let resumeId: string | null = null;
    if (o.adapterId === 'opencode') {
      if (!(await this.d.opencode.available())) throw new IdeError('adapter_unavailable', 'Start your opencode service (`opencode serve --service`) to use opencode here');
      resumeId = (await this.d.opencode.create({ directory: project.path, title: name })).resumeId;
    }
    const s = this.d.store.addSession({
      projectId: project.id, name, cwd: project.path, adapterId: o.adapterId, view, resumeId, extraArgs: o.extraArgs ?? null,
      parentSessionId: o.parentSessionId ?? null, createdBy: o.createdBy ?? 'user', nameSetByUser: !!o.name?.trim() && o.createdBy === 'agent',
    });
    this.syncOpencodeOwned();
    this.changed();
    if (o.open !== false) await this.open(s);
    return s;
  }

  /** Starts the session's live side for its current view (a PTY or a chat connection). */
  async open(s: IdeSession): Promise<void> {
    if (!this.d.exists(s.cwd)) throw new IdeError('folder_missing', 'That folder no longer exists');
    // Claude sessions get a fresh control bearer per start; only its hash goes to the host.
    const token = s.adapterId === 'claude' && this.d.control ? mintControlToken() : null;
    if (token) await this.d.host.request('control.grant', { sessionId: s.id, tokenHash: token.hash });
    if (s.view === 'terminal') {
      const adapter = this.d.adapters.get(s.adapterId);
      if (!adapter) throw new IdeError('adapter_unavailable', `${s.adapterId} is not available`);
      const role = s.adapterId === 'claude' ? this.roleArgs(s.id) : undefined;
      const spec = adapter.buildLaunchSpec({ sessionId: s.id, resumeId: s.resumeId, extraArgs: s.extraArgs, ...(role ? { role } : {}), ...(token ? { controlToken: token.token } : {}) });
      await this.d.host.request('pty.start', { sessionId: s.id, file: spec.file, args: spec.args, cwd: s.cwd, env: ideChildEnv(process.env, spec.env) });
    } else if (s.adapterId === 'claude') {
      const defaults = this.d.store.settings().chatDefaults.claude ?? {};
      await this.d.host.request('chat.open', {
        sessionId: s.id, cwd: s.cwd, resumeId: s.resumeId, permissionMode: defaults.permissionMode ?? 'ask',
        model: defaults.model ?? null, effort: defaults.effort ?? null, pluginDir: this.d.pluginDir, claudePath: this.d.claudePath(),
        ...(token && this.d.control ? { mcpServers: controlMcpServerForSdk(this.d.control.proxy), allowedTools: AUTO_ALLOWED_CONTROL_TOOLS } : {}),
        env: ideChildEnv(process.env, {
          YURI_IDE_SESSION_ID: s.id, YURI_IDE_EVENTS_PATH: this.d.eventsPath, YURI_IDE_NODE: process.execPath,
          ...(token && this.d.control ? controlEnv({ sock: this.d.control.sock, token: token.token }) : {}),
        }),
      });
    }
    // opencode chat lives on the user's service: nothing to start.
    this.d.store.updateSession(s.id, { lastActiveAt: Date.now() });
  }

  async setView(id: string, view: IdeView): Promise<void> {
    const s = this.session(id);
    if (!s || s.view === view) return;
    await this.stopLive(s);
    this.d.store.updateSession(id, { view });
    this.changed();
    await this.open({ ...s, view });
  }

  async stopSession(id: string): Promise<void> {
    const s = this.session(id);
    if (s) await this.stopLive(s);
  }

  async removeSession(id: string): Promise<void> {
    await this.stopSession(id).catch(() => {});
    this.d.store.removeSession(id);
    this.status_.delete(id);
    this.syncOpencodeOwned();
    this.changed();
  }

  /** Renames a session and pushes the name back to its agent (Claude's transcript / opencode's title), best effort. */
  renameSession(id: string, name: string, home?: string): void {
    const n = name.replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!n) throw new IdeError('bad_request', 'Give the session a name');
    this.d.store.updateSession(id, { name: n, nameSetByUser: true });
    this.changed();
    const s = this.session(id);
    if (!s?.resumeId) return;
    if (s.adapterId === 'claude') appendClaudeTitle(s.cwd, s.resumeId, n, home);
    else if (s.adapterId === 'opencode') void this.d.opencode.setTitle(s.resumeId, n).catch(() => {});
  }

  /** Ids with a live PTY or chat in the session host right now. */
  async liveIds(): Promise<Set<string>> {
    const snap = await this.d.host.request<{ sessions: { id: string }[] }>('snapshot');
    return new Set(snap.sessions.map((x) => x.id));
  }
  /** Whether a session is running: its host side is live, or it is an opencode chat (on the user's service). */
  isRunning(s: IdeSession, live: ReadonlySet<string>): boolean {
    return (s.adapterId === 'opencode' && s.view === 'chat') || live.has(s.id);
  }
  exitCode(id: string): number | null { return this.exits.get(id) ?? null; }
  status(id: string): IdeSessionStatus | null { return this.status_.get(id) ?? null; }
  /** Types a team/agent message into a terminal session when it is ready (`first`) or its turn has ended (`settled`). */
  deliver(sessionId: string, text: string, mode: 'first' | 'settled'): Promise<unknown> { return this.d.host.request('pty.deliver', { sessionId, text, mode }); }
  /** Raw keystrokes into a PTY (Escape, Ctrl-C, a line for a shell). */
  ptyWrite(sessionId: string, data: string): Promise<unknown> { return this.d.host.request('pty.input', { sessionId, data }); }
  /** A prompt typed into a terminal-view agent around the user's draft, then Enter. */
  ptySubmit(sessionId: string, text: string): Promise<unknown> { return this.d.host.request('pty.submit', { sessionId, text }); }
  /** Plain-text replay of a PTY (terminal view or plain terminal); null when it never ran. */
  async replay(id: string): Promise<string | null> {
    const snap = await this.d.host.request<{ sessions: { id: string; replay?: string }[] }>('snapshot');
    const hit = snap.sessions.find((x) => x.id === id);
    return hit ? hit.replay ?? '' : null;
  }
  /** A chat session's items (Claude from the host, opencode from the user's service). */
  async chatItems(s: IdeSession): Promise<ChatItem[]> {
    if (s.adapterId === 'opencode') return this.d.opencode.history(s.resumeId ?? '').catch(() => []);
    const r = await this.d.host.request<{ items: ChatItem[] }>('chat.items', { sessionId: s.id }).catch(() => ({ items: [] as ChatItem[] }));
    return r.items ?? [];
  }
  notify(title: string, body: string): boolean { return this.d.notify?.(title, body) ?? false; }
  /** Stops a session's live side so it can be re-homed (move_session). */
  stopForMove(s: IdeSession): Promise<void> { return this.stopLive(s); }

  // ── plain terminals (separate from agent sessions; their PTYs live in the session host) ──
  terminal(id: string): IdeTerminal | undefined { return this.state().terminals.find((t) => t.id === id); }

  /** A login shell, or a login shell running one command (a project script), in the project or a folder inside it. */
  async createTerminal(o: { projectId: string; name?: string; cwd?: string; command?: string; scriptName?: string }): Promise<IdeTerminal> {
    const project = this.state().projects.find((p) => p.id === o.projectId);
    if (!project) throw new IdeError('not_found', 'Project not found');
    if (!this.d.exists(project.path)) throw new IdeError('folder_missing', 'That folder no longer exists');
    const cwd = (o.cwd && clampToRoot(project.path, o.cwd)) || project.path;
    const command = o.command?.trim() || null;
    const n = this.state().terminals.filter((t) => t.projectId === project.id).length;
    const t = this.d.store.addTerminal({
      projectId: project.id, name: o.name?.trim() || o.scriptName?.trim() || `terminal ${n + 1}`, cwd, command, scriptName: o.scriptName?.trim() || null,
    });
    this.changed();
    await this.startTerminal(t);
    return t;
  }

  /**
   * Makes sure a terminal is running when its tab opens: a plain shell is started again after the host lost it;
   * a script that has finished is NOT re-run (that is Restart's job). Answers whether it is running.
   */
  async openTerminal(id: string): Promise<{ running: boolean }> {
    const t = this.terminal(id);
    if (!t) throw new IdeError('not_found', 'Terminal not found');
    const snap = await this.d.host.request<{ sessions: { id: string }[] }>('snapshot');
    if (snap.sessions.some((x) => x.id === id)) return { running: true };
    if (t.command) return { running: false };
    await this.startTerminal(t);
    return { running: true };
  }

  async restartTerminal(id: string): Promise<void> {
    const t = this.terminal(id);
    if (!t) throw new IdeError('not_found', 'Terminal not found');
    await this.d.host.request('pty.stop', { sessionId: id }).catch(() => {});
    await this.startTerminal(t);
  }

  renameTerminal(id: string, name: string): void {
    if (!name.trim()) throw new IdeError('bad_request', 'Give the terminal a name');
    this.d.store.renameTerminal(id, name.trim());
    this.changed();
  }

  async removeTerminal(id: string): Promise<void> {
    await this.d.host.request('pty.stop', { sessionId: id }).catch(() => {});
    this.d.store.removeTerminal(id);
    this.changed();
  }

  private async startTerminal(t: IdeTerminal): Promise<void> {
    if (!this.d.exists(t.cwd)) throw new IdeError('folder_missing', 'That folder no longer exists');
    const shell = resolveUnixShell();
    const args = t.command ? ['-i', '-l', '-c', `exec ${t.command}`] : ['-i', '-l'];
    await this.d.host.request('pty.start', { sessionId: t.id, file: shell, args, cwd: t.cwd, env: ideChildEnv(process.env, {}) });
  }

  // ── chat ──
  async send(id: string, text: string): Promise<void> {
    const s = this.session(id);
    if (!s || !text.trim()) return;
    if (s.adapterId === 'opencode') await this.d.opencode.prompt(s.resumeId ?? '', text);
    else await this.d.host.request('chat.send', { sessionId: id, text });
    this.d.store.updateSession(id, { lastActiveAt: Date.now() });
  }
  async interrupt(id: string): Promise<void> {
    const s = this.session(id);
    if (!s) return;
    if (s.adapterId === 'opencode') await this.d.opencode.interrupt(s.resumeId ?? '');
    else await this.d.host.request('chat.interrupt', { sessionId: id });
  }
  async models(id: string): Promise<{ id: string; label: string; efforts?: string[] }[]> {
    const s = this.session(id);
    if (!s) return [];
    return s.adapterId === 'opencode' ? this.d.opencode.listModels() : this.d.host.request('chat.models', { sessionId: id });
  }
  setPermissionMode(id: string, value: IdePermissionMode): Promise<unknown> { return this.d.host.request('chat.setPermissionMode', { sessionId: id, value }); }
  async setModel(id: string, value: string | null): Promise<unknown> {
    const r = await this.d.host.request('chat.setModel', { sessionId: id, value });
    this.rememberChatDefault(id, { model: value ?? undefined });
    return r;
  }
  /** Claude chat only (opencode carries effort in its model variants). */
  async setEffort(id: string, value: string | null): Promise<unknown> {
    if (this.session(id)?.adapterId !== 'claude') throw new IdeError('bad_request', 'Effort is set per model in opencode');
    const r = await this.d.host.request('chat.setEffort', { sessionId: id, value });
    this.rememberChatDefault(id, { effort: value ?? undefined });
    return r;
  }
  /** A model or effort picked in a chat becomes the default for that agent's next chats (as in the reference). */
  private rememberChatDefault(id: string, patch: { model?: string; effort?: string }): void {
    const s = this.session(id);
    if (!s || s.adapterId === 'plain') return;
    const all = this.d.store.settings().chatDefaults ?? {};
    this.d.store.updateSettings({ chatDefaults: { ...all, [s.adapterId]: { ...(all[s.adapterId] ?? {}), ...patch } } });
    this.changed();
  }
  async context(id: string): Promise<unknown> {
    return this.session(id)?.adapterId === 'claude' ? this.d.host.request('chat.context', { sessionId: id }) : null;
  }
  host(): HostClient { return this.d.host; }

  /** What a newly subscribed window needs to draw the session: terminal replay or chat items. */
  async initial(id: string): Promise<{ replay?: string; items?: ChatItem[]; queue?: { id: string; text: string }[] }> {
    const s = this.session(id);
    if (!s && this.terminal(id)) {
      const snap = await this.d.host.request<{ sessions: { id: string; replay?: string }[] }>('snapshot');
      return { replay: snap.sessions.find((x) => x.id === id)?.replay ?? '' };
    }
    if (!s) return {};
    if (s.view === 'terminal') {
      const snap = await this.d.host.request<{ sessions: { id: string; replay?: string }[] }>('snapshot');
      return { replay: snap.sessions.find((x) => x.id === id)?.replay ?? '' };
    }
    if (s.adapterId === 'opencode') return { items: await this.d.opencode.history(s.resumeId ?? '').catch(() => []) };
    return this.d.host.request('chat.items', { sessionId: id });
  }

  // ── approvals ──
  replyApproval(id: string, reply: IdeReply): Promise<void> { return this.approvals.reply(id, reply); }
  respondApproval(id: string, answer: ApprovalAnswer): Promise<void> { return this.approvals.respond(id, answer); }

  // ── events ──
  onHostEvent(e: HostEvent): void {
    switch (e.event) {
      case 'pty_data': this.streams.push(e.sessionId, 'pty', e.data); break;
      case 'chat': this.streams.push(e.sessionId, 'chat', e.items); break;
      case 'chat_queue': this.d.broadcast({ type: 'ide_chat_queue', sessionId: e.sessionId, queue: e.queue }); break;
      case 'status': this.setStatus(e.sessionId, e.status); break;
      case 'approval': this.approvals.raise(e.request, { kind: 'host' }); break;
      case 'approval_resolved': this.approvals.resolved(e.id, e.reply); break;
      case 'resume_id':
        if (this.session(e.sessionId)?.resumeId !== e.resumeId) { this.d.store.setResumeId(e.sessionId, e.resumeId); this.changed(); }
        break;
      case 'pty_exit': this.exits.set(e.sessionId, e.code); this.d.broadcast({ type: 'ide_session_exit', sessionId: e.sessionId, code: e.code }); this.setStatus(e.sessionId, null); break;
      case 'control_call': void this.runControlCall(e); break;
      case 'hook': this.team?.onHook(e); break;
    }
  }

  onOpencodeEvent(e: IdeDaemonEvent): void {
    switch (e.event) {
      case 'chat': this.streams.push(e.sessionId, 'chat', e.items); this.setStatus(e.sessionId, { working: true, awaitingInput: false, tool: null, lastEventAt: Date.now() }); break;
      case 'opencode_turn_end': this.setStatus(e.sessionId, null); break;
      case 'opencode_available': this.d.broadcast({ type: 'ide_opencode', available: e.available }); if (e.available) this.syncOpencodeOwned(); break;
      case 'opencode_permission':
        this.approvals.raise({ id: newApprovalId(), sessionId: e.sessionId, kind: 'tool', title: e.title, detail: e.detail, input: e.input, canAlways: true, createdAt: Date.now() }, { kind: 'opencode', nativeId: e.nativeId });
        break;
      case 'opencode_form':
        this.approvals.raise({ id: newApprovalId(), sessionId: e.sessionId, kind: 'question', title: e.title, detail: '', questions: e.questions, canAlways: false, createdAt: Date.now() }, { kind: 'opencode', nativeId: e.nativeId, form: true });
        break;
    }
  }

  /** The host came back (or the daemon restarted): re-raise its pending approvals with the same ids. */
  async onHostReconnect(): Promise<void> {
    const snap = await this.d.host.request<{ sessions: { id: string }[]; approvals: Parameters<IdeApprovals['raise']>[0][]; status: Record<string, IdeSessionStatus> }>('snapshot').catch(() => null);
    if (!snap) return;
    this.team?.reconcile(new Set((snap.sessions ?? []).map((x) => x.id)));
    for (const r of snap.approvals) this.approvals.raise(r, { kind: 'host' });
    for (const [id, st] of Object.entries(snap.status)) this.setStatus(id, st);
    this.changed();
    // Only now may the host hand this daemon agent control calls (it has just been built or rebuilt).
    if (this.control) await this.d.host.request('control.ready').catch(() => {});
  }

  /** Runs one agent control call and answers it on the host's control socket. */
  private async runControlCall(e: Extract<HostEvent, { event: 'control_call' }>): Promise<void> {
    let reply: { ok: true; result: unknown } | { ok: false; error: string };
    if (!this.control) reply = { ok: false, error: 'Yuri IDE is starting. Try again in a moment.' };
    else {
      try { reply = { ok: true, result: e.tool === '__list__' ? this.control.list(e.sessionId) : await this.control.run(e.sessionId, e.tool, e.args) }; }
      catch (err) { reply = { ok: false, error: err instanceof Error ? err.message : String(err) }; }
    }
    await this.d.host.request('control.reply', { callId: e.callId, ...reply }).catch(() => {});
  }

  // ── history and titles ──
  /** A project's past Claude and opencode conversations, newest first; `open` when an IDE session already has it. */
  async history(projectId: string, query?: string, home?: string): Promise<IdeHistoryEntry[]> {
    const p = this.state().projects.find((x) => x.id === projectId);
    if (!p) throw new IdeError('not_found', 'Project not found');
    const openIds = new Set(this.state().sessions.filter((s) => s.resumeId).map((s) => `${s.adapterId}:${s.resumeId}`));
    const claude = await listClaudeHistory(p.path, { ...(query ? { query } : {}), ...(home ? { home } : {}) });
    const oc = (await this.d.opencode.listSessions?.({ directory: p.path, ...(query ? { search: query } : {}) }).catch(() => []) ?? [])
      .map((s): IdeHistoryEntry => ({ adapterId: 'opencode', resumeId: s.id, title: s.title || '(untitled)', firstAt: s.created || s.updated, lastAt: s.updated, events: 0, cwd: s.directory, open: false }));
    return [...claude, ...oc].map((e) => ({ ...e, open: openIds.has(`${e.adapterId}:${e.resumeId}`) })).sort((a, b) => b.lastAt - a.lastAt);
  }

  /** Resumes a past conversation: the IDE session that has it, else a new one on the same conversation. */
  async resumeFromHistory(o: { projectId: string; adapterId: 'claude' | 'opencode'; resumeId: string; view?: IdeView; title?: string }): Promise<IdeSession> {
    const p = this.state().projects.find((x) => x.id === o.projectId);
    if (!p) throw new IdeError('not_found', 'Project not found');
    const ok = o.adapterId === 'claude' ? /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(o.resumeId) : /^ses_[A-Za-z0-9]+$/.test(o.resumeId);
    if (!ok) throw new IdeError('bad_request', 'Not a conversation id');
    const existing = this.state().sessions.find((s) => s.adapterId === o.adapterId && s.resumeId === o.resumeId);
    if (existing) {
      if (existing.archivedAt) { this.d.store.unarchiveSession(existing.id); this.changed(); }
      await this.open(this.session(existing.id)!);
      return this.session(existing.id)!;
    }
    const adapter = this.d.adapters.get(o.adapterId);
    if (!adapter) throw new IdeError('adapter_unavailable', `${o.adapterId} is not available`);
    const view: IdeView = adapter.features.chat ? (o.view ?? this.d.store.settings().defaultView) : 'terminal';
    const s = this.d.store.addSession({ projectId: p.id, name: o.title?.trim().slice(0, 120) || 'Resumed session', cwd: p.path, adapterId: o.adapterId, view, resumeId: o.resumeId, extraArgs: null });
    this.syncOpencodeOwned();
    this.changed();
    await this.open(s);
    return s;
  }

  /** The transcript to move to the Trash for a past Claude conversation (main does the move, as for files). */
  historyTrashTarget(projectId: string, resumeId: string, home?: string): string {
    const p = this.state().projects.find((x) => x.id === projectId);
    if (!p) throw new IdeError('not_found', 'Project not found');
    if (this.state().sessions.some((s) => s.resumeId === resumeId && !s.archivedAt)) throw new IdeError('bad_request', 'That conversation is open in a session. Close the session first.');
    const f = claudeTranscriptPath(p.path, resumeId, home);
    if (!f) throw new IdeError('not_found', 'That conversation is gone');
    return f;
  }

  /** Usage for the Usage view: Claude tokens from transcripts plus plan limits; opencode as its messages report it. */
  /** Usage, computed at most once a minute (opening the view repeatedly does not re-read every transcript). */
  usage(home?: string): ReturnType<IdeService['usageNow']> {
    if (this.usageCache && Date.now() - this.usageCache.at < 60_000) return this.usageCache.value;
    const value = this.usageNow(home);
    this.usageCache = { at: Date.now(), value };
    value.catch(() => { this.usageCache = null; });
    return value;
  }

  async usageNow(home?: string): Promise<{ claude: ClaudeUsage & { limits: UsageLimits | null }; opencode: { sessions: { sessionId: string; name: string; tokens: number; costUsd: number | null }[]; totalCostUsd: number | null } | null; opencodeLimits: ReturnType<typeof opencodeLimitsFrom> }> {
    const [claude, rawLimits, ocLimits] = await Promise.all([
      claudeUsage(home),
      this.d.host.request('usage.limits', { claudePath: this.d.claudePath(), env: ideChildEnv(process.env, { ECC_GATEGUARD: 'off' }) }).catch(() => null),
      // The folder of an IDE opencode session (else the first project, else home): limits are per signed-in location.
      Promise.resolve().then(() => this.d.opencode.usageLimits(this.state().sessions.find((s) => s.adapterId === 'opencode')?.cwd ?? this.state().projects.find((p) => p.id !== HOME_PROJECT_ID)?.path ?? os.homedir())).catch(() => null),
    ]);
    const ocSessions = this.state().sessions.filter((s) => s.adapterId === 'opencode' && s.resumeId);
    let opencode: { sessions: { sessionId: string; name: string; tokens: number; costUsd: number | null }[]; totalCostUsd: number | null } | null = null;
    if (ocSessions.length && (await this.d.opencode.available().catch(() => false))) {
      const rows = await Promise.all(ocSessions.map(async (s) => ({ sessionId: s.id, name: s.name, ...opencodeMessagesUsage(await this.d.opencode.rawMessages(s.resumeId!).catch(() => [])) })));
      const costs = rows.map((r) => r.costUsd).filter((c): c is number => c !== null);
      opencode = { sessions: rows, totalCostUsd: costs.length ? costs.reduce((a, b) => a + b, 0) : null };
    }
    return { claude: { ...claude, limits: limitsFromSdk(rawLimits) }, opencode, opencodeLimits: opencodeLimitsFrom(ocLimits) };
  }

  /** Archives sessions idle for 5 days (when the user has auto-archive on); returns the ids archived. */
  async sweepIdleSessions(now = Date.now()): Promise<string[]> {
    if (!this.d.store.settings().autoArchive) return [];
    const hostLive = await this.liveIds().catch(() => null);
    if (!hostLive) return [];
    const live = new Set(this.state().sessions.filter((s) => this.isRunning(s, hostLive)).map((s) => s.id));
    const ids = idleSessionsToArchive(this.state(), live, now);
    for (const id of ids) { await this.stopSession(id).catch(() => {}); this.d.store.archiveSession(id, now); }
    if (ids.length) this.changed();
    return ids;
  }

  /** Keeps the names of Claude sessions the user has not named in step with Claude's own titles. */
  startTitleSync(intervalMs = 5_000, home?: string): void {
    if (this.titleTimer) return;
    this.titleTimer = setInterval(() => { void this.syncTitles(home); }, intervalMs);
    this.titleTimer.unref?.();
    // Auto-archive: once at start, then hourly.
    void this.sweepIdleSessions();
    this.archiveTimer = setInterval(() => { void this.sweepIdleSessions(); }, 60 * 60_000);
    this.archiveTimer.unref?.();
  }

  async syncTitles(home?: string): Promise<void> {
    if (this.titleBusy) return;
    this.titleBusy = true;
    try {
      for (const s of this.state().sessions) {
        if (s.adapterId !== 'claude' || !s.resumeId || s.archivedAt || s.nameSetByUser) continue;
        const f = claudeTranscriptPath(s.cwd, s.resumeId, home);
        if (!f) continue;
        let mtime: number;
        try { mtime = fs.statSync(f).mtimeMs; } catch { continue; }
        const seen = this.titleSeen.get(s.id);
        // Re-read at most once a minute while the transcript keeps growing (and at once when it is new to us).
        if (seen !== undefined && (seen === mtime || (Date.now() - (this.titleReadAt.get(s.id) ?? 0) < 60_000))) continue;
        this.titleSeen.set(s.id, mtime);
        this.titleReadAt.set(s.id, Date.now());
        const t = await readClaudeTitle(s.cwd, s.resumeId, home);
        if (t && t.title !== s.name) { this.d.store.updateSession(s.id, { name: t.title, nameSetByUser: t.byUser }); this.changed(); }
      }
    } finally { this.titleBusy = false; }
  }

  /** Daemon shutdown: no state broadcast may fire after the store closes. */
  dispose(): void {
    if (this.stateTimer) clearTimeout(this.stateTimer);
    this.stateTimer = null;
    if (this.titleTimer) clearInterval(this.titleTimer);
    this.titleTimer = null;
    if (this.archiveTimer) clearInterval(this.archiveTimer);
    this.archiveTimer = null;
  }

  /** Debounced full-state broadcast. */
  changed(): void {
    if (this.stateTimer) return;
    this.stateTimer = setTimeout(() => {
      this.stateTimer = null;
      const state = this.state();
      this.d.broadcast({ type: 'ide_state', state, status: this.statuses() });
      try { this.d.onState?.(state); } catch { /* the trash list is best effort; main fails closed without it */ }
    }, 250);
    this.stateTimer.unref?.();
  }

  private setStatus(id: string, st: IdeSessionStatus | null): void {
    if (st) this.status_.set(id, st); else this.status_.delete(id);
    this.d.broadcast({ type: 'ide_status', sessionId: id, status: st });
  }

  /** A team member's launch flags (its role prompt goes to a 0600 file); undefined for everyone else. */
  private roleArgs(sessionId: string): RoleArgs | undefined {
    const m = this.d.store.memberForSession(sessionId);
    if (!m || m.state === 'dismissed' || !this.d.control) return undefined;
    return {
      promptFile: writeRolePrompt(this.d.control.promptsDir, sessionId, m.launch.systemPrompt),
      permissionMode: m.launch.permissionMode,
      ...(m.launch.disallowedTools?.length ? { disallowedTools: m.launch.disallowedTools } : {}),
      ...(m.launch.readDirs?.length ? { readDirs: m.launch.readDirs } : {}),
      ...(m.launch.displayName ? { displayName: m.launch.displayName } : {}),
    };
  }

  private async stopLive(s: IdeSession): Promise<void> {
    if (this.d.control) await this.d.host.request('control.revoke', { sessionId: s.id }).catch(() => {});
    if (s.view === 'terminal') await this.d.host.request('pty.stop', { sessionId: s.id }).catch(() => {});
    else if (s.adapterId === 'claude') await this.d.host.request('chat.close', { sessionId: s.id }).catch(() => {});
    this.approvals.dropSession(s.id);
  }

  private syncOpencodeOwned(): void {
    const map = new Map(this.state().sessions.filter((s) => s.adapterId === 'opencode' && s.resumeId).map((s) => [s.resumeId!, s.id]));
    this.d.opencode.owns(map);
    this.d.onOpencodeOwned?.(new Set(map.keys()));
    const dirs = new Set(this.state().sessions.filter((s) => s.adapterId === 'opencode' && s.resumeId && !s.archivedAt).map((s) => s.cwd));
    void this.opencodeBridge?.sync(dirs);
  }
  /** Re-checks opencode's control connections (boot calls it once the bridge exists). */
  syncOpencode(): void { this.syncOpencodeOwned(); }
}
