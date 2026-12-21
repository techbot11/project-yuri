import { execFileSync, spawn } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import Database from 'better-sqlite3';
import { OPENCODE_VERSION } from './opencode-binary';
import { userOpencodeDb } from './brain-config';

/**
 * Yuri's OWN `opencode serve` (the user's installed opencode 2.x, else the pinned build; private
 * env), separate from any server the user runs. Decision logic goes through `RuntimeDeps` so it is testable without a
 * real opencode. `stopLegacyV1Server` retires the v1 shared server (`~/.yuri/opencode-server.json`)
 * that earlier versions of Yuri left running.
 */

/** 4096 is the user's own `opencode serve` default, so Yuri stays off it. */
export const BRAIN_PORT_DEFAULT = 4196;

/** The newest migration id the pinned build (OPENCODE_VERSION) writes; only the pinned fallback is held to it. */
export const KNOWN_NEWEST_MIGRATION = '20261211112203_session_asset';

export interface BrainServerState {
  pid: number;
  port: number;
  url: string;
  version: string;
  instanceId: string;
  startedAt: number;
  /**
   * sha256 of the env that shapes the running server (its config content, which carries the
   * per-daemon-process plugin and MCP bearers, and its DB). A server started by an earlier daemon
   * that exited uncleanly holds stale bearers, so a mismatch is restarted, never reused.
   */
  configHash?: string;
}

/**
 * The brain's root sessions, one per folder, in their own file so stopping the server never
 * loses them. One per folder because a v2 child runs in its PARENT's folder whatever location
 * it is created with (and `session.move` on a child does not change it), so a single root would
 * put every session of hers in that root's folder.
 */
export interface BrainRootRecord {
  /** The OPENCODE_DB they live in; a record for another database is ignored. */
  db: string;
  /** folder (as given, path.resolve'd) → root session id */
  roots: Record<string, string>;
}

export interface RuntimeDeps {
  /** ~/.yuri lives under it */
  home: string;
  /** Spawns detached from `home` (never `--service`); onExit reports an early death with the log tail. */
  spawn: (bin: string, args: string[], env: NodeJS.ProcessEnv) => { pid: number; onExit: (cb: (code: number | null, stderrTail: string) => void) => void };
  isAlive: (pid: number) => boolean;
  /**
   * The YURI_OPENCODE_INSTANCE value in the process env; null when it has none, undefined when
   * the env could not be read (ps failed). Never log the env (it holds the password).
   */
  envMarker: (pid: number) => string | null | undefined;
  /** The YURI_OPENCODE_OWNER value in the process env, same null/undefined meaning as envMarker. */
  ownerMarker: (pid: number) => string | null | undefined;
  /** The pid LISTENING on the port, or null — may differ from the spawned pid. */
  listenerPid: (port: number) => number | null;
  freePort: () => Promise<number>;
  /** GET /api/info. null = not a healthy opencode (refused, HTML, bad JSON); throws on 503 "not ready". */
  info: (url: string, password: string) => Promise<{ version: string } | null>;
  /** SIGTERM, then SIGKILL after 3 s */
  kill: (pid: number) => Promise<void>;
  readPassword: () => string;
  now: () => number;
  /** max(id) of the user's opencode `migration` table, or null when the DB or table is absent. */
  newestMigration: () => string | null;
}

export class BrainVersionMismatch extends Error {
  constructor(readonly found: string | null, readonly schema: boolean, message?: string, expected: string = OPENCODE_VERSION) {
    super(message ?? (schema
      ? `The opencode database is newer (${found}) than the pinned opencode ${OPENCODE_VERSION} understands, and no installed opencode 2.x was found to run instead; Yuri's server was not started.`
      : `Yuri's opencode server reports version ${found ?? 'unknown'}, expected ${expected}.`));
    this.name = 'BrainVersionMismatch';
  }
}

/**
 * Her server runs the user's INSTALLED opencode, and the shared database has been migrated since
 * it started: the user's opencode was updated and run. Not an outage — the fix is a restart of her
 * server, which then runs the updated binary. `found` is the database's newest migration.
 */
export class BrainServerStale extends Error {
  constructor(readonly found: string) {
    super(`The opencode database was migrated (${found}) after Yuri's server started; it needs a restart on the updated opencode.`);
    this.name = 'BrainServerStale';
  }
}

