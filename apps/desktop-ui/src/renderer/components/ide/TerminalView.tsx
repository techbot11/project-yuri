import { useEffect, useRef } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { ideRequest, ideSend, ideTerminalBus } from '../../lib/ide-messages'
import { terminalTheme } from '../../lib/ide-chat'

function yuriTokens(): Record<string, string> {
  const cs = getComputedStyle(document.documentElement)
  return Object.fromEntries(['--bg', '--ink', '--acc', '--line2'].map((k) => [k, cs.getPropertyValue(k)]))
}

/** A session's terminal (agent TUI or plain shell) running in the session host. */
export default function TerminalView({ sessionId }: { sessionId: string }) {
  const el = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const host = el.current
    if (!host) return
    const term = new Terminal({
      fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--mono') || 'SF Mono, Menlo, monospace',
      fontSize: 13, cursorBlink: true, scrollback: 10_000, allowProposedApi: false, theme: terminalTheme(yuriTokens()),
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(host)

    // Live bytes that arrive before the replay are held, so the screen is drawn in order.
    let replayed = false
    const early: string[] = []
    const off = ideTerminalBus.on(sessionId, (d) => { if (replayed) term.write(d); else early.push(d) })
    void ideRequest<{ replay?: string }>('ide_subscribe', { sessionId })
      .then((r) => { if (r?.replay) term.write(r.replay) }, () => {})
      .finally(() => { replayed = true; for (const d of early.splice(0)) term.write(d) })

    const input = term.onData((data) => ideSend({ type: 'ide_pty_input', sessionId, data }))
    const resize = () => {
      try { fit.fit() } catch { return }
      ideSend({ type: 'ide_pty_resize', sessionId, cols: term.cols, rows: term.rows })
    }
    const ro = new ResizeObserver(() => resize())
    ro.observe(host)
    resize()
    term.focus()

    return () => {
      ro.disconnect()
      input.dispose()
      off()
      ideSend({ type: 'ide_unsubscribe', sessionId })
      term.dispose()
    }
  }, [sessionId])

  return <div className="ide-terminal" ref={el} />
}
