import { useEffect, useRef, useState } from 'react'
import { useIdeWorkspace } from '../../stores/ideWorkspace'
import { ideRequest } from '../../lib/ide-messages'
import { baseOf, groupMatches, parentOf, parseGlobs } from '../../lib/ide-files'
import type { IdeSearchMatch } from '../../lib/ide-types'

/** Search file contents (ripgrep in the daemon): match case, whole word, include/exclude globs; hits grouped per file. */
export default function SearchPanel({ projectId, onActive }: { projectId: string; onActive(active: boolean): void }) {
  const open = useIdeWorkspace((s) => s.open)
  const focusCount = useIdeWorkspace((s) => s.searchFocus)
  const input = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState('')
  const [caseSensitive, setCase] = useState(false)
  const [wholeWord, setWord] = useState(false)
  const [filtersOpen, setFiltersOpen] = useState(false)
  const [include, setInclude] = useState('')
  const [exclude, setExclude] = useState('')
  const [results, setResults] = useState<IdeSearchMatch[] | null>(null)
  const [searching, setSearching] = useState(false)
  const seq = useRef(0)

  useEffect(() => { if (focusCount) { input.current?.focus(); input.current?.select() } }, [focusCount])
  useEffect(() => { onActive(query.trim().length >= 2) }, [query, onActive])

  useEffect(() => {
    const q = query.trim()
    if (q.length < 2) { setResults(null); setSearching(false); return }
    const n = ++seq.current
    setSearching(true)
    const t = setTimeout(() => {
      ideRequest<IdeSearchMatch[]>('ide_fs_search', { projectId, query: q, options: { caseSensitive, wholeWord, include: parseGlobs(include), exclude: parseGlobs(exclude) } })
        .then((r) => { if (n === seq.current) setResults(r) }, () => { if (n === seq.current) setResults([]) })
        .finally(() => { if (n === seq.current) setSearching(false) })
    }, 250)
    return () => clearTimeout(t)
  }, [projectId, query, caseSensitive, wholeWord, include, exclude])

  const highlight = (snippet: string) => {
    const q = query.trim()
    const i = caseSensitive ? snippet.indexOf(q) : snippet.toLowerCase().indexOf(q.toLowerCase())
    if (i < 0) return snippet
    return <>{snippet.slice(0, i)}<mark>{snippet.slice(i, i + q.length)}</mark>{snippet.slice(i + q.length)}</>
  }

  return (
    <div className="ide-search">
      <div className="ide-search-bar">
        <input ref={input} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search file contents…" aria-label="Search file contents"
          onKeyDown={(e) => { if (e.key === 'Escape') setQuery('') }} />
        <button type="button" className="ide-toggle" data-on={caseSensitive ? '' : undefined} onClick={() => setCase((v) => !v)} title="Match case" aria-label="Match case">Aa</button>
        <button type="button" className="ide-toggle" data-on={wholeWord ? '' : undefined} onClick={() => setWord((v) => !v)} title="Match whole word" aria-label="Match whole word">ab</button>
        <button type="button" className="ide-toggle" data-on={filtersOpen ? '' : undefined} data-dot={!filtersOpen && (include.trim() || exclude.trim()) ? '' : undefined}
          onClick={() => setFiltersOpen((v) => !v)} title={filtersOpen ? 'Hide file filters' : 'Show file filters'} aria-label={filtersOpen ? 'Hide file filters' : 'Show file filters'}>⋯</button>
        {query && <button type="button" className="ide-toggle" onClick={() => setQuery('')} title="Clear search (Esc)" aria-label="Clear search">×</button>}
      </div>
      {filtersOpen && (
        <div className="ide-search-filters">
          <input value={include} onChange={(e) => setInclude(e.target.value)} placeholder="files to include, e.g. *.ts, src/**" aria-label="Files to include" title="Files to include (comma-separated globs)" />
          <input value={exclude} onChange={(e) => setExclude(e.target.value)} placeholder="files to exclude, e.g. **/*.test.ts, dist/**" aria-label="Files to exclude" title="Files to exclude (comma-separated globs)" />
        </div>
      )}
      {results !== null && (
        <div className="ide-search-results">
          {searching && <div className="ide-empty">Searching…</div>}
          {!searching && results.length === 0 && <div className="ide-empty">No matches</div>}
          {groupMatches(results).map((g) => (
            <div key={g.path} className="ide-search-file">
              <div className="ide-search-file-head" title={g.path}>
                <span>{baseOf(g.path)}</span><span className="ide-search-dir">{parentOf(g.path)}</span><span className="ide-search-count">{g.matches.length}</span>
              </div>
              {g.matches.map((m) => (
                <button key={`${m.line}:${m.column}`} type="button" className="ide-search-hit" onClick={() => open({ kind: 'file', projectId, path: m.path, line: m.line, column: m.column })}>
                  <span className="ide-search-line">{m.line}</span><span className="ide-search-snippet">{highlight(m.snippet)}</span>
                </button>
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
