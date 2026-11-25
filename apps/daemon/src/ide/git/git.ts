// apps/daemon/src/ide/git/git.ts
//
// The git Yuri IDE needs: status, stage / unstage / discard, commits, remotes, branches, the graph, stash
// and the two sides of a file's diff. git always runs through execFile with an argv array, paths after
// `--`, each path checked to stay inside the project folder first; refs and hashes are validated before
// they reach argv, so nothing the UI sends can be read as an option.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  IdeCommitFile, IdeFileVersions, IdeGitBranches, IdeGitCommit, IdeGitFile, IdeGitGraph, IdeGitOpResult, IdeGitRef, IdeGitStatus, IdeStashEntry,
} from '@yuri/shared-types';
import { ideChildEnv } from '../env';
import { clampToRoot } from '../paths';

const execFileAsync = promisify(execFile);
const MAX_BUFFER = 16 * 1024 * 1024;

export interface GitResult { stdout: string; stderr: string; code: number }

// Commands that take paths from the UI run with --literal-pathspecs: `*` or `:(top)x` must name that file, never
// match files outside the project folder. (Not global: check-ignore and stash refuse literal pathspecs.)
const LITERAL = '--literal-pathspecs';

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
  if (rel.length) await runGit(root, [LITERAL, 'add', '--', ...rel]);
}

export async function unstage(root: string, paths: readonly unknown[]): Promise<void> {
  const rel = relPaths(root, paths);
  if (rel.length) await runGit(root, [LITERAL, 'restore', '--staged', '--', ...rel]);
}

/** Throws away working-tree changes: tracked files back to the index, untracked files deleted. */
export async function discard(root: string, paths: readonly unknown[]): Promise<void> {
  const rel = relPaths(root, paths);
  if (!rel.length) return;
  // One untracked path makes `checkout` refuse the whole list, so tracked and untracked go separately.
  const tracked = new Set((await runGit(root, [LITERAL, 'ls-files', '-z', '--', ...rel], { allowFailure: true })).stdout.split('\0').filter(Boolean));
  const t = rel.filter((p) => tracked.has(p));
  const u = rel.filter((p) => !tracked.has(p));
  if (t.length) await runGit(root, [LITERAL, 'checkout', '--', ...t], { allowFailure: true });
  if (u.length) await runGit(root, [LITERAL, 'clean', '-f', '--', ...u], { allowFailure: true });
}

/** The working-tree file, unless it is (or sits behind) a symlink that leads out of the project. */
async function readInside(root: string, rel: string): Promise<string | null> {
  try {
    const real = await fs.promises.realpath(path.join(root, rel));
    const realRoot = await fs.promises.realpath(root);
    if (real !== realRoot && !real.startsWith(realRoot + path.sep)) return null;
    return await fs.promises.readFile(real, 'utf8');
  } catch { return null; }
}

async function showAt(root: string, ref: string, rel: string): Promise<string | null> {
  const r = await runGit(root, ['show', `${ref}:${rel}`], { allowFailure: true });
  return r.code === 0 ? r.stdout : null;
}

/**
 * Working tree: index (else HEAD) vs disk. Staged: HEAD vs index. A commit: its parent vs it (the parent
 * side read at `oldPath` for a rename). null = the side does not exist.
 */
export async function fileVersions(root: string, p: string, staged: boolean, opts: { commit?: string; oldPath?: string } = {}): Promise<IdeFileVersions> {
  const [rel] = relPaths(root, [p]);
  if (opts.commit !== undefined) {
    if (!isCommitHash(opts.commit)) return { original: null, modified: null };
    const [old] = opts.oldPath ? relPaths(root, [opts.oldPath]) : [rel];
    const [original, modified] = await Promise.all([showAt(root, `${opts.commit}^`, old!), showAt(root, opts.commit, rel!)]);
    return { original, modified };
  }
  if (staged) {
    const [original, modified] = await Promise.all([showAt(root, 'HEAD', rel!), showAt(root, '', rel!)]);
    return { original, modified };
  }
  const [index, modified] = await Promise.all([showAt(root, '', rel!), readInside(root, rel!)]);
  if (index === null && modified !== null) return { original: await showAt(root, 'HEAD', rel!), modified };
  return { original: index, modified };
}

// ── commits & remotes ──

export const isCommitHash = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{7,64}$/i.test(v);
const STASH_REF = /^stash@\{\d{1,4}\}$/;

