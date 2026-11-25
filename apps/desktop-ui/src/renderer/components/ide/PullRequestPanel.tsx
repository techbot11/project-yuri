import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import '../../styles/ide-pr.css'
import { refreshPullRequest, refreshSessionPullRequests, useIdeStore } from '../../stores/ide'
import { useIdeWorkspace } from '../../stores/ideWorkspace'
import { ideRequest } from '../../lib/ide-messages'
import { renderMarkdown } from '../../lib/ide-chat'
import { relativeShort } from '../../lib/ide-graph'
import { CHECKS_LABEL, STATE_LABEL, buildChecksBrief, buildReviewBrief, handoffCandidates, pickHandoffTarget } from '../../lib/ide-pr'
import type { IdeActionResult, IdePrDetail, IdePrMergeMethod, IdePrThread, IdeSession } from '../../lib/ide-types'
import PullRequestDiff from './PullRequestDiff'

/** Runs a GitHub action, shows the outcome, reloads the PR on success; true when it worked. */
export type PrAct = (success: string, run: () => Promise<unknown>) => Promise<boolean>

/** Review threads the user ticked "For agent" (sent together from the bottom bar). */
const FeedbackContext = createContext<{ selected: Set<string>; toggle(id: string): void }>({ selected: new Set(), toggle: () => {} })

const METHOD_LABEL: Record<IdePrMergeMethod, string> = { squash: 'Squash and merge', merge: 'Create a merge commit', rebase: 'Rebase and merge' }
const DECISION: Record<NonNullable<IdePrDetail['reviewDecision']>, string> = { approved: 'Changes approved', 'changes-requested': 'Changes requested', 'review-required': 'Review required' }

