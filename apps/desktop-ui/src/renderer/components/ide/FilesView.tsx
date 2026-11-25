import { useCallback, useRef, useState } from 'react'
import { useIdeStore } from '../../stores/ide'
import { useIdeWorkspace } from '../../stores/ideWorkspace'
import { ideNative } from '../../lib/ide-sidebar'
import FileTree, { type FileTreeHandle } from './FileTree'
import SearchPanel from './SearchPanel'
import type { IdeProject } from '../../lib/ide-types'

const NO_PROJECTS: IdeProject[] = []

/** The project the editor views follow: the focused tab's (file, diff, PR, terminal), else the open session's, else the last active one. */
export function useFocusProjectId(): string | null {
  return useIdeStore((s) => {
    const projects = s.state?.projects ?? []
    const active = useIdeWorkspace.getState().active
    const fromTab = !active || active.kind === 'session' ? null
      : active.kind === 'task' ? s.state?.tasks.find((t) => t.id === active.taskId)?.projectId ?? null
      : active.kind === 'plans' ? null
      : active.kind === 'terminal' ? s.state?.terminals.find((t) => t.id === active.terminalId)?.projectId ?? null
      : active.projectId
    const session = s.state?.sessions.find((x) => x.id === s.activeSessionId)
    const id = fromTab ?? session?.projectId ?? s.state?.settings.activeProjectId ?? projects[0]?.id ?? null
    return projects.some((p) => p.id === id) ? id : projects[0]?.id ?? null
  })
}

/** Files: the focused project's tree and search in its files. */
export default function FilesView() {
  useIdeWorkspace((s) => s.active)   // re-render when the focused tab changes
  const focusId = useFocusProjectId()
  const projects = useIdeStore((s) => s.state?.projects ?? NO_PROJECTS)
  const [picked, setPicked] = useState<string | null>(null)
  const projectId = picked && projects.some((p) => p.id === picked) ? picked : focusId
  const project = projects.find((p) => p.id === projectId) ?? null
  const tree = useRef<FileTreeHandle>(null)
  const [error, setError] = useState<string | null>(null)
  const [searching, setSearching] = useState(false)
  const onSearchActive = useCallback((v: boolean) => setSearching(v), [])

  if (!project) return <div className="ide-empty">Add a project folder to browse its files.</div>

  const importFiles = async () => {
    const paths = await ideNative().pickFiles?.()
    if (paths?.length) tree.current?.importFiles(paths)
  }

  return (
    <div className="ide-files">
      <div className="ide-files-head">
        {projects.length > 1
          ? <select className="ide-files-project" value={project.id} onChange={(e) => setPicked(e.target.value)} aria-label="Project">
              {projects.map((p) => <option key={p.id} value={p.id}>{p.parentProjectId ? `↳ ${p.name}` : p.name}</option>)}
            </select>
          : <span className="ide-files-project">{project.name}</span>}
        <span className="ide-files-actions">
          <button type="button" className="ide-icon-btn" onClick={() => tree.current?.create('file')} title="New file" aria-label="New file">+</button>
          <button type="button" className="ide-icon-btn" onClick={() => tree.current?.create('dir')} title="New folder" aria-label="New folder">⊞</button>
          <button type="button" className="ide-icon-btn" onClick={() => void importFiles()} title="Import files…" aria-label="Import files">⇣</button>
          <button type="button" className="ide-icon-btn" onClick={() => tree.current?.refresh()} title="Refresh" aria-label="Refresh">↻</button>
          <button type="button" className="ide-icon-btn" onClick={() => tree.current?.collapseAll()} title="Collapse all" aria-label="Collapse all">⊟</button>
        </span>
      </div>
      <SearchPanel key={project.id} projectId={project.id} onActive={onSearchActive} />
      {error && <div className="ide-error" role="alert" onClick={() => setError(null)}>{error}</div>}
      <div className="ide-files-body" hidden={searching}>
        <FileTree ref={tree} projectId={project.id} root={project.path} onError={setError} />
      </div>
    </div>
  )
}
