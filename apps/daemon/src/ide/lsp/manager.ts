// apps/daemon/src/ide/lsp/manager.ts
//
// One language server per (project, server), started on first use and shared by the languages it serves.
// The renderer is the LSP client (Monaco providers) and reaches a server only through request/notify,
// limited to the document-sync notifications and read-only requests below — nothing that runs commands
// or changes files. A failed install or start is retried after a minute, not on every keystroke.

import path from 'node:path';
import type { IdeLspState, IdeLspStatus } from '@yuri/shared-types';
import { LspConnection } from './connection';
import type { LspAdapter, LspLaunch } from './specs';

export const LSP_NOTIFICATIONS: ReadonlySet<string> = new Set(['textDocument/didOpen', 'textDocument/didChange', 'textDocument/didClose', 'textDocument/didSave']);
export const LSP_REQUESTS: ReadonlySet<string> = new Set(['textDocument/definition', 'textDocument/hover', 'textDocument/references', 'textDocument/documentSymbol', 'textDocument/completion']);
const RETRY_MS = 60_000;

interface Entry {
  adapter: LspAdapter; projectId: string; languageId: string;
  connection: LspConnection | null; status: IdeLspStatus; start: Promise<void> | null; failedAt: number;
}

export class IdeLsp {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly d: {
    adapters: LspAdapter[];
    lspDir: string;
    onStatus(s: IdeLspStatus): void;
    onDiagnostics(m: { projectId: string; languageId: string; uri: string; diagnostics: unknown[] }): void;
  }) {}

  private adapterFor(languageId: string): LspAdapter | null { return this.d.adapters.find((a) => a.languageIds.includes(languageId)) ?? null; }

  private setStatus(e: Entry, state: IdeLspState, detail?: string): void {
    e.status = { projectId: e.projectId, languageId: e.languageId, state, ...(detail ? { detail } : {}) };
    this.d.onStatus(e.status);
  }

  async ensure(projectId: string, root: string, languageId: string): Promise<IdeLspStatus> {
    const adapter = this.adapterFor(languageId);
    if (!adapter) return { projectId, languageId, state: 'unavailable', detail: 'No language server for this language' };
    const key = `${projectId}::${adapter.id}`;
    let e = this.entries.get(key);
    if (!e) {
      e = { adapter, projectId, languageId, connection: null, status: { projectId, languageId, state: 'idle' }, start: null, failedAt: 0 };
      this.entries.set(key, e);
    }
    if (e.connection?.isReady()) return { ...e.status, languageId };
    if (e.start && !e.connection && e.failedAt && Date.now() - e.failedAt > RETRY_MS) e.start = null;
    if (!e.start) e.start = this.startEntry(e, root);
    await e.start;
    return { ...e.status, languageId };
  }

  private async startEntry(e: Entry, root: string): Promise<void> {
    e.failedAt = 0;
    const check = await e.adapter.detectToolchain();
    if (!check.ok) { this.setStatus(e, 'unavailable', check.detail); e.failedAt = Date.now(); return; }
    this.setStatus(e, 'installing');
    let launch: LspLaunch;
    try {
      launch = await e.adapter.resolve({
        projectPath: root, lspDir: this.d.lspDir,
        dataDir: path.join(this.d.lspDir, 'workspaces', e.projectId.replace(/[^a-zA-Z0-9_-]/g, '_')),
        onProgress: (detail) => this.setStatus(e, 'installing', detail),
      });
    } catch (err) { this.setStatus(e, 'error', `Install failed: ${String((err as Error).message ?? err).slice(0, 200)}`); e.failedAt = Date.now(); return; }
    this.setStatus(e, 'starting');
    const conn = new LspConnection({
      launch, projectPath: root, initializationOptions: launch.initializationOptions,
      onDiagnostics: (uri, diagnostics) => this.d.onDiagnostics({ projectId: e.projectId, languageId: e.languageId, uri, diagnostics }),
      onExit: () => {
        if (e.connection !== conn) return;
        e.connection = null;
        e.start = null;
        this.setStatus(e, 'error', 'Language server exited');
      },
    });
    try { await conn.start(); } catch (err) {
      await conn.dispose();
      this.setStatus(e, 'error', `Server failed to start: ${String((err as Error).message ?? err).slice(0, 200)}`);
      e.failedAt = Date.now();
      return;
    }
    e.connection = conn;
    this.setStatus(e, 'ready');
  }

  private live(projectId: string, languageId: string): LspConnection | null {
    const a = this.adapterFor(languageId);
    return a ? this.entries.get(`${projectId}::${a.id}`)?.connection ?? null : null;
  }

  async request(projectId: string, root: string, languageId: string, method: string, params: unknown): Promise<{ ok: true; result: unknown } | { ok: false; error: string }> {
    if (!LSP_REQUESTS.has(method)) return { ok: false, error: `Not allowed: ${method}` };
    const status = await this.ensure(projectId, root, languageId);
    const conn = this.live(projectId, languageId);
    if (!conn?.isReady()) return { ok: false, error: status.detail ?? `Server not ready (${status.state})` };
    try { return { ok: true, result: await conn.request(method, params) }; } catch (err) { return { ok: false, error: String((err as Error).message ?? err) }; }
  }

  async notify(projectId: string, root: string, languageId: string, method: string, params: unknown): Promise<void> {
    if (!LSP_NOTIFICATIONS.has(method)) return;
    await this.ensure(projectId, root, languageId);
    this.live(projectId, languageId)?.notify(method, params);
  }

  async shutdownProject(projectId: string): Promise<void> {
    const doomed = [...this.entries].filter(([k]) => k.startsWith(`${projectId}::`));
    for (const [k] of doomed) this.entries.delete(k);
    await Promise.all(doomed.map(([, e]) => e.connection?.dispose()));
  }

  async killAll(): Promise<void> {
    const all = [...this.entries.values()];
    this.entries.clear();
    await Promise.all(all.map((e) => e.connection?.dispose()));
  }
}
