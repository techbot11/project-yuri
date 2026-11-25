import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import '../../styles/ide-git.css'
import '../../styles/ide-pr.css'
import { refreshPullRequest, useIdeStore } from '../../stores/ide'
import { useIdeWorkspace } from '../../stores/ideWorkspace'
import { ideRequest } from '../../lib/ide-messages'
import { baseOf } from '../../lib/ide-files'
import { branchMatch, liveSessionsIn, splitChanges, syncAction, trimOutput } from '../../lib/ide-git'
import { relativeShort } from '../../lib/ide-graph'
import { CHECKS_LABEL, STATE_LABEL } from '../../lib/ide-pr'
import type { IdeGitBranches, IdeGitFile, IdeGitOpResult, IdeGitStatus, IdeProject, IdeStashEntry } from '../../lib/ide-types'
import { useFocusProjectId } from './FilesView'
import ChangesSections from './ChangesPanel'
import GitGraph from './GitGraph'

const POLL_MS = 4000
type Op = 'fetch' | 'pull' | 'push' | null
type Notice = { ok: boolean; title: string; detail?: string } | null
type StashOpType = 'ide_git_stash_apply' | 'ide_git_stash_pop' | 'ide_git_stash_drop'
const STASH_LABELS: Record<StashOpType, [string, string]> = {
  ide_git_stash_apply: ['Applied', 'Apply failed'], ide_git_stash_pop: ['Popped', 'Pop failed'], ide_git_stash_drop: ['Dropped', 'Drop failed'],
}

/** The right-hand Git panel for the focused project: branch, remotes, stash, changes, graph and commit. */
export default function GitPanel() {
  useIdeWorkspace((s) => s.active)
  const projectId = useFocusProjectId()
  const project = useIdeStore((s) => s.state?.projects.find((p) => p.id === projectId) ?? null)
  if (!project) return <div className="ide-empty">Select a project to see its changes.</div>
  return <GitView key={project.id} project={project} />
}