async function remoteOp(root: string, args: string[]): Promise<IdeGitOpResult> {
  const r = await runGit(root, args, { allowFailure: true });
  return { ok: r.code === 0, output: (r.stdout + (r.stderr ? `\n${r.stderr}` : '')).trim() };
}

export async function stageAll(root: string): Promise<void> { await runGit(root, ['add', '-A']); }

export async function commit(root: string, message: string, o: { amend?: boolean } = {}): Promise<{ ok: boolean; message: string }> {
  if (typeof message !== 'string' || !message.trim()) return { ok: false, message: 'Write a commit message' };
  // `-m` takes the next argv element as its value whatever it starts with.
  const r = await runGit(root, ['commit', '-m', message, ...(o.amend ? ['--amend'] : [])], { allowFailure: true });
  return r.code === 0 ? { ok: true, message: r.stdout.trim() } : { ok: false, message: (r.stderr || r.stdout).trim() };
}

export const push = (root: string, setUpstream: boolean): Promise<IdeGitOpResult> =>
  remoteOp(root, setUpstream ? ['push', '-u', 'origin', 'HEAD'] : ['push']);

export const fetchAll = (root: string): Promise<IdeGitOpResult> => remoteOp(root, ['fetch', '--all', '--prune']);

/** `pull --ff-only`; a branch with no upstream is pointed at origin/<branch> when that exists, then pulled. */
export async function pull(root: string): Promise<IdeGitOpResult> {
  const first = await remoteOp(root, ['pull', '--ff-only']);
  if (first.ok || !/no tracking information/i.test(first.output)) return first;
  const branch = (await runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD'], { allowFailure: true })).stdout.trim();
  if (!branch || branch === 'HEAD') return first;
  if ((await runGit(root, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`], { allowFailure: true })).code !== 0) {
    return { ok: false, output: `Branch '${branch}' isn't published yet — there's no origin/${branch} to pull from.\nPush it first; Push sets the upstream at the same time.` };
  }
  if ((await runGit(root, ['branch', `--set-upstream-to=origin/${branch}`, branch], { allowFailure: true })).code !== 0) return first;
  const retry = await remoteOp(root, ['pull', '--ff-only']);
  return retry.ok ? { ok: true, output: `Tracking origin/${branch}.\n${retry.output}`.trim() } : retry;
}

// ── branches ──

export async function listBranches(root: string): Promise<IdeGitBranches> {
  const r = await runGit(root, ['for-each-ref', '--format=%(HEAD)%09%(refname:short)%09%(refname)', 'refs/heads', 'refs/remotes']);
  const local: string[] = [];
  const remote: string[] = [];
  let current: string | null = null;
  for (const line of r.stdout.split('\n')) {
    if (!line) continue;
    const [head, short, full] = line.split('\t') as [string, string, string];
    if (head === '*') current = short;
    if (full.startsWith('refs/heads/')) local.push(short);
    else if (full.startsWith('refs/remotes/') && !short.endsWith('/HEAD') && short.includes('/')) remote.push(short);
  }
  return { current, local, remote };
}

/** A name git accepts as a branch, that can never be read as an option. */
export async function validBranchName(root: string, name: unknown): Promise<boolean> {
  if (typeof name !== 'string' || !name || name.startsWith('-') || name.length > 200) return false;
  return (await runGit(root, ['check-ref-format', '--branch', name], { allowFailure: true })).code === 0;
}

/**
 * Switch to `name`; `create` makes it from HEAD; `remote` (one of the listed remote branches) makes a local
 * branch tracking it (the reference created it from HEAD instead).
 */
export async function checkout(root: string, name: string, o: { create?: boolean; remote?: string } = {}): Promise<IdeGitOpResult> {
  if (o.remote !== undefined) {
    if (!(await listBranches(root)).remote.includes(o.remote)) return { ok: false, output: `There is no remote branch ${o.remote}.` };
    return remoteOp(root, ['checkout', '--track', o.remote]);
  }
  if (!(await validBranchName(root, name))) return { ok: false, output: `"${String(name)}" isn't a valid branch name.` };
  return remoteOp(root, o.create ? ['checkout', '-b', name] : ['checkout', name, '--']);
}

// ── graph ──

export function parseRefs(raw: string): IdeGitRef[] {
  const out: IdeGitRef[] = [];
  for (const part of raw.split(', ')) {
    const t = part.trim();
    if (!t) continue;
    if (t === 'HEAD') out.push({ name: 'HEAD', kind: 'head' });
    else if (t.startsWith('HEAD -> ')) out.push({ name: t.slice(8).replace(/^refs\/heads\//, ''), kind: 'head' });
    else if (t.startsWith('tag: ')) out.push({ name: t.slice(5).replace(/^refs\/tags\//, ''), kind: 'tag' });
    else if (t.startsWith('refs/heads/')) out.push({ name: t.slice(11), kind: 'branch' });
    else if (t.startsWith('refs/remotes/')) { const n = t.slice(13); if (!n.endsWith('/HEAD')) out.push({ name: n, kind: 'remote' }); }
  }
  return out;
}

const SEP = '\x1f';
const EOL = '\x1e';

/** The newest `limit` commits of every branch, remote and tag, newest first, for the graph. */
export async function getGraph(root: string, limit: number): Promise<IdeGitGraph> {
  const n = Math.max(1, Math.min(2000, Math.floor(Number(limit) || 100)));
  const format = ['%H', '%h', '%an', '%ae', '%at', '%P', '%D', '%s'].join(SEP) + EOL;
  const r = await runGit(root, ['log', `-n${n + 1}`, '--date-order', '--decorate=full', `--pretty=format:${format}`, '--branches', '--remotes', '--tags', 'HEAD'], { allowFailure: true });
  if (r.code !== 0) return { commits: [], hasMore: false };
  const commits: IdeGitCommit[] = r.stdout.split(EOL).map((x) => x.trim()).filter(Boolean).map((row) => {
    const [hash, shortHash, author, email, ts, parents, refs, subject] = row.split(SEP);
    return { hash: hash!, shortHash: shortHash!, author: author ?? '', email: email ?? '', ts: Number(ts) * 1000, subject: subject ?? '', parents: parents ? parents.split(' ') : [], refs: parseRefs(refs ?? '') };
  });
  return { commits: commits.slice(0, n), hasMore: commits.length > n };
}

export async function commitFiles(root: string, hash: string): Promise<IdeCommitFile[]> {
  if (!isCommitHash(hash)) return [];
  const r = await runGit(root, ['show', '--format=', '--name-status', '-z', '-M', '--diff-merges=first-parent', hash], { allowFailure: true });
  if (r.code !== 0) return [];
  const parts = r.stdout.split('\0');
  const out: IdeCommitFile[] = [];
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i];
    if (!code) continue;
    const status = code[0]!;
    if (status === 'R' || status === 'C') { out.push({ status, oldPath: parts[i + 1]!, path: parts[i + 2]! }); i += 2; }
    else { out.push({ status, path: parts[i + 1]! }); i += 1; }
  }
  return out;
}

// ── stash ──

export function parseStashList(raw: string): IdeStashEntry[] {
  return raw.split('\n').map((line, index) => {
    const t = line.trim();
    if (!t) return null;
    const [ref, ts, branch, ...rest] = t.split('\t');
    if (!ref) return null;
    const secs = Number.parseInt(ts ?? '0', 10);
    return { ref, index, branch: branch || null, subject: rest.join('\t') || '(no message)', ts: Number.isFinite(secs) ? secs * 1000 : Date.now() };
  }).filter((e): e is IdeStashEntry => e !== null);
}

export async function listStash(root: string): Promise<IdeStashEntry[]> {
  const r = await runGit(root, ['stash', 'list', '--pretty=format:%gd%x09%ct%x09%D%x09%s'], { allowFailure: true });
  return r.code === 0 ? parseStashList(r.stdout) : [];
}

export function stashPush(root: string, message?: string, includeUntracked = true): Promise<IdeGitOpResult> {
  const args = ['stash', 'push'];
  if (includeUntracked) args.push('-u');
  if (message?.trim()) args.push('-m', message.trim());
  return remoteOp(root, args);
}

const stashOp = (op: 'apply' | 'pop' | 'drop') => (root: string, ref: string): Promise<IdeGitOpResult> =>
  STASH_REF.test(ref) ? remoteOp(root, ['stash', op, ref]) : Promise.resolve({ ok: false, output: `"${String(ref)}" isn't a stash entry.` });
export const stashApply = stashOp('apply');
export const stashPop = stashOp('pop');
export const stashDrop = stashOp('drop');
