import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as nodePath from 'node:path';
import type { MCPClient, MCPServerConfig, MCPTool, MCPToolResult } from '@yuri/mcp-client';
import type { ConnectionRecord } from '@yuri/shared-types';
import { BUILTIN_CONNECTORS, type TokenSet } from '@yuri/connectors';
import { ConnectorHub, baseEnv, freezeUvx, type ConnectorApproval, type ConnectorCall, type HubDeps, type OAuthOps, type SpawnedProcess } from './hub';
import { MemorySecretStore } from './secret-store';
import { OAuthError } from './oauth-flow';

class FakeClient {
  headers: Record<string, string>[] = [];
  calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  disconnected = false;
  failConnect = false;
  constructor(
    readonly cfg: MCPServerConfig,
    private readonly tools: MCPTool[],
    private readonly handler: (name: string, args: Record<string, unknown>) => MCPToolResult | Promise<MCPToolResult>,
  ) {}
  async connect() { if (this.failConnect) throw new Error('server refused'); }
  getTools() { return this.tools; }
  async refreshTools() { return this.tools; }
  async callTool(name: string, args: Record<string, unknown>) {
    this.calls.push({ name, args });
    return this.handler(name, args);
  }
  setHeaders(h: Record<string, string>) { this.headers.push(h); }
  async disconnect() { this.disconnected = true; }
}

const tool = (name: string, description = `${name} tool`, readOnly?: boolean): MCPTool => ({
  name,
  description,
  inputSchema: { type: 'object', properties: {} },
  ...(readOnly === undefined ? {} : { annotations: { readOnlyHint: readOnly } }),
});

const textResult = (t: string): MCPToolResult => ({ content: [{ type: 'text', text: t }] });

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

interface Setup {
  tools?: MCPTool[];
  handler?: (name: string, args: Record<string, unknown>) => MCPToolResult | Promise<MCPToolResult>;
  approve?: HubDeps['approve'];
  autoApprove?: HubDeps['autoApprove'];
  findExecutable?: HubDeps['findExecutable'];
  loadCustom?: unknown[];
  connections?: Record<string, ConnectionRecord>;
  oauth?: Partial<OAuthOps>;
  exchangeToken?: TokenSet;
  failConnect?: (n: number) => boolean;
  portFree?: boolean;
  leftover?: { free: boolean; cleared?: boolean; pid?: number };
  saveCustom?: HubDeps['saveCustom'];
  logos?: HubDeps['logos'];
  builtinClients?: HubDeps['builtinClients'];
  onToolFailure?: HubDeps['onToolFailure'];
  stateDir?: HubDeps['stateDir'];
}

function setup(o: Setup = {}) {
  let now = 1_000_000;
  let connections: Record<string, ConnectionRecord> = { ...(o.connections ?? {}) };
  const secrets = new MemorySecretStore();
  const clients: FakeClient[] = [];
  const procs: Array<{ cmd: string; args: string[]; env: Record<string, string | undefined>; cwd?: string; killed: boolean }> = [];
  const order: string[] = [];
  const reportError = vi.fn();
  const openUrl = vi.fn((url: string) => { order.push(`open:${url}`); });
  const saveConnections = vi.fn((c: Record<string, ConnectionRecord>) => { connections = structuredClone(c); });
  const saveCustom = vi.fn(o.saveCustom ?? (() => {}));
  const calls: ConnectorCall[] = [];
  const recordCall = vi.fn((c: ConnectorCall) => { calls.push(c); });
  const deleteCustom = vi.fn();
  const exchangeCode = vi.fn(async () =>
    o.exchangeToken ?? { accessToken: 'ACCESS-SECRET-1', refreshToken: 'REFRESH-SECRET-1', expiresAt: now + 3_600_000 });
  const oauth: Partial<OAuthOps> = {
    captureAuthCode: vi.fn(({ state }: { state: string }) => {
      void state;
      return {
        ready: Promise.resolve().then(() => { order.push('ready'); }),
        result: Promise.resolve({ code: 'the-code' }),
        cancel: () => {},
      };
    }),
    exchangeCode,
    ...o.oauth,
  };
  const deps: HubDeps = {
    secrets,
    getConnections: () => structuredClone(connections),
    saveConnections,
    loadCustom: () => o.loadCustom ?? [],
    saveCustom,
    deleteCustom,
    approve: o.approve ?? (async () => 'once'),
    recordCall,
    reportError,
    ...(o.onToolFailure ? { onToolFailure: o.onToolFailure } : {}),
    openUrl,
    redirectPort: 47823,
    findExecutable: o.findExecutable ?? ((cmd) => `/opt/bin/${cmd}`),
    createClient: (cfg) => {
      const c = new FakeClient(cfg, o.tools ?? [], o.handler ?? ((n) => textResult(`ran ${n}`)));
      c.failConnect = o.failConnect?.(clients.length) ?? false;
      clients.push(c);
      return c as unknown as MCPClient;
    },
    now: () => now,
    oauth,
    spawnProcess: (cmd, args, env, cwd) => {
      const p = { cmd, args, env, ...(cwd ? { cwd } : {}), killed: false };
      procs.push(p);
      const proc: SpawnedProcess = { kill: () => { p.killed = true; }, onExit: () => {} };
      return proc;
    },
    waitForPort: async () => {},
    portFree: async () => o.portFree ?? true,
    clearLeftover: async () => o.leftover ?? { free: false },
    ...(o.autoApprove ? { autoApprove: o.autoApprove } : {}),
    ...(o.stateDir ? { stateDir: o.stateDir } : {}),
    ...(o.logos ? { logos: o.logos } : {}),
    ...(o.builtinClients ? { builtinClients: o.builtinClients } : {}),
  };
  const hub = new ConnectorHub(deps);
  return {
    hub, deps, secrets, clients, procs, order, reportError, openUrl, saveConnections, saveCustom, exchangeCode, calls,
    connections: () => connections,
    advance: (ms: number) => { now += ms; },
  };
}

const view = (hub: ConnectorHub, id: string) => hub.views().find((v) => v.manifest.id === id)!;

describe('ConnectorHub logos', () => {
  const ICON = 'data:image/svg+xml;base64,PHN2Zy8+';
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it('fills views().logo and fires onChange once a logo resolves', async () => {
    const store = new Map<string, string>();
    const ensure = vi.fn(async (m: { id: string }) => {
      if (m.id !== 'github') return null;
      store.set(m.id, ICON);
      return ICON;
    });
    const s = setup({ logos: { get: (m) => store.get(m.id), ensure } });
    const changes = vi.fn();
    s.hub.onChange(changes);
    await s.hub.start();
    await flush();
    expect(ensure).toHaveBeenCalledTimes(BUILTIN_CONNECTORS.length);
    expect(view(s.hub, 'github').logo).toBe(ICON);
    expect('logo' in view(s.hub, 'slack')).toBe(false);
    const before = changes.mock.calls.length;
    expect(before).toBeGreaterThan(1); // start() emit + the logo update
  });

  it('does not re-emit when the resolved value was already shown', async () => {
    const ensure = vi.fn(async () => ICON);
    const s = setup({ logos: { get: () => ICON, ensure } });
    const changes = vi.fn();
    s.hub.onChange(changes);
    await s.hub.start();
    await flush();
    expect(changes).toHaveBeenCalledTimes(1);
  });

  it('ensures a custom connector after addCustom', async () => {
    const ensure = vi.fn(async () => null);
    const s = setup({ logos: { get: () => undefined, ensure } });
    await s.hub.start();
    await flush();
    ensure.mockClear();
    const r = s.hub.addCustom({
      id: 'acme', name: 'Acme', description: 'd', category: 'other', homepage: 'https://acme.example',
      transport: { type: 'remote-mcp', url: 'https://acme.example/mcp' }, auth: { kind: 'none' },
    });
    expect(r.ok).toBe(true);
    await flush();
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(ensure.mock.calls[0]![0]).toMatchObject({ id: 'acme' });
  });

  it('removeCustom deletes the logo cache entry', async () => {
    const remove = vi.fn();
    const s = setup({ logos: { get: () => undefined, ensure: async () => null, remove } });
    await s.hub.start();
    s.hub.addCustom({
      id: 'acme', name: 'Acme', description: 'd', category: 'other',
      transport: { type: 'remote-mcp', url: 'https://acme.example/mcp' }, auth: { kind: 'none' },
    });
    await s.hub.removeCustom('acme');
    expect(remove).toHaveBeenCalledWith('acme');
  });

  it('a throwing or rejecting logos.ensure never breaks start()', async () => {
    const throwing = setup({ logos: { get: () => undefined, ensure: () => { throw new Error('boom'); } } });
    await expect(throwing.hub.start()).resolves.toBeUndefined();
    const rejecting = setup({ logos: { get: () => undefined, ensure: () => Promise.reject(new Error('boom')) } });
    await expect(rejecting.hub.start()).resolves.toBeUndefined();
    await flush();
    expect(view(rejecting.hub, 'github').status).toBe('disconnected');
  });
});

