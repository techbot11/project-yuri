// apps/daemon/src/brain/brain-router.ts
//
// The one brain every caller talks to (tool-agent, period roller, job manager, server). It walks
// the resolved `ai.brain` choices: picks the tier (tiers.ts), skips a brain for work it cannot do
// safely (capabilities), falls back across agents for thinks and roll-ups, runs a job on the first
// capable brain, and routes permission / form / session ids to the brain that owns them. It also
// keeps each run's live progress (BrainTasks). See docs/superpowers/specs/2026-10-25-pluggable-brain-design.md
// ("Routing", "Capabilities", "Model tiers", "Live progress").
//
// With no `ai.brain` there is one choice (opencode, smart tiers off): every think, summary and job
// is today's opencode run, with today's strings, Activity entries and spend rows.

import { randomUUID } from 'node:crypto';
import type { YuriConfig } from '@yuri/shared-types';
import { activityLog, describeError, type ActivityLog } from '../activity-log';
import { addUsage, type Usage } from '../spend/usage';
import type { SpendRecord } from '../spend/ledger';
import type { PermissionReply, PermissionRequest } from './permissions';
import type { YuriForm } from './forms';
import type { Worker } from './workers';
import type { ProfileName } from './permission-profiles';
import {
  BrainTimeout,
  BrainUnavailable,
  errorSessions,
  spokenFailure,
  UNREACHABLE_MSG,
  type Brain,
  type BrainCapabilities,
  type BrainModelOption,
  type BrainStage,
  type BrainStatus,
  type RunJobOptions,
  type SessionDigest,
  type StageEvent,
  type Tier,
} from './brain';
import { BRAIN_DEFAULTS, resolveBrainChoices, type BrainChoice, type BrainId, type ReasoningEffort, type TierModel } from './brain-choice';
import { describeTier, pickTier, tierModel, type Depth } from './tiers';
import { resolveThinkerModels } from './thinker-model';
import { opencodeBrain, type BrainModel, type ConsultOptions } from './opencode-brain';
import { opencodeAsBrain } from './opencode-adapter';
import { FakeBrain } from './fake-brain';
import { isE2E } from '../e2e-mode';
import { buildBrief, parseSpokenReply } from '../harness/brief';
import { isHarnessEnabled } from '../harness/harness-flag';
import { resolveOutcome } from '../harness/outcomes';
import { computeTierStats, decideTier, type PolicyDecision } from '../harness/policy';
import { runVerification } from '../harness/verify';
import { getHarnessDir, loadActiveHarness } from '../harness/harness-files';
import { matchSkills } from '../harness/skill-matcher';
import type { Skill } from '../harness/skills';
import type { HarnessBudgetConfig } from '@yuri/shared-types';
import type { HarnessStore } from '@yuri/memory-engine';
import { roleBlock } from '../specialists/run';

export type ConsultStatus = 'ok' | 'failed' | 'declined' | 'unavailable' | 'cancelled';

export interface ConsultResult {
  status: ConsultStatus;
  text: string;
  spoken: string;
  runId: string;
  briefBytes: number;
}

// ─── Live progress ──────────────────────────────────────────────────────────────────────────────

export type BrainTaskKind = 'think' | 'job' | 'routine' | 'bootstrap' | 'summary';

export interface BrainProgress {
  taskId: string;
  kind: BrainTaskKind;
  title: string;
  stage: BrainStage;
  detail?: string;
  agent: BrainId;
  model: string;
  tier: Tier;
  startedAt: number;
  updatedAt: number;
  log: Array<{ at: number; text: string }>;
  specialistId?: string;
  jobId?: string;
  sessionId?: string;
  needs?: 'approval' | 'question';
  toolUseCount?: number;
  tokens?: number;
  flagged?: boolean;
}

const LOG_LINES = 50;
const LOG_CHARS = 120;
const THROTTLE_MS = 250;
export const FINISHED_KEEP_MS = 10 * 60_000;
/** A specialist run with no new step for this long is stuck and is stopped, whatever its time limit — time spent
 *  waiting on the user (an approval card, a question) does not count. */
export const SPECIALIST_IDLE_MS = 10 * 60_000;
/** A routine run whose model has neither called a tool nor written a word this long after its session started
 *  is stuck (on 2026-10-31 a provider took 5.6 min to send one sentence and the brief ran out its 10 min). Nothing
 *  has happened yet, so it is stopped and run once more on the same model with the time it has left. */
export const ROUTINE_STALL_MS = 3 * 60_000;
/** Less time than this left on the run's cap → no retry, the stall is the failure. */
export const ROUTINE_RETRY_MIN_MS = 2 * 60_000;
const STALL_CHECK_MS = 15_000;
/** A judgment's budget on opencode (see `judge`). */
export const JUDGE_OPENCODE_TIMEOUT_MS = 60_000;
/** Stages that show a model did something (a stalled run never reaches one). */
const ACTED: ReadonlySet<BrainStage> = new Set(['using_tool', 'writing', 'waiting_approval', 'waiting_answer']);
const TERMINAL: ReadonlySet<BrainStage> = new Set(['done', 'failed', 'cancelled', 'blocked']);

/** One line, at most `n` chars (the ellipsis included). */
function clip(s: string, n = LOG_CHARS): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
}

/**
 * Every think / job / routine run / study / roll-up while it runs and for 10 minutes after: its
 * stage, model, and a short user-safe log. `onChange` is throttled to 4 calls a second.
 */
export class BrainTasks {
  private readonly tasks = new Map<string, BrainProgress & { endedAt?: number }>();
  private lastEmit = -Infinity;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly o: { onChange(tasks: BrainProgress[]): void; now?: () => number }) {}

  private now(): number {
    return this.o.now ? this.o.now() : Date.now();
  }

  begin(i: Omit<BrainProgress, 'taskId' | 'stage' | 'startedAt' | 'updatedAt' | 'log'> & { taskId?: string }): string {
    const taskId = i.taskId || `bt_${randomUUID().slice(0, 8)}`;
    const at = this.now();
    this.tasks.set(taskId, { ...i, title: clip(i.title, 80), taskId, stage: 'queued', startedAt: at, updatedAt: at, log: [] });
    this.changed();
    return taskId;
  }

  stage(taskId: string, e: StageEvent & { agent?: BrainId; model?: string; tier?: Tier }): void {
    const t = this.tasks.get(taskId);
    if (!t || t.endedAt !== undefined) return;
    const at = this.now();
    t.stage = e.stage;
    if (e.detail !== undefined) t.detail = clip(e.detail);
    else delete t.detail;
    if (e.agent) t.agent = e.agent;
    if (e.model !== undefined) t.model = e.model;
    if (e.tier) t.tier = e.tier;
    if (e.stage === 'using_tool') t.toolUseCount = (t.toolUseCount ?? 0) + 1;
    if (e.stage === 'waiting_approval') t.needs = 'approval';
    else if (e.stage === 'waiting_answer') t.needs = 'question';
    else delete t.needs;
    // A fallback's own line is its detail ("Claude was busy — trying opencode").
    const line = e.logLine ?? (e.stage === 'retrying' ? e.detail : undefined);
    if (line) {
      t.log.push({ at, text: clip(line) });
      if (t.log.length > LOG_LINES) t.log.splice(0, t.log.length - LOG_LINES);
    }
    t.updatedAt = at;
    this.changed();
  }

  meta(taskId: string, patch: Partial<Pick<BrainProgress, 'sessionId' | 'needs' | 'toolUseCount' | 'tokens'>>): void {
    const task = this.tasks.get(taskId);
    if (!task || task.endedAt !== undefined) return;
    Object.assign(task, patch);
    task.updatedAt = this.now();
    this.changed();
  }

  end(taskId: string, stage: 'done' | 'failed' | 'cancelled' | 'blocked', flagged?: boolean): void {
    const t = this.tasks.get(taskId);
    if (!t || t.endedAt !== undefined) return;
    const at = this.now();
    t.stage = stage;
    if (flagged !== undefined) t.flagged = flagged;
    delete t.detail;
    t.updatedAt = at;
    t.endedAt = at;
    this.changed();
    const drop = setTimeout(() => { if (this.prune()) this.changed(); }, FINISHED_KEEP_MS + 1);
    drop.unref?.();
  }

  reviewJob(jobId: string, stage: 'blocked' | 'done', flagged: boolean): void {
    const task = [...this.tasks.values()].find((item) => item.jobId === jobId);
    if (!task || task.endedAt === undefined) return;
    task.stage = stage; task.flagged = flagged; task.updatedAt = this.now(); this.changed();
  }

  list(): BrainProgress[] {
    this.prune();
    return [...this.tasks.values()].map(({ endedAt: _e, ...t }) => ({ ...t, log: [...t.log] }));
  }

  private prune(): boolean {
    const cutoff = this.now() - FINISHED_KEEP_MS;
    let dropped = false;
    for (const [id, t] of this.tasks) {
      if (t.endedAt !== undefined && t.endedAt <= cutoff) { this.tasks.delete(id); dropped = true; }
    }
    return dropped;
  }

  private changed(): void {
    if (this.timer) return;
    const wait = this.lastEmit + THROTTLE_MS - this.now();
    if (wait <= 0) { this.emit(); return; }
    this.timer = setTimeout(() => this.emit(), wait);
    this.timer.unref?.();
  }

  private emit(): void {
    this.timer = null;
    this.lastEmit = this.now();
    try { this.o.onChange(this.list()); } catch (e) { console.error('[YURI:brain] tasks onChange failed:', e); }
  }
}

