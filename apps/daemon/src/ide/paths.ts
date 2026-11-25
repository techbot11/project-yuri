// apps/daemon/src/ide/paths.ts
//
// Where Yuri IDE keeps its files (~/.yuri/ide) and the one rule for paths the UI sends: they must stay
// inside a project root. path.resolve only, never realpath (matches how project folders are stored).

import os from 'node:os';
import path from 'node:path';

export const IDE_DIR = path.join(os.homedir(), '.yuri', 'ide');

export function idePaths(home: string = os.homedir()): { dir: string; hostSock: string; controlSock: string; hostJson: string; eventsFile: string; lspDir: string; tasksDir: string } {
  const dir = path.join(home, '.yuri', 'ide');
  return {
    dir,
    hostSock: path.join(dir, 'host.sock'),          // stays well under macOS's 104-byte sun_path
    controlSock: path.join(dir, 'agent-control.sock'),
    hostJson: path.join(dir, 'host.json'),
    eventsFile: path.join(dir, 'claude-events.jsonl'),
    lspDir: path.join(dir, 'lsp'),
    tasksDir: path.join(dir, 'tasks'),
  };
}

/** The absolute path for `p` (absolute, or relative to `root`), or null when it falls outside `root`. */
export function clampToRoot(root: string, p: string): string | null {
  const r = path.resolve(root);
  const abs = path.resolve(r, p);
  return abs === r || abs.startsWith(r + path.sep) ? abs : null;
}
