// OpencodeWatch: the notch on the user's OWN opencode v2 background service. Events are per
// process (spike S1, caveat 2): Yuri's server never sees the user's sessions, so this second
// client attaches to the user's service, found through its registration file, and NEVER starts it.
// It feeds DaemonAgentWatch (session rows, `aw-` approval cards, forms as agent questions), lets the
// notch send into a user session, and serves Recent and transcripts from the API instead of SQL.
// The database is shared, so Yuri's own sessions (metadata.yuri.owner, and children of her root)
// are left out of everything here.
import { OpenCode } from '@opencode/client'
import { Service } from '@opencode/client/service'
import { opencodeV2Entries, type OpencodeHistory, type TranscriptEntry } from '@yuri/agent-watch/node'
import type { OpenCodeClient } from '../brain/opencode-client'
import { formReplyBody, toYuriForm, type YuriForm } from '../brain/forms'
import { toPermissionRequest, type PermissionReply, type PermissionRequest } from '../brain/permissions'
import { eventSessionId } from '../brain/session-activity'

export interface WatchEndpoint { url: string; headers: Record<string, string>; version: string }
export interface OpencodeWatchDeps {
  /** The user's running service, or null. Must never start one. */
  discover: () => Promise<WatchEndpoint | null>
  make: (url: string, headers: Record<string, string>) => OpenCodeClient
  /**
   * How often to look again while the service is down (default 10 s). It is also the grace after a
   * lost stream: cards are dropped when the next look finds no service.
   */
  pollMs?: number
  /** A stream counts as up after its first event or this long open (default 2 s): a stale registration must not flap the row. */
  upAfterMs?: number
  /** How soon a card whose session could not be looked up is asked about again (default 2 s). */
  retryMs?: number
}
export type WatchState = 'up' | 'not_running' | 'unsupported'
export interface WatchSessionEvent { type: string; sessionId: string; directory: string; data: unknown }

const isObj = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v)
const major = (v: string): number => Number.parseInt(v, 10)
/** A session's parents are looked up this deep (Yuri's sessions are her root's children or grandchildren). */
const MAX_DEPTH = 5
const MAX_CACHE = 1000
/** A card whose owner stays unknown is asked about this many more times; the next catch-up list has it too. */
const MAX_RETRIES = 5
/** Discovers in a row that find no service before its cards are dropped (a slow restart keeps them). */
const MISSES_TO_DROP = 2
/** Session-scoped events the notch uses; deltas and the rest are dropped before any ownership lookup. */
const FORWARD = new Set([
  'session.created', 'session.execution.started', 'session.execution.succeeded', 'session.execution.failed',
  'session.execution.interrupted', 'permission.replied', 'form.replied', 'form.cancelled',
])

export function isYuriSession(s: { metadata?: unknown }): boolean {
  const y = isObj(s) && isObj(s.metadata) ? s.metadata.yuri : undefined
  return isObj(y) && y.owner === 'yuri'
}

const modelName = (m: unknown): string | undefined =>
  isObj(m) && typeof m.id === 'string' && m.id ? (typeof m.providerID === 'string' && m.providerID ? `${m.providerID}/${m.id}` : m.id) : undefined

export class OpencodeWatch implements OpencodeHistory {
  onPermission: ((r: PermissionRequest) => void) | null = null
  onForm: ((f: YuriForm) => void) | null = null
  onSession: ((e: WatchSessionEvent) => void) | null = null
  /** state() or version() changed (the notch's OpenCode row is redrawn). */
  onState: (() => void) | null = null
  /** A permission or form handed on earlier is no longer pending on the service (restarted, or gone). */
  onGone: ((nativeId: string) => void) | null = null

