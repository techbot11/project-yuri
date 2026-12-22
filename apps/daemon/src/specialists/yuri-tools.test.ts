import { describe, expect, it, vi } from 'vitest';
import { openDb, SpecialistStore } from '@yuri/memory-engine';
import { SpecialistService } from './service';
import { makeYuriSpecialistTools } from './yuri-tools';
import type { AgentFacts } from './validate';

const claudeFacts: AgentFacts = {
  agent: 'claude',
  state: 'ready',
  capabilities: {
    toolFreeRuns: true,
    approvals: 'cards',
    yuriTools: true,
    chooseSessionId: true,
    reportsCost: true,
    persistsAlways: true,
    enforcedReadonly: true,
    auditedEdits: true,
  },
  models: [{ id: 'sonnet', efforts: ['default', 'high'] }],
};

const agyFacts: AgentFacts = {
  ...claudeFacts,
  agent: 'agy',
  capabilities: {
    ...claudeFacts.capabilities,
    enforcedReadonly: false,
    auditedEdits: false,
  },
  models: [{ id: 'gemini', efforts: [] }],
};

function setup() {
  const db = openDb(':memory:');
  const store = new SpecialistStore(db);
  const activity = vi.fn();
  const onChange = vi.fn();
  const svc = new SpecialistService({
    store,
    agents: async () => [claudeFacts, agyFacts],
    projectDirs: () => ['/projects'],
    connected: () => [],
    activity,
    onChange,
  });
  const ask = vi.fn();
  const speak = vi.fn();
  const tools = makeYuriSpecialistTools({
    svc,
    approvals: { ask },
    speak,
  });
  return { db, store, svc, tools, ask, speak, activity };
}

