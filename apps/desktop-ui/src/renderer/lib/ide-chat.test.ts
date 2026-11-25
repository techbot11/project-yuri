import { describe, expect, it } from 'vitest'
import { approvalActions, chatRows, renderMarkdown, terminalTheme } from './ide-chat'

describe('ide chat', () => {
  it('tool and its result render as one row', () => {
    const rows = chatRows([
      { kind: 'tool', id: 't1', tool: 'Bash', text: 'ls', at: 1 },
      { kind: 'tool_result', id: 't1:result', tool: 't1', output: 'a.ts', at: 2 },
    ])
    expect(rows).toEqual([{ kind: 'tool', id: 't1', tool: 'Bash', summary: 'ls', input: undefined, output: 'a.ts' }])
  })

  it('a background task is its own row and an auth error keeps its sign-in flag', () => {
    const rows = chatRows([
      { kind: 'task', id: 'task:b1', taskId: 'b1', taskKind: 'command', text: 'npm run dev', status: 'running', at: 1 },
      { kind: 'error', id: 'e', text: 'Not logged in', signIn: true, at: 2 },
    ])
    expect(rows).toEqual([
      { kind: 'task', id: 'task:b1', taskId: 'b1', taskKind: 'command', text: 'npm run dev', status: 'running' },
      { kind: 'error', id: 'e', text: 'Not logged in', partial: false, signIn: true },
    ])
  })

  it('a streaming assistant item stays one row and keeps its partial flag', () => {
    const rows = chatRows([{ kind: 'assistant', id: 'm:0', text: 'Hel', partial: true, at: 1 }])
    expect(rows).toEqual([{ kind: 'assistant', id: 'm:0', text: 'Hel', partial: true }])
  })

  it('approvalActions omits always when canAlways is false', () => {
    const base = { id: 'ide-1', sessionId: 's', title: '', detail: '', createdAt: 1 }
    expect(approvalActions({ ...base, kind: 'tool', canAlways: true })).toEqual(['once', 'always', 'reject'])
    expect(approvalActions({ ...base, kind: 'tool', canAlways: false })).toEqual(['once', 'reject'])
    expect(approvalActions({ ...base, kind: 'plan', canAlways: false })).toEqual(['once', 'reject'])
  })

  it('markdown is sanitized (a <script> in assistant text is removed)', () => {
    const html = renderMarkdown('**bold** <script>alert(1)</script> <img src=x onerror="alert(2)">')
    expect(html).toContain('<strong>bold</strong>')
    expect(html).not.toMatch(/<script|<img/)
    expect(html).toContain('&lt;script&gt;')
  })

  it('terminalTheme maps Yuri tokens and never returns undefined colours', () => {
    const t = terminalTheme({ '--bg': '#000000', '--ink': '#ffffff' })
    expect(t.background).toBe('#000000')
    expect(t.foreground).toBe('#ffffff')
    expect(Object.values(t).every((v) => typeof v === 'string' && v.length > 0)).toBe(true)
  })
})