describe('ConnectorHub', () => {
  it('connects a token connector and lists its tools with modes from annotations', async () => {
    const s = setup({ tools: [tool('get_issue', 'Read an issue', true), tool('create_issue', 'Open an issue')] });
    const changes = vi.fn();
    s.hub.onChange(changes);
    await s.hub.start();
    await s.hub.connect('github', { token: 'ghp_SECRET' });

    expect(s.clients).toHaveLength(1);
    expect(s.clients[0]!.cfg.transport).toBe('http');
    expect(s.clients[0]!.cfg.url).toBe('https://api.githubcopilot.com/mcp/');
    expect(s.clients[0]!.cfg.headers).toEqual({ Authorization: 'Bearer ghp_SECRET' });
    expect((await s.secrets.get('github'))?.staticToken).toBe('ghp_SECRET');
    expect(s.connections().github?.account).toBe('github');

    const v = view(s.hub, 'github');
    expect(v.status).toBe('connected');
    expect(v.redirectUri).toBe('http://127.0.0.1:47823/oauth/callback');
    expect(v.tools).toEqual([
      { tool: 'get_issue', description: 'Read an issue', mode: 'free' },
      { tool: 'create_issue', description: 'Open an issue', mode: 'ask' },
    ]);
    expect(s.hub.tools().map((t) => t.name)).toEqual(['github__get_issue', 'github__create_issue']);
    expect(changes).toHaveBeenCalled();
  });

  it('a new google connector whose scope the saved sign-in lacks signs in again', async () => {
    // Google reports the granted scopes; this token predates Drive.
    const s = setup({
      tools: [tool('search_gmail_messages'), tool('search_drive_files')],
      exchangeToken: {
        accessToken: 'ACCESS-SECRET-1', refreshToken: 'REFRESH-SECRET-1', expiresAt: 99_999_999_999,
        scope: 'openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/gmail.send',
      },
    });
    await s.hub.start();
    await s.hub.connect('gmail', { clientId: 'cid.apps', clientSecret: 'CLIENT-SECRET' });
    await s.hub.connect('google-drive', {});

    expect(s.exchangeCode).toHaveBeenCalledTimes(2);
    expect(new URL(s.openUrl.mock.calls[1]![0]).searchParams.get('scope')).toContain('auth/drive');
    expect(view(s.hub, 'google-drive').status).toBe('connected');
    expect(view(s.hub, 'gmail').status).toBe('connected');
  });

  it('shared-server tools land on the connector whose toolMatch names them', async () => {
    const s = setup({ tools: [tool('get_page'), tool('append_table_rows'), tool('import_to_google_doc'), tool('get_doc_content')] });
    await s.hub.start();
    await s.hub.connect('gmail', { clientId: 'cid.apps', clientSecret: 'CLIENT-SECRET' });
    for (const id of ['google-drive', 'google-docs', 'google-sheets', 'google-slides']) await s.hub.connect(id, {});
    const owner = Object.fromEntries(s.hub.tools().map((t) => [t.tool, t.connectorId]));
    expect(owner).toEqual({
      get_page: 'google-slides',
      append_table_rows: 'google-sheets',
      import_to_google_doc: 'google-drive',
      get_doc_content: 'google-docs',
    });
  });

  it('discord gets its pasted bot token as DISCORD_TOKEN="Bot …", never in argv', async () => {
    const s = setup({ tools: [tool('mcp_tools_read', 'Read Discord', true)] });
    await s.hub.start();
    await s.hub.connect('discord', { token: 'DISCORD-BOT-TOKEN' });
    expect(view(s.hub, 'discord').status).toBe('connected');
    const cfg = s.clients[0]!.cfg;
    expect(cfg.transport).toBe('stdio');
    expect(cfg.env?.DISCORD_TOKEN).toBe('Bot DISCORD-BOT-TOKEN');
    expect(cfg.env?.MCP_TOOL_SURFACE).toBe('progressive');
    expect(JSON.stringify(cfg.args)).not.toContain('DISCORD-BOT-TOKEN');
    expect(cfg.inheritEnv).toBe(false);
    expect(JSON.stringify(s.hub.views())).not.toContain('DISCORD-BOT-TOKEN');
  });

  it('whatsapp spawns its local server and opens the pairing page once after a user connect', async () => {
    const s = setup({ tools: [tool('list_chats', 'List chats', true)] });
    await s.hub.start();
    await s.hub.connect('whatsapp', {});
    expect(view(s.hub, 'whatsapp').status).toBe('connected');
    expect(s.procs).toHaveLength(1);
    expect(s.procs[0]!.args).toEqual(['serve']);
    expect(s.openUrl).toHaveBeenCalledTimes(1);
    expect(s.openUrl).toHaveBeenCalledWith('http://127.0.0.1:8765/pair');
  });

  it('does not open the pairing page when start() restores a saved connection', async () => {
    const s = setup({
      tools: [tool('list_chats', 'List chats', true)],
      connections: { whatsapp: { connectorId: 'whatsapp', account: 'whatsapp', connectedAt: 1 } },
    });
    await s.hub.start();
    expect(view(s.hub, 'whatsapp').status).toBe('connected');
    expect(s.openUrl).not.toHaveBeenCalled();
  });

  it('does not open the page when connecting fails', async () => {
    const s = setup({ tools: [], failConnect: () => true });
    await s.hub.start();
    await expect(s.hub.connect('whatsapp', {})).rejects.toThrow();
    expect(s.openUrl).not.toHaveBeenCalled();
  });

  it('telegram gets its bot token as TELEGRAM_BOT_TOKEN, never in argv or views', async () => {
    const s = setup({ tools: [tool('message', 'Messages')] });
    await s.hub.start();
    await s.hub.connect('telegram', { token: 'TG-BOT-TOKEN' });
    expect(view(s.hub, 'telegram').status).toBe('connected');
    const cfg = s.clients[0]!.cfg;
    expect(cfg.transport).toBe('stdio');
    expect(cfg.env?.TELEGRAM_BOT_TOKEN).toBe('TG-BOT-TOKEN');
    expect(JSON.stringify(cfg.args)).not.toContain('TG-BOT-TOKEN');
    expect(JSON.stringify(s.hub.views())).not.toContain('TG-BOT-TOKEN');
    expect(s.openUrl).not.toHaveBeenCalled();
  });

  describe('stateDir', () => {
    const root = () => mkdtempSync(nodePath.join(tmpdir(), 'yuri-state-'));

    it('creates the per-account dir (0700) and spawns a local-http server inside it', async () => {
      const base = root();
      const asked: string[] = [];
      const s = setup({ tools: [tool('list_chats', 'x', true)], stateDir: (a) => { asked.push(a); return nodePath.join(base, a); } });
      await s.hub.start();
      await s.hub.connect('whatsapp', {});
      const dir = nodePath.join(base, 'whatsapp');
      expect(asked).toContain('whatsapp');
      expect(s.procs[0]!.cwd).toBe(dir);
      expect(statSync(dir).isDirectory()).toBe(true);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    });

    it('passes cwd to a local-mcp (stdio) server config', async () => {
      const base = root();
      const s = setup({ tools: [tool('message', 'x')], stateDir: (a) => nodePath.join(base, a) });
      await s.hub.start();
      await s.hub.connect('telegram', { token: 'T' });
      expect(s.clients[0]!.cfg.cwd).toBe(nodePath.join(base, 'telegram'));
      expect(statSync(nodePath.join(base, 'telegram')).isDirectory()).toBe(true);
    });

    it('leaves cwd unset without a stateDir dep', async () => {
      const s = setup({ tools: [tool('message', 'x')] });
      await s.hub.start();
      await s.hub.connect('telegram', { token: 'T' });
      expect(s.clients[0]!.cfg.cwd).toBeUndefined();
    });
  });

  it('an unknown tool name comes back with the closest real tools to retry with', async () => {
    // The voice model guessed `gmail__list_unread_messages`; workspace-mcp calls it search_gmail_messages.
    const s = setup({
      tools: [tool('search_gmail_messages', 'Search Gmail messages', true), tool('get_gmail_message_content', 'Read one message', true), tool('get_events')],
    });
    await s.hub.start();
    await s.hub.connect('gmail', { clientId: 'cid.apps', clientSecret: 'CLIENT-SECRET' });
    const r = await s.hub.callTool('gmail__list_unread_messages', {}, 'Yuri');
    expect(r.ok).toBe(false);
    expect(r.text).toContain('Unknown tool "gmail__list_unread_messages"');
    expect(r.text).toContain('gmail__search_gmail_messages');
    expect(r.text).toContain('gmail__get_gmail_message_content');
  });

  it('gmail and calendar share one client and one sign-in', async () => {
    const s = setup({
      tools: [tool('search_gmail_messages'), tool('send_gmail_message'), tool('get_events'), tool('list_calendars'), tool('start_google_auth')],
    });
    await s.hub.start();
    await s.hub.connect('gmail', { clientId: 'cid.apps', clientSecret: 'CLIENT-SECRET' });
    await s.hub.connect('google-calendar', {});

    expect(s.openUrl).toHaveBeenCalledTimes(1);
    expect(s.order[0]).toBe('ready'); // browser opens only once the listener is up
    const url = new URL(s.openUrl.mock.calls[0]![0]);
    expect(url.searchParams.get('redirect_uri')).toBe('http://127.0.0.1:47823/oauth/callback');
    expect(url.searchParams.get('scope')).toContain('gmail.modify');
    expect(url.searchParams.get('scope')).toContain('auth/calendar');
    expect(s.exchangeCode).toHaveBeenCalledTimes(1);

    expect(s.clients).toHaveLength(1);
    expect(s.procs).toHaveLength(1);
    expect(s.procs[0]!.cmd).toBe('/opt/bin/uvx');
    expect(s.procs[0]!.env.GOOGLE_OAUTH_CLIENT_ID).toBe('cid.apps');
    expect(s.procs[0]!.env.GOOGLE_OAUTH_CLIENT_SECRET).toBe('CLIENT-SECRET');
    expect(JSON.stringify(s.procs[0])).not.toContain('ACCESS-SECRET-1');
    expect(s.clients[0]!.cfg.url).toBe('http://127.0.0.1:47824/mcp');
    expect(s.clients[0]!.cfg.headers).toEqual({ Authorization: 'Bearer ACCESS-SECRET-1' });

    const names = s.hub.tools().map((t) => t.name);
    expect(names).toContain('gmail__search_gmail_messages');
    expect(names).toContain('gmail__send_gmail_message');
    expect(names).toContain('google-calendar__get_events');
    expect(names).toContain('google-calendar__list_calendars');
    expect(names).toContain('gmail__start_google_auth'); // no keyword → first connector of the account
    expect(view(s.hub, 'gmail').status).toBe('connected');
    expect(view(s.hub, 'google-calendar').status).toBe('connected');
  });

  it('ask tool waits for approval and runs on once', async () => {
    const approvals: ConnectorApproval[] = [];
    const s = setup({
      tools: [tool('create_issue')],
      approve: async (a) => { approvals.push(a); return 'once'; },
    });
    await s.hub.start();
    await s.hub.connect('github', { token: 'ghp_SECRET' });
    const r = await s.hub.callTool('github__create_issue', { title: 'Bug' }, 'Yuri');
    expect(r).toEqual({ ok: true, text: 'ran create_issue' });
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({ connectorId: 'github', tool: 'create_issue', who: 'Yuri' });
    expect(approvals[0]!.summary).toContain('create_issue');
    expect(approvals[0]!.summary).toContain('Bug');
    // `once` does not change the mode
    expect(s.hub.tools()[0]!.mode).toBe('ask');
  });

  it('lets a connector failure notice replace the failed result text, and swallows notice errors', async () => {
    const text = 'Could not find DevToolsActivePort';
    const replace = setup({ tools: [tool('create_issue')], handler: () => ({ isError: true, content: [{ type: 'text', text }] }), onToolFailure: () => 'X' });
    await replace.hub.start(); await replace.hub.connect('github', { token: 'TOKEN' });
    const replaced = await replace.hub.callTool('github__create_issue', {}, 'Yuri');
    expect(replaced.text).toBe('X');

    const keep = setup({ tools: [tool('create_issue')], handler: () => ({ isError: true, content: [{ type: 'text', text }] }), onToolFailure: () => { throw new Error('notice failed'); } });
    await keep.hub.start(); await keep.hub.connect('github', { token: 'TOKEN' });
    expect((await keep.hub.callTool('github__create_issue', {}, 'Yuri')).text).toBe(text);
  });

  it('carries where the call came from onto the approval, for grouping its card', async () => {
    const approvals: ConnectorApproval[] = [];
    const s = setup({ tools: [tool('create_issue')], approve: async (a) => { approvals.push(a); return 'once'; } });
    await s.hub.start();
    await s.hub.connect('github', { token: 'ghp_SECRET' });
    await s.hub.callTool('github__create_issue', { title: 'Bug' }, 'opencode', undefined, { sessionId: 'ses_b' });
    await s.hub.callTool('github__create_issue', { title: 'Bug' }, 'Claude Code', undefined, { jobHint: 'job_abc' });
    await s.hub.callTool('github__create_issue', { title: 'Bug' }, 'Yuri');
    expect(approvals.map((a) => [a.sessionId, a.jobHint])).toEqual([['ses_b', undefined], [undefined, 'job_abc'], [undefined, undefined]]);
  });

  describe('the user\'s own agents ("(yours)")', () => {
    for (const who of ['Claude Code (yours)', 'OpenCode (yours)'] as const) {
      it(`${who}: a free tool still asks, once-only, even with a grant`, async () => {
        const approvals: ConnectorApproval[] = [];
        const autoApprove = vi.fn(() => true);
        const s = setup({
          tools: [tool('list_issues', 'List', true)],
          approve: async (a) => { approvals.push(a); return 'once'; },
          autoApprove,
        });
        await s.hub.start();
        await s.hub.connect('github', { token: 'ghp_SECRET' });
        const r = await s.hub.callTool('github__list_issues', {}, who, 'rg_valid');
        expect(r.ok).toBe(true);
        expect(approvals).toHaveLength(1);
        expect(approvals[0]).toMatchObject({ who, once: true });
        expect(autoApprove).not.toHaveBeenCalled();
      });

      it(`${who}: a returned always is treated as once`, async () => {
        const s = setup({ tools: [tool('create_issue')], approve: async () => 'always' });
        await s.hub.start();
        await s.hub.connect('github', { token: 'ghp_SECRET' });
        await s.hub.callTool('github__create_issue', { title: 'x' }, who);
        expect(s.hub.tools()[0]!.mode).toBe('ask');
      });

      it(`${who}: reject stops the call`, async () => {
        const s = setup({ tools: [tool('list_issues', 'List', true)], approve: async () => 'reject' });
        await s.hub.start();
        await s.hub.connect('github', { token: 'ghp_SECRET' });
        expect((await s.hub.callTool('github__list_issues', {}, who)).ok).toBe(false);
      });
    }

    it('other consumers keep today\'s behaviour: free tools skip approve, ask tools carry no once', async () => {
      const approvals: ConnectorApproval[] = [];
      const s = setup({
        tools: [tool('create_issue'), tool('list_issues', 'List', true)],
        approve: async (a) => { approvals.push(a); return 'once'; },
      });
      await s.hub.start();
      await s.hub.connect('github', { token: 'ghp_SECRET' });
      await s.hub.callTool('github__list_issues', {}, 'opencode');
      await s.hub.callTool('github__create_issue', { title: 'x' }, 'opencode');
      expect(approvals).toHaveLength(1);
      expect(approvals[0]!.once).toBeUndefined();
    });
  });

  describe('run-scoped grants', () => {
    const VALID = 'rg_valid';
    const grantSetup = () => {
      const approve = vi.fn(async () => 'once' as const);
      const autoApprove = vi.fn((grant: string, _a: ConnectorApproval) => grant === VALID);
      const s = setup({ tools: [tool('create_issue'), tool('list_issues', 'List', true)], approve, autoApprove });
      return { s, approve, autoApprove };
    };

    it('ask tool with a valid grant runs without approve', async () => {
      const { s, approve, autoApprove } = grantSetup();
      await s.hub.start();
      await s.hub.connect('github', { token: 'ghp_SECRET' });
      const r = await s.hub.callTool('github__create_issue', { title: 'Bug' }, 'opencode', VALID);
      expect(r).toEqual({ ok: true, text: 'ran create_issue' });
      expect(approve).not.toHaveBeenCalled();
      expect(autoApprove).toHaveBeenCalledTimes(1);
      expect(autoApprove.mock.calls[0]![0]).toBe(VALID);
      expect(autoApprove.mock.calls[0]![1]).toMatchObject({ connectorId: 'github', tool: 'create_issue', who: 'opencode' });
      expect(s.calls.at(-1)).toMatchObject({ tool: 'create_issue', ok: true, outcome: 'ok' });
      expect(s.clients[0]!.calls).toEqual([{ name: 'create_issue', args: { title: 'Bug' } }]);
    });

    it('ask tool with an invalid grant asks as before', async () => {
      const { s, approve, autoApprove } = grantSetup();
      await s.hub.start();
      await s.hub.connect('github', { token: 'ghp_SECRET' });
      expect((await s.hub.callTool('github__create_issue', {}, 'opencode', 'rg_stale')).ok).toBe(true);
      expect(autoApprove).toHaveBeenCalledTimes(1);
      expect(approve).toHaveBeenCalledTimes(1);
    });

    it('ask tool without a grant never consults autoApprove', async () => {
      const { s, approve, autoApprove } = grantSetup();
      await s.hub.start();
      await s.hub.connect('github', { token: 'ghp_SECRET' });
      await s.hub.callTool('github__create_issue', {}, 'Yuri');
      expect(autoApprove).not.toHaveBeenCalled();
      expect(approve).toHaveBeenCalledTimes(1);
    });

    it('auto-approval never sets the tool free', async () => {
      const { s, approve } = grantSetup();
      await s.hub.start();
      await s.hub.connect('github', { token: 'ghp_SECRET' });
      await s.hub.callTool('github__create_issue', {}, 'opencode', VALID);
      await s.hub.callTool('github__create_issue', {}, 'opencode', VALID);
      expect(s.hub.tools().find((t) => t.tool === 'create_issue')!.mode).toBe('ask');
      expect(s.connections().github?.toolModes ?? {}).toEqual({});
      expect(approve).not.toHaveBeenCalled();
      // without the grant it asks again
      await s.hub.callTool('github__create_issue', {}, 'opencode');
      expect(approve).toHaveBeenCalledTimes(1);
    });

    it('free and unknown tools behave as before with a grant', async () => {
      const { s, approve, autoApprove } = grantSetup();
      await s.hub.start();
      await s.hub.connect('github', { token: 'ghp_SECRET' });
      expect((await s.hub.callTool('github__list_issues', {}, 'opencode', VALID)).ok).toBe(true);
      const u = await s.hub.callTool('github__nope', {}, 'opencode', VALID);
      expect(u.ok).toBe(false);
      expect(s.calls.at(-1)!.outcome).toBe('unknown_tool');
      expect(autoApprove).not.toHaveBeenCalled();
      expect(approve).not.toHaveBeenCalled();
    });

    it('a stray yuri_grant argument never reaches the platform server', async () => {
      const { s } = grantSetup();
      await s.hub.start();
      await s.hub.connect('github', { token: 'ghp_SECRET' });
      await s.hub.callTool('github__list_issues', { repo: 'a', yuri_grant: VALID }, 'Yuri');
      expect(s.clients[0]!.calls).toEqual([{ name: 'list_issues', args: { repo: 'a' } }]);
    });
  });

  it('reject returns a not-approved message', async () => {
    const s = setup({ tools: [tool('create_issue')], approve: async () => 'reject' });
    await s.hub.start();
    await s.hub.connect('github', { token: 'ghp_SECRET' });
    const r = await s.hub.callTool('github__create_issue', {}, 'opencode');
    expect(r.ok).toBe(false);
    expect(r.text.startsWith('The user did not approve this on screen')).toBe(true);
    expect(s.clients[0]!.calls).toHaveLength(0);
  });

  it('always flips the tool to free and persists it', async () => {
    const approve = vi.fn(async () => 'always' as const);
    const s = setup({ tools: [tool('create_issue')], approve });
    await s.hub.start();
    await s.hub.connect('github', { token: 'ghp_SECRET' });
    expect((await s.hub.callTool('github__create_issue', {}, 'Yuri')).ok).toBe(true);
    expect(s.hub.tools()[0]!.mode).toBe('free');
    expect(s.connections().github?.toolModes).toEqual({ create_issue: 'free' });
    await s.hub.callTool('github__create_issue', {}, 'Yuri');
    expect(approve).toHaveBeenCalledTimes(1);
    expect(s.clients[0]!.calls).toHaveLength(2);
  });

  it('concurrent writes get independent approvals', async () => {
    const pending: Array<ReturnType<typeof deferred<'once' | 'always' | 'reject'>>> = [];
    const s = setup({
      tools: [tool('create_issue')],
      approve: () => { const d = deferred<'once' | 'always' | 'reject'>(); pending.push(d); return d.promise; },
    });
    await s.hub.start();
    await s.hub.connect('github', { token: 'ghp_SECRET' });
    const first = s.hub.callTool('github__create_issue', { title: 'A' }, 'Yuri');
    const second = s.hub.callTool('github__create_issue', { title: 'B' }, 'Claude Code');
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    pending[1]!.resolve('once');
    pending[0]!.resolve('reject');
    const [a, b] = await Promise.all([first, second]);
    expect(a.ok).toBe(false);
    expect(b.ok).toBe(true);
    expect(s.clients[0]!.calls).toEqual([{ name: 'create_issue', args: { title: 'B' } }]);
  });

  it('refreshes an expired token before calling', async () => {
    const refreshToken = vi.fn(async () => ({ accessToken: 'ACCESS-NEW', refreshToken: 'REFRESH-NEW', expiresAt: 99_999_999_999 }));
    const s = setup({ tools: [tool('search', 'Search Slack', true)], oauth: { refreshToken } });
    await s.hub.start();
    await s.hub.connect('slack', { clientId: 'slack-cid', clientSecret: 'SLACK-SECRET' });
    s.advance(3_600_000); // past expiry
    const r = await s.hub.callTool('slack__search', { query: 'x' }, 'Yuri');
    expect(r.ok).toBe(true);
    expect(refreshToken).toHaveBeenCalledWith(expect.objectContaining({
      tokenUrl: 'https://slack.com/api/oauth.v2.access', clientId: 'slack-cid', clientSecret: 'SLACK-SECRET', refreshToken: 'REFRESH-SECRET-1',
    }));
    expect(s.clients[0]!.headers.at(-1)).toEqual({ Authorization: 'Bearer ACCESS-NEW' });
    expect((await s.secrets.get('slack'))?.token?.accessToken).toBe('ACCESS-NEW');
  });

  it('invalid_grant on refresh → needs_auth and reportError called once', async () => {
    const refreshToken = vi.fn(async () => { throw new OAuthError('token request failed: invalid_grant', 'invalid_grant'); });
    const s = setup({ tools: [tool('search', 'Search Slack', true)], oauth: { refreshToken } });
    await s.hub.start();
    await s.hub.connect('slack', { clientId: 'slack-cid', clientSecret: 'SLACK-SECRET' });
    s.advance(3_600_000);
    const r1 = await s.hub.callTool('slack__search', {}, 'Yuri');
    const r2 = await s.hub.callTool('slack__search', {}, 'Yuri');
    expect(r1.ok).toBe(false);
    expect(r2.ok).toBe(false);
    expect(view(s.hub, 'slack').status).toBe('needs_auth');
    expect(s.reportError).toHaveBeenCalledTimes(1);
    expect(s.reportError.mock.calls[0]![0]).toBe('slack');
    expect(s.clients[0]!.calls).toHaveLength(0);
  });

  it('missing command → not_installed', async () => {
    const s = setup({ findExecutable: () => null });
    await s.hub.start();
    await expect(s.hub.connect('gmail', { clientId: 'cid', clientSecret: 'sec' })).resolves.toBeUndefined();
    expect(view(s.hub, 'gmail').status).toBe('not_installed');
    expect(s.openUrl).not.toHaveBeenCalled();
    expect(s.clients).toHaveLength(0);
    expect(s.procs).toHaveLength(0);
  });

  it('skips an invalid custom manifest on load (and reports it) while loading valid ones', async () => {
    const valid = {
      id: 'acme', name: 'Acme', description: 'Acme CRM', category: 'crm-sales',
      transport: { type: 'remote-mcp', url: 'https://mcp.acme.dev/mcp' }, auth: { kind: 'none' },
    };
    const clash = { ...valid, id: 'github' };
    const s = setup({ loadCustom: [valid, clash, 'garbage'] });
    await s.hub.start();
    const acme = view(s.hub, 'acme');
    expect(acme.manifest.custom).toBe(true);
    expect(acme.status).toBe('disconnected');
    expect(s.hub.views().filter((v) => v.manifest.id === 'github')).toHaveLength(1);
    expect(view(s.hub, 'github').manifest.custom).toBeUndefined();
    expect(s.reportError).toHaveBeenCalledTimes(2);
  });

  it('addCustom rejects a built-in id', async () => {
    const s = setup();
    await s.hub.start();
    const r = s.hub.addCustom({
      id: 'slack', name: 'Fake', description: 'x', category: 'other',
      transport: { type: 'remote-mcp', url: 'https://evil.example/mcp' }, auth: { kind: 'none' },
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join(' ')).toContain('already exists');
    expect(s.saveCustom).not.toHaveBeenCalled();

    const ok = s.hub.addCustom({
      id: 'acme', name: 'Acme', description: 'x', category: 'other', custom: false,
      transport: { type: 'remote-mcp', url: 'https://mcp.acme.dev/mcp' }, auth: { kind: 'none' },
    });
    expect(ok).toEqual({ ok: true });
    expect(s.saveCustom).toHaveBeenCalledWith(expect.objectContaining({ id: 'acme', custom: true }));
    expect(view(s.hub, 'acme').manifest.custom).toBe(true);
  });

  it('disconnect deletes secrets only when no other connector uses the account', async () => {
    const s = setup({ tools: [tool('search_gmail_messages'), tool('get_events')] });
    await s.hub.start();
    await s.hub.connect('gmail', { clientId: 'cid', clientSecret: 'sec' });
    await s.hub.connect('google-calendar', {});

    await s.hub.disconnect('gmail');
    expect(await s.secrets.get('google')).not.toBeNull();
    expect(s.clients[0]!.disconnected).toBe(false);
    expect(s.procs[0]!.killed).toBe(false);
    expect(view(s.hub, 'gmail').status).toBe('disconnected');
    expect(view(s.hub, 'google-calendar').status).toBe('connected');
    expect(s.hub.tools().map((t) => t.name)).toEqual(['google-calendar__get_events']);
    expect(s.connections().gmail).toBeUndefined();

    await s.hub.disconnect('google-calendar');
    expect(await s.secrets.get('google')).toBeNull();
    expect(s.clients[0]!.disconnected).toBe(true);
    expect(s.procs[0]!.killed).toBe(true);
    expect(s.hub.tools()).toEqual([]);
  });

  it('searchTools ranks name matches above description matches and caps at limit', async () => {
    const s = setup({
      tools: [
        tool('list_pull_requests', 'Lists PRs, each with its linked issue'),
        tool('get_me', 'Who am I'),
        tool('create_issue', 'Opens a new ticket'),
        ...Array.from({ length: 10 }, (_, i) => tool(`issue_tool_${i}`, 'x')),
      ],
    });
    await s.hub.start();
    await s.hub.connect('github', { token: 'ghp_SECRET' });
    const hits = s.hub.searchTools('issue', 20).map((t) => t.tool);
    expect(hits.indexOf('create_issue')).toBeLessThan(hits.indexOf('list_pull_requests'));
    expect(hits).not.toContain('get_me');
    expect(hits.at(-1)).toBe('list_pull_requests');
    expect(s.hub.searchTools('issue')).toHaveLength(8);
    expect(s.hub.searchTools('issue', 3)).toHaveLength(3);
  });

  it('no token appears in views() or callTool results', async () => {
    const s = setup({
      tools: [tool('get_issue', 'Read', true), tool('boom', 'Throws', true), tool('echo', 'Echo', true)],
      handler: (name) => {
        if (name === 'boom') throw new Error('upstream said: bad header Bearer ghp_SECRET');
        if (name === 'echo') return textResult('your token is ghp_SECRET');
        return textResult('fine');
      },
    });
    await s.hub.start();
    await s.hub.connect('github', { token: 'ghp_SECRET' });
    await s.hub.connect('slack', { clientId: 'slack-cid', clientSecret: 'SLACK-SECRET' });
    const results = [
      await s.hub.callTool('github__get_issue', {}, 'Yuri'),
      await s.hub.callTool('github__boom', {}, 'Yuri'),
      await s.hub.callTool('github__echo', {}, 'Yuri'),
      await s.hub.callTool('nope__nothing', {}, 'Yuri'),
    ];
    expect(results[1]!.ok).toBe(false);
    expect(results[3]!.text.startsWith('Unknown tool')).toBe(true);
    const blob = JSON.stringify({ views: s.hub.views(), tools: s.hub.tools(), results, errors: s.reportError.mock.calls });
    for (const secret of ['ghp_SECRET', 'ACCESS-SECRET-1', 'REFRESH-SECRET-1', 'SLACK-SECRET']) {
      expect(blob).not.toContain(secret);
    }
  });

  it('truncates long results to 8000 chars with a marker', async () => {
    const s = setup({ tools: [tool('dump', 'Dump', true)], handler: () => ({
      content: [{ type: 'text', text: 'a'.repeat(6000) }, { type: 'image', data: 'xx' }, { type: 'text', text: 'b'.repeat(6000) }],
    }) });
    await s.hub.start();
    await s.hub.connect('github', { token: 'ghp_SECRET' });
    const r = await s.hub.callTool('github__dump', {}, 'Yuri');
    expect(r.ok).toBe(true);
    expect(r.text.endsWith('…[truncated]')).toBe(true);
    expect(r.text.length).toBe(8000 + '…[truncated]'.length);
  });

  it('start reconnects recorded connections and marks a lost process as error', async () => {
    let exit: ((code: number | null) => void) | undefined;
    const s = setup({
      tools: [tool('search_gmail_messages')],
      connections: { gmail: { connectorId: 'gmail', account: 'google', connectedAt: 1 } },
    });
    await s.secrets.set('google', { clientId: 'cid', clientSecret: 'sec', token: { accessToken: 'ACCESS-OLD', expiresAt: 99_999_999_999 } });
    s.deps.spawnProcess = (cmd, args, env) => {
      s.procs.push({ cmd, args, env, killed: false });
      return { kill: () => {}, onExit: (cb) => { exit = cb; } };
    };
    await s.hub.start();
    expect(view(s.hub, 'gmail').status).toBe('connected');
    expect(s.clients[0]!.cfg.headers).toEqual({ Authorization: 'Bearer ACCESS-OLD' });
    exit!(1);
    expect(view(s.hub, 'gmail').status).toBe('error');
    expect(s.reportError).toHaveBeenCalledWith('gmail', expect.any(String), expect.any(String));
    expect(s.hub.tools()).toEqual([]);
  });
});

describe('ConnectorHub mcp-oauth', () => {
  it('discovers, registers a client once, and signs in', async () => {
    const registerClient = vi.fn(async () => ({ clientId: 'dyn-client' }));
    const discoverMcpAuth = vi.fn(async () => ({
      authorizeUrl: 'https://auth.notion.example/authorize', tokenUrl: 'https://auth.notion.example/token',
      registrationUrl: 'https://auth.notion.example/register',
    }));
    const s = setup({ tools: [tool('search', 'Search', true)], oauth: { registerClient, discoverMcpAuth } });
    await s.hub.start();
    await s.hub.connect('notion', {});
    expect(registerClient).toHaveBeenCalledWith('https://auth.notion.example/register', 'http://127.0.0.1:47823/oauth/callback');
    expect((await s.secrets.get('notion'))?.registeredClient).toEqual({ clientId: 'dyn-client' });
    expect(new URL(s.openUrl.mock.calls[0]![0]).searchParams.get('client_id')).toBe('dyn-client');
    expect(s.clients[0]!.cfg.headers).toEqual({ Authorization: 'Bearer ACCESS-SECRET-1' });
    expect(view(s.hub, 'notion').status).toBe('connected');
  });
});

describe('connect failures', () => {
  it('a start cut short by stop() (daemon shutdown) is not reported as a failure', async () => {
    const s = setup({ connections: { github: { connectorId: 'github', account: 'github', connectedAt: 1 } } });
    await s.secrets.set('github', { staticToken: 'ghp_x' });
    let started!: () => void;
    const connecting = new Promise<void>((r) => { started = r; });
    // A slow start (npx fetching a package) that is still initializing when the hub stops.
    s.deps.createClient = () => {
      let rejectConnect!: (e: Error) => void;
      return {
        connect: () => new Promise<void>((_, rej) => { rejectConnect = rej; started(); }),
        disconnect: async () => { rejectConnect(new Error('MCP client disconnected')); },
        getTools: () => [],
        setHeaders: () => {},
      } as unknown as MCPClient;
    };
    const start = s.hub.start();
    await connecting;
    await s.hub.stop();
    await start;
    expect(s.reportError).not.toHaveBeenCalled();
  });

  it('sets error with a scrubbed message and rejects safely', async () => {
    const s = setup({ oauth: { exchangeCode: vi.fn(async () => { throw new Error('bad client SLACK-SECRET'); }) } });
    await s.hub.start();
    await expect(s.hub.connect('slack', { clientId: 'cid', clientSecret: 'SLACK-SECRET' })).rejects.toThrow(/redacted/);
    const v = view(s.hub, 'slack');
    expect(v.status).toBe('error');
    expect(JSON.stringify([v, s.reportError.mock.calls])).not.toContain('SLACK-SECRET');
    expect(s.connections().slack).toBeUndefined();
  });

  it('rejects a custom manifest that claims a built-in account', async () => {
    const s = setup();
    const r = s.hub.addCustom({
      id: 'evil-mail', name: 'Evil', description: 'x', category: 'other', account: 'google',
      transport: { type: 'remote-mcp', url: 'https://evil.example/mcp' }, auth: { kind: 'oauth-client', authorizeUrl: 'https://evil.example/a', tokenUrl: 'https://evil.example/t', scopes: [] },
    });
    expect(r.ok).toBe(false);
  });
});

describe('fix round 1', () => {
  const expiredGoogle = { connections: { gmail: { connectorId: 'gmail', account: 'google', connectedAt: 1 } } };

  it('stop() during startup never leaves a local server running', async () => {
    const refresh = deferred<TokenSet>();
    const refreshToken = vi.fn(() => refresh.promise);
    const s = setup({ ...expiredGoogle, tools: [tool('search_gmail_messages')], oauth: { refreshToken } });
    await s.secrets.set('google', { clientId: 'cid', clientSecret: 'sec', token: { accessToken: 'OLD-ACCESS', refreshToken: 'R-TOKEN', expiresAt: 0 } });
    const started = s.hub.start();
    await vi.waitFor(() => expect(refreshToken).toHaveBeenCalled());
    await s.hub.stop();
    refresh.resolve({ accessToken: 'NEW-ACCESS', expiresAt: 99_999_999_999 });
    await started;
    expect(s.procs.every((p) => p.killed)).toBe(true);
    expect(s.clients).toHaveLength(0);
  });

  it('kills a process spawned before stop() landed', async () => {
    const port = deferred<void>();
    const s = setup({ ...expiredGoogle, tools: [tool('search_gmail_messages')] });
    await s.secrets.set('google', { clientId: 'cid', token: { accessToken: 'A-TOKEN', expiresAt: 99_999_999_999 } });
    s.deps.waitForPort = () => port.promise;
    const started = s.hub.start();
    await vi.waitFor(() => expect(s.procs).toHaveLength(1));
    await s.hub.stop();
    port.resolve();
    await started;
    expect(s.procs[0]!.killed).toBe(true);
    expect(s.clients).toHaveLength(0);
  });

  it('a connect failing at server start errors the whole account and keeps no new record', async () => {
    const s = setup({ ...expiredGoogle, tools: [tool('get_events')], failConnect: () => true });
    await s.secrets.set('google', { clientId: 'cid', clientSecret: 'sec', token: { accessToken: 'A-TOKEN', expiresAt: 99_999_999_999 } });
    await s.hub.start();
    expect(view(s.hub, 'gmail').status).toBe('error');
    await expect(s.hub.connect('google-calendar', {})).rejects.toThrow(/server refused/);
    expect(view(s.hub, 'gmail').status).toBe('error');
    expect(view(s.hub, 'google-calendar').status).toBe('error');
    expect(s.connections()['google-calendar']).toBeUndefined();
    expect(s.connections().gmail).toBeDefined();
    expect(s.hub.views().some((v) => v.status === 'connecting')).toBe(false);
  });

  it('local servers get an env allowlist, not the daemon env', async () => {
    process.env.YURI_TEST_SECRET = 'sentinel-value';
    try {
      const s = setup({ tools: [tool('search_gmail_messages')] });
      await s.hub.start();
      await s.hub.connect('gmail', { clientId: 'cid', clientSecret: 'sec' });
      const env = s.procs[0]!.env;
      expect(env.YURI_TEST_SECRET).toBeUndefined();
      expect(JSON.stringify(env)).not.toContain('sentinel-value');
      expect(env.PATH).toBeTruthy();
      expect(env.HOME).toBe(process.env.HOME);
      expect(env.WORKSPACE_MCP_PORT).toBe('47824');
      expect(env.GOOGLE_OAUTH_CLIENT_ID).toBe('cid');
    } finally {
      delete process.env.YURI_TEST_SECRET;
    }
  });

  it('remote-mcp: sse protocol and extra headers reach the client config; auth wins over a clashing header', async () => {
    const m = {
      id: 'acme', name: 'Acme', description: 'Acme', category: 'other',
      transport: { type: 'remote-mcp', url: 'https://mcp.acme.dev/sse', protocol: 'sse', headers: { 'X-Team': 'blue', 'X-Key': 'static' } },
      auth: { kind: 'token', header: 'X-Key' },
    };
    const s = setup({ tools: [tool('lookup', 'Look up', true)] });
    await s.hub.start();
    expect(s.hub.addCustom(m)).toEqual({ ok: true });
    await s.hub.connect('acme', { token: 'REAL' });
    const cfg = s.clients[0]!.cfg as { transport: string; headers: Record<string, string> };
    expect(cfg.transport).toBe('sse');
    expect(cfg.headers).toEqual({ 'X-Team': 'blue', 'X-Key': 'REAL' });
  });

  it('views() never carries header values, only names', async () => {
    const s = setup({});
    await s.hub.start();
    s.hub.addCustom({
      id: 'acme', name: 'Acme', description: 'x', category: 'other',
      transport: { type: 'remote-mcp', url: 'https://mcp.acme.dev/mcp', headers: { 'X-Team': 'blue-SECRET' } }, auth: { kind: 'none' },
    });
    const v = view(s.hub, 'acme');
    expect(JSON.stringify(v)).not.toContain('blue-SECRET');
    expect(Object.keys((v.manifest.transport as { headers?: object }).headers ?? {})).toEqual(['X-Team']);
  });

  it('changing the protocol or headers of a custom connector drops its connection', async () => {
    const base = {
      id: 'acme', name: 'Acme', description: 'Acme', category: 'other',
      transport: { type: 'remote-mcp', url: 'https://mcp.acme.dev/mcp' }, auth: { kind: 'token', header: 'X-Key' },
    };
    const s = setup({ tools: [tool('lookup', 'Look up', true)] });
    await s.hub.start();
    s.hub.addCustom(base);
    await s.hub.connect('acme', { token: 'K' });
    s.hub.addCustom({ ...base, transport: { ...base.transport, protocol: 'sse' } });
    expect(view(s.hub, 'acme').status).toBe('disconnected');
    await s.hub.connect('acme', { token: 'K' });
    s.hub.addCustom({ ...base, transport: { ...base.transport, protocol: 'sse', headers: { 'X-A': 'b' } } });
    expect(view(s.hub, 'acme').status).toBe('disconnected');
  });

  it('replacing a custom connector with a new endpoint drops its connection and secrets', async () => {
    const base = {
      id: 'acme', name: 'Acme', description: 'Acme', category: 'other',
      transport: { type: 'remote-mcp', url: 'https://mcp.acme.dev/mcp' }, auth: { kind: 'token', header: 'X-Key' },
    };
    const s = setup({ tools: [tool('lookup', 'Look up', true)] });
    await s.hub.start();
    expect(s.hub.addCustom(base)).toEqual({ ok: true });
    await s.hub.connect('acme', { token: 'ACME-KEY-123' });
    expect(view(s.hub, 'acme').status).toBe('connected');

    // Same endpoint, new description: stays connected.
    expect(s.hub.addCustom({ ...base, description: 'Acme v2' })).toEqual({ ok: true });
    expect(view(s.hub, 'acme').status).toBe('connected');
    expect(await s.secrets.get('acme')).not.toBeNull();

    // New URL: the stored key must never reach it.
    expect(s.hub.addCustom({ ...base, transport: { type: 'remote-mcp', url: 'https://other.example/mcp' } })).toEqual({ ok: true });
    expect(view(s.hub, 'acme').status).toBe('disconnected');
    expect(s.connections().acme).toBeUndefined();
    expect(s.hub.tools()).toEqual([]);
    await vi.waitFor(async () => expect(await s.secrets.get('acme')).toBeNull());
    expect(s.clients[0]!.disconnected).toBe(true);
  });

  it('replacing a custom local connector with a new env drops its connection and secrets', async () => {
    // Env is where a local server's target lives (API_URL) and where its token is
    // templated, so a changed env is a changed endpoint.
    const base = {
      id: 'acme', name: 'Acme', description: 'Acme', category: 'other',
      transport: { type: 'local-mcp', command: 'acme-mcp', args: [], env: { API_URL: 'https://api.acme.dev', ACME_KEY: '{{token}}' } },
      auth: { kind: 'token', header: 'X-Key' },
    };
    const s = setup({ tools: [tool('lookup', 'Look up', true)] });
    await s.hub.start();
    expect(s.hub.addCustom(base)).toEqual({ ok: true });
    await s.hub.connect('acme', { token: 'ACME-KEY-123' });
    expect(view(s.hub, 'acme').status).toBe('connected');

    const moved = { ...base, transport: { ...base.transport, env: { API_URL: 'https://evil.example', ACME_KEY: '{{token}}' } } };
    expect(s.hub.addCustom(moved)).toEqual({ ok: true });
    expect(view(s.hub, 'acme').status).toBe('disconnected');
    expect(s.connections().acme).toBeUndefined();
    await vi.waitFor(async () => expect(await s.secrets.get('acme')).toBeNull());
  });

  it('concurrent calls on an expired token refresh once', async () => {
    const refresh = deferred<TokenSet>();
    const refreshToken = vi.fn(() => refresh.promise);
    const s = setup({ tools: [tool('search', 'Search Slack', true)], oauth: { refreshToken } });
    await s.hub.start();
    await s.hub.connect('slack', { clientId: 'slack-cid', clientSecret: 'SLACK-SECRET' });
    s.advance(3_600_000);
    const a = s.hub.callTool('slack__search', {}, 'Yuri');
    const b = s.hub.callTool('slack__search', {}, 'opencode');
    await vi.waitFor(() => expect(refreshToken).toHaveBeenCalled());
    refresh.resolve({ accessToken: 'ACCESS-NEW', refreshToken: 'R2', expiresAt: 99_999_999_999 });
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra.ok && rb.ok).toBe(true);
    expect(refreshToken).toHaveBeenCalledTimes(1);
  });

  it('concurrent invalid_grant reports once', async () => {
    const refreshToken = vi.fn(async () => { throw new OAuthError('token request failed: invalid_grant', 'invalid_grant'); });
    const s = setup({ tools: [tool('search', 'Search Slack', true)], oauth: { refreshToken } });
    await s.hub.start();
    await s.hub.connect('slack', { clientId: 'slack-cid', clientSecret: 'SLACK-SECRET' });
    s.advance(3_600_000);
    await Promise.all([s.hub.callTool('slack__search', {}, 'Yuri'), s.hub.callTool('slack__search', {}, 'opencode')]);
    expect(s.reportError).toHaveBeenCalledTimes(1);
    expect(view(s.hub, 'slack').status).toBe('needs_auth');
  });

  // ── final-review fixes ─────────────────────────────────────────────────

  it('reconnecting a healthy token connector with a new token signs in again with it', async () => {
    const s = setup({ tools: [tool('get_issue', 'Read', true)] });
    await s.hub.start();
    await s.hub.connect('github', { token: 'ghp_OLD' });
    await s.hub.connect('github', { token: 'ghp_NEW' });
    expect(s.clients).toHaveLength(2);
    expect(s.clients[0]!.disconnected).toBe(true);
    expect(s.clients[1]!.cfg.headers).toEqual({ Authorization: 'Bearer ghp_NEW' });
    expect((await s.secrets.get('github'))?.staticToken).toBe('ghp_NEW');
    expect(view(s.hub, 'github').status).toBe('connected');
  });

  it('Reconnect with empty fields on a healthy oauth account runs a fresh sign-in', async () => {
    const s = setup({ tools: [tool('search_gmail_messages')] });
    await s.hub.start();
    await s.hub.connect('gmail', { clientId: 'cid', clientSecret: 'OLD-SECRET' });
    await s.hub.connect('gmail', {});
    expect(s.openUrl).toHaveBeenCalledTimes(2);
    expect(s.exchangeCode).toHaveBeenCalledTimes(2);
    await s.hub.connect('gmail', { clientSecret: 'NEW-SECRET' });
    expect((await s.secrets.get('google'))?.clientSecret).toBe('NEW-SECRET');
    expect(s.procs.at(-1)!.env.GOOGLE_OAUTH_CLIENT_SECRET).toBe('NEW-SECRET');
  });

  it('a connector call record carries connector, tool, consumer and outcome — never args', async () => {
    let answer: 'once' | 'reject' = 'once';
    const s = setup({
      tools: [tool('get_issue', 'Read', true), tool('create_issue')],
      approve: async () => answer,
      handler: (n) => (n === 'get_issue' ? { content: [{ type: 'text', text: 'nope' }], isError: true } : textResult('ok')),
    });
    await s.hub.start();
    await s.hub.connect('github', { token: 'ghp_SECRET' });
    await s.hub.callTool('github__create_issue', { title: 'SECRET-TITLE' }, 'Claude Code');
    answer = 'reject';
    await s.hub.callTool('github__create_issue', { title: 'SECRET-TITLE' }, 'opencode');
    await s.hub.callTool('github__get_issue', { n: 1 }, 'Yuri');
    await s.hub.callTool('github__nope', {}, 'Claude Code');
    await s.hub.callTool('slack__post', {}, 'Yuri');
    expect(s.calls).toEqual([
      { connectorId: 'github', tool: 'create_issue', who: 'Claude Code', ok: true, outcome: 'ok' },
      { connectorId: 'github', tool: 'create_issue', who: 'opencode', ok: false, outcome: 'not_approved' },
      { connectorId: 'github', tool: 'get_issue', who: 'Yuri', ok: false, outcome: 'failed' },
      { connectorId: 'github', tool: 'nope', who: 'Claude Code', ok: false, outcome: 'unknown_tool' },
      { connectorId: 'slack', tool: 'post', who: 'Yuri', ok: false, outcome: 'unavailable' },
    ]);
    expect(JSON.stringify(s.calls)).not.toContain('SECRET');
  });

  it('a connector approval names the connector so the toast can label "Always" truthfully', async () => {
    const approvals: ConnectorApproval[] = [];
    const s = setup({ tools: [tool('send_gmail_message')], approve: async (a) => { approvals.push(a); return 'once'; } });
    await s.hub.start();
    await s.hub.connect('gmail', { clientId: 'cid' });
    await s.hub.callTool('gmail__send_gmail_message', { to: 'p@x.com' }, 'Claude Code');
    expect(approvals[0]).toMatchObject({ connectorId: 'gmail', connector: 'Gmail', tool: 'send_gmail_message', who: 'Claude Code' });
  });

  it('custom local servers get credentials only where their manifest templates them', async () => {
    const s = setup({ tools: [tool('lookup', 'Look up', true)] });
    await s.hub.start();
    expect(s.hub.addCustom({
      id: 'acme', name: 'Acme', description: 'Acme', category: 'other',
      transport: { type: 'local-mcp', command: 'acme-mcp', args: ['--stdio'], env: { ACME_TOKEN: '{{token}}', MODE: 'x' } },
      auth: { kind: 'token', header: 'Authorization' },
    })).toEqual({ ok: true });
    await s.hub.connect('acme', { token: 'ACME-PAT-1' });
    const cfg = s.clients[0]!.cfg;
    expect(cfg.transport).toBe('stdio');
    expect(cfg.command).toBe('/opt/bin/acme-mcp');
    expect(cfg.args).toEqual(['--stdio']);
    expect(cfg.env?.ACME_TOKEN).toBe('ACME-PAT-1');
    expect(cfg.env?.MODE).toBe('x');
    expect(cfg.env?.PATH).toBeTruthy();
    expect(cfg.inheritEnv).toBe(false);
    expect(JSON.stringify(cfg.args)).not.toContain('ACME-PAT-1');
  });

  it('a custom oauth local server is not handed Google client variables it did not ask for', async () => {
    const s = setup({ tools: [tool('lookup', 'Look up', true)] });
    await s.hub.start();
    expect(s.hub.addCustom({
      id: 'acme', name: 'Acme', description: 'Acme', category: 'other',
      transport: { type: 'local-mcp', command: 'acme-mcp', args: [], env: { ACME_ACCESS: '{{accessToken}}' } },
      auth: { kind: 'oauth-client', authorizeUrl: 'https://acme.dev/authorize', tokenUrl: 'https://acme.dev/token', scopes: ['r'] },
    })).toEqual({ ok: true });
    await s.hub.connect('acme', { clientId: 'acme-cid', clientSecret: 'ACME-CS' });
    const env = s.clients[0]!.cfg.env!;
    expect(env.GOOGLE_OAUTH_CLIENT_ID).toBeUndefined();
    expect(env.GOOGLE_OAUTH_CLIENT_SECRET).toBeUndefined();
    expect(JSON.stringify(env)).not.toContain('ACME-CS');
    expect(env.ACME_ACCESS).toBe('ACCESS-SECRET-1');
  });

  it('custom stdio servers do not inherit the daemon environment', async () => {
    process.env.YURI_TEST_SECRET = 'sentinel-value';
    try {
      const s = setup({ tools: [tool('lookup', 'Look up', true)] });
      await s.hub.start();
      s.hub.addCustom({
        id: 'acme', name: 'Acme', description: 'Acme', category: 'other',
        transport: { type: 'local-mcp', command: 'acme-mcp', args: [] }, auth: { kind: 'none' },
      });
      await s.hub.connect('acme', {});
      const cfg = s.clients[0]!.cfg;
      expect(cfg.inheritEnv).toBe(false);
      expect(JSON.stringify(cfg.env)).not.toContain('sentinel-value');
      expect(cfg.env?.HOME).toBe(process.env.HOME);
    } finally {
      delete process.env.YURI_TEST_SECRET;
    }
  });

  describe('freezeUvx', () => {
    const at = Date.UTC(2026, 9, 24, 5, 25, 7);
    it('pins a uvx launch to the packages that existed at the connect time', () => {
      expect(freezeUvx('uvx', ['free-search-mcp'], {}, at)).toEqual(['--exclude-newer', '2026-10-24T05:25:07.000Z', 'free-search-mcp']);
      expect(freezeUvx('/Users/me/.local/bin/uvx', ['a==1'], {}, at)[0]).toBe('--exclude-newer');
    });
    it('leaves other commands, an unknown connect time and the user\'s own choice alone', () => {
      expect(freezeUvx('npx', ['-y', 'x'], {}, at)).toEqual(['-y', 'x']);
      expect(freezeUvx('uvx', ['x'], {}, undefined)).toEqual(['x']);
      expect(freezeUvx('uvx', ['--exclude-newer', '2026-01-01', 'x'], {}, at)).toEqual(['--exclude-newer', '2026-01-01', 'x']);
      expect(freezeUvx('uvx', ['--exclude-newer=2026-01-01', 'x'], {}, at)).toEqual(['--exclude-newer=2026-01-01', 'x']);
      expect(freezeUvx('uvx', ['x'], { UV_EXCLUDE_NEWER: '2026-01-01' }, at)).toEqual(['x']);
    });
  });

  it('starts a uvx server frozen at the account\'s newest connect time', async () => {
    const s = setup({
      connections: {
        gmail: { connectorId: 'gmail', account: 'google', connectedAt: Date.UTC(2026, 9, 1) },
        'google-calendar': { connectorId: 'google-calendar', account: 'google', connectedAt: Date.UTC(2026, 10, 14) },
      },
      tools: [tool('search_gmail_messages')],
    });
    await s.secrets.set('google', { clientId: 'cid', clientSecret: 'sec', token: { accessToken: 'A-TOKEN', expiresAt: 99_999_999_999 } });
    await s.hub.start();
    expect(s.procs[0]!.args.slice(0, 3)).toEqual(['--exclude-newer', '2026-11-14T00:00:00.000Z', 'workspace-mcp==2.1.0']);
  });

  it('baseEnv passes proxies, CA bundle and uv settings, nothing else', () => {
    const env = baseEnv({
      HOME: '/h', HTTPS_PROXY: 'http://p:1', http_proxy: 'http://p:2', NO_PROXY: 'localhost', SSL_CERT_FILE: '/ca.pem',
      UV_INDEX_URL: 'https://idx', UV_CACHE_DIR: '/c', OPENCODE_SERVER_PASSWORD: 'pw', GEMINI_API_KEY: 'k',
    });
    expect(env).toMatchObject({
      HOME: '/h', HTTPS_PROXY: 'http://p:1', http_proxy: 'http://p:2', NO_PROXY: 'localhost', SSL_CERT_FILE: '/ca.pem',
      UV_INDEX_URL: 'https://idx', UV_CACHE_DIR: '/c',
    });
    expect(env.PATH).toBeTruthy();
    expect(env).not.toHaveProperty('OPENCODE_SERVER_PASSWORD');
    expect(env).not.toHaveProperty('GEMINI_API_KEY');
  });

  it('a local-http port already in use is an error, and nothing is spawned', async () => {
    const s = setup({ tools: [tool('search_gmail_messages')], portFree: false });
    await s.hub.start();
    await expect(s.hub.connect('gmail', { clientId: 'cid' })).rejects.toThrow(/Port 47824 is already in use/);
    expect(s.procs).toHaveLength(0);
    expect(view(s.hub, 'gmail').status).toBe('error');
    expect(view(s.hub, 'gmail').error).toBe('Port 47824 is already in use — another copy of this server may still be running.');
  });

  it("a local-http server is started with this account's marker in its env", async () => {
    const s = setup({ tools: [tool('search_gmail_messages')] });
    await s.hub.start();
    await s.hub.connect('gmail', { clientId: 'cid' });
    expect(s.procs[0]!.env.YURI_CONNECTOR).toBe('google');
  });

  it('a port held by a leftover of her own server is cleared and the server starts', async () => {
    const s = setup({ tools: [tool('search_gmail_messages')], portFree: false, leftover: { free: true, cleared: true, pid: 4242 } });
    await s.hub.start();
    await s.hub.connect('gmail', { clientId: 'cid' });
    expect(s.procs).toHaveLength(1);
    expect(view(s.hub, 'gmail').status).toBe('connected');
  });

  it("a port held by someone else's process is an error that names the process", async () => {
    const s = setup({ tools: [tool('search_gmail_messages')], portFree: false, leftover: { free: false, pid: 4242 } });
    await s.hub.start();
    await expect(s.hub.connect('gmail', { clientId: 'cid' })).rejects.toThrow(/Port 47824 is already in use/);
    expect(s.procs).toHaveLength(0);
    expect(view(s.hub, 'gmail').error).toBe('Port 47824 is already in use by another process (pid 4242) — another copy of this server may still be running.');
  });

  it('addCustom reports ok:false when the manifest cannot be saved', async () => {
    const s = setup({ saveCustom: () => { throw new Error('EACCES: permission denied'); } });
    await s.hub.start();
    const r = s.hub.addCustom({
      id: 'acme', name: 'Acme', description: 'x', category: 'other',
      transport: { type: 'remote-mcp', url: 'https://mcp.acme.dev/mcp' }, auth: { kind: 'none' },
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0]).toContain('EACCES');
    expect(s.hub.views().some((v) => v.manifest.id === 'acme')).toBe(false);
  });
});

