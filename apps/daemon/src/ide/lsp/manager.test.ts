import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IdeLspStatus } from '@yuri/shared-types';
import { IdeLsp } from './manager';
import type { LspAdapter } from './specs';

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), '__fixtures__', 'fake-server.cjs');
const root = fs.realpathSync(os.tmpdir());

function make(over: Partial<LspAdapter> = {}) {
  const statuses: IdeLspStatus[] = [];
  const diagnostics: { uri: string; diagnostics: unknown[] }[] = [];
  const resolve = vi.fn(async () => ({ command: process.execPath, args: [FAKE] }));
  const adapter: LspAdapter = { id: 'typescript', languageIds: ['typescript', 'javascript'], detectToolchain: async () => ({ ok: true }), resolve, ...over };
  const lsp = new IdeLsp({ adapters: [adapter], lspDir: path.join(root, 'yide-lsp-test'), onStatus: (s) => statuses.push(s), onDiagnostics: (d) => diagnostics.push(d) });
  return { lsp, statuses, diagnostics, resolve };
}

const open = (uri: string) => ({ textDocument: { uri, languageId: 'typescript', version: 1, text: 'let x' } });

let current: IdeLsp | null = null;
afterEach(async () => { await current?.killAll(); current = null; });

describe('IdeLsp', () => {
  it('ensure goes installing → starting → ready', async () => {
    const t = make(); current = t.lsp;
    const s = await t.lsp.ensure('p1', root, 'typescript');
    expect(s).toEqual({ projectId: 'p1', languageId: 'typescript', state: 'ready' });
    expect(t.statuses.map((x) => x.state)).toEqual(['installing', 'starting', 'ready']);
    await t.lsp.ensure('p1', root, 'javascript');   // same server for both languages
    expect(t.resolve).toHaveBeenCalledTimes(1);
  });

  it('publishes diagnostics from the server', async () => {
    const t = make(); current = t.lsp;
    await t.lsp.notify('p1', root, 'typescript', 'textDocument/didOpen', open('file:///tmp/a.ts'));
    await vi.waitFor(() => expect(t.diagnostics).toHaveLength(1));
    expect(t.diagnostics[0]).toMatchObject({ projectId: 'p1', languageId: 'typescript', uri: 'file:///tmp/a.ts', diagnostics: [{ message: 'fake error' }] });
  });

  it('forwards hover requests', async () => {
    const t = make(); current = t.lsp;
    const r = await t.lsp.request('p1', root, 'typescript', 'textDocument/hover', { textDocument: { uri: 'file:///tmp/a.ts' }, position: { line: 4, character: 1 } });
    expect(r).toEqual({ ok: true, result: { contents: { kind: 'markdown', value: 'hover at 4' } } });
  });

  it('refuses methods off the allowlist', async () => {
    const t = make(); current = t.lsp;
    expect(await t.lsp.request('p1', root, 'typescript', 'workspace/executeCommand', { command: 'x' })).toEqual({ ok: false, error: 'Not allowed: workspace/executeCommand' });
    await t.lsp.notify('p1', root, 'typescript', 'workspace/didChangeConfiguration', {});
    expect(t.resolve).not.toHaveBeenCalled();
  });

  it('unavailable when the toolchain is missing', async () => {
    const t = make({ detectToolchain: async () => ({ ok: false, detail: 'npm not found on PATH' }) }); current = t.lsp;
    expect(await t.lsp.ensure('p1', root, 'typescript')).toEqual({ projectId: 'p1', languageId: 'typescript', state: 'unavailable', detail: 'npm not found on PATH' });
    expect(await t.lsp.ensure('p1', root, 'cobol')).toMatchObject({ state: 'unavailable', detail: 'No language server for this language' });
  });

  it('a server that exits reports error and restarts on the next ensure', async () => {
    const t = make(); current = t.lsp;
    await t.lsp.notify('p1', root, 'typescript', 'textDocument/didOpen', open('file:///tmp/crash.ts'));
    await vi.waitFor(() => expect(t.statuses.at(-1)).toMatchObject({ state: 'error', detail: 'Language server exited' }));
    expect((await t.lsp.ensure('p1', root, 'typescript')).state).toBe('ready');
    expect(t.resolve).toHaveBeenCalledTimes(2);
  });
});
