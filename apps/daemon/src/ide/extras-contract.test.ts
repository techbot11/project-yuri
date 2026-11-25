import { describe, expect, it } from 'vitest';
import { EXTRAS_TYPES, extrasRequest } from './extras-contract';

describe('extras contract', () => {
  it('lists its request types and refuses unknown ones', async () => {
    expect(EXTRAS_TYPES.has('ide_history_list')).toBe(true);
    await expect(extrasRequest({} as never, { type: 'ide_nope' })).rejects.toThrow(/Unknown request/);
  });

  it('resume refuses an unknown agent', async () => {
    await expect(extrasRequest({} as never, { type: 'ide_history_resume', adapterId: 'codex' })).rejects.toThrow(/adapterId/);
  });
});