/** What her server is started from: the version it must report, and whether it is the pinned build. */
export interface BrainServerTarget {
  version: string;
  /** The pinned fallback knows the schema only up to KNOWN_NEWEST_MIGRATION; an installed build migrates the DB itself. */
  pinned: boolean;
}

const PINNED_TARGET: BrainServerTarget = { version: OPENCODE_VERSION, pinned: true };

const STATE_FILE = 'opencode-brain.json';
const V1_STATE_FILE = 'opencode-server.json';
const V1_PASSWORD_FILE = 'opencode-server.password';
/** The owner marker every server Yuri spawns carries (beside its per-start instance id). */
const OWNER_MARKER = 'yuri';
const POLL_MS = 250;
const TIMEOUT_MS = 45_000;
const SCHEMA_LATCH_MS = 10 * 60_000;
/** How long a passing schema check is trusted before createSession reads the DB again. */
export const SCHEMA_OK_CACHE_MS = 30_000;

const yuriDir = (home: string) => path.join(home, '.yuri');
const urlFor = (port: number) => `http://127.0.0.1:${port}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function isState(s: Partial<BrainServerState>): s is BrainServerState {
  return typeof s.pid === 'number' && typeof s.port === 'number' && typeof s.url === 'string' &&
    typeof s.version === 'string' && typeof s.instanceId === 'string' && typeof s.startedAt === 'number';
}

function readStateFile(file: string): BrainServerState | null {
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<BrainServerState>;
    if (isState(s)) return s;
  } catch { /* missing or corrupt: no server on record */ }
  return null;
}

/** Temp + rename so a crash mid-write never leaves a half-written file; 0600 throughout. */
function writeSecretFile(file: string, data: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600); // writeFile's mode is masked by umask and ignored for existing files
  fs.renameSync(tmp, file);
}

function rm(file: string): void {
  try { fs.rmSync(file, { force: true }); } catch { /* best effort */ }
}

/** Shorter values are not treated as secrets: replacing them would shred the text, and ours are long. */
const MIN_SECRET_LEN = 8;
const SECRET_KEY = /token|secret|password|authorization|api[-_]?key/i;

/**
 * The secrets the server's env carries: its password, and every token-like value in
 * OPENCODE_CONFIG_CONTENT (the `yuri` MCP's brain bearer, the plugin's token, and whatever
 * else a later config adds under such a key).
 */
export function serverSecrets(env: NodeJS.ProcessEnv, password?: string): string[] {
  const out = new Set<string>();
  const add = (v: unknown) => {
    if (typeof v !== 'string') return;
    out.add(v);
    const scheme = /^(?:Bearer|Basic)\s+(\S+)$/i.exec(v.trim());
    if (scheme) out.add(scheme[1]);
  };
  add(password);
  add(env.OPENCODE_PASSWORD);
  const walk = (node: unknown, secretKey: boolean) => {
    if (Array.isArray(node)) for (const v of node) walk(v, secretKey);
    else if (node && typeof node === 'object') for (const [k, v] of Object.entries(node)) walk(v, secretKey || SECRET_KEY.test(k));
    else if (secretKey) add(node);
  };
  try { walk(JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? 'null'), false); } catch { /* not JSON: nothing to walk */ }
  return [...out].filter((v) => v.length >= MIN_SECRET_LEN);
}

/**
 * The server's log tail, safe for the activity log: every known secret replaced, plus anything
 * shaped like a credential (`Bearer x`, `Basic x`, `Authorization: x`, `OPENCODE_PASSWORD=x`),
 * since opencode may echo a header or its env in an error we did not foresee.
 */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of [...secrets].sort((a, b) => b.length - a.length)) if (s.length >= MIN_SECRET_LEN) out = out.split(s).join('[redacted]');
  return out
    .replace(/\b(Bearer|Basic)\s+(?!\[redacted\])[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]')
    .replace(/(\bAuthorization["']?\s*[:=]\s*["']?)(?!\[redacted\]|Bearer\b|Basic\b)[^\s"',}]+/gi, '$1[redacted]')
    .replace(/(\b[A-Z0-9_]*(?:PASSWORD|TOKEN|SECRET)[A-Z0-9_]*=)\S+/g, '$1[redacted]');
}

/**
 * The pid of a recorded server if it is PROVABLY ours: alive and carrying our instance
 * marker. Health alone proves nothing (an unauthenticated opencode answers anyone), and the
 * recorded pid may be a wrapper that never listens, so the listener is checked too.
 */
function provenPid(deps: RuntimeDeps, s: BrainServerState): number | null {
  if (deps.isAlive(s.pid) && deps.envMarker(s.pid) === s.instanceId) return s.pid;
  const listener = deps.listenerPid(s.port);
  if (listener !== null && listener !== s.pid && deps.envMarker(listener) === s.instanceId) return listener;
  return null;
}

// The schema latch lives per deps object, so a second call within 10 minutes neither
// re-reads the DB nor spawns, and a fresh deps (a new daemon run) always re-checks.
const schemaLatch = new WeakMap<RuntimeDeps, { found: string; at: number }>();

/**
 * The newest migration her RUNNING server is known to understand, per deps. Pinned build:
 * KNOWN_NEWEST_MIGRATION. Installed build: the database's newest migration once that server was
 * healthy (it migrates the DB itself at start), so anything newer means the user's opencode was
 * updated under it; null = the DB had none, nothing to compare. Unset while no server of hers is
 * up (before the first start, after a stop): there is nothing to protect, and the start checks.
 */
const schemaLimit = new WeakMap<RuntimeDeps, { newest: string | null; pinned: boolean }>();

function checkSchema(deps: RuntimeDeps): void {
  const latched = schemaLatch.get(deps);
  if (latched && deps.now() - latched.at < SCHEMA_LATCH_MS) throw new BrainVersionMismatch(latched.found, true);
  schemaLatch.delete(deps);
  const limit = schemaLimit.get(deps);
  if (!limit || limit.newest === null) return;
  const newest = deps.newestMigration();
  // Migration ids are timestamp-prefixed, so string order is chronological.
  if (newest !== null && newest > limit.newest) {
    // Not latched for an installed build: the restart that follows re-reads its own limit.
    if (!limit.pinned) throw new BrainServerStale(newest);
    schemaLatch.set(deps, { found: newest, at: deps.now() });
    throw new BrainVersionMismatch(newest, true);
  }
}

/** What a running server was started with, for the reuse check (see BrainServerState.configHash). */
export function brainConfigHash(env: NodeJS.ProcessEnv): string {
  return createHash('sha256').update(JSON.stringify([env.OPENCODE_CONFIG_CONTENT ?? '', env.OPENCODE_DB ?? ''])).digest('hex');
}

const schemaOkAt = new WeakMap<RuntimeDeps, number>();

/**
 * The schema check again, between spawns: the user's own opencode can migrate the shared DB while
 * Yuri's server runs, and an older server would keep writing to it silently. A pass is cached for
 * 30 s so a burst of sessions reads the DB once. On the pinned build a newer schema throws
 * BrainVersionMismatch (latched 10 min); on the installed build it throws BrainServerStale, and a
 * restart of her server (now the updated binary) clears it.
 */
export function assertBrainSchema(deps: RuntimeDeps): void {
  const ok = schemaOkAt.get(deps);
  if (ok !== undefined && deps.now() - ok < SCHEMA_OK_CACHE_MS) return;
  schemaOkAt.delete(deps);
  checkSchema(deps);
  schemaOkAt.set(deps, deps.now());
}

export async function ensureBrainServer(
  deps: RuntimeDeps,
  binary: string,
  env: NodeJS.ProcessEnv,
  wantPort?: number,
  target: BrainServerTarget = PINNED_TARGET,
): Promise<{ url: string; password: string; reused: boolean; note?: string }> {
  // A start judges the schema afresh: whatever an earlier server (or binary) was held to is gone.
  schemaOkAt.delete(deps);
  if (target.pinned) {
    schemaLimit.set(deps, { newest: KNOWN_NEWEST_MIGRATION, pinned: true });
    // The pinned build starts silently on a newer schema (spike S1), so the check is ours, and first.
    checkSchema(deps);
  } else {
    // The installed build migrates the DB itself as it starts; its limit is read once it is healthy.
    schemaLimit.delete(deps);
    schemaLatch.delete(deps);
  }
  /** Her server is up (reused or new): from here the DB must not move past what it has seen. */
  const settle = () => {
    if (!target.pinned) schemaLimit.set(deps, { newest: deps.newestMigration(), pinned: false });
  };

  const home = deps.home;
  const password = deps.readPassword();
  const file = path.join(yuriDir(home), STATE_FILE);
  let port = wantPort ?? BRAIN_PORT_DEFAULT;
  const killed = new Set<number>();
  const configHash = brainConfigHash(env);

  const existing = readStateFile(file);
  const ownPid = existing ? provenPid(deps, existing) : null;
  if (existing && ownPid !== null) {
    let info: { version: string } | null = null;
    try { info = await deps.info(existing.url, password); } catch { /* 503 or wedged: judged below */ }
    // Reused only when it is still the one listening on its port and runs today's config (the
    // bearers are fresh per daemon process: a stale one would get 401 from the endpoint).
    if (info && info.version === target.version && deps.listenerPid(existing.port) === ownPid && existing.configHash === configHash) {
      settle();
      return { url: existing.url, password, reused: true };
    }
    // Ours, but upgraded under us, wedged, not the listener, or on an old config: stop it and
    // take its port back rather than leave it beside a second server.
    await deps.kill(ownPid);
    killed.add(ownPid);
    if (existing.pid !== ownPid) killed.add(existing.pid);
    port = existing.port;
  }

  let note: string | undefined;
  let holder = deps.listenerPid(port);
  if (holder !== null && !killed.has(holder) && deps.ownerMarker(holder) === OWNER_MARKER) {
    // An unrecorded server of ours (the daemon died mid-start, before the state file was
    // written): its env marker is the proof, so it is stopped and the port taken back rather
    // than left running beside a second one.
    await deps.kill(holder);
    killed.add(holder);
    holder = deps.listenerPid(port);
  }
  if (holder !== null && !killed.has(holder)) {
    const taken = port;
    port = await deps.freePort();
    note = `Port ${taken} is in use by another server, so Yuri's opencode server uses port ${port}.`;
    console.warn(`[YURI:brain] ${note}`);
  }

  const instanceId = randomBytes(8).toString('hex');
  // A copy: the caller's env (and process.env) must not carry the marker.
  const childEnv: NodeJS.ProcessEnv = { ...env, YURI_OPENCODE_OWNER: OWNER_MARKER, YURI_OPENCODE_INSTANCE: instanceId };
  const child = deps.spawn(binary, ['serve', '--hostname', '127.0.0.1', '--port', String(port)], childEnv);
  let exited: { code: number | null; tail: string } | null = null;
  child.onExit((code, tail) => { exited = { code, tail }; });

  const url = urlFor(port);
  const deadline = deps.now() + TIMEOUT_MS;
  let version: string | null = null;
  for (;;) {
    let info: { version: string } | null = null;
    try {
      info = await deps.info(url, password);
    } catch { /* 503 "plugins did not finish activating" (S2) or not up yet: not ready */ }
    if (info) { version = info.version; break; }
    if (exited) {
      const e = exited as { code: number | null; tail: string };
      // The tail goes to the activity log, and the server's env holds its password and bearers.
      const tail = redactSecrets(e.tail, serverSecrets(childEnv, password)).trim().slice(-500);
      throw new Error(`opencode serve exited (code ${e.code}) before becoming healthy: ${tail}`);
    }
    if (deps.now() >= deadline) {
      // The child is provably ours; don't leave it running unrecorded.
      await deps.kill(child.pid).catch(() => {});
      throw new Error(`opencode server did not become healthy on ${url} within ${Math.round(TIMEOUT_MS / 1000)}s`);
    }
    await sleep(POLL_MS);
  }

  if (version !== target.version) {
    await deps.kill(child.pid).catch(() => {});
    throw new BrainVersionMismatch(version, false, undefined, target.version);
  }
  settle();

  // The spawned pid may be a wrapper; record the listener once it carries our marker.
  const listener = deps.listenerPid(port);
  const serverPid = listener !== null && listener !== child.pid && deps.envMarker(listener) === instanceId ? listener : child.pid;
  const state: BrainServerState = { pid: serverPid, port, url, version, instanceId, startedAt: deps.now(), configHash };
  writeSecretFile(file, JSON.stringify(state, null, 2));
  return { url, password, reused: false, ...(note ? { note } : {}) };
}

