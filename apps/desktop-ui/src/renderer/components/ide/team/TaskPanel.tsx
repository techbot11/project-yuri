// Yuri IDE team mode: one task's tab. A gate bar when a member is asking to proceed, then three panes the
// user can swap by dragging their headers — the team graph (every member's live state), the selected
// member's session (its terminal), and the coordination timeline — as the reference's task view lays them out.

import { useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react'
import { Ellipsis, GripVertical, Maximize2, Network, TriangleAlert } from 'lucide-react'
import '../../../styles/ide-team.css'
import { useIdeStore } from '../../../stores/ide'
import { useIdeWorkspace } from '../../../stores/ideWorkspace'
import { appendTaskMessages, ideRequest } from '../../../lib/ide-messages'
import {
  MEMBER_LABEL, NODE_H, NODE_W, TASK_STATUS_COPY, elapsed, layoutTeam, memberStatuses, missingSkillsOf, openGateFor, taskEnded, timeOf, type MemberStatus,
} from '../../../lib/ide-team'
import type { IdeTask, IdeTaskGate, IdeTaskMember, IdeTaskMessage } from '../../../lib/ide-types'
import TerminalView from '../TerminalView'
import { Markdown } from '../PullRequestPanel'
import { RoleIcon } from './NewTaskDialog'

type Pane = 'team' | 'log' | 'coordination'
const PANE_LABEL: Record<Pane, string> = { team: 'Team', coordination: 'Coordination', log: 'Agent session' }
const DEFAULT_PANES: Pane[] = ['team', 'log', 'coordination']   // top left, bottom left, right
const LAYOUT_KEY = 'yuri_ide_task_layout'
const loadPanes = (): Pane[] => {
  try {
    const p = JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? 'null')
    if (Array.isArray(p) && p.length === 3 && new Set(p).size === 3 && p.every((x) => x in PANE_LABEL)) return p as Pane[]
  } catch { /* storage off */ }
  return DEFAULT_PANES
}

const useNow = (ms: number) => {
  const [now, setNow] = useState(Date.now())
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), ms); return () => clearInterval(t) }, [ms])
  return now
}

