import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { IdeEditor } from './editor';
import { EDITOR_TYPES, editorRequest } from './editor-contract';

let root: string;
let ed: IdeEditor;
const broadcasts: object[] = [];

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yide-ed-')));
  fs.writeFileSync(path.join(root, 'a.ts'), 'export function hello() {}\n');
  ed = new IdeEditor({ root: (id) => (id === 'p1' ? root : null), broadcast: (m) => broadcasts.push(m), lspDir: path.join(root, '.lsp'), adapters: [], rg: () => null });
});
afterEach(() => { ed.dispose(); fs.rmSync(root, { recursive: true, force: true }); });

describe('editorRequest', () => {
  it('routes fs requests to the project root', async () => {
    expect(await editorRequest(ed, { type: 'ide_fs_read_dir', projectId: 'p1', path: '' })).toEqual([{ name: 'a.ts', path: 'a.ts', kind: 'file' }]);
    expect(await editorRequest(ed, { type: 'ide_fs_write_file', projectId: 'p1', path: 'b.ts', content: 'x' })).toMatchObject({ ok: true });
    expect(await editorRequest(ed, { type: 'ide_fs_list_files', projectId: 'p1' })).toEqual(expect.arrayContaining(['a.ts', 'b.ts']));
    expect(await editorRequest(ed, { type: 'ide_symbols_list', projectId: 'p1' })).toEqual([{ name: 'hello', kind: 'function', path: 'a.ts', line: 1, col: 1 }]);
    expect(await editorRequest(ed, { type: 'ide_fs_search', projectId: 'p1', query: 'hello', options: { include: 'not-an-array' } })).toEqual([{ path: 'a.ts', line: 1, column: 17, snippet: 'export function hello() {}' }]);
    expect(await editorRequest(ed, { type: 'ide_fs_trash_target', projectId: 'p1', path: 'a.ts' })).toEqual({ ok: true, path: path.join(root, 'a.ts') });
    expect(await editorRequest(ed, { type: 'ide_git_status', projectId: 'p1' })).toMatchObject({ enabled: false });
  });

  it('unknown project fails not_found', async () => {
    await expect(editorRequest(ed, { type: 'ide_fs_read_dir', projectId: 'nope', path: '' })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('lsp_request off the allowlist fails', async () => {
    await expect(editorRequest(ed, { type: 'ide_lsp_request', projectId: 'p1', languageId: 'typescript', method: 'workspace/executeCommand', params: {} }))
      .rejects.toThrow('Not allowed: workspace/executeCommand');
    expect(await editorRequest(ed, { type: 'ide_lsp_ensure', projectId: 'p1', languageId: 'typescript' })).toMatchObject({ state: 'unavailable' });
  });

  it('every editor type is handled', () => {
    expect(EDITOR_TYPES.size).toBe(21);
  });
});

describe('protected write targets', () => {
  it('Home refuses writes to top-level dot folders and files; ~/.yuri is refused in every project', async () => {
    const { protectedTarget } = await import('./editor-contract');
    const home = '/Users/me';
    expect(protectedTarget(home, true, ['.yuri/ide/trash-roots.json'], home)).toBe(true);
    expect(protectedTarget(home, true, ['.zshrc'], home)).toBe(true);
    expect(protectedTarget(home, true, ['code/app/.env'], home)).toBe(false);
    expect(protectedTarget(home, true, ['notes/a.md', '.ssh/x'], home)).toBe(true);
    expect(protectedTarget(home, true, ['/Users/me/.claude/settings.json'], home)).toBe(true);
    expect(protectedTarget('/Users/me/.yuri', false, ['ide/trash-roots.json'], home)).toBe(true);
    expect(protectedTarget('/Users/me/code/app', false, ['.github/workflows/ci.yml'], home)).toBe(false);
  });
});
