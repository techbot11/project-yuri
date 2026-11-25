import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CliRunner } from './cli';
import { claudeTrashTarget, compareVersions, listClaudeItems, listMarketplaces, marketplaceAction, pluginAction, pluginUpdates, removeMcpServer } from './claude';
import { listOpencodeItems, parseJsonc } from './opencode';

let home: string;
let proj: string;
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-ext-')); proj = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-extp-')); });
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(proj, { recursive: true, force: true }); });

const put = (f: string, s: string | object) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, typeof s === 'string' ? s : JSON.stringify(s)); };
const ok = (stdout = '') => ({ ok: true, code: 0, stdout, stderr: '', timedOut: false });

function fixture() {
  put(path.join(home, '.claude', 'skills', 'deploy', 'SKILL.md'), '---\nname: deploy\ndescription: Ship it\n---\nbody');
  put(path.join(proj, '.claude', 'skills', 'lint', 'SKILL.md'), '---\nname: lint\n---\n');
  const plug = path.join(home, '.claude', 'plugins', 'cache', 'sp');
  put(path.join(plug, 'skills', 'tdd', 'SKILL.md'), '---\nname: tdd\ndescription: Tests first\n---\n');
  put(path.join(plug, '.claude-plugin', 'plugin.json'), { description: 'Superpowers' });
  put(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), { plugins: { 'sp@market': [{ scope: 'project', version: '1.0.0', installPath: '/elsewhere' }, { scope: 'user', version: '2.0.0', installPath: plug }] } });
  put(path.join(home, '.claude', 'settings.json'), { enabledPlugins: { 'sp@market': true } });
  put(path.join(home, '.claude.json'), { mcpServers: { github: { type: 'http', url: 'https://x' } }, projects: { [proj]: { mcpServers: { local: { command: 'node', args: ['a'] } } } } });
  put(path.join(proj, '.mcp.json'), { mcpServers: { db: { command: 'pg' } } });
  put(path.join(home, '.claude', 'agents', 'reviewer.md'), '---\nname: reviewer\ndescription: Reviews\n---\n');
  const market = path.join(home, 'markets', 'market');
  put(path.join(market, '.claude-plugin', 'marketplace.json'), { plugins: [{ name: 'sp', version: '2.1.0', description: 'S' }, { name: 'other', description: 'O' }] });
  return { plug, market };
}

describe('Claude installed items', () => {
  it('lists skills, plugin skill groups and MCP from fixture homes', () => {
    fixture();
    const skills = listClaudeItems('skills', proj, home);
    expect(skills.global.map((s) => [s.name, s.description, s.canDelete])).toEqual([['deploy', 'Ship it', true]]);
    expect(skills.project.map((s) => s.name)).toEqual(['lint']);
    expect(skills.groups).toEqual([expect.objectContaining({ label: 'sp', version: '2.0.0', items: [expect.objectContaining({ name: 'tdd', canDelete: false })] })]);
    const plugins = listClaudeItems('plugins', proj, home);
    expect(plugins.global).toEqual([expect.objectContaining({ name: 'sp@market', version: '2.0.0', enabled: true, description: 'Superpowers', canToggle: true })]);
    const mcp = listClaudeItems('mcp', proj, home);
    expect(mcp.global.map((m) => [m.name, m.description])).toEqual([['github', 'http · https://x']]);
    expect(mcp.project.map((m) => m.name)).toEqual(['db', 'local']);
    expect(listClaudeItems('agents', proj, home).global.map((a) => a.name)).toEqual(['reviewer']);
  });

  it('trash target only for user skills and agents', () => {
    const { plug } = fixture();
    expect(claudeTrashTarget(path.join(home, '.claude', 'skills', 'deploy'), proj, home)).toBe(path.join(home, '.claude', 'skills', 'deploy'));
    expect(claudeTrashTarget(path.join(plug, 'skills', 'tdd'), proj, home)).toBeNull();
    expect(claudeTrashTarget(path.join(home, '.claude', 'skills', '..', 'settings.json'), proj, home)).toBeNull();
    expect(claudeTrashTarget(path.join(home, '.claude', 'agents', 'reviewer.md'), proj, home)).toMatch(/reviewer\.md$/);
  });
});

