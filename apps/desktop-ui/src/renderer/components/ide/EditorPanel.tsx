import { useEffect, useMemo, useRef, useState } from 'react'
import type * as Monaco from 'monaco-editor'
import { useIdeStore } from '../../stores/ide'
import { useIdeWorkspace } from '../../stores/ideWorkspace'
import { ideRequest } from '../../lib/ide-messages'
import { languageFor } from '../../lib/ide-lang'
import { IDE_MONACO_THEME, setupMonaco } from '../../lib/ide-monaco'
import { renderMarkdown } from '../../lib/ide-chat'
import { filePanelId } from '../../lib/ide-panels'
import type { IdeFileRead, IdeFsResult } from '../../lib/ide-types'

/** What was last read from / written to disk for an open file model, keyed by its uri. */
const saved = new Map<string, { mtimeMs: number; version: number }>()

const fileUri = (monaco: typeof Monaco, root: string, path: string) => monaco.Uri.file(`${root.replace(/\/+$/, '')}/${path}`)

/** Closing a file tab drops its model (and so its LSP document). */
export function disposeFileModel(root: string, path: string): void {
  const monaco = setupMonaco()
  const uri = fileUri(monaco, root, path)
  monaco.editor.getModel(uri)?.dispose()
  saved.delete(uri.toString())
}

/** After the file changed on disk through Yuri (a reverted hunk), an open, unedited model follows it. */
export function syncFileModel(root: string, path: string, content: string, mtimeMs: number): void {
  const monaco = setupMonaco()
  const uri = fileUri(monaco, root, path)
  const model = monaco.editor.getModel(uri)
  const s = saved.get(uri.toString())
  if (!model || !s || model.getAlternativeVersionId() !== s.version) return
  model.setValue(content)
  saved.set(uri.toString(), { mtimeMs, version: model.getAlternativeVersionId() })
}

type Load = { state: 'loading' } | { state: 'ready' } | { state: 'binary' | 'too-large'; size: number } | { state: 'error'; error: string }

