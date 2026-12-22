import { beforeEach, describe, expect, it } from 'vitest'
import { approvalWho, pendingApprovals, toastOptions, usePermissionsStore, type ApprovalRequest } from './permissions'

const req = (id: string, askedAt: number, job?: ApprovalRequest['job']): ApprovalRequest => ({
  id, sessionId: 's', directory: '/w', kind: 'external_directory', patterns: [], always: [], action: 'wants…', askedAt, job,
})

describe('permissions store', () => {
  beforeEach(() => usePermissionsStore.setState({ requests: {}, sending: {} }))

  it('lists pending approvals oldest first and drops resolved ones', () => {
    const s = usePermissionsStore.getState()
    s.add(req('b', 2)); s.add(req('a', 1))
    expect(pendingApprovals(usePermissionsStore.getState()).map((r) => r.id)).toEqual(['a', 'b'])
    s.markSending('a')
    s.resolve('a')
    const after = usePermissionsStore.getState()
    expect(pendingApprovals(after).map((r) => r.id)).toEqual(['b'])
    expect(after.sending.a).toBeUndefined()
  })

  it('replaces everything on a snapshot', () => {
    usePermissionsStore.getState().add(req('old', 1))
    usePermissionsStore.getState().snapshot([req('new', 2)])
    expect(Object.keys(usePermissionsStore.getState().requests)).toEqual(['new'])
  })

  it('offers Always and the opencode link only where they apply', () => {
    // Yuri's own opencode approval: both, as before.
    expect(toastOptions(req('per_1', 1))).toEqual({ always: true, openSession: true })
    // The user's own agent (aw-): no opencode link; Always only when the agent offers it.
    expect(toastOptions({ ...req('aw-1', 1), who: 'Claude Code' })).toEqual({ always: false, openSession: false })
    // A specialist's card: Always only when the daemon says Yuri can remember it for that specialist.
    expect(toastOptions({ ...req('per_2', 1), always: [], canAlways: false })).toEqual({ always: false, openSession: true })
    expect(toastOptions({ ...req('cperm_3', 1), always: ['git push origin main'], canAlways: true })).toEqual({ always: true, openSession: true })
    expect(toastOptions({ ...req('aw-2', 1), who: 'Claude Code', always: ['Bash(pnpm test)'] })).toEqual({ always: true, openSession: false })
    // Yuri's own approvals have no session to open.
    expect(toastOptions({ ...req('yuri-1', 1), sessionId: '' })).toEqual({ always: true, openSession: false })
    // Harness proposal is deliberate-yes once only: never Always, no session.
    expect(toastOptions({ ...req('yuri-5', 1), sessionId: '', kind: 'harness_proposal' })).toEqual({ always: false, openSession: false })
    // A connector use by the user's own agent is once-only (the daemon sends no Always): no button.
    expect(toastOptions({ ...req('yuri-conn-1', 1), sessionId: '' })).toEqual({ always: false, openSession: false })
    expect(toastOptions({ ...req('yuri-conn-2', 1), sessionId: '', always: ['every gmail send call'] })).toEqual({ always: true, openSession: false })
  })

  it('names who is asking', () => {
    expect(approvalWho(req('x', 1, { id: 'job_b6569989', agent: 'opencode', task: 't' }))).toBe('opencode job b656')
    expect(approvalWho(req('x', 1))).toBe('Her thinking')
    expect(approvalWho({ ...req('x', 1), sessionId: '', who: 'Yuri' })).toBe('Yuri')
  })
})
