import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  BrainServerStale,
  BrainVersionMismatch,
  KNOWN_NEWEST_MIGRATION,
  assertBrainSchema,
  brainConfigHash,
  ensureBrainServer,
  readBrainRoot,
  redactSecrets,
  serverSecrets,
  writeBrainRoot,
  stopBrainServer,
  stopLegacyV1Server,
  type BrainServerState,
  type RuntimeDeps,
} from './opencode-runtime';

const BIN = '/fake/opencode';
const ENV: NodeJS.ProcessEnv = { OPENCODE_PASSWORD: 'pw', OPENCODE_CONFIG_CONTENT: '{"plugins":"tok-1"}', OPENCODE_DB: '/db' };
let home: string;

const stateFile = () => path.join(home, '.yuri', 'opencode-brain.json');
function writeState(s: Partial<BrainServerState> = {}): BrainServerState {
  const state: BrainServerState = {
    pid: 111, port: 4196, url: 'http://127.0.0.1:4196', version: '2.6.3', instanceId: 'abc', startedAt: 1, configHash: brainConfigHash(ENV), ...s,
  };
  fs.mkdirSync(path.join(home, '.yuri'), { recursive: true });
  fs.writeFileSync(stateFile(), JSON.stringify(state));
  return state;
}

function makeDeps(over: Partial<RuntimeDeps> = {}): RuntimeDeps & { spawned: Array<{ args: string[]; env: NodeJS.ProcessEnv }> } {
  const spawned: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
  let t = 0;
  const deps: RuntimeDeps = {
    home,
    spawn: vi.fn((_bin, args, env) => {
      spawned.push({ args, env });
      return { pid: 222, onExit: () => {} };
    }),
    isAlive: vi.fn(() => false),
    envMarker: vi.fn(() => null),
    ownerMarker: vi.fn(() => null),
    listenerPid: vi.fn(() => null),
    freePort: vi.fn(async () => 5555),
    info: vi.fn(async () => ({ version: '2.6.3' })),
    kill: vi.fn(async () => {}),
    readPassword: () => 'pw',
    now: () => (t += 1000),
    newestMigration: vi.fn(() => KNOWN_NEWEST_MIGRATION),
    ...over,
  };
  return Object.assign(deps, { spawned });
}

beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-rt-')); });
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); vi.restoreAllMocks(); });