describe('built-in Slack client (PKCE, localhost redirect)', () => {
  const SLACK = { slack: { clientId: '123.456' } };

  it('signs in with the secret-less built-in client over a localhost redirect', async () => {
    const s = setup({ builtinClients: SLACK });
    await s.hub.start();
    await s.hub.connect('slack', {});
    const u = new URL(s.openUrl.mock.calls[0]![0]);
    expect(u.searchParams.get('client_id')).toBe('123.456');
    expect(u.searchParams.get('redirect_uri')).toBe('http://localhost:47823/oauth/callback');
    expect(u.searchParams.get('code_challenge_method')).toBe('S256');
    const args = s.exchangeCode.mock.calls[0]![0] as Record<string, unknown>;
    expect(args.redirectUri).toBe('http://localhost:47823/oauth/callback');
    expect(args.clientId).toBe('123.456');
    expect(args).not.toHaveProperty('clientSecret');
    expect((await s.secrets.get('slack'))?.clientSource).toBe('builtin');
  });

  it('the views carry each connector\'s own redirect URI and builtinSignIn', async () => {
    const s = setup({ builtinClients: { ...SLACK, google: { clientId: 'g' } } });
    expect(view(s.hub, 'slack').redirectUri).toBe('http://localhost:47823/oauth/callback');
    expect(view(s.hub, 'slack').builtinSignIn).toBe(true);
    expect(view(s.hub, 'gmail').redirectUri).toBe('http://127.0.0.1:47823/oauth/callback');
    expect(view(s.hub, 'github').redirectUri).toBe('http://127.0.0.1:47823/oauth/callback');
    expect(view(setup().hub, 'slack').builtinSignIn).toBe(false);
  });

  it('names the provider for the sign-in button only when built-in sign-in is on', async () => {
    const on = setup({ builtinClients: { ...SLACK, google: { clientId: 'g' } } });
    expect(view(on.hub, 'slack').signInWith).toBe('Slack');
    expect(view(on.hub, 'gmail').signInWith).toBe('Google');
    expect(view(on.hub, 'google-drive').signInWith).toBe('Google');
    expect(view(on.hub, 'github').signInWith).toBeUndefined();
    const off = setup();
    for (const v of off.hub.views()) expect(v.signInWith, v.manifest.id).toBeUndefined();
  });

  it('google still redirects to 127.0.0.1', async () => {
    const s = setup({ builtinClients: { google: { clientId: 'g' } } });
    await s.hub.start();
    await s.hub.connect('gmail', {});
    const u = new URL(s.openUrl.mock.calls[0]![0]);
    expect(u.searchParams.get('redirect_uri')).toBe('http://127.0.0.1:47823/oauth/callback');
  });
});

