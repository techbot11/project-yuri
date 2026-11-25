// apps/daemon/src/ide/git/worktree.ts
//
// Linked worktrees of a project: listed from `git worktree list --porcelain`, created in
// `<project>/.worktree/<dir>` (kept out of the repo's own status by the common dir's info/exclude) on a new
// or existing branch, with the project's `.worktreeinclude` files copied in, and removed (`--force` only
// when the user said so after a "has changes" refusal). Names and bases are validated before argv.

import fs from 'node:fs';
import path from 'node:path';
import type { IdeWorktree, IdeWorktreeSuggestion } from '@yuri/shared-types';
import { listBranches, runGit, validBranchName } from './git';
import { copyWorktreeIncludes } from './worktree-setup';

export const WORKTREE_DIR = '.worktree';
const EXCLUDE_LINE = `/${WORKTREE_DIR}/`;

async function ensureExcluded(root: string): Promise<void> {
  const r = await runGit(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { allowFailure: true });
  const common = r.code === 0 ? r.stdout.trim() : '';
  if (!common) return;
  const file = path.join(common, 'info', 'exclude');
  let current = '';
  try { current = await fs.promises.readFile(file, 'utf8'); } catch { await fs.promises.mkdir(path.dirname(file), { recursive: true }); }
  if (current.split('\n').some((l) => l.trim() === EXCLUDE_LINE)) return;
  const sep = current && !current.endsWith('\n') ? '\n' : '';
  await fs.promises.appendFile(file, `${sep}# yuri-ide: linked worktrees created in-repo\n${EXCLUDE_LINE}\n`, 'utf8');
}

export function parseWorktreeList(raw: string): IdeWorktree[] {
  const out: IdeWorktree[] = [];
  for (const block of raw.split('\n\n')) {
    const lines = block.split('\n').filter(Boolean);
    if (!lines.length) continue;
    const w: IdeWorktree = { path: '', branch: null, head: null, isMain: false, isLocked: false, isPrunable: false };
    let bare = false;
    for (const line of lines) {
      const sp = line.indexOf(' ');
      const key = sp === -1 ? line : line.slice(0, sp);
      const value = sp === -1 ? '' : line.slice(sp + 1);
      if (key === 'worktree') w.path = value;
      else if (key === 'HEAD') w.head = value || null;
      else if (key === 'branch') w.branch = value.startsWith('refs/heads/') ? value.slice(11) : value;
      else if (key === 'bare') bare = true;
      else if (key === 'locked') w.isLocked = true;
      else if (key === 'prunable') w.isPrunable = true;
    }
    if (!w.path) continue;
    w.isMain = out.length === 0 || bare;
    out.push(w);
  }
  return out;
}

export async function listWorktrees(root: string): Promise<IdeWorktree[]> {
  const r = await runGit(root, ['worktree', 'list', '--porcelain'], { allowFailure: true });
  return r.code === 0 ? parseWorktreeList(r.stdout) : [];
}

export const branchToDirName = (b: string): string => b.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'worktree';

/** The first free `wt-N` (as a branch and as a folder), and what the dialog shows next to it. */
export async function suggestWorktree(root: string): Promise<IdeWorktreeSuggestion> {
  const [branches, worktrees] = await Promise.all([listBranches(root).catch(() => null), listWorktrees(root)]);
  const unavailableBranches = worktrees.map((w) => w.branch).filter((b): b is string => !!b);
  const taken = new Set([...unavailableBranches, ...(branches?.local ?? [])]);
  const usedDirs = new Set(worktrees.map((w) => path.basename(w.path)));
  let branch = '';
  for (let i = 1; i < 1000 && !branch; i++) {
    const c = `wt-${i}`;
    if (!taken.has(c) && !usedDirs.has(branchToDirName(c)) && !fs.existsSync(path.join(root, WORKTREE_DIR, c))) branch = c;
  }
  if (!branch) branch = `wt-${Date.now()}`;
  return { path: `${WORKTREE_DIR}/${branchToDirName(branch)}`, branch, baseBranch: branches?.current ?? null, unavailableBranches };
}

export type AddWorktreeResult = { ok: true; path: string; branch: string; copied?: string[] } | { ok: false; error: string };

/** A worktree on `branch` (new, from `base` or HEAD; or an existing local branch) in `.worktree/<dir>`. */
export async function addWorktree(root: string, o: { branch: string; newBranch: boolean; base?: string }): Promise<AddWorktreeResult> {
  const branch = typeof o.branch === 'string' ? o.branch.trim() : '';
  if (!(await validBranchName(root, branch))) return { ok: false, error: `"${branch}" isn't a valid branch name.` };
  if (!o.newBranch && !(await listBranches(root)).local.includes(branch)) return { ok: false, error: `There is no branch ${branch}.` };
  if (o.base !== undefined && o.base !== '') {
    const ok = !o.base.startsWith('-') && (await runGit(root, ['rev-parse', '--verify', '--quiet', `${o.base}^{commit}`], { allowFailure: true })).code === 0;
    if (!ok) return { ok: false, error: `"${o.base}" isn't a branch or commit.` };
  }
  const target = path.join(path.resolve(root), WORKTREE_DIR, branchToDirName(branch));
  await ensureExcluded(root);
  const args = o.newBranch ? ['worktree', 'add', '-b', branch, target, ...(o.base ? [o.base] : [])] : ['worktree', 'add', target, branch];
  const r = await runGit(root, args, { allowFailure: true });
  if (r.code !== 0) return { ok: false, error: (r.stderr || r.stdout || 'git worktree add failed').trim() };
  const copied = await copyWorktreeIncludes(root, target);
  return { ok: true, path: target, branch, ...(copied.length ? { copied } : {}) };
}

export async function removeWorktree(root: string, wtPath: string, force: boolean): Promise<{ ok: true } | { ok: false; error: string; dirty: boolean }> {
  const r = await runGit(root, ['worktree', 'remove', ...(force ? ['--force'] : []), '--', wtPath], { allowFailure: true });
  if (r.code === 0) return { ok: true };
  const error = (r.stderr || r.stdout || 'git worktree remove failed').trim();
  return { ok: false, error, dirty: /contains modified or untracked files/i.test(error) };
}

export async function pruneWorktrees(root: string): Promise<void> {
  await runGit(root, ['worktree', 'prune'], { allowFailure: true });
}
