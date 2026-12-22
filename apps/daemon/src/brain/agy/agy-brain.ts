// apps/daemon/src/brain/agy/agy-brain.ts
//
// The Antigravity CLI (agy) as one of Yuri's brains: one `agy -p --output-format stream-json`
// process per think or job (A1 runAgy, A2 agyArgv), shell commands on Yuri's cards through the
// user's `yuri-approvals` hook (A3), the run registry, approvals and questions of Phase A.
//
// Where it runs (R6/R10): a THINK runs in a Yuri-owned temp workspace (0700, under BRAIN_RUNS_DIR)
// holding `.agents/mcp_config.json` (Yuri's `yuri-brain` server with the run's own bearer) and
// `.agents/hooks.json` (auto-approve `call_mcp_tool` for that server only; deny edits, sub-agents
// and the shell tools the user's hook does not cover), removed at the run's end. Jobs, routines and
// studies run in the user's folder with no Yuri tools: nothing is ever written there.
//
// Success is `result.status === 'SUCCESS'` and nothing else (agy soft-denies with exit 0). agy
// reports tokens, never a price. The only file outside its own temp dirs it ever reads is the
// user's agy hooks file (to know whether shell approvals are installed); it never writes one.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { ActivityLog } from '../../activity-log';
import { DECLINED_TEXT as DECLINED, redactGrants } from '../../job-progress';
import type { Usage } from '../../spend/usage';
import type { BrainId, TierModel } from '../brain-choice';
import {
  BrainTimeout, BrainUnavailable, thinkHardCap,
  type Brain, type BrainCapabilities, type BrainModelOption, type BrainStatus, type Profile,
  type RunJobOptions, type SessionDigest, type SpendInput, type StageEvent, type ThinkRequest,
} from '../brain';
import type { YuriForm } from '../forms';
import type { PermissionReply, PermissionRequest } from '../permissions';
import { BRAIN_RUNS_DIR } from '../run-files';
import { RunApprovals, type RunApprovalsDeps } from '../run-approvals';
import { RunQuestions } from '../run-questions';
import type { BrainRun, BrainRunKind, BrainRuns } from '../runs';
import { UsageTally } from '../usage-tally';
import type { Worker } from '../workers';
import { AGY_SHELL_TOOLS, AGY_SUBAGENT_TOOLS, agyApprovalsInstalled } from './approve';
import { agyArgv, agyEnv } from './argv';
import { runAgy, type AgyRunHandle, type AgyRunResult } from './run';
import { classifyAgyFailure, isInterrupted, type AgyEvent } from './stream';

export const AGY_MIN_VERSION = '1.4.7';
const STATUS_TTL_MS = 10 * 60_000;
const MODELS_TTL_MS = 60 * 60_000;
const JOB_TIMEOUT_MS = 15 * 60_000;
/** How long shutdown waits for SIGTERMed runs before SIGKILL. */
const SHUTDOWN_GRACE_MS = 6_000;
const DIGESTS_KEPT = 200;
/**
 * The server name of Yuri's MCP in a think's workspace; the workspace hook approves only it. Not
 * plain `yuri`, so a server of that name in the user's own agy config is never approved as hers.
 */
export const AGY_YURI_SERVER = 'yuri-brain';
const NOT_INSTALLED = "Antigravity CLI isn't installed";
const TOO_OLD = 'Update Antigravity CLI (agy update)';
const NO_TOOL_FREE = 'agy has no tool-free mode';

/** agy's file-editing tools (1.4.7 `init.tools`): an edit stage, a digest file, denied in thinks. */
const WRITE_TOOLS = ['write_to_file', 'replace_file_content', 'multi_replace_file_content', 'sed_file', 'notebook_edit'];
const READ_TOOLS = ['view_file', 'list_dir', 'grep_search', 'find_by_name'];
/**
 * agy's filesystem read tools (1.4.7 `init.tools`; read_resource / read_url_content /
 * read_browser_page read no local path). In a think they are denied anything under the runs dir
 * outside the run's own workspace: other runs' bearers live there.
 */
export const AGY_THINK_READ_TOOLS: readonly string[] = READ_TOOLS;
/** Denied outright in a think's workspace: thinks never edit or start sub-agents, and these shell tools never reach a card. */
export const AGY_THINK_DENIED: readonly string[] = [
  ...WRITE_TOOLS, ...AGY_SUBAGENT_TOOLS, ...AGY_SHELL_TOOLS.filter((t) => t !== 'run_command'),
];
/** A tool parameter that names a file or folder (agy's own names, then the common ones). */
const PATH_KEYS = ['TargetFile', 'AbsolutePath', 'FilePath', 'File', 'Path', 'DirectoryPath', 'SearchPath', 'SearchDirectory', 'path', 'file_path', 'filePath'];
/** As agyArgv requires: a session id that can safely enter a shell command. */
const PLAIN_ID = /^[A-Za-z0-9][\w.\-]*$/;

