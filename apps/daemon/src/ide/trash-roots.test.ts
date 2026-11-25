import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { IdeProject } from '@yuri/shared-types';
import { trashRootsFor, writeTrashRoots } from './trash-roots';

const proj = (id: string, p: string): IdeProject => ({
  id, name: id, path: p, color: '#000000', groupId: null, badge: null, parentProjectId: null, worktreeBranch: null,
  packageManager: null, worktreeSetup: null, worktreeCleanup: null, order: 0, createdAt: 0,
});

describe('trash roots', () => {
  it('lists every project and worktree folder plus the Claude agent folders, never Home', () => {
    const roots = trashRootsFor([proj('home', '/Users/me'), proj('p1', '/Users/me/code/a'), proj('w1', '/Users/me/code/a/.worktree/x')], '/Users/me');
    expect(roots).toEqual([
      '/Users/me/code/a', '/Users/me/code/a/.worktree/x',
      '/Users/me/.claude/skills', '/Users/me/.claude/agents', '/Users/me/.claude/projects',
    ]);
  });

  it('never lists a root that is too broad, inside ~/.yuri, or a worktree outside its parent', () => {
    const wt = (id: string, p: string, parent: string) => ({ ...proj(id, p), parentProjectId: parent });
    const roots = trashRootsFor([
      proj('r', '/'), proj('u', '/Users'), proj('h', '/Users/me'), proj('shallow', '/Volumes/x'), proj('y', '/Users/me/.yuri/ide'),
      proj('ok', '/Users/me/code/a'), wt('w1', '/Users/me/code/a/.worktree/x', 'ok'), wt('w2', '/Users/me/Documents', 'ok'),
    ], '/Users/me');
    expect(roots.slice(0, -3)).toEqual(['/Users/me/code/a', '/Users/me/code/a/.worktree/x']);
  });

  it('writes the file 0600 and skips a rewrite when nothing changed', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-trash-'));
    const file = path.join(dir, 'trash-roots.json');
    expect(writeTrashRoots(file, ['/a', '/b'])).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ roots: ['/a', '/b'] });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(writeTrashRoots(file, ['/a', '/b'])).toBe(false);
    expect(writeTrashRoots(file, ['/a'])).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
