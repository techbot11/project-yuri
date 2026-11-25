// apps/daemon/src/ide/host-runtime.ts
//
// Starts the yuri-ide session host, or reuses the one already running (spec §5.1). A host is reused only
// when the pid in host.json is alive AND its socket answers ping with this daemon's version — anything
// else is stopped and replaced. The host is detached and the daemon never stops it on its own shutdown:
// that is the whole point (sessions survive daemon restarts). Electron main stops it on app quit.

import { spawn as nodeSpawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import { ideChildEnv } from './env';
import { LineDecoder, encode } from './host/protocol';
import type { idePaths } from './paths';

interface HostRecord { pid: number; version: string; instance: string; startedAt: number }

/** One ping over the socket; null when nothing (or not our host) answers within the timeout. */
export function pingHost(sockPath: string, timeoutMs = 1_500): Promise<{ version: string } | null> {
  return new Promise((resolve) => {
    const s = net.connect(sockPath);
    const dec = new LineDecoder();
    const done = (v: { version: string } | null) => { clearTimeout(t); s.destroy(); resolve(v); };
    const t = setTimeout(() => done(null), timeoutMs);
    s.setEncoding('utf8');
    s.on('error', () => done(null));
    s.on('connect', () => s.write(encode({ id: 1, op: 'ping' })));
    s.on('data', (c: string) => {
      for (const m of dec.push(c) as any[]) if (m?.id === 1) done(m.ok && typeof m.result?.version === 'string' ? { version: m.result.version } : null);
    });
  });
}

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

export async function ensureHost(d: {
  paths: ReturnType<typeof idePaths>;
  version: string;
  execPath: string;
  hostScript: string;
  packaged: boolean;
  spawn?: typeof nodeSpawn;
  ping?: (sock: string) => Promise<{ version: string } | null>;
  isAlive?: (pid: number) => boolean;
  log?: (msg: string) => void;
}): Promise<{ sockPath: string; reused: boolean }> {
  const ping = d.ping ?? pingHost;
  const isAlive = d.isAlive ?? alive;
  const log = d.log ?? (() => {});
  fs.mkdirSync(d.paths.dir, { recursive: true, mode: 0o700 });

  let rec: HostRecord | null = null;
  try { rec = JSON.parse(fs.readFileSync(d.paths.hostJson, 'utf8')); } catch { rec = null; }

  if (rec && isAlive(rec.pid)) {
    const pong = await ping(d.paths.hostSock);
    if (pong?.version === d.version) return { sockPath: d.paths.hostSock, reused: true };
    // A host from another build (or something that stopped answering): its sessions reopen from resumeId.
    log(`[YURI:ide] replacing session host ${rec.pid} (${pong ? `version ${pong.version}` : 'not answering'})`);
    try { process.kill(rec.pid, 'SIGTERM'); } catch { /* already gone */ }
    for (let i = 0; i < 20 && isAlive(rec.pid); i++) await new Promise((r) => setTimeout(r, 100));
  }

  const instance = randomBytes(8).toString('hex');
  const env = ideChildEnv(process.env, {
    YURI_IDE_HOST_SOCK: d.paths.hostSock,
    YURI_IDE_CONTROL_SOCK: d.paths.controlSock,
    YURI_IDE_HOST_VERSION: d.version,
    YURI_IDE_INSTANCE: instance,
    YURI_IDE_EVENTS_PATH: d.paths.eventsFile,
    ...(d.packaged ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
  });
  const child = (d.spawn ?? nodeSpawn)(d.execPath, [d.hostScript], { detached: true, stdio: 'ignore', env, cwd: d.paths.dir });
  child.on('error', (e) => log(`[YURI:ide] session host failed to start: ${e.message}`));
  child.unref();
  const record: HostRecord = { pid: child.pid ?? -1, version: d.version, instance, startedAt: Date.now() };
  fs.writeFileSync(d.paths.hostJson, JSON.stringify(record), { mode: 0o600 });

  for (let i = 0; i < 100; i++) {
    const pong = await ping(d.paths.hostSock);
    if (pong?.version === d.version) return { sockPath: d.paths.hostSock, reused: false };
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('The Yuri IDE session host did not start');
}

/** Electron main on app quit: stop the host recorded in host.json. */
export function stopHost(paths: ReturnType<typeof idePaths>): void {
  try {
    const rec = JSON.parse(fs.readFileSync(paths.hostJson, 'utf8')) as HostRecord;
    if (rec.pid > 0) process.kill(rec.pid, 'SIGTERM');
  } catch { /* nothing running */ }
}
