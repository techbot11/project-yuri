// Yuri IDE: the commit graph's lane layout (one row per commit, newest first) and short relative times.

import type { IdeGitCommit } from './ide-types'

export interface GraphEdge { from: number; to: number; color: number }
export interface GraphRow {
  commit: IdeGitCommit
  /** The lane this commit's node sits in, and its colour index. */
  column: number
  color: number
  /** Lanes that pass by this row untouched. */
  through: { column: number; color: number }[]
  /** Edges from the row above into this node, and from this node to the row below (one per parent). */
  incoming: GraphEdge[]
  outgoing: GraphEdge[]
  width: number
}

const firstFree = (lanes: ({ hash: string; color: number } | null)[]): number => {
  const i = lanes.indexOf(null)
  return i === -1 ? lanes.length : i
}

/** Lanes hold the hash each one is waiting for; a commit takes the first lane waiting for it. */
export function buildGraphRows(commits: IdeGitCommit[]): GraphRow[] {
  const lanes: ({ hash: string; color: number } | null)[] = []
  let nextColor = 0
  const rows: GraphRow[] = []
  for (const commit of commits) {
    const incoming: GraphEdge[] = []
    let column = -1
    let color = -1
    lanes.forEach((lane, i) => {
      if (!lane || lane.hash !== commit.hash) return
      if (column === -1) { column = i; color = lane.color }
      incoming.push({ from: i, to: column, color: lane.color })
    })
    const widthBefore = lanes.length
    if (column === -1) { column = firstFree(lanes); color = nextColor++ }
    const through: { column: number; color: number }[] = []
    lanes.forEach((lane, i) => { if (lane && lane.hash !== commit.hash) through.push({ column: i, color: lane.color }) })
    for (const e of incoming) lanes[e.from] = null
    lanes[column] = null
    const outgoing: GraphEdge[] = []
    commit.parents.forEach((parent, idx) => {
      const existing = lanes.findIndex((l) => l?.hash === parent)
      if (existing !== -1) { outgoing.push({ from: column, to: existing, color: lanes[existing]!.color }); return }
      const target = idx === 0 ? column : firstFree(lanes)
      const laneColor = idx === 0 ? color : nextColor++
      lanes[target] = { hash: parent, color: laneColor }
      outgoing.push({ from: column, to: target, color: laneColor })
    })
    while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop()
    rows.push({ commit, column, color, through, incoming, outgoing, width: Math.max(widthBefore, lanes.length, column + 1) })
  }
  return rows
}

/** "now", "5m", "3h", "2d", "1mo", "2y". */
export function relativeShort(ts: number, now: number = Date.now()): string {
  const s = Math.max(0, Math.round((now - ts) / 1000))
  if (s < 60) return 'now'
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h`
  const d = Math.floor(h / 24)
  if (d < 30) return `${d}d`
  if (d < 365) return `${Math.floor(d / 30)}mo`
  return `${Math.floor(d / 365)}y`
}
