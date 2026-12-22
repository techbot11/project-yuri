// apps/daemon/src/brain/claude/claude-brain.ts
//
// Claude Code as Yuri's brain: one `claude -p` process per think, job, routine run, study or roll-up
// (C1 runClaude), started with the argv of its permission profile (C2) and Yuri's own settings file of
// "Always" rules (C3). Yuri picks the session id, so it is known before the spawn. Each run gets a
// BrainRuns entry whose bearer is passed ONLY in the child's env (YURI_BRAIN_TOKEN, expanded by Claude
// into the per-run MCP config's header), and is revoked when the run ends — together with its run
// files, its cards and its questions. Never a model call of Yuri's own (CLAUDE.md §6).

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { lastAssistantReply, launchCommand, readTranscript as readAgentTranscript } from '@yuri/agent-watch/node';
import type { ActivityLog } from '../../activity-log';
import { DECLINED_TEXT, redactGrants } from '../../job-progress';
import type { RoutineGrants } from '../../routines/grants';
import { UsageTally } from '../usage-tally';
import type { Usage } from '../../spend/usage';
import {
  BrainTimeout,
  BrainUnavailable,
  thinkHardCap,
  type Brain,
  type BrainCapabilities,
  type BrainModelOption,
  type BrainStage,
  type BrainStatus,
  type RunJobOptions,
  type SessionDigest,
  type SpendInput,
  type StageEvent,
  type ThinkRequest,
} from '../brain';
import type { ReasoningEffort, TierModel } from '../brain-choice';
import type { YuriForm } from '../forms';
import type { PermissionReply, PermissionRequest } from '../permissions';
import type { ProfileName } from '../permission-profiles';
import { RunApprovals, type RunApprovalsDeps } from '../run-approvals';
import { BRAIN_TOKEN_ENV, writeRunFiles, type RunFiles } from '../run-files';
import type { RunQuestions } from '../run-questions';
import type { BrainRun, BrainRunKind, BrainRuns } from '../runs';
import type { Worker } from '../workers';
import type { SpecialistRun } from '../../specialists/run';
import { specialistSandboxSettings, CLAUDE_SHELL_JUDGEABLE } from './sandbox';
import { ensureClaudeSettings, persistClaudeAlways } from './always';
import { claudeArgv } from './argv';
import { runClaude, type ClaudeRunHandle, type ClaudeRunResult } from './run';
import { classifyFailure, isNotLoggedIn, type ClaudeEvent, type ClaudeResultEvent } from './stream';

/** What Claude Code can do for the router (lane constants; F0 (a): "Always" persists via --settings). */
export const CLAUDE_CAPABILITIES: BrainCapabilities = {
  toolFreeRuns: true, approvals: 'cards', yuriTools: true, chooseSessionId: true, reportsCost: true, persistsAlways: true,
  enforcedReadonly: true, auditedEdits: true,
};
/** R27: never auto-approved, grant or not. */
export const CLAUDE_SHELL_TOOLS = ['Bash', 'BashOutput', 'KillShell', 'KillBash'];
/** R27: `init.tools` says Task, the wire says Agent. */
export const CLAUDE_SUBAGENT_TOOLS = ['Agent', 'Task'];

const BIN = 'claude';
/** The consumer label in the run's MCP header; identity comes from the bearer alone. */
const CONSUMER = 'Yuri (claude)';
const ASK_TOOL = 'mcp__yuri__yuri_ask_user';
const THINK_IDLE_MS = 35_000;

const JOB_TIMEOUT_MS = 15 * 60_000;
const SUMMARY_TIMEOUT_MS = 90_000;
const STATUS_TTL_MS = 10 * 60_000;
/** A version check that failed for another reason than "not installed" is retried this soon. */
const STATUS_RETRY_MS = 30_000;
/** Shutdown: SIGTERM, then SIGKILL a group still alive after this long. */
const SHUTDOWN_KILL_MS = 6000;
const VERSION_TIMEOUT_MS = 10_000;
const MAX_LOG_LINES = 200;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MODEL_ALIASES: Array<{ model: string; label: string }> = [
  { model: 'sonnet', label: 'Sonnet' },
  { model: 'opus', label: 'Opus' },
  { model: 'haiku', label: 'Haiku' },
  { model: 'fable', label: 'Fable' },
  { model: 'opusplan', label: 'Opus Plan' },
];
const EFFORTS: ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const SEARCH_TOOLS = new Set(['Grep', 'Glob']);
const NOT_INSTALLED = "Claude Code isn't installed";
const NOT_SIGNED_IN = "Claude Code isn't signed in — run `claude` in a terminal and /login";

