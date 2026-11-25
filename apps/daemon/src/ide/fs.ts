// apps/daemon/src/ide/fs.ts
//
// Yuri IDE's file explorer: list, read and change files inside a project root. Every path the UI sends is
// relative to the root and is refused when it leaves it, lexically AND through a symlink (a write must
// never land outside a registered project). Reads follow symlinks (a repo's own links are its content).
// Moving to the Trash is Electron's job: this only resolves and checks the target (trashTarget).
// The whole-project file list (search fallback, quick open, symbols) is cached for 30 s and dropped when
// a recursive fs.watch sees a change.

import fs from 'node:fs';
import path from 'node:path';
import type { IdeDirEntry, IdeFileRead, IdeFsResult } from '@yuri/shared-types';
import { isIgnored, loadDirIgnore, loadIgnoreChain, type IgnoreFrame } from './gitignore';

export const INDEX_SKIP_DIRS = new Set(['.git', '.worktree', 'node_modules', '.next', '.turbo', '.cache', '.parcel-cache', '.vite', 'coverage']);
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_FILES = 50_000;
const CACHE_TTL_MS = 30_000;
const WATCH_DEBOUNCE_MS = 400;

const OUTSIDE = 'Path is outside the project root';
const outside = (): IdeFsResult => ({ ok: false, error: OUTSIDE });
const failed = (err: unknown): IdeFsResult => ({ ok: false, error: (err as Error).message });

const cleanRel = (rel: string): string => rel.replace(/^\/+|\/+$/g, '');
const toRel = (root: string, abs: string): string => path.relative(root, abs).split(path.sep).join('/');

