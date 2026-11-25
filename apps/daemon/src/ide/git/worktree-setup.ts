// apps/daemon/src/ide/git/worktree-setup.ts
//
// What happens around a worktree's life: `.worktreeinclude` (gitignored files such as `.env` copied from the
// project into a new worktree, never overwriting), the project's setup script (written to a file in the
// repo's git dir and run in a terminal the user watches) and its cleanup script (run before removal; when
// it fails the worktree is kept). Both scripts get YURI_IDE_ROOT_PATH / _WORKTREE_PATH / _WORKTREE_BRANCH.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { ideChildEnv } from '../env';
import { runGit } from './git';

const execFileAsync = promisify(execFile);
export const WORKTREE_INCLUDE_FILE = '.worktreeinclude';
const MAX_INCLUDE_BYTES = 256 * 1024;
const MAX_INCLUDE_ENTRIES = 200;
const CLEANUP_TIMEOUT_MS = 120_000;
const OUTPUT_TAIL = 2_000;

/** Plain relative entries only: no comments, negations, globs, absolute paths, `..` or `.git`. */
export function parseIncludeFile(raw: string): string[] {
  const out: string[] = [];
  for (const line of raw.split('\n')) {
    const e = line.trim();
    if (!e || e.startsWith('#') || e.startsWith('!') || /[*?[\]]/.test(e) || path.isAbsolute(e)) continue;
    const clean = path.normalize(e).replace(/[\\/]+$/, '');
    if (!clean || clean === '.' || clean.startsWith('..') || clean.split(path.sep).includes('.git')) continue;
    out.push(clean);
    if (out.length >= MAX_INCLUDE_ENTRIES) break;
  }
  return [...new Set(out)];
}

/** Copies each listed entry that exists AND is gitignored in the project; returns what it copied. */
export async function copyWorktreeIncludes(root: string, wt: string): Promise<string[]> {
  let raw: string;
  try {
    const file = path.join(root, WORKTREE_INCLUDE_FILE);
    if ((await fs.promises.stat(file)).size > MAX_INCLUDE_BYTES) return [];
    raw = await fs.promises.readFile(file, 'utf8');
  } catch { return []; }
  const copied: string[] = [];
  for (const entry of parseIncludeFile(raw)) {
    const src = path.join(root, entry);
    if (!fs.existsSync(src)) continue;
    if ((await runGit(root, ['check-ignore', '-q', '--', entry], { allowFailure: true })).code !== 0) continue;
    try {
      await fs.promises.cp(src, path.join(wt, entry), { recursive: true, force: false, errorOnExist: false });
      copied.push(entry);
    } catch { /* unreadable entry: skipped */ }
  }
  return copied;
}

const shellQuote = (v: string): string => `'${v.replace(/'/g, `'\\''`)}'`;

export const scriptEnv = (rootPath: string, wt: string, branch: string): Record<string, string> => ({
  YURI_IDE_ROOT_PATH: rootPath, YURI_IDE_WORKTREE_PATH: wt, YURI_IDE_WORKTREE_BRANCH: branch,
});

async function scriptDir(root: string): Promise<string> {
  const g = await runGit(root, ['rev-parse', '--absolute-git-dir'], { allowFailure: true });
  const dir = g.code === 0 && g.stdout.trim() ? path.join(g.stdout.trim(), 'yuri-ide') : path.join(os.tmpdir(), 'yuri-ide-scripts');
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** The command a terminal runs for the project's setup script in a new worktree, or null when there is none. */
export async function prepareSetupCommand(project: { path: string; worktreeSetup: string | null }, wt: string, branch: string): Promise<string | null> {
  const script = project.worktreeSetup?.trim();
  if (!script) return null;
  try {
    // One file per worktree: a second worktree made before the first terminal starts must not overwrite it.
    const file = path.join(await scriptDir(project.path), `worktree-setup-${path.basename(wt).replace(/[^a-zA-Z0-9._-]/g, '-') || 'worktree'}.sh`);
    const exports = Object.entries(scriptEnv(project.path, wt, branch)).map(([k, v]) => `export ${k}=${shellQuote(v)}`).join('\n');
    await fs.promises.writeFile(file, `set -e\n${exports}\n\n${script}\n`, { encoding: 'utf8', mode: 0o700 });
    return `/bin/bash ${shellQuote(file)}`;
  } catch { return null; }
}

/** Runs the project's cleanup script in the worktree (bash, 2 min cap). */
export async function runCleanupScript(project: { path: string; worktreeCleanup: string | null }, wt: string, branch: string): Promise<{ ok: true } | { ok: false; output: string }> {
  const script = project.worktreeCleanup?.trim();
  if (!script) return { ok: true };
  try {
    await execFileAsync('/bin/bash', ['-c', `set -e\n${script}`], {
      cwd: wt, timeout: CLEANUP_TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024,
      env: ideChildEnv(process.env, { GIT_TERMINAL_PROMPT: '0', ...scriptEnv(project.path, wt, branch) }),
    });
    return { ok: true };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string; killed?: boolean };
    const output = `${e.stdout ?? ''}${e.stderr ?? ''}`.trim() || e.message || 'failed';
    return { ok: false, output: `${e.killed ? `Timed out after ${CLEANUP_TIMEOUT_MS / 1000}s.\n` : ''}${output.slice(-OUTPUT_TAIL)}` };
  }
}