export interface ClaudeBrainDeps {
  runs: BrainRuns;
  /** What this brain's RunApprovals (prefix `cperm_`) needs from outside; the brain builds it (it owns interrupt + persist). */
  approvals: { grants: Pick<RoutineGrants, 'forRun'>; activity: Pick<ActivityLog, 'record'>; timeoutMs?: number; judge?: RunApprovalsDeps['judge']; rememberAlways?: RunApprovalsDeps['rememberAlways']; hasWindow?: RunApprovalsDeps['hasWindow']; speakDeny?: RunApprovalsDeps['speakDeny'] };
  questions: RunQuestions;
  /** The loopback endpoint's MCP url; null while it is down (only roll-ups run then). */
  endpoint: () => { url: string } | null;
  /** `runFiles`: the private dir for briefs and MCP configs; `settingsFile`: Yuri's "Always" rules; `think`: a neutral folder for thinks and roll-ups. */
  dirs: { runFiles: string; settingsFile: string; think?: string };
  /** The brief for a run (the `yuri` plugin's brief text). */
  briefFor(run: BrainRun): Promise<string>;
  run?: typeof runClaude;
  /** Rejects when the binary cannot be spawned (ENOENT); resolves with the exit code otherwise. */
  exec?: (cmd: string, args: string[]) => Promise<{ code: number; stdout: string }>;
  readTranscript?: typeof readAgentTranscript;
  /** Models the user configured for this brain, listed after the aliases. */
  configuredModels?: () => string[];
  now?: () => number;
}

interface RunSpec {
  kind: BrainRunKind;
  prompt: string;
  cwd: string;
  title: string;
  profile: ProfileName;
  model: TierModel;
  resumeSessionId?: string;
  jobId?: string;
  routineRunId?: string;
  specialistId?: string;
  specialist?: SpecialistRun;
  workers: Worker[];
  hardMs: number;
  idleMs?: number;
  signal?: AbortSignal;
  onSession?: (sessionId: string) => void;
  onStage?: (s: StageEvent) => void;
  onEvent?: (e: ClaudeEvent) => void;
  /**
   * R32: set for thinks and roll-ups — the run may return its final text before `result` (5 s with
   * none), and a `result` that comes later reports its usage here instead of the tally.
   */
  onLateUsage?: (u: Usage) => void;
}

interface RunOutcome {
  sessionId: string;
  res: ClaudeRunResult;
  /** The last top-level assistant text with no tool use after it (the answer when `result` is missing). */
  finalText: string | null;
  /** The user rejected one of its cards (the run was interrupted for it). */
  declined: boolean;
  /** R32: returned on the answer-ready signal; `res` is then a stand-in with no result. */
  early: boolean;
  secs: string;
}

interface LiveRun {
  sessionId: string;
  interrupt(): void;
  declined: boolean;
  feed: StageFeed;
  /** Set once spawned; cards and questions hold its idle cap (R33). */
  handle?: ClaudeRunHandle;
}

const errText = (err: unknown): string => (err as Error)?.message ?? String(err);

/** One line, at most `n` chars (the ellipsis included). */
function clipLine(s: string, n = 120): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
}

/** No credential in a stage or log line: routine grants, bearer tokens, `*_KEY=`-style env, `--password`. */
function redactSecrets(s: string): string {
  return redactGrants(s)
    .replace(/\bBearer\s+\S+/gi, 'Bearer ***')
    .replace(/\b([A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD))=\S+/g, '$1=***')
    .replace(/--password(?:=|\s+)\S+/g, '--password ***');
}

/** The first line of stderr, short and redacted, to explain an exit with no result (never the whole stream). */
function stderrHint(stderr: string): string {
  const line = stderr.split('\n').map((l) => l.trim()).find(Boolean);
  return line ? `: ${clipLine(redactSecrets(line), 160)}` : '';
}

/** The model part of a think's spend label (the router adds the tier, which the brain does not know). */
const spendLabel = (m: TierModel): string =>
  `claude/${m.model || 'sonnet'}${m.effort && m.effort !== 'default' ? ` (effort ${m.effort})` : ''}`;

/** A tool's name as shown: Yuri's own MCP tools without the `mcp__yuri__` prefix. */
const toolLabel = (name: string): string => (name.startsWith('mcp__yuri__') ? name.slice('mcp__yuri__'.length) : name || 'tool');

/** What a tool call is about: the command (first line) or the path — never its other input or output. */
function toolWhat(input: unknown): { command?: string; file?: string } {
  const o = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const s = (v: unknown) => (typeof v === 'string' && v.trim() ? v : undefined);
  const command = s(o.command);
  if (command) return { command: command.split('\n')[0]! };
  const file = s(o.file_path) ?? s(o.notebook_path) ?? s(o.path) ?? s(o.pattern);
  return file ? { file } : {};
}

function toolStage(name: string, input: unknown): StageEvent {
  const tool = toolLabel(name);
  const { command, file } = toolWhat(input);
  let detail: string;
  if (command) detail = `Running: ${command}`;
  else if (file) detail = `${EDIT_TOOLS.has(name) ? 'Editing' : SEARCH_TOOLS.has(name) ? 'Searching' : 'Reading'} ${file}`;
  else detail = `Using ${tool}`;
  const what = command ?? file;
  return {
    stage: 'using_tool',
    detail: clipLine(redactSecrets(detail)),
    logLine: clipLine(redactSecrets(what ? `${tool} ${what}` : tool)),
  };
}

/** One run's stream as live stages (spec "Live progress"); repeats are dropped, tool calls never are. */
class StageFeed {
  private last: BrainStage | null = null;
  constructor(private readonly onStage?: (s: StageEvent) => void) {}