// ─── Capabilities ───────────────────────────────────────────────────────────────────────────────

/** `job-readonly`: a job on the readonly profile or opencode's `plan` agent (it must not edit). */
export type WorkKind = 'think' | 'summary' | 'job' | 'job-readonly' | 'routine-allow' | 'routine' | 'bootstrap';

/** Read-only work in the user's folder: it must not be able to edit (R39). */
const READONLY_WORK: ReadonlySet<WorkKind> = new Set(['routine', 'bootstrap', 'job-readonly']);

/** Whether a brain may safely be given this kind of work (spec "Capabilities"). */
export function canRun(b: Brain, kind: WorkKind): boolean {
  return !skipWhy(b, kind);
}

/** Why a brain may not do this work, or null when it may. */
function skipWhy(b: Brain, kind: WorkKind): string | null {
  const c = b.capabilities;
  if (kind === 'summary') return c.toolFreeRuns ? null : 'no tool-free mode for roll-ups';
  if (READONLY_WORK.has(kind)) return c.enforcedReadonly ? null : "can't keep a read-only run from editing your files";
  if (kind === 'job' || kind === 'routine-allow') {
    if (c.approvals === 'none') return "can't send its approvals to your cards";
    // An allow-mode run's edits must land in its "Changes Yuri approved automatically" record.
    if (kind === 'routine-allow' && !c.auditedEdits) return "its edits can't be recorded for your review";
  }
  return null;
}

// ─── Router ─────────────────────────────────────────────────────────────────────────────────────

export interface RouterDeps {
  activity: ActivityLog;
  projectDirs(): string[];
  harnessStore?: HarnessStore;
  harnessDir?: string;
  /** Asks on screen before a job's check runs a project script (shell always asks). Absent ⇒ never run. */
  approveCheck?: (command: string, cwd: string) => Promise<boolean>;
}

export type RouterConsultOptions = ConsultOptions & {
  depth?: Depth;
  effort?: ReasoningEffort;
  origin?: string;
};

export type RouterJobOptions = Omit<RunJobOptions, 'kind'> & {
  depth?: Depth;
  effort?: ReasoningEffort;
  kind?: 'job' | 'routine' | 'bootstrap';
  /**
   * The brain, tier and model a job runs on (again on a step-down). `label` is the describeTier
   * text for the spend row, or null when routing is today's single opencode (labels unchanged).
   */
  onRoute?: (r: { agent: BrainId; label: string | null }) => void;
  onModel?: (model: string) => void;
  check?: string;
  /** What the run is called in the UI. The prompt can start with the project brief ("## Project context …"),
   *  whose first line once titled every run that had one. */
  title?: string;
  /** A routine run pinned to this brain (the routine's own choice): no ai.brain walk, no fallback.
   *  Separate from `agent`, which is the opencode agent NAME ('plan') every brain reads for its profile. */
  pinBrain?: BrainId;
  /** The model for a `pinBrain` run; without one the brain's deep tier model is used. */
  pinModel?: string;
};

const AGENT_NAME: Record<BrainId, string> = { opencode: 'opencode', claude: 'Claude', agy: 'Antigravity' };
const DEFAULT_CHOICE: BrainChoice = { agent: 'opencode', tiers: {} };
/** A brain's usual hard cap on one think attempt (opencode's active cap). */
const THINK_ACTIVE_CAP_MS = 240_000;
/** A whole think, fallbacks included, ends by t0 + max(timeout, active cap) + this (R21). */
const THINK_SLACK_MS = 90_000;
/** A cancelled think waits this long for its running attempt to settle before booking without it. */
const CANCEL_SETTLE_MS = 30_000;
/** Less than this left: no new attempt, the think ends as timed out. */
const MIN_ATTEMPT_MS = 15_000;
const errText = (err: unknown): string => (err as Error)?.message ?? String(err);
const specialistRefusal = (specialist: { name: string; agent: BrainId }, detail: string): string => {
  const label = specialist.agent === 'opencode' ? 'opencode' : specialist.agent === 'claude' ? 'Claude Code' : 'Antigravity';
  return `The ${specialist.name} runs on ${label}, which ${detail}`;
};

interface Candidate { brain: Brain; choice: BrainChoice }

export class BrainRouter {
  private readonly brains = new Map<BrainId, Brain>();
  private choices: BrainChoice[] = [DEFAULT_CHOICE];
  private smart = false;
  private harnessEnabled = false;
  private budget?: HarnessBudgetConfig;
  private statusListener: ((s: BrainStatus) => void) | null = null;
  /** Skip notes already in the Activity log (one per agent and kind of work, per process). */
  private readonly skipNoted = new Set<string>();
  /** Effort notes already in the Activity log (one per agent, model and effort, per process). */
  private readonly effortNoted = new Set<string>();
  readonly tasks: BrainTasks;
  /** Running thinks' abort controllers, and the job manager's id for each running job's task (Cancel). */
  private readonly thinkAborts = new Map<string, AbortController>();
  private readonly jobOfTask = new Map<string, string>();
  private readonly taskOfJob = new Map<string, string>();
  /** Live progress changed (throttled). The `brain_tasks` broadcast subscribes here (I2). */
  onTasksChange: ((tasks: BrainProgress[]) => void) | null = null;

  /** Every brain's handlers fan in to these (set once by the server). */
  onSpend: ((r: SpendRecord) => void) | null = null;
  onPermission: ((p: PermissionRequest) => void) | null = null;
  onPermissionResolved: ((id: string, reply: string) => void) | null = null;
  onForm: ((f: YuriForm) => void) | null = null;
  onFormResolved: ((id: string) => void) | null = null;

  constructor(private deps: RouterDeps) {
    this.tasks = new BrainTasks({ onChange: (t) => this.onTasksChange?.(t) });
  }

  /**
   * The Cancel button: aborts a running think, or cancels a running job through `cancelJob` (the job
   * manager's own path, which aborts the run and ends its task `cancelled`). False for an unknown,
   * finished or uncancellable (roll-up) task.
   */
  cancelTask(taskId: string, cancelJob: (jobId: string) => boolean): boolean {
    const t = this.tasks.list().find((x) => x.taskId === taskId);
    if (!t || TERMINAL.has(t.stage)) return false;
    const think = this.thinkAborts.get(taskId);
    if (think) { think.abort(); return true; }
    const jobId = this.jobOfTask.get(taskId);
    return jobId ? cancelJob(jobId) : false;
  }

  /** Where Yuri's project folders come from (a job there may reach the max tier). */
  setProjectDirs(fn: () => string[]): void {
    this.deps = { ...this.deps, projectDirs: fn };
  }

  register(b: Brain): void {
    this.brains.set(b.id, b);
    b.onSpend = (r) => this.onSpend?.(r);
    b.onPermission = (p) => this.onPermission?.(p);
    b.onPermissionResolved = (id, reply) => this.onPermissionResolved?.(id, reply);
    b.onForm = (f) => this.onForm?.(f);
    b.onFormResolved = (id) => this.onFormResolved?.(id);
    if (this.statusListener) b.setOnStatusChange(() => this.emitStatus());
  }

  /** An empty list means "today's opencode" (R11), never "no brain". */
  configure(r: { choices: BrainChoice[]; smartTiers: boolean; harness?: boolean; budget?: HarnessBudgetConfig }): void {
    this.choices = r.choices.length ? r.choices : [DEFAULT_CHOICE];
    this.smart = r.smartTiers;
    this.harnessEnabled = !!r.harness;
    this.budget = r.budget;
  }

  get isHarness(): boolean {
    return this.harnessEnabled;
  }

  setHarnessStore(store: HarnessStore): void {
    this.deps.harnessStore = store;
  }

  setCheckApprover(fn: (command: string, cwd: string) => Promise<boolean>): void {
    this.deps.approveCheck = fn;
  }

  /** Every registered brain, configured or not (Settings lists them all). */
  registered(): Brain[] {
    return [...this.brains.values()];
  }

