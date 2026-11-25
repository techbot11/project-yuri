// apps/daemon/src/ide/control/opencode-mcp.ts
//
// opencode sessions in Yuri IDE get the agent control tools through opencode's client MCP: Yuri opens a
// websocket to the USER's opencode service (`/api/experimental/client-mcp`, scoped to one folder) and
// answers MCP over it, so the service is the MCP client and stamps each call with the calling session's
// id — no bearer in any file or env. One connection per project folder that has an IDE opencode session,
// closed when the last one goes. A call from any other session (the user's own, in the same folder) is
// refused. Team tools are not offered: team members are Claude Code sessions.

import type { ControlDispatcher } from './dispatch';

export const OPENCODE_MCP_NAME = 'yuri-ide';

/** The slice of `@opencode/client/mcp` used here. */
export interface ClientMcpToolResult { content: Array<{ type: 'text'; text: string }>; isError?: boolean }
export interface ClientMcpOptions {
  url: string; name: string; directory?: string; headers?: Record<string, string>;
  tools: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown>; handler(args: Record<string, unknown>, ctx: { sessionID?: string }): Promise<ClientMcpToolResult> }>;
}
export type ConnectClientMcp = (o: ClientMcpOptions) => { close(): Promise<void> };

const text = (t: string, isError = false): ClientMcpToolResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) });

export class OpencodeControlBridge {
  private readonly conns = new Map<string, { url: string; close(): Promise<void> }>();
  private syncing: Promise<void> = Promise.resolve();

  constructor(private readonly d: {
    connect: ConnectClientMcp;
    endpoint(): Promise<{ url: string; headers: Record<string, string> } | null>;
    /** The IDE session that owns an opencode session id, or null. */
    ideSessionFor(nativeId: string): string | null;
    dispatcher: () => ControlDispatcher | null;
    log?(m: string): void;
  }) {}

  /** Keeps one connection per folder in `directories` (and only those). Calls are serialized. */
  sync(directories: Iterable<string>): Promise<void> {
    const want = new Set(directories);
    this.syncing = this.syncing.then(() => this.apply(want)).catch((e) => this.d.log?.(`ide: opencode control tools: ${(e as Error).message}`));
    return this.syncing;
  }

  private async apply(want: Set<string>): Promise<void> {
    for (const [dir, c] of [...this.conns]) if (!want.has(dir)) { this.conns.delete(dir); await c.close().catch(() => {}); }
    if (![...want].some((dir) => !this.conns.has(dir))) return;
    const ep = await this.d.endpoint();
    if (!ep) return;   // the service is down; the next sync (it comes back → opencode_available) retries
    for (const [dir, c] of [...this.conns]) if (c.url !== ep.url) { this.conns.delete(dir); await c.close().catch(() => {}); }
    for (const dir of want) {
      if (this.conns.has(dir)) continue;
      const conn = this.d.connect({ url: ep.url, headers: ep.headers, name: OPENCODE_MCP_NAME, directory: dir, tools: this.tools() });
      this.conns.set(dir, { url: ep.url, close: () => conn.close() });
    }
  }

  private tools(): ClientMcpOptions['tools'] {
    const dispatcher = this.d.dispatcher();
    if (!dispatcher) return [];
    return dispatcher.catalog({ team: false }).map((t) => ({
      name: t.name, description: t.description, inputSchema: t.inputSchema,
      handler: async (args, ctx) => {
        const ide = ctx.sessionID ? this.d.ideSessionFor(ctx.sessionID) : null;
        if (!ide) return text('These tools only work in Yuri IDE sessions.', true);
        try {
          const r = await dispatcher.run(ide, t.name, args ?? {}, { team: false });
          return text(typeof r === 'string' ? r : JSON.stringify(r, null, 2));
        } catch (err) { return text(err instanceof Error ? err.message : String(err), true); }
      },
    }));
  }

  async close(): Promise<void> {
    const all = [...this.conns.values()];
    this.conns.clear();
    await Promise.all(all.map((c) => c.close().catch(() => {})));
  }
}
