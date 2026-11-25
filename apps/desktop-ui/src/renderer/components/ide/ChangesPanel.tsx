import { useCallback, useEffect, useState } from 'react'
import { useIdeStore } from '../../stores/ide'
import { useIdeWorkspace } from '../../stores/ideWorkspace'
import { ideRequest } from '../../lib/ide-messages'
import { baseOf, parentOf } from '../../lib/ide-files'
import { liveSessionsIn, splitChanges, statusLetter } from '../../lib/ide-git'
import type { IdeGitFile, IdeGitStatus } from '../../lib/ide-types'
import { useFocusProjectId } from './FilesView'

const POLL_MS = 4000

/** Changes in the focused project's folder: staged and working-tree files, stage / unstage / discard, click for the diff. */
export default function ChangesPanel() {
  useIdeWorkspace((s) => s.active)
  const projectId = useFocusProjectId()
  const project = useIdeStore((s) => s.state?.projects.find((p) => p.id === projectId) ?? null)
  const sharedCount = useIdeStore((s) => (s.state && project ? liveSessionsIn(s.state, s.exited, project.path).length : 0))
  const open = useIdeWorkspace((s) => s.open)
  const [status, setStatus] = useState<IdeGitStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const refresh = useCallback(async () => {
    if (!projectId) return
    try { setStatus(await ideRequest<IdeGitStatus>('ide_git_status', { projectId })); setError(null) } catch (e) { setError((e as Error).message) }
  }, [projectId])

  useEffect(() => {
    setStatus(null)
    void refresh()
    const tick = () => { if (document.visibilityState === 'visible') void refresh() }
    const t = setInterval(tick, POLL_MS)
    window.addEventListener('focus', tick)
    return () => { clearInterval(t); window.removeEventListener('focus', tick) }
  }, [refresh])

  if (!project) return <div className="ide-empty">Changes</div>

  const act = async (type: string, paths: string[]) => {
    if (!paths.length) return
    setBusy(true)
    try { await ideRequest(type, { projectId, paths }) } catch (e) { setError((e as Error).message) } finally { setBusy(false); void refresh() }
  }
  const discard = (paths: string[]) => {
    const what = paths.length === 1 ? baseOf(paths[0]!) : `${paths.length} files`
    if (window.confirm(`Discard changes to ${what}? This can't be undone.`)) void act('ide_git_discard', paths)
  }

  const { staged, changes } = splitChanges(status?.files ?? [])
  const row = (x: IdeGitFile, isStaged: boolean) => (
    <div key={`${isStaged ? 's' : 'w'}:${x.path}`} className="ide-change" role="button" tabIndex={0} title={x.oldPath ? `${x.oldPath} → ${x.path}` : x.path}
      onClick={() => open({ kind: 'diff', projectId: project.id, path: x.path, staged: isStaged })}
      onKeyDown={(e) => { if (e.key === 'Enter') open({ kind: 'diff', projectId: project.id, path: x.path, staged: isStaged }) }}>
      <span className="ide-change-name">{baseOf(x.path)}</span>
      <span className="ide-change-dir">{parentOf(x.path)}</span>
      <span className="ide-change-actions" onClick={(e) => e.stopPropagation()}>
        {isStaged
          ? <button type="button" className="ide-icon-btn" disabled={busy} onClick={() => void act('ide_git_unstage', [x.path])} title="Unstage" aria-label={`Unstage ${x.path}`}>−</button>
          : <>
              <button type="button" className="ide-icon-btn" disabled={busy} onClick={() => discard([x.path])} title="Discard changes" aria-label={`Discard ${x.path}`}>↺</button>
              <button type="button" className="ide-icon-btn" disabled={busy} onClick={() => void act('ide_git_stage', [x.path])} title="Stage" aria-label={`Stage ${x.path}`}>+</button>
            </>}
      </span>
      <span className="ide-change-letter" data-letter={statusLetter(x, isStaged)}>{statusLetter(x, isStaged)}</span>
    </div>
  )

  return (
    <div className="ide-changes">
      <div className="ide-side-head">
        <span>Changes</span>
        <button type="button" className="ide-icon-btn" onClick={() => void refresh()} title="Refresh" aria-label="Refresh changes">↻</button>
      </div>
      <div className="ide-changes-branch" title={project.path}>
        <span>{project.name}</span>
        {status?.branch && <span className="ide-changes-ref">⎇ {status.branch}{status.ahead ? ` ↑${status.ahead}` : ''}{status.behind ? ` ↓${status.behind}` : ''}</span>}
      </div>
      {sharedCount > 1 && (
        <div className="ide-shared" role="status">
          {sharedCount} live sessions share this folder — their changes mix here. Start the next one in a new worktree.
        </div>
      )}
      {error && <div className="ide-error" role="alert">{error}</div>}
      {status && !status.enabled && <div className="ide-empty">Not a git repository.</div>}
      {status?.enabled && staged.length + changes.length === 0 && <div className="ide-empty">No changes.</div>}
      {staged.length > 0 && (
        <section className="ide-changes-section">
          <div className="ide-changes-title"><span>Staged</span><span className="ide-count">{staged.length}</span>
            <button type="button" className="ide-icon-btn" disabled={busy} onClick={() => void act('ide_git_unstage', staged.map((x) => x.path))} title="Unstage all" aria-label="Unstage all">−</button>
          </div>
          {staged.map((x) => row(x, true))}
        </section>
      )}
      {changes.length > 0 && (
        <section className="ide-changes-section">
          <div className="ide-changes-title"><span>Changes</span><span className="ide-count">{changes.length}</span>
            <button type="button" className="ide-icon-btn" disabled={busy} onClick={() => discard(changes.map((x) => x.path))} title="Discard all" aria-label="Discard all">↺</button>
            <button type="button" className="ide-icon-btn" disabled={busy} onClick={() => void act('ide_git_stage', changes.map((x) => x.path))} title="Stage all" aria-label="Stage all">+</button>
          </div>
          {changes.map((x) => row(x, false))}
        </section>
      )}
    </div>
  )
}
