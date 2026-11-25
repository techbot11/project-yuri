import { useState } from 'react'
import { useIdeStore } from '../../stores/ide'
import { useIdeWorkspace } from '../../stores/ideWorkspace'
import FilesView from './FilesView'
import { ideRequest } from '../../lib/ide-messages'
import { ideNative, sidebarModel, type Ring } from '../../lib/ide-sidebar'
import { liveSessionsIn, worktreeName } from '../../lib/ide-git'
import { CreateWorktreeDialog, ProjectScriptsDialog, createWorktree, deleteWorktree, type WorktreeCreated } from './WorktreeDialogs'
import type { IdeAdapterId, IdeProject, IdeSession, IdeTerminal, IdeView } from '../../lib/ide-types'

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
  const [menu, setMenu] = useState<{ x: number; y: number; project: IdeProject } | null>(null)
  const [worktreeFor, setWorktreeFor] = useState<IdeProject | null>(null)
  const [scriptsFor, setScriptsFor] = useState<IdeProject | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const addProject = async () => {
    setError(null)
    const path = await ideNative().pickFolder?.()
    if (!path) return
    try { await ideRequest('ide_projects_add', { path }) } catch (e) { setError((e as Error).message) }
  }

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
          <button type="button" className="ide-icon-btn" onClick={addProject} title="Add a project folder" aria-label="Add project">+</button>
        </span>
      </div>
      {error && <div className="ide-error" role="alert">{error}</div>}
      {notice && <div className="ide-notice" role="status">{notice}</div>}
      {groups.length === 0 && <div className="ide-empty">Add a project folder to start a session.</div>}
      {groups.map((g) => (
        <section key={g.group?.id ?? 'ungrouped'} className="ide-group">
          {g.group && <div className="ide-group-name" data-gradient={g.group.gradient}>{g.group.name}</div>}
          {g.projects.map(({ project, sessions, worktrees }) => (
            <div key={project.id} className="ide-project">
              <div className="ide-project-row" onContextMenu={(e) => openMenu(e, project)}>
                <span className="ide-project-dot" style={{ background: project.color }} />
                <span className="ide-project-name" title={project.path}>{project.name}</span>
                <button type="button" className="ide-icon-btn" onClick={(e) => openMenu(e, project)} title="Project actions" aria-label={`Actions for ${project.name}`}>⋯</button>
                <button type="button" className="ide-icon-btn" onClick={() => setNewFor(project)} title="New session" aria-label={`New session in ${project.name}`}>+</button>
              </div>
              {sessions.map(({ session, ring }) => (
                <SessionRow key={session.id} session={session} ring={ring} active={session.id === activeId} onOpen={() => setActive(session.id)} />
              ))}
              {worktrees.map((w) => (
                <div key={w.project.id} className="ide-worktree">
                  <div className="ide-project-row ide-worktree-row" onContextMenu={(e) => openMenu(e, w.project)}>
                    <span className="ide-worktree-mark" aria-hidden>⎇</span>
                    <span className="ide-project-name" title={w.project.path}>{w.project.worktreeBranch ?? w.project.name}</span>
                    <button type="button" className="ide-icon-btn" onClick={(e) => openMenu(e, w.project)} title="Worktree actions" aria-label={`Actions for ${w.project.name}`}>⋯</button>
                    <button type="button" className="ide-icon-btn" onClick={() => setNewFor(w.project)} title="New session in this worktree" aria-label={`New session in ${w.project.name}`}>+</button>
                  </div>
                  {w.sessions.map(({ session, ring }) => (
                    <SessionRow key={session.id} session={session} ring={ring} active={session.id === activeId} onOpen={() => setActive(session.id)} />
                  ))}
                </div>
              ))}
            </div>
          ))}
        </section>
      ))}
      {menu && (
        <div className="ide-dialog-backdrop ide-menu-backdrop" onMouseDown={() => setMenu(null)}>
          <div className="ide-menu" role="menu" style={{ left: menu.x, top: menu.y }} onMouseDown={(e) => e.stopPropagation()}>
            <button type="button" role="menuitem" onClick={menuPick(() => setNewFor(menu.project))}>New session…</button>
            <button type="button" role="menuitem" onClick={menuPick(() => void newTerminal(menu.project))}>New terminal</button>
            <hr />
            {menu.project.parentProjectId
              ? <button type="button" role="menuitem" data-danger="" onClick={menuPick(() => void removeWorktree(menu.project))}>Delete worktree…</button>
              : <>
                  <button type="button" role="menuitem" onClick={menuPick(() => setWorktreeFor(menu.project))}>New Worktree…</button>
                  <button type="button" role="menuitem" onClick={menuPick(() => setScriptsFor(menu.project))}>Setup and cleanup…</button>
                  <button type="button" role="menuitem" onClick={menuPick(() => void ideRequest('ide_worktrees_sync', { projectId: menu.project.id }).catch((e) => setError((e as Error).message)))}>Sync worktrees</button>
                </>}
          </div>
        </div>
      )}
      {worktreeFor && <CreateWorktreeDialog project={worktreeFor} onClose={() => setWorktreeFor(null)} onCreated={worktreeMade} />}
      {scriptsFor && <ProjectScriptsDialog project={scriptsFor} onClose={() => setScriptsFor(null)} />}
      {newFor && <NewSessionDialog project={newFor} onClose={() => setNewFor(null)} onCreated={(s) => { setNewFor(null); setActive(s.id) }} />}
    </div>
  )
}

function SessionRow({ session, ring, active, onOpen }: { session: IdeSession; ring: Ring; active: boolean; onOpen(): void }) {
  return (
    <button type="button" className="ide-session" data-active={active ? '' : undefined} onClick={onOpen} title={`${AGENT_LABEL[session.adapterId]} · ${session.view}`}>
      <span className="ide-ring" data-ring={ring} aria-label={ring} />
      <span className="ide-session-name">{session.pinned ? '★ ' : ''}{session.name}</span>
      <span className="ide-session-agent">{AGENT_LABEL[session.adapterId]}</span>
    </button>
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
