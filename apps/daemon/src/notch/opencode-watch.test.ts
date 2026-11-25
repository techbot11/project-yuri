import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Service } from '@opencode/client/service'
import { OpencodeWatch, createOpencodeWatch, isYuriSession, type OpencodeWatchDeps } from './opencode-watch'

// The production watch must find the user's service and never start one.
vi.mock('@opencode/client/service', () => ({
  Service: { discover: vi.fn(async () => undefined), ensure: vi.fn(async () => { throw new Error('must never start the service') }), headers: vi.fn(() => undefined) },
}))

const fx = (n: string) => JSON.parse(readFileSync(new URL(`../brain/__fixtures__/v2/${n}.json`, import.meta.url), 'utf8')).value
const permAskedShell = { value: fx('permission-asked-shell') }
const formCreated = { value: fx('form-created') }

// Never the user's real service: every client here is a fake, and discover is injected.

type Ev = Record<string, any>
/** One event stream: push events, then end or fail it. */
function stream() {
  const queue: Array<{ ev?: Ev; end?: true; err?: Error }> = []
  let wake: (() => void) | null = null
  const put = (x: (typeof queue)[number]) => { queue.push(x); wake?.(); wake = null }
  const iterable: AsyncIterable<Ev> = {
    async *[Symbol.asyncIterator]() {
      for (;;) {
        while (!queue.length) await new Promise<void>((r) => { wake = r })
        const x = queue.shift()!
        if (x.err) throw x.err
        if (x.end) return
        yield x.ev!
      }
    },
  }
  return { iterable, push: (ev: Ev) => put({ ev }), end: () => put({ end: true }), fail: (err = new Error('socket hang up')) => put({ err }) }
}

interface Fake {
  sessions?: Ev[]
  perms?: Ev[]
  forms?: Ev[]
  messages?: Ev[]
}
function fakeClient(o: Fake = {}) {
  const streams: Array<ReturnType<typeof stream>> = []
  const byId = new Map((o.sessions ?? []).map((s) => [s.id, s]))
  const client = {
    event: { subscribe: vi.fn(() => { const s = stream(); streams.push(s); return s.iterable }) },
    permission: {
      request: { list: vi.fn(async (_i?: unknown) => ({ location: { directory: '/w' }, data: o.perms ?? [] })) },
      reply: vi.fn(async (_i: unknown) => undefined),
    },
    form: { list: vi.fn(async (_i?: unknown) => ({ location: { directory: '/w' }, data: o.forms ?? [] })) },
    session: {
      list: vi.fn(async (_i?: unknown) => ({ data: o.sessions ?? [], cursor: {} })),
      get: vi.fn(async ({ sessionID }: { sessionID: string }) => {
        const s = byId.get(sessionID)
        if (!s) throw new Error('not found')
        return s
      }),
      active: vi.fn(async () => ({})),
      prompt: vi.fn(async (_i: unknown) => ({})),
      form: { reply: vi.fn(async (_i: unknown) => undefined) },
    },
    message: { list: vi.fn(async (_i: unknown) => ({ data: o.messages ?? [], cursor: {} })) },
  }
  return { client, streams }
}

const until = async (cond: () => boolean, ms = 2000) => {
  const t0 = Date.now()
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timed out waiting')
    await new Promise((r) => setTimeout(r, 5))
  }
}

const EP = { url: 'http://127.0.0.1:4100', headers: { authorization: 'Basic a' }, version: '2.1.2' }
const userSession = (id: string, over: Ev = {}) => ({ id, title: `t ${id}`, location: { directory: '/w' }, time: { created: 1, updated: 10 }, ...over })
const yuriRoot = userSession('ses_root', { metadata: { yuri: { owner: 'yuri', kind: 'root' } } })
const permAsked = (sessionID: string, id = 'per_1'): Ev => ({ ...permAskedShell.value, data: { ...permAskedShell.value.data, id, sessionID } })

let watches: OpencodeWatch[] = []
afterEach(() => {
  for (const w of watches) w.stop()
  watches = []
})
function watchWith(deps: Partial<OpencodeWatchDeps> & Pick<OpencodeWatchDeps, 'discover' | 'make'>) {
  const w = new OpencodeWatch({ pollMs: 10, upAfterMs: 5, ...deps })
  watches.push(w)
  return w
}

