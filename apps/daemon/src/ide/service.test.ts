import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IdeStore, openDb, type DB } from '@yuri/memory-engine';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claudeAdapter } from './agents/claude-launcher';
import { IdeAdapterRegistry, plainAdapter } from './agents/core';
import { IdeService } from './service';
import { IdeStreams, handleIdeMessage } from './ws-contract';

let dir: string;
let db: DB;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ide-svc-')); db = openDb(join(dir, 'y.db')); });
const services: IdeService[] = [];
afterEach(() => { for (const s of services.splice(0)) s.dispose(); db.close(); rmSync(dir, { recursive: true, force: true }); });

function setup(existing = new Set<string>(['/code/yuri']), control?: { proxy: { nodePath: string; scriptPath: string; packaged: boolean }; sock: string; promptsDir: string }) {
  const sent: any[] = [];
  const requests: Array<{ op: string; args: any }> = [];
  const host: any = {
    request: vi.fn(async (op: string, args: any) => {
      requests.push({ op, args });
      if (op === 'snapshot') return { sessions: [], approvals: [{ id: 'ide-aaaaaaaaaaaa', sessionId: 'x', kind: 'tool', title: 'Bash: ls', detail: 'ls', canAlways: true, createdAt: 1 }], status: {} };
      return null;
    }),
  };
  const opencode: any = { owns: vi.fn(), available: vi.fn(async () => true) };
  const adapters = new IdeAdapterRegistry();
  adapters.register(claudeAdapter({ pluginDir: '/p', eventsPath: '/e', nodePath: '/n', packaged: false, ...(control ? { control: { ...control.proxy, sock: control.sock } } : {}) }));
  adapters.register(plainAdapter);
  const svc = new IdeService({
    store: new IdeStore(db), host, opencode, adapters, broadcast: (m) => sent.push(m),
    exists: (p) => existing.has(p), pluginDir: '/p', claudePath: () => '/usr/local/bin/claude', eventsPath: '/e',
    ...(control ? { control } : {}),
  });
  services.push(svc);
  return { svc, sent, requests, host };
}

