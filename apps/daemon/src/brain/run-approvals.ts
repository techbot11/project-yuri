// apps/daemon/src/brain/run-approvals.ts
//
// A CLI brain's (Claude Code, agy) tool request, asked through its run's `approval_prompt`, becomes a
// card on the same permission_* channel as opencode's (ids `cperm_` / `aperm_`, routed after `aw-` and
// `yuri-` in handlePermissionReply). Allow once / Always / Reject; no answer in APPROVAL_TIMEOUT_MS →
// denied and the card `expired`. A reject also ends the run (interrupt), as a plain reject ends an
// opencode run.
//
// A routine run in allow mode skips the card only when its run's routine run id has a live grant —
// once, never "always", recorded on the grant and in Activity, as opencode's are (auto-approve.ts).
// Shell and sub-agent tools are NEVER auto-approved: an unattended shell inherits the agent's env, and a
// sub-agent runs with its own permissions. Generic over the agent: the lane names its shell and
// sub-agent tools.

import type { ActivityLog } from '../activity-log';
import { APPROVAL_TIMEOUT_MS } from '../approvals';
import { toolApprovalNeed } from '../connectors/claude-approval';
import type { ApprovalAnswer } from '../connectors/endpoint';
import { noteAutoApprovedPermission } from '../routines/auto-approve';
import type { RoutineGrants } from '../routines/grants';
import type { PermissionReply, PermissionRequest } from './permissions';
import type { BrainRun, BrainRuns } from './runs';
import type { JudgeOutcome } from '../specialists/judge';
import type { CardGrant } from '../specialists/card-grants';

/** How often an ask that came before its run reported a session looks again. */
const SESSION_POLL_MS = 250;

const DECLINED = 'The user declined.';
const TIMED_OUT = 'No answer on screen in time.';
const WITHDRAWN = 'The request was withdrawn.';

export interface RunApprovalsDeps {
  prefix: 'cperm_' | 'aperm_';
  runs: Pick<BrainRuns, 'byToken'>;
  grants: Pick<RoutineGrants, 'forRun'>;
  activity: Pick<ActivityLog, 'record'>;
  /** Ends the run (a reject ends it); called once per run. */
  interrupt(token: string): void;
  /** Remembers an "Always" for the agent; absent → cards offer no Always and it counts as once. */
  persistAlways?: (toolName: string, input: unknown) => void;
  shellTools: string[];
  subagentTools: string[];
  timeoutMs?: number;
  judge?: (run: BrainRun, toolName: string, input: unknown, real?: { cwd?: string; partial?: boolean }) => Promise<JudgeOutcome | null>;
  /** "Always" on a specialist's card: saved as that specialist's own grant (`specialists/card-grants.ts`). */
  rememberAlways?: (specialistId: string, grant: CardGrant) => void;
  hasWindow?: () => boolean;
  speakDeny?: (run: BrainRun, toolName: string, input: unknown) => void;
}

interface Pending {
  id: string;
  run: BrainRun;
  toolName: string;
  input: Record<string, unknown>;
  build: (sessionId: string) => PermissionRequest;
  /** Null while it waits for the run's session; then the card on screen. */
  card: PermissionRequest | null;
  /** A specialist's card: what "Always" on it saves. */
  grant?: CardGrant;
  done: (a: ApprovalAnswer, resolvedAs: string | null) => void;
}

export class RunApprovals {
  public onPermission: ((p: PermissionRequest) => void) | null = null;
  public onResolved: ((id: string, reply: string) => void) | null = null;

  private readonly pending = new Map<string, Pending>();
  /** Tokens already interrupted by a reject, so a second reject does not interrupt again. */
  private readonly interrupted = new Set<string>();
  private readonly timeoutMs: number;
  private readonly spokenDenies = new Set<string>();

  constructor(private readonly d: RunApprovalsDeps) {
    this.timeoutMs = d.timeoutMs ?? APPROVAL_TIMEOUT_MS;
  }