describe('isYuriSession', () => {
  it('is true only for metadata.yuri.owner === "yuri"', () => {
    expect(isYuriSession({ metadata: { yuri: { owner: 'yuri', kind: 'think' } } })).toBe(true)
    expect(isYuriSession({ metadata: { yuri: { owner: 'someone' } } })).toBe(false)
    expect(isYuriSession({ metadata: { spike: 'x' } })).toBe(false)
    expect(isYuriSession({})).toBe(false)
    expect(isYuriSession(null as never)).toBe(false)
  })
})

describe('OpencodeWatch · discovery (Review Focus 1)', () => {
  it('reports not running when discover returns null and retries every pollMs', async () => {
    const discover = vi.fn(async () => null)
    const make = vi.fn()
    const w = watchWith({ discover, make: make as never })
    w.start()
    await until(() => discover.mock.calls.length >= 3)
    expect(w.state()).toBe('not_running')
    expect(w.version()).toBeNull()
    expect(make).not.toHaveBeenCalled()
  })

  it('rediscovers after restart: a new url and password, resubscribes and reconciles permission.request.list', async () => {
    const a = fakeClient({ sessions: [userSession('ses_u')] })
    const b = fakeClient({ sessions: [userSession('ses_u')], perms: [permAsked('ses_u', 'per_missed').data] })
    const EP2 = { url: 'http://127.0.0.1:4200', headers: { authorization: 'Basic b' }, version: '2.1.3' }
    const discover = vi.fn().mockResolvedValueOnce(EP).mockResolvedValue(EP2)
    const make = vi.fn((url: string) => (url === EP.url ? a.client : b.client) as never)
    const w = watchWith({ discover, make })
    const got: string[] = []
    w.onPermission = (r) => got.push(r.id)
    w.start()
    await until(() => a.streams.length === 1)
    await until(() => w.state() === 'up')
    expect(w.version()).toBe('2.1.2')
    a.streams[0].fail()
    await until(() => b.streams.length === 1)
    expect(make).toHaveBeenLastCalledWith(EP2.url, EP2.headers)
    await until(() => got.includes('per_missed'))
    expect(b.client.permission.request.list).toHaveBeenCalledWith({ location: { directory: '/w' } })
    await until(() => w.state() === 'up')
    expect(w.version()).toBe('2.1.3')
  })

  it('never starts the service: createOpencodeWatch discovers with a 2.x predicate and never calls ensure', async () => {
    const w = createOpencodeWatch()
    watches.push(w)
    w.start()
    await until(() => vi.mocked(Service.discover).mock.calls.length >= 1)
    const opts = vi.mocked(Service.discover).mock.calls[0][0] as { version: (v: string) => boolean }
    expect(opts.version('2.1.2')).toBe(true)
    expect(opts.version('1.18.34')).toBe(false)
    expect(Service.ensure).not.toHaveBeenCalled()
    expect(w.state()).toBe('not_running')
  })

  it('a stale registration whose stream ends at once never reads as up, and warns once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const client = { ...fakeClient().client, event: { subscribe: vi.fn(() => ({ async *[Symbol.asyncIterator]() { throw new Error('ECONNREFUSED') } })) } }
    const w = watchWith({ discover: async () => EP, make: () => client as never, upAfterMs: 200 })
    const changes = vi.fn()
    w.onState = changes
    w.start()
    await until(() => client.event.subscribe.mock.calls.length >= 5)
    expect(w.state()).toBe('not_running')
    expect(changes).not.toHaveBeenCalled()
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('OpenCode service')).length).toBeLessThanOrEqual(1)
    warn.mockRestore()
  })

  it('is up once the stream delivers its first event, before the open-time threshold', async () => {
    const fake = fakeClient()
    const w = watchWith({ discover: async () => EP, make: () => fake.client as never, upAfterMs: 60_000 })
    w.start()
    await until(() => fake.streams.length === 1)
    expect(w.state()).toBe('not_running')
    fake.streams[0].push({ type: 'server.heartbeat', data: {} })
    await until(() => w.state() === 'up')
  })
})

