import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type * as Monaco from 'monaco-editor'
import { useIdeStore } from '../../stores/ide'
import { useIdeWorkspace } from '../../stores/ideWorkspace'
import { ideRequest } from '../../lib/ide-messages'
import { languageFor } from '../../lib/ide-lang'
import { IDE_MONACO_THEME, setupMonaco } from '../../lib/ide-monaco'
import { revertHunk, type LineChange } from '../../lib/ide-diff'
import type { IdeFileVersions, IdeFsResult } from '../../lib/ide-types'
import { syncFileModel } from './EditorPanel'

/**
 * A file's diff: working tree (index → disk) or staged (HEAD → index), with per-change revert, stage and revert
 * file; or one commit's change to it (its parent → it), read-only.
 */
export default function DiffPanel({ projectId, path, staged, commit, oldPath }: { projectId: string; path: string; staged: boolean; commit?: string; oldPath?: string }) {
  const monaco = useMemo(() => setupMonaco(), [])
  const root = useIdeStore((s) => s.state?.projects.find((p) => p.id === projectId)?.path ?? null)
  const open = useIdeWorkspace((s) => s.open)
  const host = useRef<HTMLDivElement>(null)
  const diff = useRef<Monaco.editor.IStandaloneDiffEditor | null>(null)
  const [versions, setVersions] = useState<IdeFileVersions | null>(null)
  const [changes, setChanges] = useState<LineChange[]>([])
  const [at, setAt] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const reload = useCallback(async () => {
    setError(null)
    try { setVersions(await ideRequest<IdeFileVersions>('ide_git_file_versions', { projectId, path, staged, ...(commit ? { commit, ...(oldPath ? { oldPath } : {}) } : {}) })) } catch (e) { setError((e as Error).message) }
  }, [projectId, path, staged, commit, oldPath])
  useEffect(() => { void reload() }, [reload])

  useEffect(() => {
    if (!versions || !host.current) return
    const lang = languageFor(path)
    const original = monaco.editor.createModel(versions.original ?? '', lang)
    const modified = monaco.editor.createModel(versions.modified ?? '', lang)
    const mono = getComputedStyle(document.documentElement).getPropertyValue('--mono').trim()
    const ed = monaco.editor.createDiffEditor(host.current, {
      theme: IDE_MONACO_THEME, automaticLayout: true, readOnly: true, originalEditable: false, renderSideBySide: true,
      fontFamily: mono || 'SF Mono, Menlo, monospace', fontSize: 13, minimap: { enabled: false }, scrollBeyondLastLine: false,
    })
    ed.setModel({ original, modified })
    diff.current = ed
    const sub = ed.onDidUpdateDiff(() => { setChanges(ed.getLineChanges() ?? []); setAt(0) })
    return () => { sub.dispose(); ed.dispose(); original.dispose(); modified.dispose(); diff.current = null }
  }, [monaco, versions, path])

  const go = (i: number) => {
    const c = changes[i]
    if (!c || !diff.current) return
    setAt(i)
    const line = c.modifiedEndLineNumber === 0 ? Math.max(1, c.modifiedStartLineNumber) : c.modifiedStartLineNumber
    diff.current.getModifiedEditor().revealLineInCenter(line)
  }

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true); setError(null)
    try { await fn(); await reload() } catch (e) { setError((e as Error).message) } finally { setBusy(false) }
  }

  const revertChange = () => act(async () => {
    const c = changes[at]
    if (!c || !versions || versions.modified === null || !root) return
    const next = revertHunk(versions.modified, versions.original ?? '', c)
    const r = await ideRequest<IdeFsResult>('ide_fs_write_file', { projectId, path, content: next })
    if (!r.ok) throw new Error(r.error)
    syncFileModel(root, path, next, r.mtimeMs ?? Date.now())
  })
  const revertFile = () => {
    if (!window.confirm(`Discard all changes to ${path}? This can't be undone.`)) return
    void act(() => ideRequest('ide_git_discard', { projectId, paths: [path] }))
  }

  const empty = versions && versions.original === versions.modified
  return (
    <div className="ide-editor-pane">
      <div className="ide-editor-bar">
        <span className="ide-editor-path" title={oldPath ? `${oldPath} → ${path}` : path}>{path}{commit ? ` @ ${commit.slice(0, 7)}` : staged ? ' (staged)' : ''}</span>
        {changes.length > 0 && (
          <span className="ide-diff-nav">
            <button type="button" className="ide-icon-btn" onClick={() => go((at - 1 + changes.length) % changes.length)} aria-label="Previous change">↑</button>
            <span>{at + 1} / {changes.length}</span>
            <button type="button" className="ide-icon-btn" onClick={() => go((at + 1) % changes.length)} aria-label="Next change">↓</button>
            {!staged && !commit && <button type="button" className="ide-chip" disabled={busy} onClick={() => void revertChange()}>Revert this change</button>}
          </span>
        )}
        <span className="ide-composer-spacer" />
        <button type="button" className="ide-chip" onClick={() => open({ kind: 'file', projectId, path })}>Open file</button>
        {commit ? null : staged
          ? <button type="button" className="ide-chip" disabled={busy} onClick={() => void act(() => ideRequest('ide_git_unstage', { projectId, paths: [path] }))}>Unstage</button>
          : <>
              <button type="button" className="ide-chip" disabled={busy} onClick={() => void act(() => ideRequest('ide_git_stage', { projectId, paths: [path] }))}>Stage</button>
              <button type="button" className="ide-chip" data-danger="" disabled={busy} onClick={revertFile}>Revert file</button>
            </>}
      </div>
      {error && <div className="ide-error" role="alert">{error}</div>}
      {empty && !commit && <div className="ide-notice">No changes left in this file.</div>}
      <div className="ide-monaco" ref={host} />
    </div>
  )
}
