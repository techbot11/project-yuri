// DaemonAgentWatch: the daemon's half of the notch's agent watching. It owns one WatchEngine
// (Claude Code / agy / Hermes hooks over the hook socket) and also feeds it the user's OpenCode
// sessions, read from their own v2 background service by OpencodeWatch (no plugin, no socket).
// Approvals ride the existing permission_* channel under `aw-` ids; questions use agent_question*.
import { homedir } from 'node:os'
import {
  AgentNotchBusy,
  WatchEngine,
  loadNotchSettings,
  opencodeOldPlugins,
  watchNotchSettings,
  type AgentEvent,
  type Decision,
  type InstallPlan,
  type ResolvedHow,
  type WatchedAgent,
  type WatchedRequest,
  type WatchOptions,
} from '@yuri/agent-watch/node'
import { isWatchedAgent, type NotchSession, type NotchSettings } from '@yuri/agent-watch'
import type { activityLog } from '../activity-log'
import type { PermissionReply, PermissionRequest } from '../brain/permissions'
import { answersFromQuestionReply, formToQuestionRequest, type YuriForm } from '../brain/forms'
import type { OpencodeWatch, WatchSessionEvent } from './opencode-watch'
import type { AwarenessEventInput } from '@yuri/memory-engine'
import { AgentForward } from '../awareness/agent-forward'

export type WatchedPermissionRequest = PermissionRequest & { who: string; watched: true }
export type WatchedQuestionMessage = WatchedRequest & { who: string }
export type WatchStatus = Awaited<ReturnType<WatchEngine['status']>>

const WHO: Record<WatchedAgent, string> = { claude: 'Claude Code', opencode: 'OpenCode', antigravity: 'Antigravity', hermes: 'Hermes' }

/** The agent an `agent_watch_install|remove|plan` message names, or null (unknown agents are ignored). */
export function watchMessageAgent(payload: unknown): WatchedAgent | null {
  const p = payload as { type?: unknown; agent?: unknown } | null
  if (!p || (p.type !== 'agent_watch_install' && p.type !== 'agent_watch_remove' && p.type !== 'agent_watch_plan')) return null
  return isWatchedAgent(p.agent) ? p.agent : null
}

export function isWatchedId(id: string): boolean {
  return id.startsWith('aw-')
}

export function watchedToPermissionRequest(r: WatchedRequest): WatchedPermissionRequest {
  const text = r.detail ?? r.title
  return {
    id: r.id,
    sessionId: r.sessionId,
    directory: r.cwd ?? '',
    kind: 'agent',
    patterns: [text],
    always: r.canAlways ? [text] : [],
    ...(r.detail !== undefined ? { target: r.detail } : {}),
    action: `wants to use ${r.title}`,
    askedAt: r.askedAt,
    who: WHO[r.agent],
    watched: true,
  }
}

export function watchedToQuestionMessage(r: WatchedRequest): WatchedQuestionMessage {
  return { ...r, who: WHO[r.agent] }
}

/** The slice of OpencodeWatch this needs (tests inject a fake). */
export type UserOpencode = Pick<OpencodeWatch,
  'onPermission' | 'onForm' | 'onSession' | 'onState' | 'onGone' | 'start' | 'stop' | 'state' | 'version' | 'replyPermission' | 'replyForm'>

export interface DaemonAgentWatchDeps {
  broadcast(m: Record<string, unknown>): void
  record: typeof activityLog.record
  update: typeof activityLog.update
  /** Read-only sqlite opener for the agy / Hermes adapters. */
  openDb(path: string): unknown
  settingsPath?: string
  home?: string
  socketPath?: string
  /** The user's own OpenCode v2 service. Watched only while `watch.opencode` (and the notch) is on. */
  opencode?: UserOpencode
  /** The OpenCode row's state changed (the settings view re-reads agent_watch_status). */
  onStatusChange?(): void
  /** While the hook socket is held by another app, how often to try the bind again (default 30 s). */
  bindRetryMs?: number
  /** Agent detection (`<agent> --version`); tests pass a fake so no real CLI runs. */
  run?: WatchOptions['run']
  /** Ambient awareness: notable session moments (started / error / stalled / finished / asked)
   *  are forwarded as `agent` rows through awareness/agent-forward.ts. Optional: without it
   *  the notch works exactly as before. */
  awareness?: { record(e: AwarenessEventInput): void }
}

