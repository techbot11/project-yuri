import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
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

describe('realInside', () => {
  it('follows symlinks and refuses anything that resolves outside the root', async () => {
    const { realInside } = await import('./paths');
    const os = await import('node:os');
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ide-real-')));
    const root = path.join(base, 'proj');
    const outside = path.join(base, 'outside');
    fs.mkdirSync(path.join(root, 'sub'), { recursive: true });
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(root, 'file.txt'), 'x');
    fs.symlinkSync(outside, path.join(root, 'link'));
    expect(realInside(root, 'sub')).toBe(path.join(root, 'sub'));
    expect(realInside(root, '.')).toBe(root);
    expect(realInside(root, 'link')).toBeNull();
    expect(realInside(root, '../outside')).toBeNull();
    expect(realInside(root, 'file.txt')).toBeNull();
    expect(realInside(root, 'missing')).toBeNull();
    fs.rmSync(base, { recursive: true, force: true });
  });
});
