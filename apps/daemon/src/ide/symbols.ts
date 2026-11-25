// apps/daemon/src/ide/symbols.ts
//
// A cheap project-wide symbol index for quick open (`@`): top-level declarations found by regex in
// TS/JS, Python, Go and Rust files, cached per file by mtime. The language servers give precise symbols
// per open file; this covers the whole project without starting one.

import fs from 'node:fs';
import path from 'node:path';
import type { IdeSymbol, IdeSymbolKind } from '@yuri/shared-types';
import type { IdeFiles } from './fs';

interface Pattern { kind: IdeSymbolKind; re: RegExp }

const TS_JS: Pattern[] = [
  { kind: 'function', re: /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/gm },
  { kind: 'class', re: /^\s*(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/gm },
  { kind: 'interface', re: /^\s*(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/gm },
  { kind: 'type', re: /^\s*(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*=/gm },
  { kind: 'enum', re: /^\s*(?:export\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/gm },
  { kind: 'const', re: /^\s*(?:export\s+(?:default\s+)?)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/gm },
];
const PYTHON: Pattern[] = [
  { kind: 'function', re: /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/gm },
  { kind: 'class', re: /^\s*class\s+([A-Za-z_]\w*)/gm },
];
const GO: Pattern[] = [
  { kind: 'function', re: /^func\s+(?:\([^)]*\)\s+)?([A-Za-z_]\w*)/gm },
  { kind: 'type', re: /^type\s+([A-Za-z_]\w*)\s+(?:struct|interface|=)/gm },
];
const RUST: Pattern[] = [
  { kind: 'function', re: /^\s*(?:pub\s+)?fn\s+([A-Za-z_]\w*)/gm },
  { kind: 'class', re: /^\s*(?:pub\s+)?struct\s+([A-Za-z_]\w*)/gm },
  { kind: 'enum', re: /^\s*(?:pub\s+)?enum\s+([A-Za-z_]\w*)/gm },
  { kind: 'interface', re: /^\s*(?:pub\s+)?trait\s+([A-Za-z_]\w*)/gm },
];

export function patternsFor(file: string): Pattern[] | null {
  switch (path.extname(file).slice(1).toLowerCase()) {
    case 'ts': case 'tsx': case 'js': case 'jsx': case 'mjs': case 'cjs': return TS_JS;
    case 'py': return PYTHON;
    case 'go': return GO;
    case 'rs': return RUST;
    default: return null;
  }
}

export function parseSymbols(text: string, rel: string, patterns: Pattern[]): IdeSymbol[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  const at = (offset: number) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >>> 1; if (starts[mid]! <= offset) lo = mid; else hi = mid - 1; }
    return { line: lo + 1, col: offset - starts[lo]! + 1 };
  };
  const out: IdeSymbol[] = [];
  for (const p of patterns) {
    p.re.lastIndex = 0;
    for (let m = p.re.exec(text); m; m = p.re.exec(text)) {
      if (m[1]) out.push({ name: m[1], kind: p.kind, path: rel, ...at(m.index) });
    }
  }
  return out.sort((a, b) => a.line - b.line);
}

const cache = new Map<string, { mtimeMs: number; symbols: IdeSymbol[] }>();
const MAX_CACHE = 5000;
const MAX_FILE_BYTES = 1.5 * 1024 * 1024;

export function clearSymbolsUnder(root: string): void {
  const prefix = root.endsWith('/') ? root : `${root}/`;
  for (const k of [...cache.keys()]) if (k.startsWith(prefix)) cache.delete(k);
}

export async function listSymbols(root: string, files: IdeFiles): Promise<IdeSymbol[]> {
  const out: IdeSymbol[] = [];
  for (const rel of await files.listAll(root)) {
    const patterns = patternsFor(rel);
    if (!patterns) continue;
    const abs = path.join(root, rel);
    let st: fs.Stats;
    try { st = await fs.promises.stat(abs); } catch { continue; }
    if (st.size > MAX_FILE_BYTES) continue;
    const hit = cache.get(abs);
    if (hit && hit.mtimeMs === st.mtimeMs) { out.push(...hit.symbols); continue; }
    let text: string;
    try { text = await fs.promises.readFile(abs, 'utf8'); } catch { continue; }
    const symbols = parseSymbols(text, rel, patterns);
    cache.set(abs, { mtimeMs: st.mtimeMs, symbols });
    if (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value!);
    out.push(...symbols);
  }
  return out;
}
