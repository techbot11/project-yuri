// apps/daemon/src/brain/cli-brains.ts
//
// The CLI brains (Claude Code, agy) and the plumbing they share, built once for the daemon: one
// run registry (BrainRuns), each brain's own approvals and questions (distinct id prefixes, so a
// card id names the brain that owns it), and the three ways the loopback endpoint reaches a run —
// its `yuri_ask_user`, its `approval_prompt` and agy's `/agy/approve` bridge. The server registers
// both brains with the router and hands these to the endpoint; nothing here decides routing.

import fs from 'node:fs';
import path from 'node:path';
import type { ActivityLog } from '../activity-log';
import type { ApprovalAnswer } from '../connectors/endpoint';
import type { RoutineGrants } from '../routines/grants';
import { AgyBrain, agyRunApprovals, type AgyBrainDeps } from './agy/agy-brain';
import { agyBrainApprove, type AgyBrainApprove } from './agy/approve';
import { ClaudeBrain, type ClaudeBrainDeps } from './claude/claude-brain';
import type { RunApprovals } from './run-approvals';
import { BRAIN_RUNS_DIR } from './run-files';
import { RunQuestions } from './run-questions';
import { BrainRuns, type BrainRun } from './runs';
import type { JudgeOutcome } from '../specialists/judge';
import type { CardGrant } from '../specialists/card-grants';

/** Question ids per brain: `yuri-form-cq_c_…` is Claude's, `yuri-form-cq_a_…` agy's. */
export const CLAUDE_QUESTION_PREFIX = 'cq_c_';
export const AGY_QUESTION_PREFIX = 'cq_a_';

/** What a run dir left by an earlier process is called (run-files.ts `run-`, an agy think workspace `agy-`). */
const LEFTOVER_RUN_DIR = /^(run|agy)-/;

export interface CliBrainsDeps {
  /** The run registry file (no tokens in it). */
  runsFile: string;
  /** Per-run private dirs (briefs, MCP configs, agy think workspaces). */
  runFilesDir?: string;
  /** Yuri's own Claude Code "Always" rules (`--settings`). */
  claudeSettingsFile: string;
  /** agy's hooks file, read only (is the `yuri-approvals` hook installed?). */
  agyHooksFile: string;
  /** A neutral folder for Claude thinks and roll-ups. */
  thinkDir?: string;
  grants: Pick<RoutineGrants, 'forRun'>;
  activity: Pick<ActivityLog, 'record'>;
  /** The loopback endpoint, or null while it is down. `token` is the shared bearer agy's bridge uses (RA4). */
  endpoint(): { url: string; token: string; baseUrl: string } | null;
  /** The `yuri` plugin's brief for a run. */
  briefFor(run: BrainRun): Promise<string>;
  /** The connector ids assigned to a specialist, or null for an ordinary run. */
  specialistConnectors?(specialistId: string): Promise<string[] | null>;
  judge?(run: BrainRun, toolName: string, input: unknown, real?: { cwd?: string; partial?: boolean }): Promise<JudgeOutcome | null>;
  /** "Always" on a specialist's card (`specialists/card-grants.ts`). */
  rememberAlways?(specialistId: string, grant: CardGrant): void;
  hasWindow?(): boolean;
  speakDeny?(run: BrainRun, toolName: string, input: unknown): void;
  /** Claude models the user configured (listed after the aliases). */
  claudeModels?: () => string[];
  /** Test seams. */
  claude?: Pick<ClaudeBrainDeps, 'run' | 'exec' | 'readTranscript' | 'now'> & { approvalTimeoutMs?: number };
  agy?: Pick<AgyBrainDeps, 'run' | 'exec' | 'binary' | 'nodePath' | 'now'> & { approvalTimeoutMs?: number };
  questionTimeoutMs?: number;
}

export interface CliBrains {
  runs: BrainRuns;
  claude: ClaudeBrain;
  agy: AgyBrain;
  /** A run's `yuri_ask_user`: a question card from the brain that owns the run. */
  askUser(run: BrainRun, question: string, options: string[] | undefined, signal?: AbortSignal): Promise<string>;
  /** A run's `approval_prompt` (Claude Code's --permission-prompt-tool): a card from the owning brain. */
  approveTool(run: BrainRun, toolName: string, input: Record<string, unknown>, signal: AbortSignal): Promise<ApprovalAnswer>;
  /** Resolves the connector scope from the run registry's trusted specialist id. */
  specialistConnectors(run: BrainRun): Promise<string[] | null>;
  /** `/agy/approve` for `brain_<run id>` jobs (an agy run's shell commands). */
  agyApprove: AgyBrainApprove;
  /**
   * On daemon start, before any run: runs an earlier process left `running` are marked interrupted
   * (their bearers died with it), and every run dir left behind is removed (it may hold a dead
   * bearer). Their cards and questions lived in that process's memory only: windows drop them when
   * they rejoin (the permission snapshot replaces the list; questions are cleared on open).
   */
  sweep(): BrainRun[];
}

