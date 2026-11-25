import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react'
import { useModeStore } from '../../stores/mode'
import { useIdeStore } from '../../stores/ide'
import { useAudioStore } from '../../stores/audio'
import type { DisplayState } from '../../stores/connection'
import { setMicMutedShared } from '../../lib/mute'
import { avatarCalm } from '../../lib/ide-avatar'
import Avatar from '../shell/Avatar'
import Sidebar from './Sidebar'
import QuickOpen from './QuickOpen'
import Palette from './Palette'
import type { PaletteCommand } from '../../lib/ide-palette'
import GitPanel from './GitPanel'
import { RunScriptPalette, TerminalDock } from './TerminalPanel'
import { useFocusProjectId } from './FilesView'
import { useIdeWorkspace, workspaceTabs } from '../../stores/ideWorkspace'
import { NewTaskDialog, RoleLibrary } from './team/NewTaskDialog'
import ShortcutsDialog from './extras/ShortcutsDialog'
import SettingsDialog from './extras/SettingsDialog'
import { IDE_HOTKEYS, digitOf, matchHotkey, resolveHotkeys } from '../../lib/ide-hotkeys'
import { anyWorking, badgeCount, notifyFor } from '../../lib/ide-notify'
import { ideNative, sidebarModel } from '../../lib/ide-sidebar'
import { ideRequest } from '../../lib/ide-messages'
import type { IdeSessionStatus } from '../../lib/ide-types'
import HistoryDialog from './extras/HistoryDialog'
import UsageDialog from './extras/UsageDialog'
import ExtensionsDialog from './extras/ExtensionsDialog'

interface IdeShellProps {
  displayState: DisplayState
  onToggleConnection: () => void
  onSendText: (text: string) => void
  /** The regions later tasks fill in; empty placeholders until then. */
  sidebar?: ReactNode
  main?: ReactNode
  panel?: ReactNode
}

// Monaco and dockview load with the IDE only, never with Yuri's own shell.
const Workspace = lazy(() => import('./Workspace'))

