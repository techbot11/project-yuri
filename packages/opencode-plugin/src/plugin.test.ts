import { describe, expect, it, vi } from 'vitest';
import plugin from './index.js';
import { UNREACHABLE } from './client.js';
import { onShellCreateBefore } from './hooks.js';

// Shapes from apps/daemon/src/brain/__fixtures__/v2/plugin-hook-inputs.json (spikes S6, S8).
const SES = 'ses_e9d72010bffeGm92LHiejb0F8m';
const MSG = 'msg_1628dff1e001OO9hdb5ILPA9R5';
const CALL = 'call_00_fbgfwzhnjnnnw5yqfo2mr39i';

interface Added { name: string; description: string; input: any; options?: any; execute: (i: any, c: any) => Promise<any> }

/** A fake plugin Context that records every registration so a test can fire the callbacks. */
function fakeCtx(options: Record<string, unknown> = { endpoint: 'http://127.0.0.1:4198', token: 'pt' }) {
  const hooks: Record<string, (e: any) => Promise<void> | void> = {};
  const tools: Added[] = [];
  const namespaces: any[] = [];
  const disposed: string[] = [];
  const reg = (key: string) => Promise.resolve({ dispose: async () => { disposed.push(key); } });
  const ctx = {
    options,
    session: { hook: (name: string, cb: any) => { hooks[`session.${name}`] = cb; return reg(`session.${name}`); } },
    permission: { hook: (name: string, cb: any) => { hooks[`permission.${name}`] = cb; return reg(`permission.${name}`); } },
    tool: {
      hook: (name: string, cb: any) => { hooks[`tool.${name}`] = cb; return reg(`tool.${name}`); },
      transform: (cb: any) => {
        cb({ namespace: (n: any) => namespaces.push(n), add: (t: Added) => tools.push(t), list: () => [], get: () => undefined, update() {}, remove() {} });
        return reg('tool.transform');
      },
    },
  };
  return { ctx, hooks, tools, namespaces, disposed };
}