const SESSIONS_DEBOUNCE_MS = 150
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)
/** Run events → the row's state; anything else on a session only resolves cards (below). */
const RUN_STATE: Record<string, 'working' | 'idle'> = {
  'session.created': 'idle',
  'session.execution.started': 'working',
  'session.execution.succeeded': 'idle',
  'session.execution.failed': 'idle',
  'session.execution.interrupted': 'idle',
}

/** The OpenCode settings row's one line, from the watch on the user's service. */
export function opencodeRowNote(state: ReturnType<UserOpencode['state']>, version: string | null): string {
  if (state === 'not_running') return "OpenCode isn't running"
  if (state === 'unsupported') return `OpenCode${version ? ` ${version}` : ''} isn't fully supported yet — update Yuri`
  return 'Sessions started with --standalone are not shown'
}

export class DaemonAgentWatch {
  private readonly engine: WatchEngine
  private readonly home: string
  private readonly opencode: UserOpencode | null
  private settings: NotchSettings | null = null
  private running = false
  private bound = false
  private bindTimer: ReturnType<typeof setInterval> | null = null
  private stopWatching: (() => void) | null = null
  private chain: Promise<void> = Promise.resolve()
  private sessionsTimer: ReturnType<typeof setTimeout> | null = null
  private readonly errorCauses = new Set<string>()
  private readonly dbs = new Map<string, { close?(): void } | null>()
  /** Requests an answer was sent for: an `expired` after that means the agent never got it. */
  private readonly answered = new Set<string>()
  private readonly unsubs: Array<() => void> = []
  /** The watch on the user's service is running (it is only while OpenCode watching is on). */
  private opencodeStarted = false
  private attached: { perm: (req: PermissionRequest) => void; form: (f: YuriForm) => void; ev: (e: WatchSessionEvent) => void; state: () => void; gone: (id: string) => void } | null = null

  constructor(private readonly deps: DaemonAgentWatchDeps) {
    this.home = deps.home ?? homedir()
    this.opencode = deps.opencode ?? null
    this.engine = new WatchEngine({
      home: this.home,
      ...(deps.socketPath ? { socketPath: deps.socketPath } : {}),
      openDb: (p) => this.db(p),
      ...(deps.run ? { run: deps.run } : {}),
    })
    this.unsubs.push(
      this.engine.on('request', (r) => this.onRequest(r)),
      this.engine.on('resolved', (id, how) => this.onResolved(id, how)),
      this.engine.on('sessions', () => this.scheduleSessions()),
    )
  }

  // ---- lifecycle ----

  async start(): Promise<void> {
    // Attached before it starts (apply() starts it when OpenCode watching is on), so the first
    // events of the user's service are not lost.
    this.attachOpencode()
    try {
      const s = loadNotchSettings(this.deps.settingsPath)
      await this.queue(s)
      // The applied settings are the baseline: a change written between that load and the watch is not missed.
      this.stopWatching = watchNotchSettings((next) => { void this.queue(next) }, this.deps.settingsPath, undefined, s)
    } catch (err) {
      this.fail('start', err)
    }
  }

  async stop(): Promise<void> {
    this.stopWatching?.()
    this.stopWatching = null
    this.detachOpencode()
    await this.chain.catch(() => {})
    await this.halt()
    if (this.sessionsTimer) clearTimeout(this.sessionsTimer)
    this.sessionsTimer = null
    for (const u of this.unsubs.splice(0)) u()
    for (const db of this.dbs.values()) { try { db?.close?.() } catch { /* already closed */ } }
    this.dbs.clear()
  }

  private queue(next: NotchSettings): Promise<void> {
    this.chain = this.chain.then(() => this.apply(next)).catch((err) => this.fail('apply', err))
    return this.chain
  }

  private async apply(next: NotchSettings): Promise<void> {
    this.settings = next
    try {
      await this.applyEngine(next)
    } finally {
      this.syncOpencode()
    }
  }

  private async applyEngine(next: NotchSettings): Promise<void> {
    const want = next.enabled && (next.watch.claude || next.watch.opencode || next.watch.antigravity || next.watch.hermes)
    if (!want) {
      if (this.running) await this.halt()
      return
    }
    if (this.running) {
      this.engine.update(next)
      return
    }
    this.running = true
    try {
      await this.engine.start(next)
      this.bound = true
      this.errorCauses.clear()
    } catch (err) {
      // The engine keeps its settings, so the OpenCode service path still works without a
      // socket; only the hook-based agents are unavailable.
      this.fail(err instanceof AgentNotchBusy ? 'busy' : 'start', err)
      this.scheduleBindRetry()
    }
  }