/** Markdown from GitHub (untrusted): sanitised; links open in the browser, never inside Yuri. */
export function Markdown({ source }: { source: string }) {
  return (
    <div className="ide-pr-md" dangerouslySetInnerHTML={{ __html: renderMarkdown(source) }}
      onClick={(e) => {
        const a = (e.target as HTMLElement).closest('a')
        if (!a) return
        e.preventDefault()
        const href = a.getAttribute('href') ?? ''
        if (/^https?:\/\//.test(href)) window.open(href, '_blank', 'noopener')
      }} />
  )
}

/** One review conversation: its comments, Reply…, Resolve / Unresolve, and "For agent". */
export function PrThread({ projectId, thread, busy, act, compact, onShowFile }: {
  projectId: string; thread: IdePrThread; busy: boolean; act: PrAct; compact?: boolean; onShowFile?(path: string): void
}) {
  const { selected, toggle } = useContext(FeedbackContext)
  const [open, setOpen] = useState(!thread.resolved)
  const [replying, setReplying] = useState(false)
  const [reply, setReply] = useState('')
  const send = async () => {
    if (!reply.trim()) return
    if (await act('Reply posted', () => ideRequest('ide_pr_reply', { projectId, threadId: thread.id, body: reply }))) { setReply(''); setReplying(false) }
  }
  const first = thread.comments[0]
  return (
    <div className="ide-pr-thread" data-resolved={thread.resolved ? '' : undefined}>
      <div className="ide-pr-thread-head">
        <button type="button" className="ide-icon-btn" onClick={() => setOpen((o) => !o)} aria-label={open ? 'Collapse conversation' : 'Expand conversation'}>{open ? '▾' : '▸'}</button>
        {!compact && <button type="button" className="ide-pr-link" onClick={() => onShowFile?.(thread.path)} title="Show in Files changed">{thread.path}{thread.line !== null ? `:${thread.line}` : ''}</button>}
        {thread.outdated && <span className="ide-pr-badge">Outdated</span>}
        {thread.resolved && <span className="ide-pr-badge" data-tone="good">Resolved</span>}
        {!open && first && <span className="ide-graph-dim">{first.author}: {first.body.slice(0, 80)}{thread.comments.length > 1 ? ` and ${thread.comments.length - 1} more` : ''}</span>}
        <span className="ide-composer-spacer" />
        <label className="ide-pr-agent" title={selected.has(thread.id) ? 'Remove from the feedback for the agent' : 'Add to the feedback for the agent'}>
          <input type="checkbox" checked={selected.has(thread.id)} onChange={() => toggle(thread.id)} />For agent
        </label>
      </div>
      {open && (
        <>
          {thread.comments.map((c) => (
            <div key={c.id} className="ide-pr-comment">
              <div className="ide-pr-meta"><strong>{c.author}</strong> <span className="ide-graph-dim">{relativeShort(Date.parse(c.createdAt))}</span></div>
              <Markdown source={c.body} />
            </div>
          ))}
          <div className="ide-pr-thread-actions">
            {thread.canReply && !replying && <button type="button" className="ide-chip" onClick={() => setReplying(true)}>Reply…</button>}
            {thread.canResolve && (
              <button type="button" className="ide-chip" disabled={busy}
                onClick={() => void act(thread.resolved ? 'Conversation reopened' : 'Conversation resolved', () => ideRequest('ide_pr_resolve', { projectId, threadId: thread.id, resolved: !thread.resolved }))}>
                {thread.resolved ? 'Unresolve conversation' : 'Resolve conversation'}
              </button>
            )}
          </div>
          {replying && (
            <div className="ide-pr-composer">
              <textarea autoFocus rows={3} value={reply} placeholder="Reply…" onChange={(e) => setReply(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Escape') setReplying(false); if (e.key === 'Enter' && e.metaKey) void send() }} />
              <div className="ide-dialog-actions">
                <button type="button" className="btn" onClick={() => setReplying(false)}>Cancel</button>
                <button type="button" className="btn" disabled={busy || !reply.trim()} onClick={() => void send()}>Reply</button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  )
}

/** Hands a brief to an agent session: written to the repo's git dir, then one prompt pointing at it. */
function useHandoff(projectId: string, prUrl: string | null) {
  const sessions = useIdeStore((s) => s.state?.sessions ?? [])
  const raisedBy = useIdeStore((s) => s.sessionPullRequestUrls)
  const candidates = useMemo(() => handoffCandidates(sessions, projectId), [sessions, projectId])
  const [picked, setPicked] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  useEffect(() => { void refreshSessionPullRequests() }, [])
  const target = picked && (picked === 'new' || candidates.some((s) => s.id === picked)) ? picked : pickHandoffTarget(sessions, projectId, raisedBy, prUrl)
  const send = useCallback(async (brief: { slug: string; content: string; prompt: string }): Promise<string | null> => {
    setSending(true)
    try {
      const w = await ideRequest<{ ok: true; path: string } | { ok: false; error: string }>('ide_pr_write_brief', { projectId, slug: brief.slug, content: brief.content })
      if (!w.ok) return `Couldn’t prepare the hand-off: ${w.error}`
      let s: IdeSession | null = target === 'new' ? null : candidates.find((x) => x.id === target) ?? null
      if (!s) s = await ideRequest<IdeSession>('ide_sessions_create', { projectId, adapterId: 'claude', view: 'chat' })
      useIdeStore.getState().setActiveSession(s.id)
      useIdeWorkspace.getState().open({ kind: 'session', sessionId: s.id })
      const prompt = `${brief.prompt} The details are in "${w.path}".`
      if (s.view === 'chat') await ideRequest('ide_chat_send', { sessionId: s.id, text: prompt })
      else await ideRequest('ide_pty_submit', { sessionId: s.id, text: prompt })
      return null
    } catch (e) { return `Couldn’t send to the agent: ${(e as Error).message}` } finally { setSending(false) }
  }, [projectId, target, candidates])
  return { candidates, target, setTarget: setPicked, send, sending }
}

/** A pull request in its own tab: conversation, files changed, review, checks, merge, and hand-offs to an agent. */
export default function PullRequestPanel({ projectId, number }: { projectId: string; number: number }) {
  const [detail, setDetail] = useState<IdePrDetail | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [tab, setTab] = useState<'conversation' | 'files'>('conversation')
  const [focus, setFocus] = useState<{ path: string; token: number } | null>(null)
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null)
  const [selected, setSelected] = useState<Set<string>>(() => new Set())

  const reload = useCallback(async () => {
    setLoading(true)
    try {
      const r = await ideRequest<{ ok: true; pr: IdePrDetail } | { ok: false; error: string }>('ide_pr_detail', { projectId, number })
      if (r.ok) { setDetail(r.pr); setError(null) } else setError(r.error)
    } catch (e) { setError((e as Error).message) } finally { setLoading(false) }
  }, [projectId, number])
  useEffect(() => { void reload() }, [reload])
  useEffect(() => {
    if (!notice) return
    const t = setTimeout(() => setNotice(null), notice.ok ? 4000 : 10000)
    return () => clearTimeout(t)
  }, [notice])

  const act: PrAct = useCallback(async (success, run) => {
    setBusy(true)
    try {
      const r = (await run()) as IdeActionResult | undefined
      if (r && r.ok === false) { setNotice({ ok: false, text: `GitHub rejected that: ${r.error}` }); return false }
      setNotice({ ok: true, text: success })
      await reload()
      void refreshPullRequest(projectId)
      return true
    } catch (e) { setNotice({ ok: false, text: `Something went wrong: ${(e as Error).message}` }); return false } finally { setBusy(false) }
  }, [projectId, reload])

  const handoff = useHandoff(projectId, detail?.url ?? null)
  const feedback = useMemo(() => ({
    selected, toggle: (id: string) => setSelected((c) => { const n = new Set(c); if (n.has(id)) n.delete(id); else n.add(id); return n }),
  }), [selected])
  const queued = (detail?.threads ?? []).filter((t) => selected.has(t.id))
  const handOff = async (brief: { slug: string; content: string; prompt: string }) => {
    const err = await handoff.send(brief)
    setNotice(err ? { ok: false, text: err } : { ok: true, text: 'Sent to the agent' })
    return !err
  }
  const sendFeedback = async () => {
    if (!detail || !queued.length) return
    if (await handOff({ slug: `pr-${detail.number}-review`, content: buildReviewBrief(detail, queued), prompt: `Address the review feedback on pull request #${detail.number} without committing or pushing.` })) setSelected(new Set())
  }
  const fixChecks = async () => {
    if (!detail) return
    const failing = detail.checkList.filter((c) => c.status === 'failing')
    if (!failing.length) return
    const logs = await ideRequest<{ name: string; url: string | null; log: string | null }[]>('ide_pr_check_logs', { projectId, checks: failing.map(({ name, url }) => ({ name, url })) })
      .catch(() => failing.map(({ name, url }) => ({ name, url, log: null })))
    await handOff({ slug: `pr-${detail.number}-checks`, content: buildChecksBrief(detail, logs), prompt: `Investigate and fix the failing checks on pull request #${detail.number} without committing or pushing.` })
  }
  const showFile = (path: string) => { setTab('files'); setFocus({ path, token: Date.now() }) }

  return (
    <FeedbackContext.Provider value={feedback}>
      <div className="ide-pr">
        <div className="ide-editor-bar">
          <span className="ide-editor-path">Pull request #{number}</span>
          <span className="ide-composer-spacer" />
          <select className="ide-pr-target" aria-label="Choose which session receives hand-offs" title="Session that receives this hand-off"
            value={handoff.target} onChange={(e) => handoff.setTarget(e.target.value)}>
            {handoff.candidates.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            <option value="new">New Claude Code session</option>
          </select>
          <button type="button" className="ide-icon-btn" onClick={() => void reload()} disabled={loading} aria-label="Refresh pull request" title="Refresh">↻</button>
          <button type="button" className="ide-icon-btn" onClick={() => detail && window.open(detail.url, '_blank', 'noopener')} disabled={!detail} aria-label="Open in browser" title="Open in browser">↗</button>
        </div>
        {notice && <div className={notice.ok ? 'ide-notice' : 'ide-error'} role={notice.ok ? 'status' : 'alert'}>{notice.text}</div>}
        {!detail
          ? <div className="ide-empty">{error ? `Couldn’t load the pull request. ${error}` : 'Loading pull request…'}</div>
          : (
            <div className="ide-pr-body">
              <header className="ide-pr-header">
                <h1>{detail.title} <span className="ide-graph-dim">#{detail.number}</span></h1>
                <div className="ide-pr-sub">
                  <span className="ide-pr-state" data-state={detail.state}>{STATE_LABEL[detail.state]}</span>
                  <span>{detail.author}</span>
                  <span><code>{detail.headRefName}</code> → <code>{detail.baseRefName}</code></span>
                  {detail.labels.map((l) => <span key={l} className="ide-pr-badge">{l}</span>)}
                </div>
                {error && <div className="ide-error">Couldn’t refresh — showing the last loaded copy. {error}</div>}
              </header>
              <div className="ide-pr-tabs" role="tablist">
                {([['conversation', 'Conversation', detail.comments.length + detail.threads.length], ['files', 'Files changed', detail.files.length]] as const).map(([v, label, n]) => (
                  <button key={v} type="button" role="tab" aria-selected={tab === v} data-on={tab === v ? '' : undefined} onClick={() => setTab(v)}>{label} <span className="ide-count">{n}</span></button>
                ))}
                <span className="ide-composer-spacer" />
                <span className="ide-pr-plus">+{detail.additions}</span> <span className="ide-pr-minus">−{detail.deletions}</span>
              </div>
              <div hidden={tab !== 'conversation'} className="ide-pr-conversation">
                <section><h2>Description</h2>{detail.body.trim() ? <Markdown source={detail.body} /> : <div className="ide-graph-dim">No description provided.</div>}</section>
                <section><h2>Conversation</h2><Conversation projectId={projectId} pr={detail} busy={busy} act={act} onShowFile={showFile} /></section>
                <MergeBox projectId={projectId} pr={detail} busy={busy} act={act} onFixChecks={() => void fixChecks()} handingOff={handoff.sending} />
                {(detail.state === 'open' || detail.state === 'draft') && <Composer projectId={projectId} pr={detail} busy={busy} act={act} />}
              </div>
              <div hidden={tab !== 'files'}>{tab === 'files' || focus ? <PullRequestDiff projectId={projectId} pr={detail} busy={busy} act={act} focus={focus} /> : null}</div>
            </div>
          )}
        {queued.length > 0 && (
          <div className="ide-pr-queue">
            <span>{queued.length} review conversation{queued.length === 1 ? '' : 's'} queued for the agent</span>
            <span className="ide-composer-spacer" />
            <button type="button" className="btn" onClick={() => setSelected(new Set())}>Clear</button>
            <button type="button" className="btn" disabled={handoff.sending} onClick={() => void sendFeedback()}>{handoff.sending ? 'Sending…' : 'Send to agent'}</button>
          </div>
        )}
      </div>
    </FeedbackContext.Provider>
  )
}

function Conversation({ projectId, pr, busy, act, onShowFile }: { projectId: string; pr: IdePrDetail; busy: boolean; act: PrAct; onShowFile(p: string): void }) {
  const items = [
    ...pr.comments.map((c) => ({ key: `c:${c.id}`, at: Date.parse(c.createdAt), author: c.author, body: c.body, state: null as string | null })),
    ...pr.reviews.map((r) => ({ key: `r:${r.id}`, at: Date.parse(r.submittedAt), author: r.author, body: r.body, state: r.state })),
  ].sort((a, b) => a.at - b.at)
  const unresolved = pr.threads.filter((t) => !t.resolved).length
  if (!items.length && !pr.threads.length) return <div className="ide-graph-dim">No comments yet.</div>
  return (
    <div className="ide-pr-timeline">
      {items.map((i) => (
        <div key={i.key} className="ide-pr-comment">
          <div className="ide-pr-meta">
            <strong>{i.author}</strong>
            {i.state && i.state !== 'commented' && <span className="ide-pr-badge" data-tone={i.state === 'approved' ? 'good' : i.state === 'changes-requested' ? 'bad' : undefined}>{i.state === 'approved' ? 'Approved' : i.state === 'changes-requested' ? 'Changes requested' : i.state}</span>}
            <span className="ide-graph-dim">{Number.isFinite(i.at) ? relativeShort(i.at) : ''}</span>
          </div>
          {i.body.trim() && <Markdown source={i.body} />}
        </div>
      ))}
      {pr.threads.length > 0 && <div className="ide-popover-label">Review conversations{unresolved ? ` · ${unresolved} unresolved` : ''}</div>}
      {pr.threads.map((t) => <PrThread key={t.id} projectId={projectId} thread={t} busy={busy} act={act} onShowFile={onShowFile} />)}
    </div>
  )
}

function MergeBox({ projectId, pr, busy, act, onFixChecks, handingOff }: { projectId: string; pr: IdePrDetail; busy: boolean; act: PrAct; onFixChecks(): void; handingOff: boolean }) {
  const [method, setMethod] = useState<IdePrMergeMethod | null>(null)
  const m = method && pr.mergeMethods.includes(method) ? method : pr.mergeMethods[0] ?? null
  const failing = pr.checkList.filter((c) => c.status === 'failing').length
  const merge = () => {
    if (!m || !window.confirm(`Merge #${pr.number} into ${pr.baseRefName}?\n\n${METHOD_LABEL[m]}. This can’t be undone from here.`)) return
    void act('Pull request merged', () => ideRequest('ide_pr_merge', { projectId, number: pr.number, method: m }))
  }
  return (
    <section className="ide-pr-merge">
      <h2>{pr.state === 'merged' ? 'Merged' : 'Merge'}</h2>
      <div className="ide-pr-meta">
        {pr.reviewDecision ? DECISION[pr.reviewDecision] : 'Awaiting review'}
        {pr.reviewers.length > 0 && <span className="ide-graph-dim"> · waiting on {pr.reviewers.join(', ')}</span>}
      </div>
      <div className="ide-pr-checks">
        <div className="ide-pr-meta"><span className="ide-pr-dot" data-checks={pr.checks} />{CHECKS_LABEL[pr.checks]}
          {failing > 0 && <button type="button" className="ide-chip" disabled={handingOff} onClick={onFixChecks} title="Send the failing checks and their logs to the agent.">{handingOff ? 'Sending…' : 'Fix with agent'}</button>}
        </div>
        {pr.checkList.length === 0 && <div className="ide-graph-dim">No checks have run on this pull request</div>}
        {pr.checkList.map((c, i) => (
          <div key={`${c.name}:${i}`} className="ide-pr-check">
            <span className="ide-pr-dot" data-checks={c.status === 'skipped' ? 'none' : c.status} />
            <span className="ide-pr-check-name">{c.name}</span>
            {c.url && <button type="button" className="ide-pr-link" onClick={() => window.open(c.url!, '_blank', 'noopener')}>Details</button>}
          </div>
        ))}
      </div>
      {pr.state !== 'merged' && pr.state !== 'closed' && (
        <div className="ide-pr-merge-row">
          <select value={m ?? ''} disabled={!pr.mergeMethods.length} onChange={(e) => setMethod(e.target.value as IdePrMergeMethod)} aria-label="Merge method">
            {pr.mergeMethods.map((x) => <option key={x} value={x}>{METHOD_LABEL[x]}</option>)}
          </select>
          <button type="button" className="btn" disabled={busy || !!pr.mergeBlockReason || !m} onClick={merge}>Merge</button>
          <span className="ide-graph-dim">{pr.mergeBlockReason ?? 'All merge requirements are met.'}</span>
        </div>
      )}
    </section>
  )
}

function Composer({ projectId, pr, busy, act }: { projectId: string; pr: IdePrDetail; busy: boolean; act: PrAct }) {
  const [body, setBody] = useState('')
  const own = pr.viewerIsAuthor
  const run = async (success: string, type: string, extra: Record<string, unknown>) => {
    if (await act(success, () => ideRequest(type, { projectId, number: pr.number, ...extra }))) setBody('')
  }
  const approve = () => {
    if (window.confirm(`Approve #${pr.number}?\n\nYour approval is recorded on the pull request and can count toward merging it.`)) void run('Pull request approved', 'ide_pr_review', { verdict: 'approve', body })
  }
  const requestChanges = () => {
    if (window.confirm(`Request changes on #${pr.number}?\n\nThis blocks merging until you approve or your review is dismissed.`)) void run('Changes requested', 'ide_pr_review', { verdict: 'request-changes', body })
  }
  return (
    <section className="ide-pr-composer">
      <textarea rows={4} value={body} placeholder="Leave a comment…" onChange={(e) => setBody(e.target.value)} aria-label="Comment" />
      <div className="ide-dialog-actions">
        <button type="button" className="btn" disabled={busy || own} title={own ? 'You can’t review your own pull request' : 'Approve'} onClick={approve}>Approve</button>
        <button type="button" className="btn" disabled={busy || own || !body.trim()} title={own ? 'You can’t review your own pull request' : 'Describe the changes you’re asking for'} onClick={requestChanges}>Request changes</button>
        <button type="button" className="btn" disabled={busy || !body.trim()} onClick={() => void run('Comment posted', 'ide_pr_comment', { body })}>Comment</button>
      </div>
    </section>
  )
}