function isInside(root: string, target: string): boolean {
  const r = path.resolve(root);
  const t = path.resolve(target);
  if (t === r) return true;
  const rel = path.relative(r, t);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** The project-root path for `rel`, or null when it leaves the root. */
function resolveIn(root: string, rel: string): string | null {
  const abs = path.join(root, cleanRel(rel));
  return isInside(root, abs) ? abs : null;
}

/** True when writing `abs` stays inside the root after symlinks: the file itself if it exists, else its nearest existing folder. */
async function writableAt(root: string, abs: string): Promise<boolean> {
  let realRoot: string;
  try { realRoot = await fs.promises.realpath(root); } catch { return false; }
  let probe = abs;
  for (;;) {
    try { return isInside(realRoot, await fs.promises.realpath(probe)); } catch { /* not there yet */ }
    const up = path.dirname(probe);
    if (up === probe) return false;
    probe = up;
  }
}

const exists = async (p: string): Promise<boolean> => { try { await fs.promises.lstat(p); return true; } catch { return false; } };

const looksBinary = (buf: Buffer): boolean => {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
};

/** "a.ts" → "a 2.ts", "a 3.ts", … until free. */
async function unique(target: string): Promise<string> {
  let candidate = target;
  const ext = path.extname(target);
  const base = path.basename(target, ext);
  for (let n = 2; n < 1000 && (await exists(candidate)); n++) candidate = path.join(path.dirname(target), `${base} ${n}${ext}`);
  return candidate;
}

const badName = (name: string): boolean => !name.trim() || name.includes('/') || name.includes('\\') || name === '.' || name === '..';

interface CacheEntry { files: string[] | null; expires: number; watcher: fs.FSWatcher | null; debounce: NodeJS.Timeout | null }

export class IdeFiles {
  private readonly cache = new Map<string, CacheEntry>();

  /** Every non-ignored file in the project (relative, `/`-separated), at most `max`. */
  async listAll(root: string, max = DEFAULT_MAX_FILES): Promise<string[]> {
    const useCache = max === DEFAULT_MAX_FILES;
    const hit = useCache ? this.cache.get(root) : undefined;
    if (hit?.files && Date.now() < hit.expires) return hit.files;
    const out: string[] = [];
    const walk = async (relDir: string, parent: IgnoreFrame[]): Promise<void> => {
      if (out.length >= max) return;
      const local = relDir ? await loadDirIgnore(root, relDir) : null;
      const frames = local ? [...parent, local] : parent;
      let entries: fs.Dirent[];
      try { entries = await fs.promises.readdir(path.join(root, relDir), { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (out.length >= max) return;
        const rel = relDir ? `${relDir}/${e.name}` : e.name;
        if (e.isDirectory()) {
          if (INDEX_SKIP_DIRS.has(e.name) || isIgnored(frames, rel, true)) continue;
          await walk(rel, frames);
        } else if ((e.isFile() || e.isSymbolicLink()) && !isIgnored(frames, rel, false)) out.push(rel);
      }
    };
    await walk('', await loadIgnoreChain(root, ''));
    if (useCache) {
      let entry = this.cache.get(root);
      if (!entry) { entry = { files: null, expires: 0, watcher: null, debounce: null }; this.cache.set(root, entry); this.watch(root, entry); }
      entry.files = out;
      entry.expires = Date.now() + CACHE_TTL_MS;
    }
    return out;
  }

  private watch(root: string, entry: CacheEntry): void {
    try {
      entry.watcher = fs.watch(root, { recursive: true }, () => {
        if (entry.debounce) clearTimeout(entry.debounce);
        entry.debounce = setTimeout(() => { entry.debounce = null; entry.files = null; }, WATCH_DEBOUNCE_MS);
        entry.debounce.unref?.();
      });
      entry.watcher.on('error', () => { entry.files = null; });
      entry.watcher.unref?.();
    } catch { entry.watcher = null; }
  }

  markStale(root: string): void { const e = this.cache.get(root); if (e) e.files = null; }

  forget(root: string): void {
    const e = this.cache.get(root);
    if (!e) return;
    if (e.debounce) clearTimeout(e.debounce);
    e.watcher?.close();
    this.cache.delete(root);
  }

  closeAll(): void { for (const root of [...this.cache.keys()]) this.forget(root); }

  async readDir(root: string, rel: string): Promise<IdeDirEntry[]> {
    const relDir = cleanRel(rel);
    const abs = resolveIn(root, relDir);
    if (!abs) return [];
    const entries = await fs.promises.readdir(abs, { withFileTypes: true });
    const frames = await loadIgnoreChain(root, relDir);
    const out: IdeDirEntry[] = entries.map((e) => {
      const p = relDir ? `${relDir}/${e.name}` : e.name;
      const kind = e.isDirectory() ? 'dir' : e.isSymbolicLink() ? 'symlink' : 'file';
      return { name: e.name, path: p, kind, ...(isIgnored(frames, p, e.isDirectory()) ? { ignored: true } : {}) };
    });
    const isDir = (e: IdeDirEntry) => (e.kind === 'dir' ? 0 : 1);
    return out.sort((a, b) => isDir(a) - isDir(b) || a.name.localeCompare(b.name));
  }

  async readFile(root: string, rel: string): Promise<IdeFileRead> {
    const abs = resolveIn(root, rel);
    if (!abs) return { path: rel, kind: 'error', error: OUTSIDE };
    let stat: fs.Stats;
    try { stat = await fs.promises.stat(abs); } catch (err) { return { path: rel, kind: 'error', error: (err as Error).message }; }
    if (stat.isDirectory()) return { path: rel, kind: 'error', error: 'Path is a directory' };
    if (stat.size > MAX_FILE_BYTES) return { path: rel, kind: 'too-large', size: stat.size };
    const buf = await fs.promises.readFile(abs);
    if (looksBinary(buf)) return { path: rel, kind: 'binary', size: stat.size };
    return { path: rel, kind: 'text', size: stat.size, mtimeMs: stat.mtimeMs, content: buf.toString('utf8') };
  }

  /** Writes a text file. With `expectMtimeMs`, refuses when the file changed on disk since it was read. */
  async writeFile(root: string, rel: string, content: string, expectMtimeMs?: number): Promise<IdeFsResult> {
    const abs = resolveIn(root, rel);
    if (!abs || !(await writableAt(root, abs))) return outside();
    try {
      if (typeof expectMtimeMs === 'number') {
        const now = await fs.promises.stat(abs).catch(() => null);
        if (now && Math.abs(now.mtimeMs - expectMtimeMs) > 1) return { ok: false, code: 'stale', error: 'Changed on disk' };
      }
      await fs.promises.mkdir(path.dirname(abs), { recursive: true });
      await fs.promises.writeFile(abs, content, 'utf8');
      const stat = await fs.promises.stat(abs);
      this.markStale(root);
      return { ok: true, size: stat.size, mtimeMs: stat.mtimeMs };
    } catch (err) { return failed(err); }
  }

  async rename(root: string, fromRel: string, toRel_: string): Promise<IdeFsResult> {
    const from = resolveIn(root, fromRel);
    const to = resolveIn(root, toRel_);
    if (!from || !to || from === path.resolve(root) || !(await writableAt(root, to)) || !(await writableAt(root, path.dirname(from)))) return outside();
    if (from === to) return { ok: true, path: cleanRel(toRel_) };
    try {
      if (await exists(to)) return { ok: false, error: 'A file with that name already exists' };
      await fs.promises.mkdir(path.dirname(to), { recursive: true });
      await fs.promises.rename(from, to);
      this.markStale(root);
      return { ok: true, path: toRel(root, to) };
    } catch (err) { return failed(err); }
  }

  async createFile(root: string, parentRel: string, name: string): Promise<IdeFsResult> {
    if (badName(name)) return { ok: false, error: 'Invalid file name' };
    const parent = resolveIn(root, parentRel);
    const target = parent && path.join(parent, name);
    if (!target || !isInside(root, target) || !(await writableAt(root, target))) return outside();
    if (await exists(target)) return { ok: false, error: 'A file with that name already exists' };
    try {
      await fs.promises.mkdir(parent!, { recursive: true });
      await (await fs.promises.open(target, 'wx')).close();
      this.markStale(root);
      return { ok: true, path: toRel(root, target) };
    } catch (err) { return failed(err); }
  }

  async createDir(root: string, parentRel: string, name: string): Promise<IdeFsResult> {
    if (badName(name)) return { ok: false, error: 'Invalid folder name' };
    const parent = resolveIn(root, parentRel);
    const target = parent && path.join(parent, name);
    if (!target || !isInside(root, target) || !(await writableAt(root, target))) return outside();
    if (await exists(target)) return { ok: false, error: 'A folder with that name already exists' };
    try {
      await fs.promises.mkdir(target, { recursive: true });
      this.markStale(root);
      return { ok: true, path: toRel(root, target) };
    } catch (err) { return failed(err); }
  }

  async copy(root: string, fromRel: string, toParentRel: string, newName?: string): Promise<IdeFsResult> {
    const from = resolveIn(root, fromRel);
    const name = newName?.trim() || (from ? path.basename(from) : '');
    if (badName(name)) return { ok: false, error: 'Invalid name' };
    const parent = resolveIn(root, toParentRel);
    const target = parent && path.join(parent, name);
    if (!from || !target || from === path.resolve(root) || !isInside(root, target) || !(await writableAt(root, target))) return outside();
    // Duplicating in place (target === from) gets a unique name below; only a strict descendant is refused.
    if (target !== from && isInside(from, target)) return { ok: false, error: 'Cannot copy a folder into itself' };
    try {
      await fs.promises.mkdir(parent!, { recursive: true });
      const dest = await unique(target);
      await fs.promises.cp(from, dest, { recursive: true, errorOnExist: true, force: false });
      this.markStale(root);
      return { ok: true, path: toRel(root, dest) };
    } catch (err) { return failed(err); }
  }

  /** Copies a file or folder the user dropped or picked (anywhere on disk) into the project. */
  async importExternal(root: string, parentRel: string, source: string): Promise<IdeFsResult> {
    if (!path.isAbsolute(source)) return { ok: false, error: 'Pick a file to import' };
    const parent = resolveIn(root, parentRel);
    const target = parent && path.join(parent, path.basename(source));
    if (!target || !isInside(root, target) || !(await writableAt(root, target))) return outside();
    if (isInside(source, root)) return { ok: false, error: 'Cannot copy a folder into itself' };
    try {
      await fs.promises.mkdir(parent!, { recursive: true });
      const dest = await unique(target);
      await fs.promises.cp(source, dest, { recursive: true });
      this.markStale(root);
      return { ok: true, path: toRel(root, dest) };
    } catch (err) { return failed(err); }
  }

  /** The absolute path to move to the Trash, once it is known to be inside the project and not the project itself. */
  trashTarget(root: string, rel: string): { ok: true; path: string } | { ok: false; error: string } {
    const abs = resolveIn(root, rel);
    if (!abs) return { ok: false, error: OUTSIDE };
    if (abs === path.resolve(root)) return { ok: false, error: 'Refusing to delete the project root' };
    return { ok: true, path: abs };
  }
}