/** One file in Monaco: ⌘S saves; a save over a file that changed on disk asks first. */
export default function EditorPanel({ projectId, path, line, column }: { projectId: string; path: string; line?: number; column?: number }) {
  const monaco = useMemo(() => setupMonaco(), [])
  const root = useIdeStore((s) => s.state?.projects.find((p) => p.id === projectId)?.path ?? null)
  const setDirty = useIdeWorkspace((s) => s.setDirty)
  const panelId = filePanelId(projectId, path)
  const host = useRef<HTMLDivElement>(null)
  const editor = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null)
  const [load, setLoad] = useState<Load>({ state: 'loading' })
  const [conflict, setConflict] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [preview, setPreview] = useState(false)
  const [, bump] = useState(0)
  const isMarkdown = languageFor(path) === 'markdown'

  // Load (or reuse) the model.
  useEffect(() => {
    if (!root) return
    const uri = fileUri(monaco, root, path)
    if (monaco.editor.getModel(uri) && saved.has(uri.toString())) { setLoad({ state: 'ready' }); return }
    let gone = false
    setLoad({ state: 'loading' })
    ideRequest<IdeFileRead>('ide_fs_read_file', { projectId, path }).then((r) => {
      if (gone) return
      if (r.kind === 'text') {
        const model = monaco.editor.getModel(uri) ?? monaco.editor.createModel(r.content, languageFor(path), uri)
        if (model.getValue() !== r.content) model.setValue(r.content)
        saved.set(uri.toString(), { mtimeMs: r.mtimeMs, version: model.getAlternativeVersionId() })
        setLoad({ state: 'ready' })
      } else if (r.kind === 'error') setLoad({ state: 'error', error: r.error })
      else setLoad({ state: r.kind, size: r.size })
    }, (e) => { if (!gone) setLoad({ state: 'error', error: (e as Error).message }) })
    return () => { gone = true }
  }, [monaco, root, projectId, path])

  const save = async (force = false) => {
    if (!root) return
    const uri = fileUri(monaco, root, path)
    const model = monaco.editor.getModel(uri)
    const s = saved.get(uri.toString())
    if (!model || !s) return
    const version = model.getAlternativeVersionId()
    setSaveError(null)
    const r = await ideRequest<IdeFsResult>('ide_fs_write_file', { projectId, path, content: model.getValue(), ...(force ? {} : { expectMtimeMs: s.mtimeMs }) }).catch((e): IdeFsResult => ({ ok: false, error: (e as Error).message }))
    if (r.ok) {
      saved.set(uri.toString(), { mtimeMs: r.mtimeMs ?? Date.now(), version })
      setConflict(false)
      setDirty(panelId, model.getAlternativeVersionId() !== version)
    } else if (r.code === 'stale') setConflict(true)
    else setSaveError(r.error)
  }
  const saveRef = useRef(save)
  saveRef.current = save

  const reload = async () => {
    if (!root) return
    const r = await ideRequest<IdeFileRead>('ide_fs_read_file', { projectId, path })
    const uri = fileUri(monaco, root, path)
    const model = monaco.editor.getModel(uri)
    if (r.kind !== 'text' || !model) return
    model.setValue(r.content)
    saved.set(uri.toString(), { mtimeMs: r.mtimeMs, version: model.getAlternativeVersionId() })
    setConflict(false)
    setDirty(panelId, false)
  }

  // The editor itself, once the model is there.
  useEffect(() => {
    if (load.state !== 'ready' || !root || !host.current || preview) return
    const uri = fileUri(monaco, root, path)
    const model = monaco.editor.getModel(uri)
    if (!model) return
    const mono = getComputedStyle(document.documentElement).getPropertyValue('--mono').trim()
    const ed = monaco.editor.create(host.current, {
      model, theme: IDE_MONACO_THEME, automaticLayout: true, fontFamily: mono || 'SF Mono, Menlo, monospace', fontSize: 13,
      minimap: { enabled: false }, scrollBeyondLastLine: false, renderLineHighlight: 'line', fixedOverflowWidgets: true,
    })
    editor.current = ed
    ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => void saveRef.current())
    const sub = model.onDidChangeContent(() => setDirty(panelId, model.getAlternativeVersionId() !== saved.get(uri.toString())?.version))
    bump((n) => n + 1)
    return () => { sub.dispose(); ed.dispose(); editor.current = null }
  }, [monaco, load.state, root, path, panelId, preview, setDirty])

  // Jump to a line (search result, definition, quick open).
  useEffect(() => {
    const ed = editor.current
    if (!ed || !line) return
    ed.setPosition({ lineNumber: line, column: column ?? 1 })
    ed.revealLineInCenter(line)
    ed.focus()
  }, [line, column, load.state])

  if (!root) return <div className="ide-empty">This project is no longer open.</div>
  if (load.state === 'loading') return <div className="ide-empty">Opening {path}…</div>
  if (load.state === 'error') return <div className="ide-error" role="alert">{load.error}</div>
  if (load.state === 'binary') return <div className="ide-empty">{path} is a binary file.</div>
  if (load.state === 'too-large') return <div className="ide-empty">{path} is too large to open here ({Math.round(load.size / 1024)} KB).</div>

  const modelText = () => monaco.editor.getModel(fileUri(monaco, root, path))?.getValue() ?? ''
  return (
    <div className="ide-editor-pane">
      <div className="ide-editor-bar">
        <span className="ide-editor-path" title={`${root}/${path}`}>{path}</span>
        <span className="ide-composer-spacer" />
        {isMarkdown && <button type="button" className="ide-chip" data-on={preview ? '' : undefined} onClick={() => setPreview((v) => !v)}>{preview ? 'Edit' : 'Preview'}</button>}
        <button type="button" className="ide-chip" onClick={() => void save()} title="Save (⌘S)">Save</button>
      </div>
      {conflict && (
        <div className="ide-conflict" role="alert">
          Changed on disk since you opened it.
          <button type="button" className="btn" onClick={() => void reload()}>Reload</button>
          <button type="button" className="btn" onClick={() => void save(true)}>Overwrite</button>
        </div>
      )}
      {saveError && <div className="ide-error" role="alert">Save failed: {saveError}</div>}
      {preview
        ? <div className="ide-md-preview" dangerouslySetInnerHTML={{ __html: renderMarkdown(modelText()) }} />
        : <div className="ide-monaco" ref={host} />}
    </div>
  )
}
