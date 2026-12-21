// apps/daemon/src/brain/brain.ts
//
// The one surface every "thinker" brain offers (opencode today; Claude Code and agy next), so
// callers and the router never reach for anything agent-specific. The members are exactly what
// callers use of OpencodeBrain today; see docs/superpowers/specs/2026-10-25-pluggable-brain-design.md.

import type { BrainId, ReasoningEffort, TierModel } from './brain-choice';
import type { ProfileName } from './permission-profiles';
import type { Worker } from './workers';
import type { PermissionReply, PermissionRequest } from './permissions';
import type { YuriForm } from './forms';
import type { Usage } from '../spend/usage';
import type { SpendRecord } from '../spend/ledger';
import type { SpecialistRun } from '../specialists/run';

/** A brain cannot answer right now (provider error or usage limit, not installed, unreachable). */
export class BrainUnavailable extends Error {
  /** True when only the requested MODEL is unavailable: the router may step down a tier on the same brain. */
  constructor(msg: string, readonly modelUnavailable = false) {
    super(msg);
    this.name = 'BrainUnavailable';
  }
}

/** A think ran out of time. */
export class BrainTimeout extends Error {
  constructor(msg = 'timeout') {
    super(msg);
    this.name = 'BrainTimeout';
  }
}

export type Tier = 'fast' | 'deep' | 'max';
export type Profile = ProfileName;
export type SpendInput = SpendRecord;

/** What a brain can safely be given (the router skips it for the rest). */
export interface BrainCapabilities {
  /** Can run with NO tools at all → may do roll-ups. */
  toolFreeRuns: boolean;
  /** Can route tool approvals to Yuri's cards. */
  approvals: 'cards' | 'shell-only' | 'none';
  /** Yuri's MCP tools (memory, connectors, ask, notify, delegate) reach it. */
  yuriTools: boolean;
  /** The session id is known before the run starts (else captured from its first event). */
  chooseSessionId: boolean;
  /** Reports cost (else tokens only). */
  reportsCost: boolean;
  /** An "Always" answer can be kept in a Yuri-owned place. */
  persistsAlways: boolean;
  /**
   * A read-only run in the user's folder is PROVEN unable to edit (permission rules the agent
   * enforces). Without it, studies, readonly routines and readonly/`plan` jobs skip this brain (R39).
   */
  enforcedReadonly: boolean;
  /**
   * Every edit an allow-mode routine run makes passes through Yuri's grant, so it lands in the run's
   * "Changes Yuri approved automatically" record. Without it, allow-mode routines skip this brain (R39).
   */
  auditedEdits: boolean;
}

export type BrainStage =
  | 'queued' | 'starting' | 'thinking' | 'using_tool' | 'waiting_approval' | 'waiting_answer'
  | 'writing' | 'retrying' | 'done' | 'failed' | 'cancelled' | 'blocked';

/**
 * One step of a run's live progress, from the brain's own stream (never a model call). The router
 * adds taskId/kind/title/agent/model/tier/timing. `detail` and `logLine` are user-safe: a tool name
 * with a path or one-line command, never tool output, file contents, tokens or prompts.
 */
export interface StageEvent { stage: BrainStage; detail?: string; logLine?: string }

export interface ThinkRequest {
  /** The user's request (titles the session; first line labels spend). */
  task: string;
  /** What the model is sent: the task with its context. */
  prompt: string;
  timeoutMs: number;
  /** Hard cap on this attempt (ms) when the think's own deadline is nearer than the brain's usual cap. */
  capMs?: number;
  cwd?: string;
  profile: Profile;
  workers: Worker[];
  /** `model: ''` = the brain's own default (opencode: no pin, its own chain). */
  model: TierModel;
  /** Each attempt, appended in order — the Activity entry shows why a think was slow or failed. */
  trace: string[];
  onStage?: (s: StageEvent) => void;
  /** Aborted by the Cancel button; the router also stops waiting, a brain that can kills its process. */
  signal?: AbortSignal;
}

/** A background job's options (opencode's runJob, unchanged) plus live progress. */
export interface RunJobOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (transcript: string) => void;
  /** The session the job runs in — for "Open in opencode". Fires before the first prompt. */
  onSession?: (sessionId: string) => void;
  /** Continue this existing session (a past job) instead of starting fresh. */
  resumeSessionId?: string;
  /** Agent to run as (opencode: e.g. 'plan'); default is the user's default agent. */
  agent?: string;
  /** Permission profile; wins over the default chosen from `agent`. */
  profile?: ProfileName;
  /** Background CLIs this session may hand work to (tagged in its metadata). */
  workers?: Worker[];
  /** The job manager's id for this run (tagged in its metadata). */
  jobId?: string;
  /** The routine run this is: the session is then tagged `routine` with the run's id. */
  routineRunId?: string;
  /** What the session is tagged as when not a routine run; `job` unless named (project bootstrap). */
  kind?: 'job' | 'bootstrap';
  onStage?: (s: StageEvent) => void;
  /** A pinned specialist run; never participates in normal fallback or tier selection. */
  specialist?: SpecialistRun;
}