function GitView({ project }: { project: IdeProject }) {
  const sharedCount = useIdeStore((s) => (s.state ? liveSessionsIn(s.state, s.exited, project.path).length : 0))
  const message = useIdeStore((s) => s.commitDrafts[project.id] ?? '')
  const generating = useIdeStore((s) => !!s.generatingCommit[project.id])
  const setDraft = useIdeStore((s) => s.setCommitDraft)
  const setGenerating = useIdeStore((s) => s.setGeneratingCommit)
  const [status, setStatus] = useState<IdeGitStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [op, setOp] = useState<Op>(null)
  const [notice, setNotice] = useState<Notice>(null)
  const [stashes, setStashes] = useState<IdeStashEntry[]>([])
  const [asking, setAsking] = useState(false)

  const refresh = useCallback(async () => {
    try { setStatus(await ideRequest<IdeGitStatus>('ide_git_status', { projectId: project.id })); setError(null) } catch (e) { setError((e as Error).message) }
  }, [project.id])
  const refreshStashes = useCallback(async () => {
    try { setStashes(await ideRequest<IdeStashEntry[]>('ide_git_stash_list', { projectId: project.id })) } catch { /* not a repo */ }
  }, [project.id])

  useEffect(() => {
    void refresh(); void refreshStashes()
    const tick = () => { if (document.visibilityState === 'visible') void refresh() }
    const t = setInterval(tick, POLL_MS)
    window.addEventListener('focus', tick)
    return () => { clearInterval(t); window.removeEventListener('focus', tick) }
  }, [refresh, refreshStashes])
  // The branch's PR, re-read when the branch changes (and after a push, below).
  const branch = status?.branch
  useEffect(() => { if (branch) void refreshPullRequest(project.id) }, [project.id, branch])
  useEffect(() => {
    if (!notice) return
    const t = setTimeout(() => setNotice(null), notice.ok ? 5000 : 12000)
    return () => clearTimeout(t)
  }, [notice])

  const withBusy = async (fn: () => Promise<void>) => {
    setBusy(true)
    try { await fn() } catch (e) { setNotice({ ok: false, title: 'Something went wrong', detail: (e as Error).message }) } finally { setBusy(false) }
  }
  const act = (type: 'ide_git_stage' | 'ide_git_unstage', paths: string[]) => {
    if (paths.length) void withBusy(async () => { await ideRequest(type, { projectId: project.id, paths }); await refresh() })
  }
  const discard = (paths: string[]) => {
    if (!paths.length) return
    const what = paths.length === 1 ? baseOf(paths[0]!) : `${paths.length} files`
    if (!window.confirm(`Discard changes to ${what}?\n\nThis cannot be undone.`)) return
    void withBusy(async () => { await ideRequest('ide_git_discard', { projectId: project.id, paths }); await refresh() })
  }
  const discardStaged = (files: IdeGitFile[]) => {
    const added = files.filter((f) => f.index === 'A').length
    if (!window.confirm(`Discard ${files.length} staged change${files.length === 1 ? '' : 's'}?\n\nThis cannot be undone.${added ? `\n\n${added} new file${added === 1 ? '' : 's'} will be deleted.` : ''}`)) return
    const paths = files.map((f) => f.path)
    void withBusy(async () => {
      await ideRequest('ide_git_unstage', { projectId: project.id, paths })
      await ideRequest('ide_git_discard', { projectId: project.id, paths })
      await refresh()
    })
  }

  const remote = (which: Exclude<Op, null>, label: string, run: () => Promise<IdeGitOpResult>) => {
    setOp(which)
    void withBusy(async () => {
      const r = await run()
      setNotice({ ok: r.ok, title: `${label} ${r.ok ? 'succeeded' : 'failed'}`, ...(r.output ? { detail: trimOutput(r.output) } : {}) })
      await refresh()
      if (which === 'push') void refreshPullRequest(project.id)
    }).finally(() => setOp(null))
  }
  const req = (type: string, extra: Record<string, unknown> = {}) => () => ideRequest<IdeGitOpResult>(type, { projectId: project.id, ...extra })
  const pushNow = () => remote('push', 'Push', req('ide_git_push', { setUpstream: !status?.upstream }))
  const pullNow = () => remote('pull', 'Pull', req('ide_git_pull'))
  const fetchNow = () => remote('fetch', 'Fetch', req('ide_git_fetch'))
  const syncNow = () => {
    const up = !!status?.upstream
    const ahead = status?.ahead ?? 0
    const behind = status?.behind ?? 0
    remote('push', up ? 'Sync' : 'Publish', async () => {
      if (up && behind > 0) {
        const pulled = await req('ide_git_pull')()
        if (!pulled.ok || ahead === 0) return pulled
      }
      return req('ide_git_push', { setUpstream: !up })()
    })
  }

  const stashOp = (type: StashOpType, ref: string) => {
    const [label, failed] = STASH_LABELS[type]
    if (type === 'ide_git_stash_drop' && !window.confirm(`Drop ${ref}?\n\nThis deletes the stash entry. Cannot be undone.`)) return
    void withBusy(async () => {
      const r = await ideRequest<IdeGitOpResult>(type, { projectId: project.id, ref })
      setNotice(r.ok ? { ok: true, title: `${label} ${ref}`, ...(r.output ? { detail: trimOutput(r.output) } : {}) } : { ok: false, title: failed, detail: trimOutput(r.output) })
      await Promise.all([refresh(), refreshStashes()])
    })
  }
  const stashPush = (msg: string) => {
    setAsking(false)
    void withBusy(async () => {
      const r = await ideRequest<IdeGitOpResult>('ide_git_stash_push', { projectId: project.id, ...(msg.trim() ? { message: msg.trim() } : {}) })
      setNotice(r.ok ? { ok: true, title: 'Stashed changes', ...(r.output ? { detail: trimOutput(r.output) } : {}) } : { ok: false, title: 'Stash failed', detail: trimOutput(r.output) })
      await Promise.all([refresh(), refreshStashes()])
    })
  }

  const generate = () => {
    if (generating) return
    setGenerating(project.id, true)
    void ideRequest<{ ok: boolean; message: string }>('ide_git_generate_message', { projectId: project.id })
      .then((r) => {
        if (r.ok) { setDraft(project.id, r.message); setNotice({ ok: true, title: 'Commit message generated' }) }
        else setNotice({ ok: false, title: 'Failed to generate commit message', detail: trimOutput(r.message) })
      }, (e) => setNotice({ ok: false, title: 'Failed to generate commit message', detail: (e as Error).message }))
      .finally(() => setGenerating(project.id, false))
  }
  const commitNow = () => {
    const m = message.trim()
    if (!m) return
    void withBusy(async () => {
      const r = await ideRequest<{ ok: boolean; message: string }>('ide_git_commit', { projectId: project.id, message: m })
      if (r.ok) { setDraft(project.id, ''); setNotice({ ok: true, title: 'Commit created', ...(r.message ? { detail: trimOutput(r.message) } : {}) }) }
      else setNotice({ ok: false, title: 'Commit failed', ...(r.message ? { detail: trimOutput(r.message) } : {}) })
      await refresh()
    })
  }

  if (status && !status.enabled) {
    return (
      <div className="ide-git">
        <PanelHead onRefresh={() => void refresh()} />
        <div className="ide-empty">Git isn&apos;t available for this project.<br />Install git or open a repository.</div>
      </div>
    )
  }
  const { staged, changes } = splitChanges(status?.files ?? [])
  return (
    <div className="ide-git">
      <PanelHead onRefresh={() => { void refresh(); void refreshStashes() }} />
      <div className="ide-git-bar">
        <BranchButton project={project} status={status} onChanged={() => { void refresh(); void ideRequest('ide_worktrees_sync', { projectId: project.id }).catch(() => {}) }} onNotice={setNotice} />
        <ActionsMenu busy={busy} op={op} hasChanges={staged.length + changes.length > 0} stashes={stashes}
          onFetch={fetchNow} onPull={pullNow} onPush={pushNow} onStash={() => setAsking(true)} onStashOp={stashOp} />
      </div>
      <PullRequestBar projectId={project.id} />
      {sharedCount > 1 && <div className="ide-shared" role="status">{sharedCount} live sessions share this folder — their changes mix here. Start the next one in a new worktree.</div>}
      {error && <div className="ide-error" role="alert">{error}</div>}
      {notice && (
        <div className={notice.ok ? 'ide-notice ide-git-notice' : 'ide-error ide-git-notice'} role={notice.ok ? 'status' : 'alert'} onClick={() => setNotice(null)}>
          <strong>{notice.title}</strong>{notice.detail ? <pre>{notice.detail}</pre> : null}
        </div>
      )}
      <div className="ide-git-scroll">
        <ChangesSections project={project} status={status} busy={busy} act={act} discard={discard} discardStaged={discardStaged} />
      </div>
      <GitGraph projectId={project.id} refreshKey={status} />
      <CommitForm message={message} onChange={(m) => setDraft(project.id, m)} busy={busy} generating={generating} stagedCount={staged.length}
        action={syncAction(status, staged.length, message)} ahead={status?.ahead ?? 0} behind={status?.behind ?? 0}
        onGenerate={generate} onCommit={commitNow} onSync={syncNow} />
      {asking && <PromptDialog title="Stash changes" description="Optional message — leave blank to use the default WIP label." placeholder="e.g. half-done refactor" confirm="Stash" onDone={stashPush} onCancel={() => setAsking(false)} />}
    </div>
  )
}

