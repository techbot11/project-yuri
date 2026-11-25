// apps/daemon/src/ide/gitignore.ts
//
// Which project paths git ignores, for the file tree's dimmed rows and for the file list that search,
// quick open and the symbol index walk. A "frame" is one ignore file and the folder it applies to;
// frames are checked innermost first. The repo's info/exclude is found through the common git dir, so a
// linked worktree honours its main repo's excludes.

import fs from 'node:fs';
import path from 'node:path';
import ignore, { type Ignore } from 'ignore';

export interface IgnoreFrame { baseRel: string; matcher: Ignore }

const readText = async (p: string): Promise<string | null> => {
  try { return await fs.promises.readFile(p, 'utf8'); } catch { return null; }
};

const commonDirCache = new Map<string, string | null>();

/** The repo's common git dir for a project folder (its own `.git`, or the main repo's for a worktree). */
export async function resolveGitCommonDir(root: string): Promise<string | null> {
  if (commonDirCache.has(root)) return commonDirCache.get(root)!;
  const resolve = async (): Promise<string | null> => {
    const dotGit = path.join(root, '.git');
    let stat: fs.Stats;
    try { stat = await fs.promises.stat(dotGit); } catch { return null; }
    if (stat.isDirectory()) return dotGit;
    const m = (await readText(dotGit))?.match(/^\s*gitdir:\s*(.+?)\s*$/m);
    if (!m) return null;
    const gitDir = path.isAbsolute(m[1]!) ? m[1]! : path.resolve(root, m[1]!);
    const common = (await readText(path.join(gitDir, 'commondir')))?.trim();
    if (!common) return gitDir;
    return path.isAbsolute(common) ? common : path.resolve(gitDir, common);
  };
  const r = await resolve();
  commonDirCache.set(root, r);
  return r;
}

const frame = (baseRel: string, content: string): IgnoreFrame => ({ baseRel, matcher: ignore().add(content) });

export async function loadDirIgnore(root: string, relDir: string): Promise<IgnoreFrame | null> {
  const content = await readText(path.join(root, relDir, '.gitignore'));
  return content === null ? null : frame(relDir, content);
}

/** Every frame that applies inside `relDir`: info/exclude, the root .gitignore, then each folder's on the way down. */
export async function loadIgnoreChain(root: string, relDir: string): Promise<IgnoreFrame[]> {
  const frames: IgnoreFrame[] = [];
  const common = await resolveGitCommonDir(root);
  const exclude = common ? await readText(path.join(common, 'info', 'exclude')) : null;
  if (exclude !== null) frames.push(frame('', exclude));
  const top = await loadDirIgnore(root, '');
  if (top) frames.push(top);
  if (!relDir) return frames;
  let acc = '';
  for (const seg of relDir.split('/')) {
    acc = acc ? `${acc}/${seg}` : seg;
    const f = await loadDirIgnore(root, acc);
    if (f) frames.push(f);
  }
  return frames;
}

export function isIgnored(frames: IgnoreFrame[], relPath: string, isDir: boolean): boolean {
  for (let i = frames.length - 1; i >= 0; i--) {
    const f = frames[i]!;
    let rel: string;
    if (!f.baseRel) rel = relPath;
    else if (relPath.startsWith(`${f.baseRel}/`)) rel = relPath.slice(f.baseRel.length + 1);
    else continue;
    if (rel && f.matcher.ignores(isDir ? `${rel}/` : rel)) return true;
  }
  return false;
}
