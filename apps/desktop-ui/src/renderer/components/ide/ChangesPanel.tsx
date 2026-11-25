import { baseOf, parentOf } from '../../lib/ide-files'
import { splitChanges, statusLetter } from '../../lib/ide-git'
import type { IdeGitFile, IdeGitStatus, IdeProject } from '../../lib/ide-types'
import { useIdeWorkspace } from '../../stores/ideWorkspace'

/** The Git panel's Staged and Changes lists: stage / unstage / discard per file or all, click for the diff. */
export default function ChangesSections({ project, status, busy, act, discard, discardStaged }: {
  project: IdeProject
  status: IdeGitStatus | null
  busy: boolean
  act(type: 'ide_git_stage' | 'ide_git_unstage', paths: string[]): void
  discard(paths: string[]): void
  discardStaged(files: IdeGitFile[]): void
}) {
  const open = useIdeWorkspace((s) => s.open)
  const { staged, changes } = splitChanges(status?.files ?? [])
  const row = (x: IdeGitFile, isStaged: boolean) => (
    <div key={`${isStaged ? 's' : 'w'}:${x.path}`} className="ide-change" role="button" tabIndex={0} title={x.oldPath ? `${x.oldPath} → ${x.path}` : x.path}
      onClick={() => open({ kind: 'diff', projectId: project.id, path: x.path, staged: isStaged })}
      onKeyDown={(e) => { if (e.key === 'Enter') open({ kind: 'diff', projectId: project.id, path: x.path, staged: isStaged }) }}>
      <span className="ide-change-name">{baseOf(x.path)}</span>
      <span className="ide-change-dir">{parentOf(x.path)}</span>
      <span className="ide-change-actions" onClick={(e) => e.stopPropagation()}>
        {!(x.index === 'D' || x.worktree === 'D')
          ? <button type="button" className="ide-icon-btn" onClick={() => open({ kind: 'file', projectId: project.id, path: x.path })} title="Open File" aria-label={`Open ${x.path}`}>↗</button>
          : null}
        {isStaged
          ? <button type="button" className="ide-icon-btn" disabled={busy} onClick={() => act('ide_git_unstage', [x.path])} title="Unstage" aria-label={`Unstage ${x.path}`}>−</button>
          : <>
              <button type="button" className="ide-icon-btn" disabled={busy} onClick={() => discard([x.path])} title="Discard changes" aria-label={`Discard ${x.path}`}>↺</button>
              <button type="button" className="ide-icon-btn" disabled={busy} onClick={() => act('ide_git_stage', [x.path])} title="Stage" aria-label={`Stage ${x.path}`}>+</button>
            </>}
      </span>
      <span className="ide-change-letter" data-letter={statusLetter(x, isStaged)}>{statusLetter(x, isStaged)}</span>
    </div>
  )

  return (
    <div className="ide-changes">
      {status?.enabled && staged.length + changes.length === 0 && <div className="ide-empty">Working tree is clean.</div>}
      {staged.length > 0 && (
        <section className="ide-changes-section">
          <div className="ide-changes-title"><span>Staged Changes</span><span className="ide-count">{staged.length}</span>
            <button type="button" className="ide-icon-btn" disabled={busy} onClick={() => discardStaged(staged)} title="Discard staged" aria-label="Discard staged">↺</button>
            <button type="button" className="ide-icon-btn" disabled={busy} onClick={() => act('ide_git_unstage', staged.map((x) => x.path))} title="Unstage all" aria-label="Unstage all">−</button>
          </div>
          {staged.map((x) => row(x, true))}
        </section>
      )}
      {changes.length > 0 && (
        <section className="ide-changes-section">
          <div className="ide-changes-title"><span>Changes</span><span className="ide-count">{changes.length}</span>
            <button type="button" className="ide-icon-btn" disabled={busy} onClick={() => discard(changes.map((x) => x.path))} title="Discard all" aria-label="Discard all">↺</button>
            <button type="button" className="ide-icon-btn" disabled={busy} onClick={() => act('ide_git_stage', changes.map((x) => x.path))} title="Stage all" aria-label="Stage all">+</button>
          </div>
          {changes.map((x) => row(x, false))}
        </section>
      )}
    </div>
  )
}
