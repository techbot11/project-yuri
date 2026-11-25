// apps/daemon/src/ide/lsp/install.ts
//
// Helpers for finding and installing language servers under ~/.yuri/ide/lsp. Everything runs with the
// IDE child env and argv arrays; a download is checked against its pinned sha256 before it is unpacked.

import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { promisify } from 'node:util';
import { findExecutable } from '../../system-path';
import { ideChildEnv } from '../env';

export const which = async (bin: string): Promise<string | null> => findExecutable(bin);

export const pathExists = async (p: string): Promise<boolean> => { try { await fs.promises.access(p); return true; } catch { return false; } };

export function runCommand(cmd: string, args: string[], opts: { cwd?: string; env?: Record<string, string> } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: ideChildEnv(process.env, opts.env ?? {}), stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (b) => { stdout += String(b); });
    child.stderr.on('data', (b) => { stderr += String(b); });
    child.on('error', (err) => resolve({ code: -1, stdout, stderr: stderr + String(err) }));
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

/** Downloads `url` to `dest` (following redirects) and refuses it unless its sha256 is `sha256`. */
export async function downloadVerified(url: string, dest: string, sha256: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(dest), { recursive: true });
  const hash = createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    const get = (u: string, redirects: number) => {
      if (redirects > 10) { reject(new Error('Too many redirects')); return; }
      https.get(u, (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && res.headers.location) { res.resume(); get(new URL(res.headers.location, u).toString(), redirects + 1); return; }
        if (status !== 200) { res.resume(); reject(new Error(`Download failed (${status})`)); return; }
        const file = fs.createWriteStream(dest);
        res.on('data', (c) => hash.update(c));
        res.pipe(file);
        file.on('finish', () => file.close(() => resolve()));
        file.on('error', reject);
      }).on('error', reject).setTimeout(60_000, function (this: { destroy(e: Error): void }) { this.destroy(new Error('Download timed out')); });
    };
    get(url, 0);
  });
  const got = hash.digest('hex');
  if (got !== sha256) {
    await fs.promises.rm(dest, { force: true });
    throw new Error(`Checksum mismatch for ${path.basename(dest)}`);
  }
}

export async function extractTarGz(archive: string, destDir: string): Promise<void> {
  await fs.promises.mkdir(destDir, { recursive: true });
  await promisify(execFile)('tar', ['-xzf', archive, '-C', destDir], { env: ideChildEnv(process.env, {}) });
}

export async function findByPrefix(dir: string, prefix: string, suffix = ''): Promise<string | null> {
  let entries: string[];
  try { entries = await fs.promises.readdir(dir); } catch { return null; }
  const m = entries.find((e) => e.startsWith(prefix) && e.endsWith(suffix));
  return m ? path.join(dir, m) : null;
}
