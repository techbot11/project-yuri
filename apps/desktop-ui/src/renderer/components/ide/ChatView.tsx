import { useEffect, useMemo, useRef, useState } from 'react'
import { useIdeStore } from '../../stores/ide'
import { useIdeWorkspace } from '../../stores/ideWorkspace'
import { ideRequest } from '../../lib/ide-messages'
import { approvalActions, chatRows, renderMarkdown, type ChatRow } from '../../lib/ide-chat'
import type { IdeApprovalRequest, IdePermissionMode, IdeSession } from '../../lib/ide-types'

const EMPTY: never[] = []
const MODES: { id: IdePermissionMode; label: string }[] = [
  { id: 'ask', label: 'Ask' }, { id: 'accept-edits', label: 'Accept edits' }, { id: 'plan', label: 'Plan' },
  { id: 'auto', label: 'Auto' }, { id: 'full-access', label: 'Full access — runs everything without asking' },
]

export default function ChatView({ session }: { session: IdeSession }) {
  const items = useIdeStore((s) => s.chat[session.id] ?? EMPTY)
  const queue = useIdeStore((s) => s.queue[session.id] ?? EMPTY)
  const working = useIdeStore((s) => !!s.status[session.id]?.working)
  const allApprovals = useIdeStore((s) => s.approvals)
  const approvals = useMemo(() => allApprovals.filter((a) => a.sessionId === session.id), [allApprovals, session.id])
  const rows = useMemo(() => chatRows(items), [items])
  const end = useRef<HTMLDivElement>(null)

  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }) }, [rows.length, approvals.length])

  return (
    <div className="ide-chat">
      <div className="ide-chat-log">
        {rows.length === 0 && <div className="ide-empty">Start the conversation below.</div>}
        {rows.map((r) => <Row key={r.id} row={r} session={session} />)}
        {approvals.map((a) => <ApprovalCard key={a.id} request={a} adapter={session.adapterId} />)}
        <div ref={end} />
      </div>
      <Composer session={session} working={working} queue={queue} />
    </div>
  )
}

function Row({ row, session }: { row: ChatRow; session: IdeSession }) {
  const [open, setOpen] = useState(false)
  if (row.kind === 'task') return <TaskRow row={row} sessionId={session.id} />
  if (row.kind === 'tool') {
    return (
      <div className="ide-msg ide-msg-tool">
        <button type="button" className="ide-tool-head" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
          <span className="ide-tool-name">{row.tool}</span><span className="ide-tool-sum">{row.summary}</span>
          <span className="ide-tool-state">{row.output === null ? '…' : '✓'}</span>
        </button>
        {open && (
          <pre className="ide-tool-body">{row.input !== undefined ? JSON.stringify(row.input, null, 2) : ''}{row.output ? `\n\n${row.output}` : ''}</pre>
        )}
      </div>
    )
  }
  if (row.kind === 'thinking') {
    return (
      <details className="ide-msg ide-msg-thinking"><summary>Thinking</summary><div>{row.text}</div></details>
    )
  }
  if (row.kind === 'user') return <div className="ide-msg ide-msg-user">{row.text}</div>
  if (row.kind === 'error') return (
    <div className="ide-msg ide-msg-error" role="alert">
      {row.text}
      {row.signIn && (
        <button type="button" className="btn ide-signin-btn" onClick={() => {
          const oc = session.adapterId === 'opencode'
          void ideRequest<{ id: string }>('ide_terminals_create', { projectId: session.projectId, name: oc ? 'opencode sign-in' : 'Claude sign-in', command: oc ? 'opencode auth login' : 'claude auth login' })
            .then((t) => useIdeWorkspace.getState().showTerminal(session.projectId, t.id)).catch(() => {})
        }}>{session.adapterId === 'opencode' ? 'Sign in to a provider in opencode' : 'Sign in to Claude Code'}</button>
      )}
    </div>
  )
  return <div className="ide-msg ide-msg-assistant" data-partial={row.partial ? '' : undefined} dangerouslySetInnerHTML={{ __html: renderMarkdown(row.text) }} />
}