describe('ensureBrainServer', () => {
  it('reuses a live, ours, matching server that is the listener on its port', async () => {
    writeState();
    const deps = makeDeps({ isAlive: () => true, envMarker: () => 'abc', listenerPid: () => 111 });
    const r = await ensureBrainServer(deps, BIN, ENV);
    expect(r).toEqual({ url: 'http://127.0.0.1:4196', password: 'pw', reused: true });
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it('restarts, on the same port, a server started with other bearers (an unclean exit)', async () => {
    writeState();
    let listener: number | null = 111;
    const deps = makeDeps({ isAlive: () => true, envMarker: () => 'abc', listenerPid: () => listener });
    (deps.kill as ReturnType<typeof vi.fn>).mockImplementation(async () => { listener = null; });
    const fresh = { ...ENV, OPENCODE_CONFIG_CONTENT: '{"plugins":"tok-2"}' };
    const r = await ensureBrainServer(deps, BIN, fresh);
    expect(deps.kill).toHaveBeenCalledWith(111);
    expect(r).toMatchObject({ url: 'http://127.0.0.1:4196', reused: false });
    expect(deps.spawned[0].args).toContain('4196');
    const st = JSON.parse(fs.readFileSync(stateFile(), 'utf8')) as BrainServerState;
    expect(st.configHash).toBe(brainConfigHash(fresh));
    expect(st.configHash).not.toBe(brainConfigHash(ENV));
  });

  it('a record from before the config hash is restarted, not trusted', async () => {
    writeState({ configHash: undefined });
    const deps = makeDeps({ isAlive: () => true, envMarker: () => 'abc', listenerPid: () => 111 });
    (deps.kill as ReturnType<typeof vi.fn>).mockImplementation(async () => { (deps.listenerPid as any) = () => null; });
    const r = await ensureBrainServer(deps, BIN, ENV);
    expect(r.reused).toBe(false);
    expect(deps.kill).toHaveBeenCalledWith(111);
  });

  it('does not reuse a recorded pid that is alive and marked but not the listener', async () => {
    writeState();
    const deps = makeDeps({ isAlive: () => true, envMarker: (pid) => (pid === 111 ? 'abc' : null), listenerPid: () => null });
    const r = await ensureBrainServer(deps, BIN, ENV);
    expect(deps.kill).toHaveBeenCalledWith(111);
    expect(r.reused).toBe(false);
    expect(deps.spawned[0].args).toContain('4196');
  });

  it('restarts a server answering the wrong version', async () => {
    writeState();
    let spawnedYet = false;
    const deps = makeDeps({
      isAlive: () => true,
      envMarker: () => 'abc',
      info: vi.fn(async () => ({ version: spawnedYet ? '2.6.3' : '2.1.1' })),
    });
    (deps.spawn as ReturnType<typeof vi.fn>).mockImplementation(() => { spawnedYet = true; return { pid: 222, onExit: () => {} }; });
    const r = await ensureBrainServer(deps, BIN, ENV);
    expect(deps.kill).toHaveBeenCalledWith(111);
    expect(deps.spawn).toHaveBeenCalledTimes(1);
    expect(r.reused).toBe(false);
  });

  it('moves to a free port when 4196 is held by a stranger', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const deps = makeDeps({
      listenerPid: (p) => (p === 4196 ? 999 : null),
      envMarker: (pid) => (pid === 999 ? 'stranger' : null),
    });
    const r = await ensureBrainServer(deps, BIN, ENV);
    expect(deps.spawned[0].args).toEqual(['serve', '--hostname', '127.0.0.1', '--port', '5555']);
    expect(r.url).toBe('http://127.0.0.1:5555');
    expect(r.note).toBe("Port 4196 is in use by another server, so Yuri's opencode server uses port 5555.");
    expect(deps.kill).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
  });

  it('stops an unrecorded owner-marked server on its port (the daemon died mid-start) and takes the port back', async () => {
    let listener: number | null = 777;
    const deps = makeDeps({
      listenerPid: (p) => (p === 4196 ? listener : null),
      ownerMarker: (pid) => (pid === 777 ? 'yuri' : null),
      envMarker: (pid) => (pid === 777 ? 'lost-instance' : null),
    });
    (deps.kill as ReturnType<typeof vi.fn>).mockImplementation(async () => { listener = null; });
    const r = await ensureBrainServer(deps, BIN, ENV);
    expect(deps.kill).toHaveBeenCalledWith(777);
    expect(deps.freePort).not.toHaveBeenCalled();
    expect(deps.spawned[0].args).toContain('4196');
    expect(r).toMatchObject({ url: 'http://127.0.0.1:4196', reused: false });
    expect(r.note).toBeUndefined();
  });

  it('a healthy listener WITHOUT the owner marker is a stranger, however opencode-like it answers', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const deps = makeDeps({ listenerPid: (p) => (p === 4196 ? 888 : null), ownerMarker: () => undefined });
    const r = await ensureBrainServer(deps, BIN, ENV);
    expect(deps.kill).not.toHaveBeenCalled();
    expect(r.url).toBe('http://127.0.0.1:5555');
    expect(r.note).toBe("Port 4196 is in use by another server, so Yuri's opencode server uses port 5555.");
    expect(warn).toHaveBeenCalled();
  });

  it('every spawn carries the owner marker as well as its instance id', async () => {
    const deps = makeDeps();
    await ensureBrainServer(deps, BIN, ENV);
    expect(deps.spawned[0].env.YURI_OPENCODE_OWNER).toBe('yuri');
    expect(ENV.YURI_OPENCODE_OWNER).toBeUndefined();
  });

  it("redacts the password and every bearer from an early exit's log tail", async () => {
    const env: NodeJS.ProcessEnv = {
      OPENCODE_PASSWORD: 'server-password-123456',
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        plugins: [{ package: '/p', options: { endpoint: 'http://127.0.0.1:4198', token: 'plugin-token-abcdef' } }],
        mcp: { servers: { yuri: { type: 'remote', url: 'http://127.0.0.1:4198/mcp', headers: { Authorization: 'Bearer brain-token-zyxwvu' } } } },
      }),
      OPENCODE_DB: '/db',
    };
    const tail = [
      'config: {"token":"plugin-token-abcdef"} pw=server-password-123456',
      'mcp yuri: 401 with Authorization: Bearer brain-token-zyxwvu',
      'GET with Authorization: Basic b3BlbmNvZGU6c29tZXRoaW5n',
      'OPENCODE_PASSWORD=server-password-123456 crashed',
    ].join('\n');
    const deps = makeDeps({
      readPassword: () => 'server-password-123456',
      info: vi.fn(async () => null),
      spawn: vi.fn(() => ({ pid: 222, onExit: (cb: (code: number | null, tail: string) => void) => cb(1, tail) })),
    });
    const err = (await ensureBrainServer(deps, BIN, env).catch((e) => e)) as Error;
    expect(err.message).toMatch(/exited \(code 1\)/);
    for (const secret of ['server-password-123456', 'plugin-token-abcdef', 'brain-token-zyxwvu', 'b3BlbmNvZGU6c29tZXRoaW5n']) {
      expect(err.message).not.toContain(secret);
    }
    expect(err.message).toContain('crashed');
    expect(err.message).toContain('[redacted]');
  });

  it('waits for /api/info then records state 0600, marker on a copied env', async () => {
    const base = { ...ENV };
    let calls = 0;
    const deps = makeDeps({ info: vi.fn(async () => (++calls < 3 ? null : { version: '2.6.3' })) });
    const r = await ensureBrainServer(deps, BIN, base);
    expect(r.reused).toBe(false);
    expect(calls).toBe(3);
    const st = JSON.parse(fs.readFileSync(stateFile(), 'utf8')) as BrainServerState;
    expect(st).toMatchObject({ pid: 222, port: 4196, url: 'http://127.0.0.1:4196', version: '2.6.3' });
    expect(fs.statSync(stateFile()).mode & 0o777).toBe(0o600);
    expect(deps.spawned[0].env.YURI_OPENCODE_INSTANCE).toBe(st.instanceId);
    expect(base).toEqual(ENV);
  });

  it('reports a schema mismatch before spawning and does not retry-loop', async () => {
    const newest = vi.fn(() => '20270101000000_x');
    const deps = makeDeps({ newestMigration: newest });
    const err = await ensureBrainServer(deps, BIN, ENV).catch((e) => e);
    expect(err).toBeInstanceOf(BrainVersionMismatch);
    expect(err).toMatchObject({ schema: true, found: '20270101000000_x' });
    expect(deps.spawn).not.toHaveBeenCalled();
    await expect(ensureBrainServer(deps, BIN, ENV)).rejects.toBeInstanceOf(BrainVersionMismatch);
    expect(newest).toHaveBeenCalledTimes(1);
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it('assertBrainSchema reads the DB at most every 30 s and throws on a newer schema (pinned build)', async () => {
    let t = 0;
    let newest = KNOWN_NEWEST_MIGRATION;
    const read = vi.fn(() => newest);
    const deps = makeDeps({ newestMigration: read, now: () => t });
    await ensureBrainServer(deps, BIN, ENV);
    read.mockClear();
    assertBrainSchema(deps);
    t = 29_000;
    assertBrainSchema(deps);
    expect(read).toHaveBeenCalledTimes(1);
    newest = '20270101000000_x';
    t = 31_000;
    expect(() => assertBrainSchema(deps)).toThrow(BrainVersionMismatch);
    expect(read).toHaveBeenCalledTimes(2);
    // Latched: neither a re-read nor a pass within the latch.
    t = 40_000;
    expect(() => assertBrainSchema(deps)).toThrow(BrainVersionMismatch);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('assertBrainSchema holds nothing to a schema while no server of hers is up', () => {
    const deps = makeDeps({ newestMigration: vi.fn(() => '20270101000000_x') });
    expect(() => assertBrainSchema(deps)).not.toThrow();
  });

  describe("on the user's installed opencode", () => {
    const INSTALLED = { version: '2.9.1', pinned: false };
    const NEWER = '20270101000000_x';

    it('starts on a database newer than the pin knows, and expects the installed version back', async () => {
      const deps = makeDeps({ newestMigration: vi.fn(() => NEWER), info: vi.fn(async () => ({ version: '2.9.1' })) });
      const r = await ensureBrainServer(deps, BIN, ENV, undefined, INSTALLED);
      expect(r.reused).toBe(false);
      expect(deps.spawn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(fs.readFileSync(stateFile(), 'utf8'))).toMatchObject({ version: '2.9.1' });
      // That schema is the one it migrated to itself: nothing to refuse.
      expect(() => assertBrainSchema(deps)).not.toThrow();
    });

    it('a pinned refusal latched earlier does not block a start on the installed build', async () => {
      const deps = makeDeps({ newestMigration: vi.fn(() => NEWER), info: vi.fn(async () => ({ version: '2.9.1' })) });
      await expect(ensureBrainServer(deps, BIN, ENV)).rejects.toBeInstanceOf(BrainVersionMismatch);
      await expect(ensureBrainServer(deps, BIN, ENV, undefined, INSTALLED)).resolves.toMatchObject({ reused: false });
    });

    it('a server answering another version than the installed binary is stopped and named', async () => {
      const deps = makeDeps({ info: vi.fn(async () => ({ version: '2.6.3' })) });
      const err = await ensureBrainServer(deps, BIN, ENV, undefined, INSTALLED).catch((e) => e);
      expect(err).toBeInstanceOf(BrainVersionMismatch);
      expect(err).toMatchObject({ schema: false, found: '2.6.3' });
      expect(err.message).toContain('expected 2.9.1');
      expect(deps.kill).toHaveBeenCalledWith(222);
    });

    it('reuses her recorded server only while it still reports the installed version', async () => {
      writeState({ version: '2.9.1' });
      const live = { isAlive: () => true, envMarker: () => 'abc', listenerPid: () => 111 };
      const same = makeDeps({ ...live, info: vi.fn(async () => ({ version: '2.9.1' })) });
      expect((await ensureBrainServer(same, BIN, ENV, undefined, INSTALLED)).reused).toBe(true);
      // The user updated opencode while the daemon was down: the old server is replaced.
      let spawnedYet = false;
      const updated = makeDeps({ ...live, listenerPid: () => (spawnedYet ? null : 111), info: vi.fn(async () => ({ version: spawnedYet ? '2.10.0' : '2.9.1' })) });
      (updated.spawn as ReturnType<typeof vi.fn>).mockImplementation(() => { spawnedYet = true; return { pid: 222, onExit: () => {} }; });
      const r = await ensureBrainServer(updated, BIN, ENV, undefined, { version: '2.10.0', pinned: false });
      expect(r.reused).toBe(false);
      expect(updated.kill).toHaveBeenCalledWith(111);
    });

    it("a migration after her server started means the user's opencode was updated: stale, and a restart clears it", async () => {
      let t = 0;
      let newest = NEWER;
      const deps = makeDeps({ newestMigration: vi.fn(() => newest), now: () => t, info: vi.fn(async () => ({ version: '2.9.1' })) });
      await ensureBrainServer(deps, BIN, ENV, undefined, INSTALLED);
      assertBrainSchema(deps);
      newest = '20270202000000_y';
      t = 31_000;
      const err = (() => { try { assertBrainSchema(deps); } catch (e) { return e; } })();
      expect(err).toBeInstanceOf(BrainServerStale);
      expect(err).toMatchObject({ found: '20270202000000_y' });
      // Not latched, and gone once her server is stopped and started again on the updated binary.
      await stopBrainServer(deps);
      expect(() => assertBrainSchema(deps)).not.toThrow();
      await ensureBrainServer(deps, BIN, ENV, undefined, { version: '2.9.1', pinned: false });
      t = 100_000;
      expect(() => assertBrainSchema(deps)).not.toThrow();
    });
  });

  it('treats 503 "plugins did not finish activating" as not ready yet', async () => {
    let calls = 0;
    const deps = makeDeps({
      info: vi.fn(async () => {
        if (++calls <= 2) throw Object.assign(new Error('Location plugins did not finish activating'), { status: 503 });
        return { version: '2.6.3' };
      }),
    });
    await expect(ensureBrainServer(deps, BIN, ENV)).resolves.toMatchObject({ reused: false });
    expect(calls).toBe(3);
  });

  it('never treats a 200 HTML response as healthy', async () => {
    const deps = makeDeps({ info: vi.fn(async () => null), now: (() => { let t = 0; return () => (t += 20_000); })() });
    await expect(ensureBrainServer(deps, BIN, ENV)).rejects.toThrow(/did not become healthy/);
    expect(deps.kill).toHaveBeenCalledWith(222);
  });
});

describe('stopBrainServer', () => {
  it('stops a proven-ours server and removes the state file', async () => {
    writeState();
    const deps = makeDeps({ isAlive: () => true, envMarker: () => 'abc' });
    await stopBrainServer(deps);
    expect(deps.kill).toHaveBeenCalledWith(111);
    expect(fs.existsSync(stateFile())).toBe(false);
  });

  it('never stops a stranger now holding the recorded pid or port', async () => {
    writeState();
    const deps = makeDeps({ isAlive: () => true, envMarker: () => 'someone-else', listenerPid: () => 999, ownerMarker: () => 'yuri' });
    await stopBrainServer(deps);
    expect(deps.kill).not.toHaveBeenCalled();
    expect(fs.existsSync(stateFile())).toBe(false);
  });
});

describe('redactSecrets', () => {
  it('replaces known secrets and anything credential-shaped', () => {
    const out = redactSecrets('a long-secret-value b Bearer xyz.123 Authorization: raw-cred API_TOKEN=t0k', ['long-secret-value', 'short']);
    expect(out).toBe('a [redacted] b Bearer [redacted] Authorization: [redacted] API_TOKEN=[redacted]');
  });

  it("collects the server's secrets from its password and config content", () => {
    const env = {
      OPENCODE_PASSWORD: 'env-password-1234',
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ a: { token: 'tok-123456789' }, h: { headers: { Authorization: 'Bearer bearer-123456789' } }, url: 'http://not-a-secret' }),
    };
    expect(serverSecrets(env, 'read-password-1234').sort()).toEqual(
      ['Bearer bearer-123456789', 'bearer-123456789', 'env-password-1234', 'read-password-1234', 'tok-123456789'].sort(),
    );
    expect(serverSecrets({ OPENCODE_CONFIG_CONTENT: '{not json' })).toEqual([]);
  });
});