export type AgyExec = (cmd: string, args: string[]) => Promise<{ code: number; stdout: string }>;

export interface AgyBrainDeps {
  runs: BrainRuns;
  /** This brain's RunApprovals (see agyRunApprovals); the brain owns its onPermission/onResolved. */
  approvals: RunApprovals;
  /** yuri_ask_user from a think; the brain owns its onForm/onResolved. */
  questions?: RunQuestions;
  /** The loopback endpoint: `url` is its /mcp, `token` the agy bridge bearer (RA4). Null while it is down. */
  endpoint: () => { url: string; token: string; baseUrl?: string } | null;
  /** agy's hooks file (`~/.gemini/config/hooks.json`), read only. */
  hooksFile: string;
  briefFor(run: BrainRun): Promise<string>;
  activity?: Pick<ActivityLog, 'record'>;
  run?: typeof runAgy;
  exec?: AgyExec;
  /** The agy executable (PATH is widened at daemon start). */
  binary?: string;
  /** Where thinks' temp workspaces go. */
  runsDir?: string;
  /** The interpreter for the workspace hook (process.execPath; Electron's runs as Node). */
  nodePath?: string;
  now?: () => number;
}

/** The lane's RunApprovals: `aperm_` cards, agy's shell and sub-agent tools always asked; "Always" only on a specialist's card, as Yuri's own grant. */
export function agyRunApprovals(d: Pick<RunApprovalsDeps, 'runs' | 'grants' | 'activity' | 'interrupt' | 'timeoutMs'> & Partial<Pick<RunApprovalsDeps, 'judge' | 'rememberAlways' | 'hasWindow' | 'speakDeny'>>): RunApprovals {
  return new RunApprovals({ ...d, prefix: 'aperm_', shellTools: [...AGY_SHELL_TOOLS], subagentTools: [...AGY_SUBAGENT_TOOLS] });
}

// ---- user-safe text ---------------------------------------------------------------------------

/** One line, at most `n` chars (the ellipsis included). */
function clipLine(s: string, n = 120): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
}

/** Never a credential or a login URL in a stage, log line or error. */
function safe(s: string, n = 120): string {
  return clipLine(
    redactGrants(s)
      .replace(/\bBearer\s+\S+/gi, 'Bearer ***')
      .replace(/\b([A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD))=\S+/g, '$1=***')
      .replace(/https?:\/\/\S+/g, '<url>'),
    n,
  );
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined);

function toolPath(params: unknown): string | undefined {
  if (!isObj(params)) return undefined;
  for (const k of PATH_KEYS) if (str(params[k])) return params[k] as string;
  return undefined;
}

/** A tool step as a stage: the command or the path only, never the tool's output or other input. */
function toolStage(name: string, params: unknown): StageEvent {
  const p = isObj(params) ? params : {};
  const tool = name || 'tool';
  let detail: string;
  let what = '';
  if (tool === 'run_command' && str(p.CommandLine)) { what = p.CommandLine as string; detail = `Running: ${what}`; }
  else if (tool === 'call_mcp_tool' && str(p.ServerName)) {
    what = `${p.ServerName as string}/${str(p.ToolName) ?? '?'}`;
    detail = `Using ${what}`;
  } else if ((WRITE_TOOLS.includes(tool) || READ_TOOLS.includes(tool)) && toolPath(p)) {
    what = toolPath(p)!;
    detail = `${WRITE_TOOLS.includes(tool) ? 'Editing' : 'Reading'} ${what}`;
  } else detail = `Using ${tool}`;
  return { stage: 'using_tool', detail: safe(detail), logLine: safe(what ? `${tool} ${what}` : tool) };
}

/** One agy event as a job log line, or null. Text deltas are not lines (runJob joins them). */
export function formatEvent(e: AgyEvent): string | null {
  if (e.type === 'init') return `▸ started${e.model ? ` · ${e.model}` : ''}`;
  if (e.type === 'step' && e.kind === 'tool' && e.tool) {
    if (e.state === 'ACTIVE') return `→ ${toolStage(e.tool.name, e.tool.parameters).logLine}`;
    return e.tool.error !== undefined ? `✗ ${safe(e.tool.name || 'tool')} didn't run` : null;
  }
  if (e.type === 'result') {
    if (e.status === 'SUCCESS') return '▸ finished';
    return `▸ ended: ${safe(isInterrupted(e) ? 'interrupted' : e.error || e.status)}`;
  }
  return null;
}

// ---- the think workspace --------------------------------------------------------------------

const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * The workspace hook: approves `call_mcp_tool` for Yuri's own server only (parsed JSON, so an
 * argument can never pose as the server name), denies the tools a think must not use, and denies a
 * read whose path lands under the runs dir but outside this workspace; anything else gets no
 * decision, so agy's own headless default applies.
 */
