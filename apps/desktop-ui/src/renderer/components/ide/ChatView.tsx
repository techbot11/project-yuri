import { useEffect, useMemo, useRef, useState } from 'react'
import { useIdeStore } from '../../stores/ide'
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
        {rows.map((r) => <Row key={r.id} row={r} />)}
        {approvals.map((a) => <ApprovalCard key={a.id} request={a} adapter={session.adapterId} />)}
        <div ref={end} />
      </div>
      <Composer session={session} working={working} queue={queue} />
    </div>
  )
}

function Row({ row }: { row: ChatRow }) {
  const [open, setOpen] = useState(false)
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
  if (row.kind === 'error') return <div className="ide-msg ide-msg-error" role="alert">{row.text}</div>
  return <div className="ide-msg ide-msg-assistant" data-partial={row.partial ? '' : undefined} dangerouslySetInnerHTML={{ __html: renderMarkdown(row.text) }} />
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

function Composer({ session, working, queue }: { session: IdeSession; working: boolean; queue: { id: string; text: string }[] }) {
  const [text, setText] = useState('')
  const [models, setModels] = useState<{ id: string; label: string }[] | null>(null)
  const isClaude = session.adapterId === 'claude'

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
        <select aria-label="Model" defaultValue="" onFocus={() => { if (!models) void ideRequest<{ id: string; label: string }[]>('ide_chat_models', { sessionId: session.id }).then(setModels, () => setModels([])) }}
          onChange={(e) => void ideRequest('ide_chat_set_model', { sessionId: session.id, value: e.target.value || null }).catch(() => {})}>
          <option value="">Default model</option>
          {(models ?? []).map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
        </select>
        <span className="ide-composer-spacer" />
        {working && <button type="button" className="btn" onClick={() => void ideRequest('ide_chat_interrupt', { sessionId: session.id }).catch(() => {})}>Stop</button>}
        <button type="button" className="btn" disabled={!text.trim()} onClick={submit}>{working && isClaude ? 'Queue' : 'Send'}</button>
      </div>
    </div>
  )
}
