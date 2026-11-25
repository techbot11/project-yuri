// apps/daemon/src/ide/team/harness.ts
//
// What the lead is told about the repository's own agent setup before it hires: the skills members will
// have (the repo's .claude/skills and the user's ~/.claude/skills; plugin skills come with Phase 5's
// installed-items view) and the docs worth pointing members at. Directory names only, read-only, capped.

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const MAX_LISTED = 40;
const DOC_FILES = new Set(['CLAUDE.md', 'AGENTS.md', 'README.md', 'CONTRIBUTING.md', 'ARCHITECTURE.md']);
const DOC_DIRS = new Set(['docs', '.claude', '.cursor']);

async function skillNames(dir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name).sort().slice(0, MAX_LISTED);
  } catch { return []; }
}

async function listDocs(root: string): Promise<string[]> {
  const found: string[] = [];
  let top: string[];
  try { top = (await fs.readdir(root)).sort(); } catch { return found; }
  for (const entry of top) {
    if (found.length >= MAX_LISTED) break;
    if (DOC_FILES.has(entry)) { found.push(entry); continue; }
    if (!DOC_DIRS.has(entry)) continue;
    try { if (!(await fs.stat(path.join(root, entry))).isDirectory()) continue; } catch { continue; }
    found.push(`${entry}/`);
    let inner: string[] = [];
    try { inner = (await fs.readdir(path.join(root, entry))).sort(); } catch { /* unreadable */ }
    for (const f of inner) {
      if (found.length >= MAX_LISTED) break;
      if (f.endsWith('.md')) found.push(`${entry}/${f}`);
    }
  }
  return found;
}

const bullet = (label: string, values: string[]): string | null => (values.length ? `- ${label}: ${values.join(', ')}` : null);

export async function buildHarnessBrief(projectPath: string, home: string = os.homedir()): Promise<string> {
  const [project, own, docs] = await Promise.all([
    skillNames(path.join(projectPath, '.claude', 'skills')),
    skillNames(path.join(home, '.claude', 'skills')),
    listDocs(projectPath),
  ]);
  const lines = [bullet('Skills in this repo', project), bullet('Your own skills', own), bullet('Documentation here', docs)].filter((l): l is string => !!l);
  if (!lines.length) return '';
  return `## What this repository gives you

Every member you hire launches with the same configuration you have: this
repo's CLAUDE.md and settings, your own skills, and any installed plugins. You
do not need to pass any of it along — but you should take it into account when
deciding who to hire and what to tell them.

${lines.join('\n')}`;
}
