// apps/daemon/src/ide/host-client.ts
//
// The daemon's side of the session-host socket: requests with ids, pushed events, and reconnecting
// (0.5 s → 5 s) when the host restarts. Every reconnect after the first calls onReconnect, which is
// how the daemon re-reads live sessions and pending approvals (spec §5.1 "Reattach").

import net from 'node:net';
import { LineDecoder, encode, type HostEvent, type HostResponse } from './host/protocol';

export class HostDown extends Error {
  readonly code = 'host_down';
  constructor() { super('The Yuri IDE session host is not running'); this.name = 'HostDown'; }
}

export class HostClient {
  private sock: net.Socket | null = null;
  private seq = 0;
  private readonly waiting = new Map<number, { resolve(v: unknown): void; reject(e: Error): void; timer: NodeJS.Timeout }>();
  private connectedOnce = false;
  private closed = false;
  private retryMs = 500;
  private retryTimer: NodeJS.Timeout | null = null;

  constructor(private readonly d: { sockPath: string; onEvent(e: HostEvent): void; onReconnect(): void; requestTimeoutMs?: number }) {}

  connected(): boolean { return !!this.sock && !this.sock.destroyed && !this.sock.connecting; }

  /** Resolves on the first successful connection; keeps reconnecting in the background afterwards. */
  connect(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const s = net.connect(this.d.sockPath);
      s.setEncoding('utf8');
      const dec = new LineDecoder();
      s.once('connect', () => {
        this.sock = s;
        this.retryMs = 500;
        const again = this.connectedOnce;
        this.connectedOnce = true;
        resolve();
        if (again) { try { this.d.onReconnect(); } catch { /* the listener's problem */ } }
      });
      s.on('data', (chunk: string) => {
        for (const raw of dec.push(chunk)) {
          const m = raw as HostResponse & HostEvent;
          if (typeof (m as HostResponse).id === 'number') {
            const w = this.waiting.get((m as HostResponse).id);
            if (!w) continue;
            this.waiting.delete((m as HostResponse).id);
            clearTimeout(w.timer);
            const r = m as HostResponse;
            if (r.ok) w.resolve(r.result);
            else w.reject(Object.assign(new Error(r.error), { code: r.code }));
          } else if (typeof (m as HostEvent).event === 'string') {
            try { this.d.onEvent(m as HostEvent); } catch { /* one bad listener must not drop the stream */ }
          }
        }
      });
      const drop = (err?: Error) => {
        if (this.sock === s) this.sock = null;
        for (const [id, w] of this.waiting) { clearTimeout(w.timer); w.reject(new HostDown()); this.waiting.delete(id); }
        if (!this.connectedOnce) reject(err ?? new HostDown());
        this.scheduleRetry();
      };
      s.on('error', (e) => drop(e));
      s.on('close', () => drop());
    });
  }

  request<T = unknown>(op: string, args?: unknown): Promise<T> {
    const s = this.sock;
    if (!s || s.destroyed) return Promise.reject(new HostDown());
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.waiting.delete(id); reject(new Error(`host request ${op} timed out`)); }, this.d.requestTimeoutMs ?? 30_000);
      timer.unref?.();
      this.waiting.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      s.write(encode({ id, op, args }));
    });
  }

  close(): void {
    this.closed = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.sock?.destroy();
    this.sock = null;
  }

  private scheduleRetry(): void {
    if (this.closed || this.retryTimer || !this.connectedOnce) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect().catch(() => this.scheduleRetry());
    }, this.retryMs);
    this.retryTimer.unref?.();
    this.retryMs = Math.min(this.retryMs * 2, 5_000);
  }
}
