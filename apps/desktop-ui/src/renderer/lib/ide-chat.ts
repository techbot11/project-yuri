import DOMPurify from 'dompurify'
import { Marked } from 'marked'
import type { ChatItem, IdeApprovalRequest } from './ide-types'

/** One row of the chat transcript: a message, a thinking block, or a tool call with its result. */
export type ChatRow =
  | { kind: 'user' | 'assistant' | 'thinking' | 'system' | 'error'; id: string; text: string; partial: boolean; signIn?: boolean }
  | { kind: 'task'; id: string; taskId: string; taskKind: 'agent' | 'command' | 'other'; text: string; status: string }
  | { kind: 'tool'; id: string; tool: string; summary: string; input: unknown; output: string | null }

/** Pairs each tool call with its result (by tool-use id) and keeps everything else in order. */
export function chatRows(items: ChatItem[]): ChatRow[] {
  const results = new Map<string, string>()
  for (const i of items) if (i.kind === 'tool_result' && i.tool) results.set(i.tool, i.output ?? '')
  const rows: ChatRow[] = []
  for (const i of items) {
    if (i.kind === 'tool_result') continue
    if (i.kind === 'tool') rows.push({ kind: 'tool', id: i.id, tool: i.tool ?? 'tool', summary: i.text ?? '', input: i.input, output: results.get(i.id) ?? null })
    else if (i.kind === 'task') rows.push({ kind: 'task', id: i.id, taskId: i.taskId ?? '', taskKind: i.taskKind ?? 'other', text: i.text ?? '', status: i.status ?? 'running' })
    else rows.push({ kind: i.kind, id: i.id, text: i.text ?? '', partial: !!i.partial, ...(i.signIn ? { signIn: true } : {}) })
  }
  return rows
}

/** The answers a card offers. "Always" only when the agent allows a standing rule for it. */
export function approvalActions(r: IdeApprovalRequest): ('once' | 'always' | 'reject')[] {
  if (r.kind !== 'tool') return ['once', 'reject']
  return r.canAlways ? ['once', 'always', 'reject'] : ['once', 'reject']
}

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
// Raw HTML in agent text is shown as text, never parsed: the first line of defence.
const md = new Marked({ gfm: true, breaks: true, renderer: { html: ({ text }) => escapeHtml(text) } })

/** Agent text is untrusted: markdown with raw HTML escaped, then sanitized by DOMPurify (where there is a DOM). */
export function renderMarkdown(text: string): string {
  const html = md.parse(text, { async: false }) as string
  return typeof DOMPurify.sanitize === 'function' ? DOMPurify.sanitize(html) : html
}

/** xterm colours from Yuri's tokens, with a fixed ANSI table. */
export function terminalTheme(tokens: Record<string, string>): Record<string, string> {
  const pick = (k: string, fallback: string) => (tokens[k] ?? '').trim() || fallback
  return {
    background: pick('--bg', '#1a1917'), foreground: pick('--ink', '#ece6dc'),
    cursor: pick('--acc', '#dd8a6a'), cursorAccent: pick('--bg', '#1a1917'), selectionBackground: pick('--line2', '#3a3733'),
    black: '#1a1917', red: '#e06c6c', green: '#8fb996', yellow: '#e0c36a', blue: '#7aa6d6', magenta: '#c9a0dc', cyan: '#6ac2c2', white: '#d8d2c8',
    brightBlack: '#5c5852', brightRed: '#ef8a8a', brightGreen: '#a8d1ae', brightYellow: '#ecd48a', brightBlue: '#9cc0e8', brightMagenta: '#dcbce9', brightCyan: '#8fd8d8', brightWhite: '#f5f0e8',
  }
}
