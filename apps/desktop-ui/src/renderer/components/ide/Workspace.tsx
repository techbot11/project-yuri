import { useEffect, useRef } from 'react'
import { DockviewReact, type DockviewApi, type DockviewReadyEvent, type IDockviewPanelProps } from 'dockview-react'
import 'dockview-react/dist/styles/dockview.css'
import '../../styles/ide-editor.css'
import { useIdeStore } from '../../stores/ide'
import { setWorkspaceOpener, useIdeWorkspace, workspaceTabs } from '../../stores/ideWorkspace'
import { baseName, panelIdFor, parsePanelId, type OpenRequest } from '../../lib/ide-panels'
import { setupMonaco } from '../../lib/ide-monaco'
import { installLsp } from '../../lib/ide-lsp'
import SessionPane from './SessionPane'
import EditorPanel, { disposeFileModel } from './EditorPanel'
import DiffPanel from './DiffPanel'
import PanelTab from './PanelTab'
import { TerminalTabPanel } from './TerminalPanel'
import PullRequestPanel from './PullRequestPanel'
import TaskPanel from './team/TaskPanel'
import PlansPanel from './extras/PlansPanel'

const LAYOUT_KEY = 'yuri_ide_layout'

const components = {
  session: ({ params }: IDockviewPanelProps<{ sessionId: string }>) => <SessionPane sessionId={params.sessionId} />,
  file: ({ params }: IDockviewPanelProps<{ projectId: string; path: string; line?: number; column?: number; nonce?: number }>) =>
    <EditorPanel key={params.nonce ?? 0} projectId={params.projectId} path={params.path} line={params.line} column={params.column} />,
  diff: ({ params }: IDockviewPanelProps<{ projectId: string; path: string; staged: boolean; commit?: string; oldPath?: string }>) =>
    <DiffPanel projectId={params.projectId} path={params.path} staged={params.staged} commit={params.commit} oldPath={params.oldPath} />,
  terminal: ({ params }: IDockviewPanelProps<{ terminalId: string }>) => <TerminalTabPanel terminalId={params.terminalId} />,
  pr: ({ params }: IDockviewPanelProps<{ projectId: string; number: number }>) => <PullRequestPanel projectId={params.projectId} number={params.number} />,
  task: ({ params }: IDockviewPanelProps<{ taskId: string }>) => <TaskPanel taskId={params.taskId} />,
  plans: () => <PlansPanel />,
} as Record<string, React.FunctionComponent<IDockviewPanelProps>>

/** The project a file path belongs to (the deepest registered folder containing it). */
function projectFor(abs: string): { projectId: string; root: string } | null {
  let best: { projectId: string; root: string } | null = null
  for (const p of useIdeStore.getState().state?.projects ?? []) {
    const root = p.path.replace(/\/+$/, '')
    if (abs.startsWith(`${root}/`) && (!best || root.length > best.root.length)) best = { projectId: p.id, root }
  }
  return best
}

/** The centre of the IDE: tabbed, splittable panes for sessions, files and diffs (dockview). */
export default function Workspace() {
  const api = useRef<DockviewApi | null>(null)
  const activeSessionId = useIdeStore((s) => s.activeSessionId)
  const sessions = useIdeStore((s) => s.state?.sessions)

  const openPanel = (req: OpenRequest) => {
    const dv = api.current
    if (!dv) return
    const id = panelIdFor(req)
    const existing = dv.getPanel(id)
    if (existing) {
      if (req.kind === 'file' && req.line) existing.api.updateParameters({ ...req, nonce: Date.now() })
      existing.api.setActive()
      return
    }
    const title = req.kind === 'session' ? 'Session' : req.kind === 'pr' ? `#${req.number}` : req.kind === 'terminal' ? 'Terminal'
      : req.kind === 'task' ? useIdeStore.getState().state?.tasks.find((t) => t.id === req.taskId)?.title ?? 'Task'
      : req.kind === 'plans' ? 'Plans' : baseName(req.path)
    dv.addPanel({ id, component: req.kind, params: { ...req }, title })
  }

  const onReady = (e: DockviewReadyEvent) => {
    api.current = e.api
    installLsp(setupMonaco(), { projectFor, open: (r) => useIdeWorkspace.getState().open(r) })
    try {
      const saved = localStorage.getItem(LAYOUT_KEY)
      if (saved) e.api.fromJSON(JSON.parse(saved))
    } catch { e.api.clear() }
    e.api.onDidActivePanelChange((p) => {
      const ref = p ? parsePanelId(p.id) : null
      useIdeWorkspace.getState().setActive(ref)
      if (ref?.kind === 'session' && useIdeStore.getState().activeSessionId !== ref.sessionId) useIdeStore.getState().setActiveSession(ref.sessionId)
    })
    e.api.onDidRemovePanel((p) => {
      const ref = parsePanelId(p.id)
      useIdeWorkspace.getState().setDirty(p.id, false)
      if (ref?.kind === 'file') {
        const root = useIdeStore.getState().state?.projects.find((x) => x.id === ref.projectId)?.path
        if (root) disposeFileModel(root, ref.path)
      }
    })
    e.api.onDidLayoutChange(() => { try { localStorage.setItem(LAYOUT_KEY, JSON.stringify(e.api.toJSON())) } catch { /* storage off */ } })
    setWorkspaceOpener(openPanel)
    const step = (d: number) => {
      const list = e.api.panels
      if (!list.length) return
      const i = Math.max(0, list.findIndex((p) => p.id === e.api.activePanel?.id))
      list[(i + d + list.length) % list.length]!.api.setActive()
    }
    workspaceTabs.next = () => step(1)
    workspaceTabs.prev = () => step(-1)
    workspaceTabs.close = () => e.api.activePanel?.api.close()
  }

  useEffect(() => () => setWorkspaceOpener(null), [])

  // Picking a session in the sidebar opens (or focuses) its tab.
  useEffect(() => { if (activeSessionId) useIdeWorkspace.getState().open({ kind: 'session', sessionId: activeSessionId }) }, [activeSessionId])

  // A session that was removed or archived, or a terminal that was closed, loses its tab.
  const terminals = useIdeStore((s) => s.state?.terminals)
  const tasks = useIdeStore((s) => s.state?.tasks)
  useEffect(() => {
    const dv = api.current
    if (!dv || !sessions || !terminals) return
    const live = new Set(sessions.filter((s) => !s.archivedAt).map((s) => s.id))
    const terms = new Set(terminals.map((t) => t.id))
    const taskIds = new Set((tasks ?? []).map((t) => t.id))
    for (const p of [...dv.panels]) {
      const ref = parsePanelId(p.id)
      if ((ref?.kind === 'session' && !live.has(ref.sessionId)) || (ref?.kind === 'terminal' && !terms.has(ref.terminalId))
        || (ref?.kind === 'task' && !taskIds.has(ref.taskId))) p.api.close()
    }
  }, [sessions, terminals, tasks])

  return (
    <DockviewReact
      className="dockview-theme-dark ide-dock"
      components={components}
      defaultTabComponent={PanelTab}
      defaultRenderer="always"
      onReady={onReady}
      watermarkComponent={() => <div className="ide-empty">Pick a session or a file on the left. ⌘P opens a file.</div>}
    />
  )
}