const ROOT_FILE = 'opencode-brain-root.json';

/**
 * The recorded roots for `db` (empty: none, corrupt, or another database's). An old
 * single-root record (`{rootSessionId, db}`, from before one root per folder) is read as the
 * root of `legacyDirectory` (the think folder, where those roots were created) when given.
 */
export function readBrainRoots(home: string, db: string, legacyDirectory?: string): Record<string, string> {
  let r: { db?: unknown; roots?: unknown; rootSessionId?: unknown };
  try {
    r = JSON.parse(fs.readFileSync(path.join(yuriDir(home), ROOT_FILE), 'utf8'));
  } catch {
    return {};
  }
  if (!r || typeof r !== 'object' || r.db !== db) return {};
  const roots: Record<string, string> = {};
  if (r.roots && typeof r.roots === 'object' && !Array.isArray(r.roots)) {
    for (const [dir, id] of Object.entries(r.roots as Record<string, unknown>)) if (typeof id === 'string' && id) roots[dir] = id;
  } else if (legacyDirectory && typeof r.rootSessionId === 'string' && r.rootSessionId) {
    roots[legacyDirectory] = r.rootSessionId;
  }
  return roots;
}

/** The recorded root for `directory` in `db`, or null. */
export function readBrainRoot(home: string, db: string, directory: string, legacyDirectory?: string): string | null {
  return readBrainRoots(home, db, legacyDirectory)[directory] ?? null;
}

