// apps/daemon/src/ide/editor-contract.ts
//
// The editor's half of the IDE WS contract (dispatched from ws-contract.ts, answered by `ide_result`).
// File operations answer `IdeFsResult` as data ({ok:false, error} is a normal answer the UI shows);
// a missing project or a bad request fails the request itself.
//
// UI → daemon: ide_fs_read_dir {projectId, path} · ide_fs_list_files {projectId} · ide_fs_read_file {projectId, path}
//   ide_fs_write_file {projectId, path, content, expectMtimeMs?} · ide_fs_rename {projectId, from, to}
//   ide_fs_create_file|ide_fs_create_dir {projectId, parent, name} · ide_fs_copy {projectId, from, toParent, newName?}
//   ide_fs_import {projectId, parent, source} · ide_fs_trash_target {projectId, path} · ide_fs_trashed {projectId}
//   ide_fs_search {projectId, query, options} · ide_symbols_list {projectId}
//   ide_git_status {projectId} · ide_git_stage|ide_git_unstage|ide_git_discard {projectId, paths}
//   ide_git_file_versions {projectId, path, staged, commit?, oldPath?} · ide_lsp_ensure {projectId, languageId}
//   ide_lsp_request|ide_lsp_notify {projectId, languageId, method, params}
// daemon → UI (broadcast, from IdeEditor): ide_lsp_status {status} · ide_lsp_diagnostics {projectId, languageId, uri, diagnostics}

import os from 'node:os';
import path from 'node:path';
import type { IdeSearchOptions } from '@yuri/shared-types';
import type { IdeEditor } from './editor';
import { discard, fileVersions, getStatus, stage, unstage } from './git/git';
import { searchInFiles } from './search';
import { IdeError } from './service';
import { listSymbols } from './symbols';

export const EDITOR_TYPES: ReadonlySet<string> = new Set([
  'ide_fs_read_dir', 'ide_fs_list_files', 'ide_fs_read_file', 'ide_fs_write_file', 'ide_fs_rename', 'ide_fs_create_file',
  'ide_fs_create_dir', 'ide_fs_copy', 'ide_fs_import', 'ide_fs_trash_target', 'ide_fs_trashed', 'ide_fs_search', 'ide_symbols_list',
  'ide_git_status', 'ide_git_stage', 'ide_git_unstage', 'ide_git_discard', 'ide_git_file_versions',
  'ide_lsp_ensure', 'ide_lsp_request', 'ide_lsp_notify',
]);

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

function searchOptions(v: any): IdeSearchOptions {
  return { caseSensitive: !!v?.caseSensitive, wholeWord: !!v?.wholeWord, include: strs(v?.include).slice(0, 20), exclude: strs(v?.exclude).slice(0, 20) };
}

/**
 * Paths the IDE's file API never writes, whatever the renderer asks: Yuri's own folder (`~/.yuri`: config, the
 * trash allow-list main trusts, tokens) in any project, and in Home every top-level dot entry (`.ssh`, `.claude`,
 * `.config`, shell rc files…). `rels` are the request's paths, relative to `root` or absolute.
 */
export function protectedTarget(root: string, isHome: boolean, rels: string[], home: string = os.homedir()): boolean {
  const yuri = path.join(home, '.yuri');
  for (const rel of rels) {
    const abs = path.resolve(root, rel || '.');
    if (abs === yuri || abs.startsWith(yuri + path.sep)) return true;
    if (isHome && abs.startsWith(path.resolve(home) + path.sep) && path.relative(home, abs).split(path.sep)[0]!.startsWith('.')) return true;
  }
  return false;
}
const WRITE_PATHS: Record<string, (p: any) => string[]> = {
  ide_fs_write_file: (p) => [str(p.path)], ide_fs_rename: (p) => [str(p.from), str(p.to)],
  ide_fs_create_file: (p) => [path.join(str(p.parent), str(p.name))], ide_fs_create_dir: (p) => [path.join(str(p.parent), str(p.name))],
  ide_fs_copy: (p) => [str(p.from), path.join(str(p.toParent), str(p.newName) || path.basename(str(p.from)))], ide_fs_import: (p) => [str(p.parent)],
  ide_fs_trash_target: (p) => [str(p.path)],
};

