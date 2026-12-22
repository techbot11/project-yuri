import { afterEach, describe, expect, it } from 'vitest';
import { openDb, migrate, type DB } from './db';
import { SpecialistStore } from './specialist-store';
import { colorForId } from '@yuri/shared-types';
import { WorkLogStore } from './work-log-store';
import { SpendStore } from './spend-store';

const input = { name: 'Code reviewer', goodAt: 'Reviews a diff', instructions: 'Review it.', agent: 'claude' as const, model: 'sonnet', effort: 'default' as const, permission: 'readonly' as const, folders: ['/tmp/x'], connectors: [], skills: [] };
let db: DB;
afterEach(() => db?.close());
describe('SpecialistStore', () => {
  it('creates with sp_ id, initials and a version row', () => { db = openDb(':memory:'); const store = new SpecialistStore(db); const s = store.create(input, 'user', 'created'); expect(s.id).toMatch(/^sp_/); expect(s.initials).toBe('CR'); expect(store.versions(s.id)).toHaveLength(1); });
  it('persists an optional imported source on creation', () => { db = openDb(':memory:'); const store = new SpecialistStore(db); const source = { kind: 'claude-agent' as const, path: '/home/a.md', importedAt: 10, sha256: 'abc' }; const s = store.create(input, 'user', 'imported', source); expect(s.source).toEqual(source); expect(store.get(s.id)?.source).toEqual(source); expect(store.versions(s.id)[0]?.snapshot.source).toEqual(source); });
  it('list skips a corrupt row instead of failing the roster', () => { db = openDb(':memory:'); const store = new SpecialistStore(db); store.create(input, 'user', ''); const bad = store.create({ ...input, name: 'Broken' }, 'user', ''); db.prepare('UPDATE specialists SET folders_json = ? WHERE id = ?').run('{not json', bad.id); expect(store.list().map((s) => s.name)).toEqual(['Code reviewer']); });
  it('byName is case-insensitive', () => { db = openDb(':memory:'); const store = new SpecialistStore(db); store.create(input, 'user', ''); expect(store.byName('  code REVIEWER ')?.name).toBe('Code reviewer'); });
  it('refuses a duplicate name', () => { db = openDb(':memory:'); const store = new SpecialistStore(db); store.create(input, 'user', ''); expect(() => store.create(input, 'user', '')).toThrow(/name/i); });
  it('update keeps the source unless a reviewed one is given', () => {
    db = openDb(':memory:'); const store = new SpecialistStore(db);
    const source = { kind: 'claude-agent' as const, path: '/home/a.md', importedAt: 10, sha256: 'abc' };
    const s = store.create(input, 'user', 'imported', source);
    store.update(s.id, { goodAt: 'tuned' }, 'user', 'tune');
    expect(store.get(s.id)?.source).toEqual(source);
    store.update(s.id, { goodAt: 'from disk' }, 'user', 'reviewed', { ...source, sha256: 'def', importedAt: 20 });
    expect(store.get(s.id)?.source).toMatchObject({ sha256: 'def', importedAt: 20 });
  });
  it('update snapshots the previous state', () => { db = openDb(':memory:'); const store = new SpecialistStore(db); const s = store.create(input, 'user', ''); store.update(s.id, { goodAt: 'new' }, 'yuri', 'tune'); const v = store.versions(s.id)[0]; expect(v.snapshot.goodAt).toBe('Reviews a diff'); expect(v.changedBy).toBe('yuri'); });
  it('auto mode is off unless set, saved by an update, and snapshotted as it was', () => {
    db = openDb(':memory:'); const store = new SpecialistStore(db);
    const s = store.create(input, 'user', '');
    expect(s.autoMode).toBe(false); expect(store.get(s.id)?.autoMode).toBe(false);
    expect(store.create({ ...input, name: 'Auto', autoMode: true }, 'user', '').autoMode).toBe(true);
    expect(store.update(s.id, { autoMode: true }, 'user', 'auto on')?.autoMode).toBe(true);
    expect(store.get(s.id)?.autoMode).toBe(true);
    expect(store.versions(s.id)[0]?.snapshot.autoMode).toBe(false);
  });
  it('reads a snapshot from before auto mode as off, and restores it that way', () => {
    db = openDb(':memory:'); const store = new SpecialistStore(db);
    const s = store.create(input, 'user', ''); const v = store.versions(s.id)[0]!;
    const legacy = { ...v.snapshot } as Record<string, unknown>; delete legacy.autoMode;
    db.prepare('UPDATE specialist_versions SET snapshot_json = ? WHERE id = ?').run(JSON.stringify(legacy), v.id);
    const read = store.versions(s.id)[0]!.snapshot; expect(read.autoMode).toBe(false);
    store.delete(s.id); expect(store.restore(read, 'user', 'undo').autoMode).toBe(false);
    expect(store.get(s.id)?.autoMode).toBe(false);
  });
  it('defaults the time limit to 60, saves a chosen one, and reads a NULL legacy value as 60', () => {
    db = openDb(':memory:'); const store = new SpecialistStore(db);
    expect(store.create(input, 'user', '').timeLimitMin).toBe(60);
    const s = store.create({ ...input, name: 'Quick', timeLimitMin: 15 }, 'user', '');
    expect(store.get(s.id)?.timeLimitMin).toBe(15);
    store.update(s.id, { timeLimitMin: 30 }, 'user', '');
    expect(store.get(s.id)?.timeLimitMin).toBe(30);
    db.prepare('UPDATE specialists SET time_limit_min = NULL WHERE id = ?').run(s.id);
    expect(store.get(s.id)?.timeLimitMin).toBe(60);
  });
  it('round-trips colour and maps a NULL legacy value from its id', () => {
    db = openDb(':memory:'); const store = new SpecialistStore(db); const s = store.create({ ...input, color: 'rose' }, 'user', '');
    expect(store.get(s.id)?.color).toBe('rose');
    db.prepare('UPDATE specialists SET color = NULL WHERE id = ?').run(s.id);
    expect(store.get(s.id)?.color).toBe(colorForId(s.id));
  });
  it('restores legacy snapshots without a colour deterministically', () => {
    db = openDb(':memory:'); const store = new SpecialistStore(db); const s = store.create(input, 'user', '');
    const legacy = { ...s } as any; delete legacy.color;
    db.prepare('UPDATE specialist_versions SET snapshot_json = ?').run(JSON.stringify(legacy));
    expect(store.versions(s.id)[0]?.snapshot.color).toBe(colorForId(s.id));
  });
  it('work_log and spend_entries accept specialist_id, brain, model', () => { db = openDb(':memory:'); const wl = new WorkLogStore(db); wl.record({ id: 'job', agent: 'opencode', task: 'x', status: 'done', startedAt: 1, specialistId: 'sp_x', brain: 'claude', model: 'sonnet' }); new SpendStore(db).record({ at: 1, day: '2026-01-01', source: 'job', agent: 'claude', refId: 'job', label: 'x', costUsd: null, tokensIn: 0, tokensOut: 0, tokensCache: 0, specialistId: 'sp_x' }); expect(db.prepare('SELECT specialist_id, brain, model FROM work_log').get()).toEqual({ specialist_id: 'sp_x', brain: 'claude', model: 'sonnet' }); expect((db.prepare('SELECT specialist_id FROM spend_entries').get() as any).specialist_id).toBe('sp_x'); });
  it('pruneVersions drops rows older than 90 days', () => { db = openDb(':memory:'); const store = new SpecialistStore(db); const s = store.create(input, 'user', ''); db.prepare('UPDATE specialist_versions SET at = ?').run(1); expect(store.pruneVersions(90 * 86400000, 90 * 86400000 + 2)).toBe(1); expect(store.versions(s.id)).toHaveLength(0); });
  it('migrate is idempotent on the same database', () => { db = openDb(':memory:'); expect(() => migrate(db)).not.toThrow(); });
});