describe('stopLegacyV1Server', () => {
  const v1State = () => path.join(home, '.yuri', 'opencode-server.json');
  const v1Pw = () => path.join(home, '.yuri', 'opencode-server.password');
  function writeV1() {
    fs.mkdirSync(path.join(home, '.yuri'), { recursive: true });
    fs.writeFileSync(v1State(), JSON.stringify({ pid: 333, port: 4196, url: 'http://127.0.0.1:4196', version: '1.18.0', instanceId: 'old', startedAt: 1 }));
    fs.writeFileSync(v1Pw(), 'x');
  }

  it('only stops a proven-ours v1 server', async () => {
    writeV1();
    const stranger = makeDeps({ isAlive: () => true, envMarker: () => 'someone-else' });
    expect(await stopLegacyV1Server(stranger)).toBe(false);
    expect(stranger.kill).not.toHaveBeenCalled();

    writeV1();
    const ours = makeDeps({ isAlive: () => true, envMarker: () => 'old' });
    expect(await stopLegacyV1Server(ours)).toBe(true);
    expect(ours.kill).toHaveBeenCalledWith(333);
    expect(fs.existsSync(v1State())).toBe(false);
    expect(fs.existsSync(v1Pw())).toBe(false);
  });

  it('keeps the record when its pid is alive but its env could not be read (a transient ps failure)', async () => {
    writeV1();
    const deps = makeDeps({ isAlive: () => true, envMarker: () => undefined });
    expect(await stopLegacyV1Server(deps)).toBe(false);
    expect(deps.kill).not.toHaveBeenCalled();
    expect(fs.existsSync(v1State())).toBe(true);
    expect(fs.existsSync(v1Pw())).toBe(true);
  });

  it('drops the record of a v1 server that is gone', async () => {
    writeV1();
    const deps = makeDeps({ isAlive: () => false, envMarker: () => undefined });
    expect(await stopLegacyV1Server(deps)).toBe(false);
    expect(fs.existsSync(v1State())).toBe(false);
  });

  it('is a no-op without a v1 record', async () => {
    expect(await stopLegacyV1Server(makeDeps())).toBe(false);
  });
});

