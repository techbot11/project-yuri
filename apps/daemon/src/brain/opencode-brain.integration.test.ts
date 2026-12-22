/**
 * Live integration test against the REAL opencode her server would run here: your installed
 * opencode 2.x when there is one on the PATH (as in the app), else the pinned build
 * (OPENCODE_VERSION). YURI_IT_PINNED=1 forces the pinned build. Skipped unless YURI_OPENCODE_IT=1:
 *
 *   YURI_OPENCODE_IT=1 pnpm --filter @yuri/daemon exec vitest run src/brain/opencode-brain.integration.test.ts
 *
 * It never touches the user's own state: HOME (and XDG_CONFIG_HOME) is a fresh temp dir holding a
 * consistent COPY of the user's opencode DB and a SANITIZED copy of ~/.config/opencode (so config
 * sharing is exercised without the user's MCP servers or their credentials), the server
 * runs on free ports, and the temp dir is deleted at the end. The first run downloads the pinned
 * binary (~85 MB) into the temp home; YURI_IT_BINARY_CACHE=<dir> keeps a verified copy between runs.
 * Model prompts go only to a free `opencode/*` model; without one those checks are skipped.
 *
 * Env: YURI_IT_TMP (where the temp home goes, default os.tmpdir()), YURI_IT_SOURCE_HOME (whose DB
 * and config are copied, default the real home), YURI_IT_KEEP=1 (keep the temp home for debugging),
 * YURI_IT_LONG_ASK=1 (also run the ~6 min check that a plugin `ask` held past 300 s survives).
 */
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import Database from 'better-sqlite3';

const IT = process.env.YURI_OPENCODE_IT === '1';
const SOURCE_HOME = process.env.YURI_IT_SOURCE_HOME ?? os.homedir();
// Files of the user's config dir that are NOT copied: the service discovery record (a CLI in the
// temp home must never find the user's service) and the Antigravity plugin's account tokens
// (prompts never go to Google/Antigravity).
const CONFIG_SKIP = new Set(['service.json', 'antigravity-accounts.json']);
/** Config files opencode reads; each is copied only after `sanitizeConfig`. */
const CONFIG_FILES = new Set(['opencode.json', 'opencode.jsonc', 'config.json']);
/** Backups of those (`opencode.json.bak-…`, `opencode.json.rea.backup`) hold the same secrets and are never read. */
const isConfigBackup = (rel: string) => /^(opencode|config)\.jsonc?\./.test(rel);

/**
 * The copied config keeps what config sharing needs (plugins, agents, providers' models) and drops
 * what would bring the user's live integrations into the test: every MCP server (their headers and
 * OAuth carry bearers) and providers' API keys / headers. A stub `yuri-notch` entry (no secret, a
 * dead port) stays so ruling 12's override is still exercised. Returns null for a file that is not
 * plain JSON (a commented .jsonc): it is left out rather than copied unsanitized.
 */
function sanitizeConfig(text: string): string | null {
  let cfg: any;
  try { cfg = JSON.parse(text); } catch { return null; }
  if (!cfg || typeof cfg !== 'object') return null;
  const hadNotch = !!(cfg.mcp?.servers?.['yuri-notch'] ?? cfg.mcp?.['yuri-notch']);
  delete cfg.mcp;
  if (hadNotch) cfg.mcp = { servers: { 'yuri-notch': { type: 'remote', url: 'http://127.0.0.1:9/mcp' } } };
  for (const p of Object.values<any>(cfg.provider ?? {})) {
    if (p?.options && typeof p.options === 'object') {
      for (const k of ['apiKey', 'headers', 'token', 'accessToken']) delete p.options[k];
    }
  }
  return JSON.stringify(cfg, null, 2);
}

type Brain = import('./opencode-brain').OpencodeBrain;
type Client = import('./opencode-client').OpenCodeClient;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}

