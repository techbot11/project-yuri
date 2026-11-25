// apps/daemon/src/ide/extensions/claude.ts
//
// Claude Code's installed items, read from its own files (skills, plugins and the skills they bring, MCP
// servers, sub-agents), and its plugin marketplaces. Changes go through `claude plugin …` / `claude mcp …`
// on the user's click; Yuri never edits Claude's files itself. Deleting a user skill or agent goes to the
// Trash through Electron main (the daemon only names the folder).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { REF_RE, SCOPES, cleanOutput, cliFailure, runAgentCli, type CliRunner } from './cli';

export interface ExtItem { id: string; name: string; description: string; version?: string; enabled: boolean; sourcePath?: string; canDelete: boolean; canToggle: boolean }
export interface ExtList { global: ExtItem[]; project: ExtItem[]; groups?: { key: string; label: string; version?: string; items: ExtItem[] }[] }
export interface MarketPlugin { name: string; description: string; version?: string; marketplace: string; ref: string; installed: boolean; installedVersion?: string }
export interface Marketplace { name: string; source?: string; origin?: string; location: string; plugins: MarketPlugin[] }
export type ActionResult = { ok: true } | { ok: false; error: string };

const json = (f: string): any => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const short = (t: string, max = 200) => { const c = t.replace(/\s+/g, ' ').trim(); return c.length <= max ? c : `${c.slice(0, max - 1)}…`; };

export function claudePaths(home: string = os.homedir()) {
  const dir = path.join(home, '.claude');
  return {
    dir, json: path.join(home, '.claude.json'), settings: path.join(dir, 'settings.json'), skills: path.join(dir, 'skills'),
    agents: path.join(dir, 'agents'), installed: path.join(dir, 'plugins', 'installed_plugins.json'),
  };
}

