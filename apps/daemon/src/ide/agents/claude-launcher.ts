// apps/daemon/src/ide/agents/claude-launcher.ts
//
// Claude Code in the IDE's terminal view: the user's own `claude` TUI, with Yuri's yuri-ide-events hook
// plugin loaded for this session only (never installed into ~/.claude). The resume id goes into argv,
// so it must be a UUID: anything else could be read as a flag.

import { loginShellLaunch, tokenizeArgs, type IdeAdapter } from './core';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function claudeAdapter(deps: { pluginDir: string; eventsPath: string; nodePath: string; packaged: boolean }): IdeAdapter {
  return {
    id: 'claude',
    displayName: 'Claude Code',
    features: { chat: true, terminal: true, resume: true, history: true, models: true, permissionModes: true, teamRoles: true },
    buildLaunchSpec({ sessionId, resumeId, extraArgs }) {
      if (resumeId && !UUID_RE.test(resumeId)) throw new Error(`Not a Claude session id: ${resumeId}`);
      const args = ['--plugin-dir', deps.pluginDir, ...(resumeId ? ['--resume', resumeId] : []), ...tokenizeArgs(extraArgs)];
      return {
        ...loginShellLaunch('claude', args),
        env: {
          YURI_IDE_SESSION_ID: sessionId,
          YURI_IDE_EVENTS_PATH: deps.eventsPath,
          // The hook bridge runs on this node; in the packaged app it is Electron's binary in node mode.
          YURI_IDE_NODE: deps.nodePath,
          ...(deps.packaged ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
          CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS: '5000',
        },
      };
    },
  };
}
