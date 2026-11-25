// apps/daemon/src/ide/host/protocol.ts
//
// The wire between the daemon and the yuri-ide session host: newline-delimited JSON over a 0600 unix
// socket (spec §5.1). Requests carry a numeric id and get exactly one response; events are pushed.

import type { ChatItem, IdeApprovalRequest, IdeSessionStatus } from '@yuri/shared-types';

export type HostRequest = { id: number; op: string; args?: unknown };
export type HostResponse = { id: number; ok: true; result?: unknown } | { id: number; ok: false; error: string; code?: string };
export type HostEvent =
  | { event: 'pty_data'; sessionId: string; data: string }
  | { event: 'pty_exit'; sessionId: string; code: number | null }
  | { event: 'chat'; sessionId: string; items: ChatItem[] }
  | { event: 'chat_queue'; sessionId: string; queue: { id: string; text: string }[] }
  | { event: 'status'; sessionId: string; status: IdeSessionStatus }
  | { event: 'approval'; request: IdeApprovalRequest }
  | { event: 'approval_resolved'; id: string; reply: string }
  | { event: 'resume_id'; sessionId: string; resumeId: string }
  /** An agent's call on the control socket, already checked against its session's bearer. */
  | { event: 'control_call'; callId: string; sessionId: string; tool: string; args: Record<string, unknown> }
  /** Every Claude hook event, for team mode (member state, skills used). */
  | { event: 'hook'; sessionId: string; name: string; notificationType?: string; skillName?: string };

/** A longer line is dropped: one runaway message must not grow the buffer without bound. */
export const MAX_LINE = 1_048_576;

export function encode(msg: object): string {
  return JSON.stringify(msg) + '\n';
}

/** Splits a byte stream into JSON messages; keeps a partial tail, skips invalid or oversized lines. */
export class LineDecoder {
  private buf = '';
  private skipping = false;

  push(chunk: string): unknown[] {
    this.buf += chunk;
    const out: unknown[] = [];
    let nl: number;
    while ((nl = this.buf.indexOf('\n')) !== -1) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      if (this.skipping) { this.skipping = false; continue; }
      if (!line.trim() || line.length > MAX_LINE) continue;
      try { out.push(JSON.parse(line)); } catch { /* invalid line: dropped */ }
    }
    // An unterminated tail past the cap is the start of an oversized line: drop it and its rest.
    if (this.buf.length > MAX_LINE) { this.buf = ''; this.skipping = true; }
    return out;
  }
}
