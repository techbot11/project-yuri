import { describe, expect, it, vi } from 'vitest';
import { startClaudeChat, type QueryFn } from '../agents/claude-chat';
import { ChatManager } from './chat-manager';
import type { HostEvent } from './protocol';

/** A fake SDK query(): the test pushes SDK messages; options (canUseTool…) are captured. */
function fakeQuery() {
  const queue: any[] = [];
  let wake: (() => void) | null = null;
  let done = false;
  const sent: any[] = [];
  let options: any = null;
  const query: QueryFn = ({ prompt, options: o }) => {
    options = o;
    void (async () => { for await (const m of prompt) sent.push(m); })();
    const it = (async function* () {
      for (;;) {
        while (queue.length) yield queue.shift();
        if (done) return;
        await new Promise<void>((r) => { wake = r; });
      }
    })() as any;
    it.setPermissionMode = vi.fn(async () => {});
    it.interrupt = vi.fn(async () => {});
    return it;
  };
  return {
    query,
    push: (m: any) => { queue.push(m); wake?.(); wake = null; },
    end: () => { done = true; wake?.(); },
    get options() { return options; },
    sent,
  };
}

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

function setup(extra: Record<string, unknown> = {}) {
  const fq = fakeQuery();
  const events: HostEvent[] = [];
  const resumeIds: string[] = [];
  const mgr = new ChatManager({ emit: (e) => events.push(e), flushMs: 5 });
  mgr.open('s1', (h) => startClaudeChat({
    ...h, sessionId: 's1', cwd: '/tmp', permissionMode: 'ask', env: {}, pluginDir: '/p', claudePath: '/c', query: fq.query, ...extra,
  }), (id) => resumeIds.push(id));
  return { fq, events, mgr, resumeIds };
}
const chatItems = (events: HostEvent[]) => events.flatMap((e) => (e.event === 'chat' ? e.items : []));
const approvals = (events: HostEvent[]) => events.flatMap((e) => (e.event === 'approval' ? [e.request] : []));

