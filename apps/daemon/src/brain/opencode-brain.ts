import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { isWorker, type Worker } from './workers';
import { listProviderModels, runnableModels, type ThinkerProviderModels } from './thinker-model';
import { assistantText, DECLINED_TEXT as DECLINED, jobSettled, OpencodeTranscript, sessionDigest } from '../job-progress';
import { activityLog, describeError } from '../activity-log';
import { toPermissionReplied, toPermissionRequest, type PermissionReply, type PermissionRequest } from './permissions';
import { formReplyBody, isYuriFormId, toYuriForm, type YuriForm } from './forms';
import { attemptVerdict, eventSessionId } from './session-activity';
import { OPENCODE_VERSION, brainBinaryPath, minorDiffers, realBinaryDeps, resolveBrainBinary, type BrainBinary } from './opencode-binary';
import { brainServerEnv, buildBrainConfig, DISABLED_REACH, userOpencodeDb } from './brain-config';
import {
  assertBrainSchema,
  BrainServerStale,
  BrainVersionMismatch,
  ensureBrainServer,
  readBrainRoot,
  realRuntimeDeps,
  stopBrainServer,
  stopLegacyV1Server,
  writeBrainRoot,
} from './opencode-runtime';
import { makeBrainClient, type OpenCodeClient } from './opencode-client';
import { profileRules, type ProfileName } from './permission-profiles';
import { UsageTally } from './usage-tally';
import { fromOpencodeStep, type Usage } from '../spend/usage';
import type { SpendRecord } from '../spend/ledger';
import { redactGrants } from '../job-progress';
import { REASONING_EFFORTS, type ReasoningEffort, type TierModel } from './brain-choice';
import { buildBrief, parseSpokenReply } from '../harness/brief';
import {
  BrainTimeout,
  BrainUnavailable,
  spokenFailure,
  UNREACHABLE_MSG,
  UNREACHABLE_TEXT,
  type BrainModelOption,
  type RunJobOptions,
  type StageEvent,
  type ThinkRequest,
  type ThinkerStatus,
} from './brain';
import { OPENCODE_CAPABILITIES } from './opencode-adapter';

export type { ThinkerStatus };

/**
 * Default working directory for reasoning runs. Deliberately a small, neutral
 * folder — running opencode inside a large repo makes it index the whole
 * project and stall, so we never use the daemon's own cwd for thinking.
 */
function defaultThinkDir(home: string): string {
  const dir = path.join(home, '.yuri', 'workspace');
  try { if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true }); } catch { /* ignore */ }
  return dir;
}

export interface ConsultOptions {
  /** Max time to wait for an answer before giving up (ms). */
  timeoutMs?: number;
  /** Working directory for the reasoning run. */
  cwd?: string;
  /** Permission profile for the think session; `readonly` unless the think may act. */
  profile?: ProfileName;
  /** Background CLIs the think may hand work to (tagged in its metadata). */
  workers?: Worker[];
  /** Optional harness brief format. */
  harness?: boolean;
}

export interface BrainModel {
  providerID: string;
  modelID: string;
}

/**
 * What a run's TierModel means here (rulings R1/R2): `only` null = today's chain (`''` or the deep
 * pin), else that one model; `variants` = the effort's variant per model that lists it (R9).
 */
interface TierPlan { only: BrainModel | null; variants: Map<string, string> }
const NO_TIER: TierPlan = { only: null, variants: new Map() };
const modelKey = (m: BrainModel) => `${m.providerID}/${m.modelID}`;

/** `provider/model` (the model id may hold more slashes), with an optional `#variant`. */
function parseTierModel(model: string): { model: BrainModel | null; variant?: string } {
  const [ref, variant] = model.split('#', 2);
  const slash = ref.indexOf('/');
  if (slash <= 0 || slash === ref.length - 1) return { model: null };
  return { model: { providerID: ref.slice(0, slash), modelID: ref.slice(slash + 1) }, ...(variant ? { variant } : {}) };
}

/** One line, at most `n` chars (the ellipsis included). */
function clipLine(s: string, n = 120): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
}

/** Stage text never carries a credential: routine grants, bearer tokens, `*_KEY=`-style env and `--password`. */
export function redactSecrets(s: string): string {
  return redactGrants(s)
    .replace(/\bBearer\s+\S+/gi, 'Bearer ***')
    .replace(/\b([A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD))=\S+/g, '$1=***')
    .replace(/--password(?:=|\s+)\S+/g, '--password ***');
}

/**
 * A tool call as a stage: "Reading <path>" / "Editing <path>" / "Running: <cmd>". Only the path
 * or the command is shown (redacted, one line) — never the tool's output or other input.
 */
function toolStage(name: string, input: unknown): StageEvent {
  const o = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const s = (v: unknown) => (typeof v === 'string' && v.trim() ? v : undefined);
  const command = s(o.command);
  const file = s(o.filePath) ?? s(o.file_path) ?? s(o.path);
  const tool = name || 'tool';
  let detail: string;
  let what = '';
  if (command) { what = command; detail = `Running: ${command}`; }
  else if (file) { what = file; detail = `${/write|edit|patch/i.test(tool) ? 'Editing' : 'Reading'} ${file}`; }
  else detail = `Using ${tool}`;
  return {
    stage: 'using_tool',
    detail: clipLine(redactSecrets(detail)),
    logLine: clipLine(redactSecrets(what ? `${tool} ${what}` : tool)),
  };
}

/** Maps one run's opencode events to live stages (spec "Live progress"); repeats are dropped. */
export function stageMapper(onStage: (s: StageEvent) => void): (ev: any) => void {
  const names = new Map<string, string>();
  let last: StageEvent['stage'] | null = null;
  const emit = (s: StageEvent) => {
    if (s.stage !== 'using_tool' && s.stage === last) return;
    last = s.stage;
    try { onStage(s); } catch (e) { console.error('[YURI:brain] onStage failed:', e); }
  };
  return (ev) => {
    const type = typeof ev?.type === 'string' ? ev.type : '';
    const d = ev?.data ?? {};
    if (type === 'session.step.started') emit({ stage: 'thinking', logLine: 'Thinking…' });
    else if (type === 'session.tool.input.started' && typeof d.id === 'string') names.set(d.id, typeof d.name === 'string' ? d.name : '');
    else if (type === 'session.tool.called') emit(toolStage((typeof d.name === 'string' && d.name) || names.get(d.id) || '', d.input));
    else if (type === 'permission.asked') emit({ stage: 'waiting_approval', detail: 'Waiting for your OK' });
    else if (type === 'form.created') emit({ stage: 'waiting_answer', detail: 'Waiting for your answer' });
    else if (type === 'permission.replied' && last === 'waiting_approval') {
      const reply = d.reply;
      if (reply === 'once' || reply === 'always') emit({ stage: 'thinking', detail: 'Carrying on', logLine: 'Approved — carrying on' });
      else if (reply === 'reject') emit({ stage: 'thinking', detail: 'Declined', logLine: 'You declined' });
    } else if (type === 'form.replied' && last === 'waiting_answer') {
      emit({ stage: 'thinking', detail: 'Carrying on', logLine: 'Answered — carrying on' });
    } else if (type === 'form.cancelled' && last === 'waiting_answer') {
      emit({ stage: 'thinking', detail: 'Carrying on', logLine: 'Question cancelled' });
    }
    else if (type === 'session.text.delta') emit({ stage: 'writing', logLine: 'Writing the reply…' });
  };
}

/** Where Yuri's connector endpoint is, for her opencode server's plugin and `yuri` MCP. */
export interface BrainEndpoint {
  mcpUrl: string;
  token: string;
  pluginToken: string;
  base: string;
}

export type SessionKind = 'think' | 'job' | 'routine' | 'bootstrap' | 'summary';
export type { Worker };

export interface CreateSessionOptions {
  directory: string;
  kind: SessionKind;
  profile: ProfileName;
  title: string;
  agent?: string;
  model?: BrainModel & { variant?: string };
  workers?: Worker[];
  jobId?: string;
  routineRunId?: string;
  specialistId?: string;
}

/** Whether a permission/session event belongs to a session Yuri created. */
export function isOwnPermission(sessionId: string, own: ReadonlySet<string>): boolean {
  return sessionId !== '' && own.has(sessionId);
}

/** Everything the brain reaches out to, injectable so tests never touch a real opencode. */
export interface BrainDeps {
  /** `startedAt`: set only when this call STARTED the server (not for one already running). */
  ensureServer: () => Promise<{ url: string; password: string; startedAt?: number }>;
  makeClient: typeof makeBrainClient;
  /** Home dir for ~/.yuri (root-session cache, think workspace); null keeps both in memory / tmp. */
  home: string | null;
}

/**
 * The pieces of starting Yuri's own server, separated so the start order is testable.
 * One object lives for the brain's life: the runtime's schema latch is keyed by the
 * identity of its RuntimeDeps, so a fresh one per start would re-read the DB every time.
 */
export interface BrainServerOps {
  /** The user's installed opencode 2.x, else the pinned build (fetched on first use). */
  ensureBinary: (onState: (s: 'downloading' | 'ready') => void) => Promise<BrainBinary>;
  stopLegacy: () => Promise<boolean>;
  ensure: (binary: BrainBinary, env: NodeJS.ProcessEnv, port?: number) => Promise<{ url: string; password: string; reused: boolean; note?: string }>;
  stop: () => Promise<void>;
  password: () => string;
  /** The built `yuri` opencode plugin directory, or null when it is not there. */
  pluginPath: () => string | null;
  /** Settings → opencode port, read at each start. */
  port: () => number | undefined;
  /** The DB schema check between spawns (cached ~30 s); throws BrainVersionMismatch, or BrainServerStale on the installed build. */
  checkSchema?: () => void;
}

/**
 * The `yuri` opencode plugin, as the DIRECTORY opencode loads (2.1.2 refuses a file path: "configured
 * plugin path must be a directory") and loads `<dir>/index.js` from it (package.json `exports` is not
 * read; both verified live in Task 16).
 * - Packaged: `Resources/daemon/opencode-plugin`, beside the bundle's own `dist` (`<fromDir>/..`).
 * - Dev: the workspace build `packages/opencode-plugin/dist`, found by walking up from the daemon's
 *   folder (the CJS bundle's __dirname; under tsx, ESM, the cwd is apps/daemon).
 * A directory counts only with both files in it, so a half-built one is "missing", not a load error.
 */
export function resolvePluginPath(fromDir: string = typeof __dirname === 'string' ? __dirname : process.cwd()): string | null {
  const complete = (dir: string) =>
    fs.existsSync(path.join(dir, 'package.json')) && fs.existsSync(path.join(dir, 'index.js'));
  const packaged = path.join(path.dirname(fromDir), 'opencode-plugin');
  if (complete(packaged)) return packaged;
  for (let dir = fromDir; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, 'packages', 'opencode-plugin', 'dist');
    if (complete(candidate)) return candidate;
    if (path.dirname(dir) === dir) return null;
  }
}

/** `opencode.port` from ~/.yuri/config.json, read directly so a start has no config side effects. */
function configuredPort(home: string): number | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(home, '.yuri', 'config.json'), 'utf8'));
    const port = raw?.opencode?.port;
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined;
  } catch {
    return undefined;
  }
}

export function realServerOps(home: string): BrainServerOps {
  const runtime = realRuntimeDeps(home);
  const binary = realBinaryDeps();
  return {
    ensureBinary: (onState) => resolveBrainBinary(home, binary, onState),
    stopLegacy: () => stopLegacyV1Server(runtime),
    ensure: (bin, env, port) => ensureBrainServer(runtime, bin.bin, env, port, { version: bin.version, pinned: bin.source === 'pinned' }),
    stop: () => stopBrainServer(runtime),
    password: () => runtime.readPassword(),
    pluginPath: () => resolvePluginPath(),
    port: () => configuredPort(home),
    checkSchema: () => assertBrainSchema(runtime),
  };
}

/** A run (think or job) whose session vanished: opencode came back on a database without it (S1 restart). */
const SESSION_GONE = 'opencode was restarted while this was running; its session is gone.';
/** How often a job's progress is re-read from message.list, behind the event stream. */
const JOB_BACKSTOP_MS = 5000;
/** How long a start waits for the connector endpoint before going without it. */
const ENDPOINT_WAIT_MS = 10_000;
/** How long after Yuri starts her server a model missing from its list may just not be loaded yet. */
const PROVIDER_SETTLE_MS = 15_000;
const PROVIDER_POLL_MS = 1_000;
/**
 * A failed start is not retried by every caller at once, but not forever either: after this long
 * the next think or job starts it again (a first start that failed has no event watcher yet to
 * retry it). A newer DB schema stays refused by the runtime's own 10-minute latch.
 */
