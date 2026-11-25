import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { ideRequest } from '../../lib/ide-messages'
import { buildGraphRows, relativeShort, type GraphRow } from '../../lib/ide-graph'
import type { IdeCommitFile, IdeGitGraph, IdeGitRef } from '../../lib/ide-types'
import { useIdeWorkspace } from '../../stores/ideWorkspace'

const COLLAPSED_KEY = 'yuri_ide_graph_collapsed'
const PAGE = 100
const ROW_H = 22
const LANE_W = 12
const NODE_R = 3.5
// Lane colours: Yuri's tokens, in turn.
const LANES = ['var(--acc)', 'var(--good)', 'var(--plan)', 'var(--warn)', 'var(--danger)', 'var(--mut)']
const laneColor = (i: number) => LANES[i % LANES.length]!
const laneX = (c: number) => c * LANE_W + LANE_W / 2
const edge = (x1: number, y1: number, x2: number, y2: number) => {
  if (x1 === x2) return `M ${x1} ${y1} L ${x2} ${y2}`
  const my = (y1 + y2) / 2
  return `M ${x1} ${y1} C ${x1} ${my}, ${x2} ${my}, ${x2} ${y2}`
}
const loadCollapsed = () => { try { return localStorage.getItem(COLLAPSED_KEY) === '1' } catch { return false } }

function Gutter({ row, head }: { row: GraphRow; head: boolean }) {
  const mid = ROW_H / 2
  const nx = laneX(row.column)
  return (
    <svg width={row.width * LANE_W} height={ROW_H} fill="none" strokeWidth={1.5} aria-hidden className="ide-graph-gutter">
      {row.through.map((l) => <path key={`t${l.column}`} d={edge(laneX(l.column), 0, laneX(l.column), ROW_H)} stroke={laneColor(l.color)} />)}
      {row.incoming.map((e) => <path key={`i${e.from}`} d={edge(laneX(e.from), 0, nx, mid)} stroke={laneColor(e.color)} />)}
      {row.outgoing.map((e) => <path key={`o${e.to}`} d={edge(nx, mid, laneX(e.to), ROW_H)} stroke={laneColor(e.color)} />)}
      {head
        ? <circle cx={nx} cy={mid} r={NODE_R + 0.5} stroke={laneColor(row.color)} fill="var(--panel)" />
        : <circle cx={nx} cy={mid} r={NODE_R} fill={laneColor(row.color)} />}
    </svg>
  )
}

/** Vertical lines only, under an expanded commit's file list. */
function Continuation({ row }: { row: GraphRow }) {
  const lanes = [...row.through, ...row.outgoing.map((e) => ({ column: e.to, color: e.color }))]
  return (
    <svg width={row.width * LANE_W} height={ROW_H} fill="none" strokeWidth={1.5} aria-hidden className="ide-graph-gutter">
      {lanes.map((l, i) => <path key={i} d={edge(laneX(l.column), 0, laneX(l.column), ROW_H)} stroke={laneColor(l.color)} />)}
    </svg>
  )
}

function CommitFiles({ projectId, row }: { projectId: string; row: GraphRow }) {
  const open = useIdeWorkspace((s) => s.open)
  const [files, setFiles] = useState<IdeCommitFile[] | null>(null)
  useEffect(() => {
    let alive = true
    ideRequest<IdeCommitFile[]>('ide_git_commit_files', { projectId, hash: row.commit.hash }).then((f) => { if (alive) setFiles(f) }, () => { if (alive) setFiles([]) })
    return () => { alive = false }
  }, [projectId, row.commit.hash])
  if (!files?.length) return <li className="ide-graph-file"><Continuation row={row} /><span className="ide-graph-dim">{files ? 'No file changes.' : 'Loading…'}</span></li>
  return <>{files.map((f) => {
    const slash = f.path.lastIndexOf('/')
    const base = slash === -1 ? f.path : f.path.slice(slash + 1)
    const dir = f.oldPath ? `${f.oldPath} →` : slash === -1 ? '' : f.path.slice(0, slash)
    return (
      <li key={f.path} className="ide-graph-file">
        <Continuation row={row} />
        <button type="button" className="ide-graph-file-name" title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
          onClick={() => open({ kind: 'diff', projectId, path: f.path, staged: false, commit: row.commit.hash, ...(f.oldPath ? { oldPath: f.oldPath } : {}) })}>
          <span>{base}</span>{dir ? <span className="ide-graph-dim">{dir}</span> : null}
        </button>
        {f.status !== 'D' && <button type="button" className="ide-icon-btn" title="Open File" aria-label={`Open ${f.path}`} onClick={() => open({ kind: 'file', projectId, path: f.path })}>↗</button>}
        <span className="ide-change-letter" data-letter={f.status[0]}>{f.status[0]}</span>
      </li>
    )
  })}</>
}

