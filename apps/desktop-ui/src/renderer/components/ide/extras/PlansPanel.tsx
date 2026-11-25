// Yuri IDE: Claude Code's saved plans (~/.claude/plans), newest first, the selected one rendered as markdown.

import { useEffect, useState } from 'react'
import '../../../styles/ide-extras.css'
import { ideRequest } from '../../../lib/ide-messages'
import { relativeTime, type IdePlanEntry } from '../../../lib/ide-extras'
import { Markdown } from '../PullRequestPanel'

export default function PlansPanel() {
  const [plans, setPlans] = useState<IdePlanEntry[] | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [body, setBody] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const refresh = () => void ideRequest<IdePlanEntry[]>('ide_plans_list').then((p) => { setPlans(p); setSelected((s) => s ?? p[0]?.name ?? null) }).catch((e) => setError((e as Error).message))
  useEffect(refresh, [])
  useEffect(() => {
    if (!selected) { setBody(null); return }
    setBody(null)
    void ideRequest<string>('ide_plans_read', { name: selected }).then(setBody).catch((e) => setError((e as Error).message))
  }, [selected])

  return (
    <div className="ide-plans">
      <aside className="ide-plans-list">
        <div className="ide-x-head"><span className="ide-task-label">Plans</span><button type="button" className="ide-task-icon" onClick={refresh} title="Refresh" aria-label="Refresh plans">↻</button></div>
        {plans?.length === 0 && <div className="ide-empty">No saved plans yet. Claude Code saves one when you approve a plan.</div>}
        {plans?.map((p) => (
          <button key={p.name} type="button" data-on={p.name === selected ? '' : undefined} onClick={() => setSelected(p.name)} title={p.name}>
            <span className="ide-x-title">{p.title}</span><span className="ide-x-meta">{relativeTime(p.mtime)}</span>
          </button>
        ))}
      </aside>
      <div className="ide-plans-body">
        {error && <div className="ide-error" role="alert">{error}</div>}
        {body === null ? <div className="ide-empty">{selected ? 'Opening…' : 'Pick a plan.'}</div> : <Markdown source={body} />}
      </div>
    </div>
  )
}
