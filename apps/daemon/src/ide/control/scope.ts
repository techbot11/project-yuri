// apps/daemon/src/ide/control/scope.ts
//
// Who is calling an agent control tool and what it may reach: the caller is the session whose bearer the
// host checked; its reach is its own project tree (the root project and that root's worktrees). Every id
// a tool takes is resolved through this scope, so nothing outside the tree can be named.

import type { IdeProject, IdeSession, IdeState, IdeTerminal } from '@yuri/shared-types';

/** A failure the agent should read (the message is shown to it as the tool result). */
export class ControlError extends Error {
  constructor(message: string) { super(message); this.name = 'ControlError'; }
}
export const fail = (message: string): never => { throw new ControlError(message); };

export interface Scope { caller: IdeSession; callerProject: IdeProject; root: IdeProject; projects: IdeProject[] }

export function resolveScope(state: IdeState, callerSessionId: string): Scope {
  const caller = state.sessions.find((s) => s.id === callerSessionId);
  if (!caller) fail('This session is not a Yuri IDE session, so the IDE tools do not apply to it.');
  const callerProject = state.projects.find((p) => p.id === caller!.projectId);
  if (!callerProject) fail('This session has no project.');
  const rootId = callerProject!.parentProjectId ?? callerProject!.id;
  const root = state.projects.find((p) => p.id === rootId);
  if (!root) fail('This project tree is missing its root.');
  return { caller: caller!, callerProject: callerProject!, root: root!, projects: state.projects.filter((p) => p.id === rootId || p.parentProjectId === rootId) };
}

export const inScope = (scope: Scope, projectId: string): boolean => scope.projects.some((p) => p.id === projectId);

/** The named project in the tree, or the caller's own when none is named. */
export function scopedProject(scope: Scope, projectId: unknown): IdeProject {
  if (typeof projectId !== 'string' || !projectId) return scope.callerProject;
  const p = scope.projects.find((x) => x.id === projectId);
  if (!p) fail(`No project "${projectId}" in this tree. Use list_projects to see what you can reach.`);
  return p!;
}

export function scopedSession(state: IdeState, scope: Scope, sessionId: string): IdeSession {
  const s = state.sessions.find((x) => x.id === sessionId);
  if (!s || !inScope(scope, s.projectId)) fail(`No session "${sessionId}" in this project. Use list_sessions to see what you can reach.`);
  return s!;
}

export function scopedTerminal(state: IdeState, scope: Scope, terminalId: string): IdeTerminal {
  const t = state.terminals.find((x) => x.id === terminalId);
  if (!t || !inScope(scope, t.projectId)) fail(`No terminal "${terminalId}" in this project. Use list_terminals to see what you can reach.`);
  return t!;
}

export const str = (args: Record<string, unknown>, key: string): string | undefined => {
  const v = args[key];
  return typeof v === 'string' && v.length > 0 ? v : undefined;
};
export const requireStr = (args: Record<string, unknown>, key: string): string => str(args, key) ?? fail(`"${key}" is required.`);

/** A trailing-chars cap for output tools: default 4,000, between 200 and 100,000. */
export const outputLimit = (v: unknown): number => Math.max(200, Math.min(100_000, typeof v === 'number' && Number.isFinite(v) ? v : 4_000));
