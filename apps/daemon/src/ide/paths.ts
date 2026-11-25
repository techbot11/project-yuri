// apps/daemon/src/ide/paths.ts
//
// Where Yuri IDE keeps its files (~/.yuri/ide) and the one rule for paths the UI sends: they must stay
// inside a project root. path.resolve only, never realpath (matches how project folders are stored).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const IDE_DIR = path.join(os.homedir(), '.yuri', 'ide');

export function idePaths(home: string = os.homedir()): { dir: string; hostSock: string; controlSock: string; hostJson: string; eventsFile: string; lspDir: string; tasksDir: string; trashRoots: string } {
  const dir = path.join(home, '.yuri', 'ide');
  return {
    dir,
    hostSock: path.join(dir, 'host.sock'),          // stays well under macOS's 104-byte sun_path
    controlSock: path.join(dir, 'agent-control.sock'),
    hostJson: path.join(dir, 'host.json'),
    eventsFile: path.join(dir, 'claude-events.jsonl'),
    lspDir: path.join(dir, 'lsp'),
    tasksDir: path.join(dir, 'tasks'),
    trashRoots: path.join(dir, 'trash-roots.json'),   // main's ide-trash allow-list (trash-roots.ts)
  };
}

/** The absolute path for `p` (absolute, or relative to `root`), or null when it falls outside `root`. */
export function clampToRoot(root: string, p: string): string | null {
  const r = path.resolve(root);
  const abs = path.resolve(r, p);
  return abs === r || abs.startsWith(r + path.sep) ? abs : null;
}

/**
 * Like clampToRoot, but for a folder something will run in: it must exist, be a directory, and its REAL path
 * (symlinks followed) must stay inside the root's real path. Returns that real path, or null.
 */
export function realInside(root: string, p: string): string | null {
  const abs = clampToRoot(root, p);
  if (!abs) return null;
  try {
    const realRoot = fs.realpathSync(path.resolve(root));
    const real = fs.realpathSync(abs);
    if (!fs.statSync(real).isDirectory()) return null;
    return real === realRoot || real.startsWith(realRoot + path.sep) ? real : null;
  } catch { return null; }
}