export function frontmatter(md: string): Record<string, string> {
  const m = md.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const out: Record<string, string> = {};
  for (const line of m?.[1]?.split(/\r?\n/) ?? []) {
    const i = line.indexOf(':');
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim().replace(/^["']|["']$/g, '');
  }
  return out;
}

function readSkills(dir: string, o: { version?: string; deletable: boolean }): ExtItem[] {
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out: ExtItem[] = [];
  for (const n of names) {
    if (n.startsWith('.') || n.startsWith('_')) continue;
    const file = path.join(dir, n, 'SKILL.md');
    let md: string;
    try { md = fs.readFileSync(file, 'utf8'); } catch { continue; }
    const fm = frontmatter(md);
    out.push({ id: `skill:${file}`, name: fm.name || n, description: short(fm.description || ''), ...(fm.version || o.version ? { version: fm.version || o.version } : {}), enabled: true, sourcePath: path.join(dir, n), canDelete: o.deletable, canToggle: false });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

function readAgents(dir: string): ExtItem[] {
  let names: string[];
  try { names = fs.readdirSync(dir).filter((f) => f.endsWith('.md')); } catch { return []; }
  return names.map((f) => {
    const file = path.join(dir, f);
    let fm: Record<string, string> = {};
    try { fm = frontmatter(fs.readFileSync(file, 'utf8')); } catch { /* unreadable */ }
    return { id: `agent:${file}`, name: fm.name || f.replace(/\.md$/, ''), description: short(fm.description || ''), enabled: true, sourcePath: file, canDelete: true, canToggle: false };
  }).sort((a, b) => a.name.localeCompare(b.name));
}

const SCOPE_RANK: Record<string, number> = { user: 0, managed: 1, local: 2, project: 3 };
/** installed_plugins.json: one entry per plugin, the user-scoped / newest one when several are recorded. */
export function readInstalledPlugins(home?: string): Map<string, { version?: string; installPath?: string; scope?: string }> {
  const file = json(claudePaths(home).installed);
  const out = new Map<string, { version?: string; installPath?: string; scope?: string }>();
  for (const [key, entries] of Object.entries(file?.plugins ?? {})) {
    if (!Array.isArray(entries) || !entries.length) continue;
    const pick = [...entries].sort((a: any, b: any) => (SCOPE_RANK[a?.scope] ?? 4) - (SCOPE_RANK[b?.scope] ?? 4) || compareVersions(a?.version, b?.version))[0] as any;
    out.set(key, { ...(typeof pick?.version === 'string' ? { version: pick.version } : {}), ...(typeof pick?.installPath === 'string' ? { installPath: pick.installPath } : {}), ...(typeof pick?.scope === 'string' ? { scope: pick.scope } : {}) });
  }
  return out;
}

/** Negative when `a` is newer (sorts newest first). */
export function compareVersions(a = '', b = ''): number {
  const pa = String(a).split(/[.\-+]/);
  const pb = String(b).split(/[.\-+]/);
  const num = (x?: string) => x !== undefined && x !== '' && !Number.isNaN(Number(x));
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i];
    const y = pb[i];
    if (x === undefined) return num(y) ? 1 : -1;
    if (y === undefined) return num(x) ? -1 : 1;
    if (num(x) && num(y)) { if (Number(x) !== Number(y)) return Number(y) - Number(x); continue; }
    if (num(x) !== num(y)) return num(x) ? -1 : 1;
    const c = y.localeCompare(x);
    if (c) return c;
  }
  return 0;
}

const mcpItem = (name: string, cfg: any, scope: string, source: string): ExtItem => ({
  id: `mcp:${scope}:${name}`, name,
  description: short(cfg?.url ? `${cfg.type ?? 'http'} · ${cfg.url}` : cfg?.command ? `${cfg.command}${Array.isArray(cfg.args) && cfg.args.length ? ' …' : ''}` : ''),
  enabled: true, sourcePath: source, canDelete: true, canToggle: false,
});

export function listClaudeItems(section: 'skills' | 'plugins' | 'mcp' | 'agents', projectPath: string | null, home?: string): ExtList {
  const p = claudePaths(home);
  if (section === 'skills') {
    const groups = [...readInstalledPlugins(home)].flatMap(([key, e]) => {
      if (!e.installPath) return [];
      const items = readSkills(path.join(e.installPath, 'skills'), { ...(e.version ? { version: e.version } : {}), deletable: false });
      return items.length ? [{ key: `plugin-skills:${key}`, label: key.split('@')[0] || key, ...(e.version ? { version: e.version } : {}), items }] : [];
    }).sort((a, b) => a.label.localeCompare(b.label));
    return { global: readSkills(p.skills, { deletable: true }), project: projectPath ? readSkills(path.join(projectPath, '.claude', 'skills'), { deletable: true }) : [], groups };
  }
  if (section === 'agents') return { global: readAgents(p.agents), project: projectPath ? readAgents(path.join(projectPath, '.claude', 'agents')) : [] };
  if (section === 'plugins') {
    const enabled = json(p.settings)?.enabledPlugins ?? {};
    const global = [...readInstalledPlugins(home)].map(([key, e]) => {
      let description = '';
      for (const f of ['plugin.json', 'package.json', '.claude-plugin/plugin.json']) {
        const d = e.installPath ? json(path.join(e.installPath, f))?.description : null;
        if (typeof d === 'string' && d.trim()) { description = short(d); break; }
      }
      return { id: `plugin:${key}`, name: key, description, ...(e.version ? { version: e.version } : {}), enabled: enabled[key] === true, ...(e.installPath ? { sourcePath: e.installPath } : {}), canDelete: true, canToggle: true };
    }).sort((a, b) => a.name.localeCompare(b.name));
    return { global, project: [] };
  }
  const cj = json(p.json);
  const global = Object.entries(cj?.mcpServers ?? {}).map(([n, c]) => mcpItem(n, c, 'global', p.json)).sort((a, b) => a.name.localeCompare(b.name));
  const project: ExtItem[] = [];
  if (projectPath) {
    const mcpJson = path.join(projectPath, '.mcp.json');
    const fromClaudeJson = cj?.projects?.[projectPath]?.mcpServers ?? {};
    const fromFile = json(mcpJson)?.mcpServers ?? {};
    for (const [n, c] of Object.entries({ ...fromClaudeJson, ...fromFile })) project.push(mcpItem(n, c, 'project', n in fromFile ? mcpJson : p.json));
    project.sort((a, b) => a.name.localeCompare(b.name));
  }
  return { global, project };
}

/** The folder (skill) or file (agent) to move to the Trash: only the user's own, never one a plugin brought. */
export function claudeTrashTarget(sourcePath: string, projectPath: string | null, home?: string): string | null {
  const p = claudePaths(home);
  const abs = path.resolve(sourcePath);
  const skillRoots = [p.skills, ...(projectPath ? [path.join(projectPath, '.claude', 'skills')] : [])].map((r) => path.resolve(r));
  const agentRoots = [p.agents, ...(projectPath ? [path.join(projectPath, '.claude', 'agents')] : [])].map((r) => path.resolve(r));
  if (skillRoots.includes(path.dirname(abs))) return fs.existsSync(path.join(abs, 'SKILL.md')) ? abs : null;
  if (agentRoots.includes(path.dirname(abs))) return abs.endsWith('.md') && fs.existsSync(abs) ? abs : null;
  return null;
}

const bad = (error: string): ActionResult => ({ ok: false, error });
const LONG = 5 * 60_000;

export async function pluginAction(action: 'enable' | 'disable' | 'uninstall' | 'update', ref: string, run: CliRunner = runAgentCli): Promise<ActionResult> {
  if (!REF_RE.test(ref)) return bad('That is not a plugin name.');
  const args = action === 'uninstall' ? ['plugin', 'uninstall', ref, '-y'] : ['plugin', action, ref];
  const r = await run('claude', args, { timeoutMs: action === 'update' ? LONG : 120_000 });
  return r.ok ? { ok: true } : bad(cliFailure(r, `claude plugin ${action}`));
}

export async function removeMcpServer(name: string, scope: 'global' | 'project', projectPath: string | null, run: CliRunner = runAgentCli): Promise<ActionResult> {
  if (!REF_RE.test(name)) return bad('That is not a server name.');
  if (scope === 'project' && !projectPath) return bad('No project.');
  const r = await run('claude', ['mcp', 'remove', name, '-s', scope === 'global' ? 'user' : 'project'], scope === 'project' ? { cwd: projectPath! } : {});
  return r.ok ? { ok: true } : bad(cliFailure(r, 'claude mcp remove'));
}

async function marketplaceEntries(run: CliRunner): Promise<any[]> {
  const r = await run('claude', ['plugin', 'marketplace', 'list', '--json']);
  if (!r.ok) return [];
  try { const v = JSON.parse(cleanOutput(r.stdout)); return Array.isArray(v) ? v.filter((e) => typeof e?.name === 'string') : []; } catch { return []; }
}

export async function listMarketplaces(run: CliRunner = runAgentCli, home?: string): Promise<Marketplace[]> {
  const installed = readInstalledPlugins(home);
  return (await marketplaceEntries(run)).map((e) => {
    const catalog = typeof e.installLocation === 'string' ? json(path.join(e.installLocation, '.claude-plugin', 'marketplace.json')) : null;
    const plugins: MarketPlugin[] = (Array.isArray(catalog?.plugins) ? catalog.plugins : []).filter((pl: any) => typeof pl?.name === 'string').map((pl: any) => {
      const ref = `${pl.name}@${e.name}`;
      const v = installed.get(ref)?.version;
      return { name: pl.name, description: short(pl.description ?? ''), ...(typeof pl.version === 'string' ? { version: pl.version } : {}), marketplace: e.name, ref, installed: installed.has(ref), ...(v ? { installedVersion: v } : {}) };
    }).sort((a: MarketPlugin, b: MarketPlugin) => a.name.localeCompare(b.name));
    const origin = e.repo ?? e.url ?? e.installLocation ?? (typeof e.source === 'string' ? e.source : undefined);
    return { name: e.name, ...(typeof e.source === 'string' ? { source: e.source } : {}), ...(typeof origin === 'string' ? { origin } : {}), location: typeof e.installLocation === 'string' ? e.installLocation : '', plugins };
  }).sort((a, b) => a.name.localeCompare(b.name));
}

export async function marketplaceAction(
  o: { action: 'add'; source: string; scope: string } | { action: 'remove'; name: string } | { action: 'update'; name?: string } | { action: 'install'; ref: string; scope: string },
  run: CliRunner = runAgentCli,
): Promise<ActionResult> {
  let args: string[];
  if (o.action === 'add') {
    const src = o.source.trim();
    if (!src || src.startsWith('-') || /[\r\n]/.test(src) || src.length > 500) return bad('That is not a marketplace source.');
    if (!SCOPES.has(o.scope)) return bad('Pick user, project or local.');
    args = ['plugin', 'marketplace', 'add', src, '--scope', o.scope];
  } else if (o.action === 'remove') {
    if (!REF_RE.test(o.name)) return bad('That is not a marketplace name.');
    args = ['plugin', 'marketplace', 'remove', o.name];
  } else if (o.action === 'update') {
    if (o.name !== undefined && !REF_RE.test(o.name)) return bad('That is not a marketplace name.');
    args = ['plugin', 'marketplace', 'update', ...(o.name ? [o.name] : [])];
  } else {
    if (!REF_RE.test(o.ref)) return bad('That is not a plugin name.');
    if (!SCOPES.has(o.scope)) return bad('Pick user, project or local.');
    args = ['plugin', 'install', o.ref, '-s', o.scope];
  }
  const r = await run('claude', args, { timeoutMs: o.action === 'remove' ? 120_000 : LONG });
  return r.ok ? { ok: true } : bad(cliFailure(r, `marketplace ${o.action}`));
}

/** Which installed plugins have a newer version in their marketplace's catalog on disk (refresh with "update" first). */
export async function pluginUpdates(run: CliRunner = runAgentCli, home?: string): Promise<{ ref: string; latestVersion: string; updateAvailable: boolean }[]> {
  const out: { ref: string; latestVersion: string; updateAvailable: boolean }[] = [];
  for (const m of await listMarketplaces(run, home)) {
    for (const pl of m.plugins) {
      if (!pl.installed || !pl.version || !pl.installedVersion || pl.installedVersion.toLowerCase() === 'unknown') continue;
      out.push({ ref: pl.ref, latestVersion: pl.version, updateAvailable: compareVersions(pl.version, pl.installedVersion) < 0 });
    }
  }
  return out;
}
