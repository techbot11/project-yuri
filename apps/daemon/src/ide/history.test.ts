import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IdeStore, openDb, type DB } from '@yuri/memory-engine';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claudeAdapter } from './agents/claude-launcher';
import { IdeAdapterRegistry } from './agents/core';
import { appendClaudeTitle, claudeTranscriptPath, cleanSummary, encodeProjectPath, listClaudeHistory, readClaudeTitle } from './history';
import { IdeService } from './service';

let home: string;
const cleanup: Array<() => void> = [];
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-hist-')); });
afterEach(() => { for (const c of cleanup.splice(0)) c(); fs.rmSync(home, { recursive: true, force: true }); });

const ID1 = '11111111-1111-4111-8111-111111111111';
const ID2 = '22222222-2222-4222-8222-222222222222';
const ID3 = '33333333-3333-4333-8333-333333333333';
function transcript(cwd: string, id: string, lines: object[], mtime?: number) {
  const dir = path.join(home, '.claude', 'projects', encodeProjectPath(cwd));
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, `${id}.jsonl`);
  fs.writeFileSync(f, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  if (mtime) fs.utimesSync(f, mtime / 1000, mtime / 1000);
  return f;
}

describe('Claude history', () => {
  it("lists a project's Claude sessions with titles", async () => {
    transcript('/code/app', ID1, [
      { type: 'user', cwd: '/code/app', timestamp: '2026-11-20T10:00:00Z', message: { content: '<system-reminder>x</system-reminder>Fix the login bug' } },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } },
    ], 2_000_000_000_000);
    transcript('/code/app/src', ID2, [
      { type: 'user', cwd: '/code/app/src', message: { content: [{ type: 'text', text: 'hello' }] } },
      { type: 'summary', aiTitle: 'Refactor helpers' },
    ], 2_000_000_100_000);
    const rows = await listClaudeHistory('/code/app', { home });
    expect(rows.map((r) => [r.resumeId, r.title])).toEqual([[ID2, 'Refactor helpers'], [ID1, 'Fix the login bug']]);
    expect(rows[1]!.firstAt).toBe(Date.parse('2026-11-20T10:00:00Z'));
    expect(cleanSummary('<command-name>/review</command-name><command-args>pr 5</command-args>')).toBe('/review pr 5');
  });

  it('query matches any line', async () => {
    transcript('/code/app', ID1, [{ type: 'user', cwd: '/code/app', message: { content: 'first' } }, ...Array.from({ length: 200 }, () => ({ type: 'x' })), { type: 'assistant', text: 'the NEEDLE' }]);
    transcript('/code/app', ID2, [{ type: 'user', cwd: '/code/app', message: { content: 'other' } }]);
    expect((await listClaudeHistory('/code/app', { home, query: 'needle' })).map((r) => r.resumeId)).toEqual([ID1]);
  });

  it('does not match a longer sibling folder', async () => {
    transcript('/code/app-2', ID3, [{ type: 'user', cwd: '/code/app-2', message: { content: 'sibling' } }]);
    expect(await listClaudeHistory('/code/app', { home })).toEqual([]);
  });

  it('refuses unsafe ids', () => {
    transcript('/code/app', ID1, [{ type: 'user', cwd: '/code/app' }]);
    expect(claudeTranscriptPath('/code/app', '../../etc/passwd', home)).toBeNull();
    expect(claudeTranscriptPath('/code/app', ID1, home)).toMatch(/\.jsonl$/);
  });

  it('does not reach a sibling folder\'s transcript by id', () => {
    transcript('/code/app-2', ID3, [{ type: 'user', cwd: '/code/app-2' }]);
    transcript('/code/app/sub', ID2, [{ type: 'user', cwd: '/code/app/sub' }]);
    expect(claudeTranscriptPath('/code/app', ID3, home)).toBeNull();
    expect(claudeTranscriptPath('/code/app', ID2, home)).toMatch(/\.jsonl$/);
  });

  it('reads the title, the user-set one first', async () => {
    transcript('/code/app', ID1, [{ type: 'summary', aiTitle: 'Auto' }, { type: 'summary', customTitle: 'Mine' }]);
    expect(await readClaudeTitle('/code/app', ID1, home)).toEqual({ title: 'Mine', byUser: true });
  });

  it('pushes a name back as one custom-title line, trimmed and capped', async () => {
    transcript('/code/app', ID1, [{ type: 'summary', aiTitle: 'Auto' }]);
    const f = claudeTranscriptPath('/code/app', ID1, home)!;
    const before = fs.readFileSync(f, 'utf8').split('\n').length;
    expect(appendClaudeTitle('/code/app', ID1, '  say "hi"\nthere  ', home)).toBe(true);
    const lines = fs.readFileSync(f, 'utf8').trimEnd().split('\n');
    expect(lines.length).toBe(before);   // exactly one new line (the file ended with a newline before)
    expect(JSON.parse(lines.at(-1)!)).toEqual({ type: 'custom-title', customTitle: 'say "hi" there', sessionId: ID1 });
    expect(await readClaudeTitle('/code/app', ID1, home)).toEqual({ title: 'say "hi" there', byUser: true });
    appendClaudeTitle('/code/app', ID1, 'x'.repeat(1000), home);
    expect(JSON.parse(fs.readFileSync(f, 'utf8').trimEnd().split('\n').at(-1)!).customTitle).toHaveLength(120);
    expect(appendClaudeTitle('/code/app', ID2, 'none', home)).toBe(false);
    expect(appendClaudeTitle('/code/app', ID1, '   ', home)).toBe(false);
    // A transcript cut mid-line: the title still lands on a line of its own.
    fs.appendFileSync(f, '{"type":"user","partial');
    appendClaudeTitle('/code/app', ID1, 'After cut', home);
    expect(JSON.parse(fs.readFileSync(f, 'utf8').trimEnd().split('\n').at(-1)!).customTitle).toBe('After cut');
  });
});

