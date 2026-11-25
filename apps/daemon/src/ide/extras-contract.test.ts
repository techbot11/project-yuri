import { describe, expect, it } from 'vitest';
import { EXTRAS_TYPES, extrasRequest } from './extras-contract';
import { cleanSettingsPatch } from './ws-contract';

describe('extras contract', () => {
  it('lists its request types and refuses unknown ones', async () => {
    expect(EXTRAS_TYPES.has('ide_history_list')).toBe(true);
    await expect(extrasRequest({} as never, { type: 'ide_nope' })).rejects.toThrow(/Unknown request/);
  });

  it('resume refuses an unknown agent', async () => {
    await expect(extrasRequest({} as never, { type: 'ide_history_resume', adapterId: 'codex' })).rejects.toThrow(/adapterId/);
  });

  it('settings patches are checked before they are stored', () => {
    expect(cleanSettingsPatch({ zoom: 7, keepAwake: 'yes', notifyDone: false, hotkeys: { zenMode: 'Mod+Alt+Z', 'bad key': 'x', newTask: 5 } }))
      .toEqual({ zoom: 2, notifyDone: false, hotkeys: { zenMode: 'Mod+Alt+Z' } });
    expect(cleanSettingsPatch('nope')).toEqual({});
  });
});
