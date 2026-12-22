import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BrainRuns, type BrainRun } from './runs';
import { RoutineGrants } from '../routines/grants';
import { RunApprovals } from './run-approvals';
import { APPROVAL_TIMEOUT_MS } from '../approvals';
import type { PermissionRequest } from './permissions';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-run-approvals-')); });
afterEach(() => { vi.useRealTimers(); fs.rmSync(dir, { recursive: true, force: true }); });

function setup(o: { persistAlways?: (t: string, i: unknown) => void; judge?: any; hasWindow?: () => boolean; speakDeny?: (run: BrainRun, toolName: string, input: unknown) => void; rememberAlways?: (specialistId: string, grant: any) => void } = {}) {
  const runs = new BrainRuns(path.join(dir, 'runs.json'));
  const grants = new RoutineGrants();
  const record = vi.fn();
  const interrupt = vi.fn();
  const ra = new RunApprovals({
    prefix: 'cperm_', runs, grants, activity: { record } as any, interrupt,
    ...(o.persistAlways ? { persistAlways: o.persistAlways } : {}),
    ...(o.judge ? { judge: o.judge } : {}),
    ...(o.hasWindow ? { hasWindow: o.hasWindow } : {}),
    ...(o.speakDeny ? { speakDeny: o.speakDeny } : {}),
    ...(o.rememberAlways ? { rememberAlways: o.rememberAlways } : {}),
    shellTools: ['Bash'], subagentTools: ['Agent', 'Task'],
  });
  const cards: PermissionRequest[] = [];
  const resolved: Array<[string, string]> = [];
  ra.onPermission = (p) => cards.push(p);
  ra.onResolved = (id, reply) => resolved.push([id, reply]);
  const start = (extra: Partial<BrainRun> = {}, session: string | null = 'sess-1') => {
    const run = runs.start({ agent: 'claude', sessionId: null, kind: 'job', cwd: '/proj', title: 'T', workers: [], ...extra });
    if (session) runs.bindSession(run.token, session);
    return run;
  };
  return { runs, grants, record, interrupt, ra, cards, resolved, start };
}

const flush = () => new Promise((r) => setImmediate(r));

