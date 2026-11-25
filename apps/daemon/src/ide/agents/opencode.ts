// apps/daemon/src/ide/agents/opencode.ts
//
// opencode sessions in Yuri IDE, on the USER's own opencode v2 background service (never Yuri's private
// brain server, and never started by Yuri). Sessions are created without metadata.yuri and without
// permission rules, so they are the user's sessions under the user's config. The IDE subscribes to the
// service's events itself (deltas, tools, permissions, forms) for the sessions it owns.

import type { ChatItem } from '@yuri/shared-types';
import { loginShellLaunch, type IdeAdapter } from './core';

export class ServiceUnavailable extends Error {
  constructor() { super('Your opencode service is not running. Start it with `opencode serve --service`.'); this.name = 'ServiceUnavailable'; }
}

export type IdeDaemonEvent =
  | { event: 'opencode_permission'; sessionId: string; nativeId: string; title: string; detail: string; input: unknown }
  | { event: 'opencode_form'; sessionId: string; nativeId: string; title: string; questions: unknown }
  | { event: 'opencode_available'; available: boolean }
  | { event: 'opencode_turn_end'; sessionId: string }
  | { event: 'chat'; sessionId: string; items: ChatItem[] };

/** The slice of the @opencode/client client used here (typed loosely: the v2 API is experimental). */
export type UserServiceClient = any;

const SESSION_ID_RE = /^ses_[A-Za-z0-9]+$/;
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object';

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((c) => (isObj(c) && c.type === 'text' ? str(c.text) : '')).join('').slice(0, 20_000);
}

export class OpencodeIdeAdapter {
  private owned = new Map<string, string>();          // opencode session id → IDE session id
  private readonly nativeSession = new Map<string, string>();   // permission/form id → opencode session id
  private readonly text = new Map<string, string>();    // streamed text per assistant message + ordinal
  private abort: AbortController | null = null;
  private stopped = true;
  private lastAvailable: boolean | null = null;
  private readonly now: () => number;

  constructor(private readonly d: { connect(): Promise<UserServiceClient | null>; emit(e: IdeDaemonEvent): void; now?: () => number }) {
    this.now = d.now ?? Date.now;
  }

  async available(): Promise<boolean> { return !!(await this.d.connect().catch(() => null)); }

  private async client(): Promise<UserServiceClient> {
    const c = await this.d.connect().catch(() => null);
    this.setAvailable(!!c);
    if (!c) throw new ServiceUnavailable();
    return c;
  }

  /** The user's session, in their folder, under their config: no metadata.yuri, no permission rules. */
  async create(o: { directory: string; title: string }): Promise<{ resumeId: string }> {
    const c = await this.client();
    const res: any = await c.session.create({ location: { directory: o.directory }, title: o.title });
    const id = str(res?.data?.id ?? res?.id);
    if (!SESSION_ID_RE.test(id)) throw new Error('opencode did not return a session id');
    return { resumeId: id };
  }

  async prompt(resumeId: string, text: string): Promise<void> {
    const c = await this.client();
    const ideId = this.owned.get(resumeId);
    if (ideId) this.d.emit({ event: 'chat', sessionId: ideId, items: [{ kind: 'user', id: `user:${this.now()}`, text, at: this.now() }] });
    await c.session.prompt({ sessionID: resumeId, text });
  }

  /**
   * The raw `experimental.usage.limits` answer of the user's service for a folder (limits belong to the Console
   * workspace a location is signed in to; with no location the service answers `data: null`). Null when it is
   * down or the call fails.
   */
  async usageLimits(directory: string): Promise<unknown> {
    const c = await this.d.connect().catch(() => null);
    if (!c?.experimental?.usage?.limits) return null;
    return c.experimental.usage.limits({ location: { directory } }).catch(() => null);
  }

  /** The user renamed the IDE session: opencode's own lists show the same title. */
  async setTitle(resumeId: string, title: string): Promise<void> {
    if (!SESSION_ID_RE.test(resumeId)) return;
    const c = await this.client();
    await c.session.update({ sessionID: resumeId, title });
  }

  async interrupt(resumeId: string): Promise<void> {
    const c = await this.client();
    await c.session.interrupt({ sessionID: resumeId });
  }

