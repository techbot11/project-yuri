// apps/daemon/src/ide/host/control-server.ts
//
// The agent control socket (~/.yuri/ide/agent-control.sock, 0600): where IDE sessions' MCP proxy sends
// tool calls. It lives in the session host so its path never changes and a call in flight outlives a
// daemon restart; the tools themselves run in the daemon (it owns the store, git and the UI link), so a
// checked call is forwarded as a `control_call` host event and answered by `control.reply`.
//
// The caller is whoever holds the session's bearer: the daemon grants a fresh token per session start
// (only its sha256 is kept here) and revokes it when the session stops. Nothing in the request body can
// name another session. Wire: one JSON object per line, `{id, tool, args, sessionId, token}` →
// `{id, ok, result | error}`.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { LineDecoder, type HostEvent } from './protocol';

export interface ControlCall { callId: string; sessionId: string; tool: string; args: Record<string, unknown> }
export type ControlResult = { ok: true; result: unknown } | { ok: false; error: string };

/** Calls that are safe to hand to a new daemon after the old one died mid-call (they are idempotent there). */
const REPLAYABLE = new Set(['team_request_gate']);
const DENIED = 'This session is not allowed to use the Yuri IDE tools.';
const RESTARTING = 'Yuri is restarting. Try again in a moment.';
const RESTARTED = 'Yuri restarted while that ran. Check list_sessions before trying again.';
const TOO_MANY = 'Too many Yuri IDE calls at once from this session. Wait for the earlier ones to finish.';
const TIMED_OUT = 'Yuri IDE took too long to answer that call.';
/** Calls one agent connection may have in flight, and how long a non-gate call may run. */
const MAX_IN_FLIGHT = 32;
const CALL_TIMEOUT_MS = 10 * 60_000;

export class ControlGrants {
  private readonly hashes = new Map<string, Buffer>();
  grant(sessionId: string, tokenHash: string): void {
    if (/^[0-9a-f]{64}$/.test(tokenHash)) this.hashes.set(sessionId, Buffer.from(tokenHash, 'hex'));
  }
  revoke(sessionId: string): void { this.hashes.delete(sessionId); }
  check(sessionId: unknown, token: unknown): boolean {
    if (typeof sessionId !== 'string' || typeof token !== 'string' || !token) return false;
    const want = this.hashes.get(sessionId);
    if (!want) return false;
    return timingSafeEqual(createHash('sha256').update(token).digest(), want);
  }
}

/**
 * A session whose agent exits on its own (crash, /exit, killed) loses its grant at once: the daemon may be
 * down or never notice, and a stale bearer must not keep working until the host restarts.
 */
export function revokeOnExit(grants: ControlGrants, e: HostEvent): void {
  if (e.event === 'pty_exit') grants.revoke(e.sessionId);
}

interface Pending {
  call: ControlCall;
  socket: net.Socket;
  reqId: string | number;
  /** Forwarded to the current daemon (vs. queued until one connects). */
  sent: boolean;
  timer: NodeJS.Timeout | null;
}

