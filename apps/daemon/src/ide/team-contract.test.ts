import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IdeStore, openDb, type DB } from '@yuri/memory-engine';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claudeAdapter } from './agents/claude-launcher';
import { IdeAdapterRegistry } from './agents/core';
import { IdeService } from './service';
import { TaskLog } from './team/log';
import { TeamOrchestrator } from './team/orchestrator';
import { IdeStreams, handleIdeMessage } from './ws-contract';

let dir: string;
let db: DB;
const cleanup: Array<() => Promise<void> | void> = [];
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-tc-')); db = openDb(path.join(dir, 'y.db')); });
afterEach(async () => { for (const c of cleanup.splice(0)) await c(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

function setup() {
  const host: any = { request: vi.fn(async (op: string) => (op === 'snapshot' ? { sessions: [], approvals: [], status: {} } : null)) };
  const adapters = new IdeAdapterRegistry();
  adapters.register(claudeAdapter({ pluginDir: '/p', eventsPath: '/e', nodePath: '/n', packaged: false }));
  const svc = new IdeService({
    store: new IdeStore(db), host, opencode: { owns: vi.fn() } as any, adapters, broadcast: () => {}, exists: () => true,
    pluginDir: '/p', claudePath: () => 'claude', eventsPath: '/e',
    control: { proxy: { nodePath: '/n', scriptPath: '/c', packaged: false }, sock: '/s', promptsDir: path.join(dir, 'prompts') },
  });
  const log = new TaskLog(path.join(dir, 'tasks'), () => {});
  const team = new TeamOrchestrator({ svc, log, harness: async () => '' });
  svc.team = team;
  cleanup.push(async () => { await log.flush(); team.dispose(); svc.dispose(); });
  const project = svc.addProject('/code/app');
  const ask = async (payload: object): Promise<any> => {
    const sent: any[] = [];
    handleIdeMessage(svc, new IdeStreams(() => {}), {}, { requestId: 'r', ...payload }, (m) => sent.push(m));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    return sent[0];
  };
  return { svc, project, ask };
}

describe('team contract', () => {
  it('creates a task and answers the asker', async () => {
    const { project, ask, svc } = setup();
    const r = await ask({ type: 'ide_tasks_create', projectId: project.id, title: 'T', brief: 'Do it', approvalMode: 'gated', roleIds: ['builtin-builder'], rememberForProject: true });
    expect(r).toMatchObject({ type: 'ide_result', ok: true, data: { task: { title: 'T', status: 'running', roleIds: ['builtin-orchestrator', 'builtin-builder'] } } });
    expect(svc.state().settings.taskRolesDisabledByProject[project.id]).toEqual(['builtin-planner', 'builtin-architect', 'builtin-reviewer', 'builtin-tester']);
    const msgs = await ask({ type: 'ide_tasks_messages', taskId: r.data.task.id });
    expect(msgs.data.map((m: any) => m.kind)).toEqual(['brief']);
  });

  it('rejects a bad approval mode', async () => {
    const { project, ask } = setup();
    expect(await ask({ type: 'ide_tasks_create', projectId: project.id, title: 'T', brief: 'b', approvalMode: 'yolo' })).toMatchObject({ ok: false, code: 'bad_request' });
  });

  it('resolve_gate answers once', async () => {
    const { project, ask, svc } = setup();
    const r = await ask({ type: 'ide_tasks_create', projectId: project.id, title: 'T', brief: 'b', approvalMode: 'gated' });
    const lead = svc.store().membersOfTask(r.data.task.id)[0]!;
    const waiting = svc.team!.requestGate({ taskId: r.data.task.id, memberId: lead.id, checkpoint: 'c', summary: 's' });
    const gateId = svc.state().taskGates[0]!.id;
    expect(await ask({ type: 'ide_tasks_resolve_gate', gateId, decision: 'approved', note: 'go' })).toMatchObject({ ok: true });
    await expect(waiting).resolves.toEqual({ decision: 'approved', note: 'go' });
    expect(await ask({ type: 'ide_tasks_resolve_gate', gateId, decision: 'approved' })).toMatchObject({ ok: false, error: 'That approval has already been answered.' });
  });

  it('roles_update sanitizes and seeds; roles_reset restores a built-in', async () => {
    const { ask, svc } = setup();
    const builder = svc.state().settings.taskRoles.find((r) => r.id === 'builtin-builder')!;
    const r = await ask({ type: 'ide_roles_update', taskRoles: [{ ...builder, systemPrompt: 'mine', name: 'renamed' }, { id: 'c1', name: 'Docs', label: 'Docs', writes: true }] });
    const roles = r.data.taskRoles as any[];
    expect(roles.map((x) => x.name)).toEqual(['builder', 'docs', 'orchestrator', 'planner', 'architect', 'reviewer', 'tester']);
    expect(roles[0].systemPrompt).toBe('mine');
    await ask({ type: 'ide_roles_reset', roleId: 'builtin-builder' });
    expect(svc.state().settings.taskRoles.find((x) => x.id === 'builtin-builder')!.systemPrompt).toBe(builder.systemPrompt);
    expect(await ask({ type: 'ide_roles_reset', roleId: 'c1' })).toMatchObject({ ok: false });
  });
});
