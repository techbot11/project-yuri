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
import GitPanel from './GitPanel'
import { RunScriptPalette, TerminalDock } from './TerminalPanel'
import { useFocusProjectId } from './FilesView'
import { useIdeWorkspace } from '../../stores/ideWorkspace'
import { NewTaskDialog } from './team/NewTaskDialog'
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
  const [scripts, setScripts] = useState(false)
  const dock = useIdeWorkspace((s) => s.terminalDock)
  const setDock = useIdeWorkspace((s) => s.setTerminalDock)
  const [dialog, setDialog] = useState<'history' | 'usage' | 'extensions' | null>(null)
  const [moreOpen, setMoreOpen] = useState(false)
  const newTaskFor = useIdeStore((s) => s.newTaskFor)
  const setNewTaskFor = useIdeStore((s) => s.setNewTaskFor)

  // ⌘P quick open, ⌘⇧F search in files (the reference's keys); ⌃` toggles the terminal panel.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && !e.metaKey && e.key === '`') { e.preventDefault(); useIdeWorkspace.getState().setTerminalDock(!useIdeWorkspace.getState().terminalDock); return }
      if (!e.metaKey || e.altKey || e.ctrlKey) return
      const k = e.key.toLowerCase()
      if (k === 'p' && !e.shiftKey && focusProjectId) { e.preventDefault(); setQuickOpen(focusProjectId) }
      else if (k === 'f' && e.shiftKey) { e.preventDefault(); useIdeWorkspace.getState().focusSearch() }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [focusProjectId])

  return (
    <div className="ide">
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
      {quickOpen && <QuickOpen projectId={quickOpen} onClose={() => setQuickOpen(null)} />}
      {scripts && <RunScriptPalette projectId={focusProjectId} onClose={() => setScripts(false)} />}
      {newTaskFor && <NewTaskDialog projectId={newTaskFor} onClose={() => setNewTaskFor(null)} />}
      {dialog === 'history' && <HistoryDialog projectId={focusProjectId} onClose={() => setDialog(null)} />}
      {dialog === 'usage' && <UsageDialog onClose={() => setDialog(null)} />}
      {dialog === 'extensions' && <ExtensionsDialog projectId={focusProjectId} onClose={() => setDialog(null)} />}
      <IdeAvatar displayState={displayState} working={workingCount > 0} needsYou={needs > 0} onToggleConnection={onToggleConnection} onSendText={onSendText} />
    </div>
  )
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
