import { useEffect, useState } from 'react'
import { useIdeStore } from '../../stores/ide'
import { ideRequest, ideSend, setChatItems } from '../../lib/ide-messages'
import type { ChatItem, IdeSession, IdeView } from '../../lib/ide-types'
import ChatView from './ChatView'
import TerminalView from './TerminalView'

const AGENT: Record<IdeSession['adapterId'], string> = { claude: 'Claude Code', opencode: 'opencode', plain: 'Terminal' }

/** The centre pane: the open session in its chat or terminal view. */
export default function SessionPane() {
  const activeId = useIdeStore((s) => s.activeSessionId)
  const session = useIdeStore((s) => s.state?.sessions.find((x) => x.id === activeId) ?? null)
  const exited = useIdeStore((s) => (activeId ? s.exited[activeId] : undefined))
  const [error, setError] = useState<string | null>(null)

  // Chat: subscribe for live items and load the transcript so far.
  useEffect(() => {
    if (!session || session.view !== 'chat') return
    let gone = false
    void ideRequest<{ items?: ChatItem[]; queue?: { id: string; text: string }[] }>('ide_subscribe', { sessionId: session.id })
      .then((r) => { if (!gone && r?.items) setChatItems(useIdeStore, session.id, r.items) }, (e) => setError((e as Error).message))
    return () => { gone = true; ideSend({ type: 'ide_unsubscribe', sessionId: session.id }) }
  }, [session?.id, session?.view])

  if (!session) return <div className="ide-empty">Pick a session on the left, or start a new one.</div>

  const switchView = async (view: IdeView) => {
    setError(null)
    try { await ideRequest('ide_sessions_set_view', { id: session.id, view }) } catch (e) { setError((e as Error).message) }
  }
  const resume = async () => {
    setError(null)
    useIdeStore.setState((s) => { const x = { ...s.exited }; delete x[session.id]; return { exited: x } })
    try { await ideRequest('ide_sessions_resume', { id: session.id }) } catch (e) { setError((e as Error).message) }
  }

  return (
    <div className="ide-session-pane">
      <div className="ide-pane-head">
        <span className="ide-pane-name">{session.name}</span>
        <span className="ide-pane-agent">{AGENT[session.adapterId]}</span>
        <span className="ide-composer-spacer" />
        {session.adapterId !== 'plain' && (
          <div className="ide-seg" role="group" aria-label="View">
            {(['chat', 'terminal'] as IdeView[]).map((v) => (
              <button key={v} type="button" data-on={session.view === v ? '' : undefined} onClick={() => void switchView(v)}>{v === 'chat' ? 'Chat' : 'Terminal'}</button>
            ))}
          </div>
        )}
      </div>
      {error && <div className="ide-error" role="alert">{error}</div>}
      {exited !== undefined && (
        <div className="ide-exited">The process ended{exited !== null ? ` (exit ${exited})` : ''}. <button type="button" className="btn" onClick={() => void resume()}>Resume</button></div>
      )}
      <div className="ide-pane-body">
        {session.view === 'terminal' ? <TerminalView key={session.id} sessionId={session.id} /> : <ChatView session={session} />}
      </div>
    </div>
  )
}