function hookScript(own: string[], runsRoot: string[]): string {
  return `// Yuri think workspace hook (agy PreToolUse). Removed with the workspace.
const fs = require('fs');
const os = require('os');
const path = require('path');
const DENY = new Set(${JSON.stringify(AGY_THINK_DENIED)});
const READ = new Set(${JSON.stringify(AGY_THINK_READ_TOOLS)});
const OWN = ${JSON.stringify(own)};
const ROOT = ${JSON.stringify(runsRoot)};
// macOS volumes are case-insensitive: compare lower-cased, real (native-cased) paths where they exist.
const low = (p) => p.toLowerCase();
const under = (p, d) => { const r = path.relative(low(d), low(p)); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
const forms = (v) => {
  let s = v;
  if (low(s).startsWith('file:')) { // a URL names the same file
    s = s.slice(5);
    if (s.startsWith('//')) s = s.slice(2);
    if (low(s).startsWith('localhost')) s = s.slice(9);
    s = decodeURIComponent(s);
  }
  const p = path.resolve(OWN[0], s === '~' ? os.homedir() : s.startsWith('~/') ? path.join(os.homedir(), s.slice(2)) : s);
  const out = [p];
  try { out.push(fs.realpathSync.native(p)); } catch { /* not there: the plain form is checked */ }
  return out;
};
// Inside the runs dir but not this run's workspace, or the runs dir itself or any folder above it
// (a recursive search from ~ or / reaches every run's bearer).
const foreign = (v) => forms(v).some((p) => ROOT.some((r) => (under(p, r) && !OWN.some((o) => under(p, o))) || under(r, p)));
const say = (d) => process.stdout.write(JSON.stringify(d));
let b = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { b += c; if (b.length > 4e6) process.exit(0); });
process.stdin.on('end', () => {
  let j; try { j = JSON.parse(b); } catch { return; }
  const c = j && typeof j === 'object' ? j.toolCall : null;
  if (!c || typeof c !== 'object') return;
  const a = c.args && typeof c.args === 'object' ? c.args : {};
  if (DENY.has(c.name)) return say({ decision: 'deny', reason: "Yuri's thinks don't edit files, start sub-agents or use that tool." });
  if (READ.has(c.name)) {
    let bad;
    try { bad = Object.values(a).some((v) => typeof v === 'string' && v && foreign(v)); }
    catch { return say({ decision: 'deny', reason: "Yuri couldn't check where that read goes." }); } // fail closed
    if (bad) return say({ decision: 'deny', reason: "That folder holds Yuri's other runs." });
    return;
  }
  if (c.name === 'call_mcp_tool' && a.ServerName === ${JSON.stringify(AGY_YURI_SERVER)}) process.stdout.write('{"decision":"auto_approve"}');
});
`;
}

function writePrivate(file: string, text: string, mode = 0o600): void {
  fs.writeFileSync(file, text, { mode, flag: 'wx' });
  fs.chmodSync(file, mode);
}

