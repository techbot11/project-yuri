// apps/daemon/src/ide/service.ts
//
// Yuri IDE in the daemon: the store, the session host (PTYs + Claude chats), the user's opencode
// service, and the approvals broker, behind one object the WebSocket contract calls. State changes are
// broadcast as `ide_state` (debounced); live output goes through IdeStreams to subscribed windows only.

import fs from 'node:fs';
import path from 'node:path';
import type { ChatItem, IdeAdapterId, IdePermissionMode, IdeProject, IdeSession, IdeSessionStatus, IdeState, IdeTerminal, IdeView } from '@yuri/shared-types';
import type { IdeStore } from '@yuri/memory-engine';
import type { ApprovalAnswer } from './agents/claude-chat';
import { resolveUnixShell, type IdeAdapterRegistry, type RoleArgs } from './agents/core';
import { AUTO_ALLOWED_CONTROL_TOOLS, controlMcpServerForSdk, mintControlToken, writeRolePrompt, type ControlProxy } from './control/inject';
import type { IdeDaemonEvent, OpencodeIdeAdapter } from './agents/opencode';
import { IdeApprovals, type IdeReply } from './approvals';
import { ideChildEnv } from './env';
import { clampToRoot } from './paths';
import type { HostClient } from './host-client';
import type { HostEvent } from './host/protocol';
import { newApprovalId } from './host/chat-manager';
import type { IdeEditor } from './editor';
import { addWorktree, listWorktrees, pruneWorktrees, removeWorktree } from './git/worktree';
import { prepareSetupCommand, runCleanupScript } from './git/worktree-setup';

export class IdeError extends Error {
  constructor(readonly code: 'folder_missing' | 'adapter_unavailable' | 'not_found' | 'bad_request' | 'dirty', message: string) { super(message); this.name = 'IdeError'; }
}

export interface IdeStreamsLike { push(sessionId: string, kind: 'pty' | 'chat', data: unknown): void }

const COLORS = ['#dd8a6a', '#8fb996', '#7aa6d6', '#c9a0dc', '#e0c36a', '#6ac2c2', '#d68a9e', '#a3a3a3'];

export class IdeService {
  readonly approvals: IdeApprovals;
  private readonly status = new Map<string, IdeSessionStatus>();
  private stateTimer: NodeJS.Timeout | null = null;
  streams: IdeStreamsLike = { push: () => {} };
  /** The editor backend (files, search, git, language servers); set by boot. */
  editor: IdeEditor | null = null;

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

  state(): IdeState { return this.d.store.state(); }
  statuses(): Record<string, IdeSessionStatus> { return Object.fromEntries(this.status); }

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
  updateProject(id: string, patch: Parameters<IdeStore['updateProject']>[1]): void { this.d.store.updateProject(id, patch); this.changed(); }
  /** Unregisters a project; a worktree project also has its git worktree removed (cleanup script first). */
  async removeProject(id: string): Promise<void> {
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

  async startSession(o: { projectId: string; adapterId: IdeAdapterId; view?: IdeView; name?: string }): Promise<IdeSession> {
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
    const s = this.d.store.addSession({ projectId: project.id, name, cwd: project.path, adapterId: o.adapterId, view, resumeId, extraArgs: null });
    this.syncOpencodeOwned();
    this.changed();
    await this.open(s);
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
        ...(token && this.d.control ? {
          mcpServers: controlMcpServerForSdk(this.d.control.proxy, { sessionId: s.id, sock: this.d.control.sock, token: token.token }),
          allowedTools: AUTO_ALLOWED_CONTROL_TOOLS,
        } : {}),
        env: ideChildEnv(process.env, { YURI_IDE_SESSION_ID: s.id, YURI_IDE_EVENTS_PATH: this.d.eventsPath, YURI_IDE_NODE: process.execPath }),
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
    this.status.delete(id);
    this.syncOpencodeOwned();
    this.changed();
  }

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
  async models(id: string): Promise<{ id: string; label: string }[]> {
    const s = this.session(id);
    if (!s) return [];
    return s.adapterId === 'opencode' ? this.d.opencode.listModels() : this.d.host.request('chat.models', { sessionId: id });
  }
  setPermissionMode(id: string, value: IdePermissionMode): Promise<unknown> { return this.d.host.request('chat.setPermissionMode', { sessionId: id, value }); }
  setModel(id: string, value: string | null): Promise<unknown> { return this.d.host.request('chat.setModel', { sessionId: id, value }); }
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
      case 'pty_exit': this.d.broadcast({ type: 'ide_session_exit', sessionId: e.sessionId, code: e.code }); this.setStatus(e.sessionId, null); break;
    }
  }

  onOpencodeEvent(e: IdeDaemonEvent): void {
    switch (e.event) {
      case 'chat': this.streams.push(e.sessionId, 'chat', e.items); this.setStatus(e.sessionId, { working: true, awaitingInput: false, tool: null, lastEventAt: Date.now() }); break;
      case 'opencode_turn_end': this.setStatus(e.sessionId, null); break;
      case 'opencode_available': this.d.broadcast({ type: 'ide_opencode', available: e.available }); break;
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
    const snap = await this.d.host.request<{ approvals: Parameters<IdeApprovals['raise']>[0][]; status: Record<string, IdeSessionStatus> }>('snapshot').catch(() => null);
    if (!snap) return;
    for (const r of snap.approvals) this.approvals.raise(r, { kind: 'host' });
    for (const [id, st] of Object.entries(snap.status)) this.setStatus(id, st);
    this.changed();
  }

  /** Daemon shutdown: no state broadcast may fire after the store closes. */
  dispose(): void { if (this.stateTimer) clearTimeout(this.stateTimer); this.stateTimer = null; }

  /** Debounced full-state broadcast. */
  changed(): void {
    if (this.stateTimer) return;
    this.stateTimer = setTimeout(() => { this.stateTimer = null; this.d.broadcast({ type: 'ide_state', state: this.state(), status: this.statuses() }); }, 250);
    this.stateTimer.unref?.();
  }

  private setStatus(id: string, st: IdeSessionStatus | null): void {
    if (st) this.status.set(id, st); else this.status.delete(id);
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
  }
}
