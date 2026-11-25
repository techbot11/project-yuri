// Yuri IDE keyboard shortcuts: the reference's full set (plus ⌘⇧Y back to Yuri), user overrides from IDE
// settings, conflict detection, and matching a KeyboardEvent. `Mod` is ⌘ on macOS. Letters, digits and
// punctuation match by physical key (e.code), so ⌥ combinations work whatever character they type.

export interface HotkeyDef { id: string; label: string; group: 'Navigation' | 'Sessions' | 'Layout' | 'Files' | 'App'; binding: string }

export const IDE_HOTKEYS: HotkeyDef[] = [
  { id: 'projectByIndex', label: 'Project 1–9', group: 'Navigation', binding: 'Mod+1' },
  { id: 'sessionByIndex', label: 'Session 1–9', group: 'Navigation', binding: 'Mod+Alt+1' },
  { id: 'nextTab', label: 'Next tab', group: 'Navigation', binding: 'Mod+]' },
  { id: 'prevTab', label: 'Previous tab', group: 'Navigation', binding: 'Mod+[' },
  { id: 'nextProject', label: 'Next project', group: 'Navigation', binding: 'Mod+Shift+J' },
  { id: 'prevProject', label: 'Previous project', group: 'Navigation', binding: 'Mod+Shift+K' },
  { id: 'newSession', label: 'New session', group: 'Sessions', binding: 'Mod+N' },
  { id: 'newTask', label: 'New task', group: 'Sessions', binding: 'Mod+Shift+T' },
  { id: 'newTerminal', label: 'New terminal', group: 'Sessions', binding: 'Control+`' },
  { id: 'toggleTerminal', label: 'Toggle terminal', group: 'Sessions', binding: 'Mod+J' },
  { id: 'closeTab', label: 'Close tab', group: 'Sessions', binding: 'Mod+W' },
  { id: 'archiveSession', label: 'Archive session', group: 'Sessions', binding: 'Mod+Shift+W' },
  { id: 'pinSession', label: 'Pin session', group: 'Sessions', binding: 'Mod+\\' },
  { id: 'runScript', label: 'Run script', group: 'Sessions', binding: 'Mod+Alt+R' },
  { id: 'commandPalette', label: 'Command palette', group: 'App', binding: 'Mod+Shift+P' },
  { id: 'projectPicker', label: 'Go to project', group: 'Navigation', binding: 'Mod+O' },
  { id: 'sessionPicker', label: 'Go to session', group: 'Navigation', binding: 'Mod+Shift+O' },
  { id: 'quickOpen', label: 'Quick open file', group: 'Files', binding: 'Mod+P' },
  { id: 'searchFiles', label: 'Search in files', group: 'Files', binding: 'Mod+Shift+F' },
  { id: 'zenMode', label: 'Toggle zen mode', group: 'Layout', binding: 'Mod+Alt+Z' },
  { id: 'toggleLeftSidebar', label: 'Toggle projects sidebar', group: 'Layout', binding: 'Mod+B' },
  { id: 'toggleRightSidebar', label: 'Toggle git sidebar', group: 'Layout', binding: 'Mod+Alt+B' },
  { id: 'zoomIn', label: 'Zoom in', group: 'Layout', binding: 'Mod+=' },
  { id: 'zoomOut', label: 'Zoom out', group: 'Layout', binding: 'Mod+-' },
  { id: 'zoomReset', label: 'Actual size', group: 'Layout', binding: 'Mod+0' },
  { id: 'shortcuts', label: 'Show keyboard shortcuts', group: 'App', binding: 'Mod+/' },
  { id: 'settings', label: 'Open settings', group: 'App', binding: 'Mod+,' },
  { id: 'history', label: 'History', group: 'App', binding: 'Mod+Y' },
  { id: 'backToYuri', label: 'Back to Yuri', group: 'App', binding: 'Mod+Shift+Y' },
]