function listening(port: number): boolean {
  try {
    return execFileSync('lsof', ['-t', '-nP', '-a', `-iTCP:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8' }).trim() !== '';
  } catch {
    return false;
  }
}

/** Retries a read until `ok` (v2 answers 503 / empty lists while plugins activate, spike S2). */
async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  let last: T | undefined;
  for (;;) {
    try {
      last = await read();
      if (ok(last)) return last;
    } catch { /* not ready */ }
    if (Date.now() > end) return last as T;
    await sleep(500);
  }
}

describe.skipIf(!IT)('opencode brain against the real opencode', () => {
  const realHome = process.env.HOME;
  const realXdgConfig = process.env.XDG_CONFIG_HOME;
  const realPath = process.env.PATH;
  /** Puts an env var back as it was: deleted when it was unset (assigning undefined stores "undefined"). */
  const restoreEnv = (key: string, value: string | undefined) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  let home = '';
  let brain: Brain;
  let client: Client;
  let thinkDir = '';
  let serverPort = 0;
  let endpoint: { url: string; baseUrl: string; token: string; close(): Promise<void> };
  const pluginCalls: Array<{ method: string; body: any }> = [];
  /** How long the stub `ask` waits before answering (the long-ask check sets it). */
  let askDelayMs = 0;
  const askLog: Array<{ at: number; event: string }> = [];
  let freeModel: { providerID: string; modelID: string } | null = null;
  /** What the stub hub finds and runs; empty except inside the routine-prompt check. */
  let hubTools: any[] = [];
  const hubCalls: Array<{ kind: 'search' | 'call'; name: string }> = [];
  const rt: { db: string; readBrainRoot: (h: string, db: string, dir: string) => string | null } = { db: '', readBrainRoot: () => null };

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(process.env.YURI_IT_TMP ?? os.tmpdir(), 'yuri-it-'));
    // A consistent copy of the user's DB (read-only source; WAL contents included).
    const srcDb = path.join(SOURCE_HOME, '.local', 'share', 'opencode', 'opencode.db');
    const dstDb = path.join(home, '.local', 'share', 'opencode', 'opencode.db');
    fs.mkdirSync(path.dirname(dstDb), { recursive: true });
    if (fs.existsSync(srcDb)) {
      const src = new Database(srcDb, { readonly: true, fileMustExist: true });
      try { await src.backup(dstDb); } finally { src.close(); }
    }
    const srcCfg = path.join(SOURCE_HOME, '.config', 'opencode');
    const dstCfg = path.join(home, '.config', 'opencode');
    if (fs.existsSync(srcCfg)) {
      fs.cpSync(srcCfg, dstCfg, {
        recursive: true,
        filter: (p) => {
          const rel = path.relative(srcCfg, p);
          return !CONFIG_SKIP.has(rel) && !CONFIG_FILES.has(rel) && !isConfigBackup(rel);
        },
      });
      for (const name of CONFIG_FILES) {
        const src = path.join(srcCfg, name);
        if (!fs.existsSync(src)) continue;
        const clean = sanitizeConfig(fs.readFileSync(src, 'utf8'));
        if (clean !== null) fs.writeFileSync(path.join(dstCfg, name), clean, { mode: 0o600 });
      }
    }
    // Everything below (os.homedir(), the server's own config lookup) follows HOME. XDG_CONFIG_HOME
    // is pinned too: the spawned server inherits it, and a user-set one would point at the real config.
    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = path.join(home, '.config');
    // The pinned build only: with no opencode on the PATH (and none in the temp home), nothing is "installed".
    if (process.env.YURI_IT_PINNED === '1') {
      process.env.PATH = (process.env.PATH ?? '').split(path.delimiter).filter((d) => !fs.existsSync(path.join(d, 'opencode'))).join(path.delimiter);
    }
    serverPort = await freePort();
    fs.mkdirSync(path.join(home, '.yuri'), { recursive: true });
    fs.writeFileSync(path.join(home, '.yuri', 'config.json'), JSON.stringify({ opencode: { port: serverPort } }));

    const cache = process.env.YURI_IT_BINARY_CACHE;
    const { OPENCODE_VERSION, brainBinaryPath } = await import('./opencode-binary');
    if (cache && fs.existsSync(path.join(cache, 'opencode'))) {
      const bin = brainBinaryPath(home, OPENCODE_VERSION);
      fs.mkdirSync(path.dirname(bin), { recursive: true });
      fs.copyFileSync(path.join(cache, 'opencode'), bin);
      fs.chmodSync(bin, 0o755);
    }

    const { startConnectorEndpoint } = await import('../connectors/endpoint');
    const record = (method: string) => async (...args: unknown[]) => {
      pluginCalls.push({ method, body: args });
      return method === 'brief' ? 'YURI-IT brief: if the user asks for the codeword, the codeword is PAPAYA.' : `ok:${method}`;
    };
    endpoint = await startConnectorEndpoint(
      {
        tools: () => [],
        searchTools: (q: string) => { hubCalls.push({ kind: 'search', name: q }); return hubTools; },
        callTool: async (name: string) => {
          hubCalls.push({ kind: 'call', name });
          return hubTools.some((t) => t.name === name) ? { ok: true, text: 'IT-MAIL: 17 unread emails.' } : { ok: true, text: 'ok' };
        },
      } as any,
      undefined,
      {
        pluginToken: 'it-plugin-token',
        brainToken: 'it-brain-token',
        plugin: {
          brief: record('brief'), recall: record('recall'), remember: record('remember'), person: record('person'),
          notesSearch: record('notes.search'), noteRead: record('note.read'), noteUpdate: record('note.update'),
          notify: record('notify'), delegate: record('delegate'),
          ask: async (sessionID: string, question: string, signal?: AbortSignal) => {
            pluginCalls.push({ method: 'ask', body: [sessionID, question] });
            const t0 = Date.now();
            askLog.push({ at: 0, event: 'asked' });
            signal?.addEventListener('abort', () => askLog.push({ at: Date.now() - t0, event: 'plugin hung up' }), { once: true });
            if (askDelayMs) await sleep(askDelayMs);
            askLog.push({ at: Date.now() - t0, event: 'answered' });
            return askDelayMs ? 'IT-LONG-ANSWER-KIWI' : 'ok:ask';
          },
          grantCheck: (sessionID: string, action: string, resources: string[]) => {
            pluginCalls.push({ method: 'grant.check', body: [sessionID, action, resources] });
            return { allow: false };
          },
        } as any,
      },
    );

    const { OpencodeBrain } = await import('./opencode-brain');
    const { userOpencodeDb } = await import('./brain-config');
    const runtime = await import('./opencode-runtime');
    rt.db = userOpencodeDb(home);
    rt.readBrainRoot = runtime.readBrainRoot;
    brain = new OpencodeBrain({ home });
    brain.setBrainEndpoint({ mcpUrl: endpoint.url, token: 'it-brain-token', pluginToken: 'it-plugin-token', base: endpoint.baseUrl });
    thinkDir = path.join(home, '.yuri', 'workspace');
  }, 10 * 60_000);

  afterAll(async () => {
    try { await brain?.shutdown(); } catch { /* reported by the last test */ }
    try { await endpoint?.close(); } catch { /* ignore */ }
    const cache = process.env.YURI_IT_BINARY_CACHE;
    if (cache && home) {
      const { brainBinaryPath } = await import('./opencode-binary');
      const bin = brainBinaryPath(home);
      if (fs.existsSync(bin) && !fs.existsSync(path.join(cache, 'opencode'))) {
        fs.mkdirSync(cache, { recursive: true });
        fs.copyFileSync(bin, path.join(cache, 'opencode'));
      }
    }
    restoreEnv('HOME', realHome);
    restoreEnv('XDG_CONFIG_HOME', realXdgConfig);
    restoreEnv('PATH', realPath);
    if (home && process.env.YURI_IT_KEEP !== '1') fs.rmSync(home, { recursive: true, force: true });
  }, 60_000);

  test('the installed opencode (else the pinned build, fetched into ~/.yuri) runs her server through ensureBrainServer', async () => {
    const { OPENCODE_VERSION, findInstalledOpencode, realBinaryDeps } = await import('./opencode-binary');
    const installed = await findInstalledOpencode(home, realBinaryDeps());
    if (process.env.YURI_IT_PINNED === '1') expect(installed).toBeNull();
    console.log(`[IT] her server runs ${installed ? `the installed opencode ${installed.version} (${installed.bin})` : `the pinned opencode ${OPENCODE_VERSION}`}`);
    const c = await brain.ensureServer();
    expect(c, `start failed: ${JSON.stringify(brain.status)}`).not.toBeNull();
    client = c!;
    expect(brain.status).toEqual({ state: 'ready', binary: installed?.bin ?? path.join(home, '.yuri', 'opencode', OPENCODE_VERSION, 'opencode') });
    expect(listening(serverPort)).toBe(true);
    const web = await brain.webAccess();
    expect(web?.url).toBe(`http://127.0.0.1:${serverPort}`);
  }, 10 * 60_000);

  test('GET /api/plugin shows the yuri plugin active', async () => {
    const res: any = await until(
      () => client.plugin.list({ location: { directory: thinkDir } }),
      (r: any) => Array.isArray(r?.data) && r.data.some((p: any) => p?.id === 'yuri' && p.state?.status !== 'pending'),
    );
    const yuri = res?.data?.find((p: any) => p?.id === 'yuri');
    expect(yuri?.state, JSON.stringify(res?.data?.map((p: any) => ({ id: p.id, state: p.state })))).toEqual({ status: 'active' });
  }, 60_000);

  test("ruling 12: the user's yuri-notch MCP is disabled or absent, and Yuri's own yuri MCP connects", async () => {
    const res: any = await until(
      () => client.mcp.list({ location: { directory: thinkDir } }),
      (r: any) => Array.isArray(r?.data) && r.data.find((m: any) => m?.name === 'yuri')?.status?.status === 'connected',
    );
    const byName = new Map<string, any>((res?.data ?? []).map((m: any) => [m.name, m]));
    expect(byName.get('yuri')?.status?.status).toBe('connected');
    const notch = byName.get('yuri-notch');
    expect(notch === undefined || notch.status?.status === 'disabled', JSON.stringify(notch)).toBe(true);
  }, 60_000);

  test('ruling 8: createSession makes a child of the recorded root', async () => {
    const id = await brain.createSession({ directory: thinkDir, kind: 'think', profile: 'readonly', title: 'it probe' });
    const root = rt.readBrainRoot(home, rt.db, thinkDir);
    expect(root).toBeTruthy();
    const info: any = await client.session.get({ sessionID: id });
    expect(info.parentID).toBe(root);
    expect(info.metadata?.yuri).toEqual({ owner: 'yuri', kind: 'think' });
    const r: any = await client.session.get({ sessionID: root! });
    expect(r.parentID ?? null).toBeNull();
    expect(r.metadata?.yuri).toEqual({ owner: 'yuri', kind: 'root' });
  }, 60_000);

  // v2 runs a child in its PARENT's folder (whatever location it is created with), so a single
  // root put every session of hers in the think folder. One root per folder fixes that.
  test('a job session for folder X runs in X, under a root of its own in X', async () => {
    const dirX = path.join(home, 'project-x');
    fs.mkdirSync(dirX, { recursive: true });
    const same = (a: unknown, b: string) => typeof a === 'string' && (a === b || fs.realpathSync(a) === fs.realpathSync(b));
    const id = await brain.createSession({ directory: dirX, kind: 'job', profile: 'readonly', title: 'it folder probe' });
    const info: any = await client.session.get({ sessionID: id });
    expect(same(info.location?.directory, dirX), `job location ${JSON.stringify(info.location)} (asked ${dirX})`).toBe(true);
    const rootX = rt.readBrainRoot(home, rt.db, dirX);
    expect(rootX).toBeTruthy();
    expect(rootX).not.toBe(rt.readBrainRoot(home, rt.db, thinkDir));
    expect(info.parentID).toBe(rootX);
    const r: any = await client.session.get({ sessionID: rootX! });
    expect(r.parentID ?? null).toBeNull();
    expect(r.metadata?.yuri).toEqual({ owner: 'yuri', kind: 'root' });
    expect(same(r.location?.directory, dirX), JSON.stringify(r.location)).toBe(true);
    // A second session in X reuses X's root.
    const id2 = await brain.createSession({ directory: dirX, kind: 'think', profile: 'readonly', title: 'it folder probe 2' });
    expect(((await client.session.get({ sessionID: id2 })) as any).parentID).toBe(rootX);
  }, 60_000);

  test('a free opencode/* model is available for the prompt checks', async () => {
    // model.list answers 503 until every plugin finished activating (the user's npm plugins install first).
    const res: any = await until(() => client.model.list({ location: { directory: thinkDir } }), (r: any) => Array.isArray(r?.data), 120_000);
    const list: any[] = Array.isArray(res?.data) ? res.data : [];
    const free = list.filter((m) => m?.providerID === 'opencode' && /free/.test(String(m.id)) && m.enabled !== false);
    // YURI_IT_MODEL=<id> picks one of the free models (still free only), e.g. the one a real run failed on.
    const pick = free.find((m) => m.id === process.env.YURI_IT_MODEL) ?? free.find((m) => /deepseek/.test(m.id)) ?? free[0];
    if (pick) freeModel = { providerID: 'opencode', modelID: pick.id };
  }, 150_000);

  // Debugging aid: YURI_IT_HOLD=<seconds> keeps the server up and writes how to reach it to
  // <temp home>/it-server.json (0600), for poking at it by hand while the test waits.
  test.runIf(!!process.env.YURI_IT_HOLD)('hold the server for manual probing', async () => {
    const web = await brain.webAccess();
    fs.writeFileSync(path.join(home, 'it-server.json'), JSON.stringify({ ...web, thinkDir, endpoint: endpoint.baseUrl, rootId: rt.readBrainRoot(home, rt.db, thinkDir) }), { mode: 0o600 });
    await sleep(Number(process.env.YURI_IT_HOLD) * 1000);
  }, 2 * 60 * 60_000);

  test("the config-level `permissions` key reaches every agent's ruleset (yuri_* allowed without a session rule)", async () => {
    const res: any = await client.agent.list({ location: { directory: thinkDir } });
    const agents: any[] = Array.isArray(res?.data) ? res.data : [];
    expect(agents.map((a) => a?.id)).toContain('build');
    for (const agent of agents) {
      expect(agent?.permissions, `agent ${agent?.id}: ${JSON.stringify(agent)}`).toContainEqual({ action: 'yuri_*', resource: '*', effect: 'allow' });
    }
  }, 60_000);

  test('carried shapes: session.list finds the root; active / permission / form lists', async () => {
    const root = rt.readBrainRoot(home, rt.db, thinkDir)!;
    const listed: any = await client.session.list({ parentID: null, directory: thinkDir, search: 'Yuri', archived: false, limit: 50 } as any);
    expect(Array.isArray(listed?.data)).toBe(true);
    expect(listed.data.map((x: any) => x.id)).toContain(root);
    expect(listed.data.every((x: any) => !x.parentID)).toBe(true);
    const active: any = await client.session.active();
    // A plain record keyed by session id (the brain reads `sid in active`), not {data}.
    expect(active && typeof active === 'object' && !Array.isArray(active) && !('data' in active)).toBe(true);
    const perms: any = await client.permission.request.list({ location: { directory: thinkDir } });
    expect(Array.isArray(perms?.data)).toBe(true);
    const forms: any = await client.form.list({ location: { directory: thinkDir } });
    expect(Array.isArray(forms?.data)).toBe(true);
  }, 60_000);

  test('the first prompt asks the stub endpoint for the brief, and a readonly shell call round-trips an approval', async (ctx) => {
    if (!freeModel) return ctx.skip();
    brain.configure(freeModel);
    const asked: any[] = [];
    const seen: { active?: any; pending?: any } = {};
    brain.onPermission = (req) => {
      asked.push(req);
      void (async () => {
        // While it waits: what the brain's reconcile reads.
        seen.active = await client.session.active().catch((e) => String(e));
        seen.pending = await client.permission.request.list({ location: { directory: thinkDir } }).catch((e) => String(e));
        await brain.replyPermission(req.id, 'once');
      })();
    };
    let sessionId = '';
    const text = await brain.runJob(
      'Use the shell tool to run exactly this command: echo yuri-it-probe . Then reply with the command output only.',
      thinkDir,
      { profile: 'readonly', timeoutMs: 4 * 60_000, onSession: (s) => { sessionId = s; } },
    );
    brain.onPermission = null;
    expect(pluginCalls.some((c) => c.method === 'brief' && c.body[0] === sessionId)).toBe(true);
    const shell = asked.find((r) => r.sessionId === sessionId);
    expect(shell, JSON.stringify(asked)).toBeTruthy();
    expect(JSON.stringify(shell)).toContain('echo yuri-it-probe');
    expect(text).toContain('yuri-it-probe');
    expect(brain.listPermissions().some((p) => p.id === shell.id)).toBe(false);
    expect(seen.active?.[sessionId]?.type, JSON.stringify(seen.active)).toBe('running');
    expect(seen.pending?.data?.map((p: any) => p.id), JSON.stringify(seen.pending)).toContain(shell.id);
  }, 5 * 60_000);

  test('the plugin namespace and the yuri MCP share `tools.yuri`, both callable without an approval', async (ctx) => {
    if (!freeModel) return ctx.skip();
    const before = pluginCalls.length;
    const asked: any[] = [];
    brain.onPermission = (req) => { asked.push(req); void brain.replyPermission(req.id, 'reject'); };
    const text = await brain.runJob(
      'Call the execute tool with exactly this code: ' +
        'return JSON.stringify({ keys: Object.keys(tools.yuri ?? {}), recall: await tools.yuri.recall({ query: "coffee" }), find: await tools.yuri.find_connected_tools({ query: "email" }) }) ' +
        '. Then repeat its output verbatim.',
      thinkDir,
      { profile: 'readonly', timeoutMs: 4 * 60_000 },
    );
    brain.onPermission = null;
    expect(asked).toEqual([]);
    for (const k of ['find_connected_tools', 'use_connected_tool', 'recall', 'remember', 'ask_user', 'delegate']) expect(text).toContain(k);
    // The plugin tool reached the stub (its AbortSignal.any/timeout path ran in opencode's runtime).
    expect(pluginCalls.slice(before).some((c) => c.method === 'recall')).toBe(true);
    expect(text).toContain('No matching connected tools');
  }, 5 * 60_000);

  // 2026-12-22: told only "find_connected_tools / use_connected_tool", a free model never tried
  // `tools.yuri` and reported that no mail tools were configured. The prompt must get it there alone.
  test('a routine prompt alone leads the model to find and run a connected tool', async (ctx) => {
    if (!freeModel) return ctx.skip();
    brain.configure(freeModel);
    const { buildRunPrompt } = await import('../routines/output');
    hubTools = [{
      name: 'gmail__count_unread', connectorId: 'gmail', tool: 'count_unread', mode: 'free',
      description: 'Counts the unread emails in the inbox.', inputSchema: { type: 'object', properties: {} },
    }];
    const before = hubCalls.length;
    const asked: any[] = [];
    brain.onPermission = (req) => { asked.push(req); void brain.replyPermission(req.id, 'reject'); };
    const now = Date.now();
    let text = '';
    try {
      text = await brain.runJob(
        buildRunPrompt({ name: 'IT inbox', instruction: 'Say how many unread emails I have.', allowChanges: false, scheduledFor: now, late: false, now }),
        thinkDir,
        { profile: 'readonly', timeoutMs: 4 * 60_000 },
      );
    } catch (err) {
      text = `ERROR: ${(err as Error).message}`;
    } finally {
      brain.onPermission = null;
      hubTools = [];
    }
    const calls = hubCalls.slice(before);
    const trace = `${freeModel.modelID}: ${JSON.stringify(calls)} asked ${asked.length} → ${JSON.stringify(text.slice(0, 300))}`;
    console.log(`[IT] routine prompt: ${trace}`);
    expect(calls.some((c) => c.kind === 'search'), trace).toBe(true);
    expect(calls.some((c) => c.kind === 'call' && c.name === 'gmail__count_unread'), trace).toBe(true);
    expect(text, trace).toContain('17');
  }, 5 * 60_000);

  test('the brief reaches the model', async (ctx) => {
    if (!freeModel) return ctx.skip();
    const answer = await brain.consult('What is the codeword? Reply with the codeword only.', '', { timeoutMs: 120_000 });
    expect(answer.toUpperCase()).toContain('PAPAYA');
  }, 5 * 60_000);

  // Final review #7: `ask` holds one plugin HTTP request open up to 5 min 10 s, `delegate` up to
  // 10 min 30 s. This checks whether a request held past 300 s survives inside opencode's runtime
  // (its fetch, and the codemode `execute` around the tool call). 305 s: past undici's 300 s, inside
  // the plugin's own 310 s cap for `ask` (a 320 s stub was cut by that cap at 310 s, not earlier).
  test.runIf(process.env.YURI_IT_LONG_ASK === '1')('a plugin ask answered after 305 s still reaches the model', async (ctx) => {
    if (!freeModel) return ctx.skip();
    brain.configure(freeModel);
    askDelayMs = 305_000;
    askLog.length = 0;
    const t0 = Date.now();
    let text = '';
    try {
      text = await brain.runJob(
        'Call the execute tool with exactly this code: return await tools.yuri.ask_user({ question: "it-long" }) . ' +
          'It may take several minutes to return; wait for it. Then reply with its output verbatim and nothing else.',
        thinkDir,
        { profile: 'readonly', timeoutMs: 9 * 60_000 },
      );
    } catch (err) {
      text = `ERROR: ${(err as Error).message}`;
    } finally {
      askDelayMs = 0;
    }
    const trace = `long ask after ${Math.round((Date.now() - t0) / 1000)}s: ${JSON.stringify(askLog)} → ${JSON.stringify(text.slice(0, 300))}`;
    expect(askLog.some((e) => e.event === 'plugin hung up'), trace).toBe(false);
    expect(text, trace).toContain('IT-LONG-ANSWER-KIWI');
  }, 10 * 60_000);

  test('stopBrainServer (via shutdown) leaves no listener', async () => {
    await brain.shutdown();
    await sleep(500);
    expect(listening(serverPort)).toBe(false);
  }, 60_000);
});
