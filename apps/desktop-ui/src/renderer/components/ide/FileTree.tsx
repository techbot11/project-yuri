import { forwardRef, useCallback, useEffect, useImperativeHandle, useState } from 'react'
import { useIdeWorkspace } from '../../stores/ideWorkspace'
import { ideRequest } from '../../lib/ide-messages'
import { ideNative } from '../../lib/ide-sidebar'
import { baseOf, canPasteInto, joinRel, parentOf } from '../../lib/ide-files'
import type { IdeDirEntry, IdeFsResult, IdeGitStatus } from '../../lib/ide-types'

/** Copy / Cut holds one entry until it is pasted (cut) or replaced. */
let clipboard: { mode: 'copy' | 'cut'; projectId: string; root: string; path: string } | null = null
const DRAG_TYPE = 'application/x-yuri-ide-entry'

type Editing = { kind: 'rename'; path: string } | { kind: 'file' | 'dir'; parent: string } | null
type Menu = { x: number; y: number; entry: IdeDirEntry | null } | null

export interface FileTreeHandle { refresh(): void; collapseAll(): void; create(kind: 'file' | 'dir'): void; importFiles(paths: string[]): void }

/** The project's files: lazy folders, gitignored entries dimmed, git changes marked, and the reference's file actions. */
const FileTree = forwardRef<FileTreeHandle, { projectId: string; root: string; onError(msg: string | null): void }>(function FileTree({ projectId, root, onError }, ref) {
  const open = useIdeWorkspace((s) => s.open)
  const [children, setChildren] = useState<Record<string, IdeDirEntry[]>>({})
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [selected, setSelected] = useState<string | null>(null)
  const [editing, setEditing] = useState<Editing>(null)
  const [menu, setMenu] = useState<Menu>(null)
  const [marks, setMarks] = useState<{ files: Map<string, string>; dirs: Set<string> }>({ files: new Map(), dirs: new Set() })
  const [dropTarget, setDropTarget] = useState<string | null>(null)

  const load = useCallback(async (dir: string) => {
    const list = await ideRequest<IdeDirEntry[]>('ide_fs_read_dir', { projectId, path: dir }).catch(() => [])
    setChildren((c) => ({ ...c, [dir]: list }))
  }, [projectId])

  const loadMarks = useCallback(async () => {
    const st = await ideRequest<IdeGitStatus>('ide_git_status', { projectId }).catch(() => null)
    const files = new Map<string, string>()
    const dirs = new Set<string>()
    for (const f of st?.files ?? []) {
      files.set(f.path, f.untracked ? '?' : (f.worktree ?? f.index ?? 'M'))
      for (let d = parentOf(f.path); d; d = parentOf(d)) dirs.add(d)
    }
    setMarks({ files, dirs })
  }, [projectId])

  const refresh = useCallback(() => {
    void load('')
    for (const d of expanded) void load(d)
    void loadMarks()
  }, [load, loadMarks, expanded])

  useEffect(() => { setChildren({}); setExpanded(new Set()); setSelected(null); void load(''); void loadMarks() }, [projectId, load, loadMarks])
  useEffect(() => {
    const onFocus = () => refresh()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [refresh])

  const result = (r: IdeFsResult | null, what: string): boolean => {
    if (r?.ok) { onError(null); return true }
    onError(`${what} failed: ${r ? r.error : 'no answer'}`)
    return false
  }
  const after = (...dirs: string[]) => { for (const d of new Set(dirs)) void load(d); void loadMarks() }
  const req = (type: string, p: Record<string, unknown>) => ideRequest<IdeFsResult>(type, { projectId, ...p }).catch((e): IdeFsResult => ({ ok: false, error: (e as Error).message }))

  const toggle = (dir: string) => setExpanded((s) => {
    const n = new Set(s)
    if (n.has(dir)) n.delete(dir)
    else { n.add(dir); if (!children[dir]) void load(dir) }
    return n
  })
  const expand = (dir: string) => { if (!dir) return; setExpanded((s) => new Set(s).add(dir)); if (!children[dir]) void load(dir) }
  const dirOf = (e: IdeDirEntry | null) => (!e ? '' : e.kind === 'dir' ? e.path : parentOf(e.path))

  const importFiles = async (paths: string[], parent: string) => {
    for (const source of paths.filter(Boolean)) {
      if (!result(await req('ide_fs_import', { parent, source }), `Import of ${baseOf(source)}`)) return
    }
    expand(parent)
    after(parent)
  }

  useImperativeHandle(ref, () => ({
    refresh,
    collapseAll: () => setExpanded(new Set()),
    create: (kind) => { const parent = selected ? dirOf(findEntry(selected)) : ''; expand(parent); setEditing({ kind, parent }) },
    importFiles: (paths) => void importFiles(paths, selected ? dirOf(findEntry(selected)) : ''),
  }))

  const findEntry = (path: string): IdeDirEntry | null => children[parentOf(path)]?.find((e) => e.path === path) ?? null

  const commitEdit = async (name: string) => {
    const e = editing
    setEditing(null)
    if (!e || !name.trim()) return
    if (e.kind === 'rename') {
      const to = joinRel(parentOf(e.path), name.trim())
      if (to !== e.path && result(await req('ide_fs_rename', { from: e.path, to }), 'Rename')) after(parentOf(e.path))
    } else if (result(await req(e.kind === 'file' ? 'ide_fs_create_file' : 'ide_fs_create_dir', { parent: e.parent, name: name.trim() }), 'Create')) {
      after(e.parent)
      if (e.kind === 'file') open({ kind: 'file', projectId, path: joinRel(e.parent, name.trim()) })
    }
  }

  const paste = async (dest: string) => {
    const c = clipboard
    if (!c) return
    if (c.projectId === projectId && !canPasteInto(c.path, dest)) { onError("Can't paste a folder into itself."); return }
    if (c.projectId !== projectId) {
      if (result(await req('ide_fs_import', { parent: dest, source: `${c.root.replace(/\/+$/, '')}/${c.path}` }), 'Copy')) after(dest)
      return
    }
    if (c.mode === 'copy') { if (result(await req('ide_fs_copy', { from: c.path, toParent: dest }), 'Copy')) after(dest) }
    else if (result(await req('ide_fs_rename', { from: c.path, to: joinRel(dest, baseOf(c.path)) }), 'Move')) { clipboard = null; after(dest, parentOf(c.path)) }
    expand(dest)
  }

  const trash = async (e: IdeDirEntry) => {
    if (!window.confirm(`Move "${e.name}" to the Trash?\n\nYou can restore it from the Trash later.`)) return
    type Target = { ok: boolean; path?: string; error?: string }
    const t = await ideRequest<Target>('ide_fs_trash_target', { projectId, path: e.path }).catch((err): Target => ({ ok: false, error: (err as Error).message }))
    if (!t.ok || !t.path) { onError(`Delete failed: ${t.error ?? 'not allowed'}`); return }
    const r = await (ideNative().trash?.(t.path) ?? Promise.resolve({ ok: false, error: 'Not available outside the app' }))
    if (!r.ok) { onError(`Delete failed: ${r.error ?? ''}`); return }
    void ideRequest('ide_fs_trashed', { projectId }).catch(() => {})
    onError(null)
    after(parentOf(e.path))
  }

  const run = (action: string, e: IdeDirEntry | null) => {
    setMenu(null)
    const abs = e ? `${root.replace(/\/+$/, '')}/${e.path}` : root
    switch (action) {
      case 'open': if (e) (e.kind === 'dir' ? toggle(e.path) : open({ kind: 'file', projectId, path: e.path })); break
      case 'reveal': void ideNative().reveal?.(abs); break
      case 'duplicate': if (e) void req('ide_fs_copy', { from: e.path, toParent: parentOf(e.path) }).then((r) => { if (result(r, 'Duplicate')) after(parentOf(e.path)) }); break
      case 'copy-path': void navigator.clipboard.writeText(abs); break
      case 'rename': if (e) setEditing({ kind: 'rename', path: e.path }); break
      case 'copy': case 'cut': if (e) clipboard = { mode: action, projectId, root, path: e.path }; break
      case 'paste': void paste(dirOf(e)); break
      case 'delete': if (e) void trash(e); break
      case 'new-file': case 'new-folder': { const parent = dirOf(e); expand(parent); setEditing({ kind: action === 'new-file' ? 'file' : 'dir', parent }); break }
      case 'refresh': refresh(); break
    }
  }

  const onDrop = (ev: React.DragEvent, dest: string) => {
    ev.preventDefault()
    ev.stopPropagation()
    setDropTarget(null)
    const inner = ev.dataTransfer.getData(DRAG_TYPE)
    if (inner) {
      const { projectId: from, path } = JSON.parse(inner) as { projectId: string; path: string }
      if (from !== projectId || parentOf(path) === dest) return
      if (!canPasteInto(path, dest)) { onError("Can't move a folder into itself."); return }
      void req('ide_fs_rename', { from: path, to: joinRel(dest, baseOf(path)) }).then((r) => { if (result(r, 'Move')) after(dest, parentOf(path)) })
      return
    }
    const paths = Array.from(ev.dataTransfer.files).map((f) => ideNative().pathForFile?.(f) ?? '').filter(Boolean)
    if (paths.length) void importFiles(paths, dest)
  }
  const dragOver = (ev: React.DragEvent, dest: string) => { ev.preventDefault(); ev.stopPropagation(); setDropTarget(dest) }

  const editRow = (depth: number, initial: string, isDir: boolean) => (
    <div className="ide-tree-row" style={{ paddingLeft: 8 + depth * 12 }}>
      <span className="ide-tree-chev">{isDir ? '▸' : ''}</span>
      <input className="ide-tree-input" autoFocus defaultValue={initial} aria-label="Name"
        onFocus={(e) => { const v = e.currentTarget.value; const dot = v.lastIndexOf('.'); e.currentTarget.setSelectionRange(0, dot > 0 && !isDir ? dot : v.length) }}
        onKeyDown={(e) => { if (e.key === 'Enter') void commitEdit(e.currentTarget.value); if (e.key === 'Escape') setEditing(null) }}
        onBlur={(e) => void commitEdit(e.currentTarget.value)} />
    </div>
  )

  const renderDir = (dir: string, depth: number): React.ReactNode => (
    <>
      {editing && editing.kind !== 'rename' && editing.parent === dir && editRow(depth, '', editing.kind === 'dir')}
      {(children[dir] ?? []).map((e) => {
        if (editing?.kind === 'rename' && editing.path === e.path) return <div key={e.path}>{editRow(depth, e.name, e.kind === 'dir')}</div>
        const isDir = e.kind === 'dir'
        const open_ = isDir && expanded.has(e.path)
        const mark = marks.files.get(e.path)
        return (
          <div key={e.path}>
            <div className="ide-tree-row" role="treeitem" aria-expanded={isDir ? open_ : undefined} tabIndex={0}
              style={{ paddingLeft: 8 + depth * 12 }}
              data-selected={selected === e.path ? '' : undefined} data-ignored={e.ignored ? '' : undefined}
              data-git={mark} data-changed={isDir && marks.dirs.has(e.path) ? '' : undefined} data-drop={dropTarget === e.path ? '' : undefined}
              title={mark ? (isDir ? 'Contains changes' : 'Modified') : e.path}
              draggable onDragStart={(ev) => ev.dataTransfer.setData(DRAG_TYPE, JSON.stringify({ projectId, path: e.path }))}
              onDragOver={isDir ? (ev) => dragOver(ev, e.path) : undefined} onDragLeave={() => setDropTarget(null)}
              onDrop={isDir ? (ev) => onDrop(ev, e.path) : undefined}
              onClick={() => { setSelected(e.path); run('open', e) }}
              onContextMenu={(ev) => { ev.preventDefault(); ev.stopPropagation(); setSelected(e.path); setMenu({ x: ev.clientX, y: ev.clientY, entry: e }) }}
              onKeyDown={(ev) => {
                if (ev.key === 'Enter') run('open', e)
                if (ev.key === 'F2') run('rename', e)
                if ((ev.key === 'Backspace' && ev.metaKey) || ev.key === 'Delete') run('delete', e)
              }}>
              <span className="ide-tree-chev">{isDir ? (open_ ? '▾' : '▸') : ''}</span>
              <span className="ide-tree-name">{e.name}</span>
              {mark && !isDir && <span className="ide-tree-mark">{mark === '?' ? 'U' : mark}</span>}
              {isDir && marks.dirs.has(e.path) && <span className="ide-tree-dot" aria-label="Contains changes" />}
            </div>
            {open_ && renderDir(e.path, depth + 1)}
          </div>
        )
      })}
    </>
  )

  return (
    <div className="ide-tree" role="tree" data-drop={dropTarget === '' ? '' : undefined}
      onDragOver={(ev) => dragOver(ev, '')} onDrop={(ev) => onDrop(ev, '')}
      onContextMenu={(ev) => { ev.preventDefault(); setMenu({ x: ev.clientX, y: ev.clientY, entry: null }) }}>
      {renderDir('', 0)}
      {menu && <TreeMenu menu={menu} canPaste={!!clipboard} onPick={(a) => run(a, menu.entry)} onClose={() => setMenu(null)} />}
    </div>
  )
})
export default FileTree

function TreeMenu({ menu, canPaste, onPick, onClose }: { menu: NonNullable<Menu>; canPaste: boolean; onPick(a: string): void; onClose(): void }) {
  useEffect(() => {
    const close = () => onClose()
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', key)
    return () => { window.removeEventListener('mousedown', close); window.removeEventListener('keydown', key) }
  }, [onClose])
  const e = menu.entry
  const items: ([string, string] | null)[] = e
    ? [['open', 'Open'], ['reveal', 'Reveal in Finder'], ['duplicate', 'Duplicate'], ['copy-path', 'Copy path'], null, ['rename', 'Rename'], ['copy', 'Copy'], ['cut', 'Cut'],
       ...(canPaste ? [['paste', 'Paste'] as [string, string]] : []), ['delete', 'Delete'], null, ['new-file', 'New file'], ['new-folder', 'New folder'], ['refresh', 'Refresh']]
    : [['new-file', 'New file'], ['new-folder', 'New folder'], ...(canPaste ? [['paste', 'Paste'] as [string, string]] : []), ['reveal', 'Reveal in Finder'], ['refresh', 'Refresh']]
  return (
    <div className="ide-menu" role="menu" style={{ left: menu.x, top: menu.y }} onMouseDown={(ev) => ev.stopPropagation()}>
      {items.map((it, i) => it
        ? <button key={it[0]} type="button" role="menuitem" data-danger={it[0] === 'delete' ? '' : undefined} onClick={() => onPick(it[0])}>{it[1]}</button>
        : <hr key={`sep${i}`} />)}
    </div>
  )
}