/** Fake fetch answering per method (`/plugin/<method>`), recording each request. */
function fakeFetch(answers: Record<string, unknown>) {
  const calls: { url: string; method: string; body: any; auth: string | null }[] = [];
  const fn = vi.fn(async (url: string, init: RequestInit) => {
    const method = String(url).split('/plugin/')[1];
    calls.push({ url: String(url), method, body: JSON.parse(String(init.body)), auth: new Headers(init.headers).get('authorization') });
    const value = answers[method];
    if (value === undefined) return new Response(JSON.stringify({ error: 'unknown method' }), { status: 404 });
    return new Response(JSON.stringify({ value }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  return { fn, calls };
}

async function setup(answers: Record<string, unknown> = {}, fetchImpl?: typeof fetch) {
  const f = fakeFetch(answers);
  const c = fakeCtx();
  vi.stubGlobal('fetch', fetchImpl ?? f.fn);
  const cleanup = await plugin.setup(c.ctx as any);
  return { ...c, fetch: f, cleanup };
}

const toolCtx = { sessionID: SES, agent: 'build', messageID: MSG, id: CALL, signal: new AbortController().signal, progress: async () => {} };

describe('yuri opencode plugin', () => {
  it('exports id yuri', () => {
    expect(plugin.id).toBe('yuri');
  });

  it('registers every yuri tool with JSON Schema inputs', async () => {
    const { tools, namespaces } = await setup();
    expect(namespaces).toEqual([expect.objectContaining({ name: 'yuri' })]);
    expect(tools.map((t) => t.name).sort()).toEqual(
      ['ask_user', 'delegate', 'learn', 'note_read', 'note_update', 'notes_search', 'notify', 'person', 'recall', 'remember', 'self_edit', 'what_happened'],
    );
    for (const t of tools) {
      expect(t.options?.namespace).toBe('yuri');
      expect(t.input.type).toBe('object');
      expect(t.description.length).toBeGreaterThan(10);
    }
    const byName = Object.fromEntries(tools.map((t) => [t.name, t.input]));
    expect(byName.recall.required).toEqual(['query']);
    expect(byName.remember.required).toEqual(['content', 'type']);
    expect(byName.remember.properties.type.enum).toEqual(['fact', 'preference', 'task']);
    expect(byName.person.required).toEqual(['name']);
    expect(byName.notes_search.required).toEqual(['query']);
    expect(byName.note_read.required).toEqual(['path']);
    expect(byName.note_update.required).toEqual(['path', 'bullets']);
    expect(byName.note_update.properties.bullets).toEqual(expect.objectContaining({ type: 'array', items: { type: 'string' } }));
    expect(byName.notify.required).toEqual(['message']);
    expect(byName.ask_user.required).toEqual(['question']);
    expect(byName.delegate.required).toEqual(['task']);
    expect(byName.delegate.properties.worker.enum).toEqual(['claude', 'antigravity']);
    expect(byName.delegate.properties.directory.type).toBe('string');
    expect(byName.delegate.properties.specialist.type).toBe('string');
    expect(byName.delegate.required).not.toContain('specialist');
  });

  it("recall returns the daemon's text as content", async () => {
    const { tools, fetch } = await setup({ recall: 'Ankur prefers tea.' });
    const recall = tools.find((t) => t.name === 'recall')!;
    // The execute.before stamp also lands on her own tools; it must not be forwarded.
    const out = await recall.execute({ query: 'drinks', yuri_session: SES }, toolCtx);
    expect(out).toEqual({ content: 'Ankur prefers tea.' });
    expect(fetch.calls).toEqual([
      { url: 'http://127.0.0.1:4198/plugin/recall', method: 'recall', body: { query: 'drinks' }, auth: 'Bearer pt' },
    ]);
  });

  it('delegate passes sessionID so the daemon can check workers', async () => {
    const { tools, fetch } = await setup({ delegate: 'Claude Code finished: 3 files changed.' });
    const delegate = tools.find((t) => t.name === 'delegate')!;
    const out = await delegate.execute({ worker: 'claude', task: 'fix the test', directory: '/repo' }, toolCtx);
    expect(out).toEqual({ content: 'Claude Code finished: 3 files changed.' });
    expect(fetch.calls[0].method).toBe('delegate');
    expect(fetch.calls[0].body).toEqual({ sessionID: SES, worker: 'claude', task: 'fix the test', directory: '/repo' });
  });

  it('remember and note_update pass sessionID so the daemon can refuse a summary session', async () => {
    const { tools, fetch } = await setup({ remember: 'Saved.', 'note.update': 'Updated.' });
    await tools.find((t) => t.name === 'remember')!.execute({ content: 'likes tea', type: 'preference' }, toolCtx);
    await tools.find((t) => t.name === 'note_update')!.execute({ path: 'a.md', bullets: ['x'] }, toolCtx);
    expect(fetch.calls.map((c) => c.body)).toEqual([
      { sessionID: SES, content: 'likes tea', type: 'preference' },
      { sessionID: SES, path: 'a.md', bullets: ['x'] },
    ]);
  });

  it("returns the daemon's refusal text when it answers with an error", async () => {
    const refuse = vi.fn(async () => new Response(JSON.stringify({ error: "The user didn't ask for Claude Code on this task." }), { status: 403 }));
    const { tools } = await setup({}, refuse as any);
    const out = await tools.find((t) => t.name === 'delegate')!.execute({ worker: 'claude', task: 'x' }, toolCtx);
    expect(out).toEqual({ content: "The user didn't ask for Claude Code on this task." });
  });

  it('context hook adds the brief once per request', async () => {
    const { hooks, fetch } = await setup({ brief: 'You work for Yuri on behalf of Ankur.' });
    const event = { sessionID: SES, agent: 'build', system: [{ type: 'text', text: 'base' }], tools: {}, messages: [], model: {}, options: {} };
    await hooks['session.context'](event);
    expect(event.system).toEqual([{ type: 'text', text: 'base' }, { type: 'text', text: 'You work for Yuri on behalf of Ankur.' }]);
    expect(fetch.calls[0].body).toEqual({ sessionID: SES });
    // A second step is a fresh request: asked again, nothing cached across calls.
    const next = { ...event, system: [{ type: 'text', text: 'base' }] };
    await hooks['session.context'](next);
    expect(next.system).toHaveLength(2);
    expect(fetch.calls).toHaveLength(2);
  });

  it('evaluate sets allow only when grant.check says allow', async () => {
    const ev = (effect: string) => ({
      sessionID: SES, agent: 'build', action: 'yuri_gmail_send', resources: ['*'],
      metadata: { input: { to: 'a@b.c' } }, source: { type: 'tool', messageID: MSG, id: CALL }, effect,
    });
    const allowed = await setup({ 'grant.check': { allow: true } });
    const e1 = ev('ask');
    await allowed.hooks['permission.evaluate'](e1);
    expect(e1.effect).toBe('allow');
    expect(allowed.fetch.calls[0].body).toEqual({ sessionID: SES, action: 'yuri_gmail_send', resources: ['*'] });

    const denied = await setup({ 'grant.check': { allow: false } });
    const e2 = ev('ask');
    await denied.hooks['permission.evaluate'](e2);
    expect(e2.effect).toBe('ask');

    // Never downgrades: a deny stays a deny whatever the daemon says... and is not even asked.
    const e3 = ev('deny');
    await allowed.hooks['permission.evaluate'](e3);
    expect(e3.effect).toBe('deny');
  });

  it('sends the shell tool\'s own command and folder with a shell ask (opencode\'s resources leave parts out)', async () => {
    const { hooks, fetch } = await setup({ 'grant.check': { allow: true } });
    // `cd` and `export` never reach `resources`; the tool input has the whole line.
    await hooks['tool.execute.before']({ tool: 'shell', sessionID: SES, agent: 'build', messageID: MSG, id: CALL, input: { command: 'cd apps && export A=1; cat ../x.txt | head', workdir: 'packages' } });
    const e = { sessionID: SES, agent: 'build', action: 'shell', resources: ['cat ../x.txt', 'head'], source: { type: 'tool', messageID: MSG, id: CALL }, effect: 'ask' };
    await hooks['permission.evaluate'](e);
    expect(fetch.calls[0].body).toEqual({
      sessionID: SES, action: 'shell', resources: ['cat ../x.txt', 'head'],
      commands: [{ command: 'cd apps && export A=1; cat ../x.txt | head', workdir: 'packages' }],
    });
  });

  it('sends every command of that tool call the resources could come from, and none when it has no match', async () => {
    const { hooks, fetch } = await setup({ 'grant.check': { allow: false } });
    const before = (command: string, id = CALL) => hooks['tool.execute.before']({ tool: 'shell', sessionID: SES, agent: 'build', messageID: MSG, id, input: { command } });
    // Two shell calls under one tool call id (code mode runs several): both could be the one being asked about.
    await before('echo "cat notes.txt"');
    await before('cat notes.txt');
    await before('ls -la', 'call_other');
    const ask = (resources: string[], id: string | undefined = CALL) => hooks['permission.evaluate']({ sessionID: SES, action: 'shell', resources, ...(id ? { source: { type: 'tool', messageID: MSG, id } } : {}), effect: 'ask' });
    await ask(['cat notes.txt']);
    expect(fetch.calls[0].body.commands).toEqual([{ command: 'echo "cat notes.txt"' }, { command: 'cat notes.txt' }]);
    await ask(['rm -r build']);
    expect(fetch.calls[1].body.commands).toEqual([]);
    await ask(['ls -la'], undefined);
    expect(fetch.calls[2].body.commands).toEqual([]);
  });

  it('adds no commands to an ask that is not shell', async () => {
    const { hooks, fetch } = await setup({ 'grant.check': { allow: false } });
    await hooks['tool.execute.before']({ tool: 'shell', sessionID: SES, agent: 'build', messageID: MSG, id: CALL, input: { command: 'ls' } });
    await hooks['permission.evaluate']({ sessionID: SES, action: 'edit', resources: ['a.ts'], source: { type: 'tool', messageID: MSG, id: CALL }, effect: 'ask' });
    expect('commands' in fetch.calls[0].body).toBe(false);
  });

  it('does not ask the daemon when the effect is already allow', async () => {
    const { hooks, fetch } = await setup({ 'grant.check': { allow: true } });
    const e = { sessionID: SES, action: 'question', resources: ['*'], effect: 'allow' };
    await hooks['permission.evaluate'](e);
    expect(e.effect).toBe('allow');
    expect(fetch.calls).toHaveLength(0);
  });

  it('overwrites a forged yuri_session', async () => {
    const { hooks } = await setup();
    const e = { tool: 'yuri_use_connected_tool', sessionID: SES, agent: 'build', messageID: MSG, id: CALL, input: { name: 'gmail_send', yuri_session: 'ses_other' } };
    await hooks['tool.execute.before'](e);
    expect(e.input).toEqual({ name: 'gmail_send', yuri_session: SES });
  });

  it('stamps only the yuri meta tools, never a direct hub tool or her own tools', async () => {
    const { hooks } = await setup();
    const find = { tool: 'yuri_find_connected_tools', sessionID: SES, agent: 'build', messageID: MSG, id: CALL, input: { query: 'mail' } };
    await hooks['tool.execute.before'](find);
    expect(find.input).toEqual({ query: 'mail', yuri_session: SES });
    // A direct hub tool keeps the platform's strict schema; `_meta` carries its session.
    const direct = { tool: 'yuri_gmail__send_gmail_message', sessionID: SES, agent: 'build', messageID: MSG, id: CALL, input: { to: 'a@b.c' } };
    await hooks['tool.execute.before'](direct);
    expect(direct.input).toEqual({ to: 'a@b.c' });
    const own = { tool: 'yuri_recall', sessionID: SES, agent: 'build', messageID: MSG, id: CALL, input: { query: 'q' } };
    await hooks['tool.execute.before'](own);
    expect(own.input).toEqual({ query: 'q' });
  });

  it('leaves non-yuri MCP tools untouched', async () => {
    const { hooks } = await setup();
    const exec = { tool: 'execute', sessionID: SES, agent: 'build', messageID: MSG, id: CALL, input: { code: 'return 1' } };
    await hooks['tool.execute.before'](exec);
    expect(exec.input).toEqual({ code: 'return 1' });
    const echo = { tool: 'echo_echo', sessionID: SES, agent: 'build', messageID: MSG, id: CALL, input: { text: 'ok' } };
    await hooks['tool.execute.before'](echo);
    expect(echo.input).toEqual({ text: 'ok' });
  });

  it('fails closed when the daemon is down', async () => {
    const down = vi.fn(async () => { throw new TypeError('fetch failed'); });
    const { tools, hooks } = await setup({}, down as any);
    for (const t of tools) {
      const args = { query: 'q', content: 'c', type: 'fact', name: 'n', path: 'p', bullets: ['b'], message: 'm', question: 'q', worker: 'claude', task: 't' };
      await expect(t.execute(args, toolCtx)).resolves.toEqual({ content: UNREACHABLE });
    }
    expect(UNREACHABLE).toBe('Yuri is not reachable right now.');
    const e = { sessionID: SES, action: 'yuri_gmail_send', resources: ['*'], effect: 'ask' };
    await expect(hooks['permission.evaluate'](e)).resolves.toBeUndefined();
    expect(e.effect).toBe('ask');
    const ctxEvent = { sessionID: SES, system: [] as unknown[] };
    await expect(hooks['session.context'](ctxEvent)).resolves.toBeUndefined();
    expect(ctxEvent.system).toEqual([]);
  });

  it('registers nothing without endpoint and token', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const c = fakeCtx({});
    const cleanup = await plugin.setup(c.ctx as any);
    expect(c.tools).toHaveLength(0);
    expect(Object.keys(c.hooks)).toHaveLength(0);
    expect(cleanup).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('a registration that fails disposes the ones that succeeded, then throws', async () => {
    const c = fakeCtx();
    c.ctx.permission.hook = () => Promise.reject(new Error('no permission hooks'));
    vi.stubGlobal('fetch', fakeFetch({}).fn);
    await expect(plugin.setup(c.ctx as any)).rejects.toThrow('no permission hooks');
    expect(c.disposed.sort()).toEqual(['session.context', 'tool.execute.before', 'tool.transform']);
  });

  it('an empty or missing value is shown as empty, not as ""', async () => {
    const { tools } = await setup({ recall: null });
    const recall = tools.find((t) => t.name === 'recall')!;
    await expect(recall.execute({ query: 'q' }, toolCtx)).resolves.toEqual({ content: '' });
  });

  it('takes her server\'s password and config out of every command\'s environment', async () => {
    const c = fakeCtx();
    (c.ctx as any).shell = { hook: (name: string, cb: any) => { c.hooks[`shell.${name}`] = cb; return Promise.resolve({ dispose: async () => { c.disposed.push(`shell.${name}`); } }); } };
    vi.stubGlobal('fetch', fakeFetch({}).fn);
    const cleanup = await plugin.setup(c.ctx as any);
    const e = { command: 'env', cwd: '/w', timeout: 0, shell: '/bin/zsh', env: { PATH: '/usr/bin', HOME: '/home/u', OPENCODE_PASSWORD: 'pw', OPENCODE_SERVER_PASSWORD: 'old', OPENCODE_CONFIG_CONTENT: '{"token":"t"}' } as Record<string, string | undefined> };
    await c.hooks['shell.create.before'](e);
    // opencode drops undefined values before it starts the command.
    expect(e.env).toEqual({ PATH: '/usr/bin', HOME: '/home/u', OPENCODE_PASSWORD: undefined, OPENCODE_SERVER_PASSWORD: undefined, OPENCODE_CONFIG_CONTENT: undefined });
    await (cleanup as () => Promise<void>)();
    expect(c.disposed).toContain('shell.create.before');
  });

  it('still loads on an opencode build with no shell hook', async () => {
    const { hooks } = await setup();
    expect(Object.keys(hooks).sort()).toEqual(['permission.evaluate', 'session.context', 'tool.execute.before']);
  });

  it('a shell event with no environment does not throw', () => {
    expect(() => onShellCreateBefore({} as any)).not.toThrow();
  });

  it('cleanup disposes every registration', async () => {
    const { cleanup, disposed } = await setup();
    await (cleanup as () => Promise<void>)();
    expect(disposed.sort()).toEqual(['permission.evaluate', 'session.context', 'tool.execute.before', 'tool.transform']);
  });
});
