import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ControlGrants, startControlServer, type ControlCall } from './control-server';
import { LineDecoder } from './protocol';

const dirs: string[] = [];
const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const hash = (t: string) => createHash('sha256').update(t).digest('hex');

function sockPath(): string {
  const d = fs.mkdtempSync('/tmp/yic-');
  dirs.push(d);
  return path.join(d, 'c.sock');
}

/** One agent-side connection: send a call, await its answer. */
async function agent(sock: string) {
  const s = net.connect(sock);
  s.setEncoding('utf8');
  const dec = new LineDecoder();
  const waiting = new Map<string, (m: any) => void>();
  s.on('data', (c: string) => { for (const m of dec.push(c) as any[]) waiting.get(m.id)?.(m); });
  await new Promise<void>((r, j) => { s.once('connect', () => r()); s.once('error', j); });
  closers.push(() => { s.destroy(); });
  let n = 0;
  return {
    call: (body: object) => new Promise<any>((r) => { const id = `c${n++}`; waiting.set(id, r); s.write(`${JSON.stringify({ id, ...body })}\n`); }),
    close: () => s.destroy(),
  };
}

async function setup(o: { connected?: boolean; waitMs?: number; callTimeoutMs?: number } = {}) {
  const sock = sockPath();
  const grants = new ControlGrants();
  const forwarded: ControlCall[] = [];
  let connected = o.connected ?? true;
  const srv = await startControlServer({ sockPath: sock, grants, forward: (c) => forwarded.push(c), daemonConnected: () => connected, daemonWaitMs: o.waitMs ?? 10_000, ...(o.callTimeoutMs ? { callTimeoutMs: o.callTimeoutMs } : {}) });
  closers.push(() => srv.close());
  return { sock, grants, forwarded, srv, setConnected: (v: boolean) => { connected = v; } };
}

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
async function until(f: () => boolean, ms = 2000) { const end = Date.now() + ms; while (!f() && Date.now() < end) await tick(5); }

