import { describe, expect, it } from 'vitest';
import { clampToRoot, idePaths } from './paths';

describe('ide paths', () => {
  it('hostSock path is under 104 bytes for a 40-char home dir', () => {
    const home = '/Users/' + 'a'.repeat(33);
    expect(home.length).toBe(40);
    expect(Buffer.byteLength(idePaths(home).hostSock)).toBeLessThan(104);
    expect(Buffer.byteLength(idePaths(home).controlSock)).toBeLessThan(104);
  });

  it('clampToRoot rejects ../ escapes and sibling prefixes (/a/b vs /a/bc)', () => {
    expect(clampToRoot('/a/b', 'src/x.ts')).toBe('/a/b/src/x.ts');
    expect(clampToRoot('/a/b', '/a/b')).toBe('/a/b');
    expect(clampToRoot('/a/b', '../c')).toBeNull();
    expect(clampToRoot('/a/b', '/a/bc/x')).toBeNull();
    expect(clampToRoot('/a/b', '/a/b/../../etc')).toBeNull();
  });
});
