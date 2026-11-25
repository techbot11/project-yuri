import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IdeStore, openDb, type DB } from '@yuri/memory-engine';
import type { IdeTaskMessage } from '@yuri/shared-types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claudeAdapter } from '../agents/claude-launcher';
import { IdeAdapterRegistry, plainAdapter } from '../agents/core';
import { ControlDispatcher } from '../control/dispatch';
import { IdeService } from '../service';
import { TaskLog } from './log';
import { TeamOrchestrator } from './orchestrator';
import { buildTeamTools } from './team-tools';

let dir: string;
let db: DB;
const services: IdeService[] = [];
const orchs: TeamOrchestrator[] = [];
const logs: TaskLog[] = [];
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-team-')); db = openDb(path.join(dir, 'y.db')); });
afterEach(async () => { for (const l of logs.splice(0)) await l.flush(); for (const o of orchs.splice(0)) o.dispose(); for (const s of services.splice(0)) s.dispose(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

function setup(o: { gateTimeoutMs?: number } = {}) {
  const live = new Set<string>();
  const requests: Array<{ op: string; args: any }> = [];
  const host: any = {
    request: vi.fn(async (op: string, args: any) => {
      requests.push({ op, args });
      if (op === 'snapshot') return { sessions: [...live].map((id) => ({ id })), approvals: [], status: {} };
      if (op === 'pty.start') live.add(args.sessionId);
      if (op === 'pty.stop') live.delete(args.sessionId);
      return null;
    }),
  };
  const adapters = new IdeAdapterRegistry();
  adapters.register(claudeAdapter({ pluginDir: '/p', eventsPath: '/e', nodePath: '/n', packaged: false }));
  adapters.register(plainAdapter);
  const svc = new IdeService({
    store: new IdeStore(db), host, opencode: { owns: vi.fn(), available: vi.fn(async () => true) } as any, adapters, broadcast: () => {},
    exists: () => true, pluginDir: '/p', claudePath: () => 'claude', eventsPath: '/e',
    control: { proxy: { nodePath: '/n', scriptPath: '/c.cjs', packaged: false }, sock: '/s', promptsDir: path.join(dir, 'prompts') },
  });
  services.push(svc);
  const messages: IdeTaskMessage[] = [];
  const log = new TaskLog(path.join(dir, 'tasks'), (m) => messages.push(m));
  logs.push(log);
  const orch = new TeamOrchestrator({ svc, log, harness: async () => '', ...(o.gateTimeoutMs ? { gateTimeoutMs: o.gateTimeoutMs } : {}) });
  orchs.push(orch);
  svc.team = orch;
  const ctl = new ControlDispatcher(svc, buildTeamTools(orch), () => {});
  const project = svc.addProject('/code/app');
  const delivered = () => requests.filter((r) => r.op === 'pty.deliver').map((r) => r.args);
  return { svc, orch, ctl, project, live, requests, messages, delivered };
}

async function started(s: ReturnType<typeof setup>, approvalMode: 'gated' | 'autonomous' = 'gated') {
  const task = await s.orch.createTask({ projectId: s.project.id, title: 'Add a flag', brief: 'Add --verbose', approvalMode });
  const lead = s.svc.store().membersOfTask(task.id)[0]!;
  return { task, lead };
}

describe('TeamOrchestrator', () => {
  it('createTask needs two roles', async () => {
    const s = setup();
    await expect(s.orch.createTask({ projectId: s.project.id, title: 't', brief: 'b', approvalMode: 'gated', roleIds: ['builtin-orchestrator'] })).rejects.toThrow(/at least 2 roles/);
  });

  it('createTask starts the lead and sends the brief', async () => {
    const s = setup();
    const { task, lead } = await started(s);
    expect(task).toMatchObject({ status: 'running', leadSessionId: lead.sessionId, title: 'Add a flag' });
    expect(lead).toMatchObject({ role: 'orchestrator', title: 'Lead', state: 'starting' });
    expect(s.svc.session(lead.sessionId)).toMatchObject({ createdBy: 'agent', view: 'terminal', adapterId: 'claude' });
    const start = s.requests.find((r) => r.op === 'pty.start')!.args.args as string[];
    const promptFile = start[start.indexOf('--append-system-prompt-file') + 1]!;
    expect(fs.readFileSync(promptFile, 'utf8')).toContain('You are the lead on this task');
    expect(s.delivered()[0]).toMatchObject({ sessionId: lead.sessionId, mode: 'first' });
    expect(s.delivered()[0].text).toContain('Add --verbose');
    expect(s.messages.map((m) => m.kind)).toEqual(['brief']);
  });

  it('hire refuses roles off the roster and past 8 members', async () => {
    const s = setup();
    const { task, lead } = await started(s);
    await expect(s.orch.hire({ taskId: task.id, byMemberId: lead.id, role: 'orchestrator', title: 'x', charter: 'c' })).rejects.toThrow(/no role called/);
    await expect(s.orch.hire({ taskId: task.id, byMemberId: lead.id, role: 'janitor', title: 'x', charter: 'c' })).rejects.toThrow(/You may hire: planner/);
    const b = await s.orch.hire({ taskId: task.id, byMemberId: lead.id, role: 'Builder', title: 'api', charter: 'Wire it' });
    expect(b).toMatchObject({ role: 'builder', reportsTo: lead.id, writes: true });
    expect(s.svc.session(b.sessionId)!.parentSessionId).toBe(lead.sessionId);
    for (let i = 0; i < 6; i++) await s.orch.hire({ taskId: task.id, byMemberId: lead.id, role: 'tester', title: `t${i}`, charter: 'c' });
    await expect(s.orch.hire({ taskId: task.id, byMemberId: lead.id, role: 'tester', title: 'x', charter: 'c' })).rejects.toThrow(/limit/);
  });

  it('report result marks the member done and tells its manager', async () => {
    const s = setup();
    const { task, lead } = await started(s);
    const b = await s.orch.hire({ taskId: task.id, byMemberId: lead.id, role: 'builder', title: 'api', charter: 'c' });
    const r = await s.ctl.run(b.sessionId, 'team_report', { kind: 'result', body: 'Done', artifacts: ['a.ts'] });
    expect(r).toMatchObject({ ok: true, reportedTo: 'Lead' });
    expect(s.svc.store().getTaskMember(b.id)!.state).toBe('done');
    const toLead = s.delivered().filter((d) => d.sessionId === lead.sessionId && d.mode === 'settled');
    expect(toLead.at(-1)!.text).toContain('from: api (builder)   kind: result');
    expect(toLead.at(-1)!.text).toContain('files: a.ts');
  });

  it('requestGate in autonomous mode approves at once', async () => {
    const s = setup();
    const { task, lead } = await started(s, 'autonomous');
    await expect(s.orch.requestGate({ taskId: task.id, memberId: lead.id, checkpoint: 'pre-commit', summary: 's' })).resolves.toMatchObject({ decision: 'approved' });
    expect(s.svc.store().gatesOfTask(task.id)).toEqual([]);
  });

  it('gated requestGate waits for resolveGate', async () => {
    const s = setup();
    const { task, lead } = await started(s);
    const p = s.orch.requestGate({ taskId: task.id, memberId: lead.id, checkpoint: 'pre-commit', summary: 'commit it?' });
    expect(s.svc.store().getTask(task.id)!.status).toBe('awaiting-approval');
    expect(s.svc.store().getTaskMember(lead.id)!.state).toBe('blocked');
    const gate = s.svc.store().gatesOfTask(task.id)[0]!;
    expect(s.orch.resolveGate({ gateId: gate.id, decision: 'rejected', note: 'run tests first' })).toBe(true);
    await expect(p).resolves.toEqual({ decision: 'rejected', note: 'run tests first' });
    expect(s.orch.resolveGate({ gateId: gate.id, decision: 'approved' })).toBe(false);
    expect(s.svc.store().getTask(task.id)!.status).toBe('running');
  });

  it('requestGate reuses the open gate', async () => {
    const s = setup();
    const { task, lead } = await started(s);
    const first = s.orch.requestGate({ taskId: task.id, memberId: lead.id, checkpoint: 'pre-commit', summary: 's' });
    // The daemon restarted and the host replayed the same call: a second waiter on the same gate.
    const replayed = s.orch.requestGate({ taskId: task.id, memberId: lead.id, checkpoint: 'pre-commit', summary: 's' });
    expect(s.svc.store().gatesOfTask(task.id)).toHaveLength(1);
    s.orch.resolveGate({ gateId: s.svc.store().gatesOfTask(task.id)[0]!.id, decision: 'approved' });
    await expect(Promise.all([first, replayed])).resolves.toEqual([{ decision: 'approved' }, { decision: 'approved' }]);
  });

  it('a gate call on a paused or ended task does not revive it', async () => {
    const s = setup();
    const { task, lead } = await started(s);
    await s.orch.pause(task.id);
    await expect(s.orch.requestGate({ taskId: task.id, memberId: lead.id, checkpoint: 'c', summary: 's' })).resolves.toMatchObject({ decision: 'rejected' });
    expect(s.svc.store().getTask(task.id)!.status).toBe('paused');
    await s.orch.cancel(task.id);
    await expect(s.orch.requestGate({ taskId: task.id, memberId: lead.id, checkpoint: 'c', summary: 's' })).resolves.toMatchObject({ decision: 'rejected' });
    expect(s.svc.store().getTask(task.id)!.status).toBe('cancelled');
    expect(s.svc.store().gatesOfTask(task.id)).toEqual([]);
  });

  it('gate times out as rejected', async () => {
    const s = setup({ gateTimeoutMs: 30 });
    const { task, lead } = await started(s);
    const r = await s.orch.requestGate({ taskId: task.id, memberId: lead.id, checkpoint: 'c', summary: 's' });
    expect(r.decision).toBe('rejected');
    expect(s.svc.store().gatesOfTask(task.id)[0]!.note).toBe('Timed out waiting for a decision.');
  });

  it('finish refuses one role and owed skills', async () => {
    const s = setup();
    const { task, lead } = await started(s);
    await expect(s.orch.finish({ taskId: task.id, byMemberId: lead.id, summary: 'x' })).rejects.toThrow(/only 1 role/);
    const b = await s.orch.hire({ taskId: task.id, byMemberId: lead.id, role: 'builder', title: 'api', charter: 'c' });
    s.svc.store().updateTaskMember(b.id, { state: 'working' });
    db.prepare("UPDATE ide_task_members SET skills_required = '[\"tdd\"]' WHERE id = ?").run(b.id);
    await expect(s.orch.finish({ taskId: task.id, byMemberId: lead.id, summary: 'x' })).rejects.toThrow(/tdd/);
    s.orch.onHook({ sessionId: b.sessionId, name: 'PreToolUse', skillName: 'superpowers:tdd' });
    await s.orch.finish({ taskId: task.id, byMemberId: lead.id, summary: 'All done' });
    expect(s.svc.store().getTask(task.id)).toMatchObject({ status: 'done', summary: 'All done' });
    expect(s.svc.store().getTaskMember(b.id)!.state).toBe('dismissed');
    expect(s.svc.session(b.sessionId)).toBeUndefined();
  });

  it('cancel releases members and gates, keeps the lead', async () => {
    const s = setup();
    const { task, lead } = await started(s);
    const b = await s.orch.hire({ taskId: task.id, byMemberId: lead.id, role: 'builder', title: 'api', charter: 'c' });
    const gate = s.orch.requestGate({ taskId: task.id, memberId: b.id, checkpoint: 'c', summary: 's' });
    await s.orch.cancel(task.id);
    await expect(gate).resolves.toMatchObject({ decision: 'rejected' });
    expect(s.svc.store().getTask(task.id)!.status).toBe('cancelled');
    expect(s.svc.store().getTaskMember(b.id)!.state).toBe('dismissed');
    expect(s.svc.session(lead.sessionId)).toBeDefined();
    expect(s.requests.some((r) => r.op === 'pty.input' && r.args.sessionId === lead.sessionId && r.args.data === '\x1b')).toBe(true);
  });

  it('pause interrupts everyone and resume tells the lead', async () => {
    const s = setup();
    const { task, lead } = await started(s);
    const b = await s.orch.hire({ taskId: task.id, byMemberId: lead.id, role: 'builder', title: 'api', charter: 'c' });
    await s.orch.pause(task.id);
    const escs = s.requests.filter((r) => r.op === 'pty.input' && r.args.data === '\x1b').map((r) => r.args.sessionId);
    expect(escs.sort()).toEqual([lead.sessionId, b.sessionId].sort());
    expect(s.svc.store().getTask(task.id)!.status).toBe('paused');
    await expect(s.orch.hire({ taskId: task.id, byMemberId: lead.id, role: 'tester', title: 't', charter: 'c' })).rejects.toThrow(/paused/);
    s.orch.resume(task.id);
    expect(s.delivered().at(-1)).toMatchObject({ sessionId: lead.sessionId, mode: 'settled' });
  });

  it('onHook moves member state and records skills', async () => {
    const s = setup();
    const { lead } = await started(s);
    s.orch.onHook({ sessionId: lead.sessionId, name: 'UserPromptSubmit' });
    expect(s.svc.store().getTaskMember(lead.id)!.state).toBe('working');
    s.orch.onHook({ sessionId: lead.sessionId, name: 'Notification', notificationType: 'permission_prompt' });
    expect(s.svc.store().getTaskMember(lead.id)!.state).toBe('blocked');
    s.orch.onHook({ sessionId: lead.sessionId, name: 'Stop' });
    expect(s.svc.store().getTaskMember(lead.id)!.state).toBe('idle');
  });

  it('reconcile fails tasks whose lead is gone', async () => {
    const s = setup();
    const { task, lead } = await started(s);
    s.live.delete(lead.sessionId);
    s.orch.reconcile(new Set());
    expect(s.svc.store().getTask(task.id)).toMatchObject({ status: 'failed', endedReason: 'Interrupted — the session host stopped while this task was running.' });
  });
});

describe('team tools', () => {
  it('dismiss only by the manager or the lead', async () => {
    const s = setup();
    const { task, lead } = await started(s);
    const a = await s.orch.hire({ taskId: task.id, byMemberId: lead.id, role: 'builder', title: 'a', charter: 'c' });
    const b = await s.orch.hire({ taskId: task.id, byMemberId: lead.id, role: 'tester', title: 'b', charter: 'c' });
    await expect(s.ctl.run(a.sessionId, 'team_dismiss', { memberId: b.id })).rejects.toThrow(/does not report to you/);
    await expect(s.ctl.run(a.sessionId, 'team_dismiss', { memberId: a.id })).rejects.toThrow(/yourself/);
    await s.ctl.run(lead.sessionId, 'team_dismiss', { memberId: b.id, reason: 'done' });
    expect(s.svc.store().getTaskMember(b.id)!.state).toBe('dismissed');
    await expect(s.ctl.run(a.sessionId, 'team_finish', { summary: 'x' })).rejects.toThrow(/Only the task lead/);
  });

  it('team_message refuses self and dismissed members', async () => {
    const s = setup();
    const { task, lead } = await started(s);
    const a = await s.orch.hire({ taskId: task.id, byMemberId: lead.id, role: 'builder', title: 'a', charter: 'c' });
    await expect(s.ctl.run(lead.sessionId, 'team_message', { to: lead.id, body: 'x' })).rejects.toThrow(/yourself/);
    await s.ctl.run(lead.sessionId, 'team_message', { to: a.id, kind: 'question', body: 'ready?' });
    expect(s.messages.at(-1)).toMatchObject({ kind: 'question', from: lead.id, to: a.id });
    await s.orch.dismiss({ taskId: task.id, memberId: a.id });
    await expect(s.ctl.run(lead.sessionId, 'team_message', { to: a.id, body: 'x' })).rejects.toThrow(/released/);
  });

  it('team tools are listed to members and refused to others', async () => {
    const s = setup();
    const { lead } = await started(s);
    expect(s.ctl.list(lead.sessionId).map((t) => t.name)).toContain('team_hire');
    const plain = s.svc.store().addSession({ projectId: s.project.id, name: 'x', cwd: '/code/app', adapterId: 'claude', view: 'terminal', resumeId: null, extraArgs: null });
    expect(s.ctl.list(plain.id).map((t) => t.name)).not.toContain('team_hire');
    await expect(s.ctl.run(plain.id, 'team_roster', {})).rejects.toThrow(/not part of a task team/);
    const roster = (await s.ctl.run(lead.sessionId, 'team_roster', {})) as any;
    expect(roster.members[0]).toMatchObject({ isYou: true, role: 'orchestrator', status: { alive: true } });
  });
});