  /** The other app may let go of the socket later; keep trying without repeating the error record. */
  private scheduleBindRetry(): void {
    if (this.bindTimer) return
    this.bindTimer = setInterval(() => { void this.queueRetry() }, this.deps.bindRetryMs ?? 30_000)
    this.bindTimer.unref?.()
  }

  private clearBindRetry(): void {
    if (this.bindTimer) clearInterval(this.bindTimer)
    this.bindTimer = null
  }

  private queueRetry(): Promise<void> {
    this.chain = this.chain.then(async () => {
      const s = this.settings
      if (!this.running || this.bound || !s) { this.clearBindRetry(); return }
      try {
        await this.engine.start(s)
        this.bound = true
        this.errorCauses.clear()
        this.clearBindRetry()
      } catch (err) {
        this.fail(err instanceof AgentNotchBusy ? 'busy' : 'start', err)
      }
    }).catch(() => {})
    return this.chain
  }

  private async halt(): Promise<void> {
    if (!this.running) return
    this.running = false
    this.bound = false
    this.clearBindRetry()
    this.errorCauses.clear()
    // engine.stop() emits the expired resolutions; onResolved still needs `answered` for them.
    try { await this.engine.stop() } catch (err) { this.fail('stop', err) }
    this.answered.clear()
    this.deps.broadcast({ type: 'agent_sessions_state', sessions: [] })
  }

  /** One activity record per cause, never a throw; a settings tick does not repeat it. */
  private fail(cause: string, err: unknown): void {
    if (this.errorCauses.has(cause)) return
    this.errorCauses.add(cause)
    const detail = err instanceof AgentNotchBusy
      ? 'Another app is already watching your agents.'
      : err instanceof Error ? err.message : String(err)
    try {
      this.deps.record({ kind: 'error', status: 'failed', title: 'agent watch · unavailable', detail })
    } catch { /* logging must not throw */ }
  }

  // ---- UI-facing operations ----

  reply(id: string, reply: PermissionReply): boolean {
    this.answered.add(id)
    const ok = this.engine.answer(id, { reply })
    if (!ok) this.answered.delete(id)
    return ok
  }

  answerQuestion(id: string, answers: Record<string, string>): boolean {
    this.answered.add(id)
    const ok = this.engine.answer(id, { answers })
    if (!ok) this.answered.delete(id)
    return ok
  }

  release(id: string): boolean {
    return this.engine.answer(id, { release: true })
  }

  plan(agent: WatchedAgent): InstallPlan { return this.engine.plan(agent) }

  install(agent: WatchedAgent): void { this.change('install', agent, () => this.engine.install(agent)) }
  remove(agent: WatchedAgent): void { this.change('remove', agent, () => this.engine.remove(agent)) }

  private change(what: string, agent: WatchedAgent, fn: () => void): void {
    try { fn() } catch (err) {
      try {
        this.deps.record({ kind: 'error', status: 'failed', title: 'agent watch · unavailable', detail: `Could not ${what} the ${WHO[agent]} hook: ${err instanceof Error ? err.message : String(err)}` })
      } catch { /* logging must not throw */ }
    }
  }

  /** The synchronous part of a snapshot (the join message list is built synchronously). */
  current(): { sessions: NotchSession[]; requests: WatchedPermissionRequest[]; questions: WatchedQuestionMessage[] } {
    const pending = this.running ? this.engine.pending() : []
    return {
      sessions: this.running ? this.allSessions() : [],
      requests: pending.filter((r) => r.kind === 'approval').map(watchedToPermissionRequest),
      questions: pending.filter((r) => r.kind === 'question').map(watchedToQuestionMessage),
    }
  }

  async snapshot(): Promise<{ sessions: NotchSession[]; requests: WatchedPermissionRequest[]; questions: WatchedQuestionMessage[]; status: WatchStatus }> {
    return { ...this.current(), status: await this.engine.status() }
  }

  /** The notch settings last read from notch.json (null before the first read). */
  currentSettings(): NotchSettings | null { return this.settings }

  /** The engine's install status, with OpenCode's taken from the watch on the user's service. */
  async status(): Promise<WatchStatus> {
    const st = await this.engine.status()
    const w = this.opencode
    if (w) {
      const state = w.state()
      let oldPlugin = false
      try { oldPlugin = opencodeOldPlugins(this.home).length > 0 } catch { /* unreadable: nothing offered */ }
      st.opencode = { ...st.opencode, installed: state === 'up' ? 'built-in' : state, note: opencodeRowNote(state, w.version()), oldPlugin }
    }
    return st
  }

