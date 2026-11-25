import type { IdeApprovalRequest, IdeGroup, IdeProject, IdeSession, IdeSessionStatus, IdeState } from './ide-types'

export type Ring = 'working' | 'needs-you' | 'idle'
export interface SidebarGroup {
  group: IdeGroup | null
  projects: { project: IdeProject; sessions: { session: IdeSession; ring: Ring }[]; worktrees: { project: IdeProject; sessions: { session: IdeSession; ring: Ring }[] }[] }[]
}

/** The sidebar's tree: groups in order (ungrouped last), pinned sessions first, archived ones hidden. */
export function sidebarModel(state: IdeState, status: Record<string, IdeSessionStatus>, approvals: IdeApprovalRequest[]): SidebarGroup[] {
  const waiting = new Set(approvals.map((a) => a.sessionId))
  const ringOf = (s: IdeSession): Ring => (waiting.has(s.id) || status[s.id]?.awaitingInput ? 'needs-you' : status[s.id]?.working ? 'working' : 'idle')
  const sessionsOf = (p: IdeProject) => state.sessions
    .filter((s) => s.projectId === p.id && s.archivedAt === null)
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || a.order - b.order)
    .map((session) => ({ session, ring: ringOf(session) }))
  const projectsIn = (groupId: string | null) => state.projects
    .filter((p) => (p.groupId ?? null) === groupId && !p.parentProjectId)
    .sort((a, b) => a.order - b.order)
    .map((project) => ({
      project, sessions: sessionsOf(project),
      // Linked worktrees created from this project, listed under it.
      worktrees: state.projects.filter((w) => w.parentProjectId === project.id).sort((a, b) => a.order - b.order).map((w) => ({ project: w, sessions: sessionsOf(w) })),
    }))
  const groups = [...state.groups].sort((a, b) => a.order - b.order).map((group) => ({ group, projects: projectsIn(group.id) }))
  const ungrouped = projectsIn(null)
  return ungrouped.length ? [...groups, { group: null, projects: ungrouped }] : groups
}

/** The main process's native helpers (preload `window.yuri.ide`); absent outside Electron. */
type IdeBridge = {
  pickFolder?(): Promise<string | null>; pickFile?(): Promise<string | null>; pickFiles?(): Promise<string[]>; reveal?(p: string): Promise<void>
  trash?(p: string): Promise<{ ok: boolean; error?: string }>; pathForFile?(f: File): string
}
export const ideNative = (): IdeBridge => ((window as unknown as { yuri?: { ide?: IdeBridge } }).yuri?.ide ?? {})
