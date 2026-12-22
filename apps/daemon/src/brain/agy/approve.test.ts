import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BrainRuns, type BrainRun } from '../runs';
import { RoutineGrants } from '../../routines/grants';
import { RunApprovals } from '../run-approvals';
import { APPROVAL_TIMEOUT_MS } from '../../approvals';
import { AGY_HOOK_NAME, AGY_HOOK_TIMEOUT_S, applyInstall } from '../../agy/approval-hook';
import type { PermissionRequest } from '../permissions';
import {
  AGY_SHELL_TOOLS, AGY_SUBAGENT_TOOLS, agyApprovalsInstalled, agyBrainApprove, isBrainJob,
} from './approve';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-agy-approve-')); });
afterEach(() => { vi.useRealTimers(); fs.rmSync(dir, { recursive: true, force: true }); });

function setup() {
  const runs = new BrainRuns(path.join(dir, 'runs.json'));
  const grants = new RoutineGrants();
  const record = vi.fn();
  const interrupt = vi.fn();
  const approvals = new RunApprovals({
    prefix: 'aperm_', runs, grants, activity: { record } as any, interrupt,
    shellTools: [...AGY_SHELL_TOOLS], subagentTools: [...AGY_SUBAGENT_TOOLS],
  });
  const cards: PermissionRequest[] = [];
  approvals.onPermission = (p) => cards.push(p);
  const approve = agyBrainApprove({ runs, approvals });
  const start = (extra: Partial<BrainRun> = {}) => {
    const run = runs.start({ agent: 'agy', sessionId: null, kind: 'job', cwd: '/proj', title: 'T', workers: [], ...extra });
    runs.bindSession(run.token, 'conv-1');
    return run;
  };
  return { runs, grants, record, interrupt, approvals, cards, approve, start };
}

const body = (args: Record<string, unknown>, name = 'run_command') => ({
  conversationId: 'conv-1', stepIdx: 2, modelName: 'gemini-3.8-flash-low', workspacePaths: ['/proj'],
  toolCall: { name, args: { WaitMsBeforeAsync: 5000, toolSummary: 'x', ...args } },
});
const flush = () => new Promise((r) => setImmediate(r));

describe('isBrainJob', () => {
  it('is true only for brain_ ids', () => {
    expect(isBrainJob('brain_abc')).toBe(true);
    expect(isBrainJob('job_abc')).toBe(false);
    expect(isBrainJob('')).toBe(false);
    expect(isBrainJob(undefined as unknown as string)).toBe(false);
  });
});