/** The branch's pull request, under the branch bar; opens it in a tab. */
function PullRequestBar({ projectId }: { projectId: string }) {
  const pr = useIdeStore((s) => s.pullRequests[projectId])
  const open = useIdeWorkspace((s) => s.open)
  if (!pr) return null
  return (
    <button type="button" className="ide-pr-bar" onClick={() => open({ kind: 'pr', projectId, number: pr.number })} title={`${STATE_LABEL[pr.state]} pull request #${pr.number} — ${pr.title}`}>
      <span className="ide-pr-state" data-state={pr.state}>{STATE_LABEL[pr.state]}</span>
      <span className="ide-graph-dim">#{pr.number}</span>
      <span className="ide-pr-bar-title">{pr.title}</span>
      {pr.checks !== 'none' && <span className="ide-pr-dot" data-checks={pr.checks} role="img" aria-label={CHECKS_LABEL[pr.checks]} title={CHECKS_LABEL[pr.checks]} />}
    </button>
  )
}

function PanelHead({ onRefresh }: { onRefresh(): void }) {
  return (
    <div className="ide-side-head">
      <span>Git</span>
      <button type="button" className="ide-icon-btn" onClick={onRefresh} title="Refresh git status" aria-label="Refresh git">↻</button>
    </div>
  )
}

/** Closes a popover on outside click or Escape. */
function useDismiss(open: boolean, close: () => void, ref: React.RefObject<HTMLElement | null>) {
  useEffect(() => {
    if (!open) return
    const down = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) close() }
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') close() }
    window.addEventListener('mousedown', down)
    window.addEventListener('keydown', key)
    return () => { window.removeEventListener('mousedown', down); window.removeEventListener('keydown', key) }
  }, [open, close, ref])
}

