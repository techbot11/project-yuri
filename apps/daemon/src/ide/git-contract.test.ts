import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IdeStore, openDb, type DB } from '@yuri/memory-engine';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IdeAdapterRegistry, plainAdapter } from './agents/core';
import { IdeService } from './service';
import { IdeStreams, handleIdeMessage } from './ws-contract';

let dir: string;
let repo: string;
let db: DB;
let svc: IdeService;
let requests: { op: string; args: any }[];
const git = (...a: string[]) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-gc-'));
  repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ide-gc-repo-')));
  git('init', '-q', '-b', 'main'); git('config', 'user.email', 't@example.com'); git('config', 'user.name', 'T'); git('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'x'); git('add', '.'); git('commit', '-qm', 'init');
  db = openDb(path.join(dir, 'y.db'));
  requests = [];
  const host: any = { request: vi.fn(async (op: string, args: any) => { requests.push({ op, args }); return op === 'snapshot' ? { sessions: [], approvals: [], status: {} } : null; }) };
  const adapters = new IdeAdapterRegistry();
  adapters.register(plainAdapter);
  svc = new IdeService({
    store: new IdeStore(db), host, opencode: { owns: vi.fn(), available: vi.fn(async () => false) } as any, adapters, broadcast: () => {},
    exists: (p) => fs.existsSync(p), pluginDir: '/p', claudePath: () => 'claude', eventsPath: '/e',
  });
});
afterEach(() => { svc.dispose(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(repo, { recursive: true, force: true }); });

/** Sends one request through the WS contract and resolves with its ide_result. */
function ask(payload: Record<string, unknown>): Promise<any> {
  return new Promise((resolve) => {
    handleIdeMessage(svc, new IdeStreams(() => {}), {}, { requestId: 'r', ...payload }, resolve);
  });
}

describe('git contract', { timeout: 30_000 }, () => {
  it('routes git requests to the project root', async () => {
    const p = svc.addProject(repo);
    fs.writeFileSync(path.join(repo, 'b.txt'), 'b');
    expect(await ask({ type: 'ide_git_stage_all', projectId: p.id })).toMatchObject({ ok: true, data: true });
    expect(await ask({ type: 'ide_git_commit', projectId: p.id, message: 'add b' })).toMatchObject({ ok: true, data: { ok: true } });
    const g = await ask({ type: 'ide_git_graph', projectId: p.id, limit: 10 });
    expect(g.data.commits.map((c: any) => c.subject)).toEqual(['add b', 'init']);
    expect((await ask({ type: 'ide_git_branches', projectId: p.id })).data).toEqual({ current: 'main', local: ['main'], remote: [] });
  });

  it('validates refs before git runs', async () => {
    const p = svc.addProject(repo);
    expect((await ask({ type: 'ide_git_stash_drop', projectId: p.id, ref: 'stash@{0}; rm -rf ~' })).data).toMatchObject({ ok: false });
    expect((await ask({ type: 'ide_git_checkout', projectId: p.id, branch: '--orphan=x', create: true })).data).toMatchObject({ ok: false });
    expect((await ask({ type: 'ide_git_commit_files', projectId: p.id, hash: '--all' })).data).toEqual([]);
  });

  it('worktrees_create returns the project and setup command; suggest and remove work', async () => {
    const p = svc.addProject(repo);
    svc.updateProject(p.id, { worktreeSetup: 'true' });
    const s = await ask({ type: 'ide_worktrees_suggest', projectId: p.id });
    expect(s.data).toMatchObject({ branch: 'wt-1', path: '.worktree/wt-1', baseBranch: 'main' });
    const c = await ask({ type: 'ide_worktrees_create', projectId: p.id, branch: 'wt-1', newBranch: true });
    expect(c.data.project).toMatchObject({ parentProjectId: p.id, worktreeBranch: 'wt-1' });
    expect(c.data.setupCommand).toContain('worktree-setup-wt-1.sh');
    expect(c.data.copied).toEqual([]);
    expect(await ask({ type: 'ide_worktrees_remove', projectId: c.data.project.id })).toMatchObject({ ok: true });
    expect(svc.state().projects).toHaveLength(1);
  });

  it('terminal requests reach the service and scripts are read', async () => {
    const p = svc.addProject(repo);
    fs.writeFileSync(path.join(repo, 'package.json'), '{"scripts":{"dev":"vite"}}');
    const t = await ask({ type: 'ide_terminals_create', projectId: p.id, command: 'npm run dev', scriptName: 'dev' });
    expect(t.data).toMatchObject({ name: 'dev', command: 'npm run dev' });
    expect(requests.find((r) => r.op === 'pty.start')?.args.sessionId).toBe(t.data.id);
    expect(await ask({ type: 'ide_terminals_rename', id: t.data.id, name: 'web' })).toMatchObject({ ok: true });
    expect(svc.state().terminals[0]!.name).toBe('web');
    expect((await ask({ type: 'ide_scripts_read', projectId: p.id })).data).toMatchObject({ kind: 'nodejs', scripts: [{ name: 'dev', command: 'npm run dev' }] });
    expect(await ask({ type: 'ide_terminals_remove', id: t.data.id })).toMatchObject({ ok: true });
    expect(svc.state().terminals).toEqual([]);
  });

  it('unknown project fails not_found', async () => {
    expect(await ask({ type: 'ide_git_pull', projectId: 'nope' })).toMatchObject({ ok: false, code: 'not_found' });
    expect(await ask({ type: 'ide_pr_lookup', projectId: 'nope' })).toMatchObject({ ok: false, code: 'not_found' });
  });
});
