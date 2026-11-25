import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { addWorktree } from './worktree';

let root: string;
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yide-wt-')));
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.com'); git('config', 'user.name', 'T'); git('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(root, 'a.txt'), 'x');
  git('add', '.'); git('commit', '-qm', 'init');
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('addWorktree', () => {
  it('creates the folder, branch and exclude line', async () => {
    const r = await addWorktree(root, 'fix-login');
    expect(r).toEqual({ ok: true, path: path.join(root, '.worktree', 'fix-login'), branch: 'fix-login' });
    expect(fs.existsSync(path.join(root, '.worktree', 'fix-login', 'a.txt'))).toBe(true);
    const exclude = fs.readFileSync(path.join(root, '.git', 'info', 'exclude'), 'utf8');
    expect(exclude).toContain('/.worktree/');
    expect(git('status', '--porcelain')).toBe('');
    await addWorktree(root, 'second');
    expect(fs.readFileSync(path.join(root, '.git', 'info', 'exclude'), 'utf8').match(/\/\.worktree\//g)).toHaveLength(1);
  });

  it('refuses a bad name', async () => {
    for (const bad of ['', '../up', 'a b', '-x', 'x'.repeat(61)]) expect((await addWorktree(root, bad)).ok).toBe(false);
    expect((await addWorktree(root, 'main')).ok).toBe(false);   // branch exists: git's own error comes back
  });
});
