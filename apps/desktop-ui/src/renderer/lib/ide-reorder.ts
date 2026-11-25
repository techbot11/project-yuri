// Yuri IDE sidebar drag-and-drop: where a dragged group, project or session lands. Pure; the Sidebar sends
// the resulting order with the existing ide_*_reorder requests (and ide_projects_update for a group change).
// Home, worktrees and team members never move; a session stays in its project (moving one is move_session).

import { HOME_ID } from './ide-sidebar'
import type { IdeState } from './ide-types'

export const DRAG_TYPE = 'application/x-yuri-ide'
export type DragItem = { kind: 'group' | 'project' | 'session'; id: string }

/** `ids` with `dragId` moved in front of `targetId` (to the end for null). Unchanged when either is missing. */
export function moveBefore(ids: string[], dragId: string, targetId: string | null): string[] {
  if (!ids.includes(dragId) || dragId === targetId || (targetId !== null && !ids.includes(targetId))) return ids
  const rest = ids.filter((x) => x !== dragId)
  const at = targetId === null ? rest.length : rest.indexOf(targetId)
  return [...rest.slice(0, at), dragId, ...rest.slice(at)]
}

const same = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i])
const roots = (s: IdeState) => s.projects.filter((p) => !p.parentProjectId && p.id !== HOME_ID).sort((a, b) => a.order - b.order)

/** A project dropped into a group (null = ungrouped) before `beforeId` (null = that group's end); null = no-op. */
export function projectDrop(state: IdeState, dragId: string, target: { groupId: string | null; beforeId: string | null }): { groupId?: string | null; ids: string[] } | null {
  const p = state.projects.find((x) => x.id === dragId)
  if (!p || p.id === HOME_ID || p.parentProjectId || target.beforeId === dragId || target.beforeId === HOME_ID) return null
  if (target.groupId !== null && !state.groups.some((g) => g.id === target.groupId)) return null
  const all = roots(state).map((x) => x.id)
  const inGroup = roots(state).filter((x) => (x.groupId ?? null) === target.groupId && x.id !== dragId).map((x) => x.id)
  if (target.beforeId !== null && !inGroup.includes(target.beforeId)) return null
  // Land right before `beforeId`, or right after the group's last project (or at the end when the group is empty).
  const rest = all.filter((x) => x !== dragId)
  const anchor = target.beforeId ?? (inGroup.length ? rest[rest.indexOf(inGroup.at(-1)!) + 1] ?? null : null)
  const ids = moveBefore(all, dragId, anchor)
  const groupChanged = (p.groupId ?? null) !== target.groupId
  if (!groupChanged && same(ids, all)) return null
  return groupChanged ? { groupId: target.groupId, ids } : { ids }
}

/** Groups in their new order, or null when nothing moves. */
export function groupDrop(state: IdeState, dragId: string, beforeId: string | null): string[] | null {
  const all = [...state.groups].sort((a, b) => a.order - b.order).map((g) => g.id)
  const ids = moveBefore(all, dragId, beforeId)
  return same(ids, all) ? null : ids
}

/** A session's project's sessions in their new order (same project, not archived), or null for a no-op. */
export function sessionDrop(state: IdeState, dragId: string, beforeId: string | null): { projectId: string; ids: string[] } | null {
  const s = state.sessions.find((x) => x.id === dragId)
  const before = beforeId ? state.sessions.find((x) => x.id === beforeId) : null
  if (!s || (beforeId && (!before || before.projectId !== s.projectId))) return null
  const all = state.sessions.filter((x) => x.projectId === s.projectId && x.archivedAt === null).sort((a, b) => a.order - b.order).map((x) => x.id)
  const ids = moveBefore(all, dragId, beforeId)
  return same(ids, all) ? null : { projectId: s.projectId, ids }
}

export function readDrag(dt: DataTransfer | null): DragItem | null {
  try {
    const v = JSON.parse(dt?.getData(DRAG_TYPE) || 'null') as DragItem | null
    return v && (v.kind === 'group' || v.kind === 'project' || v.kind === 'session') && typeof v.id === 'string' ? v : null
  } catch { return null }
}