  /**
   * `judged`: what really runs, when that is not `input`. `input` is what the card shows; agy's card text is the
   * command plus "(in <folder>)", which is not a command anyone can check. `partial` = not the whole of it.
   */
  async ask(run: BrainRun, toolName: string, input: unknown, signal: AbortSignal, judged?: { input: unknown; cwd?: string; partial?: boolean }): Promise<ApprovalAnswer> {
    const args = (typeof input === 'object' && input !== null && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
    if (signal.aborted) return Promise.resolve({ allow: false, message: WITHDRAWN });
    if (!run.token || this.d.runs.byToken(run.token) !== run) return Promise.resolve({ allow: false, message: 'That run has ended.' });
    // A roll-up runs with no tools at all; should one ask anyway, nobody is shown it.
    if (run.kind === 'summary') return Promise.resolve({ allow: false, message: 'Summaries run without tools.' });

    const shell = this.d.shellTools.includes(toolName);
    const subagent = this.d.subagentTools.includes(toolName);
    const built = toolApprovalNeed(toolName, args, this.d.shellTools);
    if (!built.ok) return Promise.resolve({ allow: false, message: built.message });
    const need = built.need;
    let userPrefix = '';
    let grant: CardGrant | undefined;

    if (run.kind === 'job' && run.specialistId && this.d.judge) {
      // Routine grants retain their historical path; specialist asks are independently judged.
      const outcome = judged
        ? await this.d.judge(run, toolName, judged.input, { ...(judged.cwd ? { cwd: judged.cwd } : {}), ...(judged.partial ? { partial: true } : {}) })
        : await this.d.judge(run, toolName, input);
      if (outcome) {
        grant = outcome.grant;
        if (outcome.decision === 'allow') return { allow: true };
        if (outcome.decision === 'deny') {
          if (!this.spokenDenies.has(run.token)) {
            this.spokenDenies.add(run.token);
            try { this.d.speakDeny?.(run, toolName, input); } catch { /* speech must not affect the run */ }
          }
          return { allow: false, message: `Yuri declined: ${outcome.reason}` };
        }
        if (!this.d.hasWindow?.()) return { allow: false, message: `Yuri wasn't sure: ${outcome.reason}` };
        if (outcome.reasonType === 'brain_timeout' || outcome.reasonType === 'cap') userPrefix = `Yuri wasn't sure: ${outcome.reason}. `;
      }
    }

    if (!shell && !subagent && need.kind !== 'agent_shell' && run.kind === 'routine' && run.routineRunId) {
      const grant = this.d.grants.forRun(run.routineRunId);
      if (grant) {
        noteAutoApprovedPermission(grant, `${need.action}: ${need.target}`, (e) => this.d.activity.record(e));
        return Promise.resolve({ allow: true });
      }
    }

    const kind = shell ? 'bash' : subagent ? 'task' : need.kind === 'agent_write' ? 'edit' : toolName;
    const action = `${userPrefix}${subagent ? 'wants to start a sub-agent' : need.action}`;
    const id = `${this.d.prefix}${crypto.randomUUID()}`;
    // A specialist's "Always" is never saved to the agent (a rule in Yuri's --settings is loaded by every
    // specialist run, and Claude would then not ask at all). It is saved as that specialist's own grant, which
    // the judgment honours: the card offers exactly that, or no Always when there is nothing to remember.
    const always = run.specialistId ? (grant ? [grant.pattern] : []) : this.d.persistAlways ? [need.target] : [];
    const build = (sessionId: string): PermissionRequest => ({
      id, sessionId, directory: run.cwd, kind, patterns: [need.target], always, ...(run.specialistId ? { canAlways: !!grant } : {}),
      target: need.target, action, askedAt: Date.now(),
    });

    return new Promise<ApprovalAnswer>((resolve) => {
      let poll: ReturnType<typeof setInterval> | undefined;
      const onAbort = () => this.finish(id, { allow: false, message: WITHDRAWN }, 'expired');
      const timer = setTimeout(() => this.finish(id, { allow: false, message: TIMED_OUT }, 'expired'), this.timeoutMs);
      const entry: Pending = {
        id, run, toolName, input: args, build, card: null, ...(grant ? { grant } : {}),
        done: (a, resolvedAs) => {
          clearTimeout(timer);
          if (poll) clearInterval(poll);
          signal.removeEventListener('abort', onAbort);
          this.pending.delete(id);
          if (resolvedAs !== null && entry.card) this.emitResolved(id, resolvedAs);
          resolve(a);
        },
      };
      this.pending.set(id, entry);
      signal.addEventListener('abort', onAbort, { once: true });
      // The card names the agent's session (grouping, Open in terminal); an agent that reports it
      // only after starting is waited for, within the same timeout.
      if (run.sessionId) this.show(entry, run.sessionId);
      else {
        poll = setInterval(() => {
          if (!run.sessionId) return;
          clearInterval(poll);
          poll = undefined;
          this.show(entry, run.sessionId);
        }, SESSION_POLL_MS);
      }
    });
  }

  reply(id: string, reply: PermissionReply): { ok: boolean; error?: string } {
    const p = this.pending.get(id);
    if (!p || !p.card) return { ok: false, error: 'That request is no longer waiting.' };
    if (reply === 'reject') {
      this.finish(id, { allow: false, message: DECLINED }, 'reject');
      if (!this.interrupted.has(p.run.token)) {
        this.interrupted.add(p.run.token);
        try { this.d.interrupt(p.run.token); } catch (e) { console.error('[YURI:brain] interrupt after a reject failed:', e); }
      }
      return { ok: true };
    }
    let as: PermissionReply = 'once';
    if (reply === 'always' && p.run.specialistId) {
      if (p.grant) {
        try {
          this.d.rememberAlways?.(p.run.specialistId, p.grant);
          as = 'always';
        } catch (e) {
          console.error('[YURI:brain] "Always" for a specialist was not saved:', e);
        }
      }
    } else if (reply === 'always' && this.d.persistAlways) {
      try {
        this.d.persistAlways(p.toolName, p.input);
        as = 'always';
      } catch (e) {
        // Usually a rule that is not exact (answered once, by design); a failed write is noted in Activity by the lane.
        console.debug('[YURI:brain] "Always" not remembered:', (e as Error).message);
      }
    }
    // The input exactly as the user saw it: updatedInput is not sent back.
    this.finish(id, { allow: true }, as);
    return { ok: true };
  }

  /** The cards on screen (not the asks still waiting for a session), for the join snapshot. */
  list(): PermissionRequest[] {
    return [...this.pending.values()].flatMap((p) => (p.card ? [p.card] : []));
  }

  owns(id: string): boolean {
    return id.startsWith(this.d.prefix);
  }

  /** The run ended: everything it still waits on is denied, its cards expired. */
  expireRun(token: string): void {
    for (const p of [...this.pending.values()]) {
      if (p.run.token === token) this.finish(p.id, { allow: false, message: WITHDRAWN }, 'expired');
    }
    this.interrupted.delete(token);
    this.spokenDenies.delete(token);
  }

  private show(p: Pending, sessionId: string): void {
    if (!this.pending.has(p.id)) return;
    p.card = p.build(sessionId);
    try { this.onPermission?.(p.card); } catch (e) { console.error('[YURI:brain] onPermission failed:', e); }
  }

  private finish(id: string, a: ApprovalAnswer, resolvedAs: string | null): void {
    this.pending.get(id)?.done(a, resolvedAs);
  }

  private emitResolved(id: string, reply: string): void {
    try { this.onResolved?.(id, reply); } catch (e) { console.error('[YURI:brain] onResolved failed:', e); }
  }
}
