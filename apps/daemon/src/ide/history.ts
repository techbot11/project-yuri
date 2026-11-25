// apps/daemon/src/ide/history.ts
//
// Past Claude Code conversations for a project, read straight from Claude's own transcripts
// (~/.claude/projects/<folder slug>/<session id>.jsonl; read-only). A folder's slug is its path with every
// character that is not a letter, digit or `-` turned into `-`; sessions started in a subfolder live under
// a longer slug, so those are scanned too and kept only when their recorded cwd is inside the project.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import type { IdeHistoryEntry } from '@yuri/shared-types';

const HEADER_LINES = 120;
const SAFE_ID = /^[A-Za-z0-9_-]+$/;

export const claudeProjectsDir = (home: string = os.homedir()): string => path.join(home, '.claude', 'projects');
export const encodeProjectPath = (p: string): string => path.resolve(p).replace(/[^A-Za-z0-9-]/g, '-');

const textOf = (content: unknown): string | null => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const parts = content.map((c) => (typeof c === 'string' ? c : c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string' ? (c as { text: string }).text : '')).filter(Boolean);
  return parts.join(' ').trim() || null;
};

/** A first user message as a one-line title: slash commands as `/name args`, Claude's own tags removed. */
export function cleanSummary(raw: string): string | null {
  const cmd = raw.match(/<command-name>\s*([^<]+?)\s*<\/command-name>/);
  if (cmd) {
    const args = raw.match(/<command-args>\s*([^<]*?)\s*<\/command-args>/)?.[1]?.trim();
    return args ? `${cmd[1]} ${args}` : cmd[1]!;
  }
  return raw
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
    .replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/gi, '')
    .replace(/<command-message>[\s\S]*?<\/command-message>/gi, '')
    .replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim() || null;
}

const oneLine = (t: string, max: number) => { const c = t.replace(/\s+/g, ' ').trim(); return c.length <= max ? c : `${c.slice(0, max - 1)}…`; };

interface Scan { summary: string | null; aiTitle: string | null; customTitle: string | null; firstAt: number | null; cwd: string | null; events: number; matches: boolean }

/** Reads a transcript's header (and, when searching, every line until a match). */
function scanTranscript(file: string, query: string | null): Promise<Scan> {
  return new Promise((resolve) => {
    const out: Scan = { summary: null, aiTitle: null, customTitle: null, firstAt: null, cwd: null, events: 0, matches: query === null };
    const stream = fs.createReadStream(file, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    let done = false;
    const finish = () => { if (done) return; done = true; rl.removeAllListeners(); stream.destroy(); resolve(out); };
    rl.on('line', (line) => {
      out.events += 1;
      if (query !== null && !out.matches && line.toLowerCase().includes(query)) out.matches = true;
      if (out.events <= HEADER_LINES) {
        let p: any = null;
        try { p = JSON.parse(line); } catch { /* torn line */ }
        if (p && typeof p === 'object') {
          if (out.firstAt === null && typeof p.timestamp === 'string') { const t = Date.parse(p.timestamp); if (!Number.isNaN(t)) out.firstAt = t; }
          if (out.cwd === null && typeof p.cwd === 'string') out.cwd = p.cwd;
          if (typeof p.aiTitle === 'string' && p.aiTitle.trim()) out.aiTitle = p.aiTitle.trim();
          if (typeof p.customTitle === 'string' && p.customTitle.trim()) out.customTitle = p.customTitle.trim();
          if (!out.summary && p.type === 'user') { const raw = textOf(p.message?.content); out.summary = raw ? cleanSummary(raw) : null; }
        }
      } else if (out.matches) finish();
    });
    rl.on('close', finish);
    rl.on('error', finish);
    stream.on('error', finish);
  });
}

/** The project's slug folder and the slug folders of its subfolders (a sibling `app-2` matches too; its cwd filters it out). */
function projectDirs(projectPath: string, home?: string): string[] {
  const base = claudeProjectsDir(home);
  const target = encodeProjectPath(projectPath);
  let names: string[];
  try { names = fs.readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return []; }
  // The Home project is the home folder: every other folder sits under it, so only its own slug counts.
  const isHome = path.resolve(projectPath) === path.resolve(home ?? os.homedir());
  return names.filter((n) => n === target || (!isHome && n.startsWith(target) && n[target.length] === '-')).map((n) => path.join(base, n));
}

const inside = (root: string, p: string) => { const r = path.resolve(root); const x = path.resolve(p); return x === r || x.startsWith(r + path.sep); };

export async function listClaudeHistory(projectPath: string, o: { query?: string; home?: string } = {}): Promise<IdeHistoryEntry[]> {
  const q = o.query?.trim().toLowerCase() || null;
  const out: IdeHistoryEntry[] = [];
  for (const dir of projectDirs(projectPath, o.home)) {
    let files: string[];
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')); } catch { continue; }
    for (const f of files) {
      const id = f.slice(0, -'.jsonl'.length);
      if (!SAFE_ID.test(id)) continue;
      const file = path.join(dir, f);
      let mtime: number;
      try { mtime = fs.statSync(file).mtimeMs; } catch { continue; }
      const s = await scanTranscript(file, q);
      if (!s.matches) continue;
      if (s.cwd && !inside(projectPath, s.cwd)) continue;
      const title = s.customTitle ?? s.aiTitle ?? s.summary ?? '';
      out.push({ adapterId: 'claude', resumeId: id, title: oneLine(title || '(no user message yet)', 160), firstAt: s.firstAt ?? mtime, lastAt: mtime, events: s.events, cwd: s.cwd, open: false });
    }
  }
  return out.sort((a, b) => b.lastAt - a.lastAt);
}

/** The first `cwd` a transcript records (read from its first 64 KB), or null. */
function recordedCwd(file: string): string | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(65_536);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    for (const line of buf.subarray(0, n).toString('utf8').split('\n')) {
      try { const p = JSON.parse(line); if (typeof p?.cwd === 'string') return p.cwd; } catch { /* torn */ }
    }
  } catch { /* unreadable */ } finally { if (fd !== null) fs.closeSync(fd); }
  return null;
}