describe('Claude CLI actions', () => {
  it('refuses option-like refs', async () => {
    const run = vi.fn<CliRunner>(async () => ok());
    expect(await pluginAction('uninstall', '--help', run)).toMatchObject({ ok: false });
    expect(await pluginAction('enable', 'x; rm -rf ~', run)).toMatchObject({ ok: false });
    expect(await removeMcpServer('-s', 'global', null, run)).toMatchObject({ ok: false });
    expect(await marketplaceAction({ action: 'add', source: '--evil', scope: 'user' }, run)).toMatchObject({ ok: false });
    expect(await marketplaceAction({ action: 'install', ref: 'a@b', scope: 'everywhere' }, run)).toMatchObject({ ok: false });
    expect(run).not.toHaveBeenCalled();
  });

  it('install passes ref and scope as separate argv', async () => {
    const run = vi.fn<CliRunner>(async () => ok());
    await marketplaceAction({ action: 'install', ref: 'sp@market', scope: 'project' }, run);
    await pluginAction('uninstall', 'sp@market', run);
    await removeMcpServer('db', 'project', '/code/app', run);
    await marketplaceAction({ action: 'add', source: 'owner/repo with space', scope: 'user' }, run);
    expect(run.mock.calls.map((c) => [c[0], c[1]])).toEqual([
      ['claude', ['plugin', 'install', 'sp@market', '-s', 'project']],
      ['claude', ['plugin', 'uninstall', 'sp@market', '-y']],
      ['claude', ['mcp', 'remove', 'db', '-s', 'project']],
      ['claude', ['plugin', 'marketplace', 'add', 'owner/repo with space', '--scope', 'user']],
    ]);
    expect(run.mock.calls[2]![2]).toEqual({ cwd: '/code/app' });
  });

  it('a failing CLI reports its own message', async () => {
    const run: CliRunner = async () => ({ ok: false, code: 1, stdout: '', stderr: '\x1b[31mPlugin not found\x1b[0m', timedOut: false });
    expect(await pluginAction('update', 'x@y', run)).toEqual({ ok: false, error: 'claude plugin update: Plugin not found' });
  });

  it('marketplaces and the update check compare versions', async () => {
    const { market } = fixture();
    const run: CliRunner = async () => ok(JSON.stringify([{ name: 'market', source: 'github', repo: 'o/r', installLocation: market }]));
    const list = await listMarketplaces(run, home);
    expect(list[0]!.plugins.map((p) => [p.ref, p.installed, p.installedVersion ?? null])).toEqual([['other@market', false, null], ['sp@market', true, '2.0.0']]);
    expect(await pluginUpdates(run, home)).toEqual([{ ref: 'sp@market', latestVersion: '2.1.0', updateAvailable: true }]);
    expect(compareVersions('1.10.0', '1.9.0')).toBeLessThan(0);
  });
});

describe('opencode installed items', () => {
  it('reads agents, commands and MCP from jsonc', () => {
    const cfg = path.join(home, 'cfg', 'opencode');
    const prev = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = path.join(home, 'cfg');
    try {
      put(path.join(cfg, 'agent', 'planner.md'), '---\ndescription: Plans\n---\n');
      put(path.join(proj, '.opencode', 'command', 'ship.md'), 'x');
      put(path.join(cfg, 'opencode.jsonc'), '{\n // comment\n "mcp": { "gh": { "type": "remote", "url": "https://g", }, "off": { "command": ["x"], "enabled": false } },\n}');
      expect(listOpencodeItems('agents', proj, home).global.map((a) => [a.name, a.description])).toEqual([['planner', 'Plans']]);
      expect(listOpencodeItems('commands', proj, home).project.map((a) => a.name)).toEqual(['ship']);
      expect(listOpencodeItems('mcp', proj, home).global.map((m) => [m.name, m.enabled])).toEqual([['gh', true], ['off', false]]);
      expect(parseJsonc('{"a": "// not a comment"}')).toEqual({ a: '// not a comment' });
    } finally { if (prev === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = prev; }
  });
});
