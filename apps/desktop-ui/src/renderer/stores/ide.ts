import { create } from 'zustand'
import { ideRequest } from '../lib/ide-messages'
import type { ChatItem, IdeApprovalRequest, IdeLspStatus, IdePrSummary, IdeSessionStatus, IdeState, IdeTaskMessage } from '../lib/ide-types'

/** Yuri IDE state as the daemon reports it. Terminal bytes are NOT here: they go straight to xterm (ideTerminalBus). */
export interface IdeStoreState {
  state: IdeState | null
  status: Record<string, IdeSessionStatus>
  chat: Record<string, ChatItem[]>
  queue: Record<string, { id: string; text: string }[]>
  approvals: IdeApprovalRequest[]
  opencodeAvailable: boolean
  exited: Record<string, number | null>
  /** Language server state per `projectId::languageId` (ide_lsp_status). */
  lsp: Record<string, IdeLspStatus>
  /** The session open in the centre pane. */
  activeSessionId: string | null
  setActiveSession(id: string | null): void
  /** The Git panel's commit message per project (kept across tab switches) and whether AI is writing one. */
  commitDrafts: Record<string, string>
  generatingCommit: Record<string, boolean>
  setCommitDraft(projectId: string, message: string): void
  setGeneratingCommit(projectId: string, on: boolean): void
  /** The pull request for each project's checked-out branch (null = none); PR URLs each session opened. */
  pullRequests: Record<string, IdePrSummary | null>
  sessionPullRequestUrls: Record<string, string[]>
  /** Each open task's coordination log (loaded on open, then kept current by ide_task_message). */
  taskMessages: Record<string, IdeTaskMessage[]>
  /** Whether the New Task dialog is open, and for which project. */
  newTaskFor: string | null
  setNewTaskFor(projectId: string | null): void
}

export const useIdeStore = create<IdeStoreState>((set) => ({
  state: null,
  status: {},
  chat: {},
  queue: {},
  approvals: [],
  opencodeAvailable: false,
  exited: {},
  lsp: {},
  activeSessionId: null,
  setActiveSession: (id) => set({ activeSessionId: id }),
  commitDrafts: {},
  generatingCommit: {},
  setCommitDraft: (projectId, message) => set((s) => ({ commitDrafts: { ...s.commitDrafts, [projectId]: message } })),
  setGeneratingCommit: (projectId, on) => set((s) => ({ generatingCommit: { ...s.generatingCommit, [projectId]: on } })),
  pullRequests: {},
  sessionPullRequestUrls: {},
  taskMessages: {},
  newTaskFor: null,
  setNewTaskFor: (projectId) => set({ newTaskFor: projectId }),
}))

export type IdeStoreApi = typeof useIdeStore

// ── pull requests (looked up through the user's gh; nothing runs unless the IDE is open) ──

const prInFlight = new Map<string, Promise<void>>()
const prLastAt = new Map<string, number>()

/** Re-reads the PR for a project's branch; `maxAgeMs` skips it when it was read that recently. */
export function refreshPullRequest(projectId: string, maxAgeMs = 0): Promise<void> {
  const running = prInFlight.get(projectId)
  if (running) return running
  if (maxAgeMs > 0 && Date.now() - (prLastAt.get(projectId) ?? 0) < maxAgeMs) return Promise.resolve()
  const run = ideRequest<{ available: boolean; pr: IdePrSummary | null }>('ide_pr_lookup', { projectId })
    .then((r) => { if (r.available) useIdeStore.setState((s) => ({ pullRequests: { ...s.pullRequests, [projectId]: r.pr } })) })
    .catch(() => {})
    .finally(() => { prLastAt.set(projectId, Date.now()); prInFlight.delete(projectId) })
  prInFlight.set(projectId, run)
  return run
}

/** PR URLs each listed Claude session opened (all sessions when empty). */
export function refreshSessionPullRequests(sessionIds: string[] = []): Promise<void> {
  return ideRequest<Record<string, string[]>>('ide_pr_session_links', { sessionIds })
    .then((links) => useIdeStore.setState((s) => ({ sessionPullRequestUrls: { ...s.sessionPullRequestUrls, ...links } })))
    .catch(() => {})
}
