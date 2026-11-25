import { useEffect, useMemo, useRef, useState } from 'react'
import { useIdeWorkspace } from '../../stores/ideWorkspace'
import { ideRequest } from '../../lib/ide-messages'
import { baseOf, parentOf, rankFiles, rankSymbols } from '../../lib/ide-files'
import type { IdeSymbol } from '../../lib/ide-types'

/** ⌘P: go to a file of the focused project; start with `@` for its symbols. */
export default function QuickOpen({ projectId, onClose }: { projectId: string; onClose(): void }) {
  const open = useIdeWorkspace((s) => s.open)
  const [query, setQuery] = useState('')
  const [files, setFiles] = useState<string[] | null>(null)
  const [symbols, setSymbols] = useState<IdeSymbol[] | null>(null)
  const [sel, setSel] = useState(0)
  const list = useRef<HTMLDivElement>(null)
  const symbolMode = query.startsWith('@')
  const q = symbolMode ? query.slice(1) : query

  useEffect(() => { void ideRequest<string[]>('ide_fs_list_files', { projectId }).then(setFiles, () => setFiles([])) }, [projectId])
  useEffect(() => {
    if (symbolMode && symbols === null) void ideRequest<IdeSymbol[]>('ide_symbols_list', { projectId }).then(setSymbols, () => setSymbols([]))
  }, [symbolMode, symbols, projectId])

  const rows = useMemo(() => symbolMode
    ? rankSymbols(q, symbols ?? []).map((s) => ({ key: `${s.path}:${s.line}:${s.name}`, title: s.name, sub: `${s.kind} · ${s.path}:${s.line}`, go: () => open({ kind: 'file', projectId, path: s.path, line: s.line, column: s.col }) }))
    : rankFiles(q, files ?? []).map((f) => ({ key: f, title: baseOf(f), sub: parentOf(f), go: () => open({ kind: 'file', projectId, path: f }) })),
  [symbolMode, q, symbols, files, open, projectId])

  useEffect(() => setSel(0), [query])
  useEffect(() => { list.current?.querySelector('[data-sel]')?.scrollIntoView({ block: 'nearest' }) }, [sel])

  const pick = (i: number) => { const r = rows[i]; if (!r) return; r.go(); onClose() }
  const loading = symbolMode ? symbols === null : files === null

  return (
    <div className="ide-dialog-backdrop ide-qo-backdrop" onMouseDown={onClose}>
      <div className="ide-qo" role="dialog" aria-label="Quick open" onMouseDown={(e) => e.stopPropagation()}>
        <input autoFocus value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Go to file… (@ for symbols)" aria-label="Go to file"
          onKeyDown={(e) => {
            if (e.key === 'Escape') onClose()
            else if (e.key === 'ArrowDown') { e.preventDefault(); setSel((s) => Math.min(s + 1, rows.length - 1)) }
            else if (e.key === 'ArrowUp') { e.preventDefault(); setSel((s) => Math.max(s - 1, 0)) }
            else if (e.key === 'Enter') { e.preventDefault(); pick(sel) }
          }} />
        <div className="ide-qo-list" ref={list} role="listbox">
          {loading && <div className="ide-empty">Loading…</div>}
          {!loading && rows.length === 0 && <div className="ide-empty">No matches</div>}
          {rows.map((r, i) => (
            <button key={r.key} type="button" role="option" aria-selected={i === sel} data-sel={i === sel ? '' : undefined} className="ide-qo-row"
              onMouseEnter={() => setSel(i)} onClick={() => pick(i)}>
              <span className="ide-qo-title">{r.title}</span><span className="ide-qo-sub">{r.sub}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}
