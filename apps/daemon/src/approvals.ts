// apps/daemon/src/approvals.ts
//
// On-screen approval for Yuri's OWN risky actions — the same toasts opencode's
// approvals use (permission_request → Allow once / Always / Deny → permission_reply).
// Before this, a "sensitive" tool only logged a console line and relied on her
// remembering to ask out loud.
//
// What needs approval (approvalNeeded) is deliberately narrow, so the toast means
// something when it appears:
//   - write_file outside the user's project folders (and outside ~/.yuri);
//   - shell commands that destroy work or publish it (force-push, reset --hard,
//     clean -f, publish, …). The truly catastrophic ones (rm -rf, sudo, …) are
//     still refused outright by tools/shell.ts and never reach this point;
//   - a voice-made routine that may make changes on its own (create_routine with
//     allowChanges, update_routine turning it on or rewriting such a routine's
//     instruction). Something read aloud — an email, a web page — could otherwise
//     talk her into an unattended job that writes without asking. The Routines
//     form's own toggle is an explicit click and does not come through here.

import * as os from 'os';
import * as path from 'path';
import type { PermissionReply, PermissionRequest } from './brain/permissions';

export interface ApprovalNeed {
  /** Groups "Always": approving one force-push does not approve a file write. */
  kind: 'write_outside_projects' | 'destructive_shell' | 'connector_write' | 'routine_allow_changes' | 'specialist_rights' | 'agent_shell' | 'agent_write' | 'agent_tool' | 'over_budget' | 'harness_proposal' | 'self_change';
  action: string;
  target: string;
  /** What "Always" will allow, when that is not just `target` (shown on the button). */
  always?: string;
  /** Never remembered: "Always" counts as yes for this one request only. */
  once?: true;
  canAlways?: boolean;
}

export function specialistRightsNeed(
  name: string,
  folders: string[],
  widen: { edits?: boolean; connectors?: string[]; agent?: string; auto?: boolean } = { edits: true },
): ApprovalNeed {
  const n = name.replace(/\s+/g, ' ').trim().slice(0, 40) || 'unnamed';
  const f = folders.length ? folders.join(', ') : 'its workspace';
  const parts = [
    ...(widen.edits ? [`edit files in ${f}`] : []),
    ...(widen.connectors?.length ? [`use ${widen.connectors.join(', ')}`] : []),
    ...(widen.agent ? [`run on ${widen.agent}`] : []),
    ...(widen.auto ? ['run safe commands and let Yuri approve others without asking you'] : []),
  ];
  return {
    kind: 'specialist_rights',
    action: `wants to let ${n} ${parts.join(' and ')}`,
    target: `${n}: ${parts.join('; ')}`,
    once: true,
    canAlways: false,
  };
}

/** What approvalNeeded needs to know about an existing routine (update_routine). */
export interface RoutineLookup {
  (idOrName: string): { name: string; instruction: string; allowChanges: boolean } | undefined;
}

const ROUTINE_EXCERPT_MAX = 160;

function routineAllowNeed(name: string, instruction: string): ApprovalNeed {
  const flat = instruction.replace(/\s+/g, ' ').trim();
  const excerpt = flat.length <= ROUTINE_EXCERPT_MAX ? flat : `${flat.slice(0, ROUTINE_EXCERPT_MAX - 1).trimEnd()}…`;
  const n = name.replace(/\s+/g, ' ').trim().slice(0, 60) || 'unnamed';
  return {
    kind: 'routine_allow_changes',
    action: `wants to let routine "${n}" make changes on its own`,
    target: `Let routine "${n}" make changes on its own: ${excerpt}`,
    always: 'this request only (not remembered)',
    once: true,
  };
}