  private client: OpenCodeClient | null = null
  private endpoint: WatchEndpoint | null = null
  private unsupported = false
  /** The current stream has proven itself (first event, or open upAfterMs). */
  private live = false
  private liveTimer: ReturnType<typeof setTimeout> | null = null
  private running = false
  /** Bumped by every start(): a loop left over from before a stop() sees it is stale and ends. */
  private gen = 0
  private misses = 0
  private abort: AbortController | null = null
  private napTimer: ReturnType<typeof setTimeout> | null = null
  private wakeNap: (() => void) | null = null
  /**
   * Session id → whether it is Yuri's; a lookup in flight is shared, so events keep their order.
   * Only answers are kept: a lookup that resolves to null (unknown) removes itself.
   */
  private readonly own = new Map<string, Promise<boolean | null>>()
  /** Cards whose session could not be looked up yet, by native id, waiting to be asked about again. */
  private readonly retries = new Map<string, ReturnType<typeof setTimeout>>()
  /** Directories seen in events or listings: permission and form lists are per location. */
  private readonly dirs = new Set<string>()
  /** Permission and form ids handed on and not yet answered, with their location (lists are per location). */
  private readonly delivered = new Map<string, { kind: 'permission' | 'form'; directory: string }>()

  constructor(private readonly deps: OpencodeWatchDeps) {}

  start(): void {
    if (this.running) return
    this.running = true
    this.misses = 0
    void this.loop(++this.gen)
  }

  /** Stops watching. The cards it handed on are the caller's to drop; a later start() hands on what is still pending. */
  stop(): void {
    this.running = false
    this.abort?.abort()
    this.abort = null
    if (this.napTimer) clearTimeout(this.napTimer)
    this.wakeNap?.()
    this.setClient(null)
    this.delivered.clear()
  }

  state(): WatchState {
    if (!this.client || !this.live) return 'not_running'
    return this.unsupported ? 'unsupported' : 'up'
  }

  version(): string | null {
    return this.state() === 'not_running' ? null : this.endpoint?.version ?? null
  }

  // ---- answers and sends ----

  /** opencode sessions Yuri IDE owns: their permissions and forms are the IDE's to raise, not the notch's. */
  private skipped: ReadonlySet<string> = new Set()
  skipSessions(ids: ReadonlySet<string>): void { this.skipped = new Set(ids) }

  async replyPermission(sessionId: string, requestId: string, reply: PermissionReply): Promise<boolean> {
    const c = this.client
    if (!c) return false
    try {
      await c.permission.reply({ sessionID: sessionId, requestID: requestId, decision: reply })
      return true
    } catch {
      return false
    }
  }

  async replyForm(form: YuriForm, answers: Record<string, string | string[]>): Promise<boolean> {
    const c = this.client
    if (!c) return false
    try {
      const { answer } = formReplyBody(form, answers)
      await c.session.form.reply({ sessionID: form.sessionId, formID: form.id, answer })
      return true
    } catch {
      return false
    }
  }

  async prompt(sessionId: string, text: string): Promise<boolean> {
    const c = this.client
    if (!c) return false
    try {
      await c.session.prompt({ sessionID: sessionId, text })
      return true
    } catch {
      return false
    }
  }

  // ---- history (Recent, transcripts) ----

  async listSessions(o: { search?: string; limit: number }): Promise<Array<{ id: string; title: string; directory: string; updated: number; model?: string }>> {
    const c = this.client
    if (!c) return []
    // Roots only (Yuri's thinks and jobs are children of her root), newest first, not archived.
    const res: any = await c.session.list({ limit: o.limit, order: 'desc', parentID: null, archived: false, ...(o.search ? { search: o.search } : {}) }).catch(() => null)
    if (!res) return []
    if (!Array.isArray(res.data)) { this.degrade('session.list'); return [] }
    const out: Array<{ id: string; title: string; directory: string; updated: number; model?: string }> = []
    for (const s of res.data) {
      if (!isObj(s) || typeof s.id !== 'string' || s.parentID || isYuriSession(s)) continue
      const model = modelName(s.model)
      out.push({
        id: s.id,
        title: typeof s.title === 'string' ? s.title : '',
        directory: typeof s.location?.directory === 'string' ? s.location.directory : '',
        updated: Number(s.time?.updated ?? s.time?.created ?? 0),
        ...(model ? { model } : {}),
      })
    }
    return out
  }

  async messages(sessionId: string, limit: number): Promise<TranscriptEntry[]> {
    const c = this.client
    if (!c) return []
    // The database is shared: Yuri's own transcripts never show as the user's, nor one not known to be theirs.
    if ((await this.isYuris(sessionId)) !== false) return []
    const res: any = await c.message.list({ sessionID: sessionId, limit, order: 'desc' }).catch(() => null)
    if (!res) return []
    if (!Array.isArray(res.data)) { this.degrade('message.list'); return [] }
    return opencodeV2Entries(res.data).slice(-limit)
  }

