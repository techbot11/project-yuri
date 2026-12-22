import { afterEach, describe, expect, it, vi } from 'vitest';
import { handlePluginCall, createPluginDeps, delegateOutcome, PluginError, type PluginRouteDeps, type PluginSources } from './plugin-routes';
import { handleRpc, startConnectorEndpoint, type ConnectorEndpoint } from './endpoint';
import { saveMemoryFor, SCHEDULE_REFUSAL } from '../agents/save-memory';
import { RoutineGrants } from '../routines/grants';
import type { Consumer } from './hub';
import type { Worker } from '../brain/workers';
import type { Specialist } from '@yuri/shared-types';

function makeHub() {
  const calls: Array<{ name: string; args: Record<string, unknown>; who: Consumer; grant?: string }> = [];
  return {
    calls,
    tools: () => [],
    searchTools: () => [],
    callTool: async (name: string, args: Record<string, unknown>, who: Consumer, grant?: string) => {
      calls.push({ name, args, who, ...(grant !== undefined ? { grant } : {}) });
      return { ok: true, text: 'done' };
    },
  };
}

function fakeDeps(): PluginRouteDeps & { seen: unknown[][] } {
  const seen: unknown[][] = [];
  const rec = (name: string) => async (...a: unknown[]) => { seen.push([name, ...a]); return `${name}-ok`; };
  return {
    seen,
    brief: rec('brief'),
    recall: rec('recall'),
    remember: rec('remember'),
    person: rec('person'),
    notesSearch: rec('notesSearch'),
    noteRead: rec('noteRead'),
    noteUpdate: rec('noteUpdate'),
    notify: rec('notify'),
    ask: rec('ask'),
    delegate: rec('delegate'),
    grantCheck: async (...a: unknown[]) => { seen.push(['grantCheck', ...a]); return { allow: true }; },
  } as PluginRouteDeps & { seen: unknown[][] };
}

function sources(o: Partial<PluginSources> = {}): PluginSources {
  return {
    context: async () => '',
    sessionInfo: async () => null,
    projectBrief: async () => undefined,
    userName: () => 'Ankur',
    connectorsContext: () => '--- CONNECTED PLATFORMS ---\nSlack: connected',
    harnessEnabled: () => false,
    saveMemory: (c, k, t) => saveMemoryFor(c, k, t, { embed: () => null, add: () => ({ id: 1 }) }),
    person: () => 'nobody',
    searchNotes: async () => '',
    readNote: () => '',
    updateNote: () => '',
    reach: { ask: async () => 'blue', remember: async () => ({ ok: true, memory: {} }), notify: () => {}, record: () => {} },
    sessionWorkers: async () => [],
    sessionKind: async () => undefined,
    runDelegate: async () => 'delegated',
    grants: new RoutineGrants(),
    record: () => {},
    ...o,
  };
}

const researcher: Specialist = {
  id: 'sp_research', name: 'Researcher', initials: 'R', goodAt: 'Researches topics', instructions: 'Research carefully.',
  agent: 'claude', model: 'sonnet', effort: 'default', permission: 'readonly', folders: ['/work'],
  connectors: [], skills: [], color: 'teal', enabled: true, source: null, createdAt: 1, updatedAt: 1, changedBy: 'user',
};

let ep: ConnectorEndpoint | null = null;
afterEach(async () => { await ep?.close(); ep = null; });