const TASK_STATUS: Record<string, string> = { running: 'Running', completed: 'Finished', failed: 'Failed', stopped: 'Stopped', killed: 'Stopped' }

/** A background task the agent started (a long shell, a background agent): read its output, or stop it. */
function TaskRow({ row, sessionId }: { row: Extract<ChatRow, { kind: 'task' }>; sessionId: string }) {
  const [out, setOut] = useState<string | null>(null)
  const read = () => void ideRequest<{ kind: string; text?: string; truncated?: boolean }>('ide_chat_task_read', { sessionId, taskId: row.taskId })
    .then((r) => setOut(r.kind === 'output' ? `${r.truncated ? '… (last 16 KB)\n' : ''}${r.text ?? ''}` : 'No output to show yet.'), () => setOut('Could not read its output.'))
  return (
    <div className="ide-msg ide-msg-task" data-status={row.status}>
      <div className="ide-task-line">
        <span className="ide-task-kind">{row.taskKind === 'agent' ? 'Background agent' : row.taskKind === 'command' ? 'Background command' : 'Background task'}</span>
        <span className="ide-tool-sum">{row.text}</span>
        <span className="ide-task-status">{TASK_STATUS[row.status] ?? row.status}</span>
        <button type="button" className="ide-icon-btn" onClick={() => (out === null ? read() : setOut(null))} aria-expanded={out !== null}>{out === null ? 'Read' : 'Hide'}</button>
        {row.status === 'running' && <button type="button" className="ide-icon-btn" onClick={() => void ideRequest('ide_chat_task_stop', { sessionId, taskId: row.taskId }).catch(() => {})}>Stop</button>}
      </div>
      {out !== null && <pre className="ide-tool-body">{out}</pre>}
    </div>
  )
}

/** A question's fields, from either shape: Claude's AskUserQuestion or an opencode form. */
function fieldsOf(r: IdeApprovalRequest): { key: string; label: string; options: string[] }[] {
  const q: any = r.questions
  const list: any[] = Array.isArray(q) ? q : Array.isArray(q?.fields) ? q.fields : Array.isArray(q?.questions) ? q.questions : []
  return list.map((f, i) => ({
    key: String(f?.name ?? f?.question ?? `q${i}`),
    label: String(f?.question ?? f?.label ?? f?.title ?? f?.name ?? `Question ${i + 1}`),
    options: (Array.isArray(f?.options) ? f.options : []).map((o: any) => String(o?.label ?? o?.value ?? o)),
  }))
}

