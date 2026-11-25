import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findExecutable } from '../system-path';
import { IdeFiles } from './fs';
import { globToRegex, matchesGlob, searchInFiles } from './search';

let root: string;
let files: IdeFiles;
const w = (rel: string, content: string) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
};

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yide-search-')));
  files = new IdeFiles();
  w('src/a.ts', 'const needle = 1;\n  return Needle;\n');
  w('src/b.test.ts', 'needle in test\n');
  w('docs/readme.md', 'no match here\nneedles galore\n');
  w('many.txt', Array.from({ length: 9 }, (_, i) => `needle ${i}`).join('\n'));
  w('node_modules/x/i.js', 'needle');
});
afterEach(() => { files.closeAll(); fs.rmSync(root, { recursive: true, force: true }); });

const rg = findExecutable('rg');
const engines: [string, string | null][] = [['js', null], ...(rg ? [['rg', rg] as [string, string]] : [])];

describe.each(engines)('searchInFiles (%s)', (_name, bin) => {
  const run = (q: string, o = {}) => searchInFiles(root, q, o, { files, rg: bin }).then((m) => m.sort((x, y) => x.path.localeCompare(y.path) || x.line - y.line));

  it('finds fixed-string matches with line, column and snippet', async () => {
    const m = await run('needle', { include: ['src/a.ts'] });
    expect(m).toEqual([
      { path: 'src/a.ts', line: 1, column: 7, snippet: 'const needle = 1;' },
      { path: 'src/a.ts', line: 2, column: 10, snippet: 'return Needle;' },
    ]);
    expect(await run('n')).toEqual([]);
  });

  it('honours include/exclude globs and whole word', async () => {
    const ex = await run('needle', { exclude: ['*.test.ts', 'many.txt'], caseSensitive: true });
    expect([...new Set(ex.map((x) => x.path))]).toEqual(['docs/readme.md', 'src/a.ts']);
    const word = await run('needle', { wholeWord: true, include: ['docs/**'] });
    expect(word).toEqual([]);
    expect((await run('NEEDLE', { caseSensitive: true }))).toEqual([]);
  });

  it('caps per file at 5', async () => {
    expect((await run('needle', { include: ['many.txt'] })).length).toBe(5);
  });
});

describe('globs', () => {
  it('matches like the reference', () => {
    expect(globToRegex('src/**/*.ts').test('src/a/b.ts')).toBe(true);
    expect(matchesGlob('src/a/b.test.ts', '*.test.ts')).toBe(true);
    expect(matchesGlob('src/a/b.ts', 'dist/**')).toBe(false);
  });
});