/** Yuri IDE: the whole window. Yuri herself is the small avatar in the bottom-right corner. */
export default function IdeShell({ displayState, onToggleConnection, onSendText, sidebar, main, panel }: IdeShellProps) {
  const setMode = useModeStore((s) => s.setMode)
  const activeId = useIdeStore((s) => s.activeSessionId)
  const session = useIdeStore((s) => s.state?.sessions.find((x) => x.id === activeId) ?? null)
  const workingCount = useIdeStore((s) => Object.values(s.status).filter((x) => x.working).length)
  const needs = useIdeStore((s) => s.approvals.length)
  const focusProjectId = useFocusProjectId()
  const [quickOpen, setQuickOpen] = useState<string | null>(null)
  const [palette, setPalette] = useState<'commands' | 'projects' | 'sessions' | null>(null)
  // The current shortcut actions, so the palette runs exactly what the keys do.
  const actionsRef = useRef<Record<string, (e: KeyboardEvent) => void>>({})
  const [scripts, setScripts] = useState(false)
  const dock = useIdeWorkspace((s) => s.terminalDock)
  const setDock = useIdeWorkspace((s) => s.setTerminalDock)
  const [dialog, setDialog] = useState<'history' | 'usage' | 'extensions' | 'settings' | 'shortcuts' | 'roles' | null>(null)
  const [layout, setLayout] = useState<{ zen: boolean; left: boolean; right: boolean }>(() => {
    try { return { zen: false, left: true, right: true, ...JSON.parse(localStorage.getItem('yuri_ide_layout_chrome') ?? '{}') } } catch { return { zen: false, left: true, right: true } }
  })
  const setLayoutSaved = (next: typeof layout) => { setLayout(next); try { localStorage.setItem('yuri_ide_layout_chrome', JSON.stringify(next)) } catch { /* storage off */ } }
  useIdeChrome()
  const [moreOpen, setMoreOpen] = useState(false)
  const newTaskFor = useIdeStore((s) => s.newTaskFor)
  const setNewTaskFor = useIdeStore((s) => s.setNewTaskFor)

  // Every IDE shortcut (lib/ide-hotkeys.ts; the user's overrides from settings). ⌘⇧Y belongs to the Dashboard.
  const hotkeyOverrides = useIdeStore((s) => s.state?.settings.hotkeys)
  useEffect(() => {
    const { bindings } = resolveHotkeys(hotkeyOverrides ?? {})
    const ws = () => useIdeWorkspace.getState()
    const st = () => useIdeStore.getState()
    const zoomBy = (d: number | null) => {
      const z = d === null ? 1 : Math.min(2, Math.max(0.5, Math.round(((st().state?.settings.zoom ?? 1) + d) * 10) / 10))
      void ideRequest('ide_settings_update', { patch: { zoom: z } }).catch(() => {})
    }
    const orderedSessions = () => {
      const s = st()
      return s.state ? sidebarModel(s.state, s.status, s.approvals).flatMap((g) => g.projects.flatMap((p) => [...p.sessions, ...p.worktrees.flatMap((w) => w.sessions)])).map((x) => x.session) : []
    }
    const roots = () => (st().state?.projects ?? []).filter((p) => !p.parentProjectId).sort((a, b) => a.order - b.order)
    const focusProject = (id: string | undefined) => { if (id) void ideRequest('ide_settings_update', { patch: { activeProjectId: id } }).catch(() => {}) }
    const actions: Record<string, (e: KeyboardEvent) => void> = {
      projectByIndex: (e) => { const n = digitOf(e); focusProject(n ? roots()[n - 1]?.id : undefined) },
      sessionByIndex: (e) => { const n = digitOf(e); const s = n ? orderedSessions()[n - 1] : undefined; if (s) { st().setActiveSession(s.id); ws().open({ kind: 'session', sessionId: s.id }) } },
      nextTab: () => workspaceTabs.next(),
      prevTab: () => workspaceTabs.prev(),
      nextProject: () => { const r = roots(); const i = r.findIndex((p) => p.id === focusProjectId); focusProject(r[(i + 1) % Math.max(1, r.length)]?.id) },
      prevProject: () => { const r = roots(); const i = r.findIndex((p) => p.id === focusProjectId); focusProject(r[(i - 1 + r.length) % Math.max(1, r.length)]?.id) },
      newSession: () => { if (focusProjectId) window.dispatchEvent(new CustomEvent('yuri-ide-new-session', { detail: focusProjectId })) },
      newTask: () => { if (focusProjectId) st().setNewTaskFor(focusProjectId) },
      newTerminal: () => { if (focusProjectId) void ideRequest<{ id: string }>('ide_terminals_create', { projectId: focusProjectId }).then((t) => ws().showTerminal(focusProjectId, t.id)).catch(() => {}) },
      toggleTerminal: () => ws().setTerminalDock(!ws().terminalDock),
      closeTab: () => workspaceTabs.close(),
      archiveSession: () => { const id = st().activeSessionId; if (id) void ideRequest('ide_sessions_archive', { id }).catch(() => {}) },
      pinSession: () => { const s = st().state?.sessions.find((x) => x.id === st().activeSessionId); if (s) void ideRequest('ide_sessions_set_pinned', { id: s.id, pinned: !s.pinned }).catch(() => {}) },
      runScript: () => setScripts(true),
      quickOpen: () => { if (focusProjectId) setQuickOpen(focusProjectId) },
      searchFiles: () => ws().focusSearch(),
      zenMode: () => setLayoutSaved({ ...layout, zen: !layout.zen }),
      toggleLeftSidebar: () => setLayoutSaved({ ...layout, left: !layout.left }),
      toggleRightSidebar: () => setLayoutSaved({ ...layout, right: !layout.right }),
      zoomIn: () => zoomBy(0.1),
      zoomOut: () => zoomBy(-0.1),
      zoomReset: () => zoomBy(null),
      shortcuts: () => setDialog('shortcuts'),
      settings: () => setDialog('settings'),
      history: () => setDialog('history'),
      commandPalette: () => setPalette('commands'),
      projectPicker: () => setPalette('projects'),
      sessionPicker: () => setPalette('sessions'),
    }
    actionsRef.current = actions
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return
      for (const [id, run] of Object.entries(actions)) {
        const b = bindings[id]
        if (b && matchHotkey(e, b)) { e.preventDefault(); e.stopPropagation(); run(e); return }
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [focusProjectId, hotkeyOverrides, layout])   // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="ide" data-zen={layout.zen ? '' : undefined} data-left-hidden={!layout.left ? '' : undefined} data-right-hidden={!layout.right ? '' : undefined}>
      <header className="ide-titlebar">
        <span className="ide-title">Yuri IDE{session ? <span className="ide-title-session"> · {session.name}</span> : null}</span>
        <button type="button" className="ide-back" onClick={() => focusProjectId && setNewTaskFor(focusProjectId)} disabled={!focusProjectId} title="Start a team of agents on one piece of work">New Task…</button>
        <button type="button" className="ide-back" onClick={() => setScripts(true)} title="Run a project script in a terminal">Run Script…</button>
        <span className="ide-task-menu-wrap">
          <button type="button" className="ide-back" aria-expanded={moreOpen} onClick={() => setMoreOpen((v) => !v)}>More ▾</button>
          {moreOpen && (
            <div className="ide-menu ide-task-menu" role="menu" onMouseLeave={() => setMoreOpen(false)}>
              <button type="button" role="menuitem" onClick={() => { setMoreOpen(false); setDialog('history') }}>History…</button>
              <button type="button" role="menuitem" onClick={() => { setMoreOpen(false); useIdeWorkspace.getState().open({ kind: 'plans' }) }}>Plans</button>
              <button type="button" role="menuitem" onClick={() => { setMoreOpen(false); setDialog('usage') }}>Usage…</button>
              <button type="button" role="menuitem" onClick={() => { setMoreOpen(false); setDialog('extensions') }}>Extensions…</button>
              <hr />
              <button type="button" role="menuitem" onClick={() => { setMoreOpen(false); setLayoutSaved({ ...layout, zen: !layout.zen }) }}>{layout.zen ? 'Leave zen mode' : 'Zen mode'}</button>
              <button type="button" role="menuitem" onClick={() => { setMoreOpen(false); setDialog('shortcuts') }}>Keyboard shortcuts</button>
              <button type="button" role="menuitem" onClick={() => { setMoreOpen(false); setDialog('settings') }}>Settings…</button>
            </div>
          )}
        </span>
        <button type="button" className="ide-back" onClick={() => setMode('yuri')} title="Back to Yuri (⌘⇧Y)">Yuri</button>
      </header>
      <div className="ide-body">
        <aside className="ide-sidebar">{sidebar ?? <Sidebar />}</aside>
        <main className="ide-main" data-dock={dock ? '' : undefined}>
          <div className="ide-main-work">{main ?? <Suspense fallback={<div className="ide-empty">Opening the editor…</div>}><Workspace /></Suspense>}</div>
          {dock && <div className="ide-main-dock"><TerminalDock projectId={focusProjectId} /></div>}
        </main>
        <aside className="ide-panel">{panel ?? <GitPanel />}</aside>
      </div>
      <footer className="ide-statusbar">
        <span>{workingCount ? `${workingCount} working` : 'Idle'}</span>
        <button type="button" className="ide-status-btn" onClick={() => setDock(!dock)} aria-pressed={dock} title="Toggle terminal panel (⌃`)">Terminals</button>
        {needs ? <span className="ide-status-needs">{needs} waiting on you</span> : null}
      </footer>
      {palette && (
        <Palette mode={palette} focusProjectId={focusProjectId} onClose={() => setPalette(null)}
          commands={paletteCommands(actionsRef.current, resolveHotkeys(hotkeyOverrides ?? {}).bindings, {
            plans: () => useIdeWorkspace.getState().open({ kind: 'plans' }), usage: () => setDialog('usage'), extensions: () => setDialog('extensions'),
            roles: () => setDialog('roles'), addProject: () => window.dispatchEvent(new Event('yuri-ide-add-project')),
            newGroup: () => window.dispatchEvent(new Event('yuri-ide-new-group')), backToYuri: () => setMode('yuri'),
          })}
          onProject={(p) => void ideRequest('ide_settings_update', { patch: { activeProjectId: p.id } }).catch(() => {})}
          onSession={(s) => { useIdeStore.getState().setActiveSession(s.id); useIdeWorkspace.getState().open({ kind: 'session', sessionId: s.id }) }} />
      )}
      {quickOpen && <QuickOpen projectId={quickOpen} onClose={() => setQuickOpen(null)} />}
      {scripts && <RunScriptPalette projectId={focusProjectId} onClose={() => setScripts(false)} />}
      {newTaskFor && <NewTaskDialog projectId={newTaskFor} onClose={() => setNewTaskFor(null)} />}
      {dialog === 'history' && <HistoryDialog projectId={focusProjectId} onClose={() => setDialog(null)} />}
      {dialog === 'usage' && <UsageDialog onClose={() => setDialog(null)} />}
      {dialog === 'extensions' && <ExtensionsDialog projectId={focusProjectId} onClose={() => setDialog(null)} />}
      {dialog === 'shortcuts' && <ShortcutsDialog onClose={() => setDialog(null)} />}
      {dialog === 'roles' && <RoleLibrary onClose={() => setDialog(null)} />}
      {dialog === 'settings' && <SettingsDialog onClose={() => setDialog(null)} onShortcuts={() => setDialog('shortcuts')} onRoles={() => setDialog('roles')} />}
      <IdeAvatar displayState={displayState} working={workingCount > 0} needsYou={needs > 0} onToggleConnection={onToggleConnection} onSendText={onSendText} />
    </div>
  )
}

/**
 * The OS side of the IDE while it is on screen: window zoom, keeping the Mac awake while sessions work, the Dock
 * badge, and desktop notifications when a session finishes or needs the user (not for the one in view).
 */
function useIdeChrome(): void {
  const zoom = useIdeStore((s) => s.state?.settings.zoom ?? 1)
  const settings = useIdeStore((s) => s.state?.settings)
  const status = useIdeStore((s) => s.status)
  const approvals = useIdeStore((s) => s.approvals)
  const state = useIdeStore((s) => s.state)
  const prev = useRef<Record<string, IdeSessionStatus>>({})
  const seenApprovals = useRef(new Set<string>())

  useEffect(() => { ideNative().zoom?.(zoom); return () => ideNative().zoom?.(1) }, [zoom])
  const working = anyWorking(status) && settings?.keepAwake !== false
  useEffect(() => { ideNative().keepAwake?.(working) }, [working])
  useEffect(() => () => ideNative().keepAwake?.(false), [])
  const badge = badgeCount(state, status, approvals.map((a) => a.sessionId))
  useEffect(() => { ideNative().badge?.(badge); return () => ideNative().badge?.(0) }, [badge])

  useEffect(() => {
    const s = useIdeStore.getState()
    const name = (id: string) => s.state?.sessions.find((x) => x.id === id)?.name ?? 'A session'
    const focused = document.hasFocus()
    for (const id of new Set([...Object.keys(prev.current), ...Object.keys(status)])) {
      const kind = notifyFor(prev.current[id], status[id], { focused, viewing: s.activeSessionId === id })
      if (kind === 'done' && settings?.notifyDone !== false) ideNative().notify?.(name(id), 'Finished its turn.')
      if (kind === 'needs-you' && settings?.notifyNeedsYou !== false) ideNative().notify?.(name(id), 'Needs you.')
    }
    prev.current = status
  }, [status])   // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const s = useIdeStore.getState()
    for (const a of approvals) {
      if (seenApprovals.current.has(a.id)) continue
      seenApprovals.current.add(a.id)
      if (settings?.notifyNeedsYou === false || (document.hasFocus() && s.activeSessionId === a.sessionId)) continue
      ideNative().notify?.(s.state?.sessions.find((x) => x.id === a.sessionId)?.name ?? 'Yuri IDE', `Asks: ${a.title}`.slice(0, 200))
    }
  }, [approvals])   // eslint-disable-line react-hooks/exhaustive-deps
}

