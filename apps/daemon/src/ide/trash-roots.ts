// apps/daemon/src/ide/trash-roots.ts
//
// The folders Electron main may move things to the Trash from (`ide-trash`). Main does not trust the
// renderer, so the daemon writes the allow-list to ~/.yuri/ide/trash-roots.json (0600) whenever IDE state
// changes, and main reads it on every request: every registered project and worktree folder, plus the
// Claude folders Phase 5 deletes from (user skills, agents, past transcripts). Never the Home project.

import fs from 'node:fs';
import path from 'node:path';
import type { IdeProject } from '@yuri/shared-types';

const inside = (root: string, p: string) => p === root || p.startsWith(root + path.sep);

/**
 * Only roots narrow enough to be a project: never `/`, the home folder or above it, anything fewer than three
 * folders deep, or Yuri's own folder; a worktree only inside its parent's folder (git can list a worktree
 * anywhere, and an agent can add one).
 */
export function trashRootsFor(projects: IdeProject[], home: string): string[] {
  const claude = path.join(home, '.claude');
  const h = path.resolve(home);
  const byId = new Map(projects.map((p) => [p.id, p] as const));
  const ok = (p: IdeProject): boolean => {
    const r = path.resolve(p.path);
    if (p.id === 'home' || inside(r, h) || r.split(path.sep).filter(Boolean).length < 3 || inside(path.join(h, '.yuri'), r)) return false;
    if (!p.parentProjectId) return true;
    const parent = byId.get(p.parentProjectId);
    return !!parent && r !== path.resolve(parent.path) && inside(path.resolve(parent.path), r);
  };
  const roots = projects.filter(ok).map((p) => path.resolve(p.path));
  return [...new Set([...roots, path.join(claude, 'skills'), path.join(claude, 'agents'), path.join(claude, 'projects')])];
}

/** Writes `{roots}` atomically at 0600; false when the file already says exactly that. */
export function writeTrashRoots(file: string, roots: string[]): boolean {
  const body = JSON.stringify({ roots });
  try { if (fs.readFileSync(file, 'utf8') === body) return false; } catch { /* first write */ }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, body, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  return true;
}
