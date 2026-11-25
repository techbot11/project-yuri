// apps/daemon/src/ide/host/server.ts
//
// The session host's socket: one client at a time (the daemon; a reconnect replaces the old
// connection), 0600 so only this user can reach it. Each request gets exactly one response.

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { LineDecoder, encode, type HostEvent, type HostRequest } from './protocol';

export type HostHandlers = Record<string, (args: any) => unknown | Promise<unknown>>;

export async function startHostServer(opts: {
  sockPath: string;
  handlers: HostHandlers;
  onClientChange?: (connected: boolean) => void;
}): Promise<{ close(): Promise<void>; broadcast(e: HostEvent): void }> {
  fs.mkdirSync(path.dirname(opts.sockPath), { recursive: true, mode: 0o700 });
  try { fs.unlinkSync(opts.sockPath); } catch { /* no stale socket */ }

  let current: net.Socket | null = null;
  const send = (s: net.Socket, msg: object) => { if (!s.destroyed) s.write(encode(msg)); };

  const server = net.createServer((sock) => {
    if (current && !current.destroyed) current.destroy();
    current = sock;
    opts.onClientChange?.(true);
    sock.setEncoding('utf8');
    const dec = new LineDecoder();
    sock.on('data', (chunk: string) => {
      for (const raw of dec.push(chunk)) {
        const req = raw as HostRequest;
        if (!req || typeof req.id !== 'number' || typeof req.op !== 'string') continue;
        const handler = opts.handlers[req.op];
        if (!handler) { send(sock, { id: req.id, ok: false, error: `unknown op ${req.op}`, code: 'unknown_op' }); continue; }
        Promise.resolve()
          .then(() => handler(req.args))
          .then(
            (result) => send(sock, { id: req.id, ok: true, result: result ?? null }),
            (err: unknown) => send(sock, {
              id: req.id, ok: false,
              error: err instanceof Error ? err.message : String(err),
              code: (err as { code?: string })?.code,
            }),
          );
      }
    });
    const gone = () => { if (current === sock) { current = null; opts.onClientChange?.(false); } };
    sock.on('close', gone);
    sock.on('error', gone);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.sockPath, () => { server.off('error', reject); resolve(); });
  });
  fs.chmodSync(opts.sockPath, 0o600);

  return {
    broadcast: (e) => { if (current) send(current, e); },
    close: () => new Promise<void>((resolve) => {
      current?.destroy();
      server.close(() => { try { fs.unlinkSync(opts.sockPath); } catch { /* already gone */ } resolve(); });
    }),
  };
}
