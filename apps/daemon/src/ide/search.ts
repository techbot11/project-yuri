// apps/daemon/src/ide/search.ts
//
// Search in files: ripgrep when the user has it (argv only, never a shell string), else a JS scan over
// the project's file list. Fixed strings, at most 5 hits per file and 200 in all; rg is killed as soon
// as it has produced 200.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { IdeSearchMatch, IdeSearchOptions } from '@yuri/shared-types';
import { ideChildEnv } from './env';
import type { IdeFiles } from './fs';

const MAX_RESULTS = 200;
const MAX_PER_FILE = 5;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const SNIPPET_MAX = 240;
const JS_CONCURRENCY = 16;

const trimSnippet = (line: string): string => {
  const s = line.trim();
  return s.length > SNIPPET_MAX ? `${s.slice(0, SNIPPET_MAX - 1)}…` : s;
};

export function globToRegex(pattern: string): RegExp {
  let out = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === '*') {
      if (pattern[i + 1] === '*') { out += '.*'; i++; if (pattern[i + 1] === '/') i++; } else out += '[^/]*';
    } else if (ch === '?') out += '[^/]';
    else if ('.+^$()|{}[]\\'.includes(ch)) out += `\\${ch}`;
    else out += ch;
  }
  return new RegExp(`^${out}$`);
}

/** A pattern with no `/` also matches the basename (`*.test.ts` matches `src/a.test.ts`). */
export function matchesGlob(rel: string, pattern: string): boolean {
  const re = globToRegex(pattern);
  if (re.test(rel)) return true;
  return !pattern.includes('/') && re.test(rel.slice(rel.lastIndexOf('/') + 1));
}

const passes = (rel: string, o: IdeSearchOptions): boolean =>
  (!o.include?.length || o.include.some((p) => matchesGlob(rel, p))) && !(o.exclude ?? []).some((p) => matchesGlob(rel, p));

export async function searchInFiles(root: string, query: string, opts: IdeSearchOptions, d: { files: IdeFiles; rg?: string | null }): Promise<IdeSearchMatch[]> {
  const q = query.trim();
  if (q.length < 2) return [];
  if (d.rg) {
    const found = await runRipgrep(d.rg, root, q, opts).catch(() => null);
    if (found) return found;
  }
  return jsScan(root, q, opts, d.files);
}

function runRipgrep(bin: string, root: string, query: string, o: IdeSearchOptions): Promise<IdeSearchMatch[] | null> {
  const args = ['--json', '--fixed-strings', '--no-messages', '--max-count', String(MAX_PER_FILE), '--max-filesize', '2M',
    '--glob', '!.git', '--glob', '!.worktree', '--glob', '!node_modules'];
  if (!o.caseSensitive) args.push('--ignore-case');
  if (o.wholeWord) args.push('--word-regexp');
  for (const g of o.include ?? []) args.push('--glob', g);
  for (const g of o.exclude ?? []) args.push('--glob', `!${g}`);
  args.push('--', query, '.');
  return new Promise((resolve) => {
    const child = spawn(bin, args, { cwd: root, env: ideChildEnv(process.env, {}), stdio: ['ignore', 'pipe', 'ignore'] });
    const out: IdeSearchMatch[] = [];
    let buf = '';
    let killed = false;
    child.on('error', () => resolve(null));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buf += chunk;
      for (let nl = buf.indexOf('\n'); nl !== -1 && !killed; nl = buf.indexOf('\n')) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line) consumeRgLine(line, out);
        if (out.length >= MAX_RESULTS) { killed = true; child.kill('SIGTERM'); }
      }
    });
    // Exit 1 = no match; 2 = an error with nothing found (then the JS scan tries).
    child.on('close', (code) => resolve(code === 2 && out.length === 0 ? null : out.slice(0, MAX_RESULTS)));
  });
}

function consumeRgLine(line: string, out: IdeSearchMatch[]): void {
  let ev: any;
  try { ev = JSON.parse(line); } catch { return; }
  if (ev?.type !== 'match') return;
  const p: string | undefined = ev.data?.path?.text;
  if (!p) return;
  const first = ev.data.submatches?.[0];
  out.push({ path: p.replace(/^\.\//, ''), line: ev.data.line_number, column: first ? first.start + 1 : 1, snippet: trimSnippet(String(ev.data.lines?.text ?? '').replace(/\n$/, '')) });
}

const WORD = /[A-Za-z0-9_]/;

async function jsScan(root: string, query: string, o: IdeSearchOptions, files: IdeFiles): Promise<IdeSearchMatch[]> {
  const list = (await files.listAll(root)).filter((rel) => passes(rel, o));
  const needle = o.caseSensitive ? query : query.toLowerCase();
  const out: IdeSearchMatch[] = [];
  let cursor = 0;
  const worker = async () => {
    while (cursor < list.length && out.length < MAX_RESULTS) await scanFile(root, list[cursor++]!, needle, o, out);
  };
  await Promise.all(Array.from({ length: JS_CONCURRENCY }, worker));
  return out.slice(0, MAX_RESULTS);
}

async function scanFile(root: string, rel: string, needle: string, o: IdeSearchOptions, out: IdeSearchMatch[]): Promise<void> {
  const abs = path.join(root, rel);
  let buf: Buffer;
  try {
    const st = await fs.promises.stat(abs);
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return;
    buf = await fs.promises.readFile(abs);
  } catch { return; }
  for (let i = 0; i < Math.min(buf.length, 8000); i++) if (buf[i] === 0) return;
  const text = buf.toString('utf8');
  const hay = o.caseSensitive ? text : text.toLowerCase();
  let hits = 0;
  let from = 0;
  while (out.length < MAX_RESULTS && hits < MAX_PER_FILE) {
    const idx = hay.indexOf(needle, from);
    if (idx === -1) break;
    const before = text[idx - 1];
    const after = text[idx + needle.length];
    if (o.wholeWord && ((before && WORD.test(before)) || (after && WORD.test(after)))) { from = idx + 1; continue; }
    const lineStart = text.lastIndexOf('\n', idx - 1) + 1;
    let lineEnd = text.indexOf('\n', idx);
    if (lineEnd === -1) lineEnd = text.length;
    let line = 1;
    for (let i = 0; i < lineStart; i++) if (text.charCodeAt(i) === 10) line++;
    out.push({ path: rel, line, column: idx - lineStart + 1, snippet: trimSnippet(text.slice(lineStart, lineEnd)) });
    hits++;
    from = lineEnd + 1;   // one hit per line, as rg reports
  }
}
