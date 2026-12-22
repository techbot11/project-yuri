import type { BrainProgress } from '../brain-progress'
import type { AgentInfo } from '../brain-choice'
import type { SpecialistUI } from '../../stores/specialists'
import { isFinished, isWaiting, FINISHED_VISIBLE_MS, agentLabel, stageLabel } from '../brain-progress'
import { modelDisplayName, specialistHex } from './specialist-ui'
import { tetherActive } from './tether'
import type { DecisionRowUI } from '../../stores/specialists'

export interface NodeModel {
  id: string
  label: string
  initials: string
  /** The stage line under the name ("Reading files", "Waiting for your OK"). */
  stage: string
  /** "Claude Code · sonnet". */
  sub: string
  /** A specialist's run, or any other of her runs (drawn quieter). */
  kind: 'spec' | 'worker'
  /** The specialist's colour (hex); unset for her other runs, which draw in Yuri's own colours. */
  hue?: string
  tone: 'working' | 'needs' | 'failed' | 'done' | 'idle'
  flowing: boolean
  /** Yuri is dealing with this run right now (handing over, taking back, deciding a request): draw its line. */
  tether: boolean
  task?: BrainProgress
  specialistId?: string
}

export interface ConsPoint {
  id: string
  x: number
  y: number
}

const LABEL_MAX = 26

/** One line, at most `n` chars (the ellipsis included): a node label must fit under a 42px box. */
function clip(s: string, n = LABEL_MAX): string {
  const one = s.replace(/\s+/g, ' ').trim()
  return one.length > n ? `${one.slice(0, n - 1)}…` : one
}

export function nodeTone(t: Pick<BrainProgress, 'stage' | 'needs'>): NodeModel['tone'] {
  if (t.stage === 'blocked' || t.needs || isWaiting(t)) return 'needs'
  if (t.stage === 'failed') return 'failed'
  if (t.stage === 'done') return 'done'
  return 'working'
}

/** A routine run's title is the first line of its prompt, which names the routine in quotes. */
export function routineName(title: string): string | null {
  const m = /routine\s+["“]([^"”]+)["”]/i.exec(title)
  return m ? m[1] : null
}

export function taskLabelAndInitials(
  t: BrainProgress,
  specialists: SpecialistUI[]
): { label: string; initials: string; specialistId?: string } {
  if (t.specialistId) {
    const spec = specialists.find((s) => s.id === t.specialistId)
    if (spec) {
      return { label: clip(spec.name), initials: spec.initials, specialistId: spec.id }
    }
  }

  if (t.kind === 'think') {
    return { label: "Yuri's brain", initials: 'Y' }
  }
  if (t.kind === 'routine') {
    return { label: clip(routineName(t.title) ?? 'Routine'), initials: 'RT' }
  }
  if (t.kind === 'bootstrap') {
    return { label: clip(`Study: ${t.title || 'repo'}`), initials: 'ST' }
  }

  // Plain jobs
  return { label: `${agentLabel(t.agent)} job`, initials: t.agent === 'claude' ? 'CC' : t.agent === 'opencode' ? 'OC' : 'AG' }
}

/** How long a run that finished well stays on the Live map. */
export const LIVE_DONE_VISIBLE_MS = 30_000

export function constellation(q: {
  tasks: BrainProgress[]
  specialists: SpecialistUI[]
  now: number
  decisions?: DecisionRowUI[]
  agents?: AgentInfo[]
}): { nodes: NodeModel[]; roster: SpecialistUI[] } {
  // One node per unfinished task. A run that finished well stays half a minute (long enough to see "Done")
  // and then leaves: ten of them at once buried the one still working. One that failed, was flagged or is
  // blocked on the user keeps its ten minutes so it is noticed. Everything is in History either way.
  const activeTasks = q.tasks.filter((t) => {
    if (!isFinished(t)) return true
    const needsALook = t.stage === 'failed' || t.stage === 'blocked' || t.flagged === true
    return q.now - t.updatedAt < (needsALook ? FINISHED_VISIBLE_MS : LIVE_DONE_VISIBLE_MS)
  })

  const runningSpecIds = new Set<string>()
  for (const t of activeTasks) {
    if (!isFinished(t) && t.specialistId) {
      runningSpecIds.add(t.specialistId)
    }
  }

  const roster = q.specialists.filter(
    (s) => s.enabled && !runningSpecIds.has(s.id)
  )

  const nodes = activeTasks.map((t): NodeModel => {
    const { label, initials, specialistId } = taskLabelAndInitials(t, q.specialists)
    const spec = specialistId ? q.specialists.find((s) => s.id === specialistId) : undefined
    return {
      id: t.taskId,
      label,
      initials,
      stage: clip(stageLabel(t), 30),
      sub: t.model ? `${agentLabel(t.agent)} · ${modelDisplayName(q.agents, t.agent, t.model)}` : agentLabel(t.agent),
      kind: specialistId ? 'spec' : 'worker',
      hue: spec ? specialistHex(spec.color) : undefined,
      tone: nodeTone(t),
      flowing: !isFinished(t) && q.now - t.updatedAt < 20_000,
      tether: tetherActive(t, q.decisions ?? [], q.now),
      task: t,
      specialistId,
    }
  })

  return { nodes, roster }
}

/**
 * Where Yuri and each node sit in a `w`×`h` view (real pixels). Two arcs either side of her,
 * labels under each node, so nothing lands on the core and a wide view is used sideways rather
 * than stacked into a tall ring. The first node goes right.
 */
/** Orb sizes for a `w`×`h` view: they grow with it (a wide window should not leave a 56px dot in a sea of
 *  space) within bounds that keep labels legible and nodes clear of Yuri. */
export function consSizes(w: number, h: number, count = 0): { core: number; node: number } {
  const m = Math.min(w, h)
  // Like Home, she draws in a touch while anyone is working, so the nodes have the room — never below 140.
  const k = count > 0 ? 0.88 : 1
  return {
    core: Math.round(Math.max(140, Math.min(210, m * 0.32) * k)),
    node: Math.round(Math.max(72, Math.min(130, m * 0.2))),
  }
}

export function layoutConstellation(ids: string[], w: number, h: number): { cx: number; cy: number; points: ConsPoint[] } {
  const cx = w / 2
  const cy = h * 0.47
  const { core, node } = consSizes(w, h, ids.length)
  // Far enough out that a node's orb never touches hers, wider on a wide view.
  const rx = Math.max(core / 2 + node / 2 + 60, Math.min(w * 0.32, 250 + node))
  const cols: string[][] = [[], []]
  ids.forEach((id, i) => cols[(i + 1) % 2].push(id))
  const points: ConsPoint[] = []
  cols.forEach((col, right) => {
    const k = col.length
    const gap = Math.min(node + 70, (h - 70) / Math.max(1, k))
    col.forEach((id, i) => {
      const y = cy - 18 + (i - (k - 1) / 2) * gap
      const dn = (y - cy) / (h / 2)
      const x = cx + (right ? 1 : -1) * rx * (1 - 0.22 * dn * dn)
      points.push({ id, x: Math.max(110, Math.min(w - 110, x)), y })
    })
  })
  return { cx, cy, points }
}
