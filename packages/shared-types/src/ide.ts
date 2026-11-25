// Yuri IDE: the data the daemon, the session host and the renderer share
// (spec docs/superpowers/specs/2026-11-24-yuri-ide-design.md).

export type IdeAdapterId = 'claude' | 'opencode' | 'plain';
export type IdeView = 'chat' | 'terminal';
export type IdePermissionMode = 'ask' | 'accept-edits' | 'plan' | 'auto' | 'full-access';

export interface IdeGroup { id: string; name: string; gradient: string; order: number }

export interface IdeProject {
  id: string; name: string; path: string; color: string; groupId: string | null;
  badge: string | null; parentProjectId: string | null; worktreeBranch: string | null;
  packageManager: 'npm' | 'pnpm' | 'yarn' | 'bun' | null; worktreeSetup: string | null;
  worktreeCleanup: string | null; order: number; createdAt: number;
}

export interface IdeSession {
  id: string; projectId: string; name: string; cwd: string;
  adapterId: IdeAdapterId; view: IdeView; resumeId: string | null; extraArgs: string | null;
  pinned: boolean; nameSetByUser: boolean; order: number; createdAt: number;
  lastActiveAt: number | null; archivedAt: number | null;
}

export interface IdeSettings {
  activeProjectId: string | null; activeSessionId: string | null; activeGroupId: string | null;
  defaultView: IdeView;
  chatDefaults: Partial<Record<IdeAdapterId, { permissionMode?: IdePermissionMode; model?: string; effort?: string }>>;
}

export interface IdeState { projects: IdeProject[]; groups: IdeGroup[]; sessions: IdeSession[]; settings: IdeSettings }

export interface IdeSessionStatus { working: boolean; awaitingInput: boolean; tool: string | null; lastEventAt: number }

export interface IdeApprovalRequest {
  id: string; sessionId: string; kind: 'tool' | 'question' | 'plan' | 'elicitation';
  title: string; detail: string; input?: unknown; questions?: unknown; canAlways: boolean; createdAt: number;
}

export type ChatItem = {
  kind: 'user' | 'assistant' | 'thinking' | 'tool' | 'tool_result' | 'system' | 'error';
  id: string; text?: string; tool?: string; input?: unknown; output?: string; partial?: boolean; at: number;
};

// ── Phase 2: the editor ──

export interface IdeDirEntry { name: string; path: string; kind: 'dir' | 'file' | 'symlink'; ignored?: boolean }

export type IdeFileRead =
  | { path: string; kind: 'text'; size: number; mtimeMs: number; content: string }
  | { path: string; kind: 'binary' | 'too-large'; size: number }
  | { path: string; kind: 'error'; error: string };

export type IdeFsResult =
  | { ok: true; path?: string; size?: number; mtimeMs?: number }
  | { ok: false; error: string; code?: 'stale' };

export interface IdeSearchOptions { caseSensitive?: boolean; wholeWord?: boolean; include?: string[]; exclude?: string[] }
export interface IdeSearchMatch { path: string; line: number; column: number; snippet: string }

export type IdeSymbolKind = 'function' | 'class' | 'interface' | 'type' | 'enum' | 'const';
export interface IdeSymbol { name: string; kind: IdeSymbolKind; path: string; line: number; col: number }

export interface IdeGitFile {
  path: string; oldPath?: string; index: string | null; worktree: string | null;
  untracked: boolean; staged: boolean; isDir?: boolean;
}
export interface IdeGitStatus {
  enabled: boolean; branch: string | null; upstream: string | null; hasRemote: boolean;
  ahead: number; behind: number; files: IdeGitFile[];
}
export interface IdeFileVersions { original: string | null; modified: string | null }

export type IdeLspState = 'idle' | 'installing' | 'starting' | 'ready' | 'unavailable' | 'error';
export interface IdeLspStatus { projectId: string; languageId: string; state: IdeLspState; detail?: string }
