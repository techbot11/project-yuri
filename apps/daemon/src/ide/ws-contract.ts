// apps/daemon/src/ide/ws-contract.ts
//
// Yuri IDE's half of the daemon ⇄ UI contract. Requests carry a requestId and are answered with
// `ide_result` to the ASKING socket only; state goes out as broadcasts from IdeService. Terminal output
// and chat items go only to windows that subscribed to that session, batched every 16 ms.
//
// UI → daemon: ide_projects_add {path, name?} · ide_projects_update {id, patch} · ide_projects_remove {id}
//   ide_projects_reorder {ids} · ide_groups_create {name, gradient} · ide_groups_update {id, patch}
//   ide_groups_remove {id} · ide_groups_reorder {ids} · ide_sessions_create {projectId, adapterId, view?, name?}
//   ide_sessions_rename {id, name} · ide_sessions_remove {id} · ide_sessions_reorder {projectId, ids}
//   ide_sessions_set_pinned {id, pinned} · ide_sessions_archive {id} · ide_sessions_unarchive {id}
//   ide_sessions_set_view {id, view} · ide_sessions_resume {id} · ide_subscribe {sessionId} · ide_unsubscribe {sessionId}
//   ide_pty_input {sessionId, data} · ide_pty_resize {sessionId, cols, rows} (no reply)
//   ide_pty_submit {sessionId, text} (types a prompt into a terminal-view agent around the user's draft, then Enter)
//   ide_chat_send|ide_chat_queue {sessionId, text} · ide_chat_send_now|ide_chat_queue_remove {sessionId, queuedId}
//   ide_chat_retract|ide_chat_interrupt|ide_chat_models {sessionId}
//   ide_chat_set_permission_mode|ide_chat_set_model|ide_chat_set_effort {sessionId, value} · ide_chat_context {sessionId} → {used, max, rows} | null
//   ide_chat_task_read {sessionId, taskId} → {kind:'output', text, truncated} | {kind:'unavailable'} · ide_chat_task_stop {sessionId, taskId} · ide_approval_respond {id, answer}
//   ide_settings_update {patch} · ide_get_state
//   + the editor's ide_fs_* / ide_symbols_* / ide_git_* / ide_lsp_* requests (editor-contract.ts)
//   + git panel / worktrees / PRs / terminals / scripts (git-contract.ts); terminals stream through ide_subscribe like sessions
//   + team tasks and the role library (team-contract.ts)
//   + history, plans, usage, installed items and marketplaces (extras-contract.ts)
// daemon → UI: ide_result {requestId, ok, error?, code?, data?} (asker) · ide_state {state, status} · ide_status
//   ide_pty {sessionId, data} / ide_chat {sessionId, items} (subscribers) · ide_chat_queue · ide_approval
//   ide_approval_resolved · ide_opencode {available} · ide_session_exit · ide_task_message {message} (team log, broadcast)

import fs from 'node:fs';
import path from 'node:path';
import type { ChatItem } from '@yuri/shared-types';
import { EDITOR_TYPES, editorRequest } from './editor-contract';
import { GIT_TYPES, gitRequest } from './git-contract';
import { TEAM_TYPES, teamRequest } from './team-contract';
import { EXTRAS_TYPES, extrasRequest } from './extras-contract';
import { cleanEffort } from './agents/claude-chat';
import { importReferenceState } from './import';
import { cleanGroupPatch } from './project-patch';
import { IdeError, type IdeService } from './service';

