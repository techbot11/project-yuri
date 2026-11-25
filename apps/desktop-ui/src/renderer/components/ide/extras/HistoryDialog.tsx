// Yuri IDE: past conversations of a project (Claude Code and opencode), searchable; Resume opens one in a session
// (the one that already has it, if any); Delete moves a Claude transcript to the Trash after a confirm.

import { useEffect, useMemo, useState } from 'react'
import '../../../styles/ide-extras.css'
import { useIdeStore } from '../../../stores/ide'
import { ideRequest } from '../../../lib/ide-messages'
import { ideNative } from '../../../lib/ide-sidebar'
import { groupByDay, relativeTime, type IdeHistoryEntry } from '../../../lib/ide-extras'
import type { IdeSession } from '../../../lib/ide-types'

export default function HistoryDialog({ projectId: initial, onClose }: { projectId: string | null; onClose(): void }) {
  const projects = useIdeStore((s) => s.state?.projects ?? [])
  const [projectId, setProjectId] = useState(initial ?? projects[0]?.id ?? '')
  const [query, setQuery] = useState('')
  const [rows, setRows] = useState<IdeHistoryEntry[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)

  const load = (q = query) => {
    if (!projectId) return
    setError(null)
    void ideRequest<IdeHistoryEntry[]>('ide_history_list', { projectId, query: q }).then(setRows).catch((e) => { setRows([]); setError((e as Error).message) })
  }
  useEffect(() => { setRows(null); load('') }, [projectId])   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { const t = setTimeout(() => load(), 250); return () => clearTimeout(t) }, [query])   // eslint-disable-line react-hooks/exhaustive-deps
  const groups = useMemo(() => groupByDay(rows ?? []), [rows])

  const resume = async (e: IdeHistoryEntry) => {
    setBusy(e.resumeId); setError(null)
    try {
      const s = await ideRequest<IdeSession>('ide_history_resume', { projectId, adapterId: e.adapterId, resumeId: e.resumeId, title: e.title })
      useIdeStore.getState().setActiveSession(s.id)
      onClose()
    } catch (err) { setError((err as Error).message) } finally { setBusy(null) }
  }
  const remove = async (e: IdeHistoryEntry) => {
    if (!window.confirm(`Move “${e.title}” to the Trash?\n\nThe conversation's transcript goes to the Trash; you can put it back from there.`)) return
    setError(null)
    try {
      const t = await ideRequest<{ path: string }>('ide_history_trash_target', { projectId, resumeId: e.resumeId })
      const r = await (ideNative().trash?.(t.path) ?? Promise.resolve({ ok: false, error: 'Not available outside the app' }))
      if (!r.ok) throw new Error(r.error ?? 'Could not move it to the Trash')
      load()
    } catch (err) { setError((err as Error).message) }
  }

  return (
    <div className="ide-dialog-backdrop" onMouseDown={onClose}>
      <div className="ide-dialog ide-x-dialog" onMouseDown={(e) => e.stopPropagation()} role="dialog" aria-label="History">
        <div className="ide-x-head">
          <h3>History</h3>
          <select value={projectId} onChange={(e) => setProjectId(e.target.value)} aria-label="Project">
            {projects.map((p) => <option key={p.id} value={p.id}>{p.parentProjectId ? `  ⎇ ${p.worktreeBranch ?? p.name}` : p.name}</option>)}
          </select>
          <input className="ide-x-search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search conversations…" aria-label="Search conversations" autoFocus />
        </div>
        {error && <div className="ide-error" role="alert">{error}</div>}
        <div className="ide-x-body">
          {rows === null && <div className="ide-empty">Reading past conversations…</div>}
          {rows?.length === 0 && <div className="ide-empty">{query ? 'Nothing matches.' : 'No past conversations in this project yet.'}</div>}
          {groups.map((g) => (
            <section key={g.label} className="ide-x-group">
              <div className="ide-task-label">{g.label}</div>
              {g.items.map((e) => (
                <div key={`${e.adapterId}:${e.resumeId}`} className="ide-x-row">
                  <span className="ide-x-agent">{e.adapterId === 'claude' ? 'Claude Code' : 'opencode'}</span>
                  <span className="ide-x-title" title={e.title}>{e.title}</span>
                  <span className="ide-x-meta">{relativeTime(e.lastAt)}{e.events ? ` · ${e.events} events` : ''}</span>
                  <button type="button" className="btn" disabled={busy === e.resumeId} onClick={() => void resume(e)}>{e.open ? 'Open' : 'Resume'}</button>
                  {e.adapterId === 'claude' && !e.open && <button type="button" className="btn" data-danger="" onClick={() => void remove(e)} aria-label={`Delete ${e.title}`}>Delete</button>}
                </div>
              ))}
            </section>
          ))}
        </div>
        <div className="ide-dialog-actions"><button type="button" className="btn" onClick={onClose}>Close</button></div>
      </div>
    </div>
  )
}