/** A think's workspace: `.agents/hooks.json` and its hook script (the MCP config follows once the run has a bearer). */
function makeWorkspace(root: string, nodePath: string): { dir: string; cleanup(): void } {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  fs.chmodSync(root, 0o700);
  const dir = fs.mkdtempSync(path.join(root, 'agy-'));
  const cleanup = () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } };
  try {
    const agents = path.join(dir, '.agents');
    fs.mkdirSync(agents, { mode: 0o700 });
    const script = path.join(agents, 'yuri-think-hook.cjs');
    const both = (p: string) => [...new Set([p, fs.realpathSync.native(p)])];
    writePrivate(script, hookScript(both(dir), both(root)));
    const command = `ELECTRON_RUN_AS_NODE=1 ${shq(nodePath)} ${shq(script)}`;
    const matchers = ['call_mcp_tool', ...AGY_THINK_DENIED, ...AGY_THINK_READ_TOOLS];
    writePrivate(path.join(agents, 'hooks.json'), JSON.stringify({
      'yuri-think': {
        enabled: true,
        PreToolUse: matchers.map((matcher) => ({ matcher, hooks: [{ type: 'command', command, timeout: 10 }] })),
      },
    }, null, 2));
    return { dir, cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}

/**
 * Yuri's `yuri` server for one think, by the run's own bearer. Written into the file (0600, inside
 * the 0700 workspace removed at the run's end): agy's env expansion in headers is unverified.
 */
function writeMcpConfig(dir: string, url: string, token: string): void {
  writePrivate(path.join(dir, '.agents', 'mcp_config.json'), JSON.stringify({
    mcpServers: { [AGY_YURI_SERVER]: { serverUrl: url, headers: { Authorization: `Bearer ${token}` } } },
  }, null, 2));
}

// ---- version / exec -------------------------------------------------------------------------

const defaultExec: AgyExec = (cmd, args) => new Promise((resolve, reject) => {
  execFile(cmd, args, { timeout: 30_000, maxBuffer: 1 << 20 }, (err, stdout) => {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT') return reject(err);
    resolve({ code: err ? (typeof code === 'number' ? code : 1) : 0, stdout: String(stdout ?? '') });
  });
});

function parseVersion(s: string): [number, number, number] | null {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(s);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function atLeast(v: [number, number, number], min: [number, number, number]): boolean {
  for (let i = 0; i < 3; i++) if (v[i] !== min[i]) return v[i]! > min[i]!;
  return true;
}

// ---- the brain ------------------------------------------------------------------------------

interface Active {
  run: BrainRun;
  controller: AbortController;
  declined: boolean;
  onStage?: (s: StageEvent) => void;
  lastStage: StageEvent['stage'] | null;
  /** The process, once spawned. */
  handle?: AgyRunHandle;
}

interface Outcome {
  res: AgyRunResult;
  run: BrainRun;
  declined: boolean;
  aborted: boolean;
  sessions: string[];
}

const abortError = (): Error => Object.assign(new Error('cancelled'), { name: 'AbortError' });
const declinedError = (): Error => Object.assign(new Error(DECLINED), { name: 'JobDeclined' });

export class AgyBrain implements Brain {
  readonly id = 'agy' as const;
  onSpend: ((r: SpendInput) => void) | null = null;
  onPermission: ((p: PermissionRequest) => void) | null = null;
  onPermissionResolved: ((id: string, reply: string) => void) | null = null;
  onForm: ((f: YuriForm) => void) | null = null;
  onFormResolved: ((id: string) => void) | null = null;

  private readonly d: AgyBrainDeps;
  private readonly questions: RunQuestions;
  private readonly runFn: typeof runAgy;
  private readonly execFn: AgyExec;
  private readonly bin: string;
  private readonly now: () => number;
  private readonly tally: UsageTally;
  private readonly active = new Map<string, Active>();
  private readonly digests = new Map<string, { outcome: string; files: Set<string> }>();
  private hookInstalled: boolean;
  private st: BrainStatus = { state: 'idle', binary: null, agent: 'agy' };
  private checkedAt = 0;
  private checking: Promise<BrainStatus> | null = null;
  private statusListener: ((s: BrainStatus) => void) | null = null;
  private models: { at: number; list: BrainModelOption[] } | null = null;
  /** Set when shutdown begins: no new process is spawned after it (a run still in setup is refused). */
  private stopping = false;

  constructor(d: AgyBrainDeps) {
    this.d = d;
    this.questions = d.questions ?? new RunQuestions(undefined, { prefix: 'cq_a_' });
    this.runFn = d.run ?? runAgy;
    this.execFn = d.exec ?? defaultExec;
    this.bin = d.binary ?? 'agy';
    this.now = d.now ?? Date.now;
    this.tally = new UsageTally(this.now);
    this.hookInstalled = agyApprovalsInstalled(d.hooksFile);
    d.approvals.onPermission = (p) => {
      this.stageForSession(p.sessionId, { stage: 'waiting_approval', detail: 'Waiting for your OK' });
      try { this.onPermission?.(p); } catch (e) { console.error('[YURI:agy] onPermission failed:', e); }
    };
    d.approvals.onResolved = (id, reply) => {
      try { this.onPermissionResolved?.(id, reply); } catch (e) { console.error('[YURI:agy] onPermissionResolved failed:', e); }
    };
    this.questions.onForm = (f) => {
      this.stageForSession(f.sessionId, { stage: 'waiting_answer', detail: 'Waiting for your answer' });
      try { this.onForm?.(f); } catch (e) { console.error('[YURI:agy] onForm failed:', e); }
    };
    this.questions.onResolved = (id) => {
      try { this.onFormResolved?.(id); } catch (e) { console.error('[YURI:agy] onFormResolved failed:', e); }
    };
  }

  get capabilities(): BrainCapabilities {
    return {
      toolFreeRuns: false,
      approvals: this.hookInstalled ? 'shell-only' : 'none',
      // Routing-level: runs in the user's folder get no Yuri tools; thinks get them via their workspace.
      yuriTools: false,
      chooseSessionId: false,
      reportsCost: false,
      persistsAlways: false,
      // R39: `--mode plan` is not proven to block edits, and accept-edits edits never pass Yuri's
      // grant (no "Changes Yuri approved automatically" record): no read-only or allow-mode work in
      // the user's folders.
      enforcedReadonly: false,
      auditedEdits: false,
    };
  }

  get status(): BrainStatus {
    return this.st;
  }

  setOnStatusChange(fn: (s: BrainStatus) => void): void {
    this.statusListener = fn;
  }

  async warm(): Promise<void> {
    try { await this.refreshStatus(true); } catch (e) { console.error('[YURI:agy] warm failed:', e); }
  }

  /**
   * Ends every run before the daemon goes: runAgy's own SIGTERM/SIGKILL timers die with the daemon,
   * so a detached group that ignores SIGINT would be orphaned. SIGTERM each group, wait up to
   * SHUTDOWN_GRACE_MS for all of them, then SIGKILL whatever is still running.
   */
  async shutdown(): Promise<void> {
    this.stopping = true;
    const live = [...this.active.values()].flatMap((a) => (a.handle ? [{ a, handle: a.handle, exited: false }] : []));
    for (const a of this.active.values()) a.controller.abort();
    if (!live.length) return;
    for (const l of live) {
      void l.handle.done.then(() => { l.exited = true; }, () => { l.exited = true; });
      try { l.handle.signal('SIGTERM'); } catch { /* already gone */ }
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled(live.map((l) => l.handle.done)),
      new Promise<void>((r) => { timer = setTimeout(r, SHUTDOWN_GRACE_MS); }),
    ]);
    if (timer) clearTimeout(timer);
    for (const l of live) {
      if (!l.exited) try { l.handle.signal('SIGKILL'); } catch { /* already gone */ }
    }
  }

  /** Ends a run (a rejected approval): agy is interrupted and the run reads as declined. */
  interrupt(token: string): void {
    const a = this.active.get(token);
    if (!a) return;
    a.declined = true;
    a.controller.abort();
  }

  /** A think's yuri_ask_user (BrainRunSources.askUser): a question card for that run. */
  askUser(run: BrainRun, question: string, options: string[] | undefined, signal?: AbortSignal): Promise<string> {
    return this.questions.ask(run, question, options, signal);
  }

  /** Re-reads whether the user's approval hook is installed (its `approvals` capability), with no exec. */
  refreshApprovals(): void {
    this.hookInstalled = agyApprovalsInstalled(this.d.hooksFile);
  }

  // ---- status -------------------------------------------------------------------------------

  private setStatus(s: BrainStatus): void {
    const changed = JSON.stringify(s) !== JSON.stringify(this.st);
    this.st = s;
    if (changed) {
      try { this.statusListener?.(s); } catch (e) { console.error('[YURI:agy] status listener failed:', e); }
    }
  }

  /** `agy --version` (cached 10 min) and whether the shell-approval hook is installed. */
  private refreshStatus(force = false): Promise<BrainStatus> {
    if (!force && this.checkedAt && this.now() - this.checkedAt < STATUS_TTL_MS) return Promise.resolve(this.st);
    if (this.checking) return this.checking;
    this.checking = (async () => {
      this.hookInstalled = agyApprovalsInstalled(this.d.hooksFile);
      let next: BrainStatus;
      try {
        const out = await this.execFn(this.bin, ['--version']);
        const v = out.code === 0 ? parseVersion(out.stdout) : null;
        const version = v ? v.join('.') : undefined;
        if (!v) next = { state: 'failed', binary: this.bin, detail: "Couldn't read the Antigravity CLI version", agent: 'agy' };
        else if (!atLeast(v, parseVersion(AGY_MIN_VERSION)!)) next = { state: 'failed', binary: this.bin, detail: TOO_OLD, agent: 'agy', version };
        else next = { state: 'ready', binary: this.bin, agent: 'agy', version };
      } catch (err) {
        const missing = (err as NodeJS.ErrnoException)?.code === 'ENOENT';
        next = { state: 'failed', binary: null, detail: missing ? NOT_INSTALLED : "Couldn't run the Antigravity CLI", agent: 'agy' };
      }
      this.checkedAt = this.now();
      this.setStatus(next);
      return next;
    })().finally(() => { this.checking = null; });
    return this.checking;
  }

  private async ensureReady(): Promise<void> {
    const s = await this.refreshStatus();
    if (s.state !== 'ready') throw new BrainUnavailable(s.state === 'failed' && s.detail ? s.detail : 'agy is not ready');
  }

  // ---- one run ------------------------------------------------------------------------------

  private stageForSession(sessionId: string, s: StageEvent): void {
    if (!sessionId) return;
    for (const a of this.active.values()) if (a.run.sessionId === sessionId) this.emitStage(a, s);
  }

  private emitStage(a: Active, s: StageEvent): void {
    if (!a.onStage) return;
    if (s.stage !== 'using_tool' && s.stage === a.lastStage) return;
    a.lastStage = s.stage;
    try { a.onStage(s); } catch (e) { console.error('[YURI:agy] onStage failed:', e); }
  }

  private stageFor(a: Active, e: AgyEvent): void {
    if (e.type === 'init') this.emitStage(a, { stage: 'thinking' });
    else if (e.type === 'step' && e.kind === 'agent_response') {
      this.emitStage(a, { stage: e.textDelta && e.textDelta.trim() ? 'writing' : 'thinking' });
    } else if (e.type === 'step' && e.kind === 'tool' && e.tool && e.state === 'ACTIVE') {
      this.emitStage(a, toolStage(e.tool.name, e.tool.parameters));
    }
  }

  private digestFor(id: string): { outcome: string; files: Set<string> } {
    let d = this.digests.get(id);
    if (!d) {
      d = { outcome: '', files: new Set() };
      this.digests.set(id, d);
      while (this.digests.size > DIGESTS_KEPT) this.digests.delete(this.digests.keys().next().value as string);
    }
    return d;
  }

  /**
   * Starts the run (registry, workspace for a think), spawns agy and waits for it; always ends the
   * run, revokes its bearer, removes its files and closes its cards and questions.
   */
  private async execute(o: {
    kind: BrainRunKind;
    task: string;
    prompt: string;
    cwd: string | null;
    profile: Profile;
    model: TierModel;
    workers: Worker[];
    hardMs: number;
    signal?: AbortSignal;
    resume?: string;
    jobId?: string;
    routineRunId?: string;
    specialistId?: string;
    onStage?: (s: StageEvent) => void;
    onSession?: (id: string) => void;
    onEvent?: (e: AgyEvent) => void;
  }): Promise<Outcome> {
    await this.ensureReady();
    const ep = this.d.endpoint();
    const think = o.kind === 'think';
    // A think's tools need a Yuri-owned folder; anything else runs where the user asked, untouched.
    const ws = think ? makeWorkspace(this.d.runsDir ?? BRAIN_RUNS_DIR, this.d.nodePath ?? process.execPath) : null;
    const cwd = ws ? ws.dir : path.resolve(o.cwd ?? '.');
    let run: BrainRun | null = null;
    try {
      run = this.d.runs.start({
        agent: 'agy' as BrainId, sessionId: null, kind: o.kind, cwd, title: clipLine(o.task.split('\n')[0] ?? '', 80),
        workers: o.workers,
        ...(o.jobId ? { jobId: o.jobId } : {}),
        ...(o.routineRunId ? { routineRunId: o.routineRunId } : {}),
        ...(o.specialistId ? { specialistId: o.specialistId } : {}),
      });
      if (ws && ep) writeMcpConfig(cwd, ep.url, run.token);
      let argv: string[];
      try {
        argv = agyArgv({
          prompt: o.prompt, brief: await this.d.briefFor(run), model: o.model, profile: o.profile, hardMs: o.hardMs,
          ...(o.resume ? { conversationId: o.resume } : {}),
        });
      } catch (err) {
        const msg = (err as Error).message;
        throw /model id/.test(msg) ? new BrainUnavailable(msg, true) : new Error(msg);
      }
      const controller = new AbortController();
      const a: Active = { run, controller, declined: false, lastStage: null, ...(o.onStage ? { onStage: o.onStage } : {}) };
      this.active.set(run.token, a);
      const onUserAbort = () => controller.abort();
      if (o.signal?.aborted) controller.abort();
      else o.signal?.addEventListener('abort', onUserAbort, { once: true });
      const base = ep ? (ep.baseUrl ?? new URL(ep.url).origin) : null;
      const env: Record<string, string> = {};
      // Never an inherited Yuri secret or Gemini key (agy must not spend her voice quota, §6), nor a bridge
      // identity: only this run's own YURI_AGY_* (below) or none.
      for (const [k, v] of Object.entries(process.env)) {
        if (typeof v === 'string' && !k.startsWith('YURI_') && !k.startsWith('GEMINI_') && k !== 'GOOGLE_API_KEY') env[k] = v;
      }
      env.AGENT_WATCH_SKIP = '1';
      if (ep && base) Object.assign(env, agyEnv({ runId: run.id, url: base, token: ep.token }));
      const r = run;
      let conversation: string | null = null;
      this.emitStage(a, { stage: 'starting' });
      let res: AgyRunResult;
      try {
        // Checked right before the spawn: a run whose setup outlived the start of shutdown never starts.
        if (this.stopping) throw new BrainUnavailable('Yuri is shutting down');
        const handle = this.runFn({
          argv: [this.bin, ...argv], cwd, env, hardMs: o.hardMs, signal: controller.signal,
          onConversation: (id) => {
            conversation = id;
            if (!this.d.runs.bindSession(r.token, id)) console.warn(`[YURI:agy] run ${r.id}: session not bound`);
            try { o.onSession?.(id); } catch (e) { console.error('[YURI:agy] onSession failed:', e); }
          },
          onEvent: (e) => {
            this.stageFor(a, e);
            if (e.type === 'step' && e.kind === 'tool' && e.tool && e.state === 'ACTIVE' && WRITE_TOOLS.includes(e.tool.name)) {
              const file = toolPath(e.tool.parameters);
              const id = conversation ?? e.conversationId;
              if (file && id) this.digestFor(id).files.add(path.resolve(cwd, file));
            }
            if (e.type === 'result') {
              const id = conversation ?? e.conversationId;
              if (id && e.usage) this.tally.add(id, e.usage);
              if (id && e.status === 'SUCCESS') this.digestFor(id).outcome = (e.response ?? '').trim();
            }
            try { o.onEvent?.(e); } catch (err) { console.error('[YURI:agy] onEvent failed:', err); }
          },
        });
        a.handle = handle;
        res = await handle.done;
      } finally {
        o.signal?.removeEventListener('abort', onUserAbort);
      }
      const sid = conversation ?? (res.result?.conversationId || null);
      return {
        res, run, declined: a.declined, aborted: !a.declined && !!o.signal?.aborted,
        sessions: sid ? [sid] : [],
      };
    } finally {
      if (run) {
        const a = this.active.get(run.token);
        this.active.delete(run.token);
        this.d.runs.end(run.token, a && (a.declined || a.controller.signal.aborted) ? 'interrupted' : 'done');
        this.d.approvals.expireRun(run.token);
        this.questions.expireRun(run.token);
      }
      ws?.cleanup();
    }
  }

  /** Soft-denied tools: a trace line, and an Activity note (a run can "succeed" without them). */
  private noteDenied(o: Outcome, kind: BrainRunKind, trace?: string[]): void {
    const denied = o.res.softDenied;
    if (!denied.length) return;
    const list = denied.map((d) => safe(d, 40)).join(', ');
    trace?.push(`agy soft-denied (headless): ${list}`);
    try {
      this.d.activity?.record({
        kind: kind === 'think' ? 'think' : 'job', status: 'info', title: 'agy · a tool was denied',
        detail: `agy couldn't use ${list} without a prompt it can't show headless`,
      });
    } catch (e) { console.error('[YURI:agy] activity record failed:', e); }
  }

  /** A failed run as the contract's error (never raw stderr: it can hold a login URL). */
  private failure(o: Outcome, timeoutErr: () => Error): Error {
    const { res } = o;
    if (res.kind === 'spawn_error') {
      if (/ENOENT/.test(res.stderr)) {
        this.checkedAt = 0;
        return new BrainUnavailable(NOT_INSTALLED);
      }
      return new BrainUnavailable("Couldn't start the Antigravity CLI");
    }
    if (res.kind === 'timeout') return timeoutErr();
    if (res.kind === 'stalled') return timeoutErr();
    const r = res.result;
    if (isInterrupted(r)) return new Error('interrupted');
    const why = classifyAgyFailure(r, res.exitCode, res.stderr);
    const text = r?.error ? safe(r.error, 200) : `agy exited ${res.exitCode ?? 'without a code'}${r ? ` (${r.status})` : ' without a result'}`;
    if (why === 'model_unavailable') return new BrainUnavailable(text, true);
    if (why === 'unavailable') return new BrainUnavailable(text);
    return new Error(text);
  }

  async attemptThink(req: ThinkRequest): Promise<{ text: string; sessions: string[] }> {
    const hardMs = thinkHardCap(req);
    let o: Outcome;
    try {
      o = await this.execute({
        kind: 'think', task: req.task, prompt: req.prompt, cwd: null, profile: req.profile, model: req.model,
        workers: req.workers, hardMs, ...(req.onStage ? { onStage: req.onStage } : {}),
        ...(req.signal ? { signal: req.signal } : {}),
      });
    } catch (err) {
      throw Object.assign(err instanceof Error ? err : new Error(String(err)), { sessions: [] as string[] });
    }
    const label = `agy/${req.model.model}`;
    this.noteDenied(o, 'think', req.trace);
    const r = o.res.result;
    if (o.declined) {
      req.trace.push(`${label}: you declined an approval`);
      return { text: DECLINED, sessions: o.sessions };
    }
    if (r?.status === 'SUCCESS') return { text: r.response ?? '', sessions: o.sessions };
    const err = this.failure(o, () => new BrainTimeout());
    req.trace.push(`${label}: ${safe(err.message, 160)}`);
    throw Object.assign(err, { sessions: o.sessions });
  }

  async summarise(): Promise<string> {
    // The router skips agy for roll-ups (toolFreeRuns false); never run one with tools.
    throw new BrainUnavailable(NO_TOOL_FREE);
  }

  async runJob(task: string, cwd: string, opts: RunJobOptions & { model: TierModel }): Promise<string> {
    const lines: string[] = [];
    let text = '';
    const flushText = () => {
      const t = text.trim();
      text = '';
      if (t) lines.push(t);
    };
    const progress = () => {
      if (!opts.onProgress) return;
      try { opts.onProgress(redactGrants([...lines, text.trim()].filter(Boolean).join('\n'))); } catch (e) { console.error('[YURI:agy] onProgress failed:', e); }
    };
    const kind: BrainRunKind = opts.routineRunId ? 'routine' : (opts.kind ?? 'job');
    const profile: Profile = opts.profile ?? (opts.agent === 'plan' ? 'readonly' : 'default');
    const o = await this.execute({
      kind, task, prompt: task, cwd, profile, model: opts.model, workers: opts.workers ?? [],
      hardMs: opts.timeoutMs ?? JOB_TIMEOUT_MS,
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.resumeSessionId ? { resume: opts.resumeSessionId } : {}),
      ...(opts.jobId ? { jobId: opts.jobId } : {}),
      ...(opts.routineRunId ? { routineRunId: opts.routineRunId } : {}),
      ...(opts.specialist ? { specialistId: opts.specialist.id } : {}),
      ...(opts.onStage ? { onStage: opts.onStage } : {}),
      ...(opts.onSession ? { onSession: opts.onSession } : {}),
      onEvent: (e) => {
        if (e.type === 'step' && e.kind === 'agent_response' && e.textDelta) {
          text += e.textDelta;
          progress();
          return;
        }
        const line = formatEvent(e);
        if (!line) return;
        flushText();
        lines.push(line);
        progress();
      },
    });
    this.noteDenied(o, kind);
    if (o.declined) throw declinedError();
    const r = o.res.result;
    if (o.aborted || (o.res.kind === 'aborted' && r?.status !== 'SUCCESS')) throw abortError();
    if (r?.status === 'SUCCESS') return (r.response ?? '').trim();
    throw this.failure(o, () => new Error('The job ran past its time limit.'));
  }

  takeUsage(ids: string[]): Usage | null {
    return this.tally.take(ids);
  }

  reopenUsage(id: string): void {
    this.tally.reopen(id);
  }

  // ---- approvals / questions ------------------------------------------------------------------

  listPermissions(): PermissionRequest[] {
    return this.d.approvals.list();
  }

  async replyPermission(id: string, reply: PermissionReply): Promise<{ ok: boolean; error?: string }> {
    return this.d.approvals.reply(id, reply);
  }

  ownsPermission(id: string): boolean {
    return this.d.approvals.owns(id);
  }

  ownsForm(id: string): boolean {
    return this.questions.owns(id);
  }

  listForms(): YuriForm[] {
    return this.questions.list();
  }

  async replyForm(id: string, answers: Record<string, unknown>): Promise<boolean> {
    return this.questions.reply(id, answers);
  }

  // ---- sessions -------------------------------------------------------------------------------

  private runOf(sid: string): BrainRun | undefined {
    const run = this.d.runs.bySession(sid);
    return run && run.agent === 'agy' ? run : undefined;
  }

  ownsSession(id: string): boolean {
    return !!this.runOf(id);
  }

  /**
   * A think's folder is its temp workspace, gone after the run (and holding her tools while it
   * runs): it is never offered as a session folder (RA5). Cards still show run.cwd.
   */
  async sessionInfo(sid: string): Promise<{ directory?: string; title?: string } | null> {
    const run = this.runOf(sid);
    if (!run) return null;
    return run.kind === 'think' ? { title: run.title } : { directory: run.cwd, title: run.title };
  }

  async sessionKind(sid: string): Promise<string | undefined> {
    return this.runOf(sid)?.kind;
  }

  async sessionWorkers(sid: string): Promise<Worker[]> {
    return this.runOf(sid)?.workers ?? [];
  }

  /** From the run's own stream (agy's transcripts live under ~/.gemini, which Yuri never reads). */
  async digestSession(sid: string, _dir: string): Promise<SessionDigest | null> {
    const d = this.digests.get(sid);
    return d ? { outcome: d.outcome, files: [...d.files], compacted: false } : null;
  }

  async openInTerminalCommand(sid: string, _dir: string): Promise<{ command: string; env: Record<string, string> } | null> {
    if (!PLAIN_ID.test(sid) || this.runOf(sid)?.kind === 'think') return null;
    const bin = /^[\w./-]+$/.test(this.bin) ? this.bin : shq(this.bin);
    return { command: `${bin} --conversation ${shq(sid)}`, env: {} };
  }

  /**
   * `agy models` (cached 1 h). No efforts: the model id carries it (R5). It takes ~5 s, so an expired list
   * is still answered at once while one refresh runs behind it; only the very first call waits.
   */
  async listModels(): Promise<BrainModelOption[] | null> {
    if (this.models && this.now() - this.models.at < MODELS_TTL_MS) return this.models.list;
    if (this.models) {
      void this.refreshModels();
      return this.models.list;
    }
    return this.refreshModels();
  }

  private modelsInFlight: Promise<BrainModelOption[] | null> | null = null;

  private refreshModels(): Promise<BrainModelOption[] | null> {
    this.modelsInFlight ??= this.fetchModels().finally(() => { this.modelsInFlight = null; });
    return this.modelsInFlight;
  }

  private async fetchModels(): Promise<BrainModelOption[] | null> {
    try {
      const out = await this.execFn(this.bin, ['models']);
      if (out.code !== 0) return null;
      const list: BrainModelOption[] = [];
      for (const line of out.stdout.split('\n')) {
        const [id, ...rest] = line.trim().split('\t');
        if (!id || !rest.length || !PLAIN_ID.test(id)) continue;
        list.push({ model: id, label: rest.join(' ').trim() || id, efforts: [] });
      }
      if (!list.length) return null;
      this.models = { at: this.now(), list };
      return list;
    } catch {
      return null;
    }
  }
}