  /**
   * Settings → Her brain: what every registered brain can run. A never-checked CLI brain only runs
   * its version check; `force` (the Refresh button) re-runs that check for one that is `failed`
   * (a fresh install or sign-in). A `failed` brain is not asked for models.
   */
  async agentsInfo(o: { force?: boolean } = {}): Promise<Array<{
    agent: BrainId
    status: { state: string; detail?: string }
    capabilities: BrainCapabilities
    models: BrainModelOption[]
    defaults: Partial<(typeof BRAIN_DEFAULTS)['claude']>
  }>> {
    return Promise.all(this.registered().map(async (b) => {
      if (b.id !== 'opencode') {
        const st = b.status.state;
        if (st === 'idle') await b.warm();
        else if (o.force && st === 'failed') await (b.recheck ? b.recheck() : b.warm());
      }
      const status = b.status;
      const models = status.state === 'failed' ? [] : ((await b.listModels().catch(() => null)) ?? []);
      return {
        agent: b.id,
        status: { state: status.state, ...('detail' in status && status.detail ? { detail: status.detail } : {}) },
        capabilities: b.capabilities,
        models,
        defaults: b.id === 'opencode' ? {} : BRAIN_DEFAULTS[b.id],
      };
    }));
  }

  brainFor(id: string): Brain | null {
    return this.brains.get(id as BrainId) ?? null;
  }

  /** Today's routing: one opencode choice, tiers off. Labels then stay exactly as they were. */
  private get plain(): boolean {
    return !this.smart && this.choices.length === 1 && this.choices[0].agent === 'opencode';
  }

  private get opencode(): Brain | null {
    return this.brains.get('opencode') ?? null;
  }

  // ── Status ──

  /** The primary brain's status (the first configured one that is registered). */
  get status(): BrainStatus {
    return this.statuses[0] ?? { state: 'idle', binary: null, agent: 'opencode' };
  }

  get statuses(): BrainStatus[] {
    const seen = new Set<BrainId>();
    const out: BrainStatus[] = [];
    for (const c of this.choices) {
      const b = this.brains.get(c.agent);
      if (!b || seen.has(b.id)) continue;
      seen.add(b.id);
      out.push(b.status);
    }
    if (!out.length && this.opencode) out.push(this.opencode.status);
    return out;
  }

  /** The status of the brain that would run this kind of work now (a failed one is passed over, as runJob does). */
  statusFor(kind: WorkKind): BrainStatus {
    return (this.candidates(kind, null).find((c) => c.brain.status.state !== 'failed')?.brain ?? this.opencode)?.status ?? this.status;
  }

  /** One listener for every brain's status changes; called with the primary's. */
  setOnStatusChange(fn: (s: BrainStatus) => void): void {
    const first = !this.statusListener;
    this.statusListener = fn;
    if (first) for (const b of this.brains.values()) b.setOnStatusChange(() => this.emitStatus());
  }

  private emitStatus(): void {
    try { this.statusListener?.(this.status); } catch (e) { console.error('[YURI:brain] status listener failed:', e); }
  }

  /** Never throws. */
  async warm(): Promise<void> {
    const ids = new Set(this.choices.map((c) => c.agent));
    await Promise.all([...this.brains.values()].filter((b) => ids.has(b.id)).map((b) => b.warm().catch(() => {})));
  }

  /**
   * Fills each CLI brain's model list before a window asks for it (`agy models` alone takes ~5 s, and
   * `thinker_models` waits for the slowest brain). opencode is left out: listing would start her server.
   * No model call — only each CLI's cached version check and its own model listing.
   */
  async prefetchModels(): Promise<void> {
    await Promise.all(this.registered().filter((b) => b.id !== 'opencode').map(async (b) => {
      try {
        if (b.status.state === 'idle') await b.warm();
        if (b.status.state !== 'failed') await b.listModels();
      } catch (e) {
        console.warn(`[YURI:brain] could not prefetch ${b.id} models:`, errText(e));
      }
    }));
  }

  async shutdown(): Promise<void> {
    await Promise.all([...this.brains.values()].map((b) => b.shutdown().catch((e) => console.warn('[YURI:brain] shutdown failed:', errText(e)))));
  }

  // ── Choosing ──

  /** The configured brains that may do this work, in order; skipped ones go in the trace (and Activity, once). */
  private candidates(kind: WorkKind, trace: string[] | null): Candidate[] {
    const out: Candidate[] = [];
    const seen = new Set<BrainId>();
    for (const choice of this.choices) {
      if (seen.has(choice.agent)) continue;
      seen.add(choice.agent);
      const b = this.brains.get(choice.agent);
      if (!b) {
        trace?.push(`${choice.agent} skipped: not set up`);
        continue;
      }
      const why = skipWhy(b, kind);
      if (why) {
        if (trace) {
          const line = `${choice.agent} skipped: ${why}`;
          trace.push(line);
          const key = `${choice.agent}:${kind}`;
          if (!this.skipNoted.has(key)) {
            this.skipNoted.add(key);
            this.deps.activity.record({ kind: kind === 'summary' || kind === 'think' ? 'think' : 'job', status: 'info', title: line });
          }
        }
        continue;
      }
      out.push({ brain: b, choice });
    }
    return out;
  }

  /** The candidates, with opencode as the implicit last resort when none of them can do it. */
  private plan(kind: WorkKind, trace: string[]): Candidate[] {
    const list = this.candidates(kind, trace);
    if (!list.length && this.opencode) {
      list.push({ brain: this.opencode, choice: this.choices.find((c) => c.agent === 'opencode') ?? DEFAULT_CHOICE });
    }
    return list;
  }

  /** The tier's model, noting once per run an effort this agent cannot take (R5). */
  private modelFor(choice: BrainChoice, tier: Tier, effort?: ReasoningEffort): { tier: Tier; model: TierModel } | null {
    const tm = tierModel(choice, tier, effort);
    if (tm && choice.agent === 'agy') {
      const asked = effort ?? choice.tiers[tm.tier]?.effort;
      const key = `${choice.agent}:${tm.model.model}:${asked}`;
      if (asked && asked !== 'default' && !this.effortNoted.has(key)) {
        this.effortNoted.add(key);
        this.deps.activity.record({ kind: 'think', status: 'info', title: `effort ${asked} isn't available for agy/${tm.model.model}` });
      }
    }
    return tm;
  }

  private stage(taskId: string, s: StageEvent): void {
    this.tasks.stage(taskId, s);
  }

  // ── Thinks ──

  /**
   * A think, spoken back. Never throws: a failure is today's sentence (spokenFailure). Tries each
   * brain in order; a quick think that fails once more on the same brain's deep model first, a max
   * think whose model is out steps down to deep. Spend is booked once, success or not.
   */
  async consult(task: string, context = '', opts: RouterConsultOptions = {}): Promise<string> {
    const res = await this.consultResult(task, context, opts);
    return res.spoken;
  }

