// apps/daemon/src/brain/opencode-brain.test.ts
//
// Fakes only: no real opencode is spawned, downloaded or stopped, and nothing under the real
// ~/.yuri is touched (home is null or a temp dir). Client shapes follow the v2 fixtures in
// __fixtures__/v2 (spike S1–S5).
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MCP_SETTLE_MS, OpencodeBrain, isOwnPermission, resolvePluginPath, stageMapper, type BrainDeps, type BrainServerOps } from './opencode-brain';
import { BrainServerStale, BrainVersionMismatch } from './opencode-runtime';
import { OPENCODE_VERSION, type BrainBinary } from './opencode-binary';
import { profileRules } from './permission-profiles';
import { userOpencodeDb } from './brain-config';
import { activityLog } from '../activity-log';
import { fromOpencodeStep, addUsage, type Usage } from '../spend/usage';
import type { SpendRecord } from '../spend/ledger';

const fx = (n: string) => JSON.parse(readFileSync(new URL(`./__fixtures__/v2/${n}.json`, import.meta.url), 'utf8')).value;
const DECLINED = 'You declined, so I stopped.';

describe('resolvePluginPath', () => {
  let root: string;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-plugin-path-')); });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });
  const plugin = (dir: string, files = ['package.json', 'index.js']) => {
    fs.mkdirSync(dir, { recursive: true });
    for (const f of files) fs.writeFileSync(path.join(dir, f), '{}');
    return dir;
  };

  it('finds the packaged plugin directory beside the daemon bundle', () => {
    // Yuri.app/Contents/Resources/daemon/{dist/index.cjs, opencode-plugin/}
    const daemon = path.join(root, 'Resources', 'daemon');
    const want = plugin(path.join(daemon, 'opencode-plugin'));
    expect(resolvePluginPath(path.join(daemon, 'dist'))).toBe(want);
  });

  it('finds the workspace build by walking up in dev', () => {
    const want = plugin(path.join(root, 'packages', 'opencode-plugin', 'dist'));
    expect(resolvePluginPath(path.join(root, 'apps', 'daemon', 'dist'))).toBe(want);
    expect(resolvePluginPath(path.join(root, 'apps', 'daemon'))).toBe(want);
  });

  it('returns a directory, never the bundle file (opencode loads only directories)', () => {
    plugin(path.join(root, 'packages', 'opencode-plugin', 'dist'));
    expect(resolvePluginPath(path.join(root, 'apps', 'daemon'))!.endsWith('index.js')).toBe(false);
  });

  it('ignores a half-built directory', () => {
    plugin(path.join(root, 'packages', 'opencode-plugin', 'dist'), ['index.js']);
    plugin(path.join(root, 'Resources', 'daemon', 'opencode-plugin'), ['package.json']);
    expect(resolvePluginPath(path.join(root, 'apps', 'daemon'))).toBeNull();
    expect(resolvePluginPath(path.join(root, 'Resources', 'daemon', 'dist'))).toBeNull();
  });
});

describe('isOwnPermission', () => {
  const own = new Set(['ses_mine']);
  it('is true only for a session Yuri created', () => {
    expect(isOwnPermission('ses_mine', own)).toBe(true);
    expect(isOwnPermission('ses_theirs', own)).toBe(false);
    expect(isOwnPermission('', own)).toBe(false);
  });
});

/** An event stream the test pushes into; `end()` finishes it cleanly, `fail()` throws from it. */
function liveStream(initial: unknown[] = []) {
  const queue = [...initial];
  let wake: (() => void) | null = null;
  let ended = false;
  let error: Error | null = null;
  return {
    push(e: unknown) { queue.push(e); wake?.(); },
    end() { ended = true; wake?.(); },
    fail(e: Error) { error = e; wake?.(); },
    iterable: {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          while (queue.length) yield queue.shift();
          if (error) throw error;
          if (ended) return;
          await new Promise<void>((r) => { wake = r; });
          wake = null;
        }
      },
    },
  };
}

const notFound = () => Object.assign(new Error('Session not found'), { name: 'SessionNotFoundError' });

function fakeClient() {
  let n = 0;
  let roots = 0;
  const streams: Array<ReturnType<typeof liveStream>> = [];
  const c = {
    streams,
    /** What the next subscribe() returns; default: a stream that stays open. */
    nextStream: (): ReturnType<typeof liveStream> => liveStream(),
    event: {
      subscribe: vi.fn((_o?: unknown) => {
        const s = c.nextStream();
        streams.push(s);
        return s.iterable;
      }),
    },
    session: {
      create: vi.fn(async (i: any) => {
        const root = i?.metadata?.yuri?.kind === 'root';
        return { id: root ? `ses_root${++roots}` : `ses_${++n}`, ...(i?.parentID ? { parentID: i.parentID } : {}), metadata: i?.metadata };
      }),
      get: vi.fn(async (i: any): Promise<any> => ({ id: i.sessionID })),
      list: vi.fn(async (_i?: unknown): Promise<any> => ({ data: [], cursor: {} })),
      update: vi.fn(async (_i: unknown) => undefined),
      prompt: vi.fn(async (_i: any): Promise<any> => ({})),
      interrupt: vi.fn(async (_i: unknown) => ({ interrupted: true })),
      active: vi.fn(async (): Promise<Record<string, unknown>> => ({})),
      diff: vi.fn(async (_i: unknown): Promise<any[]> => []),
      form: { reply: vi.fn(async (_i: unknown) => undefined) },
    },
    message: { list: vi.fn(async (_i: any): Promise<any> => fx('message-list')) },
    permission: {
      reply: vi.fn(async (_i: unknown) => undefined),
      request: { list: vi.fn(async (_i?: unknown): Promise<any> => ({ location: {}, data: [] })) },
    },
    form: { list: vi.fn(async (_i?: unknown): Promise<any> => ({ location: {}, data: [] })) },
    model: { list: vi.fn(async (_i?: unknown): Promise<any> => ({ location: {}, data: [] })) },
    plugin: { list: vi.fn(async (_i?: unknown): Promise<any> => ({ location: {}, data: [{ id: 'yuri', state: { status: 'active' } }] })) },
    mcp: { list: vi.fn(async (_i?: unknown): Promise<any> => ({ location: {}, data: [{ name: 'yuri', status: { status: 'connected' } }] })) },
  };
  return c;
}
type FakeClient = ReturnType<typeof fakeClient>;

function makeBrain(client: FakeClient, over: Partial<BrainDeps> = {}) {
  const ensureServer = vi.fn(async () => ({ url: 'http://127.0.0.1:4196', password: 'pw' }));
  const deps: BrainDeps = { ensureServer, makeClient: (() => client) as never, home: null, ...over };
  return { brain: new OpencodeBrain(deps), ensureServer: deps.ensureServer as typeof ensureServer };
}

