// apps/daemon/src/connectors/hub.ts
//
// The one owner of every connector connection: the catalogue (built-ins + the user's
// custom manifests), sign-in, credentials (via SecretStore), one MCP client per ACCOUNT
// (Gmail and Google Calendar share the `google` server and one sign-in), token refresh,
// per-connector status, the merged tool index, and the free/ask policy — an `ask` tool
// runs only after a click on screen (deps.approve).
//
// Secrets leave this module only to reach the platform: as the Authorization header to
// its server, or — for a local server whose manifest templates them — in that server's
// own env (never argv; manifest validation forbids it). Never in views(), tool results,
// errors or logs. Error and result text is scrubbed against the account's known secret
// values as a second line of defence.

import { mkdirSync } from 'node:fs';
import { basename } from 'node:path';
import {
  BUILTIN_CONNECTORS, accountScopes, classifyTool, describeAction, renderLaunch, validateManifest,
  type ConnectorManifest, type CredentialVars, type ToolMode,
} from '@yuri/connectors';
import { MCPClient, type MCPServerConfig, type MCPTool } from '@yuri/mcp-client';
import type { ConnectionRecord } from '@yuri/shared-types';
import type { AccountSecrets, SecretStore } from './secret-store';
import { expandedPath } from '../system-path';
import { CONNECTOR_MARKER, PORT_WAIT_MS, clearLeftover, connectorMarker, isPortFree, spawnLocalProcess, waitForPort, type LeftoverResult, type SpawnedProcess } from './local-process';
import { attributeTool, rankTools, resultText, scrub, truncateResult } from './tool-index';
import { STRAY_GRANT_ARG } from '../routines/grants';
import {
  NeedsAuthError, accountClient, builtinClientFor, defaultOAuthOps, headersFor, redirectUri, refreshIfNeeded,
  secretValues, signIn, signInLabel, type BuiltinClients, type OAuthOps, type SignInCtx,
} from './sign-in';

export type { SpawnedProcess } from './local-process';
export type { OAuthOps } from './sign-in';

export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'needs_auth' | 'error' | 'not_installed';
export type Consumer = 'Yuri' | 'opencode' | 'Claude Code' | YoursConsumer | BrainConsumer;
/** One of Yuri's own CLI-brain runs, identified only by its per-run bearer (never by header). */
export type BrainConsumer = 'Yuri (claude)' | 'Yuri (agy)';
/** The user's own agents, identified only by their per-agent token (never by header). Every call asks, once-only. */
export type YoursConsumer = 'Claude Code (yours)' | 'OpenCode (yours)';
export const isYours = (c: Consumer): c is YoursConsumer => c === 'Claude Code (yours)' || c === 'OpenCode (yours)';

export interface HubTool {
  name: string; // `${connectorId}__${tool}`
  connectorId: string;
  tool: string;
  description: string;
  inputSchema: MCPTool['inputSchema'];
  mode: ToolMode;
}

export interface ConnectorView {
  manifest: ConnectorManifest;
  status: ConnectionStatus;
  error?: string;
  label?: string;
  redirectUri: string;
  /** The connector's logo as a data URI, once the logo cache has it. */
  logo?: string;
  tools: Array<{ tool: string; description: string; mode: ToolMode }>;
  /** One-click sign-in through Yuri's built-in client is available (never the client itself). */
  builtinSignIn: boolean;
  /** Provider named on the sign-in button ("Google", "Slack"); set only with builtinSignIn. */
  signInWith?: string;
}

export interface ConnectorApproval {
  connectorId: string;
  /** The connector's display name, e.g. "Gmail". */
  connector: string;
  tool: string;
  who: Consumer;
  summary: string;
  /** The reply is for this call only: a returned `always` is not applied. Set for the user's own agents. */
  once?: true;
  /** Her opencode session that made the call (`_meta`): groups the card with that session's other requests. Display only. */
  sessionId?: string;
  /** The Claude Code job the call says it comes from (X-Yuri-Job): groups the card by job. Display only, never a decision. */
  jobHint?: string;
}

/** Where a call came from, for the approval card only (never trusted for a decision). */
export interface CallOrigin {
  sessionId?: string;
  jobHint?: string;
}

/** One tool call through the hub, for the activity log. Never carries args or results. */
export interface ConnectorCall {
  connectorId: string;
  tool: string;
  who: Consumer;
  ok: boolean;
  outcome: 'ok' | 'failed' | 'not_approved' | 'unavailable' | 'unknown_tool';
}

export interface HubDeps {
  secrets: SecretStore;
  getConnections(): Record<string, ConnectionRecord>;
  saveConnections(c: Record<string, ConnectionRecord>): void;
  /** Raw JSON from ~/.yuri/connectors/custom/*.json — validated here. */
  loadCustom(): unknown[];
  saveCustom(m: ConnectorManifest): void;
  deleteCustom(id: string): void;
  approve(a: ConnectorApproval): Promise<'once' | 'always' | 'reject'>;
  /**
   * A routine run's grant (routines/grants.ts): true → run this `ask` call without asking,
   * as `once`. The caller logs it. Consulted only for `ask` tools and only when a grant came
   * with the call; false (unknown, stale, foreign) falls back to approve().
   */
  autoApprove?: (grant: string, a: ConnectorApproval) => boolean;
  /** Every callTool, whatever its outcome (spec §4). */
  recordCall(c: ConnectorCall): void;
  /** Called on failed tools; a returned string replaces the text sent back to the caller. */
  onToolFailure?(connectorId: string, text: string): string | void;
  /** The server de-dupes and logs. */
  reportError(connectorId: string, title: string, detail: string): void;
  openUrl(url: string): void;
  redirectPort: number;
  findExecutable(cmd: string): string | null;
  /**
   * A private working directory per account for local servers that keep state in their cwd
   * (WhatsApp's `./store`). When set, the hub creates it (0700) and starts local-http and
   * local-mcp servers inside it.
   */
  stateDir?(account: string): string;
  /**
   * OAuth clients Yuri ships, by name (a manifest's `auth.builtinClient`). Their id and
   * secret reach only the platform (authorize/token requests, the local server's env) —
   * never views, errors or logs.
   */
  builtinClients?: BuiltinClients;
  /** Logo cache (daemon-fetched, data URIs). Optional: without it no connector has a logo. */
  logos?: {
    get(m: ConnectorManifest): string | undefined;
    ensure(m: ConnectorManifest): Promise<string | null>;
    remove?(id: string): void;
  };
  // Test seams.
  createClient?(cfg: MCPServerConfig): MCPClient;
  now?(): number;
  oauth?: Partial<OAuthOps>;
  spawnProcess?(cmd: string, args: string[], env: Record<string, string | undefined>, cwd?: string): SpawnedProcess;
  waitForPort?(port: number): Promise<void>;
  portFree?(port: number): Promise<boolean>;
  clearLeftover?(port: number, account: string): Promise<LeftoverResult>;
}

