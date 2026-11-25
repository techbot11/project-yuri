import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LineDecoder, encode } from './protocol';
import { startHostServer } from './server';

const dirs: string[] = [];
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function sockPath(): string {
  const d = fs.mkdtempSync('/tmp/yide-');
  dirs.push(d);
  return path.join(d, 'h.sock');
}

function client(sock: string): Promise<{ req(msg: object): Promise<any>; events: any[]; close(): void }> {
  return new Promise((resolve, reject) => {
    const s = net.connect(sock);
    const dec = new LineDecoder();
    const waiting = new Map<number, (m: any) => void>();
    const events: any[] = [];
    s.setEncoding('utf8');
    s.on('data', (chunk: string) => {
      for (const m of dec.push(chunk) as any[]) {
        if (typeof m.id === 'number' && waiting.has(m.id)) { waiting.get(m.id)!(m); waiting.delete(m.id); } else events.push(m);
      }
    });
    s.on('error', reject);
    s.on('connect', () => resolve({
      req: (msg: any) => new Promise((r) => { waiting.set(msg.id, r); s.write(encode(msg)); }),
      events,
      close: () => s.destroy(),
    }));
  });
}

describe('host server', () => {
  it('server answers ping and unknown op with ok:false code unknown_op', async () => {
    const sock = sockPath();
    const srv = await startHostServer({ sockPath: sock, handlers: { ping: () => ({ version: 'v1' }) } });
    closers.push(srv.close);
    const c = await client(sock);
    expect(await c.req({ id: 1, op: 'ping' })).toEqual({ id: 1, ok: true, result: { version: 'v1' } });
    expect(await c.req({ id: 2, op: 'nope' })).toMatchObject({ id: 2, ok: false, code: 'unknown_op' });
    c.close();
  });

  it('socket file mode is 0600', async () => {
    const sock = sockPath();
    const srv = await startHostServer({ sockPath: sock, handlers: {} });
    closers.push(srv.close);
    expect(fs.statSync(sock).mode & 0o777).toBe(0o600);
  });

  it('reattach after client reconnect returns live sessions, replay and pending approvals', async () => {
    const sock = sockPath();
    const live = new Map<string, string>();
    const srv = await startHostServer({
      sockPath: sock,
      handlers: {
        'pty.start': (a: any) => { live.set(a.sessionId, 'boot output'); return null; },
        snapshot: () => ({ version: 'v1', sessions: [...live].map(([id, replay]) => ({ id, kind: 'pty', replay })), approvals: [], status: {} }),
      },
    });
    closers.push(srv.close);
    const a = await client(sock);
    await a.req({ id: 1, op: 'pty.start', args: { sessionId: 's1' } });
    a.close();
    const b = await client(sock);
    const snap = await b.req({ id: 1, op: 'snapshot' });
    expect(snap.result.sessions).toEqual([{ id: 's1', kind: 'pty', replay: 'boot output' }]);
    srv.broadcast({ event: 'pty_exit', sessionId: 's1', code: 0 });
    await new Promise((r) => setTimeout(r, 50));
    expect(b.events).toContainEqual({ event: 'pty_exit', sessionId: 's1', code: 0 });
    b.close();
  });
});
