import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IdeStore, openDb, type DB } from '@yuri/memory-engine';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { importReferenceState } from './import';

// Synthetic: made-up paths and ids in the reference app's state shape.
const FIXTURE = {
  projects: [
    { id: 'h', name: 'Home', path: '/Users/someone', isHome: true, color: '#000', createdAt: 1 },
    { id: 'p1', name: 'shop', path: '/work/shop', color: '#abc', groupId: 'g1', packageManagerOverride: 'pnpm', worktreeSetup: 'pnpm i', createdAt: 1 },
    { id: 'p2', name: 'gone', path: '/work/gone', color: '#def', createdAt: 1 },
    { id: 'w1', name: 'shop-wt', path: '/work/shop/.worktree/wt-1', parentProjectId: 'p1', worktreeBranch: 'feat/x', color: '#abc', createdAt: 1 },
  ],
  groups: [{ id: 'g1', name: 'Work', gradient: 'ocean' }],
  sessions: [
    { id: 's1', projectId: 'p1', name: 'fix cart', cwd: '/work/shop', kind: 'agent', adapterId: 'claude', resumeId: '3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b', view: 'chat', pinned: true, createdAt: 1 },
    { id: 's2', projectId: 'p1', name: 'codex try', cwd: '/work/shop', kind: 'agent', adapterId: 'codex', resumeId: 'thr_1', createdAt: 1 },
    { id: 's3', projectId: 'p2', name: 'lost', cwd: '/work/gone', kind: 'agent', adapterId: 'claude', createdAt: 1 },
  ],
  archivedSessions: [{ id: 's4', projectId: 'p1', name: 'old', cwd: '/work/shop', kind: 'claude', archivedAt: 99, createdAt: 1 }],
  terminals: [{ id: 't1', projectId: 'p1' }],
  tasks: [{ id: 'k1' }],
};
const exists = (p: string) => p !== '/work/gone';

let dir: string; let db: DB; let store: IdeStore;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ide-imp-')); db = openDb(join(dir, 'y.db')); store = new IdeStore(db); });
afterEach(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

describe('importReferenceState', () => {
  it('imports projects, groups and sessions with resume ids', () => {
    const r = importReferenceState(FIXTURE, store, exists);
    expect(r).toMatchObject({ projects: 2, groups: 1, sessions: 3 });
    const st = store.state();
    const shop = st.projects.find((p) => p.path === '/work/shop')!;
    expect(shop).toMatchObject({ packageManager: 'pnpm', worktreeSetup: 'pnpm i', groupId: st.groups[0]!.id });
    expect(st.projects.find((p) => p.path.endsWith('wt-1'))!.parentProjectId).toBe(shop.id);
    expect(st.sessions.find((s) => s.name === 'fix cart')).toMatchObject({ adapterId: 'claude', resumeId: '3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b', view: 'chat', pinned: true });
    expect(st.sessions.find((s) => s.name === 'old')).toMatchObject({ adapterId: 'claude', archivedAt: 99, view: 'terminal' });
  });

  it('skips home and missing folders and lists them', () => {
    const r = importReferenceState(FIXTURE, store, exists);
    expect(r.skipped).toEqual([{ path: '/work/gone', reason: 'missing' }]);
    expect(store.state().projects.some((p) => p.path === '/Users/someone')).toBe(false);
  });

  it('codex sessions are counted unavailable and kept archived', () => {
    const r = importReferenceState(FIXTURE, store, exists);
    expect(r.unavailable).toBe(1);
    const s = store.state().sessions.find((x) => x.name === 'codex try')!;
    expect(s.archivedAt).not.toBeNull();
    expect(s.resumeId).toBeNull();
  });

  it('re-import skips duplicates by path', () => {
    importReferenceState(FIXTURE, store, exists);
    const again = importReferenceState(FIXTURE, store, exists);
    expect(again.projects).toBe(0);
    expect(again.skipped.filter((s) => s.reason === 'duplicate')).toHaveLength(2);
  });

  it('a random JSON file is refused with not_a_state_file', () => {
    expect(() => importReferenceState({ hello: 'world' }, store, exists)).toThrow('not_a_state_file');
    expect(() => importReferenceState([1, 2], store, exists)).toThrow('not_a_state_file');
  });
});