export const IDE_TYPES: ReadonlySet<string> = new Set([
  'ide_get_state', 'ide_projects_add', 'ide_projects_update', 'ide_projects_remove', 'ide_projects_reorder',
  'ide_groups_create', 'ide_groups_update', 'ide_groups_remove', 'ide_groups_reorder',
  'ide_sessions_create', 'ide_sessions_rename', 'ide_sessions_remove', 'ide_sessions_reorder', 'ide_sessions_set_pinned',
  'ide_sessions_archive', 'ide_sessions_unarchive', 'ide_sessions_set_view', 'ide_sessions_resume',
  'ide_subscribe', 'ide_unsubscribe', 'ide_pty_input', 'ide_pty_resize', 'ide_pty_submit',
  'ide_chat_send', 'ide_chat_queue', 'ide_chat_send_now', 'ide_chat_queue_remove', 'ide_chat_retract', 'ide_chat_interrupt',
  'ide_chat_models', 'ide_chat_set_permission_mode', 'ide_chat_set_model', 'ide_chat_set_effort', 'ide_chat_context', 'ide_chat_task_read', 'ide_chat_task_stop', 'ide_approval_respond', 'ide_settings_update',
  'ide_import', ...EDITOR_TYPES, ...GIT_TYPES, ...TEAM_TYPES, ...EXTRAS_TYPES,
]);

const FLUSH_MS = 16;

/** Per-session subscribers and 16 ms batches of terminal bytes / chat items. */
export class IdeStreams {
  private readonly subs = new Map<string, Set<unknown>>();
  private readonly pty = new Map<string, string>();
  private readonly chat = new Map<string, Map<string, ChatItem>>();
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly sendTo: (ws: unknown, m: object) => void) {}

  subscribe(ws: unknown, sessionId: string): void {
    let s = this.subs.get(sessionId);
    if (!s) { s = new Set(); this.subs.set(sessionId, s); }
    s.add(ws);
  }
  unsubscribe(ws: unknown, sessionId: string): void { this.subs.get(sessionId)?.delete(ws); }
  unsubscribeAll(ws: unknown): void { for (const s of this.subs.values()) s.delete(ws); }

  push(sessionId: string, kind: 'pty' | 'chat', data: unknown): void {
    if (!this.subs.get(sessionId)?.size) return;   // nobody is looking: the host keeps the replay
    if (kind === 'pty') this.pty.set(sessionId, (this.pty.get(sessionId) ?? '') + String(data));
    else {
      let m = this.chat.get(sessionId);
      if (!m) { m = new Map(); this.chat.set(sessionId, m); }
      for (const item of data as ChatItem[]) m.set(item.id, item);
    }
    if (!this.timer) { this.timer = setTimeout(() => this.flush(), FLUSH_MS); this.timer.unref?.(); }
  }

  private flush(): void {
    this.timer = null;
    for (const [sessionId, data] of this.pty) for (const ws of this.subs.get(sessionId) ?? []) this.sendTo(ws, { type: 'ide_pty', sessionId, data });
    for (const [sessionId, m] of this.chat) {
      const items = [...m.values()];
      for (const ws of this.subs.get(sessionId) ?? []) this.sendTo(ws, { type: 'ide_chat', sessionId, items });
    }
    this.pty.clear();
    this.chat.clear();
  }
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
/** A reorder's id list: strings only, at most 2,000. */
const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, 2000) : []);

/** Handles one IDE message. False for every other type, so handleMessage falls through. */
/** The Phase 5 app settings are checked before they are stored: booleans, zoom 0.5–2, short shortcut strings. */
export function cleanSettingsPatch(patch: unknown): Record<string, unknown> {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return {};
  const out: Record<string, unknown> = { ...(patch as Record<string, unknown>) };
  for (const k of ['autoArchive', 'keepAwake', 'notifyDone', 'notifyNeedsYou']) if (k in out && typeof out[k] !== 'boolean') delete out[k];
  if ('zoom' in out) {
    const z = Number(out.zoom);
    if (Number.isFinite(z)) out.zoom = Math.min(2, Math.max(0.5, Math.round(z * 10) / 10)); else delete out.zoom;
  }
  if ('hotkeys' in out) {
    const h = out.hotkeys;
    if (!h || typeof h !== 'object' || Array.isArray(h)) delete out.hotkeys;
    else out.hotkeys = Object.fromEntries(Object.entries(h).filter(([k, v]) => /^[A-Za-z][A-Za-z0-9]{0,40}$/.test(k) && typeof v === 'string' && v.length <= 40).slice(0, 100));
  }
  return out;
}