/**
 * Whether the thinker can run, and why not when it cannot.
 *
 * Yuri runs the user's installed opencode 2.x, else fetches a pinned build, so "not installed"
 * is gone: the first start of the pinned build is `downloading`, and a shared database past
 * what that pinned build understands (with no installed opencode to run instead) is
 * `version_mismatch` (fixed by a Yuri update or installing opencode, not a retry).
 */
export type ThinkerStatus =
  | { state: 'ready'; binary: string | null }
  | { state: 'idle'; binary: string | null }
  | { state: 'downloading' }
  | { state: 'version_mismatch'; found: string | null; schema: boolean }
  | { state: 'failed'; binary: string | null; detail?: string };

export type BrainStatus = ThinkerStatus & { agent: BrainId; version?: string };

export interface SessionDigest { outcome: string; files: string[]; compacted: boolean }

export interface BrainModelOption { model: string; label: string; efforts: ReasoningEffort[] }

export interface Brain {
  readonly id: BrainId;
  readonly capabilities: BrainCapabilities;
  readonly status: BrainStatus;
  setOnStatusChange(fn: (s: BrainStatus) => void): void;
  /** Never throws. */
  warm(): Promise<void>;
  shutdown(): Promise<void>;
  /** Throws BrainUnavailable or BrainTimeout (or another Error); returns DECLINED text on a reject. */
  attemptThink(req: ThinkRequest): Promise<{ text: string; sessions: string[] }>;
  /** Throws on any failure (the period roller relies on it). */
  summarise(text: string, maxChars: number, opts: { timeoutMs?: number; model: TierModel; onStage?: (s: StageEvent) => void }): Promise<string>;
  judge?(prompt: string, opts: { timeoutMs: number; model: TierModel; signal?: AbortSignal }): Promise<{ text: string; usage?: Usage }>;
  runJob(task: string, cwd: string, opts: RunJobOptions & { model: TierModel }): Promise<string>;
  takeUsage(ids: string[]): Usage | null;
  reopenUsage(id: string): void;
  onSpend: ((r: SpendInput) => void) | null;
  onPermission: ((p: PermissionRequest) => void) | null;
  onPermissionResolved: ((id: string, reply: string) => void) | null;
  listPermissions(): PermissionRequest[];
  replyPermission(id: string, reply: PermissionReply): Promise<{ ok: boolean; error?: string }>;
  ownsPermission(id: string): boolean;
  ownsForm(id: string): boolean;
  ownsSession(id: string): boolean;
  onForm: ((f: YuriForm) => void) | null;
  onFormResolved: ((id: string) => void) | null;
  listForms(): YuriForm[];
  replyForm(id: string, answers: Record<string, unknown>): Promise<boolean>;
  sessionInfo(sid: string): Promise<{ directory?: string; title?: string } | null>;
  sessionKind(sid: string): Promise<string | undefined>;
  sessionWorkers(sid: string): Promise<Worker[]>;
  digestSession(sid: string, dir: string): Promise<SessionDigest | null>;
  openInTerminalCommand(sid: string, dir: string): Promise<{ command: string; env: Record<string, string> } | null>;
  listModels(): Promise<BrainModelOption[] | null>;
  /** Re-run the install/version check now, ignoring its cache (Settings → Refresh). CLI brains only. */
  recheck?(): Promise<void>;
}

/** A CLI brain's usual hard cap on one think attempt, as opencode's running attempt (R38). */
export const CLI_THINK_ACTIVE_CAP_MS = 240_000;

/**
 * R38: a CLI brain's think attempt runs until min(max(timeoutMs, 240 s), capMs). The router's
 * think-wide deadline (R21) still bounds the whole walk through `capMs`.
 */
export function thinkHardCap(req: Pick<ThinkRequest, 'timeoutMs' | 'capMs'>): number {
  return Math.min(Math.max(req.timeoutMs, CLI_THINK_ACTIVE_CAP_MS), req.capMs ?? Infinity);
}

/** A think's sessions travel on its error too, so a failed think's spend is still booked. */
export function errorSessions(err: unknown): string[] {
  const s = (err as { sessions?: unknown } | null)?.sessions;
  return Array.isArray(s) ? s.filter((x): x is string => typeof x === 'string') : [];
}

/** attemptThink's "the brain could not be reached at all". */
export const UNREACHABLE_MSG = 'unreachable';

/** consult's sentence when the brain cannot be reached at all. */
export const UNREACHABLE_TEXT = "I couldn't reach my reasoning brain (opencode) just now. Give it a moment and ask me again.";

const errText = (err: unknown): string => (err as Error)?.message ?? String(err);

/** What Yuri says when a think fails — today's consult sentences, word for word. */
export function spokenFailure(err: unknown): string {
  const msg = errText(err);
  if (err instanceof BrainTimeout || msg === 'timeout') {
    return 'That one is taking me longer than expected to think through. Want me to try a smaller version, or should I keep going?';
  }
  if (msg === 'provider-unavailable') {
    return "My reasoning model is temporarily unavailable — it kept returning a provider error. Give it a moment and ask again, or switch my thinking model.";
  }
  if (err instanceof BrainUnavailable && msg === UNREACHABLE_MSG) return UNREACHABLE_TEXT;
  return `My reasoning brain hit an error on that one (${msg.slice(0, 160)}). Ask me again in a moment.`;
}