describe('OpencodeWatch · cards that outlive the service', () => {
  it('after a restart, a request the service no longer lists is gone (onGone)', async () => {
    const formSession = userSession('ses_e9d7d0aebffemfdqC8FSlwUXPF')
    const a = fakeClient({ sessions: [userSession('ses_u'), formSession] })
    const b = fakeClient({ sessions: [userSession('ses_u'), formSession], perms: [], forms: [] })
    const discover = vi.fn().mockResolvedValueOnce(EP).mockResolvedValue({ ...EP, url: 'http://127.0.0.1:4200' })
    const w = watchWith({ discover, make: (url: string) => (url === EP.url ? a.client : b.client) as never })
    const perms: string[] = []
    const gone: string[] = []
    w.onPermission = (r) => perms.push(r.id)
    w.onForm = () => {}
    w.onGone = (id) => gone.push(id)
    w.start()
    await until(() => a.streams.length === 1)
    a.streams[0].push(permAsked('ses_u', 'per_old'))
    a.streams[0].push(formCreated.value)
    await until(() => perms.length === 1)
    a.streams[0].fail()
    await until(() => gone.length === 2)
    expect(gone.sort()).toEqual(['frm_162838127001Pzfr0mN1TbBeTX', 'per_old'])
  })

  it('a request still listed after the restart is kept', async () => {
    const a = fakeClient({ sessions: [userSession('ses_u')] })
    const b = fakeClient({ sessions: [userSession('ses_u')], perms: [permAsked('ses_u', 'per_old').data] })
    const discover = vi.fn().mockResolvedValueOnce(EP).mockResolvedValue({ ...EP, url: 'http://127.0.0.1:4200' })
    const w = watchWith({ discover, make: (url: string) => (url === EP.url ? a.client : b.client) as never })
    const gone: string[] = []
    const perms: string[] = []
    w.onPermission = (r) => perms.push(r.id)
    w.onGone = (id) => gone.push(id)
    w.start()
    await until(() => a.streams.length === 1)
    a.streams[0].push(permAsked('ses_u', 'per_old'))
    await until(() => perms.length === 1)
    a.streams[0].fail()
    await until(() => b.client.permission.request.list.mock.calls.length >= 1)
    await new Promise((r) => setTimeout(r, 40))
    expect(gone).toEqual([])
    expect(perms).toEqual(['per_old']) // not shown twice either
  })

  it('the service gone past the grace (two polls in a row with no service) resolves every card', async () => {
    const a = fakeClient({ sessions: [userSession('ses_u')] })
    const discover = vi.fn().mockResolvedValueOnce(EP).mockResolvedValue(null)
    const w = watchWith({ discover, make: () => a.client as never, pollMs: 30 })
    const gone: string[] = []
    const perms: string[] = []
    w.onPermission = (r) => perms.push(r.id)
    w.onGone = (id) => gone.push(id)
    w.start()
    await until(() => a.streams.length === 1)
    a.streams[0].push(permAsked('ses_u', 'per_old'))
    await until(() => perms.length === 1)
    a.streams[0].fail()
    await new Promise((r) => setTimeout(r, 10))
    expect(gone).toEqual([]) // within the grace: kept
    await until(() => gone.length === 1)
    expect(gone).toEqual(['per_old'])
  })
})

