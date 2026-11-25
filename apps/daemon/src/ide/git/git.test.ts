import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { discard, fileVersions, getStatus, parseStatusZ, stage, unstage } from './git';

let root: string;
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
const w = (rel: string, c: string) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), c); };

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yide-git-')));
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.com'); git('config', 'user.name', 'T'); git('config', 'commit.gpgsign', 'false');
  w('a.txt', 'one\n'); w('-rf.txt', 'dash\n');
  git('add', '.'); git('commit', '-qm', 'init');
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('ide git', () => {
  it('parses porcelain -z incl. renames and untracked', () => {
    expect(parseStatusZ(' M a.txt\0R  new.txt\0old.txt\0?? dir/\0')).toEqual([
      { path: 'a.txt', index: null, worktree: 'M', untracked: false, staged: false },
      { path: 'new.txt', oldPath: 'old.txt', index: 'R', worktree: null, untracked: false, staged: true },
      { path: 'dir', index: '?', worktree: '?', untracked: true, staged: false, isDir: true },
    ]);
  });

  it('status reports branch and files', async () => {
    w('a.txt', 'two\n'); w('b.txt', 'new\n');
    const s = await getStatus(root);
    expect(s).toMatchObject({ enabled: true, branch: 'main', upstream: null, ahead: 0, behind: 0 });
    expect(s.files.map((f) => [f.path, f.worktree, f.untracked])).toEqual([['a.txt', 'M', false], ['b.txt', '?', true]]);
    const plain = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yide-nogit-')));
    expect((await getStatus(plain)).enabled).toBe(false);
    fs.rmSync(plain, { recursive: true, force: true });
  });

  it('stage/unstage/discard', async () => {
    w('a.txt', 'two\n'); w('b.txt', 'new\n');
    await stage(root, ['a.txt']);
    expect((await getStatus(root)).files.find((f) => f.path === 'a.txt')).toMatchObject({ staged: true, index: 'M' });
    await unstage(root, ['a.txt']);
    expect((await getStatus(root)).files.find((f) => f.path === 'a.txt')).toMatchObject({ staged: false, worktree: 'M' });
    await discard(root, ['a.txt', 'b.txt']);
    expect((await getStatus(root)).files).toEqual([]);
    expect(fs.readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('one\n');
  });

  it('stages a file named like an option', async () => {
    w('-rf.txt', 'changed\n');
    await stage(root, ['-rf.txt']);
    expect((await getStatus(root)).files).toEqual([expect.objectContaining({ path: '-rf.txt', staged: true })]);
  });

  it('fileVersions: working, staged and new files', async () => {
    w('a.txt', 'two\n');
    expect(await fileVersions(root, 'a.txt', false)).toEqual({ original: 'one\n', modified: 'two\n' });
    await stage(root, ['a.txt']); w('a.txt', 'three\n');
    expect(await fileVersions(root, 'a.txt', true)).toEqual({ original: 'one\n', modified: 'two\n' });
    expect(await fileVersions(root, 'a.txt', false)).toEqual({ original: 'two\n', modified: 'three\n' });
    w('n.txt', 'fresh\n');
    expect(await fileVersions(root, 'n.txt', false)).toEqual({ original: null, modified: 'fresh\n' });
  });

  it('refuses paths outside the root', async () => {
    await expect(stage(root, ['../x'])).rejects.toThrow('outside the project');
    await expect(discard(root, ['/etc/hosts'])).rejects.toThrow('outside the project');
    await expect(fileVersions(root, '../x', false)).rejects.toThrow('outside the project');
  });
});
