import { useEffect, useRef, useState } from 'react'
import { useIdeStore } from '../../stores/ide'
import { useIdeWorkspace } from '../../stores/ideWorkspace'
import FilesView from './FilesView'
import { ideRequest } from '../../lib/ide-messages'
import { HOME_ID, ideNative, sidebarModel, type Ring, type SidebarTask } from '../../lib/ide-sidebar'
import { gradientCss } from '../../lib/ide-gradients'
import { EditProjectDialog, GroupDialog } from './ProjectDialogs'
import { DRAG_TYPE, groupDrop, projectDrop, sessionDrop, type DragItem } from '../../lib/ide-reorder'
import { TASK_STATUS_COPY, taskEnded } from '../../lib/ide-team'
import { liveSessionsIn, worktreeName } from '../../lib/ide-git'
import { CreateWorktreeDialog, ProjectScriptsDialog, createWorktree, deleteWorktree, type WorktreeCreated } from './WorktreeDialogs'
import type { IdeAdapterId, IdeGroup, IdeProject, IdeSession, IdeTerminal, IdeView } from '../../lib/ide-types'

const AGENT_LABEL: Record<IdeAdapterId, string> = { claude: 'Claude Code', opencode: 'opencode', plain: 'Terminal' }

/** Projects (in groups) and their agent sessions; the session clicked opens in the centre pane. */
export default function Sidebar() {
  const state = useIdeStore((s) => s.state)
  const status = useIdeStore((s) => s.status)
  const approvals = useIdeStore((s) => s.approvals)
  const activeId = useIdeStore((s) => s.activeSessionId)
  const setActiveSession = useIdeStore((s) => s.setActiveSession)
  // Always (re)open the tab: an already-active session whose tab was closed must come back.
  const setActive = (id: string) => { setActiveSession(id); useIdeWorkspace.getState().open({ kind: 'session', sessionId: id }) }
  const [newFor, setNewFor] = useState<IdeProject | null>(null)
  // ⌘N (IdeShell) asks for a new session in the focused project.
  useEffect(() => {
    const on = (e: Event) => { const p = useIdeStore.getState().state?.projects.find((x) => x.id === (e as CustomEvent<string>).detail); if (p) setNewFor(p) }
    window.addEventListener('yuri-ide-new-session', on)
    // The command palette's "Add project folder…" and "New group…".
    const add = () => { void addProjectRef.current() }
    const group = () => { useIdeWorkspace.getState().setSidebarTab('sessions'); setGroupDialog({}) }
    window.addEventListener('yuri-ide-add-project', add)
    window.addEventListener('yuri-ide-new-group', group)
    return () => { window.removeEventListener('yuri-ide-new-session', on); window.removeEventListener('yuri-ide-add-project', add); window.removeEventListener('yuri-ide-new-group', group) }
  }, [])
  const [menu, setMenu] = useState<{ x: number; y: number; project: IdeProject } | null>(null)
  const [sessionMenu, setSessionMenu] = useState<{ x: number; y: number; session: IdeSession } | null>(null)
  const [renaming, setRenaming] = useState<string | null>(null)
  const [showArchived, setShowArchived] = useState(false)
  const sessionAct = (type: string, payload: Record<string, unknown>) => void ideRequest(type, payload).catch((e) => setError((e as Error).message))
  const rowProps = (session: IdeSession) => ({
    renaming: renaming === session.id,
    onRename: (name: string | null) => { setRenaming(null); if (name && name.trim() && name.trim() !== session.name) sessionAct('ide_sessions_rename', { id: session.id, name: name.trim() }) },
    onMenu: (e: React.MouseEvent) => { e.preventDefault(); setSessionMenu({ x: e.clientX, y: e.clientY, session }) },
  })
  // Drag to reorder (lib/ide-reorder.ts decides where it lands; a drop that changes nothing sends nothing).
  const [dropAt, setDropAt] = useState<string | null>(null)
  const dragging = useRef<DragItem | null>(null)
  const dragSource = (item: DragItem) => ({
    draggable: true,
    onDragStart: (e: React.DragEvent) => { dragging.current = item; e.dataTransfer.setData(DRAG_TYPE, JSON.stringify(item)); e.dataTransfer.effectAllowed = 'move'; e.stopPropagation() },
    onDragEnd: () => { dragging.current = null; setDropAt(null) },
  })
  const dropTarget = (key: string, accepts: (d: DragItem) => boolean, land: (d: DragItem) => void) => ({
    'data-drop': dropAt === key ? '' : undefined,
    onDragOver: (e: React.DragEvent) => { const d = dragging.current; if (!d || !accepts(d)) return; e.preventDefault(); e.stopPropagation(); e.dataTransfer.dropEffect = 'move'; if (dropAt !== key) setDropAt(key) },
    onDragLeave: () => { if (dropAt === key) setDropAt(null) },
    onDrop: (e: React.DragEvent) => { const d = dragging.current; if (!d || !accepts(d)) return; e.preventDefault(); e.stopPropagation(); setDropAt(null); dragging.current = null; land(d) },
  })
  const dropProject = (groupId: string | null, beforeId: string | null) => (d: DragItem) => {
    const st = useIdeStore.getState().state
    const r = st && projectDrop(st, d.id, { groupId, beforeId })
    if (!r) return
    void (async () => {
      if (r.groupId !== undefined) await ideRequest('ide_projects_update', { id: d.id, patch: { groupId: r.groupId } })
      await ideRequest('ide_projects_reorder', { ids: r.ids })
    })().catch((e) => setError((e as Error).message))
  }
  const dropGroup = (beforeId: string | null) => (d: DragItem) => {
    const st = useIdeStore.getState().state
    const ids = st && groupDrop(st, d.id, beforeId)
    if (ids) void ideRequest('ide_groups_reorder', { ids }).catch((e) => setError((e as Error).message))
  }
  const dropSession = (beforeId: string) => (d: DragItem) => {
    const st = useIdeStore.getState().state
    const r = st && sessionDrop(st, d.id, beforeId)
    if (r) void ideRequest('ide_sessions_reorder', r).catch((e) => setError((e as Error).message))
  }
  const sessionDnd = (session: IdeSession) => ({
    ...dragSource({ kind: 'session', id: session.id }),
    ...dropTarget(`s:${session.id}`, (d) => d.kind === 'session' && d.id !== session.id, dropSession(session.id)),
  })
  const [worktreeFor, setWorktreeFor] = useState<IdeProject | null>(null)
  const [editProject, setEditProject] = useState<IdeProject | null>(null)
  const [groupDialog, setGroupDialog] = useState<{ group?: IdeGroup; addProjectId?: string } | null>(null)
  const [groupMenu, setGroupMenu] = useState<{ x: number; y: number; group: IdeGroup } | null>(null)
  const [scriptsFor, setScriptsFor] = useState<IdeProject | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const addProjectRef = useRef<() => Promise<void>>(async () => {})
  const addProject = async () => {
    setError(null)
    const path = await ideNative().pickFolder?.()
    if (!path) return
    try { await ideRequest('ide_projects_add', { path }) } catch (e) { setError((e as Error).message) }
  }

  addProjectRef.current = addProject

  const importFile = async () => {
    setError(null); setNotice(null)
    const path = await ideNative().pickFile?.()
    if (!path) return
    try {
      const r = await ideRequest<{ projects: number; groups: number; sessions: number; unavailable: number; skipped: { path: string; reason: string }[] }>('ide_import', { path })
      setNotice(`Imported ${r.projects} projects, ${r.groups} groups and ${r.sessions} sessions.`
        + (r.unavailable ? ` ${r.unavailable} sessions use an agent Yuri can't run yet (kept, archived).` : '')
        + (r.skipped.length ? ` Skipped ${r.skipped.length}: ${r.skipped.map((s) => `${s.path} (${s.reason})`).join(', ')}.` : ''))
    } catch (e) { setError((e as Error).message) }
  }

  const openMenu = (e: React.MouseEvent, project: IdeProject) => { e.preventDefault(); e.stopPropagation(); setMenu({ x: e.clientX, y: e.clientY, project }) }
  const newTerminal = async (p: IdeProject) => {
    try { const t = await ideRequest<IdeTerminal>('ide_terminals_create', { projectId: p.id }); useIdeWorkspace.getState().open({ kind: 'terminal', terminalId: t.id }) } catch (e) { setError((e as Error).message) }
  }
  const worktreeMade = (r: WorktreeCreated) => {
    setWorktreeFor(null)
    setNotice(`Worktree ${r.project.worktreeBranch ?? r.project.name} is ready.${r.copied.length ? ` Copied ${r.copied.join(', ')}.` : ''}${r.setupCommand ? ' Its setup script is running in a terminal.' : ''}`)
  }
  const removeWorktree = async (p: IdeProject) => { setError(null); const err = await deleteWorktree(p); if (err) setError(err) }
  const menuPick = (fn: () => void) => () => { setMenu(null); fn() }

  const tab = useIdeWorkspace((s) => s.sidebarTab)
  const setTab = useIdeWorkspace((s) => s.setSidebarTab)
  const tabs = (
    <div className="ide-side-tabs" role="tablist">
      {(['sessions', 'files'] as const).map((t) => (
        <button key={t} type="button" role="tab" aria-selected={tab === t} data-on={tab === t ? '' : undefined} onClick={() => setTab(t)}>{t === 'sessions' ? 'Sessions' : 'Files'}</button>
      ))}
    </div>
  )
  if (tab === 'files') return <div className="ide-side">{tabs}<FilesView /></div>
  if (!state) return <div className="ide-empty">Connecting to Yuri…</div>
  const groups = sidebarModel(state, status, approvals)

  return (
    <div className="ide-side">
      {tabs}
      <div className="ide-side-head">
        <span>Projects</span>
        <span>
          <button type="button" className="ide-icon-btn" onClick={importFile} title="Import projects from file…" aria-label="Import projects from file">⇣</button>
          <button type="button" className="ide-icon-btn" onClick={() => setGroupDialog({})} title="New group" aria-label="New group">▤</button>
          <button type="button" className="ide-icon-btn" onClick={addProject} title="Add a project folder" aria-label="Add project">+</button>
        </span>
      </div>
      {error && <div className="ide-error" role="alert">{error}</div>}
      {notice && <div className="ide-notice" role="status">{notice}</div>}
      {groups.length === 0 && <div className="ide-empty">Add a project folder to start a session.</div>}
      {groups.map((g) => (
        <section key={g.home ? 'home' : g.group?.id ?? 'ungrouped'} className="ide-group" data-home={g.home ? '' : undefined}
          {...(g.home ? {} : g.group
            ? dropTarget(`ge:${g.group.id}`, (d) => d.kind === 'project', dropProject(g.group.id, null))
            : dropTarget('ge:none', (d) => d.kind === 'project' || d.kind === 'group', (d) => (d.kind === 'group' ? dropGroup(null)(d) : dropProject(null, null)(d))))}>
          {g.group && (
            <div className="ide-group-head" {...dragSource({ kind: 'group', id: g.group.id })}
              {...dropTarget(`g:${g.group.id}`, (d) => d.kind === 'group' || d.kind === 'project', (d) => (d.kind === 'group' ? dropGroup(g.group!.id)(d) : dropProject(g.group!.id, null)(d)))}
              onContextMenu={(e) => { e.preventDefault(); setGroupMenu({ x: e.clientX, y: e.clientY, group: g.group! }) }}>
              <span className="ide-group-bar" style={{ background: gradientCss(g.group.gradient) }} aria-hidden />
              <span className="ide-group-name">{g.group.name}</span>
              <button type="button" className="ide-icon-btn" onClick={(e) => setGroupMenu({ x: e.clientX, y: e.clientY, group: g.group! })} title="Group actions" aria-label={`Actions for group ${g.group.name}`}>⋯</button>
            </div>
          )}
          {g.projects.map(({ project, sessions, tasks, worktrees }) => (
            <div key={project.id} className="ide-project">
              <div className="ide-project-row" onContextMenu={(e) => openMenu(e, project)}
                {...(project.id === HOME_ID ? {} : { ...dragSource({ kind: 'project', id: project.id }), ...dropTarget(`p:${project.id}`, (d) => d.kind === 'project' && d.id !== project.id, dropProject(project.groupId ?? null, project.id)) })}>
                {project.badge
                  ? <span className="ide-project-badge" style={{ background: project.color }} aria-hidden>{project.badge}</span>
                  : <span className="ide-project-dot" style={{ background: project.color }} />}
                <span className="ide-project-name" title={project.path}>{project.id === HOME_ID ? '⌂ ' : ''}{project.name}</span>
                <button type="button" className="ide-icon-btn" onClick={(e) => openMenu(e, project)} title="Project actions" aria-label={`Actions for ${project.name}`}>⋯</button>
                <button type="button" className="ide-icon-btn" onClick={() => setNewFor(project)} title="New session" aria-label={`New session in ${project.name}`}>+</button>
              </div>
              {sessions.map(({ session, ring, depth }) => (
                <SessionRow key={session.id} session={session} ring={ring} depth={depth} active={session.id === activeId} onOpen={() => setActive(session.id)} {...rowProps(session)} dnd={sessionDnd(session)} />
              ))}
              <TaskRows tasks={tasks} onError={setError} />
              {worktrees.map((w) => (
                <div key={w.project.id} className="ide-worktree">
                  <div className="ide-project-row ide-worktree-row" onContextMenu={(e) => openMenu(e, w.project)}>
                    <span className="ide-worktree-mark" aria-hidden>⎇</span>
                    <span className="ide-project-name" title={w.project.path}>{w.project.worktreeBranch ?? w.project.name}</span>
                    <button type="button" className="ide-icon-btn" onClick={(e) => openMenu(e, w.project)} title="Worktree actions" aria-label={`Actions for ${w.project.name}`}>⋯</button>
                    <button type="button" className="ide-icon-btn" onClick={() => setNewFor(w.project)} title="New session in this worktree" aria-label={`New session in ${w.project.name}`}>+</button>
                  </div>
                  {w.sessions.map(({ session, ring, depth }) => (
                    <SessionRow key={session.id} session={session} ring={ring} depth={depth} active={session.id === activeId} onOpen={() => setActive(session.id)} {...rowProps(session)} dnd={sessionDnd(session)} />
                  ))}
                  <TaskRows tasks={w.tasks} onError={setError} />
                </div>
              ))}
            </div>
          ))}
        </section>
      ))}
      {state.sessions.some((s) => s.archivedAt) && (
        <section className="ide-group">
          <button type="button" className="ide-group-name ide-archived-toggle" aria-expanded={showArchived} onClick={() => setShowArchived((v) => !v)}>
            {showArchived ? '▾' : '▸'} Archived ({state.sessions.filter((s) => s.archivedAt).length})
          </button>
          {showArchived && state.sessions.filter((s) => s.archivedAt).sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0)).map((s) => (
            <div key={s.id} className="ide-session ide-archived-row">
              <span className="ide-session-name" title={s.name}>{s.name}</span>
              <button type="button" className="ide-icon-btn" title="Unarchive" aria-label={`Unarchive ${s.name}`} onClick={() => sessionAct('ide_sessions_unarchive', { id: s.id })}>↺</button>
              <button type="button" className="ide-icon-btn" title="Delete" aria-label={`Delete ${s.name}`} onClick={() => { if (window.confirm(`Delete “${s.name}”?\n\nThe session leaves Yuri IDE. Its conversation stays in the agent's own history.`)) sessionAct('ide_sessions_remove', { id: s.id }) }}>×</button>
            </div>
          ))}
        </section>
      )}
      {sessionMenu && (
        <div className="ide-dialog-backdrop ide-menu-backdrop" onMouseDown={() => setSessionMenu(null)}>
          <div className="ide-menu" role="menu" style={{ left: sessionMenu.x, top: sessionMenu.y }} onMouseDown={(e) => e.stopPropagation()}>
            <button type="button" role="menuitem" onClick={() => { setRenaming(sessionMenu.session.id); setSessionMenu(null) }}>Rename</button>
            <button type="button" role="menuitem" onClick={() => { sessionAct('ide_sessions_set_pinned', { id: sessionMenu.session.id, pinned: !sessionMenu.session.pinned }); setSessionMenu(null) }}>{sessionMenu.session.pinned ? 'Unpin' : 'Pin'}</button>
            <button type="button" role="menuitem" onClick={() => { sessionAct('ide_sessions_set_view', { id: sessionMenu.session.id, view: sessionMenu.session.view === 'chat' ? 'terminal' : 'chat' }); setSessionMenu(null) }} disabled={sessionMenu.session.adapterId === 'plain'}>
              {sessionMenu.session.view === 'chat' ? 'Switch to terminal' : 'Switch to chat'}
            </button>
            <hr />
            <button type="button" role="menuitem" onClick={() => { sessionAct('ide_sessions_archive', { id: sessionMenu.session.id }); setSessionMenu(null) }}>Archive</button>
            <button type="button" role="menuitem" data-danger="" onClick={() => { const s = sessionMenu.session; setSessionMenu(null); if (window.confirm(`Delete “${s.name}”?\n\nIts agent stops and the session leaves Yuri IDE. The conversation stays in the agent's own history.`)) sessionAct('ide_sessions_remove', { id: s.id }) }}>Delete…</button>
          </div>
        </div>
      )}
      {menu && (
        <div className="ide-dialog-backdrop ide-menu-backdrop" onMouseDown={() => setMenu(null)}>
          <div className="ide-menu" role="menu" style={{ left: menu.x, top: menu.y }} onMouseDown={(e) => e.stopPropagation()}>
            <button type="button" role="menuitem" onClick={menuPick(() => setNewFor(menu.project))}>New session…</button>
            <button type="button" role="menuitem" onClick={menuPick(() => void newTerminal(menu.project))}>New terminal</button>
            <button type="button" role="menuitem" onClick={menuPick(() => useIdeStore.getState().setNewTaskFor(menu.project.id))}>New Task…</button>
            <button type="button" role="menuitem" onClick={menuPick(() => setEditProject(menu.project))}>{menu.project.id === HOME_ID ? 'Colour and badge…' : 'Edit project…'}</button>
            {!menu.project.parentProjectId && menu.project.id !== HOME_ID && !menu.project.groupId && (
              <button type="button" role="menuitem" onClick={menuPick(() => setGroupDialog({ addProjectId: menu.project.id }))}>Add to a new group…</button>
            )}
            <hr />
            {menu.project.id === HOME_ID ? null : menu.project.parentProjectId
              ? <button type="button" role="menuitem" data-danger="" onClick={menuPick(() => void removeWorktree(menu.project))}>Delete worktree…</button>
              : <>
                  <button type="button" role="menuitem" onClick={menuPick(() => setWorktreeFor(menu.project))}>New Worktree…</button>
                  <button type="button" role="menuitem" onClick={menuPick(() => setScriptsFor(menu.project))}>Setup and cleanup…</button>
                  <button type="button" role="menuitem" onClick={menuPick(() => void ideRequest('ide_worktrees_sync', { projectId: menu.project.id }).catch((e) => setError((e as Error).message)))}>Sync worktrees</button>
                  <hr />
                  <button type="button" role="menuitem" data-danger="" onClick={menuPick(() => {
                    const p = menu.project
                    if (window.confirm(`Remove “${p.name}” from Yuri IDE?\n\nIts sessions stop and leave the sidebar. The folder and its files are not touched.`)) void ideRequest('ide_projects_remove', { id: p.id }).catch((e) => setError((e as Error).message))
                  })}>Remove project…</button>
                </>}
          </div>
        </div>
      )}
      {groupMenu && (
        <div className="ide-dialog-backdrop ide-menu-backdrop" onMouseDown={() => setGroupMenu(null)}>
          <div className="ide-menu" role="menu" style={{ left: groupMenu.x, top: groupMenu.y }} onMouseDown={(e) => e.stopPropagation()}>
            <button type="button" role="menuitem" onClick={() => { setGroupDialog({ group: groupMenu.group }); setGroupMenu(null) }}>Rename or recolour…</button>
            <hr />
            <button type="button" role="menuitem" data-danger="" onClick={() => {
              const g = groupMenu.group; setGroupMenu(null)
              if (window.confirm(`Delete the group “${g.name}”?\n\nIts projects stay, ungrouped.`)) void ideRequest('ide_groups_remove', { id: g.id }).catch((e) => setError((e as Error).message))
            }}>Delete group…</button>
          </div>
        </div>
      )}
      {editProject && <EditProjectDialog project={editProject} onClose={() => setEditProject(null)} />}
      {groupDialog && <GroupDialog {...groupDialog} onClose={() => setGroupDialog(null)} />}
      {worktreeFor && <CreateWorktreeDialog project={worktreeFor} onClose={() => setWorktreeFor(null)} onCreated={worktreeMade} />}
      {scriptsFor && <ProjectScriptsDialog project={scriptsFor} onClose={() => setScriptsFor(null)} />}
      {newFor && <NewSessionDialog project={newFor} onClose={() => setNewFor(null)} onCreated={(s) => { setNewFor(null); setActive(s.id) }} />}
    </div>
  )
}