/** One running server (and maybe its local process) shared by every connector of an account. */
interface AccountRuntime {
  client: MCPClient | null;
  proc: SpawnedProcess | null;
  tools: MCPTool[];
  ready: Promise<void>;
  /** Set once the client is connected; a process exit after that is a failure to report. */
  up: boolean;
  stopping: boolean;
}

type CallResult = { ok: boolean; text: string; outcome: ConnectorCall['outcome'] };

const NOT_APPROVED = 'The user did not approve this on screen, so it was not done.';
const ERROR_MAX = 300;

const errMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * What decides where a custom connector's credentials are sent. A local server's
 * env counts: it is where its target (API_URL=…) and its templated token live, so
 * editing it must drop the sign-in like a new URL does. Keys are sorted so a mere
 * reordering is not a change.
 */
const transportKey = (m: ConnectorManifest): string => {
  const t = m.transport;
  if (t.type === 'remote-mcp') {
    const headers = Object.entries(t.headers ?? {}).sort(([a], [b]) => a.localeCompare(b));
    return JSON.stringify([t.type, t.url, t.protocol ?? null, headers]);
  }
  const env = Object.entries(t.env ?? {}).sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify([t.type, t.command, t.args, env, t.type === 'local-http' ? [t.port, t.path] : null]);
};

/**
 * Headers a connector's client sends: a remote manifest's static extras, then the auth
 * header on top. Auth wins a clash (header names are case-insensitive).
 */
function wireHeaders(m: ConnectorManifest, s: AccountSecrets): Record<string, string> {
  const auth = headersFor(m, s);
  if (m.transport.type !== 'remote-mcp') return auth;
  const authNames = new Set(Object.keys(auth).map((k) => k.toLowerCase()));
  const extra = Object.entries(m.transport.headers ?? {}).filter(([k]) => !authNames.has(k.toLowerCase()));
  return { ...Object.fromEntries(extra), ...auth };
}

/**
 * Everything a custom connector's stored sign-in is bound to: where it is sent (the
 * transport), the Keychain item (account), and how it is used (auth — a new token URL
 * would be handed the stored client secret on the next refresh).
 */
const credentialKey = (m: ConnectorManifest): string => JSON.stringify([transportKey(m), m.account, m.auth]);

/** A bare sign-in template (`{{token}}`) holds no secret of its own, so the edit form may show it. */
const BARE_TEMPLATE = /^\{\{\w+\}\}$/;

/**
 * Static header and env VALUES never leave the daemon (views are broadcast): names only,
 * each value ''. An env value that is only a sign-in template is kept. updateCustom reads
 * '' back as "unchanged" (restoreMasked).
 */
function maskSecrets(m: ConnectorManifest): ConnectorManifest {
  const t = m.transport;
  if (t.type === 'remote-mcp') {
    if (!t.headers) return m;
    return { ...m, transport: { ...t, headers: Object.fromEntries(Object.keys(t.headers).map((k) => [k, ''])) } };
  }
  if (!t.env) return m;
  return { ...m, transport: { ...t, env: Object.fromEntries(Object.entries(t.env).map(([k, v]) => [k, BARE_TEMPLATE.test(v) ? v : ''])) } };
}

/**
 * An edited manifest with its masked values filled back in: a header or env entry sent as ''
 * that the saved manifest has under the same name keeps the saved value. A new value
 * replaces it; a name left out is dropped. Anything malformed is returned as it came, for
 * validation to report.
 */
export function restoreMasked(prev: ConnectorManifest, raw: unknown): unknown {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return raw;
  const r = raw as Record<string, unknown>;
  const t = r.transport as Record<string, unknown> | undefined;
  if (typeof t !== 'object' || t === null) return raw;
  const pt = prev.transport;
  const saved = pt.type === 'remote-mcp' ? pt.headers : pt.env;
  const key = t.type === 'remote-mcp' ? 'headers' : 'env';
  const map = t[key];
  // Values carry over only within the same kind of server (headers ≠ env).
  if (!saved || (t.type === 'remote-mcp') !== (pt.type === 'remote-mcp')) return raw;
  if (typeof map !== 'object' || map === null || Array.isArray(map)) return raw;
  const filled = Object.fromEntries(Object.entries(map).map(([k, v]) => [k, v === '' && saved[k] !== undefined ? saved[k] : v]));
  return { ...r, transport: { ...t, [key]: filled } };
}

/**
 * The environment a local server starts with: an allowlist, never all of ours — the
 * daemon's env holds API keys and other secrets.
 */