  /**
   * Typed think result for the harness and caller (H1).
   * Returns status ('ok' | 'failed' | 'declined' | 'unavailable' | 'cancelled'), raw text,
   * spoken reply, runId (taskId), and briefBytes.
   */
  async consultResult(task: string, context = '', opts: RouterConsultOptions = {}): Promise<ConsultResult> {
    const isHarness = this.harnessEnabled;
    const timeoutMs = isHarness && this.budget?.timeoutMs ? Math.min(opts.timeoutMs ?? 90_000, this.budget.timeoutMs) : (opts.timeoutMs ?? 90_000);
    const legacyPrompt = context.trim()
      ? `${context.trim()}\n\n---\n\nUser request: ${task}\n\nAnswer directly and concisely. If this needs multi-step work, do the reasoning and give the final answer/result.`
      : task;
    // Today's routing ignores the voice model's depth and effort entirely (R22).
    const depth = this.plain ? undefined : opts.depth;
    const effort = this.plain ? undefined : opts.effort;
    const trace: string[] = [];
    const plan = this.plan('think', trace);
    const primaryAgent = plan[0]?.brain.id ?? 'opencode';

    let tier: Tier;
    let policyReason: string | undefined;
    let taskClass: string | undefined;

    if (isHarness) {
      const recentAttempts = this.deps.harnessStore ? this.deps.harnessStore.getRecentAttempts(200) : [];
      const stats = computeTierStats(recentAttempts);
      const policy = decideTier({
        kind: 'think',
        task,
        cwd: opts.cwd,
        projectDirs: this.deps.projectDirs(),
        smart: this.smart,
        depth,
        agent: primaryAgent,
        stats,
        budget: this.budget,
      });
      tier = policy.tier;
      policyReason = policy.policyReason;
      taskClass = policy.taskClass;
    } else {
      tier = pickTier({ kind: 'think', task, cwd: opts.cwd, projectDirs: this.deps.projectDirs(), smart: this.smart, ...(depth ? { depth } : {}) });
    }

    const t0 = Date.now();
    // One deadline for the whole think: fallbacks and escalations share it (R21).
    const attemptCap = Math.max(timeoutMs, THINK_ACTIVE_CAP_MS);
    const deadline = t0 + attemptCap + THINK_SLACK_MS;
    const taskId = this.tasks.begin({ kind: 'think', title: task.split('\n')[0], agent: plan[0]?.brain.id ?? 'opencode', model: '', tier });
    const abort = new AbortController();
    this.thinkAborts.set(taskId, abort);
    let lastBriefBytes = Buffer.byteLength(legacyPrompt, 'utf8');

    let matchedSkills: Skill[] = [];
    if (isHarness) {
      try {
        const bundle = loadActiveHarness(this.deps.harnessDir ?? getHarnessDir());
        matchedSkills = matchSkills(task, taskClass as any, bundle.skills, 2);
      } catch { /* ok */ }
    }
    const skillIds = matchedSkills.length ? matchedSkills.map((s) => `${s.name}@${s.version}`).join(',') : undefined;
    const skillBriefs = matchedSkills.map((s) => `${s.name}@${s.version}: ${s.description}\n${s.content.trim()}`);

    if (isHarness && this.deps.harnessStore) {
      this.deps.harnessStore.startRun({
        runId: taskId,
        kind: 'think',
        origin: opts.origin || 'think',
        taskSummary: clip(task, 120),
        taskClass,
        workspace: opts.cwd,
        profile: opts.profile ?? 'readonly',
        tier,
        briefBytes: lastBriefBytes,
        policyReason,
        skills: skillIds,
      });
    }
    const cancelErr = Object.assign(new Error('cancelled'), { name: 'AbortError' });
    const cancelled = new Promise<never>((_, reject) => {
      abort.signal.addEventListener('abort', () => reject(cancelErr), { once: true });
    });
    cancelled.catch(() => { /* observed through the race below */ });
    const tried: string[] = [];
    let usage: Usage | null = null;
    let usageAtLastAttempt: Usage | null = null;
    let refId: string | undefined;
    let spendAgent: BrainId = plan[0]?.brain.id ?? 'opencode';
    let lastLabel = '';
    let lastErr: unknown = new BrainUnavailable(UNREACHABLE_MSG);
    let attempts = 0;
    /** The attempt still running when Cancel won the race: its spend is booked when it settles. */
    let inFlight: { brain: Brain; sessions: Promise<string[]> } | null = null;

    const book = (b: Brain, sessions: string[]) => {
      if (!refId && sessions.length) refId = sessions[0];
      const u = b.takeUsage(sessions);
      if (u) usage = usage ? addUsage(usage, u) : u;
    };
    const facts = (promptLength = legacyPrompt.length) => ({
      models: tried.join(' → ') || '(none)',
      prompt: `${promptLength} chars (~${Math.round(promptLength / 4)} tokens)`,
      ...(isHarness ? { 'brief bytes': lastBriefBytes, 'policy reason': policyReason, 'task class': taskClass } : {}),
      timeout: `${timeoutMs / 1000}s`,
      duration: `${((Date.now() - t0) / 1000).toFixed(1)}s`,
      cwd: opts.cwd ?? '(think folder)',
      task: task.slice(0, 200),
    });
    const suffix = () => (this.plain ? '' : ` · ${lastLabel}`);

    try {
      walk: for (let i = 0; i < plan.length; i++) {
        const { brain: b, choice } = plan[i];
        let runTier: Tier = tier;
        for (;;) {
          const left = deadline - Date.now();
          if (left < MIN_ATTEMPT_MS) {
            trace.push(`out of time: ${Math.max(0, Math.round(left / 1000))}s left of the think's deadline`);
            lastErr = new BrainTimeout();
            break walk;
          }
          const tm = this.modelFor(choice, runTier, effort);
          if (!tm) {
            trace.push(`${b.id} skipped: no ${runTier} model`);
            continue walk;
          }
          lastLabel = describeTier(b.id, tm.tier, tm.model);
          tried.push(lastLabel);
          spendAgent = b.id;
          attempts++;
          this.tasks.stage(taskId, { stage: 'starting', agent: b.id, model: tm.model.model || 'default', tier: tm.tier });

          const attemptId = `att_${randomUUID().slice(0, 8)}`;
          const attemptStart = Date.now();
          const usageAtAttemptStart = usageAtLastAttempt ? { ...usageAtLastAttempt } : null;
          if (isHarness && this.deps.harnessStore) {
            this.deps.harnessStore.recordAttempt({
              attemptId,
              runId: taskId,
              agent: b.id,
              model: tm.model.model || 'default',
              effort: tm.model.effort ?? effort,
              tier: tm.tier,
              startedAt: attemptStart,
              status: 'running',
            });
          }

          // In harness mode: opencode's plugin brief hook carries standing context, prompt carries run brief.
          // Claude/agy keep their briefFor path but receive the same brief text with context.
          const thinkCost = this.budget?.thinkMaxCostUsd ?? this.budget?.maxCostUsd;
          const attemptPrompt = isHarness
            ? (b.id === 'opencode'
                ? buildBrief({ kind: 'think', task, workspace: opts.cwd, profile: opts.profile ?? 'readonly', budget: { timeoutMs, maxCostUsd: thinkCost }, skills: skillBriefs, tier: tm.tier })
                : buildBrief({ kind: 'think', task, workspace: opts.cwd, profile: opts.profile ?? 'readonly', context: context.trim(), budget: { timeoutMs, maxCostUsd: thinkCost }, skills: skillBriefs, tier: tm.tier }))
            : legacyPrompt;
          lastBriefBytes = Buffer.byteLength(attemptPrompt, 'utf8');

          let failure: unknown;
          try {
            const attempt = b.attemptThink({
              task, prompt: attemptPrompt, timeoutMs: Math.min(timeoutMs, left), ...(left < attemptCap ? { capMs: left } : {}),
              ...(opts.cwd ? { cwd: opts.cwd } : {}),
              profile: opts.profile ?? 'readonly', workers: opts.workers ?? [], model: tm.model, trace,
              onStage: (s) => this.stage(taskId, s),
              signal: abort.signal,
            });
            const sessions = attempt.then((o) => o.sessions, (e) => errorSessions(e));
            const out = await Promise.race([attempt, cancelled]).catch((err) => {
              if (err === cancelErr) inFlight = { brain: b, sessions };
              throw err;
            });
            book(b, out.sessions);
            if (out.text.trim() || tm.tier !== 'fast') {
              console.log(`[YURI:brain] think done in ${((Date.now() - t0) / 1000).toFixed(1)}s — ${lastLabel}, answer=${out.text.length} chars`);
              if (trace.some((l) => /failed|hung/.test(l))) {
                this.deps.activity.record({
                  kind: 'think', status: 'info', title: 'think · answered after fallback',
                  detail: trace.filter((l) => /failed|hung/.test(l)).length + ' model attempt(s) failed before one answered' + suffix(),
                  debug: { trace, facts: facts(attemptPrompt.length) },
                });
              }
              this.tasks.end(taskId, 'done');
              if (isHarness && this.deps.harnessStore) {
                const u = usage as Usage | null;
                const costUsd = typeof u?.costUsd === 'number'
                  ? u.costUsd - (typeof usageAtAttemptStart?.costUsd === 'number' ? usageAtAttemptStart.costUsd : 0)
                  : undefined;
                this.deps.harnessStore.finishAttempt(attemptId, 'ok', {
                  endedAt: Date.now(),
                  tokensIn: u ? u.tokensIn - (usageAtAttemptStart?.tokensIn ?? 0) : undefined,
                  tokensOut: u ? u.tokensOut - (usageAtAttemptStart?.tokensOut ?? 0) : undefined,
                  costUsd,
                  costState: costUsd !== undefined ? 'reported' : 'unavailable',
                });
                if (u) usageAtLastAttempt = { ...u };
                const outcomeRes = resolveOutcome({ status: 'ok' });
                this.deps.harnessStore.finishRun(taskId, outcomeRes.outcome, outcomeRes.source, 'completed');
              }
              const text = out.text;
              const spoken = isHarness ? parseSpokenReply(text).spoken : text;
              return { status: 'ok', text, spoken, runId: taskId, briefBytes: lastBriefBytes };
            }
            failure = new Error('empty answer');
          } catch (err) {
            if (err !== cancelErr) book(b, errorSessions(err));
            failure = err;
          }
          if (isHarness && this.deps.harnessStore) {
            const u = usage as Usage | null;
            const costUsd = typeof u?.costUsd === 'number'
              ? u.costUsd - (typeof usageAtAttemptStart?.costUsd === 'number' ? usageAtAttemptStart.costUsd : 0)
              : undefined;
            this.deps.harnessStore.finishAttempt(attemptId, abort.signal.aborted ? 'cancelled' : 'failed', {
              endedAt: Date.now(),
              errorType: failure instanceof BrainUnavailable ? 'brain_unavailable' : failure instanceof BrainTimeout ? 'timeout' : 'attempt_failed',
              fallbackReason: errText(failure).slice(0, 160),
              tokensIn: u ? u.tokensIn - (usageAtAttemptStart?.tokensIn ?? 0) : undefined,
              tokensOut: u ? u.tokensOut - (usageAtAttemptStart?.tokensOut ?? 0) : undefined,
              costUsd,
              costState: costUsd !== undefined ? 'reported' : 'unavailable',
            });
            if (u) usageAtLastAttempt = { ...u };
          }
          if (abort.signal.aborted) {
            if (isHarness && this.deps.harnessStore) {
              this.deps.harnessStore.finishRun(taskId, 'cancelled', 'user_cancelled', 'cancelled');
            }
            this.tasks.end(taskId, 'cancelled');
            return { status: 'cancelled', text: 'cancelled', spoken: 'Okay, I stopped thinking about that.', runId: taskId, briefBytes: lastBriefBytes };
          }
          lastErr = failure;
          const msg = errText(failure);
          // A quick think that failed, timed out or came back empty: once more on this brain's deep model.
          if (tm.tier === 'fast') {
            const deep = tierModel(choice, 'deep', effort);
            if (deep && deep.tier === 'deep') {
              const to = describeTier(b.id, 'deep', deep.model);
              trace.push(`${lastLabel} failed → ${to} (${msg.slice(0, 160)})`);
              this.stage(taskId, { stage: 'retrying', detail: `${lastLabel} failed — trying ${to}` });
              runTier = 'deep';
              continue;
            }
          }
          // A max model that is out (usage limit, not offered): the same brain's deep model.
          if (tm.tier === 'max' && failure instanceof BrainUnavailable && failure.modelUnavailable) {
            const deep = tierModel(choice, 'deep', effort);
            if (deep && deep.tier === 'deep') {
              const to = describeTier(b.id, 'deep', deep.model);
              trace.push(`${lastLabel} unavailable → ${to} (${msg.slice(0, 160)})`);
              this.stage(taskId, { stage: 'retrying', detail: `${lastLabel} unavailable — trying ${to}` });
              runTier = 'deep';
              continue;
            }
          }
          if (!(failure instanceof BrainUnavailable || failure instanceof BrainTimeout)) break walk;
          const next = plan[i + 1];
          if (next) {
            const nt = tierModel(next.choice, tier, effort);
            const to = nt ? describeTier(next.brain.id, nt.tier, nt.model) : next.brain.id;
            trace.push(`${lastLabel} failed → ${to} (${msg.slice(0, 160)})`);
            this.stage(taskId, { stage: 'retrying', detail: `${AGENT_NAME[b.id]} was busy — trying ${AGENT_NAME[next.brain.id]}` });
          }
          continue walk;
        }
      }

      const msg = errText(lastErr);
      // Today's unreachable think records nothing (the brain's own outage entry already did).
      const unreachableOnly = attempts <= 1 && lastErr instanceof BrainUnavailable && msg === UNREACHABLE_MSG;
      if (!unreachableOnly) {
        trace.push(`gave up: ${msg}`);
        this.deps.activity.record({
          kind: 'think', status: 'failed', title: 'think · failed',
          detail: `${msg === 'timeout' ? 'Timed out' : msg === 'provider-unavailable' ? 'Every model returned a provider error' : msg.slice(0, 120)} — ${task.slice(0, 80)}${suffix()}`,
          debug: { error: describeError(lastErr), trace, facts: facts() },
        });
        console.error('[YURI:brain] think failed:', msg);
      }
      if (isHarness && this.deps.harnessStore) {
        const isTimeout = lastErr instanceof BrainTimeout;
        const outcomeRes = resolveOutcome({
          status: lastErr instanceof BrainUnavailable ? 'unavailable' : 'failed',
          timedOut: isTimeout,
          errorText: msg,
        });
        this.deps.harnessStore.finishRun(taskId, outcomeRes.outcome, outcomeRes.source, 'failed');
      }
      this.tasks.end(taskId, 'failed');
      const status: ConsultStatus = lastErr instanceof BrainUnavailable ? 'unavailable' : 'failed';
      return { status, text: msg, spoken: spokenFailure(lastErr), runId: taskId, briefBytes: lastBriefBytes };
    } finally {
      this.thinkAborts.delete(taskId);
      const emit = (u: Usage | null) => {
        if (!u || !this.onSpend) return;
        try {
          this.onSpend({ source: 'think', agent: spendAgent, refId: refId ?? taskId, label: task.split('\n')[0] + suffix(), usage: u });
        } catch (e) { console.error('[YURI:brain] onSpend failed:', e); }
      };
      const late = inFlight as { brain: Brain; sessions: Promise<string[]> } | null;
      if (!late) emit(usage);
      else {
        // Cancelled mid-attempt: the brain stops its run, then its sessions are known. One row for
        // the whole think once it settles; if it never does, what earlier attempts spent is booked
        // after a grace period and the attempt books its own row should it settle later.
        let booked = false;
        const grace = setTimeout(() => { booked = true; emit(usage); }, CANCEL_SETTLE_MS);
        grace.unref?.();
        void late.sessions.then((sids) => {
          if (!booked) {
            booked = true;
            clearTimeout(grace);
            book(late.brain, sids);
            emit(usage);
            return;
          }
          if (!refId && sids.length) refId = sids[0];
          emit(late.brain.takeUsage(sids));
        });
      }
    }
  }

