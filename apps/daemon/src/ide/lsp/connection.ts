// apps/daemon/src/ide/lsp/connection.ts
//
// One running language server: spawned with the IDE child env, spoken to over stdio JSON-RPC
// (vscode-jsonrpc), initialised for one project folder. Server→client requests get harmless answers
// (no configuration, edits never applied) so a server cannot change files on its own.

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createMessageConnection, StreamMessageReader, StreamMessageWriter, type MessageConnection } from 'vscode-jsonrpc/node';
import { ideChildEnv } from '../env';
import type { LspLaunch } from './specs';

const CLIENT_CAPABILITIES = {
  textDocument: {
    synchronization: { didSave: true, dynamicRegistration: false },
    definition: { dynamicRegistration: false, linkSupport: true },
    typeDefinition: { dynamicRegistration: false },
    implementation: { dynamicRegistration: false },
    references: { dynamicRegistration: false },
    hover: { dynamicRegistration: false, contentFormat: ['markdown', 'plaintext'] },
    documentSymbol: { dynamicRegistration: false, hierarchicalDocumentSymbolSupport: true },
    completion: { dynamicRegistration: false, completionItem: { snippetSupport: false, documentationFormat: ['markdown', 'plaintext'] } },
    publishDiagnostics: { relatedInformation: true },
  },
  workspace: { workspaceFolders: true, configuration: true },
};

export class LspConnection {
  private child: ChildProcessWithoutNullStreams | null = null;
  private conn: MessageConnection | null = null;
  private ready = false;
  private disposed = false;

  constructor(private readonly o: {
    launch: LspLaunch; projectPath: string; initializationOptions?: unknown;
    onDiagnostics(uri: string, diagnostics: unknown[]): void; onExit(): void;
  }) {}

  async start(): Promise<void> {
    const { launch, projectPath } = this.o;
    const child = spawn(launch.command, launch.args, { cwd: projectPath, env: ideChildEnv(process.env, launch.env ?? {}), stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;
    child.stderr.on('data', () => {});   // drained; servers are chatty
    const exited = new Promise<never>((_, reject) => {
      child.on('error', (err) => reject(err));
      child.on('exit', (code) => {
        this.ready = false;
        if (!this.disposed) this.o.onExit();
        reject(new Error(`exited with ${code}`));
      });
    });
    exited.catch(() => {});
    const conn = createMessageConnection(new StreamMessageReader(child.stdout), new StreamMessageWriter(child.stdin));
    this.conn = conn;
    conn.onRequest('workspace/configuration', (params: { items?: unknown[] }) => (params?.items ?? []).map(() => null));
    conn.onRequest('client/registerCapability', () => null);
    conn.onRequest('client/unregisterCapability', () => null);
    conn.onRequest('window/workDoneProgress/create', () => null);
    conn.onRequest('workspace/applyEdit', () => ({ applied: false }));
    conn.onNotification('textDocument/publishDiagnostics', (p: { uri: string; diagnostics?: unknown[] }) => this.o.onDiagnostics(p.uri, p.diagnostics ?? []));
    conn.onError(() => {});
    conn.listen();
    const rootUri = pathToFileURL(projectPath).toString();
    await Promise.race([
      conn.sendRequest('initialize', {
        processId: process.pid, rootUri, rootPath: projectPath, capabilities: CLIENT_CAPABILITIES,
        initializationOptions: this.o.initializationOptions ?? {}, workspaceFolders: [{ uri: rootUri, name: 'root' }],
      }),
      exited,
    ]);
    await conn.sendNotification('initialized', {});
    this.ready = true;
  }

  isReady(): boolean { return this.ready; }

  request(method: string, params: unknown): Promise<unknown> {
    if (!this.conn) throw new Error('LSP connection not started');
    return this.conn.sendRequest(method, params);
  }

  notify(method: string, params: unknown): void { void this.conn?.sendNotification(method, params).catch(() => {}); }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.ready = false;
    const conn = this.conn;
    if (conn) {
      try {
        await Promise.race([conn.sendRequest('shutdown'), new Promise((r) => setTimeout(r, 1000))]);
        await conn.sendNotification('exit').catch(() => {});
      } catch { /* already gone */ }
      conn.dispose();
      this.conn = null;
    }
    try { this.child?.kill('SIGKILL'); } catch { /* gone */ }
    this.child = null;
  }
}