const waitFor = async (fn: () => boolean) => {
  for (let i = 0; i < 200 && !fn(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(fn()).toBe(true);
};
const tick = () => new Promise((r) => setTimeout(r, 0));

/** A fixture event re-pointed at another session (and its form, for forms). */
function forSession(name: string, sessionID: string, patch: Record<string, unknown> = {}) {
  const e = structuredClone(fx(name));
  if (e.data.form) e.data.form.sessionID = sessionID;
  else e.data.sessionID = sessionID;
  Object.assign(e.data, patch);
  return e;
}
const ev = (type: string, sessionID: string, data: Record<string, unknown> = {}) => ({ type, created: Date.now(), data: { sessionID, ...data } });

let brain: OpencodeBrain | null = null;
// The brain narrates every start, fallback and failure; expected here, so kept off the test output.
beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(async () => {
  vi.useRealTimers();
  await brain?.shutdown();
  brain = null;
  vi.restoreAllMocks();
});

describe('sessions and ownership', () => {
  it('createSession tags metadata and prefixes the title', async () => {
    const client = fakeClient();
    ({ brain } = makeBrain(client));
    const id = await brain.createSession({
      directory: '/proj', kind: 'job', profile: 'readonly', title: 'fix the build',
      agent: 'plan', model: { providerID: 'opencode', modelID: 'big-free' }, workers: ['claude'], jobId: 'j1',
    });
    expect(id).toBe('ses_1');
    const call = client.session.create.mock.calls.map((c) => c[0]).find((i: any) => i.metadata.yuri.kind === 'job');
    expect(call).toEqual({
      parentID: 'ses_root1',
      title: 'Yuri · fix the build',
      location: { directory: '/proj' },
      agent: 'plan',
      model: { id: 'big-free', providerID: 'opencode' },
      metadata: { yuri: { owner: 'yuri', kind: 'job', workers: ['claude'], jobId: 'j1' } },
      permissions: profileRules('readonly'),
    });
    expect(brain.isOwnSession(id)).toBe(true);
    expect(await brain.sessionWorkers(id)).toEqual(['claude']);
  });

  /**
   * A temp home with an optional root record (the old single-root shape, or the per-folder one);
   * the brain's think dir is under it.
   */
  function withHome(root?: { rootSessionId: string; db?: string } | { roots: Record<string, string>; db?: string }) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-brain-'));
    fs.mkdirSync(path.join(home, '.yuri'), { recursive: true });
    const rootFile = path.join(home, '.yuri', 'opencode-brain-root.json');
    if (root) fs.writeFileSync(rootFile, JSON.stringify({ ...root, db: root.db ?? userOpencodeDb(home) }));
    const thinkDir = path.join(home, '.yuri', 'workspace');
    return { home, thinkDir, rootFile, readRoot: () => JSON.parse(fs.readFileSync(rootFile, 'utf8')), done: () => fs.rmSync(home, { recursive: true, force: true }) };
  }
  const rootCreates = (client: FakeClient) => client.session.create.mock.calls.map((c) => c[0] as any).filter((i) => i.metadata.yuri.kind === 'root');
  const childCreates = (client: FakeClient) => client.session.create.mock.calls.map((c) => c[0] as any).filter((i) => i.metadata.yuri.kind !== 'root');
  /** A root as session.get / session.list return it. */
  const rootInfo = (id: string, directory: string, extra: Record<string, unknown> = {}) =>
    ({ id, title: 'Yuri', location: { directory }, metadata: { yuri: { owner: 'yuri', kind: 'root' } }, time: { created: 1 }, ...extra });
  /** session.get answering from a table of known sessions (anything else: not found). */
  const getFrom = (client: FakeClient, known: Record<string, any>) =>
    client.session.get.mockImplementation(async (i: any) => { if (known[i.sessionID]) return known[i.sessionID]; throw notFound(); });

  it('createSession passes parentID = a root in the SAME folder and recreates a missing root', async () => {
    const h = withHome({ roots: { '/proj': 'ses_gone' } });
    try {
      const client = fakeClient();
      getFrom(client, {});
      ({ brain } = makeBrain(client, { home: h.home }));
      const a = await brain.createSession({ directory: '/proj', kind: 'think', profile: 'readonly', title: 'a' });
      const b = await brain.createSession({ directory: '/proj', kind: 'think', profile: 'readonly', title: 'b' });
      expect(rootCreates(client)).toHaveLength(1);
      // Never prompted, so the user's `serve --service` never resumes anything under it (S1).
      // In the child's folder: a v2 child runs in its parent's folder, whatever it asks for.
      expect(rootCreates(client)[0]).toMatchObject({ title: 'Yuri', location: { directory: '/proj' }, metadata: { yuri: { owner: 'yuri', kind: 'root' } } });
      expect(rootCreates(client)[0].parentID).toBeUndefined();
      expect(childCreates(client).every((i) => i.parentID === 'ses_root1' && i.location.directory === '/proj')).toBe(true);
      expect(h.readRoot()).toEqual({ db: userOpencodeDb(h.home), roots: { '/proj': 'ses_root1' } });
      expect(fs.statSync(h.rootFile).mode & 0o777).toBe(0o600);
      expect([a, b]).toEqual(['ses_1', 'ses_2']);
    } finally {
      h.done();
    }
  });

  it("reuses a recorded root that still exists in that folder", async () => {
    const h = withHome({ roots: { '/p': 'ses_kept' } });
    try {
      const client = fakeClient();
      getFrom(client, { ses_kept: rootInfo('ses_kept', '/p') });
      ({ brain } = makeBrain(client, { home: h.home }));
      await brain.createSession({ directory: '/p', kind: 'think', profile: 'readonly', title: 'x' });
      expect(client.session.get).toHaveBeenCalledWith({ sessionID: 'ses_kept' });
      expect(rootCreates(client)).toHaveLength(0);
      expect(client.session.list).not.toHaveBeenCalled();
      expect(childCreates(client)[0].parentID).toBe('ses_kept');
    } finally {
      h.done();
    }
  });

  it('a recorded root in ANOTHER folder (or not a live root) is not reused', async () => {
    const bad: Array<[string, any]> = [
      ['elsewhere', rootInfo('ses_x', '/somewhere/else')],
      ['no location', { ...rootInfo('ses_x', '/p'), location: undefined }],
      ['not a root', { ...rootInfo('ses_x', '/p'), metadata: { yuri: { owner: 'yuri', kind: 'think' } } }],
      ['has a parent', rootInfo('ses_x', '/p', { parentID: 'ses_other' })],
      ['archived', rootInfo('ses_x', '/p', { time: { created: 1, archived: 9 } })],
    ];
    for (const [why, info] of bad) {
      const h = withHome({ roots: { '/p': 'ses_x' } });
      try {
        const client = fakeClient();
        getFrom(client, { ses_x: info });
        ({ brain } = makeBrain(client, { home: h.home }));
        await brain.createSession({ directory: '/p', kind: 'think', profile: 'readonly', title: 'x' });
        expect(rootCreates(client), why).toHaveLength(1);
        expect(rootCreates(client)[0].location, why).toEqual({ directory: '/p' });
        expect(childCreates(client)[0].parentID, why).toBe('ses_root1');
        expect(h.readRoot().roots['/p'], why).toBe('ses_root1');
      } finally {
        await brain?.shutdown();
        brain = null;
        h.done();
      }
    }
  });

  it('migrates an old single-root record to the think folder, and gives another folder its own root', async () => {
    const h = withHome({ rootSessionId: 'ses_old' });
    try {
      const client = fakeClient();
      getFrom(client, { ses_old: rootInfo('ses_old', h.thinkDir) });
      ({ brain } = makeBrain(client, { home: h.home }));
      await brain.createSession({ directory: h.thinkDir, kind: 'think', profile: 'readonly', title: 'x' });
      expect(rootCreates(client)).toHaveLength(0);
      expect(childCreates(client)[0].parentID).toBe('ses_old');
      await brain.createSession({ directory: '/proj', kind: 'job', profile: 'readonly', title: 'study' });
      expect(client.session.get).not.toHaveBeenCalledWith({ sessionID: 'ses_root1' });
      expect(rootCreates(client)).toHaveLength(1);
      expect(rootCreates(client)[0].location).toEqual({ directory: '/proj' });
      expect(childCreates(client)[1]).toMatchObject({ parentID: 'ses_root1', location: { directory: '/proj' } });
      expect(h.readRoot()).toEqual({ db: userOpencodeDb(h.home), roots: { [h.thinkDir]: 'ses_old', '/proj': 'ses_root1' } });
    } finally {
      h.done();
    }
  });

  it('a root file for a different db is ignored', async () => {
    const h = withHome({ roots: { '/p': 'ses_other_db' }, db: '/somewhere/else/opencode.db' });
    try {
      const client = fakeClient();
      ({ brain } = makeBrain(client, { home: h.home }));
      await brain.createSession({ directory: '/p', kind: 'think', profile: 'readonly', title: 'x' });
      expect(client.session.get).not.toHaveBeenCalledWith({ sessionID: 'ses_other_db' });
      expect(rootCreates(client)).toHaveLength(1);
      expect(h.readRoot()).toEqual({ db: userOpencodeDb(h.home), roots: { '/p': 'ses_root1' } });
    } finally {
      h.done();
    }
  });

  it("finds an existing root by its metadata AND folder before creating one", async () => {
    const h = withHome();
    try {
      const client = fakeClient();
      client.session.list.mockResolvedValue({
        data: [
          { id: 'ses_users_yuri_named', title: 'Yuri', location: { directory: '/p' }, metadata: {} },
          rootInfo('ses_wrong_folder', '/elsewhere'),
          rootInfo('ses_old_root', '/p'),
        ],
        cursor: {},
      });
      ({ brain } = makeBrain(client, { home: h.home }));
      await brain.createSession({ directory: '/p', kind: 'think', profile: 'readonly', title: 'x' });
      expect(client.session.list).toHaveBeenCalledWith({ parentID: null, directory: '/p', search: 'Yuri', archived: false, limit: 50 });
      expect(rootCreates(client)).toHaveLength(0);
      expect(childCreates(client)[0].parentID).toBe('ses_old_root');
      expect(h.readRoot().roots).toEqual({ '/p': 'ses_old_root' });
    } finally {
      h.done();
    }
  });

  it('crowded list without the root → creates exactly one new root and persists it', async () => {
    const h = withHome();
    try {
      const client = fakeClient();
      client.session.list.mockResolvedValue({
        data: [
          { id: 'ses_a', title: 'Yuri notes', location: { directory: '/p' }, metadata: {} },
          { id: 'ses_b', title: 'Yuri', location: { directory: '/p' }, metadata: { yuri: { owner: 'yuri', kind: 'think' } } },
          rootInfo('ses_c', '/p', { parentID: 'ses_x' }),
          rootInfo('ses_d', '/p', { time: { archived: 5 } }),
          { ...rootInfo('ses_e', '/p'), metadata: { yuri: { owner: 'someone', kind: 'root' } } },
          rootInfo('ses_f', '/other'),
        ],
        cursor: {},
      });
      ({ brain } = makeBrain(client, { home: h.home }));
      await Promise.all([
        brain.createSession({ directory: '/p', kind: 'think', profile: 'readonly', title: 'x' }),
        brain.createSession({ directory: '/p', kind: 'think', profile: 'readonly', title: 'y' }),
      ]);
      expect(rootCreates(client)).toHaveLength(1);
      expect(h.readRoot()).toEqual({ db: userOpencodeDb(h.home), roots: { '/p': 'ses_root1' } });
    } finally {
      h.done();
    }
  });

  it('two folders at once → two roots, one each; the same folder again → no new root', async () => {
    const h = withHome();
    try {
      const client = fakeClient();
      ({ brain } = makeBrain(client, { home: h.home }));
      await Promise.all([
        brain.createSession({ directory: '/a', kind: 'job', profile: 'readonly', title: 'a1' }),
        brain.createSession({ directory: '/b', kind: 'job', profile: 'readonly', title: 'b1' }),
        brain.createSession({ directory: '/a', kind: 'job', profile: 'readonly', title: 'a2' }),
      ]);
      await brain.createSession({ directory: '/b/sub/..', kind: 'think', profile: 'readonly', title: 'b2' });
      const roots = rootCreates(client);
      expect(roots.map((r) => r.location.directory).sort()).toEqual(['/a', '/b']);
      const rootOf = (dir: string) => `ses_root${roots.findIndex((r) => r.location.directory === dir) + 1}`;
      for (const c of childCreates(client)) expect(c.parentID, c.title).toBe(rootOf(c.location.directory));
      // A folder is compared after path.resolve, so '/b/sub/..' is '/b'.
      expect(childCreates(client).find((c) => c.title === 'Yuri · b2')?.location).toEqual({ directory: '/b' });
      expect(h.readRoot().roots).toEqual({ '/a': rootOf('/a'), '/b': rootOf('/b') });
    } finally {
      h.done();
    }
  });

  it('isOwnSession: in-memory, then metadata.yuri.owner, then a parent that is hers', async () => {
    const client = fakeClient();
    ({ brain } = makeBrain(client));
    const mine = await brain.createSession({ directory: '/p', kind: 'think', profile: 'readonly', title: 'x' });
    expect(brain.isOwnSession(mine)).toBe(true); // in memory

    const created = fx('session-created'); // metadata.yuri.owner = 'yuri', no parent
    expect(brain.isOwnSession(created.data.sessionID)).toBe(false);
    brain.dispatchEvent(created);
    expect(brain.isOwnSession(created.data.sessionID)).toBe(true);

    const child = (id: string, parentID: string) => brain!.dispatchEvent({ type: 'session.created', data: { sessionID: id, parentID } });
    child('ses_child', created.data.sessionID);
    child('ses_grand', 'ses_child');
    child('ses_user_child', 'ses_users');
    expect(brain.isOwnSession('ses_child')).toBe(true);
    expect(brain.isOwnSession('ses_grand')).toBe(true);
    expect(brain.isOwnSession('ses_user_child')).toBe(false);
    expect(brain.isOwnSession('ses_users')).toBe(false);
  });
});

describe('think', () => {
  /** prompt() → the run's events, as opencode streams them after accepting the input. */
  function onPrompt(client: FakeClient, b: OpencodeBrain, run: (sid: string, call: number) => void) {
    let call = 0;
    client.session.prompt.mockImplementation(async (i: any) => {
      const n = ++call;
      setTimeout(() => run(i.sessionID, n), 0);
      return {};
    });
    void b;
  }

  it('consult prompts, waits and returns the last assistant text', async () => {
    const client = fakeClient();
    const { brain: b } = makeBrain(client);
    brain = b;
    onPrompt(client, b, (sid) => {
      b.dispatchEvent(ev('session.step.started', sid));
      b.dispatchEvent(forSession('session-execution-succeeded', sid));
    });
    const answer = await b.consult('say the output');
    expect(answer).toBe('Output:\n\n```\nhi\n```');
    const prompt = client.session.prompt.mock.calls[0][0] as any;
    expect(prompt).toEqual({ sessionID: 'ses_1', text: 'say the output' });
    // Newest first (S5): the first assistant with text is the answer.
    expect(client.message.list).toHaveBeenCalledWith(expect.objectContaining({ sessionID: 'ses_1' }));
    const think = client.session.create.mock.calls.map((c) => c[0] as any).find((i) => i.metadata.yuri.kind === 'think');
    expect(think).toMatchObject({ title: 'Yuri · say the output', permissions: profileRules('readonly') });
    expect(think.location.directory).toEqual(expect.any(String));
  });

  it('a think can carry the workers the user named', async () => {
    const client = fakeClient();
    const { brain: b } = makeBrain(client);
    brain = b;
    onPrompt(client, b, (sid) => {
      b.dispatchEvent(ev('session.step.started', sid));
      b.dispatchEvent(forSession('session-execution-succeeded', sid));
    });
    await b.consult('ask claude', '', { workers: ['claude'] });
    const create = client.session.create.mock.calls.map((c) => c[0] as any).find((i) => i.metadata.yuri.kind === 'think');
    expect(create).toMatchObject({ metadata: { yuri: { workers: ['claude'] } }, permissions: profileRules('readonly') });
  });

  it('records step.ended spend per session (fixture totals)', () => {
    const { brain: b } = makeBrain(fakeClient());
    brain = b;
    const events = fx('events-shell-run') as any[];
    const steps = events.filter((e) => e.type === 'session.step.ended');
    expect(steps.length).toBeGreaterThan(0);
    let want: Usage | null = null;
    for (const e of steps) { const x = fromOpencodeStep(e.data)!; want = want ? addUsage(want, x) : x; }
    for (const e of events) b.dispatchEvent(e);
    expect(b.takeUsage([steps[0].data.sessionID])).toEqual(want);
    expect(b.takeUsage([steps[0].data.sessionID])).toBeNull();
  });

  it('ignores step.ended from sessions that are not hers', () => {
    const { brain: b } = makeBrain(fakeClient());
    brain = b;
    const stepEnd = (sid: string) => ({ type: 'session.step.ended', data: { sessionID: sid, cost: 1, tokens: { input: 1, output: 1 } } });
    b.dispatchEvent(stepEnd('ses_users'));
    expect(b.takeUsage(['ses_users'])).toBeNull();
    expect((b as any).tally.size).toBe(0);
  });

  it('rolls a subagent child session up into the run session', () => {
    const { brain: b } = makeBrain(fakeClient());
    brain = b;
    const stepEnd = (sid: string, input: number) => ({ type: 'session.step.ended', data: { sessionID: sid, cost: 1, tokens: { input, output: 0 } } });
    b.dispatchEvent({ type: 'session.created', data: { sessionID: 'ses_root', metadata: { yuri: { owner: 'yuri', kind: 'root' } } } });
    b.dispatchEvent({ type: 'session.created', data: { sessionID: 'ses_job', parentID: 'ses_root', metadata: { yuri: { owner: 'yuri', kind: 'job' } } } });
    b.dispatchEvent({ type: 'session.created', data: { sessionID: 'ses_sub', parentID: 'ses_job' } });
    b.dispatchEvent(stepEnd('ses_job', 10));
    b.dispatchEvent(stepEnd('ses_sub', 5));
    expect(b.takeUsage(['ses_job'])).toMatchObject({ costUsd: 2, tokensIn: 15 });
    expect(b.takeUsage(['ses_sub'])).toBeNull();
  });

  it('a think that fell back reports ONE spend record with both sessions summed', async () => {
    vi.useFakeTimers();
    const client = fakeClient();
    client.model.list.mockResolvedValue({
      location: {},
      data: [
        { id: 'first', modelID: 'first', providerID: 'opencode', name: 'First', enabled: true, status: 'active' },
        { id: 'second', modelID: 'second', providerID: 'opencode', name: 'Second', enabled: true, status: 'active' },
      ],
    });
    const { brain: b } = makeBrain(client);
    brain = b;
    const spent: SpendRecord[] = [];
    b.onSpend = (r) => spent.push(r);
    b.configure({ providerID: 'opencode', modelID: 'first' }, [{ providerID: 'opencode', modelID: 'second' }]);
    const step = (sid: string, input: number) => b.dispatchEvent({
      type: 'session.step.ended',
      data: { sessionID: sid, cost: 0.5, tokens: { input, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } },
    });
    onPrompt(client, b, (sid, n) => {
      b.dispatchEvent(ev('session.step.started', sid));
      step(sid, n === 1 ? 100 : 200);
      if (n === 2) b.dispatchEvent(forSession('session-execution-succeeded', sid));
    });
    const answer = b.consult('what is up\nsecond line', '', { timeoutMs: 120_000 });
    await vi.advanceTimersByTimeAsync(40_000);
    await answer;
    expect(spent).toHaveLength(1);
    expect(spent[0]).toMatchObject({
      source: 'think', agent: 'opencode', refId: 'ses_1', label: 'what is up',
      usage: { costUsd: 1, tokensIn: 300, tokensOut: 2, tokensCache: 0 },
    });
  });

  it('consult archives the think session when done', async () => {
    const client = fakeClient();
    const { brain: b } = makeBrain(client);
    brain = b;
    onPrompt(client, b, (sid) => b.dispatchEvent(forSession('session-execution-succeeded', sid)));
    await b.consult('q');
    await waitFor(() => client.session.update.mock.calls.length > 0);
    expect(client.session.update).toHaveBeenCalledWith({ sessionID: 'ses_1', archived: true });
  });

  it('attemptThink: an aborted signal interrupts the attempt session, expires its card, and never falls back', async () => {
    vi.useFakeTimers();
    const client = fakeClient();
    client.model.list.mockResolvedValue({
      location: {},
      data: [
        { id: 'first', modelID: 'first', providerID: 'opencode', name: 'First', enabled: true, status: 'active' },
        { id: 'second', modelID: 'second', providerID: 'opencode', name: 'Second', enabled: true, status: 'active' },
      ],
    });
    const { brain: b } = makeBrain(client);
    brain = b;
    b.configure({ providerID: 'opencode', modelID: 'first' }, [{ providerID: 'opencode', modelID: 'second' }]);
    const resolved = vi.fn();
    b.onPermissionResolved = resolved;
    b.onPermission = vi.fn();
    onPrompt(client, b, (sid) => { b.dispatchEvent(forSession('permission-asked-shell', sid)); });
    const ac = new AbortController();
    const out = b.attemptThink({
      task: 'q', prompt: 'q', timeoutMs: 120_000, profile: 'readonly', workers: [], model: { model: '' }, trace: [], signal: ac.signal,
    }).catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(100);
    expect(client.session.interrupt).not.toHaveBeenCalled();
    ac.abort();
    await vi.advanceTimersByTimeAsync(2000);
    const err = await out;
    expect((err as Error).name).toBe('AbortError');
    expect(client.session.interrupt).toHaveBeenCalledWith({ sessionID: 'ses_1' });
    expect(resolved).toHaveBeenCalledWith(expect.any(String), 'expired');
    expect(client.session.prompt).toHaveBeenCalledTimes(1);
  });

  it('consult aborts a stalled attempt and falls back to the next model', async () => {
    vi.useFakeTimers();
    const client = fakeClient();
    client.model.list.mockResolvedValue({
      location: {},
      data: [
        { id: 'first', modelID: 'first', providerID: 'opencode', name: 'First', enabled: true, status: 'active' },
        { id: 'second', modelID: 'second', providerID: 'opencode', name: 'Second', enabled: true, status: 'active' },
      ],
    });
    const { brain: b } = makeBrain(client);
    brain = b;
    b.configure({ providerID: 'opencode', modelID: 'first' }, [{ providerID: 'opencode', modelID: 'second' }]);
    onPrompt(client, b, (sid, n) => {
      b.dispatchEvent(ev('session.step.started', sid)); // the model started, then went silent
      if (n === 2) b.dispatchEvent(forSession('session-execution-succeeded', sid));
    });
    const answer = b.consult('q', '', { timeoutMs: 120_000 });
    await vi.advanceTimersByTimeAsync(40_000);
    expect(await answer).toBe('Output:\n\n```\nhi\n```');
    expect(client.session.interrupt).toHaveBeenCalledWith({ sessionID: 'ses_1' });
    const thinks = client.session.create.mock.calls.map((c) => c[0] as any).filter((i) => i.metadata.yuri.kind === 'think');
    expect(thinks.map((i) => i.model)).toEqual([{ id: 'first', providerID: 'opencode' }, { id: 'second', providerID: 'opencode' }]);
  });

  it('consult does not stall-abort during 40 s of pre-first-chunk silence', async () => {
    vi.useFakeTimers();
    const client = fakeClient();
    const { brain: b } = makeBrain(client);
    brain = b;
    client.session.prompt.mockImplementation(async (i: any) => {
      // v2 is silent until the model's first chunk; free models take 20–40 s (S4).
      setTimeout(() => {
        b.dispatchEvent(ev('session.step.started', i.sessionID));
        b.dispatchEvent(forSession('session-text-delta', i.sessionID));
        b.dispatchEvent(forSession('session-execution-succeeded', i.sessionID));
      }, 41_000);
      return {};
    });
    const answer = b.consult('q', '', { timeoutMs: 90_000 });
    await vi.advanceTimersByTimeAsync(42_000);
    expect(await answer).toBe('Output:\n\n```\nhi\n```');
    expect(client.session.interrupt).not.toHaveBeenCalled();
    expect(client.session.create.mock.calls.filter((c: any[]) => c[0].metadata.yuri.kind === 'think')).toHaveLength(1);
  });

  it('consult returns the declined text after a reject', async () => {
    const client = fakeClient();
    const { brain: b } = makeBrain(client);
    brain = b;
    const asked = vi.fn();
    b.onPermission = asked;
    onPrompt(client, b, (sid) => {
      b.dispatchEvent(forSession('permission-asked-shell', sid));
    });
    asked.mockImplementation(async (req) => {
      expect((await b.replyPermission(req.id, 'reject')).ok).toBe(true);
      b.dispatchEvent(forSession('permission-replied', req.sessionId, { reply: 'reject' }));
      // A plain reject ends the run as interrupted (S3).
      b.dispatchEvent(forSession('session-execution-interrupted', req.sessionId));
    });
    expect(await b.consult('rm the thing')).toBe(DECLINED);
    expect(client.permission.reply).toHaveBeenCalledWith({ sessionID: 'ses_1', requestID: 'per_1628256f1001PEVS4gwzf6nSlk', decision: 'reject' });
  });

  it('an attempt waiting 60 s on a pending own permission after step.started is not aborted', async () => {
    vi.useFakeTimers();
    const client = fakeClient();
    const { brain: b } = makeBrain(client);
    brain = b;
    client.session.prompt.mockImplementation(async (i: any) => {
      setTimeout(() => {
        b.dispatchEvent(ev('session.step.started', i.sessionID));
        b.dispatchEvent(forSession('permission-asked-shell', i.sessionID));
      }, 0);
      return {};
    });
    const answer = b.consult('q');
    await vi.advanceTimersByTimeAsync(60_000); // the user takes a minute to decide
    expect(client.session.interrupt).not.toHaveBeenCalled();
    expect(b.listPermissions()).toHaveLength(1);
    b.dispatchEvent(forSession('permission-replied', 'ses_1'));
    b.dispatchEvent(forSession('session-execution-succeeded', 'ses_1'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(await answer).toBe('Output:\n\n```\nhi\n```');
    expect(client.session.create.mock.calls.filter((c: any[]) => c[0].metadata.yuri.kind === 'think')).toHaveLength(1);
  });

  it('an earlier reject does not make a later interrupted run read as declined', async () => {
    const client = fakeClient();
    const { brain: b } = makeBrain(client);
    brain = b;
    const sid = await b.createSession({ directory: '/proj', kind: 'job', profile: 'default', title: 'x' });
    b.dispatchEvent(forSession('permission-replied', sid, { reply: 'reject' }));
    client.session.get.mockResolvedValue({ id: sid });
    client.session.prompt.mockImplementation(async (i: any) => {
      setTimeout(() => b.dispatchEvent(forSession('session-execution-interrupted', i.sessionID, { reason: 'inactivity' })), 0);
      return {};
    });
    await expect(b.runJob('again', '/proj', { resumeSessionId: sid })).rejects.toThrow(/opencode stopped this job \(inactivity\)/);
  });

  it("a think whose session vanished says so in words that fit a think, then falls back", async () => {
    vi.useFakeTimers();
    const client = fakeClient();
    client.nextStream = () => { const s = liveStream(); s.end(); return s; };
    client.model.list.mockResolvedValue({ location: {}, data: [{ providerID: 'p', id: 'm' }] });
    client.session.get.mockImplementation(async (i: any) => { if (i.sessionID === 'ses_1') throw notFound(); return { id: i.sessionID }; });
    const { brain: b } = makeBrain(client);
    brain = b;
    b.configure({ providerID: 'p', modelID: 'm' });
    onPrompt(client, b, (sid) => {
      if (sid === 'ses_1') return; // its session is gone before it ends
      b.dispatchEvent(ev('session.step.started', sid));
      b.dispatchEvent(forSession('session-execution-succeeded', sid));
    });
    const record = vi.spyOn(activityLog, 'record').mockImplementation(() => {});
    const answer = b.consult('say the output');
    await vi.advanceTimersByTimeAsync(4500); // a resubscribe's reconcile finds ses_1 gone
    expect(await answer).toBe('Output:\n\n```\nhi\n```');
    const fallback = record.mock.calls.find((c) => c[0].title === 'think · answered after fallback');
    const trace = ((fallback![0] as any).debug.trace as string[]).join('\n');
    expect(trace).toContain('p/m failed: opencode was restarted while this was running; its session is gone.');
    expect(trace).not.toMatch(/\bjob\b/);
  });

  it('consult answers in words when the server cannot start', async () => {
    const client = fakeClient();
    ({ brain } = makeBrain(client, { ensureServer: vi.fn(async () => { throw new Error('did not become healthy'); }) }));
    const record = vi.spyOn(activityLog, 'record').mockImplementation(() => {});
    try {
      expect(await brain.consult('q')).toMatch(/couldn't reach my reasoning brain/i);
      expect(client.session.prompt).not.toHaveBeenCalled();
    } finally {
      record.mockRestore();
    }
  });
});

// opencode loads its providers a few seconds AFTER its server answers (2026-12-21: the list was read
// in the first second, "provider.updated" came 5 s later). A model check made in that gap saw the
// pinned model's provider missing, dropped the model, and kept that verdict for the whole run.
describe('model checks on a server Yuri just started', () => {
  const PINNED = { location: {}, data: [{ id: 'm', modelID: 'm', providerID: 'p', name: 'M', enabled: true, status: 'active' }] };
  const NOT_LOADED = { location: {}, data: [] };
  const justStarted = () => ({ ensureServer: vi.fn(async () => ({ url: 'http://127.0.0.1:4196', password: 'pw', startedAt: Date.now() })) });
  const succeed = (client: FakeClient, b: OpencodeBrain) =>
    client.session.prompt.mockImplementation(async (i: any) => {
      setTimeout(() => {
        b.dispatchEvent(ev('session.step.started', i.sessionID));
        b.dispatchEvent(forSession('session-execution-succeeded', i.sessionID));
      }, 0);
      return {};
    });
  const modelsOf = (client: FakeClient, kind: string) =>
    client.session.create.mock.calls.map((c) => c[0] as any).filter((i) => i.metadata.yuri.kind === kind).map((i) => i.model);

  it('waits for the providers to load instead of dropping the pinned model', async () => {
    vi.useFakeTimers();
    const client = fakeClient();
    client.model.list.mockResolvedValueOnce(NOT_LOADED).mockResolvedValueOnce(NOT_LOADED).mockResolvedValue(PINNED);
    const { brain: b } = makeBrain(client, justStarted());
    brain = b;
    b.configure({ providerID: 'p', modelID: 'm' });
    succeed(client, b);
    const record = vi.spyOn(activityLog, 'record').mockImplementation(() => {});
    try {
      const answer = b.consult('q');
      await vi.advanceTimersByTimeAsync(5_000);
      await answer;
      expect(modelsOf(client, 'think')).toEqual([{ id: 'm', providerID: 'p' }]);
      expect(record.mock.calls.some((c) => c[0].title === 'Thinker model not available')).toBe(false);
    } finally {
      record.mockRestore();
    }
  });

  it('waits for a tier model the same way', async () => {
    vi.useFakeTimers();
    const client = fakeClient();
    client.model.list.mockResolvedValueOnce(NOT_LOADED).mockResolvedValue(PINNED);
    const { brain: b } = makeBrain(client, justStarted());
    brain = b;
    succeed(client, b);
    const text = b.summarise('Oct 12: talked about the trip.', 600, { model: { model: 'p/m' } });
    await vi.advanceTimersByTimeAsync(5_000);
    await text;
    expect(modelsOf(client, 'summary')).toEqual([{ id: 'm', providerID: 'p' }]);
  });

  it('stops waiting once the server has had time to load, and says the model is missing once', async () => {
    vi.useFakeTimers();
    const client = fakeClient();
    client.model.list.mockResolvedValue(NOT_LOADED);
    const { brain: b } = makeBrain(client, justStarted());
    brain = b;
    b.configure({ providerID: 'p', modelID: 'm' });
    succeed(client, b);
    const record = vi.spyOn(activityLog, 'record').mockImplementation(() => {});
    try {
      const first = b.consult('q');
      await vi.advanceTimersByTimeAsync(20_000);
      await first;
      const calls = client.model.list.mock.calls.length;
      expect(calls).toBeGreaterThan(2);
      const second = b.consult('again');
      await vi.advanceTimersByTimeAsync(1_000);
      await second;
      expect(client.model.list.mock.calls.length).toBe(calls); // the verdict is kept: no second wait
      expect(modelsOf(client, 'think')).toEqual([undefined, undefined]);
      expect(record.mock.calls.filter((c) => c[0].title === 'Thinker model not available')).toHaveLength(1);
    } finally {
      record.mockRestore();
    }
  });

  it('does not wait on a server that was already running', async () => {
    const client = fakeClient();
    client.model.list.mockResolvedValue(NOT_LOADED);
    const { brain: b } = makeBrain(client);
    brain = b;
    b.configure({ providerID: 'p', modelID: 'm' });
    succeed(client, b);
    const record = vi.spyOn(activityLog, 'record').mockImplementation(() => {});
    try {
      await b.consult('q');
      expect(client.model.list).toHaveBeenCalledTimes(1);
      expect(modelsOf(client, 'think')).toEqual([undefined]);
    } finally {
      record.mockRestore();
    }
  });

  it('checks a dropped model again after opencode says its providers changed', async () => {
    const client = fakeClient();
    client.model.list.mockResolvedValueOnce(NOT_LOADED).mockResolvedValue(PINNED);
    const { brain: b } = makeBrain(client);
    brain = b;
    b.configure({ providerID: 'p', modelID: 'm' });
    succeed(client, b);
    const record = vi.spyOn(activityLog, 'record').mockImplementation(() => {});
    try {
      await b.consult('q');
      b.dispatchEvent({ type: 'provider.updated', data: {} });
      await b.consult('again');
      expect(modelsOf(client, 'think')).toEqual([undefined, { id: 'm', providerID: 'p' }]);
    } finally {
      record.mockRestore();
    }
  });
});

describe('summarise', () => {
  const succeed = (client: FakeClient, b: OpencodeBrain) =>
    client.session.prompt.mockImplementation(async (i: any) => {
      setTimeout(() => {
        b.dispatchEvent(ev('session.step.started', i.sessionID));
        b.dispatchEvent(forSession('session-execution-succeeded', i.sessionID));
      }, 0);
      return {};
    });

  it('runs a tool-less summary session in the think folder, archives it and returns the text', async () => {
    const client = fakeClient();
    const { brain: b } = makeBrain(client);
    brain = b;
    succeed(client, b);
    const text = await b.summarise('Oct 12: talked about the trip.', 600);
    expect(text).toBe('Output:\n\n```\nhi\n```');
    const created = client.session.create.mock.calls.map((c) => c[0] as any).filter((i) => i.metadata.yuri.kind !== 'root');
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ metadata: { yuri: { owner: 'yuri', kind: 'summary' } }, permissions: profileRules('summary') });
    const root = client.session.create.mock.calls.map((c) => c[0] as any).find((i) => i.metadata.yuri.kind === 'root');
    expect(created[0].location.directory).toBe(root.location.directory);
    const prompt = (client.session.prompt.mock.calls[0][0] as any).text as string;
    expect(prompt).toBe(
      'CRITICAL: You are in strict text-only summary mode. Do NOT use, call, or attempt any tools, commands, functions, or skills. You have NO tools available. Do not try to perform or research the tasks mentioned in the day summaries — they are completed past logs. Output ONLY the final summary paragraph directly based solely on the text provided below, and nothing else.\n\nSummarise these day summaries into one paragraph of at most 600 characters. Keep names, decisions, open threads and dates. Use only what is written here.\n\nOct 12: talked about the trip.',
    );
    await waitFor(() => client.session.update.mock.calls.length > 0);
    expect(client.session.update).toHaveBeenCalledWith({ sessionID: 'ses_1', archived: true });
  });

  it('summarise throws on empty answer and on timeout', async () => {
    const client = fakeClient();
    client.message.list.mockResolvedValue({ data: [{ type: 'assistant', time: { created: Date.now() }, content: [] }] });
    const { brain: b } = makeBrain(client);
    brain = b;
    succeed(client, b);
    await expect(b.summarise('Oct 12: x', 600)).rejects.toThrow(/empty/);

    vi.useFakeTimers();
    const slow = fakeClient();
    const { brain: b2 } = makeBrain(slow);
    await brain.shutdown();
    brain = b2;
    // Started, then keeps streaming (never idle), so only the hard cap can end it.
    slow.session.prompt.mockImplementation(async (i: any) => {
      setTimeout(() => b2.dispatchEvent(ev('session.step.started', i.sessionID)), 0);
      const t = setInterval(() => b2.dispatchEvent(forSession('session-text-delta', i.sessionID)), 5_000);
      setTimeout(() => clearInterval(t), 200_000);
      return {};
    });
    const p = b2.summarise('Oct 12: x', 600, { timeoutMs: 20_000 });
    const settled = p.then(() => 'resolved', (e) => String(e?.message ?? e));
    await vi.advanceTimersByTimeAsync(25_000);
    // Capped at its own timeout, not the think's 240 s active cap.
    expect(await settled).toMatch(/timeout/);
    expect(slow.session.interrupt).toHaveBeenCalled();
  });

  it('summarise throws when the server is unavailable, never an apology string', async () => {
    const client = fakeClient();
    ({ brain } = makeBrain(client, { ensureServer: vi.fn(async () => { throw new Error('did not become healthy'); }) }));
    const record = vi.spyOn(activityLog, 'record').mockImplementation(() => {});
    await expect(brain.summarise('Oct 12: x', 600)).rejects.toThrow();
    expect(client.session.prompt).not.toHaveBeenCalled();
    record.mockRestore();
  });

  it('sessionKind reads the kind from what she created, else from the server', async () => {
    const client = fakeClient();
    const { brain: b } = makeBrain(client);
    brain = b;
    const sid = await b.createSession({ directory: '/w', kind: 'summary', profile: 'summary', title: 'x' });
    expect(await b.sessionKind(sid)).toBe('summary');
    client.session.get.mockResolvedValueOnce({ id: 'ses_other', metadata: { yuri: { owner: 'yuri', kind: 'think' } } });
    expect(await b.sessionKind('ses_other')).toBe('think');
    expect(await b.sessionKind('ses_theirs')).toBeUndefined();
  });
});

describe('judge', () => {
  it('sends exactly the judgment prompt in a summary session and archives it', async () => {
    const client = fakeClient();
    const { brain: b } = makeBrain(client); brain = b;
    client.session.prompt.mockImplementation(async (i: any) => {
      setTimeout(() => { b.dispatchEvent(ev('session.step.started', i.sessionID)); b.dispatchEvent(forSession('session-execution-succeeded', i.sessionID)); }, 0);
      return {};
    });
    const prompt = 'Return JSON verdict only.';
    await b.judge(prompt, { timeoutMs: 15_000, model: { model: '' } });
    expect((client.session.prompt.mock.calls[0]![0] as any).text).toBe(prompt);
    const created = client.session.create.mock.calls.map((c) => c[0] as any).filter((i) => i.metadata.yuri.kind !== 'root');
    expect(created[0]).toMatchObject({ metadata: { yuri: { kind: 'summary' } }, permissions: profileRules('summary') });
    expect(client.session.update).toHaveBeenCalledWith({ sessionID: 'ses_1', archived: true });
  });
});

describe('permissions and forms', () => {
  it('routes permission.asked for own sessions to onPermission; ignores others', async () => {
    const client = fakeClient();
    ({ brain } = makeBrain(client));
    const own = vi.fn();
    brain.onPermission = own;
    await brain.ensureServer();
    const sid = await brain.createSession({ directory: '/proj', kind: 'job', profile: 'default', title: 'x' });
    const asked = forSession('permission-asked-shell', sid);
    brain.dispatchEvent(asked);
    brain.dispatchEvent(asked); // the reconcile list overlaps the stream
    expect(own).toHaveBeenCalledTimes(1);
    expect(own.mock.calls[0][0]).toMatchObject({ id: asked.data.id, sessionId: sid, kind: 'bash', target: 'echo hi', directory: asked.location.directory });
    expect(brain.listPermissions().map((p) => p.id)).toEqual([asked.data.id]);

    // Someone else's session on her server (e.g. `opencode --server` by the user): looked up, not hers.
    brain.dispatchEvent(forSession('permission-asked-shell', 'ses_users', { id: 'per_users' }));
    await tick(); await tick();
    expect(own).toHaveBeenCalledTimes(1);

    // A session from before a daemon restart is still hers by its metadata.
    client.session.get.mockImplementation(async (i: any) => ({ id: i.sessionID, metadata: { yuri: { owner: 'yuri', kind: 'job' } } }));
    brain.dispatchEvent(forSession('permission-asked-shell', 'ses_earlier', { id: 'per_earlier' }));
    await waitFor(() => own.mock.calls.length === 2);
    expect(own.mock.calls[1][0]).toMatchObject({ id: 'per_earlier', sessionId: 'ses_earlier' });

    const resolved = vi.fn();
    brain.onPermissionResolved = resolved;
    brain.dispatchEvent(forSession('permission-replied', sid, { requestID: asked.data.id }));
    expect(resolved).toHaveBeenCalledWith(asked.data.id, 'once');
    expect(brain.listPermissions().map((p) => p.id)).toEqual(['per_earlier']);
  });

  it('replyPermission sends session.permission.reply with decision', async () => {
    const client = fakeClient();
    ({ brain } = makeBrain(client));
    const sid = await brain.createSession({ directory: '/proj', kind: 'job', profile: 'default', title: 'x' });
    const asked = forSession('permission-asked-shell', sid);
    brain.dispatchEvent(asked);
    expect(await brain.replyPermission(asked.data.id, 'once')).toEqual({ ok: true });
    // The 2.1.2 client exposes it as permission.reply (route /api/session/{id}/permission/{rid}).
    expect(client.permission.reply).toHaveBeenCalledWith({ sessionID: sid, requestID: asked.data.id, decision: 'once' });
    expect((await brain.replyPermission('per_unknown', 'once')).ok).toBe(false);
    expect(client.permission.reply).toHaveBeenCalledTimes(1);
    client.permission.reply.mockRejectedValueOnce(new Error('boom'));
    expect(await brain.replyPermission(asked.data.id, 'always')).toEqual({ ok: false, error: 'boom' });
  });

  it('replyPermission still works while the client is dropped', async () => {
    const client = fakeClient();
    const { brain: b, ensureServer } = makeBrain(client);
    brain = b;
    await b.ensureServer();
    const sid = await b.createSession({ directory: '/proj', kind: 'job', profile: 'default', title: 'x' });
    b.dispatchEvent(forSession('permission-asked-shell', sid));
    (b as any).client = null;
    (b as any).serverPromise = null;
    expect(await b.replyPermission('per_1628256f1001PEVS4gwzf6nSlk', 'once')).toEqual({ ok: true });
    expect(ensureServer).toHaveBeenCalledTimes(2);
  });

  it('routes form.created for own sessions to onForm', async () => {
    const client = fakeClient();
    ({ brain } = makeBrain(client));
    const onForm = vi.fn();
    const onFormResolved = vi.fn();
    brain.onForm = onForm;
    brain.onFormResolved = onFormResolved;
    const sid = await brain.createSession({ directory: '/proj', kind: 'job', profile: 'default', title: 'x' });
    const created = forSession('form-created', sid);
    brain.dispatchEvent(created);
    brain.dispatchEvent(created);
    brain.dispatchEvent(forSession('form-created', 'ses_users', { form: { ...created.data.form, id: 'frm_users', sessionID: 'ses_users' } }));
    await tick(); await tick();
    expect(onForm).toHaveBeenCalledTimes(1);
    const form = onForm.mock.calls[0][0];
    expect(form).toMatchObject({ id: created.data.form.id, sessionId: sid, title: 'Questions', fields: [{ name: 'q0', kind: 'choice', options: ['Red', 'Blue'] }] });
    expect(brain.listForms().map((f) => f.id)).toEqual([created.data.form.id]);

    // The UI answers through the prefixed id (forms.ts isYuriFormId); the raw id works too.
    expect(await brain.replyForm(`yuri-form-${form.id}`, { q0: 'Blue' })).toBe(true);
    expect(client.session.form.reply).toHaveBeenCalledWith({ sessionID: sid, formID: form.id, answer: { q0: 'Blue' } });
    expect(await brain.replyForm('frm_nope', { q0: 'Blue' })).toBe(false);

    brain.dispatchEvent({ type: 'form.replied', data: { id: form.id, sessionID: sid, answer: { q0: 'Blue' } } });
    expect(onFormResolved).toHaveBeenCalledWith(form.id);
    expect(brain.listForms()).toEqual([]);
  });
});

describe('the event stream', () => {
  it('starts one event watcher however many callers connect at once', async () => {
    const client = fakeClient();
    ({ brain } = makeBrain(client));
    await Promise.all([brain.ensureServer(), brain.ensureServer(), brain.ensureServer()]);
    await tick();
    expect(client.event.subscribe).toHaveBeenCalledTimes(1);
  });

  it('resubscribes after a clean stream end, with backoff, and never hot-loops', async () => {
    vi.useFakeTimers();
    const client = fakeClient();
    client.nextStream = () => { const s = liveStream(); s.end(); return s; };
    const { brain: b, ensureServer } = makeBrain(client);
    brain = b;
    await b.ensureServer();
    await vi.advanceTimersByTimeAsync(0);
    expect(client.event.subscribe).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1900);
    expect(client.event.subscribe).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(client.event.subscribe).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(4100); // backoff doubled to 4 s
    expect(client.event.subscribe).toHaveBeenCalledTimes(3);
    expect(ensureServer).toHaveBeenCalledTimes(1);
    expect(b.status.state).toBe('ready');
  });

  it('reconciles after resubscribe', async () => {
    vi.useFakeTimers();
    const client = fakeClient();
    client.nextStream = () => { const s = liveStream(); s.end(); return s; };
    const { brain: b } = makeBrain(client);
    brain = b;
    const own = vi.fn();
    b.onPermission = own;
    const sid = await b.createSession({ directory: '/proj', kind: 'job', profile: 'default', title: 'x' });
    await vi.advanceTimersByTimeAsync(0);
    // Asked while nobody was listening: only the catch-up list has it.
    client.permission.request.list.mockImplementation(async (i: any) => ({
      location: i?.location ?? {},
      data: i?.location?.directory === '/proj' ? [{ id: 'per_missed', sessionID: sid, action: 'shell', resources: ['ls'], save: ['ls *'] }] : [],
    }));
    await vi.advanceTimersByTimeAsync(2100); // resubscribe 1
    expect(own).toHaveBeenCalledTimes(1);
    expect(own.mock.calls[0][0]).toMatchObject({ id: 'per_missed', sessionId: sid, directory: '/proj', kind: 'bash' });
    expect(client.permission.request.list).toHaveBeenCalledWith({ location: { directory: '/proj' } });
    await vi.advanceTimersByTimeAsync(4100); // resubscribe 2: same request, not offered twice
    expect(client.event.subscribe.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(own).toHaveBeenCalledTimes(1);
  });

  it('reconcile resolves delivered cards the server no longer lists, and keeps them when a list fails', async () => {
    vi.useFakeTimers();
    const client = fakeClient();
    client.nextStream = () => { const s = liveStream(); s.end(); return s; };
    const { brain: b } = makeBrain(client);
    brain = b;
    const resolved = vi.fn();
    const formResolved = vi.fn();
    b.onPermissionResolved = resolved;
    b.onFormResolved = formResolved;
    const sid = await b.createSession({ directory: '/proj', kind: 'job', profile: 'default', title: 'x' });
    await vi.advanceTimersByTimeAsync(0);
    const asked = { ...forSession('permission-asked-shell', sid), location: { directory: '/proj' } };
    const created = { ...forSession('form-created', sid), location: { directory: '/proj' } };
    b.dispatchEvent(asked);
    b.dispatchEvent(created);
    expect(b.listPermissions()).toHaveLength(1);
    expect(b.listForms()).toHaveLength(1);

    // The lists cannot be read: nothing is judged gone.
    client.permission.request.list.mockRejectedValue(new Error('down'));
    client.form.list.mockRejectedValue(new Error('down'));
    await vi.advanceTimersByTimeAsync(2100); // resubscribe 1
    expect(resolved).not.toHaveBeenCalled();
    expect(formResolved).not.toHaveBeenCalled();

    // Answered (or the session ended) while nobody listened: the server lists neither any more.
    client.permission.request.list.mockResolvedValue({ location: {}, data: [] });
    client.form.list.mockResolvedValue({ location: {}, data: [] });
    await vi.advanceTimersByTimeAsync(4100); // resubscribe 2
    expect(resolved).toHaveBeenCalledWith(asked.data.id, 'expired');
    expect(formResolved).toHaveBeenCalledWith(created.data.form.id);
    expect(b.listPermissions()).toEqual([]);
    expect(b.listForms()).toEqual([]);
  });

  it('a root reused by realpath adds its stored folder to the reconcile folders', async () => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'brain-rp-')));
    try {
      const real = path.join(base, 'real');
      fs.mkdirSync(real);
      const link = path.join(base, 'link');
      fs.symlinkSync(real, link);
      const client = fakeClient();
      client.session.list.mockResolvedValue({
        data: [{ id: 'ses_rootR', metadata: { yuri: { owner: 'yuri', kind: 'root' } }, location: { directory: real } }],
        cursor: {},
      });
      ({ brain } = makeBrain(client));
      await brain.ensureServer();
      await brain.createSession({ directory: link, kind: 'job', profile: 'default', title: 'x' });
      expect((client.session.create.mock.calls.at(-1)![0] as any).parentID).toBe('ses_rootR');
      client.permission.request.list.mockClear();
      await (brain as any).reconcile(client);
      const dirs = client.permission.request.list.mock.calls.map((c) => (c[0] as any).location.directory);
      expect(dirs).toEqual(expect.arrayContaining([link, real]));
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('a stream error clears the client, re-ensures and resubscribes', async () => {
    vi.useFakeTimers();
    const client = fakeClient();
    let first = true;
    client.nextStream = () => {
      const s = liveStream();
      if (first) { first = false; s.fail(new Error('Transport: fetch failed')); }
      return s;
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { brain: b, ensureServer } = makeBrain(client);
      brain = b;
      await b.ensureServer();
      await vi.advanceTimersByTimeAsync(0);
      expect((b as any).client).toBeNull();
      expect(b.status.state).toBe('ready'); // reconnecting is not idle
      await vi.advanceTimersByTimeAsync(2100);
      expect(ensureServer).toHaveBeenCalledTimes(2);
      expect(client.event.subscribe).toHaveBeenCalledTimes(2);
      expect((b as any).client).not.toBeNull();
    } finally {
      warn.mockRestore();
    }
  });

  it('a lasting outage records one error, reports failed, then one recovery', async () => {
    vi.useFakeTimers();
    const record = vi.spyOn(activityLog, 'record').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const client = fakeClient();
      let first = true;
      client.nextStream = () => { const s = liveStream(); if (first) { first = false; s.fail(new Error('down')); } return s; };
      let up = true;
      const ensureServer = vi.fn(async () => {
        if (!up) throw new Error('did not become healthy');
        return { url: 'http://127.0.0.1:4196', password: 'pw' };
      });
      const { brain: b } = makeBrain(client, { ensureServer });
      brain = b;
      await b.ensureServer();
      up = false;
      await vi.advanceTimersByTimeAsync(0);
      const titles = () => record.mock.calls.map((c) => c[0].title);
      await vi.advanceTimersByTimeAsync(2100);
      await vi.advanceTimersByTimeAsync(4100);
      await vi.advanceTimersByTimeAsync(8100);
      expect(ensureServer.mock.calls.length).toBeGreaterThanOrEqual(4);
      expect(titles().filter((t) => t === 'opencode · unavailable')).toHaveLength(1);
      expect(b.status.state).toBe('failed');
      up = true;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(titles().filter((t) => t === 'opencode · reconnected')).toHaveLength(1);
      expect(titles().filter((t) => t === 'opencode · unavailable')).toHaveLength(1);
      expect(b.status.state).toBe('ready');
    } finally {
      record.mockRestore();
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it('an ensure finishing after shutdown does not start a new watcher', async () => {
    const client = fakeClient();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const ensureServer = vi.fn(async () => { await gate; return { url: 'http://127.0.0.1:4196', password: 'pw' }; });
    const { brain: b } = makeBrain(client, { ensureServer });
    brain = b;
    const pending = b.ensureServer();
    await b.shutdown();
    release();
    await pending;
    await tick();
    expect(client.event.subscribe).not.toHaveBeenCalled();
  });

  it('shutdown stops the supervising loop', async () => {
    vi.useFakeTimers();
    const client = fakeClient();
    client.nextStream = () => { const s = liveStream(); s.end(); return s; };
    const { brain: b } = makeBrain(client);
    brain = b;
    await b.ensureServer();
    await vi.advanceTimersByTimeAsync(0);
    await b.shutdown();
    const calls = client.event.subscribe.mock.calls.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(client.event.subscribe.mock.calls.length).toBe(calls);
  });
});

describe('connecting', () => {
  it('memoizes the ensure so concurrent callers never double-start', async () => {
    const client = fakeClient();
    const { brain: b, ensureServer } = makeBrain(client);
    brain = b;
    await Promise.all([b.ensureServer(), b.ensureServer(), b.ensureServer()]);
    expect(ensureServer).toHaveBeenCalledTimes(1);
  });

  it('clears the memo on failure so a later call retries, and records the failure', async () => {
    const client = fakeClient();
    const ensureServer = vi.fn()
      .mockRejectedValueOnce(new Error('did not become healthy'))
      .mockResolvedValue({ url: 'http://127.0.0.1:4196', password: 'pw' });
    const { brain: b } = makeBrain(client, { ensureServer });
    brain = b;
    const record = vi.spyOn(activityLog, 'record').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await b.ensureServer()).toBeNull();
      expect(record).toHaveBeenCalledWith(expect.objectContaining({ kind: 'error', status: 'failed', title: 'opencode · unavailable' }));
      b.reset();
      expect(await b.ensureServer()).not.toBeNull();
      expect(ensureServer).toHaveBeenCalledTimes(2);
    } finally {
      record.mockRestore();
      error.mockRestore();
    }
  });

  it('maps a version mismatch to version_mismatch, once', async () => {
    const client = fakeClient();
    const ensureServer = vi.fn(async () => { throw new BrainVersionMismatch('20270101000000_x', true); });
    const { brain: b } = makeBrain(client, { ensureServer });
    brain = b;
    const states: unknown[] = [];
    b.setOnStatusChange((s) => states.push(s));
    const record = vi.spyOn(activityLog, 'record').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await b.ensureServer()).toBeNull();
      expect(b.status).toEqual({ state: 'version_mismatch', found: '20270101000000_x', schema: true });
      b.reset();
      expect(await b.ensureServer()).toBeNull();
      expect(states).toEqual([{ state: 'version_mismatch', found: '20270101000000_x', schema: true }]);
      expect(record.mock.calls.filter((c) => c[0].kind === 'error')).toHaveLength(1);
      expect(record).toHaveBeenCalledWith(expect.objectContaining({ title: 'opencode · version mismatch', detail: "Your opencode is newer than Yuri's. Yuri needs an update." }));
    } finally {
      record.mockRestore();
      error.mockRestore();
    }
  });

  it('reports a failed yuri plugin or a disconnected yuri MCP after start', async () => {
    vi.useFakeTimers();
    const client = fakeClient();
    client.plugin.list.mockResolvedValue({ location: {}, data: [{ id: 'yuri', source: {}, features: {}, state: { status: 'failed', error: 'Plugin must export a default definition' } }] });
    client.mcp.list.mockResolvedValue(fx('mcp-list')); // no `yuri` among them
    const record = vi.spyOn(activityLog, 'record').mockImplementation(() => {});
    try {
      const { brain: b } = makeBrain(client);
      brain = b;
      await b.ensureServer();
      // A missing yuri MCP is only reported once opencode has had MCP_SETTLE_MS to load it.
      await vi.advanceTimersByTimeAsync(MCP_SETTLE_MS + 5_000);
      const errors = () => record.mock.calls.map((c) => c[0]).filter((e) => e.kind === 'error');
      expect(errors().map((e) => e.title)).toEqual([
        "Yuri's opencode plugin didn't load: Plugin must export a default definition",
        "opencode can't reach Yuri's connectors",
      ]);
      expect(errors().every((e) => e.status === 'failed')).toBe(true);
      // Think keeps working without them.
      client.session.prompt.mockImplementation(async (i: any) => {
        setTimeout(() => b.dispatchEvent(forSession('session-execution-succeeded', i.sessionID)), 0);
        return {};
      });
      const answer = b.consult('q');
      await vi.advanceTimersByTimeAsync(2000);
      expect(await answer).toBe('Output:\n\n```\nhi\n```');
    } finally {
      record.mockRestore();
    }
  });

  it('does not report a yuri MCP that is still loading (absent for a while after a start)', async () => {
    vi.useFakeTimers();
    const client = fakeClient();
    const t0 = Date.now();
    // opencode lists the location's MCPs only after the user's own (npx) ones load: ~20 s here.
    client.mcp.list.mockImplementation(async () => (Date.now() - t0 < 20_000
      ? fx('mcp-list')
      : { location: {}, data: [{ name: 'yuri', status: { status: 'connected' } }] }));
    const record = vi.spyOn(activityLog, 'record').mockImplementation(() => {});
    try {
      ({ brain } = makeBrain(client));
      await brain.ensureServer();
      await vi.advanceTimersByTimeAsync(MCP_SETTLE_MS + 5_000);
      expect(record.mock.calls.filter((c) => c[0].kind === 'error')).toHaveLength(0);
    } finally {
      record.mockRestore();
    }
  });

  it('reports a yuri MCP that opencode says failed at once, without waiting out the window', async () => {
    vi.useFakeTimers();
    const client = fakeClient();
    client.mcp.list.mockResolvedValue({ location: {}, data: [{ name: 'yuri', status: { status: 'failed' } }] });
    const record = vi.spyOn(activityLog, 'record').mockImplementation(() => {});
    try {
      ({ brain } = makeBrain(client));
      await brain.ensureServer();
      await vi.advanceTimersByTimeAsync(3_000);
      const errors = record.mock.calls.map((c) => c[0]).filter((e) => e.kind === 'error');
      expect(errors).toEqual([expect.objectContaining({
        title: "opencode can't reach Yuri's connectors",
        detail: expect.stringContaining('is failed'),
      })]);
    } finally {
      record.mockRestore();
    }
  });

  it('is quiet when the plugin is active and the yuri MCP is connected', async () => {
    const client = fakeClient();
    const record = vi.spyOn(activityLog, 'record').mockImplementation(() => {});
    try {
      ({ brain } = makeBrain(client));
      await brain.ensureServer();
      await waitFor(() => client.mcp.list.mock.calls.length > 0);
      await tick();
      expect(record.mock.calls.filter((c) => c[0].kind === 'error')).toHaveLength(0);
    } finally {
      record.mockRestore();
    }
  });

  it('waits for location plugins to activate before checking yuri MCP, without reporting a false error', async () => {
    vi.useFakeTimers();
    const client = fakeClient();
    let mcpCalls = 0;
    client.mcp.list.mockImplementation(async () => {
      mcpCalls++;
      if (mcpCalls < 3) {
        throw new Error('Location plugins did not finish activating');
      }
      return { location: {}, data: [{ name: 'yuri', status: { status: 'connected' } }] };
    });
    const record = vi.spyOn(activityLog, 'record').mockImplementation(() => {});
    try {
      ({ brain } = makeBrain(client));
      await brain.ensureServer();
      await vi.advanceTimersByTimeAsync(8000);
      expect(mcpCalls).toBeGreaterThanOrEqual(3);
      expect(record.mock.calls.filter((c) => c[0].kind === 'error')).toHaveLength(0);
    } finally {
      record.mockRestore();
    }
  });

  it('keeps the password private and hands it to webAccess and openInTerminalCommand', async () => {
    const client = fakeClient();
    ({ brain } = makeBrain(client));
    expect(await brain.webAccess()).toEqual({ url: 'http://127.0.0.1:4196', username: 'opencode', password: 'pw' });
    expect(process.env.OPENCODE_PASSWORD).not.toBe('pw');
    const open = brain.openInTerminalCommand('ses_1', "/Users/me/it's here");
    expect(open.env).toEqual({ OPENCODE_PASSWORD: 'pw' });
    expect(open.command).not.toContain('pw');
    expect(open.command).toContain("--server 'http://127.0.0.1:4196' -s 'ses_1'");
    expect(open.command).toContain(`cd '/Users/me/it'\\''s here'`);
  });

  it('lists models from model.list()', async () => {
    const client = fakeClient();
    client.model.list.mockResolvedValue({
      location: {},
      data: [
        { id: 'b-model', modelID: 'b-model', providerID: 'opencode', name: 'B model', enabled: true, status: 'active' },
        { id: 'a-model', modelID: 'a-model', providerID: 'opencode', name: 'A model', enabled: true, status: 'active' },
        { id: 'off', modelID: 'off', providerID: 'opencode', name: 'Off', enabled: false, status: 'active' },
        { id: 'g', modelID: 'g', providerID: 'google', name: 'Gemini', enabled: true, status: 'active' },
      ],
    });
    ({ brain } = makeBrain(client));
    expect(await brain.listModels()).toEqual([
      { id: 'google', name: 'google', models: [{ id: 'g', name: 'Gemini' }] },
      { id: 'opencode', name: 'opencode', models: [{ id: 'a-model', name: 'A model' }, { id: 'b-model', name: 'B model' }] },
    ]);
    expect(client.model.list).toHaveBeenCalledWith({ location: { directory: expect.any(String) } });
  });

  it('retries model.list when location plugins are still activating', async () => {
    vi.useFakeTimers();
    const client = fakeClient();
    let calls = 0;
    client.model.list.mockImplementation(async () => {
      calls++;
      if (calls < 2) {
        throw new Error('Location plugins did not finish activating');
      }
      return {
        location: {},
        data: [{ id: 'g', modelID: 'g', providerID: 'google', name: 'Gemini', enabled: true, status: 'active' }],
      };
    });
    ({ brain } = makeBrain(client));
    const promise = brain.listModels();
    await vi.advanceTimersByTimeAsync(3000);
    const result = await promise;
    expect(calls).toBe(2);
    expect(result).toEqual([{ id: 'google', name: 'google', models: [{ id: 'g', name: 'Gemini' }] }]);
  });

  it('shutdown stops watching and stops the brain server', async () => {
    const client = fakeClient();
    const ops = fakeOps();
    const b = new OpencodeBrain({ makeClient: (() => client) as never, home: null }, ops);
    brain = b;
    b.setBrainEndpoint(null);
    await b.ensureServer();
    await b.shutdown();
    expect(b.status.state).not.toBe('ready');
    expect(ops.stop).toHaveBeenCalledTimes(1);
  });
});