export function handleIdeMessage(svc: IdeService, streams: IdeStreams, ws: unknown, payload: any, reply: (m: object) => void): boolean {
  const type = payload?.type;
  if (typeof type !== 'string' || !IDE_TYPES.has(type)) return false;
  const requestId = str(payload.requestId);
  const ok = (data?: unknown) => { if (requestId) reply({ type: 'ide_result', requestId, ok: true, ...(data !== undefined ? { data } : {}) }); };
  const fail = (err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    const code = err instanceof IdeError ? err.code : (err as { code?: string })?.code;
    if (requestId) reply({ type: 'ide_result', requestId, ok: false, error: message, ...(code ? { code } : {}) });
  };
  const run = (fn: () => unknown) => { Promise.resolve().then(fn).then(ok, fail); };
  const store = svc.store();
  const sid = str(payload.sessionId);

  if (EDITOR_TYPES.has(type)) {
    const ed = svc.editor;
    run(() => { if (!ed) throw new IdeError('not_found', 'The editor is not running'); return editorRequest(ed, payload); });
    return true;
  }

  if (GIT_TYPES.has(type)) { run(() => gitRequest(svc, payload)); return true; }
  if (TEAM_TYPES.has(type)) { run(() => teamRequest(svc, payload)); return true; }
  if (EXTRAS_TYPES.has(type)) { run(() => extrasRequest(svc, payload)); return true; }

  switch (type) {
    case 'ide_get_state': run(() => ({ state: svc.state(), status: svc.statuses() })); break;
    case 'ide_projects_add': run(() => svc.addProject(str(payload.path), str(payload.name) || undefined)); break;
    case 'ide_projects_update': run(() => svc.updateProject(str(payload.id), payload.patch)); break;
    case 'ide_projects_remove': run(() => svc.removeProject(str(payload.id))); break;
    case 'ide_projects_reorder': run(() => { store.reorderProjects(ids(payload.ids)); svc.changed(); }); break;
    case 'ide_groups_create': run(() => { const c = cleanGroupPatch({ name: payload.name, gradient: payload.gradient }); const g = store.addGroup({ name: c.name ?? 'Group', gradient: c.gradient ?? 'ember' }); svc.changed(); return g; }); break;
    case 'ide_groups_update': run(() => { store.updateGroup(str(payload.id), cleanGroupPatch(payload.patch)); svc.changed(); }); break;
    case 'ide_groups_remove': run(() => { store.removeGroup(str(payload.id)); svc.changed(); }); break;
    case 'ide_groups_reorder': run(() => { store.reorderGroups(ids(payload.ids)); svc.changed(); }); break;
    case 'ide_sessions_create': run(() => svc.startSession({ projectId: str(payload.projectId), adapterId: payload.adapterId, view: payload.view, name: str(payload.name) || undefined })); break;
    case 'ide_sessions_rename': run(() => { if (!svc.session(str(payload.id))) throw new IdeError('not_found', 'Session not found'); svc.renameSession(str(payload.id), str(payload.name)); }); break;
    case 'ide_sessions_remove': run(() => svc.removeSession(str(payload.id))); break;
    case 'ide_sessions_reorder': run(() => { store.reorderSessions(str(payload.projectId), ids(payload.ids)); svc.changed(); }); break;
    case 'ide_sessions_set_pinned': run(() => { store.updateSession(str(payload.id), { pinned: !!payload.pinned }); svc.changed(); }); break;
    case 'ide_sessions_archive': run(async () => { await svc.stopSession(str(payload.id)); store.archiveSession(str(payload.id), Date.now()); svc.changed(); }); break;
    case 'ide_sessions_unarchive': run(() => { store.unarchiveSession(str(payload.id)); svc.changed(); }); break;
    case 'ide_sessions_set_view': run(() => svc.setView(str(payload.id), payload.view === 'terminal' ? 'terminal' : 'chat')); break;
    case 'ide_sessions_resume': run(async () => { const s = svc.session(str(payload.id)); if (s) await svc.open(s); }); break;
    case 'ide_subscribe': streams.subscribe(ws, sid); run(() => svc.initial(sid)); break;
    case 'ide_unsubscribe': streams.unsubscribe(ws, sid); ok(); break;
    case 'ide_pty_input': svc.host().request('pty.input', { sessionId: sid, data: str(payload.data) }).catch(() => {}); break;
    case 'ide_pty_resize': svc.host().request('pty.resize', { sessionId: sid, cols: Number(payload.cols), rows: Number(payload.rows) }).catch(() => {}); break;
    case 'ide_pty_submit': run(() => { const t = str(payload.text); if (!t.trim()) throw new IdeError('bad_request', 'Nothing to send'); return svc.host().request('pty.submit', { sessionId: sid, text: t }); }); break;
    case 'ide_chat_send': run(() => svc.send(sid, str(payload.text))); break;
    case 'ide_chat_queue': run(() => svc.host().request('chat.queue', { sessionId: sid, text: str(payload.text) })); break;
    case 'ide_chat_send_now': run(() => svc.host().request('chat.sendNow', { sessionId: sid, queuedId: str(payload.queuedId) })); break;
    case 'ide_chat_queue_remove': run(() => svc.host().request('chat.removeQueued', { sessionId: sid, queuedId: str(payload.queuedId) })); break;
    case 'ide_chat_retract': run(() => svc.host().request('chat.retract', { sessionId: sid })); break;
    case 'ide_chat_interrupt': run(() => svc.interrupt(sid)); break;
    case 'ide_chat_models': run(() => svc.models(sid)); break;
    case 'ide_chat_set_permission_mode': run(() => svc.setPermissionMode(sid, payload.value)); break;
    case 'ide_chat_set_model': run(() => svc.setModel(sid, typeof payload.value === 'string' && payload.value ? payload.value : null)); break;
    case 'ide_chat_set_effort': run(() => { let v: string | null; try { v = cleanEffort(payload.value); } catch (e) { throw new IdeError('bad_request', (e as Error).message); } return svc.setEffort(sid, v); }); break;
    case 'ide_chat_context': run(() => svc.context(sid)); break;
    // Background tasks of a Claude chat: the id is the SDK's own (checked before it reaches the host).
    case 'ide_chat_task_read': case 'ide_chat_task_stop': run(() => {
      const taskId = str(payload.taskId);
      if (!/^[A-Za-z0-9_-]{1,80}$/.test(taskId)) throw new IdeError('bad_request', 'Not a task id');
      if (svc.session(sid)?.adapterId !== 'claude') throw new IdeError('bad_request', 'Background tasks are Claude chat only');
      return svc.host().request(type === 'ide_chat_task_read' ? 'chat.readTask' : 'chat.stopTask', { sessionId: sid, taskId });
    }); break;
    case 'ide_approval_respond': run(() => svc.respondApproval(str(payload.id), payload.answer)); break;
    case 'ide_settings_update': run(() => { const s = store.updateSettings(cleanSettingsPatch(payload.patch)); svc.changed(); return s; }); break;
    // The user picked this file in the native dialog; it is only read.
    case 'ide_import': run(() => {
      const p = str(payload.path);
      if (!path.isAbsolute(p) || fs.statSync(p).size > 5_000_000) throw new IdeError('bad_request', 'Pick the state file to import');
      let raw: unknown;
      try { raw = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { throw new IdeError('bad_request', 'That file is not a projects file'); }
      try {
        const r = importReferenceState(raw, store, (d) => { try { return fs.statSync(d).isDirectory(); } catch { return false; } });
        svc.changed();
        return r;
      } catch (e) {
        throw (e as Error).message === 'not_a_state_file' ? new IdeError('bad_request', 'That file is not a projects file') : e;
      }
    }); break;
  }
  return true;
}