  emit(s: StageEvent): void {
    if (!this.onStage) return;
    if (s.stage !== 'using_tool' && s.stage === this.last) return;
    this.last = s.stage;
    try { this.onStage(s); } catch (e) { console.error('[YURI:brain] onStage failed:', e); }
  }

  event(e: ClaudeEvent): void {
    if (e.type === 'init') this.emit({ stage: 'thinking' });
    else if (e.type === 'assistant') {
      if (e.parentToolUseId) {
        // A sub-agent's own tool calls are still her work in progress; its text is not her answer.
        for (const t of e.toolUses) this.emit(toolStage(t.name, t.input));
        return;
      }
      if (!e.toolUses.length) {
        if (e.text) this.emit({ stage: 'writing' });
        return;
      }
      if (e.text) this.emit({ stage: 'thinking' });
      for (const t of e.toolUses) {
        if (t.name === ASK_TOOL) this.emit({ stage: 'waiting_answer', detail: 'Waiting for your answer' });
        else this.emit(toolStage(t.name, t.input));
      }
    } else if (e.type === 'tool_result' && !e.parentToolUseId) this.emit({ stage: 'thinking' });
  }
}

/** A Claude stream event as job-log lines (the job's live transcript). Paths and one-line commands only. */
export function formatEvent(e: ClaudeEvent): string | null {
  switch (e.type) {
    case 'init':
      return `▸ started${e.model ? ` · ${e.model}` : ''}`;
    case 'assistant': {
      const sub = !!e.parentToolUseId;
      const lines: string[] = [];
      if (e.text && !sub) lines.push(e.text);
      for (const t of e.toolUses) {
        const { command, file } = toolWhat(t.input);
        const what = command ?? file;
        lines.push(`${sub ? '  ↳ ' : ''}→ ${toolLabel(t.name)}${what ? `  ${clipLine(what)}` : ''}`);
      }
      return lines.length ? redactSecrets(lines.join('\n')) : null;
    }
    case 'tool_result':
      return e.isError ? `${e.parentToolUseId ? '  ↳ ' : ''}✗ error` : null;
    case 'result':
      return e.ok ? '■ finished' : `■ failed${e.subtype && e.subtype !== 'success' ? ` (${e.subtype})` : ''}`;
  }
}

function defaultExec(cmd: string, args: string[]): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: VERSION_TIMEOUT_MS }, (err, stdout) => {
      if (!err) return resolve({ code: 0, stdout: String(stdout) });
      const code = (err as NodeJS.ErrnoException).code;
      if (typeof code === 'number') return resolve({ code, stdout: String(stdout ?? '') });
      reject(err);
    });
  });
}

const jobDeclined = (): Error => Object.assign(new Error(DECLINED_TEXT), { name: 'JobDeclined' });
const aborted = (): Error => Object.assign(new Error('cancelled'), { name: 'AbortError' });

export class ClaudeBrain implements Brain {
  readonly id = 'claude' as const;
  readonly capabilities = CLAUDE_CAPABILITIES;
  /** Cards for this brain's runs; the endpoint's `approval_prompt` answers through `approvals.ask` (wired in I1). */
  readonly approvals: RunApprovals;

  onSpend: ((r: SpendInput) => void) | null = null;
  onPermission: ((p: PermissionRequest) => void) | null = null;
  onPermissionResolved: ((id: string, reply: string) => void) | null = null;
  onForm: ((f: YuriForm) => void) | null = null;
  onFormResolved: ((id: string) => void) | null = null;

  private readonly run: typeof runClaude;
  private readonly exec: NonNullable<ClaudeBrainDeps['exec']>;
  private readonly now: () => number;
  private readonly tally: UsageTally;
  private readonly persist: ReturnType<typeof persistClaudeAlways>;
  /** Live runs by token (until the answer, or the end). */
  private readonly live = new Map<string, LiveRun>();
  /** Every spawned process until it exits — including runs lingering after their answer (shutdown stops them). */
  private readonly procs = new Set<ClaudeRunHandle>();
  /** Card / question id → the run it holds (R33). */
  private readonly holding = new Map<string, ClaudeRunHandle>();
  private current: BrainStatus = { state: 'idle', binary: null, agent: 'claude' };
  private statusListener: ((s: BrainStatus) => void) | null = null;
  private checkedAt = 0;
  private checking: Promise<void> | null = null;
  private persistFailNoted = false;
  /** Set when shutdown begins: no new process is spawned after it (a run still in setup is refused). */
  private stopping = false;