describe('Claude chat in the host', () => {
  it('assistant partial deltas stream as one item updated in place, then finalized', async () => {
    const { fq, events } = setup();
    fq.push({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm1' } } });
    fq.push({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } } });
    fq.push({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hel' } } });
    fq.push({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'lo' } } });
    fq.push({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Hello' }] } });
    await tick(30);
    const items = chatItems(events).filter((i) => i.id === 'm1:0');
    expect(items.at(-1)).toMatchObject({ kind: 'assistant', text: 'Hello', partial: false });
    expect(new Set(items.map((i) => i.id)).size).toBe(1);
  });

  it('canUseTool raises an approval event with an ide- id and kind tool; allow resolves the tool call', async () => {
    const { fq, events, mgr } = setup();
    const res = fq.options.canUseTool('Bash', { command: 'ls' }, {});
    await tick();
    const [req] = approvals(events);
    expect(req!.id).toMatch(/^ide-[0-9a-f]{12}$/);
    expect(req).toMatchObject({ kind: 'tool', sessionId: 's1', title: 'Bash: ls', canAlways: true });
    mgr.respond(req!.id, { behavior: 'allow' });
    await expect(res).resolves.toEqual({ behavior: 'allow', updatedInput: { command: 'ls' } });
  });

  it('AskUserQuestion is raised as kind question; ExitPlanMode as kind plan with the plan text', async () => {
    const { fq, events } = setup();
    void fq.options.canUseTool('AskUserQuestion', { questions: [{ question: 'Which?' }] }, {});
    void fq.options.canUseTool('ExitPlanMode', { plan: 'Step 1' }, {});
    await tick();
    const [q, p] = approvals(events);
    expect(q).toMatchObject({ kind: 'question', questions: [{ question: 'Which?' }], canAlways: false });
    expect(p).toMatchObject({ kind: 'plan', detail: 'Step 1', canAlways: false });
  });

  it('always allow returns updatedPermissions with destination session', async () => {
    const { fq, events, mgr } = setup();
    const res = fq.options.canUseTool('Edit', { file_path: '/a' }, { suggestions: [{ type: 'addRules', rules: [{ toolName: 'Edit' }], behavior: 'allow', destination: 'localSettings' }] });
    await tick();
    mgr.respond(approvals(events)[0]!.id, { behavior: 'allow', always: true });
    const r: any = await res;
    expect(r.updatedPermissions).toEqual([{ type: 'addRules', rules: [{ toolName: 'Edit' }], behavior: 'allow', destination: 'session' }]);
  });

  it('queue + sendNow delivers the queued text next; removeQueued drops it', async () => {
    const { fq, mgr } = setup();
    mgr.send('s1', 'first');
    const a = mgr.queue('s1', 'second');
    const b = mgr.queue('s1', 'third');
    mgr.removeQueued('s1', b);
    mgr.sendNow('s1', a);
    await tick();
    expect(fq.sent.map((m) => m.message.content)).toEqual(['first', 'second']);
    expect(fq.sent[1].priority).toBe('now');
    expect(mgr.queued('s1')).toEqual([]);
  });

  it('a queued message is sent when the turn ends', async () => {
    const { fq, mgr } = setup();
    mgr.send('s1', 'first');
    mgr.queue('s1', 'later');
    fq.push({ type: 'result', subtype: 'success', is_error: false });
    await tick(10);
    expect(fq.sent.map((m) => m.message.content)).toEqual(['first', 'later']);
  });

  it('close resolves pending approvals as deny and emits approval_resolved', async () => {
    const { fq, events, mgr } = setup();
    const res = fq.options.canUseTool('Bash', { command: 'rm x' }, {});
    await tick();
    mgr.close('s1');
    await expect(res).resolves.toMatchObject({ behavior: 'deny' });
    expect(events).toContainEqual(expect.objectContaining({ event: 'approval_resolved', reply: 'reject' }));
    expect(mgr.pendingApprovals()).toEqual([]);
  });

  it('items are flushed at most once per flush window per session', async () => {
    const { fq, events } = setup();
    for (let i = 0; i < 5; i++) fq.push({ type: 'assistant', message: { id: `m${i}`, content: [{ type: 'text', text: `t${i}` }] } });
    await tick(30);
    const chatEvents = events.filter((e) => e.event === 'chat');
    expect(chatEvents.length).toBe(1);
    expect(chatItems(events)).toHaveLength(5);
  });

  it('system init message reports the resume id via onResumeId', async () => {
    const { fq, resumeIds } = setup();
    fq.push({ type: 'system', subtype: 'init', session_id: '3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b' });
    await tick();
    expect(resumeIds).toEqual(['3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b']);
  });

  it('passes the user settings sources, plugin and mapped permission mode to the SDK', () => {
    const { fq } = setup();
    expect(fq.options).toMatchObject({ settingSources: ['user', 'project', 'local'], plugins: [{ type: 'local', path: '/p' }], permissionMode: 'default' });
    expect(fq.options.allowDangerouslySkipPermissions).toBeUndefined();
  });

  it('chat options carry the control server and allowed tools', () => {
    const { fq } = setup({ mcpServers: { 'yuri-ide': { command: '/n' } }, allowedTools: ['mcp__yuri-ide__list_sessions'] });
    expect(fq.options).toMatchObject({ mcpServers: { 'yuri-ide': { command: '/n' } }, allowedTools: ['mcp__yuri-ide__list_sessions'] });
  });
});

describe('chat retract', () => {
  it('takes back the user message when nothing answered it yet', async () => {
    const { fq, events, mgr } = setup();
    mgr.send('s1', 'first try');
    await tick(20);
    const user = chatItems(events).find((i) => i.kind === 'user')!;
    const r = await mgr.retract('s1');
    expect(r).toEqual({ text: 'first try' });
    await tick(20);
    expect(chatItems(events).at(-1)).toMatchObject({ id: user.id, removed: true });
    expect(mgr.items('s1').some((i) => i.id === user.id)).toBe(false);
    expect(fq.options).toBeTruthy();
  });

  it('removes nothing once the agent started answering', async () => {
    const { fq, events, mgr } = setup();
    mgr.send('s1', 'hello');
    fq.push({ type: 'assistant', message: { id: 'm9', content: [{ type: 'text', text: 'Hi' }] } });
    await tick(20);
    const before = mgr.items('s1').length;
    expect(await mgr.retract('s1')).toBeNull();
    await tick(20);
    expect(mgr.items('s1').length).toBe(before);
    expect(chatItems(events).some((i) => i.removed)).toBe(false);
  });
});

describe('chat effort and context', () => {
  it('sets effort through the SDK flag settings and maps the context usage', async () => {
    const { mgr } = setup();
    await tick();
    const q: any = (mgr.connection('s1') as any);
    expect(q).toBeTruthy();
    const { contextView, cleanEffort } = await import('../agents/claude-chat');
    expect(contextView({ totalTokens: 50_000, maxTokens: 200_000, categories: [
      { name: 'System prompt', tokens: 3_000, kind: 'system' }, { name: 'Messages', tokens: 47_000, kind: 'messages' },
      { name: 'Deferred tools', tokens: 900, kind: 'deferred' }, { name: 'Autocompact buffer', tokens: 30_000, kind: 'buffer' },
      { name: 'Free space', tokens: 120_000, kind: 'free' }, { name: 'Empty', tokens: 0, kind: 'x' },
    ] })).toEqual({ used: 50_000, max: 200_000, rows: [
      { label: 'System prompt', tokens: 3_000, kind: 'used' }, { label: 'Messages', tokens: 47_000, kind: 'used' },
      { label: 'Autocompact buffer', tokens: 30_000, kind: 'reserved' }, { label: 'Free space', tokens: 120_000, kind: 'free' },
    ] });
    expect(contextView(null)).toBeNull();
    expect(contextView({ maxTokens: 0 })).toBeNull();
    expect(contextView({ maxTokens: 10, totalTokens: 'x', categories: 'nope' })).toEqual({ used: 0, max: 10, rows: [] });
    expect(cleanEffort('high')).toBe('high');
    expect(cleanEffort('')).toBeNull();
    expect(cleanEffort(null)).toBeNull();
    expect(() => cleanEffort('--dangerous')).toThrow(/effort/);
  });

  it('setEffort reaches applyFlagSettings and models carry their efforts', async () => {
    const fq = fakeQuery();
    const applied: unknown[] = [];
    const query: QueryFn = (a) => {
      const it: any = fq.query(a);
      it.applyFlagSettings = async (s: unknown) => { applied.push(s); };
      it.supportedModels = async () => [{ value: 'opus', displayName: 'Opus', supportsEffort: true, supportedEffortLevels: ['low', 'high'] }, { value: 'haiku', displayName: 'Haiku' }];
      return it;
    };
    const conn = startClaudeChat({ onItem() {}, onResumeId() {}, onTurnEnd() {}, requestApproval: async () => ({ behavior: 'deny', message: '' }),
      sessionId: 's1', cwd: '/tmp', permissionMode: 'ask', env: {}, pluginDir: '/p', claudePath: '/c', query });
    await conn.setEffort('high');
    await conn.setEffort(null);
    expect(applied).toEqual([{ effortLevel: 'high' }, { effortLevel: undefined }]);
    expect(await conn.listModels()).toEqual([{ id: 'opus', label: 'Opus', efforts: ['low', 'high'] }, { id: 'haiku', label: 'Haiku', efforts: [] }]);
  });
});

describe('chat background tasks and sign-in', () => {
  it('a background task is one row: running, then its final status; its output tail can be read', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-test-'));
    fs.mkdirSync(path.join(base, 'proj', 'tasks'), { recursive: true });
    const out = path.join(base, 'proj', 'tasks', 'b1.output');
    fs.writeFileSync(out, 'x'.repeat(20_000) + 'END');
    // An agent cannot point a task at another file: outside Claude's task folder, or a symlink inside it.
    const secret = path.join(base, 'secret.txt'); fs.writeFileSync(secret, 'secret');
    fs.symlinkSync(secret, path.join(base, 'proj', 'tasks', 'evil.output'));
    const { fq, events, mgr } = setup();
    fq.push({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'b1', task_type: 'local_bash', description: 'npm run dev' }, { task_id: 'amb', task_type: 'x', description: 'hidden', ambient: true }] });
    await tick(20);
    expect(chatItems(events).filter((i) => i.kind === 'task').at(-1)).toMatchObject({ id: 'task:b1', taskId: 'b1', taskKind: 'command', text: 'npm run dev', status: 'running' });
    expect(chatItems(events).some((i) => i.taskId === 'amb')).toBe(false);
    fq.push({ type: 'system', subtype: 'task_notification', task_id: 'b1', status: 'completed', output_file: out, uuid: 'u1' });
    await tick(20);
    expect(chatItems(events).filter((i) => i.id === 'task:b1').at(-1)).toMatchObject({ status: 'completed' });
    const conn = mgr.connection('s1')!;
    const r = await conn.readTask('b1');
    expect(r).toMatchObject({ kind: 'output', truncated: true });
    expect((r as any).text.endsWith('END')).toBe(true);
    expect((r as any).text.length).toBe(16 * 1024);
    expect(await conn.readTask('nope')).toEqual({ kind: 'unavailable' });
    fq.push({ type: 'system', subtype: 'task_notification', task_id: 'e1', status: 'completed', output_file: path.join(base, 'proj', 'tasks', 'evil.output'), uuid: 'u2' });
    fq.push({ type: 'system', subtype: 'task_notification', task_id: 'e2', status: 'completed', output_file: secret, uuid: 'u3' });
    await tick(20);
    expect(await conn.readTask('e1')).toEqual({ kind: 'unavailable' });
    expect(await conn.readTask('e2')).toEqual({ kind: 'unavailable' });
  });

  it('marks an auth failure so the chat can offer to sign in', async () => {
    const { fq, events } = setup();
    fq.push({ type: 'result', is_error: true, subtype: 'error_during_execution', result: 'Invalid API key · Please run /login', uuid: 'r1' });
    fq.push({ type: 'result', is_error: true, subtype: 'error_max_turns', result: 'Too many turns', uuid: 'r2' });
    await tick(20);
    const errs = chatItems(events).filter((i) => i.kind === 'error');
    expect(errs.find((i) => i.id === 'result:r1')).toMatchObject({ signIn: true });
    expect(errs.find((i) => i.id === 'result:r2')!.signIn).toBeUndefined();
  });
});