/** create_routine / update_routine calls that would leave a routine writing without asking. */
function routineApprovalNeeded(toolName: string, args: Record<string, unknown>, lookup?: RoutineLookup): ApprovalNeed | null {
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  // `=== true` matches what the tool saves: anything else is stored as false.
  if (toolName === 'create_routine') {
    return args.allowChanges === true ? routineAllowNeed(str(args.name), str(args.instruction)) : null;
  }
  const id = str(args.id).trim();
  if (!lookup) return args.allowChanges === true ? routineAllowNeed(str(args.name) || id, str(args.instruction)) : null;
  const cur = lookup(id);
  if (!cur) return null; // the update fails as not found
  const newInstruction = typeof args.instruction === 'string' && args.instruction.trim() ? args.instruction : undefined;
  const turningOn = args.allowChanges === true && !cur.allowChanges;
  // Only a boolean is a change (the tool treats null / "" as not given).
  const willAllow = typeof args.allowChanges === 'boolean' ? args.allowChanges : cur.allowChanges;
  const rewritingWriter = willAllow && cur.allowChanges && newInstruction !== undefined && newInstruction.trim() !== cur.instruction.trim();
  if (!turningOn && !rewritingWriter) return null;
  return routineAllowNeed(cur.name, newInstruction ?? cur.instruction);
}

/**
 * The toast for a connector write. Its "Always" is not per-target: the hub then makes the
 * tool free for EVERY consumer, permanently (until changed in Integrations), so the label
 * says exactly that. Pure.
 */
export function connectorApprovalNeed(a: { connector: string; tool: string; summary: string; once?: boolean }): ApprovalNeed {
  // The user's own agents ("(yours)") ask every time: no Always, so a click can never free a tool.
  if (a.once) return { kind: 'connector_write', action: `wants to use ${a.summary}`, target: a.summary, once: true };
  return {
    kind: 'connector_write',
    action: `wants to use ${a.summary}`,
    target: a.summary,
    always: `every ${a.connector} ${a.tool} call, by any agent`,
  };
}

/** Shell commands that lose work or publish it — each needs a yes on screen. */
const DESTRUCTIVE_SHELL: Array<[RegExp, string]> = [
  [/\bgit\s+push\b/i, 'wants to push to a remote'],
  [/\bgit\s+reset\b[^|;&]*--hard\b/i, 'wants to discard uncommitted changes (git reset --hard)'],
  [/\bgit\s+clean\b[^|;&]*\s-[a-z]*f/i, 'wants to delete untracked files (git clean)'],
  [/\bgit\s+(checkout|restore)\s+(--\s+)?\.(\s|$)/i, 'wants to discard local changes'],
  [/\bgit\s+branch\b[^|;&]*\s-D\b/, 'wants to force-delete a branch'],
  [/\bgit\s+stash\s+(drop|clear)\b/i, 'wants to delete stashed work'],
  [/\bfind\b[^|;&]*\s-delete\b/i, 'wants to delete files (find -delete)'],
  [/\b(npm|pnpm|yarn)\s+publish\b/i, 'wants to publish a package'],
];