describe('IdeService', { timeout: 30_000 }, () => {
  it('worktree_create registers a child project', async () => {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), 'yide-svcwt-')));
    const git = (...a: string[]) => execFileSync('git', a, { cwd: repo });
    git('init', '-q', '-b', 'main'); git('config', 'user.email', 't@example.com'); git('config', 'user.name', 'T'); git('config', 'commit.gpgsign', 'false');
    writeFileSync(join(repo, 'a.txt'), 'x'); git('add', '.'); git('commit', '-qm', 'i');
    const { svc } = setup(new Set([repo]));
    const parent = svc.addProject(repo);
    const sent: any[] = [];
    handleIdeMessage(svc, new IdeStreams(() => {}), {}, { type: 'ide_worktrees_create', requestId: 'r1', projectId: parent.id, branch: 'feature-x', newBranch: true }, (m) => sent.push(m));
    await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 20_000 });
    expect(sent[0]).toMatchObject({ ok: true, data: { project: { name: 'feature-x', parentProjectId: parent.id, worktreeBranch: 'feature-x', path: join(repo, '.worktree', 'feature-x') } } });
    rmSync(repo, { recursive: true, force: true });
  });

  it('start session in a missing folder fails with folder_missing and creates nothing', async () => {
    const existing = new Set(['/code/gone']);
    const { svc } = setup(existing);
    const p = svc.addProject('/code/gone');
    existing.delete('/code/gone');
    await expect(svc.startSession({ projectId: p.id, adapterId: 'claude', view: 'terminal' })).rejects.toMatchObject({ code: 'folder_missing' });
    expect(svc.state().sessions).toEqual([]);
  });

  it('startSession claude terminal starts a PTY in the host with the claude launch spec', async () => {
    const { svc, requests } = setup();
    const p = svc.addProject('/code/yuri');
    const s = await svc.startSession({ projectId: p.id, adapterId: 'claude', view: 'terminal' });
    const start = requests.find((r) => r.op === 'pty.start')!;
    expect(start.args).toMatchObject({ sessionId: s.id, cwd: '/code/yuri' });
    expect(start.args.args).toContain('exec claude "$@"');
    expect(start.args.env.YURI_IDE_SESSION_ID).toBe(s.id);
    expect(start.args.env.YURI_DAEMON_TOKEN).toBeUndefined();
  });

  it('a claude chat session opens a chat in the host with the plugin and Claude path', async () => {
    const { svc, requests } = setup();
    const p = svc.addProject('/code/yuri');
    await svc.startSession({ projectId: p.id, adapterId: 'claude', view: 'chat' });
    expect(requests.find((r) => r.op === 'chat.open')!.args).toMatchObject({ pluginDir: '/p', claudePath: '/usr/local/bin/claude', permissionMode: 'ask' });
  });

  it('opening a session grants a fresh token and stopping revokes it', async () => {
    const control = { proxy: { nodePath: '/n', scriptPath: '/c.cjs', packaged: false }, sock: '/s.sock', promptsDir: join(dir, 'prompts') };
    const { svc, requests } = setup(new Set(['/code/yuri']), control);
    const p = svc.addProject('/code/yuri');
    const s = await svc.startSession({ projectId: p.id, adapterId: 'claude', view: 'chat' });
    const grant = requests.find((r) => r.op === 'control.grant')!;
    expect(grant.args.sessionId).toBe(s.id);
    expect(grant.args.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    const open = requests.find((r) => r.op === 'chat.open')!.args;
    const token = open.env.YURI_IDE_CONTROL_TOKEN;
    expect(createHash('sha256').update(token).digest('hex')).toBe(grant.args.tokenHash);
    expect(JSON.stringify(open.mcpServers)).not.toContain(token);
    expect(open.allowedTools).toContain('mcp__yuri-ide__spawn_session');
    await svc.setView(s.id, 'terminal');
    expect(requests.some((r) => r.op === 'control.revoke' && r.args.sessionId === s.id)).toBe(true);
    const grants = requests.filter((r) => r.op === 'control.grant');
    expect(grants).toHaveLength(2);
    expect(grants[1]!.args.tokenHash).not.toBe(grants[0]!.args.tokenHash);
    const pty = requests.find((r) => r.op === 'pty.start')!.args;
    expect(pty.args.join(' ')).not.toContain(token);
    expect(pty.args).toContain('--mcp-config');
  });

  it('a team member launches with its role prompt file', async () => {
    const control = { proxy: { nodePath: '/n', scriptPath: '/c.cjs', packaged: false }, sock: '/s.sock', promptsDir: join(dir, 'prompts') };
    const { svc, requests } = setup(new Set(['/code/yuri']), control);
    const p = svc.addProject('/code/yuri');
    const s = svc.store().addSession({ projectId: p.id, name: 'api', cwd: '/code/yuri', adapterId: 'claude', view: 'terminal', resumeId: null, extraArgs: null, createdBy: 'agent' });
    const t = svc.store().addTask({ projectId: p.id, title: 'T', brief: 'b', status: 'running', approvalMode: 'gated', roleIds: [] });
    svc.store().addTaskMember({ taskId: t.id, sessionId: s.id, projectId: p.id, roleId: 'builtin-reviewer', role: 'reviewer', title: 'api', charter: 'c',
      reportsTo: null, writes: false, skillsRequired: [], launch: { systemPrompt: 'You review.', permissionMode: 'auto', disallowedTools: ['Edit'] }, state: 'starting' });
    await svc.open(svc.session(s.id)!);
    const args: string[] = requests.find((r) => r.op === 'pty.start')!.args.args;
    const file = args[args.indexOf('--append-system-prompt-file') + 1]!;
    expect(readFileSync(file, 'utf8')).toBe('You review.');
    expect(args[args.indexOf('--disallowedTools') + 1]).toBe('Edit');
  });

  it('host reconnect re-raises pending approvals with the same ids', async () => {
    const { svc, sent } = setup();
    await svc.onHostReconnect();
    expect(sent.find((m) => m.type === 'permission_request')?.request.id).toBe('ide-aaaaaaaaaaaa');
    expect(svc.approvals.has('ide-aaaaaaaaaaaa')).toBe(true);
  });
});

