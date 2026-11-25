// Yuri IDE team mode, pure helpers for the task view, the sidebar's task rows and New Task: status copy,
// each member's live status (from its session's status and its member state), the team graph layout,
// and the roles a new task offers.

import type { IdeSessionStatus, IdeSettings, IdeTask, IdeTaskGate, IdeTaskMember, IdeTaskRole, IdeTaskStatus } from './ide-types'

export const LEAD_ROLE = 'orchestrator'

export const TASK_STATUS_COPY: Record<IdeTaskStatus, { label: string; tone: 'running' | 'waiting' | 'muted' | 'success' | 'error' }> = {
  composing: { label: 'Composing', tone: 'running' },
  running: { label: 'Running', tone: 'running' },
  'awaiting-approval': { label: 'Awaiting approval', tone: 'waiting' },
  paused: { label: 'Paused', tone: 'muted' },
  done: { label: 'Completed', tone: 'success' },
  failed: { label: 'Failed', tone: 'error' },
  cancelled: { label: 'Cancelled', tone: 'muted' },
}

export const taskEnded = (t: Pick<IdeTask, 'status'>): boolean => t.status === 'done' || t.status === 'failed' || t.status === 'cancelled'

export type MemberLive = 'idle' | 'running' | 'waiting' | 'done' | 'error'
export interface MemberStatus { status: MemberLive; detail: string }
export const MEMBER_LABEL: Record<MemberLive, string> = { idle: 'Idle', running: 'Working', waiting: 'Needs you', done: 'Turn complete', error: 'Error' }

/** Each member's live status; a manager whose reports are still busy reads "Waiting on N teammates". */
export function memberStatuses(
  members: IdeTaskMember[], status: Record<string, IdeSessionStatus>, liveSessionIds: ReadonlySet<string>, gates: IdeTaskGate[],
): Record<string, MemberStatus> {
  const gated = new Set(gates.filter((g) => !g.decision).map((g) => g.memberId))
  const out: Record<string, MemberStatus> = {}
  for (const m of members) {
    const st = status[m.sessionId]
    const alive = liveSessionIds.has(m.sessionId)
    if (m.state === 'dismissed') out[m.id] = { status: 'idle', detail: alive ? 'Released' : 'Closed' }
    else if (gated.has(m.id)) out[m.id] = { status: 'waiting', detail: 'Waiting for your approval' }
    else if (st?.awaitingInput) out[m.id] = { status: 'waiting', detail: 'Needs you' }
    else if (st?.working) out[m.id] = { status: 'running', detail: st.tool ? `Running ${st.tool}` : 'Working' }
    else if (m.state === 'failed') out[m.id] = { status: 'error', detail: 'Could not start' }
    else if (m.state === 'blocked') out[m.id] = { status: 'waiting', detail: 'Blocked' }
    else if (m.state === 'done') out[m.id] = { status: 'done', detail: 'Reported back' }
    else if (m.state === 'starting') out[m.id] = { status: 'running', detail: 'Starting…' }
    else out[m.id] = { status: 'idle', detail: MEMBER_LABEL.idle }
  }
  for (const m of members) {
    const own = out[m.id]
    if (!own || (own.status !== 'done' && own.status !== 'idle') || m.state === 'dismissed') continue
    const busy = members.filter((c) => c.reportsTo === m.id && c.state !== 'dismissed' && (out[c.id]?.status === 'running' || out[c.id]?.status === 'waiting')).length
    if (busy) out[m.id] = { status: 'running', detail: busy === 1 ? 'Waiting on 1 teammate' : `Waiting on ${busy} teammates` }
  }
  return out
}

export const missingSkillsOf = (m: Pick<IdeTaskMember, 'skillsRequired' | 'skillsSeen'>): string[] => {
  const tail = (v: string) => v.slice(v.lastIndexOf(':') + 1).toLowerCase()
  return m.skillsRequired.filter((r) => !m.skillsSeen.some((s) => tail(s) === tail(r)))
}

export const openGateFor = (taskId: string, gates: IdeTaskGate[]): IdeTaskGate | null => gates.find((g) => g.taskId === taskId && !g.decision) ?? null

/** The roles New Task offers for a repository, each with whether it starts ticked (off for this repo → unticked). */
export function rolesForNewTask(settings: Pick<IdeSettings, 'taskRoles' | 'taskRolesDisabledByProject'>, rootProjectId: string): { role: IdeTaskRole; checked: boolean; offForRepo: boolean }[] {
  const off = new Set(settings.taskRolesDisabledByProject?.[rootProjectId] ?? [])
  return settings.taskRoles
    .filter((r) => r.enabled || r.name === LEAD_ROLE)
    .map((role) => ({ role, offForRepo: role.name !== LEAD_ROLE && off.has(role.id), checked: role.name === LEAD_ROLE || !off.has(role.id) }))
}

