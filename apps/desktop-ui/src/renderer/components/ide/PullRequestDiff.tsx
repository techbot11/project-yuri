import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { ideRequest } from '../../lib/ide-messages'
import { parsePatch, type PatchFile, type PatchLine } from '../../lib/ide-pr'
import type { IdePrDetail, IdePrThread } from '../../lib/ide-types'
import { PrThread, type PrAct } from './PullRequestPanel'

const STATUS: Record<PatchFile['status'], string | null> = { modified: null, added: 'Added', deleted: 'Deleted', renamed: 'Renamed' }
type Target = { path: string; line: number; side: 'left' | 'right'; key: string }

/** "Files changed": the PR's patch per file, its review threads in place, and a comment box on any line. */
export default function PullRequestDiff({ projectId, pr, busy, act, focus }: {
  projectId: string; pr: IdePrDetail; busy: boolean; act: PrAct; focus: { path: string; token: number } | null
}) {
  const [files, setFiles] = useState<PatchFile[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set())
  const [target, setTarget] = useState<Target | null>(null)
  const [draft, setDraft] = useState('')
  const refs = useRef(new Map<string, HTMLElement>())

  useEffect(() => {
    let alive = true
    setError(null)
    ideRequest<{ ok: true; patch: string } | { ok: false; error: string }>('ide_pr_diff', { projectId, number: pr.number, ...(pr.diff ? { range: pr.diff } : {}) })
      .then((r) => { if (!alive) return; if (r.ok) setFiles(parsePatch(r.patch)); else setError(r.error) }, (e) => { if (alive) setError((e as Error).message) })
    return () => { alive = false }
  }, [projectId, pr.number, pr.headOid, pr.diff])

  useEffect(() => {
    if (!focus) return
    setCollapsed((c) => { const n = new Set(c); n.delete(focus.path); return n })
    requestAnimationFrame(() => refs.current.get(focus.path)?.scrollIntoView({ block: 'start', behavior: 'smooth' }))
  }, [focus])

  // Threads by file and line; the ones whose line is not in the patch any more are listed under the file.
  const placed = useMemo(() => {
    const at = new Map<string, IdePrThread[]>()
    const loose = new Map<string, IdePrThread[]>()
    const keyOf = (t: IdePrThread) => `${t.path}:${t.side}:${t.line}`
    const lineKeys = new Set<string>()
    for (const f of files ?? []) for (const l of f.lines) {
      if (l.newNo !== null) lineKeys.add(`${f.path}:right:${l.newNo}`)
      if (l.oldNo !== null) lineKeys.add(`${f.path}:left:${l.oldNo}`)
    }
    for (const t of pr.threads) {
      const k = keyOf(t)
      const m = !t.outdated && t.line !== null && lineKeys.has(k) ? at : loose
      const key = m === at ? k : t.path
      m.set(key, [...(m.get(key) ?? []), t])
    }
    return { at, loose }
  }, [files, pr.threads])

  if (error) return <div className="ide-error">Couldn’t load the diff. {error}{!pr.diff && <><br />The commits for this pull request aren’t in the local repository; the diff came from GitHub.</>}</div>
  if (!files) return <div className="ide-empty">Loading diff…</div>
  if (!files.length) return <div className="ide-empty">No files changed.</div>

  const post = async () => {
    if (!target || !draft.trim()) return
    const ok = await act('Comment posted', () => ideRequest('ide_pr_line_comment', { projectId, number: pr.number, commitId: pr.headOid, path: target.path, line: target.line, side: target.side, body: draft }))
    if (ok) { setTarget(null); setDraft('') }
  }
  const lineRow = (f: PatchFile, l: PatchLine, i: number) => {
    if (l.kind === 'hunk') return <tr key={i} className="ide-pr-hunk"><td colSpan={4}>{l.text}</td></tr>
    const side: 'left' | 'right' = l.kind === 'del' ? 'left' : 'right'
    const line = side === 'left' ? l.oldNo! : l.newNo!
    const key = `${f.path}:${side}:${line}`
    const threads = placed.at.get(key) ?? []
    return (
      <Fragment key={i}>
        <tr className="ide-pr-line" data-kind={l.kind}>
          <td className="ide-pr-no">{l.oldNo ?? ''}</td>
          <td className="ide-pr-no">{l.newNo ?? ''}</td>
          <td className="ide-pr-add-cell">
            <button type="button" className="ide-pr-add" title="Comment on this line" aria-label={`Comment on ${f.path} line ${line}`}
              onClick={() => { setTarget({ path: f.path, line, side, key }); setDraft('') }}>+</button>
          </td>
          <td className="ide-pr-code"><span className="ide-pr-sign">{l.kind === 'add' ? '+' : l.kind === 'del' ? '−' : ' '}</span>{l.text}</td>
        </tr>
        {threads.length > 0 && <tr className="ide-pr-inline"><td colSpan={4}>{threads.map((t) => <PrThread key={t.id} projectId={projectId} thread={t} busy={busy} act={act} compact />)}</td></tr>}
        {target?.key === key && (
          <tr className="ide-pr-inline"><td colSpan={4}>
            <div className="ide-pr-composer">
              <textarea autoFocus rows={3} value={draft} placeholder="Leave a comment on this line…" onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Escape') setTarget(null); if (e.key === 'Enter' && e.metaKey) void post() }} />
              <div className="ide-dialog-actions">
                <button type="button" className="btn" onClick={() => setTarget(null)}>Cancel</button>
                <button type="button" className="btn" disabled={busy || !draft.trim()} onClick={() => void post()}>Comment</button>
              </div>
            </div>
          </td></tr>
        )}
      </Fragment>
    )
  }

  return (
    <div className="ide-pr-files">
      {files.map((f) => {
        const open = !collapsed.has(f.path)
        const loose = placed.loose.get(f.path) ?? []
        return (
          <section key={f.path} className="ide-pr-file" ref={(el) => { if (el) refs.current.set(f.path, el); else refs.current.delete(f.path) }}>
            <button type="button" className="ide-pr-file-head" aria-expanded={open} title={open ? 'Collapse file' : 'Expand file'}
              onClick={() => setCollapsed((c) => { const n = new Set(c); if (n.has(f.path)) n.delete(f.path); else n.add(f.path); return n })}>
              <span aria-hidden>{open ? '▾' : '▸'}</span>
              <span className="ide-pr-file-path">{f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}</span>
              {STATUS[f.status] && <span className="ide-pr-badge">{STATUS[f.status]}</span>}
              <span className="ide-pr-plus">+{f.additions}</span><span className="ide-pr-minus">−{f.deletions}</span>
            </button>
            {open && (f.binary
              ? <div className="ide-empty">Binary file not shown.</div>
              : f.lines.length === 0 ? <div className="ide-empty">No changes to the file’s contents.</div>
              : <table className="ide-pr-table"><tbody>{f.lines.map((l, i) => lineRow(f, l, i))}</tbody></table>)}
            {open && loose.length > 0 && (
              <div className="ide-pr-loose">
                <div className="ide-popover-label">On lines that have since changed</div>
                {loose.map((t) => <PrThread key={t.id} projectId={projectId} thread={t} busy={busy} act={act} compact />)}
              </div>
            )}
          </section>
        )
      })}
    </div>
  )
}
