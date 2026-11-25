import { describe, expect, it } from 'vitest';
import { cleanGroupPatch, cleanProjectPatch, isGradient } from './project-patch';

describe('project and group patches from the UI', () => {
  it('keeps only the fields the UI may change, never the path', () => {
    expect(cleanProjectPatch({ path: '/etc', name: '  App  ', color: '#AbCdEf', badge: ' ab ', groupId: 'g1', order: 3, parentProjectId: 'x', worktreeBranch: 'b' }))
      .toEqual({ name: 'App', color: '#AbCdEf', badge: 'AB', groupId: 'g1' });
    expect(cleanProjectPatch({ color: 'red', name: '', badge: '', groupId: null, packageManager: 'pnpm' })).toEqual({ badge: null, groupId: null, packageManager: 'pnpm' });
    expect(cleanProjectPatch({ packageManager: 'npx', worktreeSetup: 'x'.repeat(10_001), worktreeCleanup: null })).toEqual({ worktreeCleanup: null });
    expect(cleanProjectPatch({ worktreeSetup: 'pnpm i', name: 'n'.repeat(81) })).toEqual({ worktreeSetup: 'pnpm i' });
    expect(cleanProjectPatch(null)).toEqual({});
    expect(cleanProjectPatch(['x'])).toEqual({});
  });

  it('Home may only change its colour, badge and package manager', () => {
    expect(cleanProjectPatch({ name: 'Mine', groupId: 'g', color: '#000000', badge: 'h', packageManager: null }, true)).toEqual({ color: '#000000', badge: 'H', packageManager: null });
  });

  it('groups take a name and a built-in or custom gradient', () => {
    expect(isGradient('ocean')).toBe(true);
    expect(isGradient('custom:#112233:#aabbcc')).toBe(true);
    expect(isGradient('custom:#112233')).toBe(false);
    expect(isGradient('url(javascript:x)')).toBe(false);
    expect(cleanGroupPatch({ name: '  Work ', gradient: 'forest', order: 1 })).toEqual({ name: 'Work', gradient: 'forest' });
    expect(cleanGroupPatch({ name: '', gradient: 'nope' })).toEqual({});
  });
});
