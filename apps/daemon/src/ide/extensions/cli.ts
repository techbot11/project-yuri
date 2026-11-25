// apps/daemon/src/ide/extensions/cli.ts
//
// Runs an agent's own CLI for the installed-items and marketplace actions, on the user's click only:
// execFile with an argv array (never a shell string), the IDE child env, a timeout, and output cleaned of
// ANSI for the error message. The runner is injected so tests never run a real agent.

import { execFile } from 'node:child_process';
import { findExecutable } from '../../system-path';
import { ideChildEnv } from '../env';

export interface CliResult { ok: boolean; code: number | null; stdout: string; stderr: string; timedOut: boolean }
export type CliRunner = (bin: string, args: string[], o?: { cwd?: string; timeoutMs?: number }) => Promise<CliResult>;

export const runAgentCli: CliRunner = (bin, args, o = {}) => new Promise((resolve) => {
  const file = findExecutable(bin) ?? bin;
  execFile(file, args, {
    cwd: o.cwd, timeout: o.timeoutMs ?? 120_000, maxBuffer: 8 * 1024 * 1024,
    env: ideChildEnv(process.env, { NO_COLOR: '1', CLICOLOR: '0', GIT_TERMINAL_PROMPT: '0' }),
  }, (err, stdout, stderr) => {
    const e = err as (NodeJS.ErrnoException & { killed?: boolean; code?: number | string }) | null;
    resolve({ ok: !e, code: e ? (typeof e.code === 'number' ? e.code : null) : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? e?.message ?? ''), timedOut: !!e?.killed });
  });
});

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
export const cleanOutput = (s: string): string => s.replace(ANSI, '').replace(/\r/g, '').trim();
export const cliFailure = (r: CliResult, what: string): string =>
  r.timedOut ? `${what}: timed out` : `${what}: ${cleanOutput(r.stderr) || cleanOutput(r.stdout) || `exited with code ${r.code ?? '?'}`}`.slice(0, 2000);

/** A plugin ref / server / marketplace name: starts with a letter or digit, so it can never be read as a flag. */
export const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._@/:+-]{0,200}$/;
export const SCOPES = new Set(['user', 'project', 'local']);