  // ── Roll-ups ──

  /** Tool-free, fast-tier judgment with the ordinary configured fallback order. */
  async judge(prompt: string, o: { specialistId?: string; runId: string; timeoutMs?: number; label?: string; /** Told why when no brain answered (null is returned): each brain tried and its error. */ onFail?: (detail: string) => void }): Promise<{ text: string; costUsd: number | null } | null> {
    const timeoutMs = o.timeoutMs ?? 20_000;
    const plan = this.plan('summary', []);
    const why: string[] = [];
    for (const { brain, choice } of plan) {
      if (!brain.judge || brain.id === 'agy') continue;
      const tm = this.modelFor(choice, 'fast');
      if (!tm) { why.push(`${brain.id}: no fast model is set`); continue; }
      try {
        // opencode v2 is silent for 20–40 s before a model's first chunk, so the CLI brains' budget would
        // time almost every judgment out and send it to the user's card.
        const budget = brain.id === 'opencode' ? Math.max(timeoutMs, JUDGE_OPENCODE_TIMEOUT_MS) : timeoutMs;
        const result = await brain.judge(prompt, { timeoutMs: budget, model: tm.model });
        const usage = result.usage ?? null;
        // Not every tool-free judgment is about a specialist (the weekly lesson tidy-up is Yuri's own).
        const record = { source: 'judge' as const, agent: brain.id, refId: o.runId, label: o.label ?? 'Yuri judgment', ...(o.specialistId ? { specialistId: o.specialistId } : {}), usage };
        this.onSpend?.(record);
        const costUsd = usage?.costUsd ?? null;
        return { text: result.text, costUsd };
      } catch (err) {
        // A brain that failed after spending (timed out, empty answer) attaches its usage: book it, then walk on.
        const usage = (err as { usage?: Usage } | null)?.usage;
        if (usage) this.onSpend?.({ source: 'judge', agent: brain.id, refId: o.runId, label: o.label ?? 'Yuri judgment', ...(o.specialistId ? { specialistId: o.specialistId } : {}), usage });
        // Never dropped: "Yuri could not judge" with no reason left a card nobody could explain.
        why.push(`${brain.id} (${tm.model}): ${errText(err).replace(/\s+/g, ' ').slice(0, 140)}`);
      }
    }
    try { o.onFail?.(why.join('; ') || 'no brain that can judge is set up'); } catch { /* a note must not fail the judgment */ }
    return null;
  }

