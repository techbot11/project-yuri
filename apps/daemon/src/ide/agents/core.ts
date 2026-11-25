// apps/daemon/src/ide/agents/core.ts
//
// What an IDE agent adapter is (Claude Code, opencode, a plain terminal), the registry, and how a CLI
// is launched in a PTY: through the user's interactive login shell, so their PATH, nvm and aliases
// apply exactly as in their own terminal. Args ride "$@", so nothing is quoted by hand.

import fs from 'node:fs';
import type { IdeAdapterId } from '@yuri/shared-types';

export interface IdeAdapterFeatures {
  chat: boolean; terminal: boolean; resume: boolean; history: boolean;
  models: boolean; permissionModes: boolean; teamRoles: boolean;
}
export interface LaunchSpec { file: string; args: string[]; env: Record<string, string> }
/** A team member's launch: its role prompt file plus the permission limits its role sets. */
export interface RoleArgs { promptFile: string; permissionMode: 'auto'; disallowedTools?: string[]; readDirs?: string[]; displayName?: string }
export interface LaunchInput { sessionId: string; resumeId?: string | null; extraArgs?: string | null; role?: RoleArgs; controlToken?: string }
export interface IdeAdapter {
  id: IdeAdapterId;
  displayName: string;
  features: IdeAdapterFeatures;
  buildLaunchSpec(o: LaunchInput): LaunchSpec;
}

/** $SHELL, else the first of zsh/bash/sh that exists. */
export function resolveUnixShell(): string {
  for (const c of [process.env.SHELL, '/bin/zsh', '/bin/bash', '/bin/sh']) if (c && fs.existsSync(c)) return c;
  return '/bin/sh';
}

export function loginShellLaunch(bin: string, args: string[], shell: string = resolveUnixShell()): { file: string; args: string[] } {
  return { file: shell, args: ['-i', '-l', '-c', `exec ${bin} "$@"`, '--', ...args] };
}

/** Splits a user's "extra args" field like a shell would for simple quoting ("a b" / 'a b'). */
export function tokenizeArgs(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) out.push(m[1] ?? m[2] ?? m[3] ?? '');
  return out;
}

export const plainAdapter: IdeAdapter = {
  id: 'plain',
  displayName: 'Terminal',
  features: { chat: false, terminal: true, resume: false, history: false, models: false, permissionModes: false, teamRoles: false },
  buildLaunchSpec: () => ({ file: resolveUnixShell(), args: ['-i', '-l'], env: {} }),
};

export class IdeAdapterRegistry {
  private readonly adapters = new Map<IdeAdapterId, IdeAdapter>();
  register(a: IdeAdapter): void { this.adapters.set(a.id, a); }
  get(id: IdeAdapterId): IdeAdapter | null { return this.adapters.get(id) ?? null; }
  list(): IdeAdapter[] { return [...this.adapters.values()]; }
}