describe('control server', () => {
  it('answers a granted call through the daemon', async () => {
    const { sock, grants, forwarded, srv } = await setup();
    grants.grant('s1', hash('tok1'));
    const a = await agent(sock);
    const p = a.call({ tool: 'list_sessions', args: { x: 1 }, sessionId: 's1', token: 'tok1' });
    await until(() => forwarded.length === 1);
    expect(forwarded[0]).toMatchObject({ sessionId: 's1', tool: 'list_sessions', args: { x: 1 } });
    srv.reply(forwarded[0]!.callId, { ok: true, result: [{ sessionId: 's1' }] });
    expect(await p).toMatchObject({ ok: true, result: [{ sessionId: 's1' }] });
  });

  it('refuses a missing or wrong token', async () => {
    const { sock, grants, forwarded } = await setup();
    grants.grant('s1', hash('tok1'));
    const a = await agent(sock);
    expect(await a.call({ tool: 'list_sessions', args: {}, sessionId: 's1' })).toMatchObject({ ok: false });
    expect(await a.call({ tool: 'list_sessions', args: {}, sessionId: 's1', token: 'nope' })).toMatchObject({ ok: false });
    expect(await a.call({ tool: 'list_sessions', args: {}, sessionId: 'ghost', token: 'tok1' })).toMatchObject({ ok: false });
    expect(forwarded).toHaveLength(0);
  });

  it("refuses a token granted to another session", async () => {
    const { sock, grants, forwarded } = await setup();
    grants.grant('s1', hash('tok1'));
    grants.grant('s2', hash('tok2'));
    const a = await agent(sock);
    const r = await a.call({ tool: 'close_session', args: { sessionId: 's1' }, sessionId: 's1', token: 'tok2' });
    expect(r.ok).toBe(false);
    expect(forwarded).toHaveLength(0);
  });

  it("revoke stops a session's calls", async () => {
    const { sock, grants, forwarded } = await setup();
    grants.grant('s1', hash('tok1'));
    grants.revoke('s1');
    const a = await agent(sock);
    expect((await a.call({ tool: 'list_sessions', args: {}, sessionId: 's1', token: 'tok1' })).ok).toBe(false);
    expect(forwarded).toHaveLength(0);
  });

  it('waits for the daemon then gives up', async () => {
    const { sock, grants, forwarded, srv, setConnected } = await setup({ connected: false, waitMs: 80 });
    grants.grant('s1', hash('tok1'));
    const a = await agent(sock);
    const gaveUp = await a.call({ tool: 'list_sessions', args: {}, sessionId: 's1', token: 'tok1' });
    expect(gaveUp).toMatchObject({ ok: false, error: 'Yuri is restarting. Try again in a moment.' });
    expect(forwarded).toHaveLength(0);
    // A call that arrives while the daemon is away is forwarded once it connects.
    const p = a.call({ tool: 'list_sessions', args: {}, sessionId: 's1', token: 'tok1' });
    await tick(10);
    setConnected(true);
    srv.onDaemonConnected();
    await until(() => forwarded.length === 1);
    srv.reply(forwarded[0]!.callId, { ok: true, result: 'late' });
    expect(await p).toMatchObject({ ok: true, result: 'late' });
  });

  it('replays gate calls to a new daemon', async () => {
    const { sock, grants, forwarded, srv, setConnected } = await setup();
    grants.grant('s1', hash('tok1'));
    const a = await agent(sock);
    const gate = a.call({ tool: 'team_request_gate', args: { checkpoint: 'c', summary: 's' }, sessionId: 's1', token: 'tok1' });
    const spawn = a.call({ tool: 'spawn_session', args: {}, sessionId: 's1', token: 'tok1' });
    await until(() => forwarded.length === 2);
    const gateId = forwarded.find((f) => f.tool === 'team_request_gate')!.callId;
    setConnected(false);
    srv.onDaemonDisconnected();
    expect(await spawn).toMatchObject({ ok: false, error: 'Yuri restarted while that ran. Check list_sessions before trying again.' });
    setConnected(true);
    srv.onDaemonConnected();
    await until(() => forwarded.length === 3);
    expect(forwarded[2]).toMatchObject({ callId: gateId, tool: 'team_request_gate' });
    srv.reply(gateId, { ok: true, result: { decision: 'approved' } });
    expect(await gate).toMatchObject({ ok: true, result: { decision: 'approved' } });
  });

  it('drops a call whose agent hung up', async () => {
    const { sock, grants, forwarded, srv } = await setup();
    grants.grant('s1', hash('tok1'));
    const a = await agent(sock);
    void a.call({ tool: 'team_request_gate', args: {}, sessionId: 's1', token: 'tok1' });
    await until(() => forwarded.length === 1);
    a.close();
    await tick(30);
    srv.onDaemonDisconnected();
    srv.onDaemonConnected();
    await tick(30);
    expect(forwarded).toHaveLength(1);
    srv.reply(forwarded[0]!.callId, { ok: true, result: null });   // no throw
  });

  it('socket file is 0600', async () => {
    const { sock } = await setup();
    expect(fs.statSync(sock).mode & 0o777).toBe(0o600);
  });

  it('caps calls in flight per connection and times out a hung call', async () => {
    const { sock, grants, forwarded } = await setup({ callTimeoutMs: 60 });
    grants.grant('s1', hash('tok1'));
    const a = await agent(sock);
    const calls = Array.from({ length: 33 }, () => a.call({ tool: 'list_sessions', args: {}, sessionId: 's1', token: 'tok1' }));
    const results = await Promise.all(calls);
    expect(forwarded).toHaveLength(32);
    expect(results.filter((r) => r.error === 'Too many Yuri IDE calls at once from this session. Wait for the earlier ones to finish.')).toHaveLength(1);
    expect(results.filter((r) => r.error === 'Yuri IDE took too long to answer that call.')).toHaveLength(32);
  });
});


describe('revokeOnExit', () => {
  it('drops the grant of a session whose PTY exits, and only on exit', async () => {
    const { revokeOnExit } = await import('./control-server');
    const g = new ControlGrants();
    const tok = 'secret-token';
    g.grant('s1', createHash('sha256').update(tok).digest('hex'));
    revokeOnExit(g, { event: 'pty_data', sessionId: 's1', data: 'x' });
    expect(g.check('s1', tok)).toBe(true);
    revokeOnExit(g, { event: 'pty_exit', sessionId: 's2', code: 0 });
    expect(g.check('s1', tok)).toBe(true);
    revokeOnExit(g, { event: 'pty_exit', sessionId: 's1', code: 1 });
    expect(g.check('s1', tok)).toBe(false);
  });
});