export default function TaskPanel({ taskId }: { taskId: string }) {
  const task = useIdeStore((s) => s.state?.tasks.find((t) => t.id === taskId) ?? null)
  const allMembers = useIdeStore((s) => s.state?.taskMembers)
  const gates = useIdeStore((s) => s.state?.taskGates)
  const sessions = useIdeStore((s) => s.state?.sessions)
  const projects = useIdeStore((s) => s.state?.projects)
  const roles = useIdeStore((s) => s.state?.settings.taskRoles)
  const status = useIdeStore((s) => s.status)
  const exited = useIdeStore((s) => s.exited)
  const messages = useIdeStore((s) => s.taskMessages[taskId]) ?? []
  const members = useMemo(() => (allMembers ?? []).filter((m) => m.taskId === taskId), [allMembers, taskId])
  const gate = openGateFor(taskId, gates ?? [])
  const live = useMemo(() => new Set((sessions ?? []).filter((x) => !(x.id in exited)).map((x) => x.id)), [sessions, exited])
  const statuses = useMemo(() => memberStatuses(members, status, live, gates ?? []), [members, status, live, gates])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [details, setDetails] = useState(false)
  const [menu, setMenu] = useState(false)
  const [panes, setPanes] = useState<Pane[]>(loadPanes)
  const [dragFrom, setDragFrom] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const now = useNow(task && !taskEnded(task) ? 1000 : 60_000)

  useEffect(() => {
    let off = false
    void ideRequest<IdeTaskMessage[]>('ide_tasks_messages', { taskId }).then((m) => { if (!off) appendTaskMessages(useIdeStore, taskId, m) }).catch(() => {})
    return () => { off = true }
  }, [taskId])

  // The member who spoke last is shown until the user picks one.
  const selected = useMemo(() => {
    if (selectedId) { const m = members.find((x) => x.id === selectedId); if (m) return m }
    for (let i = messages.length - 1; i >= 0; i--) { const m = members.find((x) => x.id === messages[i]!.from); if (m) return m }
    return members[0] ?? null
  }, [selectedId, members, messages])

  if (!task) return <div className="ide-empty">This task was deleted.</div>
  const copy = TASK_STATUS_COPY[task.status]
  const project = projects?.find((p) => p.id === task.projectId)
  const ended = taskEnded(task)
  const owed = members.map((m) => ({ m, missing: missingSkillsOf(m) })).filter((x) => x.missing.length)
  const run = (type: string, payload: Record<string, unknown>) => { setError(null); void ideRequest(type, payload).catch((e) => setError((e as Error).message)) }
  const pause = () => { if (window.confirm(`Pause “${task.title}”?\n\nEvery member is interrupted where it stands. Their sessions stay open and you can resume whenever.`)) run('ide_tasks_pause', { taskId }) }
  const cancel = () => { if (window.confirm(`Cancel “${task.title}”?\n\nTeammates are released and their sessions close. The lead stays open so you can pick the task back up. Work already written to disk is kept.`)) run('ide_tasks_cancel', { taskId }) }
  const remove = () => { if (window.confirm(`Delete “${task.title}”?\n\n${ended ? 'Removes the task and its team. The coordination log is kept on disk.' : 'This task is still running. It will be cancelled first, then removed.'}`)) run('ide_tasks_delete', { taskId }) }

  const headerActions = (
    <>
      <span className={`ide-task-status`} data-tone={copy.tone}>{copy.label}</span>
      {owed.length > 0 && <span className="ide-task-owed" title={owed.map((x) => `${x.m.title}: ${x.missing.join(', ')}`).join('\n')}>· {owed.length} skill{owed.length === 1 ? '' : 's'} owed</span>}
      <span className="ide-task-menu-wrap">
        <button type="button" className="ide-task-icon" aria-label="Task actions" onClick={() => setMenu((v) => !v)}><Ellipsis /></button>
        {menu && (
          <div className="ide-menu ide-task-menu" role="menu" onMouseLeave={() => setMenu(false)}>
            {task.status === 'running' && <button type="button" role="menuitem" onClick={() => { setMenu(false); pause() }}>Pause task</button>}
            {task.status === 'paused' && <button type="button" role="menuitem" onClick={() => { setMenu(false); run('ide_tasks_resume', { taskId }) }}>Resume task</button>}
            <button type="button" role="menuitem" onClick={() => { setMenu(false); setDetails(true) }}>Task details</button>
            {!ended && <button type="button" role="menuitem" data-danger="" onClick={() => { setMenu(false); cancel() }}>Cancel task</button>}
            {ended && <button type="button" role="menuitem" data-danger="" onClick={() => { setMenu(false); remove() }}>Delete task</button>}
          </div>
        )}
      </span>
    </>
  )

  const liveCount = members.filter((m) => m.state !== 'dismissed' && live.has(m.sessionId)).length
  const selectedSession = selected && sessions?.find((x) => x.id === selected.sessionId) && selected.state !== 'dismissed' ? selected.sessionId : null

  const body = (pane: Pane): ReactNode => {
    if (pane === 'team') return (
      <TeamGraph task={task} color={project?.color} statusLabel={copy.label} members={members} statuses={statuses} roles={roles ?? []}
        selectedId={selected?.id ?? null} onSelect={setSelectedId} onSelectTask={() => setDetails((v) => !v)} taskSelected={details} />
    )
    if (pane === 'coordination') return <Timeline messages={messages} members={members} startedAt={task.createdAt} selectedId={selected?.id ?? null} onSelect={setSelectedId} />
    return selectedSession
      ? <div className="ide-task-log"><TerminalView key={selectedSession} sessionId={selectedSession} />{selected && <MemberComposer task={task} member={selected} />}</div>
      : <div className="ide-empty ide-task-center">{selected ? 'This member’s session has been closed.' : 'No member selected.'}</div>
  }
  const meta = (pane: Pane): ReactNode => {
    if (pane === 'team') return <span className="ide-task-meta">{members.length} member{members.length === 1 ? '' : 's'}{liveCount > 0 && liveCount < members.length ? ` · ${liveCount} open` : ''} · {elapsed(task.createdAt, task.endedAt ?? now)} · {task.approvalMode === 'gated' ? 'Gated' : 'Autonomous'}</span>
    if (pane === 'coordination') return <span className="ide-task-meta">{messages.length} message{messages.length === 1 ? '' : 's'}</span>
    return <span className="ide-task-meta ide-task-meta-strong">{selected?.title ?? 'No member'}</span>
  }
  const actions = (pane: Pane): ReactNode => {
    if (pane === 'team') return headerActions
    if (pane === 'log' && selectedSession) return (
      <button type="button" className="ide-task-icon" aria-label="Open this session in its own tab" title="Open in its own tab"
        onClick={() => useIdeWorkspace.getState().open({ kind: 'session', sessionId: selectedSession })}><Maximize2 /></button>
    )
    return null
  }
  const drop = (to: number) => (e: DragEvent) => {
    e.preventDefault()
    if (dragFrom === null || dragFrom === to) return
    const next = [...panes]
    ;[next[dragFrom], next[to]] = [next[to]!, next[dragFrom]!]
    setPanes(next)
    setDragFrom(null)
    try { localStorage.setItem(LAYOUT_KEY, JSON.stringify(next)) } catch { /* storage off */ }
  }
  const frame = (i: number) => {
    const pane = panes[i]!
    return (
      <section className={`ide-task-pane ide-task-q${i}`} onDragOver={(e) => { if (dragFrom !== null) e.preventDefault() }} onDrop={drop(i)} data-drop={dragFrom !== null && dragFrom !== i ? '' : undefined}>
        <header className="ide-task-pane-head" draggable onDragStart={() => setDragFrom(i)} onDragEnd={() => setDragFrom(null)} title="Drag onto another pane to swap them">
          <GripVertical className="ide-task-grip" aria-hidden />
          <span className="ide-task-label">{PANE_LABEL[pane]}</span>
          {meta(pane)}
          <span className="ide-task-spacer" />
          {actions(pane)}
        </header>
        <div className="ide-task-pane-body">{body(pane)}</div>
      </section>
    )
  }

  return (
    <div className="ide-task">
      {gate && <GateBar gate={gate} member={members.find((m) => m.id === gate.memberId) ?? null} />}
      {error && <div className="ide-error" role="alert">{error}</div>}
      <div className="ide-task-grid">{frame(0)}{frame(1)}{frame(2)}</div>
      {details && (
        <div className="ide-dialog-backdrop" onMouseDown={() => setDetails(false)}>
          <div className="ide-dialog ide-task-details" onMouseDown={(e) => e.stopPropagation()} role="dialog" aria-label="Task details">
            <h3>{task.title}</h3>
            <p className="ide-hint">What this task was asked to do, and how it was configured.</p>
            <span className="ide-task-label">What you asked for</span>
            <p className="ide-task-brief">{task.brief}</p>
            <div className="ide-task-fields">
              <Field label="Involvement">{task.approvalMode === 'gated' ? 'Gated at handoffs' : 'Autonomous'}</Field>
              <Field label="Project">{project?.name ?? '—'}{project?.parentProjectId ? ' (worktree)' : ''}</Field>
              <Field label="Branch">{project?.worktreeBranch ?? '—'}</Field>
              <Field label="Started">{new Date(task.createdAt).toLocaleString()}</Field>
              <Field label="Roles available">{task.roleIds.map((id) => roles?.find((r) => r.id === id)?.label ?? id).join(', ') || '—'}</Field>
              {task.endedReason && <Field label="Ended">{task.endedReason}</Field>}
            </div>
            {task.summary && <><span className="ide-task-label">Summary</span><div className="ide-task-md"><Markdown source={task.summary} /></div></>}
            <p className="ide-hint">Read-only — this is what the run was configured with.</p>
            <div className="ide-dialog-actions"><button type="button" className="btn" onClick={() => setDetails(false)}>Close</button></div>
          </div>
        </div>
      )}
    </div>
  )
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <span className="ide-task-field"><span className="ide-task-label">{label}</span><span>{children}</span></span>
}