  /** Newest pending request; `kind` narrows it (voice approval only ever wants approvals). */
  newestPending(kind?: WatchedRequest['kind']): WatchedRequest | null {
    const p = this.engine.pending().filter((r) => !kind || r.kind === kind)
    return p.length ? p.reduce((a, b) => (b.askedAt >= a.askedAt ? b : a)) : null
  }

  // ---- engine events ----

  /** Awareness forwarding (agent-forward.ts): the last snapshot it saw, and its per-session memory. */
  private readonly forward = new AgentForward()
  private lastSessions: NotchSession[] = []
  /** Yuri IDE's sessions (ide/rows.ts). The user's own opencode row for the same session yields to it. */
  private externalRows: NotchSession[] = []

  setExternalRows(_source: 'ide', rows: NotchSession[]): void {
    this.externalRows = rows
    this.scheduleSessions()
  }

  private allSessions(): NotchSession[] {
    const ide = new Set(this.externalRows.map((r) => r.sessionId).filter(Boolean))
    return [...this.engine.sessions().filter((s) => !(s.agent === 'opencode' && s.sessionId && ide.has(s.sessionId))), ...this.externalRows]
  }

  /** A row the awareness store could not take is dropped — awareness never breaks the notch. */
  private forwardRows(rows: AwarenessEventInput[]): void {
    const store = this.deps.awareness
    if (!store) return
    for (const row of rows) {
      try { store.record(row) } catch (err) { this.fail('awareness', err) }
    }
  }

  private onRequest(r: WatchedRequest): void {
    this.forwardRows([this.forward.request(r, Date.now())])
    const who = WHO[r.agent]
    if (r.kind === 'approval') this.deps.broadcast({ type: 'permission_request', request: watchedToPermissionRequest(r) })
    else {
      this.questionIds.add(r.id)
      this.deps.broadcast({ type: 'agent_question', request: watchedToQuestionMessage(r) })
    }
    this.deps.record({
      kind: 'system', status: 'running', title: 'approval needed', refId: `perm-${r.id}`,
      detail: `${who} ${r.kind === 'approval' ? `wants to use ${r.title}` : 'asks a question'}${r.detail ? `: ${r.detail.slice(0, 120)}` : ''}`,
      debug: { facts: { agent: r.agent, request: r.id, session: r.sessionId, directory: r.cwd ?? '' } },
    })
  }

  private onResolved(id: string, how: ResolvedHow): void {
    const wasQuestion = this.questionIds.delete(id)
    if (wasQuestion) this.deps.broadcast({ type: 'agent_question_resolved', id })
    else this.deps.broadcast({ type: 'permission_resolved', id, reply: how })
    const sent = this.answered.delete(id)
    const failed = how === 'reject' || (how === 'expired' && sent)
    this.deps.update(`perm-${id}`, {
      status: failed ? 'failed' : how === 'expired' ? 'info' : 'ok',
      detail: how === 'reject' ? 'Denied'
        : how === 'always' ? 'Allowed (always, for this pattern)'
        : how === 'once' ? 'Allowed once'
        : how === 'answered' ? 'Answered'
        : sent ? 'Could not send the answer' : 'No longer waiting',
    })
  }

  private readonly questionIds = new Set<string>()

  private scheduleSessions(): void {
    if (this.sessionsTimer) return
    this.sessionsTimer = setTimeout(() => {
      this.sessionsTimer = null
      if (!this.running) return
      const sessions = this.allSessions()
      this.deps.broadcast({ type: 'agent_sessions_state', sessions })
      // Same debounce as the broadcast: the diff sees settled snapshots, not every hook event.
      this.forwardRows(this.forward.diff(this.lastSessions, sessions, Date.now()))
      this.lastSessions = sessions
    }, SESSIONS_DEBOUNCE_MS)
    this.sessionsTimer.unref?.()
  }

  // ---- the user's OpenCode v2 service ----

  private attachOpencode(): void {
    const w = this.opencode
    if (!w || this.attached) return
    const perm = (req: PermissionRequest) => this.servicePermission(req)
    const form = (f: YuriForm) => this.serviceForm(f)
    const ev = (e: WatchSessionEvent) => this.serviceEvent(e)
    const state = () => { try { this.deps.onStatusChange?.() } catch { /* a listener must not break the watch */ } }
    w.onPermission = perm
    w.onForm = form
    w.onSession = ev
    // A restarted or vanished service forgot the request: the card can no longer be answered.
    const gone = (nativeId: string) => this.resolveNative(nativeId)
    w.onState = state
    w.onGone = gone
    this.attached = { perm, form, ev, state, gone }
  }