function inside(p: string, dir: string): boolean {
  const rel = path.relative(path.resolve(dir), path.resolve(p));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Whether this tool call needs the user's on-screen yes, and how to ask. Pure. */
export function approvalNeeded(
  toolName: string,
  args: Record<string, unknown>,
  ctx: { projectDirs: string[]; home?: string; routine?: RoutineLookup },
): ApprovalNeed | null {
  if (toolName === 'create_routine' || toolName === 'update_routine') return routineApprovalNeeded(toolName, args, ctx.routine);
  if (toolName === 'write_file') {
    const target = typeof args.path === 'string' ? args.path : '';
    if (!target) return null; // the tool itself rejects it
    const home = ctx.home ?? os.homedir();
    const allowed = [...ctx.projectDirs, path.join(home, '.yuri')];
    if (allowed.some((d) => inside(target, d))) return null;
    return { kind: 'write_outside_projects', action: 'wants to write a file outside your project folders', target };
  }
  if (toolName === 'run_shell_command') {
    const cmd = typeof args.command === 'string' ? args.command : '';
    for (const [re, action] of DESTRUCTIVE_SHELL) {
      if (re.test(cmd)) return { kind: 'destructive_shell', action, target: cmd };
    }
  }
  return null;
}

/** A scheduled task runs unattended — nobody can approve it — so these are refused there. */
export function isDestructiveShell(cmd: string): boolean {
  return DESTRUCTIVE_SHELL.some(([re]) => re.test(cmd));
}

/** Unanswered approvals are denied after this — a tool call cannot wait forever. */
export const APPROVAL_TIMEOUT_MS = 2 * 60_000;

/**
 * With no window open nobody can see the toast, so a connector write is refused at
 * once instead of waiting out the timeout. Pure.
 */
export function noWindowReply(clients: number): 'reject' | null {
  return clients <= 0 ? 'reject' : null;
}

export type YuriApprovalRequest = PermissionRequest & { who: string };

interface Pending {
  request: YuriApprovalRequest;
  /** Null for a once-only need: its "Always" is not remembered. */
  key: string | null;
  resolve: (reply: PermissionReply) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Pending approvals for Yuri's own tool calls. Ids are prefixed so a reply can be
 * told apart from one meant for opencode. A broker may use a longer prefix (the
 * connector broker uses `yuri-conn-`); it must still start with PREFIX so owns()
 * routes the reply to Yuri's side.
 */
export class ApprovalBroker {
  static readonly PREFIX = 'yuri-';
  private pending = new Map<string, Pending>();
  /** "Always" answers, per session: kind + exact target. */
  private allowed = new Set<string>();

  constructor(
    private readonly timeoutMs = APPROVAL_TIMEOUT_MS,
    private readonly prefix = ApprovalBroker.PREFIX,
  ) {}

  static owns(id: string): boolean {
    return id.startsWith(ApprovalBroker.PREFIX);
  }

  isAllowed(need: ApprovalNeed): boolean {
    if (need.once) return false;
    return this.allowed.has(`${need.kind}\u0000${need.target}`);
  }

  /**
   * Open a request. `onOpen` publishes it (toast, notification); the promise settles on the answer.
   * An aborted `signal` (the asker went away) withdraws it as a reject; the caller tells the windows.
   */
  request(
    need: ApprovalNeed,
    onOpen: (req: YuriApprovalRequest) => void,
    who = 'Yuri',
    signal?: AbortSignal,
  ): Promise<PermissionReply> {
    if (signal?.aborted) return Promise.resolve('reject');
    const id = `${this.prefix}${crypto.randomUUID()}`;
    const key = need.once ? null : `${need.kind}\u0000${need.target}`;
    const request: YuriApprovalRequest = {
      id, sessionId: '', directory: '', kind: need.kind, patterns: [need.target], always: need.once ? [] : [need.always ?? need.target],
      target: need.target, action: need.action, askedAt: Date.now(), who,
    };
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.reply(id, 'reject'), this.timeoutMs);
      this.pending.set(id, { request, key, resolve, timer });
      signal?.addEventListener('abort', () => this.reply(id, 'reject'), { once: true });
      onOpen(request);
    });
  }

  /** Answer a request. False when the id is not a pending one of ours. */
  reply(id: string, reply: PermissionReply): boolean {
    const p = this.pending.get(id);
    if (!p) return false;
    clearTimeout(p.timer);
    this.pending.delete(id);
    if (reply === 'always' && p.key !== null) this.allowed.add(p.key);
    p.resolve(reply);
    return true;
  }

  list(): YuriApprovalRequest[] {
    return [...this.pending.values()].map((p) => p.request);
  }

  /** Session over: deny everything still waiting and forget "Always". */
  reset(): void {
    for (const id of [...this.pending.keys()]) this.reply(id, 'reject');
    this.allowed.clear();
  }
}

/**
 * A connector-write card with the session that made the call (her opencode `_meta` session) and,
 * when that session is one of her jobs, the job too — the same lookup `withJob` does for her
 * opencode permissions — so the card groups (main window AND notch) with that session's other
 * asks. Display only: neither is consulted for a decision.
 */
export function withCallerSession<T extends { sessionId: string }>(
  card: T,
  sessionId: string | undefined,
  jobs: ReadonlyArray<{ id: string; agent: string; task: string; sessionId?: string }>,
): T & { job?: { id: string; agent: string; task: string } } {
  if (!sessionId) return card;
  const job = jobs.find((j) => j.sessionId === sessionId);
  return { ...card, sessionId, ...(job ? { job: { id: job.id, agent: job.agent, task: job.task } } : {}) };
}