describe('OpencodeWatch · review fixes (T13)', () => {
  it('T13.c: one failed discover (a slow restart) keeps the cards; they are neither dropped nor shown again', async () => {
    const a = fakeClient({ sessions: [userSession('ses_u')] })
    const b = fakeClient({ sessions: [userSession('ses_u')], perms: [permAsked('ses_u', 'per_old').data] })
    const EP2 = { ...EP, url: 'http://127.0.0.1:4200' }
    const discover = vi.fn().mockResolvedValueOnce(EP).mockResolvedValueOnce(null).mockResolvedValue(EP2)
    const w = watchWith({ discover, make: (url: string) => (url === EP.url ? a.client : b.client) as never })
    const perms: string[] = []
    const gone: string[] = []
    w.onPermission = (r) => perms.push(r.id)
    w.onGone = (id) => gone.push(id)
    w.start()
    await until(() => a.streams.length === 1)
    a.streams[0].push(permAsked('ses_u', 'per_old'))
    await until(() => perms.length === 1)
    a.streams[0].fail()
    await until(() => b.client.permission.request.list.mock.calls.length >= 1)
    await new Promise((r) => setTimeout(r, 40))
    expect(gone).toEqual([])
    expect(perms).toEqual(['per_old'])
  })

  it('T13.b: a card with no directory is left to dropAll, not judged by a location-less list', async () => {
    const a = fakeClient({ sessions: [userSession('ses_u')] })
    const b = fakeClient({ sessions: [userSession('ses_u')], perms: [] })
    const discover = vi.fn().mockResolvedValueOnce(EP).mockResolvedValue({ ...EP, url: 'http://127.0.0.1:4200' })
    const w = watchWith({ discover, make: (url: string) => (url === EP.url ? a.client : b.client) as never })
    const perms: string[] = []
    const gone: string[] = []
    w.onPermission = (r) => perms.push(r.id)
    w.onGone = (id) => gone.push(id)
    w.start()
    await until(() => a.streams.length === 1)
    const { location: _l, ...noLocation } = permAsked('ses_u', 'per_bare')
    a.streams[0].push(noLocation)
    await until(() => perms.length === 1)
    a.streams[0].fail()
    await until(() => (b.client.session.active as any).mock.calls.length > 0)
    expect(gone).toEqual([])
    expect(b.client.permission.request.list).not.toHaveBeenCalledWith(undefined)
  })

  it('T13.b: a card whose folder was pushed out by the 50-folder cap is judged too', async () => {
    const a = fakeClient({ sessions: [userSession('ses_u')] })
    const b = fakeClient({ sessions: [userSession('ses_u')], perms: [] })
    const discover = vi.fn().mockResolvedValueOnce(EP).mockResolvedValue({ ...EP, url: 'http://127.0.0.1:4200' })
    const w = watchWith({ discover, make: (url: string) => (url === EP.url ? a.client : b.client) as never })
    const perms: string[] = []
    const gone: string[] = []
    w.onPermission = (r) => perms.push(r.id)
    w.onGone = (id) => gone.push(id)
    w.start()
    await until(() => a.streams.length === 1)
    a.streams[0].push({ ...permAsked('ses_u', 'per_far'), location: { directory: '/far' } })
    await until(() => perms.length === 1)
    for (let i = 0; i < 60; i++) a.streams[0].push({ type: 'server.heartbeat', location: { directory: `/d${i}` }, data: {} })
    await new Promise((r) => setTimeout(r, 30))
    a.streams[0].fail()
    await until(() => gone.length === 1)
    expect(gone).toEqual(['per_far'])
    expect(b.client.permission.request.list).toHaveBeenCalledWith({ location: { directory: '/far' } })
  })

  it('T13.d: a shape it cannot read before the stream is live does not redraw the row', async () => {
    const fake = fakeClient()
    fake.client.session.list.mockResolvedValue({ data: 'not a list' } as never)
    const w = watchWith({ discover: async () => EP, make: () => fake.client as never, upAfterMs: 60_000 })
    const changes = vi.fn()
    w.onState = changes
    w.start()
    await until(() => fake.streams.length === 1)
    await w.listSessions({ limit: 5 })
    await new Promise((r) => setTimeout(r, 20))
    expect(changes).not.toHaveBeenCalled()
    fake.streams[0].push({ type: 'server.heartbeat', data: {} })
    await until(() => w.state() === 'unsupported')
    expect(changes).toHaveBeenCalledTimes(1)
  })

  it('T13.a: a failed parent lookup is unknown for the whole chain: no card yet, nothing cached, asked again', async () => {
    // ses_job → ses_mid → ses_root (Yuri's). The first lookup of ses_mid fails.
    const fake = fakeClient({ sessions: [yuriRoot, userSession('ses_mid', { parentID: 'ses_root' }), userSession('ses_job', { parentID: 'ses_mid' })] })
    fake.client.session.list.mockResolvedValue({ data: [], cursor: {} }) // known only by session.get
    const get = fake.client.session.get.getMockImplementation()!
    let failMid = 1
    fake.client.session.get.mockImplementation(async (i: { sessionID: string }) => {
      if (i.sessionID === 'ses_mid' && failMid-- > 0) throw new Error('socket hang up')
      return get(i)
    })
    const w = watchWith({ discover: async () => EP, make: () => fake.client as never, retryMs: 20 })
    const perms: string[] = []
    w.onPermission = (r) => perms.push(r.id)
    w.start()
    await until(() => fake.streams.length === 1)
    fake.streams[0].push(permAsked('ses_job', 'per_job'))
    // The retry asks again, finds the chain is Yuri's, and never shows it.
    await until(() => fake.client.session.get.mock.calls.filter(([i]) => i.sessionID === 'ses_mid').length >= 2)
    await new Promise((r) => setTimeout(r, 60))
    expect(perms).toEqual([])
    // Nothing on the chain was cached as the user's.
    expect(await w.messages('ses_job', 5)).toEqual([])
    expect(await w.messages('ses_mid', 5)).toEqual([])
    expect(fake.client.message.list).not.toHaveBeenCalled()
  })

  it('T13.a: same through session.created (learn): the child is not cached as the user\'s', async () => {
    const fake = fakeClient({ sessions: [yuriRoot, userSession('ses_mid', { parentID: 'ses_root' }), userSession('ses_new', { parentID: 'ses_mid' })] })
    fake.client.session.list.mockResolvedValue({ data: [], cursor: {} }) // known only by session.get
    const get = fake.client.session.get.getMockImplementation()!
    let failMid = 1
    fake.client.session.get.mockImplementation(async (i: { sessionID: string }) => {
      if (i.sessionID === 'ses_mid' && failMid-- > 0) throw new Error('socket hang up')
      return get(i)
    })
    const w = watchWith({ discover: async () => EP, make: () => fake.client as never, retryMs: 20 })
    const perms: string[] = []
    const sessions: string[] = []
    w.onPermission = (r) => perms.push(r.id)
    w.onSession = (e) => sessions.push(e.sessionId)
    w.start()
    await until(() => fake.streams.length === 1)
    fake.streams[0].push({ type: 'session.created', location: { directory: '/w' }, data: { sessionID: 'ses_new', parentID: 'ses_mid' } })
    fake.streams[0].push(permAsked('ses_new', 'per_new'))
    await until(() => fake.client.session.get.mock.calls.filter(([i]) => i.sessionID === 'ses_mid').length >= 2)
    await new Promise((r) => setTimeout(r, 60))
    expect(perms).toEqual([])
    expect(sessions).not.toContain('ses_new')
  })

  it('T13.a: an unknown user session becomes a card once the lookup works again', async () => {
    const fake = fakeClient({ sessions: [userSession('ses_u')] })
    const get = fake.client.session.get.getMockImplementation()!
    let fail = 2
    fake.client.session.get.mockImplementation(async (i: { sessionID: string }) => {
      if (fail-- > 0) throw new Error('socket hang up')
      return get(i)
    })
    const w = watchWith({ discover: async () => EP, make: () => fake.client as never, retryMs: 20 })
    const perms: string[] = []
    w.onPermission = (r) => perms.push(r.id)
    w.start()
    await until(() => fake.streams.length === 1)
    fake.streams[0].push(permAsked('ses_u', 'per_u'))
    await until(() => perms.length === 1)
    expect(perms).toEqual(['per_u'])
  })

  it('T13.a: a retry is dropped when the request is answered meanwhile', async () => {
    const fake = fakeClient({ sessions: [userSession('ses_u')] })
    fake.client.session.list.mockResolvedValue({ data: [], cursor: {} })
    fake.client.session.get.mockRejectedValue(new Error('socket hang up'))
    const w = watchWith({ discover: async () => EP, make: () => fake.client as never, retryMs: 30 })
    const perms: string[] = []
    w.onPermission = (r) => perms.push(r.id)
    w.start()
    await until(() => fake.streams.length === 1)
    fake.streams[0].push(permAsked('ses_u', 'per_u'))
    await until(() => fake.client.session.get.mock.calls.length >= 1)
    fake.streams[0].push({ type: 'permission.replied', location: { directory: '/w' }, data: { sessionID: 'ses_u', requestID: 'per_u', reply: 'once' } })
    await new Promise((r) => setTimeout(r, 10))
    fake.client.session.get.mockImplementation(async () => userSession('ses_u'))
    await new Promise((r) => setTimeout(r, 120))
    expect(perms).toEqual([])
  })

  it('T13.e: stop then start again runs one loop and shows a still-pending request again', async () => {
    const fake = fakeClient({ sessions: [userSession('ses_u')], perms: [permAsked('ses_u', 'per_p').data] })
    const discover = vi.fn(async () => EP)
    const w = watchWith({ discover, make: () => fake.client as never })
    const perms: string[] = []
    w.onPermission = (r) => perms.push(r.id)
    w.start()
    await until(() => perms.length === 1)
    w.stop()
    w.start()
    await until(() => perms.length === 2)
    await new Promise((r) => setTimeout(r, 40))
    expect(fake.streams.length).toBe(2)
    expect(perms).toEqual(['per_p', 'per_p'])
  })
})

