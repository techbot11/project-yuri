// apps/daemon/src/ide/host/events.ts
//
// The yuri-ide-events bridge appends one line per Claude hook to a shared JSONL file; the session host
// tails it (byte cursor, debounced fs.watch) and folds each session's events into a status: working,
// waiting on the user, or idle, plus the tool in flight. The Claude session id (`cid`) is the resume id.

import fs from 'node:fs';
import type { IdeSessionStatus } from '@yuri/shared-types';

export interface IdeAgentEvent {
  sessionId: string; event: string; ts: number; resumeId?: string; toolName?: string;
  toolUseId?: string; notificationType?: string; agentId?: string; skillName?: string;
}

const KNOWN = new Set([
  'SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolBatch',
  'SubagentStart', 'SubagentStop', 'PreCompact', 'PostCompact', 'Notification', 'Stop', 'StopFailure',
]);
/** Notification types that mean the agent is blocked on the user. */
const NEEDS_YOU = new Set(['permission_prompt', 'elicitation_dialog', 'elicitation_url_dialog', 'agent_needs_input']);

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

export function parseEventLine(line: string): IdeAgentEvent | null {
  let o: any;
  try { o = JSON.parse(line); } catch { return null; }
  const sessionId = str(o?.sid);
  const event = str(o?.event);
  if (!sessionId || !event || !KNOWN.has(event)) return null;
  return {
    sessionId, event, ts: typeof o.ts === 'number' ? o.ts : Date.now(),
    ...(str(o.cid) ? { resumeId: o.cid } : {}),
    ...(str(o.tool) ? { toolName: o.tool } : {}),
    ...(str(o.tid) ? { toolUseId: o.tid } : {}),
    ...(str(o.nt) ? { notificationType: o.nt } : {}),
    ...(str(o.aid) ? { agentId: o.aid } : {}),
    ...(str(o.sk) ? { skillName: o.sk } : {}),
  };
}

export class EventsTail {
  private cursor = 0;
  private partial = '';
  private watcher: fs.FSWatcher | null = null;
  private timer: NodeJS.Timeout | null = null;
  private poll: NodeJS.Timeout | null = null;

  constructor(private readonly o: { path: string; onEvent(e: IdeAgentEvent): void }) {}

  /** Starts at the current end: lines written before the host started belong to sessions it didn't run. */
  start(): void {
    try { fs.closeSync(fs.openSync(this.o.path, 'a')); } catch { /* dir missing: watch fails below, poll covers it */ }
    try { this.cursor = fs.statSync(this.o.path).size; } catch { this.cursor = 0; }
    try { this.watcher = fs.watch(this.o.path, () => this.schedule()); } catch { /* fall back to the poll */ }
    // fs.watch can miss events on some filesystems; a slow poll is the safety net.
    this.poll = setInterval(() => this.schedule(), 1_000);
    this.poll.unref?.();
  }

  stop(): void {
    this.watcher?.close();
    this.watcher = null;
    if (this.timer) clearTimeout(this.timer);
    if (this.poll) clearInterval(this.poll);
    this.timer = this.poll = null;
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.drain(); }, 20);
  }

  private drain(): void {
    let size: number;
    try { size = fs.statSync(this.o.path).size; } catch { return; }
    if (size < this.cursor) { this.cursor = 0; this.partial = ''; }   // truncated or replaced
    if (size === this.cursor) return;
    const fd = fs.openSync(this.o.path, 'r');
    try {
      const buf = Buffer.alloc(size - this.cursor);
      fs.readSync(fd, buf, 0, buf.length, this.cursor);
      this.cursor = size;
      const text = this.partial + buf.toString('utf8');
      const lines = text.split('\n');
      this.partial = lines.pop() ?? '';
      for (const l of lines) {
        const e = parseEventLine(l);
        if (e) { try { this.o.onEvent(e); } catch { /* a bad listener must not stop the tail */ } }
      }
    } finally { fs.closeSync(fd); }
  }
}

interface Entry extends IdeSessionStatus { openToolUse: string | null; menu: boolean }
/** Notification types that put a menu on screen (typing into it would pick an option). */
const MENUS = new Set(['permission_prompt', 'elicitation_dialog', 'elicitation_url_dialog']);

export class StatusProjection {
  private readonly entries = new Map<string, Entry>();
  private readonly waiters = new Map<string, Array<() => void>>();

  private entry(id: string): Entry {
    let e = this.entries.get(id);
    if (!e) { e = { working: false, awaitingInput: false, tool: null, lastEventAt: 0, openToolUse: null, menu: false }; this.entries.set(id, e); }
    return e;
  }

  /** Folds one event in; returns the new status, or null when nothing a user would see changed. */
  apply(ev: IdeAgentEvent): IdeSessionStatus | null {
    const e = this.entry(ev.sessionId);
    const before = JSON.stringify(this.view(e));
    e.lastEventAt = ev.ts;
    const waiting = this.waiters.get(ev.sessionId);
    if (waiting) { this.waiters.delete(ev.sessionId); for (const w of waiting) w(); }
    e.menu = ev.event === 'Notification' && !!ev.notificationType && MENUS.has(ev.notificationType);
    switch (ev.event) {
      case 'UserPromptSubmit': e.working = true; e.awaitingInput = false; break;
      case 'PreToolUse': e.working = true; e.awaitingInput = false; e.tool = ev.toolName ?? null; e.openToolUse = ev.toolUseId ?? null; break;
      case 'PostToolUse':
        if (!ev.toolUseId || ev.toolUseId === e.openToolUse) { e.tool = null; e.openToolUse = null; }
        e.awaitingInput = false;
        break;
      case 'Notification':
        if (!ev.notificationType || NEEDS_YOU.has(ev.notificationType)) e.awaitingInput = true;
        else if (ev.notificationType === 'idle_prompt' || ev.notificationType === 'agent_completed') this.reset(e);
        break;
      case 'Stop': case 'SessionEnd': this.reset(e); break;
      case 'StopFailure': this.reset(e); e.awaitingInput = true; break;
      default: break;
    }
    const after = this.view(e);
    return JSON.stringify(after) === before ? null : after;
  }

  snapshot(sessionId: string): IdeSessionStatus { return this.view(this.entry(sessionId)); }
  all(): Record<string, IdeSessionStatus> {
    return Object.fromEntries([...this.entries].map(([id, e]) => [id, this.view(e)]));
  }
  clear(sessionId: string): void { this.entries.delete(sessionId); }

  /** True while the agent shows a permission or elicitation menu: nothing may be typed into it. */
  atMenu(sessionId: string): boolean { return this.entries.get(sessionId)?.menu ?? false; }

  /** Resolves on the session's next hook event, or after `timeoutMs`. */
  waitForEvent(sessionId: string, timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => { if (done) return; done = true; clearTimeout(timer); resolve(); };
      const timer = setTimeout(finish, timeoutMs);
      timer.unref?.();
      const list = this.waiters.get(sessionId);
      if (list) list.push(finish); else this.waiters.set(sessionId, [finish]);
    });
  }

  private reset(e: Entry): void { e.working = false; e.awaitingInput = false; e.tool = null; e.openToolUse = null; }
  private view(e: Entry): IdeSessionStatus {
    return { working: e.working, awaitingInput: e.awaitingInput, tool: e.tool, lastEventAt: e.lastEventAt };
  }
}