describe('root session record', () => {
  const rootFile = () => path.join(home, '.yuri', 'opencode-brain-root.json');
  const readFile = () => JSON.parse(fs.readFileSync(rootFile(), 'utf8'));

  it('keeps one root per directory, written 0600, read back only for the same db', () => {
    expect(readBrainRoot(home, '/db', '/a')).toBeNull();
    writeBrainRoot(home, '/db', '/a', 'ses_a');
    writeBrainRoot(home, '/db', '/b', 'ses_b');
    expect(fs.statSync(rootFile()).mode & 0o777).toBe(0o600);
    expect(readFile()).toEqual({ db: '/db', roots: { '/a': 'ses_a', '/b': 'ses_b' } });
    expect(readBrainRoot(home, '/db', '/a')).toBe('ses_a');
    expect(readBrainRoot(home, '/db', '/b')).toBe('ses_b');
    expect(readBrainRoot(home, '/db', '/c')).toBeNull();
    expect(readBrainRoot(home, '/other.db', '/a')).toBeNull();
    writeBrainRoot(home, '/db', '/a', 'ses_a2');
    expect(readFile().roots).toEqual({ '/a': 'ses_a2', '/b': 'ses_b' });
    fs.writeFileSync(rootFile(), '{not json');
    expect(readBrainRoot(home, '/db', '/a')).toBeNull();
  });

  it('reads an old single-root record as the root of the legacy (think) folder, and rewrites it on write', () => {
    fs.mkdirSync(path.join(home, '.yuri'), { recursive: true });
    fs.writeFileSync(rootFile(), JSON.stringify({ rootSessionId: 'ses_old', db: '/db' }));
    expect(readBrainRoot(home, '/db', '/think', '/think')).toBe('ses_old');
    expect(readBrainRoot(home, '/db', '/proj', '/think')).toBeNull();
    expect(readBrainRoot(home, '/db', '/think')).toBeNull(); // no legacy folder given: not guessed
    writeBrainRoot(home, '/db', '/proj', 'ses_proj', '/think');
    expect(readFile()).toEqual({ db: '/db', roots: { '/think': 'ses_old', '/proj': 'ses_proj' } });
  });

  it("a write drops another database's roots", () => {
    writeBrainRoot(home, '/old.db', '/a', 'ses_old');
    writeBrainRoot(home, '/db', '/b', 'ses_b');
    expect(readFile()).toEqual({ db: '/db', roots: { '/b': 'ses_b' } });
  });

  it('root ids survive stopBrainServer', async () => {
    writeState();
    writeBrainRoot(home, '/db', '/a', 'ses_root');
    await stopBrainServer(makeDeps());
    expect(fs.existsSync(stateFile())).toBe(false);
    expect(readBrainRoot(home, '/db', '/a')).toBe('ses_root');
  });
});
