import { useEffect, useMemo, useState } from 'react'
import { useIdeStore } from '../../stores/ide'
import { useIdeWorkspace } from '../../stores/ideWorkspace'
import { ideRequest } from '../../lib/ide-messages'
import { filterScripts } from '../../lib/ide-git'
import type { IdeProjectScripts, IdeTerminal } from '../../lib/ide-types'
import TerminalView from './TerminalView'

/** Starts (or reattaches to) a plain terminal and draws it; a finished script offers to run again in place. */
export function TerminalTabPanel({ terminalId }: { terminalId: string }) {
  const terminal = useIdeStore((s) => s.state?.terminals.find((t) => t.id === terminalId) ?? null)
  const exitCode = useIdeStore((s) => (terminalId in s.exited ? s.exited[terminalId] : undefined))
  const [running, setRunning] = useState<boolean | null>(null)
  const [nonce, setNonce] = useState(0)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    setRunning(null)
    ideRequest<{ running: boolean }>('ide_terminals_open', { id: terminalId })
      .then((r) => { if (alive) setRunning(r.running) }, (e) => { if (alive) { setError((e as Error).message); setRunning(false) } })
    return () => { alive = false }
  }, [terminalId, nonce])

  if (!terminal) return <div className="ide-empty">Terminal removed.</div>
  const finished = exitCode !== undefined || running === false
  const rerun = async () => {
    setError(null)
    useIdeStore.setState((s) => { const exited = { ...s.exited }; delete exited[terminalId]; return { exited } })
    try { await ideRequest('ide_terminals_restart', { id: terminalId }); setNonce((n) => n + 1) } catch (e) { setError((e as Error).message) }
  }
  return (
    <div className="ide-term-pane">
      {(terminal.command || finished) && (
        <div className="ide-term-bar">
          {terminal.command && <code className="ide-term-cmd" title={terminal.command}>{terminal.command}</code>}
          <span className="ide-composer-spacer" />
          {finished && <span className="ide-term-exit">{exitCode === undefined ? 'Not running' : `Exited${exitCode === null ? '' : ` with code ${exitCode}`}`}</span>}
          {terminal.command
            ? <button type="button" className="ide-chip" onClick={() => void rerun()} title="Click to re-run in the same terminal">{finished ? 'Run again' : 'Restart'}</button>
            : finished && <button type="button" className="ide-chip" onClick={() => void rerun()}>New shell</button>}
        </div>
      )}
      {error && <div className="ide-error" role="alert">{error}</div>}
      {running !== null && <TerminalView key={nonce} sessionId={terminalId} />}
    </div>
  )
}

/** The bottom panel: the focused project's terminals in a rail (new, rename, delete) beside the selected one. */
export function TerminalDock({ projectId }: { projectId: string | null }) {
  const all = useIdeStore((s) => s.state?.terminals ?? NO_TERMINALS)
  const terminals = useMemo(() => all.filter((t) => t.projectId === projectId), [all, projectId])
  const exited = useIdeStore((s) => s.exited)
  const picked = useIdeWorkspace((s) => (projectId ? s.dockTerminal[projectId] : undefined))
  const show = useIdeWorkspace((s) => s.showTerminal)
  const open = useIdeWorkspace((s) => s.open)
  const [renaming, setRenaming] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [error, setError] = useState<string | null>(null)
  const current = terminals.find((t) => t.id === picked) ?? terminals[0] ?? null

  if (!projectId) return <div className="ide-empty">Open a project to use terminals.</div>
  const create = async () => {
    setError(null)
    try { const t = await ideRequest<IdeTerminal>('ide_terminals_create', { projectId }); show(projectId, t.id) } catch (e) { setError((e as Error).message) }
  }
  const remove = async (id: string) => { try { await ideRequest('ide_terminals_remove', { id }) } catch (e) { setError((e as Error).message) } }
  const commitRename = async () => {
    const id = renaming
    setRenaming(null)
    if (!id || !name.trim()) return
    try { await ideRequest('ide_terminals_rename', { id, name: name.trim() }) } catch (e) { setError((e as Error).message) }
  }
  return (
    <div className="ide-dock">
      <div className="ide-dock-rail">
        <div className="ide-side-head"><span>Terminals</span>
          <button type="button" className="ide-icon-btn" onClick={() => void create()} title="New terminal" aria-label="New terminal">+</button>
        </div>
        {error && <div className="ide-error" role="alert">{error}</div>}
        {terminals.length === 0 && <div className="ide-empty">No terminals.</div>}
        {terminals.map((t) => (
          <div key={t.id} className="ide-dock-item" data-active={t.id === current?.id ? '' : undefined} role="button" tabIndex={0}
            onClick={(e) => { if (e.metaKey) open({ kind: 'terminal', terminalId: t.id }); else show(projectId, t.id) }}
            onDoubleClick={() => { setRenaming(t.id); setName(t.name) }} title={t.command ?? t.cwd}>
            <span className="ide-dock-icon" aria-hidden>{t.command ? '▶' : '›_'}</span>
            {renaming === t.id
              ? <input autoFocus value={name} aria-label="Rename terminal" onChange={(e) => setName(e.target.value)} onClick={(e) => e.stopPropagation()}
                  onBlur={() => void commitRename()} onKeyDown={(e) => { if (e.key === 'Enter') void commitRename(); if (e.key === 'Escape') setRenaming(null) }} />
              : <span className="ide-dock-name">{t.name}</span>}
            {t.id in exited && <span className="ide-term-exit" title="Exited">●</span>}
            <button type="button" className="ide-icon-btn" title="Delete terminal" aria-label={`Delete terminal ${t.name}`} onClick={(e) => { e.stopPropagation(); void remove(t.id) }}>×</button>
          </div>
        ))}
      </div>
      <div className="ide-dock-main">{current ? <TerminalTabPanel key={current.id} terminalId={current.id} /> : <div className="ide-empty">Press + for a terminal in this project.</div>}</div>
    </div>
  )
}

