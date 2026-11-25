import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { IdeFiles } from './fs';
import { listSymbols, parseSymbols, patternsFor } from './symbols';

describe('symbols', () => {
  it('parses TS functions, classes, interfaces, types, enums and consts with line/col', () => {
    const src = [
      'export async function load() {}',
      'export default class Shell {}',
      '  interface Props { a: 1 }',
      'export type Id = string;',
      'const enum Mode { A }',
      'export const LIMIT = 3;',
    ].join('\n');
    const syms = parseSymbols(src, 'a.ts', patternsFor('a.ts')!).map((s) => [s.kind, s.name, s.line, s.col]);
    expect(syms).toEqual(expect.arrayContaining([
      ['function', 'load', 1, 1], ['class', 'Shell', 2, 1], ['interface', 'Props', 3, 1],
      ['type', 'Id', 4, 1], ['enum', 'Mode', 5, 1], ['const', 'LIMIT', 6, 1],
    ]));
    expect(syms).toHaveLength(6);
  });

  it('parses Go funcs incl. methods', () => {
    const syms = parseSymbols('func main() {}\nfunc (s *Srv) Run() {}\ntype Srv struct {}\n', 'm.go', patternsFor('m.go')!);
    expect(syms.map((s) => s.name)).toEqual(['main', 'Run', 'Srv']);
    expect(patternsFor('x.css')).toBeNull();
  });

  it('listSymbols reuses the cache until mtime changes', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yide-sym-')));
    const files = new IdeFiles();
    fs.writeFileSync(path.join(root, 'a.ts'), 'function one() {}\n');
    expect((await listSymbols(root, files)).map((s) => s.name)).toEqual(['one']);
    fs.writeFileSync(path.join(root, 'a.ts'), 'function two() {}\n');
    fs.utimesSync(path.join(root, 'a.ts'), new Date(), new Date(Date.now() + 5000));
    files.markStale(root);
    expect((await listSymbols(root, files)).map((s) => s.name)).toEqual(['two']);
    files.closeAll();
    fs.rmSync(root, { recursive: true, force: true });
  });
});
