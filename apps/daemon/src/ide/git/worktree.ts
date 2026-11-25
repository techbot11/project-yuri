// apps/daemon/src/ide/git/worktree.ts
//
// "New worktree" when starting a session in a folder another live session already works in: a linked
// worktree in `<project>/.worktree/<name>` on a new branch `<name>`, kept out of the repo's own status by
// the common dir's info/exclude. Phase 3 adds listing, removal, `.worktreeinclude` and setup scripts.

import fs from 'node:fs';
import path from 'node:path';
import { runGit } from './git';

export const WORKTREE_DIR = '.worktree';
const EXCLUDE_LINE = `/${WORKTREE_DIR}/`;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/;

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

export async function addWorktree(root: string, name: string): Promise<{ ok: true; path: string; branch: string } | { ok: false; error: string }> {
  if (!NAME.test(name) || name.includes('..') || name.endsWith('.lock')) return { ok: false, error: 'Use letters, digits, dots, dashes or underscores (up to 60)' };
  const target = path.join(path.resolve(root), WORKTREE_DIR, name);
  await ensureExcluded(root);
  const r = await runGit(root, ['worktree', 'add', '-b', name, target], { allowFailure: true });
  if (r.code !== 0) return { ok: false, error: (r.stderr || r.stdout || 'git worktree add failed').trim() };
  return { ok: true, path: target, branch: name };
}