/**
 * Records `directory`'s root (0600), keeping the other folders' roots of the same db (another
 * db's are dropped). Separate from the server state, which stopBrainServer deletes.
 */
export function writeBrainRoot(home: string, db: string, directory: string, rootSessionId: string, legacyDirectory?: string): void {
  const record: BrainRootRecord = { db, roots: { ...readBrainRoots(home, db, legacyDirectory), [directory]: rootSessionId } };
  writeSecretFile(path.join(yuriDir(home), ROOT_FILE), JSON.stringify(record, null, 2));
}

export async function stopBrainServer(deps: RuntimeDeps): Promise<void> {
  const file = path.join(yuriDir(deps.home), STATE_FILE);
  // What the stopped server was held to says nothing about the next one (its start sets its own).
  schemaLimit.delete(deps);
  schemaOkAt.delete(deps);
  const s = readStateFile(file);
  if (!s) return;
  const pid = provenPid(deps, s);
  if (pid !== null) {
    await deps.kill(pid);
    if (s.pid !== pid && deps.isAlive(s.pid) && deps.envMarker(s.pid) === s.instanceId) await deps.kill(s.pid);
  }
  rm(file);
}

/** Stops the old shared v1 server (only if proven ours), then drops its state + password. A live pid
 *  whose env cannot be read keeps the record and is tried again at the next start: cheap, and a
 *  server we cannot prove is ours is never killed. */