export async function startControlServer(o: {
  sockPath: string;
  grants: ControlGrants;
  forward(call: ControlCall): void;
  daemonConnected(): boolean;
  daemonWaitMs?: number;
  callTimeoutMs?: number;
}): Promise<{ close(): Promise<void>; reply(callId: string, r: ControlResult): void; onDaemonConnected(): void; onDaemonDisconnected(): void }> {
  const waitMs = o.daemonWaitMs ?? 10_000;
  const pending = new Map<string, Pending>();
  const sockets = new Set<net.Socket>();
  fs.mkdirSync(path.dirname(o.sockPath), { recursive: true, mode: 0o700 });
  try { fs.unlinkSync(o.sockPath); } catch { /* no stale socket */ }

  const respond = (s: net.Socket, msg: object) => { if (!s.destroyed) s.write(`${JSON.stringify(msg)}\n`); };
  const settle = (callId: string, r: ControlResult) => {
    const p = pending.get(callId);
    if (!p) return;
    pending.delete(callId);
    if (p.timer) clearTimeout(p.timer);
    respond(p.socket, { id: p.reqId, ...r });
  };
  const send = (p: Pending) => {
    if (p.timer) { clearTimeout(p.timer); p.timer = null; }
    p.sent = true;
    // A gate waits on the user (the daemon times it out at 6 h); anything else that hangs is answered here.
    if (!REPLAYABLE.has(p.call.tool)) p.timer = setTimeout(() => settle(p.call.callId, { ok: false, error: TIMED_OUT }), o.callTimeoutMs ?? CALL_TIMEOUT_MS);
    o.forward(p.call);
  };
  /** Holds a call until a daemon connects; gate calls wait as long as their agent does. */
  const queue = (p: Pending) => {
    if (p.timer) { clearTimeout(p.timer); p.timer = null; }
    p.sent = false;
    if (!REPLAYABLE.has(p.call.tool)) p.timer = setTimeout(() => settle(p.call.callId, { ok: false, error: RESTARTING }), waitMs);
  };

  const onLine = (sock: net.Socket, raw: unknown) => {
    const req = raw as { id?: unknown; tool?: unknown; args?: unknown; sessionId?: unknown; token?: unknown };
    if (!req || (typeof req.id !== 'string' && typeof req.id !== 'number')) return;
    if (typeof req.tool !== 'string' || !o.grants.check(req.sessionId, req.token)) { respond(sock, { id: req.id, ok: false, error: DENIED }); return; }
    let inFlight = 0;
    for (const x of pending.values()) if (x.socket === sock) inFlight++;
    if (inFlight >= MAX_IN_FLIGHT) { respond(sock, { id: req.id, ok: false, error: TOO_MANY }); return; }
    const args = req.args && typeof req.args === 'object' && !Array.isArray(req.args) ? (req.args as Record<string, unknown>) : {};
    const call: ControlCall = { callId: randomBytes(8).toString('hex'), sessionId: req.sessionId as string, tool: req.tool, args };
    const p: Pending = { call, socket: sock, reqId: req.id, sent: false, timer: null };
    pending.set(call.callId, p);
    if (o.daemonConnected()) send(p);
    else p.timer = setTimeout(() => settle(call.callId, { ok: false, error: RESTARTING }), waitMs);
  };

  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.setEncoding('utf8');
    // The decoder drops any line over 1 MiB, so one runaway message cannot grow the buffer.
    const dec = new LineDecoder();
    sock.on('data', (chunk: string) => { for (const m of dec.push(chunk)) onLine(sock, m); });
    const gone = () => {
      sockets.delete(sock);
      for (const [id, p] of pending) if (p.socket === sock) { if (p.timer) clearTimeout(p.timer); pending.delete(id); }
    };
    sock.on('close', gone);
    sock.on('error', () => sock.destroy());
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(o.sockPath, () => { server.off('error', reject); resolve(); });
  });
  fs.chmodSync(o.sockPath, 0o600);

  return {
    reply: settle,
    onDaemonConnected: () => { for (const p of pending.values()) if (!p.sent) send(p); },
    onDaemonDisconnected: () => {
      for (const p of [...pending.values()]) {
        if (!p.sent) continue;
        if (REPLAYABLE.has(p.call.tool)) queue(p);
        else settle(p.call.callId, { ok: false, error: RESTARTED });
      }
    },
    close: () => new Promise<void>((resolve) => {
      for (const p of pending.values()) if (p.timer) clearTimeout(p.timer);
      pending.clear();
      server.close(() => { try { fs.unlinkSync(o.sockPath); } catch { /* gone */ } resolve(); });
      // Live agent connections would keep close() from finishing.
      for (const s of sockets) s.destroy();
    }),
  };
}