function ApprovalCard({ request, adapter }: { request: IdeApprovalRequest; adapter: IdeSession['adapterId'] }) {
  const [busy, setBusy] = useState(false)
  const [plan, setPlan] = useState(request.detail)
  const [answers, setAnswers] = useState<Record<string, string>>({})
  const fields = request.kind === 'question' ? fieldsOf(request) : []

  const respond = async (answer: Record<string, unknown>) => {
    setBusy(true)
    try { await ideRequest('ide_approval_respond', { id: request.id, answer }) } catch { setBusy(false) }
  }
  const act = (a: 'once' | 'always' | 'reject') => {
    if (a === 'reject') return respond({ behavior: 'deny', message: request.kind === 'plan' ? 'The user wants to keep planning.' : 'The user declined this action.' })
    if (request.kind === 'plan') return respond({ behavior: 'allow', updatedInput: { ...(request.input as object), plan } })
    if (request.kind === 'question') {
      const byLabel = Object.fromEntries(fields.map((f) => [f.label, answers[f.key] ?? '']))
      const byKey = Object.fromEntries(fields.map((f) => [f.key, answers[f.key] ?? '']))
      return respond({ behavior: 'allow', updatedInput: adapter === 'opencode' ? byKey : { ...(request.input as object), answers: byLabel } })
    }
    return respond({ behavior: 'allow', ...(a === 'always' ? { always: true } : {}) })
  }
  const label = { once: request.kind === 'tool' ? 'Allow' : request.kind === 'plan' ? 'Start on this plan' : 'Send', always: 'Always (this session)', reject: request.kind === 'plan' ? 'Keep planning' : 'Deny' }

  return (
    <div className="ide-card" data-kind={request.kind}>
      <div className="ide-card-title">{request.title}</div>
      {request.kind === 'plan' && <textarea className="ide-card-plan" value={plan} onChange={(e) => setPlan(e.target.value)} rows={8} aria-label="Plan" />}
      {request.kind === 'tool' && request.detail && <pre className="ide-card-detail">{request.detail}</pre>}
      {fields.map((f) => (
        <label key={f.key} className="ide-card-field">
          <span>{f.label}</span>
          {f.options.length
            ? <span className="ide-card-options">{f.options.map((o) => (
                <button type="button" key={o} className="btn" data-on={answers[f.key] === o ? '' : undefined} onClick={() => setAnswers((a) => ({ ...a, [f.key]: o }))}>{o}</button>
              ))}</span>
            : <input value={answers[f.key] ?? ''} onChange={(e) => setAnswers((a) => ({ ...a, [f.key]: e.target.value }))} />}
        </label>
      ))}
      <div className="ide-card-actions">
        {approvalActions(request).map((a) => (
          <button key={a} type="button" className="btn" data-tone={a} disabled={busy} onClick={() => void act(a)}>{label[a]}</button>
        ))}
      </div>
    </div>
  )
}

const EFFORT_LABEL: Record<string, string> = { low: 'Low effort', medium: 'Medium effort', high: 'High effort', xhigh: 'Extra-high effort', max: 'Max effort' }
interface ContextView { used: number; max: number; rows: { label: string; tokens: number; kind: 'used' | 'reserved' | 'free' }[] }
const kTokens = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n))