  constructor(private readonly deps: ClaudeBrainDeps) {
    this.run = deps.run ?? runClaude;
    this.exec = deps.exec ?? defaultExec;
    this.now = deps.now ?? Date.now;
    this.tally = new UsageTally(this.now);
    this.persist = persistClaudeAlways(deps.dirs.settingsFile);
    this.approvals = new RunApprovals({
      prefix: 'cperm_',
      runs: deps.runs,
      grants: deps.approvals.grants,
      activity: deps.approvals.activity,
      judge: deps.approvals.judge, rememberAlways: deps.approvals.rememberAlways, hasWindow: deps.approvals.hasWindow, speakDeny: deps.approvals.speakDeny,
      interrupt: (token) => this.declineRun(token),
      persistAlways: (tool, input) => this.persistAlways(tool, input),
      shellTools: CLAUDE_SHELL_TOOLS,
      subagentTools: CLAUDE_SUBAGENT_TOOLS,
      ...(deps.approvals.timeoutMs !== undefined ? { timeoutMs: deps.approvals.timeoutMs } : {}),
    });
    // While a card or a question waits on the user, Claude emits nothing: its run must not read as stalled (R33).
    this.approvals.onPermission = (p) => {
      const r = this.liveBySession(p.sessionId);
      r?.feed.emit({ stage: 'waiting_approval', detail: 'Waiting for your OK' });
      this.hold(p.id, r);
      this.onPermission?.(p);
    };
    this.approvals.onResolved = (id, reply) => {
      this.release(id);
      this.onPermissionResolved?.(id, reply);
    };
    deps.questions.onForm = (f) => {
      const r = this.liveBySession(f.sessionId);
      r?.feed.emit({ stage: 'waiting_answer', detail: 'Waiting for your answer' });
      this.hold(f.id, r);
      this.onForm?.(f);
    };
    deps.questions.onResolved = (id) => {
      this.release(id);
      this.onFormResolved?.(id);
    };
  }

  // ── Status ──

  get status(): BrainStatus {
    return this.current;
  }

  setOnStatusChange(fn: (s: BrainStatus) => void): void {
    this.statusListener = fn;
  }

  async warm(): Promise<void> {
    try { await this.ensureStatus(); } catch (e) { console.warn('[YURI:brain] Claude Code status check failed:', errText(e)); }
  }

  /** Settings → Refresh: `--version` again now, even inside the cache window. */
  async recheck(): Promise<void> {
    this.checkedAt = 0;
    await this.warm();
  }

  /** SIGTERM every process group (lingering ones too), SIGKILL any still alive after 6 s; resolves after. */
  async shutdown(): Promise<void> {
    this.stopping = true;
    for (const token of [...this.live.keys()]) {
      this.approvals.expireRun(token);
      this.deps.questions.expireRun(token);
    }
    await Promise.all([...this.procs].map((h) => this.stopGroup(h)));
  }

  private async stopGroup(h: ClaudeRunHandle): Promise<void> {
    h.signal('SIGTERM');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const gone = await Promise.race([
      h.exited.then(() => true),
      new Promise<boolean>((r) => { timer = setTimeout(() => r(false), SHUTDOWN_KILL_MS); }),
    ]);
    clearTimeout(timer);
    if (!gone) h.signal('SIGKILL');
  }

  private hold(id: string, r: LiveRun | undefined): void {
    if (!r?.handle || this.holding.has(id)) return;
    r.handle.hold();
    this.holding.set(id, r.handle);
  }

  private release(id: string): void {
    const h = this.holding.get(id);
    if (!h) return;
    this.holding.delete(id);
    h.release();
  }

  private setStatus(s: BrainStatus): void {
    const prev = this.current;
    this.current = s;
    const same = prev.state === s.state
      && (prev as { detail?: string }).detail === (s as { detail?: string }).detail
      && prev.version === s.version;
    if (same) return;
    try { this.statusListener?.(s); } catch (e) { console.error('[YURI:brain] status listener failed:', e); }
  }

  /** `claude --version`, at most every 10 min (a not-signed-in failure holds until the next check). */
  private ensureStatus(): Promise<void> {
    if (this.checkedAt && this.now() - this.checkedAt < STATUS_TTL_MS) return Promise.resolve();
    if (!this.checking) {
      this.checking = this.checkVersion().finally(() => { this.checking = null; });
    }
    return this.checking;
  }

  private async checkVersion(): Promise<void> {
    let s: BrainStatus;
    try {
      const { code, stdout } = await this.exec(BIN, ['--version']);
      const version = stdout.match(/\d+\.\d+\.\d+/)?.[0];
      s = code === 0
        ? { state: 'ready', binary: BIN, agent: 'claude', ...(version ? { version } : {}) }
        : { state: 'failed', binary: BIN, agent: 'claude', detail: `\`claude --version\` exited with code ${code}` };
    } catch (err) {
      const enoent = (err as NodeJS.ErrnoException).code === 'ENOENT';
      s = { state: 'failed', binary: null, agent: 'claude', detail: enoent ? NOT_INSTALLED : `Claude Code could not be checked (${errText(err).slice(0, 120)})` };
      if (!enoent) {
        // A slow or flaky check is not "not installed": look again soon instead of latching for 10 min.
        this.checkedAt = this.now() - STATUS_TTL_MS + STATUS_RETRY_MS;
        this.setStatus(s);
        return;
      }
    }
    this.checkedAt = this.now();
    this.setStatus(s);
  }

  /** Refuses at once (BrainUnavailable) while the status is failed: not installed, or not signed in. */
  private async assertUsable(): Promise<void> {
    await this.ensureStatus();
    if (this.current.state === 'failed') throw new BrainUnavailable(this.current.detail ?? 'Claude Code is unavailable');
  }

  // ── Runs ──