function SessionRow({ session, ring, depth, active, onOpen, renaming, onRename, onMenu, dnd }: {
  session: IdeSession; ring: Ring; depth: number; active: boolean; onOpen(): void; renaming: boolean; onRename(name: string | null): void; onMenu(e: React.MouseEvent): void
  dnd?: Record<string, unknown>
}) {
  if (renaming) return (
    <form className="ide-session" style={depth ? { paddingLeft: 12 + depth * 14 } : undefined} onSubmit={(e) => { e.preventDefault(); onRename(new FormData(e.currentTarget).get('name') as string) }}>
      <input name="name" className="ide-rename" defaultValue={session.name} autoFocus aria-label="Session name" onBlur={(e) => onRename(e.currentTarget.value)} onKeyDown={(e) => { if (e.key === 'Escape') onRename(null) }} />
    </form>
  )
  return (
    <button type="button" className="ide-session" data-active={active ? '' : undefined} onClick={onOpen} onContextMenu={onMenu} {...dnd} style={depth ? { paddingLeft: 12 + depth * 14 } : undefined}
      title={`${AGENT_LABEL[session.adapterId]} · ${session.view}${session.createdBy === 'agent' ? ' · started by an agent' : ''}`}>
      <span className="ide-ring" data-ring={ring} aria-label={ring} />
      <span className="ide-session-name">{session.pinned ? '★ ' : ''}{session.name}</span>
      <span className="ide-session-agent">{AGENT_LABEL[session.adapterId]}</span>
    </button>
  )
}

