import { describe, expect, it } from 'vitest'
import { bindingFromEvent, digitOf, matchHotkey, prettyBinding, resolveHotkeys } from './ide-hotkeys'
import { badgeCount, notifyFor } from './ide-notify'

const ev = (key: string, code: string, m: Partial<{ meta: boolean; ctrl: boolean; alt: boolean; shift: boolean }> = {}) =>
  ({ key, code, metaKey: !!m.meta, ctrlKey: !!m.ctrl, altKey: !!m.alt, shiftKey: !!m.shift })

describe('ide-hotkeys', () => {
  it('matches bindings with Mod', () => {
    expect(matchHotkey(ev('t', 'KeyT', { meta: true, shift: true }), 'Mod+Shift+T')).toBe(true)
    expect(matchHotkey(ev('t', 'KeyT', { meta: true }), 'Mod+Shift+T')).toBe(false)
    expect(matchHotkey(ev('Ω', 'KeyZ', { meta: true, alt: true }), 'Mod+Alt+Z')).toBe(true)   // ⌥ changes e.key, not e.code
    expect(matchHotkey(ev('`', 'Backquote', { ctrl: true }), 'Control+`')).toBe(true)
    expect(matchHotkey(ev('3', 'Digit3', { meta: true }), 'Mod+1')).toBe(true)
    expect(digitOf(ev('3', 'Digit3', { meta: true }))).toBe(3)
    expect(matchHotkey(ev('t', 'KeyT', { ctrl: true, shift: true }), 'Mod+Shift+T', false)).toBe(true)
  })

  it('overrides replace defaults and report conflicts', () => {
    const r = resolveHotkeys({ zenMode: 'Mod+B', history: '' })
    expect(r.bindings.zenMode).toBe('Mod+B')
    expect(r.bindings.history).toBe('')
    expect(r.conflicts).toEqual([['zenMode', 'toggleLeftSidebar']])
    expect(resolveHotkeys().conflicts).toEqual([])
    const b = resolveHotkeys().bindings
    expect([b.commandPalette, b.projectPicker, b.sessionPicker]).toEqual(['Mod+Shift+P', 'Mod+O', 'Mod+Shift+O'])
  })

  it('pretty-prints and records bindings', () => {
    expect(prettyBinding('Mod+Shift+T')).toBe('⇧⌘T')
    expect(prettyBinding('Control+`')).toBe('⌃`')
    expect(bindingFromEvent(ev('Ω', 'KeyZ', { meta: true, alt: true }))).toBe('Mod+Alt+Z')
    expect(bindingFromEvent(ev('Meta', 'MetaLeft', { meta: true }))).toBeNull()
  })
})

describe('ide-notify', () => {
  const st = (working: boolean, awaitingInput = false) => ({ working, awaitingInput, tool: null, lastEventAt: 0 })
  it('notifyFor done and needs-you, not when the user is looking', () => {
    const away = { focused: false, viewing: false }
    expect(notifyFor(st(true), st(false), away)).toBe('done')
    expect(notifyFor(st(true), undefined, away)).toBe('done')
    expect(notifyFor(st(true), st(false, true), away)).toBe('needs-you')
    expect(notifyFor(st(false, true), st(false, true), away)).toBeNull()
    expect(notifyFor(st(true), st(false), { focused: true, viewing: true })).toBeNull()
    expect(notifyFor(st(true), st(false), { focused: true, viewing: false })).toBe('done')
  })

  it('counts each waiting session once', () => {
    const state = { taskGates: [{ id: 'g', decision: null }, { id: 'h', decision: 'approved' }] } as never
    expect(badgeCount(state, { a: st(false, true), b: st(true) }, ['a', 'c'])).toBe(3)
  })
})