describe('plugin routes', () => {
  it('keeps the brief unchanged with harness off and adds connected services when on', async () => {
    const base = sources({ sessionInfo: async () => ({ title: 'Yuri · plan' }), context: async () => 'memory context' });
    const off = createPluginDeps({ ...base, harnessEnabled: () => false } as PluginSources & import('./plugin-routes').BrainRunSources);
    const offBrief = await off.brief('off');
    expect(offBrief).toBe('You work for Yuri on behalf of Ankur. Report results plainly so she can say them.\n\nmemory context');
    const on = createPluginDeps({ ...base, harnessEnabled: () => true } as PluginSources & import('./plugin-routes').BrainRunSources);
    expect(await on.brief('on')).toContain('--- CONNECTED PLATFORMS ---\nSlack: connected');
  });

  it('rejects /plugin calls without the plugin token (401) and MCP calls with it', async () => {
    const onUnauthorized = vi.fn();
    ep = await startConnectorEndpoint(makeHub(), undefined, { pluginToken: 'plug-tok', plugin: fakeDeps(), onPluginUnauthorized: onUnauthorized });
    const plugin = (token?: string) => fetch(`${ep!.baseUrl}/plugin/recall`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ query: 'x' }),
    });
    expect((await plugin()).status).toBe(401);
    expect((await plugin(ep.token)).status).toBe(401); // the MCP bearer is not the plugin's
    expect((await plugin('wrong')).status).toBe(401);
    // One diagnosable record per process, however many bad calls.
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    const good = await plugin('plug-tok');
    expect(good.status).toBe(200);
    expect(await good.json()).toEqual({ value: 'recall-ok' });
    const mcp = await fetch(ep.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer plug-tok' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(mcp.status).toBe(401);
  });

  it('dispatches each method to its dep and returns {value}', async () => {
    const d = fakeDeps();
    const call = (m: string, b: unknown) => handlePluginCall(m, b, d);
    expect(await call('brief', { sessionID: 's1' })).toEqual({ status: 200, json: { value: 'brief-ok' } });
    await call('recall', { query: 'cats' });
    await call('remember', { sessionID: 's1', content: 'likes tea', type: 'preference' });
    await call('person', { name: 'Riya' });
    await call('notes.search', { query: 'plan' });
    await call('note.read', { path: 'a.md' });
    await call('note.update', { sessionID: 's1', path: 'a.md', bullets: ['x', 'y'] });
    await call('notify', { sessionID: 's1', message: 'done' });
    await call('ask', { sessionID: 's1', question: 'which?' });
    await call('delegate', { sessionID: 's1', worker: 'claude', task: 'fix it', directory: '/tmp/p' });
    expect(await call('grant.check', { sessionID: 's1', action: 'edit', resources: ['a.ts'] })).toEqual({ status: 200, json: { value: { allow: true } } });
    expect(d.seen.map((s) => s.filter((x) => x !== undefined))).toEqual([
      ['brief', 's1'],
      ['recall', 'cats'],
      ['remember', 's1', { content: 'likes tea', type: 'preference' }],
      ['person', 'Riya'],
      ['notesSearch', 'plan'],
      ['noteRead', 'a.md'],
      ['noteUpdate', 's1', 'a.md', ['x', 'y']],
      ['notify', 's1', 'done'],
      ['ask', 's1', 'which?'],
      ['delegate', 's1', 'claude', 'fix it', '/tmp/p'],
      ['grantCheck', 's1', 'edit', ['a.ts'], []],
    ]);
    expect((await call('nope', {})).status).toBe(404);
    const bad = await call('recall', {});
    expect(bad.status).toBe(400);
    expect(bad.json).toEqual({ error: expect.any(String) });
  });

  it('brief is empty for a summary session', async () => {
    const context = vi.fn(async () => 'remembered things');
    const projectBrief = vi.fn(async () => 'project memory');
    const deps = createPluginDeps(sources({
      context, projectBrief,
      sessionInfo: async () => ({ directory: '/w', title: 'Yuri · Summarising week 2026-W42' }),
      sessionKind: async (s) => (s === 'ses_sum' ? 'summary' : 'think'),
    }));
    expect(await deps.brief('ses_sum')).toBe('');
    expect(context).not.toHaveBeenCalled();
    expect(projectBrief).not.toHaveBeenCalled();
    // Any other kind keeps its brief.
    expect(await deps.brief('ses_think')).toContain('You work for Yuri');
  });

  it('what_happened passes the range and query through, and is refused for a summary session', async () => {
    const whatHappened = vi.fn(async () => '15:00 · Xcode');
    const deps = createPluginDeps(sources({ sessionKind: async (s) => (s === 'sum' ? 'summary' : 'think'), whatHappened }));
    expect(await handlePluginCall('what_happened', { sessionID: 'ses', at: '2026-11-02T15:00', query: 'xcode', stray: 1 }, deps)).toEqual({ status: 200, json: { value: '15:00 · Xcode' } });
    expect(whatHappened).toHaveBeenCalledWith({ at: '2026-11-02T15:00', from: undefined, to: undefined, query: 'xcode' });
    expect((await handlePluginCall('what_happened', { sessionID: 'sum' }, deps)).json).toEqual({ error: expect.any(String) });
    expect(whatHappened).toHaveBeenCalledTimes(1);
  });

  it('learn and self_edit are refused from jobs and routines (they read untrusted content); only her thinks may', async () => {
    const learn = vi.fn(async () => 'Learned.');
    const selfEdit = vi.fn(async () => 'Added.');
    const deps = createPluginDeps(sources({ sessionKind: async (s) => (s === 'job' ? 'job' : s === 'routine' ? 'routine' : 'think'), learn, selfEdit }));
    for (const sid of ['job', 'routine']) {
      expect((await handlePluginCall('learn', { sessionID: sid, text: 'x' }, deps)).json).toEqual({ error: expect.stringMatching(/only/i) });
      expect((await handlePluginCall('self_edit', { sessionID: sid, file: 'playbook', section: 'a', content: 'b' }, deps)).json).toEqual({ error: expect.stringMatching(/only/i) });
    }
    expect(learn).not.toHaveBeenCalled();
    expect(selfEdit).not.toHaveBeenCalled();
  });

  it('what_happened is refused from a specialist run (the user\'s timeline is not its business)', async () => {
    const whatHappened = vi.fn(async () => 'x');
    const deps = createPluginDeps(sources({ sessionKind: async () => 'job', sessionSpecialistId: async (s) => (s === 'spec' ? 'sp1' : undefined), whatHappened }));
    expect((await handlePluginCall('what_happened', { sessionID: 'spec' }, deps)).json).toEqual({ error: expect.any(String) });
    expect(whatHappened).not.toHaveBeenCalled();
  });

  it('learn and self_edit pass through for her own sessions and are refused for roll-ups and specialist runs', async () => {
    const learn = vi.fn(async () => 'Learned.');
    const selfEdit = vi.fn(async () => 'Added.');
    const deps = createPluginDeps(sources({
      sessionKind: async (s) => (s === 'sum' ? 'summary' : 'think'),
      sessionSpecialistId: async (s) => (s === 'spec' ? 'sp1' : undefined),
      learn, selfEdit,
    }));
    expect((await handlePluginCall('learn', { sessionID: 'ses', text: 'Deploy with pnpm.' }, deps)).json).toEqual({ value: 'Learned.' });
    expect(learn).toHaveBeenCalledWith('Deploy with pnpm.');
    expect((await handlePluginCall('self_edit', { sessionID: 'ses', file: 'playbook', section: 'Deploys', content: 'use pnpm' }, deps)).json).toEqual({ value: 'Added.' });
    expect(selfEdit).toHaveBeenCalledWith({ file: 'playbook', section: 'Deploys', content: 'use pnpm' });
    for (const sid of ['sum', 'spec']) {
      expect((await handlePluginCall('learn', { sessionID: sid, text: 'x' }, deps)).json).toEqual({ error: expect.any(String) });
      expect((await handlePluginCall('self_edit', { sessionID: sid, file: 'playbook', section: 'a', content: 'b' }, deps)).json).toEqual({ error: expect.any(String) });
    }
    expect(learn).toHaveBeenCalledTimes(1);
    expect(selfEdit).toHaveBeenCalledTimes(1);
  });

  it('brief carries the around-you block for a think only, never a job, specialist or summary', async () => {
    const deps = createPluginDeps(sources({
      sessionKind: async (s) => (s === 'job' ? 'job' : s === 'summary' ? 'summary' : 'think'),
      aroundYou: () => '## Around you (last ~90 min)\n- 14:00– · Xcode · 5 min',
    }));
    expect(await deps.brief('think')).toContain('## Around you');
    expect(await deps.brief('job')).not.toContain('## Around you');
    expect(await deps.brief('summary')).toBe('');
  });

  it('brief carries the lessons for thinks and jobs alike, never for a summary', async () => {
    const deps = createPluginDeps(sources({
      sessionKind: async (s) => (s === 'job' ? 'job' : s === 'summary' ? 'summary' : 'think'),
      lessons: () => "## What I've learned — corrected approaches\n- Deploy with pnpm, not npm.",
    }));
    expect(await deps.brief('think')).toContain('Deploy with pnpm');
    expect(await deps.brief('job')).toContain('Deploy with pnpm');
    expect(await deps.brief('summary')).toBe('');
  });

  it('brief carries the roster for a think session and not for a summary', async () => {
    const deps = createPluginDeps(sources({
      sessionKind: async (session) => session === 'summary' ? 'summary' : 'think',
      specialists: () => [researcher],
    } as any));
    expect(await deps.brief('think')).toContain('--- SPECIALISTS ---');
    expect(await deps.brief('summary')).not.toContain('--- SPECIALISTS ---');
  });

  it('brief tells a session with named workers to hand that work to them; none otherwise', async () => {
    const workers: Record<string, Worker[]> = { ses_c: ['claude'], ses_both: ['claude', 'antigravity'] };
    const deps = createPluginDeps(sources({ sessionWorkers: async (s) => workers[s] ?? [] }));
    expect(await deps.brief('ses_c')).toContain(
      'If the user asked you to use Claude Code for part of this task, hand that part to it with the yuri_delegate tool instead of doing it yourself.',
    );
    expect(await deps.brief('ses_both')).toContain('If the user asked you to use Claude Code or agy for part of this task, hand that part to it with the yuri_delegate tool');
    expect(await deps.brief('ses_none')).not.toContain('yuri_delegate');
    // A lookup failure is not fatal: the brief still answers, without the line.
    const failing = createPluginDeps(sources({ sessionWorkers: async () => { throw new Error('gone'); } }));
    expect(await failing.brief('ses_x')).toContain('You work for Yuri');
  });

  it('a summary session reaches no side-effecting method', async () => {
    const saveMemory = vi.fn(async () => ({ ok: true as const, memory: {} }));
    const updateNote = vi.fn(() => 'Updated.');
    const runDelegate = vi.fn(async () => 'delegated');
    const ask = vi.fn(async () => 'blue');
    const notify = vi.fn();
    const grants = new RoutineGrants();
    const token = grants.issue({ runId: 'run_9', routineName: 'Tidy', expiresAt: Date.now() + 60_000 });
    grants.bindSession(token, 'ses_sum');
    const deps = createPluginDeps(sources({
      saveMemory, updateNote, runDelegate, grants,
      reach: { ask, remember: async () => ({ ok: true, memory: {} }), notify, record: () => {} },
      sessionWorkers: async () => ['claude'],
      sessionKind: async (s) => (s === 'ses_sum' ? 'summary' : 'job'),
    }));
    const sum = { sessionID: 'ses_sum' };
    const calls: Array<[string, object]> = [
      ['remember', { ...sum, content: 'likes tea', type: 'preference' }],
      ['note.update', { ...sum, path: 'a.md', bullets: ['x'] }],
      ['notify', { ...sum, message: 'hi' }],
      ['ask', { ...sum, question: 'which?' }],
      ['delegate', { ...sum, worker: 'claude', task: 'fix it' }],
    ];
    for (const [m, b] of calls) {
      const r = await handlePluginCall(m, b, deps);
      expect(r.status, m).toBe(422);
      expect(r.json, m).toEqual({ error: expect.stringContaining('summary') });
    }
    expect(await handlePluginCall('grant.check', { ...sum, action: 'edit', resources: ['a.ts'] }, deps)).toEqual({ status: 200, json: { value: { allow: false } } });
    expect(saveMemory).not.toHaveBeenCalled();
    expect(updateNote).not.toHaveBeenCalled();
    expect(runDelegate).not.toHaveBeenCalled();
    expect(ask).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    // Any other kind is unaffected.
    expect((await handlePluginCall('remember', { sessionID: 'ses_job', content: 'likes tea', type: 'preference' }, deps)).status).toBe(200);
    expect((await handlePluginCall('note.update', { sessionID: 'ses_job', path: 'a.md', bullets: ['x'] }, deps)).status).toBe(200);
    // The session is required, so a write cannot skip the check by leaving it out.
    expect((await handlePluginCall('remember', { content: 'likes tea', type: 'preference' }, deps)).status).toBe(400);
    expect((await handlePluginCall('note.update', { path: 'a.md', bullets: ['x'] }, deps)).status).toBe(400);
  });

  it('remember refuses schedule requests', async () => {
    const deps = createPluginDeps(sources());
    const r = await handlePluginCall('remember', { sessionID: 's1', content: 'remind me every morning at 8 to check the build', type: 'task' }, deps);
    expect(r.json).toEqual({ error: SCHEDULE_REFUSAL });
    const ok = await handlePluginCall('remember', { sessionID: 's1', content: 'Ankur likes green tea', type: 'preference' }, deps);
    expect(ok.status).toBe(200);
  });

  it('remember saves with the "(via opencode)" provenance, like yuri_remember', async () => {
    const saveMemory = vi.fn(async () => ({ ok: true as const, memory: {} }));
    const deps = createPluginDeps(sources({ saveMemory }));
    expect(await handlePluginCall('remember', { sessionID: 's1', content: 'Ankur likes green tea', type: 'preference' }, deps)).toEqual({ status: 200, json: { value: 'Saved.' } });
    expect(saveMemory).toHaveBeenCalledWith('Ankur likes green tea (via opencode)', 'opencode: Ankur likes green tea', 'preference');
  });

  it('note refusals answer 422 {error}, not a 200 value', async () => {
    const deps = createPluginDeps(sources({
      readNote: () => ({ error: 'no note at x.md (use a path from search_notes).' }),
      updateNote: () => ({ error: "x.md is not one of Yuri's notes — only her own notes can be updated." }),
      searchNotes: async () => { throw new PluginError('Notes are not available.'); },
    }));
    expect(await handlePluginCall('note.read', { path: 'x.md' }, deps)).toEqual({ status: 422, json: { error: 'no note at x.md (use a path from search_notes).' } });
    expect(await handlePluginCall('note.update', { sessionID: 's1', path: 'x.md', bullets: ['a'] }, deps)).toEqual({
      status: 422, json: { error: "x.md is not one of Yuri's notes — only her own notes can be updated." },
    });
    expect(await handlePluginCall('notes.search', { query: 'q' }, deps)).toEqual({ status: 422, json: { error: 'Notes are not available.' } });
    // A note that merely starts with other text is returned as it is.
    const plain = createPluginDeps(sources({ readNote: () => '# Plan\nError: handling is below' }));
    expect(await handlePluginCall('note.read', { path: 'p.md' }, plain)).toEqual({ status: 200, json: { value: '# Plan\nError: handling is below' } });
    // A note whose text really starts with "Error: " is a note, not a refusal.
    const real = createPluginDeps(sources({ readNote: () => 'Error: budgets\n- the log said so' }));
    expect(await handlePluginCall('note.read', { path: 'e.md' }, real)).toEqual({ status: 200, json: { value: 'Error: budgets\n- the log said so' } });
  });

  it('a malformed percent-encoding in the method answers 400, not a 500', async () => {
    ep = await startConnectorEndpoint(makeHub(), undefined, { pluginToken: 'plug-tok', plugin: fakeDeps() });
    const r = await fetch(`${ep.baseUrl}/plugin/rec%E0%A4all`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer plug-tok' }, body: '{}',
    });
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ error: 'Bad request.' });
  });

  it('grantCheck allows and records an auto-approval for a live grant', async () => {
    const grants = new RoutineGrants();
    const token = grants.issue({ runId: 'run_7', routineName: 'Tidy', expiresAt: Date.now() + 60_000 });
    grants.bindSession(token, 'ses_run');
    const record = vi.fn();
    const deps = createPluginDeps(sources({ grants, record }));
    expect(await deps.grantCheck('ses_run', 'edit', ['notes.md'])).toEqual({ allow: true });
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ title: 'auto-approved', refId: 'run_7' }));
    expect(grants.forSession('ses_run')?.actions).toEqual(['edit: notes.md']);
    // Every other permission of the bound session goes through too, each one recorded.
    expect(await deps.grantCheck('ses_run', 'external_directory', ['/tmp/x'])).toEqual({ allow: true });
    expect(await deps.grantCheck('ses_run', 'read', ['/proj/.env'])).toEqual({ allow: true });
    expect(grants.forSession('ses_run')?.actions).toEqual(['edit: notes.md', 'external_directory: /tmp/x', 'read: /proj/.env']);
    // A subagent would wait for an approval nobody gives, and a shell command could read her
    // server's secrets from its env: neither is lifted nor recorded.
    expect(await deps.grantCheck('ses_run', 'subagent', ['*'])).toEqual({ allow: false });
    expect(await deps.grantCheck('ses_run', 'shell', ['ls'])).toEqual({ allow: false });
    expect(grants.forSession('ses_run')?.actions).toHaveLength(3);
  });

  it('an opencode specialist\'s shell follows the judgment (which asks unless its auto mode is on)', async () => {
    const asks = vi.fn(async () => ({ decision: 'user' as const, reasonType: 'hard_line' as const, reason: 'commands ask you on this agent', rowId: 'd1' }));
    const off = createPluginDeps(sources({ sessionSpecialistId: async () => 'sp1', judge: asks }));
    expect(await off.grantCheck('ses_specialist', 'shell', ['git status'])).toEqual({ allow: false });
    expect(asks).toHaveBeenCalledWith('ses_specialist', 'shell', ['git status'], undefined);
    const allows = vi.fn(async () => ({ decision: 'allow' as const, reasonType: 'rule' as const, reason: 'Matched git status', rowId: 'd2' }));
    const on = createPluginDeps(sources({ sessionSpecialistId: async () => 'sp1', judge: allows }));
    expect(await on.grantCheck('ses_specialist', 'shell', ['git status'], [{ command: 'git status' }])).toEqual({ allow: true });
    // A sub-agent always asks, whatever the judgment says.
    expect(await on.grantCheck('ses_specialist', 'subagent', ['*'])).toEqual({ allow: false });
    const denies = vi.fn(async () => ({ decision: 'deny' as const, reasonType: 'brain' as const, reason: 'no', rowId: 'd3' }));
    expect(await createPluginDeps(sources({ sessionSpecialistId: async () => 'sp1', judge: denies })).grantCheck('ses_specialist', 'shell', ['x'], [{ command: 'x' }])).toEqual({ allow: false });
  });

  it('a specialist\'s shell ask is judged on the whole command the plugin captured, every candidate', async () => {
    const judge = vi.fn(async (_s: string, _a: string, _r: string[], raw?: { command: string }) => ({
      decision: raw?.command === 'ls -la' ? 'allow' as const : 'user' as const, reasonType: 'rule' as const, reason: 'x', rowId: 'd',
    }));
    const deps = createPluginDeps(sources({ sessionSpecialistId: async () => 'sp1', judge }));
    expect(await deps.grantCheck('ses_specialist', 'shell', ['ls -la'], [{ command: 'ls -la', workdir: 'apps' }])).toEqual({ allow: true });
    expect(judge).toHaveBeenLastCalledWith('ses_specialist', 'shell', ['ls -la'], { command: 'ls -la', workdir: 'apps' });
    // One candidate that must ask is enough to ask.
    expect(await deps.grantCheck('ses_specialist', 'shell', ['ls -la'], [{ command: 'ls -la' }, { command: 'echo "ls -la"; cat x' }])).toEqual({ allow: false });
    // No captured command: the judge is told so (and asks).
    judge.mockClear();
    expect(await deps.grantCheck('ses_specialist', 'shell', ['ls -la'], [])).toEqual({ allow: false });
    expect(judge).toHaveBeenCalledWith('ses_specialist', 'shell', ['ls -la'], undefined);
  });

  it('grant.check reads well-formed commands from the body and drops the rest', async () => {
    const seen: unknown[] = [];
    const deps = { grantCheck: async (...a: unknown[]) => { seen.push(a); return { allow: false }; } } as any;
    await handlePluginCall('grant.check', { sessionID: 's1', action: 'shell', resources: ['ls'], commands: [{ command: 'ls', workdir: 'a' }, { command: 5 }, 'x', { command: 'pwd', workdir: 7 }] }, deps);
    expect(seen[0]).toEqual(['s1', 'shell', ['ls'], [{ command: 'ls', workdir: 'a' }, { command: 'pwd' }]]);
    await handlePluginCall('grant.check', { sessionID: 's1', action: 'edit', resources: ['a.ts'] }, deps);
    expect(seen[1]).toEqual(['s1', 'edit', ['a.ts'], []]);
  });

  it('grantCheck records a repeated evaluation of the same action once within a few seconds', async () => {
    const grants = new RoutineGrants();
    const token = grants.issue({ runId: 'run_8', routineName: 'Tidy', expiresAt: Date.now() + 600_000 });
    grants.bindSession(token, 'ses_run');
    const record = vi.fn();
    let t = 1_000_000;
    const deps = createPluginDeps(sources({ grants, record }), () => t);
    expect(await deps.grantCheck('ses_run', 'edit', ['a.ts'])).toEqual({ allow: true });
    t += 1000;
    // opencode evaluates the same ask again (each rule pass): still allowed, not logged twice.
    expect(await deps.grantCheck('ses_run', 'edit', ['a.ts'])).toEqual({ allow: true });
    expect(await deps.grantCheck('ses_run', 'edit', ['b.ts'])).toEqual({ allow: true });
    expect(record).toHaveBeenCalledTimes(2);
    expect(grants.forSession('ses_run')?.actions).toEqual(['edit: a.ts', 'edit: b.ts']);
    // A real second edit later is a new approval.
    t += 10_000;
    await deps.grantCheck('ses_run', 'edit', ['a.ts']);
    expect(record).toHaveBeenCalledTimes(3);
  });

  it('grantCheck never allows an unbound session, whatever the action', async () => {
    const deps = createPluginDeps(sources({ grants: new RoutineGrants() }));
    for (const a of ['edit', 'shell', 'external_directory', 'read', 'subagent']) {
      expect(await deps.grantCheck('ses_unbound', a, ['x'])).toEqual({ allow: false });
    }
  });

  it('ignores a session without a live grant', async () => {
    const grants = new RoutineGrants();
    const live = grants.issue({ runId: 'run_1', routineName: 'R', expiresAt: Date.now() + 60_000 });
    grants.bindSession(live, 'ses_parent');
    const expired = grants.issue({ runId: 'run_2', routineName: 'R', expiresAt: Date.now() + 60_000 });
    grants.bindSession(expired, 'ses_old');
    grants.revoke('run_2');
    const record = vi.fn();
    const deps = createPluginDeps(sources({ grants, record }));
    expect(await deps.grantCheck('ses_other', 'edit', ['a'])).toEqual({ allow: false });
    expect(await deps.grantCheck('ses_old', 'shell', ['ls'])).toEqual({ allow: false });
    // A subagent child is its own session: not bound, so not granted.
    expect(await deps.grantCheck('ses_child_of_parent', 'edit', ['a'])).toEqual({ allow: false });
    expect(await deps.grantCheck('', 'edit', ['a'])).toEqual({ allow: false });
    expect(record).not.toHaveBeenCalled();
  });

  it('strips yuri_session and yuri_grant from tool args before the hub sees them', async () => {
    const hub = makeHub();
    const grants = new RoutineGrants();
    const token = grants.issue({ runId: 'r', routineName: 'R', expiresAt: Date.now() + 60_000 });
    grants.bindSession(token, 'ses_a');
    await handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'github__create_issue', arguments: { title: 'A', yuri_session: 'ses_a', yuri_grant: 'rg_forged' } } }, hub, 'opencode', undefined, undefined, grants);
    await handleRpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'use_connected_tool', arguments: { tool: 'github__create_issue', yuri_session: 'ses_a', arguments: { title: 'B', yuri_session: 'ses_x', yuri_grant: 'rg_forged' } } } }, hub, 'opencode', undefined, undefined, grants);
    await handleRpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'github__create_issue', arguments: { title: 'C', yuri_session: 'ses_unbound' } } }, hub, 'opencode', undefined, undefined, grants);
    expect(hub.calls).toEqual([
      { name: 'github__create_issue', args: { title: 'A' }, who: 'opencode', grant: token },
      { name: 'github__create_issue', args: { title: 'B' }, who: 'opencode', grant: token },
      { name: 'github__create_issue', args: { title: 'C' }, who: 'opencode' },
    ]);
  });

  it('prefers _meta session over a yuri_session argument', async () => {
    const hub = makeHub();
    const grants = new RoutineGrants();
    const real = grants.issue({ runId: 'r1', routineName: 'R', expiresAt: Date.now() + 60_000 });
    grants.bindSession(real, 'ses_real');
    const forged = grants.issue({ runId: 'r2', routineName: 'R', expiresAt: Date.now() + 60_000 });
    grants.bindSession(forged, 'ses_forged');
    await handleRpc({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'github__create_issue', arguments: { title: 'A', yuri_session: 'ses_forged' }, _meta: { 'ai.opencode/sessionID': 'ses_real', progressToken: 3 } },
    }, hub, 'opencode', undefined, undefined, grants);
    expect(hub.calls).toEqual([{ name: 'github__create_issue', args: { title: 'A' }, who: 'opencode', grant: real }]);
  });

  it('delegate refuses a worker not in the session\'s metadata.yuri.workers', async () => {
    const runDelegate = vi.fn(async () => 'job done');
    const deps = createPluginDeps(sources({ sessionWorkers: async (s) => (s === 'ses_c' ? ['claude'] : []), runDelegate }));
    const refusedClaude = await handlePluginCall('delegate', { sessionID: 'ses_none', worker: 'claude', task: 't' }, deps);
    expect(refusedClaude.json).toEqual({ error: "The user didn't ask for Claude Code on this task." });
    const refusedAgy = await handlePluginCall('delegate', { sessionID: 'ses_c', worker: 'antigravity', task: 't' }, deps);
    expect(refusedAgy.json).toEqual({ error: "The user didn't ask for agy on this task." });
    expect(runDelegate).not.toHaveBeenCalled();
    const ok = await handlePluginCall('delegate', { sessionID: 'ses_c', worker: 'claude', task: 't' }, deps);
    expect(ok.json).toEqual({ value: 'job done' });
  });

  it('delegate with a specialist skips the workers gate and returns a job id at once', async () => {
    const runSpecialist = vi.fn(async () => ({ jobId: 'job_specialist', text: 'The Researcher is on it; I\'ll hear when it\'s done.' }));
    const deps = createPluginDeps(sources({
      sessionWorkers: async () => [],
      specialists: () => [researcher],
      runSpecialist,
    } as any));
    const result = await handlePluginCall('delegate', {
      sessionID: 'ses_think', task: 'Compare the sources', specialist: 'Researcher',
    }, deps);
    expect(result.json).toEqual({ value: { jobId: 'job_specialist', text: 'The Researcher is on it; I\'ll hear when it\'s done.' } });
    expect(runSpecialist).toHaveBeenCalledWith('ses_think', researcher, 'Compare the sources', undefined, undefined);
  });

  it('delegate with a specialist is refused from a specialist run', async () => {
    const runSpecialist = vi.fn(async () => ({ jobId: 'job_specialist', text: 'started' }));
    const deps = createPluginDeps(sources({
      sessionSpecialistId: async () => 'sp_research',
      specialists: () => [researcher],
      runSpecialist,
    } as any));
    const result = await handlePluginCall('delegate', {
      sessionID: 'ses_specialist', task: 'delegate', specialist: 'Researcher',
    }, deps);
    expect(result.json).toEqual({ error: "A specialist can't hand work to another specialist." });
    expect(runSpecialist).not.toHaveBeenCalled();
  });

  it('a PluginError from a dep comes back as {error} text, verbatim', async () => {
    const d = { ...fakeDeps(), recall: async () => { throw new PluginError('Not now.'); } };
    expect((await handlePluginCall('recall', { query: 'x' }, d)).json).toEqual({ error: 'Not now.' });
  });
});

describe('delegateOutcome', () => {
  it('a finished job is its text', () => {
    expect(delegateOutcome({ ok: true, text: 'Done.', jobId: 'job_1' })).toBe('Done.');
  });
  it('a failed job is a refusal the model reads', () => {
    expect(() => delegateOutcome({ ok: false, text: 'The claude job failed', jobId: 'job_1' })).toThrow(PluginError);
  });
  it('a still-running job is a normal value that says not to start it again', () => {
    const text = delegateOutcome({ ok: true, running: true, text: 'x', jobId: 'job_7' });
    expect(text).toContain('still running');
    expect(text).toContain('job_7');
    expect(text).toMatch(/do not start it again/i);
    expect(text).toMatch(/announced/i);
  });
});