const BASE_ENV_KEYS = [
  'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR', 'SHELL',
  // Corporate proxies / CAs, so a server (and `uvx` fetching it) can reach the network.
  'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy', 'SSL_CERT_FILE',
];
export function baseEnv(src: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = { PATH: expandedPath() };
  for (const [k, v] of Object.entries(src)) {
    // uv's own settings (UV_INDEX_URL, UV_CACHE_DIR, …) for `uvx`-launched servers.
    if (v !== undefined && (BASE_ENV_KEYS.includes(k) || k.startsWith('UV_'))) env[k] = v;
  }
  return env;
}

/**
 * `uvx` resolves a server's dependencies afresh on every launch, so a release published
 * since the last start means a download before it can run — after a few idle days that
 * outlasted the start-up wait and the connector stopped connecting. Pinning the resolution
 * to the connect time makes every later start the same set, served from uv's cache.
 * Reconnect moves the date (and so picks up updates). The user's own setting wins.
 */
export function freezeUvx(command: string, args: string[], env: Record<string, string | undefined>, at: number | undefined): string[] {
  if (basename(command) !== 'uvx' || at === undefined || !Number.isFinite(at)) return args;
  if (env.UV_EXCLUDE_NEWER || args.some((a) => a === '--exclude-newer' || a.startsWith('--exclude-newer='))) return args;
  return ['--exclude-newer', new Date(at).toISOString(), ...args];
}

/** What a local server's env/args may template — see renderLaunch. */
function credentialVars(m: ConnectorManifest, s: AccountSecrets, builtins: BuiltinClients | undefined): CredentialVars {
  // The client the sign-in was made with (the built-in one for clientSource 'builtin'):
  // the Google server validates our bearer against it.
  const client = m.auth.kind === 'oauth-client'
    ? accountClient(m, s, builtins)
    : (s.clientId ? { clientId: s.clientId, clientSecret: s.clientSecret } : undefined);
  return {
    ...(s.staticToken ? { token: s.staticToken } : {}),
    ...(s.token?.accessToken ? { accessToken: s.token.accessToken } : {}),
    ...(client?.clientId ? { clientId: client.clientId } : {}),
    ...(client?.clientSecret ? { clientSecret: client.clientSecret } : {}),
  };
}

export class ConnectorHub {
  private readonly manifests = new Map<string, ConnectorManifest>();
  private readonly status = new Map<string, { status: ConnectionStatus; error?: string }>();
  private readonly runtimes = new Map<string, AccountRuntime>();
  private readonly refreshing = new Map<string, Promise<{ secrets: AccountSecrets; refreshed: boolean }>>();
  /** Token endpoint per mcp-oauth account, from discovery (re-discovered if missing). */
  private readonly mcpTokenUrls = new Map<string, string>();
  /** Known secret values per account, for scrubbing text — never exposed. */
  private readonly knownSecrets = new Map<string, string[]>();
  private readonly listeners = new Set<() => void>();
  /** In-flight account cleanups (stop + secret delete) after the last connector left. */
  private readonly cleanups = new Map<string, Promise<void>>();
  private readonly ops: OAuthOps;

  constructor(private readonly deps: HubDeps) {
    this.ops = { ...defaultOAuthOps, ...deps.oauth };
    for (const m of BUILTIN_CONNECTORS) this.manifests.set(m.id, m);
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  // ── lifecycle ────────────────────────────────────────────────────────────

  async start(): Promise<void> {
    this.loadCustomManifests();
    const accounts = new Set<string>();
    for (const rec of Object.values(this.deps.getConnections())) {
      if (this.manifests.has(rec.connectorId)) accounts.add(this.manifests.get(rec.connectorId)!.account);
    }
    this.emit();
    for (const m of this.manifests.values()) this.ensureLogo(m);
    await Promise.all([...accounts].map((a) => this.startAccountReporting(a)));
  }

  async stop(): Promise<void> {
    await Promise.all([...this.runtimes.keys()].map((a) => this.stopAccount(a)));
    this.emit();
  }

  /** Fetches a logo in the background; re-broadcasts only if it changed what views() shows. Never throws. */
  private ensureLogo(m: ConnectorManifest): void {
    const logos = this.deps.logos;
    if (!logos) return;
    try {
      const before = logos.get(m);
      Promise.resolve(logos.ensure(m)).then(
        (uri) => { if ((uri ?? undefined) !== before) this.emit(); },
        () => { /* a missing logo is not an error */ },
      );
    } catch { /* same */ }
  }

  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => { this.listeners.delete(cb); };
  }

  private emit(): void {
    for (const cb of this.listeners) {
      try { cb(); } catch { /* a listener must not break the hub */ }
    }
  }

  // ── catalogue ────────────────────────────────────────────────────────────

  private builtinIds(): string[] {
    return BUILTIN_CONNECTORS.map((m) => m.id);
  }

  /**
   * Validates a custom manifest. Besides the id, its ACCOUNT may not be a built-in's:
   * the account keys the Keychain item, so a custom `account: "google"` pointing at some
   * other URL would be handed the user's Google token.
   */
  private validateCustom(raw: unknown): { ok: true; manifest: ConnectorManifest } | { ok: false; errors: string[] } {
    const r = validateManifest(raw, { reservedIds: this.builtinIds() });
    if (!r.ok) return r;
    if (BUILTIN_CONNECTORS.some((b) => b.account === r.manifest.account)) {
      return { ok: false, errors: [`account "${r.manifest.account}" belongs to a built-in connector`] };
    }
    // Yuri's own OAuth client is for her built-in connectors only: a custom manifest naming
    // it would have its own authorize/token endpoints (and server env) handed that client.
    if (r.manifest.auth.kind === 'oauth-client' && r.manifest.auth.builtinClient !== undefined) {
      return { ok: false, errors: ['auth.builtinClient is only available to built-in connectors'] };
    }
    return { ok: true, manifest: { ...r.manifest, custom: true } };
  }

