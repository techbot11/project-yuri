// apps/daemon/src/ide/control/inject.ts
//
// How Claude Code sessions in Yuri IDE get the agent control tools: the `yuri-ide` stdio MCP server
// (resources/yuri-ide-events/scripts/control.cjs) given per session — `--mcp-config` in the terminal view,
// SDK `mcpServers` in chat — never installed into the user's config. The session's bearer is minted per
// start and lives only in the child env / the SDK options; the argv JSON holds `${…}` placeholders that
// Claude expands from that env. Tools that run shell commands are left to the session's own permission
// prompt; the rest are allowed without one.

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const CONTROL_SERVER = 'yuri-ide';

export const CONTROL_TOOL_NAMES = [
  'list_projects', 'list_sessions', 'read_session_output', 'list_worktrees', 'create_worktree', 'remove_worktree',
  'spawn_session', 'send_prompt', 'interrupt_session', 'close_session', 'move_session', 'rename_session', 'notify_user',
  'list_terminals', 'read_terminal_output', 'create_terminal', 'write_terminal', 'interrupt_terminal', 'close_terminal', 'rename_terminal',
  'team_hire', 'team_message', 'team_report', 'team_interrupt', 'team_roster', 'team_dismiss', 'team_request_gate', 'team_finish',
] as const;

/** These type into a shell, so the session's own permission prompt decides them. */
const ASK_FIRST = new Set<string>(['create_terminal', 'write_terminal']);

export const AUTO_ALLOWED_CONTROL_TOOLS: string[] = CONTROL_TOOL_NAMES.filter((n) => !ASK_FIRST.has(n)).map((n) => `mcp__${CONTROL_SERVER}__${n}`);

export interface ControlProxy { nodePath: string; scriptPath: string; packaged: boolean }

/**
 * The `yuri-ide` server entry: literal paths, `${…}` placeholders for the session's own values, which Claude
 * expands from its env (verified live). Placeholders in BOTH views: the Agent SDK serialises `mcpServers` into
 * the CLI's `--mcp-config` argv, where any same-user `ps` could read a real token.
 */
function controlServerEntry(o: ControlProxy): Record<string, unknown> {
  return {
    type: 'stdio', command: o.nodePath, args: [o.scriptPath],
    env: {
      YURI_IDE_SESSION_ID: '${YURI_IDE_SESSION_ID}',
      YURI_IDE_CONTROL_SOCK: '${YURI_IDE_CONTROL_SOCK}',
      YURI_IDE_CONTROL_TOKEN: '${YURI_IDE_CONTROL_TOKEN}',
      ...(o.packaged ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
    },
  };
}

/** The `--mcp-config` JSON for the terminal view. */
export function controlMcpConfigArg(o: ControlProxy): string {
  return JSON.stringify({ mcpServers: { [CONTROL_SERVER]: controlServerEntry(o) } });
}

/** The same server for the Agent SDK's `mcpServers` (the values come from the chat's env, see controlEnv). */
export function controlMcpServerForSdk(o: ControlProxy): Record<string, unknown> {
  return { [CONTROL_SERVER]: controlServerEntry(o) };
}

/** The env a session needs for its control server (only ever in the child's env). */
export function controlEnv(v: { sock: string; token: string }): Record<string, string> {
  return { YURI_IDE_CONTROL_SOCK: v.sock, YURI_IDE_CONTROL_TOKEN: v.token };
}

export function mintControlToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString('hex');
  return { token, hash: createHash('sha256').update(token).digest('hex') };
}

const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** A team member's appended system prompt, as a 0600 file in a 0700 folder (`--append-system-prompt-file`). */
export function writeRolePrompt(dir: string, sessionId: string, text: string): string {
  if (!SESSION_ID_RE.test(sessionId)) throw new Error(`Bad session id: ${sessionId}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${sessionId}.md`);
  fs.writeFileSync(file, text, { encoding: 'utf8', mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return file;
}