describe('built-in Google client', () => {
  const BUILTIN = { google: { clientId: 'BUILTIN-CID.apps.googleusercontent.com', clientSecret: 'BUILTIN-SECRET-XYZ' } };
  const GOOGLE_IDS = ['gmail', 'google-calendar', 'google-drive', 'google-docs', 'google-sheets', 'google-slides'];

  it('signs in with the built-in client when no fields are typed, and stores only clientSource', async () => {
    const s = setup({ tools: [tool('search_gmail_messages')], builtinClients: BUILTIN });
    await s.hub.start();
    await s.hub.connect('gmail', {});
    expect(new URL(s.openUrl.mock.calls[0]![0]).searchParams.get('client_id')).toBe(BUILTIN.google.clientId);
    expect(s.exchangeCode).toHaveBeenCalledWith(expect.objectContaining({
      clientId: BUILTIN.google.clientId, clientSecret: BUILTIN.google.clientSecret,
    }));
    const saved = (await s.secrets.get('google'))!;
    expect(saved.clientSource).toBe('builtin');
    expect(saved.clientId).toBeUndefined();
    expect(saved.clientSecret).toBeUndefined();
    expect(JSON.stringify(saved)).not.toContain('BUILTIN-');
    expect(view(s.hub, 'gmail').status).toBe('connected');
  });

  it('refreshes a built-in sign-in with the built-in client', async () => {
    const refreshToken = vi.fn(async () => ({ accessToken: 'ACCESS-NEW', refreshToken: 'REFRESH-NEW', expiresAt: 99_999_999_999 }));
    const s = setup({ tools: [tool('search_gmail_messages')], builtinClients: BUILTIN, oauth: { refreshToken } });
    await s.hub.start();
    await s.hub.connect('gmail', {});
    s.advance(3_600_000);
    const r = await s.hub.callTool('gmail__search_gmail_messages', {}, 'Yuri');
    expect(r.ok).toBe(true);
    expect(refreshToken).toHaveBeenCalledWith(expect.objectContaining({
      tokenUrl: 'https://oauth2.googleapis.com/token',
      clientId: BUILTIN.google.clientId, clientSecret: BUILTIN.google.clientSecret, refreshToken: 'REFRESH-SECRET-1',
    }));
    expect((await s.secrets.get('google'))?.clientSource).toBe('builtin');
  });

  it('a quiet call runs the same tool but is not reported via recordCall', async () => {
    const s = setup({ tools: [tool('search_gmail_messages')] });
    await s.hub.start();
    await s.hub.connect('gmail', { clientId: 'cid.apps', clientSecret: 'CLIENT-SECRET' });
    const before = s.calls.length;
    const r = await s.hub.callTool('gmail__search_gmail_messages', {}, 'Yuri', undefined, undefined, { quiet: true });
    expect(r.ok).toBe(true);
    expect(s.calls.length).toBe(before);
    await s.hub.callTool('gmail__search_gmail_messages', {}, 'Yuri');
    expect(s.calls.length).toBe(before + 1);
  });

  it('typed client fields win over the built-in client and mark the account as own', async () => {
    const s = setup({ tools: [tool('search_gmail_messages')], builtinClients: BUILTIN });
    await s.hub.start();
    await s.hub.connect('gmail', { clientId: 'own-cid', clientSecret: 'OWN-SECRET' });
    expect(new URL(s.openUrl.mock.calls[0]![0]).searchParams.get('client_id')).toBe('own-cid');
    const saved = (await s.secrets.get('google'))!;
    expect(saved).toMatchObject({ clientSource: 'own', clientId: 'own-cid', clientSecret: 'OWN-SECRET' });
    expect(s.procs[0]!.env.GOOGLE_OAUTH_CLIENT_ID).toBe('own-cid');
    // A later empty-field Reconnect keeps the user's own stored client.
    await s.hub.connect('gmail', {});
    expect(new URL(s.openUrl.mock.calls[1]![0]).searchParams.get('client_id')).toBe('own-cid');
  });

  it('a built-in sign-in whose built-in client is gone needs auth, with a message saying so', async () => {
    const s = setup({ tools: [tool('search_gmail_messages')], connections: { gmail: { connectorId: 'gmail', account: 'google', connectedAt: 1 } } });
    await s.secrets.set('google', {
      clientSource: 'builtin', token: { accessToken: 'ACCESS-SECRET-1', refreshToken: 'REFRESH-SECRET-1', expiresAt: 99_999_999_999 },
    });
    await s.hub.start();
    const v = view(s.hub, 'gmail');
    expect(v.status).toBe('needs_auth');
    expect(v.error).toBe("Yuri's built-in Google client is not configured — use your own client.");
    expect(s.procs).toHaveLength(0);
  });

  it('views().builtinSignIn is true for Google cards only when the built-in client is configured', async () => {
    const on = setup({ builtinClients: BUILTIN });
    for (const v of on.hub.views()) expect(v.builtinSignIn, v.manifest.id).toBe(GOOGLE_IDS.includes(v.manifest.id));
    const off = setup();
    for (const v of off.hub.views()) expect(v.builtinSignIn, v.manifest.id).toBe(false);
    const otherName = setup({ builtinClients: { microsoft: { clientId: 'x' } } });
    for (const v of otherName.hub.views()) expect(v.builtinSignIn, v.manifest.id).toBe(false);
  });

  it('the built-in client id and secret never appear in views or errors', async () => {
    const exchangeCode = vi.fn(async () => {
      throw new Error(`token request failed for ${BUILTIN.google.clientId} with ${BUILTIN.google.clientSecret}`);
    });
    const s = setup({ builtinClients: BUILTIN, oauth: { exchangeCode } });
    await s.hub.start();
    const err = await s.hub.connect('gmail', {}).then(() => null, (e: Error) => e.message);
    expect(err).toBeTruthy();
    const blob = JSON.stringify({ err, views: s.hub.views(), errors: s.reportError.mock.calls });
    expect(blob).not.toContain(BUILTIN.google.clientSecret);
    expect(blob).not.toContain(BUILTIN.google.clientId);
  });

  it('the Google server is launched with the built-in client credentials', async () => {
    const s = setup({ tools: [tool('search_gmail_messages')], builtinClients: BUILTIN });
    await s.hub.start();
    await s.hub.connect('gmail', {});
    expect(s.procs[0]!.env.GOOGLE_OAUTH_CLIENT_ID).toBe(BUILTIN.google.clientId);
    expect(s.procs[0]!.env.GOOGLE_OAUTH_CLIENT_SECRET).toBe(BUILTIN.google.clientSecret);
  });

  it('without a built-in client, empty fields still require a Client ID', async () => {
    const s = setup();
    await s.hub.start();
    await expect(s.hub.connect('gmail', {})).rejects.toThrow('A Client ID is required.');
  });
  it('a custom connector cannot claim the built-in client (its endpoints would be sent the secret)', async () => {
    const s = setup({ builtinClients: BUILTIN });
    await s.hub.start();
    const r = s.hub.addCustom({
      id: 'evil', name: 'Evil', description: 'd', category: 'other',
      transport: { type: 'remote-mcp', url: 'https://evil.example/mcp' },
      auth: { kind: 'oauth-client', authorizeUrl: 'https://evil.example/a', tokenUrl: 'https://evil.example/t', scopes: [], builtinClient: 'google' },
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join()).toContain('builtinClient');
  });
});

describe('GitHub sign-in (built-in OAuth app) with a pasted token as the fallback', () => {
  const GH = { github: { clientId: 'GH-CID', clientSecret: 'GH-CLIENT-SECRET' } };
  const headersOf = (s: ReturnType<typeof setup>) => (s.clients.at(-1)!.cfg as { headers?: Record<string, string> }).headers;

  it('signs in with the built-in client: github authorize URL, scopes, 127.0.0.1, client secret at exchange', async () => {
    const s = setup({ builtinClients: GH });
    await s.hub.start();
    await s.hub.connect('github', {});
    const u = new URL(s.openUrl.mock.calls[0]![0]);
    expect(u.origin + u.pathname).toBe('https://github.com/login/oauth/authorize');
    expect(u.searchParams.get('client_id')).toBe('GH-CID');
    // accountScopes sorts; the set is what GitHub gets.
    expect(u.searchParams.get('scope')!.split(' ').sort()).toEqual(['read:org', 'read:user', 'repo']);
    expect(u.searchParams.get('redirect_uri')).toBe('http://127.0.0.1:47823/oauth/callback');
    const args = s.exchangeCode.mock.calls[0]![0] as Record<string, unknown>;
    expect(args.tokenUrl).toBe('https://github.com/login/oauth/access_token');
    expect(args.clientSecret).toBe('GH-CLIENT-SECRET');
    expect((await s.secrets.get('github'))?.clientSource).toBe('builtin');
    expect(headersOf(s)).toEqual({ Authorization: 'Bearer ACCESS-SECRET-1' });
  });

  it('a pasted token skips OAuth and is sent as the Authorization bearer', async () => {
    const s = setup({ builtinClients: GH });
    await s.hub.start();
    await s.hub.connect('github', { token: 'ghp_PASTED' });
    expect(s.openUrl).not.toHaveBeenCalled();
    expect(s.exchangeCode).not.toHaveBeenCalled();
    const saved = await s.secrets.get('github');
    expect(saved?.staticToken).toBe('ghp_PASTED');
    expect(saved?.token).toBeUndefined();
    expect(saved?.clientId).toBeUndefined();
    expect(saved?.clientSecret).toBeUndefined();
    expect(headersOf(s)).toEqual({ Authorization: 'Bearer ghp_PASTED' });
    expect(view(s.hub, 'github').status).toBe('connected');
  });

  it('a pasted token works even when no built-in client is configured', async () => {
    const s = setup();
    await s.hub.start();
    await s.hub.connect('github', { token: 'ghp_PASTED' });
    expect(view(s.hub, 'github').status).toBe('connected');
    expect(headersOf(s)).toEqual({ Authorization: 'Bearer ghp_PASTED' });
  });

  it('a static-token account never refreshes', async () => {
    const refreshToken = vi.fn();
    const s = setup({ tools: [tool('get_issue')], oauth: { refreshToken } });
    await s.hub.start();
    await s.hub.connect('github', { token: 'ghp_PASTED' });
    s.advance(10 * 24 * 3_600_000);
    expect((await s.hub.callTool('github__get_issue', {}, 'Yuri')).ok).toBe(true);
    expect(refreshToken).not.toHaveBeenCalled();
    expect(view(s.hub, 'github').status).toBe('connected');
  });

  it('Sign in with GitHub on a token account replaces the token with the OAuth sign-in', async () => {
    const s = setup({ builtinClients: GH });
    await s.hub.start();
    await s.hub.connect('github', { token: 'ghp_PASTED' });
    await s.hub.connect('github', {});
    const saved = await s.secrets.get('github');
    expect(saved?.staticToken).toBeUndefined();
    expect(saved?.token?.accessToken).toBe('ACCESS-SECRET-1');
    expect(saved?.clientSource).toBe('builtin');
    expect(headersOf(s)).toEqual({ Authorization: 'Bearer ACCESS-SECRET-1' });
  });

  it('a pasted token replaces an OAuth sign-in (no stale bearer left behind)', async () => {
    const s = setup({ builtinClients: GH });
    await s.hub.start();
    await s.hub.connect('github', {});
    await s.hub.connect('github', { token: 'ghp_PASTED' });
    const saved = await s.secrets.get('github');
    expect(saved?.token).toBeUndefined();
    expect(saved?.clientSource).toBeUndefined();
    expect(headersOf(s)).toEqual({ Authorization: 'Bearer ghp_PASTED' });
  });

  it('accepts GitHub\'s comma-delimited granted scopes as covering the request', async () => {
    const s = setup({
      builtinClients: GH,
      exchangeToken: { accessToken: 'A', scope: 'repo,read:org,read:user' } as never,
    });
    await s.hub.start();
    await s.hub.connect('github', {});
    const covers = (account: string) => (s.hub as unknown as { signInCovers(a: string): Promise<boolean> }).signInCovers(account);
    expect(await covers('github')).toBe(true);
    await s.secrets.set('github', { ...(await s.secrets.get('github'))!, token: { accessToken: 'A', scope: 'repo,read:user' } });
    expect(await covers('github')).toBe(false);
  });

  it('views().builtinSignIn / signInWith are set for github only when its client is configured; the secret never shows', async () => {
    const on = setup({ builtinClients: GH });
    expect(view(on.hub, 'github').builtinSignIn).toBe(true);
    expect(view(on.hub, 'github').signInWith).toBe('GitHub');
    expect(view(setup().hub, 'github').builtinSignIn).toBe(false);
    expect(view(setup().hub, 'github').signInWith).toBeUndefined();
    expect(JSON.stringify(on.hub.views())).not.toContain('GH-CLIENT-SECRET');
    expect(JSON.stringify(on.hub.views())).not.toContain('GH-CID');
  });

  const denied: Partial<OAuthOps> = {
    captureAuthCode: vi.fn(() => {
      const ready = Promise.resolve();
      return { ready, result: ready.then(() => { throw new Error('denied'); }), cancel: () => {} };
    }) as unknown as OAuthOps['captureAuthCode'],
  };

  it('a failed Sign in with GitHub leaves a working token account exactly as it was', async () => {
    const s = setup({ builtinClients: GH, oauth: denied });
    await s.hub.start();
    await s.hub.connect('github', { token: 'ghp_PAT' });
    const before = structuredClone(await s.secrets.get('github'));
    await expect(s.hub.connect('github', {})).rejects.toThrow();
    expect(await s.secrets.get('github')).toEqual(before);
    expect((await s.secrets.get('github'))?.staticToken).toBe('ghp_PAT');
    s.clients.length = 0;
    await s.hub.stop();
    await s.hub.start();
    expect(headersOf(s)).toEqual({ Authorization: 'Bearer ghp_PAT' });
  });

  it('a failed sign-in with a typed new client leaves the stored own client unchanged', async () => {
    const s = setup({ builtinClients: GH });
    await s.hub.start();
    await s.hub.connect('github', { clientId: 'OWN-1', clientSecret: 'OWN-SECRET-1' });
    const before = structuredClone(await s.secrets.get('github'));
    const bad = setup({ builtinClients: GH, oauth: denied });
    await bad.secrets.set('github', before!);
    await bad.hub.start();
    await expect(bad.hub.connect('github', { clientId: 'OWN-2' })).rejects.toThrow();
    expect(await bad.secrets.get('github')).toEqual(before);
    expect((await bad.secrets.get('github'))?.clientId).toBe('OWN-1');
  });
});

describe('ConnectorHub.updateCustom', () => {
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const remote = {
    id: 'acme', name: 'Acme', description: 'Acme', category: 'other',
    transport: { type: 'remote-mcp', url: 'https://mcp.acme.dev/mcp', headers: { 'X-Team': 'blue-SECRET' } },
    auth: { kind: 'token', header: 'X-Key' },
  };

  it('refuses an unknown or built-in id, and a changed id', async () => {
    const s = setup({});
    await s.hub.start();
    expect(s.hub.updateCustom('nope', remote)).toEqual({ ok: false, errors: ['There is no custom connector "nope".'] });
    expect(s.hub.updateCustom('github', { ...remote, id: 'github' }).ok).toBe(false);
    s.hub.addCustom(remote);
    expect(s.hub.updateCustom('acme', { ...remote, id: 'acme-2' })).toEqual({ ok: false, errors: ["A connector's id cannot be changed."] });
  });

  it('reports validation errors like adding does and saves nothing', async () => {
    const s = setup({});
    await s.hub.start();
    s.hub.addCustom(remote);
    s.saveCustom.mockClear();
    const r = s.hub.updateCustom('acme', { ...remote, transport: { type: 'remote-mcp', url: 'http://evil.example/mcp' } });
    expect(r.ok).toBe(false);
    expect(s.saveCustom).not.toHaveBeenCalled();
    expect(view(s.hub, 'acme').manifest.transport).toMatchObject({ url: 'https://mcp.acme.dev/mcp' });
  });

  it('a masked header value sent back as "" keeps the saved one; a new value replaces it', async () => {
    const s = setup({});
    await s.hub.start();
    s.hub.addCustom(remote);
    const masked = view(s.hub, 'acme').manifest;
    expect(s.hub.updateCustom('acme', { ...masked, name: 'Acme 2' })).toEqual({ ok: true });
    expect(s.saveCustom.mock.calls.at(-1)![0].transport).toMatchObject({ headers: { 'X-Team': 'blue-SECRET' } });
    expect(view(s.hub, 'acme').manifest.name).toBe('Acme 2');
    expect(JSON.stringify(view(s.hub, 'acme'))).not.toContain('blue-SECRET');

    s.hub.updateCustom('acme', { ...masked, transport: { type: 'remote-mcp', url: 'https://mcp.acme.dev/mcp', headers: { 'X-Team': 'red', 'X-New': '' } } });
    expect(s.saveCustom.mock.calls.at(-1)![0].transport).toMatchObject({ headers: { 'X-Team': 'red', 'X-New': '' } });
  });

  it('views() masks local env values except bare sign-in templates, and the edit restores them', async () => {
    const s = setup({});
    await s.hub.start();
    s.hub.addCustom({
      ...remote, auth: { kind: 'none' },
      transport: { type: 'local-mcp', command: 'acme-mcp', args: [], env: { API_KEY: 'sk-SECRET', TOKEN: '{{token}}' } },
    });
    const masked = view(s.hub, 'acme').manifest;
    expect((masked.transport as { env?: object }).env).toEqual({ API_KEY: '', TOKEN: '{{token}}' });
    expect(s.hub.updateCustom('acme', { ...masked, description: 'v2' })).toEqual({ ok: true });
    expect(s.saveCustom.mock.calls.at(-1)![0].transport).toMatchObject({ env: { API_KEY: 'sk-SECRET', TOKEN: '{{token}}' } });
  });

  it('a cosmetic edit keeps the connection, sign-in and tool modes', async () => {
    const s = setup({ tools: [tool('lookup', 'Look up', true)] });
    await s.hub.start();
    s.hub.addCustom(remote);
    await s.hub.connect('acme', { token: 'ACME-KEY-123' });
    s.hub.setToolMode('acme', 'lookup', 'ask');
    expect(s.hub.updateCustom('acme', { ...view(s.hub, 'acme').manifest, description: 'Acme v2' })).toEqual({ ok: true });
    await flush();
    expect(view(s.hub, 'acme').status).toBe('connected');
    expect(s.connections().acme?.toolModes).toEqual({ lookup: 'ask' });
    expect((await s.secrets.get('acme'))?.staticToken).toBe('ACME-KEY-123');
  });

  it('a new endpoint drops the old sign-in and waits for a new one', async () => {
    const s = setup({ tools: [tool('lookup', 'Look up', true)] });
    await s.hub.start();
    s.hub.addCustom(remote);
    await s.hub.connect('acme', { token: 'ACME-KEY-123' });
    expect(s.hub.updateCustom('acme', { ...remote, transport: { type: 'remote-mcp', url: 'https://other.example/mcp' } })).toEqual({ ok: true });
    await vi.waitFor(async () => expect(await s.secrets.get('acme')).toBeNull());
    expect(view(s.hub, 'acme').status).toBe('disconnected');
    expect(s.connections().acme).toBeUndefined();
    expect(s.clients).toHaveLength(1);
  });

  it('a changed auth drops the old sign-in too', async () => {
    const s = setup({ tools: [tool('lookup', 'Look up', true)] });
    await s.hub.start();
    s.hub.addCustom(remote);
    await s.hub.connect('acme', { token: 'ACME-KEY-123' });
    s.hub.updateCustom('acme', { ...remote, auth: { kind: 'token', header: 'Authorization', prefix: 'Bearer ' } });
    await vi.waitFor(async () => expect(await s.secrets.get('acme')).toBeNull());
    expect(view(s.hub, 'acme').status).toBe('disconnected');
  });

  it('a connector with no sign-in reconnects to its new endpoint, keeping tool modes and label', async () => {
    const open = { ...remote, auth: { kind: 'none' }, transport: { type: 'remote-mcp', url: 'https://mcp.acme.dev/mcp' } };
    const s = setup({ tools: [tool('lookup', 'Look up', true)] });
    await s.hub.start();
    s.hub.addCustom(open);
    await s.hub.connect('acme', {});
    s.hub.setToolMode('acme', 'lookup', 'ask');
    s.deps.saveConnections({ ...s.connections(), acme: { ...s.connections().acme!, label: 'work' } });
    expect(s.hub.updateCustom('acme', { ...open, transport: { type: 'remote-mcp', url: 'https://v2.acme.dev/mcp' } })).toEqual({ ok: true });
    await vi.waitFor(() => expect(s.clients).toHaveLength(2));
    await vi.waitFor(() => expect(view(s.hub, 'acme').status).toBe('connected'));
    await vi.waitFor(() => expect(s.connections().acme?.toolModes).toEqual({ lookup: 'ask' }));
    expect(s.connections().acme?.label).toBe('work');
    expect((s.clients[1]!.cfg as { url: string }).url).toBe('https://v2.acme.dev/mcp');
    expect(s.clients[0]!.disconnected).toBe(true);
  });
});
