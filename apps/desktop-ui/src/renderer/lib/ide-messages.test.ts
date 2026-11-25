import { beforeEach, describe, expect, it } from 'vitest'
import { useIdeStore } from '../stores/ide'
import { IDE_UNQUEUED, applyIdeMessage, ideRequest, ideTerminalBus, setIdeSender } from './ide-messages'

const state = { projects: [], groups: [], sessions: [], terminals: [], settings: { activeProjectId: null, activeSessionId: null, activeGroupId: null, defaultView: 'chat', chatDefaults: {} } }

beforeEach(() => {
  useIdeStore.setState({ state: null, status: {}, chat: {}, queue: {}, approvals: [], opencodeAvailable: false, exited: {} })
})

describe('applyIdeMessage', () => {
  it('ide_state replaces state', () => {
    applyIdeMessage(useIdeStore, { type: 'ide_state', state, status: { s1: { working: true } } })
    expect(useIdeStore.getState().state).toEqual(state)
    expect(useIdeStore.getState().status.s1).toEqual({ working: true })
  })

  it('ide_chat merges items by id, keeping first-seen order', () => {
    applyIdeMessage(useIdeStore, { type: 'ide_chat', sessionId: 's1', items: [{ id: 'a', kind: 'user', text: 'hi', at: 1 }, { id: 'b', kind: 'assistant', text: 'He', partial: true, at: 2 }] })
    applyIdeMessage(useIdeStore, { type: 'ide_chat', sessionId: 's1', items: [{ id: 'b', kind: 'assistant', text: 'Hello', at: 2 }] })
    expect(useIdeStore.getState().chat.s1!.map((i) => [i.id, i.text])).toEqual([['a', 'hi'], ['b', 'Hello']])
  })

  it('a removed item (retract) leaves the transcript', () => {
    applyIdeMessage(useIdeStore, { type: 'ide_chat', sessionId: 's2', items: [{ id: 'a', kind: 'assistant', text: 'x', at: 1 }, { id: 'u', kind: 'user', text: 'oops', at: 2 }] })
    applyIdeMessage(useIdeStore, { type: 'ide_chat', sessionId: 's2', items: [{ id: 'u', kind: 'user', text: 'oops', at: 2, removed: true }, { id: 'z', kind: 'user', text: 'never seen', at: 3, removed: true }] })
    expect(useIdeStore.getState().chat.s2!.map((i) => i.id)).toEqual(['a'])
  })

  it('ide_approval then ide_approval_resolved removes it', () => {
    applyIdeMessage(useIdeStore, { type: 'ide_approval', request: { id: 'ide-1', sessionId: 's1', kind: 'tool', title: 't', detail: '', canAlways: true, createdAt: 1 } })
    expect(useIdeStore.getState().approvals).toHaveLength(1)
    applyIdeMessage(useIdeStore, { type: 'ide_approval_resolved', id: 'ide-1', reply: 'once' })
    expect(useIdeStore.getState().approvals).toEqual([])
  })

  it('ide_pty goes to the terminal bus, not the store', () => {
    const got: string[] = []
    const off = ideTerminalBus.on('s1', (d) => got.push(d))
    applyIdeMessage(useIdeStore, { type: 'ide_pty', sessionId: 's1', data: 'abc' })
    off()
    expect(got).toEqual(['abc'])
    expect(JSON.stringify(useIdeStore.getState())).not.toContain('abc')
  })

  it('non-IDE messages are not handled', () => {
    expect(applyIdeMessage(useIdeStore, { type: 'status' })).toBe(false)
  })
})

describe('ideRequest', () => {
  it('resolves with the data of its ide_result and rejects with the error of an ok:false one', async () => {
    const sent: any[] = []
    setIdeSender((m) => sent.push(m))
    const a = ideRequest('ide_get_state')
    const b = ideRequest('ide_projects_add', { path: '/x' })
    applyIdeMessage(useIdeStore, { type: 'ide_result', requestId: sent[0].requestId, ok: true, data: 42 })
    applyIdeMessage(useIdeStore, { type: 'ide_result', requestId: sent[1].requestId, ok: false, error: 'That folder no longer exists', code: 'folder_missing' })
    await expect(a).resolves.toBe(42)
    await expect(b).rejects.toMatchObject({ message: 'That folder no longer exists', code: 'folder_missing' })
    setIdeSender(null)
  })

  it('ide_pty_input is never queued while the link is down', () => {
    expect(IDE_UNQUEUED.has('ide_pty_input')).toBe(true)
    expect(IDE_UNQUEUED.has('ide_pty_resize')).toBe(true)
  })
})