export async function stopLegacyV1Server(deps: RuntimeDeps): Promise<boolean> {
  const dir = yuriDir(deps.home);
  const file = path.join(dir, V1_STATE_FILE);
  const s = readStateFile(file);
  if (!s) return false;
  const pid = provenPid(deps, s);
  let stopped = false;
  if (pid !== null) {
    await deps.kill(pid);
    stopped = true;
  } else if (deps.isAlive(s.pid) && deps.envMarker(s.pid) === undefined) {
    // Alive but its env could not be read (a transient ps failure): it may still be ours, and
    // the record is the only way to find it, so keep it for the next start to try again.
    return false;
  }
  rm(file);
  rm(path.join(dir, V1_PASSWORD_FILE));
  return stopped;
}

// ---------------------------------------------------------------------------
// Real implementation. Exercised by the supervised run, not by unit tests.
// ---------------------------------------------------------------------------

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function tailOf(file: string, bytes = 2000): string {
  try {
    const buf = fs.readFileSync(file);
    return buf.subarray(Math.max(0, buf.length - bytes)).toString('utf8');
  } catch { return ''; }
}

/** One variable of a process's env; null when absent, undefined when ps could not read it. */
function envVar(pid: number, name: string): string | null | undefined {
  let out: string;
  try {
    // The environment holds the server password: parse in memory, never log it.
    out = execFileSync('ps', ['eww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 3000 });
  } catch {
    // ps exits 1 for a pid that is gone, which callers tell apart with isAlive.
    return undefined;
  }
  return new RegExp(`(?:^|\\s)${name}=(\\S+)`).exec(out)?.[1] ?? null;
}

export function realRuntimeDeps(home: string): RuntimeDeps {
  const passwordFile = path.join(yuriDir(home), 'opencode-brain.password');
  return {
    home,

    spawn(bin, args, env) {
      const logFile = path.join(yuriDir(home), 'logs', 'opencode-brain.log');
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      const fd = fs.openSync(logFile, 'a', 0o600);
      // Output goes to a file, not a pipe: the server outlives the daemon and a broken
      // pipe would kill it on its next write.
      const child = spawn(bin, args, { cwd: home, env, detached: true, stdio: ['ignore', fd, fd] });
      fs.closeSync(fd);
      const exitCbs: Array<(code: number | null, tail: string) => void> = [];
      let done: { code: number | null } | null = null;
      child.on('error', (err) => {
        done = { code: null };
        for (const cb of exitCbs) cb(null, (err as NodeJS.ErrnoException).code ?? err.message);
      });
      child.on('exit', (code) => {
        done = { code };
        const tail = tailOf(logFile);
        for (const cb of exitCbs) cb(code, tail);
      });
      child.unref();
      if (!child.pid) throw new Error("failed to spawn opencode serve — the opencode binary could not be executed");
      return {
        pid: child.pid,
        onExit(cb) {
          exitCbs.push(cb);
          if (done) cb((done as { code: number | null }).code, tailOf(logFile));
        },
      };
    },

    isAlive: pidAlive,

    envMarker: (pid) => envVar(pid, 'YURI_OPENCODE_INSTANCE'),
    ownerMarker: (pid) => envVar(pid, 'YURI_OPENCODE_OWNER'),

    listenerPid(port) {
      try {
        const out = execFileSync('lsof', ['-t', '-nP', '-a', `-iTCP:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8', timeout: 3000 });
        const pid = Number(out.split('\n').map((l) => l.trim()).find(Boolean));
        return Number.isInteger(pid) && pid > 0 ? pid : null;
      } catch {
        return null; // lsof exits 1 when nothing matches
      }
    },

    freePort: () =>
      new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.unref();
        srv.on('error', reject);
        srv.listen(0, '127.0.0.1', () => {
          const { port } = srv.address() as net.AddressInfo;
          srv.close(() => resolve(port));
        });
      }),

    async info(url, password) {
      let res: Response;
      try {
        res = await fetch(`${url}/api/info`, {
          headers: { Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}` },
          signal: AbortSignal.timeout(2000),
        });
      } catch {
        return null; // refused / timeout: nothing healthy there (yet)
      }
      if (res.status === 503) throw Object.assign(new Error('opencode not ready (503)'), { status: 503 });
      if (!res.ok) return null;
      // A 200 HTML page (a web UI, another service) must never count as healthy.
      const body = (await res.json().catch(() => null)) as { version?: unknown } | null;
      const version = body && typeof body.version === 'string' ? body.version : null;
      return version ? { version } : null;
    },

    async kill(pid) {
      try { process.kill(pid, 'SIGTERM'); } catch { return; }
      const until = Date.now() + 3000;
      while (Date.now() < until && pidAlive(pid)) await sleep(100);
      if (pidAlive(pid)) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
      }
    },

    readPassword() {
      try {
        const existing = fs.readFileSync(passwordFile, 'utf8').trim();
        if (existing) {
          fs.chmodSync(passwordFile, 0o600);
          return existing;
        }
      } catch { /* first run, or deleted */ }
      const password = randomBytes(24).toString('base64url');
      writeSecretFile(passwordFile, `${password}\n`);
      return password;
    },

    now: () => Date.now(),

    newestMigration() {
      const db = userOpencodeDb(home);
      let conn: Database.Database | null = null;
      try {
        conn = new Database(db, { readonly: true, fileMustExist: true });
        const row = conn.prepare('SELECT max(id) AS id FROM migration').get() as { id: string | null } | undefined;
        return row?.id ?? null;
      } catch {
        return null; // DB missing, or no migration table yet
      } finally {
        try { conn?.close(); } catch { /* ignore */ }
      }
    },
  };
}
