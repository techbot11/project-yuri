// apps/daemon/src/ide/plans.ts
//
// Claude Code's saved plans (~/.claude/plans/*.md, written when a plan is approved): listed newest first and
// read for the Plans view. Read-only, and only that folder: a name is a bare `*.md` file name.

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const NAME_RE = /^[A-Za-z0-9._-]{1,200}\.md$/;
const MAX_READ = 1_000_000;
export const plansDir = (home: string = os.homedir()): string => path.join(home, '.claude', 'plans');

async function readHead(file: string, bytes: number): Promise<string> {
  const fh = await fs.open(file, 'r');
  try {
    const buf = Buffer.alloc(bytes);
    const { bytesRead } = await fh.read(buf, 0, bytes, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } finally { await fh.close(); }
}

export interface IdePlanEntry { name: string; title: string; mtime: number; size: number }

export async function listPlans(home?: string): Promise<IdePlanEntry[]> {
  const dir = plansDir(home);
  let entries: string[];
  try { entries = await fs.readdir(dir); } catch { return []; }
  const out: IdePlanEntry[] = [];
  for (const name of entries) {
    if (!NAME_RE.test(name)) continue;
    try {
      const st = await fs.stat(path.join(dir, name));
      if (!st.isFile()) continue;
      const head = await readHead(path.join(dir, name), 4000);
      const title = head.match(/^#\s+(.+)$/m)?.[1]?.trim() || name.replace(/\.md$/, '');
      out.push({ name, title: title.slice(0, 160), mtime: st.mtimeMs, size: st.size });
    } catch { /* gone */ }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

export async function readPlan(name: string, home?: string): Promise<string> {
  if (!NAME_RE.test(name)) throw new Error('Not a plan name');
  const file = path.join(plansDir(home), name);
  const st = await fs.stat(file);
  if (!st.isFile()) throw new Error('Not a plan');
  if (st.size > MAX_READ) return `${await readHead(file, MAX_READ)}\n\n… (cut: the plan is larger than 1 MB)`;
  return fs.readFile(file, 'utf8');
}