function IdeAvatar({ displayState, working, needsYou, onToggleConnection, onSendText }: {
  displayState: DisplayState; working: boolean; needsYou: boolean; onToggleConnection: () => void; onSendText: (t: string) => void
}) {
  const [open, setOpen] = useState(false)
  const calm = avatarCalm({ listening: displayState === 'listening' || displayState === 'watching', speaking: displayState === 'speaking', working, needsYou })
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false) }
    const onDown = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false) }
    window.addEventListener('keydown', onKey)
    window.addEventListener('mousedown', onDown)
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener('mousedown', onDown) }
  }, [open])

  return (
    <div className="ide-avatar-wrap" ref={ref}>
      {open && <YuriPanel displayState={displayState} onToggleConnection={onToggleConnection} onSendText={onSendText} />}
      <button type="button" className="ide-avatar" data-calm={calm ? '' : undefined} data-needs={needsYou ? '' : undefined}
        onClick={() => setOpen((o) => !o)} aria-label="Talk to Yuri" aria-expanded={open}>
        <Avatar mode="mini" />
      </button>
    </div>
  )
}

function YuriPanel({ displayState, onToggleConnection, onSendText }: { displayState: DisplayState; onToggleConnection: () => void; onSendText: (t: string) => void }) {
  const muted = useAudioStore((s) => s.micMuted)
  const [text, setText] = useState('')
  const connected = displayState !== 'disconnected'
  const send = () => { const t = text.trim(); if (!t) return; onSendText(t); setText('') }
  return (
    <div className="ide-yuri-panel" role="dialog" aria-label="Yuri">
      <div className="ide-yuri-row">
        <button type="button" className="btn" onClick={onToggleConnection}>{connected ? 'Disconnect' : 'Connect'}</button>
        <button type="button" className="btn" disabled={!connected} onClick={() => setMicMutedShared(!muted)}>{muted ? 'Unmute' : 'Mute'}</button>
        <span className="ide-yuri-state">{displayState}</span>
      </div>
      <form className="ide-yuri-compose" onSubmit={(e) => { e.preventDefault(); send() }}>
        <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Type to Yuri…" aria-label="Message Yuri" />
        <button type="submit" className="btn" disabled={!text.trim()}>Send</button>
      </form>
    </div>
  )
}