/**
 * The transcript file of one of the project's Claude sessions, or null (unsafe ids never reach a path). Outside the
 * project's own slug folder (a subfolder's, or a sibling like `app-2` whose slug starts the same) the transcript's
 * recorded cwd must be inside the project.
 */
export function claudeTranscriptPath(projectPath: string, resumeId: string, home?: string): string | null {
  if (!SAFE_ID.test(resumeId)) return null;
  const own = path.join(claudeProjectsDir(home), encodeProjectPath(projectPath));
  for (const dir of projectDirs(projectPath, home)) {
    const f = path.join(dir, `${resumeId}.jsonl`);
    if (!fs.existsSync(f)) continue;
    if (dir === own) return f;
    const cwd = recordedCwd(f);
    if (cwd && inside(projectPath, cwd)) return f;
  }
  return null;
}

/** The last title lines in a transcript: only its last 512 KB is read (titles are appended as the session goes). */
function tailTitles(file: string): { aiTitle: string | null; customTitle: string | null } {
  const out = { aiTitle: null as string | null, customTitle: null as string | null };
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, 524_288);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    for (const line of buf.toString('utf8').split('\n')) {
      if (!line.includes('Title')) continue;
      try {
        const p = JSON.parse(line);
        if (typeof p?.aiTitle === 'string' && p.aiTitle.trim()) out.aiTitle = p.aiTitle.trim();
        if (typeof p?.customTitle === 'string' && p.customTitle.trim()) out.customTitle = p.customTitle.trim();
      } catch { /* the first line of the window may be cut */ }
    }
  } catch { /* unreadable */ } finally { if (fd !== null) fs.closeSync(fd); }
  return out;
}

/** The title Claude gave a session (a title the user set with /rename wins), or null. */
/**
 * Pushes a name back to Claude Code (what its own /rename writes): one `custom-title` record appended to the
 * session's transcript, so `claude --resume` and the user's own Claude lists show the same name. False when
 * the transcript is not found or the name is empty.
 */
export function appendClaudeTitle(cwd: string, resumeId: string, name: string, home?: string): boolean {
  const title = oneLine(name, 120);
  const f = title ? claudeTranscriptPath(cwd, resumeId, home) : null;
  if (!f) return false;
  try {
    // Start on a fresh line if the transcript does not end with one (Claude mid-write, or a cut file).
    let lead = '';
    const size = fs.statSync(f).size;
    if (size > 0) { const fd = fs.openSync(f, 'r'); try { const b = Buffer.alloc(1); fs.readSync(fd, b, 0, 1, size - 1); if (b[0] !== 0x0a) lead = '\n'; } finally { fs.closeSync(fd); } }
    fs.appendFileSync(f, `${lead}${JSON.stringify({ type: 'custom-title', customTitle: title, sessionId: resumeId })}\n`);
    return true;
  } catch { return false; }
}

export async function readClaudeTitle(cwd: string, resumeId: string, home?: string): Promise<{ title: string; byUser: boolean } | null> {
  const f = claudeTranscriptPath(cwd, resumeId, home);
  if (!f) return null;
  let t = tailTitles(f);
  if (!t.customTitle && !t.aiTitle) { const s = await scanTranscript(f, null); t = { aiTitle: s.aiTitle, customTitle: s.customTitle }; }
  if (t.customTitle) return { title: oneLine(t.customTitle, 120), byUser: true };
  if (t.aiTitle) return { title: oneLine(t.aiTitle, 120), byUser: false };
  return null;
}