function GateBar({ gate, member }: { gate: IdeTaskGate; member: IdeTaskMember | null }) {
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const decide = (decision: 'approved' | 'rejected') => {
    if (busy) return
    setBusy(true)
    void ideRequest('ide_tasks_resolve_gate', { gateId: gate.id, decision, ...(note.trim() ? { note: note.trim() } : {}) }).catch((e) => { setError((e as Error).message); setBusy(false) })
  }
  return (
    <div className="ide-gate" role="alert">
      <span className="ide-gate-icon"><TriangleAlert aria-hidden /></span>
      <div className="ide-gate-text">
        <div><strong>{member ? `${member.title} is asking to proceed` : 'Approval needed'}</strong> <span className="ide-gate-chip">{gate.checkpoint}</span></div>
        <p title={gate.summary}>{error ?? gate.summary}</p>
      </div>
      <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Add a note (optional)" aria-label="Note to the team" />
      <button type="button" className="btn" disabled={busy} onClick={() => decide('rejected')}>Reject</button>
      <button type="button" className="btn btn-primary" disabled={busy} onClick={() => decide('approved')}>Approve</button>
    </div>
  )
}

function TeamGraph({ task, color, statusLabel, members, statuses, roles, selectedId, onSelect, onSelectTask, taskSelected }: {
  task: IdeTask; color?: string; statusLabel: string; members: IdeTaskMember[]; statuses: Record<string, MemberStatus>
  roles: { id: string; icon?: string }[]; selectedId: string | null; onSelect(id: string): void; onSelectTask(): void; taskSelected: boolean
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const ro = new ResizeObserver(([r]) => setWidth(Math.max(0, (r?.contentRect.width ?? 0) - 8)))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const layout = useMemo(() => layoutTeam(members, width), [members, width])
  const iconOf = (roleId: string) => roles.find((r) => r.id === roleId)?.icon
  if (!layout.nodes.length) return <div ref={ref} className="ide-empty ide-task-center">Waiting for the lead to start…</div>
  return (
    <div ref={ref} className="ide-graph">
      <div className="ide-graph-canvas" style={{ width: layout.width, height: layout.height }}>
        <svg width={layout.width} height={layout.height} className="ide-graph-edges" aria-hidden>
          {layout.edges.map((e) => <path key={e.id} d={e.d} />)}
        </svg>
        {layout.root && (
          <button type="button" className="ide-graph-task" aria-pressed={taskSelected} onClick={onSelectTask} title="What this task was asked to do, and how it was configured"
            style={{ left: layout.root.x, top: layout.root.y, width: NODE_W, height: NODE_H, ...(color ? { ['--task-color' as string]: color } : {}) }}>
            <span className="ide-graph-kicker">task</span>
            <span className="ide-graph-title">{task.title}</span>
            <span className="ide-graph-sub">{statusLabel}</span>
          </button>
        )}
        {layout.nodes.map(({ member, x, y }) => {
          const st = statuses[member.id] ?? { status: 'idle' as const, detail: MEMBER_LABEL.idle }
          return (
            <button key={member.id} type="button" className="ide-graph-node" data-status={st.status} aria-pressed={member.id === selectedId}
              data-dismissed={member.state === 'dismissed' ? '' : undefined} onClick={() => onSelect(member.id)} style={{ left: x, top: y, width: NODE_W, height: NODE_H }}>
              <span className="ide-graph-bar" />
              <span className="ide-graph-body">
                <span className="ide-graph-row">
                  <RoleIcon icon={iconOf(member.roleId)} className="ide-graph-role-icon" />
                  <span className="ide-graph-kicker">{member.role}</span>
                  {!member.writes && <span className="ide-graph-ro">read-only</span>}
                  <span className="ide-task-spacer" />
                  <span className="ide-graph-dot" />
                </span>
                <span className="ide-graph-title">{member.title}</span>
                <span className="ide-graph-detail">{st.detail}</span>
              </span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

function Timeline({ messages, members, startedAt, selectedId, onSelect }: { messages: IdeTaskMessage[]; members: IdeTaskMember[]; startedAt: number; selectedId: string | null; onSelect(id: string): void }) {
  const scroll = useRef<HTMLDivElement>(null)
  const rows = useRef(new Map<string, HTMLLIElement>())
  const names = useMemo(() => new Map(members.map((m) => [m.id, m.title])), [members])
  const last = messages[messages.length - 1]?.id
  useEffect(() => { const el = scroll.current; if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 80) el.scrollTop = el.scrollHeight }, [last])
  useEffect(() => {
    if (!selectedId) return
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]!
      if (m.from !== selectedId && m.to !== selectedId) continue
      rows.current.get(m.id)?.scrollIntoView({ block: 'center', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
      return
    }
  }, [selectedId])   // eslint-disable-line react-hooks/exhaustive-deps
  if (!messages.length) return <div className="ide-empty ide-task-center">Nothing said yet.</div>
  return (
    <div ref={scroll} className="ide-timeline">
      <ul>
        {messages.map((m) => {
          const from = m.from ? names.get(m.from) ?? 'a former member' : null
          const to = m.to ? names.get(m.to) ?? 'a former member' : null
          return (
            <li key={m.id} ref={(n) => { if (n) rows.current.set(m.id, n); else rows.current.delete(m.id) }} data-involves={selectedId && (m.from === selectedId || m.to === selectedId) ? '' : undefined}>
              <span className="ide-timeline-time">{timeOf(m.at, startedAt)}</span>
              <span className="ide-timeline-dot" data-kind={m.kind} />
              <div className="ide-timeline-body">
                <div className="ide-timeline-head">
                  <button type="button" disabled={!m.from} onClick={() => m.from && onSelect(m.from)}>{from ?? 'You'}</button>
                  {to && <><span>→</span><button type="button" onClick={() => m.to && onSelect(m.to)}>{to}</button></>}
                  <span className="ide-timeline-kind">{m.kind}</span>
                </div>
                <div className="ide-task-md"><Markdown source={m.body} /></div>
                {m.artifacts?.length ? <p className="ide-timeline-files">{m.artifacts.join(', ')}</p> : null}
              </div>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

/** A note from the user straight to one member (logged; typed into its terminal when its turn settles). */
function MemberComposer({ task, member }: { task: IdeTask; member: IdeTaskMember }) {
  const [text, setText] = useState('')
  const [error, setError] = useState<string | null>(null)
  if (member.state === 'dismissed') return null
  const send = () => {
    const body = text.trim()
    if (!body) return
    setError(null)
    void ideRequest('ide_tasks_send', { taskId: task.id, memberId: member.id, body }).then(() => setText('')).catch((e) => setError((e as Error).message))
  }
  return (
    <form className="ide-task-compose" onSubmit={(e) => { e.preventDefault(); send() }}>
      <Network className="ide-task-grip" aria-hidden />
      <input value={text} onChange={(e) => setText(e.target.value)} placeholder={`Message ${member.title}…`} aria-label={`Message ${member.title}`} />
      <button type="submit" className="btn" disabled={!text.trim()}>Send</button>
      {error && <span className="ide-error" role="alert">{error}</span>}
    </form>
  )
}