function repo(): { dir: string; git: (...a: string[]) => string } {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'yide-svcwt-')));
  const git = (...a: string[]) => execFileSync('git', a, { cwd: d, encoding: 'utf8' });
  git('init', '-q', '-b', 'main'); git('config', 'user.email', 't@example.com'); git('config', 'user.name', 'T'); git('config', 'commit.gpgsign', 'false');
  writeFileSync(join(d, 'a.txt'), 'x'); git('add', '.'); git('commit', '-qm', 'i');
  return { dir: d, git };
}
/** A service whose `exists` reads the disk (worktree folders come and go). */
function diskSetup() {
  const s = setup();
  (s.svc as any).d.exists = (p: string) => existsSync(p);
  return s;
}

describe('IdeService worktrees', { timeout: 30_000 }, () => {
  it('createWorktree returns the setup command; removing the project removes the git worktree', async () => {
    const r = repo();
    try {
      const { svc } = diskSetup();
      const parent = svc.addProject(r.dir);
      svc.updateProject(parent.id, { worktreeSetup: 'echo hi' });
      const made = await svc.createWorktree(parent.id, { branch: 'wt-1', newBranch: true });
      expect(made.project).toMatchObject({ parentProjectId: parent.id, worktreeBranch: 'wt-1', path: join(r.dir, '.worktree', 'wt-1') });
      expect(made.setupCommand).toMatch(/^\/bin\/bash '.*worktree-setup-wt-1\.sh'$/);
      await svc.removeProject(made.project.id);
      expect(existsSync(made.project.path)).toBe(false);
      expect(svc.state().projects.map((p) => p.id)).toEqual([parent.id]);
    } finally { rmSync(r.dir, { recursive: true, force: true }); }
  });

  it('remove keeps the worktree when cleanup fails, and reports dirty', async () => {
    const r = repo();
    try {
      const { svc } = diskSetup();
      const parent = svc.addProject(r.dir);
      const { project } = await svc.createWorktree(parent.id, { branch: 'wt-1', newBranch: true });
      svc.updateProject(parent.id, { worktreeCleanup: 'echo still running; exit 1' });
      await expect(svc.removeWorktreeProject(project.id, false)).rejects.toThrow('The cleanup script failed, so the worktree was kept.\nstill running');
      expect(existsSync(project.path)).toBe(true);
      svc.updateProject(parent.id, { worktreeCleanup: null });
      writeFileSync(join(project.path, 'new.txt'), 'n');
      await expect(svc.removeWorktreeProject(project.id, false)).rejects.toMatchObject({ code: 'dirty' });
      expect(svc.state().projects.some((p) => p.id === project.id)).toBe(true);
      await svc.removeWorktreeProject(project.id, true);
      expect(existsSync(project.path)).toBe(false);
    } finally { rmSync(r.dir, { recursive: true, force: true }); }
  });

  it('sync registers worktrees made outside Yuri and drops vanished ones', async () => {
    const r = repo();
    try {
      const { svc } = diskSetup();
      const parent = svc.addProject(r.dir);
      r.git('worktree', 'add', '-q', '-b', 'outside', join(r.dir, '.worktree', 'outside'));
      await svc.syncWorktrees(null);
      expect(svc.state().projects.find((p) => p.parentProjectId === parent.id)).toMatchObject({ name: 'outside', worktreeBranch: 'outside' });
      r.git('worktree', 'remove', join(r.dir, '.worktree', 'outside'));
      await svc.syncWorktrees(parent.id);
      expect(svc.state().projects.filter((p) => p.parentProjectId === parent.id)).toEqual([]);
    } finally { rmSync(r.dir, { recursive: true, force: true }); }
  });
});