  /**
   * The watch flag is the consent to connect at all: while OpenCode watching (or the whole notch) is
   * off, nothing is discovered or subscribed on the user's service. Turned off, its cards and rows go.
   */
  private syncOpencode(): void {
    const w = this.opencode
    if (!w || !this.attached) return
    const want = this.opencodeOn()
    if (want && !this.opencodeStarted) {
      this.opencodeStarted = true
      try { w.start() } catch (err) { this.fail('opencode', err) }
    } else if (!want && this.opencodeStarted) {
      this.opencodeStarted = false
      try { w.stop() } catch { /* already stopped */ }
      this.engine.forget('opencode')
    }
  }

  private detachOpencode(): void {
    const w = this.opencode
    const a = this.attached
    if (!w || !a) return
    this.opencodeStarted = false
    try { w.stop() } catch { /* already stopped */ }
    if (w.onPermission === a.perm) w.onPermission = null
    if (w.onForm === a.form) w.onForm = null
    if (w.onSession === a.ev) w.onSession = null
    if (w.onState === a.state) w.onState = null
    if (w.onGone === a.gone) w.onGone = null
    this.attached = null
  }

  /** The watch flag is the consent; there is nothing to install for OpenCode v2. */
  private opencodeOn(): boolean {
    const s = this.settings
    return this.running && !!s && s.enabled && s.watch.opencode
  }

  private servicePermission(req: PermissionRequest): void {
    try {
      if (!this.opencodeOn()) return
      const w = this.opencode!
      const detail = req.patterns.join(' ') || req.target
      const ev: AgentEvent = {
        kind: 'approval', sessionId: req.sessionId, ...(req.directory ? { cwd: req.directory } : {}),
        at: req.askedAt, title: req.kind, ...(detail ? { detail } : {}),
        canAnswer: true, canAlways: req.always.length > 0, nativeId: req.id, raw: req,
      }
      this.engine.external('opencode', ev, async (d: Decision) => ('reply' in d ? w.replyPermission(req.sessionId, req.id, d.reply) : false))
    } catch (err) {
      console.error('[YURI:agent-watch] OpenCode permission failed:', err)
    }
  }

  private serviceForm(f: YuriForm): void {
    try {
      if (!this.opencodeOn()) return
      const w = this.opencode!
      // The same question keys as Yuri's own form cards: unique per form, mapped back to field names.
      const { questions } = formToQuestionRequest(f)
      const ev: AgentEvent = { kind: 'question', sessionId: f.sessionId, ...(f.directory ? { cwd: f.directory } : {}), at: Date.now(), questions, nativeId: f.id, raw: f }
      this.engine.external('opencode', ev, async (d: Decision) => {
        if (!('answers' in d)) return false
        const answers = answersFromQuestionReply(f, d.answers)
        return Object.keys(answers).length > 0 ? w.replyForm(f, answers) : false
      })
    } catch (err) {
      console.error('[YURI:agent-watch] OpenCode form failed:', err)
    }
  }

  private serviceEvent(e: WatchSessionEvent): void {
    try {
      if (!this.opencodeOn()) return
      const d = isObj(e.data) ? e.data : {}
      const nativeId = e.type === 'permission.replied' ? str(d.requestID)
        : e.type === 'form.replied' || e.type === 'form.cancelled' ? str(d.id) : undefined
      if (nativeId) {
        this.resolveNative(nativeId)
        return
      }
      const state = RUN_STATE[e.type]
      if (!state) return
      const m = d.model
      const model = isObj(m) && str(m.id) ? (str(m.providerID) ? `${m.providerID}/${m.id}` : String(m.id)) : undefined
      this.engine.external('opencode', {
        kind: 'session', sessionId: e.sessionId, ...(e.directory ? { cwd: e.directory } : {}), state, at: Date.now(), ...(model ? { model } : {}),
      }, async () => false)
    } catch (err) {
      console.error('[YURI:agent-watch] OpenCode event failed:', err)
    }
  }

  private resolveNative(nativeId: string): void {
    try {
      if (this.running) this.engine.external('opencode', { kind: 'resolved', nativeId }, async () => false)
    } catch (err) {
      console.error('[YURI:agent-watch] OpenCode resolve failed:', err)
    }
  }

  private db(p: string): unknown {
    if (this.dbs.get(p)) return this.dbs.get(p)
    const db = this.deps.openDb(p) as { close?(): void } | null
    if (db) this.dbs.set(p, db)
    return db ?? null
  }
}
