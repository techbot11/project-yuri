import { describe, expect, it } from 'vitest';
import { claudeAdapter } from './claude-launcher';
import { IdeAdapterRegistry, loginShellLaunch, plainAdapter } from './core';

const SESSION = 's1';
const UUID = '3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b';

describe('IDE adapters', () => {
  it('loginShellLaunch passes args through "$@" untouched (spaces and quotes need no escaping)', () => {
    const l = loginShellLaunch('claude', ["it's here", 'a b'], '/bin/zsh');
    expect(l).toEqual({ file: '/bin/zsh', args: ['-i', '-l', '-c', 'exec claude "$@"', '--', "it's here", 'a b'] });
  });

  it('claude launch spec resumes with --resume and passes the plugin dir', () => {
    const a = claudeAdapter({ pluginDir: '/p/yuri-ide-events', eventsPath: '/e.jsonl', nodePath: '/usr/bin/node', packaged: false });
    const spec = a.buildLaunchSpec({ sessionId: SESSION, resumeId: UUID });
    expect(spec.args.slice(-6)).toEqual(['exec claude "$@"', '--', '--plugin-dir', '/p/yuri-ide-events', '--resume', UUID]);
    expect(spec.env).toMatchObject({ YURI_IDE_SESSION_ID: SESSION, YURI_IDE_EVENTS_PATH: '/e.jsonl', YURI_IDE_NODE: '/usr/bin/node' });
  });

  it('claude launch spec rejects a resumeId that is not a UUID', () => {
    const a = claudeAdapter({ pluginDir: '/p', eventsPath: '/e', nodePath: '/n', packaged: false });
    expect(() => a.buildLaunchSpec({ sessionId: SESSION, resumeId: '--dangerously-skip-permissions' })).toThrow();
  });

  it('claude launch spec sets ELECTRON_RUN_AS_NODE only when packaged', () => {
    const dev = claudeAdapter({ pluginDir: '/p', eventsPath: '/e', nodePath: '/n', packaged: false }).buildLaunchSpec({ sessionId: SESSION });
    const pkg = claudeAdapter({ pluginDir: '/p', eventsPath: '/e', nodePath: '/n', packaged: true }).buildLaunchSpec({ sessionId: SESSION });
    expect(dev.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(pkg.env.ELECTRON_RUN_AS_NODE).toBe('1');
  });

  it('role flags are passed as separate argv entries; variadic lists are one value', () => {
    const a = claudeAdapter({ pluginDir: '/p', eventsPath: '/e', nodePath: '/n', packaged: false, control: { nodePath: '/n', scriptPath: '/c.cjs', packaged: false, sock: '/s.sock' } });
    const spec = a.buildLaunchSpec({ sessionId: SESSION, controlToken: 'tok', role: { promptFile: '/x/p.md', permissionMode: 'auto', disallowedTools: ['Edit', 'Write'], readDirs: ['docs/'], displayName: 'api' } });
    const args = spec.args;
    const at = (flag: string) => args[args.indexOf(flag) + 1];
    expect(at('--append-system-prompt-file')).toBe('/x/p.md');
    expect(at('--permission-mode')).toBe('auto');
    expect(at('--disallowedTools')).toBe('Edit,Write');
    expect(at('--name')).toBe('api');
    expect(at('--add-dir')).toBe('docs/');
    expect(at('--allowedTools')).toContain('mcp__yuri-ide__list_sessions');
    expect(JSON.parse(at('--mcp-config')!).mcpServers['yuri-ide'].args).toEqual(['/c.cjs']);
  });

  it('token is in env, not argv', () => {
    const a = claudeAdapter({ pluginDir: '/p', eventsPath: '/e', nodePath: '/n', packaged: false, control: { nodePath: '/n', scriptPath: '/c.cjs', packaged: false, sock: '/s.sock' } });
    const spec = a.buildLaunchSpec({ sessionId: SESSION, controlToken: 'secret-token' });
    expect(spec.args.join(' ')).not.toContain('secret-token');
    expect(spec.env).toMatchObject({ YURI_IDE_CONTROL_TOKEN: 'secret-token', YURI_IDE_CONTROL_SOCK: '/s.sock' });
    const none = a.buildLaunchSpec({ sessionId: SESSION });
    expect(none.args).not.toContain('--mcp-config');
    expect(none.env.YURI_IDE_CONTROL_TOKEN).toBeUndefined();
  });

  it('plain adapter has no chat and launches the login shell', () => {
    expect(plainAdapter.features.chat).toBe(false);
    expect(plainAdapter.buildLaunchSpec({ sessionId: SESSION }).args).toEqual(['-i', '-l']);
  });

  it('registry lists adapters in registration order', () => {
    const r = new IdeAdapterRegistry();
    const c = claudeAdapter({ pluginDir: '/p', eventsPath: '/e', nodePath: '/n', packaged: false });
    r.register(c);
    r.register(plainAdapter);
    expect(r.list().map((a) => a.id)).toEqual(['claude', 'plain']);
    expect(r.get('plain')).toBe(plainAdapter);
    expect(r.get('opencode')).toBeNull();
  });
});