  /** The session's transcript as chat items, oldest first. */
  async history(resumeId: string): Promise<ChatItem[]> {
    const c = await this.client();
    const res: any = await c.message.list({ sessionID: resumeId, limit: 200, order: 'desc' }).catch(() => null);
    const msgs: any[] = Array.isArray(res?.data) ? [...res.data].reverse() : [];
    const items: ChatItem[] = [];
    for (const m of msgs) {
      const role = str(m?.role ?? m?.info?.role);
      const at = Number(m?.time?.created ?? m?.info?.time?.created) || this.now();
      const parts: any[] = Array.isArray(m?.parts) ? m.parts : [];
      parts.forEach((p, i) => {
        const id = `${str(m?.id ?? m?.info?.id)}:${i}`;
        if (p?.type === 'text' && str(p.text).trim()) items.push({ kind: role === 'user' ? 'user' : 'assistant', id, text: str(p.text), at });
        else if (p?.type === 'reasoning' && str(p.text).trim()) items.push({ kind: 'thinking', id, text: str(p.text), at });
        else if (p?.type === 'tool') items.push({ kind: 'tool', id, tool: str(p.tool), input: p.state?.input, text: str(p.state?.title), at });
      });
    }
    return items;
  }

  async listModels(): Promise<{ id: string; label: string }[]> {
    const c = await this.client();
    const res: any = await c.model?.list?.().catch(() => null);
    const out: { id: string; label: string }[] = [];
    for (const p of Array.isArray(res?.data) ? res.data : []) {
      const provider = str(p?.providerID ?? p?.provider);
      const id = str(p?.id ?? p?.modelID);
      if (provider && id) out.push({ id: `${provider}/${id}`, label: str(p?.name) || id });
    }
    return out;
  }

  /** The user's top-level opencode sessions in a folder (or below it), newest first; Yuri's own are left out. */
  async listSessions(o: { directory: string; search?: string; limit?: number }): Promise<{ id: string; title: string; directory: string; created: number; updated: number }[]> {
    const c = await this.client();
    const res: any = await c.session.list({ limit: o.limit ?? 200, order: 'desc', parentID: null, archived: false, ...(o.search ? { search: o.search } : {}) }).catch(() => null);
    const root = o.directory.replace(/\/+$/, '');
    const out: { id: string; title: string; directory: string; created: number; updated: number }[] = [];
    for (const s of Array.isArray(res?.data) ? res.data : []) {
      if (!isObj(s) || !SESSION_ID_RE.test(str(s.id)) || s.parentID || isObj(s.metadata?.yuri)) continue;
      const dir = str(s.location?.directory ?? s.directory);
      if (dir !== root && !dir.startsWith(`${root}/`)) continue;
      out.push({ id: s.id, title: str(s.title), directory: dir, created: Number(s.time?.created) || 0, updated: Number(s.time?.updated ?? s.time?.created) || 0 });
    }
    return out;
  }

  /** A session's messages, raw (usage is summed from them by the caller). */
  async rawMessages(resumeId: string): Promise<unknown[]> {
    const c = await this.client();
    const res: any = await c.message.list({ sessionID: resumeId, limit: 1000, order: 'desc' }).catch(() => null);
    return Array.isArray(res?.data) ? res.data : [];
  }

  /** The opencode sessions the IDE owns (opencode id → IDE session id). */
  owns(map: ReadonlyMap<string, string>): void { this.owned = new Map(map); }
  ownedIds(): ReadonlySet<string> { return new Set(this.owned.keys()); }
  /** The IDE session that owns an opencode session id (agent control from opencode's client MCP). */
  ideSessionFor(nativeId: string): string | null { return this.owned.get(nativeId) ?? null; }

  async replyPermission(nativeId: string, reply: 'once' | 'always' | 'reject'): Promise<boolean> {
    const sessionID = this.nativeSession.get(nativeId);
    if (!sessionID) return false;
    try {
      const c = await this.client();
      await c.permission.reply({ sessionID, requestID: nativeId, decision: reply });
      this.nativeSession.delete(nativeId);
      return true;
    } catch { return false; }
  }

  async replyForm(nativeId: string, answer: unknown): Promise<boolean> {
    const sessionID = this.nativeSession.get(nativeId);
    if (!sessionID) return false;
    try {
      const c = await this.client();
      await c.session.form.reply({ sessionID, formID: nativeId, answer });
      this.nativeSession.delete(nativeId);
      return true;
    } catch { return false; }
  }