describe('OpencodeWatch · events', () => {
  async function upWith(fake: ReturnType<typeof fakeClient>) {
    const w = watchWith({ discover: async () => EP, make: () => fake.client as never })
    const perms: Ev[] = []
    const forms: Ev[] = []
    const sessions: Ev[] = []
    w.onPermission = (r) => perms.push(r)
    w.onForm = (f) => forms.push(f)
    w.onSession = (e) => sessions.push(e)
    w.start()
    await until(() => fake.streams.length === 1)
    return { w, perms, forms, sessions, push: (ev: Ev) => fake.streams[0].push(ev) }
  }

  it('maps permission.asked onto a PermissionRequest and replies with permission.reply', async () => {
    const fake = fakeClient({ sessions: [userSession('ses_u')] })
    const { w, perms, push } = await upWith(fake)
    push(permAsked('ses_u'))
    await until(() => perms.length === 1)
    expect(perms[0]).toMatchObject({ id: 'per_1', sessionId: 'ses_u', kind: 'bash', patterns: ['echo hi'], always: ['echo *'] })
    expect(await w.replyPermission('ses_u', 'per_1', 'once')).toBe(true)
    expect(fake.client.permission.reply).toHaveBeenCalledWith({ sessionID: 'ses_u', requestID: 'per_1', decision: 'once' })
    fake.client.permission.reply.mockRejectedValueOnce(new Error('gone'))
    expect(await w.replyPermission('ses_u', 'per_1', 'once')).toBe(false)
  })

  it('a permission for a skipped session id raises no aw- card (a Yuri IDE session raises its own)', async () => {
    const fake = fakeClient({ sessions: [userSession('ses_u'), userSession('ses_ide')] })
    const { w, perms, push } = await upWith(fake)
    w.skipSessions(new Set(['ses_ide']))
    push(permAsked('ses_ide'))
    push(permAsked('ses_u'))
    await until(() => perms.length === 1)
    await new Promise((r) => setTimeout(r, 30))
    expect(perms.map((p) => p.sessionId)).toEqual(['ses_u'])
  })

  it('maps form.created onto a YuriForm and replies with session.form.reply', async () => {
    const fake = fakeClient({ sessions: [userSession('ses_e9d7d0aebffemfdqC8FSlwUXPF')] })
    const { w, forms, push } = await upWith(fake)
    push(formCreated.value)
    await until(() => forms.length === 1)
    expect(forms[0]).toMatchObject({ id: 'frm_162838127001Pzfr0mN1TbBeTX', fields: [{ name: 'q0', kind: 'choice', options: ['Red', 'Blue'] }] })
    expect(await w.replyForm(forms[0] as never, { q0: 'Blue' })).toBe(true)
    expect(fake.client.session.form.reply).toHaveBeenCalledWith({ sessionID: 'ses_e9d7d0aebffemfdqC8FSlwUXPF', formID: 'frm_162838127001Pzfr0mN1TbBeTX', answer: { q0: 'Blue' } })
  })

  it("drops events for Yuri's own sessions (by metadata, and children of her root)", async () => {
    const fake = fakeClient({ sessions: [yuriRoot, userSession('ses_child', { parentID: 'ses_root' }), userSession('ses_u')] })
    const { perms, sessions, push } = await upWith(fake)
    push({ type: 'session.created', location: { directory: '/w' }, data: { sessionID: 'ses_think', metadata: { yuri: { owner: 'yuri', kind: 'think' } } } })
    push(permAsked('ses_think', 'per_think'))
    push(permAsked('ses_child', 'per_child'))
    push({ type: 'session.execution.started', data: { sessionID: 'ses_child' } })
    push(permAsked('ses_u', 'per_user'))
    push({ type: 'session.execution.started', data: { sessionID: 'ses_u' } })
    await until(() => perms.length === 1 && sessions.some((e) => e.sessionId === 'ses_u' && e.type === 'session.execution.started'))
    await new Promise((r) => setTimeout(r, 30))
    expect(perms.map((p) => p.id)).toEqual(['per_user'])
    expect(sessions.map((e) => e.sessionId)).not.toContain('ses_think')
    expect(sessions.map((e) => e.sessionId)).not.toContain('ses_child')
  })

  it('unsupported version degrades the feature, not the watch', async () => {
    const fake = fakeClient({ sessions: [userSession('ses_u')] })
    const { w, perms, sessions, push } = await upWith(fake)
    // A newer v2 that renamed the fields: the event no longer parses.
    const renamed = { ...permAskedShell.value, data: { requestId: 'per_x', session: 'ses_u', kind: 'shell' } }
    push(renamed)
    await until(() => w.state() === 'unsupported')
    push({ type: 'session.execution.started', data: { sessionID: 'ses_u' } })
    await until(() => sessions.length === 1)
    expect(perms).toEqual([])
    expect(w.version()).toBe('2.1.2')
  })

  it('prompt sends into a user session through session.prompt', async () => {
    const fake = fakeClient()
    const { w } = await upWith(fake)
    expect(await w.prompt('ses_u', 'run the tests')).toBe(true)
    expect(fake.client.session.prompt).toHaveBeenCalledWith({ sessionID: 'ses_u', text: 'run the tests' })
  })
})