const CODE: Record<string, string> = {
  '`': 'Backquote', '\\': 'Backslash', ']': 'BracketRight', '[': 'BracketLeft', '=': 'Equal', '-': 'Minus', '/': 'Slash', ',': 'Comma', '.': 'Period', ';': 'Semicolon',
}
const codeFor = (key: string): string | null => {
  if (/^[A-Z]$/i.test(key)) return `Key${key.toUpperCase()}`
  if (/^[0-9]$/.test(key)) return `Digit${key}`
  return CODE[key] ?? null
}

interface Parsed { mod: boolean; ctrl: boolean; alt: boolean; shift: boolean; key: string }
export function parseBinding(b: string): Parsed | null {
  if (!b) return null
  const parts = b.split('+')
  // A trailing '+' key ("Mod++") would split into an empty part: treat it as '='.
  const key = parts.pop() || '='
  const p: Parsed = { mod: false, ctrl: false, alt: false, shift: false, key }
  for (const m of parts) {
    if (m === 'Mod') p.mod = true
    else if (m === 'Control' || m === 'Ctrl') p.ctrl = true
    else if (m === 'Alt' || m === 'Option') p.alt = true
    else if (m === 'Shift') p.shift = true
    else return null
  }
  return p
}

export interface KeyLike { key: string; code?: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }

/** True when the event is exactly this binding (Mod = ⌘ on macOS, Ctrl elsewhere). A digit binding matches 1–9 (the index). */
export function matchHotkey(e: KeyLike, binding: string, mac = true): boolean {
  const p = parseBinding(binding)
  if (!p) return false
  const meta = mac ? p.mod : false
  const ctrl = mac ? p.ctrl : p.mod || p.ctrl
  if (e.metaKey !== meta || e.ctrlKey !== ctrl || e.altKey !== p.alt || e.shiftKey !== p.shift) return false
  const want = codeFor(p.key)
  if (/^[1-9]$/.test(p.key)) return !!e.code && /^Digit[1-9]$/.test(e.code)
  return want ? e.code === want || e.key.toLowerCase() === p.key.toLowerCase() : e.key === p.key
}

/** The digit a "1–9" binding was pressed with (1-based), or null. */
export const digitOf = (e: KeyLike): number | null => (e.code && /^Digit[1-9]$/.test(e.code) ? Number(e.code.slice(5)) : null)

/** Defaults with the user's overrides applied ('' turns one off), and the ids that share a binding. */
export function resolveHotkeys(overrides: Record<string, string> = {}): { bindings: Record<string, string>; conflicts: string[][] } {
  const bindings: Record<string, string> = {}
  for (const d of IDE_HOTKEYS) bindings[d.id] = d.id in overrides ? overrides[d.id]! : d.binding
  const by = new Map<string, string[]>()
  for (const [id, b] of Object.entries(bindings)) if (b) by.set(b, [...(by.get(b) ?? []), id])
  return { bindings, conflicts: [...by.values()].filter((ids) => ids.length > 1) }
}

/** "Mod+Shift+T" → "⌘⇧T" for display. */
export function prettyBinding(b: string, mac = true): string {
  const p = parseBinding(b)
  if (!p) return b || '—'
  const mods = [p.ctrl ? '⌃' : '', p.alt ? '⌥' : '', p.shift ? '⇧' : '', p.mod ? (mac ? '⌘' : 'Ctrl+') : ''].join('')
  return `${mods}${p.key.length === 1 ? p.key.toUpperCase() : p.key}`
}

/** A binding from a key press while recording a new shortcut (null for a bare modifier). */
export function bindingFromEvent(e: KeyLike): string | null {
  if (['Meta', 'Control', 'Alt', 'Shift'].includes(e.key)) return null
  const key = e.code?.startsWith('Key') ? e.code.slice(3) : e.code?.startsWith('Digit') ? e.code.slice(5) : Object.entries(CODE).find(([, c]) => c === e.code)?.[0] ?? e.key
  return [e.metaKey ? 'Mod' : '', e.ctrlKey ? 'Control' : '', e.altKey ? 'Alt' : '', e.shiftKey ? 'Shift' : '', key].filter(Boolean).join('+')
}
