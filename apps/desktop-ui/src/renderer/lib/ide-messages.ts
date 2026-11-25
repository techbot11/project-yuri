// Yuri IDE's renderer half of the daemon contract (apps/daemon/src/ide/ws-contract.ts): applying the
// daemon's ide_* messages to the store, sending requests that resolve on their ide_result, and the
// per-session bus that hands terminal bytes straight to xterm.

import type { ChatItem, IdeTaskMessage } from './ide-types'
import type { IdeStoreApi } from '../stores/ide'
import { ideLspBus } from './ide-lsp'

// ── terminal bytes ──
type Listener = (data: string) => void
const termListeners = new Map<string, Set<Listener>>()
export const ideTerminalBus = {
  write(sessionId: string, data: string): void { for (const l of termListeners.get(sessionId) ?? []) l(data) },
  on(sessionId: string, cb: Listener): () => void {
    let s = termListeners.get(sessionId)
    if (!s) { s = new Set(); termListeners.set(sessionId, s) }
    s.add(cb)
    return () => { s!.delete(cb) }
  },
}

// ── sending ──
let sender: ((m: Record<string, unknown>) => void) | null = null
/** Registered by useDaemonSocket with its sendRawJSON. */
export function setIdeSender(fn: ((m: Record<string, unknown>) => void) | null): void { sender = fn }
export function ideSend(m: Record<string, unknown>): void { sender?.(m) }

const pending = new Map<string, { resolve(v: unknown): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> }>()
let seq = 0

/** Sends an ide_* request; resolves with its data, rejects with its error (or after 30 s). */
export function ideRequest<T = unknown>(type: string, payload: Record<string, unknown> = {}): Promise<T> {
  const requestId = `ide${Date.now().toString(36)}${(++seq).toString(36)}`
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(requestId); reject(new Error('Yuri did not answer in time')) }, 30_000)
    pending.set(requestId, { resolve: resolve as (v: unknown) => void, reject, timer })
    if (!sender) { clearTimeout(timer); pending.delete(requestId); reject(new Error('Not connected to Yuri')); return }
    sender({ type, requestId, ...payload })
  })
}

// The daemon's contract fixes these shapes; this only rejects non-objects.
const isObj = (v: unknown): v is any => !!v && typeof v === 'object'

/** Applies one daemon message; false when it is not an IDE message. */
export function applyIdeMessage(store: IdeStoreApi, msg: Record<string, any>): boolean {
  const s = store.getState()
  switch (msg.type) {
    case 'ide_result': {
      const p = pending.get(String(msg.requestId))
      if (!p) return true
      pending.delete(String(msg.requestId))
      clearTimeout(p.timer)
      if (msg.ok) p.resolve(msg.data)
      else p.reject(Object.assign(new Error(String(msg.error ?? 'Failed')), { code: msg.code }))
      return true
    }
    case 'ide_state':
      if (isObj(msg.state)) store.setState({ state: msg.state, ...(isObj(msg.status) ? { status: msg.status } : {}) })
      return true
    case 'ide_status': {
      const status = { ...s.status }
      if (isObj(msg.status)) status[msg.sessionId] = msg.status
      else delete status[msg.sessionId]
      store.setState({ status })
      return true
    }
    case 'ide_chat': {
      const prev = s.chat[msg.sessionId] ?? []
      const byId = new Map(prev.map((i) => [i.id, i] as const))
      const order = prev.map((i) => i.id)
      for (const item of (Array.isArray(msg.items) ? msg.items : []) as ChatItem[]) {
        if (item.removed) { byId.delete(item.id); continue }
        if (!byId.has(item.id)) order.push(item.id)
        byId.set(item.id, item)
      }
      store.setState({ chat: { ...s.chat, [msg.sessionId]: order.filter((id) => byId.has(id)).map((id) => byId.get(id)!) } })
      return true
    }
    case 'ide_chat_queue':
      store.setState({ queue: { ...s.queue, [msg.sessionId]: Array.isArray(msg.queue) ? msg.queue : [] } })
      return true
    case 'ide_pty':
      ideTerminalBus.write(String(msg.sessionId), String(msg.data ?? ''))
      return true
    case 'ide_approval':
      if (isObj(msg.request) && !s.approvals.some((a) => a.id === msg.request.id)) store.setState({ approvals: [...s.approvals, msg.request] })
      return true
    case 'ide_approval_resolved':
      store.setState({ approvals: s.approvals.filter((a) => a.id !== msg.id) })
      return true
    case 'ide_opencode':
      store.setState({ opencodeAvailable: !!msg.available })
      return true
    case 'ide_session_exit':
      store.setState({ exited: { ...s.exited, [msg.sessionId]: typeof msg.code === 'number' ? msg.code : null } })
      return true
    case 'ide_task_message':
      if (isObj(msg.message)) appendTaskMessages(store, msg.message.taskId, [msg.message])
      return true
    case 'ide_lsp_status':
      if (isObj(msg.status)) store.setState({ lsp: { ...s.lsp, [`${msg.status.projectId}::${msg.status.languageId}`]: msg.status } })
      return true
    case 'ide_lsp_diagnostics':
      if (typeof msg.uri === 'string') ideLspBus.diagnostics({ uri: msg.uri, diagnostics: Array.isArray(msg.diagnostics) ? msg.diagnostics : [] })
      return true
    default:
      return false
  }
}

/** Adds team log messages to a task, in order, ignoring ones already there (a load and a broadcast can overlap). */
export function appendTaskMessages(store: IdeStoreApi, taskId: string, msgs: IdeTaskMessage[]): void {
  const prev = store.getState().taskMessages[taskId] ?? []
  const seen = new Set(prev.map((m) => m.id))
  const fresh = msgs.filter((m) => m && typeof m.id === 'string' && !seen.has(m.id) && (seen.add(m.id), true))
  if (!fresh.length) return
  const next = [...prev, ...fresh].sort((a, b) => a.at - b.at)
  store.setState({ taskMessages: { ...store.getState().taskMessages, [taskId]: next } })
}

/** Replaces a session's transcript (the initial load on subscribe). */
export function setChatItems(store: IdeStoreApi, sessionId: string, items: ChatItem[]): void {
  store.setState({ chat: { ...store.getState().chat, [sessionId]: items } })
}

/** Types the outbox must never queue while the link is down (stale keystrokes are worse than none). */
export const IDE_UNQUEUED = new Set(['ide_pty_input', 'ide_pty_resize'])
