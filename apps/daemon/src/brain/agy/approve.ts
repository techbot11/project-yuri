// apps/daemon/src/brain/agy/approve.ts
//
// An agy brain run's shell commands reach the user's on-screen card through the EXISTING
// `yuri-approvals` PreToolUse hook (agy/approval-hook.ts): the run is spawned with
// YURI_AGY_JOB=brain_<runId>, the bridge POSTs the hook body to /agy/approve, and that handler hands
// `brain_` ids to the function built here. The run id is BrainRun.id (never its bearer); a forged,
// unknown or ended id is denied. The card is asked through the agy lane's RunApprovals, whose
// shellTools include run_command, so a routine grant never auto-approves it.
//
// Timing: the card answers within APPROVAL_TIMEOUT_MS (2 min) of the ask, the bridge's curl gives
// up at 145 s and agy's hook at AGY_HOOK_TIMEOUT_S (150 s), so the user's answer always lands first.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { AGY_HOOK_NAME } from '../../agy/approval-hook';
import type { RunApprovals } from '../run-approvals';
import type { BrainRuns } from '../runs';

/** agy tools that run or feed a shell command (or code with the agent's env): always asked on screen (R28). */
export const AGY_SHELL_TOOLS: readonly string[] = ['run_command', 'send_command_input', 'notebook_execution'];
/** agy tools that start or steer a sub-agent (which runs with its own permissions): always asked. */
export const AGY_SUBAGENT_TOOLS: readonly string[] = ['invoke_subagent', 'define_subagent', 'manage_subagents', 'browser_subagent'];

const BRAIN_PREFIX = 'brain_';
const ENDED = 'This Yuri run has ended.';
const MALFORMED = "Yuri couldn't read that request.";
const SHELL_ONLY = 'Yuri only approves shell commands for this run.';

export type AgyBrainDecision = { decision: 'auto_approve' | 'deny'; reason?: string };
export type AgyBrainApprove = (jobId: string, hookInput: unknown, signal?: AbortSignal) => Promise<AgyBrainDecision>;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function isBrainJob(jobId: string): boolean {
  return typeof jobId === 'string' && jobId.startsWith(BRAIN_PREFIX);
}

/** run_command args that change nothing about what runs or where (or, Cwd, are shown explicitly). */
const KNOWN_ARGS = new Set(['CommandLine', 'Cwd', 'WaitMsBeforeAsync', 'toolSummary', 'Blocking', 'SafeToAutoRun']);
/** An arg we don't know that could name a folder: we cannot say where the command runs, so we deny. */
const FOLDERISH = /cwd|dir|path|folder/i;

/** `judged`: the command alone and the folder it runs in, for Yuri's judgment (the card text is neither). */
type CardInput = { ok: true; input: { command: string }; judged: { input: { command: string }; cwd: string; partial?: true } } | { ok: false; reason: string };

/**
 * What the card shows for a hook body. Only run_command is approved (the installed hook matches
 * nothing else; any other name is forged or a matcher we never vetted). The text is the command
 * line, plus "(in <Cwd>)" when the command's own folder is not the run's (RA2), plus any arg we
 * don't know as key=value: agy's decision carries no input, so the text shown never changes what
 * runs; it only has to show all of it (fail closed on what it cannot show).
 */
function cardInput(hookInput: unknown, runCwd: string): CardInput {
  const call = isObj(hookInput) && isObj(hookInput.toolCall) ? hookInput.toolCall : null;
  if (!call || typeof call.name !== 'string' || !call.name) return { ok: false, reason: MALFORMED };
  if (call.name !== 'run_command') return { ok: false, reason: SHELL_ONLY };
  const args = call.args;
  if (!isObj(args)) return { ok: false, reason: MALFORMED };

  const command = args.CommandLine;
  if (typeof command !== 'string' || !command.trim()) return { ok: false, reason: MALFORMED };
  if (args.Cwd !== undefined && (typeof args.Cwd !== 'string' || !args.Cwd)) return { ok: false, reason: MALFORMED };
  const extra: string[] = [];
  for (const [k, v] of Object.entries(args)) {
    if (KNOWN_ARGS.has(k)) continue;
    if (FOLDERISH.test(k)) return { ok: false, reason: MALFORMED };
    extra.push(`${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`);
  }
  const where = typeof args.Cwd === 'string' ? path.resolve(runCwd, args.Cwd) : null;
  let shown = where && where !== path.resolve(runCwd) ? `${command} (in ${where})` : command;
  if (extra.length) shown += ` [${extra.join(' ')}]`;
  // An argument Yuri does not know may change what runs: the judgment is then told the command is not whole.
  return { ok: true, input: { command: shown }, judged: { input: { command }, cwd: where ?? path.resolve(runCwd), ...(extra.length ? { partial: true as const } : {}) } };
}

export function agyBrainApprove(d: {
  runs: Pick<BrainRuns, 'byId'>;
  approvals: Pick<RunApprovals, 'ask'>;
}): AgyBrainApprove {
  return async (jobId, hookInput, signal) => {
    const run = isBrainJob(jobId) ? d.runs.byId(jobId.slice(BRAIN_PREFIX.length)) : undefined;
    if (!run || run.agent !== 'agy' || run.state !== 'running' || !run.token) return { decision: 'deny', reason: ENDED };
    const card = cardInput(hookInput, run.cwd);
    if (!card.ok) return { decision: 'deny', reason: card.reason };
    // The run's session comes only from agy's own stream: this endpoint's bearer is shared, so the
    // body's conversationId is never trusted to bind one. RunApprovals waits for the stream's.
    const answer = await d.approvals.ask(run, 'run_command', card.input, signal ?? new AbortController().signal, card.judged);
    return answer.allow ? { decision: 'auto_approve' } : { decision: 'deny', reason: answer.message ?? 'Denied from Yuri.' };
  };
}

/**
 * Whether the user's `yuri-approvals` hook is in agy's hooks file, enabled and matching run_command.
 * Read only: Yuri never writes this file from the brain. Never throws: any error is "not installed".
 */
export function agyApprovalsInstalled(hooksFile: string): boolean {
  try {
    const file: unknown = JSON.parse(fs.readFileSync(hooksFile, 'utf8'));
    const entry = isObj(file) ? file[AGY_HOOK_NAME] : undefined;
    if (!isObj(entry) || entry.enabled !== true || !Array.isArray(entry.PreToolUse)) return false;
    return entry.PreToolUse.some((g) => isObj(g) && g.matcher === 'run_command' && Array.isArray(g.hooks)
      && g.hooks.some((h) => isObj(h) && h.type === 'command' && typeof h.command === 'string' && h.command !== ''));
  } catch {
    return false;
  }
}
