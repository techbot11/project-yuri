import { afterEach, describe, expect, it, vi } from 'vitest'
import { avatarCalm } from './ide-avatar'

describe('window mode', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.resetModules() })

  it('mode defaults to yuri, persists ide, survives a throwing localStorage', async () => {
    const mem = new Map<string, string>()
    vi.stubGlobal('localStorage', { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => mem.set(k, v) })
    const { useModeStore } = await import('../stores/mode')
    expect(useModeStore.getState().mode).toBe('yuri')
    useModeStore.getState().setMode('ide')
    expect(mem.get('yuri_window_mode')).toBe('ide')

    vi.resetModules()
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('blocked') }, setItem: () => { throw new Error('blocked') } })
    const again = await import('../stores/mode')
    expect(again.useModeStore.getState().mode).toBe('yuri')
    expect(() => again.useModeStore.getState().toggle()).not.toThrow()
    expect(again.useModeStore.getState().mode).toBe('ide')
  })
})

describe('avatarCalm', () => {
  it('is true only when nothing is active; needsYou alone makes it not calm', () => {
    expect(avatarCalm({ listening: false, speaking: false, working: false, needsYou: false })).toBe(true)
    expect(avatarCalm({ listening: false, speaking: false, working: false, needsYou: true })).toBe(false)
    expect(avatarCalm({ listening: false, speaking: true, working: false, needsYou: false })).toBe(false)
  })
})