describe('agyBrainApprove', () => {
  it('run_command of a live run shows a bash card with the command; once → auto_approve', async () => {
    const t = setup();
    const run = t.start();
    const p = t.approve(`brain_${run.id}`, body({ CommandLine: 'git status' }));
    await flush();
    expect(t.cards).toHaveLength(1);
    expect(t.cards[0]).toMatchObject({ kind: 'bash', target: 'git status', directory: '/proj', sessionId: 'conv-1' });
    expect(t.cards[0]!.id).toMatch(/^aperm_/);
    t.approvals.reply(t.cards[0]!.id, 'once');
    expect(await p).toEqual({ decision: 'auto_approve' });
  });

  it('passes RunApprovals exactly {command} for run_command', async () => {
    const t = setup();
    const run = t.start();
    const ask = vi.fn().mockResolvedValue({ allow: true });
    const approve = agyBrainApprove({ runs: t.runs, approvals: { ask } });
    expect(await approve(`brain_${run.id}`, body({ CommandLine: 'git status' }))).toEqual({ decision: 'auto_approve' });
    // The card gets exactly {command}; the judgment gets the command and the folder it runs in.
    expect(ask).toHaveBeenCalledWith(run, 'run_command', { command: 'git status' }, expect.any(AbortSignal), { input: { command: 'git status' }, cwd: '/proj' });
  });

  it('reject → deny "The user declined." and the run is interrupted', async () => {
    const t = setup();
    const run = t.start();
    const p = t.approve(`brain_${run.id}`, body({ CommandLine: 'rm -rf build' }));
    await flush();
    t.approvals.reply(t.cards[0]!.id, 'reject');
    expect(await p).toEqual({ decision: 'deny', reason: 'The user declined.' });
    expect(t.interrupt).toHaveBeenCalledWith(run.token);
  });

  it('unknown, forged, ended, or non-agy runs are denied with no card', async () => {
    const t = setup();
    const ended = t.start();
    t.runs.end(ended.token, 'done');
    const claude = t.runs.start({ agent: 'claude', sessionId: null, kind: 'job', cwd: '/proj', title: 'T', workers: [] });
    const live = t.start();
    const want = { decision: 'deny', reason: 'This Yuri run has ended.' };
    for (const id of ['brain_nope', `brain_${ended.id}`, `brain_${claude.id}`, live.id, `job_${live.id}`, 'brain_']) {
      expect(await t.approve(id, body({ CommandLine: 'ls' }))).toEqual(want);
    }
    expect(t.cards).toEqual([]);
  });

  it('a run read back from disk (no token) is denied', async () => {
    const t = setup();
    const run = t.start();
    const again = new BrainRuns(path.join(dir, 'runs.json'));
    const approve = agyBrainApprove({ runs: again, approvals: t.approvals });
    expect(again.byId(run.id)?.state).toBe('running');
    expect(await approve(`brain_${run.id}`, body({ CommandLine: 'ls' }))).toEqual({ decision: 'deny', reason: 'This Yuri run has ended.' });
  });

  it('malformed hook input is denied with no card', async () => {
    const t = setup();
    const run = t.start();
    const job = `brain_${run.id}`;
    const bad: unknown[] = [
      null, 'x', [], {}, { toolCall: null }, { toolCall: { args: { CommandLine: 'ls' } } },
      { toolCall: { name: 'run_command', args: 'ls' } },
      body({ CommandLine: '' }), body({ CommandLine: '   ' }), body({ CommandLine: 42 }), body({}),
      body({ CommandLine: 'ls', Cwd: 7 }), body({ CommandLine: 'ls', Cwd: '' }),
    ];
    for (const b of bad) expect(await t.approve(job, b)).toEqual({ decision: 'deny', reason: "Yuri couldn't read that request." });
    expect(t.cards).toEqual([]);
  });

  it('shows the command\'s own folder when it differs from the run\'s (RA2)', async () => {
    const t = setup();
    const run = t.start();
    const ask = vi.fn().mockResolvedValue({ allow: true });
    const approve = agyBrainApprove({ runs: t.runs, approvals: { ask } });
    await approve(`brain_${run.id}`, body({ CommandLine: 'make', Cwd: '/etc' }));
    await approve(`brain_${run.id}`, body({ CommandLine: 'make', Cwd: '../other' }));
    await approve(`brain_${run.id}`, body({ CommandLine: 'make', Cwd: '/proj/' }));
    await approve(`brain_${run.id}`, body({ CommandLine: 'make', Cwd: '/proj/./sub/..' }));
    expect(ask.mock.calls.map((c) => c[2])).toEqual([
      { command: 'make (in /etc)' }, { command: 'make (in /other)' }, { command: 'make' }, { command: 'make' },
    ]);
  });

  it('routine-allow run: run_command still asks on screen, never auto-approved by the grant', async () => {
    const t = setup();
    t.grants.issue({ runId: 'rr1', routineName: 'Inbox', expiresAt: Date.now() + 60_000 });
    const run = t.start({ kind: 'routine', routineRunId: 'rr1' });
    const p = t.approve(`brain_${run.id}`, body({ CommandLine: 'git push' }));
    await flush();
    expect(t.cards).toHaveLength(1);
    expect(t.cards[0]).toMatchObject({ kind: 'bash', target: 'git push' });
    expect(t.grants.actionsFor('rr1')).toEqual([]);
    t.approvals.reply(t.cards[0]!.id, 'once');
    expect(await p).toEqual({ decision: 'auto_approve' });
    expect(t.record).not.toHaveBeenCalled();
  });

  it('a body\'s conversationId never changes the run\'s session', async () => {
    const t = setup();
    const fresh = t.runs.start({ agent: 'agy', sessionId: null, kind: 'job', cwd: '/proj', title: 'T', workers: [] });
    const ask = vi.fn().mockResolvedValue({ allow: true });
    const approve = agyBrainApprove({ runs: t.runs, approvals: { ask } });
    await approve(`brain_${fresh.id}`, { ...body({ CommandLine: 'ls' }), conversationId: 'conv-9' });
    expect(fresh.sessionId).toBeNull();
    const bound = t.start();
    await approve(`brain_${bound.id}`, { ...body({ CommandLine: 'ls' }), conversationId: 'conv-other' });
    expect(bound.sessionId).toBe('conv-1');
  });

  it('only run_command is approved: any other tool is denied with no card, nothing on the grant or Activity', async () => {
    const t = setup();
    t.grants.issue({ runId: 'rr1', routineName: 'Inbox', expiresAt: Date.now() + 60_000 });
    const run = t.start({ kind: 'routine', routineRunId: 'rr1' });
    const want = { decision: 'deny', reason: 'Yuri only approves shell commands for this run.' };
    for (const tool of ['Write', 'write_to_file', 'send_command_input', 'invoke_subagent', 'call_mcp_tool']) {
      expect(await t.approve(`brain_${run.id}`, { conversationId: 'conv-1', toolCall: { name: tool, args: { file_path: '/proj/a.ts' } } })).toEqual(want);
    }
    expect(t.cards).toEqual([]);
    expect(t.grants.actionsFor('rr1')).toEqual([]);
    expect(t.record).not.toHaveBeenCalled();
  });

  it('unknown run_command args are shown on the card as key=value', async () => {
    const t = setup();
    const run = t.start();
    const ask = vi.fn().mockResolvedValue({ allow: true });
    const approve = agyBrainApprove({ runs: t.runs, approvals: { ask } });
    await approve(`brain_${run.id}`, body({ CommandLine: 'make', Blocking: true, SafeToAutoRun: false, Env: { A: '1' }, Shell: 'zsh' }));
    expect(ask.mock.calls[0]![2]).toEqual({ command: 'make [Env={"A":"1"} Shell=zsh]' });
  });

  it('an unknown run_command arg that could name a folder is denied with no card', async () => {
    const t = setup();
    const run = t.start();
    for (const key of ['WorkingDir', 'cwd_override', 'Path', 'TargetFolder', 'directory']) {
      expect(await t.approve(`brain_${run.id}`, body({ CommandLine: 'make', [key]: '/etc' })))
        .toEqual({ decision: 'deny', reason: "Yuri couldn't read that request." });
    }
    expect(t.cards).toEqual([]);
  });

  it('an aborted request (the hook gave up) is denied and its card expired', async () => {
    const t = setup();
    const run = t.start();
    const resolved: Array<[string, string]> = [];
    t.approvals.onResolved = (id, r) => resolved.push([id, r]);
    const ac = new AbortController();
    const p = t.approve(`brain_${run.id}`, body({ CommandLine: 'ls' }), ac.signal);
    await flush();
    ac.abort();
    expect(await p).toEqual({ decision: 'deny', reason: 'The request was withdrawn.' });
    expect(resolved).toEqual([[t.cards[0]!.id, 'expired']]);
  });

  it('no answer → denied at the card timeout, which is inside the bridge (145 s) and hook (150 s) limits', async () => {
    expect(APPROVAL_TIMEOUT_MS).toBeLessThan(145_000);
    expect(145_000).toBeLessThan(AGY_HOOK_TIMEOUT_S * 1000);
    vi.useFakeTimers();
    const t = setup();
    const run = t.start();
    const p = t.approve(`brain_${run.id}`, body({ CommandLine: 'ls' }));
    await vi.advanceTimersByTimeAsync(APPROVAL_TIMEOUT_MS);
    expect(await p).toEqual({ decision: 'deny', reason: 'No answer on screen in time.' });
  });
});

