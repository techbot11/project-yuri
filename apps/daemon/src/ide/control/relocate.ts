// apps/daemon/src/ide/control/relocate.ts
//
// Claude Code keeps a conversation under ~/.claude/projects/<folder slug>/<session id>.jsonl, and only
// resumes it from the folder it belongs to. Moving a session to another worktree (move_session) copies
// the transcript to the new folder's slug; the original stays, so nothing is lost if the move fails.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Claude's folder slug: every character that is not a letter or digit becomes `-`. */
export const claudeSlug = (dir: string): string => path.resolve(dir).replace(/[^A-Za-z0-9]/g, '-');

export function relocateClaudeTranscript(fromCwd: string, toCwd: string, resumeId: string, home: string = os.homedir()): boolean {
  if (!UUID_RE.test(resumeId)) return false;
  const base = path.join(home, '.claude', 'projects');
  const src = path.join(base, claudeSlug(fromCwd), `${resumeId}.jsonl`);
  const dstDir = path.join(base, claudeSlug(toCwd));
  try {
    if (!fs.statSync(src).isFile()) return false;
    fs.mkdirSync(dstDir, { recursive: true });
    fs.copyFileSync(src, path.join(dstDir, `${resumeId}.jsonl`));
    return true;
  } catch { return false; }
}