describe('RunApprovals', () => {
  it('specialist allow is granted without a card', async () => {
    const judge = vi.fn(async () => ({ decision: 'allow', reasonType: 'grant', reason: 'folder', rowId: 'd1' }));
    const t = setup({ judge }); const run = t.start({ specialistId: 'sp1' });
    expect(await t.ra.ask(run, 'Edit', { file_path: '/proj/a.ts' }, new AbortController().signal)).toEqual({ allow: true });
    expect(judge).toHaveBeenCalled(); expect(t.cards).toHaveLength(0);
  });
  it('specialist user outcome goes to the ordinary card', async () => {
    const judge = vi.fn(async () => ({ decision: 'user', reasonType: 'brain_timeout', reason: 'unclear', rowId: 'd1' }));
    const t = setup({ judge, hasWindow: () => true }); const run = t.start({ specialistId: 'sp1' });
    const pending = t.ra.ask(run, 'Edit', { file_path: '/proj/a.ts' }, new AbortController().signal);
    await flush();
    expect(t.cards[0]?.action).toContain("Yuri wasn't sure: unclear");
    t.ra.reply(t.cards[0]!.id, 'once');
    expect((await pending).allow).toBe(true);
  });
  it('a Yuri deny does not end the run', async () => {
    const judge = vi.fn(async () => ({ decision: 'deny', reasonType: 'brain', reason: 'not relevant', rowId: 'd1' }));
    const speakDeny = vi.fn(); const t = setup({ judge, speakDeny }); const run = t.start({ specialistId: 'sp1' });
    expect(await t.ra.ask(run, 'Edit', { file_path: '/proj/a.ts' }, new AbortController().signal)).toMatchObject({ allow: false, message: 'Yuri declined: not relevant' });
    expect(t.interrupt).not.toHaveBeenCalled(); expect(speakDeny).toHaveBeenCalledOnce();
    await t.ra.ask(run, 'Edit', { file_path: '/proj/b.ts' }, new AbortController().signal);
    expect(speakDeny).toHaveBeenCalledOnce();
    const other = t.start({ specialistId: 'sp1' }, 'sess-2');
    await t.ra.ask(other, 'Edit', { file_path: '/proj/c.ts' }, new AbortController().signal);
    expect(speakDeny).toHaveBeenCalledTimes(2);
  });
  it('a shell tool shows a bash card with the command, session and folder; once allows, input unchanged', async () => {
    const t = setup();
    const run = t.start();
    const input = { command: 'npm test', description: 'run tests' };
    const p = t.ra.ask(run, 'Bash', input, new AbortController().signal);
    await flush();
    expect(t.cards).toHaveLength(1);
    const c = t.cards[0]!;
    expect(c.id).toMatch(/^cperm_[0-9a-f-]{36}$/);
    expect(c).toMatchObject({ kind: 'bash', target: 'npm test', sessionId: 'sess-1', directory: '/proj', always: [] });
    expect(t.ra.list().map((x) => x.id)).toEqual([c.id]);
    expect(t.ra.owns(c.id)).toBe(true);
    expect(t.ra.reply(c.id, 'once')).toEqual({ ok: true });
    const a = await p;
    expect(a.allow).toBe(true);
    expect(a.updatedInput ?? input).toBe(input);
    expect(t.resolved).toEqual([[c.id, 'once']]);
    expect(t.ra.list()).toEqual([]);
  });

  it('reject denies and interrupts the run exactly once', async () => {
    const t = setup();
    const run = t.start();
    const p1 = t.ra.ask(run, 'Bash', { command: 'a' }, new AbortController().signal);
    const p2 = t.ra.ask(run, 'Bash', { command: 'b' }, new AbortController().signal);
    await flush();
    t.ra.reply(t.cards[0]!.id, 'reject');
    t.ra.reply(t.cards[1]!.id, 'reject');
    expect(await p1).toEqual({ allow: false, message: 'The user declined.' });
    expect((await p2).allow).toBe(false);
    expect(t.interrupt).toHaveBeenCalledTimes(1);
    expect(t.interrupt).toHaveBeenCalledWith(run.token);
  });

  it("a specialist's card never offers or saves Always, even when the brain can persist it", async () => {
    const persistAlways = vi.fn();
    const judge = vi.fn(async () => ({ decision: 'user', reasonType: 'hard_line', reason: 'deletes files', rowId: 'd1' }));
    const t = setup({ persistAlways, judge, hasWindow: () => true });
    const run = t.start({ specialistId: 'sp1' });
    const p = t.ra.ask(run, 'Bash', { command: 'rm -rf build' }, new AbortController().signal);
    await flush();
    expect(t.cards[0]?.always).toEqual([]);
    t.ra.reply(t.cards[0]!.id, 'always');
    expect((await p).allow).toBe(true);
    expect(persistAlways).not.toHaveBeenCalled();
    expect(t.resolved[0]![1]).toBe('once');
  });

  it('always with persistAlways allows and persists; the card offers it', async () => {
    const persistAlways = vi.fn();
    const t = setup({ persistAlways });
    const run = t.start();
    const input = { file_path: '/proj/a.ts', old_string: 'x', new_string: 'y' };
    const p = t.ra.ask(run, 'Edit', input, new AbortController().signal);
    await flush();
    expect(t.cards[0]).toMatchObject({ kind: 'edit', target: '/proj/a.ts', always: ['/proj/a.ts'] });
    t.ra.reply(t.cards[0]!.id, 'always');
    expect((await p).allow).toBe(true);
    expect(persistAlways).toHaveBeenCalledWith('Edit', input);
    expect(t.resolved[0]![1]).toBe('always');
  });

  it('always without persistAlways counts as once; cards carry no always patterns', async () => {
    const t = setup();
    const run = t.start();
    const p = t.ra.ask(run, 'Edit', { file_path: '/proj/a.ts' }, new AbortController().signal);
    await flush();
    expect(t.cards[0]!.always).toEqual([]);
    t.ra.reply(t.cards[0]!.id, 'always');
    expect((await p).allow).toBe(true);
    expect(t.resolved[0]![1]).toBe('once');
    expect(t.interrupt).not.toHaveBeenCalled();
  });

  describe('routine grants', () => {
    function granted(t: ReturnType<typeof setup>) {
      t.grants.issue({ runId: 'rr1', routineName: 'Inbox', expiresAt: Date.now() + 60_000 });
      return t.start({ kind: 'routine', routineRunId: 'rr1' });
    }

    it('an edit in a granted routine run is auto-allowed, recorded on the grant and logged', async () => {
      const t = setup();
      const run = granted(t);
      const input = { file_path: '/proj/a.ts' };
      const a = await t.ra.ask(run, 'Edit', input, new AbortController().signal);
      expect(a.allow).toBe(true);
      expect(t.cards).toEqual([]);
      expect(t.grants.actionsFor('rr1')).toEqual(['wants to edit a file: /proj/a.ts']);
      expect(t.record).toHaveBeenCalledWith(expect.objectContaining({ title: 'auto-approved', refId: 'rr1' }));
    });

    it('shell and sub-agent tools still ask on screen', async () => {
      const t = setup();
      const run = granted(t);
      void t.ra.ask(run, 'Bash', { command: 'rm x' }, new AbortController().signal);
      void t.ra.ask(run, 'Agent', { description: 'd', prompt: 'p' }, new AbortController().signal);
      void t.ra.ask(run, 'Task', { description: 'd', prompt: 'p' }, new AbortController().signal);
      await flush();
      expect(t.cards.map((c) => c.kind)).toEqual(['bash', 'task', 'task']);
      expect(t.grants.actionsFor('rr1')).toEqual([]);
      expect(t.record).not.toHaveBeenCalled();
    });

    it('a shell tool with an unexpected input shape still asks', async () => {
      const t = setup();
      const run = granted(t);
      void t.ra.ask(run, 'Bash', { cmd: 'rm x' }, new AbortController().signal);
      await flush();
      expect(t.cards).toHaveLength(1);
    });

    it('no grant for a non-routine run, another routine run, or a revoked grant', async () => {
      const t = setup();
      t.grants.issue({ runId: 'rr1', routineName: 'Inbox', expiresAt: Date.now() + 60_000 });
      const job = t.start({ kind: 'job', routineRunId: 'rr1' }, 's-a');
      const other = t.start({ kind: 'routine', routineRunId: 'rr2' }, 's-b');
      t.grants.issue({ runId: 'rr3', routineName: 'X', expiresAt: Date.now() + 60_000 });
      t.grants.revoke('rr3');
      const revoked = t.start({ kind: 'routine', routineRunId: 'rr3' }, 's-c');
      for (const r of [job, other, revoked]) void t.ra.ask(r, 'Edit', { file_path: '/a' }, new AbortController().signal);
      await flush();
      expect(t.cards).toHaveLength(3);
    });
  });

  it('a target longer than 2000 chars is denied with no card', async () => {
    const t = setup();
    const run = t.start();
    const a = await t.ra.ask(run, 'Bash', { command: 'x'.repeat(2001) }, new AbortController().signal);
    expect(a.allow).toBe(false);
    expect(a.message).toMatch(/too long/);
    expect(t.cards).toEqual([]);
  });

  it('abort withdraws the card as expired', async () => {
    const t = setup();
    const run = t.start();
    const ac = new AbortController();
    const p = t.ra.ask(run, 'Bash', { command: 'ls' }, ac.signal);
    await flush();
    ac.abort();
    expect((await p).allow).toBe(false);
    expect(t.resolved).toEqual([[t.cards[0]!.id, 'expired']]);
    expect(t.ra.list()).toEqual([]);
    expect(t.interrupt).not.toHaveBeenCalled();
  });

  it('no answer within the card timeout → denied, card expired', async () => {
    vi.useFakeTimers();
    const t = setup();
    const run = t.start();
    const p = t.ra.ask(run, 'Bash', { command: 'ls' }, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(APPROVAL_TIMEOUT_MS);
    expect(await p).toEqual({ allow: false, message: 'No answer on screen in time.' });
    expect(t.resolved).toEqual([[t.cards[0]!.id, 'expired']]);
  });

  it('a reply to an unknown id is refused', () => {
    const t = setup();
    expect(t.ra.reply('cperm_nope', 'once').ok).toBe(false);
    expect(t.ra.owns('aperm_x')).toBe(false);
    expect(t.ra.owns('yuri-x')).toBe(false);
  });

  it('expireRun clears that run\'s cards only', async () => {
    const t = setup();
    const a = t.start({}, 's-a');
    const b = t.start({}, 's-b');
    const pa = t.ra.ask(a, 'Bash', { command: 'a' }, new AbortController().signal);
    void t.ra.ask(b, 'Bash', { command: 'b' }, new AbortController().signal);
    await flush();
    t.ra.expireRun(a.token);
    expect((await pa).allow).toBe(false);
    expect(t.resolved).toEqual([[t.cards[0]!.id, 'expired']]);
    expect(t.ra.list().map((c) => c.target)).toEqual(['b']);
  });

  it('an ask before the session is bound waits for bindSession, then shows the card with it', async () => {
    vi.useFakeTimers();
    const t = setup();
    const run = t.start({}, null);
    const p = t.ra.ask(run, 'Bash', { command: 'ls' }, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.cards).toEqual([]);
    expect(t.ra.list()).toEqual([]);
    t.runs.bindSession(run.token, 'late-sess');
    await vi.advanceTimersByTimeAsync(500);
    expect(t.cards).toHaveLength(1);
    expect(t.cards[0]!.sessionId).toBe('late-sess');
    t.ra.reply(t.cards[0]!.id, 'once');
    expect((await p).allow).toBe(true);
  });

  it('an ask that never sees a session is denied at the card timeout, with no card', async () => {
    vi.useFakeTimers();
    const t = setup();
    const run = t.start({}, null);
    const p = t.ra.ask(run, 'Bash', { command: 'ls' }, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(APPROVAL_TIMEOUT_MS);
    expect(await p).toEqual({ allow: false, message: 'No answer on screen in time.' });
    expect(t.cards).toEqual([]);
    expect(t.resolved).toEqual([]);
  });

  it('a run that ended, or a roll-up, never shows a card', async () => {
    const t = setup();
    const ended = t.start({}, 's-a');
    t.runs.end(ended.token, 'done');
    expect((await t.ra.ask(ended, 'Bash', { command: 'ls' }, new AbortController().signal)).allow).toBe(false);
    const summary = t.start({ kind: 'summary' }, 's-b');
    expect((await t.ra.ask(summary, 'Read', { file_path: '/a' }, new AbortController().signal)).allow).toBe(false);
    expect(t.cards).toEqual([]);
  });

  it('agy: run_command is the shell tool, its CommandLine the target', async () => {
    const runs = new BrainRuns(path.join(dir, 'runs.json'));
    const grants = new RoutineGrants();
    const ra = new RunApprovals({ prefix: 'aperm_', runs, grants, activity: { record: vi.fn() } as any, interrupt: vi.fn(), shellTools: ['run_command'], subagentTools: [] });
    const cards: PermissionRequest[] = [];
    ra.onPermission = (c) => cards.push(c);
    grants.issue({ runId: 'rr1', routineName: 'R', expiresAt: Date.now() + 60_000 });
    const run = runs.start({ agent: 'agy', sessionId: 'c1', kind: 'routine', routineRunId: 'rr1', cwd: '/p', title: 't', workers: [] });
    void ra.ask(run, 'run_command', { CommandLine: 'touch x' }, new AbortController().signal);
    await flush();
    expect(cards[0]).toMatchObject({ kind: 'bash', target: 'touch x' });
    expect(cards[0]!.id).toMatch(/^aperm_/);
  });
  it('judges what the caller says really runs (agy: the command alone, in its own folder), and shows the card text', async () => {
    const judge = vi.fn(async () => ({ decision: 'user', reasonType: 'hard_line', reason: 'accesses secrets', rowId: 'd1' }));
    const t = setup({ judge, hasWindow: () => true }); const run = t.start({ specialistId: 'sp1' });
    void t.ra.ask(run, 'Bash', { command: 'cat token (in /home/u/.yuri)' }, new AbortController().signal, { input: { command: 'cat token' }, cwd: '/home/u/.yuri', partial: true });
    await vi.waitFor(() => expect(t.cards).toHaveLength(1));
    expect(judge).toHaveBeenCalledWith(run, 'Bash', { command: 'cat token' }, { cwd: '/home/u/.yuri', partial: true });
    expect(t.cards[0]!.target).toContain('(in /home/u/.yuri)');
  });
  it('a specialist\'s card offers exactly what Yuri would remember, and Always saves it for that specialist', async () => {
    const grant = { kind: 'shell', pattern: 'git push origin main' };
    const judge = vi.fn(async () => ({ decision: 'user', reasonType: 'hard_line', reason: 'changes or sends repository data', rowId: 'd1', grant }));
    const rememberAlways = vi.fn();
    const t = setup({ judge, hasWindow: () => true, rememberAlways }); const run = t.start({ specialistId: 'sp1' });
    const answer = t.ra.ask(run, 'Bash', { command: 'git push origin main' }, new AbortController().signal);
    await vi.waitFor(() => expect(t.cards).toHaveLength(1));
    expect(t.cards[0]).toMatchObject({ always: ['git push origin main'], canAlways: true });
    t.ra.reply(t.cards[0]!.id, 'always');
    expect(await answer).toEqual({ allow: true });
    expect(rememberAlways).toHaveBeenCalledWith('sp1', grant);
    expect(t.resolved).toEqual([[t.cards[0]!.id, 'always']]);
  });
  it('a specialist\'s card with nothing to remember has no Always, and a stray "always" is a yes for once', async () => {
    const judge = vi.fn(async () => ({ decision: 'user', reasonType: 'hard_line', reason: 'sub-agent requests ask you', rowId: 'd1' }));
    const rememberAlways = vi.fn();
    const t = setup({ judge, hasWindow: () => true, rememberAlways }); const run = t.start({ specialistId: 'sp1' });
    const answer = t.ra.ask(run, 'Bash', { command: 'ls' }, new AbortController().signal);
    await vi.waitFor(() => expect(t.cards).toHaveLength(1));
    expect(t.cards[0]).toMatchObject({ always: [], canAlways: false });
    t.ra.reply(t.cards[0]!.id, 'always');
    expect(await answer).toEqual({ allow: true });
    expect(rememberAlways).not.toHaveBeenCalled();
  });
});