export const BROKEN_RETRY_MS = 60_000;
/** How long after a start the `yuri` MCP may stay absent/connecting before it is reported (opencode loads MCPs lazily). */
export const MCP_SETTLE_MS = 60_000;
const MCP_POLL_MS = 2_000;
/** startOwnServer after shutdown(): nothing may be spawned once she is stopping. */
const SHUT_DOWN = "Yuri's opencode server is shutting down";

type ExecutionEnd = { outcome: 'succeeded' | 'failed' | 'interrupted'; error?: string; reason?: string };
interface ExecutionWaiter { since: number; resolve: (e: ExecutionEnd) => void; promise: Promise<ExecutionEnd> }

/** Whether two folders are the same: equal once resolved, or the same place on disk (opencode may store either). */
function sameDirectory(a: unknown, b: string): boolean {
  if (typeof a !== 'string' || !a) return false;
  if (path.resolve(a) === b) return true;
  try { return fs.realpathSync(a) === fs.realpathSync(b); } catch { return false; }
}

/** Whether a card's folder (as the server reported it) is the reconciled `directory` (already resolved). */
function inDirectory(cardDir: string, directory: string): boolean {
  return !!cardDir && path.resolve(cardDir) === directory;
}

/** A live root of hers in `directory`: her root metadata, top-level, not archived, in that folder. */
function isRootIn(s: any, directory: string): boolean {
  return s?.metadata?.yuri?.owner === 'yuri' && s.metadata.yuri.kind === 'root' && !s.parentID && !s.time?.archived
    && sameDirectory(s.location?.directory, directory);
}

const isNotFound = (err: unknown): boolean => {
  const e = err as { name?: unknown; cause?: { status?: unknown } } | null;
  return (typeof e?.name === 'string' && /NotFound/.test(e.name)) || e?.cause?.status === 404;
};

const errText = (err: unknown): string => (err as Error)?.message ?? String(err);

/** POSIX single-quoting for a shell command line. */
const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * The "thinker" brain. Yuri's fast voice model delegates any non-trivial
 * reasoning/research/analysis here; the result is spoken back.
 *
 * Runs on Yuri's OWN pinned opencode v2 server (opencode-runtime.ts), which shares the
 * user's database: every session she creates is tagged `metadata.yuri` and is a child of
 * one never-prompted root session, because the user's `serve --service` resumes top-level
 * suspended sessions and would run her work a second time (spike S1). Only sessions that
 * are hers reach her approval cards and forms.
 */
export class OpencodeBrain {
  readonly id = 'opencode' as const;
  readonly capabilities = OPENCODE_CAPABILITIES;
  private readonly deps: BrainDeps;
  private readonly ops: BrainServerOps | null;
  private readonly tally = new UsageTally();
  /** Called once per think with what its attempt sessions cost (jobs report through the job manager). */
  onSpend: ((r: SpendRecord) => void) | null = null;

  /** Call before work resumes in an existing session, or its first steps are dropped as stragglers. */
  reopenUsage(sessionId: string): void {
    this.tally.reopen(sessionId);
  }

  /** Sums and forgets the spend seen for these sessions; null when no step ended in any of them. */
  takeUsage(sessionIds: string[]): Usage | null {
    return this.tally.take(sessionIds);
  }

  /**
   * `ops` defaults to the real server only when `deps.ensureServer` is not given, so a test
   * that fakes the server never stops a real one on shutdown.
   */
  constructor(deps: Partial<BrainDeps> = {}, ops?: BrainServerOps | null) {
    const home = deps.home === undefined ? os.homedir() : deps.home;
    this.ops = ops !== undefined ? ops : deps.ensureServer ? null : realServerOps(home ?? os.homedir());
    this.deps = {
      ensureServer: deps.ensureServer ?? (() => this.startOwnServer()),
      makeClient: deps.makeClient ?? makeBrainClient,
      home,
    };
  }

  private serverPromise: Promise<{ client: OpenCodeClient; url: string; password: string }> | null = null;
  private client: OpenCodeClient | null = null;
  /** Where the server listens — its web UI is served at this root. */
  private serverUrl: string | null = null;
  /** Its password — never put in process.env. */
  private serverPassword: string | null = null;
  private binaryPath: string | null = null;
  /** The installed version the "version differs" note was last recorded for. */
  private driftNoted: string | null = null;
  /** Stops the event stream on shutdown. */
  private eventAbort: AbortController | null = null;
  /** Every session Yuri created this run. Ownership past a restart comes from metadata. */
  private ownSessions = new Set<string>();
  /** session → its parent, from session.created / session.get, for the "a parent is hers" rule. */
  private parents = new Map<string, string>();
  /** Sessions whose metadata says they are Yuri's, with that metadata. */
  private ownMeta = new Map<string, { kind?: string; workers?: Worker[]; specialistId?: string }>();
  /** Looked up and not hers: no second session.get for each of their events. */
  private notOwn = new Set<string>();
  /** Directory and title of sessions she created or looked up (the plugin's brief reads them). */
  private sessionInfos = new Map<string, { directory?: string; title?: string }>();
  /** One root per folder (see ensureRoot), valid for the client in `rootFor`. */
  private rootIds = new Map<string, string>();
  private rootFor: OpenCodeClient | null = null;
  private rootPromises = new Map<string, Promise<string>>();
  /** Root ids known under a previous client (a restarted server), rechecked before reuse. */
  private rootCandidates = new Map<string, string>();
  /** One event watcher per connected client, however many callers raced to connect. */
  private watching = false;
  /** The stream broke and a re-ensure is pending — still "ready" to the UI, not idle. */
  private reconnecting = false;
  /** An 'unavailable' error is on screen for the current outage — record it once, then a recovery. */
  private outageReported = false;
  /** shutdown() ran: no new watcher may start (an ensure still in flight must not revive it). */
  private stopped = false;
  /** Directories Yuri has sessions in — where to look for permissions and forms missed during a gap. */
  private directories = new Set<string>();
  /** Approvals opencode is waiting on, by request id (see permissions.ts). */
  private pending = new Map<string, PermissionRequest>();
  /** Permission or form ids whose ownership lookup is in flight (stream and catch-up overlap). */
  private resolving = new Set<string>();
  /** The last answer to an own session's permission — a reject ends its run (S3). */
  private lastReply = new Map<string, string>();
  /** Questions (v2 forms) her own sessions are waiting on, by form id. */
  private forms = new Map<string, YuriForm>();
  /** When each session last produced ANY event — what tells a slow turn from a hung one. */
  private lastActivity = new Map<string, number>();
  /** When each session's model first produced output; the idle cap only counts after it. */
  private stepStarted = new Map<string, number>();
  /** Runs waiting for their session.execution.* end. */
  private executions = new Map<string, ExecutionWaiter>();
  /** A running job's live transcript, fed each of its session's events. */
  private jobFeeds = new Map<string, (ev: any) => void>();
  /** A running think or job's live stages (onStage), fed each of its session's events. */
  private stageFeeds = new Map<string, (ev: any) => void>();
  /** A session stopped to ask for approval — shown as a toast in Yuri. */
  public onPermission: ((req: PermissionRequest) => void) | null = null;
  /** It was answered — here, in the opencode window, or by the session ending. */
  public onPermissionResolved: ((id: string, reply: string) => void) | null = null;
  /** One of her sessions asks the user a question. */
  public onForm: ((f: YuriForm) => void) | null = null;
  /** That question was answered or cancelled. */
  public onFormResolved: ((id: string) => void) | null = null;
  /** Ordered model candidates: primary first, then fallbacks. Empty → opencode default. */
  private models: BrainModel[] = [];
  /** `models` minus any opencode cannot run — checked once per configure(), and again after opencode
   *  says its providers changed. */
  private usable: BrainModel[] | null = null;
  /** The dropped models last reported, so a re-check does not raise the same toast again. */
  private droppedReported = '';
  /** Until then a server Yuri just started may still be loading its providers (0 = not a new server). */
  private providersSettleBy = 0;
  private sdkBroken = false;
  /** When the last start failed; the broken latch expires BROKEN_RETRY_MS later. */
  private brokenAt = 0;
  private downloading = false;
  private mismatch: { found: string | null; schema: boolean } | null = null;
  /** Bumped each time assertSchema refuses; a start that was in flight across one must not report ready. */
  private schemaRefusals = 0;
  private failureDetail?: string;
  private onStatusChange?: (status: ThinkerStatus) => void;
  /** undefined = not told yet (a start waits for it); null = there is none. */
  private endpoint: BrainEndpoint | null | undefined = undefined;
  private endpointWaiters: Array<() => void> = [];
  private legacyStopped = false;
  /** Start-time configuration problems, reported once per process (each restart would repeat them). */
  private noConnectorsReported = false;
  private noPluginReported = false;
  /** What the last start configured, so the after-start check only reports what should be there. */
  private expectPlugin = true;
  private expectMcp = true;
  private pluginReported = false;
  private mcpReported = false;
  private checkingExtensions = false;

  /**
   * Set the model candidates. The first is the primary; the rest are fallbacks
   * tried in order when a model errors (bad route, rate limit, gateway 500) before
   * finally dropping to opencode's own default. Empty → opencode default only.
   */
  configure(model?: BrainModel, fallbacks: BrainModel[] = []): void {
    this.models = [model, ...fallbacks].filter(
      (m): m is BrainModel => !!(m && m.providerID && m.modelID),
    );
    this.usable = null;
    this.droppedReported = '';
  }

  /**
   * Where Yuri's connector endpoint is. Her server's config is fixed when it starts, so
   * a start waits briefly for this (see startOwnServer); null means there is none.
   */
  setBrainEndpoint(ep: BrainEndpoint | null): void {
    this.endpoint = ep;
    const waiters = this.endpointWaiters;
    this.endpointWaiters = [];
    for (const w of waiters) w();
  }

  private thinkDir(): string {
    return this.deps.home ? defaultThinkDir(this.deps.home) : os.tmpdir();
  }

  /** v2 `model.list()` in the `{providers}` shape thinker-model.ts reads; null when unreadable. */
  private static providersOf(res: any): { providers: Array<{ id: string; name: string; models: Record<string, { name: string }> }> } | null {
    const list = Array.isArray(res?.data) ? res.data : Array.isArray(res) ? res : null;
    if (!list) return null;
    const byProvider = new Map<string, Record<string, { name: string }>>();
    for (const m of list) {
      if (!m || m.enabled === false || typeof m.providerID !== 'string' || typeof m.id !== 'string') continue;
      const models = byProvider.get(m.providerID) ?? {};
      models[m.id] = { name: typeof m.name === 'string' && m.name ? m.name : m.id };
      byProvider.set(m.providerID, models);
    }
    return { providers: [...byProvider].map(([id, models]) => ({ id, name: id, models })) };
  }

  /** Fetches client.model.list for the think directory, retrying briefly if plugins are still activating. */
  private async fetchModelList(client: OpenCodeClient): Promise<any> {
    // Settings asks for the provider list and the flat option list at once: share one request.
    const shared = this.modelListInFlight;
    if (shared && shared.client === client) return shared.promise;
    const promise = this.fetchModelListOnce(client).finally(() => {
      if (this.modelListInFlight?.promise === promise) this.modelListInFlight = null;
    });
    this.modelListInFlight = { client, promise };
    return promise;
  }

  private modelListInFlight: { client: OpenCodeClient; promise: Promise<any> } | null = null;

  /**
   * The model list to judge `wanted` against. opencode answers before its providers have loaded
   * (measured: "provider.updated" 5–8 s after the start), so on a server Yuri just started a
   * missing model is not believed yet: the list is read again until the model shows up or the
   * server has had PROVIDER_SETTLE_MS. A list read in that gap dropped the pinned model, and the
   * verdict was kept for the whole run.
   */
  private async settledModelList(client: OpenCodeClient, wanted: BrainModel[]): Promise<any> {
    let res = await this.fetchModelList(client);
    while (
      wanted.length && Date.now() < this.providersSettleBy && !this.stopped
      && runnableModels(wanted, OpencodeBrain.providersOf(res)).dropped.length
    ) {
      await new Promise((r) => setTimeout(r, PROVIDER_POLL_MS));
      res = await this.fetchModelList(client);
    }
    return res;
  }

