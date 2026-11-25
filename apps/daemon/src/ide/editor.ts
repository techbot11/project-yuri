// apps/daemon/src/ide/editor.ts
//
// Yuri IDE's editor backend in one object: the file explorer, search, the symbol index, git for the
// Changes panel and the language servers, each resolved against a registered project's folder. The UI
// names a project by id, never by path, so nothing outside a registered project (or its worktree
// projects, which are registered too) is ever written.

import type { IdeLspStatus } from '@yuri/shared-types';
import { findExecutable } from '../system-path';
import { IdeFiles } from './fs';
import { IdeLsp } from './lsp/manager';
import { LSP_ADAPTERS, type LspAdapter } from './lsp/specs';
import { clearSymbolsUnder } from './symbols';

export class IdeEditor {
  readonly files = new IdeFiles();
  readonly lsp: IdeLsp;
  private rgPath: string | null | undefined;

  constructor(private readonly d: {
    root(projectId: string): string | null;
    broadcast(m: object): void;
    lspDir: string;
    adapters?: LspAdapter[];
    rg?: () => string | null;
  }) {
    this.lsp = new IdeLsp({
      adapters: d.adapters ?? LSP_ADAPTERS, lspDir: d.lspDir,
      onStatus: (status: IdeLspStatus) => d.broadcast({ type: 'ide_lsp_status', status }),
      onDiagnostics: (m) => d.broadcast({ type: 'ide_lsp_diagnostics', ...m }),
    });
  }

  root(projectId: string): string | null { return this.d.root(projectId); }

  /** ripgrep's path, looked up once (null = use the JS scan). */
  rg(): string | null {
    if (this.rgPath === undefined) this.rgPath = this.d.rg ? this.d.rg() : findExecutable('rg');
    return this.rgPath;
  }

  forgetProject(projectId: string, root: string): void {
    this.files.forget(root);
    clearSymbolsUnder(root);
    void this.lsp.shutdownProject(projectId);
  }

  dispose(): void {
    this.files.closeAll();
    void this.lsp.killAll();
  }
}