const NO_TERMINALS: IdeTerminal[] = []

/** Run Script…: the focused project's scripts (and install / clean), each run in a new terminal. */
export function RunScriptPalette({ projectId, onClose }: { projectId: string | null; onClose(): void }) {
  const [scripts, setScripts] = useState<IdeProjectScripts | null | undefined>(undefined)
  const [query, setQuery] = useState('')
  const [at, setAt] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const show = useIdeWorkspace((s) => s.showTerminal)
  useEffect(() => {
    if (!projectId) return
    let alive = true
    ideRequest<IdeProjectScripts | null>('ide_scripts_read', { projectId }).then((s) => { if (alive) setScripts(s) }, (e) => { if (alive) { setError((e as Error).message); setScripts(null) } })
    return () => { alive = false }
  }, [projectId])
  const rows: { name: string; command: string }[] = scripts
    ? [...filterScripts(query, scripts.scripts), ...filterScripts(query, [{ name: scripts.install.label, command: scripts.install.command }, { name: scripts.clean.label, command: scripts.clean.command }])]
    : []
  const run = async (r: { name: string; command: string }) => {
    if (!projectId) return
    try {
      const t = await ideRequest<IdeTerminal>('ide_terminals_create', { projectId, name: r.name, command: r.command, scriptName: r.name })
      show(projectId, t.id)
      onClose()
    } catch (e) { setError((e as Error).message) }
  }
  return (
    <div className="ide-dialog-backdrop" onMouseDown={onClose}>
      <div className="ide-palette" role="dialog" aria-label="Run script" onMouseDown={(e) => e.stopPropagation()}>
        <input autoFocus value={query} placeholder="Search scripts…" aria-label="Search scripts" onChange={(e) => { setQuery(e.target.value); setAt(0) }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') onClose()
            else if (e.key === 'ArrowDown') { e.preventDefault(); setAt((i) => Math.min(rows.length - 1, i + 1)) }
            else if (e.key === 'ArrowUp') { e.preventDefault(); setAt((i) => Math.max(0, i - 1)) }
            else if (e.key === 'Enter' && rows[at]) { e.preventDefault(); void run(rows[at]!) }
          }} />
        {scripts && (
          <div className="ide-palette-meta">
            {scripts.packageManager && <span className="ide-pr-badge" title={scripts.detectedPackageManager !== scripts.packageManager ? `Detected ${scripts.detectedPackageManager}` : undefined}>{scripts.packageManager}</span>}
            {scripts.kind !== 'nodejs' && <span className="ide-pr-badge">{scripts.kind === 'go' ? 'Go' : 'Java'}</span>}
            {scripts.runtime && <span className={scripts.runtime.missing ? 'ide-term-exit' : 'ide-graph-dim'} title={scripts.runtime.detail}>{scripts.runtime.label}{scripts.runtime.missing ? ' — not installed' : ''}</span>}
          </div>
        )}
        {error && <div className="ide-error" role="alert">{error}</div>}
        <div className="ide-palette-list">
          {!projectId && <div className="ide-empty">Open a project to run scripts</div>}
          {projectId && scripts === undefined && <div className="ide-empty">Loading scripts…</div>}
          {projectId && scripts === null && !error && <div className="ide-empty">No scripts defined.</div>}
          {scripts && rows.length === 0 && <div className="ide-empty">No matching scripts</div>}
          {rows.map((r, i) => (
            <button key={`${r.name}:${r.command}`} type="button" data-active={i === at ? '' : undefined} onMouseEnter={() => setAt(i)} onClick={() => void run(r)}>
              <span className="ide-palette-name">{r.name}</span><code className="ide-term-cmd">{r.command}</code>
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}