  // ---- discovery and the event stream ----

  private async loop(gen: number): Promise<void> {
    const alive = () => this.running && this.gen === gen
    while (alive()) {
      const ep = await this.deps.discover().catch(() => null)
      if (!alive()) return
      if (!ep) {
        this.setClient(null)
        // Past the grace (a lost stream, then two polls in a row with no service): nothing it asked
        // can be answered. One miss alone is often a restart still coming up, and dropping then would
        // show every card again under a new id once it is back.
        if (++this.misses >= MISSES_TO_DROP) this.dropAll()
        await this.nap()
        continue
      }
      this.misses = 0
      // A restarted service has a new port and password: always build the client from this answer.
      const client = this.deps.make(ep.url, ep.headers)
      if (ep.version !== this.endpoint?.version) this.unsupported = false
      this.endpoint = ep
      this.setClient(client)
      const abort = (this.abort = new AbortController())
      this.liveTimer = setTimeout(() => this.goLive(client), this.deps.upAfterMs ?? 2000)
      this.liveTimer.unref?.()
      try {
        const it = client.event.subscribe({ signal: abort.signal })[Symbol.asyncIterator]()
        const first = it.next() // opens the stream before the catch-up lists are read
        void this.reconcile(client).catch((err) => {
          console.warn('[YURI:agent-watch] OpenCode catch-up failed:', err instanceof Error ? err.message : String(err))
          this.degrade('reconcile')
        })
        for (let r = await first; !r.done && alive(); r = await it.next()) {
          this.goLive(client)
          this.dispatch(r.value, client)
        }
      } catch (err) {
        // Once per state change: a stale registration that never comes up stays quiet.
        if (alive() && this.live) console.warn('[YURI:agent-watch] OpenCode service stream lost:', err instanceof Error ? err.message : String(err))
      }
      if (!alive()) return
      // Ended or failed: the service may be gone or restarted elsewhere, so it is discovered again.
      this.setClient(null)
      await this.nap()
    }
  }

  private nap(): Promise<void> {
    return new Promise((resolve) => {
      this.wakeNap = resolve
      this.napTimer = setTimeout(resolve, this.deps.pollMs ?? 10_000)
      this.napTimer.unref?.()
    })
  }

  private setClient(c: OpenCodeClient | null): void {
    const before = `${this.state()}|${this.version()}`
    this.client = c
    this.live = false
    if (this.liveTimer) clearTimeout(this.liveTimer)
    this.liveTimer = null
    if (!c) {
      this.own.clear() // a lookup through a dead client must not stay cached as "not hers"
      for (const t of this.retries.values()) clearTimeout(t) // the next catch-up list asks again
      this.retries.clear()
    }
    if (`${this.state()}|${this.version()}` !== before) this.changed()
  }

  private goLive(client: OpenCodeClient): void {
    if (this.live || this.client !== client) return
    if (this.liveTimer) clearTimeout(this.liveTimer)
    this.liveTimer = null
    this.live = true
    this.changed()
  }

  /** Every card handed on is gone (the service is not coming back within the grace). */
  private dropAll(): void {
    for (const id of [...this.delivered.keys()]) this.gone(id)
  }

  private gone(id: string): void {
    if (!this.delivered.delete(id)) return
    try { this.onGone?.(id) } catch (e) { console.error('[YURI:agent-watch] onGone failed:', e) }
  }

  private changed(): void {
    try { this.onState?.() } catch (e) { console.error('[YURI:agent-watch] onState failed:', e) }
  }

  /** A shape this client cannot read: the feature falls back, the rest of the watch keeps going. */
  private degrade(what: string): void {
    if (this.unsupported) return
    this.unsupported = true
    console.warn(`[YURI:agent-watch] OpenCode ${this.endpoint?.version ?? '?'}: could not read ${what}; that part of the notch is off`)
    // A stream not live yet reads not_running either way; goLive() redraws the row when it is.
    if (this.live) this.changed()
  }