  private async fetchModelListOnce(client: OpenCodeClient): Promise<any> {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await client.model.list({ location: { directory: this.thinkDir() } });
      } catch (err) {
        if (/activating/i.test(errText(err)) && attempt < 2 && !this.stopped && this.client === client) {
          await new Promise((r) => setTimeout(r, 1500));
          continue;
        }
        throw err;
      }
    }
  }

  /**
   * The configured candidates opencode can actually run. Checked against its model list
   * once per configure(), so a pin to a model it doesn't have is skipped instead of
   * costing a failed attempt on every think. Surfaced once, as a toast — the pin lives in
   * ~/.yuri/config.json and only the user can fix it.
   */
  private async usableModels(client: OpenCodeClient): Promise<BrainModel[]> {
    if (this.usable) return this.usable;
    if (this.models.length === 0) return (this.usable = []);
    let res: any = null;
    try {
      res = await this.settledModelList(client, this.models);
    } catch (err) {
      // Unknown is not "unusable": keep the pin and let the fallback chain cope.
      console.warn('[YURI:brain] could not read opencode models; using pin as-is:', errText(err));
      return this.models;
    }
    const { keep, dropped } = runnableModels(this.models, OpencodeBrain.providersOf(res));
    const names = dropped.map((m) => `${m.providerID}/${m.modelID}`).join(', ');
    if (dropped.length && names !== this.droppedReported) {
      this.droppedReported = names;
      console.warn(`[YURI:brain] skipping thinker model(s) opencode cannot run: ${names}`);
      activityLog.record({
        kind: 'error', status: 'failed', title: 'Thinker model not available',
        detail: `opencode has no provider/model for ${names}, so ${keep.length ? 'the rest of the pin' : "opencode's default model"} is used instead. Fix or remove ai.thinker in ~/.yuri/config.json.`,
      });
    }
    return (this.usable = keep);
  }

  /** Every provider/model Yuri's opencode can run, for the Settings dropdown.
   *  Null when opencode can't be reached. */
  async listModels(): Promise<ThinkerProviderModels[] | null> {
    const client = await this.ensureServer();
    if (!client) return null;
    try {
      return listProviderModels(OpencodeBrain.providersOf(await this.fetchModelList(client)));
    } catch (err) {
      console.warn('[YURI:brain] could not list opencode models:', errText(err));
      return null;
    }
  }

  /** v2 `model.list()` entries; null when unreadable. */
  private async modelEntries(client: OpenCodeClient, wanted: BrainModel[] = []): Promise<any[] | null> {
    try {
      const res: any = await this.settledModelList(client, wanted);
      return Array.isArray(res?.data) ? res.data : Array.isArray(res) ? res : null;
    } catch (err) {
      console.warn('[YURI:brain] could not read opencode models:', errText(err));
      return null;
    }
  }

  /** Every model opencode can run as `provider/model`, with the efforts its variants offer (R9). */
  async listModelOptions(): Promise<BrainModelOption[] | null> {
    const client = await this.ensureServer();
    if (!client) return null;
    const list = await this.modelEntries(client);
    if (!list) return null;
    return list
      .filter((m) => m && m.enabled !== false && typeof m.providerID === 'string' && typeof m.id === 'string')
      .map((m) => {
        const ids = Array.isArray(m.variants) ? m.variants.map((v: any) => v?.id) : [];
        return {
          model: `${m.providerID}/${m.id}`,
          label: typeof m.name === 'string' && m.name ? m.name : m.id,
          efforts: REASONING_EFFORTS.filter((e): e is ReasoningEffort => e !== 'default' && ids.includes(e)),
        };
      })
      .sort((a, b) => a.model.localeCompare(b.model));
  }

  /**
   * What a run's TierModel means (R1/R2/R9). No tier, `''` or the deep pin → today's chain; any
   * other model → that model alone, refused with BrainUnavailable(modelUnavailable) when opencode
   * lists it as not runnable. An effort becomes the model's variant only when the model lists a
   * variant of that name; otherwise it runs without one and the Activity log says so, once.
   */
  private async planTier(client: OpenCodeClient, tier: TierModel | undefined): Promise<TierPlan> {
    if (!tier) return NO_TIER;
    const spec = parseTierModel(tier.model);
    const pin = this.models[0];
    const only = spec.model && !(pin && modelKey(pin) === modelKey(spec.model)) ? spec.model : null;
    if (tier.model && !spec.model) throw new BrainUnavailable(`"${tier.model}" is not a provider/model opencode can run`, true);
    const want = spec.variant ?? (tier.effort && tier.effort !== 'default' ? tier.effort : undefined);
    if (!only && !want) return NO_TIER;
    const list = await this.modelEntries(client, only ? [only] : []);
    if (only && list) {
      const { keep } = runnableModels([only], OpencodeBrain.providersOf(list));
      if (!keep.length) throw new BrainUnavailable(`opencode has no provider/model for ${modelKey(only)}`, true);
    }
    const variants = new Map<string, string>();
    if (want) {
      const targets = only ? [only] : await this.usableModels(client);
      const missing: string[] = targets.length ? [] : ["opencode's default model"];
      for (const m of targets) {
        const entry = list?.find((e) => e?.providerID === m.providerID && e?.id === m.modelID);
        const ids = Array.isArray(entry?.variants) ? entry.variants.map((v: any) => v?.id) : [];
        if (ids.includes(want)) variants.set(modelKey(m), want);
        else missing.push(modelKey(m));
      }
      if (missing.length) {
        activityLog.record({ kind: 'think', status: 'info', title: `effort ${want} isn't available for ${missing.join(', ')}` });
      }
    }
    return { only, variants };
  }

  private static withVariant(m: BrainModel, plan: TierPlan): BrainModel & { variant?: string } {
    const variant = plan.variants.get(modelKey(m));
    return variant ? { ...m, variant } : m;
  }

  /** Why the thinker is unavailable, if it is. Surfaced in the UI. */
  get status(): ThinkerStatus {
    if (this.client || this.reconnecting) return { state: 'ready', binary: this.binaryPath };
    if (this.downloading) return { state: 'downloading' };
    if (this.mismatch) return { state: 'version_mismatch', found: this.mismatch.found, schema: this.mismatch.schema };
    if (this.sdkBroken) return { state: 'failed', binary: this.binaryPath, detail: this.failureDetail };
    return { state: 'idle', binary: this.binaryPath };
  }

  private awaitEndpoint(ms: number): Promise<{ ep: BrainEndpoint | null; timedOut: boolean }> {
    if (this.endpoint !== undefined) return Promise.resolve({ ep: this.endpoint, timedOut: false });
    return new Promise((resolve) => {
      const done = () => { clearTimeout(timer); resolve({ ep: this.endpoint ?? null, timedOut: false }); };
      const timer = setTimeout(() => {
        this.endpointWaiters = this.endpointWaiters.filter((w) => w !== done);
        resolve({ ep: null, timedOut: true });
      }, ms);
      timer.unref?.();
      this.endpointWaiters.push(done);
    });
  }

  /**
   * Start (or reuse) Yuri's own server: the binary (the user's installed opencode 2.x, else the
   * pinned build), then — once per process — the old v1 shared server, which also used port
   * 4196, then the v2 server with her config.
   */
  private async startOwnServer(): Promise<{ url: string; password: string }> {
    const ops = this.ops;
    if (!ops) throw new Error("Yuri's opencode server is not configured");
    // Only the start of a download is announced: its end is followed by the connect,
    // which reports ready or failed itself (an `idle` in between would flicker).
    const binary = await ops.ensureBinary((s) => {
      const was = this.downloading;
      this.downloading = s === 'downloading';
      if (this.downloading && !was) this.onStatusChange?.(this.status);
    });
    this.downloading = false;
    this.binaryPath = binary.bin;
    this.noteVersionDrift(binary);
    if (this.stopped) throw new Error(SHUT_DOWN);
    if (!this.legacyStopped) {
      this.legacyStopped = true;
      try {
        if (await ops.stopLegacy()) console.log('[YURI:brain] stopped the old v1 opencode server');
      } catch (err) {
        console.warn('[YURI:brain] could not stop the old v1 opencode server:', errText(err));
      }
    }

    const { ep, timedOut } = await this.awaitEndpoint(ENDPOINT_WAIT_MS);
    // shutdown() releases this wait; a start it released must not spawn a server nobody stops.
    if (this.stopped) throw new Error(SHUT_DOWN);
    // A later start must not wait again: none until setBrainEndpoint says otherwise.
    if (timedOut && this.endpoint === undefined) this.endpoint = null;
    if (timedOut && !this.noConnectorsReported) {
      this.noConnectorsReported = true;
      activityLog.record({
        kind: 'error', status: 'failed', title: "opencode · started without Yuri's connectors",
        detail: "Yuri's connector endpoint wasn't ready within 10 s, so her opencode server started without her plugin and connectors. Restart Yuri to bring them back.",
      });
    }
    let config: Record<string, unknown>;
    let pluginPath: string | null = null;
    if (ep) {
      pluginPath = ops.pluginPath();
      config = buildBrainConfig({
        pluginPath: pluginPath ?? '',
        endpoint: { url: ep.mcpUrl, token: ep.token },
        pluginToken: ep.pluginToken,
        endpointBase: ep.base,
      });
      if (!pluginPath) delete config.plugins;
      if (!pluginPath && !this.noPluginReported) {
        this.noPluginReported = true;
        activityLog.record({
          kind: 'error', status: 'failed', title: "opencode · Yuri's plugin is missing",
          detail: 'Her opencode plugin (packages/opencode-plugin/dist, or opencode-plugin in the app) was not found, so her opencode server runs without her memory tools and approval policy. Build it with `pnpm --filter @yuri/opencode-plugin build`.',
        });
      }
    } else {
      // Still keep the user's own Reach entry out of her server (it would loop back into her).
      config = { mcp: { servers: { 'yuri-notch': DISABLED_REACH } } };
    }
    this.expectPlugin = !!pluginPath;
    this.expectMcp = !!ep;

    const env = brainServerEnv({ password: ops.password(), home: this.deps.home ?? os.homedir(), config, base: process.env });
    const { url, password, note, reused } = await ops.ensure(binary, env, ops.port());
    if (this.stopped) {
      // Shut down while it started: stop it rather than leave it running unowned.
      await ops.stop().catch(() => {});
      throw new Error(SHUT_DOWN);
    }
    if (note) activityLog.record({ kind: 'system', status: 'info', title: 'opencode · server moved', detail: note });
    return { url, password, ...(reused ? {} : { startedAt: Date.now() }) };
  }

  /**
   * Her client is built for OPENCODE_VERSION; the user's installed opencode may be another minor.
   * The v2 API is experimental, so that is worth saying — once per version, never a refusal.
   */
  private noteVersionDrift(binary: BrainBinary): void {
    if (binary.source !== 'installed' || !minorDiffers(binary.version, OPENCODE_VERSION)) return;
    if (this.driftNoted === binary.version) return;
    this.driftNoted = binary.version;
    activityLog.record({
      kind: 'system', status: 'info', title: 'opencode · version differs',
      detail: `Yuri runs your installed opencode ${binary.version}; she was built for ${OPENCODE_VERSION}. If her thinks or jobs start failing, update Yuri.`,
    });
  }

  /** Connect to Yuri's server once (starting it if needed). Null if it can't. */
  async ensureServer(): Promise<OpenCodeClient | null> {
    // After shutdown() nothing may start her server again (it was just stopped).
    if (this.stopped) return null;
    // A failed start is retried once the latch expires (see BROKEN_RETRY_MS), not on every call.
    if (this.sdkBroken && Date.now() - this.brokenAt < BROKEN_RETRY_MS) return null;
    if (this.client) {
      if ((this.mcpReported || this.pluginReported) && !this.checkingExtensions && !this.stopped) {
        void this.checkExtensions(this.client);
      }
      return this.client;
    }

    // Memoized so concurrent callers share one start (never a double spawn); a failure
    // clears it so the next call retries.
    if (!this.serverPromise) {
      this.serverPromise = (async () => {
        const { url, password, startedAt } = await this.deps.ensureServer();
        this.providersSettleBy = startedAt ? startedAt + PROVIDER_SETTLE_MS : 0;
        const client = this.deps.makeClient(url, password);
        console.log(`[YURI:brain] opencode server ready at ${url}`);
        return { client, url, password };
      })();
    }
    const refusals = this.schemaRefusals;
    try {
      const { client, url, password } = await this.serverPromise;
      if (this.stopped) return null;
      if (this.schemaRefusals !== refusals) {
        // The schema check refused while this start was in flight: the mismatch it reported
        // stands, and the server that just came up runs against a schema it does not know.
        if (this.ops) await this.ops.stop().catch((e) => console.warn('[YURI:brain] could not stop the opencode server:', errText(e)));
        return null;
      }
      this.client = client;
      this.serverUrl = url;
      this.serverPassword = password;
      this.sdkBroken = false;
      this.failureDetail = undefined;
      this.reconnecting = false;
      this.mismatch = null;
      if (this.outageReported) {
        this.outageReported = false;
        activityLog.record({ kind: 'system', status: 'ok', title: 'opencode · reconnected' });
      }
      this.startWatcher();
      if (!this.stopped) void this.checkExtensions(client);
      this.onStatusChange?.(this.status);
      return client;
    } catch (err) {
      this.serverPromise = null;
      if (this.stopped) return null; // a start cut short by shutdown is not an outage
      this.noteStartFailure(err);
      return null;
    }
  }

  /** A start that failed (or a schema check that refused): one error per outage, then broken for a while. */
  private noteStartFailure(err: unknown): void {
    this.downloading = false;
    this.failureDetail = errText(err);
    const mismatch = err instanceof BrainVersionMismatch || (err as Error)?.name === 'BrainVersionMismatch';
    if (mismatch) this.mismatch = { found: (err as BrainVersionMismatch).found ?? null, schema: !!(err as BrainVersionMismatch).schema };
    console.error('[YURI:brain] Failed to start opencode:', this.failureDetail);
    // The watcher retries a lasting outage every backoff: one error per outage (CLAUDE.md §7).
    const first = !this.outageReported;
    if (first) {
      this.outageReported = true;
      activityLog.record({
        kind: 'error', status: 'failed', title: mismatch ? 'opencode · version mismatch' : 'opencode · unavailable',
        detail: mismatch
          ? (this.mismatch?.schema
            ? "Your opencode is newer than Yuri's. Yuri needs an update."
            : `Yuri's opencode didn't start (version ${this.mismatch?.found ?? 'unknown'}).`)
          : this.failureDetail,
      });
    }
    this.sdkBroken = true;
    this.brokenAt = Date.now();
    this.reconnecting = false;
    this.serverPromise = null;
    if (first) this.onStatusChange?.(this.status);
  }

  /**
   * The schema check again before each new session (cached ~30 s by the runtime): the user's own
   * opencode may have migrated the shared DB since her server started. On the pinned build that
   * is a mismatch: her server is stopped and she reports version_mismatch; new sessions are
   * refused until it is fixed. On the user's installed build it only means their opencode was
   * updated: her server is stopped and the session's own start brings it back on the new binary.
   */
  private async assertSchema(): Promise<void> {
    const ops = this.ops;
    if (!ops?.checkSchema) return;
    try {
      ops.checkSchema();
    } catch (err) {
      if (err instanceof BrainServerStale || (err as Error)?.name === 'BrainServerStale') {
        this.client = null;
        this.serverPromise = null;
        activityLog.record({
          kind: 'system', status: 'info', title: 'opencode · restarting on your updated opencode',
          detail: "Your opencode was updated and migrated its database, so Yuri restarts her opencode server on the new version. Work that was running in it stops.",
        });
        try { await ops.stop(); } catch (e) { console.warn('[YURI:brain] could not stop the opencode server:', errText(e)); }
        return;
      }
      const mismatch = err instanceof BrainVersionMismatch || (err as Error)?.name === 'BrainVersionMismatch';
      if (!mismatch) throw err;
      this.schemaRefusals++;
      const wasUp = !!this.client;
      this.client = null;
      this.serverPromise = null;
      // A different outage may already be on screen; the version problem still needs saying, once.
      if (!this.mismatch?.schema) this.outageReported = false;
      this.noteStartFailure(err);
      if (wasUp) {
        try { await ops.stop(); } catch (e) { console.warn('[YURI:brain] could not stop the opencode server:', errText(e)); }
      }
      throw err;
    }
  }

  /**
   * After a start: a failed `yuri` plugin means no memory tools and no approval policy; a
   * `yuri` MCP that is not connected means no connectors. Think and jobs keep working
   * either way, so these are reported (once per outage), never thrown. The MCP may still
   * be connecting right after a start (S2), and location plugins/MCP servers (like npx)
   * can take several seconds to activate.
   */
  private async checkExtensions(client: OpenCodeClient): Promise<void> {
    if (this.checkingExtensions) return;
    this.checkingExtensions = true;
    try {
      const location = { directory: this.thinkDir() };
      let state: string | undefined;
      // opencode loads a location's MCP servers lazily, after the user's own (often `npx …@latest`)
      // ones, so `yuri` can be absent for tens of seconds after a start. Absent or still connecting
      // is "not yet": keep polling until MCP_SETTLE_MS. Any other state is final and reported at once.
      const deadline = Date.now() + MCP_SETTLE_MS;

      for (;;) {
        if (this.client !== client || this.stopped) return;

        if (this.expectPlugin) {
          const res: any = await client.plugin.list({ location }).catch(() => null);
          const yuri = Array.isArray(res?.data) ? res.data.find((p: any) => p?.id === 'yuri') : undefined;
          if (yuri?.state?.status === 'failed') {
            if (!this.pluginReported) {
              this.pluginReported = true;
              activityLog.record({ kind: 'error', status: 'failed', title: `Yuri's opencode plugin didn't load: ${yuri.state.error ?? 'unknown error'}` });
            }
          } else if (res) {
            if (this.pluginReported) {
              this.pluginReported = false;
              activityLog.record({ kind: 'system', status: 'ok', title: 'opencode · plugin loaded' });
            }
          }
        }

        if (!this.expectMcp) return;

        const res: any = await client.mcp.list({ location }).catch(() => null);
        if (Array.isArray(res?.data)) {
          const yuriMcp = res.data.find((m: any) => m?.name === 'yuri');
          state = yuriMcp?.status?.status;
          if (state === 'connected') break;
          if (state !== undefined && state !== 'connecting' && state !== 'pending') break;
        }

        if (Date.now() >= deadline) break;
        await new Promise((r) => setTimeout(r, MCP_POLL_MS));
      }

      if (state === 'connected') {
        if (this.mcpReported) {
          this.mcpReported = false;
          activityLog.record({ kind: 'system', status: 'ok', title: "opencode · connectors connected" });
        }
        return;
      }

      if (!this.mcpReported) {
        this.mcpReported = true;
        activityLog.record({
          kind: 'error', status: 'failed', title: "opencode can't reach Yuri's connectors",
          detail: `The yuri MCP on her opencode server is ${state ?? 'missing'}, so thinks and jobs run without connectors.`,
        });
      }
    } finally {
      this.checkingExtensions = false;
    }
  }

  /** Retry a start that previously failed. */
  reset(): void {
    this.sdkBroken = false;
    this.brokenAt = 0;
    this.serverPromise = null;
    this.failureDetail = undefined;
  }

  /** Wire the daemon's "tell the UI" handler. */
  setOnStatusChange(fn: (status: ThinkerStatus) => void): void {
    this.onStatusChange = fn;
  }

  /** Record what a session.created / session.get says about whose a session is. */
  private learnSession(id: unknown, parentID: unknown, metadata: unknown): void {
    if (typeof id !== 'string' || !id) return;
    if (typeof parentID === 'string' && parentID) this.parents.set(id, parentID);
    const y = (metadata as { yuri?: { owner?: unknown; kind?: unknown; workers?: unknown; specialistId?: unknown } } | null)?.yuri;
    if (y?.owner === 'yuri') {
      const workers = Array.isArray(y.workers) ? y.workers.filter(isWorker) : undefined;
      this.ownMeta.set(id, {
        ...(typeof y.kind === 'string' ? { kind: y.kind } : {}),
        ...(workers ? { workers } : {}),
        ...(typeof y.specialistId === 'string' ? { specialistId: y.specialistId } : {}),
      });
      this.notOwn.delete(id);
    }
  }

  /**
   * The session a run's spend belongs to: a subagent's child session rolls up to the run's session,
   * which is the topmost ancestor below her per-folder root (roots are never prompted).
   */
  private spendOwner(id: string): string {
    let cur = id;
    for (let depth = 0; depth < 16; depth++) {
      const parent = this.parents.get(cur);
      if (!parent || this.ownMeta.get(parent)?.kind === 'root') return cur;
      cur = parent;
    }
    return cur;
  }

  /** Whether Yuri created this session: in memory, by its metadata, or through a parent that is hers. */
  isOwnSession(id: string): boolean {
    let cur: string | undefined = id;
    for (let depth = 0; cur && depth < 16; depth++) {
      if (isOwnPermission(cur, this.ownSessions) || this.ownMeta.has(cur)) return true;
      cur = this.parents.get(cur);
    }
    return false;
  }

  /** isOwnSession, asking the server about a session (and its parents) not seen yet. */
  private async resolveOwnership(id: string, depth = 0): Promise<boolean> {
    if (this.isOwnSession(id)) return true;
    if (this.notOwn.has(id) || depth > 8) return false;
    const client = this.client;
    if (!client) return false;
    let info: any = null;
    try {
      info = await client.session.get({ sessionID: id });
    } catch (err) {
      if (!isNotFound(err)) return false; // unknown, not "not hers": the next event asks again
    }
    this.learnSession(info?.id ?? id, info?.parentID, info?.metadata);
    if (this.isOwnSession(id)) return true;
    if (typeof info?.parentID === 'string' && info.parentID && (await this.resolveOwnership(info.parentID, depth + 1))) return true;
    this.notOwn.add(id);
    return false;
  }

  /**
   * The never-prompted "Yuri" root session that every session of hers in `directory` hangs
   * under (S1: the user's `serve --service` resumes suspended TOP-LEVEL sessions, never
   * children). One per folder: a v2 child runs in its parent's folder whatever location it is
   * created with, and `session.move` on a child leaves it there, so one root for everything put
   * every think, job and study in the think folder. Recorded per folder in
   * ~/.yuri/opencode-brain-root.json (per database, kept when the server stops); a recorded or
   * listed root is used only when it is still a live root IN that folder, else a new one is made.
   */
  private async ensureRoot(client: OpenCodeClient, directory: string): Promise<string> {
    const dir = path.resolve(directory);
    if (this.rootFor !== client) {
      // Another client (a restarted server): known ids are only candidates now, checked below.
      this.rootFor = client;
      for (const [d, id] of this.rootIds) this.rootCandidates.set(d, id);
      this.rootIds.clear();
    }
    const known = this.rootIds.get(dir);
    if (known) return known;
    let pending = this.rootPromises.get(dir);
    if (!pending) {
      pending = this.findOrCreateRoot(client, dir).then((id) => {
        // A stale client's result must not touch the current client's maps: its candidate for
        // this folder is still to be checked against the new server.
        if (this.rootFor === client) {
          this.rootIds.set(dir, id);
          this.rootCandidates.delete(dir);
        }
        this.ownMeta.set(id, { kind: 'root' });
        if (this.deps.home) {
          try { writeBrainRoot(this.deps.home, userOpencodeDb(this.deps.home), dir, id, this.thinkDir()); }
          catch (err) { console.warn('[YURI:brain] could not record the root session:', errText(err)); }
        }
        return id;
      });
      const settle = pending;
      this.rootPromises.set(dir, settle);
      void settle.then(
        () => { if (this.rootPromises.get(dir) === settle) this.rootPromises.delete(dir); },
        () => { if (this.rootPromises.get(dir) === settle) this.rootPromises.delete(dir); },
      );
    }
    return pending;
  }

  private async findOrCreateRoot(client: OpenCodeClient, dir: string): Promise<string> {
    const cached = this.rootCandidates.get(dir)
      ?? (this.deps.home ? readBrainRoot(this.deps.home, userOpencodeDb(this.deps.home), dir, this.thinkDir()) : null);
    if (cached) {
      try {
        const info: any = await client.session.get({ sessionID: cached });
        if (isRootIn(info, dir)) return this.acceptRoot(info, cached, dir);
      } catch (err) {
        if (!isNotFound(err)) throw err;
      }
    }
    // Top-level, unarchived, in this folder: the user's own "Yuri"-titled sessions may match
    // the search too, so only the root's metadata (and its folder) is trusted.
    const listed: any = await client.session
      .list({ parentID: null, directory: dir, search: 'Yuri', archived: false, limit: 50 })
      .catch(() => null);
    const found = Array.isArray(listed?.data) ? listed.data.find((s: any) => isRootIn(s, dir)) : undefined;
    if (typeof found?.id === 'string') return this.acceptRoot(found, found.id as string, dir);
    const root = await client.session.create({
      title: 'Yuri',
      location: { directory: dir },
      metadata: { yuri: { owner: 'yuri', kind: 'root' } },
    });
    if (typeof root?.id !== 'string' || !root.id) throw new Error('opencode created a root session with no id');
    return root.id;
  }

  /**
   * A reused root may be stored under another spelling of `dir` (it matched by realpath, see
   * sameDirectory), and its children run in the ROOT's folder: that spelling is where their
   * permissions and forms are listed, so reconcile must look there too.
   */
  private acceptRoot(info: any, id: string, dir: string): string {
    const stored = info?.location?.directory;
    if (typeof stored === 'string' && stored) this.directories.add(path.resolve(stored));
    return id;
  }

  /**
   * Create one of Yuri's sessions: a child of her root, titled `Yuri · <title>`, tagged
   * `metadata.yuri`, with the profile's explicit permission rules (never v2's defaults).
   */
  async createSession(o: CreateSessionOptions): Promise<string> {
    await this.assertSchema();
    const client = await this.ensureServer();
    if (!client) throw new Error("Yuri's opencode server is not running");
    // As given (path.resolve only, symlinks kept): it is the folder the session runs in.
    const directory = path.resolve(o.directory);
    const root = await this.ensureRoot(client, directory);
    this.directories.add(directory);
    const yuri: Record<string, string | string[]> = { owner: 'yuri', kind: o.kind };
    if (o.workers) yuri.workers = o.workers;
    if (o.jobId) yuri.jobId = o.jobId;
    if (o.routineRunId) yuri.routineRunId = o.routineRunId;
    if (o.specialistId) yuri.specialistId = o.specialistId;
    const info = await client.session.create({
      parentID: root,
      title: `Yuri · ${o.title}`,
      location: { directory },
      ...(o.agent ? { agent: o.agent } : {}),
      ...(o.model ? { model: { id: o.model.modelID, providerID: o.model.providerID, ...(o.model.variant ? { variant: o.model.variant } : {}) } } : {}),
      metadata: { yuri },
      permissions: profileRules(o.profile),
    });
    const id = info?.id;
    if (typeof id !== 'string' || !id) throw new Error('opencode created a session with no id');
    this.ownSessions.add(id);
    this.learnSession(id, root, { yuri });
    this.sessionInfos.set(id, { directory, title: o.title });
    return id;
  }

  /** A session's directory and task title: what it was created with, else asked of the server. */
  async sessionInfo(sessionId: string): Promise<{ directory?: string; title?: string } | null> {
    const known = this.sessionInfos.get(sessionId);
    if (known) return known;
    const client = this.client;
    if (!client) return null;
    try {
      const info: any = await client.session.get({ sessionID: sessionId });
      const directory = typeof info?.location?.directory === 'string' ? info.location.directory : undefined;
      const title = typeof info?.title === 'string' ? info.title.replace(/^Yuri · /, '') : undefined;
      const got = { ...(directory ? { directory } : {}), ...(title ? { title } : {}) };
      if (this.sessionInfos.size > 500) this.sessionInfos.clear();
      this.sessionInfos.set(sessionId, got);
      return got;
    } catch {
      return null;
    }
  }

  /** Which of the user's CLI agents a session may hand work to (its metadata.yuri.workers). */
  async sessionWorkers(sessionId: string): Promise<Worker[]> {
    const known = this.ownMeta.get(sessionId);
    if (known?.workers) return known.workers;
    const client = this.client ?? (await this.ensureServer());
    if (!client) return [];
    try {
      const info: any = await client.session.get({ sessionID: sessionId });
      this.learnSession(info?.id ?? sessionId, info?.parentID, info?.metadata);
      return this.ownMeta.get(sessionId)?.workers ?? [];
    } catch {
      return [];
    }
  }

  /** A session's metadata.yuri.kind, from what she created or learned, else asked of the server. */
  async sessionKind(sessionId: string): Promise<string | undefined> {
    const known = this.ownMeta.get(sessionId);
    if (known?.kind) return known.kind;
    const client = this.client ?? (await this.ensureServer());
    if (!client) return undefined;
    try {
      const info: any = await client.session.get({ sessionID: sessionId });
      this.learnSession(info?.id ?? sessionId, info?.parentID, info?.metadata);
      return this.ownMeta.get(sessionId)?.kind;
    } catch {
      return undefined;
    }
  }

  /** A session's trusted specialist tag, read from the metadata Yuri wrote when creating it. */
  async sessionSpecialistId(sessionId: string): Promise<string | undefined> {
    const known = this.ownMeta.get(sessionId);
    if (known?.specialistId) return known.specialistId;
    const client = this.client ?? (await this.ensureServer());
    if (!client) return undefined;
    try {
      const info: any = await client.session.get({ sessionID: sessionId });
      this.learnSession(info?.id ?? sessionId, info?.parentID, info?.metadata);
      return this.ownMeta.get(sessionId)?.specialistId;
    } catch {
      return undefined;
    }
  }

  /**
   * How to reach the server's web UI (served at its root), starting the server if it
   * isn't up. Null when it can't start.
   */
  async webAccess(): Promise<{ url: string; username: string; password: string } | null> {
    const client = await this.ensureServer();
    const password = this.serverPassword;
    if (!client || !this.serverUrl || !password) return null;
    return { url: this.serverUrl, username: 'opencode', password };
  }

  /**
   * "Open in terminal": the binary her server runs, attached to that server on one session, run in the
   * session's folder. The password goes in `env` only — argv is visible to every process.
   */
  openInTerminalCommand(sessionId: string, directory: string): { command: string; env: Record<string, string> } {
    if (!this.serverUrl || !this.serverPassword) throw new Error("Yuri's opencode server is not running");
    const bin = this.binaryPath ?? (this.deps.home ? brainBinaryPath(this.deps.home) : 'opencode');
    return {
      command: `cd ${shq(directory)} && ${shq(bin)} --server ${shq(this.serverUrl)} -s ${shq(sessionId)}`,
      env: { OPENCODE_PASSWORD: this.serverPassword },
    };
  }

  /**
   * Follow the server's event stream and track the approvals and questions it is waiting on.
   * Reconnects while this client is live; a stream that drops would otherwise leave every
   * later approval unanswered.
   */
  private startWatcher(): void {
    if (this.watching || this.stopped) return;
    this.watching = true;
    void this.superviseEvents();
  }

  /** Sleep that a shutdown cuts short. */
  private nap(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal.aborted) return resolve();
      const t = setTimeout(done, ms);
      function done() { clearTimeout(t); signal.removeEventListener('abort', done); resolve(); }
      signal.addEventListener('abort', done);
    });
  }

  /**
   * The ONE supervised event watcher. v2's `event.subscribe()` has no replay and no
   * reconnect, so this loop does the recovering: a failed stream forgets the client and
   * re-runs the start (which reuses the server or restarts it); a clean end resubscribes
   * the same client; both with 2 s → 30 s backoff. Every (re)subscribe reconciles what
   * was asked while nobody listened, or a job's approval would stall it to its timeout.
   */
  private async superviseEvents(): Promise<void> {
    const abort = (this.eventAbort = new AbortController());
    let backoff = 2000;
    while (this.watching && !abort.signal.aborted) {
      let client = this.client;
      if (!client) {
        // A failed start marks the server broken; this loop is what retries it.
        this.sdkBroken = false;
        client = await this.ensureServer();
        if (!client) {
          await this.nap(backoff, abort.signal);
          backoff = Math.min(backoff * 2, 30_000);
          continue;
        }
      }
      const started = Date.now();
      let failed = false;
      try {
        const it = client.event.subscribe({ signal: abort.signal })[Symbol.asyncIterator]();
        // Asks for the first event (the stream starts connecting) and reads the catch-up lists
        // alongside it. Nothing orders the two: an ask may arrive on both, which offerPermission
        // and offerForm dedupe by id, and one asked between the list and the stream opening is
        // only caught by the next reconcile.
        const first = it.next();
        void this.reconcile(client);
        for (let r = await first; !r.done; r = await it.next()) {
          if (this.client !== client) break;
          this.dispatchEvent(r.value);
        }
      } catch (err) {
        failed = true;
        if (!abort.signal.aborted) console.warn('[YURI:brain] opencode event stream failed:', errText(err));
      }
      if (abort.signal.aborted || !this.watching) return;
      if (failed && this.client === client) {
        console.warn('[YURI:brain] opencode event stream lost — reconnecting');
        this.reconnecting = true;
        this.client = null;
        this.serverPromise = null;
      }
      if (Date.now() - started > 30_000) backoff = 2000; // it was healthy for a while
      await this.nap(backoff, abort.signal);
      backoff = Math.min(backoff * 2, 30_000);
    }
  }

  /**
   * After (re)subscribing: own-session permissions and forms asked while we were not
   * listening (both lists are per location), and runs that ended unseen — their newest
   * `idle` message carries the outcome.
   */
  private async reconcile(client: OpenCodeClient): Promise<void> {
    for (const directory of [...this.directories]) {
      const location = { directory };
      // Only cards handed on before a list was read can be judged by it; a newer ask is not in it yet.
      const permsBefore = [...this.pending.values()].filter((p) => inDirectory(p.directory, directory)).map((p) => p.id);
      const perms: any = await client.permission.request.list({ location }).catch(() => null);
      if (this.client !== client) return;
      if (Array.isArray(perms?.data)) {
        // Answered or ended while nobody listened: its permission.replied is never re-sent.
        const listed = new Set(perms.data.map((p: any) => p?.id));
        for (const id of permsBefore) if (!listed.has(id)) this.permissionGone(id);
        for (const p of perms.data) this.dispatchEvent({ type: 'permission.asked', location, data: p });
      }
      const formsBefore = [...this.forms.values()].filter((f) => inDirectory(f.directory, directory)).map((f) => f.id);
      const forms: any = await client.form.list({ location }).catch(() => null);
      if (this.client !== client) return;
      if (Array.isArray(forms?.data)) {
        const listed = new Set(forms.data.map((f: any) => f?.id));
        for (const id of formsBefore) if (!listed.has(id)) this.formGone(id);
        for (const f of forms.data) this.dispatchEvent({ type: 'form.created', location, data: { form: f } });
      }
    }
    if (this.executions.size === 0) return;
    const active: Record<string, unknown> | null = await client.session.active().catch(() => null);
    if (!active) return;
    for (const [sid, w] of [...this.executions]) {
      if (sid in active) continue;
      const end = await this.endFromServer(client, sid, w.since);
      if (end) this.endExecution(sid, end);
    }
  }

  /** A pending approval the server no longer lists: its card goes the way a replied one does. */
  private permissionGone(id: string): void {
    if (!this.pending.delete(id)) return;
    try { this.onPermissionResolved?.(id, 'expired'); } catch (e) { console.error('[YURI:brain] onPermissionResolved failed:', e); }
  }

  /** A pending question the server no longer lists (replied or cancelled unseen). */
  private formGone(id: string): void {
    if (!this.forms.delete(id)) return;
    try { this.onFormResolved?.(id); } catch (e) { console.error('[YURI:brain] onFormResolved failed:', e); }
  }

  /**
   * How a run that is no longer active ended, read from the server: a session that no
   * longer exists fails at once (rather than at the job's cap), else the newest `idle`
   * message since the run began carries the outcome. Null when it says nothing yet.
   */
  private async endFromServer(client: OpenCodeClient, sessionId: string, since: number): Promise<ExecutionEnd | null> {
    try {
      await client.session.get({ sessionID: sessionId });
    } catch (err) {
      return isNotFound(err) ? { outcome: 'failed', error: SESSION_GONE } : null;
    }
    const res: any = await client.message.list({ sessionID: sessionId, limit: 5, order: 'desc' }).catch(() => null);
    const idle = Array.isArray(res?.data) ? res.data.find((m: any) => m?.type === 'idle') : undefined;
    const outcome = idle?.outcome;
    if ((outcome === 'succeeded' || outcome === 'failed' || outcome === 'interrupted') && (idle.time?.created ?? 0) >= since) return { outcome };
    return null;
  }

  /** Register before prompting, so an end that arrives first is not missed. */
  private watchExecution(sessionId: string, since = Date.now()): Promise<ExecutionEnd> {
    const existing = this.executions.get(sessionId);
    if (existing) return existing.promise;
    let resolve!: (e: ExecutionEnd) => void;
    const promise = new Promise<ExecutionEnd>((r) => { resolve = r; });
    this.executions.set(sessionId, { since, resolve, promise });
    return promise;
  }

  private endExecution(sessionId: string, end: ExecutionEnd): void {
    const w = this.executions.get(sessionId);
    if (!w) return;
    this.executions.delete(sessionId);
    w.resolve(end);
  }

  /**
   * One event off the stream. The database is shared, so only sessions that are Yuri's get
   * her toasts, forms and auto-approval; anything else is ignored here.
   * @internal exposed for tests
   */
  dispatchEvent(ev: any): void {
    const type = typeof ev?.type === 'string' ? ev.type : '';
    const d = ev?.data ?? {};
    const sid = eventSessionId(ev);
    if (type === 'session.created') this.learnSession(d.sessionID, d.parentID, d.metadata);
    // Its providers changed (loaded late, a sign-in, a new catalog): a model dropped before may run now.
    if (type === 'provider.updated') this.usable = null;
    if (sid) {
      const now = Date.now();
      this.lastActivity.set(sid, now);
      if (type === 'session.step.started' && !this.stepStarted.has(sid)) this.stepStarted.set(sid, now);
      // Every think and job adds a session; forget the long-finished ones.
      if (this.lastActivity.size > 200) {
        for (const [k, t] of this.lastActivity) {
          if (now - t > 60 * 60_000) { this.lastActivity.delete(k); this.stepStarted.delete(k); this.lastReply.delete(k); }
        }
      }
    }
    // The DB is shared with the user's own sessions, which nobody takes: tally only hers.
    if (type === 'session.step.ended' && typeof d.sessionID === 'string' && this.isOwnSession(d.sessionID)) {
      const u = fromOpencodeStep(d);
      if (u) this.tally.add(this.spendOwner(d.sessionID), u);
    }
    if (sid) {
      const feed = this.jobFeeds.get(sid);
      if (feed) {
        try { feed(ev); } catch (e) { console.error('[YURI:brain] job progress failed:', e); }
      }
      const stages = this.stageFeeds.get(sid);
      if (stages) {
        try { stages(ev); } catch (e) { console.error('[YURI:brain] stage progress failed:', e); }
      }
    }
    if (sid && (type === 'session.execution.succeeded' || type === 'session.execution.failed' || type === 'session.execution.interrupted')) {
      const outcome = type.slice('session.execution.'.length) as ExecutionEnd['outcome'];
      this.endExecution(sid, {
        outcome,
        ...(typeof d.error?.message === 'string' ? { error: d.error.message } : {}),
        ...(typeof d.reason === 'string' ? { reason: d.reason } : {}),
      });
      return;
    }
    const req = toPermissionRequest(ev);
    if (req) {
      this.offerPermission(req);
      return;
    }
    const done = toPermissionReplied(ev);
    if (done) {
      if (sid && this.isOwnSession(sid)) this.lastReply.set(sid, done.reply);
      if (this.pending.delete(done.id)) {
        try { this.onPermissionResolved?.(done.id, done.reply); } catch (e) { console.error('[YURI:brain] onPermissionResolved failed:', e); }
      }
      return;
    }
    const form = toYuriForm(ev);
    if (form) {
      this.offerForm(form);
      return;
    }
    if ((type === 'form.replied' || type === 'form.cancelled') && typeof d.id === 'string' && this.forms.delete(d.id)) {
      try { this.onFormResolved?.(d.id); } catch (e) { console.error('[YURI:brain] onFormResolved failed:', e); }
    }
  }

  private offerPermission(req: PermissionRequest): void {
    if (this.pending.has(req.id)) return; // already shown (the catch-up list overlaps the stream)
    const deliver = () => {
      if (this.pending.has(req.id)) return;
      this.pending.set(req.id, req);
      try { this.onPermission?.(req); } catch (e) { console.error('[YURI:brain] onPermission failed:', e); }
    };
    if (this.isOwnSession(req.sessionId)) return deliver();
    if (this.resolving.has(req.id)) return;
    this.resolving.add(req.id);
    void this.resolveOwnership(req.sessionId).then((own) => { if (own) deliver(); }).finally(() => this.resolving.delete(req.id));
  }

  private offerForm(form: YuriForm): void {
    if (this.forms.has(form.id)) return;
    const deliver = () => {
      if (this.forms.has(form.id)) return;
      this.forms.set(form.id, form);
      try { this.onForm?.(form); } catch (e) { console.error('[YURI:brain] onForm failed:', e); }
    };
    if (this.isOwnSession(form.sessionId)) return deliver();
    if (this.resolving.has(form.id)) return;
    this.resolving.add(form.id);
    void this.resolveOwnership(form.sessionId).then((own) => { if (own) deliver(); }).finally(() => this.resolving.delete(form.id));
  }

  /** Newest messages of a session (v2 lists newest first). */
  private async recentMessages(client: OpenCodeClient, sessionId: string, limit = 50): Promise<any[] | null> {
    const res: any = await client.message.list({ sessionID: sessionId, limit, order: 'desc' }).catch(() => null);
    return Array.isArray(res?.data) ? res.data : null;
  }

  /** What a finished session amounts to (sessionDigest), for Yuri's memory. */
  async digestSession(sessionId: string, _directory: string): Promise<{ outcome: string; files: string[]; compacted: boolean } | null> {
    const client = this.client;
    if (!client) return null;
    const [ms, df] = await Promise.all([
      this.recentMessages(client, sessionId, 200),
      client.session.diff({ sessionID: sessionId }).catch(() => null),
    ]);
    if (!ms) return null;
    const diffs = Array.isArray(df) ? df : Array.isArray((df as any)?.data) ? (df as any).data : [];
    return sessionDigest(ms, diffs);
  }

  /** Whether this approval id is one of hers that is waiting. */
  ownsPermission(id: string): boolean {
    return this.pending.has(id);
  }

  /** Whether this form id (raw or the UI's `yuri-form-` id) is one of hers that is waiting. */
  ownsForm(id: string): boolean {
    return this.forms.has(isYuriFormId(id) ? id.slice('yuri-form-'.length) : id);
  }

  /** Approvals still waiting for an answer, oldest first. */
  listPermissions(): PermissionRequest[] {
    return [...this.pending.values()].sort((a, b) => a.askedAt - b.askedAt);
  }

  /** Answer an approval. opencode then emits permission.replied, which clears it. */
  async replyPermission(id: string, reply: PermissionReply): Promise<{ ok: boolean; error?: string }> {
    const req = this.pending.get(id);
    if (!req) return { ok: false, error: 'That request was already answered or has expired.' };
    // Not this.client: it is briefly null while the watcher reconnects, and the server is up.
    const client = await this.ensureServer();
    if (!client) return { ok: false, error: "Yuri's opencode server is not running." };
    try {
      await client.permission.reply({ sessionID: req.sessionId, requestID: id, decision: reply });
      this.lastReply.set(req.sessionId, reply);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: errText(err) };
    }
  }

  /** Questions her sessions are waiting on, in the order they were asked. */
  listForms(): YuriForm[] {
    return [...this.forms.values()];
  }

  /** Answer one; accepts the raw form id or the UI's `yuri-form-` id. False when it did not land. */
  async replyForm(id: string, answers: Record<string, string | string[]>): Promise<boolean> {
    const formID = isYuriFormId(id) ? id.slice('yuri-form-'.length) : id;
    const form = this.forms.get(formID);
    if (!form) return false;
    const client = await this.ensureServer();
    if (!client) return false;
    try {
      const { answer } = formReplyBody(form, answers);
      await client.session.form.reply({ sessionID: form.sessionId, formID, answer });
      return true;
    } catch {
      return false;
    }
  }

  /** Warm the server and the root session ahead of the first real request. Best-effort. */
  async warm(): Promise<void> {
    try {
      const client = await this.ensureServer();
      if (client) await this.ensureRoot(client, this.thinkDir());
    } catch (err) {
      console.error('[YURI:brain] warm-up failed (will retry on demand):', errText(err));
    }
  }

  private async interrupt(client: OpenCodeClient, sessionId: string): Promise<void> {
    try { await (this.client ?? client).session.interrupt({ sessionID: sessionId }); } catch { /* already gone */ }
  }

  /** Think sessions are short and noisy in the user's list (they share the DB): archive them. */
  private archive(client: OpenCodeClient, sessionId: string): void {
    void (this.client ?? client).session.update({ sessionID: sessionId, archived: true }).catch((err) => {
      console.warn(`[YURI:brain] could not archive think session ${sessionId}:`, errText(err));
    });
  }

  async consult(task: string, context = '', options: ConsultOptions = {}): Promise<string> {
    const cwd = options.cwd || this.thinkDir();
    const timeoutMs = options.timeoutMs ?? 90_000;
    const prompt = options.harness
      ? buildBrief({ kind: 'think', task, workspace: cwd, profile: options.profile ?? 'readonly', budget: { timeoutMs } })
      : (context.trim()
          ? `${context.trim()}\n\n---\n\nUser request: ${task}\n\nAnswer directly and concisely. If this needs multi-step work, do the reasoning and give the final answer/result.`
          : task);

    // "(opencode default)" means NO pin reached opencode — it decides the model itself.
    // ~tokens is chars/4; if it keeps climbing across thinks, gatherContext is growing.
    const modelDesc = this.models.length
      ? this.models.map((m) => `${m.providerID}/${m.modelID}`).join(' → ')
      : '(opencode default)';
    const t0 = Date.now();
    console.log(
      `[YURI:brain] think start — model=${modelDesc}, prompt=${prompt.length} chars (~${Math.round(prompt.length / 4)} tokens), timeout=${timeoutMs / 1000}s`,
    );

    const client = await this.ensureServer();
    if (!client) return UNREACHABLE_TEXT;

    // Every attempt, in order — the same lines the console gets, but kept so the
    // Activity view can show WHY a think was slow or failed without a terminal.
    const trace: string[] = [];
    const sessions: string[] = [];
    const facts = () => ({
      models: modelDesc,
      prompt: `${prompt.length} chars (~${Math.round(prompt.length / 4)} tokens)`,
      timeout: `${timeoutMs / 1000}s`,
      duration: `${((Date.now() - t0) / 1000).toFixed(1)}s`,
      cwd,
      task: task.slice(0, 200),
    });
    try {
      const session = { profile: options.profile ?? 'readonly', ...(options.workers?.length ? { workers: options.workers } : {}) };
      const answer = await this.think(client, task, prompt, cwd, timeoutMs, session, trace, sessions);
      console.log(`[YURI:brain] think done in ${((Date.now() - t0) / 1000).toFixed(1)}s — model=${modelDesc}, answer=${answer.length} chars`);
      // It worked, but only after falling back — worth knowing, because every
      // think is paying for those failed attempts.
      if (trace.some((l) => /failed|hung/.test(l))) {
        activityLog.record({
          kind: 'think', status: 'info', title: 'think · answered after fallback',
          detail: trace.filter((l) => /failed|hung/.test(l)).length + ' model attempt(s) failed before one answered',
          debug: { trace, facts: facts() },
        });
      }
      return options.harness ? parseSpokenReply(answer).spoken : answer;
    } catch (err: any) {
      const msg = errText(err);
      trace.push(`gave up: ${msg}`);
      activityLog.record({
        kind: 'think', status: 'failed', title: 'think · failed',
        detail: `${msg === 'timeout' ? 'Timed out' : msg === 'provider-unavailable' ? 'Every model returned a provider error' : msg.slice(0, 120)} — ${task.slice(0, 80)}`,
        debug: { error: describeError(err), trace, facts: facts() },
      });
      if (msg === 'timeout') {
        // A timeout with NO preceding provider error means the request was ACCEPTED and
        // the upstream never answered — the model route is hanging, not rejecting.
        console.error(
          `[YURI:brain] think timed out after ${((Date.now() - t0) / 1000).toFixed(0)}s — model=${modelDesc}, prompt≈${Math.round(prompt.length / 4)} tokens.`,
        );
      } else if (msg === 'provider-unavailable') {
        console.error('[YURI:brain] opencode provider unavailable after retries');
      } else {
        console.error('[YURI:brain] think failed:', msg);
      }
      return spokenFailure(err);
    } finally {
      const usage = this.tally.take(sessions);
      if (usage && this.onSpend) {
        try {
          this.onSpend({ source: 'think', agent: 'opencode', refId: sessions[0], label: task.split('\n')[0], usage });
        } catch (e) { console.error('[YURI:brain] onSpend failed:', e); }
      }
      for (const s of sessions) this.archive(client, s);
    }
  }

  /**
   * One think on this brain, for the router: the task at the given tier (R1/R2/R9), every
   * attempt's session archived after. Throws BrainUnavailable (unreachable, schema, provider
   * errors on every model, a tier model opencode cannot run) or BrainTimeout; any other failure
   * as it came. A thrown error carries the run's `sessions` (see errorSessions) so its spend is
   * still booked. Records nothing in the Activity log beyond an unavailable effort: the caller does.
   */
  async attemptThink(req: ThinkRequest): Promise<{ text: string; sessions: string[] }> {
    const client = await this.ensureServer();
    if (!client) throw Object.assign(new BrainUnavailable(UNREACHABLE_MSG), { sessions: [] as string[] });
    const sessions: string[] = [];
    let single = false;
    try {
      const plan = await this.planTier(client, req.model);
      single = !!plan.only;
      const session = {
        profile: req.profile,
        ...(req.workers.length ? { workers: req.workers } : {}),
        ...(req.capMs !== undefined ? { capMs: req.capMs } : {}),
      };
      const text = await this.think(client, req.task, req.prompt, req.cwd || this.thinkDir(), req.timeoutMs, session, req.trace, sessions, {
        plan,
        ...(req.onStage ? { onStage: req.onStage } : {}),
        ...(req.signal ? { signal: req.signal } : {}),
      });
      return { text, sessions };
    } catch (err) {
      throw Object.assign(OpencodeBrain.brainError(err, single), { sessions: [...sessions] });
    } finally {
      for (const s of sessions) this.archive(client, s);
    }
  }

  /** think()'s plain errors as the Brain contract's (BrainTimeout / BrainUnavailable); others unchanged. */
  private static brainError(err: unknown, single: boolean): Error {
    if (err instanceof BrainUnavailable || err instanceof BrainTimeout) return err;
    const msg = errText(err);
    if (msg === 'timeout') return new BrainTimeout();
    // On a single tier model, a provider error means THAT model is out (the router may step down).
    if (msg === 'provider-unavailable') return new BrainUnavailable(msg, single);
    if (err instanceof BrainVersionMismatch || (err as Error)?.name === 'BrainVersionMismatch') return new BrainUnavailable(msg);
    if (msg === "Yuri's opencode server is not running") return new BrainUnavailable(msg);
    return err instanceof Error ? err : new Error(msg);
  }

  /**
   * A background roll-up of day summaries (thread/period-roller.ts). Same runs as a think (one
   * session per model attempt, completion from events, archived after), but in a `summary`
   * session: every tool denied and no brief, so it sees only `text`. Unlike consult it THROWS on
   * an unreachable server, a timeout, an error or an empty answer, and its run is capped at
   * `timeoutMs` (no think-style 240 s active cap). Records nothing: the roller does.
   */
  async summarise(
    text: string,
    maxChars: number,
    opts: { timeoutMs?: number; model?: TierModel; onStage?: (s: StageEvent) => void } = {},
  ): Promise<string> {
    const timeoutMs = opts.timeoutMs ?? 90_000;
    const prompt = `CRITICAL: You are in strict text-only summary mode. Do NOT use, call, or attempt any tools, commands, functions, or skills. You have NO tools available. Do not try to perform or research the tasks mentioned in the day summaries — they are completed past logs. Output ONLY the final summary paragraph directly based solely on the text provided below, and nothing else.\n\nSummarise these day summaries into one paragraph of at most ${maxChars} characters. Keep names, decisions, open threads and dates. Use only what is written here.\n\n${text}`;
    // As the Brain contract's errors (same messages), so the router can hand an unreachable or
    // out-of-models roll-up to the next brain.
    let client: OpenCodeClient | null;
    try {
      client = await this.ensureServer();
    } catch (err) {
      throw new BrainUnavailable(errText(err));
    }
    if (!client) throw new BrainUnavailable(this.failureDetail || "Yuri's opencode server is not running");
    const sessions: string[] = [];
    let single = false;
    try {
      const plan = await this.planTier(client, opts.model);
      single = !!plan.only;
      const answer = await this.think(client, 'summary', prompt, this.thinkDir(), timeoutMs, { kind: 'summary', profile: 'summary', capMs: timeoutMs }, [], sessions, {
        plan,
        ...(opts.onStage ? { onStage: opts.onStage } : {}),
      });
      // Nothing in a summary session can be rejected (it has no tools), but never store this text.
      if (answer === DECLINED || !answer.trim()) throw new Error(answer === DECLINED ? 'declined' : 'empty answer from opencode');
      return answer.trim();
    } catch (err) {
      throw OpencodeBrain.brainError(err, single);
    } finally {
      for (const s of sessions) this.archive(client, s);
    }
  }

  async judge(prompt: string, opts: { timeoutMs: number; model: TierModel; signal?: AbortSignal }): Promise<{ text: string; usage?: Usage }> {
    let client: OpenCodeClient | null;
    try { client = await this.ensureServer(); } catch (err) { throw new BrainUnavailable(errText(err)); }
    if (!client) throw new BrainUnavailable(this.failureDetail || "Yuri's opencode server is not running");
    const sessions: string[] = [];
    let single = false;
    try {
      const plan = await this.planTier(client, opts.model);
      single = !!plan.only;
      const text = await this.think(client, 'specialist judgment', prompt, this.thinkDir(), opts.timeoutMs,
        { kind: 'summary', profile: 'summary', capMs: opts.timeoutMs }, [], sessions, { plan, signal: opts.signal });
      if (text === DECLINED || !text.trim()) throw new Error('empty answer from opencode');
      const usage = sessions.map((id) => this.takeUsage([id])).find((u) => u !== null) ?? undefined;
      return { text: text.trim(), ...(usage ? { usage } : {}) };
    } catch (err) {
      // A judgment that timed out or came back empty still spent tokens on its session(s): carry them so the router
      // books them as "Yuri's judgment" instead of losing them.
      const usage = sessions.map((id) => this.takeUsage([id])).find((u) => u !== null) ?? undefined;
      throw Object.assign(OpencodeBrain.brainError(err, single), usage ? { usage } : {});
    }
    finally { for (const session of sessions) this.archive(client, session); }
  }

  /**
   * One think, with the model fallback chain. Each attempt is its OWN session: parallel
   * thinks sharing one stole each other's answers, and a failed model can taint session
   * state. Completion comes from `session.execution.*` events, never `session.wait`
   * through Node's fetch, whose 300 s headers timeout kills a wait held by an approval (S4).
   */
  private async think(
    client: OpenCodeClient,
    task: string,
    prompt: string,
    cwd: string,
    timeoutMs: number,
    session: { profile: ProfileName; workers?: Worker[]; kind?: Extract<SessionKind, 'think' | 'summary'>; capMs?: number },
    trace: string[],
    sessions: string[],
    run: { plan?: TierPlan; onStage?: (s: StageEvent) => void; signal?: AbortSignal } = {},
  ): Promise<string> {
    const plan = run.plan ?? NO_TIER;
    // Cancel: stop the attempt's session(s) now and clear their cards; the loop then ends instead of falling back.
    const cancelled = (): Error => Object.assign(new Error('cancelled'), { name: 'AbortError' });
    const onCancel = () => { void this.cancelSessions(client, sessions); };
    if (run.signal) {
      if (run.signal.aborted) throw cancelled();
      run.signal.addEventListener('abort', onCancel, { once: true });
    }
    try {
      return await this.thinkAttempts(client, task, prompt, cwd, timeoutMs, session, trace, sessions, run, plan);
    } finally {
      run.signal?.removeEventListener('abort', onCancel);
    }
  }

  /** Interrupts these sessions, ends their waits as interrupted, and expires their pending cards. */
  private async cancelSessions(client: OpenCodeClient, sessionIds: string[]): Promise<void> {
    for (const sid of sessionIds) {
      for (const [id, p] of [...this.pending]) if (p.sessionId === sid) this.permissionGone(id);
      for (const [id, f] of [...this.forms]) if (f.sessionId === sid) this.formGone(id);
      this.endExecution(sid, { outcome: 'interrupted', reason: 'cancelled' });
      await this.interrupt(client, sid);
    }
  }

  private async thinkAttempts(
    client: OpenCodeClient,
    task: string,
    prompt: string,
    cwd: string,
    timeoutMs: number,
    session: { profile: ProfileName; workers?: Worker[]; kind?: Extract<SessionKind, 'think' | 'summary'>; capMs?: number },
    trace: string[],
    sessions: string[],
    run: { onStage?: (s: StageEvent) => void; signal?: AbortSignal },
    plan: TierPlan,
  ): Promise<string> {
    let candidates: (BrainModel | null)[];
    if (plan.only) {
      // A fast/max tier model: that model alone (R1); the router steps down if it is out.
      candidates = [plan.only];
    } else {
      const usable = await this.usableModels(client);
      const skipped = this.models.filter((m) => !usable.includes(m));
      if (skipped.length) trace.push(`skipped (opencode has no such provider/model): ${skipped.map((m) => `${m.providerID}/${m.modelID}`).join(', ')}`);
      candidates = [...usable, null];
    }
    let candidateIdx = 0;
    const maxAttempts = candidates.length + 1;
    let sawProviderError = false;
    // Overall budget for STARTING attempts; one hanging route can't eat all of it.
    const deadline = Date.now() + timeoutMs;
    // A route is hung only after this long with NO event in its session, counted from its
    // first model output: v2 is silent for 20–40 s before the first chunk on free models (S4),
    // so before that only the hard deadline applies.
    const IDLE_CAP_MS = 35_000;
    // A turn that keeps working (connector calls, several steps) may run past the think's
    // budget up to this cap; it runs in the background, so a longer wait costs no voice turn.
    const ACTIVE_CAP_MS = 240_000;
    const hardDeadline = Date.now() + (session.capMs ?? Math.max(timeoutMs, ACTIVE_CAP_MS));
    const label = (m: BrainModel | null) => (m ? `${m.providerID}/${m.modelID}` : 'opencode default');

    const advance = (reason: string): boolean => {
      if (candidateIdx >= candidates.length - 1) return false;
      const from = candidates[candidateIdx];
      candidateIdx++;
      trace.push(`${label(from)} failed: ${reason}`);
      console.warn(`[YURI:brain] ${label(from)} failed (${reason.slice(0, 160)}) — falling back to ${label(candidates[candidateIdx])}`);
      try {
        run.onStage?.({ stage: 'retrying', detail: `${label(from)} failed — trying ${label(candidates[candidateIdx])}` });
      } catch (e) { console.error('[YURI:brain] onStage failed:', e); }
      return true;
    };

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (run.signal?.aborted) throw Object.assign(new Error('cancelled'), { name: 'AbortError' });
      if (deadline - Date.now() < 5_000) throw new Error('timeout');
      const current = candidates[candidateIdx];
      const { kind = 'think', capMs: _cap, ...rest } = session;
      const sessionId = await this.createSession({
        directory: cwd, kind, ...rest, title: task.split('\n')[0].slice(0, 60) || 'think',
        ...(current ? { model: OpencodeBrain.withVariant(current, plan) } : {}),
      });
      sessions.push(sessionId);
      const attemptStart = Date.now();
      if (run.onStage) this.stageFeeds.set(sessionId, stageMapper(run.onStage));
      let result: Awaited<ReturnType<OpencodeBrain['runAttempt']>>;
      try {
        result = await this.runAttempt(client, sessionId, prompt, attemptStart, IDLE_CAP_MS, hardDeadline);
      } finally {
        this.stageFeeds.delete(sessionId);
      }
      const secs = ((Date.now() - attemptStart) / 1000).toFixed(1);
      if (run.signal?.aborted) throw Object.assign(new Error('cancelled'), { name: 'AbortError' });

      if (result.kind === 'out_of_time') {
        // Still working when the whole think ran out of time — not a dead route, so falling
        // back would only start the same work over.
        trace.push(`attempt ${attempt}: ${label(current)} still working after ${secs}s — think timed out`);
        throw new Error('timeout');
      }
      if (result.kind === 'stalled') {
        trace.push(`attempt ${attempt}: ${label(current)} hung — no activity for ${IDLE_CAP_MS / 1000}s (after ${secs}s)`);
        if (advance(`hung — no activity for ${IDLE_CAP_MS / 1000}s`)) continue;
        throw new Error('timeout');
      }
      if (result.kind === 'error') {
        if (advance(result.message)) continue;
        throw new Error(result.message);
      }
      trace.push(`attempt ${attempt}: ${label(current)} ended ${result.end.outcome} in ${secs}s`);
      const end = result.end;
      if (end.outcome === 'interrupted') {
        if (this.lastReply.get(sessionId) === 'reject') return DECLINED;
        if (advance(`interrupted (${end.reason ?? 'unknown'})`)) continue;
        throw new Error(`interrupted (${end.reason ?? 'unknown'})`);
      }
      if (end.outcome === 'failed') {
        // A provider error (rate limit / too large / dead route): try the next candidate
        // rather than re-hitting the same wall.
        sawProviderError = true;
        if (advance(end.error ?? 'provider error')) continue;
        // A fast/max tier model is one attempt (R1): the router steps down instead.
        if (plan.only) break;
        await new Promise((r) => setTimeout(r, 700));
        continue;
      }
      const { text, error } = await this.lastAssistant(client, sessionId);
      if (error) {
        sawProviderError = true;
        if (advance(error)) continue;
        if (plan.only) break;
        await new Promise((r) => setTimeout(r, 700));
        continue;
      }
      if (text) return text;
      // Finished with neither error nor text — brief pause then retry.
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(sawProviderError ? 'provider-unavailable' : 'empty answer from opencode');
  }

  private async runAttempt(
    client: OpenCodeClient,
    sessionId: string,
    prompt: string,
    attemptStart: number,
    idleMs: number,
    hardDeadline: number,
  ): Promise<{ kind: 'ended'; end: ExecutionEnd } | { kind: 'stalled' } | { kind: 'out_of_time' } | { kind: 'error'; message: string }> {
    const ended = this.watchExecution(sessionId, attemptStart);
    this.lastReply.delete(sessionId); // a reject from an earlier run must not explain this one
    try {
      await client.session.prompt({ sessionID: sessionId, text: prompt });
    } catch (err) {
      this.executions.delete(sessionId);
      return { kind: 'error', message: errText(err) };
    }
    return new Promise((resolve) => {
      const timer = setInterval(() => {
        const stepped = this.stepStarted.get(sessionId);
        const now = Date.now();
        // Waiting on the user (an approval card, a question) is not a hung route: aborting
        // would only re-ask the same thing on the fallback model.
        const waiting = this.waitingOnUser(sessionId);
        const verdict = attemptVerdict({
          now,
          attemptStart: stepped ?? attemptStart,
          lastActivity: waiting ? now : this.lastActivity.get(sessionId),
          idleMs: stepped === undefined ? Number.POSITIVE_INFINITY : idleMs,
          hardDeadline,
        });
        if (verdict === 'ok') return;
        clearInterval(timer);
        this.executions.delete(sessionId);
        // Stop opencode's turn too, or the abandoned route keeps working next to its fallback.
        void this.interrupt(client, sessionId);
        resolve(verdict === 'stalled' ? { kind: 'stalled' } : { kind: 'out_of_time' });
      }, 1_000);
      void ended.then((end) => { clearInterval(timer); resolve({ kind: 'ended', end }); });
    });
  }

  private waitingOnUser(sessionId: string): boolean {
    for (const p of this.pending.values()) if (p.sessionId === sessionId) return true;
    for (const f of this.forms.values()) if (f.sessionId === sessionId) return true;
    return false;
  }

  /** The newest assistant message's text (or its error), from v2's newest-first list. */
  private async lastAssistant(client: OpenCodeClient, sessionId: string, since = 0): Promise<{ text: string; error?: string }> {
    const ms = (await this.recentMessages(client, sessionId, 20)) ?? [];
    const assistants = ms.filter((m) => m?.type === 'assistant' && (m.time?.created ?? 0) >= since);
    const newest = assistants[0];
    if (newest?.error) return { text: '', error: newest.error.message || newest.error.type || 'provider error' };
    const withText = assistants.find((m) => assistantText(m));
    return { text: withText ? assistantText(withText) : '' };
  }

  /**
   * Run a LONG background job in its OWN opencode session. Used by the job manager for
   * `dispatch_subagent(opencode)` and routine runs. Returns the job's final text.
   *
   * Throws `AbortError` when cancelled, `JobDeclined` (message "You declined, so I
   * stopped.") when the user rejected one of its approvals, and a plain Error otherwise.
   */
  async runJob(
    task: string,
    cwd: string,
    opts: RunJobOptions & { model?: TierModel } = {},
  ): Promise<string> {
    const timeoutMs = opts.timeoutMs ?? 15 * 60_000; // heavy builds get 15 min
    // First, so a newer DB schema says so (a resumed session creates none, and would skip it).
    await this.assertSchema();
    const client = await this.ensureServer();
    if (!client) throw new Error('the opencode server is not available');

    let sessionId: string;
    if (opts.resumeSessionId) {
      // Continuing a past job: same session, so the agent keeps all its context.
      // path.resolve only, like createSession: the folder as given, never realpath'd.
      this.directories.add(path.resolve(cwd));
      const existing: any = await client.session.get({ sessionID: opts.resumeSessionId }).catch(() => null);
      if (!existing?.id) throw new Error(`the session ${opts.resumeSessionId} no longer exists in opencode — start a new job instead`);
      sessionId = existing.id;
      this.ownSessions.add(sessionId);
      console.log(`[YURI:brain] job continuing session: ${sessionId} (cwd=${cwd})`);
    } else {
      const plan = await this.planTier(client, opts.model);
      const model = plan.only ?? (await this.usableModels(client))[0];
      sessionId = await this.createSession({
        directory: cwd,
        kind: opts.routineRunId ? 'routine' : opts.kind ?? 'job',
        // `plan` is not read-only in v2 (shell is allowed), so its jobs (routines, project
        // bootstrap) get the readonly rules unless the caller names a profile; the rest keep
        // the v1-equivalent default.
        profile: opts.profile ?? (opts.agent === 'plan' ? 'readonly' : 'default'),
        title: task.split('\n')[0].slice(0, 80) || 'job',
        ...(opts.agent ? { agent: opts.agent } : {}),
        ...(model ? { model: OpencodeBrain.withVariant(model, plan) } : {}),
        ...(opts.workers?.length ? { workers: opts.workers } : {}),
        ...(opts.jobId ? { jobId: opts.jobId } : {}),
        ...(opts.routineRunId ? { routineRunId: opts.routineRunId } : {}),
        ...(opts.specialist ? { specialistId: opts.specialist.id } : {}),
      });
      console.log(`[YURI:brain] job session created: ${sessionId} (cwd=${cwd})`);
    }
    opts.onSession?.(sessionId);

    const sid = sessionId;
    const t0 = Date.now();
    // A continued session holds earlier replies: only messages from this run count.
    const since = t0 - 1000;
    const transcript = new OpencodeTranscript(since);
    let lastTranscript = '';
    const report = () => {
      if (!opts.onProgress) return;
      const t = transcript.text();
      if (t && t !== lastTranscript) {
        lastTranscript = t;
        opts.onProgress(t);
      }
    };
    // Progress is event-driven: each of the session's events updates the transcript at once.
    this.jobFeeds.set(sid, (ev) => { if (transcript.apply(ev)) report(); });
    if (opts.onStage) this.stageFeeds.set(sid, stageMapper(opts.onStage));
    const ended = this.watchExecution(sid, t0);
    this.lastReply.delete(sid); // a resumed session's earlier reject must not end this run as declined
    const stop = () => {
      this.executions.delete(sid);
      this.jobFeeds.delete(sid);
      this.stageFeeds.delete(sid);
    };
    // session.prompt only queues the input (it returns an inbox entry); the run's end comes
    // from the execution events. Never a blocking prompt + wait: Node's fetch (undici) gives
    // up on a response that hasn't started after 300 s, and every job past 5 minutes died.
    try {
      await client.session.prompt({ sessionID: sid, text: task });
    } catch (err) {
      stop();
      throw err;
    }

    let end: ExecutionEnd | null = null;
    void ended.then((e) => { end = e; });
    const aborted = new Promise<void>((r) => {
      if (opts.signal?.aborted) r();
      else opts.signal?.addEventListener('abort', () => r(), { once: true });
    });
    try {
      for (;;) {
        if (opts.signal?.aborted) {
          stop();
          await this.interrupt(client, sid);
          const e = new Error('cancelled'); e.name = 'AbortError'; throw e;
        }
        const left = timeoutMs - (Date.now() - t0);
        if (left <= 0) {
          stop();
          await this.interrupt(client, sid);
          throw new Error(`timed out after ${Math.round(timeoutMs / 60_000)} min`);
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([ended, aborted, new Promise((r) => { timer = setTimeout(r, Math.min(JOB_BACKSTOP_MS, left)); })]);
        clearTimeout(timer);
        if (opts.signal?.aborted) continue;
        const live = this.client ?? client;
        // The backstop: the stream has no replay, so whatever it missed is read back here.
        const ms = await this.recentMessages(live, sid, 200);
        if (ms) {
          transcript.seed(ms);
          report();
        }
        const finished = end as ExecutionEnd | null;
        if (!finished) {
          // No end event: settle from the server once the session has been inactive past the
          // grace period (an end sent while the stream was down is never re-sent).
          const active: Record<string, unknown> | null = await live.session.active().catch(() => null);
          if (active && jobSettled({ active: sid in active, elapsedMs: Date.now() - t0 })) {
            const e = await this.endFromServer(live, sid, since);
            if (e) this.endExecution(sid, e);
          }
          continue;
        }
        if (finished.outcome === 'interrupted') {
          // A plain reject ends the run as interrupted (S3): the user's choice, not a failure.
          if (this.lastReply.get(sid) === 'reject') throw Object.assign(new Error(DECLINED), { name: 'JobDeclined' });
          throw new Error(`opencode stopped this job (${finished.reason ?? 'interrupted'})`);
        }
        if (finished.outcome === 'failed') throw new Error(finished.error || 'provider error');
        const { text, error } = await this.lastAssistant(live, sid, since);
        if (error) throw new Error(error);
        if (text) return text;
        // The list can lag the stream: the words the events already showed still count.
        const streamed = transcript.list().find((m) => m?.type === 'assistant' && assistantText(m));
        return streamed ? assistantText(streamed) : '(job finished with no text output)';
      }
    } finally {
      stop();
    }
  }

  async shutdown(): Promise<void> {
    this.eventAbort?.abort();
    this.eventAbort = null;
    this.stopped = true;
    this.watching = false;
    this.reconnecting = false;
    this.client = null;
    // We can no longer answer these — clear the toasts and cards rather than leave buttons
    // that do nothing.
    for (const id of this.pending.keys()) {
      try { this.onPermissionResolved?.(id, 'expired'); } catch { /* ok */ }
    }
    this.pending.clear();
    for (const id of this.forms.keys()) {
      try { this.onFormResolved?.(id); } catch { /* ok */ }
    }
    this.forms.clear();
    for (const sid of [...this.executions.keys()]) this.endExecution(sid, { outcome: 'interrupted', reason: 'shutdown' });
    this.setBrainEndpoint(this.endpoint ?? null); // release a start waiting for it
    this.serverPromise = null;
    this.rootFor = null;
    // Her server is private now (nobody else attaches to it), so it stops with her.
    if (this.ops) {
      try { await this.ops.stop(); } catch (err) { console.warn('[YURI:brain] could not stop the opencode server:', errText(err)); }
    }
  }
}

export const opencodeBrain = new OpencodeBrain();

// The Brain view of this class lives in its own module (no runtime import of this one), so the
// router can be loaded where tests mock this module. Re-exported for existing importers.
export { OPENCODE_CAPABILITIES, opencodeAsBrain } from './opencode-adapter';
