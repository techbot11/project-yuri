import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  checkout, commit, commitFiles, discard, fetchAll, fileVersions, getGraph, getStatus, listBranches, listStash, parseRefs, parseStatusZ, pull, push,
  stage, stageAll, stashApply, stashDrop, stashPop, stashPush, unstage,
} from './git';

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

describe('ide git', { timeout: 30_000 }, () => {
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

describe('ide git: commits, remotes, branches, graph, stash', { timeout: 30_000 }, () => {
  let origin: string;
  beforeEach(() => {
    origin = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yide-origin-')));
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
    git('remote', 'add', 'origin', origin);
  });
  afterEach(() => fs.rmSync(origin, { recursive: true, force: true }));

  it('commit creates a commit and refuses an empty message', async () => {
    w('b.txt', 'b\n');
    await stageAll(root);
    expect(await commit(root, '  ')).toEqual({ ok: false, message: 'Write a commit message' });
    const r = await commit(root, '--amend is just text');
    expect(r.ok).toBe(true);
    expect(git('log', '-1', '--pretty=%s').trim()).toBe('--amend is just text');
  });

  it('push -u publishes and pull --ff-only fast-forwards', async () => {
    expect((await push(root, true)).ok).toBe(true);
    expect((await getStatus(root)).upstream).toBe('origin/main');
    const other = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yide-clone-')));
    try {
      execFileSync('git', ['clone', '-q', origin, other]);
      const og = (...a: string[]) => execFileSync('git', a, { cwd: other, encoding: 'utf8' });
      og('config', 'user.email', 't@example.com'); og('config', 'user.name', 'T'); og('config', 'commit.gpgsign', 'false');
      fs.writeFileSync(path.join(other, 'c.txt'), 'c\n'); og('add', '.'); og('commit', '-qm', 'from clone'); og('push', '-q');
      expect((await fetchAll(root)).ok).toBe(true);
      expect((await getStatus(root)).behind).toBe(1);
      expect((await pull(root)).ok).toBe(true);
      expect(fs.existsSync(path.join(root, 'c.txt'))).toBe(true);
    } finally { fs.rmSync(other, { recursive: true, force: true }); }
  });

  it('pull sets the upstream when origin/<branch> exists', async () => {
    git('push', '-q', 'origin', 'main');
    git('fetch', '-q', 'origin');
    const r = await pull(root);
    expect(r.ok).toBe(true);
    expect(r.output).toContain('Tracking origin/main');
  });

  it('listBranches splits local and remote and skips origin/HEAD', async () => {
    git('push', '-q', '-u', 'origin', 'main');
    git('branch', 'side');
    git('remote', 'set-head', 'origin', 'main');
    const b = await listBranches(root);
    expect(b.current).toBe('main');
    expect(b.local.sort()).toEqual(['main', 'side']);
    expect(b.remote).toEqual(['origin/main']);
  });

  it('checkout creates, switches and refuses option-like names', async () => {
    expect((await checkout(root, 'feat-x', { create: true })).ok).toBe(true);
    expect((await listBranches(root)).current).toBe('feat-x');
    expect((await checkout(root, 'main')).ok).toBe(true);
    for (const bad of ['-D', '--orphan', 'a b', 'x..y', '']) expect((await checkout(root, bad, { create: true })).ok).toBe(false);
    expect((await listBranches(root)).local.sort()).toEqual(['feat-x', 'main']);
  });

  it('checkout of a remote branch tracks it', async () => {
    git('checkout', '-qb', 'feature'); w('f.txt', 'f\n'); git('add', '.'); git('commit', '-qm', 'feature');
    git('push', '-q', 'origin', 'feature'); git('checkout', '-q', 'main'); git('branch', '-qD', 'feature');
    expect((await checkout(root, 'feature', { remote: 'origin/nope' })).ok).toBe(false);
    expect((await checkout(root, 'feature', { remote: 'origin/feature' })).ok).toBe(true);
    expect(git('rev-parse', '--abbrev-ref', '@{upstream}').trim()).toBe('origin/feature');
    expect(fs.existsSync(path.join(root, 'f.txt'))).toBe(true);
  });

  it('getGraph returns parents and refs with hasMore', async () => {
    w('b.txt', 'b\n'); git('add', '.'); git('commit', '-qm', 'second'); git('tag', 'v1');
    const g = await getGraph(root, 1);
    expect(g.hasMore).toBe(true);
    expect(g.commits).toHaveLength(1);
    expect(g.commits[0]!.subject).toBe('second');
    expect(g.commits[0]!.parents).toHaveLength(1);
    expect(g.commits[0]!.refs).toEqual(expect.arrayContaining([{ name: 'main', kind: 'head' }, { name: 'v1', kind: 'tag' }]));
  });

  it('parseRefs reads HEAD ->, tags and remotes', () => {
    expect(parseRefs('HEAD -> refs/heads/main, tag: refs/tags/v1, refs/remotes/origin/main, refs/remotes/origin/HEAD, refs/heads/x')).toEqual([
      { name: 'main', kind: 'head' }, { name: 'v1', kind: 'tag' }, { name: 'origin/main', kind: 'remote' }, { name: 'x', kind: 'branch' },
    ]);
  });

  it('commitFiles lists renames and fileVersions reads a commit', async () => {
    git('mv', 'a.txt', 'renamed.txt'); w('renamed.txt', 'one\n'); git('commit', '-qm', 'rename');
    const hash = git('rev-parse', 'HEAD').trim();
    expect(await commitFiles(root, hash)).toEqual([{ status: 'R', oldPath: 'a.txt', path: 'renamed.txt' }]);
    expect(await commitFiles(root, 'HEAD; rm -rf')).toEqual([]);
    const v = await fileVersions(root, 'renamed.txt', false, { commit: hash, oldPath: 'a.txt' });
    expect(v).toEqual({ original: 'one\n', modified: 'one\n' });
  });

  it('stash push/list/apply/pop/drop and refuses a bad ref', async () => {
    w('a.txt', 'changed\n'); w('new.txt', 'n\n');
    expect((await stashPush(root, 'half done')).ok).toBe(true);
    expect(fs.existsSync(path.join(root, 'new.txt'))).toBe(false);
    const list = await listStash(root);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ ref: 'stash@{0}', index: 0 });
    expect(list[0]!.subject).toContain('half done');
    expect((await stashApply(root, 'stash@{0}')).ok).toBe(true);
    expect(fs.readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('changed\n');
    git('checkout', '--', 'a.txt'); git('clean', '-fq');
    expect((await stashPop(root, 'stash@{0}')).ok).toBe(true);
    expect(await listStash(root)).toEqual([]);
    await stashPush(root);
    expect((await stashDrop(root, 'stash@{0}; echo')).ok).toBe(false);
    expect((await stashDrop(root, '--all')).ok).toBe(false);
    expect((await stashDrop(root, 'stash@{0}')).ok).toBe(true);
  });

  it('pathspec magic is taken literally; a symlink out of the project reads as missing', async () => {
    w('keep1.txt', 'k'); w('keep2.txt', 'k');
    await discard(root, ['*']);
    await discard(root, [':(top)*']);
    expect(fs.existsSync(path.join(root, 'keep1.txt'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'keep2.txt'))).toBe(true);
    await stage(root, ['*']).catch(() => {});
    expect(git('diff', '--cached', '--name-only').trim()).toBe('');
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'yide-out-'));
    fs.writeFileSync(path.join(outside, 'secret'), 's');
    fs.symlinkSync(path.join(outside, 'secret'), path.join(root, 'link'));
    expect((await fileVersions(root, 'link', false)).modified).toBeNull();
    fs.rmSync(outside, { recursive: true, force: true });
  });
});