describe('OpencodeWatch · history', () => {
  it("recent lists the user's v2 sessions without Yuri's", async () => {
    const fake = fakeClient({
      sessions: [
        userSession('ses_u', { title: 'fix the bug', model: { id: 'gpt-x', providerID: 'openai' }, time: { created: 1, updated: 50 } }),
        yuriRoot,
        userSession('ses_y', { metadata: { yuri: { owner: 'yuri', kind: 'job' } } }),
        userSession('ses_child', { parentID: 'ses_u' }),
      ],
    })
    const w = watchWith({ discover: async () => EP, make: () => fake.client as never })
    w.start()
    await until(() => fake.streams.length === 1)
    expect(await w.listSessions({ limit: 20, search: 'bug' })).toEqual([
      { id: 'ses_u', title: 'fix the bug', directory: '/w', updated: 50, model: 'openai/gpt-x' },
    ])
    expect(fake.client.session.list).toHaveBeenLastCalledWith({ limit: 20, order: 'desc', parentID: null, archived: false, search: 'bug' })
  })

  it("a Yuri session's messages are never served", async () => {
    const fake = fakeClient({ sessions: [yuriRoot, userSession('ses_child', { parentID: 'ses_root' })], messages: [{ id: 'm1', type: 'user', time: { created: 1 }, text: 'secret' }] })
    const w = watchWith({ discover: async () => EP, make: () => fake.client as never })
    w.start()
    await until(() => fake.streams.length === 1)
    expect(await w.messages('ses_root', 10)).toEqual([])
    expect(await w.messages('ses_child', 10)).toEqual([])
    expect(fake.client.message.list).not.toHaveBeenCalled()
  })

  it('messages come from message.list as transcript entries; nothing when the service is down', async () => {
    const fake = fakeClient({ sessions: [userSession('ses_u')], messages: [{ id: 'm2', type: 'assistant', time: { created: 2 }, content: [{ type: 'text', text: 'Done.' }] }, { id: 'm1', type: 'user', time: { created: 1 }, text: 'go' }] })
    const w = watchWith({ discover: async () => EP, make: () => fake.client as never })
    expect(await w.messages('ses_u', 10)).toEqual([])
    expect(await w.listSessions({ limit: 5 })).toEqual([])
    w.start()
    await until(() => fake.streams.length === 1)
    expect(await w.messages('ses_u', 10)).toEqual([{ role: 'user', text: 'go', at: 1 }, { role: 'assistant', text: 'Done.', at: 2 }])
    expect(fake.client.message.list).toHaveBeenCalledWith({ sessionID: 'ses_u', limit: 10, order: 'desc' })
  })
})
