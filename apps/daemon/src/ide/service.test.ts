import { mkdtempSync, rmSync } from 'node:fs';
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

function setup(existing = new Set<string>(['/code/yuri'])) {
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
  adapters.register(claudeAdapter({ pluginDir: '/p', eventsPath: '/e', nodePath: '/n', packaged: false }));
  adapters.register(plainAdapter);
  const svc = new IdeService({
    store: new IdeStore(db), host, opencode, adapters, broadcast: (m) => sent.push(m),
    exists: (p) => existing.has(p), pluginDir: '/p', claudePath: () => '/usr/local/bin/claude', eventsPath: '/e',
  });
  services.push(svc);
  return { svc, sent, requests, host };
}

describe('IdeService', () => {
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

  it('host reconnect re-raises pending approvals with the same ids', async () => {
    const { svc, sent } = setup();
    await svc.onHostReconnect();
    expect(sent.find((m) => m.type === 'permission_request')?.request.id).toBe('ide-aaaaaaaaaaaa');
    expect(svc.approvals.has('ide-aaaaaaaaaaaa')).toBe(true);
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