  private loadCustomManifests(): void {
    let raws: unknown[] = [];
    try {
      raws = this.deps.loadCustom();
    } catch (e) {
      this.deps.reportError('custom', 'Custom connectors could not be read', errMessage(e).slice(0, ERROR_MAX));
    }
    for (const raw of raws) {
      const r = this.validateCustom(raw);
      if (r.ok) {
        this.manifests.set(r.manifest.id, r.manifest);
      } else {
        const rawId = (raw as { id?: unknown } | null)?.id;
        const id = typeof rawId === 'string' && rawId ? rawId : 'custom';
        this.deps.reportError(id, 'Custom connector skipped', r.errors.join('; '));
      }
    }
  }

  addCustom(raw: unknown): { ok: true } | { ok: false; errors: string[] } {
    const r = this.validateCustom(raw);
    if (!r.ok) return r;
    const prev = this.manifests.get(r.manifest.id);
    try {
      this.deps.saveCustom(r.manifest);
    } catch (e) {
      return { ok: false, errors: [`The connector could not be saved: ${errMessage(e).slice(0, ERROR_MAX)}`] };
    }
    // A changed endpoint (or account) must never be handed the old sign-in: drop the
    // connection, and the account's secrets if nothing else uses them, before it can run.
    if (prev?.custom && this.deps.getConnections()[prev.id] && credentialKey(prev) !== credentialKey(r.manifest)) {
      // detach reports nothing itself; a failed stop/delete must not become an unhandled rejection.
      this.detach(prev).catch((e) => this.deps.reportError(prev.id, `${prev.name} could not be disconnected`, errMessage(e).slice(0, ERROR_MAX)));
    }
    this.manifests.set(r.manifest.id, r.manifest);
    this.emit();
    this.ensureLogo(r.manifest);
    return { ok: true };
  }

