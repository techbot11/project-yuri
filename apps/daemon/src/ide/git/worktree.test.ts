import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { addWorktree, listWorktrees, parseWorktreeList, removeWorktree, suggestWorktree } from './worktree';
import { copyWorktreeIncludes, parseIncludeFile, prepareSetupCommand, runCleanupScript } from './worktree-setup';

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

describe('worktrees', { timeout: 30_000 }, () => {
  it('creates the folder, branch and exclude line', async () => {
    const r = await addWorktree(root, { branch: 'fix-login', newBranch: true });
    expect(r).toEqual({ ok: true, path: path.join(root, '.worktree', 'fix-login'), branch: 'fix-login' });
    expect(fs.existsSync(path.join(root, '.worktree', 'fix-login', 'a.txt'))).toBe(true);
    expect(fs.readFileSync(path.join(root, '.git', 'info', 'exclude'), 'utf8')).toContain('/.worktree/');
    expect(git('status', '--porcelain')).toBe('');
    await addWorktree(root, { branch: 'feat/second', newBranch: true });
    expect(fs.existsSync(path.join(root, '.worktree', 'feat-second'))).toBe(true);
    expect(fs.readFileSync(path.join(root, '.git', 'info', 'exclude'), 'utf8').match(/\/\.worktree\//g)).toHaveLength(1);
  });

  it('refuses bad names and bases', async () => {
    for (const bad of ['', '../up', 'a b', '-x', '--force']) expect((await addWorktree(root, { branch: bad, newBranch: true })).ok).toBe(false);
    expect((await addWorktree(root, { branch: 'main', newBranch: true })).ok).toBe(false);
    expect((await addWorktree(root, { branch: 'nope', newBranch: false })).ok).toBe(false);
    expect((await addWorktree(root, { branch: 'x', newBranch: true, base: '--orphan' })).ok).toBe(false);
  });

  it('adds a worktree on an existing branch and from a base', async () => {
    git('branch', 'side');
    expect(await addWorktree(root, { branch: 'side', newBranch: false })).toMatchObject({ ok: true, branch: 'side' });
    expect(await addWorktree(root, { branch: 'from-main', newBranch: true, base: 'main' })).toMatchObject({ ok: true, branch: 'from-main' });
  });

  it('parseWorktreeList marks main, locked and prunable', () => {
    const raw = 'worktree /r\nHEAD aaa\nbranch refs/heads/main\n\nworktree /r/.worktree/x\nHEAD bbb\nbranch refs/heads/x\nlocked\n\nworktree /gone\nHEAD ccc\ndetached\nprunable gitdir file points to non-existent location\n';
    expect(parseWorktreeList(raw)).toEqual([
      { path: '/r', branch: 'main', head: 'aaa', isMain: true, isLocked: false, isPrunable: false },
      { path: '/r/.worktree/x', branch: 'x', head: 'bbb', isMain: false, isLocked: true, isPrunable: false },
      { path: '/gone', branch: null, head: 'ccc', isMain: false, isLocked: false, isPrunable: true },
    ]);
  });

  it('suggestWorktree skips taken branches and folders', async () => {
    git('branch', 'wt-1');
    await addWorktree(root, { branch: 'other', newBranch: true });
    git('worktree', 'move', path.join(root, '.worktree', 'other'), path.join(root, '.worktree', 'wt-2'));
    const s = await suggestWorktree(root);
    expect(s).toEqual({ path: '.worktree/wt-3', branch: 'wt-3', baseBranch: 'main', unavailableBranches: ['main', 'other'] });
  });

  it('copies gitignored includes only, and lists/removes', async () => {
    fs.writeFileSync(path.join(root, '.gitignore'), '.env\nlocal/\n');
    fs.writeFileSync(path.join(root, '.env'), 'SECRET=1');
    fs.mkdirSync(path.join(root, 'local')); fs.writeFileSync(path.join(root, 'local', 'x'), '1');
    fs.writeFileSync(path.join(root, 'tracked.txt'), 't');
    fs.writeFileSync(path.join(root, '.worktreeinclude'), '.env\nlocal/\ntracked.txt\nmissing\n');
    git('add', '.gitignore', 'tracked.txt', '.worktreeinclude'); git('commit', '-qm', 'more');
    const r = await addWorktree(root, { branch: 'inc', newBranch: true });
    expect(r).toMatchObject({ ok: true, copied: ['.env', 'local'] });
    const wt = path.join(root, '.worktree', 'inc');
    expect(fs.readFileSync(path.join(wt, '.env'), 'utf8')).toBe('SECRET=1');
    expect((await listWorktrees(root)).map((w) => [w.path, w.isMain])).toEqual([[root, true], [wt, false]]);
    fs.writeFileSync(path.join(wt, '.env'), 'mine');
    await copyWorktreeIncludes(root, wt);
    expect(fs.readFileSync(path.join(wt, '.env'), 'utf8')).toBe('mine');   // never overwrites
    fs.writeFileSync(path.join(wt, 'dirty.txt'), 'd');
    expect(await removeWorktree(root, wt, false)).toMatchObject({ ok: false, dirty: true });
    expect(await removeWorktree(root, wt, true)).toEqual({ ok: true });
    expect(fs.existsSync(wt)).toBe(false);
  });

  it('parseIncludeFile drops unsafe entries', () => {
    expect(parseIncludeFile('# c\n.env\n../x\n/abs\n*.env\n.git/config\n!neg\nsub/dir/\nsub/dir\n')).toEqual(['.env', 'sub/dir']);
  });

  it('prepareSetupCommand writes the script with the env', async () => {
    expect(await prepareSetupCommand({ path: root, worktreeSetup: '  ' }, '/w', 'b')).toBeNull();
    const cmd = await prepareSetupCommand({ path: root, worktreeSetup: 'pnpm install' }, "/w/it's", 'b');
    const file = path.join(root, '.git', 'yuri-ide', "worktree-setup-it-s.sh");
    expect(cmd).toBe(`/bin/bash '${file}'`);
    const body = fs.readFileSync(file, 'utf8');
    expect(body).toContain('set -e');
    expect(body).toContain(`export YURI_IDE_ROOT_PATH='${root}'`);
    expect(body).toContain("export YURI_IDE_WORKTREE_PATH='/w/it'\\''s'");
    expect(body).toContain("export YURI_IDE_WORKTREE_BRANCH='b'");
    expect(body.trimEnd().endsWith('pnpm install')).toBe(true);
  });

  it('runCleanupScript runs in the worktree and reports failure output', async () => {
    expect(await runCleanupScript({ path: root, worktreeCleanup: null }, root, 'b')).toEqual({ ok: true });
    expect(await runCleanupScript({ path: root, worktreeCleanup: 'test "$YURI_IDE_WORKTREE_BRANCH" = b && test "$(pwd -P)" = "$YURI_IDE_WORKTREE_PATH"' }, root, 'b')).toEqual({ ok: true });
    expect(await runCleanupScript({ path: root, worktreeCleanup: 'echo nope; exit 3' }, root, 'b')).toEqual({ ok: false, output: 'nope' });
  });
});