/** Every shortcut action (except the 1–9 ones) plus the views that only have a menu entry. */
function paletteCommands(actions: Record<string, (e: KeyboardEvent) => void>, bindings: Record<string, string>, extra: Record<string, () => void>): PaletteCommand[] {
  const skip = new Set(['projectByIndex', 'sessionByIndex', 'commandPalette'])
  const fromKeys: PaletteCommand[] = IDE_HOTKEYS.filter((h) => !skip.has(h.id) && actions[h.id]).map((h) => ({
    id: h.id, label: h.label, group: h.group, ...(bindings[h.id] ? { hotkey: bindings[h.id] } : {}), run: () => actions[h.id]!(new KeyboardEvent('keydown')),
  }))
  const more: PaletteCommand[] = [
    { id: 'plans', label: 'Plans', group: 'App', keywords: ['agent plans'], run: extra.plans! },
    { id: 'usage', label: 'Usage and plan limits', group: 'App', keywords: ['tokens', 'cost', 'limits'], run: extra.usage! },
    { id: 'extensions', label: 'Extensions', group: 'App', keywords: ['skills', 'plugins', 'mcp', 'marketplace'], run: extra.extensions! },
    { id: 'roles', label: 'Team roles', group: 'Sessions', keywords: ['role library', 'team'], run: extra.roles! },
    { id: 'addProject', label: 'Add project folder…', group: 'Projects', run: extra.addProject! },
    { id: 'newGroup', label: 'New group…', group: 'Projects', run: extra.newGroup! },
    { id: 'backToYuri', label: 'Back to Yuri', group: 'App', ...(bindings.backToYuri ? { hotkey: bindings.backToYuri } : {}), run: extra.backToYuri! },
  ]
  return [...fromKeys.filter((c) => c.id !== 'backToYuri'), ...more]
}
