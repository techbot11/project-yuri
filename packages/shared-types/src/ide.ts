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
  /** The session that started this one through the agent control tools (or a task's lead); null for the user's. */
  parentSessionId: string | null; createdBy: 'user' | 'agent';
}

export interface IdeSettings {
  activeProjectId: string | null; activeSessionId: string | null; activeGroupId: string | null;
  defaultView: IdeView;
  chatDefaults: Partial<Record<IdeAdapterId, { permissionMode?: IdePermissionMode; model?: string; effort?: string }>>;
  /** The team role library as stored (the daemon seeds the built-ins); per-repo switches by root project id. */
  taskRoles: IdeTaskRole[];
  taskRolesDisabledByProject: Record<string, string[]>;
  /** Phase 5 app settings (missing in older rows: read with these defaults). */
  autoArchive: boolean; keepAwake: boolean; notifyDone: boolean; notifyNeedsYou: boolean; zoom: number;
  /** Shortcut overrides by action id (an empty string turns that shortcut off). */
  hotkeys: Record<string, string>;
}

export interface IdeState {
  projects: IdeProject[]; groups: IdeGroup[]; sessions: IdeSession[]; terminals: IdeTerminal[]; settings: IdeSettings;
  tasks: IdeTask[]; taskMembers: IdeTaskMember[]; taskGates: IdeTaskGate[];
}

export interface IdeSessionStatus { working: boolean; awaitingInput: boolean; tool: string | null; lastEventAt: number }

export interface IdeApprovalRequest {
  id: string; sessionId: string; kind: 'tool' | 'question' | 'plan' | 'elicitation';
  title: string; detail: string; input?: unknown; questions?: unknown; canAlways: boolean; createdAt: number;
}

