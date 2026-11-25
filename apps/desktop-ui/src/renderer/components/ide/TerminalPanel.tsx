import { useEffect, useState } from 'react'
import { useIdeStore } from '../../stores/ide'
import { ideRequest } from '../../lib/ide-messages'
import TerminalView from './TerminalView'

/** Starts (or reattaches to) a plain terminal and draws it; a finished script offers to run again in place. */
export function TerminalTabPanel({ terminalId }: { terminalId: string }) {
  const terminal = useIdeStore((s) => s.state?.terminals.find((t) => t.id === terminalId) ?? null)
  const exitCode = useIdeStore((s) => (terminalId in s.exited ? s.exited[terminalId] : undefined))
  const [running, setRunning] = useState<boolean | null>(null)
  const [nonce, setNonce] = useState(0)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    setRunning(null)
    ideRequest<{ running: boolean }>('ide_terminals_open', { id: terminalId })
      .then((r) => { if (alive) setRunning(r.running) }, (e) => { if (alive) { setError((e as Error).message); setRunning(false) } })
    return () => { alive = false }
  }, [terminalId, nonce])

  if (!terminal) return <div className="ide-empty">Terminal removed.</div>
  const finished = exitCode !== undefined || running === false
  const rerun = async () => {
    setError(null)
    useIdeStore.setState((s) => { const exited = { ...s.exited }; delete exited[terminalId]; return { exited } })
    try { await ideRequest('ide_terminals_restart', { id: terminalId }); setNonce((n) => n + 1) } catch (e) { setError((e as Error).message) }
  }
  return (
    <div className="ide-term-pane">
      {(terminal.command || finished) && (
        <div className="ide-term-bar">
          {terminal.command && <code className="ide-term-cmd" title={terminal.command}>{terminal.command}</code>}
          <span className="ide-composer-spacer" />
          {finished && <span className="ide-term-exit">{exitCode === undefined ? 'Not running' : `Exited${exitCode === null ? '' : ` with code ${exitCode}`}`}</span>}
          {terminal.command
            ? <button type="button" className="ide-chip" onClick={() => void rerun()} title="Click to re-run in the same terminal">{finished ? 'Run again' : 'Restart'}</button>
            : finished && <button type="button" className="ide-chip" onClick={() => void rerun()}>New shell</button>}
        </div>
      )}
      {error && <div className="ide-error" role="alert">{error}</div>}
      {running !== null && <TerminalView key={nonce} sessionId={terminalId} />}
    </div>
  )
}