const PINNED_BIN: BrainBinary = { bin: '/h/.yuri/opencode/2.6.3/opencode', version: OPENCODE_VERSION, source: 'pinned' };
const OC_BIN: BrainBinary = { bin: '/bin/oc', version: OPENCODE_VERSION, source: 'pinned' };

function fakeOps(over: Partial<BrainServerOps> = {}) {
  const order: string[] = [];
  const ops = {
    order,
    ensureBinary: vi.fn(async (_on: (s: 'downloading' | 'ready') => void): Promise<BrainBinary> => { order.push('binary'); return PINNED_BIN; }),
    stopLegacy: vi.fn(async () => { order.push('legacy'); return false; }),
    ensure: vi.fn(async (_bin: BrainBinary, _env: NodeJS.ProcessEnv, _port?: number) => {
      order.push('ensure');
      return { url: 'http://127.0.0.1:4196', password: 'pw', reused: false };
    }),
    stop: vi.fn(async () => { order.push('stop'); }),
    password: () => 'pw',
    pluginPath: vi.fn((): string | null => '/repo/packages/opencode-plugin/dist'),
    port: vi.fn((): number | undefined => undefined),
    ...over,
  };
  return ops;
}

describe('starting Yuri\'s own server', () => {
  const endpoint = { mcpUrl: 'http://127.0.0.1:4198/mcp', token: 'mcp-tok', pluginToken: 'plug-tok', base: 'http://127.0.0.1:4198' };
  const newBrain = (ops: ReturnType<typeof fakeOps>, client = fakeClient()) => {
    const b = new OpencodeBrain({ makeClient: (() => client) as never, home: null }, ops);
    brain = b;
    return b;
  };
  const config = (ops: ReturnType<typeof fakeOps>, call = 0) => JSON.parse(ops.ensure.mock.calls[call][1].OPENCODE_CONFIG_CONTENT as string);

  it('fetches the binary, stops the v1 server once, then starts v2 with the endpoint config', async () => {
    const ops = fakeOps({ port: vi.fn(() => 4300) });
    const b = newBrain(ops);
    b.setBrainEndpoint(endpoint);
    await b.ensureServer();
    expect(ops.order).toEqual(['binary', 'legacy', 'ensure']);
    const [bin, env, port] = ops.ensure.mock.calls[0];
    expect(bin).toEqual(PINNED_BIN);
    expect(port).toBe(4300);
    expect(env.OPENCODE_PASSWORD).toBe('pw');
    expect(config(ops)).toMatchObject({
      plugins: [{ package: '/repo/packages/opencode-plugin/dist', options: { endpoint: endpoint.base, token: 'plug-tok' } }],
      mcp: { servers: { yuri: { type: 'remote', url: endpoint.mcpUrl, headers: { Authorization: 'Bearer mcp-tok' } }, 'yuri-notch': { type: 'remote', disabled: true } } },
    });
    // A later restart in the same process does not repeat the v1 cleanup.
    (b as any).client = null;
    (b as any).serverPromise = null;
    await b.ensureServer();
    expect(ops.stopLegacy).toHaveBeenCalledTimes(1);
    expect(ops.ensure).toHaveBeenCalledTimes(2);
    expect(b.status).toEqual({ state: 'ready', binary: PINNED_BIN.bin });
  });

  it("runs the user's installed opencode, and says once when its minor version is not the one she was built for", async () => {
    const installed: BrainBinary = { bin: '/Users/u/.opencode/bin/opencode', version: '2.99.0', source: 'installed' };
    const ops = fakeOps({ ensureBinary: vi.fn(async () => installed) });
    const record = vi.spyOn(activityLog, 'record').mockImplementation(() => {});
    try {
      const b = newBrain(ops);
      b.setBrainEndpoint(endpoint);
      await b.ensureServer();
      expect(ops.ensure.mock.calls[0][0]).toEqual(installed);
      expect(b.status).toEqual({ state: 'ready', binary: installed.bin });
      (b as any).client = null;
      (b as any).serverPromise = null;
      await b.ensureServer();
      const notes = record.mock.calls.filter((c) => c[0].title === 'opencode · version differs');
      expect(notes).toHaveLength(1);
      expect(notes[0][0]).toMatchObject({ kind: 'system', status: 'info', detail: expect.stringContaining('2.99.0') });
    } finally {
      record.mockRestore();
    }
  });

  it('says nothing about the version for a patch difference or the pinned build', async () => {
    const [major, minor] = OPENCODE_VERSION.split('.');
    const record = vi.spyOn(activityLog, 'record').mockImplementation(() => {});
    try {
      for (const bin of [PINNED_BIN, { bin: '/usr/local/bin/opencode', version: `${major}.${minor}.999`, source: 'installed' } as BrainBinary]) {
        const b = newBrain(fakeOps({ ensureBinary: vi.fn(async () => bin) }));
        b.setBrainEndpoint(endpoint);
        await b.ensureServer();
      }
      expect(record.mock.calls.filter((c) => c[0].title === 'opencode · version differs')).toEqual([]);
    } finally {
      record.mockRestore();
    }
  });

  it('is single-flight across concurrent callers', async () => {
    const ops = fakeOps();
    const b = newBrain(ops);
    b.setBrainEndpoint(endpoint);
    await Promise.all([b.ensureServer(), b.ensureServer(), b.webAccess()]);
    expect(ops.ensureBinary).toHaveBeenCalledTimes(1);
    expect(ops.ensure).toHaveBeenCalledTimes(1);
  });

  it('reports downloading while the pinned binary is fetched', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const ops = fakeOps({
      ensureBinary: vi.fn(async (on: (s: 'downloading' | 'ready') => void) => { on('downloading'); await gate; on('ready'); return OC_BIN; }),
    });
    const b = newBrain(ops);
    b.setBrainEndpoint(endpoint);
    const states: string[] = [];
    b.setOnStatusChange((s) => states.push(s.state));
    const p = b.ensureServer();
    await tick();
    expect(b.status).toEqual({ state: 'downloading' });
    release();
    await p;
    expect(states).toEqual(['downloading', 'ready']);
  });

  it('starts without the plugin entry, with one error, when the bundle is missing', async () => {
    const ops = fakeOps({ pluginPath: vi.fn(() => null) });
    const record = vi.spyOn(activityLog, 'record').mockImplementation(() => {});
    try {
      const b = newBrain(ops);
      b.setBrainEndpoint(endpoint);
      await b.ensureServer();
      expect(config(ops).plugins).toBeUndefined();
      expect(config(ops).mcp.servers.yuri.url).toBe(endpoint.mcpUrl);
      expect(record.mock.calls.filter((c) => c[0].kind === 'error').map((c) => c[0].title)).toEqual(["opencode · Yuri's plugin is missing"]);
    } finally {
      record.mockRestore();
    }
  });

  it('waits up to 10 s for the endpoint, then starts without plugin and MCP and logs it', async () => {
    vi.useFakeTimers();
    const ops = fakeOps();
    const record = vi.spyOn(activityLog, 'record').mockImplementation(() => {});
    try {
      const b = newBrain(ops);
      const p = b.ensureServer();
      await vi.advanceTimersByTimeAsync(9_000);
      expect(ops.ensure).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_100);
      await p;
      expect(config(ops).plugins).toBeUndefined();
      expect(config(ops).mcp.servers.yuri).toBeUndefined();
      expect(config(ops).mcp.servers['yuri-notch']).toEqual({ type: 'remote', url: 'http://127.0.0.1:9/disabled', disabled: true });
      expect(record.mock.calls.filter((c) => c[0].kind === 'error').map((c) => c[0].title)).toEqual(["opencode · started without Yuri's connectors"]);
    } finally {
      record.mockRestore();
    }
  });

  it('reports the start problems once per process and waits for the endpoint only once', async () => {
    vi.useFakeTimers();
    const ops = fakeOps({ pluginPath: vi.fn(() => null) });
    const record = vi.spyOn(activityLog, 'record').mockImplementation(() => {});
    try {
      const b = newBrain(ops);
      const p = b.ensureServer();
      await vi.advanceTimersByTimeAsync(10_100);
      await p;
      // A restart (stream lost) must not wait 10 s again nor repeat the error.
      (b as any).client = null;
      (b as any).serverPromise = null;
      await b.ensureServer();
      expect(ops.ensure).toHaveBeenCalledTimes(2);
      // The endpoint shows up later; the plugin is still missing, said once.
      b.setBrainEndpoint(endpoint);
      (b as any).client = null;
      (b as any).serverPromise = null;
      await b.ensureServer();
      (b as any).client = null;
      (b as any).serverPromise = null;
      await b.ensureServer();
      expect(config(ops, 3).mcp.servers.yuri.url).toBe(endpoint.mcpUrl);
      expect(record.mock.calls.filter((c) => c[0].kind === 'error').map((c) => c[0].title)).toEqual([
        "opencode · started without Yuri's connectors",
        "opencode · Yuri's plugin is missing",
      ]);
    } finally {
      record.mockRestore();
    }
  });

  it('refuses to start once shutdown has run', async () => {
    const ops = fakeOps();
    const b = newBrain(ops);
    b.setBrainEndpoint(endpoint);
    await b.shutdown();
    expect(await b.ensureServer()).toBeNull();
    expect(await b.consult('q')).toMatch(/couldn't reach my reasoning brain/i);
    expect(ops.ensureBinary).not.toHaveBeenCalled();
    expect(ops.ensure).not.toHaveBeenCalled();
  });

  it('an endpoint that arrives during the wait is used at once', async () => {
    vi.useFakeTimers();
    const ops = fakeOps();
    const b = newBrain(ops);
    const p = b.ensureServer();
    await vi.advanceTimersByTimeAsync(1_000);
    b.setBrainEndpoint(endpoint);
    await vi.advanceTimersByTimeAsync(0);
    await p;
    expect(config(ops).mcp.servers.yuri.url).toBe(endpoint.mcpUrl);
  });

  it('a failed first start is retried after 60 s by the next think, not latched for the daemon\'s life', async () => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const ops = fakeOps({
      ensureBinary: vi.fn()
        .mockRejectedValueOnce(new Error('Download of opencode 2.1.2 stalled (no data for 60 s).'))
        .mockResolvedValue(OC_BIN),
    });
    const client = fakeClient();
    client.session.prompt.mockImplementation(async (i: any) => {
      setTimeout(() => brain!.dispatchEvent(forSession('session-execution-succeeded', i.sessionID)), 0);
      return {};
    });
    const record = vi.spyOn(activityLog, 'record').mockImplementation(() => {});
    try {
      const b = newBrain(ops, client);
      b.setBrainEndpoint(endpoint);
      expect(await b.ensureServer()).toBeNull();
      expect(b.status).toMatchObject({ state: 'failed', detail: expect.stringMatching(/stalled/) });
      // Within the latch: no second start per caller.
      now += 30_000;
      expect(await b.consult('q')).toMatch(/couldn't reach my reasoning brain/i);
      expect(ops.ensureBinary).toHaveBeenCalledTimes(1);
      // Past it: the next think starts the server and answers.
      now += 31_000;
      expect(await b.consult('q')).toBe('Output:\n\n```\nhi\n```');
      expect(ops.ensureBinary).toHaveBeenCalledTimes(2);
      expect(b.status.state).toBe('ready');
      expect(record.mock.calls.filter((c) => c[0].kind === 'error').map((c) => c[0].title)).toEqual(['opencode · unavailable']);
    } finally {
      record.mockRestore();
    }
  });

  it('a start released by shutdown never spawns, and one that finishes after it is stopped', async () => {
    const record = vi.spyOn(activityLog, 'record').mockImplementation(() => {});
    try {
      // Waiting for the endpoint when shutdown runs.
      const ops = fakeOps();
      const b = newBrain(ops);
      const p = b.ensureServer();
      await tick();
      await b.shutdown();
      expect(await p).toBeNull();
      expect(ops.ensure).not.toHaveBeenCalled();
      // Spawning when shutdown runs.
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const ops2 = fakeOps({
        ensure: vi.fn(async () => { await gate; return { url: 'http://127.0.0.1:4196', password: 'pw', reused: false }; }),
      });
      const b2 = newBrain(ops2);
      b2.setBrainEndpoint(endpoint);
      const p2 = b2.ensureServer();
      await waitFor(() => ops2.ensure.mock.calls.length === 1);
      const down = b2.shutdown();
      release();
      await down;
      expect(await p2).toBeNull();
      expect(ops2.stop).toHaveBeenCalledTimes(2); // shutdown's, then the late start's own
      expect(record.mock.calls.filter((c) => c[0].kind === 'error')).toEqual([]);
    } finally {
      record.mockRestore();
    }
  });

  it('checks the DB schema before each new session; a newer one stops her server and refuses sessions', async () => {
    let newer = false;
    const checkSchema = vi.fn(() => { if (newer) throw new BrainVersionMismatch('20270101000000_x', true); });
    const ops = fakeOps({ checkSchema });
    const record = vi.spyOn(activityLog, 'record').mockImplementation(() => {});
    try {
      const b = newBrain(ops);
      b.setBrainEndpoint(endpoint);
      const states: string[] = [];
      b.setOnStatusChange((st) => states.push(st.state));
      await b.createSession({ directory: '/w', kind: 'job', profile: 'default', title: 't' });
      expect(checkSchema).toHaveBeenCalledTimes(1);
      newer = true;
      await expect(b.createSession({ directory: '/w', kind: 'job', profile: 'default', title: 't' })).rejects.toBeInstanceOf(BrainVersionMismatch);
      expect(ops.stop).toHaveBeenCalledTimes(1);
      expect(b.status).toEqual({ state: 'version_mismatch', found: '20270101000000_x', schema: true });
      await expect(b.runJob('t', '/w')).rejects.toBeInstanceOf(BrainVersionMismatch);
      await expect(b.runJob('t', '/w', { resumeSessionId: 'ses_1' })).rejects.toBeInstanceOf(BrainVersionMismatch);
      expect(ops.ensure).toHaveBeenCalledTimes(1);
      expect(states).toEqual(['ready', 'version_mismatch']);
      expect(record.mock.calls.filter((c) => c[0].kind === 'error').map((c) => c[0].title)).toEqual(['opencode · version mismatch']);
    } finally {
      record.mockRestore();
    }
  });

  it("the user's opencode was updated under her server (installed build): it is restarted, the session still starts, no error", async () => {
    let stale = false;
    const ops = fakeOps({ checkSchema: vi.fn(() => { if (stale) { stale = false; throw new BrainServerStale('20270101000000_x'); } }) });
    const record = vi.spyOn(activityLog, 'record').mockImplementation(() => {});
    try {
      const b = newBrain(ops);
      b.setBrainEndpoint(endpoint);
      await b.createSession({ directory: '/w', kind: 'job', profile: 'default', title: 't' });
      expect(ops.ensure).toHaveBeenCalledTimes(1);
      stale = true;
      await expect(b.createSession({ directory: '/w', kind: 'job', profile: 'default', title: 't' })).resolves.toEqual(expect.any(String));
      // Stopped, then started again by that same session's own start (which re-resolves the binary).
      expect(ops.order.slice(-3)).toEqual(['stop', 'binary', 'ensure']);
      expect(ops.ensure).toHaveBeenCalledTimes(2);
      expect(b.status.state).toBe('ready');
      expect(record.mock.calls.filter((c) => c[0].kind === 'error')).toEqual([]);
      expect(record.mock.calls.map((c) => c[0].title)).toContain('opencode · restarting on your updated opencode');
    } finally {
      record.mockRestore();
    }
  });

  it('a schema refusal during an in-flight start wins: the start ends stopped, never ready', async () => {
    let newer = false;
    let release!: () => void;
    const ensure = vi.fn(async () => {
      await new Promise<void>((r) => { release = r; });
      return { url: 'http://127.0.0.1:4196', password: 'pw', reused: false };
    });
    const ops = fakeOps({ ensure, checkSchema: vi.fn(() => { if (newer) throw new BrainVersionMismatch('20270101000000_x', true); }) });
    const record = vi.spyOn(activityLog, 'record').mockImplementation(() => {});
    try {
      const b = newBrain(ops);
      b.setBrainEndpoint(endpoint);
      const first = b.createSession({ directory: '/w', kind: 'job', profile: 'default', title: 't' }).catch((e: Error) => e);
      await waitFor(() => ensure.mock.calls.length === 1);
      newer = true;
      await expect(b.createSession({ directory: '/w', kind: 'job', profile: 'default', title: 't' })).rejects.toBeInstanceOf(BrainVersionMismatch);
      release();
      expect(((await first) as Error).message).toMatch(/not running/);
      expect(b.status).toEqual({ state: 'version_mismatch', found: '20270101000000_x', schema: true });
      expect(ops.stop).toHaveBeenCalled();
    } finally {
      record.mockRestore();
    }
  });

  it('records a moved-port note', async () => {
    const ops = fakeOps({
      ensure: vi.fn(async () => ({ url: 'http://127.0.0.1:5000', password: 'pw', reused: false, note: 'Port 4196 is in use' })),
    });
    const record = vi.spyOn(activityLog, 'record').mockImplementation(() => {});
    try {
      const b = newBrain(ops);
      b.setBrainEndpoint(endpoint);
      await b.ensureServer();
      expect(record).toHaveBeenCalledWith(expect.objectContaining({ kind: 'system', status: 'info', title: 'opencode · server moved', detail: 'Port 4196 is in use' }));
    } finally {
      record.mockRestore();
    }
  });
});

