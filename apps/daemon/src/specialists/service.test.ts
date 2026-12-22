import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDb, SpecialistStore } from '@yuri/memory-engine';
import type { AgentFacts } from './validate';
import { SpecialistService } from './service';

const NOW = Date.UTC(2026, 9, 30);
const facts: AgentFacts[] = [{ agent: 'claude', state: 'ready', capabilities: { toolFreeRuns: true, approvals: 'cards', yuriTools: true, chooseSessionId: true, reportsCost: true, persistsAlways: true, enforcedReadonly: true, auditedEdits: true }, models: [{ id: 'sonnet', efforts: ['default', 'high'] }] }];
const input = { name: 'Code reviewer', goodAt: 'Reviews a diff', instructions: 'Review it.', agent: 'claude', model: 'sonnet', effort: 'default', permission: 'readonly', folders: ['/projects/app'], connectors: [], skills: [] };
function setup() {
  const db = openDb(':memory:');
  const store = new SpecialistStore(db);
  const activity = vi.fn(); const onChange = vi.fn();
  const svc = new SpecialistService({ store, agents: async () => facts, projectDirs: () => ['/projects'], connected: () => [], activity, onChange });
  return { db, store, svc, activity, onChange };
}
afterEach(() => vi.useRealTimers());

describe('SpecialistService', () => {
  it('creates by yuri, recording Activity and a version', async () => {
    const { db, svc, activity, onChange } = setup();
    const result = await svc.create(input, 'yuri', 'created');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.specialist.id).toMatch(/^sp_/);
    expect(activity).toHaveBeenCalledWith(expect.objectContaining({ kind: 'system', status: 'ok', title: expect.stringContaining('Code reviewer') }));
    expect(onChange).toHaveBeenCalledOnce(); db.close();
  });
  it('passes import source metadata through create', async () => { const { db, svc } = setup(); const source = { kind: 'opencode-agent' as const, path: '/home/helper.md', importedAt: 123, sha256: 'hash' }; const result = await svc.create(input, 'user', 'imported', source); expect(result.ok && result.specialist.source).toEqual(source); db.close(); });
  it('auto-assigns least-used colours among enabled specialists and keeps omitted update colours', async () => {
    const { db, svc } = setup();
    const first = await svc.create(input, 'user', 'created');
    const second = await svc.create({ ...input, name: 'Researcher' }, 'user', 'imported');
    expect(first.ok && first.specialist.color).toBe('teal');
    expect(second.ok && second.specialist.color).toBe('violet');
    if (first.ok) {
      await svc.update(first.specialist.id, { goodAt: 'Updated' }, 'user', 'edit');
      expect(svc.get(first.specialist.id)?.color).toBe('teal');
    }
    db.close();
  });
  it('update ignores null, empty string and empty object patch fields', async () => {
    const { db, store, svc } = setup();
    const created = store.create(input as any, 'user', 'created');
    const result = await svc.update(created.id, { name: '', instructions: null, misc: {} }, 'user', 'ignored');
    expect(result.ok && result.specialist.name).toBe('Code reviewer'); db.close();
  });
  it('saves auto mode from a patch and undo turns it back off', async () => {
    const { db, store, svc } = setup();
    const created = await svc.create(input, 'user', 'created'); if (!created.ok) throw new Error('create failed');
    const id = created.specialist.id;
    expect(created.specialist.autoMode).toBe(false);
    expect(await svc.update(id, { autoMode: true }, 'user', 'auto on')).toMatchObject({ ok: true, specialist: { autoMode: true } });
    expect(svc.undo(store.versions(id)[0]!.id)).toMatchObject({ ok: true, specialist: { autoMode: false } });
    expect(svc.get(id)?.autoMode).toBe(false); db.close();
  });
  it('undo of a created version deletes the specialist', async () => {
    const { db, store, svc } = setup();
    const specialist = store.create(input as any, 'user', 'created');
    const result = svc.undo(store.versions(specialist.id)[0].id);
    expect(result).toEqual({ ok: true, specialist: null }); expect(store.get(specialist.id)).toBeNull(); db.close();
  });
  it('undo of a later edit whose reason is "created" restores, never deletes', async () => {
    const { db, store, svc } = setup();
    const specialist = store.create(input as any, 'user', 'created');
    store.update(specialist.id, { goodAt: 'new' }, 'yuri', 'created');
    expect(svc.undo(store.versions(specialist.id)[0].id)).toMatchObject({ ok: true, specialist: { goodAt: 'Reviews a diff' } });
    expect(store.get(specialist.id)).not.toBeNull(); db.close();
  });
  it('undo restores a previous snapshot and writes a user undo version', async () => {
    const { db, store, svc } = setup();
    const specialist = store.create(input as any, 'user', 'created');
    store.update(specialist.id, { goodAt: 'new' }, 'yuri', 'tune');
    const version = store.versions(specialist.id)[0];
    expect(svc.undo(version.id)).toMatchObject({ ok: true, specialist: { goodAt: 'Reviews a diff' } });
    expect(store.versions(specialist.id)[0]).toMatchObject({ changedBy: 'user', reason: 'undo' }); db.close();
  });
  it('undo restores a non-creation snapshot after the specialist was deleted', () => {
    const { db, store, svc } = setup();
    const specialist = store.create(input as any, 'user', 'created');
    store.update(specialist.id, { goodAt: 'new' }, 'yuri', 'tune');
    const version = store.versions(specialist.id)[0];
    store.delete(specialist.id);
    expect(svc.undo(version.id)).toMatchObject({ ok: true, specialist: { id: specialist.id, goodAt: 'Reviews a diff' } });
    expect(store.versions(specialist.id)[0]).toMatchObject({ changedBy: 'user', reason: 'undo' }); db.close();
  });
  it('changedByYuri lists only yuri changes within 7 days', async () => {
    vi.useFakeTimers(); vi.setSystemTime(NOW);
    const { db, store, svc } = setup();
    const specialist = store.create(input as any, 'user', 'created');
    store.update(specialist.id, { goodAt: 'new' }, 'yuri', 'tune');
    store.update(specialist.id, { goodAt: 'older' }, 'user', 'manual');
    db.prepare('UPDATE specialist_versions SET at = ? WHERE changed_by = ?').run(NOW - 8 * 86400000, 'yuri');
    expect(svc.changedByYuri(NOW - 30 * 86400000)).toEqual([]); db.close();
  });
  it('setEnabled and remove notify after a mutation', () => {
    const { db, store, svc, onChange } = setup();
    const specialist = store.create(input as any, 'user', 'created');
    expect(svc.setEnabled(specialist.id, false, 'yuri')).toBe(true);
    expect(svc.remove(specialist.id)).toBe(true); expect(onChange).toHaveBeenCalledTimes(2); db.close();
  });
});