/**
 * The user installed or removed agy's approval hook: a brain `ai.brain` chooses re-checks its whole
 * status (the hook and `agy --version`); one nobody chose only re-reads the hook — no agy exec, no
 * status change broadcast.
 */
export async function agyHookChanged(cli: Pick<CliBrains, 'agy'>, chosen: boolean): Promise<void> {
  if (chosen) await cli.agy.warm();
  else cli.agy.refreshApprovals();
}

export function createCliBrains(d: CliBrainsDeps): CliBrains {
  const runFilesDir = d.runFilesDir ?? BRAIN_RUNS_DIR;
  const runs = new BrainRuns(d.runsFile);
  const isLive = (run: BrainRun): boolean => !!run.token && runs.byToken(run.token) === run;

  const claudeQuestions = new RunQuestions(d.questionTimeoutMs, { prefix: CLAUDE_QUESTION_PREFIX, isLive });
  const claude = new ClaudeBrain({
    runs,
    approvals: { grants: d.grants, activity: d.activity, judge: d.judge, rememberAlways: d.rememberAlways, hasWindow: d.hasWindow, speakDeny: d.speakDeny, ...(d.claude?.approvalTimeoutMs !== undefined ? { timeoutMs: d.claude.approvalTimeoutMs } : {}) },
    questions: claudeQuestions,
    endpoint: () => {
      const ep = d.endpoint();
      return ep ? { url: ep.url } : null;
    },
    dirs: { runFiles: runFilesDir, settingsFile: d.claudeSettingsFile, ...(d.thinkDir ? { think: d.thinkDir } : {}) },
    briefFor: (run) => d.briefFor(run),
    ...(d.claudeModels ? { configuredModels: d.claudeModels } : {}),
    ...(d.claude?.run ? { run: d.claude.run } : {}),
    ...(d.claude?.exec ? { exec: d.claude.exec } : {}),
    ...(d.claude?.readTranscript ? { readTranscript: d.claude.readTranscript } : {}),
    ...(d.claude?.now ? { now: d.claude.now } : {}),
  });

  let agy: AgyBrain | null = null;
  const agyApprovals: RunApprovals = agyRunApprovals({
    runs, grants: d.grants, activity: d.activity, judge: d.judge, rememberAlways: d.rememberAlways, hasWindow: d.hasWindow, speakDeny: d.speakDeny,
    interrupt: (token) => agy?.interrupt(token),
    ...(d.agy?.approvalTimeoutMs !== undefined ? { timeoutMs: d.agy.approvalTimeoutMs } : {}),
  });
  agy = new AgyBrain({
    runs,
    approvals: agyApprovals,
    questions: new RunQuestions(d.questionTimeoutMs, { prefix: AGY_QUESTION_PREFIX, isLive }),
    endpoint: () => d.endpoint(),
    hooksFile: d.agyHooksFile,
    briefFor: (run) => d.briefFor(run),
    activity: d.activity,
    runsDir: runFilesDir,
    ...(d.agy?.run ? { run: d.agy.run } : {}),
    ...(d.agy?.exec ? { exec: d.agy.exec } : {}),
    ...(d.agy?.binary ? { binary: d.agy.binary } : {}),
    ...(d.agy?.nodePath ? { nodePath: d.agy.nodePath } : {}),
    ...(d.agy?.now ? { now: d.agy.now } : {}),
  });
  const agyBrain = agy;

  return {
    runs,
    claude,
    agy: agyBrain,
    askUser: (run, question, options, signal) => {
      if (run.agent === 'claude') return claudeQuestions.ask(run, question, options, signal);
      if (run.agent === 'agy') return agyBrain.askUser(run, question, options, signal);
      return Promise.resolve('Questions to the user are not available here; carry on without asking.');
    },
    approveTool: (run, toolName, input, signal) => {
      if (run.agent === 'claude') return claude.approvals.ask(run, toolName, input, signal);
      // agy has no permission-prompt tool: its shell reaches cards through its own hook.
      return Promise.resolve({ allow: false, message: 'Approvals for this run go through its own hook.' });
    },
    specialistConnectors: (run) => run.specialistId && d.specialistConnectors
      ? d.specialistConnectors(run.specialistId)
      : Promise.resolve(null),
    agyApprove: agyBrainApprove({ runs, approvals: agyApprovals }),
    sweep: () => {
      const swept = runs.sweepInterrupted();
      let entries: string[] = [];
      try { entries = fs.readdirSync(runFilesDir); } catch { /* no runs dir yet */ }
      for (const name of entries) {
        if (!LEFTOVER_RUN_DIR.test(name)) continue;
        try { fs.rmSync(path.join(runFilesDir, name), { recursive: true, force: true }); } catch (e) {
          console.warn('[YURI:brain] could not remove a leftover run dir:', (e as Error).message);
        }
      }
      if (swept.length) console.log(`[YURI:brain] ${swept.length} brain run(s) from before the restart marked interrupted`);
      return swept;
    },
  };
}