describe('agyApprovalsInstalled', () => {
  const file = () => path.join(dir, 'hooks.json');
  const write = (v: unknown) => fs.writeFileSync(file(), typeof v === 'string' ? v : JSON.stringify(v));

  it('true for the entry Yuri installs, next to the user\'s other hooks', () => {
    write(applyInstall({ 'agent-notch': { enabled: true } }, '/h/.yuri/bin/yuri-agy-approve', AGY_HOOK_TIMEOUT_S).next);
    const before = fs.readFileSync(file(), 'utf8');
    expect(agyApprovalsInstalled(file())).toBe(true);
    expect(fs.readFileSync(file(), 'utf8')).toBe(before); // read only
  });

  it('false for a missing file, bad JSON, no entry, a disabled entry or one not on run_command', () => {
    expect(agyApprovalsInstalled(file())).toBe(false);
    write('{nope');
    expect(agyApprovalsInstalled(file())).toBe(false);
    write({ 'agent-notch': { enabled: true } });
    expect(agyApprovalsInstalled(file())).toBe(false);
    const entry = applyInstall({}, '/b', 150).next[AGY_HOOK_NAME] as Record<string, unknown>;
    write({ [AGY_HOOK_NAME]: { ...entry, enabled: false } });
    expect(agyApprovalsInstalled(file())).toBe(false);
    write({ [AGY_HOOK_NAME]: { enabled: true, PreToolUse: [{ matcher: 'view_file', hooks: [{ type: 'command', command: '/b' }] }] } });
    expect(agyApprovalsInstalled(file())).toBe(false);
  });
});