  /**
   * Generate structured JSON output using the brain router's routing logic.
   * Uses the same fallback/routing as `consult`, but asks the model to return JSON
   * matching the provided schema, then parses and validates it.
   */
  async generateStructured<T = any>(opts: {
    task: string;
    context?: string;
    schema: Record<string, any>;
    temperature?: number;
    timeoutMs?: number;
    depth?: Depth;
    effort?: ReasoningEffort;
    cwd?: string;
    profile?: ProfileName;
  }): Promise<{ data: T | null; raw: string }> {
    const { task, context = '', schema, temperature = 0.2, timeoutMs = 90_000, depth, effort, cwd, profile } = opts;

    // Build a prompt that includes the schema as JSON output instructions
    const schemaDesc = JSON.stringify(schema, null, 2);
    const jsonPrompt = `${context.trim() ? context.trim() + '\n\n---\n\n' : ''}Task: ${task}\n\n` +
      `Respond ONLY with a valid JSON object matching this schema:\n${schemaDesc}\n\n` +
      `Do not include any explanation, markdown, or text outside the JSON object.`;

    const res = await this.consultResult(jsonPrompt, '', { timeoutMs, depth, effort, cwd, profile, origin: 'structured' });

    if (res.status !== 'ok' || !res.text.trim()) {
      return { data: null, raw: res.text };
    }

    try {
      const parsed = JSON.parse(res.text);
      // Basic validation: check required fields exist
      const required = schema.required as string[] | undefined;
      if (required) {
        for (const field of required) {
          if (!(field in parsed)) {
            console.error(`[brain] generateStructured: missing required field "${field}"`);
            return { data: null, raw: res.text };
          }
        }
      }
      return { data: parsed as T, raw: res.text };
    } catch (e) {
      console.error('[brain] generateStructured: failed to parse JSON:', e);
      return { data: null, raw: res.text };
    }
  }

  /**
   * A roll-up on the first brain that can run with no tools. Throws the last error (the roller
   * counts failures); a brain that is unavailable hands it to the next.
   */
  async summarise(text: string, maxChars: number, opts: { timeoutMs?: number } = {}): Promise<string> {
    const trace: string[] = [];
    const plan = this.plan('summary', trace);
    const tier = pickTier({ kind: 'summary', task: '', projectDirs: [], smart: this.smart });
    const taskId = this.tasks.begin({ kind: 'summary', title: 'Summary', agent: plan[0]?.brain.id ?? 'opencode', model: '', tier });
    let lastErr: unknown = new Error('No brain can write summaries right now');
    walk: for (let i = 0; i < plan.length; i++) {
      const { brain: b, choice } = plan[i];
      let runTier: Tier | null = tier;
      while (runTier) {
        const currentTier = runTier;
        runTier = null;
        const tm = this.modelFor(choice, currentTier);
        if (!tm) continue;
        const lastLabel = describeTier(b.id, tm.tier, tm.model);
        this.tasks.stage(taskId, { stage: 'starting', agent: b.id, model: tm.model.model || 'default', tier: tm.tier });
        try {
          const out = await b.summarise(text, maxChars, {
            ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
            model: tm.model,
            onStage: (s) => this.stage(taskId, s),
          });
          this.tasks.end(taskId, 'done');
          return out;
        } catch (err) {
          lastErr = err;
          const msg = errText(err);
          // A quick summary that failed or is unavailable: once more on this brain's deep model.
          if (tm.tier === 'fast') {
            const deep = tierModel(choice, 'deep');
            if (deep && deep.tier === 'deep') {
              const to = describeTier(b.id, 'deep', deep.model);
              trace.push(`${lastLabel} failed → ${to} (${msg.slice(0, 160)})`);
              this.stage(taskId, { stage: 'retrying', detail: `${lastLabel} failed — trying ${to}` });
              runTier = 'deep';
              continue;
            }
          }
          const next = plan[i + 1];
          if (!(err instanceof BrainUnavailable || msg === 'provider-unavailable' || msg === 'timeout') || !next) break walk;
          trace.push(`${lastLabel} failed → ${next.brain.id} (${msg.slice(0, 160)})`);
          this.stage(taskId, { stage: 'retrying', detail: `${AGENT_NAME[b.id]} was busy — trying ${AGENT_NAME[next.brain.id]}` });
          continue walk;
        }
      }
    }
    this.tasks.end(taskId, 'failed');
    throw lastErr;
  }

  // ── Jobs ──

