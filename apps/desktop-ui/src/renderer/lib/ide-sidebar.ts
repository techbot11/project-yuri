import type { IdeApprovalRequest, IdeGroup, IdeProject, IdeSession, IdeSessionStatus, IdeState, IdeTask } from './ide-types'

/** The Home project's fixed id (the daemon's HOME_PROJECT_ID). */
export const HOME_ID = 'home'

export type Ring = 'working' | 'needs-you' | 'idle'
export interface SidebarSession { session: IdeSession; ring: Ring; /** 0 for the user's; 1+ for sessions an agent started under another. */ depth: number }
export interface SidebarTask { task: IdeTask; count: number; waiting: boolean }
export interface SidebarGroup {
  group: IdeGroup | null
  /** The Home project's own section (the home folder; first, never grouped). */
  home?: boolean
  projects: { project: IdeProject; sessions: SidebarSession[]; tasks: SidebarTask[]; worktrees: { project: IdeProject; sessions: SidebarSession[]; tasks: SidebarTask[] }[] }[]
}

/**
 * The sidebar's tree: groups in order (ungrouped last), pinned sessions first, archived ones hidden. Sessions an
 * agent started sit under their parent; team members are not listed (their task row opens the task view).
 */
export function sidebarModel(state: IdeState, status: Record<string, IdeSessionStatus>, approvals: IdeApprovalRequest[]): SidebarGroup[] {
  const waiting = new Set(approvals.map((a) => a.sessionId))
  const members = new Set((state.taskMembers ?? []).map((m) => m.sessionId))
  const ringOf = (s: IdeSession): Ring => (waiting.has(s.id) || status[s.id]?.awaitingInput ? 'needs-you' : status[s.id]?.working ? 'working' : 'idle')
  const sessionsOf = (p: IdeProject): SidebarSession[] => {
    const here = state.sessions.filter((s) => s.projectId === p.id && s.archivedAt === null && !members.has(s.id))
    const ids = new Set(here.map((s) => s.id))
    const sorted = (list: IdeSession[]) => [...list].sort((a, b) => Number(b.pinned) - Number(a.pinned) || a.order - b.order)
    const out: SidebarSession[] = []
    const walk = (s: IdeSession, depth: number) => {
      out.push({ session: s, ring: ringOf(s), depth })
      for (const c of sorted(here.filter((x) => x.parentSessionId === s.id))) walk(c, depth + 1)
    }
    for (const s of sorted(here.filter((x) => !x.parentSessionId || !ids.has(x.parentSessionId)))) walk(s, 0)
    return out
  }
  const tasksOf = (p: IdeProject): SidebarTask[] => (state.tasks ?? [])
    .filter((t) => t.projectId === p.id)
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((task) => ({
      task,
      count: (state.taskMembers ?? []).filter((m) => m.taskId === task.id && m.state !== 'dismissed').length,
      waiting: (state.taskGates ?? []).some((g) => g.taskId === task.id && !g.decision),
    }))
  const projectsIn = (groupId: string | null, home = false) => state.projects
    .filter((p) => (home ? p.id === HOME_ID : (p.groupId ?? null) === groupId && !p.parentProjectId && p.id !== HOME_ID))
    .sort((a, b) => a.order - b.order)
    .map((project) => ({
      project, sessions: sessionsOf(project), tasks: tasksOf(project),
      // Linked worktrees created from this project, listed under it.
      worktrees: state.projects.filter((w) => w.parentProjectId === project.id).sort((a, b) => a.order - b.order).map((w) => ({ project: w, sessions: sessionsOf(w), tasks: tasksOf(w) })),
    }))
  const groups = [...state.groups].sort((a, b) => a.order - b.order).map((group) => ({ group, projects: projectsIn(group.id) }))
  const ungrouped = projectsIn(null)
  const home = projectsIn(null, true)
  return [...(home.length ? [{ group: null, home: true, projects: home }] : []), ...groups, ...(ungrouped.length ? [{ group: null, projects: ungrouped }] : [])]
}

/** The main process's native helpers (preload `window.yuri.ide`); absent outside Electron. */
type IdeBridge = {
  pickFolder?(): Promise<string | null>; pickFile?(): Promise<string | null>; pickFiles?(): Promise<string[]>; reveal?(p: string): Promise<void>
  trash?(p: string): Promise<{ ok: boolean; error?: string }>; pathForFile?(f: File): string
  keepAwake?(on: boolean): void; badge?(n: number): void; zoom?(factor: number): void; notify?(title: string, body: string): void
}
export const ideNative = (): IdeBridge => ((window as unknown as { yuri?: { ide?: IdeBridge } }).yuri?.ide ?? {})
