import { describe, expect, it } from 'vitest';
import { colorForId, initialsFor, pickColor, validateSpecialistInput } from './specialist';

describe('initialsFor', () => {
  it.each([['Code reviewer', 'CR'], ['Researcher', 'R'], ['  inbox   helper ', 'IH'], ['a b c', 'AB']])('%s → %s', (n, i) => expect(initialsFor(n)).toBe(i));
});

describe('validateSpecialistInput', () => {
  const good = { name: 'Code reviewer', goodAt: 'Reviews a diff', instructions: 'Review it.', agent: 'claude', model: 'sonnet', effort: 'default', permission: 'readonly', folders: ['/tmp/x'], connectors: [], skills: [] };
  it('accepts a full input and fills initials', () => { const r = validateSpecialistInput(good); expect(r.ok && r.value.initials).toBe('CR'); });
  it('rejects a 41-char name', () => { const r = validateSpecialistInput({ ...good, name: 'x'.repeat(41) }); expect(!r.ok && r.errors.name).toMatch(/40/); });
  it('accepts 15/30/60 minute time limits and refuses others', () => {
    const r = validateSpecialistInput({ ...good, timeLimitMin: 30 }); expect(r.ok && r.value.timeLimitMin).toBe(30);
    const bad = validateSpecialistInput({ ...good, timeLimitMin: 45 }); expect(!bad.ok && bad.errors.timeLimitMin).toMatch(/15, 30, 60/);
  });
  it('keeps a given auto mode, leaves it out when not given, and refuses a non-boolean', () => {
    const on = validateSpecialistInput({ ...good, autoMode: true }); expect(on.ok && on.value.autoMode).toBe(true);
    const off = validateSpecialistInput({ ...good, autoMode: false }); expect(off.ok && off.value.autoMode).toBe(false);
    const none = validateSpecialistInput(good); expect(none.ok && 'autoMode' in none.value).toBe(false);
    const bad = validateSpecialistInput({ ...good, autoMode: 'yes' }); expect(!bad.ok && bad.errors.autoMode).toMatch(/true or false/);
  });
  it('requires goodAt', () => { const r = validateSpecialistInput({ ...good, goodAt: '' }); expect(!r.ok && r.errors.goodAt).toBeTruthy(); });
  it('rejects a relative folder', () => { const r = validateSpecialistInput({ ...good, folders: ['src'] }); expect(!r.ok && r.errors.folders).toBeTruthy(); });
  it('rejects an unknown permission', () => { const r = validateSpecialistInput({ ...good, permission: 'yolo' }); expect(!r.ok && r.errors.permission).toBeTruthy(); });
  it('rejects an unknown colour and accepts a palette colour', () => {
    expect(validateSpecialistInput({ ...good, color: 'orange' })).toMatchObject({ ok: false, errors: { color: expect.stringContaining('color must be one of') } });
    expect(validateSpecialistInput({ ...good, color: 'teal' })).toMatchObject({ ok: true, value: { color: 'teal' } });
  });
  it('picks least used colours in palette order', () => {
    expect(pickColor([])).toBe('teal');
    expect(pickColor(['teal', 'violet'])).toBe('sky');
    expect(pickColor(['teal', 'violet', 'sky', 'lime', 'rose', 'gold', 'mint', 'lilac'])).toBe('teal');
  });
  it('maps ids to a stable palette colour', () => {
    expect(colorForId('sp_legacy')).toBe(colorForId('sp_legacy'));
    expect(['teal', 'violet', 'sky', 'lime', 'rose', 'gold', 'mint', 'lilac']).toContain(colorForId('sp_legacy'));
  });
});