  /**
   * After (re)subscribing: what was asked while nobody listened, what was answered or dropped
   * meanwhile (a restarted service forgets its pending requests), and the runs already going.
   */
  private async reconcile(client: OpenCodeClient): Promise<void> {
    const listed: any = await client.session.list({ limit: 50, order: 'desc', archived: false }).catch(() => null)
    for (const s of Array.isArray(listed?.data) ? listed.data : []) {
      if (!isObj(s) || typeof s.id !== 'string') continue
      this.learn(s.id, s.parentID, s.metadata)
      if (typeof s.location?.directory === 'string') this.remember(s.location.directory)
    }
    // Every folder a card was handed on in is listed too: one pushed out of `dirs` by its cap would
    // otherwise only ever be cleared by dropAll. A card with no folder is left to dropAll: what a
    // list with no location reads is unverified, and dropping a live card is worse than a stale one.
    const folders = new Set([...this.dirs, ...[...this.delivered.values()].map((v) => v.directory).filter(Boolean)])
    for (const directory of folders) {
      const location = directory ? { directory } : undefined
      const input = location ? { location } : undefined
      const at = location ? { location } : {}
      // Only cards handed on before this list was read can be judged by it; a newer ask is not in it yet.
      const before = [...this.delivered].filter(([, v]) => v.directory === directory)
      const perms: any = await client.permission.request.list(input).catch(() => null)
      if (this.client !== client) return
      if (Array.isArray(perms?.data)) {
        const listed = new Set(perms.data.map((p: any) => p?.id))
        for (const [id, v] of before) if (v.kind === 'permission' && !listed.has(id)) this.gone(id)
        for (const p of perms.data) this.dispatch({ type: 'permission.asked', ...at, data: p }, client)
      }
      const forms: any = await client.form.list(input).catch(() => null)
      if (this.client !== client) return
      if (Array.isArray(forms?.data)) {
        const listed = new Set(forms.data.map((f: any) => f?.id))
        for (const [id, v] of before) if (v.kind === 'form' && !listed.has(id)) this.gone(id)
        for (const f of forms.data) this.dispatch({ type: 'form.created', ...at, data: { form: f } }, client)
      }
    }
    const active: Record<string, unknown> | null = await client.session.active().catch(() => null)
    for (const id of Object.keys(active ?? {})) {
      if (this.client !== client) return
      this.dispatch({ type: 'session.execution.started', data: { sessionID: id } }, client)
    }
  }

  private remember(directory: string): void {
    if (!directory || this.dirs.has(directory)) return
    if (this.dirs.size >= 50) this.dirs.delete(this.dirs.values().next().value as string)
    this.dirs.add(directory)
  }

  private learn(id: unknown, parentID: unknown, metadata: unknown): void {
    if (typeof id !== 'string' || !id) return
    if (isYuriSession({ metadata })) this.own.set(id, Promise.resolve(true))
    else if (typeof parentID === 'string' && parentID) this.keep(id, this.isYuris(parentID, 1))
    else if (!this.own.has(id)) this.own.set(id, Promise.resolve(false))
  }

  /** Caches `p` for `id` until it settles; an unknown (null) answer removes it again. */
  private keep(id: string, p: Promise<boolean | null>): Promise<boolean | null> {
    const kept: Promise<boolean | null> = p.then((v) => {
      if (v === null && this.own.get(id) === kept) this.own.delete(id)
      return v
    })
    this.own.set(id, kept)
    return kept
  }

  /**
   * Is this session Yuri's, or a descendant of one of hers? Asks the service about one not seen yet.
   * null = unknown: a lookup somewhere on the parent chain failed. That answer is never cached, for
   * any id on the chain (each level's entry removes itself), so the next event asks again.
   */
  private isYuris(id: string, depth = 0): Promise<boolean | null> {
    const known = this.own.get(id)
    if (known) return known
    const client = this.client
    if (!client) return Promise.resolve(null) // nothing to ask
    if (this.own.size >= MAX_CACHE) this.own.clear()
    const lookup = async (): Promise<boolean | null> => {
      let info: any
      try {
        info = await client.session.get({ sessionID: id })
      } catch {
        return null // unknown, not "the user's"
      }
      if (isYuriSession(info)) return true
      const parent = info?.parentID
      return typeof parent === 'string' && parent && depth < MAX_DEPTH ? this.isYuris(parent, depth + 1) : false
    }
    // In the cache before the lookup starts, so its events queue behind it.
    return this.keep(id, lookup().catch(() => null))
  }

