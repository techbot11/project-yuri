// apps/daemon/src/ide/extensions/opencode.ts
//
// opencode's equivalents of Claude's installed items, read-only from its own config: agents and commands
// (markdown files in ~/.config/opencode and the project's .opencode/) and MCP servers (the `mcp` key of
// opencode.json / opencode.jsonc). opencode has no plugin marketplace CLI; changes are made in its config.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { frontmatter, type ExtItem, type ExtList } from './claude';

const configDir = (home: string = os.homedir()) => path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'opencode');

/** JSON with // and /* comments and trailing commas (opencode.jsonc). */
export function parseJsonc(text: string): any {
  let out = '';
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (inStr) { out += c; if (c === '\\') { out += text[++i] ?? ''; } else if (c === '"') inStr = false; continue; }
    if (c === '"') { inStr = true; out += c; continue; }
    if (c === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i++; out += '\n'; continue; }
    if (c === '/' && text[i + 1] === '*') { i += 2; while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++; i++; continue; }
    out += c;
  }
  try { return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1')); } catch { return null; }
}

function mdItems(dirs: string[], kind: string): ExtItem[] {
  const out: ExtItem[] = [];
  for (const dir of dirs) {
    let names: string[];
    try { names = fs.readdirSync(dir).filter((f) => f.endsWith('.md')); } catch { continue; }
    for (const f of names) {
      const file = path.join(dir, f);
      let fm: Record<string, string> = {};
      try { fm = frontmatter(fs.readFileSync(file, 'utf8')); } catch { /* unreadable */ }
      out.push({ id: `${kind}:${file}`, name: f.replace(/\.md$/, ''), description: (fm.description ?? '').slice(0, 200), enabled: fm.disable !== 'true', sourcePath: file, canDelete: false, canToggle: false });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

function mcpFrom(file: string | null): ExtItem[] {
  if (!file) return [];
  let cfg: any = null;
  try { cfg = parseJsonc(fs.readFileSync(file, 'utf8')); } catch { return []; }
  const servers = cfg?.mcp?.servers ?? cfg?.mcp ?? {};
  return Object.entries(servers).filter(([, v]) => v && typeof v === 'object').map(([name, v]: [string, any]) => ({
    id: `mcp:${file}:${name}`, name, description: (v.url ? `${v.type ?? 'remote'} · ${v.url}` : Array.isArray(v.command) ? v.command[0] ?? '' : '').slice(0, 200),
    enabled: v.enabled !== false && v.disabled !== true, sourcePath: file, canDelete: false, canToggle: false,
  })).sort((a, b) => a.name.localeCompare(b.name));
}

const firstExisting = (files: string[]) => files.find((f) => fs.existsSync(f)) ?? null;

export function listOpencodeItems(section: 'agents' | 'commands' | 'mcp', projectPath: string | null, home?: string): ExtList {
  const g = configDir(home);
  const proj = projectPath ? path.join(projectPath, '.opencode') : null;
  if (section === 'mcp') {
    return {
      global: mcpFrom(firstExisting([path.join(g, 'opencode.jsonc'), path.join(g, 'opencode.json')])),
      project: projectPath ? mcpFrom(firstExisting([path.join(projectPath, 'opencode.jsonc'), path.join(projectPath, 'opencode.json')])) : [],
    };
  }
  const sub = section === 'agents' ? ['agent', 'agents'] : ['command', 'commands'];
  return { global: mdItems(sub.map((s) => path.join(g, s)), section), project: proj ? mdItems(sub.map((s) => path.join(proj, s)), section) : [] };
}