/** A project's team tasks: click opens the task tab; right-click offers pause, resume, cancel and delete. */
function TaskRows({ tasks, onError }: { tasks: SidebarTask[]; onError(e: string): void }) {
  const [menu, setMenu] = useState<{ x: number; y: number; t: SidebarTask } | null>(null)
  if (!tasks.length) return null
  const run = (type: string, taskId: string) => void ideRequest(type, { taskId }).catch((e) => onError((e as Error).message))
  const ask = (msg: string, fn: () => void) => () => { setMenu(null); if (window.confirm(msg)) fn() }
  return (
    <>
      {tasks.map((row) => {
        const { task, count, waiting } = row
        const ended = taskEnded(task)
        return (
          <button key={task.id} type="button" className="ide-task-row" data-waiting={waiting ? '' : undefined} data-ended={ended ? '' : undefined}
            onClick={() => useIdeWorkspace.getState().open({ kind: 'task', taskId: task.id })}
            onContextMenu={(e) => { e.preventDefault(); setMenu({ x: e.clientX, y: e.clientY, t: row }) }}
            title={waiting ? `${task.title} — waiting on your approval` : `${task.title} — ${TASK_STATUS_COPY[task.status].label}`}>
            <span className="ide-task-row-mark" aria-hidden>⧉</span>
            <span className="ide-session-name">{task.title}</span>
            {!ended && <span className="ide-task-row-count">{count}</span>}
            <span className="ide-task-row-dot" data-status={task.status} />
          </button>
        )
      })}
      {menu && (
        <div className="ide-dialog-backdrop ide-menu-backdrop" onMouseDown={() => setMenu(null)}>
          <div className="ide-menu" role="menu" style={{ left: menu.x, top: menu.y }} onMouseDown={(e) => e.stopPropagation()}>
            <button type="button" role="menuitem" onClick={() => { setMenu(null); useIdeWorkspace.getState().open({ kind: 'task', taskId: menu.t.task.id }) }}>Open task</button>
            {menu.t.task.status === 'running' && <button type="button" role="menuitem" onClick={ask(`Pause “${menu.t.task.title}”?\n\nEvery member is interrupted where it stands. Their sessions stay open and you can resume whenever.`, () => run('ide_tasks_pause', menu.t.task.id))}>Pause task</button>}
            {menu.t.task.status === 'paused' && <button type="button" role="menuitem" onClick={() => { setMenu(null); run('ide_tasks_resume', menu.t.task.id) }}>Resume task</button>}
            <hr />
            {!taskEnded(menu.t.task) && <button type="button" role="menuitem" data-danger="" onClick={ask(`Cancel “${menu.t.task.title}”?\n\nEvery member is released and their sessions are closed. Work already written to disk is kept.`, () => run('ide_tasks_cancel', menu.t.task.id))}>Cancel task</button>}
            <button type="button" role="menuitem" data-danger="" onClick={ask(`Delete “${menu.t.task.title}”?\n\n${taskEnded(menu.t.task) ? 'Removes the task and its team. The coordination log is kept on disk.' : 'This task is still running. It will be cancelled first, then removed.'}`, () => run('ide_tasks_delete', menu.t.task.id))}>Delete task</button>
          </div>
        </div>
      )}
    </>
  )
}