function ContextPopover({ view, onClose }: { view: ContextView | 'loading' | 'none'; onClose(): void }) {
  return (
    <div className="ide-context-pop" role="dialog" aria-label="Context window" onKeyDown={(e) => { if (e.key === 'Escape') onClose() }}>
      {view === 'loading' && <div className="ide-empty">Reading…</div>}
      {view === 'none' && <div className="ide-empty">The agent hasn't reported its context yet. Send a message first.</div>}
      {typeof view === 'object' && (
        <>
          <div className="ide-context-head">{kTokens(view.used)} of {kTokens(view.max)} tokens · {Math.round((view.used / view.max) * 100)}%</div>
          <div className="ide-context-bar" aria-hidden>
            {view.rows.filter((r) => r.kind !== 'free').map((r) => <span key={r.label} data-kind={r.kind} style={{ width: `${(r.tokens / view.max) * 100}%` }} />)}
          </div>
          <ul className="ide-context-rows">
            {view.rows.map((r) => <li key={r.label} data-kind={r.kind}><span>{r.label}</span><span>{kTokens(r.tokens)}</span></li>)}
          </ul>
        </>
      )}
    </div>
  )
}

function Composer({ session, working, queue }: { session: IdeSession; working: boolean; queue: { id: string; text: string }[] }) {
  const [text, setText] = useState('')
  const [models, setModels] = useState<{ id: string; label: string; efforts?: string[] }[] | null>(null)
  const [model, setModel] = useState('')
  const [effort, setEffort] = useState('')
  const [context, setContext] = useState<ContextView | null | 'loading' | 'none'>(null)
  const isClaude = session.adapterId === 'claude'
  const loadModels = () => { if (!models) void ideRequest<{ id: string; label: string; efforts?: string[] }[]>('ide_chat_models', { sessionId: session.id }).then(setModels, () => setModels([])) }
  useEffect(() => { if (isClaude) loadModels() }, [isClaude])   // eslint-disable-line react-hooks/exhaustive-deps
  // The efforts the chosen model offers (the default model is the first the SDK lists, as in its own picker).
  const efforts = (models?.find((m) => m.id === model) ?? (model ? null : models?.[0]))?.efforts ?? []
  const openContext = () => {
    if (context) { setContext(null); return }
    setContext('loading')
    void ideRequest<ContextView | null>('ide_chat_context', { sessionId: session.id }).then((c) => setContext(c ?? 'none'), () => setContext('none'))
  }

  const submit = () => {
    const t = text.trim()
    if (!t) return
    setText('')
    // While a Claude turn runs, a new message waits in the queue (sent when the turn ends, or "now").
    void ideRequest(isClaude && working ? 'ide_chat_queue' : 'ide_chat_send', { sessionId: session.id, text: t }).catch(() => {})
  }

  return (
    <div className="ide-composer">
      {queue.length > 0 && (
        <div className="ide-queue">
          {queue.map((q) => (
            <span key={q.id} className="ide-chip">
              {q.text.length > 60 ? `${q.text.slice(0, 60)}…` : q.text}
              <button type="button" onClick={() => void ideRequest('ide_chat_send_now', { sessionId: session.id, queuedId: q.id })} title="Send now">↑</button>
              <button type="button" onClick={() => void ideRequest('ide_chat_queue_remove', { sessionId: session.id, queuedId: q.id })} title="Remove">×</button>
            </span>
          ))}
        </div>
      )}
      <textarea value={text} onChange={(e) => setText(e.target.value)} rows={3}
        placeholder={working ? (isClaude ? 'Queue a message… (Esc takes your last message back)' : 'Queue a message…') : 'Message the agent…'}
        onKeyDown={(e) => {
          // Esc with an empty draft while the turn runs: stop it and, if nothing answered yet, take the message back.
          if (e.key === 'Escape' && isClaude && working && !text.trim()) {
            e.preventDefault()
            void ideRequest<{ text: string } | null>('ide_chat_retract', { sessionId: session.id }).then((r) => { if (r?.text) setText(r.text) }).catch(() => {})
            return
          }
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); submit() }
        }} aria-label="Message" />
      <div className="ide-composer-bar">
        {isClaude && (
          <select aria-label="Permission mode" defaultValue="ask" onChange={(e) => void ideRequest('ide_chat_set_permission_mode', { sessionId: session.id, value: e.target.value }).catch(() => {})}>
            {MODES.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
          </select>
        )}
        <select aria-label="Model" value={model} onFocus={loadModels}
          onChange={(e) => { setModel(e.target.value); setEffort(''); void ideRequest('ide_chat_set_model', { sessionId: session.id, value: e.target.value || null }).catch(() => {}) }}>
          <option value="">Default model</option>
          {(models ?? []).map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
        </select>
        {isClaude && efforts.length > 0 && (
          <select aria-label="Effort" value={effort} onChange={(e) => { setEffort(e.target.value); void ideRequest('ide_chat_set_effort', { sessionId: session.id, value: e.target.value || null }).catch(() => {}) }}>
            <option value="">Default effort</option>
            {efforts.map((x) => <option key={x} value={x}>{EFFORT_LABEL[x] ?? x}</option>)}
          </select>
        )}
        {isClaude && (
          <span className="ide-context-wrap">
            <button type="button" className="btn ide-context-btn" aria-expanded={!!context} onClick={openContext} title="What fills the context window">Context</button>
            {context && <ContextPopover view={context} onClose={() => setContext(null)} />}
          </span>
        )}
        <span className="ide-composer-spacer" />
        {working && <button type="button" className="btn" onClick={() => void ideRequest('ide_chat_interrupt', { sessionId: session.id }).catch(() => {})}>Stop</button>}
        <button type="button" className="btn" disabled={!text.trim()} onClick={submit}>{working && isClaude ? 'Queue' : 'Send'}</button>
      </div>
    </div>
  )
}
