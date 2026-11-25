// Yuri IDE: the command palette (⌘⇧P) and the project / session picker (⌘O; `#` or ⌘⇧O for sessions).
// One modal, the reference's ranking (lib/ide-palette.ts), keyboard first: ↑ ↓ Enter, Esc closes.

import { useEffect, useMemo, useRef, useState } from 'react'
import { rankCommands, rankProjects, rankSessions, type PaletteCommand } from '../../lib/ide-palette'
import { prettyBinding } from '../../lib/ide-hotkeys'
import { useIdeStore } from '../../stores/ide'
import type { IdeProject, IdeSession } from '../../lib/ide-types'

type Row = { key: string; title: string; sub?: string; tag?: string; hotkey?: string; go(): void }

export default function Palette({ mode, commands, focusProjectId, onProject, onSession, onClose }: {
  mode: 'commands' | 'projects' | 'sessions'
  commands: PaletteCommand[]
  focusProjectId: string | null
  onProject(p: IdeProject): void
  onSession(s: IdeSession): void
  onClose(): void
}) {
  const [query, setQuery] = useState(mode === 'sessions' ? '#' : '')
  const [sel, setSel] = useState(0)
  const list = useRef<HTMLDivElement>(null)
  const projects = useIdeStore((s) => s.state?.projects)
  const sessions = useIdeStore((s) => s.state?.sessions)
  const sessionMode = mode !== 'commands' && query.startsWith('#')

  const rows = useMemo<Row[]>(() => {
    if (mode === 'commands') return rankCommands(commands, query).map((c) => ({ key: c.id, title: c.label, tag: c.group, ...(c.hotkey ? { hotkey: prettyBinding(c.hotkey) } : {}), go: c.run }))
    const byId = new Map((projects ?? []).map((p) => [p.id, p] as const))
    if (sessionMode) {
      const live = (sessions ?? []).filter((s) => s.archivedAt === null)
      return rankSessions(live, query.slice(1), focusProjectId).map((s) => ({ key: s.id, title: s.name, sub: byId.get(s.projectId)?.name ?? '', go: () => onSession(s) }))
    }
    return rankProjects(projects ?? [], query).map((p) => ({ key: p.id, title: p.name, sub: p.path, ...(p.parentProjectId ? { tag: 'worktree' } : {}), go: () => onProject(p) }))
  }, [mode, commands, query, projects, sessions, sessionMode, focusProjectId, onProject, onSession])

  useEffect(() => setSel(0), [query])
  useEffect(() => { list.current?.querySelector('[data-sel]')?.scrollIntoView({ block: 'nearest' }) }, [sel])
  const pick = (i: number) => { const r = rows[i]; if (!r) return; onClose(); r.go() }
  const placeholder = mode === 'commands' ? 'Type a command — settings, new session, zen mode…' : sessionMode ? 'Go to session…' : 'Go to project… (# for sessions)'

  return (
    <div className="ide-dialog-backdrop ide-qo-backdrop" onMouseDown={onClose}>
      <div className="ide-qo" role="dialog" aria-label={mode === 'commands' ? 'Command palette' : 'Go to project or session'} onMouseDown={(e) => e.stopPropagation()}>
        <input autoFocus value={query} onChange={(e) => setQuery(e.target.value)} placeholder={placeholder} aria-label={placeholder}
          onKeyDown={(e) => {
            if (e.key === 'Escape') onClose()
            else if (e.key === 'ArrowDown') { e.preventDefault(); setSel((s) => Math.min(s + 1, rows.length - 1)) }
            else if (e.key === 'ArrowUp') { e.preventDefault(); setSel((s) => Math.max(s - 1, 0)) }
            else if (e.key === 'Enter') { e.preventDefault(); pick(sel) }
          }} />
        <div className="ide-qo-list" ref={list} role="listbox">
          {rows.length === 0 && <div className="ide-empty">{mode === 'commands' ? 'No matching commands' : 'No matches'}</div>}
          {rows.map((r, i) => (
            <button key={r.key} type="button" role="option" aria-selected={i === sel} data-sel={i === sel ? '' : undefined} className="ide-qo-row"
              onMouseEnter={() => setSel(i)} onClick={() => pick(i)}>
              <span className="ide-qo-title">{r.title}</span>
              {r.sub ? <span className="ide-qo-sub">{r.sub}</span> : null}
              {r.tag ? <span className="ide-qo-tag">{r.tag}</span> : null}
              {r.hotkey ? <kbd className="ide-qo-kbd">{r.hotkey}</kbd> : null}
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}