describe('YuriSpecialistTools', () => {
  const good = {
    name: 'Code reviewer',
    goodAt: 'Reviews diffs',
    instructions: 'Review it.',
    agent: 'claude',
    model: 'sonnet',
    effort: 'default',
    folders: ['/projects/app'],
    connectors: [],
    skills: [],
  };

  it('create defaults to readonly and never asks', async () => {
    const { db, tools, ask, svc } = setup();
    const res = await tools.create(good, 'created by voice');
    expect(res.success).toBe(true);
    expect(ask).not.toHaveBeenCalled();
    const spec = svc.byName('Code reviewer');
    expect(spec?.permission).toBe('readonly');
    db.close();
  });

  it('create with edits asks specialist_rights; a no saves it as readonly', async () => {
    const { db, tools, ask, svc } = setup();
    ask.mockResolvedValue('no');
    const res = await tools.create({ ...good, permission: 'edits' }, 'created with edits');
    expect(res.success).toBe(true);
    expect(ask).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'specialist_rights', target: expect.stringContaining('Code reviewer') })
    );
    const spec = svc.byName('Code reviewer');
    expect(spec?.permission).toBe('readonly');
    db.close();
  });

  it('widening an edits specialist (a new folder, another agent) needs a yes; a no keeps them', async () => {
    const { db, tools, ask, svc } = setup();
    ask.mockResolvedValue('yes');
    await tools.create({ ...good, permission: 'edits' }, 'created');
    ask.mockClear().mockResolvedValue('no');
    const res = await tools.update(undefined, 'Code reviewer', { folders: ['/projects/app', '/projects/other'] }, 'more room');
    expect(res.success).toBe(true);
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({ kind: 'specialist_rights', target: expect.stringContaining('/projects/other') }));
    expect(svc.byName('Code reviewer')?.folders).toEqual(['/projects/app']);
    ask.mockClear().mockResolvedValue('yes');
    await tools.update(undefined, 'Code reviewer', { folders: ['/projects/app', '/projects/other'] }, 'more room');
    expect(svc.byName('Code reviewer')?.folders).toEqual(['/projects/app', '/projects/other']);
    db.close();
  });

  it('a readonly specialist may change folders and narrowing never asks', async () => {
    const { db, tools, ask, svc } = setup();
    await tools.create(good, 'created');
    await tools.update(undefined, 'Code reviewer', { folders: ['/projects/other'] }, 'moved');
    expect(ask).not.toHaveBeenCalled();
    expect(svc.byName('Code reviewer')?.folders).toEqual(['/projects/other']);
    db.close();
  });

  it('create with edits asks specialist_rights; a yes saves it as edits', async () => {
    const { db, tools, ask, svc } = setup();
    ask.mockResolvedValue('yes');
    const res = await tools.create({ ...good, permission: 'edits' }, 'created with edits');
    expect(res.success).toBe(true);
    expect(ask).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'specialist_rights', target: expect.stringContaining('Code reviewer') })
    );
    const spec = svc.byName('Code reviewer');
    expect(spec?.permission).toBe('edits');
    db.close();
  });

  it('update raising to edits asks; lowering never asks', async () => {
    const { db, tools, ask, svc } = setup();
    await tools.create(good, 'initial');
    const spec = svc.byName('Code reviewer')!;

    // Raising to edits -> asks
    ask.mockResolvedValue('yes');
    const resRaise = await tools.update(spec.id, undefined, { permission: 'edits' }, 'allow edits');
    expect(resRaise.success).toBe(true);
    expect(ask).toHaveBeenCalledOnce();
    expect(svc.get(spec.id)?.permission).toBe('edits');

    // Lowering to readonly -> never asks
    ask.mockClear();
    const resLower = await tools.update(spec.id, undefined, { permission: 'readonly' }, 'lower rights');
    expect(resLower.success).toBe(true);
    expect(ask).not.toHaveBeenCalled();
    expect(svc.get(spec.id)?.permission).toBe('readonly');
    db.close();
  });

  it('create with auto mode asks specialist_rights; a yes saves it on', async () => {
    const { db, tools, ask, svc } = setup();
    ask.mockResolvedValue('yes');
    expect((await tools.create({ ...good, autoMode: true }, 'auto')).success).toBe(true);
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({ kind: 'specialist_rights', once: true, canAlways: false, action: expect.stringContaining('without asking you') }));
    expect(svc.byName('Code reviewer')?.autoMode).toBe(true);
    db.close();
  });

  it.each(['no', 'timeout', 'no_window'] as const)('create with auto mode and a %s saves it off', async (answer) => {
    const { db, tools, ask, svc } = setup();
    ask.mockResolvedValue(answer);
    const res = await tools.create({ ...good, autoMode: true }, 'auto');
    expect(res.success).toBe(true);
    expect(String(res.result)).toContain('rights not confirmed');
    expect(svc.byName('Code reviewer')).toMatchObject({ autoMode: false, permission: 'readonly' });
    db.close();
  });

  it('turning auto mode on asks, a no leaves it off; turning it off or leaving it on never asks', async () => {
    const { db, tools, ask, svc } = setup();
    await tools.create(good, 'created');
    const id = svc.byName('Code reviewer')!.id;
    ask.mockResolvedValueOnce('no');
    const refused = await tools.update(id, undefined, { autoMode: true, goodAt: 'Reviews pull requests' }, 'auto on');
    expect(ask).toHaveBeenCalledTimes(1);
    expect(String(refused.result)).toContain('not confirmed');
    expect(svc.get(id)).toMatchObject({ autoMode: false, goodAt: 'Reviews pull requests' });
    ask.mockResolvedValueOnce('yes');
    await tools.update(id, undefined, { autoMode: true }, 'auto on');
    expect(svc.get(id)?.autoMode).toBe(true);
    await tools.update(id, undefined, { autoMode: true, goodAt: 'Reviews diffs again' }, 'still on');
    await tools.update(id, undefined, { autoMode: false }, 'auto off');
    expect(ask).toHaveBeenCalledTimes(2);
    expect(svc.get(id)?.autoMode).toBe(false);
    db.close();
  });

  it('widening a specialist that is in auto mode (level, folders, agent) needs a yes; a no keeps it as it was', async () => {
    const { db, tools, ask, svc } = setup();
    ask.mockResolvedValueOnce('yes');
    await tools.create({ ...good, autoMode: true }, 'auto');
    const id = svc.byName('Code reviewer')!.id;
    ask.mockClear();
    ask.mockResolvedValue('no');
    await tools.update(id, undefined, { permission: 'ask' }, 'raise');
    await tools.update(id, undefined, { folders: ['/projects/app', '/projects/other'] }, 'more folders');
    await tools.update(id, undefined, { agent: 'agy', model: 'gemini' }, 'move');
    expect(ask).toHaveBeenCalledTimes(3);
    expect(ask).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'specialist_rights', action: expect.stringContaining('without asking you') }));
    expect(svc.get(id)).toMatchObject({ permission: 'readonly', folders: ['/projects/app'], agent: 'claude', autoMode: true });
    ask.mockResolvedValue('yes');
    await tools.update(id, undefined, { permission: 'ask' }, 'raise');
    expect(svc.get(id)?.permission).toBe('ask');
    // Narrowing, or a change that widens nothing, never asks.
    ask.mockClear();
    await tools.update(id, undefined, { permission: 'readonly', goodAt: 'Reviews diffs' }, 'lower');
    expect(ask).not.toHaveBeenCalled();
    db.close();
  });

  it('turning auto mode on with a timeout or no window leaves it off', async () => {
    const { db, tools, ask, svc } = setup();
    await tools.create(good, 'created');
    const id = svc.byName('Code reviewer')!.id;
    for (const answer of ['timeout', 'no_window'] as const) {
      ask.mockResolvedValueOnce(answer);
      await tools.update(id, undefined, { autoMode: true }, 'auto on');
      expect(svc.get(id)?.autoMode).toBe(false);
    }
    db.close();
  });

  it('a non-boolean auto mode from the model is dropped, never read as on', async () => {
    const { db, tools, ask, svc } = setup();
    await tools.create({ ...good, autoMode: 'true' }, 'created');
    const id = svc.byName('Code reviewer')!.id;
    await tools.update(id, undefined, { autoMode: 'yes' }, 'auto?');
    expect(ask).not.toHaveBeenCalled();
    expect(svc.get(id)?.autoMode).toBe(false);
    db.close();
  });

  it('null and empty patch fields are ignored', async () => {
    const { db, tools, svc } = setup();
    await tools.create(good, 'initial');
    const spec = svc.byName('Code reviewer')!;

    const res = await tools.update(
      spec.id,
      undefined,
      { name: '', instructions: null, goodAt: 'Updated good at' },
      'tune'
    );
    expect(res.success).toBe(true);
    const updated = svc.get(spec.id)!;
    expect(updated.name).toBe('Code reviewer');
    expect(updated.instructions).toBe('Review it.');
    expect(updated.goodAt).toBe('Updated good at');
    db.close();
  });

  it('retire disables, never deletes', async () => {
    const { db, tools, svc } = setup();
    await tools.create(good, 'initial');
    const spec = svc.byName('Code reviewer')!;

    const res = await tools.retire(spec.id, 'retire reviewer');
    expect(res.success).toBe(true);
    const retired = svc.get(spec.id);
    expect(retired).not.toBeNull();
    expect(retired?.enabled).toBe(false);
    db.close();
  });
});