  /**
   * One process, start to end: registry entry, run files, argv, spawn, and — whatever happens — token
   * revoked, files removed, cards and questions expired. Throws before the spawn on a bad model id
   * (BrainUnavailable(modelUnavailable)) or a missing endpoint (BrainUnavailable).
   */
  private async execute(spec: RunSpec): Promise<RunOutcome> {
    const summary = spec.profile === 'summary';
    const endpoint = summary ? null : this.deps.endpoint();
    if (!summary && !endpoint) throw new BrainUnavailable("Yuri's connector endpoint isn't running");
    const sessionId = spec.resumeSessionId ?? randomUUID();
    const run = this.deps.runs.start({
      agent: 'claude', sessionId, kind: spec.kind, cwd: spec.cwd, title: spec.title, workers: spec.workers,
      ...(spec.jobId ? { jobId: spec.jobId } : {}),
      ...(spec.routineRunId ? { routineRunId: spec.routineRunId } : {}),
      ...(spec.specialistId ? { specialistId: spec.specialistId } : {}),
      ...(spec.specialistId ? { shellJudgeable: false } : {}),
    });
    const token = run.token;
    let files: RunFiles | null = null;
    const t0 = this.now();
    try {
      let brief = '';
      if (!summary) {
        try { brief = await this.deps.briefFor(run); } catch (e) { console.warn('[YURI:brain] Claude brief failed; running without it:', errText(e)); }
      }
      const resume = !!spec.resumeSessionId;
      try {
        ensureClaudeSettings(this.deps.dirs.settingsFile);
      } catch (err) {
        throw new BrainUnavailable(`Yuri's Claude settings file could not be created (${errText(err).slice(0, 120)})`);
      }
      let perRunSettings: ((runDir: string) => Record<string, unknown>) | undefined;
      if (spec.specialist && CLAUDE_SHELL_JUDGEABLE) {
        try {
          const saved = JSON.parse(fs.readFileSync(this.deps.dirs.settingsFile, 'utf8')) as Record<string, unknown>;
          // A read-only specialist's shell may write nowhere but its run dir, whatever a rule lets through.
          const writeAllow = spec.specialist.profile === 'readonly' ? [] : spec.specialist.folders;
          perRunSettings = (runDir) => ({ ...saved, ...specialistSandboxSettings({ writeAllow, runDir }) });
          run.shellJudgeable = true;
        } catch (err) {
          run.shellJudgeable = false;
          console.warn('[YURI:brain] specialist sandbox settings unavailable; shell requests stay with the user:', errText(err));
        }
      }
      files = writeRunFiles(this.deps.dirs.runFiles, {
        ...(brief && !resume ? { brief } : {}),
        ...(perRunSettings ? { settings: perRunSettings } : {}),
        ...(endpoint ? { mcp: { endpointUrl: endpoint.url, token, consumer: CONSUMER, tokenFromEnv: true } } : {}),
      });
      let argv: string[];
      try {
        // Validates the model and session id before they enter argv.
        argv = [BIN, ...claudeArgv({
          prompt: spec.prompt, sessionId, resume, model: spec.model, profile: spec.profile,
          mcpConfig: files.mcpConfig ?? null, settingsFile: files.settingsFile ?? this.deps.dirs.settingsFile,
          ...(files.briefFile ? { briefFile: files.briefFile } : {}),
          ...(resume && brief ? { briefText: brief } : {}),
        })];
      } catch (err) {
        // A model id Claude can't take is that tier's model being unavailable: the router may step down.
        throw new BrainUnavailable(errText(err), /model/i.test(errText(err)));
      }

      // Nothing of Yuri's own (daemon token, Gemini/Google keys) reaches the agent; only what this run sets (R37).
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined && !k.startsWith('YURI_') && !k.startsWith('GEMINI_') && k !== 'GOOGLE_API_KEY') env[k] = v;
      }
      if (!summary) env[BRAIN_TOKEN_ENV] = token; // a roll-up has no MCP: it needs no bearer
      env.ECC_GATEGUARD = 'off'; // the user's GateGuard hook would block a headless edit before its card asks
      if (spec.jobId) env.YURI_JOB_ID = spec.jobId;

      const feed = new StageFeed(spec.onStage);
      let finalText: string | null = null;
      const onEvent = (e: ClaudeEvent): void => {
        if (e.type === 'assistant' && !e.parentToolUseId) finalText = e.toolUses.length === 0 && e.text ? e.text : null;
        else if (e.type === 'tool_result' && !e.parentToolUseId) finalText = null;
        feed.event(e);
        try { spec.onEvent?.(e); } catch (err) { console.error('[YURI:brain] Claude event handler failed:', err); }
      };