function RefBadge({ r }: { r: IdeGitRef }) {
  return <span className="ide-ref" data-kind={r.kind} title={r.name}>{r.kind === 'tag' ? '◆ ' : '⎇ '}{r.name}</span>
}

/** The commit graph of every branch, remote and tag: click a commit for its files, right-click to copy. */
export default function GitGraph({ projectId, refreshKey }: { projectId: string; refreshKey: unknown }) {
  const [collapsed, setCollapsed] = useState(loadCollapsed)
  const [graph, setGraph] = useState<IdeGitGraph | null>(null)
  const [limit, setLimit] = useState(PAGE)
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const [menu, setMenu] = useState<{ x: number; y: number; hash: string; subject: string } | null>(null)
  const last = useRef('')

  useEffect(() => { setGraph(null); setLimit(PAGE); setExpanded(new Set()); last.current = '' }, [projectId])
  useEffect(() => {
    if (collapsed) return
    let alive = true
    ideRequest<IdeGitGraph>('ide_git_graph', { projectId, limit }).then((g) => {
      const key = JSON.stringify(g)
      if (!alive || key === last.current) return
      last.current = key
      setGraph(g)
    }, () => {})
    return () => { alive = false }
  }, [projectId, collapsed, limit, refreshKey])
  useEffect(() => {
    if (!menu) return
    const close = () => setMenu(null)
    window.addEventListener('mousedown', close)
    return () => window.removeEventListener('mousedown', close)
  }, [menu])

  const rows = useMemo(() => buildGraphRows(graph?.commits ?? []), [graph])
  const toggle = () => { const n = !collapsed; try { localStorage.setItem(COLLAPSED_KEY, n ? '1' : '0') } catch { /* storage off */ } setCollapsed(n) }
  const copy = (text: string) => { void navigator.clipboard.writeText(text); setMenu(null) }

  return (
    <section className="ide-graph" data-collapsed={collapsed ? '' : undefined}>
      <button type="button" className="ide-graph-head" onClick={toggle} aria-expanded={!collapsed}>
        <span aria-hidden>{collapsed ? '▸' : '▾'}</span> Graph
      </button>
      {!collapsed && (
        <div className="ide-graph-body">
          {graph && rows.length === 0 && <div className="ide-empty">No commits yet.</div>}
          <ul className="ide-graph-list">
            {rows.map((row) => {
              const c = row.commit
              const head = c.refs.some((r) => r.kind === 'head')
              const isOpen = expanded.has(c.hash)
              return (
                <Fragment key={c.hash}>
                  <li className="ide-graph-row" data-open={isOpen ? '' : undefined}
                    title={`${c.subject}\n\n${c.author} <${c.email}>\n${new Date(c.ts).toLocaleString()}\n${c.hash}`}
                    onClick={() => setExpanded((p) => { const n = new Set(p); if (n.has(c.hash)) n.delete(c.hash); else n.add(c.hash); return n })}
                    onContextMenu={(e) => { e.preventDefault(); setMenu({ x: e.clientX, y: e.clientY, hash: c.hash, subject: c.subject }) }}>
                    <Gutter row={row} head={head} />
                    <span className="ide-graph-subject">{c.subject}</span>
                    {c.refs.map((r) => <RefBadge key={`${r.kind}:${r.name}`} r={r} />)}
                    <span className="ide-graph-when">{relativeShort(c.ts)}</span>
                  </li>
                  {isOpen && <CommitFiles projectId={projectId} row={row} />}
                </Fragment>
              )
            })}
          </ul>
          {graph?.hasMore && <button type="button" className="ide-chip ide-graph-more" onClick={() => setLimit((n) => n + PAGE)}>Load more</button>}
        </div>
      )}
      {menu && (
        <div className="ide-menu" role="menu" style={{ left: menu.x, top: menu.y }} onMouseDown={(e) => e.stopPropagation()}>
          <button type="button" role="menuitem" onClick={() => copy(menu.hash)}>Copy Commit Hash</button>
          <button type="button" role="menuitem" onClick={() => copy(menu.subject)}>Copy Commit Message</button>
        </div>
      )}
    </section>
  )
}
