// apps/daemon/src/ide/git/git.ts
//
// The git the editor needs: status, stage / unstage / discard, and the two sides of a file's diff.
// Phase 3 adds commits, branches, log, stash and remotes here. git always runs through execFile with an
// argv array, paths after `--`, each path checked to stay inside the project folder first.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { IdeFileVersions, IdeGitFile, IdeGitStatus } from '@yuri/shared-types';
import { ideChildEnv } from '../env';
import { clampToRoot } from '../paths';

const execFileAsync = promisify(execFile);
const MAX_BUFFER = 16 * 1024 * 1024;

export interface GitResult { stdout: string; stderr: string; code: number }

export async function runGit(cwd: string, args: string[], { allowFailure = false } = {}): Promise<GitResult> {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, { cwd, maxBuffer: MAX_BUFFER, env: ideChildEnv(process.env, { GIT_TERMINAL_PROMPT: '0' }) });
    return { stdout, stderr, code: 0 };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string; code?: unknown };
    if (allowFailure) return { stdout: e.stdout ?? '', stderr: e.stderr ?? e.message ?? '', code: typeof e.code === 'number' ? e.code : 1 };
    throw new Error((e.stderr || e.stdout || e.message || '').trim() || 'git command failed');
  }
}

/** Project-relative, `/`-separated forms of `paths`; throws when one leaves the project. */
export function relPaths(root: string, paths: readonly unknown[]): string[] {
  return paths.map((p) => {
    const abs = typeof p === 'string' && p ? clampToRoot(root, p) : null;
    if (!abs || abs === path.resolve(root)) throw new Error('Path is outside the project root');
    return path.relative(path.resolve(root), abs).split(path.sep).join('/');
  });
}

export function parseStatusZ(raw: string): IdeGitFile[] {
  const out: IdeGitFile[] = [];
  const parts = raw.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry) continue;
    const x = entry[0]!;
    const y = entry[1]!;
    const p = entry.slice(3);
    let oldPath: string | undefined;
    if (x === 'R' || x === 'C') { oldPath = parts[i + 1]; i += 1; }
    const untracked = x === '?' && y === '?';
    const isDir = p.endsWith('/');
    out.push({
      path: isDir ? p.slice(0, -1) : p, ...(oldPath !== undefined ? { oldPath } : {}),
      index: x === ' ' ? null : x, worktree: y === ' ' ? null : y, untracked, staged: !untracked && x !== ' ' && x !== '?',
      ...(isDir ? { isDir: true } : {}),
    });
  }
  return out;
}

const NO_REPO: IdeGitStatus = { enabled: false, branch: null, upstream: null, hasRemote: false, ahead: 0, behind: 0, files: [] };
const inflight = new Map<string, Promise<IdeGitStatus>>();

/** One status per folder at a time: callers that ask while one runs share it. */
export function getStatus(root: string): Promise<IdeGitStatus> {
  const running = inflight.get(root);
  if (running) return running;
  const run = computeStatus(root).finally(() => inflight.delete(root));
  inflight.set(root, run);
  return run;
}

async function computeStatus(root: string): Promise<IdeGitStatus> {
  const inside = await runGit(root, ['rev-parse', '--is-inside-work-tree'], { allowFailure: true });
  if (inside.code !== 0 || inside.stdout.trim() !== 'true' || !fs.existsSync(path.join(root, '.git'))) return NO_REPO;
  const head = await runGit(root, ['symbolic-ref', '--short', 'HEAD'], { allowFailure: true });
  const branch = head.code === 0 ? head.stdout.trim() : null;
  let upstream: string | null = null;
  let hasRemote = false;
  let ahead = 0;
  let behind = 0;
  if (branch) {
    const up = await runGit(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], { allowFailure: true });
    if (up.code === 0) {
      upstream = up.stdout.trim();
      hasRemote = true;
      const counts = await runGit(root, ['rev-list', '--left-right', '--count', `${upstream}...HEAD`], { allowFailure: true });
      if (counts.code === 0) [behind, ahead] = counts.stdout.trim().split(/\s+/).map((n) => Number(n) || 0) as [number, number];
    } else hasRemote = (await runGit(root, ['remote', 'get-url', 'origin'], { allowFailure: true })).code === 0;
  }
  const files = parseStatusZ((await runGit(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])).stdout);
  return { enabled: true, branch, upstream, hasRemote, ahead, behind, files };
}

export async function stage(root: string, paths: readonly unknown[]): Promise<void> {
  const rel = relPaths(root, paths);
  if (rel.length) await runGit(root, ['add', '--', ...rel]);
}

export async function unstage(root: string, paths: readonly unknown[]): Promise<void> {
  const rel = relPaths(root, paths);
  if (rel.length) await runGit(root, ['restore', '--staged', '--', ...rel]);
}

/** Throws away working-tree changes: tracked files back to the index, untracked files deleted. */
export async function discard(root: string, paths: readonly unknown[]): Promise<void> {
  const rel = relPaths(root, paths);
  if (!rel.length) return;
  // One untracked path makes `checkout` refuse the whole list, so tracked and untracked go separately.
  const tracked = new Set((await runGit(root, ['ls-files', '-z', '--', ...rel], { allowFailure: true })).stdout.split('\0').filter(Boolean));
  const t = rel.filter((p) => tracked.has(p));
  const u = rel.filter((p) => !tracked.has(p));
  if (t.length) await runGit(root, ['checkout', '--', ...t], { allowFailure: true });
  if (u.length) await runGit(root, ['clean', '-f', '--', ...u], { allowFailure: true });
}

async function showAt(root: string, ref: string, rel: string): Promise<string | null> {
  const r = await runGit(root, ['show', `${ref}:${rel}`], { allowFailure: true });
  return r.code === 0 ? r.stdout : null;
}

/** Working tree: index (else HEAD) vs disk. Staged: HEAD vs index. null = the side does not exist. */
export async function fileVersions(root: string, p: string, staged: boolean): Promise<IdeFileVersions> {
  const [rel] = relPaths(root, [p]);
  if (staged) {
    const [original, modified] = await Promise.all([showAt(root, 'HEAD', rel!), showAt(root, '', rel!)]);
    return { original, modified };
  }
  const [index, modified] = await Promise.all([showAt(root, '', rel!), fs.promises.readFile(path.join(root, rel!), 'utf8').catch(() => null)]);
  if (index === null && modified !== null) return { original: await showAt(root, 'HEAD', rel!), modified };
  return { original: index, modified };
}