function BranchButton({ project, status, onChanged, onNotice }: { project: IdeProject; status: IdeGitStatus | null; onChanged(): void; onNotice(n: Notice): void }) {
  const [open, setOpen] = useState(false)
  const [branches, setBranches] = useState<IdeGitBranches | null>(null)
  const [query, setQuery] = useState('')
  const ref = useRef<HTMLDivElement>(null)
  const close = useCallback(() => { setOpen(false); setQuery('') }, [])
  useDismiss(open, close, ref)
  useEffect(() => {
    if (!open) return
    let alive = true
    ideRequest<IdeGitBranches>('ide_git_branches', { projectId: project.id }).then((b) => { if (alive) setBranches(b) }, () => {})
    return () => { alive = false }
  }, [open, project.id])

  const checkout = async (o: { branch: string; create?: boolean; remote?: string }) => {
    close()
    const r = await ideRequest<IdeGitOpResult>('ide_git_checkout', { projectId: project.id, ...o }).catch((e) => ({ ok: false, output: (e as Error).message }))
    onNotice(r.ok ? { ok: true, title: o.create ? `Created branch ${o.branch}` : `Checked out ${o.branch}` } : { ok: false, title: 'Checkout failed', ...(r.output ? { detail: trimOutput(r.output) } : {}) })
    onChanged()
  }
  const q = query.trim().toLowerCase()
  const local = branches?.local.filter((b) => !q || b.toLowerCase().includes(q)) ?? []
  const remote = branches?.remote.filter((b) => !q || b.toLowerCase().includes(q)) ?? []
  const submit = () => {
    const t = query.trim()
    if (!t) return
    const m = branchMatch(t, branches)
    if (m.local) void checkout({ branch: m.local })
    else if (m.remote) void checkout({ branch: t, remote: m.remote })
    else if (window.confirm(`Create branch "${t}"?\n\nNo existing branch matches this name. A new branch will be created from the current HEAD.`)) void checkout({ branch: t, create: true })
  }
  const name = status?.branch ?? '(detached)'
  return (
    <div className="ide-git-branch" ref={ref}>
      <button type="button" className="ide-git-branch-btn" aria-label="Switch branch" title={name} onClick={() => setOpen((o) => !o)}>
        <span aria-hidden>⎇</span><span className="ide-git-branch-name">{name}</span>
        {(status?.ahead ?? 0) > 0 && <span className="ide-git-count">↑{status!.ahead}</span>}
        {(status?.behind ?? 0) > 0 && <span className="ide-git-count">↓{status!.behind}</span>}
      </button>
      {open && (
        <div className="ide-popover ide-branch-picker" role="dialog" aria-label="Branches">
          <input autoFocus value={query} placeholder="Search or create branch…" onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); submit() } }} />
          <div className="ide-popover-list">
            {local.length > 0 && <div className="ide-popover-label">Local</div>}
            {local.map((b) => (
              <button key={`l-${b}`} type="button" onClick={() => void checkout({ branch: b })}>
                <span>{b}</span>{b === branches?.current && <span className="ide-graph-dim">current</span>}
              </button>
            ))}
            {remote.length > 0 && <div className="ide-popover-label">Remote</div>}
            {remote.map((b) => <button key={`r-${b}`} type="button" onClick={() => void checkout({ branch: b.replace(/^[^/]+\//, ''), remote: b })}><span>{b}</span></button>)}
            {branches && query.trim() && !local.length && !remote.length && <div className="ide-empty">No matches. Press Enter to create <strong>{query.trim()}</strong>.</div>}
          </div>
        </div>
      )}
    </div>
  )
}

function ActionsMenu({ busy, op, hasChanges, stashes, onFetch, onPull, onPush, onStash, onStashOp }: {
  busy: boolean; op: Op; hasChanges: boolean; stashes: IdeStashEntry[]
  onFetch(): void; onPull(): void; onPush(): void; onStash(): void
  onStashOp(type: StashOpType, ref: string): void
}) {
  const [open, setOpen] = useState(false)
  const [entry, setEntry] = useState<string | null>(null)
  const ref = useRef<HTMLDivElement>(null)
  const close = useCallback(() => { setOpen(false); setEntry(null) }, [])
  useDismiss(open, close, ref)
  const pick = (fn: () => void) => () => { close(); fn() }
  const label = op === 'fetch' ? 'Fetching…' : op === 'pull' ? 'Pulling…' : op === 'push' ? 'Pushing…' : 'Git actions'
  return (
    <div className="ide-git-actions" ref={ref}>
      <button type="button" className="ide-icon-btn" aria-label="Git actions" title={label} disabled={busy && op === null} onClick={() => setOpen((o) => !o)} data-busy={op ? '' : undefined}>
        {op ? '⟳' : '⋯'}
      </button>
      {open && (
        <div className="ide-menu ide-popover-menu" role="menu">
          <button type="button" role="menuitem" disabled={busy} onClick={pick(onFetch)}>Fetch</button>
          <button type="button" role="menuitem" disabled={busy} onClick={pick(onPull)}>Pull</button>
          <button type="button" role="menuitem" disabled={busy} onClick={pick(onPush)}>Push</button>
          {(hasChanges || stashes.length > 0) && <hr />}
          {hasChanges && <button type="button" role="menuitem" disabled={busy} onClick={pick(onStash)}>Stash changes</button>}
          {stashes.length > 0 && <div className="ide-popover-label">Stashes <span className="ide-count">{stashes.length}</span></div>}
          {stashes.map((s) => (
            <div key={s.ref} className="ide-stash">
              <button type="button" role="menuitem" title={s.subject} onClick={() => setEntry((e) => (e === s.ref ? null : s.ref))}>
                <span className="ide-stash-subject">{s.subject}</span>
                <span className="ide-graph-dim">{s.ref}{s.branch ? ` · ${s.branch}` : ''} · {relativeShort(s.ts)}</span>
              </button>
              {entry === s.ref && (
                <div className="ide-stash-ops">
                  <button type="button" disabled={busy} onClick={pick(() => onStashOp('ide_git_stash_apply', s.ref))}>Apply</button>
                  <button type="button" disabled={busy} onClick={pick(() => onStashOp('ide_git_stash_pop', s.ref))}>Pop</button>
                  <button type="button" data-danger="" disabled={busy} onClick={pick(() => onStashOp('ide_git_stash_drop', s.ref))}>Drop</button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

const MAX_LINES = 5

function CommitForm({ message, onChange, busy, generating, stagedCount, action, ahead, behind, onGenerate, onCommit, onSync }: {
  message: string; onChange(m: string): void; busy: boolean; generating: boolean; stagedCount: number
  action: 'commit' | 'publish' | 'sync'; ahead: number; behind: number; onGenerate(): void; onCommit(): void; onSync(): void
}) {
  const area = useRef<HTMLTextAreaElement>(null)
  useLayoutEffect(() => {
    const el = area.current
    if (!el) return
    el.style.height = 'auto'
    const cs = getComputedStyle(el)
    const max = (parseFloat(cs.lineHeight) || 16) * MAX_LINES + parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom) + 2
    el.style.height = `${Math.min(el.scrollHeight + 2, max)}px`
    el.style.overflowY = el.scrollHeight + 2 > max ? 'auto' : 'hidden'
  }, [message])
  return (
    <div className="ide-commit">
      <div className="ide-commit-box">
        <textarea ref={area} rows={1} value={message} placeholder="Commit message" aria-label="Commit message" onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && e.metaKey) { e.preventDefault(); if (stagedCount && message.trim()) onCommit() } }} />
        <button type="button" className="ide-icon-btn ide-commit-ai" onClick={onGenerate} disabled={generating || stagedCount === 0}
          aria-label="Generate commit message with AI" title={stagedCount === 0 ? 'Stage changes to generate a commit message' : 'Generate commit message with AI'}>
          {generating ? '…' : '✦'}
        </button>
      </div>
      {action === 'commit'
        ? <button type="button" className="btn ide-commit-btn" disabled={busy || generating || stagedCount === 0 || !message.trim()} onClick={onCommit}>{generating ? 'Generating…' : 'Commit'}</button>
        : <button type="button" className="btn ide-commit-btn" disabled={busy} onClick={onSync}>
            {action === 'publish' ? 'Publish Branch' : 'Sync Changes'}
            {action === 'sync' && <span className="ide-git-count">{[ahead > 0 && `${ahead}↑`, behind > 0 && `${behind}↓`].filter(Boolean).join(' ')}</span>}
          </button>}
    </div>
  )
}

/** A one-line text prompt (Electron has no window.prompt). */
export function PromptDialog({ title, description, placeholder, confirm, initial = '', onDone, onCancel }: {
  title: string; description?: string; placeholder?: string; confirm: string; initial?: string; onDone(v: string): void; onCancel(): void
}) {
  const [v, setV] = useState(initial)
  return (
    <div className="ide-dialog-backdrop" onMouseDown={onCancel}>
      <form className="ide-dialog" onMouseDown={(e) => e.stopPropagation()} onSubmit={(e) => { e.preventDefault(); onDone(v) }}>
        <h3>{title}</h3>
        {description && <p className="ide-dialog-text">{description}</p>}
        <label className="ide-field"><input autoFocus value={v} placeholder={placeholder} onChange={(e) => setV(e.target.value)} onKeyDown={(e) => { if (e.key === 'Escape') onCancel() }} /></label>
        <div className="ide-dialog-actions">
          <button type="button" className="btn" onClick={onCancel}>Cancel</button>
          <button type="submit" className="btn">{confirm}</button>
        </div>
      </form>
    </div>
  )
}
