// apps/daemon/src/ide/agents/claude-launcher.ts
//
// Claude Code in the IDE's terminal view: the user's own `claude` TUI, with Yuri's yuri-ide-events hook
// plugin loaded for this session only (never installed into ~/.claude), and the `yuri-ide` control MCP
// server given per session with --mcp-config. The resume id goes into argv, so it must be a UUID:
// anything else could be read as a flag. Variadic flags get ONE comma-joined value so they cannot swallow
// the flags after them. The control bearer is only ever in env.

import { AUTO_ALLOWED_CONTROL_TOOLS, controlMcpConfigArg, type ControlProxy } from '../control/inject';
import { loginShellLaunch, tokenizeArgs, type IdeAdapter, type RoleArgs } from './core';

function roleFlags(r: RoleArgs): string[] {
  const out = ['--append-system-prompt-file', r.promptFile, '--permission-mode', r.permissionMode];
  if (r.disallowedTools?.length) out.push('--disallowedTools', r.disallowedTools.join(','));
  if (r.displayName) out.push('--name', r.displayName);
  for (const d of r.readDirs ?? []) out.push('--add-dir', d);
  return out;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function claudeAdapter(deps: { pluginDir: string; eventsPath: string; nodePath: string; packaged: boolean; control?: ControlProxy & { sock: string } }): IdeAdapter {
  return {
    id: 'claude',
    displayName: 'Claude Code',
    features: { chat: true, terminal: true, resume: true, history: true, models: true, permissionModes: true, teamRoles: true },
    buildLaunchSpec({ sessionId, resumeId, extraArgs, role, controlToken }) {
      if (resumeId && !UUID_RE.test(resumeId)) throw new Error(`Not a Claude session id: ${resumeId}`);
      const control = deps.control && controlToken
        ? ['--mcp-config', controlMcpConfigArg(deps.control), '--allowedTools', AUTO_ALLOWED_CONTROL_TOOLS.join(',')]
        : [];
      const args = ['--plugin-dir', deps.pluginDir, ...(resumeId ? ['--resume', resumeId] : []), ...control, ...(role ? roleFlags(role) : []), ...tokenizeArgs(extraArgs)];
      return {
        ...loginShellLaunch('claude', args),
        env: {
          YURI_IDE_SESSION_ID: sessionId,
          YURI_IDE_EVENTS_PATH: deps.eventsPath,
          // The hook bridge runs on this node; in the packaged app it is Electron's binary in node mode.
          YURI_IDE_NODE: deps.nodePath,
          ...(deps.packaged ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
          CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS: '5000',
          ...(deps.control && controlToken ? { YURI_IDE_CONTROL_SOCK: deps.control.sock, YURI_IDE_CONTROL_TOKEN: controlToken } : {}),
        },
      };
    },
  };
}