describe('agy tool lists', () => {
  it('are names agy 1.4.7 reports in init.tools', () => {
    const line = fs.readFileSync(path.join(__dirname, '__fixtures__', 'stream-tool.jsonl'), 'utf8').split('\n')[0]!;
    const tools: string[] = JSON.parse(line).init.tools;
    for (const t of [...AGY_SHELL_TOOLS, ...AGY_SUBAGENT_TOOLS]) expect(tools).toContain(t);
  });
});

describe('what the judge is given for an agy command', () => {
  it('gets the command alone and the folder it really runs in, not the text of the card', async () => {
    const t = setup();
    const ask = vi.spyOn(t.approvals, 'ask').mockResolvedValue({ allow: false, message: 'no' });
    const run = t.start({ specialistId: 'sp1' });
    await t.approve(`brain_${run.id}`, body({ CommandLine: 'cat daemon-token', Cwd: '/home/u/.yuri' }));
    expect(ask).toHaveBeenCalledWith(run, 'run_command', { command: 'cat daemon-token (in /home/u/.yuri)' }, expect.anything(),
      { input: { command: 'cat daemon-token' }, cwd: '/home/u/.yuri' });
    await t.approve(`brain_${run.id}`, body({ CommandLine: 'ls' }));
    expect(ask).toHaveBeenLastCalledWith(run, 'run_command', { command: 'ls' }, expect.anything(), { input: { command: 'ls' }, cwd: '/proj' });
  });
  it('says the command is not whole when agy sent an argument Yuri does not know', async () => {
    const t = setup();
    const ask = vi.spyOn(t.approvals, 'ask').mockResolvedValue({ allow: false, message: 'no' });
    const run = t.start({ specialistId: 'sp1' });
    await t.approve(`brain_${run.id}`, body({ CommandLine: 'ls', Blocking: true, Mystery: 'x' }));
    expect(ask.mock.calls[0]![4]).toMatchObject({ partial: true });
  });
});