function NewSessionDialog({ project, onClose, onCreated }: { project: IdeProject; onClose(): void; onCreated(s: IdeSession): void }) {
  const opencodeAvailable = useIdeStore((s) => s.opencodeAvailable)
  const defaultView = useIdeStore((s) => s.state?.settings.defaultView ?? 'chat')
  const [agent, setAgent] = useState<IdeAdapterId>('claude')
  const [view, setView] = useState<IdeView>(defaultView)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Another live session already works in this folder: offer a fresh worktree so their changes don't mix.
  const liveHere = useIdeStore((s) => (s.state ? liveSessionsIn(s.state, s.exited, project.path).length : 0))
  const takenNames = useIdeStore((s) => s.state?.projects.filter((p) => p.parentProjectId === project.id).map((p) => p.worktreeBranch ?? p.name).join('\n') ?? '')
  const [useWorktree, setUseWorktree] = useState(false)
  const [wtName, setWtName] = useState(() => worktreeName(name || `${project.name}-work`, takenNames.split('\n')))

  const create = async () => {
    setBusy(true); setError(null)
    try {
      let projectId = project.id
      if (useWorktree) projectId = (await createWorktree(project.id, { branch: wtName.trim(), newBranch: true })).project.id
      const s = await ideRequest<IdeSession>('ide_sessions_create', { projectId, adapterId: agent, view: agent === 'plain' ? 'terminal' : view, name })
      onCreated(s)
    } catch (e) { setError((e as Error).message) } finally { setBusy(false) }
  }

  return (
    <div className="ide-dialog-backdrop" onMouseDown={onClose}>
      <form className="ide-dialog" onMouseDown={(e) => e.stopPropagation()} onSubmit={(e) => { e.preventDefault(); void create() }}>
        <h3>New session in {project.name}</h3>
        <fieldset className="ide-choice">
          <legend>Agent</legend>
          {(['claude', 'opencode', 'plain'] as IdeAdapterId[]).map((a) => (
            <label key={a} data-disabled={a === 'opencode' && !opencodeAvailable ? '' : undefined}>
              <input type="radio" name="agent" checked={agent === a} disabled={a === 'opencode' && !opencodeAvailable} onChange={() => setAgent(a)} />
              {AGENT_LABEL[a]}
              {a === 'opencode' && !opencodeAvailable && <span className="ide-hint">Start opencode (`opencode serve --service`) to use it here</span>}
            </label>
          ))}
        </fieldset>
        {agent !== 'plain' && (
          <fieldset className="ide-choice">
            <legend>View</legend>
            {(['chat', 'terminal'] as IdeView[]).map((v) => (
              <label key={v}><input type="radio" name="view" checked={view === v} onChange={() => setView(v)} />{v === 'chat' ? 'Chat' : 'Terminal'}</label>
            ))}
          </fieldset>
        )}
        <label className="ide-field">Name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="Optional" /></label>
        {liveHere > 0 && (
          <div className="ide-shared" role="status">
            {liveHere === 1 ? 'A live session already works in this folder.' : `${liveHere} live sessions already work in this folder.`} Their changes will mix with this one's.
          </div>
        )}
        {(liveHere > 0 || useWorktree) && !project.parentProjectId && (
          <fieldset className="ide-choice">
            <legend>Where</legend>
            <label><input type="radio" name="where" checked={!useWorktree} onChange={() => setUseWorktree(false)} />This folder</label>
            <label><input type="radio" name="where" checked={useWorktree} onChange={() => setUseWorktree(true)} />New worktree</label>
            {useWorktree && <label className="ide-field">Branch and folder<input value={wtName} onChange={(e) => setWtName(e.target.value)} aria-label="Worktree name" /></label>}
          </fieldset>
        )}
        {error && <div className="ide-error" role="alert">{error}</div>}
        <div className="ide-dialog-actions">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn" disabled={busy}>{busy ? 'Starting…' : 'Start'}</button>
        </div>
      </form>
    </div>
  )
}