export const elapsed = (from: number, to: number): string => {
  const s = Math.max(0, Math.round((to - from) / 1000))
  const m = Math.floor(s / 60)
  return m < 60 ? `${m}m ${String(s % 60).padStart(2, '0')}s` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`
}
/** A message's time since the task started, `m:ss`. */
export const timeOf = (at: number, start: number): string => {
  const s = Math.max(0, Math.round((at - start) / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

// ── team graph layout (a tree by `reportsTo`, a dashed task card on top) ──
export const NODE_W = 176
export const NODE_H = 54
const GAP_X = 24
const GAP_Y = 32

export interface TeamLayout {
  nodes: { member: IdeTaskMember; x: number; y: number; depth: number }[]
  edges: { id: string; d: string; fromId: string; toId: string }[]
  root: { x: number; y: number } | null
  width: number
  height: number
}

export function layoutTeam(members: IdeTaskMember[], maxWidth = 0): TeamLayout {
  if (!members.length) return { nodes: [], edges: [], root: null, width: 0, height: 0 }
  const byId = new Map(members.map((m) => [m.id, m]))
  const children = new Map<string, IdeTaskMember[]>()
  const roots: IdeTaskMember[] = []
  for (const m of members) {
    const parent = m.reportsTo && byId.has(m.reportsTo) && m.reportsTo !== m.id ? m.reportsTo : null
    if (parent) children.set(parent, [...(children.get(parent) ?? []), m])
    else roots.push(m)
  }
  const depth = new Map<string, number>()
  const ordered: IdeTaskMember[] = []
  const walk = (m: IdeTaskMember, level: number) => {
    if (depth.has(m.id)) return
    depth.set(m.id, level)
    ordered.push(m)
    for (const c of children.get(m.id) ?? []) walk(c, level + 1)
  }
  for (const r of roots) walk(r, 0)
  const perRow = maxWidth > 0 ? Math.max(1, Math.floor((maxWidth + GAP_X) / (NODE_W + GAP_X))) : Number.POSITIVE_INFINITY
  const levels = [...new Set(ordered.map((m) => depth.get(m.id) ?? 0))].sort((a, b) => a - b)
  const widest = Math.max(1, ...levels.map((l) => Math.min(perRow, ordered.filter((m) => depth.get(m.id) === l).length)))
  const contentWidth = widest * NODE_W + (widest - 1) * GAP_X
  const pos = new Map<string, { x: number; y: number }>()
  let row = 1
  for (const level of levels) {
    const at = ordered.filter((m) => depth.get(m.id) === level)
    const size = perRow === Number.POSITIVE_INFINITY ? at.length : perRow
    for (let i = 0; i < at.length; i += size) {
      const group = at.slice(i, i + size)
      const rowWidth = group.length * NODE_W + (group.length - 1) * GAP_X
      const startX = Math.max(0, (contentWidth - rowWidth) / 2)
      group.forEach((m, j) => pos.set(m.id, { x: startX + j * (NODE_W + GAP_X), y: row * (NODE_H + GAP_Y) }))
      row += 1
    }
  }
  const link = (a: { x: number; y: number }, b: { x: number; y: number }) => {
    const x1 = a.x + NODE_W / 2, y1 = a.y + NODE_H, x2 = b.x + NODE_W / 2, y2 = b.y, mid = y1 + (y2 - y1) / 2
    return `M${x1},${y1} C${x1},${mid} ${x2},${mid} ${x2},${y2}`
  }
  const edges: TeamLayout['edges'] = []
  for (const [parentId, kids] of children) {
    const a = pos.get(parentId)
    if (!a) continue
    for (const k of kids) { const b = pos.get(k.id); if (b) edges.push({ id: `${parentId}:${k.id}`, d: link(a, b), fromId: parentId, toId: k.id }) }
  }
  const rootXs = roots.map((r) => pos.get(r.id)!.x)
  const root = { x: (Math.min(...rootXs) + Math.max(...rootXs)) / 2, y: 0 }
  for (const r of roots) edges.push({ id: `task:${r.id}`, d: link(root, pos.get(r.id)!), fromId: 'task', toId: r.id })
  const nodes = ordered.map((member) => ({ member, ...(pos.get(member.id) ?? { x: 0, y: 0 }), depth: depth.get(member.id) ?? 0 }))
  return { nodes, edges, root, width: Math.max(contentWidth, NODE_W), height: Math.max(...nodes.map((n) => n.y + NODE_H), NODE_H) }
}