      // Checked right before the spawn: a run whose setup outlived the start of shutdown never starts.
      if (this.stopping) throw new BrainUnavailable('Yuri is shutting down');
      spec.onSession?.(sessionId);
      const entry: LiveRun = { sessionId, interrupt: () => {}, declined: false, feed };
      this.live.set(token, entry);
      // R32: one flag picks the usage channel — the tally while the caller still waits, onLateUsage after.
      let answeredEarly = false;
      let early!: (text: string) => void;
      const answered = new Promise<string>((r) => (early = r));
      const lateUsage = spec.onLateUsage;
      const handle = this.run({
        argv, cwd: spec.cwd, env, hardMs: spec.hardMs, onEvent,
        ...(spec.idleMs ? { idleMs: spec.idleMs } : {}),
        ...(spec.signal ? { signal: spec.signal } : {}),
        ...(lateUsage ? { onAnswerReady: (text: string) => { answeredEarly = true; early(text); } } : {}),
      });
      entry.handle = handle;
      entry.interrupt = () => handle.interrupt();
      this.procs.add(handle);
      void handle.exited.then(() => this.procs.delete(handle));
      const ended = handle.done.then((res) => {
        // Booked once, from the run's own result; a run killed before it books nothing.
        const usage = res.result?.usage;
        if (usage) {
          if (!answeredEarly) this.tally.add(sessionId, usage);
          else {
            try { lateUsage?.(usage); } catch (e) { console.error('[YURI:brain] late Claude usage failed:', e); }
          }
        }
        if (res.result?.ok === false && isNotLoggedIn(res.result, res.stderr)) this.markNotSignedIn();
        if (res.kind === 'spawn_error') {
          this.checkedAt = 0; // look again: most likely the binary is gone
          void this.warm();
        }
        return res;
      });
      const first = await Promise.race([ended.then((res) => ({ res })), answered.then((text) => ({ text }))]);
      const secs = ((this.now() - t0) / 1000).toFixed(1);
      if ('text' in first) {
        // The answer stands; the process keeps running until its `result` (or RESULT_WAIT_MS) in the background.
        const res: ClaudeRunResult = { kind: 'done', result: null, exitCode: null, stderr: '' };
        return { sessionId, res, finalText: first.text, declined: entry.declined, early: true, secs };
      }
      return { sessionId, res: first.res, finalText, declined: entry.declined, early: false, secs };
    } finally {
      // At the answer or the end, whichever is first: bearer revoked, files gone, cards and questions closed.
      this.live.delete(token);
      this.deps.runs.end(token, 'done');
      files?.cleanup();
      this.approvals.expireRun(token);
      this.deps.questions.expireRun(token);
    }
  }

  /** A reject on one of the run's cards: it ends now (a deny alone does not end a Claude run). */
  private declineRun(token: string): void {
    const r = this.live.get(token);
    if (!r) return;
    r.declined = true;
    r.interrupt();
  }

  private liveBySession(sessionId: string): LiveRun | undefined {
    for (const r of this.live.values()) if (r.sessionId === sessionId) return r;
    return undefined;
  }

  private markNotSignedIn(): void {
    this.checkedAt = this.now();
    this.setStatus({ state: 'failed', binary: BIN, agent: 'claude', detail: NOT_SIGNED_IN });
  }

  /** A run's failure as the contract's error: unavailable / model gone / timeout / plain error. */
  private static failure(o: RunOutcome, job: boolean, timeoutMs: number): Error {
    const { res } = o;
    if (res.kind === 'timeout') return job ? new Error(`timed out after ${Math.round(timeoutMs / 60_000)} min`) : new BrainTimeout();
    if (res.kind === 'stalled') return new BrainTimeout();
    if (res.kind === 'spawn_error') return new BrainUnavailable('Claude Code could not be started');
    if (res.kind === 'aborted') return aborted();
    const r: ClaudeResultEvent = res.result ?? { type: 'result', ok: false, subtype: '', text: null, errors: [], usage: null, sessionId: o.sessionId };
    const why = classifyFailure(r, res.stderr);
    const msg = r.errors.join('; ') || r.text?.trim()
      || (res.result ? `Claude Code failed (${r.subtype || 'error'})` : `Claude Code ended without an answer (exit ${res.exitCode ?? 'unknown'})${stderrHint(res.stderr)}`);
    if (why === 'unavailable') return new BrainUnavailable(msg.slice(0, 300));
    if (why === 'model_unavailable') return new BrainUnavailable(msg.slice(0, 300), true);
    return new Error(msg.slice(0, 500));
  }

  /** The answer of a run that ended normally, or null when it has none. */
  private static answer(o: RunOutcome): string | null {
    const r = o.res.result;
    if (o.res.kind !== 'done') return null;
    if (r) return r.ok ? (r.text?.trim() ? r.text : o.finalText) : null;
    return o.finalText; // `result` never came (R8): the final text stands, with no usage
  }

  private thinkDir(): string {
    const dir = this.deps.dirs.think ?? path.join(os.homedir(), '.yuri', 'workspace');
    try { fs.mkdirSync(dir, { recursive: true }); } catch { /* the spawn reports it */ }
    return dir;
  }

  // ── Brain ──

  async attemptThink(req: ThinkRequest): Promise<{ text: string; sessions: string[] }> {
    await this.assertUsable().catch((err) => { throw Object.assign(err, { sessions: [] as string[] }); });
    const sessions: string[] = [];
    const label = `claude/${req.model.model || 'sonnet'}`;
    try {
      const o = await this.execute({
        kind: 'think', prompt: req.prompt, cwd: req.cwd || this.thinkDir(),
        title: req.task.split('\n')[0]!.slice(0, 60) || 'think',
        profile: req.profile, model: req.model, workers: req.workers,
        hardMs: thinkHardCap(req), idleMs: THINK_IDLE_MS,
        onSession: (sid) => sessions.push(sid),
        ...(req.onStage ? { onStage: req.onStage } : {}),
        ...(req.signal ? { signal: req.signal } : {}),
        // A result after the answer was returned: booked as the router books an on-time think (R32).
        onLateUsage: (usage) => {
          try {
            this.onSpend?.({ source: 'think', agent: 'claude', refId: sessions[0]!, label: `${req.task.split('\n')[0]} · ${spendLabel(req.model)}`, usage });
          } catch (e) { console.error('[YURI:brain] onSpend failed:', e); }
        },
      });
      if (o.declined) {
        req.trace.push(`${label}: you declined, stopped after ${o.secs}s`);
        return { text: DECLINED_TEXT, sessions };
      }
      const text = ClaudeBrain.answer(o);
      if (text?.trim()) {
        req.trace.push(`${label}: answered in ${o.secs}s${o.early ? ' (result still pending; its usage is booked when it comes)' : o.res.result ? '' : ' (no result event; no usage)'}`);
        return { text, sessions };
      }
      const why = o.res.kind === 'timeout' ? `timed out after ${o.secs}s`
        : o.res.kind === 'stalled' ? `hung — no activity for ${THINK_IDLE_MS / 1000}s (after ${o.secs}s)`
        : `${o.res.kind}${o.res.result ? ` (${o.res.result.subtype || 'error'})` : ''} after ${o.secs}s`;
      req.trace.push(`${label}: ${why}`);
      const err = o.res.kind === 'done' && o.res.result?.ok ? new Error('empty answer from Claude Code') : ClaudeBrain.failure(o, false, req.timeoutMs);
      throw err;
    } catch (err) {
      throw Object.assign(err instanceof Error ? err : new Error(errText(err)), { sessions: [...sessions] });
    }
  }

  async summarise(
    text: string,
    maxChars: number,
    opts: { timeoutMs?: number; model: TierModel; onStage?: (s: StageEvent) => void },
  ): Promise<string> {
    await this.assertUsable();
    const prompt = `Summarise these day summaries into one paragraph of at most ${maxChars} characters. Keep names, decisions, open threads and dates. Use only what is written here.\n\n${text}`;
    const timeoutMs = opts.timeoutMs ?? SUMMARY_TIMEOUT_MS;
    const o = await this.execute({
      kind: 'summary', prompt, cwd: this.thinkDir(), title: 'summary', profile: 'summary', model: opts.model,
      workers: [], hardMs: timeoutMs, ...(opts.onStage ? { onStage: opts.onStage } : {}),
      // Roll-ups book no spend (the router books none for them); a late result only ends the process.
      onLateUsage: () => {},
    });
    const answer = ClaudeBrain.answer(o);
    if (answer?.trim()) return answer.trim();
    if (o.res.kind === 'done' && o.res.result?.ok) throw new Error('empty answer from Claude Code');
    throw ClaudeBrain.failure(o, false, timeoutMs);
  }

  async judge(prompt: string, opts: { timeoutMs: number; model: TierModel; signal?: AbortSignal }): Promise<{ text: string; usage?: Usage }> {
    await this.assertUsable();
    const o = await this.execute({ kind: 'summary', prompt, cwd: this.thinkDir(), title: 'specialist judgment', profile: 'summary', model: opts.model, workers: [], hardMs: opts.timeoutMs, ...(opts.signal ? { signal: opts.signal } : {}) });
    const text = ClaudeBrain.answer(o);
    // A failed judgment still cost something when Claude got as far as a result: carry it so the router books it.
    if (!text?.trim()) throw Object.assign(ClaudeBrain.failure(o, false, opts.timeoutMs), o.res.result?.usage ? { usage: o.res.result.usage } : {});
    return { text: text.trim(), ...(o.res.result?.usage ? { usage: o.res.result.usage } : {}) };
  }

  async runJob(task: string, cwd: string, opts: RunJobOptions & { model: TierModel }): Promise<string> {
    const timeoutMs = opts.timeoutMs ?? JOB_TIMEOUT_MS;
    if (opts.resumeSessionId !== undefined && !UUID_RE.test(opts.resumeSessionId)) {
      throw new Error(`the session ${JSON.stringify(opts.resumeSessionId).slice(0, 60)} can't be continued in Claude Code — start a new job instead`);
    }
    if (opts.resumeSessionId && this.deps.runs.bySession(opts.resumeSessionId)?.state === 'running') {
      throw new Error('that Claude Code session is still running — wait for it to finish, or start a new job');
    }
    await this.assertUsable();
    const lines: string[] = [];
    let last = '';
    const onEvent = (e: ClaudeEvent): void => {
      if (!opts.onProgress) return;
      const line = formatEvent(e);
      if (!line) return;
      lines.push(line);
      if (lines.length > MAX_LOG_LINES) lines.splice(0, lines.length - MAX_LOG_LINES);
      const t = lines.join('\n');
      if (t === last) return;
      last = t;
      try { opts.onProgress(t); } catch (err) { console.error('[YURI:brain] onProgress failed:', err); }
    };
    const o = await this.execute({
      kind: opts.routineRunId ? 'routine' : opts.kind ?? 'job',
      prompt: task, cwd, title: task.split('\n')[0]!.slice(0, 80) || 'job',
      // `plan` jobs (routines, project studies) read only unless the caller names a profile, as on opencode.
      profile: opts.profile ?? (opts.agent === 'plan' ? 'readonly' : 'default'),
      model: opts.model, workers: opts.workers ?? [], hardMs: timeoutMs, onEvent,
      ...(opts.resumeSessionId ? { resumeSessionId: opts.resumeSessionId } : {}),
      ...(opts.jobId ? { jobId: opts.jobId } : {}),
      ...(opts.routineRunId ? { routineRunId: opts.routineRunId } : {}),
      ...(opts.specialist ? { specialistId: opts.specialist.id } : {}),
      ...(opts.specialist ? { specialist: opts.specialist } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.onSession ? { onSession: opts.onSession } : {}),
      ...(opts.onStage ? { onStage: opts.onStage } : {}),
    });
    console.log(`[YURI:brain] Claude job ${o.sessionId} ended ${o.res.kind} in ${o.secs}s`);
    if (o.declined) throw jobDeclined();
    if (opts.signal?.aborted || o.res.kind === 'aborted') throw aborted();
    const answer = ClaudeBrain.answer(o);
    if (answer?.trim()) return answer;
    if (o.res.kind === 'done' && o.res.result?.ok) return '(job finished with no text output)';
    throw ClaudeBrain.failure(o, true, timeoutMs);
  }

  takeUsage(ids: string[]): Usage | null {
    return this.tally.take(ids);
  }

  reopenUsage(id: string): void {
    this.tally.reopen(id);
  }

  // ── Approvals and questions ──

  listPermissions(): PermissionRequest[] {
    return this.approvals.list();
  }

  async replyPermission(id: string, reply: PermissionReply): Promise<{ ok: boolean; error?: string }> {
    return this.approvals.reply(id, reply);
  }

  ownsPermission(id: string): boolean {
    return this.approvals.owns(id);
  }

  ownsForm(id: string): boolean {
    return this.deps.questions.owns(id);
  }

  listForms(): YuriForm[] {
    return this.deps.questions.list();
  }

  async replyForm(id: string, answers: Record<string, unknown>): Promise<boolean> {
    return this.deps.questions.reply(id, answers);
  }

  /**
   * RunApprovals' persistAlways: only an exact rule that is now in Yuri's settings file counts as
   * "always"; anything else throws so the answer stays "once". A failed write says so once in Activity.
   */
  private persistAlways(toolName: string, input: unknown): void {
    const out = this.persist(toolName, input);
    if (out === 'saved' || out === 'exists') return;
    if (out === 'failed' && !this.persistFailNoted) {
      this.persistFailNoted = true;
      this.deps.approvals.activity.record({
        kind: 'think', status: 'info', title: 'Claude Code · "Always" not saved',
        detail: `Couldn't write ${this.deps.dirs.settingsFile}; answered once instead`,
      });
    }
    throw new Error(out === 'failed' ? 'the settings file could not be written' : 'not an exact rule; answered once');
  }

  // ── Sessions ──

  private ownRun(sid: string): BrainRun | undefined {
    const r = this.deps.runs.bySession(sid);
    return r && r.agent === 'claude' ? r : undefined;
  }

  ownsSession(id: string): boolean {
    return !!this.ownRun(id);
  }

  async sessionInfo(sid: string): Promise<{ directory?: string; title?: string } | null> {
    const r = this.ownRun(sid);
    return r ? { directory: r.cwd, title: r.title } : null;
  }

  async sessionKind(sid: string): Promise<string | undefined> {
    return this.ownRun(sid)?.kind;
  }

  async sessionWorkers(sid: string): Promise<Worker[]> {
    return [...(this.ownRun(sid)?.workers ?? [])];
  }

  /** The final reply and the files Edit/Write/MultiEdit touched, from Claude's own transcript. */
  async digestSession(sid: string, dir: string): Promise<SessionDigest | null> {
    const cwd = dir || this.ownRun(sid)?.cwd;
    if (!cwd) return null;
    const entries = await (this.deps.readTranscript ?? readAgentTranscript)('claude', sid, { cwd, limit: 2000 });
    if (!entries.length) return null;
    const files: string[] = [];
    for (const e of entries) {
      if (e.role !== 'tool' || !e.tool || !EDIT_TOOLS.has(e.tool)) continue;
      const f = e.diff?.file ?? e.text;
      if (f && !files.includes(f)) files.push(f);
    }
    return { outcome: lastAssistantReply(entries) ?? '', files, compacted: false };
  }

  /** `claude --resume '<id>'`; the caller opens it in the session's folder. Null for an id that is not safe. */
  async openInTerminalCommand(sid: string, _dir: string): Promise<{ command: string; env: Record<string, string> } | null> {
    try {
      return { command: launchCommand('claude', { kind: 'resume', sessionId: sid }), env: {} };
    } catch {
      return null;
    }
  }

  async listModels(): Promise<BrainModelOption[] | null> {
    const out: BrainModelOption[] = MODEL_ALIASES.map((m) => ({ ...m, efforts: [...EFFORTS] }));
    for (const m of this.deps.configuredModels?.() ?? []) {
      if (m && !out.some((x) => x.model === m)) out.push({ model: m, label: m, efforts: [...EFFORTS] });
    }
    return out;
  }
}