describe('runJob on v2', () => {
  it('prompts once and finishes on session.execution.succeeded with the last assistant text', async () => {
    vi.useFakeTimers();
    const client = fakeClient();
    const { brain: b } = makeBrain(client);
    brain = b;
    client.session.prompt.mockImplementation(async (i: any) => {
      setTimeout(() => b.dispatchEvent(forSession('session-execution-succeeded', i.sessionID)), 3000);
      return {};
    });
    client.message.list.mockImplementation(async () => {
      // Only messages from this run count; the fixture's are re-dated to now.
      const m = structuredClone(fx('message-list'));
      for (const x of m.data) x.time.created = Date.now();
      return m;
    });
    const onSession = vi.fn();
    const progress = vi.fn();
    const job = b.runJob('run echo hi', '/proj', { onSession, onProgress: progress });
    await vi.advanceTimersByTimeAsync(6000);
    expect(await job).toBe('Output:\n\n```\nhi\n```');
    expect(onSession).toHaveBeenCalledWith('ses_1');
    expect(client.session.prompt).toHaveBeenCalledWith({ sessionID: 'ses_1', text: 'run echo hi' });
    const create = client.session.create.mock.calls.map((c) => c[0] as any).find((i) => i.metadata.yuri.kind === 'job');
    expect(create).toMatchObject({ location: { directory: '/proj' }, permissions: profileRules('default') });
    expect(progress.mock.calls.at(-1)?.[0]).toContain('shell');
    expect(client.session.update).not.toHaveBeenCalled(); // jobs stay unarchived for the user to open
  });

  it('a plan-agent job runs under the readonly profile', async () => {
    const client = fakeClient();
    const { brain: b } = makeBrain(client);
    brain = b;
    client.session.prompt.mockImplementation(async (i: any) => {
      setTimeout(() => b.dispatchEvent(forSession('session-execution-succeeded', i.sessionID)), 0);
      return {};
    });
    await b.runJob('look around', '/proj', { agent: 'plan' });
    const create = client.session.create.mock.calls.map((c) => c[0] as any).find((i) => i.metadata.yuri.kind === 'job');
    expect(create).toMatchObject({ agent: 'plan', permissions: profileRules('readonly') });
  });

  it("a routine run's session is tagged with its run and reported before the first prompt", async () => {
    const client = fakeClient();
    const { brain: b } = makeBrain(client);
    brain = b;
    const order: string[] = [];
    client.session.prompt.mockImplementation(async (i: any) => {
      order.push('prompt');
      setTimeout(() => b.dispatchEvent(forSession('session-execution-succeeded', i.sessionID)), 0);
      return {};
    });
    // The grant is bound in onSession: a permission asked after the prompt must find it.
    await b.runJob('tidy', '/proj', { profile: 'routine-allow', routineRunId: 'run_7', onSession: () => order.push('session') });
    expect(order).toEqual(['session', 'prompt']);
    const create = client.session.create.mock.calls.map((c) => c[0] as any).find((i) => i.metadata.yuri.kind === 'routine');
    expect(create).toMatchObject({ metadata: { yuri: { routineRunId: 'run_7' } }, permissions: profileRules('routine-allow') });
  });

  it('a bootstrap job is tagged as one', async () => {
    const client = fakeClient();
    const { brain: b } = makeBrain(client);
    brain = b;
    client.session.prompt.mockImplementation(async (i: any) => {
      setTimeout(() => b.dispatchEvent(forSession('session-execution-succeeded', i.sessionID)), 0);
      return {};
    });
    await b.runJob('map it', '/proj', { agent: 'plan', profile: 'readonly', kind: 'bootstrap' });
    const create = client.session.create.mock.calls.map((c) => c[0] as any).find((i) => i.metadata.yuri.kind === 'bootstrap');
    expect(create).toMatchObject({ permissions: profileRules('readonly') });
  });

  it('a resumed session that no longer exists fails clearly', async () => {
    const client = fakeClient();
    client.session.get.mockRejectedValue(notFound());
    ({ brain } = makeBrain(client));
    await expect(brain.runJob('more', '/proj', { resumeSessionId: 'ses_old' })).rejects.toThrow(/no longer exists in opencode/);
  });

  it('runJob streams progress from session.text.delta and finishes on execution.succeeded', async () => {
    vi.useFakeTimers();
    const client = fakeClient();
    client.message.list.mockResolvedValue({ data: [], cursor: {} }); // the list has nothing yet: progress is the stream's
    const { brain: b } = makeBrain(client);
    brain = b;
    const progress = vi.fn();
    const job = b.runJob('say hi', '/proj', { onProgress: progress });
    await vi.advanceTimersByTimeAsync(10);
    const delta = (text: string) => ({ ...forSession('session-text-delta', 'ses_1', { delta: text }), created: Date.now() });
    b.dispatchEvent(delta('Hel'));
    expect(progress).toHaveBeenLastCalledWith('Hel'); // at once, not at the next poll
    b.dispatchEvent(delta('lo.'));
    expect(progress).toHaveBeenLastCalledWith('Hello.');
    b.dispatchEvent(forSession('session-execution-succeeded', 'ses_1'));
    await vi.advanceTimersByTimeAsync(10);
    expect(await job).toBe('Hello.');
  });

  it('backs the events up with a message.list poll every 5 s, not every 2 s', async () => {
    vi.useFakeTimers();
    const client = fakeClient();
    const { brain: b } = makeBrain(client);
    brain = b;
    client.session.active.mockResolvedValue({ ses_1: { type: 'running' } });
    void b.runJob('long', '/proj', { onProgress: vi.fn() }).catch(() => {});
    await vi.advanceTimersByTimeAsync(10);
    const jobLists = () => client.message.list.mock.calls.filter((c: any[]) => c[0]?.sessionID === 'ses_1').length;
    const before = jobLists();
    await vi.advanceTimersByTimeAsync(4800);
    expect(jobLists()).toBe(before);
    await vi.advanceTimersByTimeAsync(400);
    expect(jobLists()).toBe(before + 1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(jobLists()).toBe(before + 2);
  });

  it('settles a job whose end event was missed from the backstop (inactive + newest idle)', async () => {
    vi.useFakeTimers();
    const client = fakeClient();
    const { brain: b } = makeBrain(client);
    brain = b;
    client.message.list.mockImplementation(async () => {
      const m = structuredClone(fx('message-list'));
      for (const x of m.data) x.time.created = Date.now();
      return m;
    });
    const job = b.runJob('run echo hi', '/proj', {});
    await vi.advanceTimersByTimeAsync(21_000);
    expect(await job).toBe('Output:\n\n```\nhi\n```');
  });

  it('fails a job whose session is gone', async () => {
    vi.useFakeTimers();
    const client = fakeClient();
    client.nextStream = () => { const s = liveStream(); s.end(); return s; };
    const { brain: b } = makeBrain(client);
    brain = b;
    const job = b.runJob('long', '/proj', { timeoutMs: 15 * 60_000 }).catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(10);
    // opencode was restarted on a fresh database: the session no longer exists.
    client.session.get.mockRejectedValue(notFound());
    await vi.advanceTimersByTimeAsync(2100); // one resubscribe → one reconcile
    const err = await job;
    expect((err as Error).message).toBe('opencode was restarted while this was running; its session is gone.');
  });

  it("a resumed job's folder is reconciled path.resolve'd, as createSession's are", async () => {
    vi.useFakeTimers();
    const client = fakeClient();
    client.nextStream = () => { const s = liveStream(); s.end(); return s; };
    const { brain: b } = makeBrain(client);
    brain = b;
    void b.runJob('more', '/proj/sub/..', { resumeSessionId: 'ses_old', timeoutMs: 60_000 }).catch(() => {});
    await vi.advanceTimersByTimeAsync(2100); // one resubscribe → one reconcile
    const dirs = client.permission.request.list.mock.calls.map((c) => (c[0] as any).location.directory);
    expect(dirs).toContain('/proj');
    expect(dirs).not.toContain('/proj/sub/..');
  });

  it('a job declined by the user ends as declined, not failed', async () => {
    const client = fakeClient();
    const { brain: b } = makeBrain(client);
    brain = b;
    client.session.prompt.mockImplementation(async (i: any) => {
      setTimeout(() => {
        b.dispatchEvent(forSession('permission-replied', i.sessionID, { reply: 'reject' }));
        b.dispatchEvent(forSession('session-execution-interrupted', i.sessionID));
      }, 0);
      return {};
    });
    const err = await b.runJob('edit it', '/proj', {}).catch((e: Error) => e);
    expect((err as Error).name).toBe('JobDeclined');
    expect((err as Error).message).toBe(DECLINED);
  });

  it('an explicit profile wins over the plan default; workers and the job id are tagged', async () => {
    const client = fakeClient();
    const { brain: b } = makeBrain(client);
    brain = b;
    client.session.prompt.mockImplementation(async (i: any) => {
      setTimeout(() => b.dispatchEvent(forSession('session-execution-succeeded', i.sessionID)), 0);
      return {};
    });
    await b.runJob('routine', '/proj', { agent: 'plan', profile: 'routine-allow', workers: ['claude'], jobId: 'job_1' });
    const create = client.session.create.mock.calls.map((c) => c[0] as any).find((i) => i.metadata.yuri.kind === 'job');
    expect(create).toMatchObject({ agent: 'plan', permissions: profileRules('routine-allow') });
    expect(create.metadata.yuri).toMatchObject({ workers: ['claude'], jobId: 'job_1' });
  });

  it('cancelling interrupts the run', async () => {
    vi.useFakeTimers();
    const client = fakeClient();
    const { brain: b } = makeBrain(client);
    brain = b;
    const ac = new AbortController();
    const job = b.runJob('long', '/proj', { signal: ac.signal }).catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(100);
    ac.abort();
    await vi.advanceTimersByTimeAsync(2500);
    const err = await job;
    expect((err as Error).name).toBe('AbortError');
    expect(client.session.interrupt).toHaveBeenCalledWith({ sessionID: 'ses_1' });
  });
});

describe('stageMapper', () => {
  it('maps session.step.started to thinking with "Thinking…" log line', () => {
    const events: any[] = [];
    const map = stageMapper((s) => events.push(s));
    map({ type: 'session.step.started' });
    expect(events).toEqual([{ stage: 'thinking', logLine: 'Thinking…' }]);
  });

  it('drops repeated stages for thinking but allows after another stage', () => {
    const events: any[] = [];
    const map = stageMapper((s) => events.push(s));
    map({ type: 'session.step.started' });
    expect(events).toEqual([{ stage: 'thinking', logLine: 'Thinking…' }]);
    // Repeat step.started without state change is dropped
    map({ type: 'session.step.started' });
    expect(events).toHaveLength(1);
  });

  it('yields one "Writing the reply…" line across multiple text deltas', () => {
    const events: any[] = [];
    const map = stageMapper((s) => events.push(s));
    // First delta yields writing stage with log line
    map({ type: 'session.text.delta' });
    expect(events).toEqual([{ stage: 'writing', logLine: 'Writing the reply…' }]);

    // Subsequent deltas are dropped by repeat check
    map({ type: 'session.text.delta' });
    map({ type: 'session.text.delta' });
    expect(events).toHaveLength(1);
  });

  it('resets stage so next step start after a tool call yields "Thinking…" again', () => {
    const events: any[] = [];
    const map = stageMapper((s) => events.push(s));
    // Step 1: Thinking
    map({ type: 'session.step.started' });
    expect(events).toEqual([{ stage: 'thinking', logLine: 'Thinking…' }]);

    // Tool call in between
    map({
      type: 'session.tool.called',
      data: { name: 'read_file' },
    });
    expect(events).toHaveLength(2);
    expect(events[1]).toEqual({ stage: 'using_tool', detail: 'Using read_file', logLine: 'read_file' });

    // Step 2: Next step after tool call emits thinking again
    map({ type: 'session.step.started' });
    expect(events).toHaveLength(3);
    expect(events[2]).toEqual({ stage: 'thinking', logLine: 'Thinking…' });
  });

  it('asked → replied "once" gives waiting_approval then thinking with "Approved — carrying on"', () => {
    const events: any[] = [];
    const map = stageMapper((s) => events.push(s));
    map({ type: 'permission.asked' });
    map({ type: 'permission.replied', data: { reply: 'once' } });
    expect(events).toEqual([
      { stage: 'waiting_approval', detail: 'Waiting for your OK' },
      { stage: 'thinking', detail: 'Carrying on', logLine: 'Approved — carrying on' },
    ]);
  });

  it('a later session.step.started after the reply does NOT add a second "Thinking…"', () => {
    const events: any[] = [];
    const map = stageMapper((s) => events.push(s));
    map({ type: 'permission.asked' });
    map({ type: 'permission.replied', data: { reply: 'once' } });
    expect(events).toHaveLength(2);
    // Stage is already 'thinking', so subsequent step.started is dropped as a repeat
    map({ type: 'session.step.started' });
    expect(events).toHaveLength(2);
  });

  it('reject gives "You declined"', () => {
    const events: any[] = [];
    const map = stageMapper((s) => events.push(s));
    map({ type: 'permission.asked' });
    map({ type: 'permission.replied', data: { reply: 'reject' } });
    expect(events).toEqual([
      { stage: 'waiting_approval', detail: 'Waiting for your OK' },
      { stage: 'thinking', detail: 'Declined', logLine: 'You declined' },
    ]);
  });

  it('form.created → form.replied gives "Answered — carrying on"', () => {
    const events: any[] = [];
    const map = stageMapper((s) => events.push(s));
    map({ type: 'form.created' });
    map({ type: 'form.replied' });
    expect(events).toEqual([
      { stage: 'waiting_answer', detail: 'Waiting for your answer' },
      { stage: 'thinking', detail: 'Carrying on', logLine: 'Answered — carrying on' },
    ]);
  });

  it('form.created → form.cancelled gives "Question cancelled"', () => {
    const events: any[] = [];
    const map = stageMapper((s) => events.push(s));
    map({ type: 'form.created' });
    map({ type: 'form.cancelled' });
    expect(events).toEqual([
      { stage: 'waiting_answer', detail: 'Waiting for your answer' },
      { stage: 'thinking', detail: 'Carrying on', logLine: 'Question cancelled' },
    ]);
  });

  it('a permission.replied with no prior permission.asked emits nothing', () => {
    const events: any[] = [];
    const map = stageMapper((s) => events.push(s));
    map({ type: 'permission.replied', data: { reply: 'once' } });
    expect(events).toHaveLength(0);

    // Also verify when in another stage (e.g. thinking)
    map({ type: 'session.step.started' });
    expect(events).toHaveLength(1);
    map({ type: 'permission.replied', data: { reply: 'once' } });
    expect(events).toHaveLength(1);
  });
});