  /**
   * Edits a custom connector in place (same id). Masked header/env values sent back as ''
   * keep their saved value (restoreMasked). If it was connected and nothing its sign-in is
   * bound to changed, the connection, tool modes and label are untouched. If the endpoint,
   * account or auth changed, the old sign-in is dropped (never sent to the new endpoint); a
   * connector that needs no sign-in is then reconnected with its tool modes and label kept,
   * any other waits for the user to connect it again. `ok` is about the save; the reconnect
   * reports its own failures.
   */
  updateCustom(connectorId: string, raw: unknown): { ok: true } | { ok: false; errors: string[] } {
    const prev = this.manifests.get(connectorId);
    if (!prev?.custom) return { ok: false, errors: [`There is no custom connector "${connectorId}".`] };
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false, errors: ['manifest must be an object'] };
    const given = raw as Record<string, unknown>;
    if (given.id !== undefined && given.id !== connectorId) return { ok: false, errors: ["A connector's id cannot be changed."] };
    const r = this.validateCustom(restoreMasked(prev, { ...given, id: connectorId, account: given.account ?? prev.account }));
    if (!r.ok) return r;
    try {
      this.deps.saveCustom(r.manifest);
    } catch (e) {
      return { ok: false, errors: [`The connector could not be saved: ${errMessage(e).slice(0, ERROR_MAX)}`] };
    }
    const rec = this.deps.getConnections()[connectorId];
    this.manifests.set(connectorId, r.manifest);
    this.emit();
    this.ensureLogo(r.manifest);
    if (rec && credentialKey(prev) !== credentialKey(r.manifest)) {
      const next = r.manifest;
      void (async () => {
        try {
          await this.detach(prev);
        } catch (e) {
          this.deps.reportError(connectorId, `${prev.name} could not be disconnected`, errMessage(e).slice(0, ERROR_MAX));
          return;
        }
        // Another edit since then owns what happens next.
        if (next.auth.kind !== 'none' || this.manifests.get(connectorId) !== next) return;
        try {
          await this.connect(connectorId, {});
        } catch {
          return; // connect() sets the status and reports its own failure
        }
        const conns = this.deps.getConnections();
        const now = conns[connectorId];
        if (!now) return;
        conns[connectorId] = { ...now, ...(rec.toolModes ? { toolModes: rec.toolModes } : {}), ...(rec.label ? { label: rec.label } : {}) };
        this.deps.saveConnections(conns);
        this.emit();
      })();
    }
    return { ok: true };
  }

  async removeCustom(connectorId: string): Promise<void> {
    const m = this.manifests.get(connectorId);
    if (!m?.custom) return;
    if (this.deps.getConnections()[connectorId]) await this.disconnect(connectorId);
    this.deps.deleteCustom(connectorId);
    try { this.deps.logos?.remove?.(connectorId); } catch { /* best effort */ }
    this.manifests.delete(connectorId);
    this.status.delete(connectorId);
    this.emit();
  }

  // ── status helpers ───────────────────────────────────────────────────────

  private setStatus(connectorId: string, status: ConnectionStatus, error?: string): void {
    this.status.set(connectorId, error ? { status, error } : { status });
    this.emit();
  }

  private statusOf(connectorId: string): ConnectionStatus {
    return this.status.get(connectorId)?.status ?? 'disconnected';
  }

  /** Connector ids of an account, catalogue order. */
  private accountIds(account: string): string[] {
    return [...this.manifests.values()].filter((m) => m.account === account).map((m) => m.id);
  }

  /** Ids of an account's connectors that have a ConnectionRecord, catalogue order. */
  /**
   * Does the account's saved sign-in already grant every scope its connectors need? A
   * card added later (Drive after Gmail) asks for more, and must not ride a token that
   * lacks it. A provider that reports no scopes is taken as covering them.
   */
  private async signInCovers(account: string): Promise<boolean> {
    const granted = (await this.deps.secrets.get(account).catch(() => null))?.token?.scope;
    if (granted === undefined) return true;
    // Scopes are space-delimited, but GitHub reports them comma-delimited.
    const have = new Set(granted.split(/[\s,]+/).filter(Boolean));
    return accountScopes([...this.manifests.values()], account).every((s) => have.has(s));
  }

  private recordedIds(account: string, conns = this.deps.getConnections()): string[] {
    return this.accountIds(account).filter((id) => conns[id]);
  }

  private setAccountStatus(account: string, status: ConnectionStatus, error?: string): void {
    for (const id of this.recordedIds(account)) this.status.set(id, error ? { status, error } : { status });
    this.emit();
  }

  /** The manifest whose auth/transport the account's server runs with. */
  private accountManifest(account: string): ConnectorManifest | undefined {
    const id = this.recordedIds(account)[0] ?? this.accountIds(account)[0];
    return id ? this.manifests.get(id) : undefined;
  }

  /** Yuri's built-in client ids and secrets — scrubbed from every text like an account's secrets. */
  private builtinSecrets(): string[] {
    return Object.values(this.deps.builtinClients ?? {})
      .flatMap((c) => [c.clientId, c.clientSecret])
      .filter((v): v is string => typeof v === 'string' && v.length > 0);
  }

  private safe(account: string, e: unknown, extra: string[] = []): string {
    const msg = scrub(errMessage(e), [...(this.knownSecrets.get(account) ?? []), ...this.builtinSecrets(), ...extra]);
    return msg.length > ERROR_MAX ? msg.slice(0, ERROR_MAX - 1) + '…' : msg;
  }

  private async readSecrets(account: string): Promise<AccountSecrets> {
    const s = (await this.deps.secrets.get(account)) ?? {};
    this.knownSecrets.set(account, secretValues(s));
    return s;
  }

  private async writeSecrets(account: string, s: AccountSecrets): Promise<void> {
    await this.deps.secrets.set(account, s);
    this.knownSecrets.set(account, [...new Set([...(this.knownSecrets.get(account) ?? []), ...secretValues(s)])]);
  }

  // ── connect / disconnect ─────────────────────────────────────────────────

  /**
   * Signs in (if the account is not already running) and starts the account's server.
   * A missing local command sets `not_installed` and resolves. Any other failure sets
   * `error` and rejects with a short message that carries no secret.
   */
  async connect(connectorId: string, fields: Record<string, string>): Promise<void> {
    const m = this.manifests.get(connectorId);
    if (!m) throw new Error(`Unknown connector "${connectorId}"`);
    const account = m.account;
    await this.cleanups.get(account)?.catch(() => {});
    const hadRecord = Boolean(this.deps.getConnections()[connectorId]);
    this.setStatus(connectorId, 'connecting');
    try {
      if (m.transport.type !== 'remote-mcp' && !this.deps.findExecutable(m.transport.command)) {
        this.setStatus(connectorId, 'not_installed');
        return;
      }
      const existing = this.runtimes.get(account);
      if (existing) await existing.ready.catch(() => {});
      const running = this.runtimes.get(account);
      const healthy = running?.client && running.up &&
        !this.recordedIds(account).some((id) => ['needs_auth', 'error'].includes(this.statusOf(id)));
      // Joining a running account (Calendar after Gmail) reuses its sign-in. A Reconnect, or
      // a connect that brings new credentials, always signs in again: new fields replace the old.
      const freshFields = Object.values(fields).some((v) => typeof v === 'string' && v.trim() !== '');
      if (healthy && !hadRecord && !freshFields && (await this.signInCovers(account))) {
        // Another connector of this account already signed in (with the union of scopes).
        this.writeRecord(m);
        this.setStatus(connectorId, 'connected');
        this.openAfterConnect(m);
        return;
      }
      if (running) await this.stopAccount(account);
      await signIn(this.signInCtx(), m, fields);
      this.writeRecord(m);
      await this.startAccount(account);
      if (this.statusOf(connectorId) === 'connected') this.openAfterConnect(m);
    } catch (e) {
      const msg = this.safe(account, e, Object.values(fields));
      // A failed connect leaves no record behind (as a failed sign-in does), and the whole
      // account shows the failure — startAccount had put its other connectors at connecting.
      if (!hadRecord) {
        const conns = this.deps.getConnections();
        if (conns[connectorId]) {
          delete conns[connectorId];
          this.deps.saveConnections(conns);
        }
      }
      this.setAccountStatus(account, 'error', msg);
      this.setStatus(connectorId, 'error', msg);
      this.deps.reportError(connectorId, `${m.name} could not connect`, msg);
      throw new Error(msg);
    }
  }

  /** E.g. a local pairing page. Only for a user-initiated connect, never a restore on start. */
  private openAfterConnect(m: ConnectorManifest): void {
    const url = m.setup?.openAfterConnect;
    if (!url) return;
    try { this.deps.openUrl(url); } catch { /* a browser that will not open must not fail the connect */ }
  }

  private writeRecord(m: ConnectorManifest): void {
    const conns = this.deps.getConnections();
    const prev = conns[m.id];
    conns[m.id] = { ...prev, connectorId: m.id, account: m.account, connectedAt: this.now() };
    this.deps.saveConnections(conns);
  }

  async disconnect(connectorId: string): Promise<void> {
    const m = this.manifests.get(connectorId);
    if (!m) return;
    await this.detach(m);
  }

  /**
   * Drops the record and status synchronously; if no connector of the account is left,
   * stops its runtime (removed from the map at once) and deletes its secrets. A connect
   * on that account waits for the cleanup, so it never races the delete.
   */
  private detach(m: ConnectorManifest): Promise<void> {
    const conns = this.deps.getConnections();
    if (conns[m.id]) {
      delete conns[m.id];
      this.deps.saveConnections(conns);
    }
    this.status.set(m.id, { status: 'disconnected' });
    let p: Promise<void> = Promise.resolve();
    if (this.recordedIds(m.account, conns).length === 0) {
      const account = m.account;
      p = (async () => {
        await this.stopAccount(account);
        await this.deps.secrets.delete(account);
        this.knownSecrets.delete(account);
        this.mcpTokenUrls.delete(account);
      })().finally(() => { if (this.cleanups.get(account) === p) this.cleanups.delete(account); });
      this.cleanups.set(account, p);
    }
    this.emit();
    return p.finally(() => this.emit());
  }

  setToolMode(connectorId: string, tool: string, mode: ToolMode): void {
    const conns = this.deps.getConnections();
    const rec = conns[connectorId];
    if (!rec) return;
    rec.toolModes = { ...rec.toolModes, [tool]: mode };
    this.deps.saveConnections(conns);
    this.emit();
  }

  // ── token refresh ────────────────────────────────────────────────────────

  private signInCtx(): SignInCtx {
    return {
      ops: this.ops,
      redirectPort: this.deps.redirectPort,
      openUrl: (u) => this.deps.openUrl(u),
      manifests: [...this.manifests.values()],
      read: (a) => this.readSecrets(a),
      write: (a, sec) => this.writeSecrets(a, sec),
      mcpTokenUrls: this.mcpTokenUrls,
      ...(this.deps.builtinClients ? { builtinClients: this.deps.builtinClients } : {}),
    };
  }

  /** Current secrets, refreshed first if the access token is (nearly) expired. One refresh per account at a time. */
  private fresh(account: string, m: ConnectorManifest): Promise<{ secrets: AccountSecrets; refreshed: boolean }> {
    const inflight = this.refreshing.get(account);
    if (inflight) return inflight;
    const p = refreshIfNeeded(this.signInCtx(), m, this.now()).finally(() => this.refreshing.delete(account));
    this.refreshing.set(account, p);
    return p;
  }

  /** Sign-in is dead: stop the server, mark every connector of the account, report once. */
  private async markNeedsAuth(account: string, detail?: string): Promise<void> {
    const ids = this.recordedIds(account);
    const already = ids.length > 0 && ids.every((id) => this.statusOf(id) === 'needs_auth');
    // Status first: a concurrent NeedsAuthError then sees it and does not report again.
    this.setAccountStatus(account, 'needs_auth', detail ?? 'Sign-in expired. Reconnect to continue.');
    await this.stopAccount(account);
    if (!already && ids[0]) {
      const name = this.manifests.get(ids[0])?.name ?? ids[0];
      this.deps.reportError(ids[0], `${name} needs to be signed in again`,
        detail ?? 'The saved sign-in was rejected (invalid_grant). Reconnect it in Integrations.');
    }
  }

  // ── account runtimes ─────────────────────────────────────────────────────

  private async startAccountReporting(account: string): Promise<void> {
    try {
      await this.startAccount(account);
    } catch (e) {
      const msg = this.safe(account, e);
      this.setAccountStatus(account, 'error', msg);
      const first = this.recordedIds(account)[0];
      if (first) this.deps.reportError(first, `${this.manifests.get(first)?.name ?? first} could not connect`, msg);
    }
  }

  /**
   * Starts the account's server and MCP client. Throws on failure (after cleaning up);
   * a missing command or a dead sign-in is a status, not a throw.
   */
  private async startAccount(account: string): Promise<void> {
    const m = this.accountManifest(account);
    if (!m) return;
    const rt: AccountRuntime = { client: null, proc: null, tools: [], ready: Promise.resolve(), up: false, stopping: false };
    let done!: () => void;
    rt.ready = new Promise<void>((r) => { done = r; });
    this.runtimes.set(account, rt);
    this.setAccountStatus(account, 'connecting');
    try {
      if (m.transport.type !== 'remote-mcp' && !this.deps.findExecutable(m.transport.command)) {
        this.runtimes.delete(account);
        this.setAccountStatus(account, 'not_installed');
        return;
      }
      let secrets: AccountSecrets;
      try {
        secrets = (await this.fresh(account, m)).secrets;
      } catch (e) {
        if (e instanceof NeedsAuthError) {
          this.runtimes.delete(account);
          await this.markNeedsAuth(account, e.detail);
          return;
        }
        throw e;
      }
      if (m.auth.kind === 'token' && !secrets.staticToken) {
        this.runtimes.delete(account);
        this.setAccountStatus(account, 'needs_auth', 'No saved token. Reconnect to continue.');
        return;
      }
      if (rt.stopping) return;
      const cfg = await this.serverConfig(account, m, secrets, rt);
      if (rt.stopping) return;
      const client = (this.deps.createClient ?? ((c: MCPServerConfig) => new MCPClient(c)))(cfg);
      rt.client = client;
      await client.connect();
      if (rt.stopping) { await client.disconnect().catch(() => {}); return; }
      rt.tools = client.getTools();
      client.onToolListChanged?.(() => { rt.tools = client.getTools(); this.emit(); });
      rt.up = true;
      this.setAccountStatus(account, 'connected');
    } catch (e) {
      // stop()/disconnect landed mid-start (daemon shutdown, a reconnect): the connect was cut
      // short on purpose ("MCP client disconnected"), so it is not a failure to report.
      if (rt.stopping) return;
      if (this.runtimes.get(account) === rt) await this.stopAccount(account);
      throw e;
    } finally {
      // stop()/disconnect may have landed mid-start, before proc was set: kill it here.
      if (rt.stopping) rt.proc?.kill();
      done();
    }
  }

  private async serverConfig(account: string, m: ConnectorManifest, s: AccountSecrets, rt: AccountRuntime): Promise<MCPServerConfig> {
    const name = `connector:${account}`;
    const headers = headersFor(m, s);
    const t = m.transport;
    if (t.type === 'remote-mcp') {
      return { name, transport: t.protocol === 'sse' ? 'sse' : 'http', url: t.url, headers: wireHeaders(m, s) };
    }

    const exe = this.deps.findExecutable(t.command) ?? t.command;
    // Credentials reach a local server only where its manifest templates them
    // ({{clientId}} in env, …), never by default; secrets only via env, never argv.
    const launch = renderLaunch(t, credentialVars(m, s, this.deps.builtinClients));
    // Only the allowlist plus what the manifest asks for — never the daemon's own env.
    const env = { ...baseEnv(), ...launch.env };
    let cwd: string | undefined;
    if (this.deps.stateDir) {
      cwd = this.deps.stateDir(account);
      mkdirSync(cwd, { recursive: true, mode: 0o700 });
    }
    const conns = this.deps.getConnections();
    const connectedAt = this.recordedIds(account, conns).map((id) => conns[id]!.connectedAt);
    const args = freezeUvx(t.command, launch.args, env, connectedAt.length ? Math.max(...connectedAt) : undefined);
    if (t.type === 'local-mcp') {
      return { name, transport: 'stdio', command: exe, args, env, inheritEnv: false, initializeTimeoutMs: PORT_WAIT_MS, ...(cwd ? { cwd } : {}) };
    }

    if (!(await (this.deps.portFree ?? isPortFree)(t.port))) {
      // Often this account's own server from a run that ended without its shutdown: stop that one
      // (proven by its marker) and carry on. Anyone else's process is left alone and named.
      const left = await (this.deps.clearLeftover ?? clearLeftover)(t.port, account);
      if (!left.free) {
        throw new Error(`Port ${t.port} is already in use${left.pid ? ` by another process (pid ${left.pid})` : ''} — another copy of this server may still be running.`);
      }
      console.log(`[YURI:connectors] stopped a leftover ${account} server (pid ${left.pid ?? '?'}) that still held port ${t.port}`);
    }
    const proc = (this.deps.spawnProcess ?? spawnLocalProcess)(exe, args, { ...env, [CONNECTOR_MARKER]: connectorMarker(account) }, cwd);
    rt.proc = proc;
    let exitCode: number | null | undefined;
    const exited = new Promise<never>((_, reject) => {
      proc.onExit((code) => {
        exitCode = code;
        reject(new Error(`the local server exited before it was ready (code ${code ?? 'none'})`));
        this.onProcessExit(account, rt, code);
      });
    });
    exited.catch(() => {});
    if (exitCode !== undefined) await exited;
    await Promise.race([(this.deps.waitForPort ?? waitForPort)(t.port), exited]);
    return { name, transport: 'http', url: `http://127.0.0.1:${t.port}${t.path}`, headers };
  }

  private onProcessExit(account: string, rt: AccountRuntime, code: number | null): void {
    if (rt.stopping || !rt.up || this.runtimes.get(account) !== rt) return;
    this.runtimes.delete(account);
    rt.stopping = true;
    rt.client?.disconnect().catch(() => {});
    const detail = `The local server stopped unexpectedly (exit code ${code ?? 'none'}). Reconnect to restart it.`;
    this.setAccountStatus(account, 'error', detail);
    const first = this.recordedIds(account)[0];
    if (first) this.deps.reportError(first, `${this.manifests.get(first)?.name ?? first} stopped`, detail);
  }

  private async stopAccount(account: string): Promise<void> {
    const rt = this.runtimes.get(account);
    if (!rt) return;
    this.runtimes.delete(account);
    rt.stopping = true;
    await rt.client?.disconnect().catch(() => {});
    rt.proc?.kill();
  }

  // ── tool index ───────────────────────────────────────────────────────────

  tools(): HubTool[] {
    const conns = this.deps.getConnections();
    const out: HubTool[] = [];
    for (const [account, rt] of this.runtimes) {
      if (!rt.up || !rt.client) continue;
      const connected = this.recordedIds(account, conns).filter((id) => this.statusOf(id) === 'connected');
      if (connected.length === 0) continue;
      const all = this.accountIds(account);
      for (const t of rt.tools) {
        const id = attributeTool(t.name, all, connected[0], (cid) => this.manifests.get(cid)?.toolMatch);
        if (!id || !connected.includes(id)) continue;
        const m = this.manifests.get(id)!;
        const override = conns[id]?.toolModes?.[t.name];
        out.push({
          name: `${id}__${t.name}`,
          connectorId: id,
          tool: t.name,
          description: t.description ?? '',
          inputSchema: t.inputSchema,
          mode: classifyTool({
            tool: t.name,
            ...(t.annotations ? { annotations: t.annotations } : {}),
            ...(m.toolPolicy ? { manifestPolicy: m.toolPolicy } : {}),
            ...(override ? { override } : {}),
          }),
        });
      }
    }
    return out;
  }

  searchTools(query: string, limit = 8): HubTool[] {
    return rankTools(this.tools(), query, limit);
  }

  views(): ConnectorView[] {
    const conns = this.deps.getConnections();
    const tools = this.tools();
    const all = [...this.manifests.values()];
    return all.map((m) => {
      const st = this.status.get(m.id);
      const builtinSignIn = Boolean(builtinClientFor(m, this.deps.builtinClients));
      const label = conns[m.id]?.label;
      let logo: string | undefined;
      try { logo = this.deps.logos?.get(m); } catch { /* no logo */ }
      return {
        manifest: maskSecrets(m),
        status: st?.status ?? 'disconnected',
        ...(st?.error ? { error: st.error } : {}),
        ...(label ? { label } : {}),
        redirectUri: redirectUri(this.deps, m),
        ...(logo ? { logo } : {}),
        tools: tools.filter((t) => t.connectorId === m.id).map((t) => ({ tool: t.tool, description: t.description, mode: t.mode })),
        builtinSignIn,
        ...(builtinSignIn ? { signInWith: signInLabel(m, all) } : {}),
      };
    });
  }

  // ── calls ────────────────────────────────────────────────────────────────

  /** Runs a tool through the policy. Every call, whatever its outcome, is reported via recordCall —
   *  except `quiet` ones: a background read (the Home calendar glance) that would otherwise put an
   *  Activity entry, and on failure a toast, on screen every few minutes. Policy and approvals are
   *  the same either way; the caller surfaces its own failures. */
  async callTool(
    name: string, args: Record<string, unknown>, who: Consumer, grant?: string, origin?: CallOrigin,
    opts: { quiet?: boolean } = {},
  ): Promise<{ ok: boolean; text: string }> {
    // A grant is never a tool argument: the endpoint lifts it out, and a stray copy is dropped here.
    if (STRAY_GRANT_ARG in args) { const { [STRAY_GRANT_ARG]: _g, ...rest } = args; args = rest; }
    const sep = name.indexOf('__');
    const call = { connectorId: sep > 0 ? name.slice(0, sep) : '', tool: sep > 0 ? name.slice(sep + 2) : name, who };
    let r: CallResult = { ok: false, text: '', outcome: 'failed' };
    try {
      r = await this.runTool(name, args, who, grant, origin);
      let text = r.text;
      if (!r.ok && this.deps.onToolFailure) {
        try { text = this.deps.onToolFailure(call.connectorId, text) ?? text; } catch { /* failure notices must not break connector calls */ }
      }
      return { ok: r.ok, text };
    } finally {
      try {
        if (!opts.quiet) this.deps.recordCall({ ...call, ok: r.ok, outcome: r.ok ? 'ok' : r.outcome });
      } catch { /* logging must not break a call */ }
    }
  }

  private autoApproved(grant: string, a: ConnectorApproval): boolean {
    try {
      return this.deps.autoApprove?.(grant, a) === true;
    } catch {
      return false; // a broken check must fall back to asking, never to running
    }
  }

  private async runTool(name: string, args: Record<string, unknown>, who: Consumer, grant?: string, origin?: CallOrigin): Promise<CallResult> {
    const t = this.tools().find((x) => x.name === name);
    if (!t) {
      const prefix = name.split('__')[0] ?? '';
      const m = this.manifests.get(prefix);
      if (m && this.statusOf(m.id) !== 'connected') {
        const why = this.statusOf(m.id) === 'needs_auth' ? 'needs to be signed in again' : 'is not connected';
        return { ok: false, outcome: 'unavailable', text: `${m.name} ${why}. The user can reconnect it in Integrations.` };
      }
      // Models guess names (`gmail__list_unread_messages` for search_gmail_messages); hand
      // back the closest real ones so the retry needs no extra search round-trip.
      const words = name.replace(/__/g, ' ').replace(/[_-]+/g, ' ');
      const sameConnector = this.searchTools(words, 50).filter((x) => !m || x.connectorId === m.id);
      const close = (sameConnector.length ? sameConnector : this.searchTools(words, 5)).slice(0, 5);
      const hint = close.length
        ? ` Closest tools: ${close.map((x) => x.name).join(', ')}. Pick one of these exact names, or search the connected tools.`
        : ' Search the connected tools for the right name.';
      return { ok: false, outcome: 'unknown_tool', text: `Unknown tool "${name}".${hint}` };
    }
    const m = this.manifests.get(t.connectorId)!;
    const account = m.account;

    // The user's own agents ask for every use, reads included, whatever the tool's mode.
    const yours = isYours(who);
    if (t.mode === 'ask' || yours) {
      const approval: ConnectorApproval = {
        connectorId: t.connectorId, connector: m.name, tool: t.tool, who, summary: describeAction(m.name, t.tool, args),
        ...(yours ? { once: true as const } : {}),
        ...(origin?.sessionId ? { sessionId: origin.sessionId } : {}),
        ...(origin?.jobHint ? { jobHint: origin.jobHint } : {}),
      };
      // A live routine grant stands in for the click — as `once`, never `always`. Never for "(yours)".
      const granted = !yours && !!grant && this.autoApproved(grant, approval);
      const reply = granted ? 'once' : await this.deps.approve(approval);
      if (reply === 'reject') return { ok: false, outcome: 'not_approved', text: NOT_APPROVED };
      if (reply === 'always' && !yours) this.setToolMode(t.connectorId, t.tool, 'free');
    }

    const unavailable = (text: string): CallResult => ({ ok: false, outcome: 'unavailable', text });
    let rt = this.runtimes.get(account);
    if (!rt?.client || !rt.up) return unavailable(`${m.name} is not connected right now.`);
    try {
      const { secrets, refreshed } = await this.fresh(account, this.accountManifest(account) ?? m);
      rt = this.runtimes.get(account);
      if (!rt?.client) return unavailable(`${m.name} is not connected right now.`);
      if (refreshed) rt.client.setHeaders(wireHeaders(this.accountManifest(account) ?? m, secrets));
    } catch (e) {
      if (e instanceof NeedsAuthError) {
        await this.markNeedsAuth(account, e.detail);
        return unavailable(`${m.name} needs to be signed in again. The user can reconnect it in Integrations.`);
      }
      const msg = this.safe(account, e);
      this.deps.reportError(t.connectorId, `${m.name} sign-in could not be refreshed`, msg);
      return unavailable(`Could not refresh the ${m.name} sign-in: ${msg}`);
    }

    const secrets = [...(this.knownSecrets.get(account) ?? []), ...this.builtinSecrets()];
    try {
      const r = await rt.client.callTool(t.tool, args);
      return { ok: !r?.isError, outcome: r?.isError ? 'failed' : 'ok', text: truncateResult(scrub(resultText(r), secrets)) };
    } catch (e) {
      return { ok: false, outcome: 'failed', text: truncateResult(scrub(`${m.name} ${t.tool} failed: ${errMessage(e)}`, secrets)) };
    }
  }
}
