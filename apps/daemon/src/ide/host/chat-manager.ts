// apps/daemon/src/ide/host/chat-manager.ts
//
// Every chat-view session in the host: its transcript items (upserted by id, flushed to the daemon at
// most every 40 ms), the user's queued messages (sent one per finished turn, or "now"), and pending
// approvals (ide- ids, no timeout; closing the session declines them).

import { randomBytes } from 'node:crypto';
import type { ChatItem, IdeApprovalRequest } from '@yuri/shared-types';
import type { ApprovalAnswer, ChatConnection, ChatHooks } from '../agents/claude-chat';
import type { HostEvent } from './protocol';

interface Session {
  conn: ChatConnection;
  items: Map<string, ChatItem>;
  dirty: Map<string, ChatItem>;
  queue: { id: string; text: string }[];
  busy: boolean;
}
interface Pending { request: IdeApprovalRequest; resolve(a: ApprovalAnswer): void }

const MAX_ITEMS = 2_000;
export const newApprovalId = (): string => `ide-${randomBytes(6).toString('hex')}`;

export class ChatManager {
  private readonly sessions = new Map<string, Session>();
  private readonly pending = new Map<string, Pending>();
  private timer: NodeJS.Timeout | null = null;
  private queueSeq = 0;
  private readonly flushMs: number;
  private readonly now: () => number;

  constructor(private readonly d: { emit(e: HostEvent): void; flushMs?: number; now?: () => number }) {
    this.flushMs = d.flushMs ?? 40;
    this.now = d.now ?? Date.now;
  }

  /** Starts (or keeps) the session's connection; `start` gets the hooks bound to this manager. */
  open(sessionId: string, start: (h: ChatHooks) => ChatConnection, onResumeId?: (id: string) => void): void {
    if (this.sessions.has(sessionId)) return;
    const s: Session = { conn: null as unknown as ChatConnection, items: new Map(), dirty: new Map(), queue: [], busy: false };
    this.sessions.set(sessionId, s);
    s.conn = start({
      onItem: (item) => this.upsert(sessionId, item),
      onResumeId: (id) => onResumeId?.(id),
      onTurnEnd: () => this.turnEnded(sessionId),
      requestApproval: (r, signal) => this.ask(r, signal),
    });
  }

  has(sessionId: string): boolean { return this.sessions.has(sessionId); }
  connection(sessionId: string): ChatConnection | null { return this.sessions.get(sessionId)?.conn ?? null; }

  send(sessionId: string, text: string, now = false): void {
    const s = this.sessions.get(sessionId);
    if (!s || !text.trim()) return;
    s.busy = true;
    s.conn.send(text, now);
  }

  /** Holds a message until the current turn ends; sent straight away when nothing is running. */
  queue(sessionId: string, text: string): string {
    const s = this.sessions.get(sessionId);
    if (!s) return '';
    if (!s.busy) { this.send(sessionId, text); return ''; }
    const id = `q${++this.queueSeq}`;
    s.queue.push({ id, text });
    this.emitQueue(sessionId, s);
    return id;
  }

  sendNow(sessionId: string, queuedId: string): void {
    const s = this.sessions.get(sessionId);
    const i = s?.queue.findIndex((q) => q.id === queuedId) ?? -1;
    if (!s || i < 0) return;
    const [q] = s.queue.splice(i, 1);
    this.emitQueue(sessionId, s);
    this.send(sessionId, q!.text, true);
  }

  removeQueued(sessionId: string, queuedId: string): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    const before = s.queue.length;
    s.queue = s.queue.filter((q) => q.id !== queuedId);
    if (s.queue.length !== before) this.emitQueue(sessionId, s);
  }

  /**
   * Esc in the composer: stops the turn and, if the newest item is still the user's message (nothing answered
   * it yet), takes it back so its text returns to the draft. The removal goes out once as `removed: true`.
   */
  async retract(sessionId: string): Promise<{ text: string } | null> {
    const s = this.sessions.get(sessionId);
    if (!s) return null;
    const last = [...s.items.values()].at(-1);
    await s.conn.interrupt().catch(() => {});
    if (last?.kind !== 'user' || [...s.items.values()].at(-1) !== last) return null;
    s.items.delete(last.id);
    s.dirty.set(last.id, { ...last, removed: true });
    if (!this.timer) { this.timer = setTimeout(() => this.flush(), this.flushMs); this.timer.unref?.(); }
    return { text: last.text ?? '' };
  }

  respond(approvalId: string, answer: ApprovalAnswer): boolean {
    const p = this.pending.get(approvalId);
    if (!p) return false;
    this.pending.delete(approvalId);
    p.resolve(answer);
    this.d.emit({ event: 'approval_resolved', id: approvalId, reply: answer.behavior === 'deny' ? 'reject' : answer.always ? 'always' : 'once' });
    return true;
  }

  pendingApprovals(): IdeApprovalRequest[] { return [...this.pending.values()].map((p) => p.request); }
  items(sessionId: string): ChatItem[] { return [...(this.sessions.get(sessionId)?.items.values() ?? [])]; }
  queued(sessionId: string): { id: string; text: string }[] { return [...(this.sessions.get(sessionId)?.queue ?? [])]; }
  live(): string[] { return [...this.sessions.keys()]; }

  close(sessionId: string): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    this.sessions.delete(sessionId);
    for (const [id, p] of [...this.pending]) {
      if (p.request.sessionId === sessionId) this.respond(id, { behavior: 'deny', message: 'Session closed' });
    }
    try { s.conn.close(); } catch { /* already gone */ }
  }

  closeAll(): void { for (const id of [...this.sessions.keys()]) this.close(id); }

  private ask(r: Omit<IdeApprovalRequest, 'id' | 'createdAt'>, signal?: AbortSignal): Promise<ApprovalAnswer> {
    const request: IdeApprovalRequest = { ...r, id: newApprovalId(), createdAt: this.now() };
    return new Promise<ApprovalAnswer>((resolve) => {
      this.pending.set(request.id, { request, resolve });
      this.d.emit({ event: 'approval', request });
      // The SDK aborts a request it no longer needs (interrupt): withdraw the card.
      signal?.addEventListener('abort', () => this.respond(request.id, { behavior: 'deny', message: 'Interrupted' }), { once: true });
    });
  }

  private turnEnded(sessionId: string): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    s.busy = false;
    const next = s.queue.shift();
    if (next) { this.emitQueue(sessionId, s); this.send(sessionId, next.text); }
  }

  private upsert(sessionId: string, item: ChatItem): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    s.items.set(item.id, item);
    if (s.items.size > MAX_ITEMS) s.items.delete(s.items.keys().next().value!);
    s.dirty.set(item.id, item);
    if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), this.flushMs);
      this.timer.unref?.();
    }
  }

  private flush(): void {
    this.timer = null;
    for (const [sessionId, s] of this.sessions) {
      if (!s.dirty.size) continue;
      const items = [...s.dirty.values()];
      s.dirty.clear();
      this.d.emit({ event: 'chat', sessionId, items });
    }
  }

  private emitQueue(sessionId: string, s: Session): void {
    this.d.emit({ event: 'chat_queue', sessionId, queue: [...s.queue] });
  }
}