export type ChatItem = {
  kind: 'user' | 'assistant' | 'thinking' | 'tool' | 'tool_result' | 'system' | 'error' | 'task';
  id: string; text?: string; tool?: string; input?: unknown; output?: string; partial?: boolean; at: number;
  /** Taken back by the user (retract): drop it from the transcript. */
  removed?: boolean;
  /** A background task (kind 'task'): the SDK's task id, what runs, and running | completed | failed | stopped. */
  taskId?: string; taskKind?: 'agent' | 'command' | 'other'; status?: string;
  /** An error that means the agent is not signed in: the chat offers to run its sign-in. */
  signIn?: boolean;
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

// ── Phase 3: git, worktrees, pull requests, terminals ──

export interface IdeGitOpResult { ok: boolean; output: string }
export interface IdeGitBranches { current: string | null; local: string[]; remote: string[] }
export interface IdeGitRef { name: string; kind: 'head' | 'branch' | 'remote' | 'tag' }
export interface IdeGitCommit {
  hash: string; shortHash: string; author: string; email: string; ts: number; subject: string; parents: string[]; refs: IdeGitRef[];
}
export interface IdeGitGraph { commits: IdeGitCommit[]; hasMore: boolean }
export interface IdeCommitFile { status: string; path: string; oldPath?: string }
export interface IdeStashEntry { ref: string; index: number; branch: string | null; subject: string; ts: number }

export interface IdeWorktree { path: string; branch: string | null; head: string | null; isMain: boolean; isLocked: boolean; isPrunable: boolean }
export interface IdeWorktreeSuggestion { path: string; branch: string; baseBranch: string | null; unavailableBranches: string[] }

export type IdePrState = 'open' | 'draft' | 'merged' | 'closed';
export type IdePrChecks = 'passing' | 'failing' | 'pending' | 'none';
export interface IdePrCheck { name: string; status: 'passing' | 'failing' | 'pending' | 'skipped'; url: string | null }
export interface IdePrSummary { number: number; title: string; url: string; state: IdePrState; checks: IdePrChecks; headRefName: string; baseRefName: string }
export interface IdePrComment { id: string; author: string; body: string; createdAt: string; url: string | null }
export interface IdePrThread {
  id: string; path: string; line: number | null; side: 'left' | 'right'; resolved: boolean; outdated: boolean;
  canResolve: boolean; canReply: boolean; diffHunk: string; comments: IdePrComment[];
}
export interface IdePrReview { id: string; author: string; state: 'approved' | 'changes-requested' | 'commented' | 'dismissed' | 'pending'; body: string; submittedAt: string }
export type IdePrMergeMethod = 'squash' | 'merge' | 'rebase';
export type IdePrDetail = IdePrSummary & {
  body: string; author: string; createdAt: string; updatedAt: string; additions: number; deletions: number;
  reviewDecision: 'approved' | 'changes-requested' | 'review-required' | null; reviewers: string[]; labels: string[];
  checkList: IdePrCheck[]; comments: IdePrComment[]; reviews: IdePrReview[]; threads: IdePrThread[];
  files: { path: string; additions: number; deletions: number }[]; headOid: string; diff: { base: string; head: string } | null;
  mergeMethods: IdePrMergeMethod[]; mergeBlockReason: string | null; viewerIsAuthor: boolean;
};
export type IdeActionResult = { ok: true } | { ok: false; error: string };

export interface IdeTerminal { id: string; projectId: string; name: string; cwd: string; command: string | null; scriptName: string | null; createdAt: number }
export interface IdeScript { name: string; command: string }
export interface IdeProjectScripts {
  kind: 'nodejs' | 'go' | 'java'; scripts: IdeScript[]; install: { label: string; command: string }; clean: { label: string; command: string };
  packageManager?: 'npm' | 'pnpm' | 'yarn' | 'bun'; detectedPackageManager?: 'npm' | 'pnpm' | 'yarn' | 'bun';
  runtime?: { label: string; detail?: string; missing?: boolean };
}

// ── team mode (Phase 4) ──
export type IdeTaskStatus = 'composing' | 'running' | 'awaiting-approval' | 'paused' | 'done' | 'failed' | 'cancelled';
export type IdeApprovalMode = 'gated' | 'autonomous';
export interface IdeTaskRole {
  id: string; name: string; label: string; icon?: string; description: string; systemPrompt: string;
  writes: boolean; requiredSkills: string[]; resources: string[]; builtIn?: boolean; enabled: boolean;
}
export interface IdeRoleLaunch { systemPrompt: string; permissionMode: 'auto'; disallowedTools?: string[]; readDirs?: string[]; displayName?: string }
export type IdeMemberState = 'starting' | 'working' | 'idle' | 'blocked' | 'done' | 'failed' | 'dismissed';
export interface IdeTask {
  id: string; projectId: string; title: string; brief: string; status: IdeTaskStatus; approvalMode: IdeApprovalMode;
  roleIds: string[]; leadSessionId: string | null; summary: string | null; createdAt: number; endedAt: number | null; endedReason: string | null;
}
export interface IdeTaskMember {
  id: string; taskId: string; sessionId: string; projectId: string; roleId: string; role: string; title: string;
  charter: string; reportsTo: string | null; writes: boolean; skillsRequired: string[]; skillsSeen: string[]; launch: IdeRoleLaunch;
  hiredAt: number; dismissedAt: number | null; state: IdeMemberState;
}
export interface IdeTaskGate {
  id: string; taskId: string; memberId: string; checkpoint: string; summary: string; at: number;
  decision: 'approved' | 'rejected' | null; decidedAt: number | null; note: string | null;
}
export type IdeTaskMessageKind = 'brief' | 'hire' | 'note' | 'question' | 'answer' | 'handoff' | 'progress' | 'result' | 'blocked'
  | 'dismiss' | 'gate-request' | 'gate-decision' | 'user';
export interface IdeTaskMessage { id: string; taskId: string; kind: IdeTaskMessageKind; from?: string; to?: string; body: string; artifacts?: string[]; at: number }

// ── history (Phase 5) ──
export interface IdeHistoryEntry {
  adapterId: 'claude' | 'opencode'; resumeId: string; title: string; firstAt: number; lastAt: number;
  events: number; cwd: string | null; open: boolean;
}