describe('IdeService history and titles', () => {
  let dir: string;
  let db: DB;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-hs-')); db = openDb(path.join(dir, 'y.db')); });
  afterEach(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  function setup() {
    const requests: Array<{ op: string; args: any }> = [];
    const host: any = { request: vi.fn(async (op: string, args: any) => { requests.push({ op, args }); return op === 'snapshot' ? { sessions: [], approvals: [], status: {} } : null; }) };
    const adapters = new IdeAdapterRegistry();
    adapters.register(claudeAdapter({ pluginDir: '/p', eventsPath: '/e', nodePath: '/n', packaged: false }));
    const opencode: any = { owns: vi.fn(), listSessions: vi.fn(async () => [{ id: 'ses_abc', title: 'oc talk', directory: '/code/app', created: 1, updated: 2_000_000_050_000 }]) };
    const svc = new IdeService({ store: new IdeStore(db), host, opencode, adapters, broadcast: () => {}, exists: () => true, pluginDir: '/p', claudePath: () => 'claude', eventsPath: '/e' });
    cleanup.push(() => svc.dispose());
    return { svc, requests, project: svc.addProject('/code/app') };
  }

  it('a rename reaches Claude\'s transcript and opencode\'s title', async () => {
    transcript('/code/app', ID1, [{ type: 'user', cwd: '/code/app', message: { content: 'a' } }]);
    const { svc, project } = setup();
    const s = await svc.resumeFromHistory({ projectId: project.id, adapterId: 'claude', resumeId: ID1, view: 'terminal', title: 'a' });
    svc.renameSession(s.id, '  Fix the login  ', home);
    expect(svc.session(s.id)).toMatchObject({ name: 'Fix the login', nameSetByUser: true });
    expect(await readClaudeTitle('/code/app', ID1, home)).toEqual({ title: 'Fix the login', byUser: true });
    expect(() => svc.renameSession(s.id, '  ')).toThrow(/name/);
  });

  it('lists both agents and resume re-opens the existing session', async () => {
    transcript('/code/app', ID1, [{ type: 'user', cwd: '/code/app', message: { content: 'a' } }], 2_000_000_000_000);
    const { svc, project, requests } = setup();
    const first = await svc.history(project.id, undefined, home);
    expect(first.map((e) => [e.adapterId, e.resumeId, e.open])).toEqual([['opencode', 'ses_abc', false], ['claude', ID1, false]]);
    const s = await svc.resumeFromHistory({ projectId: project.id, adapterId: 'claude', resumeId: ID1, view: 'terminal', title: 'a' });
    expect(s).toMatchObject({ resumeId: ID1, view: 'terminal' });
    expect(requests.filter((r) => r.op === 'pty.start')).toHaveLength(1);
    const again = await svc.resumeFromHistory({ projectId: project.id, adapterId: 'claude', resumeId: ID1 });
    expect(again.id).toBe(s.id);
    expect(svc.state().sessions).toHaveLength(1);
    expect((await svc.history(project.id, undefined, home)).find((e) => e.resumeId === ID1)!.open).toBe(true);
    await expect(svc.resumeFromHistory({ projectId: project.id, adapterId: 'claude', resumeId: '--x' })).rejects.toThrow(/Not a conversation/);
    expect(() => svc.historyTrashTarget(project.id, ID1, home)).toThrow(/open in a session/);
  });

  it('titles follow the transcript unless the user named it', async () => {
    const { svc, project } = setup();
    const f = transcript('/code/app', ID1, [{ type: 'summary', aiTitle: 'Auto title' }]);
    const s = svc.store().addSession({ projectId: project.id, name: 'Claude Code 10:00', cwd: '/code/app', adapterId: 'claude', view: 'chat', resumeId: ID1, extraArgs: null });
    await svc.syncTitles(home);
    expect(svc.session(s.id)!.name).toBe('Auto title');
    svc.renameSession(s.id, 'My name');
    fs.appendFileSync(f, JSON.stringify({ type: 'summary', aiTitle: 'Newer' }) + '\n');
    await svc.syncTitles(home);
    expect(svc.session(s.id)!.name).toBe('My name');
  });
});