  /** Subscribe to the service's event stream; resubscribe with backoff when it drops or the service is down. */
  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    void this.loop();
  }

  stop(): void { this.stopped = true; this.abort?.abort(); }

  private async loop(): Promise<void> {
    let delay = 2_000;
    while (!this.stopped) {
      try {
        const c = await this.d.connect().catch(() => null);
        this.setAvailable(!!c);
        if (c) {
          this.abort = new AbortController();
          const it = c.event.subscribe({ signal: this.abort.signal })[Symbol.asyncIterator]();
          delay = 2_000;
          for (;;) {
            const { value, done } = await it.next();
            if (done || this.stopped) break;
            this.dispatch(value);
          }
        }
      } catch { /* stream ended or service went away: retry below */ }
      if (this.stopped) return;
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 2, 30_000);
    }
  }

  /** One service event. Only sessions the IDE owns are handled. Never throws. */
  dispatch(ev: any): void {
    try {
      const type = str(ev?.type);
      const data = isObj(ev?.data) ? ev.data : {};
      const ocId = str(data.sessionID);
      const ideId = this.owned.get(ocId);
      if (!ideId) return;
      const at = Number(ev?.created) || this.now();
      if (type === 'session.text.delta' || type === 'session.reasoning.delta') {
        const key = `${str(data.assistantMessageID)}:${type === 'session.text.delta' ? 't' : 'r'}${Number(data.ordinal) || 0}`;
        const text = (this.text.get(key) ?? '') + str(data.delta);
        this.text.set(key, text);
        this.d.emit({ event: 'chat', sessionId: ideId, items: [{ kind: type === 'session.text.delta' ? 'assistant' : 'thinking', id: key, text, partial: true, at }] });
      } else if (type === 'session.tool.called') {
        this.d.emit({ event: 'chat', sessionId: ideId, items: [{ kind: 'tool', id: str(data.id), tool: str(data.tool ?? data.name), input: data.input, text: str(data.input?.command ?? data.input?.filePath ?? ''), at }] });
      } else if (type === 'session.tool.success' || type === 'session.tool.failed') {
        this.d.emit({ event: 'chat', sessionId: ideId, items: [{ kind: 'tool_result', id: `${str(data.id)}:result`, tool: str(data.id), output: textOf(data.content) || str(data.error), at }] });
      } else if (type.startsWith('session.execution.') && type !== 'session.execution.started') {
        for (const k of [...this.text.keys()]) this.text.delete(k);
        // A failed turn (no credential, provider down…) would otherwise end silently: show opencode's own message.
        const err = type === 'session.execution.failed' && isObj(data.error) ? data.error : null;
        if (err) {
          const status = Number(err.status) || null;
          const text = `opencode: ${str(err.message).slice(0, 500) || str(err.type) || 'the turn failed'}${status ? ` (${status})` : ''}`;
          this.d.emit({ event: 'chat', sessionId: ideId, items: [{ kind: 'error', id: `oc-error:${str(ev?.id) || at}`, text, at, ...(err.type === 'provider.auth' || status === 401 ? { signIn: true } : {}) }] });
        }
        this.d.emit({ event: 'opencode_turn_end', sessionId: ideId });
      } else if (type === 'permission.asked') {
        const nativeId = str(data.id);
        if (!nativeId) return;
        this.nativeSession.set(nativeId, ocId);
        const target = Array.isArray(data.resources) ? str(data.resources[0]) : '';
        this.d.emit({ event: 'opencode_permission', sessionId: ideId, nativeId, title: `${str(data.action)}${target ? `: ${target}` : ''}`, detail: target, input: data.metadata ?? data.resources });
      } else if (type === 'form.created') {
        const form = isObj(data.form) ? data.form : data;
        const nativeId = str(form.id);
        if (!nativeId) return;
        this.nativeSession.set(nativeId, ocId);
        this.d.emit({ event: 'opencode_form', sessionId: ideId, nativeId, title: str(form.title) || 'opencode has a question', questions: form.questions ?? form.fields ?? form });
      }
    } catch { /* a malformed event must not stop the stream */ }
  }

  private setAvailable(v: boolean): void {
    if (this.lastAvailable === v) return;
    this.lastAvailable = v;
    this.d.emit({ event: 'opencode_available', available: v });
  }
}

/** The opencode terminal view: the user's own `opencode` TUI on the same session of their service. */
export function opencodeAdapter(): IdeAdapter {
  return {
    id: 'opencode',
    displayName: 'opencode',
    features: { chat: true, terminal: true, resume: true, history: true, models: true, permissionModes: false, teamRoles: false },
    buildLaunchSpec({ resumeId }) {
      if (!resumeId || !SESSION_ID_RE.test(resumeId)) throw new Error('An opencode session id is required');
      return { ...loginShellLaunch('opencode', ['-s', resumeId]), env: {} };
    },
  };
}