  /** One event off the stream (or the catch-up lists). Never throws. */
  private dispatch(ev: any, client: OpenCodeClient): void {
    try {
      const type = typeof ev?.type === 'string' ? ev.type : ''
      const directory = typeof ev?.location?.directory === 'string' ? ev.location.directory : ''
      if (directory) this.remember(directory)
      const d = isObj(ev?.data) ? ev.data : {}
      if (type === 'session.created') this.learn(d.sessionID, d.parentID, d.metadata)

      if (type === 'permission.asked') {
        const req = toPermissionRequest(ev)
        if (!req) return this.degrade('permission.asked')
        if (this.skipped.has(req.sessionId)) return   // a Yuri IDE session: the IDE raises its own card
        if (this.delivered.has(req.id)) return
        this.whenUsers(req.sessionId, client, () => this.deliver(req.id, { kind: 'permission', directory: req.directory }, () => this.onPermission?.(req)), req.id)
        return
      }
      if (type === 'form.created') {
        const form = toYuriForm(ev)
        if (!form) return this.degrade('form.created')
        if (this.skipped.has(form.sessionId)) return
        if (this.delivered.has(form.id)) return
        this.whenUsers(form.sessionId, client, () => this.deliver(form.id, { kind: 'form', directory: form.directory }, () => this.onForm?.(form)), form.id)
        return
      }
      if (!FORWARD.has(type)) return
      const sessionId = eventSessionId(ev)
      if (!sessionId) return
      if (type === 'permission.replied' && typeof d.requestID === 'string') { this.delivered.delete(d.requestID); this.cancelRetry(d.requestID) }
      if ((type === 'form.replied' || type === 'form.cancelled') && typeof d.id === 'string') { this.delivered.delete(d.id); this.cancelRetry(d.id) }
      this.whenUsers(sessionId, client, () => this.onSession?.({ type, sessionId, directory, data: ev.data }))
    } catch (err) {
      console.error('[YURI:agent-watch] OpenCode event failed:', err)
    }
  }

  /**
   * Runs `fn` once the session is known to be the user's. Unknown (a lookup failed) is not the
   * user's yet: a card (`retryKey`, its native id) is asked about again later; a row event is dropped,
   * the session's next event redraws it.
   */
  private whenUsers(sessionId: string, client: OpenCodeClient, fn: () => void, retryKey?: string, attempt = 0): void {
    void this.isYuris(sessionId).then((yuris) => {
      if (yuris === true || this.client !== client) return
      if (yuris === null) {
        if (retryKey && attempt < MAX_RETRIES) this.retryLater(retryKey, () => this.whenUsers(sessionId, client, fn, retryKey, attempt + 1))
        return
      }
      try { fn() } catch (e) { console.error('[YURI:agent-watch] OpenCode listener failed:', e) }
    })
  }

  private retryLater(key: string, fn: () => void): void {
    this.cancelRetry(key)
    const t = setTimeout(() => { this.retries.delete(key); fn() }, this.deps.retryMs ?? 2000)
    t.unref?.()
    this.retries.set(key, t)
  }

  private cancelRetry(key: string): void {
    const t = this.retries.get(key)
    if (t) clearTimeout(t)
    this.retries.delete(key)
  }

  private deliver(id: string, at: { kind: 'permission' | 'form'; directory: string }, fn: () => void): void {
    if (this.delivered.has(id)) return
    if (this.delivered.size >= MAX_CACHE) this.delivered.delete(this.delivered.keys().next().value as string)
    this.delivered.set(id, at)
    fn()
  }
}

/** The production watch: the user's registered service, any 2.x, found without ever starting it. */
export function createOpencodeWatch(): OpencodeWatch {
  return new OpencodeWatch({
    discover: async () => {
      let version = ''
      const ep = await Service.discover({ version: (v) => { version = v; return major(v) >= 2 } })
      if (!ep) return null
      return { url: ep.url, headers: Service.headers(ep) ?? {}, version }
    },
    make: (url, headers) => OpenCode.make({ baseUrl: url, headers }),
  })
}
