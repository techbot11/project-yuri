import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { IdeFiles } from './fs';

let root: string;
let files: IdeFiles;
const w = (rel: string, content: string | Buffer = '') => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
};

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yide-fs-')));
  files = new IdeFiles();
});
afterEach(() => { files.closeAll(); fs.rmSync(root, { recursive: true, force: true }); });

describe('IdeFiles', () => {
  it('readDir lists dirs first and flags ignored entries', async () => {
    w('.gitignore', 'dist/\n*.log\n');
    w('b.ts'); w('dist/out.js'); w('src/a.ts'); w('x.log');
    const entries = await files.readDir(root, '');
    expect(entries.map((e) => e.name)).toEqual(['dist', 'src', '.gitignore', 'b.ts', 'x.log']);
    expect(entries.find((e) => e.name === 'dist')?.ignored).toBe(true);
    expect(entries.find((e) => e.name === 'x.log')?.ignored).toBe(true);
    expect(entries.find((e) => e.name === 'src')?.ignored).toBeUndefined();
  });

  it('listAll skips node_modules and gitignored files', async () => {
    w('.gitignore', 'build/\n');
    w('src/a.ts'); w('node_modules/x/index.js'); w('build/out.js'); w('src/sub/.gitignore', 'gen.ts\n'); w('src/sub/gen.ts'); w('src/sub/keep.ts');
    const all = await files.listAll(root);
    expect(all.sort()).toEqual(['.gitignore', 'src/a.ts', 'src/sub/.gitignore', 'src/sub/keep.ts']);
  });

  it('readFile flags binary and too-large', async () => {
    w('t.txt', 'hello'); w('b.bin', Buffer.from([1, 0, 2]));
    fs.writeFileSync(path.join(root, 'big.txt'), Buffer.alloc(2 * 1024 * 1024 + 1, 97));
    const t = await files.readFile(root, 't.txt');
    expect(t.kind === 'text' && t.content).toBe('hello');
    expect((await files.readFile(root, 'b.bin')).kind).toBe('binary');
    expect((await files.readFile(root, 'big.txt')).kind).toBe('too-large');
    expect((await files.readFile(root, 'nope.txt')).kind).toBe('error');
  });

  it('create/rename/copy/import round trip', async () => {
    expect(await files.createDir(root, '', 'src')).toEqual({ ok: true, path: 'src' });
    expect(await files.createFile(root, 'src', 'a.ts')).toEqual({ ok: true, path: 'src/a.ts' });
    expect((await files.createFile(root, 'src', 'a.ts')).ok).toBe(false);
    expect(await files.copy(root, 'src/a.ts', 'src')).toEqual({ ok: true, path: 'src/a 2.ts' });
    expect(await files.rename(root, 'src/a 2.ts', 'src/b.ts')).toEqual({ ok: true, path: 'src/b.ts' });
    expect(await files.copy(root, 'src', '')).toEqual({ ok: true, path: 'src 2' });   // Duplicate of a folder
    expect(await files.copy(root, 'src', 'src/inner')).toEqual({ ok: false, error: 'Cannot copy a folder into itself' });
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'yide-ext-'));
    fs.writeFileSync(path.join(outside, 'pic.png'), 'x');
    expect(await files.importExternal(root, 'src', path.join(outside, 'pic.png'))).toEqual({ ok: true, path: 'src/pic.png' });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('refuses paths outside the root', async () => {
    const out = { ok: false, error: 'Path is outside the project root' };
    expect(await files.writeFile(root, '../x.txt', 'x')).toEqual(out);
    expect(await files.createFile(root, '..', 'x.txt')).toEqual(out);
    expect(await files.rename(root, 'a', '../b')).toEqual(out);
    expect((await files.readFile(root, '../../etc/hosts')).kind).toBe('error');
    expect(await files.createFile(root, '', '../x')).toEqual({ ok: false, error: 'Invalid file name' });
  });

  it('refuses a write through a symlinked folder', async () => {
    const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yide-out-')));
    fs.symlinkSync(outside, path.join(root, 'link'));
    const out = { ok: false, error: 'Path is outside the project root' };
    expect(await files.writeFile(root, 'link/evil.txt', 'x')).toEqual(out);
    expect(await files.createFile(root, 'link', 'evil.txt')).toEqual(out);
    expect(await files.createDir(root, 'link', 'd')).toEqual(out);
    expect(fs.readdirSync(outside)).toEqual([]);
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('write refuses a stale mtime', async () => {
    w('a.ts', 'one');
    const r = await files.readFile(root, 'a.ts');
    if (r.kind !== 'text') throw new Error('expected text');
    const ok = await files.writeFile(root, 'a.ts', 'two', r.mtimeMs);
    expect(ok.ok).toBe(true);
    const stale = await files.writeFile(root, 'a.ts', 'three', r.mtimeMs - 5000);
    expect(stale).toEqual({ ok: false, code: 'stale', error: 'Changed on disk' });
    expect(fs.readFileSync(path.join(root, 'a.ts'), 'utf8')).toBe('two');
    expect((await files.writeFile(root, 'new/b.ts', 'b')).ok).toBe(true);
  });

  it('trashTarget refuses the root', () => {
    w('a.ts');
    expect(files.trashTarget(root, '')).toEqual({ ok: false, error: 'Refusing to delete the project root' });
    expect(files.trashTarget(root, '/')).toEqual({ ok: false, error: 'Refusing to delete the project root' });
    expect(files.trashTarget(root, '../x')).toEqual({ ok: false, error: 'Path is outside the project root' });
    expect(files.trashTarget(root, 'a.ts')).toEqual({ ok: true, path: path.join(root, 'a.ts') });
  });
});
