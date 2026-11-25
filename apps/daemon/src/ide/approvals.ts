// apps/daemon/src/ide/approvals.ts
//
// One broker for every approval a Yuri IDE chat session raises (Claude via the session host, opencode
// via the user's service). Tool approvals also go on Yuri's shared permission channel (ids `ide-`), so
// the dashboard and notch can answer them; questions, plans and forms stay in the IDE. The first answer
// from any surface wins; the rest resolve. No timeout: these are the user's sessions.

import type { IdeApprovalRequest } from '@yuri/shared-types';
import type { ApprovalAnswer } from './agents/claude-chat';

export const isIdeId = (id: string): boolean => id.startsWith('ide-');
export type IdeReply = 'once' | 'always' | 'reject';
type Origin = { kind: 'host' } | { kind: 'opencode'; nativeId: string; form?: boolean };

export class IdeApprovals {
  private readonly pending = new Map<string, { request: IdeApprovalRequest; origin: Origin }>();

  constructor(private readonly d: {
    broadcast(m: object): void;
    answerHost(id: string, a: ApprovalAnswer): Promise<boolean>;
    answerOpencode(nativeId: string, reply: IdeReply): Promise<boolean>;
    answerOpencodeForm(nativeId: string, answer: unknown): Promise<boolean>;
    sessionName(sessionId: string): string;
    sessionDir(sessionId: string): string;
  }) {}

  raise(request: IdeApprovalRequest, origin: Origin): void {
    if (this.pending.has(request.id)) return;
    this.pending.set(request.id, { request, origin });
    this.d.broadcast({ type: 'ide_approval', request });
    if (request.kind === 'tool') this.d.broadcast({ type: 'permission_request', request: this.card(request) });
  }

  /** Pending tool approvals as shared-channel cards (the join snapshot's permission_snapshot). */
  snapshotCards(): object[] { return this.toolCards().map((r) => this.card(r)); }

  private card(request: IdeApprovalRequest): object {
    const text = request.detail || request.title;
    return {
      id: request.id, sessionId: request.sessionId, directory: this.d.sessionDir(request.sessionId),
      kind: 'agent', patterns: [text], always: request.canAlways ? [text] : [],
      ...(request.detail ? { target: request.detail } : {}),
      action: `wants to use ${request.title}`, askedAt: request.createdAt,
      who: this.d.sessionName(request.sessionId),
    };
  }

  /** An answer from the shared channel (a card, the notch, voice). */
  async reply(id: string, reply: IdeReply): Promise<void> {
    const answer: ApprovalAnswer = reply === 'reject'
      ? { behavior: 'deny', message: 'The user declined this action.' }
      : { behavior: 'allow', ...(reply === 'always' ? { always: true } : {}) };
    await this.respond(id, answer, reply);
  }

  /** An answer from the IDE UI (may carry edited input: answers to questions, an edited plan, form values). */
  async respond(id: string, answer: ApprovalAnswer, reply: IdeReply = answer.behavior === 'deny' ? 'reject' : answer.always ? 'always' : 'once'): Promise<void> {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    let ok: boolean;
    if (p.origin.kind === 'host') ok = await this.d.answerHost(id, answer);
    else if (p.origin.form) ok = await this.d.answerOpencodeForm(p.origin.nativeId, answer.behavior === 'deny' ? null : answer.updatedInput ?? {});
    else ok = await this.d.answerOpencode(p.origin.nativeId, reply);
    this.announce(id, ok ? reply : 'expired');
  }

  /** The host or the service resolved it (answered elsewhere, interrupted, session closed). */
  resolved(id: string, reply: string): void {
    if (!this.pending.delete(id)) return;
    this.announce(id, reply);
  }

  /** Every pending request of a session, e.g. when it closes. */
  dropSession(sessionId: string): void {
    for (const [id, p] of [...this.pending]) if (p.request.sessionId === sessionId) this.resolved(id, 'expired');
  }

  pending_(): IdeApprovalRequest[] { return [...this.pending.values()].map((p) => p.request); }
  /** The shared-channel cards still waiting (for the join snapshot). */
  toolCards(): IdeApprovalRequest[] { return this.pending_().filter((r) => r.kind === 'tool'); }
  has(id: string): boolean { return this.pending.has(id); }

  private announce(id: string, reply: string): void {
    this.d.broadcast({ type: 'permission_resolved', id, reply });
    this.d.broadcast({ type: 'ide_approval_resolved', id, reply });
  }
}