/** Runs one editor request; the caller turns the value (or the throw) into `ide_result`. */
export async function editorRequest(ed: IdeEditor, p: any): Promise<unknown> {
  const projectId = str(p.projectId);
  const root = ed.root(projectId);
  if (!root) throw new IdeError('not_found', 'Project not found');
  const f = ed.files;
  const writes = WRITE_PATHS[p.type as string];
  if (writes && protectedTarget(root, projectId === 'home', writes(p))) throw new IdeError('bad_request', "Yuri IDE doesn't change that file (it belongs to Yuri or to your system setup). Edit it in a terminal if you mean to.");
  // Home is the whole home folder: no file index, search, symbols or language servers over it (as in the reference).
  if (projectId === 'home') {
    if (p.type === 'ide_fs_list_files' || p.type === 'ide_fs_search' || p.type === 'ide_symbols_list') return [];
    if (p.type === 'ide_lsp_ensure') return { projectId, languageId: str(p.languageId), state: 'unavailable', detail: 'Not in Home' };
    if (p.type === 'ide_lsp_request' || p.type === 'ide_lsp_notify') throw new IdeError('bad_request', 'Not in Home');
  }
  switch (p.type as string) {
    case 'ide_fs_read_dir': return f.readDir(root, str(p.path)).catch(() => []);
    case 'ide_fs_list_files': return f.listAll(root).catch(() => []);
    case 'ide_fs_read_file': return f.readFile(root, str(p.path));
    case 'ide_fs_write_file': {
      if (typeof p.content !== 'string') throw new IdeError('bad_request', 'Nothing to save');
      return f.writeFile(root, str(p.path), p.content, typeof p.expectMtimeMs === 'number' ? p.expectMtimeMs : undefined);
    }
    case 'ide_fs_rename': return f.rename(root, str(p.from), str(p.to));
    case 'ide_fs_create_file': return f.createFile(root, str(p.parent), str(p.name));
    case 'ide_fs_create_dir': return f.createDir(root, str(p.parent), str(p.name));
    case 'ide_fs_copy': return f.copy(root, str(p.from), str(p.toParent), str(p.newName) || undefined);
    case 'ide_fs_import': return f.importExternal(root, str(p.parent), str(p.source));
    case 'ide_fs_trash_target': return f.trashTarget(root, str(p.path));
    case 'ide_fs_trashed': f.markStale(root); return true;
    case 'ide_fs_search': return searchInFiles(root, str(p.query), searchOptions(p.options), { files: f, rg: ed.rg() }).catch(() => []);
    case 'ide_symbols_list': return listSymbols(root, f).catch(() => []);
    case 'ide_git_status': return getStatus(root);
    case 'ide_git_stage': await stage(root, strs(p.paths)); return true;
    case 'ide_git_unstage': await unstage(root, strs(p.paths)); return true;
    case 'ide_git_discard': await discard(root, strs(p.paths)); return true;
    case 'ide_git_file_versions':
      return fileVersions(root, str(p.path), !!p.staged, { ...(str(p.commit) ? { commit: str(p.commit) } : {}), ...(str(p.oldPath) ? { oldPath: str(p.oldPath) } : {}) });
    case 'ide_lsp_ensure': return ed.lsp.ensure(projectId, root, str(p.languageId));
    case 'ide_lsp_request': {
      const r = await ed.lsp.request(projectId, root, str(p.languageId), str(p.method), p.params ?? null);
      if (!r.ok) throw new IdeError('bad_request', r.error);
      return r.result;
    }
    case 'ide_lsp_notify': await ed.lsp.notify(projectId, root, str(p.languageId), str(p.method), p.params ?? null); return true;
    default: throw new IdeError('bad_request', `Unknown request ${String(p.type)}`);
  }
}
