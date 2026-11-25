import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IdeStore, openDb, type DB } from '@yuri/memory-engine';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// The fake project folders here do not exist on disk; realInside's symlink checks have their own test (paths.test.ts).
vi.mock('../paths', async (orig) => { const m = await orig<typeof import('../paths')>(); return { ...m, realInside: (r: string, p: string) => m.clampToRoot(r, p) }; });
import { claudeAdapter } from '../agents/claude-launcher';
import { IdeAdapterRegistry, plainAdapter } from '../agents/core';
import { IdeService } from '../service';
import { ControlDispatcher } from './dispatch';
import { relocateClaudeTranscript } from './relocate';
import { toPlainText } from './terminal-tools';
import { safeExtraArgs } from './tools';

let dir: string;
let db: DB;
const services: IdeService[] = [];
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-ctl-')); db = openDb(path.join(dir, 'y.db')); });
afterEach(() => { for (const s of services.splice(0)) s.dispose(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

function setup() {
  const live = new Set<string>();
  const replays: Record<string, string> = {};
  const requests: Array<{ op: string; args: any }> = [];
  const host: any = {
    request: vi.fn(async (op: string, args: any) => {
      requests.push({ op, args });
      if (op === 'snapshot') return { sessions: [...live].map((id) => ({ id, replay: replays[id] ?? '' })), approvals: [], status: {} };
      if (op === 'pty.start' || op === 'chat.open') live.add(args.sessionId);
      if (op === 'pty.stop' || op === 'chat.close') live.delete(args.sessionId);
      if (op === 'chat.items') return { items: [{ kind: 'assistant', id: 'a', text: 'all done', at: 1 }] };
      return null;
    }),
  };
  const adapters = new IdeAdapterRegistry();
  adapters.register(claudeAdapter({ pluginDir: '/p', eventsPath: '/e', nodePath: '/n', packaged: false }));
  adapters.register(plainAdapter);
  const notes: string[] = [];
  const svc = new IdeService({
    store: new IdeStore(db), host, opencode: { owns: vi.fn(), available: vi.fn(async () => true) } as any, adapters, broadcast: () => {},
    exists: () => true, pluginDir: '/p', claudePath: () => 'claude', eventsPath: '/e', notify: (t, b) => { notes.push(`${t}: ${b}`); return true; },
  });
  services.push(svc);
  const ctl = new ControlDispatcher(svc, [], () => {});
  const root = svc.addProject('/code/app');
  const wt = svc.store().addProject({ name: 'feat', path: '/code/app/.worktree/feat', color: '#fff', groupId: null, badge: null, parentProjectId: root.id, worktreeBranch: 'feat', packageManager: null, worktreeSetup: null, worktreeCleanup: null });
  const other = svc.addProject('/code/other');
  const caller = svc.store().addSession({ projectId: root.id, name: 'me', cwd: '/code/app', adapterId: 'claude', view: 'terminal', resumeId: null, extraArgs: null });
  live.add(caller.id);
  return { svc, ctl, live, replays, requests, root, wt, other, caller, notes };
}

describe('agent control tools', () => {
  it("scopes projects to the caller's tree", async () => {
    const { ctl, caller, root, wt, other, svc } = setup();
    const projects = (await ctl.run(caller.id, 'list_projects', {})) as any[];
    expect(projects.map((p) => p.projectId).sort()).toEqual([root.id, wt.id].sort());
    await expect(ctl.run(caller.id, 'list_sessions', { projectId: other.id })).rejects.toThrow(/No project/);
    const stranger = svc.store().addSession({ projectId: other.id, name: 'x', cwd: '/code/other', adapterId: 'claude', view: 'terminal', resumeId: null, extraArgs: null });
    await expect(ctl.run(caller.id, 'read_session_output', { sessionId: stranger.id })).rejects.toThrow(/No session/);
    await expect(ctl.run(caller.id, 'spawn_session', { projectId: other.id })).rejects.toThrow(/No project/);
  });

  it('unknown callers are refused', async () => {
    const { ctl } = setup();
    await expect(ctl.run('nobody', 'list_projects', {})).rejects.toThrow(/not a Yuri IDE session/);
    expect(ctl.list('nobody')).toEqual([]);
    await expect(ctl.run('nobody', 'no_such_tool', {})).rejects.toThrow(/Unknown tool/);
  });

  it('spawn_session nests under the caller and enforces 16', async () => {
    const { ctl, caller, svc, requests } = setup();
    const r = (await ctl.run(caller.id, 'spawn_session', { name: 'helper', prompt: 'look around' })) as any;
    expect(svc.session(r.sessionId)).toMatchObject({ parentSessionId: caller.id, createdBy: 'agent', view: 'terminal', name: 'helper' });
    expect(requests.find((q) => q.op === 'pty.deliver')!.args).toMatchObject({ sessionId: r.sessionId, text: 'look around', mode: 'first' });
    for (let i = 0; i < 15; i++) await ctl.run(caller.id, 'spawn_session', {});
    await expect(ctl.run(caller.id, 'spawn_session', {})).rejects.toThrow(/limit/);
  });

  it('spawn_session refuses flags beyond model and effort', async () => {
    const { ctl, caller } = setup();
    await expect(ctl.run(caller.id, 'spawn_session', { extraArgs: '--dangerously-skip-permissions' })).rejects.toThrow(/Only --model/);
    expect(safeExtraArgs('--model sonnet --effort=high')).toBe('--model sonnet --effort high');
    expect(() => safeExtraArgs('--model $(rm -rf /)')).toThrow();
  });

  it('close_session closes descendants but never the caller', async () => {
    const { ctl, caller, svc } = setup();
    const a = (await ctl.run(caller.id, 'spawn_session', {})) as any;
    const b = svc.store().addSession({ projectId: caller.projectId, name: 'b', cwd: '/code/app', adapterId: 'claude', view: 'terminal', resumeId: null, extraArgs: null, parentSessionId: a.sessionId, createdBy: 'agent' });
    await expect(ctl.run(caller.id, 'close_session', { sessionId: caller.id })).rejects.toThrow(/cannot close yourself/);
    const r = (await ctl.run(caller.id, 'close_session', { sessionId: a.sessionId })) as any;
    expect(r.closed.sort()).toEqual([a.sessionId, b.id].sort());
    expect(svc.session(a.sessionId)).toBeUndefined();
    const parent = svc.store().addSession({ projectId: caller.projectId, name: 'p', cwd: '/code/app', adapterId: 'claude', view: 'terminal', resumeId: null, extraArgs: null });
    svc.store().updateSession(caller.id, { parentSessionId: parent.id });
    await expect(ctl.run(caller.id, 'close_session', { sessionId: parent.id })).rejects.toThrow(/contains you/);
  });

  it('send_prompt refuses the caller itself and stopped terminals', async () => {
    const { ctl, caller, svc, requests } = setup();
    await expect(ctl.run(caller.id, 'send_prompt', { sessionId: caller.id, prompt: 'x' })).rejects.toThrow(/yourself/);
    const dead = svc.store().addSession({ projectId: caller.projectId, name: 'd', cwd: '/code/app', adapterId: 'claude', view: 'terminal', resumeId: null, extraArgs: null });
    await expect(ctl.run(caller.id, 'send_prompt', { sessionId: dead.id, prompt: 'x' })).rejects.toThrow(/no running terminal/);
    const a = (await ctl.run(caller.id, 'spawn_session', {})) as any;
    await ctl.run(caller.id, 'send_prompt', { sessionId: a.sessionId, prompt: 'hello' });
    expect(requests.find((q) => q.op === 'pty.submit')!.args).toEqual({ sessionId: a.sessionId, text: 'hello' });
  });

  it('read_session_output clamps maxChars and reads chat transcripts', async () => {
    const { ctl, caller, svc, live, replays } = setup();
    const t = svc.store().addSession({ projectId: caller.projectId, name: 't', cwd: '/code/app', adapterId: 'claude', view: 'terminal', resumeId: null, extraArgs: null });
    live.add(t.id); replays[t.id] = 'x'.repeat(300) + 'END';
    const r = (await ctl.run(caller.id, 'read_session_output', { sessionId: t.id, maxChars: 5 })) as any;
    expect(r.output).toHaveLength(200);
    expect(r.output.endsWith('END')).toBe(true);
    const c = svc.store().addSession({ projectId: caller.projectId, name: 'c', cwd: '/code/app', adapterId: 'claude', view: 'chat', resumeId: null, extraArgs: null });
    expect(((await ctl.run(caller.id, 'read_session_output', { sessionId: c.id })) as any).output).toContain('assistant: all done');
  });

  it('create_terminal clamps cwd', async () => {
    const { ctl, caller, requests } = setup();
    await expect(ctl.run(caller.id, 'create_terminal', { cwd: '../x' })).rejects.toThrow(/inside the project/);
    await expect(ctl.run(caller.id, 'create_terminal', { cwd: '/etc' })).rejects.toThrow(/inside the project/);
    const r = (await ctl.run(caller.id, 'create_terminal', { cwd: 'src', command: "echo 'hi' && ls" })) as any;
    expect(r).toMatchObject({ ok: true, cwd: '/code/app/src', createdBy: 'agent', running: true });
    const start = requests.filter((q) => q.op === 'pty.start').pop()!.args;
    expect(start.args.at(-1)).toBe(`exec /bin/sh -c 'echo '\\''hi'\\'' && ls'`);
  });

  it('agent terminals are limited to 16 per tree', async () => {
    const { ctl, caller } = setup();
    for (let i = 0; i < 16; i++) await ctl.run(caller.id, 'create_terminal', {});
    await expect(ctl.run(caller.id, 'create_terminal', {})).rejects.toThrow(/limit/);
  });

  it('remove_worktree refuses the root and the caller\'s own worktree', async () => {
    const { ctl, caller, root, wt, svc } = setup();
    await expect(ctl.run(caller.id, 'remove_worktree', { projectId: root.id })).rejects.toThrow(/root repo/);
    const inWt = svc.store().addSession({ projectId: wt.id, name: 'w', cwd: wt.path, adapterId: 'claude', view: 'terminal', resumeId: null, extraArgs: null });
    await expect(ctl.run(inWt.id, 'remove_worktree', { projectId: wt.id })).rejects.toThrow(/running inside/);
  });

  it('move_session refuses task members', async () => {
    const { ctl, caller, wt, svc } = setup();
    const t = svc.store().addTask({ projectId: caller.projectId, title: 'T', brief: 'b', status: 'running', approvalMode: 'autonomous', roleIds: [] });
    svc.store().addTaskMember({ taskId: t.id, sessionId: caller.id, projectId: caller.projectId, roleId: 'r', role: 'builder', title: 'b', charter: 'c', reportsTo: null, writes: true, skillsRequired: [], launch: { systemPrompt: '', permissionMode: 'auto' }, state: 'working' });
    await expect(ctl.run(caller.id, 'move_session', { projectId: wt.id })).rejects.toThrow(/task team/);
  });

  it('team tools are hidden from non-members', () => {
    const { ctl, caller } = setup();
    const names = ctl.list(caller.id).map((t) => t.name);
    expect(names).toContain('spawn_session');
    expect(names.some((n) => n.startsWith('team_'))).toBe(false);
  });

  it('notify_user goes through Yuri unless the caller is a team member', async () => {
    const { ctl, caller, notes } = setup();
    expect(await ctl.run(caller.id, 'notify_user', { message: 'need you\nnow' })).toMatchObject({ delivered: true });
    expect(notes).toEqual(['me: need you now']);
  });

  it('relocate copies the transcript to the new slug', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-rel-'));
    const id = '3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b';
    const src = path.join(home, '.claude', 'projects', '-code-app', `${id}.jsonl`);
    fs.mkdirSync(path.dirname(src), { recursive: true });
    fs.writeFileSync(src, '{"x":1}\n');
    expect(relocateClaudeTranscript('/code/app', '/code/app/.worktree/feat', id, home)).toBe(true);
    expect(fs.readFileSync(path.join(home, '.claude', 'projects', '-code-app--worktree-feat', `${id}.jsonl`), 'utf8')).toBe('{"x":1}\n');
    expect(fs.existsSync(src)).toBe(true);
    expect(relocateClaudeTranscript('/code/app', '/x', '../../etc', home)).toBe(false);
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('plain text drops escapes and overdrawn lines', () => {
    expect(toPlainText('\x1b[32mok\x1b[0m\n50%\r100%\n\x1b]0;title\x07done')).toBe('ok\n100%\ndone');
  });

  it('read-only team members cannot reach past their role', async () => {
    const { ctl, caller, svc } = setup();
    const t = svc.store().addTask({ projectId: caller.projectId, title: 'T', brief: 'b', status: 'running', approvalMode: 'autonomous', roleIds: [] });
    svc.store().addTaskMember({ taskId: t.id, sessionId: caller.id, projectId: caller.projectId, roleId: 'r', role: 'reviewer', title: 'r', charter: 'c', reportsTo: null, writes: false, skillsRequired: [], launch: { systemPrompt: '', permissionMode: 'auto' }, state: 'working' });
    await expect(ctl.run(caller.id, 'spawn_session', {})).rejects.toThrow(/read-only/);
    await expect(ctl.run(caller.id, 'create_terminal', {})).rejects.toThrow(/read-only/);
    const names = ctl.list(caller.id).map((x) => x.name);
    expect(names).not.toContain('send_prompt');
    expect(names).toContain('list_sessions');
  });
});