  /**
   * A job on the first capable brain whose status is not failed (opencode when none is). No
   * fallback once it started: its side effects make a silent re-run unsafe. A max model that is
   * out before the run started steps down to deep on the same brain. Calls the brain's runJob
   * synchronously, so `onSession` and the call itself happen as they did on opencode.
   */
  runJob(task: string, cwd: string, opts: RouterJobOptions = {}): Promise<string> {
    const { depth: askedDepth, effort: askedEffort, kind: wanted, onRoute, onModel, onSession, onStage, title, pinBrain, pinModel, ...rest } = opts;
    // Today's routing ignores the voice model's depth and effort entirely (R22).
    const depth = this.plain ? undefined : askedDepth;
    const effort = opts.specialist?.effort ?? (this.plain ? undefined : askedEffort);
    const kind: 'job' | 'routine' | 'bootstrap' = wanted ?? (opts.routineRunId ? 'routine' : 'job');
    // Only a routine run is pinned by its own brain choice.
    const pinned = kind === 'routine' ? pinBrain : undefined;
    const profile = opts.specialist?.profile ?? opts.profile;
    const work: WorkKind = profile === 'routine-allow' ? 'routine-allow'
      : kind === 'job' && (profile === 'readonly' || opts.agent === 'plan') ? 'job-readonly'
      : kind;
    const trace: string[] = [];
    let pick: Candidate | null = null;
    if (opts.specialist) {
      const specialist = opts.specialist;
      const brain = this.registered().find((candidate) => candidate.id === specialist.agent);
      if (!brain) return Promise.reject(new Error(specialistRefusal(specialist, 'is unavailable')));
      if (brain.status.state === 'failed') {
        const detail = 'detail' in brain.status && brain.status.detail ? brain.status.detail : 'is unavailable';
        return Promise.reject(new Error(specialistRefusal(specialist, detail)));
      }
      if (specialist.profile === 'readonly' && !brain.capabilities.enforcedReadonly) {
        return Promise.reject(new Error(specialistRefusal(specialist, "can't keep a read-only run from editing your files")));
      }
      if (specialist.profile !== 'readonly' && brain.capabilities.approvals === 'none') {
        return Promise.reject(new Error(specialistRefusal(specialist, "can't send its approvals to your cards")));
      }
      pick = { brain, choice: this.choices.find((choice) => choice.agent === specialist.agent) ?? DEFAULT_CHOICE };
    } else if (opts.resumeSessionId) {
      const owner = this.ownerOf(opts.resumeSessionId);
      if (owner) pick = { brain: owner, choice: this.choices.find((c) => c.agent === owner.id) ?? DEFAULT_CHOICE };
    } else if (pinned) {
      // The routine's own brain: no ai.brain walk and no opencode last resort, so a refusal names it.
      const brain = this.registered().find((candidate) => candidate.id === pinned);
      const name = AGENT_NAME[pinned];
      if (!brain) return Promise.reject(new Error(`This routine runs on ${name}, which isn't set up.`));
      if (brain.status.state === 'failed') {
        const detail = 'detail' in brain.status && brain.status.detail ? brain.status.detail : 'is unavailable';
        return Promise.reject(new Error(`This routine runs on ${name}, which ${detail}.`));
      }
      const why = skipWhy(brain, work);
      if (why) return Promise.reject(new Error(`This routine runs on ${name}, which ${why}.`));
      // Its tiers from ai.brain when it is configured there, else the agent's own defaults.
      const choice = this.choices.find((c) => c.agent === pinned)
        ?? (pinned === 'opencode' ? DEFAULT_CHOICE : { agent: pinned, tiers: BRAIN_DEFAULTS[pinned] });
      pick = { brain, choice };
    } else {
      pick = this.candidates(work, trace).find((c) => c.brain.status.state !== 'failed') ?? null;
      if (!pick && this.opencode) pick = { brain: this.opencode, choice: this.choices.find((c) => c.agent === 'opencode') ?? DEFAULT_CHOICE };
    }
    if (!pick) return Promise.reject(new Error('No brain can run this job right now.'));
    const { brain: b, choice } = pick;

    let tier: Tier;
    let policyReason: string | undefined;
    let taskClass: string | undefined;

    if (opts.specialist) {
      tier = 'deep';
    } else if (this.harnessEnabled) {
      const recentAttempts = this.deps.harnessStore ? this.deps.harnessStore.getRecentAttempts(200) : [];
      const stats = computeTierStats(recentAttempts);
      const policy = decideTier({
        kind,
        task,
        cwd,
        projectDirs: this.deps.projectDirs(),
        smart: this.smart,
        depth,
        agent: b.id,
        stats,
        budget: this.budget,
      });
      tier = policy.tier;
      policyReason = policy.policyReason;
      taskClass = policy.taskClass;
    } else {
      tier = pickTier({ kind, task, cwd, projectDirs: this.deps.projectDirs(), smart: this.smart, ...(depth ? { depth } : {}) });
    }

    const first = pinned && pinModel
      ? { tier: 'deep' as Tier, model: { model: pinModel } }
      : pinned
        ? this.modelFor(choice, 'deep', effort) ?? { tier: 'deep' as Tier, model: { model: '' } }
        : opts.specialist
          ? { tier: 'deep' as Tier, model: { model: opts.specialist.model, effort: opts.specialist.effort } }
          : this.modelFor(choice, tier, effort) ?? { tier: 'deep' as Tier, model: { model: '' } };
    const taskId = this.tasks.begin({
      kind, title: (title?.trim() || task).split('\n')[0], agent: b.id, model: first.model.model || 'default', tier: first.tier,
      ...(opts.specialist ? { specialistId: opts.specialist.id } : {}),
      ...(opts.jobId ? { jobId: opts.jobId } : {}),
    });
    let started = false;
    if (opts.jobId) {
      this.jobOfTask.set(taskId, opts.jobId);
      this.taskOfJob.set(opts.jobId, taskId);
    }

    const isHarness = this.harnessEnabled;
    let matchedSkills: Skill[] = [];
    if (isHarness) {
      try {
        const bundle = loadActiveHarness(this.deps.harnessDir ?? getHarnessDir());
        matchedSkills = matchSkills(task, taskClass as any, bundle.skills, 2);
      } catch { /* ok */ }
    }
    const skillIds = matchedSkills.length ? matchedSkills.map((s) => `${s.name}@${s.version}`).join(',') : undefined;
    const skillBriefs = matchedSkills.map((s) => `${s.name}@${s.version}: ${s.description}\n${s.content.trim()}`);

    const basePrompt = isHarness
      ? buildBrief({
          kind: 'job',
          task,
          workspace: cwd,
          profile,
          check: opts.check,
          skills: skillBriefs,
          tier: 'deep',
        })
      : task;
    const jobPrompt = opts.specialist ? `${roleBlock(opts.specialist)}\n\n${basePrompt}` : basePrompt;
    const briefBytes = Buffer.byteLength(jobPrompt, 'utf8');

    if (isHarness && this.deps.harnessStore) {
      this.deps.harnessStore.startRun({
        runId: taskId,
        kind,
        origin: opts.jobId ? `job:${opts.jobId}` : 'job',
        taskSummary: clip(task, 120),
        taskClass,
        workspace: cwd,
        profile: opts.profile,
        tier: first.tier,
        policyReason,
        briefBytes,
        skills: skillIds,
      });
    }

    let verificationPassed = false;
    let verificationFailed = false;

    // Routine and specialist runs are watched for a silent model (ROUTINE_STALL_MS); a resumed one already acted,
    // so is not. A specialist counts as working once its model starts a step: a deep-effort model may reason
    // quietly for minutes, and its 10-min idle check still covers that. On 2026-10-31 a specialist's model sent
    // nothing at all for minutes and the run sat in "Starting" until the idle check.
    const watchStall = (kind === 'routine' || !!opts.specialist) && !opts.resumeSessionId;
    const capMs = rest.timeoutMs ?? opts.specialist?.timeLimitMs;
    const deadline = capMs !== undefined ? Date.now() + capMs : null;
    const stallMin = Math.round(ROUTINE_STALL_MS / 60_000);
    class Stalled extends Error {}

    const run = (tm: { tier: Tier; model: TierModel }, timeoutMs?: number): Promise<string> => {
      const attemptId = `att_${randomUUID().slice(0, 8)}`;
      if (isHarness && this.deps.harnessStore) {
        this.deps.harnessStore.recordAttempt({
          attemptId,
          runId: taskId,
          agent: b.id,
          model: tm.model.model || 'default',
          effort: tm.model.effort ?? effort,
          tier: tm.tier,
          startedAt: Date.now(),
          status: 'running',
        });
      }
      try { onRoute?.({ agent: b.id, label: this.plain ? null : describeTier(b.id, tm.tier, tm.model) }); } catch (e) { console.error('[YURI:brain] onRoute failed:', e); }
      try { onModel?.(tm.model.model); } catch (e) { console.error('[YURI:brain] onModel failed:', e); }
      this.tasks.stage(taskId, { stage: 'starting', agent: b.id, model: tm.model.model || 'default', tier: tm.tier });
      // A specialist run: its time limit is the hard cap, and a watcher stops it once no step has come for
      // SPECIALIST_IDLE_MS (a busy run on a slow model keeps going; a stuck one ends early).
      // A routine run: a watcher stops it once ROUTINE_STALL_MS pass after its session started with the model
      // neither calling a tool nor writing (its own 'thinking' step does not count).
      const idle = opts.specialist || watchStall ? new AbortController() : null;
      let stalled = false;
      let silent = false;
      let sessionAt: number | null = null;
      let acted = false;
      if (idle && rest.signal) {
        if (rest.signal.aborted) idle.abort();
        else rest.signal.addEventListener('abort', () => idle.abort(), { once: true });
      }
      const watch = idle ? setInterval(() => {
        if (watchStall && !acted && sessionAt !== null && Date.now() - sessionAt > ROUTINE_STALL_MS) {
          silent = true; idle.abort(); return;
        }
        if (!opts.specialist) return;
        const t = this.tasks.list().find((x) => x.taskId === taskId);
        // Waiting on the user, or inside one long tool (a test suite can run quietly for many minutes), is not
        // being stuck: the specialist's time limit still caps both.
        if (!t || t.needs || t.stage === 'waiting_approval' || t.stage === 'waiting_answer' || t.stage === 'using_tool') return;
        if (Date.now() - t.updatedAt > SPECIALIST_IDLE_MS) { stalled = true; idle.abort(); }
      }, STALL_CHECK_MS) : null;
      watch?.unref?.();
      const jobOpts: RunJobOptions & { model: TierModel } = {
        ...rest,
        ...(opts.specialist && rest.timeoutMs === undefined ? { timeoutMs: opts.specialist.timeLimitMs } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(idle ? { signal: idle.signal } : {}),
        ...(kind === 'bootstrap' ? { kind: 'bootstrap' as const } : wanted === 'job' ? { kind: 'job' as const } : {}),
        ...(profile ? { profile } : {}),
        model: tm.model,
        onSession: (sid) => {
          started = true;
          sessionAt = Date.now();
          const linkedTaskId = this.taskOfJob.get(opts.jobId ?? '') ?? taskId;
          this.tasks.meta(linkedTaskId, { sessionId: sid });
          onSession?.(sid);
        },
        onStage: (s) => {
          if (ACTED.has(s.stage) || (opts.specialist && s.stage === 'thinking')) acted = true;
          this.stage(taskId, s);
          try { onStage?.(s); } catch (e) { console.error('[YURI:brain] onStage failed:', e); }
        },
      };
      return b.runJob(jobPrompt, cwd, jobOpts)
        .finally(() => { if (watch) clearInterval(watch); })
        .catch((err) => {
          // The brain saw an abort; say why, so the job reads "stopped: no progress", not "cancelled".
          if (stalled) throw new Error(`stopped: no new step for ${Math.round(SPECIALIST_IDLE_MS / 60_000)} min`);
          if (silent && !rest.signal?.aborted) throw new Stalled(`stopped: the model sent nothing in ${stallMin} min`);
          throw err;
        })
        .then(
          async (res) => {
            if (isHarness) {
              if (opts.check) {
                const vResult = await runVerification(
                  { check: opts.check, cwd, profile },
                  { approve: this.deps.approveCheck },
                );
                if (this.deps.harnessStore) {
                  this.deps.harnessStore.recordFeedback({
                    runId: taskId,
                    label: vResult.status === 'passed' ? 'verified_success' : vResult.status === 'failed' ? 'failed' : 'unverified',
                    source: 'verifier',
                    confidence: vResult.status === 'passed' ? 1.0 : vResult.status === 'failed' ? 0.0 : 0.5,
                    at: Date.now(),
                  });
                }
                if (vResult.status === 'passed') {
                  verificationPassed = true;
                } else if (vResult.status === 'failed') {
                  // The job ran and may have changed files: never re-run it (no mid-job fallback,
                  // CLAUDE.md). Its result stands, the run is recorded as failed, and the note says why.
                  verificationFailed = true;
                  res = `${res}\n\nCheck "${vResult.checkCommand ?? opts.check}" failed: ${vResult.reason ?? 'it did not pass'}.`;
                }
              }
              if (this.deps.harnessStore) {
                this.deps.harnessStore.finishAttempt(attemptId, 'ok', { endedAt: Date.now(), costState: 'unavailable' });
              }
            }
            return res;
          },
          (err) => {
            if (isHarness && this.deps.harnessStore) {
              const isAborted = (err as Error)?.name === 'AbortError' || (err as Error)?.name === 'JobDeclined';
              this.deps.harnessStore.finishAttempt(attemptId, isAborted ? 'cancelled' : 'failed', {
                endedAt: Date.now(),
                errorType: errText(err).slice(0, 160),
                costState: 'unavailable',
              });
            }
            throw err;
          },
        );
    };

    return run(first)
      .catch((err) => {
        if (err instanceof Stalled) {
          // Nothing ran (no tool, no text), so a second try cannot repeat a side effect. Once, inside the cap.
          const left = deadline === null ? undefined : deadline - Date.now();
          if (left !== undefined && left < ROUTINE_RETRY_MIN_MS) throw new Error(err.message);
          this.stage(taskId, { stage: 'retrying', detail: `No reply from the model in ${stallMin} min — trying again` });
          return run(first, left).catch((again) => { throw again instanceof Stalled ? new Error(again.message) : again; });
        }
        if (!opts.specialist && !started && first.tier === 'max' && err instanceof BrainUnavailable && err.modelUnavailable) {
          const deep = tierModel(choice, 'deep', effort);
          if (deep && deep.tier === 'deep') {
            const from = describeTier(b.id, first.tier, first.model);
            this.stage(taskId, { stage: 'retrying', detail: `${from} unavailable — trying ${describeTier(b.id, 'deep', deep.model)}` });
            return run(deep);
          }
        }
        throw err;
      })
      .then(
        (text) => {
          if (isHarness && this.deps.harnessStore) {
            const outcomeRes = resolveOutcome({
              status: 'ok',
              ...(verificationPassed ? { verified: true } : {}),
              ...(verificationFailed ? { verifierFailed: true } : {}),
            });
            this.deps.harnessStore.finishRun(taskId, outcomeRes.outcome, outcomeRes.source, 'completed');
          }
          this.jobOfTask.delete(taskId);
          if (opts.jobId) this.taskOfJob.delete(opts.jobId);
          this.tasks.end(taskId, 'done');
          return text;
        },
        (err) => {
          this.jobOfTask.delete(taskId);
          if (opts.jobId) this.taskOfJob.delete(opts.jobId);
          const name = (err as Error)?.name;
          const isCancelled = name === 'AbortError' || name === 'JobDeclined';
          if (isHarness && this.deps.harnessStore) {
            const outcomeRes = resolveOutcome({
              status: isCancelled ? 'cancelled' : 'failed',
              errorText: errText(err),
            });
            this.deps.harnessStore.finishRun(taskId, outcomeRes.outcome, outcomeRes.source, isCancelled ? 'cancelled' : 'failed');
          }
          this.tasks.end(taskId, isCancelled ? 'cancelled' : 'failed');
          throw err;
        },
      );
  }

  // ── Ids: the brain that owns them (opencode for any id no other brain claims) ──

  private owner(test: (b: Brain) => boolean): Brain | null {
    for (const b of this.brains.values()) {
      if (b.id === 'opencode') continue;
      try { if (test(b)) return b; } catch { /* not this one */ }
    }
    return this.opencode;
  }

  /** The brain a session belongs to. */
  ownerOf(sessionId: string): Brain | null {
    return this.owner((b) => b.ownsSession(sessionId));
  }

  ownsSession(id: string): boolean {
    return [...this.brains.values()].some((b) => { try { return b.ownsSession(id); } catch { return false; } });
  }

  ownsPermission(id: string): boolean {
    return [...this.brains.values()].some((b) => { try { return b.ownsPermission(id); } catch { return false; } });
  }

  ownsForm(id: string): boolean {
    return [...this.brains.values()].some((b) => { try { return b.ownsForm(id); } catch { return false; } });
  }

  /** What these sessions cost, summed over the brains that own them; null when nothing was seen. */
  takeUsage(ids: string[]): Usage | null {
    const byBrain = new Map<Brain, string[]>();
    for (const id of ids) {
      const b = this.ownerOf(id);
      if (!b) continue;
      byBrain.set(b, [...(byBrain.get(b) ?? []), id]);
    }
    let total: Usage | null = null;
    for (const [b, sids] of byBrain) {
      const u = b.takeUsage(sids);
      if (u) total = total ? addUsage(total, u) : u;
    }
    return total;
  }

  reopenUsage(id: string): void {
    this.ownerOf(id)?.reopenUsage(id);
  }

  listPermissions(): PermissionRequest[] {
    return [...this.brains.values()].flatMap((b) => b.listPermissions());
  }

  replyPermission(id: string, reply: PermissionReply): Promise<{ ok: boolean; error?: string }> {
    const b = this.owner((x) => x.ownsPermission(id));
    return b ? b.replyPermission(id, reply) : Promise.resolve({ ok: false, error: 'No brain owns this request' });
  }

  listForms(): YuriForm[] {
    return [...this.brains.values()].flatMap((b) => b.listForms());
  }

  /** The brain that asked this form (raw or `yuri-form-` id); opencode for any id no other brain claims. */
  formOwner(id: string): BrainId {
    return this.owner((x) => x.ownsForm(id))?.id ?? 'opencode';
  }

  replyForm(id: string, answers: Record<string, unknown>): Promise<boolean> {
    const b = this.owner((x) => x.ownsForm(id));
    return b ? b.replyForm(id, answers) : Promise.resolve(false);
  }

  sessionInfo(sid: string): Promise<{ directory?: string; title?: string } | null> {
    return this.ownerOf(sid)?.sessionInfo(sid) ?? Promise.resolve(null);
  }

  sessionKind(sid: string): Promise<string | undefined> {
    return this.ownerOf(sid)?.sessionKind(sid) ?? Promise.resolve(undefined);
  }

  sessionWorkers(sid: string): Promise<Worker[]> {
    return this.ownerOf(sid)?.sessionWorkers(sid) ?? Promise.resolve([]);
  }

  digestSession(sid: string, dir: string): Promise<SessionDigest | null> {
    return this.ownerOf(sid)?.digestSession(sid, dir) ?? Promise.resolve(null);
  }

  openInTerminalCommand(sid: string, dir: string): Promise<{ command: string; env: Record<string, string> } | null> {
    return this.ownerOf(sid)?.openInTerminalCommand(sid, dir) ?? Promise.resolve(null);
  }
}

// ─── Config ─────────────────────────────────────────────────────────────────────────────────────

/** `provider/model[#variant]` → the pair opencode's chain uses. */
function pairOf(model: string): BrainModel | null {
  const ref = model.split('#', 1)[0];
  const slash = ref.indexOf('/');
  if (slash <= 0 || slash === ref.length - 1) return null;
  return { providerID: ref.slice(0, slash), modelID: ref.slice(slash + 1) };
}

/**
 * opencode's own model chain (R1): the opencode choice's deep model, else `ai.thinker`, with the
 * thinker's same-provider fallbacks. Without `ai.brain` this is exactly resolveThinkerModels.
 */
export function opencodeChain(choice: BrainChoice | undefined, thinker: BrainModel[]): [BrainModel | undefined, BrainModel[]] {
  const deep = choice?.tiers.deep?.model ? pairOf(choice.tiers.deep.model) : null;
  const pin = thinker[0];
  if (!deep || (pin && pin.providerID === deep.providerID && pin.modelID === deep.modelID)) return [pin, thinker.slice(1)];
  return [deep, thinker.slice(1).filter((m) => m.providerID === deep.providerID)];
}

export const brain = new BrainRouter({ activity: activityLog, projectDirs: () => [] });
// The e2e suite's scripted brain stands in for opencode in test mode (e2e-mode.ts): no model, no download.
brain.register(typeof __YURI_E2E_BUILD__ !== 'undefined' && __YURI_E2E_BUILD__ && isE2E() ? new FakeBrain() : opencodeAsBrain(opencodeBrain));

/** Apply `ai.brain` / `ai.thinker` to the router and to opencode's own chain. */
export function applyBrainConfig(config: YuriConfig, router: BrainRouter = brain, oc: { configure(m?: BrainModel, f?: BrainModel[]): void } = opencodeBrain): void {
  let resolved = resolveBrainChoices(config);
  if (!resolved.choices.length) {
    // Nothing usable in ai.brain (R11): today's opencode, pinned by ai.thinker.
    const fallback = resolveBrainChoices({ ...config, ai: { ...config.ai, brain: undefined } });
    resolved = { choices: fallback.choices, smartTiers: resolved.smartTiers };
  }
  const [model, fallbacks] = opencodeChain(resolved.choices.find((c) => c.agent === 'opencode'), resolveThinkerModels(config));
  oc.configure(model, fallbacks);
  const budget = typeof config.ai?.harness === 'object' ? config.ai.harness.budget : undefined;
  router.configure({ ...resolved, harness: isHarnessEnabled(config.ai), budget });
}
