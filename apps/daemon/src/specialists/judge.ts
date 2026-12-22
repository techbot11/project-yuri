import { localDayKey, type DecisionRow, type DecisionValue, type ReasonType, type SpecialistDecisionStore } from '@yuri/memory-engine';
import type { BrainId } from '../brain/brain-choice';
import type { BrainRouter } from '../brain/brain-router';
import type { SpecialistService } from './service';
import { hardLine, normalizeRequest } from './hard-lines';
import { inspectUnsandboxedShell } from './plain-shell';
import { grantFor, hasGrant, type CardGrant } from './card-grants';
import { defaultRulesFor, folderGrant, guidanceFor, matchRule, projectScriptRules, rulesFor } from './rules';
import { judgePrompt, parseVerdict } from './judge-prompt';
import { redactGrants } from '../job-progress';

// The CLI brains' budget; the router gives opencode more (its first chunk takes 20–40 s).
export const JUDGE_RUN_CAP = 20, JUDGE_DAILY_CAP = 60, JUDGE_TIMEOUT_MS = 30_000;
/** `grant`: what "Always" on the card for this ask would save for the specialist (absent when it was allowed, or cannot be remembered). */
export interface JudgeOutcome { decision: DecisionValue; reasonType: ReasonType; reason: string; rowId: string; grant?: CardGrant }
export class SpecialistJudge {
  private byRun = new Map<string, number>(); private byDay = new Map<string, number>();
  constructor(private d: { store: SpecialistDecisionStore; brain: Pick<BrainRouter, 'judge'>; specialists: Pick<SpecialistService, 'get'>; home: string; realpath: (p: string) => string; readJson: (p: string) => unknown; shellJudgeable: (agent: BrainId) => boolean; broadcast: (row: DecisionRow) => void; now?: () => number; defaultsOff?: () => ReadonlySet<string>; /** Yuri's judge did not answer: why, for the Activity log. */ noteFailure?: (detail: string) => void }) {}
  async decide(run: { runId: string; specialistId: string; agent: BrainId; task: string; cwd: string; recentLog: string[]; headless?: boolean; shellJudgeable?: boolean; /** The caller could not give the whole command (opencode without the plugin's capture): it asks. */ partial?: boolean }, toolName: string, input: unknown): Promise<JudgeOutcome> {
    const spec = this.d.specialists.get(run.specialistId);
    if (!spec) return this.record(run, { kind: 'other', tool: toolName, target: toolName, paths: [], cwd: run.cwd }, 'user', 'headless', 'Specialist unavailable');
    const request = normalizeRequest(toolName, input, run.cwd, this.d.home);
    // What the user always allowed for this specialist from a card: that exact command, file or tool runs, a
    // dangerous one included (their call, made on the card). Never for a command Yuri was not given whole.
    const grant = run.partial ? null : grantFor(request);
    const offer = (outcome: JudgeOutcome): JudgeOutcome => (grant && outcome.decision !== 'allow' ? { ...outcome, grant } : outcome);
    if (grant && hasGrant(this.d.store.rules(), spec.id, grant)) return this.record(run, request, 'allow', 'verdict_rule', 'You always allow this for this specialist');
    const emit = (decision: DecisionValue, type: ReasonType, reason: string) =>
      offer(this.record(run, request, decision, run.headless && decision === 'user' && type !== 'hard_line' ? 'headless' : type, reason));
    const hit = hardLine(request, { folders: spec.folders, home: this.d.home }, this.d.realpath);
    if (hit) return emit('user', 'hard_line', hit.reason);
    // Shell with no sandbox under it (opencode, agy, Claude when its sandbox is unavailable) runs with the user's
    // full access. It asks every time unless the specialist's auto mode is on. Then the command must be plain and
    // stay in its folders (`plain-shell.ts`, the stand-in for the sandbox) before a rule or the model may allow it.
    const openShell = request.kind === 'shell' && !(run.shellJudgeable ?? this.d.shellJudgeable(run.agent));
    if (openShell && (!spec.autoMode || run.partial)) return emit('user', 'hard_line', 'commands ask you on this agent');
    const plain = openShell ? inspectUnsandboxedShell(request, { folders: spec.folders, home: this.d.home }, this.d.realpath) : null;
    if (plain && 'ask' in plain) return emit('user', 'hard_line', plain.ask);
    if (request.kind === 'subagent') return emit('user', 'hard_line', 'sub-agent requests ask you');
    if (folderGrant(request, spec, this.d.realpath)) return emit('allow', 'grant', 'Inside the specialist folders');
    // With no sandbox only the read-only list is free: a project script runs the project's code as the user, so
    // it goes to the model there (the user's own rule for it still counts).
    const level = openShell ? 'readonly' : spec.permission;
    const scripts = level === 'readonly' ? [] : projectScriptRules(run.cwd, this.d.readJson);
    const stored = this.d.store.rules();
    // Only the user's rules for every specialist or for this one; guidance goes to the judge, not the matcher.
    const rules = [...rulesFor(stored, spec.id), ...defaultRulesFor(level, this.d.defaultsOff?.() ?? new Set()).map((r: any) => ({ ...r, id: 'default', source: 'default', createdAt: 0 })), ...scripts.map((r: any) => ({ ...r, id: 'project', source: 'default', createdAt: 0 }))];
    if (plain && !plain.writes && plain.canonical === '') return emit('allow', 'rule', 'Only moves inside its folders');
    // The rules read an unsandboxed command's dequoted words (`sort "-o"` is `-o`); a redirect to a file is a
    // write no allow rule covers.
    const rule = !plain ? matchRule(request, rules)
      : plain.writes ? null : matchRule({ ...request, command: plain.canonical, target: plain.canonical }, rules);
    if (rule) return emit(rule.decision, rule.source === 'default' ? 'rule' : 'verdict_rule', `Matched ${rule.pattern}`);
    if (openShell && spec.permission === 'readonly') return emit('user', 'rule', 'Not on the safe list; a read-only specialist asks you');
    const now = this.d.now?.() ?? Date.now(), day = localDayKey(now);
    if ((this.byRun.get(run.runId) ?? 0) >= JUDGE_RUN_CAP || (this.byDay.get(day) ?? 0) >= JUDGE_DAILY_CAP) return emit('user', 'cap', 'Judgment limit reached');
    this.byRun.set(run.runId, (this.byRun.get(run.runId) ?? 0) + 1); this.byDay.set(day, (this.byDay.get(day) ?? 0) + 1);
    let failed = '';
    try {
      const result = await this.d.brain.judge(judgePrompt({ specialist: spec, task: run.task, request, recentLog: run.recentLog, guidance: guidanceFor(stored, spec.id), unsandboxed: openShell }), { specialistId: spec.id, runId: run.runId, timeoutMs: JUDGE_TIMEOUT_MS, onFail: (detail) => { failed = detail; } });
      if (!result) {
        if (failed) { try { this.d.noteFailure?.(failed); } catch { /* a note must not change the decision */ } }
        return emit('user', 'brain_timeout', failed ? `Yuri could not reach a judgment (${failed})` : 'Yuri could not reach a judgment');
      }
      const verdict = parseVerdict(result.text);
      return verdict ? offer(this.record(run, request, verdict.decision, 'brain', verdict.reason, result.costUsd)) : emit('user', 'brain_timeout', 'Yuri could not parse a judgment');
    } catch { return emit('user', 'brain_timeout', 'Yuri could not reach a judgment'); }
  }
  private record(run: { runId: string; specialistId: string }, request: { kind: any; target: string; tool?: string; paths?: string[]; cwd?: string }, decision: DecisionValue, reasonType: ReasonType, reason: string, costUsd: number | null = null): JudgeOutcome {
    const target = redactGrants(request.target.replace(/\s+/g, ' ').trim()).slice(0, 120);
    const row = this.d.store.record({ at: this.d.now?.() ?? Date.now(), runId: run.runId, specialistId: run.specialistId, kind: request.kind, target, decision, reasonType, reason: reason.slice(0, 300), costUsd });
    this.d.broadcast(row); return { decision, reasonType, reason, rowId: row.id };
  }
}