describe('IdeService terminals', () => {
  it('createTerminal starts a login shell in the host; a script runs exec <command>', async () => {
    const { svc, requests } = setup(new Set(['/code/yuri', '/code/yuri/app']));
    const p = svc.addProject('/code/yuri');
    const t = await svc.createTerminal({ projectId: p.id });
    expect(t).toMatchObject({ name: 'terminal 1', cwd: '/code/yuri', command: null });
    const start = requests.find((r) => r.op === 'pty.start')!;
    expect(start.args).toMatchObject({ sessionId: t.id, args: ['-i', '-l'], cwd: '/code/yuri' });
    expect(start.args.env.AGENT_WATCH_SKIP).toBe('1');
    const s = await svc.createTerminal({ projectId: p.id, command: 'pnpm run dev', scriptName: 'dev', cwd: '/code/yuri/app' });
    expect(s).toMatchObject({ name: 'dev', cwd: '/code/yuri/app', command: 'pnpm run dev', scriptName: 'dev' });
    expect(requests.filter((r) => r.op === 'pty.start')[1]!.args.args).toEqual(['-i', '-l', '-c', 'exec pnpm run dev']);
    expect(svc.state().terminals.map((x) => x.id)).toEqual([t.id, s.id]);
  });

  it('cwd outside the project falls back to the root', async () => {
    const { svc } = setup();
    const p = svc.addProject('/code/yuri');
    expect((await svc.createTerminal({ projectId: p.id, cwd: '/etc' })).cwd).toBe('/code/yuri');
    expect((await svc.createTerminal({ projectId: p.id, cwd: '../other' })).cwd).toBe('/code/yuri');
  });

  it('open restarts a lost shell but not a finished script; remove stops the pty', async () => {
    const { svc, requests } = setup();
    const p = svc.addProject('/code/yuri');
    const sh = await svc.createTerminal({ projectId: p.id });
    const sc = await svc.createTerminal({ projectId: p.id, command: 'make' });
    requests.length = 0;
    expect(await svc.openTerminal(sh.id)).toEqual({ running: true });
    expect(await svc.openTerminal(sc.id)).toEqual({ running: false });
    expect(requests.filter((r) => r.op === 'pty.start').map((r) => r.args.sessionId)).toEqual([sh.id]);
    await svc.restartTerminal(sc.id);
    expect(requests.filter((r) => r.op === 'pty.start').map((r) => r.args.sessionId)).toEqual([sh.id, sc.id]);
    await svc.removeTerminal(sh.id);
    expect(requests.some((r) => r.op === 'pty.stop' && r.args.sessionId === sh.id)).toBe(true);
    expect(svc.state().terminals.map((x) => x.id)).toEqual([sc.id]);
    await svc.removeProject(p.id);
    expect(requests.some((r) => r.op === 'pty.stop' && r.args.sessionId === sc.id)).toBe(true);
    expect(svc.state().terminals).toEqual([]);
  });
});

describe('IDE WebSocket contract', () => {
  it('pty data is batched per 16 ms window and only sent to subscribed sockets', async () => {
    const out: Array<{ ws: string; m: any }> = [];
    const streams = new IdeStreams((ws, m) => out.push({ ws: ws as string, m }));
    streams.subscribe('A', 's1');
    for (let i = 0; i < 50; i++) streams.push('s1', 'pty', 'x');
    streams.push('s2', 'pty', 'nobody');
    await new Promise((r) => setTimeout(r, 30));
    expect(out).toEqual([{ ws: 'A', m: { type: 'ide_pty', sessionId: 's1', data: 'x'.repeat(50) } }]);
  });

  it('unknown ide_ type is ignored; non-ide types return false', () => {
    const { svc } = setup();
    const streams = new IdeStreams(() => {});
    expect(handleIdeMessage(svc, streams, 'A', { type: 'get_routines' }, () => {})).toBe(false);
    expect(handleIdeMessage(svc, streams, 'A', { type: 'ide_made_up' }, () => {})).toBe(false);
  });

  it('replies go to the asking socket only (reply), state goes to broadcast', async () => {
    const { svc, sent } = setup();
    const replies: any[] = [];
    const streams = new IdeStreams(() => {});
    expect(handleIdeMessage(svc, streams, 'A', { type: 'ide_projects_add', requestId: 'r1', path: '/code/yuri' }, (m) => replies.push(m))).toBe(true);
    await new Promise((r) => setTimeout(r, 300));
    expect(replies).toEqual([expect.objectContaining({ type: 'ide_result', requestId: 'r1', ok: true })]);
    expect(sent.some((m) => m.type === 'ide_state')).toBe(true);
    expect(sent.some((m) => m.type === 'ide_result')).toBe(false);
  });
});
